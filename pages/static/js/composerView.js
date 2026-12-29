import { countTokens, updateTokenCount } from './tokens.js';
import { showConfirmModal } from './modals.js';
import { wireModalTabs } from './modalTabs.js';
import { copyTextToClipboard } from './clipboard.js';
import {
    parsePasteText,
    isStageablePaste,
    stagePayload,
    appendFilesToStaged,
    getStaged,
    hasStaged,
    clearStaged,
    composePrompt,
    toggleFileRemoved,
    toggleSectionRemoved,
    setRepoRemoved,
    isRepoFullyRemoved,
    isFileRemoved,
    isSectionRemoved,
    onComposerChange
} from './composer.js';

/**
 * DOM side of the structured-paste composer: the paste interceptor, the chip
 * bar above the prompt box, and the Pasted Context modal.
 *
 * The modal is built once per open. Removing or restoring an item updates the
 * affected row in place, so a large payload is never re-rendered on a click,
 * and file contents are only put in the DOM when a row is expanded.
 */

const FILES_PANEL = 'files';
const REPO_PREFIX = 'repo-';
const SECTION_PREFIX = 'sec-';
const COPY_FEEDBACK_MS = 2000;

let activePanel = FILES_PANEL;
let activeRepoName = '';

function el(id) {
    return document.getElementById(id);
}

function promptBox() {
    return el('prompt-input');
}

function tokenLabel(count) {
    return '~' + (Number(count) || 0).toLocaleString() + ' tok';
}

function plural(count, word) {
    return count + ' ' + word + (count === 1 ? '' : 's');
}

function iconHtml(name, cls) {
    return '<i data-lucide="' + name + '"' + (cls ? ' class="' + cls + '"' : '') + '></i>';
}

function refreshIcons() {
    try {
        lucide.createIcons();
    } catch (e) {
        console.warn('Failed to render icons', e);
    }
}

function fileTokens(file) {
    return countTokens((file && file.content) || '');
}

function activeFileStats(files, indices) {
    let count = 0;
    let tokens = 0;
    const list = Array.isArray(indices) ? indices : files.map((_, i) => i);
    list.forEach(i => {
        if (isFileRemoved(i)) return;
        const file = files[i];
        if (!file) return;
        count += 1;
        tokens += fileTokens(file);
    });
    return { count, tokens, total: list.length };
}

function activeSectionCount(sections) {
    return sections.filter((_, i) => !isSectionRemoved(i)).length;
}

// ---------------------------------------------------------------------------
// Chip bar
// ---------------------------------------------------------------------------

function buildChip(iconName, label, tokens, title, removed, onClick) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'composer-chip' + (removed ? ' composer-chip-removed' : '');
    chip.title = title;
    chip.innerHTML = iconHtml(iconName);

    const text = document.createElement('span');
    text.className = 'composer-chip-label';
    text.textContent = label;
    chip.appendChild(text);

    const tok = document.createElement('span');
    tok.className = 'composer-chip-tokens';
    tok.textContent = tokenLabel(tokens);
    chip.appendChild(tok);

    chip.onclick = onClick;
    return chip;
}

function buildBarAction(iconName, label, title, onClick, danger) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'composer-bar-action' + (danger ? ' composer-bar-action-danger' : '');
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.innerHTML = iconHtml(iconName);
    if (label) {
        const span = document.createElement('span');
        span.textContent = label;
        btn.appendChild(span);
    }
    btn.onclick = onClick;
    return btn;
}

function buildRepoChip(repo, repoIndex, files) {
    const stats = activeFileStats(files, repo.fileIndices);
    const removed = stats.total - stats.count;
    const label = stats.count === 0
        ? 'Repo ' + repo.name
        : 'Repo ' + repo.name + ' added' + (removed > 0 ? ' \u00b7 ' + removed + ' removed' : '');
    const title = 'View and manage ' + plural(stats.total, 'file') + ' in repo ' + repo.name;
    return buildChip('git-branch', label, stats.tokens, title, stats.count === 0,
        () => openPasteContextModal(REPO_PREFIX + repoIndex));
}

function buildFilesChip(files, indices) {
    const stats = activeFileStats(files, indices);
    const removed = stats.total - stats.count;
    const label = plural(stats.count, 'file') + (removed > 0 ? ' \u00b7 ' + removed + ' removed' : '');
    return buildChip('folder-open', label, stats.tokens, 'View and manage the pasted files',
        stats.count === 0, () => openPasteContextModal(FILES_PANEL));
}

