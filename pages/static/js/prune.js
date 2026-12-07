import { getActiveConversation } from './storage.js';
import { countTokens } from './tokens.js';
import {
    pruneFilesFromContent,
    collectPrunedPaths,
    getBaseline,
    rebuildMessageContent,
    invalidateFileIndex,
    normalizePath,
    fileBlockKey,
    sanitizeReason,
    LEGACY_PRUNE_SOURCE,
    migrateModelPrunes,
    writeModelSource,
    deleteModelSource,
    clearModelSources,
    clearRestoredMarks,
    modelSourcePaths,
    activeModelPrunes
} from './pruneManual.js';
import { scanFileBlocksForText } from './promptParser.js';
import { scanJsonObjects, safeJsonParse, hasXmlPayloadTag } from './execution.js';
import { getVariantVid, getActiveVariantIndex } from './messageTree.js';

// Re-exported so existing importers keep working; the implementation now lives
// in pruneManual.js alongside the rest of the prune core.
export { pruneFilesFromContent };

const MAX_PRUNE_XML_CANDIDATES = 20;
const MAX_REAPPLY_MESSAGES = 20000;

function parsePruneXmlFiles(xmlStr) {
    const files = [];
    const fileRegex = /<file>[\s\S]*?<path>(.*?)<\/path>[\s\S]*?<stay>(.*?)<\/stay>[\s\S]*?<reason>([\s\S]*?)<\/reason>[\s\S]*?<\/file>/gi;
    let fm;
    let guard = 0;
    while ((fm = fileRegex.exec(xmlStr)) !== null && guard < 2000) {
        guard++;
        files.push({
            path: fm[1].trim(),
            stay: fm[2].trim().toLowerCase() === 'true',
            reason: fm[3].trim()
        });
    }
    return files;
}

function scanPruneXmlPayloads(text) {
    const results = [];
    // Tempered so a match can never span from one payload into the next.
    const fenceRe = /```(?:xml)?\s*(<([a-zA-Z0-9_]+_payload)>(?:(?!<\/\2>)[\s\S])*?<phase>PRUNE<\/phase>[\s\S]*?<\/\2>)\s*```/gi;
    let m;
    let guard = 0;
    while ((m = fenceRe.exec(text)) !== null && guard < MAX_PRUNE_XML_CANDIDATES) {
        results.push({
            raw: m[1],
            fullBlock: m[0],
            start: m.index,
            end: m.index + m[0].length,
            files: parsePruneXmlFiles(m[1])
        });
        guard++;
    }
    if (results.length > 0) return results;

    const tagRe = /<([a-zA-Z0-9_]+_payload)>(?:(?!<\/\1>)[\s\S])*?<phase>PRUNE<\/phase>[\s\S]*?<\/\1>/gi;
    guard = 0;
    while ((m = tagRe.exec(text)) !== null && guard < MAX_PRUNE_XML_CANDIDATES) {
        results.push({
            raw: m[0],
            fullBlock: m[0],
            start: m.index,
            end: m.index + m[0].length,
            files: parsePruneXmlFiles(m[0])
        });
        guard++;
    }
    return results;
}

/**
 * Finds and parses all PRUNE payloads in `text` in document order with character offsets.
 * Returns an array of objects: { format, raw, fullBlock, start, end, data, files }.
 */
export function extractAllPrunePayloads(text) {
    if (typeof text !== 'string' || !text) return [];
    const payloads = [];

    const candidates = scanJsonObjects(text);
    for (let i = 0; i < candidates.length; i++) {
        const data = safeJsonParse(candidates[i].raw);
        if (data && data.phase === 'PRUNE' && Array.isArray(data.files)) {
            payloads.push({
                format: 'json',
                raw: candidates[i].raw,
                fullBlock: candidates[i].fullBlock,
                start: candidates[i].start,
                end: candidates[i].end,
                data,
                files: data.files
            });
        }
    }

    if (hasXmlPayloadTag(text) && text.indexOf('PRUNE') !== -1) {
        const xmlBlocks = scanPruneXmlPayloads(text);
        for (let i = 0; i < xmlBlocks.length; i++) {
            payloads.push({
                format: 'xml',
                raw: xmlBlocks[i].raw,
                fullBlock: xmlBlocks[i].fullBlock,
                start: xmlBlocks[i].start,
                end: xmlBlocks[i].end,
                data: { phase: 'PRUNE', files: xmlBlocks[i].files },
                files: xmlBlocks[i].files
            });
        }
    }

    payloads.sort((a, b) => a.start - b.start);
    return payloads;
}

