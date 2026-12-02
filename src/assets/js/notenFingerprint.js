// Fingerabdruck eines Notensatzes – „steht im Druck wirklich der Notensatz aus
// der Datenbank?"
//
// Hintergrund: Der Notensatz wird als PDF (Finale-Export, Feld `notentext`) in
// InDesign platziert. Was dabei schiefgehen kann, sieht man der fertigen
// Druck-PDF nicht an:
//   * Es wird die falsche Fassung platziert – bei Liedern mit deutscher UND
//     fremdsprachiger Fassung steht dann der englische Notensatz auf der
//     deutschen Seite (gleiche Liednummer, gleiche Melodie – fällt nicht auf).
//   * Der Notensatz wird beim Platzieren unten abgeschnitten: Das letzte System
//     fehlt im Druck („die zweite Seite wurde vergessen").
//   * Der InDesign-Rahmen hängt noch an einem alten Export, obwohl die DB
//     inzwischen einen neuen Notensatz hat.
//
// Prüfbar ist das, weil der Musiksatz im Text-Layer steht: Die Noten sind
// Glyphen der Notenschrift im Private-Use-Bereich (SMuFL, U+E000–U+F8FF). Die
// Strophe-1-Texte unter den Noten haben dagegen keinen Text-Layer (sie stehen
// als Kurven im PDF, siehe „Gefüllte Formen" weiter unten) – für die
// Zuordnung sind die Noten also alles, was wir haben, und sie genügen:
//
//   * Die Glyphen-FOLGE identifiziert die Datei. Sie allein reicht aber NICHT,
//     um die Sprachfassung zu erkennen: Bei 9 von 12 Liedern mit zwei Fassungen
//     ist sie identisch – dieselbe Melodie, dieselben Noten.
//   * Die Glyphen-POSITIONEN trennen die Fassungen. Englische Silben sind
//     anders breit, der Notensatz rückt die Noten entsprechend – gemessen bis zu
//     17 pt Unterschied in x (y bleibt gleich, die Systeme stehen ja fest).
//
// Platziert wird 1:1 (Maßstab 1.0, reine Verschiebung). Ein Vergleich gegen die
// DB-Datei ist deshalb kein Ähnlichkeitsmaß, sondern exakt: Über die 123
// Notenseiten der Test-Druck-PDF stimmten 116 auf < 0.01 pt, 119 auf < 0.5 pt.

// Musik-Glyphen liegen im Private-Use-Bereich der Notenschrift.
const PUA_MIN = 0xe000;
const PUA_MAX = 0xf8ff;

// Passt der Druck geometrisch zur DB-Datei? 0.5 pt trennt sauber: Die richtige
// Fassung liegt praktisch immer unter 0.01 pt, die falsche ab ~7 pt.
export const GEOMETRY_TOLERANCE_PT = 0.5;

// Version des gespeicherten Fingerabdrucks. Ändert sich das Format, laufen alte
// Werte nicht stillschweigend in einen Fehlalarm, sondern gelten als „fehlt".
export const FINGERPRINT_VERSION = 1;

// Ist dieser Text-Item-String reine Notenschrift (und nicht leer)?
export function isMusicGlyphString(str) {
    const s = (str || '').replace(/\s/g, '');
    if (!s) return false;
    for (const ch of s) {
        const c = ch.codePointAt(0);
        if (!(c >= PUA_MIN && c <= PUA_MAX)) return false;
    }
    return true;
}

function median(nums) {
    if (!nums.length) return 0;
    const s = [...nums].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Auf 2 Nachkommastellen runden: Die PDF-Koordinaten selbst sind nicht feiner,
// und der gespeicherte Fingerabdruck bleibt so ~1 KB pro Lied statt ~3 KB.
const r2 = (n) => Math.round(n * 100) / 100;

// --- Fingerabdruck aus einer Notensatz-PDF ---------------------------------

// Musik-Glyphen einer Seite in Content-Stream-Reihenfolge, ein Eintrag je
// GLYPHE. Bewusst je Glyphe und nicht je Item: Wie viele Glyphen ein Text-Item
// enthält, ist keine Eigenschaft des Notensatzes, sondern des PDF-Erzeugers –
// Finale schreibt jede Glyphe einzeln, InDesign fasst sie zu Gruppen zusammen
// („e050 e260 e084" in EINEM Item). Auf Glyphen-Ebene sind beide vergleichbar,
// auf Item-Ebene nicht.
//
// Die x/y eines Items gelten dabei für dessen ERSTE Glyphe; die folgenden Glyphen
// des Items bekommen sie ebenfalls, ihre echte Position ist aus dem Text-Layer
// nicht ablesbar. Für den Vergleich ist das ohne Belang: Verglichen werden nur
// Item-Anfänge (siehe alignPlacement).
export async function pageMusicGlyphs(page) {
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const glyphs = [];
    for (const it of content.items) {
        if (typeof it.str !== 'string' || !isMusicGlyphString(it.str)) continue;
        const s = it.str.replace(/\s/g, '');
        const x = it.transform[4];
        const yTop = viewport.height - it.transform[5]; // von oben, wie in printPdfCheck
        for (const ch of s) glyphs.push({ ch, x, yTop });
    }
    return glyphs;
}

// --- Notenlinien -----------------------------------------------------------
//
// Die Glyphen allein sagen nicht, welcher TON ein Notenkopf ist: Dafür braucht
// es die Lage der fünf Notenlinien, und die sind keine Glyphen, sondern
// Vektorlinien. Ab dem zweiten System ist selbst der Schlüssel eine Vektorgrafik.
// Der PDF↔MusicXML-Abgleich (notenAbgleich.js) liest die Tonhöhen deshalb über
// die Notenlinien, die hier aus der Operator-Liste der Seite kommen.
//
// Portiert aus gb-scripts (app/utils/notenbild.py, detect_staves): Ein System
// ist ein Lauf gleich langer, gleichmäßig gestapelter waagrechter Linien, in
// Fünfergruppen geschnitten.

// Eine Notenlinie ist mindestens so lang wie dieser Anteil der Seitenbreite.
const MIN_STAFF_LINE_RATIO = 0.12;
// Senkrechte Linien darunter sind weder Taktstrich noch Hals (Ligaturen,
// Haarlinien in Zeichen) und blähen die Liste nur auf.
const MIN_VERTICAL_LEN = 6;
// Breiter als das ist kein (auch kein dicker Schluss-)Taktstrich mehr.
const MAX_BAR_WIDTH = 3;

const IDENTITY = [1, 0, 0, 1, 0, 0];

// m ∘ n: erst n, dann m – so wirkt `cm` im PDF auf die aktuelle Matrix.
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

// Gefüllte Formen eines Pfades: { x0, y0, x1, y1, n, area } – Begrenzungsrahmen
// (y von oben), Zahl der Stützpunkte und Fläche (Summe der Teilpfade, über das
// Kontrollpolygon). Siehe „Gefüllte Formen" weiter unten.
function shapeOf(subpaths, height) {
    let n = 0;
    let area = 0;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const pts of subpaths) {
        if (!pts.length) continue;
        n += pts.length;
        let s = 0;
        for (let j = 0; j < pts.length; j++) {
            const [ax, ay] = pts[j];
            const [bx, by] = pts[(j + 1) % pts.length];
            s += ax * by - bx * ay;
            if (ax < x0) x0 = ax;
            if (ax > x1) x1 = ax;
            if (ay < y0) y0 = ay;
            if (ay > y1) y1 = ay;
        }
        area += Math.abs(s) / 2;
    }
    if (!n) return null;
    return { x0, y0: height - y1, x1, y1: height - y0, n, area };
}

