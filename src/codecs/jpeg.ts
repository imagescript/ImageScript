/*!
 * JPEG codec. This software is based in part on the work of the Independent JPEG Group: the IDCT, FDCT, upsampling,
 * downsampling, color conversion, quantization, progressive refinement and encoding and optimal Huffman tables are
 * translated from libjpeg/libjpeg-turbo, and the progressive scans are chosen from mozjpeg's scan search (IJG license,
 * see licenses/README.ijg). The scan decoder follows the structure of pdf.js' jpg.js
 * (Copyright 2014 Mozilla Foundation, Apache License 2.0). See THIRD_PARTY_NOTICES.md
 */

import { ByteWriter } from '../util/bytes.ts';
import { MAX_PIXELS, LimitError, checkPixels, checkFormatSize } from '../util/limits.ts';
import { metadataOrientation } from './exif.ts';
import { concat } from '../util/mem.ts';
import { littleEndian } from '../util/alpha.ts';

// natural order index of the n-th zigzag coefficient
const ZIGZAG = Int32Array.of(
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
    12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
);

type Transform = 'gray' | 'rgb' | 'ycc' | 'ycck' | 'cmyk';

/** The bits the first lookup of a Huffman code covers */
const LOOKUP_BITS = 10, LOOKUP_MASK = (1 << LOOKUP_BITS) - 1;

interface HuffmanTable {
    /**
     * by the next LOOKUP_BITS bits: (value << 16 | total << 12 | length << 8 | symbol) for codes up to that length,
     * 0 = slow path. AC tables: `value` is the coefficient if its extra bits fit too (0 if not, it never is), and
     * `total` the length of both
     */
    lookup: Int32Array;
    maxCode: Int32Array;
    valueOffset: Int32Array;
    values: Uint8Array;
}

interface Component {
    id: number;
    h: number;
    v: number;
    tq: number;
    /** dimensions of the component's sample plane */
    width: number;
    height: number;
    blocksPerLine: number;
    blocksPerColumn: number;
    /** blocks are allocated for whole MCUs */
    blocksPerLineForMcu: number;
    blocksPerColumnForMcu: number;
    /**
     * progressive: the coefficients of all blocks. Sequential: of one row of MCUs (the component's v block rows),
     * which the decoder turns into `plane` (the samples) as soon as the row is complete
     */
    coefficients: Int16Array;
    /**
     * progressive: per block, the zigzag position of its last nonzero AC coefficient (0: none), so refinement passes
     * know where only zeros follow
     */
    last?: Uint8Array;
    /** sequential: the sample plane, and which of its block rows are done (the others stay mid gray) */
    plane?: Uint8Array;
    done?: Uint8Array;
    pred: number;
    dcTable?: HuffmanTable;
    acTable?: HuffmanTable;
    quantization?: Int32Array;
    /** the IDCT's output size (8, or 4/2/1 when decoding scaled down, see createFrame) */
    size: number;
    /** how much upsampling the component's samples need to reach the output (libjpeg's h/v_expand) */
    expandH: number;
    expandV: number;
}

interface Frame {
    progressive: boolean;
    width: number;
    height: number;
    components: Component[];
    hmax: number;
    vmax: number;
    mcusPerLine: number;
    mcusPerColumn: number;
    /** whether the chroma upsampling is libjpeg's fancy one (it isn't for 1/8 scale, as in libjpeg) */
    fancy: boolean;
    /** the work the scans may still do, see {@link charge} */
    work: number;
}

/**
 * The work of a frame's scans is counted in block visits: 1 for going past a block, more for searching its coefficients
 * or transforming it. A scan can cover the whole image in a few bytes (runs of empty blocks, or an early end), and
 * nothing in the format limits their number: each block may be visited SCAN_VISITS times, and each byte of the file and
 * the image as a whole pay for some more. The usual progressive scripts take about 10 scans and 25 visits per block, one
 * scan for each coefficient of each component takes 64
 */
const SCAN_VISITS = 80, BYTE_VISITS = 64, FREE_VISITS = 1 << 24;
/** The visits an IDCT counts as */
const IDCT_VISITS = 40;

function charge(frame: Frame, visits: number): void {
    frame.work -= visits;
    if (frame.work < 0) throw new LimitError('JPEG: too many scans for the size of the image and the file');
}

export interface DecodeOptions {
    /** overrides the color transform detected from JFIF/Adobe markers (used by TIFF) */
    transform?: 'ycc' | 'rgb' | 'cmyk' | null;
    /** the most pixels to decode */
    maxPixels?: number;
    /** decode at 1/scale of the size (1, 2, 4 or 8), with libjpeg's reduced-size IDCTs */
    scale?: number;
}

/**
 * The frame header's size and the orientation (the first Exif block's, or the first XMP packet's), as decode reads
 * them: the markers up to the first scan, without decoding anything
 */
export function header(data: Uint8Array): { width: number, height: number, orientation: number } {
    if (data[0] !== 0xff || data[1] !== 0xd8) throw new Error('JPEG: invalid signature');
    const u16 = (offset: number): number => data[offset] << 8 | data[offset + 1];
    let pos = 2, width = 0, height = 0;
    let exif: Uint8Array | undefined, xmp: Uint8Array | undefined;
    while (pos < data.length) {
        if (data[pos] !== 0xff) {
            pos++;
            continue;
        }
        const marker = data[pos + 1];
        if (marker === 0xff || marker === 0x00 || marker === undefined) {
            pos++;
            continue;
        }
        pos += 2;
        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
        if (marker === 0xd9 || marker === 0xda) break;
        const length = u16(pos), start = pos + 2, end = pos + length;
        if (end > data.length) throw new Error('JPEG: unexpected end of data');
        // (every SOF but DHT, JPG and DAC; the decoder refuses the lossless, hierarchical and arithmetic ones)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            if (width) throw new Error('JPEG: multiple frames are not supported');
            if (end - start < 6) throw new Error('JPEG: truncated frame header');
            height = u16(start + 1);
            width = u16(start + 3);
        } else if (marker === 0xe1) {
            if (isExif(data, start, end)) exif ??= data.subarray(start, end);
            else if (isXMP(data, start, end)) xmp ??= data.subarray(start + XMP_NAMESPACE.length, end);
        }
        pos = end;
    }
    if (!width) throw new Error('JPEG: missing frame header');
    if (!height) throw new Error('JPEG: DNL markers are not supported');
    return { width, height, orientation: metadataOrientation(exif, xmp) };
}

function clamp8(v: number): number {
    return v < 0 ? 0 : v > 255 ? 255 : v;
}

// ---------------------------------------------------------------------------
// decoder
// ---------------------------------------------------------------------------

/**
 * Decodes a JPEG into 8-bit RGBA pixel data
 * Supports baseline, extended and progressive huffman coded JPEGs with any
 * sampling factors, restart intervals and grayscale, YCbCr, RGB, CMYK and YCCK color
 * The output matches libjpeg's defaults (islow IDCT, fancy upsampling)
 * @param {Uint8Array} data
 * @param {{transform?: 'ycc'|'rgb'|'cmyk'}} [options] overrides the color transform detected from JFIF/Adobe markers (used by TIFF)
 * @return {{width: number, height: number, pixels: Uint8Array}}
 */
export function decode(data: Uint8Array, { transform, maxPixels = MAX_PIXELS, scale = 1 }: DecodeOptions = {}): { width: number, height: number, pixels: Uint8Array, orientation: number, icc?: Uint8Array } {
    const { frame, adobe, jfif, exif, xmp, icc } = readFrame(data, maxPixels, scale);
    return { width: frame.width, height: frame.height, pixels: output(frame, adobe, jfif, transform), orientation: metadataOrientation(exif, xmp), icc };
}

/**
 * Decodes a JPEG to the samples of its components, interleaved, without any color conversion (subsampled components
 * are upsampled): for TIFF, whose tags say what the samples are
 */
export function decodeSamples(data: Uint8Array, maxPixels = MAX_PIXELS): { width: number, height: number, components: number, samples: Uint8Array } {
    const { frame } = readFrame(data, maxPixels, 1);
    const { width, height } = frame, count = frame.components.length;
    const samples = new Uint8Array(width * height * count);

    for (let c = 0; c < count; c++) {
        const plane = upsample(frame.components[c], frame);
        for (let y = 0, o = c; y < height; y++) {
            plane.fill?.(y);
            for (let x = 0, i = y * plane.stride; x < width; x++, i++, o += count) samples[o] = plane.samples[i];
        }
    }
    return { width, height, components: count, samples };
}

interface DecodedFrame {
    frame: Frame;
    adobe: { transform: number } | null;
    jfif: boolean;
    exif?: Uint8Array;
    xmp?: Uint8Array;
    icc?: Uint8Array;
}

// reads all markers and scans: the frame with its components' coefficients or samples, and what the markers say
function readFrame(data: Uint8Array, maxPixels: number, scale: number): DecodedFrame {
    if (data[0] !== 0xff || data[1] !== 0xd8) throw new Error('JPEG: invalid signature');

    const quantizationTables: Int32Array[] = [];
    const dcTables: HuffmanTable[] = [];
    const acTables: HuffmanTable[] = [];
    let frame: Frame | null = null;
    let adobe: { transform: number } | null = null;
    let jfif = false;
    // the first Exif block (it holds the orientation; later ones don't count) and the first XMP packet
    let exif: Uint8Array | undefined, xmp: Uint8Array | undefined;
    // the ICC profile's parts (APP2 ICC_PROFILE segments) by their sequence numbers
    const profile: Uint8Array[] = [];
    let restartInterval = 0;
    let scans = 0;
    let pos = 2;

    const u16 = (offset: number): number => data[offset] << 8 | data[offset + 1];

    while (pos < data.length) {
        // find the next marker, skipping fill bytes and stray data
        if (data[pos] !== 0xff) {
            pos++;
            continue;
        }

        const marker = data[pos + 1];
        if (marker === 0xff || marker === 0x00 || marker === undefined) {
            pos++;
            continue;
        }

        pos += 2;

        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
        if (marker === 0xd9) break;

        const length = u16(pos);
        const start = pos + 2;
        const end = pos + length;
        if (end > data.length) throw new Error('JPEG: unexpected end of data');

        switch (marker) {
            case 0xdb: { // DQT
                let p = start;
                while (p < end) {
                    const precision = data[p] >> 4;
                    const id = data[p++] & 15;
                    const table = new Int32Array(64);

                    for (let k = 0; k < 64; k++) {
                        table[ZIGZAG[k]] = precision ? u16(p) : data[p];
                        p += precision ? 2 : 1;
                    }

                    quantizationTables[id] = table;
                }
                break;
            }

            case 0xc4: { // DHT
                let p = start;
                while (p < end) {
                    const tableClass = data[p] >> 4;
                    const id = data[p++] & 15;
                    const counts = data.subarray(p, p + 16);
                    p += 16;

                    let total = 0;
                    for (let i = 0; i < 16; i++) total += counts[i];

                    const table = buildHuffmanTable(counts, data.subarray(p, p + total), tableClass !== 0);
                    p += total;
                    (tableClass === 0 ? dcTables : acTables)[id] = table;
                }
                break;
            }

            case 0xdd: // DRI
                restartInterval = u16(start);
                break;

            case 0xc0: case 0xc1: case 0xc2: { // SOF baseline, extended, progressive
                if (frame) throw new Error('JPEG: multiple frames are not supported');
                if (end - start < 6) throw new Error('JPEG: truncated frame header');
                if (data[start] !== 8) throw new Error(`JPEG: ${data[start]}-bit precision is not supported`);
                checkPixels(u16(start + 3), u16(start + 1), maxPixels);
                frame = createFrame(marker === 0xc2, u16(start + 1), u16(start + 3), data.subarray(start + 5, end), data.length - end, scale);
                break;
            }

            case 0xc3: case 0xc5: case 0xc6: case 0xc7:
            case 0xc9: case 0xca: case 0xcb: case 0xcd: case 0xce: case 0xcf:
                throw new Error(marker === 0xc3 || marker === 0xc7 || marker === 0xcb || marker === 0xcf
                    ? 'JPEG: lossless JPEGs are not supported'
                    : marker >= 0xc9 ? 'JPEG: arithmetic coding is not supported' : 'JPEG: hierarchical JPEGs are not supported');

            case 0xe0: // APP0
                if (data[start] === 0x4a && data[start + 1] === 0x46 && data[start + 2] === 0x49 && data[start + 3] === 0x46 && data[start + 4] === 0) jfif = true;
                break;

            case 0xe1: // APP1: "Exif\0" and the Exif data, or the XMP namespace URI, a zero byte and the XMP packet
                if (isExif(data, start, end)) exif ??= data.subarray(start, end);
                else if (isXMP(data, start, end)) xmp ??= data.subarray(start + XMP_NAMESPACE.length, end);
                break;

            case 0xe2: // APP2, "ICC_PROFILE\0", sequence number (from 1), count, data
                if (length >= 16 && String.fromCharCode(...data.subarray(start, start + 12)) === 'ICC_PROFILE\0' && data[start + 12] >= 1)
                    profile[data[start + 12] - 1] ??= data.subarray(start + 14, end);
                break;

            case 0xee: // APP14
                if (length >= 14 && data[start] === 0x41 && data[start + 1] === 0x64 && data[start + 2] === 0x6f && data[start + 3] === 0x62 && data[start + 4] === 0x65)
                    adobe = { transform: data[start + 11] };
                break;

            case 0xda: { // SOS
                if (!frame) throw new Error('JPEG: scan before frame header');
                if (frame.height === 0) throw new Error('JPEG: DNL markers are not supported');

                const count = data[start];
                const components = [];
                let p = start + 1;

                for (let i = 0; i < count; i++) {
                    const component = frame.components.find(c => c.id === data[p]);
                    if (!component) throw new Error('JPEG: scan references unknown component');

                    component.dcTable = dcTables[data[p + 1] >> 4];
                    component.acTable = acTables[data[p + 1] & 15];
                    // latch the quantization table on first use, it may be redefined afterwards
                    if (!component.quantization) {
                        const table = quantizationTables[component.tq];
                        if (!table) throw new Error('JPEG: missing quantization table');
                        component.quantization = table.slice();
                    }

                    components.push(component);
                    p += 2;
                }

                const spectralStart = data[p];
                const spectralEnd = data[p + 1];
                const successiveHigh = data[p + 2] >> 4;
                const successiveLow = data[p + 2] & 15;

                // (a damaged header without components: nothing to decode)
                if (!count) break;

                scans++;
                pos = decodeScan(data, end, frame, components, restartInterval, spectralStart, spectralEnd, successiveHigh, successiveLow);
                continue;
            }
        }

        pos = end;
    }

    if (!frame) throw new Error('JPEG: missing frame header');
    if (!scans) throw new Error('JPEG: no image data (the file is truncated)');
    // (the profile only if no part is missing)
    const icc = profile.length && Array.from(profile).every(Boolean) ? concat(profile) : undefined;
    if (scale > 1) {
        // the output size and each component's sample size after scaling (libjpeg's jdiv_round_up)
        for (const c of frame.components) {
            c.width = Math.ceil(frame.width * c.h * c.size / (frame.hmax * 8));
            c.height = Math.ceil(frame.height * c.v * c.size / (frame.vmax * 8));
        }
        frame.width = Math.ceil(frame.width / scale);
        frame.height = Math.ceil(frame.height / scale);
    }
    return { frame, adobe, jfif, exif, xmp, icc };
}

// the start of an APP1 segment with an XMP packet: its namespace URI and a zero byte
const XMP_NAMESPACE = Array.from('http://ns.adobe.com/xap/1.0/\0', c => c.charCodeAt(0));

// whether an APP1 segment's data is Exif ("Exif\0" and the Exif data)
function isExif(data: Uint8Array, start: number, end: number): boolean {
    return end - start >= 6 && data[start] === 0x45 && data[start + 1] === 0x78 && data[start + 2] === 0x69 && data[start + 3] === 0x66 && data[start + 4] === 0;
}

