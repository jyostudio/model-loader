/**
 * IGES 物理表示解码：Compressed ASCII（列 73 为 C）与 Deprecated Binary（IGES 5.3 Appendix H）。
 * 两种输入都规范化为 Fixed ASCII 文本后交给 parseIgesText，保持后续实体解析统一。
 */
/**
 * 判断文本是否具有 Compressed ASCII 的 80 字节标志记录：前 72 列为可打印字符或空格，且第 73 列为 `C`。
 * @param text 待探测的文本内容
 */
export declare function isCompressedAsciiText(text: string): boolean;
/**
 * 将 Compressed ASCII 文本规范化为 Fixed ASCII：逐块解析 `D`/`@` 规格化 DE 记录及其后的 P 数据行，重建 Directory Entry、Parameter Data 卡片与 Terminate 计数。
 * @param input Compressed ASCII 原始文本（可带 UTF-8 BOM）
 * @returns 可供统一实体解析器使用的 80 列 Fixed ASCII 文本
 */
export declare function decodeCompressedAsciiText(input: string): string;
/**
 * 根据 80 字节标志节中的 `B`/`75`/六位宽标记、`BSGDPT` 节字母及末列兼容值，判断字节串是否为 Deprecated Binary IGES。
 * @param bytes 待探测的原始字节串
 */
export declare function isBinaryIgesBytes(bytes: Uint8Array): boolean;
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
/**
 * 将 Deprecated Binary IGES 解码为 Fixed ASCII 文本。依据 IGES 5.3 Appendix H 的标志节、S/G/D/P/T 五节及控制字节布局；未固定选项时枚举常见的字节序、指针宽度、记录计数宽度、对齐、重复编码与实数编码兼容组合，首个成功结果即返回，全部失败时汇总尝试并抛出 `IGES` 错误。
 * @param bytes 待解码的 Binary IGES 原始字节串
 * @param options 可选的 Binary 兼容选项；留空时自动探测
 * @returns 重建后的 80 列 Fixed ASCII 文本
 */
export declare function decodeBinaryIges(bytes: Uint8Array, options?: BinaryIgesDecodeOptions): string;
