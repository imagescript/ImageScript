const {Image} = require('..');
const fs = require('fs').promises;

const panic = message => {
    console.error(message);
    process.exit(1);
};

// CSS values in SVGs: colors within filter functions, the keywords every property takes, hue units and the case of
// keywords. Each form is compared with the plain one that has to give the same pixels (checked against Chromium)
const render = (body, options) => Image.renderSVG(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="100">${body}</svg>`, options);
const equal = (a, b) => a.bitmap.length === b.bitmap.length && a.bitmap.every((v, i) => v === b.bitmap[i]);
const same = async (name, body, plain, options) => {
    if (!equal(await render(body, options), await render(plain, options))) panic(`${name}: not the same pixels as the plain form`);
};
const differ = async (name, body, other, options) => {
    if (equal(await render(body, options), await render(other, options))) panic(`${name}: the same pixels as the other form`);
};
const color = async (name, body, expected, x = 30, y = 30) => {
    const got = (await render(body)).getPixelAt(x, y);
    if (got !== expected) panic(`${name}: ${got.toString(16).padStart(8, '0')} instead of ${expected.toString(16).padStart(8, '0')}`);
};
const rect = attributes => `<rect x="10" y="10" width="40" height="40" ${attributes}/>`;

(async () => {
    // --- colors with parentheses within drop-shadow() ---
    const filtered = filter => `<filter id="Tint"><feColorMatrix values="0 0 0 0 0  0 1 0 0 .5  0 0 1 0 0  0 0 0 1 0"/></filter>${rect(`fill="red" style="filter:${filter}"`)}`;
    for (const [value, plain] of [['rgb(0,0,255)', '#00f'], ['rgba(0, 0, 255, 1)', '#00f'], ['rgb(0 0 255)', '#00f'], ['rgb(0 0 255 / 50%)', '#0000ff80'], ['hsl(240, 100%, 50%)', '#00f'], ['hsl(.5turn 100% 50%)', '#0ff']]) {
        await same(`drop-shadow with ${value}`, filtered(`drop-shadow(20px 20px 0 ${value})`), filtered(`drop-shadow(20px 20px 0 ${plain})`));
        await same(`drop-shadow with ${value} first`, filtered(`drop-shadow(${value} 20px 20px)`), filtered(`drop-shadow(${plain} 20px 20px)`));
    }
    await color('drop-shadow with rgb()', filtered('drop-shadow(20px 20px 0 rgb(0,0,255))'), 0x0000ffff, 60, 60);

    for (const list of ['invert(1) S', 'S invert(1)', 'invert(1)S', 'url(#Tint) S', 'S url(#Tint)', 'S blur(2px) S'])
        await same(`filter list ${list}`, filtered(list.replaceAll('S', 'drop-shadow(20px 20px 0 rgb(0, 0, 255))')), filtered(list.replaceAll('S', 'drop-shadow(20px 20px 0 blue)')));

    // (invalid lists are ignored)
    for (const list of ['drop-shadow(20px, 20px, 0 rgb(0,0,255))', 'drop-shadow(20px 20px, rgb(0,0,255))', 'drop-shadow(20px 20px 0, blue)', 'drop-shadow(20px 20px rgb(0,0))', 'drop-shadow(20px 20px rgb(a b c))',
        'drop-shadow(20px 20px rgb (0,0,255))', 'drop-shadow(20px 20px 0 rgb(0,0,255)', 'drop-shadow(20px 20px rgb(rgb(0,0,255)))', 'drop-shadow(20px 20px 0 rgb(0,0,255)) foo', 'invert(1) foo(rgb(0,0,255))', 'invert(1))', '(invert(1))', 'invert (1)'])
        await same(`invalid filter list ${list}`, filtered(list), rect('fill="red"'));

    // (scanned in linear time)
    for (const part of ['(', 'a(', 'a( ', 'url(', 'drop-shadow(', 'rgb(0 ', 'a', ' ', ',']) {
        const long = part.repeat(Math.ceil(1e5 / part.length));
        for (const value of [long, `drop-shadow(${long})`, `drop-shadow(1px 1px rgb(${long}))`]) {
            const start = performance.now();
            await render(filtered(value));
            const took = performance.now() - start;
            if (took > 5000) panic(`filter of 100 KB of '${part}': took ${Math.round(took)} ms`);
        }
    }

    // --- initial, unset and revert ---
    // [property, the parent's value, the element's own value, the initial one, whether it's inherited, the element]
    const line = '<path d="M20 70L50 20L80 70" ATTRIBUTES/>';
    const stop = '<linearGradient id="g"><stop ATTRIBUTES/></linearGradient><rect width="50" height="50" fill="url(#g)"/>';
    const flood = '<filter id="g"><feFlood ATTRIBUTES/></filter><rect width="50" height="50" filter="url(#g)"/>';
    const light = '<filter id="g"><feDiffuseLighting ATTRIBUTES><feDistantLight elevation="90"/></feDiffuseLighting></filter><rect width="50" height="50" filter="url(#g)"/>';
    const box = rect('ATTRIBUTES'), stroked = rect('stroke="blue" stroke-width="8" ATTRIBUTES');
    const masked = '<mask id="m" ATTRIBUTES><rect width="100" height="100" fill="blue"/></mask><rect width="50" height="50" mask="url(#m)"/>';
    const shadowed = rect('fill="red" filter="drop-shadow(1em 0 0 blue)" ATTRIBUTES');
    for (const [name, parent, own, initial, inherited, element] of [
        ['fill', 'lime', 'red', 'black', true, box], ['stroke', 'lime', 'red', 'none', true, line], ['color', 'lime', 'red', 'black', true, rect('fill="currentColor" ATTRIBUTES')],
        ['opacity', '.5', '.2', '1', false, box], ['fill-opacity', '.5', '.2', '1', true, box], ['stroke-opacity', '.5', '.2', '1', true, stroked],
        ['stop-color', 'lime', 'red', 'black', false, stop], ['stop-opacity', '.5', '.2', '1', false, stop], ['flood-color', 'lime', 'red', 'black', false, flood],
        ['flood-opacity', '.5', '.2', '1', false, flood], ['lighting-color', 'lime', 'red', 'white', false, light], ['stroke-width', '16', '3', '1', true, line.replace('ATT', 'stroke="red" ATT')],
        ['font-size', '12', '8', '16', true, shadowed], ['mask-type', '', 'alpha', 'luminance', false, masked], ['transform', 'translate(5)', 'translate(20)', 'none', false, box],
        ['transform-origin', '', '9 9', '50% 50%', false, rect('transform="rotate(20)" ATTRIBUTES')], ['display', '', 'none', 'inline', false, box], ['visibility', 'hidden', 'visible', 'visible', true, box]
    ]) {
        const within = attributes => `<g ${parent && `${name}="${parent}"`}>${element.replace('ATTRIBUTES', attributes)}</g>`;
        await same(`${name}: initial`, within(`${name}="${own}" style="${name}:initial"`), within(`${name}="${initial}"`));
        await same(`${name}="initial"`, within(`${name}="initial"`), within(`${name}="${initial}"`));
        await same(`${name}: unset`, within(`${name}="${own}" style="${name}:unset"`), within(inherited ? '' : `${name}="${initial}"`));
        // (the browser's own style sheet has the origin at 0 0)
        await same(`${name}: revert`, within(`${name}="${own}" style="${name}:revert"`), within(inherited || name === 'transform-origin' ? '' : `${name}="${initial}"`));
        await same(`${name}: revert-layer`, within(`${name}="${own}" style="${name}:revert-layer"`), within(`${name}="${own}"`));
    }
    await color('fill: initial', `<g fill="red">${rect('style="fill:initial"')}</g>`, 0x000000ff);
    await color('opacity: initial', rect('fill="red" opacity=".5" style="opacity:initial"'), 0xff0000ff);
    await color('stop-color: initial', stop.replace('ATTRIBUTES', 'stop-color="red" style="stop-color:initial"'), 0x000000ff);
    // (properties without a presentation attribute)
    const yellow = '<rect width="100" height="100" fill="yellow"/>';
    for (const keyword of ['initial', 'unset', 'revert']) {
        await color(`mix-blend-mode: ${keyword}`, `<style>rect{mix-blend-mode:multiply}</style>${yellow}${rect(`fill="cyan" style="mix-blend-mode:${keyword}"`)}`, 0x00ffffff);
        await same(`marker: ${keyword}`, `<marker id="m" overflow="visible"><rect width="4" height="4"/></marker><path marker-start="url(#m)" style="marker:${keyword}" d="M20 20H60" stroke="red"/>`, '<path d="M20 20H60" stroke="red"/>');
    }

    // --- units of hues ---
    for (const [hue, degrees] of [['.5turn', 180], ['200grad', 180], ['3.14159265rad', 180], ['-.5turn', 180], ['1.25TURN', 90], ['-100grad', 270], ['120deg', 120], ['480', 120]]) {
        await same(`hsl(${hue})`, rect(`fill="hsl(${hue} 100% 50%)"`), rect(`fill="hsl(${degrees} 100% 50%)"`));
        await same(`hsla(${hue})`, rect(`fill="hsla(${hue}, 100%, 50%, .5)"`), rect(`fill="hsla(${degrees}, 100%, 50%, .5)"`));
    }
    for (const hue of ['.5turn', '200grad', '3.14159265rad', '180deg', '180']) await color(`hsl(${hue})`, rect(`fill="hsl(${hue} 100% 50%)"`), 0x00ffffff);

    // --- keywords in any case ---
    const defs = '<linearGradient id="Grad"><stop stop-color="lime"/></linearGradient><linearGradient id="grad"><stop stop-color="blue"/></linearGradient><clipPath id="Clip"><circle cx="30" cy="30" r="15"/></clipPath>'
        + '<mask id="Mask"><rect width="30" height="100" fill="#fff"/></mask><marker id="Mark" overflow="visible" markerUnits="userSpaceOnUse"><rect width="9" height="9" fill="context-stroke"/></marker>';
    const colored = attributes => `${defs}<g color="orange" fill="green">${rect(attributes)}</g>`;
    for (const [body, plain] of [
        [colored('fill="currentcolor"'), colored('fill="orange"')], [colored('fill="CURRENTCOLOR"'), colored('fill="orange"')], [colored('fill="NONE" stroke="CurrentColor"'), colored('fill="none" stroke="orange"')],
        [colored('fill="INHERIT"'), colored('fill="green"')], [colored('style="fill:INITIAL"'), colored('fill="black"')], [colored('color="currentcolor" fill="currentColor"'), colored('fill="orange"')],
        [colored('fill="URL(#Grad)"'), colored('fill="lime"')], [colored('fill="url(#none) NONE"'), colored('fill="none"')], [colored('fill="url(#none) CURRENTCOLOR"'), colored('fill="orange"')],
        [colored('display="NONE"'), defs], [colored('visibility="HIDDEN"'), defs], [colored('style="visibility:Collapse"'), defs],
        [colored('clip-path="URL(#Clip)"'), colored('clip-path="url(#Clip)"')], [colored('clip-path="NONE"'), colored('')], [colored('mask="Url(#Mask)"'), colored('mask="url(#Mask)"')],
        [colored('style="filter:DROP-SHADOW(20PX 20PX 0 CURRENTCOLOR) INVERT(1)"'), colored('style="filter:drop-shadow(20px 20px 0 orange) invert(1)"')], [colored('filter="NONE"'), colored('')],
        [`${yellow}${rect('fill="cyan" style="mix-blend-mode:MULTIPLY"')}`, `${yellow}${rect('fill="cyan" style="mix-blend-mode:multiply"')}`],
        [`${yellow}<g style="isolation:ISOLATE">${rect('fill="cyan" style="mix-blend-mode:multiply"')}</g>`, `${yellow}${rect('fill="cyan"')}`],
        [masked.replace('ATTRIBUTES', 'mask-type="ALPHA"'), masked.replace('ATTRIBUTES', 'mask-type="alpha"')], [masked.replace('ATTRIBUTES', 'style="mask-type:Alpha"'), masked.replace('ATTRIBUTES', 'mask-type="alpha"')],
        [stop.replace('ATTRIBUTES', 'color="red" stop-color="currentcolor"'), stop.replace('ATTRIBUTES', 'stop-color="red"')], [flood.replace('ATTRIBUTES', 'color="red" flood-color="CURRENTCOLOR"'), flood.replace('ATTRIBUTES', 'flood-color="red"')],
        [light.replace('ATTRIBUTES', 'color="red" lighting-color="currentcolor"'), light.replace('ATTRIBUTES', 'lighting-color="red"')],
        [flood.replace('ATTRIBUTES', 'flood-color="#844" color-interpolation-filters="SRGB"'), flood.replace('ATTRIBUTES', 'flood-color="#844" color-interpolation-filters="sRGB"')],
        ['<path d="M10 10H90V90H10ZM30 30H70V70H30Z" fill-rule="EvenOdd"/>', '<path d="M10 10H90V90H10ZM30 30H70V70H30Z" fill-rule="evenodd"/>'],
        ['<path d="M10 10L90 83L20 90Z" shape-rendering="CRISPEDGES"/>', '<path d="M10 10L90 83L20 90Z" shape-rendering="crispEdges"/>'],
        [rect('stroke="red" stroke-width="20" paint-order="STROKE"'), rect('stroke="red" stroke-width="20" paint-order="stroke"')],
        [line.replace('ATTRIBUTES', 'stroke="RED" stroke-width="14PX" stroke-linecap="SQUARE" stroke-linejoin="Round" stroke-dasharray="NONE"'), line.replace('ATTRIBUTES', 'stroke="red" stroke-width="14" stroke-linecap="square" stroke-linejoin="round"')],
        [line.replace('ATTRIBUTES', 'stroke="red" stroke-width="14" stroke-linecap="ROUND" stroke-linejoin="BEVEL"'), line.replace('ATTRIBUTES', 'stroke="red" stroke-width="14" stroke-linecap="round" stroke-linejoin="bevel"')],
        [`${defs}<path d="M20 20H60" stroke="red" style="MARKER:URL(#Mark)"/>`, `${defs}<path d="M20 20H60" stroke="red" style="marker:url(#Mark)"/>`],
        [`${defs.replace('visible', 'VISIBLE').replace('context-stroke', 'CONTEXT-STROKE')}<path d="M20 20H60" stroke="red" marker-end="url(#Mark)"/>`, `${defs}<path d="M20 20H60" stroke="red" marker-end="url(#Mark)"/>`],
        [rect('transform="rotate(20)" transform-origin="CENTER"'), rect('transform="rotate(20)" transform-origin="center"')]
    ]) await same(body.replace(defs, ''), body, plain);
    await color('fill: currentcolor', `<g color="red">${rect('fill="currentcolor"')}</g>`, 0xff0000ff);
    await color('fill: NONE', rect('fill="NONE"'), 0);

    // (an id keeps its case, in every form of a reference)
    for (const reference of ['url(#Grad)', 'URL(#Grad)', 'url(\'#Grad\') NONE']) await color(reference, colored(`fill="${reference}"`), 0x00ff00ff);
    await color('url(#grad)', colored('fill="url(#grad)"'), 0x0000ffff);
    await color('url(#GRAD)', colored('fill="url(#GRAD) RED"'), 0xff0000ff);
    // (as do classes and ids in selectors)
    await color('class', `<style>.Aa{fill:RED} .aa{fill:blue} #ID{fill:lime}</style>${rect('class="Aa" id="Id"')}`, 0xff0000ff);
    // (invalid values fall back to what they override)
    for (const value of ['foo', 'INITIALS', '#12', 'context-foo']) await color(`fill: ${value}`, `<g fill="lime">${rect(`fill="red" style="fill:${value}"`)}</g>`, 0xff0000ff);
    // (attributes that aren't CSS properties are case-sensitive)
    const gradient = attributes => `<linearGradient id="g" x2=".2" ${attributes}><stop stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient>${rect('fill="url(#g)"')}`;
    await same('spreadMethod', gradient('spreadMethod="REPEAT"'), gradient(''));
    await same('gradientUnits', gradient('gradientUnits="USERSPACEONUSE"'), gradient(''));

    // --- fonts ---
    const [serif, sans] = await Promise.all(['NotoSerif-Regular', 'NotoSans-Regular'].map(name => fs.readFile(`./tests/fonts/resvg/${name}.ttf`)));
    const options = {font: [serif, sans]};
    const text = (attributes, before = '') => `${before}<g font-size="30"><text x="50" y="50" ${attributes}>Text</text></g>`;
    await differ('font-family', text('font-family="Noto Sans"'), text('font-family="Noto Serif"'), options);
    for (const [body, plain] of [
        [text('style="font-family:\'Noto Sans\'"'), text('font-family="Noto Sans"')],
        [text('text-anchor="MIDDLE" font-family="Noto Sans"'), text('text-anchor="middle" font-family="Noto Sans"')], [text('text-anchor="End"'), text('text-anchor="end"')],
        [text('text-decoration="UNDERLINE"'), text('text-decoration="underline"')], [text('font-size="LARGE"'), text('font-size="large"')], [text('font-variant="SMALL-CAPS"'), text('font-variant="small-caps"')],
        [text('writing-mode="TB"'), text('writing-mode="tb"')], [text('dominant-baseline="HANGING"'), text('dominant-baseline="hanging"')], [text('text-rendering="OPTIMIZESPEED"'), text('text-rendering="optimizeSpeed"')],
        [text('style="font:SMALL-CAPS 20PX/2 Noto Sans"'), text('font-size="20" font-variant="small-caps" font-family="Noto Sans"')],
        [text('font-family="Noto Sans" style="font:initial"'), text('font-size="16"')], [text('font-size="9" font-family="Noto Sans" style="font:inherit"'), text('')],
        [text('font-family="Noto Sans" style="font-family:INITIAL"'), text('')]
    ]) await same(body, body, plain, options);
    // (an embedded font whose name and data: URI have capitals)
    const face = (source, family) => `<style>@font-face{font-family:"${family}";src:${source}(data:font/ttf;base64,${sans.toString('base64')})}</style>`;
    await same('@font-face', text('font-family="My Font"', face('URL', 'My Font')), text('font-family="Noto Sans"'), options);
})();
