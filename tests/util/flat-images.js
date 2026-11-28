const {Image} = require('../..');

// the images of tests/jpeg-quantization.js, made from numbers: noise (every coefficient nonzero), a gradient, sharp
// dark blue strokes on cream (the edges the flat tables keep clearer)
const noise = (width, height) => {
	const image = new Image(width, height);
	let x = 12345;
	for (let i = 0; i < image.bitmap.length; i++) {
		x = Math.imul(x, 1103515245) + 12345 >>> 0;
		image.bitmap[i] = i % 4 === 3 ? 255 : x >>> 24;
	}
	return image;
};

const gradient = (width, height) => {
	const image = new Image(width, height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) image.setPixelAt(x, y, (x * 255 / width << 24 | y * 255 / height << 16 | (x + y & 255) << 8 | 255) >>> 0);
	return image;
};

const strokes = (width, height) => {
	const image = new Image(width, height).fill(0xfff0d0ff);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) if (x % 9 < 2 || y % 13 === 0 && x % 9 < 6) image.setPixelAt(x, y, 0x203080ff);
	return image;
};

// [name, image, quality, subsampling, gray]
module.exports = [
	['noise 97x61', () => noise(97, 61), 75, '4:2:0', false],
	['noise 97x61', () => noise(97, 61), 30, '4:4:4', false],
	['noise 97x61', () => noise(97, 61), 100, '4:4:4', true],
	['gradient 100x75', () => gradient(100, 75), 90, '4:2:0', false],
	['gradient 100x75', () => gradient(100, 75), 1, '4:2:0', false],
	['gradient 33x17', () => gradient(33, 17), 60, '4:4:4', true],
	['strokes 120x80', () => strokes(120, 80), 50, '4:2:0', false],
	['strokes 120x80', () => strokes(120, 80), 95, '4:4:4', false],
	['noise 1x1', () => noise(1, 1), 75, '4:2:0', false]
];
