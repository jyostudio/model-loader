import { type StepDocument } from "./part21.js";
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
/**
 * 按算法名或 OID 计算数据摘要并返回字节数组；未知算法抛出 Error。
 * @param algorithm 摘要算法名或 OID（SHA-1/256/384/512）。
 * @param data 待计算摘要的数据。
 */
export declare function digestBytes(algorithm: string, data: Uint8Array): Uint8Array;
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
    curve?: string;
}
type PublicKeyInfo = {
    /** 公钥类别判别标签，固定为 rsa。 */
    kind: "rsa";
    /** RSA 模数 n。 */
    modulus: bigint;
    /** RSA 公钥指数 e。 */
    exponent: bigint;
} | {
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
    pointLength: number;
} | {
    /** 不支持的密钥类别判别标签。 */
    kind: "unsupported";
    /** 原始算法信息。 */
    algorithm: AlgInfo;
    /** 不支持的原因说明。 */
    reason: string;
};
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
 * 将 PEM、Base64 DER 或 DER 字节形式的信任锚解析为证书列表。
 * @param inputs 信任锚输入列表；未提供时返回空列表。
 */
export declare function parseTrustedCertificates(inputs: Array<string | Uint8Array> | undefined): ParsedCertificate[];
/**
 * 解析或验证文档中的所有 SIGNATURE 段；未给出选项时仅解析 CMS 元数据，验证失败时按 failurePolicy 决定抛出 StepError 还是仅记录。
 * @param doc 根 StepDocument。
 * @param options 验证选项；true 使用默认选项，false/null 仅检查元数据。
 */
export declare function verifyStepSignatures(doc: StepDocument, options?: StepSignatureVerificationOptions | boolean | null): StepSignatureVerificationRecord[];
/**
 * 仅检查文档中所有 SIGNATURE 段的 CMS 元数据，不强制验证。
 * @param doc 根 StepDocument。
 */
export declare function inspectStepSignatures(doc: StepDocument): StepSignatureVerificationRecord[];
export {};
