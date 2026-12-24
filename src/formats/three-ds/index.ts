/** 3DS 格式入口。 */
export * from "./three-ds-loader.js";
export {
    decodeKfTrackFlags,
    evaluateKeyframerScalar,
    evaluateKeyframerVec,
    sampleThreeDSChannel,
    isKeyframerTrackRepeat
} from "./keyframer.js";
export type {
    KfChannelAnalytic,
    KfAnalyticKey,
    KfTrackFlagsDecoded
} from "./keyframer.js";