// Die geraden Linien einer Seite aus der Operator-Liste: lange waagrechte
// (Notenlinien-Kandidaten) als { y, x0, x1 } und senkrechte (Taktstrich-
// Kandidaten, aber auch Notenhälse) als { x, y0, y1 } – y von oben, in pt.
// `OPS` ist pdfjs.OPS – die Operator-Nummern gehören zur pdf.js-Version.
//
// Taktstriche zeichnet Finale als Linie, dicke (Schluss-)Striche als schmales
// Rechteck; beides landet hier in `vertical`, ein Rechteck mit seiner Mitte.
//
// Dazu kommen in `shapes` alle GEFÜLLTEN Pfade (siehe shapeOf) – darunter der
// Liedtext unter den Noten, der im PDF als Kurven steht.
export async function pageLineSegments(page, OPS) {
    const { width, height } = page.getViewport({ scale: 1 });
    const minLen = MIN_STAFF_LINE_RATIO * width;
    const { fnArray, argsArray } = await page.getOperatorList();
    const horizontal = [];
    const vertical = [];
    const shapes = [];
    const stack = [];
    let ctm = IDENTITY;
    // Der aktuelle Punkt gilt über `constructPath` hinweg: pdf.js teilt einen
    // Pfad mitunter auf, `moveTo` und `lineTo` kommen dann einzeln.
    let cx = 0;
    let cy = 0;
    // Der Pfad, der gerade gebaut wird – als Teilpfade mit Punkten in
    // Seitenkoordinaten. Er gilt bis zum nächsten Mal-Operator; ist das ein
    // Füllen, wird er zur Form, sonst (Kontur, Clip) verworfen.
    let subpaths = [];
    let sub = null;
    const FILL = new Set(
        [
            OPS.fill,
            OPS.eoFill,
            OPS.fillStroke,
            OPS.eoFillStroke,
            OPS.closeFillStroke,
            OPS.closeEOFillStroke,
        ].filter((v) => v != null),
    );
    const DISCARD = new Set([OPS.stroke, OPS.closeStroke, OPS.endPath].filter((v) => v != null));
    // Punkte normalisiert sammeln: InDesign schreibt den Pfad beim Platzieren
    // neu und lässt dabei doppelte Punkte und das „zurück zum Anfang" vor dem
    // Schließen weg – ohne das hätte dieselbe Form im Druck einen Punkt weniger.
    const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-3 && Math.abs(a[1] - b[1]) < 1e-3;
    const pushPoint = (x, y) => {
        const p = apply(ctm, x, y);
        if (!sub) {
            sub = [];
            subpaths.push(sub);
        }
        if (sub.length && same(sub[sub.length - 1], p)) return;
        sub.push(p);
    };
    const closeSub = () => {
        if (sub && sub.length > 1 && same(sub[0], sub[sub.length - 1])) sub.pop();
        sub = null;
    };

    const addVertical = (x, ya, yb) => {
        if (Math.abs(yb - ya) < MIN_VERTICAL_LEN) return;
        vertical.push({ x, y0: height - Math.max(ya, yb), y1: height - Math.min(ya, yb) });
    };
    const addLine = (x1, y1, x2, y2) => {
        const [ax, ay] = apply(ctm, x1, y1);
        const [bx, by] = apply(ctm, x2, y2);
        if (Math.abs(ay - by) < 1 && Math.abs(bx - ax) >= minLen) {
            horizontal.push({
                y: height - (ay + by) / 2,
                x0: Math.min(ax, bx),
                x1: Math.max(ax, bx),
            });
        } else if (Math.abs(ax - bx) < 1) {
            addVertical((ax + bx) / 2, ay, by);
        }
    };
    const addRect = (x, y, w, h) => {
        const [ax, ay] = apply(ctm, x, y);
        const [bx, by] = apply(ctm, x + w, y + h);
        if (Math.abs(bx - ax) >= minLen && Math.abs(by - ay) < 2.5) {
            horizontal.push({
                y: height - (ay + by) / 2,
                x0: Math.min(ax, bx),
                x1: Math.max(ax, bx),
            });
        } else if (Math.abs(bx - ax) < MAX_BAR_WIDTH) {
            addVertical((ax + bx) / 2, ay, by);
        }
    };

    for (let i = 0; i < fnArray.length; i++) {
        const fn = fnArray[i];
        const args = argsArray[i];
        if (fn === OPS.save) stack.push(ctm);
        else if (fn === OPS.restore) ctm = stack.pop() || IDENTITY;
        else if (fn === OPS.transform) ctm = multiply(ctm, args);
        else if (fn === OPS.paintFormXObjectBegin) {
            stack.push(ctm);
            if (Array.isArray(args?.[0]) && args[0].length === 6) ctm = multiply(ctm, args[0]);
        } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || IDENTITY;
        else if (fn === OPS.constructPath) {
            const [ops, coords] = args;
            let k = 0;
            for (const op of ops) {
                if (op === OPS.moveTo) {
                    closeSub();
                    cx = coords[k++];
                    cy = coords[k++];
                    pushPoint(cx, cy);
                } else if (op === OPS.lineTo) {
                    const x = coords[k++];
                    const y = coords[k++];
                    addLine(cx, cy, x, y);
                    pushPoint(x, y);
                    cx = x;
                    cy = y;
                } else if (op === OPS.curveTo) {
                    pushPoint(coords[k], coords[k + 1]);
                    pushPoint(coords[k + 2], coords[k + 3]);
                    k += 4;
                    cx = coords[k++];
                    cy = coords[k++];
                    pushPoint(cx, cy);
                } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
                    pushPoint(coords[k], coords[k + 1]);
                    k += 2;
                    cx = coords[k++];
                    cy = coords[k++];
                    pushPoint(cx, cy);
                } else if (op === OPS.rectangle) {
                    const [x, y, w, h] = coords.slice(k, k + 4);
                    addRect(x, y, w, h);
                    closeSub();
                    pushPoint(x, y);
                    pushPoint(x + w, y);
                    pushPoint(x + w, y + h);
                    pushPoint(x, y + h);
                    closeSub();
                    k += 4;
                } else if (op === OPS.closePath) {
                    closeSub();
                }
            }
        } else if (FILL.has(fn)) {
            closeSub();
            const s = shapeOf(subpaths, height);
            if (s) shapes.push(s);
            subpaths = [];
        } else if (DISCARD.has(fn)) {
            // Kontur oder Clip-Pfad (clip + endPath): keine Form.
            subpaths = [];
            sub = null;
        }
    }
    horizontal.sort((a, b) => a.y - b.y || a.x0 - b.x0);
    vertical.sort((a, b) => a.x - b.x || a.y0 - b.y0);
    return { horizontal, vertical, shapes };
}

