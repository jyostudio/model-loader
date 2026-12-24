/**
 * 纯 TypeScript 解码器，用于处理 EXT_meshopt_compression 使用的
 * meshoptimizer 位流（属性流、三角形索引流和索引序列，以及
 * octahedral/quaternion/exponential/color 滤镜）。
 *
 * 算法移植自 MIT 许可的 meshoptimizer 参考解码器
 * （Copyright (c) 2016-2026 Arseny Kapoulkine；详见 THIRD_PARTY_NOTICES.md），
 * 并加入严格的边界与溢出校验，使截断或格式错误的位流抛出明确的 Error，
 * 而不会越界读取。
 */

/** EXT_meshopt_compression 支持的位流模式。 */
export type MeshoptMode = "ATTRIBUTES" | "TRIANGLES" | "INDICES";
/** 属性流支持的后处理滤镜名称。 */
export type MeshoptFilter = "NONE" | "OCTAHEDRAL" | "QUATERNION" | "EXPONENTIAL" | "COLOR";

const VALID_MODES = new Set<string>(["ATTRIBUTES", "TRIANGLES", "INDICES"]);
const VALID_FILTERS = new Set<string>(["NONE", "OCTAHEDRAL", "QUATERNION", "EXPONENTIAL", "COLOR"]);

/**
 * 抛出带 GLTFLoader meshopt 前缀的解码错误。
 * @param message 具体错误原因
 * @returns 永不返回，调用总会抛出异常
 */
function fail(message: string): never {
    throw new Error(`GLTFLoader meshopt: ${message}`);
}

/**
 * 判断值是否为大于零的安全整数。
 * @param value 要检查的值
 * @returns 是正安全整数时返回 true，否则返回 false
 */
function isSafePositiveInt(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * 从位流中读取一个字节，并在读取前校验偏移边界。
 * @param source 压缩位流字节
 * @param offset 要读取的字节偏移
 * @param limit 当前可读取区域的结束偏移（不含）
 * @param what 读取位置的用途说明，用于构造错误消息
 * @returns 读取到的字节值
 */
function readByte(source: Uint8Array, offset: number, limit: number, what: string): number {
    if (offset < 0 || offset >= limit) {
        fail(`数据截断或越界（读取 ${what}，偏移 ${offset}，可用上限 ${limit}）`);
    }
    return source[offset];
}

/**
 * 校验位流切片范围安全且未超出可用上限。
 * @param offset 切片起始偏移
 * @param length 切片字节长度
 * @param limit 可用区域的结束偏移（不含）
 * @param what 被校验区域的用途说明，用于构造错误消息
 * @returns 无返回值；范围非法时抛出错误
 */
function ensureRange(offset: number, length: number, limit: number, what: string): void {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        offset < 0 || length < 0 || offset + length > limit) {
        fail(`数据截断或越界（${what}：需要 [${offset}, ${offset + length})，可用上限 ${limit}）`);
    }
}

/** 描述一次 EXT_meshopt_compression bufferView 解码请求。 */
export interface MeshoptDecodeRequest {
    /** 位流模式：ATTRIBUTES、TRIANGLES 或 INDICES。 */
    mode: string;
    /** 要解码的索引或元素数量。 */
    count: number;
    /** 每个元素占用的字节数。 */
    byteStride: number;
    /** 可选的后处理滤镜名称；省略时视为 NONE。 */
    filter?: string;
}

/**
 * 在解码前校验扩展层面的模式、滤镜、字节跨度与数量组合。
 * @param request 待校验的解码请求
 * @returns 校验通过后的位流模式
 */