// whether an APP1 segment's data is an XMP packet (after the namespace URI and a zero byte)
function isXMP(data: Uint8Array, start: number, end: number): boolean {
    return end - start > XMP_NAMESPACE.length && XMP_NAMESPACE.every((c, i) => data[start + i] === c);
}

function createFrame(progressive: boolean, height: number, width: number, componentData: Uint8Array, available: number, scale = 1): Frame {
    const count = componentData[0];
    const sampling: Array<{ id: number, h: number, v: number, tq: number }> = [];

    for (let i = 0; i < count; i++) {
        const p = 1 + i * 3;
        sampling.push({ id: componentData[p], h: componentData[p + 1] >> 4 || 1, v: componentData[p + 1] & 15 || 1, tq: componentData[p + 2] });
    }

    if (!width || !sampling.length) throw new Error('JPEG: invalid dimensions');
    // (gray, YCbCr/RGB and CMYK have up to 4)
    if (sampling.length > 4) throw new Error(`JPEG: ${sampling.length} components are not supported`);

    const hmax = Math.max(...sampling.map(c => c.h));
    const vmax = Math.max(...sampling.map(c => c.v));
    const mcusPerLine = Math.ceil(width / (8 * hmax));
    const mcusPerColumn = Math.ceil(height / (8 * vmax));
    // a sequential scan codes every block in 2 bits at least (a DC and an end-of-block code): a file with fewer bytes
    // after the frame header than its blocks need is cut off, and is refused before the planes are allocated (a 19 KB
    // file declaring 16383x16383 took 16 s and 1.1 GB to end the same way). Progressive scans can skip runs of blocks
    if (!progressive) {
        let blocks = 0;
        for (const c of sampling) blocks += Math.ceil(Math.ceil(width * c.h / hmax) / 8) * Math.ceil(Math.ceil(height * c.v / vmax) / 8);
        if (blocks * 2 > available * 8) throw new Error('JPEG: the scan data is truncated');
    }

    // the smallest IDCT size (libjpeg's min_DCT_scaled_size), and per component the size libjpeg-turbo picks
    // (jdmaster.c): subsampled chroma gets a larger IDCT instead of upsampling where the factors allow
    const min = 8 / scale;
    const sizeOf = (c: { h: number, v: number }): number => {
        let size = min;
        while (size < 8 && (hmax * min) % (c.h * size * 2) === 0 && (vmax * min) % (c.v * size * 2) === 0) size *= 2;
        return size;
    };
    const components = sampling.map((c): Component => {
        const componentWidth = Math.ceil(width * c.h / hmax);
        const componentHeight = Math.ceil(height * c.v / vmax);
        const blocksPerLineForMcu = mcusPerLine * c.h;
        const blocksPerColumnForMcu = mcusPerColumn * c.v;
        const size = sizeOf(c);

        return {
            ...c,
            width: componentWidth,
            height: componentHeight,
            blocksPerLine: Math.ceil(componentWidth / 8),
            blocksPerColumn: Math.ceil(componentHeight / 8),
            blocksPerLineForMcu,
            blocksPerColumnForMcu,
            // progressive scans refine all coefficients, sequential ones are done with a row of MCUs at a time
            coefficients: new Int16Array(blocksPerLineForMcu * (progressive ? blocksPerColumnForMcu : c.v) * 64),
            last: progressive ? new Uint8Array(blocksPerLineForMcu * blocksPerColumnForMcu) : undefined,
            plane: progressive ? undefined : new Uint8Array(blocksPerLineForMcu * size * blocksPerColumnForMcu * size),
            done: progressive ? undefined : new Uint8Array(blocksPerColumnForMcu),
            pred: 0,
            size,
            expandH: hmax * min / (c.h * size),
            expandV: vmax * min / (c.v * size)
        };
    });

    let blocks = 0;
    for (const c of components) blocks += c.blocksPerLineForMcu * c.blocksPerColumnForMcu;
    const work = blocks * SCAN_VISITS + available * BYTE_VISITS + FREE_VISITS;
    return { progressive, width, height, components, hmax, vmax, mcusPerLine, mcusPerColumn, fancy: min > 1, work };
}

function buildHuffmanTable(counts: Uint8Array, symbols: Uint8Array, ac: boolean): HuffmanTable {
    const lookup = new Int32Array(1 << LOOKUP_BITS);
    const maxCode = new Int32Array(18).fill(-1);
    const valueOffset = new Int32Array(17);
    const values = Uint8Array.from(symbols);

    let code = 0, k = 0;
    for (let length = 1; length <= 16; length++) {
        valueOffset[length] = k - code;

        for (let i = 0; i < counts[length - 1]; i++, k++, code++) {
            // (a damaged table can have more codes than fit the length)
            if (length <= LOOKUP_BITS && code < 1 << length) {
                const entry = length << 8 | values[k], extra = values[k] & 15;
                let shift = LOOKUP_BITS - length, o = code << shift;
                if (ac && extra && extra <= shift) {
                    // each value of the extra bits: the lower half are the negative ones
                    shift -= extra;
                    const half = 1 << extra - 1, total = length + extra << 12;
                    for (let v = 0; v < half * 2; v++) {
                        const packed = (v < half ? v - half * 2 + 1 : v) << 16 | total | entry;
                        for (let j = 0; j < 1 << shift; j++) lookup[o++] = packed;
                    }
                } else for (let j = 0; j < 1 << shift; j++) lookup[o++] = entry;
            }
        }

        if (counts[length - 1]) maxCode[length] = code - 1;
        code <<= 1;
    }

    maxCode[17] = 0x7fffffff;
    return { lookup, maxCode, valueOffset, values };
}

function decodeScan(data: Uint8Array, offset: number, frame: Frame, components: Component[], restartInterval: number, ss: number, se: number, ah: number, al: number): number {
    // bit reader state
    let pos = offset;
    let buffer = 0, bits = 0;
    // the zero bytes fed after the scan's data ran out (the end of the file, or a marker): a scan that reads any of
    // them is cut off
    let padding = 0;

    const fill = (): void => {
        while (bits <= 24) {
            let byte = 0, fed = false;
            if (pos < data.length) {
                byte = data[pos];
                if (byte === 0xff) {
                    const next = data[pos + 1];
                    if (next === 0x00) pos += 2;
                    else fed = true; // marker reached, feed zeros
                } else pos++;
            } else fed = true;
            if (fed) { byte = 0; padding++; }

            buffer = buffer << 8 | byte;
            bits += 8;
        }
    };

    const getBits = (n: number): number => {
        if (bits < n) fill();
        bits -= n;
        return buffer >>> bits & (1 << n) - 1;
    };

    const getBit = (): number => {
        if (bits < 1) fill();
        return buffer >>> --bits & 1;
    };

    // corrupt entropy data (an invalid code): with restart markers, the rest of the interval is left empty and the next
    // marker resyncs the decoder, like libjpeg does; without them, nothing can
    let broken = false;
    const huffman = (table: HuffmanTable | undefined): number => {
        if (!table) throw new Error('JPEG: missing huffman table');
        if (bits < 16) fill();
        const entry = table.lookup[buffer >>> bits - LOOKUP_BITS & LOOKUP_MASK];

        if (entry) {
            bits -= entry >> 8 & 15;
            return entry & 255;
        }

        let length = LOOKUP_BITS + 1;
        let code = buffer >>> bits - length & (1 << length) - 1;
        while (code > table.maxCode[length]) {
            if (++length > 16) {
                if (!restartInterval) throw new Error('JPEG: invalid huffman code');
                broken = true;
                return 0;
            }
            code = buffer >>> bits - length & (1 << length) - 1;
        }

        bits -= length;
        return table.values[code + table.valueOffset[length]];
    };

    const extend = (value: number, size: number): number => value < 1 << size - 1 ? value + (-1 << size) + 1 : value;
    const receiveExtend = (size: number): number => size ? extend(getBits(size), size) : 0;

    // (the bits read are the real ones first, then the fed zeros: the ones still in the buffer are the last of those)
    const checkComplete = (): void => {
        if (padding * 8 > bits) throw new Error('JPEG: the scan data is truncated');
    };

    let eobrun = 0;

    const raise = (component: Component, offset: number, k: number): void => {
        const last = component.last as Uint8Array;
        if (k > last[offset >> 6]) last[offset >> 6] = k;
    };

    const decodeDCFirst = (component: Component, offset: number): void => {
        const t = huffman(component.dcTable);
        component.coefficients[offset] = (component.pred += receiveExtend(t)) * (1 << al);
    };

    const decodeDCSuccessive = (component: Component, offset: number): void => {
        if (getBit()) component.coefficients[offset] |= 1 << al;
    };

    const decodeACFirst = (component: Component, offset: number): void => {
        if (eobrun > 0) {
            eobrun--;
            return;
        }

        const coefficients = component.coefficients;
        for (let k = ss; k <= se;) {
            const rs = huffman(component.acTable);
            const s = rs & 15, r = rs >> 4;

            if (s === 0) {
                if (r < 15) {
                    eobrun = (1 << r) - 1;
                    if (r) eobrun += getBits(r);
                    break;
                }

                k += 16;
                continue;
            }

            k += r;
            if (k > 63) break;
            raise(component, offset, k);
            coefficients[offset + ZIGZAG[k++]] = receiveExtend(s) * (1 << al);
        }
    };

    const decodeACSuccessive = (component: Component, offset: number): void => {
        const coefficients = component.coefficients;
        const p1 = 1 << al;
        const m1 = -1 << al;
        let k = ss;

        if (eobrun === 0) {
            for (; k <= se; k++) {
                const rs = huffman(component.acTable);
                let r = rs >> 4;
                let s = rs & 15;

                if (s) s = getBit() ? p1 : m1;
                else if (r !== 15) {
                    eobrun = 1 << r;
                    if (r) eobrun += getBits(r);
                    break;
                }

                // skip r zero coefficients, refining the nonzero ones passed on the way
                do {
                    const z = offset + ZIGZAG[k];
                    const c = coefficients[z];

                    if (c !== 0) {
                        if (getBit() && (c & p1) === 0) coefficients[z] = c >= 0 ? c + p1 : c + m1;
                    } else if (--r < 0) break;

                    k++;
                } while (k <= se);

                if (s && k <= se) {
                    raise(component, offset, k);
                    coefficients[offset + ZIGZAG[k]] = s;
                }
            }
        }

        if (eobrun > 0) {
            for (; k <= se; k++) {
                const z = offset + ZIGZAG[k];
                const c = coefficients[z];
                if (c !== 0 && getBit() && (c & p1) === 0) coefficients[z] = c >= 0 ? c + p1 : c + m1;
            }

            eobrun--;
        }
    };

    // (sequential scans: decodeSequential)
    const decodeBlock = ss === 0 ? (ah === 0 ? decodeDCFirst : decodeDCSuccessive)
            : (ah === 0 ? decodeACFirst : decodeACSuccessive);

    const single = components.length === 1;
    const total = single
        ? components[0].blocksPerLine * components[0].blocksPerColumn
        : frame.mcusPerLine * frame.mcusPerColumn;
    const interval = restartInterval || total;
    // sequential scans keep one row of MCUs (of a single component's scan: one block row), turned into samples once
    // it's complete or the scan ends: the block row it starts at, -1 without one
    const sequential = !frame.progressive;
    let pending = -1;
    const finish = (): void => {
        if (pending < 0) return;
        for (const c of components) charge(frame, c.blocksPerLine * (single ? 1 : c.v) * IDCT_VISITS);
        for (const component of components) render(component, single ? pending : pending * component.v, single ? 1 : component.v);
        pending = -1;
    };

    // (a progressive scan's visits: the refinement of a band looks for the nonzero coefficients in it)
    let visits = total;
    if (!sequential) {
        const perBlock = ss > 0 && ah > 0 ? 1 + Math.max(0, Math.min(se, 63) - ss) / 4 : 1;
        visits = single ? total * perBlock : Math.max(total, total * components.reduce((n, c) => n + c.h * c.v, 0) * perBlock);
    }
    charge(frame, visits);
    for (const component of components) component.pred = 0;

    const perRow = single ? components[0].blocksPerLine : frame.mcusPerLine;
    const reader: BitReader = { pos: 0, buffer: 0, bits: 0, padding: 0, broken: false, eobrun: 0 };
    for (let unit = 0; unit < total;) {
        for (let n = 0; n < interval && unit < total; n++, unit++) {
            // sequential scans decode runs of MCUs up to the end of a row (or of the restart interval) at once
            if (sequential && !broken) {
                const count = Math.min(interval - n, perRow - unit % perRow, total - unit);
                pending = unit / perRow | 0;
                reader.pos = pos;
                reader.buffer = buffer;
                reader.bits = bits;
                reader.padding = padding;
                const decoded = decodeSequential(data, reader, components, single, unit % perRow, count, restartInterval !== 0);
                ({ pos, buffer, bits, padding, broken } = reader);
                // (the loop's increment counts the last of them)
                unit += decoded - 1;
                n += decoded - 1;
                if ((unit + 1) % perRow === 0) finish();
                continue;
            }

            // and progressive AC scans (of one component) runs of blocks up to the end of the restart interval
            if (!sequential && single && ss > 0 && !broken) {
                const count = Math.min(interval - n, total - unit);
                reader.pos = pos;
                reader.buffer = buffer;
                reader.bits = bits;
                reader.padding = padding;
                reader.eobrun = eobrun;
                const decoded = decodeProgressive(data, reader, components[0], ah === 0, ss, se, al, unit, count, restartInterval !== 0);
                ({ pos, buffer, bits, padding, broken, eobrun } = reader);
                unit += decoded - 1;
                n += decoded - 1;
                continue;
            }

            if (single) {
                const component = components[0];
                const row = unit / component.blocksPerLine | 0;
                const column = unit % component.blocksPerLine;
                if (sequential) {
                    pending = row;
                    if (column === component.blocksPerLine - 1) finish();
                } else if (!broken) decodeBlock(component, (row * component.blocksPerLineForMcu + column) * 64);
            } else {
                const mcuRow = unit / frame.mcusPerLine | 0;
                const mcuColumn = unit % frame.mcusPerLine;
                if (sequential) pending = mcuRow;

                for (const component of components)
                    for (let v = 0; v < component.v; v++)
                        for (let h = 0; h < component.h; h++) {
                            const row = sequential ? v : mcuRow * component.v + v;
                            const column = mcuColumn * component.h + h;
                            if (!broken) decodeBlock(component, (row * component.blocksPerLineForMcu + column) * 64);
                        }
                if (sequential && mcuColumn === frame.mcusPerLine - 1) finish();
            }
        }

        if (unit >= total) break;

        // restart: discard remaining bits and expect an RSTn marker. An interval whose data ran out early (the zeros fed
        // at the marker were read) is damage like a bad code when a marker follows, a cut-off scan when none does
        const short = !broken && padding * 8 > bits;
        broken = false;
        bits = 0;
        buffer = 0;
        padding = 0;
        while (pos + 1 < data.length && !(data[pos] === 0xff && data[pos + 1] >= 0xd0 && data[pos + 1] <= 0xd7)) {
            // a different marker means the scan ended early
            if (data[pos] === 0xff && data[pos + 1] !== 0x00 && data[pos + 1] !== 0xff) {
                if (short) throw new Error('JPEG: the scan data is truncated');
                finish();
                return pos;
            }
            pos++;
        }

        if (pos + 1 >= data.length) {
            if (short) throw new Error('JPEG: the scan data is truncated');
            finish();
            return pos;
        }
        pos += 2;
        eobrun = 0;
        for (const component of components) component.pred = 0;
    }

    if (!broken) checkComplete();
    finish();
    return pos;
}

interface BitReader {
    pos: number;
    buffer: number;
    bits: number;
    padding: number;
    broken: boolean;
    /** progressive AC scans: the blocks left in the current end-of-band run */
    eobrun: number;
}

