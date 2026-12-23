/*!
 * The errors of CDEF strengths for the encoder's choice: what filtering with each (cdef.ts) would leave, computed for
 * all of them at once without writing the filtered planes
 */

import { Frame } from './decode.ts';
import { UV_DIR, DIRECTIONS, constrain, direction, directionVariance, floorLog2 } from './cdef.ts';

// strengths filtered together: 3 per table, their weighted taps in 10 bits each of an integer (the sums of 8 bit samples'
// taps are at most 192 either way)
interface Lanes {
    /** per strength: its lane, -1 if it leaves the block as it is or has no primary strength */
    of: Int32Array;
    /** the tables */
    count: number;
    /** per table: the primary taps (the near ones', then the far ones') by the difference plus 255 */
    primary: Int32Array;
    /** per table: 1 in each lane that has the secondary taps */
    secondary: Int32Array;
}

// the lanes of strengths (weaken: the primary strength used for luma), equal ones sharing one
function makeLanes(strengths: number[], damping: number, weaken: (primary: number) => number): Lanes {
    const distinct: number[] = [], of = Int32Array.from(strengths, s => {
        const key = weaken(s >> 2) * 2 + (s & 1), i = distinct.indexOf(key);
        if (!(s >> 2) || !key) return -1;
        return i < 0 ? distinct.push(key) - 1 : i;
    });
    const count = Math.ceil(distinct.length / 3), primary = new Int32Array(count * 1022), secondary = new Int32Array(count);
    distinct.forEach((key, lane) => {
        const pri = key >> 1, k = lane / 3 | 0, unit = 1 << lane % 3 * 10;
        const shift = pri ? Math.max(0, damping - floorLog2(pri)) : 0, near = pri & 1 ? 3 : 4, far = pri & 1 ? 3 : 2;
        for (let i = 0; i < 511; i++) {
            const v = constrain(i - 255, pri, shift) * unit;
            primary[k * 1022 + i] += near * v;
            primary[k * 1022 + 511 + i] += far * v;
        }
        if (key & 1) secondary[k] += unit;
    });
    return { of, count, primary, secondary };
}

// a block's samples: the differences to the primary taps plus 255 (4 per sample), the sum of the secondary taps, twice
// the difference to the source
const pri = new Int32Array(256), sec = new Int32Array(64), wanted = new Int32Array(64);
// how much the lanes change the squared error
const changes = new Int32Array(48);

const tap = (dir: number, k: number, stride: number): number => DIRECTIONS[(dir & 7) * 4 + k * 2] * stride + DIRECTIONS[(dir & 7) * 4 + k * 2 + 1];

// reads the secondary taps of the w x h block at o, all inside the frame
function readSecondary(s: Uint16Array, o: number, stride: number, w: number, h: number, dir: number, S: Int32Array): void {
    const s0 = tap(dir + 6, 0, stride), s1 = tap(dir + 6, 1, stride), s2 = tap(dir + 2, 0, stride), s3 = tap(dir + 2, 1, stride);
    for (let i = 0, n = 0; i < h; i++, o += stride - w) {
        for (let j = 0; j < w; j++, n++, o++) {
            const ox = 255 - s[o];
            let sum = 2 * (S[s[o + s0] + ox] + S[s[o - s0] + ox] + S[s[o + s2] + ox] + S[s[o - s2] + ox]) +
                S[s[o + s1] + ox] + S[s[o - s1] + ox] + S[s[o + s3] + ox] + S[s[o - s3] + ox];
            // the filter clamps to the range of the taps. With a secondary strength of 1, that only matters if all of
            // them differ by 1 the same way (the sum 24 of 16ths rounds to 2): a little less gives the clamped result
            if (sum === 12 || sum === -12) {
                const v = s[o] + sum / 12, p0 = tap(dir, 0, stride), p1 = tap(dir, 1, stride);
                if (s[o + p0] === v && s[o - p0] === v && s[o + p1] === v && s[o - p1] === v && s[o + s0] === v && s[o - s0] === v &&
                    s[o + s1] === v && s[o - s1] === v && s[o + s2] === v && s[o - s2] === v && s[o + s3] === v && s[o - s3] === v) sum -= sum / 12;
            }
            sec[n] = sum;
        }
    }
}

