/**
 * 3DS Keyframer (0xB000) 解析、求值与动画输出。
 *
 * 结构参考 lib3ds（node.c / tracks.c / tcb.c / quat.c / file.c）与公开的
 * 3DS 格式说明：
 * - KFHDR (0xB00A)：word revision + 以 NUL 结尾的名称 + dword 帧数；
 *   3DS 不记录帧率，按通行约定使用 30 fps。
 * - KFSEG (0xB008)、KFCURTIME (0xB009)。
 * - 节点 0xB001..0xB007；B002 承载对象/虚拟节点，子块 NODE_HDR (0xB010)、
 *   NODE_ID (0xB030)、INSTANCE_NAME (0xB011)、PIVOT (0xB013)、
 *   BOUNDBOX (0xB014)、MORPH_SMOOTH (0xB015) 与各 track。
 * - track 头：word flags, dword unknown, dword unknown, dword keyCount；
 *   key：dword frame, word tcbFlags, 可选 TCB/ease float, 值。
 * - 旋转 key 为相对旋转（angle + axis），按 lib3ds 顺时针语义累计为四元数。
 * - 位置/缩放/颜色/标量 track 用 lib3ds 的 TCB Hermite 切线（可精确写入 glTF
 *   CUBICSPLINE 通道）；带 ease、非零 TCB 旋转（squad）或 repeat 的 track
 *   重采样为加密 LINEAR 通道，并在通道上附带可还原解析曲线的 analytic 描述符。
 * - 旋转默认使用累计四元数最短弧 slerp；当旋转 key 设置非零
 *   tension/continuity/bias 或 track smooth 标志时，按 lib3ds squad 公式求值并
 *   重采样为 LINEAR 通道。
 * - Track flags：低两位为循环（Repeat/Loop）与 smooth 位；bit 3..5 锁定 X/Y/Z
 *   轴；bit 8..10 解链 X/Y/Z 轴。锁定位保持 staticFrame 值，解链位保持首 key/rest 值。
 * - MORPH_TRACK 的每个 key 给出目标对象名；按 TCB 对目标网格做标量混合权重，
 *   生成 MorphWeightTrack 与可应用 morphTargets（目标对象解析由 loader 完成）。
 *
 * 所有数值、长度与 count 都严格校验；非有限浮点数直接抛错。
 */
import type {
    AnimationChannelData,
    AnimationClip,
    AnimationNodeTrack,
    MorphWeightTrack,
    NodeKeyframe,
    PropertyAnimationTrack
} from "../../core/animation-utils.js";
import { defineLazyProperty } from "../../core/lazy-property.js";
import { multiplyMat4, trsMat4 } from "../../utils/transform.js";

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];

/** 无关键帧向量求值时复用的只读零向量。 */
const ZERO_VEC3: Vec3 = [0, 0, 0];

const KF = Object.freeze({
    HEADER: 0xb00a,
    SEGMENT: 0xb008,
    CURRENT_TIME: 0xb009,
    AMBIENT_NODE: 0xb001,
    OBJECT_NODE: 0xb002,
    CAMERA_NODE: 0xb003,
    TARGET_NODE: 0xb004,
    LIGHT_NODE: 0xb005,
    LIGHT_TARGET_NODE: 0xb006,
    SPOTLIGHT_NODE: 0xb007,
    NODE_ID: 0xb030,
    NODE_HDR: 0xb010,
    INSTANCE_NAME: 0xb011,
    PIVOT: 0xb013,
    BOUNDBOX: 0xb014,
    MORPH_SMOOTH: 0xb015,
    POS_TRACK: 0xb020,
    ROT_TRACK: 0xb021,
    SCL_TRACK: 0xb022,
    FOV_TRACK: 0xb023,
    ROLL_TRACK: 0xb024,
    COL_TRACK: 0xb025,
    MORPH_TRACK: 0xb026,
    HOT_TRACK: 0xb027,
    FALL_TRACK: 0xb028,
    HIDE_TRACK: 0xb029,
    VIEWPORT_LAYOUT: 0x7001,
    DEFAULT_VIEW: 0x3000
});

const NO_PARENT = 0xffff;
const TRACK_REPEAT = 0x0001;
const TRACK_SMOOTH = 0x0002;
const TRACK_LOOP_MASK = 0x0003;
const TRACK_LOCK_X = 0x0008;
const TRACK_LOCK_Y = 0x0010;
const TRACK_LOCK_Z = 0x0020;
const TRACK_UNLINK_X = 0x0100;
const TRACK_UNLINK_Y = 0x0200;
const TRACK_UNLINK_Z = 0x0400;
const KEY_TENSION = 0x0001;
const KEY_CONTINUITY = 0x0002;
const KEY_BIAS = 0x0004;
const KEY_EASE_TO = 0x0008;
const KEY_EASE_FROM = 0x0010;
const NODE_FLAG_HIDDEN = 0x0800;

export type KfNodeType =
    | "ambient"
    | "object"
    | "camera"
    | "target"
    | "light"
    | "lightTarget"
    | "spot";

/**
 * 3DS Keyframer track flags 解码结果。
 * - repeat：低两位任一为 1（lib3ds bit0重复 / 3dsinfo Repeat=2、Loop=3）即循环 key 序列；
 * - smooth：bit1，首尾 key 切线循环环绕；
 * - lock：bit3..5；unlink：bit8..10（官方 SDK 与 lib3ds 一致，3dsinfo 的 7..9 为笔误）。
 */
export interface KfTrackFlagsDecoded {
    /**
     * 原始 16 位 track flags 位掩码。
     */
    flags: number;
    /**
     * 低两位任一置位时为 true，表示循环轨道。
     */
    repeat: boolean;
    /**
     * bit0（lib3ds REPEAT / 官方 duplicates keys）是否置位。
     */
    duplicate: boolean;
    /**
     * bit1 是否置位；同时控制首尾 key 的切线环绕与旋转轨道的 squad。
     */
    smooth: boolean;
    /**
     * 原始循环模式值（flags & 0x0003）。
     */
    loopMode: number;
    /**
     * 循环模式的可读名称：single、repeat-smooth、repeat 或 loop。
     */
    loopModeName: "single" | "repeat-smooth" | "repeat" | "loop";
    /**
     * X/Y/Z 三轴锁定状态（bit3..5）。
     */
    lock: [boolean, boolean, boolean];
    /**
     * X/Y/Z 三轴解链状态（bit8..10）。
     */
    unlink: [boolean, boolean, boolean];
    /**
     * 被锁定轴的名称列表。
     */
    lockedAxes: Array<"x" | "y" | "z">;
    /**
     * 被解链轴的名称列表。
     */
    unlinkedAxes: Array<"x" | "y" | "z">;
    /**
     * flags 中锁定轴相关的位掩码。
     */
    lockMask: number;
    /**
     * flags 中解链轴相关的位掩码。
     */
    unlinkMask: number;
}

/**
 * 解码 3DS Keyframer track flags 位掩码。
 * @param flags 原始 16 位 track flags。
 * @returns 包含循环模式、平滑位、锁定/解链轴与掩码的解码结果。
 */
export function decodeKfTrackFlags(flags: number): KfTrackFlagsDecoded {
    const loopMode = flags & TRACK_LOOP_MASK;
    const lock: [boolean, boolean, boolean] = [
        (flags & TRACK_LOCK_X) !== 0,
        (flags & TRACK_LOCK_Y) !== 0,
        (flags & TRACK_LOCK_Z) !== 0
    ];
    const unlink: [boolean, boolean, boolean] = [
        (flags & TRACK_UNLINK_X) !== 0,
        (flags & TRACK_UNLINK_Y) !== 0,
        (flags & TRACK_UNLINK_Z) !== 0
    ];
    const lockedAxes: Array<"x" | "y" | "z"> = [];
    const unlinkedAxes: Array<"x" | "y" | "z"> = [];
    (["x", "y", "z"] as const).forEach((axis, index) => {
        if (lock[index]) lockedAxes.push(axis);
        if (unlink[index]) unlinkedAxes.push(axis);
    });
    return {
        flags,
        repeat: loopMode !== 0,
        duplicate: (flags & TRACK_REPEAT) !== 0,
        smooth: (flags & TRACK_SMOOTH) !== 0,
        loopMode,
        loopModeName: loopMode === 3 ? "loop" : loopMode === 2 ? "repeat" : loopMode === 1 ? "repeat-smooth" : "single",
        lock,
        unlink,
        lockedAxes,
        unlinkedAxes,
        lockMask: flags & (TRACK_LOCK_X | TRACK_LOCK_Y | TRACK_LOCK_Z),
        unlinkMask: flags & (TRACK_UNLINK_X | TRACK_UNLINK_Y | TRACK_UNLINK_Z)
    };
}

/** 通道附带的解析曲线描述符：可在不依赖重采样通道的情况下精确求值。 */
export interface KfAnalyticKey {
    /**
     * 关键帧帧号。
     */
    frame: number;
    /**
     * TCB/ease 参数存在位（bit0..4 分别对应五个可选 float）。
     */
    tcbFlags: number;
    /**
     * TCB tension（张力）参数。
     */
    tension: number;
    /**
     * TCB continuity（连续性）参数。
     */
    continuity: number;
    /**
     * TCB bias（偏置）参数。
     */
    bias: number;
    /**
     * 进入右 key 的 ease 系数（缓入）。
     */
    easeTo: number;
    /**
     * 离开左 key 的 ease 系数（缓出）。
     */
    easeFrom: number;
    /**
     * 向量关键值 [x, y, z]。
     */
    value?: number[];
    /**
     * 相对旋转角度（度，lib3ds 顺时针语义）。
     */
    angle?: number;
    /**
     * 相对旋转轴 [x, y, z]。
     */
    axis?: number[];
    /**
     * MORPH key 指向的目标网格对象名。
     */
    name?: string;
}

export interface KfChannelAnalytic {
    /**
     * 描述符版本号，固定为 1。
     */
    version: 1;
    /**
     * 曲线类型：vec3、rot、float 或 morph。
     */
    kind: "vec3" | "rot" | "float" | "morph";
    /**
     * 轨道类型标识（如 pos、scl、col、rot、morph、fov 等）。
     */
    trackType: string;
    /**
     * 帧率，用于帧号与秒的换算。
     */
    fps: number;
    /**
     * 原始 track flags 位掩码。
     */
    flags: number;
    /**
     * 解码后的 track flags 结构。
     */
    decodedFlags: KfTrackFlagsDecoded;
    /**
     * 原始解析关键帧数组（含 TCB/ease 信息）。
     */
    keys: KfAnalyticKey[];
    /**
     * 静态放置使用的帧号。
     */
    staticFrame: number;
    /**
     * 是否按 repeat 周期循环。
     */
    repeat: boolean;
    /**
     * 是否启用 smooth 首尾环绕。
     */
    smooth: boolean;
    /**
     * 曲线是否包含非零 ease 参数。
     */
    eased: boolean;
    /**
     * 旋转轨道是否使用四元数 squad 样条。
     */
    usesSquad?: boolean;
    /**
     * 向量轨道每轴是否保持常量（锁定或解链）。
     */
    heldAxes?: [boolean, boolean, boolean];
    /**
     * 向量轨道保持轴的常量值。
     */
    heldValues?: number[];
    /**
     * 旋转轨道是否整体保持为单一旋转。
     */
    holdRotation?: boolean;
    /**
     * 整体保持时使用的四元数。
     */
    heldRotation?: number[];
    /**
     * morph 轨道指向的目标对象名。
     */
    morphTarget?: string;
}

export interface KfKeyFrame {
    /**
     * 关键帧帧号。
     */
    frame: number;
    /**
     * TCB/ease 参数存在位。
     */
    tcbFlags: number;
    /**
     * TCB tension 参数。
     */
    tension: number;
    /**
     * TCB continuity 参数。
     */
    continuity: number;
    /**
     * TCB bias 参数。
     */
    bias: number;
    /**
     * 进入右 key 的 ease 系数。
     */
    easeTo: number;
    /**
     * 离开左 key 的 ease 系数。
     */
    easeFrom: number;
}

export interface KfVec3Key extends KfKeyFrame {
    /**
     * 向量关键值 [x, y, z]。
     */
    value: Vec3;
}

export interface KfRotKey extends KfKeyFrame {
    /**
     * 相对旋转角度（度，lib3ds 顺时针语义）。
     */
    angle: number;
    /**
     * 相对旋转轴 [x, y, z]。
     */
    axis: Vec3;
}

export interface KfFloatKey extends KfKeyFrame {
    /**
     * 标量关键值。
     */
    value: number;
}

export interface KfMorphKey extends KfKeyFrame {
    /**
     * MORPH key 指向的目标网格对象名。
     */
    name: string;
}

export type KfHideKey = KfKeyFrame;

export interface KfTrack<TKey extends KfKeyFrame> {
    /**
     * 轨道 flags（循环、平滑与锁定/解链位）。
     */
    flags: number;
    /**
     * 保留的未知 dword 字段 1，原样读取且不参与求值。
     */
    unknown1: number;
    /**
     * 保留的未知 dword 字段 2，原样读取且不参与求值。
     */
    unknown2: number;
    /**
     * 按帧号规范化后的关键帧列表。
     */
    keys: TKey[];
}

export interface KfNodeRecord {
    /**
     * 节点在 Keyframer 节点列表中的顺序索引。
     */
    index: number;
    /**
     * 节点 chunk ID（0xB001..0xB007）。
     */
    tag: number;
    /**
     * 节点类型：环境、对象、相机、目标、灯光、灯光目标或聚光灯。
     */
    type: KfNodeType;
    /**
     * 节点 ID（来自 NODE_ID 0xB030，缺省为顺序索引）。
     */
    nodeId: number;
    /**
     * 是否存在显式 NODE_ID 子块。
     */
    hasExplicitNodeId: boolean;
    /**
     * NODE_HDR 0xB010 中记录的对象名（去首尾空白）。
     */
    headerName: string;
    /**
     * INSTANCE_NAME 0xB011 中记录的实例名。
     */
    instanceName: string;
    /**
     * 用于展示与匹配的名称（优先 header，其次 instance）。
     */
    displayName: string;
    /**
     * 是否存在 NODE_HDR 子块。
     */
    hasHeader: boolean;
    /**
     * NODE_HDR 第一个 flags 字段（bit11 表示初始隐藏）。
     */
    flags1: number;
    /**
     * NODE_HDR 第二个 flags 字段。
     */
    flags2: number;
    /**
     * 父节点 ID（0xFFFF 表示无父节点）。
     */
    parentId: number;
    /**
     * 解析后的父节点索引（-1 表示根节点）。
     */
    parentIndex: number;
    /**
     * 节点枢轴（局部空间，单位与源文件一致）。
     */
    pivot: Vec3;
    /**
     * 节点包围盒（min/max）；未提供时为 undefined。
     */
    boundBox?: {
        /** 包围盒最小角。 */
        min: Vec3;
        /** 包围盒最大角。 */
        max: Vec3;
    };
    /**
     * MORPH_SMOOTH 0xB015 记录的平滑角度。
     */
    morphSmooth?: number;
    /**
     * 位置轨道（POS 0xB020）。
     */
    pos?: KfTrack<KfVec3Key>;
    /**
     * 旋转轨道（ROT 0xB021）。
     */
    rot?: KfTrack<KfRotKey>;
    /**
     * 缩放轨道（SCL 0xB022）。
     */
    scl?: KfTrack<KfVec3Key>;
    /**
     * 相机视场角轨道（FOV 0xB023）。
     */
    fov?: KfTrack<KfFloatKey>;
    /**
     * 相机/灯光滚转轨道（ROLL 0xB024）。
     */
    roll?: KfTrack<KfFloatKey>;
    /**
     * 颜色轨道（COL 0xB025）。
     */
    col?: KfTrack<KfVec3Key>;
    /**
     * MORPH 目标权重轨道（0xB026）。
     */
    morph?: KfTrack<KfMorphKey>;
    /**
     * 灯光热点角轨道（HOT 0xB027）。
     */
    hot?: KfTrack<KfFloatKey>;
    /**
     * 灯光衰减角轨道（FALL 0xB028）。
     */
    fall?: KfTrack<KfFloatKey>;
    /**
     * 显隐切换轨道（HIDE 0xB029）。
     */
    hide?: KfTrack<KfHideKey>;
}

