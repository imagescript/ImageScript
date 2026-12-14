import * as png from './codecs/png.ts';
import * as jpeg from './codecs/jpeg.ts';
import * as tiff from './codecs/tiff.ts';
import * as webp from './codecs/webp.ts';
import * as gif from './codecs/gif.ts';
import * as tga from './codecs/tga.ts';
import * as bmp from './codecs/bmp.ts';
import * as ico from './codecs/ico.ts';
import * as qoi from './codecs/qoi.ts';
import * as netpbm from './codecs/netpbm.ts';
import * as hdr from './codecs/hdr.ts';
import * as avif from './codecs/avif.ts';
import * as avifEnc from './codecs/avif-enc.ts';
import { availableThreads } from './util/threads.ts';

// (worker threads: the processors available, at most 8)
const defaultThreads = (): number => Math.max(1, Math.min(availableThreads(), 8));
import * as jxl from './codecs/jxl.ts';
import type { ToneMapping } from './codecs/hdr.ts';
import * as quantize from './codecs/quantize.ts';
import * as textRenderer from './render/text.ts';
import * as svgRenderer from './render/svg.ts';
import { BinaryData, view, isBinaryData } from './util/mem.ts';
import { cicpTransform, colorSpaceTransform, profileTransform } from './util/icc.ts';
import { ImageType } from './image-type.ts';
import { textLayout, TextLayoutOptions } from './text-layout.ts';
import { Metadata, resolveMetadata, pngText, exifData, gifComments } from './metadata.ts';
import { encode as utf8 } from './util/utf8.ts';
import { resample, BOX, TRIANGLE, CUBIC, type Region } from './util/resample.ts';
import { gaussianBlur, boxBlurRGBA, premultiply, unpremultiply } from './util/blur.ts';
import { Colors, wrapHue, hue2rgb } from './colors.ts';
import { allocate, scaleFactor, instance, shown, isOptions, checkOptions, finite, nonNegative, atLeast, positive, pixels, coordinate, cropBounds, unitInterval, oneOf, pixelLimit, checkThreads, gainMapEmbed, sizeHint, boolean, color as checkColor, quality as checkQuality, effort as checkEffort, compressionLevel } from './util/options.ts';
import { MAX_PIXELS, LimitError, decoding, checkGrowth, checkFormatSize } from './util/limits.ts';
import { GainMap } from './gainmap.ts';
import * as gain from './util/gain.ts';
import { multiply, invert } from './util/matrix.ts';
import { sampleAffine } from './util/affine.ts';
import { rotateBilinear } from './util/rotate.ts';
import * as gainMapCodec from './codecs/gainmap.ts';
import { describe } from './util/inspect.ts';

/** A color as a 32-bit RGBA integer (`0xRRGGBBAA`) */
export type Color = number;

/** Called with a pixel's (0-based) coordinates, returns its color */
export type ColorFunction = (x: number, y: number) => Color;

/**
 * The resampling filters of {@link Image.resize} and the other scaling functions (`image.resize({ width: 256, mode:
 * 'bicubic' })`):
 * - `'nearest-neighbor'`: each output pixel takes the nearest source pixel (hard pixels, for pixel art)
 * - `'bilinear'` (the default): when shrinking, the filter widens with the scale factor, so every source pixel
 *   contributes
 * - `'bicubic'`: Catmull-Rom, sharper than bilinear, especially when enlarging
 * - `'area'`: area averaging (box filter), every output pixel is the average of the source pixels it covers. Meant for
 *   shrinking
 */
export type ResizeMode = 'nearest-neighbor' | 'bilinear' | 'bicubic' | 'area';

/** Blend modes of {@link Image.composite}, named like CSS' mix-blend-mode values */
export type BlendMode = 'normal' | 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten' | 'color-dodge' | 'color-burn'
    | 'hard-light' | 'soft-light' | 'difference' | 'exclusion' | 'add';

/** Options of {@link Image.composite} */
export interface CompositeOptions {
    /**
     * The x position to place the source at
     * @defaultValue `0`
     */
    x?: number;
    /**
     * The y position to place the source at
     * @defaultValue `0`
     */
    y?: number;
    /**
     * Opacity of the source (0..1)
     * @defaultValue `1`
     */
    opacity?: number;
    /**
     * How the colors are mixed
     * @defaultValue `'normal'`
     */
    mode?: BlendMode;
}

/** How {@link Image.resize}, {@link Frame.resize} and {@link Animation.resize} fit an image into a box */
export type ResizeFit = 'fill' | 'inside' | 'contain' | 'cover';

/**
 * The size for {@link Image.resize}, {@link Frame.resize} and {@link Animation.resize}, and how to resize: a side
 * that is missing follows from the other one, keeping the aspect ratio
 */
export type ResizeToOptions = ResizeOptions & (
    | {
        /** The new width. Without it, it follows from the height */
        width?: number;
        /** The new height. Without it, it follows from the width */
        height?: number;
        /**
         * `'fill'` stretches to the exact size; `'inside'` keeps the aspect ratio and makes the image as large as fits
         * inside it, so one side can be smaller
         * @defaultValue `'fill'`
         */
        fit?: 'fill' | 'inside';
        /** Only with `fit: 'contain'` */
        background?: never;
    }
    | {
        /** The exact width of the box */
        width: number;
        /** The exact height of the box */
        height: number;
        /** Keeps the aspect ratio and pads to the exact box */
        fit: 'contain';
        /**
         * For `'contain'`, the color of the bars
         * @defaultValue `0x00000000` (transparent)
         */
        background?: Color;
    }
    | {
        /** The exact width of the box */
        width: number;
        /** The exact height of the box */
        height: number;
        /** Keeps the aspect ratio and crops to the exact box */
        fit: 'cover';
        /** Only with `fit: 'contain'` */
        background?: never;
    }
);

type ResizeRuntimeOptions = ResizeOptions & { background?: Color };

/** Options of {@link Image.scale} and {@link Image.resize} */
export interface ResizeOptions {
    /**
     * The resizing mode
     * @defaultValue `'bilinear'`
     */
    mode?: ResizeMode;
}

/** Options of {@link Image.sharpen} */
export interface SharpenOptions {
    /**
     * How strongly to sharpen (0 does nothing)
     * @defaultValue `1`
     */
    amount?: number;
    /**
     * The radius of the blur the image is compared with (larger values sharpen coarser details)
     * @defaultValue `1`
     */
    radius?: number;
}

/**
 * How to reduce visible banding when an image is limited to a smaller set of colors ({@link Image.quantize},
 * {@link Image.encodeGIF}): `'none'` uses the nearest color; `'floyd-steinberg'` and `'atkinson'` spread small color
 * errors to nearby pixels; `'ordered'` uses a repeating pattern. Atkinson tends to give a higher-contrast result.
 */
export type DitherMethod = 'none' | 'floyd-steinberg' | 'atkinson' | 'ordered';

/** How colors are dithered when they are reduced to a palette: options of {@link Image.quantize} and the GIF encoders */
export interface DitherOptions {
    /**
     * How to spread small color changes across nearby pixels to make gradients look smoother with few colors, see
     * {@link DitherMethod}
     * @defaultValue `'floyd-steinberg'`
     */
    dither?: DitherMethod;
    /**
     * How strongly to apply dithering: `0` disables it (like `'none'`); `1` applies it fully
     * @defaultValue `0.85`
     */
    ditherStrength?: number;
}

/**
 * Options of {@link Image.quantize}: either `colors` or `palette` (TypeScript reports a call with both), and the
 * dithering
 */
export type QuantizeOptions = DitherOptions & ({
    /**
     * The maximum number of colors to keep (2-256). Images with fewer distinct colors keep them exactly; otherwise
     * ImageScript chooses a smaller set of representative colors. Give `palette` instead to choose exact colors.
     * @defaultValue `256`
     */
    colors?: number;
    /** Not with `colors`: give one of them */
    palette?: never;
} | {
    /**
     * A fixed palette (1-256 colors, e.g. a Game Boy's four greens). Every pixel is changed to the nearest palette
     * color by its red, green and blue values; transparency in palette colors is ignored
     */
    palette: Color[];
    /** Not with `palette`: give one of them */
    colors?: never;
});

/** The directions of {@link Image.flip} and {@link Animation.flip}: `'horizontal'` mirrors left and right, `'vertical'` top and bottom */
export type FlipDirection = 'horizontal' | 'vertical';

/** How {@link Image.transform} and {@link Image.rotate} sample the pixels between the source's */
export type TransformMode = 'nearest-neighbor' | 'bilinear' | 'bicubic';

/** The six values `[a, b, c, d, e, f]` of an affine transform */
export type AffineTransform = readonly [a: number, b: number, c: number, d: number, e: number, f: number];

// the sampling modes of Image.transform()
const TRANSFORM_MODES: readonly TransformMode[] = ['nearest-neighbor', 'bilinear', 'bicubic'];
const RESIZE_FITS: readonly ResizeFit[] = ['fill', 'inside', 'contain', 'cover'];
const CIRCLE_FITS: readonly NonNullable<CropCircleOptions['fit']>[] = ['contain', 'cover'];
const SUBSAMPLINGS: readonly string[] = ['4:4:4', '4:2:0'];
const QUANTIZATIONS: readonly string[] = ['standard', 'flat', 'mozjpeg'];
/** @internal */
export const TONE_MAPPINGS: readonly ToneMapping[] = ['reinhard', 'clamp'];
/** @internal */
export const FLIP_DIRECTIONS: readonly FlipDirection[] = ['horizontal', 'vertical'];

/** Options of {@link Image.transform} */
export interface TransformOptions {
    /**
     * The point the transform is applied around, in pixels: a rotation turns around it, a scale grows from it.
     * It only decides where the result lies on a canvas that stays as large as the image (`expand: false`)
     * @defaultValue The middle of the image
     */
    origin?: {
        /**
         * The x position of the point in pixels
         * @defaultValue Half the width
         */
        x?: number;
        /**
         * The y position of the point in pixels
         * @defaultValue Half the height
         */
        y?: number;
    };
    /**
     * Whether to make the image as large as the transformed one, which then fills it (a rotated image grows to fit its
     * corners, a skewed one gets wider). Without it, the image keeps its size and the parts outside are lost.
     * @defaultValue `true`
     */
    expand?: boolean;
    /**
     * How the pixels between the source's are sampled: `'nearest-neighbor'` (hard pixels, no smoothing, for pixel art),
     * `'bilinear'` (smooth), `'bicubic'` (sharper, slower, can overshoot a little at hard edges)
     * @defaultValue `'bilinear'`
     */
    mode?: TransformMode;
}

/** Options of {@link Image.dropShadow} */
export interface ShadowOptions {
    /**
     * How far to move the shadow to the right (negative values: to the left), in pixels
     * @defaultValue `0`
     */
    x?: number;
    /**
     * How far to move the shadow down (negative values: up), in pixels
     * @defaultValue `0`
     */
    y?: number;
    /**
     * How soft the shadow's edge is: the standard deviation of a gaussian blur in pixels, like {@link Image.blur}
     * @defaultValue `0`
     */
    blur?: number;
    /**
     * How far to grow the shadow's shape before blurring it, in pixels
     * @defaultValue `0`
     */
    spread?: number;
    /**
     * The shadow's color, its alpha is the shadow's opacity
     * @defaultValue `0x00000080` (50% black)
     */
    color?: Color;
    /**
     * Whether to make the image larger so the shadow isn't cut off. Without it, the image keeps its size and the part
     * of the shadow outside is lost
     * @defaultValue `true`
     */
    expand?: boolean;
}

/** Options of {@link Image.outline} */
export interface OutlineOptions {
    /**
     * The outline's width in pixels
     * @defaultValue `1`
     */
    width?: number;
    /**
     * The outline's color
     * @defaultValue `0x000000ff`
     */
    color?: Color;
    /**
     * Whether to make the image larger so the outline isn't cut off. Without it, the image keeps its size and the
     * outline is cut where the image ends
     * @defaultValue `true`
     */
    expand?: boolean;
}

/** The colors of a gradient, see {@link Image.linearGradient} */
export interface GradientOptions {
    /**
     * The colors along the gradient: their positions (0..1) and colors (`{ 0: 0xff0000ff, 0.5: 0xffff00ff, 1: 0x00ff00ff }`),
     * or just the colors, evenly spaced (`[0xff0000ff, 0x00ff00ff]`), like {@link Colors.gradient} takes them. A
     * position outside 0..1 is allowed, see {@link Colors.gradient}
     */
    stops: Record<number, Color> | Color[];
}

/** Options of {@link Image.linearGradient} */
export interface LinearGradientOptions extends GradientOptions {
    /**
     * The direction of the gradient in degrees, like CSS' `linear-gradient()`: `0` goes up, `90` to the right, `180`
     * down, `270` to the left. The first stop is at the start of the line through the center that touches the
     * corners
     * @defaultValue `180`
     */
    angle?: number;
}

/** Options of {@link Image.radialGradient} */
export interface RadialGradientOptions extends GradientOptions {
    /**
     * The x position of the center in pixels
     * @defaultValue The middle of the image
     */
    x?: number;
    /**
     * The y position of the center in pixels
     * @defaultValue The middle of the image
     */
    y?: number;
    /**
     * The radius of the last stop in pixels
     * @defaultValue The distance to the farthest corner
     */
    radius?: number;
}

/** The options every encoder that writes metadata has */
export interface EncodeOptions {
    /** Metadata to include, see {@link Metadata} */
    metadata?: Metadata;
}

/**
 * How the encoders that can carry a gain map (JPEG, AVIF, JPEG XL) write {@link Image.gainMap}, see their `gainMap`
 * option
 */
export interface GainMapEmbedOptions {
    /**
     * The map's quality (0-100, like the format's `quality`; for JPEG XL 100 is lossless)
     * @defaultValue `90`
     */
    quality?: number;
    /**
     * The map's size as a factor of the image's (0-1)
     * @defaultValue The map's own size
     */
    scale?: number;
}

/** Options of {@link Image.encodePNG}. `dither` and `ditherStrength` are only used with `colors` */
export interface PNGEncodeOptions extends EncodeOptions, DitherOptions {
    /**
     * The compression level (0-9), higher is smaller but slower
     * @defaultValue `4`
     */
    compression?: number;
    /**
     * Maximum threads for compression. Small images (under 2 MiB of pixel data) and runtimes without node:zlib (such as
     * browsers) use one thread
     * @remarks
     * The image is compressed in pieces of 1 MiB on node:zlib's thread pool, not in workers, so the file is the same
     * for any number of threads. Node's pool has 4 threads unless `UV_THREADPOOL_SIZE` says otherwise
     * @defaultValue The available processors, up to 8
     */
    threads?: number;
    /**
     * Lossy: the maximum colors in the palette (2-256, including transparency), each with its own transparency, so soft
     * edges and shadows stay soft. Makes photos with transparency and graphics with gradients much smaller. Images with
     * no more colors keep them exactly (the file is the same as without this option); otherwise ImageScript chooses
     * representative colors and applies `dither`. Fully transparent pixels lose their hidden color. The image itself
     * stays unchanged
     * @defaultValue None: the PNG is lossless
     * @remarks
     * Flat or smoothly shaded graphics without noise can be smaller as lossless PNGs, and dithering makes them larger:
     * try `dither: 'none'`, and compare
     */
    colors?: number;
}

/** Options of {@link Image.encodeTGA}: the metadata, which TGA keeps in its extension area */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface TGAEncodeOptions extends EncodeOptions {}

/** Options of {@link Image.encodeGIF}, and of {@link Animation.encodeGIF} with {@link GIFAnimationEncodeOptions} */
export interface GIFEncodeOptions extends EncodeOptions, DitherOptions {
    /**
     * The maximum colors in each frame's palette (2-256, including transparency). Frames with fewer colors keep them
     * exactly; otherwise ImageScript chooses representative colors
     * @defaultValue `256`
     */
    colors?: number;
}

/** Options of {@link Image.encodeJPEG} */
export interface JPEGEncodeOptions extends EncodeOptions {
    /**
     * The JPEG quality (0-100, 0 is the same as 1)
     * @defaultValue `90`
     */
    quality?: number;
    /**
     * How much color detail to keep: `'4:4:4'` keeps it all; `'4:2:0'` stores less color detail to make a smaller
     * file (often hard to notice in photos, but more visible around colored edges)
     * @defaultValue `'4:2:0'` up to quality 90, `'4:4:4'` above
     */
    subsampling?: '4:4:4' | '4:2:0';
    /**
     * Whether to write a progressive JPEG: the picture first appears blurry as a whole and sharpens while it loads, and
     * the file is about 3% smaller for photos. The pixels are the same, and encoding takes 1.1 to 1.3 times as long.
     * An embedded gain map stays a baseline JPEG
     * @defaultValue `false`
     */
    progressive?: boolean;
    /**
     * The quantization tables, which decide how coarsely each frequency is stored (not the colors, as in
     * {@link Image.quantize}): `'standard'` (the JPEG standard's) stores fine detail more coarsely than smooth areas,
     * which softens sharp edges and text first; `'flat'` uses the same step for every frequency, which keeps edges and
     * text clearer with fewer visible artifacts. At the same PSNR, files with `'flat'` were 3 to 30% smaller in a test of
     * photos and a screenshot; at the same SSIM they ranged from 21% smaller to 15% larger (a photo at a low quality).
     * The same `quality` makes a larger file with `'flat'`: lower it until the size matches (by about 15 to 25 around
     * quality 60 for photos). Qualities 96 to 100 give the same `'flat'` file. `'mozjpeg'` uses the table mozjpeg takes
     * by default (its table 3, from ImageMagick). Its values are limited to 255 (baseline), so below about quality 70 the
     * table differs from mozjpeg's default output, which allows larger values. The tables change the size and the
     * quality, so compare results at equal visual quality. Its output is not byte for byte the same as mozjpeg's. Not
     * used for the gain map
     * @defaultValue `'standard'`
     */
    quantization?: 'standard' | 'flat' | 'mozjpeg';
    /**
     * mozjpeg's overshoot deringing: it softens the ringing (gray halos) that JPEG draws around text and line art on
     * white. In 8×8 blocks with some samples at 255 (white in luma, saturated blue or red in chroma), the clipped maximum
     * may overshoot before the DCT. Other blocks are unchanged, so the file size can change. Not used for the gain map
     * @defaultValue `false`
     */
    deringing?: boolean;
    /**
     * The background color to combine with transparent pixels, since JPEG doesn't support transparency. Opaque images
     * are encoded as they are
     * @defaultValue `0x000000ff` (black)
     */
    background?: Color;
    /**
     * Whether to write the image's {@link Image.gainMap} (an Ultra HDR JPEG, brighter on HDR displays), or how.
     * @defaultValue `true` (written if there is one)
     */
    gainMap?: boolean | GainMapEmbedOptions;
}

/** Options of {@link Image.encodeWebP} */
export interface WebPEncodeOptions extends EncodeOptions {
    /**
     * Lossy compression (0-100): higher values usually preserve more detail but make larger files. `100`, like no
     * quality, encodes losslessly and keeps every pixel exact (`99` is the highest lossy quality)
     */
    quality?: number;
    /**
     * Compression effort (0-6): higher values usually take longer but may make smaller files. For lossless images,
     * `0` prioritizes speed; `2` and above spend more time reducing file size (lossless images are encoded the same at
     * `2` and above)
     * @defaultValue `2`
     */
    effort?: number;
    /**
     * For lossy compression: improve color detail around sharp edges (for example, red text on a blue background).
     * This can take longer and make graphics larger
     * @defaultValue `false`
     */
    sharpYuv?: boolean;
    /**
     * For lossy compression, the transparency (alpha) channel's quality (0-100). Lower values may make the image
     * smaller but can make transparency look less smooth
     * @defaultValue `100` (full quality)
     */
    alphaQuality?: number;
    /**
     * For lossless compression, the maximum worker threads to use. Small images or runtimes that cannot share memory
     * between workers use one thread
     * @remarks
     * Where workers can't start, the work runs on the calling thread with the same output. That includes browser pages
     * that aren't cross-origin isolated and ones that load the package from another origin (a CDN such as jsDelivr),
     * which browsers don't allow to start workers
     * @defaultValue The available processors, up to 8
     */
    threads?: number;
}

/** Options of {@link Image.roundCorners} */
export interface RoundCornersOptions {
    /**
     * The radius of the corners, 0 or more; one above half the smaller side is cut to that
     * @defaultValue A quarter of the smaller side
     */
    radius?: number;
}

/** Options of {@link Image.fisheye} */
export interface FisheyeOptions {
    /**
     * The distortion strength (exponent of the radial mapping), above 0: higher values bulge the center more. At 1 and
     * below, the picture shrinks into the middle of the image, and 0 or less would leave nothing of it (it throws)
     * @defaultValue `2`
     */
    strength?: number;
}

