import { availableThreads } from './util/threads.ts';
import * as gifCodec from './codecs/gif.ts';
import { paletteOptions } from './codecs/quantize.ts';
import * as png from './codecs/png.ts';
import * as webp from './codecs/webp.ts';
import { Image } from './image.ts';
import { Frame, FrameOptions } from './frame.ts';
import { Optimizer, Compositor, InputFrame, OptimizeOptions, OptimizedFrame, coverCanvas, fillUnchanged } from './util/optimize.ts';
import { compressAsync, decompressAsync } from './codecs/zlib.ts';
import { resolveMetadata, pngText, exifData, gifComments } from './metadata.ts';
import { instance, checkOptions, finite, nonNegative, canvasSize, compressionLevel, checkThreads, loopCount, toPlays, fitLoops, fitDuration, maxDuration, boolean } from './util/options.ts';
import type { AnimationOptions, WebPAnimationEncodeOptions, GIFAnimationEncodeOptions, APNGEncodeOptions } from './animation.ts';
import { checkFormatSize } from './util/limits.ts';

// a format's part: takes the frames in order once they can't change anymore, then makes the file
interface Format {
    readonly name: 'GIF' | 'APNG' | 'WebP';
    readonly optimize: OptimizeOptions;
    frame(f: OptimizedFrame | InputFrame, optimized: boolean): Promise<void>;
    file(optimizer: Optimizer | null): Promise<Uint8Array<ArrayBuffer>> | Uint8Array<ArrayBuffer>;
}

/**
 * A frame cut to the canvas: as it is when it lies inside, else the part inside (a copy), or a transparent pixel when
 * it lies entirely outside (it shows nothing, its duration counts), like {@link Animation}'s encoders do
 */
function clipToCanvas(frame: InputFrame & { disposal: number }, width: number, height: number): InputFrame & { disposal: number } {
    const { x, y, width: w, height: h } = frame;
    if (x >= 0 && y >= 0 && x + w <= width && y + h <= height) return frame;
    const left = Math.max(0, x), top = Math.max(0, y), right = Math.min(width, x + w), bottom = Math.min(height, y + h);
    if (right <= left || bottom <= top) return { ...frame, x: 0, y: 0, width: 1, height: 1, disposal: 1, dispose: 0, pixels: new Uint8Array(4) };
    const pixels = new Uint8Array((right - left) * (bottom - top) * 4);
    for (let row = top; row < bottom; row++)
        pixels.set(frame.pixels.subarray(((row - y) * w + left - x) * 4, ((row - y) * w + right - x) * 4), (row - top) * (right - left) * 4);
    return { ...frame, x: left, y: top, width: right - left, height: bottom - top, pixels };
}

/**
 * Encodes an animation a frame at a time, without keeping all frames in memory: see {@link Animation.webpEncoder},
 * {@link Animation.gifEncoder} and {@link Animation.apngEncoder}
 * @remarks
 * The file is the one an {@link Animation} of the frames encodes to, but for unoptimized WebPs with frames WebP can't
 * store as they are (disposed to the previous frame, or disposed with odd offsets): from the first of them on, the
 * frames are the canvas they show (the same animation, blending rounds differently by 1 at most). APNGs keep their
 * frames compressed until the end: their pixel format depends on all of them
 */
export class AnimationEncoder {
    private optimizer: Optimizer | null;
    private queue: Promise<void> = Promise.resolve();
    private count = 0;
    private finished = false;

    /** The canvas width */
    readonly width: number;
    /** The canvas height */
    readonly height: number;

    // (private: created by the factories of Animation, through the static methods below; a constructor marked for
    // stripping would be left out of the declarations, which then show a public `new AnimationEncoder()` that fails)
    private constructor(width: number, height: number, private readonly format: Format, optimize: boolean) {
        if (!format) throw new TypeError('AnimationEncoder is created by Animation.gifEncoder(), apngEncoder() or webpEncoder()');
        this.width = width;
        this.height = height;
        this.optimizer = optimize ? new Optimizer(width, height, format.optimize) : null;
    }

    /** How many frames were added */
    get frameCount(): number {
        return this.count;
    }

