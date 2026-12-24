const {Image} = require('..');

const panic = message => {
    console.error(message);
    process.exit(1);
};

// custom properties, @media, selectors, references to missing elements, <switch> and pathLength in SVGs: what each
// form draws was checked against Chromium
const document = (body, attributes = 'width="100" height="100"') => `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`;
const render = (body, attributes) => Image.renderSVG(document(body, attributes));
const hex = color => color.toString(16).padStart(8, '0');
const color = async (name, body, expected, attributes, x = 30, y = 30) => {
    const got = (await render(body, attributes)).getPixelAt(x, y);
    if (got !== expected) panic(`${name}: ${hex(got)} instead of ${hex(expected)}`);
};
const same = async (name, body, plain, allowed = 0) => {
    const a = await render(body), b = await render(plain);
    const differing = a.bitmap.filter((v, i) => Math.abs(v - b.bitmap[i]) > (allowed ? 24 : 2)).length;
    if (differing > allowed) panic(`${name}: ${differing} channels differ from the plain form`);
};
const rect = (attributes = '') => `<rect x="10" y="10" width="40" height="40" ${attributes}/>`;
const styled = (css, body = rect()) => `<style><![CDATA[${css}]]></style>${body}`;
const RED = 0xff0000ff, LIME = 0x00ff00ff, BLUE = 0x0000ffff, BLACK = 0x000000ff, NONE = 0;

