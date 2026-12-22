const fs = require('fs').promises;
const crypto = require('crypto');
const {Image} = require('..');

const panic = message => {
    console.error(message);
    process.exit(1);
};

// JPEG compressed TIFFs whose samples aren't plain gray, RGB, YCbCr or CMYK: separate planes, extra samples, inverted
// gray and palettes. The streams are made from gray JPEGs of this library, one per sample, and the expected pixels from
// what those decode to on their own, by the TIFF rules

/** Writes a little endian TIFF with one IFD; `tags` maps tag numbers to values (LONG, some SHORT) */
function tiff(tags, segments, tiled) {
    const entries = Object.entries({ ...tags, [tiled ? 324 : 273]: segments.map(() => 0), [tiled ? 325 : 279]: segments.map(s => s.length) })
        .map(([tag, values]) => ({ tag: Number(tag), values, size: [258, 320, 338, 530].includes(Number(tag)) ? 2 : 4 }));
    let end = 8 + 2 + entries.length * 12 + 4;
    for (const entry of entries) if (entry.values.length * entry.size > 4) {
        entry.where = end;
        end += entry.values.length * entry.size;
    }
    const offsets = segments.map(s => (end += s.length) - s.length);
    entries.find(e => e.tag === (tiled ? 324 : 273)).values = offsets;

    const out = new Uint8Array(end), view = new DataView(out.buffer);
    out.set([0x49, 0x49, 42, 0, 8]);
    view.setUint16(8, entries.length, true);
    entries.forEach(({ tag, values, size, where }, i) => {
        const entry = 10 + i * 12;
        view.setUint16(entry, tag, true);
        view.setUint16(entry + 2, size === 2 ? 3 : 4, true);
        view.setUint32(entry + 4, values.length, true);
        if (where) view.setUint32(entry + 8, where, true);
        values.forEach((v, k) => size === 2 ? view.setUint16((where || entry + 8) + k * 2, v, true) : view.setUint32((where || entry + 8) + k * 4, v, true));
    });
    segments.forEach((s, i) => out.set(s, offsets[i]));
    return out;
}

/** A gray JPEG of `value(x, y)`, and the samples it decodes to */
async function grayJPEG(w, h, value) {
    const image = new Image(w, h);
    for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) image.bitmap.set([value(x, y), value(x, y), value(x, y), 255], (y * w + x) * 4);
    const stream = await image.encodeJPEG({ quality: 90 });
    const { bitmap } = await Image.decode(stream);
    return { stream, w, h, samples: Uint8Array.from({ length: w * h }, (_, i) => bitmap[i * 4]) };
}

/** One JPEG with a component per gray JPEG (all of one size and quality), each in a scan of its own */
function combine(jpegs) {
    const { w, h } = jpegs[0], parts = [0xff, 0xd8];
    jpegs.forEach(({ stream }, c) => {
        for (let p = 2; p < stream.length;) {
            const marker = stream[p + 1], end = p + 2 + (stream[p + 2] << 8 | stream[p + 3]);
            if (marker === 0xdb && c === 0) parts.push(...stream.subarray(p, end), 0xff, 0xc0, 0, 8 + 3 * jpegs.length, 8, h >> 8, h & 255, w >> 8, w & 255, jpegs.length, ...jpegs.flatMap((_, i) => [i + 1, 0x11, 0]));
            if (marker === 0xc4) parts.push(...stream.subarray(p, end));
            if (marker === 0xda) {
                // (the component's id is the 6th byte of the scan header; the end marker is left out)
                parts.push(...stream.subarray(p, p + 5), c + 1, ...stream.subarray(p + 6, stream.length - 2));
                break;
            }
            p = end;
        }
    });
    return Uint8Array.from([...parts, 0xff, 0xd9]);
}

const clamp = v => Math.min(255, Math.max(0, Math.round(v)));
const COLORS = { 0: 1, 1: 1, 2: 3, 3: 1, 5: 4, 6: 3 };

/** The RGBA pixel of the samples `s` */
function pixel(photometric, extra, s, map) {
    let rgb;
    if (photometric === 0) rgb = [255 - s[0], 255 - s[0], 255 - s[0]];
    else if (photometric === 1) rgb = [s[0], s[0], s[0]];
    else if (photometric === 2) rgb = s.slice(0, 3);
    else if (photometric === 3) rgb = [0, 1, 2].map(c => map[c * 256 + s[0]] >> 8);
    else if (photometric === 5) rgb = [0, 1, 2].map(c => clamp((255 - s[c]) * (255 - s[3]) / 255));
    else rgb = [s[0] + 1.402 * (s[2] - 128), s[0] - 0.344136 * (s[1] - 128) - 0.714136 * (s[2] - 128), s[0] + 1.772 * (s[1] - 128)].map(clamp);
    const alpha = extra[0] === 1 || extra[0] === 2 ? s[COLORS[photometric]] : 255;
    if (extra[0] === 1) rgb = rgb.map(v => alpha ? clamp(v * 255 / alpha) : 0);
    return [...rgb, alpha];
}

