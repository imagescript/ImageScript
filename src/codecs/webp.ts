/*!
 * WebP container. Animation frames are blended with libwebp's integer arithmetic (Copyright (c) 2010 Google Inc., BSD
 * license, see THIRD_PARTY_NOTICES.md)
 */
// RIFF container (RFC 9649, https://www.rfc-editor.org/rfc/rfc9649): simple lossy/lossless files, extended files with
// alpha and animation
import * as vp8l from './vp8l.ts';
import * as vp8 from './vp8.ts';
import { encodeVP8, encodeAlpha } from './vp8-enc.ts';
import { rgbaToYUV } from './vp8-enc-dsp.ts';
import { metadataOrientation } from './exif.ts';
import { MAX_PIXELS, checkPixels, checkFormatSize } from '../util/limits.ts';
import { effort as checkEffort, quality as checkQuality, boolean as checkBoolean } from '../util/options.ts';
import { startThreads, type Thread } from '../util/threads.ts';

const fourCC = (s: string): number => s.charCodeAt(0) | s.charCodeAt(1) << 8 | s.charCodeAt(2) << 16 | s.charCodeAt(3) << 24;
const RIFF = fourCC('RIFF'), WEBP = fourCC('WEBP');
const VP8 = fourCC('VP8 '), VP8L = fourCC('VP8L'), VP8X = fourCC('VP8X');
const ALPH = fourCC('ALPH'), ANIM = fourCC('ANIM'), ANMF = fourCC('ANMF'), EXIF = fourCC('EXIF'), ICCP = fourCC('ICCP'), XMP = fourCC('XMP ');

export interface WebPFrame {
    x: number;
    y: number;
    width: number;
    height: number;
    /** milliseconds */
    duration: number;
    /** whether the frame is alpha blended onto the canvas (false: it replaces the covered area) */
    blend: boolean;
    /** whether the frame's area is cleared to transparent after it was shown */
    dispose: boolean;
    /** RGBA */
    pixels: Uint8Array;
}

export interface WebPAnimation {
    width: number;
    height: number;
    /** 0 = forever */
    loopCount: number;
    /** ARGB background color hint (decoders, like browsers, are free to ignore it) */
    background: number;
    /** decoded one at a time as they are iterated (once), so compositing doesn't hold all of them */
    frames: Iterable<WebPFrame>;
    /** the embedded ICC profile */
    icc?: Uint8Array;
    /** Exif orientation (1-8) */
    orientation: number;
}

interface Chunk {
    type: number;
    data: Uint8Array;
    /** the chunk is cut off: the data ends before its size says */
    cut?: boolean;
}

function chunks(data: Uint8Array, start: number, end: number): Chunk[] {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const out: Chunk[] = [];
    let offset = start;
    while (offset + 8 <= end) {
        const type = view.getUint32(offset, true);
        const size = view.getUint32(offset + 4, true);
        const dataStart = offset + 8;
        // tolerate a truncated last chunk, the bitstream decoders report missing data
        out.push({ type, data: data.subarray(dataStart, Math.min(end, dataStart + size)), cut: dataStart + size > end });
        offset = dataStart + size + (size & 1);
    }
    return out;
}

function container(data: Uint8Array): Chunk[] {
    if (data.length < 12) throw new Error('WebP: invalid header');
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (view.getUint32(0, true) !== RIFF || view.getUint32(8, true) !== WEBP) throw new Error('WebP: invalid header');
    const size = view.getUint32(4, true);
    return chunks(data, 12, Math.min(data.length, 8 + size));
}

const u24 = (d: Uint8Array, o: number): number => d[o] | d[o + 1] << 8 | d[o + 2] << 16;

/**
 * Decodes a frame's image data: a VP8L chunk, or a VP8 chunk with an optional ALPH chunk before it
 * @param size the size the file says it has (the canvas', or an animation frame's), which the image data has to match:
 * checked before decoding it, as the limits count that size
 */
