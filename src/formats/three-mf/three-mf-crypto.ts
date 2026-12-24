/**
 * 3MF Secure Content Extension（命名空间 2019/04）解析与解密。
 *
 * 规范流程：
 * - `_rels/.rels` 中 `http://schemas.microsoft.com/3dmanufacturing/2019/04/keystore` 关系指向 Key Store part；
 *   `[Content_Types].xml` 中 `application/vnd.ms-package.3dmanufacturing-keystore+xml` 作为回退。
 * - Key Store `<keystore uuid>` 包含 `<consumer>` 与 `<resourcedatagroup keyuuid>`；每组包含若干
 *   `<accessright consumerindex><kekparams/><cipherdata><CipherValue>`（用 KEK 包装 CEK）与
 *   `<resourcedata path><cekparams encryptionalgorithm compression><iv/><tag/><aad/>`。
 * - 加密 part 使用 3MF Cipher File Format（`%3McF` 魔数 + 版本 0 + uint32LE 头长 + 保留头 + 密文）。
 *
 * 支持算法：
 * - 内容加密：AES-256-GCM（规范最低要求）、AES-192-GCM、AES-128-GCM、AES-256/192/128-CBC（PKCS#7）。
 * - 压缩：none / deflate（解密后 inflate，兼容 raw deflate 与 zlib 包装）。
 * - CEK 包装：RSA-OAEP（MGF1-SHA1/SHA224/SHA256/SHA384/SHA512 + 可选独立摘要，兼容
 *   `rsa-oaep-mgf1p` 与 `rsa-oaep`）、RSA PKCS#1 v1.5、AES Key Wrap RFC 3394（128/192/256），
 *   或直接提供 CEK（keyStore 按 keyuuid / path 映射或 options.secureContentKey 原始密钥）。
 *
 * 密钥输入（均不会写回模型）：
 * - `options.secureContentKey`：32/24/16 字节原始 CEK（Uint8Array/ArrayBuffer/ArrayBufferView，
 *   或 `base64:...`/`hex:...` 字符串；也可为 JWK oct `{kty:"oct",k}`）、RSA 私钥（PEM/JWK/组件对象），
 *   或口令字符串（用于对称 KEK 的 PBKDF2 派生；也作为 ZIP 密码候选）。
 * - `options.password` / `options.passwords`：口令（对称 KEK 派生与 ZIP 加密条目）。
 * - `options.keyStore`：结构化 `{ keys, contentEncryptionKeys, privateKeys, keyEncryptionKeys, consumers, passwords }`
 *   或扁平映射（键可为 keyuuid / 资源 path / consumerid / keyid）。
 *
 * 对称 KEK（AES-KW）口令派生：PBKDF2-HMAC-<hash>（默认 SHA-256），迭代次数取 `<kekparams iterations>`
 * （默认 10000），salt 取 `<kekparams salt>`（base64，缺省为 keyuuid 的 UTF-8 字节）。
 * 这些扩展属性位于 kekparams 的 anyAttribute 中，是规范允许的厂商/消费者约定。
 */
import {
    Aes,
    AesGcm,
    RSA,
    SHA1,
    SHA256,
    SHA384,
    SHA512,
    importKeyPem,
    pbkdf2,
    type ZipPassword
} from "@jyostudio/io";
import type { ModelLoadOptions } from "../../core/load-options.js";
import { decodeText, toUint8Array } from "../../utils/binary.js";
import {
    decodeBase64Strict as decodeBase64StrictShared,
    encodeBase64 as encodeBase64Shared
} from "../../utils/base64.js";
import {
    findXmlChild,
    findXmlDescendant,
    getXmlAttributeByLocalName,
    getXmlText,
    parseXml,
    type XmlElement
} from "../../utils/xml.js";
import { normalizeZipPath, resolveOpcTarget } from "../../utils/zip.js";
import { inflateRaw, zlibInflate } from "../../utils/inflate.js";
import type { ThreeMFZipReader } from "./three-mf-zip.js";

export type ThreeMFKeyMaterial =
    | string
    | Uint8Array
    | ArrayBuffer
    | ArrayBufferView
    | Record<string, any>;

export interface ThreeMFKeyStoreConsumerInput {
    /** 密钥消费者的标识符，用于与 Key Store 中 `<consumer consumerid>` 匹配。 */
    consumerid?: string;
    /** 密钥消费者的密钥标识符，用于匹配 `<consumer keyid>`。 */
    keyid?: string;
    /** 该消费者的 RSA 私钥材料（PEM、JWK 或含 RSA 分量的对象）。 */
    privateKey?: ThreeMFKeyMaterial;
    /** 该消费者使用的对称密钥或直接 CEK 材料。 */
    key?: ThreeMFKeyMaterial;
    /** 该消费者对应的口令，用于派生对称 KEK 或解密加密 ZIP 条目。 */
    password?: string | Uint8Array;
}

export interface ThreeMFSecureKeyStore {
    /** 按 keyuuid、资源路径或 consumerid 索引的通用密钥映射。 */
    keys?: Record<string, ThreeMFKeyMaterial>;
    /** 按 keyuuid 或资源路径索引的直接内容加密密钥（CEK）。 */
    contentEncryptionKeys?: Record<string, ThreeMFKeyMaterial>;
    /** 按 keyuuid、资源路径或 consumerid 索引的 RSA 私钥材料。 */
    privateKeys?: Record<string, ThreeMFKeyMaterial>;
    /** 按 keyuuid 或 consumerid 索引的密钥加密密钥（KEK）材料。 */
    keyEncryptionKeys?: Record<string, ThreeMFKeyMaterial>;
    /** 逐消费者声明密钥或口令的列表。 */
    consumers?: ThreeMFKeyStoreConsumerInput[];
    /** 额外的候选口令列表。 */
    passwords?: Array<string | Uint8Array>;
    /** 所有消费者均可尝试的默认 RSA 私钥材料。 */
    privateKey?: ThreeMFKeyMaterial;
    /** 允许以自定义键名提供扩展的密钥材料或消费者配置。 */
    [key: string]: unknown;
}

export interface ThreeMFSecureContentOptions {
    /** 直接 CEK / RSA 私钥 / 口令（见模块头注释）。 */
    secureContentKey?: ThreeMFKeyMaterial | ThreeMFKeyMaterial[];
    /** 口令（对称 KEK 派生与 ZIP 条目解密）。 */
    password?: string | Uint8Array;
    /** 多个候选口令。 */
    passwords?: Array<string | Uint8Array>;
    /** 密钥库映射。 */
    keyStore?: ThreeMFSecureKeyStore;
    /** 缺少可用密钥时的策略（默认 error：抛出明确错误）。 */
    onMissingSecureContentKey?: "error" | "skip";
}

export interface ThreeMFLoadOptions extends ModelLoadOptions, ThreeMFSecureContentOptions {}

export const SECURE_CONTENT_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/securecontent/2019/04";
const KEYSTORE_RELATIONSHIP = "http://schemas.microsoft.com/3dmanufacturing/2019/04/keystore";
const ENCRYPTED_FILE_RELATIONSHIP = "http://schemas.openxmlformats.org/package/2006/relationships/encryptedfile";
const KEYSTORE_CONTENT_TYPE = "application/vnd.ms-package.3dmanufacturing-keystore+xml";
const CIPHER_MAGIC = [0x25, 0x33, 0x4d, 0x63, 0x46]; // "%3McF"

const ENCRYPTION_ALGORITHMS: Record<string, {
    /** 该内容加密算法要求的 CEK 长度（字节）。 */
    keyBytes: number;
    /** 内容加密模式：`gcm` 或 `cbc`。 */
    mode: "gcm" | "cbc"
}> = {
    "http://www.w3.org/2009/xmlenc11#aes256-gcm": { keyBytes: 32, mode: "gcm" },
    "http://www.w3.org/2009/xmlenc11#aes192-gcm": { keyBytes: 24, mode: "gcm" },
    "http://www.w3.org/2009/xmlenc11#aes128-gcm": { keyBytes: 16, mode: "gcm" },
    "http://www.w3.org/2001/04/xmlenc#aes256-gcm": { keyBytes: 32, mode: "gcm" },
    "http://www.w3.org/2001/04/xmlenc#aes192-gcm": { keyBytes: 24, mode: "gcm" },
    "http://www.w3.org/2001/04/xmlenc#aes128-gcm": { keyBytes: 16, mode: "gcm" },
    "http://www.w3.org/2001/04/xmlenc#aes256-cbc": { keyBytes: 32, mode: "cbc" },
    "http://www.w3.org/2001/04/xmlenc#aes192-cbc": { keyBytes: 24, mode: "cbc" },
    "http://www.w3.org/2001/04/xmlenc#aes128-cbc": { keyBytes: 16, mode: "cbc" },
    "http://www.w3.org/2009/xmlenc11#aes256-cbc": { keyBytes: 32, mode: "cbc" },
    "http://www.w3.org/2009/xmlenc11#aes192-cbc": { keyBytes: 24, mode: "cbc" },
    "http://www.w3.org/2009/xmlenc11#aes128-cbc": { keyBytes: 16, mode: "cbc" }
};

const WRAPPING_ALGORITHMS = new Set([
    "http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p",
    "http://www.w3.org/2009/xmlenc11#rsa-oaep",
    "http://www.w3.org/2001/04/xmlenc#rsa-oaep",
    "http://www.w3.org/2001/04/xmlenc#rsa-1_5",
    "http://www.w3.org/2001/04/xmlenc#aes128-kw",
    "http://www.w3.org/2001/04/xmlenc#aes192-kw",
    "http://www.w3.org/2001/04/xmlenc#aes256-kw",
    "http://www.w3.org/2001/04/xmlenc#kw-aes128",
    "http://www.w3.org/2001/04/xmlenc#kw-aes192",
    "http://www.w3.org/2001/04/xmlenc#kw-aes256"
]);

