/*!
 * SVG renderer supporting a static subset of SVG 1.1/2:
 * shapes, paths, transforms, nested svg/use/symbol, presentation attributes, inline styles and
 * <style> sheets (type, class, id and attribute selectors, structural pseudo-classes, :is(), :where() and :not(),
 * combinators, custom properties with var(), @media for the document's size, the type and light colors), solid colors,
 * linear and radial gradients, patterns, strokes (joins, caps, dashes, pathLength), markers, opacity, clip paths,
 * luminance and alpha masks, images in data URIs (rasters decoded by the caller, SVGs and SVGZs) and filters (all
 * primitives, see filter.ts). Other at-rules (@import, @supports, @layer, ...) and nested rules are skipped.
 * Text is supported with supplied or embedded fonts. Not supported: animation, scripting, foreignObject or automatic
 * loading of external files and URLs; images can be embedded as data URIs or supplied by the caller.
 * How patterns are rendered (a tile in device resolution, its filtering) and their reference cycles broken, and how
 * images are fitted and sampled follows resvg/usvg, the markers (their placement and orientation,
 * crates/usvg/src/parser/marker.rs) are ported from usvg (https://github.com/linebender/resvg; Copyright 2017 the
 * Resvg Authors, MIT License, see THIRD_PARTY_NOTICES.md)
 */

import { decode as decodeUTF8, encode as encodeUTF8 } from '../util/utf8.ts';
import { Font, PathCommand } from './font.ts';
import { base64 } from '../util/bytes.ts';
import { gunzip } from '../codecs/zlib.ts';
import { applyFilter, FilterBudget, Filter, Primitive, Kind, Input, Transfer, ColorMatrix, Pixmap, Light } from './filter.ts';
import { Matrix, multiply, invert } from '../util/matrix.ts';
import { BLEND_MODES, blendPixel } from './blend.ts';
import { FontFace, FontStyle, fontFace, givenFontFace, damaged, layOutText, parseFontFamilies, parseVariationSettings, pathLength, placeOutline, colorTablesOf, TextInput, ChunkInput, SpanInput, TextOutput, SpanOutput, Baseline } from './svg-text.ts';
import { rasterizeGlyph } from './text.ts';
import { PaintGlyphs, renderPaintGlyph } from './colr.ts';
import { newFontWork, useFontWork, chargeFont } from './work.ts';
import { decodeSync as decodePNG } from '../codecs/png.ts';
import { bitmapPixels, LAYER_WORK, MAX_BITMAP_GLYPH_PIXELS } from './color.ts';
import { MAX_PIXELS, LimitError } from '../util/limits.ts';

const UNSUPPORTED = new Set(['filter', 'pattern', 'marker', 'foreignObject', 'script', 'style', 'title', 'desc', 'metadata',
    'defs', 'clipPath', 'mask', 'linearGradient', 'radialGradient', 'stop', 'symbol', 'font', 'font-face', 'animate', 'animateTransform', 'animateMotion', 'set']);

const INHERITED = new Set(['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin',
    'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset', 'color', 'visibility', 'clip-rule', 'font-size', 'marker-start', 'marker-mid',
    'marker-end', 'image-rendering', 'color-interpolation-filters', 'paint-order', 'shape-rendering',
    'font-family', 'font-weight', 'font-style', 'font-stretch', 'font-variant', 'text-anchor', 'letter-spacing', 'word-spacing', 'dominant-baseline',
    'writing-mode', 'kerning', 'font-kerning', 'text-rendering', 'font-variation-settings', 'font-optical-sizing']);

// properties that aren't presentation attributes
const CSS_ONLY = new Set(['font-kerning', 'mix-blend-mode', 'isolation', 'background-color']);

// the elements of SVG 1.1 and 2 (a tref only shows the text of these)
const SVG_ELEMENTS = new Set(['a', 'altGlyph', 'altGlyphDef', 'altGlyphItem', 'animate', 'animateColor', 'animateMotion', 'animateTransform', 'circle',
    'clipPath', 'color-profile', 'cursor', 'defs', 'desc', 'ellipse', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite', 'feConvolveMatrix',
    'feDiffuseLighting', 'feDisplacementMap', 'feDistantLight', 'feDropShadow', 'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur',
    'feImage', 'feMerge', 'feMergeNode', 'feMorphology', 'feOffset', 'fePointLight', 'feSpecularLighting', 'feSpotLight', 'feTile', 'feTurbulence',
    'filter', 'font', 'font-face', 'foreignObject', 'g', 'glyph', 'glyphRef', 'hkern', 'image', 'line', 'linearGradient', 'marker', 'mask', 'metadata',
    'missing-glyph', 'mpath', 'path', 'pattern', 'polygon', 'polyline', 'radialGradient', 'rect', 'script', 'set', 'stop', 'style', 'svg', 'switch',
    'symbol', 'text', 'textPath', 'title', 'tref', 'tspan', 'use', 'view', 'vkern']);

// elements that are only rendered where they are referenced
const NOT_RENDERED = new Set(['defs', 'symbol', 'clipPath', 'mask', 'marker', 'pattern', 'linearGradient', 'radialGradient', 'filter', 'style', 'title', 'desc', 'metadata']);
// elements a switch may choose from (not a foreignObject: its content isn't drawn, what's there for viewers without it is)
const SWITCHABLE = new Set(['svg', 'g', 'a', 'switch', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'image']);
// the ones with a path, whose length pathLength can give
const GEOMETRY = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);

const PROPERTIES = new Set([...INHERITED, 'opacity', 'display', 'clip-path', 'mask', 'stop-color', 'stop-opacity', 'transform', 'transform-origin', 'filter', 'flood-color',
    'flood-opacity', 'lighting-color', 'text-decoration', 'baseline-shift', 'alignment-baseline', 'mask-type', 'mix-blend-mode', 'isolation', 'background-color']);
// the keywords every property takes
const CSS_WIDE = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);
// properties with names, strings or functions whose case matters
const CASE_SENSITIVE = new Set(['font', 'font-family', 'font-variation-settings', 'transform']);

interface XNode {
    name: string;
    attrs: Record<string, string>;
    children: XNode[];
    text: string;
    /** whether the element is in the SVG namespace */
    svg: boolean;
    parent?: XNode;
    computed?: Style | null;
    computedParent?: Style | null;
    /** within <text> elements: the text and child elements in document order */
    content?: Array<string | XNode>;
    /** its place among its parent's children, in the document (in document order, with its last descendant's), and its depth */
    index: number;
    order: number;
    last: number;
    depth: number;
    /** whether it's within a clipPath */
    clipped: boolean;
    /** the names in its class attribute, and the style rules that match it (with the steps applying them takes), once they were needed */
    classes?: string[];
    matched?: { rules: Rule[], cost: number };
    /** its style inheriting along its ancestors in the document */
    documentStyle?: Style;
}

// (custom properties are kept beside the others: most elements share their parent's)
const VARIABLES = Symbol('variables');
type Style = Record<string, string | undefined> & { [VARIABLES]?: Variables };
type Color = number[];

interface Viewport {
    width: number;
    height: number;
}

interface Context {
    matrix: Matrix;
    style: Style | null;
    viewport: Viewport;
    layer: Layer;
    depth: number;
    /** set within the elements a <use> references */
    instanced?: boolean;
    /** what context-fill and context-stroke refer to: the shape a marker is on, or the nearest <use> */
    contextElement?: ContextElement;
}

interface ContextElement {
    style: Style;
    matrix: Matrix;
    viewport: Viewport;
    bbox: () => BBox | null;
    /** the context element's own context element */
    outer?: ContextElement;
}

interface Paint {
    (x: number, y: number): Color;
    solid?: Color;
}

/** a rectangle of whole device pixels */
interface Area {
    x0: number;
    y0: number;
    w: number;
    h: number;
}

interface Coverage extends Area {
    data: Float32Array;
}

interface Subpath {
    points: number[];
    closed: boolean;
    /** the direction of a zero length dash, for its square caps */
    direction?: number[];
}

interface BBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

interface Declarations {
    normal: Record<string, string>;
    important: Record<string, string>;
    /** the custom properties (--name) */
    custom?: { normal: Record<string, string>, important: Record<string, string> };
}

/** the custom properties declared on an element (null: without a value), and the ones it inherits */
interface Variables {
    own: Map<string, string | null | Variable>;
    parent: Variables | null;
}

/** a custom property with var() in its value, which is replaced once it's needed */
interface Variable {
    text: string;
    value: string | null | undefined;
    /** whether its value leads back to itself, so it has none */
    cyclic: boolean;
}

interface Rule {
    specificity: number;
    order: number;
    match: (node: XNode) => boolean;
    /** what an element needs to match: an id, a class or a name, of the selector's last part */
    key: RuleKey;
    declarations: Declarations;
    /** the steps applying its declarations takes, and whether they have a display */
    cost: number;
    displays: boolean;
}

interface RuleKey {
    type: 'id' | 'class' | 'name' | 'any';
    value: string;
}

interface Stop {
    offset: number;
    color: Color;
}

const DEFAULTS: Record<string, string> = {
    'fill': 'black', 'fill-opacity': '1', 'fill-rule': 'nonzero', 'stroke': 'none', 'stroke-width': '1', 'stroke-opacity': '1',
    'stroke-linecap': 'butt', 'stroke-linejoin': 'miter', 'stroke-miterlimit': '4', 'stroke-dasharray': 'none', 'stroke-dashoffset': '0',
    'color': 'black', 'visibility': 'visible', 'clip-rule': 'nonzero', 'font-size': '16', 'opacity': '1', 'display': 'inline',
    'stop-color': 'black', 'stop-opacity': '1', 'marker-start': 'none', 'marker-mid': 'none', 'marker-end': 'none',
    'image-rendering': 'auto', 'filter': 'none', 'flood-color': 'black', 'flood-opacity': '1', 'color-interpolation-filters': 'linearrgb',
    'lighting-color': 'white', 'shape-rendering': 'auto', 'font-weight': '400', 'font-style': 'normal', 'font-stretch': 'normal',
    'font-variation-settings': 'normal', 'font-optical-sizing': 'auto',
    'font-variant': 'normal', 'text-anchor': 'start', 'letter-spacing': 'normal', 'word-spacing': 'normal', 'dominant-baseline': 'auto',
    'writing-mode': 'lr-tb', 'text-rendering': 'auto', 'font-family': '', 'font-kerning': 'auto', 'kerning': 'auto', 'paint-order': 'normal'
};

const SAMPLES = 16; // sub-scanlines per pixel
// (the sub-scanlines' offsets in a pixel row)
const OFFSETS = Float64Array.from({ length: SAMPLES }, (_, s) => (s + 0.5) / SAMPLES);

// what one render may still take, besides pixels and points: `steps` of work on the document (a selector's part tested on
// an element, an element measured for a bounding box, a stretch of an attribute read again, ... some 20 to 50 ns each),
// the `units` of memory (some 100 bytes each) its elements, attributes and selectors take, those of the SVGs embedded in it,
// and the bytes the compressed ones expand to
interface Work {
    steps: number;
    units: number;
    embedded: number;
    expanded: number;
    /** the computed styles elements may still keep */
    styles: number;
    /** the last bounding box measured of an element and its descendants, with where it was measured */
    boxes: Map<XNode, { matrix: Matrix, width: number, height: number, uses: number, box: BBox | null }>;
}

// the steps: 2^27 (some 5 s), and as many as reading the document once takes, so large documents have room for work that
// grows with their size and only what multiplies (rules by elements, copies by attributes) reaches the limit
const MAX_STEPS = 2 ** 27, STEPS_PER_ELEMENT = 256;
// an element takes some 400 bytes, an attribute 40 to 200: 2^23 units (some 800 MB) are 2 million elements, or 700,000
// with 8 attributes each. Maps and illustrations reach several hundred thousand
const MAX_UNITS = 2 ** 23, ELEMENT_UNITS = 4, SELECTOR_UNITS = 8;
// all SVGs embedded in one (at any depth) together: 2^21 units are 170,000 elements with 8 attributes each, more than the
// MAX_INSTANCES elements of them that are drawn at most
const MAX_EMBEDDED_UNITS = 2 ** 21;
// the bytes of all compressed SVGs (embedded ones, and glyphs of fonts) decompressed: 27 KB made 20 MB of XML, and that
// 2.5 GB of elements. 16 MB are 160 bytes for each element that is drawn at most
const MAX_EXPANDED = 2 ** 24;
// the computed styles of elements kept for the next time they are drawn (some 3 KB each, so 400 MB: a million elements
// took 3.5 GB). The ones after them are computed each time
const MAX_KEPT_STYLES = 2 ** 17;
// how deep selectors can be nested in each other (:not(:is(...))), and conditions of @media
const MAX_NESTED_CSS = 16;
// how deep var() can lead to others (in values and fallbacks), and the most characters a value has with them replaced:
// custom properties that repeat each other grow exponentially. What's replaced takes steps, and long values count
// against MAX_EXPANDED together
const MAX_VARIABLE_DEPTH = 100, MAX_SUBSTITUTED = 2 ** 20, LONG_VALUE = 1024;
const newWork = (): Work => ({ steps: MAX_STEPS, units: MAX_UNITS, embedded: MAX_EMBEDDED_UNITS, expanded: MAX_EXPANDED, styles: MAX_KEPT_STYLES, boxes: new Map() });
// (rendering is synchronous: the work left of the render that runs, unlimited outside of one)
let work: Work = { steps: Infinity, units: Infinity, embedded: Infinity, expanded: Infinity, styles: Infinity, boxes: new Map() };

function withWork<T>(run: () => T): T {
    const previous = work;
    work = newWork();
    try {
        return run();
    } finally {
        work = previous;
    }
}

function spend(steps: number): void {
    if ((work.steps -= steps) < 0)
        throw new LimitError(`SVG too complex: matching its styles, measuring its elements and reading their attributes takes more steps than a document of its size may (${MAX_STEPS} and ${STEPS_PER_ELEMENT} per element)`);
}

// a value that is read each time it's used: long ones take steps (short ones are part of what uses them)
function spendLong(value: string | undefined, perCharacter = 1): void {
    if (value !== undefined && value.length > 64) spend(value.length * perCharacter);
}

function takeUnits(units: number, embedded: boolean): void {
    if ((work.units -= units) < 0 || (embedded && (work.embedded -= units) < 0))
        throw new LimitError(`SVG too complex: ${embedded ? 'the SVGs embedded in it have' : 'it has'} too many elements, attributes and style rules (${embedded ? MAX_EMBEDDED_UNITS : MAX_UNITS} at most, an element counting ${ELEMENT_UNITS} and a selector ${SELECTOR_UNITS})`);
}

/** renders an SVG, see {@link renderDocument} */
export function render(...args: Parameters<typeof renderDocument>): ReturnType<typeof renderDocument> {
    return withWork(() => renderDocument(...args));
}

/**
 * @param {string|Uint8Array} source
 * @param {number} mode 1 = scale by size, 2 = fit width to size, 3 = fit height to size
 * @param {number} size
 * @return {{width: number, height: number, pixels: Uint8Array}}
 */
function renderDocument(source: string | Uint8Array, mode: 'scale' | 'width' | 'height', size: number, images: Map<string, RasterImage | ImageError> = new Map(), fonts: Uint8Array[] = [], maxPixels = MAX_PIXELS, maxLayerPixels = 4 * maxPixels): { width: number, height: number, pixels: Uint8Array } {
    if (typeof source !== 'string') source = decodeUTF8(source);

    const root = parseXML(source).children.find(node => node.name === 'svg' && node.svg);
    if (!root) throw new Error('SVG: no <svg> element');

    const doc = new Document(root);
    doc.images = images;
    doc.given = fonts.map(givenFontFace);
    const { width, height } = documentSize(root);
    if (!(width > 0) || !(height > 0)) throw new Error('SVG: invalid dimensions');

    let outWidth, outHeight;
    if (mode === 'width') {
        outWidth = Math.round(size);
        outHeight = Math.round(height * size / width);
    } else if (mode === 'height') {
        outHeight = Math.round(size);
        outWidth = Math.round(width * size / height);
    } else {
        outWidth = Math.round(width * size);
        outHeight = Math.round(height * size);
    }

    outWidth = Math.max(1, outWidth);
    outHeight = Math.max(1, outHeight);

    if (!Number.isSafeInteger(outWidth) || !Number.isSafeInteger(outHeight))
        throw new LimitError(`SVG too large to render: ${outWidth}x${outHeight} pixels`);
    if (!(outWidth * outHeight <= maxPixels))
        throw new LimitError(`SVG too large to render: ${outWidth}x${outHeight} pixels exceed the limit of ${maxPixels} (the render options' maxPixels)`);

    // (rendering is synchronous: the layers allocated until it returns are this render's)
    const previous = layerBudget, previousCrossings = crossingsLeft, previousFilterWork = filterWorkLeft, previousPaint = paintLeft, previousPoints = pointsLeft;
    layerBudget = { left: maxLayerPixels, limit: maxLayerPixels };
    crossingsLeft = MAX_CROSSINGS;
    // (the work scales with the output: a filter on every pixel of it takes a primitive's worth of work per pixel)
    filterWorkLeft = MAX_FILTER_WORK + FILTER_WORK_PER_PIXEL * outWidth * outHeight;
    paintLeft = MAX_PAINT + PAINT_PER_PIXEL * outWidth * outHeight;
    const previousPaths = parsedPaths, previousPolygons = parsedPolygons, previousCached = cachedCommands;
    // (a nested render, of an SVG embedded as an image, takes its points from the render it is in)
    if (!previousPaths) pointsLeft = MAX_POINTS + POINTS_PER_PIXEL * outWidth * outHeight;
    parsedPaths = new Map();
    parsedPolygons = new Map();
    const previousBitmaps = decodedBitmaps, previousBitmapPixels = decodedBitmapPixels;
    if (!decodedBitmaps) {
        decodedBitmaps = new WeakMap();
        decodedBitmapPixels = 0;
    }
    // (a nested render, of an SVG embedded as an image, shares the allowance: the outer paths stay kept meanwhile)
    if (!previousPaths) cachedCommands = 0;
    const previousFontWork = previousPaths ? null : useFontWork(newFontWork(outWidth * outHeight)), previousPaints = paintGlyphs;
    paintGlyphs ??= { rasters: new WeakMap(), pixels: 0 };
    try {
        const canvas = Layer.whole(outWidth, outHeight);
        // (a transform on the root element (SVG 2) applies before the viewBox mapping)
        doc.renderRoot([outWidth / width, 0, 0, outHeight / height, 0, 0], canvas, 0);
        return { width: outWidth, height: outHeight, pixels: canvas.toRGBA() };
    } finally {
        layerBudget = previous;
        sparePixels = null;
        crossingsLeft = previousCrossings;
        filterWorkLeft = previousFilterWork;
        paintLeft = previousPaint;
        if (!previousPaths) pointsLeft = previousPoints;
        parsedPaths = previousPaths;
        parsedPolygons = previousPolygons;
        decodedBitmaps = previousBitmaps;
        if (!previousBitmaps) decodedBitmapPixels = previousBitmapPixels;
        cachedCommands = previousCached;
        if (!previousPaths) useFontWork(previousFontWork);
        paintGlyphs = previousPaints;
    }
}

/** an image the SVG references that can't be drawn: the error rendering it throws */
export interface ImageError {
    error: Error;
}

// the pixels the layers of the render running now may still allocate (the canvas included), see maxLayerPixels
let layerBudget: { left: number, limit: number } | null = null;
// the pixels of the layer released last in it, and the part of them that's painted
let sparePixels: (Coverage & { stride: number }) | null = null;

/** a decoded image, RGBA */
export interface RasterImage {
    width: number;
    height: number;
    pixels: Uint8Array | Uint8ClampedArray;
    /** its pixels premultiplied, as floats (made when it's first drawn) */
    premultiplied?: Float32Array;
}

interface NestedSvg {
    width: number;
    height: number;
    document: Document;
}

// an SVG's size: its width and height, else its viewBox's, else 100 x 100
function documentSize(root: XNode): { width: number, height: number } {
    const viewBox = parseViewBox(root.attrs.viewBox);
    const lengthOf = (value: string | undefined, fallback: number): number => {
        if (value === undefined || value === 'auto') return fallback;
        if (/%\s*$/.test(value)) return fallback * parseFloat(value) / 100;
        return parseLength(value, null, 16);
    };
    const width = lengthOf(root.attrs.width, viewBox ? viewBox[2] : 100), height = lengthOf(root.attrs.height, viewBox ? viewBox[3] : 100);
    // (one side given with a viewBox: the other follows its aspect ratio, like browsers size an <svg> image)
    const given = (value: string | undefined): boolean => value !== undefined && value !== 'auto';
    if (viewBox && viewBox[2] > 0 && viewBox[3] > 0 && given(root.attrs.width) !== given(root.attrs.height))
        return given(root.attrs.width) ? { width, height: width * viewBox[3] / viewBox[2] } : { width: height * viewBox[2] / viewBox[3], height };
    return { width, height };
}

// SVG fonts' glyph documents by their offset in the font
const glyphDocuments = new WeakMap<Font, Map<number, Document | null>>();

// draws an image with a matrix from its pixels to the layer's, sampled with a filter (0 nearest, 1 bilinear, 2
// bicubic; like tiny-skia, the nearest pixel where the image is only translated)
function drawRaster(layer: Layer, image: RasterImage, matrix: Matrix, filter: number): void {
    const inverse = invert(matrix);
    const coverage = inverse && rasterize([transformPoints([0, 0, image.width, 0, image.width, image.height, 0, image.height], matrix)], false, layer.width, layer.height, layer.window);
    if (!coverage) return;
    const translated = Math.abs(matrix[0] - 1) < 1e-6 && Math.abs(matrix[3] - 1) < 1e-6 && matrix[1] === 0 && matrix[2] === 0;
    layer.fill(coverage, sampler(premultiplied(image), image.width, image.height, inverse, false, translated ? 0 : filter, 1));
}

function premultiplied(image: RasterImage): Float32Array {
    if (image.premultiplied) return image.premultiplied;
    const { pixels } = image, d = new Float32Array(pixels.length);
    for (let i = 0; i < pixels.length; i += 4) {
        const a = pixels[i + 3] / 255;
        d[i] = pixels[i] / 255 * a;
        d[i + 1] = pixels[i + 1] / 255 * a;
        d[i + 2] = pixels[i + 2] / 255 * a;
        d[i + 3] = a;
    }
    return image.premultiplied = d;
}

const RASTER_TYPES = /^image\/(png|jpe?g|gif|webp)$/;

// a data URI's media type and bytes (like the data: URL standard: text/plain if there's none)
function dataURI(href: string): { type: string, data: Uint8Array } | null {
    const m = /^\s*data:([^,]*),([\s\S]*)$/i.exec(href);
    if (!m) return null;
    const meta = m[1].split(';').map(part => part.trim());
    const type = (meta[0] || 'text/plain').toLowerCase();
    try {
        if (meta.slice(1).some(part => part.toLowerCase() === 'base64')) return { type, data: base64(m[2].replace(/\s+/g, '').replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))) };
        return { type, data: encodeUTF8(decodeURIComponent(m[2])) };
    } catch {
        return null;
    }
}

// an embedded SVG's text, decompressed if it's gzipped (svgz)
function svgText(data: Uint8Array): string {
    if (data[0] !== 0x1f || data[1] !== 0x8b) return decodeUTF8(data);
    // (its last 4 bytes are its size decompressed; Deflate makes at most 1032 bytes of one: more is damage)
    const end = data.length, size = (data[end - 4] | data[end - 3] << 8 | data[end - 2] << 16 | data[end - 1] << 24) >>> 0;
    if (size > 1032 * end) throw new Error('gzip: invalid size');
    if ((work.expanded -= size) < 0) throw new LimitError(`SVG too complex: the compressed SVGs embedded in it expand to more than ${MAX_EXPANDED} bytes`);
    return decodeUTF8(gunzip(data, size));
}

// whether bytes start like a PNG, JPEG, GIF or WebP (resvg sniffs text/plain data)
function isRaster(data: Uint8Array): boolean {
    return (data[0] === 0x89 && data[1] === 0x50) || (data[0] === 0xff && data[1] === 0xd8) || (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46)
        || (data[0] === 0x52 && data[1] === 0x49 && data[8] === 0x57 && data[9] === 0x45);
}

// the SVG of a data URI, parsed (null if it has no size, so there's nothing to draw); an href that isn't an embedded
// SVG or a decoded raster image (render()'s images) can't be drawn: the error drawing it throws
function nestedSvg(href: string): NestedSvg | ImageError | null {
    const uri = dataURI(href);
    const shown = href.length > 100 ? `${href.slice(0, 100)}...` : href;
    if (!uri) return { error: new Error(/^\s*data:/i.test(href) ? 'SVG: an image\'s data URI is invalid' : `SVG: the image ${JSON.stringify(shown)} isn't a data URI or one of the images given to render it`) };
    if (uri.type !== 'image/svg+xml' && (uri.type !== 'text/plain' || isRaster(uri.data))) return { error: new Error(`SVG: images of type ${uri.type} aren't supported`) };
    try {
        const root = parseXML(svgText(uri.data), true).children.find(node => node.name === 'svg' && node.svg);
        if (!root) return { error: new Error('SVG: an embedded SVG image has no <svg> element') };
        const { width, height } = documentSize(root);
        return width > 0 && height > 0 ? { width, height, document: new Document(root, true) } : null;
    } catch (cause) {
        // (the limits are the whole render's: exceeding one ends it)
        if (cause instanceof LimitError) throw cause;
        return { error: new Error('SVG: an embedded SVG image can\'t be read', { cause }) };
    }
}

/**
 * The hrefs of the images an SVG references (also in the SVGs it embeds as data URIs), once each, for render()'s
 * caller to decode: the bytes are given for the raster images in data URIs, the others must come from the caller
 */
export function imageReferences(source: string | Uint8Array): Array<{ href: string, data?: Uint8Array }> {
    return withWork(() => findImages(source));
}

function findImages(source: string | Uint8Array): Array<{ href: string, data?: Uint8Array }> {
    const found: Array<{ href: string, data?: Uint8Array }> = [], seen = new Set<string>();
    const visit = (text: () => string, depth: number): void => {
        let root: XNode;
        try {
            root = parseXML(text(), depth > 0);
        } catch (err) {
            // (one that's damaged throws once it's drawn, a limit is the whole document's)
            if (err instanceof LimitError) throw err;
            return;
        }
        const stack = [root];
        while (stack.length) {
            const node = stack.pop() as XNode;
            // (a loop, not a spread: an element with 100,000 children would overflow the call stack)
            for (const child of node.children) stack.push(child);
            if ((node.name !== 'image' && node.name !== 'feImage') || !node.svg) continue;
            const href = (node.attrs.href || node.attrs['xlink:href'] || '').trim();
            if (seen.has(href)) continue;
            seen.add(href);
            const uri = dataURI(href);
            if (!uri) {
                found.push({ href });
                continue;
            }
            if (RASTER_TYPES.test(uri.type) || (uri.type === 'text/plain' && isRaster(uri.data))) found.push({ href, data: uri.data });
            else {
                found.push({ href });
                if ((uri.type === 'image/svg+xml' || uri.type === 'text/plain') && depth < 8) visit(() => svgText(uri.data), depth + 1);
            }
        }
    };
    visit(() => typeof source === 'string' ? source : decodeUTF8(source), 0);
    return found;
}

// ---------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg';

function newNode(name: string, attrs: Record<string, string> = {}, svg = false): XNode {
    return { name, attrs, children: [], text: '', svg, parent: undefined, computed: undefined, computedParent: undefined, content: undefined,
        index: 0, order: 0, last: 0, depth: 0, clipped: false, classes: undefined, matched: undefined, documentStyle: undefined };
}

// a DOCTYPE with an internal subset (<!DOCTYPE ... [ ... ]>): where it starts and ends, and the subset. Scanned once
// (a regular expression ran to the end from each of many unclosed ones)
function internalSubset(text: string): { index: number, end: number, subset: string } | null {
    const start = /<!DOCTYPE/gi, bracket = /[[>]/g;
    for (let match = start.exec(text); match; match = start.exec(text)) {
        bracket.lastIndex = start.lastIndex;
        const opening = bracket.exec(text);
        if (!opening) return null;
        if (opening[0] === '[') {
            const close = /\]\s*>/g;
            close.lastIndex = bracket.lastIndex;
            const closing = close.exec(text);
            // (one that starts later isn't closed either)
            return closing && { index: match.index, end: close.lastIndex, subset: text.slice(bracket.lastIndex, closing.index) };
        }
        start.lastIndex = bracket.lastIndex;
    }
    return null;
}

function parseXML(text: string, embedded = false): XNode {
    // (line ends are normalized to line feeds, like XML parsers do: files checked out with CR LF read the same)
    text = text.replace(/\r\n?/g, '\n');
    const root = newNode('#root');
    const stack: XNode[] = [root];
    // the namespaces in scope: for each prefix the ones declared, the innermost last, and for each open element the
    // prefixes it declares (null if it doesn't; a copy of all of them for each element took gigabytes)
    const namespaces = new Map<string, string[]>([['', [SVG_NS]]]);
    const declared: Array<string[] | null> = [null];
    const undeclare = (prefixes: string[] | null | undefined): void => {
        if (prefixes) for (const prefix of prefixes) namespaces.get(prefix)?.pop();
    };
    const entities = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', '\'']]);

    // entities declared in the DOCTYPE may contain markup, expand them before parsing
    const doctype = internalSubset(text);
    if (doctype) {
        const custom = new Map<string, string>();
        for (const [, name, a, b] of doctype.subset.matchAll(/<!ENTITY\s+([\w.-]+)\s+(?:"([^"]*)"|'([^']*)')\s*>/g))
            custom.set(name, a !== undefined ? a : b);

        // nested entities can grow exponentially ("billion laughs"), so the expansion is capped
        const limit = Math.max(1 << 20, text.length * 16);
        let rest = text.slice(doctype.end);
        for (let pass = 0; pass < 4; pass++) {
            let size = rest.length;
            rest = rest.replace(/&([\w.-]+);/g, (match: string, name: string): string => {
                const value = custom.get(name);
                if (value === undefined) return match;
                size += value.length - match.length;
                if (size > limit) throw new LimitError('SVG too complex: entity expansion exceeds the size limit');
                return value;
            });
        }
        text = text.slice(0, doctype.index) + rest;
    }

    const decode = (s: string): string => s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z_][\w.-]*);/gi, (match: string, name: string): string => {
        if (name[0] === '#') return String.fromCodePoint(name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
        return entities.get(name) ?? match;
    });

    const addText = (value: string): void => {
        const node = stack[stack.length - 1];
        node.text += value;
        if (node.content) node.content.push(value);
    };

    work.steps += text.length;
    let i = 0;
    while (i < text.length) {
        if (text[i] !== '<') {
            const end = text.indexOf('<', i);
            addText(decode(text.slice(i, end === -1 ? text.length : end)));
            i = end === -1 ? text.length : end;
            continue;
        }

        if (text.startsWith('<!--', i)) {
            const end = text.indexOf('-->', i + 4);
            i = end === -1 ? text.length : end + 3;
        } else if (text.startsWith('<![CDATA[', i)) {
            const end = text.indexOf(']]>', i);
            addText(text.slice(i + 9, end === -1 ? text.length : end));
            i = end === -1 ? text.length : end + 3;
        } else if (text.startsWith('<!', i)) {
            let depth = 0, j = i + 2;
            for (; j < text.length; j++) {
                if (text[j] === '[') depth++;
                else if (text[j] === ']') depth--;
                else if (text[j] === '>' && depth <= 0) break;
            }
            i = j + 1;
        } else if (text.startsWith('<?', i)) {
            const end = text.indexOf('?>', i);
            i = end === -1 ? text.length : end + 2;
        } else if (text.startsWith('</', i)) {
            const end = text.indexOf('>', i);
            if (stack.length > 1) {
                stack.pop();
                undeclare(declared.pop());
            }
            i = end === -1 ? text.length : end + 1;
        } else {
            const match = /^<([^\s/>]+)/.exec(text.slice(i, i + 256));
            if (!match) {
                i++;
                continue;
            }

            const qualified = match[1];
            takeUnits(ELEMENT_UNITS, embedded);
            work.steps += STEPS_PER_ELEMENT;
            const node = newNode('');
            let prefixes: string[] | null = null;
            i += match[0].length;

            const attribute = /\s*([^\s=/>]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;
            for (; ;) {
                if (/^\s*\/?>/.test(text.slice(i, i + 64))) break;
                attribute.lastIndex = i;
                const a = attribute.exec(text);
                if (!a) break;
                takeUnits(1, embedded);
                node.attrs[a[1]] = decode(a[2] !== undefined ? a[2] : a[3] !== undefined ? a[3] : a[4] !== undefined ? a[4] : '');
                i = attribute.lastIndex;
            }

            // resolve the element's namespace
            for (const name in node.attrs) {
                if (name !== 'xmlns' && !name.startsWith('xmlns:')) continue;
                const prefix = name.slice(6), values = namespaces.get(prefix);
                if (values) values.push(node.attrs[name]);
                else namespaces.set(prefix, [node.attrs[name]]);
                (prefixes ??= []).push(prefix);
            }

            const colon = qualified.indexOf(':');
            const prefix = colon === -1 ? '' : qualified.slice(0, colon);
            node.name = colon === -1 ? qualified : qualified.slice(colon + 1);
            node.svg = namespaces.get(prefix)?.at(-1) === SVG_NS;

            const close = /\s*(\/?)>/y;
            close.lastIndex = i;
            const end = close.exec(text);
            i = end ? close.lastIndex : text.length;

            const parent = stack[stack.length - 1];
            parent.children.push(node);
            // (text elements keep their text and elements in order)
            if (parent.content) parent.content.push(node);
            if (parent.content || (node.name === 'text' && node.svg)) node.content = [];
            if (!end || !end[1]) {
                stack.push(node);
                declared.push(prefixes);
            } else undeclare(prefixes);
        }
    }

    return root;
}

