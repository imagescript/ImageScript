/*!
 * The Rasterizer class is translated from font-rs (https://github.com/raphlinus/font-rs)
 * Copyright 2015 Google Inc., Apache License 2.0 (see THIRD_PARTY_NOTICES.md and licenses/Apache-2.0.txt)
 */

import { Font, PathCommand } from './font.ts';
import { Hinter } from './hinting.ts';
import { ColorLayer, BitmapGlyph, parseColorLayers, parseBitmaps, bitmapPixels, LAYER_WORK, MAX_BITMAP_GLYPH_PIXELS } from './color.ts';
import { Direction } from './buffer.ts';
import { ShapeFont, shapeFont, shapeRun, isDefaultIgnorableCodepoint, Features } from './shape.ts';
import { shown } from '../util/options.ts';
import './shapers/index.ts';
import { classOf, resolve, lineLevels, Paragraph as BidiParagraph } from './bidi.ts';
import { lineBreaks, Break } from './linebreak.ts';
import { graphemeBoundaries, scripts } from './segment.ts';
import { PaintGlyphs, parsePaintGlyphs, paintExtent, renderPaintGlyph } from './colr.ts';
import { FontWork, newFontWork, addPixels, useFontWork, allowFont, chargeFont } from './work.ts';
import { decode as decodePNG } from '../codecs/png.ts';
import { resample, TRIANGLE } from '../util/resample.ts';
import { MAX_PIXELS, LimitError } from '../util/limits.ts';

/** the layout options checked and with their defaults (see textLayout() in text-layout.ts) */
export interface Layout {
    /** the box the text is wrapped to, cut off at and aligned in (the image's size inside the outline); undefined: the text's size */
    width: number | undefined;
    height: number | undefined;
    wrapStyle: 'word' | 'char';
    /** undefined: the start of each paragraph's direction (left for left-to-right text, right for right-to-left) */
    horizontalAlign: 'left' | 'center' | 'right' | undefined;
    verticalAlign: 'top' | 'middle' | 'bottom';
}

export interface GlyphBitmap {
    data: Uint8Array;
    width: number;
    height: number;
    /** offset from the pen position */
    left: number;
    /** offset above the baseline */
    top: number;
}

/** a color glyph's premultiplied RGBA pixels, placed like a {@link GlyphBitmap} */
interface ColorBitmap {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    left: number;
    top: number;
}

/** a font with what's derived from it for one size, and its glyphs (kept across calls) */
interface SizedFont {
    font: Font;
    /** pixels per font unit */
    scale: number;
    hinter: Hinter | null;
    layers: ((glyph: number) => ColorLayer[] | null) | null;
    bitmaps: ((glyph: number) => BitmapGlyph | null) | null;
    paints: PaintGlyphs | null;
    shaping: ShapeFont;
    glyphs: Map<number, Glyph>;
}

interface Glyph {
    index: number;
    font: SizedFont;
    /** outline and its scale to pixels (1 for hinted outlines, which are in pixels) */
    path: PathCommand[];
    scale: number;
    /** advance width in pixels */
    advance: number;
    /** horizontal ink extent relative to the pen position in pixels, null for glyphs without outline */
    ink: { left: number, right: number } | null;
    /** bitmaps per subpixel offset */
    bitmaps: Array<GlyphBitmap | null>;
    /** the paint graph (COLR version 1), the layers (version 0) or the bitmap of color glyphs */
    color: { paint: true } | { layers: ColorLayer[] } | { bitmap: BitmapGlyph } | null;
    /** color bitmaps by subpixel offset and text color (bitmap glyphs only have the one for offset 0) */
    colors: Map<string, ColorBitmap | null>;
}

/** a glyph placed on a line: its pen position and the offset of its drawing (up is positive) in pixels */
interface PlacedGlyph {
    x: number;
    dx: number;
    dy: number;
    glyph: Glyph;
}

interface Line {
    glyphs: PlacedGlyph[];
    /** the right edge of the ink */
    extent: number;
    /** the left edge of the ink of a right-to-left line (a space at a wrap point sits there, before the ink), else 0 */
    start: number;
    /** whether the line's paragraph runs right to left (its start is on the right) */
    rtl: boolean;
}

// glyphs are rasterized at quarter pixel offsets
const SUBPIXELS = 4;
// the largest glyph bitmap (2^26 pixels, 8192 pixels square)
const MAX_GLYPH_PIXELS = 1 << 26;

// parsed fonts are cached per memory region, so new views of the same font data (e.g. from node Buffers) hit the cache
const fonts = new WeakMap<ArrayBufferLike, Map<string, Font>>();
const hinters = new WeakMap<Font, Hinter>();
const colorTables = new WeakMap<Font, { layers: ((glyph: number) => ColorLayer[] | null) | null, paints: PaintGlyphs | null }>();
// sizes (and hinting) per font, a few of them
const sizes = new WeakMap<Font, Map<string, SizedFont>>();
const SIZES = 16;
// the path commands of the glyphs a font's sizes hold (hinted glyphs have outlines of their own for each size): 2^19, some
// 80 MB, and 2 a byte of the font. Above it they are dropped before the next render
const MAX_PATHS = 2 ** 19, PATHS_PER_BYTE = 2;
const heldPaths = new WeakMap<Font, number>();

export function loadFont(data: Uint8Array): Font {
    let regions = fonts.get(data.buffer);
    if (!regions) fonts.set(data.buffer, regions = new Map<string, Font>());

    const key = `${data.byteOffset}:${data.byteLength}`;
    let font = regions.get(key);
    if (!font) regions.set(key, font = new Font(data));
    return font;
}

// the axis names of renderText's variations: registered axes by name (tags are fine too, custom axes have theirs)
const AXES: Record<string, string> = { weight: 'wght', width: 'wdth', slant: 'slnt', italic: 'ital', opticalSize: 'opsz' };