// Lange waagrechte Linien einer Seite als { y, x0, x1 } (y von oben, in pt).
export async function pageHorizontalLines(page, OPS) {
    return (await pageLineSegments(page, OPS)).horizontal;
}

// Waagrechte Linien (nach y sortiert) zu Fünfliniensystemen gruppieren.
// Liefert [{ top, bottom, x0, x1 }] von oben nach unten, y von oben in pt.
export function stavesFromLines(lines) {
    const runs = [];
    let current = [];
    for (const seg of lines) {
        if (!current.length) {
            current = [seg];
            continue;
        }
        const prev = current[current.length - 1];
        const gap = seg.y - prev.y;
        const sameX = Math.abs(seg.x0 - prev.x0) < 3 && Math.abs(seg.x1 - prev.x1) < 3;
        const reference = current.length >= 2 ? current[1].y - current[0].y : gap;
        const even =
            current.length < 2 || Math.abs(gap - reference) <= Math.max(0.6, 0.2 * reference);
        const neighbour = sameX && gap > 0 && gap < 12;
        if (neighbour && even) {
            current.push(seg);
        } else {
            runs.push(current);
            // Die Linie, die einen Lauf beendet, kann die ZWEITE des nächsten
            // Systems sein (eine Volta-Klammer über dem System sieht aus wie
            // eine Notenlinie) – also mitnehmen, wie in notenbild.py.
            current = neighbour && current.length >= 2 ? [prev, seg] : [seg];
        }
    }
    if (current.length) runs.push(current);

    const staves = [];
    for (const run of runs) {
        for (let start = 0; start + 5 <= run.length; start += 5) {
            const chunk = run.slice(start, start + 5);
            staves.push({
                top: chunk[0].y,
                bottom: chunk[4].y,
                x0: Math.min(...chunk.map((l) => l.x0)),
                x1: Math.max(...chunk.map((l) => l.x1)),
            });
        }
    }
    staves.sort((a, b) => a.top - b.top);
    return staves;
}

// --- Taktstriche -----------------------------------------------------------
//
// Taktstriche sind – wie die Notenlinien – keine Glyphen, sondern Vektorlinien.
// Der Glyphen-Abgleich sieht sie deshalb nicht: Lied 65 (Druck 2026-11-27)
// trug noch einen alten Export mit Taktstrichen am Zeilenende und -anfang, wo
// der aktuelle Notensatz einen über den Umbruch laufenden Takt offen lässt. Die
// Notenzeichen waren identisch, einige nur um ≤ 0.48 pt gerückt – für den
// Glyphen-Abgleich ein exakter Treffer.
//
// Ein Taktstrich ist eine senkrechte Linie, die genau von der obersten Linie
// eines Systems bis zur untersten eines (desselben oder eines tieferen) Systems
// reicht. Notenhälse enden fast nie auf beiden Linien zugleich; tut einer es
// doch, steht er in Druck und DB gleichermaßen und fällt im Vergleich heraus.

