const {Image, Colors} = require('..');

// style sheets of SVGs whose parts multiply each other or are nested deep (custom properties, pseudo-classes, media
// queries): they are drawn in a time that grows with their size, or throw a LimitError
// (node tests/svg-limits-css.js <name> runs the cases starting with the name)
const svg = content => `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">${content}</svg>`;
const list = (n, make) => Array.from({length: n}, (_, i) => make(i)).join('');
const RECT = '<rect width="90" height="90" fill="#f00"/>';

const panic = message => {
    console.error(message);
    process.exit(1);
};

// (what counts is the result: the bound is only there for what would run for minutes. The cases take up to 8 seconds)
const LIMIT = 30000 * (process.versions.bun || process.env.NODE_V8_COVERAGE ? 3 : 1);
const timed = async (name, source) => {
    const start = Date.now();
    let image = null, error = null;
    try { image = await Image.renderSVG(source); } catch (err) { error = err; }
    const time = Date.now() - start;
    if (process.env.SVG_DOS_TIMES) console.log(name, time);
    if (time > LIMIT) panic(`${name}: took ${time} ms`);
    if (error && error.name !== 'LimitError') panic(`${name}: ${error.name}: ${error.message}`);
    return {image, error};
};
const draws = async (name, source) => {
    const {image, error} = await timed(name, source);
    if (error) panic(`${name}: ${error.name}: ${error.message}`);
    return image;
};
const exceeds = async (name, source) => {
    if (!(await timed(name, source)).error) panic(`${name}: expected a LimitError`);
};
const pixel = (name, image, x, y, expected) => {
    const color = Colors.toRGBA(image.getPixelAt(x + 1, y + 1)).join();
    if (color !== expected) panic(`${name}: the pixel at ${x}, ${y} is ${color}, expected ${expected}`);
};

const cases = {
    async 'custom properties'() {
        const laughs = (n, value) => `svg{--a0:x;${list(n, i => `--a${i + 1}:${value(i)};`)}}rect{fill:var(--a${n})}`;
        const css = (rules, body = RECT) => svg(`<style>${rules}</style>${body}`);
        await exceeds('repeating each other', css(laughs(30, i => `var(--a${i}) `.repeat(10))));
        await exceeds('repeating a long one', css(`svg{--a:${'x'.repeat(100000)}}rect{fill:var(--a)}`, '<rect/>'.repeat(20000)));
        await exceeds('kept long ones', css(`svg{--a:${'x'.repeat(100000)};${list(2000, i => `--b${i}:var(--a);`)}}${list(2000, i => `.r${i}{fill:var(--b${i})}`)}`, list(2000, i => `<rect class="r${i}"/>`)));
        // (each is replaced once, whatever refers to it)
        await draws('without values', css(laughs(60, i => `var(--a${i + 60},var(--a${i + 60}))`.repeat(5))));
        await draws('fallbacks', css(`svg{${list(40, i => `--a${i}:${list(40, j => `var(--a${j},var(--a${(j + 1) % 40},x))`)};`)}}${list(40, i => `rect:nth-child(40n+${i}){fill:var(--a${i},red)}`)}`, '<rect/>'.repeat(1000)));
        await exceeds('long chain', css(`svg{${list(100000, i => `--a${i}:var(--a${i + 1});`)}}rect{fill:var(--a0)}`));
        await exceeds('long cycle', css(`svg{${list(100000, i => `--a${i}:var(--a${(i + 1) % 100000});`)}}rect{fill:var(--a0)}`));
        await exceeds('nested fallbacks', css(`rect{fill:${'var(--a,'.repeat(100000)}}`));
        await exceeds('nested fallbacks in an attribute', svg(`<rect fill="${'var(--a,'.repeat(100000)}"/>`));
        await exceeds('many for each element', css(`*{${list(2000, i => `--a${i}:x;`)}}`, '<rect/>'.repeat(50000)));
        await draws('inherited from far', css('g{--a:x}g{fill:var(--b,red)}', `${'<g>'.repeat(20000)}${RECT}${'</g>'.repeat(20000)}`));
        for (const part of ['var(', 'url(', '"', 'var(--a,)', 'var( ']) await timed(`unclosed ${part}`, css(`rect{fill:${part.repeat(200000)}}`));
        pixel('chain', await draws('chain', css(`svg{--a0:#00f;${list(40, i => `--a${i + 1}:var(--a${i});`)}}rect{fill:var(--a40) !important}`)), 5, 5, '0,0,255,255');
    },
    async 'pseudo-classes'() {
        const css = (rules, body) => svg(`<style>${rules}</style>${body}`), rects = '<rect/>'.repeat(20000);
        // (not under coverage, reaching the limit takes too long there)
        if (!process.env.NODE_V8_COVERAGE) {
            await exceeds('long list', css(`rect:not(${list(20000, i => `.a${i},`)}.b){x:y}`, rects));
            await exceeds('nested lists', css(list(5000, () => `${':is('.repeat(15)}g *${')'.repeat(15)}{x:y}`), '<rect/>'.repeat(5000)));
            await exceeds('places', css(list(20000, i => `:nth-child(${i + 2}n+1){x:y}`), rects));
        }
        await exceeds('nested deep', css(`${':not('.repeat(100000)}rect${')'.repeat(100000)}{x:y}`, rects));
        await draws('nested deep, unclosed', css(`${':not('.repeat(100000)}{x:y}`, rects));
        await draws('places by name', css(':nth-last-of-type(2n+1){x:y}', list(20000, i => `<a><b${i}/></a>`)));
        await draws('siblings', css(':not(.q ~ rect){x:y}', rects));
        await draws('ancestors', css(':not(.q *){x:y}', '<g>'.repeat(20000) + rects));
        for (const part of ['[a="', '[a=', '[a ', ':is(', ':is(,', ':nth-child(', ':nth-child(1', '(', ',', ' ', ':', '"'])
            for (const selector of [part.repeat(200000), `:is(${part.repeat(200000)}x)`]) await timed(`many ${part}`, css(`${selector}{x:y}`, RECT));
    },
    async 'media queries'() {
        const css = rules => svg(`<style>${rules}</style>${RECT}`), n = 100000;
        for (const [name, rules] of Object.entries({
            nested: `${'@media all{'.repeat(n)}rect{fill:#00f}`, 'nested, not matching': `${'@media print{'.repeat(n)}rect{fill:#00f}`, many: '@media print{a{}}'.repeat(n), 'closed and open': '@media print{}'.repeat(n) + '@media all{'.repeat(n),
            parentheses: `@media ${'('.repeat(n)}width${')'.repeat(n)}{}`, unclosed: `@media ${'('.repeat(n)}{}`, list: `@media ${'(foo),'.repeat(n)}all{}`, and: `@media ${'(width) and '.repeat(n)}(width){}`, not: `@media ${'not '.repeat(n)}(width){}`,
            spaces: `@media screen${' '.repeat(n)}x{}`, 'spaces inside': `@media (width${' '.repeat(n)}x){}`, digits: `@media (width:${'1'.repeat(n)}x){}`, name: `@media ${'a-'.repeat(n)}(){}`, operators: `@media (${'&lt;'.repeat(n)}){}`
        })) {
            const image = await draws(name, css(rules));
            pixel(name, image, 5, 5, name === 'nested' ? '0,0,255,255' : '255,0,0,255');
        }
    },
};

(async () => {
    const only = process.argv[2];
    for (const name in cases) if (!only || name.startsWith(only)) await cases[name]();
})().catch(err => panic(err.stack));
