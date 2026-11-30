const {Image, Frame, Animation} = require('..');

const panic = message => {
    console.error(message);
    process.exit(1);
};

// Animated WebP frames are encoded several at a time on worker threads: the file is the same for any number of
// threads, from encodeWebP and from webpEncoder; workers that fail leave the work to the calling thread; an encoder
// that isn't finished leaves no workers behind

const random = seed => () => (seed = Math.imul(seed, 1103515245) + 12345 >>> 0) / 2 ** 32;
const node = typeof Bun === 'undefined' && typeof Deno === 'undefined';

// (counts the workers started; in Node it can also make them fail to load)
let started = 0, failing = false;
if (!node) {
    const {Worker} = globalThis;
    globalThis.Worker = class extends Worker {
        constructor(...args) {
            super(...args);
            started++;
        }
    };
} else {
    const workerThreads = require('worker_threads'), {Worker} = workerThreads, {EventEmitter} = require('events');
    workerThreads.Worker = class extends Worker {
        constructor(...args) {
            if (failing) {
                // a worker whose module doesn't load: an error soon after it starts, nothing ever answered
                const fake = new EventEmitter();
                fake.postMessage = () => {};
                fake.terminate = async () => 0;
                fake.unref = () => {};
                setTimeout(() => fake.emit('error', new Error('worker failed to load')), 5);
                started++;
                return fake;
            }
            super(...args);
            started++;
        }
    };
}

(async () => {
    // 40 frames of 200x150 (1.2 megapixels in all): a moving block over noise, with some transparency
    const next = random(21), base = new Image(200, 150);
    for (let i = 0; i < 200 * 150; i++) base.bitmap.set([next() * 256, next() * 256, next() * 256, i % 200 < 20 ? 0 : 255], i * 4);
    const frames = [];
    for (let f = 0; f < 40; f++) {
        const frame = base.clone();
        for (let y = 40; y < 90; y++) for (let x = 20 + f * 4; x < 70 + f * 4; x++) frame.bitmap.set([f * 6, 255 - f * 6, 90, 255], (y * 200 + x) * 4);
        frames.push(new Frame(frame, {duration: 40}));
    }
    const animation = new Animation(frames);
    const stream = async options => {
        const encoder = Animation.webpEncoder(200, 150, options);
        for (const frame of frames) await encoder.add(frame);
        return Buffer.from(await encoder.finish());
    };

    // the same file for any number of threads (without optimizing, every frame is stored whole: 1.2 megapixels)
    const files = {};
    for (const options of [{optimize: false}, {quality: 70}]) {
        const name = JSON.stringify(options);
        const one = files[name] = Buffer.from(await animation.encodeWebP({...options, threads: 1}));
        for (const threads of [3, 8]) {
            if (!Buffer.from(await animation.encodeWebP({...options, threads})).equals(one)) panic(`${name} threads ${threads}: a different file`);
            if (!(await stream({...options, threads})).equals(one)) panic(`${name} webpEncoder threads ${threads}: a different file`);
        }
    }

    {
        // the workers really run: one per half megapixel of frames, not more than threads - 1 (this thread is one) or than
        // there are frames; none for small animations or one thread
        const big = (count, size) => new Animation(frames.slice(0, count).map(f => new Frame(f.image.clone().resize(size, size), {duration: 40})));
        for (const [count, size, threads, expected] of [[12, 500, 3, 2], [12, 500, 2, 1], [2, 1000, 8, 2], [3, 1000, 2, 1], [40, 200, 8, 2]]) {
            started = 0;
            await (count === 40 ? animation : big(count, size)).encodeWebP({threads, quality: 40, optimize: false});
            if (started !== expected) panic(`${started} workers for ${count} frames of ${size}, threads ${threads}`);
        }
        started = 0;
        await animation.clone().crop(0, 0, 100, 60).encodeWebP({threads: 3, quality: 40, optimize: false});
        if (started) panic('workers for a small animation');
        await animation.encodeWebP({threads: 1, quality: 40, optimize: false});
        if (started) panic('workers with threads 1');
        // (webpEncoder starts them once it has taken 0.15 s: the 40 frames take longer)
        await stream({threads: 3, quality: 40, optimize: false});
        if (!started) panic('webpEncoder started no workers');
        // frames that come in slowly don't start workers again and again (the time between them doesn't count, and
        // the workers wait a second for more)
        started = 0;
        const slow = Animation.webpEncoder(200, 150, {threads: 4, quality: 40, optimize: false});
        for (const frame of frames) {
            await slow.add(frame);
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        await slow.finish();
        if (started > 4) panic(`${started} workers started for a slow webpEncoder of threads 4`);
    }

    if (node) {
        // workers that don't load: the same file, from this thread, and the encoding ends
        failing = true;
        started = 0;
        const timeout = setTimeout(() => panic('failing workers: the encoding hangs'), 60000);
        const name = JSON.stringify({optimize: false});
        if (!Buffer.from(await animation.encodeWebP({optimize: false, threads: 4})).equals(files[name])) panic('failing workers: a different file');
        if (!(await stream({optimize: false, threads: 4})).equals(files[name])) panic('failing workers: webpEncoder wrote a different file');
        clearTimeout(timeout);
        if (!started) panic('failing workers: none started');
        failing = false;

        // an encoder that is never finished doesn't keep the process running
        const {spawnSync} = require('child_process');
        const script = `const {Image, Frame, Animation} = require(${JSON.stringify(require.resolve('..'))});
(async () => {
    const encoder = Animation.webpEncoder(300, 300, {optimize: false, threads: 4});
    let s = 5;
    const noise = new Image(300, 300);
    for (let i = 0; i < noise.bitmap.length; i++) noise.bitmap[i] = i % 4 === 3 ? 255 : (s = Math.imul(s, 1103515245) + 12345 >>> 0) >>> 24;
    for (let k = 0; k < 30; k++) await encoder.add(new Frame(noise, {duration: 50}));
})();`;
        const run = spawnSync(process.execPath, ['-e', script], {timeout: 60000});
        if (run.error || run.status !== 0) panic(`an unfinished webpEncoder: ${run.error?.message ?? `exit ${run.status}`} ${run.stderr}`);
    }

    // the frames given are not changed
    const before = frames.map(f => Buffer.from(f.image.bitmap));
    await animation.encodeWebP({threads: 4, optimize: false});
    frames.forEach((f, i) => {
        if (!Buffer.from(f.image.bitmap).equals(before[i])) panic(`frame ${i} changed`);
    });
})();
