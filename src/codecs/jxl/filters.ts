/*!
 * JPEG XL's restoration filters on the color channels: Gaborish (a 3x3 convolution) and the edge-preserving filter
 * (up to 3 passes of weighted averages by local differences, per 8x8 block's sigma); ported from jxl-oxide
 * (crates/jxl-render/src/filter). Copyright (c) Wonwoo Choi, MIT License (see THIRD_PARTY_NOTICES.md)
 */
import { EPF } from './frame-header.ts';
import { mirror } from './upsample.ts';

/** Gaborish on 3 w x h channels: per channel the weights of the sides and corners */
export function gaborish(channels: Float32Array[], w: number, h: number, weights: number[]): Float32Array[] {
    const out = channels.map(() => new Float32Array(w * h));
    gaborishRows(channels, out, w, h, weights, 0, h);
    return out;
}

/** Gaborish of rows y0 to y1 (see gaborish) into out */
export function gaborishRows(channels: Float32Array[], outs: Float32Array[], w: number, h: number, weights: number[], y0: number, y1: number): void {
    channels.forEach((src, c) => {
        const w0 = weights[2 * c], w1 = weights[2 * c + 1], norm = 1 / (1 + 4 * w0 + 4 * w1);
        const out = outs[c];
        for (let y = y0; y < y1; y++) {
            const t = mirror(y - 1, h) * w, m = y * w, b = mirror(y + 1, h) * w;
            const at = (x: number, l: number, r: number): number =>
                (src[m + x] + (src[t + x] + src[b + x] + src[m + l] + src[m + r]) * w0 + (src[t + l] + src[t + r] + src[b + l] + src[b + r]) * w1) * norm;
            out[m] = at(0, mirror(-1, w), mirror(1, w));
            // (the columns between the edges: no mirroring; the left and center columns carried along, in the same order
            // of operations)
            let tl = src[t], tc = src[t + 1], ml = src[m], mc = src[m + 1], bl = src[b], bc = src[b + 1];
            for (let x = 1; x < w - 1; x++) {
                const tr = src[t + x + 1], mr = src[m + x + 1], br = src[b + x + 1];
                out[m + x] = (mc + (tc + bc + ml + mr) * w0 + (tl + tr + bl + br) * w1) * norm;
                tl = tc;
                tc = tr;
                ml = mc;
                mc = mr;
                bl = bc;
                bc = br;
            }
            if (w > 1) out[m + w - 1] = at(w - 1, w - 2, mirror(w, w));
        }
    });
}

/**
 * The weights of Gaborish on channels scaled down by scale (2 or 4), that weaken details about as much as weights do at
 * the full size: equal at half the highest frequency of the smaller size
 */
export function scaledGaborish(weights: number[], scale: number): number[] {
    return [0, 1, 2].flatMap(c => {
        const side = weights[2 * c], corner = weights[2 * c + 1];
        // (as if separable: 1 - a (1 - cos f) of a frequency f along a row or column)
        const a = (2 * side + 4 * corner) / (1 + 4 * side + 4 * corner) * (1 - Math.cos(Math.PI / (2 * scale))), w = a / 2 / (1 - a);
        return [w, w * w];
    });
}

// per pass: the displacements of the taps (each also negated), whether the distances are summed over a plus
const STEPS = [
    { u: [0, 1, 0, 2, 1, 0, 2, 0, 1, 1, -1, 1], plus: true },
    { u: [0, 1, 1, 0], plus: true },
    { u: [0, 1, 1, 0], plus: false }
];
// (filtered in tiles of STRIP rows and TILE columns, whose differences fit the cache)
const STRIP = 128, TILE = 128;

