/**
 * Rehab Exam Studio modal overlay (Deck view + split-pane Oral Defense workbench).
 */

import { OPEN_REHAB_EXECUTION_EVENT, REHAB_UPDATED_EVENT } from './config.js';
import { store, getActiveConversation } from './storage.js';
import { openModelModal } from './models.js';
import { showConfirmModal } from './modals.js';
import { formatMarkdown } from './message.js';
import { resolveRehabModel, getRehabModelObj, isMeteredRehabModel } from './rehabModel.js';
import { renderFileDiffElement, parseManualDiffOrPayload, scrollDiffToHunk, scrollDiffToLine } from './rehabDiff.js';
import { EXAM_MODES, MODE_GROUPS, getExamMode, getExamModeLabel } from './rehabModes.js';
import { generateDefenseExam, gradeDefenseAnswer, askDefenseFollowup } from './rehabExaminer.js';
import {
    createTeachBackExam,
    createHunkSignoffExam,
    createPrReviewExam,
    createSpotlightExam
} from './rehabExaminerReview.js';
import { renderTeachBackWorkPane, renderHunkSignoffWorkPane } from './rehabModeReview.js';
import {
    renderPrReviewWorkPane,
    renderSpotlightWorkPane,
    buildInteractiveLineMarkers,
    buildExploredHunksSet
} from './rehabModeInteractive.js';
import { generateClozeExam } from './rehabExaminerCloze.js';
import {
    renderClozeWorkPane,
    buildFileClozeMap,
    syncClozeDraftValue,
    checkSingleClozeBlank
} from './rehabModeCloze.js';
import { generateDryRunExam, generateDataFlowExam } from './rehabExaminerTrace.js';
import { renderTracerWorkPane, renderDataFlowWorkPane } from './rehabModeTrace.js';
import {
    rehabState,
    refreshRehabSessions,
    fetchRehabSession,
    saveRehabSession,
    intakeRehabSession,
    deleteRehabSession,
    openOrCreateSessionFromExecution,
    updateRehabHeaderBadge
} from './rehabStore.js';

const ui = {
    isOpen: false,
    view: 'deck',
    deckFilter: 'all',
    showPasteForm: false,
    inboxBanner: '',
    session: null,
    examId: null,
    questionIdx: 0,
    fileIdx: 0,
    recallMode: false,
    showContext: false,
    selectedMode: 'teachback',
    questionCount: 3,
    clozeCount: 4,
    difficulty: 'standard',
    busyTask: null,
    busyLabel: '',
    errorMessage: '',
    abortController: null,
    editingTeachBack: false,
    activeHunkKey: '',
    pendingScrollHunkIdx: null,
    pendingScrollLineKey: null,
    selectedLine: null,
    spotlightTab: 'verify',
    traceCaseIdx: 0,
    draftAnswers: new Map()
};

function el(id) {
    return document.getElementById(id);
}

export function isRehabModalOpen() {
    const modal = el('rehab-modal');
    return Boolean(modal && !modal.classList.contains('pointer-events-none'));
}

function abortBusyTask() {
    if (ui.abortController) {
        try { ui.abortController.abort(); } catch (e) {}
        ui.abortController = null;
    }
    ui.busyTask = null;
    ui.busyLabel = '';
}

function showModal() {
    const modal = el('rehab-modal');
    const box = el('rehab-modal-box');
    if (!modal || !box) return;
    ui.isOpen = true;
    modal.classList.remove('opacity-0', 'pointer-events-none');
    box.classList.remove('translate-y-8');
    box.classList.add('translate-y-0');
}

export function closeRehabModal() {
    if (!isRehabModalOpen()) return;
    abortBusyTask();
    ui.isOpen = false;
    const modal = el('rehab-modal');
    const box = el('rehab-modal-box');
    if (!modal || !box) return;
    modal.classList.add('opacity-0', 'pointer-events-none');
    box.classList.remove('translate-y-0');
    box.classList.add('translate-y-8');
}

function activeExam() {
    if (!ui.session || !Array.isArray(ui.session.exams) || !ui.examId) return null;
    return ui.session.exams.find(ex => ex && ex.id === ui.examId) || null;
}

function recomputeExamSummary(exam) {
    if (!exam || !Array.isArray(exam.questions)) return;
    let strong = 0;
    let partial = 0;
    let missed = 0;
    const weakTags = [];
    exam.questions.forEach(q => {
        const g = q && q.grade;
        if (!g) return;
        if (g.verdict === 'strong') strong++;
        else if (g.verdict === 'partial') {
            partial++;
            if (q.category && !weakTags.includes(q.category)) weakTags.push(q.category);
        } else if (g.verdict === 'missed') {
            missed++;
            if (q.category && !weakTags.includes(q.category)) weakTags.push(q.category);
        }
    });
    const answered = strong + partial + missed;
    const scorePercent = answered > 0 ? Math.round(((strong * 2 + partial) / (answered * 2)) * 100) : null;
    exam.summary = {
        strong,
        partial,
        missed,
        answered,
        total: exam.questions.length,
        scorePercent,
        weakTags
    };
    if (exam.questions.length > 0 && answered >= exam.questions.length) {
        exam.status = 'completed';
        if (!exam.completedAt) exam.completedAt = Date.now();
    }
}

function renderExaminerButton() {
    const textEl = el('rehab-examiner-model-text');
    const badgeEl = el('rehab-examiner-model-badge');
    const btn = el('rehab-examiner-model-btn');
    if (!btn) return;

    const modelId = resolveRehabModel();
    const modelObj = getRehabModelObj(modelId);
    const metered = modelId ? isMeteredRehabModel(modelId) : false;

    if (textEl) {
        textEl.textContent = modelObj ? (modelObj.display_name || modelObj.id) : 'Pick Examiner model';
        textEl.title = modelObj ? modelObj.id : '';
    }
    if (badgeEl) {
        badgeEl.classList.toggle('hidden', !metered);
        badgeEl.textContent = (modelObj && modelObj.multiplier_label) ? modelObj.multiplier_label : '1x';
    }
    btn.title = modelObj
        ? `Examiner model: ${modelObj.id}${metered ? ' (metered)' : ' (unmetered)'}`
        : 'Choose which LLM conducts Rehab exams';
    btn.disabled = ui.busyTask !== null;
}

function renderHeader() {
    const titleEl = el('rehab-modal-title');
    const subEl = el('rehab-modal-subtitle');
    const repoBadge = el('rehab-modal-repo');
    const backBtn = el('rehab-back-deck-btn');

    if (ui.view === 'exam' && ui.session) {
        const exam = activeExam();
        const modeLabel = exam ? getExamModeLabel(exam.mode) : 'Choose Mode';
        if (titleEl) titleEl.textContent = ui.session.title || 'Rehab Studio';
        if (subEl) {
            const count = (ui.session.files || []).length;
            subEl.textContent = `${count} file${count === 1 ? '' : 's'} · ${modeLabel}`;
        }
        if (repoBadge) {
            const hasRepo = Boolean(ui.session.repository);
            repoBadge.textContent = ui.session.repository || '';
            repoBadge.classList.toggle('hidden', !hasRepo);
        }
        if (backBtn) backBtn.classList.remove('hidden');
    } else {
        if (titleEl) titleEl.textContent = 'Rehab Exam Studio';
        if (subEl) subEl.textContent = 'Defend your changes with an independent Examiner LLM';
        if (repoBadge) repoBadge.classList.add('hidden');
        if (backBtn) backBtn.classList.add('hidden');
    }
    renderExaminerButton();
}

function formatRelativeDate(ts) {
    if (!ts) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return 'just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
}

function statusBadgeInfo(sessionSummary) {
    const latest = sessionSummary.latestExam;
    if (!latest) {
        return { label: 'Untested', cls: 'rehab-pill-neutral' };
    }
    if (latest.status !== 'completed') {
        return { label: `In progress (${latest.answered}/${latest.total})`, cls: 'rehab-pill-partial' };
    }
    const pct = typeof latest.scorePercent === 'number' ? latest.scorePercent : 0;
    if (sessionSummary.status === 'mastered') {
        return { label: `${pct}% · Mastered`, cls: 'rehab-pill-strong' };
    }
    return { label: `${pct}% · Review`, cls: pct >= 60 ? 'rehab-pill-partial' : 'rehab-pill-missed' };
}

