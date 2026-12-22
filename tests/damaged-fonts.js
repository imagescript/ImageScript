const fs = require('fs');
const os = require('os');
const path = require('path');
const child_process = require('child_process');

const panic = message => {
    console.error(message);
    process.exit(1);
};

// Damaged fonts end with a plain Error (or render), never an internal TypeError or RangeError, a hang or a process abort,
// both through Image.renderText() and through an SVG's @font-face (an untrusted SVG brings its own font)

const fonts = './tests/fonts/';
// a copy of a font with some bytes changed

// the offset of a table of the font in its file
const tableOffset = (data, tag) => {
    for (let i = 0, count = data.readUInt16BE(4); i < count; i++) if (data.toString('latin1', 12 + i * 16, 16 + i * 16) === tag) return data.readUInt32BE(20 + i * 16);
    panic(`no ${tag} table`);
};
// a count (a 32-bit number) at `offset` of a table, changed to `value`
const withCount = (name, tag, offset, value) => {
    const data = Buffer.from(fs.readFileSync(fonts + name));
    data.writeUInt32BE(value, tableOffset(data, tag) + offset);
    return data;
};
// the first cmap subtable of format 14 (variation sequences), as an offset in the cmap table
const cmap14 = name => {
    const data = fs.readFileSync(fonts + name), cmap = tableOffset(data, 'cmap');
    for (let i = 0, count = data.readUInt16BE(cmap + 2); i < count; i++) {
        const subtable = data.readUInt32BE(cmap + 4 + i * 8 + 4);
        if (data.readUInt16BE(cmap + subtable) === 14) return subtable;
    }
    panic(`${name} has no cmap format 14`);
};

const cases = {
    // a CFF DICT whose real number has no 0xf terminator before the end of the dict: the number's loop read past the end
    // and appended '0' forever until V8 aborted the process (a 2 KB font, through renderText and an @font-face alike)
    'cff real number without a terminator': fs.readFileSync(fonts + 'damaged/cff-real-operand.bin'),
    // a 1.5 KB font with a cmap format 12 subtable that claims 0xffffffff groups: the binary search over them, with a
    // middle that went negative, ended in an endless loop
    'cmap format 12 with a huge group count': fs.readFileSync(fonts + 'damaged cmap format 12.ttf'),
    'cmap format 14 with a huge record count': withCount('font features.ttf', 'cmap', cmap14('font features.ttf') + 6, 0xffffffff),
    // the counts of the COLRv1 base glyph list (at the offset the table's header gives, 14) and clip list (22) and of the
    // cmap format 14 records are 32-bit numbers: the searches over them ended in an endless loop, or ran past the font
    'colr base glyph list with a huge count': (() => {
        const data = Buffer.from(fs.readFileSync(fonts + 'noto colrv1 subset.ttf')), colr = tableOffset(data, 'COLR');
        data.writeUInt32BE(0xffffffff, colr + data.readUInt32BE(colr + 14));
        return data;
    })(),
    'colr clip list with a huge count': (() => {
        const data = Buffer.from(fs.readFileSync(fonts + 'noto colrv1 subset.ttf')), colr = tableOffset(data, 'COLR');
        data.writeUInt32BE(0x80000001, colr + data.readUInt32BE(colr + 22) + 1);
        return data;
    })()
};

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'damaged-fonts-'));
try {
    // the runtime running this script: node, deno or bun
    const [command, ...flags] = typeof Deno !== 'undefined' ? [process.execPath, 'run', '-A'] : [process.execPath];
    for (const [name, font] of Object.entries(cases)) {
        const file = path.join(directory, 'font');
        fs.writeFileSync(file, font);
        for (const via of ['text', 'svg']) {
            let result;
            try {
                result = child_process.execFileSync(command, [...flags, './tests/util/damaged-font.js', file, via], {timeout: 20000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
            } catch (error) {
                result = error.signal === 'SIGTERM' ? 'hung for 20 s' : `crashed (${error.signal || `exit ${error.status}`})`;
            }
            if (result !== 'ok') panic(`${name}, rendered as ${via}: ${result}`);
        }
    }
} finally {
    fs.rmSync(directory, {recursive: true, force: true});
}