export interface ParsedKeyframer {
    /**
     * 已解析的 Keyframer chunk 数量（用于区分是否存在 0xB000）。
     */
    chunksSeen: number;
    /**
     * 是否存在 KFHDR 0xB00A。
     */
    hasHeader: boolean;
    /**
     * KFHDR 中的 revision 字段。
     */
    revision?: number;
    /**
     * KFHDR 中记录的动画名称。
     */
    name: string;
    /**
     * KFHDR 中记录的帧数。
     */
    frames?: number;
    /**
     * KFSEG 0xB008 的时间段（start/end 帧）。
     */
    segment?: {
        /** 时间段起始帧。 */
        start: number;
        /** 时间段结束帧。 */
        end: number;
    };
    /**
     * KFCURTIME 0xB009 指定的当前帧（静态放置帧）。
     */
    currentFrame?: number;
    /**
     * 解析得到的节点列表。
     */
    nodes: KfNodeRecord[];
}

export interface KfPose {
    /**
     * 平移分量（与源文件单位一致）。
     */
    translation: Vec3;
    /**
     * 旋转四元数 (x,y,z,w)。
     */
    rotation: Quat;
    /**
     * 缩放分量。
     */
    scale: Vec3;
}

export interface KfFinalizedNode {
    /**
     * 原始节点记录。
     */
    record: KfNodeRecord;
    /**
     * 静态帧的 TRS 姿态。
     */
    pose: KfPose;
    /**
     * 局部矩阵（16 float 行主序，local = S * R * T）。
     */
    localMatrix: Float32Array;
    /**
     * 世界矩阵（行向量约定 local * parentWorld）。
     */
    worldMatrix: Float32Array;
    /**
     * 静态帧是否隐藏。
     */
    hidden: boolean;
    /**
     * 首个有效 key 的平移（缺省 [0,0,0]）。
     */
    restTranslation: Vec3;
    /**
     * 首个有效 key 的旋转四元数（缺省 [0,0,0,1]）。
     */
    restRotation: Quat;
    /**
     * 首个有效 key 的缩放（缺省 [1,1,1]）。
     */
    restScale: Vec3;
}

export interface FinalizedKeyframer {
    /**
     * 实际使用的帧率。
     */
    fps: number;
    /**
     * 静态放置帧号（KFCURTIME ?? KFSEG.start ?? 0）。
     */
    staticFrame: number;
    /**
     * 收尾后的节点列表。
     */
    nodes: KfFinalizedNode[];
    /**
     * 生成的动画 clip；没有任何动画通道时为 undefined。
     */
    clip?: AnimationClip;
    /**
     * 动画时长（帧）。
     */
    durationFrames: number;
    /**
     * 所有轨道中的最大关键帧帧号。
     */
    maxKeyFrame: number;
    /**
     * 静态帧隐藏的节点显示名列表。
     */
    hiddenNodes: string[];
    /**
     * 重复出现的节点显示名（已排序）。
     */
    duplicateNodeNames: string[];
    /**
     * 重复出现的节点 ID。
     */
    duplicateNodeIds: number[];
    /**
     * 引用了不存在父节点（或自引用）的父 ID 列表。
     */
    missingParentIds: number[];
    /**
     * 因父子层级成环而被断开为根的节点 ID。
     */
    cyclicNodeIds: number[];
    /**
     * 含 MORPH 轨道的节点显示名。
     */
    morphTrackNodes: string[];
    /**
     * 解析/求值过程中的警告信息。
     */
    warnings: string[];
    /**
     * 能力限制说明。
     */
    limitations: string[];
}

/**
 * 创建空的 Keyframer 解析结果容器。
 * @returns 尚未包含 header 或节点的空解析结果。
 */
export function createEmptyKeyframer(): ParsedKeyframer {
    return {
        chunksSeen: 0,
        hasHeader: false,
        name: "",
        nodes: []
    };
}

/**
 * 抛出带 3DS 上下文的解析错误。
 * @param context 错误所在的 chunk 或节点上下文。
 * @param message 错误说明文本。
 * @returns 该函数始终抛出 Error，不会返回。
 */
function fail(context: string, message: string): never {
    throw new Error(`ThreeDSLoader: ${context}: ${message}`);
}

/**
 * 读取一个小端 float32 数值并校验其为有限数，遇到 NaN 或 Infinity 时抛出错误。
 * @param view 底层字节视图。
 * @param offset 要读取的字节偏移。
 * @param context 错误上下文。
 * @param label 字段名称，用于错误消息。
 * @returns 校验通过的浮点数值。
 */
function readFloat32(view: DataView, offset: number, context: string, label: string): number {
    const value = view.getFloat32(offset, true);
    if (!Number.isFinite(value)) {
        fail(context, `${label} 不是有限浮点数（偏移 ${offset}）。`);
    }
    return value;
}

/**
 * 从字节视图读取 3 个连续的小端 float32 组成三维向量。
 * @param view 底层字节视图。
 * @param offset 向量的起始字节偏移。
 * @param context 错误上下文。
 * @param label 向量字段名称，用于错误消息。
 * @returns 读取得到的 [x, y, z] 向量。
 */
function readVec3(view: DataView, offset: number, context: string, label: string): Vec3 {
    return [
        readFloat32(view, offset, context, `${label}.x`),
        readFloat32(view, offset + 4, context, `${label}.y`),
        readFloat32(view, offset + 8, context, `${label}.z`)
    ];
}

/**
 * 读取以 NUL 结尾的单字节字符串（按 Latin-1 逐字节转换为字符）。
 * @param bytes 文件字节数组。
 * @param start 字符串起始偏移。
 * @param end 所在 chunk 的结束偏移（不含）。
 * @param context 错误上下文。
 * @param requireNul 缺少 NUL 终止符时是否抛出错误。
 * @returns 解码后的文本文本段及紧随其后的读取位置。
 */
function readCString(
    bytes: Uint8Array,
    start: number,
    end: number,
    context: string,
    requireNul: boolean
): {
    /** 解码得到的字符串文本。 */
    text: string;
    /** 下一个字段的读取位置（已跳过 NUL）。 */
    next: number;
} {
    let position = start;
    while (position < end && bytes[position] !== 0) position++;
    if (position >= end && requireNul) {
        fail(context, `字符串在 chunk 结束偏移 ${end} 前缺少 NUL 终止符。`);
    }
    let text = "";
    for (let i = start; i < position; i++) text += String.fromCharCode(bytes[i]);
    return { text, next: position < end ? position + 1 : end };
}

interface LocalChunk {
    /**
     * chunk 的 16 位 ID。
     */
    id: number;
    /**
     * chunk 头起始偏移。
     */
    start: number;
    /**
     * chunk 数据区起始偏移（chunk 头之后）。
     */
    dataStart: number;
    /**
     * chunk 结束偏移（不含）。
     */
    end: number;
}

/**
 * 迭代 [start, end) 范围内的 3DS chunk 头，校验长度不小于 6 且不越过父块边界。
 * @param view 底层字节视图。
 * @param start 扫描起始偏移。
 * @param end 父块结束偏移（不含）。
 * @param context 错误上下文。
 * @returns 逐个产出 chunk 的 ID 与起止偏移信息。
 */
function* iterateChunks(view: DataView, start: number, end: number, context: string): Generator<LocalChunk> {
    let position = start;
    while (position < end) {
        if (end - position < 6) {
            fail(context, `chunk 头被截断（偏移 ${position}，父块剩余 ${end - position} 字节）。`);
        }
        const id = view.getUint16(position, true);
        const length = view.getUint32(position + 2, true);
        if (length < 6) {
            fail(context, `chunk 0x${id.toString(16).toUpperCase().padStart(4, "0")} 长度非法: ${length}。`);
        }
        if (length > end - position) {
            fail(
                context,
                `chunk 0x${id.toString(16).toUpperCase().padStart(4, "0")} 长度 ${length} 超出父块边界（偏移 ${position}，剩余 ${end - position}）。`
            );
        }
        yield { id, start: position, dataStart: position + 6, end: position + length };
        position += length;
    }
}

/**
 * 把 Keyframer 节点 chunk ID 映射为节点类型；未知 ID 返回 undefined。
 * @param tag 节点 chunk 的 16 位 ID。
 * @returns 节点类型；无法识别时返回 undefined。
 */
function nodeTypeForTag(tag: number): KfNodeType | undefined {
    switch (tag) {
        case KF.AMBIENT_NODE: return "ambient";
        case KF.OBJECT_NODE: return "object";
        case KF.CAMERA_NODE: return "camera";
        case KF.TARGET_NODE: return "target";
        case KF.LIGHT_NODE: return "light";
        case KF.LIGHT_TARGET_NODE: return "lightTarget";
        case KF.SPOTLIGHT_NODE: return "spot";
        default: return undefined;
    }
}

/**
 * 按帧号稳定排序关键帧，并用后出现的同帧 key 覆盖先出现的 key（与 lib3ds 插入语义一致）。
 * @param keys 待规范化的关键帧数组。
 * @returns 排序并去重后的新数组。
 */
function normalizeKeys<TKey extends KfKeyFrame>(keys: TKey[]): TKey[] {
    const indexed = keys.map((key, index) => ({ key, index }));
    indexed.sort((a, b) => a.key.frame - b.key.frame || a.index - b.index);
    const out: TKey[] = [];
    for (const item of indexed) {
        if (out.length > 0 && out[out.length - 1].frame === item.key.frame) {
            // lib3ds 按帧号有序插入 key，并覆盖同一帧已存在的 key。
            out[out.length - 1] = item.key;
        } else {
            out.push(item.key);
        }
    }
    return out;
}

type TrackValueKind = "vec3" | "rot" | "float" | "morph" | "hide";

/**
 * 返回每种 Keyframer 轨道值在编码中至少占用的字节数。
 * @param kind 轨道值类型。
 * @returns 单个 key 值的最小字节数。
 */
function valueMinBytes(kind: TrackValueKind): number {
    switch (kind) {
        case "vec3": return 12;
        case "rot": return 16;
        case "float": return 4;
        case "morph": return 1;
        case "hide": return 0;
    }
}

/**
 * 解析一个 Keyframer track chunk（flags、两个未知字段、keyCount 与全部关键帧），并严格校验边界与数值。
 * @param bytes 文件字节数组（用于读取 morph key 的名称）。
 * @param view 底层字节视图。
 * @param chunk track chunk 的边界信息。
 * @param kind 轨道值类型。
 * @param context 错误上下文。
 * @returns 解析后的轨道，其关键帧已按帧号规范化。
 */
function parseTrackChunk<TKey extends KfKeyFrame>(
    bytes: Uint8Array,
    view: DataView,
    chunk: LocalChunk,
    kind: TrackValueKind,
    context: string
): KfTrack<TKey> {
    const length = chunk.end - chunk.dataStart;
    if (length < 14) {
        fail(context, `track 头截断：需要 14 字节，实际 ${length}。`);
    }
    let position = chunk.dataStart;
    const flags = view.getUint16(position, true);
    const unknown1 = view.getUint32(position + 2, true);
    const unknown2 = view.getUint32(position + 6, true);
    const keyCount = view.getUint32(position + 10, true);
    position += 14;
    const remaining = chunk.end - position;
    const minKeyBytes = 6 + valueMinBytes(kind);
    if (minKeyBytes > 0 && keyCount > Math.floor(remaining / minKeyBytes)) {
        fail(
            context,
            `track keyCount=${keyCount} 超出 chunk 剩余 ${remaining} 字节（每 key 至少 ${minKeyBytes} 字节）。`
        );
    }
    const keys: TKey[] = [];
    for (let i = 0; i < keyCount; i++) {
        const keyContext = `${context} key[${i}]`;
        if (position + 6 > chunk.end) {
            fail(keyContext, `key 头截断（偏移 ${position}，剩余 ${chunk.end - position}）。`);
        }
        const frame = view.getUint32(position, true);
        const tcbFlags = view.getUint16(position + 4, true);
        position += 6;
        let tension = 0;
        let continuity = 0;
        let bias = 0;
        let easeTo = 0;
        let easeFrom = 0;
        for (let bit = 0; bit < 5; bit++) {
            if ((tcbFlags & (1 << bit)) === 0) continue;
            if (position + 4 > chunk.end) {
                fail(keyContext, `TCB 参数截断（tcbFlags=0x${tcbFlags.toString(16)}）。`);
            }
            const value = readFloat32(view, position, keyContext, `tcb[${bit}]`);
            position += 4;
            if (bit === 0) tension = value;
            else if (bit === 1) continuity = value;
            else if (bit === 2) bias = value;
            else if (bit === 3) easeTo = value;
            else easeFrom = value;
        }
        const base = { frame, tcbFlags, tension, continuity, bias, easeTo, easeFrom };
        if (kind === "vec3") {
            if (position + 12 > chunk.end) {
                fail(keyContext, `vec3 key 值截断（偏移 ${position}，剩余 ${chunk.end - position}）。`);
            }
            const value = readVec3(view, position, keyContext, "value");
            position += 12;
            keys.push({ ...base, value } as unknown as TKey);
        } else if (kind === "rot") {
            if (position + 16 > chunk.end) {
                fail(keyContext, `rotation key 值截断（偏移 ${position}，剩余 ${chunk.end - position}）。`);
            }
            const angle = readFloat32(view, position, keyContext, "angle");
            const axis = readVec3(view, position + 4, keyContext, "axis");
            position += 16;
            keys.push({ ...base, angle, axis } as unknown as TKey);
        } else if (kind === "float") {
            if (position + 4 > chunk.end) {
                fail(keyContext, `float key 值截断（偏移 ${position}，剩余 ${chunk.end - position}）。`);
            }
            const value = readFloat32(view, position, keyContext, "value");
            position += 4;
            keys.push({ ...base, value } as unknown as TKey);
        } else if (kind === "morph") {
            const { text, next } = readCString(bytes, position, chunk.end, keyContext, true);
            position = next;
            keys.push({ ...base, name: text } as unknown as TKey);
        } else {
            keys.push({ ...base } as TKey);
        }
    }
    if (position !== chunk.end) {
        fail(
            context,
            `track 长度与 keyCount=${keyCount} 不一致：key 之后仍有 ${chunk.end - position} 字节。`
        );
    }
    return {
        flags,
        unknown1,
        unknown2,
        keys: normalizeKeys(keys)
    };
}

/**
 * 解析一个 Keyframer 节点 chunk 及其子块（节点标识、名称、枢轴、包围盒与全部动画轨道）。
 * @param bytes 文件字节数组。
 * @param view 底层字节视图。
 * @param chunk 节点 chunk 的边界信息。
 * @param type 由 chunk 标签决定的节点类型。
 * @param index 节点在 Keyframer 节点列表中的顺序索引。
 * @param context 错误上下文。
 * @param onUnknown 遇到未知子块 ID 时调用的回调。
 * @returns 填充完成的节点记录。
 */
