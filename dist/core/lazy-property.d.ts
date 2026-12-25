/**
 * 惰性属性内部工具：把解析期昂贵的兼容字段推迟到首次读取时生成。
 *
 * 属性保持 enumerable/configurable 语义：`Object.keys`、展开与 JSON 序列化仍能看到该字段，
 * 首次读取后替换为普通数据属性，后续读写不再经过 getter。
 */
/**
 * 在对象上定义一个可延后计算的自有属性。
 * @param target 接收属性的对象。
 * @param key 属性键。
 * @param compute 首次读取时执行的计算函数。
 */
export declare function defineLazyProperty<T extends object, K extends keyof T>(target: T, key: K, compute: () => T[K]): void;
/**
 * 对尚未解析的惰性属性追加一次值变换；已解析或普通属性则立即就地变换。
 * @param target 目标对象。
 * @param key 属性键。
 * @param transform 把值转换为最终值的函数。
 * @returns 找到并处理该属性时返回 `true`。
 */
export declare function mapLazyProperty<T extends object, K extends keyof T>(target: T, key: K, transform: (value: T[K]) => T[K]): boolean;
/**
 * 判断对象上的属性是否仍是尚未解析的惰性属性（不会触发计算）。
 * @param target 目标对象。
 * @param key 属性键。
 */
export declare function isLazyPropertyPending(target: object, key: PropertyKey): boolean;
/**
 * 标记某个动画片段的旧式 `keyframes` 是由精确 `boneTracks` 派生而来。
 * `AnimationSampler` 据此避免在仅使用精确轨道时触发惰性烘焙。
 * @param clip 动画片段对象。
 */
export declare function markKeyframesDerivedFromTracks(clip: object): void;
/**
 * 判断动画片段的旧式 `keyframes` 是否由精确 `boneTracks` 派生。
 * @param clip 动画片段对象。
 */
export declare function isKeyframesDerivedFromTracks(clip: object): boolean;