/** The limits, fonts and images of {@link Image.renderSVG}, part of {@link RenderSVGOptions} */
export interface SVGResourceOptions {
    /**
     * Maximum total pixels in the rendered output. Output over the limit throws a {@link LimitError} (a RangeError) before anything is
     * rendered. It's also the default of {@link SVGResourceOptions.maxLayerPixels} and
     * {@link SVGResourceOptions.maxImagePixels}. The work limits of rendering grow with it: see
     * {@link SVGResourceOptions.maxLayerPixels}
     * @defaultValue `268402689` (16383²); `Infinity` disables the limit
     */
    maxPixels?: number;
    /**
     * Maximum pixels of the layers rendering uses at once, the output's included. Groups with opacity, masks, clip
     * paths of nested viewports, filters and blend modes are each rendered into a layer of their own (up to the
     * output's size, 16 bytes per pixel) while their content is drawn, so deeply nested ones multiply the memory a
     * small SVG takes. Exceeding it throws a {@link LimitError} (a RangeError). With the defaults, rendering can take
     * about 90 bytes per pixel of `maxPixels` (64 for the layers, up to 20 for the images, 4 for the output): lower
     * `maxPixels` to bound it for untrusted SVGs.
     *
     * Three limits on the work of a render don't depend on these options, and grow with the size of the output (so
     * lowering `maxPixels` is what bounds them too). Each throws a {@link LimitError} when exceeded:
     * - Painting: shapes and layers may paint 2²⁸ pixels plus 64 per pixel of the output
     * - Paths: all paths together may be made of 2²⁵ points plus 4 per pixel of the output (curves flattened, each
     *   copy drawn through `<use>` counted, a command of a glyph outline 16), one path of 2²¹ (texts excepted)
     * - Filters: all the filters' primitives together may work on 2²⁵ pixels plus 16 per pixel of the output (a
     *   primitive counts its region's pixels once per pass: an `feConvolveMatrix` per 9 taps of its kernel, an
     *   `feTurbulence` per octave, an `feMerge` per node)
     * @defaultValue `4 * maxPixels`; `Infinity` disables the limit
     */
    maxLayerPixels?: number;
    /**
     * Maximum total pixels of the raster images the SVG references (data URIs and {@link SVGResourceOptions.images}),
     * decoded together; already-decoded {@link Image} values are used as supplied and don't count. Drawing an image
     * beyond the limit throws a {@link LimitError} (a RangeError)
     * @defaultValue `maxPixels`; `Infinity` disables the limit
     */
    maxImagePixels?: number;
    /**
     * Fonts for `<text>` (TrueType, OpenType or WOFF; not WOFF2 or some newer OpenType outline formats such as CFF2):
     * each text gets the face its `font-family`, `font-weight`, `font-style`
     * and `font-stretch` match best among them, by the names, weights and styles in the fonts (like browsers match
     * installed fonts). Generic families (`serif`, `sans-serif`, `monospace`, ...) are the first font that fits them,
     * other families and text without one get the first font's family; characters a face doesn't have come from the
     * other fonts (TrueType, OpenType or WOFF). Fonts the SVG embeds with `@font-face` (in data: URIs) are used too,
     * before these for their family names. Without any fonts text isn't rendered (an empty array is the same as no
     * option here; {@link Image.renderText} needs a font and throws for it). One font can be given without an
     * array. A font here that can't be read throws an Error, like in {@link Image.renderText}; a damaged font that the
     * SVG embeds is left out
     * @defaultValue `[]`
     */
    font?: BinaryData | BinaryData[];
    /**
     * Images for the `<image>` elements (and `feImage`) by their `href`, the same string the SVG uses: with
     * `images: { 'logo.png': bytes }`, `<image href="logo.png" .../>` draws the image. Values are encoded images (PNG,
     * JPEG, WebP, GIF's first frame, ...) or {@link Image}s, decoded like data URI images are, and only for the hrefs
     * the SVG references. Nothing else is read: no files and no URLs, so drawing an image whose href isn't given (and
     * isn't a data URI) throws, as does drawing one that can't be decoded. SVG documents can't be given this way, use a
     * data URI for them
     * @defaultValue `{}`
     */
    images?: Record<string, BinaryData | Image>;
}

/**
 * Options of {@link Image.renderSVG}: the size (one of `width`, `height` and `scale`, TypeScript reports a call with
 * more; by default the SVG's own size), and the limits, fonts and images (see {@link SVGResourceOptions})
 */
export type RenderSVGOptions = SVGResourceOptions & ({
    /**
     * The width in pixels, the height follows the SVG's aspect ratio
     * @defaultValue The SVG's own width
     */
    width?: number;
    /** Not with `width`: give one of `width`, `height` and `scale` */
    height?: never;
    /** Not with `width`: give one of `width`, `height` and `scale` */
    scale?: never;
} | {
    /** Not with `height`: give one of `width`, `height` and `scale` */
    width?: never;
    /** The height in pixels, the width follows the SVG's aspect ratio */
    height: number;
    /** Not with `height`: give one of `width`, `height` and `scale` */
    scale?: never;
} | {
    /** Not with `scale`: give one of `width`, `height` and `scale` */
    width?: never;
    /** Not with `scale`: give one of `width`, `height` and `scale` */
    height?: never;
    /**
     * A factor of the SVG's own size (`2` renders it twice as large)
     * @defaultValue `1`
     */
    scale: number;
});

/**
 * Options of {@link Image.renderText}: the font and size, the text color, the layout (wrapping, cutting off and alignment,
 * see {@link TextLayoutOptions}) and the style (see {@link TextStyleOptions})
 */
export interface RenderTextOptions extends TextStyleOptions, TextLayoutOptions {
    /**
     * TrueType (ttf/ttc), OpenType (otf) or WOFF font buffer to use (not WOFF2 or some newer OpenType outline formats
     * such as CFF2), or several by priority: every character comes
     * from the first font that has it (e.g. `[text, emoji]`), the first one sets the line height. Color glyphs (COLR
     * layers and paints, CBDT and sbix bitmaps, as in emoji fonts) keep their colors. Shaping includes bidirectional
     * layout, Arabic joining, and script-specific OpenType shapers for Indic scripts, Hebrew, Thai/Lao, Hangul, Khmer,
     * Myanmar and other Universal Shaping Engine scripts; other scripts use default OpenType shaping.
     */
    font: BinaryData | BinaryData[];
    /** Font size in pixels (per em) */
    size: number;
    /**
     * The text color
     * @defaultValue `0xffffffff`
     */
    color?: Color;
    /**
     * Maximum total pixels of the rendered image (the outline included): larger text throws a {@link LimitError} (a RangeError) before its
     * pixels are allocated
     * @defaultValue `268402689` (16383²); `Infinity` disables the limit
     */
    maxPixels?: number;
}

/** Options of {@link Image.decode}, {@link Animation.decode} and {@link decode} */
export interface DecodeOptions {
    /**
     * Whether to rotate or mirror the image according to its saved orientation information, so photos taken with a
     * rotated camera display upright. This applies to every animation frame too. AVIF's rotation and mirroring
     * (`irot`, `imir`) are part of the image in that format and always applied, like other AVIF decoders do
     * @defaultValue `true`
     */
    applyOrientation?: boolean;
    /**
     * Whether to use the image's embedded color profile (color information describing its pixels) to convert its
     * colors to sRGB, the standard used by most screens and browsers. Common RGB and gray profiles described by a
     * color matrix and tone curves are converted, as are AVIFs using other color ranges (such as Display P3 or BT.2020).
     * Colors outside sRGB are clipped. Profiles that rely on lookup tables, CMYK profiles and profiles already in
     * sRGB are left unchanged
     * @defaultValue `true`
     */
    applyColorProfile?: boolean;
    /**
     * The maximum total pixels to decode. An image declaring more pixels throws a {@link LimitError} (a RangeError) before its pixel buffer
     * is allocated, helping prevent a small or untrusted file from requesting an enormous amount of memory.
     * {@link Animation.decode} counts all frames together because each frame uses a full canvas (and at least 1024
     * pixels, for the memory a frame takes however small it is). The decoded image
     * takes 4 bytes per pixel (about 1 GiB at the default), and decoding needs more while it runs: for 8-bit images,
     * about 4-7 bytes per pixel for PNG, JPEG, WebP, GIF and the simpler formats, about 14 for AVIF and about 60 for
     * lossy JPEG XL on one thread, about 110 with worker threads (more with high bit depths). Lower it to bound the
     * memory of servers decoding untrusted files
     * @defaultValue `268402689` (16383²); `Infinity` disables the limit
     */
    maxPixels?: number;
    /**
     * How high-dynamic-range images (which can be brighter than a standard screen's white) become 8-bit sRGB.
     * `'reinhard'` gently compresses bright highlights so the brightest pixel becomes white; images that are not HDR
     * stay unchanged. `'clamp'` clips anything brighter than white
     * @defaultValue `'reinhard'`
     */
    toneMapping?: ToneMapping;
    /**
     * Whether to read extra HDR brightness data (a gain map) from supported JPEG, AVIF and JPEG XL images into
     * {@link Image.gainMap}. For animations, this also reads maps from supported JPEG XL frames
     * @defaultValue `true`
     */
    gainMap?: boolean;
    /**
     * Maximum worker threads for formats and image sizes that can be decoded in parallel. Small images may use one
     * thread because starting workers can take longer than decoding them
     * @remarks
     * Where workers can't start, the work runs on the calling thread with the same output. That includes browser pages
     * that aren't cross-origin isolated and ones that load the package from another origin (a CDN such as jsDelivr),
     * which browsers don't allow to start workers
     * @defaultValue The available processors, up to 8 (one in runtimes that cannot share memory between workers)
     */
    threads?: number;
    /**
     * The size the image is needed at, so a decoder that can decode at a smaller size does, which takes a fraction of the
     * time and memory: for thumbnails and previews. A JPEG decodes straight to 1/2, 1/4 or 1/8 of its size, the smallest
     * of those that is still at least `width` wide and `height` high; {@link Image.resize} the result to the exact size.
     * A side that is left out doesn't limit the size (without either, nothing is scaled). Other formats, and JPEGs that
     * aren't large enough, decode at their full size. The size is the one the image shows at, with the orientation
     * applied, like {@link Image.resize}'s
     * @example
     * ```ts
     * const image = await Image.decode(bytes, { sizeHint: { width: 400 } });
     * const thumbnail = image.resize({ width: 400 }); // exactly 400 wide
     * ```
     * @remarks The pixels are the same as libjpeg's at that scale (`djpeg -scale 1/2`, `1/4` or `1/8`).
     * {@link DecodeOptions.maxPixels} still counts the full size, and a gain map is scaled down with the image
     * @defaultValue None: the full size
     */
    sizeHint?: SizeHint;
}

/** The size of {@link DecodeOptions.sizeHint}: a decoded image that can be smaller is at least this large */
export interface SizeHint {
    /** The width the image is needed at, at least 1. Without it, the width doesn't limit the size */
    width?: number;
    /** The height the image is needed at, at least 1. Without it, the height doesn't limit the size */
    height?: number;
}

/** Options of {@link Image.encodeJXL} */
export interface JXLEncodeOptions extends EncodeOptions {
    /**
     * Lossy compression (0-100): higher values usually preserve more detail but make larger files; `100` is
     * lossless. Without this option, the image is encoded losslessly
     */
    quality?: number;
    /**
     * Compression effort (0-2): higher values usually take longer but may make smaller files. `0` prioritizes speed;
     * `2` spends the most time compressing (lossy images only: lossless images are encoded the same at `1` and `2`)
     * @defaultValue `1`
     */
    effort?: number;
    /**
     * Maximum worker threads for compression. Small images or runtimes that cannot share memory between workers use
     * one thread
     * @remarks
     * Where workers can't start, the work runs on the calling thread with the same output. That includes browser pages
     * that aren't cross-origin isolated and ones that load the package from another origin (a CDN such as jsDelivr),
     * which browsers don't allow to start workers
     * @defaultValue The available processors, up to 8
     */
    threads?: number;
    /**
     * Whether to write the image's {@link Image.gainMap}, the extra data used to show brighter highlights on HDR
     * displays
     * @defaultValue `true` (written if there is one)
     */
    gainMap?: boolean | GainMapEmbedOptions;
}

/** Options of {@link Image.encodeAVIF} */
export interface AVIFEncodeOptions extends EncodeOptions {
    /**
     * 0-100, like avifenc's: higher is better and larger, 100 is lossless
     * @defaultValue `60`
     */
    quality?: number;
    /**
     * The quality of the transparency channel, if the image has transparency
     * @defaultValue `100` (lossless)
     */
    alphaQuality?: number;
    /**
     * How much color detail to keep: `'4:4:4'` keeps it all; `'4:2:0'` stores less color detail to make a smaller
     * file
     * @defaultValue `'4:4:4'`
     */
    subsampling?: '4:4:4' | '4:2:0';
    /**
     * How hard the encoder searches for the best modes: 0-2, faster to smaller
     * @defaultValue `1`
     */
    effort?: number;
    /**
     * Maximum worker threads for compression. Small images or runtimes that cannot share memory between workers use
     * one thread
     * @remarks
     * Where workers can't start, the work runs on the calling thread with the same output. That includes browser pages
     * that aren't cross-origin isolated and ones that load the package from another origin (a CDN such as jsDelivr),
     * which browsers don't allow to start workers
     * @defaultValue The available processors, up to 8
     */
    threads?: number;
    /**
     * Whether to write the image's {@link Image.gainMap}, the extra data used to show brighter highlights on HDR
     * displays
     * @defaultValue `true` (written if there is one)
     */
    gainMap?: boolean | GainMapEmbedOptions;
}

/** Text style options of {@link Image.renderText} */
export interface TextStyleOptions {
    /**
     * Width of an outline around the glyphs in pixels
     * @defaultValue `0`
     */
    strokeWidth?: number;
    /**
     * Color of the outline
     * @defaultValue `0x000000ff`
     */
    strokeColor?: Color;
    /**
     * Whether to run the hinting instructions of TrueType fonts, which align stems and edges with the pixel grid for
     * crisper text at small sizes (like Windows renders text); the glyphs of hinted fonts are then placed on whole
     * pixels. Fonts without instructions (and CFF/OpenType outlines) aren't affected
     * @defaultValue `true`
     */
    hinting?: boolean;
    /**
     * OpenType features by their tags, for the whole text: `true` turns one on (like `tnum` for tabular numbers,
     * `smcp` for small caps, `ss01` for a stylistic set), `false` off (also the ones on by default, like `liga` or
     * `kern`), a number picks an alternate (`salt: 2`). Fonts without a feature ignore it
     * @defaultValue `{}`
     */
    features?: Record<string, boolean | number>;
    /**
     * The instance of variable fonts, by their axes: `weight` (1-1000, like CSS's `font-weight`: 400 regular, 700
     * bold), `width` (percent of the normal width: 75 condensed, 125 expanded), `slant` (degrees, negative leans
     * right), `italic` (`true`/`false`), `opticalSize` (the size the glyphs are designed for, in pixels; default: the
     * font size, like browsers' `font-optical-sizing: auto`), and other axes by their 4-character tag (like Roboto
     * Flex's `GRAD: 50`). Values outside an axis's range are clamped, axes a font doesn't have are ignored, fonts
     * without axes aren't affected
     * @defaultValue `{}` (the fonts' default instances)
     */
    variations?: Record<string, number | boolean>;
}

/** Options of {@link Image.cropCircle} */
export interface CropCircleOptions {
    /**
     * How the circle fits the image: `'contain'` fits it inside the image (the smaller dimension is its diameter, no hard edges),
     * `'cover'` covers the image (the larger dimension is its diameter, the corners of a rectangular image stay
     * transparent on the shorter side)
     * @defaultValue `'contain'`
     */
    fit?: 'contain' | 'cover';
    /**
     * Share of the radius (0 to 1, a value outside of it throws) over which the edge fades out
     * @defaultValue `0`
     */
    feathering?: number;
}

/** Options of {@link Image.dominantColor} */
export interface DominantColorOptions {
    /**
     * Whether to ignore dark colors (all channels below `threshold`)
     * @defaultValue `true`
     */
    ignoreBlack?: boolean;
    /**
     * Whether to ignore light colors (all channels above 255 minus `threshold`)
     * @defaultValue `true`
     */
    ignoreWhite?: boolean;
    /**
     * How close (in channel values, 0-256) to black or white a color has to be to be ignored
     * @defaultValue `60`
     */
    threshold?: number;
}

/** Options of {@link Image.rotate} */
export interface RotateOptions {
    /**
     * Whether to make the image larger so the rotated corners aren't cut off. Without it, the image keeps its size and
     * the parts outside are lost
     * @defaultValue `true`
     */
    expand?: boolean;
    /**
     * How the pixels between the source's are sampled for angles that aren't multiples of 90° (those move whole
     * pixels): `'nearest-neighbor'` (hard pixels, for pixel art), `'bilinear'` (smooth) or `'bicubic'` (sharper, can
     * overshoot a little at hard edges), like {@link TransformOptions.mode}
     * @defaultValue `'bilinear'`
     */
    mode?: TransformMode;
}

/** Options of {@link Image.trim} */
export interface TrimOptions {
    /**
     * The border color, by default the color of the top left pixel. Fully transparent pixels count as the same color
     * whatever their RGB values
     */
    color?: Color;
    /**
     * How far (0-1) a pixel's channels may be from the color for it to be trimmed, e.g. for JPEG artifacts or
     * antialiasing
     * @defaultValue `0`
     */
    tolerance?: number;
}

/** Options of {@link Image.colorToAlpha} */
export interface ColorToAlphaOptions {
    /** The color to remove, by default the color of the top left pixel (e.g. a background) */
    color?: Color;
    /**
     * Pixels at most this far from the color (0-1) become fully transparent
     * @defaultValue 0
     */
    transparencyThreshold?: number;
    /**
     * Pixels at least this far from the color (0-1) stay fully opaque
     * @defaultValue 1
     */
    opacityThreshold?: number;
}

// OpenType features as tags and values (tags are 4 printable ASCII characters)
function featureList(features: Record<string, boolean | number>): Array<[string, number]> {
    // eslint-disable-next-line no-restricted-syntax -- the OpenType features are only used by the text functions
    if (typeof features !== 'object' || features === null) throw new TypeError(`features must be an object, like { liga: false }, not ${shown(features)}`);
    return Object.entries(features).map(([tag, value]) => {
        // eslint-disable-next-line no-restricted-syntax -- the OpenType features are only used by the text functions
        if (!/^[\x20-\x7e]{4}$/.test(tag)) throw new RangeError(`An OpenType feature tag must be 4 printable ASCII characters, not ${JSON.stringify(tag)}`);
        if (typeof value === 'boolean') return [tag, value ? 1 : 0];
        if (typeof value !== 'number') throw new TypeError(`The value of the OpenType feature ${tag} must be a boolean or a number, not ${shown(value)}`);
        if (!Number.isInteger(value) || value < 0 || value > 255) throw new RangeError(`The value of the OpenType feature ${tag} must be a whole number from 0 to 255, not ${value}`);
        return [tag, value];
    });
}

/**
 * An RGBA image; provides the codecs and the manipulation functions. Methods that change the image modify it in place
 * and return it, so calls can be chained
 *
 * @remarks Subclassing is not supported: the methods that make an image ({@link Image.clone}, {@link Image.extract},
 * {@link Image.decode}, ...) return plain `Image`s, without calling a subclass' constructor.
 *
 * The `maxPixels` limits guard what comes from outside: decoding and rendering. `new Image()`, `resize()` and
 * `scale()` make the size they are asked for, so check sizes that come from users before you pass them on
 */
export class Image {
    /**
     * @internal
     * @ignore
     */
    protected __width__: number;
    /**
     * @internal
     * @ignore
     */
    protected __height__: number;
    /**
     * @internal
     * @ignore
     */
    protected __view__!: DataView;
    /**
     * @internal
     * @ignore
     */
    protected __u32__!: Uint32Array;
    /**
     * @internal
     * @ignore
     */
    protected __bitmap__!: Uint8ClampedArray;
    /**
     * @internal
     * @ignore
     */
    protected __gain_map__: GainMap | null = null;

    /**
     * Creates a new image with the given dimensions, all pixels transparent black
     * @param width The width in pixels (a fraction is truncated)
     * @param height The height in pixels (a fraction is truncated)
     * @throws `TypeError` if the width or height is not a number
     * @throws `RangeError` if the width or height is less than 1, or the image is too large to allocate
     */
    constructor(width: number, height: number) {
        width = pixels(width, 'width');
        height = pixels(height, 'height');

        this.__width__ = width;
        this.__height__ = height;
        this.__set_bitmap__(allocate(width, height, () => new Uint8ClampedArray(width * height * 4)));
    }

    /**
     * Extra image data that lets high-dynamic-range (HDR) screens show brighter highlights. Standard screens show the
     * image without the extra brightness. {@link Image.encodeJPEG}, {@link Image.encodeAVIF} and
     * {@link Image.encodeJXL} can write it. `null` means there is no gain map. This is the image's own map, not a
     * copy: changing it (`image.gainMap.max = 3`) changes the image's
     */
    get gainMap(): GainMap | null {
        return this.__gain_map__;
    }

