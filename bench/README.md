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

Time per operation (less is faster), measured 2026-11-29 with Node.js v26.13.1 on INTEL(R) XEON(R) PLATINUM 8573C, ImageScript 4.1.0.

| | **ImageScript** | **Jimp** | **image-js** | **PureJsImage** | **Photon** | **sharp** | **jsquash** | **@napi-rs/canvas** |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| decode JPEG | **43 ms** | 53 ms | 136 ms | 109 ms | 37 ms | 13 ms | – | 16 ms |
| decode PNG | **25 ms** | 33 ms | 109 ms | 73 ms | 23 ms | 20 ms | – | 18 ms |
| decode WebP (lossy) | **64 ms** | – | – | 91 ms | 73 ms | 26 ms | – | 14 ms |
| decode AVIF | **195 ms** | – | – | 1.5 s | – | 74 ms | 187 ms | 55 ms |
| decode JPEG XL | **382 ms** | – | – | 1.4 s | – | – | 379 ms | 61 ms |
| decode animated GIF | **61 ms** | – | – | – | – | 63 ms | – | – |
| decode animated WebP | **225 ms** | – | – | – | – | 283 ms | – | – |
| encode JPEG (quality 80) | **81 ms** | 215 ms | 101 ms | 128 ms | 97 ms | 17 ms | – | 24 ms |
| encode PNG | **101 ms** | 177 ms | 262 ms | 509 ms | 86 ms | 122 ms | – | 426 ms |
| encode WebP (quality 80) | **170 ms** | – | – | 117 ms | – | 160 ms | – | 149 ms |
| encode WebP (lossless) | **1.1 s** | – | – | 2.1 s | 35 ms | 1.3 s | – | 408 ms |
| encode AVIF (quality 60) | **4.3 s** | – | – | 1.1 s | – | 2.2 s | 2.0 s | – |
| encode JPEG XL (quality 90) | **1.8 s** | – | – | – | – | – | 2.0 s | – |
| encode JPEG XL (lossless) | **703 ms** | – | – | – | – | – | 384 ms | – |
| encode animated GIF | **212 ms** | – | – | – | – | 960 ms | – | – |
| encode animated WebP (q 80) | **885 ms** | – | – | – | – | 668 ms | – | – |
| resize to half | **10 ms** | 18 ms | 59 ms | 61 ms | 45 ms | 7.9 ms | – | 2.2 ms |
| resize to half, bicubic | **35 ms** | 77 ms | 244 ms | – | 66 ms | 8.9 ms | – | – |
| thumbnail (cover 400×400) | **15 ms** | 25 ms | – | 38 ms | – | 4.6 ms | – | 0.86 ms |
| crop | **1.5 ms** | 1.6 ms | 12 ms | 10.0 ms | 4.3 ms | 0.81 ms | – | 0.35 ms |
| rotate by 30° | **41 ms** | 322 ms | 621 ms | 470 ms | 204 ms | 36 ms | – | 13 ms |
| rotate by 90° | **11 ms** | 40 ms | 18 ms | 209 ms | 137 ms | 4.3 ms | – | 11 ms |
| flip | **2.3 ms** | 71 ms | 9.7 ms | 118 ms | 17 ms | 3.8 ms | – | 6.2 ms |
| blur (radius 5) | **56 ms** | 615 ms | 568 ms | – | 146 ms | 14 ms | – | 16 ms |
| sharpen | **228 ms** | – | – | – | 110 ms | 167 ms | – | – |
| composite an overlay | **2.1 ms** | 19 ms | 8.3 ms | – | 5.4 ms | 4.6 ms | – | 1.1 ms |
| greyscale | **6.2 ms** | 91 ms | 13 ms | – | 5.6 ms | 21 ms | – | 4.2 ms |
| brightness and contrast | **12 ms** | 231 ms | – | – | 22 ms | 12 ms | – | 16 ms |
| render text | **0.56 ms** | – | – | – | – | 0.47 ms | – | 0.22 ms |
| render SVG | **147 ms** | – | – | – | – | 35 ms | – | 8.0 ms |
| thumbnail, keeping HDR | **177 ms** | – | – | – | – | 129 ms | – | – |

