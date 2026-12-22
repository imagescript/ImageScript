const {gzipSync} = require('zlib');
const {Image, Colors} = require('..');

// SVGs whose parts multiply each other (selectors by elements, stops by shapes, references by references, ...): they are
// drawn in a time that grows with their size, or throw a RangeError that says so
// (node tests/svg-limits.js <name> runs the cases starting with the name)
const NS = 'xmlns="http://www.w3.org/2000/svg"';
const svg = (content, attributes = '') => `<svg ${NS} width="100" height="100" ${attributes}>${content}</svg>`;
const list = (n, make) => Array.from({length: n}, (_, i) => make(i)).join('');
const RECT = '<rect width="90" height="90" fill="#f00"/>';

const panic = message => {
    console.error(message);
    process.exit(1);
};

// (engines and machines differ several times in speed, and coverage takes ten times as long; the cases took from 5
// seconds to forever)
const LIMIT = 5000 * (process.versions.bun || process.env.NODE_V8_COVERAGE ? 4 : 1);
const timed = async (name, source, options) => {
    const start = Date.now();
    let image = null, error = null;
    try { image = await Image.renderSVG(source, options); } catch (err) { error = err; }
    const time = Date.now() - start;
    if (process.env.SVG_DOS_TIMES) console.log(name, time);
    if (time > LIMIT) panic(`${name}: took ${time} ms`);
    return {image, error};
};
const draws = async (name, source, options) => {
    const {image, error} = await timed(name, source, options);
    if (error) panic(`${name}: ${error.name}: ${error.message}`);
    return image;
};
const exceeds = async (name, source) => {
    const {error} = await timed(name, source);
    // (the engine's own RangeErrors, like for a stack overflow, aren't limits)
    if (!(error instanceof RangeError) || !/too complex/.test(error.message)) panic(`${name}: expected a limit's RangeError, got ${error}`);
};
const pixel = (name, image, x, y, expected) => {
    const color = Colors.toRGBA(image.getPixelAt(x + 1, y + 1)).join();
    if (color !== expected) panic(`${name}: the pixel at ${x}, ${y} is ${color}, expected ${expected}`);
};

