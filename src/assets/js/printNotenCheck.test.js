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