export function validateMeshoptRequest(request: MeshoptDecodeRequest): MeshoptMode {
    const { count, byteStride, mode } = request;
    const filter = request.filter === undefined ? "NONE" : request.filter;
    if (!isSafePositiveInt(count)) fail(`count 必须为正整数，实际 ${String(count)}`);
    if (!isSafePositiveInt(byteStride)) fail(`byteStride 必须为正整数，实际 ${String(byteStride)}`);
    if (!VALID_MODES.has(mode)) {
        fail(`不支持的 mode "${String(mode)}"（EXT_meshopt_compression 支持 ATTRIBUTES/TRIANGLES/INDICES；QUADS 并非该扩展定义的位流模式）`);
    }
    if (!VALID_FILTERS.has(filter)) {
        fail(`不支持的 filter "${String(filter)}"（支持 NONE/OCTAHEDRAL/QUATERNION/EXPONENTIAL/COLOR）`);
    }
    if (mode === "ATTRIBUTES") {
        if (byteStride % 4 !== 0 || byteStride > 256) {
            fail(`ATTRIBUTES byteStride=${byteStride} 非法（必须为 4 的倍数且 <= 256）`);
        }
        if (filter === "OCTAHEDRAL" && byteStride !== 4 && byteStride !== 8) {
            fail(`OCTAHEDRAL 要求 byteStride 为 4 或 8，实际 ${byteStride}`);
        }
        if (filter === "QUATERNION" && byteStride !== 8) {
            fail(`QUATERNION 要求 byteStride=8，实际 ${byteStride}`);
        }
        if (filter === "EXPONENTIAL" && byteStride % 4 !== 0) {
            fail(`EXPONENTIAL 要求 byteStride 为 4 的倍数，实际 ${byteStride}`);
        }
        if (filter === "COLOR" && byteStride !== 4 && byteStride !== 8) {
            fail(`COLOR 要求 byteStride 为 4 或 8，实际 ${byteStride}`);
        }
    } else {
        if (byteStride !== 2 && byteStride !== 4) {
            fail(`${mode} 要求 byteStride 为 2 或 4，实际 ${byteStride}`);
        }
        if (filter !== "NONE") {
            fail(`${mode} 不支持 filter="${filter}"（仅支持 NONE）`);
        }
        if (mode === "TRIANGLES" && count % 3 !== 0) {
            fail(`TRIANGLES count=${count} 必须为 3 的倍数`);
        }
    }
    if (!Number.isSafeInteger(count * byteStride)) fail("解码字节数溢出");
    return mode as MeshoptMode;
}

/**
 * 将 zigzag 编码的无符号整数还原为有符号整数。
 * @param v 采用 zigzag 编码的数值
 * @returns 还原后的有符号整数
 */
function dezig(v: number): number {
    return (v >>> 1) ^ -(v & 1);
}

/** 用于回溯引用的环形先进先出索引缓冲区。 */
interface TypedFifo {
    /** 以 2 的幂为长度的索引环形缓冲区。 */
    values: Uint32Array;
    /** 下一次写入的槽位索引。 */
    offset: number;
    /** 缓冲区中当前可回读的有效元素数量。 */
    filled: number;
}

/**
 * 从环形 FIFO 中按相对队尾的距离回读已写入的索引。
 * @param fifo 要读取的环形 FIFO
 * @param back 相对最新元素的回退距离（0 表示最近写入的元素）
 * @param what FIFO 的用途说明，用于构造错误消息
 * @returns 回读到的索引值
 */
function readFifo(fifo: TypedFifo, back: number, what: string): number {
    if (!Number.isSafeInteger(back) || back < 0 || back >= fifo.values.length || back >= fifo.filled) {
        fail(`索引流引用了未初始化的 ${what}（back=${back}，已填充 ${fifo.filled}）`);
    }
    return fifo.values[(fifo.offset - 1 - back) & (fifo.values.length - 1)];
}

/**
 * 将一个索引写入环形 FIFO，并在缓冲区未满时增加有效元素计数。
 * @param fifo 要写入的环形 FIFO
 * @param value 要写入的无符号索引值
 * @returns 无返回值
 */
function pushFifo(fifo: TypedFifo, value: number): void {
    fifo.values[fifo.offset] = value >>> 0;
    fifo.offset = (fifo.offset + 1) & (fifo.values.length - 1);
    if (fifo.filled < fifo.values.length) fifo.filled++;
}