// columns from to to of a row of the weighted differences of 3 channels to a displacement (o: column 0's place in d; xs:
// the mirrored columns from -5)
function diffRow(i0: Float32Array, i1: Float32Array, i2: Float32Array, ry: number, ruy: number, xs: Int32Array, from: number, to: number, w: number, ux: number, d: Float64Array, o: number, s0: number, s1: number, s2: number): void {
    // (the columns whose samples need no mirroring: x and x + ux within the row)
    const lo = Math.max(from, 0, -ux), hi = Math.min(to, w, w - ux);
    for (let x = from; x < to; x++) {
        if (x === lo && lo < hi) {
            for (let a = ry + x, b = ruy + x + ux, k = o + x; x < hi; x++, a++, b++, k++) {
                d[k] = s0 * Math.abs(i0[b] - i0[a]) + s1 * Math.abs(i1[b] - i1[a]) + s2 * Math.abs(i2[b] - i2[a]);
            }
            if (x >= to) break;
        }
        const a = ry + xs[x + 5], b = ruy + xs[x + 5 + ux];
        d[o + x] = s0 * Math.abs(i0[b] - i0[a]) + s1 * Math.abs(i1[b] - i1[a]) + s2 * Math.abs(i2[b] - i2[a]);
    }
}

function plusRow(d: Float64Array, sum: Float64Array, from: number, to: number, pw: number): void {
    for (let k = from; k < to; k++) sum[k] = d[k] + d[k - 1] + d[k + 1] + d[k - pw] + d[k + pw];
}

// columns from to to of a row of a pass's output: per tap pair the distances at p (+u) and p - u (-u), p0 being column 0's;
// rows: the source rows of y - 2..y + 2
function outputRow(cur: Float32Array[], out: Float32Array[], y: number, w: number, from: number, to: number, sums: Float64Array[], p0: number, pw: number, u: number[], sumOff: Int32Array, srcOff: Int32Array,
    rows: Int32Array, xs: Int32Array, sigma: Float32Array | null, sigmaRow: number, sigmaModular: number, stepMul: number, borderMul: number): void {
    const [i0, i1, i2] = cur, [o0, o1, o2] = out, n = u.length / 2, yBorder = ((y + 1) & 6) === 0;
    // (rows 2 away from the edges: the taps without mirroring)
    const innerRow = rows[0] === (y - 2) * w && rows[4] === (y + 2) * w;
    const row = y * w;
    for (let x0 = from; x0 < to; x0 += 8) {
        const x1 = Math.min(x0 + 8, to);
        const sg = sigma ? sigma[sigmaRow + (x0 >> 3)] : sigmaModular;
        if (sg < 0.3) {
            o0.set(i0.subarray(row + x0, row + x1), row + x0);
            o1.set(i1.subarray(row + x0, row + x1), row + x0);
            o2.set(i2.subarray(row + x0, row + x1), row + x0);
            continue;
        }
        // (the block's columns 0 and 7, and its rows 0 and 7, are weighted by borderMul)
        const borderInvSigma = 6.6 * (Math.SQRT1_2 - 1) / sg * (stepMul * borderMul), innerInvSigma = 6.6 * (Math.SQRT1_2 - 1) / sg * stepMul;
        if (n === 2 && innerRow && x0 >= 2 && x1 <= w - 2) {
            // (the passes of 2 tap pairs, below and right, inside the frame: unrolled, the same order of operations)
            const sa = sums[0], sb = sums[1], soA = sumOff[0], soB = sumOff[1], toA = srcOff[0], toB = srcOff[1];
            for (let x = x0; x < x1; x++) {
                const i = row + x, p = p0 + x;
                const negInvSigma = yBorder || (x & 7) === 0 || (x & 7) === 7 ? borderInvSigma : innerInvSigma;
                let sumW = 1, sum0 = i0[i], sum1 = i1[i], sum2 = i2[i];
                let weight = 1 + sa[p] * negInvSigma;
                if (weight > 0) {
                    sumW += weight;
                    sum0 += weight * i0[i + toA];
                    sum1 += weight * i1[i + toA];
                    sum2 += weight * i2[i + toA];
                }
                weight = 1 + sa[p - soA] * negInvSigma;
                if (weight > 0) {
                    sumW += weight;
                    sum0 += weight * i0[i - toA];
                    sum1 += weight * i1[i - toA];
                    sum2 += weight * i2[i - toA];
                }
                weight = 1 + sb[p] * negInvSigma;
                if (weight > 0) {
                    sumW += weight;
                    sum0 += weight * i0[i + toB];
                    sum1 += weight * i1[i + toB];
                    sum2 += weight * i2[i + toB];
                }
                weight = 1 + sb[p - soB] * negInvSigma;
                if (weight > 0) {
                    sumW += weight;
                    sum0 += weight * i0[i - toB];
                    sum1 += weight * i1[i - toB];
                    sum2 += weight * i2[i - toB];
                }
                o0[i] = sum0 / sumW;
                o1[i] = sum1 / sumW;
                o2[i] = sum2 / sumW;
            }
            continue;
        }
        for (let x = x0; x < x1; x++) {
            const i = row + x;
            const negInvSigma = yBorder || (x & 7) === 0 || (x & 7) === 7 ? borderInvSigma : innerInvSigma;
            let sumW = 1, sum0 = i0[i], sum1 = i1[i], sum2 = i2[i];
            const p = p0 + x;
            if (innerRow && x >= 2 && x < w - 2) {
                for (let k = 0; k < n; k++) {
                    const sum = sums[k], so = sumOff[k], to = srcOff[k];
                    let weight = 1 + sum[p] * negInvSigma;
                    if (weight > 0) {
                        sumW += weight;
                        sum0 += weight * i0[i + to];
                        sum1 += weight * i1[i + to];
                        sum2 += weight * i2[i + to];
                    }
                    weight = 1 + sum[p - so] * negInvSigma;
                    if (weight > 0) {
                        sumW += weight;
                        sum0 += weight * i0[i - to];
                        sum1 += weight * i1[i - to];
                        sum2 += weight * i2[i - to];
                    }
                }
            } else {
                for (let k = 0; k < n; k++) {
                    const ux = u[2 * k], uy = u[2 * k + 1], sum = sums[k];
                    let weight = 1 + sum[p] * negInvSigma;
                    if (weight > 0) {
                        const t = rows[2 + uy] + xs[x + 5 + ux];
                        sumW += weight;
                        sum0 += weight * i0[t];
                        sum1 += weight * i1[t];
                        sum2 += weight * i2[t];
                    }
                    weight = 1 + sum[p - uy * pw - ux] * negInvSigma;
                    if (weight > 0) {
                        const t = rows[2 - uy] + xs[x + 5 - ux];
                        sumW += weight;
                        sum0 += weight * i0[t];
                        sum1 += weight * i1[t];
                        sum2 += weight * i2[t];
                    }
                }
            }
            o0[i] = sum0 / sumW;
            o1[i] = sum1 / sumW;
            o2[i] = sum2 / sumW;
        }
    }
}

