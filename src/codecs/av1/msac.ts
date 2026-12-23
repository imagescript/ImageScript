/*!
 * The AV1 symbol decoder (a multi-symbol arithmetic decoder with adapting CDFs), ported from dav1d (src/msac.c).
 * Copyright (c) 2018-2021, VideoLAN and dav1d authors, Copyright (c) 2018, Two Orioles, LLC, BSD-2-Clause License
 * (see THIRD_PARTY_NOTICES.md)
 */

const PROB_SHIFT = 6, MIN_PROB = 4;
// the window is 32 bits wide
const WIN = 32;

/**
 * Decodes symbols of a tile. CDFs are stored inverted (32768 minus the probability) with their adaptation count after
 * the last symbol, like dav1d's
 */
export class SymbolDecoder {
    private pos: number;
    // (as a signed integer: unsigned ones past 2^31 would be stored as floating point numbers)
    private dif = 0;
    private rng = 0x8000;
    private cnt = -15;

    constructor(private data: Uint8Array, start: number, private end: number, private allowUpdate: boolean) {
        this.pos = start;
        this.refill();
    }

    private refill(): void {
        let c = WIN - this.cnt - 24;
        let dif = this.dif;
        do {
            if (this.pos >= this.end) {
                // past the end the bits are ones
                dif |= ~(~0xff << c);
                break;
            }
            dif |= (this.data[this.pos++] ^ 0xff) << c;
            c -= 8;
        } while (c >= 0);
        this.dif = dif;
        this.cnt = WIN - c - 24;
    }

    private norm(dif: number, rng: number): void {
        const d = 15 ^ (31 ^ Math.clz32(rng));
        const cnt = this.cnt;
        this.dif = dif << d;
        this.rng = rng << d;
        this.cnt = cnt - d;
        // (a negative count means the data has ended)
        if (cnt >= 0 && cnt < d) this.refill();
    }

    /** a bit of probability 1/2 */
    bool(): number {
        const r = this.rng;
        let dif = this.dif;
        let v = (r >> 8 << 7) + MIN_PROB;
        const ret = dif >>> 16 >= v ? 1 : 0;
        if (ret) {
            dif -= v << 16;
            v = r - v;
        }
        this.norm(dif, v);
        return ret ^ 1;
    }

    /** a bit whose probability of being 1 is f / 32768 (inverted) */
    boolProb(f: number): number {
        const r = this.rng;
        let dif = this.dif;
        let v = ((r >> 8) * (f >> PROB_SHIFT) >> (7 - PROB_SHIFT)) + MIN_PROB;
        const ret = dif >>> 16 >= v ? 1 : 0;
        if (ret) {
            dif -= v << 16;
            v = r - v;
        }
        this.norm(dif, v);
        return ret ^ 1;
    }

    /** n bits, most significant first */
    bools(n: number): number {
        let v = 0;
        while (n--) v = v << 1 | this.bool();
        return v;
    }

    /** 0..n-1 */
    uniform(n: number): number {
        const l = 32 - Math.clz32(n);
        const m = (1 << l) - n;
        const v = this.bools(l - 1);
        return v < m ? v : (v << 1) - m + this.bool();
    }

    /** a symbol of the CDF at cdf[o] with n + 1 symbols, adapting it */
    symbol(cdf: Uint16Array, o: number, n: number): number {
        const c = this.dif >>> 16, r = this.rng >> 8;
        let u: number, v = this.rng, val = -1;
        do {
            val++;
            u = v;
            v = r * (cdf[o + val] >> PROB_SHIFT) >> (7 - PROB_SHIFT);
            v += MIN_PROB * (n - val);
        } while (c < v);
        this.norm(this.dif - (v << 16), u - v);

        if (this.allowUpdate) {
            const count = cdf[o + n];
            const rate = 4 + (count >> 4) + (n > 2 ? 1 : 0);
            let i = 0;
            for (; i < val; i++) cdf[o + i] += 32768 - cdf[o + i] >> rate;
            for (; i < n; i++) cdf[o + i] -= cdf[o + i] >> rate;
            cdf[o + n] = count + (count < 32 ? 1 : 0);
        }
        return val;
    }

