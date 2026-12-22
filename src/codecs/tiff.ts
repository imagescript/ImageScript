import { decompressAsync, type NativeState } from './zlib.ts';
import * as jpeg from './jpeg.ts';
import { MAX_PIXELS, LimitError, checkPixels, checkBytes } from '../util/limits.ts';
import { littleEndian } from '../util/alpha.ts';

const TYPE_SIZES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8 };

const TAGS = {
    ImageWidth: 256,
    ImageLength: 257,
    BitsPerSample: 258,
    Compression: 259,
    Photometric: 262,
    FillOrder: 266,
    Orientation: 274,
    StripOffsets: 273,
    SamplesPerPixel: 277,
    RowsPerStrip: 278,
    StripByteCounts: 279,
    PlanarConfiguration: 284,
    Predictor: 317,
    ColorMap: 320,
    TileWidth: 322,
    TileLength: 323,
    TileOffsets: 324,
    TileByteCounts: 325,
    ExtraSamples: 338,
    SampleFormat: 339,
    JPEGTables: 347,
    YCbCrCoefficients: 529,
    YCbCrSubSampling: 530,
    ReferenceBlackWhite: 532
};

const COMPRESSION_NAMES: Record<number, string> = { 2: 'CCITT RLE', 3: 'CCITT fax 3', 4: 'CCITT fax 4', 6: 'old-style JPEG', 32809: 'ThunderScan', 34676: 'SGI LogLuv', 34677: 'SGI LogL' };

/**
 * Decodes the first image of a TIFF into 8-bit RGBA pixel data
 * Supports classic and BigTIFF in both byte orders, strips and tiles, chunky and planar data,
 * no/LZW/deflate/PackBits/JPEG compression, horizontal and floating point predictors,
 * 1-32 bit integer and 32/64 bit float samples (auto-ranged), grayscale, palette, RGB, CMYK and YCbCr images with alpha
 * @param {Uint8Array} data
 * @return {{width: number, height: number, pixels: Uint8Array}}
 */
type ValuesOf = (tag: number, fallback: number[]) => number[];

// the most values read of a tag, except for the strips' and tiles' (the longest one used is the color map of a 16-bit
// palette, 3 * 65536 values): tags can share their values, so each could be as long as the file
const MAX_VALUES = 1 << 18;

/**
 * The most pixels a JPEG compressed strip or tile may have: its size, rounded up to whole MCUs (up to 32 pixels, with
 * sampling factors of 4), which some writers store. A strip that is the whole image is decoded once, so only the
 * image's limit counts for it
 */
const segmentPixels = (width: number, height: number, only: boolean, maxPixels: number): number =>
    Math.max(Math.ceil(width / 32) * 32 * Math.ceil(height / 32) * 32, only ? maxPixels : 0);

/**
 * Bounds the compressed bytes all strips and tiles read together. They can share their data (writers point blank tiles
 * at one block), so a block counts each time it's read; as much as it decodes to is free, with some bytes for headers
 * and tables, and so is reading the whole file twice. Only data that decodes to nearly nothing exceeds that
 */
class ReadBudget {
    readonly native: NativeState = { failed: false };

    constructor(private left: number) {}

    take(read: number, decoded: number): void {
        this.left += decoded + 1024 - read;
        if (this.left < 0) throw new LimitError('TIFF: the strips or tiles read their data too many times');
    }
}

interface SampleReader {
    (rowOffset: number, n: number): { raw: number, value: number };
}

