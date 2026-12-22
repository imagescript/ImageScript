const {Image, Frame, Animation} = require('..');

const panic = message => {
    console.error(message);
    process.exit(1);
};

// scale() truncates the scaled size, but not products that are below a whole number only by floating point error:
// 100 * 0.29 is 28.999999999999996, and the image was 28 pixels wide
for (const [width, height] of [[100, 50], [35, 300], [7, 1]]) for (let percent = 1; percent <= 200; percent++) {
    const expected = [width, height].map(side => Math.max(1, Math.floor(side * percent / 100)));
    const makers = {
        Image: () => new Image(width, height),
        Frame: () => new Frame(new Image(width, height)),
        Animation: () => new Animation([new Frame(new Image(width, height))])
    };
    for (const [name, make] of Object.entries(makers)) {
        const scaled = make().scale(percent / 100, {mode: 'nearest-neighbor'});
        if (scaled.width !== expected[0] || scaled.height !== expected[1])
            panic(`${name} of ${width}x${height} scaled by ${percent / 100}: ${scaled.width}x${scaled.height}, expected ${expected.join('x')}`);
    }
}

// (fractions are still truncated, not rounded)
for (const [factor, width] of [[0.295, 29], [0.2999, 29], [0.29999999, 29]])
    if (new Image(100, 100).scale(factor).width !== width) panic(`100 scaled by ${factor} should be ${width}`);
