import { describe, it, expect } from 'vitest';
import {
    compareIvzPdf,
    detectColumns,
    detectPdfKind,
    extractIvzEntries,
    findIvzPages,
    titleVariants,
    titleVerdict,
} from '@/assets/js/inhaltsverzeichnisPdfCheck';

// Maße der echten Inhaltsverzeichnis-PDF (quer, zwei Spalten je Seite).
const WIDTH = 640.63;
const HEIGHT = 498.9;
const SIZE = 10.8;
// Rechte Kante der beiden Nummernspalten (die Nummern stehen rechtsbündig).
const NUM_RIGHT = [73.1, 370.8];
const TITLE_X = [87.5, 385.6];
const ROW_STEP = 13; // Zeilenabstand im Satz

// Minimaler PDFDocumentProxy-Ersatz (wie in printPdfCheck.test.js).
function fakePdf(pages) {
    return {
        numPages: pages.length,
        getPage: async (p) => ({
            getViewport: () => ({ width: WIDTH, height: HEIGHT }),
            getTextContent: async () => ({
                items: pages[p - 1].map((it) => {
                    const size = it.size ?? SIZE;
                    return {
                        str: it.str,
                        width: it.width ?? it.str.length * size * 0.5,
                        height: size,
                        transform: [size, 0, 0, size, it.x, HEIGHT - it.yTop],
                        fontName: it.font ?? 'f_text',
                    };
                }),
            }),
        }),
    };
}

// Eine Zeile „<nummer>  <titel>" in Spalte `col` (0/1), Zeile `row`.
function zeile(nummer, titel, { col = 0, row = 0 } = {}) {
    const yTop = 50.4 + row * ROW_STEP;
    const out = [];
    if (nummer != null) {
        const width = String(nummer).length * SIZE * 0.5;
        out.push({ str: String(nummer), x: NUM_RIGHT[col] - width, yTop, width });
    }
    if (titel != null) out.push({ str: titel, x: TITLE_X[col], yTop });
    return out;
}

// Eine ganze Spalte aus [nummer, titel]-Paaren; `null` als Nummer erzeugt eine
// Fortsetzungszeile (umbrochener Titel).
function spalte(paare, col = 0) {
    return paare.flatMap(([nummer, titel], row) => zeile(nummer, titel, { col, row }));
}

const lied = (id, nummer, titel, extra = {}) => ({
    id,
    titel,
    liednummer2026: nummer,
    status: 'accepted',
    deutscheLiedfassung: null,
    ...extra,
});

// Der Spaltenaufbau wird aus den Liednummern gelesen (rechtsbündige Kante) –
// dafür braucht eine Testseite ein paar Zeilen mehr als den eigentlichen
// Prüffall. Die Füllzeilen stehen auch in der Test-Datenbank und erzeugen
// deshalb keine Befunde.
const FUELL = ['A', 'B', 'C', 'D', 'E'].map((s, i) => [900 + i, `Füllzeile ${s}`]);
const fuellLieder = FUELL.map(([nummer, titel], i) => lied(900 + i, nummer, titel));

describe('detectColumns', () => {
    it('findet die Spalten an den rechten Kanten der Liednummern', () => {
        const items = [
            ...spalte(
                Array.from({ length: 6 }, (_, i) => [i + 1, `Titel ${i + 1}`]),
                0,
            ),
            ...spalte(
                Array.from({ length: 6 }, (_, i) => [i + 7, `Titel ${i + 7}`]),
                1,
            ),
        ].map((it) => ({ ...it, size: SIZE, width: it.width ?? it.str.length * SIZE * 0.5 }));
        const cols = detectColumns([items]);
        expect(cols).toHaveLength(2);
        expect(cols[0].right).toBeCloseTo(NUM_RIGHT[0], 1);
        expect(cols[1].right).toBeCloseTo(NUM_RIGHT[1], 1);
        // Die erste Spalte reicht bis zum Beginn der zweiten.
        expect(cols[0].end).toBeLessThan(TITLE_X[1]);
        expect(cols[0].end).toBeGreaterThan(TITLE_X[0]);
    });

    it('ignoriert vereinzelte Zahlen (Liedseiten tragen nur Lied-/Choralbuchnummer)', () => {
        const items = [
            { str: '265', x: 6.2, yTop: 48.7, width: 29.6, size: 20 },
            { str: '161', x: 12.7, yTop: 70.4, width: 15.1, size: 11 },
        ];
        expect(detectColumns([items])).toHaveLength(0);
    });
});