function decodeBitstream(list: Chunk[], maxPixels: number, size: { width: number, height: number } | null): { width: number, height: number, pixels: Uint8Array } {
    let alpha: Chunk | null = null;
    for (const chunk of list) {
        // (the bitstream decoders read missing bytes as zeros, so a chunk that ends before its size says is cut off)
        if ((chunk.type === ALPH || chunk.type === VP8L || chunk.type === VP8) && chunk.cut) throw new Error('WebP: the image data is truncated');
        if (size && (chunk.type === VP8L || chunk.type === VP8)) {
            const image = chunk.type === VP8L ? vp8l.readHeader(chunk.data) : vp8.dimensions(chunk.data);
            if (image && (image.width !== size.width || image.height !== size.height)) throw new Error('WebP: the image data has another size than the file says');
        }
        if (chunk.type === ALPH) alpha ??= chunk;
        else if (chunk.type === VP8L) {
            const { width, height, argb } = vp8l.decode(chunk.data, maxPixels);
            // ARGB -> RGBA in memory, one 32-bit word per pixel (written little endian, the byte order doesn't matter)
            const pixels = new Uint8Array(width * height * 4);
            const out = new DataView(pixels.buffer);
            for (let i = 0; i < argb.length; i++) {
                const p = argb[i];
                out.setUint32(i * 4, (p << 8 | p >>> 24) >>> 0);
            }
            return { width, height, pixels };
        } else if (chunk.type === VP8) {
            const image = vp8.decode(chunk.data, maxPixels);
            if (alpha) applyAlpha(image.pixels, image.width, image.height, alpha.data);
            return image;
        }
    }
    throw new Error('WebP: no image data');
}

// ALPH chunk, RFC 9649 section 2.7.1.2: preprocessing (ignored), filtering, compression (raw or VP8L)
function applyAlpha(rgba: Uint8Array, width: number, height: number, chunk: Uint8Array): void {
    if (!chunk.length) return;
    const header = chunk[0];
    const compression = header & 3, filter = header >> 2 & 3;
    const total = width * height;
    let alpha: Uint8Array;

    if (compression === 0) {
        alpha = new Uint8Array(total);
        alpha.set(chunk.subarray(1, 1 + total));
    } else if (compression === 1) {
        // a VP8L stream without its header, the alpha values are in the green channel
        const argb = vp8l.decodeStream(new vp8l.BitReader(chunk, 1), width, height);
        alpha = new Uint8Array(total);
        for (let i = 0; i < total; i++) alpha[i] = argb[i] >> 8 & 255;
    } else throw new Error('WebP: invalid alpha compression');

    if (filter) unfilterAlpha(alpha, width, height, filter);
    for (let i = 0; i < total; i++) rgba[i * 4 + 3] = alpha[i];
}

// alpha filtering: 1 horizontal, 2 vertical, 3 gradient; the first row and column predict from left/top
function unfilterAlpha(a: Uint8Array, width: number, height: number, filter: number): void {
    for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
            const i = row + x;
            let prediction: number;
            if (x === 0 && y === 0) prediction = 0;
            else if (y === 0) prediction = a[i - 1];
            else if (x === 0) prediction = a[i - width];
            else if (filter === 1) prediction = a[i - 1];
            else if (filter === 2) prediction = a[i - width];
            else {
                const g = a[i - 1] + a[i - width] - a[i - width - 1];
                prediction = g < 0 ? 0 : g > 255 ? 255 : g;
            }
            a[i] = a[i] + prediction & 255;
        }
    }
}

/** Whether the WebP is animated */
export function isAnimated(data: Uint8Array): boolean {
    const list = container(data);
    const header = list[0];
    return header && header.type === VP8X && header.data.length >= 10 && (header.data[0] & 2) !== 0 && list.some(c => c.type === ANMF);
}

/**
 * Decodes a still WebP into RGBA pixels. Animated WebPs decode to their first frame composited on the canvas
 */
export function decode(data: Uint8Array, maxPixels = MAX_PIXELS): { width: number, height: number, pixels: Uint8Array, orientation: number, icc?: Uint8Array } {
    const list = container(data);
    if (!list.length) throw new Error('WebP: no image data');
    const icc = list.find(c => c.type === ICCP)?.data;

    const orientation = orientationOf(list);

    if (list.some(c => c.type === ANMF)) {
        const animation = decodeAnimation(data, true, maxPixels);
        const frame = composite(animation)[0];
        return { width: animation.width, height: animation.height, pixels: frame.pixels, orientation, icc };
    }

    return { ...decodeBitstream(list, maxPixels, canvasOf(list)), orientation, icc };
}

