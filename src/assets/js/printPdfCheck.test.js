import { describe, it, expect } from 'vitest';
import {
    canon,
    checkToClipboardText,
    checkToTsv,
    compareCopyrightScope,
    comparePrintPdf,
    detectNumbers,
    extractPdfSongs,
    footerSignature,
    footerSignaturesMatch,
    isEnglishSong,
    isGreyColor,
    makeCheck,
} from '@/assets/js/printPdfCheck';

describe('canon (Vergleichsform)', () => {
    it('vereinheitlicht typografische Anführungszeichen', () => {
        expect(canon('„Bitte“')).toBe('"Bitte"');
        expect(canon('’')).toBe("'");
    });
    it('vereinheitlicht Gedankenstriche zu "-"', () => {
        expect(canon('1650–1680')).toBe('1650-1680');
    });
    it('entfernt Silbentrenner und Soft-Hyphen', () => {
        expect(canon('Sil­be')).toBe('Silbe');
        expect(canon('Sil¬be')).toBe('Silbe');
    });
    it('fasst Whitespace zusammen und trimmt', () => {
        expect(canon('  a   b\n c ')).toBe('a b c');
    });
});

describe('footerSignature', () => {
    it('entfernt Label-Wörter und Nicht-Alphanumerisches', () => {
        expect(footerSignature('Text: Jens Lehmann (1966)')).toBe('jenslehmann1966');
    });
    it('lässt unverifizierbare Zeilen (Anmerkung/Quelle/Kanon) standardmäßig weg', () => {
        expect(footerSignature('Anmerkung: foo\nText: Bar')).toBe('bar');
    });
    it('behält sie bei dropUnverifiable=false', () => {
        expect(footerSignature('Anmerkung: foo\nText: Bar', { dropUnverifiable: false })).toBe(
            'foobar',
        );
    });
});

describe('footerSignaturesMatch', () => {
    it('ist unabhängig von der Jahres-Schreibweise (*1685 +1750 vs 1685–1750)', () => {
        expect(
            footerSignaturesMatch('Melodie: Bach (1685–1750)', 'Melodie: Bach (*1685 +1750)'),
        ).toBe(true);
    });
    it('wertet getrennte und zusammengefasste Form als gleich (collapseHalf)', () => {
        expect(
            footerSignaturesMatch(
                'Text und Melodie: Paul Gerhardt',
                'Text: Paul Gerhardt\nMelodie: Paul Gerhardt',
            ),
        ).toBe(true);
    });
    it('erkennt echte Abweichungen', () => {
        expect(footerSignaturesMatch('Text: Bach', 'Text: Mozart')).toBe(false);
    });
});