(async () => {
    // --- references to missing elements and to other ones ---
    const defs = '<defs><filter id="tint"><feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 1  0 0 0 1 0"/></filter><filter id="empty"/><clipPath id="clip"><rect width="20" height="20"/></clipPath>'
        + '<mask id="mask"><rect width="20" height="20" fill="#fff"/></mask><rect id="other" width="1" height="1"/></defs>';
    for (const property of ['filter', 'clip-path', 'mask'])
        for (const target of ['missing', 'other', property === 'mask' ? 'clip' : 'mask'])
            for (const body of [rect(`fill="red" ${property}="url(#${target})"`), `<g style="${property}:url(#${target})">${rect('fill="red"')}</g>`]) await color(body, defs + body, RED);
    for (const [filter, expected] of [['url(#missing) url(#tint)', BLUE], ['url(#tint) url(#other)', BLUE], ['url(#other) invert(1)', 0x00ffffff], ['url(#empty)', NONE]])
        await color(filter, defs + rect(`fill="red" filter="${filter}"`), expected);
    await color('mask on a mask', `${defs}<mask id="m" mask="url(#other)"><rect width="99" height="99" fill="#fff"/></mask>${rect('fill="red" mask="url(#m)"')}`, RED);
    // (the ones beside it apply)
    await color('mask with clip-path', defs + rect('fill="red" mask="url(#other)" clip-path="url(#clip)"'), NONE);
    await color('clip-path with mask', defs + rect('fill="red" clip-path="url(#other)" mask="url(#mask)"'), NONE);
    // (the root's mask hides it)
    await color('mask on the root', defs + rect('fill="red"'), NONE, 'width="100" height="100" mask="url(#other)"');

    // --- <switch> ---
    await color('switch', `<switch><foreignObject width="99" height="99"><p xmlns="http://www.w3.org/1999/xhtml">x</p></foreignObject>${rect('fill="red"')}${rect('fill="blue"')}</switch>`, RED);

    // --- pathLength ---
    const stroked = (shape, attributes) => `<${shape} fill="none" stroke="red" stroke-width="10" ${attributes}/>`;
    for (const [shape, length] of [['line x1="10" y1="20" x2="90" y2="20"', 80], ['rect x="10" y="10" width="60" height="40"', 200], ['polyline points="10,10 90,10 90,60"', 130], ['polygon points="10,10 90,10 90,70"', 240],
        ['path d="M10 10H90M10 50H70"', 140], ['circle cx="50" cy="50" r="30"', 60 * Math.PI], ['ellipse cx="50" cy="50" rx="30" ry="30"', 60 * Math.PI]]) {
        // (curves are measured as the lines they're drawn with, a little shorter)
        const scale = length / 100, allowed = /^(circle|ellipse)/.test(shape) ? 50 : 0;
        await same(`pathLength: ${shape}`, stroked(shape, 'pathLength="100" stroke-dasharray="15 10" stroke-dashoffset="5"'), stroked(shape, `stroke-dasharray="${15 * scale} ${10 * scale}" stroke-dashoffset="${5 * scale}"`), allowed);
        await same(`pathLength in CSS: ${shape}`, styled('*{stroke-dasharray:15 10;stroke-dashoffset:-5}', stroked(shape, 'pathLength="1e2"')), stroked(shape, `stroke-dasharray="${15 * scale} ${10 * scale}" stroke-dashoffset="${-5 * scale}"`), allowed);
        // (0 scales infinitely, which strokes it solid, like values that aren't numbers; negative ones are ignored)
        for (const value of ['0', '-0', '', 'x', '50px', '50%', '50 50']) await same(`pathLength="${value}"`, stroked(shape, `pathLength="${value}" stroke-dasharray="0 10 5 5" stroke-dashoffset="3"`), stroked(shape, ''));
        await same('pathLength="-50"', stroked(shape, 'pathLength="-50" stroke-dasharray="15 10"'), stroked(shape, 'stroke-dasharray="15 10"'));
    }
    await same('pathLength on a group', `<g pathLength="10">${stroked('line x2="90"', 'stroke-dasharray="5"')}</g>`, stroked('line x2="90"', 'stroke-dasharray="5"'));
    // (a donut chart: its parts end where the next ones start)
    const part = (share, start, fill) => `<circle cx="50" cy="50" r="30" fill="none" stroke="${fill}" stroke-width="20" pathLength="100" stroke-dasharray="${share} ${100 - share}" stroke-dashoffset="${-start}"/>`;
    const donut = await render(part(25, 0, 'red') + part(50, 25, 'lime') + part(25, 75, 'blue'));
    for (const [x, y, expected] of [[72, 72, RED], [30, 72, LIME], [30, 30, LIME], [72, 30, BLUE]]) if (donut.getPixelAt(x, y) !== expected) panic(`donut at ${x}, ${y}: ${hex(donut.getPixelAt(x, y))}`);

    // --- custom properties ---
    for (const [css, expected, body] of [
        [':root{--c:red}rect{fill:var(--c)}', RED], ['svg{--c:red}rect{fill:VAR( --c )}', RED], ['svg{--c:RED}rect{fill:var(--c)}', RED], ['svg{--C:red;--c:blue}rect{fill:var(--C)}', RED], ['svg{--größe:red}rect{fill:var(--größe)}', RED],
        ['', RED, rect('style="--c:red;fill:var(--c)"')], ['', RED, rect('style="--c:red;fill:var(--c"')], ['svg{--c:/**/red/**/}rect{fill:var(/**/--c/**/)}', RED], ['rect{fill:red!important}rect{--c:blue;fill:var(--c)}', RED],
        // fallbacks, also ones with commas and other references
        ['rect{fill:var(--c, red)}', RED], ['rect{fill:var(--c, var(--d, red))}', RED], ['svg{--d:red}rect{fill:var(--c,var(--d,blue))}', RED], ['rect{fill:var(--c,rgb(255,0,0))}', RED], ['svg{--c:red}rect{fill:var(--c,var(--d))}', RED],
        // without a value a property is unset, it doesn't fall back to what the declaration overrides
        ['g{fill:lime}rect{fill:red}rect{fill:var(--c)}', LIME, `<g>${rect('fill="red"')}</g>`], ['svg{--c:foo}g{fill:lime}rect{fill:red;fill:var(--c)}', LIME, `<g>${rect()}</g>`], ['g{fill:lime}rect{fill:var(--c,)}', LIME, `<g>${rect()}</g>`],
        ['rect{opacity:var(--c)}', RED, rect('fill="red" opacity=".3"')], ['svg{--c:;fill:lime}rect{fill:var(--c,red)}', LIME], ['svg{--c:;}rect{fill:var(--c) red}', RED],
        // (one with wrong syntax isn't there)
        ...['var()', 'var(c)', 'var(--c --d)', 'var(--,red)', 'var(--c,var(d))'].map(value => [`svg{--c:red}rect{fill:lime}rect{fill:${value}}`, LIME]),
        // inheritance: the references are replaced where the property is declared
        ['svg{--c:red}g{--c:lime}rect{fill:var(--c)}', LIME, `<g>${rect()}</g>`], ['svg{--a:red;--c:var(--a)}g{--a:blue}rect{fill:var(--c)}', RED, `<g>${rect()}</g>`], ['.a{--c:red}rect{fill:var(--c,lime)}', LIME, `<g class="a"/>${rect()}`],
        ['svg{--c:red}g{--c:initial}rect{fill:var(--c,lime)}', LIME, `<g>${rect()}</g>`], ['svg{--c:red}rect{--c:lime;--c:inherit;fill:var(--c)}', RED], ['svg{--c:red}rect{--c:UNSET;fill:var(--c)}', RED],
        ['svg{--c:red}rect{--c:lime}', LIME, rect('style="--c:revert-layer;fill:var(--c)"')], ['g{fill:lime}rect{fill:var(--c,inherit)}', LIME, `<g>${rect('fill="red"')}</g>`],
        ['svg{--c:red}#u{--c:lime}#p{fill:var(--c)}', LIME, `<defs>${rect('id="p"')}</defs><use id="u" href="#p"/>`],
        // the cascade
        ['rect{--c:red!important;--c:blue;fill:var(--c)}', RED, rect('style="--c:lime"')], ['rect.a{--c:red}rect{--c:blue;fill:var(--c)}', RED, rect('class="a"')], ['rect{--c:blue!important;fill:var(--c)}', RED, rect('style="--c:red!important"')],
        // cycles have no value, what isn't part of them has
        ['svg{--a:var(--b);--b:var(--c);--c:red}rect{fill:var(--a)}', RED], ['svg{--a:var(--b);--b:var(--a);fill:lime}rect{fill:var(--a)}', LIME], ['svg{--a:var(--b,blue);--b:var(--a,blue)}rect{fill:var(--a,red)}', RED],
        ['svg{--a:red}g{--a:var(--a,blue)}rect{fill:var(--a,lime)}', LIME, `<g>${rect()}</g>`], ['svg{--a:var(--b);--b:var(--a);--c:var(--a,red)}rect{fill:var(--c,blue)}', RED], ['svg{--b:red;--a:var(--b,var(--a))}rect{fill:var(--a,blue)}', RED],
        // parts of values
        ['svg{--r:255;--g:0}rect{fill:rgb(var(--r),var(--g),0)}', RED], ['svg{--h:0 100% 50%}rect{fill:hsl(var(--h))}', RED], ['svg{--c:re}g{fill:lime}rect{fill:var(--c)d}', LIME, `<g>${rect()}</g>`], ['svg{--c:currentColor;color:red}rect{color:lime;fill:var(--c)}', LIME],
        ['svg{--c:clip}rect{fill:red;clip-path:url(#var(--c))}', RED, defs + rect()],
        // presentation attributes take them, but not transform
        ['svg{--c:red}', RED, rect('fill="var(--c)"')], ['', RED, rect('fill="var(--c, red)"')], ['svg{fill:lime}', LIME, rect('fill="var(--c)"')], ['svg{--c:none}', NONE, rect('display="var(--c)"')], ['svg{--c:url(#clip)}', NONE, defs + rect('clip-path="var(--c)"')],
        ['svg{--c:translate(50px)}', BLACK, rect('transform="var(--c)"')], ['svg{--c:translate(50px)}rect{transform:var(--c)}', NONE],
        ['svg{--c:red}', RED, `<linearGradient id="g"><stop stop-color="var(--c)"/></linearGradient>${rect('fill="url(#g)"')}`],
        ['svg{--m:url(#m)}path{marker:var(--m)}', RED, '<marker id="m" overflow="visible"><circle r="5" fill="red"/></marker><path d="M30 30H90"/>'],
        [':root{--c:red}@media (prefers-color-scheme:dark){:root{--c:lime}}rect{fill:var(--c)}', RED]
    ]) await color(css || body, styled(css, body), expected);
    await same('number next to a unit', styled('svg{--n:9}rect{stroke:red;stroke-width:var(--n)px}'), rect('stroke="red"'));
    await same('references next to each other', styled('svg{--a:12;--b:4}rect{stroke:red;stroke-width:5;stroke-dasharray:var(--a)var(--b)}'), rect('stroke="red" stroke-width="5" stroke-dasharray="12 4"'));

    // --- @media, in a document of 200 x 100 ---
    for (const [matches, queries] of [
        [true, ['', 'all', 'screen', 'SCREEN', 'only screen', 'not print', 'not foo', 'screen, print', 'print, screen', '(min-width:200px)', '(max-width:200px)', '(width:200px)', '(width)', '(min-height:100px)', '(MIN-WIDTH:100PX)', '(min-width: 12.5em)',
            '(min-width:12.5rem)', '(min-width:2in)', '(min-width:0)', '(min-width:-1px)', '(min-width:1e2px)', '(orientation:landscape)', '(orientation)', '(prefers-color-scheme:light)', '(prefers-color-scheme)', 'not (prefers-color-scheme:dark)',
            'not all and (min-width:300px)', 'screen and (min-width:100px) and (max-width:250px)', 'screen and not (min-width:300px)', '(min-width:300px) or (min-width:1px)', '(min-width:300px), (min-width:1px)',
            '((min-width:1px) and (min-width:2px)) or (max-width:1px)', '(not (min-width:300px))', 'not ((min-width:300px))', '(foo) or (width)', 'not ((foo) and (max-width:1px))', 'foo(bar) or (width)', '(min-width:100px)and (width)',
            '(width>=200px)', '(width < 201px)', '(width=200px)', '(200px<=width)', '(100px<width<300px)', '(300px>=width>100px)', '(foo),(width)', '(width),', 'print and (foo), screen']],
        [false, ['print', 'not screen', 'not all', 'speech', 'foo', '(min-width:201px)', '(max-width:199px)', '(max-height:99px)', '(min-width:12.6em)', '(min-width:200)', '(min-width: 100 px)', '(max-width:-1px)', '(orientation:portrait)', '(orientation:foo)',
            '(prefers-color-scheme:dark)', '(prefers-color-scheme:foo)', 'not all and (min-width:100px)', 'screen and (min-width:300px)', '(min-width:1px) and (min-width:300px)', 'screen and (min-width:300px) or (min-width:1px)',
            '(min-width:1px) and (min-width:2px) or (width)', 'not not (width)', '(foo)', 'not (foo)', '(foo:1)', 'not (foo:1)', '(foo) and (width)', 'not all and (foo)', 'screen and (foo)', '(width>200px)', '(100px<=width<=150px)', '(100px<width>50px)',
            '(height<width)', '(min-width>=100px)', '(width > = 100px)', 'foo(bar)', 'not foo(bar)', '(min-width:100px', 'screen and(width)', 'screen (width)', '(width) screen', 'and', 'only', 'only (width)', 'not', 'screen and', 'or', '()', '(width) (height)']]
    ]) for (const query of queries) await color(`@media ${query}`, styled(`rect{fill:red}@media ${query}{rect{fill:lime}}`), matches ? LIME : RED, 'width="200" height="100"');
    await color('square', styled('@media (orientation:portrait){rect{fill:lime}}'), LIME);
    // (the document's size, not its viewBox's or the one it's rendered at)
    await color('viewBox', styled('@media (width:100px){rect{fill:lime}}'), LIME, 'width="100" height="100" viewBox="0 0 80 80"');
    if ((await Image.renderSVG(document(styled('@media (width:100px){rect{fill:lime}}')), {width: 300})).getPixelAt(90, 90) !== LIME) panic('@media: not the document\'s size');
    for (const [css, expected] of [
        ['@media(width){rect{fill:lime}}', LIME], ['@MEDIA screen{rect{fill:lime}}', LIME], ['@media screen{@media print{rect{fill:red}}rect{fill:lime}}', LIME], ['@media print{@media screen{rect{fill:red}}rect{fill:red}}', BLACK],
        ['@media screen{rect{fill:red}}rect{fill:lime}', LIME], ['@media screen{rect{fill:lime}', LIME], ['@media screen{@import "x";rect{fill:lime}}', LIME], ['foo @media screen{rect{fill:red}}', BLACK], ['@mediafoo screen{rect{fill:red}}', BLACK]
    ]) await color(css, styled(css), expected);
    for (const [media, expected] of [['print', BLACK], ['screen', LIME], ['', LIME], ['(min-width:101px)', BLACK]]) await color(`<style media="${media}">`, `<style media="${media}">rect{fill:lime}</style>${rect()}`, expected);

    // --- selectors: the numbers of the elements in this group that each one matches ---
    const shapes = ['rect class="a"', 'circle class="b"', 'rect class="a b" id="i"', 'circle', 'rect class="c"', 'path', 'rect', 'ellipse class="b"'];
    const drawn = shapes.map((shape, i) => {
        const [name] = shape.split(' '), x = 10 * i;
        const element = name === 'rect' ? `<${shape} x="${x}" width="9" height="9"/>` : name === 'path' ? `<path d="M${x} 0h9v9h-9z"/>` : `<${shape} cx="${x + 4.5}" cy="4.5" ${name === 'circle' ? 'r="4"' : 'rx="4" ry="4"'}/>`;
        return name === 'path' ? `<g>${element}</g>` : element;
    }).join('');
    const matched = async css => {
        const image = await render(`<g id="w">${drawn}</g>${styled(css, '')}`);
        return shapes.map((_, i) => image.getPixelAt(10 * i + 5, 5) === LIME ? i + 1 : '').join('');
    };
    for (const [expected, selectors] of Object.entries({
        '12345678': [':root', 'svg:root', '#w>:nth-child(n)', '#w>:nth-child(n-2)', ':not(g)', 'svg:first-child', ':nth-child(1):root', '#w>*:not(svg>rect)'],
        '1357': [':root rect', ':root>g>rect', '#w>:nth-child(2n+1)', '#w>:nth-child(ODD)', 'rect:Nth-Child(2N+1)', '#w>:not(:nth-child(2n))', '#w>:not(:not(rect))', '#w>rect:not(:hover)', '#w>:is(:foo,rect)', '#w>:is(:foo(a,b),rect)', '#w>:is(rect, )', '#w>:where(rect)'],
        '2468': ['#w>:nth-child(2n)', '#w>:nth-child(even)', '#w>:not(rect)', '#w>:not(rect),rect::before'],
        '345678': ['#w>:nth-child(n+3)', '#w>:nth-child(n+2):not(.a + .b)', '#w>:nth-child(n + 3)'], '123': ['#w>:nth-child(-n+3)'], '258': ['#w>:nth-child( 3n - 1 )', '#w>:nth-child(3n -1)', '#w>:nth-last-child(3n+1)'],
        '147': ['#w>:nth-child(3n+1)', '#w>:nth-child(+3n+ 1)'], '135': ['#w>:nth-child(-2n+5)', '#w>:is(.a,.c)', '#w> :is( .a , .c )', '#w>:is(:is(.a),:where(.c))'], '2': ['#w>:nth-child(0n+2)', '#w>:nth-child(+2)'], '1': ['#w>:nth-child(1)', 'rect:first-of-type'],
        '8': ['#w>:last-child', '#w>:nth-last-child(1)', 'ellipse:only-of-type'], '78': ['#w>:nth-last-child(-n+2)'], '6': ['path:only-child', 'g :is(g path)', '#w>:not([class]):not(rect):not(circle)'],
        '1268': ['#w>:nth-of-type(1)', '#w>:first-of-type'], '4678': ['#w>:last-of-type', '#w>:nth-last-of-type(1)'], '68': ['#w>:only-of-type'], '3': ['rect:nth-of-type(2)', '[class="a b"]', '[class = \'a b\' ]', '#w>.a:is(.b)', 'rect:is(#i,.x)'], '37': ['rect:nth-of-type(2n)'],
        '4567': ['#w>:not(.a):not(.b)', '#w>:not(.a,.b)', '#w>*:not(.a, .b)'], '467': ['#w>:not([class])'], '1245678': ['#w>:not([class="a b"])'], '2345678': ['#w>:not(:first-child)', '#w>:first-child~*'], '123457': ['#w>:is(rect,circle)', ':is(svg,g)>:is(rect,g>circle)'],
        '24': [':is(rect+circle)', 'rect:hover,circle', '#w>*:not(rect,ellipse,g)'], '5': ['#w>.a~:is(.b~.c)', 'rect:not(:is(.a,:nth-of-type(4)))'], '12345': ['#w>:not(.c~*)'],
        '': ['g:root', '#w>:nth-child(0)', '#w>:nth-child(-1)', '#w>:nth-child(3 n)', '#w>:nth-child(+ 2)', '#w>:nth-child(n+-2)', '#w>:nth-child()', '#w>:nth-child(a)', '#w>:nth-child (1)', '#w>:nth-child(1.5)', '#w>*:not(#w *)', '#w>:not()', '#w>:not(:foo)', '#w>:not(,rect)', '#w>:is()',
            '#w>rect:hover', 'rect:focus,circle:visited', 'rect:active', 'rect:enabled', 'rect:target', ':not(rect', 'rect:foo', '#w>:is(> rect)', ':not(*)', 'svg:nth-child(2)']
    })) for (const selector of selectors) {
        const got = await matched(`${selector}{fill:lime}`);
        if (got !== expected) panic(`${selector}: matches ${got || 'nothing'} instead of ${expected || 'nothing'}`);
    }
    // specificity: of the most specific one in :is() and :not(), none in :where(), a class for the others
    for (const [css, expected] of [
        [':is(#i,.a){fill:lime}rect.a.b{fill:red}', '13'], [':is(.a,#nope){fill:lime}rect.a.b{fill:red}', '13'], [':where(#i){fill:lime}rect{fill:red}', ''], ['rect:not(#x,.y){fill:lime}rect.a.b{fill:red}', '1357'], ['rect:nth-child(n){fill:lime}rect{fill:red}', '1357'],
        ['rect:nth-child(n){fill:lime}rect.a{fill:red}', '57'], [':root rect{fill:lime}svg rect{fill:red}', '1357'], ['rect:not(:hover){fill:lime}rect{fill:red}', '1357'], [`#i{fill:lime}rect${'.a'.repeat(12)}{fill:red}`, '3'], [':is(:foo#x,rect){fill:lime}.a{fill:red}', '57']
    ]) {
        const got = await matched(css);
        if (got !== expected) panic(`${css}: ${got || 'nothing'} is green instead of ${expected || 'nothing'}`);
    }
})().catch(err => panic(err.stack));