const HASH_URI_MAP: Record<string, HashName> = {
    "http://www.w3.org/2000/09/xmldsig#sha1": "SHA-1",
    "http://www.w3.org/2001/04/xmlenc#sha256": "SHA-256",
    "http://www.w3.org/2001/04/xmldsig-more#sha384": "SHA-384",
    "http://www.w3.org/2001/04/xmlenc#sha512": "SHA-512"
};
const MGF_URI_MAP: Record<string, HashName> = {
    "http://www.w3.org/2009/xmlenc11#mgf1sha1": "SHA-1",
    "http://www.w3.org/2009/xmlenc11#mgf1sha224": "SHA-224",
    "http://www.w3.org/2009/xmlenc11#mgf1sha256": "SHA-256",
    "http://www.w3.org/2009/xmlenc11#mgf1sha384": "SHA-384",
    "http://www.w3.org/2009/xmlenc11#mgf1sha512": "SHA-512"
};
type HashName = "SHA-1" | "SHA-224" | "SHA-256" | "SHA-384" | "SHA-512";

interface ParsedAccessRight {
    /** `accessright` 引用的消费者在 Key Store `consumer` 列表中的下标。 */
    consumerindex: number;
    /** KEK 包装算法 URI（RSA-OAEP、RSA PKCS#1 v1.5 或 AES Key Wrap）。 */
    wrappingAlgorithm: string;
    /** RSA-OAEP 的 MGF1 摘要算法 URI（可选）。 */
    mgfAlgorithm?: string;
    /** RSA-OAEP 的 OAEP 摘要算法 URI（可选）。 */
    digestMethod?: string;
    /** 被包装的 CEK 密文字节（`CipherValue` 的 Base64 解码结果）。 */
    cipherValue: Uint8Array;
    /** `<kekparams>` 上除已知属性外的厂商扩展属性（如 PBKDF2 的 salt、iterations）。 */
    extraAttributes: Record<string, string>;
}

interface ParsedResourceData {
    /** `<resourcedata path>` 声明的原始资源路径。 */
    path: string;
    /** 按 OPC 规则规范化后的 ZIP 条目路径。 */
    canonicalPath: string;
    /** 内容加密算法 URI。 */
    encryptionAlgorithm: string;
    /** 解密后明文采用的压缩方式：`none` 或 `deflate`。 */
    compression: "none" | "deflate";
    /** AES-GCM/CBC 使用的初始化向量字节。 */
    iv?: Uint8Array;
    /** AES-GCM 认证标签字节。 */
    tag?: Uint8Array;
    /** AES-GCM 附加认证数据字节。 */
    aad?: Uint8Array;
    /** `<cekparams>` 上的额外属性（保留原始信息）。 */
    extraAttributes: Record<string, string>;
    /** 该资源所属的资源数据组（携带 keyuuid 与访问权限）。 */
    group: ParsedResourceDataGroup;
    /** 是否已成功解密（成功解密后置为 true）。 */
    decrypted: boolean;
    /** 成功解密所用的 CEK 来源描述。 */
    decryptedBy?: string;
    /** 解密并解压后的明文字节数。 */
    outputBytes?: number;
    /** 最近一次解密失败的错误信息。 */
    error?: string;
}

interface ParsedResourceDataGroup {
    /** 该资源数据组使用的密钥 UUID。 */
    keyuuid: string;
    /** 允许访问该组资源的消费者访问权限列表。 */
    accessRights: ParsedAccessRight[];
    /** 该组包含的加密资源列表。 */
    resources: ParsedResourceData[];
}

interface ParsedKeyStore {
    /** Key Store part 在包内的路径。 */
    path: string;
    /** `<keystore uuid>` 声明的密钥库 UUID。 */
    uuid?: string;
    /** Key Store 中声明的消费者列表。 */
    consumers: Array<{
        /** 消费者标识（`consumerid` 属性）。 */
        consumerid?: string;
        /** 消费者密钥标识（`keyid` 属性）。 */
        keyid?: string;
        /** `<consumer>` 下 `<keyvalue>` 的文本（通常为公钥）。 */
        keyvalue?: string
    }>;
    /** Key Store 中的全部资源数据组。 */
    groups: ParsedResourceDataGroup[];
    /** 规范化路径到资源数据的索引，用于快速查找加密分区。 */
    resourcesByPath: Map<string, ParsedResourceData>;
}

export interface SecureContentMetadata {
    /** Key Store part 的包内路径。 */
    keystorePath: string;
    /** Key Store 的 UUID（存在时提供）。 */
    keystoreUuid?: string;
    /** Key Store 中消费者的摘要信息。 */
    consumers: Array<{
        /** 消费者在 Key Store 中的下标（对应 `consumerindex`）。 */
        index: number;
        /** 消费者的标识符。 */
        consumerid?: string;
        /** 消费者的密钥标识符。 */
        keyid?: string;
        /** 该消费者是否带有非空的 `<keyvalue>` 公钥。 */
        hasPublicKey: boolean
    }>;
    /** 资源数据组及其访问权限、资源列表的元数据。 */
    resourceDataGroups: Array<{
        /** 资源数据组的密钥 UUID。 */
        keyuuid: string;
        /** 该组的访问权限元数据。 */
        accessRights: Array<{
            /** 访问权限引用的消费者下标。 */
            consumerindex: number;
            /** KEK 包装算法 URI。 */
            wrappingAlgorithm: string;
            /** MGF1 摘要算法 URI（设置时）。 */
            mgfAlgorithm?: string;
            /** OAEP 摘要算法 URI（设置时）。 */
            digestMethod?: string;
            /** `CipherValue` 解码后的字节数。 */
            cipherValueBytes: number;
        }>;
        /** 该组中加密资源的元数据。 */
        resources: Array<{
            /** `resourcedata` 声明的原始路径。 */
            path: string;
            /** 规范化后的包内路径。 */
            resolvedPath: string;
            /** 内容加密算法 URI。 */
            encryptionAlgorithm: string;
            /** 压缩方式（`none` 或 `deflate`）。 */
            compression: string;
            /** IV 字节数，未提供时为 null。 */
            ivBytes: number | null;
            /** GCM 标签字节数，未提供时为 null。 */
            tagBytes: number | null;
            /** AAD 字节数，未提供时为 null。 */
            aadBytes: number | null;
            /** 该资源是否已成功解密。 */
            decrypted: boolean;
            /** 成功解密所用密钥来源的描述。 */
            decryptedBy?: string;
            /** 解密并解压后的明文字节数。 */
            outputBytes?: number;
            /** 解密失败时记录的错误信息。 */
            error?: string;
        }>;
    }>;
    /** 根关系中 `EncryptedFile` 关系指向的 part 路径列表。 */
    encryptedFileRelationshipTargets: string[];
    /** 已解密 part 的记录列表。 */
    decryptedParts: Array<{
        /** 被解密 part 的包内路径。 */
        path: string;
        /** 所用解包/解密方式的描述。 */
        decryption: string;
        /** 该 part 使用的内容加密算法 URI。 */
        encryptionAlgorithm: string;
        /** 该 part 解密后使用的压缩方式。 */
        compression: string;
        /** 解密后明文的字节长度。 */
        byteLength: number;
    }>;
    /** 当前实现支持的内容加密算法 URI 列表。 */
    supportedEncryptionAlgorithms: string[];
    /** 当前实现支持的 KEK 包装算法 URI 列表。 */
    supportedWrappingAlgorithms: string[];
    /** 固定为 false，表示密钥不会写回模型。 */
    keysStoredInModel: false;
}

export interface SecureContentDiscovery {
    /** 发现的 Key Store part 路径（未找到时缺省）。 */
    keystorePath?: string;
    /** 解析后的 Key Store 内容（未找到时缺省）。 */
    keystore?: ParsedKeyStore;
    /** 根关系标记为 EncryptedFile 的目标路径列表。 */
    encryptedFileRelationshipTargets: string[];
}

/**
 * 按局部名读取 XML 属性，匹配时忽略大小写。
 * @param element 待查询的 XML 元素。
 * @param localName 要查找的属性局部名（不带前缀）。
 * @returns 属性值；不存在时返回 undefined。
 */
function attrCI(element: XmlElement, localName: string): string | undefined {
    const direct = getXmlAttributeByLocalName(element, localName);
    if (direct !== undefined) return direct;
    const lower = localName.toLowerCase();
    for (const [key, value] of Object.entries(element.attributes)) {
        const local = key.includes(":") ? key.slice(key.lastIndexOf(":") + 1) : key;
        if (local.toLowerCase() === lower) return value;
    }
    return undefined;
}

/**
 * 严格解码 Base64 字符串，失败时附带上下文抛出错误。
 * @param text Base64 文本。
 * @param context 出错信息中标识来源的上下文。
 * @returns 解码后的字节。
 */
function decodeBase64Strict(text: string, context: string): Uint8Array {
    return decodeBase64StrictShared(text, `ThreeMFLoader: ${context}`);
}

/**
 * 把字节编码为标准 Base64 字符串。
 * @param bytes 待编码的字节。
 * @returns Base64 文本。
 */
export function bytesToBase64(bytes: Uint8Array): string {
    return encodeBase64Shared(bytes);
}

/**
 * 按顺序拼接多个字节数组。
 * @param parts 待拼接的字节数组列表。
 * @returns 包含所有字节的新数组。
 */
