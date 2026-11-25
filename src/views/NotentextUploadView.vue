<script setup>
import { ref, computed, watch } from 'vue';
import axios from '@/assets/js/axiossConfig';
import { useAppStore } from '@/store/app.js';
import { bakeSvgString, ensureAllFonts } from '@/assets/js/svgBaker.js';
import { scanSvgBake, computeSvgEquality } from '@/assets/js/svgCompare.js';
import { analyzePdfAlignment } from '@/assets/js/pdfAlign.js';
import { applyCorrections } from '@/assets/js/lyricsAlign.js';
import { fingerprintFromFile, inspectNotenPdfFile } from '@/assets/js/notenFingerprintLoader.js';
import { isRein, isGenommen } from '@/assets/js/gesangbuchChecks.js';
import {
    normalize,
    hybridScore,
    matchChoralbuchMelodie,
    guessFinaleTarget,
} from '@/assets/js/titleMatch.js';
import {
    classifyNotenPdf,
    pdfKindLabel,
    PDF_KIND_CHORALBUCH,
    PDF_KIND_GESANGBUCH,
} from '@/assets/js/notenPdfKind.js';
import SvgBakeCompareDialog from '@/components/upload/SvgBakeCompareDialog.vue';
import PdfCompareDialog from '@/components/upload/PdfCompareDialog.vue';
import LyricsAlignDialog from '@/components/upload/LyricsAlignDialog.vue';

const store = useAppStore();

const compare_dialog = ref(false);
const compare_file = ref(null);
const compare_title = ref('');
const compare_existing_url = ref('');

// PDF-Vergleich: ein neu hochgeladenes PDF-Notenbild gegen den bereits auf dem
// Lied gespeicherten Notentext (Seite 1 / Seite 2) stellen.
const pdf_compare_dialog = ref(false);
const pdf_compare_new_file = ref(null);
const pdf_compare_title = ref('');
const pdf_compare_targets = ref([]);
const pdf_compare_initial_key = ref('');

const align_dialog = ref(false);
const align_file = ref(null);
const align_title = ref('');
const align_item = ref(null);
const align_reference_pdf = ref(null);
const align_initial_corrections = ref(null);

const preview_dialog = ref(false);
const preview_url = ref(null);
const preview_title = ref('');

function openPreviewDialog(item) {
    if (!item.previewUrl) return;
    preview_url.value = item.previewUrl;
    preview_title.value = item.name;
    preview_dialog.value = true;
}

function openCompareDialog(item) {
    compare_file.value = item.file;
    compare_title.value = item.name;
    compare_existing_url.value = existingFileUrlFor(item);
    compare_dialog.value = true;
}

// Resolves the URL of the already-uploaded notentext file on the matched Lied,
// for the field this item would write into (Seite 1 / Seite 2 / MXL). Empty
// string when the Lied has no file for that slot yet — no conflict, nothing
// to compare against.
function existingFileIdFor(item) {
    if (!item || !item.liedId) return null;
    const lied = lookupLied(item.liedId);
    if (!lied) return null;
    const { field } = fieldFor(item);
    return lied[field] || null;
}

function existingFileUrlFor(item) {
    if (!item || item.kind !== 'svg') return '';
    const id = existingFileIdFor(item);
    return id ? `${import.meta.env.VITE_BACKEND_URL}/assets/${id}` : '';
}

// Asset-URL für ein bereits hochgeladenes File-Objekt. PDFs bekommen die
// .pdf-Endung (wie getPdfUrl in MediaComponent), damit der Content-Type stimmt.
function assetUrlForFile(file) {
    if (!file?.id) return '';
    const base = `${import.meta.env.VITE_BACKEND_URL}/assets/${file.id}`;
    return file.type === 'application/pdf' ? `${base}.pdf` : base;
}

// Vorhandene Notentext-Dateien (Seite 1 / Seite 2) des gematchten Lieds, gegen
// die ein neu hochgeladenes PDF verglichen werden kann. Leeres Array, wenn das
// Lied noch keinen Notentext hat oder das Item kein PDF ist.
function existingPdfTargetsFor(item) {
    if (item?.kind === 'choralbuch') {
        const file = lookupMelodie(item.melodieId)?.choralbuch_noten_file;
        if (!file) return [];
        return [
            {
                key: 'choralbuch',
                label: 'Choralbuchsatz',
                url: assetUrlForFile(file),
                isPdf: file.type === 'application/pdf',
                name: file.filename_download || file.title || '',
            },
        ];
    }
    if (!item || item.kind !== 'pdf' || !item.liedId) return [];
    const lied = lookupLied(item.liedId);
    if (!lied) return [];
    const targets = [];
    if (lied.notentext_file) {
        targets.push({
            key: 'seite1',
            label: 'Seite 1',
            url: assetUrlForFile(lied.notentext_file),
            isPdf: lied.notentext_file.type === 'application/pdf',
            name: lied.notentext_file.filename_download || lied.notentext_file.title || '',
        });
    }
    if (lied.notentext_seite2_file) {
        targets.push({
            key: 'seite2',
            label: 'Seite 2',
            url: assetUrlForFile(lied.notentext_seite2_file),
            isPdf: lied.notentext_seite2_file.type === 'application/pdf',
            name:
                lied.notentext_seite2_file.filename_download ||
                lied.notentext_seite2_file.title ||
                '',
        });
    }
    return targets;
}

function canComparePdf(item) {
    return existingPdfTargetsFor(item).length > 0;
}

function openPdfCompareDialog(item) {
    const targets = existingPdfTargetsFor(item);
    if (!targets.length) return;
    pdf_compare_new_file.value = item.file;
    pdf_compare_title.value = item.name;
    pdf_compare_targets.value = targets;
    // Standardmäßig gegen die Seite vergleichen, in die dieses PDF geschrieben
    // würde (Seite 1/2 laut item.page) — sofern dort etwas liegt.
    const preferredKey = item.page === 2 ? 'seite2' : 'seite1';
    pdf_compare_initial_key.value =
        targets.find((t) => t.key === preferredKey)?.key || targets[0].key;
    pdf_compare_dialog.value = true;
}

function openAlignDialog(item) {
    align_file.value = item.file;
    align_title.value = item.name;
    align_item.value = item;
    align_reference_pdf.value = item.referencePdf?.file || null;
    // Pass any already-computed PDF corrections so the dialog can start with
    // them pre-applied without re-running the analysis.
    align_initial_corrections.value = item.pdfAlign?.corrections || null;
    align_dialog.value = true;
}

async function onAlignmentApplied({ svgString }) {
    const item = align_item.value;
    if (!item) return;
    const blob = new Blob([svgString], { type: 'image/svg+xml' });
    const newName = item.file?.name || 'corrected.svg';
    item.file = new File([blob], newName, { type: 'image/svg+xml' });
    item.locallyModified = true;
    // Trigger re-scan so the chip updates
    if (item.scan) item.scan = { status: 'pending' };
    runScanWorker();
}

let equality_busy = false;
async function runEqualityWorker() {
    if (equality_busy) return;
    equality_busy = true;
    try {
        while (true) {
            const next = queue.value.find(
                (q) =>
                    q.kind === 'svg' &&
                    q.status === 'conflict' &&
                    !q.locallyModified &&
                    existingFileUrlFor(q) &&
                    q.uploadedEquality?.status === 'pending',
            );
            if (!next) break;
            next.uploadedEquality = { status: 'checking' };
            try {
                const text = await next.file.text();
                const baked = await bakeSvgString(text);
                const resp = await fetch(existingFileUrlFor(next));
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const existingText = await resp.text();
                const eq = computeSvgEquality(baked.svgString, existingText);
                next.uploadedEquality = { status: 'done', ...eq };
            } catch (e) {
                console.warn('Equality-Check fehlgeschlagen', e);
                next.uploadedEquality = {
                    status: 'error',
                    error: e?.message || String(e),
                };
            }
        }
    } finally {
        equality_busy = false;
    }
}

function queueEqualityCheck(item) {
    if (item.kind !== 'svg') return;
    if (item.status !== 'conflict') return;
    if (item.locallyModified) return;
    if (!existingFileUrlFor(item)) return;
    item.uploadedEquality = { status: 'pending' };
    runEqualityWorker();
}

let scan_busy = false;
async function runScanWorker() {
    if (scan_busy) return;
    scan_busy = true;
    try {
        while (true) {
            const next = queue.value.find(
                (q) => q.kind === 'svg' && q.scan?.status === 'pending',
            );
            if (!next) break;
            next.scan = { ...next.scan, status: 'scanning' };
            try {
                const result = await scanSvgBake(next.file);
                next.scan = {
                    status: 'done',
                    severity: result.severity,
                    bakedCount: result.bakedCount,
                    totalTexts: result.totalTexts,
                    coverage: result.coverage,
                    alignment: result.alignment,
                };
            } catch (e) {
                console.warn('Bake-Scan fehlgeschlagen', e);
                next.scan = {
                    status: 'error',
                    error: e?.message || String(e),
                };
            }
        }
    } finally {
        scan_busy = false;
    }
}

let pdf_align_busy = false;
async function runPdfAlignWorker() {
    if (pdf_align_busy) return;
    pdf_align_busy = true;
    try {
        while (true) {
            const next = queue.value.find(
                (q) => q.kind === 'svg' && q.referencePdf && q.pdfAlign?.status === 'pending',
            );
            if (!next) break;
            next.pdfAlign = { ...next.pdfAlign, status: 'running' };
            try {
                const [svgText, pdfBuf] = await Promise.all([
                    next.file.text(),
                    next.referencePdf.file.arrayBuffer(),
                ]);
                const { corrections, report } = await analyzePdfAlignment(svgText, pdfBuf);
                next.pdfAlign = {
                    status: 'done',
                    corrections,
                    report,
                };
            } catch (e) {
                console.warn('PDF-Ausrichtung fehlgeschlagen', e);
                next.pdfAlign = {
                    status: 'error',
                    error: e?.message || String(e),
                };
            }
        }
    } finally {
        pdf_align_busy = false;
    }
}

ensureAllFonts().catch((e) => {
    console.error('Schriften konnten nicht vorgeladen werden', e);
});

const AUTO_MATCH_THRESHOLD = 0.75;

// Auto-Matching-Pool: nur fertige Lieder fürs Gesangbuch 2026 – Status
// "Bewertet und genommen" (isGenommen) UND Bewertung kleiner Kreis = "Rein"
// (isRein), wie in NotenExport/AutorenMailing usw. So werden Notenbilder nicht
// automatisch Entwürfen, "nicht rein" bewerteten oder noch offenen Liedern
// zugeordnet. Die manuelle Auswahl (Autocomplete) bleibt über alle Lieder offen.
const matchableLieder = computed(() =>
    store.gesangbuchlieder.filter((l) => isGenommen(l) && isRein(l)),
);

const queue = ref([]); // [{ uid, file, name, page, liedId, suggestions, status, conflictChoice, errorMessage, fileId }]
const bake_on_upload = ref(true);
const dropbox_collapsed = ref(false);
const drag_over = ref(false);
const file_input = ref(null);
const uploading_all = ref(false);
const summary_open = ref(false);

const snackbar = ref(false);
const snackbar_message = ref('');

const matching_progress = ref({
    active: false,
    fileIndex: 0,
    fileTotal: 0,
    currentFile: '',
    candidateIndex: 0,
    candidateTotal: 0,
    bestLabel: '',
    bestScore: 0,
});

const matching_progress_percent = computed(() => {
    const p = matching_progress.value;
    if (!p.fileTotal) return 0;
    const filesDone = Math.max(0, p.fileIndex - 1);
    const inFile = p.candidateTotal ? p.candidateIndex / p.candidateTotal : 0;
    return Math.min(100, ((filesDone + inFile) / p.fileTotal) * 100);
});


let uidCounter = 0;
const nextUid = () => ++uidCounter;

const FIRST_VERSE_FALLBACK_THRESHOLD = 0.6;
const FIRST_VERSE_PENALTY = 0.9;

function firstVerseText(lied) {
    const verse = lied?.text?.strophenEinzeln?.[0]?.strophe;
    if (!verse) return '';
    return verse.replaceAll('¬', '').replace(/\n+/g, ' ');
}

const SVG_EXT_RE = /\.svg$/i;
const MXL_EXT_RE = /\.(mxl|musicxml)$/i;
const PDF_EXT_RE = /\.pdf$/i;
// Finale-Quelldateien: .musx (Finale 2014+) und das ältere .mus.
const FINALE_EXT_RE = /\.(musx|mus)$/i;
// MIDI-Dateien: .mid und .midi.
const MIDI_EXT_RE = /\.midi?$/i;

function detectKind(name) {
    if (SVG_EXT_RE.test(name)) return 'svg';
    if (MXL_EXT_RE.test(name)) return 'mxl';
    if (PDF_EXT_RE.test(name)) return 'pdf';
    if (FINALE_EXT_RE.test(name)) return 'finale';
    if (MIDI_EXT_RE.test(name)) return 'midi';
    return null;
}

// MIDI-Trio-Varianten: Vorspiel / Standard-Strophe / Letzte Strophe.
const MIDI_VARIANTS = ['intro', 'main', 'outro'];
const MIDI_VARIANT_ORDER = { intro: 0, main: 1, outro: 2 };

