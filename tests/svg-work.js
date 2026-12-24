const fs = require('fs');
const path = require('path');
const {Image, Colors} = require('..');

// SVGs that draw the same masks, clip paths, layers, filters or texts again and again: a RangeError once the work of a
// render is spent, while large drawings that take less of it render
// (node tests/svg-work.js <name> runs the cases starting with the name)
const NS = 'xmlns="http://www.w3.org/2000/svg"';
const svg = (content, size = 1000) => `<svg ${NS} width="${size}" height="${size}">${content}</svg>`;
const list = (n, make) => Array.from({length: n}, (_, i) => make(i)).join('');
const font = fs.readFileSync(path.join(__dirname, 'fonts/opensans bold.ttf'));
const ALL = '<rect width="100%" height="100%"/>';
const nested = (levels, first, level, last) => `<defs>${first}${list(levels, i => level(i + 1, i))}</defs>${last(levels)}`;

const panic = message => {
    console.error(message);
    process.exit(1);
};

// (coverage takes ten times as long: the cases that spend all of the work are left out there)
const coverage = !!process.env.NODE_V8_COVERAGE;
const timed = async (name, source) => {
    const start = Date.now();
    let image = null, error = null;
    try { image = await Image.renderSVG(source, {font}); } catch (err) { error = err; }
    if (process.env.SVG_DOS_TIMES) console.log(name, Date.now() - start);
    return {image, error, time: Date.now() - start};
};
const draws = async (name, source) => {
    const {image, error} = await timed(name, source);
    if (error) panic(`${name}: ${error.name}: ${error.message}`);
    return image;
};
const exceeds = async (name, source) => {
    if (coverage) return;
    const {error} = await timed(name, source);
    // (the engine's own RangeErrors, like for a stack overflow, aren't limits)
    if (!(error instanceof RangeError) || !/too complex/.test(error.message)) panic(`${name}: expected a limit's RangeError, got ${error}`);
};
const pixel = (name, image, x, y, expected) => {
    const color = Colors.toRGBA(image.getPixelAt(x + 1, y + 1)).join();
    if (color !== expected) panic(`${name}: the pixel at ${x}, ${y} is ${color}, expected ${expected}`);
};

const cases = {
    // (small images: what they may take doesn't grow with their size. Spending it takes some seconds: a case for each kind)
    async 'masks and clip paths inside each other'() {
        const use = (i, before) => `<rect width="50" height="50" mask="url(#m${before})"/><g clip-path="url(#c${before})">${ALL}</g>`;
        await exceeds('nested', svg(nested(14, `<mask id="m0">${ALL}</mask><clipPath id="c0">${ALL}</clipPath>`,
            (i, before) => `<mask id="m${i}">${use(i, before).repeat(2)}</mask><clipPath id="c${i}">${`<rect width="50" height="50" clip-path="url(#c${before})"/>`.repeat(3)}</clipPath>`,
            n => use(n, n)), 100));
    },
    async 'texts used again'() {
        await exceeds('texts', svg(`<text id="t" y="20" font-size="9">${'The quick brown fox jumps over the lazy dog '.repeat(300)}</text>${'<use href="#t"/>'.repeat(3000)}`, 100));
    },
    // (counted before they run)
    async 'filters'() {
        await exceeds('octaves', svg('<filter id="f"><feTurbulence baseFrequency=".01" numOctaves="1e9"/></filter><rect width="100%" height="100%" filter="url(#f)"/>', 300));
        await exceeds('a convolution', svg(`<filter id="f"><feConvolveMatrix order="200" kernelMatrix="${'1 '.repeat(200 * 200)}"/></filter><rect width="100%" height="100%" filter="url(#f)"/>`));
        await exceeds('merges', svg(`<filter id="f"><feMerge>${'<feMergeNode in="SourceGraphic"/>'.repeat(2000)}</feMerge></filter><rect width="100%" height="100%" filter="url(#f)"/>`));
    },

    // what a layer painted is cleared before the next one takes its pixels
    async 'layers one after another'() {
        const image = await draws('layers', svg(`<clipPath id="c"><rect width="30" height="30"/></clipPath><mask id="m"><rect width="10" height="99" fill="#fff"/></mask>
            <g opacity=".5"><rect width="40" height="10" fill="#f00"/></g>
            <g opacity=".5"><rect y="20" width="10" height="10" fill="#00f"/></g>
            <svg x="50" width="10" height="10"><rect width="99" height="99" fill="#0f0"/></svg>
            <svg x="70" y="20" width="10" height="10"><rect x="-99" y="-99" width="999" height="999" fill="#0f0"/></svg>
            <rect y="20" width="99" height="80" fill="#f00" clip-path="url(#c)" mask="url(#m)" transform="translate(0 20)"/>
            <rect y="70" x="5" width="20" height="10" fill="#0f0" mask="url(#m)"/>
            <g opacity="0.5"><g opacity=".999"/><svg width="5" height="5"/><rect x="90" y="90" width="5" height="5"/></g>`, 100));
        for (const [x, y, color] of [[5, 5, '255,0,0,128'], [35, 5, '255,0,0,128'], [5, 25, '0,0,255,128'], [15, 25, '0,0,0,0'], [55, 5, '0,255,0,255'], [65, 5, '0,0,0,0'], [55, 25, '0,0,0,0'], [75, 25, '0,255,0,255'],
            [75, 5, '0,0,0,0'], [5, 45, '255,0,0,255'], [15, 45, '0,0,0,0'], [5, 55, '0,0,0,0'], [7, 75, '0,255,0,255'], [15, 75, '0,0,0,0'], [92, 92, '0,0,0,128'], [2, 92, '0,0,0,0']]) pixel('layers', image, x, y, color);
    },

    // drawings at the upper end of what people make
    async 'large drawings'() {
        const at = i => `${i * 25 % 975} ${Math.floor(i / 39) * 25}`;
        const icons = await draws('icons', svg(`<symbol id="i" viewBox="0 0 24 24"><path d="M12 2l9 20H3z"/><circle cx="12" cy="12" r="4" fill="red"/></symbol>${list(1000, i => `<use href="#i" width="24" height="24" transform="translate(${at(i)})"/>`)}`));
        pixel('icons', icons, 12, 12, '255,0,0,255');
        pixel('icons', icons, 962, 612, '255,0,0,255');
        await draws('markers', svg(`<marker id="k" markerWidth="8" markerHeight="8" refX="4" refY="4"><circle cx="4" cy="4" r="3"/></marker><path fill="none" stroke="red" marker-mid="url(#k)" d="M0 0${list(5000, i => `L${i / 5} ${i * 7919 % 1000}`)}"/>`));
        await draws('masked', svg(`<linearGradient id="g"><stop stop-color="#fff"/><stop offset="1"/></linearGradient><mask id="m" maskContentUnits="objectBoundingBox"><rect width="1" height="1" fill="url(#g)"/></mask>${list(1000, i => `<rect width="24" height="24" mask="url(#m)" transform="translate(${at(i)})"/>`)}`));
        await draws('texts', svg(list(200, i => `<text y="${i * 5}" font-size="9">${'Lorem ipsum dolor sit amet '.repeat(8)}</text>`)));
    }
};

(async () => {
    const only = process.argv[2];
    for (const name in cases) if (!only || name.startsWith(only)) await cases[name]();
})().catch(err => panic(err.stack));
