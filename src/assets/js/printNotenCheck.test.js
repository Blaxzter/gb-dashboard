import { describe, it, expect } from 'vitest';
import { checkPrintNotensatz } from '@/assets/js/printNotenCheck';

// Ein Notensatz aus 10 verschiedenen Glyphen auf einem System.
const chars = Array.from({ length: 10 }, (_, i) => String.fromCodePoint(0xe100 + i));
const STAFF = [93, 108.24, 42.48, 283.44];

function fingerprint(bars) {
    return {
        v: 1,
        file: 'file-1',
        pages: [
            {
                seq: chars.join(''),
                x: chars.map((_, i) => 50 + i * 20),
                y: chars.map(() => 100),
                staves: [STAFF],
                ...(bars ? { bars } : {}),
            },
        ],
    };
}

// Druck: dieselben Glyphen, um (dx, dy) verschoben, plus senkrechte Linien.
function extracted(vlines, dx = 10, dy = 20) {
    const placement = {
        font: 'f1',
        page: 7,
        seq: chars.join(''),
        items: chars.map((_, i) => ({ off: i, x: 50 + i * 20 + dx, yTop: 100 + dy })),
        vlines: vlines?.map(([x, y0, y1]) => ({ x: x + dx, y0: y0 + dy, y1: y1 + dy })),
    };
    return { songs: [{ nummer: '65', liedId: 1, placements: [placement] }] };
}

const lied = {
    id: 1,
    liednummer2026: '65',
    titel: 'Der Herr, der uns berufen hat',
    notentext: 'file-1',
};
const DB_BARS = [
    [42.6, 93, 108.24],
    [158.28, 93, 108.24],
];

async function run(fp, ex) {
    return checkPrintNotensatz(ex, [lied], { loadFingerprint: async () => fp });
}

describe('checkPrintNotensatz – Taktstriche', () => {
    it('meldet einen Taktstrich, den nur der Druck hat', async () => {
        const res = await run(
            fingerprint(DB_BARS),
            extracted([
                [42.6, 93, 108.24],
                [158.28, 93, 108.24],
                [283.2, 93, 108.24],
            ]),
        );
        expect(res.barlines).toHaveLength(1);
        expect(res.barlines[0].detail).toContain('1 Taktstrich zu viel');
        expect(res.barlines[0].locs).toHaveLength(1);
        expect(res.drift).toHaveLength(0);
    });

    it('still, wenn alle Taktstriche stimmen', async () => {
        const res = await run(
            fingerprint(DB_BARS),
            extracted([
                [42.6, 93, 108.24],
                [158.6, 93, 108.24], // 0.3 pt gerückt: derselbe Strich
            ]),
        );
        expect(res.barlines).toHaveLength(0);
    });

    it('prüft nicht, wenn der Fingerabdruck noch keine Taktstriche kennt', async () => {
        const res = await run(fingerprint(null), extracted([[283.2, 93, 108.24]]));
        expect(res.barlines).toHaveLength(0);
    });
});

describe('checkPrintNotensatz – Liedtext und Bögen (gefüllte Formen)', () => {
    const WORT = [60, 120, 120, 130, 300, 80.5];
    const BOGEN = [130, 85, 160, 91, 9, 14.2];
    const fpWith = (shapes, pages = 1) => {
        const fp = fingerprint(DB_BARS);
        fp.pages[0].shapes = shapes;
        // Zweite Datei-Seite: eine eigene Notenfolge (die Glyphen rückwärts).
        if (pages > 1)
            fp.pages.push({ ...fp.pages[0], seq: [...chars].reverse().join(''), shapes });
        return fp;
    };
    const withShapes = (ex, shapes, dx = 10, dy = 20) => {
        for (const pl of ex.songs[0].placements)
            pl.shapes = shapes.map(([x0, y0, x1, y1, n, area]) => ({
                x0: x0 + dx,
                y0: y0 + dy,
                x1: x1 + dx,
                y1: y1 + dy,
                n,
                area,
            }));
        return ex;
    };
    const BARS = [
        [42.6, 93, 108.24],
        [158.28, 93, 108.24],
    ];

    it('meldet ein anderes Wort unter den Noten', async () => {
        const anders = [60, 120, 120, 130, 297, 66.4];
        const res = await run(fpWith([WORT, BOGEN]), withShapes(extracted(BARS), [anders, BOGEN]));
        expect(res.shapes).toHaveLength(1);
        expect(res.shapes[0].locs).toHaveLength(2); // DB-Wort + Druck-Wort
        expect(res.shapes[0].originalPage).toBe(1);
        expect(res.barlines).toHaveLength(0);
    });

    it('still, wenn Liedtext und Bögen stimmen', async () => {
        const res = await run(fpWith([WORT, BOGEN]), withShapes(extracted(BARS), [WORT, BOGEN]));
        expect(res.shapes).toHaveLength(0);
    });

    it('prüft auch die zweite Seite eines zweiseitigen Notensatzes', async () => {
        const ex = extracted(BARS);
        const first = ex.songs[0].placements[0];
        // Seite 2 im Druck: Glyphen wie Datei-Seite 2, aber ohne den Bogen.
        const second = { ...first, page: 8, seq: [...chars].reverse().join('') };
        ex.songs[0].placements.push(second);
        withShapes(ex, [WORT, BOGEN]);
        second.shapes = second.shapes.slice(0, 1);
        const res = await run(fpWith([WORT, BOGEN], 2), ex);
        expect(res.shapes).toHaveLength(1);
        expect(res.shapes[0].loc.page).toBe(8);
        expect(res.shapes[0].originalPage).toBe(2);
    });
});
