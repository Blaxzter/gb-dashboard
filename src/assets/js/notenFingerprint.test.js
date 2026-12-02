import { describe, it, expect } from 'vitest';
import {
    barsOnStaves,
    diffBars,
    hasBarLines,
    isMusicGlyphString,
    splitStackedPlacement,
} from '@/assets/js/notenFingerprint';

// U+E000..U+F8FF = Private Use Area (dort liegt der Notensatz-Font). Wir
// erzeugen die Glyphen über Codepoints, um keine unsichtbaren PUA-Zeichen im
// Quelltext zu haben.
const glyph = (cp) => String.fromCodePoint(cp);
const G1 = glyph(0xe000);
const G2 = glyph(0xf123);

describe('isMusicGlyphString', () => {
    it('true wenn alle Zeichen im Private-Use-Bereich liegen', () => {
        expect(isMusicGlyphString(G1 + G2)).toBe(true);
    });
    it('ignoriert Whitespace zwischen den Glyphen', () => {
        expect(isMusicGlyphString(G1 + ' ' + G2)).toBe(true);
    });
    it('false bei normalem Text oder Mischung mit Nicht-PUA', () => {
        expect(isMusicGlyphString('abc')).toBe(false);
        expect(isMusicGlyphString(G1 + 'x')).toBe(false);
    });
    it('false bei leer oder nur Whitespace', () => {
        expect(isMusicGlyphString('')).toBe(false);
        expect(isMusicGlyphString('   ')).toBe(false);
        expect(isMusicGlyphString(null)).toBe(false);
    });
});

describe('splitStackedPlacement', () => {
    // Fingerabdruck-Seite aus n verschiedenen Glyphen an festen Positionen.
    const fpPage = (n, base = 0xe100, x0 = 40) => {
        const chars = Array.from({ length: n }, (_, i) => glyph(base + i));
        return {
            seq: chars.join(''),
            x: chars.map((_, i) => x0 + i * 10),
            y: chars.map((_, i) => 50 + (i % 5) * 4),
        };
    };
    // Platzierung so, wie die Druck-PDF sie liefert: ein Item je Glyphe,
    // gegenüber der DB-Datei um (dx, dy) verschoben.
    const layer = (fp, dx = 0, dy = -14) =>
        [...fp.seq].map((ch, i) => ({ ch, x: fp.x[i] + dx, yTop: fp.y[i] + dy }));
    const placementOf = (...layers) => {
        const glyphs = layers.flat();
        return {
            font: 'f1',
            page: 81,
            seq: glyphs.map((g) => g.ch).join(''),
            items: glyphs.map((g, off) => ({ off, x: g.x, yTop: g.yTop })),
        };
    };
    const dbFile = fpPage(44);
    const cands = [{ lied: { id: 1137 }, fpPage: dbFile }];

    it('erkennt dieselbe Datei zweimal deckungsgleich (Seite 81, Lied 259)', () => {
        const layers = splitStackedPlacement(placementOf(layer(dbFile), layer(dbFile)), cands);
        expect(layers).toHaveLength(2);
        for (const l of layers) {
            expect(l.best.match).toBe('exact');
            expect(l.best.residual).toBeLessThan(0.01);
            expect(l.placement.seq).toBe(dbFile.seq);
        }
    });

    it('trennt einen alten Export unter der aktuellen Datei ab', () => {
        const alt = fpPage(30, 0xe300);
        const layers = splitStackedPlacement(placementOf(layer(alt), layer(dbFile)), cands);
        expect(layers).toHaveLength(2);
        expect(layers[0].best).toBe(null);
        expect(layers[0].placement.seq).toBe(alt.seq);
        expect(layers[1].best.match).toBe('exact');
    });

    it('liefert null, wenn nichts zu einer Datei passt', () => {
        const fremd = placementOf(layer(fpPage(60, 0xe500)));
        expect(splitStackedPlacement(fremd, cands)).toBe(null);
    });
});

describe('Taktstriche', () => {
    // Zwei Systeme wie bei Lied 65 (Systemhöhe 15.24 pt, 42.48 … 283.44 breit).
    const staves = [
        { top: 93, bottom: 108.24, x0: 42.48, x1: 283.44 },
        { top: 137.4, bottom: 152.64, x0: 42.48, x1: 283.44 },
    ];
    const v = (x, y0, y1) => ({ x, y0, y1 });

    it('erkennt Striche von der obersten bis zur untersten Linie, keine Hälse', () => {
        const bars = barsOnStaves(
            [
                v(42.6, 93, 108.24), // Systemanfang
                v(158.28, 93.1, 108.2), // Taktstrich (Rundung)
                v(120, 97, 108.24), // Hals: endet unten, beginnt aber nicht oben
                v(130, 85, 99), // Hals über dem System
                v(400, 93, 108.24), // neben dem System (fremder Rahmen)
                v(91.32, 137.4, 152.64),
            ],
            staves,
        );
        expect(bars).toEqual([
            { x: 42.6, top: 93, bottom: 108.24 },
            { x: 158.28, top: 93, bottom: 108.24 },
            { x: 91.32, top: 137.4, bottom: 152.64 },
        ]);
    });

    it('ein Strich über zwei Systeme hinweg (Akkolade) zählt einmal', () => {
        expect(barsOnStaves([v(42.6, 93, 152.64)], staves)).toEqual([
            { x: 42.6, top: 93, bottom: 152.64 },
        ]);
    });

    it('Lied 65: alter Export mit Taktstrichen am Zeilenumbruch', () => {
        // DB-Datei: System 1 endet offen, System 2 beginnt offen.
        const fpBars = [
            [42.6, 93, 108.24],
            [158.28, 93, 108.24],
            [91.32, 137.4, 152.64],
        ];
        // Druck: um (0, 14.17) platziert, Hälse/Striche um 0.5 pt gerückt, dazu
        // Schlussstrich in System 1 und Anfangsstrich in System 2.
        const dy = 14.17;
        const print = barsOnStaves(
            [
                v(42.6, 93 + dy, 108.24 + dy),
                v(158.78, 93 + dy, 108.24 + dy),
                v(283.2, 93 + dy, 108.24 + dy),
                v(42.6, 137.4 + dy, 152.64 + dy),
                v(91.8, 137.4 + dy, 152.64 + dy),
            ],
            staves,
            0,
            dy,
        );
        const { extra, missing } = diffBars(print, fpBars, 0, dy);
        expect(missing).toEqual([]);
        expect(extra.map((b) => [b.x, Math.round(b.top * 100) / 100])).toEqual([
            [283.2, 93],
            [42.6, 137.4],
        ]);
    });

    it('meldet fehlende Striche', () => {
        const { extra, missing } = diffBars([], [[158.28, 93, 108.24]], 0, 0);
        expect(extra).toEqual([]);
        expect(missing).toEqual([{ x: 158.28, top: 93, bottom: 108.24 }]);
    });

    it('hasBarLines verlangt bars und Systembreite auf jeder Seite', () => {
        expect(hasBarLines({ pages: [{ staves: [[1, 2, 3, 4]], bars: [] }] })).toBe(true);
        expect(hasBarLines({ pages: [{ staves: [[1, 2]], bars: [] }] })).toBe(false);
        expect(hasBarLines({ pages: [{ staves: [[1, 2, 3, 4]] }] })).toBe(false);
    });
});