/**
 * 对属性流滤镜名称做防御性校验，拒绝规范之外的值。
 * @param filter 待校验的滤镜名称
 * @returns 无返回值；滤镜名称非法时抛出错误
 */
function parseVertexFilter(filter: MeshoptFilter): void {
    // 滤镜名称已在 validateMeshoptRequest 中校验，此处再次做防御性检查。
    if (filter !== "NONE" && filter !== "OCTAHEDRAL" && filter !== "QUATERNION" &&
        filter !== "EXPONENTIAL" && filter !== "COLOR") {
        fail(`不支持的 filter "${String(filter)}"`);
    }
}

/**
 * 解码 ATTRIBUTES 模式的属性位流，并按滤镜还原顶点属性数据。
 * @param source 压缩后的 ATTRIBUTES 位流
 * @param count 顶点或属性元素数量
 * @param byteStride 每个元素占用的字节数
 * @param filter 要应用的后处理滤镜
 * @returns 解码后的连续属性字节
 */
function decodeVertexBuffer(source: Uint8Array, count: number, byteStride: number, filter: MeshoptFilter): Uint8Array {
    if (source.length < 1) fail("ATTRIBUTES 数据为空（缺少头字节）");
    const header = source[0];
    if (header !== 0xa0 && header !== 0xa1) {
        fail(`ATTRIBUTES 头字节非法: 0x${header.toString(16)}（期望 0xa0 或 0xa1）`);
    }
    const version = header & 0x0f;

    const maxBlockElements = Math.min((0x2000 / byteStride) & ~0x000f, 0x100);
    if (maxBlockElements < 16) fail(`byteStride=${byteStride} 导致块大小非法`);
    const deltas = new Uint8Array(maxBlockElements * byteStride);

    const tailSize = version === 0 ? byteStride : byteStride + byteStride / 4;
    const tailPadded = Math.max(tailSize, version === 0 ? 32 : 24);
    if (source.length < 1 + tailPadded) {
        fail(`ATTRIBUTES 数据截断（长度 ${source.length}，至少需要 ${1 + tailPadded}）`);
    }
    const bodyEnd = source.length - tailPadded;
    const tailDataOffs = source.length - tailSize;
    const tempData = source.slice(tailDataOffs, tailDataOffs + byteStride);
    const channels = version === 0
        ? null
        : source.slice(tailDataOffs + byteStride, tailDataOffs + tailSize);

    const target = new Uint8Array(count * byteStride);
    const headerModes = [
        [0, 2, 4, 8],
        [0, 1, 2, 4],
        [1, 2, 4, 8]
    ];
    let srcOffs = 1;

    for (let dstElemBase = 0; dstElemBase < count; dstElemBase += maxBlockElements) {
        const attrBlockElementCount = Math.min(count - dstElemBase, maxBlockElements);
        const groupCount = ((attrBlockElementCount + 0x0f) & ~0x0f) >>> 4;
        const headerByteCount = ((groupCount + 0x03) & ~0x03) >>> 2;

        let controlBitsOffs = -1;
        if (version === 1) {
            const controlBytes = byteStride / 4;
            ensureRange(srcOffs, controlBytes, bodyEnd, "块控制位");
            controlBitsOffs = srcOffs;
            srcOffs += controlBytes;
        }

        deltas.fill(0);

        for (let byte = 0; byte < byteStride; byte++) {
            const deltaBase = byte * attrBlockElementCount;
            const controlMode = version === 0
                ? 0
                : (readByte(source, controlBitsOffs + (byte >>> 2), bodyEnd, "块控制字节") >>> ((byte & 0x03) << 1)) & 0x03;

            if (controlMode === 2) {
                continue;
            }
            if (controlMode === 3) {
                ensureRange(srcOffs, attrBlockElementCount, bodyEnd, "未压缩属性字节增量");
                deltas.set(source.subarray(srcOffs, srcOffs + attrBlockElementCount), deltaBase);
                srcOffs += attrBlockElementCount;
                continue;
            }

            ensureRange(srcOffs, headerByteCount, bodyEnd, "组头位");
            const headerBitsOffs = srcOffs;
            srcOffs += headerByteCount;

            for (let group = 0; group < groupCount; group++) {
                const headerByte = readByte(source, headerBitsOffs + (group >>> 2), headerBitsOffs + headerByteCount, "组头字节");
                const mode = (headerByte >>> ((group & 0x03) << 1)) & 0x03;
                const modeBits = headerModes[version === 0 ? 0 : controlMode + 1][mode];
                const deltaOffs = deltaBase + (group << 4);

                if (modeBits === 0) {
                    // 所有增量均为零，无需从位流读取数据。
                } else if (modeBits === 1) {
                    ensureRange(srcOffs, 2, bodyEnd, "1 位哨兵块头");
                    const srcBase = srcOffs;
                    srcOffs += 2;
                    for (let m = 0; m < 16; m++) {
                        let delta = (source[srcBase + (m >>> 3)] >>> (m & 0x07)) & 0x01;
                        if (delta === 1) delta = readByte(source, srcOffs++, bodyEnd, "1 位哨兵增量");
                        deltas[deltaOffs + m] = delta;
                    }
                } else if (modeBits === 2) {
                    ensureRange(srcOffs, 4, bodyEnd, "2 位哨兵块头");
                    const srcBase = srcOffs;
                    srcOffs += 4;
                    for (let m = 0; m < 16; m++) {
                        let delta = (source[srcBase + (m >>> 2)] >>> (6 - ((m & 0x03) << 1))) & 0x03;
                        if (delta === 3) delta = readByte(source, srcOffs++, bodyEnd, "2 位哨兵增量");
                        deltas[deltaOffs + m] = delta;
                    }
                } else if (modeBits === 4) {
                    ensureRange(srcOffs, 8, bodyEnd, "4 位哨兵块头");
                    const srcBase = srcOffs;
                    srcOffs += 8;
                    for (let m = 0; m < 16; m++) {
                        let delta = (source[srcBase + (m >>> 1)] >>> (4 - ((m & 0x01) << 2))) & 0x0f;
                        if (delta === 0x0f) delta = readByte(source, srcOffs++, bodyEnd, "4 位哨兵增量");
                        deltas[deltaOffs + m] = delta;
                    }
                } else {
                    ensureRange(srcOffs, 16, bodyEnd, "原样存储的 16 字节增量块");
                    deltas.set(source.subarray(srcOffs, srcOffs + 16), deltaOffs);
                    srcOffs += 16;
                }
            }
        }

        for (let elem = 0; elem < attrBlockElementCount; elem++) {
            const dstElem = dstElemBase + elem;
            for (let byteGroup = 0; byteGroup < byteStride; byteGroup += 4) {
                const channelMode = version === 0 ? 0 : channels![byteGroup >>> 2] & 0x03;
                if (channelMode === 3) fail(`非法 channel mode 3（byteGroup=${byteGroup}）`);

                if (channelMode === 0) {
                    for (let byte = byteGroup; byte < byteGroup + 4; byte++) {
                        const delta = dezig(deltas[byte * attrBlockElementCount + elem]);
                        const temp = (tempData[byte] + delta) & 0xff;
                        target[dstElem * byteStride + byte] = temp;
                        tempData[byte] = temp;
                    }
                } else if (channelMode === 1) {
                    for (let byte = byteGroup; byte < byteGroup + 4; byte += 2) {
                        const delta = dezig(
                            deltas[byte * attrBlockElementCount + elem] +
                            (deltas[(byte + 1) * attrBlockElementCount + elem] << 8)
                        );
                        let temp = tempData[byte] + (tempData[byte + 1] << 8);
                        temp = (temp + delta) & 0xffff;
                        const dstOffs = dstElem * byteStride + byte;
                        target[dstOffs] = tempData[byte] = temp & 0xff;
                        target[dstOffs + 1] = tempData[byte + 1] = temp >>> 8;
                    }
                } else {
                    const byte = byteGroup;
                    const delta =
                        deltas[byte * attrBlockElementCount + elem] +
                        (deltas[(byte + 1) * attrBlockElementCount + elem] << 8) +
                        (deltas[(byte + 2) * attrBlockElementCount + elem] << 16) +
                        (deltas[(byte + 3) * attrBlockElementCount + elem] << 24);
                    let temp =
                        tempData[byte] +
                        (tempData[byte + 1] << 8) +
                        (tempData[byte + 2] << 16) +
                        (tempData[byte + 3] << 24);
                    const rot = channels![byteGroup >>> 2] >>> 4;
                    temp = temp ^ ((delta >>> rot) | (delta << (32 - rot)));
                    const dstOffs = dstElem * byteStride + byte;
                    target[dstOffs] = tempData[byte] = temp & 0xff;
                    target[dstOffs + 1] = tempData[byte + 1] = (temp >>> 8) & 0xff;
                    target[dstOffs + 2] = tempData[byte + 2] = (temp >>> 16) & 0xff;
                    target[dstOffs + 3] = tempData[byte + 3] = temp >>> 24;
                }
            }
        }
    }

    if (srcOffs !== bodyEnd) {
        fail(`ATTRIBUTES 数据长度不符（解析到 ${srcOffs}，期望 ${bodyEnd}；尾部填充 ${tailPadded}）`);
    }

    if (filter === "OCTAHEDRAL") {
        const dst = byteStride === 4
            ? new Int8Array(target.buffer, target.byteOffset, count * 4)
            : new Int16Array(target.buffer, target.byteOffset, count * 4);
        const maxInt = byteStride === 4 ? 127 : 32767;
        for (let i = 0; i < count * 4; i += 4) {
            let x = dst[i + 0];
            let y = dst[i + 1];
            const one = dst[i + 2];
            x /= one;
            y /= one;
            const z = 1.0 - Math.abs(x) - Math.abs(y);
            const t = Math.max(-z, 0.0);
            x -= x >= 0 ? t : -t;
            y -= y >= 0 ? t : -t;
            const h = maxInt / Math.sqrt(x * x + y * y + z * z);
            dst[i + 0] = Math.round(x * h);
            dst[i + 1] = Math.round(y * h);
            dst[i + 2] = Math.round(z * h);
        }
    } else if (filter === "QUATERNION") {
        const dst = new Int16Array(target.buffer, target.byteOffset, count * 4);
        for (let i = 0; i < count * 4; i += 4) {
            const inputW = dst[i + 3];
            const maxComponent = inputW & 0x03;
            const s = Math.SQRT1_2 / (inputW | 0x03);
            let x = dst[i + 0] * s;
            let y = dst[i + 1] * s;
            const z = dst[i + 2] * s;
            const w = Math.sqrt(Math.max(0.0, 1.0 - x * x - y * y - z * z));
            // 参考实现会原地修改 dst；这里在覆盖前先保存 x/y/z/w，避免后续计算读取到已更新的分量。
            dst[i + ((maxComponent + 1) % 4)] = Math.round(x * 32767);
            dst[i + ((maxComponent + 2) % 4)] = Math.round(y * 32767);
            dst[i + ((maxComponent + 3) % 4)] = Math.round(z * 32767);
            dst[i + ((maxComponent + 0) % 4)] = Math.round(w * 32767);
        }
    } else if (filter === "EXPONENTIAL") {
        const expBits = new Uint32Array(1);
        const expFloat = new Float32Array(expBits.buffer);
        const src = new Int32Array(target.buffer, target.byteOffset, count * (byteStride / 4));
        const dst = new Float32Array(target.buffer, target.byteOffset, count * (byteStride / 4));
        for (let i = 0; i < dst.length; i++) {
            const v = src[i];
            const exp = v >> 24;
            const mantissa = (v << 8) >> 8;
            expBits[0] = (exp + 127) << 23;
            dst[i] = expFloat[0] * mantissa;
        }
    } else if (filter === "COLOR") {
        const maxInt = (1 << (byteStride * 2)) - 1;
        const data = byteStride === 4
            ? new Uint8Array(target.buffer, target.byteOffset, count * 4)
            : new Uint16Array(target.buffer, target.byteOffset, count * 4);
        const dataSigned = byteStride === 4
            ? new Int8Array(target.buffer, target.byteOffset, count * 4)
            : new Int16Array(target.buffer, target.byteOffset, count * 4);
        for (let i = 0; i < count * 4; i += 4) {
            const y = data[i + 0];
            const co = dataSigned[i + 1];
            const cg = dataSigned[i + 2];
            const alphaInput = data[i + 3];
            const alphaBit = 31 - Math.clz32(alphaInput);
            const as = (1 << (alphaBit + 1)) - 1;
            const r = y + co - cg;
            const g = y + cg;
            const b = y - co - cg;
            let a = alphaInput & (as >> 1);
            a = (a << 1) | (a & 1);
            const ss = maxInt / as;
            data[i + 0] = Math.round(r * ss);
            data[i + 1] = Math.round(g * ss);
            data[i + 2] = Math.round(b * ss);
            data[i + 3] = Math.round(a * ss);
        }
    }
    return target;
}

