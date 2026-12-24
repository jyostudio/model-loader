/**
 * 纯 TypeScript 的 STEP Part 21 edition 3 SIGNATURE（CMS SignedData）验证器。
 *
 * 不依赖浏览器或 Node：ASN.1 DER/BER、SHA-1/256/384/512、RSA PKCS#1 v1.5
 * 与 ECDSA（P-256/P-384）验证均使用 BigInt 与平台无关的基础原语实现，
 * 以保证 STEPLoader.parse() 保持同步。
 */
import {
    bytesToHex as toHex,
    concatBytes,
    ECDsa,
    equalBytes as bytesEqual,
    RSA,
    SHA1,
    SHA256,
    SHA384,
    SHA512
} from "@jyostudio/io";
import { encodeText } from "../../utils/binary.js";
import { decodeBase64ToBytes } from "../../utils/resource.js";
import { StepError, type StepDocument, type StepRawSignature } from "./part21.js";

export interface StepSignatureVerificationOptions {
    /** 信任锚列表（PEM、Base64 DER 或 Uint8Array DER），用于判断签名者证书链是否可信。 */
    trustedCertificates?: Array<string | Uint8Array>;
    /** 证书链未终止于提供的信任锚时是否判为验证失败（默认 false）。 */
    requireTrustedCertificate?: boolean;
    /** 校验证书有效期所使用的时间，默认当前时间。 */
    verificationTime?: Date | string | number;
    /** 是否接受超出有效期的证书（默认 false）。 */
    allowExpiredCertificates?: boolean;
    /** 失败策略：throw（默认）在签名无效时使加载失败，record 仅写入元数据。 */
    failurePolicy?: "throw" | "record";
    /** 是否要求每个签名中的所有 SignerInfo 都验证通过（默认 true）。 */
    requireAllSigners?: boolean;
}

export interface StepSignatureSignerRecord {
        /** 签名者信息的序号（从 0 开始）。 */
    index: number;
        /** 签名使用的摘要算法名（如 sha256）。 */
    digestAlgorithm: string;
        /** 签名算法名（如 sha256WithRSAEncryption）。 */
    signatureAlgorithm: string;
        /** 当前实现是否支持该签名算法。 */
    signatureAlgorithmSupported: boolean;
        /** 签名者证书的 Subject 名称；无证书时为 null。 */
    certificateSubject: string | null;
        /** 签名者证书的 Issuer 名称；无证书时为 null。 */
    certificateIssuer: string | null;
        /** 签名者证书的序列号（十六进制）；无证书时为 null。 */
    certificateSerial: string | null;
        /** 证书在验证时间是否处于有效期内。 */
    certificateValidAtTime: boolean;
        /** SignedAttributes 中的 messageDigest 是否与内容摘要一致。 */
    messageDigestMatches: boolean;
        /** 签名数学验证是否通过（并满足摘要与有效期条件）。 */
    signatureValid: boolean;
        /** 证书链是否受信任；无法判断时为 null。 */
    certificateChainTrusted: boolean | null;
        /** 证书链信任状态：trusted、untrusted、no-trust-anchor 或 unknown。 */
    trustStatus: "trusted" | "untrusted" | "no-trust-anchor" | "unknown";
        /** 从签名者证书向上构建的证书链主体名称列表。 */
    certificateChain: string[];
        /** 该签名者的错误与警告消息列表。 */
    errors: string[];
}

export interface StepSignatureVerificationRecord {
        /** SIGNATURE 段的序号（从 0 开始）。 */
    index: number;
        /** 该签名所在交换结构的来源 URI。 */
    sourceUri?: string;
        /** SIGNATURE 关键字首字母的字符偏移。 */
    startOffset: number;
        /** SIGNATURE 段结束（ENDSEC; 之后）的字符偏移。 */
    endOffset: number;
        /** 是否请求执行签名验证（否则仅解析 CMS 元数据）。 */
    verificationRequested: boolean;
        /** CMS 载荷是否成功解析。 */
    parsed: boolean;
        /** 载荷格式：成功识别时为 cms，否则为 unknown。 */
    payloadFormat: "cms" | "unknown";
        /** ContentInfo 的内容类型（通常为 signedData）。 */
    contentType: string | null;
        /** 封装内容的类型（如 data）。 */
    eContentType: string | null;
        /** CMS 中声明的摘要算法 OID 列表。 */
    digestAlgorithms: string[];
        /** CMS 中包含的证书数量。 */
    certificateCount: number;
        /** CMS 中 SignerInfo 的数量。 */
    signerCount: number;
        /** 用于摘要校验的内容字节数。 */
    contentBytes: number;
        /** 用于内容摘要的算法名。 */
    contentDigestAlgorithm: string | null;
        /** 计算得到的内容摘要（十六进制）。 */
    contentDigestHex: string | null;
        /** 签名摘要与数学验证是否通过。 */
    verified: boolean;
        /** 证书链是否可信；未评估时为 null。 */
    trusted: boolean | null;
        /** 签名总体状态：valid、valid-untrusted、invalid 或 not-requested。 */
    status: "valid" | "valid-untrusted" | "invalid" | "not-requested";
        /** 该签名段的错误与提示消息列表。 */
    errors: string[];
        /** 各个 SignerInfo 的详细验证记录。 */
    signers: StepSignatureSignerRecord[];
}

// ---------------------------------------------------------------------------
// 摘要与签名基础原语（委托给 @jyostudio/io）
// ---------------------------------------------------------------------------

/**
 * 按算法名或 OID 计算数据摘要并返回字节数组；未知算法抛出 Error。
 * @param algorithm 摘要算法名或 OID（SHA-1/256/384/512）。
 * @param data 待计算摘要的数据。
 */
export function digestBytes(algorithm: string, data: Uint8Array): Uint8Array {
    switch (normalizeDigestName(algorithm)) {
        case "sha1": return new SHA1().computeHash(data);
        case "sha256": return new SHA256().computeHash(data);
        case "sha384": return new SHA384().computeHash(data);
        case "sha512": return new SHA512().computeHash(data);
        default: throw new Error(`不支持的摘要算法 ${algorithm}`);
    }
}

/**
 * 将摘要算法名或 OID 规范化为 sha1/sha256/sha384/sha512，未知时返回空字符串。
 * @param algorithm 摘要算法名或 OID。
 */
function normalizeDigestName(algorithm: string): "sha1" | "sha256" | "sha384" | "sha512" | "" {
    const a = algorithm.toLowerCase().replace(/[-_]/g, "");
    if (a === "sha1" || a === "1.3.14.3.2.26") return "sha1";
    if (a === "sha256" || a === "2.16.840.1.101.3.4.2.1") return "sha256";
    if (a === "sha384" || a === "2.16.840.1.101.3.4.2.2") return "sha384";
    if (a === "sha512" || a === "2.16.840.1.101.3.4.2.3") return "sha512";
    return "";
}

// ---------------------------------------------------------------------------
// 精简的 ASN.1 DER/BER 解析器
// ---------------------------------------------------------------------------

interface Asn1Node {
        /** ASN.1 标签类别（0=universal，1=application，2=context-specific，3=private）。 */
    tagClass: number;
        /** 是否为构造类型（包含子节点）。 */
    constructed: boolean;
        /** ASN.1 标签号。 */
    tagNumber: number;
        /** 节点在输入中的起始偏移。 */
    start: number;
        /** 节点内容的起始偏移。 */
    contentStart: number;
        /** 节点内容的结束偏移。 */
    contentEnd: number;
        /** 节点（含标签与长度）的结束偏移。 */
    end: number;
        /** 构造类型的子节点列表。 */
    children: Asn1Node[];
        /** 节点的完整原始字节（含标签与长度）。 */
    bytes: Uint8Array;
        /** 节点的原始内容字节。 */
    primitive: Uint8Array;
}

/**
 * 将 ASN.1 DER/BER 字节流解析为节点树，支持不定长编码与嵌套深度限制。
 * @param input ASN.1 编码数据。
 */
