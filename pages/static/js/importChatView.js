import { store } from './storage.js';
import { countTokens, updateTokenCount } from './tokens.js';
import { showConfirmModal } from './modals.js';
import { saveConversations, renderSidebar } from './sidebar.js';
import { renderChat } from './chat.js';
import {
    MAX_IMPORT_TURNS,
    DEFAULT_IMPORT_LABEL,
    normalizeImportTurns,
    buildImportedConversation,
    finalizeImportedConversation
} from './importChat.js';

/**
 * DOM side of chat import: one card per pasted message, in order.
 *
 * Typing only updates that card's token badge and a debounced footer summary,
 * so a long transcript is never re-rendered on a keystroke. The list is
 * rebuilt only when cards are added, moved or removed, and every value is
 * assigned through .value or textContent, never parsed as markup.
 */

const LABEL_STORAGE_KEY = 'copilot_import_label_v1';
const SUMMARY_DEBOUNCE_MS = 150;
const ROLE_USER = 'user';
const ROLE_AI = 'assistant';
const ROLE_LABELS = { user: 'User', assistant: 'AI' };
const PLACEHOLDERS = {
    user: 'Paste the user request here...',
    assistant: 'Paste the AI response here...'
};

let turns = [];
let turnCounter = 0;
let summaryTimer = null;

function el(id) {
    return document.getElementById(id);
}

function refreshIcons(root) {
    try {
        lucide.createIcons(root ? { root } : undefined);
    } catch (e) {
        console.warn('Failed to render import dialog icons', e);
    }
}

function readStoredLabel() {
    try {
        return localStorage.getItem(LABEL_STORAGE_KEY) || '';
    } catch (e) {
        console.warn('Could not read the last import label', e);
        return '';
    }
}

function storeLabel(label) {
    try {
        localStorage.setItem(LABEL_STORAGE_KEY, label);
    } catch (e) {
        console.warn('Could not remember the import label', e);
    }
}

function inputValue(id) {
    const input = el(id);
    return (input && typeof input.value === 'string') ? input.value : '';
}

function newTurn(role) {
    turnCounter = (turnCounter + 1) % 1000000000;
    return { id: 't' + turnCounter, role: role === ROLE_AI ? ROLE_AI : ROLE_USER, text: '' };
}

function oppositeRole(role) {
    return role === ROLE_USER ? ROLE_AI : ROLE_USER;
}

function hasAnyText() {
    return turns.some(t => t.text.trim().length > 0);
}

function findIndex(id) {
    return turns.findIndex(t => t.id === id);
}

function tokenText(text) {
    const count = countTokens(text);
    return count > 0 ? '\u2248' + count.toLocaleString() + ' tok' : 'empty';
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

function iconButton(iconName, title, onClick, danger) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'import-turn-btn' + (danger ? ' import-turn-btn-danger' : '');
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.innerHTML = '<i data-lucide="' + iconName + '"></i>';
    btn.addEventListener('click', onClick);
    return btn;
}

function applyRoleState(card, turn) {
    card.classList.toggle('import-turn-user', turn.role === ROLE_USER);
    card.classList.toggle('import-turn-assistant', turn.role === ROLE_AI);
    card.querySelectorAll('[data-import-role]').forEach(btn => {
        const on = btn.getAttribute('data-import-role') === turn.role;
        btn.classList.toggle('segmented-btn-active', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    const textarea = card.querySelector('textarea');
    if (textarea) textarea.placeholder = PLACEHOLDERS[turn.role];
}

function buildRoleToggle(turn, card) {
    const group = document.createElement('div');
    group.className = 'segmented';
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', 'Who wrote this message');

    [ROLE_USER, ROLE_AI].forEach(role => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'segmented-btn';
        btn.textContent = ROLE_LABELS[role];
        btn.setAttribute('role', 'radio');
        btn.setAttribute('data-import-role', role);
        btn.addEventListener('click', () => {
            if (turn.role === role) return;
            turn.role = role;
            applyRoleState(card, turn);
            scheduleSummary();
        });
        group.appendChild(btn);
    });
    return group;
}

function buildTextarea(turn, tokens) {
    const textarea = document.createElement('textarea');
    textarea.className = 'form-input form-input-mono import-turn-text';
    textarea.rows = 6;
    textarea.spellcheck = false;
    textarea.value = turn.text;
    textarea.addEventListener('input', () => {
        turn.text = textarea.value;
        tokens.textContent = tokenText(turn.text);
        scheduleSummary();
    });
    textarea.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            addTurn(oppositeRole(turn.role), turn.id);
        }
    });
    return textarea;
}

