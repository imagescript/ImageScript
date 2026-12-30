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

Time per operation (less is faster), measured 2026-12-30 with Node.js v26.15.0 on AMD EPYC 9V45 96-Core Processor, ImageScript 4.6.0.

| | **ImageScript** | **Jimp** | **image-js** | **PureJsImage** | **Photon** | **sharp** | **jsquash** | **@napi-rs/canvas** |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| decode JPEG | **36 ms** | 40 ms | 104 ms | 41 ms | 31 ms | 9.8 ms | – | 13 ms |
| decode PNG | **19 ms** | 25 ms | 74 ms | 29 ms | 17 ms | 14 ms | – | 14 ms |
| decode WebP (lossy) | **49 ms** | – | – | 50 ms | 64 ms | 19 ms | – | 11 ms |
| decode AVIF | **142 ms** | – | – | 139 ms | – | 63 ms | 146 ms | 39 ms |
| decode JPEG XL | **243 ms** | – | – | 794 ms | – | – | 269 ms | 47 ms |
| decode animated GIF | **45 ms** | – | – | – | – | 47 ms | – | – |
| decode animated WebP | **171 ms** | – | – | – | – | 190 ms | – | – |
| encode JPEG (quality 80) | **39 ms** | 190 ms | 71 ms | 66 ms | 67 ms | 12 ms | – | 18 ms |
| encode PNG | **68 ms** | 118 ms | 188 ms | 321 ms | 69 ms | 99 ms | – | 356 ms |
| encode WebP (quality 80) | **127 ms** | – | – | 105 ms | – | 135 ms | – | 125 ms |
| encode WebP (lossless) | **816 ms** | – | – | 1.7 s | 27 ms | 1.0 s | – | 343 ms |
| encode AVIF (quality 60) | **2.6 s** | – | – | 563 ms | – | 1.4 s | 1.5 s | – |
| encode JPEG XL (quality 90) | **1.4 s** | – | – | – | – | – | 1.6 s | – |
| encode JPEG XL (lossless) | **530 ms** | – | – | – | – | – | 288 ms | – |
| encode animated GIF | **138 ms** | – | – | – | – | 726 ms | – | – |
| encode animated WebP (q 80) | **780 ms** | – | – | – | – | 549 ms | – | – |
| resize to half | **9.6 ms** | 13 ms | 44 ms | 39 ms | 34 ms | 5.8 ms | – | 1.8 ms |
| resize to half, bicubic | **27 ms** | 51 ms | 198 ms | – | 47 ms | 6.2 ms | – | – |
| thumbnail (cover 400×400) | **9.6 ms** | 19 ms | – | 23 ms | – | 3.4 ms | – | 1.0 ms |
| crop | **1.1 ms** | 0.96 ms | 8.7 ms | 6.8 ms | 3.0 ms | 0.64 ms | – | 0.53 ms |
| rotate by 30° | **32 ms** | 255 ms | 436 ms | 135 ms | 127 ms | 27 ms | – | 11 ms |
| rotate by 90° | **9.7 ms** | 29 ms | 13 ms | 46 ms | 84 ms | 3.3 ms | – | 8.2 ms |
| flip | **2.1 ms** | 61 ms | 6.6 ms | 41 ms | 11 ms | 2.7 ms | – | 5.7 ms |
| blur (radius 5) | **45 ms** | 399 ms | 420 ms | – | 88 ms | 9.4 ms | – | 9.8 ms |
| sharpen | **123 ms** | – | – | – | 63 ms | 117 ms | – | – |
| composite an overlay | **1.9 ms** | 16 ms | 5.2 ms | – | 3.7 ms | 3.5 ms | – | 0.93 ms |
| greyscale | **5.4 ms** | 76 ms | 10 ms | – | 4.2 ms | 15 ms | – | 2.8 ms |
| brightness and contrast | **7.3 ms** | 184 ms | – | – | 19 ms | 9.3 ms | – | 10 ms |
| render text | **0.38 ms** | – | – | – | – | 0.29 ms | – | 0.28 ms |
| render SVG | **108 ms** | – | – | – | – | 20 ms | – | 6.6 ms |
| thumbnail, keeping HDR | **133 ms** | – | – | – | – | 95 ms | – | – |

Encoded sizes:

| | **ImageScript** | **Jimp** | **image-js** | **PureJsImage** | **Photon** | **sharp** | **jsquash** | **@napi-rs/canvas** |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| photo PNG | 2.0 MB | 2.3 MB | 2.8 MB | 2.0 MB | 2.8 MB | 2.8 MB | – | 2.1 MB |
| photo JPEG | 218 kB, 40.6 dB | 217 kB, 40.6 dB | 260 kB, 40.9 dB | 222 kB, 40.6 dB | 257 kB, 40.4 dB | 218 kB, 40.6 dB | – | 218 kB, 40.6 dB |
| photo WebP | 1.2 MB | – | – | 1.3 MB | 1.7 MB | 1.2 MB | – | 1.4 MB |
| graphic PNG | 795 kB | 1.7 MB | 736 kB | 811 kB | 2.2 MB | 718 kB | – | 1.0 MB |
| graphic JPEG | 275 kB, 37.3 dB | 275 kB, 37.3 dB | 315 kB, 37.4 dB | 308 kB, 37.3 dB | 314 kB, 37.4 dB | 275 kB, 37.3 dB | – | 276 kB, 37.3 dB |
| graphic WebP | 277 kB | – | – | 507 kB | 856 kB | 239 kB | – | 631 kB |
| animation GIF | 825 kB, identical pixels | – | – | – | – | 720 kB, 45.6 dB | – | – |
| photo AVIF | 93 kB, 40.9 dB | – | – | 60 kB, 38.2 dB | – | 91 kB, 40.6 dB | 80 kB, 40.2 dB | – |
| photo JPEG XL | 245 kB, 44.5 dB | – | – | – | – | – | 227 kB, 44 dB | – |
| graphic AVIF | 147 kB, 41 dB | – | – | 90 kB, 36.6 dB | – | 114 kB, 38.7 dB | 136 kB, 40.5 dB | – |
| graphic JPEG XL | 230 kB, 43.3 dB | – | – | – | – | – | 193 kB, 41.8 dB | – |
| photo WebP lossy | 123 kB, 40 dB | – | – | 136 kB, 40.1 dB | – | 118 kB, 40.4 dB | – | 118 kB, 40.4 dB |
| photo JPEG XL lossless | 1.2 MB | – | – | – | – | – | 1.2 MB | – |
| graphic WebP lossy | 241 kB, 38.4 dB | – | – | 236 kB, 38.2 dB | – | 233 kB, 39 dB | – | 234 kB, 39 dB |
| graphic JPEG XL lossless | 662 kB | – | – | – | – | – | 666 kB | – |
| animation WebP | 529 kB, 33.6 dB | – | – | – | – | 683 kB, 33.1 dB | – | – |

| | **ImageScript** | **Jimp** | **image-js** | **PureJsImage** | **Photon** | **sharp** | **jsquash** | **@napi-rs/canvas** |
|---|---|---|---|---|---|---|---|---|
| kind | JavaScript | JavaScript | JavaScript | JavaScript | WebAssembly | native (libvips) | WebAssembly | native (Skia) |
| package | `imagescript@4.6.0` | `jimp@2.4.0` | `image-js@1.7.1` | `purejsimage@0.33.0` | `@silvia-odwyer/photon-node@0.3.4` | `sharp@0.35.6` | `@jsquash/avif@2.1.1 @jsquash/jxl@1.3.0` | `@napi-rs/canvas@1.2.1` |
| install size | 2.8 MB | 18.0 MB | 47.9 MB | 25.9 MB | 2.3 MB | 20.5 MB | 14.2 MB | 36.1 MB |
| packages | 1 | 60 | 55 | 1 | 1 | 6 | 3 | 2 |

## Method

- Inputs (in `inputs/`, sources in [inputs/SOURCES.md](inputs/SOURCES.md)): a 1920×1080 photo (JPEG, and made from it
  when the benchmark starts, PNG, lossy WebP, AVIF by sharp (libaom) and JPEG XL by jsquash (libjxl), at the
  qualities below), a 1434×1434 graphic with transparency (PNG), a 445×445 diagram with transparency placed on
  the photo (PNG), a 300×300 GIF with 101 frames (and made from it, an animated WebP by sharp at quality 80).
- Lossy WebP, AVIF and JPEG XL are encoded at the same nominal quality (80, 60 and 90); as the libraries'
  scales differ, the file sizes come with their PSNR (of the color over black, decoded by libwebp, libavif and
  libjxl). jsquash's libjxl runs at the effort ImageScript's default matches (cjxl's 5 lossy, 3 lossless; its own
  default is 7). PureJsImage's JPEG XL decoder doesn't support everything libjxl's files use, which shows as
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