    /**
     * Replaces the gain map
     * @remarks
     * The image uses a copy of the map: changing the image (resizing it, say) changes its own map only, also when the
     * same map was given to other images, and later changes to the map you gave don't reach the image
     * @param gainMap The new gain map, or `null` to remove it
     * @throws `TypeError` if it isn't a {@link GainMap} or `null`
     */
    set gainMap(gainMap: GainMap | null) {
        // eslint-disable-next-line no-restricted-syntax -- the one property that takes a GainMap
        if (gainMap !== null && !(gainMap instanceof GainMap)) throw new TypeError(`gainMap must be a GainMap or null, not ${shown(gainMap)}`);
        this.__gain_map__ = gainMap?.clone() ?? null;
    }

    /**
     * The image's RGBA pixel data (red, green, blue and transparency, four bytes per pixel). It can be replaced by any
     * 8-bit array with width * height * 4 bytes starting at a byte offset divisible by 4 (it is used as is, without
     * copying). Direct changes to this array or {@link Image.setPixelAt} don't update the image's gain map.
     */
    get bitmap(): Uint8ClampedArray {
        return this.__bitmap__;
    }

    /**
     * Replaces the pixel data
     * @param bitmap The new RGBA data, width * height * 4 bytes (used as is, without copying, so its byte offset has to be
     *     divisible by 4: the image reads it as 32-bit pixels too)
     */
    set bitmap(bitmap: Uint8ClampedArray | Uint8Array) {
        instance(bitmap, [Uint8ClampedArray, Uint8Array], 'bitmap');
        if (bitmap.length !== this.width * this.height * 4)
            throw new RangeError(`bitmap must have ${this.width * this.height * 4} bytes (width * height * 4), not ${bitmap.length}`);
        // (a copy would no longer be the array the caller has)
        if (bitmap.byteOffset % 4)
            throw new TypeError(`The bitmap has to start at a byte offset divisible by 4 to be used without copying, not ${bitmap.byteOffset} (pass bitmap.slice() for a copy)`);

        this.__set_bitmap__(bitmap instanceof Uint8ClampedArray ? bitmap : new Uint8ClampedArray(bitmap.buffer, bitmap.byteOffset, bitmap.length));
    }

    /**
     * Sets the pixel data and the views on it
     * @internal
     * @ignore
     */
    protected __set_bitmap__(bitmap: Uint8ClampedArray): void {
        // 32-bit views need an aligned offset (the bitmap setter only takes aligned ones, internal pixels get copied)
        if (bitmap.byteOffset % 4) bitmap = bitmap.slice();
        this.__bitmap__ = bitmap;
        this.__view__ = new DataView(bitmap.buffer, bitmap.byteOffset, bitmap.byteLength);
        this.__u32__ = new Uint32Array(bitmap.buffer, bitmap.byteOffset, bitmap.length >>> 2);
    }

    /** A short description for debugging, e.g. `Image<64x64>` */
    toString(): string {
        return `Image<${this.width}x${this.height}>`;
    }

    /**
     * The image's width
     */
    get width(): number {
        return this.__width__;
    }

    /**
     * The image's height
     */
    get height(): number {
        return this.__height__;
    }

    /**
     * Yields an [x, y, color] array for every pixel in the image (0-based), row by row. Resizing the image meanwhile
     * doesn't affect the iteration (it goes on over the pixels the image had when `pixels()` was called), but other changes to the pixels, like
     * `setPixelAt()`, are seen by the pixels not yet yielded
     * @yields The coordinates and color of the pixel ([x, y, color])
     */
    pixels(): Generator<[x: number, y: number, color: Color], void, undefined> {
        // (the pixels and the size as they are when this is called, not when the first value is taken: a generator's
        // body only runs then, so this isn't one)
        const view = new DataView(this.bitmap.buffer, this.bitmap.byteOffset, this.bitmap.byteLength);
        const width = this.width, height = this.height;
        return (function* () {
            let offset = 0;
            for (let y = 0; y < height; y++)
                for (let x = 0; x < width; x++, offset += 4)
                    yield [x, y, view.getUint32(offset, false)] as [x: number, y: number, color: Color];
        })();
    }

    /**
     * Creates an image with a linear gradient, like CSS' `linear-gradient()`
     * @param width The image's width
     * @param height The image's height
     * @param options The colors and the direction, see {@link LinearGradientOptions}
     * @returns The new image
     */
    static linearGradient(width: number, height: number, options: LinearGradientOptions): Image {
        checkOptions(options, 'Image.linearGradient(100, 50, { stops, angle: 90 })');
        if (options === undefined || options.stops === undefined) throw new TypeError('Image.linearGradient(width, height, { stops }) needs the stops in the options');
        const { stops, angle = 180 } = options;
        const color = gradientFunction(stops);
        finite(angle, 'angle');
        const image = new Image(width, height);
        // (sizes with a fraction are truncated by the image: the pixels are written to that size)
        ({ width, height } = image);
        const radians = angle * Math.PI / 180;
        // the direction (y points down, 0 degrees up), and the length of the line through the center to the corners
        const dx = Math.sin(radians), dy = -Math.cos(radians);
        const length = Math.abs(width * dx) + Math.abs(height * dy);
        const cx = width / 2, cy = height / 2, bitmap = new DataView(image.bitmap.buffer, image.bitmap.byteOffset, image.bitmap.byteLength);
        for (let y = 0, i = 0; y < height; y++)
            for (let x = 0; x < width; x++, i += 4)
                bitmap.setUint32(i, color(((x + 0.5 - cx) * dx + (y + 0.5 - cy) * dy) / length + 0.5), false);
        return image;
    }

    /**
     * Creates an image with a radial (circular) gradient, like CSS' `radial-gradient(circle)`
     * @param width The image's width
     * @param height The image's height
     * @param options The colors and the circle, see {@link RadialGradientOptions}
     * @returns The new image
     */
    static radialGradient(width: number, height: number, options: RadialGradientOptions): Image {
        checkOptions(options, 'Image.radialGradient(100, 50, { stops })');
        // (sizes with a fraction are truncated like the image's: the pixels are written to that size; the options are
        // checked before the image is allocated)
        width = pixels(width, 'width');
        height = pixels(height, 'height');
        if (options === undefined || options.stops === undefined) throw new TypeError('Image.radialGradient(width, height, { stops }) needs the stops in the options');
        const { stops, x: cx = width / 2, y: cy = height / 2, radius = Math.hypot(Math.max(cx, width - cx), Math.max(cy, height - cy)) } = options;
        const color = gradientFunction(stops);
        finite(cx, 'x');
        finite(cy, 'y');
        positive(radius, 'radius');
        const image = new Image(width, height);
        const bitmap = new DataView(image.bitmap.buffer, image.bitmap.byteOffset, image.bitmap.byteLength);
        for (let y = 0, i = 0; y < height; y++)
            for (let x = 0; x < width; x++, i += 4)
                bitmap.setUint32(i, color(Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / radius), false);
        return image;
    }

    /**
     * Gets the pixel color at the specified position (0-based). {@link Colors.toRGBA} splits it into its channels
     * @param x The x coordinate (a fraction is dropped: 1.9 is the pixel 1)
     * @param y The y coordinate (likewise)
     * @returns The color value (`0xRRGGBBAA`)
     * @throws `RangeError` if the position isn't inside the image
     * @see {@link Image.pixels} to go over every pixel
     */
    getPixelAt(x: number, y: number): Color {
        x = Math.trunc(finite(x, 'x'));
        y = Math.trunc(finite(y, 'y'));
        this.__check_boundaries__(x, y);
        return this.__view__.getUint32((y * this.width + x) * 4, false);
    }

    /**
     * Sets the pixel color for the specified position (0-based)
     * @param x The x coordinate
     * @param y The y coordinate
     * @param color The new color (`0xRRGGBBAA`)
     * @throws `RangeError` if the position isn't inside the image
     */
    setPixelAt(x: number, y: number, color: Color): this {
        x = Math.trunc(finite(x, 'x'));
        y = Math.trunc(finite(y, 'y'));
        this.__check_boundaries__(x, y);
        this.__set_pixel__(x, y, checkColor(color));
        return this;
    }

    /**
     * @internal
     * @ignore
     */
    protected __set_pixel__(x: number, y: number, pixelColor: Color): void {
        this.__view__.setUint32((y * this.width + x) * 4, pixelColor, false);
    }

    /**
     * @internal
     * @ignore
     */
    protected __check_boundaries__(x: number, y: number): void {
        coordinate(x, this.width - 1, 'x');
        coordinate(y, this.height - 1, 'y');
    }

    /**
     * Fills the image data with the supplied color. The image's gain map, if it has one, is made neutral (no boost
     * anywhere): the new pixels have no HDR light beyond their own
     * @param color The color, or a function returning the color of each pixel (checked like any color: a result that
     *     isn't a number throws a TypeError, a number that isn't a color a RangeError)
     */
    fill(color: Color | ColorFunction): this {
        const view = new DataView(this.bitmap.buffer, this.bitmap.byteOffset, this.bitmap.byteLength);
        if (typeof color !== 'function') color = checkColor(color);

        if (typeof color === 'function') {
            // (written to a copy first: a function that throws leaves the image as it was)
            const pixels = new Uint8ClampedArray(this.bitmap.length), out = new DataView(pixels.buffer);
            let offset = 0;
            for (let y = 0; y < this.height; y++)
                for (let x = 0; x < this.width; x++, offset += 4)
                    out.setUint32(offset, checkColor(color(x, y)), false);
            this.bitmap.set(pixels);
        } else {
            view.setUint32(0, color, false);
            const u32 = new Uint32Array(this.bitmap.buffer, this.bitmap.byteOffset, this.bitmap.byteLength / 4);
            u32.fill(u32[0]);
        }
        // (the new pixels have no HDR light beyond their own: no boost anywhere)
        if (this.__gain_map__) this.__gain_map__ = gain.neutralMap(this.__gain_map__, this.width, this.width, this.height);

        return this;
    }

    /**
     * Clones the current image
     */
    clone(): Image {
        // copying in the constructor of the array saves zeroing the memory first
        const image = new Image(1, 1);
        image.__width__ = this.width;
        image.__height__ = this.height;
        image.__set_bitmap__(new Uint8ClampedArray(this.bitmap));
        image.__gain_map__ = this.__gain_map__ ? this.__gain_map__.clone() : null;
        return image;
    }

    /**
     * Set by {@link Frame} while one of its methods runs: the methods that change the image's size call it with where
     * the pixels went, so the frame can move its offsets. The new image's top left corner is where the point (x, y)
     * of the old image was, after the old image was scaled by (scaleX, scaleY)
     * @internal
     * @ignore
     */
    declare __moved__?: (scaleX: number, scaleY: number, x: number, y: number) => void;

    /**
     * Resizes the image by the given factor: a side of 7 pixels scaled by 0.5 is 3 (fractions are dropped, a side
     * doesn't go below 1 pixel)
     * @param factor The factor to resize the image with
     * @param options See {@link ResizeOptions}
     */
    scale(factor: number, options?: ResizeOptions): this;
    scale(factor: number, options?: ResizeOptions): this {
        checkOptions(options, 'scale(factor, { mode: \'area\' })');
        const { mode } = resizeOptions(options);
        scaleFactor(factor, this.width, this.height);
        const image = this.__scale__(factor, mode);
        this.__gain_map__?.__rescale__(this.width, this.height, image.width, image.height);
        this.__moved__?.(image.width / this.width, image.height / this.height, 0, 0);
        return this.__apply__(image);
    }

    /** @private */
    /**
     * @internal
     * @ignore
     */
    protected __scale__(factor: number, mode: ResizeMode = 'bilinear'): Image {
        if (factor === 1) return this;
        // (a side doesn't shrink below one pixel, like resize({ width }) keeping the aspect ratio)
        const size = (side: number): number => factor > 0 ? Math.max(1, side * factor) : side * factor;
        return this.__resize__(size(this.width), size(this.height), mode);
    }

    /**
     * Resizes the image to the given dimensions.
     * Pass {@link ResizeToOptions} with only a width or a height to keep the aspect ratio.
     * @param width The new width
     * @param height The new height
     * @param options See {@link ResizeOptions}
     * @returns The resized image
     */
    resize(width: number, height: number, options?: ResizeOptions): this;
    /**
     * Resizes the image: to the given width or height (the other side keeps the aspect ratio), or to both
     * @example
     * ```ts
     * image.resize({ width: 300, height: 200, fit: 'cover' }); // fills 300x200, cropping what doesn't fit
     * image.resize({ width: 150 });                            // 150 wide, the height keeps the aspect ratio
     * ```
     * @param options The size and how to resize, see {@link ResizeToOptions}
     * @returns The resized image
     */
    resize(options: ResizeToOptions): this;
    resize(widthOrOptions: number | ResizeToOptions, heightArgument?: number, optionsArgument?: ResizeOptions): this {
        const [width, height, options, fit] = resizeArguments(widthOrOptions, heightArgument, optionsArgument);
        if (fit === 'contain' || fit === 'cover') {
            if (width === undefined || height === undefined) throw new TypeError(`resize({ fit: '${fit}' }) needs both width and height`);
            return fit === 'contain'
                ? this.__contain__(width, height, options)
                : this.__cover__(width, height, options);
        }
        const { mode } = resizeOptions(options);
        const image = this.__resize__(...this.__resized_size__(width, height, fit), mode);
        this.__gain_map__?.__rescale__(this.width, this.height, image.width, image.height);
        this.__moved__?.(image.width / this.width, image.height / this.height, 0, 0);
        return this.__apply__(image);
    }

    /**
     * Resizes and centers the image in a box of exactly that size, with transparent or colored bars
     * @internal
     */
    private __contain__(width: number, height: number, options?: ResizeRuntimeOptions): this {
        const { background = 0x00000000, ...resizeOpts } = options ?? {};
        const backgroundColor = checkColor(background, 'background');
        resizeOptions(resizeOpts);
        // (checked before anything changes)
        width = pixels(width, 'width');
        height = pixels(height, 'height');
        const result = new Image(width, height);
        if (backgroundColor !== 0) result.fill(backgroundColor);
        this.resize(...insideSize(this.width, this.height, width, height), resizeOpts);
        const x = (width - this.width) / 2 | 0, y = (height - this.height) / 2 | 0;
        result.composite(this, { x, y });
        this.__gain_map__?.__transform__(this.width, this.height, result.width, result.height, (X, Y) => [X - x, Y - y]);
        this.__moved__?.(1, 1, -x, -y);
        return this.__apply__(result);
    }

    /**
     * Resizes the image to cover the box, cropping the overflowing edges
     * @internal
     */
    private __cover__(width: number, height: number, options?: ResizeOptions): this {
        const resizeOpts = resizeOptions(options);
        // (checked before anything changes: a box below a pixel used to resize the image, then fail to crop it)
        width = pixels(width, 'width');
        height = pixels(height, 'height');
        const scale = Math.max(width / this.width, height / this.height);
        const resizedWidth = Math.max(width, Math.round(this.width * scale)), resizedHeight = Math.max(height, Math.round(this.height * scale));
        // only the part the crop keeps is resampled (the same pixels as resizing the whole image, then cropping)
        if (resizeOpts.mode !== 'nearest-neighbor' && width >= 1 && height >= 1) {
            const region = { x: ~~((resizedWidth - width) / 2), y: ~~((resizedHeight - height) / 2), width, height };
            const fx = resizedWidth / this.width, fy = resizedHeight / this.height;
            // (resampled first: this can fail to allocate, and the gain map has to stay as it was then)
            const resized = this.__resize__(resizedWidth, resizedHeight, resizeOpts.mode, region);
            this.__gain_map__?.__transform__(this.width, this.height, width, height, (X, Y) => [(X + region.x) / fx, (Y + region.y) / fy], Math.min(fx, fy));
            this.__moved__?.(fx, fy, region.x, region.y);
            return this.__apply__(resized);
        }
        this.resize(resizedWidth, resizedHeight, resizeOpts);
        return this.crop((this.width - width) / 2, (this.height - height) / 2, width, height);
    }

    /** @private */
    /**
     * @internal
     * @ignore
     */
    protected __resized_size__(width: number | undefined, height: number | undefined, fit: 'fill' | 'inside' = 'fill'): [width: number, height: number] {
        // (the box is checked like a size: a side below 1 pixel throws, like with the other fits)
        if (fit === 'inside' && width !== undefined && height !== undefined) return insideSize(this.width, this.height, pixels(width, 'width'), pixels(height, 'height'));
        // a side left out follows the other one, keeping the aspect ratio
        if (width === undefined) return [Math.max(1, Math.round(this.width / this.height * Math.floor(height as number))), height as number];
        if (height === undefined) return [width, Math.max(1, Math.round(this.height / this.width * Math.floor(width)))];
        return [width, height];
    }

    /** @private */
    /**
     * @internal
     * @ignore
     */
    protected __resize__(width: number, height: number, mode: ResizeMode = 'bilinear', region?: Region): Image {
        width = pixels(width, 'width');
        height = pixels(height, 'height');

        oneOf(mode, RESIZE_MODES, 'resize mode');
        if (mode === 'nearest-neighbor') return this.__resize_nearest_neighbor__(width, height);

        const filter = mode === 'bilinear' ? TRIANGLE : mode === 'bicubic' ? CUBIC : BOX;

        const image = new Image(region?.width ?? width, region?.height ?? height);
        // (8-bit rounding between the passes and for transparent images, like browsers: what shows differs from the precise
        // result by a step or two at most, see tests/resize.js)
        resample(this.bitmap, this.width, this.height, width, height, filter, image.bitmap, true, region);
        return image;
    }

    /**
     * @private
     * @param width The new width
     * @param height The new height
     */
    /**
     * @internal
     * @ignore
     */
    protected __resize_nearest_neighbor__(width: number, height: number): Image {
        const image = new Image(width, height);
        const src = this.__u32__;
        const dst = image.__u32__;

        // sample at the centers of the output pixels
        for (let y = 0; y < height; y++) {
            const row = this.width * ((y + 0.5) * (this.height / height) | 0);
            for (let x = 0; x < width; x++)
                dst[y * width + x] = src[row + ((x + 0.5) * (this.width / width) | 0)];
        }

        return image;
    }

    /**
     * Crops an image to the specified dimensions.
     * The region is clipped to the image, so the result can be smaller than the requested size
     * @param x The x offset (0-based)
     * @param y The y offset (0-based)
     * @param width The new width
     * @param height The new height
     */
    crop(x: number, y: number, width: number, height: number): this {
        const bounds = this.__crop_bounds__(x, y, width, height);
        this.__crop_gain_map__(this, ...bounds);
        this.__moved__?.(1, 1, bounds[0], bounds[1]);
        return this.__apply__(this.__crop__(...bounds));
    }

    /**
     * The gain map of a crop of this image (into the image `target`, which can be this one)
     * @internal
     * @ignore
     */
    protected __crop_gain_map__(target: Image, x: number, y: number, width: number, height: number): void {
        const map = this.__gain_map__;
        if (!map) return;
        const copy = target === this ? map : map.clone();
        copy.__transform__(this.width, this.height, width, height, (X, Y) => [X + x, Y + y]);
        target.__gain_map__ = copy;
    }

    /**
     * Copies a region of the image into a new image and leaves the image unchanged (like {@link Image.crop} on a clone,
     * without copying the whole image). The region is clipped to the image, so the result can be smaller than the
     * requested size
     * @param x The x offset (0-based)
     * @param y The y offset (0-based)
     * @param width The region's width
     * @param height The region's height
     */
    extract(x: number, y: number, width: number, height: number): Image {
        const bounds = this.__crop_bounds__(x, y, width, height);
        const image = this.__crop__(...bounds);
        this.__crop_gain_map__(image, ...bounds);
        return image;
    }

    /**
     * A crop region clipped to the image as [x, y, width, height]
     * @internal
     * @ignore
     */
    protected __crop_bounds__(x: number, y: number, width: number, height: number): [number, number, number, number] {
        return cropBounds(this.width, this.height, x, y, width, height, 'image');
    }

    /**
     * Removes borders of one color, e.g. the empty space around rendered text or around a logo on a solid background.
     * An image that only has the color stays unchanged ({@link Frame.trim} also moves the frame's offsets)
     * @param options See {@link TrimOptions}
     */
    trim(options?: TrimOptions): this;
    trim(options: TrimOptions = {}): this {
        checkOptions(options, 'trim({ tolerance: 0.1 })');
        const { color, ...rest } = options;
        const bounds = this.__trim_bounds__(color, rest);
        if (!bounds) return this;
        this.__crop_gain_map__(this, ...bounds);
        this.__moved__?.(1, 1, bounds[0], bounds[1]);
        return this.__apply__(this.__crop__(...bounds));
    }