// the canvas size of the extended format (VP8X), null for the simple one
function canvasOf([first]: Chunk[]): { width: number, height: number } | null {
    return first.type === VP8X && first.data.length >= 10 ? { width: u24(first.data, 4) + 1, height: u24(first.data, 7) + 1 } : null;
}

/**
 * Decodes an animated WebP into its frames (not composited, decoded one at a time as they are iterated); still WebPs
 * become a single frame
 */
export function decodeAnimation(data: Uint8Array, firstFrameOnly = false, maxPixels = MAX_PIXELS): WebPAnimation {
    const list = container(data);
    const header = list[0];
    if (!header || header.type !== VP8X || !list.some(c => c.type === ANMF)) {
        const { width, height, pixels } = decodeBitstream(list, maxPixels, header ? canvasOf(list) : null);
        return { width, height, loopCount: 0, background: 0, frames: [{ x: 0, y: 0, width, height, duration: 0, blend: false, dispose: false, pixels }], icc: list.find(c => c.type === ICCP)?.data, orientation: orientationOf(list) };
    }

    if (header.data.length < 10) throw new Error('WebP: invalid VP8X chunk');
    const width = u24(header.data, 4) + 1, height = u24(header.data, 7) + 1;
    // every frame is composited onto a canvas of its own
    checkPixels(width, height, maxPixels, firstFrameOnly ? 1 : list.filter(c => c.type === ANMF).length);
    let loopCount = 0, background = 0;
    const anim = list.find(c => c.type === ANIM && c.data.length >= 6);
    if (anim) {
        const d = anim.data;
        // stored as BGRA
        background = (d[3] << 24 | d[2] << 16 | d[1] << 8 | d[0]) >>> 0;
        loopCount = d[4] | d[5] << 8;
    }
    // (a frame whose chunk is cut off is incomplete: the whole ones before it are the animation)
    const anmf = list.filter(c => c.type === ANMF && !c.cut);
    if (!anmf.length && list.some(c => c.type === ANMF)) throw new Error('WebP: unexpected end of data');
    for (const { data } of anmf) if (data.length < 16) throw new Error('WebP: invalid ANMF chunk');

    function* frames(): Generator<WebPFrame> {
        for (const { data: d } of anmf) {
            // (inside of the canvas, like libwebp requires: all frames together have no more pixels than checked above)
            const x = u24(d, 0) * 2, y = u24(d, 3) * 2, size = { width: u24(d, 6) + 1, height: u24(d, 9) + 1 };
            if (x + size.width > width || y + size.height > height) throw new Error('WebP: a frame outside of the canvas');
            const frame = decodeBitstream(chunks(d, 16, d.length), maxPixels, size);
            yield {
                x,
                y,
                width: frame.width,
                height: frame.height,
                duration: u24(d, 12),
                blend: (d[15] & 2) === 0,
                dispose: (d[15] & 1) === 1,
                pixels: frame.pixels
            };
            if (firstFrameOnly) return;
        }
    }

    return { width, height, loopCount, background, frames: frames(), icc: list.find(c => c.type === ICCP)?.data, orientation: orientationOf(list) };
}

// the orientation of a WebP's chunks: the EXIF chunk's, or without an orientation tag there the XMP chunk's, 1 without one
function orientationOf(list: Chunk[]): number {
    return metadataOrientation(list.find(c => c.type === EXIF)?.data, list.find(c => c.type === XMP)?.data);
}

/**
 * Composites animation frames onto the canvas like browsers do (transparent background, the background color hint
 * is ignored as the spec allows). Each frame is let go once it is composited
 */
