// Inhaltsverzeichnis-Kategorien (Issue #53): die reduzierten Kategorien des
// gedruckten Inhaltsverzeichnisses. Das Mapping steht im Feld
// `kategorieInhaltsverzeichnis.kategorien`: jede bestehende Kategorie ist genau
// einer Inhaltsverzeichnis-Kategorie zugeordnet, eine Inhaltsverzeichnis-
// Kategorie kann mehrere bestehende Kategorien bündeln. Kategorien ohne
// Zuordnung fließen nicht ins Inhaltsverzeichnis ein.
//
// Genutzt vom Inhaltsverzeichnis-Export (was in den Satz geht) und vom Druck-
// Check des Inhaltsverzeichnisses (was im Satz stehen muss) – beide müssen
// dieselbe Gruppierung sehen.

// Extrahiert die Kategorie-ID aus einem Eintrag des Mapping-Feldes. Robust
// gegenüber der konkreten Directus-Beziehungsform: O2M liefert die
// Kategorie-Objekte direkt (`id`), M2M die Junction-Zeilen (`kategorie_id`/
// `kategorie`); rohe Zahlen/Strings werden ebenfalls akzeptiert.
export function kategorieIdFromMapping(entry) {
    if (entry == null) return null;
    if (typeof entry === 'number') return entry;
    if (typeof entry === 'string') {
        const n = parseInt(entry, 10);
        return Number.isNaN(n) ? null : n;
    }
    if (typeof entry === 'object') {
        if (entry.kategorie_id != null) return kategorieIdFromMapping(entry.kategorie_id);
        if (entry.kategorie != null) return kategorieIdFromMapping(entry.kategorie);
        if (entry.id != null) return kategorieIdFromMapping(entry.id);
    }
    return null;
}

// Kategorie-IDs eines Liedes aus seinen Verknüpfungen (`kategories`: Array von
// { kategorie_id, kategorie_name: { id, name } } oder der Platzhalter 'Keine').
export function kategorieIdsOfLied(lied) {
    const list = Array.isArray(lied?.kategories) ? lied.kategories : [];
    const ids = list
        .map((k) => (k?.kategorie_id != null ? k.kategorie_id : k?.kategorie_name?.id))
        .filter((id) => id != null);
    return [...new Set(ids)];
}

// Lieder nach Inhaltsverzeichnis-Kategorie gruppieren, sortiert nach dem Feld
// `sortierung` (aufsteigend; ohne Sortierung ans Ende, dann nach Name). Ein
// Lied erscheint unter jeder Inhaltsverzeichnis-Kategorie, in die (mind.) eine
// seiner Kategorien fällt. Rückgabe: { groups: [{ toc, kategorie, sortierung,
// songs }], unmapped: [song] } – die Reihenfolge der Lieder je Gruppe bleibt
// die Eingabereihenfolge (sortiert wird beim Aufrufer).
export function groupByTocKategorie(songs, tocs, idsOf = kategorieIdsOfLied) {
    const byKatId = {};
    for (const toc of tocs || []) {
        const kats = Array.isArray(toc?.kategorien) ? toc.kategorien : [];
        for (const entry of kats) {
            const katId = kategorieIdFromMapping(entry);
            if (katId != null) byKatId[katId] = toc;
        }
    }

    const groups = new Map();
    const unmapped = [];
    for (const s of songs) {
        const hits = new Map();
        for (const katId of idsOf(s)) {
            const toc = byKatId[katId];
            if (toc) hits.set(toc.id, toc);
        }
        if (!hits.size) {
            unmapped.push(s);
            continue;
        }
        for (const toc of hits.values()) {
            if (!groups.has(toc.id)) {
                groups.set(toc.id, {
                    toc,
                    kategorie: toc.name || `#${toc.id}`,
                    sortierung: toc.sortierung ?? null,
                    songs: [],
                });
            }
            groups.get(toc.id).songs.push(s);
        }
    }

    const sorted = [...groups.values()].sort((a, b) => {
        const sa = a.sortierung;
        const sb = b.sortierung;
        if (sa != null && sb != null && sa !== sb) return sa - sb;
        if (sa == null && sb != null) return 1;
        if (sb == null && sa != null) return -1;
        return a.kategorie.localeCompare(b.kategorie, 'de', { sensitivity: 'base' });
    });
    return { groups: sorted, unmapped };
}
