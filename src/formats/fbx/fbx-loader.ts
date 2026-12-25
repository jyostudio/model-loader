import { Matrix, Vector3, Vector4, Quaternion } from "@jyostudio/math";
import { Encoding } from "@jyostudio/text";
import { CompressionMode, MemoryStream, ZLibStream } from "@jyostudio/io";
import { GeometryType, type Face, type Material, type Mesh, type Model, type LayeredTexture, type SkinInfo, type JointInfo, type Keyframe, type AnimationClip, type SkinningData, type TextureMap, toTypedArrays, flattenSkinInfluences, MeshUtils, NurbsUtils, VertexCacheUtils, CurveUtils } from "../../core/index.js";
import { triangulateFace } from "../../core/mesh-utils.js";

const unzlibSync =
/**
 * 使用 zlib 解压 FBX 内嵌的压缩数据段。
 * @param compressedData 压缩后的字节数据。
 * @param expectedLength 已知的解压后字节数（来自数组声明长度）；提供时在合理范围内直接预分配并读入。
 * @returns 解压得到的字节副本。
*/
(compressedData: Uint8Array, expectedLength?: number): Uint8Array => {
    // MemoryStream 的 (buffer, byteOffset, byteLength) 重载可直接引用源文件中压缩数组的视图，
    // 避免先把整段压缩数据 slice 一份；解压输出分块读出后一次性拼接到精确大小结果。
    const input = new MemoryStream(
        new Uint8Array(compressedData.buffer),
        compressedData.byteOffset,
        compressedData.byteLength,
        false
    );
    const inflater = new ZLibStream(input, CompressionMode.decompress, true);
    const chunks: Uint8Array[] = [];
    const buffer = new Uint8Array(64 * 1024);
    let total = 0;
    let preallocatedResult: Uint8Array | undefined;
    try {
        // 常规 FBX 数组长度已知且压缩比合理时，直接把解压输出写入精确大小的最终缓冲，
        // 省去 64 KiB 分块 slice 和末尾拼接。异常压缩比/超大声明回退原分块路径，避免按不可信长度巨额预分配。
        const canPreallocate = expectedLength !== undefined && Number.isSafeInteger(expectedLength) &&
            expectedLength >= 0 && expectedLength <= 512 * 1024 * 1024 &&
            expectedLength <= compressedData.byteLength * 1024 + 65536;
        if (canPreallocate) {
            const out = new Uint8Array(expectedLength);
            let position = 0;
            while (position < expectedLength) {
                const count = inflater.read(out, position, expectedLength - position);
                if (count <= 0) break;
                position += count;
            }
            if (position === expectedLength) {
                const probe = new Uint8Array(1);
                const extra = inflater.read(probe, 0, 1);
                if (extra <= 0) {
                    preallocatedResult = out;
                } else {
                    const extraChunks: Uint8Array[] = [probe.slice(0, extra)];
                    let extraTotal = extra;
                    while (true) {
                        const count = inflater.read(buffer, 0, buffer.length);
                        if (count <= 0) break;
                        extraChunks.push(buffer.slice(0, count));
                        extraTotal += count;
                    }
                    const combined = new Uint8Array(expectedLength + extraTotal);
                    combined.set(out, 0);
                    let offset = expectedLength;
                    for (const chunk of extraChunks) {
                        combined.set(chunk, offset);
                        offset += chunk.length;
                    }
                    preallocatedResult = combined;
                }
            } else {
                // 流提前结束：返回实际长度的缓冲，让调用方保留原来相同的长度错误行为。
                preallocatedResult = out.slice(0, position);
            }
        } else {
            while (true) {
                const count = inflater.read(buffer, 0, buffer.length);
                if (count <= 0) break;
                chunks.push(buffer.slice(0, count));
                total += count;
            }
        }
    } finally {
        try { inflater.close(); } catch { /* 关闭错误不覆盖解压结果/异常 */ }
        try { input.close(); } catch { /* 忽略关闭错误 */ }
    }
    if (preallocatedResult !== undefined) return preallocatedResult;
    if (chunks.length === 1) return chunks[0];
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result;
};

interface FBXNode {
    /** 节点名称。 */
    name: string;
    /** 节点携带的属性值列表。 */
    properties: (number | string | bigint | number[] | Float32Array | Float64Array | Int32Array | BigInt64Array | Uint8Array)[];
    /** 子节点列表。 */
    children: FBXNode[];
}

interface CompiledFbxCurve {
    /** 原始 KeyValueFloat 数组（用于边界直接返回原始元素）。 */
    keyValue: ArrayLike<number>;
    /** 按原 `getT` 规则预先转换的 KTime 整数值。 */
    keyTimes: bigint[];
    /** 预先做 Number() 转换的 KeyValueFloat。 */
    keyValues: number[];
    /** 展开到每个关键帧的 KeyAttrFlags；null 表示按 0x4 处理。 */
    flags: Uint32Array | null;
    /** 原始 KeyAttrDataFloat，保留其引用和缺失状态。 */
    attrData: ArrayLike<number> | null;
    /** 实际参与求值的关键帧数量（KeyTime/KeyValueFloat 长度的最小值）。 */
    length: number;
    /** keyTimes 是否单调非降；非单调时回退原线性扫描。 */
    sorted: boolean;
    /** 上一次命中的区间起点，单调采样时用于减少二分/扫描。 */
    cursor: number;
}

interface FBXCurveConnection {
    /** 曲线所属的 AnimationCurveNode 或对象 ID。 */
    nodeId: string | number;
    /** 曲线连接的通道选择器。 */
    channel: string;
}

/**
 * 从曲线节点的属性数组中取出实际的数值数组；保留旧实现的嵌套数组兼容逻辑。
 * @param props 曲线子节点的 properties。
 * @returns 数值数组；不存在时返回 null。
 */
function fbxCurveArrayProperty(props: FBXNode["properties"] | undefined): ArrayLike<any> | null {
    if (!props || props.length === 0) return null;
    if (Array.isArray(props[0]) || ArrayBuffer.isView(props[0])) return props[0] as ArrayLike<any>;
    if (props.length > 1 && (Array.isArray(props[1]) || ArrayBuffer.isView(props[1]))) return props[1] as ArrayLike<any>;
    return Array.isArray(props[0]) ? props[0] : null;
}

/**
 * 将一条 AnimationCurve 节点预编译为可反复求值的数据；保持原 #getCurveValue 的读取顺序与数值转换。
 * @param curve 目标 AnimationCurve 节点。
 * @returns 编译结果；缺失/空关键帧时返回 null。
 */
function compileFbxCurve(curve: FBXNode): CompiledFbxCurve | null {
    const keyTime = fbxCurveArrayProperty(curve.children.find(n => n.name === "KeyTime")?.properties) as ArrayLike<number | bigint> | null;
    const keyValue = fbxCurveArrayProperty(curve.children.find(n => n.name === "KeyValueFloat")?.properties) as ArrayLike<number> | null;
    if (!keyTime || !keyValue || keyTime.length === 0) return null;
    const len = Math.min(keyTime.length, keyValue.length);
    if (len === 0) return null;

    const flags = fbxCurveArrayProperty(curve.children.find(n => n.name === "KeyAttrFlags")?.properties) as ArrayLike<any> | null;
    const refCounts = fbxCurveArrayProperty(curve.children.find(n => n.name === "KeyAttrRefCount")?.properties) as ArrayLike<any> | null;
    const attrData = fbxCurveArrayProperty(curve.children.find(n => n.name === "KeyAttrDataFloat")?.properties) as ArrayLike<number> | null;

    const keyTimes = new Array<bigint>(len);
    const keyValues = new Array<number>(len);
    let sorted = true;
    for (let i = 0; i < len; i++) {
        const rawTime = keyTime[i];
        const converted = typeof rawTime === "bigint" ? rawTime : BigInt(Math.floor(Number(rawTime)));
        keyTimes[i] = converted;
        if (i > 0 && converted < keyTimes[i - 1]) sorted = false;
        keyValues[i] = Number(keyValue[i]);
    }

    let expandedFlags: Uint32Array | null = null;
    if (flags && flags.length > 0) {
        expandedFlags = new Uint32Array(len);
        const hasRefCounts = refCounts !== null && refCounts.length > 0;
        for (let keyIndex = 0; keyIndex < len; keyIndex++) {
            if (!hasRefCounts) {
                expandedFlags[keyIndex] = Number(flags[Math.min(keyIndex, flags.length - 1)]);
                continue;
            }
            let accumulated = 0;
            let value = Number(flags[flags.length - 1]);
            for (let j = 0; j < flags.length; j++) {
                accumulated += Math.max(1, Math.floor(Number(refCounts![j] ?? 1)));
                if (keyIndex < accumulated) {
                    value = Number(flags[j]);
                    break;
                }
            }
            expandedFlags[keyIndex] = value;
        }
    }

    return { keyValue, keyTimes, keyValues, flags: expandedFlags, attrData, length: len, sorted, cursor: 0 };
}

/**
 * 按当前区间语义找到应进入插值的关键帧区间起点。单调有序时优先沿 cursor 前进，切片倒退时回退二分；非单调时保持原线性首匹配。
 * @param curve 预编译曲线。
 * @param targetKTime 当前采样时间（KTime）。
 * @returns [0, length - 2] 内的区间起点。
 */
function findFbxCurveInterval(curve: CompiledFbxCurve, targetKTime: bigint): number {
    const times = curve.keyTimes;
    const len = curve.length;
    if (!curve.sorted) {
        for (let i = 0; i < len - 1; i++) {
            if (targetKTime >= times[i] && targetKTime <= times[i + 1]) return i;
        }
        return 0;
    }
    let i = curve.cursor;
    if (i < 0 || i >= len - 1) i = 0;
    // 目标时间倒退或恰好落在当前区间起点时从头部重新找，以保持原“首个匹配区间”的边界选择。
    if (times[i] >= targetKTime) i = 0;
    while (i < len - 2 && times[i + 1] < targetKTime) i++;
    if (targetKTime < times[i] || targetKTime > times[i + 1]) {
        // 防御异常游标；正常排序输入下与当前线性扫描选择的首个区间一致。
        let lo = 0;
        let hi = len - 1;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (times[mid] < targetKTime) lo = mid + 1;
            else hi = mid;
        }
        i = Math.max(0, Math.min(len - 2, lo - 1));
    }
    curve.cursor = i;
    return i;
}

/**
 * 使用预编译数据计算曲线值；所有边界、步进/三次/旋转与 NaN 回退语义都与旧 #getCurveValue 一致。
 * @param curve 预编译曲线。
 * @param targetKTime 当前采样时间（KTime）。
 * @param isRotation 是否为旋转通道（最短弧插值）。
 * @returns 曲线值；无有效值时返回 null。
 */
function evaluateCompiledFbxCurve(curve: CompiledFbxCurve, targetKTime: bigint, isRotation: boolean): number | null {
    const len = curve.length;
    if (len === 0) return null;
    const times = curve.keyTimes;
    const values = curve.keyValues;
    if (targetKTime <= times[0]) return curve.keyValue[0] as number;
    if (targetKTime >= times[len - 1]) return curve.keyValue[len - 1] as number;
    const i = findFbxCurveInterval(curve, targetKTime);
    const ta = times[i];
    const tb = times[i + 1];
    if (!(targetKTime >= ta && targetKTime <= tb)) return curve.keyValue[0] as number;
    const range = Number(tb - ta);
    const t = range === 0 ? 0 : Number(targetKTime - ta) / range;
    const va = values[i];
    const vb = values[i + 1];
    const flag = curve.flags ? curve.flags[i] : 0x4;
    if ((flag & 0x0002) !== 0) {
        // Constant / Step 插值。
        return va;
    }
    if ((flag & 0x0008) !== 0 && len > 2) {
        // Cubic：使用邻域割线作为切线近似 Hermite（与旧实现完全相同）。
        const tPrev = i > 0 ? Number(times[i - 1]) : Number(ta);
        const tNext = i + 2 < len ? Number(times[i + 2]) : Number(tb);
        const vPrev = i > 0 ? values[i - 1] : va;
        const vNext = i + 2 < len ? values[i + 2] : vb;
        let delta = vb - va;
        if (isRotation) {
            while (delta > 180) delta -= 360;
            while (delta < -180) delta += 360;
        }
        const tbMinusTa = Number(tb) - Number(ta);
        let m0 = range > 0 ? delta / range : 0;
        let m1 = m0;
        let customSlope = false;
        if (curve.attrData && curve.attrData.length >= len * 4) {
            const r0 = Number(curve.attrData[i * 4]);
            const l1 = Number(curve.attrData[i * 4 + 1]);
            if (Number.isFinite(r0) && Number.isFinite(l1)) {
                m0 = r0; m1 = l1; customSlope = true;
            }
        }
        if (!customSlope && i > 0 && Number(ta) > tPrev) {
            let prevDiff = va - vPrev;
            if (isRotation) { while (prevDiff > 180) prevDiff -= 360; while (prevDiff < -180) prevDiff += 360; }
            const pSlope = prevDiff / (Number(ta) - tPrev);
            const nSlope = delta / range;
            m0 = (pSlope + nSlope) * 0.5 * (range / Math.max(range, 1e-30));
        }
        if (!customSlope && i + 2 < len && tNext > Number(tb)) {
            let nextDiff = vNext - vb;
            if (isRotation) { while (nextDiff > 180) nextDiff -= 360; while (nextDiff < -180) nextDiff += 360; }
            const nSlope = nextDiff / (tNext - Number(tb));
            const cSlope = delta / range;
            m1 = (cSlope + nSlope) * 0.5;
        }
        const t2 = t * t, t3 = t2 * t;
        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;
        const value = h00 * va + h10 * tbMinusTa * m0 + h01 * vb + h11 * tbMinusTa * m1;
        if (Number.isFinite(value)) return value;
    }
    let diff = vb - va;
    if (isRotation) {
        while (diff > 180) diff -= 360;
        while (diff < -180) diff += 360;
    }
    return va + diff * t;
}

/**
 * 建立 curveNodeId → channel → 目标曲线的首匹配查找表；保留原循环“遇首条连接即停”的语义。
 * @param animCurveToNode 曲线连接表。
 * @param nodeMap 对象 ID 到 FBX 节点的映射。
 * @returns 按 curveNodeId 与 channel 分组的曲线节点（缺失目标/首匹配缺失目标记为 null）。
 */
function buildFbxCurveLookup(
    animCurveToNode: Map<string | number, FBXCurveConnection>,
    nodeMap: Map<string | number, FBXNode>
): Map<string, Map<string, FBXNode | null>> {
    const lookup = new Map<string, Map<string, FBXNode | null>>();
    for (const [curveId, info] of animCurveToNode) {
        const curveNodeId = String(info.nodeId);
        let channels = lookup.get(curveNodeId);
        if (!channels) {
            channels = new Map<string, FBXNode | null>();
            lookup.set(curveNodeId, channels);
        }
        if (channels.has(info.channel)) continue;
        channels.set(info.channel, nodeMap.get(curveId) || null);
    }
    return lookup;
}

/**
 * 按 curveNodeId 汇总所有连接的曲线 ID（任意 channel），供关键帧存在性检查避免重复扫描连接表。
 * @param animCurveToNode 曲线连接表。
 * @returns curveNodeId → 曲线 ID 数组，保持连接表遍历顺序。
 */
function buildFbxCurveIdsByNode<T extends string | number>(
    animCurveToNode: Map<T, FBXCurveConnection>
): Map<string, T[]> {
    const byNode = new Map<string, T[]>();
    for (const [curveId, info] of animCurveToNode) {
        const key = String(info.nodeId);
        let list = byNode.get(key);
        if (!list) {
            list = [];
            byNode.set(key, list);
        }
        list.push(curveId);
    }
    return byNode;
}

interface FBXVector3 {
    /** X 分量。 */
    x: number;
    /** Y 分量。 */
    y: number;
    /** Z 分量。 */
    z: number;
}

interface FBXTransformProperties {
    /** 局部平移量。 */
    translation: FBXVector3;
    /** 局部旋转欧拉角（度）。 */
    rotation: FBXVector3;
    /** 局部缩放量。 */
    scaling: FBXVector3;
    /** FBX 旋转顺序枚举值。 */
    rotationOrder: number;
    /** 前置旋转欧拉角（度）。 */
    preRotation: FBXVector3;
    /** 后置旋转欧拉角（度）。 */
    postRotation: FBXVector3;
    /** 旋转偏移量。 */
    rotationOffset: FBXVector3;
    /** 旋转枢轴点。 */
    rotationPivot: FBXVector3;
    /** 缩放偏移量。 */
    scalingOffset: FBXVector3;
    /** 缩放枢轴点。 */
    scalingPivot: FBXVector3;
    /** 变换继承模式（对应 eInheritRrSs / eInheritRSrs / eInheritRrs）。 */
    inheritType: number;
}

const fbxIdentityVector =
/**
 * 创建零向量，用作平移与旋转属性的默认值。
 * @returns 各分量均为 0 的向量。
*/
(): FBXVector3 => ({ x: 0, y: 0, z: 0 });
const fbxUnitVector =
/**
 * 创建单位缩放向量。
 * @returns 各分量均为 1 的向量。
*/
(): FBXVector3 => ({ x: 1, y: 1, z: 1 });

const fbxMultiply =
/**
 * 按顺序连乘多个矩阵（行向量约定）。
 * @param matrices 依次相乘的矩阵列表。
 * @returns 连乘结果；未传入矩阵时为原单位矩阵。
*/
(...matrices: Matrix[]): Matrix => {
    let result = Matrix.identity;
    for (const matrix of matrices) {
        result = Matrix.multiply(result, matrix);
    }
    return result;
};

const fbxRotation =
/**
 * 将 FBX 欧拉旋转角（度）按指定旋转顺序转换为旋转矩阵（行向量约定）。
 * @param rotation 旋转欧拉角（度）。
 * @param order FBX 旋转顺序枚举值（0..6）。
 * @returns 旋转矩阵。
*/
(rotation: FBXVector3, order: number): Matrix => {
    const rx = Matrix.createRotationX(rotation.x * Math.PI / 180);
    const ry = Matrix.createRotationY(rotation.y * Math.PI / 180);
    const rz = Matrix.createRotationZ(rotation.z * Math.PI / 180);

    // FBX 使用外旋欧拉角顺序。当前矩阵库采用行向量约定，
    // 因此下面的乘法顺序是 FBX XYZ..ZYX 在行向量下的直接等价形式。
    switch (order) {
        case 1: return fbxMultiply(rx, rz, ry); // XZY 顺序
        case 2: return fbxMultiply(ry, rz, rx); // YZX 顺序
        case 3: return fbxMultiply(ry, rx, rz); // YXZ 顺序
        case 4: return fbxMultiply(rz, rx, ry); // ZXY 顺序
        case 5: return fbxMultiply(rz, ry, rx); // ZYX 顺序
        case 6:
            // 球面 XYZ 无法用静态欧拉矩阵表示。
            // FBX 导出器很少在模型节点上使用它；对静态与动画数据而言，
            // 回退为 XYZ 是最安全且确定的选择。
            return fbxMultiply(rx, ry, rz);
        case 0:
        default: return fbxMultiply(rx, ry, rz); // XYZ 顺序
    }
};

const fbxDefaultRotation =
/**
 * 使用默认的 XYZ 旋转顺序构建旋转矩阵。
 * @param rotation 旋转欧拉角（度）。
 * @returns 旋转矩阵。
*/
(rotation: FBXVector3): Matrix => fbxRotation(rotation, 0);

const fbxComposeLocalTransform =
/**
 * 按行向量约定组合节点的完整局部变换，包含缩放、旋转、枢轴与偏移。
 * @param properties 节点的局部变换属性。
 * @returns 局部变换矩阵。
*/
(properties: FBXTransformProperties): Matrix => {
    const translation = Matrix.createTranslation(new Vector3(
        properties.translation.x,
        properties.translation.y,
        properties.translation.z
    ));
    const rotationOffset = Matrix.createTranslation(new Vector3(
        properties.rotationOffset.x,
        properties.rotationOffset.y,
        properties.rotationOffset.z
    ));
    const rotationPivot = Matrix.createTranslation(new Vector3(
        properties.rotationPivot.x,
        properties.rotationPivot.y,
        properties.rotationPivot.z
    ));
    const rotationPivotInverse = Matrix.createTranslation(new Vector3(
        -properties.rotationPivot.x,
        -properties.rotationPivot.y,
        -properties.rotationPivot.z
    ));
    const scalingOffset = Matrix.createTranslation(new Vector3(
        properties.scalingOffset.x,
        properties.scalingOffset.y,
        properties.scalingOffset.z
    ));
    const scalingPivot = Matrix.createTranslation(new Vector3(
        properties.scalingPivot.x,
        properties.scalingPivot.y,
        properties.scalingPivot.z
    ));
    const scalingPivotInverse = Matrix.createTranslation(new Vector3(
        -properties.scalingPivot.x,
        -properties.scalingPivot.y,
        -properties.scalingPivot.z
    ));
    const scale = Matrix.createScale(
        properties.scaling.x,
        properties.scaling.y,
        properties.scaling.z
    );
    const preRotation = fbxDefaultRotation(properties.preRotation);
    const rotation = fbxRotation(properties.rotation, properties.rotationOrder);
    const postRotationInverse = Matrix.invert(fbxDefaultRotation(properties.postRotation));

    return fbxMultiply(
        scalingPivotInverse,
        scale,
        scalingPivot,
        scalingOffset,
        rotationPivotInverse,
        postRotationInverse,
        rotation,
        preRotation,
        rotationPivot,
        rotationOffset,
        translation
    );
};

const fbxComposeLocalRotation =
/**
 * 仅组合节点的局部旋转部分（后置旋转的逆、旋转与前置旋转），用于全局变换的继承计算。
 * @param properties 节点的局部变换属性。
 * @returns 局部旋转矩阵。
*/
(properties: FBXTransformProperties): Matrix => fbxMultiply(
    Matrix.invert(fbxDefaultRotation(properties.postRotation)),
    fbxRotation(properties.rotation, properties.rotationOrder),
    fbxDefaultRotation(properties.preRotation)
);

const fbxComposeGeometricTransform =
/**
 * 组合 FBX Model 的 GeometricTranslation、GeometricRotation 与 GeometricScaling（含 Model 的旋转顺序）。
 * @param modelNode FBX 的 Model 节点。
 * @param rotationOrder 该节点使用的旋转顺序枚举值。
 * @returns 几何变换矩阵。
*/
(modelNode: FBXNode, rotationOrder: number): Matrix => {
    let translation = { x: 0, y: 0, z: 0 };
    let rotation = { x: 0, y: 0, z: 0 };
    let scaling = { x: 1, y: 1, z: 1 };
    const propertiesNode = modelNode.children.find(n => n.name === "Properties70" || n.name === "Properties60");
    if (propertiesNode) {
        for (const prop of propertiesNode.children) {
            const isP = prop.name === "P";
            const isProperty = prop.name === "Property";
            if ((!isP && !isProperty) || prop.properties.length < 4) continue;
            const propName = String(prop.properties[0]);
            const valIdx = isP ? 4 : 3;
            if (prop.properties.length < valIdx + 3) continue;
            const a = Number(prop.properties[valIdx]);
            const b = Number(prop.properties[valIdx + 1]);
            const c = Number(prop.properties[valIdx + 2]);
            if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) continue;
            if (propName === "GeometricTranslation") translation = { x: a, y: b, z: c };
            else if (propName === "GeometricRotation") rotation = { x: a, y: b, z: c };
            else if (propName === "GeometricScaling") scaling = { x: a, y: b, z: c };
        }
    }
    let gm = fbxRotation(rotation, rotationOrder);
    gm = Matrix.multiply(Matrix.createScale(scaling.x, scaling.y, scaling.z), gm);
    return Matrix.multiply(gm, Matrix.createTranslation(new Vector3(translation.x, translation.y, translation.z)));
};

const fbxExtractScale =
/**
 * 通过各行向量的长度提取矩阵的缩放分量。
 * @param matrix 待提取的变换矩阵。
 * @returns 各轴缩放向量。
*/
(matrix: Matrix): FBXVector3 => ({
    x: Math.hypot(matrix.m11, matrix.m12, matrix.m13),
    y: Math.hypot(matrix.m21, matrix.m22, matrix.m23),
    z: Math.hypot(matrix.m31, matrix.m32, matrix.m33)
});

const fbxExtractRotation =
/**
 * 去除缩放分量后从矩阵中提取旋转部分。
 * @param matrix 待处理的变换矩阵。
 * @returns 去除缩放后的旋转矩阵。
*/
(matrix: Matrix): Matrix => {
    const scale = fbxExtractScale(matrix);
    return new Matrix(
        scale.x > 1e-12 ? matrix.m11 / scale.x : 1,
        scale.x > 1e-12 ? matrix.m12 / scale.x : 0,
        scale.x > 1e-12 ? matrix.m13 / scale.x : 0,
        0,
        scale.y > 1e-12 ? matrix.m21 / scale.y : 0,
        scale.y > 1e-12 ? matrix.m22 / scale.y : 1,
        scale.y > 1e-12 ? matrix.m23 / scale.y : 0,
        0,
        scale.z > 1e-12 ? matrix.m31 / scale.z : 0,
        scale.z > 1e-12 ? matrix.m32 / scale.z : 0,
        scale.z > 1e-12 ? matrix.m33 / scale.z : 1,
        0,
        0, 0, 0, 1
    );
};

const fbxWithoutTranslation =
/**
 * 复制矩阵并清除其平移分量。
 * @param matrix 待处理的变换矩阵。
 * @returns 平移分量被清零的新矩阵。
*/
(matrix: Matrix): Matrix => new Matrix(
    matrix.m11, matrix.m12, matrix.m13, matrix.m14,
    matrix.m21, matrix.m22, matrix.m23, matrix.m24,
    matrix.m31, matrix.m32, matrix.m33, matrix.m34,
    0, 0, 0, 1
);


const fbxComposeGlobalTransform =
/**
 * 按 FBX 的三种继承模式计算节点的全局变换（所有矩阵均采用行向量约定）。
 * @param localTransform 节点的完整局部变换矩阵。
 * @param localRotation 仅包含局部旋转部分的矩阵。
 * @param localProperties 节点的局部变换属性（含继承类型与缩放）。
 * @param parentGlobal 父节点的全局变换矩阵。
 * @param parentLocal 父节点的局部变换矩阵。
 * @returns 节点的全局变换矩阵。
*/
(
    localTransform: Matrix,
    localRotation: Matrix,
    localProperties: FBXTransformProperties,
    parentGlobal: Matrix,
    parentLocal: Matrix
): Matrix => {
    const parentRotation = fbxExtractRotation(parentGlobal);
    const parentNoTranslation = fbxWithoutTranslation(parentGlobal);
    const parentGlobalScaleShear = fbxMultiply(parentNoTranslation, Matrix.invert(parentRotation));
    const parentLocalScaleVector = fbxExtractScale(parentLocal);
    const parentLocalScale = Matrix.createScale(
        parentLocalScaleVector.x,
        parentLocalScaleVector.y,
        parentLocalScaleVector.z
    );
    const parentGlobalScaleShearWithoutLocal = fbxMultiply(
        Matrix.invert(parentLocalScale),
        parentGlobalScaleShear
    );
    const localScale = Matrix.createScale(
        localProperties.scaling.x,
        localProperties.scaling.y,
        localProperties.scaling.z
    );

    let globalRotationScale: Matrix;
    switch (localProperties.inheritType) {
        case 1: // eInheritRSrs 继承模式
            globalRotationScale = fbxMultiply(
                localScale,
                localRotation,
                parentGlobalScaleShear,
                parentRotation
            );
            break;
        case 2: // eInheritRrs 继承模式
            globalRotationScale = fbxMultiply(
                localScale,
                parentGlobalScaleShearWithoutLocal,
                localRotation,
                parentRotation
            );
            break;
        case 0: // eInheritRrSs 继承模式
        default:
            globalRotationScale = fbxMultiply(
                localScale,
                parentGlobalScaleShear,
                localRotation,
                parentRotation
            );
            break;
    }

    // Autodesk 会先取完整局部枢轴变换的平移分量计算全局平移，
    // 再应用继承的旋转与缩放（RS）。
    const localTranslation = new Vector3(
        localTransform.m41,
        localTransform.m42,
        localTransform.m43
    );
    const translated = Vector3.transform(localTranslation, parentGlobal);
    const globalTranslation = Matrix.createTranslation(translated);
    return fbxMultiply(globalRotationScale, globalTranslation);
};

/**
 * 解析相对 URL，用于外部缓存文件路径。
 * @param base 基准 URL。
 * @param relative 待解析的相对引用。
 * @returns 解析并规范化后的 URL。
*/
function resolveFbxRelativeUrl(base: string, relative: string): string {
    if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(relative)) return relative;
    try {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(base)) return new URL(relative, base).toString();
        const dummy = new URL(base, "http://model-loader.local/");
        const resolved = new URL(relative, dummy);
        return resolved.pathname.replace(/^\/+/, "") + resolved.search + resolved.hash;
    } catch {
        return base.substring(0, base.lastIndexOf("/") + 1) + relative;
    }
}

export class FBXLoader {
    /** 当前 #sampleAnimation 的首匹配曲线查找表；只在一次同步采样期间有效。 */
    #activeCurveLookup: Map<string, Map<string, FBXNode | null>> | null = null;
    /** 当前 #sampleAnimation 的预编译曲线缓存（按目标曲线节点对象）。 */
    #activeCompiledCurves: Map<FBXNode, CompiledFbxCurve | null> | null = null;
    /** 当前样本统一的 KTime，避免每个通道重复 BigInt 转换。 */
    #activeTargetKTime: bigint | null = null;

    /**
     * 结构化构造函数。
     * @returns FBXLoader 实例。
    */
    public static ["##STRUCT_CONSTRUCTOR##"](): FBXLoader {
        return new FBXLoader();
    }