    /**
     * The area that remains after trimming as [x, y, width, height], null if nothing would remain
     * @internal
     * @ignore
     */
    __trim_bounds__(color: Color | undefined, { tolerance = 0 }: TrimOptions): [number, number, number, number] | null {
        unitInterval(tolerance, 'tolerance');

        const bitmap = this.bitmap;
        const { width, height } = this;
        if (color !== undefined) color = checkColor(color);
        const c = color === undefined ? [bitmap[0], bitmap[1], bitmap[2], bitmap[3]] : [color >>> 24, color >> 16 & 255, color >> 8 & 255, color & 255];
        const limit = tolerance * 255;
        const matches = (x: number, y: number): boolean => {
            const i = (y * width + x) * 4;
            if (Math.abs(bitmap[i + 3] - c[3]) > limit) return false;
            // transparent pixels have no color
            if (bitmap[i + 3] === 0 && c[3] === 0) return true;
            return Math.abs(bitmap[i] - c[0]) <= limit && Math.abs(bitmap[i + 1] - c[1]) <= limit && Math.abs(bitmap[i + 2] - c[2]) <= limit;
        };
        const rowMatches = (y: number): boolean => {
            for (let x = 0; x < width; x++) if (!matches(x, y)) return false;
            return true;
        };
        const columnMatches = (x: number, top: number, bottom: number): boolean => {
            for (let y = top; y < bottom; y++) if (!matches(x, y)) return false;
            return true;
        };

        let top = 0, bottom = height;
        while (top < height && rowMatches(top)) top++;
        if (top === height) return null;
        while (rowMatches(bottom - 1)) bottom--;
        let left = 0, right = width;
        while (columnMatches(left, top, bottom)) left++;
        while (columnMatches(right - 1, top, bottom)) right--;
        return [left, top, right - left, bottom - top];
    }

    /**
     * @internal
     * @ignore
     */
    protected __crop__(x: number, y: number, width: number, height: number): Image {
        x = ~~x;
        y = ~~y;

        const image = new Image(width, height);

        for (let tY = 0; tY < height; tY++) {
            const idx = (tY + y) * this.width + x;
            image.__u32__.set(this.__u32__.subarray(idx, idx + width), tY * width);
        }

        return image;
    }

    /**
     * Crops the image into a circle with an antialiased edge
     * @param options See {@link CropCircleOptions}
     * @see {@link Image.roundCorners} for rounded corners
     */
    cropCircle(options: CropCircleOptions = {}): this {
        checkOptions(options, 'cropCircle({ fit: \'cover\' })');
        const { fit = 'contain', feathering = 0 } = options;
        unitInterval(feathering, 'feathering');
        oneOf(fit, CIRCLE_FITS, 'fit');
        const radius = (fit === 'cover' ? Math.max : Math.min)(this.width, this.height) / 2;
        const cx = this.width / 2, cy = this.height / 2;
        // width of the soft edge, at least the one pixel of antialiasing
        const band = Math.min(1, Math.max(0, feathering)) * radius;

        for (let y = 0; y < this.height; y++) {
            for (let x = 0; x < this.width; x++) {
                const alpha = 4 * (y * this.width + x) + 3;
                const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
                // pixels well inside keep their alpha
                if (dx * dx + dy * dy <= (radius - Math.max(band, 1)) ** 2) continue;

                const factor = band > 1
                    ? Math.min(1, Math.max(0, (radius - Math.hypot(dx, dy)) / band))
                    : circleCoverage(x, y, cx, cy, radius);
                if (factor < 1) this.bitmap[alpha] *= factor;
            }
        }

        return this;
    }

    /**
     * Sets the RGB of every pixel to the given color, keeping each pixel's own alpha. Turns an image into a silhouette
     * or tints it: `image.recolor(0xffffffff)` makes every pixel white, keeping its transparency
     * @param color The color to use, its alpha is ignored
     */
    recolor(color: Color): this;
    /**
     * Sets the RGB of every pixel to the RGB of the same pixel of another image, keeping each pixel's own alpha. With a
     * gradient this fills a shape with it, e.g. gradient text:
     * `text.recolor(Image.linearGradient(text.width, text.height, { stops: [0x22d3eeff, 0xfb923cff], angle: 90 }))`
     * @param colors The image to take the colors from, it has to have the same size. Its alpha is ignored
     */
    recolor(colors: Image): this;
    recolor(colorOrImage: Color | Image): this {
        if (colorOrImage instanceof Image) {
            const colors = colorOrImage;
            if (colors.width !== this.width || colors.height !== this.height)
                throw new RangeError(`The image to take the colors from has to be ${this.width}x${this.height}, not ${colors.width}x${colors.height}`);
            // (the gain map's resolution gets the colors at its resolution)
            if (this.__gain_map__) return this.__recolor__(image => image.recolor(image.width === colors.width && image.height === colors.height ? colors : colors.clone().resize(image.width, image.height)));
            const from = colors.bitmap, to = this.bitmap;
            for (let i = 0; i < to.length; i += 4) {
                to[i] = from[i];
                to[i + 1] = from[i + 1];
                to[i + 2] = from[i + 2];
            }
            return this;
        }
        const color = checkColor(colorOrImage);
        if (this.__gain_map__) return this.__recolor__(image => image.recolor(color));
        const r = color >>> 24, g = color >> 16 & 0xff, b = color >> 8 & 0xff;
        for (let i = 0; i < this.bitmap.length; i += 4) {
            this.bitmap[i] = r;
            this.bitmap[i + 1] = g;
            this.bitmap[i + 2] = b;
        }

        return this;
    }

    /**
     * Scales the opacity of the image
     * @param factor The factor to multiply the opacity with (0..1 lowers it, >1 raises it, results are clamped)
     */
    opacity(factor: number): this {
        factor = nonNegative(factor, 'opacity factor');

        this.__set_channel_value__(factor, 3);

        return this;
    }

    /**
     * Scales the red channel
     * @param factor The factor to multiply the channel with (>= 0, results are clamped)
     */
    red(factor: number): this {
        if (this.__gain_map__) return this.__recolor__(image => image.red(factor));
        factor = nonNegative(factor, 'red factor');

        this.__set_channel_value__(factor, 0);

        return this;
    }

    /**
     * Scales the green channel
     * @param factor The factor to multiply the channel with (>= 0, results are clamped)
     */
    green(factor: number): this {
        if (this.__gain_map__) return this.__recolor__(image => image.green(factor));
        factor = nonNegative(factor, 'green factor');

        this.__set_channel_value__(factor, 1);

        return this;
    }

    /**
     * Scales the blue channel
     * @param factor The factor to multiply the channel with (>= 0, results are clamped)
     */
    blue(factor: number): this {
        if (this.__gain_map__) return this.__recolor__(image => image.blue(factor));
        factor = nonNegative(factor, 'blue factor');

        this.__set_channel_value__(factor, 2);

        return this;
    }

    /**
     * @internal
     * @ignore
     */
    protected __set_channel_value__(value: number, offset: number): void {
        for (let i = offset; i < this.bitmap.length; i += 4)
            this.bitmap[i] = value * this.bitmap[i];
    }

    /**
     * Scales the lightness of the image (HSL), keeping its hue and saturation
     * @param factor The factor to multiply the lightness with (>= 0, results are clamped)
     */
    lightness(factor: number): this {
        if (this.__gain_map__) return this.__recolor__(image => image.lightness(factor));
        factor = nonNegative(factor, 'lightness factor');

        return this.__map_hsla__(c => { c.l = factor * c.l; });
    }

    /**
     * Scales the saturation of the image (HSL), keeping its hue and lightness. 0 makes it grayscale
     * @param factor The factor to multiply the saturation with (>= 0, results are clamped)
     */
    saturation(factor: number): this {
        if (this.__gain_map__) return this.__recolor__(image => image.saturation(factor), true);
        factor = nonNegative(factor, 'saturation factor');

        return this.__map_hsla__(c => { c.s = factor * c.s; });
    }

    /**
     * Composites (overlays) the source onto this image
     * @example
     * ```ts
     * image.composite(overlay, { x: 10, y: 10, opacity: 0.5, mode: 'multiply' });
     * ```
     * @param source The image to place
     * @param options Position, opacity and blend mode, see {@link CompositeOptions}
     * @throws `TypeError` if the source isn't an {@link Image}
     */
    composite(source: Image, options?: CompositeOptions): this;
    composite(source: Image, options: CompositeOptions = {}): this {
        checkOptions(options, 'composite(source, { x: 10, y: 20 })');
        if (!(source instanceof Image)) throw new TypeError('composite() takes an Image as its source, like image.composite(logo, { x: 10, y: 20 })');
        const { opacity = 1, mode = 'normal', x: givenX = 0, y: givenY = 0 } = options;
        const x = Math.trunc(finite(givenX, 'x')), y = Math.trunc(finite(givenY, 'y'));
        unitInterval(opacity, 'opacity');
        const blend = BLEND_MODES[oneOf(mode, Object.keys(BLEND_MODES) as BlendMode[], 'blend mode')];
        if (opacity === 0) return this;
        if (this.__gain_map__ || source.__gain_map__) return this.__composite_gain__(source, x, y, opacity, mode);
        if (mode !== 'normal') return this.__blend__(source, x, y, opacity, blend);

        // (the loop stays inline here: as a method of its own it ran about 20% slower)
        const left = Math.max(0, x), top = Math.max(0, y);
        const right = Math.min(this.width, x + source.width), bottom = Math.min(this.height, y + source.height);
        const dst = this.bitmap;
        // (a source sharing the destination's memory, itself or through the bitmap setter, is read before it is written)
        const src = source.bitmap.buffer === dst.buffer ? source.bitmap.slice() : source.bitmap;
        // opaque source pixels at full opacity are copied as 32-bit words (their four bytes, in any byte order)
        const words = opacity === 1 && !(src.byteOffset & 3) && !(dst.byteOffset & 3);
        const srcWords = words ? new Uint32Array(src.buffer, src.byteOffset, src.length >> 2) : null;
        const dstWords = words ? new Uint32Array(dst.buffer, dst.byteOffset, dst.length >> 2) : null;

        for (let row = top; row < bottom; row++) {
            for (let column = left, s = 4 * ((row - y) * source.width + left - x), d = 4 * (row * this.width + left); column < right; column++, s += 4, d += 4) {
                const sa = src[s + 3];
                if (sa === 0) continue;
                if (sa === 255 && dstWords && srcWords) {
                    dstWords[d >> 2] = srcWords[s >> 2];
                    continue;
                }

                const da = dst[d + 3];
                if ((sa === 255 && opacity === 1) || da === 0) {
                    dst[d] = src[s];
                    dst[d + 1] = src[s + 1];
                    dst[d + 2] = src[s + 2];
                    dst[d + 3] = sa * opacity;
                    continue;
                }

                // source over with straight alpha (the source's scaled by the opacity), the clamped bitmap rounds on
                // assignment
                const fa = sa / 255 * opacity, ba = da / 255 * (1 - fa);
                const a = fa + ba;
                dst[d] = (src[s] * fa + dst[d] * ba) / a;
                dst[d + 1] = (src[s + 1] * fa + dst[d + 1] * ba) / a;
                dst[d + 2] = (src[s + 2] * fa + dst[d + 2] * ba) / a;
                dst[d + 3] = a * 255;
            }
        }

        return this;
    }

    /**
     * Composites (with a gain map on either side): the pixels, then the gain map where the source went (the HDR light
     * composited like the pixels, see util/gain.ts)
     * @internal
     * @ignore
     */
    protected __composite_gain__(source: Image, x: number, y: number, opacity: number, mode: BlendMode): this {
        const left = Math.max(0, x), top = Math.max(0, y);
        const right = Math.min(this.width, x + source.width), bottom = Math.min(this.height, y + source.height);
        if (right <= left || bottom <= top) return this;
        const before = this.__crop__(left, top, right - left, bottom - top).bitmap, beforeWidth = right - left;
        // (the pixels: composited without the maps)
        const ownMap = this.__gain_map__, sourceMap = source.__gain_map__;
        this.__gain_map__ = source.__gain_map__ = null;
        try {
            this.composite(source, { x, y, opacity, mode });
        } finally {
            this.__gain_map__ = ownMap;
            source.__gain_map__ = sourceMap;
        }
        const blend = mode !== 'normal';

        const map = this.__gain_map__ ??= gain.neutralMap(sourceMap as GainMap, source.width, this.width, this.height);
        if (sourceMap) map.hdrCapacityMax = Math.max(map.hdrCapacityMax, sourceMap.hdrCapacityMax);
        const sample = gain.gainSampler(source);
        const sourceOS = sourceMap?.offsetSDR ?? [0, 0, 0], sourceOH = sourceMap?.offsetHDR ?? [0, 0, 0];
        const oS = map.offsetSDR, oH = map.offsetHDR;
        const src = source.bitmap, Gs = [0, 0, 0];
        let lastGain = NaN, lastPower = 1;
        gain.redraw(this, map, left, top, right, bottom, (px, py, S, boost, out) => {
            const s = 4 * ((py - y) * source.width + px - x), b = 4 * ((py - top) * beforeWidth + px - left);
            const as = src[s + 3] / 255 * opacity, ab = before[b + 3] / 255;
            const ao = as + ab * (1 - as);
            // (blend modes over an opaque backdrop keep the backdrop's boost on the blended color: no source light needed)
            if (blend && ab === 1) {
                for (let c = 0; c < 3; c++) out[c] = (S[c] + oS[c]) * boost[c] - oH[c];
                return;
            }
            if (ao <= 0) {
                out[0] = out[1] = out[2] = 0;
                return;
            }
            let sampled = false;
            for (let c = 0; c < 3; c++) {
                const Sd = gain.LINEAR[before[b + c]], Ss = gain.LINEAR[src[s + c]];
                const Hd = (Sd + oS[c]) * boost[c] - oH[c];
                // the source's share of the result as the pixels got it (composited in sRGB, not linear light): the
                // HDR light is mixed alike, so it looks like the SDR result, boosted
                const share = Math.abs(Ss - Sd) > 1e-4 ? Math.min(1, Math.max(0, (S[c] - Sd) / (Ss - Sd))) : as / ao;
                if (share === 0) {
                    // (nothing of the source is in the result: its light isn't needed)
                    out[c] = Hd;
                    continue;
                }
                let Hs = Ss;
                if (sample) {
                    if (!sampled) {
                        sample(px - x, py - y, Gs);
                        sampled = true;
                    }
                    // (the same gain as the one before has the same power: single channel maps have one in all three)
                    if (Gs[c] !== lastGain) {
                        lastGain = Gs[c];
                        lastPower = 2 ** lastGain;
                    }
                    Hs = (Ss + sourceOS[c]) * lastPower - sourceOH[c];
                }
                out[c] = share * Hs + (1 - share) * Hd;
            }
        }, map.channels === 1 && (!sourceMap || sourceMap.channels === 1), Math.max(0, ...(sourceMap?.__max__ ?? [0])));
        return this;
    }

    /**
     * Composites with opacity and a blend mode (the W3C compositing model: the blended color is drawn source-over)
     * @internal
     * @ignore
     */
    protected __blend__(source: Image, x: number, y: number, opacity: number, blend: (backdrop: number, source: number) => number): this {
        const left = Math.max(0, x), top = Math.max(0, y);
        const right = Math.min(this.width, x + source.width), bottom = Math.min(this.height, y + source.height);
        const dst = this.bitmap;
        // (a source sharing the destination's memory, itself or through the bitmap setter, is read before it is written)
        const src = source.bitmap.buffer === dst.buffer ? source.bitmap.slice() : source.bitmap;

        for (let row = top; row < bottom; row++) {
            for (let column = left; column < right; column++) {
                const s = 4 * ((row - y) * source.width + column - x);
                const as = src[s + 3] / 255 * opacity;
                if (as <= 0) continue;

                const d = 4 * (row * this.width + column);
                const ab = dst[d + 3] / 255;
                const ao = as + ab * (1 - as);

                for (let c = 0; c < 3; c++) {
                    const cs = src[s + c] / 255, cb = dst[d + c] / 255;
                    // where the backdrop is transparent the source color is used unblended
                    const cr = (1 - ab) * cs + ab * blend(cb, cs);
                    // the clamped bitmap rounds on assignment
                    dst[d + c] = (as * cr + ab * (1 - as) * cb) / ao * 255;
                }
                dst[d + 3] = ao * 255;
            }
        }

        return this;
    }

    /**
     * Inverts the image's colors
     */
    invert(): this {
        if (this.__gain_map__) return this.__unboost__(image => image.invert());
        const bitmap = this.bitmap;
        for (let i = 0; i < bitmap.length; i += 4) {
            bitmap[i] = 255 - bitmap[i];
            bitmap[i + 1] = 255 - bitmap[i + 1];
            bitmap[i + 2] = 255 - bitmap[i + 2];
        }

        return this;
    }

    /**
     * Inverts the image's lightness (HSL), keeping hue and saturation: dark colors become light and vice versa
     */
    invertLightness(): this {
        if (this.__gain_map__) return this.__unboost__(image => image.invertLightness());
        return this.__map_hsla__(c => { c.l = 1 - c.l; });
    }

    /**
     * Inverts the image's value (HSV), keeping hue and saturation: the brightest channel `v` becomes `255 - v`
     * and the others scale along, black becomes white
     */
    invertValue(): this {
        if (this.__gain_map__) return this.__unboost__(image => image.invertValue());
        const bitmap = this.bitmap;
        for (let i = 0; i < bitmap.length; i += 4) {
            const max = Math.max(bitmap[i], bitmap[i + 1], bitmap[i + 2]);
            if (max === 0) {
                bitmap[i] = bitmap[i + 1] = bitmap[i + 2] = 255;
                continue;
            }

            // the clamped bitmap rounds on assignment
            const factor = (255 - max) / max;
            bitmap[i] *= factor;
            bitmap[i + 1] *= factor;
            bitmap[i + 2] *= factor;
        }

        return this;
    }

    /**
     * Shifts the image's hue
     * @param degrees How many degrees to shift the hue by
     */
    hueShift(degrees: number): this {
        if (this.__gain_map__) return this.__recolor__(image => image.hueShift(degrees), true);
        degrees = finite(degrees, 'hue shift');
        return this.__map_hsla__(c => { c.h += degrees / 360; });
    }

    /**
     * Converts every pixel to HSLA, lets `map` adjust the components in place and converts back
     * (the same math as {@link Colors.toHSLA} and {@link Colors.fromHSLA}, without allocating per pixel)
     * @internal
     * @ignore
     */
    protected __map_hsla__(map: (hsla: HSLA) => void): this {
        const bitmap = this.bitmap;
        const hsla: HSLA = { h: 0, s: 0, l: 0, a: 0 };
        const pixels = new Uint32Array(bitmap.buffer, bitmap.byteOffset, bitmap.length >>> 2);

        // results of recently seen colors (direct mapped by a hash of the color), images often repeat colors
        const keys = new Uint32Array(4096), values = new Uint32Array(4096);
        keys[0] = 1; // so the empty slot 0 can't match the color 0

        for (let i = 0; i < bitmap.length; i += 4) {
            const color = pixels[i >>> 2];
            const slot = Math.imul(color, 0x9e3779b1) >>> 20;
            if (keys[slot] === color) {
                pixels[i >>> 2] = values[slot];
                continue;
            }

            const r = bitmap[i] / 255, g = bitmap[i + 1] / 255, b = bitmap[i + 2] / 255;
            const max = Math.max(r, g, b), min = Math.min(r, g, b);
            const l = (max + min) / 2;
            let h = 0, s = 0;

            if (max !== min) {
                const d = max - min;
                s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
                if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
                else if (max === g) h = (b - r) / d + 2;
                else h = (r - g) / d + 4;
                h /= 6;
            }

            hsla.h = h;
            hsla.s = s;
            hsla.l = l;
            hsla.a = bitmap[i + 3] / 255;
            map(hsla);

            // see Colors.fromHSLA
            const nh = wrapHue(hsla.h);
            const ns = Math.min(1, Math.max(0, hsla.s));
            const nl = Math.min(1, Math.max(0, hsla.l));
            const na = Math.min(1, Math.max(0, hsla.a));

            if (ns === 0) bitmap[i] = bitmap[i + 1] = bitmap[i + 2] = Math.round(nl * 255);
            else {
                const q = nl < 0.5 ? nl * (1 + ns) : nl + ns - nl * ns;
                const p = 2 * nl - q;
                bitmap[i] = Math.round(hue2rgb(p, q, nh + 1 / 3) * 255);
                bitmap[i + 1] = Math.round(hue2rgb(p, q, nh) * 255);
                bitmap[i + 2] = Math.round(hue2rgb(p, q, nh - 1 / 3) * 255);
            }
            bitmap[i + 3] = Math.round(na * 255);

            keys[slot] = color;
            values[slot] = pixels[i >>> 2];
        }

        return this;
    }

