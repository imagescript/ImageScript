import type { DitherMethod } from '../image.ts';
import { cubeRoot } from './quantize.ts';

// A palette quantizer for RGBA images whose entries each have an alpha, for PNG's PLTE and tRNS. Colors are handled
// premultiplied (r * a / 255, ...): the error of showing an entry for a pixel is measured over black and over white,
//   sum over r, g, b of weight * (dp ** 2 + (dp - da) ** 2),
// with dp the difference of the premultiplied channel and da the difference of the alphas. That is a quadratic form,
// so the mean of a cluster is its best entry (k-means) and a search sorted by one channel can prune.

// perceptual channel weights, as in the RGB quantizer
const WEIGHTS = [3, 4, 2];
// the size of the cluster steps: the alpha counts in all three channels
const SPLIT_WEIGHTS = [3, 4, 2, 9];

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
// error diffusion patterns: x offsets (mirrored on right-to-left rows), row offsets, weights
const FLOYD_STEINBERG = { dx: [1, -1, 0, 1], dy: [0, 1, 1, 1], w: [7 / 16, 3 / 16, 5 / 16, 1 / 16] };
const ATKINSON = { dx: [1, 2, -1, 0, 1, 0], dy: [0, 0, 1, 1, 1, 2], w: [1 / 8, 1 / 8, 1 / 8, 1 / 8, 1 / 8, 1 / 8] };

const distance = (pr: number, pg: number, pb: number, pa: number, qr: number, qg: number, qb: number, qa: number): number => {
    const a = pa - qa, r = pr - qr, g = pg - qg, b = pb - qb;
    return WEIGHTS[0] * (r * r + (r - a) * (r - a)) + WEIGHTS[1] * (g * g + (g - a) * (g - a)) + WEIGHTS[2] * (b * b + (b - a) * (b - a));
};

/** a bin of the histogram: 5 bits per premultiplied channel and per alpha (opaque pixels have a bin of their own) */
const binOf = (r: number, g: number, b: number, a: number): number => {
    const pr = Math.round(r * a / 255), pg = Math.round(g * a / 255), pb = Math.round(b * a / 255);
    return (pr >> 3) << 15 | (pg >> 3) << 10 | (pb >> 3) << 5 | (a === 255 ? 31 : Math.min(a >> 3, 30));
};

interface Box {
    members: Int32Array;
    channel: number;
    score: number;
}

// the most distinct colors that are counted one by one, to split bins when there are entries left
const MAX_EXACT = 4096;

/**
 * Builds a palette of at most `colors` entries (straight RGBA, 4 bytes each) for the pixels of images given in two
 * passes (`count` all of them, then `sum` all of them, so none has to be kept): a weighted median cut on
 * the premultiplied colors followed by k-means. Fully transparent pixels get one entry (0, 0, 0, 0) and no other entry
 * is fully transparent (the pixels that are, are left alone). Opaque pixels have entries of their own
 */
export class RGBAPaletteBuilder {
    // the pixels per bin while counting; then, from the first sum, each bin's point number + 1 (0 = empty)
    private bins = new Uint32Array(1 << 20);
    private summing = false;
    private weight = new Float64Array(0);
    private mean = new Float64Array(0);
    private transparent = false;
    // the pixels per color (a word of its bytes), null once there are more than MAX_EXACT
    private exact: Map<number, number> | null = new Map();

    count(pixels: Uint8Array): void {
        if (this.summing) throw new Error('RGBAPaletteBuilder: count after sum');
        let last = 0, run = 0;
        const add = (): void => {
            if (!this.exact || !run) return;
            const seen = this.exact.get(last);
            if (seen === undefined && this.exact.size === MAX_EXACT) this.exact = null;
            else this.exact.set(last, (seen ?? 0) + run);
        };
        for (let i = 0; i < pixels.length; i += 4) {
            const a = pixels[i + 3];
            if (!a) {
                this.transparent = true;
                continue;
            }
            this.bins[binOf(pixels[i], pixels[i + 1], pixels[i + 2], a)]++;
            if (!this.exact) continue;
            const color = pixels[i] << 24 | pixels[i + 1] << 16 | pixels[i + 2] << 8 | a;
            if (color !== last) {
                add();
                last = color;
                run = 0;
            }
            run++;
        }
        add();
    }

