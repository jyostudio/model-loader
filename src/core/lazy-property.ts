/**
 * 惰性属性内部工具：把解析期昂贵的兼容字段推迟到首次读取时生成。
 *
 * 属性保持 enumerable/configurable 语义：`Object.keys`、展开与 JSON 序列化仍能看到该字段，
 * 首次读取后替换为普通数据属性，后续读写不再经过 getter。
 */

interface LazyState {
    /** 是否已经解析为普通数据属性。 */
    resolved: boolean;
    /** 解析后的值。 */
    value: any;
    /** 解析完成后可追加的值变换（例如坐标转换后处理）。 */
    transforms: Array<(value: any) => any>;
}

const pendingLazy = new WeakMap<object, Map<PropertyKey, LazyState>>();
const keyframesDerivedFromTracks = new WeakSet<object>();

/**
 * 在对象上定义一个可延后计算的自有属性。
 * @param target 接收属性的对象。
 * @param key 属性键。
 * @param compute 首次读取时执行的计算函数。
 */
export function defineLazyProperty<T extends object, K extends keyof T>(
    target: T,
    key: K,
    compute: () => T[K]
): void {
    const state: LazyState = { resolved: false, value: undefined, transforms: [] };
    const finalize = (next: any): any => {
        state.value = next;
        state.resolved = true;
        pendingLazy.get(target)?.delete(key);
        try {
            Object.defineProperty(target, key, {
                value: next,
                enumerable: true,
                configurable: true,
                writable: true
            });
        } catch {
            // 对象已被 freeze/seal 时无法把访问器替换为数据属性；保留 getter 并返回缓存值即可。
        }
        return next;
    };
    Object.defineProperty(target, key, {
        enumerable: true,
        configurable: true,
        get(): any {
            if (state.resolved) return state.value;
            let next = compute();
            for (const transform of state.transforms) next = transform(next);
            return finalize(next);
        },
        set(next: any): void {
            finalize(next);
        }
    });
    let map = pendingLazy.get(target);
    if (!map) {
        map = new Map();
        pendingLazy.set(target, map);
    }
    map.set(key, state);
}

/**
 * 对尚未解析的惰性属性追加一次值变换；已解析或普通属性则立即就地变换。
 * @param target 目标对象。
 * @param key 属性键。
 * @param transform 把值转换为最终值的函数。
 * @returns 找到并处理该属性时返回 `true`。
 */
export function mapLazyProperty<T extends object, K extends keyof T>(
    target: T,
    key: K,
    transform: (value: T[K]) => T[K]
): boolean {
    const state = pendingLazy.get(target)?.get(key);
    if (state && !state.resolved) {
        state.transforms.push(transform);
        return true;
    }
    if (!Object.prototype.hasOwnProperty.call(target, key)) return false;
    (target as any)[key] = transform((target as any)[key]);
    return true;
}

/**
 * 判断对象上的属性是否仍是尚未解析的惰性属性（不会触发计算）。
 * @param target 目标对象。
 * @param key 属性键。
 */
export function isLazyPropertyPending(target: object, key: PropertyKey): boolean {
    const state = pendingLazy.get(target)?.get(key);
    return !!state && !state.resolved;
}

/**
 * 标记某个动画片段的旧式 `keyframes` 是由精确 `boneTracks` 派生而来。
 * `AnimationSampler` 据此避免在仅使用精确轨道时触发惰性烘焙。
 * @param clip 动画片段对象。
 */
export function markKeyframesDerivedFromTracks(clip: object): void {
    keyframesDerivedFromTracks.add(clip);
}

/**
 * 判断动画片段的旧式 `keyframes` 是否由精确 `boneTracks` 派生。
 * @param clip 动画片段对象。
 */
export function isKeyframesDerivedFromTracks(clip: object): boolean {
    return keyframesDerivedFromTracks.has(clip);
}