describe('detectPdfKind', () => {
    const ivzSeite = spalte(
        Array.from({ length: 8 }, (_, i) => [i + 1, `Titel ${i + 1}`]),
        0,
    );
    it('erkennt eine Inhaltsverzeichnis-PDF', async () => {
        expect(await detectPdfKind(fakePdf([ivzSeite]))).toBe('inhaltsverzeichnis');
    });
    it('hält eine Liedseite für den Liederteil', async () => {
        const liedseite = [
            { str: '265', x: 6.2, yTop: 48.7, width: 29.6, size: 20 },
            { str: '2. Der Herr ist mein Hirte', x: 28.1, yTop: 200 },
        ];
        expect(await detectPdfKind(fakePdf([liedseite]))).toBe('lieder');
    });
});

describe('Inhaltsverzeichnis in der Gesamt-PDF', () => {
    // Liederteil, dann Nachspann: Psalm, Leerseite, Zwischentitel, Verzeichnis
    // (mit einer kleinen Kategorie von nur zwei Nummern), Editorische Notiz.
    const liedseite = [
        { str: '541', x: 6.2, yTop: 48.7, width: 29.6, size: 20 },
        { str: '1. Womit soll ich dich wohl loben', x: 28.1, yTop: 200 },
    ];
    const seiten = [
        liedseite,
        [{ str: 'Wohl dem, der nicht wandelt im Rat der Gottlosen', x: 60, yTop: 100 }],
        [],
        [{ str: 'INHALTSVERZEICHNIS', x: 60, yTop: 50 }],
        spalte([[1, 'Abend wird es wieder'], ...FUELL], 0),
        [
            { str: 'CHRISTI HIMMELFAHRT', x: 87.5, yTop: 40 },
            ...spalte(
                [
                    [2, 'Gebt Gott die Ehre'],
                    [3, 'Gen Himmel aufgefahren ist'],
                ],
                0,
            ),
        ],
        [{ str: 'EDITORISCHE NOTIZ', x: 60, yTop: 50 }],
    ];

    it('findet die Seiten hinter den Liedern bis zum übrigen Nachspann', async () => {
        expect(await findIvzPages(fakePdf(seiten), { from: 2 })).toEqual([4, 5, 6]);
    });

    it('liest nur diese Seiten und behält die Seitenzahlen der Gesamt-PDF', async () => {
        const res = await extractIvzEntries(fakePdf(seiten), { pages: [4, 5, 6] });
        expect(res.pageCount).toBe(3);
        expect(res.entries.map((e) => `${e.nummer}|${e.page}`)).toEqual([
            '1|5',
            ...FUELL.map(([n]) => `${n}|5`),
            '2|6',
            '3|6',
        ]);
        expect(res.kategorien.map((k) => `${k.name}|${k.page}`)).toEqual(['CHRISTI HIMMELFAHRT|6']);
    });

    it('leer, wenn die PDF kein Inhaltsverzeichnis enthält', async () => {
        expect(await findIvzPages(fakePdf([liedseite, liedseite]), { from: 1 })).toEqual([]);
    });
});

