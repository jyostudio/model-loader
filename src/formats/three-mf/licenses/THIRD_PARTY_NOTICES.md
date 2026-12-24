# Third-party notices (vendored in src/formats/three-mf)

- **earcut 3.0.2** (`src/utils/earcut.js`, shared with DAE / STEP / IGES; `three-mf-earcut.ts`
  was removed) — ISC License, Copyright (c) 2024, Mapbox. See `LICENSE-earcut.txt`.
  Used for simple slice polygon/hole triangulation.
- **jpeg-js 0.4.4 `lib/decoder.js`** (`src/utils/jpeg.ts`; `three-mf-jpeg.ts` is a
  compatibility re-export) — package Copyright (c) 2014, Eugene Ware, BSD-3-Clause
  (`LICENSE-jpeg-js.txt`); decoder core Copyright 2011 notmasteryet, Apache License 2.0
  (`LICENSE-notmasteryet-apache2.txt`). Adapted to TypeScript, Buffer/XHR removed, RGBA output via Uint8Array.
- Cryptography, hashing, PBKDF2 and ZIP container/encryption primitives are used through the existing
  runtime dependency `@jyostudio/io` (MIT); no additional runtime dependency is introduced.
