// the encoder's CDEF search computes the errors of all strengths at once: they have to be those of the planes the filter makes
(async () => {
    const {cdefErrors} = await import('../dist/codecs/av1/cdef-enc.js');
    const {cdef} = await import('../dist/codecs/av1/cdef.js');
    const {Frame} = await import('../dist/codecs/av1/decode.js');

    let seed = 1;
    const random = n => {
        seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
        const t = Math.imul(seed ^ seed >>> 12, 0x297a2d39);
        return ((t ^ t >>> 15) >>> 0) % n;
    };
    const clamp = v => Math.max(0, Math.min(255, v));
    const strengths = [0, 1, 4, 5, 8, 9, 13, 17, 25, 33, 41, 61];

    // per 64x64 block: the squared error of luma and of chroma
    const errorsOf = (f, planes, src) => {
        const errors = [new Float64Array(f.cdefIdx.length), new Float64Array(f.cdefIdx.length)];
        planes.forEach((plane, p) => {
            const sx = p ? f.ssx : 0, sy = p ? f.ssy : 0;
            for (let y = 0; y < f.height + sy >> sy; y++)
                for (let x = 0; x < f.width + sx >> sx; x++) {
                    const i = y * f.strides[p] + x;
                    errors[p ? 1 : 0][(y << sy >> 6) * (f.b4Stride >> 4) + (x << sx >> 6)] += (plane[i] - src[p][i]) ** 2;
                }
        });
        return errors;
    };

    let changed = 0;
    for (let k = 0; k < 48; k++) {
        const width = 1 + random(150), height = 1 + random(150), layout = k % 4;
        const f = new Frame({bitDepth: 8, monochrome: layout === 0, ssx: layout === 1 || layout === 2 ? 1 : 0, ssy: layout === 1 ? 1 : 0, cdef: true, sb128: false},
            {width, height, cdef: {damping: 3, bits: 0, yStrengths: [0], uvStrengths: [0]}});
        // noise of several strengths, at the ends of the range too, steps, and flat planes with a few dots
        const noise = [256, 3, 6, 12, 30, 2][k % 6], base = [0, 128, 0, 250, 100, 90][k % 6], box = 1 + random(12);
        const planes = f.planes.map((plane, p) => plane.map((_, i) => {
            if (k % 6 === 5) return base + (random(90) ? 0 : random(15) - 7);
            return clamp(base + random(noise) + (k % 6 === 4 && (i % f.strides[p] / box & 1) ? 40 : 0));
        }));
        const src = planes.map(plane => plane.map(v => clamp(v + random(9) - 4)));
        for (let i = 0; i < f.skip.length; i++) f.skip[i] = random(3) ? 1 : 0;
        for (let i = 0; i < f.cdefIdx.length; i++) f.cdefIdx[i] = random(6) ? 0 : -1;

        // in one go and split like for threads
        for (const parts of [1, 3]) {
            const plain = errorsOf(f, planes, src), found = strengths.map(() => plain.map(e => e.slice()));
            for (let part = 0; part < parts; part++) cdefErrors(f, planes, src, strengths, found, part, parts);
            strengths.forEach((strength, s) => {
                f.planes = planes.map(plane => plane.slice());
                f.hdr.cdef.yStrengths = f.hdr.cdef.uvStrengths = [strength];
                if (strength) cdef(f, planes);
                const expected = errorsOf(f, f.planes, src);
                for (const c of [0, 1])
                    expected[c].forEach((e, i) => {
                        if (e !== plain[c][i]) changed++;
                        if (e !== found[s][c][i])
                            throw new Error(`${width}x${height}, layout ${layout}, strength ${strength}, ${c ? 'chroma' : 'luma'} of block ${i}: ${found[s][c][i]} instead of ${e}`);
                    });
            });
        }
    }
    if (changed < 1000) throw new Error(`the filter changed only ${changed} errors`);
})().catch(error => {
    console.error(error);
    process.exit(1);
});
