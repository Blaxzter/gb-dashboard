import { describe, it, expect } from 'vitest';
import {
    isGenommen,
    isRein,
    isReinWenn,
    kleinNachDoppelpunkt,
    runChecks,
    uebersetzungAusserhalbSchema,
    uebersetzungsSchemaProbleme,
} from '@/assets/js/gesangbuchChecks';

describe('isGenommen', () => {
    it('true nur bei status "accepted"', () => {
        expect(isGenommen({ status: 'accepted' })).toBe(true);
        expect(isGenommen({ status: 'draft' })).toBe(false);
        expect(isGenommen(null)).toBe(false);
    });
});

describe('isRein', () => {
    it('erkennt "Rein"-Bewertung unabhängig von Groß-/Kleinschreibung', () => {
        expect(isRein({ bewertung_kleiner_kreis: { bezeichner: 'Rein' } })).toBe(true);
        expect(isRein({ bewertung_kleiner_kreis: { bezeichner: 'sehr rein!' } })).toBe(true);
    });
    it('false ohne "Rein"-Bewertung', () => {
        expect(isRein({ bewertung_kleiner_kreis: { bezeichner: 'noch offen' } })).toBe(false);
        expect(isRein({})).toBe(false);
        expect(isRein(null)).toBe(false);
    });
});

describe('isReinWenn (Issue #103)', () => {
    const bew = (bezeichner) => ({ bewertung_kleiner_kreis: { bezeichner } });
    it('erkennt „Rein, wenn“', () => {
        expect(isReinWenn(bew('Rein, wenn'))).toBe(true);
        expect(isReinWenn(bew('rein, wenn der Text überarbeitet ist'))).toBe(true);
        expect(isReinWenn(bew('Rein wenn'))).toBe(true);
    });
    it('false bei „Rein“ und anderen Bewertungen', () => {
        expect(isReinWenn(bew('Rein'))).toBe(false);
        expect(isReinWenn(bew('Rein (Tendenz)'))).toBe(false);
        expect(isReinWenn(bew('Raus'))).toBe(false);
        expect(isReinWenn({})).toBe(false);
        expect(isReinWenn(null)).toBe(false);
    });
});

describe('Check „Kein Rein, wenn bei Text oder Melodie“ (Issue #103)', () => {
    const run = (lieder) =>
        runChecks(lieder).find((c) => c.id === 'genommen-rein-wenn-text-melodie');
    const reinWenn = { bewertung_kleiner_kreis: { bezeichner: 'Rein, wenn' } };
    const rein = { bewertung_kleiner_kreis: { bezeichner: 'Rein' } };

    it('meldet Text und Melodie einzeln', () => {
        const r = run([
            { id: 1, titel: 'Nur Text', status: 'accepted', text: reinWenn, melodie: rein },
            { id: 2, titel: 'Nur Melodie', status: 'accepted', text: rein, melodie: reinWenn },
            { id: 3, titel: 'Beides', status: 'accepted', text: reinWenn, melodie: reinWenn },
        ]);
        expect(r.status).toBe('warning');
        expect(r.items.map((i) => i.detail)).toEqual([
            '„Rein, wenn“ bei: Text',
            '„Rein, wenn“ bei: Melodie',
            '„Rein, wenn“ bei: Text und Melodie',
        ]);
    });

    it('ignoriert nicht genommene Lieder', () => {
        const r = run([{ id: 1, titel: 'Entwurf', status: 'draft', text: reinWenn }]);
        expect(r.status).toBe('ok');
        expect(r.items).toEqual([]);
    });

    it('ok, wenn Text und Melodie „Rein“ sind', () => {
        const r = run([{ id: 1, titel: 'Sauber', status: 'accepted', text: rein, melodie: rein }]);
        expect(r.status).toBe('ok');
    });
});

