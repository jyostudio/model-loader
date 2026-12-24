/**
 * Codes for errors generated within this library
 */
export declare var ZstdErrorCode: {
    InvalidData: number;
    WindowSizeTooLarge: number;
    InvalidBlockType: number;
    FSEAccuracyTooHigh: number;
    DistanceTooFarBack: number;
    UnexpectedEOF: number;
};
/**
 * Decompresses Zstandard data
 * @param dat The input data
 * @param buf The output buffer. If unspecified, the function will allocate
 *            exactly enough memory to fit the decompressed data. If your
 *            data has multiple frames and you know the output size, specifying
 *            it will yield better performance.
 * @returns The decompressed data
 */
export declare function decompress(dat: any, buf?: undefined): any;
/**
 * Decompressor for Zstandard streamed data
 */
declare var Decompress: (ondata: any) => void;
export { Decompress };
