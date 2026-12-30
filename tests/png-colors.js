// PNGs that say how their colors are encoded without an ICC profile: cICP, gAMA and cHRM, the values browsers show
const zlib = require('zlib');
const {Animation, Frame, Image} = require('../dist/index.js');

const panic = message => { console.error(message); process.exit(1); };
const u32 = (...values) => {
    const out = Buffer.alloc(values.length * 4);
    values.forEach((v, i) => out.writeUInt32BE(v, i * 4));
    return out;
};
const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    return Buffer.concat([u32(data.length), body, u32(zlib.crc32(body))]);
};
const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PIXELS = [0, 64, 255, 32, 128, 255];
// two pixels, `extra` chunks before the image data
const png = (extra, {type = 2, depth = 8, samples = PIXELS, rest = []} = {}) => Buffer.concat([
    SIGNATURE, chunk('IHDR', Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, depth, type, 0, 0, 0])),
    ...extra.map(([name, data]) => chunk(name, data)), ...rest,
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, ...samples]))), chunk('IEND', Buffer.alloc(0))
]);
const P3 = u32(31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000);
const SRGB = u32(31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000);
const cicp = (...bytes) => ['cICP', Buffer.from(bytes)];
const gamma = value => ['gAMA', u32(value)];

const LINEAR = [0, 137, 255, 99, 188, 255], DISPLAY_P3 = [0, 65, 255, 0, 130, 255];
const cases = {
    'nothing': [[], PIXELS],
    'linear cICP': [[cicp(1, 8, 0, 1)], LINEAR],
    'Display P3 cICP': [[cicp(12, 13, 0, 1)], DISPLAY_P3],
    'sRGB cICP': [[cicp(1, 13, 0, 1)], PIXELS],
    'cICP before gAMA': [[gamma(100000), cicp(1, 13, 0, 1)], PIXELS],
    'cICP before sRGB': [[['sRGB', Buffer.from([0])], cicp(12, 13, 0, 1)], DISPLAY_P3],
    'HDR cICP, then gAMA': [[cicp(9, 16, 0, 1), gamma(100000)], LINEAR],
    'cICP of YCbCr': [[cicp(12, 13, 1, 1)], PIXELS],
    'cICP of unknown primaries': [[cicp(200, 13, 0, 1)], PIXELS],
    'cut cICP': [[['cICP', Buffer.from([12, 13])]], PIXELS],
    'gAMA 1': [[gamma(100000)], LINEAR],
    'gAMA 1/1.8': [[gamma(55556)], [0, 81, 255, 43, 146, 255]],
    'gAMA 1/2.2': [[gamma(45455)], PIXELS],
    'gAMA 1/2.2, cHRM of sRGB': [[gamma(45455), ['cHRM', SRGB]], PIXELS],
    'gAMA 1/2.2, cHRM of Display P3': [[gamma(45455), ['cHRM', P3]], DISPLAY_P3],
    'cHRM alone': [[['cHRM', P3]], PIXELS],
    'gAMA with sRGB': [[gamma(100000), ['sRGB', Buffer.from([0])]], PIXELS],
    'gAMA 0': [[gamma(0)], PIXELS],
    'cHRM of zeros': [[gamma(100000), ['cHRM', Buffer.alloc(32)]], PIXELS]
};

const rgb = image => [...image.bitmap].filter((_, i) => i % 4 !== 3);
const near = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= 1);

(async () => {
    for (const [name, [chunks, expected]] of Object.entries(cases)) {
        const actual = rgb(await Image.decode(png(chunks)));
        if (expected === PIXELS ? String(actual) !== String(expected) : !near(actual, expected)) panic(`${name}: ${actual} instead of ${expected}`);
        const raw = rgb(await Image.decode(png(chunks), {applyColorProfile: false}));
        if (String(raw) !== String(PIXELS)) panic(`${name}, applyColorProfile: false: ${raw}`);
    }

    // grays stay gray
    const gray = rgb(await Image.decode(png([gamma(100000)], {type: 0, samples: [64, 128]})));
    if (String(gray) !== '137,137,137,188,188,188') panic(`gray: ${gray}`);

    // the saved image looks the same: its samples are sRGB's
    const image = await Image.decode(png([gamma(100000)]));
    const again = await Image.decode(await image.encodePNG());
    if (!near(rgb(again), LINEAR)) panic(`saved again: ${rgb(again)}`);

    // APNGs, and still PNGs decoded as animations
    const frame = color => new Frame(new Image(2, 1).fill(color), {duration: 100});
    const apng = Buffer.from(await new Animation([frame(0x4080c0ff), frame(0x804020ff)]).encodeAPNG());
    const at = 8 + 25;
    const linear = await Animation.decode(Buffer.concat([apng.subarray(0, at), chunk(...gamma(100000)), apng.subarray(at)]));
    if (linear.length !== 2 || !near(rgb(linear.frames[0].image).slice(0, 3), [137, 188, 225]) || !near(rgb(linear.frames[1].image).slice(0, 3), [188, 137, 99]))
        panic(`APNG: ${linear.frames.map(f => rgb(f.image).slice(0, 3))}`);
    const still = await Animation.decode(png([gamma(100000)]));
    if (!near(rgb(still.frames[0].image), LINEAR)) panic(`still PNG as an animation: ${rgb(still.frames[0].image)}`);
})();
