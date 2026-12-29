/**
 * Registry of all in-flight completion requests and unread background completions.
 *
 * Pure in-memory state with no DOM, storage, or network dependencies so every
 * module can query concurrency without creating import cycles.
 */

export const MAX_CONCURRENT_RUNS = 16;

// vid -> { convId, index, vid, model, controller, startedAt }
const runsByVid = new Map();
const unreadConvIds = new Set();

function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

/**
 * Registers an in-flight completion run. Returns false when inputs are invalid,
 * the vid is already tracked, or MAX_CONCURRENT_RUNS has been reached.
 */
export function registerRun(entry) {
    if (!entry || typeof entry !== 'object') return false;
    const { convId, index, vid, model, controller } = entry;
    if (!isNonEmptyString(convId) || !isNonEmptyString(vid)) return false;
    if (!Number.isInteger(index) || index < 0) return false;
    if (!controller || typeof controller.abort !== 'function') return false;
    if (runsByVid.has(vid) || runsByVid.size >= MAX_CONCURRENT_RUNS) return false;

    runsByVid.set(vid, {
        convId,
        index,
        vid,
        model: typeof model === 'string' ? model : '',
        controller,
        startedAt: Date.now()
    });
    return true;
}

export function unregisterRun(vid) {
    if (!isNonEmptyString(vid)) return false;
    return runsByVid.delete(vid);
}

export function getRun(vid) {
    if (!isNonEmptyString(vid)) return null;
    return runsByVid.get(vid) || null;
}

export function isVariantInFlight(vid) {
    return isNonEmptyString(vid) && runsByVid.has(vid);
}

export function getActiveRunCount() {
    return runsByVid.size;
}

export function hasAnyActiveRun() {
    return runsByVid.size > 0;
}

export function getConversationRuns(convId) {
    if (!isNonEmptyString(convId)) return [];
    const matches = [];
    runsByVid.forEach(run => {
        if (run.convId === convId) matches.push(run);
    });
    return matches;
}

export function getConversationRunCount(convId) {
    if (!isNonEmptyString(convId)) return 0;
    let count = 0;
    runsByVid.forEach(run => {
        if (run.convId === convId) count += 1;
    });
    return count;
}

export function isConversationProcessing(convId) {
    if (!isNonEmptyString(convId)) return false;
    for (const run of runsByVid.values()) {
        if (run.convId === convId) return true;
    }
    return false;
}

export function getActiveConversationIds() {
    const ids = new Set();
    runsByVid.forEach(run => ids.add(run.convId));
    return ids;
}

/**
 * True when a new generation may start at (convId, index): the global cap is
 * not reached, and any existing runs in that conversation are already racing on
 * the exact same assistant slot.
 */
export function canRunAtSlot(convId, index) {
    if (!isNonEmptyString(convId) || !Number.isInteger(index) || index < 0) return false;
    if (runsByVid.size >= MAX_CONCURRENT_RUNS) return false;
    for (const run of runsByVid.values()) {
        if (run.convId === convId && run.index !== index) return false;
    }
    return true;
}

export function abortRun(vid) {
    const run = getRun(vid);
    if (!run) return false;
    try {
        run.controller.abort();
    } catch (e) {
        console.warn('Failed to abort run', vid, e);
    }
    return true;
}

export function abortConversationRuns(convId) {
    const targets = getConversationRuns(convId);
    targets.forEach(run => {
        try {
            run.controller.abort();
        } catch (e) {
            console.warn('Failed to abort run', run.vid, e);
        }
    });
    return targets.length;
}

export function abortAllRuns() {
    const targets = Array.from(runsByVid.values());
    targets.forEach(run => {
        try {
            run.controller.abort();
        } catch (e) {
            console.warn('Failed to abort run', run.vid, e);
        }
    });
    return targets.length;
}

export function markConversationUnread(convId) {
    if (isNonEmptyString(convId)) unreadConvIds.add(convId);
}

export function clearConversationUnread(convId) {
    if (isNonEmptyString(convId)) unreadConvIds.delete(convId);
}

export function isConversationUnread(convId) {
    return isNonEmptyString(convId) && unreadConvIds.has(convId);
}

export function getUnreadConversationIds() {
    return new Set(unreadConvIds);
}