function parseAsn1(input: Uint8Array): Asn1Node {
    let pos = 0;
    const parseNode =
        /**
         * 递归解析一个 ASN.1 结点，读取标签、长度、内容边界与子节点。
         * @param limit 当前可读范围的结束偏移。
         * @param depth 当前嵌套深度。
         */
        (limit: number, depth: number): Asn1Node => {
        if (depth > 96) throw new Error("ASN.1 嵌套过深");
        const start = pos;
        if (pos >= limit) throw new Error("ASN.1 数据截断");
        const first = input[pos++];
        const tagClass = first >>> 6;
        const constructed = (first & 0x20) !== 0;
        let tagNumber = first & 0x1f;
        if (tagNumber === 0x1f) {
            tagNumber = 0;
            let count = 0;
            while (true) {
                if (pos >= limit || ++count > 8) throw new Error("ASN.1 tag 过长或截断");
                const b = input[pos++];
                tagNumber = (tagNumber * 128) + (b & 0x7f);
                if ((b & 0x80) === 0) break;
            }
        }
        if (pos >= limit) throw new Error("ASN.1 长度字段截断");
        const l0 = input[pos++];
        let length = 0;
        let indefinite = false;
        if (l0 === 0x80) {
            if (!constructed) throw new Error("ASN.1 原始节点不允许不定长编码");
            indefinite = true;
        } else if (l0 & 0x80) {
            const n = l0 & 0x7f;
            if (n === 0 || n > 6 || pos + n > limit) throw new Error("ASN.1 长度字段非法");
            for (let i = 0; i < n; i++) length = length * 256 + input[pos++];
        } else {
            length = l0;
        }
        const contentStart = pos;
        const children: Asn1Node[] = [];
        let contentEnd: number;
        if (indefinite) {
            while (true) {
                if (pos + 2 > limit) throw new Error("ASN.1 不定长内容缺少 EOC");
                if (input[pos] === 0 && input[pos + 1] === 0) {
                    contentEnd = pos;
                    pos += 2;
                    break;
                }
                children.push(parseNode(limit, depth + 1));
            }
        } else {
            contentEnd = contentStart + length;
            if (contentEnd > limit) throw new Error("ASN.1 内容长度超出输入");
            if (constructed) {
                while (pos < contentEnd) children.push(parseNode(contentEnd, depth + 1));
                if (pos !== contentEnd) throw new Error("ASN.1 构造节点子项未对齐");
            } else {
                pos = contentEnd;
            }
        }
        const end = pos;
        return {
            tagClass, constructed, tagNumber, start, contentStart, contentEnd, end, children,
            bytes: input.subarray(start, end),
            primitive: constructed ? new Uint8Array(0) : input.subarray(contentStart, contentEnd)
        };
    };
    const root = parseNode(input.length, 0);
    if (root.end !== input.length) {
        // 仅容忍末尾零填充（CMS 被放入固定长度缓冲区时常见）。
        for (let i = root.end; i < input.length; i++) {
            if (input[i] !== 0) throw new Error("ASN.1 输入末尾存在多余数据");
        }
    }
    return root;
}

/**
 * 按标签类别与标签号筛选子节点，省略的条件不参与过滤。
 * @param node 父节点。
 * @param tagClass 可选的标签类别过滤条件。
 * @param tagNumber 可选的标签号过滤条件。
 */
function asn1Children(node: Asn1Node, tagClass?: number, tagNumber?: number): Asn1Node[] {
    return node.children.filter(c => (tagClass === undefined || c.tagClass === tagClass) && (tagNumber === undefined || c.tagNumber === tagNumber));
}

/**
 * 将 DER 编码的 OID 内容字节解码为点分字符串。
 * @param bytes OID 内容字节。
 */
function decodeOid(bytes: Uint8Array): string {
    if (bytes.length === 0) return "";
    const arcs: number[] = [];
    arcs.push(Math.floor(bytes[0] / 40));
    arcs.push(bytes[0] % 40);
    let value = 0;
    for (let i = 1; i < bytes.length; i++) {
        value = value * 128 + (bytes[i] & 0x7f);
        if ((bytes[i] & 0x80) === 0) { arcs.push(value); value = 0; }
    }
    return arcs.join(".");
}

/**
 * 将 ASN.1 有符号大端整数（二进制补码）解码为 bigint。
 * @param bytes 整数内容字节。
 */
function decodeInteger(bytes: Uint8Array): bigint {
    if (bytes.length === 0) return 0n;
    let v = 0n;
    for (const b of bytes) v = (v << 8n) | BigInt(b);
    if (bytes[0] & 0x80) v -= (1n << BigInt(bytes.length * 8));
    return v;
}

/**
 * 将 ASN.1 无符号大端整数解码为 bigint。
 * @param bytes 无符号整数内容字节。
 */
function decodeUnsignedInteger(bytes: Uint8Array): bigint {
    let v = 0n;
    for (const b of bytes) v = (v << 8n) | BigInt(b);
    return v;
}

/**
 * 按 ASN.1 字符串类型解码节点文本（UTF8String、Numeric/Printable/IA5/Visible、Teletex、BMPString）。
 * @param node 字符串类型的 ASN.1 节点。
 */
function decodeStringNode(node: Asn1Node): string {
    if (node.tagClass !== 0) return "";
    const data = node.primitive;
    switch (node.tagNumber) {
        case 12: return new TextDecoder("utf-8", { fatal: false }).decode(data); // utf-8 字符串（UTF8String）
        case 18: case 19: case 22: case 26: // 数值/可打印/IA5/可见字符串
            return new TextDecoder("ascii").decode(data);
        case 20: // Teletex 字符串（按 Latin-1 处理）
            return new TextDecoder("latin1").decode(data);
        case 30: { // BMP 字符串（BMPString）
            let s = "";
            for (let i = 0; i + 1 < data.length; i += 2) s += String.fromCharCode((data[i] << 8) | data[i + 1]);
            return s;
        }
        default:
            return "";
    }
}

const NAME_OIDS: Record<string, string> = {
    "2.5.4.3": "CN", "2.5.4.6": "C", "2.5.4.7": "L", "2.5.4.8": "ST", "2.5.4.10": "O", "2.5.4.11": "OU",
    "1.2.840.113549.1.9.1": "emailAddress", "0.9.2342.19200300.100.1.25": "DC"
};

/**
 * 将 X.509 Name（RDN 序列）格式化为可读的 DN 字符串。
 * @param node Name 对应的 ASN.1 节点。
 */
function formatName(node: Asn1Node): string {
    const parts: string[] = [];
    for (const rdn of node.children) {
        for (const atv of rdn.children) {
            if (atv.children.length < 2) continue;
            const oid = atv.children[0].tagNumber === 6 ? decodeOid(atv.children[0].primitive) : "";
            const value = decodeStringNode(atv.children[1]);
            parts.push(`${NAME_OIDS[oid] ?? oid}=${value}`);
        }
    }
    return parts.join(", ");
}

/**
 * 将 UTCTime（两位年份）或 GeneralizedTime 节点解析为 Date。
 * @param node 时间类型的 ASN.1 节点。
 */
function parseTimeNode(node: Asn1Node): Date | null {
    const text = new TextDecoder("ascii").decode(node.primitive);
    let m: RegExpMatchArray | null;
    if (node.tagNumber === 23) {
        m = text.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/);
        if (!m) return null;
        let year = Number(m[1]);
        year += year >= 50 ? 1900 : 2000;
        return new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)));
    }
    if (node.tagNumber === 24) {
        m = text.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\.\d+)?Z$/);
        if (!m) return null;
        return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)));
    }
    return null;
}

// ---------------------------------------------------------------------------
// 算法与公钥验证
// ---------------------------------------------------------------------------