// So weit dürfen Anfang/Ende eines Taktstrichs von der äußeren Notenlinie
// abweichen (Linienstärke, Rundung).
const BAR_Y_TOL = 0.8;
// So weit darf ein Taktstrich im Druck seitlich von der DB-Position abweichen.
// Ein neuer Export rückt Hälse und Striche um bis zu ~0.5 pt – das ist
// derselbe Taktstrich, kein fehlender.
export const BAR_X_TOL = 1.5;

// Senkrechte Linien ({ x, y0, y1 }) auf Taktstriche der Systeme ({ top, bottom,
// x0, x1 }) reduzieren: [{ x, top, bottom }]. `dx`/`dy` verschieben die
// Systeme (Druck-PDF: Platzierung des Notensatzes auf der Seite).
export function barsOnStaves(verticals, staves, dx = 0, dy = 0) {
    const out = [];
    if (!staves?.length) return out;
    const sh = staves.map((s) => ({
        top: s.top + dy,
        bottom: s.bottom + dy,
        x0: (s.x0 ?? -Infinity) + dx,
        x1: (s.x1 ?? Infinity) + dx,
    }));
    for (const v of verticals) {
        const from = sh.find(
            (s) => Math.abs(v.y0 - s.top) <= BAR_Y_TOL && v.x >= s.x0 - 2 && v.x <= s.x1 + 2,
        );
        if (!from) continue;
        const to = sh.find(
            (s) => s.bottom >= from.bottom - BAR_Y_TOL && Math.abs(v.y1 - s.bottom) <= BAR_Y_TOL,
        );
        if (!to) continue;
        // Derselbe Strich doppelt (Linie + Rechteck, Stapel desselben Exports)?
        if (out.some((b) => b.top === from.top && Math.abs(b.x - v.x) < 0.3)) continue;
        out.push({ x: v.x, top: from.top, bottom: to.bottom });
    }
    return out.sort((a, b) => a.top - b.top || a.x - b.x);
}

// Taktstriche des Drucks gegen die der DB-Datei halten. `printBars` stehen in
// Druck-Koordinaten, `fpBars` ([[x, top, bottom]]) in DB-Koordinaten; dx/dy ist
// die Verschiebung der Platzierung. Liefert die Striche, die nur im Druck
// (`extra`) bzw. nur in der DB-Datei (`missing`) stehen – je in DB-Koordinaten.
export function diffBars(printBars, fpBars, dx, dy) {
    const db = (fpBars || []).map(([x, top, bottom]) => ({ x, top, bottom }));
    const pr = printBars.map((b) => ({ x: b.x - dx, top: b.top - dy, bottom: b.bottom - dy }));
    const same = (a, b) =>
        Math.abs(a.x - b.x) <= BAR_X_TOL &&
        Math.abs(a.top - b.top) <= BAR_Y_TOL &&
        Math.abs(a.bottom - b.bottom) <= BAR_Y_TOL;
    return {
        extra: pr.filter((p) => !db.some((d) => same(p, d))),
        missing: db.filter((d) => !pr.some((p) => same(p, d))),
    };
}

// Kästen um abweichende Taktstriche – auf Druck- und auf DB-Seite (wie
// diffGlyphMarks).
export function barMarks(bars, dx, dy, page) {
    const rect = (b, ox, oy) => ({
        x: b.x + ox - 6,
        y: b.top + oy - 4,
        w: 12,
        h: b.bottom - b.top + 8,
    });
    return {
        print: bars.map((b) => ({ page, rect: rect(b, dx, dy) })),
        original: bars.map((b) => ({ rect: rect(b, 0, 0) })),
    };
}

// --- Gefüllte Formen (Liedtext unter den Noten, Bögen, Balken) -------------
//
// Der Liedtext unter den Noten steht in der Notensatz-PDF nicht als Text,
// sondern als Kurven – je Wortgruppe ein gefüllter Pfad. Ebenso Bögen,
// Haltebögen, Balken, Silbenstriche und Fortsetzungslinien. Weder der
// Glyphen- noch der Taktstrich-Abgleich sieht sie: Lied 284 (Druck
// 2026-11-27) trug „wohlerhalten", die DB-Datei „wohlbehalten" – Noten und
// Taktstriche identisch.
//
// Weil der Notensatz 1:1 platziert wird, liegen diese Formen im Druck exakt da,
// wo sie in der DB-Datei liegen (540 von 571 Notensätzen auf < 0.01 pt). Es
// braucht also keine Texterkennung: Verglichen werden Lage, Größe, Punktzahl
// und Fläche jeder Form. Ein anderer Buchstabe ändert Punktzahl und Fläche, ein
// fehlender Bogen fehlt. Was der Check nicht kann: sagen, WELCHES Wort anders
// ist – er markiert die Stelle.
//
// Ein älterer Export mit gleichem Text verschiebt Silben und streckt
// Wortabstände; das ist kein Befund (Taktstriche/Notenzeichen melden ihn ggf.).
// Daher die zwei Wege, auf denen eine Form als „dieselbe" gilt (sameShape).

