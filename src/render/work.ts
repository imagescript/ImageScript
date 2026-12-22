// limits of the work fonts take: their tables can refer to the same data again and again (subroutines, components,
// paints, lookups), so a few kilobytes can ask for any amount of it. Work is counted in units of about 5 ns: a byte of a
// charstring, a point's delta, an instruction. A glyph has a limit of its own (one above it is left empty, like a damaged
// one), and a render has one for all of its fonts together (a LimitError)

import { LimitError } from '../util/limits.ts';

/** what a path command of an outline counts: it takes some 150 bytes, for as long as the render runs */
export const COMMAND_WORK = 256;

// the most work of one glyph: its outline, its variation or its hinting (each has this limit), some 20 ms. The most complex
// ones of real fonts take a hundredth of it
const MAX_GLYPH_WORK = 2 ** 22;

// the most work of the fonts of one render, some 1-2 s, and what is added for each byte of the fonts (all glyphs of a font
// take up to 70 units a byte, 200 for a small one) and each pixel of the image
const MAX_WORK = 2 ** 28, WORK_PER_BYTE = 128, WORK_PER_PIXEL = 64;

// what is added for each character that's shaped, up to 2^32 in all: Nastaliq fonts take up to 23000 units a character,
// others some hundreds
const WORK_PER_CHARACTER = 2 ** 16, MAX_CHARACTER_WORK = 2 ** 32;

// the most pixels the layers of COLR version 1 glyphs take in one render (at 16 samples a pixel): 2^29 (some 3 s) and
// 512 for each pixel of the image, twice what an image full of the emoji of Noto Color Emoji takes
const MAX_LAYER_PIXELS = 2 ** 29, LAYER_PIXELS_PER_PIXEL = 512;

/** what the fonts of a render may still take */
export interface FontWork {
    left: number;
    layerPixels: number;
    /** what its characters may still add */
    characters: number;
    /** the fonts whose bytes are counted in it */
    fonts: Set<object>;
}

// of the render that runs (its code runs synchronously, or sets this again after it waited), null outside of one
let current: FontWork | null = null;

/** the budget of a new render, for an image of the given size (if it's known already, else see {@link addPixels}) */
export function newFontWork(pixels = 0): FontWork {
    const work = { left: MAX_WORK, layerPixels: MAX_LAYER_PIXELS, characters: MAX_CHARACTER_WORK, fonts: new Set<object>() };
    addPixels(work, pixels);
    return work;
}

/** adds what an image's pixels allow */
export function addPixels(work: FontWork, pixels: number): void {
    work.left += WORK_PER_PIXEL * pixels;
    work.layerPixels += LAYER_PIXELS_PER_PIXEL * pixels;
}

/** makes a budget the one of the code that runs from here on, returns the one before */
export function useFontWork(work: FontWork | null): FontWork | null {
    const previous = current;
    current = work;
    return previous;
}

/** adds what a font's size allows, once for each font of a render */
export function allowFont(font: object, bytes: number): void {
    if (!current || current.fonts.has(font)) return;
    current.fonts.add(font);
    current.left += WORK_PER_BYTE * bytes;
}

/** adds what the characters of a text allow, for each time they're shaped */
export function allowCharacters(count: number): void {
    if (!current) return;
    const units = Math.min(WORK_PER_CHARACTER * count, current.characters);
    current.characters -= units;
    current.left += units;
}

/** counts work against the render's budget, a LimitError when it's spent */
export function chargeFont(units: number): void {
    if (current && !((current.left -= units) >= 0))
        throw new LimitError('Text too complex: its fonts take more work (outlines, instructions, paints, substitutions) than a render of this size allows');
}

/** counts pixels of color glyphs' layers against the render's budget, a LimitError when it's spent */
export function chargeLayers(pixels: number): void {
    if (current && !((current.layerPixels -= pixels) >= 0))
        throw new LimitError('Text too complex: the layers of its color glyphs have more pixels than a render of this size allows');
}

/** thrown when a glyph is above its limit, see {@link limited} */
class TooComplex extends Error { }

/** ends the work on a glyph that is above a limit, see {@link limited} */
export function stopGlyph(): never {
    throw new TooComplex();
}

/** what a glyph may still take */
export class GlyphWork {
    left: number;

    constructor(limit = MAX_GLYPH_WORK) {
        this.left = limit;
    }

    /** counts work that is about to be done */
    spend(units: number): void {
        if (!((this.left -= units) >= 0)) this.stop();
    }

    /** ends the work on the glyph */
    stop(): never {
        stopGlyph();
    }
}

/**
 * Runs the work on a glyph within the limit of one, and counts it against the render's budget
 * @return what it returned, or `tooComplex` for a glyph above the limit
 */
export function limited<T>(run: (work: GlyphWork) => T, tooComplex: T, limit = MAX_GLYPH_WORK): T {
    const work = new GlyphWork(limit);
    let result = tooComplex;
    try {
        result = run(work);
    } catch (err) {
        if (!(err instanceof TooComplex)) {
            chargeFont(limit - Math.max(0, work.left));
            throw err;
        }
    }
    chargeFont(limit - Math.max(0, work.left));
    return result;
}
