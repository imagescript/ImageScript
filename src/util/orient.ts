/**
 * Turns and mirrors 32-bit pixels as an Exif orientation (2-8) says: the output pixel (X, Y) is the source pixel at
 * `start + X * stepX + Y * stepY`. Mirrors keep the rows whole; the orientations that swap the sides (5-8) go through
 * the image in tiles, so the column-wise reads stay within the cache instead of touching a new cache line per pixel
 * @param src the source pixels, `width` by `height`
 * @param dst the output pixels: `height` by `width` for orientations 5-8, else `width` by `height`
 */
export function orientPixels(src: Uint32Array, width: number, height: number, orientation: number, dst: Uint32Array): void {
    const w = width, h = height;
    if (orientation === 2 || orientation === 3) {
        // each row reversed (and, for 3, the rows in reverse order)
        for (let Y = 0; Y < h; Y++) {
            const from = (orientation === 3 ? h - 1 - Y : Y) * w + w - 1, to = Y * w;
            for (let X = 0; X < w; X++) dst[to + X] = src[from - X];
        }
        return;
    }
    if (orientation === 4) {
        for (let Y = 0; Y < h; Y++) dst.set(src.subarray((h - 1 - Y) * w, (h - Y) * w), Y * w);
        return;
    }

    // 5-8: the output is h wide and w high; stepX moves down or up a source column, stepY along a source row
    let start: number, stepX: number, stepY: number;
    switch (orientation) {
        case 5: start = 0; stepX = w; stepY = 1; break; // transposed
        case 6: start = (h - 1) * w; stepX = -w; stepY = 1; break; // turned 90 degrees clockwise
        case 7: start = (h - 1) * w + w - 1; stepX = -w; stepY = -1; break; // transversed
        default: start = w - 1; stepX = w; stepY = -1; break; // 8, turned 90 degrees counterclockwise
    }
    const ow = h, oh = w, TILE = 32;
    for (let Y0 = 0; Y0 < oh; Y0 += TILE) {
        const Y1 = Math.min(oh, Y0 + TILE);
        for (let X0 = 0; X0 < ow; X0 += TILE) {
            const X1 = Math.min(ow, X0 + TILE);
            for (let Y = Y0; Y < Y1; Y++) {
                let s = start + X0 * stepX + Y * stepY;
                const row = Y * ow;
                for (let X = X0; X < X1; X++, s += stepX) dst[row + X] = src[s];
            }
        }
    }
}
