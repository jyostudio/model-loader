import { Matrix, Vector3, Vector4 } from "@jyostudio/math";
import type { Constraint, Model, SceneNode } from "./model";

/** FBX 约束静态求值工具（Position / Parent 基础语义，更新 SceneNode.worldTransform）。 */
export class ConstraintUtils {
    /**
     * 从 16 个连续元素构造行主序矩阵。
     * @param values 按行主序排列的 16 个矩阵元素。
     * @returns 使用这些元素构造的矩阵。
     */
    private static matrixFrom(values: Float32Array | ArrayLike<number>): Matrix {
        return new Matrix(
            values[0], values[1], values[2], values[3],
            values[4], values[5], values[6], values[7],
            values[8], values[9], values[10], values[11],
            values[12], values[13], values[14], values[15]
        );
    }

    /**
     * 读取节点世界变换的平移分量。
     * @param node 待读取变换的场景节点。
     * @returns 世界空间中的平移分量；节点没有世界变换时三个分量均为 0。
     */
    private static translationOf(node: SceneNode): {
        /** 世界空间 X 平移。 */
        x: number;
        /** 世界空间 Y 平移。 */
        y: number;
        /** 世界空间 Z 平移。 */
        z: number
    } {
        const m = node.worldTransform;
        return m ? { x: m[12], y: m[13], z: m[14] } : { x: 0, y: 0, z: 0 };
    }