export function composite({ width, height, frames }: WebPAnimation): Array<{ pixels: Uint8Array, duration: number }> {
    const canvas = new Uint8Array(width * height * 4);
    const output = [];

    for (const frame of frames) {
        const x0 = Math.min(frame.x, width), x1 = Math.min(frame.x + frame.width, width);
        const y0 = Math.min(frame.y, height), y1 = Math.min(frame.y + frame.height, height);

        for (let y = y0; y < y1; y++)
            for (let x = x0; x < x1; x++) {
                const s = ((y - frame.y) * frame.width + x - frame.x) * 4, d = (y * width + x) * 4;
                const sa = frame.pixels[s + 3];
                // nothing to blend with on a transparent canvas pixel (blending would only add rounding errors)
                if (!frame.blend || sa === 255 || canvas[d + 3] === 0) {
                    canvas[d] = frame.pixels[s];
                    canvas[d + 1] = frame.pixels[s + 1];
                    canvas[d + 2] = frame.pixels[s + 2];
                    canvas[d + 3] = sa;
                } else if (sa !== 0) blendOver(frame.pixels, s, canvas, d);
            }

        output.push({ pixels: canvas.slice(), duration: frame.duration });

        if (frame.dispose)
            for (let y = y0; y < y1; y++) canvas.fill(0, (y * width + x0) * 4, (y * width + x1) * 4);
    }

    return output;
}

// source over destination, non-premultiplied: libwebp's integer version of the spec's formula
function blendOver(src: Uint8Array, s: number, dst: Uint8Array, d: number): void {
    const sa = src[s + 3], da = dst[d + 3];
    const dstFactor = da * (256 - sa) >> 8;
    const alpha = sa + dstFactor;
    const scale = alpha ? Math.floor((1 << 24) / alpha) : 0;
    for (let c = 0; c < 3; c++) {
        const blended = src[s + c] * sa + dst[d + c] * dstFactor;
        dst[d + c] = blended * scale >>> 24;
    }
    dst[d + 3] = alpha;
}

// ---------------------------------------------------------------------------
// encoder (lossless)
// ---------------------------------------------------------------------------

