/*!
 * JPEG XL patches for the lossy encoder: text-like features of screenshots stored once in a reference frame and added
 * where they repeat, ported from libjxl (lib/jxl/enc_patch_dictionary.cc: FindTextLikePatches, FindBestPatchDictionary,
 * PatchDictionaryEncoder; enc_modular.cc: the XYB quantization of Modular frames). Copyright (c) the JPEG XL Project
 * Authors, BSD-3-Clause License (see THIRD_PARTY_NOTICES.md)
 */

import { BitWriter } from './bit-writer.ts';
import { Tokens, EntropyCode, packSigned } from './entropy-enc.ts';
import { MATree, TreeNode, channelTokens, streamHeader, PRED_GRADIENT, PROP_CHANNEL } from './modular-enc.ts';
import { u32 } from './headers-enc.ts';

// XYB: how patch pixels are quantized for comparing them, and how colors' differences are weighted
const DEQUANT = [0.01615, 0.08875, 0.1922], WEIGHTS = [30, 3, 1];
const PATCH_SIDE = 4, MAX_PATCH_SIZE = 32, DISTANCE_LIMIT = 50;
const SIMILAR = 0.8, VERY_SIMILAR = 0.03, HAS_SIMILAR = 0.03, MIN_PEAK = 2, HAS_SIMILAR_RADIUS = 2, MIN_MAX_PATCH_SIZE = 20;
/** the reference frame patches are saved in */
const REFERENCE = 3;

interface Candidate {
    w: number;
    h: number;
    /** the pixel of the planes with the background color of the first one */
    reference: number;
    positions: Array<[number, number]>;
}

/** Patches found in an image: its reference frame and the dictionary its frame adds them with */
export interface Patches {
    /** the reference frame: its header, TOC and section, byte aligned */
    frame: BitWriter;
    /** writes the dictionary (at the start of the frame's LfGlobal) */
    writeDictionary(w: BitWriter): void;
}

// a half precision float's bits, rounded to the nearest
function f16(v: number): number {
    const f = new Float32Array(1), u = new Uint32Array(f.buffer);
    f[0] = v;
    const x = u[0], sign = x >>> 16 & 0x8000, e = (x >>> 23 & 255) - 127 + 15;
    let m = x & 0x7fffff;
    if (e <= 0) return sign;
    if (e >= 31) return sign | 0x7bff;
    m += 0x1000;
    if (m & 0x800000) return e + 1 >= 31 ? sign | 0x7bff : sign | (e + 1) << 10;
    return sign | e << 10 | m >> 13;
}

function fromF16(bits: number): number {
    const e = bits >> 10 & 31, m = bits & 1023, s = bits & 0x8000 ? -1 : 1;
    return e === 0 ? s * m / 1024 / 16384 : s * (1 + m / 1024) * 2 ** (e - 15);
}

// a growing array: a copy of twice the length
const grown = (array: Int32Array): Int32Array => {
    const larger = new Int32Array(2 * array.length);
    larger.set(array);
    return larger;
};

/**
 * The 8-connected components of the pixels outside the background (isBackground 0) that span less than MAX_PATCH_SIZE
 * pixels in x and y, by their first pixels: calls found with the first one and the bounding box
 */
