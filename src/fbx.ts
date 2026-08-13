import { Matrix, Vector3, Vector4, Quaternion } from "@jyostudio/geometry";
import overload from "@jyostudio/overload";
import { Encoding } from "@jyostudio/text";
import * as fflate from "fflate";
import { GeometryType, type Face, type Material, type Mesh, type Model, type SkinInfo, type JointInfo, type Keyframe, type AnimationClip, type SkinningData, type TextureMap, toTypedArrays, flattenSkinInfluences } from "./common";

const CONSTRUCTOR_SYMBOL = Symbol("constructor");

interface FBXNode {
    name: string;
    properties: (number | string | bigint | number[] | Float32Array | Float64Array | Int32Array | BigInt64Array | Uint8Array)[];
    children: FBXNode[];
}

interface FBXVector3 {
    x: number;
    y: number;
    z: number;
}

interface FBXTransformProperties {
    translation: FBXVector3;
    rotation: FBXVector3;
    scaling: FBXVector3;
    rotationOrder: number;
    preRotation: FBXVector3;
    postRotation: FBXVector3;
    rotationOffset: FBXVector3;
    rotationPivot: FBXVector3;
    scalingOffset: FBXVector3;
    scalingPivot: FBXVector3;
    inheritType: number;
}

const fbxIdentityVector = (): FBXVector3 => ({ x: 0, y: 0, z: 0 });
const fbxUnitVector = (): FBXVector3 => ({ x: 1, y: 1, z: 1 });

const fbxMultiply = (...matrices: Matrix[]): Matrix => {
    let result = Matrix.identity;
    for (const matrix of matrices) {
        result = Matrix.multiply(result, matrix);
    }
    return result;
};

const fbxRotation = (rotation: FBXVector3, order: number): Matrix => {
    const rx = Matrix.createRotationX(rotation.x * Math.PI / 180);
    const ry = Matrix.createRotationY(rotation.y * Math.PI / 180);
    const rz = Matrix.createRotationZ(rotation.z * Math.PI / 180);

    // FBX stores extrinsic Euler orders. Matrix is a row-vector matrix, so
    // the order below is the direct row-vector equivalent of FBX XYZ..ZYX.
    switch (order) {
        case 1: return fbxMultiply(rx, rz, ry); // XZY
        case 2: return fbxMultiply(ry, rz, rx); // YZX
        case 3: return fbxMultiply(ry, rx, rz); // YXZ
        case 4: return fbxMultiply(rz, rx, ry); // ZXY
        case 5: return fbxMultiply(rz, ry, rx); // ZYX
        case 6:
            // Spherical XYZ is not representable by a static Euler matrix.
            // FBX exporters rarely use it for model nodes; XYZ is the safest
            // deterministic fallback for static and animated data.
            return fbxMultiply(rx, ry, rz);
        case 0:
        default: return fbxMultiply(rx, ry, rz); // XYZ
    }
};

const fbxDefaultRotation = (rotation: FBXVector3): Matrix => fbxRotation(rotation, 0);

/**
 * Build the FBX local transform using the row-vector convention used by
 * @jyostudio/geometry. This is the transpose/reversed order of Autodesk's
 * column-vector formula and includes all pivot/offset and pre/post terms.
 */