    /**
     * 对模型的约束做一次静态求值。
     * 支持 Position/Position From Positions 与 Parent（平移/局部偏移）；Rotation/Scale/Aim 轴部分近似处理。
     * @param model 待求值约束的模型；结果直接写回节点世界变换并同步到已烘焙的网格。
     */
    public static evaluate(model: Model): void {
        if (!model.nodes || !model.constraints) return;
        const nodeById = new Map<string, SceneNode>();
        for (const node of model.nodes) if (node.id) nodeById.set(String(node.id), node);

        for (const constraint of model.constraints) {
            if (constraint.active === false) continue;
            const type = String(constraint.type || "").toLowerCase();
            if (!type.includes("position") && !type.includes("parent") && !type.includes("rotation") && !type.includes("scale")) continue;
            const constrained = constraint.modelId ? nodeById.get(String(constraint.modelId)) : undefined;
            if (!constrained || !constrained.worldTransform) continue;
            const targets = (constraint.targets || []).map(t => ({
                node: t.modelId ? nodeById.get(String(t.modelId)) : undefined,
                weight: t.weight !== undefined && t.weight > 0 ? t.weight : 1,
                raw: t
            })).filter(t => t.node && t.node.worldTransform);
            if (targets.length === 0) continue;
            const totalWeight = targets.reduce((s, t) => s + t.weight, 0) || 1;
            const weight = constraint.weight === undefined ? 1 : Math.max(0, Math.min(1, constraint.weight));
            const current = this.matrixFrom(constrained.worldTransform);

            if (type.includes("parent")) {
                const chosen = targets.reduce((a, b) => (b.weight > a.weight ? b : a));
                const targetWorld = this.matrixFrom(chosen.node!.worldTransform!);
                const offset = chosen.raw.translationOffset || constraint.translation || [0, 0, 0];
                const local = constrained.localTransform ? this.matrixFrom(constrained.localTransform) : new Matrix();
                const offsetMat = Matrix.createTranslation(new Vector3(offset[0] ?? 0, offset[1] ?? 0, offset[2] ?? 0));
                let newWorld = Matrix.multiply(targetWorld, Matrix.multiply(offsetMat, local));
                const blended = current.values.slice();
                if (constraint.affectTranslation?.[0] !== false) blended[12] = current.m41 * (1 - weight) + newWorld.m41 * weight;
                if (constraint.affectTranslation?.[1] !== false) blended[13] = current.m42 * (1 - weight) + newWorld.m42 * weight;
                if (constraint.affectTranslation?.[2] !== false) blended[14] = current.m43 * (1 - weight) + newWorld.m43 * weight;
                if (constraint.affectRotation?.some(v => v) || constraint.affectScaling?.some(v => v)) {
                    for (let i = 0; i < 12; i++) {
                        const affects = i < 3 || i >= 4 && i < 7 || i >= 8 && i < 11;
                        if (affects) blended[i] = current.values[i] * (1 - weight) + newWorld.values[i] * weight;
                    }
                }
                constrained.worldTransform = Float32Array.from(blended);
                continue;
            }

            if (type.includes("position")) {
                let tx = 0, ty = 0, tz = 0;
                for (const t of targets) {
                    const tr = this.translationOf(t.node!);
                    tx += tr.x * t.weight; ty += tr.y * t.weight; tz += tr.z * t.weight;
                }
                tx /= totalWeight; ty /= totalWeight; tz /= totalWeight;
                const off = constraint.translation || [0, 0, 0];
                tx += off[0] ?? 0; ty += off[1] ?? 0; tz += off[2] ?? 0;
                const blended = current.values.slice();
                if (constraint.affectTranslation?.[0] !== false) blended[12] = blended[12] * (1 - weight) + tx * weight;
                if (constraint.affectTranslation?.[1] !== false) blended[13] = blended[13] * (1 - weight) + ty * weight;
                if (constraint.affectTranslation?.[2] !== false) blended[14] = blended[14] * (1 - weight) + tz * weight;
                constrained.worldTransform = Float32Array.from(blended);
                continue;
            }

            if (type.includes("aim") || type.includes("ik")) {
                let tx = 0, ty = 0, tz = 0;
                for (const t of targets) { const tr = this.translationOf(t.node!); tx += tr.x * t.weight; ty += tr.y * t.weight; tz += tr.z * t.weight; }
                tx /= totalWeight; ty /= totalWeight; tz /= totalWeight;
                const pos = this.translationOf(constrained);
                let fx = tx - pos.x, fy = ty - pos.y, fz = tz - pos.z;
                const fl = Math.hypot(fx, fy, fz);
                if (fl > 1e-12) {
                    fx /= fl; fy /= fl; fz /= fl;
                    const up = constraint.upVector || [0, 1, 0];
                    let ux = up[0] ?? 0, uy = up[1] ?? 1, uz = up[2] ?? 0;
                    // 右轴：up × forward。
                    let rx = uy * fz - uz * fy, ry = uz * fx - ux * fz, rz = ux * fy - uy * fx;
                    const rl = Math.hypot(rx, ry, rz) || 1; rx /= rl; ry /= rl; rz /= rl;
                    // 与前方和右轴正交的上方向：forward × right。
                    const ox = fy * rz - fz * ry, oy = fz * rx - fx * rz, oz = fx * ry - fy * rx;
                    const m = current.values.slice();
                    const sx = Math.hypot(m[0], m[1], m[2]) || 1;
                    const sy = Math.hypot(m[4], m[5], m[6]) || 1;
                    const sz = Math.hypot(m[8], m[9], m[10]) || 1;
                    // 局部 X 轴指向目标（FBX 默认 AimVector），保持缩放
                    const desired = [
                        fx * sx, fy * sx, fz * sx, 0,
                        ox * sy, oy * sy, oz * sy, 0,
                        rx * sz, ry * sz, rz * sz, 0
                    ];
                    for (let i = 0; i < 12; i++) {
                        if (i === 3 || i === 7 || i === 11) continue;
                        m[i] = m[i] * (1 - weight) + desired[i] * weight;
                    }
                    constrained.worldTransform = Float32Array.from(m);
                }
                continue;
            }

            // Rotation / Scale：以目标世界矩阵的对应分量的加权平均近似。
            const blended = current.values.slice();
            const prefix = type.includes("rotation") ? [0, 1, 2, 4, 5, 6, 8, 9, 10] : [0, 5, 10];
            for (const i of prefix) {
                let v = 0;
                for (const t of targets) {
                    const tw = this.matrixFrom(t.node!.worldTransform!);
                    v += tw.values[i] * t.weight;
                }
                v /= totalWeight;
                blended[i] = current.values[i] * (1 - weight) + v * weight;
            }
            constrained.worldTransform = Float32Array.from(blended);
        }
        this.propagate(model);
        this.writeBackMeshes(model);
    }