/** Axis values by tag of variations by name (weight, width, slant, italic, opticalSize) or 4-character tag */
export function axisValues(variations: Record<string, number | boolean>): Record<string, number> {
    const values: Record<string, number> = {};
    for (const [key, value] of Object.entries(variations)) {
        const tag = AXES[key] ?? (key.length === 4 ? key : null);
        if (!tag) throw new RangeError(`Unknown font variation ${key}: use weight, width, slant, italic, opticalSize or an axis tag`);
        const v = typeof value === 'boolean' ? +value : value;
        if (typeof v !== 'number') throw new TypeError(`The font variation ${key} must be a number or a boolean, not ${shown(v)}`);
        if (!Number.isFinite(v)) throw new RangeError(`Invalid font variation ${key}: ${String(value)}`);
        values[tag] = v;
    }
    return values;
}

function sizedFont(data: Uint8Array, size: number, hinting: boolean, variations: Record<string, number>): SizedFont {
    // (a variable font's instance: the optical size the font size unless given, like browsers' font-optical-sizing)
    const loaded = loadFont(data);
    allowFont(loaded, loaded.size);
    const font = loaded.withVariations({ opsz: size, ...variations });
    let bySize = sizes.get(font);
    if (!bySize) sizes.set(font, bySize = new Map<string, SizedFont>());
    if ((heldPaths.get(font) ?? 0) > MAX_PATHS + PATHS_PER_BYTE * font.size) {
        bySize.clear();
        keptBytes.delete(font);
        heldPaths.delete(font);
    }
    const key = `${size}:${hinting}`;
    let sized = bySize.get(key);
    if (sized) return sized;

    let hinter: Hinter | null = null;
    if (hinting && font.outlines === 'glyf') {
        hinter = hinters.get(font) ?? null;
        if (!hinter) hinters.set(font, hinter = new Hinter(font));
        if (!hinter.hasInstructions) hinter = null;
    }
    let shared = colorTables.get(font);
    if (!shared) colorTables.set(font, shared = { layers: parseColorLayers(font), paints: parsePaintGlyphs(font) });

    // (the sizes evicted take their rasters with them: the font's kept bytes start again)
    if (bySize.size >= SIZES) {
        bySize.clear();
        keptBytes.delete(font);
        heldPaths.delete(font);
    }
    bySize.set(key, sized = { font, scale: size / font.unitsPerEm, hinter, layers: shared.layers, bitmaps: parseBitmaps(font, size), paints: shared.paints, shaping: shapeFont(font), glyphs: new Map() });
    return sized;
}

// a glyph of a font, with its outline or color glyph data (hinted glyphs advance by whole pixels)
function glyphOf(f: SizedFont, index: number, size: number): Glyph {
    let g = f.glyphs.get(index);
    if (g) return g;

    const { font, scale, hinter } = f;
    // renderers that support COLR version 1 prefer it over the other color glyphs
    const paint = f.paints !== null && f.paints.paint(index) !== null;
    const bitmap = paint ? null : f.bitmaps?.(index) ?? null, layers = paint || bitmap ? null : f.layers?.(index) ?? null;
    const advance = font.advance(index) * scale;
    g = { index, font: f, path: [], scale, advance: hinter ? Math.round(advance) : advance, ink: null, bitmaps: [], color: null, colors: new Map() };
    if (paint) {
        g.color = { paint: true };
        const extent = paintExtent(font, f.paints as PaintGlyphs, index, glyph => font.outline(glyph));
        g.ink = extent && { left: extent.left * scale, right: extent.right * scale };
    } else if (bitmap) {
        const s = size / bitmap.ppem;
        g.color = { bitmap };
        g.ink = { left: bitmap.left * s, right: (bitmap.left + bitmap.width) * s };
    } else if (layers) {
        g.color = { layers };
        g.ink = inkExtent(layers.map(layer => font.outline(layer.glyph)), scale);
    } else {
        const hinted = hinter && hinter.glyph(index, size);
        if (hinted) Object.assign(g, { path: hinted.path, scale: 1, advance: hinted.advance, ink: inkExtent([hinted.path], 1) });
        else {
            g.path = font.outline(index);
            g.ink = inkExtent([g.path], scale);
        }
        heldPaths.set(font, (heldPaths.get(font) ?? 0) + g.path.length);
    }
    f.glyphs.set(index, g);
    return g;
}

/**
 * Lays out and rasterizes text
 * Lines start at ceil(ascender) and advance by ceil(ascender - descender + lineGap) of the first font. Every grapheme
 * (a character with its joined, modifying and combining ones, like an emoji sequence) comes from the first font that
 * has all of it. Paragraphs are ordered by the bidirectional algorithm, runs of one direction, script and font shaped
 * like HarfBuzz (see shape.ts), lines broken at UAX #14 opportunities. Glyphs are placed with subpixel precision; the
 * canvas spans from the origin to the furthest glyph edge
 * @param fonts TrueType/OpenType fonts, by priority (later ones are only loaded when the text needs them)
 * @param size font size in pixels per em
 * @param text
 * @param layout
 * @param hinting Whether to run TrueType fonts' hinting instructions, the glyphs of hinted fonts are then placed on
 *     whole pixels (fonts without instructions render as without hinting)
 * @param foreground RGBA color (0xrrggbbaa) of color glyph layers drawn in the text color
 * @param maxPixels the most pixels of the image the text becomes, with `pad` pixels more on every side (its outline):
 *     larger text throws a LimitError before anything that size is allocated
 * @return the coverage of the outline glyphs, and the premultiplied RGBA pixels of color glyphs (null without any)
 */
export async function render(fonts: Uint8Array[], size: number, text: string, layout: Layout, hinting = false, foreground = 0xffffffff, features: Features = [], variations: Record<string, number> = {}, maxPixels = MAX_PIXELS, pad = 0): Promise<{ width: number, height: number, coverage: Uint8Array, color: Uint8ClampedArray | null }> {
    // reading past the end of damaged or truncated font data throws a RangeError
    const work = newFontWork();
    try {
        return await layOut(fonts, size, text, layout, hinting, foreground, features, variations, maxPixels, pad, work);
    } catch (err) {
        if (err instanceof RangeError && !(err instanceof LimitError)) throw new Error('Font: damaged or truncated font data', { cause: err });
        throw err;
    } finally {
        useFontWork(null);
    }
}