    sum(pixels: Uint8Array): void {
        const { bins } = this;
        if (!this.summing) {
            this.summing = true;
            let n = 0;
            for (let bin = 0; bin < bins.length; bin++) if (bins[bin]) n++;
            const weight = this.weight = new Float64Array(n);
            this.mean = new Float64Array(n * 4);
            for (let bin = 0, id = 0; bin < bins.length; bin++)
                if (bins[bin]) {
                    weight[id] = bins[bin];
                    bins[bin] = ++id;
                }
        }
        const { mean } = this;
        for (let i = 0; i < pixels.length; i += 4) {
            const a = pixels[i + 3];
            if (!a) continue;
            const id = (bins[binOf(pixels[i], pixels[i + 1], pixels[i + 2], a)] - 1) * 4;
            mean[id] += pixels[i] * a / 255;
            mean[id + 1] += pixels[i + 1] * a / 255;
            mean[id + 2] += pixels[i + 2] * a / 255;
            mean[id + 3] += a;
        }
    }

    palette(colors: number): Uint8Array {
        const { weight, transparent } = this;
        const n = weight.length, mean = Float64Array.from(this.mean);
        for (let id = 0; id < n; id++)
            for (let k = 0; k < 4; k++) mean[id * 4 + k] /= weight[id];

        // opaque and translucent pixels get entries of their own: a cluster of both would have an alpha that fits
        // neither, and the few translucent pixels of an edge would take entries from the many opaque ones
        const solid: number[] = [], soft: number[] = [];
        let solidWeight = 0, softWeight = 0;
        for (let i = 0; i < n; i++) {
            if (mean[i * 4 + 3] >= 254.999) {
                solid.push(i);
                solidWeight += weight[i];
            } else {
                soft.push(i);
                softWeight += weight[i];
            }
        }
        const budget = colors - (transparent ? 1 : 0);
        // (translucent pixels' share of the entries: their share of the pixels, but at least one for either)
        // (a group that has fewer points than its share gives the rest to the other one)
        let softBudget = Math.min(soft.length, Math.round(budget * softWeight / (solidWeight + softWeight)));
        if (soft.length && solid.length && budget >= 2) softBudget = Math.min(budget - 1, Math.max(1, softBudget));
        const solidBudget = Math.min(solid.length, budget - softBudget);
        softBudget = Math.min(soft.length, budget - solidBudget);
        // (every bin has an entry and some are left: the bins with the most different colors are split)
        const centers = this.exact && n < budget ? this.splitBins(this.exact, budget)
            : Float64Array.from([...reduce(mean, weight, Int32Array.from(solid), solidBudget), ...reduce(mean, weight, Int32Array.from(soft), softBudget)]);

        // straight RGBA entries
        const entries = new Map<number, number[]>();
        for (let c = 0; c < centers.length; c += 4) {
            const alpha = Math.min(centers[c + 3], 255);
            const a = Math.round(alpha);
            const straight = (v: number): number => Math.min(255, Math.max(0, Math.round(Math.min(v, alpha) * 255 / a)));
            const entry = [straight(centers[c]), straight(centers[c + 1]), straight(centers[c + 2]), a];
            entries.set(entry[0] << 24 | entry[1] << 16 | entry[2] << 8 | entry[3], entry);
        }
        const list = [...entries.values()];
        // the entry of the fully transparent pixels (reserved from `colors` above)
        if (transparent) list.push([0, 0, 0, 0]);
        if (!list.length) list.push([0, 0, 0, 0]);
        return Uint8Array.from(list.flat());
    }