    /**
     * Adds the next frame: a {@link Frame} (with its duration, offsets and disposal) or an image (a frame of 100 ms by
     * default). The options override the frame's. The pixels are copied right away, the image can change afterwards
     * @param frame The frame or image
     * @param options See {@link FrameOptions}
     * @throws `TypeError` if the frame isn't a {@link Frame} or an {@link Image}
     * @throws `RangeError` if the duration is negative or more than the format stores
     * @throws `Error` if the encoder is finished
     */
    async add(frame: Frame | Image, options: FrameOptions = {}): Promise<void> {
        checkOptions(options, 'encoder.add(frame, { duration: 40 })');
        if (this.finished) throw new Error('The animation encoder is finished');
        instance(frame, [Frame, Image], 'the frame of encoder.add()');
        const own = frame instanceof Frame ? frame : null;
        const image = own ? own.image : frame as Image;
        const duration = nonNegative(options.duration === undefined ? own?.duration ?? 100 : options.duration, 'frame duration');
        fitDuration(duration, this.format.name);
        // (offsets are truncated to integers, like a frame's)
        const x = Math.trunc(finite(options.xOffset === undefined ? own?.xOffset ?? 0 : options.xOffset, 'x offset')) || 0;
        const y = Math.trunc(finite(options.yOffset === undefined ? own?.yOffset ?? 0 : options.yOffset, 'y offset')) || 0;
        const disposal = options.disposalMode !== undefined ? Frame.__convert_disposal_mode__(options.disposalMode) : own ? own.__disposal_id__ : 1;
        const input: InputFrame & { disposal: number } = {
            x, y, width: image.width, height: image.height, duration, disposal,
            // (0 none, 1 background, 2 previous, like APNG)
            dispose: [0, 0, 2, 1][disposal],
            pixels: new Uint8Array(image.bitmap.buffer, image.bitmap.byteOffset, image.bitmap.byteLength).slice()
        };
        this.count++;
        // (without the optimizer, which cuts frames to the canvas, a frame is cut here, like Animation does)
        const given = this.optimizer ? input : clipToCanvas(input, this.width, this.height);
        return this.queue = this.queue.then(async () => {
            if (!this.optimizer) return this.format.frame(given, false);
            this.optimizer.push(input);
            for (const f of this.optimizer.take()) await this.format.frame(f, true);
        });
    }

    /**
     * Encodes the rest and returns the file. The encoder can't be used afterwards
     * @throws `RangeError` if no frame was added
     * @throws `Error` if the encoder is finished already
     */
    async finish(): Promise<Uint8Array<ArrayBuffer>> {
        if (this.finished) throw new Error('The animation encoder is finished');
        this.finished = true;
        await this.queue;
        if (!this.count) {
            // (nothing was encoded: the encoder isn't used up, frames can still be added)
            this.finished = false;
            throw new RangeError('An animation needs at least one frame, not 0');
        }
        if (this.optimizer) for (const f of this.optimizer.end()) await this.format.frame(f, true);
        const optimizer = this.optimizer;
        this.optimizer = null;
        return this.format.file(optimizer);
    }