function concatBytes(parts: Uint8Array[]): Uint8Array {
    let total = 0;
    for (const part of parts) total += part.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

/**
 * 规范化 Key Store 中的资源路径：以斜杠开头时按 OPC 规则解析，否则交给 ZIP 路径规范化。
 * @param rawPath 原始路径字符串。
 * @returns 规范化后的包内路径。
 */
function normalizePath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) throw new Error("ThreeMFLoader: secure content: resourcedata path 不能为空。");
    if (trimmed.startsWith("/")) return resolveOpcTarget("", trimmed);
    return normalizeZipPath(trimmed);
}

/**
 * 解析非负整数索引属性。
 * @param raw 属性原始字符串；缺省时视为非法。
 * @param context 出错信息中的上下文。
 * @param label 属性名，用于错误信息。
 * @returns 解析得到的非负整数。
 */
function parseIndexAttr(raw: string | undefined, context: string, label: string): number {
    if (raw === undefined || !/^\d+$/.test(raw.trim())) {
        throw new Error(`ThreeMFLoader: ${context}: ${label} 必须为非负整数。`);
    }
    return Number(raw.trim());
}

/**
 * 解析 `<keystore>` XML 为内部数据结构（消费者、资源数据组与资源）。
 * @param keystorePath Key Store part 路径（用于上下文与记录）。
 * @param root `<keystore>` 根元素。
 * @returns 解析后的 Key Store 数据。
 */
function parseKeyStoreXml(keystorePath: string, root: XmlElement): ParsedKeyStore {
    const context = `part "${keystorePath}" <keystore>`;
    if (root.localName !== "keystore") {
        throw new Error(`ThreeMFLoader: ${context}: 根元素应为 <keystore>，实际为 <${root.name}>。`);
    }
    const uuid = attrCI(root, "uuid")?.trim();
    const consumers: ParsedKeyStore["consumers"] = [];
    const groups: ParsedResourceDataGroup[] = [];
    const resourcesByPath = new Map<string, ParsedResourceData>();
    for (const child of root.children) {
        if (child.localName === "consumer") {
            const keyvalueEl = findXmlChild(child, "keyvalue");
            consumers.push({
                consumerid: attrCI(child, "consumerid")?.trim(),
                keyid: attrCI(child, "keyid")?.trim(),
                keyvalue: keyvalueEl ? getXmlText(keyvalueEl).trim() : undefined
            });
        } else if (child.localName === "resourcedatagroup") {
            const keyuuid = attrCI(child, "keyuuid")?.trim();
            if (!keyuuid) throw new Error(`ThreeMFLoader: ${context}: <resourcedatagroup> 缺少 keyuuid。`);
            const group: ParsedResourceDataGroup = { keyuuid, accessRights: [], resources: [] };
            for (const groupChild of child.children) {
                if (groupChild.localName === "accessright") {
                    const ac = `${context} resourcedatagroup[${keyuuid}] accessright`;
                    const consumerindex = parseIndexAttr(attrCI(groupChild, "consumerindex"), ac, "consumerindex");
                    const kek = findXmlChild(groupChild, "kekparams");
                    if (!kek) throw new Error(`ThreeMFLoader: ${ac}: 缺少 <kekparams>。`);
                    const wrappingAlgorithm = attrCI(kek, "wrappingalgorithm")?.trim();
                    if (!wrappingAlgorithm) throw new Error(`ThreeMFLoader: ${ac}: <kekparams> 缺少 wrappingalgorithm。`);
                    const cipherData = findXmlChild(groupChild, "cipherdata");
                    const cipherValueEl = cipherData ? findXmlDescendant(cipherData, "CipherValue") : undefined;
                    if (!cipherValueEl) throw new Error(`ThreeMFLoader: ${ac}: 缺少 <cipherdata><CipherValue>。`);
                    const cipherValue = decodeBase64Strict(getXmlText(cipherValueEl), `${ac} CipherValue`);
                    const extra: Record<string, string> = {};
                    const knownKek = new Set(["wrappingalgorithm", "mgfalgorithm", "digestmethod"]);
                    for (const [key, value] of Object.entries(kek.attributes)) {
                        if (key === "xmlns" || key.startsWith("xmlns:")) continue;
                        const local = key.includes(":") ? key.slice(key.lastIndexOf(":") + 1) : key;
                        if (!knownKek.has(local.toLowerCase())) extra[local] = value;
                    }
                    group.accessRights.push({
                        consumerindex,
                        wrappingAlgorithm,
                        mgfAlgorithm: attrCI(kek, "mgfalgorithm")?.trim(),
                        digestMethod: attrCI(kek, "digestmethod")?.trim(),
                        cipherValue,
                        extraAttributes: extra
                    });
                } else if (groupChild.localName === "resourcedata") {
                    const rc = `${context} resourcedatagroup[${keyuuid}] resourcedata`;
                    const rawPath = attrCI(groupChild, "path")?.trim();
                    if (!rawPath) throw new Error(`ThreeMFLoader: ${rc}: 缺少 path。`);
                    const canonicalPath = normalizePath(rawPath);
                    const cek = findXmlChild(groupChild, "cekparams");
                    if (!cek) throw new Error(`ThreeMFLoader: ${rc}: 缺少 <cekparams>。`);
                    const encryptionAlgorithm = attrCI(cek, "encryptionalgorithm")?.trim();
                    if (!encryptionAlgorithm) throw new Error(`ThreeMFLoader: ${rc}: <cekparams> 缺少 encryptionalgorithm。`);
                    const compressionRaw = (attrCI(cek, "compression") ?? "none").trim().toLowerCase();
                    if (compressionRaw !== "none" && compressionRaw !== "deflate") {
                        throw new Error(`ThreeMFLoader: ${rc}: 不支持的 compression="${compressionRaw}"（允许 none、deflate）。`);
                    }
                    const readOptionalBase64 =
                        /**
                         * 读取可选子元素中的 Base64 数据。
                         * @param name 子元素名（`iv`、`tag` 或 `aad`）。
                         * @returns 解码后的字节；子元素不存在时返回 undefined。
                         */
                        (name: string): Uint8Array | undefined => {
                        const childEl = findXmlChild(cek, name);
                        if (!childEl) return undefined;
                        return decodeBase64Strict(getXmlText(childEl), `${rc} <${name}>`);
                    };
                    const resource: ParsedResourceData = {
                        path: rawPath,
                        canonicalPath,
                        encryptionAlgorithm,
                        compression: compressionRaw,
                        iv: readOptionalBase64("iv"),
                        tag: readOptionalBase64("tag"),
                        aad: readOptionalBase64("aad"),
                        extraAttributes: {},
                        group,
                        decrypted: false
                    };
                    const existing = resourcesByPath.get(canonicalPath);
                    if (existing) {
                        throw new Error(`ThreeMFLoader: ${rc}: resourcedata path "${rawPath}" 在 keystore 中重复出现。`);
                    }
                    resourcesByPath.set(canonicalPath, resource);
                    group.resources.push(resource);
                } else {
                    throw new Error(`ThreeMFLoader: ${context}: resourcedatagroup 包含未知子元素 <${groupChild.name}>。`);
                }
            }
            groups.push(group);
        } else {
            throw new Error(`ThreeMFLoader: ${context}: 未知子元素 <${child.name}>。`);
        }
    }
    return { path: keystorePath, uuid: uuid || undefined, consumers, groups, resourcesByPath };
}

interface RelInfo {
    /** 关系的 `Type` 属性值。 */
    type: string;
    /** 关系的 `Target` 属性值（原文）。 */
    target: string;
    /** 按 OPC 规则解析后的包内目标路径。 */
    resolved: string;
}

/**
 * 读取 `_rels/.rels` 中的包级关系，忽略无目标或外部目标的关系。
 * @param zip 3MF ZIP 读取器。
 * @returns 解析出的包级关系列表。
 */