    /**
     * 解析 FBX 内容。
     * @param content FBX 文件内容字符串、ArrayBuffer 或任意 ArrayBufferView（如 Uint8Array/Buffer/DataView）。
     * @returns 解析后的模型对象。
    */
    public parse(content: string | ArrayBuffer | ArrayBufferView): Model {
        if (typeof content === "string") {
            const root = this.#parseASCII(content);
            return toTypedArrays(this.#convertFBXToModel(root));
        }

        let bytes: Uint8Array;
        if (content instanceof ArrayBuffer) {
            bytes = new Uint8Array(content);
        } else if (ArrayBuffer.isView(content)) {
            // 保留视图的 byteOffset/byteLength，零拷贝建立字节视图（兼容 Buffer/DataView 等非零偏移）。
            bytes = new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
        } else {
            throw new Error("FBXLoader.parse：content 必须是字符串、ArrayBuffer 或 ArrayBufferView。");
        }

        const magic = "Kaydara FBX Binary  \x00";
        const header = bytes.subarray(0, Math.min(bytes.byteLength, magic.length));
        let isBinary = header.length >= magic.length;
        for (let i = 0; isBinary && i < magic.length; i++) {
            if (header[i] !== magic.charCodeAt(i)) isBinary = false;
        }

        if (isBinary) {
            const root = this.#parseBinary(bytes);
            return toTypedArrays(this.#convertFBXToModel(root));
        }
        const text = Encoding.utf8.getString(bytes);
        const root = this.#parseASCII(text);
        return toTypedArrays(this.#convertFBXToModel(root));
    }

    /**
     * 从 URL 加载并解析 FBX 文件（浏览器与 Node.js 18+ fetch 环境通用）。
     * @param url FBX 文件 URL。
     * @returns 解析后的模型对象。
    */
    public async load(url: string): Promise<Model> {
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`加载 FBX 文件失败: ${response.statusText}`);
        }
        const buffer = await response.arrayBuffer();
        const model = this.parse(buffer);
        model.name = url.split(/[?#]/)[0].split("/").pop() || "FBXModel";
        for (const mesh of model.meshes) {
            if (!mesh.cacheDeformers || mesh.cacheDeformers.length === 0) continue;
            for (const cacheInfo of mesh.cacheDeformers) {
                const fileName = cacheInfo.absoluteFileName || cacheInfo.fileName;
                if (!fileName || !/\.(pc2|mc)$/i.test(fileName)) continue;
                try {
                    const cacheUrl = resolveFbxRelativeUrl(url, fileName);
                    const cacheResponse = await fetch(cacheUrl);
                    if (!cacheResponse.ok) continue;
                    const data = VertexCacheUtils.parse(await cacheResponse.arrayBuffer());
                    if (!data) continue;
                    mesh.vertexCacheFrames = data.samples;
                    mesh.vertexCacheStartFrame = data.startFrame;
                    mesh.vertexCacheSampleRate = data.sampleRate;
                    VertexCacheUtils.applyToMesh(mesh, data, 0);
                    break;
                } catch {
                    // 外部缓存不可访问时保留元数据
                }
            }
        }
        return model;
    }

    /**
     * 解析 ASCII FBX 文本并生成节点树。
     * @param content ASCII FBX 文本内容。
     * @returns 包含全部顶层节点的根节点。
    */
    #parseASCII(content: string): FBXNode {
        const root: FBXNode = { name: "Root", properties: [], children: [] };
        const nodeStack: FBXNode[] = [root];

        let currentLine = 0;
        const lines = content.split("\n");

        while (currentLine < lines.length) {
            let line = lines[currentLine].trim();

            // 跳过注释和空行
            if (line.length === 0 || line.startsWith(";")) {
                currentLine++;
                continue;
            }

            // 处理属性中的注释（尊重引号内的分号）
            let inQuote = false;
            let escaped = false;
            let commentIndex = -1;
            for (let ci = 0; ci < line.length; ci++) {
                const ch = line[ci];
                if (escaped) { escaped = false; continue; }
                if (inQuote && ch === "\\") { escaped = true; continue; }
                if (ch === '"') { inQuote = !inQuote; continue; }
                if (ch === ";" && !inQuote) { commentIndex = ci; break; }
            }
            if (commentIndex !== -1) {
                line = line.substring(0, commentIndex).trim();
            }

            if (line.includes("{")) {
                // 节点开始
                const parts = line.split(":");
                const name = parts[0].trim();
                const propsStr = parts.slice(1).join(":").replace("{", "").trim();
                const properties = this.#parseProperties(propsStr);

                const newNode: FBXNode = { name, properties, children: [] };
                nodeStack[nodeStack.length - 1].children.push(newNode);
                nodeStack.push(newNode);
                currentLine++;
            } else if (line.includes("}")) {
                // 节点结束
                nodeStack.pop();
                currentLine++;
            } else if (line.includes(":")) {
                const parts = line.split(":");
                const name = parts[0].trim();

                if (name === "a") {
                    // 数组数据
                    let dataStr = parts.slice(1).join(":").trim();
                    if (dataStr.endsWith(",")) dataStr = dataStr.slice(0, -1);

                    const currentNode = nodeStack[nodeStack.length - 1];
                    let arrayData: number[] = [];
                    this.#parseNumberArray(dataStr, arrayData);

                    currentLine++;
                    while (currentLine < lines.length) {
                        line = lines[currentLine].trim();
                        if (line.includes("}")) {
                            break;
                        }

                        if (line.length === 0 || line.startsWith(";")) {
                            currentLine++;
                            continue;
                        }

                        if (line.endsWith(",")) line = line.slice(0, -1);
                        this.#parseNumberArray(line, arrayData);
                        currentLine++;
                    }

                    currentNode.properties.push(arrayData);
                } else {
                    // 普通属性行
                    let propsStr = parts.slice(1).join(":").trim();
                    const properties = this.#parseProperties(propsStr);

                    // 尝试读取后续行，如果它们看起来是属性的延续
                    let nextLineIdx = currentLine + 1;
                    while (nextLineIdx < lines.length) {
                        const nextLine = lines[nextLineIdx].trim();

                        // 跳过注释和空行
                        if (nextLine.length === 0 || nextLine.startsWith(";")) {
                            nextLineIdx++;
                            continue;
                        }

                        // 如果遇到块结束或开始，停止
                        if (nextLine.includes("{") || nextLine.includes("}")) break;

                        // 如果下一行包含冒号，那它是一个新属性，停止
                        if (nextLine.includes(":")) break;

                        // 否则，假设它是延续
                        // 增量解析以避免构建巨大的字符串
                        const nextProps = this.#parseProperties(nextLine);
                        for (let i = 0; i < nextProps.length; i++) {
                            properties.push(nextProps[i]);
                        }

                        currentLine = nextLineIdx; // 更新主循环的行号
                        nextLineIdx++;
                    }

                    const newNode: FBXNode = { name, properties, children: [] };
                    nodeStack[nodeStack.length - 1].children.push(newNode);
                    currentLine++;
                }
            } else {
                currentLine++;
            }
        }


        return root;
    }

    /**
     * 从以逗号分隔的文本中解析数值，并追加到目标数组。
     * @param str 待解析的数值文本。
     * @param target 可选的已有数组；未提供时新建数组。
     * @returns 追加解析结果后的数值数组。
    */
    #parseNumberArray(str: string, target?: number[]): number[] {
        const res = target || [];
        let p = 0;
        const len = str.length;
        while (p < len) {
            // 跳过空白与逗号
            while (p < len) {
                const code = str.charCodeAt(p);
                if (code !== 44 && code > 32) break; // 44 为逗号，32 为空格
                p++;
            }
            if (p >= len) break;

            const start = p;
            // 扫描至下一个逗号
            while (p < len && str.charCodeAt(p) !== 44) {
                p++;
            }
            
            const numStr = str.substring(start, p);
            const n = parseFloat(numStr);
            if (!isNaN(n)) {
                res.push(n);
            }
        }
        return res;
    }

    /**
     * 解析 ASCII FBX 的属性列表，支持带引号字符串、普通数值及超出安全整数范围的整数。
     * @param propsStr 属性文本。
     * @returns 解析出的属性值列表。
    */
    #parseProperties(propsStr: string): (number | string | bigint)[] {
        if (!propsStr) return [];

        const props: (number | string | bigint)[] = [];
        let p = 0;
        const len = propsStr.length;

        while (p < len) {
            // 跳过前导空白与逗号
            while (p < len) {
                const c = propsStr.charCodeAt(p);
                if (c !== 44 && c > 32) break;
                p++;
            }
            if (p >= len) break;

            // 判断是否为字符串
            if (propsStr.charCodeAt(p) === 34) { // "
                p++; // 跳过起始引号
                const start = p;
                while (p < len && propsStr.charCodeAt(p) !== 34) {
                    p++;
                }
                const val = propsStr.substring(start, p);
                props.push(val);
                if (p < len) p++; // 跳过结束引号
            } else {
                // 数字或未加引号的字符串（FBX 中字符串通常带引号）
                const start = p;
                while (p < len && propsStr.charCodeAt(p) !== 44) {
                    p++;
                }
                const valStr = propsStr.substring(start, p).trim();
                const num = parseFloat(valStr);
                // 仅当数值可能超出安全整数范围时才检查字面量是否为纯整数；
                // 普通小整数/浮点跳过正则，避免每个属性都执行一次正则匹配。
                let integerLiteral = false;
                if (Number.isFinite(num) && !Number.isSafeInteger(num) && valStr.length > 0) {
                    let i = (valStr.charCodeAt(0) === 43 || valStr.charCodeAt(0) === 45) ? 1 : 0;
                    integerLiteral = i < valStr.length;
                    for (; i < valStr.length; i++) {
                        const code = valStr.charCodeAt(i);
                        if (code < 48 || code > 57) {
                            integerLiteral = false;
                            break;
                        }
                    }
                }
                if (integerLiteral) {
                    try {
                        props.push(BigInt(valStr));
                    } catch {
                        props.push(num);
                    }
                } else {
                    props.push(isNaN(num) ? valStr : num);
                }
            }
        }

        return props;
    }

    /**
     * 解析二进制 FBX 数据并生成节点树。
     * @param bytes 完整二进制 FBX 数据的字节视图（保留 byteOffset）。
     * @returns 包含全部顶层节点的根节点。
    */
    #parseBinary(bytes: Uint8Array): FBXNode {
        const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let offset = 0;

        // 检查二进制 FBX 文件头 "Kaydara FBX Binary  \x00"（21 字节 + 0x1A 0x00）
        const magic = "Kaydara FBX Binary  \x00";
        for (let i = 0; i < magic.length; i++) {
            if (data.getUint8(offset++) !== magic.charCodeAt(i)) {
                throw new Error("无效的 FBX 二进制文件头");
            }
        }

        // 验证接下来的 0x1A 0x00 字节
        if (data.getUint8(offset++) !== 0x1A || data.getUint8(offset++) !== 0x00) {
            throw new Error("无效的 FBX 二进制文件头");
        }

        const version = data.getUint32(offset, true);
        offset += 4;

        const root: FBXNode = { name: "Root", properties: [], children: [] };

        while (offset < bytes.byteLength) {
            const result = this.#readBinaryNode(data, offset, version);
            if (!result) break; // 空记录（Null record）
            root.children.push(result.node);
            offset = result.nextOffset;
        }

