import { store } from './storage.js';
import {
    QUOTA_UPDATED_EVENT,
    COMPLETION_FINISHED_EVENT,
    QUOTA_REFRESH_MS,
    QUOTA_AFTER_REPLY_DELAY_MS,
    MAX_QUOTA_REFRESHES
} from './config.js';

/**
 * Copilot quota state, read from /v1/copilot/quota. That route only answers
 * when CombineWebUI runs through copilot-api; everything that shows the quota
 * reads getQuotaState() and repaints on QUOTA_UPDATED_EVENT.
 *
 * status is 'idle' before the first answer, 'off' when not paired, 'ready',
 * 'stale' when a refresh failed but an earlier reading is kept, or 'error'
 * when nothing has been read successfully yet.
 */

const quota = { status: 'idle', data: null, error: '', fetchedAt: 0 };
let inFlight = null;
let refreshTimer = null;
let replyTimer = null;
let refreshCount = 0;

export function getQuotaState() {
    return quota;
}

/** True when there is something to show: a reading, or an error worth seeing. */
export function isQuotaShown() {
    return quota.status === 'ready' || quota.status === 'stale' || quota.status === 'error';
}

function announce() {
    window.dispatchEvent(new CustomEvent(QUOTA_UPDATED_EVENT));
}

async function readErrorMessage(res) {
    try {
        const data = await res.json();
        const message = data && data.error ? data.error.message : '';
        if (typeof message === 'string' && message) return message;
    } catch (e) {
        console.debug('The quota error had no JSON body', e);
    }
    return 'HTTP ' + res.status;
}

async function requestQuota() {
    const res = await fetch('/v1/copilot/quota');
    if (!res.ok) throw new Error(await readErrorMessage(res));
    const data = await res.json();
    if (!data || typeof data !== 'object') throw new Error('The quota response is not an object');
    if (data.available === true && !Array.isArray(data.snapshots)) {
        throw new Error('The quota response has no snapshots');
    }
    return data;
}

function applyQuota(data) {
    if (data.available !== true) {
        quota.status = 'off';
        quota.data = null;
        quota.error = '';
        return;
    }
    quota.status = 'ready';
    quota.data = data;
    quota.error = '';
    quota.fetchedAt = Date.now();
}

function applyFailure(error) {
    quota.error = (error && error.message) ? error.message : 'Unknown error';
    quota.status = quota.data ? 'stale' : 'error';
}

/** Fetches the quota once; concurrent callers share the request. Never rejects. */
export function refreshQuota() {
    if (inFlight) return inFlight;
    inFlight = requestQuota()
        .then(applyQuota)
        .catch(e => {
            console.warn('Copilot quota refresh failed', e);
            applyFailure(e);
        })
        .finally(() => {
            inFlight = null;
            announce();
        });
    return inFlight;
}

function scheduleNextRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
    if (quota.status === 'off' || refreshCount >= MAX_QUOTA_REFRESHES) return;
    refreshTimer = setTimeout(async () => {
        refreshTimer = null;
        refreshCount += 1;
        await refreshQuota();
        scheduleNextRefresh();
    }, QUOTA_REFRESH_MS);
}

function isMeteredModel(modelId) {
    if (typeof modelId !== 'string' || !modelId) return false;
    const models = Array.isArray(store.allModels) ? store.allModels : [];
    const model = models.find(m => m && m.id === modelId);
    return Boolean(model && model.is_metered === true);
}

function onCompletionFinished(event) {
    if (quota.status === 'off') return;
    const modelId = event && event.detail ? event.detail.model : '';
    if (!isMeteredModel(modelId)) return;
    if (replyTimer) clearTimeout(replyTimer);
    replyTimer = setTimeout(() => {
        replyTimer = null;
        refreshQuota();
    }, QUOTA_AFTER_REPLY_DELAY_MS);
}

/** First read, the periodic refresh and the after-reply refresh. Call once. */
export async function wireCopilotQuota() {
    window.addEventListener(COMPLETION_FINISHED_EVENT, onCompletionFinished);
    await refreshQuota();
    scheduleNextRefresh();
}