function parseNodeChunk(
    bytes: Uint8Array,
    view: DataView,
    chunk: LocalChunk,
    type: KfNodeType,
    index: number,
    context: string,
    onUnknown: (id: number) => void
): KfNodeRecord {
    const node: KfNodeRecord = {
        index,
        tag: chunk.id,
        type,
        nodeId: index,
        hasExplicitNodeId: false,
        headerName: "",
        instanceName: "",
        displayName: "",
        hasHeader: false,
        flags1: 0,
        flags2: 0,
        parentId: NO_PARENT,
        parentIndex: -1,
        pivot: [0, 0, 0]
    };
    const nodeContext = `${context} node[${index}]`;
    for (const sub of iterateChunks(view, chunk.dataStart, chunk.end, nodeContext)) {
        const length = sub.end - sub.dataStart;
        switch (sub.id) {
            case KF.NODE_ID: {
                if (length !== 2) fail(nodeContext, `NODE_ID 0xB030 长度应为 2 字节，实际 ${length}。`);
                node.nodeId = view.getUint16(sub.dataStart, true);
                node.hasExplicitNodeId = true;
                break;
            }
            case KF.NODE_HDR: {
                const { text, next } = readCString(bytes, sub.dataStart, sub.end, `${nodeContext} 0xB010`, true);
                if (next + 6 > sub.end) {
                    fail(nodeContext, `NODE_HDR 0xB010 截断：名称后需要 6 字节（flags1/flags2/parent），剩余 ${sub.end - next}。`);
                }
                if (next + 6 !== sub.end) {
                    fail(nodeContext, `NODE_HDR 0xB010 长度与字段不一致：多余 ${sub.end - (next + 6)} 字节。`);
                }
                node.headerName = text.trim();
                node.flags1 = view.getUint16(next, true);
                node.flags2 = view.getUint16(next + 2, true);
                node.parentId = view.getUint16(next + 4, true);
                node.hasHeader = true;
                break;
            }
            case KF.INSTANCE_NAME: {
                node.instanceName = readCString(
                    bytes,
                    sub.dataStart,
                    sub.end,
                    `${nodeContext} 0xB011`,
                    true
                ).text.trim();
                break;
            }
            case KF.PIVOT: {
                if (length !== 12) fail(nodeContext, `PIVOT 0xB013 长度应为 12 字节，实际 ${length}。`);
                node.pivot = readVec3(view, sub.dataStart, nodeContext, "pivot");
                break;
            }
            case KF.BOUNDBOX: {
                if (length !== 24) fail(nodeContext, `BOUNDBOX 0xB014 长度应为 24 字节，实际 ${length}。`);
                node.boundBox = {
                    min: readVec3(view, sub.dataStart, nodeContext, "bbox.min"),
                    max: readVec3(view, sub.dataStart + 12, nodeContext, "bbox.max")
                };
                break;
            }
            case KF.MORPH_SMOOTH: {
                if (length !== 4) fail(nodeContext, `MORPH_SMOOTH 0xB015 长度应为 4 字节，实际 ${length}。`);
                node.morphSmooth = readFloat32(view, sub.dataStart, nodeContext, "morphSmooth");
                break;
            }
            case KF.POS_TRACK:
                node.pos = parseTrackChunk<KfVec3Key>(bytes, view, sub, "vec3", `${nodeContext} POS_TRACK`);
                break;
            case KF.ROT_TRACK:
                node.rot = parseTrackChunk<KfRotKey>(bytes, view, sub, "rot", `${nodeContext} ROT_TRACK`);
                break;
            case KF.SCL_TRACK:
                node.scl = parseTrackChunk<KfVec3Key>(bytes, view, sub, "vec3", `${nodeContext} SCL_TRACK`);
                break;
            case KF.FOV_TRACK:
                node.fov = parseTrackChunk<KfFloatKey>(bytes, view, sub, "float", `${nodeContext} FOV_TRACK`);
                break;
            case KF.ROLL_TRACK:
                node.roll = parseTrackChunk<KfFloatKey>(bytes, view, sub, "float", `${nodeContext} ROLL_TRACK`);
                break;
            case KF.COL_TRACK:
                node.col = parseTrackChunk<KfVec3Key>(bytes, view, sub, "vec3", `${nodeContext} COL_TRACK`);
                break;
            case KF.MORPH_TRACK:
                node.morph = parseTrackChunk<KfMorphKey>(bytes, view, sub, "morph", `${nodeContext} MORPH_TRACK`);
                break;
            case KF.HOT_TRACK:
                node.hot = parseTrackChunk<KfFloatKey>(bytes, view, sub, "float", `${nodeContext} HOT_TRACK`);
                break;
            case KF.FALL_TRACK:
                node.fall = parseTrackChunk<KfFloatKey>(bytes, view, sub, "float", `${nodeContext} FALL_TRACK`);
                break;
            case KF.HIDE_TRACK:
                node.hide = parseTrackChunk<KfHideKey>(bytes, view, sub, "hide", `${nodeContext} HIDE_TRACK`);
                break;
            default:
                onUnknown(sub.id);
                break;
        }
    }
    const displayFromHeader = node.headerName && node.headerName !== "$$$DUMMY" ? node.headerName : "";
    node.displayName = displayFromHeader || node.instanceName || (node.headerName === "$$$DUMMY" ? "$$$DUMMY" : "");
    if (!node.displayName) node.displayName = `Node_${index + 1}`;
    return node;
}

/**
 * 解析 Keyframer (0xB000) chunk 的子块，填充 header、时间段、当前帧与节点数组。
 * @param bytes 文件字节数组。
 * @param view 底层字节视图。
 * @param dataStart chunk 数据区起始偏移（chunk 头之后）。
 * @param end chunk 结束偏移（不含）。
 * @param kf 待填充的 Keyframer 解析结果。
 * @param context 错误上下文。
 * @param onUnknown 未知子块 ID 的回调。
 * @returns 无返回值；解析结果写入 kf。
 */
export function parseKeyframerChunk(
    bytes: Uint8Array,
    view: DataView,
    dataStart: number,
    end: number,
    kf: ParsedKeyframer,
    context: string,
    onUnknown: (id: number) => void
): void {
    kf.chunksSeen++;
    for (const chunk of iterateChunks(view, dataStart, end, context)) {
        const length = chunk.end - chunk.dataStart;
        switch (chunk.id) {
            case KF.HEADER: {
                if (length < 2) fail(context, `KFHDR 0xB00A 截断：需要至少 2 字节 revision，实际 ${length}。`);
                const revision = view.getUint16(chunk.dataStart, true);
                const { text, next } = readCString(bytes, chunk.dataStart + 2, chunk.end, `${context} KFHDR`, true);
                if (next + 4 > chunk.end) {
                    fail(context, `KFHDR 0xB00A 截断：名称后需要 4 字节帧数，剩余 ${chunk.end - next}。`);
                }
                if (next + 4 !== chunk.end) {
                    fail(context, `KFHDR 0xB00A 长度与字段不一致：多余 ${chunk.end - (next + 4)} 字节。`);
                }
                kf.hasHeader = true;
                kf.revision = revision;
                kf.name = text;
                kf.frames = view.getUint32(next, true);
                break;
            }
            case KF.SEGMENT: {
                if (length !== 8) fail(context, `KFSEG 0xB008 长度应为 8 字节，实际 ${length}。`);
                const start = view.getUint32(chunk.dataStart, true);
                const stop = view.getUint32(chunk.dataStart + 4, true);
                if (start > stop) {
                    fail(context, `KFSEG 0xB008 起始帧 ${start} 大于结束帧 ${stop}。`);
                }
                kf.segment = { start, end: stop };
                break;
            }
            case KF.CURRENT_TIME: {
                if (length !== 4) fail(context, `KFCURTIME 0xB009 长度应为 4 字节，实际 ${length}。`);
                kf.currentFrame = view.getUint32(chunk.dataStart, true);
                break;
            }
            case KF.VIEWPORT_LAYOUT:
            case KF.DEFAULT_VIEW:
                // Keyframer 的视口元数据（布局与编辑器一致），不属于模型数据。
                break;
            default: {
                const type = nodeTypeForTag(chunk.id);
                if (type) {
                    const index = kf.nodes.length;
                    const node = parseNodeChunk(
                        bytes,
                        view,
                        chunk,
                        type,
                        index,
                        context,
                        onUnknown
                    );
                    kf.nodes.push(node);
                } else {
                    onUnknown(chunk.id);
                }
                break;
            }
        }
    }
}

/**
 * 判断关键帧序列是否设置了非零的 ease（easeTo/easeFrom）参数。
 * @param keys 待检查的关键帧序列。
 * @returns 存在有效 ease 参数时返回 true。
 */
function usesEase(keys: readonly KfKeyFrame[]): boolean {
    for (const key of keys) {
        if ((key.tcbFlags & (KEY_EASE_TO | KEY_EASE_FROM)) === 0) continue;
        if (key.easeTo !== 0 || key.easeFrom !== 0) return true;
    }
    return false;
}

/**
 * 把段内线性时间参数 u 映射为带 ease-in/ease-out 的插值参数（lib3ds 缓动公式）。
 * @param u 当前段内归一化时间 0..1。
 * @param easeFrom 离开左 key 的 ease 系数。
 * @param easeTo 进入右 key 的 ease 系数。
 * @returns 缓动后的参数，钳制在 0..1。
 */
function applyEase(u: number, easeFrom: number, easeTo: number): number {
    let a = Number.isFinite(easeFrom) && easeFrom > 0 ? easeFrom : 0;
    let b = Number.isFinite(easeTo) && easeTo > 0 ? easeTo : 0;
    if (a === 0 && b === 0) return u;
    const sum = a + b;
    if (sum > 1) {
        a /= sum;
        b /= sum;
    }
    const k = 1 / (2 - a - b);
    let result: number;
    if (a > 0 && u < a) result = (k / a) * u * u;
    else if (b > 0 && u > 1 - b) result = 1 - (k / b) * (1 - u) * (1 - u);
    else result = (2 * u - a) * k;
    return result < 0 ? 0 : result > 1 ? 1 : result;
}

interface TcbWeights {
    /**
     * 中心 key 侧连接前段的切线权重。
     */
    ksm: number;
    /**
     * 中心 key 侧连接后段的切线权重。
     */
    ksp: number;
    /**
     * 相邻 key 侧连接前段的切线权重。
     */
    kdm: number;
    /**
     * 相邻 key 侧连接后段的切线权重。
     */
    kdp: number;
}

/**
 * 计算 lib3ds TCB 样条在中心 key 上的四个 Hermite 切线权重（含非均匀帧间距与 continuity 修正）。
 * @param p 前一个取样关键帧，可缺省。
 * @param cp 紧邻的前一个控制关键帧；缺省时使用当前 key。
 * @param c 当前关键帧，提供 tension/continuity/bias。
 * @param cn 紧邻的后一个控制关键帧；缺省时使用当前 key。
 * @param n 后一个取样关键帧，可缺省。
 * @returns 四个切线权重 ksm、ksp、kdm、kdp。
 */
function tcbWeights(
    p: KfKeyFrame | undefined,
    cp: KfKeyFrame | undefined,
    c: KfKeyFrame,
    cn: KfKeyFrame | undefined,
    n: KfKeyFrame | undefined
): TcbWeights {
    const control = cp ?? c;
    const nextControl = cn ?? c;
    let fp = 1;
    let fn = 1;
    if (p && n) {
        const dt = 0.5 * ((control.frame - p.frame) + (n.frame - nextControl.frame));
        if (dt !== 0) {
            fp = (control.frame - p.frame) / dt;
            fn = (n.frame - nextControl.frame) / dt;
        }
        const cc = Math.abs(c.continuity);
        fp = fp + cc - cc * fp;
        fn = fn + cc - cc * fn;
    }
    const cm = 1 - c.continuity;
    const tm = 0.5 * (1 - c.tension);
    const cp2 = 2 - cm;
    const bm = 1 - c.bias;
    const bp = 2 - bm;
    const tmcm = tm * cm;
    const tmcp = tm * cp2;
    return {
        ksm: tmcm * bp * fp,
        ksp: tmcp * bm * fp,
        kdm: tmcp * bp * fn,
        kdp: tmcm * bm * fn
    };
}

/**
 * 判断向量轨道的指定轴是否被锁定或解链（该轴保持常量）。
 * @param flags 轨道 flags 位掩码。
 * @param axis 轴索引：0=X、1=Y、2=Z。
 * @returns 该轴被锁定或解链时返回 true。
 */
function isVecAxisHeld(flags: number, axis: number): boolean {
    const lockBits = [TRACK_LOCK_X, TRACK_LOCK_Y, TRACK_LOCK_Z];
    const unlinkBits = [TRACK_UNLINK_X, TRACK_UNLINK_Y, TRACK_UNLINK_Z];
    return (flags & (lockBits[axis] | unlinkBits[axis])) !== 0;
}

/**
 * 判断标量轨道是否被锁定或解链（保持常量）。
 * @param flags 轨道 flags 位掩码。
 * @returns 标量被锁定时返回 true。
 */
function isScalarHeld(flags: number): boolean {
    return (flags & (TRACK_LOCK_X | TRACK_UNLINK_X)) !== 0;
}

/**
 * 判断旋转轨道是否三轴全部锁定或全部解链（整体保持为同一旋转）。
 * @param flags 轨道 flags 位掩码。
 * @returns 旋转需整体保持时返回 true。
 */
function isRotationHeld(flags: number): boolean {
    const allLocked = (flags & (TRACK_LOCK_X | TRACK_LOCK_Y | TRACK_LOCK_Z)) ===
        (TRACK_LOCK_X | TRACK_LOCK_Y | TRACK_LOCK_Z);
    const allUnlinked = (flags & (TRACK_UNLINK_X | TRACK_UNLINK_Y | TRACK_UNLINK_Z)) ===
        (TRACK_UNLINK_X | TRACK_UNLINK_Y | TRACK_UNLINK_Z);
    return allLocked || allUnlinked;
}

/**
 * 将帧号映射到循环轨道的一个周期内：仅当 repeat 且帧号超过末 key 帧时回绕；回绕后落在周期边界时回到首 key（Repeat 重新开始 key 序列）。
 * @param repeat 是否为循环轨道。
 * @param keys 按帧号排序的关键帧序列。
 * @param frame 待求值的帧号。
 * @returns 回绕后的帧号；未循环或周期无效时原样返回。
 */
function resolveTrackFrame(repeat: boolean, keys: readonly KfKeyFrame[], frame: number): number {
    if (!repeat || keys.length < 2) return frame;
    const first = keys[0].frame;
    const last = keys[keys.length - 1].frame;
    const period = last - first;
    if (!(period > 0) || frame <= last) return frame;
    const wrapped = first + ((frame - first) % period);
    return wrapped >= last ? first : wrapped;
}

interface VecCurve {
    /**
     * 规范化后的向量关键帧。
     */
    keys: KfVec3Key[];
    /**
     * 各 key 的入切线数组。
     */
    ds: Vec3[];
    /**
     * 各 key 的出切线数组。
     */
    dd: Vec3[];
    /**
     * 是否启用 smooth 环绕切线。
     */
    smooth: boolean;
}

/**
 * 为向量轨道预计算每个 key 的入/出 Hermite 切线，并处理首尾边界与 smooth 环绕。
 * @param track 原始向量轨道。
 * @returns 包含关键帧、切线数组与 smooth 标志的曲线数据。
 */
function prepareVecCurve(track: KfTrack<KfVec3Key>): VecCurve {
    const keys = track.keys;
    const ds: Vec3[] = keys.map(() => [0, 0, 0] as Vec3);
    const dd: Vec3[] = keys.map(() => [0, 0, 0] as Vec3);
    const n = keys.length;
    const smooth = (track.flags & TRACK_SMOOTH) !== 0;
    if (n > 1) {
        if (smooth) {
            setupVecKey(keys, ds, dd, 0, keys[n - 2], keys[n - 1], keys[0], keys[0], keys[1]);
        } else {
            setupVecKey(keys, ds, dd, 0, undefined, undefined, keys[0], undefined, keys[1]);
        }
        for (let i = 1; i < n - 1; i++) {
            setupVecKey(keys, ds, dd, i, keys[i - 1], undefined, keys[i], undefined, keys[i + 1]);
        }
        if (smooth) {
            setupVecKey(keys, ds, dd, n - 1, keys[n - 2], undefined, keys[n - 1], keys[0], keys[1]);
        } else {
            setupVecKey(keys, ds, dd, n - 1, keys[n - 2], undefined, keys[n - 1], undefined, undefined);
        }
    }
    return { keys, ds, dd, smooth };
}