describe('Check „Copyright-Angabe nur mit Häkchen“ (Issue #115)', () => {
    const run = (lieder) => runChecks(lieder).find((c) => c.id === 'copyright-ohne-haekchen');

    it('meldet gefüllte Copyright-Felder ohne gesetztes Häkchen', () => {
        const r = run([
            {
                id: 1,
                titel: 'Lied',
                status: 'accepted',
                copyright: 'Verlag',
                autor_oder_copyright_checken: false,
            },
            {
                id: 2,
                titel: 'Text+Melodie',
                status: 'accepted',
                text: { copyright: 'A' },
                melodie: { copyright: '©' },
                autor_oder_copyright_checken: null,
            },
            {
                id: 3,
                titel: 'Mit Häkchen',
                status: 'accepted',
                copyright: 'Verlag',
                autor_oder_copyright_checken: true,
            },
            {
                id: 4,
                titel: 'Leer',
                status: 'accepted',
                copyright: '  ',
                autor_oder_copyright_checken: false,
            },
        ]);
        expect(r.status).toBe('warning');
        expect(r.items.map((i) => [i.id, i.detail])).toEqual([
            [1, 'Copyright bei: Lied – Häkchen nicht gesetzt'],
            [2, 'Copyright bei: Text · Melodie – Häkchen leer'],
        ]);
    });
});

describe('Check „Copyright-Prüfungen abgeschlossen“ (Issue #116)', () => {
    const run = (lieder) => runChecks(lieder).find((c) => c.id === 'copyright-checks-offen');

    it('meldet Lieder mit Häkchen, aber ohne abgeschlossene Prüfung', () => {
        const r = run([
            {
                id: 1,
                titel: 'Offen',
                status: 'accepted',
                autor_oder_copyright_checken: true,
                coyprightChecksFinished: false,
            },
            {
                id: 2,
                titel: 'Null',
                status: 'accepted',
                autor_oder_copyright_checken: true,
                coyprightChecksFinished: null,
            },
            {
                id: 3,
                titel: 'Fertig',
                status: 'accepted',
                autor_oder_copyright_checken: true,
                coyprightChecksFinished: true,
            },
            {
                id: 4,
                titel: 'Kein Copyright',
                status: 'accepted',
                autor_oder_copyright_checken: false,
                coyprightChecksFinished: false,
            },
            {
                id: 5,
                titel: 'Entwurf',
                status: 'draft',
                autor_oder_copyright_checken: true,
                coyprightChecksFinished: false,
            },
        ]);
        expect(r.status).toBe('warning');
        expect(r.items.map((i) => i.id)).toEqual([1, 2]);
    });
});

describe('Check „Bearbeitete Texte mit Nach“ (Issue #117)', () => {
    const run = (lieder) => runChecks(lieder).find((c) => c.id === 'text-geaendert-ohne-nach');
    const autor = (autorPrefix) => ({ vorname: 'Anna', nachname: 'Muster', autorPrefix });

    it('meldet geänderte Texte ohne „Nach“ als Hinweis', () => {
        const r = run([
            {
                id: 1,
                titel: 'Ohne Nach',
                status: 'accepted',
                textGeaendert: true,
                text: { authors: [autor('Strophe 1')] },
            },
            {
                id: 2,
                titel: 'Mit Nach',
                status: 'accepted',
                textGeaendert: true,
                text: { authors: [autor('nach')] },
            },
            {
                id: 3,
                titel: 'Ohne Autor',
                status: 'accepted',
                textGeaendert: true,
                text: { authors: [] },
            },
            {
                id: 4,
                titel: 'Unverändert',
                status: 'accepted',
                textGeaendert: false,
                text: { authors: [autor(null)] },
            },
        ]);
        expect(r.status).toBe('info');
        expect(r.items.map((i) => [i.id, i.detail])).toEqual([
            [1, 'Textautor: Strophe 1 Anna Muster'],
            [3, 'Kein Textautor hinterlegt'],
        ]);
    });

    it('„Nach“ nur als ganzes Wort', () => {
        const r = run([
            {
                id: 1,
                titel: 'Nachdichtung',
                status: 'accepted',
                textGeaendert: true,
                text: { authors: [autor('Nachdichtung')] },
            },
        ]);
        expect(r.items.map((i) => i.id)).toEqual([1]);
    });
});

describe('Check „Autorennamen ohne Leerzeichen“ (Issue #118)', () => {
    const run = (authors) => runChecks([], authors).find((c) => c.id === 'autor-name-leerzeichen');

    it('meldet Vor- und Nachnamen mit Whitespace am Rand als Fehler', () => {
        const r = run([
            { id: 1, vorname: 'Anna ', nachname: 'Muster', status: 'published' },
            { id: 2, vorname: 'Bert', nachname: ' Beispiel ', status: 'uploaded' },
            { id: 3, vorname: 'Clara', nachname: 'Sauber', status: 'published' },
            { id: 4, vorname: null, nachname: 'unbekannt', status: 'published' },
        ]);
        expect(r.status).toBe('error');
        expect(r.items.map((i) => i.title)).toEqual(['Anna Muster', 'Bert Beispiel']);
        expect(r.items[0].detail).toContain('Vorname endet mit Leerzeichen');
        expect(r.items[1].detail).toContain('Nachname beginnt und endet mit Leerzeichen');
    });

    it('ok ohne Befund', () => {
        expect(run([{ id: 1, vorname: 'A', nachname: 'B' }]).status).toBe('ok');
    });
});