describe('extractIvzEntries', () => {
    it('liest Nummer und Titel spaltenweise in Lesereihenfolge', async () => {
        const links = Array.from({ length: 6 }, (_, i) => [i + 1, `Lied ${i + 1}`]);
        const rechts = Array.from({ length: 6 }, (_, i) => [i + 30, `Lied ${i + 30}`]);
        const seite = [...spalte(links, 0), ...spalte(rechts, 1)];
        const { entries } = await extractIvzEntries(fakePdf([seite]));
        // Erst die linke Spalte ganz, dann die rechte – wie gelesen wird.
        expect(entries.map((e) => `${e.nummer}|${e.titel}`)).toEqual(
            [...links, ...rechts].map(([n, t]) => `${n}|${t}`),
        );
    });

    it('verkraftet einspaltigen Satz mit gespiegeltem Rand (gerade/ungerade Seiten)', async () => {
        // Einseitige Fassung: eine Spalte je Seite, die Nummernspalte liegt auf
        // ungeraden Seiten bei ~65 pt, auf geraden bei ~51 pt. Früher galten die
        // beiden Lagen als zwei Spalten derselben Seite – die geraden Seiten
        // landeten dann als „Fortsetzung" im letzten Titel der Vorseite.
        const lage = (nummern, right) =>
            nummern.flatMap((n, row) => {
                const yTop = 50.4 + row * ROW_STEP;
                const width = String(n).length * SIZE * 0.5;
                return [
                    { str: String(n), x: right - width, yTop, width },
                    { str: `Lied ${n}`, x: right + 14, yTop },
                ];
            });
        const ungerade = lage([1, 2, 3, 4, 5, 6], 65.3);
        const gerade = lage([7, 8, 9, 10, 11, 12], 51.2);
        const { entries } = await extractIvzEntries(fakePdf([ungerade, gerade]));
        expect(entries.map((e) => `${e.nummer}|${e.titel}|${e.page}`)).toEqual(
            Array.from({ length: 12 }, (_, i) => `${i + 1}|Lied ${i + 1}|${i < 6 ? 1 : 2}`),
        );
    });

    it('fügt umbrochene Titel zusammen und löst die Silbentrennung auf', async () => {
        const seite = spalte(
            [
                [66, 'Der Herr hat wieder eingeladen, zum '],
                [null, 'Abendmahl geeint zu gehn'],
                [148, 'Einst leg ich ab den Wanderstab auf mei-'],
                [null, 'nem Weg zu dir'],
                [67, 'Der Herr ist Gott'],
                ...FUELL,
            ],
            0,
        );
        const { entries } = await extractIvzEntries(fakePdf([seite]));
        expect(entries.slice(0, 3).map((e) => e.titel)).toEqual([
            'Der Herr hat wieder eingeladen, zum Abendmahl geeint zu gehn',
            'Einst leg ich ab den Wanderstab auf meinem Weg zu dir',
            'Der Herr ist Gott',
        ]);
        // Zweite Lesart mit erhaltenem Bindestrich – für Titel, die am
        // Zeilenende wirklich einen Bindestrich tragen.
        expect(entries[1].titelHyphen).toBe(
            'Einst leg ich ab den Wanderstab auf mei-nem Weg zu dir',
        );
    });

    it('meldet Zeilen vor dem ersten Eintrag als übersprungen', async () => {
        const seiten = [
            [{ str: 'INHALTSVERZEICHNIS', x: 481.6, yTop: 50.4 }],
            [
                ...zeile('NR', 'ABC', { col: 0, row: 0 }),
                ...spalte([[null, null], [1, 'Abend wird es wieder'], ...FUELL], 0),
            ],
        ];
        const { entries, skipped } = await extractIvzEntries(fakePdf(seiten));
        expect(skipped.map((s) => s.text)).toEqual(['INHALTSVERZEICHNIS', 'NR ABC']);
        expect(entries[0].nummer).toBe('1');
    });
});

