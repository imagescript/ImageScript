const {Image, Animation, ImageType} = require('..');
const {readFileSync} = require('fs');
const {deflateSync, crc32} = require('zlib');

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
    if (process.env.LIMIT_TIMES) console.log(name, time);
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
const refused = async (name, bytes, type = 'LimitError', options = undefined, decode = Image.decode) => {
    const {error} = await run(name, () => decode(bytes, options));
    if (error?.name !== type) panic(`${name}: expected ${type}, got ${error ? `${error.name}: ${error.message}` : 'an image'}`);
};

const be = (v, n) => Array.from({length: n}, (_, i) => Math.floor(v / 2 ** (8 * (n - 1 - i))) % 256);
const le = (v, n) => be(v, n).reverse();
const text = s => Buffer.from(s, 'latin1');
const cat = (...parts) => new Uint8Array(Buffer.concat(parts.map(p => Buffer.from(p))));
const repeat = (part, n) => Buffer.concat(new Array(n).fill(Buffer.from(part)));
const gray = (width, height) => new Image(width, height).fill(0x808080ff);

// ---------------------------------------------------------------------------------------------------------------------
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

    // tiles a million pixels wide for a column of single pixels
    await refused('TIFF with wide tiles', tiff({width: 1, height: 300, tile: [1 << 20, 1], compression: 8, data: deflateSync(Buffer.alloc(1 << 20))}), 'LimitError', {maxPixels: 1e6});
};

// ---------------------------------------------------------------------------------------------------------------------
// WebP: an animation of frames [x, y, width, height, the frame's image file]
const riff = (type, data) => cat(text(type), le(data.length, 4), data, new Uint8Array(data.length & 1));
const webp = (...chunks) => riff('RIFF', cat(text('WEBP'), ...chunks));
const vp8x = (flags, width, height) => riff('VP8X', cat([flags, 0, 0, 0], le(width - 1, 3), le(height - 1, 3)));
const animation = (width, height, frames) => webp(vp8x(2, width, height), riff('ANIM', new Uint8Array(6)),
    ...frames.map(([x, y, w, h, file]) => riff('ANMF', cat(le(x / 2, 3), le(y / 2, 3), le(w - 1, 3), le(h - 1, 3), le(100, 3), [0], file.subarray(12)))));

const webps = async () => {
    const small = await gray(8, 8).encodeWebP(), large = await gray(600, 600).encodeWebP(), lossy = await gray(600, 600).encodeWebP({quality: 50});
    for (const decode of [Image.decode, Animation.decode]) {
        await refused('WebP frame larger than its header says', animation(8, 8, [[0, 0, 8, 8, large]]), 'Error', undefined, decode);
        await refused('lossy WebP frame larger than its header says', animation(8, 8, [[0, 0, 8, 8, lossy]]), 'Error', undefined, decode);
        await refused('WebP frame larger than the canvas', animation(8, 8, [[0, 0, 600, 600, large]]), 'Error', undefined, decode);
        await refused('WebP frame outside of the canvas', animation(12, 12, [[6, 6, 8, 8, small]]), 'Error', undefined, decode);
        await refused('still WebP larger than its canvas', webp(vp8x(0, 8, 8), large.subarray(12)), 'Error', undefined, decode);
    }
    const {frames} = await Animation.decode(animation(12, 12, [[0, 0, 8, 8, small], [4, 4, 8, 8, small]]));
    if (frames.length !== 2 || frames[1].image.getPixelAt(11, 11) !== 0x808080ff) panic('WebP frames inside of the canvas: wrong pixels');
};

// ---------------------------------------------------------------------------------------------------------------------
// JPEG
const segment = (marker, data) => cat([255, marker], be(data.length + 2, 2), data);
const bits = string => {
    const out = [];
    for (let i = 0; i < string.length; i += 8) {
        const byte = parseInt(string.slice(i, i + 8).padEnd(8, '1'), 2);
        out.push(...byte === 255 ? [255, 0] : [byte]);
    }
    return out;
};
const quantization = segment(0xdb, cat([0], new Uint8Array(64).fill(1)));
const frameHeader = (marker, width, height, sampling) => segment(marker, cat([8], be(height, 2), be(width, 2), [sampling.length], ...sampling.map((s, i) => [i + 1, s, 0])));
// a table with the code 0 only
const huffman = (id, symbol) => segment(0xc4, cat([id, 1], new Uint8Array(15), [symbol]));
const scan = (components, start, end, approximation, data) => cat(segment(0xda, [components, ...Array.from({length: components}, (_, i) => [i + 1, 0]).flat(), start, end, approximation]), data);
const file = (...parts) => cat([255, 0xd8], quantization, ...parts, [255, 0xd9]);