// smooth and different per sample
const sample = (x, y, s) => [40 + x * 3, 220 - y * 4, 128 + 90 * Math.sin((x + 2 * y) / 9), 20 + (x + y) * 2, 90 + 60 * Math.cos(x / 7)][s] | 0;

/** Builds a TIFF of a layout with the pixels it should decode to */
async function build({ photometric, extra = [], planar, tile, rows, width = 45, height = 37, subsampling, map }) {
    const count = COLORS[photometric] + extra.length;
    const sw = tile || width, sh = tile || rows, across = Math.ceil(width / sw);
    const planes = Array.from({ length: count }, () => []);
    for (let y = 0; y < height; y += sh)
        for (let x = 0; x < width; x += sw)
            for (let s = 0; s < count; s++) {
                const [h, v] = subsampling && (s === 1 || s === 2) ? subsampling : [1, 1];
                planes[s].push(await grayJPEG(Math.ceil(sw / h), Math.ceil((tile || Math.min(sh, height - y)) / v), (a, b) => sample(x + a * h, y + b * v, s)));
            }

    const want = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
            const index = (y / sh | 0) * across + (x / sw | 0);
            const samples = planes.map((plane, s) => {
                const [h, v] = subsampling && (s === 1 || s === 2) ? subsampling : [1, 1];
                return plane[index].samples[(y % sh / v | 0) * plane[index].w + (x % sw / h | 0)];
            });
            want.set(pixel(photometric, extra, samples, map), (y * width + x) * 4);
        }

    const tags = { 256: [width], 257: [height], 258: new Array(count).fill(8), 259: [7], 262: [photometric], 277: [count], 284: [planar ? 2 : 1] };
    if (tile) Object.assign(tags, { 322: [tile], 323: [tile] });
    else tags[278] = [rows];
    if (extra.length) tags[338] = extra;
    if (map) tags[320] = map;
    if (photometric === 6) tags[530] = subsampling || [1, 1];
    const segments = planar ? planes.flat().map(j => j.stream) : planes[0].map((_, i) => combine(planes.map(plane => plane[i])));
    return { tags, segments, tiled: Boolean(tile), want };
}

const rejects = async (name, tags, segments, tiled, options) => {
    const error = await Image.decode(tiff(tags, segments, tiled), options).then(() => null, e => e);
    const type = options ? 'LimitError' : 'Error';
    if (!error || error.name !== type) panic(`${name}: should throw a ${type}, got ${error}`);
};

