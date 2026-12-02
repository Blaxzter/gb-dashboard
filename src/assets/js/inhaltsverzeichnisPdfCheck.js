// Sicherheitsnetz-Prüfung der Inhaltsverzeichnis-PDF gegen die Datenbank.
//
// Neben dem Liederteil geht auch das alphabetische Inhaltsverzeichnis („ABC")
// als eigene PDF in den Druck. Es besteht nur aus zwei Angaben je Zeile:
//
//     NR   ABC
//      1   Abend wird es wieder
//      7   All unser Leben und Wandern
//      7   All Our Lives and Travels        ← fremdsprachige Fassung
//
// Geprüft wird deshalb genau das, was dort steht:
//   * die Schreibweise der Titel gegen den Titel in der Datenbank und
//   * die Reihenfolge/Vollständigkeit (jedes genommene Lied genau einmal,
//     Liednummern aufsteigend in der Lesereihenfolge).
//
// Die Nummern wurden in der alphabetischen Titel-Reihenfolge des Gesangbuchs
// vergeben (siehe Nummerngenerierung) – aufsteigende Nummern sind damit
// gleichbedeutend mit der korrekten ABC-Sortierung. Die deutschen Sonder-
// regeln der Sortierung müssen hier also nicht nachgebaut werden.
//
// Der Aufbau der Seite wird nicht fest verdrahtet, sondern aus dem Satz
// gelesen: Die Liednummern stehen rechtsbündig in ihrer Spalte, ihre rechte
// Kante ist damit über alle Seiten hinweg konstant. Aus den geclusterten
// rechten Kanten ergeben sich die Spalten (aktuell zwei je Seite).
//
// Bei gespiegeltem Satzspiegel (einspaltige Fassung mit Bundsteg) liegt die
// Nummernspalte auf geraden und ungeraden Seiten unterschiedlich weit links.
// Die Cluster sind dann Spalten-*Lagen*, nicht Spalten einer Seite – welche
// davon eine Seite tatsächlich benutzt, entscheidet `pageColumns`.

import { resolveLiednummer2026, similarity } from '@/assets/js/utils';
import { isGenommen } from '@/assets/js/gesangbuchChecks';
import { groupByTocKategorie } from '@/assets/js/ivzKategorien';
import {
    assignItemFingerprints,
    bboxOfItems,
    canon,
    isEnglishSong,
    isForeignSong,
    makeCheck,
    numInt,
    numKey,
} from '@/assets/js/printPdfCheck';

// Eine Liednummer im Inhaltsverzeichnis: reine Zahl, optional mit Buchstaben-
// Suffix (12a). Mehr steht in der Nummernspalte nicht.
const NUM_RE = /^\d{1,4}[a-zA-Z]?$/;

// Toleranz, mit der zwei rechte Kanten als „dieselbe Spalte" gelten (pt).
const COL_TOL = 3;
// Wie weit links der Nummernspalte eine Spalte beginnt. Die Nummern sind
// rechtsbündig; eine dreistellige Zahl ragt rund 17 pt nach links.
const COL_LEFT_PAD = 40;
// Mindestzahl an Nummern, ab der ein x-Cluster als Spalte gilt. Eine Liedseite
// des Liederteils trägt höchstens zwei Zahlen (Lied- und Choralbuchnummer) –
// so bleiben die beiden PDF-Sorten sicher auseinanderzuhalten.
const COL_MIN_NUMBERS = 5;

// --- Extraktion ------------------------------------------------------------

// Text-Items einer Seite mit Position (x, yTop von oben) und Schriftgrad.
// Mit `withFonts` zusätzlich `italic` je Item (siehe fontNames) – kostet einen
// getOperatorList-Lauf je Seite und wird deshalb nur für die Prüfung selbst
// gebraucht, nicht für detectPdfKind.
async function pageItems(page, { withFonts = false } = {}) {
    const viewport = page.getViewport({ scale: 1 });
    const items = [];
    const content = await page.getTextContent();
    const names = withFonts ? await fontNames(page, content) : null;
    for (const it of content.items) {
        if (typeof it.str !== 'string' || !it.str.trim()) continue;
        const t = it.transform;
        const font = it.fontName || '';
        items.push({
            str: it.str,
            x: t[4],
            yTop: viewport.height - t[5], // von oben: Lesereihenfolge = aufsteigend
            width: it.width || 0,
            size: Math.abs(t[3]) || it.height || 0,
            font,
            italic: names ? isItalic(names[font], t) : null,
        });
    }
    return { items, width: viewport.width, height: viewport.height, fontInfo: !!names?.ok };
}

// Echte Schriftnamen der Seite („AJMGMT+OptimaLTStd-Italic"). Der Text-Layer
// nennt nur pdf.js-interne Ids (g_d0_f2) und eine generische Familie
// („sans-serif") – ob kursiv gesetzt ist, steht erst im geladenen Font-Objekt,
// und das gibt es erst nach getOperatorList. `ok` = mindestens ein Name gelesen.
async function fontNames(page, content) {
    const names = { ok: false };
    if (typeof page.getOperatorList !== 'function' || !page.commonObjs) return names;
    try {
        await page.getOperatorList();
    } catch {
        return names;
    }
    for (const it of content.items) {
        const id = it.fontName;
        if (!id || id in names) continue;
        try {
            names[id] = page.commonObjs.get(id)?.name || '';
            if (names[id]) names.ok = true;
        } catch {
            names[id] = ''; // Font (noch) nicht aufgelöst
        }
    }
    return names;
}

// Kursiv: Schnitt im Fontnamen – oder schräg gestellt (künstliche Kursive über
// die Textmatrix, transform[2] ≠ 0).
function isItalic(fontName, transform) {
    if (/italic|oblique|kursiv/i.test(fontName || '')) return true;
    return Math.abs(transform?.[2] || 0) > 0.01;
}

// Spalten aus den rechten Kanten der reinen Zahl-Items ableiten (siehe Kopf).
// Rückgabe: nach x sortierte Spalten mit `right` (Kante der Nummernspalte),
// `left` (Beginn der Spalte) und `count` (gefundene Nummern).
export function detectColumns(pagesItems) {
    const edges = [];
    for (const items of pagesItems) {
        for (const it of items) {
            if (NUM_RE.test(it.str.trim())) edges.push(it.x + it.width);
        }
    }
    edges.sort((a, b) => a - b);

    const clusters = [];
    for (const e of edges) {
        const last = clusters[clusters.length - 1];
        if (last && e - last[last.length - 1] <= COL_TOL) last.push(e);
        else clusters.push([e]);
    }

    const cols = clusters
        .filter((c) => c.length >= COL_MIN_NUMBERS)
        .map((c) => ({
            right: c[Math.floor(c.length / 2)],
            min: c[0],
            max: c[c.length - 1],
            count: c.length,
        }));

    return withBounds(cols);
}

// Spaltenbeginn/-ende aus der Lage der Nummernspalten ableiten.
function withBounds(cols) {
    return cols.map((c, i) => ({
        ...c,
        left: c.right - COL_LEFT_PAD,
        // Bis zum Beginn der nächsten Spalte; die letzte läuft bis zum Rand.
        end: i + 1 < cols.length ? cols[i + 1].right - COL_LEFT_PAD : Infinity,
    }));
}

// Liegt die rechte Kante `edge` in der Nummernspalte `col`?
function inNumberColumn(col, edge) {
    const min = col.min ?? col.right;
    const max = col.max ?? col.right;
    return edge >= min - COL_TOL && edge <= max + COL_TOL;
}