// Gleiche Form, nur neu geschrieben (InDesign): Größe und Fläche praktisch gleich.
const SHAPE_SIZE_TOL = 0.15;
const SHAPE_AREA_TOL = 0.003;
// Dieselbe Form an etwas anderer Stelle bzw. mit anderen Wortabständen.
const SHAPE_MOVE_X = 20;
const SHAPE_MOVE_Y = 4;
const SHAPE_STRETCH = 6;
const SHAPE_STRETCH_AREA_TOL = 0.005;
// Kleine Formen (Balken, Striche: 4 Punkte) mit anderem Winkel – neu gesetzt.
const SHAPE_SMALL_N = 4;
const SHAPE_SMALL_SIZE_TOL = 1.5;
// Formen der Druck-Seite gehören zum Notensatz, wenn sie im Rahmen der
// DB-Formen liegen (plus dieser Rand).
const SHAPE_REGION_PAD = 3;

function sameShape(p, d) {
    const dw = Math.abs(p.x1 - p.x0 - (d.x1 - d.x0));
    const dh = Math.abs(p.y1 - p.y0 - (d.y1 - d.y0));
    const dsz = Math.max(dw, dh);
    const dar = Math.abs(p.area - d.area);
    const areaTol = (rel) => Math.max(0.05, rel * d.area);
    const ddx = Math.abs((p.x0 + p.x1) / 2 - (d.x0 + d.x1) / 2);
    const ddy = Math.abs((p.y0 + p.y1) / 2 - (d.y0 + d.y1) / 2);
    // Neu geschrieben, an derselben Stelle.
    if (
        dsz <= SHAPE_SIZE_TOL &&
        dar <= areaTol(SHAPE_AREA_TOL) &&
        ddx <= BAR_X_TOL &&
        ddy <= BAR_X_TOL
    )
        return ddx + ddy;
    if (p.n !== d.n || ddx > SHAPE_MOVE_X || ddy > SHAPE_MOVE_Y) return null;
    // Gleiche Punktzahl: dieselbe Form, verschoben oder mit anderen Wortabständen.
    if (dsz <= SHAPE_STRETCH && dar <= areaTol(SHAPE_STRETCH_AREA_TOL)) return ddx + ddy;
    if (dsz <= 1 && dar <= areaTol(0.03)) return ddx + ddy;
    if (d.n <= SHAPE_SMALL_N && dsz <= SHAPE_SMALL_SIZE_TOL) return ddx + ddy;
    return null;
}

const shapeObj = ([x0, y0, x1, y1, n, area]) => ({ x0, y0, x1, y1, n, area });

// Gefüllte Formen des Drucks gegen die der DB-Datei halten. `printShapes`
// ({ x0, y0, x1, y1, n, area }) stehen in Druck-Koordinaten, `fpShapes`
// ([[x0, y0, x1, y1, n, area]]) in DB-Koordinaten; dx/dy ist die Verschiebung
// der Platzierung. Verglichen wird nur, was im Rahmen der DB-Formen liegt.
// Liefert die Formen, die nur im Druck (`extra`) bzw. nur in der DB-Datei
// (`missing`) stehen – je in DB-Koordinaten.
export function diffShapes(printShapes, fpShapes, dx, dy) {
    const db = (fpShapes || []).map(shapeObj);
    if (!db.length) return { extra: [], missing: [] };
    const X0 = Math.min(...db.map((s) => s.x0)) - SHAPE_REGION_PAD;
    const X1 = Math.max(...db.map((s) => s.x1)) + SHAPE_REGION_PAD;
    const Y0 = Math.min(...db.map((s) => s.y0)) - SHAPE_REGION_PAD;
    const Y1 = Math.max(...db.map((s) => s.y1)) + SHAPE_REGION_PAD;
    const pr = (printShapes || [])
        .map((s) => ({ ...s, x0: s.x0 - dx, x1: s.x1 - dx, y0: s.y0 - dy, y1: s.y1 - dy }))
        .filter((s) => s.x0 >= X0 && s.x1 <= X1 && s.y0 >= Y0 && s.y1 <= Y1);
    const used = new Set();
    const missing = [];
    for (const d of db) {
        let bi = -1;
        let bc = Infinity;
        pr.forEach((p, i) => {
            if (used.has(i)) return;
            const c = sameShape(p, d);
            if (c != null && c < bc) {
                bc = c;
                bi = i;
            }
        });
        if (bi < 0) missing.push(d);
        else used.add(bi);
    }
    return { extra: pr.filter((_, i) => !used.has(i)), missing };
}

// Kästen um abweichende Formen – auf Druck- und auf DB-Seite (wie barMarks).
export function shapeMarks(shapes, dx, dy, page) {
    const PAD = 3;
    const rect = (s, ox, oy) => ({
        x: s.x0 + ox - PAD,
        y: s.y0 + oy - PAD,
        w: s.x1 - s.x0 + 2 * PAD,
        h: s.y1 - s.y0 + 2 * PAD,
    });
    return {
        print: shapes.map((s) => ({ page, rect: rect(s, dx, dy) })),
        original: shapes.map((s) => ({ rect: rect(s, 0, 0) })),
    };
}