function midiVariantLabel(v) {
    return { intro: 'Vorspiel', main: 'Strophe', outro: 'Ausleitung' }[v] || v;
}

function parseFilename(name) {
    let base = name
        .replace(SVG_EXT_RE, '')
        .replace(MXL_EXT_RE, '')
        .replace(PDF_EXT_RE, '')
        .replace(FINALE_EXT_RE, '')
        .replace(MIDI_EXT_RE, '');
    // MIDI-Trio: _intro / _main / _outro im Dateinamen wählt den Ziel-Slot.
    let midiVariant = null;
    const midiMatch = base.match(/[\s_\-]+(intro|main|outro)$/i);
    if (midiMatch) {
        midiVariant = midiMatch[1].toLowerCase();
        base = base.slice(0, base.length - midiMatch[0].length);
    }
    let page = 1;
    // Finale convention: ...001 / ...002 page suffix (also _001, -001 etc.)
    const finalePageMatch = base.match(/[\s_\-]?(\d{3})$/);
    if (finalePageMatch) {
        const n = parseInt(finalePageMatch[1], 10);
        if (n === 2) page = 2;
        // For n === 1 we keep page = 1 (default). Strip suffix either way to clean the title.
        if (n === 1 || n === 2) {
            base = base.slice(0, base.length - finalePageMatch[0].length);
        }
    } else {
        // Explicit Seite-2 suffix variants
        const seite2Patterns = [
            /[\s_\-]+seite\s*2$/i,
            /[\s_\-]+s2$/i,
            /[\s_\-]+p2$/i,
            /[\s_\-]+pg?2$/i,
            /[\s_\-]+2$/i,
        ];
        for (const re of seite2Patterns) {
            if (re.test(base)) {
                page = 2;
                base = base.replace(re, '');
                break;
            }
        }
    }
    // strip leading Liednummer
    let liednummer = null;
    const numMatch = base.match(/^\s*(\d{1,4})[\s_\-]+/);
    if (numMatch) {
        liednummer = numMatch[1];
        base = base.slice(numMatch[0].length);
    }
    return { base, normalizedBase: normalize(base), liednummer, page, midiVariant };
}

function scoreLied(lied, parsed, query) {
    let score = 0;
    let reason = [];
    if (parsed.liednummer) {
        if (String(lied.liednummer2026 || '') === parsed.liednummer) {
            score += 0.7;
            reason.push(`Nummer 2026 = ${parsed.liednummer}`);
        } else if (String(lied.liednummer2000 || '') === parsed.liednummer) {
            score += 0.55;
            reason.push(`Nummer 2000 = ${parsed.liednummer}`);
        }
    }
    const titleSim = hybridScore(normalize(lied.titel || ''), query);
    let textSim = titleSim;
    let usedFallback = false;
    if (titleSim < FIRST_VERSE_FALLBACK_THRESHOLD) {
        const verseSim = hybridScore(normalize(firstVerseText(lied)), query) *
            FIRST_VERSE_PENALTY;
        if (verseSim > titleSim) {
            textSim = verseSim;
            usedFallback = true;
        }
    }
    score += textSim * 0.9;
    if (textSim > 0.4) {
        reason.push(
            `${usedFallback ? 'Strophe 1' : 'Titel'} ~ ${(textSim * 100).toFixed(0)}%`,
        );
    }
    return { lied, score, textSim, reason: reason.join(', ') };
}

async function rankLiederAsync(parsed, onProgress) {
    const all = matchableLieder.value;
    const query = parsed.normalizedBase;
    const scored = [];
    const CHUNK = 25;
    let best = { score: 0, lied: null };
    for (let i = 0; i < all.length; i++) {
        const result = scoreLied(all[i], parsed, query);
        scored.push(result);
        if (result.score > best.score) best = { score: result.score, lied: result.lied };
        if ((i + 1) % CHUNK === 0 || i === all.length - 1) {
            onProgress?.(i + 1, best);
            await new Promise((r) => setTimeout(r, 0));
        }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 5);
}

// --- Choralbuchsätze (Issue #108) --------------------------------------------
// Ein Choralbuchsatz gehört nicht an ein Lied, sondern an die Melodie
// (melodie.choralbuchNoten) und gilt damit für alle Lieder auf ihr. Ob ein PDF
// Gesangbuch- oder Choralbuchsatz ist, entscheidet das Seitenformat
// (notenPdfKind.js); in der Queue ist das kind 'pdf' bzw. 'choralbuch'.

// Melodie über „<Choralbuchnummer> <Titel>.pdf" bestimmen (titleMatch.js):
// Die Nummer entscheidet, der Titel wird nur gegengeprüft.
function matchMelodie(parsed) {
    return matchChoralbuchMelodie(parsed, store.melodies, store.gesangbuchlieder);
}

// Items, die an die Melodie statt ans Lied gehen: der Choralbuchsatz als PDF
// (choralbuchNoten) und seine Finale-Quelldatei (choralbuchFinaleFile).
const MELODIE_KINDS = ['choralbuch', 'choralbuch_finale'];

function isMelodieItem(item) {
    return MELODIE_KINDS.includes(item?.kind);
}

// Alle Hinweise eines Items: zum PDF selbst und – beim Choralbuchsatz bzw.
// Choralbuch-Finale – zur Melodie-Zuordnung.
function itemWarnings(item) {
    const own = item.pdfInfo?.warnings || [];
    return isMelodieItem(item) ? [...own, ...(item.melodieWarnings || [])] : own;
}

async function inspectPdf(file) {
    try {
        const info = await inspectNotenPdfFile(file);
        return { ...classifyNotenPdf(info), previewUrl: info.previewUrl };
    } catch (e) {
        console.warn('PDF konnte nicht analysiert werden', file.name, e);
        return {
            kind: PDF_KIND_GESANGBUCH,
            confidence: 'vermutet',
            format: 'unbekannt',
            reasons: ['PDF konnte nicht gelesen werden – als Gesangbuchsatz angenommen'],
            warnings: [e?.message || String(e)],
            previewUrl: null,
        };
    }
}

// Gesangbuch- ↔ Choralbuchsatz per Hand umschalten, falls die Erkennung
// danebenliegt. Beide Zuordnungen (Lied und Melodie) wurden beim Hinzufügen
// schon berechnet, der Wechsel ist also sofort da.
function setPdfKind(item, pdfKind) {
    if (!item.pdfInfo || ['uploading', 'done'].includes(item.status)) return;
    const kind = pdfKind === PDF_KIND_CHORALBUCH ? 'choralbuch' : 'pdf';
    if (item.kind === kind) return;
    item.kind = kind;
    item.page = kind === 'pdf' ? item.parsed.page : null;
    item.kindManual = pdfKind !== item.pdfInfo.kind;
    item.conflictChoice = null;
    item.status = 'unmatched';
    refreshItemStatus(item);
    // Eine gleichnamige Finale-Datei folgt dem PDF (sofern nicht per Hand gesetzt).
    pairFinaleWithPdf();
    sortQueue();
}

function pdfKindOf(item) {
    return item.kind === 'choralbuch' ? PDF_KIND_CHORALBUCH : PDF_KIND_GESANGBUCH;
}

// --- Choralbuch-Finale ---------------------------------------------------------
// Eine .musx/.mus ist entweder der Gesangbuchsatz eines Lieds (finale_file) oder
// der Choralbuchsatz einer Melodie (melodie.choralbuchFinaleFile). In der Queue
// ist das kind 'finale' bzw. 'choralbuch_finale'; item.finaleInfo hält, wie es
// erkannt wurde.

function finaleKindLabel(kind) {
    return kind === 'choralbuch_finale' ? 'Choralbuch-Finale' : 'Gesangbuch-Finale';
}

function applyFinaleKind(item, kind) {
    item.kind = kind;
    item.conflictChoice = null;
    item.status = 'unmatched';
    refreshItemStatus(item);
}

// Per Hand zwischen Gesangbuch- und Choralbuch-Finale umschalten.
function setFinaleKind(item, kind) {
    if (!item.finaleInfo || ['uploading', 'done'].includes(item.status)) return;
    if (item.kind === kind) return;
    // Per Hand gesetzt: ein gleichnamiges PDF überstimmt das nicht mehr.
    item.kindManual = true;
    applyFinaleKind(item, kind);
    sortQueue();
}

// Wie sicher die Erkennung ist: Ein gleichnamiges PDF macht sie sicher.
function finaleConfidence(item) {
    if (!item.finaleInfo) return null;
    return item.finaleInfo.pairedPdf ? 'sicher' : item.finaleInfo.confidence;
}

function finaleReasons(item) {
    if (!item.finaleInfo) return [];
    if (item.finaleInfo.pairedPdf) {
        return [
            `Gleichnamiges PDF „${item.finaleInfo.pairedPdf}" ist ein ` +
                (item.kind === 'choralbuch_finale' ? 'Choralbuchsatz' : 'Gesangbuchsatz'),
        ];
    }
    return item.finaleInfo.reasons;
}

function finalePairKey(parsed) {
    return `${parsed.liednummer || ''}|${parsed.normalizedBase}`;
}

// Liegt ein gleichnamiges PDF in der Queue, entscheidet dessen Format-Erkennung
// auch über die Finale-Datei – sie ist die Quelle genau dieses Satzes. Beim
// Choralbuchsatz übernimmt sie dessen Melodie. Per Hand gesetzte Finale-Items
// und solche, die schon hochgeladen werden, bleiben unberührt.
function pairFinaleWithPdf() {
    const pdfByKey = new Map();
    queue.value.forEach((q) => {
        if (q.pdfInfo) pdfByKey.set(finalePairKey(q.parsed), q);
    });
    queue.value.forEach((q) => {
        if (!q.finaleInfo || q.kindManual) return;
        if (['uploading', 'done', 'skipped'].includes(q.status)) return;
        const pdf = pdfByKey.get(finalePairKey(q.parsed));
        const kind = pdf
            ? pdf.kind === 'choralbuch'
                ? 'choralbuch_finale'
                : 'finale'
            : q.finaleInfo.kind;
        q.finaleInfo.pairedPdf = pdf ? pdf.name : null;
        const melodieId = kind === 'choralbuch_finale' && pdf?.melodieId ? pdf.melodieId : q.melodieId;
        if (q.kind === kind && q.melodieId === melodieId) return;
        q.melodieId = melodieId;
        applyFinaleKind(q, kind);
    });
}

function lookupMelodie(id) {
    if (!id) return null;
    return store.melodies.find((m) => m.id === id) || null;
}

function setMelodie(item, melodie) {
    item.melodieId = melodie?.id || null;
    item.conflictChoice = null;
    refreshItemStatus(item);
    sortQueue();
}

const melodieAutocompleteItems = computed(() =>
    store.melodies.map((m) => ({
        id: m.id,
        title: `${m.choralbuchNummer ? `${m.choralbuchNummer} · ` : ''}${m.titel || ''}`,
        subtitle: m.choralbuchNummer
            ? `Choralbuch-Nr. ${m.choralbuchNummer}`
            : 'ohne Choralbuchnummer',
    })),
);

// Lieder, die auf einer Melodie gesungen werden – zur Kontrolle im Gruppenkopf,
// weil der Choralbuchsatz oft einen Liedtitel statt des Melodietitels trägt.
function liederAufMelodie(melodieId) {
    if (!melodieId) return [];
    return store.gesangbuchlieder.filter((l) => l.melodieId === melodieId);
}

function melodieAdminUrl(melodieId) {
    return `${import.meta.env.VITE_BACKEND_URL}/admin/content/melodie/${melodieId}`;
}

// Die Queue-Id, an die ein Item hochgeladen wird: Lied oder (Choralbuch) Melodie.
function targetId(item) {
    return isMelodieItem(item) ? item.melodieId : item.liedId;
}

function pdfPoolKey(parsed) {
    return `${parsed.normalizedBase}|${parsed.page}`;
}

// Verknüpft jede SVG mit einem gleichnamigen PDF aus der Queue, damit die SVG
// optional (auf Knopfdruck) am PDF-Layout ausgerichtet werden kann (Issue #19).
// Die Ausrichtung läuft nicht mehr automatisch beim Hinzufügen.
function pairSvgWithPdf() {
    const pdfByKey = new Map();
    queue.value.forEach((q) => {
        if (q.kind === 'pdf') pdfByKey.set(pdfPoolKey(q.parsed), q);
    });
    queue.value.forEach((q) => {
        if (q.kind !== 'svg' || q.referencePdf) return;
        const pdf = pdfByKey.get(pdfPoolKey(q.parsed));
        if (pdf) {
            q.referencePdf = { file: pdf.file, name: pdf.file.name, parsed: pdf.parsed };
        }
    });
}

// Startet die PDF-Ausrichtung einer SVG auf Knopfdruck (Issue #19). Der Status
// wird über die bestehenden Chips angezeigt; ist die Analyse fertig, lässt sich
// das Ergebnis im Dialog öffnen.
function triggerPdfAlign(item) {
    if (item.kind !== 'svg' || !item.referencePdf) return;
    if (item.pdfAlign?.status === 'running') return;
    item.pdfAlign = { status: 'pending' };
    runPdfAlignWorker();
}