function sectionLabel(section) {
    return section.repository ? section.title + ' \u00b7 ' + section.repository : section.title;
}

function buildSectionChip(section, index) {
    const removed = isSectionRemoved(index);
    const display = sectionLabel(section);
    const title = removed ? display + ' (removed, click to review)' : 'View ' + display;
    return buildChip(section.icon || 'file-text', display, countTokens(section.body || ''), title,
        removed, () => openPasteContextModal(SECTION_PREFIX + index));
}

export function renderComposerBar() {
    const bar = el('composer-bar');
    if (!bar) return;
    bar.innerHTML = '';

    const staged = getStaged();
    bar.classList.toggle('composer-bar-empty', !staged);
    if (!staged) return;

    const label = document.createElement('span');
    label.className = 'composer-bar-label';
    label.innerHTML = iconHtml('paperclip');
    const labelText = document.createElement('span');
    labelText.textContent = 'Attached';
    label.appendChild(labelText);
    bar.appendChild(label);

    const files = staged.parsed.files;
    const repos = staged.parsed.repositories || [];
    const loose = staged.parsed.looseFileIndices || [];
    repos.forEach((repo, rIdx) => bar.appendChild(buildRepoChip(repo, rIdx, files)));
    if (loose.length > 0) bar.appendChild(buildFilesChip(files, loose));
    else if (repos.length === 0 && files.length > 0) bar.appendChild(buildFilesChip(files));
    staged.parsed.sections.forEach((section, i) => bar.appendChild(buildSectionChip(section, i)));

    const spacer = document.createElement('span');
    spacer.className = 'composer-bar-spacer';
    bar.appendChild(spacer);

    bar.appendChild(buildBarAction('maximize-2', 'Raw', 'Expand to raw: put the full payload back into the prompt box', expandToRaw, false));
    bar.appendChild(buildBarAction('x', '', 'Discard the pasted context', confirmDiscard, true));
    refreshIcons();
}

// ---------------------------------------------------------------------------
// Paste handling
// ---------------------------------------------------------------------------

function insertAtCursor(input, text) {
    if (typeof input.setRangeText === 'function' && Number.isInteger(input.selectionStart)) {
        input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
        return;
    }
    input.value += text;
}

function stageIntoInput(input, raw, parsed, replaceText) {
    if (!stagePayload(raw, parsed)) return;
    const request = parsed.userRequest || '';
    if (replaceText) input.value = request;
    else insertAtCursor(input, request);
    // Lets the prompt box's own input listener recount tokens.
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
}

function readClipboardText(event) {
    const data = event.clipboardData;
    if (!data || typeof data.getData !== 'function') return '';
    try {
        return data.getData('text/plain') || '';
    } catch (e) {
        console.warn('Could not read the pasted text', e);
        return '';
    }
}

function appendIntoInput(input, raw, parsed) {
    if (!appendFilesToStaged(raw, parsed)) return false;
    const request = (parsed && parsed.userRequest) ? parsed.userRequest : '';
    if (input && !input.value.trim() && request) {
        input.value = request;
    }
    if (isModalOpen()) {
        renderModal();
    }
    if (input) {
        input.dispatchEvent(new Event('input', { bubbles: true }));
        if (!isModalOpen()) input.focus();
    }
    return true;
}

/**
 * Stages or merges a structured combineCopy context payload returned by an
 * agent directly into the prompt composer without using the clipboard.
 */
export function stageOrAppendContext(raw) {
    const parsed = parsePasteText(raw);
    if (!isStageablePaste(parsed)) {
        return { ok: false, mode: 'none', fileCount: 0 };
    }
    const fileCount = Array.isArray(parsed.files) ? parsed.files.length : 0;
    const input = promptBox();
    if (!hasStaged()) {
        if (input) stageIntoInput(input, raw, parsed, false);
        else stagePayload(raw, parsed);
        return { ok: true, mode: 'staged', fileCount };
    }
    if (appendIntoInput(input, raw, parsed)) {
        return { ok: true, mode: 'appended', fileCount };
    }
    return { ok: false, mode: 'unchanged', fileCount };
}

/** Plain text falls through to the browser; only structured payloads are staged. */
function handlePaste(event) {
    const input = event.currentTarget || promptBox();
    if (!input) return;

    const raw = readClipboardText(event);
    const parsed = parsePasteText(raw);
    if (!isStageablePaste(parsed)) return;

    event.preventDefault();
    if (!hasStaged()) {
        stageIntoInput(input, raw, parsed, false);
        return;
    }
    if (appendIntoInput(input, raw, parsed)) return;

    showConfirmModal(
        'Replace Pasted Context',
        'A pasted payload is already attached to this prompt. Replace it with the new one? The request text in the prompt box is replaced as well.',
        () => stageIntoInput(input, raw, parsed, true)
    );
}

