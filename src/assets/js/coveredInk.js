// Verdeckte Druckfarbe: weiße Flächen, die im Satz NACH dem Notensatz gemalt
// werden und ihn teilweise überdecken.
//
// Anlass (Druck 2026-11-30, Lied 164): InDesign legt einen weißen Kasten über
// den linken Seitenrand (x 0–28,39 pt). Der Strich am Systemanfang sitzt mittig
// bei 28,43 pt und ist 0,48 pt stark – der Kasten deckt seine linke Hälfte ab,
// sichtbar bleiben 0,28 pt. Die Strichstärke im PDF stimmt, der Strich sieht
// trotzdem zu dünn aus; bei Lied 31 (Kasten bis 29,06 pt) fehlt er ganz.
//
// Gelesen wird der Operator-Strom in Malreihenfolge: Striche (mit Stärke) und
// dunkle Füllungen als Rahmen, dann jede weiße Rechteck-Füllung gegen alles,
// was vorher gemalt wurde. Ein weißer Hintergrund unter dem Satz wird zuerst
// gemalt und fällt damit nicht auf. Clip-Bereiche werden berücksichtigt (ein
// weißer Kasten außerhalb seines Clips verdeckt nichts), Text-Glyphen nicht
// (deren Lage steht nicht im Operator-Strom).

const IDENTITY = [1, 0, 0, 1, 0, 0];

function multiply(m, n) {
    return [
        m[0] * n[0] + m[2] * n[1],
        m[1] * n[0] + m[3] * n[1],
        m[0] * n[2] + m[2] * n[3],
        m[1] * n[2] + m[3] * n[3],
        m[0] * n[4] + m[2] * n[5] + m[4],
        m[1] * n[4] + m[3] * n[5] + m[5],
    ];
}

function apply(m, x, y) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

// Strichstärke im Seitenmaß (gleichmäßig skaliert angenommen).
function scaleOf(m) {
    return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
}

function intersect(a, b) {
    if (!a) return b;
    if (!b) return a;
    const r = {
        x0: Math.max(a.x0, b.x0),
        y0: Math.max(a.y0, b.y0),
        x1: Math.min(a.x1, b.x1),
        y1: Math.min(a.y1, b.y1),
    };
    return r.x0 < r.x1 && r.y0 < r.y1 ? r : null;
}