    /**
     * Blurs the image with a gaussian blur (transparent pixels don't bleed their color)
     * @param radius The blur radius: the gaussian's standard deviation in pixels, like CSS' blur()
     */
    blur(radius: number): this {
        nonNegative(radius, 'blur radius');
        // (the gain map blurred alike, at its resolution)
        const map = this.__gain_map__;
        if (map && radius * map.width / this.width >= 0.5) map.image = map.image.clone().blur(radius * map.width / this.width);

        if (boxBlurRGBA(this.bitmap, this.width, this.height, radius)) return this;
        const pixels = premultiply(this.bitmap);
        gaussianBlur(pixels, this.width, this.height, radius);
        unpremultiply(pixels, this.bitmap);
        return this;
    }

    /**
     * Reduces the image to a palette of at most 256 colors (or a fixed one), in place, optionally dithered
     * @remarks
     * Transparent pixels (alpha 0) keep their color and don't count towards the palette; the other pixels keep their alpha
     * and only their RGB is reduced. The result is deterministic. With a gain map (an HDR image), the HDR highlights are
     * dropped, like {@link Image.invert} does: the map is neutral afterwards
     * @example
     * ```ts
     * image.quantize({ colors: 16, dither: 'floyd-steinberg' });
     * image.quantize({ palette: [0x0f380fff, 0x306230ff, 0x8bac0fff, 0x9bbc0fff] }); // a Game Boy look
     * ```
     * @param options See {@link QuantizeOptions}
     */
    quantize(options: QuantizeOptions = {}): this {
        checkOptions(options, 'image.quantize({ colors: 16 })');
        // (JavaScript callers can give both: checked below)
        const { colors, palette, dither = 'floyd-steinberg', ditherStrength = 0.85 } = options as DitherOptions & { colors?: number, palette?: Color[] };

        // everything is checked before the image changes
        if (colors !== undefined && palette !== undefined) throw new TypeError('quantize takes colors or palette, not both');
        let fixed: Uint8Array | null = null, count = 256;
        if (palette !== undefined) {
            // eslint-disable-next-line no-restricted-syntax -- the one palette option
            if (!Array.isArray(palette)) throw new TypeError(`palette must be an array of colors, not ${shown(palette)}`);
            if (palette.length < 1 || palette.length > 256) throw new RangeError(`palette must have 1-256 colors, not ${palette.length}`);
            const packed = new Uint8Array(palette.length * 3);
            palette.forEach((color, i) => {
                const value = checkColor(color, 'palette color');
                packed[i * 3] = value >>> 24;
                packed[i * 3 + 1] = value >>> 16 & 255;
                packed[i * 3 + 2] = value >>> 8 & 255;
            });
            fixed = packed;
        }
        const checked = quantize.paletteOptions(palette === undefined ? colors : undefined, dither, ditherStrength);
        if (checked.colors !== undefined) count = checked.colors;
        const strength = checked.strength;

        const reduce = (image: Image): void => {
            const bytes = image.__bytes__();
            const table = fixed ?? quantize.buildPalette(bytes, count, 1);
            quantize.applyPalette(bytes, image.width, image.height, table, dither, strength);
        };
        if (this.__gain_map__) return this.__unboost__(reduce);
        reduce(this);
        return this;
    }

    /**
     * Mixes the colors of every pixel with a color matrix, like SVG's `feColorMatrix`: the new red, green, blue and alpha
     * are each a sum of the old red, green, blue and alpha times a factor, plus an offset. Grayscale, sepia, tints,
     * swapped channels, color blindness simulation or a mix of those in one pass
     * @remarks
     * The values are 20 numbers, four rows of `[red, green, blue, alpha, offset]` for the new red, green, blue and alpha,
     * with the colors and the offsets as 0 to 1 (like CSS and SVG): `[1, 0, 0, 0, 0,  0, 1, 0, 0, 0,  0, 0, 1, 0, 0,
     * 0, 0, 0, 1, 0]` changes nothing, `[0, 0, 1, 0, 0,  0, 1, 0, 0, 0,  1, 0, 0, 0, 0,  0, 0, 0, 1, 0]` swaps red and
     * blue. Nine numbers are the first three rows without the alpha and the offsets (the alpha stays as it is). The
     * colors are the sRGB values, not premultiplied, and the results are clamped. With a gain map (an HDR image), the
     * HDR highlights follow the change as they do for other color changes
     * @example
     * ```ts
     * image.colorMatrix([0.393, 0.769, 0.189,  0.349, 0.686, 0.168,  0.272, 0.534, 0.131]); // sepia
     * ```
     * @param matrix The 9 or 20 values
     */
    colorMatrix(matrix: ArrayLike<number>): this {
        if (matrix === null || typeof matrix !== 'object') throw new TypeError(`colorMatrix() takes an array of 9 or 20 values, not ${shown(matrix)}`);
        if (matrix.length !== 9 && matrix.length !== 20) throw new RangeError(`a color matrix must have 9 or 20 values, not ${matrix.length}`);
        const m = new Float64Array(20);
        // (numbers only: a string is a mistake in data like this)
        const value = (v: unknown): number => finite(v as number, 'color matrix value');
        if (matrix.length === 20) for (let i = 0; i < 20; i++) m[i] = value(matrix[i]);
        else for (let row = 0; row < 3; row++) for (let column = 0; column < 3; column++) m[row * 5 + column] = value(matrix[row * 3 + column]);
        // (nine values leave the alpha as it is)
        if (matrix.length === 9) m[18] = 1;

        if (this.__gain_map__) return this.__recolor__(image => image.colorMatrix(m));
        const bitmap = this.bitmap;
        for (let i = 0; i < bitmap.length; i += 4) {
            const r = bitmap[i], g = bitmap[i + 1], b = bitmap[i + 2], a = bitmap[i + 3];
            // (the offsets are 0 to 1, the values 0 to 255; the clamped array rounds and clamps)
            bitmap[i] = m[0] * r + m[1] * g + m[2] * b + m[3] * a + m[4] * 255;
            bitmap[i + 1] = m[5] * r + m[6] * g + m[7] * b + m[8] * a + m[9] * 255;
            bitmap[i + 2] = m[10] * r + m[11] * g + m[12] * b + m[13] * a + m[14] * 255;
            bitmap[i + 3] = m[15] * r + m[16] * g + m[17] * b + m[18] * a + m[19] * 255;
        }
        return this;
    }

    /**
     * Moves every point of the image with an affine transform, in one resampling: rotation, scaling, skew, flips and
     * shifts in any mix and around any point
     * @remarks
     * The six numbers are SVG's `matrix(a b c d e f)`: a point (x, y) of the image ends up at (a x + c y + e,
     * b x + d y + f), with y pointing down. The image grows to hold the result (`expand: false` keeps its size), so a shift
     * only shows with `expand: false`. The edges fade, like the pixels outside were transparent. A transform that flattens
     * the image (a factor of 0) is refused. With a gain map (an HDR image), the map moves with the image
     * @example
     * ```ts
     * image.transform([1, 0, Math.tan(-0.3), 1, 0, 0]);             // slanted like italics, around the middle
     * image.transform([0.5, 0, 0, 0.5, 0, 0], { origin: { x: 0, y: 0 } }); // half the size
     * image.transform([-1, 0, 0, 1, 0, 0]);                         // flipped horizontally
     * const a = Math.PI / 6;
     * image.transform([Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]); // turned 30° clockwise
     * ```
     * @param matrix The six values [a, b, c, d, e, f]
     * @param options See {@link TransformOptions}
     * @see {@link Image.rotate} for turning by an angle
     */
    transform(matrix: AffineTransform, options: TransformOptions = {}): this {
        checkOptions(options, 'image.transform([1, 0, 0, 1, 0, 0], { expand: false })');
        if (matrix === null || typeof matrix !== 'object') throw new TypeError(`transform() takes an array of 6 values, like transform([1, 0, 0, 1, 0, 0]), not ${shown(matrix)}`);
        if (matrix.length !== 6) throw new RangeError(`a transform must have 6 values, [a, b, c, d, e, f], not ${(matrix as ArrayLike<number>).length}`);
        // (numbers only: a string is a mistake in data like this)
        const values = Array.from({ length: 6 }, (_, i) => finite(matrix[i], 'transform value'));
        const { origin = {}, expand = true, mode = 'bilinear' } = options;
        if (typeof origin !== 'object' || origin === null) throw new TypeError(`transform() takes an origin object like { x: 10, y: 20 }, not ${shown(origin)}`);
        oneOf(mode, TRANSFORM_MODES, 'transform mode');
        boolean(expand, 'expand');
        const { x: pivotX = this.width / 2, y: pivotY = this.height / 2 } = origin;
        finite(pivotX, 'origin x');
        finite(pivotY, 'origin y');

        // around the origin: move it to (0, 0), transform, move it back
        const around = multiply(multiply([1, 0, 0, 1, pivotX, pivotY], values), [1, 0, 0, 1, -pivotX, -pivotY]);
        const inverse = invert(around);
        if (!inverse) throw new RangeError('The transform has to be invertible: it can\'t flatten the image');

        const { width, height } = this;
        // (the canvas's top left corner in the transformed space, which isn't on a pixel border for a scale around the
        // middle of an image of odd size: then the grid starts there, so that doubling an image is exactly doubling)
        let left = 0, top = 0, outWidth = width, outHeight = height;
        if (expand) {
            const xs: number[] = [], ys: number[] = [];
            for (const [x, y] of [[0, 0], [width, 0], [0, height], [width, height]]) {
                xs.push(around[0] * x + around[2] * y + around[4]);
                ys.push(around[1] * x + around[3] * y + around[5]);
            }
            const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
            // the size rounds, the transformed image is centered on the canvas (a turned image is a bit off a pixel size)
            outWidth = Math.max(1, Math.round(maxX - minX));
            outHeight = Math.max(1, Math.round(maxY - minY));
            left = minX - (outWidth - (maxX - minX)) / 2;
            top = minY - (outHeight - (maxY - minY)) / 2;
            checkGrowth(outWidth, outHeight, 'The transform');
        }

        const out = new Image(outWidth, outHeight);
        sampleAffine(this.bitmap, width, height, out.bitmap, outWidth, outHeight, inverse, left, top, mode);
        const scale = Math.sqrt(Math.abs(around[0] * around[3] - around[1] * around[2]));
        this.__gain_map__?.__transform__(width, height, outWidth, outHeight, (X, Y) => {
            const x = X + left, y = Y + top;
            return [inverse[0] * x + inverse[2] * y + inverse[4], inverse[1] * x + inverse[3] * y + inverse[5]];
        }, scale);
        this.__moved__?.(1, 1, left, top);
        return this.__apply__(out);
    }

    /**
     * Adds a shadow behind the image, shaped by its alpha: a drop shadow with an offset, or a glow without one
     * (`image.dropShadow({ blur: 8, color: 0xff2fb9ff })`, with `spread` to make it stronger). The image grows to fit
     * the shadow, unless `expand` is `false`
     * @param options See {@link ShadowOptions}
     * @throws {@link LimitError} if the size or offset of the shadow would make the image larger than an image can be
     */
    dropShadow(options: ShadowOptions = {}): this {
        checkOptions(options, 'image.dropShadow({ blur: 8 })');
        const { x = 0, y = 0, blur = 0, spread = 0, color = 0x00000080, expand = true } = options;
        boolean(expand, 'expand');
        finite(x, 'x');
        finite(y, 'y');
        nonNegative(blur, 'blur');
        nonNegative(spread, 'spread');
        const [r, g, b, a] = Colors.toRGBA(checkColor(color));

        // the shadow's room: the spread and what the blur reaches (3 standard deviations), and a border for the outline
        const reach = spread + 3 * blur, margin = Math.ceil(reach) + 1;
        const layer = this.__shape_layer__(margin);
        const width = layer.width;
        const coverage = new Uint8Array(width * layer.height);
        for (let i = 0; i < coverage.length; i++) coverage[i] = layer.bitmap[i * 4 + 3];
        const grown = spread > 0 ? outline(coverage, width, layer.height, spread) : null;
        const bitmap = layer.bitmap;
        for (let i = 0; i < coverage.length; i++) {
            bitmap[i * 4] = r;
            bitmap[i * 4 + 1] = g;
            bitmap[i * 4 + 2] = b;
            bitmap[i * 4 + 3] = (grown ? grown[i] * 255 : coverage[i]) * a / 255;
        }
        if (blur > 0) {
            layer.blur(blur);
            // (a flat color: blurring the alpha only, the exact color goes back, 8 bit premultiplied colors drift where it's faint)
            for (let i = 0; i < coverage.length; i++) {
                if (!bitmap[i * 4 + 3]) continue;
                bitmap[i * 4] = r;
                bitmap[i * 4 + 1] = g;
                bitmap[i * 4 + 2] = b;
            }
        }

        return this.__under__(layer, x - margin, y - margin, expand ? {
            left: Math.max(0, Math.ceil(reach - x)),
            top: Math.max(0, Math.ceil(reach - y)),
            right: Math.max(0, Math.ceil(reach + x)),
            bottom: Math.max(0, Math.ceil(reach + y))
        } : { left: 0, top: 0, right: 0, bottom: 0 });
    }

    /**
     * Draws an outline around the image's shape (its alpha): the sticker effect for cut-out images, or an outline for
     * text. The image grows to fit it, unless `expand` is `false`
     * @param options See {@link OutlineOptions}
     * @throws {@link LimitError} if the width would make the image larger than an image can be
     */
    outline(options: OutlineOptions = {}): this {
        checkOptions(options, 'image.outline({ width: 4 })');
        const { width = 1, color = 0x000000ff, expand = true } = options;
        boolean(expand, 'expand');
        nonNegative(width, 'outline width');
        const [r, g, b, a] = Colors.toRGBA(checkColor(color));
        if (width === 0) return this;

        const margin = Math.ceil(width) + 1;
        const layer = this.__shape_layer__(margin);
        const coverage = new Uint8Array(layer.width * layer.height);
        for (let i = 0; i < coverage.length; i++) coverage[i] = layer.bitmap[i * 4 + 3];
        const stroke = outline(coverage, layer.width, layer.height, width);
        const bitmap = layer.bitmap;
        for (let i = 0; i < coverage.length; i++) {
            // (around the shape only: it shows through translucent pixels neither)
            bitmap[i * 4] = r;
            bitmap[i * 4 + 1] = g;
            bitmap[i * 4 + 2] = b;
            bitmap[i * 4 + 3] = stroke[i] * (1 - coverage[i] / 255) * a;
        }

        const grow = Math.ceil(width);
        return this.__under__(layer, -margin, -margin, expand
            ? { left: grow, top: grow, right: grow, bottom: grow }
            : { left: 0, top: 0, right: 0, bottom: 0 });
    }

    /**
     * A transparent image with this one's alpha in the middle, with a margin all around
     * @internal
     * @ignore
     */
    protected __shape_layer__(margin: number): Image {
        checkGrowth(this.width + 2 * margin, this.height + 2 * margin, 'The shadow or outline');
        const layer = new Image(this.width + 2 * margin, this.height + 2 * margin);
        for (let y = 0; y < this.height; y++)
            for (let x = 0; x < this.width; x++)
                layer.bitmap[((y + margin) * layer.width + x + margin) * 4 + 3] = this.bitmap[(y * this.width + x) * 4 + 3];
        return layer;
    }

    /**
     * Puts a layer behind the image on a larger canvas (the layer's position is relative to the image), keeping the
     * gain map in place
     * @internal
     * @ignore
     */
    protected __under__(layer: Image, layerX: number, layerY: number, grow: { left: number, top: number, right: number, bottom: number }): this {
        const { left, top, right, bottom } = grow;
        const width = this.width + left + right, height = this.height + top + bottom;
        checkGrowth(width, height, 'The shadow or outline');
        const result = new Image(width, height);
        result.composite(layer, { x: layerX + left, y: layerY + top });
        const map = this.__gain_map__;
        this.__gain_map__ = null;
        try {
            result.composite(this, { x: left, y: top });
        } finally {
            this.__gain_map__ = map;
        }
        map?.__transform__(this.width, this.height, width, height, (X, Y) => [X - left, Y - top]);
        this.__moved__?.(1, 1, -left, -top);
        return this.__apply__(result);
    }

    /**
     * Sharpens the image with an unsharp mask: the difference to a blurred copy is amplified
     * @param options See {@link SharpenOptions}
     */
    sharpen(options?: SharpenOptions): this;
    sharpen(options: SharpenOptions = {}): this {
        checkOptions(options, 'sharpen({ amount: 0.5 })');
        const { amount: givenAmount = 1, radius: givenRadius = 1 } = options;
        const amount = nonNegative(givenAmount, 'sharpen amount'), radius = positive(givenRadius, 'sharpen radius');

        const blurred = premultiply(this.bitmap);
        gaussianBlur(blurred, this.width, this.height, radius);

        const bitmap = this.bitmap;
        for (let i = 0; i < bitmap.length; i += 4) {
            const a = blurred[i + 3];
            if (a < 0.5 || bitmap[i + 3] === 0) continue;

            // the clamped bitmap rounds and clamps
            const f = 255 / a;
            bitmap[i] += amount * (bitmap[i] - blurred[i] * f);
            bitmap[i + 1] += amount * (bitmap[i + 1] - blurred[i + 1] * f);
            bitmap[i + 2] += amount * (bitmap[i + 2] - blurred[i + 2] * f);
        }

        return this;
    }

    /**
     * Multiplies the color channels, e.g. 1.2 makes the image 20% brighter
     * @param factor The factor (>= 0, 1 keeps the image)
     */
    brightness(factor: number): this {
        if (this.__gain_map__) return this.__recolor__(image => image.brightness(factor), false, v => v * factor);
        factor = nonNegative(factor, 'brightness factor');
        return this.__map_channels__(v => v * factor);
    }

    /**
     * Scales the color channels' distance from mid gray, e.g. 1.5 increases the contrast, 0.5 reduces it
     * @param factor The factor (>= 0, 1 keeps the image, 0 makes it gray)
     */
    contrast(factor: number): this {
        if (this.__gain_map__) return this.__recolor__(image => image.contrast(factor), false, v => (v - 0.5) * factor + 0.5);
        factor = nonNegative(factor, 'contrast factor');
        return this.__map_channels__(v => (v - 127.5) * factor + 127.5);
    }

    /**
     * Applies a gamma correction, values above 1 brighten the dark tones, values below 1 darken them
     * @param gamma The gamma (> 0, 1 keeps the image)
     */
    gamma(gamma: number): this {
        if (this.__gain_map__) return this.__recolor__(image => image.gamma(gamma), false, v => Math.max(0, v) ** (1 / gamma));
        gamma = positive(gamma, 'gamma');
        return this.__map_channels__(v => 255 * (v / 255) ** (1 / gamma));
    }

    /**
     * Converts the image to grayscale by its luma (ITU-R 601, like Pillow), keeping the alpha
     */
    grayscale(): this {
        if (this.__gain_map__) return this.__recolor__(image => image.grayscale(), true);
        const bitmap = this.bitmap;
        for (let i = 0; i < bitmap.length; i += 4)
            bitmap[i] = bitmap[i + 1] = bitmap[i + 2] = bitmap[i] * 19595 + bitmap[i + 1] * 38470 + bitmap[i + 2] * 7471 + 0x8000 >> 16;
        return this;
    }

    /**
     * Applies a sepia tone
     */
    sepia(): this {
        if (this.__gain_map__) return this.__recolor__(image => image.sepia(), true);
        const bitmap = this.bitmap;
        for (let i = 0; i < bitmap.length; i += 4) {
            const r = bitmap[i], g = bitmap[i + 1], b = bitmap[i + 2];
            bitmap[i] = 0.393 * r + 0.769 * g + 0.189 * b;
            bitmap[i + 1] = 0.349 * r + 0.686 * g + 0.168 * b;
            bitmap[i + 2] = 0.272 * r + 0.534 * g + 0.131 * b;
        }
        return this;
    }

