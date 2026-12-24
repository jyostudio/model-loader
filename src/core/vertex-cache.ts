import type { Mesh } from "./model";

/** 解析后的顶点缓存数据（每帧为连续 xyz Float32Array）。 */
export interface VertexCacheData {
    /** 缓存包含的顶点数。 */
    vertexCount: number;
    /** 起始帧（浮点帧号）。 */
    startFrame: number;
    /** 采样步长（帧）。 */
    sampleRate: number;
    /** 每帧位置数据，长度 = vertexCount * 3。 */
    samples: Float32Array[];
}

/** 顶点缓存文件解析工具（PC2 文本/二进制与 Maya IFF .mc 基础通道）。 */
export class VertexCacheUtils {
    /**
     * 解析 PC2 或 Maya .mc 缓存。
     * @param input 缓存文本、`ArrayBuffer` 或字节视图。
     * @returns 解析得到的顶点缓存；无法识别或数据不足时返回 `null`。
     */
    public static parse(input: ArrayBuffer | ArrayBufferView | string): VertexCacheData | null {
        if (typeof input === "string") {
            const trimmed = input.trimStart();
            if (trimmed.startsWith("POINTCACHE2")) return this.parsePC2Text(input);
            return null;
        }
        const bytes = input instanceof ArrayBuffer
            ? new Uint8Array(input)
            : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        if (bytes.length >= 12) {
            const magic = new TextDecoder().decode(bytes.subarray(0, 11));
            if (magic === "POINTCACHE2") return this.parsePC2Binary(bytes);
        }
        return this.parseMayaCache(bytes);
    }

    /**
     * 解析 PC2 文本格式。
     * @param text PC2 文本内容。
     * @returns 解析得到的顶点缓存；头部无效或没有完整采样帧时返回 `null`。
     */
    public static parsePC2Text(text: string): VertexCacheData | null {
        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
        if (lines.length < 6 || !lines[0].startsWith("POINTCACHE2")) return null;
        const version = Number(lines[1]);
        const vertexCount = Number.parseInt(lines[2], 10);
        const startFrame = Number(lines[3]);
        const sampleRate = Number(lines[4]);
        const frameCount = Number.parseInt(lines[5], 10);
        if (!Number.isFinite(version) || !Number.isFinite(vertexCount) || vertexCount <= 0 ||
            !Number.isFinite(startFrame) || !Number.isFinite(sampleRate) || !Number.isFinite(frameCount) || frameCount <= 0) {
            return null;
        }
        const values = lines.slice(6).join(" ").split(/[\s,]+/).filter(Boolean).map(Number);
        const perFrame = vertexCount * 3;
        const samples: Float32Array[] = [];
        for (let f = 0; f < frameCount; f++) {
            const start = f * perFrame;
            if (start + perFrame > values.length) break;
            const arr = new Float32Array(perFrame);
            for (let i = 0; i < perFrame; i++) arr[i] = values[start + i];
            samples.push(arr);
        }
        if (samples.length === 0) return null;
        return { vertexCount, startFrame, sampleRate, samples };
    }

    /**
     * 解析 PC2 二进制格式。
     * @param bytes 原始 PC2 字节数据。
     * @returns 解析得到的顶点缓存；头部无效或没有完整采样帧时返回 `null`。
     */
    public static parsePC2Binary(bytes: Uint8Array): VertexCacheData | null {
        if (bytes.length < 32) return null;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const version = view.getInt32(12, true);
        const vertexCount = view.getInt32(16, true);
        const startFrame = view.getFloat32(20, true);
        const sampleRate = view.getFloat32(24, true);
        let frameCount = view.getInt32(28, true);
        if (!Number.isFinite(version) || vertexCount <= 0 || !Number.isFinite(startFrame) || !Number.isFinite(sampleRate)) return null;
        const perFrame = vertexCount * 3;
        const availableFrames = Math.floor((bytes.length - 32) / (perFrame * 4));
        if (frameCount <= 0 || frameCount > availableFrames) frameCount = availableFrames;
        if (frameCount <= 0) return null;
        const samples: Float32Array[] = [];
        for (let f = 0; f < frameCount; f++) {
            const arr = new Float32Array(perFrame);
            const base = 32 + f * perFrame * 4;
            for (let i = 0; i < perFrame; i++) arr[i] = view.getFloat32(base + i * 4, true);
            samples.push(arr);
        }
        return { vertexCount, startFrame, sampleRate, samples };
    }