describe('titleVariants / titleVerdict', () => {
    it('lässt bei zweisprachigen Titeln jede Hälfte gelten', () => {
        expect(titleVariants('Nun danket alle Gott / Now Thank We All Our God')).toEqual([
            'Nun danket alle Gott / Now Thank We All Our God',
            'Nun danket alle Gott',
            'Now Thank We All Our God',
        ]);
    });

    const entry = (titel) => ({ titel, titelHyphen: titel });

    it('erkennt die gedruckte Titel-Hälfte als korrekt', () => {
        expect(
            titleVerdict(
                entry('Now Thank We All Our God'),
                'Nun danket alle Gott / Now Thank We All Our God',
            ),
        ).toBe('ok');
    });
    it('wertet typografische Varianten als gleich', () => {
        expect(
            titleVerdict(
                entry("Christen gibt's, die alles wagen"),
                'Christen gibt’s, die alles wagen',
            ),
        ).toBe('ok');
    });
    it('erkennt den fehlenden Klammerzusatz eigens', () => {
        expect(
            titleVerdict(
                entry('Bist zu uns wie ein Vater'),
                'Bist zu uns wie ein Vater (Unser Vater)',
            ),
        ).toBe('suffix');
    });
    it('meldet echte Abweichungen', () => {
        expect(
            titleVerdict(
                entry('Herr, mach uns stark im Mut, der dich bekennt'),
                'Herr, mach uns stark im Mut',
            ),
        ).toBe('diff');
    });
});

// --- compareIvzPdf ---------------------------------------------------------

// Eine Testseite aus [nummer, titel]-Paaren bauen (mit Füllzeilen, s. o.),
// prüfen lassen und die Befunde je Check zurückgeben.
async function run(paare, dbSongs) {
    const extracted = await extractIvzEntries(fakePdf([spalte([...paare, ...FUELL], 0)]));
    const checks = compareIvzPdf(extracted, [...dbSongs, ...fuellLieder]);
    return {
        checks,
        of: (id) => checks.find((c) => c.id === id),
        items: (id) => checks.find((c) => c.id === id)?.items ?? [],
    };
}

