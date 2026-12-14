const fs = require('fs');
const crypto = require('crypto');
const {Image, Animation, decode} = require('..');

const panic = message => {
    console.error(message);
    process.exit(1);
};
const read = name => fs.readFileSync(`./tests/jpegs/${name}`);
const throws = async (fn, type, pattern, what) => {
    let error;
    try { await fn(); } catch (e) { error = e; }
    if (!(error instanceof type) || !pattern.test(error.message)) panic(`${what}: expected a ${type.name} like ${pattern}, got ${error}`);
};

// DecodeOptions.sizeHint: JPEGs decoded straight to 1/2, 1/4 or 1/8 of their size
(async () => {
    // the pixels are libjpeg-turbo's: the sha1 of the RGB that djpeg -dct int -scale 1/N writes (libjpeg-turbo 2.1.5),
    // for every subsampling, progressive and restart fixture (the stored pixels, no orientation or profile)
    const djpeg = {
        'cmyk.jpg 1/2': '114x75 0d438b2d09c6f298c39bba2e1ad7c1b9d6187dd3',
        'cmyk.jpg 1/4': '57x38 f51b28f2895aad6bc2b355c61f5a80ef1371e63e',
        'cmyk.jpg 1/8': '29x19 b30a8c1334a0653338fdcac4f3ca244c9f0ed685',
        'exif-orientation-3.jpg 1/2': '24x16 d0d9b4d7e47ed040a741466b1104b894935346e0',
        'exif-orientation-3.jpg 1/4': '12x8 4701cf121f6ac00123276b615b934bd104314b78',
        'exif-orientation-3.jpg 1/8': '6x4 e0dab06f0980de715aa8fed406f922b60cff2f63',
        'exif-orientation-6.jpg 1/2': '24x16 d0d9b4d7e47ed040a741466b1104b894935346e0',
        'exif-orientation-6.jpg 1/4': '12x8 4701cf121f6ac00123276b615b934bd104314b78',
        'exif-orientation-6.jpg 1/8': '6x4 e0dab06f0980de715aa8fed406f922b60cff2f63',
        'exif-orientation-8.jpg 1/2': '24x16 d0d9b4d7e47ed040a741466b1104b894935346e0',
        'exif-orientation-8.jpg 1/4': '12x8 4701cf121f6ac00123276b615b934bd104314b78',
        'exif-orientation-8.jpg 1/8': '6x4 e0dab06f0980de715aa8fed406f922b60cff2f63',
        'fill-bytes.jpg 1/2': '114x75 d11aece3a5e9518b6f086dfaf97c1f2c39c7d8c8',
        'fill-bytes.jpg 1/4': '57x38 d4d83cad99b6d27c77444f7a39822f5887da2a2c',
        'fill-bytes.jpg 1/8': '29x19 778ea2725f8ae4c47e58ff1bffcbd4aadb913463',
        'gray-prog.jpg 1/2': '114x75 f329bdeec37b871c6d89995e0e791cd3ec53fd41',
        'gray-prog.jpg 1/4': '57x38 ab98a6a092108bb22ed9074b5f38eee2aeb61c8f',
        'gray-prog.jpg 1/8': '29x19 04f7f6743e7dc25d07de7382479a8e70e534f8a3',
        'orig-420-base.jpg 1/2': '114x75 d11aece3a5e9518b6f086dfaf97c1f2c39c7d8c8',
        'orig-420-base.jpg 1/4': '57x38 d4d83cad99b6d27c77444f7a39822f5887da2a2c',
        'orig-420-base.jpg 1/8': '29x19 778ea2725f8ae4c47e58ff1bffcbd4aadb913463',
        'orig-422-prog.jpg 1/2': '114x75 0f2a28df861e6ed46e3dd7f3c4035e597f370e05',
        'orig-422-prog.jpg 1/4': '57x38 919772b09a43735471008792e527e59f713ae062',
        'orig-422-prog.jpg 1/8': '29x19 cc9184e1623ca29f8382af28d14f6880131f6c90',
        'restart.jpg 1/2': '114x75 64f63dbb8171314299563156f640436023ffbfea',
        'restart.jpg 1/4': '57x38 3b920046dbb70d87fcec1d43a7d912757fa82993',
        'restart.jpg 1/8': '29x19 4dbaec39acbd41b706e634c4191b03b7f74e49b2',
        'rgb-keep.jpg 1/2': '114x75 55d2e4c0c70c458d239eb9bf20236b3564f59597',
        'rgb-keep.jpg 1/4': '57x38 1d7bd4449bf9892d0b1f80e3a2a4dac5520e9453',
        'rgb-keep.jpg 1/8': '29x19 425aaa92fb446f8d80731891f80a0892a776623f',
        'sub-411.jpg 1/2': '114x75 99319b33f951919dc6c4d35f3232b88d5354f1ab',
        'sub-411.jpg 1/4': '57x38 591071ebe913c2c0bee72aeaa43efcf6a6aab7ee',
        'sub-411.jpg 1/8': '29x19 b79dfe131d5ab64318f65602a542824e75818b38',
        'sub-440.jpg 1/2': '114x75 90bd74ab8e0d61fcb8d0a2048c294c9621591425',
        'sub-440.jpg 1/4': '57x38 8e628090bceeb036d16c1d001a080a667e90cd7a',
        'sub-440.jpg 1/8': '29x19 183e6aabcf6ecb13785e2585177e468a17390d58',
        'tiny-17x9-prog.jpg 1/2': '9x5 efb92a8358d8cb72bcc4d6e0e9a7cd923a604a4d',
        'tiny-17x9-prog.jpg 1/4': '5x3 27089e69f8e0934bff6c185b2b965c58d866e7b1',
        'tiny-17x9-prog.jpg 1/8': '3x2 2db378be4ca093d856ad58bbab63e71d27d4162d',
        'ycck.jpg 1/2': '114x75 b79752a60e9deee583ee24f1b162e3e7286df539',
        'ycck.jpg 1/4': '57x38 dd1e6fbba985c25f8a3aa20156c2976aa68905b4',
        'ycck.jpg 1/8': '29x19 7a19ad05d050a7b1291276622a735637a4bb4266'
    };
    for (const [key, expected] of Object.entries(djpeg)) {
        const [name, fraction] = key.split(' ');
        const scale = +fraction.slice(2);
        const data = read(name);
        const options = {applyOrientation: false, applyColorProfile: false};
        const full = await Image.decode(data, options);
        const image = await Image.decode(data, {...options, sizeHint: {width: Math.ceil(full.width / scale), height: Math.ceil(full.height / scale)}});
        const rgb = Buffer.alloc(image.width * image.height * 3);
        for (let i = 0; i < image.width * image.height; i++) rgb.set(image.bitmap.subarray(i * 4, i * 4 + 3), i * 3);
        const actual = `${image.width}x${image.height} ${crypto.createHash('sha1').update(rgb).digest('hex')}`;
        if (actual !== expected) panic(`${key}: ${actual}, djpeg ${expected}`);
    }

    // CMYK and YCCK (which djpeg doesn't write as RGB): close to the full image resized
    for (const name of ['cmyk.jpg', 'ycck.jpg']) {
        const full = await Image.decode(read(name));
        const image = await Image.decode(read(name), {sizeHint: {width: Math.ceil(full.width / 4)}});
        if (image.width !== Math.ceil(full.width / 4) || image.height !== Math.ceil(full.height / 4)) panic(`${name}: ${image.width}x${image.height} at 1/4 of ${full.width}x${full.height}`);
        const resized = full.clone().resize(image.width, image.height);
        let sum = 0;
        for (let i = 0; i < image.bitmap.length; i++) sum += Math.abs(image.bitmap[i] - resized.bitmap[i]);
        if (sum / image.bitmap.length > 6) panic(`${name}: scaled down differs from the resized image by ${(sum / image.bitmap.length).toFixed(2)} on average`);
    }

    // the scale: the smallest that is still at least as large as the hint, in the orientation the image shows in
    const photo = read('orig-420-base.jpg');
    const {width, height} = await Image.decode(photo);
    const size = async hint => {
        const image = await Image.decode(photo, {sizeHint: hint});
        return `${image.width}x${image.height}`;
    };
    const at = scale => `${Math.ceil(width / scale)}x${Math.ceil(height / scale)}`;
    const cases = [
        [{width: Math.ceil(width / 8)}, at(8)], [{width: Math.ceil(width / 8) + 1}, at(4)], [{height: Math.ceil(height / 4)}, at(4)],
        [{width: Math.ceil(width / 2), height: 1}, at(2)], [{width: 1, height: Math.ceil(height / 2) + 1}, at(1)], [{width: width * 2}, at(1)],
        [{width: 1, height: 1}, at(8)], [{}, at(1)], [{width: undefined}, at(1)], [{width: Math.ceil(width / 8) + 0.9}, at(8)]
    ];
    for (const [hint, expected] of cases) if (await size(hint) !== expected) panic(`sizeHint ${JSON.stringify(hint)}: ${await size(hint)}, expected ${expected}`);
    if (await size(undefined) !== at(1)) panic('without a sizeHint the full size');

    // orientation 6 turns the stored 48x32 into 32x48: the hint is in the shown size (the stored one without orientation)
    const rotated = read('exif-orientation-6.jpg');
    const stored = await Image.decode(rotated, {applyOrientation: false});
    if (stored.width !== 48 || stored.height !== 32) panic(`exif-orientation-6.jpg stored as ${stored.width}x${stored.height}`);
    const shown = await Image.decode(rotated, {sizeHint: {height: 24}});
    if (shown.width !== 16 || shown.height !== 24) panic(`orientation 6, sizeHint height 24: ${shown.width}x${shown.height}, expected 16x24 (1/2)`);
    const unrotated = await Image.decode(rotated, {sizeHint: {height: 24}, applyOrientation: false});
    if (unrotated.width !== 48 || unrotated.height !== 32) panic(`no orientation, sizeHint height 24: ${unrotated.width}x${unrotated.height}, expected 48x32`);
    // (the scaled down image is rotated like the full one)
    const full = (await Image.decode(rotated)).resize(16, 24);
    let diff = 0;
    for (let i = 0; i < full.bitmap.length; i++) diff += Math.abs(full.bitmap[i] - shown.bitmap[i]);
    if (diff / full.bitmap.length > 12) panic(`orientation 6 scaled down: ${(diff / full.bitmap.length).toFixed(2)} from the full image resized`);

    // Animation.decode and decode() pass it on; other formats decode at their full size
    const hint = {sizeHint: {width: Math.ceil(width / 4)}};
    const animation = await Animation.decode(photo, hint);
    if (animation.width !== Math.ceil(width / 4) || animation.frames[0].image.width !== Math.ceil(width / 4)) panic(`Animation.decode with a sizeHint: ${animation.width}x${animation.height}`);
    if ((await decode(photo, hint)).width !== Math.ceil(width / 4)) panic('decode() with a sizeHint');
    const png = await new Image(64, 48).fill(0x336699ff).encodePNG();
    const webp = await new Image(64, 48).fill(0x336699ff).encodeWebP();
    for (const data of [png, webp]) {
        const image = await Image.decode(data, {sizeHint: {width: 8}});
        if (image.width !== 64 || image.height !== 48) panic(`a ${data === png ? 'PNG' : 'WebP'} with a sizeHint: ${image.width}x${image.height}, expected its full size`);
    }

    // maxPixels counts the full size (what the decoder allocates for progressive JPEGs)
    await throws(() => Image.decode(photo, {sizeHint: {width: 1}, maxPixels: width * height - 1}), RangeError, /pixels/, 'maxPixels below the full size');

    // a gain map is scaled down with the image, as resize does
    const ultra = fs.readFileSync('./tests/gainmap/multi-channel.jpg');
    const fullHDR = await Image.decode(ultra);
    const smallHDR = await Image.decode(ultra, {sizeHint: {width: Math.ceil(fullHDR.width / 4)}});
    if (!fullHDR.gainMap || !smallHDR.gainMap) panic('the gain map JPEG should decode with its gain map');
    const expectedMap = [Math.round(smallHDR.width * fullHDR.gainMap.width / fullHDR.width), Math.round(smallHDR.height * fullHDR.gainMap.height / fullHDR.height)];
    if (smallHDR.gainMap.width !== Math.max(1, expectedMap[0]) || smallHDR.gainMap.height !== Math.max(1, expectedMap[1]))
        panic(`gain map of the image scaled down: ${smallHDR.gainMap.width}x${smallHDR.gainMap.height}, expected ${expectedMap.join('x')}`);

    // checked like the other options: a TypeError for what isn't a size, a RangeError for sizes below 1
    for (const [value, type, pattern] of [
        [400, TypeError, /sizeHint must be an object like \{ width: 400 \}, not 400/], [null, TypeError, /sizeHint must be an object/], [[400, 300], TypeError, /sizeHint must be an object/],
        ['400', TypeError, /sizeHint must be an object/], [{width: '400'}, TypeError, /sizeHint\.width must be a number/], [{height: 0}, RangeError, /sizeHint\.height must be 1-2147483647, not 0/],
        [{width: NaN}, RangeError, /sizeHint\.width/], [{width: -5}, RangeError, /sizeHint\.width/], [{width: Infinity}, RangeError, /sizeHint\.width/]
    ]) {
        await throws(() => Image.decode(photo, {sizeHint: value}), type, pattern, `Image.decode sizeHint ${JSON.stringify(value)}`);
        await throws(() => Animation.decode(photo, {sizeHint: value}), type, pattern, `Animation.decode sizeHint ${JSON.stringify(value)}`);
        // (checked for every format, not only those it applies to)
        await throws(() => Image.decode(png, {sizeHint: value}), type, pattern, `Image.decode of a PNG, sizeHint ${JSON.stringify(value)}`);
    }
})();