export async function decode(data: Uint8Array, maxPixels = MAX_PIXELS): Promise<{ width: number, height: number, pixels: Uint8Array, orientation: number, icc?: Uint8Array }> {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

    let little: boolean;
    if (data[0] === 0x49 && data[1] === 0x49) little = true;
    else if (data[0] === 0x4d && data[1] === 0x4d) little = false;
    else throw new Error('TIFF: invalid byte order');

    const u16 = (offset: number): number => view.getUint16(offset, little);
    const u32 = (offset: number): number => view.getUint32(offset, little);
    const u64 = (offset: number): number => {
        const lo = view.getUint32(offset + (little ? 0 : 4), little);
        const hi = view.getUint32(offset + (little ? 4 : 0), little);
        return hi * 0x100000000 + lo;
    };

    const version = u16(2);
    if (version !== 42 && version !== 43) throw new Error('TIFF: invalid version');
    const big = version === 43;

    const ifdOffset = big ? u64(8) : u32(4);
    if (ifdOffset + 2 > data.length) throw new Error('TIFF: invalid IFD offset');

    // read the first IFD
    const tags = new Map<number, { type: number, count: number, offset: number }>();
    const entryCount = big ? u64(ifdOffset) : u16(ifdOffset);
    const entrySize = big ? 20 : 12;
    const inlineSize = big ? 8 : 4;

    for (let i = 0; i < entryCount; i++) {
        const entry = ifdOffset + (big ? 8 : 2) + i * entrySize;
        if (entry + entrySize > data.length) break;

        const tag = u16(entry);
        const type = u16(entry + 2);
        const count = big ? u64(entry + 4) : u32(entry + 4);
        const size = TYPE_SIZES[type];
        if (!size) continue;

        const valueField = entry + (big ? 12 : 8);
        const offset = size * count <= inlineSize ? valueField : big ? u64(valueField) : u32(valueField);
        if (offset + size * count > data.length) continue;

        tags.set(tag, { type, count, offset });
    }

    const read = (type: number, offset: number): number => {
        switch (type) {
            case 1: case 2: case 7: return data[offset];
            case 6: return view.getInt8(offset);
            case 3: return u16(offset);
            case 8: return view.getInt16(offset, little);
            case 4: case 13: return u32(offset);
            case 9: return view.getInt32(offset, little);
            case 5: return u32(offset) / u32(offset + 4);
            case 10: return view.getInt32(offset, little) / view.getInt32(offset + 4, little);
            case 11: return view.getFloat32(offset, little);
            case 12: return view.getFloat64(offset, little);
            case 16: case 18: return u64(offset);
            case 17: return Number(view.getBigInt64(offset, little));
            default: return 0;
        }
    };

    function values(tag: number, fallback?: undefined, most?: number): number[] | undefined;
    function values(tag: number, fallback: number[], most?: number): number[];
    function values(tag: number, fallback?: number[], most = MAX_VALUES): number[] | undefined {
        const entry = tags.get(tag);
        if (!entry) return fallback;

        const count = Math.min(entry.count, most);
        const result = new Array<number>(count);
        const size = TYPE_SIZES[entry.type];
        for (let i = 0; i < count; i++) result[i] = read(entry.type, entry.offset + i * size);
        return result;
    }

    function value(tag: number): number | undefined;
    function value(tag: number, fallback: number): number;
    function value(tag: number, fallback?: number): number | undefined {
        const v = values(tag, undefined, 1);
        return v && v.length ? v[0] : fallback;
    }

    // the ICC profile (InterColorProfile, its bytes)
    const profileTag = tags.get(34675);
    const icc = profileTag && TYPE_SIZES[profileTag.type] === 1 ? data.subarray(profileTag.offset, profileTag.offset + profileTag.count) : undefined;
    const orientationTag = value(TAGS.Orientation, 1);
    const orientation = orientationTag >= 1 && orientationTag <= 8 ? orientationTag : 1;
    const width = value(TAGS.ImageWidth);
    const height = value(TAGS.ImageLength);
    if (!width || !height) throw new Error('TIFF: invalid dimensions');

    const samplesPerPixel = value(TAGS.SamplesPerPixel, 1);
    const bitsPerSample = values(TAGS.BitsPerSample, [1]);
    const bps = bitsPerSample[0];
    if (typeof bps !== 'number') throw new Error('TIFF: invalid BitsPerSample');
    if (bitsPerSample.some(b => b !== bps)) throw new Error('TIFF: mixed bit depths are not supported');

    const compression = value(TAGS.Compression, 1);
    const photometric = value(TAGS.Photometric, samplesPerPixel >= 3 ? 2 : 1);
    const planar = value(TAGS.PlanarConfiguration, 1) === 2 && samplesPerPixel > 1;
    // (JPEG compressed data has no predictor and no bit order)
    const predictor = compression === 7 ? 1 : value(TAGS.Predictor, 1);
    const sampleFormat = value(TAGS.SampleFormat, 1);
    const fillOrder = compression === 7 ? 1 : value(TAGS.FillOrder, 1);
    const extraSamples = values(TAGS.ExtraSamples, []);

    if (COMPRESSION_NAMES[compression]) throw new Error(`TIFF: ${COMPRESSION_NAMES[compression]} compression is not supported`);
    if (![1, 5, 7, 8, 32773, 32946].includes(compression)) throw new Error(`TIFF: compression ${compression} is not supported`);
    if (![0, 1, 2, 3, 5, 6].includes(photometric)) throw new Error(`TIFF: photometric interpretation ${photometric} is not supported`);
    if (sampleFormat === 3 ? bps !== 32 && bps !== 64 : bps < 1 || bps > 32) throw new Error(`TIFF: ${bps}-bit ${sampleFormat === 3 ? 'floating-point ' : ''}samples are not supported`);

    const colorChannels = ({ 0: 1, 1: 1, 2: 3, 3: 1, 5: 4, 6: 3 } as Record<number, number>)[photometric];
    if (samplesPerPixel < colorChannels) throw new Error('TIFF: not enough samples per pixel');

    // the first extra sample is alpha if it is marked as associated (1) or unassociated (2)
    const alphaType = samplesPerPixel > colorChannels ? extraSamples[0] || 0 : 0;
    const alphaChannel = alphaType === 1 || alphaType === 2 ? colorChannels : -1;

    // pre-6.0 tiled files store tile offsets in the strip tags
    const tiled = tags.has(TAGS.TileWidth) && tags.has(TAGS.TileLength);
    const segmentWidth = tiled ? value(TAGS.TileWidth) : width;
    const segmentHeight = tiled ? value(TAGS.TileLength) : Math.min(height, value(TAGS.RowsPerStrip, height));
    if (!segmentWidth || !segmentHeight) throw new Error('TIFF: missing image data');

    const segmentsAcross = Math.ceil(width / segmentWidth);
    const segmentsDown = Math.ceil(height / segmentHeight);
    const segmentsPerPlane = segmentsAcross * segmentsDown;
    // (the ones the image has: a tag can list more)
    const segments = segmentsPerPlane * (planar ? samplesPerPixel : 1);
    const offsets = values(TAGS.TileOffsets, undefined, segments) || values(TAGS.StripOffsets, undefined, segments);
    const byteCounts = values(TAGS.TileByteCounts, undefined, segments) || values(TAGS.StripByteCounts, undefined, segments);
    if (!offsets) throw new Error('TIFF: missing image data');
    // without byte counts, deflate and JPEG data (whose decoders don't say how much they read) ends where the next
    // segment starts at the latest
    const starts = !byteCounts && [7, 8, 32946].includes(compression) ? Float64Array.from(offsets).sort() : null;
    const segment = (index: number): Uint8Array => {
        const offset = offsets[index];
        const count = byteCounts ? byteCounts[index] : (starts ? next(starts, offset, data.length) : data.length) - offset;
        if (offset === undefined || offset >= data.length) throw new Error('TIFF: missing image data');
        return data.subarray(offset, Math.min(data.length, offset + count));
    };
    const budget = new ReadBudget(2 * data.length);

    checkPixels(width, height, maxPixels);
    // tiles may reach past the image, but not by much (a segment's buffer is that large), and samples can take more
    // memory than the pixels
    checkPixels(segmentWidth, segmentHeight, Math.max(4 * width * height, 1 << 20));
    checkBytes(Math.ceil(width * samplesPerPixel * bps / 8) * height, maxPixels);
    // all of them together: a narrow image in wide tiles decodes many times its own size
    const codedPixels = Math.max(4 * width * height, maxPixels, 1 << 20);
    checkPixels(segmentWidth * segmentsAcross, segmentHeight * segmentsDown, codedPixels);
    checkBytes(Math.ceil(segmentWidth * samplesPerPixel * bps / 8) * segmentsAcross * segmentHeight * segmentsDown, codedPixels);
    // (only the first four samples show: more are multispectral bands, whose count would only multiply the memory)
    if (samplesPerPixel > 32) throw new Error('TIFF: unsupported number of samples per pixel');
    const pixels = new Uint8Array(width * height * 4);

    const jpegTables = tags.get(TAGS.JPEGTables);
    const tables = jpegTables ? data.subarray(jpegTables.offset, jpegTables.offset + jpegTables.count) : null;
    const most = segmentPixels(segmentWidth, segmentHeight, segments === 1, maxPixels);
    // (decoded: the bytes it decodes to)
    const jpegStream = (index: number, decoded: number): Uint8Array => {
        const stream = segment(index);
        budget.take(stream.length + (tables ? tables.length : 0), decoded);
        if (!tables) return stream;
        // abbreviated streams: tables (without EOI) + segment (without SOI)
        const joined = new Uint8Array(tables.length - 2 + stream.length - 2);
        joined.set(tables.subarray(0, tables.length - 2));
        joined.set(stream.subarray(2), tables.length - 2);
        return joined;
    };

    // JPEG compressed segments of the common layouts decode straight to RGBA
    if (compression === 7 && !planar && samplesPerPixel === colorChannels && photometric !== 0 && photometric !== 3) {
        const transform = photometric === 6 ? 'ycc' : photometric === 2 ? 'rgb' : photometric === 5 ? 'cmyk' : null;

        for (let s = 0; s < segmentsPerPlane; s++) {
            const decoded = jpeg.decode(jpegStream(s, segmentWidth * segmentHeight * 4), { transform, maxPixels: most });
            blitRGBA(decoded.pixels, decoded.width, decoded.height, pixels, width, height, (s % segmentsAcross) * segmentWidth, (s / segmentsAcross | 0) * segmentHeight);
        }

        return { width, height, pixels, orientation, icc };
    }

    // decompress every segment into a contiguous sample buffer (one plane per sample when planar)
    const samplesPerRow = planar ? 1 : samplesPerPixel;
    const planes = planar ? samplesPerPixel : 1;
    const subsampling = photometric === 6 ? values(TAGS.YCbCrSubSampling, [2, 2]) : [1, 1];
    const subsampled = compression !== 7 && photometric === 6 && (subsampling[0] !== 1 || subsampling[1] !== 1);

    if (subsampled) {
        if (tiled || planar || bps !== 8) throw new Error('TIFF: subsampled YCbCr is only supported for 8-bit strips');
        const [h, v] = subsampling;
        // (the factors the specification allows: a bigger one would make the units larger than the image)
        if (![1, 2, 4].includes(h) || ![1, 2, 4].includes(v)) throw new Error('TIFF: unsupported YCbCr subsampling');
        const unitsPerRow = Math.ceil(width / h);
        const unitRowBytes = unitsPerRow * (h * v + 2);
        checkBytes(Math.ceil(height / v) * unitRowBytes, maxPixels);
        const units = new Uint8Array(Math.ceil(height / v) * unitRowBytes);

        let written = 0;
        for (let s = 0; s < segmentsPerPlane && written < units.length; s++) {
            const expected = Math.min(units.length - written, Math.ceil(segmentHeight / v) * unitRowBytes);
            const raw = await decompressSegment(segment(s), compression, expected, budget);
            units.set(raw.subarray(0, expected), written);
            written += expected;
        }

        ycbcrUnitsToRGBA(units, width, height, h, v, ycbcrConversion(values), pixels);
        return { width, height, pixels, orientation, icc };
    }

    const rowBytes = Math.ceil(width * samplesPerRow * bps / 8);
    const planeBytes = rowBytes * height;
    const segmentRowBytes = Math.ceil(segmentWidth * samplesPerRow * bps / 8);
    // the floating point predictor reassembles samples as little endian
    const sampleLittle = predictor === 3 ? true : little;
    // gray and RGB with 8 or 16 unsigned bits per sample, interleaved: the common layouts, converted a row at a time
    const common = !planar && (bps === 8 || bps === 16) && sampleFormat !== 2 && sampleFormat !== 3 && photometric <= 2;
    const high = bps === 16 ? (sampleLittle ? 1 : 0) : -1;

    // the other JPEG layouts (separate planes, extra samples, inverted gray, palettes) decode to samples, a segment's
    // `rows` rows like decompressSegment returns them
    if (compression === 7 && bps !== 8) throw new Error(`TIFF: JPEG compression with ${bps}-bit samples is not supported`);
    let surplus = 0;
    const jpegSegment = (plane: number, s: number, rows: number): Uint8Array => {
        const stream = jpegStream(plane * segmentsPerPlane + s, rows * segmentRowBytes);
        const size = jpeg.header(stream);
        const visibleWidth = Math.min(segmentWidth, width - (s % segmentsAcross) * segmentWidth);
        const visibleRows = Math.min(rows, height - (s / segmentsAcross | 0) * segmentHeight);

        // separate chroma planes may be subsampled: their streams are smaller than the luma's by the factors then (libtiff
        // writes every plane after the luma like that, alpha too)
        let h = 1, v = 1;
        if (photometric === 6 && planar && plane > 0) {
            const luma = jpeg.header(jpegStream(s, rows * segmentRowBytes));
            if (size.width !== luma.width || size.height !== luma.height) {
                [h, v] = subsampling;
                if (![1, 2, 4].includes(h) || ![1, 2, 4].includes(v)) throw new Error('TIFF: unsupported YCbCr subsampling');
                if (size.width !== Math.ceil(luma.width / h) || size.height !== Math.ceil(luma.height / v)) throw new Error('TIFF: the size of a chroma plane does not match its subsampling');
            }
        }

        // a bigger stream is clipped (what many of them have too much counts like samples), a smaller one is damaged
        if (size.width * h < visibleWidth || size.height * v < visibleRows) throw new Error('TIFF: a JPEG segment is smaller than its strip or tile');
        surplus += Math.max(0, size.width * size.height - segmentWidth * segmentHeight) * samplesPerRow;
        checkBytes(surplus, maxPixels);

        const decoded = jpeg.decodeSamples(stream, most);
        if (decoded.components !== samplesPerRow) throw new Error(`TIFF: a JPEG segment has ${decoded.components} components instead of ${samplesPerRow}`);
        if (h === 1 && v === 1 && decoded.width === segmentWidth && decoded.height === rows) return decoded.samples;

        const out = new Uint8Array(rows * segmentRowBytes);
        for (let y = 0; y < visibleRows; y++) {
            const from = (y / v | 0) * decoded.width * samplesPerRow, to = y * segmentRowBytes;
            if (h === 1) out.set(decoded.samples.subarray(from, from + visibleWidth * samplesPerRow), to);
            else for (let x = 0; x < visibleWidth; x++) out[to + x] = decoded.samples[from + (x / h | 0)];
        }
        return out;
    };

    // strips of those convert straight from each strip's bytes (uncompressed ones without copying them)
    if (common && !tiled) {
        for (let s = 0; s < segmentsPerPlane; s++) {
            const sy = s * segmentHeight, rows = Math.min(segmentHeight, height - sy);
            if (rows <= 0) break;
            const expected = rows * rowBytes, stored = segment(s);
            const inPlace = fillOrder === 2 || predictor === 2 || predictor === 3;
            const bytes = compression === 7 ? jpegSegment(0, s, rows)
                : compression === 1 && !inPlace && stored.length >= expected ? stored : await decompressSegment(stored, compression, expected, budget);
            if (fillOrder === 2) reverseBits(bytes);
            if (predictor === 2) undoHorizontalPredictor(bytes, rowBytes, rows, samplesPerRow, bps, little);
            else if (predictor === 3) undoFloatingPointPredictor(bytes, rowBytes, rows, samplesPerRow, bps);
            rowsToRGBA(bytes, width, rows, rowBytes, samplesPerPixel, high, photometric, alphaChannel, alphaType === 1, pixels.subarray(sy * width * 4));
        }
        return { width, height, pixels, orientation, icc };
    }

    const raw = new Uint8Array(planeBytes * planes);

    for (let plane = 0; plane < planes; plane++) {
        for (let s = 0; s < segmentsPerPlane; s++) {
            const sx = (s % segmentsAcross) * segmentWidth;
            const sy = (s / segmentsAcross | 0) * segmentHeight;
            const rows = tiled ? segmentHeight : Math.min(segmentHeight, height - sy);
            const expected = rows * segmentRowBytes;

            const bytes = compression === 7 ? jpegSegment(plane, s, rows) : await decompressSegment(segment(plane * segmentsPerPlane + s), compression, expected, budget);
            if (fillOrder === 2) reverseBits(bytes);
            if (predictor === 2) undoHorizontalPredictor(bytes, segmentRowBytes, rows, samplesPerRow, bps, little);
            else if (predictor === 3) undoFloatingPointPredictor(bytes, segmentRowBytes, rows, samplesPerRow, bps);

            // copy rows, clipping tiles at the image edges
            const visibleRows = Math.min(rows, height - sy);
            const startBit = sx * samplesPerRow * bps;
            const copyBits = Math.min(segmentWidth, width - sx) * samplesPerRow * bps;

            for (let row = 0; row < visibleRows; row++) {
                const target = plane * planeBytes + (sy + row) * rowBytes;
                if (startBit % 8 === 0) {
                    const start = target + startBit / 8;
                    raw.set(bytes.subarray(row * segmentRowBytes, row * segmentRowBytes + Math.ceil(copyBits / 8)).subarray(0, rowBytes - startBit / 8), start);
                } else copyBitsUnaligned(bytes, row * segmentRowBytes * 8, raw, target * 8 + startBit, copyBits);
            }
        }
    }

    // read samples into RGBA
    if (common) {
        rowsToRGBA(raw, width, height, rowBytes, samplesPerPixel, high, photometric, alphaChannel, alphaType === 1, pixels);
        return { width, height, pixels, orientation, icc };
    }
    const readSample = sampleReader(raw, bps, sampleFormat, sampleLittle, sampleFormat === 3 ? floatRange(raw, bps, sampleLittle) : null);
    const sampleAt = planar
        ? (x: number, y: number, s: number) => readSample(s * planeBytes + y * rowBytes, x)
        : (x: number, y: number, s: number) => readSample(y * rowBytes, x * samplesPerPixel + s);

    const colormap = photometric === 3 ? values(TAGS.ColorMap, []) : [];
    if (photometric === 3 && colormap.length < 3 << bps) throw new Error('TIFF: missing color map');
    // (some writers store 8-bit values in the color map: like libtiff, a map without any entry past them is used as is)
    const shift = colormap.slice(0, 3 << bps).some(v => v >= 256) ? 8 : 0;
    const ycc = photometric === 6 ? ycbcrConversion(values) : null;

    for (let y = 0, o = 0; y < height; y++) {
        for (let x = 0; x < width; x++, o += 4) {
            if (photometric === 3) {
                const index = sampleAt(x, y, 0).raw;
                const entries = 1 << bps;
                pixels[o] = colormap[index] >> shift;
                pixels[o + 1] = colormap[entries + index] >> shift;
                pixels[o + 2] = colormap[2 * entries + index] >> shift;
            } else if (photometric <= 1) {
                const v = sampleAt(x, y, 0).value;
                pixels[o] = pixels[o + 1] = pixels[o + 2] = photometric === 0 ? 255 - v : v;
            } else if (photometric === 2) {
                pixels[o] = sampleAt(x, y, 0).value;
                pixels[o + 1] = sampleAt(x, y, 1).value;
                pixels[o + 2] = sampleAt(x, y, 2).value;
            } else if (photometric === 5) {
                const k = sampleAt(x, y, 3).value;
                pixels[o] = cmykToRGB(sampleAt(x, y, 0).value, k);
                pixels[o + 1] = cmykToRGB(sampleAt(x, y, 1).value, k);
                pixels[o + 2] = cmykToRGB(sampleAt(x, y, 2).value, k);
            } else (ycc as YCbCrConverter)(sampleAt(x, y, 0).value, sampleAt(x, y, 1).value, sampleAt(x, y, 2).value, pixels, o);

            if (alphaChannel === -1) pixels[o + 3] = 0xff;
            else {
                const alpha = pixels[o + 3] = sampleAt(x, y, alphaChannel).value;
                // associated alpha is premultiplied
                if (alphaType === 1) {
                    for (let c = 0; c < 3; c++)
                        pixels[o + c] = alpha ? Math.min(255, Math.round(pixels[o + c] * 255 / alpha)) : 0;
                }
            }
        }
    }

    return { width, height, pixels, orientation, icc };
}