describe('Check „Nach Eberhard Köhler nur mit Text geändert“ (Issue #119)', () => {
    const run = (lieder) =>
        runChecks(lieder).find((c) => c.id === 'nach-koehler-ohne-text-geaendert');
    const koehler = (autorPrefix, autor_id = 28) => ({
        autor_id,
        vorname: 'Eberhard',
        nachname: 'Köhler',
        autorPrefix,
    });

    it('warnt bei „Nach Eberhard Köhler“ ohne gesetztes „Text geändert“', () => {
        const r = run([
            {
                id: 1,
                titel: 'Nicht gesetzt',
                status: 'accepted',
                textGeaendert: false,
                text: { authors: [koehler('Nach')] },
            },
            {
                id: 2,
                titel: 'Leer',
                status: 'accepted',
                textGeaendert: null,
                text: { authors: [koehler('nach')] },
            },
            {
                id: 3,
                titel: 'Gesetzt',
                status: 'accepted',
                textGeaendert: true,
                text: { authors: [koehler('Nach')] },
            },
            {
                id: 4,
                titel: 'Ohne Nach',
                status: 'accepted',
                textGeaendert: false,
                text: { authors: [koehler(null)] },
            },
            {
                id: 5,
                titel: 'Anderer Autor',
                status: 'accepted',
                textGeaendert: false,
                text: { authors: [koehler('Nach', 29)] },
            },
            {
                id: 6,
                titel: 'Entwurf',
                status: 'draft',
                textGeaendert: false,
                text: { authors: [koehler('Nach')] },
            },
        ]);
        expect(r.status).toBe('warning');
        expect(r.items.map((i) => [i.id, i.detail])).toEqual([
            [1, '„Text geändert“ nicht gesetzt'],
            [2, '„Text geändert“ leer'],
        ]);
    });

    it('ok ohne Befund', () => {
        expect(run([]).status).toBe('ok');
    });
});

describe('Check „Noten-PDF und MusicXML passen zusammen“', () => {
    // Ein System 40–55.2 pt, Violinschlüssel, ein ♭, Noten F4 G4 (Stufen über E4).
    const y = (steps) => 55.2 - steps * 1.9;
    const codes = [0xe050, 0xe260, 0xe0a4, 0xe0a4];
    const fingerprint = {
        v: 1,
        file: 'pdf-1',
        pages: [
            {
                seq: codes.map((c) => String.fromCodePoint(c)).join(''),
                x: [10, 20, 50, 60],
                y: [y(2), y(4), y(1), y(2)],
                staves: [[40, 55.2]],
            },
        ],
    };
    const score = (fifths) => ({
        key: fifths,
        times: new Set(),
        pitches: new Map([
            [31, 1], // F4
            [32, 1], // G4
        ]),
        otherClefs: [],
    });
    const lied = (id, extra = {}) => ({
        id,
        titel: `Lied ${id}`,
        status: 'accepted',
        notentext: 'pdf-1',
        notentext_mxml: `mxml-${id}`,
        notentext_fingerprint: fingerprint,
        ...extra,
    });
    const run = (lieder, scores) => {
        const musicxml = { scores, done: scores.size, total: scores.size };
        const results = runChecks(lieder, [], { musicxml });
        return {
            fehler: results.find((c) => c.id === 'notentext-mxml-abgleich'),
            hinweise: results.find((c) => c.id === 'notentext-mxml-abgleich-hinweise'),
        };
    };

    it('meldet eine MusicXML in anderer Tonart als Fehler', () => {
        const scores = new Map([
            [1, { fileId: 'mxml-1', score: score(-1) }],
            [2, { fileId: 'mxml-2', score: score(4) }],
        ]);
        const { fehler, hinweise } = run([lied(1), lied(2)], scores);
        expect(fehler.status).toBe('error');
        expect(fehler.items.map((i) => [i.id, i.detail])).toEqual([
            [2, 'Tonart: PDF 1 ♭, MusicXML 4 ♯'],
        ]);
        expect(hinweise.status).toBe('ok');
    });

    it('ohne aktuellen Fingerabdruck nur ein Hinweis', () => {
        const { fehler, hinweise } = run([lied(1, { notentext: 'pdf-neu' })], new Map());
        expect(fehler.status).toBe('ok');
        expect(hinweise.items.map((i) => i.detail)).toEqual([
            'Kein aktueller Notensatz-Fingerabdruck – nicht geprüft',
        ]);
    });

    it('zeigt den Ladestand, solange MusicXML-Dateien fehlen', () => {
        const pending = runChecks([lied(1)], [], { musicxml: null }).find(
            (c) => c.id === 'notentext-mxml-abgleich',
        );
        expect(pending.status).toBe('info');
        expect(pending.summary).toContain('werden geladen');
    });
});