const jpegs = async () => {
    // progressive scans that are runs of empty blocks, 8 of them for the whole image
    const runs = bits(`0${'1'.repeat(14)}`.repeat(8));
    const progressive = (...scans) => file(frameHeader(0xc2, 4000, 4000, [0x11]), huffman(0, 0), huffman(0x10, 0xe0), ...scans);
    await refused('JPEG with 1000 scans', progressive(repeat(scan(1, 1, 63, 0, runs), 1000)));
    await refused('JPEG with 200 refinement scans', progressive(repeat(scan(1, 1, 63, 0x10, runs), 200)));
    await decodes('JPEG with 40 scans', progressive(repeat(scan(1, 1, 63, 0, runs), 40)), 4000, 4000);

    // a scan for each coefficient, and three refinements of it
    const bitPerBlock = bits('0'.repeat(64 * 64)), each = [];
    for (let k = 1; k < 64; k++) for (const approximation of [3, 0x32, 0x21, 0x10]) each.push(scan(1, k, k, approximation, bitPerBlock));
    await decodes('JPEG with 252 scans', file(frameHeader(0xc2, 512, 512, [0x11]), huffman(0, 0), huffman(0x10, 0), scan(1, 0, 0, 0, bitPerBlock), ...each), 512, 512);

    // sequential scans that end after the first of their restart intervals, each with a row of large MCUs
    const comment = segment(0xfe, new Uint8Array(65000));
    await refused('JPEG with 60 short scans', file(frameHeader(0xc0, 65500, 64, [0x14, 0x14, 0x14, 0x14]), comment, comment, huffman(0, 0), huffman(0x10, 0), segment(0xdd, [0, 1]), repeat(scan(4, 0, 63, 0, [0, 0, 0, 0]), 60)));
};

// ---------------------------------------------------------------------------------------------------------------------
// gain maps: a JPEG with an MPF index of images behind it, each [offset, size] there
const XMP = text('http://ns.adobe.com/xap/1.0/\0');
const withImages = (primary, images, rest) => {
    const index = base => segment(0xe2, cat(text('MPF\0'), [0x49, 0x49, 42, 0], le(8, 4), le(2, 2),
        le(0xb001, 2), le(4, 2), le(1, 4), le(images.length + 1, 4), le(0xb002, 2), le(7, 2), le(16 * images.length + 16, 4), le(38, 4), le(0, 4),
        new Uint8Array(16), ...images.map(([offset, size]) => [...le(0, 4), ...le(size, 4), ...le(base + offset, 4), 0, 0, 0, 0])));
    // (the offsets count from the index' TIFF header, 10 bytes into the file)
    return cat([255, 0xd8], index(index(0).length + primary.length - 10), primary.subarray(2), rest);
};

const gainMaps = async () => {
    const primary = await gray(8, 8).encodeJPEG(), xmp = content => cat([255, 0xd8], segment(0xe1, cat(XMP, text(content))), primary.subarray(2));
    const hdrgm = 'xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0"';
    const map = xmp(`<x ${hdrgm} hdrgm:GainMapMax="2" hdrgm:HDRCapacityMax="2"/>`);

    // thousands of entries for one image, with XMP that opens elements without closing them
    const open = xmp(`<x ${hdrgm}>${'<hdrgm:GainMapMin>'.repeat(3500)}`);
    if ((await decodes('JPEG with 4000 images', withImages(primary, new Array(4000).fill([0, open.length]), open), 8, 8)).gainMap) panic('JPEG with 4000 images: has a gain map');
    // the same for different images: not all of them are read
    const many = Array.from({length: 200}, (_, i) => [i * open.length, open.length]);
    await decodes('JPEG with 200 large images', withImages(primary, many, repeat(open, 200)), 8, 8);
    for (const [name, content] of Object.entries({
        items: `<x ${hdrgm}><hdrgm:GainMapMax>${'<rdf:li'.repeat(9000)}</hdrgm:GainMapMax></x>`,
        headrooms: `urn:com:apple:photo:2020:aux:hdrgainmap HDRGainMapVersion${':HDRGainMapHeadroom>'.repeat(3200)}`
    })) await decodes(`JPEG with ${name}`, withImages(primary, many.slice(0, 30).map((_, i) => [i * xmp(content).length, xmp(content).length]), repeat(xmp(content), 30)), 8, 8);

    // a map behind others, some of them listed twice
    const plain = primary.length, images = [[0, plain], [0, plain], [plain, plain], [0, plain], [2 * plain, map.length]];
    if (!(await decodes('JPEG with a gain map', withImages(primary, images, cat(primary, primary, map)), 8, 8)).gainMap) panic('JPEG with a gain map behind others: not found');
    // a map without an index, found by the container directory: attributes in any order, after other items
    for (const item of ['Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="N"', 'Item:Length="N" Item:Semantic="GainMap"']) {
        const container = xmp(`<Container:Item Item:Semantic="Primary" Item:Length="5"/><Container:Item Item:Semantic="Other"/><Container:Item ${item.replace('N', map.length)}/>`);
        if (!(await decodes('JPEG with a container', cat(container, map), 8, 8)).gainMap) panic(`JPEG with a container (${item}): no gain map`);
    }
};