        return root;
    }

    /**
     * 读取一个二进制 FBX 节点及其属性与子节点。
     * @param data 指向整个文件的 DataView。
     * @param offset 当前节点在文件中的字节偏移。
     * @param version FBX 文件版本号（决定头字段的宽度）。
     * @returns 读取到的节点与下一个节点的偏移；遇到空记录时返回 null。
    */
    #readBinaryNode(data: DataView, offset: number, version: number): {
        /** 解析出的二进制 FBX 节点。 */
        node: FBXNode,
        /** 下一个节点在文件中的字节偏移。 */
        nextOffset: number } | null {
        let endOffset: number;
        let numProperties: number;
        let propertyListLen: number;
        let nameLen: number;

        if (version >= 7500) {
            endOffset = Number(data.getBigUint64(offset, true));
            offset += 8;
            numProperties = Number(data.getBigUint64(offset, true));
            offset += 8;
            propertyListLen = Number(data.getBigUint64(offset, true));
            offset += 8;
            nameLen = data.getUint8(offset);
            offset += 1;
        } else {
            endOffset = data.getUint32(offset, true);
            offset += 4;
            numProperties = data.getUint32(offset, true);
            offset += 4;
            propertyListLen = data.getUint32(offset, true);
            offset += 4;
            nameLen = data.getUint8(offset);
            offset += 1;
        }

        if (endOffset === 0) {
            return null;
        }

        let name = "";
        for (let i = 0; i < nameLen; i++) {
            name += String.fromCharCode(data.getUint8(offset++));
        }
        // 如果存在，移除名称中的空字符终止符（nameLen 通常不包括它）
        name = name.replace(/\0/g, "");

        const properties: (number | string | number[])[] = [];
        for (let i = 0; i < numProperties; i++) {
            const prop = this.#readBinaryProperty(data, offset);
            properties.push(prop.value);
            offset = prop.nextOffset;
        }

        const children: FBXNode[] = [];
        if (offset < endOffset) {
            while (offset < endOffset) {
                const child = this.#readBinaryNode(data, offset, version);
                if (!child) {
                    // 空记录
                    if (version >= 7500) offset += 25;
                    else offset += 13;
                    break;
                }
                children.push(child.node);
                offset = child.nextOffset;
            }
        }

        if (offset !== endOffset) {
            // 如果需要则对齐偏移，否则直接使用 endOffset
            offset = endOffset;
        }

        return {
            node: { name, properties, children },
            nextOffset: endOffset
        };
    }

    /**
     * 读取一个二进制 FBX 属性值。
     * @param data 指向整个文件的 DataView。
     * @param offset 属性在文件中的字节偏移。
     * @returns 解析出的属性值与下一个属性的偏移。
    */
    #readBinaryProperty(data: DataView, offset: number): {
        /** 解析出的属性值（数值、字符串、类型化数组或原始字节）。 */
        value: any,
        /** 下一个属性在文件中的字节偏移。 */
        nextOffset: number } {
        const typeCode = String.fromCharCode(data.getUint8(offset));
        offset++;

        let value: any;

        switch (typeCode) {
            case "Y": // int16（16 位整数）
                value = data.getInt16(offset, true);
                offset += 2;
                break;
            case "C": // bool（布尔）
                value = data.getUint8(offset) !== 0 ? 1 : 0;
                offset += 1;
                break;
            case "I": // int32（32 位整数）
                value = data.getInt32(offset, true);
                offset += 4;
                break;
            case "F": // float（单精度浮点）
                value = data.getFloat32(offset, true);
                offset += 4;
                break;
            case "D": // double（双精度浮点）
                value = data.getFloat64(offset, true);
                offset += 8;
                break;
            case "L": // int64（64 位整数）
                value = data.getBigInt64(offset, true);
                offset += 8;
                break;
            case "S": // S: string（字符串）
            case "R": // R: raw（二进制块）
                const len = data.getUint32(offset, true);
                offset += 4;
                if (typeCode === "S") {
                    const raw = new Uint8Array(data.buffer, data.byteOffset + offset, len);
                    let str = Encoding.utf8.getString(raw);
                    // 仅在字符串实际包含 NUL 时才做替换，避免大文件中每个字符串都执行两次正则
                    value = str.includes("\x00")
                        ? str.replace(/\x00\x01/g, "::").replace(/\0/g, "")
                        : str;
                } else {
                    const raw = new Uint8Array(data.buffer, data.byteOffset + offset, len);
                    // 原始字节块需要独立持有（如内嵌纹理），因此保留复制
                    value = raw.slice();
                }
                offset += len;
                break;
            case "f": // f: float array（浮点数组）
            case "d": // d: double array（双精度浮点数组）
            case "l": // l: int64 array（64 位整数数组）
            case "i": // i: int32 array（32 位整数数组）
            case "b": // b: bool array（布尔数组）
            case "c": // c: bool array（布尔数组）
                const arrayLen = data.getUint32(offset, true);
                offset += 4;
                const encoding = data.getUint32(offset, true);
                offset += 4;
                const compressedLen = data.getUint32(offset, true);
                offset += 4;

                let elementSize = 0;
                if (typeCode === "f" || typeCode === "i") elementSize = 4;
                else if (typeCode === "d" || typeCode === "l") elementSize = 8;
                else if (typeCode === "b" || typeCode === "c") elementSize = 1;

                let arrayBuffer: ArrayBuffer | SharedArrayBuffer;
                let arrayByteOffset = 0;
                if (encoding === 0) {
                    // 未压缩数组：起始偏移对齐时直接建立视图，避免为每个大数组复制一份字节；
                    // FBX 属性是连续打包的，未对齐时 TypedArray 视图会报错，此时仍需复制。
                    const byteOffset = data.byteOffset + offset;
                    const byteLen = arrayLen * elementSize;
                    offset += byteLen;
                    if (byteOffset % elementSize === 0) {
                        arrayBuffer = data.buffer;
                        arrayByteOffset = byteOffset;
                    } else {
                        arrayBuffer = data.buffer.slice(byteOffset, byteOffset + byteLen);
                        arrayByteOffset = 0;
                    }
                } else if (encoding === 1) {
                    const compressedData = new Uint8Array(data.buffer, data.byteOffset + offset, compressedLen);
                    const decompressed = unzlibSync(compressedData, arrayLen * elementSize);
                    // 解压结果是新分配的内存，可以安全直接作为 ArrayBuffer 使用
                    if (decompressed.byteOffset === 0 && decompressed.byteLength === decompressed.buffer.byteLength) {
                        arrayBuffer = decompressed.buffer;
                    } else {
                        arrayBuffer = decompressed.buffer.slice(decompressed.byteOffset, decompressed.byteOffset + decompressed.byteLength);
                    }
                    arrayByteOffset = 0;
                    offset += compressedLen;
                } else {
                    throw new Error(`未知的压缩编码：${encoding}`);
                }

                if (typeCode === "f") value = new Float32Array(arrayBuffer, arrayByteOffset, arrayLen);
                else if (typeCode === "d") value = new Float64Array(arrayBuffer, arrayByteOffset, arrayLen);
                else if (typeCode === "i") value = new Int32Array(arrayBuffer, arrayByteOffset, arrayLen);
                else if (typeCode === "l") value = Array.from(new BigInt64Array(arrayBuffer, arrayByteOffset, arrayLen), Number);
                else if (typeCode === "b" || typeCode === "c") value = Array.from(new Uint8Array(arrayBuffer, arrayByteOffset, arrayLen), v => v !== 0 ? 1 : 0);

                break;
            default:
                throw new Error(`未知的属性类型：${typeCode}（偏移 ${offset}）`);
        }

        return { value, nextOffset: offset };
    }



    /**
     * 将 FBX 节点树转换为统一模型对象，处理层级、材质、蒙皮、动画与辅助组件。
     * @param root FBX 根节点。
     * @returns 转换后的模型。
    */
    #convertFBXToModel(root: FBXNode): Model {
        const model: Model = {
            name: "FBXModel",
            format: "fbx",
            meshes: [],
            materials: {},
            materialLibraries: []
        };

        // 0. 解析 GlobalSettings 以获取轴向和单位信息
        let axisCorrectionMatrix = Matrix.identity;
        let frameRate = 24.0; 

        // 调试：列出根节点的子项
        // console.log("[FBXLoader] 根节点子项:", root.children.map(c => c.name));

        const objsNode = root.children.find(n => n.name === "Objects");
        let globalSettings = root.children.find(n => n.name === "GlobalSettings");
        
        // 如果根节点下没有 GlobalSettings，尝试在 Objects 节点下查找
        if (!globalSettings && objsNode) {
            globalSettings = objsNode.children.find(n => n.name === "GlobalSettings");
        }

        if (globalSettings) {
            // console.log("[FBXLoader] 找到 GlobalSettings，子项:", globalSettings.children.map(c => c.name));
            const props = globalSettings.children.find(n => n.name === "Properties70" || n.name === "Properties60");
            if (props) {
                let upAxis = 1; let upAxisSign = 1;
                let frontAxis = 2; let frontAxisSign = 1;
                let coordAxis = 0; let coordAxisSign = 1;
                let unitScale = 1.0;
                let timeMode = 0;
                let customFrameRate = 24.0;

                for (const prop of props.children) {
                    const isP = prop.name === "P";
                    const isProperty = prop.name === "Property";
                    if (!isP && !isProperty) continue;

                    const propName = prop.properties[0] as string;
                    const valIdx = isP ? 4 : 3;

                    if (prop.properties.length > valIdx) {
                        const val = prop.properties[valIdx] as number;
                        if (propName === "UpAxis") upAxis = val;
                        else if (propName === "UpAxisSign") upAxisSign = val;
                        else if (propName === "FrontAxis") frontAxis = val;
                        else if (propName === "FrontAxisSign") frontAxisSign = val;
                        else if (propName === "CoordAxis") coordAxis = val;
                        else if (propName === "CoordAxisSign") coordAxisSign = val;
                        else if (propName === "UnitScaleFactor") unitScale = val;
                        else if (propName === "TimeMode") timeMode = val;
                        else if (propName === "CustomFrameRate") customFrameRate = val;
                    } else if (prop.properties.length > 0) {
                        // 回退：如果指定索引处没有值，则尝试取最后一个属性（前提是数值）
                        const lastVal = prop.properties[prop.properties.length - 1];
                        if (typeof lastVal === "number") {
                            if (propName === "UpAxis") upAxis = lastVal;
                            else if (propName === "UpAxisSign") upAxisSign = lastVal;
                            else if (propName === "FrontAxis") frontAxis = lastVal;
                            else if (propName === "FrontAxisSign") frontAxisSign = lastVal;
                            else if (propName === "CoordAxis") coordAxis = lastVal;
                            else if (propName === "CoordAxisSign") coordAxisSign = lastVal;
                            else if (propName === "UnitScaleFactor") unitScale = lastVal;
                            else if (propName === "TimeMode") timeMode = lastVal;
                            else if (propName === "CustomFrameRate") customFrameRate = lastVal; 
                        }
                    }
                }

                // 计算帧率
                switch(timeMode) {
                    case 0: frameRate = 30.0; break;
                    case 1: frameRate = 120.0; break;
                    case 2: frameRate = 100.0; break;
                    case 3: frameRate = 60.0; break;
                    case 4: frameRate = 50.0; break;
                    case 5: frameRate = 48.0; break;
                    case 6: frameRate = 30.0; break; 
                    case 9: frameRate = 30.0; break;
                    case 10: frameRate = 29.97002617; break; 
                    case 11: frameRate = 29.97002617; break; 
                    case 13: frameRate = 25.0; break; 
                    case 14: frameRate = 24.0; break;
                    case 1000: frameRate = customFrameRate; break;
                    default: frameRate = 30.0; break;
                }
                if (frameRate <= 0) frameRate = 24.0;
                // console.log(`[FBXLoader] TimeMode: ${timeMode}，FPS: ${frameRate}`);

                // 构建修正矩阵
                // 1. 缩放 (Unit Scale) -> 转换为厘米 (如果 SystemUnit 是厘米)
                // 注意：许多 FBX 文件 UnitScaleFactor 是 1.0 (表示厘米)，但可能数据本身使用了不同单位 (如米)。
                // 这里我们暂且信任 UnitScaleFactor。但如果数据值很大(3700)，那可能是厘米。如果很小(0.37)，可能是米。
                let m = Matrix.createScale(unitScale, unitScale, unitScale);

                // 2. 轴向校正 (Source Basis -> Target Basis)
                // 源：FBX 定义的 Up、Front、Coord（Right）
                // 目标（WebGL 标准）：Up=+Y，Front=+Z，Right=+X（右手系）
                // 注意：这里 Front=+Z 指的是在 Model Space 中，Z 轴正向代表“前”。
                
                const getVector =
                /**
                 * 根据轴索引与符号构造单位轴向量。
                 * @param axis 轴索引（0=X，1=Y，2=Z）。
                 * @param sign 轴方向符号（+1 或 -1）。
                 * @returns 对应方向的单位向量。
                */
                (axis: number, sign: number) => {
                    return { x: axis === 0 ? sign : 0, y: axis === 1 ? sign : 0, z: axis === 2 ? sign : 0 };
                };

                // 源空间中的基轴向量
                const sourceUp = getVector(upAxis, upAxisSign);
                const sourceFront = getVector(frontAxis, frontAxisSign);
                const sourceRight = getVector(coordAxis, coordAxisSign);

                // 我们要构建一个旋转矩阵 R，这实际上是一个基变换矩阵。
                // 使得 v_target = v_source * R (行向量)
                // R 的第 1 行 (row 0) 是 Source X 轴在 Target 空间中的表示。
                // 我们来看 Source 的 X 轴由于哪个语义决定？
                // 如果 coordAxis == 0, 那么 X 轴是 Right (或 -Right)。
                // 如果 upAxis == 0, 那么 X 轴是 Up。
                // 如果 frontAxis == 0, 那么 X 轴是 Front。
                
                const targetRight = { x: 1, y: 0, z: 0 };
                const targetUp = { x: 0, y: 1, z: 0 };
                const targetFront = { x: 0, y: 0, z: 1 };

                const mapAxis =
                /**
                 * 将源空间的基轴映射到目标空间的标准轴向量。
                 * @param srcIndex 源空间的轴索引（0=X，1=Y，2=Z）。
                 * @returns 该轴在目标空间中的方向向量。
                */
                (srcIndex: number) => {
                    // 如果 Source 的第 srcIndex 轴 (0=X, 1=Y, 2=Z) 是 Up...
                    if (upAxis === srcIndex) return { x: targetUp.x * upAxisSign, y: targetUp.y * upAxisSign, z: targetUp.z * upAxisSign };
                    if (frontAxis === srcIndex) return { x: targetFront.x * frontAxisSign, y: targetFront.y * frontAxisSign, z: targetFront.z * frontAxisSign };
                    if (coordAxis === srcIndex) return { x: targetRight.x * coordAxisSign, y: targetRight.y * coordAxisSign, z: targetRight.z * coordAxisSign };
                    return { x: 0, y: 0, z: 0 };
                };

                const row0 = mapAxis(0); // 源空间 X 轴 -> 目标向量
                const row1 = mapAxis(1); // 源空间 Y 轴
                const row2 = mapAxis(2); // 源空间 Z 轴

                // 行主序矩阵，用于右乘变换：v' = v * M
                // R = [ row0
                //       row1
                //       row2
                //       0,0,0,1 ]
                const axisMat = new Matrix(
                    row0.x, row0.y, row0.z, 0,
                    row1.x, row1.y, row1.z, 0,
                    row2.x, row2.y, row2.z, 0,
                    0, 0, 0, 1
                );

                // 应用轴变换
                m = Matrix.multiply(m, axisMat);

                axisCorrectionMatrix = m;
            }
        }

        const componentNameSafe =
        /**
         * 读取节点中可安全用作组件名称的字符串（兼容 FBX 6.x/7.x 的属性布局）。
         * @param node FBX 节点。
         * @returns 组件名称。
        */
        (node: FBXNode): string => {
            const p0 = node.properties[0];
            if (typeof p0 === "number" || typeof p0 === "bigint") return String(node.properties[1] ?? p0);
            return String(p0 ?? "");
        };

        // 辅助：从路径中提取文件名
        const getFilename =
        /**
         * 从文件路径中提取文件名（兼容正斜杠与反斜杠）。
         * @param path 文件路径。
         * @returns 路径最后一段的文件名。
        */
        (path: string): string => {
            const parts = path.split(/[/\\]/);
            return parts[parts.length - 1];
        };

        const textureMapCache = new Map<string, TextureMap>();

        const getEmbeddedContent =
        /**
         * 读取 Video 节点中内嵌的 Content 数据。
         * @param videoNode Video 节点，可为 undefined。
         * @returns 内嵌内容（字节数组或字符串）；不存在时返回 undefined。
        */
        (videoNode: FBXNode | undefined): Uint8Array | string | undefined => {
            const contentNode = videoNode?.children.find(n => n.name === "Content");
            if (!contentNode || contentNode.properties.length === 0) return undefined;
            const content = contentNode.properties[contentNode.properties.length - 1];
            if (content instanceof Uint8Array) return content;
            if (Array.isArray(content)) return new Uint8Array(content);
            if (typeof content === "string" && content.length > 0) return content;
            return undefined;
        };

        const getNodeFilePath =
        /**
         * 读取节点的相对或绝对文件路径。
         * @param node 待读取节点，可为 undefined。
         * @returns 文件路径；节点未提供路径时返回空字符串。
        */
        (node: FBXNode | undefined): string => {
            if (!node) return "";
            const relativeFilenameNode = node.children.find(n => n.name === "RelativeFilename" || n.name === "RelativeFileName");
            const filenameNode = node.children.find(n => n.name === "Filename" || n.name === "FileName");
            if (relativeFilenameNode && relativeFilenameNode.properties.length > 0) {
                return String(relativeFilenameNode.properties[0]);
            }
            if (filenameNode && filenameNode.properties.length > 0) {
                return String(filenameNode.properties[0]);
            }
            return "";
        };

        const readFbxNumberArray =
        /**
         * 读取节点下指定子节点中的数值数组。
         * @param node 待读取的节点，可为 undefined。
         * @param names 可接受的子节点名称列表。
         * @returns 数值数组；未找到有效数据时返回 undefined。
        */
        (node: FBXNode | undefined, names: string[]): number[] | undefined => {
            if (!node) return undefined;
            const child = node.children.find(n => names.includes(n.name));
            if (!child || child.properties.length === 0) return undefined;
            const last = child.properties[child.properties.length - 1] as any;
            if (Array.isArray(last) || ArrayBuffer.isView(last)) return Array.from(last as unknown as ArrayLike<number>, Number);
            if (child.properties.every(x => typeof x === "number" || typeof x === "bigint")) return child.properties.map(x => Number(x));
            return undefined;
        };

        const readFbxString =
        /**
         * 读取节点下指定子节点中的字符串值。
         * @param node 待读取的节点，可为 undefined。
         * @param names 可接受的子节点名称列表。
         * @returns 字符串值；未找到时返回 undefined。
        */
        (node: FBXNode | undefined, names: string[]): string | undefined => {
            if (!node) return undefined;
            const child = node.children.find(n => names.includes(n.name));
            if (!child || child.properties.length === 0) return undefined;
            const value = child.properties[child.properties.length - 1];
            return value === undefined || value === null ? undefined : String(value);
        };

        const getTextureMap =
        /**
         * 解析纹理 ID 对应的贴图信息并缓存结果。
         * @param textureId 纹理（或 Video）节点 ID。
         * @returns 纹理贴图对象；无法定位节点或路径时返回 null。
        */
        (textureId: string): TextureMap | null => {
            const cached = textureMapCache.get(textureId);
            if (cached) return cached;

            const textureNode = nodeMap.get(textureId);
            if (!textureNode) return null;
            const videoId = textureNode.name === "Video" ? textureId : videoConnections.get(textureId);
            const videoNode = videoId ? nodeMap.get(videoId) : undefined;
            const filePath = getNodeFilePath(videoNode) || getNodeFilePath(textureNode);
            const embeddedContent = getEmbeddedContent(videoNode ?? (textureNode.name === "Video" ? textureNode : undefined));
            if (!filePath && embeddedContent === undefined) return null;

            const textureMap: TextureMap = { file: getFilename(filePath) || `embedded_${textureId}` };
            if (embeddedContent !== undefined) textureMap.embeddedContent = embeddedContent;

            const metadataNode = textureNode;
            const translation = readFbxNumberArray(metadataNode, ["Translation"]);
            if (translation && translation.length >= 2) textureMap.translation = [translation[0], translation[1]];
            const scaling = readFbxNumberArray(metadataNode, ["Scaling"]);
            if (scaling && scaling.length >= 2) textureMap.scaling = [scaling[0], scaling[1]];
            const rotation = readFbxNumberArray(metadataNode, ["Rotation"]);
            if (rotation && rotation.length >= 2) textureMap.rotation = [rotation[0], rotation[1], rotation[2] ?? 0];
            const rotationPivot = readFbxNumberArray(metadataNode, ["RotationPivot"]);
            if (rotationPivot && rotationPivot.length >= 2) textureMap.rotationPivot = [rotationPivot[0], rotationPivot[1]];
            const crop = readFbxNumberArray(metadataNode, ["Crop"]);
            if (crop && crop.length >= 4) textureMap.crop = [crop[0], crop[1], crop[2], crop[3]];

            textureMap.uvSet = readFbxString(metadataNode, ["UVSet", "UVSetName"]);
            textureMap.textureType = readFbxString(metadataNode, ["TextureType", "TextureTypeUse"]);
            textureMap.textureUse = readFbxString(metadataNode, ["TextureUse"]);
            textureMap.wrapModeU = readFbxString(metadataNode, ["WrapModeU"]);
            textureMap.wrapModeV = readFbxString(metadataNode, ["WrapModeV"]);
            textureMap.alphaSource = readFbxString(metadataNode, ["AlphaSource"]);
            textureMap.blendMode = readFbxString(metadataNode, ["BlendMode"]);
            const premultiply = readFbxString(metadataNode, ["PremultiplyAlpha"]);
            if (premultiply !== undefined) textureMap.premultiplyAlpha = premultiply === "true" || premultiply === "1" || Number(premultiply) === 1;

            textureMapCache.set(textureId, textureMap);
            return textureMap;
        };

        const registerMaterialTexture =
        /**
         * 将纹理贴图登记到材质；同一文件与 UV 集已存在时不重复添加。
         * @param material 目标材质。
         * @param textureMap 待登记的纹理贴图。
        */
        (material: Material, textureMap: TextureMap): void => {
            if (!material.textures) material.textures = [];
            if (!material.textures.some(existing => existing === textureMap || (existing.file === textureMap.file && existing.uvSet === textureMap.uvSet))) {
                material.textures.push(textureMap);
            }
        };

        // 辅助：规范化名称（去除 Material:: 等前缀/后缀）
        // cleanName 函数：从 FBX 节点名称中提取实际名称
        // nodeType 参数：当前节点的实际类型（如 "Material", "Model" 等），用于正确识别名称
        const cleanName =
        /**
         * 清理 FBX 对象名称，去除 "Material::" 等类型前缀或后缀。
         * @param name 原始名称。
         * @param nodeType 可选的节点类型，用于判断名称中哪一段是类型名。
         * @returns 清理后的名称；处理异常时返回错误占位名。
        */
        (name: any, nodeType?: string): string => {
            try {
                const strName = String(name);
                if (strName.includes("::")) {
                    const parts = strName.split("::");
                    
                    // 如果提供了 nodeType，优先使用它来识别哪部分是类型名
                    if (nodeType) {
                        if (parts[0] === nodeType) return parts[1];
                        if (parts[1] === nodeType) return parts[0];
                    }
                    
                    // 回退：检查是否为 Type::Name（ASCII）或 Name::Type（Binary）格式
                    const types = ["Material", "Model", "Texture", "Video"];

                    if (types.includes(parts[0])) {
                        return parts[1];
                    }
                    if (types.includes(parts[1])) {
                        return parts[0];
                    }
                    // 回退：返回最后一部分（符合常见 ASCII 导出行为）
                    return parts[parts.length - 1];
                }
                return strName;
            } catch (e) {
                console.error("cleanName 处理失败：", name, e);
                return "ErrorName";
            }
        };

        // 辅助：获取节点的实际类型
        // 在二进制 FBX 6.x 中，Deformer 节点的 properties[1] 包含实际类型（如 "Cluster" 或 "Skin"）
        // 在 FBX 7.x 中，节点名称就是实际类型
        const getNodeType =
        /**
         * 获取节点的实际类型（兼容二进制 FBX 6.x 的 Deformer 类型编码）。
         * @param node 待判断的节点，可为 undefined。
         * @returns 节点类型名称；节点为空时返回空字符串。
        */
        (node: FBXNode | undefined): string => {
            if (!node) return "";
            if (node.name === "Cluster" || node.name === "Skin") return node.name;
            if (node.name !== "Deformer") return node.name;

            const candidates = [node.properties[1], node.properties[2], node.properties[0]]
                .filter(value => value !== undefined)
                .map(value => String(value));
            for (const candidate of candidates) {
                const normalized = candidate.replace(/\0\x01/g, "::").replace(/\0/g, "");
                const parts = normalized.split("::");
                const type = parts.find(part => part === "Cluster" || part === "Skin" || part === "BlendShape" || part === "BlendShapeChannel");
                if (type) return type;
            }
            return node.name;
        };

        // 1. 构建节点映射与父节点映射
        // 使用 String 作为键，避免 BigInt 与 Number 精度不一致导致的主键查找失败
        const nodeMap = new Map<string, FBXNode>();
        // 这里只记录 Model -> Model 的场景层级。FBX 对象可能有多个
        // OO 父级（Cluster、Skin、Material、SelectionSet 等），
        // 若统一当作单一场景父级，会破坏骨架结构。
        const modelParentMap = new Map<string, string>();
        const materialMap = new Map<string, string[]>(); // 模型ID -> 材质名数组
        const geometryMap = new Map<string, string>(); // 模型ID -> 几何体ID
        const textureConnections = new Map<string, Map<string, string>>(); // 材质ID -> { 属性 -> 纹理ID }
        const videoConnections = new Map<string, string>(); // 纹理ID -> VideoID

        const objectsNode = root.children.find(n => n.name === "Objects");
        const connectionsNode = root.children.find(n => n.name === "Connections");

        if (!objectsNode) return model;

        // 将所有 Model、Material、Texture、Video（以及几类其他节点）按照 ID 建立映射
        for (const node of objectsNode.children) {
            if (node.name === "Model" || node.name === "Material" || node.name === "Texture" || node.name === "Video" || node.name === "Geometry" ||
                node.name === "Deformer" || node.name === "Cluster" || node.name === "Skin" || node.name === "Camera" || node.name === "Light" ||
                node.name === "LayeredTexture" || node.name === "Constraint" || node.name === "NodeAttribute" || node.name === "Cache" || node.name === "Boundary" ||
                node.name === "AnimationStack" || node.name === "AnimationLayer" || node.name === "AnimationCurveNode" || node.name === "AnimationCurve") {
                
                const id = String(node.properties[0]);
                nodeMap.set(id, node);

                if (node.name === "Material") {
                    const material = this.#parseMaterial(node);
                    if (material) {
                        Object.defineProperty(model.materials, material.name, {
                            value: material,
                            enumerable: true,
                            configurable: true,
                            writable: true
                        });
                    }
                }
            }
        }

        const modelTextureConnections = new Map<string, string[]>();

        // 按声明顺序排列的 Texture 节点 ID 列表
        // FBX 的 LayerElementTexture.TextureId 引用的是这个顺序中的索引
        const textureNodeIdsInOrder: string[] = [];
        for (const node of objectsNode.children) {
            if (node.name === "Texture") {
                const id = String(node.properties[0]);
                textureNodeIdsInOrder.push(id);
            }
        }

        // 动画相关映射
        const animLayerToStack = new Map<string, string>();
        const animNodeToLayer = new Map<string, string>();
        const animCurveToNode = new Map<string, {
            /** 该动画曲线所属的曲线节点 ID。 */
            nodeId: string,
            /** 曲线对应的通道选择器（如 "d|X"）。 */
            channel: string }>();
        const nodePropToCurveNode = new Map<string, Map<string, string>>(); // 模型 ID -> { 属性 -> 曲线节点 ID }
        const curveNodeToTarget = new Map<string, {
            /** 目标模型节点 ID。 */
            nodeId: string,
            /** 目标属性名（如 "Lcl Translation"）。 */
            property: string }>(); // 曲线节点 ID -> 模型节点 ID/属性名
        const curveNodeToMorphChannel = new Map<string, {
            /** 目标 BlendShapeChannel 节点 ID。 */
            channelId: string,
            /** 目标属性名。 */
            property: string }>(); // 曲线节点 ID -> BlendShapeChannel 节点 ID
        const curveNodeToPropertyTarget = new Map<string, {
            /** 目标对象节点 ID。 */
            nodeId: string,
            /** 目标属性名。 */
            property: string }>(); // 曲线节点 ID -> 任意对象属性

        // 蒙皮相关映射
        const skinClusters = new Map<string, string[]>(); // skinId -> clusterId 列表
        const clusterToJoint = new Map<string, string>(); // clusterId -> 关节（Model）ID
        const geometrySkins = new Map<string, string[]>(); // geometryId/modelId -> skinId 列表
        const geometryCaches = new Map<string, string[]>(); // geometryId/modelId -> 顶点缓存变形器 ID
        const geometryBoundaries = new Map<string, string[]>(); // Geometry（TrimNurbsSurface） -> Boundary 几何体 ID
        const deformerCache = new Map<string, string>(); // 变形器 ID -> 缓存节点 ID
        const isVertexCacheDeformer =
        /**
         * 判断 Deformer 节点是否为顶点缓存变形器。
         * @param n 待判断的节点。
         * @returns 是顶点缓存变形器时返回 true。
        */
        (n: FBXNode | undefined): boolean => {
            if (!n || n.name !== "Deformer") return false;
            if (n.children.some(c => c.name === "ChannelName")) return true;
            const texts = [n.properties[1], n.properties[2], n.properties[0]].filter(v => v !== undefined).map(v => String(v));
            if (texts.some(t => /VertexCache/i.test(t))) return true;
            const props = n.children.find(c => c.name === "Properties70" || c.name === "Properties60");
            return !!props && props.children.some(p => (p.name === "P" || p.name === "Property") && String(p.properties[0]) === "ChannelName");
        };
        const clusterData = new Map<string, {
            /** 受该蒙皮簇影响的顶点索引。 */
            indexes?: ArrayLike<number>,
            /** 与顶点索引一一对应的蒙皮权重。 */
            weights?: ArrayLike<number>,
            /** 簇相对于关节的变换矩阵。 */
            transform?: ArrayLike<number>,
            /** 关节的绑定姿势全局变换矩阵。 */
            transformLink?: ArrayLike<number>,
            /** 关联模型的变换矩阵。 */
            transformAssociateModel?: ArrayLike<number>,
            /** 权重混合模式（Normalize、Additive 或 TotalOne）。 */
            mode?: string }>();

        const componentToModel = new Map<string, string>(); // Camera/Light 节点 -> Model
        const attributeToModel = new Map<string, string>(); // NodeAttribute -> Model
        const constraintToModel = new Map<string, string>();
        const constraintConnections = new Map<string, Array<{
            /** 约束连接的目标模型节点 ID。 */
            modelId: string;
            /** 连接属性名。 */
            property: string }>>();
        const addConstraintConnection =
        /**
         * 记录约束节点与目标模型之间的属性连接。
         * @param constraintId 约束节点 ID。
         * @param modelId 目标模型节点 ID。
         * @param property 连接属性名。
        */
        (constraintId: string, modelId: string, property: string): void => {
            if (!constraintConnections.has(constraintId)) constraintConnections.set(constraintId, []);
            constraintConnections.get(constraintId)!.push({ modelId, property });
        };
        const layeredTextureChildren = new Map<string, string[]>();
        const materialLayeredConnections: Array<{
            /** 材质节点 ID。 */
            materialId: string;
            /** 分层纹理连接的属性名。 */
            property: string;
            /** 分层纹理节点 ID。 */
            layeredId: string }> = [];

        // BlendShape / Morph 相关映射
        const blendShapeToGeometry = new Map<string, string>(); // BlendShape -> 基础 Geometry
        const channelToBlendShape = new Map<string, string>(); // BlendShapeChannel -> BlendShape
        const channelToShapeGeometries = new Map<string, string[]>(); // BlendShapeChannel -> Shape Geometry 列表
        const geometryMorphTargets = new Map<string, any[]>();

        // 解析 Connections，用于构建层级并分配材质
        if (connectionsNode) {
            for (const conn of connectionsNode.children) {
                const is70 = conn.name === "C";
                const is60 = conn.name === "Connect";

                if (is70 || is60) {
                    const type = conn.properties[0] as string;
                    const childId = String(conn.properties[1]);
                    const parentId = String(conn.properties[2]);

                    if (type === "OO") {
                        const childNode = nodeMap.get(childId);
                        const parentNode = nodeMap.get(parentId);
                        
                        // 使用 getNodeType 获取实际类型（处理二进制 FBX 6.x 的 Deformer 节点）
                        const childType = getNodeType(childNode);
                        const parentType = getNodeType(parentNode);

                        // FBX 6.x 格式：Texture 直接连接到 Material
                        if (childNode && childNode.name === "Texture" && parentNode && parentNode.name === "Material") {
                            if (!modelTextureConnections.has(parentId)) {
                                modelTextureConnections.set(parentId, []);
                            }
                            modelTextureConnections.get(parentId)!.push(childId);
                        }

                        if (childNode && childNode.name === "Model" && parentNode && parentNode.name === "Model") {
                            modelParentMap.set(childId, parentId);
                        } else if (childNode && childNode.name === "Material") {
                            let rawName: string;
                            if (typeof childNode.properties[0] === "number" || typeof childNode.properties[0] === "bigint") {
                                rawName = childNode.properties[1] as string;
                            } else {
                                rawName = childNode.properties[0] as string;
                            }
                            // 使用 "Material" 作为 nodeType，确保与 #parseMaterial 一致
                            const matName = cleanName(rawName, "Material");
                            if (!materialMap.has(parentId)) {
                                materialMap.set(parentId, []);
                            }
                            materialMap.get(parentId)!.push(matName);
                        } else if (childNode && parentNode && parentNode.name === "LayeredTexture" && (childNode.name === "Texture" || childNode.name === "Video" || childNode.name === "LayeredTexture")) {
                            if (!layeredTextureChildren.has(parentId)) layeredTextureChildren.set(parentId, []);
                            layeredTextureChildren.get(parentId)!.push(childId);
                        } else if (childNode && parentNode && childNode.name === "LayeredTexture" && parentNode.name === "Material") {
                            materialLayeredConnections.push({ materialId: parentId, property: "", layeredId: childId });
                        } else if (childNode && parentNode && childNode.name === "Constraint" && parentNode.name === "Model") {
                            constraintToModel.set(childId, parentId);
                        } else if (childNode && childNode.name === "Video" && parentNode && parentNode.name === "Texture") {
                            videoConnections.set(parentId, childId);
                        } else if (childNode && childNode.name === "Texture" && parentNode && parentNode.name === "Model") {
                            if (!modelTextureConnections.has(parentId)) {
                                modelTextureConnections.set(parentId, []);
                            }
                            modelTextureConnections.get(parentId)!.push(childId);
                        } else if (childNode && childNode.name === "Geometry" && parentNode && parentNode.name === "Model") {
                            geometryMap.set(parentId, childId);
                        } else if (childNode && parentNode && parentNode.name === "Model" && (childNode.name === "Camera" || childNode.name === "Light")) {
                            componentToModel.set(childId, parentId);
                        } else if (childNode && parentNode && childNode.name === "NodeAttribute" && parentNode.name === "Model") {
                            attributeToModel.set(childId, parentId);
                        } else if (childNode && parentNode && childNode.name === "Model" && parentNode.name === "NodeAttribute") {
                            attributeToModel.set(parentId, childId);
                        } else if (childNode && parentNode && parentNode.name === "Geometry" && (childNode.name === "Boundary" || getNodeType(childNode) === "Boundary" || childNode.properties[2] === "Boundary")) {
                            if (!geometryBoundaries.has(parentId)) geometryBoundaries.set(parentId, []);
                            geometryBoundaries.get(parentId)!.push(childId);
                        } else if (childNode && childNode.name === "Deformer" && isVertexCacheDeformer(childNode) && parentNode && parentNode.name === "Geometry") {
                            if (!geometryCaches.has(parentId)) geometryCaches.set(parentId, []);
                            geometryCaches.get(parentId)!.push(childId);
                        } else if (childNode && childNode.name === "Cache" && parentNode && parentNode.name === "Deformer") {
                            deformerCache.set(parentId, childId);
                        } else if (childNode && childNode.name === "Deformer" && parentNode && parentNode.name === "Cache") {
                            deformerCache.set(childId, parentId);
                        } else if (childType === "BlendShape" && parentNode && parentNode.name === "Geometry") {
                            blendShapeToGeometry.set(childId, parentId);
                        } else if (childType === "BlendShapeChannel" && parentType === "BlendShape") {
                            channelToBlendShape.set(childId, parentId);
                        } else if (childNode && childNode.name === "Geometry" && parentType === "BlendShapeChannel") {
                            if (!channelToShapeGeometries.has(parentId)) channelToShapeGeometries.set(parentId, []);
                            channelToShapeGeometries.get(parentId)!.push(childId);
                        } else if (childType === "Cluster" && parentNode && parentNode.name === "Model") {
                            // Cluster -> Model（关节）
                            clusterToJoint.set(childId, parentId);
                        } else if (childNode && childNode.name === "Model" && parentType === "Cluster") {
                            // 某些 FBX 文件可能反向：Model -> Cluster
                            // 将父级 Cluster -> 子级 Model 视为 Cluster -> Model
                            clusterToJoint.set(parentId, childId);
                        } else if (childType === "Cluster" && (parentType === "Skin" || parentNode?.name === "Deformer")) {
                            // Cluster -> Deformer（Skin）
                            if (!skinClusters.has(parentId)) skinClusters.set(parentId, []);
                            skinClusters.get(parentId)!.push(childId);
                        } else if (childNode && childNode.name === "Deformer" && parentNode && parentNode.name === "Model") {
                            // 某些 FBX 导出将 cluster 表示为包含 Indexes/Weights 的 Deformer 节点
                            // 将此类 Deformer -> Model 视为 Cluster -> Model（关节）
                            const hasClusterChildren = childNode.children.some(c => c.name === "Indexes" || c.name === "Weights");
                            if (hasClusterChildren) {
                                clusterToJoint.set(childId, parentId);
                            } else if (childType === "Skin") {
                                if (!geometrySkins.has(parentId)) geometrySkins.set(parentId, []);
                                geometrySkins.get(parentId)!.push(childId);
                            }
                        } else if (childNode && childNode.name === "Model" && parentNode && parentNode.name === "Deformer") {
                            // Model -> Deformer
                            // 即使没有 Indexes/Weights 子节点，也将连接到 Deformer 的 Model 视为蒙皮簇关联。
                            // 这里不写入 parentMap，因为骨骼不应在场景图中拥有 Deformer 父级。
                            clusterToJoint.set(parentId, childId);
                        } else if (childNode && childNode.name === "Deformer" && parentNode && (parentNode.name === "Deformer" || parentNode.name === "Skin")) {
                            // Deformer（作为 Cluster）-> Deformer（Skin）
                            const hasClusterChildren = childNode.children.some(c => c.name === "Indexes" || c.name === "Weights");
                            if (hasClusterChildren) {
                                if (!skinClusters.has(parentId)) skinClusters.set(parentId, []);
                                skinClusters.get(parentId)!.push(childId);
                            }
                        } else if (childType === "Skin" && parentNode && parentNode.name === "Geometry") {
                            // Skin（Deformer）-> Geometry
                            if (!geometrySkins.has(parentId)) geometrySkins.set(parentId, []);
                            geometrySkins.get(parentId)!.push(childId);
                        } else if (childNode && childNode.name === "AnimationLayer" && parentNode && parentNode.name === "AnimationStack") {
                            animLayerToStack.set(childId, parentId);
                        } else if (childNode && childNode.name === "AnimationCurveNode" && parentNode && parentNode.name === "AnimationLayer") {
                            animNodeToLayer.set(childId, parentId);
                        }
                    } else if (type === "PO") {
                        const childNode = nodeMap.get(childId);
                        const parentNode = nodeMap.get(parentId);
                        const constraintId = childNode?.name === "Constraint" ? childId : (parentNode?.name === "Constraint" ? parentId : undefined);
                        const modelNode = childNode?.name === "Model" ? childNode : (parentNode?.name === "Model" ? parentNode : undefined);
                        if (constraintId && modelNode) {
                            const modelId = String(modelNode.properties[0]);
                            let property = conn.properties[3];
                            if (Array.isArray(property)) {
                                const bytes = new Uint8Array(property as number[]);
                                property = Encoding.utf8.getString(bytes).replace(/\x00\x01/g, "::").replace(/\0/g, "");
                            }
                            addConstraintConnection(constraintId, modelId, String(property ?? ""));
                        }
                    } else if (type === "OP") {
                        let property = conn.properties[3];
                        if (Array.isArray(property)) {
                            const bytes = new Uint8Array(property as number[]);
                            property = Encoding.utf8.getString(bytes).replace(/\x00\x01/g, "::").replace(/\0/g, "");
                        }
                        const propStr = String(property);

                        const childNode = nodeMap.get(childId);
                        const parentNode = nodeMap.get(parentId);

                        if (childNode && parentNode && parentNode.name === "Constraint" && childNode.name === "Model") {
                            addConstraintConnection(parentId, childId, propStr);
                        } else if (childNode && parentNode && childNode.name === "Model" && parentNode.name === "Constraint") {
                            addConstraintConnection(parentId, childId, propStr);
                        } else if (childNode && parentNode && parentNode.name === "LayeredTexture" && (childNode.name === "Texture" || childNode.name === "Video" || childNode.name === "LayeredTexture")) {
                            if (!layeredTextureChildren.has(parentId)) layeredTextureChildren.set(parentId, []);
                            layeredTextureChildren.get(parentId)!.push(childId);
                        } else if (childNode && parentNode && childNode.name === "LayeredTexture" && parentNode.name === "Material") {
                            materialLayeredConnections.push({ materialId: parentId, property: propStr, layeredId: childId });
                        } else if (childNode && parentNode && childNode.name === "Constraint" && parentNode.name === "Model") {
                            constraintToModel.set(childId, parentId);
                            addConstraintConnection(childId, parentId, "Constrained Object");
                        } else if (childNode && parentNode && childNode.name === "Model" && parentNode.name === "Constraint") {
                            addConstraintConnection(parentId, childId, "Source");
                        } else if (childNode && parentNode && childNode.name === "Texture" && parentNode.name === "Material") {
                            if (!textureConnections.has(parentId)) {
                                textureConnections.set(parentId, new Map());
                            }
                            textureConnections.get(parentId)!.set(propStr, childId);
                        } else if (childNode && parentNode && childNode.name === "Video" && parentNode.name === "Material") {
                            // 某些 FBX 文件直接将 Video 连接到 Material（跳过 Texture 节点）
                            if (!textureConnections.has(parentId)) {
                                textureConnections.set(parentId, new Map());
                            }
                            textureConnections.get(parentId)!.set(propStr, childId);
                        } else if (childNode && parentNode && childNode.name === "AnimationCurve" && parentNode.name === "AnimationCurveNode") {
                             animCurveToNode.set(childId, { nodeId: parentId, channel: propStr });
                        } else if (childNode && parentNode && childNode.name === "AnimationCurveNode" && parentNode.name === "Model") {
                             if (!nodePropToCurveNode.has(parentId)) nodePropToCurveNode.set(parentId, new Map());
                             nodePropToCurveNode.get(parentId)!.set(propStr, childId);
                             curveNodeToTarget.set(childId, { nodeId: parentId, property: propStr });
                        } else if (childNode && parentNode && childNode.name === "AnimationCurveNode" && getNodeType(parentNode) === "BlendShapeChannel") {
                             curveNodeToMorphChannel.set(childId, { channelId: parentId, property: propStr });
                        } else if (childNode && parentNode && childNode.name === "AnimationCurveNode") {
                             curveNodeToPropertyTarget.set(childId, { nodeId: parentId, property: propStr });
                        }
                    }
                }
            }
        }

        // 将 BlendShapeChannel + Shape Geometry 转换为 MorphTargets（按基础 Geometry 索引）
        for (const [blendShapeId, baseGeometryId] of blendShapeToGeometry) {
            for (const [channelId, bsId] of channelToBlendShape) {
                if (bsId !== blendShapeId) continue;
                const channelNode = nodeMap.get(channelId);
                const shapeIds = channelToShapeGeometries.get(channelId) || [];
                if (!channelNode || shapeIds.length === 0) continue;

                let channelName = `morph_${channelId}`;
                const p0 = channelNode.properties[0];
                const p1 = channelNode.properties[1];
                if (typeof p0 === "number" || typeof p0 === "bigint") channelName = String(p1 ?? channelName);
                else channelName = String(p0 ?? channelName);
                channelName = cleanName(channelName).replace(/^(SubDeformer|Deformer)::/, "");

                let weight = 0;
                const deformNode = channelNode.children.find(n => n.name === "DeformPercent");
                if (deformNode && deformNode.properties.length > 0) weight = Number(deformNode.properties[0]) / 100;
                else {
                    const props = channelNode.children.find(n => n.name === "Properties70" || n.name === "Properties60");
                    if (props) {
                        const prop = props.children.find(c => c.name === "P" && String(c.properties[0]).toLowerCase() === "deformpercent");
                        if (prop && prop.properties.length > 4) weight = Number(prop.properties[4]) / 100;
                    }
                }
                if (!Number.isFinite(weight)) weight = 0;
                const fullWeights = readFbxNumberArray(channelNode, ["FullWeights"]);

                for (let si = 0; si < shapeIds.length; si++) {
                    const shapeNode = nodeMap.get(shapeIds[si]);
                    if (!shapeNode) continue;
                    const indexes = readFbxNumberArray(shapeNode, ["Indexes"]);
                    const vertices = readFbxNumberArray(shapeNode, ["Vertices"]);
                    if (!vertices || vertices.length < 3) continue;
                    const deltaCount = Math.floor(vertices.length / 3);
                    const count = indexes && indexes.length > 0 ? Math.min(indexes.length, deltaCount) : deltaCount;
                    const positions = new Float32Array(count * 3);
                    for (let i = 0; i < count * 3; i++) positions[i] = Number(vertices[i] ?? 0);
                    const target: any = {
                        name: shapeIds.length > 1 ? `${channelName}_${si}` : channelName,
                        channel: channelName,
                        weight: Math.max(0, Math.min(1, weight)),
                        fullWeight: fullWeights && fullWeights.length > si ? Number(fullWeights[si]) : 100,
                        positions
                    };
                    if (indexes && indexes.length > 0) target.vertexIndices = Uint32Array.from(indexes.slice(0, count));
                    const normals = readFbxNumberArray(shapeNode, ["Normals"]);
                    if (normals && normals.length >= count * 3) {
                        const normalDeltas = new Float32Array(count * 3);
                        for (let i = 0; i < count * 3; i++) normalDeltas[i] = Number(normals[i] ?? 0);
                        target.normals = normalDeltas;
                    }
                    if (!geometryMorphTargets.has(baseGeometryId)) geometryMorphTargets.set(baseGeometryId, []);
                    geometryMorphTargets.get(baseGeometryId)!.push(target);
                }
            }
        }

        // 收集 Cluster 节点数据（Indexes、Weights、Transform、TransformLink）
        // 同时将包含 Indexes/Weights 的 Deformer 节点视为 Cluster 条目（部分导出如此）
        for (const [id, node] of nodeMap.entries()) {
            const isClusterLike = node.name === "Cluster" || (node.name === "Deformer" && node.children.some((c: any) => c.name === "Indexes" || c.name === "Weights"));
            if (isClusterLike) {
                const indexesNode = node.children.find((n: any) => n.name === "Indexes");
                const weightsNode = node.children.find((n: any) => n.name === "Weights");
                const transformNode = node.children.find((n: any) => n.name === "Transform");
                const transformLinkNode = node.children.find((n: any) => n.name === "TransformLink");

                const entry: {
                    /** 该蒙皮簇记录的顶点索引。 */
                    indexes?: ArrayLike<number>,
                    /** 与顶点索引对应的蒙皮权重。 */
                    weights?: ArrayLike<number>,
                    /** 簇相对于关节的变换矩阵。 */
                    transform?: ArrayLike<number>,
                    /** 关节的绑定姿势全局变换矩阵。 */
                    transformLink?: ArrayLike<number>,
                    /** 关联模型的变换矩阵。 */
                    transformAssociateModel?: ArrayLike<number>,
                    /** 权重混合模式（Normalize、Additive 或 TotalOne）。 */
                    mode?: string } = {};
                if (indexesNode) {
                    const lastProp = indexesNode.properties[indexesNode.properties.length - 1];
                    if (indexesNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                        entry.indexes = lastProp as ArrayLike<number>;
                    } else {
                        entry.indexes = indexesNode.properties as unknown as ArrayLike<number>;
                    }
                }
                if (weightsNode) {
                    const lastProp = weightsNode.properties[weightsNode.properties.length - 1];
                    if (weightsNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                        entry.weights = lastProp as ArrayLike<number>;
                    } else {
                        entry.weights = weightsNode.properties as unknown as ArrayLike<number>;
                    }
                }
                if (transformNode) {
                    const lastProp = transformNode.properties[transformNode.properties.length - 1];
                    if (transformNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                        entry.transform = lastProp as ArrayLike<number>;
                    } else {
                        entry.transform = transformNode.properties as unknown as ArrayLike<number>;
                    }
                }
                if (transformLinkNode) {
                    const lastProp = transformLinkNode.properties[transformLinkNode.properties.length - 1];
                    if (transformLinkNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                        entry.transformLink = lastProp as ArrayLike<number>;
                    } else {
                        entry.transformLink = transformLinkNode.properties as unknown as ArrayLike<number>;
                    }
                }
                const transformAssociateNode = node.children.find((n: any) => n.name === "TransformAssociateModel");
                if (transformAssociateNode) {
                    const lastProp = transformAssociateNode.properties[transformAssociateNode.properties.length - 1];
                    entry.transformAssociateModel = (transformAssociateNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp)))
                        ? lastProp as ArrayLike<number>
                        : transformAssociateNode.properties as unknown as ArrayLike<number>;
                }
                const modeNode = node.children.find((n: any) => n.name === "Mode" || n.name === "LinkMode");
                if (modeNode && modeNode.properties.length > 0) {
                    const rawMode: any = modeNode.properties[modeNode.properties.length - 1];
                    if (typeof rawMode === "number" || typeof rawMode === "bigint") {
                        entry.mode = ["Normalize", "Additive", "TotalOne"][Number(rawMode)] || "Normalize";
                    } else if (rawMode !== undefined && rawMode !== null) {
                        const m = String(rawMode).toLowerCase();
                        entry.mode = m.includes("add") ? "Additive" : (m.includes("total") ? "TotalOne" : "Normalize");
                    }
                }
                clusterData.set(id, entry);
            }
        }

        // 为每个几何体构建原始蒙皮影响表
        const geometrySkinRaw = new Map<string, {
            /** 该几何体关联的蒙皮关节列表。 */
            joints: {
                /** 关节对应的模型节点 ID。 */
                id: string,
                /** 关节名称。 */
                name: string,
                /** 簇相对于关节的变换矩阵。 */
                transform?: ArrayLike<number>,
                /** 关节的绑定姿势全局变换矩阵。 */
                transformLink?: ArrayLike<number>,
                /** 关联模型的变换矩阵。 */
                transformAssociateModel?: ArrayLike<number>,
                /** 权重混合模式（Normalize、Additive 或 TotalOne）。 */
                linkMode?: string }[],
            /** 顶点索引到蒙皮影响列表的映射。 */
            vertexInfluences: Map<number, {
                /** 关节在 joints 数组中的下标。 */
                jointIndex: number,
                /** 该关节对顶点的权重。 */
                weight: number }[]>
        }>();

        // 调试：输出一些映射计数，帮助诊断为何未找到 skin
        // 诊断日志已移除

        // 回退启发式：如果没有任何 Geometry -> Model 的连接（geometryMap 为空），
        // 但在 Objects 中存在唯一的 Geometry 节点，则将该 Geometry 关联到所有类型为 Mesh 的 Model。
        // 同时，将所有找到的 Skin/Deformer 也关联到该 Geometry，便于后续解析蒙皮数据。
        if (geometryMap.size === 0) {
            const geometryIds: string[] = [];
            for (const [nid, n] of nodeMap.entries()) {
                if (n.name === "Geometry") geometryIds.push(nid);
            }
            // geometryIds 的诊断日志已移除
            if (geometryIds.length === 1) {
                const soleGeom = geometryIds[0];
                // 将每个 Model::Mesh 映射到该 Geometry
                for (const [mid, mnode] of nodeMap.entries()) {
                    if (mnode.name === "Model") {
                        // 解析 Model 类型（Mesh 等）
                        let mtype = "";
                        if (typeof mnode.properties[0] === "number" || typeof mnode.properties[0] === "bigint") mtype = String(mnode.properties[2] || "");
                        else mtype = String(mnode.properties[1] || "");
                        if (mtype === "Mesh") {
                            geometryMap.set(mid, soleGeom);
                        }
                    }
                }

                // 把所有 Skin/Deformer 映射到该 Geometry（若尚未映射）
                for (const skinId of skinClusters.keys()) {
                    if (!geometrySkins.has(soleGeom)) geometrySkins.set(soleGeom, []);
                    if (!geometrySkins.get(soleGeom)!.includes(skinId)) geometrySkins.get(soleGeom)!.push(skinId);
                }

                // 已为单个 Geometry 应用回退映射
            }
            else {
                // 列出所有 Model::Mesh 节点以供诊断
                const meshes: Array<{
                    /** 模型节点 ID。 */
                    id: any,
                    /** 模型名称。 */
                    name: string,
                    /** 模型类型（如 Mesh、LimbNode）。 */
                    type: string }> = [];
                for (const [mid, mnode] of nodeMap.entries()) {
                    if (mnode.name === "Model") {
                        let mtype = "";
                        let mname = "";
                        if (typeof mnode.properties[0] === "number" || typeof mnode.properties[0] === "bigint") { mname = String(mnode.properties[1]); mtype = String(mnode.properties[2] || ""); }
                        else { mname = String(mnode.properties[0]); mtype = String(mnode.properties[1] || ""); }
                        meshes.push({ id: mid, name: mname, type: mtype });
                    }
                }
                // 模型诊断信息已移除
            }
        }

        for (const [geometryId, skinIds] of geometrySkins.entries()) {
            const joints: {
                /** 关节对应的模型节点 ID。 */
                id: string,
                /** 关节名称。 */
                name: string,
                /** 簇相对于关节的变换矩阵。 */
                transform?: ArrayLike<number>,
                /** 关节的绑定姿势全局变换矩阵。 */
                transformLink?: ArrayLike<number>,
                /** 关联模型的变换矩阵。 */
                transformAssociateModel?: ArrayLike<number>,
                /** 权重混合模式。 */
                linkMode?: string }[] = [];
            const vertexInfluences = new Map<number, {
                /** 关节在 joints 数组中的下标。 */
                jointIndex: number,
                /** 该关节对顶点的权重。 */
                weight: number }[]>();

            for (const skinId of skinIds) {
                const clusterIds = skinClusters.get(skinId) || [];
                for (const clusterId of clusterIds) {
                    const jointModelId = clusterToJoint.get(clusterId);
                    if (jointModelId === undefined) continue;

                    // 解析关节名称
                    const jointNode = nodeMap.get(jointModelId); // 使用字符串键
                    let jointName = String(jointModelId);
                    if (jointNode) {
                        const p0 = jointNode.properties[0];
                        if (typeof p0 === "number" || typeof p0 === "bigint") {
                             jointName = jointNode.properties[1] as string;
                        } else {
                             jointName = String(p0);
                        }
                        jointName = cleanName(jointName).replace(/^Model::/, "");
                    }

                    const jointIndex = joints.length;
                    const clusterEntry = clusterData.get(clusterId);
                    joints.push({
                        id: String(jointModelId),
                        name: jointName,
                        transform: clusterEntry ? clusterEntry.transform : undefined,
                        transformLink: clusterEntry ? clusterEntry.transformLink : undefined,
                        transformAssociateModel: clusterEntry ? clusterEntry.transformAssociateModel : undefined,
                        linkMode: clusterEntry?.mode || "Normalize"
                    });

                    if (!clusterEntry || !clusterEntry.indexes || !clusterEntry.weights) continue;
                    const idxs = clusterEntry.indexes;
                    const ws = clusterEntry.weights;
                    for (let k = 0; k < idxs.length; k++) {
                        const vid = idxs[k];
                        const w = ws[k] || 0;
                        if (!vertexInfluences.has(vid)) vertexInfluences.set(vid, []);
                        vertexInfluences.get(vid)!.push({ jointIndex, weight: w });
                    }
                }
            }

            if (joints.length > 0) {
                geometrySkinRaw.set(geometryId, { joints, vertexInfluences });
            }
        }

        // 蒙皮原始数据已汇总到 geometrySkinRaw，释放连接映射以降低后续峰值内存
        geometrySkins.clear();


        // 解析材质所连接的纹理
        for (const [materialId, connections] of textureConnections) {
            const materialNode = nodeMap.get(materialId);
            if (!materialNode) continue;

            let rawMatName: string;
            if (typeof materialNode.properties[0] === "number" || typeof materialNode.properties[0] === "bigint") {
                rawMatName = materialNode.properties[1] as string;
            } else {
                rawMatName = materialNode.properties[0] as string;
            }
            const matName = cleanName(rawMatName, "Material");
            const material = model.materials[matName];
            if (!material) continue;

            for (const [property, textureId] of connections) {
                const textureMap = getTextureMap(textureId);
                if (!textureMap) {
                    console.warn(`未找到纹理 ID 的纹理路径: ${textureId}`);
                    continue;
                }
                
                // 使用 FBX 格式定义的属性名来确定贴图类型
                // FBX 标准材质属性名参考：
                // - DiffuseColor / Diffuse / Maya|baseColor - 漫反射贴图
                // - NormalMap / Bump / Maya|normalCamera - 法线/凹凸贴图  
                // - SpecularColor / Specular / Maya|specularColor - 高光贴图
                // - ShininessExponent / Shininess / ReflectionFactor - 光泽度贴图
                // - EmissiveColor / Emissive / Maya|emissionColor - 自发光贴图
                // - AmbientColor / Ambient - 环境贴图
                // - AmbientOcclusion / Maya|ambientOcclusion - AO贴图
                // - TransparentColor / Transparency / TransparencyFactor / Opacity - 透明贴图
                // - ReflectionColor / Reflection - 反射贴图
                // - DisplacementColor / Displacement / Maya|displacementShader - 置换贴图
                // - Roughness / Maya|roughness - 粗糙度贴图
                // - Metalness / Metallic / Maya|metalness - 金属度贴图
                registerMaterialTexture(material, textureMap);
                const propKey = String(property).toLowerCase();
                
                // 调试：打印实际的属性名
                // console.log('[FBX] Texture property:', property, '->', textureMap.file);
                
                // 漫反射贴图
                if (propKey === "diffusecolor" || propKey === "diffuse" || propKey === "maya|basecolor" || propKey === "basecolor" ||
                    propKey === "tex_color_map" || propKey === "3dsmax|parameters|base_color_map" || propKey === "3dsmax|parameters|diffuse_map") {
                    material.diffuseMap = textureMap;
                // 法线贴图
                } else if (propKey === "normalmap" || propKey === "maya|normalcamera" || propKey === "normal" ||
                          propKey === "tex_normal_map" || propKey === "3dsmax|parameters|norm_map" ||
                          propKey === "3dsmax|parameters|normalcamera" || propKey === "3dsmax|parameters|bump_map_on") {
                    material.normalMap = textureMap;
                // 凹凸贴图
                } else if (propKey === "bump" || propKey === "bumpmap" || propKey === "3dsmax|parameters|bump_map") {
                    material.bumpMap = textureMap;
                // 高光贴图
                } else if (propKey === "specularcolor" || propKey === "specular" || propKey === "maya|specularcolor" ||
                          propKey === "specularfactor" || propKey === "tex_specular_map" ||
                          propKey === "3dsmax|parameters|specular_map" || propKey === "3dsmax|parameters|refl_color_map" ||
                          propKey === "3dsmax|parameters|reflectivity_map") {
                    material.specularMap = textureMap;
                // 自发光贴图
                } else if (propKey === "emissivecolor" || propKey === "emissive" || propKey === "maya|emissioncolor" || propKey === "emissivefactor" ||
                           propKey === "tex_emissive_map" || propKey === "3dsmax|parameters|emission_map" || propKey === "3dsmax|parameters|emit_color_map") {
                    material.emissiveMap = textureMap;
                // 环境贴图
                } else if (propKey === "ambientcolor" || propKey === "ambient") {
                    material.ambientMap = textureMap;
                // AO 贴图
                } else if (propKey === "ambientocclusion" || propKey === "maya|ambientocclusion" || propKey === "ao" ||
                           propKey === "tex_ao_map" || propKey === "3dsmax|parameters|ao_map") {
                    material.aoMap = textureMap;
                // 透明贴图
                } else if (propKey === "transparentcolor" || propKey === "transparency" || propKey === "transparencyfactor" || propKey === "opacity" || propKey === "maya|opacity" ||
                           propKey === "tex_opacity_map" || propKey === "3dsmax|parameters|opacity_map") {
                    material.alphaMap = textureMap;
                // 光泽度贴图（传统 Phong）
                } else if (propKey === "shininessexponent" || propKey === "shininess" || propKey === "maya|glossiness" ||
                           propKey === "tex_glossiness_map" || propKey === "3dsmax|parameters|glossiness_map") {
                    // Blender PBR 导出将 roughness 纹理连接到 ShininessExponent 属性
                    // 通过文件名检测是否为 PBR roughness 纹理
                    const fileName = textureMap.file.toLowerCase();
                    if (fileName.includes("roughness") || fileName.includes("_rough") || fileName.includes("_rgh")) {
                        material.roughnessMap = textureMap;
                    } else if (fileName.includes("gloss") || fileName.includes("shininess")) {
                        material.specularExponentMap = textureMap;
                    } else {
                        // 默认行为：作为光泽度贴图（向后兼容）
                        material.specularExponentMap = textureMap;
                    }
                // 反射贴图（传统 Phong）或金属度贴图（PBR）
                } else if (propKey === "reflectionfactor" || propKey === "reflectioncolor" || propKey === "reflection") {
                    const fileName = textureMap.file.toLowerCase();
                    if (fileName.includes("metallic") || fileName.includes("metalness") || fileName.includes("_mtl")) {
                        material.metallicMap = textureMap;
                    } else {
                        material.reflectionMap = textureMap;
                    }
                // 置换贴图
                } else if (propKey === "displacementcolor" || propKey === "displacement" || propKey === "maya|displacementshader" ||
                           propKey === "3dsmax|parameters|displacement_map") {
                    material.displacementMap = textureMap;
                // 粗糙度贴图
                } else if (propKey === "roughness" || propKey === "maya|roughness" ||
                           propKey === "3dsmax|parameters|roughness_map" || propKey === "roughnessfactor") {
                    material.roughnessMap = textureMap;
                // 金属度贴图
                } else if (propKey === "metalness" || propKey === "metallic" || propKey === "maya|metalness" ||
                           propKey === "3dsmax|parameters|metalness_map" || propKey === "maya|metallic") {
                    material.metallicMap = textureMap;
                    material.metalnessMap = textureMap;
                } else if (propKey === "clearcoat" || propKey === "clearcoatfactor" || propKey === "maya|coat" ||
                           propKey === "3dsmax|parameters|coat_map") {
                    material.clearcoatMap = textureMap;
                } else if (propKey === "clearcoatroughness" || propKey === "clearcoatroughnessfactor" ||
                           propKey === "maya|coatroughness" || propKey === "3dsmax|parameters|coat_roughness_map") {
                    material.clearcoatRoughnessMap = textureMap;
                } else if (propKey === "sheen" || propKey === "sheenfactor" || propKey === "maya|sheen") {
                    material.sheenMap = textureMap;
                } else if (propKey === "anisotropy" || propKey === "anisotropyfactor" || propKey === "maya|anisotropy" ||
                           propKey === "3dsmax|parameters|anisotropy_map") {
                    material.anisotropyMap = textureMap;
                } else if (propKey === "anisotropyrotation" || propKey === "maya|anisotropyrotation" ||
                           propKey === "3dsmax|parameters|anisotropy_rotation_map") {
                    material.anisotropyRotationMap = textureMap;
                } else {
                    // 未知属性 - 打印日志以便调试和添加支持
                    console.warn(`[FBX] 未知纹理属性: "${property}" -> ${textureMap.file}`);
                }

            }
        }

        const layeredBlendNames = ["Translucent", "Additive", "Modulate", "Modulate2", "Realistic", "Realistic2", "TranslucentLighting"];
        const buildLayeredTexture =
        /**
         * 递归构建分层纹理对象，并避免循环引用。
         * @param layeredId 分层纹理节点 ID。
         * @param ancestry 已经访问过的分层纹理 ID 集合，用于检测循环。
         * @returns 构建出的分层纹理对象。
        */
        (layeredId: string, ancestry: Set<string>): LayeredTexture => {
            const layeredNode = nodeMap.get(layeredId);
            const blendModes = layeredNode ? readFbxNumberArray(layeredNode, ["BlendMode", "BlendModeArray"]) : undefined;
            const alpha = layeredNode ? readFbxNumberArray(layeredNode, ["Alpha", "AlphaArray", "Weight"]) : undefined;
            const textures: TextureMap[] = [];
            const children: LayeredTexture[] = [];
            for (const childId of layeredTextureChildren.get(layeredId) || []) {
                const childNode = nodeMap.get(childId);
                if (childNode?.name === "LayeredTexture") {
                    if (ancestry.has(childId)) continue;
                    const nextAncestry = new Set(ancestry);
                    nextAncestry.add(layeredId);
                    children.push(buildLayeredTexture(childId, nextAncestry));
                    // 嵌套层纹理已包含在 child.textures 中，下面统一展开
                } else {
                    const texture = getTextureMap(childId);
                    if (texture) {
                        textures.push(texture);
                        // 预先放入叶纹理，后面再追加子层展开纹理
                    }
                }
            }
            for (const child of children) {
                if (child.textures) textures.push(...child.textures);
            }
            return {
                id: layeredId,
                name: layeredNode ? cleanName(componentNameSafe(layeredNode)) : undefined,
                blendModes,
                blendModeNames: blendModes ? blendModes.map(n => layeredBlendNames[Number(n)] ?? String(n)) : undefined,
                alpha,
                textures,
                children: children.length > 0 ? children : undefined
            };
        };
        for (const layeredConn of materialLayeredConnections) {
            const materialNode = nodeMap.get(layeredConn.materialId);
            const layeredNode = nodeMap.get(layeredConn.layeredId);
            if (!materialNode || !layeredNode) continue;
            const rawName = typeof materialNode.properties[0] === "number" || typeof materialNode.properties[0] === "bigint"
                ? materialNode.properties[1] as string
                : materialNode.properties[0] as string;
            const mat = model.materials[cleanName(rawName, "Material")];
            if (!mat) continue;
            const layered = buildLayeredTexture(layeredConn.layeredId, new Set());
            for (const texture of layered.textures || []) registerMaterialTexture(mat, texture);
            if (!mat.layeredTextures) mat.layeredTextures = [];
            mat.layeredTextures.push(layered);
            const propKey = layeredConn.property.toLowerCase();
            if ((propKey === "diffusecolor" || propKey === "diffuse" || propKey === "") && !mat.diffuseMap && layered.textures?.[0]) mat.diffuseMap = layered.textures[0];
        }

        const readCacheScalar =
        /**
         * 读取 Cache/Deformer 节点中的标量属性，兼容直接子节点与 Properties70/60。
         * @param node 待读取的节点。
         * @param name 属性名称。
         * @returns 属性值；不存在时返回 undefined。
        */
        (node: FBXNode, name: string): any => {
            const direct = node.children.find(c => c.name === name);
            if (direct && direct.properties.length > 0) return direct.properties[direct.properties.length - 1];
            const props = node.children.find(c => c.name === "Properties70" || c.name === "Properties60");
            if (props) {
                const p = props.children.find(c => (c.name === "P" || c.name === "Property") && String(c.properties[0]) === name);
                if (p) {
                    const idx = p.name === "P" ? 4 : 3;
                    if (p.properties.length > idx) return p.properties[idx];
                }
            }
            return undefined;
        };
        const cacheObjectMeta = new Map<string, {
            /** 缓存文件名。 */
            fileName?: string;
            /** 缓存文件的绝对路径。 */
            absoluteFileName?: string;
            /** 缓存文件类型编码。 */
            cacheFileType?: number }>();
        for (const node of objectsNode.children) {
            if (node.name !== "Cache") continue;
            const id = String(node.properties[0]);
            cacheObjectMeta.set(id, {
                fileName: readCacheScalar(node, "CacheFileName") !== undefined ? String(readCacheScalar(node, "CacheFileName")) : undefined,
                absoluteFileName: readCacheScalar(node, "CacheAbsoluteFileName") !== undefined ? String(readCacheScalar(node, "CacheAbsoluteFileName")) : undefined,
                cacheFileType: readCacheScalar(node, "CacheFileType") !== undefined ? Number(readCacheScalar(node, "CacheFileType")) : undefined
            });
        }
        const cacheDeformers: any[] = [];
        const cacheDeformersByGeometry = new Map<string, any[]>();
        for (const [geometryId, deformerIds] of geometryCaches) {
            for (const deformerId of deformerIds) {
                const dNode = nodeMap.get(deformerId);
                if (!dNode) continue;
                const cacheId = deformerCache.get(deformerId);
                const cacheMeta = cacheId ? cacheObjectMeta.get(cacheId) : undefined;
                const rawName = dNode.properties[0];
                const dName = typeof rawName === "number" || typeof rawName === "bigint" ? String(dNode.properties[1] ?? deformerId) : String(rawName ?? deformerId);
                const activeVal = readCacheScalar(dNode, "Active");
                const info = {
                    id: deformerId,
                    name: cleanName(dName),
                    geometryId,
                    cacheId,
                    channelName: readCacheScalar(dNode, "ChannelName") !== undefined ? String(readCacheScalar(dNode, "ChannelName")) : undefined,
                    channelType: readCacheScalar(dNode, "ChannelType") !== undefined ? Number(readCacheScalar(dNode, "ChannelType")) : undefined,
                    active: activeVal === undefined ? true : !(activeVal === 0 || activeVal === false || activeVal === "0" || activeVal === "false"),
                    cacheSet: readCacheScalar(dNode, "CacheSet") !== undefined ? String(readCacheScalar(dNode, "CacheSet")) : undefined,
                    fileName: cacheMeta?.fileName,
                    absoluteFileName: cacheMeta?.absoluteFileName,
                    cacheFileType: cacheMeta?.cacheFileType
                };
                cacheDeformers.push(info);
                if (!cacheDeformersByGeometry.has(geometryId)) cacheDeformersByGeometry.set(geometryId, []);
                cacheDeformersByGeometry.get(geometryId)!.push(info);
            }
        }
        if (cacheDeformers.length > 0) model.caches = cacheDeformers;

        const transformPropertiesCache = new Map<string, FBXTransformProperties>();
        const localTransformCache = new Map<string, Matrix>();
        const sourceGlobalTransformCache = new Map<string, Matrix>();

        const getTransformProperties =
        /**
         * 获取并缓存节点的局部变换属性。
         * @param nodeId 节点 ID。
         * @returns 节点的局部变换属性。
        */
        (nodeId: string): FBXTransformProperties => {
            let properties = transformPropertiesCache.get(nodeId);
            if (!properties) {
                properties = this.#getNodeTransformProperties(nodeMap.get(nodeId));
                transformPropertiesCache.set(nodeId, properties);
            }
            return properties;
        };

        const getLocalTransform =
        /**
         * 获取并缓存节点的局部变换矩阵。
         * @param nodeId 节点 ID。
         * @returns 节点的局部变换矩阵。
        */
        (nodeId: string): Matrix => {
            let local = localTransformCache.get(nodeId);
            if (!local) {
                local = fbxComposeLocalTransform(getTransformProperties(nodeId));
                localTransformCache.set(nodeId, local);
            }
            return local;
        };

        const getSourceGlobalTransform =
        /**
         * 按模型层级递归计算尚未应用轴修正的节点全局变换，并缓存结果。
         * @param nodeId 节点 ID。
         * @param visiting 当前递归路径上的节点 ID 集合，用于检测循环。
         * @returns 节点在源空间中的全局变换矩阵。
        */
        (nodeId: string, visiting = new Set<string>()): Matrix => {
            const cached = sourceGlobalTransformCache.get(nodeId);
            if (cached) return cached;
            if (visiting.has(nodeId)) {
                throw new Error(`FBX 模型层级在节点 ${nodeId} 处存在循环引用。`);
            }
            visiting.add(nodeId);

            const local = getLocalTransform(nodeId);
            const properties = getTransformProperties(nodeId);
            const parentId = modelParentMap.get(nodeId);
            let global = local;
            if (parentId && parentId !== "0" && nodeMap.get(parentId)?.name === "Model") {
                const parentGlobal = getSourceGlobalTransform(parentId, visiting);
                const parentLocal = getLocalTransform(parentId);
                global = fbxComposeGlobalTransform(
                    local,
                    fbxComposeLocalRotation(properties),
                    properties,
                    parentGlobal,
                    parentLocal
                );
            }

            visiting.delete(nodeId);
            sourceGlobalTransformCache.set(nodeId, global);
            return global;
        };

        const getGlobalTransform =
        /**
         * 获取应用坐标轴与单位修正后的节点全局变换矩阵。
         * @param nodeId 节点 ID。
         * @returns 修正后的全局变换矩阵。
        */
        (nodeId: string): Matrix => Matrix.multiply(
            getSourceGlobalTransform(nodeId),
            axisCorrectionMatrix
        );

        // 构建场景节点列表（保留非骨骼对象层级与变换）
        const sceneNodes: any[] = [];
        const modelNodeIndexById = new Map<string, number>();
        const modelNodesInOrder = objectsNode.children.filter(n => n.name === "Model");
        for (const modelNode of modelNodesInOrder) {
            const p0 = modelNode.properties[0];
            const id = String(p0);
            let name = typeof p0 === "number" || typeof p0 === "bigint" ? String(modelNode.properties[1] ?? id) : id;
            let type = typeof p0 === "number" || typeof p0 === "bigint" ? String(modelNode.properties[2] ?? "") : String(modelNode.properties[1] ?? "");
            name = cleanName(name);
            modelNodeIndexById.set(id, sceneNodes.length);
            sceneNodes.push({ id, name, type });
        }
        for (let i = 0; i < sceneNodes.length; i++) {
            const id = sceneNodes[i].id as string;
            const parentId = modelParentMap.get(id);
            if (parentId && modelNodeIndexById.has(parentId)) {
                sceneNodes[i].parent = modelNodeIndexById.get(parentId);
            }
            const localMatrix = getLocalTransform(id);
            const worldMatrix = getGlobalTransform(id);
            sceneNodes[i].localTransform = Float32Array.from(localMatrix.values);
            sceneNodes[i].worldTransform = Float32Array.from(worldMatrix.values);
        }
        if (sceneNodes.length > 0) model.nodes = sceneNodes;
        const registerMeshNode =
        /**
         * 将解析出的网格与对应场景节点、网格世界变换及网格索引建立关联。
         * @param modelNode 网格对应的 Model 节点。
         * @param mesh 解析出的网格对象（当前实现不直接读取该参数）。
        */
        (modelNode: FBXNode, mesh: any): void => {
            const id = String(modelNode.properties[0]);
            const idx = modelNodeIndexById.get(id);
            if (idx === undefined) return;
            sceneNodes[idx].meshIndex = model.meshes.length;
            const tf = getTransformProperties(id);
            const finalMatrix = Matrix.multiply(fbxComposeGeometricTransform(modelNode, tf.rotationOrder), getGlobalTransform(id));
            sceneNodes[idx].meshWorldTransform = Float32Array.from(finalMatrix.values);
        };

        // -----------------------------------------------------------------------------------------
        // 构建骨架（Skeleton）与绑定姿势（BindPose）
        // -----------------------------------------------------------------------------------------
        const bindPose: Matrix[] = [];
        const inverseBindPose: Matrix[] = [];
        const skeletonHierarchy: number[] = [];
        const boneNames: string[] = [];
        const animationClips: { [name: string]: AnimationClip } = {};
        const boneIdToIndex = new Map<string, number>();
        // 全局骨骼 JointInfo 模板：顺序与 sortedBones / skinningData 完全一致，
        // 供所有带 skin 的 mesh 浅拷贝出各自独立的 joint 对象（Matrix 引用只读共享）。
        const jointInfos: JointInfo[] = [];

        // 1. 收集所有骨骼
        const allBoneIds = new Set<string>();
        for (const clusterIds of skinClusters.values()) {
            for (const cId of clusterIds) {
                const linkId = clusterToJoint.get(cId);
                if (linkId) allBoneIds.add(linkId);
            }
        }
        if (allBoneIds.size === 0) {
             for(const [id, node] of nodeMap) {
                 if (node.name === "Model") {
                     // 检查是否为 LimbNode 类型
                     // FBX 7.x: properties[2] 是类型
                     // 二进制 FBX 6.x: properties[0] 格式为 "Name\x00\x01Type"
                     let typeProp = node.properties[2] as string;
                     if (!typeProp && node.properties[0]) {
                         const prop0 = String(node.properties[0]);
                         const sepIdx = prop0.indexOf('\x00\x01');
                         if (sepIdx >= 0) {
                             typeProp = prop0.substring(sepIdx + 2);
                         }
                     }
                     if (typeProp === "LimbNode") allBoneIds.add(id);
                 }
             }
        }

        const queue = Array.from(allBoneIds);
        while(queue.length > 0) {
            const id = queue.pop();
            if (!id) continue;
            
            const pid = modelParentMap.get(id);
            if (pid && pid !== "0") {
                if (!allBoneIds.has(pid)) {
                   const pNode = nodeMap.get(pid);
                   if (pNode && pNode.name === "Model") {
                       allBoneIds.add(pid);
                       queue.push(pid);
                   }
                }
            }
        }

        const getDepth =
        /**
         * 计算节点在模型层级中的深度（向上遍历至根节点，遇到循环即停止）。
         * @param id 节点 ID。
         * @returns 层级深度。
        */
        (id: string): number => {
            let d = 0;
            let p = modelParentMap.get(id);
            const visited = new Set<string>([id]);
            while (p && !visited.has(p)) {
                visited.add(p);
                d++;
                p = modelParentMap.get(p);
            }
            return d;
        };
        const sortedBones = Array.from(allBoneIds).sort((a, b) => getDepth(a) - getDepth(b));
        sortedBones.forEach((id, i) => boneIdToIndex.set(id, i));

        for (let boneIndex = 0; boneIndex < sortedBones.length; boneIndex++) {
            const boneId = sortedBones[boneIndex];
            const pId = modelParentMap.get(boneId);
            const parentIndex = (pId && boneIdToIndex.has(pId)) ? boneIdToIndex.get(pId)! : -1;
            skeletonHierarchy.push(parentIndex);

            // 收集骨骼名称 - 需要兼容 FBX 6.x 和 7.x 格式
            const boneNode = nodeMap.get(boneId);
            let boneName = `Bone_${boneIdToIndex.get(boneId)}`;
            if (boneNode && boneNode.properties.length > 0) {
                const p0 = boneNode.properties[0];
                if (typeof p0 === "number" || typeof p0 === "bigint") {
                    // FBX 7.x 格式: properties[0]=ID, properties[1]=Name, properties[2]=Type
                    if (boneNode.properties.length > 1) {
                        boneName = String(boneNode.properties[1]);
                    }
                } else {
                    // FBX 6.x 格式: properties[0]=Name, properties[1]=Type
                    boneName = String(p0);
                }
                // 清理名称，移除 "Model::" 前缀
                boneName = cleanName(boneName).replace(/^Model::/, '');
            }
            boneNames.push(boneName);

            let globalBindPose: Matrix | null = null;
            
            for (const [cId, jointId] of clusterToJoint) {
                if (jointId === boneId) {
                    const cData = clusterData.get(cId);
                    if (cData && cData.transformLink) {
                        const mArr = cData.transformLink as ArrayLike<number>;
                        if(mArr.length >= 16) {
                            const rawGlobal = new Matrix(
                                mArr[0], mArr[1], mArr[2], mArr[3],
                                mArr[4], mArr[5], mArr[6], mArr[7],
                                mArr[8], mArr[9], mArr[10], mArr[11],
                                mArr[12], mArr[13], mArr[14], mArr[15]
                            );
                            // 对绑定校准矩阵应用全局轴修正，
                            // 使其与修正后的网格顶点处于同一空间。
                            globalBindPose = Matrix.multiply(rawGlobal, axisCorrectionMatrix);
                            break; 
                        }
                    }
                }
            }

            if (!globalBindPose) {
                globalBindPose = getGlobalTransform(boneId);
            }

            const inverseBindMatrix = Matrix.invert(globalBindPose);
            inverseBindPose.push(inverseBindMatrix);

            let localBind: Matrix;
            if (parentIndex !== -1) {
                const parentGlobalInv = inverseBindPose[parentIndex];
                const parentGlobal = Matrix.invert(parentGlobalInv);
                localBind = Matrix.multiply(globalBindPose, Matrix.invert(parentGlobal));
            } else {
                localBind = globalBindPose;
            }
            bindPose.push(localBind);

            // 全局 JointInfo：parent 使用全局骨骼索引（根节点省略，与 glTF 输出一致），
            // transform 为局部绑定矩阵，inverseBindMatrix 与 skinningData.inverseBindPose 同槽位一致。
            jointInfos.push({
                name: boneName,
                id: boneId,
                inverseBindMatrix,
                ...(parentIndex >= 0 ? { parent: parentIndex } : {}),
                transform: localBind
            });
        }

        // 绑定姿势计算完成后，蒙皮连接与簇数据不再被使用，提前释放
        skinClusters.clear();
        clusterData.clear();

        // -----------------------------------------------------------------------------------------
        // 解析动画（Animations）
        // -----------------------------------------------------------------------------------------
        const stackNodes: FBXNode[] = [];
        if (root.children) stackNodes.push(...root.children.filter(n => n.name === "AnimationStack"));
        const objsNodeForAnim = root.children.find(n => n.name === "Objects");
        if(objsNodeForAnim) stackNodes.push(...objsNodeForAnim.children.filter(n => n.name === "AnimationStack"));
        
        // 关键帧存在性检查按 curveNodeId 直接查函数曲线 ID，避免为每个曲线节点重复扫描整个连接表。
        const curveIdsByNodeId = buildFbxCurveIdsByNode(animCurveToNode);
        for (const stack of stackNodes) {
             const rawName = typeof stack.properties[1] === "string" ? stack.properties[1] : String(stack.properties[0]);
             // 为稳妥起见，全局替换所有 "::"
             const stackName = rawName.replace(/::/g, "_");
             
             const layers: FBXNode[] = [];
             if (stack.children) {
                stack.children.filter(n => n.name === "AnimationLayer").forEach(l => layers.push(l));
             }
             
             for(const [layerId, stackId] of animLayerToStack) {
                 if (String(stackId) === String(stack.properties[0])) {
                      const lNode = nodeMap.get(layerId);
                      if(lNode && !layers.includes(lNode)) layers.push(lNode);
                 }
             }

             // 解析起止时间
             let localStart = 0;
             let localStop = 0; // KTime
             let duration = 0;
             let startTime = 0;

             const propsNode = stack.children ? stack.children.find(n => n.name === 'Properties70') : null;
             if (propsNode && propsNode.children) {
                 for (const prop of propsNode.children) {
                     if (prop.name === 'P') {
                         const propName = prop.properties[0] as string;
                         if (propName === 'LocalStart') {
                             localStart = Number(prop.properties[4]); 
                         }
                         if (propName === 'LocalStop') {
                             localStop = Number(prop.properties[4]); 
                         }
                     }
                 }
                 const KTIME_SEC = 46186158000;
                 startTime = localStart / KTIME_SEC;
                 const stopTime = localStop / KTIME_SEC;
                 duration = stopTime - startTime;
             }

             if (duration <= 0.001) {
                  // 回退为 1 秒
                  // 有些 AnimationStack 可能只包含姿势
                  
                  // if (layers.length > 0) console.log(`Stack ${stackName} 时长 <= 0，默认取 1 秒`);
                  duration = 1.0;
             }

             if (layers.length === 0) {
                 // console.warn(`Stack ${stackName}（ID：${stack.properties[0]}）没有动画层，已跳过。`);
                 continue;
             }

             // console.log(`处理 Stack：${stackName}，层数：${layers.length}，时长：${duration.toFixed(3)}s，起始：${startTime.toFixed(3)}s`);

             const boneCurves = new Map<number, {
                 /** 平移曲线节点。 */
                 translation?: FBXNode,
                 /** 旋转曲线节点。 */
                 rotation?: FBXNode,
                 /** 缩放曲线节点。 */
                 scaling?: FBXNode }>();
             // 合并所有 AnimationLayer 的曲线节点（按层顺序，后层同通道覆盖前层）。
             const layerCurveNodes: FBXNode[] = [];
             const layerNodesList: FBXNode[][] = [];
             const layerMeta: {
                 /** 动画层的混合权重（0..1）。 */
                 weight: number;
                 /** 动画层混合模式。 */
                 blendMode: "Override" | "Additive" }[] = [];
             for (const layer of layers) {
                 const layerId = String(layer.properties[0]);
                 const nodesForLayer: FBXNode[] = [];
                 layer.children.filter(n => n.name === "AnimationCurveNode").forEach(n => nodesForLayer.push(n));
                 for (const [cNodeId, lId] of animNodeToLayer) {
                     if (String(lId) === layerId) {
                         const cn = nodeMap.get(cNodeId);
                         if (cn && !nodesForLayer.includes(cn)) nodesForLayer.push(cn);
                     }
                 }
                 for (const curveNode of nodesForLayer) {
                     if (!layerCurveNodes.includes(curveNode)) layerCurveNodes.push(curveNode);
                 }
                 layerNodesList.push(nodesForLayer);
                 let weightRaw: any = undefined;
                 let blendRaw: any = undefined;
                 const propsNodeLayer = layer.children.find(n => n.name === "Properties70" || n.name === "Properties60");
                 const readLayerChild =
                 /**
                  * 读取动画层中的指定属性（兼容直接子节点与 Properties70/60）。
                  * @param name 属性名称。
                  * @returns 属性值；不存在时返回 undefined。
                 */
                 (name: string): any => {
                     const direct = layer.children.find(n => n.name === name);
                     if (direct && direct.properties.length > 0) return direct.properties[direct.properties.length - 1];
                     if (propsNodeLayer) {
                         const p = propsNodeLayer.children.find(c => (c.name === "P" || c.name === "Property") && String(c.properties[0]) === name);
                         if (p) {
                             const valIdx = p.name === "P" ? 4 : 3;
                             if (p.properties.length > valIdx) return p.properties[valIdx];
                         }
                     }
                     return undefined;
                 };
                 weightRaw = readLayerChild("Weight");
                 blendRaw = readLayerChild("BlendMode");
                 const weight = weightRaw === undefined ? 1 : Math.max(0, Math.min(1, Number(weightRaw) / 100));
                 let blendMode: "Override" | "Additive" = "Override";
                 if (typeof blendRaw === "string") {
                     blendMode = blendRaw.toLowerCase().includes("add") ? "Additive" : "Override";
                 } else if (typeof blendRaw === "number" || typeof blendRaw === "bigint") {
                     blendMode = Number(blendRaw) === 0 ? "Additive" : "Override";
                 }
                 layerMeta.push({ weight, blendMode });
             }

             const stackCurveNodeIds = new Set(layerCurveNodes.map(n => String(n.properties[0])));

             const curveNodeHasKeyframes =
             /**
              * 判断曲线节点是否至少拥有一条包含关键帧的动画曲线。
              * @param curveNode 曲线节点，可为 undefined。
              * @returns 存在有效关键帧时返回 true。
             */
             (curveNode: FBXNode | undefined): boolean => {
                 if (!curveNode) return false;
                 const curveNodeId = String(curveNode.properties[0]);
                 const curveIds = curveIdsByNodeId.get(curveNodeId);
                 if (!curveIds) return false;
                 for (const curveId of curveIds) {
                     const curve = nodeMap.get(curveId);
                     const keyTime = curve?.children.find(n => n.name === "KeyTime");
                     const keyValue = curve?.children.find(n => n.name === "KeyValueFloat");
                     const times = keyTime?.properties[keyTime.properties.length - 1];
                     const values = keyValue?.properties[keyValue.properties.length - 1];
                     if ((Array.isArray(times) || ArrayBuffer.isView(times)) && times.length > 0 &&
                         (Array.isArray(values) || ArrayBuffer.isView(values)) && values.length > 0) {
                         return true;
                     }
                 }
                 return false;
             };
             
             for (const curveNode of layerCurveNodes) {
                 const target = curveNodeToTarget.get(String(curveNode.properties[0]));
                 if (!target) continue;
                 const boneIdx = boneIdToIndex.get(String(target.nodeId));
                 if (boneIdx === undefined) continue;
                 if (!curveNodeHasKeyframes(curveNode)) continue;
                 const curves = boneCurves.get(boneIdx) ?? {};
                 if (target.property === "Lcl Translation") curves.translation = curveNode;
                 else if (target.property === "Lcl Rotation") curves.rotation = curveNode;
                 else if (target.property === "Lcl Scaling") curves.scaling = curveNode;
                 if (curves.translation || curves.rotation || curves.scaling) boneCurves.set(boneIdx, curves);
             }
             const morphCurves = new Map<string, FBXNode>();
             for (const curveNode of layerCurveNodes) {
                 const target = curveNodeToMorphChannel.get(String(curveNode.properties[0]));
                 if (!target) continue;
                 if (!curveNodeHasKeyframes(curveNode)) continue;
                 morphCurves.set(target.channelId, curveNode);
             }
             const nodeCurves = new Map<string, {
                 /** 平移曲线节点。 */
                 translation?: FBXNode;
                 /** 旋转曲线节点。 */
                 rotation?: FBXNode;
                 /** 缩放曲线节点。 */
                 scaling?: FBXNode }>();
             for (const curveNode of layerCurveNodes) {
                 const target = curveNodeToTarget.get(String(curveNode.properties[0]));
                 if (!target) continue;
                 if (boneIdToIndex.has(String(target.nodeId))) continue;
                 if (!modelNodeIndexById.has(String(target.nodeId))) continue;
                 if (!curveNodeHasKeyframes(curveNode)) continue;
                 const curves = nodeCurves.get(target.nodeId) ?? {};
                 if (target.property === "Lcl Translation") curves.translation = curveNode;
                 else if (target.property === "Lcl Rotation") curves.rotation = curveNode;
                 else if (target.property === "Lcl Scaling") curves.scaling = curveNode;
                 if (curves.translation || curves.rotation || curves.scaling) nodeCurves.set(target.nodeId, curves);
             }
             const propertyCurves = new Map<string, {
                 /** 目标对象节点 ID。 */
                 targetId: string;
                 /** 目标属性名。 */
                 property: string;
                 /** 对应的动画曲线节点。 */
                 curveNode: FBXNode }>();
             for (const curveNode of layerCurveNodes) {
                 const target = curveNodeToPropertyTarget.get(String(curveNode.properties[0]));
                 if (!target) continue;
                 if (!curveNodeHasKeyframes(curveNode)) continue;
                 const key = `${target.nodeId}|${target.property}`;
                 propertyCurves.set(key, { targetId: target.nodeId, property: target.property, curveNode });
             }
             
             const layerSamples: Array<{
                 /** 动画层的混合权重（0..1）。 */
                 weight: number;
                     /** 动画层混合模式。 */
                     blendMode: "Override" | "Additive";
                 /** 该层按骨骼索引组织的变换曲线。 */
                 bones: Map<number, {
                     /** 平移曲线节点。 */
                     translation?: FBXNode;
                     /** 旋转曲线节点。 */
                     rotation?: FBXNode;
                     /** 缩放曲线节点。 */
                     scaling?: FBXNode }>;
                 /** 该层按变形通道 ID 组织的曲线节点。 */
                 morph: Map<string, FBXNode>;
                 /** 该层按场景节点 ID 组织的变换曲线。 */
                 nodes: Map<string, {
                     /** 平移曲线节点。 */
                     translation?: FBXNode;
                     /** 旋转曲线节点。 */
                     rotation?: FBXNode;
                     /** 缩放曲线节点。 */
                     scaling?: FBXNode }>;
             }> = [];
             for (let li = 0; li < layerNodesList.length; li++) {
                 const meta = layerMeta[li] ?? { weight: 1, blendMode: "Override" as const };
                 const sample = {
                     weight: meta.weight,
                     blendMode: meta.blendMode,
                     bones: new Map<number, {
                         /** 平移曲线节点。 */
                         translation?: FBXNode;
                         /** 旋转曲线节点。 */
                         rotation?: FBXNode;
                         /** 缩放曲线节点。 */
                         scaling?: FBXNode }>(),
                     morph: new Map<string, FBXNode>(),
                     nodes: new Map<string, {
                         /** 平移曲线节点。 */
                         translation?: FBXNode;
                         /** 旋转曲线节点。 */
                         rotation?: FBXNode;
                         /** 缩放曲线节点。 */
                         scaling?: FBXNode }>()
                 };
                 for (const curveNode of layerNodesList[li]) {
                     if (!curveNodeHasKeyframes(curveNode)) continue;
                     const target = curveNodeToTarget.get(String(curveNode.properties[0]));
                     if (target) {
                         const nodeId = String(target.nodeId);
                         const boneIdx = boneIdToIndex.get(nodeId);
                         if (boneIdx !== undefined) {
                             const curves = sample.bones.get(boneIdx) ?? {};
                             if (target.property === "Lcl Translation") curves.translation = curveNode;
                             else if (target.property === "Lcl Rotation") curves.rotation = curveNode;
                             else if (target.property === "Lcl Scaling") curves.scaling = curveNode;
                             if (curves.translation || curves.rotation || curves.scaling) sample.bones.set(boneIdx, curves);
                         } else if (modelNodeIndexById.has(nodeId)) {
                             const curves = sample.nodes.get(nodeId) ?? {};
                             if (target.property === "Lcl Translation") curves.translation = curveNode;
                             else if (target.property === "Lcl Rotation") curves.rotation = curveNode;
                             else if (target.property === "Lcl Scaling") curves.scaling = curveNode;
                             if (curves.translation || curves.rotation || curves.scaling) sample.nodes.set(nodeId, curves);
                         }
                     }
                     const morphTarget = curveNodeToMorphChannel.get(String(curveNode.properties[0]));
                     if (morphTarget) sample.morph.set(morphTarget.channelId, curveNode);
                 }
                 layerSamples.push(sample);
             }
             const activeLayerCount = layerSamples.filter(l => l.bones.size > 0 || l.morph.size > 0 || l.nodes.size > 0).length;
             const useLayeredAnimation = activeLayerCount > 1 || layerSamples.some(l => (l.bones.size > 0 || l.morph.size > 0 || l.nodes.size > 0) && (l.weight < 0.999 || l.blendMode === "Additive"));

             // 收集默认值
             const boneDefaults = new Map<number, FBXTransformProperties>();
             for(const [boneId, boneIdx] of boneIdToIndex) {
                  // boneId 可能是 "Model::Name"、"Name" 或数字 ID
                  // 查找实际节点
                  let node = nodeMap.get(boneId);
                  if(!node && typeof boneId === 'string' && boneId.includes("::")) {
                  // 回退路径
                  }
                  // 为避免复杂查找可能失败，尽量直接使用已有辅助函数。
                  // boneIdToIndex 的键其实是（通常已清理的）节点名称吗？
                  // 不是，在 `convertFBXToModel` 中 boneIdToIndex 的键是 `getJointNode` 的返回值。
                  
                  // 直接遍历 `nodeMap` 查找匹配的 ID？
                  // `boneIdToIndex` 的键就是 ID 或名称。
                  
                  if (nodeMap.has(boneId)) {
                        node = nodeMap.get(boneId);
                  }
                  
                  if (node) {
                      const tf = this.#getNodeTransformProperties(node);
                      boneDefaults.set(boneIdx, tf);
                  }
             }
             const nodeDefaults = new Map<string, FBXTransformProperties>();
             for (const nodeId of nodeCurves.keys()) {
                 nodeDefaults.set(nodeId, this.#getNodeTransformProperties(nodeMap.get(nodeId)));
             }

             if (boneCurves.size > 0 || morphCurves.size > 0 || nodeCurves.size > 0 || propertyCurves.size > 0) {
                 const KTIME = 46186158000;
                 let localStart = 0;
                 let localStop = 0;

                 // 尝试从 Properties70 读取 LocalStart / LocalStop
                 // 多数现代 FBX 将这些属性放在 Properties70 中
                 const propertiesNode = stack.children.find(n => n.name === "Properties70" || n.name === "Properties60");
                 if (propertiesNode) {
                    const startProp = propertiesNode.children.find(p => p.properties[0] === "LocalStart");
                    const stopProp = propertiesNode.children.find(p => p.properties[0] === "LocalStop");
                    if (startProp && startProp.properties.length > 4) localStart = Number(startProp.properties[4]);
                    if (stopProp && stopProp.properties.length > 4) localStop = Number(stopProp.properties[4]);
                 } else {
                     // 旧版回退路径
                    const startNode = stack.children.find(n => n.name === "LocalStart");
                    const stopNode = stack.children.find(n => n.name === "LocalStop");
                    if (startNode) localStart = Number(startNode.properties[0]);
                    if (stopNode) localStop = Number(stopNode.properties[0]);
                 }
                 
                 // 从实际的 AnimationCurve KeyTime 计算最大时间
                 // 遍历所有关联的 AnimationCurve 节点
                 let maxKeyTimeFromCurves = 0;
                 let minKeyTimeFromCurves = Infinity;
                 for (const [curveId, info] of animCurveToNode) {
                     if (!stackCurveNodeIds.has(String(info.nodeId))) continue;
                     const curveNode = nodeMap.get(curveId);
                     if (curveNode && curveNode.name === "AnimationCurve") {
                         const keyTimeNode = curveNode.children.find(n => n.name === "KeyTime");
                         if (keyTimeNode && keyTimeNode.properties.length > 0) {
                             let keyTimes: ArrayLike<number | bigint> | null = null;
                             const lastProp = keyTimeNode.properties[keyTimeNode.properties.length - 1];
                             if (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp)) {
                                 keyTimes = lastProp as ArrayLike<number | bigint>;
                             }
                             if (keyTimes && keyTimes.length > 0) {
                                 const firstTime = Number(keyTimes[0]);
                                 const lastTime = Number(keyTimes[keyTimes.length - 1]);
                                 if (firstTime < minKeyTimeFromCurves) {
                                     minKeyTimeFromCurves = firstTime;
                                 }
                                 if (lastTime > maxKeyTimeFromCurves) {
                                     maxKeyTimeFromCurves = lastTime;
                                 }
                             }
                         }
                     }
                 }
                 
                 // 优先使用从实际关键帧计算的时间范围（如果有效）
                 // 这比依赖 LocalStart/LocalStop 属性更可靠，因为有些 FBX 文件的这些属性值可能不准确
                 if (maxKeyTimeFromCurves > 0) {
                     if (minKeyTimeFromCurves !== Infinity && minKeyTimeFromCurves >= 0) {
                         localStart = minKeyTimeFromCurves;
                     }
                     localStop = maxKeyTimeFromCurves;
                 }
                 
                 let durationSec = (localStop - localStart) / KTIME;
                 const startSec = localStart / KTIME;

                 if (durationSec <= 0) durationSec = 1.0; 

                 const clip = this.#sampleAnimation(stackName, durationSec, boneCurves, nodeMap, animCurveToNode, boneDefaults, frameRate, startSec, morphCurves, nodeCurves, nodeDefaults, modelNodeIndexById, layerSamples, useLayeredAnimation, propertyCurves);


                 // 为片段中的根骨骼关键帧应用轴修正
                 if (clip && clip.keyframes) {
                     for (const kf of clip.keyframes) {
                         const parentIdx = skeletonHierarchy[kf.boneIndex];
                         // 若为根骨骼（层级中没有父级），则应用轴修正
                         if (parentIdx === -1) {
                             let mat: Matrix | null = null;
                             const t = kf.transform as any;
                             
                             if (t instanceof Matrix) {
                                mat = t;
                             } else if (t.length >= 16) {
                                 mat = new Matrix(
                                     t[0], t[1], t[2], t[3],
                                     t[4], t[5], t[6], t[7],
                                     t[8], t[9], t[10], t[11],
                                     t[12], t[13], t[14], t[15]
                                 );
                             } else if (t.values) {
                                 const m = t.values;
                                 mat = new Matrix(
                                    m[0], m[1], m[2], m[3],
                                    m[4], m[5], m[6], m[7],
                                    m[8], m[9], m[10], m[11],
                                    m[12], m[13], m[14], m[15]
                                 );
                             }

                             if (mat) {
                                 // 应用修正：NewT = T * Correction
                                 // （与根节点 Global = Local * AxisCorrection 一致）
                                 const newMat = Matrix.multiply(mat, axisCorrectionMatrix);
                                 // 写回结果
                                 kf.transform = (newMat as any).values ? (newMat as any).values : newMat;
                             }
                         }
                     }
                 }

                 if (clip && clip.nodeKeyframes) {
                     for (const kf of clip.nodeKeyframes) {
                         const sceneNode = sceneNodes[kf.nodeIndex];
                         const parentIdx = sceneNode?.parent;
                         if (parentIdx === undefined || parentIdx < 0) {
                             const t = kf.transform as any;
                             const mat = new Matrix(
                                 t[0], t[1], t[2], t[3],
                                 t[4], t[5], t[6], t[7],
                                 t[8], t[9], t[10], t[11],
                                 t[12], t[13], t[14], t[15]
                             );
                             const newMat = Matrix.multiply(mat, axisCorrectionMatrix);
                             kf.transform = Float32Array.from(newMat.values);
                         }
                     }
                 }
                 animationClips[stackName] = clip;
             }
        }

        const takesNode = root.children.find(n => n.name === "Takes");
        if (takesNode) {
            const externalAnimationFiles = takesNode.children
                .filter(n => n.name === "Take")
                .flatMap(take => take.children
                    .filter(n => n.name === "FileName" && n.properties.length > 0)
                    .map(n => getFilename(String(n.properties[0]))))
                .filter(file => file.length > 0);
            if (externalAnimationFiles.length > 0) {
                model.externalAnimationFiles = [...new Set(externalAnimationFiles)];
            }
            this.#parseTakes(takesNode, animationClips, boneIdToIndex, nodeMap, axisCorrectionMatrix, skeletonHierarchy, frameRate);
        }

        if (sortedBones.length > 0) {
            (model as any).skinningData = {
                bindPose: bindPose.map(m => (m as any).values ? (m as any).values : m),
                inverseBindPose: inverseBindPose.map(m => (m as any).values ? (m as any).values : m),
                skeletonHierarchy,
                boneNames,
                inheritTypes: sortedBones.map(id => getTransformProperties(id).inheritType),
                animationClips
            };
        }

        // 遍历 Objects 下的 Model 节点并解析 Mesh
        for (const node of objectsNode.children) {
            if (node.name === "Model") {
                let id: string;
                let type: string;
                let name: string;

                const p0 = node.properties[0];
                if (typeof p0 === "number" || typeof p0 === "bigint") {
                    id = String(p0);
                    name = node.properties[1] as string;
                    type = node.properties[2] as string;
                } else {
                    id = String(p0);
                    name = id;
                    type = node.properties[1] as string;
                }

                name = cleanName(name);

                if (type === "Mesh") {


                    const globalMatrix = getGlobalTransform(id);
                    const materialNames = materialMap.get(id) || [];
                    const geometryId = geometryMap.get(id);
                    const geometryNode = geometryId ? nodeMap.get(geometryId) : null;

                    const mesh = this.#parseMesh(node, geometryNode, globalMatrix, materialNames, name);
                    if (mesh) {
                        // 解析 LayerElementTexture -> 将每个面映射为实际纹理文件（优先使用权威映射）
                        // FBX 标准：LayerElementTexture/SpecularTextures/BumpTextures 的 TextureId 数组
                        // 引用的是 Texture 节点在 Objects 中的声明顺序索引
                        try {
                            const meshAny: any = mesh as any;
                            if (meshAny && Array.isArray(meshAny.faces)) {
                                const modelTextureIds = modelTextureConnections.get(id) || [];

                                // 辅助函数：根据纹理索引获取纹理（含可能的内嵌内容）
                                const getLayerTextureMap =
                                /**
                                 * 根据 LayerElementTexture 的索引解析对应的纹理贴图。
                                 * @param texIndex 纹理索引（优先按当前模型连接的纹理顺序，回退到全局声明顺序）。
                                 * @returns 纹理贴图；无法解析时返回 null。
                                */
                                (texIndex: number): TextureMap | null => {
                                    // FBX 6.x 的 TextureId 相对于直接连接到当前 Model 的纹理列表计数。
                                    // 现代 FBX 文件通常使用属性连接，这里在缺少连接时回退到声明顺序。
                                    const texNodeId = modelTextureIds[texIndex] ?? textureNodeIdsInOrder[texIndex];
                                    return texNodeId ? getTextureMap(texNodeId) : null;
                                };

                                for (const f of meshAny.faces) {
                                    const matName = f.material;
                                    if (!matName) continue;
                                    const mat = model.materials[matName];
                                    if (!mat) continue;

                                    // 漫反射纹理 (LayerElementTexture)
                                    const diffuseTexIndex = (f as any).fbxTextureId;
                                    if (typeof diffuseTexIndex === "number") {
                                        const textureMap = getLayerTextureMap(diffuseTexIndex);
                                        if (textureMap) registerMaterialTexture(mat, textureMap);
                                        if (textureMap && !mat.diffuseMap) {
                                            mat.diffuseMap = textureMap;
                                        }
                                    }

                                    // 高光纹理 (LayerElementSpecularTextures)
                                    const specularTexIndex = (f as any).fbxSpecularTextureId;
                                    if (typeof specularTexIndex === "number") {
                                        const textureMap = getLayerTextureMap(specularTexIndex);
                                        if (textureMap) registerMaterialTexture(mat, textureMap);
                                        if (textureMap && !mat.specularMap) {
                                            mat.specularMap = textureMap;
                                        }
                                    }

                                    // 法线/凹凸纹理 (LayerElementBumpTextures)
                                    const bumpTexIndex = (f as any).fbxBumpTextureId;
                                    if (typeof bumpTexIndex === "number") {
                                        const textureMap = getLayerTextureMap(bumpTexIndex);
                                        if (textureMap) registerMaterialTexture(mat, textureMap);
                                        if (textureMap && !mat.normalMap && !mat.bumpMap) {
                                            mat.normalMap = textureMap;
                                        }
                                    }
                                }
                            }
                        } catch (e) {
                            // 忽略映射错误
                        }

                        // 如果该几何体存在蒙皮信息，则附加上去
                        const geomKey = (geometryId !== undefined && geometryId !== null) ? geometryId : id;
                        const morphRaw = geometryMorphTargets.get(geomKey);
                        if (morphRaw && morphRaw.length > 0) {
                            const modelTransform = getTransformProperties(id);
                            const finalMatrix = Matrix.multiply(fbxComposeGeometricTransform(node, modelTransform.rotationOrder), getGlobalTransform(id));
                            const normalMat = Matrix.transpose(Matrix.invert(finalMatrix));
                            const tmpIn = new Vector3(0, 0, 0);
                            const tmpOut = new Vector3(0, 0, 0);
                            mesh.morphTargets = morphRaw.map((target: any) => {
                                const positions = new Float32Array(target.positions.length);
                                for (let i = 0; i < target.positions.length; i += 3) {
                                    tmpIn.x = target.positions[i]; tmpIn.y = target.positions[i + 1]; tmpIn.z = target.positions[i + 2];
                                    Vector3.transformNormal(tmpIn, finalMatrix, tmpOut);
                                    positions[i] = tmpOut.x; positions[i + 1] = tmpOut.y; positions[i + 2] = tmpOut.z;
                                }
                                let normals: Float32Array | undefined;
                                if (target.normals) {
                                    normals = new Float32Array(target.normals.length);
                                    for (let i = 0; i < target.normals.length; i += 3) {
                                        tmpIn.x = target.normals[i]; tmpIn.y = target.normals[i + 1]; tmpIn.z = target.normals[i + 2];
                                        Vector3.transformNormal(tmpIn, normalMat, tmpOut);
                                        normals[i] = tmpOut.x; normals[i + 1] = tmpOut.y; normals[i + 2] = tmpOut.z;
                                    }
                                }
                                return {
                                    name: target.name,
                                    channel: target.channel,
                                    weight: target.weight,
                                    fullWeight: target.fullWeight,
                                    vertexIndices: target.vertexIndices,
                                    positions,
                                    normals
                                };
                            });
                        }

                        if (geometrySkinRaw.has(geomKey)) {
                            // 注意：geometrySkinRaw 可能是以 modelId 为键存储（兼容性回退），因此使用 geomKey 获取
                            const raw = geometrySkinRaw.get(geomKey)!;
                            const vertexCount = mesh.vertices.length / 4;
                            const jointCount = raw.joints.length;

                            // 构建局部蒙皮关节索引 -> 全局骨骼索引的映射
                            const localToGlobal = new Map<number, number>();
                            for (let ji = 0; ji < jointCount; ji++) {
                                const jid = String(raw.joints[ji].id);
                                const globalIndex = boneIdToIndex.get(jid);
                                if (globalIndex !== undefined && globalIndex >= 0 && globalIndex < jointInfos.length) {
                                    localToGlobal.set(ji, globalIndex);
                                }
                            }

                            const jointIndices: number[][] = new Array(vertexCount);
                            const jointWeights: number[][] = new Array(vertexCount);
                            for (let vi = 0; vi < vertexCount; vi++) { jointIndices[vi] = []; jointWeights[vi] = []; }

                            // mesh.skin.joints 是全局骨骼表（长度/顺序与 skinningData、sortedBones 一致），
                            // jointIndices 指向其中的全局骨骼槽位。每个 mesh 获得独立数组和独立 JointInfo 对象，
                            // 但 inverseBindMatrix / transform 的 Matrix 对象为只读共享（与 glTFLoader 一致，
                            // 避免 19 meshes × 92 bones 场景重复分配矩阵）；消费方修改矩阵前应自行 clone。
                            const skinJoints: JointInfo[] = jointInfos.map(joint => ({ ...joint }));

                            for (const [vid, infls] of raw.vertexInfluences.entries()) {
                                if (vid < 0 || vid >= vertexCount) continue;
                                // 按权重降序排序影响列表并保留全部（调用方可裁剪到 4 个）
                                infls.sort((a: {
                                    /** 第一项影响对应的关节局部下标。 */
                                    jointIndex: number,
                                    /** 第一项影响的权重。 */
                                    weight: number }, b: {
                                    /** 第二项影响对应的关节局部下标。 */
                                    jointIndex: number,
                                    /** 第二项影响的权重。 */
                                    weight: number }) => b.weight - a.weight);

                                // 重映射为全局骨骼索引，同时保留 cluster 的局部索引 inf.jointIndex：
                                // LinkMode 属于原始 cluster（raw.joints 按本 mesh 的 cluster 顺序排列），
                                // 不能用全局骨骼索引回查 raw.joints（局部/全局顺序不同时会取错模式）。
                                const pairs: Array<{
                                    /** 重映射后的全局骨骼索引。 */
                                    i: number;
                                    /** 该影响的权重。 */
                                    w: number;
                                    /** 所属 Cluster 的 LinkMode。 */
                                    mode: string }> = [];
                                for (const inf of infls) {
                                    // 重映射到全局骨骼索引
                                    const gIdx = localToGlobal.get(inf.jointIndex);
                                    if (gIdx === undefined || gIdx < 0 || gIdx >= jointInfos.length) continue;
                                    pairs.push({
                                        i: gIdx,
                                        w: inf.weight || 0,
                                        mode: raw.joints[inf.jointIndex]?.linkMode || "Normalize"
                                    });
                                }
                                if (pairs.length === 0) continue;

                                // 组合索引和权重；按 Cluster LinkMode 处理 Additive / TotalOne / Normalize
                                const normalizeSum = pairs.filter(p => p.mode === "Normalize").reduce((s, p) => s + p.w, 0);
                                if (normalizeSum > 0) {
                                    for (const p of pairs) if (p.mode === "Normalize") p.w /= normalizeSum;
                                }
                                const totalOneSum = pairs.filter(p => p.mode === "TotalOne").reduce((s, p) => s + p.w, 0);
                                if (totalOneSum > 1) {
                                    for (const p of pairs) if (p.mode === "TotalOne") p.w /= totalOneSum;
                                }
                                pairs.sort((a, b) => b.w - a.w);
                                const top = pairs.slice(0, 4);
                                let sum = top.reduce((s, p) => s + p.w, 0);
                                if (sum <= 0) {
                                    // 回退策略：将权重 1 分配给第一个影响项
                                    top[0].w = 1; sum = 1;
                                }
                                const allAdditive = top.every(p => p.mode === "Additive");
                                if (!allAdditive) {
                                    // Normalize / TotalOne 或混合模式：限制到 4 影响后保持总权重为 1
                                    for (let k = 0; k < top.length; k++) top[k].w = top[k].w / sum;
                                }

                                jointIndices[vid] = top.map(p => p.i);
                                jointWeights[vid] = top.map(p => p.w);
                            }

                            // 扁平化蒙皮影响，避免为每个顶点保留两个小数组（大模型可达数百万数组）
                            const flatSkin = flattenSkinInfluences(jointIndices, jointWeights);
                            (mesh as any).skin = {
                                joints: skinJoints,
                                jointOffsets: flatSkin.jointOffsets,
                                jointIndices: flatSkin.jointIndices,
                                jointWeights: flatSkin.jointWeights
                            };
                        }

                        const cacheInfos = cacheDeformersByGeometry.get(geometryId || id);
                        if (cacheInfos && cacheInfos.length > 0) mesh.cacheDeformers = cacheInfos;
                        registerMeshNode(node, mesh);
                        model.meshes.push(mesh);
                    }
                } else if (type === "NurbsCurve") {
                    const geometryId = geometryMap.get(id);
                    const geomNode = geometryId ? nodeMap.get(geometryId) : null;
                    if (!geomNode) continue;

                    const getArrayFromChild =
                    /**
                     * 读取节点下指定子节点中的数值数组（NURBS 曲线分支）。
                     * @param n 待读取的节点。
                     * @param childNames 可接受的子节点名称列表。
                     * @returns 数值数组；未找到有效数据时返回 null。
                    */
                    (n: FBXNode | undefined, childNames: string[]): number[] | null => {
                        if (!n) return null;
                        const c = n.children.find(ch => childNames.includes(ch.name));
                        if (!c || c.properties.length === 0) return null;
                        const last = c.properties[c.properties.length - 1] as any;
                        if (Array.isArray(last)) return Array.from(last as number[], Number);
                        if (ArrayBuffer.isView(last)) return Array.from(last as unknown as ArrayLike<number>, Number);
                        if (c.properties.every(p => typeof p === "number" || typeof p === "bigint")) return c.properties.map(x => Number(x));
                        return null;
                    };

                    const pointsArr = getArrayFromChild(geomNode, ["Points"]);
                    if (!pointsArr || pointsArr.length === 0) continue;

                    const rationalNode = geomNode.children.find(n => n.name === "Rational");
                    const isRational = rationalNode && rationalNode.properties.length > 0 && Number(rationalNode.properties[0]) === 1;
                    const orderNode = geomNode.children.find(n => n.name === "Order");
                    const orderVal = orderNode && orderNode.properties.length > 0 ? Number(orderNode.properties[0]) : 3;
                    const degree = Math.max(1, Math.floor(orderVal) - 1);
                    const knot = getArrayFromChild(geomNode, ["KnotVector"]) || [];
                    const formNode = geomNode.children.find(n => n.name === "Form");
                    const form = formNode && formNode.properties.length > 0 ? String(formNode.properties[0]) : "Open";

                    const stride = isRational ? 4 : (pointsArr.length % 4 === 0 ? 4 : 3);
                    const ctrlCount = Math.floor(pointsArr.length / stride);
                    const ctrlPts: {
                        /** 控制点的 X 坐标。 */
                        x: number,
                        /** 控制点的 Y 坐标。 */
                        y: number,
                        /** 控制点的 Z 坐标。 */
                        z: number,
                        /** 控制点的齐次权重。 */
                        w: number }[] = [];
                    for (let i = 0; i < ctrlCount; i++) {
                        const base = i * stride;
                        ctrlPts.push({
                            x: Number(pointsArr[base] ?? 0),
                            y: Number(pointsArr[base + 1] ?? 0),
                            z: Number(pointsArr[base + 2] ?? 0),
                            w: stride === 4 ? Number(pointsArr[base + 3] ?? 1) : 1
                        });
                    }
                    if (ctrlPts.length < degree + 1) continue;

                    const steps = Math.max(8, ctrlPts.length * 12);
                    const sampled = NurbsUtils.sampleCurve(ctrlPts, knot, degree, steps, form);
                    if (sampled.length === 0) continue;

                    const mesh: any = {
                        type: GeometryType.NurbsCurve,
                        name,
                        vertices: [],
                        faces: [],
                        lines: [],
                        curves: [], curves2D: [], surfaces: [], connectivities: [],
                        specialCurves: [], specialPoints: [], parameterVertices: [], points: []
                    };
                    const globalMatrix = getGlobalTransform(id);
                    const lineIndices: number[] = [];
                    for (const sample of sampled) {
                        const cur = sample.pos;
                        const transformed = Vector3.transform(new Vector3(cur.x, cur.y, cur.z), globalMatrix);
                        mesh.vertices.push(new Vector4(transformed.x, transformed.y, transformed.z, 1));
                        lineIndices.push(mesh.vertices.length - 1);
                    }
                    mesh.lines.push(lineIndices);
                    registerMeshNode(node, mesh);
                        model.meshes.push(mesh);
                } else if (type === "NurbsSurface" || type === "TrimNurbsSurface") {
                    const geometryId = geometryMap.get(id);
                    const geomNode = geometryId ? nodeMap.get(geometryId) : null;
                    if (!geomNode) continue;

                    const getArrayFromChild =
                    /**
                     * 读取节点下指定子节点中的数值数组（NURBS 曲面分支）。
                     * @param n 待读取的节点。
                     * @param childNames 可接受的子节点名称列表。
                     * @returns 数值数组；未找到有效数据时返回 null。
                    */
                    (n: FBXNode | undefined, childNames: string[]): number[] | null => {
                        if (!n) return null;
                        const c = n.children.find(ch => childNames.includes(ch.name));
                        if (!c || c.properties.length === 0) return null;
                        const last = c.properties[c.properties.length - 1] as any;
                        if (Array.isArray(last)) return Array.from(last as number[], Number);
                        if (ArrayBuffer.isView(last)) return Array.from(last as unknown as ArrayLike<number>, Number);
                        if (c.properties.every(p => typeof p === "number" || typeof p === "bigint")) return c.properties.map(x => Number(x));
                        return null;
                    };
                    const getPropertyValue =
                    /**
                     * 读取节点中指定名称的属性值（兼容直接子节点与 Properties70/60）。
                     * @param n 待读取的节点。
                     * @param propName 属性名称。
                     * @returns 属性值；不存在时返回 null。
                    */
                    (n: FBXNode | undefined, propName: string): any => {
                        if (!n) return null;
                        const c = n.children.find(ch => ch.name === propName);
                        if (c && c.properties.length > 0) return c.properties[0];
                        const props = n.children.find(ch => ch.name === "Properties70" || ch.name === "Properties60");
                        if (props) {
                            const p = props.children.find(ch => (ch.name === "P" || ch.name === "Property") && String(ch.properties[0]) === propName);
                            if (p) {
                                const valIdx = p.name === "P" ? 4 : 3;
                                if (p.properties.length > valIdx) return p.properties[valIdx];
                            }
                        }
                        return null;
                    };

                    const pointsArr = getArrayFromChild(geomNode, ["Points"]);
                    if (!pointsArr || pointsArr.length === 0) continue;
                    const rationalNode = geomNode.children.find(n => n.name === "Rational");
                    const isRational = rationalNode && rationalNode.properties.length > 0 && Number(rationalNode.properties[0]) === 1;

                    const orderU = Number(getPropertyValue(geomNode, "NurbsUOrder") || getPropertyValue(geomNode, "UOrder") || getPropertyValue(geomNode, "NurbsSurfaceOrder") || 4);
                    const orderV = Number(getPropertyValue(geomNode, "NurbsVOrder") || getPropertyValue(geomNode, "VOrder") || getPropertyValue(geomNode, "NurbsSurfaceOrder") || 4);
                    const degreeU = Math.max(1, Math.floor(orderU) - 1);
                    const degreeV = Math.max(1, Math.floor(orderV) - 1);

                    const knotU = getArrayFromChild(geomNode, ["KnotVectorU"]) || [];
                    const knotV = getArrayFromChild(geomNode, ["KnotVectorV"]) || [];
                    const formU = String(getPropertyValue(geomNode, "FormU") || getPropertyValue(geomNode, "Form") || "Open");
                    const formV = String(getPropertyValue(geomNode, "FormV") || "Open");

                    const stride = isRational ? 4 : (pointsArr.length % 4 === 0 ? 4 : 3);
                    const ctrlCount = Math.floor(pointsArr.length / stride);
                    let dimU = Number(getPropertyValue(geomNode, "NurbsUDimension") || getPropertyValue(geomNode, "UDimension") || getPropertyValue(geomNode, "Dimension") || 0);
                    let dimV = Number(getPropertyValue(geomNode, "NurbsVDimension") || getPropertyValue(geomNode, "VDimension") || 0);
                    if (dimU <= 0 || dimV <= 0) {
                        if (knotU.length > 0) dimU = knotU.length - orderU;
                        if (knotV.length > 0) dimV = knotV.length - orderV;
                        if (dimU <= 0 || dimV <= 0) {
                            dimU = Math.max(1, Math.floor(Math.sqrt(ctrlCount)));
                            dimV = Math.max(1, Math.floor(ctrlCount / dimU));
                        }
                    }
                    if (dimU * dimV !== ctrlCount) {
                        console.warn(`NurbsSurface ${name}：控制点维度不匹配，按 ${dimU}×${dimV} 预期 ${dimU * dimV} 个控制点，实际为 ${ctrlCount} 个。`);
                        continue;
                    }

                    // 读取为 [u][v]，随后转置为 NurbsUtils 约定的 [v][u]。
                    const ctrlUV: {
                        /** 控制点的 X 坐标。 */
                        x: number,
                        /** 控制点的 Y 坐标。 */
                        y: number,
                        /** 控制点的 Z 坐标。 */
                        z: number,
                        /** 控制点的齐次权重。 */
                        w: number }[][] = [];
                    for (let u = 0; u < dimU; u++) {
                        const col: {
                            /** 控制点的 X 坐标。 */
                            x: number,
                            /** 控制点的 Y 坐标。 */
                            y: number,
                            /** 控制点的 Z 坐标。 */
                            z: number,
                            /** 控制点的齐次权重。 */
                            w: number }[] = [];
                        for (let v = 0; v < dimV; v++) {
                            const idx = u * dimV + v;
                            const base = idx * stride;
                            col.push({
                                x: Number(pointsArr[base] ?? 0),
                                y: Number(pointsArr[base + 1] ?? 0),
                                z: Number(pointsArr[base + 2] ?? 0),
                                w: stride === 4 ? Number(pointsArr[base + 3] ?? 1) : 1
                            });
                        }
                        ctrlUV.push(col);
                    }
                    const ctrlVU: {
                        /** 控制点的 X 坐标。 */
                        x: number,
                        /** 控制点的 Y 坐标。 */
                        y: number,
                        /** 控制点的 Z 坐标。 */
                        z: number,
                        /** 控制点的齐次权重。 */
                        w: number }[][] = [];
                    for (let v = 0; v < dimV; v++) {
                        const row: {
                            /** 控制点的 X 坐标。 */
                            x: number,
                            /** 控制点的 Y 坐标。 */
                            y: number,
                            /** 控制点的 Z 坐标。 */
                            z: number,
                            /** 控制点的齐次权重。 */
                            w: number }[] = [];
                        for (let u = 0; u < dimU; u++) row.push(ctrlUV[u][v]);
                        ctrlVU.push(row);
                    }

                    const stepsU = Math.max(8, dimU * 8);
                    const stepsV = Math.max(8, dimV * 8);
                    const grid = NurbsUtils.sampleSurface(ctrlVU, knotU, knotV, degreeU, degreeV, stepsU, stepsV, formU, formV);
                    if (grid.length === 0) continue;
                    const trimRegions = new Map<string, Array<Array<{
                        /** 边界点的 X 坐标。 */
                        x: number;
                        /** 边界点的 Y 坐标。 */
                        y: number }>>>();
                    const boundaryIds: string[] = geometryId ? [...(geometryBoundaries.get(geometryId) || [])] : [];
                    // 也允许 Boundary 直接作为 Geometry 子节点
                    if (geomNode) {
                        for (const child of geomNode.children) {
                            if (child.name === "Boundary" || child.properties[2] === "Boundary") boundaryIds.push("__inline_" + boundaryIds.length);
                        }
                    }
                    const parseBoundaryNode =
                    /**
                     * 解析裁剪边界节点，读取并采样其二维控制点。
                     * @param bn 边界节点，可为 undefined。
                     * @returns 二维边界折线点集；数据不足时返回 null。
                    */
                    (bn: FBXNode | undefined): Array<{
                        /** 边界点的 X 坐标。 */
                        x: number;
                        /** 边界点的 Y 坐标。 */
                        y: number }> | null => {
                        if (!bn) return null;
                        const pts = getArrayFromChild(bn, ["Points", "ControlPoints"]);
                        if (!pts || pts.length < 4) return null;
                        const dimChild = bn.children.find(c => c.name === "Dimension");
                        const explicitDim = dimChild && dimChild.properties.length > 0 ? Number(dimChild.properties[0]) : 0;
                        let stride = explicitDim >= 2 && explicitDim <= 4 ? explicitDim : 0;
                        if (!stride) {
                            if (pts.length % 4 === 0 && bn.children.some(c => c.name === "Rational")) stride = 4;
                            else if (pts.length % 3 === 0 && pts.length % 2 !== 0) stride = 3;
                            else if (pts.length % 2 === 0) stride = 2;
                            else if (pts.length % 3 === 0) stride = 3;
                            else stride = 4;
                        }
                        const ctrl: any[] = [];
                        for (let i = 0; i + stride <= pts.length; i += stride) {
                            ctrl.push({ x: pts[i], y: pts[i + 1], z: stride >= 3 ? pts[i + 2] : 0, w: stride === 4 ? pts[i + 3] : 1 });
                        }
                        const orderNode = bn.children.find(c => c.name === "Order" || c.name === "NurbsOrder");
                        const knotArr = getArrayFromChild(bn, ["KnotVector", "KnotVectorU"]);
                        const sampled = knotArr && knotArr.length > 0 && orderNode && ctrl.length > 2
                            ? NurbsUtils.sampleCurve(ctrl, knotArr, Math.max(1, Number(orderNode.properties[0]) - 1), 32, "Open")
                            : null;
                        if (sampled) return sampled.map(s => ({ x: s.pos.x, y: s.pos.y }));
                        return ctrl.map(p => ({ x: p.x, y: p.y }));
                    };
                    for (let bi = 0; bi < boundaryIds.length; bi++) {
                        const bid = boundaryIds[bi];
                        let bNode: FBXNode | undefined;
                        if (bid.startsWith("__inline_")) {
                            bNode = geomNode.children.filter(c => c.name === "Boundary" || c.properties[2] === "Boundary")[Number(bid.slice(9))];
                        } else {
                            bNode = nodeMap.get(bid);
                        }
                        const poly = parseBoundaryNode(bNode);
                        if (poly && poly.length >= 3) {
                            let region = "0";
                            let regionVal: any = undefined;
                            if (bNode) {
                                const regionNode = bNode.children.find(c => c.name === "Region" || c.name === "TrimRegion" || c.name === "TrimRegionIndex");
                                if (regionNode && regionNode.properties.length > 0) regionVal = regionNode.properties[0];
                                if (regionVal === undefined) {
                                    const props = bNode.children.find(c => c.name === "Properties70" || c.name === "Properties60");
                                    const p = props?.children.find(c => (c.name === "P" || c.name === "Property") && ["Region", "TrimRegion", "TrimRegionIndex"].includes(String(c.properties[0])));
                                    if (p) { const vi = p.name === "P" ? 4 : 3; if (p.properties.length > vi) regionVal = p.properties[vi]; }
                                }
                            }
                            if (regionVal !== undefined && regionVal !== null) region = String(regionVal);
                            if (!trimRegions.has(region)) trimRegions.set(region, []);
                            trimRegions.get(region)!.push(poly);
                        }
                    }
                    const pointInPoly =
                    /**
                     * 使用射线法判断二维点是否位于多边形内部。
                     * @param x 待测试点的 X 坐标。
                     * @param y 待测试点的 Y 坐标。
                     * @param poly 多边形顶点列表。
                     * @returns 点位于多边形内部时返回 true。
                    */
                    (x: number, y: number, poly: Array<{
                        /** 多边形顶点的 X 坐标。 */
                        x: number;
                        /** 多边形顶点的 Y 坐标。 */
                        y: number }>): boolean => {
                        let inside = false;
                        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
                            const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
                            if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
                        }
                        return inside;
                    };
                    const uStartParam = knotU.length > degreeU ? knotU[degreeU] : 0;
                    const uEndParam = knotU.length > degreeU ? knotU[knotU.length - degreeU - 1] : 1;
                    const vStartParam = knotV.length > degreeV ? knotV[degreeV] : 0;
                    const vEndParam = knotV.length > degreeV ? knotV[knotV.length - degreeV - 1] : 1;

                    const mesh: any = {
                        type: GeometryType.NurbsSurface,
                        name,
                        vertices: [],
                        textureCoordinates: [],
                        normals: [],
                        faces: [],
                        tangents: [],
                        lines: [], curves: [], curves2D: [], surfaces: [], connectivities: [],
                        specialCurves: [], specialPoints: [], parameterVertices: [], points: []
                    };
                    const globalMatrix = getGlobalTransform(id);
                    const vertexGrid: number[][] = [];
                    for (let ui = 0; ui < grid.length; ui++) {
                        vertexGrid[ui] = [];
                        const row = grid[ui];
                        for (let vi = 0; vi < row.length; vi++) {
                            const p0 = row[vi].pos;
                            const transformed = Vector3.transform(new Vector3(p0.x, p0.y, p0.z), globalMatrix);
                            mesh.vertices.push(new Vector4(transformed.x, transformed.y, transformed.z, 1));
                            mesh.textureCoordinates.push(new Vector3(row[vi].u, row[vi].v, 0));
                            vertexGrid[ui][vi] = mesh.vertices.length - 1;
                        }
                    }

                    // 预计算采样网格顶点法线（与顶点索引对齐，供裁剪插值使用）
                    for (let ui = 0; ui < grid.length; ui++) {
                        for (let vi = 0; vi < grid[ui].length; vi++) {
                            const u0 = grid[Math.max(0, ui - 1)][vi].pos;
                            const u1 = grid[Math.min(grid.length - 1, ui + 1)][vi].pos;
                            const v0 = grid[ui][Math.max(0, vi - 1)].pos;
                            const v1 = grid[ui][Math.min(grid[ui].length - 1, vi + 1)].pos;
                            const du = new Vector3(u1.x - u0.x, u1.y - u0.y, u1.z - u0.z);
                            const dv = new Vector3(v1.x - v0.x, v1.y - v0.y, v1.z - v0.z);
                            const normal = Vector3.cross(du, dv);
                            Vector3.normalizeSafe(normal, undefined, new Vector3(0, 1, 0));
                            mesh.normals.push(normal);
                        }
                    }
                    const materialName = materialMap.get(id)?.[0];
                    const outerPolys: Array<Array<{
                        /** 归一化后的 X 坐标。 */
                        x: number;
                        /** 归一化后的 Y 坐标。 */
                        y: number }>> = [];
                    const holePolys: Array<Array<{
                        /** 归一化后的 X 坐标。 */
                        x: number;
                        /** 归一化后的 Y 坐标。 */
                        y: number }>> = [];
                    for (const polys of trimRegions.values()) {
                        if (polys.length > 0) outerPolys.push(polys[0]);
                        for (let pi = 1; pi < polys.length; pi++) holePolys.push(polys[pi]);
                    }
                    const toNormalized =
                    /**
                     * 将 UV 参数空间中的多边形归一化到 0..1 区间。
                     * @param poly 多边形顶点列表。
                     * @returns 归一化后的多边形顶点列表。
                    */
                    (poly: Array<{
                        /** 归一化后的 X 坐标。 */
                        x: number;
                        /** 归一化后的 Y 坐标。 */
                        y: number }>) => poly.map(p => ({
                        x: (p.x - uStartParam) / (Math.abs(uEndParam - uStartParam) > 1e-12 ? (uEndParam - uStartParam) : 1),
                        y: (p.y - vStartParam) / (Math.abs(vEndParam - vStartParam) > 1e-12 ? (vEndParam - vStartParam) : 1)
                    }));
                    const trimTris = outerPolys.flatMap(poly => CurveUtils.triangulate2D(toNormalized(poly)));
                    const holeTris = holePolys.flatMap(poly => CurveUtils.triangulate2D(toNormalized(poly)));
                    const faceGrid: any[][] = grid.map((row, ui) => row.map((cell, vi) => {
                        const idx = vertexGrid[ui][vi];
                        return { v: idx, t: idx, n: idx, pu: cell.u, pv: cell.v };
                    }));
                    for (let ui = 0; ui < grid.length - 1; ui++) {
                        for (let vi = 0; vi < grid[ui].length - 1; vi++) {
                            const c00 = faceGrid[ui][vi], c10 = faceGrid[ui + 1][vi], c01 = faceGrid[ui][vi + 1], c11 = faceGrid[ui + 1][vi + 1];
                            CurveUtils.appendClippedSurfaceTriangle(mesh, [c00, c10, c11], trimTris, holeTris);
                            CurveUtils.appendClippedSurfaceTriangle(mesh, [c00, c11, c01], trimTris, holeTris);
                        }
                    }
                    registerMeshNode(node, mesh);
                        model.meshes.push(mesh);
                }
            }
        }

        // 解析 Camera / Light / Constraint 组件（兼容标准 Model + NodeAttribute 与旧式直接节点）
        const getNodeProps70 =
        /**
         * 获取节点的 Properties70 或 Properties60 子节点。
         * @param node 待查找的节点。
         * @returns 属性容器节点；不存在时返回 undefined。
        */
        (node: FBXNode) => node.children.find(n => n.name === "Properties70" || n.name === "Properties60");
        const readNamedProperty =
        /**
         * 读取节点的命名属性值（兼容 Properties70/60 与直接子节点）。
         * @param node 待读取的节点。
         * @param propName 属性名称。
         * @returns 属性值；不存在时返回 undefined。
        */
        (node: FBXNode, propName: string): any => {
            const props = getNodeProps70(node);
            if (props) {
                const p = props.children.find(c => (c.name === "P" || c.name === "Property") && String(c.properties[0]) === propName);
                if (p) {
                    const valIdx = p.name === "P" ? 4 : 3;
                    if (p.properties.length > valIdx) return p.properties[valIdx];
                }
            }
            const direct = node.children.find(c => c.name === propName);
            if (direct && direct.properties.length > 0) return direct.properties[0];
            return undefined;
        };
        const componentName =
        /**
         * 读取节点中表示组件名称的字符串（兼容 FBX 6.x/7.x 的属性布局）。
         * @param node FBX 节点。
         * @returns 组件名称。
        */
        (node: FBXNode): string => {
            const p0 = node.properties[0];
            if (typeof p0 === "number" || typeof p0 === "bigint") return String(node.properties[1] ?? p0);
            return String(p0 ?? "");
        };
        const nodeTypeOf =
        /**
         * 读取节点的实际类型字符串（兼容 FBX 6.x/7.x 的属性布局）。
         * @param node FBX 节点。
         * @returns 类型名称；无法读取时返回空字符串。
        */
        (node: FBXNode): string => {
            const p0 = node.properties[0];
            const raw = typeof p0 === "number" || typeof p0 === "bigint" ? node.properties[2] : node.properties[1];
            return raw === undefined || raw === null ? "" : String(raw);
        };
        const readColorProperty =
        /**
         * 读取节点的 RGB 颜色属性。
         * @param node 待读取的节点。
         * @returns 长度为 3 的颜色数组；不存在时返回 undefined。
        */
        (node: FBXNode): number[] | undefined => {
            let colorArr = readFbxNumberArray(node, ["Color"]);
            if (!colorArr) {
                const props = getNodeProps70(node);
                const colorProp = props?.children.find(c => (c.name === "P" || c.name === "Property") && String(c.properties[0]) === "Color");
                if (colorProp) {
                    const valIdx = colorProp.name === "P" ? 4 : 3;
                    if (colorProp.properties.length >= valIdx + 3) {
                        colorArr = [Number(colorProp.properties[valIdx]), Number(colorProp.properties[valIdx + 1]), Number(colorProp.properties[valIdx + 2])];
                    }
                }
            }
            return colorArr;
        };
        const cameraTypeMap: Record<number, string> = { 0: "Perspective", 1: "Orthographic" };
        const lightTypeMap: Record<number, string> = { 0: "Point", 1: "Directional", 2: "Spot", 3: "Area", 4: "Volume" };
        const buildCamera =
        /**
         * 根据节点属性构建相机描述对象。
         * @param node 相机属性来源节点。
         * @param id 相机 ID。
         * @param name 相机显示名称。
         * @param worldTransform 可选的相机世界变换矩阵。
         * @returns 相机描述对象（仅保留有限数值属性）。
        */
        (node: FBXNode, id: string, name: string, worldTransform?: Matrix): any => {
            const rawType = nodeTypeOf(node);
            const typeVal = readNamedProperty(node, "CameraProjectionType") ?? readNamedProperty(node, "ProjectionType");
            const camera: any = {
                name,
                id,
                type: typeVal !== undefined ? (cameraTypeMap[Number(typeVal)] ?? String(typeVal)) : (rawType.toLowerCase() === "camera" ? undefined : rawType),
                focalLength: Number(readNamedProperty(node, "FocalLength") ?? NaN),
                fieldOfView: Number(readNamedProperty(node, "FieldOfView") ?? NaN),
                fieldOfViewX: Number(readNamedProperty(node, "FieldOfViewX") ?? NaN),
                fieldOfViewY: Number(readNamedProperty(node, "FieldOfViewY") ?? NaN),
                filmWidth: Number(readNamedProperty(node, "FilmWidth") ?? NaN),
                filmHeight: Number(readNamedProperty(node, "FilmHeight") ?? NaN),
                nearPlane: Number(readNamedProperty(node, "NearPlane") ?? NaN),
                farPlane: Number(readNamedProperty(node, "FarPlane") ?? NaN),
                aspectRatio: Number(readNamedProperty(node, "AspectRatio") ?? readNamedProperty(node, "FilmAspectRatio") ?? NaN)
            };
            for (const key of ["focalLength", "fieldOfView", "fieldOfViewX", "fieldOfViewY", "filmWidth", "filmHeight", "nearPlane", "farPlane", "aspectRatio"]) {
                if (!Number.isFinite(camera[key])) delete camera[key];
            }
            if (worldTransform) camera.worldTransform = worldTransform;
            return camera;
        };
        const buildLight =
        /**
         * 根据节点属性构建灯光描述对象。
         * @param node 灯光属性来源节点。
         * @param id 灯光 ID。
         * @param name 灯光显示名称。
         * @param worldTransform 可选的灯光世界变换矩阵。
         * @returns 灯光描述对象（保留有效数值与颜色属性）。
        */
        (node: FBXNode, id: string, name: string, worldTransform?: Matrix): any => {
            const rawType = nodeTypeOf(node);
            const typeVal = readNamedProperty(node, "LightType");
            const colorArr = readColorProperty(node);
            const light: any = {
                name,
                id,
                type: typeVal !== undefined ? (lightTypeMap[Number(typeVal)] ?? String(typeVal)) : (rawType.toLowerCase() === "light" ? undefined : rawType),
                intensity: Number(readNamedProperty(node, "Intensity") ?? NaN),
                coneAngle: Number(readNamedProperty(node, "ConeAngle") ?? NaN),
                innerConeAngle: Number(readNamedProperty(node, "InnerConeAngle") ?? NaN),
                decayType: Number(readNamedProperty(node, "DecayType") ?? NaN),
                castShadows: (() => { const v = readNamedProperty(node, "CastShadows"); return v === undefined ? undefined : (v === true || v === 1 || v === "true"); })()
            };
            if (colorArr && colorArr.length >= 3) light.color = new Vector3(colorArr[0], colorArr[1], colorArr[2]);
            for (const key of ["intensity", "coneAngle", "innerConeAngle", "decayType"]) {
                if (!Number.isFinite(light[key])) delete light[key];
            }
            if (light.castShadows === undefined) delete light.castShadows;
            if (worldTransform) light.worldTransform = worldTransform;
            return light;
        };
        const modelsWithAttribute = new Set(attributeToModel.values());

        for (const node of objectsNode.children) {
            if (node.name === "NodeAttribute") {
                const attrType = nodeTypeOf(node).toLowerCase();
                if (attrType !== "camera" && attrType !== "light") continue;
                const id = String(node.properties[0]);
                const modelId = attributeToModel.get(id);
                const modelNode = modelId ? nodeMap.get(modelId) : undefined;
                const displayName = modelNode ? cleanName(componentName(modelNode)) : cleanName(componentName(node));
                const worldTransform = modelId ? getGlobalTransform(modelId) : undefined;
                if (attrType === "camera") {
                    if (!model.cameras) model.cameras = [];
                    const camIndex = model.cameras.length;
                    model.cameras.push(buildCamera(node, id, displayName, worldTransform));
                    if (modelId) {
                        const nodeIdx = modelNodeIndexById.get(modelId);
                        if (nodeIdx !== undefined) sceneNodes[nodeIdx].cameraIndex = camIndex;
                    }
                } else {
                    if (!model.lights) model.lights = [];
                    const lightIndex = model.lights.length;
                    model.lights.push(buildLight(node, id, displayName, worldTransform));
                    if (modelId) {
                        const nodeIdx = modelNodeIndexById.get(modelId);
                        if (nodeIdx !== undefined) sceneNodes[nodeIdx].lightIndex = lightIndex;
                    }
                }
            }
        }
        for (const node of objectsNode.children) {
            if (node.name === "Camera") {
                const id = String(node.properties[0]);
                const modelId = componentToModel.get(id);
                if (!model.cameras) model.cameras = [];
                const camIndex = model.cameras.length;
                model.cameras.push(buildCamera(node, id, cleanName(componentName(node)), modelId ? getGlobalTransform(modelId) : undefined));
                if (modelId) {
                    const nodeIdx = modelNodeIndexById.get(modelId);
                    if (nodeIdx !== undefined) sceneNodes[nodeIdx].cameraIndex = camIndex;
                }
            } else if (node.name === "Light") {
                const id = String(node.properties[0]);
                const modelId = componentToModel.get(id);
                if (!model.lights) model.lights = [];
                const lightIndex = model.lights.length;
                model.lights.push(buildLight(node, id, cleanName(componentName(node)), modelId ? getGlobalTransform(modelId) : undefined));
                if (modelId) {
                    const nodeIdx = modelNodeIndexById.get(modelId);
                    if (nodeIdx !== undefined) sceneNodes[nodeIdx].lightIndex = lightIndex;
                }
            } else if (node.name === "Model") {
                const id = String(node.properties[0]);
                const modelType = nodeTypeOf(node).toLowerCase();
                if (modelsWithAttribute.has(id)) continue;
                if (modelType === "camera") {
                    if (!model.cameras) model.cameras = [];
                    const camIndex = model.cameras.length;
                    model.cameras.push(buildCamera(node, id, cleanName(componentName(node)), getGlobalTransform(id)));
                    const nodeIdx = modelNodeIndexById.get(id);
                    if (nodeIdx !== undefined) sceneNodes[nodeIdx].cameraIndex = camIndex;
                } else if (modelType === "light") {
                    if (!model.lights) model.lights = [];
                    const lightIndex = model.lights.length;
                    model.lights.push(buildLight(node, id, cleanName(componentName(node)), getGlobalTransform(id)));
                    const nodeIdx = modelNodeIndexById.get(id);
                    if (nodeIdx !== undefined) sceneNodes[nodeIdx].lightIndex = lightIndex;
                }
            } else if (node.name === "Constraint") {
                const id = String(node.properties[0]);
                const props = getNodeProps70(node);
                const properties: { [name: string]: any } = {};
                const propVectors: { [name: string]: number[] } = {};
                if (props) {
                    for (const prop of props.children) {
                        if (prop.name !== "P" && prop.name !== "Property") continue;
                        const key = String(prop.properties[0] ?? "");
                        const valIdx = prop.name === "P" ? 4 : 3;
                        if (!key || prop.properties.length <= valIdx) continue;
                        const val = prop.properties[valIdx];
                        properties[key] = val;
                        if (prop.properties.length >= valIdx + 3) {
                            const v = [Number(prop.properties[valIdx]), Number(prop.properties[valIdx + 1]), Number(prop.properties[valIdx + 2])];
                            if (v.every(Number.isFinite)) propVectors[key] = v;
                        }
                    }
                }
                let ctype = readNamedProperty(node, "Type");
                if (ctype === undefined) ctype = nodeTypeOf(node);
                const numProp =
                /**
                 * 读取约束的数值属性，缺失或非有限时返回默认值。
                 * @param key 属性名称。
                 * @param def 默认值。
                 * @returns 解析出的数值或默认值。
                */
                (key: string, def: number): number => {
                    const n = Number(properties[key]);
                    return Number.isFinite(n) ? n : def;
                };
                const boolProp =
                /**
                 * 读取约束的布尔属性，支持 true/false、1/0 与 "true"/"1" 形式。
                 * @param key 属性名称。
                 * @param def 缺失时的默认值。
                 * @returns 解析出的布尔值或默认值。
                */
                (key: string, def: boolean): boolean => {
                    const v = properties[key];
                    if (v === undefined) return def;
                    return v === true || v === 1 || v === "true" || v === "1";
                };
                const conns = constraintConnections.get(id) || [];
                const constrainedEntry = conns.find(c => /^constrained object/i.test(c.property) || c.property === "First Joint");
                const constrainedId = constrainedEntry?.modelId || constraintToModel.get(id);
                const targets: any[] = [];
                for (const conn of conns) {
                    const isSourceProperty = /^source/i.test(conn.property) || /aim at object|pole vector|effector|end joint|world up object/i.test(conn.property);
                    if (!isSourceProperty) continue;
                    const targetNode = nodeMap.get(conn.modelId);
                    const targetName = targetNode ? cleanName(componentName(targetNode)) : conn.modelId;
                    const weightKey = `${targetName}.Weight`;
                    const weightVal = properties[weightKey] !== undefined ? Number(properties[weightKey]) : numProp("Weight", 100);
                    const target: any = { modelId: conn.modelId, weight: Number.isFinite(weightVal) ? weightVal / 100 : 1 };
                    for (const [propSuffix, field] of [["Offset T", "translationOffset"], ["Offset R", "rotationOffset"], ["Offset S", "scalingOffset"]] as const) {
                        const off = properties[`${targetName}.${propSuffix}`];
                        if (Array.isArray(off)) target[field] = off.slice(0, 3).map(Number);
                    }
                    targets.push(target);
                }
                const typeLower = String(ctype || "").toLowerCase();
                const affectBase: [string, string, string] = typeLower.includes("parent")
                    ? ["AffectTranslation", "AffectRotation", "AffectScaling"]
                    : typeLower.includes("position") ? ["Affect", "AffectRotation", "AffectScaling"]
                    : typeLower.includes("rotation") ? ["AffectTranslation", "Affect", "AffectScaling"]
                    : typeLower.includes("scale") ? ["AffectTranslation", "AffectRotation", "Affect"]
                    : ["Affect", "Affect", "Affect"];
                const getAffect =
                /**
                 * 读取约束在 X/Y/Z 三个轴上的影响开关。
                 * @param base 属性名前缀（如 AffectTranslation）。
                 * @returns 依次对应 X、Y、Z 轴的布尔开关元组。
                */
                (base: string): [boolean, boolean, boolean] => [
                    boolProp(base + "X", true), boolProp(base + "Y", true), boolProp(base + "Z", true)
                ];
                const constraint: any = {
                    id,
                    name: cleanName(componentName(node)),
                    type: ctype !== undefined ? String(ctype) : undefined,
                    modelId: constrainedId,
                    active: boolProp("Active", true),
                    weight: Math.max(0, Math.min(1, numProp("Weight", 100) / 100)),
                    targets,
                    translation: propVectors["Translation"] ? propVectors["Translation"].slice() : undefined,
                    rotation: propVectors["Rotation"] ? propVectors["Rotation"].slice() : undefined,
                    scaling: propVectors["Scaling"] ? propVectors["Scaling"].slice() : undefined,
                    aimVector: propVectors["AimVector"] ? propVectors["AimVector"].slice() : undefined,
                    upVector: propVectors["UpVector"] ? propVectors["UpVector"].slice() : undefined,
                    worldUpType: properties["WorldUpType"] !== undefined ? Number(properties["WorldUpType"]) : undefined,
                    worldUpNodeId: conns.find(c => /world up object/i.test(c.property))?.modelId,
                    affectTranslation: getAffect(affectBase[0]),
                    affectRotation: getAffect(affectBase[1]),
                    affectScaling: getAffect(affectBase[2]),
                    properties: Object.keys(properties).length > 0 ? properties : undefined
                };
                if (!model.constraints) model.constraints = [];
                model.constraints.push(constraint);
            }
        }

        if (Object.keys(animationClips).length > 0) {
            model.animationClips = animationClips;
        }

        return model;
    }

    /**
     * 解析 FBX 材质节点，提取颜色、数值因子与透明度等属性。
     * @param node 材质节点。
     * @returns 解析得到的材质对象。
    */
    #parseMaterial(node: FBXNode): Material | null {
        let rawName: string;
        const p0 = node.properties[0];
        if (typeof p0 === "number" || typeof p0 === "bigint") {
            rawName = node.properties[1] as string;
        } else {
            rawName = String(p0);
        }

        let name = rawName;
        if (typeof rawName === "string" && rawName.includes("::")) {
            const parts = rawName.split("::");
            if (parts[0] === "Material") name = parts[1];
            else if (parts[1] === "Material") name = parts[0];
            else name = parts[parts.length - 1];
        }

        const material: Material = { name };
        const propertiesNode = node.children.find(n => n.name === "Properties70" || n.name === "Properties60");
        if (!propertiesNode) return material;

        const colorKeys = new Set([
            "diffusecolor", "diffuse", "maya|basecolor", "basecolor", "3dsmax|parameters|base_color",
            "ambientcolor", "ambient",
            "specularcolor", "specular", "maya|specularcolor",
            "emissivecolor", "emissive", "maya|emissioncolor",
            "transparentcolor", "transparent",
            "reflectioncolor", "reflection"
        ]);

        for (const prop of propertiesNode.children) {
            const isP = prop.name === "P";
            const isProperty = prop.name === "Property";
            if ((!isP && !isProperty) || prop.properties.length < 4) continue;
            const propName = String(prop.properties[0] ?? "");
            const key = propName.trim().toLowerCase();
            const valIdx = isP ? 4 : 3;

            if (colorKeys.has(key)) {
                if (prop.properties.length < valIdx + 3) continue;
                const r = Number(prop.properties[valIdx]);
                const g = Number(prop.properties[valIdx + 1]);
                const b = Number(prop.properties[valIdx + 2]);
                if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue;
                const color = new Vector3(r, g, b);
                if (key === "diffusecolor" || key === "diffuse" || key === "maya|basecolor" || key === "basecolor" || key === "3dsmax|parameters|base_color") material.diffuse = color;
                else if (key === "ambientcolor" || key === "ambient") material.ambient = color;
                else if (key === "specularcolor" || key === "specular" || key === "maya|specularcolor") material.specular = color;
                else if (key === "emissivecolor" || key === "emissive" || key === "maya|emissioncolor") material.emissive = color;
                else if (key === "transparentcolor" || key === "transparent") material.transparentColor = color;
                else if (key === "reflectioncolor" || key === "reflection") material.reflectionColor = color;
                continue;
            }

            if (prop.properties.length < valIdx + 1) continue;
            const value = Number(prop.properties[valIdx]);
            if (!Number.isFinite(value)) continue;

            switch (key) {
                case "shininessexponent":
                case "shininess":
                    material.specularExponent = value;
                    break;
                case "transparencyfactor":
                    material.transparencyFactor = value;
                    material.opacity = 1.0 - value;
                    break;
                case "opacity":
                case "opacityfactor":
                    material.opacity = value;
                    break;
                case "roughnessfactor":
                case "roughness":
                    material.roughness = value;
                    break;
                case "metallicfactor":
                case "metallic":
                case "metalness":
                    material.metallic = value;
                    break;
                case "sheenfactor":
                case "sheen":
                    material.sheen = value;
                    break;
                case "clearcoatfactor":
                case "clearcoat":
                    material.clearcoat = value;
                    break;
                case "clearcoatroughnessfactor":
                case "clearcoatroughness":
                    material.clearcoatRoughness = value;
                    break;
                case "diffusefactor":
                    material.diffuseFactor = value;
                    break;
                case "ambientfactor":
                    material.ambientFactor = value;
                    break;
                case "specularfactor":
                    material.specularFactor = value;
                    break;
                case "emissivefactor":
                    material.emissiveFactor = value;
                    break;
                case "reflectionfactor":
                    material.reflectionFactor = value;
                    break;
                case "displacementfactor":
                    material.displacementFactor = value;
                    break;
                case "bumpfactor":
                    material.bumpFactor = value;
                    break;
                case "anisotropy":
                case "anisotropyfactor":
                    material.anisotropy = value;
                    break;
                case "anisotropyrotation":
                case "anisotropyrotationfactor":
                    material.anisotropyRotation = value;
                    break;
            }
        }
        return material;
    }

    /**
     * 解析 FBX 网格：顶点、多边形面与属性层，并完成三角化与缺失属性计算。
     * @param modelNode 网格对应的 Model 节点。
     * @param geometryNode 关联的 Geometry 节点，可为空（此时从 Model 节点读取几何数据）。
     * @param globalMatrix 模型节点的全局变换矩阵。
     * @param materialNames 该模型挂接的材质名称列表。
     * @param name 网格名称。
     * @returns 解析得到的网格；缺少必要几何数据时返回 null。
    */
    #parseMesh(modelNode: FBXNode, geometryNode: FBXNode | undefined | null, globalMatrix: Matrix, materialNames: string[], name: string): Mesh | null {
        const mesh: any = {
            type: GeometryType.Mesh,
            name: name,
            vertices: [],
            faces: [],
            tangents: [],
            lines: [],
            curves: [],
            curves2D: [],
            surfaces: [],
            connectivities: [],
            specialCurves: [],
            specialPoints: [],
            parameterVertices: [],
            points: []
        };

        // 解析 Model 节点中的几何变换（Geometric Transform）
        const modelTransform = this.#getNodeTransformProperties(modelNode);
        const gm = fbxComposeGeometricTransform(modelNode, modelTransform.rotationOrder);
        const finalMatrix = Matrix.multiply(gm, globalMatrix);
        const inverseTransposeFinalMatrix = Matrix.transpose(Matrix.invert(finalMatrix));

        const f11 = finalMatrix.m11, f12 = finalMatrix.m12, f13 = finalMatrix.m13;
        const f21 = finalMatrix.m21, f22 = finalMatrix.m22, f23 = finalMatrix.m23;
        const f31 = finalMatrix.m31, f32 = finalMatrix.m32, f33 = finalMatrix.m33;
        const f41 = finalMatrix.m41, f42 = finalMatrix.m42, f43 = finalMatrix.m43;
        const detSign = finalMatrix.determinant() < 0 ? -1 : 1;

        const dataNode = geometryNode || modelNode;
        const verticesNode = dataNode.children.find(n => n.name === "Vertices");
        const indicesNode = dataNode.children.find(n => n.name === "PolygonVertexIndex");
        if (!verticesNode || !indicesNode) return null;

        const getArray =
        /**
         * 读取节点下指定子节点中的数值数组。
         * @param node 待读取节点，可为 undefined。
         * @param childNames 可接受的子节点名称列表。
         * @returns 数值数组；未找到有效数据时返回空数组。
        */
        (node: FBXNode | undefined, childNames: string[]): ArrayLike<number> => {
            if (!node) return [];
            const child = node.children.find(n => childNames.includes(n.name));
            if (!child || child.properties.length === 0) return [];
            const last = child.properties[child.properties.length - 1] as any;
            if (Array.isArray(last) || ArrayBuffer.isView(last)) return last as ArrayLike<number>;
            if (child.properties.every(p => typeof p === "number" || typeof p === "bigint")) {
                return child.properties.map(x => Number(x));
            }
            return [];
        };

        const readArrayFromNode =
        /**
         * 读取节点自身属性中承载的数值数组。
         * @param node 待读取节点。
         * @returns 数值数组；未找到有效数据时返回空数组。
        */
        (node: FBXNode): ArrayLike<number> => {
            if (!node || node.properties.length === 0) return [];
            const last = node.properties[node.properties.length - 1] as any;
            if (Array.isArray(last) || ArrayBuffer.isView(last)) return last as ArrayLike<number>;
            if (node.properties.every(p => typeof p === "number" || typeof p === "bigint")) {
                return node.properties.map(x => Number(x));
            }
            return [];
        };

        const rawVertices = readArrayFromNode(verticesNode);
        const rawIndices = readArrayFromNode(indicesNode);
        if (rawVertices.length < 3 || rawIndices.length === 0) return null;

        const vertexCount = Math.floor(rawVertices.length / 3);
        const positionArray = new Float32Array(vertexCount * 4);
        for (let i = 0, vi = 0; i < vertexCount; i++, vi += 4) {
            const x = rawVertices[i * 3];
            const y = rawVertices[i * 3 + 1];
            const z = rawVertices[i * 3 + 2];
            positionArray[vi] = x * f11 + y * f21 + z * f31 + f41;
            positionArray[vi + 1] = x * f12 + y * f22 + z * f32 + f42;
            positionArray[vi + 2] = x * f13 + y * f23 + z * f33 + f43;
            positionArray[vi + 3] = 1.0;
        }
        mesh.vertices = positionArray;

        // 预扫描所有 corner，得到每个 corner 的顶点索引与其所属多边形。
        const totalCorners = rawIndices.length;
        const cornerVertices = new Uint32Array(totalCorners);
        const cornerPolygons = new Uint32Array(totalCorners);
        let polygonCount = 0;
        let faceStart = 0;
        for (let i = 0; i < totalCorners; i++) {
            let vertexIndex = rawIndices[i];
            if (vertexIndex < 0) vertexIndex = vertexIndex ^ -1;
            cornerVertices[i] = vertexIndex;
            if (rawIndices[i] < 0) {
                for (let j = faceStart; j <= i; j++) cornerPolygons[j] = polygonCount;
                polygonCount++;
                faceStart = i + 1;
            }
        }
        if (faceStart < totalCorners) {
            for (let j = faceStart; j < totalCorners; j++) cornerPolygons[j] = polygonCount;
            polygonCount++;
        }

        // 材质层
        const layerMaterial = dataNode.children.find(n => n.name === "LayerElementMaterial");
        let materialIndices: ArrayLike<number> = [];
        let materialMapping = "AllSame";
        if (layerMaterial) {
            materialIndices = getArray(layerMaterial, ["Materials"]);
            const mappingNode = layerMaterial.children.find(n => n.name === "MappingInformationType");
            if (mappingNode && mappingNode.properties.length > 0) materialMapping = String(mappingNode.properties[0]);
        }

        // 纹理层（FBX 6.x）
        const parseTextureLayer =
        /**
         * 解析 FBX 6.x 的纹理层，读取纹理索引、映射方式与引用方式。
         * @param layer 纹理层节点，可为 undefined。
         * @returns 纹理层信息；缺失时返回空索引与默认映射设置。
        */
        (layer: FBXNode | undefined): {
            /** 纹理索引数组。 */
            ids: ArrayLike<number>,
            /** 映射方式（按面、按面角、按顶点或 AllSame）。 */
            mapping: string,
            /** 引用方式（Direct 或 IndexToDirect）。 */
            reference: string } => {
            let ids: ArrayLike<number> = [];
            let mapping = "ByPolygon";
            let reference = "IndexToDirect";
            if (layer) {
                ids = getArray(layer, ["TextureId", "TextureIds", "TextureIndices"]);
                const mappingNode = layer.children.find(n => n.name === "MappingInformationType");
                const referenceNode = layer.children.find(n => n.name === "ReferenceInformationType");
                if (mappingNode && mappingNode.properties.length > 0) mapping = String(mappingNode.properties[0]);
                if (referenceNode && referenceNode.properties.length > 0) reference = String(referenceNode.properties[0]);
            }
            return { ids, mapping, reference };
        };
        const diffuseTextureLayer = parseTextureLayer(dataNode.children.find(n => n.name === "LayerElementTexture"));
        const specularTextureLayer = parseTextureLayer(dataNode.children.find(n => n.name === "LayerElementSpecularTextures"));
        const bumpTextureLayer = parseTextureLayer(dataNode.children.find(n => n.name === "LayerElementBumpTextures" || n.name === "LayerElementNormalMapTextures"));
        const getTextureIndex =
        /**
         * 按纹理层的映射方式取得指定面或面角对应的纹理索引。
         * @param layer 纹理层信息（含索引数组与映射方式）。
         * @param polyIdx 面索引。
         * @param startCorner 面在 corner 数组中的起始下标。
         * @returns 纹理索引；该面没有对应纹理时返回 undefined。
        */
        (layer: {
            /** 纹理索引数组。 */
            ids: ArrayLike<number>,
            /** 映射方式（按面、按面角、按顶点或 AllSame）。 */
            mapping: string }, polyIdx: number, startCorner: number): number | undefined => {
            if (!layer.ids || layer.ids.length === 0) return undefined;
            if (layer.mapping === "ByPolygon") return layer.ids.length > polyIdx ? layer.ids[polyIdx] : undefined;
            if (layer.mapping === "AllSame") return layer.ids[0];
            if (layer.mapping === "ByPolygonVertex") {
                if (layer.ids.length > startCorner) return layer.ids[startCorner];
                return layer.ids.length > polyIdx ? layer.ids[polyIdx] : undefined;
            }
            return undefined;
        };

        // 平滑组层
        const layerSmoothing = dataNode.children.find(n => n.name === "LayerElementSmoothing");
        let smoothingValues: ArrayLike<number> = [];
        let smoothingMapping = "ByPolygon";
        if (layerSmoothing) {
            smoothingValues = getArray(layerSmoothing, ["Smoothing"]);
            const mappingNode = layerSmoothing.children.find(n => n.name === "MappingInformationType");
            if (mappingNode && mappingNode.properties.length > 0) smoothingMapping = String(mappingNode.properties[0]);
        }

        // 构建面基础结构（尚未填充属性索引）
        const faces: any[] = [];
        const faceRanges: Array<[number, number]> = [];
        faceStart = 0;
        let faceIdx = 0;
        for (let i = 0; i < totalCorners; i++) {
            if (rawIndices[i] < 0) {
                const start = faceStart;
                const end = i + 1;
                let matIndex = 0;
                if (materialMapping === "ByPolygon" && materialIndices.length > faceIdx) matIndex = materialIndices[faceIdx];
                else if (materialMapping === "AllSame" && materialIndices.length > 0) matIndex = materialIndices[0];
                else if (materialMapping === "ByPolygonVertex" && materialIndices.length > start) matIndex = materialIndices[start];
                const face: any = {
                    vertexIndices: Array.from(cornerVertices.subarray(start, end)),
                    textureIndices: [],
                    normalIndices: [],
                    colorIndices: [],
                    tangentIndices: [],
                    material: materialNames[matIndex],
                    smoothingGroup: 0
                };
                if (smoothingValues.length > 0) {
                    let sg = 0;
                    if (smoothingMapping === "ByPolygon") sg = smoothingValues[faceIdx] ?? 0;
                    else if (smoothingMapping === "AllSame") sg = smoothingValues[0] ?? 0;
                    else if (smoothingMapping === "ByPolygonVertex") sg = smoothingValues[start] ?? 0;
                    face.smoothingGroup = Number(sg) || 0;
                }
                const diffuseTexIdx = getTextureIndex(diffuseTextureLayer, faceIdx, start);
                const specularTexIdx = getTextureIndex(specularTextureLayer, faceIdx, start);
                const bumpTexIdx = getTextureIndex(bumpTextureLayer, faceIdx, start);
                if (typeof diffuseTexIdx === "number") face.fbxTextureId = diffuseTexIdx;
                if (typeof specularTexIdx === "number") face.fbxSpecularTextureId = specularTexIdx;
                if (typeof bumpTexIdx === "number") face.fbxBumpTextureId = bumpTexIdx;
                faces.push(face);
                faceRanges.push([start, end]);
                faceIdx++;
                faceStart = i + 1;
            }
        }
        if (faceStart < totalCorners) {
            const start = faceStart, end = totalCorners;
            let matIndex = materialMapping === "ByPolygon" && materialIndices.length > faceIdx ? materialIndices[faceIdx] : (materialMapping === "AllSame" && materialIndices.length > 0 ? materialIndices[0] : 0);
            faces.push({
                vertexIndices: Array.from(cornerVertices.subarray(start, end)),
                textureIndices: [], normalIndices: [], colorIndices: [], tangentIndices: [],
                material: materialNames[matIndex], smoothingGroup: 0, isClosed: false
            });
            faceRanges.push([start, end]);
        }
        mesh.faces = faces;

        const getStride =
        /**
         * 根据数组长度与元素数量推断属性分量的跨距（3 或 4），无法判定时使用默认值。
         * @param arrayLen 属性数组长度。
         * @param count 属性元素数量。
         * @param defaultStride 无法推断时使用的默认跨距。
         * @param isIndexToDirect 是否采用索引到直接值的引用方式。
         * @returns 属性分量跨距。
        */
        (arrayLen: number, count: number, defaultStride: number, isIndexToDirect: boolean): number => {
            if (isIndexToDirect) {
                if (arrayLen % 4 === 0 && arrayLen % 3 !== 0) return 4;
                if (arrayLen % 3 === 0 && arrayLen % 4 !== 0) return 3;
                return defaultStride;
            }
            if (count === 0) return defaultStride;
            const ratio = arrayLen / count;
            if (Math.abs(ratio - 3) < 0.1) return 3;
            if (Math.abs(ratio - 4) < 0.1) return 4;
            return defaultStride;
        };

        interface ParsedLayer {
            /** 属性层名称。 */
            name?: string;
            /** 按 corner 展开后的属性数据。 */
            array: Float32Array;
            /** 可选的逐 corner alpha 通道数据。 */
            alphas?: Float32Array; }
        const getLayerName =
        /**
         * 读取属性层的名称。
         * @param layer 属性层节点。
         * @returns 图层名称；未声明时返回 undefined。
        */
        (layer: FBXNode): string | undefined => {
            const nameNode = layer.children.find(n => n.name === "Name");
            return nameNode && nameNode.properties.length > 0 ? String(nameNode.properties[0]) : undefined;
        };

        const buildAttributeLayer =
        /**
         * 按映射方式与引用方式将属性层展开为逐 corner 的属性数组。
         * @param layer 属性层节点。
         * @param kind 属性层类别（法线、UV、颜色或切线）。
         * @returns 解析后的属性层；缺少有效数据时返回 null。
        */
        (layer: FBXNode, kind: "normal" | "uv" | "color" | "tangent"): ParsedLayer | null => {
            let valueNames: string[], indexNames: string[], components: number, outComponents: number;
            let defaultMapping = "ByPolygonVertex", defaultReference = "Direct";
            switch (kind) {
                case "normal": valueNames = ["Normals"]; indexNames = ["NormalIndex", "NormalsIndex"]; components = 3; outComponents = 3; defaultReference = "Direct"; break;
                case "uv": valueNames = ["UV"]; indexNames = ["UVIndex"]; components = 2; outComponents = 2; defaultReference = "IndexToDirect"; break;
                case "color": valueNames = ["Colors"]; indexNames = ["ColorIndex", "ColorsIndex"]; components = 3; outComponents = 3; defaultReference = "IndexToDirect"; break;
                case "tangent": valueNames = ["Tangents"]; indexNames = ["TangentIndex", "TangentsIndex"]; components = 3; outComponents = 4; defaultReference = "Direct"; break;
            }
            const raw = getArray(layer, valueNames);
            if (raw.length === 0) return null;
            const rawIndicesLayer = getArray(layer, indexNames);
            const mappingNode = layer.children.find(n => n.name === "MappingInformationType");
            const referenceNode = layer.children.find(n => n.name === "ReferenceInformationType");
            const mapping = mappingNode && mappingNode.properties.length > 0 ? String(mappingNode.properties[0]) : defaultMapping;
            const reference = referenceNode && referenceNode.properties.length > 0 ? String(referenceNode.properties[0]) : defaultReference;
            const count = mapping === "ByVertice" || mapping === "ByVertex"
                ? vertexCount
                : mapping === "ByPolygon"
                    ? Math.max(1, polygonCount)
                    : mapping === "AllSame" ? 1 : totalCorners;
            let stride = components;
            if (kind === "color") stride = getStride(raw.length, count, 4, reference === "IndexToDirect");
            else if (kind === "tangent") stride = getStride(raw.length, count, 3, reference === "IndexToDirect");
            const out = new Float32Array(totalCorners * outComponents);
            const alphas = kind === "color" ? new Float32Array(totalCorners) : undefined;
            const nVec = new Vector3(0, 0, 0);
            const nOut = new Vector3(0, 0, 0);
            for (let c = 0; c < totalCorners; c++) {
                let mappingIndex = 0;
                if (mapping === "ByPolygonVertex") mappingIndex = c;
                else if (mapping === "ByVertice" || mapping === "ByVertex") mappingIndex = cornerVertices[c];
                else if (mapping === "ByPolygon") mappingIndex = cornerPolygons[c];
                else mappingIndex = 0;

                let sourceIndex = mappingIndex;
                if (reference === "IndexToDirect" && rawIndicesLayer.length > 0) {
                    const mapped = rawIndicesLayer[mappingIndex];
                    sourceIndex = mapped === undefined ? 0 : mapped;
                }
                if (!Number.isFinite(sourceIndex) || sourceIndex < 0) sourceIndex = 0;

                if (kind === "normal") {
                    const base = sourceIndex * stride;
                    nVec.x = Number(raw[base] ?? 0); nVec.y = Number(raw[base + 1] ?? 0); nVec.z = Number(raw[base + 2] ?? 0);
                    Vector3.transformNormal(nVec, inverseTransposeFinalMatrix, nOut);
                    Vector3.normalizeSafe(nOut, undefined, nOut);
                    out[c * 3] = nOut.x; out[c * 3 + 1] = nOut.y; out[c * 3 + 2] = nOut.z;
                } else if (kind === "tangent") {
                    const base = sourceIndex * stride;
                    nVec.x = Number(raw[base] ?? 0); nVec.y = Number(raw[base + 1] ?? 0); nVec.z = Number(raw[base + 2] ?? 0);
                    Vector3.transformNormal(nVec, finalMatrix, nOut);
                    Vector3.normalizeSafe(nOut, undefined, nOut);
                    out[c * 4] = nOut.x; out[c * 4 + 1] = nOut.y; out[c * 4 + 2] = nOut.z;
                    const w = stride >= 4 ? Number(raw[base + 3] ?? 1) : 1;
                    out[c * 4 + 3] = Number.isFinite(w) ? w * detSign : 1;
                } else if (kind === "uv") {
                    const base = sourceIndex * stride;
                    out[c * 2] = Number(raw[base] ?? 0);
                    out[c * 2 + 1] = Number(raw[base + 1] ?? 0);
                } else {
                    const base = sourceIndex * stride;
                    out[c * 3] = Number(raw[base] ?? 0);
                    out[c * 3 + 1] = Number(raw[base + 1] ?? 0);
                    out[c * 3 + 2] = Number(raw[base + 2] ?? 0);
                    alphas![c] = stride >= 4 ? Number(raw[base + 3] ?? 1) : 1;
                }
            }
            return { name: getLayerName(layer), array: out, alphas };
        };

        const normalNodes = dataNode.children.filter(n => n.name === "LayerElementNormal");
        const uvNodes = dataNode.children.filter(n => n.name === "LayerElementUV");
        if (uvNodes.length === 0) {
            const fallback = dataNode.children.find(n => n.name === "LayerElementNormalMapUV");
            if (fallback) uvNodes.push(fallback);
        }
        const colorNodes = dataNode.children.filter(n => n.name === "LayerElementColor");
        const tangentNodes = dataNode.children.filter(n => n.name === "LayerElementTangent");

        const normalLayers = normalNodes.map(n => buildAttributeLayer(n, "normal")).filter((x): x is ParsedLayer => !!x);
        const uvLayers = uvNodes.map(n => buildAttributeLayer(n, "uv")).filter((x): x is ParsedLayer => !!x);
        const colorLayers = colorNodes.map(n => buildAttributeLayer(n, "color")).filter((x): x is ParsedLayer => !!x);
        const tangentLayers = tangentNodes.map(n => buildAttributeLayer(n, "tangent")).filter((x): x is ParsedLayer => !!x);

        mesh.normals = normalLayers[0]?.array ?? undefined;
        mesh.textureCoordinates = uvLayers[0]?.array ?? undefined;
        mesh.colors = colorLayers[0]?.array ?? undefined;
        mesh.colorAlphas = colorLayers[0]?.alphas;
        mesh.tangents = tangentLayers[0]?.array ?? undefined;
        mesh.uvSetName = uvLayers[0]?.name;
        mesh.normalSetName = normalLayers[0]?.name;
        mesh.colorSetName = colorLayers[0]?.name;
        mesh.tangentSetName = tangentLayers[0]?.name;

        if (normalLayers.length > 1) mesh.normalSets = normalLayers.map(l => ({ name: l.name, normals: l.array }));
        if (uvLayers.length > 1) mesh.uvSets = uvLayers.map(l => ({ name: l.name, textureCoordinates: l.array }));
        if (colorLayers.length > 1) mesh.colorSets = colorLayers.map(l => ({ name: l.name, colors: l.array, colorAlphas: l.alphas }));
        if (tangentLayers.length > 1) mesh.tangentSets = tangentLayers.map(l => ({ name: l.name, tangents: l.array }));

        // 主属性集的面索引：全部按 corner 索引展开。
        for (let f = 0; f < mesh.faces.length; f++) {
            const face = mesh.faces[f];
            const [start, end] = faceRanges[f];
            for (let c = start; c < end; c++) {
                if (normalLayers[0]) face.normalIndices.push(c);
                if (uvLayers[0]) face.textureIndices.push(c);
                if (colorLayers[0]) face.colorIndices.push(c);
                if (tangentLayers[0]) face.tangentIndices.push(c);
            }
        }

        // 三角化（耳切法，支持凹多边形/凹四边形，并保留 FBX 面元数据）
        const triangulated: Face[] = [];
        for (const face of mesh.faces) {
            if (face.vertexIndices.length <= 3) triangulated.push(face);
            else triangulated.push(...triangulateFace(face, mesh.vertices));
        }
        mesh.faces = triangulated;

        // 缺失法线/切线时生成
        if (!normalLayers[0] || !mesh.normals || mesh.normals.length === 0) {
            mesh.normals = [];
            MeshUtils.calculateNormals(mesh);
        }
        if ((!tangentLayers[0] || !mesh.tangents || mesh.tangents.length === 0) && mesh.textureCoordinates && mesh.textureCoordinates.length > 0) {
            mesh.tangents = [];
            MeshUtils.calculateTangents(mesh);
        }

        return mesh;
    }

    /**
     * 从节点的 Properties70/Properties60 读取局部变换属性并填充默认值。
     * @param node 待读取的节点，可为 undefined。
     * @returns 该节点的局部变换属性。
    */
    #getNodeTransformProperties(node: FBXNode | undefined): FBXTransformProperties {
        const result: FBXTransformProperties = {
            translation: fbxIdentityVector(),
            rotation: fbxIdentityVector(),
            scaling: fbxUnitVector(),
            rotationOrder: 0,
            preRotation: fbxIdentityVector(),
            postRotation: fbxIdentityVector(),
            rotationOffset: fbxIdentityVector(),
            rotationPivot: fbxIdentityVector(),
            scalingOffset: fbxIdentityVector(),
            scalingPivot: fbxIdentityVector(),
            inheritType: 0
        };
        if (!node) return result;

        const propertiesNode = node.children.find(n => n.name === "Properties70" || n.name === "Properties60");
        if (propertiesNode) {
            for (const prop of propertiesNode.children) {
                const isP = prop.name === "P";
                const isProperty = prop.name === "Property";

                if ((isP || isProperty) && prop.properties.length >= 4) {
                    const propName = String(prop.properties[0]);
                    const valIdx = isP ? 4 : 3;

                    const scalar = Number(prop.properties[valIdx]);
                    if (propName === "RotationOrder" && Number.isFinite(scalar)) {
                        result.rotationOrder = Math.trunc(scalar);
                        continue;
                    }
                    if (propName === "InheritType" && Number.isFinite(scalar)) {
                        result.inheritType = Math.trunc(scalar);
                        continue;
                    }
                    if (prop.properties.length < valIdx + 3) continue;

                    const vector = {
                        x: Number(prop.properties[valIdx]),
                        y: Number(prop.properties[valIdx + 1]),
                        z: Number(prop.properties[valIdx + 2])
                    };
                    if (!Number.isFinite(vector.x) || !Number.isFinite(vector.y) || !Number.isFinite(vector.z)) {
                        continue;
                    }

                    switch (propName) {
                        case "Lcl Translation": result.translation = vector; break;
                        case "Lcl Rotation": result.rotation = vector; break;
                        case "Lcl Scaling": result.scaling = vector; break;
                        case "PreRotation": result.preRotation = vector; break;
                        case "PostRotation": result.postRotation = vector; break;
                        case "RotationOffset": result.rotationOffset = vector; break;
                        case "RotationPivot": result.rotationPivot = vector; break;
                        case "ScalingOffset": result.scalingOffset = vector; break;
                        case "ScalingPivot": result.scalingPivot = vector; break;
                    }
                }
            }
        }
        return result;
    }

    /**
     * 按固定帧率对骨骼、变形目标、场景节点与通用属性曲线采样，生成动画片段。
     * @param name 动画片段名称。
     * @param duration 片段时长（秒）。
     * @param boneCurves 按骨骼索引组织的局部变换曲线节点。
     * @param nodeMap FBX 对象 ID 到节点的映射。
     * @param animCurveToNode 动画曲线 ID 到所属曲线节点及通道的映射。
     * @param boneDefaults 各骨骼的默认局部变换属性。
     * @param fps 采样帧率。
     * @param startTime 起始时间（秒），用于在曲线中定位采样位置。
     * @param morphCurves 变形通道 ID 到其曲线节点的映射。
     * @param nodeCurves 按场景节点 ID 组织的局部变换曲线节点。
     * @param nodeDefaults 各场景节点的默认局部变换属性。
     * @param nodeIndexById 场景节点 ID 到场景节点下标的映射。
     * @param layerSamples 各动画层的曲线采样数据。
     * @param useLayeredAnimation 是否按动画层权重与混合模式进行混合。
     * @param propertyCurves 通用对象属性的曲线采样信息。
     * @returns 采样得到的动画片段。
    */
    #sampleAnimation(name: string, duration: number, boneCurves: Map<number, {
        /** 平移曲线节点。 */
        translation?: FBXNode,
        /** 旋转曲线节点。 */
        rotation?: FBXNode,
        /** 缩放曲线节点。 */
        scaling?: FBXNode }>, nodeMap: Map<string | number, FBXNode>, animCurveToNode: Map<string | number, {
        /** 动画曲线所属节点 ID。 */
        nodeId: string | number,
        /** 曲线通道选择器。 */
        channel: string }>, boneDefaults?: Map<number, FBXTransformProperties>, fps: number = 24, startTime: number = 0, morphCurves?: Map<string, FBXNode>, nodeCurves?: Map<string, {
        /** 平移曲线节点。 */
        translation?: FBXNode;
        /** 旋转曲线节点。 */
        rotation?: FBXNode;
        /** 缩放曲线节点。 */
        scaling?: FBXNode }>, nodeDefaults?: Map<string, FBXTransformProperties>, nodeIndexById?: Map<string, number>, layerSamples?: Array<{
        /** 动画层混合权重（0..1）。 */
        weight: number;
        /** 动画层混合模式。 */
        blendMode: string;
        /** 该层按骨骼索引组织的变换曲线。 */
        bones: Map<number, {
        /** 平移曲线节点。 */
        translation?: FBXNode;
        /** 旋转曲线节点。 */
        rotation?: FBXNode;
        /** 缩放曲线节点。 */
        scaling?: FBXNode }>;
        /** 该层按变形通道 ID 组织的曲线节点。 */
        morph: Map<string, FBXNode>;
        /** 该层按场景节点 ID 组织的变换曲线。 */
        nodes: Map<string, {
        /** 平移曲线节点。 */
        translation?: FBXNode;
        /** 旋转曲线节点。 */
        rotation?: FBXNode;
        /** 缩放曲线节点。 */
        scaling?: FBXNode }> }>, useLayeredAnimation: boolean = false, propertyCurves?: Map<string, {
        /** 目标对象节点 ID。 */
        targetId: string;
        /** 目标属性名。 */
        property: string;
        /** 对应的动画曲线节点。 */
        curveNode: FBXNode }>): AnimationClip {
        const frameTime = 1.0 / fps;
        // 计算帧数：使用 floor 确保常规帧不超过 duration
        const totalFrames = Math.floor(duration * fps);
        const keyframes: Keyframe[] = [];
        // 曲线预编译只属于本次采样；首匹配、缺失目标和编译缓存均与原有按次扫描语义一致。
        this.#activeCurveLookup = buildFbxCurveLookup(animCurveToNode, nodeMap);
        this.#activeCompiledCurves = new Map<FBXNode, CompiledFbxCurve | null>();
        this.#activeTargetKTime = null;
        
        // 时间点不再收集为数组：每样本按原公式 f * frameTime 计算，保持舍入不变。
        const layeredSampling = !!(useLayeredAnimation && layerSamples && nodeIndexById);
        const sampledBoneIndices = layeredSampling ? [] : Array.from(boneDefaults?.keys() ?? boneCurves.keys());
        const boneBaseProperties = new Map<number, FBXTransformProperties>();
        for (const boneIdx of sampledBoneIndices) {
            boneBaseProperties.set(boneIdx, boneDefaults?.get(boneIdx) ?? this.#getNodeTransformProperties(undefined));
        }
        // 无任何动画曲线的骨骼每帧矩阵完全相同：只按原组合函数计算一次，关键帧中复制独立数组。
        // 有任一曲线的骨骼仍走原 fbxComposeLocalTransform，保持矩阵乘法顺序/舍入不变。
        const staticBoneTransformValues = new Map<number, any>();
        for (const boneIdx of sampledBoneIndices) {
            const curves = boneCurves.get(boneIdx) ?? {};
            if (curves.translation || curves.rotation || curves.scaling) continue;
            const transform = fbxComposeLocalTransform(boneBaseProperties.get(boneIdx)!);
            staticBoneTransformValues.set(boneIdx, (transform as any).values ? (transform as any).values : transform);
        }
        const morphTracks = new Map<string, {
            /** 变形通道节点 ID。 */
            channelId: string;
            /** 变形通道名称。 */
            channel?: string;
            /** 该通道的变形权关键帧列表。 */
            keyframes: {
            /** 关键帧时间（秒）。 */
            time: number;
            /** 变形权重（0..1）。 */
            weight: number }[] }>();
        const nodeKeyframes: any[] = [];
        const propertyTracks = new Map<string, any>();
        const layeredBoneIds = new Set<number>();
        const layeredMorphIds = new Set<string>();
        const layeredNodeIds = new Set<string>();
        if (useLayeredAnimation && layerSamples) {
            for (const layer of layerSamples) {
                for (const id of layer.bones.keys()) layeredBoneIds.add(id);
                for (const id of layer.morph.keys()) layeredMorphIds.add(id);
                for (const id of layer.nodes.keys()) layeredNodeIds.add(id);
            }
        }

        for (let frameIndex = 0; frameIndex <= totalFrames; frameIndex++) {
            const time = frameIndex * frameTime;
            const evalTime = startTime + time; // 使用全局时间对曲线求值
            // 所有通道共享同一样本时间；把原 #getCurveValue 内的 BigInt 转换提前到样本级。
            this.#activeTargetKTime = BigInt(Math.floor(evalTime * 46186158000));

             if (useLayeredAnimation && layerSamples && nodeIndexById) {
                for (const boneIdx of layeredBoneIds) {
                    const base = boneDefaults?.get(boneIdx) ?? this.#getNodeTransformProperties(undefined);
                    let tx = base.translation.x, ty = base.translation.y, tz = base.translation.z;
                    let rx = base.rotation.x, ry = base.rotation.y, rz = base.rotation.z;
                    let sx = base.scaling.x, sy = base.scaling.y, sz = base.scaling.z;
                    for (const layer of layerSamples) {
                        const curves = layer.bones.get(boneIdx);
                        if (!curves || layer.weight <= 0) continue;
                        const w = layer.weight;
                        const blendVal =
                        /**
                         * 按动画层的混合模式与权重混合当前累积值与该层曲线值（骨骼通道）。
                         * @param cur 当前累积值。
                         * @param val 该层曲线在当前时间给出的值；无曲线时为 null。
                         * @param baseVal 该通道的默认基础值（Additive 模式下作为差值基准）。
                         * @returns 混合后的数值。
                        */
                        (cur: number, val: number | null, baseVal: number): number => {
                            if (val === null) return cur;
                            return layer.blendMode === "Additive" ? cur + (val - baseVal) * w : cur * (1 - w) + val * w;
                        };
                        if (curves.translation) {
                            tx = blendVal(tx, this.#getCurveValue(evalTime, curves.translation, "d|X", nodeMap, animCurveToNode), base.translation.x);
                            ty = blendVal(ty, this.#getCurveValue(evalTime, curves.translation, "d|Y", nodeMap, animCurveToNode), base.translation.y);
                            tz = blendVal(tz, this.#getCurveValue(evalTime, curves.translation, "d|Z", nodeMap, animCurveToNode), base.translation.z);
                        }
                        if (curves.rotation) {
                            rx = blendVal(rx, this.#getCurveValue(evalTime, curves.rotation, "d|X", nodeMap, animCurveToNode, true), base.rotation.x);
                            ry = blendVal(ry, this.#getCurveValue(evalTime, curves.rotation, "d|Y", nodeMap, animCurveToNode, true), base.rotation.y);
                            rz = blendVal(rz, this.#getCurveValue(evalTime, curves.rotation, "d|Z", nodeMap, animCurveToNode, true), base.rotation.z);
                        }
                        if (curves.scaling) {
                            sx = blendVal(sx, this.#getCurveValue(evalTime, curves.scaling, "d|X", nodeMap, animCurveToNode), base.scaling.x);
                            sy = blendVal(sy, this.#getCurveValue(evalTime, curves.scaling, "d|Y", nodeMap, animCurveToNode), base.scaling.y);
                            sz = blendVal(sz, this.#getCurveValue(evalTime, curves.scaling, "d|Z", nodeMap, animCurveToNode), base.scaling.z);
                        }
                    }
                    const transform = fbxComposeLocalTransform({ ...base, translation: { x: tx, y: ty, z: tz }, rotation: { x: rx, y: ry, z: rz }, scaling: { x: sx, y: sy, z: sz } });
                    keyframes.push({ boneIndex: boneIdx, time, transform: (transform as any).values ? (transform as any).values : transform });
                }
                for (const channelId of layeredMorphIds) {
                    let current = 0;
                    for (const layer of layerSamples) {
                        const curveNode = layer.morph.get(channelId);
                        if (!curveNode || layer.weight <= 0) continue;
                        let value = this.#getCurveValue(evalTime, curveNode, "d|X", nodeMap, animCurveToNode);
                        if (value === null) value = this.#getCurveValue(evalTime, curveNode, "d|Y", nodeMap, animCurveToNode);
                        if (value === null) value = this.#getCurveValue(evalTime, curveNode, "d|Z", nodeMap, animCurveToNode);
                        if (value === null) continue;
                        const v = value / 100;
                        current = layer.blendMode === "Additive" ? current + v * layer.weight : current * (1 - layer.weight) + v * layer.weight;
                    }
                    let track = morphTracks.get(channelId);
                    if (!track) {
                        const channelNode = nodeMap.get(channelId);
                        let channelName: string | undefined;
                        if (channelNode) {
                            const p0 = channelNode.properties[0];
                            const raw = typeof p0 === "number" || typeof p0 === "bigint" ? channelNode.properties[1] : p0;
                            channelName = raw === undefined ? undefined : String(raw).split("::").pop();
                        }
                        track = { channelId, channel: channelName, keyframes: [] };
                        morphTracks.set(channelId, track);
                    }
                    track.keyframes.push({ time, weight: Math.max(0, Math.min(1, current)) });
                }
                for (const nodeId of layeredNodeIds) {
                    const base = nodeDefaults?.get(nodeId) ?? this.#getNodeTransformProperties(nodeMap.get(nodeId));
                    let tx = base.translation.x, ty = base.translation.y, tz = base.translation.z;
                    let rx = base.rotation.x, ry = base.rotation.y, rz = base.rotation.z;
                    let sx = base.scaling.x, sy = base.scaling.y, sz = base.scaling.z;
                    for (const layer of layerSamples) {
                        const curves = layer.nodes.get(nodeId);
                        if (!curves || layer.weight <= 0) continue;
                        const w = layer.weight;
                        const blendVal =
                        /**
                         * 按动画层的混合模式与权重混合当前累积值与该层曲线值（场景节点通道）。
                         * @param cur 当前累积值。
                         * @param val 该层曲线在当前时间给出的值；无曲线时为 null。
                         * @param baseVal 该通道的默认基础值（Additive 模式下作为差值基准）。
                         * @returns 混合后的数值。
                        */
                        (cur: number, val: number | null, baseVal: number): number => {
                            if (val === null) return cur;
                            return layer.blendMode === "Additive" ? cur + (val - baseVal) * w : cur * (1 - w) + val * w;
                        };
                        if (curves.translation) {
                            tx = blendVal(tx, this.#getCurveValue(evalTime, curves.translation, "d|X", nodeMap, animCurveToNode), base.translation.x);
                            ty = blendVal(ty, this.#getCurveValue(evalTime, curves.translation, "d|Y", nodeMap, animCurveToNode), base.translation.y);
                            tz = blendVal(tz, this.#getCurveValue(evalTime, curves.translation, "d|Z", nodeMap, animCurveToNode), base.translation.z);
                        }
                        if (curves.rotation) {
                            rx = blendVal(rx, this.#getCurveValue(evalTime, curves.rotation, "d|X", nodeMap, animCurveToNode, true), base.rotation.x);
                            ry = blendVal(ry, this.#getCurveValue(evalTime, curves.rotation, "d|Y", nodeMap, animCurveToNode, true), base.rotation.y);
                            rz = blendVal(rz, this.#getCurveValue(evalTime, curves.rotation, "d|Z", nodeMap, animCurveToNode, true), base.rotation.z);
                        }
                        if (curves.scaling) {
                            sx = blendVal(sx, this.#getCurveValue(evalTime, curves.scaling, "d|X", nodeMap, animCurveToNode), base.scaling.x);
                            sy = blendVal(sy, this.#getCurveValue(evalTime, curves.scaling, "d|Y", nodeMap, animCurveToNode), base.scaling.y);
                            sz = blendVal(sz, this.#getCurveValue(evalTime, curves.scaling, "d|Z", nodeMap, animCurveToNode), base.scaling.z);
                        }
                    }
                    const transform = fbxComposeLocalTransform({ ...base, translation: { x: tx, y: ty, z: tz }, rotation: { x: rx, y: ry, z: rz }, scaling: { x: sx, y: sy, z: sz } });
                    nodeKeyframes.push({ nodeIndex: nodeIndexById.get(nodeId) ?? -1, nodeId, time, transform: Float32Array.from(transform.values) });
                }
            } else {

            for (const boneIdx of sampledBoneIndices) {
                const staticValue = staticBoneTransformValues.get(boneIdx);
                if (staticValue !== undefined) {
                    keyframes.push({
                        boneIndex: boneIdx,
                        time: time,
                        transform: typeof staticValue.slice === "function" ? staticValue.slice() : staticValue
                    });
                    continue;
                }
                const curves = boneCurves.get(boneIdx) ?? {};
                const base = boneBaseProperties.get(boneIdx) ?? boneDefaults?.get(boneIdx) ?? this.#getNodeTransformProperties(undefined);
                let tx = base.translation.x, ty = base.translation.y, tz = base.translation.z;
                let rx = base.rotation.x, ry = base.rotation.y, rz = base.rotation.z;
                let sx = base.scaling.x, sy = base.scaling.y, sz = base.scaling.z;

                if (curves.translation) {
                    tx = this.#getCurveValue(evalTime, curves.translation, "d|X", nodeMap, animCurveToNode) ?? tx;
                    ty = this.#getCurveValue(evalTime, curves.translation, "d|Y", nodeMap, animCurveToNode) ?? ty;
                    tz = this.#getCurveValue(evalTime, curves.translation, "d|Z", nodeMap, animCurveToNode) ?? tz;
                }
                if (curves.rotation) {
                    rx = this.#getCurveValue(evalTime, curves.rotation, "d|X", nodeMap, animCurveToNode, true) ?? rx;
                    ry = this.#getCurveValue(evalTime, curves.rotation, "d|Y", nodeMap, animCurveToNode, true) ?? ry;
                    rz = this.#getCurveValue(evalTime, curves.rotation, "d|Z", nodeMap, animCurveToNode, true) ?? rz;
                }
                if (curves.scaling) {
                    sx = this.#getCurveValue(evalTime, curves.scaling, "d|X", nodeMap, animCurveToNode) ?? sx;
                    sy = this.#getCurveValue(evalTime, curves.scaling, "d|Y", nodeMap, animCurveToNode) ?? sy;
                    sz = this.#getCurveValue(evalTime, curves.scaling, "d|Z", nodeMap, animCurveToNode) ?? sz;
                }

                const transform = fbxComposeLocalTransform({
                    ...base,
                    translation: { x: tx, y: ty, z: tz },
                    rotation: { x: rx, y: ry, z: rz },
                    scaling: { x: sx, y: sy, z: sz }
                });

                keyframes.push({
                    boneIndex: boneIdx,
                    time: time,
                    transform: (transform as any).values ? (transform as any).values : transform
                });
            }

            if (morphCurves && morphCurves.size > 0) {
                for (const [channelId, curveNode] of morphCurves) {
                    let value = this.#getCurveValue(evalTime, curveNode, "d|X", nodeMap, animCurveToNode);
                    if (value === null) value = this.#getCurveValue(evalTime, curveNode, "d|Y", nodeMap, animCurveToNode);
                    if (value === null) value = this.#getCurveValue(evalTime, curveNode, "d|Z", nodeMap, animCurveToNode);
                    if (value === null) continue;
                    let track = morphTracks.get(channelId);
                    if (!track) {
                        const channelNode = nodeMap.get(channelId);
                        let channelName: string | undefined;
                        if (channelNode) {
                            const p0 = channelNode.properties[0];
                            const raw = typeof p0 === "number" || typeof p0 === "bigint" ? channelNode.properties[1] : p0;
                            channelName = raw === undefined ? undefined : String(raw).split("::").pop();
                        }
                        track = { channelId, channel: channelName, keyframes: [] };
                        morphTracks.set(channelId, track);
                    }
                    track.keyframes.push({ time, weight: Math.max(0, Math.min(1, value / 100)) });
                }
            }

            if (nodeCurves && nodeCurves.size > 0 && nodeIndexById) {
                for (const [nodeId, curves] of nodeCurves) {
                    const base = nodeDefaults?.get(nodeId) ?? this.#getNodeTransformProperties(nodeMap.get(nodeId));
                    let tx = base.translation.x, ty = base.translation.y, tz = base.translation.z;
                    let rx = base.rotation.x, ry = base.rotation.y, rz = base.rotation.z;
                    let sx = base.scaling.x, sy = base.scaling.y, sz = base.scaling.z;
                    if (curves.translation) {
                        tx = this.#getCurveValue(evalTime, curves.translation, "d|X", nodeMap, animCurveToNode) ?? tx;
                        ty = this.#getCurveValue(evalTime, curves.translation, "d|Y", nodeMap, animCurveToNode) ?? ty;
                        tz = this.#getCurveValue(evalTime, curves.translation, "d|Z", nodeMap, animCurveToNode) ?? tz;
                    }
                    if (curves.rotation) {
                        rx = this.#getCurveValue(evalTime, curves.rotation, "d|X", nodeMap, animCurveToNode, true) ?? rx;
                        ry = this.#getCurveValue(evalTime, curves.rotation, "d|Y", nodeMap, animCurveToNode, true) ?? ry;
                        rz = this.#getCurveValue(evalTime, curves.rotation, "d|Z", nodeMap, animCurveToNode, true) ?? rz;
                    }
                    if (curves.scaling) {
                        sx = this.#getCurveValue(evalTime, curves.scaling, "d|X", nodeMap, animCurveToNode) ?? sx;
                        sy = this.#getCurveValue(evalTime, curves.scaling, "d|Y", nodeMap, animCurveToNode) ?? sy;
                        sz = this.#getCurveValue(evalTime, curves.scaling, "d|Z", nodeMap, animCurveToNode) ?? sz;
                    }
                    const transform = fbxComposeLocalTransform({
                        ...base,
                        translation: { x: tx, y: ty, z: tz },
                        rotation: { x: rx, y: ry, z: rz },
                        scaling: { x: sx, y: sy, z: sz }
                    });
                    nodeKeyframes.push({
                        nodeIndex: nodeIndexById.get(nodeId) ?? -1,
                        nodeId,
                        time,
                        transform: Float32Array.from(transform.values)
                    });
                }
            }
            }

            if (propertyCurves && propertyCurves.size > 0) {
                for (const [key, info] of propertyCurves) {
                    const x = this.#getCurveValue(evalTime, info.curveNode, "d|X", nodeMap, animCurveToNode);
                    const y = this.#getCurveValue(evalTime, info.curveNode, "d|Y", nodeMap, animCurveToNode);
                    const z = this.#getCurveValue(evalTime, info.curveNode, "d|Z", nodeMap, animCurveToNode);
                    if (x === null && y === null && z === null) continue;
                    let track = propertyTracks.get(key);
                    if (!track) {
                        const targetNode = nodeMap.get(info.targetId);
                        let targetName: string | undefined;
                        if (targetNode) {
                            const p0 = targetNode.properties[0];
                            const raw = typeof p0 === "number" || typeof p0 === "bigint" ? targetNode.properties[1] : p0;
                            targetName = raw === undefined ? undefined : String(raw).split("::").pop();
                        }
                        track = { targetId: info.targetId, targetName, property: info.property, keyframes: [] };
                        propertyTracks.set(key, track);
                    }
                    const value = (y !== null || z !== null) ? [x ?? 0, y ?? 0, z ?? 0] : [x ?? 0];
                    track.keyframes.push({ time, value });
                }
            }
        }

        const clip: AnimationClip = { name, duration, keyframes };
        if (morphTracks.size > 0) clip.morphWeightTracks = [...morphTracks.values()];
        if (nodeKeyframes.length > 0) clip.nodeKeyframes = nodeKeyframes;
        if (propertyTracks.size > 0) clip.propertyTracks = [...propertyTracks.values()];
        this.#activeCurveLookup = null;
        this.#activeCompiledCurves = null;
        this.#activeTargetKTime = null;
        return clip;
    }

    /**
     * 在指定时间对一条 FBX 动画曲线求值，支持常量、线性、立方插值与旋转最短弧处理。
     * @param time 求值时间（秒）。
     * @param curveNode 曲线节点（AnimationCurveNode）。
     * @param channelSelector 目标通道选择器，例如 "d|X"。
     * @param nodeMap FBX 对象 ID 到节点的映射。
     * @param animCurveToNode 动画曲线 ID 到所属曲线节点及通道的映射。
     * @param isRotation 是否为旋转通道（按最短弧插值并归一化角度差）。
     * @returns 曲线在指定时间的数值；缺少有效关键帧时返回 null。
    */
    #getCurveValue(time: number, curveNode: FBXNode, channelSelector: string, nodeMap: Map<string | number, FBXNode>, animCurveToNode: Map<string | number, {
        /** 动画曲线所属节点 ID。 */
        nodeId: string | number,
        /** 曲线通道选择器。 */
        channel: string }>, isRotation: boolean = false): number | null {
        // #sampleAnimation 已建立首匹配查找表和本样本统一 KTime；此路径不再扫描连接表或创建闭包。
        const activeLookup = this.#activeCurveLookup;
        if (activeLookup) {
            const channels = activeLookup.get(String(curveNode.properties[0]));
            if (!channels || !channels.has(channelSelector)) return null;
            const targetCurve = channels.get(channelSelector);
            if (!targetCurve) return null;
            let curveCache = this.#activeCompiledCurves;
            if (!curveCache) {
                curveCache = new Map<FBXNode, CompiledFbxCurve | null>();
                this.#activeCompiledCurves = curveCache;
            }
            let compiled = curveCache.get(targetCurve);
            if (compiled === undefined) {
                compiled = compileFbxCurve(targetCurve);
                curveCache.set(targetCurve, compiled);
            }
            if (!compiled) return null;
            let targetKTime = this.#activeTargetKTime;
            if (targetKTime === null) targetKTime = BigInt(Math.floor(time * 46186158000));
            return evaluateCompiledFbxCurve(compiled, targetKTime, isRotation);
        }

        // 无 #sampleAnimation 上下文的兼容回退：保持旧实现逐次扫描/求值。
        const cNodeId = curveNode.properties[0];
        let targetCurve: FBXNode | null = null;
        for (const [cId, info] of animCurveToNode) {
            if (String(info.nodeId) === String(cNodeId) && info.channel === channelSelector) {
                targetCurve = nodeMap.get(cId) || null;
                break;
            }
        }
        if (!targetCurve) return null;

        const getArrayProperty =
        /**
         * 从属性数组中提取承载数据数组的项（兼容数组直接存储与嵌套存储）。
         * @param props 属性值列表。
         * @returns 数据数组；不存在时返回 null。
        */
        (props: any[] | undefined): ArrayLike<any> | null => {
            if (!props || props.length === 0) return null;
            if (Array.isArray(props[0]) || ArrayBuffer.isView(props[0])) return props[0] as ArrayLike<any>;
            if (props.length > 1 && (Array.isArray(props[1]) || ArrayBuffer.isView(props[1]))) return props[1] as ArrayLike<any>;
            return Array.isArray(props[0]) ? props[0] : null;
        };

        const keyTime = getArrayProperty(targetCurve.children.find(n => n.name === "KeyTime")?.properties) as ArrayLike<number | bigint> | null;
        const keyValue = getArrayProperty(targetCurve.children.find(n => n.name === "KeyValueFloat")?.properties) as ArrayLike<number> | null;
        if (!keyTime || !keyValue || keyTime.length === 0) return null;

        const flags = getArrayProperty(targetCurve.children.find(n => n.name === "KeyAttrFlags")?.properties) as ArrayLike<number> | null;
        const refCounts = getArrayProperty(targetCurve.children.find(n => n.name === "KeyAttrRefCount")?.properties) as ArrayLike<number> | null;
        const attrData = getArrayProperty(targetCurve.children.find(n => n.name === "KeyAttrDataFloat")?.properties) as ArrayLike<number> | null;

        const KTIME = 46186158000;
        const targetKTime = BigInt(Math.floor(time * KTIME));
        const getT =
        /**
         * 将第 i 个关键帧时间转换为 KTime 整数。
         * @param i 关键帧索引。
         * @returns 关键帧时间（KTime 单位）。
        */
        (i: number): bigint => {
            const val = keyTime[i];
            return typeof val === "bigint" ? val : BigInt(Math.floor(Number(val)));
        };
        const interpolateAngle =
        /**
         * 在 a 与 b 之间按比例 t 插值；旋转通道按最短弧方向处理角度差。
         * @param a 起始值。
         * @param b 结束值。
         * @param t 插值比例（0..1）。
         * @returns 插值结果。
        */
        (a: number, b: number, t: number): number => {
            let diff = b - a;
            if (isRotation) {
                while (diff > 180) diff -= 360;
                while (diff < -180) diff += 360;
            }
            return a + diff * t;
        };
        const flagForKey =
        /**
         * 查询指定关键帧对应的 KeyAttrFlags 标志位。
         * @param keyIndex 关键帧索引。
         * @returns 该关键帧的标志位。
        */
        (keyIndex: number): number => {
            if (!flags || flags.length === 0) return 0x4; // 线性插值
            if (!refCounts || refCounts.length === 0) return Number(flags[Math.min(keyIndex, flags.length - 1)]);
            let acc = 0;
            for (let j = 0; j < flags.length; j++) {
                acc += Math.max(1, Math.floor(Number(refCounts[j] ?? 1)));
                if (keyIndex < acc) return Number(flags[j]);
            }
            return Number(flags[flags.length - 1]);
        };

        const len = Math.min(keyTime.length, keyValue.length);
        if (len === 0) return null;
        if (targetKTime <= getT(0)) return keyValue[0];
        if (targetKTime >= getT(len - 1)) return keyValue[len - 1];

        for (let i = 0; i < len - 1; i++) {
            const ta = getT(i), tb = getT(i + 1);
            if (targetKTime >= ta && targetKTime <= tb) {
                const range = Number(tb - ta);
                const t = range === 0 ? 0 : Number(targetKTime - ta) / range;
                const va = Number(keyValue[i]);
                const vb = Number(keyValue[i + 1]);
                const flag = flagForKey(i);
                if ((flag & 0x0002) !== 0) {
                    // Constant / Step 插值。
                    return va;
                }
                if ((flag & 0x0008) !== 0 && len > 2) {
                    // Cubic：使用邻域割线作为切线近似 Hermite（避免忽略 cubic 标志退化为直线）。
                    const tPrev = i > 0 ? Number(getT(i - 1)) : Number(ta);
                    const tNext = i + 2 < len ? Number(getT(i + 2)) : Number(tb);
                    const vPrev = i > 0 ? Number(keyValue[i - 1]) : va;
                    const vNext = i + 2 < len ? Number(keyValue[i + 2]) : vb;
                    let delta = vb - va;
                    if (isRotation) {
                        while (delta > 180) delta -= 360;
                        while (delta < -180) delta += 360;
                    }
                    const tbMinusTa = Number(tb) - Number(ta);
                    let m0 = range > 0 ? delta / range : 0;
                    let m1 = m0;
                    let customSlope = false;
                    if (attrData && attrData.length >= len * 4) {
                        const r0 = Number(attrData[i * 4]);
                        const l1 = Number(attrData[i * 4 + 1]);
                        if (Number.isFinite(r0) && Number.isFinite(l1)) {
                            m0 = r0; m1 = l1; customSlope = true;
                        }
                    }
                    if (!customSlope && i > 0 && Number(ta) > tPrev) {
                        const dPrev = isRotation ? vPrev - va : vPrev - va;
                        const dNext = delta;
                        // 局部斜率（相邻割线平均，rotation 通道按最短弧处理）
                        let prevDiff = va - vPrev;
                        if (isRotation) { while (prevDiff > 180) prevDiff -= 360; while (prevDiff < -180) prevDiff += 360; }
                        const pSlope = prevDiff / (Number(ta) - tPrev);
                        const nSlope = delta / range;
                        m0 = (pSlope + nSlope) * 0.5 * (range / Math.max(range, 1e-30));
                    }
                    if (!customSlope && i + 2 < len && tNext > Number(tb)) {
                        let nextDiff = vNext - vb;
                        if (isRotation) { while (nextDiff > 180) nextDiff -= 360; while (nextDiff < -180) nextDiff += 360; }
                        const nSlope = nextDiff / (tNext - Number(tb));
                        const cSlope = delta / range;
                        m1 = (cSlope + nSlope) * 0.5;
                    }
                    const t2 = t * t, t3 = t2 * t;
                    const h00 = 2 * t3 - 3 * t2 + 1;
                    const h10 = t3 - 2 * t2 + t;
                    const h01 = -2 * t3 + 3 * t2;
                    const h11 = t3 - t2;
                    let value = h00 * va + h10 * tbMinusTa * m0 + h01 * vb + h11 * tbMinusTa * m1;
                    if (Number.isFinite(value)) return value;
                }
                return interpolateAngle(va, vb, t);
            }
        }
        return keyValue[0];
    }

    /**
     * 解析旧版 FBX 的 Takes 动画数据，并转换为动画片段写入 animationClips。
     * @param takesNode Takes 节点。
     * @param animationClips 用于写入动画片段的字典。
     * @param boneIdToIndex 骨骼 ID 到骨骼索引的映射。
     * @param nodeMap FBX 对象 ID 到节点的映射。
     * @param axisCorrectionMatrix 坐标轴与单位修正矩阵。
     * @param skeletonHierarchy 骨骼父索引列表。
     * @param fps 采样帧率。
    */
    #parseTakes(takesNode: FBXNode, animationClips: { [name: string]: AnimationClip }, boneIdToIndex: Map<string | number, number>, nodeMap: Map<string | number, FBXNode>, axisCorrectionMatrix: Matrix, skeletonHierarchy: number[], fps: number = 24): void {
        const takes = takesNode.children.filter(n => n.name === "Take");
        let synthIdCounter = 0;

        const addSynthNode =
        /**
         * 为 Takes 解析中临时构造的合成节点分配 ID 并登记到节点映射。
         * @param n 合成节点。
         * @returns 新分配的合成节点 ID。
        */
        (n: FBXNode): string => {
            const id = "synth_takes_" + (synthIdCounter++);
            n.properties = [id];
            nodeMap.set(id, n);
            return id;
        };

        for (const take of takes) {
            const takeName = take.properties[0] as string;
            const children = take.children;

            const boneCurves = new Map<number, {
                /** 平移曲线节点。 */
                translation?: FBXNode,
                /** 旋转曲线节点。 */
                rotation?: FBXNode,
                /** 缩放曲线节点。 */
                scaling?: FBXNode }>();
            const animCurveToNode = new Map<string | number, {
                /** 动画曲线所属节点 ID。 */
                nodeId: string | number,
                /** 曲线通道选择器。 */
                channel: string }>();

            // 收集所有关键帧时间以计算实际动画时长
            let maxKeyTime = 0;
            let minKeyTime = Infinity;

            const modelNodes = children.filter(n => n.name === "Model");

            for (const modelAnim of modelNodes) {
                let modelName = modelAnim.properties[0] as string;
                
                let targetBoneIdx = -1;
                if (boneIdToIndex.has(modelName)) {
                    targetBoneIdx = boneIdToIndex.get(modelName)!;
                } else {
                    for (const [bid, bidx] of boneIdToIndex) {
                        const node = nodeMap.get(bid);
                        if (node && (node.name === modelName || node.properties[1] === modelName || (String(node.properties[1]).endsWith("::" + modelName)))) {
                            targetBoneIdx = bidx;
                            break;
                        }
                        if (String(bid) === "Model::" + modelName) {
                             targetBoneIdx = bidx;
                             break;
                        }
                    }
                }

                if (targetBoneIdx === -1) continue;

                const curves: {
                    /** 合成后的平移曲线节点。 */
                    translation?: FBXNode,
                    /** 合成后的旋转曲线节点。 */
                    rotation?: FBXNode,
                    /** 合成后的缩放曲线节点。 */
                    scaling?: FBXNode } = {};

                const channels = modelAnim.children.filter(n => n.name === "Channel");
                for (const chan of channels) {
                    const chanName = chan.properties[0] as string; 
                    if (chanName === "Transform") {
                        const subChans = chan.children.filter(n => n.name === "Channel");
                        for (const sub of subChans) {
                            const type = sub.properties[0] as string; 

                            const curveNode: FBXNode = { name: "AnimationCurveNode", properties: [], children: [] };
                            const cnId = addSynthNode(curveNode);

                            const axisChans = sub.children.filter(n => n.name === "Channel");
                            for (const axis of axisChans) {
                                const axisName = axis.properties[0] as string; 
                                const keyDataNode = axis.children.find(n => n.name === "Key");
                                if (!keyDataNode) continue;

                                // 同时兼容 ASCII 与二进制 FBX 的 Key 数据格式
                                // 在 ASCII FBX 中，props[0] 可能是 "*N"（数量字符串），实际数组位于 props[1]
                                // 在二进制 FBX 6100 中，Key 属性直接按独立数值存储
                                let rawData: any[] = keyDataNode.properties;
                                if (rawData.length > 0 && typeof rawData[0] === 'string' && (rawData[0] as string).startsWith('*')) {
                                    rawData = Array.isArray(rawData[1]) ? rawData[1] : rawData.slice(1);
                                } else if (rawData.length === 1 && Array.isArray(rawData[0])) {
                                    rawData = rawData[0];
                                }
                                const times: number[] = [];
                                const values: number[] = [];

                                // 判断是否为二进制 FBX 6100 格式（首个元素为 bigint）
                                const isBinary6100 = rawData.length > 0 && typeof rawData[0] === 'bigint';
                                
                                if (isBinary6100) {
                                    // 二进制 FBX 6100 格式：关键帧以 bigint 时间开头，随后是数值
                                    // 结构长度不固定（每帧 9～10 个元素），因此用 bigint 作为标记
                                    for (let k = 0; k < rawData.length; k++) {
                                        if (typeof rawData[k] === 'bigint' && typeof rawData[k + 1] === 'number') {
                                            times.push(Number(rawData[k]));
                                            values.push(rawData[k + 1]);
                                        }
                                    }
                                } else {
                                    // ASCII FBX 6.x 格式
                                    // Key 格式：time、value、interpolation、tangentMode，以及可选的额外切线数据
                                    // interpolation 为单字符：U=User，L=Linear，C=Cubic，S=Step
                                    // 注意："n" 与 "a" 是切线标志，不是插值类型
                                    const validInterpTypes = new Set(["U", "L", "C", "S"]);
                                    
                                    let k = 0;
                                    while (k < rawData.length) {
                                        const t = rawData[k];
                                        const v = rawData[k + 1];
                                        const interp = rawData[k + 2];
                                        const tNum = typeof t === 'bigint' ? Number(t) : t;
                                        const vNum = typeof v === 'bigint' ? Number(v) : v;
                                        
                                        // 有效关键帧：时间为非负整数、值为数字且 interp 为合法类型
                                        if (typeof tNum === 'number' && 
                                            Number.isInteger(tNum) && 
                                            tNum >= 0 &&
                                            typeof vNum === 'number' &&
                                            typeof interp === 'string' &&
                                            validInterpTypes.has(interp)) {
                                            times.push(tNum);
                                            values.push(vNum);
                                        }
                                        
                                        // 跳过前三个元素（时间、值、插值类型）
                                        k += 3;
                                        
                                        // 向前扫描，定位下一个关键帧的起点
                                        while (k < rawData.length) {
                                            const potentialTime = rawData[k];
                                            const potentialValue = rawData[k + 1];
                                            const potentialInterp = rawData[k + 2];
                                            
                                            const potentialTimeNum = typeof potentialTime === 'bigint' ? Number(potentialTime) : potentialTime;
                                            
                                            // 判断此处是否像关键帧起点：
                                            // 1. 时间必须为非负整数
                                            // 2. 值必须为数字
                                            // 3. 第三个元素必须为合法插值类型
                                            // 4. 时间必须不小于上一个已记录时间（关键帧按时间递增）
                                            const isKeyframeStart = 
                                                typeof potentialTimeNum === 'number' &&
                                                Number.isInteger(potentialTimeNum) &&
                                                potentialTimeNum >= 0 &&
                                                (times.length === 0 || potentialTimeNum >= times[times.length - 1]) &&
                                                typeof potentialValue === 'number' &&
                                                typeof potentialInterp === 'string' &&
                                                validInterpTypes.has(potentialInterp);
                                            
                                            if (isKeyframeStart) {
                                                break;
                                            }
                                            k++;
                                        }
                                    }
                                }

                                if (times.length === 0) continue;

                                // 更新关键帧时间范围
                                const firstTime = times[0];
                                const lastTime = times[times.length - 1];
                                if (firstTime < minKeyTime) minKeyTime = firstTime;
                                if (lastTime > maxKeyTime) maxKeyTime = lastTime;

                                const curve: FBXNode = { name: "AnimationCurve", properties: [], children: [] };
                                const kTimeNode: FBXNode = { name: "KeyTime", properties: [times], children: [] };
                                const kValNode: FBXNode = { name: "KeyValueFloat", properties: [values], children: [] };
                                curve.children.push(kTimeNode, kValNode);

                                const cId = addSynthNode(curve);
                                const selector = "d|" + axisName;
                                animCurveToNode.set(cId, { nodeId: cnId, channel: selector });
                            }

                            if (type === "T") curves.translation = curveNode;
                            if (type === "R") curves.rotation = curveNode;
                            if (type === "S") curves.scaling = curveNode;
                        }
                    }
                }

                if (curves.translation || curves.rotation || curves.scaling) {
                    boneCurves.set(targetBoneIdx, curves);
                }
            }

            if (boneCurves.size > 0) {
                const KTIME = 46186158000;
                let localStart = 0;
                let localEnd = 46186158000;
                const localTimeNode = take.children.find(n => n.name === "LocalTime");
                if (localTimeNode && localTimeNode.properties.length >= 2) {
                    const st = Number(localTimeNode.properties[0]);
                    const en = Number(localTimeNode.properties[1]);
                    if (Number.isFinite(st)) localStart = st;
                    if (Number.isFinite(en)) localEnd = en;
                }
                const startK = minKeyTime !== Infinity ? minKeyTime : localStart;
                const endK = maxKeyTime > 0 ? maxKeyTime : localEnd;
                let durationSec = (endK - startK) / KTIME;
                if (durationSec <= 0) durationSec = 1.0;
                const startSec = startK / KTIME;

                // 收集默认值
                const boneDefaults = new Map<number, FBXTransformProperties>();
                for(const [boneId, boneIdx] of boneIdToIndex) {
                    if (nodeMap.has(boneId)) {
                        const node = nodeMap.get(boneId)!;
                        const tf = this.#getNodeTransformProperties(node);
                        boneDefaults.set(boneIdx, tf);
                    }
                }

                const clip = this.#sampleAnimation(takeName, durationSec, boneCurves, nodeMap, animCurveToNode, boneDefaults, fps, startSec);
                
                // 如有需要，也为根骨骼应用轴修正（旧路径同样需要）
                if (clip && clip.keyframes) {
                     for (const kf of clip.keyframes) {
                         // 判断是否为根骨骼
                         const pIdx = skeletonHierarchy[kf.boneIndex];
                         if (pIdx === -1) {
                             // 对变换应用修正
                             let mat: Matrix | null = null;
                             const t = kf.transform as any;
                             
                             if (t instanceof Matrix) {
                                mat = t;
                             } else if (t.length >= 16) {
                                 mat = new Matrix(
                                     t[0], t[1], t[2], t[3],
                                     t[4], t[5], t[6], t[7],
                                     t[8], t[9], t[10], t[11],
                                     t[12], t[13], t[14], t[15]
                                 );
                                 if(!mat) console.warn("矩阵创建失败");
                             } else if (t.values) {
                                 const m = t.values;
                                 mat = new Matrix(
                                    m[0], m[1], m[2], m[3],
                                    m[4], m[5], m[6], m[7],
                                    m[8], m[9], m[10], m[11],
                                    m[12], m[13], m[14], m[15]
                                 );
                             }

                             if (mat) {
                                 const newMat = Matrix.multiply(mat, axisCorrectionMatrix);
                                 kf.transform = (newMat as any).values ? (newMat as any).values : newMat;
                             }
                         }
                     }
                }

                animationClips[takeName] = clip;
            }
        }
    }
}
