const crypto = require('crypto');
const {Image} = require('..');
const cases = require('./util/flat-images.js');

const panic = message => {
	console.error(message);
	process.exit(1);
};

// sha256 of libjpeg-turbo 2.1.5's cjpeg -baseline -optimize -qtables <sixteens> of the same pixels: the encoder writes the
// same bytes, but for its Exif segment
const expected = {
	'noise 97x61@75@4:2:0': 'be9389cf04607a7c73182774da2c7bad0bbe218b660925ee400845f957071abf',
	'noise 97x61@30@4:4:4': '3bd2b71f3a0944f59e0a911275b64e9e75576b3fcc818401bfe0809e0cb61213',
	'noise 97x61@100@4:4:4@gray': '717fc0931759b1f91d5e8c119f7bf010de507862f6ffefe64dbdb265de0366bb',
	'gradient 100x75@90@4:2:0': '14d9b35c3945b8428d0c40e360547e16c5fc8e703c1fb4aefa3a118ec1d80afd',
	'gradient 100x75@1@4:2:0': 'd50b297917f1e762d44a2d5de342593b418d9454815311a7776a12d6f16f8c38',
	'gradient 33x17@60@4:4:4@gray': '5e4baec5a7fd0281b89461e2b2d07e784dbb7724349d9d012da53a941da10a51',
	'strokes 120x80@50@4:2:0': '548947bccd650167d7db9164a0232d0b86010f49df0640d308c191bd032c2d6c',
	'strokes 120x80@95@4:4:4': '9fbe6740a04060a91c7b0ca6e318d535b4a16878fef915a1be8a49057067c631',
	'noise 1x1@75@4:2:0': '1363efd1853da75088d64a40141890c54e65f5aa7a7ab7730d6cdaf1a3ec5560'
};

// the same with mozjpeg's table 3 (jcparam.c) as the tables (cjpeg -qtables of its values, both tables)
const expectedMozjpeg = {
	'noise 97x61@75@4:2:0': '14025bc11316b5f08246943fdf51fb877728a0dfb31e6db1ceba34044c84c468',
	'noise 97x61@30@4:4:4': '64ab2c994209382aa5908cbf411ae267241e15412f2245b90e5e7195687d3d2a',
	'noise 97x61@100@4:4:4@gray': '717fc0931759b1f91d5e8c119f7bf010de507862f6ffefe64dbdb265de0366bb',
	'gradient 100x75@90@4:2:0': 'baba4ee7ad94272235260a744b17b612418b62c0b5f990a774cd659d35a49747',
	'gradient 100x75@1@4:2:0': 'd50b297917f1e762d44a2d5de342593b418d9454815311a7776a12d6f16f8c38',
	'gradient 33x17@60@4:4:4@gray': '1f32625433f441fe1409322b60d31c983417c1023a9ecc23b73b410d4f0cf227',
	'strokes 120x80@50@4:2:0': '0370dc77da1dd9f843ccc1b549aad5e9a0ad72e41f5a2f1d0cf3cbe29200d210',
	'strokes 120x80@95@4:4:4': '85a31b76011bbac005afb85bfb304be711cea3a9ad3a78acbb33d96b8a4561ee',
	'noise 1x1@75@4:2:0': '4b9fc9b70a8d40b06c2ef3b3fd1e120139b8216415094eaddad43e409f0123c6'
};

// removes the APP1 (Exif) segment following SOI and APP0
const withoutExif = data => {
	if (data[20] !== 0xff || data[21] !== 0xe1) panic('no Exif segment after APP0');
	return Buffer.concat([data.subarray(0, 20), data.subarray(22 + (data[22] << 8 | data[23]))]);
};

const sha = data => crypto.createHash('sha256').update(data).digest('hex');

(async () => {
	for (const [name, make, quality, subsampling, gray] of cases) {
		const key = `${name}@${quality}@${subsampling}${gray ? '@gray' : ''}`;
		const image = make();
		if (gray) image.saturation(0);

		const flat = Buffer.from(await image.encodeJPEG({quality, subsampling, quantization: 'flat'}));
		if (sha(withoutExif(flat)) !== expected[key]) panic(`${key}: encoded bytes don't match cjpeg's`);

		const mozjpeg = Buffer.from(await image.encodeJPEG({quality, subsampling, quantization: 'mozjpeg'}));
		if (sha(withoutExif(mozjpeg)) !== expectedMozjpeg[key]) panic(`${key}: 'mozjpeg' bytes don't match cjpeg with mozjpeg's table 3`);

		// the default is the standard's tables, and the option names them
		const standard = Buffer.from(await image.encodeJPEG({quality, subsampling}));
		if (!standard.equals(Buffer.from(await image.encodeJPEG({quality, subsampling, quantization: 'standard'})))) panic(`${key}: 'standard' isn't the default`);
		// (quality 1 makes both tables 255s, quality 100 ones; the flat ones are ones from 96)
		if (quality > 1 && quality < 100 && standard.equals(flat)) panic(`${key}: 'flat' writes the standard's file`);
		await Image.decode(flat);
	}

	// at the quality that gives the file size of the standard tables, the hard edges of strokes come out clearer
	const image = cases.find(([name]) => name.startsWith('strokes 120x80'))[1]();
	const measure = async options => {
		const data = await image.encodeJPEG({subsampling: '4:4:4', ...options});
		const decoded = await Image.decode(data);
		let error = 0;
		for (let i = 0; i < image.bitmap.length; i++) if (i % 4 !== 3) error += Math.abs(image.bitmap[i] - decoded.bitmap[i]);
		return {size: data.length, error};
	};
	const standard = await measure({quality: 60});
	let quality = 60, flat = await measure({quality, quantization: 'flat'});
	while (flat.size > standard.size && quality > 1) flat = await measure({quality: --quality, quantization: 'flat'});
	if (flat.size > standard.size) panic(`flat tables reach no size below the standard's ${standard.size} bytes`);
	if (flat.error >= standard.error) panic(`flat tables' error ${flat.error} isn't below the standard's ${standard.error} on strokes`);

	// qualities 96 to 100 make every flat step 1: the same file
	const top = await Promise.all([96, 100].map(quality => image.encodeJPEG({quality, quantization: 'flat'}).then(data => withoutExif(Buffer.from(data)))));
	if (!top[0].equals(top[1])) panic('flat tables at quality 96 and 100 differ');

	// transparent pixels go to the encoder row by row: the option reaches it there too
	const translucent = image.clone();
	for (let i = 3; i < translucent.bitmap.length; i += 8) translucent.bitmap[i] = 128;
	const flattened = new Image(image.width, image.height).fill(0x000000ff).composite(translucent);
	const rows = withoutExif(Buffer.from(await translucent.encodeJPEG({quality: 70, quantization: 'flat'})));
	if (!rows.equals(withoutExif(Buffer.from(await flattened.encodeJPEG({quality: 70, quantization: 'flat'}))))) panic('a transparent image ignores the flat tables');

	// with a gain map: the primary image takes the option, the gain map doesn't
	const hdr = await Image.decode(require('fs').readFileSync('./tests/gainmap/multi-channel.jpg'));
	const a = await Image.decode(await hdr.encodeJPEG({quality: 70, quantization: 'flat'})), b = await Image.decode(await hdr.encodeJPEG({quality: 70}));
	if (!a.gainMap || Buffer.from(a.bitmap).equals(Buffer.from(b.bitmap))) panic('with a gain map, the primary image ignores the flat tables');
	if (!Buffer.from(a.gainMap.image.bitmap).equals(Buffer.from(b.gainMap.image.bitmap))) panic('the flat tables change the gain map');
})();