describe('compareIvzPdf', () => {
    it('meldet nichts, wenn Nummern und Titel stimmen', async () => {
        const seite = [
            [1, 'Abend wird es wieder'],
            [2, 'Ach, bleib mit deiner Gnade'],
        ];
        const db = [lied(1, 1, 'Abend wird es wieder'), lied(2, 2, 'Ach, bleib mit deiner Gnade')];
        const { checks } = await run(seite, db);
        expect(checks.filter((c) => c.status === 'error' || c.status === 'warning')).toEqual([]);
    });

    it('meldet abweichende Titel mit beiden Schreibweisen', async () => {
        const { items } = await run(
            [[1, 'Abend wird es wider']],
            [lied(1, 1, 'Abend wird es wieder')],
        );
        expect(items('ivz-title')).toHaveLength(1);
        expect(items('ivz-title')[0]).toMatchObject({
            sev: 'error',
            pdf: 'Abend wird es wider',
            expected: 'Abend wird es wieder',
        });
    });

    it('hält die fremdsprachige Fassung gegen ihren eigenen Titel', async () => {
        // Beide Fassungen tragen dieselbe Nummer; die Zuordnung darf die deutsche
        // Zeile nicht der Übersetzungs-Fassung zuschlagen (deren DB-Titel mit
        // genau demselben deutschen Titel beginnt).
        const seite = [
            [7, 'All unser Leben und Wandern'],
            [7, 'All Our Lives and Travels'],
        ];
        const db = [
            lied(1, 7, 'All unser Leben und Wandern'),
            lied(2, null, 'All unser Leben und Wandern / All Our Lives and Travels', {
                deutscheLiedfassung: 1,
            }),
        ];
        const { items } = await run(seite, db);
        expect(items('ivz-title')).toEqual([]);
        expect(items('ivz-missing')).toEqual([]);
        expect(items('ivz-duplicates')).toEqual([]);
    });

    it('meldet fehlende und überzählige Einträge', async () => {
        // Die Übersetzung von 75 ist im Druck als „76" nummeriert.
        const seite = [
            [75, 'Der Tag klingt aus'],
            [76, 'The Day is Drawing to a Close'],
            [76, 'Der uns heilge Engel sendet'],
        ];
        const db = [
            lied(1, 75, 'Der Tag klingt aus'),
            lied(2, null, 'Der Tag klingt aus / The Day is Drawing to a Close', {
                deutscheLiedfassung: 1,
            }),
            lied(3, 76, 'Der uns heilge Engel sendet'),
        ];
        const { items } = await run(seite, db);
        expect(items('ivz-missing').map((i) => i.nummer)).toEqual([75]);
        expect(items('ivz-duplicates').map((i) => i.nummer)).toEqual(['76']);
    });

    it('meldet nicht genommene und unbekannte Liednummern', async () => {
        const seite = [
            [1, 'Abend wird es wieder'],
            [2, 'Ein Entwurf'],
            [3, 'Gibt es gar nicht'],
        ];
        const db = [
            lied(1, 1, 'Abend wird es wieder'),
            lied(2, 2, 'Ein Entwurf', { status: 'draft' }),
        ];
        const { items } = await run(seite, db);
        expect(items('ivz-unknown').map((i) => [i.nummer, i.sev])).toEqual([
            ['2', 'warning'],
            ['3', 'error'],
        ]);
    });

    it('meldet Nummern, die nicht aufsteigen', async () => {
        const seite = [
            [1, 'Abend wird es wieder'],
            [3, 'Ach Herr, du meines Lebens Licht'],
            [2, 'Ach, bleib mit deiner Gnade'],
        ];
        const db = [
            lied(1, 1, 'Abend wird es wieder'),
            lied(2, 2, 'Ach, bleib mit deiner Gnade'),
            lied(3, 3, 'Ach Herr, du meines Lebens Licht'),
        ];
        const { items } = await run(seite, db);
        expect(items('ivz-order')).toHaveLength(1);
        expect(items('ivz-order')[0].nummer).toBe('2');
    });

    it('meldet eine auf die Fortsetzungszeile verrutschte Nummer als einen Befund', async () => {
        // Im Druck steht die 196 neben der zweiten Zeile von Lied 195.
        const seite = [
            [195, 'Gleich einem Baum, der gepflanzt an den '],
            [196, 'Bächen'],
            [null, 'Glocken läutet in den Landen'],
        ];
        const db = [
            lied(1, 195, 'Gleich einem Baum, der gepflanzt an den Bächen'),
            lied(2, 196, 'Glocken läutet in den Landen'),
        ];
        const { items } = await run(seite, db);
        expect(items('ivz-number-wrap')).toHaveLength(1);
        expect(items('ivz-number-wrap')[0].nummer).toBe('196');
        // Die beiden Titel gelten damit als geprüft – kein zweiter Befund.
        expect(items('ivz-title')).toEqual([]);
    });

    it('meldet einen weggelassenen Klammerzusatz nur als Warnung', async () => {
        const db = [lied(1, 40, 'Bist zu uns wie ein Vater (Unser Vater)')];
        const { items } = await run([[40, 'Bist zu uns wie ein Vater']], db);
        expect(items('ivz-title')).toEqual([]);
        expect(items('ivz-title-suffix')).toHaveLength(1);
        expect(items('ivz-title-suffix')[0].sev).toBe('warning');
    });

    it('gibt jedem Befund eine Fundstelle im PDF (für den Abgleich)', async () => {
        const { items } = await run(
            [[1, 'Abend wird es wider']],
            [lied(1, 1, 'Abend wird es wieder')],
        );
        const loc = items('ivz-title')[0].loc;
        expect(loc.page).toBe(1);
        expect(loc.rect.w).toBeGreaterThan(0);
    });
});