function renderDeckView(root) {
    root.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-5 bg-gb-bgDarkest scrollbar-hide';

    const stats = rehabState.stats || {};
    const statsGrid = document.createElement('div');
    statsGrid.className = 'grid grid-cols-2 lg:grid-cols-4 gap-3';
    const cards = [
        { label: 'Sessions', value: String(stats.totalSessions || 0), sub: `${stats.untestedCount || 0} untested`, color: 'text-gb-fgLightest' },
        { label: 'Exams Completed', value: String(stats.completedExams || 0), sub: 'Across all diffs', color: 'text-gb-aquaAccent' },
        { label: 'Average Score', value: typeof stats.avgScore === 'number' ? `${stats.avgScore}%` : '—', sub: 'Oral Defense', color: 'text-gb-blueAccent' },
        { label: 'Top Weak Spot', value: (stats.weakTags && stats.weakTags[0]) ? stats.weakTags[0].tag : 'None yet', sub: (stats.weakTags && stats.weakTags[0]) ? `${stats.weakTags[0].count}x gap` : 'Keep practicing', color: 'text-gb-yellowAccent' }
    ];
    cards.forEach(c => {
        const card = document.createElement('div');
        card.className = 'bg-gb-bg border border-gb-bgLight2 rounded-lg p-3.5 flex flex-col gap-1';
        card.innerHTML = `<span class="text-[11px] font-bold uppercase tracking-wider text-gb-fgDark"></span><span class="text-xl font-bold font-mono ${c.color} truncate"></span><span class="text-[11px] font-mono text-gb-fgDark"></span>`;
        const spans = card.querySelectorAll('span');
        spans[0].textContent = c.label;
        spans[1].textContent = c.value;
        spans[2].textContent = c.sub;
        statsGrid.appendChild(card);
    });
    wrap.appendChild(statsGrid);

    if (Array.isArray(stats.weakTags) && stats.weakTags.length > 0) {
        const weakStrip = document.createElement('div');
        weakStrip.className = 'flex flex-wrap items-center gap-2 text-xs';
        const lbl = document.createElement('span');
        lbl.className = 'text-[11px] font-bold uppercase tracking-wider text-gb-fgDark mr-1';
        lbl.textContent = 'Recurring Gaps:';
        weakStrip.appendChild(lbl);
        stats.weakTags.slice(0, 7).forEach(entry => {
            const chip = document.createElement('span');
            chip.className = 'rehab-tag-chip';
            chip.textContent = `${entry.tag} · ${entry.count}x`;
            weakStrip.appendChild(chip);
        });
        wrap.appendChild(weakStrip);
    }

    // Toolbar: filters + Check Inbox + Paste Diff
    const toolbar = document.createElement('div');
    toolbar.className = 'flex flex-wrap items-center justify-between gap-3 border-y border-gb-bgLight2 py-3';

    const filters = document.createElement('div');
    filters.className = 'flex flex-wrap items-center gap-1.5';
    [
        ['all', 'All'],
        ['untested', 'Untested'],
        ['needs_review', 'Needs Review'],
        ['mastered', 'Mastered']
    ].forEach(([key, label]) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'prune-chip' + (ui.deckFilter === key ? ' prune-chip-active' : '');
        btn.textContent = label;
        btn.onclick = () => {
            ui.deckFilter = key;
            renderCurrentView();
        };
        filters.appendChild(btn);
    });
    toolbar.appendChild(filters);

    const actions = document.createElement('div');
    actions.className = 'flex items-center gap-2';

    const inboxBtn = document.createElement('button');
    inboxBtn.type = 'button';
    inboxBtn.className = 'px-3 py-1.5 rounded bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-fgLight border border-gb-bgLight3 text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95';
    inboxBtn.innerHTML = '<i data-lucide="inbox" class="w-3.5 h-3.5 text-gb-aquaAccent"></i> Check Inbox';
    inboxBtn.title = 'Refresh deck and import any JSON bundles dropped in ~/.local/share/combine-webui/rehab/inbox';
    inboxBtn.onclick = async () => {
        try {
            const data = await refreshRehabSessions();
            ui.inboxBanner = data.ingested > 0
                ? `Imported ${data.ingested} new session${data.ingested === 1 ? '' : 's'} from rehab/inbox.`
                : 'Deck refreshed. No new files waiting in rehab/inbox.';
        } catch (e) {
            ui.inboxBanner = e.message || 'Could not refresh inbox.';
        }
        renderCurrentView();
    };
    actions.appendChild(inboxBtn);

    const pasteToggle = document.createElement('button');
    pasteToggle.type = 'button';
    pasteToggle.className = 'px-3 py-1.5 rounded bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95';
    pasteToggle.innerHTML = `<i data-lucide="${ui.showPasteForm ? 'chevron-up' : 'plus'}" class="w-3.5 h-3.5"></i> Paste Diff / Payload`;
    pasteToggle.onclick = () => {
        ui.showPasteForm = !ui.showPasteForm;
        ui.errorMessage = '';
        renderCurrentView();
    };
    actions.appendChild(pasteToggle);
    toolbar.appendChild(actions);
    wrap.appendChild(toolbar);

    if (ui.inboxBanner) {
        const note = document.createElement('div');
        note.className = 'px-3 py-2 rounded bg-gb-bg border border-gb-bgLight2 text-xs font-mono text-gb-aquaAccent flex items-center justify-between gap-2';
        const span = document.createElement('span');
        span.textContent = ui.inboxBanner;
        const dismiss = document.createElement('button');
        dismiss.type = 'button';
        dismiss.className = 'text-gb-fgDark hover:text-gb-fgLightest';
        dismiss.innerHTML = '<i data-lucide="x" class="w-3.5 h-3.5"></i>';
        dismiss.onclick = () => { ui.inboxBanner = ''; renderCurrentView(); };
        note.appendChild(span);
        note.appendChild(dismiss);
        wrap.appendChild(note);
    }

    if (ui.showPasteForm) {
        wrap.appendChild(buildPasteDiffForm());
    }

    const filtered = (rehabState.sessions || []).filter(s => {
        if (ui.deckFilter === 'all') return true;
        if (ui.deckFilter === 'needs_review') return s.status === 'needs_review' || s.status === 'in_progress';
        return s.status === ui.deckFilter;
    });

    if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tc-empty flex-col gap-2';
        const msg = document.createElement('span');
        msg.textContent = (rehabState.sessions || []).length === 0
            ? 'No Rehab exam sessions yet. Click "Rehab Exam" on any Execution Card in a chat, or paste a git diff above.'
            : 'No sessions match this filter.';
        empty.appendChild(msg);
        wrap.appendChild(empty);
    } else {
        const list = document.createElement('div');
        list.className = 'flex flex-col gap-2.5';
        filtered.forEach(item => list.appendChild(buildDeckSessionRow(item)));
        wrap.appendChild(list);
    }

    root.appendChild(wrap);
}

function buildPasteDiffForm() {
    const box = document.createElement('div');
    box.className = 'bg-gb-bg border border-gb-bgLight2 rounded-lg p-4 flex flex-col gap-3';

    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'form-input text-xs';
    titleInput.placeholder = 'Optional title (defaults to commit message or first file path)';

    const area = document.createElement('textarea');
    area.rows = 6;
    area.className = 'w-full bg-gb-bgDarkest border border-gb-bgLight2 text-gb-fgLight text-xs rounded-lg p-3 font-mono outline-none focus:ring-1 focus:ring-gb-blueAccent resize-y';
    area.placeholder = 'Paste a raw `git diff` or a combineCopy EXECUTION payload (JSON or XML)...';

    const errDiv = document.createElement('div');
    errDiv.className = 'text-xs text-gb-redAccent font-mono hidden';

    const foot = document.createElement('div');
    foot.className = 'flex justify-end gap-2';

    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'px-4 py-1.5 rounded bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold transition-all active:scale-95';
    createBtn.textContent = 'Create & Open Exam';
    createBtn.onclick = async () => {
        const parsed = parseManualDiffOrPayload(area.value, titleInput.value);
        if (!parsed) {
            errDiv.textContent = 'Could not parse any diff hunks or EXECUTION files from the pasted text.';
            errDiv.classList.remove('hidden');
            return;
        }
        createBtn.disabled = true;
        try {
            const created = await intakeRehabSession(parsed);
            ui.showPasteForm = false;
            openSessionInWorkbench(created);
        } catch (e) {
            errDiv.textContent = e.message || 'Failed to save session.';
            errDiv.classList.remove('hidden');
        } finally {
            createBtn.disabled = false;
        }
    };

    foot.appendChild(createBtn);
    box.appendChild(titleInput);
    box.appendChild(area);
    box.appendChild(errDiv);
    box.appendChild(foot);
    return box;
}