function smallComponents(isBackground: Uint8Array, width: number, height: number, found: (first: number, minX: number, maxX: number, minY: number, maxY: number) => void): void {
    // (runs of pixels in the rows: first pixel, the one after the last, label; the labels' unions, at roots their
    // bounding boxes)
    let runs: Int32Array = new Int32Array(3 << 12), parent: Int32Array = new Int32Array(1024), boxes: Int32Array = new Int32Array(4096);
    let numRuns = 0, count = 0;
    const find = (l: number): number => {
        while (parent[l] !== l) l = parent[l] = parent[parent[l]];
        return l;
    };
    const extend = (l: number, minX: number, maxX: number, minY: number, maxY: number): void => {
        const b = 4 * l;
        if (minX < boxes[b]) boxes[b] = minX;
        if (maxX > boxes[b + 1]) boxes[b + 1] = maxX;
        if (minY < boxes[b + 2]) boxes[b + 2] = minY;
        if (maxY > boxes[b + 3]) boxes[b + 3] = maxY;
    };
    for (let y = 0, above = 0; y < height; y++) {
        const row = isBackground.subarray(y * width, (y + 1) * width), up = (y - 1) * width, first = numRuns;
        for (let x = row.indexOf(0); x >= 0;) {
            const next = row.indexOf(1, x), end = next < 0 ? width : next;
            // (the runs of the row above that touch it, diagonally too: the last may touch the next run as well)
            while (above < first && runs[3 * above + 1] < up + x) above++;
            let l = -1;
            for (let k = above; k < first && runs[3 * k] <= up + end; k++) {
                const other = find(runs[3 * k + 2]);
                if (l < 0) l = other;
                else if (other !== l) {
                    const b = 4 * other;
                    parent[other] = l;
                    extend(l, boxes[b], boxes[b + 1], boxes[b + 2], boxes[b + 3]);
                }
            }
            if (l < 0) {
                if (count === parent.length) {
                    parent = grown(parent);
                    boxes = grown(boxes);
                }
                l = count++;
                parent[l] = l;
                boxes.set([x, end - 1, y, y], 4 * l);
            } else extend(l, x, end - 1, y, y);
            if (3 * numRuns === runs.length) runs = grown(runs);
            runs[3 * numRuns] = y * width + x;
            runs[3 * numRuns + 1] = y * width + end;
            runs[3 * numRuns++ + 2] = l;
            x = next < 0 ? -1 : row.indexOf(0, end);
        }
        above = first;
    }
    for (let k = 0; k < numRuns; k++) {
        const b = 4 * find(runs[3 * k + 2]);
        if (boxes[b + 1] - boxes[b] >= MAX_PATCH_SIZE || boxes[b + 3] - boxes[b + 2] >= MAX_PATCH_SIZE) continue;
        found(runs[3 * k], boxes[b], boxes[b + 1], boxes[b + 2], boxes[b + 3]);
        // (once per component)
        boxes[b + 1] = boxes[b] + MAX_PATCH_SIZE;
    }
}

