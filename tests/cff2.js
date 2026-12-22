/*
 Fonts with CFF2 outlines (variable OpenType fonts): "cff2 features.otf", "serif cff2 subset.otf" (a subset of Source
 Serif 4, SIL OFL, see OFL-SourceSerif4.md) and HarfBuzz's outlines and advances of them (cff2-outlines.json) are made by
 scripts/cff2-fixtures.py
 */

const fs = require('fs').promises;
const {Image} = require('..');
const samePixels = require('./util/pixels');

const panic = message => {
    console.error(message);
    process.exit(1);
};

(async () => {
    const {Font} = await import('../dist/render/font.js');
    const fonts = './tests/fonts/';

    // outlines, extents and advances at places of the axes, against HarfBuzz's
    const expected = JSON.parse(await fs.readFile(`${fonts}cff2-outlines.json`, 'utf8'));
    for (const [file, places] of Object.entries(expected)) {
        const font = new Font(await fs.readFile(fonts + file));
        for (const {variations, glyphs} of places) {
            const instance = font.withVariations(variations);
            const at = `${file} at ${JSON.stringify(variations)}`;
            if (glyphs.length !== instance.numGlyphs) panic(`${at}: ${instance.numGlyphs} glyphs instead of ${glyphs.length}`);
            glyphs.forEach(({advance, path}, glyph) => {
                // (HarfBuzz rounds advances)
                if (Math.abs(instance.advance(glyph) - advance) > 0.51) panic(`${at}: glyph ${glyph} advances by ${instance.advance(glyph)} instead of ${advance}`);

                // (HarfBuzz draws the line back to a contour's start that closing it draws here)
                const ours = [];
                let start = null, end = null;
                for (const command of instance.outline(glyph)) {
                    if (command[0] === 'M') start = command.slice(1);
                    if (command[0] === 'Z' && end.some((v, i) => Math.abs(v - start[i]) > 0.01)) ours.push(['L', ...start]);
                    ours.push(command);
                    if (command[0] !== 'Z') end = command.slice(-2);
                }
                const same = ours.length === path.length && ours.every((command, i) => command.length === path[i].length && command.every((v, k) => k ? Math.abs(v - path[i][k]) < 0.02 : v === path[i][k]));
                if (!same) panic(`${at}: glyph ${glyph} is ${JSON.stringify(ours)} instead of ${JSON.stringify(path)}`);

                const {xMin, xMax} = instance.extents(glyph), xs = path.flatMap(command => command.slice(1).filter((_, i) => i % 2 === 0));
                if (xs.length && (Math.abs(xMin - Math.min(...xs)) > 0.02 || Math.abs(xMax - Math.max(...xs)) > 0.02)) panic(`${at}: glyph ${glyph} extends from ${xMin} to ${xMax}`);
            });
        }
    }

    // the instances keep outlines of their own
    const serif = await fs.readFile(`${fonts}serif cff2 subset.otf`);
    {
        const font = new Font(serif), glyph = font.glyphIndex(0x48);
        const regular = JSON.stringify(font.outline(glyph)), black = JSON.stringify(font.withVariations({wght: 900}).outline(glyph));
        if (regular === black || JSON.stringify(font.outline(glyph)) !== regular) panic('an instance changed the outlines of the font');
    }

    // rendered: weights, the optical size following the font size, and SVG text
    const ink = image => {
        let sum = 0;
        for (let i = 3; i < image.bitmap.length; i += 4) sum += image.bitmap[i];
        return sum;
    };
    const render = (size, variations) => Image.renderText('Hamburg', {font: serif, size, variations, color: 0x000000ff});
    const [light, regular, black] = await Promise.all([200, 400, 900].map(weight => render(64, {weight})));
    if (!(ink(light) < ink(regular) * 0.8 && ink(black) > ink(regular) * 1.4)) panic(`the weights should differ: ${ink(light)}, ${ink(regular)}, ${ink(black)}`);
    if (Buffer.from((await render(60)).bitmap).equals(Buffer.from((await render(60, {opticalSize: 8})).bitmap))) panic('the optical size has no effect');

    const encoded = await black.encodePNG({compression: 1, metadata: {creationTime: 0, software: ''}});
    if (process.env.OVERWRITE_TEST) await fs.writeFile('./tests/targets/cff2.png', encoded);
    if (!await samePixels(await fs.readFile('./tests/targets/cff2.png'), encoded)) panic('cff2 doesn\'t match');

    const svg = style => Image.renderSVG(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="80"><style>@font-face{font-family:X;src:url(data:font/otf;base64,${serif.toString('base64')})}</style><text x="0" y="60" font-family="X" font-size="64" style="${style}">Hamburg</text></svg>`);
    const [svgRegular, svgBlack] = [await svg(''), await svg('font-variation-settings: \'wght\' 900')];
    if (!ink(svgRegular) || ink(svgBlack) < ink(svgRegular) * 1.4) panic(`SVG text with a CFF2 font: ${ink(svgRegular)}, ${ink(svgBlack)}`);
})();
