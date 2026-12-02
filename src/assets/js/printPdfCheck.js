// Sicherheitsnetz-Prüfung der fertigen Druck-PDF gegen die Datenbank.
//
// Hintergrund: Aus dem CSV-Export baut ein externer Prozess (InDesign) die
// druckfertige PDF. Dabei können sich menschliche Fehler einschleichen (falsche
// Liednummer, vertippte Strophe, fehlendes/ vertauschtes Lied, falsche Jahres-
// zahl in der Fußzeile …). Diese Datei liest den Text-Layer der PDF aus und
// vergleicht ihn mit dem, was der Export aus den aktuellen „genommenen" Liedern
// erzeugen würde.
//
// WICHTIG – was NICHT geprüft werden kann:
//   * Strophe 1 (und ggf. Strophe 2) stehen als Vektor-Grafik unter den Noten
//     (die Optima-Schrift wurde beim „Microsoft Print to PDF" in Pfade
//     umgewandelt) und haben KEINEN Text-Layer. Geprüft werden daher nur die
//     Liednummer, die Textstrophen 2..n und die Fußzeile.
//   * Die Noten selbst.
//
// Der Musiksatz liegt als Font mit Private-Use-Glyphen (SMuFL, U+E000–U+F8FF)
// vor – diese Items werden herausgefiltert, sodass nur echter Text (Optima)
// übrig bleibt: die große Liednummer oben, die hängenden Strophen-Nummern am
// linken Rand, die Strophentexte und die Fußzeile.

import { resolveLiednummer2026, similarity, status_mapping } from '@/assets/js/utils';
import { buildFooter, melodyCopyrightPlacement } from '@/assets/js/authorFormat';
import { isGenommen } from '@/assets/js/gesangbuchChecks';
import { pageCoveredInk } from '@/assets/js/coveredInk';
import {
    groupMusicPlacements,
    isMusicGlyphString,
    pageLineSegments,
} from '@/assets/js/notenFingerprint';

// --- Text-Normalisierung ---------------------------------------------------

// Vergleichsform eines Textes: typografische Zeichen vereinheitlichen, Silben-
// trenner/Soft-Hyphen entfernen, Whitespace zusammenfassen. Groß-/Kleinschrei-
// bung bleibt erhalten (ein Unterschied wird über similarity() als „geringfügig"
// eingestuft, nicht als harter Fehler).
export function canon(s) {
    return (s || '')
        .normalize('NFC')
        .replace(/[¬­]/g, '') // ¬ Silbentrenner, soft hyphen
        .replace(/[’‘‛]/g, "'")
        .replace(/[“”„‟]/g, '"')
        .replace(/[–—−]/g, '-')
        .replace(/[\p{Zs}\s]+/gu, ' ')
        .trim();
}

// Strophentext eines DB-Strophenobjekts (bevorzugt `strophe`, Fallback `text`).
function dbVerseText(strophe) {
    return strophe?.strophe ?? strophe?.text ?? '';
}

// Ein Item ist „Rauschen", wenn es (nach Entfernen von Whitespace) leer ist oder
// ausschließlich aus Private-Use-Glyphen besteht (Notensatz-Font).
function isNoise(str) {
    const s = (str || '').replace(/\s/g, '');
    if (!s) return true;
    for (const ch of s) {
        const c = ch.codePointAt(0);
        if (!(c >= 0xe000 && c <= 0xf8ff)) return false;
    }
    return true;
}

