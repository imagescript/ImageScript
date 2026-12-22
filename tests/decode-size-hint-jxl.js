const fs = require('fs');
const {Image, Animation, Colors, decode} = require('..');

const panic = message => {
    console.error(message);
    process.exit(1);
};
const read = name => fs.readFileSync(`./tests/jxl/${name}.jxl`);
const hintOf = (full, scale) => ({width: Math.ceil(full.width / scale), height: Math.ceil(full.height / scale)});
const same = (a, b) => a.width === b.width && a.height === b.height && Buffer.from(a.bitmap).equals(Buffer.from(b.bitmap));

// the mean and largest difference of an image's samples to the averages of scale x scale ones of the full image
const difference = (image, full, scale) => {
    let sum = 0, max = 0;
    for (let y = 0; y < image.height; y++) {
        for (let x = 0; x < image.width; x++) {
            const x1 = Math.min(full.width, (x + 1) * scale), y1 = Math.min(full.height, (y + 1) * scale);
            for (let c = 0; c < 4; c++) {
                let total = 0;
                for (let v = y * scale; v < y1; v++) for (let u = x * scale; u < x1; u++) total += full.bitmap[4 * (v * full.width + u) + c];
                const d = Math.abs(total / ((x1 - x * scale) * (y1 - y * scale)) - image.bitmap[4 * (y * image.width + x) + c]);
                sum += d;
                max = Math.max(max, d);
            }
        }
    }
    return {mean: sum / image.bitmap.length, max};
};
// decodes at 1/2, 1/4 and 1/8, which have to be close to the full image's averages
const check = async (name, data, limits, options = {}) => {
    const full = await Image.decode(data, options);
    for (const [i, scale] of [2, 4, 8].entries()) {
        const hint = hintOf(full, scale), image = await Image.decode(data, {...options, sizeHint: hint});
        if (image.width !== hint.width || image.height !== hint.height) panic(`${name} at 1/${scale}: ${image.width}x${image.height}, expected ${hint.width}x${hint.height}`);
        const {mean, max} = difference(image, full, scale);
        if (mean > limits[i][0] || max > limits[i][1]) panic(`${name} at 1/${scale}: ${mean.toFixed(2)} on average and ${max.toFixed(0)} at most from the full image's averages`);
    }
};