// ---------------------------------------------------------------------------
// CSS
// ---------------------------------------------------------------------------

// the id of the first url(#id) reference in a value (quoted or not, ids without whitespace or quotes), scanned
// linearly (a regular expression backtracked quadratically on runs of spaces)
function urlReference(value: string): string | null {
    const space = (i: number): boolean => /\s/.test(value[i]), quote = (i: number): boolean => value[i] === '"' || value[i] === "'";
    // the next closing parenthesis, the end of what's before it (without spaces and a quote), and the next character that
    // can't be in an id: kept for the references that start before them, many unclosed ones share them
    let close = -1, end = -1, stop = -1;
    for (let open = value.indexOf('url('); open >= 0; open = value.indexOf('url(', open + 4)) {
        if (close < open) {
            if ((close = value.indexOf(')', open)) < 0) return null;
            end = close;
            while (end > open + 4 && space(end - 1)) end--;
            if (end > open + 4 && quote(end - 1)) end--;
            while (end > open + 4 && space(end - 1)) end--;
        }
        let start = open + 4;
        while (start < end && space(start)) start++;
        if (start < end && quote(start)) start++;
        while (start < end && space(start)) start++;
        if (start + 1 >= end || value[start] !== '#') continue;
        if (stop <= start) for (stop = start + 1; stop < end && !space(stop) && !quote(stop);) stop++;
        if (stop >= end) return value.slice(start + 1, end);
    }
    return null;
}

// CSS without its comments (an unterminated one runs to the end)
function stripComments(text: string): string {
    let out = '';
    for (let i = 0; ;) {
        const start = text.indexOf('/*', i);
        if (start < 0) return out + text.slice(i);
        out += text.slice(i, start);
        const end = text.indexOf('*/', start + 2);
        if (end < 0) return out;
        i = end + 2;
    }
}

// the end of the block opening at text[open] (its closing brace, nested blocks included), the text's length if it
// isn't closed
function blockEnd(text: string, open: number): number {
    let depth = 0;
    for (let i = open; i < text.length; i++) {
        if (text[i] === '{') depth++;
        else if (text[i] === '}' && !--depth) return i;
    }
    return text.length;
}

// the parts of a text between separators that aren't in parentheses or strings
function splitTop(text: string, separator: string): string[] {
    const parts: string[] = [];
    let depth = 0, quote = '', start = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quote) {
            if (c === quote) quote = '';
        } else if (c === '"' || c === '\'') quote = c;
        else if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        else if (c === separator && !depth) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}

// the parenthesis closing the one at text[open] (strings and nested ones left out), -1 if it isn't closed
function closing(text: string, open: number): number {
    let depth = 0, quote = '';
    for (let i = open; i < text.length; i++) {
        const c = text[i];
        if (quote) {
            if (c === quote) quote = '';
        } else if (c === '"' || c === '\'') quote = c;
        else if (c === '(') depth++;
        else if (c === ')' && !--depth) return i;
    }
    return -1;
}

// whether a list of media queries matches an image of the given size, like in a browser: on a screen, in light colors
function matchesMedia(list: string, size: Viewport): boolean {
    const text = list.trim().toLowerCase();
    return !text || splitTop(text, ',').some(query => matchesQuery(query.trim(), size) === true);
}