interface VecEval {
    /**
     * 求值上下文类型，固定为 vec3。
     */
    kind: "vec3";
    /**
     * 轨道类型标识（pos、scl、col 等）。
     */
    trackType: string;
    /**
     * 原始向量轨道（保留 flags 与原始 key）。
     */
    rawTrack: KfTrack<KfVec3Key>;
    /**
     * 静态帧帧号。
     */
    staticFrame: number;
    /**
     * 应用保持语义后的关键帧。
     */
    keys: KfVec3Key[];
    /**
     * 各 key 的入切线。
     */
    ds: Vec3[];
    /**
     * 各 key 的出切线。
     */
    dd: Vec3[];
    /**
     * 是否应用 ease 缓动。
     */
    eased: boolean;
    /**
     * 是否按周期回绕。
     */
    repeat: boolean;
    /**
     * 是否启用 smooth 切线环绕。
     */
    smooth: boolean;
    /**
     * 各轴是否保持常量。
     */
    heldAxes: [boolean, boolean, boolean];
    /**
     * 保持轴的常量值。
     */
    heldValues: Vec3;
    /**
     * 按帧求值的闭包。
     */
    sampler: (frame: number) => Vec3;
    /**
     * 输出的插值类型（CUBICSPLINE 或 LINEAR）。
     */
    interpolation: "LINEAR" | "CUBICSPLINE";
    /**
     * 是否已重采样为密集 LINEAR 采样。
     */
    resampled: boolean;
}

/**
 * 在给定帧求值向量 TCB/ease 曲线；帧位于首尾之外时钳制到端点 key。
 * @param keys 规范化后的向量关键帧。
 * @param ds 各 key 的入切线数组。
 * @param dd 各 key 的出切线数组。
 * @param eased 是否应用 ease 缓动。
 * @param repeat 是否按周期回绕帧号。
 * @param frame 待求值的帧号。
 * @param fallback 没有 key 时返回的备用向量。
 * @returns 插值得到的向量。
 */
function evaluateVecCore(
    keys: KfVec3Key[],
    ds: Vec3[],
    dd: Vec3[],
    eased: boolean,
    repeat: boolean,
    frame: number,
    fallback: Vec3
): Vec3 {
    const out: Vec3 = [0, 0, 0];
    evaluateVecCoreInto(keys, ds, dd, eased, repeat, frame, fallback, out, 0);
    return out;
}

/**
 * 在指定帧求值向量 TCB/ease 曲线并直接写入目标数组，避免逐帧创建临时 Vec3。
 * @param keys 规范化后的向量关键帧。
 * @param ds 各 key 的入切线数组。
 * @param dd 各 key 的出切线数组。
 * @param eased 是否应用 ease 缓动。
 * @param repeat 是否按周期回绕帧号。
 * @param frame 待求值的帧号。
 * @param fallback 没有 key 时使用的备用向量。
 * @param out 接收三个分量的目标数组。
 * @param offset 写入 out 的起始偏移。
 * @returns 无返回值；结果写入 out[offset..offset+3)。
 */
function evaluateVecCoreInto(
    keys: KfVec3Key[],
    ds: Vec3[],
    dd: Vec3[],
    eased: boolean,
    repeat: boolean,
    frame: number,
    fallback: Vec3,
    out: Float32Array | Vec3 | number[],
    offset: number
): void {
    if (keys.length === 0) {
        out[offset] = fallback[0];
        out[offset + 1] = fallback[1];
        out[offset + 2] = fallback[2];
        return;
    }
    const resolved = resolveTrackFrame(repeat, keys, frame);
    if (keys.length === 1 || resolved <= keys[0].frame) {
        const value = keys[0].value;
        out[offset] = value[0];
        out[offset + 1] = value[1];
        out[offset + 2] = value[2];
        return;
    }
    const last = keys[keys.length - 1];
    if (resolved >= last.frame) {
        out[offset] = last.value[0];
        out[offset + 1] = last.value[1];
        out[offset + 2] = last.value[2];
        return;
    }
    const segment = findSegment(keys, resolved);
    if (!segment) {
        out[offset] = last.value[0];
        out[offset + 1] = last.value[1];
        out[offset + 2] = last.value[2];
        return;
    }
    const left = keys[segment.index];
    const right = keys[segment.index + 1];
    const u = eased
        ? applyEase(segment.u, left.easeFrom, right.easeTo)
        : segment.u;
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    const outTangent = dd[segment.index];
    const inTangent = ds[segment.index + 1];
    for (let j = 0; j < 3; j++) {
        out[offset + j] = h00 * left.value[j] + h10 * outTangent[j] + h01 * right.value[j] + h11 * inTangent[j];
    }
}

/**
 * 构建向量轨道的求值上下文：预计算切线、ease/repeat 标志，并应用锁定/解链轴的保持语义。
 * @param track 原始向量轨道。
 * @param [staticFrame] 用于计算锁定轴保持值的静态帧。
 * @param [trackType] 轨道类型标识（pos、scl、col 等）。
 * @returns 向量求值上下文。
 */
function buildVecEval(
    track: KfTrack<KfVec3Key>,
    staticFrame = 0,
    trackType = "vector"
): VecEval {
    const curve = prepareVecCurve(track);
    const flags = track.flags;
    const eased = usesEase(curve.keys);
    const repeat = (flags & TRACK_LOOP_MASK) !== 0;
    const heldAxes: [boolean, boolean, boolean] = [
        isVecAxisHeld(flags, 0),
        isVecAxisHeld(flags, 1),
        isVecAxisHeld(flags, 2)
    ];
    let keys = curve.keys;
    let ds = curve.ds;
    let dd = curve.dd;
    const heldValues: Vec3 = [
        curve.keys[0]?.value[0] ?? 0,
        curve.keys[0]?.value[1] ?? 0,
        curve.keys[0]?.value[2] ?? 0
    ];
    if (heldAxes[0] || heldAxes[1] || heldAxes[2]) {
        const atStatic = curve.keys.length > 0
            ? evaluateVecCore(curve.keys, curve.ds, curve.dd, eased, repeat, staticFrame, heldValues)
            : heldValues;
        for (let axis = 0; axis < 3; axis++) {
            if (!heldAxes[axis]) continue;
            if ((flags & [TRACK_LOCK_X, TRACK_LOCK_Y, TRACK_LOCK_Z][axis]) !== 0) {
                heldValues[axis] = atStatic[axis];
            } else {
                heldValues[axis] = curve.keys[0]?.value[axis] ?? 0;
            }
        }
        keys = curve.keys.map(key => ({
            ...key,
            value: [
                heldAxes[0] ? heldValues[0] : key.value[0],
                heldAxes[1] ? heldValues[1] : key.value[1],
                heldAxes[2] ? heldValues[2] : key.value[2]
            ] as Vec3
        }));
        ds = curve.ds.map(tangent => [
            heldAxes[0] ? 0 : tangent[0],
            heldAxes[1] ? 0 : tangent[1],
            heldAxes[2] ? 0 : tangent[2]
        ] as Vec3);
        dd = curve.dd.map(tangent => [
            heldAxes[0] ? 0 : tangent[0],
            heldAxes[1] ? 0 : tangent[1],
            heldAxes[2] ? 0 : tangent[2]
        ] as Vec3);
    }
    const resampled = eased || repeat;
    const evalData: VecEval = {
        kind: "vec3",
        trackType,
        rawTrack: track,
        staticFrame,
        keys,
        ds,
        dd,
        eased,
        repeat,
        smooth: curve.smooth,
        heldAxes,
        heldValues,
        sampler:
            /**
             * 按帧求值已应用保持语义的向量曲线。
             * @param frame 待求值的帧号。
             * @returns 插值得到的向量。
             */
            (frame: number) => evaluateVecCore(keys, ds, dd, eased, repeat, frame, heldValues),
        interpolation: resampled ? "LINEAR" : "CUBICSPLINE",
        resampled
    };
    return evalData;
}

/**
 * 在指定帧求值已构建的向量轨道；没有关键帧时返回备用值。
 * @param evalData 向量求值上下文。
 * @param frame 待求值的帧号。
 * @param fallback 无关键帧时的备用向量。
 * @returns 插值得到的向量。
 */
function evaluateVec(evalData: VecEval, frame: number, fallback: Vec3): Vec3 {
    if (evalData.keys.length === 0) return [fallback[0], fallback[1], fallback[2]];
    return evalData.sampler(frame);
}

/**
 * 为单个向量 key 计算入/出 Hermite 切线（含首尾边界与 smooth 环绕语义）。
 * @param keys 完整的关键帧序列。
 * @param ds 入切线输出数组。
 * @param dd 出切线输出数组。
 * @param index 当前 key 在 keys 中的索引。
 * @param p 前一个取样关键帧，可缺省。
 * @param cp 前一个控制关键帧，可缺省。
 * @param c 当前关键帧。
 * @param cn 后一个控制关键帧，可缺省。
 * @param n 后一个取样关键帧，可缺省。
 * @returns 无返回值；切线写入 ds/dd。
 */
function setupVecKey(
    keys: KfVec3Key[],
    ds: Vec3[],
    dd: Vec3[],
    index: number,
    p: KfVec3Key | undefined,
    cp: KfVec3Key | undefined,
    c: KfVec3Key,
    cn: KfVec3Key | undefined,
    n: KfVec3Key | undefined
): void {
    if (!p && !n) {
        ds[index] = [0, 0, 0];
        dd[index] = [0, 0, 0];
        return;
    }
    if (p && n) {
        const w = tcbWeights(p, cp, c, cn, n);
        for (let j = 0; j < 3; j++) {
            const np = c.value[j] - p.value[j];
            const nn = n.value[j] - c.value[j];
            ds[index][j] = w.ksm * np + w.ksp * nn;
            dd[index][j] = w.kdm * np + w.kdp * nn;
        }
    } else if (p) {
        for (let j = 0; j < 3; j++) {
            const np = c.value[j] - p.value[j];
            ds[index][j] = np;
            dd[index][j] = np;
        }
    } else if (n) {
        for (let j = 0; j < 3; j++) {
            const nn = n.value[j] - c.value[j];
            ds[index][j] = nn;
            dd[index][j] = nn;
        }
    }
}


/**
 * 二分查找包含指定帧的相邻 key 段，并返回段索引与归一化位置 u。
 * @param keys 按帧号排序的关键帧序列。
 * @param frame 待查找的帧号。
 * @returns 段索引 index 与段内参数 u；帧不在任何段内时返回 undefined。
 */
function findSegment(keys: readonly KfKeyFrame[], frame: number): {
    /** 当前段左 key 的索引。 */
    index: number;
    /** 段内归一化位置 0..1。 */
    u: number;
} | undefined {
    if (keys.length < 2) return undefined;
    if (frame <= keys[0].frame) return undefined;
    const last = keys.length - 1;
    if (frame >= keys[last].frame) return undefined;
    let lo = 0;
    let hi = last;
    while (lo < hi - 1) {
        const mid = (lo + hi) >> 1;
        if (keys[mid].frame <= frame) lo = mid;
        else hi = mid;
    }
    const f0 = keys[lo].frame;
    const f1 = keys[hi].frame;
    const span = f1 - f0;
    if (!(span > 0)) return undefined;
    return { index: lo, u: (frame - f0) / span };
}

// ---------------------------------------------------------------------------
// 标量 / 颜色（单分量 TCB）求值
// ---------------------------------------------------------------------------

interface ScalarCurve {
    /**
     * 标量关键帧序列。
     */
    keys: KfFloatKey[];
    /**
     * 各 key 的入切线。
     */
    ds: number[];
    /**
     * 各 key 的出切线。
     */
    dd: number[];
    /**
     * 是否启用 smooth 环绕切线。
     */
    smooth: boolean;
}

/**
 * 为单个标量 key 计算入/出 TCB Hermite 切线。
 * @param ds 入切线输出数组。
 * @param dd 出切线输出数组。
 * @param index 当前 key 在 keys 中的索引。
 * @param p 前一个取样关键帧，可缺省。
 * @param cp 前一个控制关键帧，可缺省。
 * @param c 当前关键帧。
 * @param cn 后一个控制关键帧，可缺省。
 * @param n 后一个取样关键帧，可缺省。
 * @returns 无返回值；切线写入 ds/dd。
 */
function setupScalarKey(
    ds: number[],
    dd: number[],
    index: number,
    p: KfKeyFrame | undefined,
    cp: KfKeyFrame | undefined,
    c: KfFloatKey,
    cn: KfKeyFrame | undefined,
    n: KfKeyFrame | undefined
): void {
    if (!p && !n) {
        ds[index] = 0;
        dd[index] = 0;
        return;
    }
    if (p && n) {
        const w = tcbWeights(p, cp, c, cn, n);
        const np = c.value - (p as KfFloatKey).value;
        const nn = (n as KfFloatKey).value - c.value;
        ds[index] = w.ksm * np + w.ksp * nn;
        dd[index] = w.kdm * np + w.kdp * nn;
    } else if (p) {
        const np = c.value - (p as KfFloatKey).value;
        ds[index] = np;
        dd[index] = np;
    } else if (n) {
        const nn = (n as KfFloatKey).value - c.value;
        ds[index] = nn;
        dd[index] = nn;
    }
}

/**
 * 为标量轨道预计算全部 Hermite 切线，并处理首尾边界与 smooth 环绕。
 * @param keys 标量关键帧序列。
 * @param flags 轨道 flags（读取 smooth 位）。
 * @returns 包含关键帧、切线数组与 smooth 标志的曲线数据。
 */
function prepareScalarCurve(keys: KfFloatKey[], flags: number): ScalarCurve {
    const ds: number[] = keys.map(() => 0);
    const dd: number[] = keys.map(() => 0);
    const n = keys.length;
    const smooth = (flags & TRACK_SMOOTH) !== 0;
    if (n > 1) {
        if (smooth) {
            setupScalarKey(ds, dd, 0, keys[n - 2], keys[n - 1], keys[0], keys[0], keys[1]);
        } else {
            setupScalarKey(ds, dd, 0, undefined, undefined, keys[0], undefined, keys[1]);
        }
        for (let i = 1; i < n - 1; i++) {
            setupScalarKey(ds, dd, i, keys[i - 1], undefined, keys[i], undefined, keys[i + 1]);
        }
        if (smooth) {
            setupScalarKey(ds, dd, n - 1, keys[n - 2], undefined, keys[n - 1], keys[0], keys[1]);
        } else {
            setupScalarKey(ds, dd, n - 1, keys[n - 2], undefined, keys[n - 1], undefined, undefined);
        }
    }
    return { keys, ds, dd, smooth };
}

interface ScalarEval {
    /**
     * 求值上下文类型，固定为 float。
     */
    kind: "float";
    /**
     * 轨道类型标识（float、morph、fov 等）。
     */
    trackType: string;
    /**
     * 原始标量轨道。
     */
    rawTrack: KfTrack<KfFloatKey>;
    /**
     * 静态帧帧号。
     */
    staticFrame: number;
    /**
     * 应用保持语义后的关键帧。
     */
    keys: KfFloatKey[];
    /**
     * 各 key 的入切线。
     */
    ds: number[];
    /**
     * 各 key 的出切线。
     */
    dd: number[];
    /**
     * 是否应用 ease 缓动。
     */
    eased: boolean;
    /**
     * 是否按周期回绕。
     */
    repeat: boolean;
    /**
     * 是否启用 smooth 切线环绕。
     */
    smooth: boolean;
    /**
     * 标量是否因锁定/解链而保持常量。
     */
    held: boolean;
    /**
     * 保持时使用的常量值。
     */
    heldValue: number;
    /**
     * 按帧求值的闭包。
     */
    sampler: (frame: number) => number;
    /**
     * 预留的时间数组（由 makeScalarChannel 填充）。
     */
    times: Float32Array;
    /**
     * 预留的数值数组（由 makeScalarChannel 填充）。
     */
    values: Float32Array;
    /**
     * 固定为 1 的分量数量。
     */
    componentCount: 1;
    /**
     * 输出的插值类型。
     */
    interpolation: "LINEAR" | "CUBICSPLINE";
}