/**
 * Decodes `count` MCUs of a sequential scan from MCU column `column` on (or blocks, for a single component's scan) into
 * the components' coefficient buffers, with the bit reader of decodeScan in local variables (decodeScan's are shared
 * by its closures). Stops after the MCU in which a code is invalid (`broken`, with restart markers: that block's
 * remaining codes are still decoded, the other blocks of the restart interval are left empty)
 * @return the MCUs decoded
 */
function decodeSequential(data: Uint8Array, reader: BitReader, components: Component[], single: boolean, column: number, count: number, resync: boolean): number {
    let { pos, buffer, bits, padding } = reader;
    let broken = false;
    const length = data.length;

    let m = 0;
    for (; m < count && !broken; m++) {
        for (let c = 0; c < components.length && !broken; c++) {
            const component = components[c];
            const blocksAcross = single ? 1 : component.h, blocksDown = single ? 1 : component.v;
            const coefficients = component.coefficients;

            for (let v = 0; v < blocksDown && !broken; v++)
                for (let h = 0; h < blocksAcross && !broken; h++) {
                    const offset = single ? (column + m) * 64 : (v * component.blocksPerLineForMcu + (column + m) * component.h + h) * 64;

                    // the DC: a huffman coded size, then that many bits
                    let table = component.dcTable;
                    if (!table) throw new Error('JPEG: missing huffman table');
                    for (let k = 0; k < 64;) {
                        if (bits < 16) {
                            while (bits <= 24) {
                                let byte = 0;
                                if (pos < length) {
                                    byte = data[pos];
                                    if (byte === 0xff) {
                                        if (data[pos + 1] === 0x00) pos += 2;
                                        else { byte = 0; padding++; } // marker reached, feed zeros
                                    } else pos++;
                                } else padding++;
                                buffer = buffer << 8 | byte;
                                bits += 8;
                            }
                        }

                        let symbol;
                        const entry = table.lookup[buffer >>> bits - LOOKUP_BITS & LOOKUP_MASK];
                        // an AC coefficient with its extra bits (not after a run past the end: those aren't read)
                        if (entry >> 16 && k + (entry >> 4 & 15) < 64) {
                            bits -= entry >> 12 & 15;
                            k += entry >> 4 & 15;
                            coefficients[offset + ZIGZAG[k++]] = entry >> 16;
                            continue;
                        }
                        if (entry) {
                            bits -= entry >> 8 & 15;
                            symbol = entry & 255;
                        } else {
                            let size = LOOKUP_BITS + 1;
                            let code = buffer >>> bits - size & (1 << size) - 1;
                            while (code > table.maxCode[size] && size <= 16) {
                                if (++size > 16) break;
                                code = buffer >>> bits - size & (1 << size) - 1;
                            }
                            if (size > 16) {
                                if (!resync) throw new Error('JPEG: invalid huffman code');
                                broken = true;
                                symbol = 0;
                            } else {
                                bits -= size;
                                symbol = table.values[code + table.valueOffset[size]];
                            }
                        }

                        // the extra bits: the DC difference, or the AC coefficient after a run of zeros (an end of block
                        // or a run of 16 zeros has none, neither has a run past the end)
                        let extra = symbol;
                        if (k > 0) {
                            extra = symbol & 15;
                            if (extra === 0) {
                                if (symbol >> 4 < 15) break; // end of block
                                k += 16;
                                continue;
                            }
                            k += symbol >> 4;
                            if (k > 63) break;
                        }
                        let value = 0;
                        if (extra) {
                            if (bits < extra) {
                                while (bits <= 24) {
                                    let byte = 0;
                                    if (pos < length) {
                                        byte = data[pos];
                                        if (byte === 0xff) {
                                            if (data[pos + 1] === 0x00) pos += 2;
                                            else { byte = 0; padding++; }
                                        } else pos++;
                                    } else padding++;
                                    buffer = buffer << 8 | byte;
                                    bits += 8;
                                }
                            }
                            bits -= extra;
                            value = buffer >>> bits & (1 << extra) - 1;
                            if (value < 1 << extra - 1) value += (-1 << extra) + 1;
                        }

                        if (k === 0) {
                            coefficients[offset] = component.pred += value;
                            table = component.acTable;
                            if (!table) throw new Error('JPEG: missing huffman table');
                            k = 1;
                            continue;
                        }

                        coefficients[offset + ZIGZAG[k++]] = value;
                    }
                }
        }
    }

    reader.pos = pos;
    reader.buffer = buffer;
    reader.bits = bits;
    reader.padding = padding;
    reader.broken = broken;
    return m;
}

/**
 * Decodes the blocks `unit` to `unit + count - 1` of a progressive AC scan (always of one component): its first scan
 * of the coefficients ss to se (`first`), or a refinement scan of them; the same as decodeScan's decodeACFirst and
 * decodeACSuccessive, with the bit reader in local variables. Stops after the block in which a code is invalid
 * @return the blocks decoded
 */
function decodeProgressive(data: Uint8Array, reader: BitReader, component: Component, first: boolean, ss: number, se: number, al: number, unit: number, count: number, resync: boolean): number {
    let { pos, buffer, bits, padding, eobrun } = reader;
    let broken = false;
    const length = data.length;
    const coefficients = component.coefficients, line = component.blocksPerLine, stride = component.blocksPerLineForMcu;
    const last = component.last as Uint8Array;
    // (a damaged scan header can ask for positions past 63: those aren't zeros, they don't exist, and the refinement
    // reads a bit for each, as it always did)
    const bounded = se <= 63;
    const p1 = 1 << al, m1 = -1 << al;

    let b = 0;
    for (; b < count && !broken; b++) {
        const offset = (((unit + b) / line | 0) * stride + (unit + b) % line) * 64;

        if (first) {
            if (eobrun > 0) {
                eobrun--;
                continue;
            }
            for (let k = ss; k <= se;) {
                const table = component.acTable;
                if (!table) throw new Error('JPEG: missing huffman table');
                let rs: number;
                if (bits < 16) {
                    while (bits <= 24) {
                        let byte = 0;
                        if (pos < length) {
                            byte = data[pos];
                            if (byte === 0xff) {
                                if (data[pos + 1] === 0x00) pos += 2;
                                else { byte = 0; padding++; }
                            } else pos++;
                        } else padding++;
                        buffer = buffer << 8 | byte;
                        bits += 8;
                    }
                }
                const entry = table.lookup[buffer >>> bits - LOOKUP_BITS & LOOKUP_MASK];
                if (entry >> 16 && k + (entry >> 4 & 15) < 64) {
                    bits -= entry >> 12 & 15;
                    k += entry >> 4 & 15;
                    if (k > last[offset >> 6]) last[offset >> 6] = k;
                    coefficients[offset + ZIGZAG[k++]] = (entry >> 16) * p1;
                    continue;
                }
                if (entry) {
                    bits -= entry >> 8 & 15;
                    rs = entry & 255;
                } else {
                    let size = LOOKUP_BITS + 1;
                    let code = buffer >>> bits - size & (1 << size) - 1;
                    while (code > table.maxCode[size] && size <= 16) {
                        if (++size > 16) break;
                        code = buffer >>> bits - size & (1 << size) - 1;
                    }
                    if (size > 16) {
                        if (!resync) throw new Error('JPEG: invalid huffman code');
                        broken = true;
                        rs = 0;
                    } else {
                        bits -= size;
                        rs = table.values[code + table.valueOffset[size]];
                    }
                }
                const s = rs & 15, r = rs >> 4;
                if (s === 0) {
                    if (r < 15) {
                        eobrun = (1 << r) - 1;
                        if (r) {
                            if (bits < r) {
                                while (bits <= 24) {
                                    let byte = 0;
                                    if (pos < length) {
                                        byte = data[pos];
                                        if (byte === 0xff) {
                                            if (data[pos + 1] === 0x00) pos += 2;
                                            else { byte = 0; padding++; }
                                        } else pos++;
                                    } else padding++;
                                    buffer = buffer << 8 | byte;
                                    bits += 8;
                                }
                            }
                            bits -= r;
                            const extra = buffer >>> bits & (1 << r) - 1;
                            eobrun += extra;
                        }
                        break;
                    }
                    k += 16;
                    continue;
                }
                k += r;
                if (k > 63) break;
                let value: number;
                if (bits < s) {
                    while (bits <= 24) {
                        let byte = 0;
                        if (pos < length) {
                            byte = data[pos];
                            if (byte === 0xff) {
                                if (data[pos + 1] === 0x00) pos += 2;
                                else { byte = 0; padding++; }
                            } else pos++;
                        } else padding++;
                        buffer = buffer << 8 | byte;
                        bits += 8;
                    }
                }
                bits -= s;
                value = buffer >>> bits & (1 << s) - 1;
                if (value < 1 << s - 1) value += (-1 << s) + 1;
                if (k > last[offset >> 6]) last[offset >> 6] = k;
                coefficients[offset + ZIGZAG[k++]] = value * (1 << al);
            }
            continue;
        }

        let k = ss;
        if (eobrun === 0) {
            for (; k <= se; k++) {
                const table = component.acTable;
                if (!table) throw new Error('JPEG: missing huffman table');
                let rs: number;
                if (bits < 16) {
                    while (bits <= 24) {
                        let byte = 0;
                        if (pos < length) {
                            byte = data[pos];
                            if (byte === 0xff) {
                                if (data[pos + 1] === 0x00) pos += 2;
                                else { byte = 0; padding++; }
                            } else pos++;
                        } else padding++;
                        buffer = buffer << 8 | byte;
                        bits += 8;
                    }
                }
                const entry = table.lookup[buffer >>> bits - LOOKUP_BITS & LOOKUP_MASK];
                if (entry) {
                    bits -= entry >> 8 & 15;
                    rs = entry & 255;
                } else {
                    let size = LOOKUP_BITS + 1;
                    let code = buffer >>> bits - size & (1 << size) - 1;
                    while (code > table.maxCode[size] && size <= 16) {
                        if (++size > 16) break;
                        code = buffer >>> bits - size & (1 << size) - 1;
                    }
                    if (size > 16) {
                        if (!resync) throw new Error('JPEG: invalid huffman code');
                        broken = true;
                        rs = 0;
                    } else {
                        bits -= size;
                        rs = table.values[code + table.valueOffset[size]];
                    }
                }
                let r = rs >> 4;
                let s = rs & 15;

                if (s) {
                    if (bits < 1) {
                        while (bits <= 24) {
                            let byte = 0;
                            if (pos < length) {
                                byte = data[pos];
                                if (byte === 0xff) {
                                    if (data[pos + 1] === 0x00) pos += 2;
                                    else { byte = 0; padding++; }
                                } else pos++;
                            } else padding++;
                            buffer = buffer << 8 | byte;
                            bits += 8;
                        }
                    }
                    bits -= 1;
                    const bit = buffer >>> bits & 1;
                    s = bit ? p1 : m1;
                } else if (r !== 15) {
                    eobrun = 1 << r;
                    if (r) {
                        if (bits < r) {
                            while (bits <= 24) {
                                let byte = 0;
                                if (pos < length) {
                                    byte = data[pos];
                                    if (byte === 0xff) {
                                        if (data[pos + 1] === 0x00) pos += 2;
                                        else { byte = 0; padding++; }
                                    } else pos++;
                                } else padding++;
                                buffer = buffer << 8 | byte;
                                bits += 8;
                            }
                        }
                        bits -= r;
                        const extra = buffer >>> bits & (1 << r) - 1;
                        eobrun += extra;
                    }
                    break;
                }

                // skip r zero coefficients, refining the nonzero ones passed on the way (after the last nonzero one
                // there are only zeros: the r-th of them is r positions on)
                const end = bounded ? last[offset >> 6] : 255;
                do {
                    if (k > end) {
                        k += r;
                        if (k > se) k = se + 1;
                        break;
                    }
                    const z = offset + ZIGZAG[k];
                    const c = coefficients[z];

                    if (c !== 0) {
                        if (bits < 1) {
                            while (bits <= 24) {
                                let byte = 0;
                                if (pos < length) {
                                    byte = data[pos];
                                    if (byte === 0xff) {
                                        if (data[pos + 1] === 0x00) pos += 2;
                                        else { byte = 0; padding++; }
                                    } else pos++;
                                } else padding++;
                                buffer = buffer << 8 | byte;
                                bits += 8;
                            }
                        }
                        bits -= 1;
                        const bit = buffer >>> bits & 1;
                        if (bit && (c & p1) === 0) coefficients[z] = c >= 0 ? c + p1 : c + m1;
                    } else if (--r < 0) break;

                    k++;
                } while (k <= se);

                if (s && k <= se) {
                    if (k > last[offset >> 6]) last[offset >> 6] = k;
                    coefficients[offset + ZIGZAG[k]] = s;
                }
            }
        }

        if (eobrun > 0) {
            // (no nonzero coefficient after the last one)
            for (const end = bounded ? Math.min(se, last[offset >> 6]) : se; k <= end; k++) {
                const z = offset + ZIGZAG[k];
                const c = coefficients[z];
                if (c !== 0) {
                    if (bits < 1) {
                        while (bits <= 24) {
                            let byte = 0;
                            if (pos < length) {
                                byte = data[pos];
                                if (byte === 0xff) {
                                    if (data[pos + 1] === 0x00) pos += 2;
                                    else { byte = 0; padding++; }
                                } else pos++;
                            } else padding++;
                            buffer = buffer << 8 | byte;
                            bits += 8;
                        }
                    }
                    bits -= 1;
                    const bit = buffer >>> bits & 1;
                    if (bit && (c & p1) === 0) coefficients[z] = c >= 0 ? c + p1 : c + m1;
                }
            }

            eobrun--;
        }
    }

    reader.pos = pos;
    reader.buffer = buffer;
    reader.bits = bits;
    reader.padding = padding;
    reader.broken = broken;
    reader.eobrun = eobrun;
    return b;
}

// a sequential scan's decoded block rows (`count` of them, in the coefficient buffer from its first row) into the
// component's samples, emptying the buffer for the next ones (blocks only get their nonzero coefficients)
function render(component: Component, row: number, count: number): void {
    const { plane, done, coefficients, blocksPerLineForMcu: line, size } = component;
    if (!plane || !done) return;
    const stride = line * size, workspace = new Int32Array(64), transform = IDCTS[size];
    const quantization = component.quantization || new Int32Array(64);
    for (let r = 0; r < count; r++) {
        const blockRow = row + r;
        // (like rendering all blocks at the end: the ones of the image, not the padding of the last MCUs)
        if (blockRow < component.blocksPerColumn) {
            for (let column = 0; column < component.blocksPerLine; column++)
                transform(coefficients, (r * line + column) * 64, quantization, workspace, plane, blockRow * size * stride + column * size, stride);
            done[blockRow] = 1;
        }
    }
    coefficients.fill(0, 0, count * line * 64);
}

// libjpeg's jpeg_idct_islow
const CONST_BITS = 13;
const PASS1_BITS = 2;
const FIX_0_298631336 = 2446;
const FIX_0_390180644 = 3196;
const FIX_0_541196100 = 4433;
const FIX_0_765366865 = 6270;
const FIX_0_899976223 = 7373;
const FIX_1_175875602 = 9633;
const FIX_1_501321110 = 12299;
const FIX_1_847759065 = 15137;
const FIX_1_961570560 = 16069;
const FIX_2_053119869 = 16819;
const FIX_2_562915447 = 20995;
const FIX_3_072711026 = 25172;