describe('compareIvzPdf (Kursivsatz)', () => {
    // fakePdf mit Schriftnamen: Der Kursiv-Check liest den Schnitt aus dem
    // geladenen Font-Objekt (getOperatorList + commonObjs), wie in pdf.js.
    function fakePdfMitFonts(items) {
        const pdf = fakePdf([items]);
        const fonts = { f_text: 'ABCDEF+OptimaLTStd', f_italic: 'ABCDEF+OptimaLTStd-Italic' };
        return {
            ...pdf,
            getPage: async (p) => ({
                ...(await pdf.getPage(p)),
                getOperatorList: async () => ({}),
                commonObjs: { get: (id) => ({ name: fonts[id] }) },
            }),
        };
    }
    const kursiv = (items) => items.map((it) => ({ ...it, font: 'f_italic' }));
    const db = [
        lied(1, 7, 'All unser Leben und Wandern'),
        lied(2, null, 'All unser Leben und Wandern / All Our Lives and Travels', {
            deutscheLiedfassung: 1,
        }),
        lied(3, 344, 'Let the Words of the Lord', {
            text: { strophenEinzeln: [{ strophe: 'Let the words of the Lord dwell in you.' }] },
        }),
    ];
    const run = async (items) => {
        const checks = compareIvzPdf(
            await extractIvzEntries(
                fakePdfMitFonts([...items, ...spalte(FUELL.map(([n, t]) => [n, t]))]),
            ),
            [...db, ...fuellLieder],
        );
        return checks.find((c) => c.id === 'ivz-italic').items;
    };
    // Füllzeilen unterhalb der Prüfzeilen, damit die Zeilen nicht kollidieren.
    const row = (nummer, titel, r) => zeile(nummer, titel, { row: r + FUELL.length });

    it('meldet nichts, wenn Übersetzung und englisches Lied kursiv stehen', async () => {
        const items = [
            ...row(7, 'All unser Leben und Wandern', 0),
            ...kursiv(row(7, 'All Our Lives and Travels', 1)),
            ...kursiv(row(344, 'Let the Words of the Lord', 2)),
        ];
        expect(await run(items)).toEqual([]);
    });

    it('meldet aufrecht gesetzte englische Lieder und kursive deutsche', async () => {
        const items = [
            ...kursiv(row(7, 'All unser Leben und Wandern', 0)),
            ...kursiv(row(7, 'All Our Lives and Travels', 1)),
            ...row(344, 'Let the Words of the Lord', 2),
        ];
        const found = await run(items);
        expect(found.map((i) => [i.id, i.detail])).toEqual([
            [1, expect.stringContaining('Deutsches Lied – muss aufrecht stehen')],
            [3, expect.stringContaining('Englisches Lied – muss kursiv stehen')],
        ]);
    });

    it('ist ohne lesbare Schriftnamen nur ein Hinweis', async () => {
        const extracted = await extractIvzEntries(
            fakePdf([[...row(344, 'Let the Words of the Lord', 0), ...spalte(FUELL)]]),
        );
        const check = compareIvzPdf(extracted, [...db, ...fuellLieder]).find(
            (c) => c.id === 'ivz-italic',
        );
        expect(check.status).toBe('info');
        expect(check.items).toEqual([]);
    });
});

// --- Zweites Verzeichnis: nach Kategorien -----------------------------------