function median(nums) {
    if (!nums.length) return 0;
    const s = [...nums].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Führende Ganzzahl (für Reihenfolge-Vergleich). "12a" -> 12, "" -> null.
export function numInt(v) {
    const m = String(v ?? '').match(/\d+/);
    return m ? parseInt(m[0], 10) : null;
}

// Vergleichsschlüssel einer Liednummer (führende Nullen weg, Suffix klein).
// "001" -> "1", "12a" -> "12a".
export function numKey(v) {
    const m = String(v ?? '').match(/^\s*0*(\d+)\s*([a-zA-Z]?)/);
    if (!m)
        return String(v ?? '')
            .trim()
            .toLowerCase();
    return `${m[1]}${(m[2] || '').toLowerCase()}`;
}

function statusLabel(status) {
    return status_mapping[status] || status || '—';
}

function trunc(s, n = 90) {
    const t = canon(s);
    return t.length > n ? t.slice(0, n) + '…' : t;
}

// --- Fußzeilen-Vergleich ---------------------------------------------------

const FOOTER_LABEL =
    /^\s*(Text und Melodie|Melodie und Satz|Melodie und Rechte|Text|Melodie|Satz|Anmerkung|Übersetzung|Übertragung|Rechte|Quelle|Kanon)\s*:/i;
const FOOTER_COPYRIGHT = /^\s*©/;
// Eigene Zeile für das Melodie-Copyright: „Musik © …" (Issue #123).
const FOOTER_MUSIC_COPYRIGHT = /^\s*Musik\s*©/i;
// Fußzeilen-Labels, die buildFooter NICHT erzeugt und die daher nicht gegen die
// DB geprüft werden können (rein informativ).
const FOOTER_UNVERIFIABLE = /^\s*(Anmerkung|Quelle|Kanon)\s*:/i;
// „musik" ist das Label der Melodie-Copyright-Zeile. Wie die anderen Labels
// zählt es nicht zum Inhalt – ob die Zeile richtig gesetzt ist, prüft der
// eigene Check „copyright-scope".
const FOOTER_LABEL_WORDS =
    /\b(text|melodie|satz|und|rechte|übersetzung|übertragung|quelle|kanon|anmerkung|musik)\b/gi;

// Beginnt diese Zeile die Fußzeile eines Liedes („Text: …", „© …", „Musik © …")?
function isFooterLine(line) {
    return (
        FOOTER_LABEL.test(line.text) ||
        FOOTER_COPYRIGHT.test(line.text) ||
        FOOTER_MUSIC_COPYRIGHT.test(line.text)
    );
}

// Sprach-Überschrift über einem fremdsprachigen Lied („ENGLISCH", klein und in
// Versalien über der Liednummer, Seite 16). Sie ist weder Strophe noch Fußzeile
// und wird vor der Zerlegung herausgenommen – sonst gilt sie als Textblock ohne
// Strophennummer. Geprüft wird sie trotzdem (Check „Sprach-Kennzeichnung"),
// deshalb auch in falscher Schreibweise erkennen („Englisch").
const LANGUAGE_LABEL =
    /^\s*(DEUTSCH|ENGLISCH|FRANZÖSISCH|SPANISCH|ITALIENISCH|PORTUGIESISCH|NIEDERLÄNDISCH|LATEINISCH|LATEIN|RUSSISCH|POLNISCH|SCHWEDISCH|NORWEGISCH|DÄNISCH|FINNISCH|UNGARISCH|TSCHECHISCH|HEBRÄISCH|GRIECHISCH|SUAHELI|SWAHILI)\s*$/iu;
// Sollgrad der Sprach-Überschrift (wie die Fußzeile).
const LANGUAGE_LABEL_PT = 7;
const LANGUAGE_LABEL_TOL = 0.1;
function isLanguageLabel(line) {
    return LANGUAGE_LABEL.test(line.text);
}

// Signatur einer Fußzeile für den Vergleich: nur Buchstaben+Ziffern, ohne
// Label-Wörter, ohne Jahres-Dekoration (* + – ( )). Dadurch ist der Vergleich
// unabhängig davon, dass der Druck „(*1650 +1680)" statt „(1650–1680)" setzt und
// ob „Text und Melodie" zusammengefasst oder getrennt gedruckt wird.
export function footerSignature(footerText, { dropUnverifiable = true } = {}) {
    const lines = String(footerText || '').split('\n');
    const kept = dropUnverifiable ? lines.filter((l) => !FOOTER_UNVERIFIABLE.test(l)) : lines;
    return kept
        .join(' ')
        .normalize('NFC')
        .toLowerCase()
        .replace(FOOTER_LABEL_WORDS, ' ')
        .replace(/[^\p{L}\p{N}]+/gu, '');
}

// "XX" (erste Hälfte == zweite Hälfte) zu "X" reduzieren. So gilt die gedruckte
// getrennte Form ("Text: X / Melodie: X") als gleichwertig zur zusammengefassten
// buildFooter-Form ("Text und Melodie: X"), wenn Text- und Melodie-Autor gleich
// sind – kein Fehlalarm für rein kosmetisches Zusammenfassen/Trennen.
function collapseHalf(sig) {
    if (sig && sig.length % 2 === 0) {
        const half = sig.length / 2;
        if (sig.slice(0, half) === sig.slice(half)) return sig.slice(0, half);
    }
    return sig;
}

// True, wenn die berechnete und die gedruckte Fußzeile fachlich übereinstimmen.
export function footerSignaturesMatch(expected, pdf) {
    const e = footerSignature(expected);
    const p = footerSignature(pdf);
    if (e === p) return true;
    return collapseHalf(e) === collapseHalf(p);
}

// --- PDF-Text extrahieren --------------------------------------------------

// Liest die Text-Items einer Seite (ohne Notensatz-Rauschen) und liefert sie mit
// Position (x, yTop von oben) und Schriftgröße zurück.
//
// Bewusst NICHT über die Position der Notensatz-Glyphen gehen: verschiedene
// pdf.js-Versionen melden für sie unterschiedliche Grundlinien (2.9 setzt sie an
// den Seitenkopf, 4.x an die Notenzeile). Der Seiten-Übergang in extractPdfSongs
// orientiert sich deshalb an der Liednummer, die in jeder Version dort sitzt, wo
// sie gedruckt ist.
async function extractPageItems(page) {
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const items = [];
    const offPage = [];
    const musicItems = []; // für den Notensatz-Abgleich (notenFingerprint.js)
    let musicCount = 0; // Notensatz-Glyphen AUF der Seite → hier beginnt ein Lied
    let musicTop = null;
    for (const it of content.items) {
        if (typeof it.str !== 'string') continue;
        const t = it.transform;
        const x = t[4];
        const yTop = viewport.height - t[5]; // von oben, damit Lesereihenfolge = aufsteigend
        const inPage = x >= 0 && x <= viewport.width && yTop >= 0 && yTop <= viewport.height;

        if (isNoise(it.str)) {
            // Der platzierte Notensatz ragt weit über seinen Rahmen hinaus (x von
            // −265 bis 556 auf einer 312 pt breiten Seite); InDesign beschneidet
            // ihn. Gezählt wird deshalb nur, was wirklich auf der Seite steht –
            // sonst „hätte" auch eine reine Textseite Noten (Seite 143).
            if (inPage && it.str.replace(/\s/g, '')) {
                musicCount++;
                if (musicTop == null || yTop < musicTop) musicTop = yTop;
            }
            // Reihenfolge des Content-Streams beibehalten: Sie ist die Reihenfolge,
            // in der auch die Notensatz-PDF ihre Glyphen schreibt, und damit die
            // Grundlage des Vergleichs.
            if (isMusicGlyphString(it.str)) {
                musicItems.push({
                    str: it.str.replace(/\s/g, ''),
                    x,
                    yTop,
                    font: it.fontName || '',
                });
            }
            continue;
        }

        const item = {
            str: it.str,
            x,
            yTop,
            width: it.width || 0,
            size: Math.abs(t[3]) || it.height || 0,
            font: it.fontName || '', // pdf.js-interne Id, je Seite eindeutig
        };
        // Text außerhalb der Seite wird nicht gedruckt und darf den Satz nicht
        // verfälschen. Der platzierte Notensatz ist breiter als sein Rahmen;
        // InDesign beschneidet ihn, im Text-Layer stehen die abgeschnittenen
        // Reste aber weiter drin – bei Lied 80 die Strophenzähler „1." / „2."
        // des Notensatzes bei x = 357 und 455 auf einer 312 pt breiten Seite.
        // Ungeprüft ignorieren wäre falsch: Genauso könnte hier eine Strophe
        // aus dem Rahmen gelaufen und damit aus dem Druck gefallen sein. Also
        // aussortieren UND melden (Check „Text außerhalb des Druckbereichs").
        if (inPage) items.push(item);
        else offPage.push(item);
    }
    return {
        items,
        offPage: dropForeignNotationText(offPage, musicItems, viewport),
        musicItems,
        musicCount,
        musicTop,
        width: viewport.width,
        height: viewport.height,
    };
}

// --- Satzfarbe der Liednummer ---------------------------------------------
//
// Läuft ein Lied auf die Folgeseite um, steht dort seit November 2026 die
// Lied- und Choralbuchnummer noch einmal – in Grau statt im Schwarz der
// Liednummer (Seite 198: „135" / „86" für „Ein neuer Tag beginnt"). Der
// Text-Layer kennt keine Farbe, die steht nur im Content-Stream. Deshalb hier
// den Operator-Strom durchgehen, die Füllfarbe mitführen (inkl. save/restore)
// und je showText festhalten, welcher Text in welcher Farbe gezeichnet wurde.

// pdf.js 2.9 liefert die Füllfarbe als [r, g, b] (0–255), neuere Versionen als
// Hex-String – beides in [r, g, b] umrechnen.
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

// Grau = unbunt und deutlich heller als die Satzfarbe der Liednummer (Schwarz
// ist im Druck ein sattes Dunkelgrau, rund 44/46/53; das Grau 155/156/159).
export function isGreyColor(rgb) {
    if (!rgb) return null;
    const lo = Math.min(...rgb);
    const hi = Math.max(...rgb);
    return hi - lo <= 40 && lo >= 100 && hi <= 235;
}

// Liste der gezeichneten Texte einer Seite in Content-Stream-Reihenfolge:
// [{ str, rgb }]. null, wenn die Seite keinen Operator-Strom liefert (Tests,
// fremde PDF-Objekte) – dann bleibt die Farbe unbekannt.
async function textRunColors(page) {
    if (typeof page.getOperatorList !== 'function') return null;
    let ops;
    try {
        ops = await page.getOperatorList();
    } catch {
        return null;
    }
    const runs = [];
    const stack = [];
    let fill = [0, 0, 0];
    for (let i = 0; i < ops.fnArray.length; i++) {
        const fn = ops.fnArray[i];
        const args = ops.argsArray[i];
        if (fn === OPS.save) stack.push(fill);
        else if (fn === OPS.restore) fill = stack.pop() || fill;
        else if (fn === OPS.setFillRGBColor) fill = rgbOf(args) || fill;
        else if (fn === OPS.showText) {
            const glyphs = Array.isArray(args?.[0]) ? args[0] : [];
            const str = glyphs
                .map((g) => (g && typeof g === 'object' ? g.unicode || '' : ''))
                .join('');
            if (str.trim()) runs.push({ str: str.trim(), rgb: fill });
        }
    }
    return runs;
}

// Die Operator-Ids aus pdf.js' OPS-Tabelle, die textRunColors braucht. Die
// PDF kommt aus vue-pdf-embed (eigene pdf.js-Instanz) – statt dafür eine
// zweite pdf.js zu laden, stehen die Ids hier fest. Sie sind seit pdf.js 1.x
// unverändert (die Tabelle wird nur hinten erweitert).
// pageLineSegments (Taktstriche und gefüllte Formen, notenFingerprint.js)
// braucht dazu die Pfad- und Mal-Operatoren.
const OPS = {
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
    showText: 44,
    setFillRGBColor: 59,
    setLineWidth: 2,
    setGState: 9,
    clip: 29,
    eoClip: 30,
    setFillColorN: 55,
    paintFormXObjectBegin: 74,
    paintFormXObjectEnd: 75,
    constructPath: 91,
};

// Vektorgrafik einer Seite mit Notensatz – daraus liest der Notensatz-Abgleich
// die gedruckten Taktstriche (`vertical`) und die gefüllten Formen (`shapes`:
// Liedtext unter den Noten, Bögen) und die von weißen Flächen verdeckten
// Stellen (`covered`, siehe coveredInk.js). null, wenn die Seite keinen
// Operator-Strom liefert; die Prüfungen entfallen dann.
async function pageVectors(page) {
    if (typeof page.getOperatorList !== 'function') return null;
    try {
        const { vertical, shapes } = await pageLineSegments(page, OPS);
        let covered = [];
        try {
            covered = await pageCoveredInk(page, OPS);
        } catch {
            covered = [];
        }
        return { vertical, shapes, covered };
    } catch {
        return null;
    }
}

// Zahl-Items (Lied-/Choralbuchnummer-Kandidaten) mit `grey` (true/false)
// versehen. Zugeordnet wird über den Text: Das k-te Item mit Text „135" ist der
// k-te showText mit „135" – Text-Layer und Operator-Strom laufen beide in
// Content-Stream-Reihenfolge. Passt die Anzahl nicht zusammen, bleibt die
// Farbe dieser Zahl unbekannt (`grey` undefiniert), statt zu raten.
async function annotateNumberColors(page, numberItems) {
    if (!numberItems.length) return;
    const runs = await textRunColors(page);
    if (!runs) return;
    const byStr = new Map();
    for (const r of runs) {
        if (!byStr.has(r.str)) byStr.set(r.str, []);
        byStr.get(r.str).push(r);
    }
    const seen = new Map();
    for (const it of numberItems) {
        const s = it.str.trim();
        const list = byStr.get(s) || [];
        const sameStr = numberItems.filter((i) => i.str.trim() === s).length;
        if (list.length !== sameStr) continue;
        const k = seen.get(s) || 0;
        seen.set(s, k + 1);
        it.grey = isGreyColor(list[k].rgb);
    }
}

// Text neben der Seite, der zu einem FREMDEN Notensatz gehört. Die Einzelseiten
// werden aus Doppelseiten exportiert; im Text-Layer steht dann oft der komplette
// Notensatz der Nachbarseite – vollständig neben der Seite (Seite 11: alle 58
// Glyphen bei x = 344…561 auf einer 312 pt breiten Seite, Seite 104: bei
// x = −265…−41). Dessen Beschriftungen in Textschrift (Wiederholungsklammern
// „1." / „2.", Triolen-„3") galten als „Text außerhalb des Druckbereichs",
// obwohl sie auf der Nachbarseite ganz normal gedruckt werden. Aussortiert wird
// nur, was im Kasten eines Notensatzes liegt, von dem KEINE Glyphe auf der
// Seite steht – eine aus dem Rahmen gelaufene Strophe bleibt ein Befund.
function dropForeignNotationText(offPage, musicItems, viewport) {
    if (!offPage.length) return offPage;
    const inPage = (i) =>
        i.x >= 0 && i.x <= viewport.width && i.yTop >= 0 && i.yTop <= viewport.height;
    const byFont = new Map();
    for (const m of musicItems) {
        if (!byFont.has(m.font)) byFont.set(m.font, []);
        byFont.get(m.font).push(m);
    }
    const PAD = 15;
    const boxes = [...byFont.values()]
        .filter((ms) => !ms.some(inPage))
        .map((ms) => ({
            x0: Math.min(...ms.map((m) => m.x)) - PAD,
            x1: Math.max(...ms.map((m) => m.x)) + PAD,
            y0: Math.min(...ms.map((m) => m.yTop)) - PAD,
            y1: Math.max(...ms.map((m) => m.yTop)) + PAD,
        }));
    return offPage.filter(
        (i) => !boxes.some((b) => i.x >= b.x0 && i.x <= b.x1 && i.yTop >= b.y0 && i.yTop <= b.y1),
    );
}

// Text, der zum Notensatz gehört, nicht zum Lied: Der platzierte Notensatz
// bringt eigene Beschriftungen mit, allen voran die Wiederholungs-Klammern
// („1." und „2." über dem Schlusstakt, Lied 81 / Seite 115). Sie stehen mitten
// auf der Seite und sind gedruckt – wegwerfen per Seitenrand geht also nicht.
// Ohne Filter liest splitVerses die Zeile „1. 2." als „Strophe 1 mit dem Text
// «2.»".
//
// Unterschieden wird über die Schrift: Strophen, Fußzeile und die hängenden
// Strophennummern stehen in der Textschrift, alles aus dem Notensatz in dessen
// eigener Schrift. Die Position hilft nicht – pdf.js 2.9 meldet für die
// Noten-Glyphen unbrauchbare Koordinaten (x von −265 bis 564 auf einer 312 pt
// breiten Seite), ein „liegt im Notenbild"-Test wäre also nicht verlässlich.
//
// Verworfen wird nur Text OHNE Buchstaben (Ziffern/Satzzeichen) in einer fremden
// Schrift – eine hängende Strophennummer steht in der Textschrift und bleibt
// damit erhalten. Findet sich gar keine Textschrift (Seite ohne Strophen), ist
// eine einzelne Zahl ohnehin keine Strophennummer und fliegt ebenfalls raus.
function dropNotationItems(items) {
    const hasLetter = (i) => /\p{L}/u.test(i.str);
    const counts = new Map();
    for (const i of items) {
        if (hasLetter(i)) counts.set(i.font, (counts.get(i.font) || 0) + 1);
    }
    let bodyFont = null;
    let best = 0;
    for (const [font, n] of counts) {
        if (n > best) {
            best = n;
            bodyFont = font;
        }
    }
    return items.filter((i) => hasLetter(i) || (bodyFont != null && i.font === bodyFont));
}

// Kasten für einen Befund, der (teilweise) außerhalb der Seite liegt: auf die
// Seite geklemmt, damit das Overlay ihn an der Kante zeigt, statt ins Leere zu
// zeichnen. Mindestgröße, falls der Kasten dabei auf null zusammenfällt.
function clampRectToPage(rect, width, height) {
    const MIN = 6;
    const x0 = Math.min(Math.max(rect.x, 0), width);
    const y0 = Math.min(Math.max(rect.y, 0), height);
    const w = Math.max(Math.min(Math.max(rect.x + rect.w, 0), width) - x0, MIN);
    const h = Math.max(Math.min(Math.max(rect.y + rect.h, 0), height) - y0, MIN);
    return { x: Math.min(x0, width - w), y: Math.min(y0, height - h), w, h };
}

// Erkennt die beiden Zahlen am oberen Außenrand einer Liedseite:
//   * die große obere Zahl  = gb2026-Liednummer
//   * die kleinere darunter = Choralbuchnummer (optional)
// Beide stehen in derselben (linken oder rechten) Randspalte über dem Notensatz;
// der Musiksatz selbst ist bereits als Rauschen herausgefiltert.
//
// Der Liedblock rutscht nach unten, wenn oben noch der Strophenrest des
// vorherigen Liedes steht (siehe extractPdfSongs) – ein enges Fenster am
// Seitenkopf würde die Nummern dann verlieren. Erkannt wird die Liednummer
// deshalb über ihren Schriftgrad: Sie ist deutlich größer gesetzt als der
// Fließtext. Die Choralbuchnummer hat dagegen fast Fließtextgröße und wird
// relativ zur Liednummer gesucht (gleiche Randspalte, direkt darunter).
//
// In dieses Fenster ragt allerdings der Notensatz hinein: Er bringt eigene
// Ziffern mit (Triolen-„3", Taktzahlen, Fingersätze), die keine Private-Use-
// Glyphen sind und deshalb nicht als Rauschen wegfallen. Auf Seite 150 (Lied
// 275) steht so eine Triolen-3 zwischen Lied- und Choralbuchnummer und wurde
// als Choralbuchnummer gelesen. Unterschieden wird über Schrift und Grad: Lied-
// und Choralbuchnummer stehen im selben Stil (nur kleiner gesetzt), die
// Notensatz-Ziffern in dessen eigener Schrift und deutlich kleiner.
// Zwei Items an (fast) derselben Stelle im selben Grad: Das später im Content-
// Stream gezeichnete liegt obenauf und ist das sichtbare. So entstehen
// Korrekturen im Satz – auf Seite 106 (Lied 74) liegt die neue „225" über der
// alten, verdeckten „226", beide stehen im Text-Layer.
function isCoveredBy(a, b) {
    return (
        Math.abs(a.x - b.x) < 2 && Math.abs(a.yTop - b.yTop) < 2 && Math.abs(a.size - b.size) < 0.5
    );
}

// Größter Abstand Liednummer → Choralbuchnummer (Oberkante zu Oberkante).
const CHORAL_MAX_GAP = 60;

export function detectNumbers(items, pageHeight, sizeHint) {
    // Keine Grenze nach Position: Rutscht der Liedblock wegen eines langen
    // Strophenüberhangs nach unten, kann er bis in die untere Seitenhälfte
    // reichen (Seite 107, Lied 279: Liednummer bei y=228, Choralbuchnummer bei
    // y=249 auf einer 482 pt hohen Seite). Eine Grenze bei der Hälfte schnitt
    // dort die Choralbuchnummer ab („DB-Choralbuchnummer fehlt im PDF"), eine
    // Zeile mehr Überhang hätte auch die Liednummer gekostet. Erkannt wird die
    // Liednummer allein am Schriftgrad.
    const candidates = items.filter((i) => /^\d{1,3}[a-zA-Z]?$/.test(i.str.trim()));
    // Verdeckte Nummern aussortieren (items stehen in Content-Stream-Reihenfolge)
    // und mit der Nummer, die sie verdeckt, zurückgeben – gemeldet werden sie
    // als Satz-Überbleibsel (Check „Verdeckte Nummer").
    const covered = [];
    candidates.forEach((item, k) => {
        const by = candidates.slice(k + 1).find((b) => isCoveredBy(item, b));
        if (by) covered.push({ item, by });
    });
    const coveredItems = covered.map((c) => c.item);
    const nums = candidates.filter((i) => !coveredItems.includes(i));
    const large = nums
        .filter((i) => i.size >= sizeHint * 1.4)
        .sort((a, b) => b.size - a.size || a.yTop - b.yTop);
    // Nur Zahlen im Grad der Liednummer. Auf Seiten mit kaum Fließtext liegt
    // sizeHint niedrig, und die (immer graue) Choralbuchnummer ginge sonst als
    // „große graue Zahl" = Wiederholung durch (Seite 642: „219" unter „453").
    const big = large.filter((i) => i.size >= large[0].size * 0.8);
    // Graue Nummer = Wiederholung auf der Folgeseite eines umbrochenen Liedes
    // (siehe annotateNumberColors), keine Liednummer. Ohne Farbinformation
    // (`grey` undefiniert) gilt jede große Zahl als Liednummer – extractPdfSongs
    // erkennt die Wiederholung dann an der Nummer selbst.
    const numberItem = big.find((i) => i.grey !== true) || null;
    const contItem = big.find((i) => i.grey === true) || null;
    const taken = [numberItem, contItem];
    const choralItem = numberItem ? choralBelow(numberItem, nums, taken) : null;
    const contChoralItem = contItem ? choralBelow(contItem, nums, [...taken, choralItem]) : null;
    return { numberItem, choralItem, contItem, contChoralItem, covered };
}

// Die Choralbuchnummer zu einer Liednummer. Kandidaten: gleiche Randspalte,
// direkt unter der Liednummer, kleiner als sie – aber nicht winzig
// (Choralbuchnummer 11 pt zu Liednummer 20 pt, Notensatz-Ziffern rund 6 pt).
// Der nächstliegende gewinnt.
function choralBelow(numberItem, nums, exclude) {
    const below = nums
        .filter(
            (i) =>
                !exclude.includes(i) &&
                i.size < numberItem.size &&
                i.size >= numberItem.size * 0.4 &&
                Math.abs(i.x - numberItem.x) < 40 &&
                i.yTop > numberItem.yTop &&
                i.yTop - numberItem.yTop < CHORAL_MAX_GAP,
        )
        .sort((a, b) => a.yTop - b.yTop);
    // Schrift der Liednummer bevorzugt; sonst der nächstliegende Kandidat,
    // damit ein anderer Satz der Nummern die Erkennung nicht ganz verliert.
    return below.find((i) => i.font === numberItem.font) || below[0] || null;
}

// Items zu Zeilen gruppieren (nach yTop mit Toleranz), innerhalb der Zeile nach x
// sortieren und den Zeilentext rekonstruieren.
function groupLines(items, sizeHint) {
    const tol = Math.max(2.5, sizeHint * 0.6);
    const sorted = [...items].sort((a, b) => a.yTop - b.yTop || a.x - b.x);
    const lines = [];
    for (const it of sorted) {
        const last = lines[lines.length - 1];
        if (last && Math.abs(it.yTop - last.yTop) <= tol) {
            last.items.push(it);
        } else {
            lines.push({ yTop: it.yTop, items: [it] });
        }
    }
    for (const line of lines) {
        line.items.sort((a, b) => a.x - b.x);
        line.x = line.items[0].x;
        line.size = median(line.items.map((i) => i.size));
        line.text = buildLineText(line.items);
    }
    return lines.filter((l) => l.text.trim() !== '');
}

// Zeilentext aus den Items zusammensetzen; Leerzeichen nur bei echter x-Lücke.
function buildLineText(items) {
    let out = '';
    let prev = null;
    for (const it of items) {
        if (prev) {
            const gap = it.x - (prev.x + prev.width);
            const needSpace =
                gap > (prev.size || 10) * 0.15 && !/\s$/.test(out) && !/^\s/.test(it.str);
            if (needSpace) out += ' ';
        }
        out += it.str;
        prev = it;
    }
    return out.replace(/[ \t]+/g, ' ').trim();
}

// Zeilen einer Verszeile am Zeilenende de-silbentrennen und zusammenfügen.
function joinDehyphen(lines) {
    let out = '';
    for (let i = 0; i < lines.length; i++) {
        const seg = lines[i].trim();
        if (i === 0) {
            out = seg;
        } else if (/[-­]$/.test(out)) {
            out = out.replace(/[-­]$/, '') + seg;
        } else {
            out = out + ' ' + seg;
        }
    }
    return out;
}

// Body-Zeilen in Strophen zerlegen. Eine Strophe beginnt mit einer hängenden
// 1–2-stelligen Nummer (am linken Rand). Vers 1 steht im Notensatz und taucht
// hier nicht auf – die Nummerierung startet daher üblicherweise bei 2 (oder 3,
// wenn zwei Strophen im Notensatz stehen). Strophen, vor denen im Satz die
// Nummer fehlt, bekommen `num: null`.
function splitVerses(bodyLines) {
    const verses = [];
    let cur = null;
    for (const line of bodyLines) {
        const withText = line.text.match(/^\s*(\d{1,2})[.)]?\s+(\S.*)$/);
        const onlyNum = line.text.match(/^\s*(\d{1,2})[.)]?\s*$/);
        if (withText || onlyNum) {
            // `textLines` läuft synchron zu `lines` (Zeilentext ohne die
            // hängende Nummer) – compareVerses schneidet daran, wenn an einer
            // Strophe eine unnummerierte Folgestrophe klebt.
            cur = {
                num: parseInt((withText || onlyNum)[1], 10),
                textLines: [withText ? withText[2] : ''],
                lines: [line],
            };
            verses.push(cur);
        } else if (cur) {
            cur.textLines.push(line.text);
            cur.lines.push(line);
        } else {
            // Textzeilen, vor denen keine hängende Nummer steht. Im Satz muss
            // jede Textstrophe eine bekommen (2., 3., …) – fehlt sie, landen die
            // Zeilen hier. Die Nummer bleibt offen; compareVerses() erschließt
            // sie (Position im Satz / Textähnlichkeit zur DB) und meldet die
            // fehlende Nummer als Fehler.
            cur = { num: null, textLines: [line.text], lines: [line] };
            verses.push(cur);
        }
    }
    for (const v of verses) {
        v.text = joinDehyphen(v.textLines);
        v.box = boxOfLines(v.lines);
    }
    // Leere „Strophen" (z. B. eine irrtümlich als Marker erkannte Kolumnenziffer)
    // wieder verwerfen.
    return verses.filter((v) => v.text.trim() !== '');
}

