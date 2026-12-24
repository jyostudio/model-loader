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
import type { AnimationChannelData, AnimationClip, PropertyAnimationTrack } from "../../core/animation-utils.js";
export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];
export type KfNodeType = "ambient" | "object" | "camera" | "target" | "light" | "lightTarget" | "spot";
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
export declare function decodeKfTrackFlags(flags: number): KfTrackFlagsDecoded;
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
export declare function createEmptyKeyframer(): ParsedKeyframer;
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
export declare function parseKeyframerChunk(bytes: Uint8Array, view: DataView, dataStart: number, end: number, kf: ParsedKeyframer, context: string, onUnknown: (id: number) => void): void;
/**
 * 完成 Keyframer 收尾：解析父子层级与循环、计算静态姿态/世界矩阵，并构建动画通道与属性轨道。
 * @param kf 解析后的 Keyframer 数据。
 * @param [fps] 帧率；非有限或非正数回退为 30。
 * @returns 包含节点姿态、世界矩阵、动画 clip 与告警信息的收尾结果。
 */
export declare function finalizeKeyframer(kf: ParsedKeyframer, fps?: number): FinalizedKeyframer;
/**
 * 判断轨道是否带 repeat 标志（低两位任一置位）。
 * @param track 待检查的轨道，可缺省。
 * @returns 存在且为循环轨道时返回 true。
 */
export declare function isKeyframerTrackRepeat(track: KfTrack<KfKeyFrame> | undefined): boolean;
/**
 * 在指定帧精确求值标量轨道（FOV/ROLL/HOT/FALL 等），应用 TCB、ease、repeat、lock 与 unlink。
 * @param track 标量轨道。
 * @param frame 待求值的帧号。
 * @param [staticFrame] 静态帧帧号，用于锁定值的计算。
 * @returns 插值得到的标量值；空轨道返回 0。
 */
export declare function evaluateKeyframerScalar(track: KfTrack<KfFloatKey>, frame: number, staticFrame?: number): number;
/**
 * 在指定帧精确求值向量轨道（POS/SCL/COL），应用 TCB、ease、repeat、lock 与 unlink。
 * @param track 向量轨道。
 * @param frame 待求值的帧号。
 * @param [staticFrame] 静态帧帧号，用于锁定值的计算。
 * @returns 插值得到的向量；空轨道返回 [0, 0, 0]。
 */
export declare function evaluateKeyframerVec(track: KfTrack<KfVec3Key>, frame: number, staticFrame?: number): Vec3;
/**
 * 使用通道附带的 analytic 描述符（ease / squad / repeat / lock / unlink / morph）精确采样 3DS 解析曲线，返回与通道分量顺序一致的数组：vec3 → [x,y,z]，rot → [x,y,z,w]，float/morph → [value]。若通道没有 analytic 描述符，则返回 undefined，调用方可直接交给 AnimationSampler。
 * @param source 带有 analytic 字段的通道 / propertyTrack，或 AnimationChannelData。
 * @param time 采样时间（秒）。
 * @param [options] 采样选项：loop 表示是否按 duration 循环回绕时间，duration 为循环时长（秒）。
 * @returns 与通道分量顺序一致的数值数组；缺少 analytic 描述符时返回 undefined。
 */
export declare function sampleThreeDSChannel(source: {
    /** 通道附带的解析曲线描述符。 */
    analytic?: KfChannelAnalytic;
} | AnimationChannelData | PropertyAnimationTrack, time: number, options?: {
    /** 是否按 duration 循环回绕时间。 */
    loop?: boolean;
    /** 循环时长（秒）。 */
    duration?: number;
}): number[] | undefined;
