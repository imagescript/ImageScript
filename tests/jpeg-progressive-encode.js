const crypto = require('crypto');
const {Image} = require('..');
const cases = require('./util/progressive-images.js');

const panic = message => {
	console.error(message);
	process.exit(1);
};

// sha256 of libjpeg-turbo 2.1.5's cjpeg -baseline -scans <script> of the same pixels, with the script the encoder uses
// (chosen from mozjpeg's scan search; cjpeg -progressive has libjpeg's own ten scans): the encoder writes the same bytes, but for its Exif
// segment. Every case is a different corner of the entropy coding: refinement bits waiting for the end-of-band run, runs of 16 zeros
// folded into it or written out before the last new nonzero coefficient, a run that fills up, blocks the image only
// pads, one block
const expected = {
	'noise 97x61@75@4:2:0': 'bce4749c1514b4947fff8cbd7046a7224c5daee2e1b16d6397ab24e09ae032e7',
	'noise 97x61@95@4:4:4': 'eb912751475c8fd4e3f1d7e1cb6c70626d353a4f781c69bcf28f76a8d41617ad',
	'noise 97x61@50@4:4:4@gray': 'b794934bfff9f870ae3645a09d1fdf65b46edd3894082148c142a3cfede753c0',
	'noise 97x61@100@4:4:4': '943065d01c831cd4d736025602ec54bccd16de34fbe524d1366c0787c8c79a05',
	'noise 97x61@100@4:4:4@gray': '031a2848421f62b19add2bdbc605d9c6edc1c80848a118bff549228cc2c18a8f',
	'dots 200x200@100@4:4:4': '801de51eafe9344d4fa23a2b6e5ec72f707e8fa1a903baf789d5a8f516001086',
	'dots 200x200@100@4:4:4@gray': '4cf881db67d97993233658476e7c71dc8a0f539b62140f8bebc0d37fa00164e5',
	'stripes 512x64@100@4:4:4@gray': 'deb41394c461d0dfb0d2f6a6fe619bb007c6a1a7e470ea2a556268f7efa4a90e',
	'sparse 257x193@75@4:2:0': '9bbba325f0c4cf1b2173b3f9441173bb3985a97d92e9787f131f2aeaa391ac76',
	'sparse 257x193@85@4:4:4@gray': 'd4b778ac09036f223adc2c03e402919c2a2a083912029be4efcfd8d08b037969',
	'gradient 100x75@30@4:4:4': 'bc9e3d847506aa84fe2ab2f0b3653b11760b10531f64c8296712e4bee53aad22',
	'gradient 100x75@90@4:2:0': '9c258afe1a4be29b5cc1805b07a8ff3e5103996a9fc78b4a7f819941f02085d2',
	'gradient 33x17@75@4:2:0': 'c3f7d1e71496d346fa6ecef75936a47ede204dca2067c23f30a5889756b16290',
	'noise 7x5@75@4:2:0': 'ac9d04e15ab41aa14f824b5e5a0c4eea2d824b938e6e93426a7ae68ac94cebe4',
	'noise 1x1@75@4:2:0': '7f79b49b069af2b52b0ac5c91f6cfcdedd31ab2db915d3ac762b0e39375128d1',
	'noise 16x16@10@4:2:0': 'cbe7732be9ccdf10528194853fa743b599314d59152845aeec3851991b77340d',
	'flat 2200x1000@75@4:4:4@gray': 'e7f4992c874dc49b6bbf48d949f0fb93d98051e335f4c2867c1a9ea11c5ef7e3',
	'ramp 2200x1000@50@4:4:4@gray': 'bd8cf953edece5a4604bfd43d182d883c3d5e0061e5928e257916a850328fbe9'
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

		const progressive = Buffer.from(await image.encodeJPEG({quality, subsampling, progressive: true}));
		if (sha(withoutExif(progressive)) !== expected[key]) panic(`${key}: encoded bytes don't match cjpeg's`);

		// the same coefficients: the same pixels as the file of the default scan
		const baseline = Buffer.from(await image.encodeJPEG({quality, subsampling}));
		if (progressive.indexOf(Buffer.of(0xff, 0xc2)) < 0 || baseline.indexOf(Buffer.of(0xff, 0xc2)) >= 0) panic(`${key}: the progressive file isn't progressive (or the default is)`);
		const a = await Image.decode(progressive), b = await Image.decode(baseline);
		if (!Buffer.from(a.bitmap).equals(Buffer.from(b.bitmap))) panic(`${key}: the progressive file decodes to other pixels`);
	}

	// a scan with more symbols than the counting pass keeps is walked a second time: the same bytes
	const jpeg = await import('../dist/codecs/jpeg.js');
	for (const [name, make, quality, subsampling, gray] of cases.slice(0, 9)) {
		const image = make();
		if (gray) image.saturation(0);
		const options = {subsampling, gray, progressive: true};
		const replayed = Buffer.from(jpeg.encode(image.bitmap, image.width, image.height, quality, options));
		for (const maxTokens of [1, 300, 5000]) {
			const walked = Buffer.from(jpeg.encode(image.bitmap, image.width, image.height, quality, {...options, maxTokens}));
			if (!walked.equals(replayed)) panic(`${name}@${quality}: ${maxTokens} kept symbols change the bytes`);
		}
	}

	// with a gain map (Ultra HDR): the primary image progressive, the gain map as it is, both decode alike
	{
		const hdr = await Image.decode(require('fs').readFileSync('./tests/gainmap/multi-channel.jpg'));
		const progressive = await Image.decode(await hdr.encodeJPEG({quality: 80, progressive: true}));
		const baseline = await Image.decode(await hdr.encodeJPEG({quality: 80}));
		if (!progressive.gainMap) panic('the gain map is lost in a progressive file');
		if (!Buffer.from(progressive.bitmap).equals(Buffer.from(baseline.bitmap))) panic('with a gain map, the progressive primary decodes to other pixels');
		if (!Buffer.from(progressive.gainMap.image.bitmap).equals(Buffer.from(baseline.gainMap.image.bitmap))) panic('with a gain map, the gain map differs');
	}

	// pixels with transparency are put on the background row by row on the way to the encoder: the same for both
	const translucent = new Image(70, 41).fill(0x40a0f0c0);
	for (let x = 0; x < 70; x++) translucent.setPixelAt(x, x % 41, 0x00000000);
	for (const options of [{}, {background: 0xffffffff}, {subsampling: '4:4:4', quality: 60}]) {
		const a = await Image.decode(await translucent.encodeJPEG({...options, progressive: true})), b = await Image.decode(await translucent.encodeJPEG(options));
		if (!Buffer.from(a.bitmap).equals(Buffer.from(b.bitmap))) panic(`translucent ${JSON.stringify(options)}: the progressive file decodes to other pixels`);
	}
})();