// Bounding-Box (in PDF-Punkten, Ursprung oben-links) einer Item-Liste. Die
// Glyphen reichen von der Grundlinie um ~0.8·Größe nach oben und ~0.25 nach unten.
export function bboxOfItems(items) {
    let x0 = Infinity,
        y0 = Infinity,
        x1 = -Infinity,
        y1 = -Infinity;
    for (const it of items) {
        const asc = it.size * 0.9;
        const desc = it.size * 0.3;
        if (it.x < x0) x0 = it.x;
        if (it.x + it.width > x1) x1 = it.x + it.width;
        if (it.yTop - asc < y0) y0 = it.yTop - asc;
        if (it.yTop + desc > y1) y1 = it.yTop + desc;
    }
    if (!Number.isFinite(x0)) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// Box (mit Seitennummer) über die Items mehrerer Zeilen; nutzt die Seite der
// ersten Zeile (mehrseitige Strophen sind selten – dann Kasten auf Seite 1).
function boxOfLines(lines) {
    if (!lines || !lines.length) return null;
    const page = lines[0].page;
    const items = lines.filter((l) => l.page === page).flatMap((l) => l.items);
    const rect = bboxOfItems(items);
    return rect ? { page, rect } : null;
}

// Kasten dort, wo die Liednummer stehen müsste (Kopfsteg außen: gerade Seiten
// links, ungerade rechts) – als Anker für den Befund „Liednummer fehlt".
function expectedNumberRect(page, width) {
    const w = 40;
    return { x: page % 2 === 0 ? 6 : width - w - 6, y: 30, w, h: 34 };
}

// Ab diesem senkrechten Abstand (in Vielfachen des Fußzeilen-Grads) gehört eine
// Zeile unter der Fußzeile nicht mehr zu ihr, sondern ist eine Seitenfußnote.
const FOOTNOTE_GAP_EM = 3;

// Die Fortsetzung einer über den Seitenumbruch gelaufenen Fußzeile: die
// führenden Zeilen der Folgeseite, die in Fußzeilengröße gesetzt sind.
function footerCarryOver(songLines, pageLines) {
    const footerSize = songLines.find(isFooterLine)?.size;
    if (!footerSize) return [];
    const n = pageLines.findIndex((l) => !(l.size && l.size <= footerSize + 1));
    return n === -1 ? pageLines : pageLines.slice(0, n);
}

// Eine ganze PDF (PDFDocumentProxy von vue-pdf-embed/pdf.js) in Lieder zerlegen.
// Rückgabe: { songs, pageCount, blankPages, introPages, outroPages, strayPages,
// clipped, coveredNumbers, coveredInk, warnings }.
export async function extractPdfSongs(pdfDoc) {
    const pageCount = pdfDoc.numPages;
    const songs = [];
    const blankPages = [];
    const introPages = [];
    const clipped = []; // Text außerhalb der Seite – je Seite ein Eintrag.
    const coveredNumbers = []; // verdeckte alte Lied-/Choralbuchnummern – je Seite
    const coveredInk = []; // von weißen Flächen verdeckter Notensatz – je Seite
    // Text-Seiten hinter einem abgeschlossenen Lied, die zu keinem Lied gehören
    // (Nachspann bzw. verirrte Seiten zwischen zwei Liedern).
    const orphanPages = [];
    const pageSizes = {};
    let cur = null;
    // Zuletzt gemessener Fließtext-Grad (siehe sizeHint weiter unten).
    let bodyTextSize = 0;

    for (let p = 1; p <= pageCount; p++) {
        const page = await pdfDoc.getPage(p);
        const { items, offPage, musicItems, musicCount, musicTop, width, height } =
            await extractPageItems(page);
        pageSizes[p] = { width, height };
        // Platzierte Notensätze der Seite (für den Abgleich gegen die DB-Datei).
        let placements = groupMusicPlacements(musicItems, width, height).map((pl) => ({
            ...pl,
            page: p,
        }));
        if (placements.length) {
            const vec = await pageVectors(page);
            if (vec?.covered.length) coveredInk.push({ page: p, hits: vec.covered });
            if (vec)
                placements = placements.map((pl) => ({
                    ...pl,
                    vlines: vec.vertical,
                    shapes: vec.shapes,
                }));
        }

        if (offPage.length) {
            clipped.push({
                page: p,
                texts: offPage.map((i) => i.str.trim()).filter(Boolean),
                box: { page: p, rect: clampRectToPage(bboxOfItems(offPage), width, height) },
            });
        }

        // Leer ist eine Seite nur ohne Text UND ohne Noten (eine reine Notenseite
        // ohne Fußzeile wäre sonst „leer" und das Lied verschwunden).
        if (!items.length && !musicCount) {
            blankPages.push(p);
            continue;
        }

        // Schriftgrad des Fließtextes – Referenz für „die Liednummer ist deutlich
        // größer gesetzt" (detectNumbers). Auf ein paar Seiten besteht der
        // Text-Layer NUR aus den beiden Nummern: Strophe 1 und Fußzeile stecken
        // dort komplett im platzierten Notensatz, weitere Strophen gibt es nicht
        // (Seite 378: „265" 20 pt, „161" 11 pt, sonst nichts). Seitenlokal
        // gemessen wären die Nummern dann ihre eigene Referenz – der Median
        // (15,5) mal 1,4 liegt über der Liednummer, sie fiele durch den eigenen
        // Test und die Seite gälte als Lied ohne Nummer. Der Fließtext ist im
        // ganzen Innenteil gleich groß (10,8 pt), also den zuletzt gemessenen
        // Grad weiterverwenden; die Notlösung greift nur noch, solange auf
        // keiner Seite Fließtext stand.
        const pageTextSize = median(items.filter((i) => /\p{L}/u.test(i.str)).map((i) => i.size));
        if (pageTextSize) bodyTextSize = pageTextSize;
        const sizeHint = pageTextSize || bodyTextSize || median(items.map((i) => i.size));

        // Ist das laufende Lied noch offen (ohne Fußzeile), kann diese Seite seine
        // Fortsetzung sein – mit grau wiederholter Lied-/Choralbuchnummer.
        const curOpen = !!cur && !cur.lines.some(isFooterLine);

        // Die Farbe der Nummern (grau = Wiederholung) steht nur im Operator-Strom,
        // und der kostet einen zweiten Durchlauf je Seite. Gelesen wird er nur,
        // wo eine Wiederholung überhaupt in Frage kommt: Das laufende Lied ist
        // noch offen, oder eine große Zahl trägt seine Nummer.
        const numItems = items.filter((i) => /^\d{1,3}[a-zA-Z]?$/.test(i.str.trim()));
        const bigNums = numItems.filter((i) => i.size >= sizeHint * 1.4);
        if (
            cur &&
            bigNums.length &&
            (curOpen || bigNums.some((i) => i.str.trim() === cur.nummer))
        ) {
            await annotateNumberColors(page, numItems);
        }

        // Liednummer (groß) und Choralbuchnummer (kleiner, darunter); dazu die
        // grau wiederholte Nummer eines umbrochenen Liedes.
        let { numberItem, choralItem, contItem, contChoralItem, covered } = detectNumbers(
            items,
            height,
            sizeHint,
        );
        // Ohne lesbare Farbe – oder schwarz statt grau gesetzt – ist die
        // Wiederholung nur an der Nummer zu erkennen: Sie trägt die Nummer des
        // Liedes, das noch offen ist, und steht im Seitenkopf. Steht darüber
        // noch Text, ist das der Überhang des offenen Liedes und die Nummer
        // gehört der fremdsprachigen Fassung, die darunter beginnt (Seite 504:
        // Ende von „Lobe den Herren", darunter „350" für „Praise to the Lord").
        // Und eine Seite mit Notensatz ist ein Liedanfang (die Fassung beginnt
        // mit ihren Noten), keine Folgeseite mit Strophentext.
        const textAbove = (n) =>
            items.some((i) => i !== n && /\p{L}/u.test(i.str) && i.yTop < n.yTop - 2);
        if (
            !contItem &&
            numberItem &&
            curOpen &&
            !musicCount &&
            numberItem.str.trim() === cur.nummer &&
            !textAbove(numberItem)
        ) {
            contItem = numberItem;
            contChoralItem = choralItem;
            numberItem = null;
            choralItem = null;
        }
        const contMark = contItem
            ? {
                  page: p,
                  nummer: contItem.str.trim(),
                  choralnummer: contChoralItem ? contChoralItem.str.trim() : '',
                  // true/false: Farbe gelesen; null: unbekannt. Nur die Liednummer
                  // zählt – die Choralbuchnummer ist auch am Liedanfang grau.
                  grey: contItem.grey ?? null,
                  box: { page: p, rect: bboxOfItems([contItem, contChoralItem].filter(Boolean)) },
              }
            : null;
        if (covered.length) {
            coveredNumbers.push({
                page: p,
                pairs: covered.map((c) => ({
                    hidden: c.item.str.trim(),
                    visible: c.by.str.trim(),
                })),
                box: { page: p, rect: bboxOfItems(covered.map((c) => c.by)) },
            });
        }

        // Lied- und Choralbuchnummer sind erkannt (und sind selbst reine Zahlen in
        // eigener Schrift) – erst danach den Notensatz-Text aussortieren. Verdeckte
        // alte Nummern gehören ebenso wenig zum Text des Liedes.
        const remove = new Set(
            [
                numberItem,
                choralItem,
                contItem,
                contChoralItem,
                ...covered.map((c) => c.item),
            ].filter(Boolean),
        );
        const bodyItems = dropNotationItems(
            remove.size ? items.filter((i) => !remove.has(i)) : items,
        );
        const allLines = groupLines(bodyItems, sizeHint);
        let lines = allLines.filter((l) => !isLanguageLabel(l));
        for (const l of lines) l.page = p;
        const languageLabels = allLines.filter(isLanguageLabel).map((l) => ({
            text: l.text.trim(),
            size: l.size,
            page: p,
            box: { page: p, rect: bboxOfItems(l.items) },
        }));

        // Ein Lied beginnt dort, wo sein Notensatz steht – nicht dort, wo eine
        // Liednummer steht. Beides fällt fast immer zusammen (in beiden Test-PDFs
        // 1:1), aber eben nicht immer: Auf Seite 144 fehlt die Liednummer im
        // Druck. Hinge die Zerlegung allein an der Nummer, würde die ganze Seite
        // samt Fußzeile dem vorherigen Lied zugeschlagen (dessen Fußzeile dann
        // doppelt erscheint) – und der Satzfehler bliebe unbemerkt.
        //
        // Umgekehrt darf „hier steht Notensatz" auch nicht allein entscheiden:
        // Ein Notensatz, der länger als eine Seite ist, wird auf der Folgeseite
        // weitergesetzt (Lied 265, Seiten 378/379). Diese Fortsetzungsseite trägt
        // keine Liednummer – sie sähe damit aus wie ein Lied, dessen Nummer im
        // Druck fehlt, und bekäme obendrein die Strophen und die Fußzeile, die
        // dem angefangenen Lied gehören. Das Ergebnis waren zwei Fehlalarme auf
        // einmal: „Lied ohne Liednummer" auf der Fortsetzungsseite und ein Lied
        // ohne Strophen/Fußzeile auf der Seite davor.
        //
        // Unterschieden wird über die Fußzeile: Sie steht unter dem letzten
        // Strophenblock und schließt ein Lied ab. Hat das laufende Lied noch
        // keine, ist es nicht fertig – eine nummernlose Seite setzt es dann fort.
        // Hat es seine Fußzeile dagegen schon, ist es abgeschlossen, und eine
        // nummernlose Notenseite ist ein neues Lied mit fehlender Nummer (Seite
        // 144) – das bleibt ein Befund. Dieselbe Unterscheidung trifft die
        // Übernahme des Strophenüberhangs weiter unten schon.
        //
        // Die grau wiederholte Nummer (contMark) sagt es ausdrücklich: Diese
        // Seite setzt das laufende Lied fort.
        const continuesSong = !numberItem && !!cur && (curOpen || !!contMark);
        const startsSong = !!numberItem || (musicCount > 0 && !continuesSong);
        // Die Wiederholung gehört zum laufenden Lied – auch wenn auf derselben
        // Seite darunter schon das nächste beginnt.
        if (contMark && cur) {
            cur.continuations.push(contMark);
            if (!cur.pages.includes(p)) cur.pages.push(p);
        }

        if (startsSong) {
            // Läuft der Strophenblock des vorherigen Liedes über, stehen seine
            // restlichen Zeilen samt Fußzeile über dem Block des neuen Liedes –
            // der rutscht dann nach unten (Seite 42: Nummer bei y=110 statt wie
            // sonst bei y=49). Alles oberhalb des neuen Liedblocks gehört also
            // noch zum vorherigen Lied; sonst fehlt dort das Strophenende samt
            // Fußzeile, und das neue Lied bekommt fremden Text untergeschoben.
            // Anker ist die Liednummer, ersatzweise (wenn sie fehlt) die
            // Oberkante des Notensatzes.
            const blockTop = numberItem ? numberItem.yTop : musicTop;
            if (cur && blockTop != null && !cur.lines.some(isFooterLine)) {
                const spill = lines.filter((l) => l.yTop < blockTop);
                if (spill.length) {
                    if (!cur.pages.includes(p)) cur.pages.push(p);
                    cur.lines.push(...spill); // Reihenfolge bleibt Lesereihenfolge
                    lines = lines.filter((l) => l.yTop >= blockTop);
                }
            }
            cur = {
                nummer: numberItem ? numberItem.str.trim() : null,
                choralnummer: choralItem ? choralItem.str.trim() : '',
                numberBox: numberItem
                    ? { page: p, rect: bboxOfItems([numberItem]) }
                    : { page: p, rect: expectedNumberRect(p, width) },
                choralBox: choralItem ? { page: p, rect: bboxOfItems([choralItem]) } : null,
                pages: [p],
                lines: [...lines],
                placements: [...placements],
                // Die Sprach-Überschrift steht im Kopf der Seite, auf der das
                // Lied beginnt – sie gehört zum neuen Lied, nicht zum Überhang.
                languageLabels,
                continuations: [],
                pageWidth: width,
            };
            songs.push(cur);
        } else if (cur && !contMark && cur.lines.some(isFooterLine)) {
            // Weder Liednummer noch Notensatz, und das laufende Lied ist mit
            // seiner Fußzeile schon abgeschlossen: Diese Seite gehört zu keinem
            // Lied. Im Druck ist das der Nachspann hinter dem letzten Lied
            // (Seite 787: Psalm 1, danach das Inhaltsverzeichnis). Angehängt an
            // das letzte Lied verschluckte dessen Fußzeile den ganzen Nachspann
            // (Lied 552: „Melodie: Heinrich Isaac … Wohl dem, der nicht wandelt
            // … INHALTSVERZEICHNIS …").
            //
            // Einzige Ausnahme: eine über den Seitenumbruch gelaufene Fußzeile.
            // Ihr Rest steht oben auf der direkt folgenden Seite, in Fußzeilen-
            // größe.
            const carry =
                cur.pages[cur.pages.length - 1] === p - 1 ? footerCarryOver(cur.lines, lines) : [];
            if (carry.length) {
                if (!cur.pages.includes(p)) cur.pages.push(p);
                cur.lines.push(...carry);
            }
            const rest = lines.slice(carry.length);
            if (rest.length) {
                orphanPages.push({
                    page: p,
                    after: cur,
                    text: trunc(rest.map((l) => l.text).join(' '), 120),
                    box: boxOfLines(rest),
                });
            }
        } else if (cur) {
            // Fortsetzungsseite eines mehrseitigen Liedes – entweder reiner
            // Strophentext oder die zweite Seite eines langen Notensatzes.
            if (!cur.pages.includes(p)) cur.pages.push(p);
            cur.lines.push(...lines);
            cur.placements.push(...placements);
            cur.languageLabels.push(...languageLabels);
        } else {
            // Text vor dem ersten Lied → Vorspann/Deckblatt.
            introPages.push(p);
        }
    }

    // Pro Lied: Fußzeile abtrennen und Strophen zerlegen.
    for (const song of songs) {
        const footerStart = song.lines.findIndex(isFooterLine);
        // Fußzeile endet vor der nächsten Strophe („2. …") oder einer nackten
        // Zahl (angefangene Folgeliednummer) – verhindert, dass bei zwei Liedern
        // auf einer Seite die Fußzeile den Rest verschluckt.
        let footerEnd = song.lines.length;
        let footnoteLines = [];
        if (footerStart !== -1) {
            const footerSize = song.lines[footerStart].size;
            for (let i = footerStart + 1; i < song.lines.length; i++) {
                const line = song.lines[i];
                // Die Zeilen einer Fußzeile folgen dicht aufeinander (7 pt auf
                // 8,4 pt Abstand, im ganzen Buch ohne Ausnahme). Weit darunter
                // auf derselben Seite steht keine Fußzeile mehr, sondern eine
                // Seitenfußnote am unteren Rand (Lied 420, Seite 599: „¹ … das
                // erste Licht schon brennt" kann an die Adventssonntage angepasst
                // werden …", 189 pt unter der Fußzeile). Die Fußnote erzeugt der
                // Export nicht; sie ist ein Hinweis zum manuellen Prüfen.
                const prev = song.lines[i - 1];
                if (
                    footerSize &&
                    line.page === prev.page &&
                    line.yTop - prev.yTop > FOOTNOTE_GAP_EM * footerSize
                ) {
                    footerEnd = i;
                    footnoteLines = song.lines.slice(i).filter((l) => l.page === line.page);
                    break;
                }
                // Eine umbrochene Fußzeile kann wie ein Strophenanfang aussehen
                // („… ‚Te Deum laudamus‘ / ⏎ 4. Jahrhundert", Lied 223) – sie
                // steht aber in Fußzeilen-Schriftgröße (7 pt, Strophen 10,8 pt)
                // und beendet die Fußzeile nicht.
                if (footerSize && line.size && line.size <= footerSize + 1) continue;
                const t = line.text;
                if (/^\s*\d{1,2}[.)]\s/.test(t) || /^\s*\d{1,3}\s*$/.test(t)) {
                    footerEnd = i;
                    break;
                }
            }
        }
        const bodyLines = footerStart === -1 ? song.lines : song.lines.slice(0, footerStart);
        const footerLineObjs = footerStart === -1 ? [] : song.lines.slice(footerStart, footerEnd);

        song.verses = splitVerses(bodyLines);
        song.footerLines = footerLineObjs.map((l) => l.text);
        song.footerText = song.footerLines.join('\n');
        song.footerAnmerkung = song.footerLines.filter((l) => FOOTER_UNVERIFIABLE.test(l));
        song.footerBox = boxOfLines(footerLineObjs);
        song.footnotes = footnoteLines.length
            ? [
                  {
                      text: joinDehyphen(footnoteLines.map((l) => l.text)),
                      box: boxOfLines(footnoteLines),
                  },
              ]
            : [];
        delete song.lines;
    }

    // Seiten ohne Lied hinter dem letzten Lied sind der Nachspann. Stehen sie
    // dagegen ZWISCHEN zwei Liedern, ist das verdächtig (verrutschter
    // Strophenblock, Seite ohne Notensatz und Nummer) – die meldet der Vergleich.
    const lastSong = songs[songs.length - 1];
    const outroPages = [];
    const strayPages = [];
    for (const o of orphanPages) {
        if (o.after === lastSong) outroPages.push(o.page);
        else strayPages.push({ page: o.page, text: o.text, box: o.box, nummer: o.after.nummer });
    }

    return {
        songs,
        pageCount,
        blankPages,
        introPages,
        outroPages,
        strayPages,
        clipped,
        coveredNumbers,
        coveredInk,
        pageSizes,
        warnings: [],
    };
}

