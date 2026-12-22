const {Image} = require('..');

// Fonts whose tables refer to the same data again and again (subroutines, components, paints, lookups, ...): a few kilobytes
// that ask for any amount of work or memory. They end quickly, with an error or without the glyph, through renderText and
// through an SVG's @font-face. The fonts are built here: the characters from U+4E00 on are the glyphs from 1 on

const panic = message => {
    console.error(message);
    process.exit(1);
};

// (Bun's JavaScriptCore runs some of it several times slower than V8, and so does V8 when it counts coverage)
const LIMIT = 10000 * (process.versions.bun || process.env.NODE_V8_COVERAGE ? 4 : 1);

const u16 = (...values) => values.flatMap(v => [v >> 8 & 255, v & 255]);
const u24 = v => [v >> 16 & 255, v >> 8 & 255, v & 255];
const u32 = (...values) => values.flatMap(v => [v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255]);
// n times what make(i) returns, in one list
const times = (n, make) => {
    const out = [];
    for (let i = 0; i < n; i++) for (const byte of make(i)) out.push(byte);
    return out;
};

const sfnt = (tables, version = 0x00010000) => {
    const tags = Object.keys(tables).sort();
    const directory = [...u32(version), ...u16(tags.length, 0, 0, 0)];
    let offset = 12 + 16 * tags.length;
    const offsets = tags.map(tag => {
        const start = offset;
        directory.push(...Buffer.from(tag), ...u32(0, start, tables[tag].length));
        offset += tables[tag].length + 3 & ~3;
        return start;
    });
    const out = Buffer.alloc(offset);
    out.set(directory);
    tags.forEach((tag, i) => out.set(tables[tag], offsets[i]));
    return out;
};

// the tables every font needs, for a number of glyphs (1000 units per em, each glyph 600 wide)
const required = glyphs => ({
    head: [...u32(0x10000, 0, 0, 0x5f0f3cf5), ...u16(0, 1000), ...new Array(16).fill(0), ...u16(0, 0, 1000, 1000, 0, 8, 0, 1, 0)],
    hhea: [...u32(0x10000), ...u16(800, 0xff38, 0, 1000, 0, 0, 1000, 1, 0, 0, 0, 0, 0, 0, 0, 1)],
    hmtx: [...u16(600, 0), ...new Array(2 * (glyphs - 1)).fill(0)],
    maxp: [...u32(0x10000), ...u16(glyphs, ...new Array(13).fill(64))],
    cmap: [...u16(0, 1, 3, 10), ...u32(12), ...u16(12, 0), ...u32(28, 0, 1, 0x4e00, 0x4e00 + glyphs - 2, 1)]
});
const textOf = glyphs => String.fromCodePoint(...Array.from({length: glyphs}, (_, i) => 0x4e00 + i));

// glyf and loca
const outlines = glyphs => {
    const loca = u32(0), glyf = [];
    for (const glyph of glyphs) {
        glyf.push(...glyph, ...new Array(-glyph.length & 3).fill(0));
        loca.push(...u32(glyf.length));
    }
    return {loca, glyf};
};
const SQUARE = [...u16(1, 0, 0, 500, 500, 3, 0), 1, 1, 1, 1, ...u16(0, 500, 0, 0xfe0c), ...u16(0, 0, 500, 0)];
const NO_CONTOURS = u16(0, 0, 0, 0, 0, 0);
// a composite glyph of the same component n times
const composite = (n, glyph) => [...u16(0xffff, 0, 0, 0, 0), ...times(n, i => [...u16(2 | (i < n - 1 ? 0x20 : 0), glyph), 0, 0])];
// a glyph with one contour of points that are all at the same place, and instructions
const points = (n, instructions = []) => [...u16(1, 0, 0, 500, 500, n - 1, instructions.length), ...instructions,
    ...times(Math.ceil(n / 256), i => [0x39, Math.min(255, n - 1 - i * 256)])];