// reads the primary taps of the block
function readPrimary(s: Uint16Array, o: number, stride: number, w: number, h: number, dir: number): void {
    const p0 = tap(dir, 0, stride), p1 = tap(dir, 1, stride);
    for (let i = 0, n = 0; i < h; i++, o += stride - w) {
        for (let j = 0; j < w; j++, n += 4, o++) {
            const ox = 255 - s[o];
            pri[n] = s[o + p0] + ox;
            pri[n + 1] = s[o - p0] + ox;
            pri[n + 2] = s[o + p1] + ox;
            pri[n + 3] = s[o - p1] + ox;
        }
    }
}

// reads both of a block at the edges of the frame (its w x h samples inside the image; maxX x maxY: the frame's size):
// the taps outside don't count, like ones without a difference (then the clamping doesn't matter)
function readEdge(s: Uint16Array, x0: number, y0: number, stride: number, w: number, h: number, dir: number, S: Int32Array, maxX: number, maxY: number): void {
    for (let n = 0; n < w * h; n++) {
        const x = x0 + n % w, y = y0 + (n / w | 0), v = s[y * stride + x];
        let sum = 0, same = 0;
        for (let t = 0; t < 12; t++) {
            const d = (t < 4 ? dir : t < 8 ? dir + 6 : dir + 2) & 7, k = t >> 1 & 1, sign = t & 1 ? -1 : 1;
            const ty = y + sign * DIRECTIONS[d * 4 + k * 2], tx = x + sign * DIRECTIONS[d * 4 + k * 2 + 1];
            const diff = ty < 0 || tx < 0 || ty >= maxY || tx >= maxX ? 0 : s[ty * stride + tx] - v;
            if (t < 4) pri[4 * n + t] = diff + 255;
            else sum += (2 - k) * S[diff + 255];
            if (diff === 1 || diff === -1) same += diff;
        }
        // (clamped, see readSecondary)
        sec[n] = same === 12 || same === -12 ? sum - same / 12 : sum;
    }
}

// how much the lanes change the squared error of the block read (n samples)
function filterLanes(l: Lanes, n: number): void {
    const P = l.primary;
    for (let k = 0; k < l.count; k++) {
        const near = k * 1022, far = near + 511, secondary = l.secondary[k];
        let e0 = 0, e1 = 0, e2 = 0;
        for (let i = 0; i < n; i++) {
            // (512 added to each lane: none is negative)
            const sums = P[near + pri[4 * i]] + P[near + pri[4 * i + 1]] + P[far + pri[4 * i + 2]] + P[far + pri[4 * i + 3]] +
                Math.imul(sec[i], secondary) + 0x20080200 | 0;
            // rounded like in cdef.ts: (8 + sum - (sum < 0)) >> 4
            const u0 = sums & 1023, u1 = sums >> 10 & 1023, u2 = sums >> 20;
            const v0 = (u0 + 7 + (u0 >> 9) >> 4) - 32, v1 = (u1 + 7 + (u1 >> 9) >> 4) - 32, v2 = (u2 + 7 + (u2 >> 9) >> 4) - 32;
            // (v - d)² - d²
            const d = wanted[i];
            e0 = e0 + Math.imul(v0, v0 - d) | 0;
            e1 = e1 + Math.imul(v1, v1 - d) | 0;
            e2 = e2 + Math.imul(v2, v2 - d) | 0;
        }
        changes[3 * k] = e0;
        changes[3 * k + 1] = e1;
        changes[3 * k + 2] = e2;
    }
}

// the same for the secondary taps alone
function filterSecondary(n: number): number {
    let e = 0;
    for (let i = 0; i < n; i++) {
        const v = sec[i] + 8 - (sec[i] < 0 ? 1 : 0) >> 4;
        e += v * (v - wanted[i]);
    }
    return e;
}

/**
 * Adds to errors (per strength: luma's and chroma's per 64x64 block) how much filtering planes with each strength (used
 * for luma and chroma, its secondary one 0 or 1) changes the squared error to src, for the rows of 64x64 blocks first,
 * first + step, ... of an 8 bit frame
 */