async function layOut(fonts: Uint8Array[], size: number, text: string, layout: Layout, hinting: boolean, foreground: number, features: Features, variations: Record<string, number>, maxPixels: number, pad: number, work: FontWork): Promise<{ width: number, height: number, coverage: Uint8Array, color: Uint8ClampedArray | null }> {
    // (the fonts' work counts against this render's budget: set again wherever other renders could have run)
    useFontWork(work);
    const sized: SizedFont[] = [];
    const font = (i: number): SizedFont => sized[i] ??= sizedFont(fonts[i], size, hinting, variations);
    const primary = font(0);
    const ascent = Math.ceil(primary.font.ascender * primary.scale);
    // (at least a pixel, damaged fonts can have any metrics)
    const lineHeight = Math.max(1, Math.ceil((primary.font.ascender - primary.font.descender + primary.font.lineGap) * primary.scale));

    // paragraphs end at hard line breaks (CR LF, CR, LF, NEL, LS, PS)
    const paragraphs = text.split(/\r\n|[\r\n\u0085\u2028\u2029]/);
    const lines: Line[] = [];
    // (loops, not spreads: 200,000 lines or marks are more than a call takes arguments)
    for (const paragraph of paragraphs) for (const line of layOutParagraph(analyze(paragraph, fonts.length, font), layout, font, size, features)) lines.push(line);

    // lines that fit into the height, chosen by the vertical alignment
    let visible = lines;
    if (layout.height !== undefined) {
        const count = Math.max(1, Math.floor(layout.height / lineHeight));
        if (count < lines.length) {
            const start = layout.verticalAlign === 'bottom' ? lines.length - count
                : layout.verticalAlign === 'middle' ? lines.length - count >> 1 : 0;
            visible = lines.slice(start, start + count);
        }
    }

    // the box's size, else the text's: text without ink (empty, spaces) still makes an image, a transparent pixel wide
    let extent = 0;
    for (const line of visible) extent = Math.max(extent, line.extent);
    const width = layout.width ?? Math.max(1, Math.ceil(extent));
    const height = layout.height ?? visible.length * lineHeight;
    // the lines placed vertically in the box (a line taller than the box is cut off as the alignment says)
    const free = height - visible.length * lineHeight;
    const top = layout.verticalAlign === 'bottom' ? free : layout.verticalAlign === 'middle' ? Math.floor(free / 2) : 0;
    if (!((width + 2 * pad) * (height + 2 * pad) <= maxPixels))
        throw new LimitError(`Text too large to render: ${width + 2 * pad}x${height + 2 * pad} pixels exceed the limit of ${maxPixels} (the render options' maxPixels)`);
    addPixels(work, width * height);
    const coverage = new Uint8Array(width * height);
    let color: Uint8ClampedArray | null = null;
    // the pixels bitmap glyphs may be decoded and scaled to: 2^28 and 64 per pixel of the image, like the paint of an
    // SVG (1000 glyphs of 2048x2048 without advance took 39 s for a 32x1 image)
    const budget = { left: 2 ** 28 + 64 * width * height, image: width * height };
    // the bitmap glyphs scaled in this render, by glyph, at most 2^22 pixels of them (16 MB): kept with the font, those of
    // 64 glyphs from a strike at ppem 1 took 1 GB a size, and were never given back
    const scaled = new Map<Glyph, ColorBitmap | null>();
    let scaledPixels = 0;
    // the rasters of glyphs too large to keep with the font, kept for this render (at most 64 MB of them)
    const local = new Map<Glyph, Map<string, GlyphBitmap | ColorBitmap | null>>();
    let localBytes = 0;
    const keep = <T extends GlyphBitmap | ColorBitmap | null>(g: Glyph, key: string, raster: T, withFont: () => void): T => {
        const bytes = raster ? raster.data.length : 0;
        if (keptWithFont(g, bytes)) withFont();
        else if (localBytes + bytes <= 2 ** 26) {
            localBytes += bytes;
            let rasters = local.get(g);
            if (!rasters) local.set(g, rasters = new Map<string, GlyphBitmap | ColorBitmap | null>());
            rasters.set(key, raster);
        }
        return raster;
    };

    for (const [n, line] of visible.entries()) {
        const align = layout.horizontalAlign ?? (line.rtl ? 'right' : 'left');
        let offset = align === 'right' ? width - line.extent : align === 'center' ? (width - line.extent - line.start) / 2 : -line.start;
        if (primary.hinter) offset = Math.round(offset);
        const baseline = top + ascent + n * lineHeight;

        for (const { x, dx, dy, glyph: g } of line.glyphs) {
            if (!g.ink) continue;

            // whole pixels plus the closest subpixel offset (none for hinted glyphs); vertical offsets on whole pixels
            const position = g.font.hinter ? Math.round(offset + x + dx) : Math.round((offset + x + dx) * SUBPIXELS) / SUBPIXELS;
            const y = baseline - Math.round(dy);
            const pixel = Math.floor(position);
            let subpixel = Math.round((position - pixel) * SUBPIXELS);

            if (g.color) {
                // bitmaps are placed on whole pixels
                if ('bitmap' in g.color) subpixel = 0;
                const key = 'bitmap' in g.color ? '0' : `${subpixel}:${foreground}`;
                let bitmap = g.colors.get(key);
                if ('bitmap' in g.color) {
                    bitmap = scaled.get(g);
                    if (bitmap === undefined) {
                        bitmap = await scaledBitmap(g.color.bitmap, size / g.color.bitmap.ppem, budget);
                        useFontWork(work);
                        const pixels = bitmap ? bitmap.width * bitmap.height : 0;
                        if (scaledPixels + pixels <= 2 ** 22) {
                            scaledPixels += pixels;
                            scaled.set(g, bitmap);
                        }
                    }
                } else if (bitmap === undefined) {
                    bitmap = local.get(g)?.get(key) as ColorBitmap | null | undefined;
                    if (bitmap === undefined) {
                        const made = 'layers' in g.color ? layeredGlyph(g, g.color.layers, subpixel / SUBPIXELS, foreground, budget) : paintedGlyph(g, subpixel / SUBPIXELS, foreground);
                        spend(budget, made ? made.width * made.height : 0);
                        // (at most 8 colors a glyph with the font: one for each text color grew without end)
                        bitmap = g.colors.size < 8 ? keep(g, key, made, () => g.colors.set(key, made)) : keep(g, key, made, () => {});
                    }
                }
                if (bitmap) blitColor(color ??= new Uint8ClampedArray(width * height * 4), width, height, bitmap, pixel + bitmap.left, y - bitmap.top);
                continue;
            }

            let bitmap: GlyphBitmap | null | undefined = g.bitmaps[subpixel];
            if (bitmap === undefined) bitmap = local.get(g)?.get(`${subpixel}`) as GlyphBitmap | null | undefined;
            if (bitmap === undefined) {
                const made = rasterizeGlyph(g.path, g.scale, subpixel / SUBPIXELS);
                // (a glyph that isn't kept is rasterized again for each occurrence: 2000 huge ones took 260 s)
                spend(budget, made ? made.width * made.height : 0);
                bitmap = keep(g, `${subpixel}`, made, () => g.bitmaps[subpixel] = made);
            }
            if (bitmap) blit(coverage, width, height, bitmap, pixel + bitmap.left, y - bitmap.top);
        }
    }

    return { width, height, coverage, color };
}