// Fingerabdruck einer ganzen Notensatz-PDF (PDFDocumentProxy).
// `fileId` wandert mit in den Wert: Wird `notentext` ausgetauscht, ohne den
// Fingerabdruck neu zu rechnen, ist der alte Wert erkennbar veraltet und wird
// verworfen, statt einen Fehlalarm auszulösen.
//
// `staves` je Seite ([top, bottom, x0, x1] in pt, von oben) ist später
// dazugekommen und für den PDF↔MusicXML-Abgleich nötig, `bars` ([x, top,
// bottom], die Taktstriche) noch später für den Druck-Check, ebenso `shapes`
// ([x0, y0, x1, y1, n, area], die gefüllten Formen). Ältere Werte haben sie
// nicht (oder `staves` nur als [top, bottom]) – für den Glyphen-Abgleich
// bleiben sie gültig, die jeweilige Prüfung entfällt dann für das Lied.
// Ohne `OPS` (pdfjs.OPS) entfällt beides.
export async function fingerprintNotenPdf(pdfDoc, fileId, OPS) {
    const pages = [];
    for (let p = 1; p <= pdfDoc.numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const glyphs = await pageMusicGlyphs(page);
        const entry = {
            seq: glyphs.map((g) => g.ch).join(''),
            x: glyphs.map((g) => r2(g.x)),
            y: glyphs.map((g) => r2(g.yTop)),
        };
        if (OPS) {
            const { horizontal, vertical, shapes } = await pageLineSegments(page, OPS);
            const staves = stavesFromLines(horizontal);
            entry.staves = staves.map((s) => [r2(s.top), r2(s.bottom), r2(s.x0), r2(s.x1)]);
            entry.bars = barsOnStaves(vertical, staves).map((b) => [
                r2(b.x),
                r2(b.top),
                r2(b.bottom),
            ]);
            entry.shapes = shapes.map((s) => [
                r2(s.x0),
                r2(s.y0),
                r2(s.x1),
                r2(s.y1),
                s.n,
                r2(s.area),
            ]);
        }
        pages.push(entry);
    }
    return { v: FINGERPRINT_VERSION, file: fileId ?? null, pages };
}

// Trägt der Fingerabdruck die Notenlinien (für den PDF↔MusicXML-Abgleich)?
export function hasStaffLines(fp) {
    return Array.isArray(fp?.pages) && fp.pages.every((p) => Array.isArray(p?.staves));
}

// Trägt der Fingerabdruck die Taktstriche (samt Systembreite)?
export function hasBarLines(fp) {
    return (
        Array.isArray(fp?.pages) &&
        fp.pages.every(
            (p) => Array.isArray(p?.bars) && (p.staves || []).every((s) => s.length >= 4),
        )
    );
}

// Trägt der Fingerabdruck die gefüllten Formen (Liedtext unter den Noten,
// Bögen)?
export function hasShapes(fp) {
    return Array.isArray(fp?.pages) && fp.pages.every((p) => Array.isArray(p?.shapes));
}

// Die Systeme einer Fingerabdruck-Seite als { top, bottom, x0, x1 }.
export function fpStaves(fpPage) {
    return (fpPage?.staves || []).map(([top, bottom, x0, x1]) => ({ top, bottom, x0, x1 }));
}

// Ist der gespeicherte Wert benutzbar – und gehört er noch zur aktuellen Datei?
export function isFingerprintUsable(fp, fileId) {
    if (!fp || fp.v !== FINGERPRINT_VERSION || !Array.isArray(fp.pages)) return false;
    if (!fp.pages.length || !fp.pages.some((p) => p?.seq)) return false;
    // Ohne `file` lässt sich Veralten nicht ausschließen -> nicht vertrauen.
    return !!fp.file && !!fileId && fp.file === fileId;
}

// --- Platzierungen in der Druck-PDF ---------------------------------------

// Die Musik-Glyphen EINER Seite der Druck-PDF zu Platzierungen gruppieren.
//
// Eine Seite kann mehrere platzierte Notensätze enthalten: Auf Seite 15 der
// Test-PDF steht neben dem eigenen Notensatz noch ein zweiter komplett neben der
// Seite (x = −265 … −44). Unterschieden werden sie über die Schrift-Id, die
// pdf.js je eingebettetem Font vergibt – zwei platzierte PDFs bringen jeweils
// ihre eigene Kopie der Notenschrift mit.
//
// Gewertet wird nur, was AUF der Seite steht: Nur das wird gedruckt, und nur
// dafür ist der Vergleich mit der DB eine Aussage über das gedruckte Buch.
// (Text neben der Seite meldet ohnehin schon der Check „Text außerhalb des
// Druckbereichs".)
export function groupMusicPlacements(musicItems, width, height) {
    const byFont = new Map();
    for (const it of musicItems) {
        const inPage = it.x >= 0 && it.x <= width && it.yTop >= 0 && it.yTop <= height;
        if (!inPage) continue;
        if (!byFont.has(it.font)) byFont.set(it.font, { font: it.font, seq: '', items: [] });
        const g = byFont.get(it.font);
        // `off` = Glyphen-Index des Item-ANFANGS in der Folge. Darüber läuft
        // später die Zuordnung zur DB-Glyphe, unabhängig davon, wie der Erzeuger
        // die Glyphen zu Items zusammengefasst hat.
        g.items.push({ off: g.seq.length, x: it.x, yTop: it.yTop });
        g.seq += it.str;
    }
    return [...byFont.values()];
}

// --- Vergleich Druck ↔ DB --------------------------------------------------

// Ab dieser Glyphen-Ähnlichkeit gilt der Druck als DIESELBE Gravur wie die
// DB-Datei (nur mit ein paar abweichenden Zeichen). Getrennt wird damit sauber:
// dieselbe Gravur liegt ≥ 0.90, eine ganz andere Datei bei ~0.75.
export const SEQ_MATCH_MIN = 0.85;
// Ein echter Anfang (abgeschnittener Notensatz): der Druck trifft den DB-Anfang
// so gut, und hinten fehlen mindestens so viele Glyphen. Der Mindestschwanz
// verhindert, dass ein einzelnes fehlendes Zeichen als „zweite Seite fehlt" gilt.
const PREFIX_HEAD_MIN = 0.9;
const PREFIX_MIN_TAIL = 8;

