import { scanFileBlocksForText } from './promptParser.js';
import { countTokens } from './tokens.js';

/**
 * Single source of truth for every write to a user message's `content` that
 * relates to pruning.
 *
 * Both the model-driven PRUNE payload and the manual drawer funnel through
 * rebuildMessageContent(), which recomputes the message from its pristine
 * baseline by applying the union of the two prune sets. That is what stops
 * one from silently discarding the other, and it makes every prune reversible
 * regardless of the order the two were applied in.
 */

export const DEFAULT_MANUAL_REASON = 'Manually pruned by user';

const PRUNED_PREFIX = '(Has been removed from context because:';
const MAX_INDEX_ROWS = 2000;
const MAX_REASON_CHARS = 120;

// Anchored at the start of a block slice, so it can only ever match that
// block's own header rather than the next one down the file.
const HEADER_RE = /^-{35}\r?\nFILE: .*?\r?\n-{35}\r?\n/;
const OPEN_FENCE_RE = /^[ \t]*```[\w.+-]*\r?\n/;

export function normalizePath(path) {
    if (typeof path !== 'string') return '';
    return path.trim().replace(/\\/g, '/');
}

export function fileBlockKey(block) {
    if (!block || typeof block !== 'object') return '';
    const path = normalizePath(block.path);
    if (!path) return '';
    const repo = (typeof block.repository === 'string') ? block.repository.trim() : '';
    return repo ? (repo + '::' + path) : path;
}

export function splitRepoKey(key) {
    if (typeof key !== 'string') return { repo: '', path: '' };
    const sep = key.indexOf('::');
    if (sep === -1) return { repo: '', path: key };
    return { repo: key.slice(0, sep), path: key.slice(sep + 2) };
}

/**
 * Reasons are user input that gets embedded directly into the payload text,
 * so anything that could terminate a code fence or split a line is stripped.
 */
export function sanitizeReason(reason) {
    const raw = typeof reason === 'string' ? reason : '';
    const clean = raw
        .replace(/[`\u0000-\u001f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return DEFAULT_MANUAL_REASON;
    return clean.slice(0, MAX_REASON_CHARS);
}