// associated (premultiplied) alpha: UNPREMULTIPLY[alpha << 8 | v] = min(255, round(v * 255 / alpha)), 0 for alpha 0
let UNPREMULTIPLY: Uint8Array | undefined;
function unpremultiplyTable(): Uint8Array {
    if (!UNPREMULTIPLY) {
        UNPREMULTIPLY = new Uint8Array(65536);
        for (let alpha = 1; alpha < 256; alpha++)
            for (let v = 0; v < 256; v++) UNPREMULTIPLY[alpha << 8 | v] = Math.min(255, Math.round(v * 255 / alpha));
    }
    return UNPREMULTIPLY;
}

/**
 * Converts interleaved gray (photometric 0 or 1) or RGB (2) samples of 8 or 16 bits to RGBA, with the same results as
 * the generic sample reader: 16-bit samples become their high byte (`high` is its offset in the sample, -1 for 8-bit
 * samples), alpha is the sample at `alphaChannel` (-1 without), premultiplied if `associated`
 */
function rowsToRGBA(raw: Uint8Array, width: number, height: number, rowBytes: number, samples: number, high: number, photometric: number, alphaChannel: number, associated: boolean, pixels: Uint8Array): void {
    const size = high < 0 ? 1 : 2, offset = high < 0 ? 0 : high;
    const step = samples * size;
    const rgb = photometric === 2, invert = photometric === 0 ? 255 : 0;
    const g = rgb ? size + offset : offset, b = rgb ? 2 * size + offset : offset, a = alphaChannel * size + offset;
    const table = associated ? unpremultiplyTable() : null;
    const words = littleEndian && pixels.byteOffset % 4 === 0 ? new Uint32Array(pixels.buffer, pixels.byteOffset, width * height) : null;

    for (let y = 0, p = 0; y < height; y++) {
        let i = y * rowBytes + offset;
        if (words && !table) {
            if (alphaChannel < 0) {
                if (rgb) for (let x = 0; x < width; x++, i += step) words[p++] = (raw[i] | raw[i - offset + g] << 8 | raw[i - offset + b] << 16 | 0xff000000) >>> 0;
                else for (let x = 0; x < width; x++, i += step) { const v = raw[i] ^ invert; words[p++] = (v | v << 8 | v << 16 | 0xff000000) >>> 0; }
            } else {
                if (rgb) for (let x = 0; x < width; x++, i += step) words[p++] = (raw[i] | raw[i - offset + g] << 8 | raw[i - offset + b] << 16 | raw[i - offset + a] << 24) >>> 0;
                else for (let x = 0; x < width; x++, i += step) { const v = raw[i] ^ invert; words[p++] = (v | v << 8 | v << 16 | raw[i - offset + a] << 24) >>> 0; }
            }
            continue;
        }

        for (let x = 0, o = p * 4; x < width; x++, i += step, o += 4) {
            const r = raw[i] ^ invert;
            pixels[o] = r;
            pixels[o + 1] = rgb ? raw[i - offset + g] : r;
            pixels[o + 2] = rgb ? raw[i - offset + b] : r;
            if (alphaChannel < 0) pixels[o + 3] = 0xff;
            else {
                const alpha = pixels[o + 3] = raw[i - offset + a];
                if (table) {
                    const row = alpha << 8;
                    pixels[o] = table[row | pixels[o]];
                    pixels[o + 1] = table[row | pixels[o + 1]];
                    pixels[o + 2] = table[row | pixels[o + 2]];
                }
            }
        }
        p += width;
    }
}

