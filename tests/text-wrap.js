const {Image} = require('..');
const fs = require('fs');

const panic = message => {
    console.error(message);
    process.exit(1);
};

const read = file => fs.readFileSync(`./tests/fonts/${file}`);
const same = (a, b) => a.width === b.width && a.height === b.height && Buffer.from(a.bitmap).equals(Buffer.from(b.bitmap));

(async () => {
    const sans = read('resvg/NotoSans-Regular.ttf');

    // a tab is a space (it was the missing-glyph box), and lines break at it
    {
        const render = (text, options) => Image.renderText(text, {font: sans, size: 24, ...options});
        for (const [tab, space] of [['a\tb', 'a b'], ['\ta', ' a'], ['a\t\tb', 'a  b'], ['a\t', 'a ']])
            if (!same(await render(tab), await render(space))) panic(`${JSON.stringify(tab)} should render like ${JSON.stringify(space)}`);
        if (!same(await render('Hello\tworld', {width: 80}), await render('Hello world', {width: 80}))) panic('a line should break at a tab');
    }
})();
