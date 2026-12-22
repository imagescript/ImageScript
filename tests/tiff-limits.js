const {Image} = require('..');
const {deflateSync} = require('zlib');

// files that are small but ask a decoder for a lot of work or memory: each must be refused or decode quickly, and the
// unusual files that look similar must still decode
const panic = message => {
    console.error(message);
    process.exit(1);
};
// (Bun runs some of the decoders slower than Node, and everything is slower under coverage)
const slack = (process.versions.bun ? 3 : 1) * (process.env.NODE_V8_COVERAGE ? 5 : 1);

const run = async (name, decode, limit = 4000) => {
    const start = Date.now();
    let image = null, error = null;
    try { image = await decode(); } catch (err) { error = err; }
    const time = Date.now() - start;
    if (time > limit * slack) panic(`${name}: took ${time} ms`);
    return {image, error};
};
// decodes without an error, to an image of the size
const decodes = async (name, bytes, width, height, options) => {
    const {image, error} = await run(name, () => Image.decode(bytes, options));
    if (error) panic(`${name}: ${error.name}: ${error.message}`);
    if (image.width !== width || image.height !== height) panic(`${name}: decoded to ${image.width}x${image.height}`);
    return image;
};
// is refused: by a limit, or as damaged
const refused = async (name, bytes, type = 'RangeError', options = undefined, decode = Image.decode) => {
    const {error} = await run(name, () => decode(bytes, options));
    if (error?.name !== type) panic(`${name}: expected ${type}, got ${error ? `${error.name}: ${error.message}` : 'an image'}`);
};

const be = (v, n) => Array.from({length: n}, (_, i) => Math.floor(v / 2 ** (8 * (n - 1 - i))) % 256);
const le = (v, n) => be(v, n).reverse();
const cat = (...parts) => new Uint8Array(Buffer.concat(parts.map(p => Buffer.from(p))));
const gray = (width, height) => new Image(width, height).fill(0x808080ff);

// TIFF: a gray image whose strips (or tiles) all have the same data
const tiff = ({width, height, rows, tile, compression, data, counts = true}) => {
    const n = tile ? Math.ceil(width / tile[0]) * Math.ceil(height / tile[1]) : Math.ceil(height / rows);
    const body = Buffer.concat([Buffer.from(data), Buffer.alloc(data.length & 1)]);
    const list = v => n === 1 ? Buffer.alloc(0) : Buffer.from(new Uint8Array(Uint32Array.from({length: n}, () => v).buffer));
    const offsets = 8 + body.length, sizes = offsets + (n === 1 ? 0 : 4 * n), ifd = sizes + (n === 1 ? 0 : 4 * n);
    const tags = [
        [256, 4, 1, width], [257, 4, 1, height], [258, 3, 1, 8], [259, 3, 1, compression], [262, 3, 1, 1],
        ...tile ? [] : [[273, 4, n, n === 1 ? 8 : offsets]], [277, 3, 1, 1], ...tile ? [] : [[278, 4, 1, rows]],
        ...tile || !counts ? [] : [[279, 4, n, n === 1 ? data.length : sizes]],
        ...tile ? [[322, 4, 1, tile[0]], [323, 4, 1, tile[1]], [324, 4, n, n === 1 ? 8 : offsets], [325, 4, n, n === 1 ? data.length : sizes]] : []
    ];
    return cat([0x49, 0x49, 42, 0], le(ifd, 4), body, list(8), list(data.length), le(tags.length, 2),
        ...tags.map(([tag, type, count, value]) => [...le(tag, 2), ...le(type, 2), ...le(count, 4), ...le(value, 4)]), le(0, 4));
};
// 9-bit LZW codes, most significant bit first
const lzw = codes => {
    const out = Buffer.alloc(Math.ceil(codes.length * 9 / 8));
    codes.forEach((code, i) => { for (let b = 0; b < 9; b++) if (code >> 8 - b & 1) out[i * 9 + b >> 3] |= 128 >> (i * 9 + b & 7); });
    return out;
};

const tiffs = async () => {
    const jpeg = (width, height) => gray(width, height).encodeJPEG();

    // each strip's JPEG is a lot larger than the strip
    await refused('TIFF strips with large JPEGs', tiff({width: 8, height: 80, rows: 8, compression: 7, data: await jpeg(500, 500)}));
    // but it can be padded: to whole MCUs, the last strip to the size of the others, tiles past the image
    await decodes('TIFF with padded JPEG strips', tiff({width: 20, height: 25, rows: 10, compression: 7, data: await jpeg(32, 16)}), 20, 25);
    await decodes('TIFF with whole JPEG tiles', tiff({width: 20, height: 25, tile: [64, 64], compression: 7, data: await jpeg(64, 64)}), 20, 25);
    await decodes('TIFF with one JPEG', tiff({width: 20, height: 25, rows: 25, compression: 7, data: await jpeg(100, 100)}), 20, 25);

    // strips that share data which decodes to nothing: PackBits' no-operation, LZW's clear codes, bytes after the end of
    // the deflate stream
    const nothing = {32773: Buffer.alloc(60000, 128), 5: lzw(new Array(53000).fill(256)), 8: cat(deflateSync(Buffer.alloc(8)), Buffer.alloc(60000))};
    for (const [compression, data] of Object.entries(nothing)) {
        await refused(`TIFF strips sharing empty data (${compression})`, tiff({width: 1, height: 500, rows: 1, compression: +compression, data}));
        await decodes(`TIFF strip with empty data (${compression})`, tiff({width: 1, height: 2, rows: 1, compression: +compression, data}), 1, 2);
    }
    await refused('TIFF strips without sizes', tiff({width: 1, height: 500, rows: 1, compression: 8, data: nothing[8], counts: false}));
    // strips with more data than they need, none of them large
    await decodes('TIFF strips with too much data', tiff({width: 1, height: 40000, rows: 1, compression: 8, data: deflateSync(Buffer.alloc(8))}), 1, 40000);

    // blank tiles that share one block, which writers do, are fine
    const zeros = Buffer.alloc(256), blank = {1: zeros, 5: lzw([256, ...new Array(200).fill(0), 256, ...new Array(56).fill(0), 257]), 7: await jpeg(16, 16), 8: deflateSync(zeros), 32773: [129, 0, 129, 0]};
    for (const [compression, data] of Object.entries(blank)) {
        const image = await decodes(`TIFF with blank tiles (${compression})`, tiff({width: 1024, height: 1024, tile: [16, 16], compression: +compression, data}), 1024, 1024);
        const expected = compression === '7' ? 0x808080ff : 0x000000ff;
        for (const [x, y] of [[0, 0], [1000, 5], [1023, 1023]]) if (image.getPixelAt(x, y) !== expected) panic(`TIFF with blank tiles (${compression}): wrong pixel at ${x}, ${y}`);
    }
};

tiffs();