// ---------------------------------------------------------------------------------------------------------------------
// PNG: 1x1 gray with other chunks
const chunk = (type, data) => {
    const body = cat(text(type), data);
    return cat(be(data.length, 4), body, be(crc(body), 4));
};
const crc = crc32 ?? (bytes => {
    let c = ~0;
    for (const byte of bytes) {
        c ^= byte;
        for (let k = 0; k < 8; k++) c = c & 1 ? c >>> 1 ^ 0xedb88320 : c >>> 1;
    }
    return ~c >>> 0;
});
const png = (width, height, ...chunks) => cat([137, 80, 78, 71, 13, 10, 26, 10], chunk('IHDR', cat(be(width, 4), be(height, 4), [8, 0, 0, 0, 0])), ...chunks,
    chunk('IDAT', deflateSync(new Uint8Array((width + 1) * height))), chunk('IEND', []));

const pngs = async () => {
    const exif = content => chunk('zTXt', cat(text('Raw profile type exif'), [0, 0], deflateSync(content)));
    const xmp = content => chunk('iTXt', cat(text('XML:com.adobe.xmp'), [0, 1, 0, 0, 0], deflateSync(content)));
    // text chunks of a megabyte each, and tiny ones
    for (const [name, chunks] of Object.entries({
        'large Exif': repeat(exif(Buffer.alloc(1 << 20, 32)), 1500), 'large XMP': repeat(xmp(Buffer.alloc(1 << 20, 60)), 2500), 'small Exif': repeat(exif(Buffer.alloc(1)), 30000)
    })) {
        const bytes = png(1, 1, chunks);
        await decodes(`PNG with ${name} chunks`, bytes, 1, 1);
        const {image: info} = await run(`info of a PNG with ${name} chunks`, () => ImageType.info(bytes));
        if (info?.width !== 1) panic(`info of a PNG with ${name} chunks: failed`);
    }
    // the orientation in the last one of a few
    await decodes('PNG with several text chunks', png(3, 2, repeat(exif('none'), 3), xmp(Buffer.alloc(300000, 32)), xmp('<x tiff:Orientation="6"/>')), 2, 3);
};

// ---------------------------------------------------------------------------------------------------------------------
// AVIF
const box = (type, ...content) => { const body = cat(...content); return cat(be(body.length + 8, 4), text(type), body); };
const full = (type, version, ...content) => box(type, [version, 0, 0, 0], ...content);
// a file whose first item is an image, or a grid of the others; `extents` times the same part each
const avif = ({width, height, grid, data, config, extents = 1, properties = [], order = [], more = []}) => {
    const count = grid ? grid[0] * grid[1] : 0, ids = Array.from({length: count || 1}, (_, i) => count ? i + 2 : 1);
    const type = (id, name) => full('infe', 2, be(id, 2), be(0, 2), text(name), [0]);
    const meta = at => full('meta', 0, full('hdlr', 0, be(0, 4), text('pict'), new Uint8Array(13)), full('pitm', 0, be(1, 2)),
        full('iloc', 1, [0x44, 0], be(ids.length + (grid ? 1 : 0), 2), grid ? cat(be(1, 2), be(1, 2), be(0, 2), be(1, 2), be(0, 4), be(8, 4)) : [],
            ...ids.map(id => cat(be(id, 2), be(0, 2), be(0, 2), be(extents, 2), repeat([...be(at, 4), ...be(data.length, 4)], extents)))),
        full('iinf', 0, be(ids.length + (grid ? 1 : 0), 2), grid ? type(1, 'grid') : [], ...ids.map(id => type(id, 'av01'))), ...more,
        grid ? full('iref', 0, box('dimg', be(1, 2), be(count, 2), ...ids.map(id => be(id, 2)))) : [],
        box('iprp', box('ipco', full('ispe', 0, be(width, 4), be(height, 4)), config, ...properties),
            full('ipma', 0, be(ids.length + (grid ? 1 : 0), 4), grid ? [0, 1, 1, 1] : [], ...ids.map(id => [...be(id, 2), 2 + order.length, 1, 2, ...order]))),
        grid ? box('idat', [0, 0, grid[0] - 1, grid[1] - 1], be(width, 2), be(height, 2)) : []);
    const head = box('ftyp', text('avif'), be(0, 4), text('avifmif1miaf'));
    return cat(head, meta(head.length + meta(0).length + 8), box('mdat', data));
};
// the AV1 data and configuration of a gray image
const av1 = async (width, height) => {
    const bytes = Buffer.from(await gray(width, height).encodeAVIF({quality: 10, effort: 0}));
    const mdat = bytes.indexOf('mdat'), av1C = bytes.indexOf('av1C');
    return {data: bytes.subarray(mdat + 4, mdat - 4 + bytes.readUInt32BE(mdat - 4)), config: bytes.subarray(av1C - 4, av1C - 4 + bytes.readUInt32BE(av1C - 4))};
};