// Die Spalten, die eine Seite tatsächlich benutzt: jene Nummernspalten-Lagen,
// in denen auf dieser Seite mindestens eine Nummer steht. Trägt die Seite gar
// keine Nummer (nur Fortsetzungszeilen), gilt `fallback`.
export function pageColumns(columns, items, fallback = columns) {
    const used = columns.filter((col) =>
        items.some((it) => NUM_RE.test(it.str.trim()) && inNumberColumn(col, it.x + it.width)),
    );
    return used.length ? withBounds(used) : fallback;
}

// Items einer Spalte zu Zeilen gruppieren (nach yTop mit Toleranz).
function groupRows(items) {
    const sorted = [...items].sort((a, b) => a.yTop - b.yTop || a.x - b.x);
    const rows = [];
    for (const it of sorted) {
        const last = rows[rows.length - 1];
        const tol = Math.max(2.5, (it.size || 10) * 0.4);
        if (last && Math.abs(it.yTop - last.yTop) <= tol) last.items.push(it);
        else rows.push({ yTop: it.yTop, items: [it] });
    }
    for (const row of rows) row.items.sort((a, b) => a.x - b.x);
    return rows;
}

// Zeilentext aus den Items zusammensetzen; Leerzeichen nur bei echter x-Lücke.
function rowText(items) {
    let out = '';
    let prev = null;
    for (const it of items) {
        if (prev) {
            const gap = it.x - (prev.x + prev.width);
            if (gap > (prev.size || 10) * 0.15 && !/\s$/.test(out) && !/^\s/.test(it.str)) {
                out += ' ';
            }
        }
        out += it.str;
        prev = it;
    }
    return out.replace(/[ \t]+/g, ' ').trim();
}

// Umbrochene Titelzeilen zusammenfügen. `dehyphen` löst die Silbentrennung am
// Zeilenende auf („mei-" + „nem" -> „meinem"); ohne sie bleibt der Bindestrich
// stehen („Halleluja-" + „Lied" -> „Halleluja-Lied"). Beide Lesarten werden
// geführt, weil dem Satz nicht anzusehen ist, ob der Bindestrich am Zeilenende
// ein Trennstrich ist oder zum Titel gehört.
function joinRows(texts, { dehyphen }) {
    let out = '';
    for (let i = 0; i < texts.length; i++) {
        const seg = texts[i].trim();
        if (i === 0) {
            out = seg;
        } else if (/[-­]$/.test(out)) {
            out = (dehyphen ? out.replace(/[-­]$/, '') : out) + seg;
        } else {
            out = out + ' ' + seg;
        }
    }
    return out;
}

// Eine Inhaltsverzeichnis-PDF in Einträge zerlegen.
// Rückgabe: { entries, columns, skipped, pageCount, pageSizes }.
//
// `pages` (optional): nur diese Seiten lesen (1-basiert, aufsteigend) – für das
// Inhaltsverzeichnis am Ende einer Gesamt-PDF. Seitenangaben in den Befunden
// bleiben die der ganzen PDF; `pageCount` zählt dann nur die gelesenen Seiten.
//
// Ein Eintrag beginnt mit einer Nummer in der Nummernspalte; eine Zeile ohne
// Nummer ist die Fortsetzung des zuletzt begonnenen Eintrags (umbrochener
// Titel). Zeilen vor dem ersten Eintrag (Deckblatt, Spaltenkopf „NR ABC")
// werden als `skipped` gemeldet, statt still zu verschwinden.
export async function extractIvzEntries(pdfDoc, { pages } = {}) {
    const pageNums = pages?.length
        ? pages
        : Array.from({ length: pdfDoc.numPages }, (_, i) => i + 1);
    const pageCount = pageNums.length;
    const pageSizes = {};
    const perPage = [];
    // Ließ sich irgendwo ein Schriftname lesen? Sonst ist „kursiv" unbekannt
    // und der Kursiv-Check wird übersprungen statt alles anzumeckern.
    let fontInfo = false;
    for (const p of pageNums) {
        const page = await pdfDoc.getPage(p);
        const { items, width, height, fontInfo: fi } = await pageItems(page, { withFonts: true });
        pageSizes[p] = { width, height };
        perPage.push(items);
        if (fi) fontInfo = true;
    }

    const columns = detectColumns(perPage);
    const entries = [];
    const skipped = [];
    const headings = [];
    const alignment = []; // Spalten, deren Nummern nicht rechtsbündig stehen
    let cur = null;
    // Teil des Verzeichnisses: 'abc' (alphabetisch) oder 'kategorie'; dazu die
    // laufende Kategorie-Überschrift. Eine Überschrift kann über zwei Zeilen
    // gehen („KIRCHENTAG UND GEBURTSTAG / JOSEPH WEISSENBERGS").
    let section = 'abc';
    let heading = null;

    // Spalten je Seite; Seiten ohne Nummer erben die Lage der vorletzten Seite
    // (gleiche Seitenparität bei gespiegeltem Satzspiegel).
    const colsByPage = [];

    for (let k = 0; k < pageCount; k++) {
        // Seitennummer in der PDF; `k` zählt die gelesenen Seiten.
        const p = pageNums[k];
        // Zwischentitel-Seite („INHALTSVERZEICHNIS / Kategorien"): keine
        // einzige Nummer, aber das Wort „Inhaltsverzeichnis". Sie leitet einen
        // Teil ein – seit November 2026 folgt dem alphabetischen Verzeichnis ein
        // zweites nach Kategorien.
        const pageText = perPage[k].map((i) => i.str).join(' ');
        const hasNumbers = perPage[k].some((i) => NUM_RE.test(i.str.trim()));
        if (!hasNumbers && /inhaltsverzeichnis/i.test(pageText)) {
            section = /kategorie/i.test(pageText) ? 'kategorie' : 'abc';
            heading = null;
            cur = null;
            for (const row of groupRows(perPage[k])) {
                skipped.push({ page: p, text: rowText(row.items) });
            }
            colsByPage[k] = colsByPage[k - 2] || columns;
            continue;
        }

        const pageCols = pageColumns(columns, perPage[k], colsByPage[k - 2] || columns);
        colsByPage[k] = pageCols;
        // Was links der ersten Spalte steht, gehört zu keinem Eintrag (Kolumnen-
        // ziffer, Marginalie). Nicht still verwerfen: Es könnte auch eine aus
        // dem Rahmen gelaufene Zeile sein.
        const firstCol = pageCols[0];
        if (firstCol) {
            const outside = perPage[k].filter((i) => i.x < firstCol.left);
            for (const row of groupRows(outside)) {
                skipped.push({ page: p, text: rowText(row.items) });
            }
        }
        // Lesereihenfolge: erst die linke Spalte ganz, dann die rechte.
        for (const col of pageCols) {
            const colItems = perPage[k].filter((i) => i.x >= col.left && i.x < col.end);
            const colNumbers = []; // Nummern der Einträge dieser Spalte (Bündigkeit)
            for (const row of groupRows(colItems)) {
                const first = row.items[0];
                // Steht das erste Item rechtsbündig in der Nummernspalte, ist es
                // die Liednummer – sonst beginnt die Zeile erst im Titelfeld.
                const edge = first.x + first.width;
                const inNumberSlot = inNumberColumn(col, edge);
                // Eine Zahl vorn in der Zeile, die schon vor der Nummernspalten-
                // Kante endet, ist ebenfalls eine Liednummer – nur nicht rechts-
                // bündig gesetzt (Seite 14, REFORMATIONSFEST: alle Nummern links-
                // bündig, sichtbar an der „15"). Ohne diese Lesart fiel der
                // Eintrag still unter „übersprungen".
                const looseNumber =
                    !inNumberSlot &&
                    row.items.length > 1 &&
                    edge < (col.min ?? col.right) - COL_TOL;
                const isNumber = (inNumberSlot || looseNumber) && NUM_RE.test(first.str.trim());
                const text = rowText(row.items);

                if (!inNumberSlot && isHeadingText(text)) {
                    // Kategorie-Überschrift (Versalien, ohne Nummer). Folgt sie
                    // direkt auf eine Überschriftzeile ohne Einträge, ist sie
                    // deren zweite Zeile.
                    const prevRow = heading?.rows[heading.rows.length - 1];
                    if (
                        heading &&
                        !heading.count &&
                        prevRow.page === p &&
                        row.yTop - prevRow.yTop < 2 * (first.size || 10)
                    ) {
                        heading.rows.push({ page: p, text, items: row.items, yTop: row.yTop });
                    } else {
                        heading = {
                            page: p,
                            rows: [{ page: p, text, items: row.items, yTop: row.yTop }],
                            count: 0,
                        };
                        headings.push(heading);
                    }
                    section = 'kategorie';
                    cur = null;
                } else if (isNumber && row.items.length > 1) {
                    cur = {
                        nummer: first.str.trim(),
                        numberItem: first,
                        page: p,
                        numberBox: { page: p, rect: bboxOfItems([first]) },
                        rows: [{ page: p, text: rowText(row.items.slice(1)), items: row.items }],
                        titleItems: row.items.slice(1),
                        section,
                        heading: section === 'kategorie' ? heading : null,
                    };
                    if (cur.heading) cur.heading.count++;
                    entries.push(cur);
                    colNumbers.push({ item: first, nummer: cur.nummer });
                } else if (!isNumber && !inNumberSlot && cur) {
                    // Fortsetzungszeile eines umbrochenen Titels.
                    cur.rows.push({ page: p, text: rowText(row.items), items: row.items });
                    cur.titleItems.push(...row.items);
                } else {
                    skipped.push({ page: p, text: rowText(row.items) });
                }
            }
            const off = numberAlignment(colNumbers);
            if (off) alignment.push({ page: p, ...off, box: { page: p, rect: off.rect } });
        }
    }

    // Überschriften ohne einen einzigen Eintrag sind keine Kategorien, sondern
    // Zwischentitel des Nachspanns („EDITORISCHE NOTIZ", „GOTT IST LIEBE") –
    // wie die übrigen Zeilen ohne Nummer als übersprungen melden.
    const kategorien = [];
    for (const h of headings) {
        h.name = h.rows
            .map((r) => r.text.trim())
            .join(' ')
            .replace(/\s+/g, ' ');
        h.box = boxOfRows(h.rows);
        if (h.count) {
            h.index = kategorien.length;
            kategorien.push(h);
        } else {
            skipped.push({ page: h.page, text: h.name });
        }
    }
    skipped.sort((a, b) => a.page - b.page);

    entries.forEach((e, i) => {
        e.index = i; // Lesereihenfolge, für den Reihenfolge- und Umbruch-Vergleich
        e.kategorie = e.heading?.name ?? null;
        e.kategorieIndex = e.heading?.index ?? null;
        delete e.heading;
        const texts = e.rows.map((r) => r.text);
        e.titel = joinRows(texts, { dehyphen: true });
        // Zweite Lesart mit erhaltenem Bindestrich (siehe joinRows).
        e.titelHyphen = joinRows(texts, { dehyphen: false });
        e.titleBox = boxOfRows(e.rows);
        // Anker für Befunde: Nummer und Titel der ersten Zeile zusammen.
        e.box = boxOfRows([e.rows[0]]) || e.numberBox;
        // Satzschnitt des Eintrags: fremdsprachige Fassungen stehen kursiv
        // (Nummer UND Titel). Gemischt = ein Teil kursiv, ein Teil nicht.
        if (fontInfo) {
            const titleItems = e.titleItems.filter((it) => it.str.trim());
            e.numberItalic = !!e.numberItem?.italic;
            e.titleItalic = titleItems.length
                ? titleItems.every((it) => it.italic)
                    ? true
                    : titleItems.some((it) => it.italic)
                      ? 'mixed'
                      : false
                : null;
        }
        delete e.numberItem;
    });

    return {
        entries,
        columns,
        skipped,
        pageCount,
        pageSizes,
        fontInfo,
        alignment,
        kategorien: kategorien.map((h) => ({
            name: h.name,
            page: h.page,
            box: h.box,
            index: h.index,
            count: h.count,
        })),
    };
}

