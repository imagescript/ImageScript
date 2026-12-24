const fs = require('fs').promises;
const {createHash} = require('crypto');
const {Image, Animation, ImageType} = require('..');
const {code, header, modular, frame, NOISE, PATCHES, SPLINES} = require('./util/jxl-stream.js');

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
    const place = (ref, size) => ({flags: PATCHES, features: w => code(w, 10, [1, ref, size - 1, 0, 0, 2, 0, 0, 0, 0])});
    await limited('a large reference', file(8, 8, frame(8, 8, {type: 2, crop: [1500, 1500]}), frame(8, 8, place(0, 8))), {maxPixels: 1000});
    await decodes('a crop within the limit', file(1, 1, frame(1, 1, {crop: [300, 300]})), {maxPixels: 90000});
    await decodes('a layer larger than the image, the limit being its size', file(64, 64, frame(64, 64, {crop: [80, 90]})), {maxPixels: 4096});
    await decodes('a large crop without a limit', file(1, 1, frame(1, 1, {crop: [300, 300]})), {maxPixels: Infinity});

    // extra channels: up to 256, which take no data
    const channels = n => Buffer.concat([header(200, 200, {extraChannels: n}), frame(200, 200, {extraChannels: n})]);
    await limited('256 extra channels', channels(256), {maxPixels: 1e6});
    await decodes('5 extra channels', channels(5), {maxPixels: 40000});
    await decodes('256 extra channels within the limit', channels(256));

    // frames that aren't shown
    // (each added to the one before)
    const hidden = frame(256, 256, {last: false, blend: 1}), last = frame(256, 256, {blend: 1});
    await limited('hidden frames', file(256, 256, ...repeat(40, hidden), last), {maxPixels: 65536 * 20});
    await limited('hidden frames of an animation', Buffer.concat([header(256, 256, {animation: true}), ...repeat(40, frame(256, 256, {last: false, blend: 1, animation: true})),
        frame(256, 256, {blend: 1, animation: true, duration: 1})]), {maxPixels: 65536 * 20}, Animation);
    await limited('tiny hidden frames', file(8, 8, ...repeat(1000, frame(8, 8, {last: false})), frame(8, 8)), {maxPixels: 100000});
    await limited('small layers of a large image', file(1000, 1000, ...repeat(100, frame(1000, 1000, {last: false, crop: [1, 1]})), frame(1000, 1000)), {maxPixels: 1e6});
    await limited('filtered hidden frames', file(256, 256, ...repeat(40, frame(256, 256, {last: false, blend: 1, filters: true})), last), {maxPixels: 65536 * 60});
    await decodes('10 layers, the limit being the image\'s size', file(256, 256, ...repeat(10, hidden), last), {maxPixels: 65536});

    // (frames with data take less of the limit, up to twice the limit in all: animations without durations are like these)
    const withData = (n, size) => file(256, 256, ...repeat(n, frame(256, 256, {last: false, blend: 1, global: w => modular(w).put(0, 8 * size)})), last);
    await decodes('hidden frames with data', withData(40, 100), {maxPixels: 65536 * 20});
    await limited('hidden frames with little data', withData(40, 10), {maxPixels: 65536 * 20});
    await limited('many hidden frames with data', withData(100, 100), {maxPixels: 65536 * 20});

    // frames that aren't shown and that nothing uses, like an animation's without a duration: not decoded
    const filled = (value, options) => frame(256, 256, {last: false, writeTree: w => code(code(w, 6, 0), 1, value), ...options});
    const pixels = async (name, frames, options) => createHash('sha1').update((await decodes(name, file(256, 256, ...frames), options)).bitmap).digest('hex');
    const replaced = filled(200, {filters: true}), end = filled(20, {last: true});
    if (await pixels('replaced frames', [...repeat(1000, replaced), end], {maxPixels: 65536 * 20}) !== await pixels('a frame', [end])) panic('replaced frames: other pixels');
    await limited('many replaced frames', file(8, 8, ...repeat(1e5, frame(8, 8, {last: false})), frame(8, 8)));
    // (used: blended onto, a few frames later, or by patches; not used: saved elsewhere, replaced by a reference frame)
    const add = filled(20, {last: true, blend: 1, source: 2}), other = filled(90, {save: 1}), saved = filled(60, {save: 2}), reference = filled(60, {type: 2, save: 2});
    const seen = await pixels('a blended frame', [saved, add]), alone = await pixels('a frame blended onto nothing', [add]);
    if (seen === alone) panic('a blended frame: not seen');
    if (await pixels('a frame blended onto later', [other, saved, other, other, add]) !== seen) panic('a frame blended onto later: other pixels');
    if (await pixels('a replaced frame before a blended one', [filled(90, {save: 2}), other, saved, add]) !== seen) panic('a replaced frame before a blended one: other pixels');
    if (await pixels('a frame saved elsewhere', [other, add]) !== alone) panic('a frame saved elsewhere: other pixels');
    const patchedLast = filled(20, {last: true, ...place(2, 256)}), withPatch = await pixels('a patch', [reference, patchedLast]);
    if (withPatch === await pixels('a frame', [end])) panic('a patch: not seen');
    if (await pixels('a patch of a later frame', [filled(90, {type: 2, save: 2}), reference, other, patchedLast]) !== withPatch) panic('a patch of a later frame: other pixels');
    await limited('frames that patches use', file(256, 256, ...repeat(40, Buffer.concat([reference, filled(20, {save: 2, ...place(2, 256)})])), end), {maxPixels: 65536 * 20});
    // (as cjxl writes frames with text: each with patches of a small reference of its own)
    const letters = [frame(256, 256, {type: 2, crop: [8, 8], save: 3}), filled(20, {filters: true, ...place(3, 8)})];
    await decodes('replaced frames with patches', file(256, 256, ...repeat(100, Buffer.concat(letters)), end), {maxPixels: 65536 * 20});
    // (the noise of a frame that isn't shown depends on how many there were before)
    const noisy = filled(20, {save: 2, flags: NOISE, features: w => { for (let i = 0; i < 8; i++) w.put(300, 10); }});
    if (await pixels('noise after replaced frames', [replaced, replaced, noisy, add]) !== '36529571c861dc7e70155a59a4e32f4f0edad9d9') panic('noise after replaced frames: other pixels');

    // shown frames larger than the image: their filters count too
    const shown = (width, height, n, options) => Buffer.concat([header(width, height, {animation: true}), ...repeat(n, frame(width, height, {animation: true, duration: 1, last: false, ...options}))]);
    await limited('filtered frames larger than the image', shown(1, 1, 15, {crop: [256, 256], filters: true}), {maxPixels: 65536 * 20}, Animation);
    await decodes('frames larger than the image', shown(1, 1, 15, {crop: [256, 256]}), {maxPixels: 65536 * 20}, Animation);
    await decodes('a filtered layer larger than the image, the limit being its size', file(64, 64, frame(64, 64, {crop: [80, 90], filters: true})), {maxPixels: 4096});
    // (at the image's size they don't: flat animations of low quality are like these)
    const filtered = await decodes('filtered frames', shown(256, 256, 40, {filters: true}), {maxPixels: 65536 * 40}, Animation);
    if (filtered.frames.length !== 40) panic(`filtered frames: ${filtered.frames.length} of 40`);

    // the filters, noise and upsampling: pixels of random samples, at sizes around those of the filters' tiles and thin ones
    const noise = w => { for (let i = 0; i < 8; i++) w.put(40 * i, 10); };
    const random = (width, height, {upsampling = 0, ...options}) => {
        let seed = 1;
        const samples = 3 * Math.ceil(width / 2 ** upsampling) * Math.ceil(height / 2 ** upsampling);
        return file(width, height, frame(width, height, {upsampling, ...options, writeTree: w => code(code(w, 6, 0), 1, {raw: 9}), global: w => {
            modular(w);
            // (the values 256 to 263: gray, about as different as what's filtered)
            for (let i = 0; i < samples; i++) w.put(2 * ((seed = Math.imul(seed, 1103515245) + 12345 >>> 0) >>> 29), 9);
        }}));
    };
    for (const [name, width, height, options, hash] of [
        ['filters', 300, 135, {filters: true}, 'fc4e2c804d4c'], ['filters', 131, 257, {filters: true}, '84d1f24c12a1'], ['filters', 129, 1, {filters: true}, 'edabc5746d31'],
        ['filters', 1, 140, {filters: true}, '2e47ed1cd14f'], ['filters', 2, 3, {filters: true}, '4554f4f3ecf5'], ['filters', 140, 4, {filters: true}, '907204513b07'],
        ['noise', 150, 20, {flags: NOISE, features: noise}, 'e54c8974e316'], ['noise', 1, 9, {flags: NOISE, features: noise}, 'f18519d74cfb'], ['noise', 3, 2, {flags: NOISE, features: noise}, '26d8211a6be1'],
        ['upsampling', 61, 35, {upsampling: 1}, 'ce125012d7f4'], ['upsampling', 61, 35, {upsampling: 2}, '8a5fabc68417'], ['upsampling', 61, 35, {upsampling: 3}, '4b8702894b61'],
    ]) {
        const {bitmap} = await decodes(name, random(width, height, options)), got = createHash('sha1').update(bitmap).digest('hex').slice(0, 12);
        if (got !== hash) panic(`${name} of ${width}x${height}: other pixels (${got})`);
    }

    // work these steps save: none of upsampling's kernels (which are NaN here) for what's flat, no differences for the
    // filter there, and few more for a row than for a square of as many pixels
    const {upsample} = await import('../dist/codecs/jxl/upsample.js'), {epf} = await import('../dist/codecs/jxl/filters.js');
    const flat = upsample(new Float32Array(64).fill(0.5), 8, 8, 8, {up8: Array(210).fill(NaN)}, 64, 64);
    if (!flat.every(v => v === 0.5)) panic('upsampling: kernels for a flat image');
    const differences = (width, height, value) => {
        const plane = Float32Array.from({length: width * height}, (_, i) => value(i)), {abs} = Math;
        let n = 0;
        Math.abs = v => { n++; return abs(v); };
        try {
            epf([plane, plane, plane], width, height, {iters: 3, channelScale: [40, 5, 3.5], pass0SigmaScale: 0.9, pass2SigmaScale: 6.5, borderSadMul: 2 / 3, sigmaForModular: 1}, null, 0);
        } finally {
            Math.abs = abs;
        }
        return n;
    };
    if (differences(300, 200, () => 0.5)) panic('filters: differences of a flat image');
    const row = differences(2 ** 14, 1, i => i % 7), square = differences(128, 128, i => i % 7);
    if (!square || row > 3.5 * square) panic(`filtering a row: ${row} differences, ${square} for a square`);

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
    const block = hf => frame(8, 8, {vardct: true, last: false, blend: 1, hf: w => code(hf(w), 7425, 0)});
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
