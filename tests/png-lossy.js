const {Image, Frame, Animation} = require('..');

const panic = message => {
    console.error(message);
    process.exit(1);
};

const rejects = async (name, fn, Type) => {
    try {
        await fn();
    } catch (error) {
        if (!(error instanceof Type)) panic(`${name}: wrong error ${error?.constructor?.name}: ${error?.message}`);
        return;
    }
    panic(`${name}: accepted`);
};

// the chunks of a PNG: type -> bodies
const chunks = png => {
    const found = {};
    for (let offset = 8; offset < png.length;) {
        const length = Buffer.from(png).readUInt32BE(offset), type = Buffer.from(png).toString('latin1', offset + 4, offset + 8);
        (found[type] ??= []).push(png.subarray(offset + 8, offset + 8 + length));
        offset += 12 + length;
    }
    return found;
};

const colorsOf = image => {
    const seen = new Set();
    for (let i = 0; i < image.bitmap.length; i += 4) seen.add(image.bitmap[i] << 24 | image.bitmap[i + 1] << 16 | image.bitmap[i + 2] << 8 | image.bitmap[i + 3]);
    return seen.size;
};

// the error of showing b for a: the rms difference over black and over white
const error = (a, b) => {
    let sum = 0;
    for (const background of [0, 255])
        for (let i = 0; i < a.length; i += 4)
            for (let c = 0; c < 3; c++) {
                const d = ((a[i + c] * a[i + 3] + background * (255 - a[i + 3])) - (b[i + c] * b[i + 3] + background * (255 - b[i + 3]))) / 255;
                sum += d * d;
            }
    return Math.sqrt(sum / (a.length / 4 * 6));
};

// the files of test 21
const HASHES = {
    'cutout none': '767b5f8e207158ba',
    'card none': 'f66e21c245b7de34',
    'cutout floyd-steinberg': '0f562d852b4b8b00',
    'card floyd-steinberg': '7847ed9f3fce7f73',
    'cutout atkinson': '722bb2974f021d6e',
    'card atkinson': '9ff7d68f4c5eed65',
    'cutout ordered': '1b1af9f36798b4c1',
    'card ordered': '6d1e899e59d47b32',
    'apng': '2f9bd59f66e4832d',
};

// a pseudo-random sequence
const random = seed => () => (seed = Math.imul(seed, 1103515245) + 12345 >>> 0) / 2 ** 32;

// a card: a gradient (with a little noise, as rendered graphics and scans have) with a soft drop shadow around a box
// (many colors, many alphas)
const card = (width = 160, height = 120) => {
    const next = random(3), image = new Image(width, height);
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const inside = x > 30 && x < width - 50 && y > 20 && y < height - 40;
            if (inside) image.bitmap.set([40 + x + next() * 6, 100 + y + next() * 6, 220 - x + next() * 6, 255], i);
            else {
                // (Math.sqrt, not Math.hypot: hypot isn't rounded the same by every engine, sqrt is)
                const dx = Math.max(0, 30 - x, x - (width - 50)), dy = Math.max(0, 20 - y, y - (height - 40)), d = Math.sqrt(dx * dx + dy * dy);
                image.bitmap.set([0, 0, 0, Math.max(0, Math.round(160 * (1 - d / 28)))], i);
            }
        }
    return image;
};

// a photo-like image with a feathered elliptical cutout
const cutout = (width = 160, height = 120) => {
    const next = random(7), image = new Image(width, height);
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
            const dx = (x - width / 2) / (width / 2), dy = (y - height / 2) / (height / 2), d = Math.sqrt(dx * dx + dy * dy);
            const a = Math.max(0, Math.min(255, Math.round((1 - d) * 5 * 255)));
            const n = next() * 24;
            image.bitmap.set([x * 1.5 + n, y * 2 + n, 255 - x + n, a], (y * width + x) * 4);
        }
    return image;
};