function extensionOf(key) {
    const name = key.split('/').pop() || '';
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Pristine text for a user message, captured once and never overwritten. */
export function getBaseline(msg) {
    if (!msg || typeof msg.content !== 'string') return '';
    if (typeof msg.originalContent !== 'string' || !msg.originalContent) {
        msg.originalContent = msg.content;
    }
    return msg.originalContent;
}

/** Non-mutating read, for the index builder and other hot paths. */
function readBaseline(msg) {
    if (!msg || typeof msg.content !== 'string') return '';
    return (typeof msg.originalContent === 'string' && msg.originalContent)
        ? msg.originalContent
        : msg.content;
}

/** Map of normalized path -> reason for every block already carrying the marker. */
export function collectPrunedPaths(text) {
    const map = new Map();
    if (typeof text !== 'string' || !text) return map;

    scanFileBlocksForText(text).forEach(block => {
        if (!block || !block.isPruned) return;
        const key = fileBlockKey(block);
        if (key) map.set(key, block.prunedReason || '');
    });
    return map;
}

function resolveTarget(block, targets) {
    const fullKey = fileBlockKey(block);
    if (fullKey && targets.has(fullKey)) return targets.get(fullKey);

    const blockRepo = (block && typeof block.repository === 'string') ? block.repository.trim() : '';
    const blockPath = normalizePath(block && block.path);

    if (blockRepo) {
        let repoMatch = null;
        targets.forEach((reason, target) => {
            if (repoMatch !== null) return;
            const parts = splitRepoKey(target);
            if (parts.repo && parts.repo.toLowerCase() === blockRepo.toLowerCase() && parts.path === blockPath) {
                repoMatch = reason;
            }
        });
        if (repoMatch !== null) return repoMatch;
    }

    if (targets.has(blockPath)) return targets.get(blockPath);

    const repoLower = blockRepo.toLowerCase();
    let found = null;
    targets.forEach((reason, target) => {
        if (found !== null) return;
        if (target.indexOf('::') !== -1) return;
        if (repoLower && target.toLowerCase().startsWith(repoLower + '/')) {
            const stripped = target.slice(repoLower.length + 1);
            if (stripped === blockPath) {
                found = reason;
                return;
            }
        }
        if (blockPath.endsWith('/' + target)) found = reason;
    });
    return found;
}

/**
 * Replaces the body of every matching FILE block with the pruned marker.
 *
 * Block boundaries come from the same scanner the renderer uses, so a CRLF
 * payload or an unfenced `-js` style block is handled identically here and on
 * screen. Returns null when nothing matched, so callers can skip cheaply.
 */
export function pruneFilesFromContent(content, pruneFiles) {
    if (typeof content !== 'string' || !content) return null;
    if (!Array.isArray(pruneFiles) || pruneFiles.length === 0) return null;

    const targets = new Map();
    pruneFiles.forEach(f => {
        if (!f || f.stay !== false) return;
        const path = normalizePath(f.path);
        if (!path || !f.reason) return;
        targets.set(path, sanitizeReason(f.reason));
    });
    if (targets.size === 0) return null;

    const blocks = scanFileBlocksForText(content);
    if (blocks.length === 0) return null;

    let result = content;
    let mutated = false;

    // Applied back-to-front so every offset still refers to unmodified text
    // by the time it is used.
    for (let i = blocks.length - 1; i >= 0; i--) {
        const block = blocks[i];
        if (!block || block.isPruned) continue;

        const reason = resolveTarget(block, targets);
        if (reason === null) continue;

        const headerMatch = HEADER_RE.exec(content.slice(block.start, block.end));
        if (!headerMatch) continue;

        const bodyStart = block.start + headerMatch[0].length;
        const rawBody = content.slice(bodyStart, block.end);
        const fenceMatch = OPEN_FENCE_RE.exec(rawBody);

        const marker = PRUNED_PREFIX + ' ' + reason + ')';
        const body = fenceMatch
            ? fenceMatch[0] + marker + '\n```\n\n'
            : marker + '\n\n';

        result = result.slice(0, bodyStart) + body + result.slice(block.end);
        mutated = true;
    }

    return mutated ? result : null;
}

// Model prunes are stored per source reply, so one PRUNE payload can never
// overwrite another's file list on the same message:
//
//   msg.modelPrunes = { '<sourceKey>': { paths: { 'a.py': 'reason' }, active: true } }
//
// restoredModelPaths holds files the user brought back from the drawer. They
// stay out of every model set until a new reply prunes them again. Threads
// saved before this carry modelPrunedPaths / modelPruneActive / prunedContent,
// which migrate once into the 'legacy' source. Mirrored in src/prune_core.py.

export const LEGACY_PRUNE_SOURCE = 'legacy';
const LEGACY_FIELDS = ['modelPrunedPaths', 'modelPruneActive', 'prunedContent'];

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function isUserMessage(msg) {
    return Boolean(msg) && msg.role === 'user' && typeof msg.content === 'string';
}

function hasLegacyModelPrunes(msg) {
    return Boolean(msg) && LEGACY_FIELDS.some(field => msg[field] !== undefined);
}

function legacyModelMap(msg) {
    const map = new Map();
    const stored = msg.modelPrunedPaths;
    if (isPlainObject(stored)) {
        Object.keys(stored).forEach(k => {
            const key = normalizePath(k);
            if (key) map.set(key, sanitizeReason(stored[k]));
        });
        return map;
    }
    if (typeof msg.prunedContent === 'string' && msg.prunedContent) {
        collectPrunedPaths(msg.prunedContent).forEach((reason, path) => map.set(path, reason));
    }
    return map;
}

function cleanPathObject(paths) {
    const out = {};
    const add = (path, reason) => {
        const key = normalizePath(path);
        if (key) out[key] = sanitizeReason(reason);
    };
    if (paths instanceof Map) paths.forEach((reason, path) => add(path, reason));
    else if (isPlainObject(paths)) Object.keys(paths).forEach(path => add(path, paths[path]));
    return out;
}

function sourcesOf(msg) {
    if (!isPlainObject(msg.modelPrunes)) msg.modelPrunes = {};
    return msg.modelPrunes;
}

function sourcePaths(source) {
    return (isPlainObject(source) && isPlainObject(source.paths)) ? source.paths : {};
}

function dropEmpty(msg, field) {
    if (isPlainObject(msg[field]) && Object.keys(msg[field]).length === 0) delete msg[field];
}

/** Moves the legacy single-set fields into the 'legacy' source. Idempotent. */
export function migrateModelPrunes(msg) {
    if (!isUserMessage(msg) || !hasLegacyModelPrunes(msg)) return false;
    const legacy = legacyModelMap(msg);
    const sources = sourcesOf(msg);
    if (legacy.size > 0 && !isPlainObject(sources[LEGACY_PRUNE_SOURCE])) {
        sources[LEGACY_PRUNE_SOURCE] = { paths: cleanPathObject(legacy), active: msg.modelPruneActive !== false };
    }
    LEGACY_FIELDS.forEach(field => { delete msg[field]; });
    return true;
}

/** Stores one reply's prune set without rebuilding. An empty set removes it. */
export function writeModelSource(msg, key, paths, active) {
    if (!isUserMessage(msg) || typeof key !== 'string' || !key) return false;
    migrateModelPrunes(msg);
    const clean = cleanPathObject(paths);
    if (Object.keys(clean).length === 0) return deleteModelSource(msg, key);
    sourcesOf(msg)[key] = { paths: clean, active: active !== false };
    return true;
}

/** Removes one reply's prune set without rebuilding. True when it existed. */
export function deleteModelSource(msg, key) {
    if (!isUserMessage(msg)) return false;
    migrateModelPrunes(msg);
    if (!isPlainObject(msg.modelPrunes) || !hasOwn(msg.modelPrunes, key)) return false;
    delete msg.modelPrunes[key];
    return true;
}

/** Drops every source, or every one but 'legacy', without rebuilding. */
export function clearModelSources(msg, keepLegacy) {
    if (!isUserMessage(msg)) return false;
    let changed = migrateModelPrunes(msg);
    if (!isPlainObject(msg.modelPrunes)) return changed;
    Object.keys(msg.modelPrunes).forEach(key => {
        if (keepLegacy && key === LEGACY_PRUNE_SOURCE) return;
        delete msg.modelPrunes[key];
        changed = true;
    });
    return changed;
}

/** Turns one reply's prunes on or off and rebuilds. True when it changed. */
export function setModelSourceActive(msg, key, active) {
    if (!isUserMessage(msg)) return false;
    migrateModelPrunes(msg);
    const source = isPlainObject(msg.modelPrunes) ? msg.modelPrunes[key] : null;
    if (!isPlainObject(source)) return false;
    const next = active !== false;
    if ((source.active !== false) === next) return false;
    source.active = next;
    rebuildMessageContent(msg);
    return true;
}

/** Lifts drawer restores for paths a new reply has pruned again. No rebuild. */
export function clearRestoredMarks(msg, keys) {
    if (!msg || !isPlainObject(msg.restoredModelPaths) || !Array.isArray(keys)) return false;
    let changed = false;
    keys.forEach(k => {
        const key = normalizePath(k);
        if (key && hasOwn(msg.restoredModelPaths, key)) {
            delete msg.restoredModelPaths[key];
            changed = true;
        }
    });
    dropEmpty(msg, 'restoredModelPaths');
    return changed;
}

/** Every path any source names, active or not. */
export function modelSourcePaths(msg) {
    const all = new Set();
    if (!msg || !isPlainObject(msg.modelPrunes)) return all;
    Object.keys(msg.modelPrunes).forEach(key => {
        Object.keys(sourcePaths(msg.modelPrunes[key])).forEach(p => all.add(normalizePath(p)));
    });
    return all;
}

/** Union of the active sources, minus anything the user restored by hand. */
export function activeModelPrunes(msg) {
    const map = new Map();
    if (!msg) return map;
    if (isPlainObject(msg.modelPrunes)) {
        Object.keys(msg.modelPrunes).forEach(name => {
            const source = msg.modelPrunes[name];
            if (!isPlainObject(source) || source.active === false) return;
            const paths = sourcePaths(source);
            Object.keys(paths).forEach(p => {
                const key = normalizePath(p);
                if (key && !map.has(key)) map.set(key, sanitizeReason(paths[p]));
            });
        });
    }
    if (hasLegacyModelPrunes(msg) && msg.modelPruneActive !== false) {
        legacyModelMap(msg).forEach((reason, path) => {
            if (!map.has(path)) map.set(path, reason);
        });
    }
    if (isPlainObject(msg.restoredModelPaths)) {
        Object.keys(msg.restoredModelPaths).forEach(k => map.delete(normalizePath(k)));
    }
    return map;
}

/** Cheap summary of the model state for the file index fingerprint. */
function modelSignature(msg) {
    const sources = isPlainObject(msg.modelPrunes) ? msg.modelPrunes : {};
    const parts = Object.keys(sources).map(k => k + (isPlainObject(sources[k]) && sources[k].active === false ? '-' : '+'));
    const restored = isPlainObject(msg.restoredModelPaths) ? Object.keys(msg.restoredModelPaths).length : 0;
    const legacy = hasLegacyModelPrunes(msg) ? (msg.modelPruneActive === false ? 'L0' : 'L1') : '';
    return parts.join(',') + '/' + restored + legacy;
}

function markManualPrune(msg, key, reason) {
    let changed = false;
    if (!isPlainObject(msg.manualPrunedPaths)) msg.manualPrunedPaths = {};
    if (msg.manualPrunedPaths[key] !== reason) {
        msg.manualPrunedPaths[key] = reason;
        changed = true;
    }
    if (isPlainObject(msg.restoredModelPaths) && hasOwn(msg.restoredModelPaths, key)) {
        delete msg.restoredModelPaths[key];
        changed = true;
    }
    return changed;
}

function markRestore(msg, key, modelActive) {
    let changed = false;
    if (isPlainObject(msg.manualPrunedPaths) && hasOwn(msg.manualPrunedPaths, key)) {
        delete msg.manualPrunedPaths[key];
        changed = true;
    }
    if (modelActive.has(key)) {
        if (!isPlainObject(msg.restoredModelPaths)) msg.restoredModelPaths = {};
        msg.restoredModelPaths[key] = true;
        changed = true;
    }
    return changed;
}

/**
 * The prune set this message should carry: the model's active set plus the
 * user's manual set, as normalized path -> reason. What is actually sent to a
 * given model may lag behind it while that model's cache is warm; see
 * pruneCache.js.
 */
export function desiredPrunePaths(msg) {
    const applySet = activeModelPrunes(msg);
    const manual = msg ? msg.manualPrunedPaths : null;
    if (manual && typeof manual === 'object') {
        Object.keys(manual).forEach(k => applySet.set(normalizePath(k), sanitizeReason(manual[k])));
    }
    return applySet;
}

/** Baseline text with exactly `pathMap` (path -> reason) pruned. Non-mutating. */
export function buildContentForPaths(msg, pathMap) {
    const baseline = readBaseline(msg);
    if (!baseline) return (msg && typeof msg.content === 'string') ? msg.content : '';
    if (!(pathMap instanceof Map) || pathMap.size === 0) return baseline;

    const files = [];
    pathMap.forEach((reason, path) => files.push({ path, stay: false, reason }));
    return pruneFilesFromContent(baseline, files) || baseline;
}

/**
 * Recomputes `msg.content` from the baseline. Idempotent, and the only place
 * pruning is allowed to assign to `content`. Returns true when it changed.
 */
export function rebuildMessageContent(msg) {
    if (!msg || msg.role !== 'user' || typeof msg.content !== 'string') return false;
    if (!readBaseline(msg)) return false;

    const next = buildContentForPaths(msg, desiredPrunePaths(msg));
    if (msg.content === next) return false;
    msg.content = next;
    return true;
}

// ---------------------------------------------------------------------------
// File index
// ---------------------------------------------------------------------------

let cachedFingerprint = null;
let cachedIndex = null;

/**
 * Cheap change detector. Content length moves on every prune or edit, and the
 * manual/model flags cover state flips that leave length untouched.
 */
function fingerprint(messages) {
    const parts = [];
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m || m.role !== 'user' || typeof m.content !== 'string') continue;
        const manualCount = (m.manualPrunedPaths && typeof m.manualPrunedPaths === 'object')
            ? Object.keys(m.manualPrunedPaths).length
            : 0;
        parts.push(i + ':' + m.content.length + ':' + manualCount + ':' + modelSignature(m));
    }
    return parts.join('|');
}