/**
 * 校验解码出的索引为非负整数，并落在指定字节宽度可表示的范围内。
 * @param value 要校验的索引值
 * @param byteStride 索引的输出字节宽度（2 或 4）
 * @returns 校验通过的索引值
 */
function checkIndex(value: number, byteStride: number): number {
    if (!Number.isInteger(value) || value < 0 || (byteStride === 2 ? value > 0xffff : value > 0xffffffff)) {
        fail(`解码得到非法索引 ${value}（byteStride=${byteStride}）`);
    }
    return value;
}

/**
 * 从指定游标开始读取一个 LEB128 编码的无符号整数，并原地推进游标。
 * @param source 压缩位流字节
 * @param cursor 读取游标，其中的 offset 会在读取后更新
 * @param limit 当前可读取区域的结束偏移（不含）
 * @returns 解码得到的 32 位无符号整数
 */
function readLEB128(
    source: Uint8Array,
    cursor: {
        /** 当前读取偏移；函数完成读取后会原地推进该值。 */
        offset: number;
    },
    limit: number
): number {
    let n = 0;
    for (let i = 0; ; i += 7) {
        if (i > 28) fail("LEB128 过长/溢出");
        const b = readByte(source, cursor.offset, limit, "LEB128");
        cursor.offset++;
        n |= (b & 0x7f) << i;
        if (b < 0x80) return n >>> 0;
    }
}

