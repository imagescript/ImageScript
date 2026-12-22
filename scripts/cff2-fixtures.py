# Writes the CFF2 fonts of tests/fonts, and HarfBuzz's view of their outlines and advances at a few places of their axes
# to tests/fonts/cff2-outlines.json, which tests/cff2.js compares with:
# - "cff2 features.otf", built here, has what the released fonts rarely use: two private dicts chosen by an FDSelect of
#   format 4, one with a vsindex of its own, a charstring selecting another vsindex, blends inside of subroutines
#   (global and local), before hint operators and several in one operand list, and an HVAR table
# - "serif cff2 subset.otf": a few letters of Source Serif 4 Variable (weight and optical size axes), renamed because
#   'Source' is a reserved font name (see OFL-SourceSerif4.md)
# and to tests/fonts/damaged, for tests/damaged-fonts.js, a CFF and a CFF2 font whose .notdef calls subroutines that call
# each other 40 times, 8 levels deep (cff-subr-calls.bin, cff2-subr-calls.bin).
# Needs fontTools and uharfbuzz, and SourceSerif4Variable-Roman.otf of
# https://github.com/adobe-fonts/source-serif/tree/release/VAR: python3 scripts/cff2-fixtures.py <font>
import json, os, sys
import uharfbuzz as hb
from fontTools import subset
from fontTools.cffLib import FDSelect, SubrsIndex, VarStoreData
from fontTools.fontBuilder import FontBuilder
from fontTools.misc.psCharStrings import T2CharString
from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables import otTables as ot
from fontTools.varLib import builder

fonts = os.path.join(os.path.dirname(__file__), '..', 'tests', 'fonts')
FEATURES, SERIF = 'cff2 features.otf', 'serif cff2 subset.otf'


def features(file):
    # wght 100-400-900, wdth 50-100-100
    axes = ['wght', 'wdth']
    bold, light, narrow = {'wght': (0, 1, 1)}, {'wght': (-1, -1, 0)}, {'wdth': (-1, -1, 0)}
    both = {'wght': (0, 1, 1), 'wdth': (-1, -1, 0)}
    regions = builder.buildVarRegionList([bold, light, narrow, both], axes)
    # vsindex 0: bold, vsindex 1: light, bold and narrow, vsindex 2: narrow and both
    data = [builder.buildVarData(r, None, optimize=False) for r in ([0], [1, 0, 2], [2, 3])]

    order = ['.notdef', 'one', 'two', 'three', 'four']
    # (subroutine numbers are biased by 107)
    programs = {
        '.notdef': [50, 0, 'rmoveto', 400, 'hlineto', 700, 'vlineto', -400, 'hlineto'],
        # the dict's vsindex 0: one region
        'one': [100, 40, 1, 'blend', 0, 'rmoveto', 200, 90, 1, 'blend', 'hlineto', 600, 'vlineto', -200, -90, 1, 'blend', 'hlineto'],
        # a vsindex of its own, two values in one blend, hints before the outline
        'two': [2, 'vsindex', 0, 50, 5, 6, 7, 8, 2, 'blend', 'hstemhm', 10, 60, 'hintmask', b'\xc0',
                120, 30, -20, 15, -40, 25, 2, 'blend', 'rmoveto', -107, 'callgsubr', -300, 'vlineto'],
        # the second dict's vsindex 1: three regions; blends in a local subroutine that leaves its values on the stack
        'three': [80, -10, 20, -30, 1, 'blend', 0, 'rmoveto', -107, 'callsubr', 'rrcurveto', -106, 'callsubr', 'hlineto'],
        # fractional values and deltas, flex
        'four': [60.5, 0.25, -0.75, 12.5, 1, 'blend', 100, 'rmoveto', 50, 0, 50, 20, 50, 0, 50, 0, 50, -20, 50, 0, 50, 'flex',
                 200, 10, 30, -50, 1, 'blend', 'vlineto', -300, 'hlineto'],
    }
    fb = FontBuilder(1000, isTTF=False)
    fb.setupGlyphOrder(order)
    fb.setupCharacterMap({0x41 + i: name for i, name in enumerate(order[1:])})
    fb.setupHorizontalMetrics({name: (600, 0) for name in order})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({'familyName': 'CFF2 Features', 'styleName': 'Regular'})
    fb.setupOS2()
    fb.setupPost(keepGlyphNames=False)
    fb.setupFvar([('wght', 100, 400, 900, 'Weight'), ('wdth', 50, 100, 100, 'Width')], [])
    fb.setupCFF2({name: T2CharString(program=p) for name, p in programs.items()}, [{}, {}])
    cff = fb.font['CFF2'].cff
    top = cff.topDictIndex[0]
    store = ot.VarStore()
    store.Format, store.VarRegionList, store.VarData, store.VarDataCount = 1, regions, data, len(data)
    top.VarStore = VarStoreData(otVarStore=store)
    cff.GlobalSubrs.append(T2CharString(program=[150, 40, 60, 1, 'blend', 0, 100, 100, 100, -25, 5, 1, 'blend', 80, 'rrcurveto']))
    for fd in top.FDArray: fd.Private.vstore = top.VarStore
    second = top.FDArray[1].Private
    second.vsindex = 1
    second.Subrs = SubrsIndex(isCFF2=True)
    second.Subrs.append(T2CharString(program=[90, 0, 60, 40, 70, 100, 1, 2, 3, 4, 5, 6, 7, 8, 9, 3, 'blend']))
    second.Subrs.append(T2CharString(program=[-150, 5, -60, 25, 1, 'blend']))
    top.FDSelect = select = FDSelect(format=4)
    select.gidArray = [0, 0, 0, 1, 1]
    for name, fd in zip(order, select.gidArray):
        c = top.CharStrings[name]
        c.private, c.fdSelectIndex = top.FDArray[fd].Private, fd
        c.globalSubrs = cff.GlobalSubrs
    # advances
    hvar = fb.font['HVAR'] = newTable('HVAR')
    hvar.table = table = ot.HVAR()
    table.Version = 0x00010000
    table.LsbMap = table.RsbMap = table.AdvWidthMap = None
    items = builder.buildVarData([0, 1, 2], [[0, 0, 0], [90, -40, -200], [60, -20, -100], [120, 10, -150], [0, 5, 0]], optimize=False)
    table.VarStore = builder.buildVarStore(builder.buildVarRegionList([bold, light, narrow], axes), [items])
    fb.font.recalcTimestamp = False
    fb.font['head'].created = fb.font['head'].modified = 0
    fb.save(file)