async function addFiles(files) {
    const arr = Array.from(files)
        .map((f) => ({ file: f, kind: detectKind(f.name) }))
        .filter((x) => x.kind);
    if (arr.length === 0) return;
    // SVG, PDF und MXL werden allesamt eigenständige Queue-Items (Issue #19 –
    // PDFs sind nicht mehr nur Layout-Referenz, sondern das Notenbild selbst).
    const candidateTotal = matchableLieder.value.length;
    console.log('[matching] starting', { files: arr.length, candidates: candidateTotal });
    matching_progress.value = {
        active: true,
        fileIndex: 0,
        fileTotal: arr.length,
        currentFile: '',
        candidateIndex: 0,
        candidateTotal,
        bestLabel: '',
        bestScore: 0,
    };
    try {
        for (let i = 0; i < arr.length; i++) {
            const { file } = arr[i];
            let { kind } = arr[i];
            matching_progress.value.fileIndex = i + 1;
            matching_progress.value.currentFile = file.name;
            matching_progress.value.candidateIndex = 0;
            matching_progress.value.bestLabel = '';
            matching_progress.value.bestScore = 0;
            const parsed = parseFilename(file.name);
            // PDF: erst am Format erkennen, ob Gesangbuch- oder Choralbuchsatz.
            let pdfInfo = null;
            let melodieMatch = null;
            if (kind === 'pdf') {
                pdfInfo = await inspectPdf(file);
                if (pdfInfo.kind === PDF_KIND_CHORALBUCH) kind = 'choralbuch';
                melodieMatch = matchMelodie(parsed);
            }
            // Finale: Melodie ebenfalls vorschlagen; ob Gesangbuch- oder
            // Choralbuch-Finale, wird nach dem Lied-Ranking entschieden.
            if (kind === 'finale') melodieMatch = matchMelodie(parsed);
            console.log('[matching] START', {
                fileIndex: matching_progress.value.fileIndex,
                fileTotal: matching_progress.value.fileTotal,
                candidateIndex: matching_progress.value.candidateIndex,
                candidateTotal: matching_progress.value.candidateTotal,
                percent: matching_progress_percent.value,
                file: file.name,
            });
            const suggestions = await rankLiederAsync(parsed, (n, best) => {
                matching_progress.value.candidateIndex = n;
                matching_progress.value.bestLabel = best?.lied?.titel || '';
                matching_progress.value.bestScore = best?.score || 0;
            });
            console.log('[matching] END', {
                fileIndex: matching_progress.value.fileIndex,
                fileTotal: matching_progress.value.fileTotal,
                candidateIndex: matching_progress.value.candidateIndex,
                candidateTotal: matching_progress.value.candidateTotal,
                percent: matching_progress_percent.value,
                file: file.name,
                top: suggestions[0] && {
                    titel: suggestions[0].lied.titel,
                    score: +suggestions[0].score.toFixed(3),
                },
            });
            const top = suggestions[0];
            const autoMatch = top && top.score >= AUTO_MATCH_THRESHOLD ? top.lied : null;
            let finaleInfo = null;
            if (kind === 'finale') {
                const guess = guessFinaleTarget(parsed, top, melodieMatch);
                finaleInfo = {
                    kind: guess.target === 'choralbuch' ? 'choralbuch_finale' : 'finale',
                    confidence: guess.confidence,
                    reasons: guess.reasons,
                    pairedPdf: null,
                };
                kind = finaleInfo.kind;
            }
            // SVG: Object-URL der Datei; PDF: gerenderte erste Seite (Data-URL).
            const previewUrl =
                kind === 'svg' ? URL.createObjectURL(file) : pdfInfo?.previewUrl || null;
            const item = {
                uid: nextUid(),
                kind,
                file,
                name: file.name,
                previewUrl,
                parsed,
                // Seite betrifft nur das PDF-Notenbild; SVG/MXL/Finale/MIDI und der
                // Choralbuchsatz haben eigene Felder.
                page: ['mxl', 'finale', 'midi', 'choralbuch', 'choralbuch_finale'].includes(kind)
                    ? null
                    : parsed.page,
                // MIDI-Trio-Slot (Vorspiel/Strophe/Ausleitung); ohne Suffix -> Strophe.
                midiVariant: kind === 'midi' ? parsed.midiVariant || 'main' : null,
                // Erkennung Gesangbuch-/Choralbuchsatz (nur PDFs) und ob per Hand
                // davon abgewichen wurde.
                pdfInfo: pdfInfo && {
                    kind: pdfInfo.kind,
                    confidence: pdfInfo.confidence,
                    format: pdfInfo.format,
                    reasons: pdfInfo.reasons,
                    warnings: pdfInfo.warnings,
                },
                // Erkennung Gesangbuch-/Choralbuch-Finale (nur .musx/.mus).
                finaleInfo,
                kindManual: false,
                liedId: autoMatch?.id || null,
                suggestions,
                melodieId: melodieMatch?.melodie?.id || null,
                melodieSuggestions: melodieMatch?.suggestions || [],
                melodieWarnings: melodieMatch?.warnings || [],
                status: 'unmatched',
                conflictChoice: null,
                errorMessage: '',
                uploadedFileId: null,
                scan: kind === 'svg' ? { status: 'pending' } : null,
            };
            queue.value.push(item);
            if (targetId(item)) refreshItemStatus(item);
        }
    } finally {
        matching_progress.value.active = false;
    }
    // SVG <-> PDF paaren, damit die SVG optional am PDF ausgerichtet werden kann.
    pairSvgWithPdf();
    // Finale-Datei folgt einem gleichnamigen PDF (Gesangbuch- vs. Choralbuchsatz).
    pairFinaleWithPdf();
    sortQueue();
    if (queue.value.length > 0) dropbox_collapsed.value = true;
    runScanWorker();
}

function refreshItemStatus(item) {
    if (['uploading', 'done', 'skipped', 'error'].includes(item.status)) return;
    if (!targetId(item)) {
        item.status = 'unmatched';
        return;
    }
    const wasConflict = item.status === 'conflict';
    if (targetHasFile(item) && !item.conflictChoice) {
        item.status = 'conflict';
        if (!wasConflict || !item.uploadedEquality) queueEqualityCheck(item);
    } else {
        item.status = 'matched';
        item.uploadedEquality = null;
    }
}

function refreshAllStatuses() {
    queue.value.forEach(refreshItemStatus);
}

function sortQueue() {
    queue.value.sort((a, b) => {
        // Same lied: SVGs (by page) before MXL
        const aLied = a.liedId || -1;
        const bLied = b.liedId || -1;
        if (aLied !== bLied) {
            if (a.liedId && b.liedId) return aLied - bLied;
            if (a.liedId) return -1;
            if (b.liedId) return 1;
        }
        if (a.kind !== b.kind) return a.kind === 'svg' ? -1 : 1;
        if (a.kind === 'svg') return (a.page || 0) - (b.page || 0);
        return 0;
    });
}

function onDrop(e) {
    e.preventDefault();
    drag_over.value = false;
    if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
}

function onPickFiles(e) {
    if (e.target.files?.length) addFiles(e.target.files);
    e.target.value = '';
}

function removeQueueItem(uid) {
    const item = queue.value.find((q) => q.uid === uid);
    if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
    queue.value = queue.value.filter((q) => q.uid !== uid);
    if (queue.value.length === 0) dropbox_collapsed.value = false;
}

function setLied(item, lied) {
    item.liedId = lied?.id || null;
    item.conflictChoice = null;
    refreshItemStatus(item);
    sortQueue();
}

function togglePage(item) {
    // Seite 1/2 betrifft nur das PDF-Notenbild (notentext / notentext_seite2).
    if (item.kind !== 'pdf') return;
    if (['uploading', 'done'].includes(item.status)) return;
    item.page = item.page === 1 ? 2 : 1;
    item.conflictChoice = null;
    refreshItemStatus(item);
}

function setMidiVariant(item, variant) {
    // Intro/Main/Outro betrifft nur MIDI (midi_intro / midi_main / midi_outro).
    if (item.kind !== 'midi' || !MIDI_VARIANTS.includes(variant)) return;
    if (['uploading', 'done'].includes(item.status)) return;
    if (item.midiVariant === variant) return;
    item.midiVariant = variant;
    item.conflictChoice = null;
    refreshItemStatus(item);
}

function applyConflictChoice(item, choice) {
    item.conflictChoice = choice;
    if (choice === 'swap') {
        if (item.kind !== 'pdf') return;
        item.page = item.page === 1 ? 2 : 1;
        item.conflictChoice = null;
        refreshItemStatus(item);
    } else if (choice === 'skip') {
        item.status = 'skipped';
    } else if (choice === 'overwrite') {
        item.status = 'matched';
    }
}

function applyConflictChoiceToAll(choice) {
    queue.value.forEach((item) => {
        if (item.status === 'conflict') applyConflictChoice(item, choice);
    });
}

function lookupLied(id) {
    return store.gesangbuchlieder.find((l) => l.id === id);
}

// Liegt im Zielfeld (Lied bzw. Melodie) schon eine Datei? -> Konflikt.
function targetHasFile(item) {
    if (isMelodieItem(item)) {
        const { field } = fieldFor(item);
        return !!lookupMelodie(item.melodieId)?.[field];
    }
    return liedHasField(lookupLied(item.liedId), item);
}

function liedHasField(lied, item) {
    if (!lied) return false;
    if (item.kind === 'mxl') return !!lied.notentext_mxml;
    if (item.kind === 'finale') return !!lied.finale_file;
    if (item.kind === 'midi') return !!lied[`midi_${item.midiVariant || 'main'}`];
    // SVG -> eigenes Feld (Issue #19); PDF -> notentext / notentext_seite2
    if (item.kind === 'svg') return !!lied.notentext_svg;
    return item.page === 2 ? !!lied.notentext_seite2 : !!lied.notentext;
}

function fieldFor(item) {
    // Choralbuchsatz -> Feld auf der Melodie (nicht auf dem Lied).
    if (item.kind === 'choralbuch') {
        return { field: 'choralbuchNoten', fileField: 'choralbuch_noten_file' };
    }
    // Finale-Quelldatei des Choralbuchsatzes -> ebenfalls an die Melodie.
    if (item.kind === 'choralbuch_finale') {
        return { field: 'choralbuchFinaleFile', fileField: 'choralbuch_finale_file' };
    }
    if (item.kind === 'mxl') {
        return { field: 'notentext_mxml', fileField: 'notentext_mxml_file' };
    }
    // Finale-Quelldatei (.musx/.mus) landet in finale_file.
    if (item.kind === 'finale') {
        return { field: 'finale_file', fileField: 'finale_file_file' };
    }
    // MIDI-Trio: je nach Variante in midi_intro / midi_main / midi_outro.
    if (item.kind === 'midi') {
        const v = item.midiVariant || 'main';
        return { field: `midi_${v}`, fileField: `midi_${v}_file` };
    }
    // Die gebackene SVG landet in notentext_svg, das PDF-Notenbild in
    // notentext / notentext_seite2 (Issue #19).
    if (item.kind === 'svg') {
        return { field: 'notentext_svg', fileField: 'notentext_svg_file' };
    }
    return item.page === 2
        ? { field: 'notentext_seite2', fileField: 'notentext_seite2_file' }
        : { field: 'notentext', fileField: 'notentext_file' };
}

function liedAutocompleteItems() {
    return store.gesangbuchlieder.map((l) => ({
        id: l.id,
        title: `${l.liednummer2026 || l.liednummer2000 || ''} ${l.titel || ''}`.trim(),
        subtitle: `Status: ${l.status || '–'}`,
    }));
}

function readFileAsText(file) {
    return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = reject;
        r.readAsText(file);
    });
}

async function bakeFileToBlob(file, options = {}) {
    let svgText = await readFileAsText(file);
    if (options.pdfCorrections && options.pdfCorrections.size > 0) {
        svgText = await applyCorrections(svgText, options.pdfCorrections);
    }
    const { svgString, bakedCount, totalTexts } = await bakeSvgString(svgText);
    const blob = new Blob([svgString], { type: 'image/svg+xml' });
    return { blob, bakedCount, totalTexts };
}

// Directus folder these uploads land in. When unset, files go to the instance
// default (root) — keeps local dev working against a Directus without this folder.
const NOTENTEXT_FOLDER_ID = import.meta.env.VITE_NOTENTEXT_FOLDER_ID;
// Finale-Quelldateien (.musx/.mus) bekommen einen eigenen Ordner, getrennt von
// den Notenbildern (SVG/PDF/MXL). Per Env überschreibbar, sonst fester Ordner.
const FINALE_FOLDER_ID =
    import.meta.env.VITE_FINALE_FOLDER_ID || 'b3a03c46-937e-4560-8233-3badf8dac706';
// MIDI-Dateien (.mid/.midi) bekommen ebenfalls einen eigenen Ordner.
const MIDI_FOLDER_ID =
    import.meta.env.VITE_MIDI_FOLDER_ID || 'd0d76c68-87fe-4c23-a799-753d38f584c5';

// Choralbuchsätze (PDF) in den eigenen Ordner „Choralbuchsätze".
const CHORALBUCH_FOLDER_ID =
    import.meta.env.VITE_CHORALBUCH_FOLDER_ID || 'a5e970e1-df58-4d9d-aab8-c4a30487cf1a';