/**
 * 在给定帧求值标量 TCB/ease 曲线；帧位于首尾之外时钳制到端点 key。
 * @param keys 标量关键帧序列。
 * @param ds 各 key 的入切线数组。
 * @param dd 各 key 的出切线数组。
 * @param eased 是否应用 ease 缓动。
 * @param repeat 是否按周期回绕帧号。
 * @param frame 待求值的帧号。
 * @param fallback 没有 key 时返回的备用值。
 * @returns 插值得到的标量值。
 */
function evaluateScalarCore(
    keys: KfFloatKey[],
    ds: number[],
    dd: number[],
    eased: boolean,
    repeat: boolean,
    frame: number,
    fallback: number
): number {
    if (keys.length === 0) return fallback;
    const resolved = resolveTrackFrame(repeat, keys, frame);
    if (keys.length === 1 || resolved <= keys[0].frame) return keys[0].value;
    const last = keys[keys.length - 1];
    if (resolved >= last.frame) return last.value;
    const segment = findSegment(keys, resolved);
    if (!segment) return last.value;
    const left = keys[segment.index];
    const right = keys[segment.index + 1];
    const u = eased
        ? applyEase(segment.u, left.easeFrom, right.easeTo)
        : segment.u;
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    return h00 * left.value + h10 * dd[segment.index] + h01 * right.value + h11 * ds[segment.index + 1];
}

/**
 * 构建标量轨道的求值上下文，并应用锁定/解链的整体保持语义。
 * @param track 原始标量轨道。
 * @param [staticFrame] 用于计算锁定保持值的静态帧。
 * @param [trackType] 轨道类型标识（float、morph、fov 等）。
 * @returns 标量求值上下文。
 */
function buildScalarEval(
    track: KfTrack<KfFloatKey>,
    staticFrame = 0,
    trackType = "float"
): ScalarEval {
    const curve = prepareScalarCurve(track.keys, track.flags);
    const flags = track.flags;
    const eased = usesEase(curve.keys);
    const repeat = (flags & TRACK_LOOP_MASK) !== 0;
    const held = isScalarHeld(flags);
    let keys = curve.keys;
    let ds = curve.ds;
    let dd = curve.dd;
    let heldValue = curve.keys[0]?.value ?? 0;
    if (held) {
        heldValue = (flags & TRACK_LOCK_X) !== 0
            ? evaluateScalarCore(curve.keys, curve.ds, curve.dd, eased, repeat, staticFrame, heldValue)
            : heldValue;
        keys = curve.keys.map(key => ({ ...key, value: heldValue }));
        ds = curve.ds.map(() => 0);
        dd = curve.dd.map(() => 0);
    }
    const sampler =
        /**
         * 按帧求值已应用保持语义的标量曲线。
         * @param frame 待求值的帧号。
         * @returns 插值得到的标量值。
         */
        (frame: number) => evaluateScalarCore(keys, ds, dd, eased, repeat, frame, heldValue);
    return {
        kind: "float",
        trackType,
        rawTrack: track,
        staticFrame,
        keys,
        ds,
        dd,
        eased,
        repeat,
        smooth: curve.smooth,
        held,
        heldValue,
        sampler,
        times: new Float32Array(0),
        values: new Float32Array(0),
        componentCount: 1,
        interpolation: "CUBICSPLINE"
    };
}

/**
 * 在指定帧求值已构建的标量轨道；没有关键帧时返回备用值。
 * @param evalData 标量求值上下文。
 * @param frame 待求值的帧号。
 * @param [fallback] 无关键帧时的备用值。
 * @returns 插值得到的标量值。
 */
function evaluateScalar(evalData: ScalarEval, frame: number, fallback = 0): number {
    if (evalData.keys.length === 0) return fallback;
    return evalData.sampler(frame);
}

// ---------------------------------------------------------------------------
// 四元数辅助函数
// ---------------------------------------------------------------------------

/**
 * 归一化四元数；长度为零或非有限值时回退为单位四元数。
 * @param q 待归一化的四元数 (x,y,z,w)。
 * @returns 归一化后的四元数。
 */
function qNormalize(q: Quat): Quat {
    const length = Math.hypot(q[0], q[1], q[2], q[3]);
    if (!(length > 1e-30) || !Number.isFinite(length)) return [0, 0, 0, 1];
    return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}

/**
 * 计算两个四元数的 Hamilton 积（分量顺序为 x、y、z、w）。
 * @param a 左操作数四元数。
 * @param b 右操作数四元数。
 * @returns 乘积四元数。
 */
function qMul(a: Quat, b: Quat): Quat {
    return [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
    ];
}

/**
 * 返回四元数的共轭（向量部分取反，标量部分不变）。
 * @param q 输入四元数。
 * @returns 共轭四元数。
 */
function qConjugate(q: Quat): Quat {
    return [-q[0], -q[1], -q[2], q[3]];
}

/**
 * 对单位四元数求逆：先归一化再取共轭。
 * @param q 输入四元数。
 * @returns 逆四元数。
 */
function qInvertUnit(q: Quat): Quat {
    const n = qNormalize(q);
    return qConjugate(n);
}

/**
 * 计算单位四元数的对数映射，返回纯四元数 (v, 0) 形式的旋转向量。
 * @param q 单位四元数。
 * @returns 对数四元数。
 */
function qLn(q: Quat): Quat {
    const v = Math.hypot(q[0], q[1], q[2]);
    const omega = Math.atan2(v, q[3]);
    const factor = v > 1e-12 ? omega / v : 0;
    return [q[0] * factor, q[1] * factor, q[2] * factor, 0];
}

/**
 * 计算纯四元数的指数映射，还原为单位四元数。
 * @param q 纯四元数 (v, 0)。
 * @returns 指数映射后的四元数。
 */
function qExp(q: Quat): Quat {
    const omega = Math.hypot(q[0], q[1], q[2]);
    const factor = omega > 1e-12 ? Math.sin(omega) / omega : 1;
    return [q[0] * factor, q[1] * factor, q[2] * factor, Math.cos(omega)];
}

/**
 * 在两个四元数之间做最短弧球面线性插值。
 * @param a 起始四元数。
 * @param b 目标四元数。
 * @param t 插值参数 0..1。
 * @returns 插值得到的单位四元数。
 */
function qSlerp(a: Quat, b: Quat, t: number): Quat {
    let bx = b[0], by = b[1], bz = b[2], bw = b[3];
    let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
    if (dot < 0) {
        dot = -dot;
        bx = -bx; by = -by; bz = -bz; bw = -bw;
    }
    if (dot > 0.9995) {
        return qNormalize([
            a[0] + (bx - a[0]) * t,
            a[1] + (by - a[1]) * t,
            a[2] + (bz - a[2]) * t,
            a[3] + (bw - a[3]) * t
        ]);
    }
    const theta = Math.acos(Math.min(1, Math.max(-1, dot)));
    const sinTheta = Math.sin(theta);
    if (Math.abs(sinTheta) < 1e-12) return [a[0], a[1], a[2], a[3]];
    const w0 = Math.sin((1 - t) * theta) / sinTheta;
    const w1 = Math.sin(t * theta) / sinTheta;
    return qNormalize([
        a[0] * w0 + bx * w1,
        a[1] * w0 + by * w1,
        a[2] * w0 + bz * w1,
        a[3] * w0 + bw * w1
    ]);
}

/**
 * 把 lib3ds 旋转 key（轴 + 角度）转换为四元数；按 lib3ds 语义对角度取负。
 * @param axis 旋转轴（无需预先单位化）。
 * @param angle 旋转角度（度，lib3ds 顺时针语义）。
 * @returns 单位四元数 (x,y,z,w)。
 */
function axisAngleLib(axis: Vec3, angle: number): Quat {
    const length = Math.hypot(axis[0], axis[1], axis[2]);
    if (!(length > 1e-12)) return [0, 0, 0, 1];
    const half = -0.5 * angle;
    const s = Math.sin(half) / length;
    return qNormalize([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)]);
}

interface RotEval {
    /**
     * 求值上下文类型，固定为 rot。
     */
    kind: "rot";
    /**
     * 原始旋转轨道。
     */
    rawTrack: KfTrack<KfRotKey>;
    /**
     * 静态帧帧号。
     */
    staticFrame: number;
    /**
     * 旋转关键帧序列。
     */
    keys: KfRotKey[];
    /**
     * 每个 key 累积后的四元数。
     */
    quats: Quat[];
    /**
     * 是否应用 ease 缓动。
     */
    eased: boolean;
    /**
     * 是否使用 squad 四元数样条。
     */
    usesSquad: boolean;
    /**
     * 是否按周期回绕。
     */
    repeat: boolean;
    /**
     * 是否启用 smooth 切线环绕。
     */
    smooth: boolean;
    /**
     * 是否整体保持单一旋转。
     */
    holdRotation: boolean;
    /**
     * 整体保持时使用的四元数。
     */
    heldRotation: Quat;
    /**
     * 各 key 的 squad 入控制四元数。
     */
    ds: Quat[];
    /**
     * 各 key 的 squad 出控制四元数。
     */
    dd: Quat[];
    /**
     * 四元数通道的插值类型，固定为 LINEAR。
     */
    interpolation: "LINEAR";
    /**
     * 是否需要重采样为密集 LINEAR 通道。
     */
    resampled: boolean;
}

/**
 * 判断旋转轨道是否需要 lib3ds 四元数 squad 切线（smooth 标志或任一 key 的非零 TCB 参数）。
 * @param track 旋转轨道。
 * @returns 需要 squad 求值时返回 true。
 */
function rotUsesTcb(track: KfTrack<KfRotKey>): boolean {
    if ((track.flags & TRACK_SMOOTH) !== 0) return true;
    for (const key of track.keys) {
        if (key.tension !== 0 || key.continuity !== 0 || key.bias !== 0) return true;
    }
    return false;
}

/**
 * 为单个旋转 key 计算 squad 控制点（入/出四元数切线）。
 * @param keys 旋转关键帧序列。
 * @param quats 各 key 累积后的四元数。
 * @param ds 入切线输出数组。
 * @param dd 出切线输出数组。
 * @param index 当前 key 在 keys 中的索引。
 * @param p 前一个旋转关键帧，可缺省。
 * @param cp 前一个控制关键帧，可缺省。
 * @param c 当前关键帧。
 * @param cn 后一个控制关键帧，可缺省。
 * @param n 后一个旋转关键帧，可缺省。
 * @returns 无返回值；控制四元数写入 ds/dd。
 */
function setupQuatKey(
    keys: KfRotKey[],
    quats: Quat[],
    ds: Quat[],
    dd: Quat[],
    index: number,
    p: KfRotKey | undefined,
    cp: KfRotKey | undefined,
    c: KfRotKey,
    cn: KfRotKey | undefined,
    n: KfRotKey | undefined
): void {
    const current = quats[index];
    if (!p || !n) {
        ds[index] = [current[0], current[1], current[2], current[3]];
        dd[index] = [current[0], current[1], current[2], current[3]];
        return;
    }
    const pIndex = keys.indexOf(p);
    const nIndex = keys.indexOf(n);
    let qp: Quat;
    let qn: Quat;
    if (keys[pIndex] && quats[pIndex]) {
        const qPrev = quats[pIndex];
        const flipped = qPrev[0] * current[0] + qPrev[1] * current[1] + qPrev[2] * current[2] + qPrev[3] * current[3] < 0
            ? ([-qPrev[0], -qPrev[1], -qPrev[2], -qPrev[3]] as Quat)
            : qPrev;
        qp = qLn(qMul(qInvertUnit(flipped), current));
    } else {
        qp = [0, 0, 0, 0];
    }
    if (keys[nIndex] && quats[nIndex]) {
        const qNext = quats[nIndex];
        const flipped = qNext[0] * current[0] + qNext[1] * current[1] + qNext[2] * current[2] + qNext[3] * current[3] < 0
            ? ([-qNext[0], -qNext[1], -qNext[2], -qNext[3]] as Quat)
            : qNext;
        qn = qLn(qMul(qInvertUnit(current), flipped));
    } else {
        qn = [0, 0, 0, 0];
    }
    const w = tcbWeights(p, cp, c, cn, n);
    const qa: Quat = [0, 0, 0, 0];
    const qb: Quat = [0, 0, 0, 0];
    for (let j = 0; j < 4; j++) {
        qa[j] = 0.5 * (w.kdm * qp[j] + (w.kdp - 1) * qn[j]);
        qb[j] = 0.5 * ((1 - w.ksm) * qp[j] - w.ksp * qn[j]);
    }
    const expQa = qExp(qa);
    const expQb = qExp(qb);
    ds[index] = qNormalize(qMul(current, expQb));
    dd[index] = qNormalize(qMul(current, expQa));
}

/**
 * 在给定帧求值旋转轨道：普通段使用最短弧 slerp，squad 模式用四个控制四元数求值。
 * @param keys 旋转关键帧序列。
 * @param quats 各 key 累积后的四元数。
 * @param ds 各 key 的 squad 入控制四元数。
 * @param dd 各 key 的 squad 出控制四元数。
 * @param eased 是否应用 ease 缓动。
 * @param usesSquad 是否启用 squad 四元数样条。
 * @param repeat 是否按周期回绕帧号。
 * @param frame 待求值的帧号。
 * @returns 插值得到的单位四元数。
 */
function evaluateRotCore(
    keys: KfRotKey[],
    quats: Quat[],
    ds: Quat[],
    dd: Quat[],
    eased: boolean,
    usesSquad: boolean,
    repeat: boolean,
    frame: number
): Quat {
    if (keys.length === 0) return [0, 0, 0, 1];
    const resolved = resolveTrackFrame(repeat, keys, frame);
    if (keys.length === 1 || resolved <= keys[0].frame) {
        const q = quats[0];
        return [q[0], q[1], q[2], q[3]];
    }
    const lastIndex = keys.length - 1;
    if (resolved >= keys[lastIndex].frame) {
        const q = quats[lastIndex];
        return [q[0], q[1], q[2], q[3]];
    }
    const segment = findSegment(keys, resolved);
    if (!segment) {
        const q = quats[lastIndex];
        return [q[0], q[1], q[2], q[3]];
    }
    const left = keys[segment.index];
    const right = keys[segment.index + 1];
    const u = eased
        ? applyEase(segment.u, left.easeFrom, right.easeTo)
        : segment.u;
    if (usesSquad) {
        const ab = qSlerp(quats[segment.index], quats[segment.index + 1], u);
        const pq = qSlerp(dd[segment.index], ds[segment.index + 1], u);
        return qSlerp(ab, pq, 2 * u * (1 - u));
    }
    return qSlerp(quats[segment.index], quats[segment.index + 1], u);
}

/**
 * 构建旋转轨道求值上下文：累积关键四元数、处理整体保持旋转并预计算 squad 切线。
 * @param track 原始旋转轨道。
 * @param [staticFrame] 用于计算锁定保持旋转的静态帧。
 * @returns 旋转求值上下文。
 */