const avifs = async () => {
    const small = await av1(64, 64), large = await av1(1000, 1000), wide = await av1(40, 20);
    await decodes('AVIF', avif({width: 64, height: 64, ...small}), 64, 64);
    // tiles a lot larger than the grid
    await refused('AVIF grid with large tiles', avif({width: 64, height: 64, grid: [4, 4], ...large}));
    await decodes('AVIF grid', avif({width: 200, height: 128, grid: [2, 4], ...small}), 200, 128);
    // small images in tiles of the smallest size encoders make
    await decodes('AVIF grid with one tile', avif({width: 10, height: 10, grid: [1, 1], ...small}), 10, 10);
    await decodes('AVIF grid with tiles past the image', avif({width: 64, height: 64, grid: [2, 2], ...small}), 64, 64);

    // an item in parts that are all the same one, and ones that take no space in the file
    await refused('AVIF with overlapping parts', avif({width: 64, height: 64, ...small, data: cat(small.data, [0x7a, 0x64], new Uint8Array(100)), extents: 5000}), 'Error');
    await refused('AVIF with parts of no size', avif({width: 64, height: 64, ...small, more: [full('iloc', 0, [0, 0], be(20, 2), repeat([0, 9, 0, 0, 255, 255], 20))]}), 'Error');
    await refused('AVIF with parts past their box', avif({width: 64, height: 64, ...small, more: [full('iloc', 0, [0x10, 0], be(1, 2), be(9, 2), be(0, 2), be(50, 2))]}), 'Error');

    // a rotation listed several times is one rotation (each would turn the whole image)
    await decodes('AVIF rotated', avif({width: 40, height: 20, ...wide, properties: [box('irot', [1])], order: [3]}), 20, 40);
    await decodes('AVIF rotated twice', avif({width: 40, height: 20, ...wide, properties: [box('irot', [1])], order: [3, 3]}), 20, 40);

    // frames that aren't shown before the one that is (a sequence header, a hidden and a shown frame of 1000x1000)
    const [sequence, hidden, shown] = HIDDEN_FRAMES.map(part => Buffer.from(part, 'base64'));
    await decodes('AVIF with 2 hidden frames', avif({width: 1000, height: 1000, config: large.config, data: cat(sequence, hidden, hidden, shown)}), 1000, 1000);
    await refused('AVIF with 60 hidden frames', avif({width: 1000, height: 1000, config: large.config, data: cat(sequence, repeat(hidden, 60), shown)}));
};

const HIDDEN_FRAMES = ['Cg4AAABCZ+f5xBpgIaDUAA==', 'MkMFAAzkDvsAAJjpqNxUxe4zIV4gq6abR0DDbiq4pbb0/dIus3JR5xwm1OQmiB5P6qY6A/k3VNQWOrNXgfLCL4BKQKA8', 'MkIUM5A77AAAmOmo3FTF7jMhXiCrpptHQMNuKriltvT90i6zclHnHCbU5CaIHk/qpjoD+TdU1BY6s1eB8sIvgEpAoDw='];

(async () => {
    await tiffs();
    await webps();
    await jpegs();
    await gainMaps();
    await pngs();
    await avifs();

    // the limits aren't in the way of a caller without a pixel limit
    for (const path of ['avif/grid.avif', 'avif/extents.avif', 'tiffs/rgb-jpeg.tif', 'tiffs/bw-tiles12.tif', 'webp/animated.webp', 'gainmap/multi-channel.jpg']) {
        const {error} = await run(path, () => Image.decode(readFileSync(`${__dirname}/${path}`), {maxPixels: Infinity}), 10000);
        if (error) panic(`${path} without a limit: ${error.message}`);
    }

    // a TGA with a footer but no pixels has no size to tell
    const tga = cat([0, 0, 2], new Uint8Array(9), le(0, 2), le(5, 2), [24, 0], new Uint8Array(34), text('TRUEVISION-XFILE.\0'));
    const {error} = await run('info of a TGA without a width', () => ImageType.info(tga));
    if (error?.name !== 'Error') panic(`info of a TGA without a width: expected Error, got ${error}`);
})();