describe('Check „Liedtext im Notenbild und in der MusicXML gleich“', () => {
    const lied = (id, extra = {}) => ({
        id,
        titel: `Lied ${id}`,
        status: 'accepted',
        notentext: `pdf-${id}`,
        notentext_mxml: `mxml-${id}`,
        ...extra,
    });
    const entry = (id, text, extra = {}) => ({
        song_id: String(id),
        strophe_1_notenbild: text,
        notentext_file_id: `pdf-${id}`,
        notentext_seite2_file_id: null,
        exakt_gelesen: true,
        ...extra,
    });
    const score = (words) => ({
        key: 0,
        times: new Set(),
        pitches: new Map(),
        otherClefs: [],
        words,
    });
    const run = (lieder, entries, scores) => {
        const notenbildText = { bySongId: new Map(entries.map((e) => [e.song_id, e])) };
        const musicxml = { scores, done: scores.size, total: scores.size };
        const results = runChecks(lieder, [], { musicxml, notenbildText });
        return {
            text: results.find((c) => c.id === 'notentext-mxml-liedtext'),
            hinweise: results.find((c) => c.id === 'notentext-mxml-abgleich-hinweise'),
        };
    };

    it('meldet ein nur im Notenbild korrigiertes Wort', () => {
        const scores = new Map([
            [1, { fileId: 'mxml-1', score: score(['O', 'komm', 'herein']) }],
            [2, { fileId: 'mxml-2', score: score(['Halleluja']) }],
        ]);
        const { text } = run(
            [lied(1), lied(2)],
            [entry(1, 'Oh komm her - ein'), entry(2, 'Hal - le - lu - ja!')],
            scores,
        );
        expect(text.status).toBe('warning');
        expect(text.items.map((i) => [i.id, i.detail])).toEqual([
            [1, 'nur im Notenbild: „Oh“ · nur in MusicXML: „O“'],
        ]);
    });

    it('prüft nur exakt gelesenen Text der aktuellen Noten-PDF', () => {
        const scores = new Map([
            [1, { fileId: 'mxml-1', score: score(['anders']) }],
            [2, { fileId: 'mxml-2', score: score(['anders']) }],
        ]);
        const { text, hinweise } = run(
            [lied(1, { notentext: 'pdf-neu' }), lied(2)],
            [entry(1, 'Text'), entry(2, 'Text', { exakt_gelesen: false })],
            scores,
        );
        expect(text.status).toBe('ok');
        expect(hinweise.items.map((i) => i.detail)).toEqual([
            'Kein aktueller Notensatz-Fingerabdruck – nicht geprüft · Liedtext nicht geprüft: Text unter den Noten fehlt oder stammt aus einer älteren Noten-PDF',
            'Kein aktueller Notensatz-Fingerabdruck – nicht geprüft · Liedtext nicht geprüft: Text unter den Noten nur per OCR gelesen',
        ]);
    });
});

