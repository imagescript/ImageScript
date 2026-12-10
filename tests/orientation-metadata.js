const zlib = require('zlib');
const {Image} = require('..');

const panic = message => {
	console.error(message);
	process.exit(1);
};

// Where JPEGs, WebPs and PNGs take their orientation from (#93, #94): an Exif orientation tag wins, even when it says 1,
// and only the first Exif block of a JPEG counts; without a tag, XMP's tiff:Orientation is used. The source is 3x2, so
// orientation 6 decodes to 2x3

// big-endian TIFF whose IFD0 holds the orientation, or only a Software tag (no orientation) for undefined
const tiff = orientation => orientation === undefined
	? Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x31, 0, 2, 0, 0, 0, 2, 0x78, 0, 0, 0, 0, 0, 0, 0])
	: Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
const xmp = (orientation, element = false) => Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
	+ (element
		? `<rdf:Description xmlns:tiff="http://ns.adobe.com/tiff/1.0/"><tiff:Orientation>${orientation}</tiff:Orientation></rdf:Description>`
		: `<rdf:Description xmlns:tiff="http://ns.adobe.com/tiff/1.0/" tiff:Orientation="${orientation}"/>`)
	+ '</rdf:RDF></x:xmpmeta>');

const source = new Image(3, 2).fill(0xc81e1eff);

// JPEG: the encoded file with its own APP1 segments removed and the given ones right after SOI
const jpeg = async (...app1) => {
	const encoded = Buffer.from(await source.encodeJPEG());
	const kept = [];
	let pos = 2;
	while (encoded[pos] === 0xff && encoded[pos + 1] !== 0xda) {
		const end = pos + 2 + encoded.readUInt16BE(pos + 2);
		if (encoded[pos + 1] !== 0xe1) kept.push(encoded.subarray(pos, end));
		pos = end;
	}
	const segments = app1.map(body => {
		const head = Buffer.from([0xff, 0xe1, 0, 0]);
		head.writeUInt16BE(body.length + 2, 2);
		return Buffer.concat([head, body]);
	});
	return Buffer.concat([encoded.subarray(0, 2), ...segments, ...kept, encoded.subarray(pos)]);
};
const exifSegment = orientation => Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff(orientation)]);
const xmpSegment = (orientation, element) => Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), xmp(orientation, element)]);

// WebP: an extended file (VP8X) with the encoded image data and the given EXIF and XMP chunks
const riffChunk = (type, body) => {
	const head = Buffer.alloc(8);
	head.write(type, 0, 'latin1');
	head.writeUInt32LE(body.length, 4);
	return Buffer.concat([head, body, Buffer.alloc(body.length & 1)]);
};
const webp = async ({exif, xmp: packet}) => {
	const encoded = Buffer.from(await source.encodeWebP());
	const image = [];
	for (let pos = 12; pos + 8 <= encoded.length;) {
		const type = encoded.toString('latin1', pos, pos + 4), size = encoded.readUInt32LE(pos + 4);
		if (type === 'VP8 ' || type === 'VP8L' || type === 'ALPH') image.push(encoded.subarray(pos, pos + 8 + size + (size & 1)));
		pos += 8 + size + (size & 1);
	}
	const vp8x = Buffer.alloc(10);
	vp8x[0] = (exif ? 0x08 : 0) | (packet ? 0x04 : 0) | (image.some(c => c.toString('latin1', 0, 4) === 'ALPH') ? 0x10 : 0);
	vp8x.writeUIntLE(source.width - 1, 4, 3);
	vp8x.writeUIntLE(source.height - 1, 7, 3);
	const body = Buffer.concat([Buffer.from('WEBP'), riffChunk('VP8X', vp8x), ...image, ...(exif ? [riffChunk('EXIF', exif)] : []), ...(packet ? [riffChunk('XMP ', packet)] : [])]);
	const head = Buffer.from('RIFF\0\0\0\0', 'latin1');
	head.writeUInt32LE(body.length, 4);
	return Buffer.concat([head, body]);
};

// PNG: the encoded file with the given chunks before IEND
const pngChunk = (type, body) => {
	const out = Buffer.alloc(12 + body.length);
	out.writeUInt32BE(body.length);
	out.write(type, 4, 'latin1');
	body.copy(out, 8);
	out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
	return out;
};
const png = async (...chunks) => {
	const encoded = Buffer.from(await source.encodePNG({metadata: {software: ''}}));
	return Buffer.concat([encoded.subarray(0, encoded.length - 12), ...chunks, encoded.subarray(encoded.length - 12)]);
};
const xmpChunk = orientation => pngChunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'), xmp(orientation)]));

(async () => {
	// [name, file, rotated by orientation 6]
	const cases = [
		['JPEG Exif 6', await jpeg(exifSegment(6)), true],
		['JPEG XMP only', await jpeg(xmpSegment(6)), true],
		['JPEG XMP only, as an element', await jpeg(xmpSegment(6, true)), true],
		['JPEG Exif without orientation, then XMP', await jpeg(exifSegment(undefined), xmpSegment(6)), true],
		['JPEG XMP before Exif 6', await jpeg(xmpSegment(3), exifSegment(6)), true],
		['JPEG Exif 1, then Exif 6', await jpeg(exifSegment(1), exifSegment(6)), false],
		['JPEG Exif without orientation, then Exif 6', await jpeg(exifSegment(undefined), exifSegment(6)), false],
		['JPEG Exif 1 and XMP 6', await jpeg(exifSegment(1), xmpSegment(6)), false],
		['WebP Exif 6', await webp({exif: tiff(6)}), true],
		['WebP XMP only', await webp({xmp: xmp(6)}), true],
		['WebP Exif without orientation and XMP', await webp({exif: tiff(undefined), xmp: xmp(6)}), true],
		['WebP Exif 1 and XMP 6', await webp({exif: tiff(1), xmp: xmp(6)}), false],
		['PNG eXIf without orientation and XMP', await png(pngChunk('eXIf', tiff(undefined)), xmpChunk(6)), true],
		['PNG eXIf 1 and XMP 6', await png(pngChunk('eXIf', tiff(1)), xmpChunk(6)), false],
	];
	for (const [name, file, rotated] of cases) {
		const image = await Image.decode(file);
		const expected = rotated ? [2, 3] : [3, 2];
		if (image.width !== expected[0] || image.height !== expected[1]) panic(`${name}: ${image.width}x${image.height}, expected ${expected.join('x')}`);
		const stored = await Image.decode(file, {applyOrientation: false});
		if (stored.width !== 3 || stored.height !== 2) panic(`${name}: applyOrientation false should keep the stored pixels`);
	}
})().catch(error => panic(error.stack));