export function extractPrunePayload(text) {
    const all = extractAllPrunePayloads(text);
    return all.length > 0 ? all[0] : null;
}

// ---------------------------------------------------------------------------
// Model prunes, one source per reply
// ---------------------------------------------------------------------------
//
// Every reply's PRUNE payload owns its own source on the user messages it
// touched (see pruneManual.js). A later payload adds a source instead of
// replacing the message's whole set, which is what used to bring an earlier
// reply's files back while its card still read as applied.

/**
 * Stable key for the reply a payload came from: the variant vid, else the
 * reply's timestamp, else its index. Mirrored by prune_source_key in
 * src/prune_core.py.
 */
export function pruneSourceKey(assistantMsg, index) {
    if (!assistantMsg || typeof assistantMsg !== 'object') return '';
    const vid = getVariantVid(assistantMsg, getActiveVariantIndex(assistantMsg));
    if (vid) return 'vid:' + vid;
    const ts = assistantMsg.ts;
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) return 'ts:' + Math.floor(ts);
    return (Number.isInteger(index) && index >= 0) ? 'at:' + index : '';
}

/** User message indices a prune card applies to, in the current or legacy shape. */
export function getPruneTargets(info) {
    if (!info || typeof info !== 'object') return [];
    if (Array.isArray(info.targetIndices)) return info.targetIndices.filter(Number.isInteger);
    return (Number.isInteger(info.userMsgIndex) && info.userMsgIndex > -1) ? [info.userMsgIndex] : [];
}

function resolveConversation(conv) {
    return (conv && Array.isArray(conv.messages)) ? conv : getActiveConversation();
}

/** Path -> baseline token cost across the user messages before `limit`. */
function buildPathTokenMap(messages, limit) {
    const map = new Map();
    for (let i = limit - 1; i >= 0; i--) {
        const msg = messages[i];
        if (!msg || msg.role !== 'user') continue;
        const baseline = getBaseline(msg);
        if (!baseline || baseline.indexOf('FILE: ') === -1) continue;
        scanFileBlocksForText(baseline).forEach(b => {
            if (b.isPruned) return;
            const tokens = countTokens(b.content || '');
            const fullKey = fileBlockKey(b);
            const barePath = normalizePath(b.path);
            if (fullKey) map.set(fullKey, (map.get(fullKey) || 0) + tokens);
            if (barePath && barePath !== fullKey) map.set(barePath, (map.get(barePath) || 0) + tokens);
        });
    }
    return map;
}

/** Paths this payload newly prunes in `baseline`, with the pruned text, or null. */
function newlyPrunedPaths(baseline, files) {
    const pruned = pruneFilesFromContent(baseline, files);
    if (!pruned) return null;
    const before = collectPrunedPaths(baseline);
    const paths = {};
    collectPrunedPaths(pruned).forEach((reason, path) => {
        if (!before.has(path)) paths[path] = reason;
    });
    return Object.keys(paths).length > 0 ? { paths, pruned } : null;
}

/** Writes this reply's source onto every earlier user message it prunes. No rebuild. */
function applySource(messages, limit, files, ctx) {
    const result = { targets: [], touched: [], saved: 0 };
    for (let i = limit - 1; i >= 0; i--) {
        const msg = messages[i];
        if (!msg || msg.role !== 'user') continue;
        const baseline = getBaseline(msg);
        if (!baseline) continue;

        const found = newlyPrunedPaths(baseline, files);
        if (!found) {
            // A source this reply no longer accounts for is stale.
            if (deleteModelSource(msg, ctx.key)) result.touched.push(i);
            continue;
        }
        writeModelSource(msg, ctx.key, found.paths, ctx.active);
        if (ctx.fresh) clearRestoredMarks(msg, Object.keys(found.paths));
        result.saved += Math.max(0, countTokens(baseline) - countTokens(found.pruned));
        result.targets.push(i);
        result.touched.push(i);
    }
    return result;
}

