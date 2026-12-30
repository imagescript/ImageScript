# Changelog

## 4.6.0

### New

- SVG style sheets support custom properties (`var()` with fallbacks), `@media` (the image's size and orientation, media types, light colors) and the selectors `:root`, `:empty`, `:not()`, `:is()`, `:where()` and the `:nth-child()` and `:nth-of-type()` families

### Fixes

- JPEG XL animations with many frames of no duration decode again, as `cjxl` makes them from GIFs with delays of 0: they threw a `LimitError` since 4.5.0. Frames that are never seen are skipped
- Lossy `encodeJXL` keeps colors that alternate at every pixel, which were blurred into one
- AVIFs whose crop isn't on whole pixels decode, with the crop rounded to them, instead of throwing. `ImageType.info` gives the size of the decoded image for them, and throws for an invalid crop
- SVG elements whose `filter`, `clip-path` or `mask` refers to an element of another kind, or to a missing filter, are drawn instead of left out, like in browsers
- A `<switch>` with a `foreignObject` in an SVG draws its fallback, such as the labels of draw.io diagrams
- `pathLength` scales the dashes of strokes in SVGs, as donut charts use it
- Some SVGs that threw a `LimitError` render, such as 200 small elements that share a mask of the image's size: the limits count the pixels that layers, masks and clip paths really take
- PNGs that give their color space in a cICP chunk or by their gamma (gAMA, cHRM) are converted to sRGB when decoded, like in browsers: linear and Display P3 PNGs without an ICC profile came out in the wrong colors, and were saved that way. `applyColorProfile: false` keeps the stored values
- `resize` with `mode: 'bicubic'` keeps the colors at the edges of transparent areas, where opaque pixels came out up to about 10% too bright
- `encodePNG` and `encodeAPNG` with `colors` keep an entry for opaque pixels when most pixels are translucent, and use all the entries: images with few or similar colors got only a part of them, and lost colors that would have fit
- `recolor(image)` works when both images are views of the same memory
- Hinted TrueType glyphs match FreeType 2.15, and no longer depend on the glyphs rendered before them. Small text can change by a few edge pixels, dots on letters by up to 2 pixels in some fonts, and some ligatures are no longer far too wide (`ĳ` in DejaVu Serif)

### Performance

- SVGs with many small groups that have opacity, blend modes, clip paths or masks, and with many symbols or markers, render several times faster and with less memory: their layers are as large as what is painted in them, not as the image (200 masked elements at 1920x1080: 3.4 to 0.2 s). The pixels are unchanged
- SVGs with much text render 15 to 30% faster. The pixels are unchanged
- Lossy `encodeJXL` makes much smaller files of screenshots, by about 35% at the same visual quality: repeated text and symbols are stored once at the default effort too, and the block types for sharp edges are chosen, which almost never happened before. They take 8 to 18% more CPU time. Photos are about as large as before at the same visual quality, and up to 5% larger at the same `quality`
- `encodeAVIF` with `effort: 0` makes smaller files at the same quality, by about 5% for photos and 15% for graphics, and takes 10 to 20% less CPU time for most images
- `encodeAVIF` takes 8 to 25% less CPU time at the default effort and about 7% less at `effort: 2`. The files are unchanged
- Lossless `encodeWebP` takes about 20% less CPU time for photos and about 15% less for large graphics at the default effort, and makes smaller files of some pages and graphics (a page with text 47%, on average 1 to 2%): it compares ways to code the image on parts of it, instead of only estimating them. Files of photos are about as large as before
- Lossy WebPs decode 10 to 20% faster. The pixels are unchanged
- JPEG XLs with upsampled frames decode faster, above all flat ones, and very wide ones take much less memory. The pixels are unchanged

## 4.5.1

### Performance

- AVIF decoding is about 15% faster at high qualities, about 20% for lossless images and 3 to 8% at common web qualities: a block's coefficients are read in one loop with the range decoder's state in local variables, their positions and contexts from a table. The pixels are unchanged
- `encodeAVIF` is 7 to 9% faster at the default effort: the search for the CDEF strengths computes the errors of all candidates in one pass, instead of filtering the image once for each. The files are unchanged
- Large JPEGs decode about 10% faster with `sizeHint`, and 3 to 5% faster at full size and high qualities: one table lookup gives a coefficient's run and its value. The pixels are unchanged
- Resizing screenshots and diagrams is mostly 10 to 40% faster: output rows made from the same source rows are computed once and copied. Photos take as long as before, and the pixels are unchanged

## 4.5.0

### New

- `sizeHint` works for lossy JPEG XLs too: they decode straight to 1/2, 1/4 or 1/8 of their size, close to the averages of the full image's pixels (a 12 megapixel photo on one thread takes about a third of the time at 1/2 and a tenth at 1/8, with a third to a quarter of the memory). Lossless and animated ones decode at their full size
- Text rendering reads fonts with CFF2 outlines, the variable OpenType fonts (`.otf`) such as Source Sans 3, Source Serif 4 and Source Han Sans: in `renderText` with its `variations` option and in SVGs, where they threw an error or were left out before. The outlines and advances match HarfBuzz's

### Security

- An SVG of 3 KB could block `Image.renderSVG` for seconds: an `@font-face` with an unclosed `url(` followed by white space took cubic time (GHSA-4qw5-vxpg-6hf5, reported by F1Security Team HLML)
- Other small files that made ImageScript hang or run out of memory end quickly now. They render or decode, are refused as damaged, or throw a `LimitError`:
  - SVGs: selectors, namespaces, nested `<use>`, style sheets and gradients with many entries, and compressed SVGs embedded in them
  - Fonts, in `renderText` and in SVGs: subroutines, composite glyphs, color glyphs and variation data
  - JPEG XL: frames larger than `maxPixels`, frames that aren't shown, splines and patches
  - TIFF, WebP, AVIF, PNG and JPEG: parts of a file that are used many times, frames and tiles of another size than declared, and very many scans

  Some unusual files are refused that were read before: WebPs whose image data has another size than the file says, TIFFs with JPEG strips much larger than declared, and JPEG XLs with more than 64 hidden layers of the full size. A JPEG XL with more than 8 channels counts as more pixels for `maxPixels`

### Fixes

- `scale()` of images, frames and animations no longer loses a pixel to floating point error: 100 pixels scaled by 0.29 are 29 pixels, not 28, and by 1.15 they are 115, not 114
- `Image.renderText` draws a tab as a space instead of the font's missing-glyph box
- `Image.renderText` wraps lines by their visible width, as the width of text without a `width` is measured: text given its own width stays on its lines instead of breaking into one more. At other widths, a line can hold a word more where it fits, or one less where its last letter was cut off at the edge
- TIFFs with JPEG compression decode correctly when they have separate planes (only the first one was read, as gray), alpha or other extra samples (RGBA was read as CMYK) or inverted gray (WhiteIsZero)
- Palette TIFFs whose color map holds 8-bit values no longer decode to black
- SVGs: `drop-shadow()` takes colors like `rgb(0, 0, 255)` (the whole filter was left out), `initial`, `unset` and `revert` work for fills, colors, opacities and the other properties, `hsl()` hues can be in `turn`, `grad` and `rad`, and CSS keywords are read in any letter case (`currentcolor`, `NONE`)

## 4.4.2

### Fixes

- SVG: gradients evaluate their stops exactly instead of from 1024 samples, so a stripe between two hard color stops is as wide as its offsets say on long gradients: one narrower than a sample was lost, others were up to a pixel too wide. Other gradients change by at most one level (#97)

## 4.4.1

### Fixes

- SVG: a group whose content is drawn with `<use>` was hidden completely by a mask with its default region, and clipped or masked wrongly with `objectBoundingBox` units: its bounding box left out the content of its uses (and counted definitions inside it, like a `<defs>`)

## 4.4.0

### New

- `ImageType.info(data)` reads an image's format, size and frame count from its headers, without decoding its pixels (microseconds instead of the milliseconds to seconds of a decode): to check an upload's size before decoding it, or to lay out images before they're loaded. The size is the one `Image.decode` returns, with the saved orientation applied, and `frameCount` is the number of frames `Animation.decode` returns. It's `null` for data that isn't an image ImageScript reads, like `ImageType.getType`
- `Image.decode`, `Animation.decode` and `decode` take `sizeHint: { width, height }`, the size the image is needed at: a JPEG decodes straight to 1/2, 1/4 or 1/8 of its size, the smallest of those that is still at least that large, for thumbnails and previews. The pixels are the same as libjpeg-turbo's `djpeg -scale` writes. A 400 px wide thumbnail of a 12 or 18 megapixel photo (decoded with the hint, then resized) takes 114 to 119 instead of 393 to 530 ms, with 79 to 98 instead of 213 to 232 MB of memory at the peak. Other formats decode at their full size
- JPEGs, WebPs and PNGs whose Exif data has no orientation tag (or that have no Exif data) are rotated as the `tiff:Orientation` of their XMP packet says. An Exif orientation tag still wins, even when it is 1. AVIF keeps using its `irot` and `imir` properties only (#93)

### Performance

- `encodePNG` is about 19% faster under Node.js, Bun and Deno: node:zlib writes the compressed data in chunks of up to 1 MiB instead of 16 KiB that it copies together afterwards (a 1920x1080 photo: 64.6 to 52.9 ms). PNG and TIFF decoding inflate straight into a buffer of the expected size (about 3-4% faster). The bytes are unchanged
- AVIF decoding is 14-24% faster for images that use loop restoration (a 1920x1080 10-bit photo: 254 to 194 ms): the Wiener filter uses its symmetry, the self-guided filter's box sums slide along the rows and columns instead of being added up anew for every sample, the buffers are reused between restoration units, and CDEF skips blocks whose samples are all the same. The pixels are unchanged
- Photos with an Exif orientation that turns them (5-8) decode up to 8% faster, and `rotate(90)`/`rotate(270)` are up to 10% faster: the pixels are turned in tiles that stay in the CPU cache, without a branch per pixel. The pixels are unchanged

### Fixes

- A JPEG's orientation comes from its first Exif block only: a later one no longer overrides an orientation of 1, or a first block without the tag (#94)

## 4.3.0

### New

- `encodeJPEG` takes `quantization: 'mozjpeg'`, mozjpeg's table 3 (the table it uses by default), next to `'standard'` and `'flat'`. The files are byte for byte the same as libjpeg-turbo's `cjpeg` writes with those tables; they are not byte for byte the same as mozjpeg's own output (see the option's docs)
- `encodeJPEG` takes `deringing: true` (off by default), mozjpeg's overshoot deringing: the ringing around clipped white, in text and line art, is softened. The scans match mozjpeg's own output with the same tables and no trellis

## 4.2.2

### Fixes

- WOFF fonts whose tables declare a huge uncompressed length could make rendering allocate memory without limit
  (`renderText`, and SVG `@font-face`). The tables of one font now share a budget of 128 MiB, and a table that doesn't
  decompress to its declared length is a damaged font.

## 4.2.1

### Performance

- 8- and 16-bit gray and RGB TIFFs in strips decode up to twice as fast: each strip is converted to RGBA straight from its data instead of being copied into one buffer first, and uncompressed strips aren't copied at all (a 4000x3000 uncompressed RGB image: 70 to 37 ms)
- 8-bit RGBA PNGs decode about 9% faster and with a copy of the pixels less at the peak: the rows unfiltered in place are kept as the pixels instead of being copied (a 4000x3000 image: 228 to 207 ms, 48 MB less)
- PNG and APNG encoding is 8 to 9% faster for images of 2 MiB of data and more under Node.js, Bun and Deno: their rows are filtered while the piece before is compressed, and the paeth filter keeps its neighbors in variables (a 2400x2400 photo: 170 to 156 ms)
- `encodeJPEG` of images with translucent pixels is about 5% faster: the blend onto the background is worked out once per alpha value instead of once per pixel (a 1200x480 logo: 12.1 to 11.5 ms)
- GIF encoding is up to 20% faster, and frames of a few thousand pixels several times faster: the LZW dictionary (2 MB) is made once and only the entries a frame set are cleared again, instead of zeroing all of it for every frame (the 101 frames of 300x300 of the benchmark animation: 140 to 114 ms; 80 frames of 64x48: 26 to 5 ms)

## 4.2.0

### New

- `Animation.encodeWebP({ threads })` and `webpEncoder` encode lossy and lossless frames several at a time: the calling thread and up to `threads - 1` workers (by default the available processors, up to 8), also on browser pages that aren't cross-origin isolated. The file is the same for any number of threads. The 101 frames of the benchmark's 300x300 animation encode in 397 instead of 616 ms lossy on 12 processors and 511 instead of 615 ms on 4, and as fast as before on 2; lossless 597 instead of 1155 ms (a single run, workers starting cold). `encodeWebP` adds a worker per half megapixel of frames; `webpEncoder` starts its first once encoding has taken about 0.15 seconds

## 4.1.0

### New

- `encodeJPEG({ progressive: true })` writes a progressive JPEG: browsers show the whole picture blurry first and sharpen it while the file loads, and the file is about 3% smaller for photos with the same pixels (a fixed set of scans from the ones mozjpeg tries, each with Huffman tables made for it). Encoding takes 1.1 to 1.3 times as long (a 2400x1600 photo at quality 80: 75 to 95 ms)
- `encodeJPEG({ quantization: 'flat' })` keeps edges and text clearer with fewer visible artifacts: it uses the same quantization step for every frequency instead of the JPEG standard's tables. At the same PSNR the files were 3 to 30% smaller in a test of photos and a screenshot; at the same SSIM they ranged from 21% smaller to 15% larger. They are larger at the same `quality`, so lower that until the size matches (by about 15 to 25 around quality 60 for photos). The default stays `'standard'`, and its files don't change
- `encodePNG({ threads })` and `encodeAPNG({ threads })` (and `apngEncoder`) limit how many pieces of a large image are compressed at the same time. The file is the same for any number; `threads: 1` keeps a busy process's other threads free
- `encodePNG({ colors })` and `encodeAPNG({ colors })` (and `apngEncoder`) write a palette PNG of at most `colors` (2-256) entries, each with its own transparency, so soft edges and shadows stay soft. A photo with a feathered cutout goes from 1.5 MB to about 170 kB (with `dither: 'none'`). `dither` and `ditherStrength` work as in `encodeGIF`. An image with no more colors keeps them, and gets the same file as before. APNG frames share one palette

### Fixes

- Ordered dithering (`dither: 'ordered'` in `encodeGIF` and `quantize()`) gives the same pixels on every runtime: for some palette sizes, Bun's results differed from Node's and Deno's by a few pixels, from a cube root that JavaScriptCore rounds differently. The pixels of those palette sizes change slightly on Node and Deno

## 4.0.1

### Performance

- TIFF decoding is 1.5 to 4.5 times faster for 8- and 16-bit gray and RGB images, with or without alpha: their samples are converted to RGBA a row at a time instead of one sample at a time (a 4000x2667 RGB image: 136 to 45 ms uncompressed, 311 to 154 ms with deflate and a predictor; 16-bit RGB 325 to 71 ms)
- LZW-compressed TIFFs decode about 15% faster: each code copies its bytes from where its string was written before, instead of following a chain of table entries back to front (a 4000x2667 RGB image: 339 to 297 ms)
- Baseline JPEGs decode 8 to 15% faster: their entropy-coded data is read with the bit reader in local variables, a run of MCUs at a time (a 6000x4000 photo: 838 to 727 ms; 2400x1600: 76 to 67 ms)
- JPEGs with 4:2:0 or 4:2:2 chroma subsampling decode another 5 to 7% faster: the chroma is upsampled in the same loop that converts the pixels to RGB
- Progressive JPEGs decode 1.2 to 1.5 times faster: their AC scans are read with the bit reader in local variables too, and refinement scans stop at each block's last nonzero coefficient instead of going through the zeros after it (a 6000x4000 photo: 1529 to 1250 ms; 2400x1600: 116 to 78 ms)
- Lossy WebP decodes 3 to 14% faster (more at higher qualities): the coefficients are read with the boolean decoder's state in local variables, like libwebp does
- Encoding opaque truecolor PNGs is 4 to 8% faster: once only the opacity of the remaining pixels is unknown, their alpha is checked a word at a time
- Lossless WebP decodes 18 to 29% faster: the pixels are read with the bit reader's state in local variables, as libwebp does, the predictors restore pixels in loops of their own, and the color transform unpacks its multipliers once per block
- Palette and grayscale PNGs (up to 8 bits) decode 1.2 to 1.7 times faster: each pixel is copied from a table as a 32-bit word
- `composite()` is up to 1.5 times faster for opaque sources: their pixels are copied as 32-bit words
- `quantize()` is up to 2.3 times faster without dithering, 1.4 times with `'ordered'` and 1.2 times with `'atkinson'`: the nearest palette entry of each color and Bayer cell is remembered, the palette is searched in sorted arrays, and the spread errors aren't put in an array per pixel
- PNG encoding is 2 to 4 times faster for large images under Node.js and Bun: more than 2 MiB of image data is compressed in 1 MiB pieces on zlib's thread pool at the same time, the way pigz does (a 4000x2667 photo: 655 to 265 ms in Node.js, 601 to 157 ms in Bun). The files are a few bytes larger or smaller and no longer byte for byte the same as from 4.0.0; the pixels are

## 4.0.0

### Breaking changes

Upgrading from 3.x? Upgrade to the latest 3.x release first, fix the deprecation hints, then switch: the [migration guide](https://github.com/imagescript/ImageScript/blob/master/guides/Migrating%20to%204.0.md) covers the 3.x-to-4.0 API changes and the eighteen behavior changes that don't show up as deprecations or compile errors.

- **Methods that take options refuse anything else than an object**: a stray number, string, boolean, array or `null` as the options of `cropCircle()`, `Image.renderText()`, the encoders (`encodeWebP()`, `encodeAVIF()`, `encodeJXL()`, ...), `quantize()`, `transform()`, `dropShadow()`, `outline()`, the gradients, `Image.decode()`, the animation encoders, and `new GainMap()` throws a `TypeError` that names the working form (e.g. `cropCircle({ fit: 'cover' })`), so the 3.x calls that are gone like `cropCircle(true)` or `Image.renderText(font, 32, 'Hi')` fail instead of being ignored. Only the type of the argument is checked: a key that isn't an option is still ignored, so a typo like `{ maxWith: 300 }` isn't caught.

- **The mode constants are removed, modes are plain strings**: `Image.RESIZE_*`, `Image.SVG_MODE_*`, `Frame.DISPOSAL_*` and the `ResizeModes`, `SVGScaleModes` and `FrameDisposalModes` classes are gone. Resize modes are `'nearest-neighbor'`, `'bilinear'`, `'bicubic'` and `'area'` (the `ResizeMode` type), disposal modes `'any'`, `'keep'`, `'previous'` and `'background'` (`FrameDisposalMode`), and the SVG modes became options of `renderSVG()` (below). `Image.RESIZE_AUTO`/`ResizeModes.AUTO` is `image.resize({ width: 256 })`. The old values are no longer accepted either: `'RESIZE_BILINEAR'`, the numbers 1-3 for SVG scale modes and the numeric disposal ids 0-3.

- **`absolute` is removed from `opacity()`, `red()`, `green()`, `blue()`, `lightness()` and `saturation()`**: they only scale now, `image.red(0.5)` (and `AdjustOptions`, the type of their options, is removed). For a fixed color, use `image.recolor()`. In JavaScript a leftover `image.red(0.5, true)` scales the channel instead of setting it.

- **`Image.encode()` is removed**: use `image.encodePNG()`, which takes the same arguments.

- **`contain()` and `cover()` are removed** from `Image`, `Frame` and `Animation`: use `resize({ width, height, fit: 'contain' })` or `resize({ width, height, fit: 'cover' })`. `fit: 'contain'` also takes `background`; `ResizeFit` names the fit modes and `ContainOptions` is removed. 3.x's `contain()` maps to `'inside'`, and 3.x's padded `fit()` maps to `'contain'`.

- **The color helpers of `Image` are removed**: `Image.rgbaToColor()`, `Image.rgbToColor()`, `Image.hslaToColor()`, `Image.hslToColor()`, `Image.rgbaToHSLA()`, `Image.colorToRGBA()`, `Image.colorToRGB()` and `Image.gradient()` are now `Colors.fromRGBA()`, `Colors.fromRGB()`, `Colors.fromHSLA()`, `Colors.fromHSL()`, `Colors.toHSLA()`, `Colors.toRGBA()`, `Colors.toRGB()` and `Colors.gradient()`.

- **Iterating over an image, `iterateWithColors()` and `coordinates()` are removed**: `for (const [x, y] of image)`, `image.coordinates()` and `image.iterateWithColors()` are `image.pixels()`, which yields `[x, y, color]` for every pixel (`for (const [x, y] of image.pixels())`).

- **`PNGMetadata` is removed**: use `Metadata`, which the encoders that write metadata take. The type is the same.

- **The `max` argument of `cropCircle()` is removed**: `cropCircle(true, feathering)` and `cropCircle({ max: true })` are now `cropCircle({ fit: 'cover', feathering })`, and `cropCircle(false)` is `cropCircle()`, the default `fit: 'contain'`. The `size` option that 3.x added for it (and that 3.x's deprecation hint suggests) is `fit` too: `cropCircle({ size: 'cover' })` is `cropCircle({ fit: 'cover' })`, and `size` is ignored like any key that isn't an option.

- **The positional forms of `Image.renderText()` are removed**: `Image.renderText(font, size, text, color?, layout?, style?)` and `Image.renderText(font, size, text, options?)` are now `Image.renderText(text, { font, size, color, ...layout, ...style })`.

- **The deprecated animation encoder option types and `AnimationEncoder.frames` are removed**: `AnimationEncoderOptions`, `WebPAnimationEncoderOptions`, `GIFAnimationEncoderOptions` and `APNGAnimationEncoderOptions` are `AnimationEncodeOptions`, `WebPAnimationEncodeOptions`, `GIFAnimationEncodeOptions` and `APNGEncodeOptions`, each with `AnimationOptions` for the `loopCount`, and `encoder.frames` is `encoder.frameCount`.

- **The positional mode of `scale()` and `resize()` is removed**, on `Image`, `Frame` and `Animation`: `image.resize(width, height, 'area')` and `image.resize(width, height, ResizeModes.AREA)` are now `image.resize(width, height, { mode: 'area' })`, and `image.scale(0.5, { mode })` takes the mode in the same way. Other values in the position throw a `TypeError`, and `fast` goes in the same object.

- **The positional arguments of `composite()`, `rotate()`, `sharpen()`, `dominantColor()`, `roundCorners()`, `fisheye()`, `trim()` and `colorToAlpha()` are removed**: the values go in the options object, which is the only second argument now. `image.composite(logo, 10, 20, { opacity: 0.5 })` is `image.composite(logo, { x: 10, y: 20, opacity: 0.5 })`, `image.sharpen(2, 3)` is `image.sharpen({ amount: 2, radius: 3 })`, `image.rotate(45, false)` is `image.rotate(-45, { expand: false })` (see the clockwise rotation below), `image.dominantColor(true, true, 15)` is `image.dominantColor({ ignoreBlack: true, ignoreWhite: true, threshold: 15 })`, `image.roundCorners(8)` is `image.roundCorners({ radius: 8 })` and `image.fisheye(3)` is `image.fisheye({ strength: 3 })`. `trim(color, options)` and `colorToAlpha(color, options)` take the color as `color` in the options (`trim({ color, tolerance })`, `colorToAlpha({ color, transparencyThreshold })`), and `Frame.trim()` works the same way. A value in the old position throws a `TypeError`.

- **The positional arguments of the encoders are removed**: `encodePNG(compression, metadata)` and `encodePNG(metadata)` are `encodePNG({ compression, metadata })`, `encodeJPEG(quality)` is `encodeJPEG({ quality })`, `Animation.encodeGIF(quality)` is `encodeGIF({ colors })` (see the GIF options below) and `Animation.encodeAPNG(compression)` is `encodeAPNG({ compression })`, and `GainMap.encode(quality)` is `encodeJPEG({ quality })`. For example, `image.encodePNG(1, { author })` is `image.encodePNG({ compression: 1, metadata: { author } })`; the metadata alone, `image.encodePNG({ author })`, is ignored now.

- **The positional arguments of `Image.renderSVG()` are removed**: `Image.renderSVG(svg, 512, 'width')` is `Image.renderSVG(svg, { width: 512 })` (see below), next to the `fonts` and `images` options.

- **The positional arguments of `new Frame()`, `Frame.from()` and `new Animation()` are removed, and `Animation.decode()` takes no flag**: `new Frame(width, height, duration, xOffset, yOffset, disposalMode)` is `new Frame(new Image(width, height), { duration, xOffset, yOffset, disposalMode })`, `Frame.from(image, duration, xOffset, yOffset, disposalMode)` is `new Frame(image.clone(), { duration, xOffset, yOffset, disposalMode })` (see the frames below), `new Animation(frames, loopCount)` is `new Animation(frames, { loopCount })`, and `Animation.decode(data, true)` is `Animation.decode(data)`, or `Image.decode(data)` for the first frame only.

- **`Image.decode()` returns the first frame of an animation**: a GIF or an animated WebP, which threw in 3.x, is an `Image` of its first frame, composed onto the canvas as `Animation.decode()` composes it, and decoding stops after that frame, so it is fast on long animations. Animated JPEG XLs and AVIF sequences were already their first frame. An APNG is still its default image, what viewers without APNG support show. Use `Animation.decode()` for all the frames.

- **`decode()` follows animation markers as well as frame count**: files with multiple frames or an explicit animation marker return an `Animation`, including one-frame APNGs and animated WebPs; a static image or an unmarked one-frame GIF returns an `Image`. A one-frame animation keeps its timing and loop metadata. `Image.decode()` still returns only an `Image` of the first frame.

- **The `GIF` class is removed**: `new GIF(frames, loopCount)` is `new Animation(frames, { loopCount })`, `GIF.decode(data)` is `Animation.decode(data)` and `gif.encode(quality)` is `animation.encodeGIF({ colors })`. `Animation` decodes and encodes GIFs the same way it does APNGs and WebPs.

- **`Animation` holds its frames instead of extending `Array`**: `animation.frames` is a frozen snapshot; the `Frame` objects remain mutable. To change the list, assign a new array (the setter copies it). `animation[0]`, `animation.push(frame)` and `animation.map(...)` become `animation.frames[0]`, `animation.frames = [...animation.frames, frame]` and `animation.frames.map(...)`. `animation.slice(start, end)` is `new Animation(animation.frames.slice(start, end), { loopCount: animation.loopCount })`. `for (const frame of animation)`, `animation.length` and the methods of `Animation` work as before, and `Array.isArray(animation)` is `false`.

- **Loop counts are `Infinity` (forever, the default) or an integer from 0**: `loopCount: -1` is `loopCount: Infinity`, and the encoders and the decoded animations use `Infinity` where they used `-1`. `-1` now throws a `RangeError` like the other negative numbers, `NaN` and fractions do, and numeric strings, `null` and booleans throw a `TypeError`. The check applies to `new Animation(frames, { loopCount })`, `animation.loopCount = ...` (which leaves the count as it was when it throws) and the encoders (`Animation.gifEncoder()`, `webpEncoder()` and `apngEncoder()`). Finite counts are the same as before: `loopCount: 2` still plays three times.

- **Text alignments only take the values of their own axis**: `horizontalAlign` takes `'left'`, `'center'` or `'right'` and `verticalAlign` takes `'top'`, `'middle'` or `'bottom'`. 3.x accepted the other axis' values in either field, which now throws a `TypeError`: `verticalAlign: 'right'` is `horizontalAlign: 'right'`.

- **`decode()` takes options only**: `decode(data, true)` is `Image.decode(data)` for the first frame, and a boolean throws a `TypeError` that names the options form.

- **`resize()` needs a height in the positional form**: `image.resize(100)` throws a `TypeError`; `resize({ width: 100 })` keeps the aspect ratio. The positional form takes both sides as finite numbers, `Image`, `Frame` and `Animation` alike.

- **Loop counts a format can't store throw a `RangeError`**: a GIF stores up to 65535 loops, a WebP up to 65534 and an APNG up to 2147483646 (2^31 - 2). A larger count used to wrap around silently (65536 as a GIF was forever). The encoders and the streaming encoders refuse it before encoding; `Infinity` is always fine.

- **Removed and narrowed exported types**: `TextOptions` is `RenderTextOptions`, `FrameDisposalModeId` is removed (`FrameDisposalMode` has the names), `AdjustOptions` is removed with `absolute`, `PNGMetadata` is `Metadata`, and `AnimationEncoderOptions`, `WebPAnimationEncoderOptions`, `GIFAnimationEncoderOptions` and `APNGAnimationEncoderOptions` are `AnimationEncodeOptions`, `WebPAnimationEncodeOptions`, `GIFAnimationEncodeOptions` and `APNGEncodeOptions`. `ResizeMode` is narrowed to the lower-case names (`'area'`, ...), `ContainOptions` is removed, and `SVGScaleMode` is removed.

- **Fixed-length tuple types**: `Image`, `Frame` and `Animation.transform()` take `AffineTransform` (exactly six values); gain-map channel options and setters take a scalar or a three-value tuple (`GainMapChannelValues`), not an arbitrary `number[]`.

- **Hues are in degrees**: `Colors.fromHSL()`, `Colors.fromHSLA()` and `Colors.toHSLA()` take and return the hue in degrees (0-360, like CSS' `hsl()` and `hueShift()`) instead of 0-1.

- **`drawBox()` and `drawCircle()` are removed**: `image.composite(new Image(w, h).fill(color), { x, y })` draws a box, with `.cropCircle()` a circle. Compositing blends a translucent color over the image, where `drawBox()` replaced the pixels.

- **`renderSVG()` takes `width`, `height` or `scale`**: `{ size: 512, mode: 'width' }` is `{ width: 512 }`, `{ size: 2 }` is `{ scale: 2 }`; `SVGScaleModes` and `SVGScaleMode` are removed. More than one of them throws a `TypeError`.

- **`rotate()` turns clockwise**, like CSS' `rotate()` (3.x turned counterclockwise): negate the angle for the old result. Its `fast` option is removed (the bilinear sampling is always the 8-bit one that `fast: true` was, with the same pixels) and `mode` (`'nearest-neighbor'`, `'bilinear'` or `'bicubic'`) picks the sampling like `transform()`'s.

- **`dominantColor()` counts colors in a histogram, and its `threshold` is in channel values**: the colors are counted in 16 levels per channel (like sharp's `dominant`) and the average of the fullest bin is returned, instead of the average of the largest of 8 median cut clusters, so the result is a color the image has and not a mix of two hues; it can differ from 3.x's. The `threshold` is 0-256 instead of steps of 4 (0-64): the default `60` is 3.x's `15`; multiply a threshold you give by 4.

- **`renderText()` takes the image's `width` and `height`**: `maxWidth` and `maxHeight` are `width` and `height`, which also set the image's size: lines wrap to the width (inside the outline), lines that don't fit the height are left out, and `horizontalAlign` and `verticalAlign` place the text in that box. Without them, the image is as large as the text, as before. `wrapHardBreaks` is removed: remove the line breaks from the text instead. An old `maxWidth` is ignored, so the text doesn't wrap: search for it. `0` no longer means no limit (it throws).

- **Right-to-left text is aligned to the right by default**: `horizontalAlign` defaults to the start of each paragraph's direction (like CSS' `text-align: start`), so Arabic, Hebrew and other right-to-left paragraphs are aligned to the right and left-to-right ones to the left, where 3.x aligned everything to the left. Pass `horizontalAlign: 'left'` for the old placement.

- **The `fast` option of `resize()` and `scale()` is removed**, on `Image`, `Frame` and `Animation`: resizing always works like its default (`fast: true`); `{ fast: false }` is ignored. The precise path took 15-25% longer for opaque images, for results at most a step or two closer.

- **`encodeJPEG()` composites transparent pixels onto a background**, black by default (`background` sets the color), instead of dropping the alpha and showing the stored color. Opaque images encode as before.

- **`Frame` holds an image instead of extending `Image`**: `frame.image` is the image, `new Frame(image, options)` takes it (without a copy), and `Frame.from()` is removed. `resize()` (including its `'contain'` and `'cover'` fit modes), `scale()`, `crop()`, `trim()`, `rotate()`, `transform()`, `dropShadow()` and `outline()` stay on the frame and move its offsets so it stays in place; everything else is `frame.image.blur(2)` and the like. `frame.crop()` and `frame.rotate()` now move the offsets too (3.x kept them), and the offsets can become negative where 3.x stopped the growth at 0.

- **GIF palettes take a color count**: the `quality` of `Animation.encodeGIF()` and `Animation.gifEncoder()` is `colors` (2-256, default 256, which `quality` 90 and above gave), with the new `dither` and `ditherStrength`. Their options type is `GIFAnimationEncodeOptions`; `GIFEncodeOptions` is now the options of `Image.encodeGIF()`.

- **`quantize()` dithers by default**: Floyd-Steinberg at a strength of `0.85`, like the GIF encoders (3.x: no dithering, and a strength of `1` when dithering). `dither: 'none'` gives the old default.

- **Removed**: `getRGBAAt()` (use `Colors.toRGBA(image.getPixelAt(x, y))`).

- **Renamed types**: `FrameDisposalModeName` is `FrameDisposalMode`, `SVGOptions` is `RenderSVGOptions` (like `RenderTextOptions`) and `TextStyle` is `TextStyleOptions` (like `TextLayoutOptions`). They are types only, nothing changes at runtime.

- **Renamed**: `greyscale()` is `grayscale()` (American spelling throughout), the `fonts` option of `renderSVG()` is `font` (like `renderText()`'s), `GainMap.encode()` is `GainMap.encodeJPEG()` (named for the format it writes), `region()` is `extract()`, the `resize` option of `rotate()` is `expand` (like `transform()`, `outline()` and `dropShadow()`), `GainMap`'s `gainMapMin` and `gainMapMax` (properties and options) are `min` and `max`, and the parameters of `setPixelAt()`, `lightness()`, `saturation()` and `opacity()` are `color` and `factor`.

- **Fewer types and classes**: `TextLayout` isn't exported, `renderText()` takes the layout options with its other options (`{ font, size, width: 300 }`). `AnimationDecodeOptions` is `DecodeOptions`, which all decode functions take. `encodeTGA()` takes `TGAEncodeOptions`; `EncodeOptions` is the `metadata` that every encoder's options extend, and the `gainMap` option of the JPEG, AVIF and JPEG XL encoders is `boolean | GainMapEmbedOptions`.

- **Values are checked when they are set**: `frame.duration`, `frame.xOffset`, `frame.yOffset` and the parameters of a `GainMap` throw for invalid values (instead of failing in a later encode) and keep their value. A gain map's parameters lie within ±(2^31 - 1) and its gamma is 2^-31 or more, what JPEG, AVIF and JPEG XL store: beyond that they were written wrapped or as 0, and decoders dropped the map.

- **An animation has its own canvas size**: decoded animations keep the file's, `new Animation(frames, { width, height })` sets one (`AnimationCanvasOptions`), and `resize()` sets the new one. Without one it is the frames' extent, as before. Frames (or their parts) outside the canvas aren't encoded.

- **Values that were wrapped, clamped or ignored throw**: colors have to be integers from -2^31 to 2^32 - 1, also the ones a `fill()` function returns (they wrapped to 32 bits; negative ones, which bitwise operators return, keep working); pixel coordinates are truncated without wrapping at 2^32; `compression` is an integer 0-9 like `effort` (it was clamped); `Colors.fromRGBA()` and `fromHSLA()` components outside of 0-255 (0-1 for saturation, lightness and alpha) throw, they were clamped; frame durations that GIF, APNG or WebP can't store throw a `RangeError` like loop counts (they were cut; unchanged frames merged by the encoders are split at the limit); `frame.xOffset` and `frame.yOffset` are truncated to integers when set; `image.bitmap = view` throws a `TypeError` for a view that doesn't start at a multiple of 4 bytes (it was copied, so changes to the view were lost); `Colors.gradient()` throws for a `NaN` position with any number of stops; `encodeGIF()` of an animation without frames throws like the other encoders; the `quality` of `encodeJPEG()` is checked like the other formats' (0-100, it was clamped); `composite()` throws a `TypeError` for a source that isn't an `Image`.

- **Numbers have to be numbers**: a numeric string (`opacity('0.5')`, `quality: '50'`, `frame.duration = '40'`, `maxPixels: '100'`), `null` or a boolean where a number goes throws a `TypeError` naming the value. 3.x converted them in some methods and rejected them in others. `NaN` and the infinities are still a `RangeError`.
- **Values that did nothing useful throw**: `roundCorners({ radius })` below 0 (it was clamped to 0) and `fisheye({ strength })` of 0 or less (which left an empty image).
- **WebP at quality 100 is lossless**, like AVIF and JPEG XL: `encodeWebP({ quality: 100 })` wrote a lossy file in 3.x. Use `99` for the highest lossy quality
- **Gradients blend transparency premultiplied**, like CSS: `Colors.gradient()`, `Image.linearGradient()` and `radialGradient()` between a transparent and an opaque color no longer pass through a dark midpoint (transparent to red is `ff00007f` in the middle, was `7f00007f`). Gradients between opaque colors are unchanged.
- **Images use a copy of the gain map they are given**: `image.gainMap = map` copies it, so images that were given one map no longer change each other's by resizing or cropping.

- **Invalid choices throw a `TypeError` naming the valid ones**: the resize `mode` (an `Error`, thrown once resizing started, so `resize({ fit: 'cover' })` could move a frame's offsets before failing), `composite()`'s `mode`, `flip()`, `disposalMode` and `wrapStyle` (`RangeError`s; an empty or `null` `wrapStyle` was the default).

- **No creation time and no version in encoded files by default**: the encoders only write a creation time when `metadata.creationTime` is given, so the same image encodes to the same bytes on one runtime (PNG and APNG compress with the runtime's own zlib, whose output differs between Node.js, Deno, Bun and browsers), and the default software is `'ImageScript'` without the version. `creationTime: null` and `software: null` leave the field out.

- **Drawing an SVG image that can't be drawn throws**: an `href` that isn't a data URI or one of the `images`, an image that can't be decoded (with the decoding error as its `cause`), an unsupported data URI type or an embedded SVG that can't be read throw once they are drawn (images in `<defs>` or hidden ones don't); they drew nothing before. A font in the `font` option that can't be read throws too, like in `renderText()` (it was left out); damaged fonts that the SVG embeds with `@font-face` are still left out, as in browsers.

- **The encoders return `Promise<Uint8Array<ArrayBuffer>>`** instead of `Promise<Uint8Array>`, so `new Blob()`, `new Response()` and `crypto.subtle` take the output without a cast, also with the stricter DOM types of TypeScript 5.9 and newer. The type needs TypeScript 5.7 or newer.

### New

- `renderSVG()`'s fixed limits of work throw a `LimitError` like its options' limits (an `Error` in 3.x): elements drawn through `<use>` references, nested masks, clip paths, patterns, markers and filter images, and entity expansion. `LimitError` is a `RangeError`, so `catch` blocks that test for `Error` still catch them.
- `GainMap.decode(data, { maxPixels })` takes the limit of `Image.decode()`, and the `LimitError` that these limits throw is exported (with `name` `'LimitError'`).
- `rotate(angle, { expand: false })` keeps the image's size for quarter turns, too: the turned image is centered and what doesn't fit is cut off (they swapped width and height).
- `renderSVG()` throws for masks, clip paths, patterns, markers and filter images nested in each other so deeply that they would multiply (three per level took minutes at ten levels), and stops at 24 `feTurbulence` octaves, which are all that its output can hold. Shapes far outside the image no longer make rendering hang.
- `renderSVG({ maxLayerPixels })` limits the layers SVG rendering uses at once (groups with opacity, masks, filters, ...; 16 bytes per pixel each), so nested ones can't multiply the memory of a small SVG: default `4 * maxPixels`. `renderSVG({ maxImagePixels })` limits the raster images an SVG references together (default `maxPixels`; each was limited on its own before).
- `renderText({ maxPixels })`, default 16383², counting the outline, checked before anything is allocated.
- `Animation.clone()`, `Animation.crop()` and `Animation.flip()` (each frame mirrored, and its place on the canvas), and the `FlipDirection` type.
- `resize({ width, height, fit })` on images, frames and animations: `'inside'` fits without padding, `'contain'` pads, and `'cover'` crops while keeping the aspect ratio; `background` sets the bars for `'contain'`.
- `encodeJPEG()` accepts `subsampling: '4:4:4'` or `'4:2:0'`; the default stays 4:2:0 up to quality 90 and 4:4:4 above.
- `Colors.gradient()` takes an array of evenly spaced colors, like the `stops` of the gradient functions.
- `Animation.scale()`, `Animation.trim()`, `Animation.rotate()`, `Animation.transform()`, `Animation.dropShadow()` and `Animation.outline()`. `scale()` and `trim()` keep the frames; the others work on the composited animation (full canvas frames) and resize the canvas.
- `Frame.rotate()`, `Frame.transform()`, `Frame.dropShadow()` and `Frame.outline()`, which move the offsets like `Frame.resize()` and `Frame.crop()`.
- `Image.encodeGIF()` for single images, with `colors`, `dither` and `ditherStrength` (also on the animation encoders), and the `DitherMethod` and `DitherOptions` types that `quantize()` and the GIF encoders share. The option types of the animation encoders extend those of the format's still images (`APNGEncodeOptions` extends `PNGEncodeOptions`, `WebPAnimationEncodeOptions` extends `WebPEncodeOptions` without `threads`). `QuantizeOptions` is a union: TypeScript reports a call with both `colors` and `palette` (it throws at runtime).
- `RenderSVGOptions` is a union of the sizes (`width`, `height` or `scale`, TypeScript reports a call with more than one, which throws at runtime) and `SVGResourceOptions`, the limits, fonts and images.
- `renderSVG({ font })` takes a single font without an array, like `renderText()`.

### Fixes

- `renderSVG()` bounds the points paths are made of: an arc between far-apart ends is drawn with at most 64 curves a turn (a 139-byte path, `M 1e25 100 A 40 30 20 1 1 160 100`, stroked, ran the process out of memory), and the curves of arcs and the points of all paths, also of each copy drawn through `<use>`, count against 2^25 points plus 4 per pixel of the output in one render and 2^21 in one path. Reading path data and placing text along a `<textPath>` count, too, and SVGs embedded as images share the budget of the render they are in. More throw a `LimitError` (which a text's layout no longer takes for a damaged font). A path drawn through `<use>` is read once a render instead of once a copy.
- SVG text: the glyph outlines of all texts count against the render's points before they are made, 16 points a command (20 texts of 1,000 characters of a complex font ran the process out of memory), so very long texts need a larger output; many `<tspan>`s in one `<text>` take linear time (10,000 took 20 s); a `<textPath>` on a long path renders at a normal size; bitmap emoji (CBDT, sbix) are decoded once a render instead of once a draw (copies through `<use>` took minutes), at most 2048x2048 pixels each (larger ones aren't drawn, also in `renderText()`: one that said 16383x16383 ran the process out of memory), and counted before they are decoded, also damaged ones. `renderText()` counts the work of decoding and scaling its bitmap glyphs against 2^28 pixels plus 64 per pixel of the image (more throw a `LimitError`), keeps at most 2^22 pixels of scaled glyphs in a render and none after it (they were kept with the font: 1 GB a size), keeps rasters of outline and color glyphs with the font only up to 256 KB each, 4 MB a font and 8 text colors a glyph (62 letters at size 6000 kept 774 MB, a new color each render grew without end), counts the glyphs it rasterizes against the same work budget as bitmap glyphs (2000 huge glyphs without advance took 260 s), frees a size's rasters when its sizes are evicted, and keeps at most 64 instances of a variable font in `renderText()` (a new weight each render ran out of memory after 8000; `renderSVG()` keeps the instances of one render), and doesn't draw a glyph scaled to more than 4 times the image (a strike at ppem 1 made a 32768x32768 copy for a 10x10 image).
- `renderText()` takes linear time for many combining marks and lines (400,000 lines took minutes).
- Very long text (50,000 characters in SVG, 200,000 combining marks or lines in `renderText()`) no longer overflows the call stack or says the font is damaged.
- Binary data and dates of other realms (iframes, `node:vm`, Jest) are accepted; objects that only claim to be one by `Symbol.toStringTag` aren't, and a detached buffer throws a `TypeError` that says so.
- `encodeJPEG()` and `encodeWebP()` check the image's size before going over its pixels; `metadata.creationTime` of another type than a `Date`, a number or a string throws a `TypeError` (`true` was 1970).
- `Colors.gradient()` has the later stop's color at every hard edge (two stops at one position), like CSS, also inside the gradient and with 2 stops.
- `encodeJPEG()` of an image with transparency composites it onto the background row by row instead of copying the image first: the peak memory of a 6000x6000 image is 378 MB instead of 485 MB, the same as without transparency, and the file is the same (images with a gain map still take the copy).
- `encodeWebP({ optimize: false })` makes the same file as `webpEncoder()` for animations with frames WebP can't store as they are (stored as the canvas from the first such frame on, not all of them), and `Colors.gradient()` with 3 or more stops has its first and last stops' exact colors before and after them (a transparent end stop gave `0x00000000`) and takes 200,000 stops without overflowing the call stack.
- `resize({ fit: 'inside' })` throws for a box side below 1 pixel, like the other fits, instead of making a 1x1 image; `pixels()` goes over the pixels the image has when it's called, also when it's resized before the first value is taken.
- `Image.renderText()` checks `strokeColor` without a `strokeWidth` too (a wrong color passed until a stroke was set), and an animation encoder whose `finish()` found no frame can still be given frames.
- A `creationTime` with a year outside 1000-9999 throws a `RangeError` instead of being written wrapped (TGA) or without 4 digits (Exif).
- An SVG with an element of more than about 100,000 children renders (or throws a `LimitError`) instead of a bare `RangeError` from the call stack.
- A damaged CFF font (a real number in a DICT without its end, which ran the process out of memory within seconds, through `renderText()` and an SVG's `@font-face` alike) throws an `Error`; a CID-keyed one whose FDSelect names a missing private dict throws an `Error` instead of an internal `TypeError`.
- **Cut-off JPEG and lossy WebP files throw** like the other formats: a JPEG without any scan data, or whose scan ends before its last block, and a WebP whose image data (any chunk of it) ends before its size says. They decoded without an error, as gray or smeared images. A JPEG that only lacks its end marker still decodes.
- `Image.pixels()` yields the pixels the image had when the iteration started, where resizing the image meanwhile threw an error from the inside or stopped early.
- `Animation.decode()` gives a still image (PNG, JPEG XL, WebP, JPEG, ...) a frame of 100 ms, the `Frame` default, not 0 ms.
- `JSON.stringify()` and `console.log()` of an `Image`, `Frame` or `Animation` show their size (and duration), not every pixel; `new Colors()` throws.
- `image.composite(image, { x, y })` onto itself (or an image sharing its pixels) read pixels it had already overwritten, and differed from compositing a copy.
- `dominantColor({ threshold })` outside 0-256, `GainMap.encodeJPEG({ quality: 0 })` and a `metadata` that is not an object throw instead of being clamped or ignored.
- `Animation.resize()` changes a frame once when the animation lists the same `Frame` (or two frames share one `Image`) more than once, as a hold or a ping-pong does; each listing resized or moved it again before (`new Animation([f, f, f]).resize(50, 50)` made 13x13 frames).
- The animation encoders (`Animation.webpEncoder()`, `gifEncoder()` and `apngEncoder()`) cut frames to the canvas like `Animation.encode*()` does when `optimize` is `false`: a frame reaching over the edge lost the part it covered (GIF, WebP) or threw (APNG).
- `AnimationEncoder.add()` rejects its promise for invalid frames instead of throwing synchronously, so `encoder.add(frame).catch()` sees them.
- `Image.linearGradient()` and `radialGradient()` work with fractional sizes (`width / 2`, ...) at the truncated size of the image; they threw a `RangeError` because they wrote past the pixels.
- `scale()` keeps each side at least one pixel like `resize()`, where `new Image(7, 1).scale(0.5)` threw.
- A damaged JPEG XL whose blend refers to a channel that doesn't exist throws the decoding error instead of a `TypeError` from inside the decoder.
- The gain map's `hdrCapacityMin` and `hdrCapacityMax` are checked against each other when they are set (the old value stays): `map.hdrCapacityMax = -0.5` was accepted, and `clone()`, `image.gainMap = map` and the encoders then threw. The check between `min` and `max` still applies when the map is cloned or encoded, and names the values. A one-element array for a channel value (`max: [2]`) throws like other lengths that aren't 3 (it was read as a scalar).
- The encoders' `gainMap: { quality, scale }` is checked also for images without a gain map, `quality` 1-100 (0 was accepted), and `gainMap: 'yes'` throws a `TypeError`; `encodeWebP()` checks `alphaQuality` for lossless images too (101 was accepted, like `effort` already was checked).
- Boolean options take `true` or `false` only: `optimize: 'yes'`, `applyOrientation: 'no'`, `hinting`, `ignoreBlack`, `ignoreWhite`, `sharpYuv` (also for lossless images) and `expand`, and the decoders' `gainMap` throw a `TypeError` (a string was read as `true`).
- A value that isn't a number where one goes is a `TypeError` everywhere: `transform('matrix(...)')`, `colorMatrix()` without an argument, `features: { liga: 'on' }`, `variations: { weight: 'bold' }` and a `metadata` text field that isn't a string (`title: 123` was written as `'123'`) threw a `RangeError` or were accepted; `Image.linearGradient(w, h)` without options names the missing `stops` instead of failing in a destructuring. The same for `renderText({ width: '300' })`, a string among the values of `transform()` and `colorMatrix()`, the canvas size of the streaming encoders (`Animation.gifEncoder('64', 64)`), `transform({ origin: null })` (a raw "Cannot read properties of null"), frames that aren't an array (`new Animation(5)` said "not iterable") and binary data that isn't one; `Image.linearGradient(w, h, {})` without `stops` names them too, and error messages name an object or an array as such instead of `[object Object]`.
- `software: null` without other metadata writes no Exif block to JPEG, WebP, AVIF and JPEG XL files (an empty 22-byte one was written).
- PNG chunks with a bad checksum are skipped when they hold color or text metadata (cICP, iCCP, tEXt, ...), like libpng and browsers do; a bad checksum on the image's own chunks (IHDR, PLTE, IDAT, IEND and the APNG frames) still throws. Such files (in the pngrs and Pillow test suites) were refused.
- A JPEG scan with restart markers carries on after corrupt entropy data: the rest of the damaged interval decodes to empty blocks and the next marker resyncs the decoder, like libjpeg; without restart markers, corrupt data still throws. A Pillow test photo with 1.2 KB of garbage in one interval was refused.
- `encodeBMP()` of a fully transparent image decodes to transparent pixels (3.x made them opaque): the decoder took an alpha channel that is zero everywhere for an unused one, which is right for the implicit alpha of 32-bit icons, not for the alpha mask the file declares.
- A wrapped right-to-left paragraph with `horizontalAlign: 'left'` or `'center'` places its lines by their ink: the space at a wrap point sits at the visual left of a right-to-left line, which pushed the lines right by its width.
- `encodeJPEG()` writes an image whose pixels are all gray as a grayscale JPEG (one component, like `cjpeg -grayscale`), a few percent smaller and quicker for readers; it was written with three components.
- `renderSVG()` of an SVG with a `viewBox` and only one of `width` and `height` sizes the other side by the viewBox's aspect ratio, like browsers (`<svg viewBox="0 0 100 60" width="50">` is 50x30; it was 50x60 with the content letterboxed).
- `Animation.resize()` resizes frames that share one `Image` at different offsets to the size their edges give (they got the first one's width, so a frame could reach past the canvas), and throws for a width or height below one pixel instead of returning 1x1.
- The GIF encoders throw a `RangeError` for a canvas wider or higher than 65535 pixels (it was stored modulo 65536: 70000 became 4464), and all encoders for an animation without a canvas (every frame outside it), which WebP wrote as 16777216x16777216.
- `Animation.decode()` of a JPEG XL animation counts the pixels of all frames against `maxPixels`, like the other formats; a frame was counted alone.
- `resize({ fit: 'cover' })` and `fill()` leave an image (and its gain map) as it was when they throw: a `cover` that couldn't allocate its result had already changed the gain map, and a `fill()` function that threw halfway had written half the pixels.
- Animations that are cut off keep the frames that arrived whole and nothing else, and throw without a whole one: a GIF (it decoded a blank image when cut before its first frame, and returned the half-decoded last frame otherwise), an APNG (it showed the first frame only), a lossy WebP animation and a lossy JPEG XL animation (both returned a damaged last frame, the JPEG XL one also for frames of a single section).
- Numeric arguments that accepted values silently refuse them like the rest: `scale('2')`, a `null` option value (`composite({ opacity: null })`, `roundCorners({ radius: null })`, `fisheye({ strength: null })`, a frame's `duration` and offsets in the encoders' `add()`), `blur('2')` and the gain map's setters with a non-number are a `TypeError`. `cropCircle({ feathering })` outside 0-1 throws instead of being clamped, and `renderText({ size: 0 })` throws like a negative size (it returned a 1x1 image).
- Damaged files with a frame header cut short (JPEG), a BitsPerSample tag outside of the file (TIFF) or sizes that don't match their pixels (GIF, TGA, TIFF) are decoding errors, where they read missing bytes (`JPEG: undefined-bit precision`) or threw a `RangeError` from making the image.
- `Colors.gradient()` with one color throws for a `NaN` position like the others.
- TIFF files that ask for far more memory than they are are refused before anything is allocated: YCbCr subsampling factors other than 1, 2 and 4 (65534x65535 took 4 GB and 5 s for a 32 KB file) and more than 32 samples per pixel (1 GB for 33 KB), and the memory of the YCbCr units counts against `maxPixels`.
- `Animation.decode()` of an APNG or WebP composites each frame as it is decoded, so its peak memory is 1.3 times the result instead of 2.2 (all decoded frames were held next to the composited ones); GIFs let go of each frame's color indices once it is composited (1.45 times, now 1.2).
- `renderSVG()` bounds the work of strokes with round joins: a join was a whole circle of up to 256 points at every vertex of a flattened curve, so a 17 KB path took 9 s and 1 GB and a 50 KB one 2.7 GB (now a wedge on the outer side, 1.6 s and 220 MB, and 0.3 s and 350 MB). Round joins differ from the circles by at most 5 of 255 on the edge pixels. Shapes whose edges cross the rows of the image more than 2^27 times (thousands of huge overlapping strokes took 38 s from 51 KB of SVG) throw a `LimitError`.
- Bundlers drop the parts of the library a page doesn't use: the build's `dist/package.json` declared only `"type": "module"`, which hid the `"sideEffects": false` of the package from them, so `import { Colors }` bundled the whole library (about 1.1 MB minified, now about 4 kB).
- `renderSVG()` rasterizes shapes with many edges in near linear time: the edges that start in a row were inserted one by one into the sorted active ones, so text of 20000 glyphs took 15 s (now 0.4 s) and 8000 random curves 18 s (now 2.3 s).
- `renderSVG()` keeps the memory of dashed strokes bounded: dashes beside the image are left out and the others are stroked a batch at a time, so a line of a million dashes (157 bytes of SVG) no longer takes 650 MB. The rasterizer also keeps one sub-scanline's crossings at a time instead of 16.
- AVIF 4:2:0 images of an odd width decode the last column like libavif: it took the chroma of the column to its left too (off by up to 51).
- `Animation.decode()` counts every frame as at least 1024 pixels of `maxPixels`, while the frames are decoded: a frame takes memory however small it is (a 4.6 MB GIF of 200000 frames of 1x1 took 720 MB, and 1000000 such frames 1.8 GB and 77 s), so the default limit allows about 262000 frames.
- `renderSVG()` bounds the pixels its shapes and layers paint: 2^28 plus 64 per pixel of the output in one render, more throws a `LimitError` (1000 `<use>` copies of a full-canvas group, 16 KB of SVG, took 260 s at 4000x4000).
- `renderSVG()` bounds the work of markers: their elements count against the 100,000 elements of `<use>` references, and one render draws at most 10,000 markers (120,000 vertices with `marker-mid` took 135 s).
- `renderSVG()` bounds the work of filters: their primitives may work on 2^25 pixels plus 16 per pixel of the output in one render (once per pass: an `feConvolveMatrix` per 9 taps of its kernel, an `feTurbulence` per octave, an `feMerge` per node), more throws a `LimitError`; a filter's region counts against `maxLayerPixels` like the other layers (one of more than 2^26 pixels was left out without a word) (600 blurs and morphologies over a megapixel, 37 KB of SVG, took more than 3 GB and minutes), and the results a filter keeps for `result=` references count against `maxLayerPixels`.
- `renderSVG()` parses `transform` lists in linear time: a long list of unclosed functions took 4.8 s at 280 KB.

### Performance

- Lossy JPEG XL encoding starts no worker threads below 1.5 megapixels when fewer than 4 threads are used (a machine with 2 or 3, or `threads: 2`): there the threads took 1.3-1.7x as long as one on images from 0.5 to 1 megapixel. With 4 threads or more, nothing changes (threads win from 0.5 megapixels).

## 3.20.5

### Fixes

- **`Image.renderSVG()`** bounds the points paths are made of. An arc between far-apart ends gets a radius of half their distance and was drawn with as many curves as that radius took: a 139-byte path (`M 1e25 100 A 40 30 20 1 1 160 100`, stroked) ran the process out of memory. An arc now gets at most 64 curves a turn (from a radius of about 6e9, more than any output resolves), and the points of all paths (path data read, curves flattened, also of each copy drawn through `<use>`) count against 2^25 plus 4 per pixel of the output in one render, and 2^21 in one path (a text's glyphs excepted). More throw a `RangeError` ("SVG too complex").

## 3.20.4

### Deprecated

The deprecation hints now lead to the names 4.0 uses, and 3.x takes those names already. 4.0 ignores an option it
doesn't know, so code that followed the earlier hints (`cropCircle({ size: 'cover' })`) would have changed its output
there without an error:

- **`cropCircle({ fit })`**: the `size` option is deprecated, `fit` is its name in 4.0. The hint of `cropCircle(max, feathering)` and of the `max` option now names `fit`.
- **`Image.renderSVG(svg, { width })`, `{ height }` and `{ scale }`**: the `size` and `mode` options (and `SVGScaleMode`, `SVGScaleModes`) are deprecated, these are their names in 4.0. Only one of the three can be given. **`{ font }`** (one font or an array) is the 4.0 name of `fonts`, which is deprecated. `RenderSVGOptions` is the 4.0 name of `SVGOptions`.
- **`new GainMap(image, { min, max })`** and **`map.min`**, **`map.max`**: the 4.0 names of `gainMapMin` and `gainMapMax`, which are deprecated.
- **`ResizeModes`**, **`FrameDisposalModes`** and the constants `Image.RESIZE_*`, `Frame.DISPOSAL_*` and `Image.SVG_MODE_*` point to the names 4.0 uses (`'bicubic'`, `'background'`, `{ width }`): 4.0 removes the classes too. `FrameDisposalMode` is the 4.0 name of `FrameDisposalModeName`.

## 3.20.3

### Deprecated

- **`image.coordinates()`** is deprecated and will be removed in 4.0, like iterating over the image (`for (const [x, y] of image)`), which now points to `pixels()` instead of `coordinates()`. Use `for (const [x, y] of image.pixels())`: `pixels()` yields `[x, y, color]`, so the color comes with the position.

## 3.20.2

### Fixes

- Loop counts that don't fit the file format are refused with a `RangeError` naming the format's largest count, instead of wrapping around: a GIF with `loopCount: 65536` was written with 0, which plays forever (GIF and animated WebP store up to 65535 and 65534, APNG up to 2147483646). This applies to `encodeGIF()`, `encodeWebP()` and `encodeAPNG()` of animations and to the streaming encoders.

## 3.20.1

### Performance

- Drawing on an image with a gain map (an HDR photo) is much faster: `drawBox()` and `drawCircle()` only recompute the part of the map they cover, instead of the whole map for every call. 400 scanlines over a 1820x1820 Ultra HDR photo take 0.3 s instead of 5.8 s, with the same result.
- `composite()` onto or from an image with a gain map is up to twice as fast: 1820x1820 with a blend mode like `'add'` takes 0.22 s instead of 0.48 s, with the same result. Gain maps stay in sync with the pixels as before.

## 3.20.0

### New

- **`image.quantize({ colors, palette, dither, ditherStrength })`**: reduces the image to a palette, in place: `image.quantize({ colors: 16 })` for the 16 colors that best represent it, or a fixed one: `image.quantize({ palette: [0x0f380fff, 0x306230ff, 0x8bac0fff, 0x9bbc0fff] })` for a Game Boy look. `dither: 'floyd-steinberg'` (or `'atkinson'`, or `'ordered'` for a regular pattern) makes gradients look smooth with few colors. Transparent pixels keep their color and don't count towards the palette.
- **`Image.renderSVG(svg, { images })`**: images for the `<image>` elements by their `href`, without data URIs: `Image.renderSVG('<svg ...><image href="logo.png" .../></svg>', { images: { 'logo.png': bytes } })`. The values are encoded images or `Image`s; they are decoded only when the SVG uses them. Nothing is read from files or URLs.
- **`image.colorMatrix(matrix)`**: mixes the colors of every pixel with a color matrix, like SVG's `feColorMatrix`: greyscale, sepia, tints, swapped channels, color blindness simulation or any mix of them in one pass. Twenty values (four rows of `[red, green, blue, alpha, offset]`, 0 to 1) or nine for just the colors: `image.colorMatrix([0, 0, 1, 0, 0,  0, 1, 0, 0, 0,  1, 0, 0, 0, 0,  0, 0, 0, 1, 0])` swaps red and blue.
- **`image.transform(matrix, { origin, expand, mode })`**: moves every point of the image with an affine transform in one resampling: rotation, scaling, skew, flips and shifts in any mix and around any point. The six values are SVG's `matrix(a b c d e f)`: `image.transform([1, 0, -0.3, 1, 0, 0])` slants an image like italics. The image grows to hold the result unless `expand: false`, and `mode` is `'nearest-neighbor'`, `'bilinear'` (default) or `'bicubic'`.

## 3.19.0

### New

- **`image.dropShadow({ x, y, blur, spread, color, expand })`**: a shadow behind the image, shaped by its alpha. Without an offset it is a glow: `image.dropShadow({ blur: 8, spread: 2, color: 0xff2fb9ff })`. The image grows to fit it, unless `expand: false`.
- **`image.outline({ width, color, expand })`**: an outline around the image's shape, the sticker effect for cut-out images or an outline for rendered text. It follows the edge's antialiasing, like the `strokeWidth` of `renderText()` does.
- **`Image.linearGradient(width, height, { stops, angle })`** and **`Image.radialGradient(width, height, { stops, x, y, radius })`**: images with a gradient, with the angle like CSS' `linear-gradient()`. `stops` are positions and colors like `Colors.gradient()` takes them, or just the colors, evenly spaced.
- **`image.recolor(otherImage)`**: takes the colors from another image of the same size and keeps the alpha. With a gradient it fills a shape, e.g. gradient text: `text.recolor(Image.linearGradient(text.width, text.height, { stops: [0x22d3eeff, 0xfb923cff], angle: 90 }))`.

## 3.18.0

### Changes

- **Resize and SVG scale modes are lowercase names**: `'nearest-neighbor'`, `'bilinear'`, `'bicubic'`, `'area'` and
  `'scale'`, `'width'`, `'height'`, also as the values of `ResizeModes` and `SVGScaleModes` (3.17.0 gave them the old
  values). The old values (`'RESIZE_BILINEAR'`, `1`-`3`, still the values of the deprecated `Image.RESIZE_*` and
  `Image.SVG_MODE_*`) keep working until 4.0: `image.resize(256, 256, 'bicubic')`.

- **`Animation.decode()` applies the orientation of APNGs and animated WebPs** (their eXIf and EXIF chunks, and XMP
  in PNGs), like `Image.decode()` does (it already did for JPEG XLs). `applyOrientation: false` keeps the stored
  frames. Still PNGs decoded by `Animation.decode()` are rotated as well now.

### New

- `Animation.decode()` takes `applyOrientation`, `toneMapping` and `gainMap` like `Image.decode()`: JPEG XL
  animations can be tone mapped with `'clamp'`, and their `jhgm` gain map is read into the `gainMap` of every frame.
- `resize({ width })` and `resize({ height })` on images, frames and animations: the missing side keeps the aspect
  ratio, `resize({ width: 256, mode: 'bicubic' })`.
- `image.coordinates()` yields `[x, y]` and `image.pixels()` yields `[x, y, color]` for every pixel, row by row.
- `cropCircle({ fit: 'contain' | 'cover' })`: `'contain'` (the default, as before) keeps the circle inside the image.
- `Image.renderText(text, { font, size, color, layout, ...style })`: the text first, everything else in the options.
  `layout` is `TextLayoutOptions` or a `TextLayout`: `Image.renderText('Hi', { font, size: 32, layout: { maxWidth: 400 } })`.
- `Infinity` as the loop count of animations that loop forever (`new Animation(frames, { loopCount: Infinity })`,
  and the encoders'). Animations that loop forever still have `-1` as their `loopCount` (also the decoded ones).
- `Animation.webpEncoder()`, `gifEncoder()` and `apngEncoder()` take the options of `encodeWebP()`, `encodeGIF()` and
  `encodeAPNG()`, plus `loopCount`: the options are documented once.
- `trim({ color, tolerance })` and `colorToAlpha({ color, transparencyThreshold, opacityThreshold })`: the color goes into the options, like the other options. `GainMap.encode({ quality })` likewise.

### Deprecated

- Positional optional arguments, the options take the same values: `trim(color, options)`, `colorToAlpha(color, options)`, `GainMap.encode(quality)`, `resize`/`scale`/`contain`/`fit`/`cover` with a `mode` argument (use `ResizeOptions`), `Frame` constructor and `Frame.from()` with duration and offsets (use `FrameOptions`), `Animation` constructor with `loopCount` (use `AnimationOptions`), `Animation.decode(input, onlyExtractFirstFrame)`, `Animation.resize(width, height, mode)`, `Animation.encodeGIF(quality)` and `encodeAPNG(compression)`, `encodePNG(compression, metadata)` and `encodePNG(metadata)`, `encodeJPEG(quality)`, `renderSVG(svg, size, mode)`, `composite(source, x, y, options)`, `rotate(angle, resize)`, `sharpen(amount, radius)`, `roundCorners(radius)`, `fisheye(strength)`, `dominantColor(ignoreBlack, ignoreWhite, threshold)`. All of them still work until 4.0.
- The numeric frame disposal ids (`0`-`3`): use the names (`'any'`, `'keep'`, `'previous'`, `'background'`). Removed in 4.0.
- `ResizeModes.AUTO` (and `Image.RESIZE_AUTO`, `Frame.RESIZE_AUTO`): pass only the width or the height instead.
  Removed in 4.0.
- Iterating over an image (`for (const [x, y] of image)`) and `iterateWithColors()`: use `coordinates()` and
  `pixels()`. Removed in 4.0.
- `Image.renderText(font, size, text, ...)`: use `renderText(text, { font, size, ... })`. Removed in 4.0, as is the
  swapped use of `horizontalAlign` and `verticalAlign` values of `TextLayout`.
- `-1` as a loop count, use `Infinity`. Removed in 4.0, when animations that loop forever have `Infinity`.
- `AnimationEncoderOptions`, `WebPAnimationEncoderOptions`, `GIFAnimationEncoderOptions` and
  `APNGAnimationEncoderOptions`: they are the same as `AnimationEncodeOptions`, `WebPAnimationEncodeOptions`,
  `GIFEncodeOptions` and `APNGEncodeOptions` with `loopCount`, which are all the types there are in 4.0.
- `encode()`: use `encodePNG()`, which takes the same arguments. Removed in 4.0.
- `cropCircle(max, feathering)` and the `max` option: use `cropCircle({ fit: 'contain' | 'cover' })`. Removed in 4.0.

### Documentation

- Deprecated overloads are tagged in the reference as well: a *Deprecated* label sits in front of each one, with the replacement named below it, also for methods that have other overloads that aren't deprecated.

## 3.17.0

### New

- **`Image.recolor(color)`**: sets the RGB of every pixel to a color and keeps each pixel's alpha, for silhouettes
  and tints: `image.recolor(0xffffffff)` makes every pixel white, keeping its transparency.
- **`AnimationEncoder.frameCount`**: how many frames were added. `AnimationEncoder.frames` is deprecated: it's a
  number, unlike `Animation.frames`, which is an array. It will be removed in 4.0.
- **`Colors`**: the color helpers moved out of `Image` into their own class, with the same results:
  `Colors.fromRGBA()`, `fromRGB()`, `fromHSLA()`, `fromHSL()`, `toRGBA()`, `toRGB()`, `toHSLA()` (new: a color as
  HSLA values) and `gradient()`.
- **`ResizeModes`, `SVGScaleModes` and `FrameDisposalModes`**: the constants have classes of their own, with the same
  values: `image.resize(256, ResizeModes.AUTO, ResizeModes.BICUBIC)`, `Image.renderSVG(svg, 512, SVGScaleModes.WIDTH)`,
  `new Frame(w, h, {disposalMode: FrameDisposalModes.BACKGROUND})`.

### Deprecated

- **`Image.RESIZE_*`, `Image.SVG_MODE_*` and `Frame.DISPOSAL_*`**: use `ResizeModes.*`, `SVGScaleModes.*` and
  `FrameDisposalModes.*` (`Image.RESIZE_AUTO` becomes `ResizeModes.AUTO`). The old names keep working and will be
  removed in 4.0. They are plain read-only properties now instead of getters.
- **The `absolute` argument** of `opacity()`, `red()`, `green()`, `blue()`, `lightness()`, `saturation()` (and the
  `absolute` option of `AdjustOptions`): these methods scale by default; setting a fixed value is removed in 4.0.
  For a fixed color, use `recolor()`.
- **`Image.rgbaToColor()`, `rgbToColor()`, `hslaToColor()`, `hslToColor()`, `rgbaToHSLA()`, `colorToRGBA()`,
  `colorToRGB()` and `gradient()`**: use the `Colors` methods of the same role (`Colors.fromRGBA()` and so on).

### Documentation

- [imagescript.dev](https://imagescript.dev/) has a new look: the logo's colors, clearer type, signatures and
  parameters that are easier to scan, and a sidebar grouped into classes, functions, interfaces and types. Inherited
  members are hidden by default (Settings → Inherited shows them), deprecated APIs are tagged and grouped at the end.
- Every parameter is described now.

## 3.16.1

### Performance

- `encodeJPEG()` is about 4% faster again: 3.16.0's greyscale JPEG support (for gain maps) had slowed down its block
  loop. Output is unchanged, byte for byte.

## 3.16.0

### New

- HDR photos (Ultra HDR / JPEG-R JPEGs, as phones take them: an SDR JPEG with a gain map saying how much brighter
  each part gets on HDR displays) stay HDR. `Image.decode` reads the gain map into the new `image.gainMap` (a
  `GainMap`: its pixels, decoded only when needed, and its parameters, from ISO 21496-1 or Adobe's hdrgm XMP), and
  `encodeJPEG()` writes it back with both kinds of metadata (Android, Chrome and Apple read them): decoding and
  re-encoding a photo keeps the gain map. Before, it was dropped and HDR photos came out SDR only.
  - The gain map follows the image: resizing, `cover`/`contain`/`fit`, cropping, `region`, trimming, rotating,
    flipping, `fisheye` and the Exif orientation transform it alike (at its own resolution, a quarter of the width
    and height in photos from phones).
  - Drawing keeps it right: what `composite()` puts over the image brings its own gain map (or none: no boost there),
    blended with the image's by the light of both; `drawBox`, `drawCircle` and `fill` leave no boost where they
    draw. Images without a gain map get one when an HDR image is composited onto them.
  - Color changes (`brightness`, `contrast`, `gamma`, `lightness`, `red`/`green`/`blue`, and for maps with a gain
    per channel also `saturation`, `hueShift`, `greyscale`, `sepia`) are made to the HDR rendition too, on values
    with SDR white as 1 and the highlights above it: what HDR displays don't boost changes like on SDR ones, the
    highlights change alike. The inverts leave no boost (the highlights would become the darkest parts); `blur`
    blurs the gain map alike.
  - `new GainMap(image, options)` makes gain maps (`image.gainMap = ...`, `null` removes it), `GainMap.decode()` and
    `gainMap.encode()` read and write one alone. `encodeJPEG({ gainMap: { quality, scale } })` re-encodes the map
    at a quality or size, `{ gainMap: false }` leaves it out; `DecodeOptions.gainMap: false` doesn't read it.
  - Files with the gain map cut off (some chat apps and uploads keep the index but drop the map) and broken gain map
    metadata decode as before, without one.
  - AVIFs and JPEG XLs carry gain maps too (AVIF 1.2's tone mapped item, JPEG XL's jhgm box): `Image.decode` reads
    them, `encodeAVIF()` and `encodeJXL()` write them (with the same `gainMap` option), so Ultra HDR JPEGs convert to
    HDR AVIFs and JPEG XLs a fraction of the size.
  - iPhone JPEGs carry Apple's own kind of gain map (with its headroom in Apple's XMP or Exif maker note): it's read
    too, converted to the same parameters, and written as an Ultra HDR gain map.

## 3.15.0

### New

- `effort` applies to lossless `encodeWebP()` (and lossless animation frames) too: `0` is a fast mode (3 predictors,
  a short search for repeated pixels, one prefix code, no color transform), `1` is in between, `2` (the default) and
  up compress the most. A 1920x1080 photo with 8 threads: 0.20 s for 1.32 MB at effort 0, 0.57 s for 1.20 MB at 1,
  0.70 s for 1.22 MB at 2; a 1434x1434 graphic: 76 ms for 346 kB, 188 ms for 301 kB, 199 ms for 277 kB. Over a
  corpus of photos and graphics, effort 0 takes about a fifth (photos) to a third (graphics) of the time for files
  6-8% larger, effort 1 about two thirds for files up to 2% larger.

### Performance

- Lossless `encodeWebP()` makes photos about 3-4% smaller and graphics about 1.5%, and photos above a megapixel take
  less time (the 1920x1080 bench photo: 1.22 MB in 0.70 s instead of 1.34 MB in 0.80 s, with 8 threads): predicted
  images also try referencing only the pixel to the left and the one above, kept where that's estimated smaller
  (short matches further away take more bits than the pixels they replace; above a megapixel the estimate is made on
  three bands of rows, and the search for matches further away is left out).
- `cover()` only resamples the part of the image it keeps instead of resizing all of it and then cropping: a 400x400
  thumbnail of a 1920x1080 photo takes 10 ms instead of 15.6 ms. The pixels are the same.
- Bicubic `resize()` of opaque images is about 1.4 times as fast (a 1920x1080 photo to half: 31 ms instead of 43 ms):
  it leaves out the alpha channel and reads the source rows in order. The pixels are the same.
- Decoding baseline (non-progressive) JPEGs takes less memory: the blocks are turned into pixels a row at a time
  instead of keeping every coefficient until the end (a 1920x1080 photo: 15 MB at the peak instead of 23 MB). The
  pixels are the same.

## 3.14.0

### New

- Lossless `encodeJXL()` compresses like libjxl's `cjxl -e 3` (effort 3) by default: about 15% smaller files for
  photos (a 1920x1080 photo: 1.17 MB instead of 1.39 MB) and 13% for graphics, within 1-2% of cjxl's sizes. It
  uses a palette of up to 1024 colors where it fits (else palettes of the channels that use few of their values),
  YCoCg and the weighted predictor in contexts of its error, and codes the groups in worker threads
  (`JXLEncodeOptions.threads`, the same files): the photo takes 0.24 s with 8 threads, 0.65 s with one. `effort: 0`
  keeps the fast mode, byte for byte what `cjxl -e 1` writes (0.11 s for the photo); `effort` applies to lossless
  compression now too.

### Performance

- Lossy `encodeJXL()` is faster: a 1920x1080 photo at quality 90 takes 1.6 s instead of 2.3 s at effort 1 and 2.4 s
  instead of 4.8 s at effort 2 on one thread; with 8 threads 0.72 s instead of 0.81 s and 0.95 s instead of 1.46 s
  (3840x2160: 1.6 s instead of 2.0 s and 2.5 s instead of 4.1 s). The 4x8 and AFV transforms are computed directly
  instead of by a 64x64 matrix, the varblock search rounds without `Math.round()` (slow in V8), patch search skips
  large components after a quick labeling, and the search is split into smaller pieces for the threads. The files stay
  the same, except for rare coefficients the new transforms round differently (2 of 108 test encodes, both the same
  size).

### Fixes

- Invalid options throw a `RangeError` naming them before any work, instead of failing inside an encoder or being
  ignored:
  - `encodeAVIF()`: `effort` other than 0, 1 or 2 failed with a `TypeError` deep in the encoder, `quality` and
    `alphaQuality` outside 0-100 were accepted, and an unknown `subsampling` silently meant 4:4:4 (now a
    `TypeError`).
  - `encodeWebP()`, `Animation.encodeWebP()` and `Animation.webpEncoder()` check `effort` for lossless images too
    (which don't use it).
  - `NaN` is refused as GIF `quality` and APNG `compression` (out of range values are still clamped, like PNG's), as
    `dominantColor()`'s `threshold` and as `renderSVG()`'s size (which threw about the image's width); negative font
    sizes in `renderText()` (which rendered an empty image); `maxPixels` that isn't positive in `Image.decode()` and
    `Animation.decode()` (which reported every image as too large); fractional loop counts in `new Animation()`.
- `Animation.decode()` reports invalid `threads` and `maxPixels` as such, not as damaged image data.
- `Image.decode()` refuses GIFs with a hint at `Animation.decode()` instead of "Unsupported image type".
- SVG `feDisplacementMap` applies its `scale` once, like the specification and browsers (it multiplied by it twice, like
  resvg, so at typical scales the whole input was displaced out of the filter region and disappeared), and reads the
  map's colors unpremultiplied.

## 3.13.2

### Fixes

- Lossless JPEG XLs whose color space their codestream names, without an ICC profile, are converted to sRGB like
  ones with a profile (#83). cjxl stores Display P3 images this way, and they came out washed out because the P3
  values were read as sRGB: up to 41 levels off LittleCMS's conversion, now within 1. Applies to `Image.decode` and
  `Animation.decode`; turn it off with `applyColorProfile: false`. The P3 and BT.2100 primaries, custom primaries and
  white points, and linear, DCI and gamma transfer functions are all converted. Lossy (XYB) JPEG XLs, ones with an
  ICC profile and HDR ones (PQ, HLG) decode as before.

## 3.13.1

### Changes
  - Shortened default creation software tag to `ImageScript vX.Y.Z` to prevent truncated software tags in TGA files
  - Moved GitHub repository to imagescript/ImageScript

## 3.13.0

### New

- WOFF fonts work everywhere fonts do: `renderText()`, `TextLayout`, and SVG rendering's `fonts` option (before, only
  fonts an SVG embeds with `@font-face` could be WOFF). Font packages like Fontsource ship only WOFF and WOFF2, so
  their fonts can be used directly. WOFF2 fonts are refused with a clear error for now: they need Brotli, which
  Chrome's `DecompressionStream` doesn't offer yet.

### Changes

- PNG and APNG encoding (`encode()`, `encodePNG()`, `encodeAPNG()`, `apngEncoder()`) default to compression level 4
  instead of 1: 7-22% smaller files (graphics 11%, photos 10%, screenshots 22%) for about 30% more time. zlib's lazy
  matching starts at level 4, so levels 2-3 save less. Pass `compression: 1` for the previous speed. (Node.js and
  Bun; elsewhere levels 1-6 compress with `CompressionStream`, whose level is fixed at 6.)

### Performance

- Lossy WebP decoding is about 45% faster (1920x1080 at quality 75: 184 -> 100 ms of CPU time): reading a DC
  prediction mode returned -0, a floating point number to V8, which kept deoptimizing the decoder's main loop. Blocks
  with only a DC coefficient also skip the full inverse transform. Same pixels.

### Fixes

- TrueType hinting scales the control values like FreeType: kept in 1/64 font units (cvar's deltas rounded to them)
  and scaled by the scale cut to 1/64. Rounding differently moved some points by 1/64 pixel, sometimes across a pixel
  boundary: of Ethnocentric's glyphs at 11-128 px, 60 of 72 were FreeType's before, all of them now.

### Tests

- Tests for the decoders' rarer paths, each against its reference implementation: JPEG 4:4:0, 4:1:1, YCCK and fill
  bytes (Pillow), interlaced GIFs (Pillow), 16-bit RGB and interlaced RGBA PNGs (PngSuite), WebP's simple loop filter,
  sharpness and loop filter deltas (dwebp, a libvpx keyframe), CFF flex operators, CID-keyed CFF, scaled composite
  glyphs, cmap formats 0, 6 and 14, phantom point and cvar variations, hinting in the twilight zone (FreeType), more
  shaping inputs of HarfBuzz's test suite (USE, Indic, Myanmar, ...), more of resvg's SVG tests, AV1 timing info
  and frame ids, YCgCo, 180° rotations and items in several extents in AVIF (avifdec), JPEG XL custom primaries and
  tone mapping (djxl), and the code paths for big endian machines (forced on).

## 3.12.2

### Changes

- `encodeJPEG()` encodes like libjpeg-turbo: its integer color conversion, downsampling, DCT and quantization instead
  of floating point ones, so the files are byte for byte what `cjpeg -quality <q> -baseline -optimize` writes (with
  `-sample 1x1` above quality 90), but for the Exif segment. Quality 1-49 also uses libjpeg's integer scaling of the
  quantization tables now. Files differ slightly from before: photos 0.1-1% larger at the same quality, rendered
  images (screenshots, graphics) at quality 90 and above up to 9%, mostly as libjpeg rounds the YCbCr samples to 8 bits.

### Performance

- `encodeJPEG()` is about 30% faster: the integer pipeline, chroma converted and subsampled two rows at a time
  (instead of full-size planes first, 16 MB less for a 1920x1080 image), and entropy coding in two specialized passes.
- JPEG decoding upsamples chroma a row at a time while converting to RGB, and uses unscaled planes as they are,
  instead of first building full-size copies of all of them (about 6 MB less for a 1920x1080 image). Same output and
  speed.

## 3.12.1

### Changes

- Lossless `encodeWebP()` chooses whether to use the predictor and to subtract green by libwebp's entropy analysis,
  instead of always predicting: graphics with flat areas and repeated parts compress much better without the
  predictor. The 1434x1434 benchmark graphic takes 277 kB instead of 557 kB (cwebp: 278 kB), screenshots and images
  with transparency 15-30% less; photos stay the same. Over 39 test images the bitstreams went from 1.11 to 1.05
  times cwebp's (`-m 4 -q 75`, like sharp's default).
- Lossless `encodeWebP()` uses the color transform after the predictor, choosing per 32x32 block how much of green to
  subtract from red and of green and red from blue, like libwebp: 5-6% smaller for images like emoji and rendered
  graphics, about 0.6% on average, and about 9% slower. Over the same 39 images: 1.04 times cwebp's.
- The documentation moved to [imagescript.dev](https://imagescript.dev/); imagescript.matmen.dev redirects there.

## 3.12.0

### New

- Variable fonts: `renderText()` renders the instance `TextStyle.variations` asks for, by axis names (`weight`,
  `width`, `slant`, `italic`, `opticalSize`) or tags (like Roboto Flex's `GRAD`), clamped to the axes' ranges; the
  optical size is the font size unless given, like browsers' `font-optical-sizing: auto`. `renderSVG()` maps
  `font-weight`, `font-stretch` and `font-style` to the axes like browsers and resvg do, with `font-optical-sizing`
  and `font-variation-settings`, and matches a variable font's ranges of weights and stretches like several faces.
  TrueType outlines (gvar, with the interpolation of untouched points), advances (HVAR, else gvar's phantom points),
  metrics (MVAR), GPOS adjustments and anchors (variation indices), feature variations and hinting (cvar) vary;
  CFF2 outlines aren't supported yet. Outlines and advances are the same as fontTools' and HarfBuzz's, shaping is
  within HarfBuzz's rounding, and all 14 of resvg's `font-variation-settings` tests pass.

### Changes

- AVIFs without an ICC profile whose nclx box (or sequence header) gives other color primaries than sRGB's (Display
  P3, BT.2020, DCI-P3, ...) or a gamma 2.2, 2.8 or linear transfer are converted to sRGB when decoding, like browsers
  show them (`applyColorProfile: false` keeps the stored values): as a matrix/TRC profile of those primaries,
  relative colorimetric, within 1 of LittleCMS. Transfers of the BT.709 family are taken as sRGB's curve, so most
  AVIFs (BT.709 or unspecified primaries) stay the same.

## 3.11.0

### Fixes

- 3.10.0 is on npm but not on JSR, which refused it for declaring `import.meta.url`'s type globally; this version
  is published to both again.

### Changes

- JPEG XLs with an embedded ICC profile whose pixels are in its color space (lossless ones and recompressed JPEGs, not
  XYB) are converted to sRGB when decoding, like the other formats' (`applyColorProfile: false` keeps the stored
  values): the profile's stream is decoded (ported from jxl-oxide; the same profiles as libjxl's), then applied like
  PNGs' and JPEGs'. Lossy (XYB) JPEG XLs already decode to sRGB, their profiles only say what the image was before.

## 3.10.0

### Performance

- `encodeAVIF()` encodes in worker threads (`AVIFEncodeOptions.threads`, default: the processors available, at most
  8; `1` for none), writing the same files: superblock rows are searched in a wavefront (each superblock after the one
  above right of it), like libaom's row-based multithreading, so there is no loss in compression, and the loop filter
  and CDEF trials run in parallel. A 1920x1080 photo takes 1.1 s instead of 2.1 s at effort 0, 1.7 s instead of 4.9 s
  at effort 1 and 3.4 s instead of 14.2 s at effort 2 (8 threads, Ryzen 7 5800X). Works in Node (worker_threads),
  Deno, Bun and browsers (Web Workers; bundlers like Vite pick up the worker's module). Small images (under about
  640x640 pixels at effort 0, 448x448 at 1, 320x320 at 2), browser pages without cross-origin isolation (no
  SharedArrayBuffer), runtimes without workers, and workers that fail to start encode on the calling thread as before.
- Lossy `encodeJXL()` encodes in worker threads (`JXLEncodeOptions.threads`, the same default): XYB, the quantization
  field, the varblock search (rows of 64x64 areas, like libjxl's), the coefficients and their tokens run in parallel,
  writing the same files. A 1920x1080 photo takes 0.20 s instead of 0.28 s at effort 0, 0.86 s instead of 2.2 s at
  effort 1 and 1.7 s instead of 4.9 s at effort 2, a 3840x2160 one 0.42 s instead of 0.89 s, 2.0 s instead of 8.5 s
  and 4.8 s instead of 19.2 s (8 threads). Images under about 1.5 megapixels at effort 0, 512x512 pixels at 1 and
  384x384 at 2 encode without threads.
- JPEG XL decoding uses worker threads (`DecodeOptions.threads` and `AnimationDecodeOptions.threads`, the same
  default), lossy images from 4 megapixels on (one thread per 2 megapixels at most), lossless ones from 1.5 megapixels
  and 512 KiB on: the groups (with all their passes), Gaborish, the EPF's strips and the conversion to sRGB run in
  parallel, with the same pixels. A 3840x2160 image decodes in 395 ms
  instead of 640 ms lossy and 328 ms instead of 671 ms lossless, a 5120x2880 one in 568 ms instead of 1121 ms and
  487 ms instead of 1122 ms. Lossy frames no longer keep the coefficients of the whole frame (about 100 MB at 4K): each
  group is rendered once its passes are read.
- SVG rendering rasterizes paths 23-36% faster (a 1000x1000 SVG of 500 text labels: about 15% faster in all, the
  test SVG at 1920 pixels wide about 13%), with the same pixels: the edges in typed arrays bucketed by their first
  row, the active ones kept sorted by x so each sub-scanline's crossings come nearly sorted, the working arrays reused.
- `encodeJXL({ quality, effort: 2 })` searches patches about 30% faster (the connected components with a typed stack of
  pixel indices instead of an array of coordinates, in the same order): the same files.
- Lossless `encodeWebP()` searches the predictors and the prefix groups (the k-means of the blocks' histograms) in
  worker threads (`WebPEncodeOptions.threads`, the same default), from 1.5 megapixels on: the same files. A 2731x1536
  photo takes 1.07 s instead of 1.39 s, a 3862x2172 one 1.62 s instead of 2.34 s (8 threads); the backward
  references stay on one thread.
- The thresholds for threads were measured with 1 to 8 threads on 0.25 to 8 megapixels: lossy JPEG XL encoding at
  efforts 1 and 2 and AVIF encoding use 4 threads up to about 1-2 megapixels (more were slower there), JPEG XL at
  effort 0 starts at 1.5 megapixels, lossless JPEG XL decoding at 1.5 instead of 4 (and 512 KiB: smaller files, like
  ones of few colors, decode faster than threads start). Checked on screenshots, few colors and alpha too.
- AVIF decoding uses worker threads (`DecodeOptions.threads`) from 4 megapixels on: the conversion to RGB runs in
  bands of rows (started at the beginning, the threads load while the AV1 image is decoded) and the tiles of grids are
  decoded in parallel, with the same pixels. A 3840x2160 4:2:0 image decodes in 355 ms instead of 466 ms, a 6400x2880
  grid of 20 tiles in 1.12 s instead of 2.68 s (8 threads). 4:2:0 and 4:2:2 images convert about 7% faster on one
  thread too.
- Lossless JPEG XLs shown as they are (integer samples, no filters or upsampling) become RGBA bytes right away instead
  of through float planes, in the threads, with an RCT of the colors undone in the same pass: the same pixels. A
  3840x2160 image from `encodeJXL()` decodes in 304 ms instead of 379 ms with 8 threads, 548 ms instead of 581 ms
  with one.

### Tests

- Edge runtimes are tested: Cloudflare's workerd (with and without `nodejs_compat`) and Vercel's Edge Runtime run every
  codec and the renderers bundled like deployments (`tests/edge`), and Chromium runs them bundled by Vite, with threads
  on a cross-origin isolated page and without on another (`tests/browser`).

## 3.9.0

### Features

- `Image.renderSVG()` renders text (`<text>`, `<tspan>`, `<tref>`, `<textPath>`) with the fonts given as
  `SVGOptions.fonts` and the ones the SVG embeds with `@font-face` (TrueType, OpenType and WOFF in data: URIs, which
  win for their family names). Fonts are matched like browsers match installed ones: `font-family` by the names in
  the fonts, then `font-stretch`, `font-style` and `font-weight` by CSS Fonts' algorithm; generic families take the
  first font fitting them (by its panose and fixed pitch flag), other families and text without one the first font,
  and characters a face doesn't have come from the other fonts. Laid out like resvg's (ported from usvg): chunks
  shaped as a whole (kerning and ligatures across spans, with each span's own font), the bidirectional algorithm,
  `x`/`y`/`dx`/`dy`/`rotate` lists, `text-anchor`, `letter-spacing`, `word-spacing`, `textLength` and `lengthAdjust`,
  `baseline-shift` (`sub`, `super`, lengths), `dominant-baseline` and `alignment-baseline`, `text-decoration` in the
  colors of the elements declaring it, text along paths (`startOffset`, arc lengths measured like kurbo's), vertical
  text (`writing-mode`), `font-variant: small-caps`, `font-kerning`, the `font` shorthand, `xml:space`, and color
  glyphs (COLR versions 0 and 1, CBDT and sbix bitmaps, SVG glyphs). Text is painted like shapes (gradients and
  patterns with the bounding box of the whole text, strokes, `paint-order`), and counts in clip paths and in bounding
  boxes. Variable fonts aren't supported yet. 359 of resvg's 431 text tests pass (with its test fonts), and 41 more of
  its other tests that have text; the others need variable fonts (14), resvg's default font size of 12 pixels (instead
  of 16), its cursive and fantasy fonts, or render as resvg doesn't (in ways browsers don't either, like conjuncts
  broken at a font change).
- `encodeJXL({ quality, effort: 2 })` stores text-like features that repeat (glyphs on the flat backgrounds of
  screenshots) once, in a reference frame, and adds them where they occur, like libjxl's patches (`cjxl -e 7`, ported
  from it): a page of text takes 62% fewer bytes (143x91 pixels: 1698 instead of 4458), screenshots 1-2% fewer, like
  with cjxl. Images without such features stay as they are; finding them takes about 0.3 s per megapixel.
- Decoding converts images with embedded ICC color profiles to sRGB, like browsers show them (`DecodeOptions.applyColorProfile`,
  default `true`, also for `Animation.decode()`): PNGs (iCCP, unless an sRGB chunk is there too), JPEGs (APP2), WebPs
  (ICCP, also animated), AVIFs (colr prof/rICC, which then describe the RGB values instead of the nclx box) and TIFFs.
  Matrix/TRC profiles (RGB and gray; gamma, table and parametric curves) are applied relative colorimetric, colors
  outside sRGB clipped: Display P3 photos from phones, Adobe RGB and ProPhoto images no longer look washed out. The
  results are within 1 of LittleCMS's. Profiles with only lookup tables, CMYK profiles, gray profiles of color images (like libpng,
  which rejects them) and ones that are sRGB (like most cameras embed) leave the pixels as they are; converting a 1920x1080 image takes about 35 ms.
- `font-size` resolves `em`, `ex`, percentages and keywords against the parent's size for all elements (lengths in `em`
  used the default 16 pixels when an ancestor's size was relative), and `font-weight` `bolder` and `lighter`.
- `Image.renderSVG()` blends elements with `mix-blend-mode` (all 16 modes and `plus-lighter`, in CSS) and isolates
  groups with `isolation: isolate`, like resvg (the blend modes are the ones feBlend already used). All of resvg's 21
  mix-blend-mode and 2 isolation tests pass, up from 4 and 1.
- `Image.renderSVG()` applies `transform-origin` (keywords, lengths and percentages) to transforms of elements, clip
  paths, gradients and patterns; the root's transform turns around the center of its viewport, like resvg's. 21 of
  resvg's 23 transform-origin tests pass (the others have text), up from 3.
- `Image.renderSVG()` paints in the order of `paint-order` (fill, stroke and markers). 12 of resvg's 14 tests pass (the
  others have text), up from 6.
- `Image.renderSVG()` paints with `context-fill` and `context-stroke`: inside markers the paint of the shape they're on,
  inside `<use>` that of the element, in their coordinates and bounding boxes (gradients and patterns too). 13 of
  resvg's 16 tests pass, up from 2.
- `Image.renderSVG()` draws shapes without antialiasing for `shape-rendering: crispEdges` and `optimizeSpeed`, and fills
  the root's viewBox with its `background-color` (in CSS).
- `WebPEncodeOptions.alphaQuality` (0-100, default 100, also for lossy animations and `Animation.webpEncoder()`):
  below 100 the alpha plane of lossy images keeps fewer levels (2-16 up to 70, 16-256 above), like cwebp's `-alpha_q`
  (the same alpha values), so it compresses better: potato.png's alpha plane takes 1.3 kB at 50 instead of 1.9 kB,
  a gradient 4.3 kB instead of 16.7 kB.

### Fixes

- `Image.renderSVG()`: zero length dashes (`stroke-dasharray="0 40"`) at the start of a path get caps too, and square
  ones are turned along the path.
- `Image.renderSVG()`: shapes without a bounding box (horizontal and vertical lines and curves) painted with an
  `objectBoundingBox` gradient or pattern use its fallback color, and curves along an axis no longer count as having
  one.
- `Image.renderSVG()`: elements with `display: none` don't count towards the bounding boxes of groups (clip paths,
  masks, gradients and filters in `objectBoundingBox` units).
- `Image.renderSVG()`: `overflow="inherit"` on markers and nested viewports takes the parent's value.
- `Image.renderSVG()`: path data ends at the first character that isn't part of it, instead of skipping it.
- `Image.renderSVG()`: line ends (CR LF, CR) read as line feeds, like XML parsers read them.
- Hinting (`renderText` with `hinting`) places points exactly like FreeType's TrueType interpreter (version 35): vectors,
  projections and moves in its integer arithmetic (2.14 unit vectors normalized like FT_Vector_NormLen, its rounding of
  products and movement factors, points touched only where they move), `SLOOP` with 0, `IP` on the unscaled outline,
  composite glyphs' instructions measuring the hinted components at a scale of 1 and their origins left unrounded
  without instructions, and `DELTAP`/`DELTAC` asking for more pairs than the stack holds. Over 18 fonts (DejaVu,
  Carlito, Noto, Source Sans, Amiri, M+, Open Sans...) at 8-48 pixels, and all 6190 glyphs of DejaVu Sans at 4 sizes,
  every point is where FreeType puts it; before, up to 30% of the glyphs of some fonts were off by fractions of a
  pixel, a few (DejaVu Sans Mono) by up to 4 pixels.

## 3.8.1

### Performance

Decoding and encoding is faster, with identical results (images and files):

- JPEG decoding is about 14% faster (a 1920x1080 photo: 47 ms instead of 55 ms): YCbCr becomes RGB in a loop of its
  own, clamped by a lookup and stored a pixel at a time.
- JPEG encoding is about 10% faster: coefficients are stored in zigzag order with the position of each block's last
  nonzero one, so writing a block stops there instead of scanning all 64 (twice).
- PNG decoding is about 14% faster (a 1920x1080 photo: 36 ms instead of 41 ms): the Paeth filter keeps the neighbours
  of 3 and 4 byte pixels in variables, RGB rows become RGBA a pixel at a time.
- GIF decoding is about 14% faster (101 frames of 300x300: 40 ms instead of 46 ms): LZW strings are copied from
  where they were decoded before, instead of following a chain of codes back a byte at a time.
- Lossy WebP decoding is about 8% faster: upsampled pixels are stored a pixel at a time.

## 3.8.0

### Features

- `Image#region(x, y, width, height)` copies a region into a new image and leaves the image as it is (like `crop`
  on a clone, without copying the whole image). It's clipped like `crop`; on a frame it gives a plain image.
- `Animation.webpEncoder()`, `Animation.gifEncoder()` and `Animation.apngEncoder()` (width, height, options) encode
  animations a frame at a time: `await encoder.add(frame)` for each frame (a `Frame`, or any image, with options like
  `{ duration: 40 }` that override a frame's), then `await encoder.finish()` for the file, the same one `encodeWebP()`,
  `encodeGIF()` and `encodeAPNG()` make of the frames. Only the canvas and the frame before stay in memory (APNGs keep
  their frames compressed until the end: their pixel format depends on all of them): 120 frames of 1000x1000 take
  159 MB instead of 1066 MB as an `Animation`. Unoptimized WebPs with frames WebP can't store as they are (disposed to
  the previous frame, or disposed at odd offsets) store the canvas from the first of them on (`encodeWebP()` from the
  start), which looks the same.
- `encodeWebP({ quality, sharpYuv: true })` (images, animations and `Animation.webpEncoder`) converts to YUV like
  libwebp's sharp conversion (`cwebp -sharp_yuv`, ported: the same files), which keeps colored edges sharp. It takes
  about twice the time at the default effort; photos get about as large (+0.3% on a 1920x1080 photo), images with
  many hard color edges a lot larger.
- `Image.renderText()` takes OpenType features: `features: { tnum: true, smcp: true, liga: false, salt: 2 }` turns
  features on for the whole text (tabular numbers, small caps, stylistic sets, ...), off (also the default ones like
  ligatures or kerning) or picks an alternate by its number, like HarfBuzz's user features (shaped exactly like
  `hb-shape --features`). Fonts without a feature ignore it.

### Improvements

- `Image.renderSVG()` paints with patterns (`<pattern>`): tiles in user space or relative to the bounding box, their
  content in either, `viewBox` and `preserveAspectRatio`, `patternTransform`, attributes and children inherited
  through `href`. Like resvg, a tile is rendered once in device resolution and repeated (bicubic, or the nearest
  pixel where it's only translated); patterns painting their own content paint nothing. 32 of resvg's 33 pattern
  tests pass (the other one has text), up from 4.
- `Image.renderSVG()` draws markers (`marker-start`, `marker-mid`, `marker-end`, and the `marker` shorthand in CSS):
  `orient` (angles in any unit, `auto`, `auto-start-reverse`), `markerUnits`, `refX`/`refY`, `markerWidth`/
  `markerHeight`, `viewBox`, clipped unless `overflow` is visible; placed and oriented like resvg's (ported from usvg).
  Arcs are split into as many curves as resvg splits them into (more for large radii), which places the mid markers
  alike. 61 of resvg's 64 marker tests pass (the others have text or images), up from 11.
- `Image.renderSVG()` draws images (`<image>`) in data URIs: PNG, JPEG, GIF (the first frame), WebP and the other
  formats `Image.decode()` reads, and SVGs (also gzipped, and with their own embedded images). They're fitted like
  resvg's: `width`/`height` from the image where they're missing or `auto`, `preserveAspectRatio` (clipped with
  `slice`), `image-rendering`, sampled bicubically (the nearest pixel at their size). External files and URLs aren't
  loaded. Elements of embedded SVGs count towards the limit of 100000 elements rendered through references. Of
  resvg's 56 image tests, 17 pass the test suite's threshold, 37 without the frame around them, whose antialiasing
  differs (tiny-skia rounds edges to quarter pixels); most of the others load files.
- `Image.renderSVG()` applies filters (`filter="url(#…)"` and the filter functions `blur()`, `drop-shadow()`,
  `brightness()`, `contrast()`, `grayscale()`, `hue-rotate()`, `invert()`, `opacity()`, `saturate()`, `sepia()`):
  all 17 primitives (feGaussianBlur, feOffset, feFlood, feComposite with `arithmetic`, feMerge, feDropShadow,
  feColorMatrix, feComponentTransfer, feTile, feBlend with all 16 modes, feMorphology, feConvolveMatrix,
  feTurbulence, feDisplacementMap, feDiffuseLighting and feSpecularLighting with distant, point and spot lights,
  feImage showing an element or an embedded image), with filter regions and subregions in both units,
  `color-interpolation-filters` (linear RGB by default), inputs and results, attributes through `href`. Like resvg
  (ported from it), filters run on 8 bit premultiplied pixels in the element's scale, rotation and skew applied
  afterwards; invalid filters hide the element. 396 of resvg's 408 filter tests pass, up from 81 (the others have
  text or load files, but for 3).
- Optimized lossy WebP animations are smaller: like libwebp's, they leave out pixels that changed by up to a tolerance
  from the quality (3 per channel at quality 85, 1 at 100), and make unchanged pixels transparent only in whole 8x8
  blocks. Making each unchanged pixel transparent gave speckled alpha masks where most pixels change a little
  (cross-fades), which could cost more than they saved. On six cross-faded radar-like animations at quality 85 the
  files are 2% larger to 13% smaller than before and 7-46% smaller than unoptimized ones, at 0.1 dB PSNR below
  unoptimized ones (before: 0.8-1 dB below); where nearly every pixel changes a little, they're 10x smaller.

### Fixes

- Lossless WebPs, and lossy ones with alpha (most optimized animations), could be undecodable since 3.7.0 (#82): a
  prefix group whose code had a single symbol of 256 or more (a length code) took a bit per symbol instead of none.

### Performance

- `composite()` with an opacity in `normal` mode is about 40% faster (a 1100x680 layer, two thirds at alpha 150: 7.6
  ms instead of 12.6 ms): it takes the fast path with the source alpha scaled by the opacity, instead of the blend
  modes' per channel path. The results are the same, except for exact halves at opacities like 0.5, which now round
  like without an opacity (by 1 at most). Without an opacity it's 5-30% faster.

## 3.7.0

### Features

- `Image.encodeJXL({ quality, effort })` encodes lossy JPEG XLs (VarDCT): `quality` (0-100) maps to the Butteraugli
  distance like `cjxl -q` (90 is cjxl's default, 100 is lossless); without it, images are encoded losslessly as
  before. The encoder follows libjxl: XYB, the varblock sizes and transforms of libjxl's search (`effort` 1, the
  default, like `cjxl -e 5`; 2 also tries the 4x8 and AFV transforms; 0: 8x8 DCTs only, like `cjxl -e 3`), chroma
  from luma per 64x64 tile, libjxl's quantization, the weighted predictor for the LF, ANS, the edge preserving
  filter. Alpha is lossless. At the same SSIMULACRA2 score its files are about 1.5% smaller than `cjxl -e 5`'s at
  effort 1 (3.5% at effort 2) and within 1-4% of `cjxl -e 7`'s (up to 9% for screenshots); effort 0 is within 1.5%
  of `cjxl -e 3`. A 1920x1080 photo takes about 1 s at effort 0, 5 s at effort 1, 10 s at effort 2.

### Improvements

- Lossless WebPs (and the alpha of lossy ones) are smaller: the encoder groups blocks of 16 pixels by their
  statistics (prefix codes per group, like libwebp's entropy image), picks the color cache's size, delays matches by a
  pixel where the next one is longer, and predicts images of up to 256 colors instead of indexing them where that's
  smaller (smooth alpha). Lossless files are about 6% smaller (within about 7% of cwebp's), the alpha of lossy ones
  about 17% (at the default effort smaller than cwebp's). Lossless encoding takes about 65% longer.

### Fixes

- `AVIFEncodeOptions` is exported (with the new `JXLEncodeOptions`).

### Performance

- Lossy JPEG XL decoding is about 15% faster (a 2048x1536 image: 0.73 s instead of 0.87 s), with identical results:
  XYB becomes sRGB bytes right away for images shown as they are (an exact lookup of linear light), Gaborish and the
  edge preserving filter's usual pass load fewer samples.
- AVIF encoding is about 8% faster: the SATD is unrolled, the transform types are tried on one prediction, 16x16
  blocks whose coefficients take few bits aren't split further. The files are about as large as before.

## 3.6.0

### Features

- `Image.encodeAVIF()` and `Image.encodeJXL()` take `metadata` like the other encoders: author, description,
  copyright, creation time and software (by default ImageScript and its version) as Exif. In AVIFs it is an Exif item
  describing the image, JPEG XLs get the container (with an Exif box; the codestream stays what `cjxl -e 1` writes).
  As the creation time is always written, JPEG XLs are now always in the container (about 250 bytes more), like
  JPEGs and WebPs always have Exif; `metadata: { software: '' }` leaves out the software.

### Improvements

- Lossy WebP encoding defaults to `effort: 2` instead of 4: about a quarter of the time (about 250 ms instead of
  900 ms for a 1920x1080 photo) for files about 5% larger at a slightly lower quality (about 0.5 dB PSNR).
  `effort: 4` encodes like cwebp's default as before.
- AVIF encoding also tries splitting blocks into halves (horizontal or vertical, from 64x64 to 16x16) where the whole
  block and its quarters cost about the same: files about 2% smaller at the default effort, encoding about 20% slower.
- AVIF encoding with `effort: 2` also chooses smaller transforms within blocks (transform depth): files about 1% smaller
  (up to 4% for graphics), encoding about 10% slower.
- PNG (and APNG) encoding leaves the rows unfiltered when that compresses better than the paeth filter, as it often
  does for graphics and screenshots: their files are up to 30% smaller (and encoded faster), decided by compressing
  samples of the rows both ways. Photos stay as they were, encoding them takes about 8% longer.

### Performance

- Lossy WebP encoding with `effort` 3 to 6 is about 25% faster: modes that can no longer beat the
  best one are dropped before their distortion and rate are computed. The files stay byte for byte what cwebp writes.

## 3.5.0

### Features

- `Image.encodeAVIF({ quality, alphaQuality, subsampling, effort })` encodes AVIFs: an AV1 encoder of its own (still
  pictures, intra coding) whose syntax mirrors the dav1d based decoder, so dav1d decodes its files to exactly the
  encoder's reconstruction. It chooses partitions (64x64 to 8x8), the intra modes (with their angle deltas), chroma
  from luma, palettes (for screenshots and graphics) and the transform types by rate and distortion, quantizes the
  coefficients by rate and distortion, and picks the loop filter level and up to 8 CDEF strengths (per 64x64 block) by
  the filtered image. On photos its files are within a few percent of libaom's (avifenc's default speed) at the same
  PSNR, but encoding takes about 10 times as long. `quality` (0-100, default 60) maps to the quantizer like avifenc's
  -q; 100 is lossless (RGB, identity matrix). Greyscale images are encoded as monochrome. Transparency is a monochrome
  alpha image, lossless by default (`alphaQuality`); the colors of fully transparent pixels are smoothed (unless
  lossless), which costs fewer bits. `subsampling`: '4:4:4' (default) or '4:2:0'. `effort` (0-2, default 1): how many
  modes and partitions are tried.
- `Image.encodeJXL()` encodes lossless JPEG XLs: ported from libjxl's fast lossless encoder, the codestream is byte for
  byte what `cjxl -e 1` writes on CPUs with AVX2 or NEON (libjxl's output depends on the CPU: it works in chunks of 16
  pixels there, of 8 without SIMD, of 32 with AVX-512). Images of at most 511 colors besides black get a palette,
  others YCoCg; greyscale images are encoded as one channel, alpha only if the image has transparency. Unlike libjxl,
  two colors whose hashes collide within 8 pixels don't end up as one (libjxl then writes a palette that loses one of
  them; such images are encoded with YCoCg instead).

### Performance

- JPEG XL decoding is about 25% faster: lossy 2048x1536 images take about 0.87 s instead of 1.2 s, lossless ones of
  the default effort 2.6 s instead of 3.7 s. The output is the same, except for rounding: linear light becomes sRGB
  like libjxl does (a rational polynomial of the square root instead of a power).

## 3.4.0

### Features

- `Image.decode` reads BMPs, ICOs and CURs, QOIs, Netpbm images (PBM, PGM, PPM, PAM, PFM) and Radiance HDRs, and
  `ImageType` recognizes them (`'bmp'`, `'ico'`, `'cur'`, `'qoi'`, `'pnm'`, `'hdr'`; `ImageType.isBMP` etc.):
  - BMPs of 1, 2, 4, 8, 16, 24, 32 and 64 bits, with channel masks of any size (scaled to full white, not shifted),
    alpha, RLE4 and RLE8 (pixels they skip are transparent, like in browsers), embedded JPEGs and PNGs, top-down rows,
    and OS/2's headers. Matches BMP Suite's reference images (32-bit channels wider than 8 bits within 1, they're
    rounded). Not supported: OS/2's Huffman and RLE24 compression.
  - Icons and cursors decode their largest image (of those as large, the one with the most bits): bitmaps with their
    AND masks (32-bit ones with alpha, unless it's zero everywhere), or PNGs.
  - Netpbm: plain and raw, samples of up to 16 bits, PAM's tuple types.
  - Radiance HDRs: RGBE and XYZE, every orientation, both run length encodings.
- `Image.decode` reads AVIFs, and `ImageType` recognizes them (`'avif'`, `ImageType.isAVIF`). The AV1 decoder is
  ported from dav1d and decodes exactly like it: 4:2:0, 4:2:2, 4:4:4 and monochrome, 8, 10 and 12 bits, every intra
  coding tool (palettes, intra block copy, filter intra, chroma from luma, quantizer matrices, lossless, 128x128
  superblocks, tiles), every post filter (deblocking, CDEF, superres, loop restoration) and film grain. The container:
  the primary item or a grid of them, alpha (also premultiplied, or one per grid tile), the crop, rotation and
  mirroring properties (`clap`, `irot`, `imir`), the color description of `colr`, and the first frame of image
  sequences (also from `Animation.decode`). Converted to RGB like libavif does, so the pixels are libavif's; HDR
  AVIFs (PQ and HLG, BT.2020 and Display P3 primaries) are converted to sRGB with `toneMapping`. Not supported:
  frames that use other frames (inter frames): image sequences only give their first frame, and of layered images
  whose shown layer is inter coded the highest intra coded layer is shown if it has the image's size (else they
  throw).
- `Image.decode` reads JPEG XLs, `Animation.decode` their animations (composited frames, durations, loop count), and
  `ImageType` recognizes them (`'jxl'`, `ImageType.isJXL`). Ported from jxl-oxide and libjxl: bare codestreams and the
  container (`jxlc`, `jxlp`), Modular (meta-adaptive trees, every predictor including the self-correcting one,
  reversible color transforms, palettes with delta and implicit colors, squeeze, LZ77) and VarDCT (every varblock type,
  chroma from luma, adaptive LF smoothing, chroma subsampled JPEG recompression), progressive passes and LF frames,
  Gaborish and the edge-preserving filter, patches, splines, noise, upsampling, cropped and blended frames and reference
  frames, alpha (also premultiplied), spot colors, CMYK, the orientation. XYB images are rendered to sRGB, HDR ones (PQ,
  HLG, or brighter than SDR white) tone mapped with `toneMapping`; others stay in their color space, CMYK ones become
  their colors times black (like CMYK JPEGs). Every file of the JPEG XL conformance suite decodes within 1 of libjxl's
  djxl (as 8-bit sRGB; but djxl ignores black without a CMS). Not supported: ICC profiles aren't applied, previews are
  skipped.
- `Image.encodeWebP({ quality })` encodes lossy WebPs (VP8, with a losslessly compressed alpha plane if the image
  isn't opaque): ported from libwebp's encoder with its default settings, the VP8 bitstream is byte for byte the one
  cwebp writes for the same quality (0-100). `effort` (0-6, default 4) is cwebp's `-m`: 0-2 decide by distortion only
  and are several times faster, 5-6 search harder for smaller files. Without a quality WebPs stay lossless.
  `Animation.encodeWebP({ quality, effort })` encodes lossy frames the same way.
- `DecodeOptions.toneMapping`: HDRs', PFMs' and HDR AVIFs' and JPEG XLs' light can be brighter than (SDR) white. By
  default (`'reinhard'`) the brightest parts are compressed like Reinhard's extended tone mapping operator does, the
  brightest pixel becomes white (without the operator's automatic exposure, which turns night scenes grey); images no
  brighter than white stay as they are. `'clamp'` clamps everything brighter than white instead. Either way the result
  is sRGB.
- `Image.encodeBMP`, `Image.encodeQOI` and `Image.encodePNM`:
  - BMPs with a palette of 2, 16 or 256 colors if an opaque image has at most that many, else 24-bit, or 32-bit with
    an alpha mask (a version 4 header) if the image has transparency
  - QOIs byte for byte like the reference encoder (3 channels if the image is opaque)
  - PBM for black and white images, PGM for greyscale ones, PPM, or PAM if the image has transparency

### Fixes

- TrueType hinting matches FreeType's in more fonts: SPVTL, SFVTL and SDPVTL set their vectors from the second point
  to the first (they pointed the other way), S45ROUND rounds to FreeType's 45° grid, ISECT and ALIGNPTS compute like
  FreeType's integer arithmetic. (Found by a test font using every instruction, compared with FreeType point for point.)
- `rand`: the alternates picked at random are the ones HarfBuzz picks (its random state wraps around at 2^32).
- `Image.renderSVG`: spaces around presentation attribute values (`fill="  url(#gradient) "`) are ignored, as in CSS.

## 3.3.0

### Features

- `ResizeOptions.fast` (default `true`): bilinear and area resizing (down to about a third of the size, and
  enlarging) round to 8 bits between the two passes, so both passes share their multiplications between two channels.
  `fast: false` keeps the more precise results of 3.2.1.
  - Opaque images: halving a 1920×1080 photo takes 12 instead of 15 ms, doubling it 61 instead of 80 ms. About 10-25%
    of the channel values differ from 3.2.1, by at most 1.
  - Transparent images are premultiplied to 8 bits, like browsers do: halving takes 24 instead of 43 ms, doubling 103
    instead of 260 ms. What shows once they're composited differs from 3.2.1 by up to about 2 steps (alpha by at most 2),
    the color of pixels that are almost transparent can differ more.
- `RotateOptions.fast` (default `true`): rotations by angles that aren't multiples of 90° sample with 8-bit weights
  on 8-bit premultiplied pixels, two channels per multiplication, and skip the parts of each row outside the source.
  Rotating a 1920×1080 photo by 30° takes 51 instead of 119 ms (61 instead of 114 ms with alpha). Opaque pixels stay
  within 1 of 3.2.1 (0.5-2% of the values differ), what shows of translucent ones (also the faded edges) within
  about 2.5 steps. `fast: false` keeps the precise sampling.
- `Image.renderText` takes several fonts by priority (`[text, emoji]`): every character comes from the first font that
  has it, the first font sets the line height. Color glyphs keep their colors: COLR version 0 layers with CPAL
  palettes (e.g. Twemoji), CBDT/CBLC bitmaps (e.g. Noto Color Emoji, which now loads at all, it has no outlines) and
  sbix bitmaps (Apple's format).
  Invisible characters like joiners and variation selectors take no room, as in browsers.
- `Image.renderText` shapes text in every script like browsers do (a port of HarfBuzz's OpenType shaping, glyph for
  glyph and position for position the same as HarfBuzz 14.6 on the tested texts):
  - right to left and bidirectional text (the Unicode Bidirectional Algorithm): Arabic, Hebrew and others, mixed with
    left to right text and numbers, brackets mirrored
  - joining scripts (Arabic, Syriac, N'Ko, Mongolian, Adlam, ...), with presentation forms for fonts without shaping
    features
  - Indic scripts (Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam) with their
    conjuncts, reph and matra reordering, Khmer, Myanmar, Thai and Lao, Hangul syllables, and the scripts of the
    Universal Shaping Engine (Sinhala, Tibetan, Javanese, Balinese and many more)
  - all GSUB and GPOS lookups: mark positioning (diacritics, vowel signs), cursive attachment, kerning, contextual
    substitutions and positioning; the kern table for fonts without GPOS kerning, and marks placed by their combining
    class for fonts without mark positioning
  - emoji sequences (skin tones, flags, keycaps, families and other joined ones) become one glyph, from the first font
    that has all of their characters; the emoji variation selector picks a color glyph (❤️ in an emoji font rather than
    the text font's ❤)
  - text wraps at the line break opportunities of the Unicode Line Breaking Algorithm (also in CJK text and before
    or after punctuation, not only at spaces), words wider than a line between grapheme clusters; each line is
    shaped and ordered by itself
  The Unicode data (properties of version 18.0) with the bidirectional algorithm and line breaking add about 39 kB
  (gzipped) to the package, the shaping about 39 kB.
- `Image.renderText` renders COLR version 1 color glyphs (e.g. Noto-COLRv1): solid colors, linear, radial and sweep
  gradients (pad, repeat, reflect), glyph outlines as masks, transforms and all composite modes; variable paints with
  their default values. They are rendered at four times the size and scaled down, so layers sharing an edge don't let the
  ones below show through. Fonts with both prefer them over their other color glyphs, like browsers.
- `Image.renderText` composes combining sequences (e + ◌́ to é, as in text from macOS) where the font has the composed
  character, and decomposes characters the fonts lack where one has their parts, like HarfBuzz. Fallback fonts are
  chosen per grapheme cluster (UAX #29).
- Fallback fonts are only loaded when the text needs them, and glyphs (also decoded and scaled emoji bitmaps) are
  kept per font and size across calls.
- `DecodeOptions.maxPixels` and `AnimationDecodeOptions.maxPixels` (default 268,402,689, that's 16383², like sharp):
  larger images, and animations whose frames take more pixels together, throw a RangeError before anything that size
  is allocated. Tiny files declaring huge images (decompression bombs) could take gigabytes or kill the process: a
  250-byte JPEG of 65500x65500, a 115 kB GIF with 5000 frames on a 4000x4000 screen. `maxPixels: Infinity` lifts the
  limit. TIFFs also can't take more than 8 bytes of samples per pixel of the limit, or tiles much larger than the
  image.

### Performance

- Lossless WebP encoding is about 40% faster and decoding about 15% faster (1920×1080 photo: 735 instead of 1220 ms,
  82 instead of 95 ms), with identical output: the predictors run as one loop per mode instead of a switch per pixel,
  residual costs come from a table, and the LZ77 search hashes every pixel pair once.

- Decoding PNGs takes less memory (an 8000x8000 RGBA image: 785 instead of 1272 MB at most): the rows are unfiltered in
  place, and `Image.decode` keeps the decoded pixels instead of copying them. `Animation.decode` decodes still PNGs like
  images (10 times as fast for large ones), and composites APNG frames that replace pixels row by row.

### Fixes

- `Image.renderSVG`: SVGs with long malformed styles, `url()` references, lengths or colors (e.g. a stylesheet of
  200,000 characters without braces, which took a minute) parse in linear time instead of backtracking quadratically
  or worse in regular expressions. A style rule that isn't closed at the end of the stylesheet applies now, as in
  browsers.
- NaN and infinite arguments throw a RangeError naming the argument instead of silently drawing black, transparent
  or nothing: colors (`fill`, `setPixelAt`, `drawBox`, `drawCircle`, `trim`, `colorToAlpha`, `Image.gradient`, the
  text and stroke colors, `Image.rgbaToColor` and the other color conversions, so `Image.rgbToColor(NaN, 0, 0)` is no
  longer black), coordinates and sizes (`getPixelAt`, `crop`, `composite`, `drawBox`, `drawCircle`, `contain`),
  angles and amounts (`rotate`, `hueShift`, `roundCorners`, `fisheye`, `cropCircle`), infinite factors (`opacity`,
  `red`, `lightness`, `brightness`, `contrast`, `gamma`, ...), the PNG compression and JPEG quality, the font size,
  frame durations and offsets, and loop counts. Numeric strings keep working. `TextLayout`'s `maxWidth` and `maxHeight`
  accept `Infinity` (no limit), NaN throws instead of meaning no limit.
- The outline of `Image.renderText` (`strokeWidth`) showed through translucent text, it now only shows around the
  glyphs (opaque text renders as before).
- The outline of `Image.renderText` follows the glyphs' antialiased edges instead of their pixels, so it is smooth
  rather than stepped, and it reaches exactly `strokeWidth` beyond the edge.
- `Image.renderText` threw for text without anything to show (empty, only spaces), it now renders a transparent pixel
  wide.
- Damaged fonts no longer take unbounded memory or time: glyphs with contour end points that don't increase render
  empty (as in FreeType), composite glyphs can't contain themselves (also when hinting), and outlines have a size
  limit. Reading past the end of damaged or truncated font data throws "Font: damaged or truncated font data" instead
  of a RangeError, and text larger than 2^28 pixels throws.
- Glyph outlines reaching far outside their bitmap rasterize correctly (the parts outside used to change the slope of
  the edges inside).
- Damaged images throw "Image: damaged or truncated image data" (with the original RangeError as its cause) instead
  of RangeErrors from reading past their end. JPEGs with more than 4 components are rejected (each took memory the size
  of the image).
- `blur` and `sharpen` hung with an infinite radius, they throw a RangeError now; huge finite radii take as long as
  small ones (`blur(1e9)` took minutes).
- `Image.renderSVG` against denial of service: elements rendered through `<use>` references multiplying each other
  ("billion laughs", a billion rectangles from a 1 kB file) are limited to 100,000 (like librsvg), dash patterns of
  more than a million dashes stroke solid (like Skia) instead of taking any amount of memory, and arbitrarily deep
  nesting no longer overflows the stack.

## 3.2.1

### Performance

- Resizing is 2-4 times faster for opaque images with bilinear and area resizing (halving a 1920×1080 photo: 15 instead
  of 49 ms), and 20-40% faster otherwise: the arithmetic is integer, the vertical pass runs first, and for opaque
  images two channels share a multiplication. Results differ from 3.2.0 by at most 1 per channel (more only in the
  invisible color of pixels that are almost fully transparent).
- `clone()` is about 50% faster.
- `blur()` is about 2.4 times faster (1920×1080 photo: 86 instead of 205 ms): the three box blurs run on the pixels as
  32-bit words, two channels per sum. Results differ from 3.2.0 by at most 1 per channel (2 for radii above 10).
  Transparent images are blurred premultiplied in 8 bits, like browsers do: the color of pixels that are almost
  transparent can differ more, what shows when they're composited stays within 2 steps.
- Decoding GIF animations is about 35% faster, with identical results: frames are composited from their color
  indices instead of an RGBA copy of each, and the composited frames aren't copied again.

### Fixes

- Enlarging with `RESIZE_AREA` left transparent rows and columns where a pixel's center fell right on the edge of the
  filter.

## 3.2.0

### New

- **Options objects**: every method with optional arguments takes them as an object too, e.g.
  `image.resize(100, 100, {mode: Image.RESIZE_BICUBIC})`, `image.composite(logo, {x: 10, y: 10, opacity: 0.5})`,
  `Image.renderText(font, 32, 'Hi', {color: 0xff0000ff, strokeWidth: 2})`, `new Frame(10, 10, {duration: 50})`,
  `animation.encodeGIF({quality: 80})`. Options can be left out or added without counting positions; the positional
  arguments keep working until 4.0.
- **Smaller animations**: `encodeGIF()`, `encodeAPNG()` and `encodeWebP()` store each frame as the area that changed
  since the frame before, with unchanged pixels transparent where that compresses better, and merge identical
  frames. Re-encoding 762 decoded animations (which have every frame as a full image) took 51% (GIF), 63% (APNG) and
  54% (WebP) of the bytes in total; the less moves, the smaller a file gets, ones where everything moves stay about
  the same. Large animations encode faster, small ones up to about twice as slow. The files show the same animation as
  before, but don't decode to the same frames anymore: `{optimize: false}` stores the frames as they are.
- **`Animation.frames`**: the frames of an animation as an array, to use instead of the animation itself (see
  Deprecated). Changing it (`push()`, `splice()`, …) changes the animation, and it can be replaced as a whole.
- **Metadata in every format**: `encodeJPEG()`, `encodeWebP()`, `encodeTGA()` and, for animations, `encodeGIF()`,
  `encodeAPNG()` and `encodeWebP()` take the same metadata as `encode()` (now called `Metadata`), as the `metadata`
  option: `image.encodeJPEG({quality: 80, metadata: {author: 'me'}})`. Each format stores
  the fields it has a place for: Exif and a comment for JPEG, Exif for WebP, comments for GIF, the extension area for
  TGA, text chunks for PNG and APNG. Like PNGs, all files name ImageScript and its version as the software and
  include the creation time by default; `{software: ''}` leaves the software out.
- **`trim(color, options)`**: removes borders of one color, like the empty space around rendered text or a solid
  background around a logo. Without a color, the top left pixel's is used; `tolerance` also trims near colors (e.g.
  JPEG artifacts). Frames keep their position.

### Performance

- GIF decoding is about 25% faster, with identical results: indices become colors through a lookup table, LZW
  strings are written without bounds checks unless they run past the image.
- SVG rendering is about 15-20% faster, with identical results: groups with opacity, clip paths, masks and nested
  viewports are composited only where they painted.
- PNG decoding is about 25% faster and encoding about 10% faster, with identical results: the paeth filter is
  computed without branches, 8-bit RGB images are converted without per-sample function calls.
- Lossless WebP encoding is about 15% faster, with identical files: backward reference candidates that can't be
  longer are skipped, the per-channel predictor helpers are unrolled.
- Resizing (bilinear, bicubic and area) is about 10% faster, with identical results.

### Deprecated

- **Animations as arrays**: `Animation` (and `GIF`) extend `Array`, so `animation[0]`, `animation.length` and
  `animation.map()` work on the frames. In 4.0 they won't extend `Array` anymore, which makes array methods
  unambiguous (`map()` can return anything, so it can't return an animation): use `animation.frames`, an array of
  the frames that changes the animation when it's changed.
- **`PNGMetadata`**: renamed to `Metadata`, the old name stays an alias until 4.0.

### Fixes

- TGA encoding: run length encoded packets end with the row, as TGA 2.0 requires. Before, packets could span rows,
  which some readers reject (Pillow fails with "buffer overrun").
- PNG text metadata: text that isn't Latin-1 (like `©` is, but `Ⓒ` or emoji aren't) is written into `iTXt` chunks as
  UTF-8 instead of `tEXt`, where readers showed it garbled; text chunks come before the image data, where all readers
  look for them.
- An invalid `creationTime` throws a `RangeError` instead of writing "Invalid Date".

## 3.1.0

### New

- **WebP decoding**: lossy, lossless, with alpha and animated (#19, #20). Still images decode with `Image.decode()`,
  animated ones with `Animation.decode()`. The output is bit-exact with libwebp (checked against libwebp's test
  vectors and their reference checksums).
- **WebP encoding** (lossless): `Image.encodeWebP()`, typically 20-30% smaller than PNG.
- **APNG** decoding and encoding (#6): `Animation.decode()` reads animated PNGs (broken animations fall back to the
  default image, like browsers do), `Animation.encodeAPNG()` writes them with full alpha. `Image.decode()` still
  returns an APNG's default image.
- **`Animation`**, the base class of `GIF`: an array of frames that decodes GIF, APNG and WebP
  (`Animation.decode()`) and encodes `encodeGIF()`, `encodeAPNG()` and `encodeWebP()`. `GIF` keeps its API.
- `decode()` returns animated WebPs as `Animation`; `ImageType` recognizes WebP (`isWebP()`, `getType() === 'webp'`).
- **TGA** decoding and encoding (#21): color mapped, truecolor and greyscale, uncompressed and run length encoded, all
  four origins. `Image.decode()` recognizes TGAs by their header (they have no magic number), `encodeTGA()` writes
  run length encoded 24/32 bit files.
- **`colorToAlpha(color, options)`** (#39): makes a color transparent like GIMP's "Color to Alpha", antialiased edges
  become translucent instead of keeping a fringe of the removed color. Without a color, the top left pixel's is used.
  The color is removed everywhere in the image, not only from a connected background.
- **TrueType hinting** (#31): `renderText()` runs the hinting instructions of TrueType fonts, which align stems and
  edges with the pixel grid for crisper small text, like Windows renders it. Hinted outlines match FreeType's classic
  interpreter point for point, glyphs of hinted fonts are placed on whole pixels. Fonts without instructions (and
  CFF/OpenType outlines) render as before; `renderText(..., {hinting: false})` turns it off.

### Deprecated

- **`GIF`**: use `Animation`, which works the same and also handles APNG and WebP (`new GIF(frames).encode()` becomes
  `new Animation(frames).encodeGIF()`, `GIF.decode()` becomes `Animation.decode()`). `GIF` will be removed in 4.0.

### Fixes

- Text rendering: glyph outlines touching the left edge of their bitmap could come out inverted (a rasterizer
  rounding issue); hinting made it common

## 3.0.0

ImageScript is now written in TypeScript and has no WebAssembly or native binaries anymore. Every codec and renderer
was rewritten, the npm package shrank from 3 MB to about 120 kB, and it installs and runs on any platform Node.js
supports (including Alpine/musl and bundled serverless functions).

On JSR, `@matmen/imagescript` is now the same package as on npm (it used to be the Deno-only 1.x with WebAssembly),
published from the TypeScript sources with every release: `deno add jsr:@matmen/imagescript`.

### Breaking changes

- **Node.js 22.13 or newer is required.** The package is ES modules only; `require('imagescript')` keeps working
  through Node's `require(esm)`.
- **All coordinates are 0-based.** `getPixelAt`, `setPixelAt`, `getRGBAAt`, iteration, `fill` callbacks, `drawBox`
  and `drawCircle` used 1-based coordinates while `crop` and `composite` used 0-based offsets. Code that addressed
  pixels starting at 1 now has to subtract 1; out of range coordinates throw.
- **WebP encoding and `encodeWEBP()` were removed**, use `encode()` (PNG) or `encodeJPEG()`.
- **`invertSaturation()` and `invertHue()` were removed.** `invertHue()` mirrored the hue (`h -> 1 - h`); for the
  complementary color use `hueShift(180)`.
- **The experimental `imagescript/v2` API was removed.**
- **`TextLayout` alignment options are named correctly:** `horizontalAlign` takes `left`/`center`/`right`,
  `verticalAlign` takes `top`/`middle`/`bottom`. Values passed under the old (swapped) names are still accepted.
  Alignment and `wrapStyle: 'char'` actually work now, which changes the output of code that set them.
- **`GIF.encode(quality)`** scales the palette size: 1 = 8 colors, 50 = 55, 90 and above = 256.
- **`GIF.decode`** returns the GIF's real loop count (it always returned -1); GIFs without a loop extension play once (0).
- **Resizing defaults to bilinear filtering** (`Image.RESIZE_BILINEAR`) instead of nearest neighbor, which aliased
  badly when shrinking photos. Pass `Image.RESIZE_NEAREST_NEIGHBOR` for pixel art; it now samples the pixel centers,
  which shifts its output by up to a pixel. `RESIZE_AUTO` rounds the computed side instead of flooring it.
- **`drawCircle()`, `cropCircle()` and `roundCorners()` are antialiased.** `drawCircle(x, y, r)` is centered on the
  center of pixel (x, y) and has a radius of exactly `r`. `cropCircle(max, feathering)`: `feathering` is now the share
  of the radius (0..1) over which the edge fades out; it used to fade the whole circle.
- **`dominantColor()`** groups the colors into clusters (median cut and k-means) and returns the average color of the
  largest one, instead of the most common bucket of a fine HSL histogram (which returned shifted colors, e.g. `#fb0000`
  for pure red, and let small flat areas beat large varied ones). `bwThreshold` (still 0-64) now ignores colors whose
  channels are all below / above the threshold, so dark saturated colors like navy are no longer discarded as black.
- **Text is laid out with subpixel precision and kerning** (GPOS and kern tables). Glyph advances used to be rounded
  up to whole pixels, so text gets narrower and more evenly spaced.
- **`encode()`** writes the smallest lossless PNG color type: a palette for images with up to 256 colors, otherwise
  greyscale or RGB, with an alpha channel only if needed. Rows of non-palette images are paeth filtered, which makes
  photos about 25% and gradients up to 95% smaller. Compression uses the runtime's native zlib when available
  (node:zlib), which is several times faster than the JS fallback.
- **JPEGs, TIFFs and PNGs are rotated/mirrored as their orientation tag says**, like browsers display them. Photos
  taken with a rotated camera used to come out sideways. PNGs take it from the eXIf chunk, or without one from
  ImageMagick's Exif text or the XMP packet (which browsers ignore). `Image.decode(data, {applyOrientation: false})` keeps the
  stored pixels.
- **`rgbaToColor()` / `rgbToColor()` round and clamp the components** to 0..255. Out of range values used to wrap
  around (256 became 0) and fractions were truncated.
- **`Frame.disposalMode` returns the mode's name** (`'keep'`, ...), matching the `Frame.DISPOSAL_*` constants and what
  it is set to; it used to return the numeric id.
- **`invertValue()`** inverts the HSV value (the brightest channel `v` becomes `255 - v`, black becomes white). It used
  to invert HSL lightness, which `invertLightness()` does now.
- **`rotate()`** is documented as counterclockwise, which it always was.
- **`averageColor()`** weights pixels by their opacity.

### Fixes

- `rotate(90)` / `rotate(270)` scrambled non-square images (#29); free rotation lost the image edges
- `composite()` darkened semi-transparent pixels drawn onto transparent ones
- `crop()` read pixels from the next row when the region exceeded the image
- `drawBox()` threw when the box was outside the image
- `cropCircle(max)` ignored `max`
- `roundCorners()` was asymmetric and did nothing to the right/bottom corners for fractional radii
- `Frame.resize()` returned a frame without its duration, offsets and disposal mode; `Frame.clone()` returned an Image
- `GIF.slice()` without an end, `GIF.map()` and `GIF.filter()` threw
- `GIF.resize()` stretched partial frames to the full size
- `encode({...metadata})` ignored the metadata
- `fisheye()` shifted the image by a pixel
- HSL conversions truncated instead of rounding, so `lightness(1)`, `saturation(1)` or `hueShift(360)` changed the
  image and repeated adjustments drifted darker; negative hues (e.g. `hueShift(-300)`) produced wrong colors
- `cover()` could return an image a pixel smaller than requested, `contain()` one a pixel smaller than the box
- Big endian TIFFs weren't recognized, and most TIFFs failed to decode
- Text alignment was ignored (#37)
- Assigning `image.bitmap` left `getPixelAt()` and other methods reading the old pixels
- GIF frame durations were truncated to centiseconds (16 ms became 10 ms), they are rounded now
- `invert()`, `dominantColor()`, `rotate()`, `hueShift()`, `lightness()`, `saturation()` and the other HSL based
  functions are several times faster; PNG decoding uses native zlib when available

### New

- `blur(radius)` (gaussian, radius = standard deviation like CSS' `blur()`) and `sharpen(amount, radius)` (unsharp mask)
- `brightness(factor)`, `contrast(factor)`, `gamma(gamma)`, `greyscale()` (ITU-R 601 luma, like Pillow) and `sepia()`
- `composite(source, x, y, {opacity, mode})` with the blend modes of CSS' `mix-blend-mode` (`multiply`, `screen`,
  `overlay`, `darken`, `lighten`, `color-dodge`, `color-burn`, `hard-light`, `soft-light`, `difference`, `exclusion`)
  and `add`
- Outlined text: `renderText(font, size, text, color, layout, {strokeWidth, strokeColor})`
- `invertLightness()`, which does what `invertValue()` used to do (invert HSL lightness)
- `encodePNG()`, an alias of `encode()`
- Options objects as an alternative to positional arguments: `cropCircle({max, feathering})`,
  `dominantColor({ignoreBlack, ignoreWhite, threshold})`, `rotate(angle, {resize})`
- `Frame.DISPOSAL_ANY`; `ImageType.isPNG()` and the other checks accept any binary data, not only a `DataView`
- Parameter names describe what they are: `red/green/blue(factor)`, `renderText(font, size, ...)`, `fisheye(strength)`
- Resize modes `Image.RESIZE_BILINEAR` (default), `Image.RESIZE_BICUBIC` and `Image.RESIZE_AREA`, all usable with
  `resize`, `scale`, `contain`, `fit`, `cover` and `GIF.resize`

### Codecs

- PNG: all color types and bit depths, interlacing, tRNS transparency, checksum validation; inflating uses the
  runtime's native zlib when available
- JPEG: baseline and progressive decoding (bit-exact with libjpeg-turbo), encoding with optimized Huffman tables
- GIF: encoding with a median cut quantizer and dithering, tolerant decoding
- TIFF: strips and tiles, LZW/deflate/PackBits/JPEG compression, 1-32 bit and float samples, CMYK and YCbCr, BigTIFF
- Fonts: TrueType and OpenType (CFF) outlines; much faster for large fonts
- SVG: shapes, paths, transforms, use/symbol, CSS, gradients, strokes, clip paths and masks. Text, images, filters
  and patterns are not rendered.