function buildDeckSessionRow(item) {
    const row = document.createElement('div');
    row.className = 'bg-gb-bg border border-gb-bgLight2 hover:border-gb-bgLight3 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors';

    const left = document.createElement('div');
    left.className = 'flex flex-col gap-1.5 min-w-0 flex-1';

    const topLine = document.createElement('div');
    topLine.className = 'flex items-center gap-2 flex-wrap min-w-0';

    const title = document.createElement('span');
    title.className = 'text-sm font-bold text-gb-fgLightest truncate';
    title.textContent = item.title;
    topLine.appendChild(title);

    if (item.repository) {
        const repo = document.createElement('span');
        repo.className = 'prune-badge prune-badge-repo';
        repo.textContent = item.repository;
        topLine.appendChild(repo);
    }

    const badge = statusBadgeInfo(item);
    const pill = document.createElement('span');
    pill.className = `rehab-pill ${badge.cls}`;
    pill.textContent = badge.label;
    topLine.appendChild(pill);
    left.appendChild(topLine);

    const meta = document.createElement('div');
    meta.className = 'flex flex-wrap items-center gap-3 text-xs font-mono text-gb-fgDark';
    const fileSpan = document.createElement('span');
    fileSpan.textContent = `${item.fileCount} file${item.fileCount === 1 ? '' : 's'}`;
    meta.appendChild(fileSpan);

    const diffSpan = document.createElement('span');
    diffSpan.innerHTML = `<span class="exec-stat-add">+${(item.added || 0).toLocaleString()}</span> <span class="exec-stat-del">-${(item.removed || 0).toLocaleString()}</span>`;
    meta.appendChild(diffSpan);

    if (item.latestExam && item.latestExam.mode) {
        const modeSpan = document.createElement('span');
        modeSpan.className = 'text-gb-aquaAccent';
        modeSpan.textContent = getExamModeLabel(item.latestExam.mode);
        meta.appendChild(modeSpan);
    }
    if (item.examCount > 0) {
        const attempts = document.createElement('span');
        attempts.textContent = `${item.examCount} attempt${item.examCount === 1 ? '' : 's'}`;
        meta.appendChild(attempts);
    }
    const when = document.createElement('span');
    when.textContent = formatRelativeDate(item.updatedAt);
    meta.appendChild(when);
    left.appendChild(meta);

    if (Array.isArray(item.weakTags) && item.weakTags.length > 0) {
        const tags = document.createElement('div');
        tags.className = 'flex flex-wrap gap-1.5 mt-0.5';
        item.weakTags.forEach(tag => {
            const t = document.createElement('span');
            t.className = 'rehab-tag-chip';
            t.textContent = tag;
            tags.appendChild(t);
        });
        left.appendChild(tags);
    }

    const right = document.createElement('div');
    right.className = 'flex items-center gap-2 shrink-0';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'px-3 py-1.5 rounded bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95';
    openBtn.innerHTML = `<i data-lucide="graduation-cap" class="w-3.5 h-3.5"></i> ${item.examCount > 0 ? 'Open Exam' : 'Start Exam'}`;
    openBtn.onclick = async () => {
        try {
            const full = await fetchRehabSession(item.id);
            openSessionInWorkbench(full);
        } catch (e) {
            ui.inboxBanner = e.message || 'Could not load session.';
            renderCurrentView();
        }
    };
    right.appendChild(openBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'p-1.5 rounded text-gb-fgDark hover:text-gb-redAccent hover:bg-gb-bgLight1 transition-colors';
    delBtn.title = 'Delete session';
    delBtn.innerHTML = '<i data-lucide="trash-2" class="w-4 h-4"></i>';
    delBtn.onclick = () => {
        showConfirmModal('Delete Rehab Session', `Delete "${item.title}" and all of its exam attempts?`, async () => {
            try {
                await deleteRehabSession(item.id);
                renderCurrentView();
            } catch (e) {
                ui.inboxBanner = e.message || 'Failed to delete session.';
                renderCurrentView();
            }
        });
    };
    right.appendChild(delBtn);

    row.appendChild(left);
    row.appendChild(right);
    return row;
}

function openSessionInWorkbench(session) {
    abortBusyTask();
    ui.session = session;
    ui.view = 'exam';
    ui.fileIdx = 0;
    ui.recallMode = false;
    ui.editingTeachBack = false;
    ui.activeHunkKey = '';
    ui.pendingScrollHunkIdx = null;
    ui.pendingScrollLineKey = null;
    ui.selectedLine = null;
    ui.traceCaseIdx = 0;
    ui.errorMessage = '';
    const exams = Array.isArray(session.exams) ? session.exams : [];
    const latest = exams.length > 0 ? exams[exams.length - 1] : null;
    ui.examId = latest ? latest.id : null;
    ui.questionIdx = 0;
    if (latest && Array.isArray(latest.questions)) {
        const firstPending = latest.questions.findIndex(q => !q.grade);
        ui.questionIdx = firstPending >= 0 ? firstPending : 0;
    }
    syncFileTabToActiveQuestion();
    renderCurrentView();
}

function syncFileTabToActiveQuestion() {
    const exam = activeExam();
    if (!exam || !ui.session || !Array.isArray(ui.session.files)) return;
    const q = exam.questions[ui.questionIdx];
    if (!q || !q.file) return;
    const norm = q.file.replace(/\\/g, '/').toLowerCase();
    const idx = ui.session.files.findIndex(f => (f.path || '').replace(/\\/g, '/').toLowerCase() === norm)
        >= 0
        ? ui.session.files.findIndex(f => (f.path || '').replace(/\\/g, '/').toLowerCase() === norm)
        : ui.session.files.findIndex(f => (f.path || '').replace(/\\/g, '/').toLowerCase().endsWith(norm));
    if (idx >= 0) ui.fileIdx = idx;
}

function renderExamView(root) {
    root.innerHTML = '';
    if (!ui.session) {
        ui.view = 'deck';
        renderDeckView(root);
        return;
    }

    const workbench = document.createElement('div');
    workbench.className = 'rehab-workbench';
    workbench.appendChild(buildDiffPane());
    workbench.appendChild(buildWorkPane());
    root.appendChild(workbench);
}

function buildDiffPane() {
    const pane = document.createElement('section');
    pane.className = 'rehab-diff-pane';

    const files = Array.isArray(ui.session.files) ? ui.session.files : [];
    const safeIdx = Math.max(0, Math.min(ui.fileIdx, Math.max(0, files.length - 1)));
    ui.fileIdx = safeIdx;

    const topBar = document.createElement('div');
    topBar.className = 'flex items-center justify-between gap-2 px-3 py-2 border-b border-gb-bgLight2 bg-gb-bg shrink-0';

    const tabs = document.createElement('div');
    tabs.className = 'flex items-center gap-1.5 overflow-x-auto scrollbar-hide min-w-0 flex-1';
    files.forEach((f, idx) => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'rehab-file-tab' + (idx === safeIdx ? ' rehab-file-tab-active' : '');
        const shortName = (f.path || 'file').split('/').pop();
        const nameSpan = document.createElement('span');
        nameSpan.className = 'truncate';
        nameSpan.textContent = shortName;
        tab.title = f.path;
        tab.appendChild(nameSpan);
        if (typeof f.added === 'number' || typeof f.removed === 'number') {
            const stat = document.createElement('span');
            stat.className = 'text-[10px] font-mono shrink-0';
            stat.innerHTML = `<span class="exec-stat-add">+${f.added || 0}</span> <span class="exec-stat-del">-${f.removed || 0}</span>`;
            tab.appendChild(stat);
        }
        tab.onclick = () => {
            ui.fileIdx = idx;
            renderCurrentView();
        };
        tabs.appendChild(tab);
    });
    topBar.appendChild(tabs);

    const tools = document.createElement('div');
    tools.className = 'flex items-center gap-1.5 shrink-0';

    if (ui.session.commitMessage || ui.session.userRequest) {
        const ctxBtn = document.createElement('button');
        ctxBtn.type = 'button';
        ctxBtn.className = 'rehab-tool-btn' + (ui.showContext ? ' rehab-tool-btn-active' : '');
        ctxBtn.innerHTML = '<i data-lucide="file-text" class="w-3.5 h-3.5"></i> Context';
        ctxBtn.onclick = () => {
            ui.showContext = !ui.showContext;
            renderCurrentView();
        };
        tools.appendChild(ctxBtn);
    }

    const recallBtn = document.createElement('button');
    recallBtn.type = 'button';
    recallBtn.className = 'rehab-tool-btn' + (ui.recallMode ? ' rehab-tool-btn-active' : '');
    recallBtn.innerHTML = ui.recallMode
        ? '<i data-lucide="eye" class="w-3.5 h-3.5"></i> Show Diff'
        : '<i data-lucide="eye-off" class="w-3.5 h-3.5"></i> Recall Mode';
    recallBtn.title = 'Hide the diff to test recall from memory';
    recallBtn.onclick = () => {
        ui.recallMode = !ui.recallMode;
        renderCurrentView();
    };
    tools.appendChild(recallBtn);

    topBar.appendChild(tools);
    pane.appendChild(topBar);

    if (ui.showContext && (ui.session.commitMessage || ui.session.userRequest)) {
        const ctxBox = document.createElement('div');
        ctxBox.className = 'px-4 py-3 border-b border-gb-bgLight2 bg-gb-bgDarkest text-xs font-mono flex flex-col gap-2 max-h-40 overflow-y-auto shrink-0';
        if (ui.session.commitMessage) {
            const cm = document.createElement('div');
            cm.className = 'text-gb-aquaAccent whitespace-pre-wrap';
            cm.textContent = ui.session.commitMessage;
            ctxBox.appendChild(cm);
        }
        if (ui.session.userRequest) {
            const req = document.createElement('div');
            req.className = 'text-gb-fgMedium whitespace-pre-wrap';
            req.textContent = ui.session.userRequest;
            ctxBox.appendChild(req);
        }
        pane.appendChild(ctxBox);
    }

    const pathStrip = document.createElement('div');
    pathStrip.className = 'px-3 py-1.5 border-b border-gb-bgLight2 bg-gb-bgDarkest text-[11px] font-mono text-gb-fgDark flex items-center justify-between gap-2 shrink-0';
    const currentFile = files[safeIdx];
    const pathLabel = document.createElement('span');
    pathLabel.className = 'truncate';
    pathLabel.textContent = currentFile ? currentFile.path : '';
    pathStrip.appendChild(pathLabel);
    if (currentFile) {
        const actionTag = document.createElement('span');
        actionTag.className = 'uppercase text-[10px] font-bold text-gb-blueAccent shrink-0';
        actionTag.textContent = currentFile.action || 'modify';
        pathStrip.appendChild(actionTag);
    }
    pane.appendChild(pathStrip);

    const exam = activeExam();
    const isLineInteractive = exam && (exam.mode === 'pr_review' || exam.mode === 'spotlight');
    const isClozeMode = exam && (exam.mode === 'cloze' || exam.mode === 'contract_cloze');
    const modeCtx = isClozeMode ? createModeContext() : null;
    const fileClozeMap = (isClozeMode && currentFile) ? buildFileClozeMap(exam, currentFile.path, modeCtx) : null;

    if (isLineInteractive && !ui.recallMode) {
        const hintBar = document.createElement('div');
        hintBar.className = 'px-3 py-1 border-b border-gb-bgLight2 bg-gb-blueAccent/10 text-[11px] text-gb-blueAccent flex items-center gap-1.5 shrink-0';
        hintBar.innerHTML = exam.mode === 'pr_review'
            ? '<i data-lucide="mouse-pointer-click" class="w-3 h-3 shrink-0"></i> Click any diff line below to pin a PR review comment'
            : '<i data-lucide="crosshair" class="w-3 h-3 shrink-0"></i> Click any diff line below to verify your read or probe it';
        pane.appendChild(hintBar);
    } else if (isClozeMode && !ui.recallMode) {
        const blankCountHere = fileClozeMap ? fileClozeMap.size : 0;
        const hintBar = document.createElement('div');
        hintBar.className = 'px-3 py-1 border-b border-gb-bgLight2 bg-gb-purpleAccent/10 text-[11px] text-gb-purpleAccent flex items-center gap-1.5 shrink-0';
        hintBar.innerHTML = `<i data-lucide="text-cursor-input" class="w-3 h-3 shrink-0"></i> ${blankCountHere} inline blank${blankCountHere === 1 ? '' : 's'} in this file · type directly in the diff and press Enter`;
        pane.appendChild(hintBar);
    }

    const diffScroll = document.createElement('div');
    diffScroll.id = 'rehab-diff-scroll';
    diffScroll.className = 'flex-1 min-h-0 overflow-auto relative bg-gb-codeBg';
    if (currentFile) {
        const diffOpts = { filePath: currentFile.path };
        if (isLineInteractive) {
            diffOpts.selectedLineKey = ui.selectedLine ? ui.selectedLine.lineKey : '';
            diffOpts.lineMarkers = buildInteractiveLineMarkers(exam, currentFile.path);
            if (exam.mode === 'spotlight') {
                diffOpts.exploredHunks = buildExploredHunksSet(exam, safeIdx);
            }
            diffOpts.onLineClick = (info) => {
                if (ui.busyTask !== null) return;
                ui.selectedLine = {
                    fileIndex: safeIdx,
                    filePath: info.filePath,
                    hunkIndex: info.hunkIndex,
                    hunkHeader: info.hunkHeader,
                    lineIndex: info.lineIndex,
                    lineKey: info.lineKey,
                    lineNum: info.line.newLine !== null ? info.line.newLine : info.line.oldLine,
                    lineSign: info.line.type === 'add' ? '+' : (info.line.type === 'del' ? '-' : ' '),
                    lineText: info.line.text
                };
                ui.errorMessage = '';
                renderCurrentView();
            };
        }
        if (isClozeMode && fileClozeMap && fileClozeMap.size > 0) {
            diffOpts.clozeBlanks = fileClozeMap;
            diffOpts.clozeDisabled = ui.busyTask !== null;
            diffOpts.onClozeInput = (blank, val, srcEl) => {
                const realBlank = (exam.data.blanks || []).find(b => b && b.id === blank.id);
                if (realBlank) syncClozeDraftValue(exam, realBlank, val, srcEl, modeCtx);
            };
            diffOpts.onClozeSubmit = (blank, val) => {
                const realBlank = (exam.data.blanks || []).find(b => b && b.id === blank.id);
                if (realBlank) checkSingleClozeBlank(exam, realBlank, val, modeCtx);
            };
        }
        const diffEl = renderFileDiffElement(currentFile, diffOpts);
        if (ui.recallMode) diffEl.classList.add('rehab-diff-blurred');
        diffScroll.appendChild(diffEl);
    }
    if (ui.pendingScrollLineKey) {
        const targetLine = ui.pendingScrollLineKey;
        ui.pendingScrollLineKey = null;
        requestAnimationFrame(() => scrollDiffToLine(diffScroll, targetLine));
    } else if (ui.pendingScrollHunkIdx !== null) {
        const targetHunk = ui.pendingScrollHunkIdx;
        ui.pendingScrollHunkIdx = null;
        requestAnimationFrame(() => scrollDiffToHunk(diffScroll, targetHunk));
    }
    if (ui.recallMode) {
        const veil = document.createElement('div');
        veil.className = 'rehab-recall-veil';
        veil.innerHTML = '<div class="flex flex-col items-center gap-2 text-center p-6 max-w-xs"><i data-lucide="eye-off" class="w-8 h-8 text-gb-purpleAccent"></i><span class="text-sm font-bold text-gb-fgLightest">Recall Mode Active</span><span class="text-xs text-gb-fgDark">Answer from memory first, then click to reveal the diff.</span></div>';
        veil.onclick = () => {
            ui.recallMode = false;
            renderCurrentView();
        };
        diffScroll.appendChild(veil);
    }

    pane.appendChild(diffScroll);
    return pane;
}