describe('Kategorie-Verzeichnis', () => {
    // Überschrift in Versalien im Titelfeld (ohne Nummer), wie Seite 13.
    const ueberschrift = (text, { col = 0, row = 0 } = {}) => [
        { str: text, x: TITLE_X[col], yTop: 50.4 + row * ROW_STEP },
    ];
    const zeilen = (paare, { col = 0, from = 0 } = {}) =>
        paare.flatMap(([nummer, titel], i) => zeile(nummer, titel, { col, row: from + i }));

    const kat = (id, name) => ({ kategorie_id: id, kategorie_name: { id, name } });
    const dbLieder = [
        ...fuellLieder,
        lied(1, 1, 'Abend wird es wieder', { kategories: [kat(10, 'Abendlied')] }),
        lied(2, 6, 'Advent will es nun werden', { kategories: [kat(11, 'Advent')] }),
        lied(3, 9, 'Alle Jahre wieder', {
            kategories: [kat(11, 'Advent'), kat(12, 'Heiligabend / Weihnachten')],
        }),
    ];
    const tocs = [
        { id: 1, name: 'Advent', sortierung: 1, kategorien: [{ kategorie_id: 11 }] },
        { id: 2, name: 'Heiligabend', sortierung: 2, kategorien: [{ kategorie_id: 12 }] },
        { id: 3, name: 'Abend', sortierung: 3, kategorien: [{ kategorie_id: 10 }] },
    ];

    // Seite 1: Titelblatt ABC, Seite 2: ABC-Einträge, Seite 3: Titelblatt
    // Kategorien, Seite 4: Kategorien.
    const abc = [
        [{ str: 'INHALTSVERZEICHNIS', x: 481.6, yTop: 50.4 }],
        spalte(
            [
                [1, 'Abend wird es wieder'],
                [6, 'Advent will es nun werden'],
                [9, 'Alle Jahre wieder'],
            ],
            0,
        ),
        [
            { str: 'INHALTSVERZEICHNIS', x: 481.6, yTop: 50.4 },
            { str: 'Kategorien', x: 530, yTop: 76.4 },
        ],
    ];
    // Die rechte Nummernspalte braucht ein paar Nummern, damit sie als Spalte
    // erkannt wird – auf der ABC-Seite, sonst landeten sie unter der letzten
    // Kategorie.
    abc[1] = [...abc[1], ...spalte(FUELL, 1)];
    const katSeite = (linkeSpalte) => [...abc, linkeSpalte];

    it('zerlegt Titelblätter, Überschriften und Einträge nach Teil', async () => {
        const seite = [
            ...ueberschrift('ADVENT', { row: 0 }),
            ...zeilen(
                [
                    [6, 'Advent will es nun werden'],
                    [9, 'Alle Jahre wieder'],
                ],
                { from: 2 },
            ),
            ...ueberschrift('SAKRAMENT DES STERBENS', { row: 5 }),
            ...ueberschrift('UND ABSCHIEDSFEIER', { row: 6 }),
            ...zeilen([[1, 'Abend wird es wieder']], { from: 8 }),
            ...ueberschrift('EDITORISCHE NOTIZ', { row: 11 }),
            ...zeile(null, 'Das Gesangbuch enthält auch Texte', { row: 12 }),
        ];
        const ex = await extractIvzEntries(fakePdf(katSeite(seite)));
        expect(ex.kategorien.map((k) => [k.name, k.count])).toEqual([
            ['ADVENT', 2],
            ['SAKRAMENT DES STERBENS UND ABSCHIEDSFEIER', 1],
        ]);
        const katEntries = ex.entries.filter((e) => e.section === 'kategorie');
        expect(katEntries.map((e) => [e.kategorie, e.nummer])).toEqual([
            ['ADVENT', '6'],
            ['ADVENT', '9'],
            ['SAKRAMENT DES STERBENS UND ABSCHIEDSFEIER', '1'],
        ]);
        // Der ABC-Teil bleibt unberührt.
        expect(ex.entries.filter((e) => e.section === 'abc')).toHaveLength(8);
        // Zwischentitel ohne Einträge (Nachspann) gelten als übersprungen.
        expect(ex.skipped.map((s) => s.text)).toEqual(
            expect.arrayContaining([
                'Kategorien',
                'EDITORISCHE NOTIZ',
                'Das Gesangbuch enthält auch Texte',
            ]),
        );
        // Die Überschrift hängt nicht als Fortsetzung am Titel davor.
        expect(katEntries[1].titel).toBe('Alle Jahre wieder');
    });

    const run = async (seite, withTocs = tocs) => {
        const checks = compareIvzPdf(
            await extractIvzEntries(fakePdf(katSeite(seite))),
            dbLieder,
            withTocs,
        );
        return (id) => checks.find((c) => c.id === id);
    };

    it('meldet nichts, wenn Überschriften und Lieder zur DB passen', async () => {
        const check = await run([
            ...ueberschrift('ADVENT', { row: 0 }),
            ...zeilen(
                [
                    [6, 'Advent will es nun werden'],
                    [9, 'Alle Jahre wieder'],
                ],
                { from: 1 },
            ),
            ...ueberschrift('HEILIGABEND', { row: 4 }),
            ...zeilen([[9, 'Alle Jahre wieder']], { from: 5 }),
            ...ueberschrift('ABEND', { row: 7 }),
            ...zeilen([[1, 'Abend wird es wieder']], { from: 8 }),
        ]);
        for (const id of [
            'ivz-kat-headings',
            'ivz-kat-members',
            'ivz-kat-order',
            'ivz-kat-title',
        ]) {
            expect(check(id).items).toEqual([]);
        }
        // Der ABC-Teil zählt die Kategorie-Einträge nicht als Duplikate.
        expect(check('ivz-duplicates').items).toEqual([]);
        expect(check('ivz-order').items).toEqual([]);
    });

    it('meldet fehlende und falsch eingeordnete Lieder, Reihenfolge und Überschriften', async () => {
        const check = await run([
            ...ueberschrift('HEILIGABEND', { row: 0 }),
            ...zeilen(
                [
                    [9, 'Alle Jahre wieder'],
                    [6, 'Advent will es nun werden'],
                ],
                { from: 1 },
            ),
            ...ueberschrift('ADVENT', { row: 4 }),
            ...zeilen([[6, 'Advent will es nun werden']], { from: 5 }),
            ...ueberschrift('OSTERN', { row: 7 }),
            ...zeilen([[1, 'Abend wird es wieder']], { from: 8 }),
        ]);
        expect(check('ivz-kat-members').items.map((i) => i.detail)).toEqual([
            'Steht unter HEILIGABEND, gehört laut Datenbank nicht in diese Kategorie',
            'Fehlt unter ADVENT (Seite 4) – laut Datenbank in dieser Kategorie',
        ]);
        expect(check('ivz-kat-order').items.map((i) => i.title)).toEqual([
            'Nr. 6 steht nach Nr. 9',
        ]);
        expect(check('ivz-kat-headings').items.map((i) => [i.title, i.detail])).toEqual([
            [
                'OSTERN',
                'Seite 4: Keine Inhaltsverzeichnis-Kategorie dieses Namens in der Datenbank',
            ],
            [
                'ADVENT',
                'Seite 4: Steht hinter „HEILIGABEND", gehört laut Sortierung der Inhaltsverzeichnis-Kategorien davor',
            ],
            ['Abend', 'Kategorie fehlt im Inhaltsverzeichnis (1 genommene Lieder)'],
        ]);
    });

    it('prüft Überschriften und Zugehörigkeit nicht ohne Inhaltsverzeichnis-Kategorien', async () => {
        const check = await run(
            [
                ...ueberschrift('ADVENT', { row: 0 }),
                ...zeilen(
                    [
                        [6, 'Advent will es nun werden'],
                        [9, 'Alle Jahre wieder'],
                    ],
                    { from: 1 },
                ),
            ],
            [],
        );
        expect(check('ivz-kat-headings').status).toBe('info');
        expect(check('ivz-kat-members').status).toBe('info');
        expect(check('ivz-kat-members').items).toEqual([]);
    });
});

