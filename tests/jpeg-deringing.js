const crypto = require('crypto');
const {Image} = require('..');
const flat = require('./util/flat-images.js');
const {cases: deringCases} = require('./util/deringing-cases.js');

const panic = message => {
	console.error(message);
	process.exit(1);
};

// sha256 of the entropy-coded data (from the SOS marker on) of mozjpeg's cjpeg-static, for the same pixels, with
// `-quant-table 0 -notrellis -notrellis-dc -baseline -optimize -quality Q -sample 2x2` (4:2:0) or `-sample 1x1` (4:4:4),
// `-grayscale` for gray, and `-noovershoot` for off (the first hash) versus its default for on (the second hash). The
// headers are packed differently by mozjpeg, so only the scans are compared
const expected = {
	'noise 97x61@75@4:2:0': ['a50765e59684b0a7e9aa3ebf1d26b74743105669cc686d71898b916b1dc5f8c5', 'a50765e59684b0a7e9aa3ebf1d26b74743105669cc686d71898b916b1dc5f8c5'],
	'noise 97x61@30@4:4:4': ['f4c6e31234cedfc62a9165e21989f5e220c1141f8f0dd8b6ae8330db805390ba', 'f4c6e31234cedfc62a9165e21989f5e220c1141f8f0dd8b6ae8330db805390ba'],
	'noise 97x61@100@4:4:4@gray': ['fee54291d25969f87f1ceeee89fc4c976c189f5953ac37b23bb92064dca3568e', 'fee54291d25969f87f1ceeee89fc4c976c189f5953ac37b23bb92064dca3568e'],
	'gradient 100x75@90@4:2:0': ['c19c5905eee308079ff4f61651d5d533487479faf117e94dd00a0421effda74d', 'c19c5905eee308079ff4f61651d5d533487479faf117e94dd00a0421effda74d'],
	'gradient 100x75@1@4:2:0': ['7369db9d7dc253a8520f9a39f963390b9a0cff9e715813d780d087fc14c35ec8', '7369db9d7dc253a8520f9a39f963390b9a0cff9e715813d780d087fc14c35ec8'],
	'gradient 33x17@60@4:4:4@gray': ['fae8e40ff87ae68643b78363b20751a491f9705c6fb5f136fa85cfa1f45e402b', 'fae8e40ff87ae68643b78363b20751a491f9705c6fb5f136fa85cfa1f45e402b'],
	'strokes 120x80@50@4:2:0': ['8f12a8256592f4538e08e69fbfcec18c2269782fb9e9ab0845c70811c9f79550', '8f12a8256592f4538e08e69fbfcec18c2269782fb9e9ab0845c70811c9f79550'],
	'strokes 120x80@95@4:4:4': ['ecd47f8f2c05a2ee481982e391117d6abf77a68f28b864e63466b5c47b3d4d59', 'ecd47f8f2c05a2ee481982e391117d6abf77a68f28b864e63466b5c47b3d4d59'],
	'noise 1x1@75@4:2:0': ['56eb7cc1518d5b5f5e70c1deeb6685c5d010428d06c42d37502544feee1f918b', '56eb7cc1518d5b5f5e70c1deeb6685c5d010428d06c42d37502544feee1f918b'],
	'page 120x90@80@4:2:0': ['70a6a0f5d15918556718355ef9c873f9b3a779478726c21b69654c2b65d50f67', '693105a7a3835087c2ec4267fa3000a18790755659e0fbe79391f5bdbd8b03d8'],
	'page 120x90@60@4:4:4': ['fd6a07cf1eacac6809c96173ea24ea2a4fd7fec3f08d40447ea93c82c94a083c', '7ca3eeaf7b4ffc739478585add0d60c40056c1ee21adc5d43495f11562de41da'],
	'page 64x64@90@4:2:0': ['62c4491f013c2e298aef26a609097e5bd69d8ff7f41f8e64ba9c494465774156', 'c630a2d22c65161c29f66626b6b292fb5f26b89fde8afc0618678f64c4d904b4'],
	'page 45x23@75@4:2:0@gray': ['2a94092b5ef16c8113e47f3e09c452f87ef7637735f128cf1b826a6f763328d1', '3802cb5d1d7c9029fe1b2d369b8e78db08d7601408d9a6ac6c2a8a998eaa1a10'],
	'ramp 64x40@85@4:4:4': ['8b146018eadbfb2a718bea488d9cf6d5d35009dacd53d43a31a2371154c929a0', 'd11053ff48f4dc626893e4e8ea269de3614bca451f7641eb254fbe77a2a62032'],
	'ramp 64x40@50@4:2:0': ['9859f5bbad612f50eed413560fa9174bcb7fdc43c2f1241a7493cc5a2d8da7a0', '0ed6c4a0c69be0ef1b1c7585dc410a54810708f69550c545b4a1108e2fbfe1cc'],
	'ramp gray 64x40@85@4:2:0@gray': ['8923e3f89acc3aeb6615cc78c35e67d64c5ab8ff373a7cdec900e76995e1536f', 'f751dabd7313c96157585ac6d5f65e69bef26225c85b161d74eee98b1629c88b'],
	'blue red 48x48@90@4:4:4': ['b79062ed92fb7fdb4494ca8be508482cda42d21de2e654e16ba37b10f6240132', '6e7b778b37e34b34214f3696eb22f0e128c500127d985fa40cd3cf7728dff801'],
	'blue red 40x33@40@4:2:0': ['3a7211a2e15c175792134ca965a821efdc06e670eaf39b633ae1650727f664bb', '6020c3729c7d057e1a260a3d458aa2f232933794b75deab1e3ae5728c11123cd'],
};

// the entropy-coded data, from the first SOS marker on
const scanOf = data => {
	let i = 2;
	while (data[i] === 0xff && data[i + 1] !== 0xda && data[i + 1] !== 0xd9) i += 2 + (data[i + 2] << 8 | data[i + 3]);
	if (data[i] !== 0xff || data[i + 1] !== 0xda) panic('no SOS marker');
	return data.subarray(i);
};

const sha = data => crypto.createHash('sha256').update(data).digest('hex');

(async () => {
	for (const [name, make, quality, subsampling, gray] of [...flat, ...deringCases]) {
		const key = `${name}@${quality}@${subsampling}${gray ? '@gray' : ''}`;
		if (!expected[key]) panic(`${key}: no reference hashes`);
		const image = make();
		if (gray) image.saturation(0);

		const off = Buffer.from(await image.encodeJPEG({quality, subsampling, quantization: 'standard'}));
		if (sha(scanOf(off)) !== expected[key][0]) panic(`${key}: deringing off doesn't match cjpeg -noovershoot`);
		const on = Buffer.from(await image.encodeJPEG({quality, subsampling, quantization: 'standard', deringing: true}));
		if (sha(scanOf(on)) !== expected[key][1]) panic(`${key}: deringing on doesn't match cjpeg`);
		await Image.decode(on);
	}
})().catch(error => panic(error.stack));