function idct(coefficients: Int16Array, offset: number, quantization: Int32Array, workspace: Int32Array, out: Uint8Array, outOffset: number, stride: number): void {
    const P1 = CONST_BITS - PASS1_BITS;
    const R1 = 1 << P1 - 1;

    for (let column = 0; column < 8; column++) {
        const c = offset + column;

        if (coefficients[c + 8] === 0 && coefficients[c + 16] === 0 && coefficients[c + 24] === 0 && coefficients[c + 32] === 0
            && coefficients[c + 40] === 0 && coefficients[c + 48] === 0 && coefficients[c + 56] === 0) {
            const dc = coefficients[c] * quantization[column] << PASS1_BITS;
            for (let row = 0; row < 64; row += 8) workspace[row + column] = dc;
            continue;
        }

        let z2 = coefficients[c + 16] * quantization[column + 16];
        let z3 = coefficients[c + 48] * quantization[column + 48];
        let z1 = (z2 + z3) * FIX_0_541196100;
        let tmp2 = z1 - z3 * FIX_1_847759065;
        let tmp3 = z1 + z2 * FIX_0_765366865;

        z2 = coefficients[c] * quantization[column];
        z3 = coefficients[c + 32] * quantization[column + 32];
        let tmp0 = z2 + z3 << CONST_BITS;
        let tmp1 = z2 - z3 << CONST_BITS;

        const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3;
        const tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;

        tmp0 = coefficients[c + 56] * quantization[column + 56];
        tmp1 = coefficients[c + 40] * quantization[column + 40];
        tmp2 = coefficients[c + 24] * quantization[column + 24];
        tmp3 = coefficients[c + 8] * quantization[column + 8];

        z1 = tmp0 + tmp3;
        z2 = tmp1 + tmp2;
        z3 = tmp0 + tmp2;
        let z4 = tmp1 + tmp3;
        const z5 = (z3 + z4) * FIX_1_175875602;

        tmp0 *= FIX_0_298631336;
        tmp1 *= FIX_2_053119869;
        tmp2 *= FIX_3_072711026;
        tmp3 *= FIX_1_501321110;
        z1 *= -FIX_0_899976223;
        z2 *= -FIX_2_562915447;
        z3 = z3 * -FIX_1_961570560 + z5;
        z4 = z4 * -FIX_0_390180644 + z5;

        tmp0 += z1 + z3;
        tmp1 += z2 + z4;
        tmp2 += z2 + z3;
        tmp3 += z1 + z4;

        workspace[column] = tmp10 + tmp3 + R1 >> P1;
        workspace[column + 56] = tmp10 - tmp3 + R1 >> P1;
        workspace[column + 8] = tmp11 + tmp2 + R1 >> P1;
        workspace[column + 48] = tmp11 - tmp2 + R1 >> P1;
        workspace[column + 16] = tmp12 + tmp1 + R1 >> P1;
        workspace[column + 40] = tmp12 - tmp1 + R1 >> P1;
        workspace[column + 24] = tmp13 + tmp0 + R1 >> P1;
        workspace[column + 32] = tmp13 - tmp0 + R1 >> P1;
    }

    const P2 = CONST_BITS + PASS1_BITS + 3;
    const R2 = 1 << P2 - 1;

    for (let row = 0; row < 64; row += 8) {
        const o = outOffset + (row >> 3) * stride;

        let z2 = workspace[row + 2];
        let z3 = workspace[row + 6];
        let z1 = (z2 + z3) * FIX_0_541196100;
        let tmp2 = z1 - z3 * FIX_1_847759065;
        let tmp3 = z1 + z2 * FIX_0_765366865;

        let tmp0 = workspace[row] + workspace[row + 4] << CONST_BITS;
        let tmp1 = workspace[row] - workspace[row + 4] << CONST_BITS;

        const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3;
        const tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;

        tmp0 = workspace[row + 7];
        tmp1 = workspace[row + 5];
        tmp2 = workspace[row + 3];
        tmp3 = workspace[row + 1];

        z1 = tmp0 + tmp3;
        z2 = tmp1 + tmp2;
        z3 = tmp0 + tmp2;
        let z4 = tmp1 + tmp3;
        const z5 = (z3 + z4) * FIX_1_175875602;

        tmp0 *= FIX_0_298631336;
        tmp1 *= FIX_2_053119869;
        tmp2 *= FIX_3_072711026;
        tmp3 *= FIX_1_501321110;
        z1 *= -FIX_0_899976223;
        z2 *= -FIX_2_562915447;
        z3 = z3 * -FIX_1_961570560 + z5;
        z4 = z4 * -FIX_0_390180644 + z5;

        tmp0 += z1 + z3;
        tmp1 += z2 + z4;
        tmp2 += z2 + z3;
        tmp3 += z1 + z4;

        out[o] = clamp8((tmp10 + tmp3 + R2 >> P2) + 128);
        out[o + 7] = clamp8((tmp10 - tmp3 + R2 >> P2) + 128);
        out[o + 1] = clamp8((tmp11 + tmp2 + R2 >> P2) + 128);
        out[o + 6] = clamp8((tmp11 - tmp2 + R2 >> P2) + 128);
        out[o + 2] = clamp8((tmp12 + tmp1 + R2 >> P2) + 128);
        out[o + 5] = clamp8((tmp12 - tmp1 + R2 >> P2) + 128);
        out[o + 3] = clamp8((tmp13 + tmp0 + R2 >> P2) + 128);
        out[o + 4] = clamp8((tmp13 - tmp0 + R2 >> P2) + 128);
    }
}

// libjpeg-turbo's reduced-size IDCTs (jidctred.c: jpeg_idct_4x4, 2x2, 1x1): a block straight to 4x4, 2x2 or 1x1
// samples, for decoding at 1/2, 1/4 and 1/8 of the size. Same constants and rounding, so the output matches djpeg -scale
const R_0_211164243 = 1730, R_0_509795579 = 4176, R_0_601344887 = 4926, R_0_720959822 = 5906, R_0_765366865 = 6270;
const R_0_850430095 = 6967, R_0_899976223 = 7373, R_1_061594337 = 8697, R_1_272758580 = 10426, R_1_451774981 = 11893;
const R_1_847759065 = 15137, R_2_172734803 = 17799, R_2_562915447 = 20995, R_3_624509785 = 29692;

function idct4(coefficients: Int16Array, offset: number, quantization: Int32Array, workspace: Int32Array, out: Uint8Array, outOffset: number, stride: number): void {
    for (let column = 0; column < 8; column++) {
        if (column === 4) continue;
        const c = offset + column;
        if (coefficients[c + 8] === 0 && coefficients[c + 16] === 0 && coefficients[c + 24] === 0
            && coefficients[c + 40] === 0 && coefficients[c + 48] === 0 && coefficients[c + 56] === 0) {
            const dc = coefficients[c] * quantization[column] << PASS1_BITS;
            workspace[column] = workspace[column + 8] = workspace[column + 16] = workspace[column + 24] = dc;
            continue;
        }
        let tmp0 = coefficients[c] * quantization[column] << CONST_BITS + 1;
        let tmp2 = coefficients[c + 16] * quantization[column + 16] * R_1_847759065 - coefficients[c + 48] * quantization[column + 48] * R_0_765366865;
        const tmp10 = tmp0 + tmp2, tmp12 = tmp0 - tmp2;
        const z1 = coefficients[c + 56] * quantization[column + 56], z2 = coefficients[c + 40] * quantization[column + 40];
        const z3 = coefficients[c + 24] * quantization[column + 24], z4 = coefficients[c + 8] * quantization[column + 8];
        tmp0 = -z1 * R_0_211164243 + z2 * R_1_451774981 - z3 * R_2_172734803 + z4 * R_1_061594337;
        tmp2 = -z1 * R_0_509795579 - z2 * R_0_601344887 + z3 * R_0_899976223 + z4 * R_2_562915447;
        const n = CONST_BITS - PASS1_BITS + 1, r = 1 << n - 1;
        workspace[column] = tmp10 + tmp2 + r >> n;
        workspace[column + 24] = tmp10 - tmp2 + r >> n;
        workspace[column + 8] = tmp12 + tmp0 + r >> n;
        workspace[column + 16] = tmp12 - tmp0 + r >> n;
    }
    for (let row = 0; row < 4; row++) {
        const w = row * 8, o = outOffset + row * stride;
        if (workspace[w + 1] === 0 && workspace[w + 2] === 0 && workspace[w + 3] === 0 && workspace[w + 5] === 0 && workspace[w + 6] === 0 && workspace[w + 7] === 0) {
            out[o] = out[o + 1] = out[o + 2] = out[o + 3] = clamp8((workspace[w] + (1 << PASS1_BITS + 2) >> PASS1_BITS + 3) + 128);
            continue;
        }
        const tmp0 = workspace[w] << CONST_BITS + 1;
        const tmp2 = workspace[w + 2] * R_1_847759065 - workspace[w + 6] * R_0_765366865;
        const tmp10 = tmp0 + tmp2, tmp12 = tmp0 - tmp2;
        const z1 = workspace[w + 7], z2 = workspace[w + 5], z3 = workspace[w + 3], z4 = workspace[w + 1];
        const odd0 = -z1 * R_0_211164243 + z2 * R_1_451774981 - z3 * R_2_172734803 + z4 * R_1_061594337;
        const odd2 = -z1 * R_0_509795579 - z2 * R_0_601344887 + z3 * R_0_899976223 + z4 * R_2_562915447;
        const n = CONST_BITS + PASS1_BITS + 3 + 1, r = 1 << n - 1;
        out[o] = clamp8((tmp10 + odd2 + r >> n) + 128);
        out[o + 3] = clamp8((tmp10 - odd2 + r >> n) + 128);
        out[o + 1] = clamp8((tmp12 + odd0 + r >> n) + 128);
        out[o + 2] = clamp8((tmp12 - odd0 + r >> n) + 128);
    }
}

function idct2(coefficients: Int16Array, offset: number, quantization: Int32Array, workspace: Int32Array, out: Uint8Array, outOffset: number, stride: number): void {
    for (let column = 0; column < 8; column++) {
        if (column === 2 || column === 4 || column === 6) continue;
        const c = offset + column;
        if (coefficients[c + 8] === 0 && coefficients[c + 24] === 0 && coefficients[c + 40] === 0 && coefficients[c + 56] === 0) {
            workspace[column] = workspace[column + 8] = coefficients[c] * quantization[column] << PASS1_BITS;
            continue;
        }
        const tmp10 = coefficients[c] * quantization[column] << CONST_BITS + 2;
        const tmp0 = -coefficients[c + 56] * quantization[column + 56] * R_0_720959822 + coefficients[c + 40] * quantization[column + 40] * R_0_850430095
            - coefficients[c + 24] * quantization[column + 24] * R_1_272758580 + coefficients[c + 8] * quantization[column + 8] * R_3_624509785;
        const n = CONST_BITS - PASS1_BITS + 2, r = 1 << n - 1;
        workspace[column] = tmp10 + tmp0 + r >> n;
        workspace[column + 8] = tmp10 - tmp0 + r >> n;
    }
    for (let row = 0; row < 2; row++) {
        const w = row * 8, o = outOffset + row * stride;
        if (workspace[w + 1] === 0 && workspace[w + 3] === 0 && workspace[w + 5] === 0 && workspace[w + 7] === 0) {
            out[o] = out[o + 1] = clamp8((workspace[w] + (1 << PASS1_BITS + 2) >> PASS1_BITS + 3) + 128);
            continue;
        }
        const tmp10 = workspace[w] << CONST_BITS + 2;
        const tmp0 = -workspace[w + 7] * R_0_720959822 + workspace[w + 5] * R_0_850430095 - workspace[w + 3] * R_1_272758580 + workspace[w + 1] * R_3_624509785;
        const n = CONST_BITS + PASS1_BITS + 3 + 2, r = 1 << n - 1;
        out[o] = clamp8((tmp10 + tmp0 + r >> n) + 128);
        out[o + 1] = clamp8((tmp10 - tmp0 + r >> n) + 128);
    }
}

function idct1(coefficients: Int16Array, offset: number, quantization: Int32Array, _workspace: Int32Array, out: Uint8Array, outOffset: number): void {
    out[outOffset] = clamp8((coefficients[offset] * quantization[0] + 4 >> 3) + 128);
}

type IDCT = typeof idct;
const IDCTS: Record<number, IDCT> = { 8: idct, 4: idct4, 2: idct2, 1: idct1 };

// runs the IDCT over every block, producing the component's sample plane
function buildPlane(component: Component): { plane: Uint8Array, stride: number } {
    const size = component.size, transform = IDCTS[size];
    const stride = component.blocksPerLineForMcu * size;
    // sequential: already rendered, the rows no scan reached are mid gray (what blocks without coefficients render to)
    if (component.plane && component.done) {
        const { plane, done } = component;
        for (let row = 0; row < component.blocksPerColumn; row++)
            if (!done[row]) for (let y = row * size; y < row * size + size; y++) plane.fill(128, y * stride, y * stride + component.blocksPerLine * size);
        return { plane, stride };
    }
    const plane = new Uint8Array(stride * component.blocksPerColumnForMcu * size);
    const workspace = new Int32Array(64);
    // components without any scan data decode to mid gray
    const quantization = component.quantization || new Int32Array(64);

    for (let row = 0; row < component.blocksPerColumn; row++)
        for (let column = 0; column < component.blocksPerLine; column++)
            transform(component.coefficients, (row * component.blocksPerLineForMcu + column) * 64, quantization, workspace, plane, row * size * stride + column * size, stride);

    return { plane, stride };
}

// a component at full resolution, following libjpeg's fancy upsampling: the plane itself if it isn't subsampled, else
// a row buffer that fill(y) upsamples output row y into
interface Samples {
    samples: Uint8Array;
    stride: number;
    fill?: (y: number) => void;
}

function upsample(component: Component, frame: Frame): Samples {
    const { plane, stride } = buildPlane(component);
    const hf = component.expandH;
    const vf = component.expandV;
    const w = component.width, h = component.height;
    const W = Math.ceil(w * hf);
    const out = new Uint8Array(W);
    const fancy = frame.fancy && w > 2;

    if (hf === 1 && vf === 1) return { samples: plane, stride };

    if (hf === 2 && vf === 1 && fancy) return {
        samples: out, stride: 0, fill: y => {
            const i = y * stride;
            out[0] = plane[i];
            out[1] = plane[i] * 3 + plane[i + 1] + 2 >> 2;
            for (let x = 1; x < w - 1; x++) {
                const v = plane[i + x] * 3;
                out[2 * x] = v + plane[i + x - 1] + 1 >> 2;
                out[2 * x + 1] = v + plane[i + x + 1] + 2 >> 2;
            }
            out[2 * w - 2] = plane[i + w - 1] * 3 + plane[i + w - 2] + 1 >> 2;
            out[2 * w - 1] = plane[i + w - 1];
        }
    };

    if (hf === 1 && vf === 2 && fancy) return {
        samples: out, stride: 0, fill: y => {
            const i = (y >> 1) * stride;
            if (y & 1) {
                const below = Math.min(h - 1, (y >> 1) + 1) * stride;
                for (let x = 0; x < w; x++) out[x] = plane[i + x] * 3 + plane[below + x] + 2 >> 2;
            } else {
                const above = Math.max(0, (y >> 1) - 1) * stride;
                for (let x = 0; x < w; x++) out[x] = plane[i + x] * 3 + plane[above + x] + 1 >> 2;
            }
        }
    };

    if (hf === 2 && vf === 2 && fancy) return {
        samples: out, stride: 0, fill: y => {
            const i = (y >> 1) * stride;
            const other = (y & 1 ? Math.min(h - 1, (y >> 1) + 1) : Math.max(0, (y >> 1) - 1)) * stride;

            let thisSum = plane[i] * 3 + plane[other];
            let nextSum = plane[i + 1] * 3 + plane[other + 1];
            out[0] = thisSum * 4 + 8 >> 4;
            out[1] = thisSum * 3 + nextSum + 7 >> 4;
            let lastSum = thisSum;
            thisSum = nextSum;

            for (let x = 1; x < w - 1; x++) {
                nextSum = plane[i + x + 1] * 3 + plane[other + x + 1];
                out[2 * x] = thisSum * 3 + lastSum + 8 >> 4;
                out[2 * x + 1] = thisSum * 3 + nextSum + 7 >> 4;
                lastSum = thisSum;
                thisSum = nextSum;
            }

            out[2 * w - 2] = thisSum * 3 + lastSum + 8 >> 4;
            out[2 * w - 1] = thisSum * 4 + 7 >> 4;
        }
    };

    // plain replication for every other sampling ratio
    return {
        samples: out, stride: 0, fill: y => {
            const i = Math.min(h - 1, y / vf | 0) * stride;
            for (let x = 0; x < W; x++) out[x] = plane[i + Math.min(w - 1, x / hf | 0)];
        }
    };
}

