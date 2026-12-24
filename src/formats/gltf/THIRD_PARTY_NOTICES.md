# GLTF module third-party notices

This module vendors open-source geometry and image decoders so that
`EXT_meshopt_compression`, `KHR_draco_mesh_compression`, `KHR_texture_basisu`
(KTX2/Basis) and `EXT_texture_webp` (WebP) — together with PNG/JPEG/BMP/GIF
decoding and KTX2 Zstandard supercompression — work synchronously in browsers
and Node.js without adding runtime dependencies to `package.json`.

## meshoptimizer reference decoder (MIT)

- Used by: `meshopt-decoder.ts` (pure TypeScript port, hardened with explicit
  bounds/overflow/truncation checks and no WebAssembly dependency).
- Upstream: https://github.com/zeux/meshoptimizer (npm `meshoptimizer` 1.3.0,
  `meshopt_decoder_reference.js`, copyright 2016-2026 Arseny Kapoulkine).
- License: MIT. Full text:

```
MIT License

Copyright (c) 2016-2026 Arseny Kapoulkine

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Google Draco glTF decoder (Apache-2.0)

- Used by: `draco-decoder.ts` through `vendor/draco_decoder.js`.
- Upstream project: https://github.com/google/draco (Draco 1.5.x,
  `draco_decoder_gltf` wasm2js build).
- Vendored source: three.js `examples/jsm/libs/draco/gltf/draco_decoder.js`
  (three r170, upstream file SHA-256
  `eb0c7af7e0c05f3554a29d098e0c1a5ebf29b3fc`).
- License: Apache License 2.0. The complete license text is retained in
  [`vendor/draco-LICENSE.txt`](./vendor/draco-LICENSE.txt).
- Local modifications to the vendor wrapper (decoder C++/bitstream code is
  unchanged): `createWasm()` instantiates the embedded wasm2js synchronously;
  the factory returns the initialized Module directly; the dead Node
  filesystem branch and UMD export were replaced by a dependency-free ESM
  default export so esbuild bundles it for browser and Node without `fs`/`path`.

## JPEG decoder (jpeg-js 0.4.4 — BSD-3-Clause / Apache-2.0)

- Used by: `src/utils/jpeg.ts` (`decodeJpegRgba`), re-exported from `vendor/jpeg.ts`
  for compatibility, via `image-decoder.ts` for `image/jpeg` / `image/jpg` textures.
- Upstream: https://github.com/eugeneware/jpeg-js (v0.4.4, `lib/decoder.js`),
  decoding core Copyright 2011 notmasteryet (Apache-2.0), jpeg-js wrapper
  Copyright (c) 2014 Eugene Ware (BSD-3-Clause).
- Vendored copy: `src/utils/jpeg.ts` (shared by glTF, 3MF and USD), with Node
  `Buffer`/XHR bits removed and a `decodeJpegRgba` entry point.
- Licenses: [`vendor/LICENSE-jpeg-js.txt`](./vendor/LICENSE-jpeg-js.txt),
  [`vendor/LICENSE-notmasteryet-apache2.txt`](./vendor/LICENSE-notmasteryet-apache2.txt).

## Squoosh WebP decoder (Apache-2.0 / BSD-3-Clause, libwebp)

- Used by: `webp-decoder.ts` through `vendor/webp_dec.js` +
  `vendor/webp_dec_bin.ts` (wasm binary embedded as base64).
- Upstream: `@jsquash/webp` 1.5.0 (Apache-2.0, repackaged from
  https://github.com/GoogleChromeLabs/squoosh), `codec/dec/webp_dec.js` and
  `codec/dec/webp_dec.wasm` (libwebp, Copyright (c) 2010 Google Inc.,
  BSD-3-Clause).
- Local modifications: none to the glue/wasm bytes; `webp-decoder.ts`
  instantiates the wasm synchronously through Emscripten's
  `instantiateWasm` hook so decoding works in `parse()` in browser and Node.
- Licenses: [`vendor/LICENSE-jsquash-webp-Apache-2.0.txt`](./vendor/LICENSE-jsquash-webp-Apache-2.0.txt),
  [`vendor/LICENSE-webp-codec-BSD-3-Clause.txt`](./vendor/LICENSE-webp-codec-BSD-3-Clause.txt).
- Coverage: VP8 (lossy), VP8L (lossless), ALPH alpha plane, VP8X container;
  animated WebP decodes its first frame.

## Basis Universal transcoder (Apache-2.0)

- Used by: `ktx2-decoder.ts` through `vendor/basis_transcoder.js` +
  `vendor/basis_transcoder_bin.ts` (wasm binary embedded as base64) for
  `KHR_texture_basisu` (ETC1S / UASTC KTX2 → RGBA32).
- Upstream: BinomialLLC/basis_universal (transcoder), distributed in three.js
  r170 `examples/jsm/libs/basis/basis_transcoder.js` and
  `basis_transcoder.wasm`.
- Local modifications to the glue: the dead Node `require("fs")`/`require("path")`
  branch was replaced by `if(false){}`, the CommonJS/AMD export tail was removed
  and an ESM `export default BASIS` was added. Wasm bytes are unchanged.
- License: Apache License 2.0, complete text in
  [`vendor/LICENSE-basis-Apache-2.0.txt`](./vendor/LICENSE-basis-Apache-2.0.txt).

## fzstd 0.1.1 (MIT)

- Used by: `ktx2-decoder.ts` through `vendor/fzstd.ts` for Zstandard
  supercompression (`supercompressionScheme = 2`) of non-Basis KTX2 textures.
- Upstream: https://github.com/101arrowz/fzstd (0.1.1, `esm/index.mjs`).
- Local modifications: renamed to `.ts`, `// @ts-nocheck`, and the optional
  `buf` parameter of `decompress` defaults to `undefined`. Code otherwise
  unchanged.
- License: [`vendor/LICENSE-fzstd.txt`](./vendor/LICENSE-fzstd.txt).

## PNG / BMP / GIF decoders and inflate (project code, MIT)

- `png-decoder.ts`, `bmp-decoder.ts`, `gif-decoder.ts` and
  Compression/decompression now uses `@jyostudio/io` (`DeflateStream`, `ZLibStream`).

## Test fixtures

- `test-assets/gltf/tex_basis_etc1s.ktx2`, `tex_basis_uastc.ktx2` and
  `tex_rgba8.ktx2` are copied from three.js r170
  `examples/textures/compressed/2d_etc1s.ktx2`, `2d_uastc.ktx2` and
  `2d_rgba8.ktx2` (three.js is MIT licensed). All other image fixtures are
  generated locally (PIL, see `test-assets/gltf/README.md`).