    /** @internal */
    static __webp__(width: number, height: number, { loopCount: count = Infinity, metadata = {}, optimize = true, quality, effort = 2, sharpYuv = false, alphaQuality = 100, threads = Math.max(1, Math.min(availableThreads(false), 8)) }: WebPAnimationEncodeOptions & AnimationOptions): AnimationEncoder {
        boolean(optimize, 'optimize');
        checkThreads(threads);
        const loops = fitLoops(loopCount(count), 'WebP');
        [width, height] = canvas(width, height, 'WebP');
        checkFormatSize('WebP', width, height, 1 << 24);
        const lossy = webp.lossyOptions(quality, effort, sharpYuv, alphaQuality);
        const resolved = resolveMetadata(metadata), encoder = new webp.FrameEncoder(lossy, effort, threads);
        let alpha = false, first = true;
        // without optimizing: frames WebP can't store (disposed to the previous frame, or disposed with odd offsets) are
        // stored as the canvas they show, replacing it, and so are all after them
        const compositor = optimize ? null : new Compositor(width, height);
        let full = false;
        const add = async (f: webp.WebPEncodeFrame): Promise<void> => {
            alpha ||= webp.needsAlpha(f, first, width, height);
            first = false;
            await encoder.add(f);
        };
        return new AnimationEncoder(width, height, {
            name: 'WebP',
            optimize: { replace: true, even: true, alpha: 'frame', tolerance: lossy ? webp.lossyTolerance(lossy.quality) : undefined, maxDuration: maxDuration('WebP') },
            async frame(f, optimized) {
                if (optimized) return add(f as OptimizedFrame);
                const input = f as InputFrame & { disposal: number };
                const shown = (compositor as Compositor).push(input);
                full ||= input.dispose === 2 || (input.dispose === 1 && !!(input.x & 1 || input.y & 1));
                if (full) return add({ x: 0, y: 0, width, height, duration: input.duration, dispose: true, blend: false, pixels: shown });
                await add(webpFrame(input));
            },
            file: async () => webp.animationFile(await encoder.finish(), width, height, toPlays(loops), alpha, exifData(resolved))
        }, optimize);
    }

    /** @internal */
    static __gif__(width: number, height: number, { loopCount: count = Infinity, metadata = {}, optimize = true, colors = 256, dither = 'floyd-steinberg', ditherStrength = 0.85 }: GIFAnimationEncodeOptions & AnimationOptions): AnimationEncoder {
        const checked = paletteOptions(colors, dither, ditherStrength);
        const palette = { colors: checked.colors as number, dither: checked.dither, strength: checked.strength };
        boolean(optimize, 'optimize');
        const loops = fitLoops(loopCount(count), 'GIF');
        [width, height] = canvas(width, height, 'GIF');
        const comments = gifComments(resolveMetadata(metadata));
        // (the first frame is encoded last: it needs a transparent index if any frame restores the background)
        let first: gifCodec.GIFFrame | null = null, restores = false;
        const rest: Uint8Array[] = [];
        return new AnimationEncoder(width, height, {
            name: 'GIF',
            optimize: { replace: false, even: false, alpha: 'frame', palette: 256, cover: true, maxDuration: maxDuration('GIF') },
            async frame(f, optimized) {
                if (!first && optimized) coverCanvas(f as OptimizedFrame, width, height);
                const gif: gifCodec.GIFFrame = { x: f.x, y: f.y, width: f.width, height: f.height, pixels: f.pixels,
                    dispose: optimized ? ((f as OptimizedFrame).dispose ? 3 : 1) : (f as InputFrame & { disposal: number }).disposal,
                    // gifs store centiseconds; rounding keeps e.g. 16 ms (60 fps) from becoming 10 ms
                    delay: Math.round(f.duration / 10) };
                restores ||= gif.dispose === 3;
                if (!first) first = gif;
                else rest.push(gifCodec.encodeFrame(gif, palette, gif.dispose === 3));
            },
            file() {
                const f = first as gifCodec.GIFFrame;
                return concat([gifCodec.header(width, height, loops, comments), gifCodec.encodeFrame(f, palette, f.dispose === 3 || restores), ...rest, new Uint8Array([0x3b])]);
            }
        }, optimize);
    }