/** libjxl's FindTextLikePatches: repeated small features on flat backgrounds of screenshot-like areas */
function candidates(planes: Float32Array[], stride: number, width: number, height: number, minFlat: number): Candidate[] {
    const [p0, p1, p2] = planes;
    // (the difference of two pixels' colors: up to a tolerance, weighted)
    const same = (i: number, j: number): boolean =>
        Math.abs(p0[i] - p0[j]) <= 1e-4 && Math.abs(p1[i] - p1[j]) <= 1e-4 && Math.abs(p2[i] - p2[j]) <= 1e-4;
    const similar = (i: number, j: number, threshold: number): boolean =>
        Math.abs(p0[i] - p0[j]) * WEIGHTS[0] + Math.abs(p1[i] - p1[j]) * WEIGHTS[1] + Math.abs(p2[i] - p2[j]) * WEIGHTS[2] <= threshold;

    // naturally aligned 4x4 squares of one color (1: up to the tolerance, 2: exactly)
    const fw = Math.floor(width / PATCH_SIDE), fh = Math.floor(height / PATCH_SIDE), sw = Math.ceil(width / PATCH_SIDE), sh = Math.ceil(height / PATCH_SIDE);
    const flat = new Uint8Array(sw * sh), screenshot = new Uint8Array(sw * sh);
    for (let by = 0; by < fh; by++) {
        for (let bx = 0; bx < fw; bx++) {
            const o = (by * stride + bx) * PATCH_SIDE;
            let kind = 2;
            for (let iy = 0; iy < PATCH_SIDE && kind; iy++) {
                for (let i = o + iy * stride, end = i + PATCH_SIDE; i < end; i++) {
                    if (p1[i] === p1[o] && p0[i] === p0[o] && p2[i] === p2[o]) continue;
                    kind = same(i, o) ? 1 : 0;
                    if (!kind) break;
                }
            }
            flat[by * sw + bx] = kind;
        }
    }
    // the ones with mostly the same color in the squares around them
    let areas = 0;
    for (let by = 0; by < fh; by++) {
        for (let bx = 0; bx < fw; bx++) {
            if (!flat[by * sw + bx]) continue;
            const o = (by * stride + bx) * PATCH_SIDE;
            let n = 0, nSame = 0;
            for (let cy = Math.max(by - 1, 0); cy <= by + 1 && cy < sh; cy++) {
                for (let cx = Math.max(bx - 1, 0); cx <= bx + 1 && cx < sw; cx++) {
                    const i = (cy * stride + cx) * PATCH_SIDE;
                    const w = Math.min(PATCH_SIDE, width - cx * PATCH_SIDE), h = Math.min(PATCH_SIDE, height - cy * PATCH_SIDE);
                    n += w * h;
                    if (flat[cy * sw + cx] === 2) nSame += same(i, o) ? w * h : 0;
                    else for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (same(i + y * stride + x, o)) nSame++;
                }
            }
            if (nSame * 8 < n * 7) continue;
            screenshot[by * sw + bx] = 1;
            areas++;
        }
    }
    if (!areas || areas < minFlat * fw * fh) return [];

    // the background: pixels similar enough to a screenshot-like area nearby, grown from the areas' borders (a pixel is
    // queued once: the first source that reaches it is the one libjxl's queue would take too); the pixel of the planes
    // each one has its color from
    const isBackground = new Uint8Array(width * height), source = new Int32Array(width * height);
    let queue: Int32Array = new Int32Array(1 << 14), queued = 0;
    for (let y = 0; y < fh * PATCH_SIDE; y++) {
        const by = Math.floor(y / PATCH_SIDE);
        for (let bx = 0; bx < fw; bx++) {
            if (!screenshot[by * sw + bx]) continue;
            // (inside of the areas nothing grows)
            let inside = true;
            for (let cy = Math.max(by - 1, 0); cy <= by + 1 && cy < sh; cy++) for (let cx = Math.max(bx - 1, 0); cx <= bx + 1 && cx < sw; cx++) if (!screenshot[cy * sw + cx]) inside = false;
            if (queued + PATCH_SIDE > queue.length) queue = grown(queue);
            for (let x = bx * PATCH_SIDE; x < (bx + 1) * PATCH_SIDE; x++) {
                isBackground[y * width + x] = 1;
                source[y * width + x] = y * stride + x;
                if (!inside) queue[queued++] = y * width + x;
            }
        }
    }
    // (the neighbors, column by column)
    const DX = [-1, -1, -1, 0, 0, 1, 1, 1], around = DX.map((dx, k) => dx + [-1, 0, 1, -1, 1, -1, 0, 1][k] * width);
    for (let q = 0; q < queued; q++) {
        const pixel = queue[q], cx = pixel % width, src = source[pixel], sy = Math.floor(src / stride), sx = src - sy * stride;
        const c0 = p0[src], c1 = p1[src], c2 = p2[src];
        if (queued + 8 > queue.length) queue = grown(queue);
        for (let k = 0; k < 8; k++) {
            const i = pixel + around[k], nx = cx + DX[k];
            if (i < 0 || i >= isBackground.length || isBackground[i] || nx < 0 || nx >= width) continue;
            const ny = (i - nx) / width, n = ny * stride + nx;
            if (Math.abs(nx - sx) + Math.abs(ny - sy) > DISTANCE_LIMIT) continue;
            if (Math.abs(c0 - p0[n]) * WEIGHTS[0] + Math.abs(c1 - p1[n]) * WEIGHTS[1] + Math.abs(c2 - p2[n]) * WEIGHTS[2] > SIMILAR) continue;
            isBackground[i] = 1;
            source[i] = src;
            queue[queued++] = i;
        }
    }

    // small connected components outside the background, bordered by one background color
    // (a stack of pixel indices, grown as needed: a pixel is pushed by each neighbor reaching it before it's visited)
    const visited = new Uint8Array(width * height), unique = new Map<string, Candidate>();
    const quantized = new Uint8Array(3 * MAX_PATCH_SIZE * MAX_PATCH_SIZE);
    let stack: Int32Array = new Int32Array(1024);
    smallComponents(isBackground, width, height, (first, minX, maxX, minY, maxY) => {
        stack[0] = first;
        let top = 1, reference = -1, allSimilar = true;
        while (top) {
            const pixel = stack[--top], cx = pixel % width;
            if (visited[pixel]) continue;
            visited[pixel] = 1;
            for (let k = 0; k < 8; k++) {
                const i = pixel + around[k], nx = cx + DX[k];
                if (i < 0 || i >= visited.length || visited[i] || nx < 0 || nx >= width) continue;
                if (!isBackground[i]) {
                    if (top === stack.length) stack = grown(stack);
                    stack[top++] = i;
                }
                else if (reference < 0) reference = source[i];
                else if (!similar(source[i], reference, VERY_SIMILAR)) allSimilar = false;
            }
        }
        if (reference < 0 || !allSimilar) return;
        let hasSimilar = false;
        for (let iy = Math.max(minY - HAS_SIMILAR_RADIUS, 0); iy < Math.min(maxY + HAS_SIMILAR_RADIUS + 1, height) && !hasSimilar; iy++)
            for (let ix = Math.max(minX - HAS_SIMILAR_RADIUS, 0); ix < Math.min(maxX + HAS_SIMILAR_RADIUS + 1, width); ix++)
                if (similar(reference, iy * stride + ix, HAS_SIMILAR)) { hasSimilar = true; break; }
        if (!hasSimilar) return;

        const w = maxX - minX + 1, h = maxY - minY + 1, size = w * h;
        // (the pixels minus the background color, quantized to int8 like libjxl's: what makes two patches the same)
        let peak = 0;
        for (let c = 0; c < 3; c++) {
            const p = planes[c], ref = p[reference];
            for (let i = 0; i < size; i++) {
                const q = Math.trunc(Math.fround(p[(minY + Math.floor(i / w)) * stride + minX + i % w] - ref) / DEQUANT[c]);
                quantized[c * size + i] = q;
                peak = Math.max(peak, Math.abs(q));
            }
        }
        if (peak < MIN_PEAK) return;
        const key = String.fromCharCode(w, h, ...quantized.subarray(0, 3 * size)), known = unique.get(key);
        if (known) known.positions.push([minX, minY]);
        else unique.set(key, { w, h, reference, positions: [[minX, minY]] });
    });

    // the ones occurring at least twice, unless all of them are tiny
    const repeated = [...unique.values()].filter(c => c.positions.length >= 2);
    if (!repeated.some(c => c.w * c.h >= MIN_MAX_PATCH_SIZE)) return [];
    return repeated;
}