/** Whether the luma is at full resolution and both chroma planes have half its width, and its height or half of it */
function subsampledChroma({ components, fancy }: Frame): boolean {
    const [y, cb, cr] = components;
    return fancy && y.expandH === 1 && y.expandV === 1 && cb.expandH === cr.expandH && cb.expandV === cr.expandV && cb.expandH === 2 && (cb.expandV === 1 || cb.expandV === 2)
        // (narrower chroma is replicated, see upsample)
        && cb.width > 2 && cr.width > 2;
}

/**
 * YCbCr to RGBA for 4:2:2 and 4:2:0 (see subsampledChroma), with libjpeg's fancy upsampling of the chroma (the same as
 * upsample) done in the same loop: each chroma column gives two output pixels
 */
function convertSubsampled(frame: Frame, pixels: Uint8Array): void {
    const { width, height, components } = frame;
    const luma = buildPlane(components[0]), blue = buildPlane(components[1]), red = buildPlane(components[2]);
    const Y = luma.plane, B = blue.plane, R = red.plane;
    const cw = components[1].width, ch = components[1].height, stride = blue.stride;
    const vertical = components[1].expandV === 2;
    const words = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height);

    const pixel = (a: number, b: number, c: number): number =>
        (CLAMP[a + crR[c]] | CLAMP[a + (cbG[b] + crG[c] >> 16)] << 8 | CLAMP[a + cbB[b]] << 16 | 0xff000000) >>> 0;

    for (let y = 0; y < height; y++) {
        const l = y * luma.stride, w = y * width;
        if (vertical) {
            // the nearer chroma row counts three times, the other one once, then the same horizontally (h2v2 fancy)
            const i = (y >> 1) * stride;
            const other = (y & 1 ? Math.min(ch - 1, (y >> 1) + 1) : Math.max(0, (y >> 1) - 1)) * stride;
            let thisB = B[i] * 3 + B[other], nextB = B[i + 1] * 3 + B[other + 1];
            let thisR = R[i] * 3 + R[other], nextR = R[i + 1] * 3 + R[other + 1];
            words[w] = pixel(Y[l] + CLAMP_OFFSET, thisB * 4 + 8 >> 4, thisR * 4 + 8 >> 4);
            if (width > 1) words[w + 1] = pixel(Y[l + 1] + CLAMP_OFFSET, thisB * 3 + nextB + 7 >> 4, thisR * 3 + nextR + 7 >> 4);
            let lastB = thisB, lastR = thisR;
            thisB = nextB;
            thisR = nextR;
            for (let x = 1; x < cw - 1; x++) {
                nextB = B[i + x + 1] * 3 + B[other + x + 1];
                nextR = R[i + x + 1] * 3 + R[other + x + 1];
                const o = 2 * x;
                if (o < width) words[w + o] = pixel(Y[l + o] + CLAMP_OFFSET, thisB * 3 + lastB + 8 >> 4, thisR * 3 + lastR + 8 >> 4);
                if (o + 1 < width) words[w + o + 1] = pixel(Y[l + o + 1] + CLAMP_OFFSET, thisB * 3 + nextB + 7 >> 4, thisR * 3 + nextR + 7 >> 4);
                lastB = thisB;
                lastR = thisR;
                thisB = nextB;
                thisR = nextR;
            }
            const o = 2 * cw - 2;
            if (o < width) words[w + o] = pixel(Y[l + o] + CLAMP_OFFSET, thisB * 3 + lastB + 8 >> 4, thisR * 3 + lastR + 8 >> 4);
            if (o + 1 < width) words[w + o + 1] = pixel(Y[l + o + 1] + CLAMP_OFFSET, thisB * 4 + 7 >> 4, thisR * 4 + 7 >> 4);
        } else {
            // h2v1 fancy: three times the nearer chroma sample and once the other
            const i = y * stride;
            words[w] = pixel(Y[l] + CLAMP_OFFSET, B[i], R[i]);
            if (width > 1) words[w + 1] = pixel(Y[l + 1] + CLAMP_OFFSET, B[i] * 3 + B[i + 1] + 2 >> 2, R[i] * 3 + R[i + 1] + 2 >> 2);
            for (let x = 1; x < cw - 1; x++) {
                const b = B[i + x] * 3, r = R[i + x] * 3, o = 2 * x;
                if (o < width) words[w + o] = pixel(Y[l + o] + CLAMP_OFFSET, b + B[i + x - 1] + 1 >> 2, r + R[i + x - 1] + 1 >> 2);
                if (o + 1 < width) words[w + o + 1] = pixel(Y[l + o + 1] + CLAMP_OFFSET, b + B[i + x + 1] + 2 >> 2, r + R[i + x + 1] + 2 >> 2);
            }
            const o = 2 * cw - 2;
            if (o < width) words[w + o] = pixel(Y[l + o] + CLAMP_OFFSET, B[i + cw - 1] * 3 + B[i + cw - 2] + 1 >> 2, R[i + cw - 1] * 3 + R[i + cw - 2] + 1 >> 2);
            if (o + 1 < width) words[w + o + 1] = pixel(Y[l + o + 1] + CLAMP_OFFSET, B[i + cw - 1], R[i + cw - 1]);
        }
    }
}

// libjpeg's fixed point YCbCr -> RGB tables
const crR = new Int32Array(256);
const cbB = new Int32Array(256);
const crG = new Int32Array(256);
const cbG = new Int32Array(256);
for (let i = 0; i < 256; i++) {
    const x = i - 128;
    crR[i] = 91881 * x + 32768 >> 16;
    cbB[i] = 116130 * x + 32768 >> 16;
    crG[i] = -46802 * x;
    cbG[i] = -22554 * x + 32768;
}

// clamping to 0-255 by a lookup: CLAMP[v + CLAMP_OFFSET] for v in -CLAMP_OFFSET..CLAMP_OFFSET + 255 (YCbCr to RGB
// stays within 227 of the range)
const CLAMP_OFFSET = 256, CLAMP = new Uint8Array(768);
for (let i = 0; i < 768; i++) CLAMP[i] = clamp8(i - CLAMP_OFFSET);

function output(frame: Frame, adobe: { transform: number } | null, jfif: boolean, override: DecodeOptions['transform']): Uint8Array {
    const { width, height, components } = frame;
    const pixels = new Uint8Array(width * height * 4);
    const count = components.length;

    let transform: Transform;
    if (count === 1) transform = 'gray';
    else if (override && (count === 4) === (override === 'cmyk')) transform = override;
    else if (count === 3) {
        if (adobe) transform = adobe.transform === 0 ? 'rgb' : 'ycc';
        else if (!jfif && components[0].id === 0x52 && components[1].id === 0x47 && components[2].id === 0x42) transform = 'rgb';
        else transform = 'ycc';
    } else if (count === 4) transform = adobe && adobe.transform === 2 ? 'ycck' : 'cmyk';
    else throw new Error(`JPEG: ${count} color components are not supported`);

    // YCbCr with both chroma planes subsampled horizontally (4:2:2) or both ways (4:2:0): upsampled while converting
    if (transform === 'ycc' && littleEndian && subsampledChroma(frame)) {
        convertSubsampled(frame, pixels);
        return pixels;
    }

    const planes = components.map(component => upsample(component, frame));
    const [p0, p1, p2, p3] = planes;

    // one loop per transform: deciding per pixel costs more than the conversion
    if (transform === 'gray' || transform === 'rgb' || transform === 'ycc') {
        const s0 = p0.samples, s1 = (p1 ?? p0).samples, s2 = (p2 ?? p0).samples;
        const gray = transform === 'gray', ycc = transform === 'ycc';
        // (YCbCr a pixel at a time as a 32-bit word, little endian)
        const words = littleEndian ? new Uint32Array(pixels.buffer) : null;
        for (let y = 0, o = 0; y < height; y++, o = y * width * 4) {
            for (const p of planes) p.fill?.(y);
            const r0 = y * p0.stride, r1 = p1 ? y * p1.stride : r0, r2 = p2 ? y * p2.stride : r0;
            if (gray) for (let x = 0; x < width; x++, o += 4) {
                pixels[o] = pixels[o + 1] = pixels[o + 2] = s0[r0 + x];
                pixels[o + 3] = 0xff;
            } else if (ycc && words) for (let x = 0, w = o >> 2; x < width; x++, w++) {
                const a = s0[r0 + x] + CLAMP_OFFSET, b = s1[r1 + x], c = s2[r2 + x];
                words[w] = (CLAMP[a + crR[c]] | CLAMP[a + (cbG[b] + crG[c] >> 16)] << 8 | CLAMP[a + cbB[b]] << 16 | 0xff000000) >>> 0;
            } else if (ycc) for (let x = 0; x < width; x++, o += 4) {
                const a = s0[r0 + x] + CLAMP_OFFSET, b = s1[r1 + x], c = s2[r2 + x];
                pixels[o] = CLAMP[a + crR[c]];
                pixels[o + 1] = CLAMP[a + (cbG[b] + crG[c] >> 16)];
                pixels[o + 2] = CLAMP[a + cbB[b]];
                pixels[o + 3] = 0xff;
            } else for (let x = 0; x < width; x++, o += 4) {
                pixels[o] = s0[r0 + x];
                pixels[o + 1] = s1[r1 + x];
                pixels[o + 2] = s2[r2 + x];
                pixels[o + 3] = 0xff;
            }
        }
        return pixels;
    }

    for (let y = 0, o = 0; y < height; y++) {
        for (const p of planes) p.fill?.(y);
        const r0 = y * p0.stride, r1 = y * p1.stride, r2 = y * p2.stride, r3 = y * p3.stride;

        for (let x = 0; x < width; x++, o += 4) {
            pixels[o + 3] = 0xff;
            const a = p0.samples[r0 + x], b = p1.samples[r1 + x], c = p2.samples[r2 + x];

            let cyan = a, magenta = b, yellow = c, k = p3.samples[r3 + x];
            if (transform === 'ycck') {
                cyan = 255 - clamp8(a + crR[c]);
                magenta = 255 - clamp8(a + (cbG[b] + crG[c] >> 16));
                yellow = 255 - clamp8(a + cbB[b]);
            }

            // CMYK data written by Adobe applications is stored inverted
            if (adobe) {
                cyan = 255 - cyan;
                magenta = 255 - magenta;
                yellow = 255 - yellow;
                k = 255 - k;
            }

            pixels[o] = cmykToRGB(cyan, k);
            pixels[o + 1] = cmykToRGB(magenta, k);
            pixels[o + 2] = cmykToRGB(yellow, k);
        }
    }

    return pixels;
}

function cmykToRGB(c: number, k: number): number {
    const t = (255 - c) * k + 128;
    return clamp8(255 - (c + ((t >> 8) + t >> 8)));
}

// ---------------------------------------------------------------------------
// encoder
// ---------------------------------------------------------------------------

// ITU T.81 Annex K quantization tables, in natural order
const LUMA_QUANTIZATION = [
    16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
    14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
    18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
    49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99
];

const CHROMA_QUANTIZATION = [
    17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99,
    24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99
];

// the flat tables of mozjpeg (jcparam.c, std_luminance_quant_tbl[1] and std_chrominance_quant_tbl[1]): every
// coefficient is quantized alike
const FLAT_QUANTIZATION = new Array<number>(64).fill(16);

// mozjpeg's table 3 (jcparam.c, std_luminance_quant_tbl[3] and std_chrominance_quant_tbl[3], the same values for both),
// from an ImageMagick forum thread, in natural order; mozjpeg's default with its max-compression profile
const MOZJPEG_QUANTIZATION = [
    16, 16, 16, 18, 25, 37, 56, 85, 16, 17, 20, 27, 34, 40, 53, 75, 16, 20, 24, 31, 43, 62, 91, 135, 18, 27, 31, 40,
    53, 74, 106, 156, 25, 34, 43, 53, 69, 94, 131, 189, 37, 40, 62, 74, 94, 124, 169, 238, 56, 53, 91, 106, 131, 169,
    226, 311, 85, 75, 135, 156, 189, 238, 311, 418,
];

// libjpeg's fixed point RGB -> YCbCr tables (jccolor.c): Y = (Y_R[r] + Y_G[g] + Y_B[b]) >> 16, Cb with CB_R, CB_G and
// CB_B, Cr with CB_B (for red), CR_G and CR_B
const fix16 = (x: number): number => Math.round(x * 65536);
const Y_R = new Int32Array(256), Y_G = new Int32Array(256), Y_B = new Int32Array(256);
const CB_R = new Int32Array(256), CB_G = new Int32Array(256), CB_B = new Int32Array(256);
const CR_G = new Int32Array(256), CR_B = new Int32Array(256);
for (let i = 0; i < 256; i++) {
    Y_R[i] = fix16(0.299) * i;
    Y_G[i] = fix16(0.587) * i;
    Y_B[i] = fix16(0.114) * i + 32768;
    CB_R[i] = -fix16(0.16874) * i;
    CB_G[i] = -fix16(0.33126) * i;
    // (128 << 16 for the offset, 32767 to round)
    CB_B[i] = fix16(0.5) * i + (128 << 16) + 32767;
    CR_G[i] = -fix16(0.41869) * i;
    CR_B[i] = -fix16(0.08131) * i;
}

// libjpeg-turbo's quantization by reciprocals (jcdctmgr.c, compute_reciprocal, with 16-bit DCT elements): a coefficient's
// magnitude t quantizes to (t + correction) * reciprocal >>> shift, for the divisors of a table (its values times 8,
// the DCT's scale)
function reciprocals(table: number[]): Int32Array {
    // reciprocals, corrections and shifts in natural order
    const r = new Int32Array(3 * 64);
    for (let i = 0; i < 64; i++) {
        const divisor = table[i] * 8;
        const b = 31 - Math.clz32(divisor), shift = 16 + b;
        let fq = Math.floor(2 ** shift / divisor), c = divisor >> 1, bits = shift;
        const fr = 2 ** shift % divisor;
        if (fr === 0) {
            fq >>= 1;
            bits--;
        } else if (fr <= divisor >> 1) c++;
        else fq++;
        r[i] = fq;
        r[64 + i] = c;
        r[128 + i] = bits;
    }
    return r;
}

/**
 * Encodes RGBA pixel data into a JPEG (alpha is ignored), byte for byte like libjpeg-turbo's
 * `cjpeg -quality <quality> -baseline -optimize`: 4:2:0 chroma subsampling up to quality 90 and 4:4:4 above (-sample 1x1)
 * @param {Uint8Array} pixels
 * @param {number} width
 * @param {number} height
 * @param {number} [quality=90] 1-100
 * @return {Uint8Array}
 */
