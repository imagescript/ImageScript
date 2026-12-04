// the test images of jpeg-deringing.js, shared with the generator of its reference hashes (cjpeg-static on the same pixels)
const {Image} = require('../..');

// white with dark blue bars and a dot: the white is clipped to 255 in most blocks, and the bars are not gray
const page = (width, height) => {
	const image = new Image(width, height).fill(0xffffffff);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const bar = (y % 11 < 2) && (x % 40 > 4) && (x % 40 < 36);
			const dot = (x - 30) ** 2 + (y - 30) ** 2 < 36;
			if (bar || dot) image.setPixelAt(x, y, 0x1a2a50ff);
		}
	return image;
};

// a color ramp that saturates red and blue at 255 over several pixels (a blown highlight), not only pure white
const ramp = (width, height) => {
	const image = new Image(width, height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const r = Math.min(255, x * 6), g = Math.min(255, y * 5 + 60), b = Math.min(255, (x + y) * 3);
			image.setPixelAt(x, y, ((r << 24) | (g << 16) | (b << 8) | 255) >>> 0);
		}
	return image;
};

// a gray ramp that saturates at 255 over several pixels
const grayRamp = (width, height) => {
	const image = new Image(width, height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const v = Math.min(255, x * 5 + y * 2);
			image.setPixelAt(x, y, ((v << 24) | (v << 16) | (v << 8) | 255) >>> 0);
		}
	return image;
};

// dark background with saturated blue (Cb = 255) and saturated red (Cr = 255) shapes, so the chroma saturates
const blueRed = (width, height) => {
	const image = new Image(width, height).fill(0x202020ff);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			if (x >= 5 && x < width / 2 && y >= 5 && y < height / 2) image.setPixelAt(x, y, 0x0000ffff);
			if ((x - (width - 12)) ** 2 + (y - (height - 12)) ** 2 < 49) image.setPixelAt(x, y, 0xff0000ff);
		}
	return image;
};

// [name, make, quality, subsampling, gray]
const cases = [
	['page 120x90', () => page(120, 90), 80, '4:2:0', false],
	['page 120x90', () => page(120, 90), 60, '4:4:4', false],
	['page 64x64', () => page(64, 64), 90, '4:2:0', false],
	['page 45x23', () => page(45, 23), 75, '4:2:0', true],
	['ramp 64x40', () => ramp(64, 40), 85, '4:4:4', false],
	['ramp 64x40', () => ramp(64, 40), 50, '4:2:0', false],
	['ramp gray 64x40', () => grayRamp(64, 40), 85, '4:2:0', true],
	['blue red 48x48', () => blueRed(48, 48), 90, '4:4:4', false],
	['blue red 40x33', () => blueRed(40, 33), 40, '4:2:0', false],
];

module.exports = {cases};