// Finale-Quelldateien der Choralbuchsätze: eigener Ordner „ChoralbuchFinaleFiles".
const CHORALBUCH_FINALE_FOLDER_ID =
    import.meta.env.VITE_CHORALBUCH_FINALE_FOLDER_ID || '48ed5a1d-7b24-41b6-91da-f65f63f0e3b7';

function folderForItem(item) {
    if (item.kind === 'choralbuch') return CHORALBUCH_FOLDER_ID;
    if (item.kind === 'choralbuch_finale') return CHORALBUCH_FINALE_FOLDER_ID;
    if (item.kind === 'finale') return FINALE_FOLDER_ID;
    if (item.kind === 'midi') return MIDI_FOLDER_ID;
    return NOTENTEXT_FOLDER_ID;
}

async function uploadBlob(blob, filename, displayName, folderId) {
    const formData = new FormData();
    formData.append('title', displayName);
    // Metadata fields must precede `file` so Directus applies them to the upload.
    if (folderId) formData.append('folder', folderId);
    formData.append('file', blob, filename);
    const resp = await axios.post(`${import.meta.env.VITE_BACKEND_URL}/files`, formData);
    return resp.data.data;
}

async function patchLiedField(liedId, field, fileId, extraFields = null) {
    const payload = { [field]: fileId };
    // Optionale Zusatzfelder (z. B. notentext_uploaded_at für Issue #22).
    if (extraFields && typeof extraFields === 'object') Object.assign(payload, extraFields);
    const resp = await axios.patch(
        `${import.meta.env.VITE_BACKEND_URL}/items/gesangbuchlied/${liedId}`,
        payload,
    );
    return resp.data.data;
}

// Choralbuchsatz bzw. dessen Finale-Datei hochladen und an die Melodie hängen
// (Issue #108). Kein Fingerabdruck und kein notentext_uploaded_at – beides
// betrifft nur den Gesangbuch-Notentext.
async function processMelodieItem(item) {
    const melodie = lookupMelodie(item.melodieId);
    if (!melodie) {
        item.status = item.melodieId ? 'error' : 'unmatched';
        item.errorMessage = item.melodieId ? 'Melodie nicht gefunden' : 'Keine Melodie zugeordnet';
        return;
    }
    if (item.conflictChoice === 'skip') {
        item.status = 'skipped';
        return;
    }
    if (targetHasFile(item) && item.conflictChoice !== 'overwrite') {
        item.status = 'conflict';
        return;
    }
    item.status = 'uploading';
    item.errorMessage = '';
    try {
        const uploaded = await uploadBlob(item.file, item.file.name, item.name, folderForItem(item));
        item.uploadedFileId = uploaded.id;
        const { field, fileField } = fieldFor(item);
        await axios.patch(`${import.meta.env.VITE_BACKEND_URL}/items/melodie/${melodie.id}`, {
            [field]: uploaded.id,
        });
        store.file.push(uploaded);
        // Die Lieder zeigen auf dasselbe Melodie-Objekt, das Karussell sieht
        // den neuen Satz also sofort.
        melodie[field] = uploaded.id;
        melodie[fileField] = uploaded;
        item.status = 'done';
    } catch (e) {
        item.status = 'error';
        item.errorMessage = e?.response?.data?.errors?.[0]?.message || e.message || String(e);
    }
}

async function processItem(item) {
    if (isMelodieItem(item)) return processMelodieItem(item);
    if (!item.liedId) {
        item.status = 'unmatched';
        item.errorMessage = 'Kein Lied zugeordnet';
        return;
    }
    const lied = lookupLied(item.liedId);
    if (!lied) {
        item.status = 'error';
        item.errorMessage = 'Lied nicht gefunden';
        return;
    }
    if (item.conflictChoice === 'skip') {
        item.status = 'skipped';
        return;
    }
    if (liedHasField(lied, item) && item.conflictChoice !== 'overwrite') {
        item.status = 'conflict';
        return;
    }

    item.status = 'uploading';
    item.errorMessage = '';
    try {
        let uploaded;
        if (item.kind === 'svg' && bake_on_upload.value) {
            // If the dialog has produced edited corrections (locallyModified)
            // we trust item.file as-is. Otherwise apply the PDF auto-align
            // corrections (if any) before baking.
            const corrections =
                !item.locallyModified && item.pdfAlign?.status === 'done'
                    ? item.pdfAlign.corrections
                    : null;
            const { blob, bakedCount, totalTexts } = await bakeFileToBlob(item.file, {
                pdfCorrections: corrections,
            });
            item.bakedCount = bakedCount;
            item.totalTexts = totalTexts;
            uploaded = await uploadBlob(blob, item.file.name, item.name, folderForItem(item));
        } else {
            uploaded = await uploadBlob(
                item.file,
                item.file.name,
                item.name,
                folderForItem(item),
            );
        }
        item.uploadedFileId = uploaded.id;
        const { field, fileField } = fieldFor(item);
        // Beim Hochladen eines PDF-Notenbilds (Seite 1/2) den Upload-Zeitpunkt
        // mitschreiben, damit der Notentext-Export erkennt, welche Lieder seit
        // dem letzten Export neue Noten erhalten haben (Issue #22). SVG ->
        // notentext_svg bumpt notentext_uploaded_at NICHT.
        const notesUploadedAt = item.kind === 'pdf' ? new Date().toISOString() : null;
        const extra = notesUploadedAt ? { notentext_uploaded_at: notesUploadedAt } : {};

        // Fingerabdruck der Noten-Glyphen mitschreiben: Damit prüft der
        // Druck-Check, ob im Satz wirklich dieser Notensatz steht – und ob er
        // vollständig gedruckt wurde (printNotenCheck.js). Ohne ihn müsste er
        // die Noten-PDF jedes Liedes einzeln nachladen.
        //
        // Nur für `notentext`: Der Wert gehört zu genau dieser Datei (er trägt
        // ihre Id) und wird zusammen mit ihr gesetzt – so kann er nicht
        // veralten. Schlägt es fehl, ist das kein Grund, den Upload scheitern zu
        // lassen: Der Check lädt die PDF dann eben nach.
        if (field === 'notentext') {
            try {
                extra.notentext_fingerprint = await fingerprintFromFile(item.file, uploaded.id);
            } catch (e) {
                console.warn('Notensatz-Fingerabdruck konnte nicht berechnet werden', e);
            }
        }

        await patchLiedField(item.liedId, field, uploaded.id, extra);
        // sync local store
        store.file.push(uploaded);
        const idx = store.gesangbuchlied.findIndex((l) => l.id === item.liedId);
        if (idx !== -1) {
            store.gesangbuchlied[idx][field] = uploaded.id;
            store.gesangbuchlied[idx][fileField] = uploaded;
            if (notesUploadedAt) {
                store.gesangbuchlied[idx].notentext_uploaded_at = notesUploadedAt;
            }
            if (extra.notentext_fingerprint) {
                store.gesangbuchlied[idx].notentext_fingerprint = extra.notentext_fingerprint;
            }
        }
        item.status = 'done';
    } catch (e) {
        item.status = 'error';
        item.errorMessage = e?.response?.data?.errors?.[0]?.message || e.message || String(e);
    }
}

async function uploadAll() {
    uploading_all.value = true;
    for (const item of queue.value) {
        if (item.status === 'done' || item.status === 'skipped') continue;
        if (!targetId(item)) continue;
        if (item.status === 'conflict' && !item.conflictChoice) continue;
        await processItem(item);
    }
    uploading_all.value = false;
    if (queue.value.every((q) => q.status === 'done' || q.status === 'skipped')) {
        summary_open.value = true;
    }
}

const stats = computed(() => {
    const total = queue.value.length;
    const done = queue.value.filter((q) => q.status === 'done').length;
    const skipped = queue.value.filter((q) => q.status === 'skipped').length;
    const error = queue.value.filter((q) => q.status === 'error').length;
    const conflict = queue.value.filter((q) => q.status === 'conflict').length;
    const unmatched = queue.value.filter((q) => q.status === 'unmatched').length;
    const matched = queue.value.filter((q) => q.status === 'matched').length;
    const bake_warn = queue.value.filter((q) => q.scan?.severity?.level === 'warn').length;
    const bake_fail = queue.value.filter((q) => q.scan?.severity?.level === 'fail').length;
    const bake_scanning = queue.value.filter(
        (q) => q.scan?.status === 'pending' || q.scan?.status === 'scanning',
    ).length;
    const ready = matched;
    // Erkennung der PDFs: wie viele Gesangbuch-/Choralbuchsätze, wie viele unsicher.
    const pdfs = queue.value.filter((q) => q.pdfInfo);
    const pdf_gesangbuch = pdfs.filter((q) => q.kind === 'pdf').length;
    const pdf_choralbuch = pdfs.filter((q) => q.kind === 'choralbuch').length;
    const pdf_unsure = pdfs.filter(
        (q) => !q.kindManual && q.pdfInfo.confidence !== 'sicher',
    ).length;
    const pdf_warn = pdfs.filter((q) => itemWarnings(q).length).length;
    return {
        pdf_total: pdfs.length,
        pdf_gesangbuch,
        pdf_choralbuch,
        pdf_unsure,
        pdf_warn,
        total,
        done,
        skipped,
        error,
        conflict,
        unmatched,
        ready,
        bake_warn,
        bake_fail,
        bake_scanning,
    };
});


const GROUP_COLORS = [
    '#1976D2', // blue
    '#7B1FA2', // purple
    '#388E3C', // green
    '#F57C00', // orange
    '#C2185B', // pink
    '#0097A7', // teal
    '#5D4037', // brown
];

function groupColor(liedId) {
    if (!liedId) return null;
    return GROUP_COLORS[liedId % GROUP_COLORS.length];
}

function sortItemsForGroup(items) {
    return [...items].sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'svg' ? -1 : 1;
        if (a.kind === 'svg') return (a.page || 0) - (b.page || 0) || a.uid - b.uid;
        if (a.kind === 'midi') {
            const oa = MIDI_VARIANT_ORDER[a.midiVariant] ?? 9;
            const ob = MIDI_VARIANT_ORDER[b.midiVariant] ?? 9;
            return oa - ob || a.uid - b.uid;
        }
        return a.uid - b.uid;
    });
}

const groups = computed(() => {
    const byLied = new Map();
    const byMelodie = new Map();
    const unmatched = [];
    for (const item of queue.value) {
        if (isMelodieItem(item)) {
            if (item.melodieId) {
                if (!byMelodie.has(item.melodieId)) byMelodie.set(item.melodieId, []);
                byMelodie.get(item.melodieId).push(item);
            } else {
                unmatched.push(item);
            }
        } else if (item.liedId) {
            if (!byLied.has(item.liedId)) byLied.set(item.liedId, []);
            byLied.get(item.liedId).push(item);
        } else {
            unmatched.push(item);
        }
    }
    const result = [];
    const liedIds = Array.from(byLied.keys()).sort((a, b) => {
        const la = lookupLied(a);
        const lb = lookupLied(b);
        const na = parseInt(la?.liednummer2026 || la?.liednummer2000 || '0', 10);
        const nb = parseInt(lb?.liednummer2026 || lb?.liednummer2000 || '0', 10);
        if (na && nb && na !== nb) return na - nb;
        return a - b;
    });
    for (const liedId of liedIds) {
        const items = sortItemsForGroup(byLied.get(liedId));
        result.push({
            key: `lied-${liedId}`,
            kind: 'matched',
            liedId,
            lied: lookupLied(liedId),
            items,
        });
    }
    // Choralbuchsätze nach den Liedern, sortiert nach Choralbuchnummer.
    const melodieIds = Array.from(byMelodie.keys()).sort((a, b) => {
        const na = Number(lookupMelodie(a)?.choralbuchNummer) || Infinity;
        const nb = Number(lookupMelodie(b)?.choralbuchNummer) || Infinity;
        return na - nb || a - b;
    });
    for (const melodieId of melodieIds) {
        result.push({
            key: `melodie-${melodieId}`,
            kind: 'melodie',
            melodieId,
            melodie: lookupMelodie(melodieId),
            items: byMelodie.get(melodieId).sort((a, b) => a.uid - b.uid),
        });
    }
    for (const item of unmatched) {
        result.push({ key: `unmatched-${item.uid}`, kind: 'unmatched', items: [item] });
    }
    return result;
});

const editing_group_key = ref(null);

function startEditLied(group) {
    editing_group_key.value = group.key;
}

function cancelEditLied() {
    editing_group_key.value = null;
}

function setGroupLied(group, lied) {
    const newId = lied?.id || null;
    for (const item of group.items) {
        if (['uploading', 'done'].includes(item.status)) continue;
        item.liedId = newId;
        item.conflictChoice = null;
        refreshItemStatus(item);
    }
    editing_group_key.value = null;
    sortQueue();
}

function setGroupMelodie(group, melodie) {
    const newId = melodie?.id || null;
    for (const item of group.items) {
        if (['uploading', 'done'].includes(item.status)) continue;
        item.melodieId = newId;
        item.conflictChoice = null;
        refreshItemStatus(item);
    }
    editing_group_key.value = null;
    sortQueue();
}