Encoded sizes:

| | **ImageScript** | **Jimp** | **image-js** | **PureJsImage** | **Photon** | **sharp** | **jsquash** | **@napi-rs/canvas** |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| photo PNG | 2.0 MB | 2.3 MB | 2.8 MB | 2.1 MB | 2.8 MB | 2.8 MB | – | 2.1 MB |
| photo JPEG | 218 kB, 40.6 dB | 217 kB, 40.6 dB | 260 kB, 40.9 dB | 222 kB, 40.5 dB | 257 kB, 40.4 dB | 218 kB, 40.6 dB | – | 218 kB, 40.6 dB |
| photo WebP | 1.2 MB | – | – | 2.1 MB | 1.7 MB | 1.2 MB | – | 1.4 MB |
| graphic PNG | 795 kB | 1.7 MB | 736 kB | 811 kB | 2.2 MB | 718 kB | – | 1.0 MB |
| graphic JPEG | 275 kB, 37.3 dB | 275 kB, 37.3 dB | 315 kB, 37.4 dB | 286 kB, 37.3 dB | 314 kB, 37.4 dB | 275 kB, 37.3 dB | – | 276 kB, 37.3 dB |
| graphic WebP | 277 kB | – | – | 758 kB | 856 kB | 239 kB | – | 631 kB |
| animation GIF | 825 kB, identical pixels | – | – | – | – | 720 kB, 45.6 dB | – | – |
| photo AVIF | 93 kB, 40.9 dB | – | – | 992 kB, 32.7 dB | – | 91 kB, 40.6 dB | 80 kB, 40.2 dB | – |
| photo JPEG XL | 245 kB, 44.5 dB | – | – | – | – | – | 227 kB, 44 dB | – |
| graphic AVIF | 147 kB, 41 dB | – | – | 709 kB, 38.5 dB | – | 114 kB, 38.7 dB | 136 kB, 40.5 dB | – |
| graphic JPEG XL | 230 kB, 43.4 dB | – | – | – | – | – | 193 kB, 41.8 dB | – |
| photo WebP lossy | 123 kB, 40 dB | – | – | 153 kB, 38.6 dB | – | 118 kB, 40.4 dB | – | 118 kB, 40.4 dB |
| photo JPEG XL lossless | 1.2 MB | – | – | – | – | – | 1.2 MB | – |
| graphic WebP lossy | 241 kB, 38.4 dB | – | – | 301 kB, 38 dB | – | 233 kB, 39 dB | – | 234 kB, 39 dB |
| graphic JPEG XL lossless | 662 kB | – | – | – | – | – | 666 kB | – |
| animation WebP | 529 kB, 33.6 dB | – | – | – | – | 683 kB, 33.1 dB | – | – |

| | **ImageScript** | **Jimp** | **image-js** | **PureJsImage** | **Photon** | **sharp** | **jsquash** | **@napi-rs/canvas** |
|---|---|---|---|---|---|---|---|---|
| kind | JavaScript | JavaScript | JavaScript | JavaScript | WebAssembly | native (libvips) | WebAssembly | native (Skia) |
| package | `imagescript@4.1.0` | `jimp@2.2.0` | `image-js@1.7.1` | `purejsimage@0.18.0` | `@silvia-odwyer/photon-node@0.3.4` | `sharp@0.35.5` | `@jsquash/avif@2.1.1 @jsquash/jxl@1.3.0` | `@napi-rs/canvas@1.2.1` |
| install size | 2.7 MB | 35.8 MB | 47.9 MB | 9.0 MB | 2.3 MB | 20.3 MB | 14.2 MB | 36.1 MB |
| packages | 1 | 72 | 55 | 1 | 1 | 6 | 3 | 2 |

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