/**
 * 解码 TRIANGLES 模式的三角形索引位流。
 * @param source 压缩后的 TRIANGLES 位流
 * @param count 要输出的索引数量（必须为 3 的倍数）
 * @param byteStride 每个索引的输出字节宽度（2 或 4）
 * @returns 按小端序排列的三角形索引字节
 */
function decodeIndexBuffer(source: Uint8Array, count: number, byteStride: number): Uint8Array {
    if (source.length < 1 || source[0] !== 0xe1) {
        fail(`TRIANGLES 头字节非法: ${source.length ? "0x" + source[0].toString(16) : "空"}（期望 0xe1）`);
    }
    if (count % 3 !== 0) fail(`TRIANGLES count=${count} 必须为 3 的倍数`);
    if (byteStride !== 2 && byteStride !== 4) fail(`TRIANGLES byteStride 必须为 2 或 4`);
    const triCount = count / 3;
    if (source.length < 1 + triCount + 16) {
        fail(`TRIANGLES 数据截断（长度 ${source.length}，至少需要 ${1 + triCount + 16}）`);
    }
    const codeOffsStart = 1;
    const dataLimit = source.length - 16;
    let codeOffs = codeOffsStart;
    const cursor = { offset: codeOffsStart + triCount };
    const codeauxOffs = dataLimit;

    if (cursor.offset > codeauxOffs) fail("TRIANGLES 编码表与辅助表重叠");

    const target = new Uint8Array(count * byteStride);
    const dv = new DataView(target.buffer, target.byteOffset, target.byteLength);
    const edgeFifo: TypedFifo = { values: new Uint32Array(32), offset: 0, filled: 0 };
    const vertexFifo: TypedFifo = { values: new Uint32Array(16), offset: 0, filled: 0 };

    let next = 0;
    let last = 0;
    let dstIndex = 0;

    const readLEB =
        /**
         * 从当前三角形编码游标读取一个 LEB128 索引增量。
         * @returns 读取到的 32 位无符号整数
         */
        (): number => readLEB128(source, cursor, dataLimit);

    const emit =
        /**
         * 校验三角形的三个顶点索引，将其按小端序写入目标缓冲并推进输出位置。
         * @param a 第一个顶点索引
         * @param b 第二个顶点索引
         * @param c 第三个顶点索引
         * @returns 无返回值
         */
        (a: number, b: number, c: number): void => {
            if (!Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c)) fail("索引流产生非整数索引");
            checkIndex(a, byteStride);
            checkIndex(b, byteStride);
            checkIndex(c, byteStride);
            if (byteStride === 2) {
                dv.setUint16(dstIndex * 2, a, true);
                dv.setUint16((dstIndex + 1) * 2, b, true);
                dv.setUint16((dstIndex + 2) * 2, c, true);
            } else {
                dv.setUint32(dstIndex * 4, a >>> 0, true);
                dv.setUint32((dstIndex + 1) * 4, b >>> 0, true);
                dv.setUint32((dstIndex + 2) * 4, c >>> 0, true);
            }
            dstIndex += 3;
        };

    for (let i = 0; i < triCount; i++) {
        const code = readByte(source, codeOffs++, codeOffsStart + triCount, "三角形代码字节");
        const b0 = code >>> 4;
        const b1 = code & 0x0f;

        if (b0 < 0x0f) {
            const a = readFifo(edgeFifo, b0 << 1, "边 FIFO");
            const b = readFifo(edgeFifo, (b0 << 1) + 1, "边 FIFO");
            let c: number;
            if (b1 === 0x00) {
                c = next++;
                pushFifo(vertexFifo, c);
            } else if (b1 < 0x0d) {
                c = readFifo(vertexFifo, b1, "顶点 FIFO");
            } else if (b1 === 0x0d) {
                c = --last;
                pushFifo(vertexFifo, c);
            } else if (b1 === 0x0e) {
                c = ++last;
                pushFifo(vertexFifo, c);
            } else {
                c = last += dezig(readLEB());
                pushFifo(vertexFifo, c);
            }
            pushFifo(edgeFifo, b);
            pushFifo(edgeFifo, c);
            pushFifo(edgeFifo, c);
            pushFifo(edgeFifo, a);
            emit(a, b, c);
        } else {
            let a: number;
            let b: number;
            let c: number;
            if (b1 < 0x0e) {
                const e = readByte(source, codeauxOffs + b1, source.length, "codeaux 表");
                const z = e >>> 4;
                const w = e & 0x0f;
                a = next++;
                if (z === 0x00) b = next++;
                else b = readFifo(vertexFifo, z - 1, "顶点 FIFO");
                if (w === 0x00) c = next++;
                else c = readFifo(vertexFifo, w - 1, "顶点 FIFO");
                pushFifo(vertexFifo, a);
                if (z === 0x00) pushFifo(vertexFifo, b);
                if (w === 0x00) pushFifo(vertexFifo, c);
            } else {
                const e = readByte(source, cursor.offset++, dataLimit, "aux 字节");
                if (e === 0x00) next = 0;
                const z = e >>> 4;
                const w = e & 0x0f;
                if (b1 === 0x0e) a = next++;
                else a = last += dezig(readLEB());
                if (z === 0x00) b = next++;
                else if (z === 0x0f) b = last += dezig(readLEB());
                else b = readFifo(vertexFifo, z - 1, "顶点 FIFO");
                if (w === 0x00) c = next++;
                else if (w === 0x0f) c = last += dezig(readLEB());
                else c = readFifo(vertexFifo, w - 1, "顶点 FIFO");
                pushFifo(vertexFifo, a);
                if (z === 0x00 || z === 0x0f) pushFifo(vertexFifo, b);
                if (w === 0x00 || w === 0x0f) pushFifo(vertexFifo, c);
            }
            pushFifo(edgeFifo, a);
            pushFifo(edgeFifo, b);
            pushFifo(edgeFifo, b);
            pushFifo(edgeFifo, c);
            pushFifo(edgeFifo, c);
            pushFifo(edgeFifo, a);
            emit(a, b, c);
        }
    }
    if (cursor.offset > codeauxOffs) fail("TRIANGLES 数据区越过 codeaux 表");
    if (dstIndex !== count) fail("TRIANGLES 输出索引数量不符");
    return target;
}

