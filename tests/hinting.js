// TrueType hinting: a glyph's outline doesn't depend on what was hinted before it, and the metrics its phantom points
// come from. (tests/font.js compares outlines with FreeType's)
const fs = require('fs').promises;

const panic = message => {
    console.error(message);
    process.exit(1);
};

(async () => {
    const {Font} = await import('../dist/render/font.js');
    const {Hinter} = await import('../dist/render/hinting.js');
    const read = file => fs.readFile(`./tests/fonts/${file}`);
    const hint = (hinter, glyph, size) => JSON.stringify(hinter.glyph(glyph, size));
    const instructions = await read('hinting instructions.ttf');
    // (glyphs by their name in scripts/hinting-fixtures.py)
    const named = Object.fromEntries(['vectors', 'isect', 'flip', 'round', 'coords', 'deltas', 'logic', 'reads', 'writes', 'defines', 'vertical'].map((name, i) => [name, i + 1]));

    // hinted in any order, with other sizes in between, glyphs are the same as each on its own (programs that write
    // control values and storage changed the glyphs after them)
    {
        const variable = new Font(await read('font features.ttf'));
        const fonts = {
            'hinting instructions': new Font(instructions),
            'ethnocentric': new Font(await read('ethnocentric rg.ttf')),
            'opensans bold': new Font(await read('opensans bold.ttf')),
            'font features at 650': variable.withVariations({wght: 650}),
            'font features at 900': variable.withVariations({wght: 900}),
        };
        let seed = 1;
        const random = n => (seed = seed * 48271 % 0x7fffffff) % n;

        for (const [name, font] of Object.entries(fonts)) {
            const items = [];
            const step = Math.ceil(font.numGlyphs / 60);
            for (const size of [11, 16]) for (let glyph = 0; glyph < font.numGlyphs; glyph += step) items.push([glyph, size, hint(new Hinter(font), glyph, size)]);

            for (let round = 0; round < 6; round++) {
                for (let i = items.length - 1; i > 0; i--) {
                    const j = random(i + 1);
                    [items[i], items[j]] = [items[j], items[i]];
                }
                const hinter = new Hinter(font);
                for (const [glyph, size, alone] of items)
                    if (hint(hinter, glyph, size) !== alone) panic(`${name}: glyph ${glyph} at ${size} px depends on the glyphs before it`);
            }
        }
    }

    // a glyph program can't define functions, others would run them
    {
        const font = new Font(instructions), hinter = new Hinter(font);
        const alone = hint(new Hinter(font), named.reads, 16);
        if (hinter.glyph(named.defines, 16)) panic('a glyph program that defines a function was run');
        if (hint(hinter, named.reads, 16) !== alone) panic('a glyph program redefined a function of the font');
    }

    // fractional sizes are hinted at the closest whole one
    {
        const hinter = new Hinter(new Font(instructions));
        for (const [size, whole] of [[15.5, 16], [16.4, 16], [10.6, 11]])
            if (hint(hinter, named.round, size) !== hint(hinter, named.round, whole)) panic(`${size} px isn't hinted like ${whole} px`);
    }

    // the vertical phantom points come from OS/2's typographic metrics, from hhea's in fonts without them or with a
    // damaged table (the glyph 'vertical' measures its points from them)
    {
        const table = tag => {
            for (let record = 12; ; record += 16) if (instructions.toString('latin1', record, record + 4) === tag) return record;
        };
        const patched = edit => {
            const data = Buffer.from(instructions);
            edit(data);
            return hint(new Hinter(new Font(data)), named.vertical, 16);
        };
        const os2 = table('OS/2'), hhea = instructions.readUInt32BE(table('hhea') + 8);
        const typographic = hint(new Hinter(new Font(instructions)), named.vertical, 16);
        const without = patched(data => data.write('none', os2, 'latin1'));

        if (typographic === without) panic('OS/2 metrics: not used');
        if (patched(data => data.writeInt16BE(700, hhea + 4)) !== typographic) panic('OS/2 metrics: hhea used instead');
        if (patched(data => data.writeUInt32BE(68, os2 + 12)) !== without) panic('OS/2 metrics: read from a table without them');
        if (patched(data => data.writeUInt32BE(0xfffffff0, os2 + 8)) !== without) panic('OS/2 metrics: read past the end of the font');
        // (the same metrics in hhea)
        const same = patched(data => {
            data.write('none', os2, 'latin1');
            data.writeInt16BE(757, hhea + 4);
            data.writeInt16BE(-243, hhea + 6);
        });
        if (same !== typographic) panic('hhea metrics: another outline than with the same ones in OS/2');
    }
})();
