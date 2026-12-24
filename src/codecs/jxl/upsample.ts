/*!
 * JPEG XL's non-separable upsampling (2x, 4x, 8x: 5x5 kernels per output position, clamped to the neighborhood),
 * ported from jxl-oxide (crates/jxl-render/src/features/upsampling.rs). Copyright (c) Wonwoo Choi, MIT License (see
 * THIRD_PARTY_NOTICES.md)
 */
import { ImageHeader } from './headers.ts';

/** index into 0..len with mirrored edges (-1 is 0, len is len - 1) */
export function mirror(i: number, len: number): number {
    for (; ;) {
        if (i < 0) i = -i - 1;
        else if (i >= len) i = 2 * len - i - 1;
        else return i;
    }
}

/** Upsamples a w x h plane by a factor (2, 4, 8), cropped to outW x outH */
export function upsample(src: Float32Array, w: number, h: number, factor: number, image: ImageHeader, outW: number, outH: number): Float32Array {
    const weights = factor === 2 ? image.up2 : factor === 4 ? image.up4 : image.up8;
    const half = factor / 2;
    // the kernels of the top left quarter (the others are mirrored): kernel (my, mx) at [(my * half + mx) * 25]
    const kernels = new Float32Array(half * half * 25);
    let k = 0;
    for (let y = 0; y < 5 * half; y++) {
        for (let x = y; x < 5 * half; x++) {
            const v = weights[k++];
            kernels[(Math.floor(y / 5) * half + Math.floor(x / 5)) * 25 + (y % 5) * 5 + x % 5] = v;
            kernels[(Math.floor(x / 5) * half + Math.floor(y / 5)) * 25 + (x % 5) * 5 + y % 5] = v;
        }
    }
    // padded by 2 on each side
    const pw = w + 4, padded = new Float32Array(pw * (h + 4));
    for (let y = 0; y < h + 4; y++) {
        const sy = mirror(y - 2, h);
        for (let x = 0; x < pw; x++) padded[y * pw + x] = src[sy * w + mirror(x - 2, w)];
    }
    // the kernels of all positions, in the order of the samples
    const full = new Float32Array(factor * factor * 25);
    for (let fy = 0, o = 0; fy < factor; fy++) for (let fx = 0; fx < factor; fx++) {
        const kernel = (Math.min(fy, factor - fy - 1) * half + Math.min(fx, factor - fx - 1)) * 25;
        for (let iy = 0; iy < 5; iy++) for (let ix = 0; ix < 5; ix++) full[o++] = kernels[kernel + (fy >= half ? 4 - iy : iy) * 5 + (fx >= half ? 4 - ix : ix)];
    }
    const out = new Float32Array(outW * outH);
    // (by sample: its neighborhood, then the pixels it becomes)
    for (let ry = 0, y0 = 0; y0 < outH; ry++, y0 += factor) {
        const y1 = Math.min(y0 + factor, outH), a = ry * pw, b = a + pw, c = b + pw, d = c + pw, e = d + pw;
        for (let rx = 0, x0 = 0; x0 < outW; rx++, x0 += factor) {
            const x1 = Math.min(x0 + factor, outW);
            const v0 = padded[a + rx], v1 = padded[a + rx + 1], v2 = padded[a + rx + 2], v3 = padded[a + rx + 3], v4 = padded[a + rx + 4];
            const v5 = padded[b + rx], v6 = padded[b + rx + 1], v7 = padded[b + rx + 2], v8 = padded[b + rx + 3], v9 = padded[b + rx + 4];
            const v10 = padded[c + rx], v11 = padded[c + rx + 1], v12 = padded[c + rx + 2], v13 = padded[c + rx + 3], v14 = padded[c + rx + 4];
            const v15 = padded[d + rx], v16 = padded[d + rx + 1], v17 = padded[d + rx + 2], v18 = padded[d + rx + 3], v19 = padded[d + rx + 4];
            const v20 = padded[e + rx], v21 = padded[e + rx + 1], v22 = padded[e + rx + 2], v23 = padded[e + rx + 3], v24 = padded[e + rx + 4];
            let min = Infinity, max = -Infinity, total = 0;
            for (let row = a + rx, iy = 0; iy < 5; iy++, row += pw) for (let i = row; i < row + 5; i++) {
                const v = padded[i];
                if (v < min) min = v;
                if (v > max) max = v;
                total += v;
            }
            // (all the same: so are the pixels, which are clamped to them; unless one is NaN or infinite)
            if (min === max && Number.isFinite(total)) {
                for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) out[y * outW + x] = min;
                continue;
            }
            for (let y = y0; y < y1; y++) {
                for (let x = x0, k = (y - y0) * factor * 25; x < x1; x++, k += 25) {
                    const sum = full[k] * v0 + full[k + 1] * v1 + full[k + 2] * v2 + full[k + 3] * v3 + full[k + 4] * v4
                        + full[k + 5] * v5 + full[k + 6] * v6 + full[k + 7] * v7 + full[k + 8] * v8 + full[k + 9] * v9
                        + full[k + 10] * v10 + full[k + 11] * v11 + full[k + 12] * v12 + full[k + 13] * v13 + full[k + 14] * v14
                        + full[k + 15] * v15 + full[k + 16] * v16 + full[k + 17] * v17 + full[k + 18] * v18 + full[k + 19] * v19
                        + full[k + 20] * v20 + full[k + 21] * v21 + full[k + 22] * v22 + full[k + 23] * v23 + full[k + 24] * v24;
                    out[y * outW + x] = min > max ? NaN : sum < min ? min : sum > max ? max : sum;
                }
            }
        }
    }
    return out;
}

/** Scales a w x h plane down by a factor: the averages of factor x factor samples (of fewer at the right and bottom edges) */
export function downsample(src: Float32Array, w: number, h: number, factor: number): Float32Array {
    const outW = Math.ceil(w / factor), out = new Float32Array(outW * Math.ceil(h / factor));
    for (let y0 = 0, o = 0; y0 < h; y0 += factor) {
        const y1 = Math.min(y0 + factor, h);
        for (let x0 = 0; x0 < w; x0 += factor, o++) {
            const x1 = Math.min(x0 + factor, w);
            let sum = 0;
            for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += src[y * w + x];
            out[o] = sum / ((y1 - y0) * (x1 - x0));
        }
    }
    return out;
}