/**
 * 解码 INDICES 模式的索引序列位流。
 * @param source 压缩后的 INDICES 位流
 * @param count 要解码的索引数量
 * @param byteStride 每个索引的输出字节宽度（2 或 4）
 * @returns 按小端序排列的索引字节
 */
function decodeIndexSequence(source: Uint8Array, count: number, byteStride: number): Uint8Array {
    if (source.length < 1 || source[0] !== 0xd1) {
        fail(`INDICES 头字节非法: ${source.length ? "0x" + source[0].toString(16) : "空"}（期望 0xd1）`);
    }
    if (byteStride !== 2 && byteStride !== 4) fail(`INDICES byteStride 必须为 2 或 4`);
    const target = new Uint8Array(count * byteStride);
    const dv = new DataView(target.buffer, target.byteOffset, target.byteLength);
    const cursor = { offset: 1 };
    const last = [0, 0];
    for (let i = 0; i < count; i++) {
        const v = readLEB128(source, cursor, source.length);
        const b = v & 0x01;
        const delta = dezig(v >>> 1);
        const value = last[b] + delta;
        last[b] = value;
        checkIndex(value, byteStride);
        if (byteStride === 2) dv.setUint16(i * 2, value, true);
        else dv.setUint32(i * 4, value >>> 0, true);
    }
    // meshopt_encodeIndexSequenceBound 会额外输出 4 个零字节的尾部填充；
    // 裁剪过的流也可能完全省略它。除此之外的剩余长度都说明数据被截断或损坏。
    const remaining = source.length - cursor.offset;
    if (remaining !== 0 && remaining !== 4) {
        fail(`INDICES 数据长度不符（解析到 ${cursor.offset}，实际 ${source.length}）`);
    }
    for (let i = cursor.offset; i < source.length; i++) {
        if (source[i] !== 0) fail(`INDICES 尾部填充包含非零字节（偏移 ${i}）`);
    }
    return target;
}

/**
 * 解码一个 EXT_meshopt_compression bufferView 的负载数据。
 * 返回长度为 `count * byteStride` 的解压后字节。
 * @param source 压缩后的位流字节
 * @param request 描述模式、数量、字节跨度和滤镜的解码请求
 * @returns 解压并按需还原后的 bufferView 字节
 */
export function decodeMeshoptBuffer(source: Uint8Array, request: MeshoptDecodeRequest): Uint8Array {
    const mode = validateMeshoptRequest(request);
    const filter = (request.filter === undefined ? "NONE" : request.filter) as MeshoptFilter;
    parseVertexFilter(filter);
    if (mode === "ATTRIBUTES") return decodeVertexBuffer(source, request.count, request.byteStride, filter);
    if (mode === "TRIANGLES") return decodeIndexBuffer(source, request.count, request.byteStride);
    return decodeIndexSequence(source, request.count, request.byteStride);
}