// DecodeOptions.sizeHint: lossy JPEG XLs decoded straight to 1/2, 1/4 or 1/8 of their size
(async () => {
    // cjxl's files (small ones with much detail; [mean, max] at 1/2, 1/4 and 1/8): the filters, patches, chroma
    // subsampling, LF frames, passes, noise (left out), alpha, upsampled frames, an ICC profile's and a tone mapped color
    const small = [[2.6, 17], [1.9, 12], [1.4, 7]];
    const files = {
        lossy: small, container: small, 'custom-primaries': small, 'tone-mapping': small, 'lf-frame': small, progressive: small, noise: small, 'lossy-grey': small,
        'lossy-d4': [[2.7, 22], [2, 16], [2.9, 19]], 'lossy-alpha': [[0.4, 11], [0.5, 10], [0.7, 7]], patches: [[1.6, 40], [1.6, 36], [1.7, 14]],
        'jpeg-grey': [[0.4, 6], [0.4, 3], [0.4, 3]], jpeg: [[0.8, 27], [0.7, 18], [2.2, 22]], orientation: [[0.4, 3], [0.4, 3], [0.4, 3]],
        resampling: [[0.6, 16], [0.8, 9], [1.2, 7]], resampling8: [[0.4, 3], [0.4, 3], [0.5, 4]], 'alpha-premultiplied': [[0.3, 115], [0.4, 66], [0.5, 40]]
    };
    for (const [name, limits] of Object.entries(files)) await check(name, read(name), limits);

    // our encoder's (the largest differences are at edges between saturated colors: the averages are of XYB, not sRGB):
    // a smooth picture with edges, whose sides aren't multiples of 8, of large and small varblocks
    const picture = (width, height) => {
        const image = new Image(width, height);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const inside = (x % 240 - 120) ** 2 + (y % 200 - 100) ** 2 < 70 ** 2;
            image.setPixelAt(x, y, inside ? Colors.fromRGBA(220, 60 + (y >> 3 & 63), 40, 255) : Colors.fromRGBA(x * 255 / width, y * 255 / height, 128 + 60 * Math.sin(x / 19), 255));
        }
        return image;
    };
    const source = picture(701, 533);
    for (const quality of [95, 60]) await check(`picture, quality ${quality}`, await source.encodeJXL({quality}), [[0.5, 100], [0.6, 90], [0.8, 85]]);
    // (alpha larger than a group: at 1/8 the groups are read for it)
    for (let y = 0; y < 533; y++) for (let x = 0; x < 300; x++) source.bitmap[4 * (y * 701 + x) + 3] = Math.min(255, 40 + (x >> 1) + (y >> 3));
    await check('picture with alpha', await source.encodeJXL({quality: 90}), [[0.5, 90], [0.6, 80], [0.9, 85]]);

    // files that decode at their full size: lossless, lossy Modular, animations, several layers, and hints too large
    for (const name of ['lossless-e7', 'lossless-alpha', 'palette', 'grey16', 'lossy-modular', 'animation', 'animation-lossy', 'animation-spline', 'blendmodes', 'mul-no-extra-channels', 'cmyk'])
        if (!same(await Image.decode(read(name), {sizeHint: {width: 1}}), await Image.decode(read(name)))) panic(`${name} should decode at its full size`);
    const lossy = read('lossy'), full = await Image.decode(lossy);
    for (const sizeHint of [{width: 33}, {height: 25}, {width: 1000}, {width: 8, height: 25}, {}, undefined])
        if (!same(await Image.decode(lossy, {sizeHint}), full)) panic(`sizeHint ${JSON.stringify(sizeHint)}: not the full image`);
    for (const [sizeHint, width, height] of [[{width: 32}, 32, 24], [{width: 17}, 32, 24], [{height: 12}, 16, 12], [{width: 1}, 8, 6], [{width: 8, height: 7}, 16, 12]]) {
        const image = await Image.decode(lossy, {sizeHint});
        if (image.width !== width || image.height !== height) panic(`sizeHint ${JSON.stringify(sizeHint)}: ${image.width}x${image.height}, expected ${width}x${height}`);
    }

    // the hint is in the size the image shows at (orientation 6: 48x32 stored)
    const rotated = read('orientation');
    for (const [options, expected] of [[{}, '16x24'], [{applyOrientation: false}, '48x32']]) {
        const {width, height} = await Image.decode(rotated, {...options, sizeHint: {height: 24}});
        if (`${width}x${height}` !== expected) panic(`orientation 6, height 24, ${JSON.stringify(options)}: ${width}x${height}, expected ${expected}`);
    }

    // Animation.decode and decode() pass it on; an animation keeps its size
    const quarter = {sizeHint: {width: 16}}, image = await Image.decode(lossy, quarter);
    const animation = await Animation.decode(lossy, quarter);
    if (animation.width !== 16 || animation.length !== 1 || !same(animation.frames[0].image, image)) panic(`Animation.decode with a sizeHint: ${animation.width}x${animation.height}`);
    if (!same(await decode(lossy, quarter), image)) panic('decode() with a sizeHint');
    if ((await Animation.decode(read('animation-lossy'), {sizeHint: {width: 8}})).width !== 32) panic('an animation should decode at its full size');

    // maxPixels counts the full size
    const limited = await Image.decode(lossy, {sizeHint: {width: 1}, maxPixels: 64 * 48 - 1}).catch(e => e);
    if (!(limited instanceof RangeError)) panic(`maxPixels below the full size: ${limited}`);
    // cut off data throws, also where a scaled down image doesn't need the rest
    const several = await picture(701, 533).encodeJXL({quality: 90});
    for (const data of [lossy, several]) for (const width of [1, Math.ceil((await Image.decode(data)).width / 2)]) for (const cut of [100, data.length >> 1, data.length - 5]) {
        const error = await Image.decode(data.subarray(0, cut), {sizeHint: {width}}).then(() => null, e => e);
        if (!error || error instanceof TypeError) panic(`${cut} of ${data.length} bytes, width ${width}: ${error}`);
    }

    // a gain map is scaled down with the image
    const hdr = await Image.decode(fs.readFileSync('./tests/gainmap/multi-channel.jpg'));
    const hdrData = await hdr.encodeJXL({quality: 90}), fullHDR = await Image.decode(hdrData);
    const smallHDR = [await Image.decode(hdrData, {sizeHint: {width: Math.ceil(hdr.width / 4)}}), (await Animation.decode(hdrData, {sizeHint: {width: Math.ceil(hdr.width / 4)}})).frames[0].image];
    for (const {width, height, gainMap} of smallHDR) {
        if (!gainMap || width !== Math.ceil(hdr.width / 4)) panic(`the image with a gain map: ${width}x${height}, gain map ${gainMap}`);
        const expected = [width * fullHDR.gainMap.width / fullHDR.width, height * fullHDR.gainMap.height / fullHDR.height].map(v => Math.max(1, Math.round(v)));
        if (gainMap.width !== expected[0] || gainMap.height !== expected[1]) panic(`gain map of the image scaled down: ${gainMap.width}x${gainMap.height}, expected ${expected.join('x')}`);
    }

    // threads give the same pixels (with alpha: at 1/8 they read the groups too)
    const big = picture(2304, 2048);
    for (let i = 3; i < big.bitmap.length >> 1; i += 4) big.bitmap[i] = 128;
    const data = await big.encodeJXL({quality: 80, effort: 0});
    for (const scale of [2, 4, 8]) {
        const sizeHint = {width: 2304 / scale}, one = await Image.decode(data, {sizeHint, threads: 1}), four = await Image.decode(data, {sizeHint, threads: 4});
        if (one.width !== 2304 / scale || !same(one, four)) panic(`threads at 1/${scale}: different pixels`);
        if (typeof SharedArrayBuffer !== 'undefined' && four.bitmap.buffer instanceof SharedArrayBuffer) panic(`threads at 1/${scale}: the bitmap is in shared memory`);
    }
})();