// returns a function reading the n-th sample of a row as {raw, value} with value scaled to 8 bits
function sampleReader(raw: Uint8Array, bps: number, sampleFormat: number, little: boolean, range: [number, number] | null): SampleReader {
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const result = { raw: 0, value: 0 };

    if (sampleFormat === 3) {
        const [min, max] = range || [0, 1];
        const scale = 255 / (max - min || 1);

        return (rowOffset, n) => {
            const v = bps === 32 ? view.getFloat32(rowOffset + n * 4, little) : view.getFloat64(rowOffset + n * 8, little);
            result.raw = v;
            result.value = v === v ? Math.min(255, Math.max(0, Math.round((v - min) * scale))) : 0;
            return result;
        };
    }

    const signed = sampleFormat === 2;
    const max = 2 ** bps - 1;

    if (bps === 8) {
        return (rowOffset, n) => {
            result.raw = raw[rowOffset + n];
            result.value = signed ? result.raw ^ 0x80 : result.raw;
            return result;
        };
    }

    if (bps === 16) {
        return (rowOffset, n) => {
            result.raw = view.getUint16(rowOffset + n * 2, little);
            result.value = (signed ? result.raw ^ 0x8000 : result.raw) >> 8;
            return result;
        };
    }

    if (bps === 32) {
        return (rowOffset, n) => {
            result.raw = view.getUint32(rowOffset + n * 4, little);
            result.value = (signed ? (result.raw ^ 0x80000000) >>> 0 : result.raw) >>> 24;
            return result;
        };
    }

    // arbitrary bit depths are packed MSB first
    return (rowOffset, n) => {
        let bit = rowOffset * 8 + n * bps;
        let v = 0;
        for (let remaining = bps; remaining > 0;) {
            const byte = raw[bit >> 3];
            const available = 8 - (bit & 7);
            const take = Math.min(available, remaining);
            v = v * (1 << take) + (byte >> available - take & (1 << take) - 1);
            bit += take;
            remaining -= take;
        }

        if (signed) v = (v + 2 ** (bps - 1)) % 2 ** bps;
        result.raw = v;
        result.value = bps === 1 ? v * 255 : Math.round(v * 255 / max);
        return result;
    };
}

