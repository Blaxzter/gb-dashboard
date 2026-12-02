import { describe, it, expect } from 'vitest';
import {
    barsOnStaves,
    diffBars,
    diffShapes,
    hasBarLines,
    hasShapes,
    isMusicGlyphString,
    pageLineSegments,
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

describe('Gefüllte Formen', () => {
    // pdf.js-Operator-Ids (2.9), wie in printPdfCheck.js.
    const OPS = {
        save: 10,
        restore: 11,
        transform: 12,
        moveTo: 13,
        lineTo: 14,
        curveTo: 15,
        closePath: 18,
        rectangle: 19,
        stroke: 20,
        fill: 22,
        eoFill: 23,
        endPath: 28,
        clip: 29,
        constructPath: 91,
    };
    const pageOf = (ops) => ({
        getViewport: () => ({ width: 300, height: 400 }),
        getOperatorList: async () => ({
            fnArray: ops.map((o) => o[0]),
            argsArray: ops.map((o) => o[1] ?? null),
        }),
    });
    const path = (ops, coords) => [OPS.constructPath, [ops, coords]];

    it('sammelt nur gefüllte Pfade, normalisiert den Rückweg zum Anfang', async () => {
        const { moveTo: m, lineTo: l, closePath: h, rectangle: re } = OPS;
        const page = pageOf([
            // Dreieck, Finale-Art: zurück zum Anfang, dann schließen -> 3 Punkte
            path([m, l, l, l, h], [0, 0, 10, 0, 10, 10, 0, 0]),
            [OPS.fill],
            // Kontur: keine Form
            path([m, l], [0, 0, 100, 0]),
            [OPS.stroke],
            // Clip-Rahmen (InDesign): keine Form
            path([re], [0, 0, 300, 400]),
            [OPS.clip],
            [OPS.endPath],
            // Rechteck, verschoben gezeichnet
            [OPS.transform, [1, 0, 0, 1, 50, 100]],
            path([re], [0, 0, 20, 2]),
            [OPS.eoFill],
        ]);
        const { shapes } = await pageLineSegments(page, OPS);
        expect(shapes).toEqual([
            { x0: 0, y0: 390, x1: 10, y1: 400, n: 3, area: 50 },
            { x0: 50, y0: 298, x1: 70, y1: 300, n: 4, area: 40 },
        ]);
    });

    // Eine Wortgruppe, ein Bogen, ein Silbenstrich – in DB-Koordinaten.
    const WORT = [60, 200, 120, 210, 300, 80.5];
    const BOGEN = [130, 180, 160, 186, 9, 14.2];
    const STRICH = [170, 205, 172.5, 205.6, 4, 1.5];
    const DB = [WORT, BOGEN, STRICH];
    const obj = ([x0, y0, x1, y1, n, area], dx = 0, dy = 0) => ({
        x0: x0 + dx,
        y0: y0 + dy,
        x1: x1 + dx,
        y1: y1 + dy,
        n,
        area,
    });

    it('still, wenn der Druck dieselben Formen trägt (verschoben platziert)', () => {
        const print = DB.map((s) => obj(s, 14, -14));
        expect(diffShapes(print, DB, 14, -14)).toEqual({ extra: [], missing: [] });
    });

    it('still bei neu geschriebenen Pfaden (ein Punkt weniger) und verschobenen Silben', () => {
        const print = [
            { ...obj(WORT), x0: 65, x1: 125 }, // Silbe um 5 pt gerückt
            { ...obj(BOGEN), n: 8 }, // InDesign: Rückweg zum Anfang weggelassen
            obj(STRICH),
        ];
        expect(diffShapes(print, DB, 0, 0)).toEqual({ extra: [], missing: [] });
    });

    it('meldet ein anderes Wort und einen fehlenden Bogen', () => {
        // „wohlerhalten" statt „wohlbehalten": andere Punktzahl, andere Fläche.
        const anders = { ...obj(WORT), n: 297, area: 66.4 };
        const { extra, missing } = diffShapes([anders, obj(STRICH)], DB, 0, 0);
        expect(missing.map((s) => s.n)).toEqual([300, 9]);
        expect(extra.map((s) => s.n)).toEqual([297]);
    });

    it('ignoriert Formen außerhalb des Notensatzes (Seitenlayout)', () => {
        const print = [...DB.map((s) => obj(s)), obj([10, 500, 290, 520, 40, 900])];
        expect(diffShapes(print, DB, 0, 0)).toEqual({ extra: [], missing: [] });
    });

    it('hasShapes verlangt shapes auf jeder Seite', () => {
        expect(hasShapes({ pages: [{ shapes: [] }] })).toBe(true);
        expect(hasShapes({ pages: [{ shapes: [] }, {}] })).toBe(false);
    });
});