// the bytes of glyph rasters kept with a font (an instance of a variable font) across renders, at all its sizes: 256 KB a
// raster (512x512 of coverage) and 4 MB a font at most (64 instances of a font may be kept). The others are kept for one render (62 letters at size 6000 kept 774 MB with the font, for
// good, and one more each size)
const keptBytes = new WeakMap<Font, number>();
function keptWithFont(g: Glyph, bytes: number): boolean {
    if (bytes > 2 ** 18) return false;
    const kept = (keptBytes.get(g.font.font) ?? 0) + bytes;
    if (kept > 2 ** 22) return false;
    keptBytes.set(g.font.font, kept);
    return true;
}

/** a paragraph's text with what laying it out needs */
interface Paragraph {
    codepoints: number[];
    bidi: BidiParagraph;
    /** per character: its font, its script for shaping */
    fontOf: Int32Array;
    scripts: string[];
    /** UAX #14 break opportunities and grapheme boundaries before each character (and at the end) */
    breaks: Uint8Array;
    graphemes: Uint8Array;
}

/**
 * The analysis of a paragraph: its bidirectional levels, graphemes, scripts, line breaks, and fonts. Every grapheme
 * comes from the first font that has all of its (visible) characters, composed or decomposed, preferring color glyphs
 * before an emoji variation selector and others before a text one
 */
function analyze(text: string, count: number, font: (i: number) => SizedFont): Paragraph {
    // (a tab is drawn as a space: fonts rarely have a glyph for it, and the missing-glyph box showed. It keeps its own
    // bidirectional class and line breaks)
    const characters = Array.from(text, char => char.codePointAt(0) as number);
    const codepoints = characters.map(c => c === 0x09 ? 0x20 : c);
    const n = codepoints.length;
    const has = (f: SizedFont, codepoint: number): boolean => f.font.glyphIndex(codepoint) !== 0;
    const isColor = (f: SizedFont, codepoint: number): boolean => {
        const index = f.font.glyphIndex(codepoint);
        return !!(f.paints && f.paints.paint(index) !== null || f.bitmaps?.(index) || f.layers?.(index));
    };

    // the font of a grapheme (later fonts are only loaded when the earlier ones miss a character), -1 if none has all
    const choose = (grapheme: number[]): number => {
        const needed = grapheme.filter(c => !isDefaultIgnorableCodepoint(c));
        const variation = grapheme.find(c => c === 0xfe0f || c === 0xfe0e);
        let first = -1;
        for (let i = 0; i < count; i++) {
            const f = font(i);
            if (!needed.every(c => has(f, c))) continue;
            if (first < 0) first = i;
            if (!variation || !needed.length || (variation === 0xfe0f) === isColor(f, needed[0])) return i;
        }
        return first;
    };
    const normalized = (grapheme: number[], form: string): number[] => Array.from(grapheme.map(c => String.fromCodePoint(c)).join('').normalize(form), char => char.codePointAt(0) as number);

    const graphemes = graphemeBoundaries(codepoints), fontOf = new Int32Array(n);
    for (let start = 0; start < n;) {
        let end = start + 1;
        while (end < n && !graphemes[end]) end++;
        const grapheme = codepoints.slice(start, end);
        // (shaping composes and decomposes like the font needs)
        // (the other form only when needed)
        let chosen = grapheme.length > 1 ? choose(normalized(grapheme, 'NFC')) : choose(grapheme);
        if (chosen < 0) chosen = choose(grapheme.length > 1 ? grapheme : normalized(grapheme, 'NFD'));
        if (chosen >= 0) fontOf.fill(chosen, start, end);
        else for (let k = start; k < end; k++) fontOf[k] = Math.max(0, choose([codepoints[k]]));
        start = end;
    }

    return {
        codepoints, fontOf, graphemes,
        bidi: resolve(characters.map(classOf), characters),
        scripts: scripts(codepoints),
        breaks: lineBreaks(characters),
    };
}

// characters of context around a run for joining scripts
const CONTEXT = 5;

/**
 * Shapes the characters start to end of a paragraph with the given embedding levels: runs of one level, script and
 * font, in visual order. The glyphs are placed from x = 0; advances is the width by cluster (its first character), and
 * overhangs how far the ink of a left-to-right cluster reaches past its advance (negative: how much earlier it ends)
 */