// floats have no fixed range: [0, 1] and [0, 255] data is used as is, anything else is normalized to its min..max
function floatRange(raw: Uint8Array, bps: number, little: boolean): [number, number] {
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const size = bps / 8;
    let min = Infinity, max = -Infinity;

    for (let o = 0; o + size <= raw.length; o += size) {
        const v = size === 4 ? view.getFloat32(o, little) : view.getFloat64(o, little);
        if (v < min) min = v;
        if (v > max) max = v;
    }

    if (min >= 0 && max <= 1) return [0, 1];
    if (min >= 0 && max <= 255) return [0, 255];
    return [min, max];
}

// the first of the sorted offsets after one, or the end
function next(starts: Float64Array, offset: number, end: number): number {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (starts[mid] > offset) hi = mid;
        else lo = mid + 1;
    }
    return lo < starts.length ? starts[lo] : end;
}

async function decompressSegment(bytes: Uint8Array, compression: number, expected: number, budget: ReadBudget): Promise<Uint8Array> {
    let out: Uint8Array;
    if (compression === 5) out = lzw(bytes, expected, budget);
    else if (compression === 8 || compression === 32946) {
        budget.take(bytes.length, expected);
        out = await decompressAsync(bytes, expected, true, budget.native);
    } else if (compression === 32773) out = packBits(bytes, expected, budget);
    // uncompressed segments are views into the input, copy them as predictors and fill order are undone in place
    else out = bytes.slice(0, expected);

    if (out.length >= expected) return out.length === expected ? out : out.slice(0, expected);

    // short segments are padded with zeros
    const padded = new Uint8Array(expected);
    padded.set(out);
    return padded;
}

