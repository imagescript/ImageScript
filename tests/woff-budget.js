const fs = require('fs');
const {Image} = require('..');

const panic = message => {
	console.error(message);
	process.exit(1);
};

// a WOFF table directory entry's origLength (the declared uncompressed length) is only a claim: a forged one must fail
// with a plain Error before anything is allocated for it, and the tables together can't claim more than the budget
const woff = fs.readFileSync('./tests/fonts/noto naskh arabic subset.woff');
const text = 'Hello';
const entry = (table) => 44 + table * 20;
const patched = (changes) => {
	const data = Buffer.from(woff);
	for (const [offset, value] of changes) data.writeUInt32BE(value, offset);
	return data;
};

(async () => {
	const forged = [
		['origLength 0xffffffff', patched([[entry(0) + 12, 0xffffffff]])],
		['origLength 1 GiB', patched([[entry(0) + 12, 1 << 30]])],
		// each table claims just under the budget: together they exceed it
		['tables together over the budget', patched(Array.from({length: 2}, (_, i) => [entry(i) + 12, (1 << 27) - 1]))],
	];
	for (const [name, font] of forged) {
		const started = Date.now();
		const error = await Image.renderText(text, {font, size: 48}).then(() => null, error => error);
		if (!(error instanceof Error) || !/^Font: /.test(error.message)) panic(`${name}: expected a font error, got ${error}`);
		if (Date.now() - started > 5000) panic(`${name}: took too long`);
	}
	// a valid WOFF still renders
	const ok = await Image.renderText(text, {font: woff, size: 48});
	if (!ok.width) panic('valid WOFF failed to render');
})().catch(error => panic(error.stack));
