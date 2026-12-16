const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const {Image, Frame, Animation, ImageType} = require('..');

const panic = message => {
    console.error(message);
    process.exit(1);
};

// ImageType.info() reads what decoding gives: the size Image.decode returns (orientation applied, the canvas of an
// animation, an icon's largest image) and the number of frames Animation.decode returns, for every fixture
(async () => {
    const files = [];
    const walk = dir => {
        for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(file);
            // (the large inputs of the speed tests add time, not cases)
            else if (fs.statSync(file).size <= 4 << 20) files.push(file);
        }
    };
    walk('./tests');
    walk('./bench/inputs');

    // and the formats without fixture files, written by the encoders and by hand (Netpbm's plain, raw, PAM and PFM kinds)
    const small = new Image(13, 7).fill((x, y) => (x * 19 + y * 37) << 24 | (y * 30) << 16 | 0x80ff);
    const ascii = text => new TextEncoder().encode(text);
    const generated = {
        'encodePNM': await small.encodePNM(), 'encodeTGA': await small.encodeTGA(), 'encodeQOI': await small.encodeQOI(), 'encodeBMP': await small.encodeBMP(),
        'P1': ascii('P1\n# a comment\n3 2\n1 0 1\n0 1 0\n'), 'P2': ascii('P2 3 2 255 0 50 100 150 200 255\n'), 'P3': ascii('P3\n2 1\n255\n255 0 0 0 255 0\n'),
        'P4': new Uint8Array([...ascii('P4\n9 2\n'), 0xff, 0x80, 0x00, 0x00]), 'P5': new Uint8Array([...ascii('P5 2 2 255\n'), 1, 2, 3, 4]),
        'P7': new Uint8Array([...ascii('P7\nWIDTH 2\nHEIGHT 1\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n'), 1, 2, 3, 4, 5, 6, 7, 8]),
        'Pf': new Uint8Array([...ascii('Pf\n2 3\n-1.0\n'), ...new Uint8Array(new Float32Array(6).fill(0.5).buffer)])
    };
    // orientation 6 in a PNG's eXIf, raw Exif text and compressed XMP chunks after the image data, an APNG's eXIf and an
    // animated WebP's EXIF chunk (the orientation turns the 3x2 pixels into 2x3)
    const chunk = (type, body) => {
        const out = Buffer.alloc(12 + body.length);
        out.writeUInt32BE(body.length);
        out.write(type, 4, 'latin1');
        body.copy(out, 8);
        out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
        return out;
    };
    const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0]);
    const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:tiff="http://ns.adobe.com/tiff/1.0/"><tiff:Orientation>6</tiff:Orientation></rdf:Description></rdf:RDF></x:xmpmeta>';
    const rawExif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const beforeEnd = (png, ...extra) => Buffer.concat([png.subarray(0, png.length - 12), ...extra, png.subarray(png.length - 12)]);
    const still = Buffer.from(await new Image(3, 2).fill(0x336699ff).encodePNG());
    const frames = () => [0, 1].map(i => new Frame(new Image(3, 2).fill(0x11223300 | i * 100 | 0xff), {duration: 100}));
    const webp = Buffer.from(await new Animation(frames()).encodeWebP({metadata: {software: ''}}));
    const webpExif = Buffer.concat([webp, Buffer.from('EXIF'), Buffer.from(new Uint8Array(new Uint32Array([tiff.length]).buffer)), tiff]);
    webpExif.writeUInt32LE(webpExif.length - 8, 4);
    webpExif[20] |= 0x08;
    Object.assign(generated, {
        'PNG eXIf': beforeEnd(still, chunk('eXIf', tiff)),
        'PNG raw Exif text': beforeEnd(still, chunk('tEXt', Buffer.from(`Raw profile type exif\0\nexif\n${String(rawExif.length).padStart(8)}\n${rawExif.toString('hex')}\n`, 'latin1'))),
        'PNG compressed XMP': beforeEnd(still, chunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\x01\0\0\0', 'latin1'), zlib.deflateSync(xmp)]))),
        'APNG eXIf': beforeEnd(Buffer.from(await new Animation(frames()).encodeAPNG()), chunk('eXIf', tiff)),
        'animated WebP EXIF': webpExif
    });
    // orientation from XMP without an Exif tag, and an Exif 1 that wins over it (JPEG APP1 segments after SOI, a WebP
    // XMP chunk)
    const jpegStill = Buffer.from(await new Image(3, 2).fill(0x336699ff).encodeJPEG());
    const app1 = body => {
        const out = Buffer.alloc(4 + body.length);
        out.writeUInt16BE(0xffe1);
        out.writeUInt16BE(body.length + 2, 2);
        body.copy(out, 4);
        return out;
    };
    const xmpSegment = app1(Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), Buffer.from(xmp)]));
    const exifOne = app1(Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.from(tiff).fill(1, 19, 20)]));
    const stillWebP = Buffer.from(await new Image(3, 2).fill(0x336699ff).encodeWebP({metadata: {orientation: 1}}).catch(() => new Image(3, 2).fill(0x336699ff).encodeWebP()));
    Object.assign(generated, {
        'JPEG XMP': Buffer.concat([jpegStill.subarray(0, 2), xmpSegment, jpegStill.subarray(2)]),
        'JPEG Exif 1 and XMP 6': Buffer.concat([jpegStill.subarray(0, 2), xmpSegment, exifOne, jpegStill.subarray(2)]),
        'WebP XMP': (() => {
            if (stillWebP.indexOf('VP8X', 12, 'latin1') !== 12) return null;
            const out = Buffer.concat([stillWebP, Buffer.from('XMP '), Buffer.from(new Uint8Array(new Uint32Array([xmp.length]).buffer)), Buffer.from(xmp), Buffer.alloc(xmp.length & 1)]);
            out.writeUInt32LE(out.length - 8, 4);
            out[20] |= 0x04;
            return out;
        })()
    });
    for (const [name, data] of Object.entries(generated)) if (!data) delete generated[name];
    const inputs = [...files.map(file => [file, () => fs.readFileSync(file)]), ...Object.entries(generated).map(([name, data]) => [name, () => data])];

    const formats = new Map();
    let animated = 0, oriented = 0;
    for (const [file, read] of inputs) {
        const data = read();
        const format = ImageType.getType(data);
        if (!format) {
            if (ImageType.info(data) !== null) panic(`${file}: info() of data that isn't an image should be null`);
            continue;
        }
        // (under coverage, not the images of a megapixel or more: decoding them three times there took most of the two
        // minutes a test may take, and other tests cover their decoders; info() still reads them)
        if (process.env.NODE_V8_COVERAGE) {
            let size = null;
            try { size = ImageType.info(data); } catch { /* checked below, against decode() */ }
            if (size && size.width * size.height >= 1 << 20) continue;
        }
        let image;
        try {
            image = await Image.decode(data, {maxPixels: Infinity});
        } catch {
            // (damaged image data: the headers may still be readable)
            continue;
        }
        const info = ImageType.info(data);
        if (info.format !== format) panic(`${file}: format ${info.format}, getType says ${format}`);
        if (info.width !== image.width || info.height !== image.height) panic(`${file}: info() says ${info.width}x${info.height}, decode() gives ${image.width}x${image.height}`);
        const frames = (await Animation.decode(data, {maxPixels: Infinity})).frames.length;
        if (info.frameCount !== frames) panic(`${file}: info() says ${info.frameCount} frames, Animation.decode() gives ${frames}`);
        formats.set(format, (formats.get(format) ?? 0) + 1);
        if (frames > 1) animated++;
        const unoriented = await Image.decode(data, {maxPixels: Infinity, applyOrientation: false});
        if (unoriented.width !== image.width) oriented++;
    }
    // (every format, animations of each kind and rotated photos were compared)
    for (const format of ['png', 'jpeg', 'tiff', 'gif', 'webp', 'avif', 'jxl', 'bmp', 'ico', 'cur', 'qoi', 'pnm', 'hdr', 'tga'])
        if (!formats.get(format)) panic(`no ${format} fixture was compared`);
    if (animated < 10 || oriented < 8) panic(`too few animated (${animated}) or rotated (${oriented}) fixtures were compared`);

    // binary data in every form, also a view into a larger buffer
    const jpeg = fs.readFileSync('./tests/jpegs/exif-orientation-6.jpg');
    const expected = JSON.stringify(ImageType.info(jpeg));
    const padded = new Uint8Array(jpeg.length + 16);
    padded.set(jpeg, 8);
    for (const [name, data] of Object.entries({
        ArrayBuffer: jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.length), DataView: new DataView(padded.buffer, 8, jpeg.length),
        'Uint8Array at an offset': padded.subarray(8, 8 + jpeg.length), Uint8ClampedArray: new Uint8ClampedArray(jpeg)
    })) if (JSON.stringify(ImageType.info(data)) !== expected) panic(`info() of a ${name}: ${JSON.stringify(ImageType.info(data))}, expected ${expected}`);
    const stored = await Image.decode(jpeg, {applyOrientation: false});
    if (expected !== JSON.stringify({format: 'jpeg', width: stored.height, height: stored.width, frameCount: 1})) panic(`a JPEG with orientation 6: ${expected}, stored ${stored.width}x${stored.height}`);

    // not an image: null, like getType(); not binary data: a TypeError
    for (const data of [new Uint8Array(0), new Uint8Array(100), new TextEncoder().encode('hello world, not an image')])
        if (ImageType.info(data) !== null) panic(`info() of ${data.length} bytes that aren't an image should be null`);
    for (const value of ['image.png', null, 42, [1, 2, 3]]) {
        let error;
        try { ImageType.info(value); } catch (e) { error = e; }
        if (!(error instanceof TypeError)) panic(`info(${JSON.stringify(value)}) should throw a TypeError, got ${error}`);
    }

    // damaged or cut off headers: an Error with the codec's error as its cause
    const png = await new Image(40, 30).fill(0x336699ff).encodePNG();
    const gif = await new Image(40, 30).fill(0x336699ff).encodeGIF();
    const jxl = await new Image(40, 30).fill(0x336699ff).encodeJXL();
    const cut = {
        'JPEG before its frame header': jpeg.subarray(0, 20), 'JPEG with a truncated segment': jpeg.subarray(0, 300),
        'PNG inside IHDR': png.subarray(0, 20), 'GIF without frames': gif.subarray(0, 13), 'JPEG XL signature only': jxl.subarray(0, 2),
        'WebP RIFF header only': new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
    };
    for (const [name, data] of Object.entries(cut)) {
        if (!ImageType.getType(data)) continue;
        let error;
        try { ImageType.info(data); } catch (e) { error = e; }
        if (!(error instanceof Error) || error instanceof RangeError || error instanceof TypeError || !error.cause) panic(`info() of a ${name} should throw an Error with a cause, got ${error}`);
    }
    // (a JPEG cut before its frame header must be one getType still recognizes, or the case tests nothing)
    if (!ImageType.getType(cut['JPEG before its frame header'])) panic('the cut JPEG is not recognized as one');

})();