// Levenshtein-Distanz (begrenzte Länge – Notensätze haben ~30–220 Glyphen).
function levenshtein(a, b) {
    const m = a.length;
    const n = b.length;
    if (!m) return n;
    if (!n) return m;
    let prev = Array.from({ length: n + 1 }, (_, i) => i);
    let cur = new Array(n + 1);
    for (let i = 1; i <= m; i++) {
        cur[0] = i;
        for (let j = 1; j <= n; j++) {
            cur[j] = Math.min(
                prev[j] + 1,
                cur[j - 1] + 1,
                prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        }
        [prev, cur] = [cur, prev];
    }
    return prev[n];
}

export function seqSimilarity(a, b) {
    if (!a && !b) return 1;
    return 1 - levenshtein(a, b) / Math.max(a.length, b.length, 1);
}

function percentile(nums, p) {
    if (!nums.length) return 0;
    const s = [...nums].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

// Eine Platzierung gegen eine Fingerabdruck-Seite halten.
//
// Verglichen werden Item-ANFÄNGE: Item i der Platzierung beginnt bei Glyphe
// `off`, also muss es auf DB-Glyphe `off` liegen. Alle Paare müssen dieselbe
// Verschiebung ergeben – der Notensatz wird unskaliert platziert.
//
// Ergebnis:
//   match: 'exact'  – Folge identisch
//          'fuzzy'  – dieselbe Gravur, aber einzelne Glyphen weichen ab
//                     (im Satz ersetztes/fehlendes Zeichen, z. B. eine Pause)
//          'prefix' – Druck ist ein echter Anfang der DB-Datei: hinten fehlt ein
//                     System (abgeschnittener Notensatz)
//          'none'   – andere Datei
//   dx/dy    – Verschiebung (Median)
//   residual – 75. Perzentil der Abweichung von der Verschiebung. Perzentil statt
//              Maximum: ein paar ersetzte Glyphen sollen die Geometrie nicht
//              sprengen (sonst sähe die richtige Fassung „verschoben" aus).
//   sim/edits – Glyphen-Ähnlichkeit bzw. -Distanz zur DB-Datei
//   missing   – Anzahl im Druck fehlender Glyphen (nur bei 'prefix')
export function alignPlacement(placement, fpPage) {
    const ps = placement.seq;
    const ds = fpPage?.seq || '';
    if (!ps || !ds) return { match: 'none', residual: Infinity, missing: 0, sim: 0, edits: 0 };

    const dxs = [];
    const dys = [];
    for (const it of placement.items) {
        if (it.off >= fpPage.x.length) continue;
        dxs.push(it.x - fpPage.x[it.off]);
        dys.push(it.yTop - fpPage.y[it.off]);
    }
    const dx = median(dxs);
    const dy = median(dys);
    const devs = dxs.map((v, i) => Math.max(Math.abs(v - dx), Math.abs(dys[i] - dy)));
    const residual = devs.length ? percentile(devs, 0.75) : Infinity;

    const edits = levenshtein(ps, ds);
    const sim = 1 - edits / Math.max(ps.length, ds.length, 1);
    const missing = ds.length - ps.length;
    let match;
    if (ps === ds) match = 'exact';
    else if (
        missing >= PREFIX_MIN_TAIL &&
        seqSimilarity(ps, ds.slice(0, ps.length)) >= PREFIX_HEAD_MIN
    )
        match = 'prefix';
    else if (sim >= SEQ_MATCH_MIN) match = 'fuzzy';
    else return { match: 'none', residual: Infinity, missing: 0, sim, edits };

    return { match, dx, dy, residual, sim, edits, missing: match === 'prefix' ? missing : 0 };
}

// DB-Glyphen-Indizes, die im Druck FEHLEN oder ERSETZT wurden. Grundlage ist ein
// Alignment (Needleman-Wunsch) der beiden Glyphen-Folgen: gesammelt werden die
// DB-Glyphen ohne gleiches Gegenstück im Druck.
function mismatchDbIndices(a, b) {
    const m = a.length;
    const n = b.length;
    if (!m || !n) return [];
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
        }
    }
    const idx = [];
    let i = m;
    let j = n;
    while (i > 0 && j > 0) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        if (dp[i][j] === dp[i - 1][j - 1] + cost) {
            if (cost) idx.push(j - 1);
            i--;
            j--;
        } else if (dp[i][j] === dp[i][j - 1] + 1) {
            idx.push(j - 1);
            j--;
        } else {
            i--;
        }
    }
    while (j > 0) {
        idx.push(j - 1);
        j--;
    }
    return idx.sort((p, q) => p - q);
}

// Benachbarte DB-Glyphen zu einer Fundstelle zusammenfassen. Ein ersetztes
// Zeichen (etwa eine Pause) reißt im Alignment oft die Nachbarn mit (eine
// vertauschte Halbe daneben) – ohne Bündelung stünden dort zwei, drei Kästchen
// statt eines. Zusammengefasst wird, was in derselben Notenzeile (ähnliches y)
// dicht beieinander liegt.
function clusterIndices(fpPage, idxs) {
    const items = idxs
        .map((k) => ({ k, x: fpPage.x[k], y: fpPage.y[k] }))
        .sort((a, b) => a.y - b.y || a.x - b.x);
    const clusters = [];
    for (const it of items) {
        const c = clusters.find(
            (cl) =>
                it.y >= cl.yMin - 14 &&
                it.y <= cl.yMax + 14 &&
                it.x >= cl.xMin - 26 &&
                it.x <= cl.xMax + 26,
        );
        if (c) {
            c.ks.push(it.k);
            c.xMin = Math.min(c.xMin, it.x);
            c.xMax = Math.max(c.xMax, it.x);
            c.yMin = Math.min(c.yMin, it.y);
            c.yMax = Math.max(c.yMax, it.y);
        } else {
            clusters.push({ ks: [it.k], xMin: it.x, xMax: it.x, yMin: it.y, yMax: it.y });
        }
    }
    return clusters;
}