/** The scratch buffers of EPF strips (of an image of a size) */
export interface EpfScratch {
    diffs: Float64Array[];
    sums: Float64Array[];
    xs: Int32Array;
    rows: Int32Array;
    /** per tap pair: the offsets of +u in the sums and in the image */
    sumOff: Int32Array;
    srcOff: Int32Array;
}

export function epfScratch(w: number, h: number): EpfScratch {
    // (the tiles' planes are padded by 3; xs: mirrored columns from -5)
    const size = (Math.min(w, TILE) + 6) * (Math.min(h, STRIP) + 6);
    const xs = new Int32Array(w + 10);
    for (let x = 0; x < xs.length; x++) xs[x] = mirror(x - 5, w);
    return { diffs: Array.from({ length: 6 }, () => new Float64Array(size)), sums: Array.from({ length: 6 }, () => new Float64Array(size)), xs, rows: new Int32Array(5), sumOff: new Int32Array(6), srcOff: new Int32Array(6) };
}

/** EPF's passes (indices into its steps) */
export const epfSteps = (e: EPF): number[] => e.iters === 3 ? [0, 1, 2] : e.iters === 2 ? [1, 2] : [1];

/** The number of strips EPF filters a height in, each separately (epfStrip) */
export const epfStrips = (h: number): number => Math.ceil(h / STRIP);

/**
 * The edge-preserving filter on 3 w x h channels
 * @param sigma the sigma of each 8x8 block (bw per row), or null for e.sigmaForModular everywhere
 */