// ---------------------------------------------------------------------------
// Bar and modal actions
// ---------------------------------------------------------------------------

function expandToRaw() {
    const input = promptBox();
    if (!input || !hasStaged()) return;
    input.value = composePrompt(input.value);
    clearStaged();
    closePasteContextModal();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
}

function confirmDiscard() {
    if (!hasStaged()) return;
    showConfirmModal(
        'Discard Pasted Context',
        'Remove every attached file and section? The request text in the prompt box is kept.',
        () => clearStaged()
    );
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

function isModalOpen() {
    const modal = el('paste-context-modal');
    return Boolean(modal) && !modal.classList.contains('opacity-0');
}

function setModalVisible(visible) {
    const modal = el('paste-context-modal');
    const box = el('paste-context-modal-box');
    if (!modal || !box) return;
    modal.classList.toggle('opacity-0', !visible);
    modal.classList.toggle('pointer-events-none', !visible);
    box.classList.toggle('translate-y-8', !visible);
    box.classList.toggle('translate-y-0', visible);
}

export function openPasteContextModal(panelId) {
    if (!hasStaged()) return;
    const staged = getStaged();
    const repos = (staged && staged.parsed && staged.parsed.repositories) ? staged.parsed.repositories : [];
    const defaultPanel = repos.length > 0 ? REPO_PREFIX + '0' : FILES_PANEL;
    activePanel = (typeof panelId === 'string' && panelId) ? panelId : defaultPanel;
    if (activePanel.indexOf(REPO_PREFIX) === 0) {
        const rIdx = Number(activePanel.slice(REPO_PREFIX.length));
        activeRepoName = repos[rIdx] ? repos[rIdx].name : '';
    } else {
        activeRepoName = '';
    }
    setModalVisible(true);
    renderModal();
}

export function closePasteContextModal() {
    setModalVisible(false);
}

function hasLooseFiles(parsed) {
    const loose = parsed.looseFileIndices || [];
    const repos = parsed.repositories || [];
    return loose.length > 0 || (repos.length === 0 && parsed.files.length > 0);
}

function panelIds(staged) {
    const ids = [];
    const repos = staged.parsed.repositories || [];
    repos.forEach((_, i) => ids.push(REPO_PREFIX + i));
    if (hasLooseFiles(staged.parsed)) ids.push(FILES_PANEL);
    staged.parsed.sections.forEach((_, i) => ids.push(SECTION_PREFIX + i));
    return ids;
}

function buildRailTab(id, iconName, label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'modal-tab';
    btn.setAttribute('data-panel', id);
    btn.innerHTML = iconHtml(iconName);
    const span = document.createElement('span');
    span.className = 'ctx-tab-label';
    span.textContent = label;
    span.title = label;
    btn.appendChild(span);
    return btn;
}

function buildPanelShell(id, title) {
    const panel = document.createElement('section');
    panel.className = 'modal-panel';
    panel.setAttribute('data-panel', id);

    const head = document.createElement('div');
    head.className = 'ctx-panel-head';

    const titles = document.createElement('div');
    titles.className = 'min-w-0';
    const heading = document.createElement('h3');
    heading.className = 'text-md font-bold text-gb-fgLightest truncate';
    heading.textContent = title;
    const sub = document.createElement('p');
    sub.className = 'ctx-panel-sub';
    titles.appendChild(heading);
    titles.appendChild(sub);

    const actions = document.createElement('div');
    actions.className = 'flex items-center gap-2 shrink-0';

    head.appendChild(titles);
    head.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'ctx-panel-body scrollbar-hide';

    panel.appendChild(head);
    panel.appendChild(body);
    return { panel, sub, actions, body };
}

function buildBadge(text, cls, title) {
    const span = document.createElement('span');
    span.className = 'prune-badge ' + cls;
    span.textContent = text;
    if (title) span.title = title;
    return span;
}

function buildActionButton(action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctx-action-btn';
    btn.setAttribute('data-ctx-action', action);
    return btn;
}

function setToggleButton(btn, removed, restoreText) {
    const addLabel = restoreText || 'Restore';
    btn.classList.toggle('ctx-action-restore', removed);
    btn.classList.toggle('ctx-action-danger', !removed);
    btn.innerHTML = iconHtml(removed ? (addLabel === 'Add' ? 'plus' : 'rotate-ccw') : 'trash-2')
        + '<span>' + (removed ? addLabel : 'Remove') + '</span>';
    btn.title = removed ? 'Add this back into the prompt' : 'Leave this out of the prompt';
}

function applyFileState(row, index) {
    const removed = isFileRemoved(index);
    row.classList.toggle('ctx-file-removed', removed);
    const btn = row.querySelector('[data-ctx-action="toggle-file"]');
    if (btn) setToggleButton(btn, removed, 'Add');
}

/** Content is only put in the DOM while the row is open. */
function toggleFileBody(row, file) {
    const existing = row.querySelector('.ctx-file-body');
    if (existing) {
        existing.remove();
        row.classList.remove('ctx-file-open');
        return;
    }
    const body = document.createElement('div');
    body.className = 'ctx-file-body';
    const pre = document.createElement('pre');
    pre.className = 'prompt-section-body ctx-pre';
    pre.textContent = file.content || '';
    body.appendChild(pre);
    row.appendChild(body);
    row.classList.add('ctx-file-open');
}

function buildFileRow(file, index, onAfterToggle) {
    const row = document.createElement('div');
    row.className = 'ctx-file-row';
    row.setAttribute('data-file-index', String(index));
    row.setAttribute('data-file-path', (file.path || '').toLowerCase());

    const head = document.createElement('div');
    head.className = 'ctx-file-head';
    head.innerHTML = iconHtml('chevron-right', 'ctx-file-chevron')
        + iconHtml(file.isPruned ? 'scissors' : 'file-code', 'ctx-file-icon');

    const path = document.createElement('span');
    path.className = 'ctx-file-path';
    path.textContent = file.path || '(unnamed file)';
    path.title = file.path || '';
    head.appendChild(path);

    const meta = document.createElement('div');
    meta.className = 'prune-row-meta shrink-0';
    meta.appendChild(buildBadge(tokenLabel(fileTokens(file)), 'prune-badge-tokens'));
    if (file.isPartial) meta.appendChild(buildBadge('PARTIAL', 'prune-badge-partial', 'Some line ranges are hidden'));
    if (file.isPruned) meta.appendChild(buildBadge('PRUNED', 'prune-badge-pruned', file.prunedReason || ''));
    head.appendChild(meta);

    const toggle = buildActionButton('toggle-file');
    toggle.onclick = (e) => {
        e.stopPropagation();
        if (!toggleFileRemoved(index)) return;
        applyFileState(row, index);
        if (typeof onAfterToggle === 'function') onAfterToggle();
        refreshIcons();
    };
    head.appendChild(toggle);

    head.onclick = () => toggleFileBody(row, file);
    row.appendChild(head);
    applyFileState(row, index);
    return row;
}

function buildFilterBar(placeholder, listContainer) {
    const wrap = document.createElement('div');
    wrap.className = 'ctx-filter-bar';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ctx-filter-input';
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    input.addEventListener('input', () => {
        const q = input.value.trim().toLowerCase();
        listContainer.querySelectorAll('.ctx-file-row').forEach(row => {
            const p = row.getAttribute('data-file-path') || '';
            row.classList.toggle('hidden', Boolean(q) && p.indexOf(q) === -1);
        });
    });
    wrap.appendChild(input);
    return wrap;
}

function setRepoBulkButton(btn, repoName) {
    const allRemoved = isRepoFullyRemoved(repoName);
    btn.classList.toggle('ctx-action-restore', allRemoved);
    btn.classList.toggle('ctx-action-danger', !allRemoved);
    btn.innerHTML = iconHtml(allRemoved ? 'plus' : 'trash-2') + '<span>' + (allRemoved ? 'Add repo' : 'Remove repo') + '</span>';
    btn.title = allRemoved ? 'Add every file in this repository back' : 'Remove every file in this repository';
}

function updateRepoPanelHeader(repo, repoIndex, files) {
    const sub = el('paste-ctx-repo-sub-' + repoIndex);
    if (sub) {
        const stats = activeFileStats(files, repo.fileIndices);
        sub.textContent = stats.count + ' of ' + plural(stats.total, 'file') + ' included \u00b7 ' + tokenLabel(stats.tokens);
    }
    const tab = document.querySelector('#paste-ctx-tabs [data-panel="' + REPO_PREFIX + repoIndex + '"]');
    if (tab) tab.classList.toggle('ctx-tab-removed', isRepoFullyRemoved(repo.name));
    const bulk = el('paste-ctx-repo-bulk-' + repoIndex);
    if (bulk) setRepoBulkButton(bulk, repo.name);
}

function buildRepoPanel(repo, repoIndex, files) {
    const panelId = REPO_PREFIX + repoIndex;
    const shell = buildPanelShell(panelId, 'Repo ' + repo.name);
    shell.sub.id = 'paste-ctx-repo-sub-' + repoIndex;

    const bulkBtn = buildActionButton('toggle-repo');
    bulkBtn.id = 'paste-ctx-repo-bulk-' + repoIndex;
    setRepoBulkButton(bulkBtn, repo.name);
    bulkBtn.onclick = () => {
        const nextRemoved = !isRepoFullyRemoved(repo.name);
        if (!setRepoRemoved(repo.name, nextRemoved)) return;
        shell.body.querySelectorAll('.ctx-file-row').forEach(row => {
            const idx = Number(row.getAttribute('data-file-index'));
            if (Number.isInteger(idx)) applyFileState(row, idx);
        });
        updateRepoPanelHeader(repo, repoIndex, files);
        refreshIcons();
    };
    shell.actions.appendChild(bulkBtn);

    if (repo.fileIndices.length > 5) {
        shell.body.appendChild(buildFilterBar('Filter files in ' + repo.name + '...', shell.body));
    }
    repo.fileIndices.forEach(i => {
        shell.body.appendChild(buildFileRow(files[i], i, () => updateRepoPanelHeader(repo, repoIndex, files)));
    });
    return shell.panel;
}

function buildFilesPanel(files, indices) {
    const shell = buildPanelShell(FILES_PANEL, 'Files');
    shell.sub.id = 'paste-ctx-files-sub';
    const list = Array.isArray(indices) ? indices : files.map((_, i) => i);
    if (list.length > 5) {
        shell.body.appendChild(buildFilterBar('Filter files...', shell.body));
    }
    list.forEach(i => shell.body.appendChild(buildFileRow(files[i], i)));
    return shell.panel;
}

function buildCopyButton(text) {
    const btn = buildActionButton('copy');
    const idle = iconHtml('copy') + '<span>Copy</span>';
    btn.innerHTML = idle;
    btn.title = 'Copy this section';
    btn.onclick = async () => {
        let ok = false;
        try {
            ok = await copyTextToClipboard(text);
        } catch (e) {
            console.error('Failed to copy the section', e);
        }
        if (!ok) return;
        btn.innerHTML = iconHtml('check') + '<span>Copied</span>';
        refreshIcons();
        setTimeout(() => {
            if (!btn.isConnected) return;
            btn.innerHTML = idle;
            refreshIcons();
        }, COPY_FEEDBACK_MS);
    };
    return btn;
}

function applySectionState(index) {
    const id = SECTION_PREFIX + index;
    const removed = isSectionRemoved(index);

    const panel = document.querySelector('#paste-ctx-panels [data-panel="' + id + '"]');
    if (panel) {
        panel.classList.toggle('ctx-section-removed', removed);
        const btn = panel.querySelector('[data-ctx-action="toggle-section"]');
        if (btn) setToggleButton(btn, removed);
    }

    const tab = document.querySelector('#paste-ctx-tabs [data-panel="' + id + '"]');
    if (tab) tab.classList.toggle('ctx-tab-removed', removed);
}

function buildSectionPanel(section, index) {
    const shell = buildPanelShell(SECTION_PREFIX + index, section.title);
    shell.sub.textContent = tokenLabel(countTokens(section.body || ''));
    shell.actions.appendChild(buildCopyButton(section.body || ''));

    const toggle = buildActionButton('toggle-section');
    toggle.onclick = () => {
        if (!toggleSectionRemoved(index)) return;
        applySectionState(index);
        refreshIcons();
    };
    shell.actions.appendChild(toggle);

    const pre = document.createElement('pre');
    pre.className = 'prompt-section-body ctx-section-pre';
    pre.textContent = section.body || '';
    shell.body.appendChild(pre);
    return shell.panel;
}

function updateModalSummary() {
    const staged = getStaged();
    if (!staged) return;
    const { files, sections } = staged.parsed;
    const repos = staged.parsed.repositories || [];
    const loose = staged.parsed.looseFileIndices || [];
    const stats = activeFileStats(files);

    repos.forEach((repo, rIdx) => updateRepoPanelHeader(repo, rIdx, files));

    const filesSub = el('paste-ctx-files-sub');
    if (filesSub) {
        const looseIndices = loose.length > 0 ? loose : files.map((_, i) => i);
        const looseStats = activeFileStats(files, looseIndices);
        filesSub.textContent = looseStats.count + ' of ' + plural(looseStats.total, 'file') + ' included \u00b7 ' + tokenLabel(looseStats.tokens);
    }

    const summary = el('paste-ctx-summary');
    if (!summary) return;
    const input = promptBox();
    const total = countTokens(composePrompt(input ? input.value : ''));
    const parts = [];
    if (repos.length > 0) {
        const activeRepos = repos.filter(r => !isRepoFullyRemoved(r.name)).length;
        parts.push(activeRepos + '/' + plural(repos.length, 'repo'));
    }
    if (files.length > 0) parts.push(stats.count + '/' + files.length + ' files');
    if (sections.length > 0) parts.push(activeSectionCount(sections) + '/' + sections.length + ' sections');
    parts.push(tokenLabel(total) + ' will be sent');
    summary.textContent = parts.join(' \u00b7 ');
}

function renderModal() {
    const staged = getStaged();
    const rail = el('paste-ctx-tabs');
    const host = el('paste-ctx-panels');
    if (!staged || !rail || !host) {
        closePasteContextModal();
        return;
    }

    const repos = staged.parsed.repositories || [];
    if (activeRepoName) {
        const matchIdx = repos.findIndex(r => r.name === activeRepoName);
        if (matchIdx !== -1) activePanel = REPO_PREFIX + matchIdx;
    }

    const ids = panelIds(staged);
    if (ids.length === 0) {
        closePasteContextModal();
        return;
    }
    if (ids.indexOf(activePanel) === -1) activePanel = ids[0];

    rail.innerHTML = '';
    host.innerHTML = '';

    const files = staged.parsed.files;
    repos.forEach((repo, rIdx) => {
        rail.appendChild(buildRailTab(REPO_PREFIX + rIdx, 'git-branch', 'Repo ' + repo.name + ' (' + repo.fileIndices.length + ')'));
        host.appendChild(buildRepoPanel(repo, rIdx, files));
    });
    if (hasLooseFiles(staged.parsed)) {
        const looseIndices = (staged.parsed.looseFileIndices && staged.parsed.looseFileIndices.length > 0)
            ? staged.parsed.looseFileIndices
            : files.map((_, i) => i);
        rail.appendChild(buildRailTab(FILES_PANEL, 'folder-open', 'Files (' + looseIndices.length + ')'));
        host.appendChild(buildFilesPanel(files, looseIndices));
    }
    staged.parsed.sections.forEach((section, i) => {
        rail.appendChild(buildRailTab(SECTION_PREFIX + i, section.icon || 'file-text', sectionLabel(section)));
        host.appendChild(buildSectionPanel(section, i));
        applySectionState(i);
    });

    // The panel list changes with every payload, so the rail is re-wired on
    // each open; the shared helper keeps a single click listener regardless.
    const switchTo = wireModalTabs({
        railId: 'paste-ctx-tabs',
        hostId: 'paste-ctx-panels',
        panels: ids,
        onSwitch: (id) => {
            activePanel = id;
            if (id.indexOf(REPO_PREFIX) === 0) {
                const rIdx = Number(id.slice(REPO_PREFIX.length));
                activeRepoName = repos[rIdx] ? repos[rIdx].name : '';
            } else {
                activeRepoName = '';
            }
        }
    });
    switchTo(activePanel);

    updateModalSummary();
    refreshIcons();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function handleComposerChange() {
    renderComposerBar();
    updateTokenCount();
    if (!hasStaged()) {
        closePasteContextModal();
    } else if (isModalOpen()) {
        updateModalSummary();
    }
}

function bindClick(id, handler) {
    const btn = el(id);
    if (btn) btn.addEventListener('click', handler);
}

export function wireComposer() {
    const input = promptBox();
    if (input) input.addEventListener('paste', handlePaste);

    onComposerChange(handleComposerChange);

    const modal = el('paste-context-modal');
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closePasteContextModal();
        });
    }

    bindClick('close-paste-ctx-btn', closePasteContextModal);
    bindClick('paste-ctx-done-btn', closePasteContextModal);
    bindClick('paste-ctx-raw-btn', expandToRaw);
    bindClick('paste-ctx-discard-btn', confirmDiscard);

    renderComposerBar();
}