    /**
     * Makes a color transparent, like GIMP's "Color to Alpha": the color is removed from every pixel and replaced by
     * transparency, so pixels that are partly the color (e.g. antialiased edges against a background) become
     * semi-transparent instead of keeping a fringe of it.
     * The color is removed everywhere in the image, not only from a connected background: removing a white
     * background also makes white areas inside the subject (e.g. eyes in a logo) transparent
     * @param options See {@link ColorToAlphaOptions}
     */
    colorToAlpha(options?: ColorToAlphaOptions): this;
    colorToAlpha(options: ColorToAlphaOptions = {}): this {
        checkOptions(options, 'colorToAlpha({ color: 0xffffffff })');
        const { color: colorOption, transparencyThreshold = 0, opacityThreshold = 1 } = options;
        let color = colorOption;
        finite(transparencyThreshold, 'transparencyThreshold');
        finite(opacityThreshold, 'opacityThreshold');
        if (!(transparencyThreshold >= 0 && opacityThreshold <= 1 && transparencyThreshold < opacityThreshold))
            // eslint-disable-next-line no-restricted-syntax -- two values that have to fit each other
            throw new RangeError(`transparencyThreshold must be 0 or more and below opacityThreshold, which must be 1 or less, not ${transparencyThreshold} and ${opacityThreshold}`);

        const bitmap = this.bitmap;
        if (color !== undefined) color = checkColor(color);
        const c = color === undefined ? [bitmap[0], bitmap[1], bitmap[2]] : [color >>> 24, color >> 16 & 255, color >> 8 & 255];

        for (let i = 0; i < bitmap.length; i += 4) {
            // how far the pixel is from the color: the alpha it needs to be "pixel = alpha * X + (1 - alpha) * color"
            let distance = 0;
            for (let k = 0; k < 3; k++) {
                const d = bitmap[i + k] - c[k];
                const a = d > 0 ? d / (255 - c[k]) : d < 0 ? -d / c[k] : 0;
                if (a > distance) distance = a;
            }

            const alpha = distance <= transparencyThreshold ? 0 : distance >= opacityThreshold ? 1
                : (distance - transparencyThreshold) / (opacityThreshold - transparencyThreshold);

            // unmix the color, so it looks the same over the removed color
            if (alpha > 0) for (let k = 0; k < 3; k++) bitmap[i + k] = Math.round((bitmap[i + k] - c[k]) / alpha + c[k]);
            bitmap[i + 3] = Math.round(bitmap[i + 3] * alpha);
        }

        return this;
    }

    /**
     * Maps every color channel value through a function (evaluated once per value 0..255), alpha is kept
     * @internal
     * @ignore
     */
    protected __map_channels__(map: (value: number) => number): this {
        const lut = new Uint8ClampedArray(256);
        for (let v = 0; v < 256; v++) lut[v] = map(v);

        const bitmap = this.bitmap;
        for (let i = 0; i < bitmap.length; i += 4) {
            bitmap[i] = lut[bitmap[i]];
            bitmap[i + 1] = lut[bitmap[i + 1]];
            bitmap[i + 2] = lut[bitmap[i + 2]];
        }

        return this;
    }

    /**
     * Gets the average color of the image, weighting each pixel by its opacity
     * @returns The average color (fully opaque), black for fully transparent images
     * @see {@link Image.dominantColor} for the color that most of the image has
     */
    averageColor(): Color {
        let r = 0, g = 0, b = 0, weight = 0;
        for (let i = 0; i < this.bitmap.length; i += 4) {
            const a = this.bitmap[i + 3];
            r += this.bitmap[i] * a;
            g += this.bitmap[i + 1] * a;
            b += this.bitmap[i + 2] * a;
            weight += a;
        }

        if (!weight) return Colors.fromRGBA(0, 0, 0, 0xff);
        return Colors.fromRGBA(Math.round(r / weight), Math.round(g / weight), Math.round(b / weight), 0xff);
    }

    /**
     * Gets the image's dominant color: the colors are counted in a histogram of 16 levels per channel, and the average
     * of the pixels in the fullest bin is returned (so it is a color the image has, not a mix of two hues)
     * @param options Which colors to ignore, see {@link DominantColorOptions}
     * @return The image's dominant color (fully opaque); mostly transparent pixels are ignored.
     *     If every pixel is ignored as black or white, the filter is dropped
     * @see {@link Image.averageColor} for the mix of all colors
     */
    dominantColor(options?: DominantColorOptions): Color;
    dominantColor(options: DominantColorOptions = {}): Color {
        checkOptions(options, 'dominantColor({ ignoreBlack: false })');
        const { ignoreBlack = true, ignoreWhite = true, threshold: bwThreshold = 60 } = options;
        boolean(ignoreBlack, 'ignoreBlack');
        boolean(ignoreWhite, 'ignoreWhite');
        const threshold = finite(bwThreshold, 'threshold');
        // eslint-disable-next-line no-restricted-syntax -- the one threshold that goes to 256
        if (threshold < 0 || threshold > 256) throw new RangeError(`threshold must be 0-256, not ${threshold}`);
        const pixels = this.__bytes__();

        const color = quantize.dominantColor(pixels, (r, g, b) =>
            !(ignoreBlack && Math.max(r, g, b) < threshold) && !(ignoreWhite && Math.min(r, g, b) > 255 - threshold))
            || quantize.dominantColor(pixels, () => true);

        return color ? Colors.fromRGB(...color) : Colors.fromRGBA(0, 0, 0, 0xff);
    }

    /**
     * Rotates the image clockwise by the given angle in degrees (like CSS' `rotate()`; negative angles turn it
     * counterclockwise). Multiples of 90° move whole pixels; other angles resample the image (see
     * {@link RotateOptions.mode}). By default the image grows so the corners fit (a quarter turn swaps width and
     * height); with `expand: false` it keeps its size, also for quarter turns, and what doesn't fit is cut off
     * @example
     * ```ts
     * image.rotate(90);                          // a quarter turn clockwise: width and height swap
     * image.rotate(-15, { expand: false });      // 15° counterclockwise, the size stays and the corners are cut off
     * ```
     * @param angle The angle in degrees, clockwise
     * @param options See {@link RotateOptions}
     * @see {@link Image.transform} for skews, flips and shifts
     */
    rotate(angle: number, options?: RotateOptions): this;
    rotate(angle: number, options: RotateOptions = {}): this {
        checkOptions(options, 'rotate(angle, { expand: false })');
        const { expand = true, mode = 'bilinear' } = options;
        oneOf(mode, TRANSFORM_MODES, 'rotate mode');
        boolean(expand, 'expand');
        // (counterclockwise from here on: the image's y axis points down, so this turns it clockwise on screen)
        angle = ((-finite(angle, 'angle') % 360) + 360) % 360;
        if (angle === 0) return this;

        const {width, height} = this;
        const src = this.__u32__;

        // (the gain map: the same rotation, sampled)
        const rotateGainMap = (outWidth: number, outHeight: number): void => {
            const rad = angle * Math.PI / 180, sin = Math.sin(rad), cos = Math.cos(rad);
            this.__gain_map__?.__transform__(width, height, outWidth, outHeight, (X, Y) => {
                const dx = X - outWidth / 2, dy = Y - outHeight / 2;
                return [dx * cos - dy * sin + width / 2, dx * sin + dy * cos + height / 2];
            });
        };

        // right angles are exact pixel permutations
        if (angle === 90 || angle === 180 || angle === 270) {
            const out = new Image(angle === 180 ? width : height, angle === 180 ? height : width);
            const dst = out.__u32__;

            for (let y = 0; y < height; y++)
                for (let x = 0; x < width; x++) {
                    const i = src[y * width + x];
                    if (angle === 90) dst[(width - 1 - x) * height + y] = i;
                    else if (angle === 180) dst[(height - 1 - y) * width + width - 1 - x] = i;
                    else dst[x * height + height - 1 - y] = i;
                }

            if (!expand && out.width !== width) {
                // (without `expand` the image keeps its size: the turned image is centered in it, what doesn't fit is cut off)
                const canvas = new Image(width, height), target = canvas.__u32__, turned = out.__u32__;
                const left = Math.floor((width - out.width) / 2), top = Math.floor((height - out.height) / 2);
                for (let y = Math.max(0, top); y < Math.min(height, top + out.height); y++)
                    for (let x = Math.max(0, left); x < Math.min(width, left + out.width); x++)
                        target[y * width + x] = turned[(y - top) * out.width + x - left];
                rotateGainMap(width, height);
                this.__moved__?.(1, 1, 0, 0);
                return this.__apply__(canvas);
            }
            rotateGainMap(out.width, out.height);
            this.__moved__?.(1, 1, (width - out.width) / 2, (height - out.height) / 2);
            return this.__apply__(out);
        }

        const rad = angle * Math.PI / 180;
        const sin = Math.sin(rad), cos = Math.cos(rad);
        const outWidth = expand ? Math.round(Math.abs(width * cos) + Math.abs(height * sin)) : width;
        const outHeight = expand ? Math.round(Math.abs(width * sin) + Math.abs(height * cos)) : height;
        const out = new Image(outWidth, outHeight);
        rotateGainMap(outWidth, outHeight);
        // bilinear: 8-bit sampling, about twice as fast, within a step of the precise sampling below (tests/rotate.js)
        if (mode === 'bilinear' && rotateBilinear(this.bitmap, width, height, out.bitmap, outWidth, outHeight, sin, cos)) {
            this.__moved__?.(1, 1, (width - outWidth) / 2, (height - outHeight) / 2);
            return this.__apply__(out);
        }
        // the source position of each output position (pixel centers), around the middles of both images
        const inverse: [number, number, number, number, number, number] = [cos, sin, -sin, cos,
            width / 2 - cos * outWidth / 2 + sin * outHeight / 2, height / 2 - sin * outWidth / 2 - cos * outHeight / 2];
        sampleAffine(this.bitmap, width, height, out.bitmap, outWidth, outHeight, inverse, 0, 0, mode);
        this.__moved__?.(1, 1, (width - outWidth) / 2, (height - outHeight) / 2);
        return this.__apply__(out);
    }

    /**
     * Flips / mirrors the image horizontally or vertically
     * @param direction The direction to flip, see {@link FlipDirection}
     */
    flip(direction: FlipDirection): this {
        oneOf(direction, FLIP_DIRECTIONS, 'flip direction');
        const u32 = this.__u32__;
        const {width, height} = this;

        if (direction === 'horizontal') {
            for (let y = 0; y < height; y++) u32.subarray(y * width, (y + 1) * width).reverse();
        } else {
            for (let y = 0; y < height >> 1; y++) {
                const top = u32.slice(y * width, (y + 1) * width);
                u32.copyWithin(y * width, (height - 1 - y) * width, (height - y) * width);
                u32.set(top, (height - 1 - y) * width);
            }
        }

        this.__gain_map__?.__transform__(width, height, width, height, direction === 'horizontal' ? (X, Y) => [width - X, Y] : (X, Y) => [X, height - Y]);
        return this;
    }

    /**
     * @internal the bitmap as a plain byte view
     * @ignore
     */
    protected __bytes__(): Uint8Array {
        return new Uint8Array(this.bitmap.buffer, this.bitmap.byteOffset, this.bitmap.byteLength);
    }

    /**
     * A change after which the image has no HDR highlights (the inverts: the boosted light would become the darkest):
     * made to the pixels, the map then boosts nothing
     * @internal
     * @ignore
     */
    protected __unboost__(apply: (image: Image) => void): this {
        const map = this.__gain_map__ as GainMap;
        this.__gain_map__ = null;
        try {
            apply(this);
        } finally {
            this.__gain_map__ = gain.neutralMap(map, this.width, this.width, this.height);
        }
        return this;
    }

    /**
     * A color change with a gain map: made to the pixels (without the map), then to the map (the same change made to
     * the HDR rendition, see util/gain.ts; `exact`: the change as a function of an encoded value, for values above SDR
     * white too). Changes of only the colors' hue and saturation leave a single channel map as it is
     * @internal
     * @ignore
     */
    protected __recolor__(apply: (image: Image) => void, chromaOnly = false, exact?: (value: number) => number): this {
        const map = this.__gain_map__ as GainMap;
        this.__gain_map__ = null;
        try {
            if (chromaOnly && map.channels === 1) {
                apply(this);
                return this;
            }
            const before = this.__resize__(map.width, map.height);
            apply(this);
            gain.recolor(map, before, apply, exact);
            return this;
        } finally {
            this.__gain_map__ = map;
        }
    }


    /**
     * @internal
     * @ignore
     */
    protected __apply__(image: Image): this {
        this.__width__ = image.__width__;
        this.__height__ = image.__height__;
        this.__bitmap__ = image.__bitmap__;
        this.__view__ = image.__view__;
        this.__u32__ = image.__u32__;

        return this;
    }