// a variable font with CFF2 outlines: glyphs of the same charstring, private dicts chosen by a number of ranges (of which
// only the last has the glyphs) and variation data without regions
const cff2 = (code, glyphs, ranges) => {
    const index = items => {
        let end = 1;
        return [...u32(items.length), 4, ...u32(1), ...items.flatMap(item => u32(end += item.length)), ...items.flat()];
    };
    const number = v => [29, ...u32(v)];
    const top = (chars, store, dicts, select) => [...number(chars), 17, ...number(store), 24, ...number(dicts), 12, 36, ...number(select), 12, 37];
    const chars = index([[], ...Array.from({length: glyphs}, () => code)]), start = 5 + top(0, 0, 0, 0).length + 4;
    const regions = [...u16(1, 1), ...u16(0, 0x4000, 0x4000)];
    const store = [...u16(1), ...u32(12), ...u16(1), ...u32(12 + regions.length), ...regions, ...u16(1, 0, 0)];
    const dicts = index([[...number(0), ...number(0), 18]]);
    const select = [4, ...u32(ranges), ...times(ranges - 1, () => [...u32(0), 0, 0]), ...u32(0), 0, 0, ...u32(glyphs + 1)];
    const storeAt = start + chars.length, dictsAt = storeAt + 2 + store.length, header = top(start, storeAt, dictsAt, dictsAt + dicts.length);
    const parts = [[2, 0, 5, ...u16(header.length)], header, u32(0), chars, u16(store.length), store, dicts, select];
    return sfnt({...required(glyphs + 1), CFF2: Buffer.concat(parts.map(part => Buffer.from(part))), fvar: WEIGHT}, 0x4f54544f);
};

// a CFF font of glyphs that call the first of `levels` global subroutines, which each call the next one `calls` times
const cff = (calls, levels, leaf, glyphs = 1) => {
    const index = items => {
        if (!items.length) return u16(0);
        let end = 1;
        return [...u16(items.length), 4, ...u32(1), ...items.flatMap(item => u32(end += item.length)), ...items.flat()];
    };
    const call = subroutine => [subroutine - 107 + 139, 29];
    const subroutines = index(Array.from({length: levels}, (_, i) => [...i < levels - 1 ? times(calls, () => call(i + 1)) : leaf, 11]));
    const header = [1, 0, 4, 4], names = index([[65]]), strings = index([]);
    const start = header.length + names.length + index([new Array(6).fill(0)]).length + strings.length + subroutines.length;
    return sfnt({
        ...required(glyphs + 1),
        'CFF ': [...header, ...names, ...index([[29, ...u32(start), 17]]), ...strings, ...subroutines,
            ...index([[14], ...Array.from({length: glyphs}, () => [139, 139, 21, ...call(0), 14])])]
    }, 0x4f54544f);
};

// a CID-keyed CFF font whose private dicts all have the same subroutines
const privateDicts = (dicts, subroutines) => {
    const header = [1, 0, 4, 4], names = [...u16(1), 1, 1, 2, 65], empty = u16(0);
    const list = (items, size) => [...u16(items.length), 4, ...times(items.length + 1, i => u32(1 + i * size)), ...items.flat()];
    const top = (charstrings, array, select) => [29, ...u32(charstrings), 17, 29, ...u32(array), 12, 36, 29, ...u32(select), 12, 37];
    const charstrings = header.length + names.length + list([top(0, 0, 0)], top(0, 0, 0).length).length + 2 * empty.length;
    const glyphs = list([[14], [14]], 1), select = charstrings + glyphs.length, dict = select + 3;
    // (the private dict's subroutines come 3 bytes after its start)
    const body = [142, 19, 139, ...u16(subroutines), 1, ...new Array(subroutines + 1).fill(1)], array = dict + body.length;
    const topDict = top(charstrings, array, select);
    return sfnt({
        ...required(2),
        'CFF ': [...header, ...names, ...list([topDict], topDict.length), ...empty, ...empty, ...glyphs, 0, 0, 0, ...body,
            ...list(Array.from({length: dicts}, () => [142, 29, ...u32(dict), 18]), 7)]
    }, 0x4f54544f);
};

const WEIGHT = [...u32(0x10000), ...u16(16, 2, 1, 20, 0, 8), ...Buffer.from('wght'), ...u32(100 << 16, 400 << 16, 900 << 16), ...u16(0, 256)];

// tuple variations of all points, without data of their own: they share what follows them
const TUPLES = 4095;
const tuples = offset => [...u16(TUPLES, offset + 6 * TUPLES), ...times(TUPLES, () => u16(0, 0x8000, 0x4000)), ...new Array(3000).fill(0xbf)];

