/**
 * IGES 物理表示解码：Compressed ASCII（列 73 为 C）与 Deprecated Binary（IGES 5.3 Appendix H）。
 * 两种输入都规范化为 Fixed ASCII 文本后交给 parseIgesText，保持后续实体解析统一。
 */

const pad7 =
    /**
     * 将整数格式化为七位十进制序号，不足位时左侧补 0，用于 IGES 卡片末尾的序号列。
     * @param n 待格式化的整数序号
     */
    (n: number): string => String(n).padStart(7, "0");
const pad8 =
    /**
     * 将字段值格式化为八列固定宽度文本，左侧补空格，供 Fixed ASCII 卡片使用。
     * @param v 需要写入 DE/G 字段的数值或字符串
     */
    (v: number | string): string => String(v).padStart(8, " ");
/**
 * 按 CRLF、LF 或 CR 拆分文本行，保留空行以便调用方识别。
 * @param text 待拆分的多行文本
 */
function splitLines(text: string): string[] {
    return text.split(/\r\n|\n|\r/);
}

/**
 * 将有限实数序列化为 IGES 参数文本；非有限值抛出错误，负零统一写作 `0`。
 * @param value 待序列化的实数值
 */
function formatReal(value: number): string {
    if (!Number.isFinite(value)) throw new Error(`IGES: 数字不是有限值（${value}）。`);
    if (Object.is(value, -0)) return "0";
    return String(value);
}

// ---------------------------------------------------------------------------
// Compressed ASCII
// ---------------------------------------------------------------------------

/**
 * 判断文本是否具有 Compressed ASCII 的 80 字节标志记录：前 72 列为可打印字符或空格，且第 73 列为 `C`。
 * @param text 待探测的文本内容
 */
export function isCompressedAsciiText(text: string): boolean {
    if (text.length < 80) return false;
    if (text.charCodeAt(72) !== 0x43) return false; // 'C'
    const head = text.slice(0, 72);
    for (let i = 0; i < head.length; i++) {
        const c = head.charCodeAt(i);
        if (c !== 0x20 && (c < 0x21 || c > 0x7e)) return false;
    }
    return true;
}

/**
 * 将 Compressed ASCII 文本规范化为 Fixed ASCII：逐块解析 `D`/`@` 规格化 DE 记录及其后的 P 数据行，重建 Directory Entry、Parameter Data 卡片与 Terminate 计数。
 * @param input Compressed ASCII 原始文本（可带 UTF-8 BOM）
 * @returns 可供统一实体解析器使用的 80 列 Fixed ASCII 文本
 */