function buildWorkPane() {
    const pane = document.createElement('section');
    pane.className = 'rehab-work-pane';

    const exam = activeExam();
    if (!exam) {
        pane.appendChild(buildExamSetupPanel());
        return pane;
    }

    pane.appendChild(buildActiveExamPanel(exam));
    return pane;
}

function buildExamSetupPanel() {
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-5 scrollbar-hide';

    const exams = Array.isArray(ui.session.exams) ? ui.session.exams : [];
    if (exams.length > 0) {
        const hist = document.createElement('div');
        hist.className = 'flex flex-wrap items-center gap-2 pb-3 border-b border-gb-bgLight2';
        const lbl = document.createElement('span');
        lbl.className = 'text-[11px] font-bold uppercase tracking-wider text-gb-fgDark';
        lbl.textContent = 'Past attempts:';
        hist.appendChild(lbl);
        exams.forEach((ex, i) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'rehab-tool-btn';
            const score = ex.summary && typeof ex.summary.scorePercent === 'number' ? `${ex.summary.scorePercent}%` : 'in progress';
            btn.textContent = `#${i + 1} · ${getExamModeLabel(ex.mode)} · ${score}`;
            btn.onclick = () => {
                ui.examId = ex.id;
                ui.questionIdx = 0;
                ui.traceCaseIdx = 0;
                ui.editingTeachBack = false;
                ui.selectedLine = null;
                syncFileTabToActiveQuestion();
                renderCurrentView();
            };
            hist.appendChild(btn);
        });
        wrap.appendChild(hist);
    }

    const modeHeading = document.createElement('div');
    modeHeading.innerHTML = '<h3 class="text-sm font-bold text-gb-fgLightest">Choose Rehab Mode</h3><p class="text-xs text-gb-fgDark mt-0.5">Pick an instant comprehension drill or a targeted exam mode. All modes work well on small models.</p>';
    wrap.appendChild(modeHeading);

    const groupsWrap = document.createElement('div');
    groupsWrap.className = 'flex flex-col gap-3.5';
    MODE_GROUPS.forEach(group => {
        const modesInGroup = EXAM_MODES.filter(m => m.group === group.id);
        if (modesInGroup.length === 0) return;
        const sec = document.createElement('div');
        sec.className = 'flex flex-col gap-1.5';
        const gHead = document.createElement('div');
        gHead.className = 'text-[10px] font-bold uppercase tracking-wider text-gb-fgDark';
        gHead.textContent = group.label;
        sec.appendChild(gHead);

        const grid = document.createElement('div');
        grid.className = 'rehab-mode-grid';
        modesInGroup.forEach(mode => {
            const card = document.createElement('button');
            card.type = 'button';
            card.disabled = !mode.available;
            card.className = 'rehab-mode-tile'
                + (ui.selectedMode === mode.id && mode.available ? ' rehab-mode-tile-active' : '')
                + (!mode.available ? ' rehab-mode-tile-soon' : '');
            const pillHtml = mode.available
                ? (mode.instant ? '<span class="rehab-pill rehab-pill-strong">Instant</span>' : '<span class="rehab-pill rehab-pill-partial">LLM Gen</span>')
                : `<span class="rehab-pill rehab-pill-neutral">${mode.batchLabel || 'Soon'}</span>`;
            card.innerHTML = `<div class="flex items-center justify-between gap-2 w-full"><span class="flex items-center gap-1.5 font-bold text-xs text-gb-fgLightest min-w-0"><i data-lucide="${mode.icon}" class="w-3.5 h-3.5 text-gb-aquaAccent shrink-0"></i><span class="truncate"></span></span>${pillHtml}</div><p class="text-[11px] text-gb-fgDark text-left leading-snug mt-1"></p>`;
            card.querySelector('span span').textContent = mode.label;
            card.querySelector('p').textContent = mode.description;
            if (mode.available) {
                card.onclick = () => {
                    ui.selectedMode = mode.id;
                    ui.errorMessage = '';
                    renderCurrentView();
                };
            }
            grid.appendChild(card);
        });
        sec.appendChild(grid);
        groupsWrap.appendChild(sec);
    });
    wrap.appendChild(groupsWrap);

    const chosenMode = getExamMode(ui.selectedMode);
    if (chosenMode.id === 'cloze' || chosenMode.id === 'contract_cloze') {
        const configRow = document.createElement('div');
        configRow.className = 'bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg p-3.5 flex items-center justify-between gap-3';
        const lbl = document.createElement('span');
        lbl.className = 'text-[11px] font-bold uppercase tracking-wider text-gb-fgDark';
        lbl.textContent = 'Blanks to mask';
        const btns = document.createElement('div');
        btns.className = 'flex gap-1.5';
        [3, 4, 6].forEach(n => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'prune-chip px-3' + (ui.clozeCount === n ? ' prune-chip-active' : '');
            b.textContent = String(n);
            b.onclick = () => { ui.clozeCount = n; renderCurrentView(); };
            btns.appendChild(b);
        });
        configRow.appendChild(lbl);
        configRow.appendChild(btns);
        wrap.appendChild(configRow);
    } else if (chosenMode.id === 'defense') {
        const configRow = document.createElement('div');
        configRow.className = 'grid grid-cols-2 gap-3 bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg p-3.5';

        const countCol = document.createElement('div');
        countCol.className = 'flex flex-col gap-1.5';
        countCol.innerHTML = '<span class="text-[11px] font-bold uppercase tracking-wider text-gb-fgDark">Questions</span>';
        const countBtns = document.createElement('div');
        countBtns.className = 'flex gap-1.5';
        [2, 3, 4].forEach(n => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'prune-chip flex-1' + (ui.questionCount === n ? ' prune-chip-active' : '');
            b.textContent = String(n);
            b.onclick = () => { ui.questionCount = n; renderCurrentView(); };
            countBtns.appendChild(b);
        });
        countCol.appendChild(countBtns);

        const diffCol = document.createElement('div');
        diffCol.className = 'flex flex-col gap-1.5';
        diffCol.innerHTML = '<span class="text-[11px] font-bold uppercase tracking-wider text-gb-fgDark">Strictness</span>';
        const diffBtns = document.createElement('div');
        diffBtns.className = 'flex gap-1.5';
        [['standard', 'Standard'], ['strict', 'Strict']].forEach(([val, lbl]) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'prune-chip flex-1' + (ui.difficulty === val ? ' prune-chip-active' : '');
            b.textContent = lbl;
            b.onclick = () => { ui.difficulty = val; renderCurrentView(); };
            diffBtns.appendChild(b);
        });
        diffCol.appendChild(diffBtns);

        configRow.appendChild(countCol);
        configRow.appendChild(diffCol);
        wrap.appendChild(configRow);
    }

    if (ui.errorMessage) {
        const err = document.createElement('div');
        err.className = 'p-3 rounded-lg bg-gb-red/15 border border-gb-redAccent/40 text-xs text-gb-redAccent font-mono';
        err.textContent = ui.errorMessage;
        wrap.appendChild(err);
    }

    const ctaRow = document.createElement('div');
    ctaRow.className = 'flex items-center gap-2 mt-auto pt-2';

    const genBtn = document.createElement('button');
    genBtn.type = 'button';
    const modelId = resolveRehabModel();
    genBtn.disabled = ui.busyTask !== null || (!chosenMode.instant && !modelId);
    genBtn.className = 'flex-1 py-2.5 px-4 rounded-lg bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest font-bold text-sm flex items-center justify-center gap-2 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed';
    if (ui.busyTask === 'generating') {
        genBtn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> Examiner is preparing session...';
    } else if (!chosenMode.instant && !modelId) {
        genBtn.textContent = 'No Examiner model available';
    } else if (chosenMode.instant) {
        genBtn.innerHTML = `<i data-lucide="${chosenMode.icon}" class="w-4 h-4"></i> Start ${chosenMode.label}`;
    } else {
        genBtn.innerHTML = `<i data-lucide="sparkles" class="w-4 h-4"></i> Generate ${chosenMode.label}`;
    }
    genBtn.onclick = handleStartSelectedMode;
    ctaRow.appendChild(genBtn);

    if (ui.busyTask === 'generating') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'py-2.5 px-3 rounded-lg bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-fgLight text-xs font-bold border border-gb-bgLight3';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.onclick = () => {
            abortBusyTask();
            renderCurrentView();
        };
        ctaRow.appendChild(cancelBtn);
    }

    wrap.appendChild(ctaRow);
    return wrap;
}