function buildRotEval(track: KfTrack<KfRotKey>, staticFrame = 0): RotEval {
    const keys = track.keys;
    const rawQuats: Quat[] = [];
    let q: Quat = [0, 0, 0, 1];
    for (const key of keys) {
        q = qNormalize(qMul(axisAngleLib(key.axis, key.angle), q));
        rawQuats.push(q);
    }
    const n = keys.length;
    const flags = track.flags;
    const repeat = (flags & TRACK_LOOP_MASK) !== 0;
    const smooth = (flags & TRACK_SMOOTH) !== 0;
    const eased = usesEase(keys);
    const allLocked = (flags & (TRACK_LOCK_X | TRACK_LOCK_Y | TRACK_LOCK_Z)) ===
        (TRACK_LOCK_X | TRACK_LOCK_Y | TRACK_LOCK_Z);
    const holdRotation = n > 0 && isRotationHeld(flags);
    let quats = rawQuats;
    let heldRotation: Quat = rawQuats[0] ?? [0, 0, 0, 1];
    if (holdRotation) {
        heldRotation = allLocked
            ? evaluateRotCore(keys, rawQuats, rawQuats, rawQuats, eased, false, repeat, staticFrame)
            : heldRotation;
        quats = keys.map(() => [heldRotation[0], heldRotation[1], heldRotation[2], heldRotation[3]] as Quat);
    }
    const ds: Quat[] = keys.map(() => [0, 0, 0, 1] as Quat);
    const dd: Quat[] = keys.map(() => [0, 0, 0, 1] as Quat);
    const usesSquad = n > 1 && !holdRotation && rotUsesTcb(track);
    if (usesSquad) {
        if (smooth) {
            setupQuatKey(keys, quats, ds, dd, 0, keys[n - 2], keys[n - 1], keys[0], keys[0], keys[1]);
        } else {
            setupQuatKey(keys, quats, ds, dd, 0, undefined, undefined, keys[0], undefined, keys[1]);
        }
        for (let i = 1; i < n - 1; i++) {
            setupQuatKey(keys, quats, ds, dd, i, keys[i - 1], undefined, keys[i], undefined, keys[i + 1]);
        }
        if (smooth) {
            setupQuatKey(keys, quats, ds, dd, n - 1, keys[n - 2], undefined, keys[n - 1], keys[0], keys[1]);
        } else {
            setupQuatKey(keys, quats, ds, dd, n - 1, keys[n - 2], undefined, keys[n - 1], undefined, undefined);
        }
    } else {
        for (let i = 0; i < n; i++) {
            ds[i] = quats[i];
            dd[i] = quats[i];
        }
    }
    return {
        kind: "rot",
        rawTrack: track,
        staticFrame,
        keys,
        quats,
        eased,
        usesSquad,
        repeat,
        smooth,
        holdRotation,
        heldRotation,
        ds,
        dd,
        interpolation: "LINEAR",
        resampled: eased || usesSquad || repeat
    };
}

/**
 * 在指定帧求值已构建的旋转轨道。
 * @param evalData 旋转求值上下文。
 * @param frame 待求值的帧号。
 * @returns 插值得到的四元数。
 */
function evaluateRot(evalData: RotEval, frame: number): Quat {
    return evaluateRotCore(
        evalData.keys,
        evalData.quats,
        evalData.ds,
        evalData.dd,
        evalData.eased,
        evalData.usesSquad,
        evalData.repeat,
        frame
    );
}

/**
 * 对帧号排序、过滤非有限值并去除 1e-6 容差内的重复帧。
 * @param frames 待处理的帧号数组。
 * @returns 升序且去重后的新数组。
 */
function dedupeFrames(frames: number[]): number[] {
    const sorted = frames.slice().sort((a, b) => a - b);
    const out: number[] = [];
    for (const frame of sorted) {
        if (!Number.isFinite(frame)) continue;
        if (out.length === 0 || frame - out[out.length - 1] > 1e-6) out.push(frame);
    }
    return out;
}

/**
 * 为需要重采样的轨道生成采样帧：每段至少 16、最多 4096 个细分，repeat 轨道覆盖整个 clip 并包含各周期边界。
 * @param keys 原始关键帧序列。
 * @param [repeat] 是否为循环轨道。
 * @param [durationFrames] 动画时长（帧）。
 * @returns 排序去重后的采样帧列表。
 */
function sampleFramesForResample(
    keys: readonly KfKeyFrame[],
    repeat = false,
    durationFrames = 0
): number[] {
    if (keys.length <= 1) return keys.map(key => key.frame);
    const firstFrame = keys[0].frame;
    const lastFrame = keys[keys.length - 1].frame;
    const period = lastFrame - firstFrame;
    if (repeat && period > 0 && durationFrames > lastFrame) {
        const end = durationFrames;
        const maxSamples = 16384;
        const frames: number[] = [];
        const span = end - firstFrame;
        const step = Math.max(1 / 8, span / maxSamples);
        for (let frame = firstFrame; frame < end - 1e-9 && frames.length < maxSamples * 2; frame += step) {
            frames.push(frame);
        }
        let cycle = 0;
        while (frames.length < maxSamples * 3) {
            const offset = cycle * period;
            if (firstFrame + offset > end + 1e-9) break;
            for (const key of keys) {
                const frame = key.frame + offset;
                if (frame <= end + 1e-9) frames.push(Math.min(frame, end));
            }
            cycle++;
            if (cycle > maxSamples) break;
        }
        frames.push(end);
        return dedupeFrames(frames);
    }
    const frames: number[] = [];
    for (let i = 0; i < keys.length - 1; i++) {
        const f0 = keys[i].frame;
        const f1 = keys[i + 1].frame;
        const span = f1 - f0;
        if (!(span > 0)) continue;
        let subdivisions = Math.ceil(span * 8);
        if (subdivisions < 16) subdivisions = 16;
        if (subdivisions > 4096) subdivisions = 4096;
        if (subdivisions % 2 !== 0) subdivisions++;
        for (let k = 0; k < subdivisions; k++) {
            frames.push(f0 + span * (k / subdivisions));
        }
    }
    frames.push(lastFrame);
    return dedupeFrames(frames);
}

/**
 * 把向量关键帧序列转换为可序列化的 analytic 描述（值数组做浅拷贝）。
 * @param keys 向量关键帧序列。
 * @returns 不含求值状态的 KfAnalyticKey 数组。
 */
function serializeVecAnalyticKeys(keys: readonly KfVec3Key[]): KfAnalyticKey[] {
    return keys.map(key => ({
        frame: key.frame,
        tcbFlags: key.tcbFlags,
        tension: key.tension,
        continuity: key.continuity,
        bias: key.bias,
        easeTo: key.easeTo,
        easeFrom: key.easeFrom,
        value: [key.value[0], key.value[1], key.value[2]]
    }));
}

/**
 * 把旋转关键帧序列转换为可序列化的 analytic 描述（保留角度与轴）。
 * @param keys 旋转关键帧序列。
 * @returns 不含求值状态的 KfAnalyticKey 数组。
 */
function serializeRotAnalyticKeys(keys: readonly KfRotKey[]): KfAnalyticKey[] {
    return keys.map(key => ({
        frame: key.frame,
        tcbFlags: key.tcbFlags,
        tension: key.tension,
        continuity: key.continuity,
        bias: key.bias,
        easeTo: key.easeTo,
        easeFrom: key.easeFrom,
        angle: key.angle,
        axis: [key.axis[0], key.axis[1], key.axis[2]]
    }));
}

/**
 * 把标量关键帧序列转换为可序列化的 analytic 描述（单分量值数组）。
 * @param keys 标量关键帧序列。
 * @returns 不含求值状态的 KfAnalyticKey 数组。
 */
function serializeFloatAnalyticKeys(keys: readonly KfFloatKey[]): KfAnalyticKey[] {
    return keys.map(key => ({
        frame: key.frame,
        tcbFlags: key.tcbFlags,
        tension: key.tension,
        continuity: key.continuity,
        bias: key.bias,
        easeTo: key.easeTo,
        easeFrom: key.easeFrom,
        value: [key.value]
    }));
}

/**
 * 由向量求值上下文生成 KfChannelAnalytic 描述符。
 * @param evalData 向量求值上下文。
 * @param fps 帧率，用于帧号与秒换算。
 * @returns 向量通道的解析曲线描述符。
 */
function buildVecAnalytic(evalData: VecEval, fps: number): KfChannelAnalytic {
    const flags = evalData.rawTrack.flags;
    return {
        version: 1,
        kind: "vec3",
        trackType: evalData.trackType,
        fps,
        flags,
        decodedFlags: decodeKfTrackFlags(flags),
        keys: serializeVecAnalyticKeys(evalData.rawTrack.keys),
        staticFrame: evalData.staticFrame,
        repeat: evalData.repeat,
        smooth: evalData.smooth,
        eased: evalData.eased,
        heldAxes: [...evalData.heldAxes] as [boolean, boolean, boolean],
        heldValues: [evalData.heldValues[0], evalData.heldValues[1], evalData.heldValues[2]]
    };
}

/**
 * 由旋转求值上下文生成 KfChannelAnalytic 描述符。
 * @param evalData 旋转求值上下文。
 * @param fps 帧率，用于帧号与秒换算。
 * @returns 旋转通道的解析曲线描述符。
 */
function buildRotAnalytic(evalData: RotEval, fps: number): KfChannelAnalytic {
    const flags = evalData.rawTrack.flags;
    return {
        version: 1,
        kind: "rot",
        trackType: "rot",
        fps,
        flags,
        decodedFlags: decodeKfTrackFlags(flags),
        keys: serializeRotAnalyticKeys(evalData.rawTrack.keys),
        staticFrame: evalData.staticFrame,
        repeat: evalData.repeat,
        smooth: evalData.smooth,
        eased: evalData.eased,
        usesSquad: evalData.usesSquad,
        holdRotation: evalData.holdRotation,
        heldRotation: [...evalData.heldRotation] as number[]
    };
}

/**
 * 由标量求值上下文生成 KfChannelAnalytic 描述符（morph 轨道附带目标名）。
 * @param evalData 标量求值上下文。
 * @param fps 帧率，用于帧号与秒换算。
 * @param [morphTarget] morph 轨道对应的目标对象名，可缺省。
 * @returns 标量/morph 通道的解析曲线描述符。
 */
function buildScalarAnalytic(evalData: ScalarEval, fps: number, morphTarget?: string): KfChannelAnalytic {
    const flags = evalData.rawTrack.flags;
    return {
        version: 1,
        kind: evalData.trackType === "morph" ? "morph" : "float",
        trackType: evalData.trackType,
        fps,
        flags,
        decodedFlags: decodeKfTrackFlags(flags),
        keys: serializeFloatAnalyticKeys(evalData.rawTrack.keys),
        staticFrame: evalData.staticFrame,
        repeat: evalData.repeat,
        smooth: evalData.smooth,
        eased: evalData.eased,
        ...(morphTarget !== undefined ? { morphTarget } : {})
    };
}

/**
 * 为动画通道附加解码后的 flags（keyframerFlags）与可选的 analytic 描述符，并原样返回通道。
 * @param channel 目标动画通道。
 * @param rawTrack 原始轨道（用于解码 flags）。
 * @param [analytic] 解析曲线描述符，可缺省。
 * @returns 附加元数据后的同一通道对象。
 */
function attachChannelMetadata(
    channel: AnimationChannelData,
    rawTrack: KfTrack<any>,
    analytic?: KfChannelAnalytic
): AnimationChannelData {
    (channel as any).keyframerFlags = decodeKfTrackFlags(rawTrack.flags);
    if (analytic) (channel as any).analytic = analytic;
    return channel;
}

/**
 * 由向量求值上下文生成 AnimationChannelData：无 ease/repeat 时写 CUBICSPLINE，否则重采样为密集 LINEAR。
 * @param evalData 向量求值上下文。
 * @param fps 帧率。
 * @param durationFrames 动画时长（帧），用于循环重采样范围。
 * @returns 带有 keyframerFlags 与 analytic 的向量动画通道。
 */
function makeVecChannel(evalData: VecEval, fps: number, durationFrames: number): AnimationChannelData {
    const keys = evalData.keys;
    if (evalData.interpolation === "CUBICSPLINE") {
        const times = Float32Array.from(keys, key => key.frame / fps);
        const values = new Float32Array(keys.length * 9);
        const wrapSpanFrames = keys.length > 1
            ? durationFrames - (keys[keys.length - 1].frame - keys[0].frame)
            : 0;
        const wrapScale = wrapSpanFrames > 0 ? fps / wrapSpanFrames : 0;
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const prev = i > 0 ? keys[i - 1] : undefined;
            const next = i < keys.length - 1 ? keys[i + 1] : undefined;
            const prevSpan = prev ? key.frame - prev.frame : 0;
            const nextSpan = next ? next.frame - key.frame : 0;
            // lib3ds 存储的是按段内归一化参数 u 计算的 Hermite 系数。
            // glTF CUBICSPLINE 需要把切线乘以该段的秒数 dt。
            const inScale = prevSpan > 0 ? fps / prevSpan : wrapScale;
            const outScale = nextSpan > 0 ? fps / nextSpan : wrapScale;
            const base = i * 9;
            for (let j = 0; j < 3; j++) {
                values[base + j] = evalData.ds[i][j] * inScale;
                values[base + 3 + j] = key.value[j];
                values[base + 6 + j] = evalData.dd[i][j] * outScale;
            }
        }
        return attachChannelMetadata(
            { times, values, componentCount: 3, interpolation: "CUBICSPLINE" },
            evalData.rawTrack,
            buildVecAnalytic(evalData, fps)
        );
    }
    const frames = sampleFramesForResample(keys, evalData.repeat, durationFrames);
    const times = Float32Array.from(frames, frame => frame / fps);
    const values = new Float32Array(frames.length * 3);
    for (let i = 0; i < frames.length; i++) {
        evaluateVecCoreInto(
            evalData.keys,
            evalData.ds,
            evalData.dd,
            evalData.eased,
            evalData.repeat,
            frames[i],
            ZERO_VEC3,
            values,
            i * 3
        );
    }
    return attachChannelMetadata(
        { times, values, componentCount: 3, interpolation: "LINEAR" },
        evalData.rawTrack,
        buildVecAnalytic(evalData, fps)
    );
}

/**
 * 由标量求值上下文生成单分量 AnimationChannelData（CUBICSPLINE 或密集 LINEAR）。
 * @param evalData 标量求值上下文。
 * @param fps 帧率。
 * @param durationFrames 动画时长（帧），用于循环重采样范围。
 * @param [morphTarget] morph 轨道对应的目标名，可缺省。
 * @returns 带有 keyframerFlags 与 analytic 的标量动画通道。
 */
function makeScalarChannel(
    evalData: ScalarEval,
    fps: number,
    durationFrames: number,
    morphTarget?: string
): AnimationChannelData {
    const keys = evalData.keys;
    if (!evalData.eased && !evalData.repeat) {
        const times = Float32Array.from(keys, key => key.frame / fps);
        const values = new Float32Array(keys.length * 3);
        const wrapSpanFrames = keys.length > 1
            ? durationFrames - (keys[keys.length - 1].frame - keys[0].frame)
            : 0;
        const wrapScale = wrapSpanFrames > 0 ? fps / wrapSpanFrames : 0;
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const prev = i > 0 ? keys[i - 1] : undefined;
            const next = i < keys.length - 1 ? keys[i + 1] : undefined;
            const prevSpan = prev ? key.frame - prev.frame : 0;
            const nextSpan = next ? next.frame - key.frame : 0;
            const inScale = prevSpan > 0 ? fps / prevSpan : wrapScale;
            const outScale = nextSpan > 0 ? fps / nextSpan : wrapScale;
            values[i * 3] = evalData.ds[i] * inScale;
            values[i * 3 + 1] = key.value;
            values[i * 3 + 2] = evalData.dd[i] * outScale;
        }
        return attachChannelMetadata(
            { times, values, componentCount: 1, interpolation: "CUBICSPLINE" },
            evalData.rawTrack,
            buildScalarAnalytic(evalData, fps, morphTarget)
        );
    }
    const frames = sampleFramesForResample(keys, evalData.repeat, durationFrames);
    const times = Float32Array.from(frames, frame => frame / fps);
    const values = new Float32Array(frames.length);
    for (let i = 0; i < frames.length; i++) {
        values[i] = evaluateScalar(evalData, frames[i], evalData.heldValue);
    }
    return attachChannelMetadata(
        { times, values, componentCount: 1, interpolation: "LINEAR" },
        evalData.rawTrack,
        buildScalarAnalytic(evalData, fps, morphTarget)
    );
}

/**
 * 由旋转求值上下文生成四元数 AnimationChannelData；未重采样时用 LINEAR 输出各 key 的四元数。
 * @param evalData 旋转求值上下文。
 * @param fps 帧率。
 * @param [durationFrames] 动画时长（帧），用于循环重采样范围。
 * @returns 带有 keyframerFlags 与 analytic 的四元数动画通道。
 */