// COLR version 1: glyphs with the same paint, `depth` composites of the next paint with itself, then the leaf. Their clip
// box is the em square
const doubledPaints = (depth, leaf, glyphs = 1) => {
    const list = [...u32(glyphs), ...times(glyphs, i => [...u16(i + 1), ...u32(4 + 6 * glyphs)]), ...times(depth, () => [32, ...u24(8), 3, ...u24(8)]), ...leaf];
    return sfnt({
        ...required(glyphs + 1), ...outlines([[], ...Array.from({length: glyphs}, () => SQUARE)]),
        COLR: [...u16(1, 0), ...u32(0, 0), ...u16(0), ...u32(34, 0, 34 + list.length, 0, 0), ...list, 1, ...u32(1), ...u16(1, glyphs), ...u24(12), 1, ...u16(0, 0, 1000, 1000)],
        CPAL: [...u16(0, 1, 1, 1), ...u32(14), ...u16(0), 0, 0, 255, 255]
    });
};
const SOLID = [2, ...u16(0, 0x4000)], NO_PAINT = [99];

// COLR version 0: glyphs with the same 65535 layers
const sharedLayers = glyphs => sfnt({
    ...required(glyphs + 2), ...outlines([...Array.from({length: glyphs + 1}, () => []), SQUARE]),
    COLR: [...u16(0, glyphs), ...u32(14, 14 + 6 * glyphs), ...u16(65535), ...times(glyphs, i => u16(i + 1, 0, 65535)), ...times(65535, () => u16(glyphs + 1, 0))],
    CPAL: [...u16(0, 1, 1, 1), ...u32(14), ...u16(0), 0, 0, 255, 255]
});

// a GSUB or GPOS table with one feature and its lookups
const layout = (tag, lookups, lookupList) => {
    const scripts = [...u16(1), ...Buffer.from('DFLT'), ...u16(8, 4, 0, 0, 0xffff, 1, 0)];
    const features = [...u16(1), ...Buffer.from(tag), ...u16(8, 0, lookups), ...times(lookups, i => u16(i))];
    return [...u32(0x10000), ...u16(10, 10 + scripts.length, 10 + scripts.length + features.length), ...scripts, ...features, ...lookupList];
};
const ALL_GLYPHS = u16(2, 1, 1, 65534, 0);
// a lookup listed n times, with a subtable listed n times
const sharedLookups = n => layout('liga', n, [...u16(n), ...times(n, () => u16(2 + 2 * n)), ...u16(1, 0, n), ...times(n, () => u16(6 + 2 * n)), ...u16(2, 6, 0), ...ALL_GLYPHS]);
// a chained context with a rule listed n times, which looks n glyphs ahead
const sharedRules = n => layout('liga', 1, [...u16(1, 4, 6, 0, 1, 8), ...u16(1, 8, 1, 18), ...ALL_GLYPHS, ...u16(n), ...times(n, () => u16(2 + 2 * n)), ...u16(0, 1, n), ...times(n, i => u16(i < n - 1 ? 1 : 9)), ...u16(0)]);
// glyph 2 is a mark on glyph 1
const MARKS = {
    GDEF: [...u32(0x10000), ...u16(12, 0, 0, 0), ...u16(2, 2, 1, 1, 1, 2, 2, 3)],
    GPOS: layout('mark', 1, [...u16(1, 4, 4, 0, 1, 8), ...u16(1, 12, 18, 1, 24, 36), ...u16(1, 1, 2), ...u16(1, 1, 1), ...u16(1, 0, 6, 1, 0, 0), ...u16(1, 4, 1, 0, 0)])
};

// item variation data that share a list of 65535 regions
const sharedRegions = sets => {
    const start = 8 + 4 * sets + 4;
    return [...u32(0x10000, 20, 0, 0, 0), ...u16(1), ...u32(8 + 4 * sets), ...u16(sets), ...times(sets, () => u32(start)), ...u16(1, 0), ...u16(1, 0, 65535), ...new Array(2 * 65535).fill(0)];
};

// a WOFF whose tables all are the whole file, uncompressed
const storedTables = count => {
    const size = 44 + 20 * count + 60000, out = Buffer.alloc(size);
    out.set([...Buffer.from('wOFF'), ...u32(0x10000, size), ...u16(count, 0)]);
    for (let i = 0; i < count; i++) out.set(u32(0x61616161 + i, 0, size, 0, 0), 44 + 20 * i);
    return out;
};

const svgOf = (font, text, repeat = 1) => `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><style>@font-face{font-family:x;src:url(data:font/ttf;base64,${font.toString('base64')})}</style>${`<text y="50" font-size="32" font-family="x">${text}</text>`.repeat(repeat)}</svg>`;