function lzw(input: Uint8Array, expected: number, budget: ReadBudget): Uint8Array {
    const out = new Uint8Array(expected);
    // pre-5.0 libtiff wrote LSB first codes without early change
    const compat = input[0] === 0 && (input[1] & 1) === 1;
    // new style LZW switches to the next code size one code early
    const early = compat ? 0 : 1;

    // every string in the table is a run of the output written before: an entry is its start there and its length
    // (codes below 256 are single bytes), so decoding a code copies bytes forward instead of walking a prefix chain
    const starts = new Int32Array(4096);
    const lengths = new Uint16Array(4096);

    let codeSize = 9, mask = 511, limit = 512 - early, next = 258, previous = -1, previousStart = 0;
    let buffer = 0, bits = 0, position = 0, written = 0;
    const end = input.length;

    while (written < expected) {
        if (bits < codeSize) {
            if (position >= end) break;
            if (compat) {
                buffer |= input[position++] << bits;
                bits += 8;
                if (bits < codeSize) {
                    if (position >= end) break;
                    buffer |= input[position++] << bits;
                    bits += 8;
                }
            } else {
                buffer = (buffer << 8 | input[position++]) & 0xffffff;
                bits += 8;
                if (bits < codeSize) {
                    if (position >= end) break;
                    buffer = (buffer << 8 | input[position++]) & 0xffffff;
                    bits += 8;
                }
            }
        }

        let code;
        if (compat) {
            code = buffer & mask;
            buffer >>>= codeSize;
        } else code = buffer >> bits - codeSize & mask;
        bits -= codeSize;

        const start = written;
        if (code < 256) out[written++] = code;
        else if (code === 256) {
            codeSize = 9;
            mask = 511;
            limit = 512 - early;
            next = 258;
            previous = -1;
            continue;
        } else if (code === 257 || previous === -1 || code > next) break; // the end, or an invalid code
        else {
            // (the code being defined right now is the previous string and its own first byte, which the forward copy
            // reads after writing it)
            let from, length;
            if (code === next) {
                from = previousStart;
                length = start - previousStart + 1;
            } else {
                from = starts[code];
                length = lengths[code];
            }
            const stop = start + length > expected ? expected : start + length;
            if (length > 16 && from + length <= start) out.copyWithin(start, from, from + stop - start);
            else for (let i = from; written < stop;) out[written++] = out[i++];
            written = start + length;
        }

        if (previous !== -1 && next < 4096) {
            // the previous string and the first byte of this one, which follow each other in the output
            starts[next] = previousStart;
            lengths[next] = start - previousStart + 1;
            next++;
        }

        if (next >= limit && codeSize < 12) {
            codeSize++;
            mask = (1 << codeSize) - 1;
            limit = (1 << codeSize) - early;
        }
        previous = code;
        previousStart = start;
    }

    // (the bytes it read: byte counts can be larger than the data)
    budget.take(position, expected);
    return out.subarray(0, Math.min(written, expected));
}