function buildItems(payloads, pathTokenMap) {
    return payloads.map(p => {
        const rawFiles = Array.isArray(p.files) ? p.files : [];
        const dropped = [];
        const kept = [];
        let tokensSaved = 0;
        rawFiles.forEach(f => {
            if (!f || typeof f !== 'object') return;
            const path = String(f.path || '').trim();
            const reason = sanitizeReason(f.reason || '');
            if (f.stay === true) {
                kept.push({ path, reason });
                return;
            }
            const tokens = pathTokenMap.get(normalizePath(path)) || 0;
            dropped.push({ path, reason, tokens });
            tokensSaved += tokens;
        });
        return { raw: p.raw, fullBlock: p.fullBlock, start: p.start, end: p.end, dropped, kept, tokensSaved };
    });
}

/**
 * Applies one reply's PRUNE payloads as that reply's own source and writes
 * pruneInfo. Returns the user message indices whose prune state changed.
 * `options.fresh` marks a reply that just finished, which lifts drawer
 * restores for the paths it prunes; `options.rebuild === false` leaves
 * rebuilding to the caller. A card the user turned off stays off.
 */
function applyPrunePayload(assistantMsg, conv, options) {
    if (!assistantMsg || typeof assistantMsg.content !== 'string' || !assistantMsg.content) return [];

    const payloads = extractAllPrunePayloads(assistantMsg.content);
    if (payloads.length === 0) {
        delete assistantMsg.pruneInfo;
        return [];
    }

    // An explicit thread lets branch replays and finished background responses
    // resolve against the right conversation, not whichever one is on screen.
    const thread = resolveConversation(conv);
    if (!thread || thread.messages.length < 2) return [];

    const assistantIdx = thread.messages.indexOf(assistantMsg);
    const limit = assistantIdx > -1 ? assistantIdx : thread.messages.length;
    const key = pruneSourceKey(assistantMsg, assistantIdx);
    if (!key) return [];

    const opts = options || {};
    const isActive = !(assistantMsg.pruneInfo && assistantMsg.pruneInfo.isPruned === false);
    const files = payloads.reduce((all, p) => (Array.isArray(p.files) ? all.concat(p.files) : all), []);
    const applied = applySource(thread.messages, limit, files, { key, active: isActive, fresh: opts.fresh === true });

    if (opts.rebuild !== false) {
        applied.touched.forEach(idx => rebuildMessageContent(thread.messages[idx]));
    }
    invalidateFileIndex();

    assistantMsg.pruneInfo = {
        isPruned: isActive,
        tokensSaved: applied.saved,
        targetIndices: applied.targets,
        userMsgIndex: applied.targets.length > 0 ? applied.targets[0] : -1,
        items: buildItems(payloads, buildPathTokenMap(thread.messages, limit)),
        sourceKey: key
    };
    return applied.touched;
}

/**
 * Applies a reply's PRUNE payloads to every user message above it, not just
 * the most recent one, since file context is often split across several
 * turns. Each reply writes only its own source, so earlier replies' prunes on
 * the same message are kept.
 */
export function handlePrunePayload(assistantMsg, conv, options) {
    applyPrunePayload(assistantMsg, conv, options);
}

function sourceKeysFor(msg, index) {
    const stored = msg.pruneInfo ? msg.pruneInfo.sourceKey : '';
    if (typeof stored === 'string' && stored) return [stored];
    // A card from before sources existed: its derived key, plus the legacy
    // set it may have written into.
    const derived = pruneSourceKey(msg, index);
    return derived ? [derived, LEGACY_PRUNE_SOURCE] : [LEGACY_PRUNE_SOURCE];
}

/**
 * Removes the prune sources of replies about to be discarded after cutIndex
 * from the user messages at or before it. Every other reply's prunes and the
 * user's manual prunes are left in place.
 */
export function restorePrunedFromIndex(messages, cutIndex) {
    if (!Array.isArray(messages) || !Number.isInteger(cutIndex)) return;

    const touched = new Set();
    for (let i = Math.max(0, cutIndex + 1); i < messages.length; i++) {
        const m = messages[i];
        if (!m || !m.pruneInfo) continue;
        const keys = sourceKeysFor(m, i);
        getPruneTargets(m.pruneInfo).forEach(idx => {
            if (idx < 0 || idx > cutIndex || idx >= messages.length) return;
            const userMsg = messages[idx];
            let removed = false;
            keys.forEach(key => {
                if (deleteModelSource(userMsg, key)) removed = true;
            });
            if (removed) touched.add(idx);
        });
    }

    touched.forEach(idx => rebuildMessageContent(messages[idx]));
    if (touched.size > 0) invalidateFileIndex();
}