function makeRotChannel(evalData: RotEval, fps: number, durationFrames = 0): AnimationChannelData {
    if (!evalData.resampled) {
        const times = Float32Array.from(evalData.keys, key => key.frame / fps);
        const values = new Float32Array(evalData.keys.length * 4);
        for (let i = 0; i < evalData.keys.length; i++) {
            values.set(evalData.quats[i], i * 4);
        }
        return attachChannelMetadata(
            { times, values, componentCount: 4, interpolation: "LINEAR" },
            evalData.rawTrack,
            buildRotAnalytic(evalData, fps)
        );
    }
    const frames = sampleFramesForResample(evalData.keys, evalData.repeat, durationFrames);
    const times = Float32Array.from(frames, frame => frame / fps);
    const values = new Float32Array(frames.length * 4);
    for (let i = 0; i < frames.length; i++) {
        const q = evaluateRot(evalData, frames[i]);
        values[i * 4] = q[0];
        values[i * 4 + 1] = q[1];
        values[i * 4 + 2] = q[2];
        values[i * 4 + 3] = q[3];
    }
    return attachChannelMetadata(
        { times, values, componentCount: 4, interpolation: "LINEAR" },
        evalData.rawTrack,
        buildRotAnalytic(evalData, fps)
    );
}

/**
 * 合并多条通道的时间轴，排序并去除容差内重复值。
 * @param channels 待合并的动画通道列表。
 * @returns 升序且去重后的时间数组（秒）。
 */
function unionChannelTimes(channels: AnimationChannelData[]): number[] {
    let total = 0;
    for (const channel of channels) total += channel.times.length;
    const all = new Array<number>(total);
    let position = 0;
    for (const channel of channels) {
        for (let i = 0; i < channel.times.length; i++) all[position++] = channel.times[i];
    }
    all.sort((a, b) => a - b);
    let outLength = 0;
    for (let i = 0; i < all.length; i++) {
        const time = all[i];
        if (outLength === 0 || time - all[outLength - 1] > 1e-7) all[outLength++] = time;
    }
    all.length = outLength;
    return all;
}

/**
 * 统计 HIDE 轨道在指定帧前累计发生的显隐切换次数（repeat 轨道按周期累计）。
 * @param keys 隐藏轨道关键帧。
 * @param flags 轨道 flags。
 * @param frame 目标帧号。
 * @returns 到该帧为止的切换次数。
 */
function countHideToggles(keys: readonly KfHideKey[], flags: number, frame: number): number {
    if (keys.length === 0) return 0;
    const repeat = (flags & TRACK_LOOP_MASK) !== 0;
    const first = keys[0].frame;
    const last = keys[keys.length - 1].frame;
    const period = last - first;
    if (!repeat || !(period > 0) || frame <= last) {
        let toggles = 0;
        for (const key of keys) {
            if (key.frame <= frame) toggles++;
            else break;
        }
        return toggles;
    }
    const cycles = Math.floor((frame - first) / period);
    const remainder = frame - cycles * period;
    let toggles = 0;
    for (const key of keys) {
        if (key.frame <= remainder + 1e-9) toggles++;
        else break;
    }
    return cycles * keys.length + toggles;
}

/**
 * 求值节点在指定帧的隐藏状态（初始 flags1 隐藏位叠加 HIDE 轨道的奇偶切换）。
 * @param node 节点记录。
 * @param frame 目标帧号。
 * @returns 隐藏时为 true。
 */
function evaluateHiddenAt(node: KfNodeRecord, frame: number): boolean {
    let hidden = (node.flags1 & NODE_FLAG_HIDDEN) !== 0;
    if (node.hide && node.hide.keys.length > 0) {
        const toggles = countHideToggles(node.hide.keys, node.hide.flags, frame);
        if (toggles % 2 === 1) hidden = !hidden;
    }
    return hidden;
}

/**
 * 生成节点 hidden 属性轨道的关键帧列表；repeat 轨道展开到整个时长，同帧多次切换相互抵消。
 * @param node 节点记录（必须含 hide 轨道）。
 * @param fps 帧率。
 * @param durationFrames 动画时长（帧）。
 * @returns 按时间排序的 { time, value } 关键帧，value 为 [1] 或 [0]。
 */
function buildHiddenPropertyKeyframes(
    node: KfNodeRecord,
    fps: number,
    durationFrames: number
): Array<{
    /** 切换发生的时刻（秒）。 */
    time: number;
    /** 该时刻的隐藏值（[1] 隐藏，[0] 显示）。 */
    value: number[];
}> {
    const hide = node.hide!;
    let hidden = (node.flags1 & NODE_FLAG_HIDDEN) !== 0;
    const repeat = (hide.flags & TRACK_LOOP_MASK) !== 0;
    const first = hide.keys[0].frame;
    const last = hide.keys[hide.keys.length - 1].frame;
    const period = last - first;
    const toggles: number[] = [];
    if (repeat && period > 0 && durationFrames > last) {
        const counts = new Map<number, number>();
        const maxFrames = 8192;
        let cycle = 0;
        outer: while (counts.size < maxFrames) {
            const offset = cycle * period;
            if (first + offset > durationFrames + 1e-9) break;
            for (const key of hide.keys) {
                const frame = key.frame + offset;
                if (frame > durationFrames + 1e-9) break outer;
                const rounded = Math.round(frame * 1e6) / 1e6;
                counts.set(rounded, (counts.get(rounded) ?? 0) + 1);
            }
            cycle++;
            if (cycle > 4096) break;
        }
        const frames = [...counts.keys()].sort((a, b) => a - b);
        for (const frame of frames) {
            if (((counts.get(frame) ?? 0) % 2) === 1) toggles.push(frame);
            if (toggles.length >= maxFrames) break;
        }
    } else {
        for (const key of hide.keys) toggles.push(key.frame);
    }
    return toggles.map(frame => {
        hidden = !hidden;
        return { time: frame / fps, value: [hidden ? 1 : 0] };
    });
}

/**
 * 把 AnimationChannelData 转换为只含关键值的属性关键帧（跳过 CUBICSPLINE 切线元素）。
 * @param channel 动画通道。
 * @returns 时间与值数组组成的关键帧列表。
 */
function channelToPropertyKeyframes(channel: AnimationChannelData): Array<{
    /** 关键帧时间（秒）。 */
    time: number;
    /** 该时刻的属性值数组。 */
    value: number[];
}> {
    const out: Array<{
        /** 关键帧时间（秒）。 */
        time: number;
        /** 该时刻的属性值数组。 */
        value: number[];
    }> = [];
    const components = channel.componentCount;
    const cubic = channel.interpolation === "CUBICSPLINE";
    for (let i = 0; i < channel.times.length; i++) {
        const base = cubic ? i * components * 3 + components : i * components;
        const value: number[] = new Array(components);
        for (let c = 0; c < components; c++) value[c] = channel.values[base + c];
        out.push({ time: channel.times[i], value });
    }
    return out;
}

/**
 * 完成 Keyframer 收尾：解析父子层级与循环、计算静态姿态/世界矩阵，并构建动画通道与属性轨道。
 * @param kf 解析后的 Keyframer 数据。
 * @param [fps] 帧率；非有限或非正数回退为 30。
 * @returns 包含节点姿态、世界矩阵、动画 clip 与告警信息的收尾结果。
 */