describe('Check „Titel stimmt mit dem Anfang der 1. Strophe überein“ (Issue #121)', () => {
    const run = (lieder) => runChecks(lieder).find((c) => c.id === 'lied-titel-erste-strophe');
    const lied = (id, titel, strophe) => ({
        id,
        titel,
        status: 'accepted',
        text: { strophenEinzeln: [{ strophe }] },
    });

    it('überspringt die „Refrain“-Zeile am Strophenanfang', () => {
        const r = run([
            lied(1, 'Herr, rede du zu uns', 'Refrain\nHerr, rede du zu uns.\nLass Herz …'),
            lied(2, 'Komm, Heilger Geist', 'Refrain\n|: Komm, Heilger Geist, mit Kraft :|'),
        ]);
        expect(r.items).toEqual([]);
    });

    it('ignoriert den Originaltitel in Klammern', () => {
        const r = run([
            lied(1, 'Ich bin in guten Händen (In guten Händen)', 'Ich bin in guten Händen. Mein …'),
        ]);
        expect(r.items).toEqual([]);
    });

    it('akzeptiert bei „Deutsch / Englisch“ jeden der beiden Teile', () => {
        const r = run([
            lied(1, 'Lobe den Herren / Praise to the Lord', 'Praise to the Lord, the Almighty'),
            lied(2, 'Lobsingt, ihr Völker / Laudate omnes gentes', 'Lobsingt, ihr Völker alle'),
            lied(3, 'Eins / We are One (They’ll Know)', 'We are one in the Spirit'),
        ]);
        expect(r.items).toEqual([]);
    });

    it('meldet weiterhin echte Abweichungen', () => {
        const r = run([
            lied(1, 'Lobe den Herren / Praise to the Lord', 'Refrain\nGanz anderer Anfang'),
            lied(2, 'Richtiger Titel (Original)', 'Original'),
        ]);
        expect(r.items.map((i) => i.id)).toEqual([1, 2]);
    });
});

describe('Check „Liedfassungen tragen dieselben Kategorien“ (Issue #124)', () => {
    const run = (lieder) => runChecks(lieder).find((c) => c.id === 'liedfassung-kategorien');
    const kat = (id, name) => ({ kategorie_id: id, kategorie_name: { id, name } });
    const LOB = kat(1, 'Loblied');
    const TROST = kat(2, 'Trost');
    const SPRACHE = kat(99, 'Andere Sprache');
    const deutsch = (kategories) => ({
        id: 1,
        titel: 'Großer Gott',
        liednummer2026: '12',
        status: 'accepted',
        kategories,
    });
    const englisch = (kategories, extra = {}) => ({
        id: 2,
        titel: 'Holy God',
        liednummer2026: '12',
        status: 'accepted',
        deutscheLiedfassung: 1,
        kategories,
        ...extra,
    });

    it('ok bei gleichen Kategorien, „Andere Sprache“ wird ignoriert', () => {
        const r = run([deutsch([LOB, TROST]), englisch([TROST, LOB, SPRACHE])]);
        expect(r.status).toBe('ok');
        expect(r.items).toEqual([]);
    });

    it('meldet Kategorien, die nur an einer der beiden Fassungen stehen', () => {
        const r = run([deutsch([LOB, TROST]), englisch([LOB, SPRACHE, kat(3, 'Abendlied')])]);
        expect(r.status).toBe('warning');
        expect(r.items).toHaveLength(1);
        expect(r.items[0].id).toBe(2);
        expect(r.items[0].detail).toBe(
            'Kategorien ≠ „Großer Gott“ (Nr. 12) – nur hier: Abendlied; nur deutsch: Trost',
        );
    });

    it('meldet fehlende Kategorien auch, wenn die Fassung gar keine hat', () => {
        const r = run([deutsch([LOB]), englisch(undefined)]);
        expect(r.items.map((i) => i.detail)).toEqual([
            'Kategorien ≠ „Großer Gott“ (Nr. 12) – nur deutsch: Loblied',
        ]);
    });

    it('ignoriert nicht genommene Fassungen und Lieder ohne deutsche Fassung', () => {
        const r = run([
            deutsch([LOB]),
            englisch([TROST], { status: 'draft' }),
            { id: 3, titel: 'Ohne Bezug', status: 'accepted', kategories: [TROST] },
        ]);
        expect(r.status).toBe('ok');
    });

    it('akzeptiert die Referenz als Objekt', () => {
        const r = run([deutsch([LOB]), englisch([TROST], { deutscheLiedfassung: { id: 1 } })]);
        expect(r.count).toBe(1);
    });
});

