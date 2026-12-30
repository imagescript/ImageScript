const fs = require('fs').promises;
const {Image} = require('..');
const samePixels = require('./util/pixels');
(async () => {
        const binary = await fs.readFile('./tests/targets/image.png');
        const image = await Image.decode(binary);
        image.resize({width: image.width / 4});

        const encoded = await image.encodePNG({compression: 1, metadata: {creationTime: 0, software: ''}});

        if (process.env.OVERWRITE_TEST)
                await fs.writeFile('./tests/targets/resize.png', encoded);

        const target = await fs.readFile('./tests/targets/resize.png');
        if (!await samePixels(target, encoded)) process.exit(1);

        // the resampling (with 8-bit rounding between its passes) stays within a step of the precise one for opaque images, transparent ones
        // within 2.5 steps where it shows (premultiplied, alpha within 2), bicubic resizing is left to the precise one
        const opaque = (await Image.decode(await fs.readFile('./bench/inputs/photo.jpg'))).crop(700, 300, 400, 300);
        const transparent = opaque.clone();
        for (let i = 0; i < transparent.bitmap.length; i += 4) transparent.bitmap[i + 3] = (i >> 2) % transparent.width * 255 / (transparent.width - 1);
        // only one translucent pixel in the middle, found by the vertical pass
        const spot = opaque.clone();
        spot.bitmap[(spot.height >> 1) * spot.width * 4 + 403] = 128;
        const sizes = [[0.5, 0.5], [1 / 3, 0.4], [2, 1.5], [1, 0.7]];
        const {resample, BOX, TRIANGLE, CUBIC} = await import('../dist/util/resample.js');
        for (const source of [opaque, transparent, spot])
                for (const mode of ['bilinear', 'area', 'bicubic'])
                        for (const [sx, sy] of sizes) {
                                const width = Math.round(source.width * sx), height = Math.round(source.height * sy);
                                const a = new Uint8ClampedArray(width * height * 4), b = source.clone().resize(width, height, {mode}).bitmap;
                                resample(source.bitmap, source.width, source.height, width, height, {bilinear: TRIANGLE, area: BOX, bicubic: CUBIC}[mode], a, false);
                                const limit = mode === 'bicubic' ? 0 : source === opaque ? 1 : 2.5;
                                let max = 0, differ = false;
                                for (let i = 0; i < a.length; i++) {
                                        if (a[i] === b[i]) continue;
                                        differ = true;
                                        const alpha = (i & 3) === 3, al = a[i | 3], bl = b[i | 3];
                                        max = Math.max(max, source === opaque || alpha ? Math.abs(a[i] - b[i]) : Math.abs(a[i] * al - b[i] * bl) / 255);
                                }
                                if (max > limit || mode !== 'bicubic' && sx === 0.5 && !differ) {
                                        console.error('resize vs the precise resampling', mode, sx, sy, source === opaque ? 'opaque' : source === spot ? 'spot' : 'transparent', max);
                                        process.exit(1);
                                }
                        }

        // the color of an opaque area stays the same next to transparent pixels, also where bicubic's alpha overshoots
        for (const [w, h, sw, sh] of [[2, 1, 8, 1], [1, 2, 1, 8], [2, 2, 9, 7]]) {
                const edge = new Image(w, h).fill((x, y) => x === w - 1 && y === h - 1 ? 0x6496c8ff : 0xe7164d00);
                const large = edge.resize(sw, sh, {mode: 'bicubic'}).bitmap;
                if (large[large.length - 1] !== 255) { console.error('bicubic edge: not opaque'); process.exit(1); }
                for (let i = 0; i < large.length; i += 4)
                        if (large[i + 3] > 40 && [100, 150, 200].some((v, k) => Math.abs(large[i + k] - v) > 3)) {
                                console.error(`bicubic edge ${w}x${h}: ${large.slice(i, i + 4)}`);
                                process.exit(1);
                        }
        }
})();
