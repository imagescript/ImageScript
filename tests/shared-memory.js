// images that share memory, and colors next to transparent pixels
const {Image} = require('../dist/index.js');
const panic = message => { console.error(message); process.exit(1); };

// recolor: views of the same memory, one pixel apart
{
    const memory = new Uint8ClampedArray(20), from = new Image(4, 1), to = new Image(4, 1);
    [32, 64, 128, 192, 0].forEach((v, i) => memory.set([v, v, v, 255], i * 4));
    from.bitmap = memory.subarray(0, 16);
    to.bitmap = memory.subarray(4);
    to.recolor(from);
    const reds = [0, 4, 8, 12].map(i => to.bitmap[i]).join();
    if (reds !== '32,64,128,192') panic(`recolor of overlapping views: ${reds}`);
}

// bicubic's alpha overshoots next to transparent pixels, the color doesn't change
for (const [w, h, sw, sh] of [[2, 1, 8, 1], [1, 2, 1, 8], [2, 2, 9, 7]]) {
    const edge = new Image(w, h);
    for (let i = 0; i < w * h; i++) edge.bitmap.set(i === w * h - 1 ? [100, 150, 200, 255] : [231, 22, 77, 0], i * 4);
    const large = edge.resize(sw, sh, {mode: 'bicubic'}).bitmap;
    if (large[large.length - 1] !== 255) panic('bicubic edge: not opaque');
    for (let i = 0; i < large.length; i += 4)
        if (large[i + 3] > 40 && [100, 150, 200].some((v, k) => Math.abs(large[i + k] - v) > 3)) panic(`bicubic edge ${w}x${h}: ${large.slice(i, i + 4)}`);
}