function packBits(input: Uint8Array, expected: number, budget: ReadBudget): Uint8Array {
    const out = new Uint8Array(expected);
    let i = 0, o = 0;

    while (i < input.length && o < expected) {
        const n = input[i++];

        if (n < 128) {
            const count = Math.min(n + 1, expected - o, input.length - i);
            out.set(input.subarray(i, i + count), o);
            i += n + 1;
            o += count;
        } else if (n > 128) {
            const count = Math.min(257 - n, expected - o);
            out.fill(input[i++], o, o + count);
            o += count;
        }
    }

    budget.take(i, expected);
    return out.subarray(0, o);
}

function reverseBits(bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i++) {
        let b = bytes[i];
        b = (b & 0xf0) >> 4 | (b & 0x0f) << 4;
        b = (b & 0xcc) >> 2 | (b & 0x33) << 2;
        bytes[i] = (b & 0xaa) >> 1 | (b & 0x55) << 1;
    }
}

function undoHorizontalPredictor(bytes: Uint8Array, rowBytes: number, rows: number, samplesPerPixel: number, bps: number, little: boolean): void {
    if (bps === 8) {
        for (let r = 0; r < rows; r++)
            for (let i = r * rowBytes + samplesPerPixel, end = (r + 1) * rowBytes; i < end; i++)
                bytes[i] = bytes[i] + bytes[i - samplesPerPixel];
    } else if (bps === 16 || bps === 32) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const size = bps / 8;
        const get = size === 2 ? (o: number): number => view.getUint16(o, little) : (o: number): number => view.getUint32(o, little);
        const set = size === 2 ? (o: number, v: number): void => view.setUint16(o, v, little) : (o: number, v: number): void => view.setUint32(o, v >>> 0, little);
        const stride = samplesPerPixel * size;

        for (let r = 0; r < rows; r++)
            for (let o = r * rowBytes + stride, end = r * rowBytes + Math.floor(rowBytes / size) * size; o < end; o += size)
                set(o, get(o) + get(o - stride));
    } else throw new Error(`TIFF: horizontal predictor with ${bps}-bit samples is not supported`);
}