// one media query (null: can't be told, or it's invalid; the opposite of that can't be told either)
function matchesQuery(query: string, size: Viewport): boolean | null {
    const match = /^(?:(not|only)\s+)?([a-z-]+)(?![\w(-])(?:\s+and\s+([^]*))?$/.exec(query);
    if (!match) return matchesCondition(query, size, true, 0);
    const [, prefix, type, condition] = match;
    if (/^(not|only|and|or|layer)$/.test(type)) return null;
    const matches = type !== 'all' && type !== 'screen' ? false : condition === undefined ? true : matchesCondition(condition, size, false, 0);
    return prefix === 'not' && matches !== null ? !matches : matches;
}

// conditions in parentheses joined with "and" or "or", or one after "not"
function matchesCondition(text: string, size: Viewport, or: boolean, depth: number): boolean | null {
    if (depth > MAX_NESTED_CSS) return null;
    const name = /[\w-]*/y, join = /\s*(?:(and|or)\s+)?/y;
    const not = /^not\s+/.exec(text);
    let result: boolean | null = null, operator = '';
    for (let i = not ? not[0].length : 0; ;) {
        name.lastIndex = i;
        const isFunction = name.exec(text)?.[0] !== '', open = isFunction ? name.lastIndex : i;
        const end = text[open] === '(' ? closing(text, open) : -1;
        if (end < 0) return null;
        let value: boolean | null = null;
        if (!isFunction) {
            const inner = text.slice(open + 1, end).trim();
            value = /^(\(|not\s|[\w-]+\()/.test(inner) ? matchesCondition(inner, size, true, depth + 1) : matchesFeature(inner, size);
        }
        // (one that can't be told only matters if the others don't decide)
        const deciding = operator === 'or';
        result = !operator ? value : result === deciding || value === deciding ? deciding : result === null || value === null ? null : !deciding;

        join.lastIndex = end + 1;
        const next = join.exec(text)?.[1];
        i = join.lastIndex;
        if (i >= text.length && !next) return not && result !== null ? !result : result;
        if (!next || not || (operator && next !== operator) || (next === 'or' && !or)) return null;
        operator = next;
    }
}

// a media feature: the ones that depend on the size (min-width: 10px, width >= 10px, 1px < width < 9px) and the colors
function matchesFeature(text: string, size: Viewport): boolean | null {
    const length = (value: string): number | null => {
        // (a rem is the initial font size here, like an em; only 0 needs no unit)
        const match = /\s/.test(value) ? null : LENGTH.exec(value.replace(/rem$/, 'em'));
        return match && (match[2] ? match[2] !== '%' : Number(match[1]) === 0) ? parseLength(match[0], null) : null;
    };
    const parts = text.split(/([<>]=?|=)/).map(part => part.trim());
    if (parts.length > 1) {
        const at = parts.findIndex(part => part === 'width' || part === 'height');
        const valid = parts.length === 3 ? at === 0 || at === 2 : parts.length === 5 && at === 2 && parts[1][0] === parts[3][0] && parts[1] !== '=';
        if (!valid) return null;
        const actual = size[parts[at] as 'width' | 'height'];
        let result = true;
        for (let i = 1; i < parts.length; i += 2) {
            const a = i - 1 === at ? actual : length(parts[i - 1]), b = i + 1 === at ? actual : length(parts[i + 1]), operator = parts[i];
            if (a === null || b === null) return null;
            if (!(operator[0] === '<' ? a < b : operator[0] === '>' && a > b) && !(operator.endsWith('=') && a === b)) result = false;
        }
        return result;
    }
    const colon = text.indexOf(':'), name = (colon < 0 ? text : text.slice(0, colon)).trim(), value = colon < 0 ? null : text.slice(colon + 1).trim();
    const orientation = size.height >= size.width ? 'portrait' : 'landscape';
    switch (name) {
        case 'orientation': return value === null || value === orientation ? true : value === 'portrait' || value === 'landscape' ? false : null;
        case 'prefers-color-scheme': return value === null || value === 'light' ? true : value === 'dark' ? false : null;
        case 'width': case 'height': case 'min-width': case 'min-height': case 'max-width': case 'max-height': {
            const actual = size[name.endsWith('width') ? 'width' : 'height'];
            if (value === null) return name.includes('-') ? null : actual !== 0;
            const limit = length(value);
            return limit === null ? null : name.startsWith('min') ? actual >= limit : name.startsWith('max') ? actual <= limit : actual === limit;
        }
        default: return null;
    }
}

// style rules (selectors { declarations }), the ones in @media blocks if those match; other at-rules (@import, ...) and
// malformed rules are skipped. Scanned with indexOf, linear in the length (regular expressions backtracked
// quadratically on text without braces)
function parseStyleSheet(text: string, embedded: boolean, size: Viewport): Rule[] {
    const rules: Rule[] = [];
    text = stripComments(text);

    // the next position of a character from i on (cached: i only grows, so a search only continues the last one)
    const cache: Record<string, number> = {};
    const next = (char: string, i: number): number => {
        const cached = cache[char];
        if (cached === undefined || cached !== -1 && cached < i) cache[char] = text.indexOf(char, i);
        return cache[char];
    };

    let order = 0;
    for (let i = 0; i < text.length;) {
        const start = i, open = next('{', i), close = next('}', i), at = next('@', i);
        if (open < 0) break;
        // a stray closing brace
        if (close >= 0 && close < open) {
            i = close + 1;
            continue;
        }
        // an at-rule: up to its semicolon, or its block
        if (at >= 0 && at < open) {
            const semicolon = next(';', at);
            if (semicolon >= 0 && semicolon < open) i = semicolon + 1;
            // (reading goes on in an @media block that matches: its closing brace is a stray one then)
            else if (/^@media(?![\w-])/i.test(text.slice(at, at + 7)) && !text.slice(start, at).trim() && matchesMedia(text.slice(at + 6, open), size)) i = open + 1;
            else i = blockEnd(text, open) + 1;
            continue;
        }
        const end = blockEnd(text, open);
        const body = text.slice(open + 1, end);
        i = end + 1;
        // (rules with nested blocks are invalid)
        if (body.includes('{')) continue;
        const declarations = parseDeclarations(body);
        const displays = 'display' in declarations.normal || 'display' in declarations.important;
        let cost = 2;
        for (const values of [declarations.normal, declarations.important, declarations.custom?.normal, declarations.custom?.important])
            for (const name in values) {
                takeUnits(1, embedded);
                cost += 32 + values[name].length;
            }
        for (const selector of splitTop(text.slice(start, open), ',')) {
            const parsed = parseSelector(selector.trim(), embedded);
            if (parsed) rules.push({ ...parsed, order: order++, declarations, cost, displays });
        }
    }

    return rules.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
}

// what an id, a class (or attribute, or pseudo-class) and a name add to a selector's specificity
const ID_WEIGHT = 2 ** 32, CLASS_WEIGHT = 2 ** 16, NAME_WEIGHT = 1;

// pseudo-classes for states that nothing in an image is in
const NEVER_MATCHING = new Set(['hover', 'active', 'focus', 'focus-visible', 'focus-within', 'visited', 'target', 'target-within', 'checked', 'disabled', 'enabled']);

// the steps of testing a pseudo-class, and those of matching a selector within one (some 200 ns, several calls)
const PSEUDO_STEPS = 4, NESTED_STEPS = 8;

// the parts of a compound selector: a name, id, class, attribute or pseudo-class
const SELECTOR_PART = /([a-zA-Z][\w-]*|\*)|#([\w-]+)|\.([\w-]+)|\[\s*([\w:-]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s"'][^\]\s]*))\s*)?\]|:([a-zA-Z-]+)(\()?/y;
const COMBINATOR = /\s*([>+~])\s*|\s+/y;

// for the elements within one: each one's place among those of its name, and its place from their end
const typePlaces = new WeakMap<XNode, Int32Array>();

// an element's place among its parent's children, or those of its name, counted from 1 from the start or the end
function placeOf(node: XNode, ofType: boolean, fromEnd: boolean): number {
    const parent = node.parent;
    if (!parent) return 1;
    const siblings = parent.children;
    // (an feImage's image isn't among them)
    if (siblings[node.index] !== node) return 0;
    if (!ofType) return fromEnd ? siblings.length - node.index : node.index + 1;
    let places = typePlaces.get(parent);
    if (!places) {
        // (counted once for all of them)
        spend(4 * siblings.length);
        places = new Int32Array(2 * siblings.length);
        const counts = new Map<string, number>();
        for (let i = 0; i < siblings.length; i++) {
            const count = (counts.get(siblings[i].name) ?? 0) + 1;
            counts.set(siblings[i].name, count);
            places[2 * i] = count;
        }
        for (let i = 0; i < siblings.length; i++) places[2 * i + 1] = (counts.get(siblings[i].name) as number) + 1 - places[2 * i];
        typePlaces.set(parent, places);
    }
    return places[2 * node.index + (fromEnd ? 1 : 0)];
}

// a test for the places An+B gives (odd, even, 3, 2n+1, -n+3), null if it's invalid
function parseNth(text: string): ((place: number) => boolean) | null {
    text = text.trim().toLowerCase();
    if (text === 'odd') text = '2n+1';
    else if (text === 'even') text = '2n';
    const match = /^(?:([+-]?\d*)n(?:\s*([+-])\s*(\d+))?|([+-]?\d+))$/.exec(text);
    if (!match) return null;
    const [, a, sign, b, only] = match;
    if (only !== undefined) return place => place === Number(only) && place > 0;
    const step = /\d/.test(a) ? Number(a) : a === '-' ? -1 : 1, start = b === undefined ? 0 : sign === '-' ? -Number(b) : Number(b);
    return place => place > 0 && (step === 0 ? place === start : (place - start) % step === 0 && (place - start) / step >= 0);
}

// a pseudo-class: its test and what it adds to the specificity, null if it's invalid or not supported. `argument` is
// what's in its parentheses
function parsePseudoClass(name: string, argument: string | null, embedded: boolean, depth: number): { test: (node: XNode) => boolean, weight: number } | null {
    const weight = CLASS_WEIGHT;
    if (argument === null) {
        if (NEVER_MATCHING.has(name)) return { test: () => false, weight };
        switch (name) {
            case 'root': case 'scope': return { test: node => !node.parent, weight };
            case 'empty': return { test: node => !node.children.length && !node.text, weight };
            case 'first-child': return { test: node => placeOf(node, false, false) === 1, weight };
            case 'last-child': return { test: node => placeOf(node, false, true) === 1, weight };
            case 'only-child': return { test: node => placeOf(node, false, false) === 1 && placeOf(node, false, true) === 1, weight };
            case 'first-of-type': return { test: node => placeOf(node, true, false) === 1, weight };
            case 'last-of-type': return { test: node => placeOf(node, true, true) === 1, weight };
            case 'only-of-type': return { test: node => placeOf(node, true, false) === 1 && placeOf(node, true, true) === 1, weight };
            default: return null;
        }
    }
    const nth = /^nth-(last-)?(child|of-type)$/.exec(name);
    if (nth) {
        const matches = parseNth(argument), fromEnd = nth[1] !== undefined, ofType = nth[2] === 'of-type';
        return matches && { test: node => matches(placeOf(node, ofType, fromEnd)), weight };
    }
    if (name !== 'is' && name !== 'where' && name !== 'not') return null;
    if (depth >= MAX_NESTED_CSS) throw new LimitError(`SVG too complex: the selectors of its style sheets are nested more than ${MAX_NESTED_CSS} deep`);
    const list: Array<Pick<Rule, 'specificity' | 'match'>> = [];
    let highest = 0;
    for (const text of splitTop(argument, ',')) {
        const selector = parseSelector(text.trim(), embedded, depth + 1);
        // (:is() and :where() leave out the invalid ones)
        if (!selector) {
            if (name === 'not') return null;
            continue;
        }
        list.push(selector);
        highest = Math.max(highest, selector.specificity);
    }
    const any = (node: XNode): boolean => list.some(selector => {
        spend(NESTED_STEPS);
        return selector.match(node);
    });
    return { test: name === 'not' ? node => !any(node) : any, weight: name === 'where' ? 0 : highest };
}

// a selector: compounds of names, *, classes, ids, attributes and pseudo-classes, joined with descendant, child and
// sibling combinators; null if it's invalid or not supported. `depth` is how many it's nested in
function parseSelector(selector: string, embedded: boolean, depth = 0): Pick<Rule, 'specificity' | 'match' | 'key'> | null {
    const compounds: Array<{ combinator: string | null, steps: number, test: (node: XNode) => boolean }> = [];
    let combinator = null;
    let specificity = 0;
    let key: RuleKey = { type: 'any', value: '' };

    for (let i = 0; i < selector.length;) {
        COMBINATOR.lastIndex = i;
        const gap = COMBINATOR.exec(selector);
        if (gap) {
            if (compounds.length) combinator = gap[1] ?? ' ';
            else if (depth && gap[1]) return null;
            i = COMBINATOR.lastIndex;
            continue;
        }

        takeUnits(SELECTOR_UNITS, embedded);
        const tests: Array<(node: XNode) => boolean> = [];
        // (the last compound's id, else a class, else its name)
        key = { type: 'any', value: '' };
        const start = i;
        let steps = 0;
        for (; i < selector.length; steps++) {
            SELECTOR_PART.lastIndex = i;
            const m = SELECTOR_PART.exec(selector);
            if (!m) break;
            i = SELECTOR_PART.lastIndex;
            if (tests.length) takeUnits(1, embedded);
            if (m[1]) {
                if (m[1] !== '*') {
                    tests.push(node => node.name === m[1]);
                    if (key.type === 'any') key = { type: 'name', value: m[1] };
                    specificity += NAME_WEIGHT;
                }
            } else if (m[2]) {
                tests.push(node => node.attrs.id === m[2]);
                key = { type: 'id', value: m[2] };
                specificity += ID_WEIGHT;
            } else if (m[3]) {
                tests.push(node => {
                    const classes = classesOf(node);
                    if (classes.length > 16) spend(classes.length >> 4);
                    return classes.includes(m[3]);
                });
                if (key.type !== 'id') key = { type: 'class', value: m[3] };
                specificity += CLASS_WEIGHT;
            } else if (m[4]) {
                const name = m[4], op = m[5], value = m[6] !== undefined ? m[6] : m[7] !== undefined ? m[7] : m[8];
                tests.push(node => {
                    const v = node.attrs[name];
                    if (typeof v !== 'string') return false;
                    if (!op) return true;
                    // (a search takes up to the product of the lengths)
                    spend(op === '~=' ? v.length >> 2 : op === '*=' ? v.length * (value.length + 16) / 64 : value.length >> 4);
                    if (op === '=') return v === value;
                    if (op === '~=') return v.split(/\s+/).includes(value);
                    if (op === '^=') return v.startsWith(value);
                    if (op === '$=') return v.endsWith(value);
                    if (op === '*=') return v.includes(value);
                    return v === value || v.startsWith(value + '-');
                });
                specificity += CLASS_WEIGHT;
            } else {
                let argument = null;
                if (m[10]) {
                    const end = closing(selector, i - 1);
                    if (end < 0) return null;
                    argument = selector.slice(i, end);
                    i = end + 1;
                }
                const pseudo = parsePseudoClass(m[9].toLowerCase(), argument, embedded, depth);
                if (!pseudo) return null;
                tests.push(pseudo.test);
                steps += PSEUDO_STEPS - 1;
                specificity += pseudo.weight;
            }
        }
        if (i === start) return null;

        compounds.push({ combinator: compounds.length ? combinator || ' ' : null, steps, test: tests.length === 1 ? tests[0] : node => tests.every(t => t(node)) });
        combinator = null;
    }

    if (!compounds.length || (depth && combinator && combinator !== ' ')) return null;

    const test = (node: XNode, index: number): boolean => {
        spend(compounds[index].steps);
        return compounds[index].test(node);
    };
    // the nearest ancestor from a node on, and the nearest sibling before a node, that match a compound
    const ancestor = (node: XNode | undefined, index: number): XNode | undefined => {
        while (node && !test(node, index)) node = node.parent;
        return node;
    };
    // (for the first compound any will do: the first of the parent's children that matches is kept for the next element,
    // the ones before `end` don't)
    const first = { parent: undefined as XNode | undefined, end: 0 };
    const sibling = (node: XNode, index: number): XNode | undefined => {
        const siblings = node.parent ? node.parent.children : [];
        // (an element that isn't among its parent's children, an feImage's image, comes after all but the last)
        const position = siblings[node.index] === node ? node.index : siblings.length - 1;
        if (index === 0) {
            if (first.parent !== node.parent) {
                first.parent = node.parent;
                first.end = 0;
            }
            while (first.end < position && !test(siblings[first.end], 0)) first.end++;
            return first.end < position ? siblings[first.end] : undefined;
        }
        for (let i = position - 1; i >= 0; i--) if (test(siblings[i], index)) return siblings[i];
        return undefined;
    };

    // Matched from the last compound to the first, each at the nearest element its combinator allows. When one doesn't
    // match, only the choices of the last "~" and the last descendant combinator are made again, at the next element: an
    // ancestor further up only has fewer ancestors, and a sibling further ahead the same ones and fewer siblings, so
    // there's nothing to gain from the choices before (trying all of them took exponential time)
    const match = (node: XNode): boolean => {
        let index = compounds.length - 1;
        if (!test(node, index)) return false;
        let above: XNode | null = null, aboveIndex = 0, before: XNode | null = null, beforeIndex = 0;
        while (index > 0) {
            const { combinator } = compounds[index];
            let next: XNode | undefined;
            index--;
            if (combinator === '>' || combinator === '+') {
                const siblings = node.parent ? node.parent.children : [];
                next = combinator === '>' ? node.parent : siblings[node.index] === node ? siblings[node.index - 1] : undefined;
                if (next && !test(next, index)) next = undefined;
            } else if (combinator === '~') {
                before = (next = sibling(node, index)) ?? null;
                beforeIndex = index;
            } else {
                above = (next = ancestor(node.parent, index)) ?? null;
                aboveIndex = index;
                before = null;
                if (!above) return false;
            }
            if (!next && before) {
                before = (next = sibling(before, index = beforeIndex)) ?? null;
            }
            if (!next && above) {
                above = (next = ancestor(above.parent, index = aboveIndex)) ?? null;
                before = null;
            }
            if (!next) return false;
            node = next;
        }
        return true;
    };

    return { specificity, key, match };
}

function classesOf(node: XNode): string[] {
    return node.classes ??= (node.attrs.class || '').split(/\s+/);
}

const UNMATCHED: { rules: Rule[], cost: number } = { rules: [], cost: 0 };

// the rules of a style sheet by what their selectors' last parts need, to try only those on an element that can match
class RuleIndex {
    private readonly rules: Record<RuleKey['type'], Map<string, Rule[]>> = { id: new Map(), class: new Map(), name: new Map(), any: new Map() };
    readonly size: number;

    /** @param rules in the order they apply in */
    constructor(rules: Rule[]) {
        this.size = rules.length;
        for (let i = 0; i < rules.length; i++) {
            const rule = rules[i], map = this.rules[rule.key.type], list = map.get(rule.key.value);
            // (their order from here on is the one they apply in)
            rule.order = i;
            if (list) list.push(rule);
            else map.set(rule.key.value, [rule]);
        }
    }

    /** the rules that match an element, in the order they apply in, and the steps applying them and its own attributes takes */
    of(node: XNode): { rules: Rule[], cost: number } {
        if (!node.matched) {
            const rules: Rule[] = [];
            const add = (list: Rule[] | undefined): void => {
                if (list) for (const rule of list) if (rule.match(node)) rules.push(rule);
            };
            if (this.size) {
                add(this.rules.any.get(''));
                add(this.rules.name.get(node.name));
                if (node.attrs.id !== undefined) add(this.rules.id.get(node.attrs.id));
                if (node.attrs.class) for (const name of new Set(classesOf(node))) add(this.rules.class.get(name));
                rules.sort((a, b) => a.order - b.order);
            }
            let cost = 0;
            for (const rule of rules) cost += rule.cost;
            for (const name in node.attrs) if (node.attrs[name].length > 64 && (name === 'style' || PROPERTIES.has(name))) cost += 2 * node.attrs[name].length;
            node.matched = cost ? { rules, cost } : UNMATCHED;
        }
        return node.matched;
    }

    /** the same rules, to apply them */
    match(node: XNode): Rule[] {
        const { rules, cost } = this.of(node);
        spend(cost);
        return rules;
    }
}

// a property's value with its keywords, functions and units in lowercase (CSS ignores their case, the code compares with
// lowercase ones: currentcolor), but not what's in url(...). Only the values of known properties are changed
function lowerKeywords(name: string, value: string): string {
    if (!/[A-Z]/.test(value)) return value;
    if (CASE_SENSITIVE.has(name)) {
        const lower = value.toLowerCase();
        return CSS_WIDE.has(lower) ? lower : value;
    }
    if (!PROPERTIES.has(name) && name !== 'marker') return value;
    return value.replace(/url\(([^)]*)|[a-z]+/gi, (word, url?: string) => url === undefined ? word.toLowerCase() : `url(${url}`);
}

// returns {normal: {name: value}, important: {name: value}}
function parseDeclarations(text: string): Declarations {
    const declarations: Declarations = { normal: {}, important: {} };
    text = stripComments(text);

    // (semicolons in parentheses and strings, like in data: URIs, don't end a declaration)
    for (const part of splitTop(text, ';')) {
        const colon = part.indexOf(':');
        if (colon === -1) continue;
        let name = part.slice(0, colon).trim();
        // (the names of custom properties are case-sensitive)
        const custom = name.startsWith('--') && name.length > 2;
        if (!custom) name = name.toLowerCase();
        let value = part.slice(colon + 1).trim();
        const important = /!\s*important\s*$/i.test(value);
        if (important) value = value.replace(/!\s*important\s*$/i, '').trim();
        const variable = hasVariable(value);
        if (variable && !validVariables(value)) continue;
        if (custom) {
            declarations.custom ??= { normal: {}, important: {} };
            declarations.custom[important ? 'important' : 'normal'][name] = value;
        } else if (name && value) (important ? declarations.important : declarations.normal)[name] = variable ? value : lowerKeywords(name, value);
    }

    return declarations;
}

// the next var( in a value from a position on, -1 without one: not in strings and urls without quotes
function nextVariable(value: string, from: number): number {
    for (let i = from; i < value.length; i++) {
        const c = value[i];
        if (c === '"' || c === '\'') {
            i = value.indexOf(c, i + 1);
            if (i < 0) return -1;
        } else if (c === '(') {
            const name = /(?:^|[^\w-])(var|url)$/i.exec(value.slice(Math.max(0, i - 4), i))?.[1].toLowerCase();
            if (name === 'var') return i - 3;
            if (name !== 'url') continue;
            while (i + 1 < value.length && /\s/.test(value[i + 1])) i++;
            if (value[i + 1] === '"' || value[i + 1] === '\'') continue;
            i = value.indexOf(')', i);
            if (i < 0) return -1;
        }
    }
    return -1;
}

const hasVariable = (value: string): boolean => value.includes('(') && /var\(/i.test(value) && nextVariable(value, 0) >= 0;

// what's in the parentheses of a var(): the name of a custom property, and a comma if there's a fallback
const VARIABLE_REFERENCE = /\(\s*(--[^\s,(){}"';!]+)\s*(,|\)|$)/y;

// whether every var() of a value is well-formed (one that isn't makes its declaration invalid)
function validVariables(value: string): boolean {
    for (let at = nextVariable(value, 0); at >= 0; at = nextVariable(value, VARIABLE_REFERENCE.lastIndex)) {
        VARIABLE_REFERENCE.lastIndex = at + 3;
        if (!VARIABLE_REFERENCE.test(value)) return false;
    }
    return true;
}

// a value with its var() replaced, null if a custom property has no value and there's no fallback. `reading` are the
// custom properties it's in the values of
function substitute(text: string, variables: Variables | null, reading: Variable[], depth: number): string | null {
    if (depth > MAX_VARIABLE_DEPTH) throw new LimitError(`SVG too complex: its custom properties lead to each other more than ${MAX_VARIABLE_DEPTH} deep`);
    spend(8 + text.length);
    let out = '';
    const add = (part: string): void => {
        if (!part) return;
        if (out.length + part.length > MAX_SUBSTITUTED) throw new LimitError(`SVG too complex: a value has more than ${MAX_SUBSTITUTED} characters with its custom properties`);
        // (what's next to each other stays apart: a number and a unit don't make a length)
        const last = out[out.length - 1];
        if (out && /[\w.%#-]/.test(last) && /[\w.%(-]/.test(part[0])) out += /[\d.]/.test(last) && /[a-z%]/i.test(part[0]) ? '/**/' : ' ';
        out += part;
    };
    let from = 0;
    for (let at = nextVariable(text, 0); at >= 0; at = nextVariable(text, from)) {
        add(text.slice(from, at));
        VARIABLE_REFERENCE.lastIndex = at + 3;
        const reference = VARIABLE_REFERENCE.exec(text), fallback = VARIABLE_REFERENCE.lastIndex;
        if (!reference) return null;
        const close = closing(text, at + 3), end = close < 0 ? text.length : close;
        let value = variableOf(reference[1], variables, reading, depth);
        if (value === null && reference[2] === ',') value = substitute(text.slice(fallback, end).trim(), variables, reading, depth + 1);
        if (value === null) return null;
        add(value);
        from = end + 1;
    }
    add(text.slice(from));
    spend(out.length);
    if (out.length > LONG_VALUE && (work.expanded -= out.length) < 0) throw new LimitError(`SVG too complex: its custom properties expand to more than ${MAX_EXPANDED} characters`);
    return out.trim();
}

// the value of a custom property, null without one
function variableOf(name: string, variables: Variables | null, reading: Variable[], depth: number): string | null {
    let scope = variables;
    spend(1);
    while (scope && !scope.own.has(name)) {
        spend(1);
        scope = scope.parent;
    }
    let found = scope?.own.get(name) ?? null;
    if (!scope || found === null) return null;
    if (typeof found === 'string') {
        spendLong(found);
        if (!hasVariable(found)) return found;
        scope.own.set(name, found = { text: found, value: undefined, cyclic: false });
    }
    if (found.value !== undefined) return found.value;
    const start = reading.indexOf(found);
    if (start >= 0) {
        for (let i = start; i < reading.length; i++) reading[i].cyclic = true;
        return null;
    }
    reading.push(found);
    const value = substitute(found.text, scope, reading, depth + 1);
    reading.pop();
    return found.value = found.cyclic ? null : value;
}

// a property's value with its var() replaced; an invalid one counts like unset, not like a declaration that isn't there
function substituted(name: string, value: string, variables: Variables | null): string {
    const replaced = substitute(value, variables, [], 0);
    const result = replaced && lowerKeywords(name, replaced);
    if (!result) return 'unset';
    const valid = CSS_WIDE.has(result) || (name === 'font' ? fontShorthand(result) !== null
        : name === 'stroke-width' || name === 'stroke-dashoffset' ? LENGTH.test(result) : validProperty(name, result));
    return valid ? result : 'unset';
}

// rejects values that would be ignored by the cascade
function validProperty(name: string, value: string): boolean {
    if (CSS_WIDE.has(value)) return true;
    switch (name) {
        case 'fill': case 'stroke':
            return value === 'none' || value === 'currentcolor' || /^context-(fill|stroke)$/.test(value)
                || /^url\(/.test(value) || parseColor(value) !== null;
        case 'color': case 'stop-color': case 'flood-color':
            return value === 'currentcolor' || parseColor(value) !== null;
        case 'opacity': case 'fill-opacity': case 'stroke-opacity': case 'stop-opacity': case 'flood-opacity':
            return parseStrictNumber(value) !== null;
        default:
            return true;
    }
}

// ---------------------------------------------------------------------------
// document & rendering
// ---------------------------------------------------------------------------

// the steps of drawing an element and of measuring one for a bounding box, at least
const NODE_STEPS = 64, BOX_STEPS = 48;

/** the stops of a gradient, with their colors for the opacity last used */
interface GradientStops {
    list: Stop[];
    colors: { opacity: number, at: (t: number) => Color } | null;
}

/** what's read of a filter's primitives, by their place among its children: the kind and its result's name */
interface FilterPrimitives {
    list: Array<{ kind: Kind | undefined, result: string } | undefined>;
    /** the names given, those and the ones made up, and the number of the next one made up */
    names: Set<string>;
    results: Set<string>;
    index: number;
}

// whether an element is another one or within it
function contains(outer: XNode, node: XNode): boolean {
    return outer.order <= node.order && node.order <= outer.last;
}

// overflowVisible, counting the ancestors it may look at
function contentOverflows(node: XNode): boolean {
    if (node.attrs.overflow !== undefined) spend(node.depth);
    return overflowVisible(node);
}

// the most elements to render through <use> references (like librsvg's limit), and dashes of a path
const MAX_INSTANCES = 100000;
// the most markers one render draws (each takes about 0.7 ms, a render of its own: 5000 took 3.6 s)
const MAX_MARKERS = 10000;
const MAX_OCTAVES = 24;
// the dashes stroked and rasterized at once
const DASH_BATCH = 20000;

// the next n items of an iterator (fewer at its end)
function take<T>(iterator: Iterator<T>, n: number): T[] {
    const items: T[] = [];
    while (items.length < n) {
        const next = iterator.next();
        if (next.done) break;
        items.push(next.value);
    }
    return items;
}
// the most pixels (at least MIN_NESTED each) that masks, clip paths, pattern tiles, markers and filter images may take
// when rendered inside each other, which can multiply: three of them per level take minutes at ten levels
// (32 nested ones the size of a 1080p image, or 1024 small ones)
const MAX_NESTED = 2 ** 26, MIN_NESTED = 2 ** 16;
const MAX_DASHES = 1000000;
// the most edge crossings one render rasterizes (the crossings of all shapes' edges with all sub-scanlines, which
// take about 40 ns each, so 5 s): thousands of huge overlapping strokes cross every sub-scanline thousands of times
const MAX_CROSSINGS = 2 ** 27;
// what is left of it in the render that runs (rendering is synchronous), unlimited outside of one
let crossingsLeft = Infinity;
// the most pixels the primitives of filters work on in one render (a primitive takes about 0.15 s per megapixel):
// 2^25 and 16 per pixel of the output, so a small SVG with hundreds of primitives (it took minutes) stops after about
// 5 s while a drop shadow on a large image has room (the time it allows grows with the output's size). What is left of it in the render that runs
const MAX_FILTER_WORK = 2 ** 25, FILTER_WORK_PER_PIXEL = 16;
let filterWorkLeft = Infinity;
// the most pixels shapes paint and layers are composited onto in one render (about 8 ns each): 2^28 and 64 per pixel
// of the output, 64 times over the whole image, so a few kilobytes of <use> copies or markers of large groups (they
// took minutes) stop after seconds. A fill counts the pixels it paints and a sixteenth of its box, which it scans.
// What is left of it in the render that runs
const MAX_PAINT = 2 ** 28, PAINT_PER_PIXEL = 64;
let paintLeft = Infinity;
function charge(pixels: number): void {
    if ((paintLeft -= pixels) < 0)
        throw new LimitError(`SVG too complex: its shapes and layers paint more pixels than a render of this size allows (${MAX_PAINT} and ${PAINT_PER_PIXEL} per output pixel)`);
}
// the work of filters, and the results they keep, against the render's budgets
const filterBudget: FilterBudget = {
    work(pixels) {
        if ((filterWorkLeft -= pixels) < 0)
            throw new LimitError(`SVG too complex: its filters' primitives work on more pixels than a render of this size allows (${MAX_FILTER_WORK} and ${FILTER_WORK_PER_PIXEL} per output pixel)`);
    },
    keep(pixels) {
        const budget = layerBudget;
        if (!budget) return;
        if (!(pixels <= budget.left))
            throw new LimitError(`SVG too complex: its layers (for opacity, masks, filters, ...) exceed ${budget.limit} pixels at once (the render options' maxLayerPixels)`);
        budget.left -= pixels;
    },
    free(pixels) {
        if (layerBudget) layerBudget.left += pixels;
    }
};
// the most pixels of a pattern's tile
const MAX_TILE = 4096 * 1024;

class Document {
    /** elements rendered through <use> references and embedded SVGs so far (shared with the embedded SVGs' documents) */
    budget = { instances: 0, markers: 0, nested: 0, nesting: 0 };
    ids: Map<string, XNode>;
    active: Set<XNode>;
    root: XNode;
    rules: RuleIndex;
    /** the elements in document order, while the document is set up */
    private elements: XNode[] = [];
    /** what's read of paint servers and filters once for all the elements that use them */
    private readonly gradients = new Map<XNode, Record<string, string>>();
    private readonly stops = new Map<XNode, GradientStops>();
    private readonly patterns = new Map<XNode, { attrs: Record<string, string>, content: XNode | null }>();
    private readonly filters = new Map<XNode, FilterPrimitives>();
    /** decoded raster images by their href (or why they couldn't be decoded) */
    images: Map<string, RasterImage | ImageError> = new Map();
    /** the SVGs of data URIs, parsed (or why they can't be drawn) */
    nested: Map<string, NestedSvg | ImageError | null> = new Map();
    /** fonts for text: the ones the style sheets embed (@font-face), and the ones given to render() */
    embedded: FontFace[];
    given: FontFace[] = [];
    /** the scale of the document's size to the pixels it's rendered at */
    outputScale = 1;
    texts = new WeakMap<XNode, { style: Style, width: number, height: number, scale: number, layout: TextOutput<Style> | null }>();

    /** @param embedded whether it's an SVG embedded in another one or a font */
    constructor(root: XNode, embedded = false) {
        this.ids = new Map();
        this.active = new Set(); // clip paths and masks being rendered, to break reference cycles
        const styles: string[] = [], size = documentSize(root);

        // in document order, with a stack instead of recursion (documents can nest elements arbitrarily deep)
        const stack = [root], nodes = this.elements;
        while (stack.length) {
            const node = stack.pop() as XNode;
            node.order = node.last = nodes.length;
            nodes.push(node);
            if (node.attrs.id && !this.ids.has(node.attrs.id)) this.ids.set(node.attrs.id, node);
            if (node.name === 'style' && node.svg && (!node.attrs.type || node.attrs.type === 'text/css') && matchesMedia(node.attrs.media ?? '', size)) styles.push(node.text);
            for (let i = node.children.length - 1; i >= 0; i--) {
                const child = node.children[i];
                child.parent = node;
                child.index = i;
                child.depth = node.depth + 1;
                child.clipped = node.clipped || node.name === 'clipPath';
                stack.push(child);
            }
        }
        for (let i = nodes.length - 1; i > 0; i--) {
            const { parent, last } = nodes[i];
            if (parent && parent.last < last) parent.last = last;
        }

        this.root = root;
        this.rules = new RuleIndex(parseStyleSheet(styles.join('\n'), embedded, size));
        this.embedded = embeddedFonts(styles.join('\n'));
        for (const name of ['fill', 'stroke']) this.breakPatternCycles(name);
        this.breakImageCycles();
        this.elements = [];
    }

    // like usvg: an element an feImage shows loses its filter if that's the feImage's filter
    breakImageCycles(): void {
        const stack = [this.root];
        while (stack.length) {
            const node = stack.pop() as XNode;
            for (const child of node.children) stack.push(child);
            if (node.name !== 'feImage' || !node.parent || !node.parent.attrs.id) continue;
            const href = this.href(node)?.trim(), target = href?.startsWith('#') ? this.reference(href) : null;
            if (!target) continue;
            spend(4 * ((target.attrs.style ?? '').length + (target.attrs.filter ?? '').length));
            const inline = target.attrs.style ? parseDeclarations(target.attrs.style) : null;
            const filter = inline?.important.filter ?? inline?.normal.filter ?? lowerKeywords('filter', target.attrs.filter ?? '');
            if (filter && [...filter.matchAll(/url\(\s*['"]?#([^'")\s]+)/g)].some(m => m[1] === node.parent?.attrs.id)) this.unpaint(target, 'filter');
        }
    }

    // like resvg: in document order, a pattern's descendant painted with the pattern itself, or a descendant of the
    // pattern it's painted with painted with the first pattern, paints nothing (instead of recursing)
    breakPatternCycles(name: string): void {
        const paintOf = (node: XNode): string => {
            const inline = node.attrs.style ? parseDeclarations(node.attrs.style) : null;
            return inline?.important[name] ?? inline?.normal[name] ?? lowerKeywords(name, node.attrs[name] ?? '');
        };
        const nodes = this.elements, patterns = nodes.filter(node => node.name === 'pattern' && node !== this.root);
        if (!patterns.length) return;
        // the elements painted with (or referencing) an element, in document order: those within patterns, and within what
        // the elements in patterns are painted with. (Descendants are a range of the document's order; walking them for
        // each pattern and each element in it took cubic time)
        const users = new Map<XNode, XNode[]>();
        const linked: XNode[] = [];
        const read = new Uint8Array(nodes.length);
        const readWithin = (roots: XNode[]): void => {
            let next = 0;
            roots.sort((a, b) => a.order - b.order);
            for (const { order, last } of roots)
                for (next = Math.max(next, order + 1); next <= last; next++) {
                    if (read[next]) continue;
                    read[next] = 1;
                    const target = this.reference(paintOf(nodes[next]));
                    if (!target) continue;
                    const list = users.get(target);
                    if (list) list.push(nodes[next]);
                    else {
                        users.set(target, [nodes[next]]);
                        linked.push(target);
                    }
                }
        };
        readWithin([...patterns]);
        readWithin([...linked]);
        for (const list of users.values()) list.sort((a, b) => a.order - b.order);

        // whether one of them is a descendant of a pattern
        const usedWithin = (list: XNode[], { order, last }: XNode): boolean => {
            let low = 0, high = list.length;
            while (low < high) {
                const middle = (low + high) >>> 1;
                if (list[middle].order <= order) low = middle + 1;
                else high = middle;
            }
            return low < list.length && list[low].order <= last;
        };
        for (const pattern of patterns) {
            const painted = users.get(pattern);
            if (!painted) continue;
            const cyclic = painted.filter(node => {
                if (node !== pattern && contains(pattern, node)) return true;
                for (let p = node.parent; p; p = p.parent) {
                    spend(1);
                    const list = users.get(p);
                    if (list && usedWithin(list, pattern)) return true;
                }
                return false;
            });
            for (const node of cyclic) this.unpaint(node, name);
            users.set(pattern, painted.filter(node => this.reference(paintOf(node)) === pattern));
        }
    }

    unpaint(node: XNode, name: string): void {
        node.attrs[name] = 'none';
        if (node.attrs.style) node.attrs.style += `;${name}:none !important`;
    }

    reference(value: string | undefined): XNode | null {
        if (!value) return null;
        spendLong(value);
        const id = urlReference(value) ?? (value.trim().startsWith('#') ? value.trim().slice(1) : null);
        return id ? this.ids.get(id) || null : null;
    }

    href(node: XNode): string | undefined {
        return node.attrs.href || node.attrs['xlink:href'];
    }

    // cascade: presentation attributes < style sheet rules < style attribute < !important rules < !important style attribute
    computeStyle(node: XNode, parent: Style | null): Style {
        if (node.computed && node.computedParent === parent) return node.computed;

        const rules = this.rules.match(node);
        const inline = node.attrs.style ? parseDeclarations(node.attrs.style) : null;
        const variables = this.variablesOf(rules, inline, parent);

        const own: Record<string, string> = {};
        const set = (name: string, value: string): void => {
            // (the initial origin is the center: the one at 0 0 without a transform-origin is from the browser's own style sheet)
            if (name === 'transform-origin' && (value === 'initial' || value === 'unset')) value = '50% 50%';
            // (there's no other style sheet to revert to, and a color of currentcolor is the parent's)
            else if (value === 'unset' || value === 'revert') value = INHERITED.has(name) ? 'inherit' : 'initial';
            else if (name === 'color' && value === 'currentcolor') value = 'inherit';
            own[name] = value;
        };
        const apply = (declarations: Record<string, string>): void => {
            for (const name in declarations) {
                const declared = declarations[name], value = hasVariable(declared) ? substituted(name, declared, variables) : declared;
                // (what the declaration overrides stays)
                if (value === 'revert-layer') continue;
                // (the marker shorthand only exists in CSS, not as an attribute)
                if (name === 'marker') for (const kind of ['marker-start', 'marker-mid', 'marker-end']) set(kind, value);
                else if (name === 'font') {
                    const font = fontShorthand(value);
                    for (const part in font) set(part, font[part]);
                } else if (validProperty(name, value)) set(name, value);
            }
        };

        const presentation: Record<string, string> = {};
        // presentation attributes are CSS values, with the spaces around them insignificant
        for (const name in node.attrs) {
            if (!PROPERTIES.has(name) || CSS_ONLY.has(name)) continue;
            const value = node.attrs[name].trim();
            // (the transform attribute has a syntax of its own, without var())
            if (!hasVariable(value)) presentation[name] = lowerKeywords(name, value);
            else if (name !== 'transform' && validVariables(value)) presentation[name] = value;
        }
        apply(presentation);

        for (const rule of rules) apply(rule.declarations.normal);
        if (inline) apply(inline.normal);
        for (const rule of rules) apply(rule.declarations.important);
        if (inline) apply(inline.important);

        const style: Style = {};
        if (variables) style[VARIABLES] = variables;
        for (const name of PROPERTIES) {
            let value: string | undefined = own[name];
            if (value === 'inherit' || (value === undefined && INHERITED.has(name))) value = parent ? parent[name] : DEFAULTS[name];
            if (value === undefined || value === 'initial') value = DEFAULTS[name];
            style[name] = value === undefined ? undefined : String(value).trim();
        }

        // font sizes in pixels (relative ones to the parent's), weights as numbers (bolder and lighter like usvg's)
        const parentSize = parent ? parseFloat(parent['font-size'] as string) : 16;
        const size = own['font-size'];
        style['font-size'] = String(size === undefined || size === 'inherit' ? parentSize : fontSize(size === 'initial' ? 'medium' : size, parentSize));
        const parentWeight = parent ? Number(parent['font-weight']) : 400, weight = own['font-weight'];
        style['font-weight'] = String(weight === undefined || weight === 'inherit' ? parentWeight : weight === 'normal' || weight === 'initial' ? 400 : weight === 'bold' ? 700
            : weight === 'bolder' ? Math.min(900, parentWeight + (parentWeight === 400 ? 300 : 100))
                : weight === 'lighter' ? Math.max(100, parentWeight - (parentWeight === 400 ? 200 : 100))
                    : /^[1-9]00$/.test(weight) ? Number(weight) : parentWeight);

        // (currentcolor is kept: it resolves to the color of the element using it)
        node.computed = style;
        node.computedParent = parent;
        return style;
    }

    // an element's custom properties: its parent's, if it doesn't declare any
    private variablesOf(rules: Rule[], inline: Declarations | null, parent: Style | null): Variables | null {
        const inherited = parent?.[VARIABLES] ?? null;
        if (!inline?.custom && !rules.some(rule => rule.declarations.custom)) return inherited;
        const own: Variables['own'] = new Map();
        const declare = (declarations: Record<string, string> | undefined): void => {
            for (const name in declarations) {
                const value = declarations[name], keyword = value.length < 16 ? value.toLowerCase() : '';
                if (keyword === 'initial') own.set(name, null);
                else if (keyword === 'inherit' || keyword === 'unset' || keyword === 'revert') own.delete(name);
                else if (keyword !== 'revert-layer') own.set(name, value);
            }
        };
        for (const rule of rules) declare(rule.declarations.custom?.normal);
        declare(inline?.custom?.normal);
        for (const rule of rules) declare(rule.declarations.custom?.important);
        declare(inline?.custom?.important);
        return own.size ? { own, parent: inherited } : inherited;
    }

    // style of an element inheriting along its document ancestors
    styleOf(node: XNode): Style {
        // (kept, documents can nest elements arbitrarily deep)
        if (node.documentStyle) return node.documentStyle;
        const path: XNode[] = [];
        for (let n: XNode | undefined = node; n && !n.documentStyle && n.name !== '#root'; n = n.parent) path.push(n);
        let style = path[path.length - 1].parent?.documentStyle ?? null;
        for (let i = path.length - 1; i >= 0; i--) style = path[i].documentStyle = this.computeStyle(path[i], style);
        return style as Style;
    }

    // whether an element is displayed, inheriting along its ancestors (its style is only computed, and kept, if anything
    // declares a display)
    displayed(node: XNode): boolean {
        const { display, style } = node.attrs;
        spendLong(style);
        if (display === undefined && !(style && /display/i.test(style)) && !this.rules.of(node).rules.some(rule => rule.displays)) return true;
        return this.styleOf(node).display !== 'none';
    }

    renderChildren(node: XNode, context: Context): void {
        for (const child of node.children) this.renderNode(child, context);
    }

    // conditional processing attributes, evaluated for an English user agent
    passesConditions(node: XNode): boolean {
        if (node.attrs.requiredExtensions !== undefined) return false;
        const languages = node.attrs.systemLanguage;
        if (languages === undefined) return true;
        spendLong(languages);
        return languages.split(',').some(lang => {
            lang = lang.trim().toLowerCase();
            return lang === 'en' || lang.startsWith('en-');
        });
    }

    renderNode(node: XNode, context: Context, root = false): void {
        // (every element drawn takes steps: masks, clip paths and patterns draw theirs again for each element using them)
        spend(NODE_STEPS);
        if (!node.svg || UNSUPPORTED.has(node.name) || context.depth > 32 || !this.passesConditions(node)) return;
        // <use> references can multiply each other ("billion laughs"), markers repeat at every vertex: their elements are counted
        if (context.instanced && ++this.budget.instances > MAX_INSTANCES) throw new LimitError(`SVG too complex: more than ${MAX_INSTANCES} elements rendered through <use> references, markers or embedded SVGs`);

        const kept = node.computed, style = this.computeStyle(node, context.style);
        if (style !== kept && --work.styles < 0) {
            node.computed = node.computedParent = null;
            spend(4 * NODE_STEPS);
        }
        if (style.display === 'none') return;

        let matrix = context.matrix;
        if (style.transform && !root) matrix = multiply(matrix, transformOf(style, context.viewport));

        const opacity = clamp01(parseNumber(style.opacity, 1));
        if (opacity <= 0) return;

        // missing and recursive references are ignored, and references to other elements (like browsers do)
        const clip = this.reference(style['clip-path']);
        const mask = this.reference(style.mask);
        const clipping = clip && clip.name === 'clipPath' && !this.active.has(clip);
        const masking = mask && mask.name === 'mask' && !this.active.has(mask);

        // (but the root's mask is one of its CSS box in browsers, which hides it then)
        if (root && mask && !masking && mask.name !== 'mask') return;

        // filters: invalid ones disable rendering, ones with primitives that aren't supported are left out
        spendLong(style.filter, 8);
        const filters = style.filter && style.filter !== 'none' ? this.filtersOf(node, style, context.viewport) : null;
        if (filters === 'invalid') return;

        const drawContent = (layer: Layer, contentMatrix = matrix): void => {
            const ctx = { ...context, matrix: contentMatrix, style, layer, depth: context.depth + 1 };

            switch (node.name) {
                case 'svg': return root ? this.renderChildren(node, ctx) : this.renderNestedSvg(node, ctx);
                case 'g': case 'a': return this.renderChildren(node, ctx);
                case 'switch': {
                    spend(16 * node.children.length);
                    const first = node.children.find(child => child.svg && SWITCHABLE.has(child.name) && this.passesConditions(child));
                    if (first) this.renderNode(first, ctx);
                    return;
                }
                case 'use': return this.renderUse(node, ctx);
                case 'image': return this.renderImage(node, ctx);
                case 'text': return this.renderText(node, ctx);
                default: {
                    const path = shapePath(node, ctx.viewport, parseNumber(style['font-size'], 16));
                    if (!path) return;
                    this.paintPath(path, node, ctx);
                }
            }
        };
        const draw = filters && filters.length ? (layer: Layer): void => this.filtered(filters, matrix, layer, drawContent) : (layer: Layer): void => drawContent(layer);

        const blend = style['mix-blend-mode'] && BLEND_MODES.has(style['mix-blend-mode']) ? style['mix-blend-mode'] : 'normal';
        if (opacity >= 1 && !clipping && !masking && blend === 'normal' && style.isolation !== 'isolate') return draw(context.layer);

        // render into a separate (isolated) layer, then composite with opacity, clip path, mask and blend mode
        const layer = context.layer.another();
        draw(layer);

        // (clip paths and masks are rendered where the layer is painted only)
        const area = layer.painted();
        let alpha: Float32Array | null = null;
        if (clipping) alpha = this.clipMask(clip, node, matrix, context, area);
        if (masking) {
            const values = this.maskValues(mask, node, matrix, context, area);
            if (alpha) for (let i = 0; i < alpha.length; i++) alpha[i] *= values[i];
            else alpha = values;
        }

        context.layer.composite(layer, opacity, alpha && { ...area, data: alpha }, blend);
        layer.release();
    }

    // renders into a layer clipped to a rectangle in user space (viewports of nested svg and symbol elements)
    clipped(ctx: Context, x: number, y: number, width: number, height: number, draw: (layer: Layer) => void): void {
        const { layer: outer } = ctx;
        const coverage = rasterize([transformPoints([x, y, x + width, y, x + width, y + height, x, y + height], ctx.matrix)], false, outer.width, outer.height, outer.window);
        // (one beside the image is drawn into nothing: an image in it that can't be read is an error like elsewhere)
        const layer = outer.another(coverage ?? NOTHING);
        draw(layer);
        outer.composite(layer, 1, coverage);
        layer.release();
    }

    renderNestedSvg(node: XNode, ctx: Context): void {
        const { viewport } = ctx;
        const x = parseLength(node.attrs.x, viewport, 16, 'x');
        const y = parseLength(node.attrs.y, viewport, 16, 'y');
        const width = node.attrs.width === undefined ? viewport.width : parseLength(node.attrs.width, viewport, 16, 'x');
        const height = node.attrs.height === undefined ? viewport.height : parseLength(node.attrs.height, viewport, 16, 'y');
        if (!(width > 0) || !(height > 0)) return;

        const viewBox = parseViewBox(node.attrs.viewBox);
        let matrix = multiply(ctx.matrix, [1, 0, 0, 1, x, y]);
        if (viewBox) matrix = multiply(matrix, viewBoxTransform(viewBox, width, height, node.attrs.preserveAspectRatio));

        const inner = { ...ctx, matrix, viewport: viewBox ? { width: viewBox[2], height: viewBox[3] } : { width, height } };
        if (contentOverflows(node)) return this.renderChildren(node, inner);
        this.clipped(ctx, x, y, width, height, layer => this.renderChildren(node, { ...inner, layer }));
    }

    renderUse(node: XNode, ctx: Context): void {
        const target = this.reference(this.href(node));
        if (!target || ctx.depth > 24) return;

        // a use must not reference one of its ancestors
        if (contains(target, node)) return;

        const x = parseLength(node.attrs.x, ctx.viewport, 16, 'x');
        const y = parseLength(node.attrs.y, ctx.viewport, 16, 'y');
        const matrix = multiply(ctx.matrix, [1, 0, 0, 1, x, y]);
        // (its bounding box is that of its content, in its coordinates)
        let content: Matrix = target.attrs.transform ? originTransform(target.attrs.transform, lowerKeywords('transform-origin', target.attrs['transform-origin'] ?? ''), ctx.viewport) : [1, 0, 0, 1, 0, 0];
        const contextElement: ContextElement = { style: ctx.style as Style, matrix, viewport: ctx.viewport, bbox: () => this.groupBoundingBox(target, ctx.viewport, content), outer: ctx.contextElement };

        if (target.name === 'symbol' || target.name === 'svg') {
            const style = this.computeStyle(target, ctx.style);
            if (style.display === 'none') return;

            const width = node.attrs.width !== undefined ? parseLength(node.attrs.width, ctx.viewport, 16, 'x')
                : target.attrs.width !== undefined ? parseLength(target.attrs.width, ctx.viewport, 16, 'x') : ctx.viewport.width;
            const height = node.attrs.height !== undefined ? parseLength(node.attrs.height, ctx.viewport, 16, 'y')
                : target.attrs.height !== undefined ? parseLength(target.attrs.height, ctx.viewport, 16, 'y') : ctx.viewport.height;
            if (!(width > 0) || !(height > 0)) return;

            const viewBox = parseViewBox(target.attrs.viewBox);
            let outer = matrix;
            if (target.name === 'svg') outer = multiply(outer, [1, 0, 0, 1, parseLength(target.attrs.x, ctx.viewport, 16, 'x'), parseLength(target.attrs.y, ctx.viewport, 16, 'y')]);
            const inner = viewBox ? multiply(outer, viewBoxTransform(viewBox, width, height, target.attrs.preserveAspectRatio)) : outer;
            const inverse = invert(matrix);
            if (inverse) content = multiply(inverse, inner);

            const opacity = clamp01(parseNumber(style.opacity, 1));
            const innerContext = { ...ctx, matrix: inner, style, viewport: viewBox ? { width: viewBox[2], height: viewBox[3] } : { width, height }, instanced: true, contextElement };
            const draw = (layer: Layer): void => contentOverflows(target)
                ? this.renderChildren(target, { ...innerContext, layer })
                : this.clipped({ ...ctx, matrix: outer, layer }, 0, 0, width, height, inner => this.renderChildren(target, { ...innerContext, layer: inner }));

            if (opacity >= 1) return draw(ctx.layer);
            const layer = ctx.layer.another();
            draw(layer);
            ctx.layer.composite(layer, opacity, null);
            layer.release();
            return;
        }

        // render the referenced element as if it were a child of the use element
        const computed = target.computed, computedParent = target.computedParent;
        target.computed = null;
        this.renderNode(target, { ...ctx, matrix, instanced: true, contextElement });
        target.computed = computed;
        target.computedParent = computedParent;
    }

    // the fonts for text: embedded ones first, they win for their families
    get fonts(): FontFace[] {
        return this.embedded.length ? [...this.embedded, ...this.given] : this.given;
    }

    // the layout of a text element (kept for its computed style, viewport and scale); null without fonts or anything to
    // show
    textOf(node: XNode, style: Style, viewport: Viewport, scale = 1): TextOutput<Style> | null {
        const cached = this.texts.get(node);
        if (cached && cached.style === style && cached.width === viewport.width && cached.height === viewport.height && cached.scale === scale) return cached.layout;
        let layout: TextOutput<Style> | null = null;
        const fonts = this.fonts;
        if (fonts.length) {
            try {
                layout = layOutText(this.textInput(node, style, viewport, scale), fonts, this.given[0] ?? fonts[0]);
            } catch (err) {
                // (damaged fonts: the text isn't shown, unless the damage is in the caller's fonts, an error like in
                // renderText: the text is laid out with only those to tell)
                // (a LimitError of the render's budgets, a textPath's for one, ends the render: it was taken for damage
                // and only hid the text, to be laid out again for each copy)
                if (!(err instanceof RangeError) || err instanceof LimitError) throw err;
                if (this.given.length && this.givenFontsFail(node, style, viewport, scale)) throw damaged(err);
            }
        }
        if (layout) for (const span of layout.spans) glyphPaths.add(span.glyphs);
        this.texts.set(node, { style, width: viewport.width, height: viewport.height, scale, layout });
        return layout;
    }

    // whether laying out a text with only the caller's fonts runs into damage in them
    private givenFontsFail(node: XNode, style: Style, viewport: Viewport, scale: number): boolean {
        if (!this.embedded.length) return true;
        try {
            layOutText(this.textInput(node, style, viewport, scale), this.given);
            return false;
        } catch (err) {
            return err instanceof RangeError && !(err instanceof LimitError);
        }
    }

    // a text element as usvg reads it (crates/usvg/src/parser/text.rs and svgtree/text.rs): its characters with
    // xml:space processed, their positions and rotations, and the chunks and spans they make
    textInput(text: XNode, textStyle: Style, viewport: Viewport, scale: number): TextInput<Style> {
        interface Item { node: XNode, style: Style, parent: Item | null, children: Array<Item | Leaf> }
        interface Leaf { text: string, item: Item, preserve: boolean, depth: number }
        const leaves: Leaf[] = [];
        const preserveOf = (node: XNode, inherited: boolean): boolean => node.attrs['xml:space'] === undefined ? inherited : node.attrs['xml:space'] === 'preserve';
        // (newlines and tabs become spaces, runs of spaces collapse unless preserved)
        const trim = (value: string, preserve: boolean): string => {
            value = value.replace(/[\r\n\t]/g, ' ');
            return preserve ? value : value.replace(/ {2,}/g, ' ');
        };
        const allText = (node: XNode): string => (spend(4 + node.text.length), node.content) ? node.content.map(c => typeof c === 'string' ? c : allText(c)).join('')
            : node.text + node.children.map(allText).join('');

        spend(text.depth);
        // (a text is laid out again for each copy of it, with new styles, which takes longer than reading it once)
        const again = this.texts.has(text), perItem = again ? 6 * NODE_STEPS : NODE_STEPS, perCharacter = again ? 256 : 16;
        let preserve = false;
        for (let p: XNode | undefined = text; p; p = p.parent) if (p.attrs['xml:space'] !== undefined) {
            preserve = p.attrs['xml:space'] === 'preserve';
            break;
        }
        const build = (node: XNode, style: Style, parent: Item | null, preserve: boolean, depth: number): Item => {
            spend(perItem);
            const item: Item = { node, style, parent, children: [] };
            for (const child of node.content ?? []) {
                if (typeof child === 'string') {
                    const leaf = { text: trim(child, preserve), item, preserve, depth };
                    item.children.push(leaf);
                    leaves.push(leaf);
                    continue;
                }
                const name = child.name === 'a' ? 'tspan' : child.name;
                if (!child.svg || !['tspan', 'tref', 'textPath'].includes(name) || (name === 'textPath' && node !== text)) continue;
                const childPreserve = preserveOf(child, preserve);
                const childItem = name === 'tref' ? { node: child, style: this.computeStyle(child, style), parent: item, children: [] as Array<Item | Leaf> }
                    : build(child, this.computeStyle(child, style), item, childPreserve, depth + 1);
                if (name === 'tref') {
                    const target = this.reference(this.href(child));
                    const value = target && target.svg && SVG_ELEMENTS.has(target.name) ? allText(target) : '';
                    if (value) {
                        const leaf = { text: trim(value, childPreserve), item: childItem, preserve: childPreserve, depth: depth + 1 };
                        childItem.children.push(leaf);
                        leaves.push(leaf);
                    }
                }
                item.children.push(childItem);
            }
            return item;
        };
        const root = build(text, textStyle, null, preserve, 0);

        // spaces at the ends, and between the text nodes, like usvg (which mimics Chrome)
        const dropFirst = (leaf: Leaf): void => { if (leaf.text[0] === ' ') leaf.text = leaf.text.slice(1); };
        const dropLast = (leaf: Leaf): void => { if (leaf.text.endsWith(' ')) leaf.text = leaf.text.slice(0, -1); };
        if (leaves.length === 1) {
            const leaf = leaves[0];
            if (!leaf.preserve) {
                if (leaf.text === ' ') leaf.text = '';
                else {
                    dropFirst(leaf);
                    dropLast(leaf);
                }
            }
        } else {
            let lastNonEmpty: Leaf | null = null;
            for (let i = 0; i < leaves.length - 1; i++) {
                let a = leaves[i];
                const b = leaves[i + 1], depthA = leaves[i].depth, depthB = b.depth;
                if (!a.text && lastNonEmpty) a = lastNonEmpty;
                const c1 = a.text[0], c2 = a.text[a.text.length - 1], c3 = b.text[0], c4 = b.text[b.text.length - 1];
                if (depthA < depthB) {
                    if (c3 === ' ' && !b.preserve) dropFirst(b);
                } else if (c2 === ' ' && c2 === c3) {
                    if (!a.preserve && !b.preserve) dropLast(a);
                    else if (a.preserve && !b.preserve) dropFirst(b);
                }
                const first = i === 0, last = i === leaves.length - 2;
                if (first && c1 === ' ' && !a.preserve && a.text) dropFirst(a);
                else if (last && c4 === ' ' && b.text && !b.preserve) dropLast(b);
                if (last && c2 === ' ' && a.text && !b.text) dropLast(a);
                if (a.text.trim()) lastNonEmpty = a;
            }
        }

        // characters (code points) per leaf and item
        const codepoints = new Map<Leaf, number[]>();
        for (const leaf of leaves) {
            spend(perCharacter * leaf.text.length);
            codepoints.set(leaf, Array.from(leaf.text, c => c.codePointAt(0) as number));
        }
        const counts = new Map<Item, number>();
        const count = (item: Item): number => {
            let n = counts.get(item);
            if (n === undefined) counts.set(item, n = item.children.reduce((n, c) => n + ('text' in c ? (codepoints.get(c) as number[]).length : count(c)), 0));
            return n;
        };
        const total = count(root);
        const fontSizeOf = (item: Item): number => parseFloat(item.style['font-size'] as string);

        // x, y, dx and dy of text and tspan elements for their characters (later ones override), rotate of all
        const xs = new Array<number | null>(total).fill(null), ys = new Array<number | null>(total).fill(null);
        const dx = new Array<number>(total).fill(0), dy = new Array<number>(total).fill(0), rotations = new Array<number>(total).fill(0);
        const lengths = (value: string | undefined, axis: 'x' | 'y', item: Item): number[] | null =>
            (spendLong(value), value) === undefined ? null : value.split(/[\s,]+/).filter(Boolean).map(v => parseLength(v, viewport, fontSizeOf(item), axis));
        let offset = 0, lastAngle = 0;
        const positions = (item: Item): void => {
            const chars = count(item), name = item.node.name;
            if (name === 'text' || name === 'tspan' || name === 'tref' || name === 'a') {
                for (const [list, value, axis] of [[xs, item.node.attrs.x, 'x'], [ys, item.node.attrs.y, 'y'], [dx, item.node.attrs.dx, 'x'], [dy, item.node.attrs.dy, 'y']] as const) {
                    const parsed = lengths(value, axis, item);
                    if (parsed) for (let i = 0; i < Math.min(parsed.length, chars); i++) (list as Array<number | null>)[offset + i] = parsed[i];
                }
            }
            // (a list of numbers, ignored if anything else is in it)
            const rotate = item.node.attrs.rotate?.trim();
            if (rotate !== undefined && rotate.split(/[\s,]+/).filter(Boolean).every(v => NUMBER_OR_PERCENTAGE.test(v) && !v.endsWith('%'))) {
                const angles = parseNumberList(rotate);
                for (let i = 0; i < chars; i++) {
                    if (i < angles.length) lastAngle = angles[i];
                    rotations[offset + i] = lastAngle;
                }
            }
            for (const child of item.children) {
                if ('text' in child) offset += (codepoints.get(child) as number[]).length;
                else positions(child);
            }
        };
        positions(root);

        // the chunks: new ones at absolute positions, and for text paths
        const chunks: ChunkInput<Style>[] = [];
        let chars = 0, split = false, flow: { path: PathCommand[], startOffset: number } | null = null;
        const visible = (item: Item): boolean => item.style.display !== 'none' && this.passesConditions(item.node);
        const decoration = (item: Item, kind: string): Style | null => {
            const has = (style: Style): boolean => (style['text-decoration'] ?? '').split(/\s+/).includes(kind);
            let found = false;
            for (let p: Item | null = item; p; p = p.parent) if (has(p.style)) found = true;
            for (let n = text.parent; !found && n && n.name !== '#root'; n = n.parent) if (has(this.styleOf(n))) found = true;
            if (!found) return null;
            for (let p: Item | null = item; p; p = p.parent) if (has(p.style) || p.node === text) return p.style;
            return textStyle;
        };
        const span = (item: Item, start: number, end: number): SpanInput<Style> => {
            const style = item.style, fontSize = fontSizeOf(item);
            // (the span's ancestors are looked at for their shifts and decorations)
            spend(NODE_STEPS + 16 * item.node.depth);
            const shifts: Array<number | 'sub' | 'super'> = [];
            for (let p: Item | null = item; p && p.node !== text; p = p.parent) {
                const value = p.style['baseline-shift']?.trim();
                if (value === undefined) continue;
                if (value === 'sub' || value === 'super') shifts.push(value);
                else if (/%$/.test(value)) shifts.push(fontSizeOf(p) * parseFloat(value) / 100);
                else if (LENGTH.test(value)) shifts.push(parseLength(value, viewport, fontSizeOf(p), 'y'));
                else shifts.push(0);
            }
            let dominant = style['dominant-baseline'] as string;
            if (dominant === 'no-change') dominant = (item.parent ? item.parent.style['dominant-baseline'] : 'auto') as string;
            const textLength = item.node.attrs.textLength !== undefined && LENGTH.test(item.node.attrs.textLength.trim())
                ? parseLength(item.node.attrs.textLength, viewport, fontSize, 'x') : null;
            const spacing = (value: string | undefined): number => !value || value === 'normal' ? 0 : parseLength(value, viewport, fontSize, 'x');
            const stretch = ({ 'ultra-condensed': 1, 'extra-condensed': 2, condensed: 3, narrower: 3, 'semi-condensed': 4, 'semi-expanded': 6, expanded: 7,
                wider: 7, 'extra-expanded': 8, 'ultra-expanded': 9 } as Record<string, number>)[style['font-stretch'] as string] ?? 5;
            const fontStyle = style['font-style'] === 'italic' || style['font-style'] === 'oblique' ? style['font-style'] as FontStyle : 'normal';
            return {
                start, end, paint: style, visible: style.visibility === 'visible',
                font: {
                    families: parseFontFamilies(style['font-family'] ?? ''), weight: Number(style['font-weight']), style: fontStyle, stretch,
                    variations: parseVariationSettings(style['font-variation-settings'] ?? ''), opticalSizing: style['font-optical-sizing'] !== 'none',
                },
                fontSize, smallCaps: style['font-variant'] === 'small-caps',
                kerning: !(style.kerning !== undefined && style.kerning !== 'auto' && parseLength(style.kerning, viewport, fontSize, 'x') === 0) && style['font-kerning'] !== 'none',
                letterSpacing: spacing(style['letter-spacing']), wordSpacing: spacing(style['word-spacing']),
                textLength: textLength !== null && textLength >= 0 ? textLength : null, spacingAndGlyphs: item.node.attrs.lengthAdjust === 'spacingAndGlyphs',
                dominantBaseline: dominant as Baseline, alignmentBaseline: (style['alignment-baseline'] ?? 'auto') as Baseline,
                baselineShift: shifts.every(v => v === 0) ? [] : shifts,
                underline: decoration(item, 'underline'), overline: decoration(item, 'overline'), lineThrough: decoration(item, 'line-through'),
            };
        };
        const collect = (item: Item): void => {
            for (const child of item.children) {
                if (!('text' in child)) {
                    if (child.node.name === 'textPath') {
                        const resolved = this.textPathOf(child.node, viewport, fontSizeOf(child));
                        if (!resolved) {
                            chars += count(child);
                            continue;
                        }
                        flow = resolved;
                        split = true;
                    }
                    collect(child);
                    flow = null;
                    if (child.node.name === 'textPath') split = true;
                    continue;
                }
                const cps = codepoints.get(child) as number[];
                if (!visible(item) || !(fontSizeOf(item) > 0)) {
                    chars += cps.length;
                    continue;
                }
                let current: SpanInput<Style> | null = null;
                for (const cp of cps) {
                    let chunk = chunks[chunks.length - 1];
                    if (xs[chars] !== null || ys[chars] !== null || split || !chunk) {
                        chunk = { x: xs[chars], y: ys[chars], anchor: (item.style['text-anchor'] ?? 'start') as 'start' | 'middle' | 'end', codepoints: [], offset: chars, spans: [], path: flow };
                        chunks.push(chunk);
                        current = null;
                    }
                    split = false;
                    if (!current) chunk.spans.push(current = span(item, chunk.codepoints.length, chunk.codepoints.length));
                    chunk.codepoints.push(cp);
                    current.end++;
                    chars++;
                }
            }
        };
        collect(root);

        const mode = textStyle['writing-mode'];
        return { chunks, dx, dy, rotate: rotations, vertical: mode === 'tb' || mode === 'tb-rl' || mode === 'vertical-rl' || mode === 'vertical-lr', scale, charge: commands => chargePoints(GLYPH_COMMAND_POINTS * commands) };
    }

    // a textPath's path (the shape it references, with its transform) and its start offset
    textPathOf(node: XNode, viewport: Viewport, fontSize: number): { path: PathCommand[], startOffset: number } | null {
        const target = this.reference(this.href(node));
        const raw = target ? shapePath(target, viewport, fontSize) : null;
        if (!target || !raw || !raw.length) return null;
        // (the text is placed along the path, measured for each copy drawn through <use>: a command takes about the time
        // of flattening 16 points, measuring its length to place the glyphs)
        chargePoints(16 * raw.length);
        const m = target.attrs.transform ? originTransform(target.attrs.transform, target.attrs['transform-origin'], viewport) : null;
        const path = m ? raw.map(c => [c[0], ...transformPoints(c.slice(1) as number[], m)] as PathCommand) : raw;
        const offset = (node.attrs.startOffset ?? '').trim();
        const startOffset = /%$/.test(offset) ? pathLength(path) * parseFloat(offset) / 100 : parseLength(offset || '0', viewport, fontSize, 'x');
        return { path, startOffset: Number.isFinite(startOffset) ? startOffset : 0 };
    }

    // draws a text element's spans: their over- and underlines, glyphs, then line-throughs, painted with the bounding
    // box of the text
    renderText(node: XNode, ctx: Context): void {
        // (the scale in the document, like usvg's)
        const m = ctx.matrix, layout = this.textOf(node, ctx.style as Style, ctx.viewport, Math.sqrt(Math.hypot(m[0], m[1]) * Math.hypot(m[2], m[3])) / this.outputScale);
        if (!layout) return;
        const crisp = (ctx.style as Style)['text-rendering'] === 'optimizespeed';
        const paint = (path: PathCommand[], style: Style, order: string | undefined): void => {
            const textStyle: Style = { ...style, 'fill-rule': 'nonzero', 'paint-order': order, 'marker-start': 'none', 'marker-mid': 'none', 'marker-end': 'none', 'shape-rendering': crisp ? 'crispedges' : 'auto', visibility: 'visible' };
            this.paintPath(path, node, { ...ctx, style: textStyle }, layout.bbox);
        };
        for (const span of layout.spans) {
            if (!span.visible) continue;
            for (const d of span.before) paint(d.path, d.paint, 'normal');
            if (span.glyphs.length) paint(span.glyphs, span.paint, span.paint['paint-order']);
            for (const glyph of span.colors) {
                try {
                    this.renderColorGlyph(glyph, span.paint, node, ctx, paint);
                } catch (err) {
                    // (damaged fonts: the glyph isn't shown, like text that can't be laid out; one of the caller's
                    // fonts throws, like in renderText)
                    if (!(err instanceof RangeError) || err instanceof LimitError) throw err;
                    if (this.given.includes(glyph.face)) throw damaged(err);
                }
            }
            for (const d of span.after) paint(d.path, d.paint, 'normal');
        }
    }

    // a color glyph: COLR version 0 layers as outlines in their colors (the text color is the fill, if it's a color),
    // version 1 paints and bitmaps as images, SVG glyphs as their documents' elements
    renderColorGlyph(g: SpanOutput<Style>['colors'][number], style: Style, node: XNode, ctx: Context, paint: (path: PathCommand[], style: Style, order: string) => void): void {
        const font = g.face.font, tables = colorTablesOf(font);
        const m = multiply(ctx.matrix, g.matrix);
        const fill = parseColor(style.fill === 'currentcolor' ? style.color : style.fill) ?? [0, 0, 0, 1];
        const foreground = (Math.round(fill[0] * 255) << 24 | Math.round(fill[1] * 255) << 16 | Math.round(fill[2] * 255) << 8 | Math.round(fill[3] * 255)) >>> 0;
        const hex = (color: number): string => '#' + color.toString(16).padStart(8, '0');
        const image = (raster: RasterImage, matrix: Matrix): void => drawRaster(ctx.layer, raster, matrix, 2);

        if (g.kind === 'layers') {
            for (const layer of tables.layers?.(g.glyph) ?? []) {
                const path: PathCommand[] = [], outline = font.outline(layer.glyph);
                chargeFont(LAYER_WORK + 8 * outline.length);
                placeOutline(path, outline, g.matrix);
                paint(path, { ...style, fill: hex(layer.color ?? foreground), 'fill-opacity': '1', stroke: 'none' }, 'normal');
            }
        } else if (g.kind === 'paint' && tables.paints) {
            const s = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
            if (!(s > 0)) return;
            const bitmap = paintGlyphRaster(font, tables.paints, g.glyph, s, foreground);
            if (!bitmap) return;
            image(bitmap.image, multiply(m, [1 / s, 0, 0, -1 / s, bitmap.left / s, bitmap.top / s]));
        } else if (g.kind === 'bitmap') {
            // (from the strike for the size in pixels)
            const s = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
            const bitmap = tables.bitmaps(Math.round(s * font.unitsPerEm))?.(g.glyph) ?? tables.bitmaps(g.fontSize)?.(g.glyph);
            if (!bitmap) return;
            const decoded = decodedBitmap(bitmap.png);
            if (!decoded) return;
            const k = font.unitsPerEm / bitmap.ppem;
            let left = bitmap.left * k, top = bitmap.top * k;
            // sbix bitmaps are shifted by the outline's lower left corner, or (without one) down like macOS seems to
            // (like usvg)
            if (font.tables.sbix && !font.tables.CBDT) {
                let xMin = Infinity, yMin = Infinity;
                const outline = font.outline(g.glyph);
                chargeFont(4 * outline.length);
                for (const c of outline) for (let i = 1; i + 1 < c.length; i += 2) {
                    xMin = Math.min(xMin, c[i] as number);
                    yMin = Math.min(yMin, c[i + 1] as number);
                }
                if (!Number.isFinite(xMin)) xMin = yMin = 0;
                left -= xMin;
                top += Math.abs(yMin) < 1e-3 ? -0.128 * font.unitsPerEm : yMin;
            }
            image(decoded, multiply(m, [k, 0, 0, -k, left, top]));
        } else if (g.kind === 'svg') {
            const doc = this.glyphDocument(font, tables.svg?.(g.glyph) ?? null);
            // (y down, in font units; context-fill and context-stroke are the text's)
            doc?.renderElement(`glyph${g.glyph}`, multiply(m, [1, 0, 0, -1, 0, 0]), ctx.layer, ctx.depth + 1,
                { style, matrix: ctx.matrix, viewport: ctx.viewport, bbox: () => this.textOf(node, ctx.style as Style, ctx.viewport)?.bbox ?? null });
        }
    }

    // the document of an SVG glyph, parsed once
    glyphDocument(font: Font, data: Uint8Array | null): Document | null {
        if (!data) return null;
        let documents = glyphDocuments.get(font);
        if (!documents) glyphDocuments.set(font, documents = new Map<number, Document | null>());
        if (!documents.has(data.byteOffset)) {
            let doc: Document | null = null;
            try {
                const root = parseXML(svgText(data), true).children.find(n => n.name === 'svg' && n.svg);
                if (root) doc = new Document(root, true);
            } catch (err) {
                if (err instanceof LimitError) throw err;
                doc = null;
            }
            documents.set(data.byteOffset, doc);
        }
        const doc = documents.get(data.byteOffset) ?? null;
        if (doc) {
            doc.images = this.images;
            doc.budget = this.budget;
        }
        return doc;
    }

    // renders the element with an id (like an SVG glyph) with a matrix, styled by its ancestors
    renderElement(id: string, matrix: Matrix, layer: Layer, depth: number, contextElement?: ContextElement): void {
        const node = this.ids.get(id);
        if (!node || depth > 32) return;
        const style = node.parent && node.parent.name !== '#root' ? this.styleOf(node.parent) : null;
        const { width, height } = documentSize(this.root);
        const ctx = { matrix, style, viewport: { width, height }, layer, depth, instanced: true, contextElement };
        // (an svg element is drawn like a group: glyphs aren't clipped to a viewport)
        if (node.name === 'svg') this.renderChildren(node, { ...ctx, style: this.computeStyle(node, style) });
        else this.renderNode(node, ctx);
    }

    // the outlines of a text element, for clip paths
    textOutlines(node: XNode, style: Style, viewport: Viewport): PathCommand[] | null {
        const layout = this.textOf(node, style, viewport);
        if (!layout) return null;
        const path: PathCommand[] = [];
        // (loops, not spreads: long text has more commands than a call takes arguments)
        for (const span of layout.spans) if (span.visible) for (const part of [...span.before, { path: span.glyphs }, ...span.after]) for (const command of part.path) path.push(command);
        glyphPaths.add(path);
        return path.length ? path : null;
    }

    // an image: decoded rasters (by their href, from render()'s caller) or SVGs in data URIs, fitted into its rectangle
    // like resvg's (crates/usvg/src/parser/image.rs); other references (files, URLs) aren't loaded
    renderImage(node: XNode, ctx: Context): void {
        const style = ctx.style as Style;
        if (style.visibility !== 'visible') return;
        const image = this.imageOf(node, ctx.viewport);
        if (!image) return;
        const { raster, nested, intrinsic, x, y, width, height } = image;

        const aspect = node.attrs.preserveAspectRatio || 'xMidYMid meet';
        const matrix = multiply(ctx.matrix, multiply([1, 0, 0, 1, x, y], viewBoxTransform([0, 0, intrinsic.width, intrinsic.height], width, height, aspect)));
        const draw = (layer: Layer): void => {
            if (nested) {
                nested.document.images = this.images;
                nested.document.budget = this.budget;
                nested.document.given = this.given;
                nested.document.renderRoot(matrix, layer, ctx.depth + 1, true);
                return;
            }
            const rendering = style['image-rendering'];
            drawRaster(layer, raster as RasterImage, matrix, /^(optimizespeed|crisp-edges|pixelated)$/.test(rendering || '') ? 0 : rendering === 'smooth' ? 1 : 2);
        };

        // (slice overflows the rectangle, it's clipped to it)
        if (/\bslice\s*$/.test(aspect)) this.clipped(ctx, x, y, width, height, draw);
        else draw(ctx.layer);
    }

    // an image element's content (a decoded raster or a nested SVG) and its rectangle; an image that can't be drawn
    // (broken, too large, or a reference that isn't given) throws, unless it's only measured (`draws` false: then it
    // has no rectangle)
    imageOf(node: XNode, viewport: Viewport, draws = true): { raster?: RasterImage, nested: NestedSvg | null, intrinsic: { width: number, height: number }, x: number, y: number, width: number, height: number } | null {
        const href = this.href(node)?.trim();
        if (!href) return null;
        if (href.length > 1024) spend(href.length >> 6);
        const decoded = this.images.get(href);
        let embedded: NestedSvg | ImageError | null | undefined = null;
        if (!decoded) {
            if (!this.nested.has(href)) this.nested.set(href, nestedSvg(href));
            embedded = this.nested.get(href);
        }
        const broken = decoded && 'error' in decoded ? decoded : embedded && 'error' in embedded ? embedded : null;
        if (broken) {
            if (draws) throw broken.error;
            return null;
        }
        const raster = decoded as RasterImage | undefined, nested = embedded as NestedSvg | null;
        if (!raster && !nested) return null;
        const intrinsic = raster || (nested as NestedSvg);

        const given = (name: string): boolean => node.attrs[name] !== undefined && node.attrs[name].trim() !== 'auto';
        const x = parseLength(node.attrs.x, viewport, 16, 'x'), y = parseLength(node.attrs.y, viewport, 16, 'y');
        let width = given('width') ? parseLength(node.attrs.width, viewport, 16, 'x') : intrinsic.width;
        let height = given('height') ? parseLength(node.attrs.height, viewport, 16, 'y') : intrinsic.height;
        if (given('width') && !given('height')) height = intrinsic.height * width / intrinsic.width;
        else if (given('height') && !given('width')) width = intrinsic.width * height / intrinsic.height;
        if (!(width > 0) || !(height > 0)) return null;
        return { raster, nested, intrinsic, x, y, width, height };
    }

    // renders the document's root with a matrix mapping its size (as an image) to device pixels
    renderRoot(matrix: Matrix, layer: Layer, depth: number, instanced = false): void {
        const { root } = this;
        this.outputScale = Math.sqrt(Math.hypot(matrix[0], matrix[1]) * Math.hypot(matrix[2], matrix[3])) || 1;
        const viewBox = parseViewBox(root.attrs.viewBox);
        const { width, height } = documentSize(root);
        let matrix0 = matrix;
        const rootStyle = this.computeStyle(root, null);
        // (the root's transform wraps the viewBox mapping, it turns around the center of the viewport by default)
        if (rootStyle.transform) matrix0 = multiply(matrix0, transformOf(rootStyle, { width, height }, '50% 50%'));
        if (viewBox) matrix0 = multiply(matrix0, viewBoxTransform(viewBox, width, height, root.attrs.preserveAspectRatio));
        const viewport = viewBox ? { width: viewBox[2], height: viewBox[3] } : { width, height };

        // the root's background color covers its viewBox (like resvg's)
        const background = parseColor(rootStyle['background-color']);
        if (background && background[3] > 0) {
            const [x, y, w, h] = viewBox || [0, 0, width, height];
            const coverage = rasterize([transformPoints([x, y, x + w, y, x + w, y + h, x, y + h], matrix0)], false, layer.width, layer.height, layer.window);
            if (coverage) layer.fill(coverage, solidPaint(background));
        }
        this.renderNode(root, { matrix: matrix0, style: null, viewport, layer, depth, instanced }, true);
    }

    // paints a shape's fill, stroke and markers
    paintPath(path: PathCommand[], node: XNode, ctx: Context, box?: BBox | null): void {
        const { matrix } = ctx;
        const style = ctx.style as Style;
        if (style.visibility === 'hidden' || style.visibility === 'collapse') return;

        const scale = Math.sqrt(Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2])) || 1e-9;
        const tolerance = 0.1 / scale;
        const subpaths = flatten(path, tolerance);
        // (text is painted with the bounding box of its text element)
        const bbox = box === undefined ? boundingBox(subpaths) : box;

        for (const part of paintOrder(style['paint-order'])) {
            if (part === 'fill') this.paintFill(subpaths, bbox, node, ctx);
            else if (part === 'stroke') this.paintStroke(subpaths, bbox, tolerance, node, ctx);
            else if (style.visibility === 'visible') this.renderMarkers(path, bbox, node, ctx);
        }
    }

    paintFill(subpaths: Subpath[], bbox: BBox | null, node: XNode, ctx: Context): void {
        const { matrix, layer } = ctx;
        const style = ctx.style as Style;
        const fill = node.name === 'line' ? null : this.paint(style.fill, style, bbox, matrix, style['fill-opacity'], ctx);
        if (!fill) return;
        const polygons = subpaths.map(points => transformPoints(points.points, matrix));
        const coverage = rasterize(polygons, style['fill-rule'] === 'evenodd', layer.width, layer.height, layer.window);
        if (coverage) layer.fill(crisp(coverage, style), fill);
    }

    paintStroke(subpaths: Subpath[], bbox: BBox | null, tolerance: number, node: XNode, ctx: Context): void {
        const { matrix, layer } = ctx;
        const style = ctx.style as Style;
        const stroke = this.paint(style.stroke, style, bbox, matrix, style['stroke-opacity'], ctx);
        const strokeWidth = parseLength(style['stroke-width'], ctx.viewport, 16, 'diagonal');
        if (!stroke || !(strokeWidth > 0)) return;

        const lines = subpaths;
        const fontSize = parseNumber(style['font-size'], 16);
        const pattern = parseDashArray(style['stroke-dasharray'], ctx.viewport, fontSize);
        const dashScale = pattern ? pathLengthScale(node, subpaths) : 1;
        const dashes = pattern && dashScale !== 1 ? pattern.map(d => d * dashScale) : pattern;
        const dashOffset = dashes ? parseLength(style['stroke-dashoffset'], ctx.viewport, fontSize, 'diagonal') * dashScale : 0;
        const miterLimit = Math.max(1, parseNumber(style['stroke-miterlimit'], 4));
        // (an infinite pattern strokes the path solid)
        if (dashes && dashes.every(Number.isFinite) && Number.isFinite(dashOffset)) {
            // dashes whose stroke can't reach the layer are left out (their polygons would be anyway, see rasterize):
            // the stroke reaches past a dash's points by half its width, at most the miter limit times that at a
            // join, scaled by the matrix (its Frobenius norm is at least how much it stretches)
            const reach = strokeWidth / 2 * Math.max(miterLimit, Math.SQRT2) * Math.hypot(matrix[0], matrix[1], matrix[2], matrix[3]) + 1;
            const visible = (points: number[]): boolean => {
                let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
                for (let i = 0; i < points.length; i += 2) {
                    const x = matrix[0] * points[i] + matrix[2] * points[i + 1] + matrix[4], y = matrix[1] * points[i] + matrix[3] * points[i + 1] + matrix[5];
                    x0 = Math.min(x0, x);
                    x1 = Math.max(x1, x);
                    y0 = Math.min(y0, y);
                    y1 = Math.max(y1, y);
                }
                return !(x1 + reach <= 0 || x0 - reach >= layer.width || y1 + reach <= 0 || y0 - reach >= layer.height);
            };
            // stroked and rasterized a batch of dashes at a time, their coverage added up: dashes don't overlap (but at
            // sharp turns of wide strokes), so it's the same, and a million dashes don't take a gigabyte at once
            const generated = dash(subpaths, dashes, dashOffset, visible);
            let total: Coverage | null = null;
            for (let batch = take(generated, DASH_BATCH); batch.length; batch = take(generated, DASH_BATCH)) {
                const coverage = this.strokeCoverage(batch, strokeWidth, miterLimit, tolerance, ctx);
                if (!coverage) continue;
                if (batch.length < DASH_BATCH && !total) {
                    total = coverage;
                    break;
                }
                total ??= { x0: 0, y0: 0, w: layer.width, h: layer.height, data: new Float32Array(layer.width * layer.height) };
                for (let y = 0; y < coverage.h; y++)
                    for (let x = 0, o = y * coverage.w, t = (coverage.y0 + y) * total.w + coverage.x0; x < coverage.w; x++)
                        total.data[t + x] = Math.min(1, total.data[t + x] + coverage.data[o + x]);
            }
            if (total) layer.fill(crisp(total, style), stroke);
            return;
        }

        const coverage = this.strokeCoverage(lines, strokeWidth, miterLimit, tolerance, ctx);
        if (coverage) layer.fill(crisp(coverage, style), stroke);
    }

    // the coverage of the stroke of lines
    strokeCoverage(lines: Subpath[], strokeWidth: number, miterLimit: number, tolerance: number, ctx: Context): Coverage | null {
        const style = ctx.style as Style;
        const polygons = strokePolygons(lines, strokeWidth / 2, style['stroke-linecap'], style['stroke-linejoin'],
            miterLimit, tolerance).map(points => transformPoints(points, ctx.matrix));
        return rasterize(polygons, false, ctx.layer.width, ctx.layer.height, ctx.layer.window);
    }

    // draws the markers of a shape (like usvg's markers, crates/usvg/src/parser/marker.rs)
    renderMarkers(path: PathCommand[], bbox: BBox | null, node: XNode, ctx: Context): void {
        const style = ctx.style as Style;
        if (node.clipped) return;
        const kinds = ['marker-start', 'marker-mid', 'marker-end'] as const;
        if (kinds.every(kind => !style[kind] || style[kind] === 'none')) return;
        const segments = markerSegments(path);
        if (segments.length < 2) return;

        for (let k = 0; k < 3; k++) {
            const marker = this.reference(style[kinds[k]]);
            if (!marker || marker.name !== 'marker' || this.active.has(marker)) continue;

            const units = marker.attrs.markerUnits === 'userSpaceOnUse' ? 1 : parseLength(style['stroke-width'], ctx.viewport, 16, 'diagonal');
            if (!(units > 0)) continue;
            const length = (name: string, axis: 'x' | 'y', fallback: number): number =>
                marker.attrs[name] === undefined ? fallback : parseLength(marker.attrs[name], ctx.viewport, 16, axis);
            const refX = length('refX', 'x', 0), refY = length('refY', 'y', 0);
            const width = length('markerWidth', 'x', 3), height = length('markerHeight', 'y', 3);
            if (!(width > 0) || !(height > 0)) continue;

            const viewBox = parseViewBox(marker.attrs.viewBox);
            const viewBoxMatrix = viewBox ? viewBoxTransform(viewBox, width, height, marker.attrs.preserveAspectRatio) : [1, 0, 0, 1, 0, 0];
            const sx = Math.hypot(viewBoxMatrix[0], viewBoxMatrix[1]), sy = Math.hypot(viewBoxMatrix[2], viewBoxMatrix[3]);
            // the clip (unless overflow is visible): the marker's size in the viewBox's coordinates
            const inverse = invert(viewBoxMatrix);
            if (!inverse) continue;
            const clip = contentOverflows(marker) ? null
                : transformPoints([0, 0, width, height], inverse);

            const orient = (marker.attrs.orient || '').trim();
            const fixed = orient === 'auto' || orient === 'auto-start-reverse' ? null : parseAngle(orient);
            const markerStyle = this.styleOf(marker);
            const contextElement = { style, matrix: ctx.matrix, viewport: ctx.viewport, bbox: () => bbox, outer: ctx.contextElement };

            const draw = (x: number, y: number, index: number): void => {
                let angle = fixed ?? vertexAngle(segments, index);
                if (orient === 'auto-start-reverse' && index === 0) angle = (angle + 180) % 360;
                let matrix = multiply(ctx.matrix, [1, 0, 0, 1, x, y]);
                if (angle) {
                    const r = angle * Math.PI / 180, cos = Math.cos(r), sin = Math.sin(r);
                    matrix = multiply(matrix, [cos, sin, -sin, cos, 0, 0]);
                }
                matrix = multiply(matrix, [sx * units, 0, 0, sy * units, -refX * sx * units, -refY * sy * units]);

                // (a marker is rendered at every vertex: its elements count like those of <use> references, and the
                // markers themselves too, each a render of its own)
                if (++this.budget.markers > MAX_MARKERS) throw new LimitError(`SVG too complex: more than ${MAX_MARKERS} markers`);
                const inner = { ...ctx, matrix, style: markerStyle, depth: ctx.depth + 1, viewport: viewBox ? { width: viewBox[2], height: viewBox[3] } : ctx.viewport, contextElement, instanced: true };
                this.active.add(marker);
                this.indirect(0, () => {
                    if (!clip) this.renderChildren(marker, inner);
                    else this.clipped(inner, Math.min(clip[0], clip[2]), Math.min(clip[1], clip[3]), Math.abs(clip[2] - clip[0]), Math.abs(clip[3] - clip[1]),
                        layer => this.renderChildren(marker, { ...inner, layer }));
                });
                this.active.delete(marker);
            };

            if (k === 0) {
                if (segments[0].type === 'M') draw(segments[0].x, segments[0].y, 0);
            } else if (k === 1) {
                for (let i = 1; i < segments.length - 1; i++)
                    if (segments[i].type !== 'Z') draw(segments[i].x, segments[i].y, i);
            } else {
                const i = segments.length - 1, last = segments[i];
                if (last.type === 'L' || last.type === 'C') draw(last.x, last.y, i);
                else if (last.type === 'Z') {
                    const start = subpathStart(segments, i);
                    draw(start.x, start.y, i);
                }
            }
        }
    }

    // returns a paint function (x, y) => [r, g, b, a] in device pixels, or null for no paint
    paint(value: string | undefined, style: Style, bbox: BBox | null, matrix: Matrix, opacityValue: string | undefined, ctx: Context): Paint | null {
        if (!value || value === 'none') return null;
        // (context paints are painted in the context element's coordinates, with its bounding box)
        if (value === 'context-fill' || value === 'context-stroke') {
            const element = ctx.contextElement;
            if (!element) return null;
            return this.paint(element.style[value === 'context-fill' ? 'fill' : 'stroke'], element.style, element.bbox(), element.matrix, opacityValue,
                { ...ctx, viewport: element.viewport, contextElement: element.outer });
        }
        const opacity = clamp01(parseNumber(opacityValue, 1));

        spendLong(value);
        let color = value;
        if (/^url\(/.test(value)) {
            const server = this.reference(value);
            const fallback = value.replace(/^\s*url\([^)]*\)\s*/, '');
            if (server && (server.name === 'linearGradient' || server.name === 'radialGradient')) {
                const gradient = this.gradient(server, bbox, matrix, opacity, ctx);
                if (gradient !== undefined || !fallback) return gradient || null;
            }
            if (server && server.name === 'pattern') {
                const pattern = this.pattern(server, bbox, matrix, opacity, ctx);
                if (pattern !== undefined || !fallback) return pattern || null;
            }

            // missing, invalid or unsupported paint servers use the fallback color, if any
            color = fallback;
            if (!color || color === 'none') return null;
        }

        const parsed = parseColor(color === 'currentcolor' ? style.color : color);
        if (!parsed || parsed[3] * opacity <= 0) return null;
        return solidPaint([parsed[0], parsed[1], parsed[2], parsed[3] * opacity]);
    }

    // collects gradient attributes along href chains
    gradientAttributes(node: XNode): Record<string, string> {
        const cached = this.gradients.get(node);
        if (cached) return cached;
        const attrs: Record<string, string> = {};
        const geometry = node.name === 'linearGradient' ? ['x1', 'y1', 'x2', 'y2'] : ['cx', 'cy', 'r', 'fx', 'fy', 'fr'];

        for (let current: XNode | null = node, depth = 0; current && depth < 16; current = this.reference(this.href(current)), depth++) {
            if (current.name !== 'linearGradient' && current.name !== 'radialGradient') break;

            // geometry is only inherited from gradients of the same kind
            const names = current.name === node.name ? [...geometry, 'gradientUnits', 'gradientTransform', 'spreadMethod'] : ['gradientUnits', 'gradientTransform', 'spreadMethod'];
            for (const name of names)
                if (attrs[name] === undefined && current.attrs[name] !== undefined) attrs[name] = current.attrs[name];
            // (the transform turns around the origin of the gradient it comes from)
            if (attrs.gradientTransform === current.attrs.gradientTransform && attrs['transform-origin'] === undefined) attrs['transform-origin'] = this.styleOf(current)['transform-origin'] ?? '';
        }

        this.gradients.set(node, attrs);
        return attrs;
    }

    // the stops of the first gradient along the href chain that has any, null without
    gradientStops(node: XNode): GradientStops | null {
        for (let current: XNode | null = node, depth = 0; current && depth < 16; current = this.reference(this.href(current)), depth++) {
            if (current.name !== 'linearGradient' && current.name !== 'radialGradient') break;
            let found = this.stops.get(current);
            if (!found) {
                const own = current.children.filter(child => child.name === 'stop');
                const list: Stop[] = own.map(stop => {
                    const style = this.styleOf(stop);
                    const offset = clamp01(parseStrictNumber(stop.attrs.offset) || 0);
                    const color = parseColor(style['stop-color'] === 'currentcolor' ? style.color : style['stop-color']) || [0, 0, 0, 1];
                    return { offset, color: [color[0], color[1], color[2], color[3] * clamp01(parseNumber(style['stop-opacity'], 1))] };
                });
                // offsets must be increasing
                for (let i = 1; i < list.length; i++) list[i].offset = Math.max(list[i].offset, list[i - 1].offset);
                this.stops.set(current, found = { list, colors: null });
            }
            if (found.list.length) return found;
        }
        return null;
    }

    gradient(node: XNode, bbox: BBox | null, matrix: Matrix, opacity: number, ctx: Context): Paint | null | undefined {
        const attrs = this.gradientAttributes(node), found = this.gradientStops(node);
        // undefined: invalid gradient, the fallback color is used if there is one
        if (!found) return undefined;
        const stops = found.list;

        if (stops.length === 1) {
            const c = stops[0].color;
            return c[3] * opacity > 0 ? solidPaint([c[0], c[1], c[2], c[3] * opacity]) : null;
        }

        const objectBox = attrs.gradientUnits !== 'userSpaceOnUse';
        // (shapes without a bounding box use the fallback color instead)
        if (objectBox && noArea(bbox)) return undefined;

        const coordinate = (value: string | undefined, fallback: number, axis: 'x' | 'y' | 'diagonal'): number => {
            if (value === undefined) return fallback;
            if (objectBox) return /%\s*$/.test(value) ? parseFloat(value) / 100 : parseNumber(value, fallback);
            return parseLength(value, ctx.viewport, 16, axis);
        };

        let gradientMatrix = matrix;
        if (objectBox && bbox) gradientMatrix = multiply(gradientMatrix, [bbox.width, 0, 0, bbox.height, bbox.x, bbox.y]);
        if (attrs.gradientTransform) gradientMatrix = multiply(gradientMatrix, originTransform(attrs.gradientTransform, attrs['transform-origin'], ctx.viewport));
        const inverse = invert(gradientMatrix);
        if (!inverse) return null;

        const spread = attrs.spreadMethod === 'reflect' ? 1 : attrs.spreadMethod === 'repeat' ? 2 : 0;
        // (kept for the next shape: with the same opacity it's the same function)
        if (found.colors?.opacity !== opacity) {
            spend(4 * stops.length);
            found.colors = { opacity, at: gradientColors(stops, opacity) };
        }
        const color = found.colors.at;
        const spreadColor = !spread ? color : (t: number): Color => {
            if (spread === 2) t -= Math.floor(t);
            else if (spread === 1) {
                t = Math.abs(t) % 2;
                if (t > 1) t = 2 - t;
            }
            return color(t);
        };

        if (node.name === 'linearGradient') {
            const x1 = coordinate(attrs.x1, 0, 'x'), y1 = coordinate(attrs.y1, 0, 'y');
            const x2 = coordinate(attrs.x2, objectBox ? 1 : ctx.viewport.width, 'x'), y2 = coordinate(attrs.y2, 0, 'y');
            const dx = x2 - x1, dy = y2 - y1;
            const length = dx * dx + dy * dy;
            if (length === 0) return this.lastStopPaint(stops, opacity);

            return (px, py) => {
                const x = inverse[0] * px + inverse[2] * py + inverse[4];
                const y = inverse[1] * px + inverse[3] * py + inverse[5];
                return spreadColor(((x - x1) * dx + (y - y1) * dy) / length);
            };
        }

        const cx = coordinate(attrs.cx, objectBox ? 0.5 : ctx.viewport.width / 2, 'x');
        const cy = coordinate(attrs.cy, objectBox ? 0.5 : ctx.viewport.height / 2, 'y');
        const r = coordinate(attrs.r, objectBox ? 0.5 : Math.hypot(ctx.viewport.width, ctx.viewport.height) / Math.SQRT2 / 2, 'diagonal');
        let fx = coordinate(attrs.fx, cx, 'x'), fy = coordinate(attrs.fy, cy, 'y');
        const fr = coordinate(attrs.fr, 0, 'diagonal');
        if (!(r > 0)) return this.lastStopPaint(stops, opacity);

        // keep the focal point inside the end circle
        const fd = Math.hypot(fx - cx, fy - cy);
        if (fd > r * 0.999) {
            fx = cx + (fx - cx) * r * 0.999 / fd;
            fy = cy + (fy - cy) * r * 0.999 / fd;
        }

        const cdx = cx - fx, cdy = cy - fy, dr = r - fr;
        const a = cdx * cdx + cdy * cdy - dr * dr;

        return (px, py) => {
            const x = inverse[0] * px + inverse[2] * py + inverse[4] - fx;
            const y = inverse[1] * px + inverse[3] * py + inverse[5] - fy;
            const b = x * cdx + y * cdy + fr * dr;
            const c = x * x + y * y - fr * fr;
            // solve |p - f - t (c - f)| = fr + t (r - fr) for the largest t with a non-negative radius
            let t;
            if (Math.abs(a) < 1e-9) t = c / (2 * b);
            else {
                const discriminant = b * b - a * c;
                if (discriminant < 0) return TRANSPARENT;
                const root = Math.sqrt(discriminant);
                const t1 = (b + root) / a, t2 = (b - root) / a;
                t = Math.max(t1, t2);
                if (fr + t * dr < 0) t = Math.min(t1, t2);
            }
            if (!isFinite(t) || fr + t * dr < 0) return TRANSPARENT;
            return spreadColor(t);
        };
    }

    lastStopPaint(stops: Stop[], opacity: number): Paint {
        const c = stops[stops.length - 1].color;
        return solidPaint([c[0], c[1], c[2], c[3] * opacity]);
    }

    // collects pattern attributes along href chains, and the first pattern with children
    patternAttributes(node: XNode): { attrs: Record<string, string>, content: XNode | null } {
        const cached = this.patterns.get(node);
        if (cached) return cached;
        const attrs: Record<string, string> = {};
        let content: XNode | null = null;
        const names = ['x', 'y', 'width', 'height', 'patternUnits', 'patternContentUnits', 'patternTransform', 'viewBox', 'preserveAspectRatio'];
        for (let current: XNode | null = node, depth = 0; current && depth < 16 && current.name === 'pattern'; current = this.reference(this.href(current)), depth++) {
            for (const name of names)
                if (attrs[name] === undefined && current.attrs[name] !== undefined) attrs[name] = current.attrs[name];
            if (attrs.patternTransform === current.attrs.patternTransform && attrs['transform-origin'] === undefined) attrs['transform-origin'] = this.styleOf(current)['transform-origin'] ?? '';
            if (!content && current.children.some(child => child.svg)) content = current;
        }
        const read = { attrs, content };
        this.patterns.set(node, read);
        return read;
    }

    // renders one tile of a pattern in device resolution, painted repeating: undefined for an invalid pattern
    pattern(node: XNode, bbox: BBox | null, matrix: Matrix, opacity: number, ctx: Context): Paint | null | undefined {
        if (this.active.has(node)) return null;
        const { attrs, content } = this.patternAttributes(node);
        const objectBox = attrs.patternUnits !== 'userSpaceOnUse';
        const contentBox = attrs.patternContentUnits === 'objectBoundingBox';
        const viewBox = parseViewBox(attrs.viewBox);
        const noBox = noArea(bbox);
        // (shapes without a bounding box use the fallback color instead)
        if (objectBox && noBox) return undefined;
        if (contentBox && !viewBox && noBox) return null;
        const box = bbox || { x: 0, y: 0, width: 0, height: 0 };

        const coordinate = (name: string, axis: 'x' | 'y'): number => {
            const value = attrs[name];
            if (!objectBox) return value === undefined ? 0 : parseLength(value, ctx.viewport, 16, axis);
            const fraction = value === undefined ? 0 : /%\s*$/.test(value) ? parseFloat(value) / 100 : parseNumber(value, 0);
            return axis === 'x' ? box.x + fraction * box.width : box.y + fraction * box.height;
        };
        const tx = coordinate('x', 'x'), ty = coordinate('y', 'y');
        const tw = coordinate('width', 'x') - (objectBox ? box.x : 0), th = coordinate('height', 'y') - (objectBox ? box.y : 0);
        if (!(tw > 0) || !(th > 0) || !content) return null;

        // (a patternTransform that can't be inverted is ignored, like resvg does)
        let patternMatrix = matrix, rotated = matrix[1] !== 0 || matrix[2] !== 0;
        if (attrs.patternTransform) {
            const transform = originTransform(attrs.patternTransform, attrs['transform-origin'], ctx.viewport), transformed = multiply(patternMatrix, transform);
            if (invert(transformed)) {
                patternMatrix = transformed;
                rotated ||= transform[1] !== 0 || transform[2] !== 0;
            }
        }
        const inverse = invert(patternMatrix);
        if (!inverse) return null;

        // the tile in device resolution, its size rounded like resvg's (lower for tiles of more than 4096 x 1024 pixels)
        let sx = Math.hypot(patternMatrix[0], patternMatrix[1]), sy = Math.hypot(patternMatrix[2], patternMatrix[3]);
        const reduce = Math.min(1, Math.sqrt(MAX_TILE / (tw * sx * th * sy)));
        sx *= reduce;
        sy *= reduce;
        const width = Math.max(1, Math.round(tw * sx)), height = Math.max(1, Math.round(th * sy));

        let contentMatrix = [sx, 0, 0, sy, 0, 0];
        if (viewBox) contentMatrix = multiply(contentMatrix, viewBoxTransform(viewBox, tw, th, attrs.preserveAspectRatio));
        else if (contentBox) contentMatrix = multiply(contentMatrix, [box.width, 0, 0, box.height, 0, 0]);

        const tile = Layer.whole(width, height);
        this.active.add(node);
        this.indirect(width * height, () => this.renderChildren(content, { ...ctx, matrix: contentMatrix, style: this.styleOf(content), layer: tile, depth: ctx.depth + 1,
            viewport: viewBox ? { width: viewBox[2], height: viewBox[3] } : ctx.viewport }));
        this.active.delete(node);
        // (the paint samples the tile while the shape it fills is drawn, right after: at most MAX_TILE pixels)
        tile.release(false);
        if (tile.x1 <= tile.x0) return null;

        // the repeated tile sampled like resvg's: the nearest pixel where the tile is only translated, else bicubic (a
        // rotation and its inverse still filter: tiny-skia's single precision doesn't cancel them exactly)
        const translated = !rotated && patternMatrix[0] > 0 && patternMatrix[3] > 0;
        return sampler(tile.data, width, height, multiply([sx, 0, 0, sy, -tx * sx, -ty * sy], inverse), true, translated ? 0 : 2, opacity);
    }

    // renders an element through its filters (like resvg's layers: in a layer covering the filter regions, scaled like
    // the element but not rotated or skewed, which is applied when it's drawn)
    filtered(filters: Filter[], matrix: Matrix, target: Layer, draw: (layer: Layer, matrix: Matrix) => void): void {
        const sx = Math.hypot(matrix[0], matrix[1]), sy = Math.hypot(matrix[2], matrix[3]);
        if (!(sx > 0) || !(sy > 0)) return;
        const rest = [matrix[0] / sx, matrix[1] / sx, matrix[2] / sy, matrix[3] / sy, 0, 0];
        const restInverse = invert(rest);
        if (!restInverse) return;
        const scaled = multiply(restInverse, matrix);

        // the layer: the filter regions' bounds in whole pixels, within a margin of the canvas (the regions clip)
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const { rect } of filters) {
            const p = transformPoints([rect.x, rect.y, rect.x + rect.width, rect.y, rect.x + rect.width, rect.y + rect.height, rect.x, rect.y + rect.height], scaled);
            for (let i = 0; i < 8; i += 2) {
                x0 = Math.min(x0, p[i]);
                x1 = Math.max(x1, p[i]);
                y0 = Math.min(y0, p[i + 1]);
                y1 = Math.max(y1, p[i + 1]);
            }
        }
        const canvas = transformPoints([0, 0, target.width, 0, target.width, target.height, 0, target.height], restInverse);
        const cx0 = Math.min(canvas[0], canvas[2], canvas[4], canvas[6]) - 2 * target.width, cy0 = Math.min(canvas[1], canvas[3], canvas[5], canvas[7]) - 2 * target.height;
        const cx1 = Math.max(canvas[0], canvas[2], canvas[4], canvas[6]) + 2 * target.width, cy1 = Math.max(canvas[1], canvas[3], canvas[5], canvas[7]) + 2 * target.height;
        let lx = Math.floor(x0), ly = Math.floor(y0);
        let lw = Math.max(1, Math.ceil(x1 - x0)), lh = Math.max(1, Math.ceil(y1 - y0));
        const left = Math.max(lx, Math.floor(cx0)), top = Math.max(ly, Math.floor(cy0));
        lw = Math.min(lx + lw, Math.ceil(cx1)) - left;
        lh = Math.min(ly + lh, Math.ceil(cy1)) - top;
        lx = left;
        ly = top;
        // (the region's layer counts against maxLayerPixels like the others)
        if (lw <= 0 || lh <= 0) return;

        const shifted = multiply([1, 0, 0, 1, -lx, -ly], scaled);
        const layer = Layer.whole(lw, lh);
        draw(layer, shifted);
        const pixmap = layer.toPixmap();
        layer.release();
        for (const filter of filters) applyFilter(filter, shifted, pixmap, filterBudget);
        const result = Layer.fromPixmap(pixmap);
        if (result.x1 <= result.x0) return result.release();

        if (rest[0] === 1 && rest[1] === 0 && rest[2] === 0 && rest[3] === 1) {
            target.blit(result, lx, ly);
            return result.release();
        }
        // (rotated or skewed: drawn through the rest of the matrix, interpolated bilinearly)
        const place = multiply(rest, [1, 0, 0, 1, lx, ly]);
        const inverse = invert(place);
        const coverage = inverse && rasterize([transformPoints([0, 0, lw, 0, lw, lh, 0, lh], place)], false, target.width, target.height, target.window);
        if (coverage) target.fill(coverage, sampler(result.data, lw, lh, inverse, false, 1, 1));
        result.release();
    }

    // an element's filters (url references and filter functions), like usvg's: 'invalid' if it's not to be rendered
    // (only invalid filters), null if they can't be applied (primitives that aren't supported)
    filtersOf(node: XNode, style: Style, viewport: Viewport): Filter[] | 'invalid' | null {
        const value = (style.filter || '').trim();
        const items = functionList(value);
        // (a list that doesn't parse is ignored)
        if (!items) return [];
        const bbox = this.objectBoundingBox(node, viewport);
        const filters: Filter[] = [];
        let invalid = false;
        for (const item of items) {
            if (/^url\(/i.test(item)) {
                // (references to missing and other elements are ignored, like in browsers)
                const target = this.reference(item);
                if (!target || target.name !== 'filter') continue;
                const filter = this.filterOf(target, bbox, viewport);
                if (filter === 'invalid') invalid = true;
                else if (filter === null) return null;
                else filters.push(filter);
                continue;
            }
            const filter = this.filterFunction(item, style, bbox, viewport);
            if (filter === 'invalid') return [];
            if (filter) filters.push(filter);
        }
        return !filters.length && invalid ? 'invalid' : filters;
    }

    // the bounding box of an element in its user space: its shape, image or descendants
    objectBoundingBox(node: XNode, viewport: Viewport): BBox | null {
        const path = shapePath(node, viewport, 16);
        const box = path ? boundingBox(flatten(path, 0.1)) : this.groupBoundingBox(node, viewport);
        return box && box.width > 0 && box.height > 0 ? box : null;
    }

    filterOf(node: XNode, bbox: BBox | null, viewport: Viewport): Filter | 'invalid' | null {
        // (the filter's attributes can come from the filters it references)
        const attribute = (name: string): string | undefined => {
            for (let current: XNode | null = node, depth = 0; current && current.name === 'filter' && depth < 16; current = this.reference(this.href(current)), depth++)
                if (current.attrs[name] !== undefined) return current.attrs[name];
            return undefined;
        };
        const objectBox = attribute('filterUnits') !== 'userSpaceOnUse';
        const primitiveBox = attribute('primitiveUnits') === 'objectBoundingBox';
        const length = (n: XNode, name: string, axis: 'x' | 'y', box: boolean): number | null => {
            const v = n === node ? attribute(name) : n.attrs[name];
            if (v === undefined) return null;
            if (box) return /%\s*$/.test(v) ? parseFloat(v) / 100 : parseNumber(v, NaN);
            return parseLength(v, viewport, 16, axis);
        };
        let rect = {
            x: length(node, 'x', 'x', objectBox) ?? (objectBox ? -0.1 : -0.1 * viewport.width),
            y: length(node, 'y', 'y', objectBox) ?? (objectBox ? -0.1 : -0.1 * viewport.height),
            width: length(node, 'width', 'x', objectBox) ?? (objectBox ? 1.2 : 1.2 * viewport.width),
            height: length(node, 'height', 'y', objectBox) ?? (objectBox ? 1.2 : 1.2 * viewport.height)
        };
        if (!(rect.width > 0) || !(rect.height > 0)) return 'invalid';
        if (objectBox) {
            if (!bbox) return 'invalid';
            rect = { x: bbox.x + rect.x * bbox.width, y: bbox.y + rect.y * bbox.height, width: rect.width * bbox.width, height: rect.height * bbox.height };
        }

        // the primitives: of the first filter along the href chain that has any
        let holder: XNode | null = null;
        for (let current: XNode | null = node, depth = 0; current && depth < 16; current = this.reference(this.href(current)), depth++) {
            if (current.name !== 'filter') return 'invalid';
            if (!current.children[0]?.svg) spend(current.children.length);
            if (current.children.some(child => child.svg)) {
                holder = current;
                break;
            }
        }
        if (!holder) return 'invalid';
        if (primitiveBox && !bbox) return 'invalid';
        const scale = primitiveBox && bbox ? [bbox.width, bbox.height] : [1, 1];

        const primitives: Primitive[] = [];
        // (the primitives are read once for all the elements using the filter, unless they are relative to the element)
        let read = primitiveBox ? undefined : this.filters.get(holder);
        if (!read) {
            read = { list: [], names: new Set(), results: new Set(), index: 1 };
            if (!primitiveBox) this.filters.set(holder, read);
        }
        const { list, names, results } = read;
        for (let n = 0; n < holder.children.length; n++) {
            const child = holder.children[n];
            spend(32);
            if (!child.svg) continue;
            // the subregion
            const fx = length(child, 'x', 'x', primitiveBox), fy = length(child, 'y', 'y', primitiveBox);
            const fw = length(child, 'width', 'x', primitiveBox), fh = length(child, 'height', 'y', primitiveBox);
            let region: { x: number, y: number, width: number, height: number };
            if ((child.name === 'feFlood' || child.name === 'feImage') && primitiveBox && bbox) {
                region = { x: bbox.x + (fx ?? 0) * bbox.width, y: bbox.y + (fy ?? 0) * bbox.height, width: (fw ?? 1) * bbox.width, height: (fh ?? 1) * bbox.height };
            } else if (primitiveBox) {
                // (fractions of the filter region, like usvg)
                region = { x: rect.x + (fx ?? 0) * rect.width, y: rect.y + (fy ?? 0) * rect.height, width: (fw ?? 1) * rect.width, height: (fh ?? 1) * rect.height };
            } else region = { x: fx ?? rect.x, y: fy ?? rect.y, width: fw ?? rect.width, height: fh ?? rect.height };
            if (!(region.width > 0) || !(region.height > 0)) break;

            let own = list[n];
            // (an feImage is fitted into its subregion)
            const kind = own && child.name !== 'feImage' ? own.kind : this.primitiveKind(child, scale, primitives, region, viewport, results);
            if (kind === null) return null;
            if (!own) {
                let result = child.attrs.result;
                if (kind && result !== undefined) {
                    names.add(result);
                    read.index++;
                } else if (kind) {
                    do result = `result${read.index++}`; while (names.has(result));
                }
                if (kind) results.add(result);
                own = list[n] = { kind, result };
            }
            if (!kind) continue;
            const { result } = own;
            const interpolation = this.styleOf(child)['color-interpolation-filters'];
            primitives.push({ rect: region, linear: interpolation !== 'srgb', result, kind });
        }
        return primitives.length ? { rect, primitives } : 'invalid';
    }

    // a filter primitive: undefined to skip it (unknown elements), null if it isn't supported
    primitiveKind(node: XNode, scale: number[], primitives: Primitive[], region: BBox, viewport: Viewport, results: Set<string>): Kind | null | undefined {
        spend(NODE_STEPS + 8 * node.children.length);
        const input = (name: string): Input => {
            const value = node.attrs[name]?.trim();
            const previous = primitives.length ? { result: primitives[primitives.length - 1].result } : 'SourceGraphic' as const;
            if (value === undefined) return previous;
            if (value === 'SourceGraphic' || value === 'SourceAlpha') return value;
            if (/^(BackgroundImage|BackgroundAlpha|FillPaint|StrokePaint)$/.test(value)) return 'SourceGraphic';
            return results.has(value) ? { result: value } : previous;
        };
        const number = (name: string, fallback: number): number => parsePlainNumber(node.attrs[name]) ?? fallback;
        const deviation = (fallback: string): [number, number] => {
            const list = parseNumberList(node.attrs.stdDeviation ?? fallback);
            const [x, y] = list.length === 1 ? [list[0], list[0]] : list.length === 2 ? list : [0, 0];
            return [Math.max(0, x * scale[0]) || 0, Math.max(0, y * scale[1]) || 0];
        };
        const flood = (): { color: number[], opacity: number } => {
            const style = this.styleOf(node);
            const c = parseColor(style['flood-color'] === 'currentcolor' ? style.color : style['flood-color']) || [0, 0, 0, 1];
            return { color: [Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255)], opacity: c[3] * clamp01(parseNumber(style['flood-opacity'], 1)) };
        };

        switch (node.name) {
            case 'feGaussianBlur': {
                const [sx, sy] = deviation('0 0');
                return { type: 'blur', input: input('in'), sx, sy };
            }
            case 'feOffset':
                return { type: 'offset', input: input('in'), dx: number('dx', 0) * scale[0], dy: number('dy', 0) * scale[1] };
            case 'feFlood':
                return { type: 'flood', ...flood() };
            case 'feComposite': {
                const operator = /^(in|out|atop|xor|lighter|arithmetic)$/.test(node.attrs.operator?.trim() || '') ? node.attrs.operator.trim() : 'over';
                return { type: 'composite', operator, k: ['k1', 'k2', 'k3', 'k4'].map(k => number(k, 0)), input: input('in'), input2: input('in2') };
            }
            case 'feMerge':
                return { type: 'merge', inputs: node.children.filter(child => child.svg).map(child => this.mergeInput(child, primitives, results)) };
            case 'feDropShadow': {
                const [sx, sy] = deviation('2 2');
                return { type: 'dropShadow', input: input('in'), dx: number('dx', 2) * scale[0], dy: number('dy', 2) * scale[1], sx, sy, ...flood() };
            }
            case 'feColorMatrix':
                return { type: 'colorMatrix', input: input('in'), matrix: colorMatrixOf(node) };
            case 'feComponentTransfer': {
                const functions: Transfer[] = [null, null, null, null];
                for (const child of node.children) {
                    const k = ['feFuncR', 'feFuncG', 'feFuncB', 'feFuncA'].indexOf(child.name);
                    if (k >= 0 && child.svg) functions[k] = transferOf(child, functions[k]);
                }
                return { type: 'componentTransfer', input: input('in'), functions };
            }
            case 'feTile':
                return { type: 'tile', input: input('in') };
            case 'feConvolveMatrix': {
                // (invalid ones give a transparent image)
                const convolution = convolutionOf(node);
                return convolution ? { type: 'convolve', input: input('in'), ...convolution } : { type: 'flood', color: [0, 0, 0], opacity: 0 };
            }
            case 'feBlend': {
                const mode = node.attrs.mode?.trim() || 'normal';
                return { type: 'blend', mode: BLEND_MODES.has(mode) && mode !== 'plus-lighter' ? mode : 'normal', input: input('in'), input2: input('in2') };
            }
            case 'feMorphology': {
                let rx = scale[0], ry = scale[1];
                const list = node.attrs.radius === undefined ? null : parseStrictNumberList(node.attrs.radius);
                if (list) {
                    let [x, y] = list.length === 2 ? list : list.length === 1 ? [list[0], list[0]] : [0, 0];
                    if (x === 0 && y === 0) x = y = 1;
                    // (one radius of 0 becomes 1, like in Chrome and Safari)
                    if (x === 0) x = 1;
                    if (y === 0) y = 1;
                    if (x >= 0 && y >= 0) {
                        rx = x * scale[0];
                        ry = y * scale[1];
                    }
                }
                return { type: 'morphology', dilate: node.attrs.operator?.trim() === 'dilate', rx, ry, input: input('in') };
            }
            case 'feTurbulence': {
                const list = node.attrs.baseFrequency === undefined ? null : parseStrictNumberList(node.attrs.baseFrequency);
                let [fx, fy] = list && list.length === 2 ? list : list && list.length === 1 ? [list[0], list[0]] : [0, 0];
                if (!(fx >= 0 && fy >= 0)) fx = fy = 0;
                // (an octave adds half the noise of the one before it: after 24 they're below what the output can hold, and
                // the cost grows with each)
                const octaves = Math.min(MAX_OCTAVES, Math.max(0, number('numOctaves', 1)));
                return { type: 'turbulence', fx, fy, octaves: Math.round(octaves), seed: Math.trunc(number('seed', 0)), stitch: node.attrs.stitchTiles?.trim() === 'stitch',
                    fractal: node.attrs.type?.trim() === 'fractalNoise' };
            }
            case 'feDiffuseLighting': case 'feSpecularLighting': {
                // (without a light source, or a specular exponent out of range, they're transparent)
                const transparent: Kind = { type: 'flood', color: [0, 0, 0], opacity: 0 };
                const source = node.children.find(child => child.svg && /^fe(Distant|Point|Spot)Light$/.test(child.name));
                const specular = node.name === 'feSpecularLighting', exponent = number('specularExponent', 1);
                if (!source || (specular && !(exponent >= 1 && exponent <= 128))) return transparent;
                const at = (name: string): number => parsePlainNumber(source.attrs[name]) ?? 0;
                let light: Light;
                if (source.name === 'feDistantLight') light = { type: 'distant', azimuth: at('azimuth'), elevation: at('elevation') };
                else if (source.name === 'fePointLight') light = { type: 'point', x: at('x'), y: at('y'), z: at('z') };
                else {
                    const e = parsePlainNumber(source.attrs.specularExponent);
                    light = { type: 'spot', x: at('x'), y: at('y'), z: at('z'), atX: at('pointsAtX'), atY: at('pointsAtY'), atZ: at('pointsAtZ'),
                        exponent: e !== null && e > 0 ? e : 1, cone: parsePlainNumber(source.attrs.limitingConeAngle) };
                }
                const style = this.styleOf(node), value = style['lighting-color'];
                const c = (value === 'currentcolor' ? parseColor(style.color) : parseColor(value)) || [1, 1, 1, 1];
                return { type: 'lighting', specular, input: input('in'), surfaceScale: number('surfaceScale', 1),
                    constant: number(specular ? 'specularConstant' : 'diffuseConstant', 1), exponent, color: [Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255)], light };
            }
            case 'feImage':
                return this.feImage(node, region, viewport);
            case 'feDisplacementMap': {
                // (R, G or B, else A)
                const channel = (name: string): number => {
                    const index = ['R', 'G', 'B'].indexOf(node.attrs[name]?.trim() ?? '');
                    return index < 0 ? 3 : index;
                };
                return { type: 'displacement', input: input('in'), input2: input('in2'), scale: number('scale', 0) * (scale[0] + scale[1]) / 2,
                    xChannel: channel('xChannelSelector'), yChannel: channel('yChannelSelector') };
            }
            default:
                return undefined;
        }
    }

    // feImage: a referenced element or an image (fitted into the subregion), drawn by the renderer (transparent if it's
    // missing or leads back to itself)
    feImage(node: XNode, region: BBox, viewport: Viewport): Kind | null {
        const href = this.href(node)?.trim();
        const target = href && href.startsWith('#') ? this.reference(href) : null;
        const transparent: Kind = { type: 'flood', color: [0, 0, 0], opacity: 0 };
        if (!href) return transparent;
        // (a cycle left: the filter isn't applied)
        if (this.active.has(node)) return null;
        if (href.startsWith('#') && (!target || !SWITCHABLE.has(target.name) && target.name !== 'g')) return transparent;
        const image = target ? null : newNode('image', { href, x: '0', y: '0', width: String(region.width), height: String(region.height), preserveAspectRatio: node.attrs.preserveAspectRatio || 'xMidYMid meet' }, true);
        if (image) image.parent = node.parent;
        if (image && !this.imageOf(image, viewport)) return transparent;
        return {
            type: 'image',
            draw: (matrix, width, height) => {
                const layer = Layer.whole(width, height);
                this.active.add(node);
                const parentStyle = (target || node).parent && ((target || node).parent as XNode).name !== '#root' ? this.styleOf((target || node).parent as XNode) : null;
                const ctx: Context = { matrix, style: parentStyle, viewport, layer, depth: 16 };
                this.indirect(width * height, () => {
                    if (target) this.renderNode(target, ctx);
                    else this.renderImage(image as XNode, { ...ctx, style: this.computeStyle(image as XNode, this.styleOf(node)) });
                });
                this.active.delete(node);
                const pixmap = layer.toPixmap();
                layer.release();
                return pixmap;
            }
        };
    }

    mergeInput(node: XNode, primitives: Primitive[], results: Set<string>): Input {
        const value = node.attrs.in?.trim();
        const previous = primitives.length ? { result: primitives[primitives.length - 1].result } : 'SourceGraphic' as const;
        if (value === undefined) return previous;
        if (value === 'SourceGraphic' || value === 'SourceAlpha') return value;
        if (/^(BackgroundImage|BackgroundAlpha|FillPaint|StrokePaint)$/.test(value)) return 'SourceGraphic';
        return results.has(value) ? { result: value } : previous;
    }

    // a filter function as a filter of one primitive, like usvg's ('invalid' drops the whole list, null skips it)
    filterFunction(item: string, style: Style, bbox: BBox | null, viewport: Viewport): Filter | 'invalid' | null {
        const open = item.indexOf('('), name = item.slice(0, open), args = item.slice(open + 1, -1).trim();
        const amount = (fallback: number): number | null => {
            if (!args) return fallback;
            const v = /%$/.test(args) ? parseStrictNumber(args.slice(0, -1)) : parseStrictNumber(args);
            if (v === null || v < 0) return null;
            return /%$/.test(args) ? v / 100 : v;
        };
        // (lengths, not percentages, relative to the element's font size)
        const fontSize = parseNumber(style['font-size'], 16);
        const length = (v: string): number => /%$/.test(v) || !LENGTH.test(v) ? NaN : parseLength(v, viewport, fontSize, 'x');
        let kind: Kind;
        if (name === 'blur') {
            const d = args ? length(args) : 0;
            if (!(d >= 0)) return 'invalid';
            kind = { type: 'blur', input: 'SourceGraphic', sx: d, sy: d };
        } else if (name === 'drop-shadow') {
            // (commas only separate the components of a color)
            if (args.replace(/\([^()]*\)/g, '').includes(',')) return 'invalid';
            const parts = args.match(/(?:[^\s()]|\([^()]*\))+|[()]/g) || [];
            const lengths: number[] = [];
            let color = null;
            for (const part of parts) {
                const c = part === 'currentcolor' ? parseColor(style.color) : parseColor(part);
                if (c && !c.some(isNaN)) color = c;
                else lengths.push(length(part));
            }
            if (lengths.length < 2 || lengths.length > 3 || lengths.some(l => !isFinite(l))) return 'invalid';
            const c = color || parseColor(style.color) || [0, 0, 0, 1];
            kind = { type: 'dropShadow', input: 'SourceGraphic', dx: lengths[0], dy: lengths[1], sx: Math.max(0, lengths[2] || 0), sy: Math.max(0, lengths[2] || 0),
                color: [Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255)], opacity: c[3] };
        } else if (name === 'hue-rotate') {
            const angle = args ? parseAngleStrict(args) : 0;
            if (angle === null) return 'invalid';
            kind = { type: 'colorMatrix', input: 'SourceGraphic', matrix: { type: 'hueRotate', angle } };
        } else {
            const a = amount(1);
            if (a === null) return 'invalid';
            const one = Math.min(a, 1), inv = 1 - one;
            switch (name) {
                case 'grayscale':
                    kind = { type: 'colorMatrix', input: 'SourceGraphic', matrix: { type: 'matrix', values: [0.2126 + 0.7874 * inv, 0.7152 - 0.7152 * inv, 0.0722 - 0.0722 * inv, 0, 0,
                        0.2126 - 0.2126 * inv, 0.7152 + 0.2848 * inv, 0.0722 - 0.0722 * inv, 0, 0, 0.2126 - 0.2126 * inv, 0.7152 - 0.7152 * inv, 0.0722 + 0.9278 * inv, 0, 0,
                        0, 0, 0, 1, 0] } };
                    break;
                case 'sepia':
                    kind = { type: 'colorMatrix', input: 'SourceGraphic', matrix: { type: 'matrix', values: [0.393 + 0.607 * inv, 0.769 - 0.769 * inv, 0.189 - 0.189 * inv, 0, 0,
                        0.349 - 0.349 * inv, 0.686 + 0.314 * inv, 0.168 - 0.168 * inv, 0, 0, 0.272 - 0.272 * inv, 0.534 - 0.534 * inv, 0.131 + 0.869 * inv, 0, 0,
                        0, 0, 0, 1, 0] } };
                    break;
                case 'saturate':
                    kind = { type: 'colorMatrix', input: 'SourceGraphic', matrix: { type: 'saturate', value: a } };
                    break;
                case 'invert': {
                    const table: Transfer = { type: 'table', values: [one, 1 - one] };
                    kind = { type: 'componentTransfer', input: 'SourceGraphic', functions: [table, table, table, null] };
                    break;
                }
                case 'opacity':
                    kind = { type: 'componentTransfer', input: 'SourceGraphic', functions: [null, null, null, { type: 'table', values: [0, one] }] };
                    break;
                case 'brightness': {
                    const linear: Transfer = { type: 'linear', slope: a, intercept: 0 };
                    kind = { type: 'componentTransfer', input: 'SourceGraphic', functions: [linear, linear, linear, null] };
                    break;
                }
                case 'contrast': {
                    const linear: Transfer = { type: 'linear', slope: a, intercept: -0.5 * a + 0.5 };
                    kind = { type: 'componentTransfer', input: 'SourceGraphic', functions: [linear, linear, linear, null] };
                    break;
                }
                default:
                    return 'invalid';
            }
        }
        // (no filter region: a large one around the bounding box)
        if (!bbox) return null;
        const f = kind.type === 'dropShadow' || kind.type === 'blur' ? [-0.5, 2] : [-0.1, 1.2];
        const rect = { x: bbox.x + f[0] * bbox.width, y: bbox.y + f[0] * bbox.height, width: f[1] * bbox.width, height: f[1] * bbox.height };
        return { rect, primitives: [{ rect, linear: false, result: 'result', kind }] };
    }

    /** runs the render of a mask, clip path, pattern tile, marker or filter image; the ones inside another one count against the budget of nested ones */
    indirect<T>(pixels: number, render: () => T): T {
        const budget = this.budget;
        if (budget.nesting > 0 && (budget.nested += Math.max(pixels, MIN_NESTED)) > MAX_NESTED)
            throw new LimitError('SVG too complex: too many masks, clip paths, patterns, markers or filter images inside each other');
        budget.nesting++;
        try {
            return render();
        } finally {
            budget.nesting--;
        }
    }

    // renders a clipPath into a coverage mask
    clipMask(clip: XNode, node: XNode, matrix: Matrix, context: Context, area: Area): Float32Array {
        return this.indirect(area.w * area.h, () => this.clipMaskOf(clip, node, matrix, context, area));
    }

    clipMaskOf(clip: XNode, node: XNode, matrix: Matrix, context: Context, area: Area): Float32Array {
        const { width, height } = context.layer;
        const alpha = new Float32Array(area.w * area.h);
        const style = this.styleOf(clip);
        this.active.add(clip);

        let clipMatrix = matrix;
        if (style.transform) clipMatrix = multiply(clipMatrix, transformOf(style, context.viewport));
        if (clip.attrs.clipPathUnits === 'objectBoundingBox') {
            const path = shapePath(node, context.viewport, 16);
            const bbox = path ? boundingBox(flatten(path, 0.1)) : this.groupBoundingBox(node, context.viewport);
            if (!bbox || noArea(bbox)) return alpha;
            clipMatrix = multiply(clipMatrix, [bbox.width, 0, 0, bbox.height, bbox.x, bbox.y]);
        }

        for (const child of clip.children) {
            spend(NODE_STEPS);
            if (UNSUPPORTED.has(child.name) && child.name !== 'text') continue;
            const childStyle = this.computeStyle(child, style);
            if (childStyle.display === 'none' || childStyle.visibility === 'hidden') continue;

            let childMatrix = clipMatrix;
            if (childStyle.transform) childMatrix = multiply(childMatrix, transformOf(childStyle, context.viewport));

            let shape = child;
            if (child.name === 'use') {
                spend(8 * NODE_STEPS);
                const target = this.reference(this.href(child));
                if (!target || !GEOMETRY.has(target.name)) continue;
                childMatrix = multiply(childMatrix, [1, 0, 0, 1, parseLength(child.attrs.x, context.viewport, 16, 'x'), parseLength(child.attrs.y, context.viewport, 16, 'y')]);
                const targetStyle = this.computeStyle(target, childStyle);
                if (targetStyle.transform) childMatrix = multiply(childMatrix, transformOf(targetStyle, context.viewport));
                shape = target;
            }

            // (text is filled nonzero)
            const text = shape.name === 'text';
            const path = text ? this.textOutlines(shape, childStyle, context.viewport) : shapePath(shape, context.viewport, 16);
            if (!path) continue;

            const scale = Math.sqrt(Math.abs(childMatrix[0] * childMatrix[3] - childMatrix[1] * childMatrix[2])) || 1e-9;
            const polygons = flatten(path, 0.1 / scale).map(points => transformPoints(points.points, childMatrix));
            const coverage = rasterize(polygons, !text && this.computeStyle(shape, childStyle)['clip-rule'] === 'evenodd', width, height, area);
            if (!coverage) continue;

            // a child's own clip-path intersects with its shape
            const own = this.reference(childStyle['clip-path']);
            const ownMask = own && own.name === 'clipPath' && !this.active.has(own) ? this.clipMask(own, shape, childMatrix, context, area) : null;

            const { x0, y0, w, data } = coverage;
            const shown = intersect(coverage, area), left = shown.x0 - x0, top = shown.y0 - y0;
            for (let y = top; y < top + shown.h; y++)
                for (let x = left; x < left + shown.w; x++) {
                    let c = data[y * w + x];
                    const i = (y0 + y - area.y0) * area.w + x0 + x - area.x0;
                    if (ownMask) c *= ownMask[i];
                    alpha[i] = alpha[i] + c - alpha[i] * c;
                }
        }

        // the clipPath element itself may be clipped
        const nested = this.reference(style['clip-path']);
        if (nested && nested.name === 'clipPath' && !this.active.has(nested)) {
            const outer = this.clipMask(nested, node, matrix, context, area);
            for (let i = 0; i < alpha.length; i++) alpha[i] *= outer[i];
        }

        this.active.delete(clip);
        return alpha;
    }

    // a text element's bounding box (from the fonts' metrics) as a path
    textBox(node: XNode, viewport: Viewport): PathCommand[] | null {
        const layout = this.textOf(node, this.styleOf(node), viewport);
        if (!layout) return null;
        const { x, y, width, height } = layout.bbox;
        return [['M', x, y], ['L', x + width, y], ['L', x + width, y + height], ['L', x, y + height], ['Z']];
    }

    groupBoundingBox(node: XNode, viewport: Viewport, matrix: Matrix = [1, 0, 0, 1, 0, 0]): BBox | null {
        // (a stack instead of recursion: documents can nest elements arbitrarily deep. `uses` is how many references the
        // element is in, a kept one stores the box once its descendants are measured)
        type Step = { n: XNode, matrix: Matrix, viewport: Viewport, uses: number, keep: boolean };
        let box: BBox | null = null;
        const stack: Step[] = [{ n: node, matrix, viewport, uses: 0, keep: false }];
        const children = (parent: XNode, matrix: Matrix, viewport: Viewport, uses: number, all: boolean): void => {
            for (let i = parent.children.length - 1; i >= 0; i--) {
                const n = parent.children[i];
                if (n.svg && (all || !NOT_RENDERED.has(n.name)) && this.displayed(n))
                    stack.push({ n, viewport, uses, keep: false, matrix: n.attrs.transform ? multiply(matrix, originTransform(n.attrs.transform, n.attrs['transform-origin'], viewport)) : matrix });
            }
        };
        for (let step = stack.pop(); step; step = stack.pop()) {
            const { n, matrix, viewport, uses, keep } = step;
            if (keep) {
                work.boxes.set(n, { matrix, width: viewport.width, height: viewport.height, uses, box });
                continue;
            }
            // (elements measured through <use> references multiply each other like the ones rendered)
            spend(BOX_STEPS);
            // (the box so far is only widened: the one of an element and its descendants alone is kept, for the next
            // element that references it or is in it)
            if (!box && (n.name === 'use' || n.children.length)) {
                const kept = work.boxes.get(n);
                if (kept && kept.uses === uses && kept.width === viewport.width && kept.height === viewport.height && kept.matrix.every((v, i) => v === matrix[i])) {
                    box = kept.box;
                    continue;
                }
                stack.push({ ...step, keep: true });
            }

            // (a use counts with the content it references, placed as it is rendered)
            if (n.name === 'use') {
                const target = this.reference(this.href(n));
                if (!target || uses > 24 || contains(target, n) || !this.displayed(target)) continue;
                const at = multiply(matrix, [1, 0, 0, 1, parseLength(n.attrs.x, viewport, 16, 'x'), parseLength(n.attrs.y, viewport, 16, 'y')]);
                if (target.name !== 'symbol' && target.name !== 'svg') {
                    stack.push({ n: target, viewport, uses: uses + 1, keep: false, matrix: target.attrs.transform ? multiply(at, originTransform(target.attrs.transform, target.attrs['transform-origin'], viewport)) : at });
                    continue;
                }
                const width = n.attrs.width !== undefined ? parseLength(n.attrs.width, viewport, 16, 'x')
                    : target.attrs.width !== undefined ? parseLength(target.attrs.width, viewport, 16, 'x') : viewport.width;
                const height = n.attrs.height !== undefined ? parseLength(n.attrs.height, viewport, 16, 'y')
                    : target.attrs.height !== undefined ? parseLength(target.attrs.height, viewport, 16, 'y') : viewport.height;
                if (!(width > 0) || !(height > 0)) continue;
                const viewBox = parseViewBox(target.attrs.viewBox);
                let inner = target.name === 'svg' ? multiply(at, [1, 0, 0, 1, parseLength(target.attrs.x, viewport, 16, 'x'), parseLength(target.attrs.y, viewport, 16, 'y')]) : at;
                if (viewBox) inner = multiply(inner, viewBoxTransform(viewBox, width, height, target.attrs.preserveAspectRatio));
                children(target, inner, viewBox ? { width: viewBox[2], height: viewBox[3] } : { width, height }, uses + 1, true);
                continue;
            }
            // (an image's bounding box is its rectangle)
            const image = n.name === 'image' ? this.imageOf(n, viewport, false) : null;
            const path = image ? [['M', image.x, image.y], ['L', image.x + image.width, image.y], ['L', image.x + image.width, image.y + image.height],
                ['L', image.x, image.y + image.height], ['Z']] as PathCommand[] : n.name === 'text' ? this.textBox(n, viewport) : shapePath(n, viewport, 16);
            if (path) {
                const points = flatten(path, 0.1).map(p => transformPoints(p.points, matrix));
                const b = boundingBox(points.map(p => ({ points: p })));
                if (b) box = box ? union(box, b) : b;
            }
            // (elements that aren't displayed don't count, nor do definitions that are only rendered where they are used)
            children(n, matrix, viewport, uses, false);
        }
        return box;
    }

    // renders a mask's content and returns its luminance times alpha
    maskValues(mask: XNode, node: XNode, matrix: Matrix, context: Context, area: Area): Float32Array {
        return this.indirect(area.w * area.h, () => this.maskValuesOf(mask, node, matrix, context, area));
    }

    maskValuesOf(mask: XNode, node: XNode, matrix: Matrix, context: Context, area: Area): Float32Array {
        const { width, height } = context.layer;
        const values = new Float32Array(area.w * area.h);

        const path = shapePath(node, context.viewport, 16);
        const bbox = path ? boundingBox(flatten(path, 0.1)) : this.groupBoundingBox(node, context.viewport);
        const userSpace = mask.attrs.maskUnits === 'userSpaceOnUse';
        const contentBox = mask.attrs.maskContentUnits === 'objectBoundingBox';
        if ((!userSpace || contentBox) && noArea(bbox)) return values;

        const box = bbox || { x: 0, y: 0, width: 0, height: 0 };
        const fraction = (name: string, fallback: number): number => {
            const value = mask.attrs[name];
            if (value === undefined) return fallback;
            return /%\s*$/.test(value) ? parseFloat(value) / 100 : parseNumber(value, fallback);
        };

        // the mask region defaults to -10%/120% of the bounding box (or viewport)
        let rx: number, ry: number, rw: number, rh: number;
        if (userSpace) {
            const { viewport } = context;
            const length = (name: string, fallback: number, axis: 'x' | 'y'): number =>
                mask.attrs[name] === undefined ? fallback : parseLength(mask.attrs[name], viewport, 16, axis);
            rx = length('x', -0.1 * viewport.width, 'x');
            ry = length('y', -0.1 * viewport.height, 'y');
            rw = length('width', 1.2 * viewport.width, 'x');
            rh = length('height', 1.2 * viewport.height, 'y');
        } else {
            rx = box.x + fraction('x', -0.1) * box.width;
            ry = box.y + fraction('y', -0.1) * box.height;
            rw = fraction('width', 1.2) * box.width;
            rh = fraction('height', 1.2) * box.height;
        }

        const layer = new Layer(width, height, area);
        let contentMatrix = matrix;
        if (contentBox) contentMatrix = multiply(contentMatrix, [box.width, 0, 0, box.height, box.x, box.y]);
        const maskStyle = this.styleOf(mask);
        this.active.add(mask);
        this.renderChildren(mask, { ...context, matrix: contentMatrix, style: maskStyle, layer, depth: context.depth + 1 });
        const alphaMask = maskStyle['mask-type'] === 'alpha';

        // limit to the mask region
        const regionCoverage = rasterize([transformPoints([rx, ry, rx + rw, ry, rx + rw, ry + rh, rx, ry + rh], matrix)], false, width, height, area);
        if (!regionCoverage) {
            this.active.delete(mask);
            layer.release();
            return values;
        }

        const { x0, y0, w, data } = regionCoverage;
        const d = layer.data;
        const shown = intersect(regionCoverage, layer.painted()), n = shown.w;
        for (let y = shown.y0; y < shown.y0 + shown.h; y++) {
            const to = (y - area.y0) * area.w + shown.x0 - area.x0, from = (y - y0) * w + shown.x0 - x0;
            for (let x = 0, i = ((y - layer.oy) * layer.stride + shown.x0 - layer.ox) * 4; x < n; x++, i += 4)
                // luminance of premultiplied color equals luminance * alpha
                values[to + x] = data[from + x] * (alphaMask ? d[i + 3] : 0.2125 * d[i] + 0.7154 * d[i + 1] + 0.0721 * d[i + 2]);
        }

        layer.release();

        // the mask element itself may be masked
        const nested = this.reference(maskStyle.mask);
        if (nested && nested.name === 'mask' && !this.active.has(nested)) {
            const outer = this.maskValues(nested, node, matrix, context, area);
            for (let i = 0; i < values.length; i++) values[i] *= outer[i];
        } else if (nested && nested.name === 'mask') values.fill(0);

        this.active.delete(mask);

        return values;
    }
}

// ---------------------------------------------------------------------------
// markers (like usvg's, crates/usvg/src/parser/marker.rs)
// ---------------------------------------------------------------------------

/** a path segment: its end point (x, y), a cubic's control points (x1, y1, x2, y2) */
interface Segment {
    type: string;
    x: number;
    y: number;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
}

// the segments of a path like tiny-skia's path builder makes them: repeated moves and closes merged, a move after a
// close that's followed by a line or curve, no move at the end
function markerSegments(path: PathCommand[]): Segment[] {
    const segments: Segment[] = [];
    let mx = 0, my = 0;
    const push = (type: string, x: number, y: number, x1 = 0, y1 = 0, x2 = 0, y2 = 0): void => {
        segments.push({ type, x, y, x1, y1, x2, y2 });
    };
    for (const [command, ...v] of path) {
        const last = segments[segments.length - 1];
        if (command === 'M') {
            if (last && last.type === 'M') segments.pop();
            push('M', mx = v[0], my = v[1]);
        } else if (command === 'Z') {
            if (last && last.type !== 'Z' && last.type !== 'M') push('Z', mx, my);
        } else {
            if (!last || last.type === 'Z') push('M', mx, my);
            if (command === 'L') push('L', v[0], v[1]);
            else push('C', v[4], v[5], v[0], v[1], v[2], v[3]);
        }
    }
    if (segments.length && segments[segments.length - 1].type === 'M') segments.pop();
    return segments;
}

function subpathStart(segments: Segment[], index: number): Segment {
    for (let i = index - 1; i >= 0; i--) if (segments[i].type === 'M') return segments[i];
    return { type: 'M', x: 0, y: 0, x1: 0, y1: 0, x2: 0, y2: 0 };
}

function previousVertex(segments: Segment[], index: number): Segment {
    const previous = segments[index - 1];
    return previous.type === 'Z' ? subpathStart(segments, index) : previous;
}

// (usvg compares single precision floats within 4 ulps)
function near(a: number, b: number): boolean {
    return Math.abs(a - b) <= 4 * 1.1920929e-7 * Math.max(Math.abs(a), Math.abs(b));
}

function normalizeAngle(rad: number): number {
    const v = rad % (Math.PI * 2);
    return v < 0 ? v + Math.PI * 2 : v;
}

// the bisector of the incoming (1 to 2) and outgoing (3 to 4) directions, in degrees
function bisector(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, x4: number, y4: number): number {
    const incoming = normalizeAngle(Math.atan2(y2 - y1, x2 - x1)), outgoing = normalizeAngle(Math.atan2(y4 - y3, x4 - x3));
    const d = (outgoing - incoming) / 2;
    let angle = incoming + d;
    if (Math.abs(d) > Math.PI / 2) angle -= Math.PI;
    return normalizeAngle(angle) * 180 / Math.PI;
}

function lineAngle(x1: number, y1: number, x2: number, y2: number): number {
    return bisector(x1, y1, x2, y2, x1, y1, x2, y2);
}

function curvesAngle(px: number, py: number, cx1: number, cy1: number, x: number, y: number, cx2: number, cy2: number, nx: number, ny: number): number {
    if (near(cx1, x) && near(cy1, y)) return bisector(px, py, x, y, x, y, cx2, cy2);
    if (near(x, cx2) && near(y, cy2)) return bisector(cx1, cy1, x, y, x, y, nx, ny);
    return bisector(cx1, cy1, x, y, x, y, cx2, cy2);
}

// a marker's orientation at a vertex (orient="auto")
function vertexAngle(segments: Segment[], index: number): number {
    if (index === 0) {
        const [m, s] = segments;
        if (m.type !== 'M') return 0;
        if (s.type === 'L') return lineAngle(m.x, m.y, s.x, s.y);
        if (s.type === 'C') return near(m.x, s.x1) && near(m.y, s.y1) ? lineAngle(m.x, m.y, s.x, s.y) : lineAngle(m.x, m.y, s.x1, s.y1);
        return 0;
    }

    if (index === segments.length - 1) {
        const a = segments[index - 1], b = segments[index];
        if (b.type === 'L') {
            const prev = previousVertex(segments, index);
            return lineAngle(prev.x, prev.y, b.x, b.y);
        }
        if (b.type === 'C') return near(b.x2, b.x) && near(b.y2, b.y) ? lineAngle(b.x1, b.y1, b.x, b.y) : lineAngle(b.x2, b.y2, b.x, b.y);
        if (b.type === 'Z') {
            const next = subpathStart(segments, index);
            if (a.type === 'L') return lineAngle(a.x, a.y, next.x, next.y);
            if (a.type === 'C') {
                const prev = previousVertex(segments, index);
                return curvesAngle(prev.x, prev.y, a.x2, a.y2, a.x, a.y, next.x, next.y, next.x, next.y);
            }
        }
        return 0;
    }

    const a = segments[index], b = segments[index + 1];
    if (a.type === 'M') {
        if (b.type === 'L') return lineAngle(a.x, a.y, b.x, b.y);
        if (b.type === 'C') return lineAngle(a.x, a.y, b.x1, b.y1);
        return 0;
    }
    if (a.type === 'Z') return 0;
    const prev = previousVertex(segments, index);
    if (b.type === 'L') {
        if (a.type === 'L') return bisector(prev.x, prev.y, a.x, a.y, a.x, a.y, b.x, b.y);
        return curvesAngle(prev.x, prev.y, a.x2, a.y2, a.x, a.y, b.x, b.y, b.x, b.y);
    }
    if (b.type === 'C') {
        if (a.type === 'L') return curvesAngle(prev.x, prev.y, prev.x, prev.y, a.x, a.y, b.x1, b.y1, b.x, b.y);
        return curvesAngle(prev.x, prev.y, a.x2, a.y2, a.x, a.y, b.x1, b.y1, b.x, b.y);
    }
    if (b.type === 'M') {
        if (a.type === 'L') return lineAngle(prev.x, prev.y, a.x, a.y);
        return near(a.x, a.x2) && near(a.y, a.y2) ? lineAngle(prev.x, prev.y, a.x, a.y) : lineAngle(a.x2, a.y2, a.x, a.y);
    }
    // (b is a close)
    const next = subpathStart(segments, index);
    if (a.type === 'L') return bisector(prev.x, prev.y, a.x, a.y, a.x, a.y, next.x, next.y);
    return lineAngle(prev.x, prev.y, next.x, next.y);
}

// an angle in degrees (deg, grad, rad, turn or a plain number), 0 if invalid
function parseAngle(value: string): number {
    const m = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(deg|grad|rad|turn)?$/i.exec(value);
    if (!m) return 0;
    const n = parseFloat(m[1]), unit = (m[2] || 'deg').toLowerCase();
    return unit === 'grad' ? n * 0.9 : unit === 'rad' ? n * 180 / Math.PI : unit === 'turn' ? n * 360 : n;
}

// ---------------------------------------------------------------------------
// filter primitives' attributes (like usvg's)
// ---------------------------------------------------------------------------

function colorMatrixOf(node: XNode): ColorMatrix {
    const type = node.attrs.type?.trim(), values = node.attrs.values;
    const list = values === undefined ? null : parseStrictNumberList(values);
    if (type === 'saturate' && list) return { type: 'saturate', value: list.length ? clamp01(list[0]) : 1 };
    if (type === 'hueRotate' && list) return { type: 'hueRotate', angle: list.length ? list[0] : 0 };
    if (type === 'luminanceToAlpha') return { type: 'luminanceToAlpha' };
    if (type !== 'saturate' && type !== 'hueRotate' && list && list.length === 20) return { type: 'matrix', values: list };
    return { type: 'matrix', values: [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0] };
}

function transferOf(node: XNode, current: Transfer): Transfer {
    const number = (name: string, fallback: number): number => parsePlainNumber(node.attrs[name]) ?? fallback;
    switch (node.attrs.type?.trim()) {
        case 'identity': return null;
        case 'table': case 'discrete':
            return { type: node.attrs.type.trim() as 'table' | 'discrete', values: node.attrs.tableValues === undefined ? [] : parseStrictNumberList(node.attrs.tableValues) || [] };
        case 'linear': return { type: 'linear', slope: number('slope', 1), intercept: number('intercept', 0) };
        case 'gamma': return { type: 'gamma', amplitude: number('amplitude', 1), exponent: number('exponent', 1), offset: number('offset', 0) };
        default: return current;
    }
}

// an feConvolveMatrix's parameters, null if it's invalid (usvg makes those transparent)
function convolutionOf(node: XNode): { columns: number, rows: number, targetX: number, targetY: number, kernel: number[], divisor: number, bias: number, edge: string,
    preserveAlpha: boolean } | null {
    let columns = 3, rows = 3;
    if (node.attrs.order !== undefined) {
        const list = parseNumberList(node.attrs.order);
        const x = list.length ? Math.trunc(list[0]) : 3, y = list.length > 1 ? Math.trunc(list[1]) : x;
        if (x > 0 && y > 0) {
            columns = x;
            rows = y;
        }
    }
    const list = node.attrs.kernelMatrix === undefined ? null : parseStrictNumberList(node.attrs.kernelMatrix);
    const kernel = list && list.length === columns * rows ? list : [];
    let sum = Math.round(kernel.reduce((a, b) => a + b, 0) * 1e6) / 1e6;
    if (Math.abs(sum) < 1e-6) sum = 1;
    const divisor = parsePlainNumber(node.attrs.divisor) ?? sum;
    if (Math.abs(divisor) < 1e-6) return null;
    const target = (name: string, order: number): number | null => {
        const v = parsePlainNumber(node.attrs[name]);
        const t = Math.trunc(v === null ? Math.floor(order / 2) : v);
        return t >= 0 && t < order ? t : null;
    };
    const targetX = target('targetX', columns), targetY = target('targetY', rows);
    // (usvg's matrix needs as many values as the order)
    if (targetX === null || targetY === null || kernel.length !== columns * rows) return null;
    const edge = node.attrs.edgeMode?.trim();
    return { columns, rows, targetX, targetY, kernel, divisor, bias: parsePlainNumber(node.attrs.bias) ?? 0, edge: edge === 'none' || edge === 'wrap' ? edge : 'duplicate',
        preserveAlpha: node.attrs.preserveAlpha?.trim() === 'true' };
}

// an angle (deg, grad, rad, turn, or a plain number as degrees), null if invalid
function parseAngleStrict(value: string): number | null {
    // (a unit is needed but for 0)
    const m = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(deg|grad|rad|turn)?$/i.exec(value.trim());
    return m && (m[2] || parseFloat(m[1]) === 0) ? parseAngle(value.trim()) : null;
}

// a number (not a percentage), null if it isn't one
function parsePlainNumber(value: string | undefined): number | null {
    return value !== undefined && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? parseFloat(value) : null;
}

// a list of numbers, null if anything else is in it (like usvg's number lists)
function parseStrictNumberList(value: string): number[] | null {
    spendLong(value);
    const items = value.trim().split(/\s*,\s*|\s+/).filter(Boolean), list = items.map(item => parsePlainNumber(item));
    return list.some(v => v === null) ? null : list as number[];
}

const TRANSPARENT: Color = [0, 0, 0, 0];

/**
 * A paint sampling premultiplied pixels (width x height) like tiny-skia's pattern shader: device pixels map to pixels
 * of the image through a matrix, outside it repeats or pads (its edges continue); filter 0 takes the nearest pixel, 1
 * interpolates bilinearly, 2 bicubically (Mitchell-Netravali, B = C = 1/3). The colors are straight
 */
function sampler(d: Float32Array, width: number, height: number, matrix: Matrix, repeat: boolean, filter: number, opacity: number): Paint {
    const color: Color = [0, 0, 0, 0];
    const wx = new Float64Array(4), wy = new Float64Array(4), xs = new Int32Array(4), ys = new Int32Array(4);
    const wrap = (v: number, n: number): number => repeat ? v - Math.floor(v / n) * n : v < 0 ? 0 : v >= n ? n - 1 : v;
    const weights = (t: number, w: Float64Array): void => {
        if (filter === 1) {
            w[0] = w[3] = 0;
            w[1] = 1 - t;
            w[2] = t;
            return;
        }
        const s = 1 - t;
        w[0] = (7 / 18 * s - 6 / 18) * s * s;
        w[1] = ((-21 / 18 * s + 27 / 18) * s + 9 / 18) * s + 1 / 18;
        w[2] = ((-21 / 18 * t + 27 / 18) * t + 9 / 18) * t + 1 / 18;
        w[3] = (7 / 18 * t - 6 / 18) * t * t;
    };
    const [m0, m1, m2, m3, m4, m5] = matrix;
    return (px, py) => {
        const u = m0 * px + m2 * py + m4 - 0.5, v = m1 * px + m3 * py + m5 - 0.5;
        let r = 0, g = 0, b = 0, a = 0;
        if (filter === 0) {
            const i = (Math.floor(wrap(v + 0.5, height)) * width + Math.floor(wrap(u + 0.5, width))) * 4;
            r = d[i];
            g = d[i + 1];
            b = d[i + 2];
            a = d[i + 3];
        } else {
            const x0 = Math.floor(u), y0 = Math.floor(v);
            weights(u - x0, wx);
            weights(v - y0, wy);
            for (let k = 0; k < 4; k++) {
                xs[k] = Math.floor(wrap(x0 - 1 + k, width));
                ys[k] = Math.floor(wrap(y0 - 1 + k, height)) * width;
            }
            for (let j = 0; j < 4; j++)
                for (let k = 0; k < 4; k++) {
                    const f = wy[j] * wx[k];
                    if (!f) continue;
                    const i = (ys[j] + xs[k]) * 4;
                    r += d[i] * f;
                    g += d[i + 1] * f;
                    b += d[i + 2] * f;
                    a += d[i + 3] * f;
                }
            a = clamp01(a);
        }
        if (a <= 1e-6) return TRANSPARENT;
        color[0] = clamp01(r / a);
        color[1] = clamp01(g / a);
        color[2] = clamp01(b / a);
        color[3] = a * opacity;
        return color;
    };
}

function solidPaint(color: Color): Paint {
    const paint = () => color;
    paint.solid = color;
    return paint;
}

// the color of a gradient at t, its stops evaluated exactly (a table of samples misses stripes narrower than a sample
// and widens others by up to one); the color returned is reused by the next call
function gradientColors(stops: Stop[], opacity: number): (t: number) => Color {
    const n = stops.length;
    const first = stops[0].color, last = stops[n - 1].color;
    const before: Color = [first[0], first[1], first[2], first[3] * opacity], after: Color = [last[0], last[1], last[2], last[3] * opacity];
    const start = stops[0].offset, end = stops[n - 1].offset;
    // per span: its start, its start color and the change of the color per unit of t (alpha with the opacity)
    const offsets = new Float64Array(n), base = new Float64Array(4 * n), slope = new Float64Array(4 * n);
    for (let k = 0; k < n; k++) offsets[k] = stops[k].offset;
    for (let k = 0; k < n - 1; k++) {
        const a = stops[k].color, b = stops[k + 1].color;
        const span = offsets[k + 1] - offsets[k];
        for (let j = 0; j < 4; j++) {
            const scale = j === 3 ? opacity : 1;
            // (a span between two stops at the same offset is the later stop's color)
            base[4 * k + j] = (span > 0 ? a[j] : b[j]) * scale;
            slope[4 * k + j] = span > 0 ? (b[j] - a[j]) * scale / span : 0;
        }
    }
    // the first span that ends at or after the start of each of 1024 buckets of t, where the search for t starts
    const BUCKETS = 1024;
    const bucket = new Int32Array(BUCKETS + 1);
    for (let i = 0, k = 0; i <= BUCKETS; i++) {
        while (k < n - 2 && offsets[k + 1] < i / BUCKETS) k++;
        bucket[i] = k;
    }
    const color: Color = [0, 0, 0, 0];
    return t => {
        if (!(t > start)) return before;
        if (t > end) return after;
        // the first span that ends at or after t
        let k = 0;
        if (n > 2) {
            // (in the bucket's spans: halved until few are left, thousands of stops can be in one)
            const b = t * BUCKETS | 0;
            k = bucket[b];
            for (let end = b < BUCKETS ? bucket[b + 1] : n - 2; end - k > 8;) {
                const middle = (k + end) >> 1;
                if (offsets[middle + 1] < t) k = middle + 1;
                else end = middle;
            }
            while (k < n - 2 && offsets[k + 1] < t) k++;
        }
        const f = t - offsets[k], i = 4 * k;
        color[0] = base[i] + slope[i] * f;
        color[1] = base[i + 1] + slope[i + 1] * f;
        color[2] = base[i + 2] + slope[i + 2] * f;
        color[3] = base[i + 3] + slope[i + 3] * f;
        return color;
    };
}

const NO_PIXELS = new Float32Array(0);
const NOTHING: Area = { x0: 0, y0: 0, w: 0, h: 0 };
// the part of its window from which on a layer holds all of it, at first and when it grows: copying a large one takes
// longer than allocating pixels that are never painted
const WHOLE_LAYER = 1 / 8, WHOLE_GROWN_LAYER = 1 / 16;

// what two areas have in common, with a width or height of 0 if that's nothing
function intersect(a: Area, b: Area): Area {
    const x0 = Math.max(a.x0, b.x0), y0 = Math.max(a.y0, b.y0);
    return { x0, y0, w: Math.max(0, Math.min(a.x0 + a.w, b.x0 + b.w) - x0), h: Math.max(0, Math.min(a.y0 + a.h, b.y0 + b.h) - y0) };
}

// premultiplied float RGBA surface. It holds the pixels painted so far only, in the coordinates of the whole layer
class Layer {
    width: number;
    height: number;
    /** the pixels that are used later: what is painted outside of them is left out */
    window: Area;
    /** the pixels from ox, oy on, in rows of `stride` */
    data: Float32Array = NO_PIXELS;
    ox = 0;
    oy = 0;
    stride = 0;
    private rows = 0;
    // the rectangle painted so far (everything outside is transparent), so compositing and conversion skip the rest
    x0 = Infinity;
    y0 = Infinity;
    x1 = -Infinity;
    y1 = -Infinity;

    // the pixels taken from the render's layer budget (given back by release())
    private budgeted = 0;

    constructor(width: number, height: number, window: Area = { x0: 0, y0: 0, w: width, h: height }) {
        this.width = width;
        this.height = height;
        this.window = window;
    }

    // a layer with all of its pixels, for the ones read as a whole
    static whole(width: number, height: number): Layer {
        const layer = new Layer(width, height);
        layer.reserve(layer.window);
        return layer;
    }

    // a layer that will be composited onto this one, within an area
    another(area: Area = this.window): Layer {
        return new Layer(this.width, this.height, intersect(area, this.window));
    }

    // the rectangle painted so far
    painted(): Area {
        return this.x1 > this.x0 ? { x0: this.x0, y0: this.y0, w: this.x1 - this.x0, h: this.y1 - this.y0 } : NOTHING;
    }

    // makes room for an area that is about to be painted (within the window)
    private reserve({ x0, y0, w, h }: Area): void {
        const { ox, oy, stride, rows, window } = this;
        let x1 = x0 + w, y1 = y0 + h;
        if (rows) {
            const right = ox + stride, bottom = oy + rows;
            if (x0 >= ox && y0 >= oy && x1 <= right && y1 <= bottom) return;
            // (by at least half of its size on a side that grows, so many small shapes don't copy the layer each time)
            x0 = x0 < ox ? Math.max(window.x0, Math.min(x0, ox - (stride >> 1))) : ox;
            y0 = y0 < oy ? Math.max(window.y0, Math.min(y0, oy - (rows >> 1))) : oy;
            x1 = x1 > right ? Math.min(window.x0 + window.w, Math.max(x1, right + (stride >> 1))) : right;
            y1 = y1 > bottom ? Math.min(window.y0 + window.h, Math.max(y1, bottom + (rows >> 1))) : bottom;
        }
        if ((x1 - x0) * (y1 - y0) >= window.w * window.h * (rows ? WHOLE_GROWN_LAYER : WHOLE_LAYER)) {
            x0 = window.x0;
            y0 = window.y0;
            x1 = x0 + window.w;
            y1 = y0 + window.h;
        }
        const width = x1 - x0, height = y1 - y0, budget = layerBudget;
        if (budget) {
            // (checked before the pixels are allocated; the ones they replace are garbage once they're copied)
            if (!(width * height <= budget.left + this.budgeted))
                throw new LimitError(`SVG too complex: its layers (for opacity, masks, filters, ...) exceed ${budget.limit} pixels at once (the render options' maxLayerPixels)`);
            budget.left -= width * height - this.budgeted;
            this.budgeted = width * height;
        }
        // (the pixels of the layer released last are used again if they are as many, else they are left to the garbage
        // collector: new ones take longer than clearing the painted ones, and add up until they are collected)
        const spare = sparePixels?.data.length === width * height * 4 ? sparePixels : null;
        sparePixels = null;
        const data = spare ? spare.data : new Float32Array(width * height * 4);
        if (spare) for (let y = spare.y0; y < spare.y0 + spare.h; y++)
            data.fill(0, (y * spare.stride + spare.x0) * 4, (y * spare.stride + spare.x0 + spare.w) * 4);
        for (let y = this.y0; y < this.y1; y++) {
            const row = ((y - oy) * stride - ox) * 4;
            data.set(this.data.subarray(row + this.x0 * 4, row + this.x1 * 4), ((y - y0) * width + this.x0 - x0) * 4);
        }
        this.data = data;
        this.ox = x0;
        this.oy = y0;
        this.stride = width;
        this.rows = height;
    }

    // gives the layer's pixels back to the render's budget, once it's composited: the next layer may use its memory,
    // unless it's still read (`reusable` false)
    release(reusable = true): void {
        if (layerBudget) {
            layerBudget.left += this.budgeted;
            if (reusable && this.rows) sparePixels = { data: this.data, stride: this.stride, x0: this.x0 - this.ox, y0: this.y0 - this.oy, w: this.x1 - this.x0, h: this.y1 - this.y0 };
        }
        this.budgeted = 0;
    }

    extend(x0: number, y0: number, x1: number, y1: number): void {
        this.x0 = Math.min(this.x0, x0);
        this.y0 = Math.min(this.y0, y0);
        this.x1 = Math.max(this.x1, x1);
        this.y1 = Math.max(this.y1, y1);
    }

    // composites a paint through a coverage mask (source over)
    fill(coverage: Coverage, paint: Paint): void {
        const shown = intersect(coverage, this.window), { x0, y0, w, h } = shown;
        if (!w || !h) return;
        this.reserve(shown);
        const d = this.data, { data } = coverage;
        // (what is painted counts, and a sixteenth of the box for skipping the rest: a thin line across the image
        // paints few of the pixels of its box)
        let painted = 0;
        const solid = paint.solid;
        this.extend(x0, y0, x0 + w, y0 + h);

        for (let y = 0; y < h; y++) {
            let i = ((y0 + y - this.oy) * this.stride + x0 - this.ox) * 4;

            for (let x = 0, o = (y0 + y - coverage.y0) * coverage.w + x0 - coverage.x0; x < w; x++, o++, i += 4) {
                const c = data[o];
                if (c <= 0) continue;

                painted++;
                const color = solid || paint(x0 + x + 0.5, y0 + y + 0.5);
                const a = color[3] * c;
                if (a <= 0) continue;

                if (a >= 1) {
                    d[i] = color[0];
                    d[i + 1] = color[1];
                    d[i + 2] = color[2];
                    d[i + 3] = 1;

                    // extend runs of full coverage of a solid color by copying the pixel
                    if (solid) {
                        let run = 1;
                        while (x + run < w && data[o + run] >= 1) run++;
                        if (run > 1) {
                            painted += run - 1;
                            for (let filled = 1; filled < run; filled *= 2)
                                d.copyWithin(i + filled * 4, i, i + Math.min(filled, run - filled) * 4);
                            x += run - 1;
                            o += run - 1;
                            i += (run - 1) * 4;
                        }
                    }
                    continue;
                }

                const inv = 1 - a;
                d[i] = color[0] * a + d[i] * inv;
                d[i + 1] = color[1] * a + d[i + 1] * inv;
                d[i + 2] = color[2] * a + d[i + 2] * inv;
                d[i + 3] = a + d[i + 3] * inv;
            }
        }
        charge(painted + (w * h >> 4));
    }

    // as premultiplied 8 bit pixels (for filters)
    toPixmap(): Pixmap {
        const d = this.data, out = new Uint8Array(d.length);
        for (let i = 0; i < d.length; i++) out[i] = Math.round(clamp01(d[i]) * 255);
        return { width: this.width, height: this.height, data: out };
    }

    static fromPixmap(p: Pixmap): Layer {
        const layer = Layer.whole(p.width, p.height), d = layer.data;
        let painted = false;
        for (let i = 0; i < d.length; i++) {
            d[i] = p.data[i] / 255;
            if (p.data[i]) painted = true;
        }
        if (painted) layer.extend(0, 0, p.width, p.height);
        return layer;
    }

    // draws a layer at an offset (source over)
    blit(layer: Layer, ox: number, oy: number): void {
        const shown = intersect({ x0: ox, y0: oy, w: layer.width, h: layer.height }, this.window), { x0, y0 } = shown;
        const x1 = x0 + shown.w, y1 = y0 + shown.h;
        if (x1 <= x0 || y1 <= y0) return;
        this.reserve(shown);
        this.extend(x0, y0, x1, y1);
        const s = layer.data, d = this.data;
        for (let y = y0; y < y1; y++)
            for (let x = x0; x < x1; x++) {
                const i = ((y - this.oy) * this.stride + x - this.ox) * 4, j = ((y - oy) * layer.width + x - ox) * 4;
                const a = s[j + 3];
                if (a <= 0) continue;
                const inv = 1 - a;
                d[i] = s[j] + d[i] * inv;
                d[i + 1] = s[j + 1] + d[i + 1] * inv;
                d[i + 2] = s[j + 2] + d[i + 2] * inv;
                d[i + 3] = a + d[i + 3] * inv;
            }
    }

    composite(layer: Layer, opacity: number, mask: Coverage | null, blend = 'normal'): void {
        if (layer.x1 <= layer.x0) return;
        charge((layer.x1 - layer.x0) * (layer.y1 - layer.y0));
        this.reserve(layer.painted());
        this.extend(layer.x0, layer.y0, layer.x1, layer.y1);

        // (a view of each row: one index for both, two of them took a sixth longer)
        const n = (layer.x1 - layer.x0) * 4;
        for (let y = layer.y0; y < layer.y1; y++) {
            const from = ((y - layer.oy) * layer.stride + layer.x0 - layer.ox) * 4, to = ((y - this.oy) * this.stride + layer.x0 - this.ox) * 4;
            const s = layer.data.subarray(from, from + n), d = this.data.subarray(to, to + n);
            const alpha = mask?.data, first = mask ? (y - mask.y0) * mask.w + layer.x0 - mask.x0 : 0;
            if (blend !== 'normal') {
                for (let i = 0; i < n; i += 4) {
                    const f = alpha ? opacity * alpha[first + (i >> 2)] : opacity;
                    if (s[i + 3] <= 0 || f <= 0) continue;
                    blendPixel(blend, s[i] * f, s[i + 1] * f, s[i + 2] * f, s[i + 3] * f, d, i);
                    for (let k = i; k < i + 4; k++) d[k] = Math.min(Math.max(d[k], 0), 1);
                }
                continue;
            }
            for (let i = 0; i < n; i += 4) {
                if (s[i + 3] <= 0) continue;
                const f = alpha ? opacity * alpha[first + (i >> 2)] : opacity;
                if (f <= 0) continue;

                const a = s[i + 3] * f;
                const inv = 1 - a;
                d[i] = s[i] * f + d[i] * inv;
                d[i + 1] = s[i + 1] * f + d[i + 1] * inv;
                d[i + 2] = s[i + 2] * f + d[i + 2] * inv;
                d[i + 3] = a + d[i + 3] * inv;
            }
        }
    }

    toRGBA(): Uint8Array {
        // clamped arrays round and clamp on assignment
        const out = new Uint8ClampedArray(this.width * this.height * 4);
        const d = this.data;
        for (let y = this.y0; y < this.y1; y++) {
            for (let i = (y * this.width + this.x0) * 4, end = (y * this.width + this.x1) * 4; i < end; i += 4) {
                const a = d[i + 3];
                if (a <= 0) continue;

                const f = a >= 1 ? 255 : 255 / a;
                out[i] = d[i] * f;
                out[i + 1] = d[i + 1] * f;
                out[i + 2] = d[i + 2] * f;
                out[i + 3] = a * 255;
            }
        }
        return new Uint8Array(out.buffer);
    }
}

// ---------------------------------------------------------------------------
// rasterization
// ---------------------------------------------------------------------------

// the rasterizer's working arrays, kept between calls (it isn't reentrant) and grown as needed: by kind and slot, at
// least n long, their contents left from before
const scratch = (() => {
    const arrays: Record<string, Float64Array[] | Float32Array[] | Int32Array[]> = { f64: [], f32: [], i32: [] };
    const get = <T extends Float64Array | Float32Array | Int32Array>(kind: string, Type: new (n: number) => T) => (slot: number, n: number): T => {
        const list = arrays[kind] as T[];
        if (!list[slot] || list[slot].length < n) list[slot] = new Type(Math.max(n, 2 * (list[slot]?.length ?? 0), 64));
        return list[slot];
    };
    return { f64: get('f64', Float64Array), f32: get('f32', Float32Array), i32: get('i32', Int32Array) };
})();

/**
 * Computes anti-aliased coverage of polygons with a nonzero or even-odd fill rule, within a window of the image:
 * SAMPLES sub-scanlines per pixel row with exact horizontal span coverage
 * @param {Array<Array<number>>} polygons flat [x0, y0, x1, y1, ...] lists in device pixels, implicitly closed
 * @return {{x0: number, y0: number, w: number, h: number, data: Float32Array}|null}
 */
// shapes rendered without antialiasing: pixels are covered or not
function crisp(coverage: Coverage, style: Style): Coverage {
    if (style['shape-rendering'] !== 'crispedges' && style['shape-rendering'] !== 'optimizespeed') return coverage;
    const { data } = coverage;
    for (let i = 0; i < data.length; i++) data[i] = data[i] >= 0.5 ? 1 : 0;
    return coverage;
}

function rasterize(polygons: number[][], evenOdd: boolean, width: number, height: number, window: Area): Coverage | null {
    // the edges (not horizontal ones) as columns: top, bottom, x at the top, slope, direction
    let numPoints = 0;
    for (const points of polygons) numPoints += points.length >> 1;
    const tops = scratch.f64(0, numPoints), bottoms = scratch.f64(1, numPoints), xs = scratch.f64(2, numPoints), slopes = scratch.f64(3, numPoints), dirs = scratch.i32(0, numPoints);
    let numEdges = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

    for (const points of polygons) {
        const n = points.length >> 1;
        if (n < 2) continue;
        // a polygon entirely beside the image has a winding number of 0 everywhere on it: it's left out (a dashed line
        // reaching far past the image has a million dashes there)
        let px0 = Infinity, py0 = Infinity, px1 = -Infinity, py1 = -Infinity;
        for (let i = 0; i < n; i++) {
            const x = points[i * 2], y = points[i * 2 + 1];
            if (x < px0) px0 = x;
            if (x > px1) px1 = x;
            if (y < py0) py0 = y;
            if (y > py1) py1 = y;
        }
        if (px1 <= 0 || px0 >= width || py1 <= 0 || py0 >= height) continue;

        for (let i = 0; i < n; i++) {
            const ax = points[i * 2], ay = points[i * 2 + 1];
            const j = (i + 1) % n;
            const bx = points[j * 2], by = points[j * 2 + 1];
            if (!isFinite(ax) || !isFinite(ay) || !isFinite(bx) || !isFinite(by) || ay === by) continue;

            const down = ay < by;
            const top = down ? ay : by, bottom = down ? by : ay;
            tops[numEdges] = top;
            bottoms[numEdges] = bottom;
            xs[numEdges] = down ? ax : bx;
            slopes[numEdges] = (down ? bx - ax : ax - bx) / (bottom - top);
            dirs[numEdges++] = down ? 1 : -1;

            minY = Math.min(minY, top);
            maxY = Math.max(maxY, bottom);
            minX = Math.min(minX, ax, bx);
            maxX = Math.max(maxX, ax, bx);
        }
    }

    if (!numEdges) return null;

    // (only the window is needed; the column before it takes what spans that start left of it add to their first pixel,
    // so the ones in the window are the same to the last bit)
    const x0 = Math.max(0, window.x0 - 1, Math.floor(minX)), x1 = Math.min(width, window.x0 + window.w, Math.ceil(maxX));
    const y0 = Math.max(0, window.y0, Math.floor(minY)), y1 = Math.min(height, window.y0 + window.h, Math.ceil(maxY));
    if (x0 >= x1 || y0 >= y1) return null;

    const w = x1 - x0, h = y1 - y0;
    const data = new Float32Array(w * h);
    const row = scratch.f32(0, w + 2);
    const steps = scratch.f32(1, w + 2);
    const weight = 1 / SAMPLES;

    // the edges by the row they become active in (the first with a top below its end; ones above the image in the
    // first), the active ones kept in the order of their x in the row's middle, so each sub-scanline's crossings come
    // nearly sorted (the order of crossings of the same x doesn't matter: the span between them is empty, the winding
    // after them their sum)
    const rowStarts = scratch.i32(1, h + 1).fill(0, 0, h + 1), order = scratch.i32(2, numEdges);
    // (edges that end above the image never cross a sample: they're left out)
    const startRow = (e: number): number => bottoms[e] <= y0 ? h : Math.max(0, Math.floor(tops[e]) - y0);
    for (let e = 0; e < numEdges; e++) if (startRow(e) < h) rowStarts[startRow(e) + 1]++;
    for (let r = 0; r < h; r++) rowStarts[r + 1] += rowStarts[r];
    const placed = scratch.i32(3, h);
    placed.set(rowStarts.subarray(0, h));
    for (let e = 0; e < numEdges; e++) if (startRow(e) < h) order[placed[startRow(e)]++] = e;
    let numActive = 0;
    const active = scratch.i32(4, numEdges), keys = scratch.f64(4, numEdges), firsts = scratch.i32(5, numEdges), lasts = scratch.i32(6, numEdges);

    const span = (a: number, b: number): void => {
        a = Math.max(a, x0) - x0;
        b = Math.min(b, x1) - x0;
        if (b <= a) return;

        const ia = Math.floor(a), ib = Math.floor(b);
        if (ia === ib) row[ia] += (b - a) * weight;
        else {
            row[ia] += (ia + 1 - a) * weight;
            steps[ia + 1] += weight;
            steps[ib] -= weight;
            row[ib] += (b - ib) * weight;
        }
    };

    for (let py = y0; py < y1; py++) {
        row.fill(0, 0, w + 2);
        steps.fill(0, 0, w + 2);

        let kept = 0;
        for (let k = 0; k < numActive; k++) if (bottoms[active[k]] > py) active[kept++] = active[k];
        numActive = kept;
        const mid = py + 0.5;
        const keyOf = (e: number): number => xs[e] + (Math.min(Math.max(mid, tops[e]), bottoms[e]) - tops[e]) * slopes[e];
        // (insertion sort by x in the row's middle: the edges kept are nearly sorted from the row before)
        for (let k = 0; k < kept; k++) {
            const e = active[k], key = keyOf(e);
            let j = k - 1;
            for (; j >= 0 && keys[j] > key; j--) {
                keys[j + 1] = keys[j];
                active[j + 1] = active[j];
            }
            keys[j + 1] = key;
            active[j + 1] = e;
        }
        // the edges that start in the row are sorted among themselves and merged from the back (inserting each one
        // shifted half of the active ones: text of thousands of glyphs took quadratic time)
        const added = rowStarts[py - y0 + 1] - rowStarts[py - y0];
        if (added) {
            const first = rowStarts[py - y0];
            const newKeys = scratch.f64(6, added), ranks = scratch.i32(7, added).subarray(0, added);
            for (let n = 0; n < added; n++) {
                newKeys[n] = keyOf(order[first + n]);
                ranks[n] = n;
            }
            if (added > 48) ranks.sort((a, b) => newKeys[a] - newKeys[b]);
            else for (let n = 1; n < added; n++) {
                const r = ranks[n], key = newKeys[r];
                let j = n - 1;
                for (; j >= 0 && newKeys[ranks[j]] > key; j--) ranks[j + 1] = ranks[j];
                ranks[j + 1] = r;
            }
            let i = kept - 1, n = added - 1, out = kept + added - 1;
            while (n >= 0) {
                if (i >= 0 && keys[i] > newKeys[ranks[n]]) {
                    keys[out] = keys[i];
                    active[out--] = active[i--];
                } else {
                    keys[out] = newKeys[ranks[n]];
                    active[out--] = order[first + ranks[n--]];
                }
            }
            numActive += added;
        }

        // the sub-scanlines each active edge spans (the bounds by the test of each sub-scanline, sy >= top and
        // sy < bottom)
        for (let k = 0; k < numActive; k++) {
            const e = active[k], top = tops[e], bottom = bottoms[e];
            let s0 = Math.max(0, Math.ceil((top - py) * SAMPLES - 0.5)), s1 = Math.min(SAMPLES - 1, Math.ceil((bottom - py) * SAMPLES - 0.5) - 1);
            while (s0 > 0 && py + OFFSETS[s0 - 1] >= top) s0--;
            while (s0 < SAMPLES && !(py + OFFSETS[s0] >= top)) s0++;
            while (s1 < SAMPLES - 1 && py + OFFSETS[s1 + 1] < bottom) s1++;
            while (s1 >= 0 && !(py + OFFSETS[s1] < bottom)) s1--;
            // (an edge ending far above the row has s1 below the Int32Array's range: it would wrap to a huge count)
            firsts[k] = s0;
            lasts[k] = Math.max(-1, s1);
        }

        // each sub-scanline's crossings, in the edges' order (nearly sorted by x), one sub-scanline at a time: all of
        // them at once took 16 times the memory of the active edges
        const crossings = scratch.f64(5, 2 * numActive);
        for (let s = 0; s < SAMPLES; s++) {
            const sy = py + OFFSETS[s];
            let end = 0;
            for (let k = 0; k < numActive; k++) {
                if (s < firsts[k] || s > lasts[k]) continue;
                const e = active[k];
                crossings[end++] = xs[e] + (sy - tops[e]) * slopes[e];
                crossings[end++] = dirs[e];
            }
            if (end < 4) continue;
            if ((crossingsLeft -= end >> 1) < 0)
                throw new LimitError(`SVG too complex: its shapes' edges cross the rows of the image more than ${MAX_CROSSINGS} times (many large overlapping strokes or shapes)`);

            // insertion sort pairs by x
            for (let i = 2; i < end; i += 2) {
                const x = crossings[i], dir = crossings[i + 1];
                let j = i - 2;
                for (; j >= 0 && crossings[j] > x; j -= 2) {
                    crossings[j + 2] = crossings[j];
                    crossings[j + 3] = crossings[j + 1];
                }
                crossings[j + 2] = x;
                crossings[j + 3] = dir;
            }

            let winding = 0;
            for (let i = 0; i < end - 2; i += 2) {
                winding += crossings[i + 1];
                if (evenOdd ? winding & 1 : winding !== 0) span(crossings[i], crossings[i + 2]);
            }
        }

        let step = 0;
        const o = (py - y0) * w;
        for (let x = 0; x < w; x++) {
            step += steps[x];
            const v = row[x] + step;
            data[o + x] = v > 1 ? 1 : v;
        }
    }

    return { x0, y0, w, h, data };
}

// ---------------------------------------------------------------------------
// geometry
// ---------------------------------------------------------------------------

// returns path commands (M/L/C/Z, absolute) for a basic shape or path element
function shapePath(node: XNode, viewport: Viewport, fontSize: number): PathCommand[] | null {
    const length = (name: string, axis: 'x' | 'y' | 'diagonal', fallback = 0): number => node.attrs[name] === undefined ? fallback : parseLength(node.attrs[name], viewport, fontSize, axis);

    switch (node.name) {
        case 'path': {
            // (read once a render: a path drawn through <use> was read again for each copy; the commands aren't changed.
            // The paths kept are at most MAX_CACHED_COMMANDS commands together: more are read each time)
            const d = node.attrs.d || '';
            const cached = parsedPaths?.get(d);
            if (cached) return cached;
            const path = parsePath(d);
            if (parsedPaths && (cachedCommands += path.length) <= MAX_CACHED_COMMANDS) parsedPaths.set(d, path);
            return path;
        }

        case 'rect': {
            const x = length('x', 'x'), y = length('y', 'y');
            const w = length('width', 'x'), h = length('height', 'y');
            if (!(w > 0) || !(h > 0)) return null;

            let rx = node.attrs.rx === undefined || node.attrs.rx === 'auto' ? undefined : length('rx', 'x');
            let ry = node.attrs.ry === undefined || node.attrs.ry === 'auto' ? undefined : length('ry', 'y');
            if (rx === undefined || rx < 0) rx = ry !== undefined && ry >= 0 ? ry : 0;
            if (ry === undefined || ry < 0) ry = rx;
            rx = Math.min(rx, w / 2);
            ry = Math.min(ry, h / 2);

            if (!rx || !ry) return [['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']];

            const k = 0.5522847498;
            return [
                ['M', x + rx, y], ['L', x + w - rx, y],
                ['C', x + w - rx + k * rx, y, x + w, y + ry - k * ry, x + w, y + ry], ['L', x + w, y + h - ry],
                ['C', x + w, y + h - ry + k * ry, x + w - rx + k * rx, y + h, x + w - rx, y + h], ['L', x + rx, y + h],
                ['C', x + rx - k * rx, y + h, x, y + h - ry + k * ry, x, y + h - ry], ['L', x, y + ry],
                ['C', x, y + ry - k * ry, x + rx - k * rx, y, x + rx, y], ['Z']
            ];
        }

        case 'circle': case 'ellipse': {
            const cx = length('cx', 'x'), cy = length('cy', 'y');
            let rx: number | undefined, ry: number | undefined;
            if (node.name === 'circle') rx = ry = length('r', 'diagonal');
            else {
                rx = node.attrs.rx === undefined || node.attrs.rx === 'auto' ? undefined : length('rx', 'x');
                ry = node.attrs.ry === undefined || node.attrs.ry === 'auto' ? undefined : length('ry', 'y');
                if (rx !== undefined && rx < 0) rx = undefined;
                if (ry !== undefined && ry < 0) ry = undefined;
                if (rx === undefined) rx = ry;
                if (ry === undefined) ry = rx;
            }
            if (rx === undefined || ry === undefined || !(rx > 0) || !(ry > 0)) return null;

            const k = 0.5522847498;
            return [
                ['M', cx + rx, cy],
                ['C', cx + rx, cy + k * ry, cx + k * rx, cy + ry, cx, cy + ry],
                ['C', cx - k * rx, cy + ry, cx - rx, cy + k * ry, cx - rx, cy],
                ['C', cx - rx, cy - k * ry, cx - k * rx, cy - ry, cx, cy - ry],
                ['C', cx + k * rx, cy - ry, cx + rx, cy - k * ry, cx + rx, cy],
                ['Z']
            ];
        }

        case 'line':
            return [['M', length('x1', 'x'), length('y1', 'y')], ['L', length('x2', 'x'), length('y2', 'y')]];

        case 'polyline': case 'polygon': {
            // (kept like the paths, the points of both are read the same)
            const points = node.attrs.points || '';
            const cached = parsedPolygons?.get(points);
            if (cached) return node.name === 'polygon' ? [...cached, ['Z']] : cached;
            const numbers = [...points.matchAll(NUMBERS)].map(m => parseFloat(m[0]));
            chargePoints(2 * numbers.length);
            if (numbers.length < 4) return null;
            const path: PathCommand[] = [['M', numbers[0], numbers[1]]];
            for (let i = 2; i + 1 < numbers.length; i += 2) path.push(['L', numbers[i], numbers[i + 1]]);
            if (parsedPolygons && (cachedCommands += path.length) <= MAX_CACHED_COMMANDS) parsedPolygons.set(points, path);
            return node.name === 'polygon' ? [...path, ['Z']] : path;
        }
    }

    return null;
}

// the most points paths may be made of and flattened to in one render: 2^25 and 4 per pixel of the output (a curve
// gets up to 512, an arc up to 64 curves a turn, and a path drawn through <use> is read and flattened again for each
// copy, so huge curves far outside the image took gigabytes, and lines drawn without paint minutes), and 2^21 in one
// path (its points are in memory at once). What is left of it in the render that runs
const MAX_POINTS = 2 ** 25, POINTS_PER_PIXEL = 4, MAX_PATH_POINTS = 2 ** 21;
let pointsLeft = Infinity;
// the paths read in the render that runs, by their path data, and how many commands they hold (at most 2^20, about 100
// MB: the paths of SVGs embedded as images are kept while they render, too)
let parsedPaths: Map<string, PathCommand[]> | null = null, cachedCommands = 0;
// and the points of polylines and polygons
let parsedPolygons: Map<string, PathCommand[]> | null = null;
// the paths of texts' glyphs
const glyphPaths = new WeakSet<PathCommand[]>();
// the bitmap glyphs decoded in the render that runs, by the font data they are in and their offset there (a strike's
// glyphs are looked up for each size), and their pixels
let decodedBitmaps: WeakMap<ArrayBufferLike, Map<number, RasterImage | null>> | null = null, decodedBitmapPixels = 0;
// the pixels of the bitmap glyphs kept in a render (decoded once, an emoji drawn through <use> was decoded for each
// copy; with its premultiplied floats a pixel takes 20 bytes, so some 80 MB)
const MAX_KEPT_BITMAP_PIXELS = 2 ** 22;

/** a bitmap glyph's PNG decoded, or null if it can't be (damaged or too large) */
function decodedBitmap(png: Uint8Array): RasterImage | null {
    let kept = decodedBitmaps?.get(png.buffer);
    const key = png.byteOffset * 2 ** 21 + Math.min(png.length, 2 ** 21 - 1);
    const cached = kept?.get(key);
    if (cached !== undefined) return cached;
    let decoded: RasterImage | null = null;
    // (decoding takes about the time of painting its pixels 4 times, counted before it, as damaged ones take it too)
    const declared = bitmapPixels(png);
    if (declared <= MAX_BITMAP_GLYPH_PIXELS) {
        charge(4 * Math.max(declared, 1));
        try {
            decoded = decodePNG(png, MAX_BITMAP_GLYPH_PIXELS);
        } catch {
            decoded = null;
        }
    }
    const pixels = decoded ? decoded.width * decoded.height : 0;
    if (decodedBitmaps && decodedBitmapPixels + pixels <= MAX_KEPT_BITMAP_PIXELS) {
        decodedBitmapPixels += pixels;
        if (!kept) decodedBitmaps.set(png.buffer, kept = new Map<number, RasterImage | null>());
        kept.set(key, decoded);
    }
    return decoded;
}
const MAX_CACHED_COMMANDS = 2 ** 20;

/** a COLR version 1 glyph drawn, and its place (see renderPaintGlyph()) */
interface PaintGlyphRaster { image: RasterImage, left: number, top: number }
// the ones drawn in the render that runs, by font, then glyph, scale and text color (null: nothing to draw), and their
// pixels: a glyph is drawn once, not for each time it's in a text
let paintGlyphs: { rasters: WeakMap<Font, Map<string, PaintGlyphRaster | null>>, pixels: number } | null = null;
// the most pixels of them that are kept (20 bytes each, some 40 MB)
const MAX_KEPT_PAINT_PIXELS = 2 ** 21;

function paintGlyphRaster(font: Font, paints: PaintGlyphs, glyph: number, scale: number, foreground: number): PaintGlyphRaster | null {
    const key = `${glyph}:${scale}:${foreground}`;
    let kept = paintGlyphs?.rasters.get(font);
    const cached = kept?.get(key);
    if (cached !== undefined) return cached;
    const bitmap = renderPaintGlyph(font, paints, glyph, scale, 0, foreground, g => font.outline(g), (path, clip) => rasterizeGlyph(path, 1, 0, clip));
    let made: PaintGlyphRaster | null = null;
    if (bitmap) {
        const premultiplied = new Float32Array(bitmap.data.length);
        for (let i = 0; i < premultiplied.length; i++) premultiplied[i] = bitmap.data[i] / 255;
        made = { image: { width: bitmap.width, height: bitmap.height, pixels: bitmap.data, premultiplied }, left: bitmap.left, top: bitmap.top };
    }
    const pixels = bitmap ? bitmap.width * bitmap.height : 0;
    if (paintGlyphs && paintGlyphs.pixels + pixels <= MAX_KEPT_PAINT_PIXELS) {
        paintGlyphs.pixels += pixels;
        if (!kept) paintGlyphs.rasters.set(font, kept = new Map<string, PaintGlyphRaster | null>());
        kept.set(key, made);
    }
    return made;
}

/** counts the points of one path against the render's budget and the limit of a path */
function pointCounter(): (points: number) => void {
    let pathPoints = 0;
    return points => {
        pathPoints += points;
        if ((pointsLeft -= points) < 0 || pathPoints > MAX_PATH_POINTS)
            throw new LimitError(`SVG too complex: its paths are made of more points than a render of this size allows (${MAX_PATH_POINTS} in a path, ${MAX_POINTS} and ${POINTS_PER_PIXEL} per output pixel in all)`);
    };
}

// what a command of a glyph outline costs: the outlines of the texts are kept until the render ends, about 250 bytes a
// command, so 2^21 of them at the smallest outputs (some 500 MB), more at larger ones
const GLYPH_COMMAND_POINTS = 16;

/** charges points to the render's budget, without the limit of one path */
function chargePoints(points: number): void {
    if ((pointsLeft -= points) < 0) pointCounter()(0);
}

function parsePath(d: string): PathCommand[] {
    const path: PathCommand[] = [];
    // (the curves of arcs count, before they are made: an arc between far-apart ends was 1024 curves a turn)
    const count = pointCounter();
    // numbers stay strings so compact arc flags can be split later
    const items: Array<string | { command: string }> = [];
    // (anything but separators between the tokens ends the path data there)
    let end = 0;
    for (const m of d.matchAll(PATH_TOKENS)) {
        if (m.index !== end && !/^[\s,]*$/.test(d.slice(end, m.index))) break;
        end = m.index + m[0].length;
        items.push(m[1] ? { command: m[1] } : m[2]);
    }
    // (reading takes about the time of flattening 2 points a number or command: it counts against the render's points,
    // so a path read again and again, the copies of one not kept, or many different ones, is bounded like its points)
    chargePoints(2 * items.length);

    let i = 0;
    let command: string | null = null;
    let x = 0, y = 0, sx = 0, sy = 0;
    let lastControlX = 0, lastControlY = 0, lastCommand = '';

    const number = (): number => typeof items[i] === 'string' ? parseFloat(items[i++] as string) : NaN;
    const flag = (): number => {
        // flags may be written without separators, e.g. "a1 1 0 00 1 1"
        const v = items[i];
        if (typeof v !== 'string' || (v[0] !== '0' && v[0] !== '1')) return NaN;
        if (v.length === 1) i++;
        else items[i] = v.slice(1);
        return +v[0];
    };

    while (i < items.length) {
        if (typeof items[i] === 'object') command = (items[i++] as { command: string }).command;
        else if (command === null) return path; // path data must start with a command
        else if (command === 'M') command = 'L';
        else if (command === 'm') command = 'l';
        else if (command === 'Z' || command === 'z') return path;

        const relative = command === command.toLowerCase();
        const ox = relative ? x : 0, oy = relative ? y : 0;
        const upper = command.toUpperCase();

        if (upper === 'Z') {
            path.push(['Z']);
            x = sx;
            y = sy;
            lastCommand = 'Z';
            continue;
        }

        if (!path.length && upper !== 'M') return path;

        if (upper === 'M') {
            const nx = number() + ox, ny = number() + oy;
            if (isNaN(nx) || isNaN(ny)) return path;
            x = sx = nx;
            y = sy = ny;
            path.push(['M', x, y]);
        } else if (upper === 'L') {
            const nx = number() + ox, ny = number() + oy;
            if (isNaN(nx) || isNaN(ny)) return path;
            x = nx;
            y = ny;
            path.push(['L', x, y]);
        } else if (upper === 'H') {
            const nx = number() + ox;
            if (isNaN(nx)) return path;
            x = nx;
            path.push(['L', x, y]);
        } else if (upper === 'V') {
            const ny = number() + oy;
            if (isNaN(ny)) return path;
            y = ny;
            path.push(['L', x, y]);
        } else if (upper === 'C' || upper === 'S') {
            let c1x, c1y;
            if (upper === 'S') {
                const smooth = lastCommand === 'C' || lastCommand === 'S';
                c1x = smooth ? 2 * x - lastControlX : x;
                c1y = smooth ? 2 * y - lastControlY : y;
            } else {
                c1x = number() + ox;
                c1y = number() + oy;
            }
            const c2x = number() + ox, c2y = number() + oy;
            const nx = number() + ox, ny = number() + oy;
            if ([c1x, c1y, c2x, c2y, nx, ny].some(isNaN)) return path;
            path.push(['C', c1x, c1y, c2x, c2y, nx, ny]);
            lastControlX = c2x;
            lastControlY = c2y;
            x = nx;
            y = ny;
        } else if (upper === 'Q' || upper === 'T') {
            let cx, cy;
            if (upper === 'T') {
                const smooth = lastCommand === 'Q' || lastCommand === 'T';
                cx = smooth ? 2 * x - lastControlX : x;
                cy = smooth ? 2 * y - lastControlY : y;
            } else {
                cx = number() + ox;
                cy = number() + oy;
            }
            const nx = number() + ox, ny = number() + oy;
            if ([cx, cy, nx, ny].some(isNaN)) return path;
            path.push(['C', x + 2 / 3 * (cx - x), y + 2 / 3 * (cy - y), nx + 2 / 3 * (cx - nx), ny + 2 / 3 * (cy - ny), nx, ny]);
            lastControlX = cx;
            lastControlY = cy;
            x = nx;
            y = ny;
        } else if (upper === 'A') {
            const rx = number(), ry = number(), rotation = number();
            const large = flag(), sweep = flag();
            const nx = number() + ox, ny = number() + oy;
            if ([rx, ry, rotation, large, sweep, nx, ny].some(isNaN)) return path;
            arcToCubics(path, x, y, rx, ry, rotation, large, sweep, nx, ny, count);
            x = nx;
            y = ny;
        } else return path;

        lastCommand = upper;
    }

    return path;
}

// SVG implementation notes F.6.5: endpoint to center parameterization, split into <= 90 degree cubic segments
function arcToCubics(path: PathCommand[], x1: number, y1: number, rx: number, ry: number, rotation: number, large: number, sweep: number, x2: number, y2: number, count: (points: number) => void = () => {}): void {
    if (x1 === x2 && y1 === y2) return;
    rx = Math.abs(rx);
    ry = Math.abs(ry);
    if (!rx || !ry) {
        path.push(['L', x2, y2]);
        return;
    }

    const phi = rotation * Math.PI / 180;
    const cos = Math.cos(phi), sin = Math.sin(phi);
    const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
    const x1p = cos * dx + sin * dy, y1p = -sin * dx + cos * dy;

    const lambda = x1p * x1p / (rx * rx) + y1p * y1p / (ry * ry);
    if (lambda > 1) {
        rx *= Math.sqrt(lambda);
        ry *= Math.sqrt(lambda);
    }

    const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
    const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
    let coefficient = Math.sqrt(Math.max(0, num / den));
    if (large === sweep) coefficient = -coefficient;

    const cxp = coefficient * rx * y1p / ry, cyp = -coefficient * ry * x1p / rx;
    const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
    const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;

    const angle = (ux: number, uy: number, vx: number, vy: number): number => {
        const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
        return a;
    };

    const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    let delta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!sweep && delta > 0) delta -= 2 * Math.PI;
    else if (sweep && delta < 0) delta += 2 * Math.PI;

    // as many cubics as kurbo makes for usvg (at a tolerance of 0.1), which places mid markers at their ends
    // (at most 64 a turn, from a radius of about 6e9, more than any output resolves: an arc between far-apart ends gets
    // a radius of half their distance, and the count grew with it without a limit)
    const perTurn = Math.min(Math.max(Math.pow(1.1163 * Math.max(rx, ry) / 0.1, 1 / 6), 3.999999), 64);
    const segments = Math.max(1, Math.ceil(perTurn * Math.abs(delta) / (2 * Math.PI)));
    // (a curve's command takes the memory of about 4 points)
    count(4 * segments);
    const step = delta / segments;
    const k = 4 / 3 * Math.tan(step / 4);

    const point = (t: number): [number, number] => [cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos];
    const derivative = (t: number): [number, number] => [-rx * Math.sin(t) * cos - ry * Math.cos(t) * sin, -rx * Math.sin(t) * sin + ry * Math.cos(t) * cos];

    let t = theta1;
    for (let i = 0; i < segments; i++) {
        const t2 = t + step;
        const [px, py] = point(t), [qx, qy] = i === segments - 1 ? [x2, y2] : point(t2);
        const [dpx, dpy] = derivative(t), [dqx, dqy] = derivative(t2);
        path.push(['C', px + k * dpx, py + k * dpy, qx - k * dqx, qy - k * dqy, qx, qy]);
        t = t2;
    }
}

// flattens path commands into polylines: [{points: [x, y, ...], closed}]
function flatten(path: PathCommand[], tolerance: number): Subpath[] {
    // (a text's glyphs aren't held to the limit of one path: their outlines count against the render's budget already)
    const count = glyphPaths.has(path) ? chargePoints : pointCounter();
    const subpaths: Subpath[] = [];
    let current: Subpath | null = null;
    let x = 0, y = 0, sx = 0, sy = 0;

    const start = (px: number, py: number): Subpath => {
        const subpath = { points: [px, py], closed: false };
        subpaths.push(subpath);
        return subpath;
    };

    for (const command of path) {
        switch (command[0]) {
            case 'M':
                x = sx = command[1];
                y = sy = command[2];
                count(1);
                current = start(x, y);
                break;
            case 'L':
                count(1);
                if (!current) current = start(x, y);
                x = command[1];
                y = command[2];
                current.points.push(x, y);
                break;
            case 'C': {
                if (!current) current = start(x, y);
                const c1x = command[1], c1y = command[2], c2x = command[3], c2y = command[4], ex = command[5], ey = command[6];
                const ddx = Math.max(Math.abs(x - 2 * c1x + c2x), Math.abs(c1x - 2 * c2x + ex));
                const ddy = Math.max(Math.abs(y - 2 * c1y + c2y), Math.abs(c1y - 2 * c2y + ey));
                const n = Math.min(512, Math.max(1, Math.ceil(Math.sqrt(0.75 * Math.hypot(ddx, ddy) / tolerance))));
                count(n);
                for (let i = 1; i <= n; i++) {
                    const t = i / n, mt = 1 - t;
                    current.points.push(
                        mt * mt * mt * x + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * ex,
                        mt * mt * mt * y + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * ey
                    );
                }
                x = ex;
                y = ey;
                break;
            }
            case 'Z':
                if (current) {
                    current.closed = true;
                    x = sx;
                    y = sy;
                    current = null;
                }
                break;
        }
    }

    return subpaths;
}

// whether a bounding box is missing or has no width or height (up to the rounding of flattened curves)
function noArea(bbox: BBox | null): boolean {
    if (!bbox) return true;
    const epsilon = 1e-9 * Math.max(1, Math.abs(bbox.x), Math.abs(bbox.y));
    return !(bbox.width > epsilon) || !(bbox.height > epsilon);
}

function boundingBox(subpaths: Array<{ points: number[] }>): BBox | null {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const { points } of subpaths)
        for (let i = 0; i < points.length; i += 2) {
            minX = Math.min(minX, points[i]);
            maxX = Math.max(maxX, points[i]);
            minY = Math.min(minY, points[i + 1]);
            maxY = Math.max(maxY, points[i + 1]);
        }
    return minX === Infinity ? null : { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function union(a: BBox, b: BBox): BBox {
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

function transformPoints(points: number[], m: Matrix): number[] {
    const out = new Array<number>(points.length);
    for (let i = 0; i < points.length; i += 2) {
        const x = points[i], y = points[i + 1];
        out[i] = m[0] * x + m[2] * y + m[4];
        out[i + 1] = m[1] * x + m[3] * y + m[5];
    }
    return out;
}

// the length of polylines
function lengthOf(subpaths: Subpath[]): number {
    let length = 0;
    for (const { points, closed } of subpaths) {
        const pts = closed ? [...points, points[0], points[1]] : points;
        for (let i = 0; i + 3 < pts.length; i += 2) length += Math.hypot(pts[i + 2] - pts[i], pts[i + 3] - pts[i + 1]);
    }
    return length;
}

// what a shape's dashes are scaled by: its length by the one its pathLength says it has. Like in browsers a negative one
// is ignored, 0 scales them infinitely, and so does one that isn't a number
function pathLengthScale(node: XNode, subpaths: Subpath[]): number {
    const value = node.attrs.pathLength;
    if (value === undefined || !GEOMETRY.has(node.name)) return 1;
    const given = parsePlainNumber(value) ?? 0;
    if (given < 0) return 1;
    return given === 0 || given === Infinity ? Infinity : lengthOf(subpaths) / given || 1;
}

// splits polylines into dashes, the ones visible says can be seen, as they are made (a path can have a million)
function* dash(subpaths: Subpath[], pattern: number[], offset: number, visible: (points: number[]) => boolean = () => true): Generator<Subpath> {
    const total = pattern.reduce((a, b) => a + b, 0);

    // too many dashes stroke the path solid, as Skia does (they'd take any amount of memory)
    if (!(lengthOf(subpaths) / total * pattern.length <= MAX_DASHES)) {
        yield* subpaths;
        return;
    }

    for (const { points, closed } of subpaths) {
        const pts = closed ? [...points, points[0], points[1]] : points;

        let index = 0;
        let remaining = ((offset % total) + total) % total;
        // (a zero length dash at the start is a dot there)
        while (remaining > pattern[index] || (remaining === pattern[index] && remaining > 0)) {
            remaining -= pattern[index];
            index = (index + 1) % pattern.length;
        }
        remaining = pattern[index] - remaining;

        let on = index % 2 === 0;
        let current: number[] | null = on ? [pts[0], pts[1]] : null;

        for (let i = 0; i + 3 < pts.length; i += 2) {
            let ax = pts[i], ay = pts[i + 1];
            const bx = pts[i + 2], by = pts[i + 3];
            let length = Math.hypot(bx - ax, by - ay);

            while (length > 0) {
                if (remaining >= length) {
                    remaining -= length;
                    if (on && current) current.push(bx, by);
                    length = 0;
                } else {
                    const t = remaining / length;
                    const mx = ax + (bx - ax) * t, my = ay + (by - ay) * t;
                    if (on) {
                        if (current) {
                            current.push(mx, my);
                            if (visible(current)) yield { points: current, closed: false, direction: [(bx - ax) / length, (by - ay) / length] };
                        }
                        current = null;
                    } else current = [mx, my];
                    on = !on;
                    length -= remaining;
                    ax = mx;
                    ay = my;
                    index = (index + 1) % pattern.length;
                    remaining = pattern[index];
                }
            }
        }

        if (on && current && current.length >= 4 && visible(current)) yield { points: current, closed: false };
    }
}

// builds fill polygons (counter-clockwise, to be filled nonzero) for stroked polylines
function strokePolygons(subpaths: Subpath[], halfWidth: number, cap: string | undefined, join: string | undefined, miterLimit: number, tolerance: number): number[][] {
    const polygons: number[][] = [];
    const add = (polygon: number[]): void => {
        let area = 0;
        for (let i = 0, n = polygon.length; i < n; i += 2) {
            const j = (i + 2) % n;
            area += polygon[i] * polygon[j + 1] - polygon[j] * polygon[i + 1];
        }
        if (area < 0) {
            const reversed = [];
            for (let i = polygon.length - 2; i >= 0; i -= 2) reversed.push(polygon[i], polygon[i + 1]);
            polygon = reversed;
        }
        polygons.push(polygon);
    };

    const circleSegments = Math.max(8, Math.min(256, Math.ceil(Math.PI / Math.acos(Math.max(-1, 1 - tolerance / halfWidth)))));
    const circle = (cx: number, cy: number): void => {
        const polygon = [];
        for (let i = 0; i < circleSegments; i++) {
            const a = i / circleSegments * 2 * Math.PI;
            polygon.push(cx + Math.cos(a) * halfWidth, cy + Math.sin(a) * halfWidth);
        }
        add(polygon);
    };

    for (const { points: raw, closed, direction } of subpaths) {
        // drop consecutive duplicate points
        const points = [raw[0], raw[1]];
        for (let i = 2; i < raw.length; i += 2)
            if (Math.abs(raw[i] - points[points.length - 2]) > 1e-9 || Math.abs(raw[i + 1] - points[points.length - 1]) > 1e-9) points.push(raw[i], raw[i + 1]);
        if (closed && points.length > 4 && Math.abs(points[0] - points[points.length - 2]) < 1e-9 && Math.abs(points[1] - points[points.length - 1]) < 1e-9)
            points.length -= 2;

        const n = points.length >> 1;
        if (n === 1) {
            // zero length subpaths only produce caps
            const [x, y] = points;
            const [dx, dy] = direction ? [direction[0] * halfWidth, direction[1] * halfWidth] : [halfWidth, 0];
            if (cap === 'round') circle(x, y);
            else if (cap === 'square') add([x - dx + dy, y - dy - dx, x + dx + dy, y + dy - dx, x + dx - dy, y + dy + dx, x - dx - dy, y - dy + dx]);
            continue;
        }

        const segmentCount = closed ? n : n - 1;
        const directions = [];
        for (let i = 0; i < segmentCount; i++) {
            const ax = points[i * 2], ay = points[i * 2 + 1];
            const j = (i + 1) % n;
            const dx = points[j * 2] - ax, dy = points[j * 2 + 1] - ay;
            const length = Math.hypot(dx, dy);
            directions.push([dx / length, dy / length]);

            const nx = -dy / length * halfWidth, ny = dx / length * halfWidth;
            const bx = points[j * 2], by = points[j * 2 + 1];
            add([ax + nx, ay + ny, bx + nx, by + ny, bx - nx, by - ny, ax - nx, ay - ny]);
        }

        // joins between consecutive segments
        for (let i = closed ? 0 : 1; i < (closed ? segmentCount : n - 1); i++) {
            const prev = directions[(i - 1 + segmentCount) % segmentCount], next = directions[i % segmentCount];
            const vx = points[i * 2], vy = points[i * 2 + 1];
            const cross = prev[0] * next[1] - prev[1] * next[0];
            const dot = prev[0] * next[0] + prev[1] * next[1];
            if (Math.abs(cross) < 1e-9 && dot > 0) continue;

            // the outer side of the turn
            const side = cross > 0 ? -1 : 1;

            if (join === 'round') {
                // the wedge of the circle on the outer side, between the two segments' normals (the rest of the circle
                // lies in the segments: a whole circle per vertex made 256 points of every one of a curve's thousands)
                const turn = Math.acos(Math.max(-1, Math.min(1, dot)));
                const steps = Math.max(1, Math.ceil(turn / (2 * Math.PI / circleSegments)));
                const start = Math.atan2(side * prev[0], side * -prev[1]), sweep = side === -1 ? turn : -turn;
                const wedge = [vx, vy];
                for (let k = 0; k <= steps; k++) {
                    const a = start + sweep * k / steps;
                    wedge.push(vx + Math.cos(a) * halfWidth, vy + Math.sin(a) * halfWidth);
                }
                add(wedge);
                continue;
            }

            const ax = vx + side * -prev[1] * halfWidth, ay = vy + side * prev[0] * halfWidth;
            const bx = vx + side * -next[1] * halfWidth, by = vy + side * next[0] * halfWidth;

            const theta = Math.acos(Math.max(-1, Math.min(1, dot)));
            const ratio = 1 / Math.sin((Math.PI - theta) / 2);
            if ((join === 'miter' || join === 'miter-clip' || join === 'arcs') && ratio <= miterLimit && Math.abs(cross) > 1e-9) {
                // intersection of the two offset lines
                const t = ((bx - ax) * next[1] - (by - ay) * next[0]) / (prev[0] * next[1] - prev[1] * next[0]);
                add([vx, vy, ax, ay, ax + prev[0] * t, ay + prev[1] * t, bx, by]);
            } else add([vx, vy, ax, ay, bx, by]);
        }

        if (!closed) {
            for (const [index, direction, sign] of [[0, directions[0], -1], [n - 1, directions[segmentCount - 1], 1]] as Array<[number, number[], number]>) {
                const x = points[index * 2], y = points[index * 2 + 1];
                if (cap === 'round') circle(x, y);
                else if (cap === 'square') {
                    const dx = direction[0] * halfWidth * sign, dy = direction[1] * halfWidth * sign;
                    const nx = -direction[1] * halfWidth, ny = direction[0] * halfWidth;
                    add([x + nx, y + ny, x + nx + dx, y + ny + dy, x - nx + dx, y - ny + dy, x - nx, y - ny]);
                }
            }
        }
    }

    return polygons;
}

// ---------------------------------------------------------------------------
// values
// ---------------------------------------------------------------------------


function parseTransform(value: string): Matrix {
    spendLong(value, 8);
    let matrix = [1, 0, 0, 1, 0, 0];
    const functions = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^()]*)\)/g;

    for (const [, name, args] of value.matchAll(functions)) {
        const a = parseNumberList(args);
        let m: Matrix = [1, 0, 0, 1, 0, 0];
        switch (name) {
            case 'matrix': if (a.length !== 6) return [1, 0, 0, 1, 0, 0]; m = a; break;
            case 'translate': m = [1, 0, 0, 1, a[0] || 0, a[1] || 0]; break;
            case 'scale': m = [a[0], 0, 0, a.length > 1 ? a[1] : a[0], 0, 0]; break;
            case 'rotate': {
                const r = (a[0] || 0) * Math.PI / 180;
                const cos = Math.cos(r), sin = Math.sin(r);
                m = [cos, sin, -sin, cos, 0, 0];
                if (a.length === 3) m = multiply(multiply([1, 0, 0, 1, a[1], a[2]], m), [1, 0, 0, 1, -a[1], -a[2]]);
                break;
            }
            case 'skewX': m = [1, 0, Math.tan((a[0] || 0) * Math.PI / 180), 1, 0, 0]; break;
            case 'skewY': m = [1, Math.tan((a[0] || 0) * Math.PI / 180), 0, 1, 0, 0]; break;
        }
        if (m.some(v => !isFinite(v))) return [1, 0, 0, 1, 0, 0];
        matrix = multiply(matrix, m);
    }

    return matrix;
}

// the font shorthand (CSS only): style, variant, weight and stretch in any order (the others reset), size (with an
// ignored line height) and families; null if invalid
function fontShorthand(value: string): Record<string, string> | null {
    const out: Record<string, string> = { 'font-style': 'normal', 'font-variant': 'normal', 'font-weight': 'normal', 'font-stretch': 'normal', 'font-kerning': 'auto' };
    if (CSS_WIDE.has(value)) {
        for (const name of [...Object.keys(out), 'font-size', 'font-family']) out[name] = value;
        return out;
    }
    const tokens = value.trim().split(/\s+/);
    let i = 0;
    for (; i < tokens.length; i++) {
        const t = tokens[i].toLowerCase();
        if (t === 'normal') continue;
        if (t === 'italic' || t === 'oblique') out['font-style'] = t;
        else if (t === 'small-caps') out['font-variant'] = t;
        else if (/^(bold|bolder|lighter|[1-9]00)$/.test(t)) out['font-weight'] = t;
        else if (/^(ultra|extra|semi)?-?(condensed|expanded)$/.test(t)) out['font-stretch'] = t;
        else break;
    }
    const size = tokens[i]?.split('/')[0].toLowerCase();
    const family = tokens.slice(i + 1).join(' ');
    if (!size || !family || !(LENGTH.test(size) || /^(xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)$/.test(size))) return null;
    out['font-size'] = size;
    out['font-family'] = family;
    return out;
}

// a font-size in pixels: lengths (em, ex and percentages of the parent's), keywords (medium is 16 pixels, 1.2 times
// as large per step, smaller and larger relative to the parent's); invalid values keep the parent's
function fontSize(value: string, parent: number): number {
    const v = value.trim();
    const steps: Record<string, number> = { 'xx-small': -3, 'x-small': -2, small: -1, medium: 0, large: 1, 'x-large': 2, 'xx-large': 3 };
    if (v in steps) return 16 * 1.2 ** steps[v];
    if (v === 'smaller') return parent / 1.2;
    if (v === 'larger') return parent * 1.2;
    const match = LENGTH.exec(v);
    if (!match) return parent;
    const n = parseFloat(match[1]);
    return match[2] === '%' ? n * parent / 100 : match[2] === 'em' ? n * parent : match[2] === 'ex' ? n * parent / 2 : parseLength(v, null, parent);
}

// the most bytes the WOFF fonts of a document may decompress to (the largest fonts, of all CJK glyphs, have some 30 MB)
const MAX_FONT_BYTES = 2 ** 28;

// the url(...) of a value that are closed and correctly quoted, as a list: a regular expression looking for them runs to
// the end from each of many unclosed ones
function closedURLs(value: string): string {
    const urls: string[] = [], start = /url\(\s*(['"]?)/gi, special = /['")]/g;
    let next = -1;
    for (let match = start.exec(value); match; match = start.exec(value)) {
        const from = start.lastIndex;
        if (next < from) {
            special.lastIndex = from;
            next = special.exec(value)?.index ?? value.length;
        }
        if (next === value.length) break;
        let end = next;
        if (match[1]) {
            if (value[end++] !== match[1]) continue;
            while (end < value.length && /\s/.test(value[end])) end++;
        }
        if (value[end] !== ')') continue;
        urls.push(value.slice(match.index, end + 1));
        start.lastIndex = end + 1;
    }
    return urls.join(' ');
}

// the fonts of @font-face rules: TrueType, OpenType and WOFF ones in data: URIs, with their family, weight and style
function embeddedFonts(css: string): FontFace[] {
    const faces: FontFace[] = [];
    // (what WOFFs decompress to, in all: each can be 1000 times its size)
    let expanded = 0;
    css = stripComments(css);
    for (let at = css.search(/@font-face\s*\{/i); at >= 0;) {
        const open = css.indexOf('{', at), end = blockEnd(css, open);
        const declarations = parseDeclarations(css.slice(open + 1, end));
        const d = { ...declarations.normal, ...declarations.important };
        if (d.src) d.src = closedURLs(d.src);
        const family = parseFontFamilies(d['font-family'] ?? '')[0];
        const weight = d['font-weight'] === 'bold' ? 700 : /^\d+$/.test(d['font-weight'] ?? '') ? Number(d['font-weight']) : 400;
        const style = d['font-style'] === 'italic' || d['font-style'] === 'oblique' ? d['font-style'] as FontStyle : 'normal';
        if (family) for (const [, , url] of (d.src ?? '').matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi)) {
            const uri = dataURI(url);
            if (!uri) continue;
            const face = fontFace(uri.data, { family, weight, style });
            if (face) {
                if ((expanded += Math.max(0, face.font.data.length - uri.data.length)) > MAX_FONT_BYTES)
                    throw new LimitError(`SVG too complex: its fonts decompress to more than ${MAX_FONT_BYTES} bytes`);
                faces.push(face);
                break;
            }
        }
        const next = css.slice(end + 1).search(/@font-face\s*\{/i);
        at = next < 0 ? -1 : end + 1 + next;
    }
    return faces;
}

// the functions of a list like 'url(#id) drop-shadow(1px 1px rgb(0, 0, 255))', null if there's anything else in it or one
// isn't closed. Scanned once, nested parentheses are counted (a url ends at the first closing one)
function functionList(value: string): string[] | null {
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
        if (/\s/.test(value[i])) continue;
        const start = i;
        while (i < value.length && /[a-z-]/.test(value[i])) i++;
        if (i === start || value[i] !== '(') return null;
        if (value.slice(start, i) === 'url') i = value.indexOf(')', i);
        else for (let depth = 0; i < value.length; i++) {
            if (value[i] === '(') depth++;
            else if (value[i] === ')' && !--depth) break;
        }
        if (i < 0 || i >= value.length) return null;
        items.push(value.slice(start, i + 1));
    }
    return items;
}

// an element's transform around its transform-origin
function transformOf(style: Style, viewport: Viewport, fallback?: string): Matrix {
    return originTransform(style.transform as string, style['transform-origin'] ?? fallback, viewport, parseNumber(style['font-size'], 16));
}

function originTransform(transform: string, origin: string | undefined, viewport: Viewport, fontSize = 16): Matrix {
    const matrix = parseTransform(transform);
    const at = origin ? parseOrigin(origin, viewport, fontSize) : null;
    return at ? multiply(multiply([1, 0, 0, 1, at[0], at[1]], matrix), [1, 0, 0, 1, -at[0], -at[1]]) : matrix;
}

const ORIGIN_KEYWORDS: Record<string, ['x' | 'y' | null, string]> = { left: ['x', '0%'], right: ['x', '100%'], top: ['y', '0%'], bottom: ['y', '100%'], center: [null, '50%'] };

// transform-origin: one or two keywords or lengths (x first unless a keyword says otherwise), and an ignored z length
function parseOrigin(value: string, viewport: Viewport, fontSize: number): [number, number] | null {
    const parts = value.trim().split(/\s+/);
    if (parts.length > 3 || (parts.length === 3 && !LENGTH.test(parts[2]))) return null;
    const terms = parts.slice(0, 2).map(part => {
        const keyword = ORIGIN_KEYWORDS[part];
        return keyword ? { axis: keyword[0], value: keyword[1] } : LENGTH.test(part) ? { axis: null, value: part } : null;
    });
    if (terms.some(term => !term)) return null;
    const center = { axis: null, value: '50%' };
    let [x, y] = terms as { axis: 'x' | 'y' | null, value: string }[];
    if (!y) [x, y] = x.axis === 'y' ? [center, x] : [x, center];
    else if (x.axis === 'y' || y.axis === 'x') [x, y] = [y, x];
    if (x.axis === 'y' || y.axis === 'x') return null;
    return [parseLength(x.value, viewport, fontSize, 'x'), parseLength(y.value, viewport, fontSize, 'y')];
}

// the order fill, stroke and markers are painted in: the ones given, then the others in their normal order
function paintOrder(value: string | undefined): ('fill' | 'stroke' | 'markers')[] {
    const normal = ['fill', 'stroke', 'markers'] as const;
    spendLong(value);
    const given = value && value !== 'normal' ? value.trim().split(/\s+/) : [];
    if (given.some((part, i) => !(normal as readonly string[]).includes(part) || given.indexOf(part) !== i)) return [...normal];
    return [...given as typeof normal[number][], ...normal.filter(part => !given.includes(part))];
}

// whether an element's content isn't clipped to its viewport (inherit takes the parent's value: by default hidden for
// elements establishing viewports except the root, visible for others)
function overflowVisible(node: XNode): boolean {
    let value = node.attrs.overflow?.trim().toLowerCase();
    for (let p = node.parent; value === 'inherit'; p = p.parent) {
        if (!p || p.name === '#root') return true;
        value = p.attrs.overflow?.trim().toLowerCase() ?? (/^(svg|symbol|marker|pattern)$/.test(p.name) && p.parent && p.parent.name !== '#root' ? 'hidden' : 'visible');
    }
    return value === 'visible' || value === 'auto' || value === 'initial' || value === 'unset';
}

function parseViewBox(value: string | undefined): number[] | null {
    if (!value) return null;
    const v = parseNumberList(value);
    return v.length === 4 && v[2] > 0 && v[3] > 0 ? v : null;
}

function viewBoxTransform([vx, vy, vw, vh]: number[], width: number, height: number, preserve = 'xMidYMid meet'): Matrix {
    spendLong(preserve);
    const parts = preserve.trim().split(/\s+/);
    const align = parts[0] === 'defer' ? parts[1] : parts[0];
    const slice = parts[parts.length - 1] === 'slice';

    let sx = width / vw, sy = height / vh;
    if (align === 'none') return [sx, 0, 0, sy, -vx * sx, -vy * sy];

    sx = sy = slice ? Math.max(sx, sy) : Math.min(sx, sy);
    let tx = -vx * sx, ty = -vy * sy;
    const extraX = width - vw * sx, extraY = height - vh * sy;

    if (/xMid/.test(align)) tx += extraX / 2;
    else if (/xMax/.test(align)) tx += extraX;
    if (/YMid/.test(align)) ty += extraY / 2;
    else if (/YMax/.test(align)) ty += extraY;
    if (!/^x(Min|Mid|Max)Y(Min|Mid|Max)$/.test(align)) {
        tx = -vx * sx + extraX / 2;
        ty = -vy * sy + extraY / 2;
    }

    return [sx, 0, 0, sy, tx, ty];
}

const UNITS: Record<string, number> = { px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96 };

// a number (its alternatives can't match the same digits in two ways, so failing matches don't backtrack
// quadratically)
const NUMBER = String.raw`[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?`;
const LENGTH = new RegExp(`^(${NUMBER})\\s*(px|pt|pc|mm|cm|in|em|ex|%)?$`);
const NUMBER_OR_PERCENTAGE = new RegExp(`^(${NUMBER})\\s*(%?)$`);
const NUMBERS = new RegExp(NUMBER, 'g');
const PATH_TOKENS = new RegExp(`([MmZzLlHhVvCcSsQqTtAa])|(${NUMBER})`, 'g');

function parseLength(value: string | undefined, viewport: Viewport | null, fontSize = 16, axis: 'x' | 'y' | 'diagonal' = 'x'): number {
    if (value === undefined || value === null) return 0;
    spendLong(value);
    const match = LENGTH.exec(String(value).trim());
    if (!match) return 0;

    const number = parseFloat(match[1]);
    const unit = match[2];
    if (!unit) return number;
    if (unit === 'em') return number * fontSize;
    if (unit === 'ex') return number * fontSize / 2;
    if (unit === '%') {
        if (!viewport) return 0;
        const reference = axis === 'x' ? viewport.width : axis === 'y' ? viewport.height
            : Math.hypot(viewport.width, viewport.height) / Math.SQRT2;
        return number / 100 * reference;
    }
    return number * UNITS[unit];
}

function parseNumber(value: string | undefined, fallback: number): number {
    const v = parseStrictNumber(value);
    return v === null ? fallback : v;
}

// a number or percentage (as a fraction), null for anything else
function parseStrictNumber(value: string | undefined): number | null {
    if (value === undefined || value === null) return null;
    spendLong(value);
    const match = NUMBER_OR_PERCENTAGE.exec(String(value).trim());
    if (!match) return null;
    return match[2] ? parseFloat(match[1]) / 100 : parseFloat(match[1]);
}

function parseNumberList(value: string): number[] {
    spendLong(value);
    return [...String(value).matchAll(NUMBERS)].map(m => parseFloat(m[0]));
}

function parseDashArray(value: string | undefined, viewport: Viewport, fontSize: number): number[] | null {
    if (!value || value === 'none') return null;
    // (read for each shape stroked with it)
    spendLong(value, 16);
    let dashes = value.split(/[\s,]+/).filter(Boolean).map(v => parseLength(v, viewport, fontSize, 'diagonal'));
    if (!dashes.length || dashes.some(d => d < 0 || isNaN(d))) return null;
    if (dashes.length % 2) dashes = [...dashes, ...dashes];
    return dashes.reduce((a, b) => a + b, 0) > 0 ? dashes : null;
}

function clamp01(v: number): number {
    return v < 0 ? 0 : v > 1 ? 1 : v;
}

// returns [r, g, b, a] with components in [0, 1], or null
function parseColor(value: string | undefined): Color | null {
    if (!value) return null;
    value = value.trim().toLowerCase();
    if (value === 'transparent') return [0, 0, 0, 0];

    let match = /^#([0-9a-f]{3,8})$/.exec(value);
    if (match) {
        const hex = match[1];
        if (hex.length === 3 || hex.length === 4) return [...hex].map(c => parseInt(c + c, 16) / 255).concat(hex.length === 3 ? [1] : []);
        if (hex.length === 6 || hex.length === 8) return [0, 2, 4, 6].slice(0, hex.length / 2).map(i => parseInt(hex.slice(i, i + 2), 16) / 255).concat(hex.length === 6 ? [1] : []);
        return null;
    }

    match = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(value);
    if (match) {
        const parts = match[2].split(/\s*[,/]\s*|\s+/).filter(Boolean);
        if (parts.length < 3) return null;
        const alpha = parts.length > 3 ? clamp01(parseNumber(parts[3], 1)) : 1;

        if (match[1].startsWith('rgb')) {
            const channel = (p: string): number => clamp01(/%$/.test(p) ? parseFloat(p) / 100 : parseFloat(p) / 255);
            return [channel(parts[0]), channel(parts[1]), channel(parts[2]), alpha];
        }

        // (a hue without a unit is in degrees)
        const angle = /(turn|rad)$/.test(parts[0]) ? parseAngleStrict(parts[0]) ?? NaN : parseFloat(parts[0]);
        const h = (((angle % 360) + 360) % 360) / 360;
        const s = clamp01(parseFloat(parts[1]) / 100), l = clamp01(parseFloat(parts[2]) / 100);
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
        const hue = (t: number): number => {
            t = (t + 1) % 1;
            return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
        };
        return [hue(h + 1 / 3), hue(h), hue(h - 1 / 3), alpha];
    }

    const named = NAMED_COLORS[value];
    return named === undefined ? null : [(named >> 16 & 255) / 255, (named >> 8 & 255) / 255, (named & 255) / 255, 1];
}

const NAMED_COLORS: Record<string, number> = {
    aliceblue: 0xf0f8ff, antiquewhite: 0xfaebd7, aqua: 0x00ffff, aquamarine: 0x7fffd4, azure: 0xf0ffff, beige: 0xf5f5dc, bisque: 0xffe4c4,
    black: 0x000000, blanchedalmond: 0xffebcd, blue: 0x0000ff, blueviolet: 0x8a2be2, brown: 0xa52a2a, burlywood: 0xdeb887, cadetblue: 0x5f9ea0,
    chartreuse: 0x7fff00, chocolate: 0xd2691e, coral: 0xff7f50, cornflowerblue: 0x6495ed, cornsilk: 0xfff8dc, crimson: 0xdc143c, cyan: 0x00ffff,
    darkblue: 0x00008b, darkcyan: 0x008b8b, darkgoldenrod: 0xb8860b, darkgray: 0xa9a9a9, darkgreen: 0x006400, darkgrey: 0xa9a9a9, darkkhaki: 0xbdb76b,
    darkmagenta: 0x8b008b, darkolivegreen: 0x556b2f, darkorange: 0xff8c00, darkorchid: 0x9932cc, darkred: 0x8b0000, darksalmon: 0xe9967a,
    darkseagreen: 0x8fbc8f, darkslateblue: 0x483d8b, darkslategray: 0x2f4f4f, darkslategrey: 0x2f4f4f, darkturquoise: 0x00ced1, darkviolet: 0x9400d3,
    deeppink: 0xff1493, deepskyblue: 0x00bfff, dimgray: 0x696969, dimgrey: 0x696969, dodgerblue: 0x1e90ff, firebrick: 0xb22222, floralwhite: 0xfffaf0,
    forestgreen: 0x228b22, fuchsia: 0xff00ff, gainsboro: 0xdcdcdc, ghostwhite: 0xf8f8ff, gold: 0xffd700, goldenrod: 0xdaa520, gray: 0x808080,
    grey: 0x808080, green: 0x008000, greenyellow: 0xadff2f, honeydew: 0xf0fff0, hotpink: 0xff69b4, indianred: 0xcd5c5c, indigo: 0x4b0082,
    ivory: 0xfffff0, khaki: 0xf0e68c, lavender: 0xe6e6fa, lavenderblush: 0xfff0f5, lawngreen: 0x7cfc00, lemonchiffon: 0xfffacd, lightblue: 0xadd8e6,
    lightcoral: 0xf08080, lightcyan: 0xe0ffff, lightgoldenrodyellow: 0xfafad2, lightgray: 0xd3d3d3, lightgreen: 0x90ee90, lightgrey: 0xd3d3d3,
    lightpink: 0xffb6c1, lightsalmon: 0xffa07a, lightseagreen: 0x20b2aa, lightskyblue: 0x87cefa, lightslategray: 0x778899, lightslategrey: 0x778899,
    lightsteelblue: 0xb0c4de, lightyellow: 0xffffe0, lime: 0x00ff00, limegreen: 0x32cd32, linen: 0xfaf0e6, magenta: 0xff00ff, maroon: 0x800000,
    mediumaquamarine: 0x66cdaa, mediumblue: 0x0000cd, mediumorchid: 0xba55d3, mediumpurple: 0x9370db, mediumseagreen: 0x3cb371,
    mediumslateblue: 0x7b68ee, mediumspringgreen: 0x00fa9a, mediumturquoise: 0x48d1cc, mediumvioletred: 0xc71585, midnightblue: 0x191970,
    mintcream: 0xf5fffa, mistyrose: 0xffe4e1, moccasin: 0xffe4b5, navajowhite: 0xffdead, navy: 0x000080, oldlace: 0xfdf5e6, olive: 0x808000,
    olivedrab: 0x6b8e23, orange: 0xffa500, orangered: 0xff4500, orchid: 0xda70d6, palegoldenrod: 0xeee8aa, palegreen: 0x98fb98,
    paleturquoise: 0xafeeee, palevioletred: 0xdb7093, papayawhip: 0xffefd5, peachpuff: 0xffdab9, peru: 0xcd853f, pink: 0xffc0cb, plum: 0xdda0dd,
    powderblue: 0xb0e0e6, purple: 0x800080, rebeccapurple: 0x663399, red: 0xff0000, rosybrown: 0xbc8f8f, royalblue: 0x4169e1, saddlebrown: 0x8b4513,
    salmon: 0xfa8072, sandybrown: 0xf4a460, seagreen: 0x2e8b57, seashell: 0xfff5ee, sienna: 0xa0522d, silver: 0xc0c0c0, skyblue: 0x87ceeb,
    slateblue: 0x6a5acd, slategray: 0x708090, slategrey: 0x708090, snow: 0xfffafa, springgreen: 0x00ff7f, steelblue: 0x4682b4, tan: 0xd2b48c,
    teal: 0x008080, thistle: 0xd8bfd8, tomato: 0xff6347, turquoise: 0x40e0d0, violet: 0xee82ee, wheat: 0xf5deb3, white: 0xffffff,
    whitesmoke: 0xf5f5f5, yellow: 0xffff00, yellowgreen: 0x9acd32
};

