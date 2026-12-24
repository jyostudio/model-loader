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
import { type ZipPassword } from "@jyostudio/io";
import type { ModelLoadOptions } from "../../core/load-options.js";
import type { ThreeMFZipReader } from "./three-mf-zip.js";
export type ThreeMFKeyMaterial = string | Uint8Array | ArrayBuffer | ArrayBufferView | Record<string, any>;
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
export interface ThreeMFLoadOptions extends ModelLoadOptions, ThreeMFSecureContentOptions {
}
export declare const SECURE_CONTENT_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/securecontent/2019/04";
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
        keyvalue?: string;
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
        hasPublicKey: boolean;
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
 * 把字节编码为标准 Base64 字符串。
 * @param bytes 待编码的字节。
 * @returns Base64 文本。
 */
export declare function bytesToBase64(bytes: Uint8Array): string;
/**
 * 从包内 `.rels` / `[Content_Types].xml` 发现 Key Store 与加密关系。
 * @param zip 3MF ZIP 读取器，用于查找关系、内容类型与 Key Store。
 */
export declare function discoverSecureContent(zip: ThreeMFZipReader): SecureContentDiscovery;
export declare class SecureContentManager {
    /** 用于读取加密 part 与关系文件的 ZIP 读取器。 */
    private readonly zip;
    /** 加载器选项（口令、密钥库与缺失密钥策略）。 */
    private readonly options;
    /** 从包内关系与内容类型发现的 Secure Content 信息。 */
    private readonly discovery;
    /** 存在 Key Store 时创建的解密引擎。 */
    private readonly engine?;
    /** 根关系中被标记为 EncryptedFile 的目标路径集合。 */
    private readonly encryptedRelationships;
    /** 已通过密钥库解密的缓存（part 路径 → 明文）。 */
    private readonly decryptedCache;
    /** 因缺少密钥且策略为 skip 而跳过的 part 路径集合。 */
    private readonly skipped;
    /**
     * 发现并初始化包的 Secure Content 状态。
     * @param zip 3MF ZIP 读取器。
     * @param options 加载器选项。
     */
    constructor(zip: ThreeMFZipReader, options: ThreeMFLoadOptions);
    /**
     * 发现的 Key Store part 路径（未发现时为 undefined）。
     */
    get keystorePath(): string | undefined;
    /**
     * 包内是否存在可用的 Key Store。
     */
    get hasKeyStore(): boolean;
    /**
     * 该 part 是否是 Secure Content 加密资源（keystore 有 resourcedata 或根关系标记 EncryptedFile）。
     * @param canonicalPath 规范化后的 part 路径。
     */
    isEncryptedPart(canonicalPath: string): boolean;
    /**
     * 判断 part 是否被根关系的 EncryptedFile 条目标记。
     * @param canonicalPath 规范化后的 part 路径。
     * @returns 在加密关系集合中时返回 true。
     */
    isEncryptedByRelationship(canonicalPath: string): boolean;
    /**
     * 若 part 经 Secure Content 加密则解密并返回明文；否则返回 undefined（调用方直接读取 ZIP）。
     * 缺少密钥且 onMissingSecureContentKey="skip" 时返回 null 表示跳过。
     * @param canonicalPath 规范化后的 part 路径。
     */
    decryptPartIfEncrypted(canonicalPath: string): Uint8Array | null | undefined;
    /**
     * 判断某 part 是否因缺少密钥且策略为 skip 而被跳过。
     * @param canonicalPath 规范化后的 part 路径。
     * @returns 已记录跳过时返回 true。
     */
    isSkipped(canonicalPath: string): boolean;
    /**
     * 返回根关系标记为 EncryptedFile 的目标路径副本。
     * @returns 目标路径数组。
     */
    getEncryptedRelationshipTargets(): string[];
    /**
     * 生成 Secure Content 元数据；没有 Key Store 时返回 undefined。
     * @returns Secure Content 元数据或 undefined。
     */
    getMetadata(): SecureContentMetadata | undefined;
}
/**
 * 从 options 收集 ZIP 层密码候选（options.password / passwords / 字符串 secureContentKey / keyStore.passwords）。
 * @param options 加载器选项（含 password、passwords、secureContentKey 与 keyStore）。
 */
export declare function collectZipPasswords(options: ThreeMFLoadOptions): ZipPassword[];
export {};