describe('Liednummern rechtsbündig', () => {
    it('meldet eine linksbündig gesetzte Spalte (Seite 14)', async () => {
        // Alle Nummern beginnen bei derselben x-Position – sichtbar wird es nur
        // an der kürzeren „15", die sonst sogar ganz verloren ging.
        const links = (nummer, titel, row) => [
            { str: String(nummer), x: 40, yTop: 50.4 + row * ROW_STEP },
            { str: titel, x: TITLE_X[0], yTop: 50.4 + row * ROW_STEP },
        ];
        const seite = [
            ...links(15, 'Altes macht Gott neu', 0),
            ...links(123, 'Ein feste Burg ist unser Gott', 1),
            ...links(146, 'Einmal wird die Liebe siegen', 2),
            ...links(156, 'Es ändert sich alles', 3),
            ...links(188, 'Geist des Herrn', 4),
            ...links(211, 'Gott verwandelt leise', 5),
            ...spalte(FUELL, 1),
        ];
        const ex = await extractIvzEntries(fakePdf([seite]));
        expect(ex.entries.map((e) => e.nummer)).toContain('15');
        expect(ex.alignment).toMatchObject([
            { page: 1, kind: 'left', nummern: ['15', '123', '146', '156', '188', '211'] },
        ]);
    });

    it('meldet nichts bei rechtsbündigen Nummern', async () => {
        const ex = await extractIvzEntries(
            fakePdf([spalte([[7, 'All unser Leben'], [10, 'Alle meine Last'], ...FUELL], 0)]),
        );
        expect(ex.alignment).toEqual([]);
    });
});
