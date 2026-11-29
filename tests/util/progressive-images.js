const {Image} = require('../..');

// the images of tests/jpeg-progressive-encode.js, made from numbers: noise (long runs of zeros and refinement bits in
// every band), noise of eight colors, stripes, a few dark dots on white (empty blocks between busy ones), a gradient, and a flat image of more blocks
// than an end-of-band run can hold
const noise = (width, height) => {
	const image = new Image(width, height);
	let x = 12345;
	for (let i = 0; i < image.bitmap.length; i++) {
		x = Math.imul(x, 1103515245) + 12345 >>> 0;
		image.bitmap[i] = i % 4 === 3 ? 255 : x >>> 24;
	}
	return image;
};

// noise of eight colors, or of black and white: at the top quality, hundreds of coefficients wait for the end of a band
const dots = (width, height, mono = false) => {
	const image = new Image(width, height);
	let x = 777;
	for (let i = 0; i < image.bitmap.length; i += 4) {
		x = Math.imul(x, 1103515245) + 12345 >>> 0;
		image.bitmap[i] = x >>> 31 ? 255 : 0;
		image.bitmap[i + 1] = mono ? image.bitmap[i] : x >>> 30 & 1 ? 255 : 0;
		image.bitmap[i + 2] = mono ? image.bitmap[i] : x >>> 29 & 1 ? 255 : 0;
		image.bitmap[i + 3] = 255;
	}
	return image;
};

// a square wave of eight pixels: every block has the same four coefficients that wait for the end of a band
const stripes = (width, height) => {
	const image = new Image(width, height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) image.setPixelAt(x, y, x % 8 < 4 ? 0xa8a8a8ff : 0x585858ff);
	return image;
};

const sparse = (width, height) => {
	const image = new Image(width, height).fill(0xffffffff);
	let x = 12345;
	for (let i = 0; i < 400; i++) {
		x = Math.imul(x, 1103515245) + 12345 >>> 0;
		image.setPixelAt(x % width, (x >>> 9) % height, (x | 0xff) >>> 0);
	}
	return image;
};

const gradient = (width, height) => {
	const image = new Image(width, height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) image.setPixelAt(x, y, (x * 255 / width << 24 | y * 255 / height << 16 | (x + y & 255) << 8 | 255) >>> 0);
	return image;
};

// a shallow ramp in every block: its lowest frequencies are nonzero, but zero at the first scan's bit less
const ramp = (width, height) => {
	const image = new Image(width, height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const v = 124 + (x % 8 >> 1);
			image.setPixelAt(x, y, (v << 24 | v << 16 | v << 8 | 255) >>> 0);
		}
	return image;
};

const flat = (width, height) => {
	const image = new Image(width, height).fill(0x336699ff);
	image.setPixelAt(5, 5, 0xff0000ff);
	return image;
};

// [name, image, quality, subsampling, gray]
module.exports = [
	['noise 97x61', () => noise(97, 61), 75, '4:2:0', false],
	['noise 97x61', () => noise(97, 61), 95, '4:4:4', false],
	['noise 97x61', () => noise(97, 61), 50, '4:4:4', true],
	['noise 97x61', () => noise(97, 61), 100, '4:4:4', false],
	['noise 97x61', () => noise(97, 61), 100, '4:4:4', true],
	['dots 200x200', () => dots(200, 200), 100, '4:4:4', false],
	['dots 200x200', () => dots(200, 200, true), 100, '4:4:4', true],
	['stripes 512x64', () => stripes(512, 64), 100, '4:4:4', true],
	['sparse 257x193', () => sparse(257, 193), 75, '4:2:0', false],
	['sparse 257x193', () => sparse(257, 193), 85, '4:4:4', true],
	['gradient 100x75', () => gradient(100, 75), 30, '4:4:4', false],
	['gradient 100x75', () => gradient(100, 75), 90, '4:2:0', false],
	['gradient 33x17', () => gradient(33, 17), 75, '4:2:0', false],
	['noise 7x5', () => noise(7, 5), 75, '4:2:0', false],
	['noise 1x1', () => noise(1, 1), 75, '4:2:0', false],
	['noise 16x16', () => noise(16, 16), 10, '4:2:0', false],
	// 34375 blocks: the end-of-band run is written out at 32767
	['flat 2200x1000', () => flat(2200, 1000), 75, '4:4:4', true],
	// (as many blocks: the run of blocks without a coefficient at those bits fills up in the first scan, not in skips)
	['ramp 2200x1000', () => ramp(2200, 1000), 50, '4:4:4', true]
];