const OID_NAMES: Record<string, string> = {
    "1.2.840.113549.1.1.1": "rsaEncryption",
    "1.2.840.113549.1.1.5": "sha1WithRSAEncryption",
    "1.2.840.113549.1.1.10": "rsassaPss",
    "1.2.840.113549.1.1.11": "sha256WithRSAEncryption",
    "1.2.840.113549.1.1.12": "sha384WithRSAEncryption",
    "1.2.840.113549.1.1.13": "sha512WithRSAEncryption",
    "1.2.840.10045.2.1": "ecPublicKey",
    "1.2.840.10045.4.1": "ecdsa-with-SHA1",
    "1.2.840.10045.4.3.2": "ecdsa-with-SHA256",
    "1.2.840.10045.4.3.3": "ecdsa-with-SHA384",
    "1.2.840.10045.4.3.4": "ecdsa-with-SHA512",
    "1.3.14.3.2.26": "sha1",
    "2.16.840.1.101.3.4.2.1": "sha256",
    "2.16.840.1.101.3.4.2.2": "sha384",
    "2.16.840.1.101.3.4.2.3": "sha512",
    "1.2.840.113549.1.7.1": "data",
    "1.2.840.113549.1.7.2": "signedData",
    "1.2.840.113549.1.9.3": "contentType",
    "1.2.840.113549.1.9.4": "messageDigest",
    "1.2.840.113549.1.9.5": "signingTime",
    "1.2.840.10045.3.1.7": "secp256r1",
    "1.3.132.0.34": "secp384r1",
    "1.3.132.0.35": "secp521r1"
};

interface AlgInfo { 
    /** 算法 OID 字符串。 */
    oid: string; 
    /** 算法可读名称（未知时与 OID 相同）。 */
    name: string; 
    /** 算法关联的摘要算法名；无则为 null。 */
    digest: string | null; 
    /** 算法类别：rsa、ecdsa、rsa-pss、digest 或 other。 */
    kind: "rsa" | "ecdsa" | "rsa-pss" | "digest" | "other"; 
    /** ECDSA 曲线名（如 secp256r1）。 */
    curve?: string; }

/**
 * 根据 RSA 签名算法 OID 返回其隐含的摘要算法名，未知时返回 null。
 * @param oid RSA 签名算法 OID。
 */
function digestFromRsaSignature(oid: string): string | null {
    if (oid === "1.2.840.113549.1.1.5") return "sha1";
    if (oid === "1.2.840.113549.1.1.11") return "sha256";
    if (oid === "1.2.840.113549.1.1.12") return "sha384";
    if (oid === "1.2.840.113549.1.1.13") return "sha512";
    return null;
}

/**
 * 解析 AlgorithmIdentifier，识别摘要、RSA、RSA-PSS、ECDSA 算法及其参数。
 * @param node AlgorithmIdentifier ASN.1 节点。
 */
function parseAlgorithm(node: Asn1Node): AlgInfo {
    if (node.tagNumber !== 16 || node.children.length === 0) throw new Error("AlgorithmIdentifier 结构非法");
    const oid = node.children[0].tagNumber === 6 ? decodeOid(node.children[0].primitive) : "";
    const name = OID_NAMES[oid] ?? oid;
    const normalizedDigest = normalizeDigestName(oid) || null;
    if (normalizedDigest) return { oid, name, digest: normalizedDigest, kind: "digest" };
    if (oid === "1.2.840.113549.1.1.1") return { oid, name, digest: null, kind: "rsa" };
    if (digestFromRsaSignature(oid)) return { oid, name, digest: digestFromRsaSignature(oid), kind: "rsa" };
    if (oid === "1.2.840.113549.1.1.10") {
        // RSASSA-PSS 参数：hashAlgorithm [0]、maskGenAlgorithm [1]、saltLength [2]、trailerField [3]
        let digest = "sha1";
        let saltLength = 20;
        const params = node.children[1];
        if (params && params.tagNumber === 16) {
            for (const c of params.children) {
                if (c.tagClass !== 2) continue;
                if (c.tagNumber === 0 && c.children[0]?.tagNumber === 16) {
                    const h = parseAlgorithm(c.children[0]);
                    if (h.digest) digest = h.digest;
                } else if (c.tagNumber === 2 && c.children[0]?.tagNumber === 2) {
                    saltLength = Number(decodeInteger(c.children[0].primitive));
                }
            }
        }
        return { oid, name, digest, kind: "rsa-pss" };
    }
    if (oid === "1.2.840.10045.2.1") {
        let curve: string | undefined;
        const params = node.children[1];
        if (params?.tagNumber === 6) curve = OID_NAMES[decodeOid(params.primitive)] ?? decodeOid(params.primitive);
        else if (params?.tagNumber === 16 && params.children.length >= 5) {
            // 某些工具链（如 LibreSSL）会使用显式 EC 参数（素域 + 曲线/阶）
            // 编码，而不是命名曲线 OID。
            try {
                const field = params.children[1];
                const prime = field?.children?.[1]?.tagNumber === 2 ? decodeInteger(field.children[1].primitive) : null;
                const order = params.children[4]?.tagNumber === 2 ? decodeInteger(params.children[4].primitive) : null;
                if (prime !== null && order !== null) {
                    for (const [name, candidate] of Object.entries(CURVES)) {
                        if (candidate.p === prime && candidate.n === order) { curve = name; break; }
                    }
                }
            } catch { /* 曲线未知时保留为空 */ }
        }
        return { oid, name, digest: null, kind: "ecdsa", curve };
    }
    if (oid === "1.2.840.10045.4.1") return { oid, name, digest: "sha1", kind: "ecdsa" };
    if (oid === "1.2.840.10045.4.3.2") return { oid, name, digest: "sha256", kind: "ecdsa" };
    if (oid === "1.2.840.10045.4.3.3") return { oid, name, digest: "sha384", kind: "ecdsa" };
    if (oid === "1.2.840.10045.4.3.4") return { oid, name, digest: "sha512", kind: "ecdsa" };
    return { oid, name, digest: null, kind: "other" };
}

type PublicKeyInfo =
    | { 
        /** 公钥类别判别标签，固定为 rsa。 */
        kind: "rsa"; 
        /** RSA 模数 n。 */
        modulus: bigint; 
        /** RSA 公钥指数 e。 */
        exponent: bigint }
    | { 
        /** 公钥类别判别标签，固定为 ecdsa。 */
        kind: "ecdsa"; 
        /** 椭圆曲线名称（secp256r1 或 secp384r1）。 */
        curve: string; 
        /** 公钥点的 X 坐标。 */
        x: bigint; 
        /** 公钥点的 Y 坐标。 */
        y: bigint; 
        /** 未压缩椭圆曲线点字节（0x04||X||Y）。 */
        pointBytes: Uint8Array; 
        /** 单个坐标的字节长度。 */
        pointLength: number }
    | { 
        /** 不支持的密钥类别判别标签。 */
        kind: "unsupported"; 
        /** 原始算法信息。 */
        algorithm: AlgInfo; 
        /** 不支持的原因说明。 */
        reason: string };

/**
 * 解析 SubjectPublicKeyInfo 并提取 RSA 或 ECDSA 公钥参数；不支持的密钥类型标记为 unsupported。
 * @param node SubjectPublicKeyInfo ASN.1 节点。
 */