    /** the means of up to `target` clusters of the colors: the bins' colors, those of the most different ones split */
    private splitBins(colors: Map<number, number>, target: number): Float64Array {
        const weight = Float64Array.from(colors.values()), mean = new Float64Array(colors.size * 4), bins = new Map<number, number[]>();
        let id = 0;
        for (const color of colors.keys()) {
            const r = color >>> 24, g = color >> 16 & 255, b = color >> 8 & 255, a = color & 255;
            mean.set([r * a / 255, g * a / 255, b * a / 255, a], id * 4);
            const bin = binOf(r, g, b, a), members = bins.get(bin);
            if (members) members.push(id++);
            else bins.set(bin, [id++]);
        }
        return cut(mean, weight, Array.from(bins.values(), members => boxOf(mean, weight, Int32Array.from(members))), target);
    }
}

/** weighted variance of the points of a box along each channel, as the box's split channel and score */
function boxOf(mean: Float64Array, weight: Float64Array, members: Int32Array): Box {
    let total = 0;
    const sum = [0, 0, 0, 0];
    for (const m of members) {
        total += weight[m];
        for (let k = 0; k < 4; k++) sum[k] += weight[m] * mean[m * 4 + k];
    }
    let channel = 0, score = 0;
    for (let k = 0; k < 4; k++) {
        const center = sum[k] / total;
        let variance = 0;
        for (const m of members) variance += weight[m] * (mean[m * 4 + k] - center) ** 2;
        if (variance * SPLIT_WEIGHTS[k] > score) {
            score = variance * SPLIT_WEIGHTS[k];
            channel = k;
        }
    }
    return { members, channel, score };
}

/** median cut of some points, then k-means: the means (4 values each) of up to `target` clusters */
function reduce(mean: Float64Array, weight: Float64Array, points: Int32Array, target: number): Float64Array {
    let centers = cut(mean, weight, points.length && target > 0 ? [boxOf(mean, weight, points)] : [], target);
    for (let iteration = 0; iteration < 4 && centers.length / 4 > 1; iteration++) centers = refine(mean, weight, points, centers);
    return centers;
}

/** median cut: the means (4 values each) of up to `target` boxes, split from the given ones */
function cut(mean: Float64Array, weight: Float64Array, boxes: Box[], target: number): Float64Array {
    while (boxes.length < target) {
        let best = -1;
        for (let i = 0; i < boxes.length; i++) if (boxes[i].members.length > 1 && boxes[i].score > 0 && (best < 0 || boxes[i].score > boxes[best].score)) best = i;
        if (best < 0) break;

        const { members, channel } = boxes[best];
        // sorted by the channel (the key and the position in one number, for a sort without a comparator)
        const keys = new Float64Array(members.length);
        for (let i = 0; i < members.length; i++) keys[i] = Math.round(mean[members[i] * 4 + channel] * 16) * 1048576 + i;
        keys.sort();
        let total = 0;
        for (const m of members) total += weight[m];
        let half = 0, split = 1;
        for (let i = 0; i < keys.length - 1; i++) {
            half += weight[members[keys[i] % 1048576]];
            split = i + 1;
            if (half >= total / 2) break;
        }
        const sorted = Int32Array.from(keys, key => members[key % 1048576]);
        boxes[best] = boxOf(mean, weight, sorted.subarray(0, split));
        boxes.push(boxOf(mean, weight, sorted.subarray(split)));
    }

    const centers = new Float64Array(boxes.length * 4);
    boxes.forEach(({ members }, b) => {
        let total = 0;
        for (const m of members) {
            total += weight[m];
            for (let k = 0; k < 4; k++) centers[b * 4 + k] += weight[m] * mean[m * 4 + k];
        }
        for (let k = 0; k < 4; k++) centers[b * 4 + k] /= total;
    });
    return centers;
}