// Stehen die Nummern einer Spalte bündig rechts? Abweichung = rechte Kante
// mehr als COL_TOL vom Median der Spalte entfernt. Stehen dabei alle linken
// Kanten gleich, ist die Spalte linksbündig gesetzt – dann fällt nur die
// kürzere Nummer aus der Reihe, gemeint ist aber die ganze Spalte.
function numberAlignment(nums) {
    if (nums.length < 2) return null;
    const rights = nums.map((n) => n.item.x + n.item.width);
    const sorted = [...rights].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    const off = nums.filter((n, i) => Math.abs(rights[i] - med) > COL_TOL);
    if (!off.length) return null;
    const lefts = nums.map((n) => n.item.x);
    const leftAligned = Math.max(...lefts) - Math.min(...lefts) <= 1.5;
    const hit = leftAligned ? nums : off;
    return {
        kind: leftAligned ? 'left' : 'ragged',
        nummern: hit.map((n) => n.nummer),
        rect: bboxOfItems(hit.map((n) => n.item)),
    };
}

// Kategorie-Überschrift: Zeile in Versalien („ADVENT", „EWIGKEITSSONNTAG
// (TOTENSONNTAG)"). Titel stehen nie ganz in Versalien.
function isHeadingText(text) {
    const letters = text.match(/\p{L}/gu) || [];
    if (letters.length < 3) return false;
    return !/\p{Ll}/u.test(text);
}

// Kasten über die Items mehrerer Zeilen (Seite der ersten Zeile).
function boxOfRows(rows) {
    if (!rows || !rows.length) return null;
    const page = rows[0].page;
    const items = rows.filter((r) => r.page === page).flatMap((r) => r.items);
    const rect = bboxOfItems(items);
    return rect ? { page, rect } : null;
}

// Die Seiten des Inhaltsverzeichnisses in einer GESAMT-PDF (Liederteil +
// Nachspann). Gesucht wird ab `from` (der ersten Seite nach dem letzten Lied):
// Das Verzeichnis beginnt mit der Titelseite „Inhaltsverzeichnis" und reicht,
// solange die Seiten Nummernspalten tragen – Zwischentitel und Leerseiten
// dazwischen gehören dazu; eine kleine Kategorie trägt nur wenige Nummern
// (CHRISTI HIMMELFAHRT: 4). Die erste Seite mit Text, aber ohne jede Nummer,
// beendet es – dort beginnt der übrige Nachspann (Editorische Notiz,
// Impressum), der nicht mitgeprüft wird. Leer, wenn es keins gibt.
export async function findIvzPages(pdfDoc, { from = 1 } = {}) {
    const out = [];
    let started = false;
    let pendingBlank = [];
    for (let p = Math.max(1, from); p <= pdfDoc.numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const { items } = await pageItems(page);
        const text = items.map((i) => i.str).join(' ');
        const numbers = items.filter((i) => NUM_RE.test(i.str.trim())).length;
        const title = numbers === 0 && /inhaltsverzeichnis/i.test(text);
        if (!text.trim()) {
            if (started) pendingBlank.push(p);
            continue;
        }
        if (title || (started && numbers > 0)) {
            started = true;
            out.push(...pendingBlank, p);
            pendingBlank = [];
        } else if (started) {
            break;
        }
    }
    return out;
}