    /**
     * Rounds the image's corners, with antialiased edges
     * @param options See {@link RoundCornersOptions}
     * @see {@link Image.cropCircle} for a circle
     */
    roundCorners(options?: RoundCornersOptions): this;
    roundCorners(options: RoundCornersOptions = {}): this {
        checkOptions(options, 'roundCorners({ radius: 10 })');
        const { radius: givenRadius = Math.min(this.width, this.height) / 4 } = options;
        let radius = nonNegative(givenRadius, 'radius');
        radius = Math.min(radius, this.width / 2, this.height / 2);
        const size = Math.ceil(radius);

        // coverage of the top left corner, mirrored onto the others
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const coverage = pixelCoverage(x, y, (sx, sy) => sx >= radius || sy >= radius || (sx - radius) ** 2 + (sy - radius) ** 2 <= radius * radius);
                if (coverage >= 1) continue;

                // corners can share the middle row/column of odd sized images
                const corners = new Set([[x, y], [this.width - 1 - x, y], [x, this.height - 1 - y], [this.width - 1 - x, this.height - 1 - y]].map(([px, py]) => py * this.width + px));
                for (const pixel of corners) this.bitmap[pixel * 4 + 3] *= coverage;
            }
        }

        return this;
    }

    /**
     * Applies a fisheye (barrel distortion) effect
     * @param options See {@link FisheyeOptions}
     * @throws `RangeError` if the strength is 0 or less
     */
    fisheye(options?: FisheyeOptions): this;
    fisheye(options: FisheyeOptions = {}): this {
        checkOptions(options, 'fisheye({ strength: 3 })');
        const strength = positive(options.strength === undefined ? 2 : options.strength, 'strength');
        const r = new Image(this.width, this.height);

        const w = this.width;
        const h = this.height;
        const tu32 = this.__u32__;
        const ru32 = r.__u32__;

        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const xco = (x + 0.5) / w - 0.5;
                const yco = (y + 0.5) / h - 0.5;
                const dfc = Math.sqrt(xco ** 2 + yco ** 2);

                if (dfc === 0) {
                    ru32[y * w + x] = tu32[y * w + x];
                    continue;
                }

                const dis = 2 * dfc ** strength;
                const nx = Math.floor((dis * xco / dfc + 0.5) * w);
                const ny = Math.floor((dis * yco / dfc + 0.5) * h);
                if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;

                ru32[y * w + x] = tu32[ny * w + nx];
            }
        }

        this.__gain_map__?.__transform__(w, h, w, h, (X, Y) => {
            const xco = X / w - 0.5, yco = Y / h - 0.5, dfc = Math.sqrt(xco ** 2 + yco ** 2);
            if (dfc === 0) return [X, Y];
            const dis = 2 * dfc ** strength;
            return [(dis * xco / dfc + 0.5) * w, (dis * yco / dfc + 0.5) * h];
        });
        return this.__apply__(r);
    }


    /**
     * Encodes the image into a PNG, with the smallest lossless color type (a palette for up to 256 colors,
     * grayscale or RGB, alpha only if needed). Uses the runtime's native zlib when available, so the compressed
     * bytes can differ between runtimes and browsers; the pixels are the same
     * @param options See {@link PNGEncodeOptions}
     * @return The encoded data
     */
    encodePNG(options?: PNGEncodeOptions): Promise<Uint8Array<ArrayBuffer>>;
    async encodePNG(options: PNGEncodeOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
        checkOptions(options, 'encodePNG({ compression: 9, metadata: { author: \'me\' } })');
        const { compression = 4, threads = defaultThreads(), colors, dither = 'floyd-steinberg', ditherStrength = 0.85, metadata = {} } = options;
        checkThreads(threads);
        const palette = quantize.paletteOptions(colors, dither, ditherStrength);

        return png.encodeRGBA(this.__bytes__(), this.width, this.height, compressionLevel(compression), pngText(resolveMetadata(metadata)), threads, palette.colors === undefined ? undefined : { colors: palette.colors, dither: palette.dither, strength: palette.strength });
    }

    /**
     * Encodes the image into a JPEG. JPEG has no transparency: an image with transparent or translucent pixels is
     * composited onto the `background` color (black by default) first, the image itself stays unchanged. An image whose
     * pixels are all gray is written as a grayscale JPEG (one component)
     * @param options See {@link JPEGEncodeOptions}
     * @throws `RangeError` if the image is wider or higher than 65535 pixels, or the comment or the Exif fields of the metadata are longer than 65533 bytes
     */
    encodeJPEG(options?: JPEGEncodeOptions): Promise<Uint8Array<ArrayBuffer>>;
    async encodeJPEG(options: JPEGEncodeOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
        checkOptions(options, 'encodeJPEG({ quality: 80 })');
        const { quality: qualityOption = 90, subsampling, quantization, progressive = false, deringing = false, background = 0x000000ff, metadata = {}, gainMap: gainMapOption = true } = options;
        const quality = checkQuality(qualityOption);
        if (subsampling !== undefined) oneOf(subsampling, SUBSAMPLINGS, 'subsampling');
        if (quantization !== undefined) oneOf(quantization, QUANTIZATIONS, 'quantization');
        boolean(progressive, 'progressive');
        boolean(deringing, 'deringing');
        const backgroundColor = checkColor(background, 'background');
        const embed = gainMapEmbed(gainMapOption);
        const m = resolveMetadata(metadata);
        // (checked before the work: a JPEG segment holds 65533 bytes, the Exif one 6 of them for its header)
        const exif = exifData(m), comment = m.comment ? utf8(m.comment) : undefined;
        // eslint-disable-next-line no-restricted-syntax -- a limit of the format, not a range of the option
        if (comment && comment.length > 65533) throw new RangeError(`JPEG: the metadata's comment must be at most 65533 bytes in UTF-8, not ${comment.length}`);
        // eslint-disable-next-line no-restricted-syntax -- a limit of the format, not a range of the option
        if (exif && exif.length > 65527) throw new RangeError(`JPEG: the metadata's description, author, copyright, software and creation time must be at most 65533 bytes together in Exif, not ${exif.length + 6}`);

        // (before any pass over the pixels: one over an image the format can't store took seconds)
        checkFormatSize('JPEG', this.width, this.height, 0xffff);

        // without a gain map: the transparent pixels are composited onto the background row by row as the encoder reads
        // them (no copy of the image: __flattened__'s copy of 4 bytes a pixel was the peak memory)
        if (!this.__gain_map__) {
            const flat = this.__flatRows__(backgroundColor);
            const base = { exif, comment, subsampling, quantization, progressive, deringing };
            if (!flat) return jpeg.encode(this.__bytes__(), this.width, this.height, quality, { ...base, gray: this.__is_gray__() });
            return jpeg.encode(flat.pixels, this.width, this.height, quality, { ...base, gray: flat.gray(), rows: flat.row });
        }

        // transparent pixels: composited onto the opaque background (with the gain map, so the HDR light dims alike)
        const source = this.__flattened__(backgroundColor, embed !== null) ?? this;
        const gainMap = source.__gain_map__;
        // (an image whose pixels are all gray is written with one component, like cjpeg -grayscale: a third the data)
        const base = { exif, comment, subsampling, quantization, progressive, deringing, gray: source.__is_gray__() };
        if (!gainMap || !embed) return jpeg.encode(source.__bytes__(), source.width, source.height, quality, base);

        // the gain map's JPEG first: the primary's XMP holds its length
        const { quality: mapQuality, scale } = embed;
        let width: number | undefined, height: number | undefined;
        if (scale !== undefined) {
            width = Math.max(1, Math.round(this.width * scale));
            height = Math.max(1, Math.round(this.height * scale));
        }
        const params = gainMap.__params__();
        const map = gainMapCodec.mapWithMetadata(gainMap.__body__(mapQuality, width, height), params);
        const primary = jpeg.encode(source.__bytes__(), source.width, source.height, quality, { ...base, segments: gainMapCodec.primarySegments(map.length) });
        return gainMapCodec.finish(primary, map);
    }

    /**
     * Whether every pixel has the same red, green and blue (a grayscale image)
     * @internal
     * @ignore
     */
    protected __is_gray__(): boolean {
        const px = this.bitmap;
        for (let i = 0; i < px.length; i += 4) if (px[i] !== px[i + 1] || px[i] !== px[i + 2]) return false;
        return true;
    }

    /**
     * The image composited onto an opaque color, one row at a time, as `__flattened__` does (the same arithmetic, so the
     * same pixels), or null if it is opaque already. `pixels` is the scratch row that `row(y)` fills; `gray()` says
     * whether every composited pixel is gray (streamed, stops at the first colored one)
     * @internal
     * @ignore
     */
    protected __flatRows__(background: Color): { pixels: Uint8Array, row: (y: number) => void, gray: () => boolean } | null {
        const src = this.bitmap;
        let opaque = true;
        for (let i = 3; i < src.length && opaque; i += 4) opaque = src[i] === 255;
        if (opaque) return null;
        const width = this.width, bgR = background >>> 24, bgG = background >>> 16 & 255, bgB = background >>> 8 & 255;
        const scratch = new Uint8ClampedArray(width * 4);
        // the translucent pixels' results by alpha and value, a channel each (filled for an alpha when it first shows
        // up: the same arithmetic, worked out once per alpha instead of once per pixel)
        const mixed = new Uint8ClampedArray(3 << 16), known = new Uint8Array(256);
        const mix = (sa: number): void => {
            known[sa] = 1;
            const fa = sa / 255, ba = 1 - fa, a = fa + ba, r = bgR * ba, g = bgG * ba, b = bgB * ba;
            for (let c = 0, o = sa << 8; c < 256; c++, o++) {
                mixed[o] = (c * fa + r) / a;
                mixed[o + 65536] = (c * fa + g) / a;
                mixed[o + 131072] = (c * fa + b) / a;
            }
        };
        const row = (y: number): void => {
            // (source over an opaque background, the arithmetic of composite(): a clamped byte per channel)
            for (let x = 0, s = 4 * y * width, d = 0; x < width; x++, s += 4, d += 4) {
                const sa = src[s + 3];
                if (sa === 0) {
                    scratch[d] = bgR;
                    scratch[d + 1] = bgG;
                    scratch[d + 2] = bgB;
                    continue;
                }
                if (sa === 255) {
                    scratch[d] = src[s];
                    scratch[d + 1] = src[s + 1];
                    scratch[d + 2] = src[s + 2];
                    continue;
                }
                if (!known[sa]) mix(sa);
                const o = sa << 8;
                scratch[d] = mixed[o | src[s]];
                scratch[d + 1] = mixed[o + 65536 | src[s + 1]];
                scratch[d + 2] = mixed[o + 131072 | src[s + 2]];
            }
        };
        const gray = (): boolean => {
            for (let y = 0; y < this.height; y++) {
                row(y);
                for (let d = 0; d < scratch.length; d += 4) if (scratch[d] !== scratch[d + 1] || scratch[d] !== scratch[d + 2]) return false;
            }
            return true;
        };
        return { pixels: new Uint8Array(scratch.buffer), row, gray };
    }

    /**
     * The image composited onto an opaque color, or null if it is opaque already (formats without alpha)
     * @internal
     * @ignore
     */
    protected __flattened__(background: Color, withGainMap: boolean): Image | null {
        const pixels = this.bitmap;
        let opaque = true;
        for (let i = 3; i < pixels.length && opaque; i += 4) opaque = pixels[i] === 255;
        if (opaque) return null;
        const flat = new Image(this.width, this.height).fill((background | 0xff) >>> 0);
        if (withGainMap || !this.__gain_map__) return flat.composite(this);
        const withoutMap = this.clone();
        withoutMap.gainMap = null;
        return flat.composite(withoutMap);
    }

    /**
     * Encodes the image as WebP: lossless (usually 20-30% smaller than PNG, but slower to encode), or lossy with a
     * quality below 100
     * @param options See {@link WebPEncodeOptions}
     * @throws `RangeError` if the image is wider or higher than 16383 pixels (lossy) or 16384 (lossless): the limits of the two codecs
     */
    async encodeWebP(options: WebPEncodeOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
        checkOptions(options, 'image.encodeWebP({ quality: 80 })');
        const { quality, effort = 2, sharpYuv = false, alphaQuality = 100, threads = defaultThreads(), metadata = {} } = options;
        checkThreads(threads);
        const exif = exifData(resolveMetadata(metadata));
        const lossy = webp.lossyOptions(quality, effort, sharpYuv, alphaQuality);
        // (before the conversion of the pixels: the limits of the two codecs)
        checkFormatSize('WebP', this.width, this.height, lossy ? 16383 : 16384);
        if (!lossy) return webp.encode(this.__bytes__(), this.width, this.height, exif, threads, effort);
        return webp.encodeLossy(this.__bytes__(), this.width, this.height, lossy, exif);
    }

    /**
     * Encodes the image as run length encoded TGA (32 bit, or 24 bit if the image is opaque)
     * @param options See {@link TGAEncodeOptions}
     * @throws `RangeError` if the image is wider or higher than 65535 pixels
     */
    async encodeTGA(options: TGAEncodeOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
        checkOptions(options, 'image.encodeTGA({ metadata })');
        const { metadata = {} } = options;
        const { author, comment, creationTime: time, software } = resolveMetadata(metadata);
        return tga.encode(this.__bytes__(), this.width, this.height, { author, comment, time, software });
    }

    /**
     * Encodes the image as a GIF (one frame): at most 256 colors, transparency only on or off (pixels with an alpha below
     * 128 become transparent). For animations, see {@link Animation.encodeGIF}
     * @param options The palette size, the dithering and the metadata, see {@link GIFEncodeOptions}
     * @throws `RangeError` if the image is wider or higher than 65535 pixels
     */
    async encodeGIF(options: GIFEncodeOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
        checkOptions(options, 'image.encodeGIF({ colors: 64 })');
        const { colors = 256, dither = 'floyd-steinberg', ditherStrength = 0.85, metadata = {} } = options;
        const palette = quantize.paletteOptions(colors, dither, ditherStrength);
        checkFormatSize('GIF', this.width, this.height, 0xffff);
        const frame = { x: 0, y: 0, width: this.width, height: this.height, delay: 0, dispose: 1, pixels: this.__bytes__() };
        return gif.encode({ width: this.width, height: this.height, loopCount: 0, frames: [frame] }, { colors: palette.colors as number, dither: palette.dither, strength: palette.strength }, gifComments(resolveMetadata(metadata)));
    }

    /**
     * Encodes the image as BMP: with a palette if it is opaque and has at most 256 colors, else with 24 bit pixels, or
     * 32 bit ones if it has transparency
     */
    async encodeBMP(): Promise<Uint8Array<ArrayBuffer>> {
        return bmp.encode(this.__bytes__(), this.width, this.height);
    }

    /**
     * Encodes the image as QOI (3 channels if the image is opaque)
     */
    async encodeQOI(): Promise<Uint8Array<ArrayBuffer>> {
        return qoi.encode(this.__bytes__(), this.width, this.height);
    }

    /**
     * Encodes the image as AVIF (AV1, with an alpha image if the image has transparency)
     * @param options See {@link AVIFEncodeOptions}
     * @throws `RangeError` if the image is wider or higher than 65536 pixels
     */
    async encodeAVIF(options: AVIFEncodeOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
        checkOptions(options, 'image.encodeAVIF({ quality: 60 })');
        const { quality = 60, alphaQuality = 100, subsampling = '4:4:4', effort = 1, threads = defaultThreads(), metadata = {}, gainMap = true } = options;
        checkEffort(effort, 2);
        checkThreads(threads);
        oneOf(subsampling, SUBSAMPLINGS, 'subsampling');
        const exif = exifData(resolveMetadata(metadata));
        return avifEnc.encode(this.__bytes__(), this.width, this.height, {
            quality: checkQuality(quality), alphaQuality: checkQuality(alphaQuality, 'alphaQuality'), subsampling, effort, exif, threads, gainMap: this.__gain_map_pixels__(gainMap)
        });
    }

    /**
     * The gain map to write for an encode's gainMap option (its pixels at the asked scale, its parameters, the
     * quality), undefined without one
     * @internal
     * @ignore
     */
    protected __gain_map_pixels__(option: boolean | { quality?: number, scale?: number }): { pixels: Uint8Array, width: number, height: number, params: gainMapCodec.Params, quality: number } | undefined {
        const embed = gainMapEmbed(option);
        const gainMap = this.__gain_map__;
        if (!gainMap || !embed) return undefined;
        const { quality: mapQuality = 90, scale } = embed;
        let map = gainMap.image;
        if (scale !== undefined) {
            const width = Math.max(1, Math.round(this.width * scale)), height = Math.max(1, Math.round(this.height * scale));
            if (width !== map.width || height !== map.height) map = map.clone().resize(width, height);
        }
        return { pixels: map.__bytes__(), width: map.width, height: map.height, params: gainMap.__params__(), quality: mapQuality };
    }

    /**
     * Encodes the image as JPEG XL: losslessly (the default), or lossy with a quality. Alpha (if the image has
     * transparency) is lossless either way. The codestream is in the container, with the metadata as Exif
     * @remarks
     * Lossless works like libjxl's `cjxl -e 3` (a palette of up to 1024 colors, else palettes of channels using few of
     * their values; YCoCg; the weighted predictor in contexts of its error; grayscale if the image is), at effort 0 the
     * codestream byte for byte like `cjxl -e 1` on CPUs with AVX2 or NEON (its fast lossless mode: the gradient predictor,
     * a palette if the image has at most 511 colors besides black, else YCoCg). Lossy works like `cjxl -q`: XYB, varblocks
     * of libjxl's search, chroma from luma, the edge preserving filter
     * @param options See {@link JXLEncodeOptions}
     */
    async encodeJXL(options: JXLEncodeOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
        checkOptions(options, 'image.encodeJXL({ quality: 90 })');
        const { quality, effort = 1, threads = defaultThreads(), metadata = {}, gainMap = true } = options;
        checkEffort(effort, 2);
        checkThreads(threads);
        // (cjxl's distance of a quality)
        const distanceOf = (q: number): number => q >= 100 ? 0 : q >= 30 ? 0.1 + (100 - q) * 0.09 : 53 / 3000 * q * q - 23 / 20 * q + 25;
        const distance = quality === undefined ? 0 : distanceOf(checkQuality(quality));
        const map = this.__gain_map_pixels__(gainMap);
        return jxl.encode(this.__bytes__(), this.width, this.height, exifData(resolveMetadata(metadata)), distance, effort, threads, map && { ...map, distance: distanceOf(map.quality) });
    }

    /**
     * Encodes the image as the smallest fitting Netpbm format: PBM for black and white images, PGM for grayscale ones,
     * PPM for others, PAM if the image has transparency
     */
    async encodePNM(): Promise<Uint8Array<ArrayBuffer>> {
        return netpbm.encode(this.__bytes__(), this.width, this.height);
    }

    /**
     * Decodes an image (PNG, JPEG, TIFF, WebP, BMP, ICO, CUR, QOI, PBM, PGM, PPM, PAM, PFM, Radiance HDR, TGA, AVIF or
     * JPEG XL)
     * @remarks
     * For animations (GIFs, animated WebPs, AVIF image sequences, JPEG XL animations) this is the first frame, composed
     * onto the canvas as {@link Animation.decode} has it, and decoding stops after it: use {@link Animation.decode} for all
     * frames. For APNGs this is the default image, which is what viewers without APNG support show; for icons and cursors
     * it's their largest image
     * @example
     * ```ts
     * const image = await Image.decode(bytes); // the file's bytes, e.g. from fs.readFile() or fetch()
     * const webp = await image.resize({ width: 800 }).encodeWebP({ quality: 80 });
     * ```
     * @param input The binary data to decode
     * @param options See {@link DecodeOptions}. JPEGs, TIFFs, PNGs, WebPs and JPEG XLs are rotated/mirrored as their orientation
     *     says by default: photos taken with a rotated camera are stored sideways. The Exif orientation tag counts (for
     *     JPEGs, the first Exif block's), even when it is 1; without one, JPEGs, PNGs and WebPs use their XMP's
     * @return The decoded image
     * @throws {@link LimitError} if the image has more than `options.maxPixels` pixels (checked before its pixels are
     *     allocated)
     * @throws `Error` if the data isn't a supported image, or is damaged or truncated (the underlying error is its `cause`)
     */
    static async decode(input: BinaryData, options: DecodeOptions = {}): Promise<Image> {
        checkOptions(options, 'Image.decode(data, { maxPixels: 1e8 })');
        const { applyOrientation = true, applyColorProfile = true, maxPixels = MAX_PIXELS, toneMapping = 'reinhard', threads = defaultThreads(), gainMap = true } = options;
        const hint = sizeHint(options.sizeHint);
        checkThreads(threads);
        pixelLimit(maxPixels);
        oneOf(toneMapping, TONE_MAPPINGS, 'toneMapping');
        boolean(applyOrientation, 'applyOrientation');
        boolean(applyColorProfile, 'applyColorProfile');
        boolean(gainMap, 'gainMap');
        const data = view(input);
        const dataView = new DataView(data.buffer, data.byteOffset, data.byteLength);

        // (a JPEG decoded scaled down: its full size, to scale its gain map alike)
        let fullSize = null as { width: number, height: number } | null;
        const decoded: { width: number, height: number, pixels: Uint8Array, orientation?: number, icc?: Uint8Array, cicp?: [number, number], colorSpace?: jxl.ColorSpace, gainMap?: avif.DecodedGainMap } = await decoding(() => {
            if (ImageType.isPNG(dataView)) return png.decode(data, maxPixels);
            if (ImageType.isJPEG(dataView)) {
                const scale = hint ? jpegScale(data, applyOrientation, hint) : 1;
                const result = jpeg.decode(data, { maxPixels, scale });
                if (scale > 1) fullSize = jpeg.header(data);
                return result;
            }
            if (ImageType.isTIFF(dataView)) return tiff.decode(data, maxPixels);
            if (ImageType.isWebP(dataView)) {
                if (!webp.isAnimated(data)) return webp.decode(data, maxPixels);
                // the first frame only: the rest of the file isn't decoded
                const animation = webp.decodeAnimation(data, true, maxPixels);
                return { width: animation.width, height: animation.height, pixels: webp.composite(animation)[0].pixels, orientation: animation.orientation, icc: animation.icc };
            }
            // bitmaps can hold a JPEG or PNG, icons PNGs
            const bitmap = async (decoded: bmp.Decoded): Promise<{ width: number, height: number, pixels: Uint8Array }> => {
                if (!('embedded' in decoded)) return decoded;
                // (without their orientation tags)
                const { width, height, pixels } = decoded.embedded === 'png' ? await png.decode(decoded.data, maxPixels) : jpeg.decode(decoded.data, { maxPixels });
                return { width, height, pixels };
            };
            if (ImageType.isAVIF(dataView)) return avif.decode(data, maxPixels, toneMapping, threads, gainMap);
            if (ImageType.isJXL(dataView)) return jxl.decode(data, maxPixels, toneMapping, threads, gainMap);
            if (ImageType.isBMP(dataView)) return bitmap(bmp.decode(data, maxPixels));
            if (ImageType.isICO(dataView) || ImageType.isCUR(dataView)) return bitmap(ico.decode(data, maxPixels));
            if (ImageType.isQOI(dataView)) return qoi.decode(data, maxPixels);
            if (ImageType.isPNM(dataView)) return netpbm.decode(data, maxPixels, toneMapping);
            if (ImageType.isHDR(dataView)) return hdr.decode(data, maxPixels, toneMapping);
            if (ImageType.isTGA(dataView)) return tga.decode(data, maxPixels);
            if (ImageType.isGIF(dataView)) {
                // the first frame only: the rest of the file isn't decoded
                const gifData = gif.decode(data, true, maxPixels);
                const [first] = gif.composite(gifData);
                if (!first) throw new Error('GIF: no frames');
                return { width: gifData.width, height: gifData.height, pixels: first.pixels };
            }
            throw new Error('Unsupported image type');
        });

        // (without one: an AVIF's color primaries and transfer, a JPEG XL's enumerated color space)
        if (applyColorProfile) {
            const { icc, cicp, colorSpace } = decoded;
            (icc ? profileTransform(icc) : cicp ? cicpTransform(...cicp) : colorSpace ? colorSpaceTransform(colorSpace.xy, colorSpace.curve) : null)?.(decoded.pixels);
        }
        // (a decoder that reads sizes from damaged data can end up with none, or with other pixels than they say)
        if (!(decoded.width >= 1 && decoded.height >= 1) || decoded.pixels.length !== decoded.width * decoded.height * 4)
            throw new Error('Image: damaged or truncated image data');
        // the decoded pixels become the bitmap, without a copy
        const image = new Image(decoded.width, decoded.height);
        image.bitmap = alignedPixels(decoded.pixels);
        // (a gain map that can't be read leaves the image without one, it doesn't fail the decoding)
        if (gainMap && ImageType.isJPEG(dataView)) {
            try {
                const found = gainMapCodec.find(data);
                const size = found && gainMapCodec.dimensions(found.map);
                if (found && size && size.width * size.height <= maxPixels) image.__gain_map__ = GainMap.__from_jpeg__(found.map, found.params, found.apple, maxPixels);
                // (scaled down like the image, as resize does)
                if (fullSize && image.__gain_map__) image.__gain_map__.__rescale__(fullSize.width, fullSize.height, image.width, image.height);
            } catch {
                image.__gain_map__ = null;
            }
        }
        if (decoded.gainMap) {
            const { width, height, pixels, params } = decoded.gainMap;
            const map = new Image(width, height);
            map.bitmap = alignedPixels(pixels);
            image.__gain_map__ = GainMap.__from_pixels__(map, params);
        }
        if (applyOrientation && decoded.orientation && decoded.orientation > 1) {
            image.__orient__(decoded.orientation);
            const map = image.__gain_map__;
            if (map) {
                try {
                    map.image = map.image.__orient__(decoded.orientation);
                } catch {
                    image.__gain_map__ = null;
                }
            }
        }
        return image;
    }

    /**
     * Applies an Exif orientation (1-8), turning the stored pixels into the displayed ones
     * @internal
     * @ignore
     */
    __orient__(orientation: number): this {
        if (orientation <= 1 || orientation > 8) return this;

        const w = this.width, h = this.height;
        const swap = orientation >= 5;
        const out = new Image(swap ? h : w, swap ? w : h);
        const src = this.__u32__, dst = out.__u32__;
        const ow = out.width, oh = out.height;

        // source pixel of every output pixel (X, Y)
        for (let Y = 0; Y < oh; Y++) {
            for (let X = 0; X < ow; X++) {
                let x: number, y: number;
                switch (orientation) {
                    case 2: x = w - 1 - X; y = Y; break; // mirrored horizontally
                    case 3: x = w - 1 - X; y = h - 1 - Y; break; // rotated 180
                    case 4: x = X; y = h - 1 - Y; break; // mirrored vertically
                    case 5: x = Y; y = X; break; // transposed
                    case 6: x = Y; y = h - 1 - X; break; // needs a 90 degree clockwise rotation
                    case 7: x = w - 1 - Y; y = h - 1 - X; break; // transversed
                    default: x = w - 1 - Y; y = X; break; // 8, needs a 90 degree counterclockwise rotation
                }
                dst[Y * ow + X] = src[y * w + x];
            }
        }

        return this.__apply__(out);
    }

    /**
     * Creates a new image from the given SVG
     * @remarks
     * Supports shapes, paths, transforms, use/symbol, CSS styles, gradients, patterns, strokes, markers, clip paths,
     * masks, opacity, blend modes, filters (all primitives and the filter functions) and images embedded as data URIs
     * (PNG, JPEG, GIF, WebP, SVG) or given with {@link SVGResourceOptions.images}, and text with the given or embedded fonts
     * (see {@link SVGResourceOptions.font}). Hrefs are resolved from the options and the data URIs only, never from files or URLs:
     * drawing an image that isn't given, or can't be decoded, throws. SVGs from untrusted sources are fine to render: the
     * size of the output, the layers and the images are limited by the options, and so is the work nested masks, clip
     * paths, patterns, markers and filter images can multiply
     * @example
     * ```ts
     * const logo = await Image.renderSVG(
     *     '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><image href="logo.png" width="64" height="64"/></svg>',
     *     { images: { 'logo.png': logoPNG } } // (the PNG's bytes, e.g. from a fetch or a file you read)
     * );
     * ```
     * @param svg The SVG content
     * @param options See {@link RenderSVGOptions}
     * @return The rendered SVG graphic
     * @throws {@link LimitError} if the output, the layers or the images exceed the limits of the options, or the SVG
     *     exceeds a fixed limit of the work it may take: more than 100000 elements drawn through `<use>` references and
     *     markers, more than 10000 markers, masks, clip paths, patterns, markers and filter images nested so deeply that
     *     they would multiply, entities that expand past the size limit, or filters past their budget
     * @throws `RangeError` if the requested size is below 1 pixel (or a scale isn't above 0)
     * @throws `Error` if the SVG can't be parsed (it has no `<svg>` element) or an image in it can't be drawn (it isn't
     *     given or can't be decoded)
     */
    static renderSVG(svg: string | BinaryData, options?: RenderSVGOptions): Promise<Image>;
    static async renderSVG(svg: string | BinaryData, options: RenderSVGOptions = {}): Promise<Image> {
        checkOptions(options, 'Image.renderSVG(svg, { width: 512 })');
        const { width: givenWidth, height: givenHeight, scale, maxPixels = MAX_PIXELS, font: fonts = [], images: givenImages = {} } = options;
        pixelLimit(maxPixels);
        const { maxLayerPixels = 4 * maxPixels, maxImagePixels = maxPixels } = options;
        pixelLimit(maxLayerPixels, 'maxLayerPixels');
        pixelLimit(maxImagePixels, 'maxImagePixels');
        const sizes = [givenWidth, givenHeight, scale].filter(value => value !== undefined).length;
        if (sizes > 1) throw new TypeError('renderSVG() takes one of width, height and scale');
        const mode = givenWidth !== undefined ? 'width' : givenHeight !== undefined ? 'height' : 'scale';
        const size = finite(mode === 'width' ? givenWidth as number : mode === 'height' ? givenHeight as number : scale === undefined ? 1 : scale, `SVG ${mode}`);
        if (mode === 'scale') positive(size, 'SVG scale');
        else atLeast(size, 1, `SVG ${mode}`);

        // the images given by href, checked before anything is decoded
        if (typeof givenImages !== 'object' || givenImages === null || Array.isArray(givenImages) || givenImages instanceof Map)
            // eslint-disable-next-line no-restricted-syntax -- the images of an SVG are only checked here
            throw new TypeError('SVG images must be an object of hrefs to image data');
        const given = new Map<string, BinaryData | Image>();
        for (const href of Object.keys(givenImages)) {
            const value = givenImages[href];
            if (!(value instanceof Image) && !isBinaryData(value))
                throw new TypeError(`SVG image ${JSON.stringify(href)} must be BinaryData or an Image`);
            given.set(href, value);
        }

        // the raster images it references are decoded first (decoding can be asynchronous), the SVG is rendered at once.
        // A given image wins over a data URI with the same href; each is decoded once, and only if the SVG references
        // it. One that can't be decoded (or doesn't fit maxImagePixels) throws once it's drawn
        const source = typeof svg === 'string' ? svg : view(svg);
        const images = new Map<string, svgRenderer.RasterImage | svgRenderer.ImageError>();
        const shown = (href: string): string => JSON.stringify(href.length > 100 ? `${href.slice(0, 100)}...` : href);
        let imagePixels = maxImagePixels;
        for (const { href, data } of svgRenderer.imageReferences(source)) {
            const value = given.get(href) ?? data;
            if (!value) continue;
            if (value instanceof Image) {
                images.set(href, { width: value.width, height: value.height, pixels: value.bitmap });
                continue;
            }
            const tooLarge = (cause?: unknown): LimitError => new LimitError(`SVG: the image ${shown(href)} exceeds what's left of the ${maxImagePixels} pixels the SVG's images may decode to (the render options' maxImagePixels)`, { cause });
            if (!(imagePixels >= 1)) {
                images.set(href, { error: tooLarge() });
                continue;
            }
            try {
                let decoded: svgRenderer.RasterImage;
                if (ImageType.getType(value) === 'gif') {
                    // (a GIF's first frame)
                    const gifData = await decoding(() => gif.decode(view(value), true, imagePixels));
                    decoded = { width: gifData.width, height: gifData.height, pixels: gif.composite(gifData)[0].pixels };
                } else {
                    const image = await Image.decode(value, { maxPixels: imagePixels });
                    decoded = { width: image.width, height: image.height, pixels: image.bitmap };
                }
                imagePixels -= decoded.width * decoded.height;
                images.set(href, decoded);
            } catch (err) {
                images.set(href, { error: err instanceof LimitError ? tooLarge(err) : new Error(`SVG: the image ${shown(href)} can't be decoded`, { cause: err }) });
            }
        }

        const {width, height, pixels} = svgRenderer.render(source, mode, size, images, Array.from(Array.isArray(fonts) ? fonts : [fonts], font => view(font)), maxPixels, maxLayerPixels);
        const image = new Image(width, height);
        image.bitmap.set(pixels);

        return image;
    }

    /**
     * Creates a new image containing the rendered text
     * @example
     * ```ts
     * const label = await Image.renderText('Hello, world', { font: fontBytes, size: 48, color: 0xffffffff });
     * ```
     * @param text Text to render
     * @param options The font and size, color, layout and style, see {@link RenderTextOptions}. Without a `width` or
     *     `height`, the image grows by the outline width on every side; with one, it has exactly that size
     * @return The rendered text
     * @throws `TypeError` if the text isn't a string, or the options aren't an object with a `font`
     * @throws `Error` if the font can't be read
     * @throws {@link LimitError} if the image would have more than `options.maxPixels` pixels (checked before anything is
     *     allocated)
     */
    static async renderText(text: string, options: RenderTextOptions): Promise<Image> {
        if (typeof text !== 'string') throw new TypeError(`Image.renderText() takes the text as a string, like Image.renderText('Hello', { font, size: 32 }), not ${shown(text)}`);
        if (!isOptions(options)) throw new TypeError(`Image.renderText() takes an options object, like Image.renderText('Hello', { font, size: 32 }), not ${options === undefined ? 'undefined' : shown(options)}`);
        if (options.font === undefined) throw new TypeError('Image.renderText(text, options) needs the font in the options');
        const { font, color = 0xffffffff, strokeWidth = 0, strokeColor = 0x000000ff, hinting = true, features = {}, variations = {}, maxPixels = MAX_PIXELS } = options;
        pixelLimit(maxPixels);
        boolean(hinting, 'hinting');
        const { width: boxWidth, height: boxHeight, wrapStyle, horizontalAlign, verticalAlign } = options;
        const layout = textLayout({ width: boxWidth, height: boxHeight, wrapStyle, horizontalAlign, verticalAlign });
        const axes = textRenderer.axisValues(variations);
        const size = positive(options.size, 'font size');
        nonNegative(strokeWidth, 'stroke width');
        const fonts = Array.isArray(font) ? font : [font];
        // eslint-disable-next-line no-restricted-syntax -- the one list of fonts
        if (!fonts.length) throw new TypeError('font must be a font or an array of one or more fonts, not an empty array');

        const [r, g, b, a] = Colors.toRGBA(color);
        // (checked with the stroke width at 0 too: a wrong color doesn't pass until a stroke is set)
        const [sr, sg, sb, sa] = Colors.toRGBA(strokeColor);
        // the outline needs room around the glyphs (checked against maxPixels with them): a given size is the image's,
        // the text goes inside the outline
        const pad = Math.ceil(strokeWidth);
        if (layout.width !== undefined && layout.width <= 2 * pad) throw new RangeError(`The width (${layout.width}) leaves no room for the text inside the ${strokeWidth} pixel outline`);
        if (layout.height !== undefined && layout.height <= 2 * pad) throw new RangeError(`The height (${layout.height}) leaves no room for the text inside the ${strokeWidth} pixel outline`);
        if (layout.width !== undefined) layout.width -= 2 * pad;
        if (layout.height !== undefined) layout.height -= 2 * pad;
        // color glyph layers in the text color take it without its alpha, which applies to the whole color glyph
        const rendered = await textRenderer.render(Array.from(fonts, view), size, text, layout, hinting, (r << 24 | g << 16 | b << 8 | 255) >>> 0, featureList(features), axes, maxPixels, pad);

        const width = rendered.width + 2 * pad, height = rendered.height + 2 * pad;
        const coverage = new Uint8Array(width * height);
        for (let y = 0; y < rendered.height; y++)
            coverage.set(rendered.coverage.subarray(y * rendered.width, (y + 1) * rendered.width), (y + pad) * width + pad);
        let colored: Uint8ClampedArray | null = null;
        if (rendered.color) {
            colored = new Uint8ClampedArray(width * height * 4);
            for (let y = 0; y < rendered.height; y++)
                colored.set(rendered.color.subarray(y * rendered.width * 4, (y + 1) * rendered.width * 4), ((y + pad) * width + pad) * 4);
        }

        const image = new Image(width, height);
        const bitmap = image.bitmap;

        if (!strokeWidth && !colored) {
            // the pixel for each coverage value, written as one word
            const pixels = new Uint32Array(bitmap.buffer, bitmap.byteOffset, bitmap.length >>> 2), lut = new Uint32Array(256);
            const bytes = new Uint8ClampedArray(lut.buffer);
            for (let v = 1; v < 256; v++) bytes.set([r, g, b, v * a / 255], v * 4);
            for (let i = 0; i < coverage.length; i++) if (coverage[i]) pixels[i] = lut[coverage[i]];
            return image;
        }

        // the outline goes around the color glyphs as well
        let shape = coverage;
        if (colored) {
            shape = coverage.slice();
            for (let i = 0; i < shape.length; i++) shape[i] = Math.max(shape[i], colored[i * 4 + 3]);
        }
        const stroke = strokeWidth ? outline(shape, width, height, strokeWidth) : null;

        // color glyphs over the text (premultiplied, with the text's alpha), both within their outline
        for (let i = 0; i < coverage.length; i++) {
            let af = coverage[i] / 255 * a / 255, pr = r * af, pg = g * af, pb = b * af;
            if (colored && colored[i * 4 + 3]) {
                const ca = colored[i * 4 + 3] / 255 * a / 255, keep = 1 - ca, f = a / 255;
                pr = colored[i * 4] * f + pr * keep;
                pg = colored[i * 4 + 1] * f + pg * keep;
                pb = colored[i * 4 + 2] * f + pb * keep;
                af = ca + af * keep;
            }
            if (stroke) {
                // the outline shows around the glyphs only, not through translucent ones (for opaque text it's the
                // same as drawing the glyphs over it)
                const as = stroke[i] * sa / 255 * (1 - shape[i] / 255);
                pr += sr * as;
                pg += sg * as;
                pb += sb * as;
                af += as;
            }
            if (af <= 0) continue;

            bitmap[i * 4] = pr / af;
            bitmap[i * 4 + 1] = pg / af;
            bitmap[i * 4 + 2] = pb / af;
            bitmap[i * 4 + 3] = af * 255;
        }

        return image;
    }

}

