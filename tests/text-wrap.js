const {Image} = require('..');
const fs = require('fs');

const panic = message => {
    console.error(message);
    process.exit(1);
};

const read = file => fs.readFileSync(`./tests/fonts/${file}`);
const same = (a, b) => a.width === b.width && a.height === b.height && Buffer.from(a.bitmap).equals(Buffer.from(b.bitmap));

(async () => {
    const sans = read('resvg/NotoSans-Regular.ttf'), serif = read('opensans bold.ttf');

    // text given its own width renders like without one (the width was measured by the ink, the wrapping by the glyphs'
    // advances, so most texts broke into a second line), in both directions, mixed, and hinted
    {
        const cases = [
            [sans, 'Hello big world'], [sans, 'AV To fj'], [sans, 'end with space '], [sans, 'two lines\nof text'], [serif, 'The quick brown fox'],
            [read('noto sans hebrew subset.ttf'), 'שלום עולם'], [read('noto naskh arabic subset.ttf'), 'مرحبا بالعالم'],
            [[sans, read('noto sans hebrew subset.ttf')], 'one שלום two עולם']
        ];
        for (const [font, text] of cases) for (const size of [13, 20, 37]) for (const hinting of [false, true]) {
            const options = {font, size, hinting};
            const natural = await Image.renderText(text, options);
            if (!same(natural, await Image.renderText(text, {...options, width: natural.width}))) panic(`"${text}" at size ${size}: different when given its own width (${natural.width})`);
        }
    }

    // a line takes the words whose ink fits, at any width: each line rendered by itself is at most as wide as the box
    {
        const words = 'The quick brown fox jumps over the lazy dog, off Wf'.split(' ');
        for (const font of [sans, serif]) {
            const lineHeight = (await Image.renderText('x', {font, size: 20})).height;
            const widths = new Map();
            const fits = async (line, width) => {
                if (!widths.has(line)) widths.set(line, (await Image.renderText(line, {font, size: 20})).width);
                return widths.get(line) <= width;
            };
            for (let width = 70; width < 480; width += 3) {
                const lines = [];
                for (const word of words) {
                    const longer = lines.length ? `${lines[lines.length - 1]} ${word}` : word;
                    if (lines.length && await fits(longer, width)) lines[lines.length - 1] = longer;
                    else lines.push(word);
                }
                const {height} = await Image.renderText(words.join(' '), {font, size: 20, width});
                if (height !== lines.length * lineHeight) panic(`width ${width}: ${height / lineHeight} lines, expected ${lines.length} (${lines.join(' | ')})`);
            }
        }
    }

    // a tab is a space (it was the missing-glyph box), and lines break at it
    {
        const render = (text, options) => Image.renderText(text, {font: sans, size: 24, ...options});
        for (const [tab, space] of [['a\tb', 'a b'], ['\ta', ' a'], ['a\t\tb', 'a  b'], ['a\t', 'a ']])
            if (!same(await render(tab), await render(space))) panic(`${JSON.stringify(tab)} should render like ${JSON.stringify(space)}`);
        if (!same(await render('Hello\tworld', {width: 80}), await render('Hello world', {width: 80}))) panic('a line should break at a tab');
    }
})();