const timed = async (name, run) => {
    const start = Date.now();
    let error = null, image = null;
    try { image = await run(); } catch (err) { error = err; }
    const time = Date.now() - start;
    if (process.env.FONT_LIMITS_TIMES) console.log(name, time, error ? `${error.name}: ${error.message}` : `${image.width}x${image.height}`);
    if (time > LIMIT) panic(`${name}: took ${time} ms`);
    return {image, error};
};
// what a render ends with: 'image', 'LimitError' or 'Error' (a damaged font)
const expect = async (name, expected, run) => {
    const {image, error} = await timed(name, run);
    if ((error ? error.name : 'image') !== expected) panic(`${name}: expected ${expected}, got ${error ? `${error.name}: ${error.message}` : 'an image'}`);
    return image;
};
const both = async (name, expected, font, text, options = {}) => {
    await expect(`${name} (text)`, expected, () => Image.renderText(text, {font, size: 32, ...options}));
    return expect(`${name} (svg)`, expected, () => Image.renderSVG(svgOf(font, text)));
};
const isEmpty = image => image.bitmap.every(v => v === 0);

(async () => {
    // first, before others grow the process: the list was copied for each of the data sets (0.6 GB)
    {
        const font = sfnt({...required(2), ...outlines([[], SQUARE]), fvar: WEIGHT, HVAR: sharedRegions(1000)});
        const before = process.memoryUsage().rss;
        await expect('shared regions', 'image', () => Image.renderText(textOf(1), {font, size: 32, variations: {weight: 700}}));
        const grown = process.memoryUsage().rss - before;
        if (grown > 300e6) panic(`shared regions: took ${Math.round(grown / 1e6)} MB`);
    }
    // the same for the tables of a WOFF that aren't compressed: each was a copy of the whole file (0.6 GB)
    {
        const font = storedTables(5000), before = process.memoryUsage().rss;
        await expect('stored tables', 'Error', () => Image.renderText('A', {font, size: 32}));
        const grown = process.memoryUsage().rss - before;
        if (grown > 300e6) panic(`stored tables: took ${Math.round(grown / 1e6)} MB`);
    }

    // CFF subroutines: calls that multiply, without and with lines, and many glyphs below the limit of one
    await both('subroutine calls', 'Error', cff(100, 8, []), textOf(1));
    await both('subroutine lines', 'Error', cff(8, 8, [140, 140, 5]), textOf(1));
    await both('subroutines of many glyphs', 'LimitError', cff(45, 3, times(20, () => [140, 140, 5]), 100), textOf(100));
    await expect('subroutines below the limits', 'image', () => Image.renderText(textOf(1), {font: cff(10, 3, [140, 140, 5]), size: 32}));
    // (an SVG doesn't use a font that doesn't load)
    // (their subroutines are only read when they're called)
    await expect('shared private dicts (text)', 'image', () => Image.renderText(textOf(1), {font: privateDicts(4000, 60000), size: 32}));
    await expect('shared private dicts (svg)', 'image', () => Image.renderSVG(svgOf(privateDicts(4000, 60000), textOf(1))));

    // CFF2: blends of values without any deltas, which all stay for the next one, and a font of many ranges of private dicts
    await both('blends without regions', 'Error', cff2([...times(4000, () => [139]), ...times(4000, () => [28, ...u16(4000), 16])], 1, 1), textOf(1), {variations: {weight: 700}});
    await expect('many ranges of private dicts', 'image', () => Image.renderText(textOf(20000), {font: cff2([139, 139, 21], 20000, 200000), size: 16}));

    // composite glyphs: components without an outline multiply too. The glyph is left empty, also where it's repeated
    {
        const nested = [[], ...Array.from({length: 8}, (_, i) => composite(60, i + 2)), NO_CONTOURS];
        const font = sfnt({...required(nested.length), ...outlines(nested)});
        const image = await both('nested composites', 'image', font, textOf(1).repeat(5000));
        if (!isEmpty(image)) panic('nested composites: the glyph isn\'t empty');
        await expect('nested composites in many texts', 'image', () => Image.renderSVG(svgOf(font, textOf(1), 2000)));

        const many = [[], ...Array.from({length: 200}, () => composite(18, 201)), ...Array.from({length: 4}, (_, i) => composite(18, 202 + i)), NO_CONTOURS];
        await both('nested composites of many glyphs', 'LimitError', sfnt({...required(many.length), ...outlines(many)}), textOf(200));

        const shallow = [[], composite(10, 2), composite(10, 3), SQUARE];
        if (isEmpty(await both('composites below the limit', 'image', sfnt({...required(4), ...outlines(shallow)}), textOf(1)))) panic('composites below the limit: the glyph is empty');
    }

    // variations of a glyph and of the control values that share their data
    {
        const data = tuples(4);
        data.push(...new Array(-data.length & 3).fill(0));
        const gvar = [...u32(0x10000), ...u16(1, 0), ...u32(32), ...u16(2, 1), ...u32(32, 0, 0, data.length), ...data];
        const varied = sfnt({...required(2), ...outlines([[], points(65535)]), fvar: WEIGHT, gvar});
        await expect('shared glyph variations', 'image', () => Image.renderText(textOf(1).repeat(20), {font: varied, size: 32, variations: {weight: 700}}));
        const values = sfnt({...required(2), ...outlines([[], SQUARE]), fvar: WEIGHT, 'cvt ': new Array(65534).fill(1), cvar: [...u32(0x10000), ...tuples(8)]});
        await expect('shared control value variations', 'image', () => Image.renderText(textOf(1), {font: values, size: 32, hinting: true, variations: {weight: 700}}));
    }

    // hinting instructions that take long: an empty function called 2^45 times, all points handled in an endless loop
    for (const [name, count, instructions] of [
        ['calls of an empty function', 4, [0xb8, ...u16(32767), 0xb0, 100, 0x63, 0xb8, ...u16(32767), 0x63, 0xb8, ...u16(32767), 0x63, 0xb0, 0, 0x2a]],
        ['interpolation of all points', 65000, [0xb0, 0, 0x2f, 0x30, 0x31, 0xb8, ...u16(-5), 0x1c]],
        ['a loop count of 32767', 4, [0xb8, ...u16(32767), 0x17, 0x39, 0xb8, ...u16(-8), 0x1c]]
    ]) {
        const font = sfnt({...required(2), ...outlines([[], points(count, instructions)]), fpgm: [0xb0, 0, 0x2c, 0x2d]});
        await expect(name, 'image', () => Image.renderText(textOf(1).repeat(100), {font, size: 32, hinting: true}));
    }

    // COLR version 1 paints composited with themselves
    await both('doubled paints', 'image', doubledPaints(40, NO_PAINT), textOf(1).repeat(1000));
    await both('doubled layers', 'image', doubledPaints(40, SOLID), textOf(1));
    await both('doubled paints of many glyphs', 'LimitError', doubledPaints(40, NO_PAINT, 100), textOf(100));
    if (isEmpty(await both('doubled layers below the limits', 'image', doubledPaints(4, SOLID), textOf(1)))) panic('doubled layers below the limits: the glyph is empty');
    // COLR version 0 layers
    await both('shared layers', 'LimitError', sharedLayers(200), textOf(200));

    // OpenType layout
    await both('shared lookups', 'LimitError', sfnt({...required(2), ...outlines([[], SQUARE]), GSUB: sharedLookups(2000)}), textOf(1).repeat(100));
    // (damage found while an SVG's text is laid out hides the text)
    {
        const font = sfnt({...required(2), ...outlines([[], SQUARE]), GSUB: sharedRules(4000)}), text = textOf(1).repeat(8000);
        await expect('shared rules (text)', 'Error', () => Image.renderText(text, {font, size: 4}));
        await expect('shared rules (svg)', 'image', () => Image.renderSVG(svgOf(font, text)));
    }
    await expect('marks on one base', 'image', () => Image.renderText('\u4e00' + '\u4e01'.repeat(100000), {font: sfnt({...required(3), ...outlines([[], SQUARE, SQUARE]), ...MARKS}), size: 32}));

    // tables that overlap while a font is loaded
    await expect('axes of size 0', 'Error', () => Image.renderText(textOf(1), {font: sfnt({...required(2), ...outlines([[], SQUARE]), fvar: [...WEIGHT.slice(0, 8), ...u16(65535, 0), ...WEIGHT.slice(12)]}), size: 32}));
    {
        const records = 5000, name = [...u16(0, records, 6 + 12 * records), ...times(records, i => u16(3, 1, 0x409, 1, 60000, 2 * (i % 2000))), ...times(35000, i => u16(65 + i % 26))];
        const svg = svgOf(sfnt({...required(2), ...outlines([[], SQUARE]), name}), textOf(1)), face = svg.slice(svg.indexOf('@font-face'), svg.indexOf('</style>'));
        await expect('shared names', 'image', () => Image.renderSVG(svg.replace('<style>', `<style>${face.repeat(29)}`)));
    }

    // the budget is one of each render, not of the process
    if (isEmpty(await both('a render after the others', 'image', sfnt({...required(2), ...outlines([[], SQUARE])}), textOf(1)))) panic('a render after the others: it\'s empty');
})().catch(error => panic(error.stack));