const fbxComposeLocalTransform = (properties: FBXTransformProperties): Matrix => {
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

const fbxComposeLocalRotation = (properties: FBXTransformProperties): Matrix => fbxMultiply(
    Matrix.invert(fbxDefaultRotation(properties.postRotation)),
    fbxRotation(properties.rotation, properties.rotationOrder),
    fbxDefaultRotation(properties.preRotation)
);

const fbxExtractScale = (matrix: Matrix): FBXVector3 => ({
    x: Math.hypot(matrix.m11, matrix.m12, matrix.m13),
    y: Math.hypot(matrix.m21, matrix.m22, matrix.m23),
    z: Math.hypot(matrix.m31, matrix.m32, matrix.m33)
});

const fbxExtractRotation = (matrix: Matrix): Matrix => {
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

const fbxWithoutTranslation = (matrix: Matrix): Matrix => new Matrix(
    matrix.m11, matrix.m12, matrix.m13, matrix.m14,
    matrix.m21, matrix.m22, matrix.m23, matrix.m24,
    matrix.m31, matrix.m32, matrix.m33, matrix.m34,
    0, 0, 0, 1
);

/**
 * 归一化向量。与 Vector3.normalize 使用相同算法，但避免在逐顶点热循环中
 * 创建临时 Vector3 并经过 overload/私有字段访问，减少大量对象分配。
 */
const normalizeVector3 = (x: number, y: number, z: number): Vector3 => {
    const invLength = 1 / Math.sqrt(x * x + y * y + z * z);
    return new Vector3(x * invLength, y * invLength, z * invLength);
};

/**
 * Evaluate a node global transform with FBX's three inheritance modes.
 * The result and all inputs use row-vector matrices.
 */
const fbxComposeGlobalTransform = (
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
        case 1: // eInheritRSrs
            globalRotationScale = fbxMultiply(
                localScale,
                localRotation,
                parentGlobalScaleShear,
                parentRotation
            );
            break;
        case 2: // eInheritRrs
            globalRotationScale = fbxMultiply(
                localScale,
                parentGlobalScaleShearWithoutLocal,
                localRotation,
                parentRotation
            );
            break;
        case 0: // eInheritRrSs
        default:
            globalRotationScale = fbxMultiply(
                localScale,
                parentGlobalScaleShear,
                localRotation,
                parentRotation
            );
            break;
    }

    // Autodesk computes the global translation from the translation component
    // of the complete local pivot transform, then applies the inherited RS.
    const localTranslation = new Vector3(
        localTransform.m41,
        localTransform.m42,
        localTransform.m43
    );
    const translated = Vector3.transform(localTranslation, parentGlobal);
    const globalTranslation = Matrix.createTranslation(translated);
    return fbxMultiply(globalRotationScale, globalTranslation);
};

export class FBXLoader {
    /**
     * 新建一个 FBXLoader 实例。
     */
    constructor();
    constructor(...params: any) {
        FBXLoader[CONSTRUCTOR_SYMBOL].apply(this, params);
    }

    /**
     * 结构化构造函数。
     * @returns FBXLoader 实例。
     */
    public static ["##STRUCT_CONSTRUCTOR##"](): FBXLoader {
        return new FBXLoader();
    }

    private static [CONSTRUCTOR_SYMBOL](...params: any): void {
        FBXLoader[CONSTRUCTOR_SYMBOL] = overload()
            .add([], function (this: FBXLoader) {
            });
        return FBXLoader[CONSTRUCTOR_SYMBOL].apply(this, params);
    }

    /**
     * 解析 FBX 内容。
     * @param content FBX 文件内容字符串或二进制数据。
     * @returns 解析后的模型对象。
     */
    public parse(content: string | ArrayBuffer): Model {
        if (typeof content === "string") {
            const root = this.#parseASCII(content);
            return toTypedArrays(this.#convertFBXToModel(root));
        } else if (content instanceof ArrayBuffer) {
            const magic = "Kaydara FBX Binary  \x00";
            const header = new Uint8Array(content, 0, magic.length);
            let isBinary = true;
            for (let i = 0; i < magic.length; i++) {
                if (header[i] !== magic.charCodeAt(i)) {
                    isBinary = false;
                    break;
                }
            }



            if (isBinary) {
                const root = this.#parseBinary(content);
                return toTypedArrays(this.#convertFBXToModel(root));
            } else {
                const text = Encoding.utf8.getString(new Uint8Array(content));
                const root = this.#parseASCII(text);
                return toTypedArrays(this.#convertFBXToModel(root));
            }
        } else {
            throw new Error("FBXLoader.parse: content must be a string or ArrayBuffer.");
        }


    }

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

            // 处理属性中的注释
            const commentIndex = line.indexOf(";");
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

    #parseNumberArray(str: string, target?: number[]): number[] {
        const res = target || [];
        let p = 0;
        const len = str.length;
        while (p < len) {
            // Skip whitespace and commas
            while (p < len) {
                const code = str.charCodeAt(p);
                if (code !== 44 && code > 32) break; // 44 is comma, 32 is space
                p++;
            }
            if (p >= len) break;

            const start = p;
            // Scan until comma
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

    #parseProperties(propsStr: string): (number | string | number[])[] {
        if (!propsStr) return [];

        const props: (number | string)[] = [];
        let p = 0;
        const len = propsStr.length;

        while (p < len) {
            // Skip leading whitespace and commas
            while (p < len) {
                const c = propsStr.charCodeAt(p);
                if (c !== 44 && c > 32) break;
                p++;
            }
            if (p >= len) break;

            // Check if string
            if (propsStr.charCodeAt(p) === 34) { // "
                p++; // Skip opening quote
                const start = p;
                while (p < len && propsStr.charCodeAt(p) !== 34) {
                    p++;
                }
                const val = propsStr.substring(start, p);
                props.push(val);
                if (p < len) p++; // Skip closing quote
            } else {
                // Number or unquoted string (though FBX mostly quotes strings)
                const start = p;
                while (p < len && propsStr.charCodeAt(p) !== 44) {
                    p++;
                }
                const valStr = propsStr.substring(start, p).trim();
                const num = parseFloat(valStr);
                props.push(isNaN(num) ? valStr : num);
            }
        }

        return props;
    }

    #parseBinary(buffer: ArrayBuffer): FBXNode {
        const data = new DataView(buffer);
        let offset = 0;

        // 检查二进制 FBX 文件头 "Kaydara FBX Binary  \x00"（21 字节 + 0x1A 0x00）
        const magic = "Kaydara FBX Binary  \x00";
        for (let i = 0; i < magic.length; i++) {
            if (data.getUint8(offset++) !== magic.charCodeAt(i)) {
                throw new Error("Invalid FBX binary header");
            }
        }

        // 验证接下来的 0x1A 0x00 字节
        if (data.getUint8(offset++) !== 0x1A || data.getUint8(offset++) !== 0x00) {
            throw new Error("Invalid FBX binary header");
        }

        const version = data.getUint32(offset, true);
        offset += 4;

        const root: FBXNode = { name: "Root", properties: [], children: [] };

        while (offset < buffer.byteLength) {
            const result = this.#readBinaryNode(data, offset, version);
            if (!result) break; // 空记录（Null record）
            root.children.push(result.node);
            offset = result.nextOffset;
        }

        return root;
    }

    #readBinaryNode(data: DataView, offset: number, version: number): { node: FBXNode, nextOffset: number } | null {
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

    #readBinaryProperty(data: DataView, offset: number): { value: any, nextOffset: number } {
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
                    const decompressed = fflate.unzlibSync(compressedData);
                    // 解压结果是新分配的内存，可以安全直接作为 ArrayBuffer 使用
                    if (decompressed.byteOffset === 0 && decompressed.byteLength === decompressed.buffer.byteLength) {
                        arrayBuffer = decompressed.buffer;
                    } else {
                        arrayBuffer = decompressed.buffer.slice(decompressed.byteOffset, decompressed.byteOffset + decompressed.byteLength);
                    }
                    arrayByteOffset = 0;
                    offset += compressedLen;
                } else {
                    throw new Error(`Unknown compression encoding: ${encoding}`);
                }

                if (typeCode === "f") value = new Float32Array(arrayBuffer, arrayByteOffset, arrayLen);
                else if (typeCode === "d") value = new Float64Array(arrayBuffer, arrayByteOffset, arrayLen);
                else if (typeCode === "i") value = new Int32Array(arrayBuffer, arrayByteOffset, arrayLen);
                else if (typeCode === "l") value = Array.from(new BigInt64Array(arrayBuffer, arrayByteOffset, arrayLen), Number);
                else if (typeCode === "b" || typeCode === "c") value = Array.from(new Uint8Array(arrayBuffer, arrayByteOffset, arrayLen), v => v !== 0 ? 1 : 0);

                break;
            default:
                throw new Error(`Unknown property type: ${typeCode} at offset ${offset}`);
        }

        return { value, nextOffset: offset };
    }



    #convertFBXToModel(root: FBXNode): Model {
        const model: Model = {
            name: "FBXModel",
            meshes: [],
            materials: {},
            materialLibraries: []
        };

        // 0. 解析 GlobalSettings 以获取轴向和单位信息
        let axisCorrectionMatrix = Matrix.identity;
        let frameRate = 24.0; 

        // Debug: list root children
        // console.log("[FBXLoader] Root children:", root.children.map(c => c.name));

        const objsNode = root.children.find(n => n.name === "Objects");
        let globalSettings = root.children.find(n => n.name === "GlobalSettings");
        
        // 如果根节点下没有 GlobalSettings，尝试在 Objects 节点下查找
        if (!globalSettings && objsNode) {
            globalSettings = objsNode.children.find(n => n.name === "GlobalSettings");
        }

        if (globalSettings) {
            // console.log("[FBXLoader] Found GlobalSettings. Children:", globalSettings.children.map(c => c.name));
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
                        // Fallback: 如果指定索引处没有值，尝试取最后一个属性（如果是数字）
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
                // console.log(`[FBXLoader] TimeMode: ${timeMode}, FPS: ${frameRate}`);

                // 构建修正矩阵
                // 1. 缩放 (Unit Scale) -> 转换为厘米 (如果 SystemUnit 是厘米)
                // 注意：许多 FBX 文件 UnitScaleFactor 是 1.0 (表示厘米)，但可能数据本身使用了不同单位 (如米)。
                // 这里我们暂且信任 UnitScaleFactor。但如果数据值很大(3700)，那可能是厘米。如果很小(0.37)，可能是米。
                let m = Matrix.createScale(unitScale, unitScale, unitScale);

                // 2. 轴向校正 (Source Basis -> Target Basis)
                // Source: FBX 定义的 Up, Front, Coord(Right)
                // Target (WebGL Standard): Up=+Y, Front=+Z, Right=+X (右手系)
                // 注意：这里 Front=+Z 指的是在 Model Space 中，Z 轴正向代表“前”。
                
                const getVector = (axis: number, sign: number) => {
                    return { x: axis === 0 ? sign : 0, y: axis === 1 ? sign : 0, z: axis === 2 ? sign : 0 };
                };

                // Source Basis Vectors in Source Space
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

                const mapAxis = (srcIndex: number) => {
                    // 如果 Source 的第 srcIndex 轴 (0=X, 1=Y, 2=Z) 是 Up...
                    if (upAxis === srcIndex) return { x: targetUp.x * upAxisSign, y: targetUp.y * upAxisSign, z: targetUp.z * upAxisSign };
                    if (frontAxis === srcIndex) return { x: targetFront.x * frontAxisSign, y: targetFront.y * frontAxisSign, z: targetFront.z * frontAxisSign };
                    if (coordAxis === srcIndex) return { x: targetRight.x * coordAxisSign, y: targetRight.y * coordAxisSign, z: targetRight.z * coordAxisSign };
                    return { x: 0, y: 0, z: 0 };
                };

                const row0 = mapAxis(0); // Source X -> Target Vector
                const row1 = mapAxis(1); // Source Y
                const row2 = mapAxis(2); // Source Z

                // Matrix in row-major order for post-multiplication: v' = v * M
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

        // 辅助：从路径中提取文件名
        const getFilename = (path: string): string => {
            const parts = path.split(/[/\\]/);
            return parts[parts.length - 1];
        };

        const textureMapCache = new Map<string, TextureMap>();

        const getEmbeddedContent = (videoNode: FBXNode | undefined): Uint8Array | string | undefined => {
            const contentNode = videoNode?.children.find(n => n.name === "Content");
            if (!contentNode || contentNode.properties.length === 0) return undefined;
            const content = contentNode.properties[contentNode.properties.length - 1];
            if (content instanceof Uint8Array) return content;
            if (Array.isArray(content)) return new Uint8Array(content);
            if (typeof content === "string" && content.length > 0) return content;
            return undefined;
        };

        const getNodeFilePath = (node: FBXNode | undefined): string => {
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

        const getTextureMap = (textureId: string): TextureMap | null => {
            const cached = textureMapCache.get(textureId);
            if (cached) return cached;

            const textureNode = nodeMap.get(textureId);
            if (!textureNode) return null;
            const videoId = textureNode.name === "Video" ? textureId : videoConnections.get(textureId);
            const videoNode = videoId ? nodeMap.get(videoId) : undefined;
            const filePath = getNodeFilePath(videoNode) || getNodeFilePath(textureNode);
            if (!filePath) return null;

            const textureMap: TextureMap = { file: getFilename(filePath) };
            const embeddedContent = getEmbeddedContent(videoNode ?? (textureNode.name === "Video" ? textureNode : undefined));
            if (embeddedContent !== undefined) textureMap.embeddedContent = embeddedContent;
            textureMapCache.set(textureId, textureMap);
            return textureMap;
        };

        // 辅助：规范化名称（去除 Material:: 等前缀/后缀）
        // cleanName 函数：从 FBX 节点名称中提取实际名称
        // nodeType 参数：当前节点的实际类型（如 "Material", "Model" 等），用于正确识别名称
        const cleanName = (name: any, nodeType?: string): string => {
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
                console.error("Error in cleanName:", name, e);
                return "ErrorName";
            }
        };

        // 辅助：获取节点的实际类型
        // 在二进制 FBX 6.x 中，Deformer 节点的 properties[1] 包含实际类型（如 "Cluster" 或 "Skin"）
        // 在 FBX 7.x 中，节点名称就是实际类型
        const getNodeType = (node: FBXNode | undefined): string => {
            if (!node) return "";
            if (node.name === "Cluster" || node.name === "Skin") return node.name;
            if (node.name !== "Deformer") return node.name;

            const candidates = [node.properties[1], node.properties[2], node.properties[0]]
                .filter(value => value !== undefined)
                .map(value => String(value));
            for (const candidate of candidates) {
                const normalized = candidate.replace(/\0\x01/g, "::").replace(/\0/g, "");
                const parts = normalized.split("::");
                const type = parts.find(part => part === "Cluster" || part === "Skin");
                if (type) return type;
            }
            return node.name;
        };

        // 1. 构建节点映射与父节点映射
        // 使用 String 作为键，避免 BigInt 与 Number 精度不一致导致的主键查找失败
        const nodeMap = new Map<string, FBXNode>();
        // Only Model -> Model scene hierarchy belongs here. FBX objects may
        // have several OO parents (Cluster, Skin, Material, SelectionSet...)
        // and treating those as a single scene parent destroys skeletons.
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
                node.name === "Deformer" || node.name === "Cluster" || node.name === "Skin" ||
                node.name === "AnimationStack" || node.name === "AnimationLayer" || node.name === "AnimationCurveNode" || node.name === "AnimationCurve") {
                
                const id = String(node.properties[0]);
                nodeMap.set(id, node);

                if (node.name === "Material") {
                    const material = this.#parseMaterial(node);
                    if (material) {
                        model.materials[material.name] = material;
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
        const animCurveToNode = new Map<string, { nodeId: string, channel: string }>();
        const nodePropToCurveNode = new Map<string, Map<string, string>>(); // ModelID -> { Prop -> CurveNodeID }

        // 蒙皮相关映射
        const skinClusters = new Map<string, string[]>(); // skinId -> clusterId 列表
        const clusterToJoint = new Map<string, string>(); // clusterId -> 关节（Model）ID
        const geometrySkins = new Map<string, string[]>(); // geometryId/modelId -> skinId 列表
        const clusterData = new Map<string, { indexes?: ArrayLike<number>, weights?: ArrayLike<number>, transform?: ArrayLike<number>, transformLink?: ArrayLike<number> }>();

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
                        } else if (childNode && childNode.name === "Video" && parentNode && parentNode.name === "Texture") {
                            videoConnections.set(parentId, childId);
                        } else if (childNode && childNode.name === "Texture" && parentNode && parentNode.name === "Model") {
                            if (!modelTextureConnections.has(parentId)) {
                                modelTextureConnections.set(parentId, []);
                            }
                            modelTextureConnections.get(parentId)!.push(childId);
                        } else if (childNode && childNode.name === "Geometry" && parentNode && parentNode.name === "Model") {
                            geometryMap.set(parentId, childId);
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
                            // Even if it doesn't have Indexes/Weights children, we treat Model linked to Deformer as a Skinning Cluster link.
                            // We avoid setting parentMap here because Bones should not have Deformer parents in the scene graph.
                            clusterToJoint.set(parentId, childId);
                        } else if (childNode && childNode.name === "Deformer" && parentNode && (parentNode.name === "Deformer" || parentNode.name === "Skin")) {
                            // Deformer（作为 Cluster）-> Deformer（Skin）
                            const hasClusterChildren = childNode.children.some(c => c.name === "Indexes" || c.name === "Weights");
                            if (hasClusterChildren) {
                                if (!skinClusters.has(parentId)) skinClusters.set(parentId, []);
                                skinClusters.get(parentId)!.push(childId);
                            }
                        } else if (childNode && (childType === "Skin" || childNode.name === "Deformer") && parentNode && parentNode.name === "Geometry") {
                            // Skin（Deformer）-> Geometry
                            if (!geometrySkins.has(parentId)) geometrySkins.set(parentId, []);
                            geometrySkins.get(parentId)!.push(childId);
                        } else if (childNode && childNode.name === "AnimationLayer" && parentNode && parentNode.name === "AnimationStack") {
                            animLayerToStack.set(childId, parentId);
                        } else if (childNode && childNode.name === "AnimationCurveNode" && parentNode && parentNode.name === "AnimationLayer") {
                            animNodeToLayer.set(childId, parentId);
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

                        if (childNode && parentNode && childNode.name === "Texture" && parentNode.name === "Material") {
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
                        }
                    }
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

                const entry: { indexes?: ArrayLike<number>, weights?: ArrayLike<number>, transform?: ArrayLike<number>, transformLink?: ArrayLike<number> } = {};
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
                clusterData.set(id, entry);
            }
        }

        // 为每个几何体构建原始蒙皮影响表
        const geometrySkinRaw = new Map<string, {
            joints: { id: string, name: string, transform?: ArrayLike<number>, transformLink?: ArrayLike<number> }[],
            vertexInfluences: Map<number, { jointIndex: number, weight: number }[]>
        }>();

        // Debug: 输出一些映射计数，帮助诊断为何未找到 skin
        // diagnostic logs removed

        // 回退启发式：如果没有任何 Geometry -> Model 的连接（geometryMap 为空），
        // 但在 Objects 中存在唯一的 Geometry 节点，则将该 Geometry 关联到所有类型为 Mesh 的 Model。
        // 同时，将所有找到的 Skin/Deformer 也关联到该 Geometry，便于后续解析蒙皮数据。
        if (geometryMap.size === 0) {
            const geometryIds: string[] = [];
            for (const [nid, n] of nodeMap.entries()) {
                if (n.name === "Geometry") geometryIds.push(nid);
            }
            // geometryIds diagnostic removed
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

                // fallback mapping applied for single Geometry
            }
            else {
                // 列出所有 Model::Mesh 节点以供诊断
                const meshes: Array<{ id: any, name: string, type: string }> = [];
                for (const [mid, mnode] of nodeMap.entries()) {
                    if (mnode.name === "Model") {
                        let mtype = "";
                        let mname = "";
                        if (typeof mnode.properties[0] === "number" || typeof mnode.properties[0] === "bigint") { mname = String(mnode.properties[1]); mtype = String(mnode.properties[2] || ""); }
                        else { mname = String(mnode.properties[0]); mtype = String(mnode.properties[1] || ""); }
                        meshes.push({ id: mid, name: mname, type: mtype });
                    }
                }
                // models diagnostic removed
            }
        }

        for (const [geometryId, skinIds] of geometrySkins.entries()) {
            const joints: { id: string, name: string, transform?: ArrayLike<number>, transformLink?: ArrayLike<number> }[] = [];
            const vertexInfluences = new Map<number, { jointIndex: number, weight: number }[]>();

            for (const skinId of skinIds) {
                const clusterIds = skinClusters.get(skinId) || [];
                for (const clusterId of clusterIds) {
                    const jointModelId = clusterToJoint.get(clusterId);
                    if (jointModelId === undefined) continue;

                    // 解析关节名称
                    const jointNode = nodeMap.get(jointModelId); // using string key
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
                    joints.push({ id: String(jointModelId), name: jointName, transform: clusterEntry ? clusterEntry.transform : undefined, transformLink: clusterEntry ? clusterEntry.transformLink : undefined });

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
                           propKey === "3dsmax|parameters|metalness_map") {
                    material.metallicMap = textureMap;
                    material.metalnessMap = textureMap;
                } else {
                    // 未知属性 - 打印日志以便调试和添加支持
                    console.warn(`[FBX] 未知纹理属性: "${property}" -> ${textureMap.file}`);
                }

            }
        }

        const transformPropertiesCache = new Map<string, FBXTransformProperties>();
        const localTransformCache = new Map<string, Matrix>();
        const sourceGlobalTransformCache = new Map<string, Matrix>();

        const getTransformProperties = (nodeId: string): FBXTransformProperties => {
            let properties = transformPropertiesCache.get(nodeId);
            if (!properties) {
                properties = this.#getNodeTransformProperties(nodeMap.get(nodeId));
                transformPropertiesCache.set(nodeId, properties);
            }
            return properties;
        };

        const getLocalTransform = (nodeId: string): Matrix => {
            let local = localTransformCache.get(nodeId);
            if (!local) {
                local = fbxComposeLocalTransform(getTransformProperties(nodeId));
                localTransformCache.set(nodeId, local);
            }
            return local;
        };

        const getSourceGlobalTransform = (nodeId: string, visiting = new Set<string>()): Matrix => {
            const cached = sourceGlobalTransformCache.get(nodeId);
            if (cached) return cached;
            if (visiting.has(nodeId)) {
                throw new Error(`FBX model hierarchy contains a cycle at node ${nodeId}.`);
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

        const getGlobalTransform = (nodeId: string): Matrix => Matrix.multiply(
            getSourceGlobalTransform(nodeId),
            axisCorrectionMatrix
        );

        // -----------------------------------------------------------------------------------------
        // 构建骨架（Skeleton）与绑定姿势（BindPose）
        // -----------------------------------------------------------------------------------------
        const bindPose: Matrix[] = [];
        const inverseBindPose: Matrix[] = [];
        const skeletonHierarchy: number[] = [];
        const boneNames: string[] = [];
        const animationClips: { [name: string]: AnimationClip } = {};
        const boneIdToIndex = new Map<string, number>();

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

        const getDepth = (id: string): number => {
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

        for (const boneId of sortedBones) {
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
                            // Apply global axis correction to the bind calibration matrix
                            // so it matches the corrected mesh vertices space.
                            globalBindPose = Matrix.multiply(rawGlobal, axisCorrectionMatrix);
                            break; 
                        }
                    }
                }
            }

            if (!globalBindPose) {
                globalBindPose = getGlobalTransform(boneId);
            }

            inverseBindPose.push(Matrix.invert(globalBindPose));

            if (parentIndex !== -1) {
                const parentGlobalInv = inverseBindPose[parentIndex];
                const parentGlobal = Matrix.invert(parentGlobalInv);
                const local = Matrix.multiply(globalBindPose, Matrix.invert(parentGlobal));
                bindPose.push(local);
            } else {
                 bindPose.push(globalBindPose);
            }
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
        
        for (const stack of stackNodes) {
             const rawName = typeof stack.properties[1] === "string" ? stack.properties[1] : String(stack.properties[0]);
             // Global regex replace to be safe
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

             // Parse Start/Stop time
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
                  // Fallback or just 1.0
                  // Some stacks might be just poses
                  
                  // if (layers.length > 0) console.log(`Stack ${stackName} has duration <= 0, defaulting to 1s`);
                  duration = 1.0;
             }

             if (layers.length === 0) {
                 // console.warn(`Stack ${stackName} (ID: ${stack.properties[0]}) has no layers. Skipping.`);
                 continue;
             }

             // console.log(`Processing Stack: ${stackName}, Layers: ${layers.length}, Duration: ${duration.toFixed(3)}s, Start: ${startTime.toFixed(3)}s`);

             const layer0 = layers[0];
             const boneCurves = new Map<number, { translation?: FBXNode, rotation?: FBXNode, scaling?: FBXNode }>();
             
             const layerCurveNodes: FBXNode[] = [];
             layer0.children.filter(n => n.name === "AnimationCurveNode").forEach(n => layerCurveNodes.push(n));
             for(const [cNodeId, lId] of animNodeToLayer) {
                 if (String(lId) === String(layer0.properties[0])) {
                     const cn = nodeMap.get(cNodeId);
                     if(cn && !layerCurveNodes.includes(cn)) layerCurveNodes.push(cn);
                 }
             }

             const curveNodeHasKeyframes = (curveNode: FBXNode | undefined): boolean => {
                 if (!curveNode) return false;
                 const curveNodeId = String(curveNode.properties[0]);
                 for (const [curveId, connection] of animCurveToNode) {
                     if (String(connection.nodeId) !== curveNodeId) continue;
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
             
             for(const [boneId, boneIdx] of boneIdToIndex) {
                  const propMap = nodePropToCurveNode.get(boneId);
                  if(!propMap) continue;
                  
                  const curves: { translation?: FBXNode, rotation?: FBXNode, scaling?: FBXNode } = {};
                  let hasCurves = false;
                  
                  if (propMap.has("Lcl Translation")) {
                      const cnId = propMap.get("Lcl Translation");
                      const cn = nodeMap.get(cnId!);
                      if (cn && layerCurveNodes.includes(cn) && curveNodeHasKeyframes(cn)) {
                          curves.translation = cn; hasCurves = true;
                      }
                  }
                  if (propMap.has("Lcl Rotation")) {
                      const cnId = propMap.get("Lcl Rotation");
                      const cn = nodeMap.get(cnId!);
                      if (cn && layerCurveNodes.includes(cn) && curveNodeHasKeyframes(cn)) {
                          curves.rotation = cn; hasCurves = true;
                      }
                  }
                  if (propMap.has("Lcl Scaling")) {
                      const cnId = propMap.get("Lcl Scaling");
                      const cn = nodeMap.get(cnId!);
                      if (cn && layerCurveNodes.includes(cn) && curveNodeHasKeyframes(cn)) {
                          curves.scaling = cn; hasCurves = true;
                      }
                  }
                  
                  if (hasCurves) boneCurves.set(boneIdx, curves);
             }
             
             // Gather defaults
             const boneDefaults = new Map<number, FBXTransformProperties>();
             for(const [boneId, boneIdx] of boneIdToIndex) {
                  // boneId might be "Model::Name" or "Name", or numeric ID
                  // Find actual node
                  let node = nodeMap.get(boneId);
                  if(!node && typeof boneId === 'string' && boneId.includes("::")) {
                      // fallback
                  }
                   // To avoid complex lookups that might fail, rely on our existing helpers if possible?
                  // boneIdToIndex map keys are actually the Node Names (usually) cleaned up? 
                  // No, in `convertFBXToModel`, `boneIdToIndex` keys are what `getJointNode` returns.
                  
                  // Let's iterate `nodeMap` and find matching ID? 
                  // `boneIdToIndex` keys ARE the IDs or Names.
                  
                  if (nodeMap.has(boneId)) {
                        node = nodeMap.get(boneId);
                  }
                  
                  if (node) {
                      const tf = this.#getNodeTransformProperties(node);
                      boneDefaults.set(boneIdx, tf);
                  }
             }

             if (boneCurves.size > 0) {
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
                     // 旧版 fallback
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

                 const clip = this.#sampleAnimation(stackName, durationSec, boneCurves, nodeMap, animCurveToNode, boneDefaults, frameRate, startSec);


                 // Apply axis correction to root bone keyframes in the clip
                 if (clip && clip.keyframes) {
                     for (const kf of clip.keyframes) {
                         const parentIdx = skeletonHierarchy[kf.boneIndex];
                         // If it's a root bone (no parent in hierarchy), apply axis correction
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
                                 // Apply correction: NewT = T * Correction
                                 // (Matches: Global = Local * AxisCorrection for root)
                                 const newMat = Matrix.multiply(mat, axisCorrectionMatrix);
                                 // Assign back
                                 kf.transform = (newMat as any).values ? (newMat as any).values : newMat;
                             }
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
            this.#parseTakes(takesNode, animationClips, boneIdToIndex, nodeMap, axisCorrectionMatrix, skeletonHierarchy);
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
                                const getLayerTextureMap = (texIndex: number): TextureMap | null => {
                                    // FBX 6.x stores TextureId relative to the textures connected
                                    // directly to the current Model. Modern FBX files generally use
                                    // property connections and fall back to declaration order here.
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
                                        if (textureMap && !mat.diffuseMap) {
                                            mat.diffuseMap = textureMap;
                                        }
                                    }

                                    // 高光纹理 (LayerElementSpecularTextures)
                                    const specularTexIndex = (f as any).fbxSpecularTextureId;
                                    if (typeof specularTexIndex === "number") {
                                        const textureMap = getLayerTextureMap(specularTexIndex);
                                        if (textureMap && !mat.specularMap) {
                                            mat.specularMap = textureMap;
                                        }
                                    }

                                    // 法线/凹凸纹理 (LayerElementBumpTextures)
                                    const bumpTexIndex = (f as any).fbxBumpTextureId;
                                    if (typeof bumpTexIndex === "number") {
                                        const textureMap = getLayerTextureMap(bumpTexIndex);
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
                        if (geometrySkinRaw.has(geomKey)) {
                            // 注意：geometrySkinRaw 可能是以 modelId 为键存储（兼容性回退），因此使用 geomKey 获取
                            const raw = geometrySkinRaw.get(geomKey)!;
                            const vertexCount = mesh.vertices.length / 4;
                            const jointCount = raw.joints.length;

                            // Build Local(Skin Joint Index) -> Global(Skeleton Bone Index) mapping
                            const localToGlobal = new Map<number, number>();
                            for (let ji = 0; ji < jointCount; ji++) {
                                const jid = String(raw.joints[ji].id);
                                if (boneIdToIndex.has(jid)) {
                                    localToGlobal.set(ji, boneIdToIndex.get(jid)!);
                                }
                            }

                            const jointIndices: number[][] = new Array(vertexCount);
                            const jointWeights: number[][] = new Array(vertexCount);
                            for (let vi = 0; vi < vertexCount; vi++) { jointIndices[vi] = []; jointWeights[vi] = []; }

                            for (const [vid, infls] of raw.vertexInfluences.entries()) {
                                if (vid < 0 || vid >= vertexCount) continue;
                                // 按权重降序排序影响列表并保留全部（调用方可裁剪到 4 个）
                                infls.sort((a: { jointIndex: number, weight: number }, b: { jointIndex: number, weight: number }) => b.weight - a.weight);
                                for (const inf of infls) {
                                    // Remap to global skeleton index
                                    const gIdx = localToGlobal.get(inf.jointIndex);
                                    if (gIdx !== undefined) {
                                        jointIndices[vid].push(gIdx);
                                        jointWeights[vid].push(inf.weight);
                                    }
                                }
                            }

                            // 准备包含逆绑定矩阵的关节数据
                            const joints: JointInfo[] = [];
                            for (let ji = 0; ji < raw.joints.length; ji++) {
                                const rj = raw.joints[ji];
                                const globalIndex = boneIdToIndex.get(String(rj.id));
                                const ibmMat = globalIndex !== undefined
                                    ? inverseBindPose[globalIndex]
                                    : undefined;
                                joints.push({ name: rj.name, id: rj.id, inverseBindMatrix: ibmMat });
                            }

                            // 使用 Model 场景层级计算关节的父索引
                            const idToIndex = new Map<string, number>();
                            for (let i = 0; i < joints.length; i++) idToIndex.set(String(joints[i].id!), i);
                            for (let i = 0; i < joints.length; i++) {
                                const jid = String(joints[i].id);
                                if (!jid) continue;
                                let p = modelParentMap.get(jid);
                                let parentIndex: number | undefined = undefined;
                                // 向上遍历直到找到属于关节集合的父节点或到达根节点
                                while (p && p !== "0") {
                                    if (idToIndex.has(p)) { parentIndex = idToIndex.get(p); break; }
                                    p = modelParentMap.get(p);
                                }
                                if (typeof parentIndex === "number") joints[i].parent = parentIndex;
                            }

                            // 将每顶点的影响数限制到最多 4 个并归一化权重
                            for (let vi = 0; vi < jointIndices.length; vi++) {
                                const inds = jointIndices[vi];
                                const wgts = jointWeights[vi];
                                if (!inds || inds.length === 0) {
                                    jointIndices[vi] = [];
                                    jointWeights[vi] = [];
                                    continue;
                                }
                                // 组合索引和权重并排序
                                const pairs = inds.map((ii, idx) => ({ i: ii, w: wgts[idx] || 0 }));
                                pairs.sort((a, b) => b.w - a.w);
                                const top = pairs.slice(0, 4);
                                let sum = top.reduce((s, p) => s + p.w, 0);
                                if (sum <= 0) {
                                    // 回退策略：将权重 1 分配给第一个影响项
                                    top[0].w = 1; sum = 1;
                                }
                                // 归一化权重
                                for (let k = 0; k < top.length; k++) top[k].w = top[k].w / sum;

                                jointIndices[vi] = top.map(p => p.i);
                                jointWeights[vi] = top.map(p => p.w);
                            }

                            // 扁平化蒙皮影响，避免为每个顶点保留两个小数组（大模型可达数百万数组）
                            const flatSkin = flattenSkinInfluences(jointIndices, jointWeights);
                            (mesh as any).skin = {
                                joints: joints,
                                jointOffsets: flatSkin.jointOffsets,
                                jointIndices: flatSkin.jointIndices,
                                jointWeights: flatSkin.jointWeights
                            };
                        }

                        model.meshes.push(mesh);
                    }
                } else if (type === "NurbsCurve") {
                    // 完整解析 NURBS 曲线：读取控制点、结点向量、阶数，使用 DeBoor 在参数区间内采样生成折线表示
                    const geometryId = geometryMap.get(id);
                    const geomNode = geometryId ? nodeMap.get(geometryId) : null;
                    if (!geomNode) continue;

                    const getArrayFromChild = (n: FBXNode | undefined, childName: string): number[] | null => {
                        if (!n) return null;
                        const c = n.children.find(ch => ch.name === childName);
                        if (!c || c.properties.length === 0) return null;
                        const last = c.properties[c.properties.length - 1] as any;
                        if (Array.isArray(last)) return Array.from(last as number[]);
                        if (ArrayBuffer.isView(last)) return Array.from(last as any);
                        // fallback: if properties itself are numbers
                        if (c.properties.every(p => typeof p === 'number' || typeof p === 'bigint')) return c.properties.map(x => Number(x));
                        return null;
                    };

                    const pointsArr = getArrayFromChild(geomNode, "Points");
                    if (!pointsArr || pointsArr.length === 0) continue;

                    // Rational flag (1 => has weight component)
                    const rationalNode = geomNode.children.find(n => n.name === "Rational");
                    const isRational = rationalNode && rationalNode.properties.length > 0 && Number(rationalNode.properties[0]) === 1;

                    const orderNode = geomNode.children.find(n => n.name === "Order");
                    const orderVal = orderNode && orderNode.properties.length > 0 ? Number(orderNode.properties[0]) : 3;
                    const degree = Math.max(1, orderVal - 1);

                    const knot = getArrayFromChild(geomNode, "KnotVector") || [];

                    // Read Form property (Open, Closed, Periodic)
                    const formNode = geomNode.children.find(n => n.name === "Form");
                    const form = formNode && formNode.properties.length > 0 ? String(formNode.properties[0]) : "Open";

                    // FBX format: Points are always stored as (x, y, z, w) with stride 4
                    // Even when Rational=0, the w component exists (usually 1)
                    const stride = 4;
                    const ctrlCount = Math.floor(pointsArr.length / stride);
                    const ctrlPts: { x:number,y:number,z:number,w:number }[] = [];
                    for (let i = 0; i < ctrlCount; i++) {
                        const base = i * stride;
                        const x = Number(pointsArr[base] || 0);
                        const y = Number(pointsArr[base + 1] || 0);
                        const z = Number(pointsArr[base + 2] || 0);
                        const w = Number(pointsArr[base + 3] || 1);
                        ctrlPts.push({ x, y, z, w });
                    }

                    // Handle Form property (per THREE.js FBXLoader behavior)
                    // Closed: duplicate first control point at the end
                    // Periodic: adjust knot domain and duplicate first `degree` control points at the end
                    const p = degree;
                    let startKnot: number | undefined;
                    let endKnot: number | undefined;
                    
                    if (form === "Closed") {
                        // For closed curves, duplicate the first control point
                        ctrlPts.push({ ...ctrlPts[0] });
                    } else if (form === "Periodic") {
                        // For periodic curves, adjust the knot domain and duplicate control points
                        startKnot = p;
                        endKnot = knot.length - 1 - startKnot;
                        for (let i = 0; i < p; i++) {
                            ctrlPts.push({ ...ctrlPts[i] });
                        }
                    }

                    // Domain - compute n from knot vector length (per THREE.js NURBSUtils.findSpan)
                    const U = knot.length > 0 ? knot : null;
                    // n for findSpan should be computed from knot vector, not control points
                    const nFromKnot = U ? U.length - p - 1 : ctrlPts.length - 1;
                    let uStart = 0, uEnd = 1;
                    if (U && U.length > 0) {
                        // For periodic curves, use the adjusted knot domain
                        if (startKnot !== undefined && endKnot !== undefined) {
                            uStart = U[startKnot];
                            uEnd = U[endKnot];
                        } else {
                            uStart = U[p];
                            uEnd = U[U.length - p - 1];
                        }
                    }

                    // DeBoor evaluation in homogeneous coords
                    // findSpan: per THREE.js NURBSUtils - n is derived from knot vector
                    const findSpan = (p: number, u: number, U: number[]) => {
                        const n = U.length - p - 1;
                        if (u >= U[n]) {
                            return n - 1;
                        }
                        if (u <= U[p]) {
                            return p;
                        }
                        let low = p;
                        let high = n;
                        let mid = Math.floor((low + high) / 2);
                        while (u < U[mid] || u >= U[mid + 1]) {
                            if (u < U[mid]) {
                                high = mid;
                            } else {
                                low = mid;
                            }
                            mid = Math.floor((low + high) / 2);
                        }
                        return mid;
                    };

                    const deBoor = (u: number, i: number, p: number, U: number[], Pw: {x:number,y:number,z:number,w:number}[]) => {
                        // d[j] = Pw[i-p + j] (copy)
                        const d: {x:number,y:number,z:number,w:number}[] = [];
                        for (let j = 0; j <= p; j++) {
                            const idx = i - p + j;
                            const cp = Pw[idx];
                            d[j] = { x: cp.x * cp.w, y: cp.y * cp.w, z: cp.z * cp.w, w: cp.w };
                        }

                        for (let r = 1; r <= p; r++) {
                            for (let j = p; j >= r; j--) {
                                const denom = U[i + j - r + 1] - U[i - p + j];
                                let alpha = 0;
                                if (denom !== 0) alpha = (u - U[i - p + j]) / denom;
                                const dj1 = d[j - 1];
                                const dj = d[j];
                                d[j] = {
                                    x: (1 - alpha) * dj1.x + alpha * dj.x,
                                    y: (1 - alpha) * dj1.y + alpha * dj.y,
                                    z: (1 - alpha) * dj1.z + alpha * dj.z,
                                    w: (1 - alpha) * dj1.w + alpha * dj.w
                                };
                            }
                        }

                        const out = d[p];
                        if (!out || out.w === 0) return { x: 0, y: 0, z: 0, w: 1 };
                        return { x: out.x / out.w, y: out.y / out.w, z: out.z / out.w, w: 1 };
                    };

                    const mesh: any = {
                        type: GeometryType.NurbsCurve,
                        name,
                        vertices: [],
                        normals: [],
                        colors: [],
                        textureCoordinates: [],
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

                    // Sampling resolution heuristic (similar to THREE.js: controlPoints.length * 12)
                    const steps = Math.max(8, ctrlPts.length * 12);
                    const Pw = ctrlPts; // homogeneous control points with weight

                    const sampled: { pos: {x:number,y:number,z:number}, t: number }[] = [];
                    for (let si = 0; si <= steps; si++) {
                        const t = si / steps;
                        const u = uStart + t * (uEnd - uStart);
                        let span: number;
                        if (U) {
                            span = findSpan(p, u, U);
                        } else {
                            // Fallback when no knot vector
                            const n = Pw.length - 1;
                            span = Math.min(n, Math.floor(u * n) + p);
                        }
                        const pt = U ? deBoor(u, span, p, U, Pw) : (() => {
                            const n = Pw.length - 1;
                            const idx = Math.min(n, Math.floor(t * (n + 1)));
                            const c = Pw[idx];
                            return { x: c.x, y: c.y, z: c.z, w: 1 };
                        })();
                        
                        // Sanitize point: replace any NaN/Inf with 0
                        let sx = pt.x, sy = pt.y, sz = pt.z;
                        if (!isFinite(sx)) sx = 0;
                        if (!isFinite(sy)) sy = 0;
                        if (!isFinite(sz)) sz = 0;
                        
                        sampled.push({ pos: { x: sx, y: sy, z: sz }, t });
                    }

                    // Store sampled points as vertices and create a polyline
                    const globalMatrix = getGlobalTransform(id);
                    const lineIndices: number[] = [];
                    
                    for (let i = 0; i < sampled.length; i++) {
                        const cur = sampled[i].pos;
                        // Apply global transform to the point
                        const transformed = Vector3.transform(new Vector3(cur.x, cur.y, cur.z), globalMatrix);
                        mesh.vertices.push(new Vector4(transformed.x, transformed.y, transformed.z, 1));
                        lineIndices.push(mesh.vertices.length - 1);
                    }
                    
                    // Store the line as an array of vertex indices
                    mesh.lines.push(lineIndices);

                    model.meshes.push(mesh);
                } else if (type === "NurbsSurface") {
                    // 完整解析 NURBS 曲面：读取控制点、U/V结点向量、U/V阶数，使用 DeBoor 在参数区间内采样生成网格表示
                    const geometryId = geometryMap.get(id);
                    const geomNode = geometryId ? nodeMap.get(geometryId) : null;
                    if (!geomNode) continue;

                    const getArrayFromChild = (n: FBXNode | undefined, childName: string): number[] | null => {
                        if (!n) return null;
                        const c = n.children.find(ch => ch.name === childName);
                        if (!c || c.properties.length === 0) return null;
                        const last = c.properties[c.properties.length - 1] as any;
                        if (Array.isArray(last)) return Array.from(last as number[]);
                        if (ArrayBuffer.isView(last)) return Array.from(last as any);
                        if (c.properties.every(p => typeof p === 'number' || typeof p === 'bigint')) return c.properties.map(x => Number(x));
                        return null;
                    };

                    const getPropertyValue = (n: FBXNode | undefined, propName: string): any => {
                        if (!n) return null;
                        const c = n.children.find(ch => ch.name === propName);
                        if (!c || c.properties.length === 0) return null;
                        return c.properties[0];
                    };

                    const pointsArr = getArrayFromChild(geomNode, "Points");
                    if (!pointsArr || pointsArr.length === 0) continue;

                    // NURBS Surface has separate U and V orders
                    const orderU = Number(getPropertyValue(geomNode, "NurbsUOrder") || getPropertyValue(geomNode, "NurbsSurfaceOrder") || 4);
                    const orderV = Number(getPropertyValue(geomNode, "NurbsVOrder") || getPropertyValue(geomNode, "NurbsSurfaceOrder") || 4);
                    const degreeU = Math.max(1, orderU - 1);
                    const degreeV = Math.max(1, orderV - 1);

                    // Dimension: number of control points in U and V directions
                    const dimU = Number(getPropertyValue(geomNode, "NurbsUDimension") || getPropertyValue(geomNode, "Dimension") || 0);
                    const dimV = Number(getPropertyValue(geomNode, "NurbsVDimension") || 0);

                    // Knot vectors for U and V directions
                    const knotU = getArrayFromChild(geomNode, "KnotVectorU") || [];
                    const knotV = getArrayFromChild(geomNode, "KnotVectorV") || [];

                    // Form property for U and V (Open, Closed, Periodic)
                    const formU = String(getPropertyValue(geomNode, "FormU") || getPropertyValue(geomNode, "Form") || "Open");
                    const formV = String(getPropertyValue(geomNode, "FormV") || "Open");

                    // FBX format: Points are always stored as (x, y, z, w) with stride 4
                    const stride = 4;
                    const ctrlCount = Math.floor(pointsArr.length / stride);
                    
                    // Build 2D array of control points
                    // In FBX, control points are stored in row-major order (V varies fastest, or U varies fastest depending on exporter)
                    // We'll try to infer the correct dimension if not provided
                    let actualDimU = dimU > 0 ? dimU : 0;
                    let actualDimV = dimV > 0 ? dimV : 0;
                    
                    if (actualDimU === 0 || actualDimV === 0) {
                        // Try to infer from knot vector lengths
                        if (knotU.length > 0) actualDimU = knotU.length - orderU;
                        if (knotV.length > 0) actualDimV = knotV.length - orderV;
                        
                        // Fallback: assume square grid
                        if (actualDimU === 0 || actualDimV === 0) {
                            actualDimU = Math.floor(Math.sqrt(ctrlCount));
                            actualDimV = Math.floor(ctrlCount / actualDimU);
                        }
                    }

                    if (actualDimU * actualDimV !== ctrlCount) {
                        console.warn(`NurbsSurface ${name}: dimension mismatch. Expected ${actualDimU * actualDimV} control points, got ${ctrlCount}`);
                        continue;
                    }

                    // Build 2D control point array [u][v]
                    const ctrlPts: { x: number, y: number, z: number, w: number }[][] = [];
                    for (let u = 0; u < actualDimU; u++) {
                        ctrlPts[u] = [];
                        for (let v = 0; v < actualDimV; v++) {
                            const idx = u * actualDimV + v;
                            const base = idx * stride;
                            const x = Number(pointsArr[base] || 0);
                            const y = Number(pointsArr[base + 1] || 0);
                            const z = Number(pointsArr[base + 2] || 0);
                            const w = Number(pointsArr[base + 3] || 1);
                            ctrlPts[u][v] = { x, y, z, w };
                        }
                    }

                    // Handle Form property for U direction
                    const pU = degreeU;
                    let startKnotU: number | undefined;
                    let endKnotU: number | undefined;
                    
                    if (formU === "Closed") {
                        // For closed surfaces in U, duplicate the first row of control points
                        const lastRow: { x: number, y: number, z: number, w: number }[] = [];
                        for (let v = 0; v < actualDimV; v++) {
                            lastRow.push({ ...ctrlPts[0][v] });
                        }
                        ctrlPts.push(lastRow);
                    } else if (formU === "Periodic") {
                        startKnotU = pU;
                        endKnotU = knotU.length - 1 - startKnotU;
                        for (let i = 0; i < pU; i++) {
                            const row: { x: number, y: number, z: number, w: number }[] = [];
                            for (let v = 0; v < actualDimV; v++) {
                                row.push({ ...ctrlPts[i][v] });
                            }
                            ctrlPts.push(row);
                        }
                    }

                    // Handle Form property for V direction
                    const pV = degreeV;
                    let startKnotV: number | undefined;
                    let endKnotV: number | undefined;
                    
                    if (formV === "Closed") {
                        // For closed surfaces in V, duplicate the first column of control points
                        for (let u = 0; u < ctrlPts.length; u++) {
                            ctrlPts[u].push({ ...ctrlPts[u][0] });
                        }
                    } else if (formV === "Periodic") {
                        startKnotV = pV;
                        endKnotV = knotV.length - 1 - startKnotV;
                        for (let u = 0; u < ctrlPts.length; u++) {
                            for (let i = 0; i < pV; i++) {
                                ctrlPts[u].push({ ...ctrlPts[u][i] });
                            }
                        }
                    }

                    // Domain computation
                    const U = knotU.length > 0 ? knotU : null;
                    const V = knotV.length > 0 ? knotV : null;
                    
                    let uStart = 0, uEnd = 1;
                    if (U && U.length > 0) {
                        if (startKnotU !== undefined && endKnotU !== undefined) {
                            uStart = U[startKnotU];
                            uEnd = U[endKnotU];
                        } else {
                            uStart = U[pU];
                            uEnd = U[U.length - pU - 1];
                        }
                    }
                    
                    let vStart = 0, vEnd = 1;
                    if (V && V.length > 0) {
                        if (startKnotV !== undefined && endKnotV !== undefined) {
                            vStart = V[startKnotV];
                            vEnd = V[endKnotV];
                        } else {
                            vStart = V[pV];
                            vEnd = V[V.length - pV - 1];
                        }
                    }

                    // NURBS basis functions and surface evaluation
                    const findSpan = (p: number, u: number, U: number[]) => {
                        const n = U.length - p - 1;
                        if (u >= U[n]) return n - 1;
                        if (u <= U[p]) return p;
                        let low = p;
                        let high = n;
                        let mid = Math.floor((low + high) / 2);
                        while (u < U[mid] || u >= U[mid + 1]) {
                            if (u < U[mid]) {
                                high = mid;
                            } else {
                                low = mid;
                            }
                            mid = Math.floor((low + high) / 2);
                        }
                        return mid;
                    };

                    const calcBasisFunctions = (span: number, u: number, p: number, U: number[]): number[] => {
                        const N: number[] = [1.0];
                        const left: number[] = [];
                        const right: number[] = [];
                        
                        for (let j = 1; j <= p; j++) {
                            left[j] = u - U[span + 1 - j];
                            right[j] = U[span + j] - u;
                            let saved = 0.0;
                            for (let r = 0; r < j; r++) {
                                const rv = right[r + 1];
                                const lv = left[j - r];
                                const temp = N[r] / (rv + lv);
                                N[r] = saved + rv * temp;
                                saved = lv * temp;
                            }
                            N[j] = saved;
                        }
                        return N;
                    };

                    const calcSurfacePoint = (
                        uParam: number, vParam: number,
                        degU: number, degV: number,
                        knotU: number[], knotV: number[],
                        P: { x: number, y: number, z: number, w: number }[][]
                    ): { x: number, y: number, z: number } => {
                        const uspan = findSpan(degU, uParam, knotU);
                        const vspan = findSpan(degV, vParam, knotV);
                        const Nu = calcBasisFunctions(uspan, uParam, degU, knotU);
                        const Nv = calcBasisFunctions(vspan, vParam, degV, knotV);
                        
                        const temp: { x: number, y: number, z: number, w: number }[] = [];
                        for (let l = 0; l <= degV; l++) {
                            temp[l] = { x: 0, y: 0, z: 0, w: 0 };
                            for (let k = 0; k <= degU; k++) {
                                const uIdx = uspan - degU + k;
                                const vIdx = vspan - degV + l;
                                if (uIdx < 0 || uIdx >= P.length || vIdx < 0 || vIdx >= P[uIdx].length) continue;
                                
                                const point = P[uIdx][vIdx];
                                const w = point.w;
                                const Nk = Nu[k];
                                temp[l].x += point.x * w * Nk;
                                temp[l].y += point.y * w * Nk;
                                temp[l].z += point.z * w * Nk;
                                temp[l].w += w * Nk;
                            }
                        }
                        
                        const Sw = { x: 0, y: 0, z: 0, w: 0 };
                        for (let l = 0; l <= degV; l++) {
                            Sw.x += temp[l].x * Nv[l];
                            Sw.y += temp[l].y * Nv[l];
                            Sw.z += temp[l].z * Nv[l];
                            Sw.w += temp[l].w * Nv[l];
                        }
                        
                        if (Sw.w === 0) return { x: 0, y: 0, z: 0 };
                        return {
                            x: Sw.x / Sw.w,
                            y: Sw.y / Sw.w,
                            z: Sw.z / Sw.w
                        };
                    };

                    // Create mesh for NURBS surface
                    const mesh: any = {
                        type: GeometryType.NurbsSurface,
                        name,
                        vertices: [],
                        normals: [],
                        colors: [],
                        textureCoordinates: [],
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

                    // Sampling resolution
                    const stepsU = Math.max(8, ctrlPts.length * 8);
                    const stepsV = Math.max(8, (ctrlPts[0]?.length || 1) * 8);

                    const globalMatrix = getGlobalTransform(id);

                    // Generate sampled surface points
                    const sampledGrid: { x: number, y: number, z: number }[][] = [];
                    
                    for (let ui = 0; ui <= stepsU; ui++) {
                        sampledGrid[ui] = [];
                        const tU = ui / stepsU;
                        const uParam = uStart + tU * (uEnd - uStart);
                        
                        for (let vi = 0; vi <= stepsV; vi++) {
                            const tV = vi / stepsV;
                            const vParam = vStart + tV * (vEnd - vStart);
                            
                            let pt: { x: number, y: number, z: number };
                            if (U && V) {
                                pt = calcSurfacePoint(uParam, vParam, pU, pV, U, V, ctrlPts);
                            } else {
                                // Fallback: bilinear interpolation if no knot vectors
                                const uIdx = Math.floor(tU * (ctrlPts.length - 1));
                                const vIdx = Math.floor(tV * (ctrlPts[0].length - 1));
                                const cp = ctrlPts[uIdx][vIdx];
                                pt = { x: cp.x, y: cp.y, z: cp.z };
                            }
                            
                            // Sanitize point
                            if (!isFinite(pt.x)) pt.x = 0;
                            if (!isFinite(pt.y)) pt.y = 0;
                            if (!isFinite(pt.z)) pt.z = 0;
                            
                            // Apply global transform
                            const transformed = Vector3.transform(new Vector3(pt.x, pt.y, pt.z), globalMatrix);
                            sampledGrid[ui][vi] = { x: transformed.x, y: transformed.y, z: transformed.z };
                        }
                    }

                    // Convert sampled grid to vertices and faces
                    const vertexGrid: number[][] = [];
                    for (let ui = 0; ui <= stepsU; ui++) {
                        vertexGrid[ui] = [];
                        for (let vi = 0; vi <= stepsV; vi++) {
                            const pt = sampledGrid[ui][vi];
                            mesh.vertices.push(new Vector4(pt.x, pt.y, pt.z, 1));
                            // UV coordinates
                            mesh.textureCoordinates.push(new Vector3(ui / stepsU, vi / stepsV, 0));
                            vertexGrid[ui][vi] = mesh.vertices.length - 1;
                        }
                    }

                    // Helper to create a triangle face
                    const createFace = (i0: number, i1: number, i2: number, t0: number, t1: number, t2: number): Face => ({
                        vertexIndices: [i0, i1, i2],
                        textureIndices: [t0, t1, t2],
                        normalIndices: [],
                        tangentIndices: []
                    });

                    // Generate triangle faces
                    for (let ui = 0; ui < stepsU; ui++) {
                        for (let vi = 0; vi < stepsV; vi++) {
                            const v00 = vertexGrid[ui][vi];
                            const v10 = vertexGrid[ui + 1][vi];
                            const v01 = vertexGrid[ui][vi + 1];
                            const v11 = vertexGrid[ui + 1][vi + 1];
                            
                            // First triangle (v00, v10, v11)
                            mesh.faces.push(createFace(v00, v10, v11, v00, v10, v11));
                            // Second triangle (v00, v11, v01)
                            mesh.faces.push(createFace(v00, v11, v01, v00, v11, v01));
                        }
                    }

                    // Calculate normals for each vertex
                    const vertexNormals: Vector3[] = new Array(mesh.vertices.length);
                    for (let i = 0; i < vertexNormals.length; i++) {
                        vertexNormals[i] = new Vector3(0, 0, 0);
                    }

                    // Accumulate face normals to vertices
                    for (const face of mesh.faces) {
                        const i0 = face.vertexIndices[0];
                        const i1 = face.vertexIndices[1];
                        const i2 = face.vertexIndices[2];
                        
                        const v0 = mesh.vertices[i0];
                        const v1 = mesh.vertices[i1];
                        const v2 = mesh.vertices[i2];
                        
                        const edge1 = new Vector3(v1.x - v0.x, v1.y - v0.y, v1.z - v0.z);
                        const edge2 = new Vector3(v2.x - v0.x, v2.y - v0.y, v2.z - v0.z);
                        const normal = Vector3.cross(edge1, edge2);
                        
                        vertexNormals[i0] = Vector3.add(vertexNormals[i0], normal);
                        vertexNormals[i1] = Vector3.add(vertexNormals[i1], normal);
                        vertexNormals[i2] = Vector3.add(vertexNormals[i2], normal);
                    }

                    // Normalize and store normals, then update face normalIndices
                    for (let i = 0; i < vertexNormals.length; i++) {
                        const n = Vector3.normalize(vertexNormals[i]);
                        mesh.normals.push(n);
                    }

                    // Update face normalIndices to match vertexIndices
                    for (const face of mesh.faces) {
                        face.normalIndices = [...face.vertexIndices];
                    }

                    model.meshes.push(mesh);
                }
            }
        }

        if (Object.keys(animationClips).length > 0) {
            model.animationClips = animationClips;
        }

        return model;
    }

    #parseMaterial(node: FBXNode): Material | null {
        // 此处也使用 cleanName 的逻辑（复制实现或抽取为共享函数）。
        // 由于这是私有方法，当前直接在此处内联实现。

        let rawName: string;
        const p0 = node.properties[0];
        if (typeof p0 === "number" || typeof p0 === "bigint") {
            rawName = node.properties[1] as string;
        } else {
            rawName = String(p0);
        }

        let name = rawName;
        // Check if rawName is string (it should be due to casting/String())
        // but explicit check or try-catch is safer if types lie
        if (typeof rawName === 'string' && rawName.includes("::")) {
            const parts = rawName.split("::");
            if (parts[0] === "Material") name = parts[1];
            else if (parts[1] === "Material") name = parts[0];
            else name = parts[parts.length - 1];
        }

        const material: Material = { name };

        const propertiesNode = node.children.find(n => n.name === "Properties70" || n.name === "Properties60");
        if (propertiesNode) {
            for (const prop of propertiesNode.children) {
                const isP = prop.name === "P";
                const isProperty = prop.name === "Property";

                if ((isP || isProperty) && prop.properties.length >= 4) {
                    const propName = prop.properties[0] as string;
                    const valIdx = isP ? 4 : 3;

                    // Vector3 属性需要至少 valIdx+3 个元素，标量属性需要至少 valIdx+1 个
                    const isVectorProp = propName === "DiffuseColor" || propName === "3dsMax|Parameters|base_color" ||
                        propName === "AmbientColor" || propName === "SpecularColor" || propName === "EmissiveColor";
                    const requiredLen = isVectorProp ? valIdx + 3 : valIdx + 1;

                    if (prop.properties.length >= requiredLen) {
                        if (propName === "DiffuseColor" || propName === "3dsMax|Parameters|base_color") {
                            material.diffuse = new Vector3(
                                prop.properties[valIdx] as number,
                                prop.properties[valIdx + 1] as number,
                                prop.properties[valIdx + 2] as number
                            );
                        } else if (propName === "AmbientColor") {
                            material.ambient = new Vector3(
                                prop.properties[valIdx] as number,
                                prop.properties[valIdx + 1] as number,
                                prop.properties[valIdx + 2] as number
                            );
                        } else if (propName === "SpecularColor") {
                            material.specular = new Vector3(
                                prop.properties[valIdx] as number,
                                prop.properties[valIdx + 1] as number,
                                prop.properties[valIdx + 2] as number
                            );
                        } else if (propName === "EmissiveColor") {
                            material.emissive = new Vector3(
                                prop.properties[valIdx] as number,
                                prop.properties[valIdx + 1] as number,
                                prop.properties[valIdx + 2] as number
                            );
                        } else if (propName === "ShininessExponent" || propName === "Shininess") {
                            material.specularExponent = prop.properties[valIdx] as number;
                        } else if (propName === "TransparencyFactor") {
                            material.opacity = 1.0 - (prop.properties[valIdx] as number);
                        } else if (propName === "Opacity") {
                            material.opacity = prop.properties[valIdx] as number;
                        } else if (propName === "RoughnessFactor" || propName === "Roughness") {
                            material.roughness = prop.properties[valIdx] as number;
                        } else if (propName === "MetallicFactor" || propName === "Metallic" || propName === "Metalness") {
                            material.metallic = prop.properties[valIdx] as number;
                        } else if (propName === "SheenFactor" || propName === "Sheen") {
                            material.sheen = prop.properties[valIdx] as number;
                        } else if (propName === "ClearcoatFactor" || propName === "Clearcoat") {
                            material.clearcoat = prop.properties[valIdx] as number;
                        } else if (propName === "ClearcoatRoughnessFactor" || propName === "ClearcoatRoughness") {
                            material.clearcoatRoughness = prop.properties[valIdx] as number;
                        }
                    }
                }
            }
        }

        return material;
    }

    #parseMesh(modelNode: FBXNode, geometryNode: FBXNode | undefined | null, globalMatrix: Matrix, materialNames: string[], name: string): Mesh | null {
        const mesh: any = {
            type: GeometryType.Mesh,
            name: name,
            vertices: [],
            normals: [],
            colors: [],
            textureCoordinates: [],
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
        let geometricTranslation = { x: 0, y: 0, z: 0 };
        let geometricRotation = { x: 0, y: 0, z: 0 };
        let geometricScaling = { x: 1, y: 1, z: 1 };

        const propertiesNode = modelNode.children.find(n => n.name === "Properties70" || n.name === "Properties60");
        if (propertiesNode) {
            for (const prop of propertiesNode.children) {
                const isP = prop.name === "P";
                const isProperty = prop.name === "Property";

                if ((isP || isProperty) && prop.properties.length >= 4) {
                    const propName = prop.properties[0] as string;
                    const valIdx = isP ? 4 : 3;

                    if (prop.properties.length >= valIdx + 3) {
                        const val1 = prop.properties[valIdx] as number;
                        const val2 = prop.properties[valIdx + 1] as number;
                        const val3 = prop.properties[valIdx + 2] as number;

                        if (propName === "GeometricTranslation") {
                            geometricTranslation = { x: val1, y: val2, z: val3 };
                        } else if (propName === "GeometricRotation") {
                            geometricRotation = { x: val1, y: val2, z: val3 };
                        } else if (propName === "GeometricScaling") {
                            geometricScaling = { x: val1, y: val2, z: val3 };
                        }
                    }
                }
            }
        }

        // 组合几何变换矩阵
        const modelTransform = this.#getNodeTransformProperties(modelNode);
        let gm = fbxRotation(geometricRotation, modelTransform.rotationOrder);

        const gsm = Matrix.createScale(geometricScaling.x, geometricScaling.y, geometricScaling.z);
        gm = Matrix.multiply(gsm, gm);

        const gtm = Matrix.createTranslation(new Vector3(geometricTranslation.x, geometricTranslation.y, geometricTranslation.z));
        gm = Matrix.multiply(gm, gtm);

        // 与全局矩阵合并
        // 顶点世界坐标 = Global * Geometric * 本地顶点坐标
        const finalMatrix = Matrix.multiply(gm, globalMatrix);
        const inverseTransposeFinalMatrix = Matrix.transpose(Matrix.invert(finalMatrix));

        // 只读取一次矩阵分量，供逐顶点/法线/切线循环展开运算，避免每顶点经过
        // overload 分发与私有字段访问（这两者是大模型解析的主要固定开销）。
        const f11 = finalMatrix.m11, f12 = finalMatrix.m12, f13 = finalMatrix.m13;
        const f21 = finalMatrix.m21, f22 = finalMatrix.m22, f23 = finalMatrix.m23;
        const f31 = finalMatrix.m31, f32 = finalMatrix.m32, f33 = finalMatrix.m33;
        const f41 = finalMatrix.m41, f42 = finalMatrix.m42, f43 = finalMatrix.m43;
        const it11 = inverseTransposeFinalMatrix.m11, it12 = inverseTransposeFinalMatrix.m12, it13 = inverseTransposeFinalMatrix.m13;
        const it21 = inverseTransposeFinalMatrix.m21, it22 = inverseTransposeFinalMatrix.m22, it23 = inverseTransposeFinalMatrix.m23;
        const it31 = inverseTransposeFinalMatrix.m31, it32 = inverseTransposeFinalMatrix.m32, it33 = inverseTransposeFinalMatrix.m33;

        const dataNode = geometryNode || modelNode;

        const verticesNode = dataNode.children.find(n => n.name === "Vertices");
        const indicesNode = dataNode.children.find(n => n.name === "PolygonVertexIndex");
        const layerNormal = dataNode.children.find(n => n.name === "LayerElementNormal");
        let layerUV = dataNode.children.find(n => n.name === "LayerElementUV");
        if (!layerUV) {
            layerUV = dataNode.children.find(n => n.name === "LayerElementNormalMapUV");
        }

        const layerMaterial = dataNode.children.find(n => n.name === "LayerElementMaterial");
        const layerColor = dataNode.children.find(n => n.name === "LayerElementColor");
        const layerTangent = dataNode.children.find(n => n.name === "LayerElementTangent");
        const layerTexture = dataNode.children.find(n => n.name === "LayerElementTexture");
        const layerSpecularTexture = dataNode.children.find(n => n.name === "LayerElementSpecularTextures");
        const layerBumpTexture = dataNode.children.find(n => n.name === "LayerElementBumpTextures" || n.name === "LayerElementNormalMapTextures");

        // 辅助函数：解析纹理层数据
        const parseTextureLayer = (layer: FBXNode | undefined): { ids: ArrayLike<number>, mapping: string, reference: string } => {
            let ids: ArrayLike<number> = [];
            let mapping = "ByPolygon";
            let reference = "IndexToDirect";
            if (layer) {
                const idNode = layer.children.find(n => n.name === "TextureId" || n.name === "TextureIds" || n.name === "TextureIndices");
                const mappingNode = layer.children.find(n => n.name === "MappingInformationType");
                const referenceNode = layer.children.find(n => n.name === "ReferenceInformationType");
                if (idNode) {
                    const lastProp = idNode.properties[idNode.properties.length - 1];
                    if (idNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                        ids = lastProp as ArrayLike<number>;
                    } else {
                        ids = idNode.properties as unknown as ArrayLike<number>;
                    }
                }
                if (mappingNode) mapping = mappingNode.properties[0] as string;
                if (referenceNode) reference = referenceNode.properties[0] as string;
            }
            return { ids, mapping, reference };
        };

        // 解析各种纹理层
        const diffuseTextureLayer = parseTextureLayer(layerTexture);
        const specularTextureLayer = parseTextureLayer(layerSpecularTexture);
        const bumpTextureLayer = parseTextureLayer(layerBumpTexture);

        // 如果存在，解析 LayerElementTexture 数据（如 TextureId 等）
        let rawTextureIds: ArrayLike<number> = diffuseTextureLayer.ids;
        let textureMapping = diffuseTextureLayer.mapping;
        let textureReference = diffuseTextureLayer.reference;

        if (!verticesNode || !indicesNode) return null;

        // 获取顶点数据
        let rawVertices: ArrayLike<number> = [];
        const lastVProp = verticesNode.properties[verticesNode.properties.length - 1];
        if (verticesNode.properties.length > 0 && (Array.isArray(lastVProp) || ArrayBuffer.isView(lastVProp))) {
            rawVertices = lastVProp as ArrayLike<number>;
        } else {
            // 如果属性本身就是数字列表（扁平结构）
            rawVertices = verticesNode.properties as unknown as ArrayLike<number>;
        }

        let rawIndices: ArrayLike<number> = [];
        const lastIProp = indicesNode.properties[indicesNode.properties.length - 1];
        if (indicesNode.properties.length > 0 && (Array.isArray(lastIProp) || ArrayBuffer.isView(lastIProp))) {
            rawIndices = lastIProp as ArrayLike<number>;
        } else {
            rawIndices = indicesNode.properties as unknown as ArrayLike<number>;
        }

        if ((!Array.isArray(rawVertices) && !ArrayBuffer.isView(rawVertices)) || (!Array.isArray(rawIndices) && !ArrayBuffer.isView(rawIndices))) return null;

        // 构建顶点：直接写入 Float32Array（每顶点 4 个 float：xyzw），
        // 避免为 122 万级顶点创建 Vector4 对象造成数 GB 堆内存
        const positionArray = new Float32Array(rawVertices.length / 3 * 4);
        for (let i = 0, vi = 0; i < rawVertices.length; i += 3, vi += 4) {
            const x = rawVertices[i];
            const y = rawVertices[i + 1];
            const z = rawVertices[i + 2];

            // 应用包含几何变换的全局变换（行向量约定：v * M）
            positionArray[vi] = x * f11 + y * f21 + z * f31 + f41;
            positionArray[vi + 1] = x * f12 + y * f22 + z * f32 + f42;
            positionArray[vi + 2] = x * f13 + y * f23 + z * f33 + f43;
            positionArray[vi + 3] = 1.0;
        }
        mesh.vertices = positionArray;

        // 处理法线
        let rawNormals: ArrayLike<number> = [];
        let normalMapping = "ByPolygonVertex";
        let normalReference = "Direct";
        let normalIndices: ArrayLike<number> = [];

        if (layerNormal) {
            const normalsNode = layerNormal.children.find(n => n.name === "Normals");
            const mappingNode = layerNormal.children.find(n => n.name === "MappingInformationType");
            const referenceNode = layerNormal.children.find(n => n.name === "ReferenceInformationType");
            const normalIndexNode = layerNormal.children.find(n => n.name === "NormalIndex" || n.name === "NormalsIndex");

            if (normalsNode) {
                const lastProp = normalsNode.properties[normalsNode.properties.length - 1];
                if (normalsNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                    rawNormals = lastProp as ArrayLike<number>;
                } else {
                    rawNormals = normalsNode.properties as unknown as ArrayLike<number>;
                }
            }
            if (mappingNode) normalMapping = mappingNode.properties[0] as string;
            if (referenceNode) normalReference = referenceNode.properties[0] as string;
            if (normalIndexNode) {
                const lastIdxProp = normalIndexNode.properties[normalIndexNode.properties.length - 1];
                if (normalIndexNode.properties.length > 0 && (Array.isArray(lastIdxProp) || ArrayBuffer.isView(lastIdxProp))) {
                    normalIndices = lastIdxProp as ArrayLike<number>;
                } else {
                    normalIndices = normalIndexNode.properties as unknown as ArrayLike<number>;
                }
            }
        }

        // 处理 UV
        let rawUVs: ArrayLike<number> = [];
        let uvMapping = "ByPolygonVertex";
        let uvReference = "IndexToDirect";
        let uvIndices: ArrayLike<number> = [];

        if (layerUV) {
            const uvsNode = layerUV.children.find(n => n.name === "UV");
            const mappingNode = layerUV.children.find(n => n.name === "MappingInformationType");
            const referenceNode = layerUV.children.find(n => n.name === "ReferenceInformationType");
            const uvIndexNode = layerUV.children.find(n => n.name === "UVIndex");

            if (uvsNode) {
                const lastProp = uvsNode.properties[uvsNode.properties.length - 1];
                if (uvsNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                    rawUVs = lastProp as ArrayLike<number>;
                } else {
                    rawUVs = uvsNode.properties as unknown as ArrayLike<number>;
                }
            }
            if (mappingNode) uvMapping = mappingNode.properties[0] as string;
            if (referenceNode) uvReference = referenceNode.properties[0] as string;
            if (uvIndexNode) {
                const lastIdxProp = uvIndexNode.properties[uvIndexNode.properties.length - 1];
                if (uvIndexNode.properties.length > 0 && (Array.isArray(lastIdxProp) || ArrayBuffer.isView(lastIdxProp))) {
                    uvIndices = lastIdxProp as ArrayLike<number>;
                } else {
                    uvIndices = uvIndexNode.properties as unknown as ArrayLike<number>;
                }
            }
        }

        // 处理材质映射
        let materialIndices: ArrayLike<number> = [];
        let materialMapping = "AllSame";

        if (layerMaterial) {
            const materialsNode = layerMaterial.children.find(n => n.name === "Materials");
            const mappingNode = layerMaterial.children.find(n => n.name === "MappingInformationType");

            if (materialsNode) {
                // 优先从子节点 'a' 获取数组数据（ASCII FBX 格式）
                const aNode = materialsNode.children.find(n => n.name === "a");
                if (aNode && aNode.properties.length > 0) {
                    const aProp = aNode.properties[aNode.properties.length - 1];
                    if (Array.isArray(aProp) || ArrayBuffer.isView(aProp)) {
                        materialIndices = aProp as ArrayLike<number>;
                    } else {
                        materialIndices = aNode.properties as unknown as ArrayLike<number>;
                    }
                } else {
                    // 回退：从 materialsNode.properties 获取（二进制 FBX 格式）
                    const lastProp = materialsNode.properties[materialsNode.properties.length - 1];
                    if (materialsNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                        materialIndices = lastProp as ArrayLike<number>;
                    } else {
                        materialIndices = materialsNode.properties as unknown as ArrayLike<number>;
                    }
                }
            }
            if (mappingNode) materialMapping = mappingNode.properties[0] as string;
        }

        // 处理颜色
        let rawColors: ArrayLike<number> = [];
        let colorMapping = "ByPolygonVertex";
        let colorReference = "IndexToDirect";
        let colorIndices: ArrayLike<number> = [];

        if (layerColor) {
            const colorsNode = layerColor.children.find(n => n.name === "Colors");
            const mappingNode = layerColor.children.find(n => n.name === "MappingInformationType");
            const referenceNode = layerColor.children.find(n => n.name === "ReferenceInformationType");
            const colorIndexNode = layerColor.children.find(n => n.name === "ColorIndex" || n.name === "ColorsIndex");

            if (colorsNode) {
                const lastProp = colorsNode.properties[colorsNode.properties.length - 1];
                if (colorsNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                    rawColors = lastProp as ArrayLike<number>;
                } else {
                    rawColors = colorsNode.properties as unknown as ArrayLike<number>;
                }
            }
            if (mappingNode) colorMapping = mappingNode.properties[0] as string;
            if (referenceNode) colorReference = referenceNode.properties[0] as string;
            if (colorIndexNode) {
                const lastIdxProp = colorIndexNode.properties[colorIndexNode.properties.length - 1];
                if (colorIndexNode.properties.length > 0 && (Array.isArray(lastIdxProp) || ArrayBuffer.isView(lastIdxProp))) {
                    colorIndices = lastIdxProp as ArrayLike<number>;
                } else {
                    colorIndices = colorIndexNode.properties as unknown as ArrayLike<number>;
                }
            }
        }

        // 处理切线
        let rawTangents: ArrayLike<number> = [];
        let tangentMapping = "ByPolygonVertex";
        let tangentReference = "Direct";
        let tangentIndices: ArrayLike<number> = [];

        if (layerTangent) {
            const tangentsNode = layerTangent.children.find(n => n.name === "Tangents");
            const mappingNode = layerTangent.children.find(n => n.name === "MappingInformationType");
            const referenceNode = layerTangent.children.find(n => n.name === "ReferenceInformationType");
            const tangentIndexNode = layerTangent.children.find(n => n.name === "TangentIndex" || n.name === "TangentsIndex");

            if (tangentsNode) {
                const lastProp = tangentsNode.properties[tangentsNode.properties.length - 1];
                if (tangentsNode.properties.length > 0 && (Array.isArray(lastProp) || ArrayBuffer.isView(lastProp))) {
                    rawTangents = lastProp as ArrayLike<number>;
                } else {
                    rawTangents = tangentsNode.properties as unknown as ArrayLike<number>;
                }
            }
            if (mappingNode) tangentMapping = mappingNode.properties[0] as string;
            if (referenceNode) tangentReference = referenceNode.properties[0] as string;
            if (tangentIndexNode) {
                const lastIdxProp = tangentIndexNode.properties[tangentIndexNode.properties.length - 1];
                if (tangentIndexNode.properties.length > 0 && (Array.isArray(lastIdxProp) || ArrayBuffer.isView(lastIdxProp))) {
                    tangentIndices = lastIdxProp as ArrayLike<number>;
                } else {
                    tangentIndices = tangentIndexNode.properties as unknown as ArrayLike<number>;
                }
            }
        }

        // 辅助：确定数组步幅（stride）
        const getStride = (arrayLen: number, count: number, defaultStride: number, isIndexToDirect: boolean): number => {
            if (isIndexToDirect) {
                // 如果为 IndexToDirect，则数组是一个调色板，count 不直接表示数据长度（表示唯一值数量）
                // 通过可整除性猜测步幅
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

        // 计算用于确定步幅的计数信息
        const vertexCount = rawVertices.length / 3;
        const polygonVertexCount = rawIndices.length;

        // 计算颜色数据的步幅
        let colorStride = 4;
        if (rawColors.length > 0) {
            const count = (colorMapping === "ByVertice" || colorMapping === "ByVertex") ? vertexCount : polygonVertexCount;
            colorStride = getStride(rawColors.length, count, 4, colorReference === "IndexToDirect");
        }

        // 计算切线数据的步幅
        let tangentStride = 3;
        if (rawTangents.length > 0) {
            const count = (tangentMapping === "ByVertice" || tangentMapping === "ByVertex") ? vertexCount : polygonVertexCount;
            tangentStride = getStride(rawTangents.length, count, 3, tangentReference === "IndexToDirect");
        }

        // 预扫描面索引统计总角点数，用于预分配法线/UV/颜色/切线数组（每角点一条）
        const totalCorners = rawIndices.length;
        const normalArray = rawNormals.length > 0 ? new Float32Array(totalCorners * 3) : null;
        const uvArray = rawUVs.length > 0 ? new Float32Array(totalCorners * 2) : null;
        const colorArray = rawColors.length > 0 ? new Float32Array(totalCorners * 3) : null;
        const tangentArray = rawTangents.length > 0 ? new Float32Array(totalCorners * 4) : null;
        let cornerIndex = 0;

        // 构建面
        let currentFaceIndices: number[] = [];
        let polygonIndex = 0;

        for (let i = 0; i < rawIndices.length; i++) {
            let index = rawIndices[i];
            let isLast = false;

            if (index < 0) {
                index = index ^ -1;
                isLast = true;
            }

            currentFaceIndices.push(index);

            if (isLast) {
                // 确定当前面的材质
                let matIndex = 0;
                if (materialMapping === "ByPolygon" && materialIndices.length > polygonIndex) {
                    matIndex = materialIndices[polygonIndex];
                } else if (materialMapping === "AllSame" && materialIndices.length > 0) {
                    matIndex = materialIndices[0];
                }

                const faceMaterial = materialNames[matIndex];

                const face: any = {
                    vertexIndices: [...currentFaceIndices],
                    textureIndices: [],
                    normalIndices: [],
                    colorIndices: [],
                    tangentIndices: [],
                    material: faceMaterial
                };

                // 将 FBX 层的纹理索引（如可用）附加到 face 上，供后续解析使用
                // Mapping 为 "ByPolygon" 时，数组按多边形给出索引（对应 polygonIndex）
                const getTextureIndex = (layer: { ids: ArrayLike<number>, mapping: string }, polyIdx: number): number | undefined => {
                    if (!layer.ids || layer.ids.length === 0) return undefined;
                    if (layer.mapping === "ByPolygon") {
                        return layer.ids.length > polyIdx ? layer.ids[polyIdx] : undefined;
                    } else if (layer.mapping === "AllSame") {
                        return layer.ids[0];
                    } else if (layer.mapping === "ByPolygonVertex") {
                        return layer.ids.length > polyIdx ? layer.ids[polyIdx] : undefined;
                    }
                    return undefined;
                };

                const diffuseTexIdx = getTextureIndex(diffuseTextureLayer, polygonIndex);
                const specularTexIdx = getTextureIndex(specularTextureLayer, polygonIndex);
                const bumpTexIdx = getTextureIndex(bumpTextureLayer, polygonIndex);

                if (typeof diffuseTexIdx === "number") {
                    (face as any).fbxTextureId = diffuseTexIdx;
                }
                if (typeof specularTexIdx === "number") {
                    (face as any).fbxSpecularTextureId = specularTexIdx;
                }
                if (typeof bumpTexIdx === "number") {
                    (face as any).fbxBumpTextureId = bumpTexIdx;
                }

                // 处理法线
                if (rawNormals.length > 0) {
                    for (let j = 0; j < currentFaceIndices.length; j++) {
                        const vertexIndex = currentFaceIndices[j];
                        let normalIndex = 0;

                        // 计算法线索引
                        if (normalMapping === "ByPolygonVertex") {
                            normalIndex = i - (currentFaceIndices.length - 1) + j;
                        } else if (normalMapping === "ByVertice" || normalMapping === "ByVertex") {
                            normalIndex = vertexIndex;
                        } else if (normalMapping === "ByPolygon") {
                            normalIndex = polygonIndex;
                        } else if (normalMapping === "AllSame") {
                            normalIndex = 0;
                        }

                        if (normalReference === "IndexToDirect" && normalMapping !== "AllSame") {
                            if (normalIndices.length > normalIndex) {
                                normalIndex = normalIndices[normalIndex];
                            }
                        }

                        // 检查该法线是否已存在于 mesh.normals 中
                        // 为了简单起见，我们直接添加所有法线，或者尝试去重
                        // OBJLoader 通常会重用共享法线。
                        // 此处简单地将法线加入 mesh.normals 并记录其索引

                        const nx = rawNormals[normalIndex * 3];
                        const ny = rawNormals[normalIndex * 3 + 1];
                        const nz = rawNormals[normalIndex * 3 + 2];

                        // 逆转置矩阵只使用 3x3 部分；展开运算并归一化，避免逐法线临时 Vector3
                        const transformedNormal = normalizeVector3(
                            nx * it11 + ny * it21 + nz * it31,
                            nx * it12 + ny * it22 + nz * it32,
                            nx * it13 + ny * it23 + nz * it33
                        );

                        const corner = cornerIndex + j;
                        normalArray![corner * 3] = transformedNormal.x;
                        normalArray![corner * 3 + 1] = transformedNormal.y;
                        normalArray![corner * 3 + 2] = transformedNormal.z;
                        face.normalIndices.push(corner);
                    }
                }

                // 处理 UV（纹理坐标）
                if (rawUVs.length > 0) {
                    for (let j = 0; j < currentFaceIndices.length; j++) {
                        const vertexIndex = currentFaceIndices[j];
                        let uvIndex = 0;

                        // 计算 UV 索引
                        if (uvMapping === "ByPolygonVertex") {
                            uvIndex = i - (currentFaceIndices.length - 1) + j;
                        } else if (uvMapping === "ByVertice" || uvMapping === "ByVertex") {
                            uvIndex = vertexIndex;
                        } else if (uvMapping === "ByPolygon") {
                            uvIndex = polygonIndex;
                        } else if (uvMapping === "AllSame") {
                            uvIndex = 0;
                        }

                        if (uvReference === "IndexToDirect" && uvMapping !== "AllSame") {
                            if (uvIndices.length > uvIndex) {
                                uvIndex = uvIndices[uvIndex];
                            }
                        }

                        const u = rawUVs[uvIndex * 2];
                        const v = rawUVs[uvIndex * 2 + 1];

                        const corner = cornerIndex + j;
                        uvArray![corner * 2] = u;
                        uvArray![corner * 2 + 1] = v;
                        face.textureIndices.push(corner);
                    }
                }

                // 处理颜色
                if (rawColors.length > 0) {
                    for (let j = 0; j < currentFaceIndices.length; j++) {
                        const vertexIndex = currentFaceIndices[j];
                        let colorIndex = 0;

                        // 计算颜色索引
                        if (colorMapping === "ByPolygonVertex") {
                            colorIndex = i - (currentFaceIndices.length - 1) + j;
                        } else if (colorMapping === "ByVertice" || colorMapping === "ByVertex") {
                            colorIndex = vertexIndex;
                        } else if (colorMapping === "ByPolygon") {
                            colorIndex = polygonIndex;
                        } else if (colorMapping === "AllSame") {
                            colorIndex = 0;
                        }

                        if (colorReference === "IndexToDirect" && colorMapping !== "AllSame") {
                            if (colorIndices.length > colorIndex) {
                                colorIndex = colorIndices[colorIndex];
                            }
                        }

                        const r = rawColors[colorIndex * colorStride];
                        const g = rawColors[colorIndex * colorStride + 1];
                        const b = rawColors[colorIndex * colorStride + 2];
                        // 例如：alpha = (colorStride === 4) ? rawColors[colorIndex * colorStride + 3] : 1.0;

                        const corner = cornerIndex + j;
                        colorArray![corner * 3] = r;
                        colorArray![corner * 3 + 1] = g;
                        colorArray![corner * 3 + 2] = b;
                        face.colorIndices!.push(corner);
                    }
                }

                // 处理切线
                if (rawTangents.length > 0) {
                    for (let j = 0; j < currentFaceIndices.length; j++) {
                        const vertexIndex = currentFaceIndices[j];
                        let tangentIndex = 0;

                        // 计算切线索引
                        if (tangentMapping === "ByPolygonVertex") {
                            tangentIndex = i - (currentFaceIndices.length - 1) + j;
                        } else if (tangentMapping === "ByVertice" || tangentMapping === "ByVertex") {
                            tangentIndex = vertexIndex;
                        } else if (tangentMapping === "ByPolygon") {
                            tangentIndex = polygonIndex;
                        } else if (tangentMapping === "AllSame") {
                            tangentIndex = 0;
                        }

                        if (tangentReference === "IndexToDirect" && tangentMapping !== "AllSame") {
                            if (tangentIndices.length > tangentIndex) {
                                tangentIndex = tangentIndices[tangentIndex];
                            }
                        }

                        const tx = rawTangents[tangentIndex * tangentStride];
                        const ty = rawTangents[tangentIndex * tangentStride + 1];
                        const tz = rawTangents[tangentIndex * tangentStride + 2];
                        const tw = (tangentStride === 4) ? rawTangents[tangentIndex * tangentStride + 3] : 1.0;

                        // 与旧实现相同使用 finalMatrix 的 3x3 部分；展开运算并归一化
                        const transformedTangent = normalizeVector3(
                            tx * f11 + ty * f21 + tz * f31,
                            tx * f12 + ty * f22 + tz * f32,
                            tx * f13 + ty * f23 + tz * f33
                        );

                        const corner = cornerIndex + j;
                        tangentArray![corner * 4] = transformedTangent.x;
                        tangentArray![corner * 4 + 1] = transformedTangent.y;
                        tangentArray![corner * 4 + 2] = transformedTangent.z;
                        tangentArray![corner * 4 + 3] = tw;
                        face.tangentIndices.push(corner);
                    }
                }

                cornerIndex += currentFaceIndices.length;
                mesh.faces.push(face);
                currentFaceIndices = [];
                polygonIndex++;
            }
        }

        // 将预分配的法线/UV/颜色/切线数组挂到网格上（未启用对应图层时为 undefined）
        mesh.normals = normalArray ?? undefined;
        mesh.textureCoordinates = uvArray ?? undefined;
        mesh.colors = colorArray ?? undefined;
        mesh.tangents = tangentArray ?? undefined;

        // 后处理：三角化面片
        const newFaces: Face[] = [];
        for (const face of mesh.faces) {
            if (face.vertexIndices.length <= 3) {
                newFaces.push(face);
            } else {
                // 将复杂多边形三角化
                const triangles = this.#triangulatePolygon(face, mesh.vertices);
                newFaces.push(...triangles);
            }
        }
        mesh.faces = newFaces;

        return mesh;
    }

    #triangulatePolygon(face: Face, vertices: Float32Array): Face[] {
        const indices = face.vertexIndices as number[];
        const numVerts = indices.length;
        const resultFaces: Face[] = [];

        // 辅助：基于 3 个索引创建新的三角面（相对于多边形的本地索引）
        const createTriangleFace = (i0: number, i1: number, i2: number) => {
            const newFace: Face = {
                vertexIndices: [face.vertexIndices[i0], face.vertexIndices[i1], face.vertexIndices[i2]],
                textureIndices: [],
                normalIndices: [],
                colorIndices: [],
                tangentIndices: [],
                material: face.material
            };

            if (face.textureIndices.length > 0) {
                newFace.textureIndices = [face.textureIndices[i0], face.textureIndices[i1], face.textureIndices[i2]];
            }
            if (face.normalIndices.length > 0) {
                newFace.normalIndices = [face.normalIndices[i0], face.normalIndices[i1], face.normalIndices[i2]];
            }
            if (face.colorIndices && face.colorIndices.length > 0) {
                newFace.colorIndices = [face.colorIndices[i0], face.colorIndices[i1], face.colorIndices[i2]];
            }
            if (face.tangentIndices && face.tangentIndices.length > 0) {
                newFace.tangentIndices = [face.tangentIndices[i0], face.tangentIndices[i1], face.tangentIndices[i2]];
            }
            return newFace;
        };

        // 简单四边形分割为两三角形
        if (numVerts === 4) {
            resultFaces.push(createTriangleFace(0, 1, 2));
            resultFaces.push(createTriangleFace(0, 2, 3));
            return resultFaces;
        }

        // 使用耳切法处理凹多边形
        // 1. 投影到二维平面
        // 顶点为 Float32Array（每顶点 4 个 float：xyzw），取 xyz 用于耳切法投影/绕向判断
        const polyVerts = indices.map(idx => ({
            x: vertices[idx * 4],
            y: vertices[idx * 4 + 1],
            z: vertices[idx * 4 + 2]
        }));

        // 计算法线向量（用于选择投影平面）
        let nx = 0, ny = 0, nz = 0;
        for (let i = 0; i < numVerts; i++) {
            const v1 = polyVerts[i];
            const v2 = polyVerts[(i + 1) % numVerts];
            nx += (v1.y - v2.y) * (v1.z + v2.z);
            ny += (v1.z - v2.z) * (v1.x + v2.x);
            nz += (v1.x - v2.x) * (v1.y + v2.y);
        }

        const absNx = Math.abs(nx);
        const absNy = Math.abs(ny);
        const absNz = Math.abs(nz);

        // 选择投影平面
        let axis = 0; // 0=x, 1=y, 2=z（要丢弃的轴）
        if (absNx >= absNy && absNx >= absNz) axis = 0; // 丢弃 X，使用 YZ 平面
        else if (absNy >= absNx && absNy >= absNz) axis = 1; // 丢弃 Y，使用 XZ 平面
        else axis = 2; // 丢弃 Z，使用 XY 平面

        const verts2D: { x: number, y: number, i: number }[] = [];
        for (let i = 0; i < numVerts; i++) {
            const v = polyVerts[i];
            if (axis === 0) verts2D.push({ x: v.y, y: v.z, i: i }); // x=y, y=z（YZ 平面）
            else if (axis === 1) verts2D.push({ x: v.z, y: v.x, i: i }); // x=z, y=x（ZX 平面，循环）
            else verts2D.push({ x: v.x, y: v.y, i: i }); // x=x, y=y（XY 平面）
        }

        // 2. 耳切循环
        // 索引的链表表示
        let activeIndices = verts2D.map(v => v.i);

        // 检查顶点绕向（顺时针/逆时针）
        let area = 0;
        for (let k = 0; k < activeIndices.length; k++) {
            const p1 = verts2D[activeIndices[k]];
            const p2 = verts2D[activeIndices[(k + 1) % activeIndices.length]];
            area += (p2.x - p1.x) * (p2.y + p1.y);
        }

        // 使用鞋带公式：逆时针（CCW）为负，顺时针（CW）为正
        // 算法需要 CCW，使得 cp > 0 时为凸角
        const isCW = area > 0;
        if (isCW) {
            activeIndices.reverse();
        }

        let stop = numVerts * 2; // 安全计数器，防止无限循环
        while (activeIndices.length > 3 && stop > 0) {
            stop--;
            let earFound = false;
            const len = activeIndices.length;

            for (let i = 0; i < len; i++) {
                const iPrev = (i - 1 + len) % len;
                const iNext = (i + 1) % len;

                const idxPrev = activeIndices[iPrev];
                const idxCurr = activeIndices[i];
                const idxNext = activeIndices[iNext];

                const vPrev = verts2D[idxPrev];
                const vCurr = verts2D[idxCurr];
                const vNext = verts2D[idxNext];

                // 检查凸性
                // 2D 叉积公式： (b.x - a.x)*(c.y - a.y) - (b.y - a.y)*(c.x - a.x)
                const cp = (vCurr.x - vPrev.x) * (vNext.y - vPrev.y) - (vCurr.y - vPrev.y) * (vNext.x - vPrev.x);

                // 对于 CCW，凸角时 CP > 0
                // 使用小的 epsilon 来处理共线顶点或浮点误差
                const epsilon = 1e-10;
                if (cp <= epsilon) continue; // 反射角或直角，不是耳朵

                // 检查是否有其他顶点在该三角形内部
                let containsPoint = false;
                for (let k = 0; k < len; k++) {
                    if (k === i || k === iPrev || k === iNext) continue;
                    const p = verts2D[activeIndices[k]];

                    // 检查点 p 是否与三角形的任一顶点重合
                    // 若重合则忽略（可能为桥接顶点或自相交点）
                    const dx0 = p.x - vPrev.x, dy0 = p.y - vPrev.y;
                    const dx1 = p.x - vCurr.x, dy1 = p.y - vCurr.y;
                    const dx2 = p.x - vNext.x, dy2 = p.y - vNext.y;
                    if ((dx0 * dx0 + dy0 * dy0 < 1e-10) ||
                        (dx1 * dx1 + dy1 * dy1 < 1e-10) ||
                        (dx2 * dx2 + dy2 * dy2 < 1e-10)) {
                        continue;
                    }

                    if (this.#isPointInTriangle(p, vPrev, vCurr, vNext)) {
                        containsPoint = true;
                        break;
                    }
                }

                if (containsPoint) continue; // 包含点，非耳朵

                // 找到耳朵后：
                if (isCW) {
                    resultFaces.push(createTriangleFace(idxPrev, idxNext, idxCurr));
                } else {
                    resultFaces.push(createTriangleFace(idxPrev, idxCurr, idxNext));
                }
                activeIndices.splice(i, 1);
                earFound = true;
                break;
            }

            if (!earFound) {
                // 若未找到耳朵，尝试找到“较不坏”的耳朵以避免无限循环
                // 这种情况可能由自相交多边形或极端浮点问题引起
                // 这里尝试选择第一个近似凸顶点，忽略点内三角形检查
                // 或简单地选取第一个顶点

                // 先尝试找到任何凸顶点，忽略点包含检查
                let fallbackFound = false;
                for (let i = 0; i < activeIndices.length; i++) {
                    const iPrev = (i - 1 + activeIndices.length) % activeIndices.length;
                    const iNext = (i + 1) % activeIndices.length;
                    const vPrev = verts2D[activeIndices[iPrev]];
                    const vCurr = verts2D[activeIndices[i]];
                    const vNext = verts2D[activeIndices[iNext]];

                    const cp = (vCurr.x - vPrev.x) * (vNext.y - vPrev.y) - (vCurr.y - vPrev.y) * (vNext.x - vPrev.x);
                    if (cp > 1e-10) {
                        if (isCW) {
                            resultFaces.push(createTriangleFace(activeIndices[iPrev], activeIndices[iNext], activeIndices[i]));
                        } else {
                            resultFaces.push(createTriangleFace(activeIndices[iPrev], activeIndices[i], activeIndices[iNext]));
                        }
                        activeIndices.splice(i, 1);
                        fallbackFound = true;
                        break;
                    }
                }

                if (!fallbackFound) {
                    // 若仍然找不到（例如全为反射角，简单多边形不应如此），则裁剪第一个顶点
                    const i = 0;
                    const iPrev = (i - 1 + activeIndices.length) % activeIndices.length;
                    const iNext = (i + 1) % activeIndices.length;
                    if (isCW) {
                        resultFaces.push(createTriangleFace(activeIndices[iPrev], activeIndices[iNext], activeIndices[i]));
                    } else {
                        resultFaces.push(createTriangleFace(activeIndices[iPrev], activeIndices[i], activeIndices[iNext]));
                    }
                    activeIndices.splice(i, 1);
                }
            }
        }

        // 输出剩余的三角形
        if (activeIndices.length === 3) {
            if (isCW) {
                resultFaces.push(createTriangleFace(activeIndices[0], activeIndices[2], activeIndices[1]));
            } else {
                resultFaces.push(createTriangleFace(activeIndices[0], activeIndices[1], activeIndices[2]));
            }
        } else if (activeIndices.length > 3) {
            // 对剩余顶点使用扇形分割法（回退）
            const i0 = activeIndices[0];
            for (let k = 1; k < activeIndices.length - 1; k++) {
                if (isCW) {
                    resultFaces.push(createTriangleFace(i0, activeIndices[k + 1], activeIndices[k]));
                } else {
                    resultFaces.push(createTriangleFace(i0, activeIndices[k], activeIndices[k + 1]));
                }
            }
        }

        return resultFaces;
    }

    #isPointInTriangle(p: { x: number, y: number }, a: { x: number, y: number }, b: { x: number, y: number }, c: { x: number, y: number }): boolean {
        // 重心坐标法（Barycentric）
        const v0x = c.x - a.x, v0y = c.y - a.y;
        const v1x = b.x - a.x, v1y = b.y - a.y;
        const v2x = p.x - a.x, v2y = p.y - a.y;

        const dot00 = v0x * v0x + v0y * v0y;
        const dot01 = v0x * v1x + v0y * v1y;
        const dot02 = v0x * v2x + v0y * v2y;
        const dot11 = v1x * v1x + v1y * v1y;
        const dot12 = v1x * v2x + v1y * v2y;

        const invDenom = 1 / (dot00 * dot11 - dot01 * dot01);
        const u = (dot11 * dot02 - dot01 * dot12) * invDenom;
        const v = (dot00 * dot12 - dot01 * dot02) * invDenom;

        // 使用 epsilon 提高鲁棒性
        const epsilon = 1e-10;
        return (u >= -epsilon) && (v >= -epsilon) && (u + v < 1 + epsilon);
    }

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

    #sampleAnimation(name: string, duration: number, boneCurves: Map<number, { translation?: FBXNode, rotation?: FBXNode, scaling?: FBXNode }>, nodeMap: Map<string | number, FBXNode>, animCurveToNode: Map<string | number, { nodeId: string | number, channel: string }>, boneDefaults?: Map<number, FBXTransformProperties>, fps: number = 24, startTime: number = 0): AnimationClip {
        const frameTime = 1.0 / fps;
        // 计算帧数：使用 floor 确保常规帧不超过 duration
        const totalFrames = Math.floor(duration * fps);
        const keyframes: Keyframe[] = [];
        
        // 收集需要采样的时间点
        // 注意：对于循环动画，最后一帧（t=duration）通常等于第一帧（t=0）
        // 我们不需要在 duration 处添加额外的帧，因为播放器在循环时会自动回到第一帧
        const sampleTimes: number[] = [];
        for (let f = 0; f <= totalFrames; f++) {
            sampleTimes.push(f * frameTime);
        }

        for (const time of sampleTimes) {
            const evalTime = startTime + time; // Use global time for curve evaluation

            const bonesToSample = boneDefaults?.keys() ?? boneCurves.keys();
            for (const boneIdx of bonesToSample) {
                const curves = boneCurves.get(boneIdx) ?? {};
                const base = boneDefaults?.get(boneIdx) ?? this.#getNodeTransformProperties(undefined);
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
        }

        return { name, duration, keyframes };
    }

    #getCurveValue(time: number, curveNode: FBXNode, channelSelector: string, nodeMap: Map<string | number, FBXNode>, animCurveToNode: Map<string | number, { nodeId: string | number, channel: string }>, isRotation: boolean = false): number | null {
        const cNodeId = curveNode.properties[0];
        let targetCurve: FBXNode | null = null;
        for (const [cId, info] of animCurveToNode) {
            if (String(info.nodeId) === String(cNodeId) && info.channel === channelSelector) {
                targetCurve = nodeMap.get(cId) || null;
                break;
            }
        }

        if (!targetCurve) return null;

        // Helper to get array from properties (handles both ASCII and binary FBX formats)
        const getArrayProperty = (props: any[] | undefined): any => {
            if (!props || props.length === 0) return null;
            // In ASCII FBX, props[0] may be "*N" (count string) and actual array is in props[1]
            // In binary FBX, props[0] is directly the array
            if (Array.isArray(props[0])) return props[0];
            if (props.length > 1 && Array.isArray(props[1])) return props[1];
            return props[0];
        };

        const keyTimeNode = targetCurve.children.find(n => n.name === "KeyTime");
        const keyValueNode = targetCurve.children.find(n => n.name === "KeyValueFloat");
        const keyTime = getArrayProperty(keyTimeNode?.properties) as ArrayLike<number|bigint>;
        const keyValue = getArrayProperty(keyValueNode?.properties) as ArrayLike<number>;

        if (!keyTime || !keyValue || keyTime.length === 0) return null;

        const KTIME = 46186158000;
        const targetKTime = BigInt(Math.floor(time * KTIME));

        const getT = (i: number): bigint => {
            const val = keyTime[i];
            return typeof val === 'bigint' ? val : BigInt(val);
        };

        const len = keyTime.length;
        if (targetKTime <= getT(0)) return keyValue[0];
        if (targetKTime >= getT(len - 1)) return keyValue[len - 1];

        for (let i = 0; i < len - 1; i++) {
            const ta = getT(i);
            const tb = getT(i + 1);
            if (targetKTime >= ta && targetKTime <= tb) {
                const range = Number(tb - ta);
                const offset = Number(targetKTime - ta);
                const t = range === 0 ? 0 : offset / range;
                const va = keyValue[i];
                const vb = keyValue[i + 1];
                
                // 对于角度值，考虑周期性进行插值
                // 确保插值路径最短（例如：179° 到 -179° 应该通过 180° 而不是绕过 0°）
                let interpolated: number;
                if (isRotation) {
                    // 这是一个旋转通道，使用角度插值
                    let diff = vb - va;
                    // 将差值归一化到 [-180, 180] 范围
                    while (diff > 180) diff -= 360;
                    while (diff < -180) diff += 360;
                    interpolated = va + diff * t;
                } else {
                    // 非旋转通道，使用线性插值
                    interpolated = va + (vb - va) * t;
                }
                return interpolated;
            }
        }
        return keyValue[0];
    }

    #parseTakes(takesNode: FBXNode, animationClips: { [name: string]: AnimationClip }, boneIdToIndex: Map<string | number, number>, nodeMap: Map<string | number, FBXNode>, axisCorrectionMatrix: Matrix, skeletonHierarchy: number[]): void {
        const takes = takesNode.children.filter(n => n.name === "Take");
        let synthIdCounter = 0;

        const addSynthNode = (n: FBXNode): string => {
            const id = "synth_takes_" + (synthIdCounter++);
            n.properties = [id];
            nodeMap.set(id, n);
            return id;
        };

        for (const take of takes) {
            const takeName = take.properties[0] as string;
            const children = take.children;

            const boneCurves = new Map<number, { translation?: FBXNode, rotation?: FBXNode, scaling?: FBXNode }>();
            const animCurveToNode = new Map<string | number, { nodeId: string | number, channel: string }>();

            // 收集所有关键帧时间以计算实际动画时长
            let maxKeyTime = 0;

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

                const curves: { translation?: FBXNode, rotation?: FBXNode, scaling?: FBXNode } = {};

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

                                // Handle both ASCII and binary FBX formats for Key data
                                // In ASCII FBX, props[0] may be "*N" (count string) and actual array is in props[1]
                                // In binary FBX 6100, Key properties are directly stored as individual values
                                let rawData: any[] = keyDataNode.properties;
                                if (rawData.length > 0 && typeof rawData[0] === 'string' && (rawData[0] as string).startsWith('*')) {
                                    rawData = Array.isArray(rawData[1]) ? rawData[1] : rawData.slice(1);
                                } else if (rawData.length === 1 && Array.isArray(rawData[0])) {
                                    rawData = rawData[0];
                                }
                                const times: number[] = [];
                                const values: number[] = [];

                                // Check if this is binary FBX 6100 format (first element is bigint)
                                const isBinary6100 = rawData.length > 0 && typeof rawData[0] === 'bigint';
                                
                                if (isBinary6100) {
                                    // Binary FBX 6100 format: keyframes start with bigint time followed by number value
                                    // The structure varies (9-10 elements per keyframe), so we use bigint as marker
                                    for (let k = 0; k < rawData.length; k++) {
                                        if (typeof rawData[k] === 'bigint' && typeof rawData[k + 1] === 'number') {
                                            times.push(Number(rawData[k]));
                                            values.push(rawData[k + 1]);
                                        }
                                    }
                                } else {
                                    // ASCII FBX 6.x format
                                    // Key format: time, value, interpolation, tangentMode, [additional tangent data...]
                                    // Where interpolation is a single character: U=User, L=Linear, C=Cubic, S=Step
                                    // Note: "n" and "a" are tangent flags, not interpolation types
                                    const validInterpTypes = new Set(["U", "L", "C", "S"]);
                                    
                                    let k = 0;
                                    while (k < rawData.length) {
                                        const t = rawData[k];
                                        const v = rawData[k + 1];
                                        const interp = rawData[k + 2];
                                        const tNum = typeof t === 'bigint' ? Number(t) : t;
                                        const vNum = typeof v === 'bigint' ? Number(v) : v;
                                        
                                        // Valid keyframe: time is a non-negative integer, value is a number, and interp is a valid type
                                        if (typeof tNum === 'number' && 
                                            Number.isInteger(tNum) && 
                                            tNum >= 0 &&
                                            typeof vNum === 'number' &&
                                            typeof interp === 'string' &&
                                            validInterpTypes.has(interp)) {
                                            times.push(tNum);
                                            values.push(vNum);
                                        }
                                        
                                        // Move past the first three elements (time, value, interp)
                                        k += 3;
                                        
                                        // Scan forward to find the start of the next keyframe
                                        while (k < rawData.length) {
                                            const potentialTime = rawData[k];
                                            const potentialValue = rawData[k + 1];
                                            const potentialInterp = rawData[k + 2];
                                            
                                            const potentialTimeNum = typeof potentialTime === 'bigint' ? Number(potentialTime) : potentialTime;
                                            
                                            // Check if this looks like a keyframe start:
                                            // 1. Time must be a non-negative integer
                                            // 2. Value must be a number  
                                            // 3. The third element must be a valid interpolation type
                                            // 4. Time must be >= the last recorded time (keyframes are ordered)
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

                                // 更新最大关键帧时间
                                const lastTime = times[times.length - 1];
                                if (lastTime > maxKeyTime) {
                                    maxKeyTime = lastTime;
                                }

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
                // 优先使用从关键帧中计算的最大时间，如果无效则回退到 LocalTime
                let end = maxKeyTime > 0 ? maxKeyTime : 46186158000;
                
                // 如果没有从关键帧获取到有效时间，尝试从 LocalTime 获取
                if (maxKeyTime <= 0) {
                    const localTimeNode = take.children.find(n => n.name === "LocalTime");
                    if (localTimeNode && localTimeNode.properties.length >= 2) {
                        end = Number(localTimeNode.properties[1]);
                    }
                }

                const KTIME = 46186158000;
                let durationSec = end / KTIME;
                if(durationSec <= 0) durationSec = 1.0;

                // Gather defaults
                const boneDefaults = new Map<number, FBXTransformProperties>();
                for(const [boneId, boneIdx] of boneIdToIndex) {
                    if (nodeMap.has(boneId)) {
                        const node = nodeMap.get(boneId)!;
                        const tf = this.#getNodeTransformProperties(node);
                        boneDefaults.set(boneIdx, tf);
                    }
                }

                const clip = this.#sampleAnimation(takeName, durationSec, boneCurves, nodeMap, animCurveToNode, boneDefaults);
                
                // Also apply axis correction for root if needed (Legacy path also needs this?)
                if (clip && clip.keyframes) {
                     for (const kf of clip.keyframes) {
                         // Check if this is a root bone
                         const pIdx = skeletonHierarchy[kf.boneIndex];
                         if (pIdx === -1) {
                             // Apply correction to transform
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
                                 if(!mat) console.warn("Matrix creation failed");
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
