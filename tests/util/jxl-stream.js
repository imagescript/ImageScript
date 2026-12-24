// writes small JPEG XL codestreams field by field, for tests of the decoder's limits: every entropy code is a prefix code
// whose clusters have a single symbol each, so that any number of values takes no bits

class Writer {
    constructor() { this.b = []; }
    /** n bits of v, the least significant first */
    put(v, n) {
        for (let i = 0; i < n; i++) this.b.push(Math.floor(v / 2 ** i) % 2);
        return this;
    }
    bool(v) { return this.put(v ? 1 : 0, 1); }
    /** a U32 field: the distribution, then its bits */
    u32(selector, v = 0, n = 0) { return this.put(selector, 2).put(v, n); }
    u64(v) {
        if (!v) return this.put(0, 2);
        if (v <= 16) return this.put(1, 2).put(v - 1, 4);
        if (v <= 272) return this.put(2, 2).put(v - 17, 8);
        this.put(3, 2).put(v % 4096, 12);
        for (v = Math.floor(v / 4096); v; v = Math.floor(v / 256)) this.bool(1).put(v % 256, 8);
        return this.bool(0);
    }
    f16(v) {
        const e = Math.floor(Math.log2(v));
        return this.put(e + 15 << 10 | Math.round((v / 2 ** e - 1) * 1024), 16);
    }
    /** a frame's size or offset */
    size(v) { return v < 256 ? this.u32(0, v, 8) : v < 2304 ? this.u32(1, v - 256, 11) : v < 18688 ? this.u32(2, v - 2304, 14) : this.u32(3, v - 18688, 30); }
    pad() {
        while (this.b.length % 8) this.b.push(0);
        return this;
    }
    bytes() {
        this.pad();
        const out = Buffer.alloc(this.b.length / 8);
        this.b.forEach((v, i) => { out[i >> 3] |= v << (i & 7); });
        return out;
    }
}

/**
 * An entropy code of numDist contexts: values[context] is the value it always gives, taking no bits, or {raw: n} (2^n plus
 * the n bits written for each value), or {two: [a, b]} (a bit for each: a < b; with raw, b is followed by raw bits). At
 * most 8 different ones, or a single one for all contexts
 */
function code(w, numDist, values) {
    w.bool(0);
    const list = Array.isArray(values) ? values : [values], distinct = [...new Set(list)];
    if (numDist > 1) {
        w.bool(1);
        if (distinct.length === 1) w.put(0, 2);
        else {
            w.put(3, 2);
            for (let i = 0; i < numDist; i++) w.put(distinct.indexOf(list[i]), 3);
        }
    }
    w.bool(1);
    // (how tokens become values: all as they are, or those from 16 on with bits)
    for (const v of distinct) if (v.raw) w.put(4, 4).put(0, 3).put(0, 3); else w.put(15, 4);
    for (const v of distinct) if (v) w.bool(1).put(14, 4).put(2 ** 14 - 1, 14); else w.bool(0);
    for (const v of distinct) {
        if (v.two) w.put(1, 2).put(1, 2).put(v.two[0], 15).put(v.raw ? 12 + v.raw : v.two[1], 15);
        else if (v) w.put(1, 2).put(0, 2).put(v.raw ? 12 + v.raw : v, 15);
    }
    return w;
}

/** The image header; extraChannels: a number of alpha channels, icc: the size of a profile's stream (of zeros) */
function header(width, height, {extraChannels = 0, icc = -1, xyb = true, animation = false} = {}) {
    const w = new Writer().put(0x0aff, 16).bool(0).u32(3, height - 1, 30).put(0, 3).u32(3, width - 1, 30);
    w.bool(0).bool(animation);
    if (animation) w.put(0, 3).bool(0).bool(0).bool(1).u32(0).u32(0).u32(0).bool(0);
    w.bool(0).u32(0).bool(1);
    if (extraChannels) w.u32(3, extraChannels - 1, 12);
    else w.u32(0);
    for (let i = 0; i < extraChannels; i++) w.bool(1);
    w.bool(xyb);
    if (icc >= 0) w.bool(0).bool(1).u32(0);
    else w.bool(1);
    if (animation) w.bool(1);
    w.u64(0).bool(1);
    if (icc >= 0) code(w.u64(icc), 41, 0);
    return w.bytes();
}

/** A tree of one leaf (no prediction) and its code, always giving value */
const tree = (w, value = 0) => code(code(w.bool(1), 6, 0), 1, value);

/** A Modular stream with the global tree; transforms writes n of them */
function modular(w, n = 0, transforms = null) {
    w.bool(1).bool(1);
    if (n < 2) w.u32(n);
    else if (n < 18) w.u32(2, n - 2, 4);
    else w.u32(3, n - 18, 8);
    if (transforms) for (let i = 0; i < n; i++) transforms(w, i);
    return w;
}