export interface EncodeMetadata {
    /** Exif data (a TIFF header and IFDs), written as APP1 */
    exif?: Uint8Array;
    /** written as comment (COM) */
    comment?: Uint8Array;
    /** whole marker segments written after these (e.g. a gain map's XMP, ISO 21496-1 and MPF segments) */
    segments?: Uint8Array[];
    /** a grayscale JPEG (one component, the luma of the pixels) */
    gray?: boolean;
    /** whether to keep the chroma at full resolution at any quality (else only above 90) */
    fullChroma?: boolean;
    /** the chroma subsampling, overriding the default by quality (4:2:0 up to 90, 4:4:4 above) */
    subsampling?: '4:4:4' | '4:2:0';
    /** whether to write a progressive JPEG (scans from mozjpeg's scan search, each with Huffman tables made for it) */
    progressive?: boolean;
    /** the quantization tables: Annex K's (default), all 16 (flat) or mozjpeg's table 3, scaled by the quality alike */
    quantization?: 'standard' | 'flat' | 'mozjpeg';
    /** whether to soften the ringing around clipped white (mozjpeg's overshoot deringing), see `encodeJPEG` */
    deringing?: boolean;
    /**
     * with it, `pixels` is the one row of scratch pixels (width * 4 bytes): `rows(y)` fills it with row y before the
     * row is read, so the pixels need not be in memory whole (the image composited onto a background, row by row)
     */
    rows?: (y: number) => void;
    /** for tests: the most symbols and bits of a scan the counting pass keeps for the writing pass (MAX_TOKENS) */
    maxTokens?: number;
}

export function encode(pixels: Uint8Array, width: number, height: number, quality = 90, { exif, comment, segments, gray = false, fullChroma = false, subsampling, quantization, progressive = false, deringing = false, rows, maxTokens = MAX_TOKENS }: EncodeMetadata = {}): Uint8Array<ArrayBuffer> {
    if (!width || !height) throw new RangeError('JPEG: invalid dimensions');
    checkFormatSize('JPEG', width, height, 0xffff);

    quality = Math.min(100, Math.max(1, Math.round(quality)));
    const scale = quality < 50 ? Math.floor(5000 / quality) : 200 - quality * 2;
    const scaleTable = (base: number[]): number[] => base.map(v => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100))));
    const base = quantization === 'flat' ? [FLAT_QUANTIZATION, FLAT_QUANTIZATION]
        : quantization === 'mozjpeg' ? [MOZJPEG_QUANTIZATION, MOZJPEG_QUANTIZATION]
            : [LUMA_QUANTIZATION, CHROMA_QUANTIZATION];
    const tables = base.map(scaleTable);
    const divisors = tables.map(reciprocals);

    // like libjpeg-turbo (cjpeg -optimize, -sample 1x1 above 90), byte for byte: its color conversion, downsampling,
    // integer DCT, quantization and padding
    // (grayscale: like cjpeg -grayscale, one component, no subsampling)
    const subsample = !gray && !fullChroma && (subsampling ? subsampling === '4:2:0' : quality <= 90);
    const hmax = subsample ? 2 : 1;
    const mcuSize = 8 * hmax;
    const mcusPerLine = Math.ceil(width / mcuSize);
    const mcusPerColumn = Math.ceil(height / mcuSize);

    // the planes in whole blocks, edges replicated
    const chromaWidth = Math.ceil(width / hmax), chromaHeight = Math.ceil(height / hmax);
    const lumaBlocksX = Math.ceil(width / 8), lumaBlocksY = Math.ceil(height / 8);
    const chromaBlocksX = Math.ceil(chromaWidth / 8), chromaBlocksY = Math.ceil(chromaHeight / 8);
    const W = lumaBlocksX * 8, CW = chromaBlocksX * 8;
    const Y = new Uint8Array(W * lumaBlocksY * 8), Cb = new Uint8Array(CW * chromaBlocksY * 8), Cr = new Uint8Array(CW * chromaBlocksY * 8);
    // (subsampled chroma from pairs of full rows, replicated to twice the planes' width)
    const rowWidth = CW * hmax;
    const cbRows = subsample ? new Uint8Array(2 * rowWidth) : Cb, crRows = subsample ? new Uint8Array(2 * rowWidth) : Cr;

    // (pixels a 32-bit word at a time where they're aligned, little endian)
    const words = littleEndian && pixels.byteOffset % 4 === 0 ? new Uint32Array(pixels.buffer, pixels.byteOffset, (rows ? width : width * height)) : null;
    for (let y = 0; y < height; y++) {
        // (with `rows`, the pixels are the scratch row, filled first)
        if (rows) rows(y);
        const row = subsample ? (y & 1) * rowWidth : y * CW;
        let i = rows ? 0 : y * width * 4, o = y * W, c = row;

        if (words) for (let x = 0, w = i >> 2; x < width; x++, w++, o++, c++) {
            const p = words[w], r = p & 255, g = p >> 8 & 255, b = p >> 16 & 255;
            Y[o] = Y_R[r] + Y_G[g] + Y_B[b] >> 16;
            cbRows[c] = CB_R[r] + CB_G[g] + CB_B[b] >> 16;
            crRows[c] = CB_B[r] + CR_G[g] + CR_B[b] >> 16;
        } else for (let x = 0; x < width; x++, i += 4, o++, c++) {
            const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
            Y[o] = Y_R[r] + Y_G[g] + Y_B[b] >> 16;
            cbRows[c] = CB_R[r] + CB_G[g] + CB_B[b] >> 16;
            crRows[c] = CB_B[r] + CR_G[g] + CR_B[b] >> 16;
        }

        Y.fill(Y[o - 1], o, (y + 1) * W);
        cbRows.fill(cbRows[c - 1], c, row + rowWidth);
        crRows.fill(crRows[c - 1], c, row + rowWidth);

        // (h2v2_downsample: the sums of 2x2 samples, rounded up and down by turns)
        if (subsample && (y & 1 || y === height - 1)) {
            if (!(y & 1)) {
                cbRows.copyWithin(rowWidth, 0, rowWidth);
                crRows.copyWithin(rowWidth, 0, rowWidth);
            }
            for (let x = 0, o = (y >> 1) * CW, bias = 1; x < rowWidth; x += 2, o++, bias ^= 3) {
                Cb[o] = cbRows[x] + cbRows[x + 1] + cbRows[x + rowWidth] + cbRows[x + rowWidth + 1] + bias >> 2;
                Cr[o] = crRows[x] + crRows[x + 1] + crRows[x + rowWidth] + crRows[x + rowWidth + 1] + bias >> 2;
            }
        }
    }

    for (let y = height; y < lumaBlocksY * 8; y++) Y.copyWithin(y * W, (height - 1) * W, height * W);
    for (let y = chromaHeight; y < chromaBlocksY * 8; y++) {
        Cb.copyWithin(y * CW, (chromaHeight - 1) * CW, chromaHeight * CW);
        Cr.copyWithin(y * CW, (chromaHeight - 1) * CW, chromaHeight * CW);
    }

    const components = [
        { plane: Y, stride: W, h: hmax, v: hmax, blocksX: lumaBlocksX, blocksY: lumaBlocksY, table: 0 },
        { plane: Cb, stride: CW, h: 1, v: 1, blocksX: chromaBlocksX, blocksY: chromaBlocksY, table: 1 },
        { plane: Cr, stride: CW, h: 1, v: 1, blocksX: chromaBlocksX, blocksY: chromaBlocksY, table: 1 }
    ];
    const componentCount = gray ? 1 : 3;

    // quantized blocks in MCU order (Y blocks, then Cb, then Cr), their coefficients in zigzag order, with the index
    // of each block's last nonzero coefficient. MCUs reaching past a component's blocks get dummy blocks (jccoefct.c):
    // without AC coefficients, with the DC coefficient of the block before (below the image: of the MCU's block
    // before the row)
    const blocksPerMcu = gray ? 1 : hmax * hmax + 2;
    const count = mcusPerLine * mcusPerColumn * blocksPerMcu;
    const coefficients = new Int16Array(count * 64);
    const owners = new Uint8Array(count), ends = new Uint8Array(count), masks = new Uint32Array(count * 2);
    const block = new Int32Array(64), samples = new Int32Array(64);
    let n = 0;

    for (let my = 0; my < mcusPerColumn; my++)
        for (let mx = 0; mx < mcusPerLine; mx++)
            for (let c = 0; c < componentCount; c++) {
                const { plane, stride, h: ch, v: cv, blocksX, blocksY, table } = components[c];
                const reciprocal = divisors[table];

                for (let v = 0; v < cv; v++) {
                    const by = my * cv + v, rowStart = n;
                    for (let h = 0; h < ch; h++, n++) {
                        const bx = mx * ch + h, o = n * 64;
                        owners[n] = c;

                        if (by >= blocksY) {
                            coefficients[o] = coefficients[(rowStart - 1) * 64];
                            continue;
                        }
                        if (bx >= blocksX) {
                            coefficients[o] = coefficients[o - 64];
                            continue;
                        }

                        // only a block with some but not all samples at 255 changes (dering returns early for the others,
                        // so they keep the plane's DCT, which is also faster: most blocks of a document are all 255)
                        const clipped = deringing ? countClipped(plane, by * 8 * stride + bx * 8, stride) : 0;
                        if (clipped && clipped < 64) {
                            loadSamples(plane, by * 8 * stride + bx * 8, stride, samples);
                            dering(samples, tables[table][0]);
                            fdctSamples(samples, block);
                        } else fdct(plane, by * 8 * stride + bx * 8, stride, block);
                        let end = 0, low = 0, high = 0;
                        for (let k = 0; k < 64; k++) {
                            // (the magnitude's, the product below 2^32, signed again)
                            const i = ZIGZAG[k], t = block[i], sign = t >> 31;
                            const value = (Math.imul((t ^ sign) - sign + reciprocal[64 + i], reciprocal[i]) >>> reciprocal[128 + i] ^ sign) - sign;
                            coefficients[o + k] = value;
                            if (value) {
                                end = k;
                                if (k < 32) low |= 1 << k;
                                else high |= 1 << k - 32;
                            }
                        }
                        ends[n] = end;
                        masks[n * 2] = low;
                        masks[n * 2 + 1] = high;
                    }
                }
            }

    const blocks = { coefficients, owners, ends, masks, count };

    // (sequential: pass 1 gathers symbol statistics, pass 2 writes with optimal tables; progressive: both per scan)
    const frequencies = [new Int32Array(257), new Int32Array(257), new Int32Array(257), new Int32Array(257)];
    if (!progressive) countSymbols(blocks, frequencies);

    const huffman = progressive ? [] : frequencies.slice(0, gray ? 2 : 4).map(buildOptimalTable);
    const writer = new BitWriter(width * height);

    writer.bytes(0xff, 0xd8);
    // JFIF APP0
    writer.bytes(0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00);
    // segments hold up to 65533 bytes
    const segment = (marker: number, body: ArrayLike<number>): void => {
        if (body.length > 65533) throw new RangeError('JPEG: metadata too large');
        writer.bytes(0xff, marker, body.length + 2 >> 8, body.length + 2 & 255);
        for (let i = 0; i < body.length; i++) writer.bytes(body[i]);
    };
    if (exif) segment(0xe1, concat([[0x45, 0x78, 0x69, 0x66, 0, 0], exif]));
    if (comment) segment(0xfe, comment);
    if (segments) for (const bytes of segments) for (let i = 0; i < bytes.length; i++) writer.bytes(bytes[i]);

    // DQT, a segment per table like libjpeg
    for (let t = 0; t < (gray ? 1 : 2); t++) {
        writer.bytes(0xff, 0xdb, 0x00, 0x43, t);
        for (let k = 0; k < 64; k++) writer.bytes(tables[t][ZIGZAG[k]]);
    }

    // SOF0, or SOF2 for progressive
    const sof = progressive ? 0xc2 : 0xc0;
    if (gray) writer.bytes(0xff, sof, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 1, 0x11, 0);
    else {
        writer.bytes(0xff, sof, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03);
        writer.bytes(1, hmax << 4 | hmax, 0, 2, 0x11, 1, 3, 0x11, 1);
    }

    if (progressive) {
        // (the blocks of a component, by position, in MCU order: the MCU, then the block in it)
        const layout = components.slice(0, componentCount).map((component, c) => ({ ...component, offset: c === 0 ? 0 : hmax * hmax + c - 1 }));
        writeProgressive(writer, progressiveScans(componentCount), blocks, layout, mcusPerLine, blocksPerMcu, maxTokens);
        writer.bytes(0xff, 0xd9);
        return writer.finish();
    }

    // DHT: luma DC, luma AC, chroma DC, chroma AC
    for (const [index, id] of ([[0, 0x00], [1, 0x10], [2, 0x01], [3, 0x11]] as Array<[number, number]>).slice(0, gray ? 2 : 4)) {
        const { bits, values } = huffman[index];
        const length = 19 + values.length;
        writer.bytes(0xff, 0xc4, length >> 8, length & 0xff, id);
        for (let i = 1; i <= 16; i++) writer.bytes(bits[i]);
        for (const value of values) writer.bytes(value);
    }

    // SOS
    if (gray) writer.bytes(0xff, 0xda, 0x00, 0x08, 0x01, 1, 0x00, 0x00, 0x3f, 0x00);
    else writer.bytes(0xff, 0xda, 0x00, 0x0c, 0x03, 1, 0x00, 2, 0x11, 3, 0x11, 0x00, 0x3f, 0x00);

    writeBlocks(blocks, huffman, writer);
    writer.flush();
    writer.bytes(0xff, 0xd9);
    return writer.finish();
}

// a progressive scan: the components (by index) and the band of coefficients (in zigzag order) it holds, and the bit
// of the coefficients it starts at (Al) and refines from (Ah, 0 for the first scan of a band)
interface Scan {
    comps: number[];
    ss: number;
    se: number;
    ah: number;
    al: number;
}

// a fixed script from the scans mozjpeg's search tries (jpeg_search_progression of its jcparam.c: the luma split after
// frequency 2, the chroma after 8), which makes smaller files than libjpeg's ten scans and is faster to write than
// mozjpeg's own script (nine scans, the luma at two bits less): the DC first, the luma's lowest frequencies and the rest
// of its AC at one bit less than full, that bit last, and each chroma component's AC in two bands. A grayscale image has
// the luma's scans
function progressiveScans(componentCount: number): Scan[] {
    const dc: Scan = { comps: Array.from({ length: componentCount }, (_, c) => c), ss: 0, se: 0, ah: 0, al: 0 };
    const ac = (comp: number, ss: number, se: number, ah: number, al: number): Scan => ({ comps: [comp], ss, se, ah, al });

    const luma = [ac(0, 1, 2, 0, 1), ac(0, 3, 63, 0, 1), ac(0, 1, 63, 1, 0)];
    if (componentCount === 1) return [dc, ...luma];
    return [dc, ...luma, ac(1, 1, 8, 0, 0), ac(1, 9, 63, 0, 0), ac(2, 1, 8, 0, 0), ac(2, 9, 63, 0, 0)];
}

// the most symbols and bits a scan is kept in (64 MB) for the pass that writes it
const MAX_TOKENS = 1 << 24;

// correction bits of refinement scans wait for the end-of-band run they belong to: at most this many (jcphuff.c)
const MAX_CORR_BITS = 1000;

interface ProgressiveComponent {
    h: number;
    v: number;
    blocksX: number;
    blocksY: number;
    offset: number;
}

// jcphuff.c's encoders of one scan: counts the symbols of its Huffman tables (`counts`), or writes the scan with them
// (`tables`)
abstract class ScanCoder {
    protected eobrun = 0;
    // correction bits waiting for the end-of-band run, and how many
    protected readonly pending = new Uint8Array(MAX_CORR_BITS);
    protected waiting = 0;

    protected abstract symbol(table: number, symbol: number): void;
    protected abstract bits(value: number, size: number): void;
    protected abstract buffered(start: number, count: number): void;

    private emitEobrun(table: number): void {
        if (this.eobrun === 0) return;
        const nbits = 31 - Math.clz32(this.eobrun);
        this.symbol(table, nbits << 4);
        if (nbits) this.bits(this.eobrun, nbits);
        this.eobrun = 0;
        // (the correction bits that go with it)
        this.buffered(0, this.waiting);
        this.waiting = 0;
    }

    /** the first scan of the DC coefficients (point transform Al): the differences of the shifted values */
    dcFirst(coefficients: Int16Array, owners: Uint8Array, count: number, last: number[], al: number): void {
        for (let n = 0; n < count; n++) {
            const component = owners[n], table = component === 0 ? 0 : 1;
            const value = coefficients[n * 64] >> al, diff = value - last[component];
            last[component] = value;
            const nbits = 32 - Math.clz32(Math.abs(diff));
            this.symbol(table, nbits);
            if (nbits) this.bits(diff < 0 ? diff - 1 : diff, nbits);
        }
    }