function buildCard(turn, index, total) {
    const card = document.createElement('div');
    card.className = 'import-turn';
    card.setAttribute('data-turn-id', turn.id);

    const head = document.createElement('div');
    head.className = 'import-turn-head';

    const number = document.createElement('span');
    number.className = 'import-turn-number';
    number.textContent = '#' + (index + 1);
    head.appendChild(number);
    head.appendChild(buildRoleToggle(turn, card));

    const tokens = document.createElement('span');
    tokens.className = 'import-turn-tokens';
    tokens.textContent = tokenText(turn.text);
    head.appendChild(tokens);

    const up = iconButton('arrow-up', 'Move up', () => moveTurn(turn.id, -1));
    up.disabled = index === 0;
    const down = iconButton('arrow-down', 'Move down', () => moveTurn(turn.id, 1));
    down.disabled = index === total - 1;
    head.appendChild(up);
    head.appendChild(down);
    head.appendChild(iconButton('trash-2', 'Remove this message', () => removeTurn(turn.id), true));

    card.appendChild(head);
    card.appendChild(buildTextarea(turn, tokens));
    applyRoleState(card, turn);
    return card;
}

function focusTurn(id) {
    const list = el('import-chat-list');
    if (!list) return;
    const card = list.querySelector('[data-turn-id="' + id + '"]');
    if (!card) return;
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const textarea = card.querySelector('textarea');
    if (textarea) textarea.focus({ preventScroll: true });
}

function renderList(focusId) {
    const list = el('import-chat-list');
    if (!list) return;
    const scrollTop = list.scrollTop;
    list.innerHTML = '';

    if (turns.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'import-chat-empty';
        empty.textContent = 'No messages yet. Add a user message or an AI response below.';
        list.appendChild(empty);
    }
    turns.forEach((turn, i) => list.appendChild(buildCard(turn, i, turns.length)));

    list.scrollTop = scrollTop;
    refreshIcons(list);
    scheduleSummary();
    if (focusId) focusTurn(focusId);
}

// ---------------------------------------------------------------------------
// Turn list edits
// ---------------------------------------------------------------------------

/** Adds a box after `afterId`, or at the end. Without a role it follows the last box. */
function addTurn(role, afterId) {
    if (turns.length >= MAX_IMPORT_TURNS) {
        alert(`An import can hold at most ${MAX_IMPORT_TURNS.toLocaleString()} messages.`);
        return;
    }
    const last = turns.length > 0 ? turns[turns.length - 1] : null;
    const turn = newTurn(role || (last ? oppositeRole(last.role) : ROLE_USER));
    const at = afterId ? findIndex(afterId) : -1;
    if (at >= 0) turns.splice(at + 1, 0, turn);
    else turns.push(turn);
    renderList(turn.id);
}

function moveTurn(id, delta) {
    const from = findIndex(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= turns.length) return;
    const moved = turns.splice(from, 1)[0];
    turns.splice(to, 0, moved);
    renderList(id);
}