function shapeRange(p: Paragraph, start: number, end: number, levels: ArrayLike<number>, font: (i: number) => SizedFont, size: number, features: Features): { glyphs: PlacedGlyph[], width: number, advances: Map<number, number>, overhangs: Map<number, number> } {
    // runs: [start, end, level], characters removed by bidi rule X9 take the level before them
    const runs: Array<[number, number, number]> = [];
    let lastLevel = p.bidi.level;
    const levelAt = (i: number): number => levels[i] >= 0 ? lastLevel = levels[i] : lastLevel;
    for (let i = start; i < end;) {
        const level = levelAt(i), script = p.scripts[i], f = p.fontOf[i];
        let j = i + 1;
        while (j < end && (levels[j] < 0 || levels[j] === level) && p.scripts[j] === script && p.fontOf[j] === f) j++;
        runs.push([i, j, level]);
        i = j;
    }

    // L2: from the highest level to the lowest odd one, reverse sequences of runs at that level or higher
    let highest = 0, lowestOdd = Infinity;
    for (const [, , level] of runs) {
        highest = Math.max(highest, level);
        if (level & 1) lowestOdd = Math.min(lowestOdd, level);
    }
    for (let level = highest; level >= lowestOdd; level--)
        for (let i = 0; i < runs.length;) {
            if (runs[i][2] < level) {
                i++;
                continue;
            }
            let j = i;
            while (j < runs.length && runs[j][2] >= level) j++;
            const reversed = runs.slice(i, j).reverse();
            for (let k = i; k < j; k++) runs[k] = reversed[k - i];
            i = j;
        }

    const glyphs: PlacedGlyph[] = [], advances = new Map<number, number>(), overhangs = new Map<number, number>();
    // hinted glyphs: their hinted advances, with the positioning's adjustments rounded as they add up (so that a
    // kerning split between two glyphs is rounded once)
    let x = 0, adjustment = 0;
    for (const [rs, re, level] of runs) {
        const f = font(p.fontOf[rs]);
        const before = p.codepoints.slice(Math.max(0, rs - CONTEXT), rs).reverse(), after = p.codepoints.slice(re, re + CONTEXT);
        const clusters = Array.from({ length: re - rs }, (_, k) => rs + k);
        const shaped = shapeRun(f.shaping, p.codepoints.slice(rs, re), p.scripts[rs], level & 1 ? Direction.RTL : Direction.LTR, clusters, { before, after }, features);
        for (const info of shaped) {
            const g = glyphOf(f, info.codepoint, size);
            let advance: number;
            if (f.hinter) {
                // (x already holds the rounded adjustment so far)
                const before = Math.round(adjustment);
                glyphs.push({ x, dx: Math.round(adjustment + info.xOffset * f.scale) - before, dy: Math.round(info.yOffset * f.scale), glyph: g });
                adjustment += (info.xAdvance - f.font.advance(info.codepoint)) * f.scale;
                advance = g.advance + Math.round(adjustment) - before;
            } else {
                advance = info.xAdvance * f.scale;
                glyphs.push({ x, dx: info.xOffset * f.scale, dy: info.yOffset * f.scale, glyph: g });
            }
            advances.set(info.cluster, (advances.get(info.cluster) ?? 0) + advance);
            x += advance;
            if (!(level & 1)) {
                // (relative to the end of the cluster so far, which this glyph moved by its advance)
                const before = (overhangs.get(info.cluster) ?? -Infinity) - advance, { dx } = glyphs[glyphs.length - 1];
                overhangs.set(info.cluster, g.ink ? Math.max(before, dx + g.ink.right - advance) : before);
            }
        }
    }
    return { glyphs, width: x, advances, overhangs };
}

// the right and left edges of the glyphs' ink
function inkEdges(glyphs: PlacedGlyph[]): { extent: number, left: number } {
    let extent = 0, left = Infinity;
    for (const { x, dx, glyph } of glyphs) if (glyph.ink) {
        extent = Math.max(extent, x + dx + glyph.ink.right);
        left = Math.min(left, x + dx + glyph.ink.left);
    }
    return { extent, left };
}

// whitespace that hangs at the end of a line (not counted when it fits)
const isSpace = (codepoint: number): boolean => codepoint === 0x20 || codepoint === 0x09 || codepoint === 0x3000 || codepoint >= 0x2000 && codepoint <= 0x200a;

/** breaks a paragraph into lines and shapes them (reordered by the bidirectional algorithm) */
function layOutParagraph(p: Paragraph, layout: Layout, font: (i: number) => SizedFont, size: number, features: Features): Line[] {
    const n = p.codepoints.length;
    const rtl = (p.bidi.level & 1) === 1;
    if (!n) return [{ glyphs: [], extent: 0, start: 0, rtl }];

    // the width of each character's cluster in the paragraph shaped as one line (characters within a cluster have
    // none, and lines can't break inside clusters)
    const whole = shapeRange(p, 0, n, p.bidi.levels, font, size, features);
    const width = new Float64Array(n), starts = new Uint8Array(n + 1);
    starts[n] = 1;
    for (const [cluster, advance] of whole.advances) {
        width[cluster] = advance;
        starts[cluster] = 1;
    }
    // (characters the shaping removed belong to the cluster before them)
    starts[0] = 1;
    // how far each cluster reaches past its advance when it ends a line: a line fits by its ink, like the width of text
    // without a given one is measured. Right-to-left text, whose last character isn't the rightmost, by its advances
    const reach = new Float64Array(n).fill(-Infinity);
    for (const cluster of whole.advances.keys())
        reach[cluster] = (rtl ? undefined : whole.overhangs.get(cluster)) ?? (isSpace(p.codepoints[cluster]) ? -Infinity : 0);

    // where lines can end: break opportunities (or graphemes, for char wrapping) at cluster starts
    const canBreak = (i: number): boolean => starts[i] === 1 && (layout.wrapStyle === 'char' ? p.graphemes[i] === 1 : p.breaks[i] !== Break.None);
    const ranges: Array<[number, number]> = [];
    let lineStart = 0;
    // (a paragraph that fits as a whole is one line in any direction)
    const mandatory = p.breaks.indexOf(Break.Mandatory, 1);
    if ((mandatory < 0 || mandatory >= n) && inkEdges(whole.glyphs).extent <= (layout.width ?? Infinity)) {
        ranges.push([0, n]);
        lineStart = n;
    }
    while (lineStart < n) {
        let fit = -1, emergency = -1, used = 0, right = 0;
        for (let i = lineStart; i < n; i++) {
            used += width[i];
            right = Math.max(right, used + reach[i]);
            const end = i + 1;
            if (!starts[end]) continue;
            // mandatory breaks (line separators) end the line
            if (p.breaks[end] === Break.Mandatory && end < n) {
                fit = end;
                break;
            }
            const fits = right <= (layout.width ?? Infinity);
            if (!fits) break;
            if (canBreak(end)) fit = end;
            if (p.graphemes[end]) emergency = end;
        }
        // a line holds at least one grapheme: words wider than the line break between graphemes
        if (fit < 0) {
            fit = emergency;
            if (fit < 0) {
                fit = lineStart + 1;
                while (fit < n && !(starts[fit] && p.graphemes[fit])) fit++;
            }
        }
        ranges.push([lineStart, fit]);
        lineStart = fit;
    }

    // every line shaped by itself, with the levels of rule L1
    // (one array of the levels for all lines, each line sets and reads its own range: one per line took quadratic time)
    const shifted = new Int8Array(n);
    return ranges.map(([start, end]) => {
        const levels = lineLevels(p.bidi, start, end);
        shifted.set(levels, start);
        const { glyphs } = ranges.length === 1 ? whole : shapeRange(p, start, end, shifted, font, size, features);
        const { extent, left } = inkEdges(glyphs);
        return { glyphs, extent, start: rtl && left < Infinity ? Math.max(0, left) : 0, rtl };
    });
}