function readPackageRelationships(zip: ThreeMFZipReader): RelInfo[] {
    const relsPath = zip.lookup("_rels/.rels");
    if (!relsPath) return [];
    const actualName = normalizeZipPath(relsPath.fullName);
    let root: XmlElement;
    try {
        root = parseXml(decodeText(zip.read(actualName)));
    } catch (error) {
        throw new Error(`ThreeMFLoader: part "${actualName}": XML 解析失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    const rels: RelInfo[] = [];
    for (const rel of root.children) {
        if (rel.localName !== "Relationship") continue;
        const type = attrCI(rel, "Type") ?? "";
        const target = attrCI(rel, "Target") ?? "";
        const targetMode = (attrCI(rel, "TargetMode") ?? "").trim().toLowerCase();
        if (!target.trim() || targetMode === "external") continue;
        rels.push({ type, target, resolved: resolveOpcTarget("", target.trim()) });
    }
    return rels;
}

/**
 * 通过 `[Content_Types].xml` 的 Override 查找 Key Store part。
 * @param zip 3MF ZIP 读取器。
 * @returns 存在的 Key Store 路径；未找到或解析失败时返回 undefined。
 */
function findKeyStoreFromContentTypes(zip: ThreeMFZipReader): string | undefined {
    const entry = zip.lookup("[Content_Types].xml");
    if (!entry) return undefined;
    try {
        const root = parseXml(decodeText(zip.read(normalizeZipPath(entry.fullName))));
        for (const child of root.children) {
            if (child.localName !== "Override") continue;
            if ((attrCI(child, "ContentType") ?? "").trim().toLowerCase() !== KEYSTORE_CONTENT_TYPE) continue;
            const partName = attrCI(child, "PartName")?.trim();
            if (partName) {
                const canonical = normalizePath(partName);
                if (zip.has(canonical)) return canonical;
            }
        }
    } catch {
        // 回退内容类型解析失败不阻塞（根关系仍可发现 keystore）。
    }
    return undefined;
}

/**
 * 从包内 `.rels` / `[Content_Types].xml` 发现 Key Store 与加密关系。
 * @param zip 3MF ZIP 读取器，用于查找关系、内容类型与 Key Store。
 */
export function discoverSecureContent(zip: ThreeMFZipReader): SecureContentDiscovery {
    const rels = readPackageRelationships(zip);
    const encrypted = rels
        .filter(rel => rel.type.trim().toLowerCase() === ENCRYPTED_FILE_RELATIONSHIP)
        .map(rel => rel.resolved);
    let keystorePath: string | undefined;
    for (const rel of rels) {
        if (rel.type.trim().toLowerCase() === KEYSTORE_RELATIONSHIP) {
            const entry = zip.lookup(rel.resolved);
            if (entry) {
                keystorePath = normalizeZipPath(entry.fullName);
                break;
            }
        }
    }
    if (!keystorePath) {
        const candidate = "Secure/keystore.xml";
        if (zip.has(candidate)) {
            const fromTypes = findKeyStoreFromContentTypes(zip);
            keystorePath = fromTypes ?? normalizeZipPath(zip.lookup(candidate)!.fullName);
        } else {
            keystorePath = findKeyStoreFromContentTypes(zip);
        }
    }
    if (!keystorePath) return { encryptedFileRelationshipTargets: encrypted };
    let root: XmlElement;
    try {
        root = parseXml(decodeText(zip.read(keystorePath)));
    } catch (error) {
        throw new Error(`ThreeMFLoader: part "${keystorePath}": 解析 Key Store 失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    const keystore = parseKeyStoreXml(keystorePath, root);
    return { keystorePath, keystore, encryptedFileRelationshipTargets: encrypted };
}

// ---------------------------------------------------------------------------
// 密钥解析与密码学
// ---------------------------------------------------------------------------

/**
 * 按名称创建 `@jyostudio/io` 的摘要实例。
 * @param name 摘要算法名（如 `SHA-256`）。
 * @returns 对应的摘要实例。
 */
function hashInstance(name: HashName): SHA1 | SHA256 | SHA384 | SHA512 {
    switch (name) {
        case "SHA-1": return new SHA1();
        case "SHA-256": return new SHA256();
        case "SHA-384": return new SHA384();
        case "SHA-512": return new SHA512();
        default: throw new Error(`ThreeMFLoader: secure content: 不支持的摘要算法 ${name}。`);
    }
}

/**
 * 计算字节数据的摘要（暂不支持 SHA-224）。
 * @param data 待摘要的数据。
 * @param name 摘要算法名。
 * @returns 摘要字节。
 */
function hashBytes(data: Uint8Array, name: HashName): Uint8Array {
    if (name === "SHA-224") {
        // io 提供 SHA-224? 若无则以 SHA-256 截断不符合规范；这里仅支持 MGF1-SHA224 时明确报错。
        throw new Error("ThreeMFLoader: secure content: 当前实现不支持 SHA-224 摘要。");
    }
    return hashInstance(name).computeHash(data);
}

/**
 * 把大端字节串转换为非负 BigInt。
 * @param bytes 大端排列的字节。
 * @returns 对应的非负整数。
 */
function bytesToBigInt(bytes: Uint8Array): bigint {
    let value = 0n;
    for (let i = 0; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
    return value;
}

/**
 * 把 BigInt 转换为指定长度的固定宽度大端字节。
 * @param value 待转换的非负整数。
 * @param length 输出字节长度；超出范围的高位会被截断。
 * @returns 固定长度的字节数组。
 */
function bigIntToBytes(value: bigint, length: number): Uint8Array {
    const out = new Uint8Array(length);
    let v = value;
    for (let i = length - 1; i >= 0; i--) {
        out[i] = Number(v & 0xffn);
        v >>= 8n;
    }
    return out;
}

/**
 * 用快速幂计算 `(base ** exponent) mod modulus`。
 * @param base 底数。
 * @param exponent 指数。
 * @param modulus 模数。
 * @returns 模幂结果。
 */
function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
    let result = 1n;
    let b = base % modulus;
    let e = exponent;
    while (e > 0n) {
        if (e & 1n) result = (result * b) % modulus;
        b = (b * b) % modulus;
        e >>= 1n;
    }
    return result;
}

/**
 * 实现 RFC 8017 的 MGF1 掩码生成函数。
 * @param seed 种子字节。
 * @param length 需要生成的掩码字节数。
 * @param hash MGF1 使用的摘要算法。
 * @returns 生成的掩码字节。
 */
function mgf1(seed: Uint8Array, length: number, hash: HashName): Uint8Array {
    const parts: Uint8Array[] = [];
    let counter = 0;
    let total = 0;
    while (total < length) {
        const input = new Uint8Array(seed.length + 4);
        input.set(seed, 0);
        input[seed.length] = (counter >>> 24) & 0xff;
        input[seed.length + 1] = (counter >>> 16) & 0xff;
        input[seed.length + 2] = (counter >>> 8) & 0xff;
        input[seed.length + 3] = counter & 0xff;
        const digest = hashBytes(input, hash);
        parts.push(digest);
        total += digest.length;
        counter++;
    }
    return concatBytes(parts).subarray(0, length);
}

/**
 * 手动 RSAES-OAEP 解码（与 io.RSA 等价，但允许 MGF1 摘要与 OAEP 摘要不同）。
 * @param rsa 提供私钥与模数的 RSA 对象。
 * @param ciphertext 待解密的 RSA 密文（长度等于模数字节数）。
 * @param digestHash OAEP 使用的摘要算法。
 * @param mgfHash MGF1 使用的摘要算法。
 */
function rsaOaepDecodeManual(rsa: RSA, ciphertext: Uint8Array, digestHash: HashName, mgfHash: HashName): Uint8Array {
    const n = BigInt(rsa.publicKey.n as any);
    const priv = rsa.privateKey;
    if (!priv) throw new Error("缺少 RSA 私钥。");
    const d = BigInt(priv.d as any);
    const k = Math.ceil(n.toString(16).length / 2);
    if (ciphertext.length !== k) throw new Error("RSA 密文长度与模数不匹配。");
    const c = bytesToBigInt(ciphertext);
    if (c >= n) throw new Error("RSA 密文代表值超出模数范围。");
    const em = bigIntToBytes(modPow(c, d, n), k);
    const hLen = hashBytes(new Uint8Array(0), digestHash).length;
    if (k < 2 * hLen + 2 || em[0] !== 0) throw new Error("RSA OAEP 填充无效。");
    const maskedSeed = em.subarray(1, 1 + hLen);
    const maskedDb = em.subarray(1 + hLen);
    const seedMask = mgf1(maskedDb, hLen, mgfHash);
    const seed = new Uint8Array(hLen);
    for (let i = 0; i < hLen; i++) seed[i] = maskedSeed[i] ^ seedMask[i];
    const dbMask = mgf1(seed, k - hLen - 1, mgfHash);
    const db = new Uint8Array(k - hLen - 1);
    for (let i = 0; i < db.length; i++) db[i] = maskedDb[i] ^ dbMask[i];
    const lHash = hashBytes(new Uint8Array(0), digestHash);
    for (let i = 0; i < hLen; i++) {
        if (db[i] !== lHash[i]) throw new Error("RSA OAEP 填充校验失败（lHash 不匹配）。");
    }
    let offset = hLen;
    while (offset < db.length && db[offset] === 0) offset++;
    if (offset >= db.length || db[offset] !== 1) throw new Error("RSA OAEP 填充分隔符缺失。");
    return db.slice(offset + 1);
}

/**
 * 把 URI、简称或算法名规范化为内部摘要名称。
 * @param raw 原始算法名或 URI；缺省时返回回退值。
 * @param fallback 无法识别时使用的默认摘要名称。
 * @returns 规范化后的摘要名称。
 */
function normalizeHashName(raw: string | undefined, fallback: HashName): HashName {
    if (!raw) return fallback;
    const byUri = HASH_URI_MAP[raw] ?? MGF_URI_MAP[raw];
    if (byUri) return byUri;
    const key = raw.trim().toUpperCase().replace(/_/g, "-");
    if (key === "SHA1" || key === "SHA-1") return "SHA-1";
    if (key === "SHA224" || key === "SHA-224") return "SHA-224";
    if (key === "SHA256" || key === "SHA-256") return "SHA-256";
    if (key === "SHA384" || key === "SHA-384") return "SHA-384";
    if (key === "SHA512" || key === "SHA-512") return "SHA-512";
    return fallback;
}

/**
 * 把各种密钥材料表示（字节、Hex/Base64 字符串、JWK 等）转换为字节。
 * @param material 密钥材料；未提供时返回 undefined。
 * @returns 密钥字节；格式不支持（如 PEM、口令）时返回 undefined。
 */
function materialToBytes(material: ThreeMFKeyMaterial | undefined): Uint8Array | undefined {
    if (material === undefined || material === null) return undefined;
    if (material instanceof Uint8Array) return material.slice();
    if (material instanceof ArrayBuffer) return new Uint8Array(material.slice(0));
    if (ArrayBuffer.isView(material)) return toUint8Array(material).slice();
    if (typeof material === "string") {
        const trimmed = material.trim();
        if (trimmed.startsWith("hex:")) {
            const hex = trimmed.slice(4).replace(/\s+/g, "");
            if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("非法 hex 密钥材料。");
            const out = new Uint8Array(hex.length / 2);
            for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
            return out;
        }
        if (trimmed.startsWith("base64:")) return decodeBase64Strict(trimmed.slice(7), "secureContentKey");
        if (trimmed.startsWith("raw:")) return new TextEncoder().encode(trimmed.slice(4));
        return undefined;
    }
    if (typeof material === "object") {
        const obj = material as Record<string, any>;
        if (obj.kty === "oct" && typeof obj.k === "string") {
            const b64 = obj.k.replace(/-/g, "+").replace(/_/g, "/");
            const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
            return decodeBase64Strict(padded, "secureContentKey oct JWK");
        }
        if (obj.keyBytes !== undefined) return materialToBytes(obj.keyBytes);
        if (obj.bytes !== undefined) return materialToBytes(obj.bytes);
        if (typeof obj.hex === "string") return materialToBytes(`hex:${obj.hex}`);
        if (typeof obj.base64 === "string") return materialToBytes(`base64:${obj.base64}`);
        if (obj.key !== undefined) return materialToBytes(obj.key);
        if (obj.passphrase !== undefined || obj.pem !== undefined) return undefined;
    }
    return undefined;
}

/**
 * 把单个密钥材料或数组统一为数组。
 * @param material 单个材料、材料数组或 undefined。
 * @returns 材料数组（缺省为空数组）。
 */
function materialToList(material: ThreeMFKeyMaterial | ThreeMFKeyMaterial[] | undefined): ThreeMFKeyMaterial[] {
    if (material === undefined || material === null) return [];
    return Array.isArray(material) ? material : [material];
}

/**
 * 尝试从密钥材料导入带私钥的 RSA 对象。
 * @param material 候选密钥材料（RSA 对象、PEM、JWK 或含 RSA 分量的对象）。
 * @returns 导入成功的 RSA 对象；无法导入时返回 undefined。
 */
function tryImportRsaPrivateKey(material: ThreeMFKeyMaterial): RSA | undefined {
    if (material === undefined || material === null) return undefined;
    if (material instanceof RSA) return material.privateKey ? material : undefined;
    if (typeof material === "string") {
        const trimmed = material.trim();
        if (!trimmed.startsWith("-----BEGIN")) return undefined;
        try {
            const imported = importKeyPem(trimmed);
            if (imported.type === "rsa" && imported.key.privateKey) return imported.key;
        } catch {
            // 不是可解析 RSA PEM（可能是口令字符串）；由调用方继续尝试其他候选。
        }
        return undefined;
    }
    if (typeof material === "object" && !(material instanceof Uint8Array) && !ArrayBuffer.isView(material)) {
        const obj = material as Record<string, any>;
        if (obj instanceof RSA) return obj.privateKey ? obj : undefined;
        if (typeof obj.pem === "string") {
            try {
                const imported = importKeyPem(obj.pem, obj.passphrase ? { passphrase: String(obj.passphrase) } : undefined);
                if (imported.type === "rsa" && imported.key.privateKey) return imported.key;
            } catch {
                return undefined;
            }
        }
        const candidate = obj.privateKey ?? obj.rsa ?? obj.jwk ?? (obj.kty === "RSA" ? obj : undefined);
        if (candidate && typeof candidate === "object") {
            try {
                const rsa = new RSA(candidate as any, true);
                if (rsa.privateKey) return rsa;
            } catch {
                return undefined;
            }
        }
        if (obj.n !== undefined && obj.e !== undefined && obj.d !== undefined) {
            try {
                const rsa = new RSA({ n: obj.n, e: obj.e, d: obj.d, p: obj.p, q: obj.q, dp: obj.dp, dq: obj.dq, qi: obj.qi } as any, true);
                if (rsa.privateKey) return rsa;
            } catch {
                return undefined;
            }
        }
    }
    return undefined;
}

const AES_KW_IV = new Uint8Array([0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6]);

/**
 * 实现 RFC 3394 AES Key Unwrap，解包被 KEK 加密的 CEK。
 * @param kek 密钥加密密钥（KEK）字节。
 * @param wrapped 被包装的密文字节（长度至少 16 且为 8 的倍数）。
 * @returns 解包得到的明文密钥字节。
 */
function aesKeyUnwrap(kek: Uint8Array, wrapped: Uint8Array): Uint8Array {
    if (wrapped.length < 16 || wrapped.length % 8 !== 0) throw new Error("AES Key Wrap 密文长度非法。");
    const n = wrapped.length / 8 - 1;
    const aes = new Aes();
    aes.key = kek;
    aes.mode = "ecb";
    aes.padding = "none";
    const decryptBlock = aes.createCipher(false);
    let a: Uint8Array = wrapped.slice(0, 8);
    const r: Uint8Array[] = [];
    for (let i = 0; i < n; i++) r.push(wrapped.slice((i + 1) * 8, (i + 2) * 8));
    for (let j = 5; j >= 0; j--) {
        for (let i = n; i >= 1; i--) {
            const t = BigInt(n * j + i);
            const block = new Uint8Array(16);
            const aVal = bytesToBigInt(a) ^ t;
            block.set(bigIntToBytes(aVal, 8), 0);
            block.set(r[i - 1], 8);
            const decoded = decryptBlock(block);
            a = bigIntToBytes(bytesToBigInt(decoded.subarray(0, 8)) ^ t, 8);
            r[i - 1] = decoded.slice(8, 16);
        }
    }
    for (let i = 0; i < 8; i++) {
        if (a[i] !== AES_KW_IV[i]) throw new Error("AES Key Unwrap 完整性校验失败（KEK 错误或数据被篡改）。");
    }
    const out = new Uint8Array(n * 8);
    for (let i = 0; i < n; i++) out.set(r[i], i * 8);
    return out;
}

class SecureContentEngine {
    /** 已解析的 Key Store 数据。 */
    private readonly keystore: ParsedKeyStore;
    /** 小写路径到资源数据的索引，用于大小写不敏感的查找。 */
    private readonly resourcesByLowerPath = new Map<string, ParsedResourceData>();
    /** 加载器选项（含密钥与口令配置）。 */
    private readonly options: ThreeMFLoadOptions;
    /** 去重后的候选口令字节列表。 */
    private readonly passwords: Uint8Array[];
    /** 长度合法（16/24/32 字节）的直接 CEK 候选。 */
    private readonly rawKeyCandidates: Uint8Array[];
    /** 已成功导入的 RSA 私钥候选。 */
    private readonly rsaCandidates: RSA[];
    /** 结构化的 Key Store 映射，或扁平的键到密钥材料映射。 */
    private readonly store: ThreeMFSecureKeyStore | Record<string, ThreeMFKeyMaterial>;
    /** 成功解密 part 的记录，最终写入元数据。 */
    private readonly decryptedParts: SecureContentMetadata["decryptedParts"] = [];

    /**
     * 根据 Key Store 与加载选项收集口令、直接密钥与 RSA 私钥候选。
     * @param keystore 解析后的 Key Store。
     * @param options 加载器选项。
     */
    constructor(keystore: ParsedKeyStore, options: ThreeMFLoadOptions) {
        this.keystore = keystore;
        for (const [path, resource] of keystore.resourcesByPath) {
            this.resourcesByLowerPath.set(path.toLowerCase(), resource);
        }
        this.options = options;
        const passwordSet = new Set<string>();
        const addPassword =
            /**
             * 把候选口令以字节形式去重后加入密码列表。
             * @param value 候选口令（字符串、字节数组或字节视图）。
             */
            (value: unknown): void => {
            if (value === undefined || value === null) return;
            const bytes = typeof value === "string" ? new TextEncoder().encode(value) : toUint8Array(value as any).slice();
            if (bytes.length === 0) return;
            const key = Array.from(bytes).join(",");
            if (!passwordSet.has(key)) {
                passwordSet.add(key);
                this.passwords.push(bytes);
            }
        };
        this.passwords = [];
        addPassword(options.password);
        for (const pw of options.passwords ?? []) addPassword(pw);
        const store = (options.keyStore ?? {}) as ThreeMFSecureKeyStore | Record<string, ThreeMFKeyMaterial>;
        this.store = store;
        if (Array.isArray((store as ThreeMFSecureKeyStore).passwords)) {
            for (const pw of (store as ThreeMFSecureKeyStore).passwords!) addPassword(pw);
        }
        for (const consumer of (store as ThreeMFSecureKeyStore).consumers ?? []) addPassword(consumer.password);
        this.rawKeyCandidates = [];
        this.rsaCandidates = [];
        const addMaterial =
            /**
             * 把候选密钥材料归类为 RSA 私钥、口令或直接 CEK。
             * @param material 候选密钥材料。
             */
            (material: ThreeMFKeyMaterial | undefined): void => {
            if (material === undefined || material === null) return;
            const rsa = tryImportRsaPrivateKey(material);
            if (rsa) {
                this.rsaCandidates.push(rsa);
                return;
            }
            if (typeof material === "string") {
                const trimmed = material.trim();
                if (!trimmed.startsWith("hex:") && !trimmed.startsWith("base64:") && !trimmed.startsWith("raw:")) {
                    if (trimmed.length > 0) addPassword(trimmed);
                    return;
                }
            }
            const bytes = materialToBytes(material);
            if (bytes && [16, 24, 32].includes(bytes.length)) this.rawKeyCandidates.push(bytes);
        };
        for (const material of materialToList(options.secureContentKey)) addMaterial(material);
        const structured = store as ThreeMFSecureKeyStore;
        addMaterial(structured.privateKey);
        for (const mapName of ["keys", "contentEncryptionKeys", "privateKeys", "keyEncryptionKeys"] as const) {
            const map = structured[mapName];
            if (map && typeof map === "object") {
                for (const value of Object.values(map)) addMaterial(value);
            }
        }
        for (const consumer of structured.consumers ?? []) {
            addMaterial(consumer.privateKey);
            addMaterial(consumer.key);
        }
        // 扁平映射中的值作为密钥候选。
        for (const [key, value] of Object.entries(store)) {
            if (["keys", "contentEncryptionKeys", "privateKeys", "keyEncryptionKeys", "consumers", "passwords", "privateKey"].includes(key)) continue;
            if (typeof value === "string" || value instanceof Uint8Array || ArrayBuffer.isView(value) || value instanceof ArrayBuffer || (value && typeof value === "object" && !Array.isArray(value))) {
                addMaterial(value as ThreeMFKeyMaterial);
            }
        }
    }

    /**
     * 按键在结构化映射与扁平映射中查找候选密钥材料。
     * @param keys 待查找的键列表（keyuuid、资源路径、consumerid 或 keyid）。
     * @returns 匹配到的密钥材料列表。
     */
    private lookupValues(keys: string[]): ThreeMFKeyMaterial[] {
        const result: ThreeMFKeyMaterial[] = [];
        const structured = this.store as ThreeMFSecureKeyStore;
        const flat: Record<string, ThreeMFKeyMaterial> = {};
        for (const [key, value] of Object.entries(this.store)) {
            if (["keys", "contentEncryptionKeys", "privateKeys", "keyEncryptionKeys", "consumers", "passwords", "privateKey"].includes(key)) continue;
            flat[key] = value as ThreeMFKeyMaterial;
        }
        for (const key of keys) {
            if (!key) continue;
            if (flat[key] !== undefined) result.push(flat[key]);
            for (const mapName of ["keys", "contentEncryptionKeys", "privateKeys", "keyEncryptionKeys"] as const) {
                const map = structured[mapName];
                if (map && map[key] !== undefined) result.push(map[key]!);
            }
        }
        return result;
    }

    /**
     * 收集可用于直接解密的 CEK 候选（keyuuid、路径与显式 secureContentKey）。
     * @param resource 目标加密资源。
     * @returns 去重后的 CEK 候选字节列表。
     */
    private directKeyCandidates(resource: ParsedResourceData): Uint8Array[] {
        const candidates: Uint8Array[] = [];
        const seen = new Set<string>();
        const add =
            /**
             * 把非空且未重复的 CEK 候选加入列表。
             * @param bytes 候选字节；undefined 时忽略。
             */
            (bytes: Uint8Array | undefined): void => {
            if (!bytes) return;
            const key = Array.from(bytes).join(",");
            if (!seen.has(key)) {
                seen.add(key);
                candidates.push(bytes);
            }
        };
        for (const material of this.lookupValues([resource.group.keyuuid, resource.path, resource.canonicalPath])) add(materialToBytes(material));
        for (const material of materialToList(this.options.secureContentKey)) add(materialToBytes(material));
        for (const bytes of this.rawKeyCandidates) add(bytes);
        return candidates;
    }

    /**
     * 针对某条访问权限收集可用于解包 CEK 的 KEK 候选。
     * @param right 访问权限条目（指定消费者下标与包装算法）。
     * @param resource 该权限对应的加密资源。
     * @returns 带来源描述的 KEK 候选列表。
     */
    private kekCandidatesForRight(right: ParsedAccessRight, resource: ParsedResourceData): Array<{
        /** 候选的密钥材料。 */
        material: ThreeMFKeyMaterial;
        /** 候选来源描述，用于错误信息与解密记录。 */
        description: string
    }> {
        const candidates: Array<{
            /** 候选的密钥材料。 */
            material: ThreeMFKeyMaterial;
            /** 候选来源描述，用于错误信息与解密记录。 */
            description: string
        }> = [];
        const consumer = this.keystore.consumers[right.consumerindex];
        const lookupKeys = [consumer?.consumerid, consumer?.keyid].filter((v): v is string => Boolean(v));
        for (const value of this.lookupValues(lookupKeys)) candidates.push({ material: value, description: `keyStore:${consumer?.consumerid ?? consumer?.keyid ?? right.consumerindex}` });
        const structured = this.store as ThreeMFSecureKeyStore;
        for (const entry of structured.consumers ?? []) {
            if ((entry.consumerid && entry.consumerid === consumer?.consumerid) || (entry.keyid && entry.keyid === consumer?.keyid)) {
                if (entry.privateKey !== undefined) candidates.push({ material: entry.privateKey, description: `consumer:${entry.consumerid ?? entry.keyid}` });
                if (entry.key !== undefined) candidates.push({ material: entry.key, description: `consumer-key:${entry.consumerid ?? entry.keyid}` });
            }
        }
        if (structured.privateKey !== undefined) candidates.push({ material: structured.privateKey, description: "keyStore.privateKey" });
        for (const material of materialToList(this.options.secureContentKey)) candidates.push({ material, description: "secureContentKey" });
        // 所有可解析 RSA 私钥也作为候选（无 consumer 指定时）。
        for (const rsa of this.rsaCandidates) candidates.push({ material: rsa, description: "rsa-private-key" });
        for (const bytes of this.rawKeyCandidates) candidates.push({ material: bytes, description: "raw-key" });
        return candidates;
    }

    /**
     * 按访问权限声明的包装算法尝试解包 CEK。
     * @param right 访问权限条目。
     * @param resource 对应的加密资源（提供 keyuuid 与附加属性）。
     * @returns 成功解包的 CEK 候选与失败原因列表。
     */
    private unwrapCek(right: ParsedAccessRight, resource: ParsedResourceData): {
        /** 成功解包得到的 CEK 候选列表。 */
        keys: Array<{
            /** 候选 CEK 的字节内容。 */
            key: Uint8Array;
            /** 该候选的包装方式描述。 */
            description: string
        }>;
        /** 所有尝试失败原因的描述列表。 */
        failures: string[]
    } {
        const algorithm = right.wrappingAlgorithm.trim();
        if (!WRAPPING_ALGORITHMS.has(algorithm)) {
            throw new Error(`ThreeMFLoader: secure content: 不支持的 KEK wrappingalgorithm="${algorithm}"（keyuuid=${resource.group.keyuuid}）。`);
        }
        const unwrapped: Array<{
            /** 解包得到的 CEK 字节。 */
            key: Uint8Array;
            /** 解包方式的描述。 */
            description: string
        }> = [];
        const failures: string[] = [];
        const isRsaOaep = algorithm.endsWith("rsa-oaep-mgf1p") || algorithm.endsWith("rsa-oaep");
        const isRsaPkcs1 = algorithm.endsWith("rsa-1_5");
        const isAesKw = algorithm.includes("aes128-kw") || algorithm.includes("aes192-kw") || algorithm.includes("aes256-kw") || algorithm.includes("kw-aes128") || algorithm.includes("kw-aes192") || algorithm.includes("kw-aes256");
        if (isRsaOaep || isRsaPkcs1) {
            let digestHash: HashName = "SHA-1";
            let mgfHash: HashName = "SHA-1";
            if (algorithm.endsWith("rsa-oaep-mgf1p")) {
                digestHash = normalizeHashName(right.digestMethod, "SHA-1");
                mgfHash = "SHA-1";
            } else if (isRsaOaep) {
                digestHash = normalizeHashName(right.digestMethod, "SHA-1");
                mgfHash = right.mgfAlgorithm ? normalizeHashName(right.mgfAlgorithm, "SHA-1") : "SHA-1";
            }
            for (const candidate of this.kekCandidatesForRight(right, resource)) {
                const rsa = tryImportRsaPrivateKey(candidate.material);
                if (!rsa) continue;
                try {
                    let cek: Uint8Array;
                    if (isRsaPkcs1) {
                        cek = rsa.decrypt(right.cipherValue, { padding: "pkcs1" });
                    } else if (digestHash === mgfHash) {
                        cek = rsa.decrypt(right.cipherValue, { padding: "oaep", hash: digestHash });
                    } else {
                        cek = rsaOaepDecodeManual(rsa, right.cipherValue, digestHash, mgfHash);
                    }
                    unwrapped.push({ key: cek, description: `rsa-unwrap(${algorithm.split("#").pop()})` });
                } catch (error) {
                    failures.push(`${candidate.description}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        } else if (isAesKw) {
            const kekLength = algorithm.includes("128") ? 16 : algorithm.includes("192") ? 24 : 32;
            const passwordKeks: Array<{
                /** 由口令派生得到的 KEK 字节。 */
                key: Uint8Array;
                /** PBKDF2 派生参数描述。 */
                description: string
            }> = [];
            const rawKeks: Uint8Array[] = [];
            for (const candidate of this.kekCandidatesForRight(right, resource)) {
                const bytes = materialToBytes(candidate.material);
                if (bytes && bytes.length === kekLength) rawKeks.push(bytes);
            }
            const extra = right.extraAttributes ?? {};
            const saltAttr = extra.salt ?? extra.saltbase64;
            let salt: Uint8Array;
            if (saltAttr !== undefined && saltAttr.trim()) {
                try {
                    salt = decodeBase64Strict(saltAttr, "kekparams salt");
                } catch {
                    salt = new TextEncoder().encode(saltAttr);
                }
            } else {
                salt = new TextEncoder().encode(resource.group.keyuuid);
            }
            const iterationsRaw = extra.iterations ?? extra.pbkdf2iterations;
            const iterations = iterationsRaw && /^\d+$/.test(iterationsRaw.trim()) ? Math.max(1, Number(iterationsRaw.trim())) : 10000;
            const kdfName = normalizeHashName(extra.kdf ?? extra.hash ?? extra.prf, "SHA-256");
            for (const password of this.passwords) {
                try {
                    const derived = pbkdf2(password, salt, iterations, kekLength, kdfName);
                    passwordKeks.push({ key: derived, description: `pbkdf2-${kdfName}(${iterations})` });
                } catch (error) {
                    failures.push(`pbkdf2: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            for (const kek of [...rawKeks, ...passwordKeks.map(entry => entry.key)]) {
                try {
                    const cek = aesKeyUnwrap(kek, right.cipherValue);
                    unwrapped.push({ key: cek, description: `aes-kw-unwrap(${algorithm.split("#").pop()})` });
                } catch (error) {
                    failures.push(`aes-kw: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        }
        return { keys: unwrapped, failures };
    }

    /**
     * 解密 `%3McF` 密文文件字节并返回明文（执行认证、解密与可选解压）。
     * @param resource Key Store 中的资源描述（算法、IV、标签、压缩与权限）。
     * @param cipherFile `%3McF` 密文文件字节。
     */
    public decryptCipherFile(resource: ParsedResourceData, cipherFile: Uint8Array): Uint8Array {
        if (cipherFile.length < 12 || !CIPHER_MAGIC.every((value, index) => cipherFile[index] === value)) {
            throw new Error(`ThreeMFLoader: secure content: part "${resource.canonicalPath}" 缺少 3MF Cipher File 魔数 "%3McF"。`);
        }
        const major = cipherFile[5];
        const minor = cipherFile[6];
        if (major !== 0 || minor !== 0) {
            throw new Error(`ThreeMFLoader: secure content: part "${resource.canonicalPath}" 的 Cipher 文件版本 ${major}.${minor} 不受支持（仅支持 0.0）。`);
        }
        const headerLength = cipherFile[8] | (cipherFile[9] << 8) | (cipherFile[10] << 16) | (cipherFile[11] << 24);
        if (headerLength < 12 || headerLength > cipherFile.length) {
            throw new Error(`ThreeMFLoader: secure content: part "${resource.canonicalPath}" 的 Cipher 文件头长度 ${headerLength} 非法。`);
        }
        const payload = cipherFile.subarray(headerLength);
        const alg = ENCRYPTION_ALGORITHMS[resource.encryptionAlgorithm.trim()];
        if (!alg) {
            throw new Error(`ThreeMFLoader: secure content: 不支持的 encryptionalgorithm="${resource.encryptionAlgorithm}"（part "${resource.canonicalPath}"）。`);
        }
        const tryDecrypt =
            /**
             * 使用单个 CEK 按算法模式解密 Cipher File 负载。
             * @param cek 待尝试的内容加密密钥。
             * @returns 认证并解密后的明文字节（尚未解压）。
             */
            (cek: Uint8Array): Uint8Array => {
            if (cek.length !== alg.keyBytes) {
                throw new Error(`CEK 长度 ${cek.length} 与算法要求的 ${alg.keyBytes} 字节不匹配`);
            }
            if (!resource.iv) throw new Error("缺少 <iv> 初始化向量");
            if (alg.mode === "gcm") {
                let ciphertext = payload;
                let tag = resource.tag;
                if (!tag) {
                    if (payload.length < 16) throw new Error("GCM 密文过短且缺少 <tag>");
                    ciphertext = payload.subarray(0, payload.length - 16);
                    tag = payload.subarray(payload.length - 16);
                }
                if (tag.length !== 16 && tag.length !== 12) {
                    throw new Error(`GCM 认证标签长度 ${tag.length} 不受支持（需要 16 或 12 字节）`);
                }
                const aad = resource.aad ?? new Uint8Array(0);
                try {
                    const plain = AesGcm.decrypt(cek, resource.iv, ciphertext, tag, aad);
                    return plain;
                } catch {
                    throw new Error("AES-GCM 认证失败：密钥错误或密文/标签/AAD 被篡改");
                }
            }
            if (resource.iv.length !== 16) throw new Error(`AES-CBC IV 长度必须为 16 字节（实际 ${resource.iv.length}）`);
            const aes = new Aes();
            aes.key = cek;
            aes.iv = resource.iv;
            aes.mode = "cbc";
            aes.padding = "pkcs7";
            try {
                const transform = aes.createDecryptor();
                const first = transform.transformBlock(payload) as Uint8Array;
                const tail = transform.transformFinalBlock ? transform.transformFinalBlock(new Uint8Array(0)) as Uint8Array : new Uint8Array(0);
                return concatBytes([first, tail]);
            } catch {
                throw new Error("AES-CBC 解密失败：密钥/IV 错误或 PKCS#7 填充无效");
            }
        };
        const applyCompression =
            /**
             * 在配置为 deflate 时解压明文（兼容 raw deflate 与 zlib 包装）。
             * @param plain 已解密的明文字节。
             * @returns 解压后的字节；未压缩时原样返回。
             */
            (plain: Uint8Array): Uint8Array => {
            if (resource.compression !== "deflate") return plain;
            try {
                return inflateRaw(plain, { maxOutputBytes: 256 * 1024 * 1024 });
            } catch (rawError) {
                try {
                    return zlibInflate(plain, { maxOutputBytes: 256 * 1024 * 1024 });
                } catch {
                    throw new Error(`deflate 解压失败: ${rawError instanceof Error ? rawError.message : String(rawError)}`);
                }
            }
        };

        const attempts: Array<{
            /** 待尝试的内容加密密钥候选。 */
            cek: Uint8Array;
            /** 该 CEK 的来源描述。 */
            description: string
        }> = [];
        const directErrors: string[] = [];
        for (const direct of this.directKeyCandidates(resource)) {
            if (direct.length !== alg.keyBytes) continue;
            try {
                const plain = applyCompression(tryDecrypt(direct));
                resource.decrypted = true;
                resource.decryptedBy = "direct-cek";
                resource.outputBytes = plain.length;
                return plain;
            } catch (error) {
                directErrors.push(error instanceof Error ? error.message : String(error));
            }
        }
        if (directErrors.length > 0 && resource.group.accessRights.length === 0) {
            throw new Error(`ThreeMFLoader: secure content: 解密 part "${resource.canonicalPath}" 失败: ${directErrors[0]}。`);
        }
        const unwrapErrors: string[] = [];
        for (const right of resource.group.accessRights) {
            let candidates: Array<{
                /** 解包得到的 CEK 字节。 */
                key: Uint8Array;
                /** 该候选的来源描述。 */
                description: string
            }> = [];
            try {
                const unwrapped = this.unwrapCek(right, resource);
                candidates = unwrapped.keys;
                unwrapErrors.push(...unwrapped.failures);
            } catch (error) {
                unwrapErrors.push(error instanceof Error ? error.message : String(error));
                continue;
            }
            if (candidates.length === 0) {
                unwrapErrors.push(`consumerindex=${right.consumerindex} (${right.wrappingAlgorithm}): 无可用 KEK 候选`);
                continue;
            }
            for (const candidate of candidates) {
                if (candidate.key.length !== alg.keyBytes) continue;
                try {
                    const plain = applyCompression(tryDecrypt(candidate.key));
                    resource.decrypted = true;
                    resource.decryptedBy = `consumerindex=${right.consumerindex};${candidate.description}`;
                    resource.outputBytes = plain.length;
                    return plain;
                } catch (error) {
                    unwrapErrors.push(`consumerindex=${right.consumerindex}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        }
        const detail = [...directErrors, ...unwrapErrors].filter(Boolean).join("; ");
        const hasAnyKeyInput = this.passwords.length > 0 || this.rawKeyCandidates.length > 0 || this.rsaCandidates.length > 0;
        if (!hasAnyKeyInput) {
            const consumerInfo = resource.group.accessRights.map(right => `consumerindex=${right.consumerindex}`).join(",") || "无 accessright";
            const error = new Error(
                `ThreeMFLoader: secure content: 加密 part "${resource.canonicalPath}" 缺少可用密钥` +
                `（keyuuid=${resource.group.keyuuid}, ${consumerInfo}, 算法=${resource.encryptionAlgorithm}）。` +
                `请提供 options.secureContentKey / options.password / options.passwords / options.keyStore。`
            );
            (error as any).code = "THREEMF_SECURE_CONTENT_MISSING_KEY";
            (error as any).keyuuid = resource.group.keyuuid;
            throw error;
        }
        throw new Error(
            `ThreeMFLoader: secure content: 解密 part "${resource.canonicalPath}" 失败` +
            `（keyuuid=${resource.group.keyuuid}, 算法=${resource.encryptionAlgorithm}）` +
            `${detail ? `: ${detail}` : "：提供的密钥/密码不匹配"}。`
        );
    }

    /**
     * 判断 Key Store 是否包含指定路径的加密资源。
     * @param canonicalPath 规范化后的 part 路径。
     * @returns 存在对应 `<resourcedata>` 时返回 true。
     */
    public hasResource(canonicalPath: string): boolean {
        return this.getResource(canonicalPath) !== undefined;
    }

    /**
     * 按规范化路径查找加密资源，路径比较不区分大小写。
     * @param canonicalPath 规范化后的 part 路径。
     * @returns 匹配的资源数据；不存在时返回 undefined。
     */
    public getResource(canonicalPath: string): ParsedResourceData | undefined {
        return this.keystore.resourcesByPath.get(canonicalPath) ?? this.resourcesByLowerPath.get(canonicalPath.toLowerCase());
    }

    /**
     * 记录一次成功的解密信息，供元数据输出使用。
     * @param path 被解密的 part 路径。
     * @param resource 对应的资源数据（读取算法与解密来源）。
     * @param byteLength 解密后明文字节数。
     */
    public recordDecrypted(path: string, resource: ParsedResourceData, byteLength: number): void {
        this.decryptedParts.push({
            path,
            decryption: resource.decryptedBy ?? "unknown",
            encryptionAlgorithm: resource.encryptionAlgorithm,
            compression: resource.compression,
            byteLength
        });
    }

    /**
     * 生成 Secure Content 元数据快照。
     * @param encryptedRelationshipTargets 根关系标记为 EncryptedFile 的目标路径。
     * @returns Secure Content 元数据对象。
     */
    public getMetadata(encryptedRelationshipTargets: string[]): SecureContentMetadata {
        return {
            keystorePath: this.keystore.path,
            ...(this.keystore.uuid ? { keystoreUuid: this.keystore.uuid } : {}),
            consumers: this.keystore.consumers.map((consumer, index) => ({
                index,
                ...(consumer.consumerid !== undefined ? { consumerid: consumer.consumerid } : {}),
                ...(consumer.keyid !== undefined ? { keyid: consumer.keyid } : {}),
                hasPublicKey: Boolean(consumer.keyvalue)
            })),
            resourceDataGroups: this.keystore.groups.map(group => ({
                keyuuid: group.keyuuid,
                accessRights: group.accessRights.map(right => ({
                    consumerindex: right.consumerindex,
                    wrappingAlgorithm: right.wrappingAlgorithm,
                    ...(right.mgfAlgorithm ? { mgfAlgorithm: right.mgfAlgorithm } : {}),
                    ...(right.digestMethod ? { digestMethod: right.digestMethod } : {}),
                    cipherValueBytes: right.cipherValue.length
                })),
                resources: group.resources.map(resource => ({
                    path: resource.path,
                    resolvedPath: resource.canonicalPath,
                    encryptionAlgorithm: resource.encryptionAlgorithm,
                    compression: resource.compression,
                    ivBytes: resource.iv ? resource.iv.length : null,
                    tagBytes: resource.tag ? resource.tag.length : null,
                    aadBytes: resource.aad ? resource.aad.length : null,
                    decrypted: resource.decrypted,
                    ...(resource.decryptedBy ? { decryptedBy: resource.decryptedBy } : {}),
                    ...(resource.outputBytes !== undefined ? { outputBytes: resource.outputBytes } : {}),
                    ...(resource.error ? { error: resource.error } : {})
                }))
            })),
            encryptedFileRelationshipTargets: encryptedRelationshipTargets.slice(),
            decryptedParts: this.decryptedParts.slice(),
            supportedEncryptionAlgorithms: Object.keys(ENCRYPTION_ALGORITHMS).sort(),
            supportedWrappingAlgorithms: [...WRAPPING_ALGORITHMS].sort(),
            keysStoredInModel: false
        };
    }
}

export class SecureContentManager {
    /** 用于读取加密 part 与关系文件的 ZIP 读取器。 */
    private readonly zip: ThreeMFZipReader;
    /** 加载器选项（口令、密钥库与缺失密钥策略）。 */
    private readonly options: ThreeMFLoadOptions;
    /** 从包内关系与内容类型发现的 Secure Content 信息。 */
    private readonly discovery: SecureContentDiscovery;
    /** 存在 Key Store 时创建的解密引擎。 */
    private readonly engine?: SecureContentEngine;
    /** 根关系中被标记为 EncryptedFile 的目标路径集合。 */
    private readonly encryptedRelationships: Set<string>;
    /** 已通过密钥库解密的缓存（part 路径 → 明文）。 */
    private readonly decryptedCache = new Map<string, Uint8Array>();
    /** 因缺少密钥且策略为 skip 而跳过的 part 路径集合。 */
    private readonly skipped = new Set<string>();

    /**
     * 发现并初始化包的 Secure Content 状态。
     * @param zip 3MF ZIP 读取器。
     * @param options 加载器选项。
     */
    constructor(zip: ThreeMFZipReader, options: ThreeMFLoadOptions) {
        this.zip = zip;
        this.options = options;
        this.discovery = discoverSecureContent(zip);
        this.encryptedRelationships = new Set(this.discovery.encryptedFileRelationshipTargets);
        if (this.discovery.keystore) {
            this.engine = new SecureContentEngine(this.discovery.keystore, options);
        }
    }

    /**
     * 发现的 Key Store part 路径（未发现时为 undefined）。
     */
    public get keystorePath(): string | undefined {
        return this.discovery.keystorePath;
    }

    /**
     * 包内是否存在可用的 Key Store。
     */
    public get hasKeyStore(): boolean {
        return Boolean(this.discovery.keystore);
    }

    /**
     * 该 part 是否是 Secure Content 加密资源（keystore 有 resourcedata 或根关系标记 EncryptedFile）。
     * @param canonicalPath 规范化后的 part 路径。
     */
    public isEncryptedPart(canonicalPath: string): boolean {
        return Boolean(this.engine?.hasResource(canonicalPath)) || this.encryptedRelationships.has(canonicalPath);
    }

    /**
     * 判断 part 是否被根关系的 EncryptedFile 条目标记。
     * @param canonicalPath 规范化后的 part 路径。
     * @returns 在加密关系集合中时返回 true。
     */
    public isEncryptedByRelationship(canonicalPath: string): boolean {
        return this.encryptedRelationships.has(canonicalPath);
    }

    /**
     * 若 part 经 Secure Content 加密则解密并返回明文；否则返回 undefined（调用方直接读取 ZIP）。
     * 缺少密钥且 onMissingSecureContentKey="skip" 时返回 null 表示跳过。
     * @param canonicalPath 规范化后的 part 路径。
     */
    public decryptPartIfEncrypted(canonicalPath: string): Uint8Array | null | undefined {
        const resource = this.engine?.getResource(canonicalPath);
        if (!resource) {
            if (this.encryptedRelationships.has(canonicalPath)) {
                if (this.options.onMissingSecureContentKey === "skip") return null;
                throw new Error(
                    `ThreeMFLoader: secure content: part "${canonicalPath}" 在根关系中标记为 EncryptedFile，但 Key Store 中没有对应的 <resourcedata> 与密钥信息。`
                );
            }
            return undefined;
        }
        const cached = this.decryptedCache.get(canonicalPath);
        if (cached) return cached.slice();
        const cipherBytes = this.zip.read(canonicalPath);
        try {
            const plain = this.engine!.decryptCipherFile(resource, cipherBytes);
            this.decryptedCache.set(canonicalPath, plain);
            this.engine!.recordDecrypted(canonicalPath, resource, plain.length);
            this.skipped.delete(canonicalPath);
            return plain.slice();
        } catch (error) {
            resource.error = error instanceof Error ? error.message : String(error);
            if ((error as any)?.code === "THREEMF_SECURE_CONTENT_MISSING_KEY" && this.options.onMissingSecureContentKey === "skip") {
                this.skipped.add(canonicalPath);
                return null;
            }
            throw error;
        }
    }

    /**
     * 判断某 part 是否因缺少密钥且策略为 skip 而被跳过。
     * @param canonicalPath 规范化后的 part 路径。
     * @returns 已记录跳过时返回 true。
     */
    public isSkipped(canonicalPath: string): boolean {
        return this.skipped.has(canonicalPath);
    }

    /**
     * 返回根关系标记为 EncryptedFile 的目标路径副本。
     * @returns 目标路径数组。
     */
    public getEncryptedRelationshipTargets(): string[] {
        return this.discovery.encryptedFileRelationshipTargets.slice();
    }

    /**
     * 生成 Secure Content 元数据；没有 Key Store 时返回 undefined。
     * @returns Secure Content 元数据或 undefined。
     */
    public getMetadata(): SecureContentMetadata | undefined {
        if (!this.engine) return undefined;
        return this.engine.getMetadata(this.discovery.encryptedFileRelationshipTargets);
    }
}

/**
 * 从 options 收集 ZIP 层密码候选（options.password / passwords / 字符串 secureContentKey / keyStore.passwords）。
 * @param options 加载器选项（含 password、passwords、secureContentKey 与 keyStore）。
 */
export function collectZipPasswords(options: ThreeMFLoadOptions): ZipPassword[] {
    const result: ZipPassword[] = [];
    const seen = new Set<string>();
    const add =
        /**
         * 把非空口令值去重后加入 ZIP 密码候选。
         * @param value 候选口令值。
         */
        (value: unknown): void => {
        if (value === undefined || value === null) return;
        const pw = typeof value === "string" ? value : value instanceof Uint8Array ? value : toUint8Array(value as any);
        if (pw.length === 0) return;
        const key = typeof pw === "string" ? `s:${pw}` : `b:${Array.from(pw).join(",")}`;
        if (!seen.has(key)) {
            seen.add(key);
            result.push(pw);
        }
    };
    add(options.password);
    for (const pw of options.passwords ?? []) add(pw);
    for (const material of materialToList(options.secureContentKey)) {
        if (typeof material === "string") {
            const trimmed = material.trim();
            if (!trimmed.startsWith("hex:") && !trimmed.startsWith("base64:") && !trimmed.startsWith("raw:") && !trimmed.startsWith("-----BEGIN")) {
                add(trimmed);
            }
        } else if (material instanceof Uint8Array || ArrayBuffer.isView(material)) {
            add(material);
        } else if (typeof material === "object" && material !== null && typeof (material as any).passphrase === "string") {
            add((material as any).passphrase);
        }
    }
    const store = options.keyStore as ThreeMFSecureKeyStore | undefined;
    if (store) {
        for (const pw of store.passwords ?? []) add(pw);
        for (const consumer of store.consumers ?? []) add(consumer.password);
    }
    return result;
}