// Farbe [r, g, b] (0–255) aus setFillRGBColor – pdf.js 2.9 liefert Zahlen,
// neuere Versionen einen Hex-String. Grau und CMYK rechnet pdf.js schon vorher
// in RGB um.
function rgbOf(args) {
    const a = args?.[0];
    if (typeof a === 'string' && /^#[0-9a-f]{6}$/i.test(a)) {
        return [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
    }
    if (args && args.length >= 3 && [0, 1, 2].every((i) => typeof args[i] === 'number')) {
        return [args[0], args[1], args[2]];
    }
    return null;
}

const isWhite = (rgb) => !!rgb && Math.min(...rgb) >= 250;
const isDark = (rgb) => !!rgb && (rgb[0] + rgb[1] + rgb[2]) / 3 < 128;

// Kleiner als das ist eine Überdeckung nicht zu sehen (die Notenlinien
// beginnen z. B. 0,08 pt im Kasten – ihr Anfang ist ohnehin nicht sichtbar).
const MIN_COVER_PT = 0.1;

// Alle verdeckten Stellen einer Seite: [{ rect, cover, kind, … }], y von oben
// in pt. `rect` ist der verdeckte Teil, `cover` die weiße Fläche, `kind`
// 'line' (Strich) oder 'fill' (dunkle Füllung). Gerade Striche tragen dazu
// `width` (Stärke), `visible` (was quer davon sichtbar bleibt), `length`
// (wie lang abgedeckt) und `vertical`. `OPS` ist pdf.js' OPS-Tabelle.
export async function pageCoveredInk(page, OPS) {
    const { height } = page.getViewport({ scale: 1 });
    const { fnArray, argsArray } = await page.getOperatorList();
    const ink = [];
    const out = [];
    const stack = [];
    let st = { ctm: IDENTITY, lineWidth: 1, fill: [0, 0, 0], alpha: 1, clip: null };
    // Pfad bis zum nächsten Mal-Operator: Liniensegmente und Rechtecke in
    // Seitenkoordinaten (y von unten), dazu der Rahmen aller Punkte.
    let segs = [];
    let rects = [];
    let curved = false;
    let cx = 0;
    let cy = 0;
    let sx = 0;
    let sy = 0;
    const reset = () => {
        segs = [];
        rects = [];
        curved = false;
    };
    const pt = (x, y) => apply(st.ctm, x, y);
    const toTop = (r) => ({ x0: r.x0, y0: height - r.y1, x1: r.x1, y1: height - r.y0 });
    const bboxOf = (points) => {
        const xs = points.map((p) => p[0]);
        const ys = points.map((p) => p[1]);
        return {
            x0: Math.min(...xs),
            y0: Math.min(...ys),
            x1: Math.max(...xs),
            y1: Math.max(...ys),
        };
    };
    const pathBox = () => {
        const pts = [
            ...segs.flat(),
            ...rects.flatMap((r) => [
                [r.x0, r.y0],
                [r.x1, r.y1],
            ]),
        ];
        return pts.length ? bboxOf(pts) : null;
    };

    const FILL = new Set([OPS.fill, OPS.eoFill]);
    const FILL_STROKE = new Set([
        OPS.fillStroke,
        OPS.eoFillStroke,
        OPS.closeFillStroke,
        OPS.closeEOFillStroke,
    ]);
    const STROKE = new Set([OPS.stroke, OPS.closeStroke]);

    const addStroke = () => {
        const w = st.lineWidth * scaleOf(st.ctm);
        const h = Math.max(w, 0.01) / 2;
        const edges = [
            ...segs,
            ...rects.flatMap((r) => [
                [
                    [r.x0, r.y0],
                    [r.x1, r.y0],
                ],
                [
                    [r.x1, r.y0],
                    [r.x1, r.y1],
                ],
                [
                    [r.x1, r.y1],
                    [r.x0, r.y1],
                ],
                [
                    [r.x0, r.y1],
                    [r.x0, r.y0],
                ],
            ]),
        ];
        for (const [a, b] of edges) {
            const box = bboxOf([a, b]);
            const vert = Math.abs(a[0] - b[0]) < 0.01;
            const horiz = Math.abs(a[1] - b[1]) < 0.01;
            // Gerade Linien mit ihrer Stärke quer zur Linie (stumpfe Enden: in
            // Längsrichtung steht nichts über); schräge (Balken, Bögen als
            // Kontur) nur als Rahmen – dort zählt eine Überdeckung erst, wenn
            // sie eindeutig ist (siehe unten).
            const hx = vert && !curved ? h : horiz && !curved ? 0 : h;
            const hy = horiz && !curved ? h : vert && !curved ? 0 : h;
            const r = intersect(
                { x0: box.x0 - hx, y0: box.y0 - hy, x1: box.x1 + hx, y1: box.y1 + hy },
                st.clip,
            );
            if (r)
                ink.push({
                    r,
                    kind: 'line',
                    width: w,
                    vert,
                    horiz,
                    exact: (vert || horiz) && !curved,
                });
        }
    };
    const addFill = () => {
        const box = pathBox();
        const r = box && intersect(box, st.clip);
        if (!r) return;
        if (isDark(st.fill) && st.alpha > 0.5) {
            ink.push({ r, kind: 'fill', exact: !curved && !segs.length && rects.length === 1 });
        } else if (isWhite(st.fill) && st.alpha > 0.5 && !curved && isRectPath()) {
            for (const it of ink) {
                const c = intersect(it.r, r);
                if (!c) continue;
                const cw = c.x1 - c.x0;
                const ch = c.y1 - c.y0;
                if (Math.min(cw, ch) < MIN_COVER_PT) continue;
                // Nur Rahmen bekannt (schräger Strich, Kurve): bloß melden, wenn
                // der Kasten den Rahmen ganz schluckt – sonst könnte die Form
                // am Kasten vorbeilaufen.
                if (!it.exact) {
                    const all = cw >= it.r.x1 - it.r.x0 - 0.01 && ch >= it.r.y1 - it.r.y0 - 0.01;
                    if (!all) continue;
                }
                const hit = { rect: toTop(c), cover: toTop(r), kind: it.kind };
                if (it.kind === 'line' && (it.vert || it.horiz) && it.exact) {
                    // Quer zur Linie abgedeckt = dünner; ganz quer = auf
                    // `length` pt weg.
                    const across = it.vert ? cw : ch;
                    hit.width = it.width;
                    hit.visible = Math.max(0, it.width - across);
                    hit.length = it.vert ? ch : cw;
                    hit.vertical = it.vert;
                }
                out.push(hit);
            }
        }
    };
    // Ein Rechteck: `re` allein oder ein geschlossener achsenparalleler
    // Vierer-Pfad (InDesign schreibt Rahmen mal so, mal so).
    const isRectPath = () => {
        if (rects.length === 1 && !segs.length) return true;
        if (rects.length || segs.length < 3 || segs.length > 4) return false;
        return segs.every(([a, b]) => Math.abs(a[0] - b[0]) < 0.01 || Math.abs(a[1] - b[1]) < 0.01);
    };

    for (let i = 0; i < fnArray.length; i++) {
        const fn = fnArray[i];
        const args = argsArray[i];
        if (fn === OPS.save) stack.push({ ...st });
        else if (fn === OPS.restore) st = stack.pop() || st;
        else if (fn === OPS.transform) st = { ...st, ctm: multiply(st.ctm, args) };
        else if (fn === OPS.paintFormXObjectBegin) {
            stack.push({ ...st });
            if (Array.isArray(args?.[0]) && args[0].length === 6)
                st = { ...st, ctm: multiply(st.ctm, args[0]) };
        } else if (fn === OPS.paintFormXObjectEnd) st = stack.pop() || st;
        else if (fn === OPS.setLineWidth) st = { ...st, lineWidth: args[0] };
        else if (fn === OPS.setFillRGBColor) st = { ...st, fill: rgbOf(args) || st.fill };
        else if (fn === OPS.setFillColorN)
            st = { ...st, fill: null }; // Muster: unbekannt
        else if (fn === OPS.setGState) {
            for (const [key, val] of args?.[0] || []) {
                if (key === 'ca' && typeof val === 'number') st = { ...st, alpha: val };
            }
        } else if (fn === OPS.constructPath) {
            const [ops, coords] = args;
            let k = 0;
            for (const op of ops) {
                if (op === OPS.moveTo) {
                    cx = coords[k++];
                    cy = coords[k++];
                    sx = cx;
                    sy = cy;
                } else if (op === OPS.lineTo) {
                    const x = coords[k++];
                    const y = coords[k++];
                    segs.push([pt(cx, cy), pt(x, y)]);
                    cx = x;
                    cy = y;
                } else if (op === OPS.curveTo) {
                    const p = [
                        pt(cx, cy),
                        pt(coords[k], coords[k + 1]),
                        pt(coords[k + 2], coords[k + 3]),
                    ];
                    k += 4;
                    cx = coords[k++];
                    cy = coords[k++];
                    const box = bboxOf([...p, pt(cx, cy)]);
                    segs.push([
                        [box.x0, box.y0],
                        [box.x1, box.y1],
                    ]);
                    curved = true;
                } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
                    const p = [pt(cx, cy), pt(coords[k], coords[k + 1])];
                    k += 2;
                    cx = coords[k++];
                    cy = coords[k++];
                    const box = bboxOf([...p, pt(cx, cy)]);
                    segs.push([
                        [box.x0, box.y0],
                        [box.x1, box.y1],
                    ]);
                    curved = true;
                } else if (op === OPS.rectangle) {
                    const [x, y, w, h] = coords.slice(k, k + 4);
                    k += 4;
                    const a = pt(x, y);
                    const b = pt(x + w, y + h);
                    // Gedreht/geschert: als Pfad aus vier Kanten.
                    if (st.ctm[1] || st.ctm[2]) {
                        const c = pt(x + w, y);
                        const d = pt(x, y + h);
                        segs.push([a, c], [c, b], [b, d], [d, a]);
                    } else {
                        rects.push({
                            x0: Math.min(a[0], b[0]),
                            y0: Math.min(a[1], b[1]),
                            x1: Math.max(a[0], b[0]),
                            y1: Math.max(a[1], b[1]),
                        });
                    }
                    cx = x;
                    cy = y;
                } else if (op === OPS.closePath) {
                    if (cx !== sx || cy !== sy) segs.push([pt(cx, cy), pt(sx, sy)]);
                    cx = sx;
                    cy = sy;
                }
            }
        } else if (fn === OPS.clip || fn === OPS.eoClip) {
            // Der Clip greift erst mit dem folgenden Mal-Operator (meist
            // endPath) – sein Rahmen schränkt alles danach ein.
            const box = pathBox();
            if (box)
                st = { ...st, clip: intersect(st.clip, box) || { x0: 0, y0: 0, x1: 0, y1: 0 } };
        } else if (FILL.has(fn)) {
            addFill();
            reset();
        } else if (FILL_STROKE.has(fn)) {
            addFill();
            addStroke();
            reset();
        } else if (STROKE.has(fn)) {
            addStroke();
            reset();
        } else if (fn === OPS.endPath) {
            reset();
        }
    }
    return out;
}