function detachItem(item) {
    if (['uploading', 'done'].includes(item.status)) return;
    if (isMelodieItem(item)) {
        item.melodieId = null;
        item.conflictChoice = null;
        refreshItemStatus(item);
        sortQueue();
        return;
    }
    item.liedId = null;
    item.conflictChoice = null;
    refreshItemStatus(item);
    sortQueue();
}

function showPageToggle(item, group) {
    // Seite 1/2 betrifft nur das PDF-Notenbild (notentext / notentext_seite2).
    if (item.kind !== 'pdf') return false;
    if (item.page === 2) return true;
    if (item.parsed?.page === 2) return true;
    const pdfCount = group?.items?.filter((i) => i.kind === 'pdf').length ?? 0;
    if (pdfCount > 1) return true;
    return false;
}

const can_upload_any = computed(
    () =>
        !uploading_all.value &&
        queue.value.some((q) => q.status === 'matched' || (q.status === 'conflict' && q.conflictChoice)),
);

watch(queue, () => {
    if (queue.value.length === 0) summary_open.value = false;
}, { deep: true });

watch(
    () =>
        queue.value
            .map((q) => `${q.kind}|${q.liedId}|${q.melodieId}|${q.page}|${q.midiVariant}`)
            .join(','),
    () => refreshAllStatuses(),
);

function statusColor(status) {
    return {
        matched: 'success',
        unmatched: 'warning',
        conflict: 'error',
        uploading: 'info',
        done: 'success',
        error: 'error',
        skipped: 'grey',
    }[status] || 'grey';
}

function statusLabel(status) {
    return {
        matched: 'Bereit',
        unmatched: 'Lied wählen',
        conflict: 'Konflikt',
        uploading: 'Lade hoch…',
        done: 'Fertig',
        error: 'Fehler',
        skipped: 'Übersprungen',
    }[status] || status;
}

function clearDone() {
    queue.value = queue.value.filter((q) => q.status !== 'done' && q.status !== 'skipped');
}

function clearAll() {
    queue.value.forEach((q) => q.previewUrl && URL.revokeObjectURL(q.previewUrl));
    queue.value = [];
    summary_open.value = false;
    dropbox_collapsed.value = false;
}

function buildSummaryText() {
    const lines = [];
    lines.push(`Notentext-Upload — ${new Date().toLocaleString('de-DE')}`);
    lines.push('');
    const done = queue.value.filter((q) => q.status === 'done');
    if (done.length) {
        lines.push(`Hochgeladen (${done.length}):`);
        done.forEach((q) => {
            if (isMelodieItem(q)) {
                const m = lookupMelodie(q.melodieId);
                const what = q.kind === 'choralbuch' ? 'Choralbuchsatz' : 'Choralbuch-Finale';
                lines.push(
                    `  • Melodie „${m?.titel || ''}" (Choralbuch-Nr. ${m?.choralbuchNummer ?? '–'}) – ${what} (${q.name})`,
                );
                return;
            }
            const lied = lookupLied(q.liedId);
            const kindLabel =
                q.kind === 'mxl'
                    ? 'MusicXML'
                    : q.kind === 'svg'
                        ? 'SVG'
                        : q.kind === 'finale'
                            ? 'Gesangbuch-Finale'
                            : q.kind === 'midi'
                                ? `MIDI ${midiVariantLabel(q.midiVariant)}`
                                : `Gesangbuchsatz Seite ${q.page}`;
            lines.push(
                `  • Lied ${lied?.liednummer2026 || lied?.liednummer2000 || '–'} „${lied?.titel || ''}" – ${kindLabel} (${q.name})`,
            );
        });
        lines.push('');
    }
    const errs = queue.value.filter((q) => q.status === 'error');
    if (errs.length) {
        lines.push(`Fehler (${errs.length}):`);
        errs.forEach((q) =>
            lines.push(`  • ${q.name}: ${q.errorMessage}`),
        );
    }
    const skipped = queue.value.filter((q) => q.status === 'skipped');
    if (skipped.length) {
        lines.push(`Übersprungen (${skipped.length}):`);
        skipped.forEach((q) => lines.push(`  • ${q.name}`));
    }
    return lines.join('\n');
}

async function shareSummary() {
    const text = buildSummaryText();
    try {
        await navigator.clipboard.writeText(text);
        snackbar_message.value = 'Zusammenfassung in Zwischenablage kopiert';
        snackbar.value = true;
    } catch {
        snackbar_message.value = 'Kopieren fehlgeschlagen';
        snackbar.value = true;
    }
}
</script>