function parseSpki(node: Asn1Node): { 
    /** 完整的 SubjectPublicKeyInfo DER 字节。 */
    spkiDer: Uint8Array; 
    /** 解析得到的公钥信息。 */
    key: PublicKeyInfo; 
    /** 公钥对应的算法信息。 */
    algorithm: AlgInfo } {
    if (node.tagNumber !== 16 || node.children.length < 2) throw new Error("SubjectPublicKeyInfo 结构非法");
    const alg = parseAlgorithm(node.children[0]);
    const bitNode = node.children[1];
    if (bitNode.tagNumber !== 3 || bitNode.primitive.length < 1) throw new Error("SPKI subjectPublicKey 非法");
    const unused = bitNode.primitive[0];
    const keyBytes = bitNode.primitive.slice(1, unused ? bitNode.primitive.length - Math.ceil(unused / 8) : undefined);
    if (alg.kind === "rsa") {
        const seq = parseAsn1(keyBytes);
        if (seq.tagNumber !== 16 || seq.children.length < 2) throw new Error("RSA 公钥结构非法");
        const modulus = decodeUnsignedInteger(seq.children[0].primitive);
        const exponent = decodeUnsignedInteger(seq.children[1].primitive);
        if (modulus <= 0n || exponent <= 0n) throw new Error("RSA 公钥模数/指数非法");
        return { spkiDer: node.bytes, key: { kind: "rsa", modulus, exponent }, algorithm: alg };
    }
    if (alg.kind === "ecdsa") {
        const curve = alg.curve ?? "";
        const point = keyBytes;
        if (point.length < 3 || point[0] !== 4) {
            return { spkiDer: node.bytes, key: { kind: "unsupported", algorithm: alg, reason: "仅支持未压缩椭圆曲线点 (0x04||X||Y)" }, algorithm: alg };
        }
        const coordLen = (point.length - 1) / 2;
        if (!Number.isInteger(coordLen)) {
            return { spkiDer: node.bytes, key: { kind: "unsupported", algorithm: alg, reason: "椭圆曲线点长度非法" }, algorithm: alg };
        }
        const x = decodeUnsignedInteger(point.slice(1, 1 + coordLen));
        const y = decodeUnsignedInteger(point.slice(1 + coordLen));
        return { spkiDer: node.bytes, key: { kind: "ecdsa", curve, x, y, pointBytes: point, pointLength: coordLen }, algorithm: alg };
    }
    return { spkiDer: node.bytes, key: { kind: "unsupported", algorithm: alg, reason: `不支持的签名算法 ${alg.name}` }, algorithm: alg };
}

interface CurveParams { 
    /** 椭圆曲线素域模数 p。 */
    p: bigint; 
    /** 曲线方程参数 a。 */
    a: bigint; 
    /** 曲线方程参数 b。 */
    b: bigint; 
    /** 基点的阶 n。 */
    n: bigint; 
    /** 基点 G 的 X 坐标。 */
    gx: bigint; 
    /** 基点 G 的 Y 坐标。 */
    gy: bigint; 
    /** 曲线位长（256 或 384）。 */
    bits: number; }

/**
 * 将可含空白的十六进制字符串解析为 bigint。
 * @param hex 十六进制字符串。
 */
function big(hex: string): bigint { return BigInt("0x" + hex.replace(/\s+/g, "")); }

const CURVES: Record<string, CurveParams> = {
    secp256r1: {
        p: big("FFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFF"),
        a: big("FFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFC"),
        b: big("5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B"),
        n: big("FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551"),
        gx: big("6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296"),
        gy: big("4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5"),
        bits: 256
    },
    secp384r1: {
        p: big("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFFFF0000000000000000FFFFFFFF"),
        a: big("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFFFF0000000000000000FFFFFFFC"),
        b: big("B3312FA7E23EE7E4988E056BE3F82D19181D9C6EFE8141120314088F5013875AC656398D8A2ED19D2A85C8EDD3EC2AEF"),
        n: big("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFC7634D81F4372DDF581A0DB248B0A77AECEC196ACCC52973"),
        gx: big("AA87CA22BE8B05378EB1C71EF320AD746E1D3B628BA79B9859F741E082542A385502F25DBF55296C3A545E3872760AB7"),
        gy: big("3617DE4A96262C6F5D9E98BF9292DC29F8F41DBD289A147CE9DA3113B5F0B8C00A60B1CE1D7E819D7A431D7C90EA0E5F"),
        bits: 384
    }
};

/**
 * 将内部摘要算法名映射为 @jyostudio/io 使用的哈希名称（如 SHA-256）。
 * @param digestName 规范化后的摘要算法名。
 */
function ioHashName(digestName: string): string {
    return digestName === "sha1" ? "SHA-1" : digestName === "sha256" ? "SHA-256" : digestName === "sha384" ? "SHA-384" : "SHA-512";
}

/**
 * 用 ECDSA（P-256/P-384）验证签名，验签失败或出现异常时返回 false。
 * @param key ECDSA 公钥信息。
 * @param digestName 摘要算法名。
 * @param data 被签名数据。
 * @param signature 签名字节（DER 编码）。
 */
function verifyEcdsa(key: Extract<PublicKeyInfo, { 
    /** 公钥类别判别标签，固定为 ecdsa。 */
    kind: "ecdsa" }>, digestName: string, data: Uint8Array, signature: Uint8Array): boolean {
    const curveName = key.curve === "secp256r1" ? "P-256" : key.curve === "secp384r1" ? "P-384" : "";
    if (!curveName) return false;
    try {
        const verifier = ECDsa.fromPublicKey(curveName, key.x, key.y);
        return verifier.verify(data, signature, { hash: ioHashName(digestName), format: "der" });
    } catch {
        return false;
    }
}

/**
 * 用 RSA PKCS#1 v1.5 验证签名，验签失败或出现异常时返回 false。
 * @param key RSA 公钥信息。
 * @param digestName 摘要算法名。
 * @param data 被签名数据。
 * @param signature 签名字节。
 */
function verifyRsaPkcs1(key: Extract<PublicKeyInfo, { 
    /** 公钥类别判别标签，固定为 rsa。 */
    kind: "rsa" }>, digestName: string, data: Uint8Array, signature: Uint8Array): boolean {
    try {
        const verifier = new RSA({ n: key.modulus, e: key.exponent });
        return verifier.verifyPkcs1(data, signature, ioHashName(digestName));
    } catch {
        return false;
    }
}

/**
 * 按算法类型分发到 RSA 或 ECDSA 验签，返回是否成功及失败原因。
 * @param alg 签名算法信息。
 * @param key 公钥信息。
 * @param data 被签名数据。
 * @param signature 签名字节。
 */
function verifySignatureWithKey(alg: AlgInfo, key: PublicKeyInfo, data: Uint8Array, signature: Uint8Array): { 
    /** 验签是否成功。 */
    ok: boolean; 
    /** 验签失败的原因说明。 */
    reason?: string } {
    if (key.kind === "unsupported") return { ok: false, reason: key.reason };
    if (alg.kind === "rsa") {
        if (key.kind !== "rsa") return { ok: false, reason: "密钥类型与 RSA 签名不匹配" };
        if (alg.name === "rsaEncryption" && !alg.digest) {
            return { ok: false, reason: "签名算法未指定摘要（rsaEncryption 仅用于公钥类型）" };
        }
        if (!alg.digest) return { ok: false, reason: "不支持的 RSA 摘要算法" };
        return { ok: verifyRsaPkcs1(key, alg.digest, data, signature) };
    }
    if (alg.kind === "ecdsa") {
        if (key.kind !== "ecdsa") return { ok: false, reason: "密钥类型与 ECDSA 签名不匹配" };
        if (!alg.digest) return { ok: false, reason: "不支持的 ECDSA 摘要算法" };
        if (!CURVES[key.curve]) return { ok: false, reason: `不支持的椭圆曲线 ${key.curve || "<missing>"}` };
        return { ok: verifyEcdsa(key, alg.digest, data, signature) };
    }
    return { ok: false, reason: `不支持的签名算法 ${alg.name}` };
}

// ---------------------------------------------------------------------------
// X.509 证书解析与证书链验证
// ---------------------------------------------------------------------------

interface ParsedCertificate {
        /** 证书的完整 DER 字节。 */
    der: Uint8Array;
        /** 证书 DER 的 SHA-256 摘要（十六进制）。 */
    sha256: string;
        /** 待签名证书主体（TBSCertificate）的 DER 字节。 */
    tbsDer: Uint8Array;
        /** 证书序列号（bigint）。 */
    serial: bigint;
        /** 证书序列号的十六进制文本。 */
    serialHex: string;
        /** 签发者 Name 的 DER 字节。 */
    issuerDer: Uint8Array;
        /** 主体 Name 的 DER 字节。 */
    subjectDer: Uint8Array;
        /** 签发者可读名称。 */
    issuer: string;
        /** 主体可读名称。 */
    subject: string;
        /** 证书有效期起始时间。 */
    notBefore: Date;
        /** 证书有效期截止时间。 */
    notAfter: Date;
        /** 证书中的公钥信息。 */
    publicKey: PublicKeyInfo;
        /** 证书签名算法信息。 */
    signatureAlgorithm: AlgInfo;
        /** 证书签名值字节。 */
    signature: Uint8Array;
        /** 主体密钥标识符（若证书提供）。 */
    subjectKeyIdentifier?: Uint8Array;
}

