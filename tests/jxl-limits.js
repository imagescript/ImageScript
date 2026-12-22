const fs = require('fs').promises;
const {Image, Animation, ImageType} = require('..');
const {code, header, modular, frame, PATCHES, SPLINES} = require('./util/jxl-stream.js');

// JPEG XLs against denial of service: small files that must decode (or throw a LimitError) quickly, within the pixel limit
const panic = message => {
    console.error(message);
    process.exit(1);
};

// (Bun's JavaScriptCore is slower than V8 here, coverage takes about ten times as long)
const slack = (process.versions.bun ? 3 : 1) * (process.env.NODE_V8_COVERAGE ? 10 : 1);
const timed = async (name, data, options = {}, type = Image) => {
    const start = Date.now();
    let error = null, image = null;
    try { image = await type.decode(data, options); } catch (err) { error = err; }
    const time = Date.now() - start;
    if (process.env.JXL_LIMITS_TIMES) console.log(name, time, error?.name ?? 'ok', data.length);
    if (time > 10000 * slack) panic(`${name}: took ${time} ms`);
    return {image, error};
};
const limited = async (name, data, options, type) => {
    const {error} = await timed(name, data, options, type);
    if (error?.name !== 'LimitError') panic(`${name}: expected a LimitError, got ${error}`);
};
const decodes = async (name, data, options, type) => {
    const {image, error} = await timed(name, data, options, type);
    if (error) panic(`${name}: ${error}`);
    return image;
};

const file = (width, height, ...frames) => Buffer.concat([header(width, height), ...frames]);
const repeat = (n, data) => Array(n).fill(data);