function mayContainPrune(content) {
    return typeof content === 'string' && content.indexOf('PRUNE') !== -1;
}

function isReplayable(msg) {
    if (!msg || msg.role !== 'assistant' || msg.isError) return false;
    return Boolean(msg.pruneInfo) || mayContainPrune(msg.content);
}

/** Re-applies every reply's payloads in thread order. Returns how many carry one. */
function replayAll(conv, limit, touched) {
    let payloads = 0;
    for (let i = 0; i < limit; i++) {
        const msg = conv.messages[i];
        if (!isReplayable(msg)) continue;
        applyPrunePayload(msg, conv, { rebuild: false }).forEach(idx => touched.add(idx));
        if (msg.pruneInfo) payloads += 1;
    }
    return payloads;
}

/**
 * Replays every model prune on the active path, in thread order, after a
 * branch change. Sources from responses that left the path are cleared first;
 * each reply then writes its own source again, so prunes accumulate instead
 * of the last payload winning. Responses that finished while hidden have
 * never been scanned, so any reply mentioning PRUNE is processed even without
 * pruneInfo. A prune card the user toggled off stays off.
 */
export function reapplyBranchPrunes(conv) {
    if (!conv || !Array.isArray(conv.messages)) return;

    const limit = Math.min(conv.messages.length, MAX_REAPPLY_MESSAGES);
    const touched = new Set();
    for (let i = 0; i < limit; i++) {
        const msg = conv.messages[i];
        if (msg && msg.role === 'user' && clearModelSources(msg, true)) touched.add(i);
    }

    replayAll(conv, limit, touched);
    touched.forEach(idx => rebuildMessageContent(conv.messages[idx]));
    invalidateFileIndex();
}

function restoreUncoveredLegacy(msg, source) {
    const covered = modelSourcePaths(msg);
    const paths = (source && source.paths && typeof source.paths === 'object') ? source.paths : {};
    const rest = {};
    Object.keys(paths).forEach(p => {
        const key = normalizePath(p);
        if (key && !covered.has(key)) rest[key] = paths[p];
    });
    if (Object.keys(rest).length > 0) writeModelSource(msg, LEGACY_PRUNE_SOURCE, rest, source.active !== false);
}

function isUserText(msg) {
    return Boolean(msg) && msg.role === 'user' && typeof msg.content === 'string';
}

/**
 * Fix prunes in this chat. Rebuilds every reply's prune source from the PRUNE
 * payloads still in the thread, so prunes an older build let a later payload
 * overwrite come back. Each card keeps its own on/off state, manual prunes and
 * drawer restores are untouched, and a legacy prune that no payload on the
 * path accounts for is kept rather than dropped.
 *
 * Returns { payloads, messages, before, after }: replies carrying a payload,
 * user messages whose content changed, and AI-pruned files before and after.
 */
export function repairChatPrunes(conv) {
    const report = { payloads: 0, messages: 0, before: 0, after: 0 };
    if (!conv || !Array.isArray(conv.messages)) return report;

    const limit = Math.min(conv.messages.length, MAX_REAPPLY_MESSAGES);
    const legacy = new Map();
    const touched = new Set();
    for (let i = 0; i < limit; i++) {
        const msg = conv.messages[i];
        if (!isUserText(msg)) continue;
        report.before += activeModelPrunes(msg).size;
        migrateModelPrunes(msg);
        const saved = msg.modelPrunes ? msg.modelPrunes[LEGACY_PRUNE_SOURCE] : null;
        if (saved && typeof saved === 'object') legacy.set(i, saved);
        if (clearModelSources(msg, false)) touched.add(i);
    }

    report.payloads = replayAll(conv, limit, touched);
    legacy.forEach((source, i) => restoreUncoveredLegacy(conv.messages[i], source));

    touched.forEach(i => {
        if (rebuildMessageContent(conv.messages[i])) report.messages += 1;
    });
    for (let i = 0; i < limit; i++) {
        const msg = conv.messages[i];
        if (isUserText(msg)) report.after += activeModelPrunes(msg).size;
    }
    invalidateFileIndex();
    return report;
}