export function invalidateFileIndex() {
    cachedFingerprint = null;
    cachedIndex = null;
}

/**
 * One row per distinct path across every user message in the thread, with the
 * individual occurrences attached. Bounded at MAX_INDEX_ROWS so a pathological
 * payload cannot stall the render.
 */
export function buildFileIndex(messages) {
    if (!Array.isArray(messages)) return [];

    const fp = fingerprint(messages);
    if (cachedIndex && cachedFingerprint === fp) return cachedIndex;

    const rows = new Map();
    let userCount = 0;

    for (let i = 0; i < messages.length; i++) {
        if (rows.size >= MAX_INDEX_ROWS) break;

        const msg = messages[i];
        if (!msg || msg.role !== 'user' || typeof msg.content !== 'string') continue;
        userCount += 1;

        const baseline = readBaseline(msg);
        if (baseline.indexOf('FILE: ') === -1) continue;

        const blocks = scanFileBlocksForText(baseline);
        if (blocks.length === 0) continue;

        // State comes from the live text; sizes come from the baseline, so a
        // pruned file still reports what it would cost if restored.
        const prunedNow = collectPrunedPaths(msg.content);
        const manual = (msg.manualPrunedPaths && typeof msg.manualPrunedPaths === 'object')
            ? msg.manualPrunedPaths
            : {};
        const label = 'U' + userCount;

        blocks.forEach(block => {
            const key = fileBlockKey(block);
            if (!key) return;
            const normPath = normalizePath(block.path);

            let row = rows.get(key);
            if (!row) {
                if (rows.size >= MAX_INDEX_ROWS) return;
                row = {
                    key,
                    path: block.path,
                    repository: block.repository || '',
                    ext: extensionOf(normPath),
                    tokens: 0,
                    prunedTokens: 0,
                    count: 0,
                    prunedCount: 0,
                    manualCount: 0,
                    partialCount: 0,
                    reason: '',
                    firstIndex: i,
                    labels: [],
                    occurrences: []
                };
                rows.set(key, row);
            }

            const isPruned = prunedNow.has(key);
            const isManual = Object.prototype.hasOwnProperty.call(manual, key);
            const tokens = countTokens(block.content || '');

            row.occurrences.push({ messageIndex: i, label, tokens, isPruned, isManual });
            row.count += 1;
            row.tokens += tokens;
            if (isPruned) {
                row.prunedCount += 1;
                row.prunedTokens += tokens;
                if (!row.reason) row.reason = prunedNow.get(key) || '';
            }
            if (isManual) row.manualCount += 1;
            if (block.isPartial) row.partialCount += 1;
            if (row.labels.indexOf(label) === -1) row.labels.push(label);
        });
    }

    const list = [];
    rows.forEach(row => {
        row.isPruned = row.count > 0 && row.prunedCount === row.count;
        row.isMixed = row.prunedCount > 0 && row.prunedCount < row.count;
        row.isPartial = row.partialCount > 0;
        list.push(row);
    });

    cachedFingerprint = fp;
    cachedIndex = list;
    return list;
}