// floating point predictor: byte-wise differencing over byte planes (most significant first)
function undoFloatingPointPredictor(bytes: Uint8Array, rowBytes: number, rows: number, samplesPerPixel: number, bps: number): void {
    const size = bps / 8;
    const count = rowBytes / size;
    const tmp = new Uint8Array(rowBytes);

    for (let r = 0; r < rows; r++) {
        const row = bytes.subarray(r * rowBytes, (r + 1) * rowBytes);
        for (let i = samplesPerPixel; i < rowBytes; i++) row[i] = row[i] + row[i - samplesPerPixel];
        tmp.set(row);

        // reassemble the byte planes into little endian samples
        for (let n = 0; n < count; n++)
            for (let b = 0; b < size; b++)
                row[n * size + b] = tmp[(size - b - 1) * count + n];
    }
}

function copyBitsUnaligned(src: Uint8Array, srcBit: number, dst: Uint8Array, dstBit: number, count: number): void {
    for (let i = 0; i < count; i++, srcBit++, dstBit++) {
        const bit = src[srcBit >> 3] >> 7 - (srcBit & 7) & 1;
        if (bit) dst[dstBit >> 3] |= 0x80 >> (dstBit & 7);
        else dst[dstBit >> 3] &= ~(0x80 >> (dstBit & 7));
    }
}

function blitRGBA(src: Uint8Array, sw: number, sh: number, dst: Uint8Array, dw: number, dh: number, x0: number, y0: number): void {
    const w = Math.min(sw, dw - x0);
    for (let y = 0; y < sh && y0 + y < dh; y++)
        dst.set(src.subarray(y * sw * 4, (y * sw + w) * 4), ((y0 + y) * dw + x0) * 4);
}

type YCbCrConverter = (Y: number, Cb: number, Cr: number, out: Uint8Array, o: number) => void;

function ycbcrConversion(values: ValuesOf): YCbCrConverter {
    const [lr, lg, lb] = values(TAGS.YCbCrCoefficients, [0.299, 0.587, 0.114]);
    const reference = values(TAGS.ReferenceBlackWhite, [0, 255, 128, 255, 128, 255]);

    const scale = (v: number, black: number, white: number, center: boolean): number => (v - black) * (center ? 127 : 255) / (white - black || 1);

    return (Y: number, Cb: number, Cr: number, out: Uint8Array, o: number): void => {
        const y = scale(Y, reference[0], reference[1], false);
        const cb = scale(Cb, reference[2], reference[3], true);
        const cr = scale(Cr, reference[4], reference[5], true);

        const r = y + cr * (2 - 2 * lr);
        const b = y + cb * (2 - 2 * lb);
        const g = (y - lb * b - lr * r) / lg;

        out[o] = Math.min(255, Math.max(0, Math.round(r)));
        out[o + 1] = Math.min(255, Math.max(0, Math.round(g)));
        out[o + 2] = Math.min(255, Math.max(0, Math.round(b)));
    };
}

function ycbcrUnitsToRGBA(units: Uint8Array, width: number, height: number, h: number, v: number, convert: YCbCrConverter, pixels: Uint8Array): void {
    const unitsPerRow = Math.ceil(width / h);
    const unitSize = h * v + 2;

    for (let uy = 0; uy < Math.ceil(height / v); uy++)
        for (let ux = 0; ux < unitsPerRow; ux++) {
            const u = (uy * unitsPerRow + ux) * unitSize;
            const cb = units[u + h * v], cr = units[u + h * v + 1];

            for (let j = 0; j < v; j++)
                for (let i = 0; i < h; i++) {
                    const x = ux * h + i, y = uy * v + j;
                    if (x >= width || y >= height) continue;

                    const o = (y * width + x) * 4;
                    convert(units[u + j * h + i], cb, cr, pixels, o);
                    pixels[o + 3] = 0xff;
                }
        }
}

function cmykToRGB(c: number, k: number): number {
    const t = (255 - c) * k + 128;
    const v = 255 - (c + ((t >> 8) + t >> 8));
    return v < 0 ? 0 : v;
}

/** The first IFD's ImageWidth, ImageLength and Orientation, as decode reads them */
export function info(data: Uint8Array): { width: number, height: number, orientation: number } {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let little: boolean;
    if (data[0] === 0x49 && data[1] === 0x49) little = true;
    else if (data[0] === 0x4d && data[1] === 0x4d) little = false;
    else throw new Error('TIFF: invalid byte order');
    const version = view.getUint16(2, little);
    if (version !== 42 && version !== 43) throw new Error('TIFF: invalid version');
    const big = version === 43;
    const u64 = (offset: number): number => Number(view.getBigUint64(offset, little));
    const ifd = big ? u64(8) : view.getUint32(4, little);
    if (ifd + 2 > data.length) throw new Error('TIFF: invalid IFD offset');
    const count = big ? u64(ifd) : view.getUint16(ifd, little), size = big ? 20 : 12;
    const tags = new Map<number, number>();
    for (let i = 0; i < count; i++) {
        const entry = ifd + (big ? 8 : 2) + i * size;
        if (entry + size > data.length) break;
        const type = view.getUint16(entry + 2, little), value = entry + (big ? 12 : 8);
        // (SHORT, LONG or LONG8, inline: the fields read here have one value)
        const v = type === 3 ? view.getUint16(value, little) : type === 4 ? view.getUint32(value, little) : type === 16 ? u64(value) : undefined;
        if (v !== undefined) tags.set(view.getUint16(entry, little), v);
    }
    const width = tags.get(256), height = tags.get(257), orientation = tags.get(274) ?? 1;
    if (!width || !height) throw new Error('TIFF: missing image size');
    return { width, height, orientation: orientation >= 1 && orientation <= 8 ? orientation : 1 };
}