export function finalizeKeyframer(kf: ParsedKeyframer, fps = 30): FinalizedKeyframer {
    const warnings: string[] = [];
    const limitations: string[] = [];
    if (!(Number.isFinite(fps) && fps > 0)) fps = 30;
    if (kf.nodes.length === 0) {
        return {
            fps,
            staticFrame: kf.currentFrame ?? kf.segment?.start ?? 0,
            nodes: [],
            durationFrames: kf.segment?.end ?? kf.frames ?? 0,
            maxKeyFrame: 0,
            hiddenNodes: [],
            duplicateNodeNames: [],
            duplicateNodeIds: [],
            missingParentIds: [],
            cyclicNodeIds: [],
            morphTrackNodes: [],
            warnings,
            limitations
        };
    }
    const staticFrame = kf.currentFrame ?? kf.segment?.start ?? 0;
    const idMap = new Map<number, number>();
    const duplicateNodeIds: number[] = [];
    for (const node of kf.nodes) {
        if (idMap.has(node.nodeId)) duplicateNodeIds.push(node.nodeId);
        else idMap.set(node.nodeId, node.index);
    }
    if (duplicateNodeIds.length > 0) {
        warnings.push(
            `Keyframer 存在重复 NODE_ID: ${[...new Set(duplicateNodeIds)].join(", ")}；父节点解析采用首次出现。`
        );
    }
    const missingParentIds: number[] = [];
    for (const node of kf.nodes) {
        node.parentIndex = -1;
        if (node.parentId === NO_PARENT) continue;
        const parentIndex = idMap.get(node.parentId);
        if (parentIndex === undefined) {
            missingParentIds.push(node.parentId);
            continue;
        }
        if (parentIndex === node.index) {
            missingParentIds.push(node.parentId);
            continue;
        }
        node.parentIndex = parentIndex;
    }
    if (missingParentIds.length > 0) {
        warnings.push(
            `Keyframer 节点引用了不存在或自引用的父节点 ID: ${[...new Set(missingParentIds)].join(", ")}；按根节点处理。`
        );
    }
    const cyclicNodeIds: number[] = [];
    for (const node of kf.nodes) {
        const seen = new Set<number>([node.index]);
        let current = node.parentIndex;
        while (current >= 0) {
            if (seen.has(current)) {
                node.parentIndex = -1;
                cyclicNodeIds.push(node.nodeId);
                break;
            }
            seen.add(current);
            current = kf.nodes[current].parentIndex;
        }
    }
    if (cyclicNodeIds.length > 0) {
        warnings.push(
            `Keyframer 节点层级存在循环（nodeId=${[...new Set(cyclicNodeIds)].join(", ")}），已断开为根节点。`
        );
    }
    const duplicateNodeNameSet = new Set<string>();
    const seenNames = new Set<string>();
    for (const node of kf.nodes) {
        if (seenNames.has(node.displayName)) duplicateNodeNameSet.add(node.displayName);
        seenNames.add(node.displayName);
    }
    const duplicateNodeNames = [...duplicateNodeNameSet].sort();

    interface EvalCache {
        /**
         * 位置轨道求值上下文；无位置轨道时为 undefined。
         */
        pos?: VecEval;
        /**
         * 旋转轨道求值上下文；无旋转轨道时为 undefined。
         */
        rot?: RotEval;
        /**
         * 缩放轨道求值上下文；无缩放轨道时为 undefined。
         */
        scl?: VecEval;
    }
    const evalCache: EvalCache[] = kf.nodes.map(node => ({
        pos: node.pos && node.pos.keys.length > 0 ? buildVecEval(node.pos, staticFrame, "pos") : undefined,
        rot: node.rot && node.rot.keys.length > 0 ? buildRotEval(node.rot, staticFrame) : undefined,
        scl: node.scl && node.scl.keys.length > 0 ? buildVecEval(node.scl, staticFrame, "scl") : undefined
    }));

    const localMatrices: Float32Array[] = new Array(kf.nodes.length);
    const worldMatrices: Array<Float32Array | undefined> = new Array(kf.nodes.length);
    const poses: KfPose[] = new Array(kf.nodes.length);
    const hiddenStates: boolean[] = new Array(kf.nodes.length);
    const restTranslations: Vec3[] = new Array(kf.nodes.length);
    const restRotations: Quat[] = new Array(kf.nodes.length);
    const restScales: Vec3[] = new Array(kf.nodes.length);

    for (let i = 0; i < kf.nodes.length; i++) {
        const node = kf.nodes[i];
        const cache = evalCache[i];
        const translation = cache.pos ? evaluateVec(cache.pos, staticFrame, [0, 0, 0]) : [0, 0, 0] as Vec3;
        const rotation = cache.rot ? evaluateRot(cache.rot, staticFrame) : [0, 0, 0, 1] as Quat;
        const scale = cache.scl ? evaluateVec(cache.scl, staticFrame, [1, 1, 1]) : [1, 1, 1] as Vec3;
        poses[i] = { translation, rotation, scale };
        localMatrices[i] = trsMat4(translation, rotation, scale);
        hiddenStates[i] = evaluateHiddenAt(node, staticFrame);
        restTranslations[i] = cache.pos
            ? [cache.pos.keys[0].value[0], cache.pos.keys[0].value[1], cache.pos.keys[0].value[2]]
            : [0, 0, 0];
        restRotations[i] = cache.rot
            ? [cache.rot.quats[0][0], cache.rot.quats[0][1], cache.rot.quats[0][2], cache.rot.quats[0][3]]
            : [0, 0, 0, 1];
        restScales[i] = cache.scl
            ? [cache.scl.keys[0].value[0], cache.scl.keys[0].value[1], cache.scl.keys[0].value[2]]
            : [1, 1, 1];
    }
    const computeWorld =
        /**
         * 递归计算节点的世界矩阵（行向量约定：local * parentWorld），并缓存结果。
         * @param index 节点索引。
         * @param stack 当前递归路径，用于防御性环检测。
         * @returns 该节点的世界矩阵。
         */
        (index: number, stack: number[]): Float32Array => {
        const cached = worldMatrices[index];
        if (cached) return cached;
        if (stack.includes(index)) {
            // 防御性处理：环已在前面断开，此处回退为根节点。
            worldMatrices[index] = localMatrices[index];
            return worldMatrices[index];
        }
        const parentIndex = kf.nodes[index].parentIndex;
        if (parentIndex < 0) {
            worldMatrices[index] = localMatrices[index];
        } else {
            const parentWorld = computeWorld(parentIndex, [...stack, index]);
            worldMatrices[index] = multiplyMat4(localMatrices[index], parentWorld);
        }
        return worldMatrices[index]!;
    };
    for (let i = 0; i < kf.nodes.length; i++) computeWorld(i, []);

    const nodeTracks: AnimationNodeTrack[] = [];
    const nodeKeyframeSources: Array<{
        /** 节点在 Keyframer 节点列表中的索引。 */
        nodeIndex: number;
        /** 节点标识。 */
        nodeId: string;
        /** 该节点的动画通道集合。 */
        channels: AnimationChannelData[];
        /** 该节点缓存的原始轨道求值上下文。 */
        cache: any;
        /** 缺失通道时回落的静态平移。 */
        translation: Vec3;
        /** 缺失通道时回落的静态旋转。 */
        rotation: Quat;
        /** 缺失通道时回落的静态缩放。 */
        scale: Vec3;
    }> = [];
    const propertyTracks: PropertyAnimationTrack[] = [];
    const morphWeightTracks: MorphWeightTrack[] = [];
    const morphTrackNodes: string[] = [];
    let maxKeyFrame = 0;
    const bumpMaxFrame =
        /**
         * 用关键帧帧号更新全局最大关键帧。
         * @param frame 候选关键帧帧号。
         * @returns 无返回值；在更大时更新 maxKeyFrame。
         */
        (frame: number): void => {
        if (Number.isFinite(frame) && frame > maxKeyFrame) maxKeyFrame = frame;
    };
    for (const node of kf.nodes) {
        const allTracks = [
            node.pos, node.rot, node.scl, node.fov, node.roll,
            node.col, node.morph, node.hot, node.fall, node.hide
        ];
        for (const track of allTracks) {
            if (!track) continue;
            for (const key of track.keys) bumpMaxFrame(key.frame);
        }
    }
    const provisionalDurationFrames = (() => {
        if (kf.segment) return Math.max(kf.segment.end, maxKeyFrame);
        if (kf.frames !== undefined) return Math.max(kf.frames, maxKeyFrame);
        return maxKeyFrame;
    })();

    for (let i = 0; i < kf.nodes.length; i++) {
        const node = kf.nodes[i];
        const cache = evalCache[i];
        const channelSet: Partial<AnimationNodeTrack> = {};
        const channels: AnimationChannelData[] = [];
        if (cache.pos) {
            const channel = makeVecChannel(cache.pos, fps, provisionalDurationFrames);
            channelSet.translation = channel;
            channels.push(channel);
        }
        if (cache.rot) {
            const channel = makeRotChannel(cache.rot, fps, provisionalDurationFrames);
            channelSet.rotation = channel;
            channels.push(channel);
        }
        if (cache.scl) {
            const channel = makeVecChannel(cache.scl, fps, provisionalDurationFrames);
            channelSet.scale = channel;
            channels.push(channel);
        }
        if (channels.length > 0) {
            nodeTracks.push({
                nodeIndex: i,
                nodeId: String(node.nodeId),
                restTranslation: restTranslations[i],
                restRotation: restRotations[i],
                restScale: restScales[i],
                ...channelSet
            } as AnimationNodeTrack);
            // 旧式 nodeKeyframes 首次读取时再按通道并集时间采样生成。
            nodeKeyframeSources.push({
                nodeIndex: i,
                nodeId: String(node.nodeId),
                channels,
                cache,
                translation: poses[i].translation,
                rotation: poses[i].rotation,
                scale: poses[i].scale
            });
        }
        if (node.hide && node.hide.keys.length > 0) {
            const hiddenTrack: PropertyAnimationTrack = {
                targetId: String(node.nodeId),
                targetName: node.displayName,
                property: "hidden",
                keyframes: buildHiddenPropertyKeyframes(node, fps, provisionalDurationFrames)
            };
            (hiddenTrack as any).targetIndex = i;
            propertyTracks.push(hiddenTrack);
        }
        const scalarTrack =
            /**
             * 为一个标量轨道生成属性动画轨道并追加到 propertyTracks。
             * @param track 标量轨道，可缺省。
             * @param property 属性名（fov、roll、hotspot、falloff）。
             * @param [unit] 单位标注，可缺省。
             * @returns 无返回值；生成的轨道追加到 propertyTracks。
             */
            (
            track: KfTrack<KfFloatKey> | undefined,
            property: string,
            unit?: string
        ): void => {
            if (!track || track.keys.length === 0) return;
            const evalData = buildScalarEval(track, staticFrame, property);
            const channel = makeScalarChannel(evalData, fps, provisionalDurationFrames);
            const propertyTrack: PropertyAnimationTrack = {
                targetId: String(node.nodeId),
                targetName: node.displayName,
                property,
                keyframes: undefined as any
            };
            defineLazyProperty(propertyTrack, "keyframes", () => channelToPropertyKeyframes(channel));
            (propertyTrack as any).targetIndex = i;
            (propertyTrack as any).channelData = channel;
            if (unit) (propertyTrack as any).unit = unit;
            if ((channel as any).analytic) (propertyTrack as any).analytic = (channel as any).analytic;
            if ((channel as any).keyframerFlags) (propertyTrack as any).keyframerFlags = (channel as any).keyframerFlags;
            propertyTracks.push(propertyTrack);
        };
        scalarTrack(node.fov, "fov", "degrees");
        scalarTrack(node.roll, "roll", "degrees");
        scalarTrack(node.hot, "hotspot", "degrees");
        scalarTrack(node.fall, "falloff", "degrees");
        if (node.col && node.col.keys.length > 0) {
            const evalData = buildVecEval(node.col, staticFrame, "col");
            const channel = makeVecChannel(evalData, fps, provisionalDurationFrames);
            const propertyTrack: PropertyAnimationTrack = {
                targetId: String(node.nodeId),
                targetName: node.displayName,
                property: "color",
                keyframes: undefined as any
            };
            defineLazyProperty(propertyTrack, "keyframes", () => channelToPropertyKeyframes(channel));
            (propertyTrack as any).targetIndex = i;
            (propertyTrack as any).channelData = channel;
            (propertyTrack as any).unit = "rgb01";
            if ((channel as any).analytic) (propertyTrack as any).analytic = (channel as any).analytic;
            if ((channel as any).keyframerFlags) (propertyTrack as any).keyframerFlags = (channel as any).keyframerFlags;
            propertyTracks.push(propertyTrack);
        }
        if (node.morph && node.morph.keys.length > 0) {
            morphTrackNodes.push(node.displayName);
            const targets: string[] = [];
            for (const key of node.morph.keys) {
                if (key.name && !targets.includes(key.name)) targets.push(key.name);
            }
            for (const target of targets) {
                const syntheticKeys: KfFloatKey[] = node.morph.keys.map(key => ({
                    frame: key.frame,
                    tcbFlags: key.tcbFlags,
                    tension: key.tension,
                    continuity: key.continuity,
                    bias: key.bias,
                    easeTo: key.easeTo,
                    easeFrom: key.easeFrom,
                    value: key.name === target ? 1 : 0
                }));
                const syntheticTrack: KfTrack<KfFloatKey> = {
                    flags: node.morph.flags,
                    unknown1: node.morph.unknown1,
                    unknown2: node.morph.unknown2,
                    keys: syntheticKeys
                };
                const evalData = buildScalarEval(syntheticTrack, staticFrame, "morph");
                const channel = makeScalarChannel(evalData, fps, provisionalDurationFrames, target);
                const weightTrack: MorphWeightTrack = {
                    channelId: `${node.nodeId}:morph:${target}`,
                    channel: target,
                    keyframes: undefined as any,
                    channelData: channel
                };
                defineLazyProperty(weightTrack, "keyframes", () =>
                    channelToPropertyKeyframes(channel).map(item => ({
                        time: item.time,
                        weight: item.value[0]
                    }))
                );
                (weightTrack as any).nodeIndex = i;
                (weightTrack as any).nodeId = String(node.nodeId);
                (weightTrack as any).nodeName = node.displayName;
                (weightTrack as any).targetName = target;
                (weightTrack as any).staticWeight = evaluateScalar(evalData, staticFrame, 0);
                (weightTrack as any).resolved = false;
                morphWeightTracks.push(weightTrack);
                const propertyTrack: PropertyAnimationTrack = {
                    targetId: String(node.nodeId),
                    targetName: node.displayName,
                    property: `morphWeight:${target}`,
                    keyframes: undefined as any
                };
                defineLazyProperty(propertyTrack, "keyframes", () =>
                    channelToPropertyKeyframes(channel).map(item => ({
                        time: item.time,
                        value: [item.value[0]]
                    }))
                );
                (propertyTrack as any).targetIndex = i;
                (propertyTrack as any).channelData = channel;
                (propertyTrack as any).morphTarget = target;
                if ((channel as any).analytic) (propertyTrack as any).analytic = (channel as any).analytic;
                if ((channel as any).keyframerFlags) (propertyTrack as any).keyframerFlags = (channel as any).keyframerFlags;
                propertyTracks.push(propertyTrack);
            }
        }
    }
    let nodeKeyframesCache: NodeKeyframe[] | undefined;
    const materializeNodeKeyframes = (): NodeKeyframe[] => {
        if (nodeKeyframesCache) return nodeKeyframesCache;
        const out: NodeKeyframe[] = [];
        for (const source of nodeKeyframeSources) {
            const times = unionChannelTimes(source.channels);
            for (const time of times) {
                const frame = time * fps;
                const translation = source.cache.pos
                    ? evaluateVec(source.cache.pos, frame, [0, 0, 0])
                    : source.translation;
                const rotation = source.cache.rot
                    ? evaluateRot(source.cache.rot, frame)
                    : source.rotation;
                const scale = source.cache.scl
                    ? evaluateVec(source.cache.scl, frame, [1, 1, 1])
                    : source.scale;
                out.push({
                    nodeIndex: source.nodeIndex,
                    nodeId: source.nodeId,
                    time,
                    transform: trsMat4(translation, rotation, scale)
                });
            }
        }
        out.sort((a, b) => a.time - b.time || a.nodeIndex - b.nodeIndex);
        nodeKeyframesCache = out;
        return out;
    };
    const durationFrames = (() => {
        if (kf.segment) return Math.max(kf.segment.end, maxKeyFrame);
        if (kf.frames !== undefined) return Math.max(kf.frames, maxKeyFrame);
        return maxKeyFrame;
    })();
    const duration = Math.max(0, durationFrames) / fps;
    let clip: AnimationClip | undefined;
    if (nodeTracks.length > 0 || propertyTracks.length > 0 || morphWeightTracks.length > 0) {
        clip = {
            name: "KF",
            duration,
            keyframes: [],
            nodeTracks,
            nodeKeyframes: undefined as any
        };
        defineLazyProperty(clip, "nodeKeyframes", materializeNodeKeyframes);
        if (propertyTracks.length > 0) clip.propertyTracks = propertyTracks;
        if (morphWeightTracks.length > 0) clip.morphWeightTracks = morphWeightTracks;
    }
    const finalizedNodes: KfFinalizedNode[] = kf.nodes.map((record, index) => ({
        record,
        pose: poses[index],
        localMatrix: localMatrices[index],
        worldMatrix: worldMatrices[index]!,
        hidden: hiddenStates[index],
        restTranslation: restTranslations[index],
        restRotation: restRotations[index],
        restScale: restScales[index]
    }));
    return {
        fps,
        staticFrame,
        nodes: finalizedNodes,
        clip,
        durationFrames,
        maxKeyFrame,
        hiddenNodes: finalizedNodes.filter(node => node.hidden).map(node => node.record.displayName),
        duplicateNodeNames,
        duplicateNodeIds,
        missingParentIds: [...new Set(missingParentIds)],
        cyclicNodeIds: [...new Set(cyclicNodeIds)],
        morphTrackNodes,
        warnings,
        limitations
    };
}

/**
 * 判断轨道是否带 repeat 标志（低两位任一置位）。
 * @param track 待检查的轨道，可缺省。
 * @returns 存在且为循环轨道时返回 true。
 */
export function isKeyframerTrackRepeat(track: KfTrack<KfKeyFrame> | undefined): boolean {
    return !!track && (track.flags & TRACK_LOOP_MASK) !== 0;
}

/**
 * 在指定帧精确求值标量轨道（FOV/ROLL/HOT/FALL 等），应用 TCB、ease、repeat、lock 与 unlink。
 * @param track 标量轨道。
 * @param frame 待求值的帧号。
 * @param [staticFrame] 静态帧帧号，用于锁定值的计算。
 * @returns 插值得到的标量值；空轨道返回 0。
 */
export function evaluateKeyframerScalar(
    track: KfTrack<KfFloatKey>,
    frame: number,
    staticFrame = 0
): number {
    if (!track.keys.length) return 0;
    const evalData = buildScalarEval(track, staticFrame, "float");
    return evaluateScalar(evalData, frame, evalData.heldValue);
}

/**
 * 在指定帧精确求值向量轨道（POS/SCL/COL），应用 TCB、ease、repeat、lock 与 unlink。
 * @param track 向量轨道。
 * @param frame 待求值的帧号。
 * @param [staticFrame] 静态帧帧号，用于锁定值的计算。
 * @returns 插值得到的向量；空轨道返回 [0, 0, 0]。
 */
export function evaluateKeyframerVec(
    track: KfTrack<KfVec3Key>,
    frame: number,
    staticFrame = 0
): Vec3 {
    if (!track.keys.length) return [0, 0, 0];
    const evalData = buildVecEval(track, staticFrame, "vector");
    return evaluateVec(evalData, frame, [0, 0, 0]);
}

interface AnalyticEvalCacheEntry {
    /**
     * vec3 轨道的求值上下文。
     */
    vec?: VecEval;
    /**
     * 旋转轨道的求值上下文。
     */
    rot?: RotEval;
    /**
     * 标量/morph 轨道的求值上下文。
     */
    scalar?: ScalarEval;
}

const analyticEvalCache = new WeakMap<KfChannelAnalytic, AnalyticEvalCacheEntry>();

/**
 * 从 analytic 描述符重建求值上下文（按描述符对象做弱缓存），用于精确采样。
 * @param analytic 通道附带的 KfChannelAnalytic 描述符。
 * @returns 缓存的求值上下文条目。
 */
function rebuildAnalyticEval(analytic: KfChannelAnalytic): AnalyticEvalCacheEntry {
    const cached = analyticEvalCache.get(analytic);
    if (cached) return cached;
    const entry: AnalyticEvalCacheEntry = {};
    const keys = analytic.keys;
    if (analytic.kind === "vec3") {
        const track: KfTrack<KfVec3Key> = {
            flags: analytic.flags,
            unknown1: 0,
            unknown2: 0,
            keys: keys.map(key => ({
                frame: key.frame,
                tcbFlags: key.tcbFlags,
                tension: key.tension,
                continuity: key.continuity,
                bias: key.bias,
                easeTo: key.easeTo,
                easeFrom: key.easeFrom,
                value: [
                    key.value?.[0] ?? 0,
                    key.value?.[1] ?? 0,
                    key.value?.[2] ?? 0
                ] as Vec3
            }))
        };
        entry.vec = buildVecEval(track, analytic.staticFrame ?? 0, analytic.trackType);
    } else if (analytic.kind === "rot") {
        const track: KfTrack<KfRotKey> = {
            flags: analytic.flags,
            unknown1: 0,
            unknown2: 0,
            keys: keys.map(key => ({
                frame: key.frame,
                tcbFlags: key.tcbFlags,
                tension: key.tension,
                continuity: key.continuity,
                bias: key.bias,
                easeTo: key.easeTo,
                easeFrom: key.easeFrom,
                angle: key.angle ?? 0,
                axis: [
                    key.axis?.[0] ?? 0,
                    key.axis?.[1] ?? 0,
                    key.axis?.[2] ?? 0
                ] as Vec3
            }))
        };
        entry.rot = buildRotEval(track, analytic.staticFrame ?? 0);
    } else {
        const track: KfTrack<KfFloatKey> = {
            flags: analytic.flags,
            unknown1: 0,
            unknown2: 0,
            keys: keys.map(key => ({
                frame: key.frame,
                tcbFlags: key.tcbFlags,
                tension: key.tension,
                continuity: key.continuity,
                bias: key.bias,
                easeTo: key.easeTo,
                easeFrom: key.easeFrom,
                value: key.value?.[0] ?? 0
            }))
        };
        entry.scalar = buildScalarEval(track, analytic.staticFrame ?? 0, analytic.trackType);
    }
    analyticEvalCache.set(analytic, entry);
    return entry;
}

/**
 * 使用通道附带的 analytic 描述符（ease / squad / repeat / lock / unlink / morph）精确采样 3DS 解析曲线，返回与通道分量顺序一致的数组：vec3 → [x,y,z]，rot → [x,y,z,w]，float/morph → [value]。若通道没有 analytic 描述符，则返回 undefined，调用方可直接交给 AnimationSampler。
 * @param source 带有 analytic 字段的通道 / propertyTrack，或 AnimationChannelData。
 * @param time 采样时间（秒）。
 * @param [options] 采样选项：loop 表示是否按 duration 循环回绕时间，duration 为循环时长（秒）。
 * @returns 与通道分量顺序一致的数值数组；缺少 analytic 描述符时返回 undefined。
 */
export function sampleThreeDSChannel(
    source: {
        /** 通道附带的解析曲线描述符。 */
        analytic?: KfChannelAnalytic;
    } | AnimationChannelData | PropertyAnimationTrack,
    time: number,
    options: {
        /** 是否按 duration 循环回绕时间。 */
        loop?: boolean;
        /** 循环时长（秒）。 */
        duration?: number;
    } = {}
): number[] | undefined {
    const analytic = (source as any)?.analytic as KfChannelAnalytic | undefined;
    if (!analytic || analytic.version !== 1) return undefined;
    const fps = analytic.fps > 0 ? analytic.fps : 30;
    let t = Number.isFinite(time) ? time : 0;
    const duration = options.duration;
    if (options.loop && duration !== undefined && duration > 0) {
        t = ((t % duration) + duration) % duration;
    }
    const frame = t * fps;
    const entry = rebuildAnalyticEval(analytic);
    if (analytic.kind === "vec3" && entry.vec) return evaluateVec(entry.vec, frame, [0, 0, 0]);
    if (analytic.kind === "rot" && entry.rot) return evaluateRot(entry.rot, frame);
    if (entry.scalar) return [evaluateScalar(entry.scalar, frame, entry.scalar.heldValue)];
    return undefined;
}
