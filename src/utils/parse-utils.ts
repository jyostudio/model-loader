/**
 * 删除行尾注释，忽略双引号/单引号字符串内的注释符号。
 * @param line 原始行。
 * @returns 去掉注释后的行。
 */
export function stripLineComment(line: string): string {
    // 没有注释标记时无需逐字符跟踪引号/转义；trimEnd 与慢路径最终返回值一致。
    if (!line.includes("#")) return line.trimEnd();
    let quote = "";
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === "\\") {
            escaped = true;
            continue;
        }
        if (quote) {
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === "#") return line.slice(0, i).trimEnd();
    }
    return line.trimEnd();
}

/**
 * 将一行文本拆分为 token，支持双引号/单引号与反斜杠转义，并移除包裹引号。
 * @param line 已去除注释的输入行。
 * @returns token 数组。
 */
export function tokenizeLine(line: string): string[] {
    // 无引号与转义时按空白切分与逐字符状态机结果完全相同；这是 OBJ/MTL 文本的绝大多数行。
    if (!line.includes("\"") && !line.includes("'") && !line.includes("\\")) {
        const trimmed = line.trim();
        return trimmed.length === 0 ? [] : trimmed.split(/\s+/);
    }
    const tokens: string[] = [];
    let current = "";
    let quote = "";
    let escaped = false;
    let hasToken = false;

    const push =
        /** 将当前累积的 token 推入结果并重置累积状态。 */
        () => {
            if (hasToken) {
                tokens.push(current);
                current = "";
                hasToken = false;
            }
        };

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (escaped) {
            current += ch;
            escaped = false;
            hasToken = true;
            continue;
        }
        if (ch === "\\") {
            escaped = true;
            hasToken = true;
            continue;
        }
        if (quote) {
            if (ch === quote) quote = "";
            else current += ch;
            hasToken = true;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            hasToken = true;
            continue;
        }
        if (/\s/.test(ch)) {
            push();
            continue;
        }
        current += ch;
        hasToken = true;
    }
    push();
    return tokens;
}

/**
 * 解析有限浮点数，非法输入抛出带上下文的错误。
 * @param token 输入 token。
 * @param context 错误上下文。
 * @returns 解析后的数字。
 */
export function parseNumber(token: string | undefined, context: string): number {
    const value = token === undefined ? NaN : Number(token);
    if (!Number.isFinite(value)) {
        throw new Error(`${context}: 无效数值 "${token ?? ""}"`);
    }
    return value;
}

/**
 * 解析可选浮点数，缺失或无效时返回默认值。
 * @param token 输入 token。
 * @param fallback 默认值。
 * @returns 解析结果。
 */
export function parseOptionalNumber(token: string | undefined, fallback: number): number {
    if (token === undefined || token.length === 0) return fallback;
    const value = Number(token);
    return Number.isFinite(value) ? value : fallback;
}

/**
 * 解析 OBJ/MTL 的 1-3 分量浮点向量，单分量按灰度展开。
 * @param tokens 输入 tokens。
 * @param start 起始下标。
 * @param context 错误信息中的上下文名称。
 * @returns `[x, y, z]`。
 */
export function parseVec3Numbers(tokens: string[], start: number, context: string): [number, number, number] {
    const first = parseNumber(tokens[start], `${context} (x)`);
    if (tokens.length <= start + 1) return [first, first, first];
    const second = parseNumber(tokens[start + 1], `${context} (y)`);
    if (tokens.length <= start + 2) return [first, second, 0];
    return [first, second, parseNumber(tokens[start + 2], `${context} (z)`)];
}