// Die abweichenden Stellen als Kästen – je Fundstelle einer, auf BEIDEN Seiten:
//   print    – in Druck-Koordinaten (DB-Position + Verschiebung), mit Seitennr.
//   original – in Koordinaten der DB-Notensatz-PDF (für den Vergleichs-Dialog).
// So markieren beide Overlays dieselbe Stelle.
export function diffGlyphMarks(placement, fpPage, dx, dy, page) {
    const clusters = clusterIndices(fpPage, mismatchDbIndices(placement.seq, fpPage.seq));
    const PAD = 8;
    const TOP = 15;
    const BOT = 6;
    const rect = (c, ox, oy) => ({
        x: c.xMin + ox - PAD,
        y: c.yMin + oy - TOP,
        w: c.xMax - c.xMin + 2 * PAD,
        h: c.yMax - c.yMin + TOP + BOT,
    });
    return {
        print: clusters.map((c) => ({ page, rect: rect(c, dx, dy) })),
        original: clusters.map((c) => ({ rect: rect(c, 0, 0) })),
    };
}

// Beste DB-Fassung zu einer Platzierung suchen.
//
// `candidates`: [{ lied, fpPage }] – alle in Frage kommenden DB-Fassungen (bei
// einer Liednummer mit Übersetzung sind das mehrere). Entschieden wird über die
// Geometrie: Die richtige Fassung liegt praktisch bei 0, die falsche bei ~7–17 pt.
// Genau das trennt „deutscher Notensatz" von „englischem Notensatz".
export function pickBestCandidate(placement, candidates) {
    const scored = [];
    for (const c of candidates) {
        const a = alignPlacement(placement, c.fpPage);
        if (a.match === 'none') continue;
        scored.push({ ...c, ...a });
    }
    if (!scored.length) return { best: null, runnerUp: null };
    // Exakte Folge schlägt Anfangs-Treffer; danach entscheidet die Geometrie.
    scored.sort(
        (a, b) =>
            (a.match === 'exact' ? 0 : 1) - (b.match === 'exact' ? 0 : 1) ||
            a.residual - b.residual,
    );
    return { best: scored[0], runnerUp: scored[1] || null };
}

// --- Übereinanderliegende Notensätze ---------------------------------------

// Kleinste Ebene, die beim Zerlegen zählt – darunter ist ein Treffer Zufall.
const MIN_LAYER_GLYPHS = 8;

// Glyphen [from, to) einer Platzierung als eigene Platzierung.
function slicePlacement(placement, from, to) {
    return {
        ...placement,
        seq: placement.seq.slice(from, to),
        items: placement.items
            .filter((i) => i.off >= from && i.off < to)
            .map((i) => ({ ...i, off: i.off - from })),
    };
}

// Eine Platzierung in übereinanderliegende Notensätze zerlegen.
//
// Liegen im Satz zwei Rahmen mit Notensatz übereinander, teilen sie sich oft
// EINE Kopie der Notenschrift – groupMusicPlacements sieht dann nur eine
// Platzierung, deren Folge die beiden Dateien hintereinander enthält (jeder
// Rahmen wird am Stück gezeichnet, der untere zuerst). Seite 81 (Lied 259): 88
// Notenzeichen, zweimal die 44 der DB-Datei, deckungsgleich. Als Ganzes passt
// das zu keiner Datei – der Check meldete „alter Export verknüpft", obwohl das
// Druckbild stimmt.
//
// Abgeschält werden vorne und hinten Stücke, die exakt so lang sind wie eine
// Kandidaten-Datei und zu ihr passen; die Schnittstelle muss ein Item-Anfang
// sein (ein Text-Item stammt immer aus genau einem Rahmen). Was übrig bleibt
// und zu keiner Datei passt, ist eine eigene Ebene ohne Treffer – meist der
// alte Export.
//
// Ergebnis: Ebenen von unten nach oben ([{ placement, best }], `best` wie bei
// pickBestCandidate oder null), oder null, wenn sich nichts zerlegen lässt.
export function splitStackedPlacement(placement, candidates) {
    const lens = [...new Set(candidates.map((c) => c.fpPage?.seq?.length || 0))].filter(
        (n) => n >= MIN_LAYER_GLYPHS,
    );
    const matchOf = (pl) => {
        const { best } = pickBestCandidate(pl, candidates);
        return best && (best.match === 'exact' || best.match === 'fuzzy') ? best : null;
    };
    const peel = (pl) => {
        const whole = matchOf(pl);
        if (whole?.match === 'exact') return [{ placement: pl, best: whole }];
        const n = pl.seq.length;
        const starts = new Set(pl.items.map((i) => i.off));
        for (const len of lens) {
            if (n - len < MIN_LAYER_GLYPHS) continue;
            if (starts.has(len)) {
                const front = slicePlacement(pl, 0, len);
                const best = matchOf(front);
                if (best) return [{ placement: front, best }, ...peel(slicePlacement(pl, len, n))];
            }
            if (starts.has(n - len)) {
                const back = slicePlacement(pl, n - len, n);
                const best = matchOf(back);
                if (best)
                    return [...peel(slicePlacement(pl, 0, n - len)), { placement: back, best }];
            }
        }
        return [{ placement: pl, best: whole }];
    };
    const layers = peel(placement);
    return layers.length > 1 && layers.some((l) => l.best) ? layers : null;
}