(async () => {
    const image = card();

    // 1. validation (also without colors)
    for (const colors of [1, 257, 2.5, NaN, Infinity]) await rejects(`colors ${colors}`, () => image.encodePNG({colors}), RangeError);
    for (const colors of ['16', null, {}]) await rejects(`colors ${colors}`, () => image.encodePNG({colors}), TypeError);
    await rejects('dither', () => image.encodePNG({colors: 16, dither: 'blue-noise'}), TypeError);
    await rejects('dither without colors', () => image.encodePNG({dither: 'blue-noise'}), TypeError);
    await rejects('ditherStrength', () => image.encodePNG({colors: 16, ditherStrength: 2}), RangeError);
    await rejects('ditherStrength without colors', () => image.encodePNG({ditherStrength: -1}), RangeError);
    await rejects('encodeAPNG colors', () => new Animation([new Frame(image.clone(), {duration: 100})]).encodeAPNG({colors: 1}), RangeError);
    await rejects('apngEncoder colors', () => Animation.apngEncoder(8, 8, {colors: 300}).finish(), RangeError);

    // 2. an image with no more colors than `colors` keeps them: the file of the lossless encoder
    const few = new Image(32, 32);
    for (let i = 0; i < 32 * 32; i++) few.bitmap.set([i % 5 * 50, i % 3 * 90, 7, i % 4 === 0 ? 100 : 255], i * 4);
    const exact = Buffer.from(await few.encodePNG());
    for (const colors of [colorsOf(few), 256]) if (!Buffer.from(await few.encodePNG({colors})).equals(exact)) panic(`colors ${colors} on an image of ${colorsOf(few)} colors: a different file`);
    for (const dither of ['none', 'floyd-steinberg', 'atkinson', 'ordered']) if (!Buffer.from(await few.encodePNG({colors: 256, dither, ditherStrength: 1})).equals(exact)) panic(`${dither}: a different file`);

    // 3., 4. the number of colors, the color type and depth, tRNS
    const before = Buffer.from(image.bitmap);
    const lossless = await image.encodePNG({compression: 6});
    for (const [colors, depth] of [[2, 1], [4, 2], [16, 4], [17, 8], [256, 8]]) {
        const png = await image.encodePNG({colors, compression: 6});
        const found = chunks(png), header = found.IHDR[0];
        const entries = found.PLTE[0].length / 3, translucent = found.tRNS?.[0].length ?? 0;
        // (the depth is the one the entries need: 16 entries or fewer take 4 bits, and so on)
        const need = entries <= 2 ? 1 : entries <= 4 ? 2 : entries <= 16 ? 4 : 8;
        if (header[9] !== 3) panic(`colors ${colors}: color type ${header[9]}`);
        if (header[8] !== need) panic(`colors ${colors}: depth ${header[8]} for ${entries} entries`);
        const decoded = await Image.decode(png);
        if (colorsOf(decoded) > colors) panic(`colors ${colors}: ${colorsOf(decoded)} colors`);
        if (entries > colors) panic(`colors ${colors}: ${entries} entries`);
        // 4. tRNS covers the entries that aren't opaque, which come first
        const alphas = new Set(), seen = new Set();
        for (let i = 0; i < decoded.bitmap.length; i += 4) seen.add(decoded.bitmap[i + 3]);
        for (const a of seen) if (a !== 255) alphas.add(a);
        if (!translucent && alphas.size) panic(`colors ${colors}: translucent pixels without tRNS`);
        if (translucent > entries) panic(`colors ${colors}: tRNS longer than PLTE`);
    }
    {
        // an opaque image has no tRNS
        const opaque = new Image(64, 64);
        for (let i = 0; i < 64 * 64; i++) opaque.bitmap.set([i % 64 * 4, i >> 6 << 2, (i * 7) % 256, 255], i * 4);
        const found = chunks(await opaque.encodePNG({colors: 16}));
        if (found.tRNS) panic('an opaque image has a tRNS chunk');
        if (found.IHDR[0][9] !== 3) panic('an opaque image is not a palette');
    }

    // 5. opaque stays opaque, alpha 0 stays 0, nothing else becomes alpha 0
    const edge = new Image(64, 64);
    for (let i = 0; i < 64 * 64; i++) edge.bitmap.set([i % 64 * 4, i >> 6 << 2, 100, i % 64 < 8 ? 0 : i % 64 < 16 ? 1 + (i >> 6) % 8 : i % 64 < 24 ? 128 + i % 3 : 255], i * 4);
    for (const colors of [2, 3, 8, 64]) {
        for (const dither of ['none', 'floyd-steinberg', 'atkinson', 'ordered']) {
            const decoded = await Image.decode(await edge.encodePNG({colors, dither}));
            for (let i = 0; i < edge.bitmap.length; i += 4) {
                const a = edge.bitmap[i + 3], b = decoded.bitmap[i + 3];
                if (a === 0 && b !== 0) panic(`${colors} ${dither}: alpha 0 became ${b}`);
                if (a !== 0 && b === 0) panic(`${colors} ${dither}: alpha ${a} became 0`);
                if (a === 255 && b !== 255) panic(`${colors} ${dither}: opaque became ${b}`);
            }
        }
    }

    {
        // opaque pixels beside nearly opaque ones of the same colors: the opaque ones need opaque entries
        const close = new Image(64, 16);
        for (let i = 0; i < 64 * 16; i++) close.bitmap.set([i % 64 * 4, 120, 200 - i % 64, i >> 6 < 8 ? 255 : 250 + i % 5], i * 4);
        for (const dither of ['none', 'floyd-steinberg', 'atkinson', 'ordered']) {
            const decoded = await Image.decode(await close.encodePNG({colors: 6, dither, ditherStrength: 1}));
            for (let i = 3; i < 64 * 8 * 4; i += 4) if (decoded.bitmap[i] !== 255) panic(`${dither}: an opaque pixel became ${decoded.bitmap[i]}`);
        }
    }

    // 6. the soft shadow survives: more than 2 alpha levels, a bounded error over black and over white
    {
        const decoded = await Image.decode(await image.encodePNG({colors: 128}));
        const levels = new Set();
        for (let i = 3; i < decoded.bitmap.length; i += 4) levels.add(decoded.bitmap[i]);
        if (levels.size < 8) panic(`the shadow has ${levels.size} alpha levels`);
        const e = error(image.bitmap, decoded.bitmap);
        if (e > 6) panic(`error ${e}`);
    }

    // 7. every dither method; strength 0 is no dithering
    {
        const photo = cutout();
        const none = Buffer.from(await photo.encodePNG({colors: 48, dither: 'none'}));
        for (const dither of ['floyd-steinberg', 'atkinson'])
            if (!Buffer.from(await photo.encodePNG({colors: 48, dither, ditherStrength: 0})).equals(none)) panic(`${dither} with strength 0 differs from none`);
        for (const dither of ['none', 'floyd-steinberg', 'atkinson', 'ordered']) {
            const e = error(photo.bitmap, (await Image.decode(await photo.encodePNG({colors: 48, dither}))).bitmap);
            if (!(e < 14)) panic(`${dither}: error ${e}`);
        }
        const dithered = Buffer.from(await photo.encodePNG({colors: 48, dither: 'floyd-steinberg'}));
        if (dithered.equals(none)) panic('dithering changed nothing');
    }

    // 8. the image is unchanged, the output is deterministic
    if (!before.equals(Buffer.from(image.bitmap))) panic('the image changed');
    if (!Buffer.from(await image.encodePNG({colors: 32})).equals(Buffer.from(await image.encodePNG({colors: 32})))) panic('not deterministic');

    // 9. small and odd images
    {
        const one = new Image(1, 1).fill(0x12345678);
        const decoded = await Image.decode(await one.encodePNG({colors: 2}));
        if (decoded.bitmap.join() !== one.bitmap.join()) panic('1x1');
        const clear = new Image(9, 9);
        const png = await clear.encodePNG({colors: 2});
        if ((await Image.decode(png)).bitmap.some(v => v)) panic('an all-transparent image');
        // colors: 2 on an image of mostly translucent pixels and a few opaque ones: the opaque ones stay opaque
        const mostly = cutout(40, 40);
        const two = await Image.decode(await mostly.encodePNG({colors: 2}));
        for (let i = 3; i < mostly.bitmap.length; i += 4) {
            if (mostly.bitmap[i] === 255 && two.bitmap[i] !== 255) panic('colors 2: opaque pixel lost');
            if (mostly.bitmap[i] && !two.bitmap[i]) panic('colors 2: a visible pixel became transparent');
        }
    }

    // 10. what it is for: a gradient and a cutout photo get much smaller; flat graphics without dithering too
    {
        const photo = cutout(), full = (await photo.encodePNG()).length;
        const small = (await photo.encodePNG({colors: 256})).length;
        if (!(small < full / 2)) panic(`the cutout: ${small} of ${full} bytes`);
        const big = card(480, 360), plain = (await big.encodePNG({compression: 6})).length;
        const noDither = (await big.encodePNG({colors: 256, dither: 'none', compression: 6})).length;
        if (!(noDither < plain / 2)) panic(`the card without dithering: ${noDither}, lossless ${plain} bytes`);
    }

    // 11. APNG: one palette for all frames, within a bound, and the optimizer's frames stay right
    {
        const frames = [], base = cutout(80, 60);
        for (let f = 0; f < 4; f++) {
            const frame = base.clone();
            for (let y = 20; y < 40; y++) for (let x = 20 + f * 8; x < 40 + f * 8; x++) frame.bitmap.set([255 - f * 40, f * 60, 30, 255], (y * 80 + x) * 4);
            frames.push(new Frame(frame, {duration: 100, disposalMode: 'background'}));
        }
        const originals = frames.map(f => Buffer.from(f.image.bitmap)), animation = new Animation(frames);
        const lossy = await animation.encodeAPNG({colors: 64});
        const found = chunks(lossy);
        if (found.PLTE?.length !== 1 || found.PLTE[0].length / 3 > 64) panic('APNG: not one palette of at most 64 entries');
        // (the composited frames: with the optimizer, the stored ones hold only what changes)
        const shown = (await Animation.decode(lossy)).__flattened__();
        if (shown.length !== 4) panic('APNG: frames');
        shown.forEach((frame, i) => {
            if (colorsOf(frame.image) > 64) panic(`APNG frame ${i}: ${colorsOf(frame.image)} colors`);
            const e = error(originals[i], frame.image.bitmap);
            if (!(e < 12)) panic(`APNG frame ${i}: error ${e}`);
        });
        if (lossy.length >= (await animation.encodeAPNG()).length) panic('APNG: not smaller');

        // 12. apngEncoder writes the same file; also without the optimizer
        for (const optimize of [true, false]) {
            const encoder = Animation.apngEncoder(80, 60, {colors: 64, optimize});
            for (const frame of frames) await encoder.add(frame);
            const streamed = Buffer.from(await encoder.finish()), whole = Buffer.from(await animation.encodeAPNG({colors: 64, optimize}));
            if (!streamed.equals(whole)) panic(`apngEncoder differs from encodeAPNG (optimize ${optimize})`);
        }
    }

    // 14. metadata and compression still apply
    {
        const png = await image.encodePNG({colors: 32, metadata: {author: 'me'}, compression: 9});
        if (!chunks(png).tEXt?.some(t => Buffer.from(t).toString('latin1').includes('me'))) panic('metadata is gone');
        if (!((await image.encodePNG({colors: 32, compression: 9})).length <= (await image.encodePNG({colors: 32, compression: 1})).length)) panic('compression');
    }
    // 15. the streamed APNG fills unchanged pixels exactly as the whole one does: opaque frames of more than 256 colors,
    // a small patch that moves (the case where the fill decision uses the alpha cost)
    {
        const noise = random(11), canvas = new Image(96, 64);
        for (let i = 0; i < 96 * 64; i++) canvas.bitmap.set([noise() * 256, noise() * 256, noise() * 256, 255], i * 4);
        const moving = [];
        for (let f = 0; f < 5; f++) {
            const frame = canvas.clone();
            for (let y = 10; y < 22; y++) for (let x = 10 + f * 9; x < 22 + f * 9; x++) frame.bitmap.set([250, 10, f * 40, 255], (y * 96 + x) * 4);
            moving.push(new Frame(frame, {duration: 80, disposalMode: 'keep'}));
        }
        const animation = new Animation(moving);
        const encoder = Animation.apngEncoder(96, 64, {colors: 64});
        for (const frame of moving) await encoder.add(frame);
        if (!Buffer.from(await encoder.finish()).equals(Buffer.from(await animation.encodeAPNG({colors: 64})))) panic('apngEncoder differs from encodeAPNG with opaque frames');
    }

    // 16. the palette uses the colors it may: an opaque noisy image with 3 translucent colors gets all 256 entries (the
    // translucent pixels' share of the entries that they can't use goes to the opaque ones)
    {
        const noise = random(9), image = new Image(64, 64);
        for (let i = 0; i < 64 * 64; i++) image.bitmap.set(i < 30 ? [10 * (i % 3), 0, 0, 128] : [noise() * 256, noise() * 256, noise() * 256, 255], i * 4);
        const found = chunks(await image.encodePNG({colors: 256}));
        if (found.PLTE[0].length / 3 !== 256) panic(`${found.PLTE[0].length / 3} entries of 256 used`);
    }

    // 17. fully transparent pixels with many hidden colors: one entry, and the file has only transparent pixels there
    {
        const hidden = new Image(20, 20);
        for (let i = 0; i < 400; i++) hidden.bitmap.set([i % 256, i >> 1, 200, 0], i * 4);
        const png = await hidden.encodePNG({colors: 8});
        const found = chunks(png);
        if (found.IHDR[0][9] !== 3 || found.PLTE[0].length / 3 > 8) panic('all transparent: not a palette of at most 8 entries');
        if ((await Image.decode(png)).bitmap.some((v, i) => i % 4 === 3 && v !== 0)) panic('all transparent: a visible pixel');
    }

    // 18. the frames given to encodeAPNG with colors are not changed
    {
        const source = card(), copy = Buffer.from(source.bitmap);
        await new Animation([new Frame(source, {duration: 100})]).encodeAPNG({colors: 16});
        if (!Buffer.from(source.bitmap).equals(copy)) panic('encodeAPNG changed its frames');
    }

    // 19. an animation with no more colors than `colors` gets the same file as without the option
    {
        const few = new Image(24, 16);
        for (let i = 0; i < 24 * 16; i++) few.bitmap.set([i % 3 * 90, 40, 200, i % 5 ? 255 : 0], i * 4);
        const animation = new Animation([new Frame(few, {duration: 100}), new Frame(few.clone().fill(0x40c080ff), {duration: 100})]);
        if (!Buffer.from(await animation.encodeAPNG({colors: 256})).equals(Buffer.from(await animation.encodeAPNG()))) panic('APNG fits: a different file');
    }

    // 20. ordered dithering with strength 0 is no dithering
    {
        const photo = cutout(40, 30);
        if (!Buffer.from(await photo.encodePNG({colors: 16, dither: 'ordered', ditherStrength: 0})).equals(Buffer.from(await photo.encodePNG({colors: 16, dither: 'none'})))) panic('ordered with strength 0 differs from none');
    }

    // 21. the same pixels on every runtime (hashes made with Node; the compressed bytes may differ by the runtime's
    // zlib): the quantizer, every dither method, APNG
    {
        const crypto = require('crypto');
        const sha = data => crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);
        const photo = cutout(), shadow = card();
        const files = {};
        for (const dither of ['none', 'floyd-steinberg', 'atkinson', 'ordered']) {
            files[`cutout ${dither}`] = await photo.encodePNG({colors: 64, dither});
            files[`card ${dither}`] = await shadow.encodePNG({colors: 16, dither, ditherStrength: 0.6});
        }
        files.apng = await new Animation([new Frame(photo, {duration: 100}), new Frame(shadow, {duration: 100})]).encodeAPNG({colors: 32});
        const pixels = async data => data === files.apng ? Buffer.concat((await Animation.decode(data)).__flattened__().map(f => Buffer.from(f.image.bitmap))) : Buffer.from((await Image.decode(data)).bitmap);
        const got = {};
        for (const [name, data] of Object.entries(files)) got[name] = sha(await pixels(data));
        if (process.env.PRINT_HASHES) console.log(JSON.stringify(got, null, 4));
        for (const [name, hash] of Object.entries(HASHES)) if (got[name] !== hash) panic(`${name}: hash ${got[name]}, not ${hash}`);
    }

    // 22. a small palette keeps the visible colors that fit: an opaque pixel among translucent ones, close shades
    {
        const row = (...pixels) => {
            const image = new Image(pixels.length, 1);
            image.bitmap.set(pixels.flat());
            return image;
        };
        const pixelsOf = async (image, options) => {
            const {bitmap} = await Image.decode(await image.encodePNG(options));
            return Array.from({length: bitmap.length / 4}, (_, i) => bitmap.slice(i * 4, i * 4 + 4).join());
        };
        for (const dither of ['none', 'floyd-steinberg', 'atkinson', 'ordered']) {
            const opaque = await pixelsOf(row([255, 0, 0, 255], [0, 0, 0, 8], [0, 0, 0, 16], [0, 0, 0, 24]), {colors: 2, dither});
            if (opaque[0] !== '255,0,0,255' || opaque.slice(1).some(p => !p.startsWith('0,0,0,'))) panic(`one opaque pixel, ${dither}: ${opaque.join(' ')}`);
            const translucent = await pixelsOf(row([0, 0, 0, 255], [80, 80, 80, 255], [160, 160, 160, 255], [255, 0, 0, 128]), {colors: 2, dither});
            if (translucent[3] !== '255,0,0,128') panic(`one translucent pixel, ${dither}: ${translucent.join(' ')}`);
            // (the hidden color of a transparent pixel isn't a color)
            const hidden = await pixelsOf(row([0, 0, 0, 255], [7, 7, 7, 255], [0, 0, 0, 0], [9, 99, 200, 0]), {colors: 3, dither});
            if (hidden.join(' ') !== '0,0,0,255 7,7,7,255 0,0,0,0 0,0,0,0') panic(`hidden colors, ${dither}: ${hidden.join(' ')}`);
            // 100 dark shades close to each other use all of the 64 entries
            const shades = Array.from({length: 100}, (_, i) => [i % 5 * 8 + (i / 5 | 0) % 5, i % 5 * 8, (i / 25 | 0) * 2, 255]);
            const used = new Set(await pixelsOf(row(...shades), {colors: 64, dither: 'none'}));
            if (used.size !== 64) panic(`close shades: ${used.size} of 64 entries`);
        }
    }

    // 23. APNG files don't depend on threads either
    {
        const big = cutout(1100, 700), frames = [new Frame(big, {duration: 100}), new Frame(big.clone().invert(), {duration: 100})];
        const reference = Buffer.from(await new Animation(frames).encodeAPNG({threads: 8}));
        if (!Buffer.from(await new Animation(frames).encodeAPNG({threads: 1})).equals(reference)) panic('encodeAPNG: threads change the file');
        const encoder = Animation.apngEncoder(1100, 700, {threads: 1});
        for (const frame of frames) await encoder.add(frame);
        if (!Buffer.from(await encoder.finish()).equals(reference)) panic('apngEncoder: threads change the file');
    }

})();