    /** a bit of the boolean CDF at cdf[o], adapting it */
    boolAdapt(cdf: Uint16Array, o: number): number {
        const bit = this.boolProb(cdf[o]);
        if (this.allowUpdate) {
            const count = cdf[o + 1];
            const rate = 4 + (count >> 4);
            if (bit) cdf[o] += 32768 - cdf[o] >> rate;
            else cdf[o] -= cdf[o] >> rate;
            cdf[o + 1] = count + (count < 32 ? 1 : 0);
        }
        return bit;
    }

    /** a coefficient's high token (3..15): up to four 4-symbol decodes */
    hiTok(cdf: Uint16Array, o: number): number {
        let br = this.symbol(cdf, o, 3);
        let tok = 3 + br;
        if (br === 3) {
            br = this.symbol(cdf, o, 3);
            tok = 6 + br;
            if (br === 3) {
                br = this.symbol(cdf, o, 3);
                tok = 9 + br;
                if (br === 3) tok = 12 + this.symbol(cdf, o, 3);
            }
        }
        return tok;
    }

    /**
     * the tokens of a transform block's coefficients from the last one (eob, whose token is given) down to 1, at the
     * places order has (see coefOrder). The nonzero ones are left in cf as a list, token << 11 | place of the next one,
     * whose first place is returned; levels has to be zero. The symbols are read here rather than with symbol(), for
     * the decoder's state to stay in local variables
     */
    coefTokens(cdf: Uint16Array, loCdf: number, hiCdf: number, order: Int32Array, eob: number, last: number, stride: number, is1d: number, levels: Uint8Array, cf: Int32Array): number {
        // the neighbors the contexts depend on: the first three for the high tokens, all for the low ones
        const n3 = is1d ? 2 : stride + 1, n4 = is1d ? 3 : 2, n5 = is1d ? 4 : 2 * stride;
        const allowUpdate = this.allowUpdate;
        let p = order[eob];
        let rc = p & 0x3ff;
        cf[rc] = last << 11;
        levels[p >> 10 & 0x3ff] = last < 3 ? last * 0x41 : last + (3 << 6);

        let dif = this.dif, rng = this.rng, cnt = this.cnt;
        for (let i = eob - 1; i > 0; i--) {
            p = order[i];
            const lv = p >> 10 & 0x3ff;
            const near = levels[lv + 1] + levels[lv + stride] + levels[lv + n3];
            const mag = near + levels[lv + n4] + levels[lv + n5];
            let o = loCdf + (p >> 19 & 0xfc) + (mag > 512 ? 16 : mag + 64 >> 7 << 2);
            let tok = 0;
            for (;;) {
                // symbol(cdf, o, 3)
                const c = dif >>> 16, r = rng >> 8;
                const c0 = cdf[o], c1 = cdf[o + 1], c2 = cdf[o + 2], count = cdf[o + 3];
                const rate = 5 + (count >> 4);
                let u = rng, v = (r * (c0 >> PROB_SHIFT) >> (7 - PROB_SHIFT)) + 3 * MIN_PROB, val = 0;
                if (c < v) {
                    u = v;
                    v = (r * (c1 >> PROB_SHIFT) >> (7 - PROB_SHIFT)) + 2 * MIN_PROB;
                    val = 1;
                    if (c < v) {
                        u = v;
                        v = (r * (c2 >> PROB_SHIFT) >> (7 - PROB_SHIFT)) + MIN_PROB;
                        val = 2;
                        if (c < v) {
                            u = v;
                            v = 0;
                            val = 3;
                        }
                    }
                }
                if (allowUpdate) {
                    cdf[o] = val > 0 ? c0 + (32768 - c0 >> rate) : c0 - (c0 >> rate);
                    cdf[o + 1] = val > 1 ? c1 + (32768 - c1 >> rate) : c1 - (c1 >> rate);
                    cdf[o + 2] = val > 2 ? c2 + (32768 - c2 >> rate) : c2 - (c2 >> rate);
                    if (count < 32) cdf[o + 3] = count + 1;
                }
                // norm()
                u -= v;
                const d = Math.clz32(u) - 16;
                dif = dif - (v << 16) << d;
                rng = u << d;
                cnt -= d;
                if (cnt < 0 && cnt + d >= 0) {
                    this.dif = dif;
                    this.cnt = cnt;
                    this.refill();
                    dif = this.dif;
                    cnt = this.cnt;
                }

                // 3: the token is higher, which up to four more symbols tell
                tok += val;
                if (val < 3 || tok === 15) break;
                if (tok === 3) {
                    const m = near & 63;
                    o = hiCdf + (28 << (p >> 20 & 1)) + (m > 12 ? 24 : m + 1 >> 1 << 2);
                }
            }
            if (tok) {
                levels[lv] = tok < 3 ? tok * 0x41 : tok + (3 << 6);
                cf[p & 0x3ff] = tok << 11 | rc;
                rc = p & 0x3ff;
            }
        }
        this.dif = dif;
        this.rng = rng;
        this.cnt = cnt;
        return rc;
    }