export function cdefErrors(f: Frame, planes: Uint16Array[], src: Uint16Array[], strengths: number[], errors: Float64Array[][], first: number, step: number): void {
    if (strengths.some(s => (s & 3) > 1)) throw new Error('AV1: the search only knows secondary strengths of 0 and 1');
    const s4 = f.b4Stride, damping = f.hdr.cdef.damping, alone = strengths.indexOf(1);
    const secondaryTable = (shift: number): Int32Array => Int32Array.from({ length: 511 }, (_, i) => constrain(i - 255, 1, shift));
    const S = [secondaryTable(damping), secondaryTable(damping - 1)];
    // luma's lanes by the variance (it weakens the primary strength; 0 if there is none), chroma's
    const luma = Array.from({ length: 14 }, (_, v) => makeLanes(strengths, damping, p => v ? p * (3 + v) + 8 >> 4 : 0));
    const chroma = makeLanes(strengths, damping - 1, p => p);

    for (let r = 0; r < f.bh; r += 2) {
        if ((r >> 4) % step !== first) continue;
        for (let c = 0; c < f.bw; c += 2) {
            const idx = (r >> 4) * (s4 >> 4) + (c >> 4), b = r * s4 + c;
            if (f.cdefIdx[idx] === -1 || f.skip[b] && f.skip[b + s4] && f.skip[b + 1] && f.skip[b + s4 + 1]) continue;
            let yDir = -1, lumaLanes = luma[0];
            for (let p = 0; p < planes.length; p++) {
                const s = planes[p], sx = p ? f.ssx : 0, sy = p ? f.ssy : 0, stride = f.strides[p], maxX = f.bw * 4 >> sx, maxY = f.bh * 4 >> sy;
                const x0 = c * 4 >> sx, y0 = r * 4 >> sy, o = y0 * stride + x0;
                // (the samples of the image count, not those that fill up its last blocks)
                const w = Math.min(8 >> sx, (f.width + sx >> sx) - x0), h = Math.min(8 >> sy, (f.height + sy >> sy) - y0);
                const inside = x0 >= 2 && y0 >= 2 && x0 + (8 >> sx) + 2 <= maxX && y0 + (8 >> sy) + 2 <= maxY;
                if (inside && isFlat(s, o - 2 * stride - 2, stride, w + 4, h + 4)) continue;
                if (yDir < 0) {
                    yDir = direction(planes[0], r * 4 * f.strides[0] + c * 4, f.strides[0], 0);
                    if (directionVariance) lumaLanes = luma[1 + (directionVariance >> 6 ? Math.min(floorLog2(directionVariance >> 6), 12) : 0)];
                }
                for (let i = 0, n = 0; i < h; i++) for (let q = o + i * stride, end = q + w; q < end; q++) wanted[n++] = 2 * (src[p][q] - s[q]);

                const lanes = p ? chroma : lumaLanes, dir = p ? UV_DIR[f.ssx][f.ssy][yDir] : yDir, table = S[p ? 1 : 0], uv = p ? 1 : 0;
                if (lanes.count) {
                    if (inside) {
                        readPrimary(s, o, stride, w, h, dir);
                        readSecondary(s, o, stride, w, h, dir, table);
                    } else readEdge(s, x0, y0, stride, w, h, dir, table, maxX, maxY);
                    filterLanes(lanes, w * h);
                    for (let i = 0; i < strengths.length; i++) if (lanes.of[i] >= 0) errors[i][uv][idx] += changes[lanes.of[i]];
                }
                // (without a primary strength, the secondary taps are direction 0's)
                if (alone >= 0) {
                    if (dir || !lanes.count) {
                        if (inside) readSecondary(s, o, stride, w, h, 0, table);
                        else readEdge(s, x0, y0, stride, w, h, 0, table, maxX, maxY);
                    }
                    errors[alone][uv][idx] += filterSecondary(w * h);
                }
            }
        }
    }
}

// whether the w x h samples at o are the same (no strength changes a block whose taps are)
function isFlat(s: Uint16Array, o: number, stride: number, w: number, h: number): boolean {
    const v = s[o];
    for (let y = 0; y < h; y++, o += stride) for (let x = o; x < o + w; x++) if (s[x] !== v) return false;
    return true;
}