    /** @internal */
    static __apng__(width: number, height: number, { loopCount: count = Infinity, metadata = {}, optimize = true, compression: compressionOption = 4, threads = Math.max(1, Math.min(availableThreads(), 8)), colors, dither = 'floyd-steinberg', ditherStrength = 0.85 }: APNGEncodeOptions & AnimationOptions): AnimationEncoder {
        const compression = compressionLevel(compressionOption);
        checkThreads(threads);
        const palette = paletteOptions(colors, dither, ditherStrength);
        const lossy = palette.colors === undefined ? undefined : { colors: palette.colors, dither: palette.dither, strength: palette.strength };
        boolean(optimize, 'optimize');
        const loops = fitLoops(loopCount(count), 'APNG');
        [width, height] = canvas(width, height, 'APNG');
        const text = pngText(resolveMetadata(metadata));
        // the frames are kept compressed (quickly): the pixel format, and whether opaque animations are stored without
        // transparency, depend on all of them; then they are converted and compressed one at a time, like encodeAPNG
        const stored: Array<{ frame: Omit<png.APNGEncodeFrame, 'pixels'>, packed: Uint8Array }> = [];
        const cost = new png.AlphaCost();
        let blended = false;
        return new AnimationEncoder(width, height, {
            name: 'APNG',
            optimize: { replace: true, even: false, alpha: () => lossy ? 1 : cost.cost(), maxDuration: maxDuration('APNG') },
            async frame(f, optimized) {
                let frame: png.APNGEncodeFrame;
                if (optimized) {
                    const o = f as OptimizedFrame;
                    cost.add(o.pixels);
                    blended ||= o.blend;
                    frame = { x: o.x, y: o.y, width: o.width, height: o.height, duration: o.duration, dispose: o.dispose ? 1 : 0, blend: o.blend, pixels: o.pixels };
                } else {
                    frame = { x: f.x, y: f.y, width: f.width, height: f.height, duration: f.duration, dispose: (f as InputFrame).dispose, pixels: f.pixels };
                    png.checkFrame(stored.length ? frame : png.coverCanvas(frame, width, height), width, height);
                }
                const { pixels, ...rest } = frame;
                stored.push({ frame: rest, packed: await compressAsync(pixels, 1) });
            },
            async file(optimizer) {
                const fill = !!optimizer && optimizer.opaque && blended && optimizer.denseTotal < optimizer.chosenTotal * (lossy ? 1 : cost.cost());
                // the frames as encodeAPNG stores them, one at a time
                const frames = async function* (): AsyncGenerator<png.APNGEncodeFrame> {
                    const shown32 = new Int32Array(width * height);
                    for (const [i, { frame, packed }] of stored.entries()) {
                        let f: png.APNGEncodeFrame = { ...frame, pixels: await decompressAsync(packed, frame.width * frame.height * 4) };
                        if (fill) fillUnchanged(f, shown32, width);
                        if (i === 0) f = png.coverCanvas(f, width, height);
                        yield f;
                    }
                };
                // (the format and, with `colors`, one palette for all frames: read first, then each frame is mapped to it once)
                const each = async function* (): AsyncGenerator<Uint8Array> {
                    for await (const f of frames()) yield f.pixels;
                };
                const { format, plan } = await png.chooseFormat(each, lossy);
                const encoded: png.EncodedAPNGFrame[] = [];
                for await (const { pixels, ...f } of frames()) encoded.push({ ...f, data: await png.frameData(plan ? png.quantizePixels(pixels, f.width, f.height, plan) : pixels, f.width, f.height, format, compression, threads) });
                return png.animationFile(encoded, width, height, toPlays(loops), format, text);
            }
        }, optimize);
    }
}

function canvas(widthArgument: number, heightArgument: number, format: 'GIF' | 'APNG' | 'WebP'): [width: number, height: number] {
    const [width, height] = canvasSize(widthArgument, heightArgument);
    // (the GIF header stores the size in 16 bits, WebP in 24; larger ones would wrap)
    if (format === 'GIF') checkFormatSize('GIF', width, height, 0xffff);
    return [width, height];
}

// a frame in the WebP codec's terms (odd offsets: one transparent pixel more on the left/top, blending makes it
// invisible)
/** @internal a frame in the WebP codec's terms: odd offsets get one transparent pixel more on the left/top */
export function webpFrame(f: InputFrame): webp.WebPEncodeFrame {
    let { x, y, width: w, height: h, pixels } = f;
    if (x & 1 || y & 1) {
        const dx = x & 1, dy = y & 1;
        const padded = new Uint8Array((w + dx) * (h + dy) * 4);
        for (let row = 0; row < h; row++) padded.set(pixels.subarray(row * w * 4, (row + 1) * w * 4), ((row + dy) * (w + dx) + dx) * 4);
        pixels = padded;
        x -= dx; y -= dy; w += dx; h += dy;
    }
    return { x, y, width: w, height: h, duration: f.duration, dispose: f.dispose === 1, pixels };
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

