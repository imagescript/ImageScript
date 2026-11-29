const crypto = require('crypto');
const {Image} = require(process.env.IMAGESCRIPT ?? '..');

const panic = message => {
    console.error(message);
    process.exit(1);
};

// Ordered dithering writes the same pixels on every runtime: its offsets scale with the palette size's cube root, and
// Math.cbrt is rounded differently by JavaScriptCore (Bun) and V8 for some sizes, which changed GIFs of these palette
// sizes. Hashes made with Node; image.quantize() and encodeGIF share the code

const random = seed => () => (seed = Math.imul(seed, 1103515245) + 12345 >>> 0) / 2 ** 32;

// a gradient with strong noise (all operations exactly rounded everywhere); with Math.cbrt, palettes of 240 and 255
// colors came out different on Bun
const noisy = () => {
    const next = random(4), image = new Image(160, 160);
    for (let y = 0; y < 160; y++)
        for (let x = 0; x < 160; x++) image.bitmap.set([(x * 255 / 160 + next() * 120) | 0, (y * 255 / 160 + next() * 120) | 0, ((x + y) * 128 / 320 + 60 + next() * 120) | 0, 255], (y * 160 + x) * 4);
    return image;
};

const HASHES = {
    16: 'd4aace77a43435c2',
    64: '7b6413bc952bfdd2',
    200: '39bacb3e8d4091fa',
    240: 'e637d41c1087f650',
    255: '5188611ff65edbca',
};

(async () => {
    const sha = data => crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);
    const image = noisy(), got = {};
    for (const colors of [16, 64, 200, 240, 255])
        got[colors] = sha(Buffer.from((await Image.decode(await image.encodeGIF({colors, dither: 'ordered'}))).bitmap));
    if (process.env.PRINT_HASHES) console.log(JSON.stringify(got));
    for (const [colors, hash] of Object.entries(HASHES)) if (got[colors] !== hash) panic(`colors ${colors}: hash ${got[colors]}, not ${hash}`);
})();