/** spends pixels of a render's work budget (decoding, scaling and rasterizing glyphs), a LimitError when it's spent */
function spend(budget: { left: number }, pixels: number): void {
    if ((budget.left -= pixels) < 0)
        throw new LimitError('Text too complex: its glyphs take more work to decode, scale and rasterize than an image of this size allows (2^28 pixels and 64 per pixel of the image)');
}

// a bitmap glyph's PNG decoded and scaled from its strike to the font size, premultiplied
async function scaledBitmap(glyph: BitmapGlyph, scale: number, budget: { left: number, image: number }): Promise<ColorBitmap | null> {
    // (decoding takes about the time of 4 pixels a pixel, counted before it, as damaged ones take it too)
    const declared = bitmapPixels(glyph.png);
    if (!(declared <= MAX_BITMAP_GLYPH_PIXELS)) return null;
    spend(budget, 4 * Math.max(declared, 1));
    let decoded;
    try {
        decoded = await decodePNG(glyph.png, MAX_BITMAP_GLYPH_PIXELS);
    } catch {
        return null;
    }
    const width = Math.max(1, Math.round(decoded.width * scale)), height = Math.max(1, Math.round(decoded.height * scale));
    // (scaled from its strike to the size: from a strike at ppem 1, a 2048x2048 bitmap became 32768x32768 at size 16. A
    // glyph larger than 4 times the image, and than the largest bitmap glyph, isn't drawn)
    if (width * height > Math.max(MAX_BITMAP_GLYPH_PIXELS, 4 * budget.image)) return null;
    spend(budget, width * height);
    const data = new Uint8ClampedArray(width * height * 4);
    resample(new Uint8ClampedArray(decoded.pixels.buffer, decoded.pixels.byteOffset, decoded.pixels.length), decoded.width, decoded.height, width, height, TRIANGLE, data, true);
    premultiply(data);
    return { data, width, height, left: Math.round(glyph.left * scale), top: Math.round(glyph.top * scale) };
}

// a layered color glyph: every layer's outline filled with its color over the ones below, premultiplied
function layeredGlyph(g: Glyph, layers: ColorLayer[], offset: number, foreground: number, budget: { left: number }): ColorBitmap | null {
    // (the layers' boxes first, then one raster at a time: all of them at once took gigabytes for thousands of layers)
    let left = Infinity, top = -Infinity, right = -Infinity, bottom = Infinity;
    for (const layer of layers) {
        chargeFont(LAYER_WORK);
        const box = glyphBox(g.font.font.outline(layer.glyph), g.scale, offset);
        if (!box) continue;
        spend(budget, box.width * box.height);
        left = Math.min(left, box.left);
        top = Math.max(top, box.top);
        right = Math.max(right, box.left + box.width);
        bottom = Math.min(bottom, box.top - box.height);
    }
    if (right <= left) return null;

    const width = right - left, height = top - bottom;
    const data = new Uint8ClampedArray(width * height * 4);
    for (const layer of layers) {
        const bitmap = rasterizeGlyph(g.font.font.outline(layer.glyph), g.scale, offset), color = layer.color ?? foreground;
        if (!bitmap) continue;
        const r = color >>> 24, gr = color >> 16 & 255, b = color >> 8 & 255, a = color & 255;
        for (let y = 0; y < bitmap.height; y++)
            for (let x = 0; x < bitmap.width; x++) {
                const coverage = bitmap.data[y * bitmap.width + x];
                if (!coverage) continue;
                const o = ((top - bitmap.top + y) * width + bitmap.left - left + x) * 4;
                // source over, premultiplied
                const sa = coverage * a / 255, keep = 1 - sa / 255;
                data[o] = r * sa / 255 + data[o] * keep;
                data[o + 1] = gr * sa / 255 + data[o + 1] * keep;
                data[o + 2] = b * sa / 255 + data[o + 2] * keep;
                data[o + 3] = sa + data[o + 3] * keep;
            }
    }
    return { data, width, height, left, top };
}

// a COLR version 1 glyph, its outlines rasterized like the others
function paintedGlyph(g: Glyph, offset: number, foreground: number): ColorBitmap | null {
    const { font } = g.font;
    return renderPaintGlyph(font, g.font.paints as PaintGlyphs, g.index, g.scale, offset, foreground, glyph => font.outline(glyph), (path, clip) => rasterizeGlyph(path, 1, 0, clip));
}