export function computeTotals(rows) {
    const totals = { files: 0, copies: 0, pruned: 0, tokens: 0, saved: 0 };
    if (!Array.isArray(rows)) return totals;

    rows.forEach(row => {
        totals.files += 1;
        totals.copies += row.count;
        totals.pruned += row.prunedCount;
        totals.tokens += row.tokens;
        totals.saved += row.prunedTokens;
    });
    return totals;
}

/**
 * Prunes or restores `keys` across every user message that actually carries
 * them. Restoring clears the path from both the manual and the model set, so a
 * file the AI pruned can be brought back from the drawer directly.
 * Returns the number of messages touched.
 */
export function setPruneState(messages, keys, shouldPrune, reason) {
    if (!Array.isArray(messages) || !Array.isArray(keys) || keys.length === 0) return 0;

    const wanted = new Set(keys.map(normalizePath).filter(Boolean));
    if (wanted.size === 0) return 0;

    const cleanReason = sanitizeReason(reason);
    let touched = 0;

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (!msg || msg.role !== 'user' || typeof msg.content !== 'string') continue;

        const baseline = getBaseline(msg);
        if (!baseline || baseline.indexOf('FILE: ') === -1) continue;

        const available = new Set();
        const blocks = scanFileBlocksForText(baseline);
        blocks.forEach(b => {
            const k = fileBlockKey(b);
            if (k) available.add(k);
        });
        if (available.size === 0) continue;

        migrateModelPrunes(msg);
        // Restoring an AI-pruned file marks it restored rather than editing the
        // reply's source, so a replay of that reply cannot prune it again.
        const modelActive = activeModelPrunes(msg);

        let changed = false;
        wanted.forEach(key => {
            if (available.has(key)) {
                const did = shouldPrune
                    ? markManualPrune(msg, key, cleanReason)
                    : markRestore(msg, key, modelActive);
                if (did) changed = true;
                return;
            }
            if (key.indexOf('::') === -1) {
                blocks.forEach(b => {
                    if (normalizePath(b.path) !== key) return;
                    const fullKey = fileBlockKey(b);
                    if (!fullKey) return;
                    const did = shouldPrune
                        ? markManualPrune(msg, fullKey, cleanReason)
                        : markRestore(msg, fullKey, modelActive);
                    if (did) changed = true;
                });
            }
        });

        if (!changed) continue;

        dropEmpty(msg, 'manualPrunedPaths');
        dropEmpty(msg, 'restoredModelPaths');

        rebuildMessageContent(msg);
        touched += 1;
    }

    if (touched > 0) invalidateFileIndex();
    return touched;
}

/** Drops every manual prune in the thread, leaving the model's set intact. */
export function restoreAllManual(messages) {
    if (!Array.isArray(messages)) return 0;

    let touched = 0;
    messages.forEach(msg => {
        if (!msg || msg.role !== 'user') return;
        if (!msg.manualPrunedPaths) return;
        delete msg.manualPrunedPaths;
        rebuildMessageContent(msg);
        touched += 1;
    });

    if (touched > 0) invalidateFileIndex();
    return touched;
}
