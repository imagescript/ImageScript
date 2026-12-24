/*!
 * Limits of the JPEG XL decoder: the pixels of the frames (hidden ones too) and the work that the size of a frame doesn't
 * bound, both counted before it's done
 */
import { LimitError, FRAME_PIXELS } from '../../util/limits.ts';
import type { ImageHeader } from './headers.ts';
import { FLAG_NOISE, FRAME_REGULAR, FRAME_SKIP_PROGRESSIVE, type FrameHeader } from './frame-header.ts';

/**
 * The work a file may take besides what its frames' sizes allow (see SAMPLE_WORK), in units of about 10 ns: palettes,
 * tables and curves of small frames (files of cjxl take under 1 % of it)
 */
export const FILE_WORK = 2 ** 26;

/**
 * The work each sample (of a channel) of a frame allows on top of its decoding: about 12 reversible color transforms of
 * the whole image, or patches covering it 6 times (cjxl uses up to 5 transforms, patches cover less than the image)
 */
const SAMPLE_WORK = 12;

/**
 * What the samples of frames that aren't shown allow each, and what these allow together besides, with what each of
 * their bytes does: there can be many such frames with hardly any data (a color transform takes 1, a palette 1 or 2)
 */
const HIDDEN_SAMPLE_WORK = 2, HIDDEN_WORK = 2 ** 28, BYTE_WORK = 256;

/** SAMPLE_WORK's counterpart for a group's own transforms and palettes, which are counted by group (threads decode them in any order) */
const GROUP_WORK = 2 ** 18;

/** Work left: counted deterministically, never by time */
export class WorkBudget {
    private hidden = HIDDEN_WORK;

    constructor(private left: number) {}

    /** adds what the samples of a frame of the given number of bytes allow */
    allow(samples: number, bytes: number, shown: boolean): void {
        if (shown) {
            this.left += SAMPLE_WORK * samples;
            return;
        }
        this.hidden += BYTE_WORK * bytes;
        const more = Math.min(this.hidden, (SAMPLE_WORK - HIDDEN_SAMPLE_WORK) * samples);
        this.hidden -= more;
        this.left += HIDDEN_SAMPLE_WORK * samples + more;
    }

    /** Throws if n more units exceed the budget */
    charge(n: number): void {
        this.left -= n;
        if (!(this.left >= 0)) throw new LimitError('JPEG XL: too complex: its transforms, patches, splines or tables take more work than frames of this size allow');
    }
}

/** The budget of a group of the given number of samples */
export const groupBudget = (samples: number): WorkBudget => new WorkBudget(GROUP_WORK + SAMPLE_WORK * samples);

/**
 * The channels a pixel may have to count as one: colors with alpha, black and others. Each one more (there can be 259,
 * all empty) counts as another pixel: it takes 8 bytes, 268 megapixels of them 2 GB
 */
const CHANNELS_PER_PIXEL = 8;

/** How many pixels of filtering a byte of a frame allows (see FrameBudget.take): photos have 4 to 40 pixels per byte */
const PIXELS_PER_BYTE = 64;

/**
 * How many pixels (of filtering or not) each byte of the frames that aren't shown pays for besides, up to PAID_LIMITS times
 * the pixel limit in all: animations without durations whose frames are blended onto each other have 20 to 80 pixels per
 * byte, filtered up to 5 times, and more where little changes. PAID_FRAME is what a frame takes however many bytes it has
 */
const PAID_PER_BYTE = 768, PAID_LIMITS = 2, PAID_FRAME = 8 * FRAME_PIXELS;

/**
 * How much longer the filters, noise and upsampling of a frame take than decoding an empty one (measured). Shown frames up
 * to the image's size aren't held to it, maxPixels bounds them: flat animations of cjxl at low quality have the same
 * filters and thousands of pixels per byte
 */
function filterCost(f: FrameHeader): number {
    return (f.flags & FLAG_NOISE ? 4 : 0) + (f.gab ? 1 : 0) + (f.epf ? f.epf.iters : 0) + (f.upsampling > 1 ? 2 : 0);
}

/** The frames' sizes of a file against the pixel limit */
export class FrameBudget {
    private readonly canvas: number;
    private readonly weight: number;
    /** the largest frame: layers can be larger than the image, up to twice its size if the limit is only just the image's */
    private readonly largest: number;
    /**
     * the pixels left for frames that aren't shown (references, LF frames, layers), which take a few bytes each: 64 layers
     * of the image's size (or 64 megapixels), like the frames shown up to maxPixels in all; if that's only just the
     * image's size, still 16 layers of it (up to 64 megapixels), or 64 tiny ones
     */
    private hidden: number;
    /** the pixels that bytes can still pay for */
    private payable: number;

    constructor(private readonly image: ImageHeader, private readonly limit: number) {
        this.weight = 1 + Math.max(0, 3 + image.extraChannels.length - CHANNELS_PER_PIXEL);
        this.canvas = image.width * image.height * this.weight;
        // (every shown frame has a canvas of all channels)
        if (!(this.canvas <= limit)) this.fail(image.width, image.height);
        this.largest = Math.max(limit, 2 * this.canvas);
        this.hidden = Math.max(Math.min(limit, Math.max(64 * this.canvas, 2 ** 26)), Math.min(16 * this.canvas, 2 ** 26), 64 * FRAME_PIXELS);
        this.payable = PAID_LIMITS * limit;
    }

    private fail(width: number, height: number): never {
        throw new LimitError(`Image too large: a frame of ${width}x${height} pixels with ${3 + this.image.extraChannels.length} channels exceeds the limit of ${this.limit} pixels (the decode options' maxPixels)`);
    }

    /** Counts a frame of the given number of bytes, before anything of its size is allocated; allows the work it may take */
    take(f: FrameHeader, bytes: number, work: WorkBudget): void {
        const { upsampledWidth: w, upsampledHeight: h } = f, pixels = w * h * this.weight;
        if (!(pixels <= this.largest)) this.fail(w, h);
        const normal = f.type === FRAME_REGULAR || f.type === FRAME_SKIP_PROGRESSIVE;
        // (the callers count shown frames as the image's size: what's larger counts here; a layer is copied onto a canvas
        // of the image's size, which takes about a quarter of decoding as many pixels)
        const shown = normal && (f.isLast || f.duration !== 0);
        const counted = shown ? Math.max(0, pixels - this.canvas) : Math.max(pixels, FRAME_PIXELS);
        // (filters take up to 10 times as long as empty frames: they count for frames with too little data to be images)
        const taken = counted + Math.max(0, filterCost(f) * Math.min(counted, pixels) - PIXELS_PER_BYTE * bytes) + (!shown && normal && f.haveCrop ? this.canvas / 4 : 0);
        this.hidden -= shown ? taken : this.unpaid(taken, bytes);
        this.check();
        work.allow(w * h * (3 + this.image.extraChannels.length), bytes, shown);
    }

    /** What is left of the pixels a frame takes after those its bytes pay for */
    private unpaid(taken: number, bytes: number): number {
        const paid = Math.max(0, Math.min(taken - PAID_FRAME, PAID_PER_BYTE * bytes, this.payable));
        this.payable -= paid;
        return taken - paid;
    }

    /** Counts a frame that isn't decoded because nothing uses it: only its headers are read */
    skip(): void {
        this.hidden -= FRAME_PIXELS;
        this.check();
    }

    private check(): void {
        if (!(this.hidden >= 0)) throw new LimitError(`Image too large: the frames that aren't shown, or are larger than the image, exceed the limit of 64 times the image's or ${this.limit} pixels (the decode options' maxPixels)`);
    }
}