(async () => {
    // frames larger than the image: layers, references
    await limited('a large crop', file(1, 1, frame(1, 1, {crop: [1500, 1500]})), {maxPixels: 1000});
    await limited('a large reference', file(1, 1, frame(1, 1, {type: 2, crop: [1500, 1500]}), frame(1, 1)), {maxPixels: 1000});
    await decodes('a crop within the limit', file(1, 1, frame(1, 1, {crop: [300, 300]})), {maxPixels: 90000});
    await decodes('a layer larger than the image, the limit being its size', file(64, 64, frame(64, 64, {crop: [80, 90]})), {maxPixels: 4096});
    await decodes('a large crop without a limit', file(1, 1, frame(1, 1, {crop: [300, 300]})), {maxPixels: Infinity});

    // extra channels: up to 256, which take no data
    const channels = n => Buffer.concat([header(200, 200, {extraChannels: n}), frame(200, 200, {extraChannels: n})]);
    await limited('256 extra channels', channels(256), {maxPixels: 1e6});
    await decodes('5 extra channels', channels(5), {maxPixels: 40000});
    await decodes('256 extra channels within the limit', channels(256));

    // frames that aren't shown
    const hidden = frame(256, 256, {last: false}), last = frame(256, 256);
    await limited('hidden frames', file(256, 256, ...repeat(40, hidden), last), {maxPixels: 65536 * 20});
    await limited('hidden frames of an animation', Buffer.concat([header(256, 256, {animation: true}), ...repeat(40, frame(256, 256, {last: false, animation: true})),
        frame(256, 256, {animation: true, duration: 1})]), {maxPixels: 65536 * 20}, Animation);
    await limited('tiny hidden frames', file(8, 8, ...repeat(1000, frame(8, 8, {last: false})), frame(8, 8)), {maxPixels: 100000});
    await limited('small layers of a large image', file(1000, 1000, ...repeat(100, frame(1000, 1000, {last: false, crop: [1, 1]})), frame(1000, 1000)), {maxPixels: 1e6});
    await limited('filtered hidden frames', file(256, 256, ...repeat(40, frame(256, 256, {last: false, filters: true})), last), {maxPixels: 65536 * 60});
    await decodes('10 layers, the limit being the image\'s size', file(256, 256, ...repeat(10, hidden), last), {maxPixels: 65536});

    // splines: long ones outside the frame, wide ones, many
    const splines = (n, points, delta, coefficient, start, bits = 0) => w => {
        code(w, 6, [0, start, n - 1, points, delta, coefficient]);
        if (bits) w.put(0, 2 * points * bits);
    };
    const splined = (size, ...args) => file(size, size, frame(size, size, {flags: SPLINES, features: splines(...args)}));
    await limited('a long spline', splined(8, 1, 2, {raw: 23}, 0, 0, 23));
    await limited('wide splines', splined(256, 60, 60, 6, 3000, 200));
    await limited('many splines', splined(512, 32000, 1, 2, 1, 4));
    await decodes('a few splines', splined(64, 3, 5, 2, 2, 20));

    // patches: each place can cover the frame
    const patched = (size, patch, count) => file(size, size, frame(size, size, {type: 2}),
        frame(size, size, {flags: PATCHES, features: w => code(w, 10, [1, 0, patch - 1, 0, 0, 2, 0, count - 1, 0, 0])}));
    await limited('patches of the frame\'s size', patched(512, 512, 16000));
    await decodes('small patches', patched(512, 8, 16000));

    // transforms (up to 512, each of the whole image), palettes (up to 137000 colors, whatever the image's size)
    const transformed = (size, n, write) => file(size, size, frame(size, size, {global: w => modular(w, n, write)}));
    const palette = colors => (w, i) => {
        w.u32(1);
        if (i < 8) w.u32(0, i, 3);
        else if (i < 72) w.u32(1, i - 8, 6);
        else w.u32(2, i - 72, 10);
        w.u32(0).u32(3, colors, 16).u32(1, 0, 8).put(6, 4);
    };
    await limited('color transforms', transformed(1024, 256, w => w.u32(0).u32(0, 0, 3).u32(0)));
    await limited('color transforms of groups', file(512, 512, frame(512, 512, {shift: 0, group: w => modular(w, 256, w => w.u32(0).u32(0, 0, 3).u32(0))})));
    await limited('palettes', transformed(8, 256, palette(65535)));
    await decodes('8 color transforms', transformed(256, 8, w => w.u32(0).u32(0, 0, 3).u32(0)));
    await decodes('a palette', transformed(8, 1, palette(0)));

    // an ICC profile that takes no data
    const icc = Buffer.concat([header(8, 8, {icc: 2 ** 28}), frame(8, 8)]), start = Date.now();
    await limited('a large ICC profile', icc);
    if (await Promise.resolve().then(() => ImageType.info(icc)).then(() => true, () => false)) panic('info: a large ICC profile');
    if (Date.now() - start > 10000 * slack) panic('info: a large ICC profile took too long');

    // tables of VarDCT frames of a single block: coefficient orders, dequantization matrices
    const block = hf => frame(8, 8, {vardct: true, last: false, hf: w => code(hf(w), 7425, 0)});
    await limited('coefficient orders', file(8, 8, ...repeat(60, block(w => code(w.bool(1).u32(3, 1 << 11, 13), 8, 32000))), frame(8, 8)));
    await limited('dequantization matrices', file(8, 8, ...repeat(60, block(w => {
        w.bool(0);
        for (let i = 0; i < 17; i++) {
            w.put(6, 3).put(0, 4);
            for (let c = 0; c < 3; c++) w.f16(64);
        }
        return w.u32(2);
    })), frame(8, 8)));

    // MA trees: 2047 steps for every sample, and many nodes for small groups
    await limited('a deep tree', file(1024, 1024, frame(1024, 1024, {writeTree: w => {
        code(w, 6, [{raw: 12}, {two: [0, 3]}, 0, 0, 0, 0]);
        for (let i = 0; i < 2047; i++) w.put(i ? 2 : 1, i ? 2 : 1).put(4094 - 2 * i, 12);
        code(w.put(0, 2), 2048, 0);
    }})));
    await decodes('a large tree', file(1024, 1024, frame(1024, 1024, {shift: 0, writeTree: w => {
        code(w, 6, [0, {two: [0, 1], raw: 5}, 0, 0, 0, 0]);
        for (let level = 0; level < 15; level++) for (let i = 0; i < 2 ** level; i++) w.put(1, 1).put(level, 5);
        code(w.put(0, 2 ** 15), 2 ** 15, 0);
    }})));

    // real files decode with a limit of just their size: patches, splines, LF frames, layers
    for (const name of (await fs.readdir('./tests/jxl')).filter(f => f.endsWith('.jxl'))) {
        const data = await fs.readFile(`./tests/jxl/${name}`), {width, height} = ImageType.info(data);
        await Image.decode(data, {maxPixels: width * height}).catch(err => panic(`${name}: ${err}`));
    }
})();