    /**
     * 基础 Maya IFF .mc 缓存扫描器：提取通道名称与 DVCA/DVCC 浮点数据。
     * @param bytes 原始 Maya 缓存字节数据。
     * @returns 解析得到的位置缓存；未找到有效位置通道时返回 `null`。
     */
    public static parseMayaCache(bytes: Uint8Array): VertexCacheData | null {
        if (bytes.length < 12) return null;
        const decoder = new TextDecoder();
        const tagAt =
            /**
             * 读取指定偏移处的 4 字节块标签。
             * @param offset 标签所在的字节偏移。
             * @returns 解码后的四字符标签。
             */
        (offset: number): string => decoder.decode(bytes.subarray(offset, offset + 4));
        const channels: Array<{
            /** 通道名称。 */
            name: string;
            /** 该通道解码后的浮点数据。 */
            floats: Float32Array
        }> = [];
        let currentChannel = "";
        let currentTime = 0;
        let firstTime: number | undefined;
        let sampleRate = 1;
        const visit =
            /**
             * 递归扫描 IFF 块，收集位置通道及其浮点数据。
             * @param start 当前扫描范围的起始字节偏移。
             * @param end 当前扫描范围的结束字节偏移（不含）。
             * @param depth 当前块嵌套深度。
             */
        (start: number, end: number, depth: number): void => {
            let p = start;
            while (p + 8 <= end) {
                const tag = tagAt(p);
                const size = ((bytes[p + 4] << 24) | (bytes[p + 5] << 16) | (bytes[p + 6] << 8) | bytes[p + 7]) >>> 0;
                const dataStart = p + 8;
                const dataEnd = Math.min(end, dataStart + size);
                if (dataEnd <= dataStart) { p = dataStart + size + (size & 1); continue; }
                if ((tag === "FOR4" || tag === "FOR8") && depth < 4) {
                    // FORM 头还包含 4 字节的表单类型，先跳过它再扫描子块。
                    visit(dataStart + 4, dataEnd, depth + 1);
                } else if (tag === "CHNM") {
                    const raw = decoder.decode(bytes.subarray(dataStart, dataEnd)).replace(/\0+$/g, "").trim();
                    currentChannel = raw.toLowerCase();
                } else if (tag === "TIME") {
                    if (size >= 4) {
                        const dv = new DataView(bytes.buffer, bytes.byteOffset + dataStart, size);
                        currentTime = dv.getFloat32(0, true);
                        if (!Number.isFinite(currentTime) || Math.abs(currentTime) > 1e9) currentTime = dv.getFloat32(0, false);
                        if (firstTime === undefined) firstTime = currentTime;
                        else if (channels.length > 1) {
                            const dt = Math.abs(currentTime - firstTime);
                            if (dt > 0 && dt < 1000) sampleRate = dt;
                        }
                    }
                } else if (tag === "DVCA" || tag === "DVCC") {
                    const count = Math.floor(size / 4);
                    if (count > 0) {
                        const dv = new DataView(bytes.buffer, bytes.byteOffset + dataStart, count * 4);
                        const arr = new Float32Array(count);
                        for (let i = 0; i < count; i++) arr[i] = dv.getFloat32(i * 4, true);
                        const finite = arr.length > 0 && Number.isFinite(arr[0]);
                        if (!finite) {
                            for (let i = 0; i < count; i++) arr[i] = dv.getFloat32(i * 4, false);
                        }
                        const isPosition = currentChannel.includes("pos") || currentChannel === "" || currentChannel.includes("vertex");
                        if (isPosition && count % 3 === 0) channels.push({ name: currentChannel, floats: arr });
                    }
                }
                p = dataStart + size + (size & 1);
            }
        };
        // 跳过未知前缀寻找 FOR4
        let start = 0;
        for (let i = 0; i + 8 <= bytes.length; i++) {
            const tag = decoder.decode(bytes.subarray(i, i + 4));
            if (tag === "FOR4" || tag === "FOR8") { start = i; break; }
        }
        visit(start, bytes.length, 0);
        if (channels.length === 0) return null;
        const positionChannels = channels.filter(c => c.floats.length % 3 === 0);
        if (positionChannels.length === 0) return null;
        const vertexCount = Math.floor(positionChannels[0].floats.length / 3);
        const samples = positionChannels.filter(c => c.floats.length === vertexCount * 3).map(c => c.floats);
        if (samples.length === 0) return null;
        return { vertexCount, startFrame: firstTime ?? 0, sampleRate: sampleRate || 1, samples };
    }

    /**
     * 将某帧位置应用到网格顶点（长度不匹配时返回 false）。
     * @param mesh 待更新的网格；顶点位置会被覆盖，第四个分量重置为 1。
     * @param cache 提供采样帧的顶点缓存。
     * @param frameIndex 要应用的帧索引，默认为 0；越界时会钳制到有效范围。
     * @returns 是否成功应用该帧；缺少顶点数据、没有采样帧，或该帧长度不足以覆盖网格全部顶点时返回 `false`。
     */
    public static applyToMesh(mesh: Mesh, cache: VertexCacheData, frameIndex: number = 0): boolean {
        if (!mesh.vertices || cache.samples.length === 0) return false;
        const frame = cache.samples[Math.max(0, Math.min(cache.samples.length - 1, Math.floor(frameIndex)))];
        const vertexCount = Math.floor(mesh.vertices.length / 4);
        if (!frame || frame.length < vertexCount * 3) return false;
        for (let i = 0; i < vertexCount; i++) {
            mesh.vertices[i * 4] = frame[i * 3];
            mesh.vertices[i * 4 + 1] = frame[i * 3 + 1];
            mesh.vertices[i * 4 + 2] = frame[i * 3 + 2];
            mesh.vertices[i * 4 + 3] = 1;
        }
        return true;
    }
}

export default VertexCacheUtils;