async function handleStartSelectedMode() {
    if (!ui.session) return;
    const mode = getExamMode(ui.selectedMode);
    const modelId = resolveRehabModel();
    ui.errorMessage = '';

    if (mode.id === 'teachback' || mode.id === 'hunk_signoff' || mode.id === 'pr_review' || mode.id === 'spotlight') {
        let exam;
        if (mode.id === 'teachback') exam = createTeachBackExam(modelId);
        else if (mode.id === 'hunk_signoff') exam = createHunkSignoffExam(ui.session, modelId);
        else if (mode.id === 'pr_review') exam = createPrReviewExam(modelId);
        else exam = createSpotlightExam(ui.session, modelId);
        ui.busyTask = 'saving';
        renderCurrentView();
        try {
            ui.session.exams = (ui.session.exams || []).concat([exam]);
            ui.session = await saveRehabSession(ui.session);
            ui.examId = exam.id;
            ui.editingTeachBack = false;
            ui.activeHunkKey = '';
            ui.selectedLine = null;
        } catch (e) {
            ui.errorMessage = e.message || 'Could not start rehab session.';
        } finally {
            ui.busyTask = null;
            renderCurrentView();
        }
        return;
    }

    if (!modelId) return;
    ui.busyTask = 'generating';
    ui.abortController = new AbortController();
    renderCurrentView();

    const previousPrompts = [];
    (ui.session.exams || []).forEach(ex => {
        (ex.questions || []).forEach(q => {
            if (q && q.prompt) previousPrompts.push(q.prompt);
        });
    });

    try {
        let exam;
        if (mode.id === 'cloze' || mode.id === 'contract_cloze') {
            exam = await generateClozeExam(ui.session, modelId, {
                mode: mode.id,
                count: ui.clozeCount,
                signal: ui.abortController.signal
            });
        } else if (mode.id === 'tracer') {
            exam = await generateDryRunExam(ui.session, modelId, {
                signal: ui.abortController.signal
            });
        } else if (mode.id === 'dataflow') {
            exam = await generateDataFlowExam(ui.session, modelId, {
                signal: ui.abortController.signal
            });
        } else {
            exam = await generateDefenseExam(ui.session, modelId, {
                count: ui.questionCount,
                difficulty: ui.difficulty,
                previousPrompts,
                signal: ui.abortController.signal
            });
        }
        ui.session.exams = (ui.session.exams || []).concat([exam]);
        ui.session = await saveRehabSession(ui.session);
        ui.examId = exam.id;
        ui.questionIdx = 0;
        ui.traceCaseIdx = 0;
        if (mode.id === 'cloze' || mode.id === 'contract_cloze') {
            const firstBlank = exam.data && Array.isArray(exam.data.blanks) ? exam.data.blanks[0] : null;
            if (firstBlank && typeof firstBlank.fileIndex === 'number') {
                ui.fileIdx = firstBlank.fileIndex;
                ui.pendingScrollLineKey = firstBlank.lineKey;
            }
        } else if (mode.id === 'tracer') {
            const firstCase = exam.data && Array.isArray(exam.data.cases) ? exam.data.cases[0] : null;
            if (firstCase && firstCase.file) focusFileTabByPath(firstCase.file);
        } else if (mode.id === 'dataflow') {
            const firstStage = exam.data && Array.isArray(exam.data.stages) ? exam.data.stages[0] : null;
            if (firstStage && firstStage.file) focusFileTabByPath(firstStage.file);
        } else {
            syncFileTabToActiveQuestion();
        }
    } catch (e) {
        if (e.name !== 'AbortError') {
            ui.errorMessage = e.message || 'Failed to generate exam.';
        }
    } finally {
        ui.busyTask = null;
        ui.abortController = null;
        renderCurrentView();
    }
}