function removeTurn(id) {
    const index = findIndex(id);
    if (index < 0) return;
    const drop = () => {
        const at = findIndex(id);
        if (at < 0) return;
        turns.splice(at, 1);
        renderList();
    };
    if (!turns[index].text.trim()) {
        drop();
        return;
    }
    showConfirmModal('Remove Message', `Remove message #${index + 1}? Its pasted text is discarded.`, drop);
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

function renderNotes(result) {
    const box = el('import-chat-warnings');
    if (!box) return;
    box.innerHTML = '';
    const notes = result.errors.map(text => ({ text, error: true }))
        .concat(result.warnings.map(text => ({ text, error: false })));
    box.classList.toggle('import-chat-warnings-empty', notes.length === 0);
    notes.forEach(note => {
        const line = document.createElement('div');
        line.className = note.error ? 'import-chat-note-error' : 'import-chat-note';
        line.textContent = (note.error ? '\u2718 ' : '\u26a0 ') + note.text;
        box.appendChild(line);
    });
}

function setConfirmEnabled(enabled) {
    const btn = el('import-chat-confirm-btn');
    if (!btn) return;
    btn.disabled = !enabled;
    btn.classList.toggle('opacity-50', !enabled);
    btn.classList.toggle('cursor-not-allowed', !enabled);
}

function updateSummary() {
    const result = normalizeImportTurns(turns);
    const count = result.turns.length;
    const tokens = result.turns.reduce((sum, t) => sum + countTokens(t.text), 0);
    const summary = el('import-chat-summary');
    if (summary) {
        summary.textContent = count + ' message' + (count === 1 ? '' : 's')
            + ' \u00b7 \u2248' + tokens.toLocaleString() + ' tok';
    }
    renderNotes(result);
    setConfirmEnabled(count > 0 && result.errors.length === 0);
}

function scheduleSummary() {
    if (summaryTimer) clearTimeout(summaryTimer);
    summaryTimer = setTimeout(() => {
        summaryTimer = null;
        updateSummary();
    }, SUMMARY_DEBOUNCE_MS);
}

// ---------------------------------------------------------------------------
// Dialog lifecycle
// ---------------------------------------------------------------------------

export function isImportChatOpen() {
    const modal = el('import-chat-modal');
    return Boolean(modal) && !modal.classList.contains('opacity-0');
}

function setVisible(visible) {
    const modal = el('import-chat-modal');
    const box = el('import-chat-modal-box');
    if (!modal || !box) return;
    modal.classList.toggle('opacity-0', !visible);
    modal.classList.toggle('pointer-events-none', !visible);
    box.classList.toggle('translate-y-8', !visible);
    box.classList.toggle('translate-y-0', visible);
}

export function openImportChatModal() {
    if (store.isProcessing) {
        alert('Please stop the current generation before importing a chat.');
        return;
    }
    if (turns.length === 0) turns = [newTurn(ROLE_USER)];
    const labelInput = el('import-chat-label');
    if (labelInput && !labelInput.value) labelInput.value = readStoredLabel();
    setVisible(true);
    renderList(hasAnyText() ? null : turns[0].id);
}

function resetState() {
    turns = [];
    if (summaryTimer) {
        clearTimeout(summaryTimer);
        summaryTimer = null;
    }
    const titleInput = el('import-chat-title');
    if (titleInput) titleInput.value = '';
    const list = el('import-chat-list');
    if (list) list.innerHTML = '';
    renderNotes({ errors: [], warnings: [] });
}

function closeAndReset() {
    setVisible(false);
    resetState();
}

/** Closes the dialog, asking first when anything has been pasted. */
export function requestCloseImportChat() {
    if (!isImportChatOpen()) return;
    if (!hasAnyText()) {
        closeAndReset();
        return;
    }
    showConfirmModal('Discard Import', 'Close the import dialog? Everything pasted into it so far is discarded.', closeAndReset);
}

function buildConversation(result) {
    const label = inputValue('import-chat-label').trim() || DEFAULT_IMPORT_LABEL;
    const conv = buildImportedConversation({
        title: inputValue('import-chat-title'),
        label,
        turns: result.turns,
        existingIds: new Set(store.conversations.map(c => c.id))
    }, Date.now());
    const report = finalizeImportedConversation(conv);
    return { conv, report, label };
}

function runImport() {
    if (store.isProcessing) {
        alert('Please stop the current generation before importing a chat.');
        return;
    }
    const result = normalizeImportTurns(turns);
    if (result.turns.length === 0) {
        alert('Paste at least one message before importing.');
        return;
    }
    if (result.errors.length > 0) {
        alert(result.errors.join('\n'));
        return;
    }

    let built;
    try {
        built = buildConversation(result);
    } catch (e) {
        console.error('Importing the chat failed', e);
        alert('Import failed: ' + ((e && e.message) ? e.message : 'unknown error'));
        return;
    }

    store.conversations.unshift(built.conv);
    store.activeConvId = built.conv.id;
    storeLabel(built.label);
    saveConversations();
    renderSidebar();
    renderChat();
    updateTokenCount();
    closeAndReset();

    if (built.report.failures > 0) {
        alert(`The chat was imported, but ${built.report.failures} response(s) carried a payload that could not be processed. See the browser console for details.`);
    }
}

function bindClick(id, handler) {
    const btn = el(id);
    if (btn) btn.addEventListener('click', () => handler());
}

export function wireImportChat() {
    bindClick('open-import-chat-btn', openImportChatModal);
    bindClick('close-import-chat-btn', requestCloseImportChat);
    bindClick('import-chat-cancel-btn', requestCloseImportChat);
    bindClick('import-chat-confirm-btn', runImport);
    bindClick('import-chat-add-user', () => addTurn(ROLE_USER));
    bindClick('import-chat-add-ai', () => addTurn(ROLE_AI));

    const modal = el('import-chat-modal');
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) requestCloseImportChat();
        });
    }
}