def serif(source, file):
    options = subset.Options(layout_features=['kern'], name_IDs=[1, 2], notdef_outline=True, hinting=False, desubroutinize=False)
    font = TTFont(source, recalcTimestamp=False)
    subsetter = subset.Subsetter(options)
    subsetter.populate(text='Hamburg')
    subsetter.subset(font)
    for record in font['name'].names:
        if record.nameID in (1, 2): record.string = 'CFF2 Serif Subset' if record.nameID == 1 else 'Regular'
    for tag in ('STAT', 'DSIG'):
        if tag in font: del font[tag]
    font.save(file)


def subr_calls(file, version):
    fb = FontBuilder(1000, isTTF=False)
    fb.setupGlyphOrder(['.notdef'])
    fb.setupCharacterMap({})
    fb.setupHorizontalMetrics({'.notdef': (600, 0)})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({'familyName': 'Damaged', 'styleName': 'Regular'})
    fb.setupOS2()
    fb.setupPost()
    end = ['endchar'] if version == 1 else []
    notdef = {'.notdef': T2CharString(program=[0, 0, 'rmoveto', 10, 'hlineto', *end])}
    if version == 1: fb.setupCFF('Damaged', {}, notdef, {})
    else: fb.setupCFF2(notdef)
    fb.font.recalcTimestamp = fb.font.recalcBBoxes = False
    fb.font['head'].created = fb.font['head'].modified = 0
    # (the calls are added when nothing measures the glyph anymore)
    cff = fb.font['CFF ' if version == 1 else 'CFF2'].cff
    back = ['return'] if version == 1 else []
    for level in range(8): cff.GlobalSubrs.append(T2CharString(program=[level + 1 - 107, 'callgsubr'] * 40 + back))
    cff.GlobalSubrs.append(T2CharString(program=[1, 'hlineto', *back]))
    cff.topDictIndex[0].CharStrings['.notdef'].program = [0, 0, 'rmoveto', -107, 'callgsubr', *end]
    fb.save(file)


def outlines(file, places):
    face = hb.Face(hb.Blob.from_file_path(file))
    result = []
    for place in places:
        font = hb.Font(face)
        font.set_variations(place)
        funcs, path = hb.DrawFuncs(), []
        put = lambda op: lambda *a: path.append([op, *[round(v, 2) for v in a[:-1]]])
        funcs.set_move_to_func(put('M'))
        funcs.set_line_to_func(put('L'))
        funcs.set_cubic_to_func(put('C'))
        funcs.set_close_path_func(put('Z'))
        glyphs = []
        for g in range(face.glyph_count):
            path.clear()
            font.draw_glyph(g, funcs)
            glyphs.append({'advance': font.get_glyph_h_advance(g), 'path': list(path)})
        result.append({'variations': place, 'glyphs': glyphs})
    return result


features(os.path.join(fonts, FEATURES))
serif(sys.argv[1], os.path.join(fonts, SERIF))
for version, name in [(1, 'cff-subr-calls.bin'), (2, 'cff2-subr-calls.bin')]: subr_calls(os.path.join(fonts, 'damaged', name), version)
expected = {
    FEATURES: outlines(os.path.join(fonts, FEATURES), [{}, {'wght': 900}, {'wght': 650, 'wdth': 75}, {'wght': 100, 'wdth': 50}, {'wght': 250}]),
    SERIF: outlines(os.path.join(fonts, SERIF), [{}, {'wght': 900, 'opsz': 60}, {'wght': 300, 'opsz': 12}]),
}
with open(os.path.join(fonts, 'cff2-outlines.json'), 'w') as f:
    json.dump(expected, f, separators=(',', ':'))
for name in expected: print(name, os.path.getsize(os.path.join(fonts, name)), [g['advance'] for g in expected[name][1]['glyphs']])
