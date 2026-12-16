const {Image, Colors} = require('..');
const fs = require('fs').promises;
const samePixels = require('./util/pixels');

const panic = message => {
    console.error(message);
    process.exit(1);
};

(async () => {
    {
        const svg = await fs.readFile('./tests/svgs/potato.svg');
        const image = await Image.renderSVG(svg.toString(), {scale: 256 / 36});
        const encoded = await image.encodePNG({compression: 1, metadata: {creationTime: 0, software: ''}});

        if (process.env.OVERWRITE_TEST)
            await fs.writeFile('./tests/targets/potato.png', encoded);

        const target = await fs.readFile('./tests/targets/potato.png');
        if (!await samePixels(target, encoded)) panic('potato doesn\'t match');
    }

    {
        // gradients, clip paths, masks, style sheets, symbols, strokes and fill rules
        const svg = await fs.readFile('./tests/svgs/features.svg');
        const image = await Image.renderSVG(svg, {width: 480});
        if (image.width !== 480 || image.height !== 320) panic('features: unexpected size');

        const encoded = await image.encodePNG({compression: 1, metadata: {creationTime: 0, software: ''}});

        if (process.env.OVERWRITE_TEST)
            await fs.writeFile('./tests/targets/svg-features.png', encoded);

        const target = await fs.readFile('./tests/targets/svg-features.png');
        if (!await samePixels(target, encoded)) panic('features don\'t match');
    }

    // a gradient's stops are evaluated exactly: a stripe between two hard edges is as wide as its offsets say, however
    // long the gradient vector (with a table of 1024 samples, the first one was lost and the second one 4 pixels wide) (#97)
    for (const [end, start, stop] of [[10000, 10, 10.03], [2000, 50, 50.15]]) {
        const image = await Image.renderSVG(`<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="1"><defs>
            <linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" x2="${end}" y1=".5" y2=".5">
            <stop offset="${start}%" stop-color="red"/><stop offset="${start}%" stop-color="blue"/>
            <stop offset="${stop}%" stop-color="blue"/><stop offset="${stop}%" stop-color="red"/></linearGradient></defs>
            <rect width="10000" height="1" fill="url(#g)"/></svg>`);
        const blue = [];
        for (let x = 0; x < image.width; x++) if (image.bitmap[x * 4 + 2] === 255) blue.push(x);
        if (blue.join() !== '1000,1001,1002') panic(`gradient stripe over ${end}: blue at ${blue.join() || 'no pixel'}, not 1000-1002`);
    }

    // resvg's test cases (but the filters and text, see svg-filters.js and svg-text.js): XML entities, style sheets, switch, nested svg and
    // aspect ratios, gradients, patterns, clip paths, masks, markers, images, colors, lines, arcs, caps, symbols
    await require('./util/resvg')(file => !file.startsWith('filters/') && !file.startsWith('text/'), panic);

    {
        // images embedded as data URIs: placed at their size, the pixels are the decoded image's
        const {Animation, Image, Frame} = require('..');
        const pixel = (x, y, alpha) => Colors.fromRGBA(x * 10, y * 15, 128, alpha && x > 20 ? 0 : 255);
        const source = new Image(24, 16), opaque = new Image(24, 16);
        for (let y = 0; y < 16; y++)
            for (let x = 0; x < 24; x++) {
                source.setPixelAt(x, y, pixel(x, y, true));
                opaque.setPixelAt(x, y, pixel(x, y, false));
            }
        const rect = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect width="12" height="16" fill="#0f0"/></svg>';
        const gif = await new Animation([new Frame(opaque.clone())]).encodeGIF();
        const jpeg = await opaque.encodeJPEG({quality: 90});
        const cases = [
            ['image/png', await source.encodePNG({compression: 1}), source],
            ['image/webp', await source.encodeWebP(), source],
            ['image/gif', gif, (await Animation.decode(gif)).frames[0].image],
            ['image/jpeg', jpeg, await Image.decode(jpeg)],
            ['image/svg+xml', require('zlib').gzipSync(rect), await Image.renderSVG(rect)]
        ];
        for (const [type, data, expected] of cases) {
            const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><image href="data:${type};base64,${Buffer.from(data).toString('base64')}"/></svg>`;
            const image = await Image.renderSVG(svg);
            for (let i = 0; i < image.bitmap.length; i += 4) {
                const a = image.bitmap[i + 3], b = expected.bitmap[i + 3];
                if (a !== b || (a && [0, 1, 2].some(c => image.bitmap[i + c] !== expected.bitmap[i + c]))) panic(`embedded ${type}: pixel ${i / 4} differs`);
            }
        }
    }

    {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="2in" height="1cm"/>';
        const image = await Image.renderSVG(svg);
        if (image.width !== 192 || image.height !== 38) panic('units: unexpected size');
    }

    // the bounding box of a group (the default region of its mask or filter, objectBoundingBox units) counts the content
    // of its uses, placed as they are rendered, and not its definitions: as if that content were drawn in the group
    {
        const svg = body => `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><defs>
            <symbol id="s" viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/></symbol>
            <rect id="r" width="10" height="8" fill="blue"/><g id="g"><use href="#r" x="2"/></g>
            <mask id="m"><rect x="-100" y="-100" width="300" height="300" fill="white"/></mask>
            <mask id="half" maskContentUnits="objectBoundingBox"><rect width=".5" height="1" fill="white"/></mask>
            <clipPath id="c" clipPathUnits="objectBoundingBox"><rect width=".5" height=".5"/></clipPath>
            <filter id="f"><feGaussianBlur stdDeviation="1"/></filter></defs>${body}</svg>`;
        const cases = [
            ['mask, use of a symbol', '<g mask="url(#m)"><use href="#s" x="4" y="4" width="20" height="20"/></g>',
                '<g mask="url(#m)"><rect x="4" y="4" width="20" height="20" fill="red"/></g>'],
            ['mask, use of a use', '<g mask="url(#m)"><use href="#g" x="20" y="20"/></g>',
                '<g mask="url(#m)"><rect x="22" y="20" width="10" height="8" fill="blue"/></g>'],
            ['mask content in objectBoundingBox units', '<g mask="url(#half)"><use href="#s" x="4" y="4" width="20" height="20"/><use href="#r" x="40" y="10"/></g>',
                '<g mask="url(#half)"><rect x="4" y="4" width="20" height="20" fill="red"/><rect x="40" y="10" width="10" height="8" fill="blue"/></g>'],
            ['clip path in objectBoundingBox units', '<g clip-path="url(#c)"><use href="#s" x="4" y="4" width="20" height="20"/></g>',
                '<g clip-path="url(#c)"><rect x="4" y="4" width="20" height="20" fill="red"/></g>'],
            ['filter region', '<g filter="url(#f)"><use href="#s" x="10" y="6" width="16" height="16"/></g>',
                '<g filter="url(#f)"><rect x="10" y="6" width="16" height="16" fill="red"/></g>'],
            ['definitions in the group', '<g mask="url(#half)"><defs><rect id="far" width="64" height="32"/></defs><rect x="10" y="10" width="20" height="10" fill="green"/></g>',
                '<g mask="url(#half)"><rect x="10" y="10" width="20" height="10" fill="green"/></g>']
        ];
        for (const [name, used, drawn] of cases) {
            const a = await Image.renderSVG(svg(used)), b = await Image.renderSVG(svg(drawn));
            if (!b.bitmap.some(v => v)) panic(`group bounding box, ${name}: the reference is empty`);
            if (!Buffer.from(a.bitmap).equals(Buffer.from(b.bitmap))) panic(`group bounding box, ${name}: the pixels differ from drawing the content in the group`);
        }
    }
})();