describe('Check „Lieder einer Melodie stehen in derselben Tonart“', () => {
    const run = (lieder) => runChecks(lieder).find((c) => c.id === 'melodie-tonart');
    const FLAT = 0xe260;
    const SHARP = 0xe262;
    // Ein System 40–55.2 pt: Violinschlüssel, Vorzeichen, zwei Notenköpfe.
    const fingerprint = (file, zeichen) => {
        const codes = [0xe050, ...zeichen, 0xe0a4, 0xe0a4];
        return {
            v: 1,
            file,
            pages: [
                {
                    seq: codes.map((c) => String.fromCodePoint(c)).join(''),
                    x: codes.map((_, i) => (i < codes.length - 2 ? 10 + i * 5 : 60 + i * 10)),
                    y: codes.map(() => 47),
                    staves: [[40, 55.2]],
                },
            ],
        };
    };
    const melodie = {
        id: 1101,
        choralbuchNummer: 186,
        titel: 'Ja, heilig wird ein solches Wandern',
    };
    const lied = (id, nr, zeichen, extra = {}) => ({
        id,
        titel: `Lied ${nr}`,
        liednummer2026: String(nr),
        status: 'accepted',
        melodieId: melodie.id,
        melodie,
        notentext: `pdf-${id}`,
        notentext_fingerprint: fingerprint(`pdf-${id}`, zeichen),
        ...extra,
    });

    it('ok, wenn alle Lieder einer Melodie dieselbe Tonart haben', () => {
        const r = run([lied(1, 301, [SHARP, SHARP]), lied(2, 497, [SHARP, SHARP])]);
        expect(r.status).toBe('ok');
        expect(r.items).toEqual([]);
    });

    it('meldet alle Lieder einer Melodie mit unterschiedlicher Tonart (Melodie 186)', () => {
        const r = run([
            lied(1, 301, [SHARP, SHARP]),
            lied(2, 203, [FLAT]),
            lied(3, 497, [SHARP, SHARP]),
            // Andere Melodie, nur ein Lied: zählt nicht.
            { ...lied(4, 12, []), melodieId: 7, melodie: { id: 7, choralbuchNummer: 7 } },
        ]);
        expect(r.status).toBe('warning');
        expect(r.items.map((i) => [i.nummer, i.detail])).toEqual([
            [
                '203',
                'Melodie 186 „Ja, heilig wird ein solches Wandern“: hier F-Dur / d-Moll (1 ♭) – anders bei Lied 301, 497: D-Dur / h-Moll (2 ♯)',
            ],
            [
                '301',
                'Melodie 186 „Ja, heilig wird ein solches Wandern“: hier D-Dur / h-Moll (2 ♯) – anders bei Lied 203: F-Dur / d-Moll (1 ♭)',
            ],
            [
                '497',
                'Melodie 186 „Ja, heilig wird ein solches Wandern“: hier D-Dur / h-Moll (2 ♯) – anders bei Lied 203: F-Dur / d-Moll (1 ♭)',
            ],
        ]);
    });

    it('meldet Lieder mit veraltetem Fingerabdruck als nicht prüfbar', () => {
        const r = run([
            lied(1, 301, [SHARP, SHARP]),
            lied(2, 497, [SHARP, SHARP], { notentext: 'neue-pdf' }),
        ]);
        expect(r.status).toBe('info');
        expect(r.items.map((i) => i.detail)).toEqual([
            'Melodie 186 „Ja, heilig wird ein solches Wandern“: Tonart nicht prüfbar – Notensatz-Fingerabdruck fehlt oder ist veraltet',
        ]);
    });
});

describe('Footer: Großschreibung nach Doppelpunkt', () => {
    it('findet kleine Wortanfänge, lässt Zahlen und Großschreibung durch', () => {
        expect(
            kleinNachDoppelpunkt(
                'Text: Unbekannt\nMelodie: aus dem Libanon\nMusik © Verlag: bei X',
            ).map((f) => f.wort),
        ).toEqual(['aus', 'bei']);
        expect(kleinNachDoppelpunkt('Melodie: 1751 bei John Francis Wade')).toEqual([]);
        expect(kleinNachDoppelpunkt('Text: „überliefert“')[0].wort).toBe('überliefert“');
    });

    it('meldet genommene Lieder samt Quelle (Autorenfeld)', () => {
        const r = runChecks([
            {
                id: 1,
                status: 'accepted',
                liednummer2026: '154',
                titel: 'Erschein, du Heilger Geist',
                text: { authors: [{ autor_id: 5, vorname: 'Dieter', nachname: 'Trautwein' }] },
                melodie: { authors: [{ autor_id: 230, nachname: 'aus dem Libanon' }] },
            },
            {
                id: 2,
                status: 'accepted',
                liednummer2026: '1',
                text: { authors: [{ autor_id: 6, nachname: 'Unbekannt' }] },
                melodie: { authors: [{ autor_id: 7, autorPrefix: 'Um', nachname: '1770' }] },
            },
        ]).find((c) => c.id === 'footer-gross-nach-doppelpunkt');
        expect(r.status).toBe('warning');
        expect(r.items.map((i) => i.detail)).toEqual([
            '„Melodie: aus dem Libanon“ – „aus“ klein · Quelle: Nachname von Melodieautor #230 „aus dem Libanon“',
        ]);
    });
});

