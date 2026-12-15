# ImageScript benchmark

How [ImageScript](https://github.com/imagescript/ImageScript) compares to other image libraries for Node.js: speed, file
sizes and what installing each takes. ImageScript is plain JavaScript with no dependencies, so it runs wherever
JavaScript does, like Jimp, image-js and PureJsImage; sharp and @napi-rs/canvas wrap native libraries (libvips, Skia),
Photon is WebAssembly, and so is jsquash (Squoosh's libavif and libjxl, for AVIF and JPEG XL).

<img src="charts/overview-portable.svg" alt="Time per operation of the libraries that run everywhere, colored by the distance to the fastest">

<img src="charts/overview-native.svg" alt="Time per operation of ImageScript and the native libraries">

<img src="charts/install.svg" alt="Install size of each library">

<img src="charts/sizes-lossless.svg" alt="Lossless file sizes">

<img src="charts/sizes-lossy.svg" alt="Lossy file sizes with their quality">

## Numbers

Time per operation (less is faster), measured 2026-12-15 with Node.js v26.13.1 on AMD EPYC 7763 64-Core Processor, ImageScript 4.4.0.

| | **ImageScript** | **Jimp** | **image-js** | **PureJsImage** | **Photon** | **sharp** | **jsquash** | **@napi-rs/canvas** |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| decode JPEG | **52 ms** | 64 ms | 157 ms | 90 ms | 48 ms | 15 ms | – | 22 ms |
| decode PNG | **22 ms** | 36 ms | 115 ms | 61 ms | 25 ms | 20 ms | – | 19 ms |
| decode WebP (lossy) | **77 ms** | – | – | 79 ms | 90 ms | 28 ms | – | 17 ms |
| decode AVIF | **226 ms** | – | – | 311 ms | – | 83 ms | 227 ms | 62 ms |
| decode JPEG XL | **384 ms** | – | – | 1.6 s | – | – | 461 ms | 71 ms |
| decode animated GIF | **66 ms** | – | – | – | – | 71 ms | – | – |
| decode animated WebP | **249 ms** | – | – | – | – | 296 ms | – | – |
| encode JPEG (quality 80) | **63 ms** | 304 ms | 109 ms | 99 ms | 114 ms | 18 ms | – | 30 ms |
| encode PNG | **100 ms** | 205 ms | 347 ms | 439 ms | 102 ms | 138 ms | – | 467 ms |
| encode WebP (quality 80) | **202 ms** | – | – | 164 ms | – | 191 ms | – | 160 ms |
| encode WebP (lossless) | **1.3 s** | – | – | 2.5 s | 42 ms | 1.6 s | – | 497 ms |
| encode AVIF (quality 60) | **5.2 s** | – | – | 923 ms | – | 2.6 s | 2.4 s | – |
| encode JPEG XL (quality 90) | **2.2 s** | – | – | – | – | – | 2.5 s | – |
| encode JPEG XL (lossless) | **850 ms** | – | – | – | – | – | 449 ms | – |
| encode animated GIF | **195 ms** | – | – | – | – | 1.2 s | – | – |
| encode animated WebP (q 80) | **1.2 s** | – | – | – | – | 801 ms | – | – |
| resize to half | **13 ms** | 24 ms | 68 ms | 68 ms | 67 ms | 9.6 ms | – | 2.2 ms |
| resize to half, bicubic | **46 ms** | 85 ms | 317 ms | – | 103 ms | 11 ms | – | – |
| thumbnail (cover 400×400) | **17 ms** | 30 ms | – | 39 ms | – | 5.8 ms | – | 0.99 ms |
| crop | **1.4 ms** | 1.2 ms | 15 ms | 22 ms | 5.4 ms | 0.99 ms | – | 0.60 ms |
| rotate by 30° | **42 ms** | 438 ms | 751 ms | 307 ms | 218 ms | 48 ms | – | 13 ms |
| rotate by 90° | **11 ms** | 42 ms | 22 ms | 110 ms | 150 ms | 5.4 ms | – | 13 ms |
| flip | **2.3 ms** | 100 ms | 13 ms | 107 ms | 19 ms | 4.5 ms | – | 6.8 ms |
| blur (radius 5) | **73 ms** | 776 ms | 856 ms | – | 157 ms | 18 ms | – | 15 ms |
| sharpen | **241 ms** | – | – | – | 106 ms | 215 ms | – | – |
| composite an overlay | **2.2 ms** | 26 ms | 9.4 ms | – | 8.2 ms | 5.6 ms | – | 1.6 ms |
| greyscale | **7.1 ms** | 121 ms | 18 ms | – | 6.8 ms | 27 ms | – | 6.6 ms |
| brightness and contrast | **13 ms** | 305 ms | – | – | 29 ms | 16 ms | – | 17 ms |
| render text | **0.69 ms** | – | – | – | – | 0.59 ms | – | 0.37 ms |
| render SVG | **157 ms** | – | – | – | – | 39 ms | – | 9.9 ms |
| thumbnail, keeping HDR | **195 ms** | – | – | – | – | 162 ms | – | – |

Encoded sizes:

| | **ImageScript** | **Jimp** | **image-js** | **PureJsImage** | **Photon** | **sharp** | **jsquash** | **@napi-rs/canvas** |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| photo PNG | 2.0 MB | 2.3 MB | 2.8 MB | 2.1 MB | 2.8 MB | 2.8 MB | – | 2.1 MB |
| photo JPEG | 218 kB, 40.6 dB | 217 kB, 40.6 dB | 260 kB, 40.9 dB | 222 kB, 40.5 dB | 257 kB, 40.4 dB | 218 kB, 40.6 dB | – | 218 kB, 40.6 dB |
| photo WebP | 1.2 MB | – | – | 1.3 MB | 1.7 MB | 1.2 MB | – | 1.4 MB |
| graphic PNG | 795 kB | 1.7 MB | 736 kB | 811 kB | 2.2 MB | 718 kB | – | 1.0 MB |
| graphic JPEG | 275 kB, 37.3 dB | 275 kB, 37.3 dB | 315 kB, 37.4 dB | 286 kB, 37.3 dB | 314 kB, 37.4 dB | 275 kB, 37.3 dB | – | 276 kB, 37.3 dB |
| graphic WebP | 277 kB | – | – | 507 kB | 856 kB | 239 kB | – | 631 kB |
| animation GIF | 825 kB, identical pixels | – | – | – | – | 720 kB, 45.6 dB | – | – |
| photo AVIF | 93 kB, 40.9 dB | – | – | 94 kB, 39.5 dB | – | 91 kB, 40.6 dB | 80 kB, 40.2 dB | – |
| photo JPEG XL | 245 kB, 44.5 dB | – | – | – | – | – | 227 kB, 44 dB | – |
| graphic AVIF | 147 kB, 41 dB | – | – | 123 kB, 37.8 dB | – | 114 kB, 38.7 dB | 136 kB, 40.5 dB | – |
| graphic JPEG XL | 230 kB, 43.4 dB | – | – | – | – | – | 193 kB, 41.8 dB | – |
| photo WebP lossy | 123 kB, 40 dB | – | – | 136 kB, 40 dB | – | 118 kB, 40.4 dB | – | 118 kB, 40.4 dB |
| photo JPEG XL lossless | 1.2 MB | – | – | – | – | – | 1.2 MB | – |
| graphic WebP lossy | 241 kB, 38.4 dB | – | – | 236 kB, 38.2 dB | – | 233 kB, 39 dB | – | 234 kB, 39 dB |
| graphic JPEG XL lossless | 662 kB | – | – | – | – | – | 666 kB | – |
| animation WebP | 529 kB, 33.6 dB | – | – | – | – | 683 kB, 33.1 dB | – | – |

| | **ImageScript** | **Jimp** | **image-js** | **PureJsImage** | **Photon** | **sharp** | **jsquash** | **@napi-rs/canvas** |
|---|---|---|---|---|---|---|---|---|
| kind | JavaScript | JavaScript | JavaScript | JavaScript | WebAssembly | native (libvips) | WebAssembly | native (Skia) |
| package | `imagescript@4.4.0` | `jimp@2.3.1` | `image-js@1.7.1` | `purejsimage@0.23.0` | `@silvia-odwyer/photon-node@0.3.4` | `sharp@0.35.6` | `@jsquash/avif@2.1.1 @jsquash/jxl@1.3.0` | `@napi-rs/canvas@1.2.1` |
| install size | 2.7 MB | 18.0 MB | 47.9 MB | 11.6 MB | 2.3 MB | 20.5 MB | 14.2 MB | 36.1 MB |
| packages | 1 | 60 | 55 | 1 | 1 | 6 | 3 | 2 |

## Method

- Inputs (in `inputs/`, sources in [inputs/SOURCES.md](inputs/SOURCES.md)): a 1920×1080 photo (JPEG, and made from it
  when the benchmark starts, PNG, lossy WebP, AVIF by sharp (libaom) and JPEG XL by jsquash (libjxl), at the
  qualities below), a 1434×1434 graphic with transparency (PNG), a 445×445 diagram with transparency placed on
  the photo (PNG), a 300×300 GIF with 101 frames (and made from it, an animated WebP by sharp at quality 80).
- Lossy WebP, AVIF and JPEG XL are encoded at the same nominal quality (80, 60 and 90); as the libraries'
  scales differ, the file sizes come with their PSNR (of the color over black, decoded by libwebp, libavif and
  libjxl). jsquash's libjxl runs at the effort ImageScript's default matches (cjxl's 5 lossy, 3 lossless; its own
  default is 7). PureJsImage's AVIF
  encoder has no quality option, and its JPEG XL decoder doesn't support everything libjxl's files use, which shows as
  failing. jsquash only encodes and decodes AVIF and JPEG XL (it gets the other inputs as pixels); @napi-rs/canvas
  decodes both with Skia's codecs, but doesn't encode them.
- Rendering: "The quick brown fox jumps over the lazy dog, 0123456789" in Source Sans 3 at 64px, and `tests/svgs/features.svg` (gradients, clipping,
  CSS) at 1920 pixels wide. Jimp, image-js, PureJsImage and Photon can't render TrueType/OpenType fonts or SVGs;
  @napi-rs/canvas (Skia's SVG module) ignores its CSS, so it draws a little less.
- Every operation starts from the same decoded image and returns a new one: libraries that change images in place
  clone first, sharp runs a pipeline from raw pixels back to raw pixels, PureJsImage (which has no decoded images) one
  from a BMP back to a BMP, @napi-rs/canvas draws into a new canvas. PureJsImage has no blur, composite, rendering or
  animated GIFs.
- Where the library lets you choose, resizing is bilinear (or bicubic, in its own row), the thumbnail covers 400×400
  (cropping the sides), blurring is gaussian with a radius or sigma of 5, sharpening an unsharp mask of radius or
  sigma 1 (Photon: its 3×3 sharpening kernel), rotating by 30° grows the image to fit, brightness and contrast go up
  20% (Jimp's and Photon's scales converted). image-js's and sharp's greyscale make one grey channel (and alpha). Each library uses its own defaults
  otherwise, e.g. its PNG compression level.
- Threads: ImageScript uses worker threads where they pay off (the processors available, at most 8), and sharp gets
  as many (`sharp.concurrency()`; its default on glibc Linux without jemalloc, like on CI, is one). The other
  libraries run on one thread (jsquash turns its threaded builds off in Node).
- [tinybench](https://github.com/tinylibs/tinybench), at least 1.5 seconds and 3 runs per measurement, every library
  in its own process.
- The release workflow runs the benchmark for every release and commits the results, on a GitHub Actions runner;
  runners vary, so compare libraries within one run rather than between runs.
- Install sizes: `npm install <library>` in an empty project, the apparent size of `node_modules`.

Run it: `npm install` in this directory, then `node run.js` (on an idle machine; `IMAGESCRIPT=local` measures
this checkout after `npm run build` instead of the version from npm; it runs `startup.js` too), `node installs.js` and `node report.js`.