    /** a block without a nonzero coefficient in the band (what acFirst and acRefine do for it): one more block in the run */
    skip(table: number): void {
        this.eobrun++;
        // (the correction bits can't overflow here: acRefine sends them before they could)
        if (this.eobrun === 0x7fff) this.emitEobrun(table);
    }

    /**
     * the first scan of a band of AC coefficients of one block: `low` and `high` are the bits of its nonzero coefficients
     * k 0 to 31 and 32 to 63 that are in the band
     */
    acFirst(coefficients: Int16Array, o: number, low: number, high: number, table: number, ss: number, se: number, al: number): void {
        // (the zeros between the nonzero coefficients are runs, those after the last one too)
        let previous = ss - 1;
        for (let half = 0; half < 2; half++) {
            let bits = half === 0 ? low : high;
            while (bits !== 0) {
                const lowest = bits & -bits;
                bits ^= lowest;
                const k = (half << 5) + 31 - Math.clz32(lowest);

                // (the point transform divides the magnitude, rounding toward zero)
                let value = coefficients[o + k], coded: number;
                if (value < 0) {
                    value = -value >> al;
                    coded = ~value;
                } else {
                    value >>= al;
                    coded = value;
                }
                if (value === 0) continue;

                this.emitEobrun(table);
                let run = k - previous - 1;
                for (; run > 15; run -= 16) this.symbol(table, 0xf0);
                const nbits = 32 - Math.clz32(value);
                this.symbol(table, run << 4 | nbits);
                this.bits(coded, nbits);
                previous = k;
            }
        }

        if (previous < se) {
            this.eobrun++;
            if (this.eobrun === 0x7fff) this.emitEobrun(table);
        }
    }

    /**
     * a refinement scan of a band of AC coefficients of one block: the new nonzero ones and the next bit of the others.
     * `low` and `high` are the bits of the nonzero coefficients in the band, `end` the last of the block
     */
    acRefine(coefficients: Int16Array, o: number, end: number, low: number, high: number, table: number, ss: number, se: number, al: number): void {
        const stop = Math.min(se, end);
        // (the last coefficient that becomes nonzero: zero runs after it fold into the end of the band. The last
        // nonzero coefficient of a block is mostly one of them, so this is a short walk back)
        let eob = 0;
        for (let k = stop; k >= ss; k--) {
            const value = coefficients[o + k];
            if ((value < 0 ? -value : value) >> al === 1) {
                eob = k;
                break;
            }
        }

        // (a run counts the zeros since the last new nonzero coefficient: the old ones in between are not in it, those the
        // point transform makes zero are)
        let last = ss - 1, run = 0, start = this.waiting, count = 0;
        for (let half = 0; half < 2; half++) {
            let bits = half === 0 ? low : high;
            while (bits !== 0) {
                const lowest = bits & -bits;
                bits ^= lowest;
                const k = (half << 5) + 31 - Math.clz32(lowest);
                run += k - last - 1;
                last = k;

                const coefficient = coefficients[o + k], value = (coefficient < 0 ? -coefficient : coefficient) >> al;
                if (value === 0) {
                    run++;
                    continue;
                }

                for (; run > 15 && k <= eob; run -= 16) {
                    this.emitEobrun(table);
                    this.symbol(table, 0xf0);
                    this.buffered(start, count);
                    start = 0;
                    count = 0;
                }

                // already nonzero: only its next bit
                if (value > 1) {
                    this.pending[start + count++] = value & 1;
                    continue;
                }

                this.emitEobrun(table);
                this.symbol(table, run << 4 | 1);
                this.bits(coefficient < 0 ? 0 : 1, 1);
                this.buffered(start, count);
                start = 0;
                count = 0;
                run = 0;
            }
        }

        run += se - last;
        if (run > 0 || count > 0) {
            this.eobrun++;
            this.waiting += count;
            // (forced out before the run or the correction bits can overflow)
            if (this.eobrun === 0x7fff || this.waiting > MAX_CORR_BITS - 63) this.emitEobrun(table);
        }
    }

    /** the end of the scan: the pending run */
    finish(table: number): void {
        this.emitEobrun(table);
    }
}

// pass 1 of a scan: the symbols' frequencies
class CountingCoder extends ScanCoder {
    readonly counts = [new Int32Array(257), new Int32Array(257)];
    // the scan as it goes: a symbol (table << 8 | symbol) or raw bits (bit 31, size << 16, value), for the second pass to
    // replay instead of walking the blocks again. A scan too long for the buffer is walked again
    tokens: Uint32Array;
    length = 0;
    overflow: boolean;
    private readonly max: number;

    constructor(tokens: Uint32Array, overflow: boolean, max: number) {
        super();
        this.tokens = tokens;
        this.overflow = overflow;
        this.max = max;
    }

    private push(token: number): void {
        if (this.overflow) return;
        if (this.length === this.tokens.length) {
            if (this.length >= this.max) {
                this.overflow = true;
                return;
            }
            const grown = new Uint32Array(Math.min(this.length * 2, this.max));
            grown.set(this.tokens);
            this.tokens = grown;
        }
        this.tokens[this.length++] = token;
    }

    protected symbol(table: number, symbol: number): void {
        this.counts[table][symbol]++;
        this.push(table << 8 | symbol);
    }

    protected bits(value: number, size: number): void {
        this.push(0x80000000 | size << 16 | value & (1 << size) - 1);
    }

    protected buffered(start: number, count: number): void {
        const pending = this.pending;
        // (up to 16 at a time)
        while (count > 0) {
            const n = Math.min(count, 16);
            let value = 0;
            for (let i = 0; i < n; i++) value = value << 1 | pending[start + i];
            this.push(0x80000000 | n << 16 | value);
            start += n;
            count -= n;
        }
    }
}

// pass 2 of a scan: the bits (the writer's state in fields, which write() would load and store for every byte)
class WritingCoder extends ScanCoder {
    private readonly writer: BitWriter;
    private readonly tables: OptimalTable[];
    private acc: number;
    private pendingBits: number;
    private out: Uint8Array;
    private length: number;

    constructor(writer: BitWriter, tables: OptimalTable[]) {
        super();
        this.writer = writer;
        this.tables = tables;
        this.acc = writer.bits;
        this.pendingBits = writer.count;
        this.out = writer.buffer;
        this.length = writer.length;
    }

    // like BitWriter.write: `size` bits MSB first, a zero stuffed after every 0xff byte
    private put(value: number, size: number): void {
        const acc = this.acc << size | value & (1 << size) - 1;
        let n = this.pendingBits + size;
        while (n >= 8) {
            n -= 8;
            const byte = acc >>> n & 0xff;
            if (this.length + 2 > this.out.length) this.grow();
            this.out[this.length++] = byte;
            if (byte === 0xff) this.out[this.length++] = 0x00;
        }
        this.acc = acc & (1 << n) - 1;
        this.pendingBits = n;
    }

    private grow(): void {
        this.writer.length = this.length;
        this.writer.reserve(2);
        this.out = this.writer.buffer;
    }

    protected symbol(table: number, symbol: number): void {
        const { codes, sizes } = this.tables[table];
        this.put(codes[symbol], sizes[symbol]);
    }

    protected bits(value: number, size: number): void {
        this.put(value, size);
    }

    protected buffered(start: number, count: number): void {
        const pending = this.pending;
        // (up to 16 at a time)
        while (count > 0) {
            const n = Math.min(count, 16);
            let value = 0;
            for (let i = 0; i < n; i++) value = value << 1 | pending[start + i];
            this.put(value, n);
            start += n;
            count -= n;
        }
    }

    /** writes the scan the counting pass recorded */
    replay(tokens: Uint32Array, length: number): void {
        const tables = this.tables;
        for (let i = 0; i < length; i++) {
            const token = tokens[i];
            if (token >= 0x80000000) this.put(token & 0xffff, token >>> 16 & 0x1f);
            else {
                const { codes, sizes } = tables[token >> 8];
                this.put(codes[token & 0xff], sizes[token & 0xff]);
            }
        }
    }

    /** gives the writer its state back */
    done(): void {
        this.writer.bits = this.acc;
        this.writer.count = this.pendingBits;
        this.writer.length = this.length;
    }
}

// the scans of a progressive JPEG, each with Huffman tables made for its own symbols (libjpeg writes progressive files
// with optimized tables: jcphuff.c, jcmarker.c)
function writeProgressive(writer: BitWriter, scans: Scan[], { coefficients, owners, ends, masks, count }: Blocks, layout: ProgressiveComponent[], mcusPerLine: number, blocksPerMcu: number, maxTokens: number): void {
    // (the table of a component: luma 0, chroma 1)
    const slot = (comp: number): number => comp === 0 ? 0 : 1;

    const run = (coder: ScanCoder, { comps, ss, se, ah, al }: Scan): void => {
        // (the script has one DC scan, at full precision)
        if (ss === 0) {
            coder.dcFirst(coefficients, owners, count, [0, 0, 0], al);
            return;
        }

        // (the blocks of the image only, a row after the other)
        const comp = comps[0], { h, v, blocksX, blocksY, offset } = layout[comp];
        const table = slot(comp);
        // (the coefficients ss to se in the two halves of the mask)
        const lowBand = ss > 31 ? 0 : -1 << ss & (se > 30 ? -1 : (1 << se + 1) - 1);
        const highBand = se < 32 ? 0 : (ss > 32 ? -1 << ss - 32 : -1) & (se > 62 ? -1 : (1 << se - 31) - 1);
        const columns = new Int32Array(blocksX);
        for (let bx = 0; bx < blocksX; bx++) columns[bx] = (bx / h | 0) * blocksPerMcu + bx % h;
        for (let by = 0; by < blocksY; by++) {
            const row = (by / v | 0) * mcusPerLine * blocksPerMcu + offset + by % v * h;
            for (let bx = 0; bx < blocksX; bx++) {
                const n = row + columns[bx];
                if (ends[n] < ss) coder.skip(table);
                else if (ah === 0) coder.acFirst(coefficients, n * 64, masks[n * 2] & lowBand, masks[n * 2 + 1] & highBand, table, ss, se, al);
                else coder.acRefine(coefficients, n * 64, ends[n], masks[n * 2] & lowBand, masks[n * 2 + 1] & highBand, table, ss, se, al);
            }
        }
        coder.finish(table);
    };

    // (kept from scan to scan)
    let tokens: Uint32Array = new Uint32Array(Math.min(1 << 16, maxTokens));
    // (once a scan was too long, the next are walked twice without trying: the image is large, the luma's scans are too
    // and the chroma's often)
    let tooLong: boolean = false;

    for (const scan of scans) {
        const { comps, ss, se, ah, al } = scan;
        const dcScan = ss === 0;

        // pass 1: the symbols' frequencies
        const counter: CountingCoder = new CountingCoder(tokens, tooLong, maxTokens);
        run(counter, scan);
        tokens = counter.tokens;
        tooLong = counter.overflow;
        const counts = counter.counts;

        // (a table once per scan)
        const used: number[] = [];
        for (const comp of comps) if (!used.includes(slot(comp))) used.push(slot(comp));
        const tables: OptimalTable[] = [];
        for (const table of used) tables[table] = buildOptimalTable(counts[table]);

        for (const table of used) {
            const { bits, values } = tables[table];
            writer.bytes(0xff, 0xc4, 19 + values.length >> 8, 19 + values.length & 0xff, table | (dcScan ? 0x00 : 0x10));
            for (let i = 1; i <= 16; i++) writer.bytes(bits[i]);
            for (const value of values) writer.bytes(value);
        }

        // SOS: the components and their tables (a DC scan names the DC one, an AC scan the AC one)
        writer.bytes(0xff, 0xda, 0x00, 2 * comps.length + 6, comps.length);
        for (const comp of comps) writer.bytes(comp + 1, dcScan ? slot(comp) << 4 : slot(comp));
        writer.bytes(ss, se, ah << 4 | al);

        // pass 2: the scan
        const coder = new WritingCoder(writer, tables);
        if (counter.overflow) run(coder, scan);
        else coder.replay(tokens, counter.length);
        coder.done();
        writer.flush();
    }
}

// tables: 0 luma DC, 1 luma AC, 2 chroma DC, 3 chroma AC
interface Blocks {
    coefficients: Int16Array;
    owners: Uint8Array;
    ends: Uint8Array;
    // which coefficients of a block are nonzero: bits 0 to 31 of k, then 32 to 63
    masks: Uint32Array;
    count: number;
}

// counts the symbols the blocks take (the DC differences' sizes, AC runs and sizes)
function countSymbols({ coefficients, owners, ends, count }: Blocks, frequencies: Int32Array[]): void {
    const pred = [0, 0, 0];

    for (let n = 0; n < count; n++) {
        const component = owners[n], o = n * 64;
        const dc = frequencies[component === 0 ? 0 : 2], ac = frequencies[component === 0 ? 1 : 3];

        dc[magnitude(coefficients[o] - pred[component])]++;
        pred[component] = coefficients[o];

        let run = 0;
        for (let k = 1, end = ends[n]; k <= end; k++) {
            const value = coefficients[o + k];
            if (value === 0) {
                run++;
                continue;
            }
            for (; run > 15; run -= 16) ac[0xf0]++;
            ac[run << 4 | magnitude(value)]++;
            run = 0;
        }

        if (ends[n] < 63) ac[0]++;
    }
}

// writes the blocks' symbols and bits
function writeBlocks({ coefficients, owners, ends, count }: Blocks, huffman: OptimalTable[], writer: BitWriter): void {
    const pred = [0, 0, 0];
    let { bits, count: pending, buffer, length } = writer;

    // (the bits in a local, bytes stuffed with a zero after 0xff, like BitWriter.write)
    const put = (value: number, size: number): void => {
        bits = bits << size | value & (1 << size) - 1;
        pending += size;
        while (pending >= 8) {
            pending -= 8;
            const byte = bits >>> pending & 0xff;
            if (length + 2 > buffer.length) {
                writer.length = length;
                writer.reserve(2);
                buffer = writer.buffer;
            }
            buffer[length++] = byte;
            if (byte === 0xff) buffer[length++] = 0x00;
        }
        bits &= (1 << pending) - 1;
    };

    for (let n = 0; n < count; n++) {
        const component = owners[n], o = n * 64;
        const dc = huffman[component === 0 ? 0 : 2], ac = huffman[component === 0 ? 1 : 3];
        const dcCodes = dc.codes, dcSizes = dc.sizes, acCodes = ac.codes, acSizes = ac.sizes;

        const diff = coefficients[o] - pred[component];
        pred[component] = coefficients[o];
        const size = magnitude(diff);
        put(dcCodes[size], dcSizes[size]);
        if (size) put(diff < 0 ? diff - 1 : diff, size);

        let run = 0;
        for (let k = 1, end = ends[n]; k <= end; k++) {
            const value = coefficients[o + k];
            if (value === 0) {
                run++;
                continue;
            }
            for (; run > 15; run -= 16) put(acCodes[0xf0], acSizes[0xf0]);
            const s = magnitude(value), symbol = run << 4 | s;
            put(acCodes[symbol], acSizes[symbol]);
            put(value < 0 ? value - 1 : value, s);
            run = 0;
        }

        if (ends[n] < 63) put(acCodes[0], acSizes[0]);
    }

    writer.bits = bits;
    writer.count = pending;
    writer.length = length;
}

// the bits a value takes
function magnitude(value: number): number {
    return 32 - Math.clz32(Math.abs(value));
}

// libjpeg's jpeg_gen_optimal_table (ITU T.81 Annex K.2)
interface OptimalTable {
    bits: Int32Array;
    values: number[];
    codes: Int32Array;
    sizes: Int32Array;
}