// --- Vergleich PDF ↔ DB ----------------------------------------------------

// Status eines Checks aus seinen (aktiven) Items ableiten. `forced` überschreibt
// (z. B. Übersichts-/Info-Checks bleiben immer „info").
function deriveStatus(items, forced) {
    if (forced) return forced;
    if (items.some((i) => i.sev === 'error')) return 'error';
    if (items.some((i) => i.sev === 'warning')) return 'warning';
    if (items.length) return 'warning';
    return 'ok';
}

// Ein „Check" im Format, das CheckCategory.vue erwartet:
//   { id, category, title, description, status, summary, items, count }
// Zusätzlich werden `forced`, `okSummary` und `problemSummary` mitgeführt, damit
// applyAcks() den Status neu berechnen kann, wenn einzelne Items bestätigt
// (ausgeblendet) werden.
export function makeCheck(
    id,
    category,
    title,
    description,
    items,
    { forceStatus, okSummary, problemSummary, copyTable },
) {
    const forced = forceStatus || null;
    const status = deriveStatus(items, forced);
    const summary =
        status === 'ok'
            ? okSummary
            : problemSummary
              ? problemSummary(items)
              : `${items.length} Auffälligkeit(en)`;
    return {
        id,
        category,
        title,
        description,
        status,
        summary,
        items,
        count: items.length,
        forced,
        okSummary,
        problemSummary: problemSummary || null,
        copyTable: copyTable || null,
    };
}

// Befunde eines Checks als Tab-getrennte Tabelle (Kopfzeile + eine Zeile je
// Item) – zum Einfügen in eine Tabellenkalkulation. Nur für Checks mit
// `copyTable: { header: [...], row: (item) => [...] }`.
export function checkToTsv(check, items = check.items) {
    if (!check.copyTable) return '';
    const cell = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ');
    const { header, row } = check.copyTable;
    return [header, ...items.map(row)].map((r) => r.map(cell).join('\t')).join('\n');
}

// Befunde eines beliebigen Checks zum Kopieren: die eigene Tabelle des Checks,
// sonst Nummer, Befund und Detail je Treffer (bei gruppierten Checks wie dem
// Copyright-Check vorne die Gruppe).
export function checkToClipboardText(check, items = check.items) {
    if (check.copyTable) return checkToTsv(check, items);
    const grouped = items.some((it) => it.groupHeader);
    let group = '';
    return checkToTsv(
        {
            copyTable: {
                header: [...(grouped ? ['Gruppe'] : []), 'Nr.', 'Befund', 'Detail'],
                row: (it) => {
                    if (it.groupHeader) group = it.groupHeader;
                    return [...(grouped ? [group] : []), it.nummer, it.title, it.detail];
                },
            },
        },
        items,
    );
}

// Stabiler Fingerprint (FNV-1a → base36) zur Wiedererkennung eines Befunds über
// mehrere PDF-Läufe hinweg – Grundlage der lokalen „Bestätigt"-Speicherung.
function hashFp(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(36);
}

// Inhaltsbasierter Fingerprint eines Befund-Items. Bei Vergleichs-Items (pdf/
// expected) über den kanonisierten Inhalt beider Seiten – so bleibt die
// Bestätigung erhalten, solange sich weder PDF noch DB ändern.
function itemFingerprint(checkId, it) {
    const num = it.nummer ?? '';
    if (it.pdf != null || it.expected != null) {
        return hashFp(`${checkId}|${num}|${canon(it.pdf || '')}⇔${canon(it.expected || '')}`);
    }
    return hashFp(`${checkId}|${num}|${it.title ?? ''}|${it.detail ?? ''}`);
}

// Bestätigte (abgehakte) Items ausblenden und Status/Anzahl/Zusammenfassung neu
// berechnen. `isAcked(fp)` entscheidet je Item. Bestätigte Items bleiben als
// `ackedItems` erhalten (zum erneuten Einblenden/Zurücknehmen).
export function applyAcks(checks, isAcked) {
    return checks.map((c) => {
        const acked = c.items.filter((it) => isAcked(it.fp));
        if (!acked.length) return { ...c, ackedItems: [] };
        const active = c.items.filter((it) => !isAcked(it.fp));
        const status = deriveStatus(active, c.forced);
        let summary;
        if (active.length) {
            summary = c.problemSummary
                ? c.problemSummary(active)
                : `${active.length} Auffälligkeit(en)`;
        } else {
            summary = `${acked.length} bestätigt · keine offenen Befunde`;
        }
        return { ...c, status, summary, items: active, count: active.length, ackedItems: acked };
    });
}

const CAT_COMPLETE = 'Vollständigkeit & Reihenfolge';
const CAT_VERSE = 'Strophen';
const CAT_FOOTER = 'Fußzeile / Autoren';
const CAT_INFO = 'Hinweise (nicht geprüft)';
const CAT_OVERVIEW = 'Übersicht';