function premultiply(rgba: Uint8ClampedArray): void {
    for (let i = 0; i < rgba.length; i += 4) {
        const a = rgba[i + 3] / 255;
        rgba[i] *= a;
        rgba[i + 1] *= a;
        rgba[i + 2] *= a;
    }
}

// horizontal ink extent of outlines in pixels
function inkExtent(paths: PathCommand[][], scale: number): Glyph['ink'] {
    let left = Infinity, right = -Infinity;
    for (const path of paths) {
        chargeFont(4 * path.length);
        for (const command of path)
            for (let i = 1; i < command.length; i += 2) {
                left = Math.min(left, (command[i] as number) * scale);
                right = Math.max(right, (command[i] as number) * scale);
            }
    }
    return right > left ? { left, right } : null;
}

// the part of a bitmap placed at x0, y0 that lies in the target: [x start, x end, y start, y end] in the bitmap
function clipped(width: number, height: number, bitmap: { width: number, height: number }, x0: number, y0: number): [number, number, number, number] {
    return [Math.max(0, -x0), Math.min(bitmap.width, width - x0), Math.max(0, -y0), Math.min(bitmap.height, height - y0)];
}

function blit(target: Uint8Array, width: number, height: number, bitmap: GlyphBitmap, x0: number, y0: number): void {
    const [xs, xe, ys, ye] = clipped(width, height, bitmap, x0, y0);
    for (let y = ys; y < ye; y++)
        for (let x = xs, s = y * bitmap.width + xs, o = (y0 + y) * width + x0 + xs; x < xe; x++, s++, o++) {
            const v = bitmap.data[s];
            if (v) target[o] = Math.min(255, target[o] + v);
        }
}

// draws premultiplied RGBA over the target (premultiplied RGBA as well)
function blitColor(target: Uint8ClampedArray, width: number, height: number, bitmap: ColorBitmap, x0: number, y0: number): void {
    const [xs, xe, ys, ye] = clipped(width, height, bitmap, x0, y0);
    for (let y = ys; y < ye; y++)
        for (let x = xs, s = (y * bitmap.width + xs) * 4, o = ((y0 + y) * width + x0 + xs) * 4; x < xe; x++, s += 4, o += 4) {
            const sa = bitmap.data[s + 3];
            if (!sa) continue;
            const keep = 1 - sa / 255;
            target[o] = bitmap.data[s] + target[o] * keep;
            target[o + 1] = bitmap.data[s + 1] + target[o + 1] * keep;
            target[o + 2] = bitmap.data[s + 2] + target[o + 2] * keep;
            target[o + 3] = sa + target[o + 3] * keep;
        }
}

/**
 * Rasterizes a glyph outline into an 8-bit coverage bitmap
 * @param {Array} path outline in font units (y up)
 * @param {number} scale pixels per font unit
 * @param {number} [offset=0] horizontal subpixel offset
 * @param clip the area (pixels, y up) to rasterize the outline within, if not all of it
 * @return {{data: Uint8Array, width: number, height: number, left: number, top: number}|null}
 *     left/top position the bitmap relative to the pen position on the baseline (top is measured upwards)
 */
export function rasterizeGlyph(path: PathCommand[], scale: number, offset = 0, clip?: { left: number, top: number, right: number, bottom: number }): GlyphBitmap | null {
    const box = glyphBox(path, scale, offset, clip);
    if (!box) return null;
    const { left, top, width, height } = box;
    chargeFont(crossings(path, scale, width, height));

    const raster = new Rasterizer(width, height);
    // flip y and move the bitmap origin to (left, top)
    const tx = (x: number): number => x * scale + offset - left;
    const ty = (y: number): number => top - y * scale;

    let sx = 0, sy = 0, cx = 0, cy = 0;
    for (const command of path) {
        switch (command[0]) {
            case 'M':
                sx = cx = tx(command[1]);
                sy = cy = ty(command[2]);
                break;
            case 'L': {
                const x = tx(command[1]), y = ty(command[2]);
                raster.line(cx, cy, x, y);
                cx = x;
                cy = y;
                break;
            }
            case 'Q': {
                const x = tx(command[3]), y = ty(command[4]);
                raster.quad(cx, cy, tx(command[1]), ty(command[2]), x, y);
                cx = x;
                cy = y;
                break;
            }
            case 'C': {
                const x = tx(command[5]), y = ty(command[6]);
                raster.cubic(cx, cy, tx(command[1]), ty(command[2]), tx(command[3]), ty(command[4]), x, y);
                cx = x;
                cy = y;
                break;
            }
            case 'Z':
                if (cx !== sx || cy !== sy) raster.line(cx, cy, sx, sy);
                cx = sx;
                cy = sy;
                break;
        }
    }

    return { data: raster.coverage(), width, height, left, top };
}

// the box of a glyph's bitmap, see rasterizeGlyph()
function glyphBox(path: PathCommand[], scale: number, offset: number, clip?: { left: number, top: number, right: number, bottom: number }): { left: number, top: number, width: number, height: number } | null {
    if (!path.length) return null;
    chargeFont(4 * path.length);

    let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
    for (const command of path)
        for (let i = 1; i < command.length; i += 2) {
            const x = (command[i] as number) * scale + offset, y = (command[i + 1] as number) * scale;
            if (x < xmin) xmin = x;
            if (x > xmax) xmax = x;
            if (y < ymin) ymin = y;
            if (y > ymax) ymax = y;
        }

    // only the part within the clip: the rasterizer puts what lies left of the bitmap into its first column, what lies
    // right of it evens out at the row's end, rows above and below are left out
    let left = Math.floor(xmin), right = Math.ceil(xmax), bottom = Math.floor(ymin), top = Math.ceil(ymax);
    if (clip) {
        left = Math.max(left, clip.left);
        right = Math.min(right, clip.right);
        bottom = Math.max(bottom, clip.bottom);
        top = Math.min(top, clip.top);
    }
    const width = right - left, height = top - bottom;
    // (damaged fonts can have coordinates that aren't numbers, or are far out)
    if (!(width > 0 && height > 0) || width * height > MAX_GLYPH_PIXELS) return null;
    return { left, top, width, height };
}