function buildOptimalTable(frequencies: Int32Array): OptimalTable {
    const freq = Int32Array.from(frequencies);
    const codesize = new Int32Array(257);
    const others = new Int32Array(257).fill(-1);
    freq[256] = 1; // reserved, guarantees no code consists of all ones

    for (; ;) {
        let c1 = -1, c2 = -1, v1 = Infinity, v2 = Infinity;
        for (let i = 0; i <= 256; i++)
            if (freq[i] && freq[i] <= v1) {
                v1 = freq[i];
                c1 = i;
            }
        for (let i = 0; i <= 256; i++)
            if (freq[i] && freq[i] <= v2 && i !== c1) {
                v2 = freq[i];
                c2 = i;
            }
        if (c2 < 0) break;

        freq[c1] += freq[c2];
        freq[c2] = 0;

        codesize[c1]++;
        while (others[c1] >= 0) {
            c1 = others[c1];
            codesize[c1]++;
        }
        others[c1] = c2;

        codesize[c2]++;
        while (others[c2] >= 0) {
            c2 = others[c2];
            codesize[c2]++;
        }
    }

    const bits = new Int32Array(33);
    for (let i = 0; i <= 256; i++) if (codesize[i]) bits[codesize[i]]++;

    // limit code lengths to 16 bits
    for (let i = 32; i > 16; i--) {
        while (bits[i] > 0) {
            let j = i - 2;
            while (bits[j] === 0) j--;
            bits[i] -= 2;
            bits[i - 1]++;
            bits[j + 1] += 2;
            bits[j]--;
        }
    }

    // remove the reserved code point
    let i = 16;
    while (bits[i] === 0) i--;
    bits[i]--;

    const values = [];
    for (let length = 1; length <= 32; length++)
        for (let symbol = 0; symbol < 256; symbol++)
            if (codesize[symbol] === length) values.push(symbol);

    // canonical codes
    const codes = new Int32Array(256);
    const sizes = new Int32Array(256);
    let code = 0, k = 0;
    for (let length = 1; length <= 16; length++) {
        for (let n = 0; n < bits[length]; n++, k++) {
            codes[values[k]] = code++;
            sizes[values[k]] = length;
        }
        code <<= 1;
    }

    return { bits: bits.subarray(0, 17), values, codes, sizes };
}

// the number of samples at 255 (the clipped maximum the deringing works on) in the 8x8 block at `offset`
function countClipped(plane: Uint8Array, offset: number, stride: number): number {
    let count = 0;
    for (let row = 0; row < 8; row++, offset += stride)
        for (let c = 0; c < 8; c++) if (plane[offset + c] === 255) count++;
    return count;
}

// the 8x8 samples of a block, level-shifted (minus 128), in natural order (for the deringing path)
function loadSamples(plane: Uint8Array, offset: number, stride: number, s: Int32Array): void {
    for (let row = 0; row < 64; row += 8, offset += stride)
        for (let c = 0; c < 8; c++) s[row + c] = plane[offset + c] - 128;
}

// mozjpeg's overshoot deringing (jcdctmgr.c, preprocess_deringing and catmull_rom), for the blocks with samples at 255:
// the clipped maximum is replaced by a curve that overshoots 255 a little, which the decoder clamps. The C code
// computes the curve in single precision, so the arithmetic is rounded to float32 at each step, as it is there (the
// reference hashes in tests/jpeg-deringing.js come from a build without FMA contraction)
const f32 = Math.fround;
function catmullRom(value1: number, value2: number, value3: number, value4: number, t: number, size: number): number {
    const tan1 = (value3 - value1) * size, tan2 = (value4 - value2) * size;
    const t2 = f32(t * t), t3 = f32(t2 * t);
    const f1 = f32(f32(f32(2 * t3) - f32(3 * t2)) + 1);
    const f2 = f32(f32(-2 * t3) + f32(3 * t2));
    const f3 = f32(f32(t3 - f32(2 * t2)) + t);
    const f4 = f32(t3 - t2);
    return f32(f32(f32(f32(value2 * f1) + f32(tan1 * f3)) + f32(value3 * f2)) + f32(tan2 * f4));
}

// `data` holds a block's level-shifted samples in natural order; `quantval0` is the DC quantization value of its table
function dering(data: Int32Array, quantval0: number): void {
    const maxsample = 255 - 128, size = 64;
    // (the decoders don't handle overflow of the DC well: the overshoot is limited so the DC stays in range)
    let sum = 0, maxsampleCount = 0;
    for (let i = 0; i < size; i++) {
        sum += data[i];
        if (data[i] >= maxsample) maxsampleCount++;
    }
    // nothing reaches the maximum, or the block is flat: nothing to overshoot
    if (!maxsampleCount || maxsampleCount === size) return;
    const maxovershoot = maxsample + Math.min(Math.min(31, 2 * quantval0), Math.trunc((maxsample * size - sum) / maxsampleCount));

    // runs of pixels at the maximum, in zigzag order
    let n = 0;
    do {
        if (data[ZIGZAG[n]] < maxsample) {
            n++;
            continue;
        }
        const start = n;
        while (++n < size && data[ZIGZAG[n]] >= maxsample);
        const end = n;

        // the slopes outside the run, from the pixels before it (not right at its edge, which clipping may have flattened)
        const f1 = data[ZIGZAG[start >= 1 ? start - 1 : 0]], f2 = data[ZIGZAG[start >= 2 ? start - 2 : 0]];
        const l1 = data[ZIGZAG[end < size - 1 ? end : size - 1]], l2 = data[ZIGZAG[end < size - 2 ? end + 1 : size - 1]];
        let fslope = Math.max(f1 - f2, maxsample - f1);
        let lslope = Math.max(l1 - l2, maxsample - l1);
        // (an unknown slope at either end of the block: the curve is symmetric)
        if (start === 0) fslope = lslope;
        if (end === size) lslope = fslope;

        // the first and last pixels of the run are left to the curve's ends
        const length = end - start;
        const step = f32(1 / (length + 1));
        let position = step;
        for (let i = start; i < end; i++) {
            data[ZIGZAG[i]] = Math.min(Math.ceil(catmullRom(maxsample - fslope, maxsample, maxsample, maxsample - lslope, position, length)), maxovershoot);
            position = f32(position + step);
        }
        n++;
    } while (n < size);
}

// libjpeg's integer forward DCT (jfdctint.c, jpeg_fdct_islow) of the block at `offset` in a plane, its samples
// centered around 0, into d (scaled up by 8). The same arithmetic as fdctSamples, reading the plane directly: the
// common case, kept as fast as it was
function fdct(plane: Uint8Array, offset: number, stride: number, d: Int32Array): void {
    const P1 = CONST_BITS - PASS1_BITS, R1 = 1 << P1 - 1;

    for (let row = 0; row < 64; row += 8, offset += stride) {
        const s0 = plane[offset] - 128, s1 = plane[offset + 1] - 128, s2 = plane[offset + 2] - 128, s3 = plane[offset + 3] - 128;
        const s4 = plane[offset + 4] - 128, s5 = plane[offset + 5] - 128, s6 = plane[offset + 6] - 128, s7 = plane[offset + 7] - 128;
        let tmp4 = s3 - s4, tmp5 = s2 - s5, tmp6 = s1 - s6, tmp7 = s0 - s7;
        const tmp0 = s0 + s7, tmp1 = s1 + s6, tmp2 = s2 + s5, tmp3 = s3 + s4;

        const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3, tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;
        d[row] = tmp10 + tmp11 << PASS1_BITS;
        d[row + 4] = tmp10 - tmp11 << PASS1_BITS;
        const z1 = (tmp12 + tmp13) * FIX_0_541196100;
        d[row + 2] = z1 + tmp13 * FIX_0_765366865 + R1 >> P1;
        d[row + 6] = z1 - tmp12 * FIX_1_847759065 + R1 >> P1;

        let o1 = tmp4 + tmp7, o2 = tmp5 + tmp6, o3 = tmp4 + tmp6, o4 = tmp5 + tmp7;
        const z5 = (o3 + o4) * FIX_1_175875602;
        tmp4 *= FIX_0_298631336;
        tmp5 *= FIX_2_053119869;
        tmp6 *= FIX_3_072711026;
        tmp7 *= FIX_1_501321110;
        o1 *= -FIX_0_899976223;
        o2 *= -FIX_2_562915447;
        o3 = o3 * -FIX_1_961570560 + z5;
        o4 = o4 * -FIX_0_390180644 + z5;
        d[row + 7] = tmp4 + o1 + o3 + R1 >> P1;
        d[row + 5] = tmp5 + o2 + o4 + R1 >> P1;
        d[row + 3] = tmp6 + o2 + o3 + R1 >> P1;
        d[row + 1] = tmp7 + o1 + o4 + R1 >> P1;
    }

    const P2 = CONST_BITS + PASS1_BITS, R2 = 1 << P2 - 1;

    for (let c = 0; c < 8; c++) {
        const s0 = d[c], s1 = d[c + 8], s2 = d[c + 16], s3 = d[c + 24], s4 = d[c + 32], s5 = d[c + 40], s6 = d[c + 48], s7 = d[c + 56];
        let tmp4 = s3 - s4, tmp5 = s2 - s5, tmp6 = s1 - s6, tmp7 = s0 - s7;
        const tmp0 = s0 + s7, tmp1 = s1 + s6, tmp2 = s2 + s5, tmp3 = s3 + s4;

        const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3, tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;
        d[c] = tmp10 + tmp11 + (1 << PASS1_BITS - 1) >> PASS1_BITS;
        d[c + 32] = tmp10 - tmp11 + (1 << PASS1_BITS - 1) >> PASS1_BITS;
        const z1 = (tmp12 + tmp13) * FIX_0_541196100;
        d[c + 16] = z1 + tmp13 * FIX_0_765366865 + R2 >> P2;
        d[c + 48] = z1 - tmp12 * FIX_1_847759065 + R2 >> P2;

        let o1 = tmp4 + tmp7, o2 = tmp5 + tmp6, o3 = tmp4 + tmp6, o4 = tmp5 + tmp7;
        const z5 = (o3 + o4) * FIX_1_175875602;
        tmp4 *= FIX_0_298631336;
        tmp5 *= FIX_2_053119869;
        tmp6 *= FIX_3_072711026;
        tmp7 *= FIX_1_501321110;
        o1 *= -FIX_0_899976223;
        o2 *= -FIX_2_562915447;
        o3 = o3 * -FIX_1_961570560 + z5;
        o4 = o4 * -FIX_0_390180644 + z5;
        d[c + 56] = tmp4 + o1 + o3 + R2 >> P2;
        d[c + 40] = tmp5 + o2 + o4 + R2 >> P2;
        d[c + 24] = tmp6 + o2 + o3 + R2 >> P2;
        d[c + 8] = tmp7 + o1 + o4 + R2 >> P2;
    }
}

// libjpeg's integer forward DCT (jfdctint.c, jpeg_fdct_islow) of a block's level-shifted samples s (natural order,
// not changed) into d (scaled up by 8), for the deringing path
function fdctSamples(s: Int32Array, d: Int32Array): void {
    const P1 = CONST_BITS - PASS1_BITS, R1 = 1 << P1 - 1;

    for (let row = 0; row < 64; row += 8) {
        const s0 = s[row], s1 = s[row + 1], s2 = s[row + 2], s3 = s[row + 3];
        const s4 = s[row + 4], s5 = s[row + 5], s6 = s[row + 6], s7 = s[row + 7];
        let tmp4 = s3 - s4, tmp5 = s2 - s5, tmp6 = s1 - s6, tmp7 = s0 - s7;
        const tmp0 = s0 + s7, tmp1 = s1 + s6, tmp2 = s2 + s5, tmp3 = s3 + s4;

        const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3, tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;
        d[row] = tmp10 + tmp11 << PASS1_BITS;
        d[row + 4] = tmp10 - tmp11 << PASS1_BITS;
        const z1 = (tmp12 + tmp13) * FIX_0_541196100;
        d[row + 2] = z1 + tmp13 * FIX_0_765366865 + R1 >> P1;
        d[row + 6] = z1 - tmp12 * FIX_1_847759065 + R1 >> P1;

        let o1 = tmp4 + tmp7, o2 = tmp5 + tmp6, o3 = tmp4 + tmp6, o4 = tmp5 + tmp7;
        const z5 = (o3 + o4) * FIX_1_175875602;
        tmp4 *= FIX_0_298631336;
        tmp5 *= FIX_2_053119869;
        tmp6 *= FIX_3_072711026;
        tmp7 *= FIX_1_501321110;
        o1 *= -FIX_0_899976223;
        o2 *= -FIX_2_562915447;
        o3 = o3 * -FIX_1_961570560 + z5;
        o4 = o4 * -FIX_0_390180644 + z5;
        d[row + 7] = tmp4 + o1 + o3 + R1 >> P1;
        d[row + 5] = tmp5 + o2 + o4 + R1 >> P1;
        d[row + 3] = tmp6 + o2 + o3 + R1 >> P1;
        d[row + 1] = tmp7 + o1 + o4 + R1 >> P1;
    }

    const P2 = CONST_BITS + PASS1_BITS, R2 = 1 << P2 - 1;

    for (let c = 0; c < 8; c++) {
        const s0 = d[c], s1 = d[c + 8], s2 = d[c + 16], s3 = d[c + 24], s4 = d[c + 32], s5 = d[c + 40], s6 = d[c + 48], s7 = d[c + 56];
        let tmp4 = s3 - s4, tmp5 = s2 - s5, tmp6 = s1 - s6, tmp7 = s0 - s7;
        const tmp0 = s0 + s7, tmp1 = s1 + s6, tmp2 = s2 + s5, tmp3 = s3 + s4;

        const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3, tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;
        d[c] = tmp10 + tmp11 + (1 << PASS1_BITS - 1) >> PASS1_BITS;
        d[c + 32] = tmp10 - tmp11 + (1 << PASS1_BITS - 1) >> PASS1_BITS;
        const z1 = (tmp12 + tmp13) * FIX_0_541196100;
        d[c + 16] = z1 + tmp13 * FIX_0_765366865 + R2 >> P2;
        d[c + 48] = z1 - tmp12 * FIX_1_847759065 + R2 >> P2;

        let o1 = tmp4 + tmp7, o2 = tmp5 + tmp6, o3 = tmp4 + tmp6, o4 = tmp5 + tmp7;
        const z5 = (o3 + o4) * FIX_1_175875602;
        tmp4 *= FIX_0_298631336;
        tmp5 *= FIX_2_053119869;
        tmp6 *= FIX_3_072711026;
        tmp7 *= FIX_1_501321110;
        o1 *= -FIX_0_899976223;
        o2 *= -FIX_2_562915447;
        o3 = o3 * -FIX_1_961570560 + z5;
        o4 = o4 * -FIX_0_390180644 + z5;
        d[c + 56] = tmp4 + o1 + o3 + R2 >> P2;
        d[c + 40] = tmp5 + o2 + o4 + R2 >> P2;
        d[c + 24] = tmp6 + o2 + o3 + R2 >> P2;
        d[c + 8] = tmp7 + o1 + o4 + R2 >> P2;
    }
}

class BitWriter extends ByteWriter {
    bits = 0;
    count = 0;

    // writes `size` bits MSB first, stuffing a zero after every 0xff byte
    write(value: number, size: number): void {
        this.bits = this.bits << size | value & (1 << size) - 1;
        this.count += size;

        while (this.count >= 8) {
            this.count -= 8;
            const byte = this.bits >>> this.count & 0xff;
            this.reserve(2);
            this.buffer[this.length++] = byte;
            if (byte === 0xff) this.buffer[this.length++] = 0x00;
        }

        this.bits &= (1 << this.count) - 1;
    }

    // pads the last byte with ones
    flush(): void {
        if (this.count) this.write((1 << 8 - this.count) - 1, 8 - this.count);
    }

}