/**
 * Finds the patches of an image (XYB planes), subtracts them (as they decode) from the planes, and encodes their
 * reference frame (Modular, its XYB quantized for the distance like libjxl's, lossless with the gradient predictor)
 * @param minFlat The share of flat, screenshot-like areas an image needs to be searched
 * @returns null without patches
 */
export function findPatches(planes: Float32Array[], stride: number, width: number, height: number, distance: number, numExtra: number, minFlat = 0): Patches | null {
    const info = candidates(planes, stride, width, height, minFlat);
    if (!info.length) return null;

    // bin packing: larger patches first, into the first free spot of a frame that grows until all fit
    info.sort((a, b) => b.w * b.h - a.w * a.h);
    let total = 0, maxW = 0, maxH = 0;
    for (const p of info) {
        total += p.w * p.h;
        maxW = Math.max(maxW, p.w);
        maxH = Math.max(maxH, p.h);
    }
    let refW = Math.max(maxW, Math.sqrt(total)), refH = Math.max(maxH, Math.sqrt(total));
    let spots: Array<[number, number]> = [], usedH: number;
    for (; ;) {
        refW = Math.floor(refW * 1.05 + 1);
        refH = Math.floor(refH * 1.05 + 1);
        // (the reference frame is a single Modular group)
        if (refW > 1024) return null;
        const occupied = new Uint8Array(refW * refH), starts = new Map<number, [number, number]>();
        spots = [];
        usedH = 0;
        let ok = true;
        for (const p of info) {
            // (from the last one of its size on: what was occupied before it still is)
            const size = p.h * 64 + p.w, start = starts.get(size) ?? [0, 0];
            let spot: [number, number] | null = null;
            for (let y0 = start[1]; y0 + p.h <= refH && !spot; y0++) {
                for (let x0 = y0 === start[1] ? start[0] : 0; x0 + p.w <= refW;) {
                    let blocked = -1;
                    for (let y = y0; y < y0 + p.h && blocked < 0; y++) for (let x = x0; x < x0 + p.w; x++) if (occupied[y * refW + x]) { blocked = x; break; }
                    if (blocked < 0) { spot = [x0, y0]; break; }
                    x0 = blocked + 1;
                }
            }
            if (!spot) { ok = false; break; }
            for (let y = spot[1]; y < spot[1] + p.h; y++) occupied.fill(1, y * refW + spot[0], y * refW + spot[0] + p.w);
            spots.push(spot);
            starts.set(size, spot);
            usedH = Math.max(usedH, spot[1] + p.h);
        }
        if (ok) break;
    }
    refH = usedH;

    // the reference frame's channels: Y, X and B - Y, quantized by libjxl's factors for the distance (through the LF
    // dequantization's half floats, so they decode to what is subtracted)
    const factors = [65536 / (1 + 23 * distance), 4096 / (1 + 14 * distance), 4096 / (1 + 14 * distance)];
    const lfBits = factors.map(f => f16(128 / f)), steps = lfBits.map(b => fromF16(b) / 128);
    const n = refW * refH, ints = [0, 1, 2].map(() => new Int32Array(n)), decoded = [0, 1, 2].map(() => new Float32Array(n));
    info.forEach((p, k) => {
        const [x0, y0] = spots[k];
        for (let y = 0; y < p.h; y++) {
            for (let x = 0; x < p.w; x++) {
                const i = (y0 + y) * refW + x0 + x, j = (p.positions[0][1] + y) * stride + p.positions[0][0] + x;
                for (let c = 0; c < 3; c++) ints[c][i] = Math.round(Math.fround(planes[c][j] - planes[c][p.reference]) / steps[c]);
                for (let c = 0; c < 3; c++) decoded[c][i] = Math.fround(ints[c][i] * steps[c]);
            }
        }
    });
    // (subtracted where they're added)
    info.forEach((p, k) => {
        const [x0, y0] = spots[k];
        for (const [px, py] of p.positions)
            for (let y = 0; y < p.h; y++) for (let x = 0; x < p.w; x++) for (let c = 0; c < 3; c++) planes[c][(py + y) * stride + px + x] -= decoded[c][(y0 + y) * refW + x0 + x];
    });

    // the reference frame: Modular, reference only, cropped to its size, saved before the color transform
    const frame = new BitWriter();
    frame.write(1, 0);
    frame.write(2, 2);
    frame.write(1, 1);
    frame.write(2, 0);
    frame.write(2, 0);
    for (let e = 0; e < numExtra; e++) frame.write(2, 0);
    frame.write(2, 3);
    frame.write(1, 1);
    const sizes: [number, number][] = [[8, 0], [11, 256], [14, 2304], [30, 18688]];
    u32(frame, refW, sizes);
    u32(frame, refH, sizes);
    frame.write(2, REFERENCE);
    frame.write(1, 1);
    // no name, the loop filter: no Gaborish or EPF; no extensions
    u32(frame, 0, [[0, 0], [4, 0], [5, 16], [10, 48]]);
    frame.write(1, 0);
    frame.write(1, 0);
    frame.write(2, 0);
    frame.write(2, 0);
    frame.write(2, 0);

    // its single section: LfGlobal with the LF dequantization, the global tree (a gradient leaf per channel) and the
    // image (Y, X, B - Y, empty extra channels)
    const section = new BitWriter();
    section.write(1, 0);
    for (const b of [lfBits[0], lfBits[1], lfBits[2]]) section.write(16, b);
    const channels = [ints[1], ints[0], ints[2].map((v, i) => v - ints[1][i])];
    for (let e = 0; e < numExtra; e++) channels.push(new Int32Array(n));
    let root: TreeNode = { predictor: PRED_GRADIENT };
    for (let c = channels.length - 2; c >= 0; c--) root = { property: PROP_CHANNEL, split: c, above: root, below: { predictor: PRED_GRADIENT } };
    const tree = new MATree(root), tokens = new Tokens();
    channels.forEach((data, c) => channelTokens(tokens, tree, data, refW, refH, c, 0));
    const code = new EntropyCode([tokens], tree.numLeaves);
    section.write(1, 1);
    tree.write(section);
    code.writeHeader(section);
    streamHeader(section);
    code.writeTokens(section, tokens);
    section.zeroPadToByte();
    frame.write(1, 0);
    frame.zeroPadToByte();
    u32(frame, section.length, [[10, 0], [14, 1024], [22, 17408], [30, 4211712]]);
    frame.zeroPadToByte();
    frame.append(section);

    // the dictionary: per patch its place in the reference frame and where it's added (kAdd for the color, kNone for
    // the extra channels)
    const dictionary = new Tokens();
    dictionary.push(0, info.length);
    info.forEach((p, k) => {
        dictionary.push(1, REFERENCE);
        dictionary.push(3, spots[k][0]);
        dictionary.push(3, spots[k][1]);
        dictionary.push(2, p.w - 1);
        dictionary.push(2, p.h - 1);
        dictionary.push(7, p.positions.length - 1);
        p.positions.forEach(([x, y], i) => {
            if (i) {
                dictionary.push(6, packSigned(x - p.positions[i - 1][0]));
                dictionary.push(6, packSigned(y - p.positions[i - 1][1]));
            } else {
                dictionary.push(4, x);
                dictionary.push(4, y);
            }
            dictionary.push(5, 2);
            for (let e = 0; e < numExtra; e++) dictionary.push(5, 0);
        });
    });
    const dictionaryCode = new EntropyCode([dictionary], 10);
    return {
        frame,
        writeDictionary: (w: BitWriter): void => {
            dictionaryCode.writeHeader(w);
            dictionaryCode.writeTokens(w, dictionary);
        },
    };
}