// about how many rows and columns of a bitmap an outline crosses, at most (its lines, and the lines between its curves'
// points, are at least as long as the curves): thousands of lines from its top to its bottom take longer than its pixels
function crossings(path: PathCommand[], scale: number, width: number, height: number): number {
    let sum = 0, x = 0, y = 0;
    for (const command of path)
        for (let i = 1; i < command.length; i += 2) {
            const px = command[i] as number, py = command[i + 1] as number;
            // (damaged fonts can have coordinates that aren't numbers)
            sum += (Math.min(width, Math.abs(px - x) * scale) || 0) + (Math.min(height, Math.abs(py - y) * scale) || 0);
            x = px;
            y = py;
        }
    return sum;
}

/**
 * Signed area coverage rasterizer: every line segment adds its area to an accumulation buffer,
 * a prefix sum over each row yields the coverage
 */
export class Rasterizer {
    width: number;
    height: number;
    accumulation: Float32Array;

    constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        this.accumulation = new Float32Array(width * height + 4);
    }

    line(x0: number, y0: number, x1: number, y1: number): void {
        if (y0 === y1) return;
        // segments crossing the left or right edge are split there, so the parts outside run along the edge: what lies
        // left of the bitmap covers its rows from the first column, what lies right of it evens out at the row's end.
        // (Outlines clipped to a part, and subdivided curves landing a hair outside, e.g. -1e-17 on the left edge)
        for (const edge of [0, this.width])
            if ((x0 - edge) * (x1 - edge) < 0) {
                const y = y0 + (y1 - y0) * (edge - x0) / (x1 - x0);
                this.line(x0, y0, edge, y);
                this.line(edge, y, x1, y1);
                return;
            }
        x0 = x0 < 0 ? 0 : x0 > this.width ? this.width : x0;
        x1 = x1 < 0 ? 0 : x1 > this.width ? this.width : x1;

        let dir = 1;
        if (y0 > y1) {
            dir = -1;
            [x0, y0, x1, y1] = [x1, y1, x0, y0];
        }

        const a = this.accumulation;
        const w = this.width;
        const dxdy = (x1 - x0) / (y1 - y0);
        let x = x0;
        if (y0 < 0) x -= y0 * dxdy;

        const yEnd = Math.min(this.height, Math.ceil(y1));
        for (let y = Math.max(0, y0 | 0); y < yEnd; y++) {
            const lineStart = y * w;
            const dy = Math.min(y + 1, y1) - Math.max(y, y0);
            let xNext = x + dxdy * dy;
            xNext = xNext < 0 ? 0 : xNext > w ? w : xNext;
            const d = dy * dir;
            const xa = x < xNext ? x : xNext, xb = x < xNext ? xNext : x;

            const xaFloor = Math.floor(xa);
            const xai = xaFloor;
            const xbCeil = Math.ceil(xb);
            const xbi = xbCeil;
            const index = lineStart + xai;

            if (index >= 0) {
                if (xbi <= xai + 1) {
                    const xmf = 0.5 * (x + xNext) - xaFloor;
                    a[index] += d - d * xmf;
                    a[index + 1] += d * xmf;
                } else {
                    const s = 1 / (xb - xa);
                    const xaf = xa - xaFloor;
                    const a0 = 0.5 * s * (1 - xaf) * (1 - xaf);
                    const xbf = xb - xbCeil + 1;
                    const am = 0.5 * s * xbf * xbf;

                    a[index] += d * a0;
                    if (xbi === xai + 2) a[index + 1] += d * (1 - a0 - am);
                    else {
                        const a1 = s * (1.5 - xaf);
                        a[index + 1] += d * (a1 - a0);
                        for (let xi = xai + 2; xi < xbi - 1; xi++) a[lineStart + xi] += d * s;
                        const a2 = a1 + (xbi - xai - 3) * s;
                        a[lineStart + xbi - 1] += d * (1 - a2 - am);
                    }
                    a[lineStart + xbi] += d * am;
                }
            }

            x = xNext;
        }
    }

    quad(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number): void {
        const devx = x0 - 2 * x1 + x2;
        const devy = y0 - 2 * y1 + y2;
        const devsq = devx * devx + devy * devy;

        if (devsq < 0.333) return this.line(x0, y0, x2, y2);

        const n = 1 + Math.floor(Math.sqrt(Math.sqrt(3 * devsq)));
        let px = x0, py = y0;
        for (let i = 1; i <= n; i++) {
            const t = i / n, mt = 1 - t;
            const x = mt * mt * x0 + 2 * mt * t * x1 + t * t * x2;
            const y = mt * mt * y0 + 2 * mt * t * y1 + t * t * y2;
            this.line(px, py, x, y);
            px = x;
            py = y;
        }
    }

    cubic(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
        const dx = Math.max(Math.abs(x0 - 2 * x1 + x2), Math.abs(x1 - 2 * x2 + x3));
        const dy = Math.max(Math.abs(y0 - 2 * y1 + y2), Math.abs(y1 - 2 * y2 + y3));
        const devsq = dx * dx + dy * dy;

        if (devsq < 0.333) return this.line(x0, y0, x3, y3);

        const n = 1 + Math.floor(Math.sqrt(Math.sqrt(6 * devsq)));
        let px = x0, py = y0;
        for (let i = 1; i <= n; i++) {
            const t = i / n, mt = 1 - t;
            const x = mt * mt * mt * x0 + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3;
            const y = mt * mt * mt * y0 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3;
            this.line(px, py, x, y);
            px = x;
            py = y;
        }
    }

    coverage(): Uint8Array {
        const length = this.width * this.height;
        const out = new Uint8Array(length);
        let acc = 0;

        for (let i = 0; i < length; i++) {
            acc += this.accumulation[i];
            const v = acc < 0 ? -acc : acc;
            out[i] = v >= 1 ? 255 : v * 255 + 0.5 | 0;
        }

        return out;
    }
}