// samples per pixel axis for antialiased edges
const SUBSAMPLES = 4;

// share of the pixel's area for which inside(x, y) holds, estimated on a regular grid
function pixelCoverage(px: number, py: number, inside: (x: number, y: number) => boolean): number {
    let count = 0;
    for (let j = 0; j < SUBSAMPLES; j++)
        for (let i = 0; i < SUBSAMPLES; i++)
            if (inside(px + (i + 0.5) / SUBSAMPLES, py + (j + 0.5) / SUBSAMPLES)) count++;
    return count / (SUBSAMPLES * SUBSAMPLES);
}

// share of the pixel covered by a circle, only edge pixels are sampled
function circleCoverage(px: number, py: number, cx: number, cy: number, radius: number): number {
    const d = Math.hypot(px + 0.5 - cx, py + 0.5 - cy);
    if (d <= radius - Math.SQRT1_2) return 1;
    if (d >= radius + Math.SQRT1_2) return 0;
    return pixelCoverage(px, py, (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius);
}

// rounds and clamps a channel value to 0..255 (NaN becomes 0)
interface HSLA {
    h: number;
    s: number;
    l: number;
    a: number;
}

/**
 * Decoded pixels as an image's bitmap: as they are, or copied if they don't start at an offset the 32-bit pixel views
 * need (the bitmap setter refuses those, so a decoder returning a view into a larger buffer doesn't fail)
 * @internal
 */
export function alignedPixels<T extends Uint8Array | Uint8ClampedArray>(pixels: T): T {
    return pixels.byteOffset % 4 ? pixels.slice() as T : pixels;
}

/**
 * The width, height and mode of resize()'s signatures: a side left out of the options is `undefined`
 * @internal
 */
export function resizeArguments(widthOrOptions: number | ResizeToOptions, height?: number, options?: ResizeOptions): [width: number | undefined, height: number | undefined, options: ResizeRuntimeOptions | undefined, fit: ResizeFit] {
    if (!isOptions(widthOrOptions)) {
        if (typeof widthOrOptions !== 'number') throw new TypeError(`resize() takes a width and a height, like resize(300, 200), or an options object, like resize({ width: 300 }), not ${shown(widthOrOptions)}`);
        checkOptions(options, 'resize(width, height, { mode: \'area\' })');
        return [finite(widthOrOptions, 'width'), finite(height as number, 'height'), options, 'fill'];
    }
    const { width, height: optionsHeight, fit = 'fill', ...rest } = widthOrOptions;
    if (width === undefined && optionsHeight === undefined) throw new TypeError('resize() needs a width, a height or both');
    oneOf(fit, RESIZE_FITS, 'fit');
    return [width === undefined ? undefined : finite(width, 'width'), optionsHeight === undefined ? undefined : finite(optionsHeight, 'height'), rest, fit];
}

/**
 * The size of an image of `width` x `height` resized to fit inside a box of `boxWidth` x `boxHeight`, keeping its aspect
 * ratio: the limiting side matches the box exactly (rounded instead of floored), the other one is at least 1 pixel
 */
export function insideSize(width: number, height: number, boxWidth: number, boxHeight: number): [width: number, height: number] {
    boxWidth = Math.floor(boxWidth);
    boxHeight = Math.floor(boxHeight);
    const scale = Math.min(boxWidth / width, boxHeight / height);
    return [Math.max(1, Math.min(boxWidth, Math.round(width * scale))), Math.max(1, Math.min(boxHeight, Math.round(height * scale)))];
}

const RESIZE_MODES: readonly ResizeMode[] = ['nearest-neighbor', 'bilinear', 'bicubic', 'area'];

// the resize options with their defaults, the mode checked before anything changes
function resizeOptions(options?: ResizeOptions): { mode: ResizeMode } {
    return { mode: options?.mode === undefined ? 'bilinear' : oneOf(options.mode, RESIZE_MODES, 'resize mode') };
}

// separable blend functions of normalized channel values (W3C Compositing and Blending Level 1)
const hardLight = (b: number, s: number): number => s <= 0.5 ? b * 2 * s : 1 - (1 - b) * (1 - (2 * s - 1));

const BLEND_MODES: Record<BlendMode, (backdrop: number, source: number) => number> = {
    'normal': (_b, s) => s,
    'multiply': (b, s) => b * s,
    'screen': (b, s) => b + s - b * s,
    'overlay': (b, s) => hardLight(s, b),
    'darken': (b, s) => Math.min(b, s),
    'lighten': (b, s) => Math.max(b, s),
    'color-dodge': (b, s) => b === 0 ? 0 : s === 1 ? 1 : Math.min(1, b / (1 - s)),
    'color-burn': (b, s) => b === 1 ? 1 : s === 0 ? 0 : 1 - Math.min(1, (1 - b) / s),
    'hard-light': hardLight,
    'soft-light': (b, s) => {
        if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b);
        const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
        return b + (2 * s - 1) * (d - b);
    },
    'difference': (b, s) => Math.abs(b - s),
    'exclusion': (b, s) => b + s - 2 * b * s,
    'add': (b, s) => Math.min(1, b + s)
};

// the color at every position of a gradient, from its stops
function gradientFunction(stops: Record<number, Color> | Color[]): (position: number) => Color {
    return Colors.gradient(stops);
}

/**
 * Grows a coverage mask by a radius, using the distance of every pixel to the glyphs (an exact euclidean distance
 * transform, so the cost doesn't depend on the radius). Near the outline's edge, the distance goes to the glyph edge
 * within the pixels around the nearest covered one (estimated from their coverage and its gradient, like Gustavson's
 * antialiased distance transform), so the outline follows the antialiased edge instead of the pixels
 * @return the outline's coverage (0..1) per pixel, including the area under the glyphs
 */
// covered pixels around the nearest one (on either side) whose edge points the outline's edge is measured to
const OUTLINE_WINDOW = 1;

function outline(coverage: Uint8Array, width: number, height: number, radius: number): Float32Array {
    const count = width * height;
    // squared distance to the nearest pixel that is at least half covered, and that pixel's coordinates
    const distance = new Float64Array(count);
    for (let i = 0; i < count; i++) distance[i] = coverage[i] >= 128 ? 0 : Infinity;
    const nearestY = new Int32Array(count), nearestX = new Int32Array(count);

    const size = Math.max(width, height);
    const line = new Float64Array(size), result = new Float64Array(size), nearest = new Int32Array(size);
    const parabolas = new Int32Array(size), bounds = new Float64Array(size + 1);

    for (let x = 0; x < width; x++) {
        for (let y = 0; y < height; y++) line[y] = distance[y * width + x];
        distanceTransform(line, height, result, parabolas, bounds, nearest);
        for (let y = 0; y < height; y++) {
            distance[y * width + x] = result[y];
            nearestY[y * width + x] = nearest[y];
        }
    }

    // distances beyond the outline don't matter: leaving them out of the rows saves most of their work
    const far = (radius + 2) ** 2;
    for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) line[x] = distance[row + x] < far ? distance[row + x] : Infinity;
        distanceTransform(line, width, result, parabolas, bounds, nearest);
        for (let x = 0; x < width; x++) {
            distance[row + x] = result[x];
            nearestX[row + x] = nearest[x];
        }
    }

    // where the glyph edge crosses an edge pixel (partly covered, or covered next to an uncovered one): from its
    // center along the outward normal (the coverage gradient) to where a straight edge would cover it as much. The
    // coverage has an empty border (the outline's room), so covered pixels have all their neighbors
    const pointX = new Float32Array(count), pointY = new Float32Array(count), isEdge = new Uint8Array(count);
    for (let y = 1; y < height - 1; y++)
        for (let x = 1, e = y * width + 1; x < width - 1; x++, e++) {
            const c = coverage[e];
            if (!c || c === 255 && coverage[e - 1] >= 128 && coverage[e + 1] >= 128 && coverage[e - width] >= 128 && coverage[e + width] >= 128) continue;
            // Sobel gradient, pointing inwards
            const above = e - width, below = e + width;
            const gx = coverage[above + 1] + 2 * coverage[e + 1] + coverage[below + 1] - coverage[above - 1] - 2 * coverage[e - 1] - coverage[below - 1];
            const gy = coverage[below - 1] + 2 * coverage[below] + coverage[below + 1] - coverage[above - 1] - 2 * coverage[above] - coverage[above + 1];
            const length = Math.sqrt(gx * gx + gy * gy);
            if (!length) continue;
            // the center lies 1/2 - c outside the edge
            const outside = 0.5 - c / 255;
            pointX[e] = x + outside * gx / length;
            pointY[e] = y + outside * gy / length;
            isEdge[e] = 1;
        }

    // the distance to the nearest covered pixel's center is within a pixel of the distance to the edge: outside of that
    // band around the outline's edge, a pixel is fully covered or not at all
    // (pixels next to the glyph edge are covered by the glyph's own antialiasing)
    const out = new Float32Array(count);
    const inner = radius - 1.5, near = inner > 0 ? inner * inner : -1;
    for (let y = 0, i = 0; y < height; y++)
        for (let x = 0; x < width; x++, i++) {
            const d2 = distance[i];
            if (d2 <= near) out[i] = 1;
            if (d2 <= near || d2 >= far) {
                if (d2 >= far) out[i] = coverage[i] / 255;
                continue;
            }

            // the closest edge point around the nearest covered pixel
            const qx = nearestX[i], qy = nearestY[y * width + qx];
            let closest = Infinity;
            for (let wy = Math.max(0, qy - OUTLINE_WINDOW); wy <= Math.min(height - 1, qy + OUTLINE_WINDOW); wy++)
                for (let wx = Math.max(0, qx - OUTLINE_WINDOW), e = wy * width + wx; wx <= Math.min(width - 1, qx + OUTLINE_WINDOW); wx++, e++) {
                    if (!isEdge[e]) continue;
                    const ex = x - pointX[e], ey = y - pointY[e];
                    closest = Math.min(closest, ex * ex + ey * ey);
                }
            closest = closest === Infinity ? Math.sqrt(d2) - 0.5 : Math.sqrt(closest);
            out[i] = Math.max(coverage[i] / 255, Math.min(1, Math.max(0, radius + 0.5 - closest)));
        }

    return out;
}

// 1D squared euclidean distance transform (Felzenszwalb & Huttenlocher): lower envelope of parabolas, also the index
// of the nearest sample
function distanceTransform(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array, nearest: Int32Array): void {
    let k = -1;
    for (let q = 0; q < n; q++) {
        if (f[q] === Infinity) continue;
        let s = 0;
        while (k >= 0) {
            s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
            if (s > z[k]) break;
            k--;
        }
        k++;
        v[k] = q;
        z[k] = k === 0 ? -Infinity : s;
        z[k + 1] = Infinity;
    }

    if (k < 0) {
        d.fill(Infinity, 0, n);
        return;
    }

    for (let q = 0, j = 0; q < n; q++) {
        while (z[j + 1] < q) j++;
        d[q] = (q - v[j]) ** 2 + f[v[j]];
        nearest[q] = v[j];
    }
}

describe(Image, image => ({ width: image.width, height: image.height }));

// the largest JPEG scale-down (2, 4 or 8) whose size is still at least the hint's, in the orientation the image shows in
function jpegScale(data: Uint8Array, applyOrientation: boolean, hint: SizeHint): number {
    const { width: stored, height: storedHeight, orientation } = jpeg.header(data);
    const swap = applyOrientation && orientation >= 5;
    const width = swap ? storedHeight : stored, height = swap ? stored : storedHeight;
    for (const scale of [8, 4, 2]) if (Math.ceil(width / scale) >= (hint.width ?? 1) && Math.ceil(height / scale) >= (hint.height ?? 1)) return scale;
    return 1;
}