export function decodeCompressedAsciiText(input: string): string {
    let text = input;
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const lines = splitLines(text);
    let idx = 0;
    if (idx >= lines.length || lines[idx].length < 73 || lines[idx][72] !== "C") {
        throw new Error("IGES: Compressed ASCII 缺少列 73='C' 的标志记录。");
    }
    idx++;
    const header: string[] = [];
    const deCards: string[] = [];
    const pCards: string[] = [];
    let pCounter = 0;
    let deSeqCounter = 1;
    const persistent = new Array<string>(20).fill("");
    let sawStart = false;
    let sawGlobal = false;
    const isFixedCard =
        /**
         * 判断一行是否为 Start/Global/Terminate 固定卡片（至少 73 列且第 73 列为 `S`、`G` 或 `T`）。
         * @param line 待检查的单行文本
         */
        (line: string): boolean => line.length >= 73 && (line[72] === "S" || line[72] === "G" || line[72] === "T");

    while (idx < lines.length) {
        let line = lines[idx];
        if (line.trim() === "") { idx++; continue; }
        if (isFixedCard(line)) {
            if (line[72] === "S") sawStart = true;
            if (line[72] === "G") sawGlobal = true;
            if (line[72] !== "T") header.push(line.slice(0, 80).padEnd(80, " "));
            idx++;
            continue;
        }
        if (line[0] !== "D" && line[0] !== "@") {
            throw new Error(`IGES: Compressed ASCII 第 ${idx + 1} 行不是 D/@ 数据记录或 S/G/T 卡（"${line.slice(0, 24)}"）。`);
        }
        // 收集 DE 规格化块直到记录分隔符 ';' 出现
        const blockParts: string[] = [];
        let blockHasTerminator = false;
        while (idx < lines.length) {
            const l = lines[idx];
            blockParts.push(l);
            idx++;
            if (l.indexOf(";") >= 0) { blockHasTerminator = true; break; }
            if (idx < lines.length && !(lines[idx][0] === "@" || lines[idx][0] === "D")) break;
        }
        if (!blockHasTerminator) throw new Error("IGES: Compressed ASCII DE 规格化记录缺少记录结束符 ';'。");
        const block = blockParts.join("");
        const seqMatch = /^D(\d+)/.exec(blockParts[0]);
        if (seqMatch) {
            const declared = Number(seqMatch[1]);
            if (declared !== deSeqCounter) {
                throw new Error(`IGES: Compressed ASCII DE 序号错位：期望 ${deSeqCounter}，实际 D${declared}。`);
            }
        }
        // 解析 @<field>_<value> 规格化
        const fields = persistent.slice();
        let pos = 0;
        while (pos < block.length) {
            const at = block.indexOf("@", pos);
            if (at < 0) break;
            const semi = block.indexOf(";", at);
            let p = at + 1;
            let numText = "";
            while (p < block.length && block[p] !== "_" && block[p] !== "@" && block[p] !== ";") {
                numText += block[p];
                p++;
            }
            if (block[p] !== "_" || !/^\d{1,2}$/.test(numText)) {
                throw new Error(`IGES: Compressed ASCII 字段说明符非法（"${block.slice(at, Math.min(block.length, at + 16))}"）。`);
            }
            const fieldNo = Number(numText);
            if (fieldNo < 1 || fieldNo > 20) throw new Error(`IGES: Compressed ASCII 字段号 ${fieldNo} 越界（1..20）。`);
            p++;
            let end = p;
            while (end < block.length && block[end] !== "@" && block[end] !== ";") end++;
            const value = block.slice(p, end).replace(/ +$/, "");
            fields[fieldNo - 1] = value;
            pos = end;
            if (semi >= 0 && at > semi) break;
        }
        // 紧接着的 P 数据行（直到下一个 D/@ 或固定卡）
        const pPayloads: string[] = [];
        while (idx < lines.length) {
            const l = lines[idx];
            if (l.trim() === "") { idx++; continue; }
            if (isFixedCard(l) || l[0] === "D" || l[0] === "@") break;
            pPayloads.push(l.slice(0, 64));
            idx++;
        }
        if (pPayloads.length === 0) {
            throw new Error(`IGES: Compressed ASCII DE #${deSeqCounter} 缺少 Parameter Data 行。`);
        }
        for (let k = 0; k < 20; k++) persistent[k] = fields[k];
        const typeText = (fields[0] ?? "").trim();
        if (!/^\d+$/.test(typeText)) throw new Error(`IGES: Compressed ASCII DE #${deSeqCounter} 实体类型非法（"${typeText}"）。`);
        // 当前 P 行起始序号
        const pStart = pCounter + 1;
        // 生成 P 卡片（反向指针指向当前 DE）
        for (const payload of pPayloads) {
            const pSeq = pCounter + 1;
            pCards.push(payload.padEnd(64, " ").slice(0, 64) + " " + String(deSeqCounter).padStart(7, " ") + "P" + pad7(pSeq));
            pCounter++;
        }
        // 生成两行 DE 卡
        const numeric =
            /**
             * 去除可选 DE 字段文本两端空白；字段缺失时按空字符串处理。
             * @param v 可选的字段原文
             */
            (v: string | undefined): string => (v ?? "").trim();
        const f1 = pad8(typeText);
        const f2 = pad8(pStart);
        const f3to9 = [numeric(fields[2]), numeric(fields[3]), numeric(fields[4]), numeric(fields[5]), numeric(fields[6]), numeric(fields[7]), numeric(fields[8])].map(v => pad8(v));
        const line1 = f1 + f2 + f3to9.join("") + "D" + pad7(deSeqCounter);
        const f11 = pad8(typeText);
        const f12to17 = [numeric(fields[11]), numeric(fields[12]), String(pPayloads.length), numeric(fields[14]), numeric(fields[15]), numeric(fields[16])].map(v => pad8(v));
        const label = (fields[17] ?? "").padEnd(8, " ").slice(0, 8);
        const f19 = pad8(numeric(fields[18]));
        const line2 = f11 + f12to17.join("") + label + f19 + "D" + pad7(deSeqCounter + 1);
        deCards.push(line1, line2);
        deSeqCounter += 2;
    }
    if (!sawStart) throw new Error("IGES: Compressed ASCII 缺少 Start 节（S 卡）。");
    if (!sawGlobal) throw new Error("IGES: Compressed ASCII 缺少 Global 节（G 卡）。");
    const sCount = header.filter(l => l[72] === "S").length;
    const gCount = header.filter(l => l[72] === "G").length;
    const tData = "S" + pad7(sCount) + "G" + pad7(gCount) + "D" + pad7(deCards.length) + "P" + pad7(pCards.length);
    const tCard = tData.padEnd(72, " ") + "T" + pad7(1);
    return [...header, ...deCards, ...pCards, tCard].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Binary IGES
// ---------------------------------------------------------------------------

/**
 * 根据 80 字节标志节中的 `B`/`75`/六位宽标记、`BSGDPT` 节字母及末列兼容值，判断字节串是否为 Deprecated Binary IGES。
 * @param bytes 待探测的原始字节串
 */
export function isBinaryIgesBytes(bytes: Uint8Array): boolean {
    if (bytes.length < 80) return false;
    if (bytes[0] !== 0x42 || bytes[72] !== 0x42) return false;
    const countBig = bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 0 && bytes[4] === 75;
    const countLittle = bytes[1] === 75 && bytes[2] === 0 && bytes[3] === 0 && bytes[4] === 0;
    if (!countBig && !countLittle) return false;
    const letters = [11, 16, 21, 26, 31, 36].map(o => bytes[o]);
    if (!(letters[0] === 0x42 && letters[1] === 0x53 && letters[2] === 0x47 && letters[3] === 0x44 && letters[4] === 0x50 && letters[5] === 0x54)) return false;
    // 规范要求第 80 列 '1'；部分 writer 留白/填 NUL，一并接受
    return bytes[79] === 0x31 || bytes[79] === 0x20 || bytes[79] === 0x00;
}

export type BinaryIgesEndian = "auto" | "big" | "little";
export type BinaryIgesPadding = "auto" | "none" | 2 | 4 | 8;
export type BinaryIgesRepeatEncoding = "auto" | "minus-one" | "count";
export type BinaryIgesRealEncoding = "auto" | "iges" | "ieee754";

export interface BinaryIgesDecodeOptions {
    /** 覆盖自动探测的字节序；`auto` 同时尝试大端与小端。 */
    endian?: BinaryIgesEndian;
    /** `auto` 或 DE/PD 指针宽度（2、3、4 字节）。 */
    pointerWidth?: "auto" | 2 | 3 | 4;
    /** Directory Entry 与 Parameter Data 记录计数字段宽度；`auto` 同时尝试 3 与 4 字节组合。 */
    recordCountWidth?: "auto" | 3 | 4;
    /** 节/记录对齐填充字节数；`none` 表示不填充，`auto` 自动尝试 0/2/4/8。 */
    padding?: BinaryIgesPadding;
    /** 控制字节中重复数量的解释方式：`minus-one` 按规范使用存储值加一，`count` 直接使用存储值。 */
    repeatEncoding?: BinaryIgesRepeatEncoding;
    /** 实数表示方式：IGES 自带偏置尾数格式或 IEEE-754（仅支持常见的 32/64 位 `NX`/`NF` 组合）。 */
    realEncoding?: BinaryIgesRealEncoding;
}

interface ResolvedBinaryOptions {
    /** 探测或显式指定的有效字节序。 */
    endian: "big" | "little";
    /** 实际采用的 DE/PD 有符号指针宽度（字节）。 */
    pointerWidth: 2 | 3 | 4;
    /** Binary DE 与 PD 记录计数的首选宽度（字节）。 */
    recordCountWidth: 3 | 4;
    /** Parameter Data 记录计数字段宽度（字节）。 */
    pdCountWidth: 3 | 4;
    /** 实际采用的记录对齐填充粒度；`0` 表示不填充。 */
    padding: 0 | 2 | 4 | 8;
    /** 实际采用的受控组重复数量编码方式。 */
    repeatEncoding: "minus-one" | "count";
    /** 实际采用的二进制实数编码方式。 */
    realEncoding: "iges" | "ieee754";
}

/**
 * 判断单字节是否为记录对齐填充符（NUL 或空格）。
 * @param b 要检查的字节值
 */
function isPaddingByte(b: number): boolean {
    return b === 0x00 || b === 0x20;
}

class BinaryReader {
    /** 原始 Binary IGES 字节串（只读视图，不复制数据）。 */
    readonly data: Uint8Array;
    /** 当前字节游标，指向尚未读取的下一字节。 */
    bytePos = 0;
    /** 当前字节内的位游标（0..7，从最高位开始计数）。 */
    bitPos = 0;
    /** 已解析并固定的 Binary 解码兼容选项。 */
    readonly opt: ResolvedBinaryOptions;
    /**
     * 创建绑定到原始字节与已解析兼容参数的 Binary 位流读取器。
     * @param data Binary 节负载的只读字节序列
     * @param opt 已确定的字节序、位宽与编码参数
     */
    constructor(data: Uint8Array, opt: ResolvedBinaryOptions) {
        this.data = data;
        this.opt = opt;
    }

    /** 返回当前字节游标之后剩余的可读字节数。 */
    get remaining(): number {
        return this.data.length - this.bytePos;
    }

    /**
     * 从最高位起读取指定数量的比特；跨字节时推进字节游标，数据不足时抛出截断错误。
     * @param count 要读取的比特数量
     */
    readBits(count: number): number {
        let out = 0;
        for (let i = 0; i < count; i++) {
            if (this.bytePos >= this.data.length) throw new Error("IGES: Binary 数据意外截断。");
            const bit = (this.data[this.bytePos] >> (7 - this.bitPos)) & 1;
            out = out * 2 + bit;
            this.bitPos++;
            if (this.bitPos === 8) { this.bitPos = 0; this.bytePos++; }
        }
        return out;
    }

    /** 丢弃当前字节内尚未读取的比特，将读取位置对齐到下一字节边界。 */
    align(): void {
        if (this.bitPos !== 0) { this.bitPos = 0; this.bytePos++; }
    }

    /** 按所选字节序读取一个无符号 32 位整数，读取前自动对齐到字节边界。 */
    readRawU32(): number {
        this.align();
        if (this.bytePos + 4 > this.data.length) throw new Error("IGES: Binary 原始 u32 数据截断。");
        const b = this.data;
        const o = this.bytePos;
        this.bytePos += 4;
        if (this.opt.endian === "little") {
            return ((b[o + 3] << 24) >>> 0) + (b[o + 2] << 16) + (b[o + 1] << 8) + b[o];
        }
        return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
    }

    /** 按所选字节序读取一个无符号 24 位整数，读取前自动对齐到字节边界。 */
    readRawU24(): number {
        this.align();
        if (this.bytePos + 3 > this.data.length) throw new Error("IGES: Binary 原始 u24 数据截断。");
        const b = this.data;
        const o = this.bytePos;
        this.bytePos += 3;
        if (this.opt.endian === "little") {
            return ((b[o + 2] << 16) >>> 0) + (b[o + 1] << 8) + b[o];
        }
        return ((b[o] << 16) >>> 0) + (b[o + 1] << 8) + b[o + 2];
    }

    /**
     * 按 3 或 4 字节宽度读取一个记录字节数。
     * @param width 记录计数字段的字节宽度
     */
    readCount(width: 3 | 4): number {
        return width === 3 ? this.readRawU24() : this.readRawU32();
    }

    /** 按配置的指针宽度与字节序读取二进制补码有符号 DE 偏移指针，返回相对字节偏移。 */
    readSignedPointer(): number {
        this.align();
        const width = this.opt.pointerWidth;
        if (this.bytePos + width > this.data.length) throw new Error("IGES: Binary 指针截断。");
        const b = this.data;
        let v = 0;
        if (this.opt.endian === "little") {
            for (let i = width - 1; i >= 0; i--) v = v * 256 + b[this.bytePos + i];
        } else {
            for (let i = 0; i < width; i++) v = v * 256 + b[this.bytePos + i];
        }
        this.bytePos += width;
        const signBit = Math.pow(2, width * 8 - 1);
        if (v >= signBit) v -= signBit * 2;
        return v;
    }
}

interface BinaryWidths {
    /** 短整数 `Is` 的位宽（来自标志节第 6 字节）。 */
    Is: number;
    /** 整数 `Id` 的位宽（标志节第 7 字节）。 */
    Id: number;
    /** 单精度实数的指数位宽 `NXs`（标志节第 8 字节）。 */
    NXs: number;
    /** 单精度实数的尾数位宽 `NFs`（标志节第 9 字节）。 */
    NFs: number;
    /** 双精度实数的指数位宽 `NXd`（标志节第 10 字节）。 */
    NXd: number;
    /** 双精度实数的尾数位宽 `NFd`（标志节第 11 字节）。 */
    NFd: number;
}

/**
 * 按 IGES Binary 的符号位加数值位布局读取指定宽度的整数，并在字段结束后对齐字节。
 * @param reader 共享的 Binary 位流读取器
 * @param bits 完整整数字段的位宽（含符号位）
 */
function readBinaryInteger(reader: BinaryReader, bits: number): number {
    if (bits < 2 || bits > 54) throw new Error(`IGES: Binary 整数位宽非法（${bits}）。`);
    const sign = reader.readBits(1);
    const mag = reader.readBits(bits - 1);
    reader.align();
    return sign ? -mag : mag;
}

/**
 * 按 IGES 偏置指数尾数格式或 IEEE-754 兼容模式读取实数，依据标志节中的指数位宽 `NX` 与尾数位宽 `NF` 解码。
 * @param reader 共享的 Binary 位流读取器
 * @param nx 偏置指数的位宽 NX
 * @param nf 尾数（分数）部分的位宽 NF
 */
function readBinaryReal(reader: BinaryReader, nx: number, nf: number): number {
    if (nx < 2 || nf < 1 || nx + nf + 1 > 64) throw new Error(`IGES: Binary 实数位宽非法（NX=${nx}, NF=${nf}）。`);
    const sign = reader.readBits(1);
    const exp = reader.readBits(nx);
    const frac = reader.readBits(nf);
    reader.align();
    const useIeee = reader.opt.realEncoding === "ieee754" && ((nx === 8 && nf === 23) || (nx === 11 && nf === 52));
    if (useIeee) {
        if (exp === 0 && frac === 0) return sign ? -0 : 0;
        const bias = Math.pow(2, nx - 1) - 1;
        const sig = (1 + frac / Math.pow(2, nf)) * Math.pow(2, exp - bias);
        if (!Number.isFinite(sig)) throw new Error("IGES: Binary IEEE 实数溢出。");
        return sign ? -sig : sig;
    }
    if (exp === 0 && frac === 0) return 0;
    const bias = Math.pow(2, nx - 1);
    const F = (Math.pow(2, nf) + frac) / Math.pow(2, nf + 1);
    const value = Math.pow(2, exp - bias) * F;
    if (!Number.isFinite(value)) throw new Error("IGES: Binary 实数溢出。");
    return sign ? -value : value;
}

/**
 * 读取由连续分片组成的 Binary 字符串：每片带符号长度，非负长度结束；同时限制单片长度、总长度与分片数量。
 * @param reader 共享的 Binary 位流读取器
 * @param isBits 每个分片长度字段的位宽 `Is`
 * @param maxChars 允许的字符串最大字符数
 */
function readBinaryString(reader: BinaryReader, isBits: number, maxChars = 2_000_000): string {
    let result = "";
    let guard = 0;
    while (true) {
        if (++guard > 4096) throw new Error("IGES: Binary 字符串分片数量异常。");
        const count = readBinaryInteger(reader, isBits);
        const n = Math.abs(count);
        if (n > maxChars) throw new Error(`IGES: Binary 字符串长度 ${n} 超过上限。`);
        reader.align();
        if (reader.bytePos + n > reader.data.length) throw new Error("IGES: Binary 字符串截断。");
        let part = "";
        for (let i = 0; i < n; i++) part += String.fromCharCode(reader.data[reader.bytePos++]);
        result += part;
        if (result.length > maxChars) throw new Error("IGES: Binary 字符串总长度超过上限。");
        if (count >= 0) return result;
    }
}

interface ControlledGroup {
    /** 控制字节低三位指定的受控组数据格式（0..6）。 */
    format: number;
    /** 该受控组包含的值列表；格式 0 用 `null` 表示省略参数，实数保持为 `number`。 */
    values: Array<number | string | null>;
}

/**
 * 读取一个受控值组：从控制字节解码 P/A、重复数量和格式，再按格式读取重复或用值列表。
 * @param reader 共享的 Binary 位流读取器
 * @param widths 标志节声明的六种整型/实数字段位宽
 */
function readControlledGroup(reader: BinaryReader, widths: BinaryWidths): ControlledGroup {
    const ctrl = reader.readBits(8);
    const pa = (ctrl >> 7) & 1;
    const countField = (ctrl >> 3) & 0x0f;
    const count = reader.opt.repeatEncoding === "count" ? Math.max(1, countField) : countField + 1;
    const format = ctrl & 0x07;
    if (format === 0) {
        return { format, values: new Array<null>(count).fill(null) };
    }
    const readOne =
        /** 按当前受控组的格式读取单个值（整数、实数、DE 指针或字符串）。 */
        (): number | string => {
        switch (format) {
            case 1: return readBinaryInteger(reader, widths.Is);
            case 2: return readBinaryInteger(reader, widths.Id);
            case 3: return readBinaryReal(reader, widths.NXs, widths.NFs);
            case 4: return readBinaryReal(reader, widths.NXd, widths.NFd);
            case 5: return reader.readSignedPointer();
            case 6: return readBinaryString(reader, widths.Is);
            default: throw new Error(`IGES: Binary 控制字节格式 ${format} 非法。`);
        }
    };
    if (pa === 0) {
        const first = readOne();
        return { format, values: new Array(count).fill(first) };
    }
    const values: Array<number | string> = [];
    for (let i = 0; i < count; i++) {
        if (reader.remaining <= 0) throw new Error("IGES: Binary 重复值组截断。");
        values.push(readOne());
    }
    return { format, values };
}

/**
 * 将文本编码为 IGES Hollerith 字符串（长度前缀、`H` 与原文依次拼接）。
 * @param text 需要编码的文本
 */
function holl(text: string): string {
    return `${text.length}H${text}`;
}

/**
 * 将负载截断或补空格到 72 列，再追加节标记与七位序号，组成一张 80 列固定卡片。
 * @param payload 卡片前 72 列的负载文本
 * @param marker 节标记字符（如 `S`、`G`、`D`、`P`）
 * @param seq 该节内的卡片序号
 */
function toFixedCard(payload: string, marker: string, seq: number): string {
    return payload.padEnd(72, " ").slice(0, 72) + marker + pad7(seq);
}

/**
 * 将受控组中的值转换为 Fixed ASCII 参数词法单元，并把 Binary 内部的 DE 偏移指针重映射为卡片 DE 序号。
 * @param group 值所属的受控组（决定数值格式与字符串编码）
 * @param value 待转换的单个值；`null` 表示省略参数
 * @param doffset Binary DE 偏移到奇数 DE 序号的映射表
 */
function makeParameterToken(group: ControlledGroup, value: number | string | null, doffset: Map<number, number>): string {
    if (value === null) return "0";
    if (group.format === 6) return holl(String(value));
    if (group.format === 1 || group.format === 2) return String(Math.trunc(Number(value)));
    if (group.format === 3 || group.format === 4) return formatReal(Number(value));
    if (group.format === 5) {
        const ptr = Number(value);
        if (ptr === 0) return "0";
        const seq = doffset.get(ptr);
        if (seq === undefined) throw new Error(`IGES: Binary Parameter Data 的 DE 指针 ${ptr} 无法解析。`);
        return String(seq);
    }
    return String(value);
}

/**
 * 判断字节数组指定区间是否全部由 NUL 或空格填充组成。
 * @param data 待检查的字节数组
 * @param from 区间起点（包含）
 * @param to 区间终点（不包含）
 */
function allPadding(data: Uint8Array, from: number, to: number): boolean {
    for (let i = from; i < to; i++) if (!isPaddingByte(data[i])) return false;
    return true;
}

/**
 * 按对齐粒度跳过记录之间的填充字节；若剩余内容全为填充则返回 `false`，通知调用方结束当前节的循环。
 * @param reader 当前位置位于记录边界后的 Binary 读取器
 * @param end 当前节负载的结束偏移（不包含）
 */
function skipRecordPadding(reader: BinaryReader, end: number): boolean {
    // 返回 false 表示剩余内容全为填充（应结束当前节循环）
    const pad = reader.opt.padding;
    if (pad > 0 && reader.bytePos < end) {
        const mod = reader.bytePos % pad;
        if (mod !== 0) {
            const next = reader.bytePos + (pad - mod);
            if (next <= end && allPadding(reader.data, reader.bytePos, next)) {
                reader.bytePos = next;
                reader.bitPos = 0;
            }
        }
    }
    return !allPadding(reader.data, reader.bytePos, end);
}

/**
 * 使用一组确定的二进制兼容参数解码一次 Binary IGES，重建 Start、Global、Directory、Parameter 与 Terminate 固定卡片；任一步失败均抛出带上下文的 `IGES` 错误。
 * @param bytes 待解码的 Binary IGES 字节串
 * @param resolved 已确定的字节序、位宽、对齐与编码组合
 */
function decodeBinaryIgesOnce(bytes: Uint8Array, resolved: ResolvedBinaryOptions): string {
    const widths: BinaryWidths = {
        Is: bytes[5], Id: bytes[6], NXs: bytes[7], NFs: bytes[8], NXd: bytes[9], NFd: bytes[10]
    };
    for (const [name, w] of [["Is", widths.Is], ["Id", widths.Id], ["NXs", widths.NXs], ["NFs", widths.NFs], ["NXd", widths.NXd], ["NFd", widths.NFd]] as [string, number][]) {
        if (!(w > 0)) throw new Error(`IGES: Binary 头部位宽 ${name}=0 非法。`);
    }
    const u32At =
        /**
         * 在指定偏移读取标志节中的 32 位无符号整数，用于节位移与长度字段。
         * @param o 相对于标志节起点的字节偏移
         */
        (o: number): number => {
        if (o + 4 > bytes.length) throw new Error("IGES: Binary 标志节越界。");
        if (resolved.endian === "little") {
            return ((bytes[o + 3] << 24) >>> 0) + (bytes[o + 2] << 16) + (bytes[o + 1] << 8) + bytes[o];
        }
        return ((bytes[o] << 24) >>> 0) + (bytes[o + 1] << 16) + (bytes[o + 2] << 8) + bytes[o + 3];
    };
    const dispB = u32At(12);
    const dispS = u32At(17);
    const dispG = u32At(22);
    const dispD = u32At(27);
    const dispP = u32At(32);
    const startAt = dispB;
    const globalAt = startAt + dispS;
    const dirAt = globalAt + dispG;
    const paramAt = dirAt + dispD;
    const termAt = paramAt + dispP;
    if (!(startAt >= 80 && startAt < bytes.length && globalAt > startAt && dirAt > globalAt && paramAt > dirAt && termAt > paramAt)) {
        throw new Error("IGES: Binary 节位移非法（不单调、越界或为负）。");
    }
    if (termAt > bytes.length) throw new Error("IGES: Binary 节位移超出文件长度（文件可能被截断）。");
    const section =
        /**
         * 读取并校验一个二进制节：核对节标识与负载长度，返回负载切片、节起点和声明计数。
         * @param at 节头在原始文件中的字节偏移
         * @param expected 期望的节标记（`S`、`G`、`D` 或 `P`）
         */
        (at: number, expected: string): {
        /** 当前节负载的只读字节切片（已排除 5 字节节头）。 */
        payload: Uint8Array;
        /** 当前节在原始文件中的字节偏移。 */
        start: number;
        /** 节头声明的负载字节数。 */
        count: number } => {
        if (at + 5 > bytes.length) throw new Error(`IGES: Binary ${expected} 节头越界。`);
        if (String.fromCharCode(bytes[at]) !== expected) throw new Error(`IGES: Binary 节标识非法（偏移 ${at} 期望 '${expected}'）。`);
        const count = u32At(at + 1);
        if (count > 0x7fffffff) throw new Error(`IGES: Binary ${expected} 节负载长度非法（${count}）。`);
        if (at + 5 + count > bytes.length) throw new Error(`IGES: Binary ${expected} 节负载越界。`);
        return { payload: bytes.subarray(at + 5, at + 5 + count), start: at, count };
    };
    const startSec = section(startAt, "S");
    const globalSec = section(globalAt, "G");
    const dirSec = section(dirAt, "D");
    const paramSec = section(paramAt, "P");

    // ---- Start ----
    const startReader = new BinaryReader(startSec.payload, resolved);
    const startParts: string[] = [];
    while (startReader.remaining > 0) {
        if (allPadding(startReader.data, startReader.bytePos, startReader.data.length)) break;
        const group = readControlledGroup(startReader, widths);
        if (group.format === 0) continue;
        for (const v of group.values) startParts.push(String(v ?? ""));
    }
    const startText = startParts.join("");
    const startLinesRaw = startText.split(/\r\n|\n|\r/);
    const startCards: string[] = [];
    for (const l of startLinesRaw) {
        if (l.length === 0 && startLinesRaw.length > 1) continue;
        for (let o = 0; o < Math.max(1, l.length); o += 72) startCards.push(toFixedCard(l.slice(o, o + 72), "S", startCards.length + 1));
    }
    if (startCards.length === 0) startCards.push(toFixedCard("", "S", 1));

    // ---- Global（24 个受控字段）----
    const gReader = new BinaryReader(globalSec.payload, resolved);
    const gTypes: Array<"str" | "int" | "real"> = [
        "str", "str", "str", "str", "str", "str", "int", "int", "int", "int", "int", "str",
        "real", "int", "str", "int", "real", "str", "real", "real", "str", "str", "int", "int"
    ];
    const gVals: Array<string | number> = [];
    while (gVals.length < 24) {
        if (gReader.remaining <= 0 || allPadding(gReader.data, gReader.bytePos, gReader.data.length)) throw new Error("IGES: Binary Global 节字段不足（24 个）。");
        const group = readControlledGroup(gReader, widths);
        for (let k = 0; k < group.values.length && gVals.length < 24; k++) {
            const idx = gVals.length;
            const typ = gTypes[idx];
            const raw = group.values[k];
            if (raw === null || raw === undefined) {
                gVals.push(typ === "str" ? "" : 0);
            } else if (typ === "str") {
                gVals.push(String(raw));
            } else {
                const n = Number(raw);
                if (!Number.isFinite(n)) throw new Error(`IGES: Binary Global 字段 ${idx + 1} 非有限数值。`);
                gVals.push(typ === "int" ? Math.trunc(n) : n);
            }
        }
    }
    const gTokens: string[] = [];
    for (let i = 0; i < 24; i++) {
        if (i === 0) { gTokens.push("1H,"); continue; }
        if (i === 1) { gTokens.push("1H;"); continue; }
        const typ = gTypes[i];
        const v = gVals[i];
        if (typ === "str") gTokens.push(holl(String(v)));
        else if (typ === "int") gTokens.push(String(Math.trunc(Number(v))));
        else gTokens.push(formatReal(Number(v)));
    }
    const gStream = gTokens.join(",") + ";";
    const globalCards: string[] = [];
    for (let o = 0; o < gStream.length; o += 72) {
        globalCards.push(toFixedCard(gStream.slice(o, o + 72), "G", globalCards.length + 1));
    }

    // ---- Directory Entry ----
    const dReader = new BinaryReader(dirSec.payload, resolved);
    interface RawDE {
        /** 该 DE 的奇数目录序号，也是 Parameter Data 反指针使用的序号。 */
        seq: number;
            /** DE 记录在 D 节负载中的相对起始偏移（内部指针目标）。 */
            offset: number;
            /** 重建 Fixed ASCII 后该实体的首个 P 行号（由后续阶段回填）。 */
            pStart: number;
            /** 重建 Fixed ASCII 后该实体的 P 行数（由后续阶段回填）。 */
            pCount: number;
        /** 按 IGES DE 20 字段顺序解码出的 16 个字段值（字符串字段保留字符串）。 */
        fields: Array<number | string>;
    }
    const rawDEs: RawDE[] = [];
    const deOffsetToSeq = new Map<number, number>();
    let deIndex = 0;
    while (dReader.remaining > 0) {
        if (!skipRecordPadding(dReader, dirSec.payload.length)) break;
        const recOff = dReader.bytePos;
        const recBytes = dReader.readCount(resolved.recordCountWidth);
        const recordEnd = recOff + (resolved.recordCountWidth === 3 ? 3 : 4) + recBytes;
        if (recBytes < 16 || recordEnd > dirSec.payload.length) throw new Error(`IGES: Binary Directory Entry #${deIndex + 1} 字节数非法（${recBytes}）。`);
        const seq = deIndex * 2 + 1;
        deOffsetToSeq.set(recOff + 1, seq);
        const values: Array<number | string> = [];
        const fieldTypes: Array<"num" | "str"> = [
            "num", "num", "num", "num", "num", "num", "num", "num", "num", "num", "num", "num", "num", "num", "str", "num"
        ];
        while (values.length < 16) {
            const group = readControlledGroup(dReader, widths);
            for (let k = 0; k < group.values.length && values.length < 16; k++) {
                const idx = values.length;
                const raw = group.values[k];
                if (fieldTypes[idx] === "str") {
                    values.push(raw === null ? "" : String(raw));
                } else {
                    const n = raw === null ? 0 : Number(raw);
                    if (!Number.isFinite(n)) throw new Error(`IGES: Binary DE #${seq} 字段 ${idx + 1} 非有限数值。`);
                    values.push(group.format === 3 || group.format === 4 ? n : Math.trunc(n));
                }
            }
        }
        dReader.align();
        if (dReader.bytePos > recordEnd) throw new Error(`IGES: Binary DE #${seq} 字段超出声明字节数。`);
        if (dReader.bytePos < recordEnd) dReader.bytePos = recordEnd;
        rawDEs.push({ seq, offset: recOff + 1, pStart: 0, pCount: 0, fields: values });
        deIndex++;
        if (deIndex > 1_000_000) throw new Error("IGES: Binary Directory Entry 数量超过上限。");
    }

    // ---- Parameter Data ----
    const pReader = new BinaryReader(paramSec.payload, resolved);
    interface RawPD {
        /** 该参数记录归属的实体奇数 DE 序号。 */
        ownerSeq: number;
        /** 重建后的参数记录文本（实体类型、逗号分隔参数与终止分号）。 */
        record: string; }
    const rawPDs: Array<RawPD> = [];
    const pdOffsetMap = new Map<number, number>();
    while (pReader.remaining > 0) {
        if (!skipRecordPadding(pReader, paramSec.payload.length)) break;
        const recOff = pReader.bytePos;
        const recBytes = pReader.readCount(resolved.pdCountWidth);
        if (recBytes === 0) throw new Error("IGES: Binary Parameter Data 记录字节数为 0。");
        const recordEnd = recOff + (resolved.pdCountWidth === 3 ? 3 : 4) + recBytes;
        if (recordEnd > paramSec.payload.length) throw new Error("IGES: Binary Parameter Data 记录越界（文件可能被截断）。");
        const typeGroup = readControlledGroup(pReader, widths);
        const entType = Number(typeGroup.values[0] ?? 0);
        if (!Number.isFinite(entType)) throw new Error("IGES: Binary PD 实体类型非法。");
        const ptrGroup = readControlledGroup(pReader, widths);
        const ptrRaw = Number(ptrGroup.values[0] ?? 0);
        const ownerSeq = deOffsetToSeq.get(ptrRaw);
        if (ownerSeq === undefined) throw new Error(`IGES: Binary PD 的 DE 指针 ${ptrRaw} 无法解析。`);
        pdOffsetMap.set(recOff + 1, ownerSeq);
        const tokens: string[] = [];
        while (pReader.remaining > 0) {
            pReader.align();
            if (pReader.bytePos >= recordEnd) break;
            const group = readControlledGroup(pReader, widths);
            for (const v of group.values) tokens.push(makeParameterToken(group, v, deOffsetToSeq));
        }
        pReader.align();
        if (pReader.bytePos > recordEnd) throw new Error("IGES: Binary PD 字段超出声明字节数。");
        if (pReader.bytePos < recordEnd) pReader.bytePos = recordEnd;
        const record = tokens.length > 0 ? `${Math.trunc(entType)},${tokens.join(",")};` : `${Math.trunc(entType)};`;
        rawPDs.push({ ownerSeq, record });
    }

    // ---- 生成固定 ASCII 的 D / P 卡 ----
    const pCards: string[] = [];
    const firstPLineBySeq = new Map<number, number>();
    const pCountBySeq = new Map<number, number>();
    let pSeqCounter = 0;
    for (const pd of rawPDs) {
        if (!firstPLineBySeq.has(pd.ownerSeq)) firstPLineBySeq.set(pd.ownerSeq, pSeqCounter + 1);
        let count = pCountBySeq.get(pd.ownerSeq) ?? 0;
        for (let o = 0; o < pd.record.length; o += 64) {
            const chunk = pd.record.slice(o, o + 64);
            pSeqCounter++;
            count++;
            pCards.push(chunk.padEnd(64, " ") + " " + String(pd.ownerSeq).padStart(7, " ") + "P" + pad7(pSeqCounter));
        }
        pCountBySeq.set(pd.ownerSeq, count);
    }
    const deCards: string[] = [];
    for (const de of rawDEs) {
        const f = de.fields;
        const entType = Math.trunc(Number(f[0] ?? 0));
        if (entType === 0) {
            const fieldsA = [pad8(0), pad8(0), pad8(0), pad8(0), pad8(0), pad8(0), pad8(0), pad8(0), pad8(0)];
            const fieldsB = [pad8(0), pad8(0), pad8(0), pad8(0), pad8(0), pad8(""), pad8(""), pad8(""), pad8(0)];
            deCards.push(fieldsA.join("") + "D" + pad7(de.seq));
            deCards.push(fieldsB.join("") + "D" + pad7(de.seq + 1));
            continue;
        }
        let pStart = firstPLineBySeq.get(de.seq);
        if (pStart === undefined) {
            const rawPtr = Math.trunc(Number(f[1] ?? 0));
            const owner = pdOffsetMap.get(rawPtr);
            if (owner !== undefined) pStart = firstPLineBySeq.get(owner);
        }
        if (pStart === undefined) throw new Error(`IGES: Binary DE #${de.seq}（类型 ${entType}）缺少 Parameter Data 记录。`);
        const pCount = pCountBySeq.get(de.seq) ?? 0;
        de.pStart = pStart;
        de.pCount = pCount;
        const rawTransform = Math.trunc(Number(f[6] ?? 0));
        const transformSeq = rawTransform === 0 ? 0 : (deOffsetToSeq.get(rawTransform) ?? 0);
        const f1 = pad8(entType);
        const fieldsA = [
            f1,
            pad8(pStart),
            pad8(Math.trunc(Number(f[2] ?? 0))),
            pad8(Math.trunc(Number(f[3] ?? 0))),
            pad8(Math.trunc(Number(f[4] ?? 0))),
            pad8(Math.trunc(Number(f[5] ?? 0))),
            pad8(transformSeq),
            pad8(Math.trunc(Number(f[7] ?? 0))),
            pad8(Math.trunc(Number(f[8] ?? 0)))
        ];
        const fieldsB = [
            pad8(entType),
            pad8(Math.trunc(Number(f[9] ?? 0))),
            pad8(Math.trunc(Number(f[10] ?? 0))),
            pad8(pCount),
            pad8(Math.trunc(Number(f[11] ?? 0))),
            pad8(Math.trunc(Number(f[12] ?? 0))),
            pad8(Math.trunc(Number(f[13] ?? 0))),
            String(f[14] ?? "").padEnd(8, " ").slice(0, 8),
            pad8(Math.trunc(Number(f[15] ?? 0)))
        ];
        deCards.push(fieldsA.join("") + "D" + pad7(de.seq));
        deCards.push(fieldsB.join("") + "D" + pad7(de.seq + 1));
    }

    // ---- Terminate（重新计算计数）----
    const tData = "S" + pad7(startCards.length) + "G" + pad7(globalCards.length) + "D" + pad7(deCards.length) + "P" + pad7(pCards.length);
    const tCard = tData.padEnd(72, " ") + "T" + pad7(1);
    void termAt;
    return [...startCards, ...globalCards, ...deCards, ...pCards, tCard].join("\n") + "\n";
}

/**
 * 将 Deprecated Binary IGES 解码为 Fixed ASCII 文本。依据 IGES 5.3 Appendix H 的标志节、S/G/D/P/T 五节及控制字节布局；未固定选项时枚举常见的字节序、指针宽度、记录计数宽度、对齐、重复编码与实数编码兼容组合，首个成功结果即返回，全部失败时汇总尝试并抛出 `IGES` 错误。
 * @param bytes 待解码的 Binary IGES 原始字节串
 * @param options 可选的 Binary 兼容选项；留空时自动探测
 * @returns 重建后的 80 列 Fixed ASCII 文本
 */
export function decodeBinaryIges(bytes: Uint8Array, options: BinaryIgesDecodeOptions = {}): string {
    if (!isBinaryIgesBytes(bytes)) throw new Error("IGES: Binary 标志节非法（期望 B/75/六位宽/BS GDPT/B、、1）；已尝试大端/小端（big/little）字节序头部。");
    const endians: Array<"big" | "little"> = options.endian && options.endian !== "auto" ? [options.endian] : ["big", "little"];
    const pointerWidths: Array<2 | 3 | 4> = options.pointerWidth && options.pointerWidth !== "auto" ? [options.pointerWidth] : [4, 2, 3];
    const countPairs: Array<[3 | 4, 3 | 4]> = options.recordCountWidth !== undefined && options.recordCountWidth !== "auto"
        ? [[options.recordCountWidth, options.recordCountWidth]]
        : [[4, 3], [4, 4], [3, 3], [3, 4]];
    const paddings: Array<0 | 2 | 4 | 8> = options.padding !== undefined && options.padding !== "auto" ? [options.padding === "none" ? 0 : options.padding] : [0, 2, 4, 8];
    const repeats: Array<"minus-one" | "count"> = options.repeatEncoding && options.repeatEncoding !== "auto" ? [options.repeatEncoding] : ["minus-one", "count"];
    const reals: Array<"iges" | "ieee754"> = options.realEncoding && options.realEncoding !== "auto" ? [options.realEncoding] : ["iges", "ieee754"];
    const attempts: ResolvedBinaryOptions[] = [];
    for (const endian of endians) {
        for (const padding of paddings) {
            for (const pointerWidth of pointerWidths) {
                for (const [recordCountWidth, pdCountWidth] of countPairs) {
                    for (const repeatEncoding of repeats) {
                        for (const realEncoding of reals) {
                            attempts.push({ endian, padding, pointerWidth, recordCountWidth, pdCountWidth, repeatEncoding, realEncoding });
                            if (attempts.length >= 384) break;
                        }
                        if (attempts.length >= 384) break;
                    }
                    if (attempts.length >= 384) break;
                }
                if (attempts.length >= 384) break;
            }
            if (attempts.length >= 384) break;
        }
        if (attempts.length >= 384) break;
    }
    let lastError: unknown = null;
    for (const resolved of attempts) {
        try {
            return decodeBinaryIgesOnce(bytes, resolved);
        } catch (error) {
            lastError = error;
        }
    }
    const summary = `endian=${endians.join("/")} pointer=${pointerWidths.join("/")} count=${countPairs.map(([a, b]) => `${a}/${b}`).join("|")} pad=${paddings.join("/")} repeat=${repeats.join("/")} real=${reals.join("/")}`;
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`IGES: Binary 解码失败（已尝试 ${attempts.length} 种兼容组合：${summary}）；最后错误：${detail}`);
}