describe('compareCopyrightScope (Melodie-Copyright als „Musik ©"-Zeile, Issue #123)', () => {
    // Lied 91: Copyright an der Melodie.
    const lied = {
        id: 1,
        titel: 'Die Sonne sinkt',
        copyright: '',
        text: { authors: [{ vorname: 'Eberhard', nachname: 'Köhler' }], copyright: '' },
        melodie: {
            authors: [{ vorname: 'Christian', nachname: 'Lahusen' }],
            copyright: 'Bärenreiter-Verlag, Kassel',
        },
    };
    const run = (footerLines, l = lied) => {
        const copyrightScope = [];
        compareCopyrightScope({ nummer: '91', footerLines }, l, { copyrightScope });
        return copyrightScope;
    };

    it('meldet nichts bei eigener „Musik ©"-Zeile', () => {
        expect(
            run([
                'Text: Eberhard Köhler',
                'Melodie: Christian Lahusen „Noch hinter Berges Rande“',
                'Musik © Bärenreiter-Verlag, Kassel',
            ]),
        ).toEqual([]);
    });
    it('meldet nichts, wenn die „Musik ©"-Zeile umbricht', () => {
        expect(
            run([
                'Text: Eberhard Köhler',
                'Melodie: Christian Lahusen',
                'Musik © Bärenreiter-Verlag Karl Vötterle GmbH',
                '& Co. KG, Kassel',
            ]),
        ).toEqual([]);
    });
    it('Fehler bei der alten Form: © inline hinter der Melodie', () => {
        const items = run([
            'Text: Eberhard Köhler',
            'Melodie: Christian Lahusen „Noch hinter Berges Rande“ © Bärenreiter-Verlag, Kassel',
        ]);
        expect(items).toHaveLength(1);
        expect(items[0].sev).toBe('error');
        expect(items[0].detail).toMatch(/inline/);
        expect(items[0].detail).toMatch(/„Musik © Bärenreiter-Verlag, Kassel"/);
    });
    it('Fehler, wenn das © in der umbrochenen Melodie-Zeile hängt (Lied 147)', () => {
        const items = run([
            'Text: Eberhard Köhler',
            'Melodie: Christian Lahusen',
            '„Schon glänzt der goldne Abendstern“ © Bärenreiter-Verlag, Kassel',
        ]);
        expect(items).toHaveLength(1);
        expect(items[0].detail).toMatch(/inline/);
    });
    it('Fehler bei nackter „©"-Zeile ohne „Musik" (wirkt wie Lied-Copyright)', () => {
        const items = run([
            'Text: Eberhard Köhler',
            'Melodie: Christian Lahusen',
            '© Bärenreiter-Verlag, Kassel',
        ]);
        expect(items).toHaveLength(1);
        expect(items[0].sev).toBe('error');
        expect(items[0].detail).toMatch(/ohne „Musik"/);
    });
    it('hat auch der Text ein Copyright, bleibt das Melodie-Copyright inline (Lied 414)', () => {
        const l = { ...lied, text: { ...lied.text, copyright: 'Strube Verlag' } };
        expect(
            run(
                [
                    'Text: Eberhard Köhler © Strube Verlag',
                    'Melodie: Christian Lahusen © Bärenreiter',
                ],
                l,
            ),
        ).toEqual([]);
        const items = run(
            [
                'Text: Eberhard Köhler © Strube Verlag',
                'Melodie: Christian Lahusen',
                'Musik © Bärenreiter-Verlag, Kassel',
            ],
            l,
        );
        expect(items).toHaveLength(1);
        expect(items[0].sev).toBe('warning');
        expect(items[0].detail).toMatch(/auch der Text/);
    });
    it('Melodie-Copyright = Lied-Copyright: keine Musik-Zeile (Lied 368)', () => {
        const l = { ...lied, copyright: 'Bärenreiter-Verlag, Kassel' };
        expect(
            run(
                [
                    'Text: Eberhard Köhler',
                    'Melodie: Christian Lahusen',
                    '© Bärenreiter-Verlag, Kassel',
                ],
                l,
            ),
        ).toEqual([]);
        const items = run(
            [
                'Text: Eberhard Köhler',
                'Melodie: Christian Lahusen',
                'Musik © Bärenreiter-Verlag, Kassel',
                '© Bärenreiter-Verlag, Kassel',
            ],
            l,
        );
        expect(items).toHaveLength(1);
        expect(items[0].detail).toMatch(/gleich dem Lied-Copyright/);
    });
    it('Warnung bei „Musik ©"-Zeile ohne Melodie-Copyright in der DB', () => {
        const l = {
            ...lied,
            copyright: 'Bärenreiter',
            melodie: { ...lied.melodie, copyright: '' },
        };
        const items = run(
            ['Text: Eberhard Köhler', 'Melodie: Christian Lahusen', 'Musik © Bärenreiter'],
            l,
        );
        expect(items).toHaveLength(1);
        expect(items[0].sev).toBe('warning');
        expect(items[0].detail).toMatch(/kein eigenes Copyright/);
    });
    it('Copyright-Marker „©" an der Melodie braucht keine Musik-Zeile', () => {
        const l = { ...lied, melodie: { ...lied.melodie, copyright: '©' } };
        expect(run(['Text: Eberhard Köhler', 'Melodie: © Christian Lahusen'], l)).toEqual([]);
    });
    it('meldet nichts ohne gedruckte Fußzeile (macht der Fußzeilen-Vergleich)', () => {
        expect(run([])).toEqual([]);
    });
});

describe('footerSignaturesMatch (Musik-Zeile, Issue #123)', () => {
    it('vergleicht nur den Inhalt – das Label „Musik" zählt nicht', () => {
        expect(
            footerSignaturesMatch(
                'Melodie: Lahusen\nMusik © Bärenreiter',
                'Melodie: Lahusen © Bärenreiter',
            ),
        ).toBe(true);
    });
});

describe('detectNumbers (Lied- und Choralbuchnummer)', () => {
    const PAGE_HEIGHT = 481.9;
    const SIZE_HINT = 10.8;
    // Kopfsteg wie im Druck: Liednummer 20 pt, Choralbuchnummer 11 pt darunter,
    // beide in derselben Schrift.
    const liednummer = { str: '275', x: 275.4, yTop: 48.7, width: 30, size: 20, font: 'f_num' };
    const choralnummer = { str: '168', x: 280.9, yTop: 70.4, width: 16.1, size: 11, font: 'f_num' };

    it('erkennt beide Nummern', () => {
        const { numberItem, choralItem } = detectNumbers(
            [liednummer, choralnummer],
            PAGE_HEIGHT,
            SIZE_HINT,
        );
        expect(numberItem?.str).toBe('275');
        expect(choralItem?.str).toBe('168');
    });

    it('hält Notensatz-Ziffern (Triole) aus der Choralbuchnummer heraus', () => {
        // Seite 150 / Lied 275: die Triolen-„3" steht in der Notensatz-Schrift
        // zwischen den beiden Nummern und stand vor pdf.js in der Item-Liste.
        const triole = { str: '3', x: 246.6, yTop: 80.6, width: 3.2, size: 6.36, font: 'f_music' };
        const { choralItem } = detectNumbers(
            [triole, liednummer, choralnummer],
            PAGE_HEIGHT,
            SIZE_HINT,
        );
        expect(choralItem?.str).toBe('168');
    });

    it('liefert keine Choralbuchnummer, wenn nur Notensatz-Ziffern darunter stehen', () => {
        const triole = { str: '3', x: 246.6, yTop: 80.6, width: 3.2, size: 6.36, font: 'f_music' };
        const { numberItem, choralItem } = detectNumbers(
            [liednummer, triole],
            PAGE_HEIGHT,
            SIZE_HINT,
        );
        expect(numberItem?.str).toBe('275');
        expect(choralItem).toBe(null);
    });

    it('nimmt bei übereinanderliegenden Nummern die obenauf gezeichnete', () => {
        // Seite 106 / Lied 74: Die korrigierte „225" liegt über der alten
        // „226"; beide stehen im Text-Layer, die alte zuerst.
        const alt = [
            { ...liednummer, str: '74', yTop: 48.7 },
            { ...choralnummer, str: '226', yTop: 70.4 },
        ];
        const neu = [
            { ...liednummer, str: '74', x: liednummer.x + 0.1, yTop: 48.9 },
            { ...choralnummer, str: '225', x: choralnummer.x - 0.1, yTop: 70.6 },
        ];
        const { numberItem, choralItem, covered } = detectNumbers(
            [...alt, ...neu],
            PAGE_HEIGHT,
            SIZE_HINT,
        );
        expect(numberItem).toBe(neu[0]);
        expect(choralItem?.str).toBe('225');
        expect(covered).toEqual([
            { item: alt[0], by: neu[0] },
            { item: alt[1], by: neu[1] },
        ]);
    });

    it('findet die Choralbuchnummer auch knapp unter der Seitenmitte', () => {
        // Seite 107 / Lied 279: Der Strophenüberhang von Lied 278 schiebt den
        // Liedblock nach unten – die Liednummer steht gerade noch in der oberen
        // Hälfte (y=228), die Choralbuchnummer schon darunter (y=249).
        const { numberItem, choralItem } = detectNumbers(
            [
                { ...liednummer, str: '279', x: 5.7, yTop: 227.7 },
                { ...choralnummer, str: '141', x: 12.6, yTop: 249.4 },
            ],
            PAGE_HEIGHT,
            SIZE_HINT,
        );
        expect(numberItem?.str).toBe('279');
        expect(choralItem?.str).toBe('141');
    });

    it('erkennt einen Liedblock auch ganz in der unteren Seitenhälfte', () => {
        // Langer Strophenüberhang des vorherigen Liedes: Beide Nummern rutschen
        // unter die Seitenmitte.
        const { numberItem, choralItem } = detectNumbers(
            [
                { ...liednummer, yTop: PAGE_HEIGHT * 0.5 + 30 },
                { ...choralnummer, yTop: PAGE_HEIGHT * 0.5 + 52 },
            ],
            PAGE_HEIGHT,
            SIZE_HINT,
        );
        expect(numberItem?.str).toBe('275');
        expect(choralItem?.str).toBe('168');
    });

    it('liefert nichts ohne groß gesetzte Liednummer', () => {
        const { numberItem, choralItem } = detectNumbers([choralnummer], PAGE_HEIGHT, SIZE_HINT);
        expect(numberItem).toBe(null);
        expect(choralItem).toBe(null);
    });
});

// --- extractPdfSongs: Seitenzerlegung -------------------------------------

const WIDTH = 311.811;
const HEIGHT = 481.89;
// Eine Glyphe aus dem Private-Use-Bereich = platzierter Notensatz. Bewusst als
// Escape geschrieben: Das Zeichen selbst ist im Editor unsichtbar.
const MUSIC = '\ue050';

// Minimaler PDFDocumentProxy-Ersatz: je Seite eine Item-Liste in der Form, die
// pdf.js liefert (transform[3] = Schriftgrad, transform[5] = Grundlinie von
// unten).
function fakePdf(pages) {
    return {
        numPages: pages.length,
        getPage: async (p) => ({
            getViewport: () => ({ width: WIDTH, height: HEIGHT }),
            getTextContent: async () => ({
                items: pages[p - 1].map((it) => {
                    const size = it.size ?? 10.8;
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

// Kopfsteg einer Liedseite: Liednummer 20 pt, Choralbuchnummer 11 pt darunter.
const kopf = (nummer, choral) => [
    { str: nummer, x: 6.2, yTop: 48.7, width: 29.6, size: 20, font: 'f_num' },
    { str: choral, x: 12.7, yTop: 70.4, width: 15.1, size: 11, font: 'f_num' },
];
const noten = (yTop = 120) => ({ str: MUSIC, x: 100, yTop, size: 15.12, font: 'f_music' });
const strophe = (str, yTop) => ({ str, x: 28.1, yTop, size: 10.8 });
const fusszeile = (str, yTop = 263.1) => ({ str, x: 28.1, yTop, size: 7 });

describe('extractPdfSongs (Seiten ohne Fließtext)', () => {
    const nurNummern = [...kopf('265', '161'), noten()];

    it('erkennt die Liednummer auch ohne Fließtext auf der Seite', async () => {
        // Seite 378 im Druck: Strophe 1 und Fußzeile stecken komplett im
        // platzierten Notensatz, im Text-Layer stehen nur „265" (20 pt) und
        // „161" (11 pt). Seitenlokal gemessen wären die Nummern ihre eigene
        // Größenreferenz und fielen durch den Test – der Fließtext-Grad der
        // vorherigen Seiten muss deshalb weitergelten.
        const textseite = [
            ...kopf('264', '160'),
            noten(),
            strophe('2. Der Herr ist mein Hirte', 200),
            fusszeile('Text: Jens Lehmann (1966)'),
        ];
        const { songs } = await extractPdfSongs(fakePdf([textseite, nurNummern]));
        expect(songs.map((s) => s.nummer)).toEqual(['264', '265']);
        expect(songs[1].choralnummer).toBe('161');
    });

    it('fällt auf die Seitenmessung zurück, wenn noch kein Fließtext kam', async () => {
        // Notlösung für den Fall, dass die erste Liedseite überhaupt keinen
        // Fließtext hat: Dann bleibt nur der seitenlokale Median – die Nummer
        // wird nicht erkannt, die Seite gilt als Lied ohne Nummer (statt zu
        // verschwinden).
        const { songs } = await extractPdfSongs(fakePdf([nurNummern]));
        expect(songs).toHaveLength(1);
        expect(songs[0].nummer).toBe(null);
    });
});

describe('extractPdfSongs (verdeckte Nummern)', () => {
    // Seite 106 / Lied 74: Die Korrektur „225" wurde über die alte „226" gelegt.
    const seite = [
        ...kopf('74', '226'),
        noten(),
        strophe('2. Die Hand des Herrn ist überall', 200),
        fusszeile('Text: Ulrike Gehde (1959)'),
        ...kopf('74', '225'),
    ];

    it('liest die sichtbare Nummer und meldet die verdeckte', async () => {
        const extracted = await extractPdfSongs(fakePdf([seite]));
        expect(extracted.songs[0].choralnummer).toBe('225');
        expect(extracted.coveredNumbers).toEqual([
            expect.objectContaining({
                page: 1,
                pairs: [
                    { hidden: '74', visible: '74' },
                    { hidden: '226', visible: '225' },
                ],
            }),
        ]);
        const check = comparePrintPdf(extracted, []).find((c) => c.id === 'covered-numbers');
        expect(check.items).toHaveLength(1);
        expect(check.items[0].sev).toBe('warning');
        expect(check.items[0].detail).toBe(
            'Seite 1: „74" liegt doppelt übereinander, unter „225" liegt verdeckt „226"',
        );
    });
});

describe('extractPdfSongs (mehrseitiger Notensatz vs. fehlende Liednummer)', () => {
    // Erste Seite eines Liedes, dessen Notensatz länger als eine Seite ist:
    // Nummern und Noten, aber weder Strophen noch Fußzeile (Seite 378).
    const angefangen = [...kopf('265', '161'), noten()];
    // Fortsetzungsseite: weiter Notensatz, keine Liednummer, darunter der
    // Strophenrest und die Fußzeile (Seite 379).
    const fortsetzung = [
        noten(),
        strophe('2. Ich darf auch traurig sein', 173.9),
        fusszeile('Text und Melodie: Betty Noack (1993)', 271.2),
    ];

    it('schlägt die Fortsetzungsseite dem angefangenen Lied zu', async () => {
        const vorher = [
            ...kopf('264', '160'),
            noten(),
            strophe('2. Der Herr ist mein Hirte', 200),
            fusszeile('Text: Jens Lehmann (1966)'),
        ];
        const { songs } = await extractPdfSongs(fakePdf([vorher, angefangen, fortsetzung]));
        expect(songs.map((s) => s.nummer)).toEqual(['264', '265']);
        const lied = songs[1];
        expect(lied.pages).toEqual([2, 3]);
        expect(lied.verses.map((v) => v.text)).toEqual(['Ich darf auch traurig sein']);
        expect(lied.footerText).toBe('Text und Melodie: Betty Noack (1993)');
        // Beide Notensatz-Platzierungen gehören dem Lied.
        expect(lied.placements.map((pl) => pl.page)).toEqual([2, 3]);
    });

    it('meldet weiterhin ein Lied, dessen Liednummer im Druck fehlt', async () => {
        // Seite 144: Das vorherige Lied ist mit seiner Fußzeile abgeschlossen,
        // die nummernlose Notenseite ist also ein NEUES Lied ohne Nummer – ein
        // Satzfehler, der ein Befund bleiben muss.
        const abgeschlossen = [
            ...kopf('99', '60'),
            noten(),
            strophe('2. Der Herr ist mein Hirte', 200),
            fusszeile('Text: Jens Lehmann (1966)'),
        ];
        const ohneNummer = [
            noten(),
            strophe('2. Eine ganz andere Strophe', 173.9),
            fusszeile('Text: Wer auch immer (1900)', 271.2),
        ];
        const { songs } = await extractPdfSongs(fakePdf([abgeschlossen, ohneNummer]));
        expect(songs).toHaveLength(2);
        expect(songs.map((s) => s.nummer)).toEqual(['99', null]);
        expect(songs[1].pages).toEqual([2]);
    });
});

describe('extractPdfSongs (Seiten hinter einem abgeschlossenen Lied)', () => {
    const lied = (nummer, choral, footer) => [
        ...kopf(nummer, choral),
        noten(),
        strophe('2. Die Welt ist so voll Sorgen', 200),
        fusszeile(footer),
    ];

    it('hängt den Nachspann nicht an das letzte Lied (Lied 552, Psalm + IVZ)', async () => {
        const letztes = lied('552', '251', 'Text: Eberhard Köhler (1927–2014)');
        const psalm = [
            { str: 'Wohl dem,', x: 225.9, yTop: 40.5, size: 11 },
            { str: 'der nicht wandelt im Rat der Gottlosen', x: 97, yTop: 53.7, size: 11 },
        ];
        const ivz = [
            { str: 'INHALTSVERZEICHNIS', x: 30, yTop: 40, size: 11 },
            { str: '1 Abend wird es wieder', x: 30, yTop: 60, size: 7 },
        ];
        const extracted = await extractPdfSongs(fakePdf([letztes, [], psalm, ivz]));
        expect(extracted.songs).toHaveLength(1);
        expect(extracted.songs[0].pages).toEqual([1]);
        expect(extracted.songs[0].footerText).toBe('Text: Eberhard Köhler (1927–2014)');
        expect(extracted.outroPages).toEqual([3, 4]);
        expect(extracted.strayPages).toEqual([]);
    });

    it('meldet eine Text-Seite ohne Lied zwischen zwei Liedern', async () => {
        const extracted = await extractPdfSongs(
            fakePdf([
                lied('10', '5', 'Text: Jens Lehmann (1966)'),
                [strophe('Ein verrutschter Textblock', 100)],
                lied('11', '6', 'Text: Ulrike Gehde (1959)'),
            ]),
        );
        expect(extracted.songs.map((s) => s.pages)).toEqual([[1], [3]]);
        expect(extracted.strayPages).toEqual([
            expect.objectContaining({ page: 2, nummer: '10', text: 'Ein verrutschter Textblock' }),
        ]);
        const check = comparePrintPdf(extracted, []).find((c) => c.id === 'stray-pages');
        expect(check.items).toHaveLength(1);
        expect(check.items[0].sev).toBe('warning');
    });

    it('nimmt den Rest einer über den Seitenumbruch gelaufenen Fußzeile mit', async () => {
        const extracted = await extractPdfSongs(
            fakePdf([
                lied('10', '5', 'Text: Jens Lehmann (1966)'),
                [fusszeile('Melodie: Siegfried Lehmann (1932–2025)', 40)],
            ]),
        );
        expect(extracted.songs[0].pages).toEqual([1, 2]);
        expect(extracted.songs[0].footerText).toBe(
            'Text: Jens Lehmann (1966)\nMelodie: Siegfried Lehmann (1932–2025)',
        );
        expect(extracted.outroPages).toEqual([]);
    });
});

describe('extractPdfSongs (Seitenfußnote unter der Fußzeile)', () => {
    it('trennt die Fußnote von der Fußzeile und meldet sie als Hinweis (Lied 420)', async () => {
        // Seite 599: Fußzeile bei y = 235, die Fußnote „¹ …" am Seitenfuß.
        const seite = [
            ...kopf('420', '230'),
            noten(),
            strophe('2. Singt von Hoffnung für die Welt', 150),
            fusszeile('Text und Melodie: Gottfried Neubert (1926–1983)', 226.7),
            fusszeile('© Strube Verlag, München', 235.1),
            fusszeile(
                '„... das erste Licht schon brennt“ kann an die Adventssonntage angepasst wer-',
                424.1,
            ),
            fusszeile(
                'den, wie z.B. am 2. Adventssonntag: „... das zweite Licht schon brennt“ usw.',
                432.5,
            ),
        ];
        const extracted = await extractPdfSongs(fakePdf([seite]));
        const [song] = extracted.songs;
        expect(song.footerText).toBe(
            'Text und Melodie: Gottfried Neubert (1926–1983)\n© Strube Verlag, München',
        );
        expect(song.footnotes.map((f) => f.text)).toEqual([
            '„... das erste Licht schon brennt“ kann an die Adventssonntage angepasst werden, wie z.B. am 2. Adventssonntag: „... das zweite Licht schon brennt“ usw.',
        ]);
        const checks = comparePrintPdf(extracted, [
            {
                id: 1,
                liednummer2026: 420,
                status: 'accepted',
                titel: 'Singet fröhlich im Advent',
                text: {
                    strophenEinzeln: [
                        { strophe: 'x' },
                        { strophe: 'Singt von Hoffnung für die Welt' },
                    ],
                },
            },
        ]);
        const anmerkung = checks.find((c) => c.id === 'anmerkung');
        expect(anmerkung.items.map((i) => i.detail)).toEqual([
            expect.stringMatching(/^Fußnote: „\.\.\. das erste Licht/),
        ]);
    });
});

describe('comparePrintPdf (fehlende Glyphen)', () => {
    it('meldet Kästchen statt Text als fehlende Zeichen der Satzschrift (Lied 353)', async () => {
        const seite = [
            ...kopf('353', '200'),
            noten(),
            strophe('2. Laudate omnes gentes', 150),
            strophe('3. すすすすすすすすすすすすす', 172),
        ];
        const checks = comparePrintPdf(await extractPdfSongs(fakePdf([seite])), [
            {
                id: 1,
                liednummer2026: 353,
                status: 'accepted',
                titel: 'Lobt Gott, alle Völker',
                text: {
                    strophenEinzeln: [
                        { strophe: 'x' },
                        { strophe: 'Laudate omnes gentes' },
                        { strophe: 'すべてのひとよ主をたたえよ' },
                    ],
                },
            },
        ]);
        const items = checks.find((c) => c.id === 'verse-text').items;
        expect(items).toHaveLength(1);
        expect(items[0].detail).toMatch(/^Im Druck stehen statt des Textes leere Kästchen/);
    });
});

describe('comparePrintPdf (Refrain-Blöcke)', () => {
    const R = 'Herr, wir bitten: Komm und segne uns.';
    const lied = (strophen) => ({
        id: 1,
        liednummer2026: 250,
        status: 'accepted',
        titel: 'Herr, wir bitten',
        text: { strophenEinzeln: strophen.map((strophe) => ({ strophe })) },
    });
    const run = async (zeilen, strophen) => {
        const seite = [...kopf('250', '151'), noten(), ...zeilen];
        const checks = comparePrintPdf(await extractPdfSongs(fakePdf([seite])), [lied(strophen)]);
        const items = (id) => checks.find((c) => c.id === id).items;
        return {
            text: items('verse-text'),
            count: items('verse-count'),
            spacing: items('verse-spacing'),
        };
    };

    it('ordnet einen Refrain vor Strophe 2 dem Anfang von Strophe 2 zu (Lied 250)', async () => {
        // Die DB trägt den Refrain vorn in Strophe 2, der Satz druckt ihn als
        // eigenen Block direkt unter dem Notensatz.
        const { text, count } = await run(
            [
                strophe('Refrain', 200),
                strophe(R, 213),
                strophe('2. In die Schuld der Welt hast du uns gestellt.', 235),
                strophe('3. In den Streit der Welt hast du uns gestellt.', 257),
            ],
            [
                `Refrain\n${R}\n\nIn die Nacht der Welt`,
                `Refrain\n${R}\n\nIn die Schuld der Welt hast du uns gestellt.`,
                'In den Streit der Welt hast du uns gestellt.',
            ],
        );
        expect(count).toEqual([]);
        expect(text).toEqual([]);
    });

    it('verschiebt Refrains hinter den Strophen an den Anfang der nächsten (Lied 135)', async () => {
        // DB: jede Strophe beginnt mit dem Refrain, die letzte hat ihn auch
        // hinten. Der Satz druckt ihn hinter jede Strophe – dieselbe Folge.
        const { text, count } = await run(
            [
                strophe('Refrain', 200),
                strophe(R, 213),
                strophe('2. Noch ist alles um mich still.', 235),
                strophe('Refrain', 257),
                strophe(R, 270),
                strophe('3. Was mir Angst und Sorgen schafft.', 292),
                strophe('Refrain', 314),
                strophe(R, 327),
            ],
            [
                `Refrain\n${R}\n\nWarst die ganze Nacht mir nah.`,
                `Refrain\n${R}\n\nNoch ist alles um mich still.`,
                `Refrain\n${R}\n\nWas mir Angst und Sorgen schafft.\n\nRefrain\n${R}`,
            ],
        );
        expect(count).toEqual([]);
        expect(text).toEqual([]);
    });

    it('meldet einen Refrain, der in der DB fehlt, weiterhin', async () => {
        const { text } = await run(
            [
                strophe('2. Noch ist alles um mich still.', 200),
                strophe('Refrain', 222),
                strophe(R, 235),
            ],
            ['Warst die ganze Nacht mir nah.', 'Noch ist alles um mich still.'],
        );
        expect(text).toHaveLength(1);
    });

    it('meldet einen nummerierten Refrain als EINEN Befund (Lied 286)', async () => {
        const F = 'Freude, immer wieder Freude uns das Werk des Schöpfers schenkt!';
        const { text, count, spacing } = await run(
            [
                strophe('2. Ein Grünen und Blühen, so weit wie ich schau,', 200),
                strophe('am Himmel kein Wölkchen im leuchtenden Blau!', 213),
                strophe('Refrain', 235),
                strophe(F, 248),
                strophe('3. Mein Herz ist erfüllt, und so kann ich nicht ruhn,', 270),
                strophe('es treibt mich die Liebe, ein Gutes zu tun.', 283),
                strophe('Refrain', 305),
                strophe(`4. ${F}`, 318),
            ],
            [
                `Ich wandre durch Täler\n\nRefrain\n${F}`,
                `Ein Grünen und Blühen, so weit wie ich schau, am Himmel kein Wölkchen im leuchtenden Blau!\n\nRefrain\n${F}`,
                `Mein Herz ist erfüllt, und so kann ich nicht ruhn, es treibt mich die Liebe, ein Gutes zu tun.\n\nRefrain\n${F}`,
            ],
        );
        expect(count.map((i) => i.detail)).toEqual([
            'Refrain nach Strophe 3 ist im Satz als „4." nummeriert – der Refrain trägt keine Strophennummer',
        ]);
        expect(text).toEqual([]);
        expect(spacing).toEqual([]);
    });
});

describe('isEnglishSong', () => {
    const lied = (titel, s1, extra = {}) => ({
        titel,
        text: { strophenEinzeln: [{ strophe: s1 }] },
        ...extra,
    });

    it('erkennt englische Lieder auch ohne deutsche Fassung (Lied 344)', () => {
        expect(
            isEnglishSong(
                lied(
                    'Let the Words of the Lord',
                    'Let the words of the Lord Jesus Christ dwell in you.',
                ),
            ),
        ).toBe(true);
    });

    it('nimmt bei Übersetzungen die zweite Titel-Hälfte (Lied 230)', () => {
        expect(
            isEnglishSong(
                lied(
                    'Herbei, all ihr Gläubigen / O Come, All Ye Faithful',
                    'O come, all ye faithful',
                    {
                        deutscheLiedfassung: 1,
                    },
                ),
            ),
        ).toBe(true);
    });

    it('lässt mehrsprachige Lieder mit deutscher erster Strophe deutsch (Lied 353)', () => {
        expect(
            isEnglishSong(
                lied(
                    'Lobsingt, ihr Völker alle, lobsingt und preist den Herrn / Laudate omnes gentes',
                    'Lobsingt, ihr Völker alle, lobsingt und preist den Herrn',
                ),
            ),
        ).toBe(false);
    });
});

describe('comparePrintPdf (Sprach-Kennzeichnung)', () => {
    const deutsch = {
        id: 1,
        liednummer2026: 230,
        status: 'accepted',
        titel: 'Herbei, all ihr Gläubigen',
        text: {
            strophenEinzeln: [
                { strophe: 'Herbei, o ihr Gläub’gen, fröhlich triumphieret' },
                { strophe: 'Du König der Ehren, Herrscher der Heerscharen' },
            ],
        },
    };
    const englisch = {
        id: 2,
        liednummer2026: null,
        deutscheLiedfassung: 1,
        status: 'accepted',
        titel: 'Herbei, all ihr Gläubigen / O Come, All Ye Faithful',
        text: {
            strophenEinzeln: [
                { strophe: 'O come, all ye faithful, joyful and triumphant' },
                { strophe: 'Sing, choirs of angels, sing in exultation' },
            ],
        },
    };
    const label = (str, size = 7) => ({ str, x: 42.6, yTop: 19.3, size });
    const run = async (seiteDe, seiteEn) => {
        const checks = comparePrintPdf(await extractPdfSongs(fakePdf([seiteDe, seiteEn])), [
            deutsch,
            englisch,
        ]);
        return checks.find((c) => c.id === 'language-label').items;
    };
    // Je eine Textstrophe, damit die beiden Seiten ihren Fassungen zugeordnet
    // werden (Zuordnung über den Strophentext).
    const de = (...extra) => [
        ...extra,
        ...kopf('230', '139'),
        noten(),
        strophe('2. Du König der Ehren, Herrscher der Heerscharen', 200),
    ];
    const en = (...extra) => [
        ...extra,
        ...kopf('230', '139'),
        noten(),
        strophe('2. Sing, choirs of angels, sing in exultation', 200),
    ];

    it('meldet nichts bei „ENGLISCH" in 7 pt über der Übersetzung', async () => {
        expect(await run(de(), en(label('ENGLISCH')))).toEqual([]);
    });

    it('meldet die fehlende Kennzeichnung (Seite 41)', async () => {
        const items = await run(de(), en());
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ sev: 'error', id: 2, nummer: '230' });
        expect(items[0].loc.page).toBe(2);
    });

    it('meldet falschen Schriftgrad, Kleinschreibung und falsche Sprache', async () => {
        expect((await run(de(), en(label('ENGLISCH', 8)))).map((i) => i.detail)).toEqual([
            expect.stringContaining('8 pt statt 7 pt'),
        ]);
        expect((await run(de(), en(label('Englisch')))).map((i) => i.detail)).toEqual([
            expect.stringContaining('nicht in Versalien'),
        ]);
        expect((await run(de(), en(label('FRANZÖSISCH')))).map((i) => i.detail)).toEqual([
            expect.stringContaining('erwartet „ENGLISCH"'),
        ]);
    });

    it('warnt bei einer Kennzeichnung über dem deutschen Lied', async () => {
        const items = await run(de(label('ENGLISCH')), en(label('ENGLISCH')));
        expect(items.map((i) => [i.sev, i.id])).toEqual([['warning', 1]]);
    });
});

describe('checkToTsv (Befunde kopieren, Issue #120)', () => {
    const copyTable = {
        header: ['PDF', 'DB', 'Lied', 'Titel'],
        row: (it) => [it.pdfChoral, it.dbChoral, it.nummer, it.title],
    };
    it('liefert Kopfzeile + eine Tab-getrennte Zeile je Befund', () => {
        const check = makeCheck(
            'choral',
            'x',
            'Choralbuchnummer',
            '',
            [
                {
                    sev: 'error',
                    pdfChoral: '316',
                    dbChoral: '315',
                    nummer: 22,
                    title: 'Auf, bleibet treu',
                },
                {
                    sev: 'warning',
                    pdfChoral: '',
                    dbChoral: '7',
                    nummer: 30,
                    title: 'Tab\tim\nTitel',
                },
            ],
            { copyTable },
        );
        expect(checkToTsv(check)).toBe(
            'PDF\tDB\tLied\tTitel\n316\t315\t22\tAuf, bleibet treu\n\t7\t30\tTab im Titel',
        );
    });
    it('ohne copyTable leer', () => {
        expect(checkToTsv(makeCheck('a', 'x', 'A', '', [], {}))).toBe('');
    });
});

describe('checkToClipboardText', () => {
    it('ohne copyTable: Nummer, Befund und Detail je Treffer', () => {
        const check = {
            items: [
                { nummer: 250, title: 'O Gott', detail: 'nur im Notenbild: „Oh“' },
                { nummer: null, title: 'Liednummer fehlt' },
            ],
        };
        expect(checkToClipboardText(check)).toBe(
            'Nr.\tBefund\tDetail\n250\tO Gott\tnur im Notenbild: „Oh“\n\tLiednummer fehlt\t',
        );
    });
    it('gruppierte Treffer bekommen die Gruppe vorneweg', () => {
        const check = {
            items: [
                { groupHeader: '© A', nummer: 1, title: 'x' },
                { nummer: 2, title: 'y' },
                { groupHeader: '© B', nummer: 3, title: 'z' },
            ],
        };
        expect(checkToClipboardText(check).split('\n')).toEqual([
            'Gruppe\tNr.\tBefund\tDetail',
            '© A\t1\tx\t',
            '© A\t2\ty\t',
            '© B\t3\tz\t',
        ]);
    });
});

// --- Graue Liednummer auf der Folgeseite ------------------------------------

describe('extractPdfSongs (graue Nummer auf der Folgeseite)', () => {
    const DARK = [44, 46, 53];
    const GREY = [155, 156, 159];
    // Wie fakePdf, dazu ein Operator-Strom: je Item die Füllfarbe (`rgb`,
    // Standard Satzschwarz) und ein showText mit seinem Text.
    function fakePdfColored(pages) {
        const base = fakePdf(pages);
        return {
            ...base,
            getPage: async (p) => {
                const page = await base.getPage(p);
                const fnArray = [];
                const argsArray = [];
                for (const it of pages[p - 1]) {
                    fnArray.push(59, 44);
                    argsArray.push(it.rgb ?? DARK, [[...it.str].map((c) => ({ unicode: c }))]);
                }
                return { ...page, getOperatorList: async () => ({ fnArray, argsArray }) };
            },
        };
    }
    const grau = (items) => items.map((i) => ({ ...i, rgb: GREY }));

    const lied135 = {
        id: 1,
        liednummer2026: 135,
        status: 'accepted',
        titel: 'Ein neuer Tag beginnt',
        melodie: { choralbuchNummer: 86 },
        text: {
            strophenEinzeln: [
                { strophe: 'Ein neuer Tag beginnt' },
                { strophe: 'Noch ist alles um mich still' },
                { strophe: 'Was mir Angst und Sorgen schafft' },
            ],
        },
    };
    const seite1 = [...kopf('135', '86'), noten(), strophe('2. Noch ist alles um mich still', 300)];
    const seite2 = (kopfItems) => [
        ...kopfItems,
        strophe('3. Was mir Angst und Sorgen schafft', 100),
        fusszeile('Text: Jens Lehmann (1966)', 200),
    ];

    it('erkennt die grau wiederholte Nummer als Fortsetzung (Seite 198)', async () => {
        const ex = await extractPdfSongs(fakePdfColored([seite1, seite2(grau(kopf('135', '86')))]));
        expect(ex.songs).toHaveLength(1);
        expect(ex.songs[0].pages).toEqual([1, 2]);
        expect(ex.songs[0].continuations).toMatchObject([
            { page: 2, nummer: '135', choralnummer: '86', grey: true },
        ]);
        // Die Strophe der Folgeseite gehört zum Lied, die Nummern nicht.
        expect(ex.songs[0].verses.map((v) => v.num)).toEqual([2, 3]);
        const checks = comparePrintPdf(ex, [lied135]);
        expect(checks.find((c) => c.id === 'duplicates').items).toEqual([]);
        expect(checks.find((c) => c.id === 'continuation-number').items).toEqual([]);
    });

    it('meldet eine falsche Nummer auf der Folgeseite', async () => {
        const ex = await extractPdfSongs(fakePdfColored([seite1, seite2(grau(kopf('136', '87')))]));
        expect(ex.songs).toHaveLength(1);
        const items = comparePrintPdf(ex, [lied135]).find(
            (c) => c.id === 'continuation-number',
        ).items;
        expect(items.map((i) => i.detail)).toEqual([
            'Seite 2: Folgeseite trägt die Liednummer 136, das Lied hat 135',
            'Seite 2: Folgeseite trägt die Choralbuchnummer 87, am Liedanfang steht 86',
        ]);
        expect(items[0].loc.page).toBe(2);
    });

    it('meldet eine schwarz statt grau wiederholte Nummer', async () => {
        const ex = await extractPdfSongs(fakePdfColored([seite1, seite2(kopf('135', '86'))]));
        expect(ex.songs).toHaveLength(1);
        const items = comparePrintPdf(ex, [lied135]).find(
            (c) => c.id === 'continuation-number',
        ).items;
        expect(items.map((i) => i.detail)).toEqual([
            'Seite 2: Die wiederholte Liednummer 135 ist schwarz statt grau gesetzt',
        ]);
    });

    it('erkennt die Wiederholung auch ohne Farbinformation an der Nummer', async () => {
        const ex = await extractPdfSongs(fakePdf([seite1, seite2(kopf('135', '86'))]));
        expect(ex.songs).toHaveLength(1);
        expect(ex.songs[0].continuations[0]).toMatchObject({ nummer: '135', grey: null });
    });

    it('hält die fremdsprachige Fassung unter dem Liedende nicht für eine Wiederholung (Seite 504)', async () => {
        // Strophenrest des deutschen Liedes oben, darunter beginnt die
        // Übersetzung mit derselben (schwarzen) Nummer.
        const seite = [
            strophe('3. Was mir Angst und Sorgen schafft', 40),
            fusszeile('Text: Jens Lehmann (1966)', 60),
            ...kopf('135', '86').map((i) => ({ ...i, yTop: i.yTop + 100 })),
            strophe('2. Still is everything around', 300),
        ];
        const ex = await extractPdfSongs(fakePdfColored([seite1, seite]));
        expect(ex.songs.map((s) => s.nummer)).toEqual(['135', '135']);
        expect(ex.songs[0].continuations).toEqual([]);
    });

    it('hält die graue Choralbuchnummer nicht für eine Wiederholung (Seite 642)', async () => {
        // Kaum Fließtext auf der Seite – die 11-pt-Choralbuchnummer liegt dann
        // über der Schwelle für „große Zahl", ist aber nicht im Grad der
        // Liednummer.
        const kurz = [
            ...kopf('136', '219').map((i) => (i.size === 11 ? { ...i, rgb: GREY } : i)),
            noten(),
            fusszeile('Text: Jens Lehmann (1966)', 200),
            fusszeile('Melodie: Jens Lehmann (1966)', 210),
        ];
        const ex = await extractPdfSongs(fakePdfColored([seite1, kurz]));
        expect(ex.songs.map((s) => [s.nummer, s.choralnummer])).toEqual([
            ['135', '86'],
            ['136', '219'],
        ]);
        expect(ex.songs[0].continuations).toEqual([]);
    });
});

describe('isGreyColor', () => {
    it('unterscheidet Grau von Satzschwarz und Farbe', () => {
        expect(isGreyColor([155, 156, 159])).toBe(true);
        expect(isGreyColor([44, 46, 53])).toBe(false);
        expect(isGreyColor([200, 30, 30])).toBe(false);
        expect(isGreyColor([255, 255, 255])).toBe(false);
        expect(isGreyColor(null)).toBe(null);
    });
});