describe('Footer: Übersetzungs-Schema', () => {
    const OK = [
        'Text: Henry Francis Lyte (1793–1847) „Abide with me“',
        'Dt. Text: Theodor Werner (1892–1973) © Lutherischer Weltbund, Genf',
        'Melodie: William Henry Monk (1823–1889)',
    ].join('\n');

    it('akzeptiert das Schema (Dt. und Engl.) und Footer ohne Übersetzung', () => {
        expect(uebersetzungsSchemaProbleme(OK)).toEqual([]);
        expect(uebersetzungsSchemaProbleme(OK.replace('Dt. Text', 'Engl. Text'))).toEqual([]);
        expect(uebersetzungsSchemaProbleme('Text: A (1900)\nMelodie: B (1800)')).toEqual([]);
    });

    it('meldet abweichende Bezeichnung', () => {
        expect(uebersetzungsSchemaProbleme(OK.replace('Dt. Text', 'Deutscher Text'))).toEqual([
            'Bezeichnung „Deutscher Text:“ statt „Dt. Text:“ bzw. „Engl. Text:“: „Deutscher Text: Theodor Werner (1892–1973) © Lutherischer Weltbund, Genf“',
        ]);
    });

    it('meldet „Dt. Text:“ mitten in der Text-Zeile', () => {
        const p = uebersetzungsSchemaProbleme(
            'Text: Henry Francis Lyte (1793–1847) „Abide with me“ Dt. Text: Theodor Werner (1892–1973)',
        );
        expect(p).toHaveLength(1);
        expect(p[0]).toMatch(/^„Dt. Text:“ steht nicht am Zeilenanfang/);
    });

    it('meldet fehlenden Originaltitel, Titel in der Übersetzungs-Zeile und fehlende Lebensdaten', () => {
        const p = uebersetzungsSchemaProbleme(
            'Text: Henry Francis Lyte (1793–1847)\nDt. Text: Theodor Werner „Bleib bei mir“',
        );
        expect(p).toEqual([
            'Originaltitel „…“ fehlt am Ende der Text-Zeile: „Text: Henry Francis Lyte (1793–1847)“',
            'Titel in der Übersetzungs-Zeile – der Originaltitel gehört in die Text-Zeile: „Dt. Text: Theodor Werner „Bleib bei mir““',
            'Lebensdaten des Übersetzers fehlen: „Dt. Text: Theodor Werner „Bleib bei mir““',
        ]);
    });

    it('meldet eine Übersetzungs-Zeile, die nicht auf die Text-Zeile folgt', () => {
        expect(
            uebersetzungsSchemaProbleme('Melodie: X (1900)\nDt. Text: Theodor Werner (1892–1973)'),
        ).toEqual(['„Dt. Text:“-Zeile folgt nicht direkt auf die „Text:“-Zeile']);
    });

    it('erkennt Übersetzungen außerhalb des Schemas, aber kein deutsches Gedicht', () => {
        expect(
            uebersetzungAusserhalbSchema(
                'Text: Friedrich Heinrich Ranke (1798–1876) nach dem lateinischen „Adeste fideles“',
            ),
        ).toMatch(/lateinischen/);
        expect(
            uebersetzungAusserhalbSchema(
                'Text: Leitmeritz 1844 nach dem tschechischen Weihnachtslied „Narodil se Kristus pán“',
            ),
        ).toMatch(/tschechischen/);
        expect(
            uebersetzungAusserhalbSchema(
                'Text: Dietrich Bonhoeffer (1906–1945) nach dem Gedicht „Von guten Mächten wunderbar geborgen“',
            ),
        ).toBeNull();
        expect(uebersetzungAusserhalbSchema(OK)).toBeNull();
    });
});