(async () => {
    const map = Array.from({ length: 768 }, (_, i) => (i * 7 + (i >> 8) * 50 & 255) * 257);
    const layouts = [];
    for (const photometric of [0, 1, 2, 3, 5, 6])
        for (const extra of [[], [0], [1], [2], [2, 0]])
            for (const planar of [false, true]) {
                const count = COLORS[photometric] + extra.length;
                // (a stream has up to 4 components; without extra samples, interleaved CMYK and YCbCr are the JPEG decoder's)
                if (planar ? count === 1 : count > 4 || photometric >= 5 && !extra.length) continue;
                layouts.push({ photometric, extra, planar, map: photometric === 3 ? map : undefined });
            }
    for (const subsampling of [[2, 1], [2, 2], [1, 2], [4, 2]]) layouts.push({ photometric: 6, planar: true, subsampling });

    for (const layout of layouts)
        for (const size of [{ rows: 16 }, { rows: 24 }, { tile: 16 }, { tile: 32 }, { rows: 5, width: 7, height: 5 }]) {
            const name = JSON.stringify({ ...layout, ...size, map: undefined });
            const { tags, segments, tiled, want } = await build({ ...layout, ...size });
            const { width, height, bitmap } = await Image.decode(tiff(tags, segments, tiled));
            if (width !== (size.width || 45) || height !== (size.height || 37)) panic(`${name}: decoded to ${width}x${height}`);
            // (the YCbCr conversions here and in the decoder may round differently)
            const at = bitmap.findIndex((v, i) => Math.abs(v - want[i]) > (layout.photometric === 6 || layout.photometric === 5 ? 1 : 0));
            if (at >= 0) panic(`${name}: byte ${at} is ${bitmap[at]}, expected ${want[at]}`);
        }

    // streams written by libtiff, with their components interleaved and shared tables: the hashes are those of the
    // samples libtiff decodes, converted by the rules above
    for (const [name, hash] of Object.entries({
        'la-jpeg': 'b2567edeea57378443c9a4a1565aad6d2b24c2534fcb90efff3adf2f9dc91931', // gray + alpha, strips
        'rgba-jpeg': 'b1b496fe8588ca82c4c2417afaae86fcdac8b8cea7c1e72fedfd6e15728a780a', // RGB + alpha, tiles
        'rgba-jpeg-associated': 'db2675d5dd6dd1c6c1df93869042ad630eef6942918e3f78d53a08146410f209' // premultiplied alpha, strips
    })) {
        const { bitmap } = await Image.decode(await fs.readFile(`./tests/tiffs/${name}.tif`));
        if (crypto.createHash('sha256').update(new Uint8Array(bitmap)).digest('hex') !== hash) panic(`${name}: decoded pixels don't match`);
    }

    // bigger streams are clipped, smaller ones and ones with other components are errors
    const planar = await build({ photometric: 2, planar: true, rows: 37 });
    const flat = async (w, h, v) => (await grayJPEG(w, h, () => v)).stream;
    const big = await Image.decode(tiff(planar.tags, [await flat(48, 40, 200), await flat(48, 40, 100), await flat(45, 40, 50)]));
    for (let i = 0; i < big.bitmap.length; i++) if (big.bitmap[i] !== [200, 100, 50, 255][i % 4]) panic(`bigger streams: byte ${i} is ${big.bitmap[i]}`);
    const [r, g, b] = planar.segments;
    await rejects('a narrower plane', planar.tags, [r, await flat(40, 37, 1), b]);
    await rejects('a lower plane', planar.tags, [r, g, await flat(45, 30, 1)]);
    await rejects('a missing plane', planar.tags, [r, g]);
    await rejects('an empty plane', planar.tags, [r, g, new Uint8Array(0)]);
    await rejects('a cut off plane', planar.tags, [r, g, b.subarray(0, b.length >> 1)]);
    await rejects('a plane with two components', planar.tags, [r, g, combine([await grayJPEG(45, 37, () => 1), await grayJPEG(45, 37, () => 2)])]);
    const rgba = await build({ photometric: 2, extra: [2], rows: 37 });
    await rejects('RGBA with one component', rgba.tags, [r]);
    await rejects('12-bit samples', { ...rgba.tags, 258: [12, 12, 12, 12] }, rgba.segments);
    const ycc = await build({ photometric: 6, planar: true, rows: 37, subsampling: [2, 2] });
    await rejects('chroma planes of another subsampling', { ...ycc.tags, 530: [2, 1] }, ycc.segments);
    await rejects('an unsupported subsampling', { ...ycc.tags, 530: [3, 2] }, ycc.segments);

    // the limit counts the streams too, whatever size the TIFF says
    await rejects('an image over the limit', planar.tags, planar.segments, false, { maxPixels: 45 * 37 - 1 });
    await rejects('a stream over the limit', planar.tags, [r, g, await flat(100, 100, 1)], false, { maxPixels: 45 * 37 });
    const strips = await build({ photometric: 2, planar: true, rows: 1, height: 20 });
    const huge = await flat(45, 20, 1);
    await rejects('many streams bigger than their strips', strips.tags, strips.segments.map(() => huge), false, { maxPixels: 45 * 20 });

    // a color map with 8-bit values (none is 256 or more) is used as is, one with a single bigger entry is not
    const palette = async colors => {
        const tags = { 256: [2], 257: [1], 258: [8], 259: [1], 262: [3], 277: [1], 278: [1], 320: colors };
        return Array.from((await Image.decode(tiff(tags, [Uint8Array.of(1, 255)]))).bitmap).join();
    };
    const colors = new Array(768).fill(0);
    if (await palette(colors) !== '0,0,0,255,0,0,0,255') panic('a color map of zeros should be black');
    colors[1] = 200;
    colors[257] = 100;
    colors[513] = 50;
    colors[767] = 255;
    if (await palette(colors) !== '200,100,50,255,0,0,255,255') panic(`a color map of 8-bit values: got ${await palette(colors)}`);
    colors[767] = 256;
    if (await palette(colors) !== '0,0,0,255,0,0,1,255') panic(`a color map of 16-bit values: got ${await palette(colors)}`);
})();