const cases = {
    async 'selectors match like trying every combination'() {
        let seed = 7;
        const random = n => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff, (seed >> 8) % n);
        const names = ['g', 'a'], classes = ['x', 'y'];
        const matches = (parts, node, i) => {
            if (!node || (parts[i].name && parts[i].name !== node.name) || (parts[i].class && parts[i].class !== node.class)) return false;
            if (!i) return true;
            const siblings = node.parent ? node.parent.children : [], position = siblings.indexOf(node);
            switch (parts[i].combinator) {
                case '>': return matches(parts, node.parent, i - 1);
                case '+': return matches(parts, siblings[position - 1], i - 1);
                case '~': return siblings.slice(0, position).some(sibling => matches(parts, sibling, i - 1));
            }
            for (let p = node.parent; p; p = p.parent) if (matches(parts, p, i - 1)) return true;
            return false;
        };
        let matched = 0, checked = 0;
        for (let round = 0; round < 300; round++) {
            const nodes = [];
            const grow = (parent, depth) => {
                const node = {name: names[random(2)], class: classes[random(2)], parent, children: [], x: nodes.length};
                nodes.push(node);
                for (let n = depth < 5 ? random(4) : 0; n > 0 && nodes.length < 24; n--) node.children.push(grow(node, depth + 1));
                return node;
            };
            const root = grow(null, 0);
            const parts = Array.from({length: 2 + random(4)}, () => {
                const kind = random(5);
                return {combinator: [' ', ' ', '>', '+', '~', '~'][random(6)], name: kind < 3 && names[random(2)], class: kind > 1 && classes[random(2)]};
            });
            const selector = parts.map((part, i) => (i ? part.combinator : '') + (part.name || '') + (part.class ? `.${part.class}` : '')).join('');
            // (each element colors a pixel, the last child so it doesn't change the siblings of the others)
            const write = node => `<${node.name} class="${node.class}">${node.children.map(write).join('')}<rect class="p" style="fill:inherit" x="${node.x}" width="1" height="1"/></${node.name}>`;
            const image = await Image.renderSVG(`<svg ${NS} width="${nodes.length}" height="1"><style>g,a{fill:#000}${selector}{fill:#fff !important}</style>${write(root)}</svg>`);
            for (const node of nodes) {
                const expected = matches(parts, node, parts.length - 1);
                checked++;
                if (expected) matched++;
                if ((image.bitmap[node.x * 4] === 255) !== expected) panic(`${selector}: element ${node.x} ${expected ? 'should' : "shouldn't"} match in ${write(root)}`);
            }
        }
        if (matched < 200) panic(`selectors: ${matched} of ${checked} elements match, the test compares nothing`);
    },

    async 'rules apply in their order'() {
        const image = await draws('order', svg(`<style>
            rect{fill:#010000} .a{fill:#020000} rect{fill:#030000} #i{fill:#040000} .b{fill:#050000} .a{stroke-width:0} *{fill:#060000}
            g .a{fill:#070000} rect.b{fill:#080000 !important} [width]{fill:#090000}</style>
            <rect width="10" height="10"/><rect class="a" x="10" width="10" height="10"/><rect id="i" class="a" x="20" width="10" height="10"/>
            <rect class=" a  b a" x="30" width="10" height="10"/><g><rect class="a" x="40" width="10" height="10"/></g><path d="M50 0h10v10h-10z"/>`));
        [9, 9, 4, 8, 7, 6].forEach((red, i) => pixel('order', image, i * 10 + 5, 5, `${red},0,0,255`));
    },

    async 'selectors that backtrack'() {
        for (const selector of ['z~a~a~a~a~a~a~a~a~rect', 'z a+a~a a~a+a~rect', 'z>a~a>a~rect', 'z a>a a>a a>a rect'])
            pixel(selector, await draws(selector, svg(`<style>${selector}{fill:#00f}</style>${'<a>'.repeat(20)}${'<a/>'.repeat(300)}${RECT}${'</a>'.repeat(20)}`)), 5, 5, '255,0,0,255');
    },
    async 'many rules and elements'() {
        await draws('classes', svg(`<style>${'.b{x:y}'.repeat(10000)}</style>${'<rect/>'.repeat(10000)}`));
        await draws('siblings', svg(`<style>z~rect{fill:red}</style>${'<rect/>'.repeat(30000)}`));
        await exceeds('attributes', svg(`<style>[d*="b${'a'.repeat(200000)}"]{x:y}</style><path d="${'a'.repeat(400000)}"/>`));
    },

    async 'namespaces'() {
        const declarations = list(3000, i => ` xmlns:a${i}="b"`);
        await draws('siblings', svg('<a/>'.repeat(5000) + RECT, declarations));
        await draws('nested', svg(`${'<a>'.repeat(5000)}${RECT}${'</a>'.repeat(5000)}`, declarations));
        await draws('declared by each', svg(list(20000, i => `<a xmlns:q${i}="b">`), 'xmlns:p="b"'));
        const image = await draws('scopes', `<p:svg xmlns:p="http://www.w3.org/2000/svg" xmlns="x" width="100" height="100">
            <rect width="10" height="10"/><p:rect x="10" width="10" height="10"/>
            <p:g xmlns:p="y" xmlns:constructor="http://www.w3.org/2000/svg"><constructor:rect x="20" width="10" height="10"/></p:g>
            <g xmlns="http://www.w3.org/2000/svg"><rect x="30" width="10" height="10"/><a xmlns="x"/><rect x="40" width="10" height="10"/></g>
            <q xmlns:p="y"/><p:rect x="50" width="10" height="10"/><rect x="60" width="10" height="10"/></p:svg>`);
        [false, true, false, true, true, true, false].forEach((drawn, i) => pixel('scopes', image, i * 10 + 5, 5, drawn ? '0,0,0,255' : '0,0,0,0'));
    },

    async 'compressed SVGs'() {
        const embed = (content, pack = gzipSync) => `<image width="50" height="50" href="data:image/svg+xml;base64,${pack(Buffer.from(svg(content))).toString('base64')}"/>`;
        const spaces = megabytes => ' '.repeat(megabytes << 20) + RECT;
        pixel('compressed', await draws('9 MB', svg(embed(spaces(9)))), 5, 5, '255,0,0,255');
        await exceeds('17 MB', svg(embed(spaces(17))));
        await exceeds('two of 9 MB', svg(embed(spaces(9)) + embed(spaces(9) + ' ')));
        await exceeds('one in another', svg(embed(`${spaces(9)}${embed(`${spaces(9)} `)}`)));
        await exceeds('elements', svg(embed('<a/>'.repeat(600000))));
        // (damaged ones aren't drawn)
        pixel('damaged', await draws('damaged', svg(embed(RECT, data => gzipSync(data).subarray(0, 60)))), 5, 5, '0,0,0,0');
    },

    async 'document type declarations'() {
        const {error} = await timed('unclosed', '<!DOCTYPE['.repeat(100000) + svg(RECT));
        if (!error || error.name !== 'Error') panic(`unclosed: expected an Error, got ${error}`);
        await timed('without a subset', '<!DOCTYPE'.repeat(100000) + svg(RECT));
        for (const doctype of ['<!DOCTYPE svg [<!ENTITY e "#0f0">]>', '<!DOCTYPE a><!doctype svg PUBLIC "x" [\n<!ENTITY e \'#0f0\'> ]\n >', '<!DOCTYPE svg [<!ENTITY a "x"]]><!ENTITY e "#0f0">]>'])
            pixel(doctype, await draws(doctype, `${doctype}${svg('<rect width="9" height="9" fill="&e;"/>')}`), 5, 5, doctype.includes(']]') ? '0,0,0,255' : '0,255,0,255');
    },

    async 'gradients'() {
        await draws('stops and shapes', svg(`<linearGradient id="g">${'<stop/>'.repeat(5000)}</linearGradient>${'<rect width="1" height="1" fill="url(#g)"/>'.repeat(5000)}`));
        // shared stops: each shape has its own opacity, box and geometry, currentColor is the stop's
        const image = await draws('shared', svg(`<g color="#00f"><linearGradient id="g"><stop offset=".5" stop-color="currentColor"/><stop offset=".2" stop-color="#f00"/></linearGradient></g>
            <linearGradient id="h" href="#g" x1="1" x2="0"/>
            <g color="#0f0"><rect width="20" height="20" fill="url(#g)"/><rect x="20" width="20" height="20" fill="url(#g)" fill-opacity=".5"/>
            <rect x="40" width="20" height="20" fill="url(#h)"/><rect x="60" width="20" height="20" fill="url(#g)"/></g>`));
        for (const [x, color] of [[2, '0,0,255,255'], [18, '255,0,0,255'], [22, '0,0,255,128'], [38, '255,0,0,128'], [42, '255,0,0,255'], [58, '0,0,255,255'], [62, '0,0,255,255'], [78, '255,0,0,255']])
            pixel('shared', image, x, 5, color);
    },
    async 'patterns'() {
        const nested = list(3000, i => `<pattern id="p${i}" fill="url(#p${(i + 1) % 3000})">`);
        await draws('cycle', svg(`<g>${nested}${'</pattern>'.repeat(3000)}</g>`));
        // (a pattern painted with itself, or with one painted with it, paints nothing there)
        const image = await draws('cycles', svg(`<pattern id="a" width="1" height="1"><rect width="100" height="50" fill="#0f0"/><rect y="50" width="100" height="50" fill="url(#a)"/></pattern>
            <pattern id="b" width="1" height="1"><rect width="100" height="50" fill="#00f"/><rect y="50" width="100" height="50" fill="url(#c)"/></pattern>
            <pattern id="c" width="1" height="1"><rect width="100" height="25" fill="#f00"/><rect y="25" width="100" height="25" fill="url(#b)"/></pattern>
            <rect width="50" height="100" fill="url(#a)"/><rect x="50" width="50" height="100" fill="url(#b)"/>`));
        for (const [x, y, color] of [[25, 25, '0,255,0,255'], [25, 75, '0,0,0,0'], [75, 25, '0,0,255,255'], [75, 60, '255,0,0,255'], [75, 85, '0,0,0,0']]) pixel('cycles', image, x, y, color);
    },
    async 'filters'() {
        await draws('results', svg(`<filter id="f">${list(40000, i => `<feOffset in="q" result="r${i}"/>`)}</filter><rect width="1" height="1" filter="url(#f)"/>`));
        // (elements beside the canvas: no primitive runs, they are only read)
        await draws('primitives', svg(`<filter id="f">${'<feMerge><feMergeNode/></feMerge>'.repeat(1500)}</filter>${'<rect x="900" width="1" height="1" filter="url(#f)"/>'.repeat(1500)}`));
        // the primitives are shared, their regions and images are the element's; a result's name is its last primitive's
        const image = await draws('shared', svg(`<filter id="f" x="0" y="0" width="1" height="1"><feFlood flood-color="#f00" result="a"/><feFlood flood-color="#0f0" result="a"/><feFlood flood-color="#00f"/><feMerge><feMergeNode in="a"/></feMerge></filter>
            <filter id="i" x="0" y="0" width="1" height="1"><feImage href="data:image/svg+xml,${encodeURIComponent(svg('<rect width="50" height="100" fill="#f00"/>'))}"/></filter>
            <rect width="10" height="10" filter="url(#f)"/><rect x="20" width="20" height="20" filter="url(#f)"/><rect x="40" width="20" height="20" filter="url(#i)"/><rect x="60" width="40" height="40" filter="url(#i)"/>`));
        for (const [x, y, color] of [[5, 5, '0,255,0,255'], [15, 5, '0,0,0,0'], [35, 15, '0,255,0,255'], [45, 15, '255,0,0,255'], [55, 15, '0,0,0,0'], [75, 35, '255,0,0,255'], [85, 35, '0,0,0,0']]) pixel('shared', image, x, y, color);
    },

    async 'filter functions'() {
        const filtered = (filter, content = RECT) => svg(`<g filter="${filter}">${content}</g>`);
        await draws('letters', filtered('a'.repeat(200000)));
        await draws('unclosed', filtered('a('.repeat(200000)));
        await draws('unclosed colors', filtered(`drop-shadow(,${'('.repeat(200000)})`));
        await draws('many colors', filtered(`drop-shadow(${'a( '.repeat(200000)})`));
        // the list is read like before: functions with or without spaces between them, anything else ignores it
        for (const [filter, color] of [['invert(1)', '0,255,255,255'], [' invert(1)invert(1)\n opacity(0) ', '0,0,0,0'], ['INVERT( 1 )', '0,255,255,255'], ['invert(1), opacity(0)', '255,0,0,255'],
            ['invert(1) x', '255,0,0,255'], ['x invert(1)', '255,0,0,255'], ['invert(1))', '255,0,0,255'], ['invert (1)', '255,0,0,255'], ['invert((1)', '255,0,0,255'], ['invert(1', '255,0,0,255']])
            pixel(filter, await draws(filter, filtered(filter)), 45, 45, color);
        for (const [filter, color] of [['drop-shadow(20 20 #00f)', '0,0,255,255'], ['drop-shadow(20 20 0 blue)', '0,0,255,255'], ['drop-shadow(20, 20 #00f)', '0,0,0,0'], ['drop-shadow(20 20 rgb(0,0,255))', '0,0,0,0'], ['drop-shadow(20 20 a(,)', '0,0,0,255']])
            pixel(filter, await draws(filter, filtered(filter, '<rect width="50" height="50" fill="#f00"/>')), 60, 60, color);
    },

    async 'long values'() {
        const n = 200000;
        await draws('digits', svg(`<filter id="f"><feOffset dx="${'1'.repeat(n)}x"/></filter><rect width="9" height="9" filter="url(#f)"/>`));
        await draws('angle', svg(`<marker id="m" orient="${'1'.repeat(n)}x"><rect/></marker><path d="M0 0h1" marker-start="url(#m)"/>`));
        await draws('unclosed references', svg(`<g fill="${'url(#'.repeat(n)}x y)"><rect width="9" height="9"/></g>`));
        await draws('spaces in references', svg(`<g fill="${'url('.repeat(n)}${' '.repeat(n)})"><rect width="9" height="9"/></g>`));
        await draws('font sources', svg(`<style>@font-face{font-family:a;src:${'url('.repeat(n)}}@font-face{font-family:a;src:url(${' '.repeat(n)}}</style>`));
        // (a value that each of many shapes reads again)
        await exceeds('dashes', svg(`<g stroke="red" stroke-dasharray="${'1 '.repeat(100000)}">${'<path d="M0 0h1"/>'.repeat(20000)}</g>`));
        for (const [value, blue] of [['url(#g)', true], [' url( "#g" ) red', true], ['url(#x y) url(#g)', true], ['url(url(#g)', true], ["url('#g)", true], ['url(#g', false], ['url(#g x)', false], ['url()', false], ['url(")', false]]) {
            const image = await draws(value, svg(`<linearGradient id="g"><stop stop-color="#00f"/></linearGradient><rect width="9" height="9" fill='${value.replace(/'/g, '&apos;')}'/>`));
            pixel(value, image, 5, 5, blue ? '0,0,255,255' : '0,0,0,0');
        }
    }
};

(async () => {
    const only = process.argv[2];
    for (const name in cases) if (!only || name.startsWith(only)) await cases[name]();
})().catch(err => panic(err.stack));
