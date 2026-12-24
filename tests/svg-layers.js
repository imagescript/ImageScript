const fs = require('fs');
const {Image} = require('..');

// the layers of groups with opacity, blend modes, clip paths and masks hold what is painted in them only: the pixels are
// the ones of layers as large as the image, and the limits count what is allocated and painted
const panic = message => {
    console.error(message);
    process.exit(1);
};

const svg = (width, height, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`;
const list = (n, make) => Array.from({length: n}, (_, i) => make(i)).join('');
const attempt = (source, options) => Image.renderSVG(source, options).catch(error => error);
const renders = async (name, source, options) => {
    const image = await attempt(source, options);
    if (!(image instanceof Image)) panic(`${name}: should render, got ${image}`);
    return image;
};
const exceeds = async (name, source, options) => {
    const error = await attempt(source, options);
    if (error.name !== 'LimitError') panic(`${name}: expected a LimitError, got ${error}`);
};
const alphaAt = (image, x, y) => image.bitmap[(y * image.width + x) * 4 + 3];

const font = fs.readFileSync('./tests/fonts/resvg/NotoSans-Regular.ttf');
const WIDTH = 160, HEIGHT = 120;

let seed = 11;
const random = n => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff, (seed >> 8) % n);
const number = (from, to) => (from + random((to - from) * 100) / 100).toFixed(2);
const color = () => `#${(random(0xffffff) + 1).toString(16).padStart(6, '0')}`;

// random elements in user space units, all layers of them start with `whole`
const shape = () => {
    const x = number(-20, WIDTH), y = number(-20, HEIGHT);
    switch (random(7)) {
        case 0: return `<rect x="${x}" y="${y}" width="${number(1, 50)}" height="${number(1, 40)}" rx="${number(0, 9)}" fill="${color()}"/>`;
        case 1: return `<circle cx="${x}" cy="${y}" r="${number(1, 25)}" fill="url(#g)" fill-opacity=".8"/>`;
        case 2: return `<path d="M${x} ${y}l${number(-40, 40)} ${number(-40, 40)}L${number(0, WIDTH)} ${number(0, HEIGHT)}z" fill="${color()}" fill-rule="evenodd" stroke="${color()}" stroke-width="${number(0, 4)}"/>`;
        case 3: return `<path d="M${x} ${y}L${number(0, WIDTH)} ${number(0, HEIGHT)}" stroke="${color()}" stroke-dasharray="5 2" marker-end="url(#a)"/>`;
        case 4: return `<text x="${x}" y="${y}" font-size="${number(6, 20)}" fill="${color()}">Label</text>`;
        case 5: return `<use href="#s" x="${x}" y="${y}" width="${number(4, 40)}" height="${number(4, 40)}"/>`;
        default: return `<rect x="${x}" y="${y}" width="30" height="20" fill="url(#p)"/>`;
    }
};
const EFFECTS = ['opacity=".6"', 'style="mix-blend-mode:multiply"', 'style="mix-blend-mode:difference;opacity:.7"', 'clip-path="url(#c)"', 'clip-path="url(#cc)"', 'mask="url(#m)"',
    'mask="url(#mm)" opacity=".9"', 'mask="url(#ma)" clip-path="url(#c)"', 'style="isolation:isolate"', 'filter="url(#f)"', 'transform="rotate(20) scale(.9)" mask="url(#mm)"', 'transform="skewX(9)" filter="url(#f)"'];
const group = (whole, depth) => {
    const content = `${whole}${list(1 + random(4), () => depth && random(3) === 0 ? group(whole, depth - 1) : shape())}`;
    if (random(6) === 0) return `<svg x="${number(-20, 100)}" y="${number(-20, 80)}" width="${number(1, 100)}" height="${number(1, 80)}">${content}</svg>`;
    return `<g ${EFFECTS[random(EFFECTS.length)]}>${content}</g>`;
};
const definitions = whole => `<defs>
    <linearGradient id="none"><stop stop-opacity="0"/><stop offset="1" stop-opacity="0"/></linearGradient>
    <linearGradient id="g"><stop stop-color="#f80"/><stop offset="1" stop-color="#08f" stop-opacity=".3"/></linearGradient>
    <marker id="a" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10z"/></marker>
    <symbol id="s" viewBox="0 0 20 20">${whole}<path d="M-5 1l12 9 9-14 9 25z" fill="#083"/></symbol>
    <pattern id="p" width="7.5" height="6" patternUnits="userSpaceOnUse"><g opacity=".5">${whole}<circle cx="3" cy="3" r="2.5" fill="#a0f"/></g></pattern>
    <filter id="f" filterUnits="userSpaceOnUse" x="-9" y="-9" width="150" height="110"><feOffset dx="3" dy="2.5"/></filter>
    <clipPath id="c"><circle cx="70.3" cy="50.8" r="45.5"/><rect x="100.4" y="10.7" width="40.3" height="90"/></clipPath>
    <clipPath id="cc" clip-path="url(#c)"><path d="M0 0h90.5v120h-90.5zM20 20h30v30h-30z" clip-rule="evenodd"/><rect x="60" y="40" width="80" height="60" clip-path="url(#c)"/></clipPath>
    <mask id="m" maskUnits="userSpaceOnUse" x="10.3" y="5.2" width="130.4" height="100.9">${whole}<rect width="160" height="120" fill="url(#g)"/><circle cx="50" cy="50" r="20" fill="#fff"/></mask>
    <mask id="ma" maskUnits="userSpaceOnUse" x="0" y="0" width="160" height="120" style="mask-type:alpha">${whole}<circle cx="80" cy="60" r="55.5" fill-opacity=".7"/></mask>
    <mask id="mm" maskUnits="userSpaceOnUse" x="0" y="0" width="160" height="120" mask="url(#m)">${whole}<g opacity=".8">${whole}<rect x="20.5" y="9.5" width="99" height="99" fill="#fff"/><path d="M0 0L160 120" stroke="#fff" stroke-width="9"/></g></mask></defs>`;
// paints nothing, and makes the layers it is in as large as the image
const WHOLE = '<rect x="-999" y="-999" width="2999" height="2999" fill="url(#none)"/>';

(async () => {
    // the same pixels as in layers of the whole image
    let painted = 0;
    for (let round = 0; round < 30; round++) {
        const start = seed, scale = round % 2 ? 1 : 1.7;
        const document = whole => {
            seed = start;
            return svg(WIDTH, HEIGHT, `${definitions(whole)}<rect width="160" height="120" fill="#eee"/>${list(3, () => group(whole, 3))}`);
        };
        const a = await renders('sized layers', document(''), {scale, font}), b = await renders('whole layers', document(WHOLE), {scale, font});
        if (!Buffer.from(a.bitmap).equals(Buffer.from(b.bitmap))) panic(`sized layers: other pixels than in whole ones, at a scale of ${scale} in\n${document('')}`);
        if (a.bitmap.some(value => value !== a.bitmap[0] && value !== 255)) painted++;
    }
    if (painted < 25) panic(`sized layers: only ${painted} of 30 documents show something`);

    // layers count for maxLayerPixels as they are allocated: with what is painted, while they grow too
    const small = '<g opacity=".5"><rect width="10" height="10"/></g>', canvas = 1000 * 1000;
    await renders('a small layer', svg(1000, 1000, small.repeat(3)), {maxLayerPixels: canvas + 100});
    await exceeds('a small layer', svg(1000, 1000, small), {maxLayerPixels: canvas + 99});
    await exceeds('a whole layer', svg(1000, 1000, `<g opacity=".5">${WHOLE}</g><linearGradient id="none"><stop stop-opacity="0"/><stop offset="1" stop-opacity="0"/></linearGradient>`), {maxLayerPixels: canvas + 1000});
    const corners = '<g opacity=".5"><rect width="10" height="10"/><rect x="990" y="990" width="10" height="10"/></g>';
    await exceeds('a layer that grows', svg(1000, 1000, corners), {maxLayerPixels: 2 * canvas - 1});
    const grown = await renders('a layer that grows', svg(1000, 1000, corners.repeat(3)), {maxLayerPixels: 2 * canvas});
    if (!alphaAt(grown, 5, 5) || !alphaAt(grown, 995, 995) || alphaAt(grown, 500, 500)) panic('a layer that grows: a corner is missing');

    // the memory of a layer is used again, cleared: nothing of the one before shows, and not while a pattern's tile (as
    // large as the layer it's painted in here) is still read
    const again = await renders('layers after each other', svg(60, 40, `<pattern id="p" width="60" height="40" patternUnits="userSpaceOnUse"><rect width="60" height="40" fill="#f00"/></pattern>
        <rect width="60" height="40" fill="#fff"/><g opacity=".5"><path d="M0 0h60v40h-60z"/></g><g opacity=".5"><path d="M0 0h1v1h-1zM59 39h1v1h-1z" fill="#fff"/></g>
        <g style="isolation:isolate"><rect y="20" width="60" height="20" fill="url(#p)"/></g>`));
    for (const [x, y, color] of [[30, 10, '128,128,128,255'], [0, 0, '191,191,191,255'], [30, 30, '255,0,0,255'], [59, 39, '255,0,0,255']]) {
        const found = again.bitmap.slice((y * 60 + x) * 4, (y * 60 + x) * 4 + 4).join();
        if (found !== color) panic(`layers after each other: the pixel at ${x}, ${y} is ${found}, expected ${color}`);
    }

    // frames in frames, with room for the image and three layers of its size
    const nested = Array.from({length: 6}).reduce((content, _, i) => `<g ${i % 2 ? 'opacity=".9"' : 'clip-path="url(#c)"'}><rect x="${70 + i}" y="45" width="20" height="15"/>${content}</g>`, '');
    await renders('six nested frames', svg(192, 108, `<clipPath id="c"><rect x="69" y="44" width="22" height="17"/></clipPath>${nested}`), {maxPixels: 192 * 108});

    // a mask over the whole image that many small elements share takes what they paint, not the image for each
    const mask = '<mask id="m" maskUnits="userSpaceOnUse"><rect width="1920" height="1080" fill="#fff"/></mask>';
    const shared = await renders('200 elements with a mask', svg(1920, 1080, mask + list(200, i => `<rect x="${i * 9}" y="${i * 5}" width="8" height="8" mask="url(#m)"/>`)));
    if (alphaAt(shared, 199 * 9 + 4, 199 * 5 + 4) !== 255) panic('200 elements with a mask: the last one is missing');
    // and so do masks and clip paths within a mask
    const clips = list(40, i => `<clipPath id="k${i}"><circle cx="${20 + 45 * i}" cy="40" r="18"/></clipPath>`);
    const icons = await renders('40 clipped icons in a mask', svg(1920, 1080, `${clips}<mask id="o" maskUnits="userSpaceOnUse">${list(40, i => `<rect x="${45 * i}" y="20" width="40" height="40" fill="#fff" clip-path="url(#k${i})"/>`)}</mask><rect width="1920" height="300" mask="url(#o)"/>`));
    if (alphaAt(icons, 20 + 45 * 39, 40) !== 255 || alphaAt(icons, 20 + 45 * 39, 65)) panic('40 clipped icons in a mask: the last one is wrong');

    // large ones still count in full (not under coverage: reaching the limits takes too long there)
    if (!process.env.NODE_V8_COVERAGE) {
        await exceeds('40 masked elements of the image\'s size in a mask', svg(1920, 1080, `${mask}<mask id="o" maskUnits="userSpaceOnUse">${'<rect width="1920" height="1080" fill="#fff" mask="url(#m)"/>'.repeat(40)}</mask><rect width="1920" height="1080" mask="url(#o)"/>`));
        await exceeds('2000 small masked elements in a mask', svg(1920, 1080, `${mask}<mask id="o" maskUnits="userSpaceOnUse">${'<rect width="9" height="9" fill="#fff" mask="url(#m)"/>'.repeat(2000)}</mask><rect width="1920" height="1080" mask="url(#o)"/>`));
    }

    // a nested SVG beside the image shows nothing, where its content reaches into the image too
    const beside = await renders('a nested SVG beside the image', svg(100, 100, '<svg x="200" width="50" height="50"><rect x="-150" width="20" height="20"/></svg>'));
    if (beside.bitmap.some(value => value)) panic('a nested SVG beside the image: shows its content');
    // an image that can't be read is an error in layers that show nothing too
    for (const [name, body] of [
        ['a nested SVG beside the image', '<svg x="200" width="50" height="50"><image href="missing.png" width="9" height="9"/></svg>'],
        ['the mask of an element beside the image', '<mask id="m" maskUnits="userSpaceOnUse"><image href="missing.png" width="9" height="9"/></mask><rect x="200" width="9" height="9" mask="url(#m)"/>']
    ]) if (!(await attempt(svg(100, 100, body)) instanceof Error)) panic(`${name}: a missing image in it should throw`);
})().catch(err => panic(err.stack));