function riffChunk(type: string, body: Uint8Array): Uint8Array {
    const out = new Uint8Array(8 + body.length + (body.length & 1));
    const view = new DataView(out.buffer);
    view.setUint32(0, fourCC(type), true);
    view.setUint32(4, body.length, true);
    out.set(body, 8);
    return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

function riff(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
    let size = 4;
    for (const c of chunks) size += c.length;
    const out = new Uint8Array(8 + size);
    const view = new DataView(out.buffer);
    view.setUint32(0, RIFF, true);
    view.setUint32(4, size, true);
    view.setUint32(8, WEBP, true);
    let offset = 12;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

function toARGB(rgba: Uint8Array, count: number): Uint32Array {
    const argb = new Uint32Array(count);
    for (let i = 0, o = 0; i < count; i++, o += 4) argb[i] = (rgba[o + 3] << 24 | rgba[o] << 16 | rgba[o + 1] << 8 | rgba[o + 2]) >>> 0;
    return argb;
}

const set24 = (d: Uint8Array, o: number, v: number): void => { d[o] = v & 255; d[o + 1] = v >> 8 & 255; d[o + 2] = v >> 16 & 255; };

const hasAlpha = (rgba: Uint8Array): boolean => {
    for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
    return false;
};

// (images below this many pixels encode faster without threads, which take about 0.1 s to start, and the pixels per
// thread; measured with 1-8 threads on 0.25-8 megapixels)
const MIN_THREADED_PIXELS = 1536 << 10, PIXELS_PER_THREAD = 512 << 10;

/**
 * Encodes RGBA pixels into a lossless WebP, the predictors and prefix groups searched in up to threads worker threads
 * @param exif Exif data (a TIFF header and IFDs), needs the extended format (VP8X)
 * @param effort 0 fast, 1 in between, 2 (and above) the most compression
 */
export async function encode(rgba: Uint8Array, width: number, height: number, exif?: Uint8Array, threads = 1, effort = 2): Promise<Uint8Array<ArrayBuffer>> {
    const n = Math.min(threads, Math.floor(width * height / PIXELS_PER_THREAD));
    const pool = n > 1 && width * height >= MIN_THREADED_PIXELS ? startThreads(n) : null;
    let stream: Uint8Array;
    try {
        stream = await vp8l.encode(toARGB(rgba, width * height), width, height, pool, effort);
    } catch (e) {
        if (!pool) throw e;
        // (threads that fail: here)
        stream = await vp8l.encode(toARGB(rgba, width * height), width, height, null, effort);
    } finally {
        if (pool) for (const t of pool) t.terminate();
    }
    const bitstream = riffChunk('VP8L', stream);
    if (!exif) return riff([bitstream]);

    const vp8x = new Uint8Array(10);
    vp8x[0] = 8 | (hasAlpha(rgba.subarray(0, width * height * 4)) ? 16 : 0); // exif, alpha
    set24(vp8x, 4, width - 1);
    set24(vp8x, 7, height - 1);
    return riff([riffChunk('VP8X', vp8x), bitstream, riffChunk('EXIF', exif)]);
}

/** How lossy images and frames are encoded */
export interface LossyOptions {
    /** 0-100 */
    quality: number;
    /** libwebp's method (0-6: faster to smaller) */
    method: number;
    /** libwebp's sharp YUV conversion */
    sharp: boolean;
    /** 0-100: the alpha plane's levels are reduced below 100 */
    alphaQuality: number;
}

/**
 * Checks the options of lossy images and frames (quality and alpha quality 0-100, effort 0-6)
 * @returns undefined without a quality or with 100: lossless
 */
export function lossyOptions(quality: number | undefined, effort: number, sharp: boolean, alphaQuality: number): LossyOptions | undefined {
    // (checked for lossless images too, which don't use them)
    checkEffort(effort, 6);
    const a = checkQuality(alphaQuality, 'alphaQuality');
    checkBoolean(sharp, 'sharpYuv');
    if (quality === undefined) return undefined;
    const q = checkQuality(quality);
    // (100 is lossless, like for AVIF and JPEG XL)
    return q === 100 ? undefined : { quality: q, method: effort, sharp, alphaQuality: Math.round(a) };
}

/**
 * Encodes RGBA pixels into a lossy WebP like libwebp does (VP8, with a losslessly compressed alpha plane if the image
 * isn't opaque)
 * @param exif Exif data (a TIFF header and IFDs), needs the extended format (VP8X)
 */
export async function encodeLossy(rgba: Uint8Array, width: number, height: number, lossy: LossyOptions, exif?: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    const { alpha, chunks } = await lossyChunks(rgba, width, height, lossy);
    if (!alpha && !exif) return riff(chunks);

    const vp8x = new Uint8Array(10);
    vp8x[0] = (exif ? 8 : 0) | (alpha ? 16 : 0);
    set24(vp8x, 4, width - 1);
    set24(vp8x, 7, height - 1);
    return riff([riffChunk('VP8X', vp8x), ...chunks, ...exif ? [riffChunk('EXIF', exif)] : []]);
}

// the ALPH (if not opaque) and VP8 chunks of a lossy image
async function lossyChunks(rgba: Uint8Array, width: number, height: number, { quality, method, sharp, alphaQuality }: LossyOptions): Promise<{ alpha: boolean, chunks: Uint8Array[] }> {
    checkFormatSize('WebP', width, height, 16383);
    const picture = rgbaToYUV(rgba, width, height, sharp);
    const frame = encodeVP8(picture, quality, method);
    // (libwebp counts the padding byte in the chunk's size)
    const padded = new Uint8Array(frame.length + (frame.length & 1));
    padded.set(frame);
    const chunks = [riffChunk('VP8 ', padded)];
    if (picture.a) chunks.unshift(riffChunk('ALPH', await encodeAlpha(picture.a, width, height, method, alphaQuality)));
    return { alpha: !!picture.a, chunks };
}

export interface WebPEncodeFrame {
    x: number;
    y: number;
    width: number;
    height: number;
    /** milliseconds */
    duration: number;
    /** whether the frame's area is cleared after it was shown */
    dispose: boolean;
    /** whether the frame is alpha blended onto the canvas, otherwise it replaces its area. Default: true */
    blend?: boolean;
    /** RGBA */
    pixels: Uint8Array;
}

/**
 * How much a color channel of a lossy animation's pixel may change for it to count as unchanged (libwebp's
 * QualityToMaxDiff: 1 at quality 100, 3 at 85, 31 at 0)
 * @param quality 0-100
 */
export function lossyTolerance(quality: number): number {
    const value = Math.sqrt(quality / 100);
    return Math.max(1, Math.round(31 * (1 - value) + value));
}

/**
 * Encodes frames into an animated WebP, lossless or (with a quality) lossy. Frame offsets have to be even (the format
 * stores them halved)
 * @param plays How often to play the animation, 0 = forever
 * @param exif Exif data (a TIFF header and IFDs)
 * @param lossy For lossy frames
 * @param effort For lossless frames: 0 fast, 1 in between, 2 (and above) the most compression
 */
export async function encodeAnimation(frames: WebPEncodeFrame[], width: number, height: number, plays: number, exif?: Uint8Array, lossy?: LossyOptions, effort = 2, threads = 1): Promise<Uint8Array<ArrayBuffer>> {
    if (!frames.length) throw new RangeError('WebP: an animation needs at least one frame, not 0');
    checkFormatSize('WebP', width, height, 1 << 24);

    let alpha = false;
    for (const [i, f] of frames.entries()) alpha ||= needsAlpha(f, i === 0, width, height);
    let total = 0;
    for (const f of frames) total += f.width * f.height;
    const encoder = new FrameEncoder(lossy, effort, threads, { frames: frames.length, total });
    for (const f of frames) await encoder.add(f);
    return animationFile(await encoder.finish(), width, height, plays, alpha, exif);
}

// (every runtime has them; the library's types include no runtime's)
const runtime = globalThis as unknown as {
    setTimeout(callback: () => void, ms: number): unknown, clearTimeout(timer: unknown): void, performance?: { now(): number },
    Deno?: { unrefTimer?(id: unknown): void }
};
const now = (): number => runtime.performance ? runtime.performance.now() : Date.now();
const Channel = (globalThis as unknown as { MessageChannel?: new () => { port1: { onmessage: (() => void) | null, close(): void }, port2: { postMessage(m: unknown): void } } }).MessageChannel;

/** Resolves in a later task of the event loop (by a message, which background tabs don't hold back like timers) */
function nextTask(): Promise<void> {
    return new Promise(resolve => {
        if (!Channel) return void runtime.setTimeout(resolve, 0);
        const { port1, port2 } = new Channel();
        port1.onmessage = () => {
            port1.close();
            resolve();
        };
        port2.postMessage(null);
    });
}

// (a worker takes 50 to 100 ms to start and to get fast at its first frames, so it pays off from about this many pixels
// of frames: animations of fewer pixels in all encode faster without threads. Frames given one at a time move to 2
// threads once encoding has taken this long, since how many are still to come is unknown, and to twice as many each
// time it has taken twice as long)
const PIXELS_PER_FRAME_THREAD = 512 << 10, MIN_THREADED_ANIMATION_PIXELS = 2 * PIXELS_PER_FRAME_THREAD, STREAMED_MS_BEFORE_THREADS = 150;
// (workers without a frame for this long stop: an encoder that is never finished leaves none behind, and frames that
// come in more slowly than they're encoded don't start new ones each time)
const IDLE_MS = 1000;

/**
 * Encodes an animation's frames into ANMF chunks, given one at a time, on `threads` threads: this one and up to
 * `threads - 1` workers, each a frame at a time (this thread encodes until the workers are up, and whenever they're
 * all busy: more threads than processors make it slower, and this one is busy too). With the frames known (`frames` of
 * `total` pixels), the workers start at the first one, one per PIXELS_PER_FRAME_THREAD; else once `add` has taken STREAMED_MS_BEFORE_THREADS in all, more and more (see wanted).
 * The workers stop when none has had a frame for IDLE_MS (and start again for more). The chunks are the same as on
 * one thread
 */
export class FrameEncoder {
    private readonly chunks: Uint8Array[] = [];
    // the time spent in add (encoding here, or waiting to give a frame away): how long the encoding has taken so far
    private spent = 0;
    // whether the workers last stopped before any had a frame (then they don't start again)
    private wasted = false;
    private given = false;
    private pool: Thread[] | null = null;
    private idle: Thread[] = [];
    // whether a worker failed (then this thread does the rest)
    private broken = false;
    // (counts the pools: a worker of a stopped one isn't idle)
    private generation = 0;
    private readonly running = new Set<Promise<void>>();
    private failure: Error | null = null;
    private adding = false;
    private timer: unknown = null;

    constructor(private readonly lossy: LossyOptions | undefined, private readonly effort: number, private readonly threads: number, private readonly known?: { frames: number, total: number }) {}

    async add(f: WebPEncodeFrame): Promise<void> {
        if (f.x & 1 || f.y & 1) throw new RangeError('WebP: frame offsets have to be even');
        this.check();
        this.adding = true;
        const begin = now();
        try {
            await this.encode(f);
        } finally {
            this.spent += now() - begin;
            this.adding = false;
            this.stopIdle();
        }
    }

    private async encode(f: WebPEncodeFrame): Promise<void> {
        const i = this.chunks.length;
        this.chunks.push(new Uint8Array(0));
        if (this.pool && !this.idle.length && !this.broken) {
            // (the workers' replies come in as tasks of the event loop: let them in; if none is free then, this
            // thread works on the frame, as one more)
            await nextTask();
            this.check();
        }
        if (!this.broken && !this.wasted && this.threads > 1) this.grow(this.wanted());
        // (here without threads, while the workers start, and while they're all busy)
        if (!this.idle.length || this.broken) {
            this.chunks[i] = await frameChunk(f, this.lossy, this.effort);
            return;
        }
        const thread = this.idle.pop() as Thread;
        this.given = true;
        // (the worker gets a copy of the pixels when the task is posted, which run does at once)
        this.track(thread, thread.run({ task: 'webp-frame', frame: f, lossy: this.lossy, effort: this.effort } satisfies FrameTask)
            .then(chunk => {
                this.chunks[i] = chunk as Uint8Array;
            }, async () => {
                // (threads that fail: here, from the frame as it was given)
                this.chunks[i] = await frameChunk(f, this.lossy, this.effort);
                return false;
            }));
    }

    /** How many workers to have: the calling thread is one of the `threads` (it encodes while the workers start, and when they're all busy) */
    private wanted(): number {
        // (a single frame has nothing to share)
        if (this.known) return this.known.total < MIN_THREADED_ANIMATION_PIXELS || this.known.frames < 2 ? 0 : Math.min(this.threads - 1, this.known.frames, Math.floor(this.known.total / PIXELS_PER_FRAME_THREAD));
        return this.spent < STREAMED_MS_BEFORE_THREADS ? 0 : Math.min(this.threads - 1, 2 ** (1 + Math.floor(Math.log2(this.spent / STREAMED_MS_BEFORE_THREADS))));
    }

    /** Starts workers up to n: each is idle once it has answered that it's up (copies go to them: no shared memory needed) */
    private grow(n: number): void {
        const have = this.pool?.length ?? 0;
        if (n <= have) return;
        const added = startThreads(n - have, false);
        if (!added) {
            this.broken = true;
            return;
        }
        if (!this.pool) this.given = false;
        this.pool = [...this.pool ?? [], ...added];
        // (not among the running tasks: nothing waits for a worker to start, and one that never does is just not used)
        const generation = this.generation;
        for (const thread of added) void thread.run({ task: 'ready' }).then(() => {
            if (generation === this.generation) this.idle.push(thread);
        }, () => {
            this.broken = true;
        });
    }

    /**
     * Keeps track of a worker's task: the worker is idle again when it's done, unless it failed (false: then no worker
     * gets more frames, the ones they have are done here)
     */
    private track(thread: Thread, task: Promise<unknown>): void {
        const generation = this.generation;
        const done: Promise<void> = task.then(result => {
            if (result === false) this.broken = true;
            else if (generation === this.generation) this.idle.push(thread);
        }, (e: unknown) => {
            this.failure ??= e instanceof Error ? e : new Error(String(e));
        }).finally(() => {
            this.running.delete(done);
            this.stopIdle();
        });
        this.running.add(done);
    }

    /** The chunks of all frames, in order; the workers are done afterwards */
    async finish(): Promise<Uint8Array[]> {
        await Promise.all(this.running);
        this.close();
        this.check();
        return this.chunks;
    }

    /** Stops the workers once none has had a frame for IDLE_MS (the timer doesn't keep the process running) */
    private stopIdle(): void {
        if (this.timer !== null) runtime.clearTimeout(this.timer);
        this.timer = null;
        if (!this.pool || this.running.size || this.adding) return;
        const timer = this.timer = runtime.setTimeout(() => {
            if (this.timer !== timer) return;
            this.timer = null;
            if (!this.running.size && !this.adding) this.close();
        }, IDLE_MS);
        if (typeof (timer as { unref?: unknown }).unref === 'function') (timer as { unref(): void }).unref();
        else runtime.Deno?.unrefTimer?.(timer);
    }

    /** Stops the workers (none may have a frame) */
    private close(): void {
        if (this.timer !== null) runtime.clearTimeout(this.timer);
        this.timer = null;
        if (this.pool && !this.given) this.wasted = true;
        if (this.pool) for (const t of this.pool) t.terminate();
        this.generation++;
        this.pool = null;
        this.idle = [];
    }

    private check(): void {
        if (this.failure) throw this.failure;
    }
}

/** A frame for a worker to encode (see worker.ts) */
export interface FrameTask {
    task: 'webp-frame';
    frame: WebPEncodeFrame;
    lossy: LossyOptions | undefined;
    effort: number;
}

/** A worker's frame task: the frame's ANMF chunk */
export const frameTask = ({ frame, lossy, effort }: FrameTask): Promise<Uint8Array> => frameChunk(frame, lossy, effort);

/**
 * Whether a frame makes the animation need the alpha flag: transparency also comes from the canvas, where the first
 * frame doesn't cover it, and where frames are disposed (decoders like libwebp take the canvas as opaque without it)
 */
export function needsAlpha(f: WebPEncodeFrame, first: boolean, width: number, height: number): boolean {
    return (first && (f.x > 0 || f.y > 0 || f.width < width || f.height < height)) || f.dispose || hasAlpha(f.pixels);
}

/** A frame of an animation as its ANMF chunk (lossy, or lossless with the effort) */
export async function frameChunk(f: WebPEncodeFrame, lossy?: LossyOptions, effort = 2): Promise<Uint8Array> {
    if (f.x & 1 || f.y & 1) throw new RangeError('WebP: frame offsets have to be even');
    const bitstream = !lossy ? riffChunk('VP8L', await vp8l.encode(toARGB(f.pixels, f.width * f.height), f.width, f.height, null, effort))
        : concat((await lossyChunks(f.pixels, f.width, f.height, lossy)).chunks);
    const header = new Uint8Array(16);
    set24(header, 0, f.x >> 1);
    set24(header, 3, f.y >> 1);
    set24(header, 6, f.width - 1);
    set24(header, 9, f.height - 1);
    set24(header, 12, Math.min(0xffffff, Math.max(0, Math.round(f.duration))));
    header[15] = (f.blend === false ? 2 : 0) | (f.dispose ? 1 : 0); // no blending, disposal
    const body = new Uint8Array(16 + bitstream.length);
    body.set(header);
    body.set(bitstream, 16);
    return riffChunk('ANMF', body);
}

/** An animation's file from its frames' ANMF chunks */
export function animationFile(frames: Uint8Array[], width: number, height: number, plays: number, alpha: boolean, exif?: Uint8Array): Uint8Array<ArrayBuffer> {
    const vp8x = new Uint8Array(10);
    vp8x[0] = 2 | (alpha ? 16 : 0) | (exif ? 8 : 0); // animation, alpha, exif
    set24(vp8x, 4, width - 1);
    set24(vp8x, 7, height - 1);

    const anim = new Uint8Array(6); // transparent background color
    anim[4] = plays & 255;
    anim[5] = plays >> 8 & 255;

    const chunks = [riffChunk('VP8X', vp8x), riffChunk('ANIM', anim), ...frames];
    if (exif) chunks.push(riffChunk('EXIF', exif));
    return riff(chunks);
}

/** The canvas size, the orientation and the number of frames (ANMF chunks), from the chunks: nothing is decoded */
export function info(data: Uint8Array): { width: number, height: number, orientation: number, frames: number } {
    const list = container(data);
    if (!list.length) throw new Error('WebP: no image data');
    const orientation = orientationOf(list);
    const first = list[0];
    if (first.type === VP8X && first.data.length >= 10)
        return { width: u24(first.data, 4) + 1, height: u24(first.data, 7) + 1, orientation, frames: (first.data[0] & 2) !== 0 ? Math.max(1, list.filter(c => c.type === ANMF).length) : 1 };
    if (first.type === VP8L) return { ...vp8l.readHeader(first.data), orientation, frames: 1 };
    const size = first.type === VP8 && vp8.dimensions(first.data);
    if (size) return { ...size, orientation, frames: 1 };
    throw new Error('WebP: no image data');
}