/** one k-means step: every point to its nearest center, the centers to the means of their points */
function refine(mean: Float64Array, weight: Float64Array, points: Int32Array, centers: Float64Array): Float64Array {
    const count = centers.length / 4;
    const find = searcher(centers, Array.from({ length: count }, (_, i) => i));
    const sums = new Float64Array(count * 4), totals = new Float64Array(count);
    for (const i of points) {
        const c = find(mean[i * 4], mean[i * 4 + 1], mean[i * 4 + 2], mean[i * 4 + 3]);
        totals[c] += weight[i];
        for (let k = 0; k < 4; k++) sums[c * 4 + k] += weight[i] * mean[i * 4 + k];
    }
    const next = new Float64Array(count * 4);
    for (let c = 0; c < count; c++)
        for (let k = 0; k < 4; k++) next[c * 4 + k] = totals[c] ? sums[c * 4 + k] / totals[c] : centers[c * 4 + k];
    return next;
}

/**
 * The nearest of some entries (premultiplied, 4 values each, `entries` their numbers) to a color: sorted by green,
 * searched outward from where the color's green is, which stops once green alone is further than the best so far
 */
function searcher(premultiplied: ArrayLike<number>, entries: number[]): (r: number, g: number, b: number, a: number) => number {
    const order = [...entries].sort((x, y) => premultiplied[x * 4 + 1] - premultiplied[y * 4 + 1]);
    const greens = Float64Array.from(order, e => premultiplied[e * 4 + 1]);
    return (r, g, b, a) => {
        let low = 0, high = order.length;
        while (low < high) {
            const mid = low + high >> 1;
            if (greens[mid] < g) low = mid + 1;
            else high = mid;
        }
        let best = -1, bestDistance = Infinity, left = low - 1, right = low;
        while (left >= 0 || right < order.length) {
            const goLeft = right >= order.length || left >= 0 && g - greens[left] < greens[right] - g;
            const i = goLeft ? left : right;
            const d = g - greens[i];
            if (WEIGHTS[1] * d * d >= bestDistance) {
                // nothing further on this side can win
                if (goLeft) left = -1;
                else right = order.length;
                continue;
            }
            const e = order[i];
            const dist = distance(r, g, b, a, premultiplied[e * 4], premultiplied[e * 4 + 1], premultiplied[e * 4 + 2], premultiplied[e * 4 + 3]);
            if (dist < bestDistance) {
                bestDistance = dist;
                best = e;
            }
            if (goLeft) left--;
            else right++;
        }
        return best;
    };
}

/**
 * Replaces the pixels of RGBA data with their nearest palette entries (straight RGBA, 4 bytes each), in place. Fully
 * transparent pixels stay fully transparent and no other pixel becomes so; opaque pixels get opaque entries (as long
 * as there are any). Dithering: `'floyd-steinberg'` and `'atkinson'` spread each pixel's error in premultiplied color
 * and alpha to the pixels after it (serpentine), `'ordered'` offsets the colors by a 4x4 Bayer threshold; `strength`
 * (0-1) scales the spread error and the offset. Opaque pixels only take the entries that are opaque
 */