    /**
     * 将节点更新传播到子节点（local * parentWorld）。
     * @param model 包含场景节点层级的模型；各节点的 `worldTransform` 会被更新。
     */
    private static propagate(model: Model): void {
        if (!model.nodes) return;
        const cache = new Map<number, Matrix>();
        const visiting = new Set<number>();
        const getWorld =
            /**
             * 递归求取并缓存指定节点的世界矩阵。
             * @param index 节点在 `model.nodes` 中的索引。
             * @returns 节点的世界矩阵；节点不存在或遇到循环引用时返回 `undefined`。
             */
        (index: number): Matrix | undefined => {
            if (cache.has(index)) return cache.get(index);
            if (visiting.has(index)) return undefined;
            const node = model.nodes![index];
            if (!node) return undefined;
            visiting.add(index);
            let result: Matrix | undefined;
            if (node.localTransform) {
                const local = this.matrixFrom(node.localTransform);
                if (node.parent !== undefined && node.parent >= 0) {
                    const p = getWorld(node.parent);
                    result = p ? Matrix.multiply(local, p) : local;
                } else {
                    result = node.worldTransform ? this.matrixFrom(node.worldTransform) : local;
                }
            } else if (node.worldTransform) {
                result = this.matrixFrom(node.worldTransform);
            }
            visiting.delete(index);
            if (result) cache.set(index, result);
            return result;
        };
        for (let i = 0; i < model.nodes.length; i++) {
            const w = getWorld(i);
            if (w) model.nodes[i].worldTransform = Float32Array.from(w.values);
        }
    }

    /**
     * 将节点世界变化回写到已烘焙网格顶点/法线，并更新 `meshWorldTransform` 以便幂等。
     * @param model 包含场景节点、网格及世界变换信息的模型。
     */
    private static writeBackMeshes(model: Model): void {
        if (!model.nodes) return;
        for (const node of model.nodes) {
            if (node.meshIndex === undefined || !node.meshWorldTransform || !node.worldTransform) continue;
            const mesh = model.meshes[node.meshIndex];
            if (!mesh) continue;
            const oldWorld = this.matrixFrom(node.meshWorldTransform);
            const newWorld = this.matrixFrom(node.worldTransform);
            if (Math.abs(oldWorld.m41 - newWorld.m41) < 1e-9 && Math.abs(oldWorld.m42 - newWorld.m42) < 1e-9 &&
                Math.abs(oldWorld.m43 - newWorld.m43) < 1e-9 && Math.abs(oldWorld.m11 - newWorld.m11) < 1e-9) continue;
            const delta = Matrix.multiply(Matrix.invert(oldWorld), newWorld);
            const normalMat = Matrix.transpose(Matrix.invert(delta));
            const v = new Vector4(0, 0, 0, 1);
            for (let i = 0; i < mesh.vertices.length; i += 4) {
                v.x = mesh.vertices[i]; v.y = mesh.vertices[i + 1]; v.z = mesh.vertices[i + 2]; v.w = mesh.vertices[i + 3] ?? 1;
                const out = Vector4.transform(v, delta);
                mesh.vertices[i] = out.x; mesh.vertices[i + 1] = out.y; mesh.vertices[i + 2] = out.z;
            }
            if (mesh.normals && mesh.normals.length > 0) {
                const n = new Vector3(0, 0, 0);
                const nOut = new Vector3(0, 0, 0);
                for (let i = 0; i < mesh.normals.length; i += 3) {
                    n.x = mesh.normals[i]; n.y = mesh.normals[i + 1]; n.z = mesh.normals[i + 2];
                    Vector3.transformNormal(n, normalMat, nOut);
                    Vector3.normalizeSafe(nOut, undefined, nOut);
                    mesh.normals[i] = nOut.x; mesh.normals[i + 1] = nOut.y; mesh.normals[i + 2] = nOut.z;
                }
            }
            node.meshWorldTransform = Float32Array.from(newWorld.values);
        }
    }
}

export default ConstraintUtils;
