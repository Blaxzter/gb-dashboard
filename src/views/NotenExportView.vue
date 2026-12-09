<script setup>
import { ref, computed, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import axios from '@/assets/js/axiossConfig';
import { useAppStore } from '@/store/app.js';
import { useUserStore } from '@/store/user.js';
import { jsPDF } from 'jspdf';
import 'svg2pdf.js';
import JSZip from 'jszip';
import { formatAuthors, buildFooter } from '@/assets/js/authorFormat';
import { isGenommen } from '@/assets/js/gesangbuchChecks';
import { formatStrophenForExport, strophenListeForExport } from '@/assets/js/utils';
import GesangbuchLiedComponent from '@/components/SongRelated/GesangbuchLiedComponent.vue';

const store = useAppStore();
const userStore = useUserStore();
const route = useRoute();
const router = useRouter();

const search = ref('');
const filter_status = ref('set'); // 'set' | 'empty' | 'all'
const hide_already_exported = ref(false);
// „Bewertet und genommen" = status === 'accepted' (Issue #49). Ersetzt den
// früheren Filter nach der Kleiner-Kreis-Bewertung „Rein".
const only_accepted = ref(true);
const trim_whitespace = ref(false);
const trim_padding = ref(8);
// Export-Art: 'zip' = Notenbilder (PDF) + CSV mit Dateipfaden wie bisher,
// 'csv' = nur eine CSV des Gesamtbuchs mit einer Spalte pro Strophe (inkl.
// Strophe 1), ohne Notenbilder und ohne Dateipfade (für Jethros Satz-Skript,
// 2026-12-09). Im CSV-Modus sind auch Lieder ohne
// Notentext exportierbar.
const export_mode = ref('zip');
const csv_only = computed(() => export_mode.value === 'csv');

function isExportable(lied) {
    return csv_only.value || !!lied?.notentext;
}

const exporting = ref(false);
const progress = ref({ done: 0, total: 0, current: '' });
const error_msg = ref('');
const snackbar = ref(false);
const snackbar_message = ref('');

// Lied-Detail-Dialog: Klick auf "Detail" öffnet das Lied direkt in dieser View.
// Die URL wird dabei auf /notentext-export/:id angepasst, damit ein geöffnetes
// Lied verlinkbar ist und beim Neuladen wieder geöffnet wird.
const detail_dialog = ref(false);
const detail_song = ref(null);

function openDetail(lied) {
    if (!lied) return;
    detail_song.value = lied;
    detail_dialog.value = true;
    if (String(route.params.id) !== String(lied.id)) {
        router.replace({ name: 'NotentextExport', params: { id: String(lied.id) } });
    }
    if (lied.gesangbuch_titel) document.title = lied.gesangbuch_titel;
}

function switchDetailSong(song) {
    if (!song) return;
    openDetail(song);
}

// Lied aus der URL (z. B. nach Reload oder per geteiltem Link) öffnen, sobald
// die Lieder geladen sind.
function openDetailFromRoute() {
    const id = route.params.id;
    if (id == null || id === '' || detail_song.value) return;
    const lied = all_lieder.value.find((l) => l.id === parseInt(id, 10));
    if (lied) openDetail(lied);
}

// Beim Schließen des Dialogs die URL wieder auf /notentext-export zurücksetzen.
watch(detail_dialog, (is_open) => {
    if (is_open) return;
    detail_song.value = null;
    if (route.params.id != null) router.replace({ name: 'NotentextExport' });
    document.title = 'Gesangbuch 2026';
});

onMounted(() => {
    // Export-Log (Issue #22) frisch laden. Es liegt serverseitig (geteilte
    // Collection), wird in dieser View aber pro Nutzer gefiltert: angezeigt werden
    // nur die eigenen Exporte (user_created == aktueller Nutzer).
    store.loadExportLog();
    openDetailFromRoute();
});

watch(() => store.gesangbuchlieder, openDetailFromRoute);

// --- Export-Historie & Änderungs-Erkennung (Issue #22) ---------------------
// Die Historie kommt jetzt aus der Directus-Collection export_log (kein
// localStorage mehr). Veraltet = Inhalt wurde NACH dem letzten Export geändert.

// Zeitstempel einer Export-Log-Zeile defensiv auslesen (Directus-Default heißt
// data_created; Fallbacks für abweichende Schema-Benennung).
function exportLogTimestamp(entry) {
    return entry?.data_created || entry?.date_created || entry?.exportiert_am || null;
}

// true, wenn Zeitpunkt a strikt nach b liegt (robust über Formatgrenzen hinweg).
function isAfter(a, b) {
    const ta = Date.parse(a);
    const tb = Date.parse(b);
    if (Number.isNaN(ta) || Number.isNaN(tb)) return false;
    return ta > tb;
}

// Erstellenden Nutzer einer Export-Log-Zeile auslesen. Directus liefert
// user_created je nach Abfrage als UUID-String oder als aufgelöstes Objekt.
function exportLogUserId(entry) {
    const u = entry?.user_created;
    if (u && typeof u === 'object') return u.id ?? null;
    return u ?? null;
}

const current_user_id = computed(() => userStore.user_id);

// Pro Nutzer gefiltertes Export-Log: Grundlage für Historie, „bereits
// exportiert"-Markierung und die „seit Export geändert"-Erkennung – alles bezieht
// sich auf die eigenen Exporte. Ist die eigene Directus-ID (noch) nicht bekannt
// (fetchMe nicht gelaufen), wird nicht gefiltert (alles zeigen statt nichts).
const my_export_log = computed(() => {
    const me = current_user_id.value;
    const rows = store.export_log || [];
    if (!me) return rows;
    return rows.filter((entry) => exportLogUserId(entry) === me);
});

// Pro Lied-ID der späteste Export-Zeitpunkt über die eigenen Log-Zeilen – inkl.
// des damals gespeicherten Footer-Snapshots (footer_snapshot[id]). Der Snapshot
// ist die Grundlage der Footer-Änderungserkennung; Alt-Exporte ohne Snapshot
// liefern hier null.
const last_export_by_id = computed(() => {
    const map = new Map();
    my_export_log.value.forEach((entry) => {
        const ts = exportLogTimestamp(entry);
        if (!ts) return;
        const snapshot = entry.footer_snapshot || null;
        (entry.gesangbuchlied_ids || []).forEach((id) => {
            const prev = map.get(id);
            if (!prev || isAfter(ts, prev.ts)) {
                map.set(id, { ts, footer: snapshot ? snapshot[id] ?? null : null });
            }
        });
    });
    return map;
});

const previously_exported_ids = computed(() => {
    const set = new Set();
    my_export_log.value.forEach((entry) =>
        (entry.gesangbuchlied_ids || []).forEach((id) => set.add(id)),
    );
    return set;
});

function lastExportOf(lied) {
    return last_export_by_id.value.get(lied.id)?.ts || null;
}

// Gedruckter Footer, wie er beim letzten Export gespeichert wurde. null, wenn das
// Lied nie exportiert wurde ODER der letzte Export noch keinen Snapshot enthielt
// (Alt-Export) – in beiden Fällen ist „geändert?" nicht entscheidbar.
function lastExportFooterOf(lied) {
    const entry = last_export_by_id.value.get(lied.id);
    return entry ? entry.footer : null;
}

// Zeitpunkt der letzten Noten-Änderung: explizites Feld, sonst Upload-Datum der
// PDF-Notenbild-Datei (Fallback).
function notesChangedAt(lied) {
    return lied.notentext_uploaded_at || lied.notentext_file?.uploaded_on || null;
}

function textChangedAt(lied) {
    return lied.text?.text_changed_at || null;
}

// Veraltet nur, wenn es einen vorherigen Export gibt UND der Inhalt danach
// geändert wurde. Lieder ohne vorherigen Export gelten als "neu", nicht veraltet.
function notesStale(lied) {
    const le = lastExportOf(lied);
    const ca = notesChangedAt(lied);
    return !!le && !!ca && isAfter(ca, le);
}

function textStale(lied) {
    const le = lastExportOf(lied);
    const ca = textChangedAt(lied);
    return !!le && !!ca && isAfter(ca, le);
}

// Der gedruckte Footer (das ganze Paket: Text-/Melodie-Autoren + alle Copyrights
// inkl. der „Text und Melodie:"-Zusammenfassung). Genau dieser String wird beim
// Export als Snapshot mitgeschrieben und später erneut erzeugt und verglichen. So
// werden alle footer-relevanten Änderungen erkannt – hinzugefügte/entfernte UND
// bearbeitete Autoren (Name, Jahre, Praefix/Suffix, Ursprungsautor, Reihenfolge)
// sowie geänderte Copyrights – im Gegensatz zu einem reinen Zeitstempel-Vergleich,
// der Junction-Änderungen (Autor hinzu/entfernt) und No-Op-Saves nicht abbildet.
function footerSnapshotOf(lied) {
    return buildFooter(lied);
}

// Footer veraltet, wenn der aktuelle Footer-String vom Stand beim letzten Export
// abweicht. Ohne vorherigen Export oder ohne gespeicherten Snapshot (Alt-Export)
// gilt der Stand als unbekannt und löst bewusst KEINE Warnung aus.
function footerStale(lied) {
    if (!lastExportOf(lied)) return false;
    const snap = lastExportFooterOf(lied);
    if (snap == null) return false;
    return snap !== footerSnapshotOf(lied);
}

// Eigene Export-Historie als absteigend sortierte Anzeige-Liste. Ein Eintrag gilt
// als „überholt", wenn ALLE seine Lieder in einem neueren Export erneut exportiert
// wurden – er trägt dann nichts mehr zum aktuellen Export-Stand bei und wird in der
// UI ausgegraut/verschlankt.
const history = computed(() => {
    const sorted = [...my_export_log.value].sort(
        (a, b) =>
            (Date.parse(exportLogTimestamp(b)) || 0) - (Date.parse(exportLogTimestamp(a)) || 0),
    );
    const supersededIds = new Set(); // von neueren Exporten bereits abgedeckte Lied-IDs
    return sorted.map((entry) => {
        const ids = entry.gesangbuchlied_ids || [];
        const obsolete = ids.length > 0 && ids.every((id) => supersededIds.has(id));
        ids.forEach((id) => supersededIds.add(id));
        return {
            id: entry.id,
            timestamp: exportLogTimestamp(entry),
            songCount: entry.anzahl ?? (ids.length || 0),
            filter: entry.filter || null,
            user: exportLogUserId(entry),
            rangeText: exportRangeText(ids),
            obsolete,
        };
    });
});

const all_lieder = computed(() => store.gesangbuchlieder);

const filtered_lieder = computed(() => {
    const q = search.value.trim().toLowerCase();
    return all_lieder.value
        .filter((lied) => {
            const has = !!lied.notentext;
            if (filter_status.value === 'set' && !has) return false;
            if (filter_status.value === 'empty' && has) return false;
            if (only_accepted.value && !isGenommen(lied)) return false;
            if (hide_already_exported.value && previously_exported_ids.value.has(lied.id))
                return false;
            if (q) {
                const hay = `${lied.titel || ''} ${lied.liednummer2000 || ''} ${
                    resolved2026(lied) || ''
                }`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        })
        .sort((a, b) => {
            const an = liednummerOf(a) || 99999;
            const bn = liednummerOf(b) || 99999;
            if (an !== bn) return an - bn;
            return (a.titel || '').localeCompare(b.titel || '');
        });
});

// Kennzahlen beziehen sich immer auf die „Bewertet und genommen"-Lieder
// (status === 'accepted') – unabhängig vom „Nur Bewertet und genommen"-Schalter
// (Issue #49). Interessant ist, wie viele davon schon einen Notentext haben und
// wie viele noch fehlen.
const stats = computed(() => {
    const accepted = all_lieder.value.filter((l) => isGenommen(l));
    const total = accepted.length;
    const with_notentext = accepted.filter((l) => !!l.notentext).length;
    const without = total - with_notentext;
    return { total, with_notentext, without };
});

const exportable_count = computed(() => filtered_lieder.value.filter(isExportable).length);

const selected_ids = ref(new Set());
const last_clicked_id = ref(null);

const exportable_filtered_ids = computed(() =>
    filtered_lieder.value.filter(isExportable).map((l) => l.id),
);

const selected_count = computed(
    () => exportable_filtered_ids.value.filter((id) => selected_ids.value.has(id)).length,
);

const all_filtered_selected = computed(
    () =>
        exportable_filtered_ids.value.length > 0 &&
        selected_count.value === exportable_filtered_ids.value.length,
);

const some_filtered_selected = computed(
    () => selected_count.value > 0 && !all_filtered_selected.value,
);

// Issue #19: Ein Lied "braucht noch ein PDF", wenn sein Notenbild (oder die
// 2. Seite) noch als SVG statt als PDF hinterlegt ist. Der Export backt solche
// SVGs zwar noch (Übergang), aber sie sollten als PDF neu hochgeladen werden.
function isPdfFile(file) {
    return file?.type === 'application/pdf';
}

function notentextNeedsPdf(lied) {
    if (!lied?.notentext) return false;
    if (!isPdfFile(lied.notentext_file)) return true;
    if (lied.notentext_seite2 && !isPdfFile(lied.notentext_seite2_file)) return true;
    return false;
}

// Ausgewählte Lieder, deren Notenbild noch nicht (vollständig) als PDF vorliegt.
const selected_without_pdf = computed(() =>
    filtered_lieder.value.filter(
        (l) => l.notentext && selected_ids.value.has(l.id) && notentextNeedsPdf(l),
    ),
);

// Ausgewählte, exportierbare Lieder, die seit dem letzten Export geändert wurden
// (Issue #22). Grundlage für die Summary-Warnung über der Tabelle.
const selected_stale = computed(() =>
    filtered_lieder.value.filter(
        (l) =>
            l.notentext &&
            selected_ids.value.has(l.id) &&
            (notesStale(l) || textStale(l) || footerStale(l)),
    ),
);
const selected_stale_notes = computed(
    () => selected_stale.value.filter((l) => notesStale(l)).length,
);
const selected_stale_text = computed(() => selected_stale.value.filter((l) => textStale(l)).length);
const selected_stale_footer = computed(
    () => selected_stale.value.filter((l) => footerStale(l)).length,
);
// Aufklappbare Detailliste der veränderten Lieder unter der Summary-Warnung.
const stale_details_open = ref(false);

// --- Issue #33: Lücken-Warnung im Download-Bereich -------------------------
// Janosch lädt zusammenhängende Liedblöcke herunter, um sie zu setzen. Fehlt
// mitten im Bereich eine aufsteigende Liednummer (z. B. weil das Lied noch
// keinen Notentext hat und damit nicht exportierbar ist), soll die UI früh
// warnen – sonst beginnt er mit einem unvollständigen Bereich.

// id -> eigene liednummer2026 (Nachschlag für die Auflösung über die deutsche
// Liedfassung, identisch zur Map im Export).
const liednummer2026_by_id = computed(() => {
    const map = {};
    for (const l of all_lieder.value) {
        if (l && l.id != null && l.liednummer2026) map[l.id] = l.liednummer2026;
    }
    return map;
});

// Schnellzugriff Lied per ID – u. a. für die Bereichs-Anzeige in der Historie.
const lied_by_id = computed(() => {
    const map = new Map();
    for (const l of all_lieder.value) {
        if (l && l.id != null) map.set(l.id, l);
    }
    return map;
});

// 2026er Liednummer wie beim Export auflösen: eigene Nummer, sonst die der
// deutschen Liedfassung (deutscheLiedfassung). liednummer2000 ist Legacy und
// wird bewusst NICHT als Liednummer herangezogen – Lieder ohne 2026-Nummer
// haben schlicht (noch) keine Nummer (Issue #33).
function resolved2026(lied) {
    return resolveLiednummer2026(lied, liednummer2026_by_id.value);
}

// Anzeige-Nummer (String, '–' wenn keine) bzw. Sortier-/Lücken-Nummer (Integer,
// NaN wenn keine). Beide ausschließlich auf Basis der 2026-Nummer.
function displayNummer(lied) {
    return resolved2026(lied) || '–';
}
function liednummerOf(lied) {
    return parseInt(resolved2026(lied), 10);
}

// Exportierte Lied-IDs zu zusammenhängenden Liednummer-Bereichen verdichten
// (z. B. „3–14, 20, 33–40"). IDs ohne auflösbare 2026-Nummer (oder nicht mehr
// vorhandene Lieder) werden separat als „ohne Nr." gezählt.
function songRanges(ids) {
    const byId = lied_by_id.value;
    const nums = [];
    let unnumbered = 0;
    for (const id of ids || []) {
        const lied = byId.get(id);
        const n = lied ? liednummerOf(lied) : NaN;
        if (Number.isFinite(n)) nums.push(n);
        else unnumbered += 1;
    }
    const sorted = [...new Set(nums)].sort((a, b) => a - b);
    const segments = [];
    let start = null;
    let prev = null;
    for (const n of sorted) {
        if (start === null) {
            start = prev = n;
        } else if (n === prev + 1) {
            prev = n;
        } else {
            segments.push(start === prev ? `${start}` : `${start}–${prev}`);
            start = prev = n;
        }
    }
    if (start !== null) segments.push(start === prev ? `${start}` : `${start}–${prev}`);
    return { segments, unnumbered };
}

// Anzeige-String der exportierten Bereiche für eine Historien-Zeile.
function exportRangeText(ids) {
    const { segments, unnumbered } = songRanges(ids);
    const parts = [];
    if (segments.length) parts.push('Nr. ' + segments.join(', '));
    if (unnumbered) parts.push(`${unnumbered} ohne Nr.`);
    return parts.join(' · ');
}

// Die Lieder, die tatsächlich exportiert/heruntergeladen werden (im Filter, mit
// Notentext und ausgewählt) – identische Auswahl wie in runExport().
const export_candidates = computed(() =>
    filtered_lieder.value.filter((l) => isExportable(l) && selected_ids.value.has(l.id)),
);

// Höchste vergebene Liednummer 2026 über ALLE Lieder (nicht nur die
// exportierbaren). Dient als Obergrenze der Lücken-Anzeige (Issue #48).
const global_max_liednummer = computed(() => {
    let max = NaN;
    for (const lied of all_lieder.value) {
        const n = liednummerOf(lied);
        if (Number.isFinite(n) && (!Number.isFinite(max) || n > max)) max = n;
    }
    return max;
});

// Min/Max-Liednummer des Download-Bereichs (>= 2 Nummern nötig für eine Lücke).
// Die Obergrenze ist bewusst die höchste insgesamt vergebene Liednummer 2026
// (Issue #48) und nicht nur die höchste ausgewählte/exportierbare Nummer – so
// werden auch noch fehlende Lieder oberhalb des Auswahl-Maximums als Lücke
// sichtbar (man sieht besser, welche Liedtitel noch fehlen).
const selection_range = computed(() => {
    const nums = new Set();
    for (const lied of export_candidates.value) {
        const n = liednummerOf(lied);
        if (Number.isFinite(n)) nums.add(n);
    }
    if (nums.size < 2) return null;
    const min = Math.min(...nums);
    const selMax = Math.max(...nums);
    const gmax = global_max_liednummer.value;
    const max = Number.isFinite(gmax) && gmax > selMax ? gmax : selMax;
    return { min, max, nums };
});

function gapReason(lied) {
    if (!lied) return 'keine Liednummer vergeben';
    if (!lied.notentext) return 'ohne Notentext';
    return 'nicht im Download';
}

// Anzeige (Farbe/Icon) je Lücken-Grund.
function reasonMeta(reason) {
    if (reason === 'ohne Notentext') return { color: 'warning', icon: 'mdi-music-note-off' };
    return { color: 'grey', icon: 'mdi-help' };
}

// Farbe/Icon eines Lücken-Segments richtet sich nach dem Hauptgrund
// ("ohne Notentext" hat Vorrang, da das der relevante Handlungsfall ist).
function segMeta(seg) {
    const reason = seg.reasons['ohne Notentext'] ? 'ohne Notentext' : Object.keys(seg.reasons)[0];
    return reasonMeta(reason);
}

// Gründe eines Segments als Text – bei Mehrfach-Lücken mit Anzahl ("6× …").
function gapReasonsText(seg) {
    return Object.entries(seg.reasons)
        .map(([reason, cnt]) => (seg.count === 1 ? reason : `${cnt}× ${reason}`))
        .join(', ');
}

// Tooltip eines Lücken-Chips: bei Einzel-Lücken Titel + Grund (+ Detail-Hinweis),
// bei Bereichen die Gründe-Aufschlüsselung.
function gapTooltip(seg) {
    if (seg.count === 1) {
        const parts = [];
        if (seg.titel) parts.push(seg.titel);
        parts.push(gapReasonsText(seg));
        if (seg.lied) parts.push('Detailansicht öffnen');
        return parts.join(' · ');
    }
    return `Nr. ${seg.from}–${seg.to}: ${gapReasonsText(seg)}`;
}

function onGapChip(seg) {
    if (seg.count === 1 && seg.lied) openDetail(seg.lied);
}

function gapRangeLabel(g) {
    return g.count === 1 ? `Nr. ${g.from}` : `Nr. ${g.from}–${g.to} (${g.count})`;
}

// Erstes Lied je Liednummer – Nachschlagewerk für die Lücken-Berechnung.
const lieder_by_nummer = computed(() => {
    const map = new Map();
    for (const lied of all_lieder.value) {
        const n = liednummerOf(lied);
        if (Number.isFinite(n) && !map.has(n)) map.set(n, lied);
    }
    return map;
});

// Fehlende Liednummern zwischen min und max des Download-Bereichs, zu
// zusammenhängenden Segmenten gebündelt. So wird aus einer großen Lücke (z. B.
// 300 noch nicht gesetzte Lieder) ein Eintrag "Nr. 200–499" statt 300 Zeilen.
// Einzel-Lücken behalten Titel + Lied (für den Detail-Button).
const selection_gaps = computed(() => {
    const range = selection_range.value;
    if (!range) return [];
    const { min, max, nums } = range;

    const byNummer = lieder_by_nummer.value;

    const segments = [];
    let current = null;
    for (let n = min + 1; n < max; n++) {
        if (nums.has(n)) {
            current = null; // Lücke endet an einer ausgewählten Nummer
            continue;
        }
        const lied = byNummer.get(n) || null;
        const reason = gapReason(lied);
        if (current) {
            current.to = n;
            current.count += 1;
            current.reasons[reason] = (current.reasons[reason] || 0) + 1;
            // Titel/Lied nur für Einzel-Lücken anbieten (Detail-Button).
            current.titel = null;
            current.lied = null;
        } else {
            current = {
                from: n,
                to: n,
                count: 1,
                reasons: { [reason]: 1 },
                titel: lied?.titel || null,
                lied,
            };
            segments.push(current);
        }
    }
    return segments;
});

// Gesamtzahl fehlender Liednummern (Summe über alle Segmente).
const gap_total = computed(() => selection_gaps.value.reduce((sum, g) => sum + g.count, 0));

// Detailliste auf eine handhabbare Länge begrenzen.
const GAP_SEGMENT_LIMIT = 50;
const visible_gaps = computed(() => selection_gaps.value.slice(0, GAP_SEGMENT_LIMIT));
const hidden_gap_count = computed(() =>
    Math.max(0, selection_gaps.value.length - GAP_SEGMENT_LIMIT),
);

// Aufklappbare Detailliste der fehlenden Liednummern.
const gap_details_open = ref(false);

// Lücken zwischen direkt aufeinanderfolgenden sichtbaren Tabellenzeilen. Damit
// wird in der Liste selbst sichtbar, wo eine aufsteigende Liednummer
// übersprungen wird (z. B. ein Lied ohne Notentext, das vom Filter ausgeblendet
// ist). Map: lied.id der oberen Zeile -> Lücken-Info für die Markierung darunter.
const row_gaps = computed(() => {
    const rows = filtered_lieder.value;
    const byNummer = lieder_by_nummer.value;
    const map = new Map();
    for (let i = 0; i < rows.length - 1; i++) {
        const a = liednummerOf(rows[i]);
        const b = liednummerOf(rows[i + 1]);
        if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a + 1) continue;
        const reasons = {};
        for (let n = a + 1; n < b; n++) {
            const reason = gapReason(byNummer.get(n) || null);
            reasons[reason] = (reasons[reason] || 0) + 1;
        }
        // Bei einer Einzel-Lücke den Liedtitel mitführen (Issue #35): "Nr. 69
        // fehlt" allein sagt nicht, um welches Lied es geht. Titel/Lied nur für
        // count === 1, da ein Bereich keinen einzelnen Titel hat.
        const singleLied = b - a - 1 === 1 ? byNummer.get(a + 1) || null : null;
        map.set(rows[i].id, {
            from: a + 1,
            to: b - 1,
            count: b - a - 1,
            reasons,
            titel: singleLied?.titel || null,
            lied: singleLied,
        });
    }
    return map;
});

function isSelected(id) {
    return selected_ids.value.has(id);
}

function toggleSelected(id) {
    const next = new Set(selected_ids.value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selected_ids.value = next;
}

function onRowCheckboxClick(id, event) {
    const lied = all_lieder.value.find((l) => l.id === id);
    if (!lied || !isExportable(lied)) return;

    const visibleIds = exportable_filtered_ids.value;

    if (
        event.shiftKey &&
        last_clicked_id.value != null &&
        last_clicked_id.value !== id &&
        visibleIds.includes(last_clicked_id.value)
    ) {
        // Range select between last clicked and current within currently-visible rows.
        // The target state is the inverse of the clicked row's current state.
        const a = visibleIds.indexOf(last_clicked_id.value);
        const b = visibleIds.indexOf(id);
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const targetState = !selected_ids.value.has(id);
        const next = new Set(selected_ids.value);
        for (let i = lo; i <= hi; i++) {
            if (targetState) next.add(visibleIds[i]);
            else next.delete(visibleIds[i]);
        }
        selected_ids.value = next;
        // Avoid the browser's shift-click text selection.
        window.getSelection?.()?.removeAllRanges?.();
    } else {
        toggleSelected(id);
    }
    last_clicked_id.value = id;
}

function toggleSelectAll() {
    const next = new Set(selected_ids.value);
    if (all_filtered_selected.value) {
        exportable_filtered_ids.value.forEach((id) => next.delete(id));
    } else {
        exportable_filtered_ids.value.forEach((id) => next.add(id));
    }
    selected_ids.value = next;
}

let selection_initialized = false;
watch(
    () => all_lieder.value.length,
    () => {
        if (selection_initialized) return;
        const exportable = all_lieder.value.filter((l) => !!l.notentext).map((l) => l.id);
        if (exportable.length === 0) return;
        selected_ids.value = new Set(exportable);
        selection_initialized = true;
    },
    { immediate: true },
);

// Wechsel der Export-Art: Für das Gesamtbuch als CSV auch Lieder ohne Notentext
// zeigen und alle Lieder im Filter auswählen; beim Zurückwechseln den
// Notentext-Filter wiederherstellen, falls er hier umgestellt wurde.
let filter_status_before_csv = null;
watch(export_mode, (mode) => {
    if (mode === 'csv') {
        if (filter_status.value === 'set') {
            filter_status_before_csv = filter_status.value;
            filter_status.value = 'all';
        }
        selected_ids.value = new Set([...selected_ids.value, ...exportable_filtered_ids.value]);
    } else if (filter_status_before_csv) {
        filter_status.value = filter_status_before_csv;
        filter_status_before_csv = null;
    }
});

function safeFilename(s) {
    return (s || 'lied')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\s+/g, '_')
        .slice(0, 80);
}

function csvEscape(value) {
    if (value === null || value === undefined) return '';
    const s = String(value);
    if (/[",\n;]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
}

// CSV im ZIP (Noten-Export): Strophe 1 steht unter den Noten im PDF, daher nur
// die Strophen ab 2 – plus Pfade der mitgelieferten PDFs.
const CSV_HEADERS = [
    'liednummer2026',
    'choralbuchnummer',
    'titel',
    'strophen',
    'text_autoren',
    'melodie_autoren',
    'footer',
    'pdf-path_1',
    'pdf-path_2',
];

// Reine CSV des Gesamtbuchs: erst die festen Spalten, dahinter eine Spalte pro
// Strophe (strophe1 … stropheN, N = meiste Strophen im Export). So stehen die
// variabel vielen Strophen-Spalten am Ende. Keine Dateien, keine Dateipfade.
const CSV_HEADERS_GESAMTBUCH_FEST = [
    'liednummer2026',
    'choralbuchnummer',
    'titel',
    'text_autoren',
    'melodie_autoren',
    'footer',
];

function buildCsv(rows, headers = CSV_HEADERS) {
    const lines = [headers.join(',')];
    rows.forEach((r) => {
        lines.push(headers.map((h) => csvEscape(r[h])).join(','));
    });
    return '﻿' + lines.join('\n');
}

// Lied-Metadaten einer CSV-Zeile – gemeinsam für ZIP- und reinen CSV-Export.
function liedCsvRow(lied) {
    return {
        liednummer2026: padLiednummer2026(resolved2026(lied)),
        choralbuchnummer: lied.melodie?.choralbuchNummer || '',
        titel: lied.titel || '',
        strophen: formatStrophenForExport(lied.text?.strophenEinzeln),
        text_autoren: formatAuthors(lied.text?.authors, lied.text?.copyright),
        melodie_autoren: formatAuthors(
            lied.melodie?.authors,
            lied.melodie?.copyright,
            lied.copyright,
        ),
        footer: buildFooter(lied),
    };
}

function exportTimestamp() {
    return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

function downloadBlob(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function resolveLiednummer2026(lied, liednummer2026ById) {
    if (lied.liednummer2026) return lied.liednummer2026;
    const dlf = lied.deutscheLiedfassung;
    const dlfId = dlf && typeof dlf === 'object' ? dlf.id : dlf;
    if (dlfId != null && liednummer2026ById[dlfId]) return liednummer2026ById[dlfId];
    return '';
}

// gb26-Nummer im Export mit führenden Nullen auf drei Stellen bringen
// (1 -> 001, 22 -> 022), damit PDF-Dateinamen und CSV-Zeilen numerisch korrekt
// sortieren. Nicht-numerische oder leere Werte bleiben unverändert.
function padLiednummer2026(nummer) {
    if (nummer === '' || nummer == null) return '';
    const n = parseInt(nummer, 10);
    if (!Number.isFinite(n)) return String(nummer);
    return String(n).padStart(3, '0');
}

function readStyleProp(styleStr, prop) {
    if (!styleStr) return null;
    const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i');
    const m = styleStr.match(re);
    return m ? m[1].trim() : null;
}

function parseSvgString(svgString) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgString, 'image/svg+xml');
    const parserError = doc.querySelector('parsererror');
    if (parserError) throw new Error('SVG konnte nicht geparst werden');
    return doc.documentElement;
}

function isWhiteFill(fill) {
    if (!fill) return false;
    const v = fill.trim().toLowerCase().replace(/\s+/g, '');
    return (
        v === '#fff' ||
        v === '#ffffff' ||
        v === 'white' ||
        v === 'rgb(255,255,255)' ||
        v === 'rgba(255,255,255,1)'
    );
}

function removeFullCanvasBackgrounds(svgEl) {
    // Determine canvas extent from viewBox or width/height
    const vb = svgEl.getAttribute('viewBox');
    let cx = 0,
        cy = 0,
        cw = 0,
        ch = 0;
    if (vb) {
        const p = vb.split(/[\s,]+/).map(parseFloat);
        if (p.length === 4) [cx, cy, cw, ch] = p;
    }
    if (!cw || !ch) {
        cw = parseFloat(svgEl.getAttribute('width')) || 0;
        ch = parseFloat(svgEl.getAttribute('height')) || 0;
    }
    if (!cw || !ch) return 0;

    const tol = 1.5; // px tolerance
    const rects = Array.from(svgEl.querySelectorAll('rect'));
    let removed = 0;
    rects.forEach((r) => {
        const fill = r.getAttribute('fill') || readStyleProp(r.getAttribute('style'), 'fill');
        if (!isWhiteFill(fill)) return;
        const x = parseFloat(r.getAttribute('x') || '0');
        const y = parseFloat(r.getAttribute('y') || '0');
        const w = parseFloat(r.getAttribute('width') || '0');
        const h = parseFloat(r.getAttribute('height') || '0');
        if (
            Math.abs(x - cx) <= tol &&
            Math.abs(y - cy) <= tol &&
            Math.abs(w - cw) <= tol &&
            Math.abs(h - ch) <= tol
        ) {
            r.parentNode.removeChild(r);
            removed++;
        }
    });
    return removed;
}

function trimSvgToContent(svgEl, padding) {
    removeFullCanvasBackgrounds(svgEl);
    // svgEl must already be attached to the DOM for getBBox to work
    let bbox;
    try {
        bbox = svgEl.getBBox();
    } catch {
        return false;
    }
    if (!bbox || !Number.isFinite(bbox.width) || !Number.isFinite(bbox.height)) return false;
    if (bbox.width <= 0 || bbox.height <= 0) return false;

    const pad = Math.max(0, padding || 0);
    const x = bbox.x - pad;
    const y = bbox.y - pad;
    const w = bbox.width + pad * 2;
    const h = bbox.height + pad * 2;

    svgEl.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
    svgEl.setAttribute('width', String(w));
    svgEl.setAttribute('height', String(h));
    return true;
}

function getSvgDimensions(svgEl) {
    const w = parseFloat(svgEl.getAttribute('width'));
    const h = parseFloat(svgEl.getAttribute('height'));
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { width: w, height: h };
    const vb = svgEl.getAttribute('viewBox');
    if (vb) {
        const parts = vb.split(/[\s,]+/).map(parseFloat);
        if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
            return { width: parts[2], height: parts[3] };
        }
    }
    return { width: 595, height: 842 }; // A4 fallback in pt
}

async function svgsToPdfBlob(svgEls) {
    if (!svgEls.length) throw new Error('Keine SVGs zum Konvertieren');
    const dims0 = getSvgDimensions(svgEls[0]);
    const pdf = new jsPDF({
        unit: 'pt',
        format: [dims0.width, dims0.height],
        orientation: dims0.width > dims0.height ? 'landscape' : 'portrait',
        compress: true,
    });
    // svg2pdf.js attaches itself to jsPDF prototype as `.svg(...)`
    await pdf.svg(svgEls[0], { x: 0, y: 0, width: dims0.width, height: dims0.height });
    for (let i = 1; i < svgEls.length; i++) {
        const d = getSvgDimensions(svgEls[i]);
        pdf.addPage([d.width, d.height], d.width > d.height ? 'landscape' : 'portrait');
        await pdf.svg(svgEls[i], { x: 0, y: 0, width: d.width, height: d.height });
    }
    return pdf.output('blob');
}

// Lädt ein Asset (Notenbild) als Blob für den Export.
async function fetchFileBlob(fileId) {
    const url = `${import.meta.env.VITE_BACKEND_URL}/assets/${fileId}`;
    const resp = await axios.get(url, { responseType: 'blob' });
    return resp.data;
}

// Entscheidet anhand des Inhalts (statt nur des aufgelösten Datei-Typs), ob ein
// Asset ein PDF ist – robust auch dann, wenn die Datei-Metadaten nicht geladen
// sind (Issue #19).
async function blobIsPdf(blob) {
    if (blob?.type === 'application/pdf') return true;
    try {
        const head = await blob.slice(0, 5).text();
        return head.startsWith('%PDF');
    } catch {
        return false;
    }
}

// --- Issue #52: Frische-Warnung vor dem Export ----------------------------
// Beim Klick auf „exportieren" wird geprüft, ob für die ausgewählten Lieder im
// Directus inzwischen ein neuerer Stand existiert (z. B. ein gerade korrigierter
// Strophentext). Falls ja, wird gewarnt, statt einen veralteten Stand zu
// exportieren.
const freshness_dialog = ref(false);
const freshness_checking = ref(false);
const freshness_stale = ref([]);

async function onExportClick() {
    error_msg.value = '';
    if (export_candidates.value.length === 0) {
        error_msg.value = 'Keine Lieder ausgewählt.';
        return;
    }
    freshness_checking.value = true;
    try {
        const ids = export_candidates.value.map((l) => l.id);
        freshness_stale.value = await store.checkSongsFreshness(ids);
    } catch (e) {
        // Prüfung fehlgeschlagen (z. B. offline) -> Export nicht blockieren.
        freshness_stale.value = [];
    } finally {
        freshness_checking.value = false;
    }
    if (freshness_stale.value.length > 0) {
        freshness_dialog.value = true;
        return;
    }
    startExport();
}

// „Daten neu laden" aus der Frische-Warnung: alles frisch holen und erneut prüfen.
async function reloadAndRecheck() {
    freshness_checking.value = true;
    try {
        await store.reloadData();
        const ids = export_candidates.value.map((l) => l.id);
        freshness_stale.value = await store.checkSongsFreshness(ids);
        if (freshness_stale.value.length === 0) {
            freshness_dialog.value = false;
            snackbar_message.value = 'Daten aktualisiert – jetzt auf dem neuesten Stand.';
            snackbar.value = true;
        }
    } catch (e) {
        error_msg.value = 'Aktualisieren fehlgeschlagen.';
    } finally {
        freshness_checking.value = false;
    }
}

function exportAnyway() {
    freshness_dialog.value = false;
    startExport();
}

function startExport() {
    if (csv_only.value) runCsvExport();
    else runExport();
}

// Reiner CSV-Export (Gesamtbuch): eine CSV-Datei mit allen Strophen, ohne
// Notenbilder und ohne Dateipfade. Kein Eintrag im Export-Log – das verfolgt
// nur ausgelieferte Notenbilder.
function runCsvExport() {
    error_msg.value = '';
    const candidates = export_candidates.value;
    if (candidates.length === 0) {
        error_msg.value = 'Keine Lieder ausgewählt.';
        return;
    }
    let maxStrophen = 0;
    const rows = candidates.map((lied) => {
        const row = liedCsvRow(lied);
        const strophen = strophenListeForExport(lied.text?.strophenEinzeln);
        strophen.forEach((text, i) => {
            row[`strophe${i + 1}`] = text;
        });
        maxStrophen = Math.max(maxStrophen, strophen.length);
        return row;
    });
    const headers = [
        ...CSV_HEADERS_GESAMTBUCH_FEST,
        ...Array.from({ length: maxStrophen }, (_, i) => `strophe${i + 1}`),
    ];
    const csv = buildCsv(rows, headers);
    downloadBlob(
        new Blob([csv], { type: 'text/csv;charset=utf-8' }),
        `gesangbuch-export_${exportTimestamp()}.csv`,
    );
    snackbar_message.value = `CSV-Export fertig: ${candidates.length} Lied(er)`;
    snackbar.value = true;
}

async function runExport() {
    error_msg.value = '';
    const candidates = export_candidates.value;
    if (candidates.length === 0) {
        error_msg.value = 'Keine Lieder ausgewählt.';
        return;
    }

    exporting.value = true;
    progress.value = { done: 0, total: candidates.length, current: '' };

    const zip = new JSZip();
    const pdfFolder = zip.folder('pdf');
    const csvRows = [];
    const exportedIds = [];
    // Pro erfolgreich exportiertem Lied der gedruckte Footer – wird im Export-Log
    // gespeichert, damit später erkannt werden kann, ob sich der Footer (Autoren
    // oder Copyright) seit diesem Export geändert hat.
    const footerSnapshot = {};

    for (const lied of candidates) {
        progress.value.current = lied.titel || `#${lied.id}`;
        const liednummer2026 = padLiednummer2026(resolved2026(lied));
        const filenameBase = `${liednummer2026 || lied.liednummer2000 || lied.id}_${safeFilename(lied.titel)}`;
        const pdfFilename = `${filenameBase}.pdf`;
        const pageFileIds = [lied.notentext];
        if (lied.notentext_seite2) pageFileIds.push(lied.notentext_seite2);

        const row = { ...liedCsvRow(lied), 'pdf-path_1': '', 'pdf-path_2': '' };

        const hosts = [];
        let pdfOk = false;
        try {
            // PDF vs. SVG anhand des Datei-Inhalts entscheiden (robust gegenüber
            // nicht geladenen Datei-Metadaten). PDF-Notenbilder werden direkt
            // ausgeliefert, SVGs als Übergangs-Fallback nach PDF gebacken (Issue #19).
            const pageBlobs = [];
            for (const fileId of pageFileIds) {
                pageBlobs.push(await fetchFileBlob(fileId));
            }
            if (await blobIsPdf(pageBlobs[0])) {
                // Seite 1 und 2 sind getrennte PDF-Assets -> als getrennte Dateien.
                const twoPages = pageBlobs.length > 1;
                const name1 = twoPages ? `${filenameBase}_1.pdf` : pdfFilename;
                pdfFolder.file(name1, pageBlobs[0]);
                row['pdf-path_1'] = name1;
                if (twoPages) {
                    const name2 = `${filenameBase}_2.pdf`;
                    pdfFolder.file(name2, pageBlobs[1]);
                    row['pdf-path_2'] = name2;
                }
            } else {
                // Übergangs-Fallback: für noch nicht als PDF neu hochgeladene
                // Lieder die SVG wie bisher nach PDF backen.
                const svgs = [];
                for (const blob of pageBlobs) {
                    const svgText = await blob.text();
                    const svg = parseSvgString(svgText);
                    const host = document.createElement('div');
                    host.style.cssText =
                        'position:absolute;left:-99999px;top:-99999px;visibility:hidden;';
                    host.appendChild(svg);
                    document.body.appendChild(host);
                    hosts.push(host);
                    if (trim_whitespace.value) {
                        trimSvgToContent(svg, trim_padding.value);
                    }
                    svgs.push(svg);
                }
                const blob = await svgsToPdfBlob(svgs);
                pdfFolder.file(pdfFilename, blob);
                row['pdf-path_1'] = pdfFilename;
                row['pdf-path_2'] = lied.notentext_seite2 ? pdfFilename : '';
            }
            pdfOk = true;
        } catch (e) {
            console.error('Export-Fehler', lied.id, e);
        } finally {
            hosts.forEach((h) => {
                if (h.parentNode) h.parentNode.removeChild(h);
            });
        }

        // CSV-Zeile (Metadaten) immer schreiben – auch wenn die PDF-Erzeugung
        // fehlschlägt, sind die Liedinfos wertvoll; pdf-path bleibt dann leer.
        csvRows.push(row);
        if (pdfOk) {
            exportedIds.push(lied.id);
            footerSnapshot[lied.id] = footerSnapshotOf(lied);
        }

        progress.value.done += 1;
    }

    zip.file('export.csv', buildCsv(csvRows));

    const meta = {
        exported_at: new Date().toISOString(),
        filter: {
            status: filter_status.value,
            search: search.value,
            only_accepted: only_accepted.value,
            hide_already_exported: hide_already_exported.value,
        },
        options: {
            trim_whitespace: trim_whitespace.value,
            trim_padding: trim_padding.value,
        },
        counts: {
            total_in_filter: filtered_lieder.value.length,
            attempted: candidates.length,
            successful: exportedIds.length,
            failed: candidates.length - exportedIds.length,
        },
    };
    zip.file('export.json', JSON.stringify(meta, null, 2));

    const zipBlob = await zip.generateAsync({ type: 'blob' });
    downloadBlob(zipBlob, `notentext-export_${exportTimestamp()}.zip`);

    // Export-Log in Directus schreiben (Issue #22) – nur die erfolgreich
    // exportierten IDs. data_created/user_created setzt der Server. Schlägt das
    // Schreiben fehl (z. B. Collection fehlt), bleibt der Download trotzdem gültig.
    if (exportedIds.length) {
        try {
            await store.addNotentextExport({
                gesangbuchlied_ids: exportedIds,
                anzahl: exportedIds.length,
                filter: meta.filter,
                footer_snapshot: footerSnapshot,
            });
        } catch (e) {
            console.error('Export-Log konnte nicht gespeichert werden', e);
        }
    }

    snackbar_message.value = `Export fertig: ${exportedIds.length} PDF(s), ${meta.counts.failed} Fehler`;
    snackbar.value = true;
    exporting.value = false;
}

// --- Export-Log löschen (mit Bestätigungsdialog) ---------------------------
const delete_dialog = ref(false);
const delete_target = ref(null);
const deleting = ref(false);

function askDeleteExport(entry) {
    delete_target.value = entry;
    delete_dialog.value = true;
}

async function confirmDeleteExport() {
    const entry = delete_target.value;
    if (!entry) return;
    deleting.value = true;
    try {
        await store.deleteNotentextExport(entry.id);
        snackbar_message.value = 'Export-Eintrag gelöscht.';
        snackbar.value = true;
        delete_dialog.value = false;
        delete_target.value = null;
    } catch (e) {
        console.error('Export-Eintrag konnte nicht gelöscht werden', e);
        snackbar_message.value = 'Löschen fehlgeschlagen.';
        snackbar.value = true;
    } finally {
        deleting.value = false;
    }
}

function formatDate(iso) {
    try {
        return new Date(iso).toLocaleString('de-DE');
    } catch {
        return iso;
    }
}
</script>

<template>
    <div class="d-flex align-center flex-wrap ga-2 mb-4">
        <h1 class="me-4">Notentext-Export</h1>
        <v-tooltip
            text='Lieder mit Status "Bewertet und genommen", die bereits einen Notentext haben'
            location="bottom"
        >
            <template #activator="{ props }">
                <v-chip
                    v-bind="props"
                    color="success"
                    variant="tonal"
                    prepend-icon="mdi-music-note"
                >
                    Mit Notentext: {{ stats.with_notentext }}
                </v-chip>
            </template>
        </v-tooltip>
        <v-tooltip
            text='Lieder mit Status "Bewertet und genommen", die noch keinen Notentext haben'
            location="bottom"
        >
            <template #activator="{ props }">
                <v-chip
                    v-bind="props"
                    color="warning"
                    variant="tonal"
                    prepend-icon="mdi-music-note-off"
                >
                    Ohne: {{ stats.without }}
                </v-chip>
            </template>
        </v-tooltip>
    </div>

    <v-card class="mb-4">
        <v-card-text>
            <div class="d-flex flex-wrap align-center ga-4">
                <v-text-field
                    v-model="search"
                    prepend-inner-icon="mdi-magnify"
                    label="Lied suchen (Titel / Liednummer)"
                    hide-details
                    clearable
                    density="comfortable"
                    style="min-width: 280px; flex: 1"
                />
                <v-btn-toggle
                    v-model="filter_status"
                    mandatory
                    variant="tonal"
                    density="comfortable"
                >
                    <v-btn value="set">
                        <v-icon class="me-1">mdi-check-circle</v-icon>notentext gesetzt
                    </v-btn>
                    <v-btn value="empty">
                        <v-icon class="me-1">mdi-close-circle</v-icon>fehlt
                    </v-btn>
                    <v-btn value="all">
                        <v-icon class="me-1">mdi-format-list-bulleted</v-icon>alle
                    </v-btn>
                </v-btn-toggle>
                <v-checkbox
                    v-model="only_accepted"
                    label="Nur Bewertet und genommen"
                    color="success"
                    hide-details
                    density="comfortable"
                />
                <v-checkbox
                    v-model="hide_already_exported"
                    label="Bereits exportierte ausblenden"
                    hide-details
                    density="comfortable"
                />
                <template v-if="!csv_only">
                    <v-divider vertical class="mx-2" />
                    <v-checkbox
                        v-model="trim_whitespace"
                        label="Weißen Rand trimmen"
                        hide-details
                        density="comfortable"
                    />
                    <v-text-field
                        v-model.number="trim_padding"
                        label="Padding (pt)"
                        type="number"
                        min="0"
                        :disabled="!trim_whitespace"
                        hide-details
                        density="comfortable"
                        style="max-width: 130px"
                    />
                </template>
            </div>
        </v-card-text>
    </v-card>

    <v-card class="mb-4">
        <v-card-text>
            <div class="d-flex align-center flex-wrap ga-4">
                <div>
                    <div class="text-subtitle-2">Im Filter: {{ filtered_lieder.length }}</div>
                    <div class="text-caption text-medium-emphasis">
                        Davon exportierbar{{ csv_only ? '' : ' (mit notentext)' }}:
                        {{ exportable_count }} — ausgewählt: {{ selected_count }}
                    </div>
                </div>
                <v-spacer />
                <v-btn-toggle
                    v-model="export_mode"
                    mandatory
                    variant="tonal"
                    density="comfortable"
                    :disabled="exporting"
                >
                    <v-btn value="zip">
                        <v-icon class="me-1">mdi-folder-zip</v-icon>Noten + CSV
                    </v-btn>
                    <v-btn value="csv">
                        <v-icon class="me-1">mdi-file-delimited</v-icon>Nur CSV, alle Strophen
                    </v-btn>
                </v-btn-toggle>
                <v-btn
                    color="primary"
                    :loading="exporting || freshness_checking"
                    :disabled="exporting || freshness_checking || selected_count === 0"
                    prepend-icon="mdi-download"
                    @click="onExportClick"
                >
                    <template v-if="csv_only">
                        {{ selected_count }} Lied(er) als CSV exportieren
                    </template>
                    <template v-else>{{ selected_count }} PDF(s) + CSV als ZIP exportieren</template>
                </v-btn>
            </div>
            <div v-if="csv_only" class="text-caption text-medium-emphasis mt-2">
                Eine CSV-Datei mit Liednummer, Titel, Autoren und Footer, dahinter eine Spalte
                pro Strophe (strophe1, strophe2, …) – ohne Notenbilder und ohne Dateipfade. Auch
                Lieder ohne Notentext lassen sich auswählen.
            </div>
            <v-alert v-if="error_msg" class="mt-3" type="error" variant="tonal" density="compact">
                {{ error_msg }}
            </v-alert>
            <v-alert
                v-if="!csv_only && selected_without_pdf.length"
                class="mt-3"
                type="warning"
                variant="tonal"
                density="compact"
            >
                {{ selected_without_pdf.length }} ausgewählte(s) Lied(er) haben noch kein
                PDF-Notenbild (nur SVG). Diese werden beim Export übergangsweise aus der SVG
                gebacken – für den endgültigen Export bitte das PDF-Notenbild hochladen.
            </v-alert>
            <div v-if="exporting" class="mt-3">
                <v-progress-linear
                    :model-value="(progress.done / Math.max(progress.total, 1)) * 100"
                    color="primary"
                    height="20"
                >
                    <template #default>
                        <span class="text-caption">
                            {{ progress.done }} / {{ progress.total }}
                            <span v-if="progress.current">— {{ progress.current }}</span>
                        </span>
                    </template>
                </v-progress-linear>
            </div>
        </v-card-text>
    </v-card>

    <v-expansion-panels class="mb-4">
        <v-expansion-panel>
            <v-expansion-panel-title>
                <div class="d-flex align-center ga-2">
                    <v-icon>mdi-history</v-icon>
                    <span>Export-Historie ({{ history.length }})</span>
                </div>
            </v-expansion-panel-title>
            <v-expansion-panel-text>
                <div v-if="history.length === 0" class="text-medium-emphasis">
                    Noch keine Exporte.
                </div>
                <div v-else>
                    <v-list density="compact">
                        <v-list-item
                            v-for="h in history"
                            :key="h.id"
                            :class="{ 'export-obsolete': h.obsolete }"
                        >
                            <template #prepend>
                                <v-icon size="small">
                                    {{ h.obsolete ? 'mdi-folder-zip-outline' : 'mdi-folder-zip' }}
                                </v-icon>
                            </template>
                            <v-list-item-title>
                                {{ formatDate(h.timestamp) }} — {{ h.songCount }} Lied(er)
                                <span
                                    v-if="h.obsolete"
                                    class="text-disabled font-italic ms-1"
                                    title="Alle Lieder dieses Exports wurden in einem neueren Export erneut exportiert."
                                >
                                    · überholt
                                </span>
                            </v-list-item-title>
                            <v-list-item-subtitle>
                                Filter: {{ h.filter?.status || '–' }}
                                <span v-if="h.filter?.search">, „{{ h.filter.search }}"</span>
                            </v-list-item-subtitle>
                            <div
                                v-if="h.rangeText && !h.obsolete"
                                class="text-caption text-medium-emphasis mt-1 d-flex align-start ga-1"
                            >
                                <v-icon size="x-small" class="mt-1">mdi-pound</v-icon>
                                <span>{{ h.rangeText }}</span>
                            </div>
                            <template #append>
                                <v-tooltip text="Diesen Export-Eintrag löschen" location="left">
                                    <template #activator="{ props }">
                                        <v-btn
                                            v-bind="props"
                                            icon="mdi-delete"
                                            size="small"
                                            variant="text"
                                            color="error"
                                            @click="askDeleteExport(h)"
                                        />
                                    </template>
                                </v-tooltip>
                            </template>
                        </v-list-item>
                    </v-list>
                </div>
            </v-expansion-panel-text>
        </v-expansion-panel>
    </v-expansion-panels>

    <!-- Summary-Warnung: ausgewählte Lieder, die seit dem letzten Export geändert
         wurden (Issue #22). -->
    <v-alert
        v-if="!csv_only && selected_stale.length"
        class="mb-4"
        type="warning"
        variant="tonal"
        border="start"
        elevation="2"
        prepend-icon="mdi-update"
    >
        <div class="d-flex align-center flex-wrap ga-2">
            <span class="text-subtitle-1 font-weight-bold">
                {{ selected_stale.length }} ausgewählte Lieder seit dem letzten Export geändert
                (Noten: {{ selected_stale_notes }}, Text: {{ selected_stale_text }}, Footer:
                {{ selected_stale_footer }}). Diese sollten neu weitergegeben werden.
            </span>
            <v-spacer />
            <v-btn
                size="small"
                variant="text"
                :append-icon="stale_details_open ? 'mdi-chevron-up' : 'mdi-chevron-down'"
                @click="stale_details_open = !stale_details_open"
            >
                {{ stale_details_open ? 'Details ausblenden' : 'Details anzeigen' }}
            </v-btn>
        </div>
        <v-expand-transition>
            <div v-if="stale_details_open" class="mt-2">
                <v-divider class="mb-1" />
                <v-list density="compact" bg-color="transparent" class="py-0">
                    <v-list-item v-for="lied in selected_stale" :key="lied.id" class="px-0">
                        <v-list-item-title class="d-flex align-center flex-wrap ga-2">
                            <span class="font-weight-medium">
                                {{ displayNummer(lied) }} ·
                                {{ lied.titel }}
                            </span>
                            <v-chip
                                v-if="notesStale(lied)"
                                size="x-small"
                                color="warning"
                                variant="tonal"
                                prepend-icon="mdi-music-note"
                            >
                                Noten geändert
                            </v-chip>
                            <v-chip
                                v-if="textStale(lied)"
                                size="x-small"
                                color="warning"
                                variant="tonal"
                                prepend-icon="mdi-text"
                            >
                                Text geändert
                            </v-chip>
                            <v-chip
                                v-if="footerStale(lied)"
                                size="x-small"
                                color="warning"
                                variant="tonal"
                                prepend-icon="mdi-text-box-outline"
                            >
                                Footer geändert
                            </v-chip>
                        </v-list-item-title>
                        <v-list-item-subtitle class="mt-1">
                            <span>Letzter Export: {{ formatDate(lastExportOf(lied)) }}</span>
                            <span v-if="notesStale(lied)">
                                · Noten geändert: {{ formatDate(notesChangedAt(lied)) }}
                            </span>
                            <span v-if="textStale(lied)">
                                · Text geändert: {{ formatDate(textChangedAt(lied)) }}
                            </span>
                            <span v-if="footerStale(lied)">
                                · Footer weicht vom letzten Export ab
                            </span>
                        </v-list-item-subtitle>
                        <template #append>
                            <v-tooltip text="Detailansicht öffnen" location="left">
                                <template #activator="{ props }">
                                    <v-btn
                                        v-bind="props"
                                        icon="mdi-eye"
                                        size="small"
                                        variant="text"
                                        color="primary"
                                        @click="openDetail(lied)"
                                    />
                                </template>
                            </v-tooltip>
                        </template>
                    </v-list-item>
                </v-list>
            </div>
        </v-expand-transition>
    </v-alert>

    <!-- Lücken-Warnung: fehlende, aufsteigende Liednummern im ausgewählten
         Download-Bereich (Issue #33). Z. B. wenn ein Lied im Bereich noch keinen
         Notentext hat und deshalb nicht mit exportiert werden kann. -->
    <v-alert
        v-if="selection_gaps.length"
        class="mb-4"
        type="warning"
        variant="tonal"
        density="compact"
        icon="mdi-format-list-numbered"
    >
        <div class="d-flex align-center flex-wrap ga-2">
            <span>
                Lücke im Download-Bereich (Nr. {{ selection_range?.min }}–{{
                    selection_range?.max
                }}): {{ gap_total }} fehlende Liednummer(n) in {{ selection_gaps.length }} Lücke(n).
                Bitte prüfen, bevor mit dem Setzen begonnen wird.
            </span>
            <v-spacer />
            <v-btn
                size="small"
                variant="text"
                :append-icon="gap_details_open ? 'mdi-chevron-up' : 'mdi-chevron-down'"
                @click="gap_details_open = !gap_details_open"
            >
                {{ gap_details_open ? 'Details ausblenden' : 'Details anzeigen' }}
            </v-btn>
        </div>
        <v-expand-transition>
            <div v-if="gap_details_open" class="mt-2">
                <v-divider class="mb-2" />
                <div class="d-flex flex-wrap ga-2">
                    <v-tooltip
                        v-for="seg in visible_gaps"
                        :key="seg.from"
                        location="top"
                        :text="gapTooltip(seg)"
                    >
                        <template #activator="{ props }">
                            <v-chip
                                v-bind="props"
                                size="small"
                                :color="segMeta(seg).color"
                                variant="tonal"
                                :prepend-icon="segMeta(seg).icon"
                                :link="seg.count === 1 && !!seg.lied"
                                @click="onGapChip(seg)"
                            >
                                <template v-if="seg.count === 1">
                                    Nr. {{ seg.from
                                    }}<span v-if="seg.titel"> · {{ seg.titel }}</span>
                                </template>
                                <template v-else>
                                    Nr. {{ seg.from }}–{{ seg.to }} ({{ seg.count }})
                                </template>
                            </v-chip>
                        </template>
                    </v-tooltip>
                    <v-chip v-if="hidden_gap_count" size="small" variant="text" color="grey">
                        … +{{ hidden_gap_count }} weitere
                    </v-chip>
                </div>
            </div>
        </v-expand-transition>
    </v-alert>

    <v-card>
        <v-card-text class="pa-0">
            <v-table density="compact" hover>
                <thead>
                    <tr>
                        <th style="width: 56px">
                            <v-checkbox
                                :model-value="all_filtered_selected"
                                :indeterminate="some_filtered_selected"
                                :disabled="exportable_filtered_ids.length === 0"
                                hide-details
                                density="compact"
                                @update:model-value="toggleSelectAll"
                            />
                        </th>
                        <th style="width: 80px">Nr.</th>
                        <th>Titel</th>
                        <th style="width: 140px">notentext</th>
                        <th style="width: 220px">Export-Status</th>
                        <th style="width: 72px">Detail</th>
                    </tr>
                </thead>
                <tbody>
                    <template v-for="lied in filtered_lieder" :key="lied.id">
                        <tr>
                            <td
                                class="select-cell"
                                :class="{ 'select-cell--disabled': !isExportable(lied) }"
                                @click="onRowCheckboxClick(lied.id, $event)"
                                @mousedown.prevent
                            >
                                <v-checkbox
                                    :model-value="isSelected(lied.id)"
                                    :disabled="!isExportable(lied)"
                                    readonly
                                    hide-details
                                    density="compact"
                                    tabindex="-1"
                                />
                            </td>
                            <td>{{ displayNummer(lied) }}</td>
                            <td>{{ lied.titel }}</td>
                            <td>
                                <v-chip
                                    v-if="lied.notentext"
                                    size="x-small"
                                    color="success"
                                    variant="tonal"
                                    prepend-icon="mdi-check"
                                >
                                    gesetzt
                                </v-chip>
                                <v-chip
                                    v-else
                                    size="x-small"
                                    color="grey"
                                    variant="tonal"
                                    prepend-icon="mdi-close"
                                >
                                    fehlt
                                </v-chip>
                                <v-chip
                                    v-if="lied.notentext_seite2"
                                    size="x-small"
                                    color="info"
                                    variant="tonal"
                                    prepend-icon="mdi-numeric-2-box"
                                    class="ms-1"
                                >
                                    2 Seiten
                                </v-chip>
                                <v-tooltip
                                    v-if="notentextNeedsPdf(lied)"
                                    text="Notenbild liegt noch als SVG vor (kein PDF). Beim Export wird es übergangsweise gebacken – bitte als PDF neu hochladen."
                                    location="top"
                                >
                                    <template #activator="{ props }">
                                        <v-chip
                                            v-bind="props"
                                            size="x-small"
                                            color="warning"
                                            variant="tonal"
                                            prepend-icon="mdi-alert"
                                            class="ms-1"
                                        >
                                            kein PDF
                                        </v-chip>
                                    </template>
                                </v-tooltip>
                            </td>
                            <td>
                                <div class="d-flex flex-column align-start ga-1 py-1">
                                    <v-chip
                                        v-if="previously_exported_ids.has(lied.id)"
                                        size="x-small"
                                        color="info"
                                        variant="tonal"
                                        prepend-icon="mdi-history"
                                    >
                                        exportiert
                                    </v-chip>
                                    <v-tooltip
                                        v-if="lied.notentext && notesStale(lied)"
                                        :text="`Noten geändert am ${formatDate(notesChangedAt(lied))} – nach dem letzten Export (${formatDate(lastExportOf(lied))}).`"
                                        location="top"
                                    >
                                        <template #activator="{ props }">
                                            <v-chip
                                                v-bind="props"
                                                size="x-small"
                                                color="warning"
                                                variant="tonal"
                                                prepend-icon="mdi-music-note"
                                            >
                                                Noten geändert seit Export
                                            </v-chip>
                                        </template>
                                    </v-tooltip>
                                    <v-tooltip
                                        v-if="lied.notentext && textStale(lied)"
                                        :text="`Text geändert am ${formatDate(textChangedAt(lied))} – nach dem letzten Export (${formatDate(lastExportOf(lied))}).`"
                                        location="top"
                                    >
                                        <template #activator="{ props }">
                                            <v-chip
                                                v-bind="props"
                                                size="x-small"
                                                color="warning"
                                                variant="tonal"
                                                prepend-icon="mdi-text"
                                            >
                                                Text geändert seit Export
                                            </v-chip>
                                        </template>
                                    </v-tooltip>
                                    <v-tooltip
                                        v-if="lied.notentext && footerStale(lied)"
                                        :text="`Der Footer (Autoren/Copyright) unterscheidet sich vom Stand beim letzten Export (${formatDate(lastExportOf(lied))}).`"
                                        location="top"
                                    >
                                        <template #activator="{ props }">
                                            <v-chip
                                                v-bind="props"
                                                size="x-small"
                                                color="warning"
                                                variant="tonal"
                                                prepend-icon="mdi-text-box-outline"
                                            >
                                                Footer geändert seit Export
                                            </v-chip>
                                        </template>
                                    </v-tooltip>
                                </div>
                            </td>
                            <td>
                                <v-tooltip text="Detailansicht öffnen" location="left">
                                    <template #activator="{ props }">
                                        <v-btn
                                            v-bind="props"
                                            icon="mdi-eye"
                                            size="small"
                                            variant="text"
                                            color="primary"
                                            @click="openDetail(lied)"
                                        />
                                    </template>
                                </v-tooltip>
                            </td>
                        </tr>
                        <tr v-if="row_gaps.get(lied.id)" class="gap-indicator-row">
                            <td class="gap-indicator-spacer"></td>
                            <td colspan="5">
                                <div class="d-flex align-center flex-wrap ga-2 py-1">
                                    <v-icon size="small" color="warning">
                                        mdi-arrow-expand-vertical
                                    </v-icon>
                                    <span class="text-caption text-warning font-weight-medium">
                                        Lücke: {{ gapRangeLabel(row_gaps.get(lied.id)) }}
                                        <template v-if="row_gaps.get(lied.id).titel">
                                            ·
                                            <a
                                                class="gap-title-link"
                                                @click="openDetail(row_gaps.get(lied.id).lied)"
                                            >
                                                {{ row_gaps.get(lied.id).titel }}
                                            </a>
                                        </template>
                                        fehlt
                                    </span>
                                    <v-chip
                                        v-for="(cnt, reason) in row_gaps.get(lied.id).reasons"
                                        :key="reason"
                                        size="x-small"
                                        :color="reasonMeta(reason).color"
                                        variant="tonal"
                                        :prepend-icon="reasonMeta(reason).icon"
                                    >
                                        {{
                                            row_gaps.get(lied.id).count === 1
                                                ? reason
                                                : `${cnt}× ${reason}`
                                        }}
                                    </v-chip>
                                </div>
                            </td>
                        </tr>
                    </template>
                    <tr v-if="filtered_lieder.length === 0">
                        <td colspan="6" class="text-center text-medium-emphasis py-4">
                            Keine Lieder im aktuellen Filter.
                        </td>
                    </tr>
                </tbody>
            </v-table>
        </v-card-text>
    </v-card>

    <div class="text-caption text-medium-emphasis mt-1">
        Tipp: Shift + Klick wählt einen Bereich aus.
    </div>

    <v-dialog v-model="detail_dialog" width="90vw" max-width="1100">
        <GesangbuchLiedComponent
            v-if="detail_song"
            :selected-song="detail_song"
            @close="detail_dialog = false"
            @switch-song="switchDetailSong"
        />
    </v-dialog>

    <!-- Bestätigungsdialog: Export-Eintrag löschen -->
    <v-dialog v-model="delete_dialog" width="440" :persistent="deleting">
        <v-card>
            <v-card-title class="d-flex align-center ga-2">
                <v-icon color="error">mdi-delete-alert</v-icon>
                Export-Eintrag löschen?
            </v-card-title>
            <v-card-text>
                <p>Dieser Eintrag aus der Export-Historie wird endgültig gelöscht.</p>
                <p v-if="delete_target" class="text-medium-emphasis mt-2">
                    {{ formatDate(delete_target.timestamp) }} — {{ delete_target.songCount }}
                    Lied(er)
                </p>
                <p class="text-caption text-medium-emphasis mt-2">
                    Hinweis: Angezeigt werden nur deine eigenen Exporte. Die Änderungs-Erkennung
                    („seit Export geändert") greift danach auf deinen nächst-älteren Export dieses
                    Liedes zurück.
                </p>
            </v-card-text>
            <v-card-actions>
                <v-spacer />
                <v-btn variant="text" :disabled="deleting" @click="delete_dialog = false">
                    Abbrechen
                </v-btn>
                <v-btn
                    color="error"
                    variant="flat"
                    prepend-icon="mdi-delete"
                    :loading="deleting"
                    @click="confirmDeleteExport"
                >
                    Löschen
                </v-btn>
            </v-card-actions>
        </v-card>
    </v-dialog>

    <!-- Issue #52: Frische-Warnung – für ausgewählte Lieder existiert im Directus
         ein neuerer Stand als der geladene. -->
    <v-dialog v-model="freshness_dialog" max-width="560" persistent>
        <v-card>
            <v-card-title class="d-flex align-center ga-2">
                <v-icon color="warning">mdi-alert</v-icon>
                Neuerer Stand in Directus
            </v-card-title>
            <v-card-text>
                Für
                <strong>{{ freshness_stale.length }}</strong>
                der ausgewählten Lieder gibt es in Directus einen neueren Stand als den geladenen –
                vermutlich wurde zwischenzeitlich etwas korrigiert. Beim Export würde der
                <strong>veraltete</strong> Stand verwendet.
                <ul class="mt-2 mb-1 ps-4">
                    <li v-for="s in freshness_stale.slice(0, 12)" :key="s.id">{{ s.titel }}</li>
                </ul>
                <div v-if="freshness_stale.length > 12" class="text-caption text-medium-emphasis">
                    … und {{ freshness_stale.length - 12 }} weitere.
                </div>
            </v-card-text>
            <v-card-actions>
                <v-spacer />
                <v-btn
                    variant="text"
                    :disabled="freshness_checking"
                    @click="freshness_dialog = false"
                >
                    Abbrechen
                </v-btn>
                <v-btn
                    color="primary"
                    variant="tonal"
                    :loading="freshness_checking"
                    prepend-icon="mdi-refresh"
                    @click="reloadAndRecheck"
                >
                    Daten neu laden
                </v-btn>
                <v-btn
                    color="warning"
                    variant="flat"
                    :disabled="freshness_checking"
                    @click="exportAnyway"
                >
                    Trotzdem exportieren
                </v-btn>
            </v-card-actions>
        </v-card>
    </v-dialog>

    <v-snackbar v-model="snackbar" :timeout="3500">
        {{ snackbar_message }}
        <template #actions>
            <v-btn variant="text" @click="snackbar = false">OK</v-btn>
        </template>
    </v-snackbar>
</template>

<style scoped>
/* Durch einen neueren Export vollständig überholte Historien-Einträge: gedimmt
   und schlanker (Bereichs-Detailzeile wird zusätzlich im Template ausgeblendet). */
.export-obsolete {
    opacity: 0.5;
    min-height: 0;
}
.export-obsolete:hover {
    opacity: 0.8;
}
.select-cell {
    cursor: pointer;
    user-select: none;
}
.select-cell--disabled {
    cursor: not-allowed;
}
/* Lücken-Markierung zwischen zwei Tabellenzeilen (Issue #33). */
.gap-indicator-row td {
    background: rgba(var(--v-theme-warning), 0.08);
    border-top: 1px dashed rgba(var(--v-theme-warning), 0.6);
}
.gap-indicator-row:hover td {
    background: rgba(var(--v-theme-warning), 0.08) !important;
}
.gap-indicator-spacer {
    width: 56px;
}
/* Klickbarer Liedtitel in der Einzel-Lücken-Markierung (Issue #35). */
.gap-title-link {
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 2px;
}
.gap-title-link:hover {
    text-decoration: none;
}
</style>