/**
 * 解析 X.509 DER 证书，提取序列号、签发者/主体、有效期、公钥与签名信息。
 * @param der DER 编码的证书字节。
 */
function parseCertificate(der: Uint8Array): ParsedCertificate {
    const root = parseAsn1(der);
    if (root.tagNumber !== 16 || root.children.length < 3) throw new Error("X.509 证书结构非法");
    const tbs = root.children[0];
    if (tbs.tagNumber !== 16) throw new Error("X.509 TBSCertificate 非法");
    const outerAlg = parseAlgorithm(root.children[1]);
    const sigBit = root.children[2];
    if (sigBit.tagNumber !== 3 || sigBit.primitive.length < 1) throw new Error("X.509 签名值非法");
    const unused = sigBit.primitive[0];
    const signature = sigBit.primitive.slice(1, unused ? sigBit.primitive.length - Math.ceil(unused / 8) : undefined);
    const fields = tbs.children;
    let idx = 0;
    if (fields[idx]?.tagClass === 2 && fields[idx]?.tagNumber === 0) idx++; // 版本
    const serialNode = fields[idx++];
    const tbsSigAlg = parseAlgorithm(fields[idx++]);
    const issuer = fields[idx++];
    const validity = fields[idx++];
    const subject = fields[idx++];
    const spki = fields[idx++];
    if (!serialNode || !issuer || !validity || !subject || !spki || serialNode.tagNumber !== 2 || validity.tagNumber !== 16) {
        throw new Error("X.509 必需字段缺失");
    }
    const notBefore = parseTimeNode(validity.children[0]);
    const notAfter = parseTimeNode(validity.children[1]);
    if (!notBefore || !notAfter) throw new Error("X.509 有效期格式非法");
    const parsedKey = parseSpki(spki);
    let ski: Uint8Array | undefined;
    for (const c of fields.slice(idx)) {
        if (c.tagClass === 2 && c.tagNumber === 3 && c.children[0]?.tagNumber === 16) {
            for (const ext of c.children[0].children) {
                if (ext.tagNumber !== 16 || ext.children.length < 2) continue;
                const oid = ext.children[0].tagNumber === 6 ? decodeOid(ext.children[0].primitive) : "";
                if (oid === "2.5.29.14") {
                    const oct = ext.children[ext.children.length - 1];
                    if (oct.tagNumber === 4) {
                        try {
                            const inner = parseAsn1(oct.primitive);
                            if (inner.tagNumber === 4) ski = inner.primitive.slice();
                        } catch { /* 忽略格式不正确的 SKI */ }
                    }
                }
            }
        }
    }
    const serial = decodeInteger(serialNode.primitive);
    const serialBytes = serialNode.primitive.length > 1 && serialNode.primitive[0] === 0
        ? serialNode.primitive.slice(1) : serialNode.primitive;
    // 上方已解析 tbsSigAlg 以校验结构；验证时以外层算法为准。
    void tbsSigAlg;
    return {
        der,
        sha256: toHex(digestBytes("sha256", der)),
        tbsDer: tbs.bytes,
        serial,
        serialHex: toHex(serialBytes),
        issuerDer: issuer.bytes,
        subjectDer: subject.bytes,
        issuer: formatName(issuer),
        subject: formatName(subject),
        notBefore,
        notAfter,
        publicKey: parsedKey.key,
        signatureAlgorithm: outerAlg,
        signature,
        subjectKeyIdentifier: ski
    };
}

/**
 * 将 PEM、Base64 DER 或 DER 字节形式的信任锚解析为证书列表。
 * @param inputs 信任锚输入列表；未提供时返回空列表。
 */
export function parseTrustedCertificates(inputs: Array<string | Uint8Array> | undefined): ParsedCertificate[] {
    const result: ParsedCertificate[] = [];
    if (!inputs) return result;
    for (const raw of inputs) {
        let der: Uint8Array;
        if (typeof raw === "string") {
            const text = raw.trim();
            if (text.includes("BEGIN CERTIFICATE")) {
                const blocks = text.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g) ?? [];
                if (blocks.length === 0) throw new Error("trustedCertificates PEM 中未找到证书");
                for (const block of blocks) {
                    const body = block.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
                    result.push(parseCertificate(decodeBase64ToBytes(body)));
                }
                continue;
            }
            der = decodeBase64ToBytes(text.replace(/\s+/g, ""));
        } else {
            der = raw;
        }
        result.push(parseCertificate(der));
    }
    return result;
}

// ---------------------------------------------------------------------------
// CMS SignedData 解析
// ---------------------------------------------------------------------------

interface ParsedSignerInfo {
        /** SignerInfo 的版本号。 */
    version: number;
        /** 签名者标识中的签发者 Name DER（按签发者与序列号标识时）。 */
    sidIssuerDer?: Uint8Array;
        /** 签名者标识中的证书序列号。 */
    sidSerial?: bigint;
        /** 签名者标识中的主体密钥标识符（按 SKI 标识时）。 */
    sidSki?: Uint8Array;
        /** 签名者使用的摘要算法。 */
    digestAlgorithm: AlgInfo;
        /** 原始签名流中的 SignedAttributes 编码。 */
    signedAttrsRaw?: Uint8Array;
        /** 以 DER SET 重新编码后的 SignedAttributes 字节。 */
    signedAttrsDer?: Uint8Array;
        /** 签名算法信息。 */
    signatureAlgorithm: AlgInfo;
        /** 签名值字节。 */
    signature: Uint8Array;
        /** SignedAttributes 中的 messageDigest 属性值。 */
    messageDigest?: Uint8Array;
        /** SignedAttributes 中的 contentType 属性值。 */
    contentType?: string;
        /** SignedAttributes 中的 signingTime 属性值。 */
    signingTime?: Date;
}

interface ParsedCms {
        /** ContentInfo 的内容类型（OID 名称，通常为 signedData）。 */
    contentType: string;
        /** 封装内容的类型（如 data）。 */
    eContentType: string;
        /** 封装内容的字节（若存在）。 */
    eContent?: Uint8Array;
        /** 声明的摘要算法名列表。 */
    digestAlgorithms: string[];
        /** CMS 中包含且成功解析的证书列表。 */
    certificates: ParsedCertificate[];
        /** 解析得到的 SignerInfo 列表。 */
    signerInfos: ParsedSignerInfo[];
}

/**
 * 将长度编码为 ASN.1 DER 的定长长度字节。
 * @param length 内容长度（字节）。
 */
