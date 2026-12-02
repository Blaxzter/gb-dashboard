import { describe, it, expect } from 'vitest';
import { pageCoveredInk } from '@/assets/js/coveredInk';

// Die Operator-Ids aus pdf.js 2.9 (wie in printPdfCheck.js).
const OPS = {
    setLineWidth: 2,
    setGState: 9,
    save: 10,
    restore: 11,
    transform: 12,
    moveTo: 13,
    lineTo: 14,
    curveTo: 15,
    curveTo2: 16,
    curveTo3: 17,
    closePath: 18,
    rectangle: 19,
    stroke: 20,
    closeStroke: 21,
    fill: 22,
    eoFill: 23,
    fillStroke: 24,
    eoFillStroke: 25,
    closeFillStroke: 26,
    closeEOFillStroke: 27,
    endPath: 28,
    clip: 29,
    eoClip: 30,
    setFillColorN: 55,
    setFillRGBColor: 59,
    paintFormXObjectBegin: 74,
    paintFormXObjectEnd: 75,
    constructPath: 91,
};
const H = 481.89;

// Seite aus einer Liste [fn, args]. y in PDF-Koordinaten (von unten).
function fakePage(list) {
    return {
        getViewport: () => ({ width: 311.81, height: H }),
        getOperatorList: async () => ({
            fnArray: list.map(([fn]) => fn),
            argsArray: list.map(([, args]) => args ?? null),
        }),
    };
}
const line = (x0, y0, x1, y1) => [
    OPS.constructPath,
    [
        [OPS.moveTo, OPS.lineTo],
        [x0, y0, x1, y1],
    ],
];
const rect = (x, y, w, h) => [OPS.constructPath, [[OPS.rectangle], [x, y, w, h]]];
const white = [OPS.setFillRGBColor, [255, 255, 255]];
const black = [OPS.setFillRGBColor, [0, 0, 0]];

// Strich am Systemanfang wie in Lied 164: x 28,43, 0,48 pt stark.
const startLine = [[OPS.setLineWidth, [0.48]], line(28.43, 400, 28.43, 415), [OPS.stroke]];

describe('pageCoveredInk', () => {
    it('meldet einen Strich, den ein später gemalter weißer Kasten halb abdeckt', async () => {
        const hits = await pageCoveredInk(
            fakePage([...startLine, white, rect(0, 0, 28.39, H), [OPS.fill]]),
            OPS,
        );
        expect(hits).toHaveLength(1);
        expect(hits[0].kind).toBe('line');
        expect(hits[0].visible).toBeCloseTo(0.28, 2);
        expect(hits[0].length).toBeCloseTo(15, 1);
    });

    it('still, wenn der weiße Kasten VOR dem Strich gemalt wird (Hintergrund)', async () => {
        const hits = await pageCoveredInk(
            fakePage([white, rect(0, 0, 28.39, H), [OPS.fill], ...startLine]),
            OPS,
        );
        expect(hits).toHaveLength(0);
    });

    it('still, wenn der Kasten nur das stumpfe Ende einer Notenlinie streift', async () => {
        const hits = await pageCoveredInk(
            fakePage([
                [OPS.setLineWidth, [0.48]],
                line(28.31, 400, 269.27, 400),
                [OPS.stroke],
                white,
                rect(0, 0, 28.39, H),
                [OPS.fill],
            ]),
            OPS,
        );
        expect(hits).toHaveLength(0);
    });

    it('still, wenn der Kasten außerhalb seines Clips liegt', async () => {
        const hits = await pageCoveredInk(
            fakePage([
                ...startLine,
                [OPS.save],
                rect(100, 0, 50, H),
                [OPS.clip],
                [OPS.endPath],
                white,
                rect(0, 0, 28.39, H),
                [OPS.fill],
                [OPS.restore],
            ]),
            OPS,
        );
        expect(hits).toHaveLength(0);
    });

    it('meldet eine übermalte dunkle Form', async () => {
        const hits = await pageCoveredInk(
            fakePage([
                black,
                rect(169, 408, 1.5, 4.5),
                [OPS.fill],
                white,
                rect(167, 403, 3.7, 11.3),
                [OPS.fill],
            ]),
            OPS,
        );
        expect(hits).toHaveLength(1);
        expect(hits[0].kind).toBe('fill');
    });
});