// Welche Sorte Druck-PDF liegt vor? Das Inhaltsverzeichnis trägt pro Seite
// dutzende rechtsbündige Liednummern in festen Spalten, eine Liedseite des
// Liederteils höchstens zwei Zahlen (Lied- und Choralbuchnummer). Geprüft
// werden nur die ersten Seiten – der Liederteil hat mehrere hundert.
export async function detectPdfKind(pdfDoc, { maxPages = 4 } = {}) {
    const pages = [];
    const n = Math.min(pdfDoc.numPages, maxPages);
    for (let p = 1; p <= n; p++) {
        const page = await pdfDoc.getPage(p);
        pages.push((await pageItems(page)).items);
    }
    return detectColumns(pages).length ? 'inhaltsverzeichnis' : 'lieder';
}

// --- Vergleich PDF ↔ DB ----------------------------------------------------

// Vergleichsformen eines DB-Titels. Zweisprachige Lieder tragen in der Daten-
// bank beide Titel in einem Feld („Nun danket alle Gott / Now Thank We All Our
// God"); im Inhaltsverzeichnis steht die Übersetzung dagegen als eigener
// Eintrag mit nur ihrem Titel. Deshalb gilt neben dem ganzen Titel auch jede
// durch „/" getrennte Hälfte als gültige Schreibweise.
export function titleVariants(titel) {
    const full = canon(titel);
    const parts = String(titel || '')
        .split('/')
        .map((p) => canon(p))
        .filter(Boolean);
    return parts.length > 1 ? [full, ...parts] : [full];
}

// Abschließender Klammerzusatz eines Titels („… (Unser Vater)"). In der Daten-
// bank steht dort der geläufige Zweitname; im Druck wird er weggelassen.
function stripSuffix(s) {
    return s.replace(/\s*\([^()]*\)\s*$/u, '').trim();
}

// Die beiden Lesarten des gedruckten Titels (mit/ohne aufgelöste Silbentrennung).
function pdfForms(entry) {
    const a = canon(entry.titel);
    const b = canon(entry.titelHyphen);
    return a === b ? [a] : [a, b];
}

// Bewertung eines gedruckten Titels gegen eine DB-Fassung:
//   'ok'     – Schreibweise stimmt (ganzer Titel oder eine Titel-Hälfte)
//   'suffix' – stimmt bis auf den fehlenden Klammerzusatz der Datenbank
//   'diff'   – abweichende Schreibweise
export function titleVerdict(entry, titel) {
    const forms = pdfForms(entry);
    const variants = titleVariants(titel);
    if (variants.some((v) => forms.includes(v))) return 'ok';
    if (variants.map(stripSuffix).some((v) => v && forms.includes(v))) return 'suffix';
    return 'diff';
}

// Ähnlichkeit eines gedruckten Eintrags zu einer DB-Fassung (0..1) – Grundlage
// der Zuordnung, wenn eine Liednummer mehrere Fassungen hat (Lied +
// Übersetzung). Der ganze Titel schlägt die Titel-Hälfte: Sonst könnte die
// deutsche Zeile ebenso gut der Übersetzungs-Fassung zugeschlagen werden,
// deren Titel mit genau demselben deutschen Titel beginnt.
function versionScore(entry, lied) {
    const forms = pdfForms(entry);
    const variants = titleVariants(lied.titel);
    if (forms.includes(variants[0])) return 1;
    if (variants.slice(1).some((v) => forms.includes(v))) return 0.95;
    let best = 0;
    for (const v of variants) {
        for (const f of forms) best = Math.max(best, similarity(v, f));
    }
    return Math.min(best, 0.9);
}

// Vorkommen einer Liednummer den DB-Fassungen zuordnen – die ähnlichsten Paare
// zuerst (greedy), analog zum Liederteil. Übrige Vorkommen sind „extra".
function assignVersions(occs, dbCands) {
    if (occs.length === 1 && dbCands.length === 1) {
        return { pairs: [{ entry: occs[0], lied: dbCands[0] }], extra: [] };
    }
    const scored = [];
    for (const entry of occs) {
        for (const lied of dbCands) scored.push({ entry, lied, score: versionScore(entry, lied) });
    }
    scored.sort((a, b) => b.score - a.score);
    const usedEntry = new Set();
    const usedLied = new Set();
    const pairs = [];
    for (const s of scored) {
        if (usedEntry.has(s.entry) || usedLied.has(s.lied)) continue;
        usedEntry.add(s.entry);
        usedLied.add(s.lied);
        pairs.push({ entry: s.entry, lied: s.lied });
    }
    return { pairs, extra: occs.filter((e) => !usedEntry.has(e)) };
}

// Die DB-Schreibweise, gegen die der gedruckte Titel gehalten wird: bei zwei-
// sprachigen Titeln die Hälfte, die im Druck steht – sonst der ganze Titel.
function expectedTitle(entry, titel) {
    const forms = pdfForms(entry);
    const raw = String(titel || '').split('/');
    if (raw.length > 1) {
        const hit = raw.find((p) => {
            const c = canon(p);
            return forms.includes(c) || forms.includes(stripSuffix(c));
        });
        if (hit) return hit.trim();
        // Keine Hälfte getroffen: die dem Druck ähnlichste nehmen, damit der
        // Vergleich die deutsche Zeile nicht gegen die englische hält.
        let best = null;
        for (const p of raw) {
            const c = canon(p);
            const score = Math.max(...forms.map((f) => similarity(c, f)));
            if (!best || score > best.score) best = { text: p.trim(), score };
        }
        if (best && best.score >= 0.5) return best.text;
    }
    return String(titel || '').trim();
}

// Satzfehler „Liednummer steht auf der Fortsetzungszeile": Läuft ein Titel über
// zwei Zeilen und rutscht die Nummer des nächsten Liedes auf die zweite Zeile,
// erscheint der Rest des ersten Titels als Anfang des nächsten Eintrags:
//
//     195  Gleich einem Baum, der gepflanzt an den
//     196  Bächen
//          Glocken läutet in den Landen
//
// Beide Einträge sind dann falsch – aber es ist EIN Satzfehler. Erkannt wird er
// daran, dass der gedruckte Titel genau den Anfang seines DB-Titels trägt und
// der fehlende Rest den nächsten Eintrag anführt. Beide Titel gelten danach als
// geprüft, gemeldet wird nur die verrutschte Nummer.
function foldWrappedNumbers(matches, wrapped) {
    for (let i = 0; i + 1 < matches.length; i++) {
        const a = matches[i];
        const b = matches[i + 1];
        if (a.titleOk || b.titleOk) continue;
        const dbA = canon(expectedTitle(a.entry, a.lied.titel));
        const pdfA = canon(a.entry.titel);
        if (!dbA.startsWith(pdfA + ' ')) continue;
        const rest = dbA.slice(pdfA.length + 1);
        const dbB = canon(expectedTitle(b.entry, b.lied.titel));
        if (canon(b.entry.titel) !== `${rest} ${dbB}`) continue;

        wrapped.push({
            sev: 'error',
            id: b.lied.id,
            nummer: b.entry.nummer,
            title: `Liednummer ${b.entry.nummer} steht auf der Fortsetzungszeile`,
            detail:
                `Der Titel von Lied ${a.entry.nummer} ist umbrochen („${rest}" steht in der` +
                ` zweiten Zeile), die Liednummer ${b.entry.nummer} steht aber neben dieser` +
                ` Fortsetzung statt neben „${dbB}".`,
            loc: b.entry.numberBox || b.entry.box,
        });
        a.titleOk = true;
        b.titleOk = true;
        i++; // beide Einträge sind abgehandelt
    }
}

