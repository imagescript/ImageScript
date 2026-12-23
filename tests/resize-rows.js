// resizing makes output rows that repeat only once: the result has to be the one of each row made on its own
(async () => {
    const {resample, BOX, TRIANGLE, CUBIC} = await import('../dist/util/resample.js');

    let seed = 1;
    const random = n => {
        seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
        const t = Math.imul(seed ^ seed >>> 12, 0x297a2d39);
        return ((t ^ t >>> 15) >>> 0) % n;
    };

    // rows in runs of up to 12 that are the same, but for a single pixel now and then
    const image = (width, height, opaque) => {
        const pixels = new Uint8ClampedArray(width * height * 4);
        for (let y = 0, run = 0; y < height; y++) {
            const row = pixels.subarray(y * width * 4, (y + 1) * width * 4);
            if (run-- > 0) {
                row.set(pixels.subarray((y - 1) * width * 4, y * width * 4));
                if (!random(8)) row[random(width) * 4 + random(3)] ^= 255;
            } else {
                for (let i = 0; i < row.length; i++) row[i] = opaque && i % 4 === 3 ? 255 : random(256);
                run = random(12);
            }
        }
        return pixels;
    };

    for (let k = 0; k < 400; k++) {
        const width = 1 + random(40), height = 1 + random(60), outWidth = random(3) ? 1 + random(60) : width, outHeight = 1 + random(120);
        const filter = [BOX, TRIANGLE, CUBIC][k % 3], fast = random(2) === 0, src = image(width, height, k % 2 === 0);
        // the whole image, or a part of it like for `cover`
        const region = {x: 0, y: 0, width: outWidth, height: outHeight};
        if (!random(3)) {
            region.x = random(outWidth);
            region.y = random(outHeight);
            region.width = 1 + random(outWidth - region.x);
            region.height = 1 + random(outHeight - region.y);
        }
        const size = region.width * 4, all = new Uint8ClampedArray(size * region.height), row = new Uint8ClampedArray(size);
        resample(src, width, height, outWidth, outHeight, filter, all, fast, region);
        for (let y = 0; y < region.height; y++) {
            resample(src, width, height, outWidth, outHeight, filter, row, fast, {...region, y: region.y + y, height: 1});
            const i = row.findIndex((v, j) => v !== all[y * size + j]);
            if (i >= 0) throw new Error(`${width}x${height} to ${outWidth}x${outHeight}, case ${k}, row ${y}, byte ${i}: ${all[y * size + i]} instead of ${row[i]}`);
        }
    }
})().catch(error => {
    console.error(error);
    process.exit(1);
});