<template>
    <div class="d-flex align-center flex-wrap ga-2 mb-3">
        <h1 class="me-4">Notentext-Hochladen</h1>
        <v-chip v-if="queue.length" color="primary" variant="tonal">
            In Queue: {{ stats.total }}
        </v-chip>
        <v-chip v-if="stats.done" color="success" variant="tonal">Fertig: {{ stats.done }}</v-chip>
        <v-chip v-if="stats.conflict" color="error" variant="tonal">Konflikte: {{ stats.conflict }}</v-chip>
        <v-chip v-if="stats.unmatched" color="warning" variant="tonal">Ohne Match: {{ stats.unmatched }}</v-chip>
        <v-chip v-if="stats.error" color="error" variant="tonal">Fehler: {{ stats.error }}</v-chip>
        <v-chip
            v-if="stats.bake_scanning"
            color="info"
            variant="tonal"
            prepend-icon="mdi-progress-clock"
        >
            Prüfe Bake: {{ stats.bake_scanning }}
        </v-chip>
        <v-chip
            v-if="stats.bake_warn"
            color="warning"
            variant="tonal"
            prepend-icon="mdi-alert-outline"
        >
            Texte teilweise gebacken: {{ stats.bake_warn }}
        </v-chip>
        <v-chip
            v-if="stats.bake_fail"
            color="error"
            variant="tonal"
            prepend-icon="mdi-alert"
        >
            Bake-Fehler: {{ stats.bake_fail }}
        </v-chip>
        <template v-if="stats.pdf_total">
            <v-divider vertical class="mx-1" />
            <v-chip color="indigo" variant="tonal" prepend-icon="mdi-book-music-outline">
                Gesangbuchsätze: {{ stats.pdf_gesangbuch }}
            </v-chip>
            <v-chip color="pink" variant="tonal" prepend-icon="mdi-piano">
                Choralbuchsätze: {{ stats.pdf_choralbuch }}
            </v-chip>
            <v-chip
                v-if="stats.pdf_unsure"
                color="warning"
                variant="tonal"
                prepend-icon="mdi-help-circle-outline"
            >
                Typ unsicher: {{ stats.pdf_unsure }}
            </v-chip>
        </template>
    </div>

    <v-card class="mb-3">
        <v-card-text class="py-2">
            <div v-if="!dropbox_collapsed">
                <div
                    class="drop-zone"
                    :class="{ 'drop-zone--active': drag_over }"
                    @drop="onDrop"
                    @dragover.prevent="drag_over = true"
                    @dragleave.prevent="drag_over = false"
                    @dragend.prevent="drag_over = false"
                    @click="file_input?.click()"
                >
                    <v-icon size="40" color="primary">mdi-cloud-upload-outline</v-icon>
                    <div class="text-subtitle-1 mt-2">
                        SVG-, PDF-, MXL-, Finale- (.musx/.mus) und MIDI-Dateien (.mid) hier ablegen
                        oder klicken zum Auswählen
                    </div>
                    <div class="text-caption text-medium-emphasis">
                        Mehrere Dateien auf einmal möglich. Liednummer und „_seite2"/„_2" im
                        Dateinamen werden erkannt. Das PDF-Notenbild wird als Notentext
                        gespeichert (Seite 1/2), die SVG zusätzlich gebacken als
                        Bearbeitungs-Vorlage. Liegen SVG und PDF zum selben Lied vor, kann die SVG
                        auf Knopfdruck am PDF-Layout ausgerichtet werden. Bei MIDI-Dateien wählt
                        „_intro"/„_main"/„_outro" den Slot (Vorspiel/Strophe/Ausleitung).
                        PDFs werden am Format erkannt: Gesangbuchseite (120 × 176 mm) →
                        Notentext des Lieds, A4 quer → vierstimmiger Choralbuchsatz der Melodie.
                        Choralbuchsätze bitte als „&lt;Choralbuchnummer&gt; &lt;Titel&gt;.pdf"
                        benennen – die Nummer bestimmt die Melodie. Eine gleichnamige
                        Finale-Datei (.musx) geht mit an dieselbe Stelle: zum Choralbuchsatz
                        an die Melodie, sonst ans Lied.
                    </div>
                </div>
            </div>
            <div v-else class="d-flex align-center ga-2">
                <v-btn
                    prepend-icon="mdi-cloud-upload-outline"
                    variant="tonal"
                    color="primary"
                    @click="file_input?.click()"
                >
                    Weitere Dateien hinzufügen
                </v-btn>
                <v-btn
                    variant="text"
                    size="small"
                    prepend-icon="mdi-chevron-up"
                    @click="dropbox_collapsed = false"
                >
                    Drop-Bereich anzeigen
                </v-btn>
                <v-spacer />
                <v-btn
                    v-if="queue.some((q) => q.status === 'done' || q.status === 'skipped')"
                    size="small"
                    variant="text"
                    @click="clearDone"
                >
                    Fertige entfernen
                </v-btn>
                <v-btn size="small" variant="text" color="error" @click="clearAll">
                    Alle entfernen
                </v-btn>
            </div>
            <input
                ref="file_input"
                type="file"
                accept=".svg,image/svg+xml,.mxl,.musicxml,.pdf,application/pdf,.musx,.mus,.mid,.midi,audio/midi,audio/x-midi"
                multiple
                style="display: none"
                @change="onPickFiles"
            />
        </v-card-text>
    </v-card>

    <div v-if="queue.length === 0" class="text-medium-emphasis text-center pa-8">
        Noch keine Dateien in der Queue.
    </div>

    <div v-else class="d-flex flex-column ga-3">
        <!-- Erkennung der PDFs auf einen Blick (Issue #108) -->
        <v-expansion-panels v-if="stats.pdf_total" variant="accordion">
            <v-expansion-panel>
                <v-expansion-panel-title>
                    <v-icon class="me-2">mdi-file-search-outline</v-icon>
                    PDF-Erkennung: {{ stats.pdf_gesangbuch }} Gesangbuchsatz/-sätze,
                    {{ stats.pdf_choralbuch }} Choralbuchsatz/-sätze
                    <span v-if="stats.pdf_unsure" class="text-warning ms-2">
                        · {{ stats.pdf_unsure }} unsicher
                    </span>
                    <span v-if="stats.pdf_warn" class="text-warning ms-2">
                        · {{ stats.pdf_warn }} mit Hinweis
                    </span>
                </v-expansion-panel-title>
                <v-expansion-panel-text>
                    <v-table density="compact">
                        <thead>
                            <tr>
                                <th>Datei</th>
                                <th>Erkannt als</th>
                                <th>Format</th>
                                <th>Ziel</th>
                                <th>Hinweise</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="q in queue.filter((x) => x.pdfInfo)" :key="q.uid">
                                <td class="text-truncate" style="max-width: 280px">{{ q.name }}</td>
                                <td>
                                    <v-chip
                                        size="x-small"
                                        variant="tonal"
                                        :color="q.kind === 'choralbuch' ? 'pink' : 'indigo'"
                                    >
                                        {{ pdfKindLabel(pdfKindOf(q)) }}
                                    </v-chip>
                                    <span
                                        v-if="q.kindManual"
                                        class="text-caption text-medium-emphasis ms-1"
                                    >
                                        (per Hand)
                                    </span>
                                    <span
                                        v-else-if="q.pdfInfo.confidence !== 'sicher'"
                                        class="text-caption text-warning ms-1"
                                    >
                                        (vermutet)
                                    </span>
                                </td>
                                <td class="text-caption">{{ q.pdfInfo.format }}</td>
                                <td class="text-caption">
                                    <template v-if="q.kind === 'choralbuch'">
                                        <template v-if="lookupMelodie(q.melodieId)">
                                            Melodie „{{ lookupMelodie(q.melodieId).titel }}"
                                            (Nr. {{ lookupMelodie(q.melodieId).choralbuchNummer ?? '–' }})
                                        </template>
                                        <span v-else class="text-warning">Melodie wählen</span>
                                    </template>
                                    <template v-else>
                                        <template v-if="lookupLied(q.liedId)">
                                            Lied
                                            {{ lookupLied(q.liedId).liednummer2026 || lookupLied(q.liedId).liednummer2000 || '–' }}
                                            „{{ lookupLied(q.liedId).titel }}", Seite {{ q.page }}
                                        </template>
                                        <span v-else class="text-warning">Lied wählen</span>
                                    </template>
                                </td>
                                <td class="text-caption text-warning">
                                    {{ itemWarnings(q).join(' · ') }}
                                </td>
                            </tr>
                        </tbody>
                    </v-table>
                </v-expansion-panel-text>
            </v-expansion-panel>
        </v-expansion-panels>
        <v-card
            v-for="group in groups"
            :key="group.key"
            variant="outlined"
            :style="{
                borderLeft: group.kind === 'matched'
                    ? `5px solid ${groupColor(group.liedId)}`
                    : group.kind === 'melodie'
                        ? '5px solid #C2185B'
                        : '5px solid rgb(var(--v-theme-warning))',
            }"
        >
            <!-- Group header -->
            <div
                class="d-flex align-center ga-2 flex-wrap pa-3"
                :style="{
                    background: group.kind === 'matched' || group.kind === 'melodie'
                        ? 'rgba(0,0,0,0.02)'
                        : 'rgba(var(--v-theme-warning), 0.06)',
                }"
            >
                <!-- Choralbuchsatz: Gruppe je Melodie (Issue #108) -->
                <template v-if="group.kind === 'melodie' && editing_group_key !== group.key">
                    <v-chip
                        size="small"
                        variant="flat"
                        :style="{ backgroundColor: '#C2185B', color: 'white' }"
                    >
                        Choralbuch {{ group.melodie?.choralbuchNummer ?? '–' }}
                    </v-chip>
                    <span class="text-subtitle-1 font-weight-medium">
                        Melodie: {{ group.melodie?.titel || 'Unbekannte Melodie' }}
                    </span>
                    <v-tooltip
                        v-if="liederAufMelodie(group.melodieId).length"
                        location="top"
                        max-width="420"
                    >
                        <template #activator="{ props }">
                            <v-chip
                                v-bind="props"
                                size="x-small"
                                variant="tonal"
                                prepend-icon="mdi-music-note-outline"
                            >
                                {{ liederAufMelodie(group.melodieId).length }}
                                Lied{{ liederAufMelodie(group.melodieId).length === 1 ? '' : 'er' }}
                            </v-chip>
                        </template>
                        <div v-for="l in liederAufMelodie(group.melodieId)" :key="l.id">
                            {{ l.liednummer2026 || l.liednummer2000 || '–' }} · {{ l.titel }}
                        </div>
                    </v-tooltip>
                    <v-chip
                        v-if="!group.melodie?.choralbuchNummer"
                        size="x-small"
                        variant="tonal"
                        color="warning"
                        prepend-icon="mdi-alert-outline"
                    >
                        Melodie hat keine Choralbuchnummer
                    </v-chip>
                    <v-spacer />
                    <v-tooltip text="Melodie wechseln" location="top">
                        <template #activator="{ props }">
                            <v-btn
                                v-bind="props"
                                icon="mdi-pencil-outline"
                                variant="text"
                                size="small"
                                @click="startEditLied(group)"
                            />
                        </template>
                    </v-tooltip>
                    <v-tooltip text="Melodie im Directus öffnen" location="top">
                        <template #activator="{ props }">
                            <v-btn
                                v-bind="props"
                                icon="mdi-open-in-new"
                                variant="text"
                                size="small"
                                :href="melodieAdminUrl(group.melodieId)"
                                target="_blank"
                            />
                        </template>
                    </v-tooltip>
                </template>
                <template v-else-if="group.kind === 'melodie'">
                    <v-autocomplete
                        :model-value="group.melodieId"
                        :items="melodieAutocompleteItems"
                        item-title="title"
                        item-value="id"
                        density="compact"
                        hide-details
                        clearable
                        label="Melodie wechseln"
                        style="min-width: 320px; max-width: 480px"
                        autofocus
                        @update:model-value="(v) => setGroupMelodie(group, lookupMelodie(v))"
                    />
                    <v-btn
                        size="small"
                        variant="text"
                        prepend-icon="mdi-close"
                        @click="cancelEditLied"
                    >
                        Abbrechen
                    </v-btn>
                    <template v-if="group.items[0].melodieSuggestions?.length">
                        <span class="text-caption text-medium-emphasis">Vorschläge:</span>
                        <v-chip
                            v-for="s in group.items[0].melodieSuggestions.slice(0, 3).filter((s) => s.score > 0.2 && s.melodie.id !== group.melodieId)"
                            :key="s.melodie.id"
                            size="x-small"
                            variant="tonal"
                            color="pink"
                            class="cursor-pointer"
                            :title="s.reason"
                            @click="setGroupMelodie(group, s.melodie)"
                        >
                            {{ s.melodie.choralbuchNummer ?? '?' }} ·
                            {{ s.melodie.titel }}
                            ({{ (s.score * 100).toFixed(0) }}%)
                        </v-chip>
                    </template>
                </template>
                <template
                    v-else-if="group.kind === 'unmatched' && isMelodieItem(group.items[0])"
                >
                    <v-icon color="warning">mdi-alert-outline</v-icon>
                    <v-autocomplete
                        :model-value="group.items[0].melodieId"
                        :items="melodieAutocompleteItems"
                        item-title="title"
                        item-value="id"
                        density="compact"
                        hide-details
                        clearable
                        :label="group.items[0].kind === 'choralbuch'
                            ? 'Melodie wählen (Choralbuchsatz)'
                            : 'Melodie wählen (Choralbuch-Finale)'"
                        style="min-width: 320px; max-width: 480px"
                        :disabled="['uploading', 'done'].includes(group.items[0].status)"
                        @update:model-value="(v) => setMelodie(group.items[0], lookupMelodie(v))"
                    />
                    <template v-if="group.items[0].melodieSuggestions?.length">
                        <span class="text-caption text-medium-emphasis">Vorschläge:</span>
                        <v-chip
                            v-for="s in group.items[0].melodieSuggestions.slice(0, 3).filter((s) => s.score > 0.2)"
                            :key="s.melodie.id"
                            size="x-small"
                            variant="tonal"
                            color="pink"
                            class="cursor-pointer"
                            :title="s.reason"
                            @click="setMelodie(group.items[0], s.melodie)"
                        >
                            {{ s.melodie.choralbuchNummer ?? '?' }} ·
                            {{ s.melodie.titel }}
                            ({{ (s.score * 100).toFixed(0) }}%)
                        </v-chip>
                    </template>
                </template>
                <template v-else-if="group.kind === 'matched' && editing_group_key !== group.key">
                    <v-chip
                        size="small"
                        variant="flat"
                        :style="{ backgroundColor: groupColor(group.liedId), color: 'white' }"
                    >
                        Lied {{ group.lied?.liednummer2026 || group.lied?.liednummer2000 || '–' }}
                    </v-chip>
                    <span class="text-subtitle-1 font-weight-medium">
                        {{ group.lied?.titel || 'Unbekanntes Lied' }}
                    </span>
                    <v-chip size="x-small" variant="tonal">
                        {{ group.lied?.status_mapped || group.lied?.status || '–' }}
                    </v-chip>
                    <v-chip size="x-small" variant="tonal" prepend-icon="mdi-file-multiple-outline">
                        {{ group.items.length }} Datei{{ group.items.length === 1 ? '' : 'en' }}
                    </v-chip>
                    <v-spacer />
                    <v-tooltip text="Lied wechseln" location="top">
                        <template #activator="{ props }">
                            <v-btn
                                v-bind="props"
                                icon="mdi-pencil-outline"
                                variant="text"
                                size="small"
                                @click="startEditLied(group)"
                            />
                        </template>
                    </v-tooltip>
                    <v-tooltip text="Lied öffnen" location="top">
                        <template #activator="{ props }">
                            <v-btn
                                v-bind="props"
                                icon="mdi-open-in-new"
                                variant="text"
                                size="small"
                                :to="`/lied/${group.liedId}`"
                            />
                        </template>
                    </v-tooltip>
                </template>
                <template v-else-if="group.kind === 'matched' && editing_group_key === group.key">
                    <v-autocomplete
                        :model-value="group.liedId"
                        :items="liedAutocompleteItems()"
                        item-title="title"
                        item-value="id"
                        density="compact"
                        hide-details
                        clearable
                        label="Lied wechseln"
                        style="min-width: 320px; max-width: 480px"
                        autofocus
                        @update:model-value="(v) => setGroupLied(group, v ? lookupLied(v) : null)"
                    />
                    <v-btn
                        size="small"
                        variant="text"
                        prepend-icon="mdi-close"
                        @click="cancelEditLied"
                    >
                        Abbrechen
                    </v-btn>
                    <template v-if="group.items[0].suggestions?.length">
                        <span class="text-caption text-medium-emphasis">Vorschläge:</span>
                        <v-chip
                            v-for="s in group.items[0].suggestions.slice(0, 3).filter((s) => s.score > 0.2 && s.lied.id !== group.liedId)"
                            :key="s.lied.id"
                            size="x-small"
                            variant="tonal"
                            color="primary"
                            class="cursor-pointer"
                            @click="setGroupLied(group, s.lied)"
                        >
                            {{ s.lied.liednummer2026 || s.lied.liednummer2000 || '?' }} ·
                            {{ s.lied.titel }}
                            ({{ (s.score * 100).toFixed(0) }}%)
                        </v-chip>
                    </template>
                </template>
                <template v-else>
                    <v-icon color="warning">mdi-alert-outline</v-icon>
                    <v-autocomplete
                        :model-value="group.items[0].liedId"
                        :items="liedAutocompleteItems()"
                        item-title="title"
                        item-value="id"
                        density="compact"
                        hide-details
                        clearable
                        label="Lied wählen"
                        style="min-width: 320px; max-width: 480px"
                        :disabled="['uploading', 'done'].includes(group.items[0].status)"
                        @update:model-value="
                            (v) => setLied(group.items[0], v ? lookupLied(v) : null)
                        "
                    />
                    <template v-if="group.items[0].suggestions?.length">
                        <span class="text-caption text-medium-emphasis">Vorschläge:</span>
                        <v-chip
                            v-for="s in group.items[0].suggestions.slice(0, 3).filter((s) => s.score > 0.2)"
                            :key="s.lied.id"
                            size="x-small"
                            variant="tonal"
                            color="primary"
                            class="cursor-pointer"
                            @click="setLied(group.items[0], s.lied)"
                        >
                            {{ s.lied.liednummer2026 || s.lied.liednummer2000 || '?' }} ·
                            {{ s.lied.titel }}
                            ({{ (s.score * 100).toFixed(0) }}%)
                        </v-chip>
                    </template>
                </template>
            </div>

            <v-divider />

            <!-- File rows -->
            <div
                v-for="(item, idx) in group.items"
                :key="item.uid"
                class="d-flex align-stretch ga-3 pa-3"
                :class="{ 'item-row-separator': idx > 0 }"
            >
                <div
                    class="item-thumb"
                    :class="{
                        'item-thumb--clickable': item.previewUrl,
                        'item-thumb--sheet': item.previewUrl,
                    }"
                    :title="item.previewUrl ? 'Vorschau vergrößern' : ''"
                    @click="openPreviewDialog(item)"
                >
                    <img
                        v-if="item.previewUrl"
                        :src="item.previewUrl"
                        :alt="item.kind === 'svg' ? 'SVG-Vorschau' : 'PDF-Vorschau'"
                        style="max-width: 100%; max-height: 100%; object-fit: contain"
                    />
                    <template v-else-if="item.kind === 'mxl'">
                        <v-icon size="40" color="primary">mdi-music-box-multiple-outline</v-icon>
                        <div class="text-caption text-medium-emphasis mt-1">MusicXML</div>
                    </template>
                    <template v-else-if="item.kind === 'pdf' || item.kind === 'choralbuch'">
                        <v-icon size="40" color="error">mdi-file-pdf-box</v-icon>
                        <div class="text-caption text-medium-emphasis mt-1">PDF</div>
                    </template>
                    <template v-else-if="item.kind === 'finale' || item.kind === 'choralbuch_finale'">
                        <v-icon size="40" :color="item.kind === 'choralbuch_finale' ? 'pink' : 'purple'">
                            mdi-file-music-outline
                        </v-icon>
                        <div class="text-caption text-medium-emphasis mt-1">Finale</div>
                    </template>
                    <template v-else-if="item.kind === 'midi'">
                        <v-icon size="40" color="teal">mdi-piano</v-icon>
                        <div class="text-caption text-medium-emphasis mt-1">
                            MIDI · {{ midiVariantLabel(item.midiVariant) }}
                        </div>
                    </template>
                </div>

                <div class="d-flex flex-column ga-1 flex-grow-1" style="min-width: 0;">
                    <div class="d-flex align-center ga-2 flex-wrap">
                        <v-chip
                            size="x-small"
                            :color="statusColor(item.status)"
                            variant="tonal"
                        >
                            {{ statusLabel(item.status) }}
                        </v-chip>
                        <span class="text-body-2 font-weight-medium text-truncate">
                            {{ item.name }}
                        </span>
                        <!-- Erkannter PDF-Typ mit Begründung (Issue #108) -->
                        <template v-if="item.pdfInfo">
                            <v-tooltip location="top" max-width="420">
                                <template #activator="{ props }">
                                    <v-chip
                                        v-bind="props"
                                        size="x-small"
                                        :variant="item.pdfInfo.confidence === 'sicher' || item.kindManual ? 'flat' : 'outlined'"
                                        :color="item.kind === 'choralbuch' ? 'pink' : 'indigo'"
                                        :prepend-icon="item.kind === 'choralbuch' ? 'mdi-piano' : 'mdi-book-music-outline'"
                                    >
                                        {{ pdfKindLabel(pdfKindOf(item)) }}
                                        <template v-if="item.kindManual">&nbsp;(per Hand)</template>
                                        <template v-else-if="item.pdfInfo.confidence !== 'sicher'">
                                            &nbsp;(vermutet)
                                        </template>
                                    </v-chip>
                                </template>
                                <div class="font-weight-medium mb-1">
                                    Erkannt als {{ pdfKindLabel(item.pdfInfo.kind) }}
                                    ({{ item.pdfInfo.confidence }})
                                </div>
                                <div v-for="(r, ri) in item.pdfInfo.reasons" :key="ri">• {{ r }}</div>
                                <div v-if="item.kindManual" class="mt-1">
                                    Per Hand auf {{ pdfKindLabel(pdfKindOf(item)) }} umgestellt.
                                </div>
                            </v-tooltip>
                            <v-tooltip
                                :text="item.kind === 'choralbuch'
                                    ? 'Stattdessen als Gesangbuchsatz (Notentext des Lieds) hochladen'
                                    : 'Stattdessen als Choralbuchsatz (an die Melodie) hochladen'"
                                location="top"
                            >
                                <template #activator="{ props }">
                                    <v-btn
                                        v-bind="props"
                                        icon="mdi-swap-horizontal"
                                        variant="text"
                                        size="x-small"
                                        density="comfortable"
                                        :disabled="['uploading', 'done'].includes(item.status)"
                                        @click="setPdfKind(item, item.kind === 'choralbuch' ? PDF_KIND_GESANGBUCH : PDF_KIND_CHORALBUCH)"
                                    />
                                </template>
                            </v-tooltip>
                            <v-tooltip
                                v-if="itemWarnings(item).length"
                                location="top"
                                max-width="420"
                            >
                                <template #activator="{ props }">
                                    <v-chip
                                        v-bind="props"
                                        size="x-small"
                                        variant="tonal"
                                        color="warning"
                                        prepend-icon="mdi-alert-outline"
                                    >
                                        Hinweis
                                    </v-chip>
                                </template>
                                <div v-for="(w, wi) in itemWarnings(item)" :key="wi">• {{ w }}</div>
                            </v-tooltip>
                        </template>
                        <!-- Erkannter Finale-Typ (Gesangbuch/Choralbuch) mit Begründung -->
                        <template v-if="item.finaleInfo">
                            <v-tooltip location="top" max-width="420">
                                <template #activator="{ props }">
                                    <v-chip
                                        v-bind="props"
                                        size="x-small"
                                        :variant="finaleConfidence(item) === 'sicher' || item.kindManual ? 'flat' : 'outlined'"
                                        :color="item.kind === 'choralbuch_finale' ? 'pink' : 'purple'"
                                        prepend-icon="mdi-file-music-outline"
                                    >
                                        {{ finaleKindLabel(item.kind) }}
                                        <template v-if="item.kindManual">&nbsp;(per Hand)</template>
                                        <template v-else-if="finaleConfidence(item) !== 'sicher'">
                                            &nbsp;(vermutet)
                                        </template>
                                    </v-chip>
                                </template>
                                <div class="font-weight-medium mb-1">
                                    Erkannt als {{ finaleKindLabel(item.finaleInfo.pairedPdf ? item.kind : item.finaleInfo.kind) }}
                                    ({{ finaleConfidence(item) }})
                                </div>
                                <div v-for="(r, ri) in finaleReasons(item)" :key="ri">• {{ r }}</div>
                                <div v-if="item.kindManual" class="mt-1">
                                    Per Hand auf {{ finaleKindLabel(item.kind) }} umgestellt.
                                </div>
                            </v-tooltip>
                            <v-tooltip
                                :text="item.kind === 'choralbuch_finale'
                                    ? 'Stattdessen als Gesangbuch-Finale (an das Lied) hochladen'
                                    : 'Stattdessen als Choralbuch-Finale (an die Melodie) hochladen'"
                                location="top"
                            >
                                <template #activator="{ props }">
                                    <v-btn
                                        v-bind="props"
                                        icon="mdi-swap-horizontal"
                                        variant="text"
                                        size="x-small"
                                        density="comfortable"
                                        :disabled="['uploading', 'done'].includes(item.status)"
                                        @click="setFinaleKind(item, item.kind === 'choralbuch_finale' ? 'finale' : 'choralbuch_finale')"
                                    />
                                </template>
                            </v-tooltip>
                            <v-tooltip
                                v-if="itemWarnings(item).length"
                                location="top"
                                max-width="420"
                            >
                                <template #activator="{ props }">
                                    <v-chip
                                        v-bind="props"
                                        size="x-small"
                                        variant="tonal"
                                        color="warning"
                                        prepend-icon="mdi-alert-outline"
                                    >
                                        Hinweis
                                    </v-chip>
                                </template>
                                <div v-for="(w, wi) in itemWarnings(item)" :key="wi">• {{ w }}</div>
                            </v-tooltip>
                        </template>
                        <v-chip
                            v-if="item.kind === 'choralbuch'"
                            size="x-small"
                            variant="tonal"
                        >
                            → melodie.choralbuchNoten
                        </v-chip>
                        <v-chip
                            v-else-if="item.kind === 'choralbuch_finale'"
                            size="x-small"
                            variant="tonal"
                        >
                            → melodie.choralbuchFinaleFile
                        </v-chip>
                        <v-chip
                            v-else-if="item.kind === 'mxl'"
                            size="x-small"
                            variant="tonal"
                            color="primary"
                            prepend-icon="mdi-music-box-outline"
                        >
                            MusicXML
                        </v-chip>
                        <v-chip
                            v-else-if="item.kind === 'svg'"
                            size="x-small"
                            variant="tonal"
                            color="primary"
                            prepend-icon="mdi-svg"
                        >
                            SVG
                        </v-chip>
                        <v-chip
                            v-else-if="item.kind === 'finale'"
                            size="x-small"
                            variant="tonal"
                        >
                            → lied.finale_file
                        </v-chip>
                        <template v-else-if="item.kind === 'midi'">
                            <v-chip
                                size="x-small"
                                variant="tonal"
                                color="teal"
                                prepend-icon="mdi-piano"
                            >
                                MIDI
                            </v-chip>
                            <v-btn-toggle
                                :model-value="item.midiVariant"
                                mandatory
                                density="compact"
                                variant="outlined"
                                :disabled="['uploading', 'done'].includes(item.status)"
                                @update:model-value="(v) => v && setMidiVariant(item, v)"
                            >
                                <v-btn value="intro" size="x-small">Vorspiel</v-btn>
                                <v-btn value="main" size="x-small">Strophe</v-btn>
                                <v-btn value="outro" size="x-small">Ausleitung</v-btn>
                            </v-btn-toggle>
                        </template>
                        <template v-else>
                            <v-chip
                                v-if="!showPageToggle(item, group)"
                                size="x-small"
                                variant="tonal"
                            >
                                Seite 1
                            </v-chip>
                            <v-btn-toggle
                                v-else
                                :model-value="item.page"
                                mandatory
                                density="compact"
                                variant="outlined"
                                :disabled="['uploading', 'done'].includes(item.status)"
                                @update:model-value="(v) => v !== item.page && togglePage(item)"
                            >
                                <v-btn :value="1" size="x-small">Seite 1</v-btn>
                                <v-btn :value="2" size="x-small">Seite 2</v-btn>
                            </v-btn-toggle>
                        </template>

                        <v-chip
                            v-if="item.scan?.status === 'pending' || item.scan?.status === 'scanning'"
                            size="x-small"
                            variant="tonal"
                            color="info"
                            prepend-icon="mdi-progress-clock"
                        >
                            Prüfe Bake…
                        </v-chip>
                        <v-tooltip
                            v-else-if="item.scan?.status === 'done'"
                            :text="`${item.scan.bakedCount} von ${item.scan.totalTexts} Texten erfolgreich gebacken. Klicken für Detailvergleich.`"
                            location="top"
                            max-width="320"
                        >
                            <template #activator="{ props }">
                                <v-chip
                                    v-bind="props"
                                    size="x-small"
                                    variant="tonal"
                                    :color="item.scan.severity.color"
                                    :prepend-icon="
                                        item.scan.severity.level === 'ok'
                                            ? 'mdi-check-circle-outline'
                                            : item.scan.severity.level === 'warn'
                                                ? 'mdi-alert-outline'
                                                : 'mdi-alert'
                                    "
                                    class="cursor-pointer"
                                    @click="openCompareDialog(item)"
                                >
                                    Bake: {{ item.scan.bakedCount }} / {{ item.scan.totalTexts }}
                                </v-chip>
                            </template>
                        </v-tooltip>
                        <v-tooltip
                            v-else-if="item.scan?.status === 'error'"
                            :text="item.scan.error || 'Bake-Prüfung fehlgeschlagen'"
                            location="top"
                        >
                            <template #activator="{ props }">
                                <v-chip
                                    v-bind="props"
                                    size="x-small"
                                    variant="tonal"
                                    color="grey"
                                    prepend-icon="mdi-help-circle-outline"
                                >
                                    Bake-Prüfung ?
                                </v-chip>
                            </template>
                        </v-tooltip>

                        <v-tooltip
                            v-if="item.scan?.status === 'done' && item.scan.alignment?.misalignedCount > 0"
                            :text="`${item.scan.alignment.misalignedCount} Silben sitzen nicht zentriert unter ihrer Note. Klicken zum Korrigieren.`"
                            location="top"
                            max-width="320"
                        >
                            <template #activator="{ props }">
                                <v-chip
                                    v-bind="props"
                                    size="x-small"
                                    variant="tonal"
                                    color="warning"
                                    prepend-icon="mdi-vector-arrange-below"
                                    class="cursor-pointer"
                                    @click="openAlignDialog(item)"
                                >
                                    {{ item.scan.alignment.misalignedCount }} verschoben
                                </v-chip>
                            </template>
                        </v-tooltip>

                        <v-tooltip
                            v-if="item.kind === 'svg' && item.pdfAlign?.status === 'running'"
                            text="PDF-Referenz wird analysiert…"
                            location="top"
                        >
                            <template #activator="{ props }">
                                <v-chip
                                    v-bind="props"
                                    size="x-small"
                                    variant="tonal"
                                    color="info"
                                    prepend-icon="mdi-progress-clock"
                                >
                                    PDF-Ausrichtung…
                                </v-chip>
                            </template>
                        </v-tooltip>
                        <v-tooltip
                            v-else-if="item.kind === 'svg' && item.pdfAlign?.status === 'done'"
                            :text="`${item.pdfAlign.report.changedCount} Silben automatisch am PDF ausgerichtet (max. Verschiebung ${item.pdfAlign.report.maxAbsDelta.toFixed(2)}). Klicken zum Anzeigen.`"
                            location="top"
                            max-width="340"
                        >
                            <template #activator="{ props }">
                                <v-chip
                                    v-bind="props"
                                    size="x-small"
                                    variant="tonal"
                                    color="success"
                                    prepend-icon="mdi-file-pdf-box"
                                    class="cursor-pointer"
                                    @click="openAlignDialog(item)"
                                >
                                    PDF: {{ item.pdfAlign.report.changedCount }} ausgerichtet
                                </v-chip>
                            </template>
                        </v-tooltip>
                        <v-tooltip
                            v-else-if="item.kind === 'svg' && item.pdfAlign?.status === 'error'"
                            :text="item.pdfAlign.error || 'PDF-Ausrichtung fehlgeschlagen'"
                            location="top"
                            max-width="340"
                        >
                            <template #activator="{ props }">
                                <v-chip
                                    v-bind="props"
                                    size="x-small"
                                    variant="tonal"
                                    color="error"
                                    prepend-icon="mdi-alert"
                                >
                                    PDF-Ausrichtung fehlgeschlagen
                                </v-chip>
                            </template>
                        </v-tooltip>
                        <v-tooltip
                            v-else-if="item.kind === 'svg' && item.referencePdf"
                            text="SVG am PDF-Layout ausrichten (Analyse auf Knopfdruck)"
                            location="top"
                        >
                            <template #activator="{ props }">
                                <v-chip
                                    v-bind="props"
                                    size="x-small"
                                    variant="tonal"
                                    color="primary"
                                    prepend-icon="mdi-file-pdf-box"
                                    class="cursor-pointer"
                                    @click="triggerPdfAlign(item)"
                                >
                                    PDF ausrichten
                                </v-chip>
                            </template>
                        </v-tooltip>
                    </div>

                    <div
                        v-if="item.status === 'conflict'"
                        class="d-flex align-center ga-2 flex-wrap mt-1"
                    >
                        <v-icon size="small" color="error">mdi-alert</v-icon>
                        <span class="text-caption">
                            <template v-if="item.kind === 'mxl'">
                                Lied hat bereits eine MusicXML-Datei. Was tun?
                            </template>
                            <template v-else-if="item.kind === 'svg'">
                                Lied hat bereits eine SVG-Notentext-Datei. Was tun?
                            </template>
                            <template v-else-if="item.kind === 'finale'">
                                Lied hat bereits eine Finale-Datei. Was tun?
                            </template>
                            <template v-else-if="item.kind === 'choralbuch'">
                                Melodie hat bereits einen Choralbuchsatz. Was tun?
                            </template>
                            <template v-else-if="item.kind === 'choralbuch_finale'">
                                Melodie hat bereits eine Choralbuch-Finale-Datei. Was tun?
                            </template>
                            <template v-else-if="item.kind === 'midi'">
                                Lied hat bereits eine MIDI-Datei für
                                {{ midiVariantLabel(item.midiVariant) }}. Was tun?
                            </template>
                            <template v-else>
                                Lied hat bereits einen Notentext für Seite {{ item.page }}. Was tun?
                            </template>
                        </span>
                        <template
                            v-if="
                                !item.locallyModified &&
                                item.uploadedEquality?.status === 'done' &&
                                item.uploadedEquality.equal
                            "
                        >
                            <v-btn
                                v-if="item.kind === 'svg' && existingFileUrlFor(item)"
                                size="x-small"
                                variant="tonal"
                                color="success"
                                prepend-icon="mdi-equal"
                                @click="openCompareDialog(item)"
                            >
                                Gleich mit hochgeladener Version
                            </v-btn>
                            <v-btn
                                v-if="item.kind === 'pdf'"
                                size="x-small"
                                variant="tonal"
                                @click="applyConflictChoice(item, 'swap')"
                            >
                                Als Seite {{ item.page === 1 ? 2 : 1 }} nehmen
                            </v-btn>
                            <v-btn
                                size="x-small"
                                color="primary"
                                variant="flat"
                                @click="applyConflictChoice(item, 'skip')"
                            >
                                Überspringen
                            </v-btn>
                        </template>
                        <template v-else>
                            <v-btn
                                v-if="item.kind === 'svg' && existingFileUrlFor(item)"
                                size="x-small"
                                variant="tonal"
                                color="primary"
                                prepend-icon="mdi-vector-difference-ab"
                                :loading="item.uploadedEquality?.status === 'checking'"
                                @click="openCompareDialog(item)"
                            >
                                Mit hochgeladener Version vergleichen
                            </v-btn>
                            <v-btn
                                v-if="(item.kind === 'pdf' || item.kind === 'choralbuch') && canComparePdf(item)"
                                size="x-small"
                                variant="tonal"
                                color="primary"
                                prepend-icon="mdi-file-compare"
                                @click="openPdfCompareDialog(item)"
                            >
                                Mit vorhandenem vergleichen
                            </v-btn>
                            <v-btn
                                size="x-small"
                                color="error"
                                variant="tonal"
                                @click="applyConflictChoice(item, 'overwrite')"
                            >
                                Überschreiben
                            </v-btn>
                            <v-btn
                                v-if="item.kind === 'pdf'"
                                size="x-small"
                                variant="tonal"
                                @click="applyConflictChoice(item, 'swap')"
                            >
                                Als Seite {{ item.page === 1 ? 2 : 1 }} nehmen
                            </v-btn>
                            <v-btn
                                size="x-small"
                                variant="tonal"
                                @click="applyConflictChoice(item, 'skip')"
                            >
                                Überspringen
                            </v-btn>
                        </template>
                    </div>

                    <div v-if="item.errorMessage" class="text-caption text-error mt-1">
                        {{ item.errorMessage }}
                    </div>
                </div>

                <div class="d-flex align-center ga-1">
                    <v-tooltip
                        v-if="item.kind === 'svg'"
                        text="Bake-Vergleich: Original vs. gebackene Version mit Pixel-Diff"
                        location="top"
                    >
                        <template #activator="{ props }">
                            <v-btn
                                v-bind="props"
                                icon="mdi-vector-difference-ab"
                                variant="text"
                                size="small"
                                :disabled="item.status === 'uploading'"
                                @click="openCompareDialog(item)"
                            />
                        </template>
                    </v-tooltip>
                    <v-tooltip
                        v-if="(item.kind === 'pdf' || item.kind === 'choralbuch') && canComparePdf(item)"
                        text="Mit vorhandenem Notentext (Seite 1/2) vergleichen"
                        location="top"
                    >
                        <template #activator="{ props }">
                            <v-btn
                                v-bind="props"
                                icon="mdi-file-compare"
                                variant="text"
                                size="small"
                                :disabled="item.status === 'uploading'"
                                @click="openPdfCompareDialog(item)"
                            />
                        </template>
                    </v-tooltip>
                    <v-tooltip
                        v-if="(group.kind === 'matched' || group.kind === 'melodie') && group.items.length > 1"
                        text="Aus dieser Gruppe lösen (Lied entfernen)"
                        location="top"
                    >
                        <template #activator="{ props }">
                            <v-btn
                                v-bind="props"
                                icon="mdi-link-variant-off"
                                variant="text"
                                size="small"
                                :disabled="['uploading', 'done'].includes(item.status)"
                                @click="detachItem(item)"
                            />
                        </template>
                    </v-tooltip>
                    <v-tooltip text="Aus Queue entfernen" location="top">
                        <template #activator="{ props }">
                            <v-btn
                                v-bind="props"
                                icon="mdi-close"
                                variant="text"
                                size="small"
                                :disabled="item.status === 'uploading'"
                                @click="removeQueueItem(item.uid)"
                            />
                        </template>
                    </v-tooltip>
                </div>
            </div>
        </v-card>
    </div>

    <div v-if="queue.length" class="d-flex align-center ga-2 mt-4 flex-wrap">
        <template v-if="stats.conflict > 0">
            <span class="text-caption">
                {{ stats.conflict }} Konflikt{{ stats.conflict === 1 ? '' : 'e' }}:
            </span>
            <v-btn
                size="small"
                color="error"
                variant="tonal"
                prepend-icon="mdi-content-save-edit"
                @click="applyConflictChoiceToAll('overwrite')"
            >
                Alle überschreiben
            </v-btn>
            <v-btn
                size="small"
                variant="tonal"
                prepend-icon="mdi-skip-next"
                @click="applyConflictChoiceToAll('skip')"
            >
                Alle überspringen
            </v-btn>
        </template>
        <v-spacer />
        <v-tooltip
            text="Wenn aktiviert: Schriften (Finale Maestro / Optima LT) werden vor dem Upload zu Pfaden gewandelt. Empfohlen — das hochgeladene SVG sieht überall identisch aus, unabhängig davon, ob die Schriften installiert sind."
            location="top"
            max-width="320"
        >
            <template #activator="{ props }">
                <v-checkbox
                    v-bind="props"
                    v-model="bake_on_upload"
                    label="Schriften zu Pfaden backen"
                    hide-details
                    density="comfortable"
                    :disabled="uploading_all"
                />
            </template>
        </v-tooltip>
        <v-btn
            color="primary"
            :disabled="!can_upload_any"
            :loading="uploading_all"
            prepend-icon="mdi-upload"
            @click="uploadAll"
        >
            Alle hochladen
        </v-btn>
    </div>

    <v-dialog v-model="summary_open" max-width="640">
        <v-card>
            <v-card-title class="d-flex align-center ga-2">
                <v-icon color="success">mdi-check-circle</v-icon>
                Zusammenfassung
            </v-card-title>
            <v-card-text>
                <div class="mb-3">
                    <v-chip size="small" color="success" variant="tonal" class="me-1">
                        Hochgeladen: {{ stats.done }}
                    </v-chip>
                    <v-chip
                        v-if="stats.skipped"
                        size="small"
                        color="grey"
                        variant="tonal"
                        class="me-1"
                    >
                        Übersprungen: {{ stats.skipped }}
                    </v-chip>
                    <v-chip v-if="stats.error" size="small" color="error" variant="tonal">
                        Fehler: {{ stats.error }}
                    </v-chip>
                </div>
                <pre class="summary-pre">{{ buildSummaryText() }}</pre>
            </v-card-text>
            <v-card-actions>
                <v-btn variant="text" @click="summary_open = false">Schließen</v-btn>
                <v-spacer />
                <v-btn prepend-icon="mdi-share-variant" color="primary" @click="shareSummary">
                    Zusammenfassung kopieren
                </v-btn>
            </v-card-actions>
        </v-card>
    </v-dialog>

    <SvgBakeCompareDialog
        v-model="compare_dialog"
        :file="compare_file"
        :title="compare_title"
        :existing-url="compare_existing_url"
    />

    <PdfCompareDialog
        v-model="pdf_compare_dialog"
        :new-file="pdf_compare_new_file"
        :title="pdf_compare_title"
        :targets="pdf_compare_targets"
        :initial-key="pdf_compare_initial_key"
    />

    <LyricsAlignDialog
        v-model="align_dialog"
        :file="align_file"
        :title="align_title"
        :reference-pdf="align_reference_pdf"
        :initial-corrections="align_initial_corrections"
        @apply="onAlignmentApplied"
    />

    <v-dialog v-model="preview_dialog" max-width="1200" scrollable>
        <v-card>
            <v-card-title class="d-flex align-center ga-2">
                <v-icon>mdi-file-image-outline</v-icon>
                <span class="text-truncate">{{ preview_title }}</span>
                <v-spacer />
                <v-btn icon="mdi-close" variant="text" @click="preview_dialog = false" />
            </v-card-title>
            <v-divider />
            <v-card-text class="preview-dialog-body">
                <img
                    v-if="preview_url"
                    :src="preview_url"
                    alt="SVG-Vorschau"
                    class="preview-dialog-img"
                />
            </v-card-text>
        </v-card>
    </v-dialog>

    <v-dialog :model-value="matching_progress.active" max-width="520" persistent>
        <v-card>
            <v-card-title class="d-flex align-center ga-2">
                <v-icon color="primary">mdi-magnify-scan</v-icon>
                Lieder werden gesucht
            </v-card-title>
            <v-card-text>
                <div class="text-body-2 mb-1">
                    Datei {{ matching_progress.fileIndex }} / {{ matching_progress.fileTotal }}
                </div>
                <div class="text-truncate text-medium-emphasis mb-3" :title="matching_progress.currentFile">
                    {{ matching_progress.currentFile }}
                </div>
                <div class="plain-progress">
                    <div
                        class="plain-progress__bar"
                        :style="{ width: matching_progress_percent + '%' }"
                    />
                </div>
                <div class="text-caption text-medium-emphasis mt-1">
                    Gesamt: {{ matching_progress_percent.toFixed(0) }}% –
                    {{ matching_progress.candidateIndex }} / {{ matching_progress.candidateTotal }}
                    Lieder in dieser Datei geprüft
                </div>
                <v-divider class="my-3" />
                <div class="text-body-2">
                    Bester Treffer:
                    <span v-if="matching_progress.bestLabel" class="font-weight-medium">
                        {{ matching_progress.bestLabel }}
                        ({{ (matching_progress.bestScore * 100).toFixed(0) }}%)
                    </span>
                    <span v-else class="text-medium-emphasis">–</span>
                </div>
            </v-card-text>
        </v-card>
    </v-dialog>

    <v-snackbar v-model="snackbar" :timeout="2500">
        {{ snackbar_message }}
        <template #actions>
            <v-btn variant="text" @click="snackbar = false">OK</v-btn>
        </template>
    </v-snackbar>
</template>

<style scoped>
.drop-zone {
    border: 2px dashed rgba(var(--v-theme-primary), 0.4);
    border-radius: 8px;
    padding: 24px;
    text-align: center;
    cursor: pointer;
    transition: background-color 0.2s, border-color 0.2s;
}
.drop-zone--active {
    background-color: rgba(var(--v-theme-primary), 0.08);
    border-color: rgb(var(--v-theme-primary));
}
.drop-zone:hover {
    background-color: rgba(var(--v-theme-primary), 0.04);
}
.item-thumb {
    width: 96px;
    height: 128px;
    flex-shrink: 0;
    /* Theme-abhängige, leicht abgesetzte Fläche (statt fixem Weiß) – so wirkt
       das Kästchen hinter dem PDF-/MXL-/Finale-/MIDI-Icon im Dark Mode nicht
       wie ein grell leuchtender weißer Block. */
    background: rgb(var(--v-theme-surface-light));
    border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
    border-radius: 4px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    overflow: hidden;
}
/* SVG-Vorschau zeigt schwarze Noten auf transparentem Grund – die brauchen
   auch im Dark Mode einen hellen Hintergrund (wie das Noten-Canvas). */
.item-thumb--sheet {
    background: #fafafa;
    border-color: #eee;
}
.item-thumb--clickable {
    cursor: zoom-in;
    transition: border-color 0.15s, box-shadow 0.15s;
}
.item-thumb--clickable:hover {
    border-color: rgb(var(--v-theme-primary));
    box-shadow: 0 0 0 2px rgba(var(--v-theme-primary), 0.15);
}
.preview-dialog-body {
    background: #fafafa;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    max-height: 85vh;
}
.preview-dialog-img {
    max-width: 100%;
    max-height: 80vh;
    object-fit: contain;
    background: white;
    border: 1px solid #eee;
}
.item-row-separator {
    border-top: 1px dashed rgba(var(--v-theme-on-surface), 0.12);
}
.summary-pre {
    white-space: pre-wrap;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.8rem;
    background-color: rgba(var(--v-theme-on-surface), 0.05);
    color: rgb(var(--v-theme-on-surface));
    padding: 12px;
    border-radius: 4px;
    margin: 0;
    max-height: 320px;
    overflow: auto;
}
.plain-progress {
    width: 100%;
    height: 10px;
    background: rgba(var(--v-theme-on-surface), 0.12);
    border-radius: 5px;
    overflow: hidden;
}
.plain-progress__bar {
    height: 100%;
    background: rgb(var(--v-theme-primary));
    border-radius: 5px;
}
</style>