function focusFileTabByPath(targetPath) {
    if (!targetPath || !ui.session || !Array.isArray(ui.session.files)) return;
    const norm = targetPath.replace(/\\/g, '/').toLowerCase();
    let idx = ui.session.files.findIndex(f => (f.path || '').replace(/\\/g, '/').toLowerCase() === norm);
    if (idx < 0) {
        idx = ui.session.files.findIndex(f => (f.path || '').replace(/\\/g, '/').toLowerCase().endsWith(norm));
    }
    if (idx >= 0) ui.fileIdx = idx;
}

function createModeContext() {
    return {
        getSession: () => ui.session,
        resolveModel: (fallback) => resolveRehabModel() || fallback || null,
        isBusy: () => ui.busyTask !== null,
        getBusyTask: () => ui.busyTask,
        getBusyLabel: () => ui.busyLabel,
        setBusyLabel: (label) => { ui.busyLabel = label; renderCurrentView(); },
        startBusy: (task, label = '') => {
            ui.errorMessage = '';
            ui.busyTask = task;
            ui.busyLabel = label;
            ui.abortController = new AbortController();
            renderCurrentView();
            return ui.abortController.signal;
        },
        endBusy: () => {
            ui.busyTask = null;
            ui.busyLabel = '';
            ui.abortController = null;
            renderCurrentView();
        },
        cancelBusy: () => {
            abortBusyTask();
            renderCurrentView();
        },
        getError: () => ui.errorMessage,
        setError: (msg) => { ui.errorMessage = msg || ''; },
        getDraft: (key, fallback = '') => (ui.draftAnswers.has(key) ? ui.draftAnswers.get(key) : fallback),
        setDraft: (key, val) => ui.draftAnswers.set(key, val),
        clearDraft: (key) => ui.draftAnswers.delete(key),
        isEditingTeachBack: () => ui.editingTeachBack,
        setEditingTeachBack: (v) => { ui.editingTeachBack = Boolean(v); },
        getActiveHunkKey: () => ui.activeHunkKey,
        focusHunk: (fileIndex, hunkIndex, hunkKey = '', opts = {}) => {
            const changedFile = ui.fileIdx !== fileIndex;
            ui.fileIdx = fileIndex;
            ui.activeHunkKey = hunkKey;
            ui.recallMode = false;
            if (opts.skipRerender && !changedFile) {
                scrollDiffToHunk(el('rehab-diff-scroll'), hunkIndex);
                return;
            }
            ui.pendingScrollHunkIdx = hunkIndex;
            renderCurrentView();
        },
        getSelectedLine: () => ui.selectedLine,
        setSelectedLine: (sel) => { ui.selectedLine = sel; },
        getSpotlightTab: () => ui.spotlightTab,
        setSpotlightTab: (tab) => { ui.spotlightTab = tab; },
        getTraceCaseIdx: () => ui.traceCaseIdx,
        setTraceCaseIdx: (idx) => { ui.traceCaseIdx = idx; },
        focusFileByPath: (filePath) => {
            focusFileTabByPath(filePath);
            ui.recallMode = false;
            renderCurrentView();
        },
        focusLine: (fileIndex, lineKey) => {
            if (typeof fileIndex === 'number' && fileIndex >= 0) ui.fileIdx = fileIndex;
            ui.recallMode = false;
            ui.pendingScrollLineKey = lineKey;
            renderCurrentView();
        },
        openModePicker: () => {
            abortBusyTask();
            ui.examId = null;
            ui.errorMessage = '';
            ui.editingTeachBack = false;
            ui.selectedLine = null;
            renderCurrentView();
        },
        saveSession: async () => {
            ui.session = await saveRehabSession(ui.session);
        },
        render: () => renderCurrentView()
    };
}

function buildActiveExamPanel(exam) {
    if (exam.mode === 'teachback') {
        return renderTeachBackWorkPane(exam, createModeContext());
    }
    if (exam.mode === 'hunk_signoff') {
        return renderHunkSignoffWorkPane(exam, createModeContext());
    }
    if (exam.mode === 'pr_review') {
        return renderPrReviewWorkPane(exam, createModeContext());
    }
    if (exam.mode === 'spotlight') {
        return renderSpotlightWorkPane(exam, createModeContext());
    }
    if (exam.mode === 'cloze' || exam.mode === 'contract_cloze') {
        return renderClozeWorkPane(exam, createModeContext());
    }
    if (exam.mode === 'tracer') {
        return renderTracerWorkPane(exam, createModeContext());
    }
    if (exam.mode === 'dataflow') {
        return renderDataFlowWorkPane(exam, createModeContext());
    }
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 flex flex-col';

    // Top stepper + fresh exam control
    const topStrip = document.createElement('div');
    topStrip.className = 'px-4 py-2.5 border-b border-gb-bgLight2 bg-gb-bgDarkest flex items-center justify-between gap-2 shrink-0 flex-wrap';

    const steps = document.createElement('div');
    steps.className = 'flex items-center gap-1.5 flex-wrap';
    (exam.questions || []).forEach((q, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        let cls = 'rehab-step';
        if (idx === ui.questionIdx) cls += ' rehab-step-active';
        if (q.grade) cls += ` rehab-step-${q.grade.verdict}`;
        btn.className = cls;
        btn.textContent = q.id || `Q${idx + 1}`;
        btn.title = `${q.category}${q.grade ? ' · ' + q.grade.verdict : ''}`;
        btn.onclick = () => {
            ui.questionIdx = idx;
            ui.errorMessage = '';
            syncFileTabToActiveQuestion();
            renderCurrentView();
        };
        steps.appendChild(btn);
    });
    topStrip.appendChild(steps);

    const rightControls = document.createElement('div');
    rightControls.className = 'flex items-center gap-2 shrink-0';

    const modelBadge = document.createElement('span');
    modelBadge.className = 'text-[11px] font-mono text-gb-fgDark hidden sm:inline truncate max-w-[140px]';
    modelBadge.textContent = exam.model || '';
    modelBadge.title = `Conducted by ${exam.model || 'Examiner'}`;
    rightControls.appendChild(modelBadge);

    const freshBtn = document.createElement('button');
    freshBtn.type = 'button';
    freshBtn.className = 'rehab-tool-btn';
    freshBtn.innerHTML = '<i data-lucide="layout-grid" class="w-3.5 h-3.5"></i> Modes';
    freshBtn.disabled = ui.busyTask !== null;
    freshBtn.onclick = () => {
        ui.examId = null;
        ui.errorMessage = '';
        renderCurrentView();
    };
    rightControls.appendChild(freshBtn);
    topStrip.appendChild(rightControls);
    wrap.appendChild(topStrip);

    const scrollBody = document.createElement('div');
    scrollBody.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-4 scrollbar-hide';

    if (exam.status === 'completed' && exam.summary) {
        scrollBody.appendChild(buildCompletionBanner(exam));
    }

    const q = exam.questions[ui.questionIdx];
    if (q) {
        scrollBody.appendChild(buildQuestionCard(exam, q));
    }

    wrap.appendChild(scrollBody);
    return wrap;
}

function buildCompletionBanner(exam) {
    const s = exam.summary;
    const pct = typeof s.scorePercent === 'number' ? s.scorePercent : 0;
    const cls = pct >= 80 && s.missed === 0
        ? 'border-gb-greenAccent/40 bg-gb-greenAccent/10'
        : (pct >= 50 ? 'border-gb-yellowAccent/40 bg-gb-yellowAccent/10' : 'border-gb-redAccent/40 bg-gb-redAccent/10');
    const banner = document.createElement('div');
    banner.className = `rounded-lg border p-3.5 flex flex-wrap items-center justify-between gap-3 ${cls}`;

    const left = document.createElement('div');
    left.className = 'flex flex-col gap-0.5';
    const head = document.createElement('span');
    head.className = 'text-sm font-bold text-gb-fgLightest';
    head.textContent = `Exam Complete · ${pct}%`;
    const sub = document.createElement('span');
    sub.className = 'text-xs font-mono text-gb-fgMedium';
    sub.textContent = `${s.strong} strong · ${s.partial} partial · ${s.missed} missed`;
    left.appendChild(head);
    left.appendChild(sub);

    const againBtn = document.createElement('button');
    againBtn.type = 'button';
    againBtn.className = 'px-3 py-1.5 rounded bg-gb-bg border border-gb-bgLight3 hover:border-gb-blueAccent text-gb-fgLight text-xs font-bold flex items-center gap-1.5 transition-all';
    againBtn.innerHTML = '<i data-lucide="sparkles" class="w-3.5 h-3.5 text-gb-aquaAccent"></i> Fresh Questions';
    againBtn.onclick = () => {
        ui.examId = null;
        renderCurrentView();
    };

    banner.appendChild(left);
    banner.appendChild(againBtn);
    return banner;
}

