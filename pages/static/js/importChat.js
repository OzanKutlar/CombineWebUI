import { ensureVariants } from './messageTree.js';
import { splitInlineThinking, getInlineTags } from './reasoning.js';
import { handleExecutionPayload } from './execution.js';
import { handleSelectPayload } from './selectPayload.js';
import { handlePrunePayload } from './prune.js';

/**
 * Chat import: messages pasted from another service become a normal thread.
 *
 * Pure data apart from the payload handlers it reuses, which only touch the
 * conversation passed in. importChatView.js owns the dialog.
 */

export const MAX_IMPORT_TURNS = 2000;
export const MAX_IMPORT_CHARS = 5000000;
export const MAX_IMPORT_TITLE = 120;
export const MAX_IMPORT_LABEL = 80;
export const DEFAULT_IMPORT_LABEL = 'Imported';

const ROLE_USER = 'user';
const ROLE_AI = 'assistant';
// Matches the automatic title saveHistory gives a new chat, so Auto Name
// still treats an untitled import as unnamed.
const TITLE_SLICE = 30;
const FALLBACK_TITLE = 'Imported Chat';
const MAX_ORDER_WARNINGS = 5;
const MAX_ID_ATTEMPTS = 100;

export function isImportRole(role) {
    return role === ROLE_USER || role === ROLE_AI;
}

function cleanLine(value, max) {
    const text = typeof value === 'string' ? value : '';
    return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

/** One validated turn, or null for an empty or malformed box. */
function cleanTurn(raw, box, errors) {
    if (!raw || typeof raw !== 'object' || !isImportRole(raw.role)) return null;
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    if (!text) return null;
    if (text.length > MAX_IMPORT_CHARS) {
        errors.push(`Message #${box} is longer than ${MAX_IMPORT_CHARS.toLocaleString()} characters.`);
        return null;
    }
    return { role: raw.role, text, box };
}

function collectOrderWarnings(turns, warnings) {
    if (turns.length === 0) return;
    if (turns[0].role === ROLE_AI) {
        warnings.push('The chat starts with an AI response. Most models expect a user message first.');
    }
    let repeats = 0;
    for (let i = 1; i < turns.length; i++) {
        if (turns[i].role !== turns[i - 1].role) continue;
        repeats += 1;
        if (repeats > MAX_ORDER_WARNINGS) continue;
        const kind = turns[i].role === ROLE_USER ? 'user messages' : 'AI responses';
        warnings.push(`Messages #${turns[i - 1].box} and #${turns[i].box} are both ${kind}. They are kept as separate turns.`);
    }
    if (repeats > MAX_ORDER_WARNINGS) {
        warnings.push(`...and ${repeats - MAX_ORDER_WARNINGS} more pair(s) in a row.`);
    }
}

/**
 * Validates the dialog's boxes. Empty boxes are skipped. Returns
 * { turns, warnings, errors }; errors block the import, warnings do not.
 * Each turn keeps its 1-based box number for messages.
 */
export function normalizeImportTurns(rawTurns) {
    const result = { turns: [], warnings: [], errors: [] };
    if (!Array.isArray(rawTurns)) return result;
    if (rawTurns.length > MAX_IMPORT_TURNS) {
        result.warnings.push(`Only the first ${MAX_IMPORT_TURNS.toLocaleString()} boxes are imported.`);
    }
    const limit = Math.min(rawTurns.length, MAX_IMPORT_TURNS);
    for (let i = 0; i < limit; i++) {
        const turn = cleanTurn(rawTurns[i], i + 1, result.errors);
        if (turn) result.turns.push(turn);
    }
    collectOrderWarnings(result.turns, result.warnings);
    return result;
}

function fallbackTitle(turns) {
    const first = turns.find(t => t && t.role === ROLE_USER);
    if (!first) return FALLBACK_TITLE;
    const sliced = first.text.slice(0, TITLE_SLICE);
    return sliced + (first.text.length > TITLE_SLICE ? '...' : '');
}

function uniqueConvId(stamp, existingIds) {
    const base = 'conv_' + stamp;
    if (!(existingIds instanceof Set) || !existingIds.has(base)) return base;
    for (let i = 1; i <= MAX_ID_ATTEMPTS; i++) {
        const candidate = base + '_' + i;
        if (!existingIds.has(candidate)) return candidate;
    }
    throw new Error('Could not pick a free id for the imported chat.');
}

function buildUserMessage(text, ts) {
    return { role: ROLE_USER, content: text, ts };
}

/** Inline thinking moves to the trace, as it would for a streamed reply. */
function buildAssistantMessage(text, label, ts) {
    const split = splitInlineThinking(text, '', getInlineTags());
    const clean = typeof split.cleanContent === 'string' ? split.cleanContent.trim() : '';
    // A reply that is nothing but a thought keeps its text visible.
    const content = clean ? clean : text;
    const reasoning = clean ? (split.extractedThink || '').trim() : '';
    const msg = { role: ROLE_AI, content, model: label, reasoning, ts };
    ensureVariants(msg);
    return msg;
}

/**
 * A conversation in the shape the rest of the app stores. `options` is
 * { title, label, turns, existingIds }, with turns from normalizeImportTurns.
 * Throws when there is nothing to import.
 */
export function buildImportedConversation(options, now) {
    const opts = (options && typeof options === 'object') ? options : {};
    const turns = Array.isArray(opts.turns) ? opts.turns.filter(t => t && isImportRole(t.role) && t.text) : [];
    if (turns.length === 0) throw new Error('There is nothing to import.');

    const stamp = Number.isFinite(now) && now > 0 ? Math.floor(now) : Date.now();
    const label = cleanLine(opts.label, MAX_IMPORT_LABEL) || DEFAULT_IMPORT_LABEL;
    const title = cleanLine(opts.title, MAX_IMPORT_TITLE);
    // Staggered by a millisecond each, so order and day buckets stay stable
    // and the last turn is stamped with the import time.
    const first = stamp - turns.length + 1;

    const messages = turns.map((turn, i) => {
        const ts = first + i;
        return turn.role === ROLE_USER
            ? buildUserMessage(turn.text, ts)
            : buildAssistantMessage(turn.text, label, ts);
    });

    const conv = {
        id: uniqueConvId(stamp, opts.existingIds),
        title: title || fallbackTitle(turns),
        messages,
        folderId: null,
        updatedAt: stamp
    };
    if (title) conv.isCustomName = true;
    return conv;
}

function hasPayloadInfo(msg) {
    const select = msg.selectInfo;
    return Boolean(msg.executionInfo)
        || Boolean(msg.pruneInfo)
        || Boolean(select && Array.isArray(select.items) && select.items.length > 0);
}

/**
 * Parses payloads on every imported reply, in thread order, exactly as a
 * finished live reply is processed. PRUNE payloads are applied to the earlier
 * user turns. One failing reply never blocks the rest.
 * Returns { payloads, failures }.
 */
export function finalizeImportedConversation(conv) {
    const report = { payloads: 0, failures: 0 };
    if (!conv || !Array.isArray(conv.messages)) return report;

    conv.messages.forEach((msg, index) => {
        if (!msg || msg.role !== ROLE_AI) return;
        try {
            handleExecutionPayload(msg, conv.messages.slice(0, index + 1));
            handleSelectPayload(msg);
            handlePrunePayload(msg, conv, { fresh: true });
            if (hasPayloadInfo(msg)) report.payloads += 1;
        } catch (e) {
            console.error('Failed to process payloads on imported reply #' + (index + 1), e);
            report.failures += 1;
        }
    });
    return report;
}