    /**
     * the signs (and the rest of large values) of the coefficients coefTokens() left in cf, from the one at rc on: puts
     * their dequantized values there, clears their levels and returns the sum of their tokens
     */
    coefSigns(cf: Int32Array, rc: number, levels: Uint8Array, dq: number, qm: Uint8Array | null, dqShift: number, cfMax: number): number {
        let sum = 0;
        let dif = this.dif, rng = this.rng, cnt = this.cnt;
        while (rc) {
            // bool(), without a branch on the sign, which can't be predicted: 0 if it's positive, otherwise -1
            const v = (rng >> 8 << 7) + MIN_PROB;
            const sign = (dif >>> 16) - v >> 31;
            dif -= v << 16 & ~sign;
            rng = v + (rng - 2 * v & ~sign);
            const n = Math.clz32(rng) - 16;
            dif <<= n;
            rng <<= n;
            cnt -= n;
            if (cnt < 0 && cnt + n >= 0) {
                this.dif = dif;
                this.cnt = cnt;
                this.refill();
                dif = this.dif;
                cnt = this.cnt;
            }

            const entry = cf[rc];
            let tok = entry >> 11, d = qm ? (dq * qm[rc] + 16) >> 5 : dq;
            if (tok === 15) {
                this.dif = dif;
                this.rng = rng;
                this.cnt = cnt;
                tok = this.golomb() + 15 & 0xfffff;
                dif = this.dif;
                rng = this.rng;
                cnt = this.cnt;
                d = Math.min((d * tok & 0xffffff) >> dqShift, cfMax - sign);
            } else {
                d = (d * tok) >> dqShift;
                if (qm) d = Math.min(d, cfMax - sign);
            }
            sum += tok;
            cf[rc] = (d ^ sign) - sign;
            levels[rc] = 0;
            rc = entry & 0x3ff;
        }
        this.dif = dif;
        this.rng = rng;
        this.cnt = cnt;
        return sum;
    }

    /** Exp-Golomb coded value */
    golomb(): number {
        let len = 0;
        while (!this.bool() && len < 32) len++;
        let v = 1;
        while (len--) v = v * 2 + this.bool();
        return v - 1;
    }

    /** dav1d_msac_decode_subexp: a value near ref in 0..n-1 */
    subexp(ref: number, n: number, k: number): number {
        let a = 0;
        if (this.bool()) {
            if (this.bool()) k += this.bool() + 1;
            a = 1 << k;
        }
        const v = this.bools(k) + a;
        return ref * 2 <= n ? inverseRecenter(ref, v) : n - 1 - inverseRecenter(n - 1 - ref, v);
    }

    /** whether more symbols were read than the data has (with some slack, like dav1d's check) */
    get overread(): boolean {
        return this.cnt <= -15;
    }
}

function inverseRecenter(r: number, v: number): number {
    if (v > r << 1) return v;
    return v & 1 ? r - (v + 1 >> 1) : r + (v >> 1);
}