function buildQuestionCard(exam, q) {
    const card = document.createElement('div');
    card.className = 'flex flex-col gap-4';

    // Category + clickable target file chip
    const metaRow = document.createElement('div');
    metaRow.className = 'flex flex-wrap items-center gap-2';

    const cat = document.createElement('span');
    cat.className = 'rehab-tag-chip';
    cat.textContent = q.category;
    metaRow.appendChild(cat);

    if (q.file) {
        const fileBtn = document.createElement('button');
        fileBtn.type = 'button';
        fileBtn.className = 'rehab-tool-btn font-mono';
        fileBtn.innerHTML = '<i data-lucide="file-code" class="w-3 h-3 text-gb-aquaAccent"></i><span></span>';
        fileBtn.querySelector('span').textContent = q.file;
        fileBtn.title = 'Jump left diff pane to this file';
        fileBtn.onclick = () => {
            syncFileTabToActiveQuestion();
            ui.recallMode = false;
            renderCurrentView();
        };
        metaRow.appendChild(fileBtn);
    }

    if (q.focus) {
        const focus = document.createElement('span');
        focus.className = 'text-xs text-gb-fgDark italic';
        focus.textContent = q.focus;
        metaRow.appendChild(focus);
    }
    card.appendChild(metaRow);

    const promptEl = document.createElement('div');
    promptEl.className = 'text-base font-bold text-gb-fgLightest leading-relaxed';
    promptEl.textContent = q.prompt;
    card.appendChild(promptEl);

    if (ui.errorMessage) {
        const err = document.createElement('div');
        err.className = 'p-3 rounded-lg bg-gb-red/15 border border-gb-redAccent/40 text-xs text-gb-redAccent font-mono';
        err.textContent = ui.errorMessage;
        card.appendChild(err);
    }

    if (!q.grade) {
        card.appendChild(buildAnswerComposer(exam, q));
    } else {
        card.appendChild(buildGradedResult(exam, q));
    }

    return card;
}

function draftKey(exam, q) {
    return `${exam.id}:${q.id}`;
}

function buildAnswerComposer(exam, q) {
    const box = document.createElement('div');
    box.className = 'flex flex-col gap-3';

    const key = draftKey(exam, q);
    const area = document.createElement('textarea');
    area.rows = 5;
    area.className = 'w-full bg-gb-bgDarkest border border-gb-bgLight2 text-gb-fgLight text-sm rounded-lg p-3.5 outline-none focus:ring-1 focus:ring-gb-blueAccent resize-y leading-relaxed';
    area.placeholder = 'Explain in your own words (1-4 concise sentences). Ctrl+Enter to submit...';
    area.value = ui.draftAnswers.has(key) ? ui.draftAnswers.get(key) : (q.answer || '');
    area.disabled = ui.busyTask !== null;
    area.addEventListener('input', () => ui.draftAnswers.set(key, area.value));
    area.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && ui.busyTask === null) {
            e.preventDefault();
            handleGradeQuestion(exam, q, area.value, false);
        }
    });
    box.appendChild(area);

    const actions = document.createElement('div');
    actions.className = 'flex flex-wrap items-center justify-between gap-2';

    const skipBtn = document.createElement('button');
    skipBtn.type = 'button';
    skipBtn.disabled = ui.busyTask !== null;
    skipBtn.className = 'px-3 py-2 rounded-lg bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-fgDark hover:text-gb-fgLight text-xs font-semibold border border-gb-bgLight3 transition-colors disabled:opacity-50';
    skipBtn.textContent = 'Skip & Reveal Answer';
    skipBtn.onclick = () => handleGradeQuestion(exam, q, '', true);

    const submitGroup = document.createElement('div');
    submitGroup.className = 'flex items-center gap-2';

    if (ui.busyTask === 'grading') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'px-3 py-2 rounded-lg bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-fgLight text-xs font-bold border border-gb-bgLight3';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.onclick = () => {
            abortBusyTask();
            renderCurrentView();
        };
        submitGroup.appendChild(cancelBtn);
    }

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.disabled = ui.busyTask !== null;
    submitBtn.className = 'px-4 py-2 rounded-lg bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
    submitBtn.innerHTML = ui.busyTask === 'grading'
        ? '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> Grading...'
        : '<i data-lucide="send" class="w-3.5 h-3.5"></i> Submit Answer';
    submitBtn.onclick = () => handleGradeQuestion(exam, q, area.value, false);
    submitGroup.appendChild(submitBtn);

    actions.appendChild(skipBtn);
    actions.appendChild(submitGroup);
    box.appendChild(actions);

    return box;
}

async function handleGradeQuestion(exam, q, rawAnswer, skipped) {
    const answer = typeof rawAnswer === 'string' ? rawAnswer.trim() : '';
    if (!skipped && !answer) {
        ui.errorMessage = 'Write a short answer first, or click "Skip & Reveal Answer".';
        renderCurrentView();
        return;
    }
    const modelId = resolveRehabModel() || exam.model;
    if (!modelId) {
        ui.errorMessage = 'Select an Examiner model first.';
        renderCurrentView();
        return;
    }

    ui.errorMessage = '';
    ui.busyTask = 'grading';
    ui.abortController = new AbortController();
    renderCurrentView();

    try {
        const grade = await gradeDefenseAnswer(ui.session, q, answer, modelId, {
            skipped,
            signal: ui.abortController.signal
        });
        q.answer = answer;
        q.skipped = skipped;
        q.grade = grade;
        ui.draftAnswers.delete(draftKey(exam, q));
        recomputeExamSummary(exam);
        ui.session = await saveRehabSession(ui.session);
    } catch (e) {
        if (e.name !== 'AbortError') {
            ui.errorMessage = e.message || 'Grading failed.';
        }
    } finally {
        ui.busyTask = null;
        ui.abortController = null;
        renderCurrentView();
    }
}

function buildGradedResult(exam, q) {
    const wrap = document.createElement('div');
    wrap.className = 'flex flex-col gap-3.5';
    const g = q.grade;

    const verdictLabel = g.verdict === 'strong' ? 'Strong' : (g.verdict === 'partial' ? 'Partially Right' : 'Gap / Missed');
    const verdictIcon = g.verdict === 'strong' ? 'check-circle-2' : (g.verdict === 'partial' ? 'alert-circle' : 'x-circle');

    const verdictBox = document.createElement('div');
    verdictBox.className = `rehab-verdict rehab-verdict-${g.verdict}`;
    verdictBox.innerHTML = `<div class="flex items-center gap-2 font-bold text-sm"><i data-lucide="${verdictIcon}" class="w-4 h-4"></i><span>${verdictLabel}</span></div>`;

    const feedbackDiv = document.createElement('div');
    feedbackDiv.className = 'prose prose-invert prose-gruvbox max-w-none text-sm mt-2 leading-relaxed';
    feedbackDiv.innerHTML = formatMarkdown(g.feedback || '');
    verdictBox.appendChild(feedbackDiv);

    if (Array.isArray(g.missedPoints) && g.missedPoints.length > 0) {
        const missedWrap = document.createElement('div');
        missedWrap.className = 'mt-3 pt-2.5 border-t border-gb-bgLight2/60';
        const mHead = document.createElement('div');
        mHead.className = 'text-[11px] font-bold uppercase tracking-wider text-gb-fgDark mb-1';
        mHead.textContent = 'Points to tighten up';
        missedWrap.appendChild(mHead);
        const ul = document.createElement('ul');
        ul.className = 'list-disc pl-5 text-xs text-gb-fgLight space-y-1';
        g.missedPoints.forEach(pt => {
            const li = document.createElement('li');
            li.textContent = pt;
            ul.appendChild(li);
        });
        missedWrap.appendChild(ul);
        verdictBox.appendChild(missedWrap);
    }
    wrap.appendChild(verdictBox);

    if (q.answer) {
        const yours = document.createElement('div');
        yours.className = 'bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg p-3 text-xs';
        const yHead = document.createElement('div');
        yHead.className = 'text-[10px] font-bold uppercase tracking-wider text-gb-fgDark mb-1';
        yHead.textContent = 'Your answer';
        const yBody = document.createElement('div');
        yBody.className = 'text-gb-fgMedium whitespace-pre-wrap leading-relaxed';
        yBody.textContent = q.answer;
        yours.appendChild(yHead);
        yours.appendChild(yBody);
        wrap.appendChild(yours);
    }

    if (g.modelAnswer) {
        const details = document.createElement('details');
        details.className = 'bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg overflow-hidden text-xs';
        const summary = document.createElement('summary');
        summary.className = 'px-3 py-2 font-bold text-gb-aquaAccent cursor-pointer select-none hover:bg-gb-bgLight1';
        summary.textContent = 'Reference answer';
        const body = document.createElement('div');
        body.className = 'px-3 pb-3 pt-1 prose prose-invert prose-gruvbox max-w-none text-xs';
        body.innerHTML = formatMarkdown(g.modelAnswer);
        details.appendChild(summary);
        details.appendChild(body);
        wrap.appendChild(details);
    }

    // Inline follow-up / debate thread
    wrap.appendChild(buildFollowupSection(exam, q));

    // Next-question navigation
    const nextIdx = exam.questions.findIndex((item, idx) => idx > ui.questionIdx && !item.grade);
    const navRow = document.createElement('div');
    navRow.className = 'flex justify-end gap-2 pt-1';
    if (nextIdx >= 0) {
        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'px-4 py-2 rounded-lg bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95';
        nextBtn.innerHTML = 'Next Question <i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>';
        nextBtn.onclick = () => {
            ui.questionIdx = nextIdx;
            ui.errorMessage = '';
            syncFileTabToActiveQuestion();
            renderCurrentView();
        };
        navRow.appendChild(nextBtn);
    } else if (ui.questionIdx + 1 < exam.questions.length) {
        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'px-3 py-1.5 rounded-lg bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-fgLight text-xs font-semibold border border-gb-bgLight3';
        nextBtn.textContent = `View Q${ui.questionIdx + 2}`;
        nextBtn.onclick = () => {
            ui.questionIdx++;
            syncFileTabToActiveQuestion();
            renderCurrentView();
        };
        navRow.appendChild(nextBtn);
    }
    if (navRow.childElementCount > 0) wrap.appendChild(navRow);

    return wrap;
}