function encodeAsn1Length(length: number): Uint8Array {
    if (length < 0x80) return new Uint8Array([length]);
    const bytes: number[] = [];
    let n = length;
    while (n > 0) { bytes.unshift(n & 0xff); n = Math.floor(n / 256); }
    return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

/**
 * 编码 ASN.1 标签字节，支持高位标签号的多字节形式。
 * @param tagClass 标签类别（0–3）。
 * @param constructed 是否为构造类型。
 * @param tagNumber 标签号。
 */
function encodeAsn1Tag(tagClass: number, constructed: boolean, tagNumber: number): Uint8Array {
    const first = (tagClass << 6) | (constructed ? 0x20 : 0) | (tagNumber < 31 ? tagNumber : 31);
    if (tagNumber < 31) return new Uint8Array([first]);
    const parts: number[] = [];
    let n = tagNumber;
    do { parts.unshift(n & 0x7f); n = Math.floor(n / 128); } while (n > 0);
    for (let i = 0; i < parts.length - 1; i++) parts[i] |= 0x80;
    return new Uint8Array([first, ...parts]);
}

/**
 * 将 ASN.1 节点按规范 DER 重新编码（兼容 signedAttrs 的 BER 不定长形式）。
 * @param node 待编码的 ASN.1 节点。
 */
function encodeDerNode(node: Asn1Node): Uint8Array {
    const tag = encodeAsn1Tag(node.tagClass, node.constructed, node.tagNumber);
    if (!node.constructed) {
        const len = encodeAsn1Length(node.primitive.length);
        return concatBytes(tag, len, node.primitive);
    }
    const childParts = node.children.map(encodeDerNode);
    const content = concatBytes(...childParts);
    return concatBytes(tag, encodeAsn1Length(content.length), content);
}

/**
 * 把 CMS SignedAttributes 按 DER SET（标签 0x31）重新编码，而非传输时使用的隐式 [0] 标签。
 * @param node SignedAttributes 节点。
 */
function encodeDerSignedAttributes(node: Asn1Node): Uint8Array {
    // CMS SignedAttributes 是按 DER SET 签名的 SET OF Attribute（标签 0x31），
    // 即使传输时使用的是隐式 [0] 标签。
    const encodedChildren = node.children.map(encodeDerNode);
    encodedChildren.sort((a, b) => {
        const n = Math.min(a.length, b.length);
        for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
        return a.length - b.length;
    });
    const content = concatBytes(...encodedChildren);
    return concatBytes(new Uint8Array([0x31]), encodeAsn1Length(content.length), content);
}

/**
 * 解析 CMS Attribute 集合，返回从属性 OID 到属性节点数组的映射。
 * @param setNode SignedAttributes 集合节点。
 */
function parseAttributes(setNode: Asn1Node): Map<string, Asn1Node[]> {
    const attrs = new Map<string, Asn1Node[]>();
    for (const attr of setNode.children) {
        if (attr.tagNumber !== 16 || attr.children.length < 2) continue;
        if (attr.children[0].tagNumber !== 6) continue;
        const oid = decodeOid(attr.children[0].primitive);
        const values = attr.children[1]?.children ?? [];
        const list = attrs.get(oid) ?? [];
        list.push(...values);
        attrs.set(oid, list);
    }
    return attrs;
}

/**
 * 解析 CMS SignedData 内容，提取摘要算法、证书、签名者信息与封装内容。
 * @param der DER/BER 编码的 CMS 字节。
 */
function parseCmsSignedData(der: Uint8Array): ParsedCms {
    const root = parseAsn1(der);
    if (root.tagNumber !== 16 || root.children.length < 2) throw new Error("CMS ContentInfo 结构非法");
    if (root.children[0].tagNumber !== 6) throw new Error("CMS contentType OID 缺失");
    const contentTypeOid = decodeOid(root.children[0].primitive);
    const contentType = OID_NAMES[contentTypeOid] ?? contentTypeOid;
    if (contentTypeOid !== "1.2.840.113549.1.7.2") {
        throw new Error(`CMS 内容类型不是 SignedData（${contentType}）`);
    }
    const contentWrap = root.children[1];
    const signedDataNode = contentWrap.tagClass === 2 && contentWrap.tagNumber === 0
        ? contentWrap.children[0] : contentWrap;
    if (!signedDataNode || signedDataNode.tagNumber !== 16 || signedDataNode.children.length < 4) {
        throw new Error("CMS SignedData 结构非法");
    }
    const sd = signedDataNode.children;
    let i = 0;
    const versionNode = sd[i++];
    void versionNode;
    const digestAlgsNode = sd[i++];
    if (!digestAlgsNode || digestAlgsNode.tagNumber !== 17) throw new Error("SignedData digestAlgorithms 非法");
    const digestAlgorithms = digestAlgsNode.children.map(n => {
        const alg = parseAlgorithm(n);
        return alg.digest ?? alg.name;
    });
    const encap = sd[i++];
    if (!encap || encap.tagNumber !== 16 || encap.children.length < 1) throw new Error("SignedData encapContentInfo 非法");
    const eContentTypeOid = encap.children[0].tagNumber === 6 ? decodeOid(encap.children[0].primitive) : "";
    const eContentType = OID_NAMES[eContentTypeOid] ?? eContentTypeOid;
    let eContent: Uint8Array | undefined;
    if (encap.children[1]) {
        const wrapper = encap.children[1];
        const inner = wrapper.children[0] ?? wrapper;
        if (inner.tagNumber === 4) eContent = inner.primitive.slice();
    }
    const certificates: ParsedCertificate[] = [];
    let signerInfosNode: Asn1Node | undefined;
    while (i < sd.length) {
        const node = sd[i++];
        if (node.tagClass === 2 && node.tagNumber === 0) {
            for (const certNode of node.children) {
                try { certificates.push(parseCertificate(certNode.bytes)); }
                catch { /* 跳过非 X.509 的证书选择支 */ }
            }
        } else if (node.tagClass === 2 && node.tagNumber === 1) {
            // 忽略 CRL（吊销检查需要外部数据源）。
        } else if (node.tagNumber === 17) {
            signerInfosNode = node;
        }
    }
    if (!signerInfosNode) throw new Error("SignedData signerInfos 缺失");
    const signerInfos: ParsedSignerInfo[] = [];
    for (const si of signerInfosNode.children) {
        if (si.tagNumber !== 16 || si.children.length < 5) throw new Error("CMS SignerInfo 结构非法");
        let p = 0;
        const version = Number(decodeInteger(si.children[p++].primitive));
        const sid = si.children[p++];
        let sidIssuerDer: Uint8Array | undefined;
        let sidSerial: bigint | undefined;
        let sidSki: Uint8Array | undefined;
        if (sid.tagNumber === 16 && sid.children.length >= 2) {
            sidIssuerDer = sid.children[0].bytes;
            sidSerial = decodeInteger(sid.children[1].primitive);
        } else if (sid.tagClass === 2 && sid.tagNumber === 0) {
            sidSki = sid.children[0]?.primitive ?? sid.primitive;
        }
        const digestAlgorithm = parseAlgorithm(si.children[p++]);
        let signedAttrsNode: Asn1Node | undefined;
        if (si.children[p]?.tagClass === 2 && si.children[p]?.tagNumber === 0) {
            signedAttrsNode = si.children[p++];
        }
        const signatureAlgorithm = parseAlgorithm(si.children[p++]);
        const sigNode = si.children[p++];
        if (!sigNode || sigNode.tagNumber !== 4) throw new Error("CMS SignerInfo signature 缺失");
        const signature = sigNode.primitive.slice();
        let signedAttrsDer: Uint8Array | undefined;
        let messageDigest: Uint8Array | undefined;
        let signedContentType: string | undefined;
        let signingTime: Date | undefined;
        if (signedAttrsNode) {
            // 签名对象是 DER SET OF SignedAttributes（标签 0x31）；对 BER 不定长传输
            // 通过完整重编码为规范 DER 来兼容。
            signedAttrsDer = encodeDerSignedAttributes(signedAttrsNode);
            const attrs = parseAttributes(signedAttrsNode);
            messageDigest = attrs.get("1.2.840.113549.1.9.4")?.[0]?.primitive.slice();
            const ct = attrs.get("1.2.840.113549.1.9.3")?.[0];
            if (ct?.tagNumber === 6) signedContentType = decodeOid(ct.primitive);
            const st = attrs.get("1.2.840.113549.1.9.5")?.[0];
            if (st) signingTime = parseTimeNode(st) ?? undefined;
        }
        signerInfos.push({
            version, sidIssuerDer, sidSerial, sidSki, digestAlgorithm,
            signedAttrsRaw: signedAttrsNode?.bytes, signedAttrsDer, signatureAlgorithm, signature,
            messageDigest, contentType: signedContentType, signingTime
        });
    }
    return { contentType, eContentType, eContent, digestAlgorithms, certificates, signerInfos };
}

// ---------------------------------------------------------------------------
// 签名段验证
// ---------------------------------------------------------------------------

/**
 * 按 Part 21 edition 3 第 14 条，取 SIGNATURE 关键字之前的 basic alphabet 字符并编码为字节，作为摘要输入。
 * @param text 完整源文本。
 * @param endOffset SIGNATURE 关键字的起始偏移。
 */
function basicAlphabetContent(text: string, endOffset: number): Uint8Array {
    // Part 21 edition 3 第 14 条：仅对 SIGNATURE 词元之前的 basic alphabet 字符
    // （U+0020..U+007E 与 U+0080..U+10FFFF）计算摘要。
    const prefix = text.slice(0, endOffset);
    let out = "";
    for (const ch of prefix) {
        const cp = ch.codePointAt(0)!;
        if ((cp >= 0x20 && cp <= 0x7e) || cp >= 0x80) out += ch;
    }
    return encodeText(out);
}

/**
 * 从 SIGNATURE 段载荷中去掉注释、空白与 PEM 头尾行，拼接出连续的 Base64 字符串。
 * @param payload SIGNATURE 段的原始载荷文本。
 */
function extractSignatureBase64(payload: string): string {
    const cleaned = payload.replace(/\/\*[\s\S]*?\*\//g, "");
    const lines = cleaned.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const out: string[] = [];
    for (const line of lines) {
        if (/^-----BEGIN [^-]+-----$/.test(line) || /^-----END [^-]+-----$/.test(line)) continue;
        out.push(line.replace(/\s+/g, ""));
    }
    return out.join("");
}

/**
 * 按 SignerInfo 的签名者标识（主体密钥标识符，或签发者与序列号）匹配证书。
 * @param cert 候选证书。
 * @param si 签名者信息。
 */
function certificateMatchesSigner(cert: ParsedCertificate, si: ParsedSignerInfo): boolean {
    if (si.sidSki && cert.subjectKeyIdentifier && bytesEqual(cert.subjectKeyIdentifier, si.sidSki)) return true;
    if (si.sidIssuerDer && si.sidSerial !== undefined) {
        return bytesEqual(cert.issuerDer, si.sidIssuerDer) && cert.serial === si.sidSerial;
    }
    return false;
}

/**
 * 从叶证书向上验证签发者签名与有效期，检查证书链是否终止于信任锚，并收集错误。
 * @param leaf 待验证的叶证书。
 * @param allCerts 可用的证书集合。
 * @param trustAnchors 信任锚证书集合。
 * @param time 用于有效期校验的时间。
 * @param allowExpired 是否跳过有效期检查。
 */
function verifyCertificateChain(
    leaf: ParsedCertificate,
    allCerts: ParsedCertificate[],
    trustAnchors: ParsedCertificate[],
    time: Date,
    allowExpired: boolean
): { 
    /** 证书链是否受信任。 */
    trusted: boolean; 
    /** 证书链信任状态（trusted/untrusted/no-trust-anchor/unknown）。 */
    trustStatus: StepSignatureSignerRecord["trustStatus"]; 
    /** 验证时构建的证书链主体名称列表。 */
    chain: string[]; 
    /** 证书链验证中收集的错误消息。 */
    errors: string[]; 
    /** 证书在验证时间是否处于有效期内。 */
    validAtTime: boolean } {
    const errors: string[] = [];
    let validAtTime = true;
    const chain: string[] = [];
    const anchorHashes = new Set(trustAnchors.map(c => c.sha256));
    const anchorDers = new Map(trustAnchors.map(c => [toHex(c.der), c]));
    const seen = new Set<string>();
    let current: ParsedCertificate | undefined = leaf;
    let trusted = false;
    let trustStatus: StepSignatureSignerRecord["trustStatus"] = trustAnchors.length === 0 ? "no-trust-anchor" : "untrusted";
    for (let depth = 0; depth < 16 && current; depth++) {
        chain.push(current.subject || current.sha256);
        if (anchorHashes.has(current.sha256) || anchorDers.has(toHex(current.der))) {
            trusted = true;
            trustStatus = "trusted";
            break;
        }
        const now = time.getTime();
        if (!allowExpired && (now < current.notBefore.getTime() || now > current.notAfter.getTime())) {
            validAtTime = false;
            errors.push(`证书 ${current.subject || current.sha256} 不在有效期内（${current.notBefore.toISOString()} .. ${current.notAfter.toISOString()}）`);
        }
        if (seen.has(current.sha256)) { errors.push("证书链存在循环"); break; }
        seen.add(current.sha256);
        if (bytesEqual(current.issuerDer, current.subjectDer)) {
            // 自签名根证书不在信任锚中。
            break;
        }
        // 优先从信任锚中寻找签发者，其次从内嵌证书中寻找。
        const candidates = [...trustAnchors, ...allCerts].filter(c => !bytesEqual(c.subjectDer, current!.subjectDer) || !bytesEqual(c.der, current!.der));
        let issuer: ParsedCertificate | undefined;
        let sawIssuerName = false;
        for (const candidate of candidates) {
            if (!bytesEqual(candidate.subjectDer, current.issuerDer)) continue;
            sawIssuerName = true;
            const check = verifySignatureWithKey(current.signatureAlgorithm, candidate.publicKey, current.tbsDer, current.signature);
            if (check.ok) { issuer = candidate; break; }
        }
        if (!issuer) {
            if (sawIssuerName) errors.push(`证书 ${current.subject || current.sha256} 的签发者签名验证失败或不受支持`);
            else errors.push(`找不到签发者证书：${current.issuer || "<unknown>"}`);
            trustStatus = trustAnchors.length === 0 ? "no-trust-anchor" : "untrusted";
            break;
        }
        current = issuer;
    }
    if (!current && !trusted) trustStatus = trustAnchors.length === 0 ? "no-trust-anchor" : "untrusted";
    // 即使叶证书本身就是信任锚，也校验叶证书有效期吗？信任锚可直接信任。
    const now = time.getTime();
    const leafValid = allowExpired || (now >= leaf.notBefore.getTime() && now <= leaf.notAfter.getTime());
    if (!leafValid) validAtTime = false;
    return { trusted, trustStatus, chain, errors, validAtTime };
}

/**
 * 将 Date、字符串或时间戳形式的验证时间解析为 Date；无效输入抛出 TypeError。
 * @param input 验证时间输入。
 */
function resolveVerificationTime(input: StepSignatureVerificationOptions["verificationTime"]): Date {
    if (input === undefined) return new Date();
    const date = input instanceof Date ? input : new Date(input);
    if (!Number.isFinite(date.getTime())) throw new TypeError("verificationTime 不是有效日期。");
    return date;
}

/**
 * 解析一个 SIGNATURE 段（可选执行验证）并生成验证或检查记录。
 * @param raw 原始 SIGNATURE 段。
 * @param index 段序号（从 0 开始）。
 * @param request 验证选项；为 null 时只解析 CMS 元数据。
 * @param sourceUri 可选的来源文档 URI。
 */
function createSignatureRecord(
    raw: StepRawSignature,
    index: number,
    request: StepSignatureVerificationOptions | null,
    sourceUri?: string
): StepSignatureVerificationRecord {
    const content = basicAlphabetContent(raw.sourceText, raw.startOffset);
    const record: StepSignatureVerificationRecord = {
        index,
        sourceUri: raw.sourceUri ?? sourceUri,
        startOffset: raw.startOffset,
        endOffset: raw.endOffset,
        verificationRequested: request !== null,
        parsed: false,
        payloadFormat: "unknown",
        contentType: null,
        eContentType: null,
        digestAlgorithms: [],
        certificateCount: 0,
        signerCount: 0,
        contentBytes: content.length,
        contentDigestAlgorithm: null,
        contentDigestHex: null,
        verified: false,
        trusted: null,
        status: "not-requested",
        errors: [],
        signers: []
    };

    let cms: ParsedCms | null = null;
    try {
        const base64 = extractSignatureBase64(raw.payload);
        if (!base64) throw new Error("SIGNATURE 段不含 Base64 内容");
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error("SIGNATURE 段不是合法 Base64");
        const der = decodeBase64ToBytes(base64);
        cms = parseCmsSignedData(der);
        record.parsed = true;
        record.payloadFormat = "cms";
        record.contentType = cms.contentType;
        record.eContentType = cms.eContentType;
        record.digestAlgorithms = cms.digestAlgorithms;
        record.certificateCount = cms.certificates.length;
        record.signerCount = cms.signerInfos.length;
    } catch (error) {
        record.errors.push(`CMS 解析失败: ${error instanceof Error ? error.message : String(error)}`);
        if (request !== null) record.status = "invalid";
        return record;
    }
    if (request === null) return record;

    try {
        const time = resolveVerificationTime(request.verificationTime);
        const trustedAnchors = parseTrustedCertificates(request.trustedCertificates);
        const allCerts = cms.certificates;
        const requireAll = request.requireAllSigners !== false;
        let allValid = true;
        let anyTrusted = false;
        let allTrusted = true;
        let trustEvaluated = trustedAnchors.length > 0;
        if (cms.signerInfos.length === 0) {
            record.errors.push("SignedData 不含 SignerInfo");
            allValid = false;
        }
        for (let si = 0; si < cms.signerInfos.length; si++) {
            const signer = cms.signerInfos[si];
            const signerRec: StepSignatureSignerRecord = {
                index: si,
                digestAlgorithm: signer.digestAlgorithm.digest ?? signer.digestAlgorithm.name,
                signatureAlgorithm: signer.signatureAlgorithm.name,
                signatureAlgorithmSupported: signer.signatureAlgorithm.kind !== "other" && signer.signatureAlgorithm.kind !== "rsa-pss",
                certificateSubject: null,
                certificateIssuer: null,
                certificateSerial: null,
                certificateValidAtTime: false,
                messageDigestMatches: false,
                signatureValid: false,
                certificateChainTrusted: null,
                trustStatus: "unknown",
                certificateChain: [],
                errors: []
            };
            const digestName = signer.digestAlgorithm.digest;
            let digestOk = false;
            if (!digestName) {
                signerRec.errors.push(`不支持的摘要算法 ${signer.digestAlgorithm.name}`);
            } else {
                const actualDigest = digestBytes(digestName, content);
                record.contentDigestAlgorithm = digestName;
                record.contentDigestHex = toHex(actualDigest);
                if (cms.eContent && !bytesEqual(cms.eContent, content)) {
                    signerRec.errors.push("CMS eContent 与外部签名内容不一致（Part 21 要求 detached/external content）");
                }
                if (signer.messageDigest) {
                    digestOk = bytesEqual(signer.messageDigest, actualDigest) && (!cms.eContent || bytesEqual(cms.eContent, content));
                    if (!digestOk) signerRec.errors.push("messageDigest 摘要与 SIGNATURE 前内容不匹配（内容被篡改）");
                } else {
                    signerRec.errors.push("SignerInfo 缺少 messageDigest 签名属性");
                }
                signerRec.messageDigestMatches = digestOk;
                if (signer.contentType && signer.contentType !== "1.2.840.113549.1.7.1") {
                    signerRec.errors.push(`signedAttrs contentType 非 id-data（${signer.contentType}）`);
                    digestOk = false;
                }
            }
            const matched = allCerts.filter(c => certificateMatchesSigner(c, signer));
            const cert = matched[0];
            if (!cert) {
                signerRec.errors.push("未在 CMS certificates 中找到与 SignerInfo.sid 匹配的证书");
            } else {
                signerRec.certificateSubject = cert.subject || null;
                signerRec.certificateIssuer = cert.issuer || null;
                signerRec.certificateSerial = cert.serialHex;
                const chainResult = verifyCertificateChain(cert, allCerts, trustedAnchors, time, request.allowExpiredCertificates === true);
                signerRec.certificateChain = chainResult.chain;
                signerRec.trustStatus = chainResult.trustStatus;
                signerRec.certificateChainTrusted = chainResult.trusted;
                signerRec.certificateValidAtTime = chainResult.validAtTime;
                if (chainResult.errors.length > 0) signerRec.errors.push(...chainResult.errors);
                const certificateTimeValid = chainResult.validAtTime;
                if (!certificateTimeValid && !chainResult.errors.some(e => e.includes("不在有效期内"))) {
                    // 证书本身即为信任锚时 verifyCertificateChain 会在循环开头直接信任并跳过有效期检查，
                    // 但作为签名叶子证书，其有效期仍由末尾的 leafValid 计算给出。
                    signerRec.errors.push(`证书 ${cert.subject || cert.sha256} 不在有效期内`);
                }
                if (!trustedAnchors.length) trustEvaluated = false;
                if (chainResult.trusted) anyTrusted = true; else allTrusted = false;
                if (!chainResult.trusted && request.requireTrustedCertificate) {
                    signerRec.errors.push("签名证书链未终止于提供的信任锚");
                    digestOk = false;
                }
                const signatureInput = signer.signedAttrsDer ?? content;
                const effectiveSigAlg: AlgInfo = signer.signatureAlgorithm.kind === "rsa" && !signer.signatureAlgorithm.digest && signer.digestAlgorithm.digest
                    ? { ...signer.signatureAlgorithm, digest: signer.digestAlgorithm.digest }
                    : signer.signatureAlgorithm;
                const sigCheck = verifySignatureWithKey(effectiveSigAlg, cert.publicKey, signatureInput, signer.signature);
                signerRec.signatureValid = sigCheck.ok && digestOk && certificateTimeValid;
                signerRec.signatureAlgorithmSupported = sigCheck.ok || !sigCheck.reason?.includes("不支持");
                if (!sigCheck.ok) signerRec.errors.push(sigCheck.reason ?? "签名数学验证失败");
                else if (!digestOk) signerRec.errors.push("签名数学有效但摘要/信任条件未满足");
                else if (!certificateTimeValid) signerRec.errors.push("签名证书有效期检查未通过");
            }
            if (!signerRec.signatureValid) allValid = false;
            record.signers.push(signerRec);
        }
        record.verified = allValid || (!requireAll && record.signers.some(s => s.signatureValid));
        record.trusted = !trustEvaluated ? (anyTrusted ? true : false) : (allTrusted && record.signers.length > 0 && allValid ? true : false);
        if (!trustEvaluated) {
            record.trusted = false;
            if (!record.errors.some(e => e.includes("信任"))) record.errors.push("未提供信任锚（trustedCertificates），仅完成摘要与签名数学验证");
        } else if (!record.trusted) {
            record.errors.push("签名证书链未受信任");
        }
        if (!record.verified) {
            record.status = "invalid";
            record.errors.push("签名验证失败");
        } else if (request.requireTrustedCertificate && !record.trusted) {
            record.status = "invalid";
            record.errors.push("要求可信证书但未通过证书链信任验证");
        } else {
            record.status = record.trusted ? "valid" : "valid-untrusted";
        }
    } catch (error) {
        record.verified = false;
        record.status = "invalid";
        record.errors.push(`验证异常: ${error instanceof Error ? error.message : String(error)}`);
    }
    return record;
}

/**
 * 解析或验证文档中的所有 SIGNATURE 段；未给出选项时仅解析 CMS 元数据，验证失败时按 failurePolicy 决定抛出 StepError 还是仅记录。
 * @param doc 根 StepDocument。
 * @param options 验证选项；true 使用默认选项，false/null 仅检查元数据。
 */
export function verifyStepSignatures(
    doc: StepDocument,
    options?: StepSignatureVerificationOptions | boolean | null
): StepSignatureVerificationRecord[] {
    const request: StepSignatureVerificationOptions | null =
        options === true ? {} : (options && typeof options === "object" ? options : null);
    const records = doc.rawSignatures.map((raw, i) => createSignatureRecord(raw, i, request, doc.sourceUri));
    if (request !== null) {
        const failures = records.filter(r => r.status === "invalid");
        if (failures.length > 0 && request.failurePolicy !== "record") {
            const first = failures[0];
            const why = first.errors.join("; ") || "未知错误";
            throw new StepError(
                `STEP SIGNATURE #${first.index + 1} 验证失败: ${why}。`,
                { offset: first.startOffset }
            );
        }
    }
    return records;
}

/**
 * 仅检查文档中所有 SIGNATURE 段的 CMS 元数据，不强制验证。
 * @param doc 根 StepDocument。
 */
export function inspectStepSignatures(doc: StepDocument): StepSignatureVerificationRecord[] {
    return doc.rawSignatures.map((raw, i) => createSignatureRecord(raw, i, null, doc.sourceUri));
}