export function epf(channels: Float32Array[], w: number, h: number, e: EPF, sigma: Float32Array | null, bw: number): Float32Array[] {
    let cur = channels;
    const scratch = epfScratch(w, h);
    for (const step of epfSteps(e)) {
        const out = [new Float32Array(w * h), new Float32Array(w * h), new Float32Array(w * h)];
        for (let strip = 0; strip < epfStrips(h); strip++) epfStrip(cur, out, w, h, e, sigma, bw, step, strip, scratch);
        cur = out;
    }
    return cur;
}

// whether a part of a plane (columns x0 to x1, rows y0 to y1) has the same value everywhere
function constant(p: Float32Array, w: number, x0: number, x1: number, y0: number, y1: number): boolean {
    const v = p[y0 * w + x0];
    for (let y = y0; y < y1; y++) for (let i = y * w + x0; i < y * w + x1; i++) if (p[i] !== v) return false;
    return true;
}

/** A strip of a pass of EPF (step: its index into the steps), of cur into out */
export function epfStrip(cur: Float32Array[], out: Float32Array[], w: number, h: number, e: EPF, sigma: Float32Array | null, bw: number, step: number, index: number, scratch: EpfScratch): void {
    const { diffs, xs, rows, sumOff, srcOff } = scratch;
    const { u, plus } = STEPS[step], n = u.length / 2, sums = plus ? scratch.sums : diffs;
    const stepMul = step === 0 ? e.pass0SigmaScale : step === 2 ? e.pass2SigmaScale : 1;
    const [s0, s1, s2] = e.channelScale;
    const [i0, i1, i2] = cur;
    const y0 = index * STRIP, y1 = Math.min(y0 + STRIP, h), strip = y1 - y0;
    for (let x0 = 0; x0 < w; x0 += TILE) {
        const x1 = Math.min(x0 + TILE, w), pw = x1 - x0 + 6;
        // (the averages of a value, taken from up to 3 pixels away, are that value)
        const xa = Math.max(0, x0 - 3), xb = Math.min(w, x1 + 3), ya = Math.max(0, y0 - 3), yb = Math.min(h, y1 + 3);
        if (constant(i0, w, xa, xb, ya, yb) && constant(i1, w, xa, xb, ya, yb) && constant(i2, w, xa, xb, ya, yb)) {
            for (let c = 0; c < 3; c++) for (let y = y0; y < y1; y++) out[c].fill(cur[c][y0 * w + x0], y * w + x0, y * w + x1);
            continue;
        }
        // the weighted differences to each displacement at q (padded: q + 3), summed over the plus around each p
        for (let k = 0; k < n; k++) {
            const ux = u[2 * k], uy = u[2 * k + 1], d = diffs[k], sum = sums[k];
            sumOff[k] = uy * pw + ux;
            srcOff[k] = uy * w + ux;
            // (the rows and columns of p - u and p, with those of the plus around them; mirrored rows repeat every 2 h)
            const around = plus ? 1 : 0, first = 3 - uy - around, end = strip + 3 + around, from = x0 - Math.max(ux, 0) - around, to = x1 + Math.max(-ux, 0) + around;
            for (let py = first; py < end; py++) {
                if (py - 2 * h >= first) d.copyWithin(py * pw, (py - 2 * h) * pw, (py - 2 * h + 1) * pw);
                else diffRow(i0, i1, i2, mirror(y0 + py - 3, h) * w, mirror(y0 + py - 3 + uy, h) * w, xs, from, to, w, ux, d, py * pw + 3 - x0, s0, s1, s2);
            }
            if (plus) for (let py = first + 1; py < end - 1; py++) plusRow(d, sum, py * pw + 3 - x0 + from + 1, py * pw + 3 - x0 + to - 1, pw);
        }
        for (let ry = 0; ry < strip; ry++) {
            const y = y0 + ry;
            for (let k = 0; k < 5; k++) rows[k] = mirror(y + k - 2, h) * w;
            outputRow(cur, out, y, w, x0, x1, sums, (ry + 3) * pw + 3 - x0, pw, u, sumOff, srcOff, rows, xs, sigma, (y >> 3) * bw, e.sigmaForModular, stepMul, e.borderSadMul);
        }
    }
}