function buildFollowupSection(exam, q) {
    const section = document.createElement('div');
    section.className = 'border border-gb-bgLight2 rounded-lg bg-gb-bgDarkest p-3 flex flex-col gap-2.5';

    const head = document.createElement('div');
    head.className = 'text-[11px] font-bold uppercase tracking-wider text-gb-fgDark flex items-center gap-1.5';
    head.innerHTML = '<i data-lucide="messages-square" class="w-3.5 h-3.5 text-gb-blueAccent"></i> Discuss / Push Back With Examiner';
    section.appendChild(head);

    const thread = document.createElement('div');
    thread.className = 'flex flex-col gap-2';
    (q.followups || []).forEach(turn => {
        const bubble = document.createElement('div');
        bubble.className = turn.role === 'user' ? 'rehab-followup-user' : 'rehab-followup-ai prose prose-invert prose-gruvbox max-w-none text-xs';
        if (turn.role === 'user') {
            bubble.textContent = turn.content;
        } else {
            bubble.innerHTML = formatMarkdown(turn.content);
        }
        thread.appendChild(bubble);
    });
    const streamSlot = document.createElement('div');
    streamSlot.id = 'rehab-followup-stream';
    streamSlot.className = 'rehab-followup-ai prose prose-invert prose-gruvbox max-w-none text-xs hidden';
    thread.appendChild(streamSlot);
    section.appendChild(thread);

    const row = document.createElement('div');
    row.className = 'flex gap-2';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'form-input text-xs flex-1';
    input.placeholder = 'Ask why, test an edge case, or challenge the grading...';
    input.disabled = ui.busyTask !== null;

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.disabled = ui.busyTask !== null;
    sendBtn.className = 'px-3 py-1.5 rounded bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-blueAccent border border-gb-bgLight3 text-xs font-bold shrink-0 disabled:opacity-50';
    sendBtn.textContent = ui.busyTask === 'followup' ? '...' : 'Ask';

    const send = () => {
        const text = input.value.trim();
        if (!text || ui.busyTask !== null) return;
        input.value = '';
        handleFollowup(exam, q, text, streamSlot);
    };
    sendBtn.onclick = send;
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            send();
        }
    });

    row.appendChild(input);
    row.appendChild(sendBtn);
    section.appendChild(row);
    return section;
}

async function handleFollowup(exam, q, userText, streamSlot) {
    const modelId = resolveRehabModel() || exam.model;
    if (!modelId) return;

    ui.errorMessage = '';
    ui.busyTask = 'followup';
    ui.abortController = new AbortController();

    q.followups = Array.isArray(q.followups) ? q.followups : [];
    const pendingUserTurn = { role: 'user', content: userText };
    q.followups.push(pendingUserTurn);
    renderCurrentView();

    const liveSlot = el('rehab-followup-stream');
    if (liveSlot) {
        liveSlot.classList.remove('hidden');
        liveSlot.textContent = 'Thinking...';
    }

    try {
        // Pass prior turns excluding the newly appended user prompt (askDefenseFollowup appends userText).
        const snapshotQ = Object.assign({}, q, { followups: q.followups.slice(0, -1) });
        const reply = await askDefenseFollowup(ui.session, snapshotQ, userText, modelId, {
            signal: ui.abortController.signal,
            onDelta: (soFar) => {
                const slot = el('rehab-followup-stream');
                if (slot) {
                    slot.classList.remove('hidden');
                    slot.innerHTML = formatMarkdown(soFar, { enhanceCode: false });
                }
            }
        });
        if (reply) {
            q.followups.push({ role: 'assistant', content: reply });
            ui.session = await saveRehabSession(ui.session);
        }
    } catch (e) {
        if (e.name !== 'AbortError') {
            ui.errorMessage = e.message || 'Follow-up request failed.';
        }
    } finally {
        ui.busyTask = null;
        ui.abortController = null;
        renderCurrentView();
    }
}

function renderCurrentView() {
    renderHeader();
    const body = el('rehab-modal-body');
    if (!body) return;
    if (ui.view === 'exam') {
        renderExamView(body);
    } else {
        renderDeckView(body);
    }
    lucide.createIcons();
}

export async function openRehabDeck() {
    ui.view = 'deck';
    ui.errorMessage = '';
    showModal();
    renderCurrentView();
    try {
        await refreshRehabSessions();
    } catch (e) {
        ui.inboxBanner = e.message || 'Could not load rehab sessions.';
    }
    if (ui.isOpen && ui.view === 'deck') {
        renderCurrentView();
    }
}

export async function openRehabForExecution(convId, msgIndex, payloadIndex = 0) {
    const conv = (store.conversations || []).find(c => c.id === convId) || getActiveConversation();
    ui.errorMessage = '';
    ui.view = 'deck';
    showModal();
    const body = el('rehab-modal-body');
    if (body) {
        body.innerHTML = '<div class="flex-1 flex items-center justify-center gap-2 text-gb-aquaAccent text-sm font-semibold"><i data-lucide="loader-2" class="w-5 h-5 animate-spin"></i> Loading execution diff...</div>';
        lucide.createIcons();
    }
    try {
        if (!rehabState.loaded) {
            await refreshRehabSessions().catch(() => {});
        }
        const session = await openOrCreateSessionFromExecution(conv, msgIndex, payloadIndex);
        openSessionInWorkbench(session);
    } catch (e) {
        ui.view = 'deck';
        ui.inboxBanner = e.message || 'Could not open execution payload for Rehab.';
        renderCurrentView();
    }
}

export function wireRehabModal() {
    const closeBtn = el('close-rehab-modal-btn');
    const modal = el('rehab-modal');
    const backBtn = el('rehab-back-deck-btn');
    const modelBtn = el('rehab-examiner-model-btn');

    if (closeBtn) closeBtn.onclick = closeRehabModal;
    if (modal) {
        modal.onclick = (e) => {
            if (e.target === modal) closeRehabModal();
        };
    }
    if (backBtn) {
        backBtn.onclick = () => {
            abortBusyTask();
            ui.view = 'deck';
            ui.errorMessage = '';
            renderCurrentView();
        };
    }
    if (modelBtn) {
        modelBtn.onclick = () => {
            if (ui.busyTask !== null) return;
            openModelModal('rehab', {
                onSelect: () => {
                    renderExaminerButton();
                    if (ui.isOpen && ui.view === 'exam' && !activeExam()) {
                        renderCurrentView();
                    }
                }
            });
        };
    }

    window.addEventListener(OPEN_REHAB_EXECUTION_EVENT, (e) => {
        const d = (e && e.detail) || {};
        openRehabForExecution(d.convId, d.msgIndex, d.payloadIndex || 0);
    });

    window.addEventListener(REHAB_UPDATED_EVENT, (e) => {
        const detail = (e && e.detail) || {};
        // Remote SSE updates refresh the cache and deck if it is currently visible.
        if (detail.type === 'rehab_updated' || detail.type === 'rehab_deleted') {
            refreshRehabSessions().then(() => {
                if (ui.isOpen && ui.view === 'deck') renderCurrentView();
            }).catch(() => {});
        } else {
            updateRehabHeaderBadge();
        }
    });
}
