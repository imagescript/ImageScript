// encodeAVIF at effort 0, whose partitions are estimated from the source: files of at most so many bytes with at least
// so many dB. The photo, text, checks and waves were larger when all partitions were tried with fewer modes; the others
// are images an estimate can get wrong
const fs = require('fs').promises;
const {Image} = require('..');

const make = (width, height, color) => {
    const image = new Image(width, height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) image.bitmap.set([...color(x, y), 255], (y * width + x) * 4);
    return image;
};

const psnr = (a, b) => {
    let error = 0;
    for (let i = 0; i < a.bitmap.length; i++) error += (a.bitmap[i] - b.bitmap[i]) ** 2;
    return 10 * Math.log10(255 * 255 * 0.75 * a.bitmap.length / error);
};

(async () => {
    const photo = (await Image.decode(await fs.readFile('./tests/targets/external.png'))).resize(256, 256);
    const lines = ['Partitions are chosen from the source', 'image, then every block is coded once.', 'The quick brown fox jumps over the', 'lazy dog, 0123456789 times or so,', 'while (x < width) sum += a[x++] * 3;'];
    const text = new Image(272, 200).fill(0xffffffff);
    text.composite(await Image.renderText([...lines, ...lines].join('\n'), {font: await fs.readFile('./tests/fonts/sourcesans3 regular.otf'), size: 14, color: 0x000000ff}), {x: 5, y: 5});
    // (smooth, but with edges in the Paeth predictor's prediction)
    const wave = (t, period) => 0.5 + 0.5 * Math.cos(2 * Math.PI * t / period);
    const cases = [
        ['photo', photo, 11800, 37.6],
        ['text', text, 14000, 42],
        // (their colors differ more than their luma; coded best as palettes of large blocks)
        ['colored checks', make(192, 192, (x, y) => (x >> 3 ^ y >> 3) & 1 ? [200, 30, 30] : [30, 30, 200]), 1300, 50],
        ['stripes', make(192, 192, (x, y) => (x + y) % 40 < 20 ? [20, 20, 20] : [230, 230, 230]), 1600, 60],
        ['map', make(256, 256, (x, y) => (x * 3 + y) % 97 < 9 || (y * 2 - x + 600) % 71 < 7 ? [255, 255, 255] : (x >> 5) * 7 + (y >> 5) * 3 & 4 ? [242, 239, 233] : [205, 235, 176]), 4200, 44],
        ['waves', make(192, 192, (x, y) => new Array(3).fill(Math.round(25 + 200 * wave(x, 9) * wave(y, 28)))), 1950, 42]
    ];
    let failed = false;
    for (const [name, image, bytes, dB] of cases) {
        const avif = await image.encodeAVIF({effort: 0, threads: 1, metadata: {creationTime: 0}}), quality = psnr(image, await Image.decode(avif));
        if (avif.length <= bytes && quality >= dB) continue;
        console.error(`${name}: ${avif.length} bytes and ${quality.toFixed(2)} dB instead of at most ${bytes} and at least ${dB}`);
        failed = true;
    }
    if (failed) process.exit(1);
})();