// Vergleicht das aus der PDF extrahierte Ergebnis mit den DB-Liedern und liefert
// die flache Liste von Checks (nach Kategorie gruppiert die View selbst).
export function comparePrintPdf(extracted, dbSongs) {
    const {
        songs: pdfSongs,
        pageCount,
        blankPages,
        introPages,
        outroPages = [],
        strayPages = [],
        clipped = [],
        coveredNumbers = [],
        coveredInk = [],
    } = extracted;

    const byId = {};
    for (const l of dbSongs) byId[l.id] = l.liednummer2026;

    // DB-Nachschlagewerke.
    const genommenByNum = new Map();
    for (const l of dbSongs.filter(isGenommen)) {
        const num = resolveLiednummer2026(l, byId);
        if (!num) continue;
        const k = numKey(num);
        if (!genommenByNum.has(k)) genommenByNum.set(k, []);
        genommenByNum.get(k).push(l);
    }
    const anyByNum = new Map();
    for (const l of dbSongs) {
        const num = resolveLiednummer2026(l, byId) || l.liednummer2026;
        if (!num) continue;
        const k = numKey(num);
        if (!anyByNum.has(k)) anyByNum.set(k, []);
        anyByNum.get(k).push(l);
    }

    const recognized = [];
    const missing = [];
    const unknown = [];
    const duplicates = [];
    const order = [];
    const songNumber = []; // Lieder, deren Liednummer im Druck fehlt
    const choral = [];
    const verseText = [];
    const verseCount = [];
    const verseSpacing = [];
    const footer = [];
    const copyrightScope = []; // Issue #78: Melodie-Copyright unklar der Melodie zugeordnet
    const languageLabel = []; // „ENGLISCH" über fremdsprachigen Fassungen
    const allUnderNotes = [];
    const anmerkung = [];

    // Reihenfolge (Nummern müssen aufsteigen). Dieselbe Nummer mehrfach (Lied +
    // fremdsprachige Fassung) gilt NICHT als Rückwärtssprung (curr < prev).
    for (let i = 1; i < pdfSongs.length; i++) {
        const prev = numInt(pdfSongs[i - 1].nummer);
        const curr = numInt(pdfSongs[i].nummer);
        if (prev != null && curr != null && curr < prev) {
            order.push({
                sev: 'error',
                nummer: pdfSongs[i].nummer,
                title: `Lied ${pdfSongs[i].nummer} steht nach ${pdfSongs[i - 1].nummer}`,
                detail: 'Reihenfolge nicht aufsteigend',
                loc: pdfSongs[i].numberBox,
            });
        }
    }

    // PDF-Vorkommen nach Nummer gruppieren (Reihenfolge erhalten). Eine Nummer
    // kann mehrere DB-Fassungen haben (z. B. deutsch + Übersetzung). Lieder ohne
    // gedruckte Nummer lassen sich so natürlich nicht zuordnen – die kommen
    // weiter unten über den Text dran.
    const numberless = pdfSongs.filter((ps) => !ps.nummer);
    const pdfByNum = new Map();
    for (const ps of pdfSongs) {
        if (!ps.nummer) continue;
        const k = numKey(ps.nummer);
        if (!pdfByNum.has(k)) pdfByNum.set(k, []);
        pdfByNum.get(k).push(ps);
    }

    const matchedDbIds = new Set();

    for (const [k, occs] of pdfByNum) {
        const dbCands = genommenByNum.get(k) || [];

        if (!dbCands.length) {
            const anyList = anyByNum.get(k) || [];
            for (const ps of occs) {
                if (anyList.length) {
                    const l = anyList[0];
                    unknown.push({
                        sev: 'warning',
                        id: l.id,
                        nummer: ps.nummer,
                        title: l.titel || `Lied ${ps.nummer}`,
                        detail: `Lied existiert, ist aber nicht „genommen" (Status: ${statusLabel(l.status)})`,
                        loc: ps.numberBox,
                    });
                } else {
                    unknown.push({
                        sev: 'error',
                        id: null,
                        nummer: ps.nummer,
                        title: `Lied ${ps.nummer}`,
                        detail: 'Keine passende Liednummer in der Datenbank',
                        loc: ps.numberBox,
                    });
                }
                recognized.push({
                    nummer: ps.nummer,
                    choralnummer: ps.choralnummer,
                    title: '—',
                    pages: ps.pages,
                    loc: ps.numberBox,
                });
            }
            continue;
        }

        // Jedes Vorkommen der besten DB-Fassung zuordnen (Strophen-/Fußzeilen-
        // Ähnlichkeit) – so wird die englische Seite mit der englischen Fassung
        // verglichen, nicht mit der deutschen.
        const { pairs, extraPdf } = assignVersions(occs, dbCands);
        for (const { ps, lied } of pairs) {
            matchedDbIds.add(lied.id);
            // Zuordnung festhalten: Der Notensatz-Abgleich (printNotenCheck.js)
            // prüft den platzierten Notensatz gegen genau diese DB-Fassung.
            ps.liedId = lied.id;
            recognized.push({
                id: lied.id,
                nummer: ps.nummer,
                choralnummer: ps.choralnummer,
                title: lied.titel,
                pages: ps.pages,
                loc: ps.numberBox,
            });
            compareChoral(ps, lied, { choral });
            checkLanguageLabel(ps, lied, { languageLabel });
            compareVerses(ps, lied, { verseText, verseCount, allUnderNotes });
            checkVerseSpacing(ps, lied, { verseSpacing });
            compareFooter(ps, lied, { footer });
            compareCopyrightScope(ps, lied, { copyrightScope });
            for (const line of ps.footerAnmerkung) {
                anmerkung.push({
                    id: lied.id,
                    nummer: ps.nummer,
                    title: lied.titel,
                    detail: line,
                    loc: ps.footerBox || ps.numberBox,
                });
            }
            for (const fn of ps.footnotes || []) {
                anmerkung.push({
                    id: lied.id,
                    nummer: ps.nummer,
                    title: lied.titel,
                    detail: `Fußnote: ${fn.text}`,
                    loc: fn.box || ps.footerBox || ps.numberBox,
                });
            }
        }
        for (const ps of extraPdf) {
            duplicates.push({
                sev: 'error',
                nummer: ps.nummer,
                title: `Liednummer ${ps.nummer} kommt öfter vor als in der DB`,
                detail: `${occs.length}× im PDF, aber nur ${dbCands.length} genommene Fassung(en) in der DB`,
                loc: ps.numberBox,
            });
            recognized.push({
                nummer: ps.nummer,
                choralnummer: ps.choralnummer,
                title: '—',
                pages: ps.pages,
                loc: ps.numberBox,
            });
        }
    }

    // Lieder ohne gedruckte Liednummer (Seite 144). Ohne Nummer gibt es keinen
    // Schlüssel zur DB – zugeordnet wird deshalb über den Text (Strophen bzw.
    // Fußzeile). Klappt das, läuft das Lied ganz normal durch alle Prüfungen und
    // taucht nicht zusätzlich als „fehlt im PDF" auf: ein Satzfehler, ein Befund.
    for (const ps of numberless) {
        const cands = [...genommenByNum.values()].flat().filter((l) => !matchedDbIds.has(l.id));
        let best = null;
        for (const lied of cands) {
            const score = versionScore(ps, lied);
            if (!best || score > best.score) best = { lied, score };
        }
        const page = ps.pages[0];
        if (!best || best.score < 0.6) {
            songNumber.push({
                sev: 'error',
                id: null,
                nummer: null,
                title: `Seite ${page}`,
                detail: `Lied ohne Liednummer im Druck (Seite ${page}) – keiner DB-Fassung zuzuordnen`,
                loc: ps.numberBox,
            });
            recognized.push({
                nummer: '—',
                choralnummer: ps.choralnummer,
                title: '—',
                pages: ps.pages,
                loc: ps.numberBox,
            });
            continue;
        }

        const lied = best.lied;
        matchedDbIds.add(lied.id);
        ps.liedId = lied.id;
        songNumber.push({
            sev: 'error',
            id: lied.id,
            nummer: resolveLiednummer2026(lied, byId),
            title: lied.titel || `Seite ${page}`,
            detail: `Liednummer fehlt im Druck (Seite ${page}) – erwartet: ${resolveLiednummer2026(lied, byId) || '—'}${lied.melodie?.choralbuchNummer ? ` (Choralbuchnummer ${lied.melodie.choralbuchNummer})` : ''}`,
            loc: ps.numberBox,
        });
        recognized.push({
            id: lied.id,
            nummer: resolveLiednummer2026(lied, byId),
            choralnummer: ps.choralnummer,
            title: lied.titel,
            pages: ps.pages,
            loc: ps.numberBox,
        });
        // Choralbuchnummer NICHT prüfen: Sie fehlt zwangsläufig mit der Nummer –
        // das steht schon im Befund oben und wäre nur ein zweiter für denselben
        // Satzfehler. Strophen und Fußzeile werden ganz normal geprüft.
        checkLanguageLabel(ps, lied, { languageLabel });
        compareVerses(ps, lied, { verseText, verseCount, allUnderNotes });
        checkVerseSpacing(ps, lied, { verseSpacing });
        compareFooter(ps, lied, { footer });
        compareCopyrightScope(ps, lied, { copyrightScope });
    }

    // Fehlende Lieder: genommen + Nummer, aber keine zugeordnete PDF-Fassung.
    for (const [, list] of genommenByNum) {
        for (const l of list) {
            if (matchedDbIds.has(l.id)) continue;
            missing.push({
                sev: 'error',
                id: l.id,
                nummer: resolveLiednummer2026(l, byId),
                title: l.titel || '—',
                detail: l.notentext
                    ? 'Im Druck-PDF nicht gefunden'
                    : 'Im Druck-PDF nicht gefunden (kein Notenbild hinterlegt)',
            });
        }
    }
    missing.sort((a, b) => (numInt(a.nummer) ?? 0) - (numInt(b.nummer) ?? 0));
    recognized.sort((a, b) => (a.pages?.[0] ?? 0) - (b.pages?.[0] ?? 0));

    const checks = [];

    checks.push(
        makeCheck(
            'overview',
            CAT_OVERVIEW,
            'Erkannte Lieder',
            'Aus dem Text-Layer der PDF erkannte Lieder. Leerseiten, Vorspann und Nachspann (Seiten hinter dem letzten Lied) werden übersprungen.',
            recognized.map((r) => ({
                id: r.id,
                nummer: r.nummer,
                title: r.title,
                detail:
                    `Seite${r.pages.length > 1 ? 'n' : ''} ${r.pages.join('–')}` +
                    (r.choralnummer ? ` · Choral ${r.choralnummer}` : ''),
                loc: r.loc,
            })),
            {
                forceStatus: 'info',
                okSummary: `${recognized.length} Lieder erkannt`,
                problemSummary: () =>
                    `${recognized.length} Lieder · ${pageCount} Seiten` +
                    ` (${blankPages.length} Leerseiten, ${introPages.length} Vorspann-Seiten,` +
                    ` ${outroPages.length} Nachspann-Seiten)`,
            },
        ),
    );

    checks.push(
        makeCheck(
            'missing',
            CAT_COMPLETE,
            'Fehlende Lieder',
            'Jedes „genommene" Lied mit Liednummer muss im Druck-PDF vorkommen. Fehlt eines, wurde es beim Export vergessen.',
            missing,
            {
                okSummary: 'Alle genommenen Lieder sind im PDF vorhanden',
                problemSummary: (i) => `${i.length} genommene Lieder fehlen im PDF`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'unknown',
            CAT_COMPLETE,
            'Unbekannte / nicht genommene Lieder',
            'Jede Liednummer im PDF muss zu einem „genommenen" Lied gehören.',
            unknown,
            {
                okSummary: 'Alle Lieder im PDF sind bekannt und genommen',
                problemSummary: (i) => `${i.length} Lieder im PDF ohne passendes genommenes Lied`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'duplicates',
            CAT_COMPLETE,
            'Doppelte / überzählige Liednummern',
            'Eine Liednummer darf nur so oft im PDF vorkommen, wie es genommene Fassungen (inkl. Übersetzungen) in der Datenbank gibt.',
            duplicates,
            {
                okSummary: 'Keine überzähligen Liednummern',
                problemSummary: (i) => `${i.length} überzählige(s) Vorkommen`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'order',
            CAT_COMPLETE,
            'Reihenfolge',
            'Die Liednummern müssen im PDF aufsteigend sortiert sein.',
            order,
            {
                okSummary: 'Liednummern sind aufsteigend sortiert',
                problemSummary: (i) => `${i.length} Reihenfolge-Sprung/Sprünge`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'choral',
            CAT_COMPLETE,
            'Choralbuchnummer',
            'Die kleinere Nummer unter der Liednummer (Choralbuchnummer) muss zur Melodie in der Datenbank passen.',
            choral,
            {
                okSummary: 'Alle geprüften Choralbuchnummern stimmen überein',
                problemSummary: (i) => `${i.length} abweichende Choralbuchnummer(n)`,
                copyTable: {
                    header: ['PDF', 'DB', 'Lied', 'Titel'],
                    row: (it) => [it.pdfChoral, it.dbChoral, it.nummer, it.title],
                },
            },
        ),
    );

    checks.push(
        makeCheck(
            'language-label',
            CAT_COMPLETE,
            'Sprach-Kennzeichnung',
            `Über jedem fremdsprachigen Lied – jeder Übersetzung (deutsche Liedfassung hinterlegt) und jedem englischen Lied, auch ohne deutsche Fassung – muss oben in der Ecke die Sprache stehen, in Versalien und ${LANGUAGE_LABEL_PT} pt („ENGLISCH"). Deutsche Lieder tragen keine Sprach-Kennzeichnung. Ein Sprachfeld hat die Datenbank nicht: Englisch wird am Titel und an Strophe 1 erkannt.`,
            languageLabel,
            {
                okSummary: 'Alle fremdsprachigen Lieder sind gekennzeichnet',
                problemSummary: (i) => `${i.length} Auffälligkeit(en) bei der Sprach-Kennzeichnung`,
            },
        ),
    );

    checks.push(
        makeCheck(
            'verse-text',
            CAT_VERSE,
            'Strophentext',
            'Der Text der Strophen 2..n im PDF muss exakt dem der Datenbank entsprechen (Strophe 1 steht im Notensatz und wird nicht geprüft).',
            verseText,
            {
                okSummary: 'Alle geprüften Strophentexte stimmen überein',
                problemSummary: (i) => `${i.length} abweichende Strophe(n)`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'verse-count',
            CAT_VERSE,
            'Strophen-Vollständigkeit',
            'Anzahl und Nummerierung der Textstrophen müssen zur Datenbank passen (keine fehlenden, doppelten oder überzähligen Strophen). Jede Textstrophe muss ihre hängende Nummer tragen, und die Nummern müssen im Satz aufsteigend und lückenlos stehen (2 → 3 → 4 …).',
            verseCount,
            {
                okSummary: 'Strophen-Anzahl und -Nummerierung stimmen',
                problemSummary: (i) => `${i.length} Auffälligkeit(en) bei den Strophen`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'verse-spacing',
            CAT_VERSE,
            'Strophen-Abstand',
            'Zwischen den Textstrophen muss ein fester Absatzabstand von genau 9 pt stehen (zusätzlich zum normalen Zeilenabstand). Gemessen wird der Grundlinien-Abstand über den Strophenumbruch abzüglich des Durchschusses des Liedes – nur zwischen zwei nummerierten Strophen auf derselben Seite messbar.',
            verseSpacing,
            {
                okSummary: 'Alle geprüften Strophenabstände betragen 9 pt',
                problemSummary: (i) => `${i.length} abweichende(r) Strophenabstand/-abstände`,
            },
        ),
    );

    checks.push(
        makeCheck(
            'footer',
            CAT_FOOTER,
            'Fußzeile / Autorenangabe',
            'Autoren, Copyright und Jahreszahlen der Fußzeile werden mit der berechneten Fußzeile (buildFooter) verglichen – unabhängig von der Jahres-Schreibweise (*1650 +1680 vs. 1650–1680).',
            footer,
            {
                okSummary: 'Alle geprüften Fußzeilen stimmen überein',
                problemSummary: (i) => `${i.length} abweichende Fußzeile(n)`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'copyright-scope',
            CAT_FOOTER,
            'Melodie-Copyright als „Musik ©"-Zeile',
            'Hat die Melodie im Redaktionssystem ein eigenes Copyright, steht es im Druck in einer eigenen Zeile „Musik © …" unter der „Melodie: …"-Zeile – nicht mehr inline hinter der Melodie und nicht als nacktes „© …", das wie ein Copyright für das ganze Lied aussieht (Issue #123, löst #78 ab). Gemeldet wird auch eine „Musik ©"-Zeile bei einer Melodie ohne eigenes Copyright. Ob der Copyright-Text selbst stimmt, prüft der Fußzeilen-Vergleich.',
            copyrightScope,
            {
                okSummary: 'Alle Melodie-Copyrights stehen in einer „Musik ©"-Zeile',
                problemSummary: (i) =>
                    `${i.length} Lied(er) mit falsch gesetztem Melodie-Copyright`,
            },
        ),
    );

    checks.push(
        makeCheck(
            'song-number',
            CAT_COMPLETE,
            'Liednummer im Druck',
            'Jedes Lied muss seine Liednummer im Kopfsteg tragen. Erkannt wird ein Lied am Notensatz – fehlt dort die Nummer, ist das ein Satzfehler (und die Seite würde sonst dem Lied davor zugeschlagen).',
            songNumber,
            {
                okSummary: 'Alle Lieder haben eine Liednummer',
                problemSummary: (i) => `${i.length} Lied(er) ohne Liednummer`,
            },
        ),
    );

    // Text außerhalb der Seite. Meist harmlos (der platzierte Notensatz ist
    // breiter als sein Rahmen und bringt seine eigenen Strophenzähler mit), aber
    // eine aus dem Rahmen gelaufene Strophe sähe genauso aus – und die stünde
    // dann nicht im gedruckten Buch. Deshalb sichtbar melden statt still
    // verwerfen. Zuordnung zum Lied der Seite, damit der Befund in dessen Gruppe
    // landet.
    checks.push(
        makeCheck(
            'clipped',
            CAT_COMPLETE,
            'Text außerhalb des Druckbereichs',
            'Text, der im PDF außerhalb der Seite liegt und deshalb nicht gedruckt wird (er wird auch nicht gegen die DB geprüft). Meist sind es die Strophenzähler des platzierten Notensatzes; es kann aber auch Text sein, der aus seinem Rahmen gelaufen und damit aus dem Druck gefallen ist.',
            clipped.map((c) => {
                const ps = pdfSongs.find((s) => s.pages.includes(c.page));
                const rec = ps ? recognized.find((r) => r.nummer === ps.nummer) : null;
                return {
                    sev: 'warning',
                    id: rec?.id ?? null,
                    nummer: ps?.nummer,
                    title: rec?.title || (ps ? `Lied ${ps.nummer}` : `Seite ${c.page}`),
                    detail: `Seite ${c.page}: ${c.texts.map((t) => `„${trunc(t, 40)}"`).join(' ')} liegt außerhalb der Seite und wird nicht gedruckt`,
                    loc: c.box,
                };
            }),
            {
                okSummary: 'Kein Text außerhalb des Druckbereichs',
                problemSummary: (i) => `${i.length} Seite(n) mit Text außerhalb des Druckbereichs`,
            },
        ),
    );

    // Text-Seite zwischen zwei Liedern, die zu keinem gehört: weder Liednummer
    // noch Notensatz, und das Lied davor ist mit seiner Fußzeile abgeschlossen.
    // Hinter dem letzten Lied ist das der Nachspann (nur in der Übersicht
    // gezählt), mittendrin ein Satzfehler oder ein verrutschter Textblock.
    checks.push(
        makeCheck(
            'stray-pages',
            CAT_COMPLETE,
            'Text-Seiten ohne Lied',
            'Seiten mit Text, aber ohne Liednummer und ohne Notensatz, die zwischen zwei Liedern stehen. Das Lied davor ist mit seiner Fußzeile schon abgeschlossen – der Text gehört also zu keinem Lied (verrutschter Textblock oder fehlende Liedseite?).',
            strayPages.map((s) => {
                const rec = recognized.find((r) => r.nummer === s.nummer);
                return {
                    sev: 'warning',
                    id: rec?.id ?? null,
                    nummer: s.nummer,
                    title: `Seite ${s.page}`,
                    detail: `Seite ${s.page} (hinter Lied ${s.nummer ?? '—'}): „${s.text}"`,
                    loc: s.box,
                };
            }),
            {
                okSummary: 'Keine Text-Seiten zwischen den Liedern',
                problemSummary: (i) => `${i.length} Text-Seite(n) ohne Lied`,
            },
        ),
    );

    // Verdeckte Nummern: Eine Korrektur wurde über die alte Nummer gelegt, statt
    // sie zu ersetzen (Seite 106: neue „225" über alter „226"). Geprüft wird die
    // sichtbare, obenauf liegende Nummer; die verdeckte steht aber weiter im PDF
    // und kann beim Ausschießen, Kopieren oder Durchsuchen wieder auftauchen.
    checks.push(
        makeCheck(
            'covered-numbers',
            CAT_COMPLETE,
            'Verdeckte Nummer',
            'Im PDF liegt unter einer Lied- oder Choralbuchnummer eine zweite, verdeckte Nummer – meist eine übermalte statt ersetzte Korrektur. Geprüft wird die sichtbare Nummer; die verdeckte sollte im Satz gelöscht werden.',
            coveredNumbers.map((c) => {
                const ps = pdfSongs.find((s) => s.pages.includes(c.page));
                const rec = ps ? recognized.find((r) => r.nummer === ps.nummer) : null;
                const parts = c.pairs.map((pr) =>
                    pr.hidden === pr.visible
                        ? `„${pr.visible}" liegt doppelt übereinander`
                        : `unter „${pr.visible}" liegt verdeckt „${pr.hidden}"`,
                );
                return {
                    sev: 'warning',
                    id: rec?.id ?? null,
                    nummer: ps?.nummer,
                    title: rec?.title || (ps ? `Lied ${ps.nummer}` : `Seite ${c.page}`),
                    detail: `Seite ${c.page}: ${parts.join(', ')}`,
                    loc: c.box,
                };
            }),
            {
                okSummary: 'Keine verdeckten Nummern',
                problemSummary: (i) => `${i.length} Seite(n) mit verdeckter Nummer`,
            },
        ),
    );

    // Weiße Flächen über dem Notensatz (Lied 164: ein Kasten am linken Rand
    // deckt den Strich am Systemanfang halb ab, er wirkt zu dünn).
    checks.push(
        makeCheck(
            'covered-ink',
            CAT_COMPLETE,
            'Notensatz von weißer Fläche verdeckt',
            'Eine weiße Fläche (z. B. ein Rahmen mit weißem Hintergrund) liegt im Satz ÜBER dem Notensatz und deckt Striche oder Formen ab – im PDF ist die Linie richtig stark, gedruckt wirkt sie dünner oder fehlt. Die Fläche im Satz verschieben oder entfernen. Text-Glyphen (Notenköpfe, Schlüssel) werden hier nicht geprüft.',
            coveredInk.flatMap((c) => coveredInkItems(c, pdfSongs, recognized)),
            {
                okSummary: 'Keine weißen Flächen über dem Notensatz',
                problemSummary: (i) => `${i.length} Stelle(n) mit verdecktem Notensatz`,
            },
        ),
    );

    const continuation = continuationFindings(pdfSongs, recognized);
    checks.push(
        makeCheck(
            'continuation-number',
            CAT_COMPLETE,
            'Liednummer auf der Folgeseite',
            'Läuft ein Lied auf die nächste Seite um, steht dort die Lied- und Choralbuchnummer noch einmal – in Grau. Geprüft wird, dass diese Wiederholung die Nummern des Liedes trägt und grau gesetzt ist (die Liednummer am Liedanfang ist schwarz).',
            continuation,
            {
                okSummary: 'Alle wiederholten Nummern auf Folgeseiten stimmen',
                problemSummary: (i) => `${i.length} Auffälligkeit(en) bei wiederholten Nummern`,
            },
        ),
    );

    if (allUnderNotes.length) {
        checks.push(
            makeCheck(
                'all-under-notes',
                CAT_INFO,
                'Lieder ohne Textstrophen',
                'Bei diesen Liedern stehen alle Strophen im Notensatz – es gibt keinen Strophen-Textblock, der geprüft werden könnte.',
                allUnderNotes,
                { forceStatus: 'info', okSummary: '' },
            ),
        );
    }
    if (anmerkung.length) {
        checks.push(
            makeCheck(
                'anmerkung',
                CAT_INFO,
                'Anmerkungs-Zeilen (nicht geprüft)',
                'Zeilen wie „Anmerkung:" / „Quelle:" und Seitenfußnoten erzeugt der Export nicht automatisch und können daher nicht gegen die DB geprüft werden – bitte manuell prüfen.',
                anmerkung.map((a) => ({ ...a, detail: a.detail })),
                { forceStatus: 'info', okSummary: '' },
            ),
        );
    }

    assignItemFingerprints(checks);

    return checks;
}

// Befunde zu den grau wiederholten Nummern auf Folgeseiten (siehe
// annotateNumberColors / extractPdfSongs): falsche Lied- oder Choralbuchnummer
// und schwarz statt grau gesetzt.
function continuationFindings(pdfSongs, recognized) {
    const out = [];
    for (const ps of pdfSongs) {
        const rec = recognized.find((r) => r.loc === ps.numberBox);
        const title = rec?.title && rec.title !== '—' ? rec.title : `Lied ${ps.nummer ?? '—'}`;
        for (const c of ps.continuations || []) {
            const base = { id: rec?.id ?? null, nummer: ps.nummer, title, loc: c.box };
            if (ps.nummer && c.nummer !== ps.nummer) {
                out.push({
                    ...base,
                    sev: 'error',
                    detail: `Seite ${c.page}: Folgeseite trägt die Liednummer ${c.nummer}, das Lied hat ${ps.nummer}`,
                });
            }
            if ((c.choralnummer || ps.choralnummer) && c.choralnummer !== ps.choralnummer) {
                out.push({
                    ...base,
                    sev: 'error',
                    detail: c.choralnummer
                        ? `Seite ${c.page}: Folgeseite trägt die Choralbuchnummer ${c.choralnummer}, am Liedanfang steht ${ps.choralnummer || 'keine'}`
                        : `Seite ${c.page}: Auf der Folgeseite fehlt die Choralbuchnummer ${ps.choralnummer}`,
                });
            }
            if (c.grey === false) {
                out.push({
                    ...base,
                    sev: 'error',
                    detail: `Seite ${c.page}: Die wiederholte Liednummer ${c.nummer} ist schwarz statt grau gesetzt`,
                });
            }
        }
    }
    return out;
}

// Jedem Befund-Item einen stabilen Fingerprint geben (für „Bestätigt"). Auch von
// printNotenCheck.js genutzt, dessen Checks später dazukommen.
export function assignItemFingerprints(checks) {
    for (const c of checks) {
        for (const it of c.items) it.fp = itemFingerprint(c.id, it);
    }
    return checks;
}

// Ordnet PDF-Vorkommen einer Nummer den DB-Fassungen zu – die ähnlichsten Paare
// zuerst (greedy). Übrige PDF-Vorkommen (mehr als DB-Fassungen) sind „extra".
function assignVersions(occs, dbCands) {
    if (occs.length === 1 && dbCands.length === 1) {
        return { pairs: [{ ps: occs[0], lied: dbCands[0] }], extraPdf: [] };
    }
    const scored = [];
    for (const ps of occs) {
        for (const lied of dbCands) scored.push({ ps, lied, score: versionScore(ps, lied) });
    }
    scored.sort((a, b) => b.score - a.score);
    const usedPs = new Set();
    const usedDb = new Set();
    const pairs = [];
    for (const s of scored) {
        if (usedPs.has(s.ps) || usedDb.has(s.lied)) continue;
        usedPs.add(s.ps);
        usedDb.add(s.lied);
        pairs.push({ ps: s.ps, lied: s.lied });
    }
    return { pairs, extraPdf: occs.filter((ps) => !usedPs.has(ps)) };
}

// Ähnlichkeit eines PDF-Vorkommens zu einer DB-Fassung – primär über die
// Strophentexte, ersatzweise über die Fußzeile.
function versionScore(ps, lied) {
    // Auch Strophen ohne gedruckte Nummer zählen mit – sonst stünde ein Lied,
    // dessen Strophennummer im Satz fehlt, hier ohne Vergleichstext da.
    const pdfV = canon(ps.verses.map((v) => v.text).join(' '));
    const strophen = lied.text?.strophenEinzeln || [];
    const dbV = canon(
        strophen
            .slice(1)
            .map((s) => dbVerseText(s))
            .join(' '),
    );
    if (pdfV && dbV) return similarity(pdfV, dbV);
    const fp = footerSignature(ps.footerText);
    const fe = footerSignature(buildFooter(lied));
    if (fp && fe) return similarity(fp, fe);
    return 0.5;
}

// Häufige Funktionswörter beider Sprachen – Grundlage der Spracherkennung.
const EN_WORDS = new Set(
    'the and of to you your our my is in we are for with all be his he me i it this that on will thy thee thou lord love let us who from have not no so'.split(
        ' ',
    ),
);
const DE_WORDS = new Set(
    'und der die das ich du wir ist nicht mit dem den ein eine zu in sich auf uns mein dein sein des im ihr er sie es so wie was gott herr mir dir'.split(
        ' ',
    ),
);

// Ist das Lied englischsprachig? Die Datenbank hat kein Sprachfeld, also wird
// gezählt: englische gegen deutsche Funktionswörter in Titel und Strophe 1.
// Strophe 1 und Titel geben die Leitsprache an – mehrsprachige Lieder mit
// deutscher erster Strophe (353 „Lobsingt, ihr Völker alle", danach englisch,
// lateinisch, schwedisch …) bleiben so deutsch. Bei einer Übersetzung zählt
// die zweite Titel-Hälfte („Herbei, all ihr Gläubigen / O Come, All Ye
// Faithful"), sonst die erste; ein Klammerzusatz („10.000 Reasons") nicht.
export function isEnglishSong(lied) {
    const halves = String(lied?.titel || '').split('/');
    const titel = (lied?.deutscheLiedfassung ? halves.slice(1).join(' ') : halves[0]).replace(
        /\([^()]*\)/g,
        ' ',
    );
    const s1 = dbVerseText(lied?.text?.strophenEinzeln?.[0]);
    let en = 0;
    let de = 0;
    for (const w of `${titel} ${s1}`.toLowerCase().match(/\p{L}+/gu) || []) {
        if (EN_WORDS.has(w)) en++;
        if (DE_WORDS.has(w)) de++;
    }
    return en > de;
}

// Fremdsprachig im Sinne des Satzes (Sprach-Überschrift im Liederteil, Kursive
// im Inhaltsverzeichnis): jede Übersetzung (deutsche Liedfassung hinterlegt)
// und jedes englischsprachige Lied, auch ohne deutsche Fassung.
export function isForeignSong(lied) {
    return !!lied?.deutscheLiedfassung || isEnglishSong(lied);
}

// Kasten dort, wo die Sprach-Überschrift stehen müsste: oben in der äußeren
// Ecke (gerade Seiten links, ungerade rechts – wie die Liednummer).
function expectedLanguageLabelRect(page, width) {
    const w = 40;
    return { x: page % 2 === 0 ? 40 : width - w - 38, y: 12, w, h: 10 };
}

// Sprach-Überschrift („ENGLISCH") über fremdsprachigen Liedern: Pflicht bei
// jeder Übersetzung und jedem englischen Lied (isForeignSong), fehl am Platz
// bei einem deutschen Lied. Gesetzt wird sie in Versalien und 7 pt.
function checkLanguageLabel(ps, lied, { languageLabel }) {
    const foreign = isForeignSong(lied);
    // Nur Englisch ist erkennbar; bei anderen Übersetzungen zählt jede Sprache.
    const expected = isEnglishSong(lied) ? 'ENGLISCH' : null;
    const labels = ps.languageLabels || [];
    const base = {
        id: lied.id,
        nummer: ps.nummer ?? null,
        title: lied.titel || `Lied ${ps.nummer}`,
    };
    const page = ps.pages[0];

    if (!foreign) {
        for (const l of labels) {
            languageLabel.push({
                ...base,
                sev: 'warning',
                detail: `Deutsche Fassung trägt die Sprach-Kennzeichnung „${l.text}" (Seite ${l.page})`,
                loc: l.box,
            });
        }
        return;
    }

    const own = labels.filter((l) => l.page === page);
    if (!own.length) {
        const later = labels.length
            ? ` – „${labels[0].text}" steht erst auf Seite ${labels[0].page}`
            : '';
        languageLabel.push({
            ...base,
            sev: 'error',
            detail: `${expected ? 'Englisches Lied' : 'Fremdsprachige Fassung'} ohne Sprach-Kennzeichnung oben in der Ecke (Seite ${page}; erwartet ${expected ? '' : 'z. B. '}„${expected || 'ENGLISCH'}" in ${LANGUAGE_LABEL_PT} pt)${later}`,
            loc: { page, rect: expectedLanguageLabelRect(page, ps.pageWidth || 311.811) },
        });
        return;
    }
    for (const l of own) {
        const upper = l.text.toLocaleUpperCase('de');
        if (expected && upper !== expected) {
            languageLabel.push({
                ...base,
                sev: 'error',
                detail: `Sprach-Kennzeichnung „${l.text}", das Lied ist aber englisch – erwartet „${expected}"`,
                loc: l.box,
            });
        }
        if (l.text !== upper) {
            languageLabel.push({
                ...base,
                sev: 'error',
                detail: `Sprach-Kennzeichnung „${l.text}" nicht in Versalien – erwartet „${upper}"`,
                loc: l.box,
            });
        }
        if (Math.abs(l.size - LANGUAGE_LABEL_PT) > LANGUAGE_LABEL_TOL) {
            languageLabel.push({
                ...base,
                sev: 'error',
                detail: `Sprach-Kennzeichnung „${l.text}" in ${+l.size.toFixed(2)} pt statt ${LANGUAGE_LABEL_PT} pt`,
                loc: l.box,
            });
        }
    }
}

function compareChoral(ps, lied, { choral }) {
    const dbChoral = lied.melodie?.choralbuchNummer;
    const pdfChoral = ps.choralnummer;
    const dbHas = dbChoral != null && String(dbChoral).trim() !== '';
    const pdfHas = pdfChoral != null && String(pdfChoral).trim() !== '';
    if (!dbHas && !pdfHas) return;

    const base = {
        id: lied.id,
        nummer: ps.nummer,
        title: lied.titel || `Lied ${ps.nummer}`,
        loc: ps.choralBox || ps.numberBox,
        pdfChoral: pdfHas ? String(pdfChoral).trim() : '',
        dbChoral: dbHas ? String(dbChoral).trim() : '',
    };
    if (dbHas && pdfHas) {
        if (numKey(pdfChoral) === numKey(dbChoral)) return;
        choral.push({
            ...base,
            sev: 'error',
            detail: `Choralbuchnummer PDF ${pdfChoral} ≠ DB ${dbChoral}`,
        });
    } else if (pdfHas) {
        choral.push({
            ...base,
            sev: 'warning',
            detail: `PDF hat Choralbuchnummer ${pdfChoral}, DB hat keine`,
        });
    } else {
        choral.push({
            ...base,
            sev: 'warning',
            detail: `DB-Choralbuchnummer ${dbChoral} fehlt im PDF`,
        });
    }
}

// Einen Textblock ohne gedruckte Strophennummern den erwarteten DB-Strophen
// zuordnen. Ohne Nummern fehlt die Trennung zwischen den Strophen – der Block
// kann also mehrere Strophen am Stück enthalten (Lied 56). Deshalb wird er der
// Reihe nach an den erwarteten DB-Strophen „abgeschnitten": passt der Anfang zur
// nächsten erwarteten Strophe, wird er als diese Strophe übernommen und der Rest
// weiter zerlegt.
//
// Ergebnis: [{ num, text, … }] oder null, wenn schon die erste Strophe nicht
// passt (dann ist der Block nichts Zuordenbares und wird als solcher gemeldet).
// Die Strophen bekommen `numInferred`, werden danach aber ganz normal gegen die
// DB geprüft – eine fehlende Nummer soll keinen Textfehler verdecken.
// Die DB-Strophe, der ein Textblock am ehesten entspricht (oder null).
function bestVerseMatch(text, strophen) {
    const a = canon(text);
    let best = null;
    for (let i = 0; i < strophen.length; i++) {
        const sim = similarity(a, canon(dbVerseText(strophen[i])));
        if (!best || sim > best.sim) best = { num: i + 1, sim };
    }
    return best && best.sim >= 0.6 ? best : null;
}

function alignStrophen(verse, expectedNums, strophen) {
    // Geschnitten wird an den Zeilen des Blocks, nicht am Fließtext: Nur so
    // bekommt jede Teil-Strophe ihre eigenen Zeilen und damit ihren eigenen
    // Kasten im PDF. (Bei Lied 56 stehen die beiden Strophen sogar auf
    // verschiedenen Seiten – ein gemeinsamer Kasten zeigte auf die falsche.)
    const lines = verse.lines || [];
    const texts = verse.textLines || [];
    if (!lines.length || lines.length !== texts.length) return null;

    const parts = [];
    let i = 0;
    for (const num of expectedNums) {
        if (i >= lines.length) break;
        const db = canon(dbVerseText(strophen[num - 1]));
        if (!db) break;
        // Zeilen aufnehmen, solange sie die Länge der DB-Strophe besser treffen.
        const taken = [];
        const takenTexts = [];
        let text = '';
        while (i < lines.length) {
            const grown = joinDehyphen([...takenTexts, texts[i]]);
            const better =
                !taken.length ||
                Math.abs(canon(grown).length - db.length) <=
                    Math.abs(canon(text).length - db.length);
            if (!better) break;
            taken.push(lines[i]);
            takenTexts.push(texts[i]);
            text = grown;
            i++;
        }
        if (similarity(canon(text), db) < 0.6) break;
        parts.push({
            num,
            text,
            lines: taken,
            textLines: takenTexts,
            box: boxOfLines(taken) || verse.box,
            numInferred: true,
        });
    }
    if (!parts.length) return null;

    // Übrige Zeilen gehören zur letzten Strophe – eine Abweichung fällt dann im
    // Textvergleich auf, statt hier stillschweigend zu verschwinden.
    if (i < lines.length) {
        const last = parts[parts.length - 1];
        last.lines = [...last.lines, ...lines.slice(i)];
        last.textLines = [...last.textLines, ...texts.slice(i)];
        last.text = joinDehyphen(last.textLines);
        last.box = boxOfLines(last.lines) || last.box;
    }
    return parts;
}

// Refrain-Blöcke den DB-Strophen zuschlagen, zu denen sie gehören.
//
// Die DB speichert einen Refrain als Teil einer Strophe („…\n\nRefrain\n…"),
// mal hinten (Lied 286), mal VORN (Lied 135: jede Strophe beginnt mit dem
// Refrain, Strophe 6 hat ihn zusätzlich hinten). Der Satz druckt ihn als eigenen
// Block mit der Überschrift „Refrain" dort, wo er gesungen wird – und die
// Zerlegung hängt jeden unnummerierten Block an die Strophe DAVOR. Bei Lied 135
// stand damit jeder Refrain an der falschen Strophe: der erste (direkt unter
// dem Notensatz, noch vor „2.") galt als „Textblock ohne Strophennummer", jede
// Strophe 2–6 wich im Text ab – sechs Befunde, obwohl Druck und DB dieselbe
// Folge singen (Refrain, Strophe 1, Refrain, Strophe 2, …). Ebenso Lied 250.
//
// Deshalb werden die Refrain-Blöcke aus den Strophen herausgelöst und jeweils
// der Nachbar-Strophe zugeschlagen, deren DB-Text sie enthält: der folgenden,
// wenn das deutlich besser passt, sonst wie bisher der vorangehenden. Ein
// Refrain, der in der DB gar nicht steht, fällt danach weiter im Textvergleich
// auf.
//
// Vorher ein Sonderfall – der Refrain trägt im Satz eine Strophennummer (Lied
// 286, Seite 121: „Refrain / 4. Freude…", die DB hat 3 Strophen). Ein echter
// Satzfehler, aber nur EINER; ohne diese Erkennung zerfiel er in drei Befunde
// (Strophe 3 ohne Refrain, „PDF zeigt Strophe 4", Strophenabstand 3→4).
const REFRAIN_LABEL_LINE = /^\s*(Refrain|Kehrvers)\s*:?\s*$/i;

// Zwei Blöcke zu einem zusammenlegen; Nummer & Co. kommen von `base`.
function mergeVerseBlocks(a, b, base) {
    const { refrain, ...props } = base;
    const lines = [...(a.lines || []), ...(b.lines || [])];
    const textLines = [...(a.textLines || [a.text]), ...(b.textLines || [b.text])];
    return {
        ...props,
        lines,
        textLines,
        text: joinDehyphen(textLines),
        box: boxOfLines(lines) || a.box || b.box,
    };
}

// Einen Block an seinen „Refrain"-Überschriften zerlegen. Die Überschrift
// beginnt den Refrain-Teil (sie steht ja auch in der DB davor).
function splitAtRefrains(v) {
    const texts = v.textLines || [];
    const lines = v.lines || [];
    if (!texts.length || texts.length !== lines.length) return [v];
    const cuts = [];
    texts.forEach((t, j) => {
        if (REFRAIN_LABEL_LINE.test(t)) cuts.push(j);
    });
    if (!cuts.length) return [v];
    const bounds = [0, ...cuts.filter((j) => j > 0), texts.length];
    const pieces = [];
    for (let k = 0; k < bounds.length - 1; k++) {
        const ts = texts.slice(bounds[k], bounds[k + 1]);
        const ls = lines.slice(bounds[k], bounds[k + 1]);
        const isRefrain = REFRAIN_LABEL_LINE.test(ts[0]);
        const props = k === 0 ? v : {};
        pieces.push({
            ...props,
            num: k === 0 ? v.num : null,
            refrain: isRefrain && (k > 0 || v.num == null),
            lines: ls,
            textLines: ts,
            text: joinDehyphen(ts),
            box: boxOfLines(ls) || v.box,
        });
    }
    return pieces;
}

function foldRefrains(verses, strophen, report) {
    const N = strophen.length;
    const inDb = (v) => v?.num >= 1 && v.num <= N;
    const sim = (v, num) => similarity(canon(v.text), canon(dbVerseText(strophen[num - 1])));
    // Wie viel besser passt `merged` zur DB-Strophe als `before`?
    const gain = (before, merged) => sim(merged, merged.num) - sim(before, before.num);

    // 1. Nummerierter Refrain: Die Strophe davor endet mit der Überschrift
    //    „Refrain", der Refrain selbst trägt eine eigene Nummer.
    const fixed = [];
    for (const v of verses) {
        const prev = fixed[fixed.length - 1];
        if (
            v.num != null &&
            inDb(prev) &&
            REFRAIN_LABEL_LINE.test(prev.textLines?.[prev.textLines.length - 1] || '')
        ) {
            const merged = mergeVerseBlocks(prev, v, prev);
            if (sim(merged, prev.num) >= 0.8 && gain(prev, merged) > 0.15) {
                report(
                    'error',
                    `Refrain nach Strophe ${prev.num} ist im Satz als „${v.num}." nummeriert – der Refrain trägt keine Strophennummer`,
                    v.box,
                );
                fixed[fixed.length - 1] = merged;
                continue;
            }
        }
        fixed.push(v);
    }

    // 2. Refrains herauslösen und der passenden Nachbar-Strophe zuschlagen.
    const pieces = fixed.flatMap(splitAtRefrains);
    if (!pieces.some((p) => p.refrain)) return fixed;
    const out = [];
    for (let i = 0; i < pieces.length; i++) {
        const p = pieces[i];
        if (!p.refrain) {
            out.push(p);
            continue;
        }
        const prev = out[out.length - 1];
        const next = pieces[i + 1] && !pieces[i + 1].refrain ? pieces[i + 1] : null;
        const toPrev = inDb(prev) ? gain(prev, mergeVerseBlocks(prev, p, prev)) : 0;
        const toNext = inDb(next) ? gain(next, mergeVerseBlocks(p, next, next)) : 0;
        if (next && toNext > 0.05 && toNext > toPrev) {
            pieces[i + 1] = mergeVerseBlocks(p, next, next);
        } else if (prev) {
            out[out.length - 1] = mergeVerseBlocks(prev, p, prev);
        } else {
            // Nichts davor, und die Strophe danach will ihn nicht: bleibt ein
            // eigener Block (und wird als solcher gemeldet).
            const { refrain, ...rest } = p;
            out.push(rest);
        }
    }
    return out;
}

// Fehlende Glyphen: Kennt die Satzschrift die Zeichen einer Strophe nicht
// (Lied 353: Strophe 9 Japanisch, Strophe 14 Arabisch in Optima), steht im
// Druck für jedes Zeichen dasselbe leere Kästchen – und im Text-Layer immer
// wieder dasselbe Zeichen („すすすすすすすす"). Ein echter Satzfehler, der als
// „PDF: すすすす" aber wie ein Auslesefehler des Checks aussieht.
function looksLikeMissingGlyphs(pdfText, dbText) {
    const letters = (s) => [...String(s || '').replace(/[\s\p{P}\p{N}]/gu, '')];
    const p = letters(pdfText);
    return p.length >= 4 && new Set(p).size === 1 && new Set(letters(dbText)).size >= 3;
}

function compareVerses(ps, lied, { verseText, verseCount, allUnderNotes }) {
    const strophen = lied.text?.strophenEinzeln || [];
    const N = strophen.length; // inkl. Strophe 1 (im Notensatz)
    const title = lied.titel || `Lied ${ps.nummer}`;
    const vc = (sev, detail, loc) =>
        verseCount.push({
            sev,
            id: lied.id,
            nummer: ps.nummer,
            title,
            detail,
            loc: loc || ps.numberBox,
        });

    ps.verses = foldRefrains(ps.verses, strophen, vc);

    // Strophen mit gedruckter Nummer …
    const printed = ps.verses.filter((v) => v.num != null);

    // … die vorher noch auf eine falsche Nummer geprüft werden. Trägt eine
    // Strophe im Satz die falsche Nummer (Lied 24 druckt „1." über den Text von
    // Strophe 2), ist das EIN Satzfehler – ohne diese Korrektur zerfällt er in
    // drei Folgebefunde: der Text wird gegen die falsche DB-Strophe verglichen,
    // die echte Nummer fehlt scheinbar („Lücke in der Nummerierung") und eine
    // Strophe 1 steht scheinbar im Textblock. Maßgeblich ist der Text: Passt er
    // eindeutig besser zu einer anderen DB-Strophe, ist die Nummer falsch.
    for (const v of printed) {
        const own =
            v.num >= 1 && v.num <= N
                ? similarity(canon(v.text), canon(dbVerseText(strophen[v.num - 1])))
                : 0;
        const hit = bestVerseMatch(v.text, strophen);
        if (!hit || hit.num === v.num || hit.sim <= own + 0.15) continue;
        // Nicht auf eine Nummer umbiegen, die eine andere Strophe zu Recht trägt.
        const taken = printed.some(
            (w) =>
                w !== v &&
                w.num === hit.num &&
                similarity(canon(w.text), canon(dbVerseText(strophen[hit.num - 1]))) >= 0.8,
        );
        if (taken) continue;
        vc(
            'error',
            `Strophe ${hit.num} ist im Satz als „${v.num}." nummeriert${v.num === 1 ? ' (Strophe 1 steht im Notensatz)' : ''}`,
            v.box,
        );
        v.num = hit.num;
        v.numFixed = true;
    }

    // Die Nummern, die vor der ersten gedruckten stehen müssten (Strophe 1 steht
    // im Notensatz). Genau diese Strophen kann ein Textblock ohne Nummer enthalten.
    const firstPrinted = printed.length ? Math.min(...printed.map((v) => v.num)) : N + 1;
    const expectedNums = [];
    for (let k = 2; k < firstPrinted && k <= N; k++) expectedNums.push(k);

    // Eine Textstrophe ohne Nummer ist ein Satzfehler (jede Strophe im Textblock
    // muss ihre Nummer tragen). Lässt sie sich einer DB-Strophe zuordnen, wird
    // sie danach trotzdem ganz normal mitgeprüft.
    const verses = [];
    for (const v of ps.verses) {
        if (v.num != null) {
            // Fehlt einer FOLGE-Strophe die Nummer, klebt ihr Text hinten an der
            // Strophe davor (Lied 92: Strophe 4 hängt an der gedruckten „3."),
            // denn splitVerses kann sie nicht von einer über die Seite laufenden
            // Fortsetzung unterscheiden (Lied 29). Die DB kann es: Passt nur der
            // Anfang zur eigenen Strophe und der Rest zur nächsten, sind es zwei
            // – die zweite ohne Nummer. Ein Befund statt dreien (Textfehler +
            // fehlende Strophe + Lücke).
            const tail = [];
            for (let k = v.num; k <= N; k++) tail.push(k);
            const split = tail.length > 1 ? alignStrophen(v, tail, strophen) : null;
            if (split && split.length > 1) {
                split[0].numInferred = false; // deren Nummer steht ja im Satz
                verses.push(split[0]);
                for (const part of split.slice(1)) {
                    vc(
                        'error',
                        `Strophennummer „${part.num}." fehlt im Satz vor „${trunc(part.text, 50)}" – Strophe ist unnummeriert gedruckt`,
                        part.box,
                    );
                    verses.push(part);
                }
                continue;
            }
            verses.push(v);
            continue;
        }
        const parts = expectedNums.length ? alignStrophen(v, expectedNums, strophen) : null;
        if (!parts) {
            // Nicht an der erwarteten Stelle zuzuordnen. Der Text verrät aber
            // meist trotzdem, um welche Strophe es geht – das ist der Hinweis,
            // den der Satz braucht (z. B. Strophe 2 ohne Nummer, während die
            // folgende Strophe fälschlich die 2 trägt).
            const hit = bestVerseMatch(v.text, strophen);
            let hint = '– keiner DB-Strophe zuzuordnen';
            if (hit && hit.num === 1) {
                hint =
                    '– entspricht DB-Strophe 1; die gehört in den Notensatz, nicht in den Textblock';
            } else if (hit) {
                hint = `– entspricht DB-Strophe ${hit.num}; Nummerierung im Satz prüfen`;
            }
            vc('error', `Textblock ohne Strophennummer: „${trunc(v.text, 60)}" ${hint}`, v.box);
            verses.push(v);
            continue;
        }
        for (const part of parts) {
            vc(
                'error',
                `Strophennummer „${part.num}." fehlt im Satz vor „${trunc(part.text, 50)}" – Strophe ist unnummeriert gedruckt`,
                part.box,
            );
            verses.push(part);
        }
    }
    ps.verses = verses;

    // Reihenfolge = Reihenfolge im Satz (inkl. der erschlossenen Nummern).
    const numbered = verses.filter((v) => v.num != null);
    // Kasten-Anker: die Box der genannten Strophe, sonst die Liednummer.
    const boxFor = (num) => numbered.find((v) => v.num === num)?.box || ps.numberBox;

    if (!numbered.length) {
        if (verses.length) return; // nicht zuordenbarer Textblock – schon gemeldet
        if (N > 2) {
            vc(
                'warning',
                `DB hat ${N} Strophen, aber im PDF keine Textstrophe gefunden – bitte prüfen`,
            );
        } else {
            allUnderNotes.push({
                id: lied.id,
                nummer: ps.nummer,
                title,
                detail: `${N || '—'} Strophe(n) – alle im Notensatz`,
                loc: ps.numberBox,
            });
        }
        return;
    }

    const markers = numbered.map((v) => v.num);
    const minM = Math.min(...markers);
    const maxM = Math.max(...markers);

    // Die Nummern müssen im Satz aufsteigend stehen (2 → 3 → 4 …), jede genau
    // einmal und ohne Lücke dazwischen.
    for (let i = 1; i < markers.length; i++) {
        if (markers[i] < markers[i - 1]) {
            vc(
                'error',
                `Strophen nicht aufsteigend nummeriert: Strophe ${markers[i]} steht im Satz nach Strophe ${markers[i - 1]}`,
                boxFor(markers[i]),
            );
        }
    }
    const seen = new Map();
    for (const m of markers) seen.set(m, (seen.get(m) || 0) + 1);
    for (const [num, count] of seen) {
        if (count > 1)
            vc(
                'error',
                `Strophe ${num} kommt ${count}× vor (doppelte Strophennummer)`,
                boxFor(num),
            );
    }
    for (let v = minM; v <= maxM; v++) {
        if (!seen.has(v)) {
            vc(
                'error',
                `Strophe ${v} fehlt (Lücke in der Nummerierung ${minM}…${maxM})`,
                boxFor(v - 1),
            );
        }
    }
    if (maxM < N) {
        vc(
            'error',
            `Strophe${maxM + 1 === N ? '' : 'n'} ${maxM + 1}${maxM + 1 === N ? '' : '–' + N} fehlt im PDF (DB hat ${N} Strophen)`,
            boxFor(maxM),
        );
    }
    if (maxM > N) vc('error', `PDF zeigt Strophe ${maxM}, DB hat nur ${N} Strophen`, boxFor(maxM));
    if (minM === 1) {
        vc('warning', 'Strophe 1 erscheint als Textblock (sollte im Notensatz stehen)', boxFor(1));
    } else if (minM > 3) {
        vc(
            'warning',
            `Text erst ab Strophe ${minM} – ungewöhnlich viele Strophen im Notensatz?`,
            boxFor(minM),
        );
    }

    // Text-Vergleich je Strophe.
    for (const v of numbered) {
        if (v.num < 1 || v.num > N) continue; // Bereich schon oben gemeldet
        const dbText = dbVerseText(strophen[v.num - 1]);
        const a = canon(v.text);
        const b = canon(dbText);
        if (a === b) continue;
        // Jede Abweichung ist ein Fehler. Gewollte Abweichungen kann der Nutzer
        // im PDF-Abgleich abhaken (lokal gespeichert), statt sie automatisch als
        // „geringfügig" zu entschärfen.
        verseText.push({
            sev: 'error',
            id: lied.id,
            nummer: ps.nummer,
            title: `Lied ${ps.nummer} · Strophe ${v.num}`,
            detail: looksLikeMissingGlyphs(v.text, dbText)
                ? `Im Druck stehen statt des Textes leere Kästchen – der Satzschrift fehlen ` +
                  `die Zeichen dieser Strophe (im PDF ist jedes Zeichen dieselbe Ersatzglyphe ` +
                  `„${trunc(v.text, 20)}"). DB: „${trunc(dbText)}"`
                : `PDF: „${trunc(v.text)}" | DB: „${trunc(dbText)}"`,
            pdf: v.text,
            expected: dbText,
            loc: v.box || ps.numberBox,
        });
    }
}

// --- Strophen-Abstand (Layout) ---------------------------------------------
//
// Der Satz setzt zwischen die Textstrophen einen festen Absatzabstand (im
// InDesign-Absatzformat „Abstand davor/danach"). Sollwert: genau 9 pt. Gemessen
// wird der ZUSÄTZLICHE Abstand zwischen dem Ende einer Strophe und dem Beginn der
// nächsten – also der Grundlinien-Abstand über den Strophenumbruch abzüglich des
// normalen Zeilenabstands (Durchschuss) des Liedes. Dadurch ist die Prüfung
// unabhängig von der Schriftgröße.
//
// Grenzen: messbar nur zwischen zwei nummerierten Textstrophen auf DERSELBEN
// Seite (über einen Seitenumbruch hinweg gibt es keinen Abstand zu messen). Den
// Durchschuss erschließt die Funktion aus den Zeilenabständen innerhalb der
// Strophen (Median); fehlt er (lauter einzeilige Strophen), lässt sich der
// Absatzabstand nicht bestimmen und die Prüfung entfällt still. Aus einem
// zusammenhängenden Textblock „herausgelöste" Folgestrophen (Nummer fehlt im
// Satz, `numInferred`) werden übersprungen – zwischen ihnen steht gerade KEIN
// echter Absatzumbruch, und der Satzfehler ist bereits über die Strophen-
// Vollständigkeit gemeldet.

const VERSE_SPACING_PT = 9; // Sollwert des Absatzabstands
const VERSE_SPACING_TOL = 0.1; // erlaubte Abweichung (PDF-Extraktions-Rauschen)

// Grundlinien-Abstände innerhalb der Strophen – Stichprobe für den Durchschuss.
function intraLineGaps(verses) {
    const gaps = [];
    for (const v of verses) {
        const ls = v.lines || [];
        for (let i = 1; i < ls.length; i++) {
            if (ls[i].page === ls[i - 1].page) {
                const d = ls[i].yTop - ls[i - 1].yTop;
                if (d > 0) gaps.push(d);
            }
        }
    }
    return gaps;
}

// Kasten über den Zwischenraum zweier Strophen (für das PDF-Overlay). Bewusst der
// Zwischenraum SELBST: von der Unterkante der letzten Zeile von a (Grundlinie +
// Unterlänge) bis zur Oberkante der ersten Zeile von b (Grundlinie − Oberlänge) –
// NICHT Grundlinie→Grundlinie, sonst läge die erste Zeile von b mit im Kasten und
// es sähe aus wie „Unterkante a → Unterkante b". Breite = über beide Strophen, als
// Grundlinie für die Grenzlinien im Overlay.
function spacingBox(a, b, page) {
    const aLast = a.lines[a.lines.length - 1];
    const bFirst = b.lines[0];
    const items = [...a.lines, ...b.lines].filter((l) => l.page === page).flatMap((l) => l.items);
    const rect = bboxOfItems(items);
    const gapTop = aLast.yTop + aLast.size * 0.3;
    const gapBottom = bFirst.yTop - bFirst.size * 0.9;
    return {
        page,
        rect: {
            x: rect ? rect.x : 40,
            y: gapTop,
            w: rect ? rect.w : 200,
            h: Math.max(gapBottom - gapTop, 3),
        },
    };
}

const fmtPt = (n) => n.toFixed(1).replace('.', ',');
const fmtPt2 = (n) => n.toFixed(2).replace('.', ',');

// Befunde einer Seite mit verdecktem Notensatz: einer je weißer Fläche.
function coveredInkItems(c, pdfSongs, recognized) {
    const ps = pdfSongs.find((s) => s.pages.includes(c.page));
    const rec = ps ? recognized.find((r) => r.nummer === ps.nummer) : null;
    const byCover = new Map();
    for (const h of c.hits) {
        const k = [h.cover.x0, h.cover.y0, h.cover.x1, h.cover.y1].map((v) => v.toFixed(2)).join();
        if (!byCover.has(k)) byCover.set(k, []);
        byCover.get(k).push(h);
    }
    return [...byCover.values()].map((hits) => {
        const cov = hits[0].cover;
        const thin = hits.filter((h) => h.visible > 0.02);
        const gone = hits.filter((h) => h.visible != null && h.visible <= 0.02);
        const goneLong = gone.filter((h) => h.length >= 2);
        const goneEnds = gone.filter((h) => h.length < 2);
        const other = hits.filter((h) => h.visible == null);
        const parts = [];
        if (thin.length) {
            const w = Math.max(...thin.map((h) => h.width));
            const v = Math.min(...thin.map((h) => h.visible));
            parts.push(
                `${thin.length} Strich${thin.length > 1 ? 'e' : ''} zum Teil abgedeckt – sichtbar bleiben ${fmtPt2(v)} von ${fmtPt2(w)} pt, ${thin.length > 1 ? 'sie wirken' : 'er wirkt'} zu dünn`,
            );
        }
        if (goneLong.length) {
            parts.push(
                `${goneLong.length} Strich${goneLong.length > 1 ? 'e' : ''} ganz abgedeckt (fehl${goneLong.length > 1 ? 'en' : 't'} im Druck)`,
            );
        }
        if (goneEnds.length) {
            const len = Math.max(...goneEnds.map((h) => h.length));
            parts.push(
                `${goneEnds.length} Linie${goneEnds.length > 1 ? 'n' : ''} am Ende um bis zu ${fmtPt2(len)} pt gekürzt`,
            );
        }
        if (other.length) {
            parts.push(
                `${other.length} Form${other.length > 1 ? 'en' : ''} des Notensatzes ganz oder teilweise übermalt`,
            );
        }
        const rect = hits.reduce(
            (r, h) => ({
                x: Math.min(r.x, h.rect.x0),
                y: Math.min(r.y, h.rect.y0),
                x1: Math.max(r.x1, h.rect.x1),
                y1: Math.max(r.y1, h.rect.y1),
            }),
            { x: Infinity, y: Infinity, x1: -Infinity, y1: -Infinity },
        );
        return {
            sev: thin.length || goneLong.length ? 'error' : 'warning',
            id: rec?.id ?? null,
            nummer: ps?.nummer,
            title: rec?.title || (ps ? `Lied ${ps.nummer}` : `Seite ${c.page}`),
            detail:
                `Seite ${c.page}: Eine weiße Fläche (x ${fmtPt(cov.x0)}–${fmtPt(cov.x1)} pt, y ${fmtPt(cov.y0)}–${fmtPt(cov.y1)} pt) liegt über dem Notensatz: ` +
                parts.join('; '),
            // Etwas Rand: Der verdeckte Streifen ist oft nur 0,2 pt breit.
            loc: {
                page: c.page,
                rect: {
                    x: rect.x - 3,
                    y: rect.y - 3,
                    w: rect.x1 - rect.x + 6,
                    h: rect.y1 - rect.y + 6,
                },
            },
        };
    });
}

// Absatzabstand aller nummerierten Textstrophen eines Liedes prüfen (Soll 9 pt).
function checkVerseSpacing(ps, lied, { verseSpacing }) {
    // Textstrophen in Satz-Reihenfolge (von oben nach unten, seitenweise).
    const verses = (ps.verses || [])
        .filter((v) => v.lines && v.lines.length)
        .map((v) => ({ v, page: v.lines[0].page, y: v.lines[0].yTop }))
        .sort((A, B) => A.page - B.page || A.y - B.y)
        .map((x) => x.v);
    if (verses.length < 2) return;

    const leadingGaps = intraLineGaps(verses);
    if (!leadingGaps.length) return; // Durchschuss nicht bestimmbar → still übergehen
    const leading = median(leadingGaps);

    for (let i = 1; i < verses.length; i++) {
        const a = verses[i - 1];
        const b = verses[i];
        // Nur echte Absatzumbrüche zwischen zwei nummerierten Strophen; aus einem
        // Block herausgelöste (unnummerierte) Folgestrophen überspringen.
        if (a.num == null || b.num == null || b.numInferred) continue;
        const aLast = a.lines[a.lines.length - 1];
        const bFirst = b.lines[0];
        if (aLast.page !== bFirst.page) continue; // Seitenumbruch – nicht messbar
        const baselineGap = bFirst.yTop - aLast.yTop;
        if (baselineGap <= 0) continue;
        const spacing = baselineGap - leading;
        if (Math.abs(spacing - VERSE_SPACING_PT) <= VERSE_SPACING_TOL) continue;
        verseSpacing.push({
            sev: 'warning',
            id: lied.id,
            nummer: ps.nummer,
            title: `Lied ${ps.nummer} · Strophen ${a.num}–${b.num}`,
            detail: `Absatzabstand Strophe ${a.num}→${b.num}: ${fmtPt(spacing)} pt statt ${VERSE_SPACING_PT} pt`,
            // `dim` markiert den Befund fürs Overlay als Maß-Annotation (Doppelpfeil
            // statt Kasten); `pt` ist der gemessene Absatzabstand.
            dim: { pt: spacing },
            loc: spacingBox(a, b, aLast.page),
        });
    }
}

// Issue #123 (löst #78 ab): Hat ALLEIN die Melodie ein Copyright, steht es im
// Druck in einer eigenen Zeile „Musik © …" unter der „Melodie: …"-Zeile – genau
// so, wie buildFooter es für Export und Kopier-Button erzeugt. Das Label macht
// die Zuordnung zur Melodie eindeutig, egal wie der Satz umbricht:
//   Text: Eberhard Köhler (1927–2014)
//   Melodie: Christian Lahusen (1886–1975) „Noch hinter Berges Rande"
//   Musik © Bärenreiter-Verlag, Kassel
// Hat auch der Text ein Copyright, bleibt das Melodie-Copyright inline hinter
// „Melodie: …"; gleicht es dem Lied-Copyright, steht es nur als Lied-Copyright
// (Regeln in authorFormat.js → footerCopyrights).
//
// Gemeldet wird
//   - eine fehlende „Musik ©"-Zeile, wo sie hingehört (Fehler) – meist steht
//     das Copyright noch inline hinter der Melodie oder als nacktes „© …", das
//     wie ein Copyright für das ganze Lied aussieht;
//   - eine „Musik ©"-Zeile, wo keine hingehört (Warnung).
// Ob der Copyright-TEXT stimmt, prüft der Fußzeilen-Vergleich (compareFooter);
// hier geht es nur um die Form.

// Zeile, mit der der Melodie-Block der Fußzeile beginnt.
const FOOTER_MELODY_LINE =
    /^\s*(text und melodie|melodie und satz|melodie und rechte|melodie)\s*:/i;

// Wo steht das Melodie-Copyright stattdessen? Beschreibung für den Befund.
function misplacedMelodyCopyright(lines) {
    const start = lines.findIndex((l) => FOOTER_MELODY_LINE.test(l));
    if (start !== -1) {
        // Melodie-Zeile samt umbrochener Fortsetzung bis zur nächsten eigenen
        // Angabe (Label- oder „©"-Zeile).
        for (let i = start; i < lines.length; i++) {
            const l = lines[i];
            if (i > start && (FOOTER_LABEL.test(l) || FOOTER_COPYRIGHT.test(l))) break;
            if (/©/.test(l)) return 'steht noch inline hinter der „Melodie: …"-Zeile';
        }
    }
    if (lines.some((l) => FOOTER_COPYRIGHT.test(l))) {
        return 'steht als „© …" ohne „Musik" in einer eigenen Zeile – dadurch wirkt es wie ein Copyright für das ganze Lied';
    }
    return 'fehlt im Druck';
}

// Warum keine Musik-Zeile hingehört – je Platzierung aus melodyCopyrightPlacement.
const NO_MUSIC_LINE_REASON = {
    inline: 'auch der Text hat ein Copyright – dann steht das Melodie-Copyright wie bisher hinter „Melodie: …"',
    lied: 'das Melodie-Copyright ist gleich dem Lied-Copyright und steht deshalb nur einmal als „© …" am Ende',
    none: 'laut Redaktionssystem hat die Melodie kein eigenes Copyright',
};

export function compareCopyrightScope(ps, lied, { copyrightScope }) {
    const expectedLine = buildFooter(lied)
        .split('\n')
        .find((l) => FOOTER_MUSIC_COPYRIGHT.test(l));
    const lines = ps.footerLines || [];
    // Ganz ohne gedruckte Fußzeile meldet das schon der Fußzeilen-Vergleich.
    if (!lines.length) return;
    const hasMusicLine = lines.some((l) => FOOTER_MUSIC_COPYRIGHT.test(l));
    if (!!expectedLine === hasMusicLine) return;

    const base = {
        id: lied.id,
        nummer: ps.nummer,
        title: lied.titel || `Lied ${ps.nummer}`,
        loc: ps.footerBox || ps.numberBox,
    };
    // Bewusst ohne pdf/expected: sonst zeigt die Befund-Liste nur den Wort-Diff
    // der Fußzeile und nicht die Erklärung, WO das Copyright steht.
    if (expectedLine) {
        copyrightScope.push({
            ...base,
            sev: 'error',
            detail: `Melodie-Copyright ${misplacedMelodyCopyright(lines)}. Erwartet wird eine eigene Zeile unter der Melodie: „${expectedLine}"`,
        });
    } else {
        copyrightScope.push({
            ...base,
            sev: 'warning',
            detail: `Im Druck steht eine Zeile „Musik © …", aber ${NO_MUSIC_LINE_REASON[melodyCopyrightPlacement(lied)]}.`,
        });
    }
}

function compareFooter(ps, lied, { footer }) {
    const expected = buildFooter(lied);
    const pdfFooter = ps.footerText;
    const eSig = footerSignature(expected);
    const pSig = footerSignature(pdfFooter);

    if (footerSignaturesMatch(expected, pdfFooter)) return;
    if (!eSig && !pSig) return;

    // Beide Seiten vorhanden und abweichend → Fehler. Fehlt eine Seite ganz
    // (keine Autordaten), bleibt es eine Warnung (nichts zu vergleichen).
    const sev = eSig && pSig ? 'error' : 'warning';
    const flat = (s) => s.replace(/\s*\n\s*/g, ' ').trim();

    footer.push({
        sev,
        id: lied.id,
        nummer: ps.nummer,
        title: lied.titel || `Lied ${ps.nummer}`,
        detail: `PDF: „${flat(pdfFooter) || '(leer)'}" | Erwartet: „${flat(expected) || '(leer – keine Autordaten in DB)'}"`,
        pdf: pdfFooter,
        expected,
        loc: ps.footerBox || ps.numberBox,
    });
}