export function applyRGBAPalette(rgba: Uint8Array, width: number, height: number, palette: Uint8Array, dither: DitherMethod, strength: number): void {
    const count = palette.length / 4;
    const premultiplied = new Float64Array(count * 4);
    const visible: number[] = [], solid: number[] = [];
    for (let e = 0; e < count; e++) {
        const a = palette[e * 4 + 3];
        for (let k = 0; k < 3; k++) premultiplied[e * 4 + k] = palette[e * 4 + k] * a / 255;
        premultiplied[e * 4 + 3] = a;
        if (a) visible.push(e);
        if (a === 255) solid.push(e);
    }
    if (!visible.length) {
        // (no visible pixel: only the hidden colors go)
        for (let p = 0; p < rgba.length; p += 4) if (!rgba[p + 3]) rgba[p] = rgba[p + 1] = rgba[p + 2] = 0;
        return;
    }
    const findVisible = searcher(premultiplied, visible);
    const findSolid = solid.length ? searcher(premultiplied, solid) : findVisible;
    const clamp = (v: number, max: number): number => v < 0 ? 0 : v > max ? max : v;

    const spread = dither === 'ordered' ? strength * 255 / cubeRoot(count) : 0;
    const pattern = dither === 'atkinson' ? ATKINSON : FLOYD_STEINBERG;
    const diffuse = dither === 'floyd-steinberg' || dither === 'atkinson';
    const rows = diffuse ? [new Float32Array(width * 4), new Float32Array(width * 4), new Float32Array(width * 4)] : [];
    // without error diffusion the entry only depends on the pixel and its Bayer cell: remembered for the last such pair
    // that fell into each slot of a small hash table (cells + 1, 0 = empty)
    const keys = diffuse ? null : new Uint32Array(1 << 16), cells = diffuse ? null : new Uint8Array(1 << 16), found = diffuse ? null : new Uint16Array(1 << 16);

    for (let y = 0; y < height; y++) {
        const direction = y & 1 ? -1 : 1;
        const current = diffuse ? rows[y % 3] : null;
        for (let step = 0; step < width; step++) {
            const x = direction === 1 ? step : width - 1 - step;
            const p = (y * width + x) * 4;
            const a = rgba[p + 3];
            if (!a) {
                rgba[p] = rgba[p + 1] = rgba[p + 2] = 0;
                continue;
            }

            const solidPixel = a === 255 && solid.length > 0;
            let tr = rgba[p] * a / 255, tg = rgba[p + 1] * a / 255, tb = rgba[p + 2] * a / 255, ta = a;
            let entry: number;
            if (current) {
                const e = x * 4;
                ta = solidPixel ? 255 : clamp(ta + current[e + 3], 255);
                if (!solidPixel && ta < 1) ta = 1;
                tr = clamp(tr + current[e], ta);
                tg = clamp(tg + current[e + 1], ta);
                tb = clamp(tb + current[e + 2], ta);
                entry = (solidPixel ? findSolid : findVisible)(tr, tg, tb, ta);
            } else {
                const cell = spread ? (y & 3) * 4 + (x & 3) : 0;
                const value = (rgba[p] << 24 | rgba[p + 1] << 16 | rgba[p + 2] << 8 | a) >>> 0;
                const slot = Math.imul(value ^ Math.imul(cell + 1, 0x85ebca6b), 0x9e3779b1) >>> 16;
                if (keys![slot] === value && cells![slot] === cell + 1) entry = found![slot];
                else {
                    const offset = spread ? ((BAYER[cell] + 0.5) / 16 - 0.5) * spread : 0;
                    entry = (solidPixel ? findSolid : findVisible)(clamp(tr + offset, a), clamp(tg + offset, a), clamp(tb + offset, a), a);
                    keys![slot] = value;
                    cells![slot] = cell + 1;
                    found![slot] = entry;
                }
            }

            rgba[p] = palette[entry * 4];
            rgba[p + 1] = palette[entry * 4 + 1];
            rgba[p + 2] = palette[entry * 4 + 2];
            rgba[p + 3] = palette[entry * 4 + 3];

            if (current) {
                const er = tr - premultiplied[entry * 4], eg = tg - premultiplied[entry * 4 + 1], eb = tb - premultiplied[entry * 4 + 2];
                const ea = ta - premultiplied[entry * 4 + 3];
                const { dx, dy, w } = pattern;
                for (let k = 0; k < dx.length; k++) {
                    const tx = x + dx[k] * direction, ty = y + dy[k];
                    if (tx < 0 || tx >= width || ty >= height) continue;
                    const target = rows[ty % 3], t = tx * 4, s = w[k] * strength;
                    target[t] += er * s;
                    target[t + 1] += eg * s;
                    target[t + 2] += eb * s;
                    target[t + 3] += ea * s;
                }
            }
        }
        if (current) current.fill(0);
    }
}