const NOISE = 1, PATCHES = 2, SPLINES = 16;

/**
 * A frame; options: type (0: regular, 1: LF, 2: reference), crop ([width, height]), last, flags, vardct, passes, features
 * (writes the patches, splines or noise), global (writes the global Modular stream), group (writes each group's one, if there are several), hf (writes the HfGlobal section, of VarDCT
 * frames of at most 8x8 pixels), writeTree (the global MA tree and its code, else a leaf giving value), filters (Gaborish and all the passes of the edge preserving filter), permutation (the table of contents' one: every value), shift (the groups are 128 << shift wide),
 * upsampling (the logarithm of the factor), blend (the mode, of regular frames without extra channels: 1 adds), source (the reference blended onto),
 * save (the one the frame is saved as)
 */
function frame(width, height, {type = 0, crop = null, last = true, flags = 0, vardct = false, passes = 1, features = null, global = null, group = modular, hf = null,
    permutation = 0, shift = 3, extraChannels = 0, xyb = true, animation = false, duration = 0, value = 0, writeTree = null, filters = false, upsampling = 0, blend = 0, source = 0, save = 0} = {}) {
    const w = new Writer().bool(0).put(type, 2).bool(!vardct).u64(flags);
    if (!xyb) w.bool(0);
    w.u32(upsampling);
    for (let i = 0; i < extraChannels; i++) w.u32(upsampling);
    if (vardct) shift = 1;
    else w.put(shift, 2);
    if (vardct && xyb) w.put(2, 3).put(2, 3);
    if (type !== 2) {
        if (passes < 4) w.u32(passes - 1);
        else w.u32(3, passes - 4, 3);
        if (passes > 1) {
            w.u32(0);
            for (let i = 1; i < passes; i++) w.put(0, 2);
        }
    }
    if (type === 1) w.put(0, 2);
    else {
        w.bool(crop);
        if (crop) {
            if (type !== 2) w.size(0).size(0);
            w.size(crop[0]).size(crop[1]);
        }
    }
    const [fw, fh] = type === 1 ? [Math.ceil(width / 8), Math.ceil(height / 8)] : crop ?? [width, height], covers = fw >= width && fh >= height;
    if (type === 0) {
        for (let i = 0; i <= extraChannels; i++) {
            w.u32(blend);
            if (!covers || blend) w.put(source, 2);
        }
        if (animation) if (duration) w.u32(1); else w.u32(0);
        w.bool(last);
    } else last = false;
    if (type !== 1 && !last) w.put(save, 2);
    if (type === 2 || (type === 0 && covers && !blend && !last && (!duration || save))) w.bool(type === 2);
    w.u32(0).bool(0);
    if (filters) {
        w.bool(1).bool(0).put(3, 2);
        if (vardct) w.bool(0);
        w.bool(0).bool(0);
        if (!vardct) w.f16(1);
    } else w.bool(0).put(0, 2);
    w.u64(0).u64(0);
    const dim = 128 << shift + upsampling, groups = Math.ceil(fw / dim) * Math.ceil(fh / dim), lfGroups = Math.ceil(fw / dim / 8) * Math.ceil(fh / dim / 8);
    const g = new Writer();
    features?.(g);
    g.bool(1);
    if (vardct) g.u32(0, 0, 11).u32(0).bool(1).bool(1);
    if (writeTree) writeTree(g.bool(1));
    else tree(g, value);
    if (global) global(g);
    else if (!vardct || extraChannels) modular(g);
    const single = groups === 1 && passes === 1;
    const part = write => { const p = new Writer(); write(p); return p.bytes(); };
    if (single && hf) hf(modular(modular(g.put(0, 2))));
    const list = single ? [g.bytes()] : hf ? [g.bytes(), part(p => modular(modular(p.put(0, 2)))), part(hf), ...Array(groups * passes).fill(Buffer.alloc(0))] : [g.bytes(), ...Array(lfGroups).fill(Buffer.alloc(0)), Buffer.alloc(0), ...Array(groups * passes).fill(part(group))];
    w.bool(permutation);
    if (permutation) code(w, 8, permutation);
    w.pad();
    for (const s of list) if (s.length < 1024) w.u32(0, s.length, 10); else if (s.length < 17408) w.u32(1, s.length - 1024, 14); else w.u32(2, s.length - 17408, 22);
    return Buffer.concat([w.bytes(), ...list]);
}

module.exports = {Writer, code, header, tree, modular, frame, NOISE, PATCHES, SPLINES};