const CAT_COMPLETE = 'Vollständigkeit & Reihenfolge';
const CAT_TITLE = 'Titel / Schreibweise';
const CAT_INFO = 'Hinweise (nicht geprüft)';
const CAT_OVERVIEW = 'Übersicht';

// Vergleicht die aus der Inhaltsverzeichnis-PDF gelesenen Einträge mit den
// „genommenen" Liedern der Datenbank und liefert die flache Liste von Checks.
//
// Seit November 2026 enthält die PDF zwei Verzeichnisse: erst alphabetisch,
// dann nach Kategorien (`entry.section`). Die bisherigen Prüfungen laufen über
// den alphabetischen Teil; der Kategorie-Teil wird in compareKategorien gegen
// die Inhaltsverzeichnis-Kategorien der Datenbank (`tocs`, siehe
// ivzKategorien.js) geprüft.
export function compareIvzPdf(extracted, dbSongs, tocs = []) {
    const {
        entries: allEntries,
        pageCount,
        skipped = [],
        fontInfo = false,
        kategorien = [],
        alignment = [],
    } = extracted;
    const entries = allEntries.filter((e) => e.section !== 'kategorie');
    const katEntries = allEntries.filter((e) => e.section === 'kategorie');

    const byId = {};
    for (const l of dbSongs) byId[l.id] = l.liednummer2026;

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
    const titleDiff = [];
    const titleSuffix = [];
    const wrapped = [];
    const italic = [];

    // Reihenfolge: Die Nummern müssen in der Lesereihenfolge (Spalte für Spalte,
    // Seite für Seite) aufsteigen. Dieselbe Nummer darf mehrfach vorkommen
    // (deutsche Fassung + Übersetzung stehen untereinander).
    for (let i = 1; i < entries.length; i++) {
        const prev = numInt(entries[i - 1].nummer);
        const curr = numInt(entries[i].nummer);
        if (prev != null && curr != null && curr < prev) {
            order.push({
                sev: 'error',
                nummer: entries[i].nummer,
                title: `Nr. ${entries[i].nummer} steht nach Nr. ${entries[i - 1].nummer}`,
                detail: `„${entries[i].titel}" steht im Inhaltsverzeichnis nicht an der richtigen Stelle – die Liednummern müssen aufsteigen.`,
                loc: entries[i].box,
            });
        }
    }

    // Einträge nach Nummer gruppieren (Reihenfolge erhalten).
    const byNum = new Map();
    for (const e of entries) {
        const k = numKey(e.nummer);
        if (!byNum.has(k)) byNum.set(k, []);
        byNum.get(k).push(e);
    }

    const matchedDbIds = new Set();
    const matches = [];

    for (const [k, occs] of byNum) {
        const dbCands = genommenByNum.get(k) || [];

        if (!dbCands.length) {
            const anyList = anyByNum.get(k) || [];
            for (const e of occs) {
                const l = anyList[0];
                unknown.push({
                    sev: l ? 'warning' : 'error',
                    id: l?.id ?? null,
                    nummer: e.nummer,
                    title: e.titel || `Nr. ${e.nummer}`,
                    detail: l
                        ? `Lied existiert, ist aber nicht „genommen" – es gehört nicht ins Inhaltsverzeichnis.`
                        : 'Keine passende Liednummer in der Datenbank',
                    loc: e.box,
                });
                recognized.push({ entry: e });
            }
            continue;
        }

        const { pairs, extra } = assignVersions(occs, dbCands);
        for (const { entry, lied } of pairs) {
            matchedDbIds.add(lied.id);
            matches.push({ entry, lied, titleOk: null });
            recognized.push({ entry, id: lied.id });
        }
        for (const e of extra) {
            duplicates.push({
                sev: 'error',
                nummer: e.nummer,
                title: `Nr. ${e.nummer} kommt öfter vor als in der Datenbank`,
                detail: `„${e.titel}" – ${occs.length}× im Inhaltsverzeichnis, aber nur ${dbCands.length} genommene Fassung(en) in der Datenbank`,
                loc: e.box,
            });
            recognized.push({ entry: e });
        }
    }
    // Übersicht in Lesereihenfolge – gruppiert wurde nach Nummer.
    recognized.sort((a, b) => a.entry.index - b.entry.index);

    // Einträge in Lesereihenfolge – der verrutschte Zeilenumbruch ist nur an
    // zwei aufeinanderfolgenden Einträgen zu erkennen.
    matches.sort((a, b) => (a.entry.index ?? 0) - (b.entry.index ?? 0));
    foldWrappedNumbers(matches, wrapped);

    for (const m of matches) {
        if (m.titleOk) continue;
        const verdict = titleVerdict(m.entry, m.lied.titel);
        if (verdict === 'ok') continue;
        const expected = expectedTitle(m.entry, m.lied.titel);
        if (verdict === 'suffix') {
            titleSuffix.push({
                sev: 'warning',
                id: m.lied.id,
                nummer: m.entry.nummer,
                title: `Nr. ${m.entry.nummer} · ${m.entry.titel}`,
                detail: `Der Klammerzusatz der Datenbank fehlt im Druck – DB: „${expected}"`,
                pdf: m.entry.titel,
                expected,
                loc: m.entry.titleBox || m.entry.box,
            });
            continue;
        }
        titleDiff.push({
            sev: 'error',
            id: m.lied.id,
            nummer: m.entry.nummer,
            title: `Nr. ${m.entry.nummer} · ${expected}`,
            detail: `PDF: „${m.entry.titel}" | DB: „${expected}"`,
            pdf: m.entry.titel,
            expected,
            loc: m.entry.titleBox || m.entry.box,
        });
    }

    // Satzschnitt: Fremdsprachige Lieder (Übersetzungen und englische Lieder,
    // siehe isForeignSong) stehen kursiv – Nummer und Titel –, deutsche aufrecht. Ohne lesbare
    // Schriftnamen ist das nicht feststellbar (fontInfo), dann kein Befund.
    // Der Kategorie-Teil zählt mit (Seite 16: „511 While We are Waiting, Come"
    // unter ADVENT kursiv) – bis auf die Kategorie der fremdsprachigen Lieder
    // selbst („ANDERE SPRACHEN"): Dort steht alles aufrecht.
    const kat = compareKategorien(katEntries, kategorien, {
        dbSongs,
        tocs,
        byId,
        genommenByNum,
        anyByNum,
        abcMatches: matches,
    });
    if (fontInfo) {
        const italicMatches = [
            ...matches,
            ...kat.matches.filter((m) => !isAndereSprachen(m.entry.kategorie)),
        ];
        for (const m of italicMatches) {
            const foreign = isForeignSong(m.lied);
            const e = m.entry;
            const wrong = [];
            if (foreign) {
                if (e.numberItalic !== true) wrong.push('die Nummer');
                if (e.titleItalic !== true)
                    wrong.push(e.titleItalic === 'mixed' ? 'ein Teil des Titels' : 'der Titel');
            } else {
                if (e.numberItalic === true) wrong.push('die Nummer');
                if (e.titleItalic === true || e.titleItalic === 'mixed')
                    wrong.push(e.titleItalic === 'mixed' ? 'ein Teil des Titels' : 'der Titel');
            }
            if (!wrong.length) continue;
            italic.push({
                sev: 'error',
                id: m.lied.id,
                nummer: e.nummer,
                title: `Nr. ${e.nummer} · ${e.titel}`,
                detail:
                    (e.kategorie ? `Kategorie ${e.kategorie}: ` : '') +
                    (foreign
                        ? `${isEnglishSong(m.lied) ? 'Englisches Lied' : 'Fremdsprachige Fassung'} – muss kursiv stehen, aber ${wrong.join(' und ')} ${wrong.length > 1 ? 'sind' : 'ist'} aufrecht gesetzt.`
                        : `Deutsches Lied – muss aufrecht stehen, aber ${wrong.join(' und ')} ${wrong.length > 1 ? 'sind' : 'ist'} kursiv gesetzt.`),
                loc: e.box,
            });
        }
    }

    // Fehlende Einträge: genommen + Nummer, aber im Inhaltsverzeichnis nicht da.
    // Ohne alphabetischen Teil (PDF nur mit dem Kategorie-Verzeichnis) fehlt
    // nichts – die Vollständigkeit prüft dann compareKategorien.
    const abcPresent = entries.length > 0 || !katEntries.length;
    for (const [, list] of abcPresent ? genommenByNum : []) {
        for (const l of list) {
            if (matchedDbIds.has(l.id)) continue;
            missing.push({
                sev: 'error',
                id: l.id,
                nummer: resolveLiednummer2026(l, byId),
                title: l.titel || '—',
                detail: 'Im Inhaltsverzeichnis nicht gefunden',
            });
        }
    }
    missing.sort((a, b) => (numInt(a.nummer) ?? 0) - (numInt(b.nummer) ?? 0));

    const checks = [];

    checks.push(
        makeCheck(
            'ivz-overview',
            CAT_OVERVIEW,
            'Erkannte Einträge',
            'Aus dem Text-Layer der PDF erkannte Zeilen des Inhaltsverzeichnisses (Liednummer + Titel, umbrochene Titel zusammengefügt).',
            recognized.map((r) => ({
                id: r.id ?? null,
                nummer: r.entry.nummer,
                title: r.entry.titel,
                detail: `Seite ${r.entry.page}`,
                loc: r.entry.box,
            })),
            {
                forceStatus: 'info',
                okSummary: `${recognized.length} Einträge erkannt`,
                problemSummary: () => `${recognized.length} Einträge · ${pageCount} Seiten`,
            },
        ),
    );

    checks.push(
        makeCheck(
            'ivz-missing',
            CAT_COMPLETE,
            'Fehlende Einträge',
            'Jedes „genommene" Lied mit Liednummer muss im Inhaltsverzeichnis stehen – auch jede fremdsprachige Fassung mit eigenem Titel.',
            missing,
            {
                okSummary: 'Alle genommenen Lieder stehen im Inhaltsverzeichnis',
                problemSummary: (i) => `${i.length} genommene Lieder fehlen`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'ivz-unknown',
            CAT_COMPLETE,
            'Unbekannte / nicht genommene Einträge',
            'Jede Liednummer im Inhaltsverzeichnis muss zu einem „genommenen" Lied gehören.',
            unknown,
            {
                okSummary: 'Alle Einträge gehören zu genommenen Liedern',
                problemSummary: (i) => `${i.length} Einträge ohne passendes genommenes Lied`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'ivz-duplicates',
            CAT_COMPLETE,
            'Doppelte / überzählige Liednummern',
            'Eine Liednummer darf nur so oft im Inhaltsverzeichnis vorkommen, wie es genommene Fassungen (inkl. Übersetzungen) in der Datenbank gibt.',
            duplicates,
            {
                okSummary: 'Keine überzähligen Einträge',
                problemSummary: (i) => `${i.length} überzählige(r) Eintrag/Einträge`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'ivz-order',
            CAT_COMPLETE,
            'Reihenfolge',
            'Die Liednummern müssen in der Lesereihenfolge (Spalte für Spalte, Seite für Seite) aufsteigen. Da die Nummern in der alphabetischen Titel-Reihenfolge vergeben wurden, ist das gleichbedeutend mit der korrekten ABC-Sortierung.',
            order,
            {
                okSummary: 'Die Einträge stehen in aufsteigender Reihenfolge',
                problemSummary: (i) => `${i.length} Reihenfolge-Sprung/Sprünge`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'ivz-number-wrap',
            CAT_COMPLETE,
            'Liednummer auf der Fortsetzungszeile',
            'Läuft ein Titel über zwei Zeilen, muss die Nummer des nächsten Liedes neben dessen Titel stehen – nicht neben der Fortsetzung des vorherigen Titels.',
            wrapped,
            {
                okSummary: 'Alle Liednummern stehen neben ihrem Titel',
                problemSummary: (i) => `${i.length} verrutschte Liednummer(n)`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'ivz-number-align',
            CAT_COMPLETE,
            'Liednummern rechtsbündig',
            'Die Liednummern stehen rechtsbündig in ihrer Spalte (Einer unter Einern). Gemeldet wird je Spalte, wenn Nummern davon abweichen – z. B. eine ganz linksbündig gesetzte Spalte.',
            alignment.map((a) => {
                const kat = allEntries.find(
                    (e) => e.page === a.page && e.nummer === a.nummern[0],
                )?.kategorie;
                return {
                    sev: 'error',
                    nummer: a.nummern[0],
                    title: `Seite ${a.page}${kat ? ` · ${kat}` : ''}`,
                    detail:
                        a.kind === 'left'
                            ? `Die Nummern dieser Spalte stehen linksbündig statt rechtsbündig (Nr. ${a.nummern.join(', ')})`
                            : `Nicht rechtsbündig: Nr. ${a.nummern.join(', ')}`,
                    loc: a.box,
                };
            }),
            {
                okSummary: 'Alle Liednummern stehen rechtsbündig',
                problemSummary: (i) => `${i.length} Spalte(n) mit nicht rechtsbündigen Nummern`,
            },
        ),
    );

    checks.push(
        makeCheck(
            'ivz-title',
            CAT_TITLE,
            'Titel-Schreibweise',
            'Der gedruckte Titel muss Zeichen für Zeichen dem Titel in der Datenbank entsprechen. Bei zweisprachigen Liedern zählt die im Druck stehende Titel-Hälfte („Deutsch / English").',
            titleDiff,
            {
                okSummary: 'Alle Titel stimmen mit der Datenbank überein',
                problemSummary: (i) => `${i.length} abweichende(r) Titel`,
            },
        ),
    );
    checks.push(
        makeCheck(
            'ivz-title-suffix',
            CAT_TITLE,
            'Fehlender Klammerzusatz',
            'In der Datenbank trägt der Titel einen abschließenden Klammerzusatz (geläufiger Zweitname), im Inhaltsverzeichnis steht er nicht. Meist so gewollt – bitte einmal bestätigen.',
            titleSuffix,
            {
                okSummary: 'Keine weggelassenen Klammerzusätze',
                problemSummary: (i) => `${i.length} Titel ohne den Klammerzusatz der Datenbank`,
            },
        ),
    );

    checks.push(
        makeCheck(
            'ivz-italic',
            CAT_TITLE,
            'Kursivsatz fremdsprachiger Lieder',
            'Fremdsprachige Lieder – jede Übersetzung (deutsche Liedfassung hinterlegt) und jedes englische Lied, auch ohne deutsche Fassung – stehen im Inhaltsverzeichnis kursiv, Nummer und Titel, z. B. „7 All Our Lives and Travels". Deutsche Lieder stehen aufrecht. Erkannt wird der Schnitt am Schriftnamen im PDF (…-Italic), Englisch am Titel und an Strophe 1.',
            italic,
            fontInfo
                ? {
                      okSummary: 'Alle fremdsprachigen Lieder kursiv, alle deutschen aufrecht',
                      problemSummary: (i) => `${i.length} Eintrag/Einträge im falschen Schnitt`,
                  }
                : {
                      forceStatus: 'info',
                      okSummary: 'Nicht prüfbar – die Schriftnamen der PDF ließen sich nicht lesen',
                  },
        ),
    );

    if (katEntries.length) checks.push(...kat.checks);

    if (skipped.length) {
        checks.push(
            makeCheck(
                'ivz-skipped',
                CAT_INFO,
                'Übersprungene Zeilen',
                'Zeilen ohne Liednummer vor dem ersten Eintrag – Deckblatt und Spaltenköpfe („NR ABC"). Sie werden nicht gegen die Datenbank geprüft.',
                skipped.map((s) => ({
                    nummer: null,
                    title: `Seite ${s.page}`,
                    detail: s.text,
                })),
                { forceStatus: 'info', okSummary: '' },
            ),
        );
    }

    assignItemFingerprints(checks);

    return checks;
}

// --- Kategorie-Verzeichnis -------------------------------------------------
//
// Der zweite Teil der PDF listet die Lieder nach Inhaltsverzeichnis-Kategorien:
// je Kategorie eine Überschrift in Versalien, darunter „Nr. Titel" wie im
// alphabetischen Teil, aufsteigend nach Nummer. Ein Lied steht unter jeder
// seiner Kategorien. Soll ist die Gruppierung des Inhaltsverzeichnis-Exports
// (groupByTocKategorie): Kategorien in der Reihenfolge ihrer `sortierung`,
// darin die genommenen Lieder.

const CAT_KAT = 'Kategorien';

// Vergleichsform einer Überschrift: Versalien (ß → SS), Leerraum vereinheitlicht.
function headingKey(s) {
    return canon(s).toLocaleUpperCase('de-DE').replace(/\s+/g, ' ').trim();
}

// Die Kategorie der fremdsprachigen Lieder („ANDERE SPRACHEN") – dort stehen
// alle Titel aufrecht, der Kursiv-Check nimmt sie aus.
export function isAndereSprachen(name) {
    return /^ANDERE SPRACHE/.test(headingKey(name || ''));
}

// Gedruckte Überschriften den DB-Kategorien zuordnen: erst exakt (in
// Versalien), dann die ähnlichste übrige ab 0,8 – deren Schreibweise ist dann
// ein Befund. Rückgabe je Überschrift (Index wie `kategorien`) { group, exact }.
function matchHeadings(kategorien, groups) {
    const byHeading = new Array(kategorien.length).fill(null);
    const used = new Set();
    kategorien.forEach((h, i) => {
        const g = groups.find(
            (gr) => !used.has(gr) && headingKey(gr.kategorie) === headingKey(h.name),
        );
        if (g) {
            byHeading[i] = { group: g, exact: true };
            used.add(g);
        }
    });
    kategorien.forEach((h, i) => {
        if (byHeading[i]) return;
        let best = null;
        for (const g of groups) {
            if (used.has(g)) continue;
            const score = similarity(headingKey(g.kategorie), headingKey(h.name));
            if (!best || score > best.score) best = { group: g, score };
        }
        if (best && best.score >= 0.8) {
            byHeading[i] = { group: best.group, exact: false };
            used.add(best.group);
        }
    });
    return byHeading;
}

function compareKategorien(
    katEntries,
    kategorien,
    { dbSongs, tocs, byId, genommenByNum, anyByNum, abcMatches = [] },
) {
    const matches = [];
    const titleItems = [];
    const orderItems = [];
    const headingItems = [];
    const memberItems = [];

    // Einträge je Überschrift (Lesereihenfolge bleibt erhalten).
    const byHeading = kategorien.map(() => []);
    const loose = []; // Einträge vor der ersten Überschrift
    for (const e of katEntries) {
        if (e.kategorieIndex != null) byHeading[e.kategorieIndex].push(e);
        else loose.push(e);
    }
    const label = (e) => e.kategorie ?? 'ohne Überschrift';

    // Nummer → DB-Fassung, je Kategorie (dieselbe Nummer darf in einer
    // Kategorie zweimal stehen: deutsche Fassung + Übersetzung).
    const matchedByHeading = kategorien.map(() => new Set());
    [...byHeading, loose].forEach((list, hi) => {
        const byNum = new Map();
        for (const e of list) {
            const k = numKey(e.nummer);
            if (!byNum.has(k)) byNum.set(k, []);
            byNum.get(k).push(e);
        }
        for (const [k, occs] of byNum) {
            const dbCands = genommenByNum.get(k) || [];
            if (!dbCands.length) {
                const l = (anyByNum.get(k) || [])[0];
                for (const e of occs) {
                    titleItems.push({
                        sev: l ? 'warning' : 'error',
                        id: l?.id ?? null,
                        nummer: e.nummer,
                        title: `Nr. ${e.nummer} · ${e.titel}`,
                        detail:
                            `Kategorie ${label(e)}: ` +
                            (l
                                ? 'Lied existiert, ist aber nicht „genommen" – es gehört nicht ins Inhaltsverzeichnis.'
                                : 'Keine passende Liednummer in der Datenbank'),
                        loc: e.box,
                    });
                }
                continue;
            }
            const { pairs, extra } = assignVersions(occs, dbCands);
            for (const { entry, lied } of pairs) {
                matches.push({ entry, lied });
                if (hi < kategorien.length) matchedByHeading[hi].add(lied.id);
            }
            for (const e of extra) {
                titleItems.push({
                    sev: 'error',
                    nummer: e.nummer,
                    title: `Nr. ${e.nummer} · ${e.titel}`,
                    detail: `Kategorie ${label(e)}: Nr. ${e.nummer} steht ${occs.length}× in dieser Kategorie, es gibt aber nur ${dbCands.length} genommene Fassung(en)`,
                    loc: e.box,
                });
            }
        }
    });
    matches.sort((a, b) => a.entry.index - b.entry.index);

    // Titel: dieselben Regeln wie im alphabetischen Teil – gegen die DB. Steht
    // derselbe Titel schon so im alphabetischen Teil, meldet ihn dessen Check;
    // hier nur, was davon abweicht (sonst käme jeder Befund je Kategorie noch
    // einmal und müsste mehrfach bestätigt werden).
    const abcTitles = new Map();
    for (const m of abcMatches) {
        if (!abcTitles.has(m.lied.id)) abcTitles.set(m.lied.id, new Set());
        abcTitles.get(m.lied.id).add(canon(m.entry.titel));
    }
    for (const { entry: e, lied } of matches) {
        const verdict = titleVerdict(e, lied.titel);
        if (verdict === 'ok') continue;
        if (abcTitles.get(lied.id)?.has(canon(e.titel))) continue;
        const expected = expectedTitle(e, lied.titel);
        titleItems.push({
            sev: verdict === 'suffix' ? 'warning' : 'error',
            id: lied.id,
            nummer: e.nummer,
            title: `Nr. ${e.nummer} · ${expected}`,
            detail:
                verdict === 'suffix'
                    ? `Kategorie ${label(e)}: Der Klammerzusatz der Datenbank fehlt im Druck – DB: „${expected}"`
                    : `Kategorie ${label(e)}: PDF: „${e.titel}" | DB: „${expected}"`,
            pdf: e.titel,
            expected,
            loc: e.titleBox || e.box,
        });
    }

    // Reihenfolge je Kategorie: Nummern aufsteigend (= Titel-ABC).
    for (const list of [...byHeading, loose]) {
        for (let i = 1; i < list.length; i++) {
            const prev = numInt(list[i - 1].nummer);
            const curr = numInt(list[i].nummer);
            if (prev != null && curr != null && curr < prev) {
                orderItems.push({
                    sev: 'error',
                    nummer: list[i].nummer,
                    title: `Nr. ${list[i].nummer} steht nach Nr. ${list[i - 1].nummer}`,
                    detail: `Kategorie ${label(list[i])}: „${list[i].titel}" steht nicht an der richtigen Stelle – die Liednummern müssen innerhalb der Kategorie aufsteigen.`,
                    loc: list[i].box,
                });
            }
        }
    }
    for (const e of loose) {
        orderItems.push({
            sev: 'error',
            nummer: e.nummer,
            title: `Nr. ${e.nummer} · ${e.titel}`,
            detail: 'Eintrag steht im Kategorie-Verzeichnis vor der ersten Kategorie-Überschrift',
            loc: e.box,
        });
    }

    // Überschriften und Zugehörigkeit – nur mit geladenen Inhaltsverzeichnis-
    // Kategorien prüfbar (Collection fehlt oder keine Leseberechtigung → leer).
    const tocsLoaded = Array.isArray(tocs) && tocs.length > 0;
    if (tocsLoaded) {
        const genommen = dbSongs.filter(
            (l) => isGenommen(l) && resolveLiednummer2026(l, byId) != null,
        );
        const { groups } = groupByTocKategorie(genommen, tocs);
        const assigned = matchHeadings(kategorien, groups);

        kategorien.forEach((h, i) => {
            const a = assigned[i];
            if (!a) {
                headingItems.push({
                    sev: 'error',
                    title: h.name,
                    detail: `Seite ${h.page}: Keine Inhaltsverzeichnis-Kategorie dieses Namens in der Datenbank`,
                    loc: h.box,
                });
            } else if (!a.exact) {
                headingItems.push({
                    sev: 'error',
                    title: h.name,
                    detail: `Seite ${h.page}: Schreibweise weicht ab – DB: „${a.group.kategorie}"`,
                    pdf: h.name,
                    expected: a.group.kategorie.toLocaleUpperCase('de-DE'),
                    loc: h.box,
                });
            }
        });
        // Reihenfolge der Kategorien (Feld `sortierung`).
        let maxPos = -1;
        let maxName = null;
        kategorien.forEach((h, i) => {
            const a = assigned[i];
            if (!a) return;
            const pos = groups.indexOf(a.group);
            if (pos < maxPos) {
                headingItems.push({
                    sev: 'error',
                    title: h.name,
                    detail: `Seite ${h.page}: Steht hinter „${maxName}", gehört laut Sortierung der Inhaltsverzeichnis-Kategorien davor`,
                    loc: h.box,
                });
            } else {
                maxPos = pos;
                maxName = h.name;
            }
        });
        for (const g of groups) {
            if (assigned.some((a) => a?.group === g)) continue;
            headingItems.push({
                sev: 'error',
                title: g.kategorie,
                detail: `Kategorie fehlt im Inhaltsverzeichnis (${g.songs.length} genommene Lieder)`,
            });
        }

        // Zugehörigkeit: Wer laut DB in die Kategorie gehört, muss dort stehen –
        // und umgekehrt.
        kategorien.forEach((h, i) => {
            const a = assigned[i];
            if (!a) return;
            const expectedIds = new Set(a.group.songs.map((l) => l.id));
            for (const l of a.group.songs) {
                if (matchedByHeading[i].has(l.id)) continue;
                const nummer = resolveLiednummer2026(l, byId);
                memberItems.push({
                    sev: 'error',
                    id: l.id,
                    nummer,
                    title: `Nr. ${nummer} · ${l.titel || '—'}`,
                    detail: `Fehlt unter ${h.name} (Seite ${h.page}) – laut Datenbank in dieser Kategorie`,
                    loc: h.box,
                });
            }
            for (const m of matches) {
                if (m.entry.kategorieIndex !== i || expectedIds.has(m.lied.id)) continue;
                memberItems.push({
                    sev: 'error',
                    id: m.lied.id,
                    nummer: m.entry.nummer,
                    title: `Nr. ${m.entry.nummer} · ${m.entry.titel}`,
                    detail: `Steht unter ${h.name}, gehört laut Datenbank nicht in diese Kategorie`,
                    loc: m.entry.box,
                });
            }
        });
        memberItems.sort((a, b) => (numInt(a.nummer) ?? 0) - (numInt(b.nummer) ?? 0));
    }

    const unchecked = {
        forceStatus: 'info',
        okSummary:
            'Nicht prüfbar – die Inhaltsverzeichnis-Kategorien ließen sich nicht laden (Collection „kategorieInhaltsverzeichnis" / Leseberechtigung?)',
    };
    const checks = [
        makeCheck(
            'ivz-kat-overview',
            CAT_OVERVIEW,
            'Erkannte Kategorien',
            'Kategorie-Überschriften des zweiten Verzeichnisses (nach Kategorien) mit der Zahl ihrer Einträge.',
            kategorien.map((h) => ({
                title: h.name,
                detail: `${h.count} Einträge · Seite ${h.page}`,
                loc: h.box,
            })),
            {
                forceStatus: 'info',
                okSummary: `${kategorien.length} Kategorien erkannt`,
                problemSummary: () =>
                    `${kategorien.length} Kategorien · ${katEntries.length} Einträge`,
            },
        ),
        makeCheck(
            'ivz-kat-headings',
            CAT_KAT,
            'Kategorie-Überschriften',
            'Jede Inhaltsverzeichnis-Kategorie der Datenbank, der genommene Lieder zugeordnet sind, steht als Überschrift im Verzeichnis – in der Schreibweise der Datenbank (in Versalien) und in der Reihenfolge ihrer Sortierung.',
            headingItems,
            tocsLoaded
                ? {
                      okSummary: 'Alle Kategorien vorhanden, richtig geschrieben und sortiert',
                      problemSummary: (i) => `${i.length} Auffälligkeit(en) bei den Überschriften`,
                  }
                : unchecked,
        ),
        makeCheck(
            'ivz-kat-members',
            CAT_KAT,
            'Lieder je Kategorie',
            'Unter jeder Kategorie stehen genau die genommenen Lieder, deren Kategorien ihr in der Datenbank zugeordnet sind (wie im Inhaltsverzeichnis-Export) – fremdsprachige Fassungen eingeschlossen.',
            memberItems,
            tocsLoaded
                ? {
                      okSummary: 'Alle Kategorien enthalten genau ihre Lieder',
                      problemSummary: (i) =>
                          `${i.length} fehlende oder falsch eingeordnete Einträge`,
                  }
                : unchecked,
        ),
        makeCheck(
            'ivz-kat-order',
            CAT_KAT,
            'Reihenfolge innerhalb der Kategorie',
            'Innerhalb einer Kategorie steigen die Liednummern auf (= alphabetisch nach Titel).',
            orderItems,
            {
                okSummary: 'Alle Kategorien aufsteigend sortiert',
                problemSummary: (i) => `${i.length} Reihenfolge-Sprung/Sprünge`,
            },
        ),
        makeCheck(
            'ivz-kat-title',
            CAT_KAT,
            'Nummer und Titel im Kategorie-Verzeichnis',
            'Jeder Eintrag des Kategorie-Verzeichnisses gehört zu einem genommenen Lied, und der Titel ist so geschrieben wie in der Datenbank (Regeln wie im alphabetischen Teil).',
            titleItems,
            {
                okSummary: 'Alle Einträge passen zu ihrem Lied',
                problemSummary: (i) => `${i.length} abweichende(r) Eintrag/Einträge`,
            },
        ),
    ];
    return { checks, matches };
}
