/**
 * Client cache and REST API bridge for Rehab Exam Studio.
 * Works identically over HTTP (python main.py start) and Desktop AsgiBridge.
 */

import { REHAB_UPDATED_EVENT } from './config.js';
import { buildExecutionDiffSnapshot, executionPayloadFingerprint } from './execution.js';

export const rehabState = {
    sessions: [],
    stats: {
        totalSessions: 0,
        completedExams: 0,
        avgScore: null,
        untestedCount: 0,
        weakTags: []
    },
    loaded: false
};

export function updateRehabHeaderBadge() {
    const badge = document.getElementById('rehab-untested-badge');
    if (!badge) return;
    const count = (rehabState.stats && typeof rehabState.stats.untestedCount === 'number')
        ? rehabState.stats.untestedCount
        : 0;
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count <= 0);
}

function emitUpdate(detail) {
    updateRehabHeaderBadge();
    window.dispatchEvent(new CustomEvent(REHAB_UPDATED_EVENT, { detail }));
}

export async function refreshRehabSessions() {
    const res = await fetch('/v1/rehab/sessions');
    if (!res.ok) throw new Error(`Failed to load rehab sessions (HTTP ${res.status})`);
    const data = await res.json();
    rehabState.sessions = Array.isArray(data.sessions) ? data.sessions : [];
    if (data.stats && typeof data.stats === 'object') {
        rehabState.stats = data.stats;
    }
    rehabState.loaded = true;
    updateRehabHeaderBadge();
    return data;
}

export async function fetchRehabSession(sessionId) {
    const res = await fetch(`/v1/rehab/sessions/${encodeURIComponent(sessionId)}`);
    if (!res.ok) throw new Error(`Could not load rehab session (HTTP ${res.status})`);
    return await res.json();
}

export async function saveRehabSession(session) {
    if (!session || !session.id) throw new Error('Rehab session is missing an id.');
    const res = await fetch(`/v1/rehab/sessions/${encodeURIComponent(session.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(session)
    });
    if (!res.ok) throw new Error(`Could not save rehab session (HTTP ${res.status})`);
    const data = await res.json();
    await refreshRehabSessions().catch(e => console.warn('Rehab summary refresh failed', e));
    emitUpdate({ type: 'local_saved', sessionId: session.id });
    return data.session || session;
}

export async function intakeRehabSession(payload) {
    const res = await fetch('/v1/rehab/intake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    if (!res.ok) {
        let message = `Could not create rehab session (HTTP ${res.status})`;
        try {
            const err = await res.json();
            if (err && err.message) message = err.message;
        } catch (e) {}
        throw new Error(message);
    }
    const data = await res.json();
    await refreshRehabSessions().catch(e => console.warn('Rehab summary refresh failed', e));
    emitUpdate({ type: 'local_intake', sessionId: data.session ? data.session.id : '' });
    return data.session;
}

export async function deleteRehabSession(sessionId) {
    const res = await fetch(`/v1/rehab/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE'
    });
    if (!res.ok) throw new Error(`Could not delete rehab session (HTTP ${res.status})`);
    rehabState.sessions = rehabState.sessions.filter(s => s.id !== sessionId);
    await refreshRehabSessions().catch(e => console.warn('Rehab summary refresh failed', e));
    emitUpdate({ type: 'local_deleted', sessionId });
}

/** Synchronous lookup used by Execution Cards to paint their live score pill. */
export function findSessionForExecution(convId, rawPayload) {
    if (!rawPayload || !Array.isArray(rehabState.sessions) || rehabState.sessions.length === 0) {
        return null;
    }
    const fp = executionPayloadFingerprint(convId, rawPayload);
    return rehabState.sessions.find(s => s && s.source && s.source.fingerprint === fp) || null;
}

export async function openOrCreateSessionFromExecution(conv, msgIndex, payloadIndex = 0) {
    if (!conv || !Array.isArray(conv.messages)) {
        throw new Error('Active conversation could not be found.');
    }
    const snapshot = buildExecutionDiffSnapshot(conv.id, conv.messages, msgIndex, payloadIndex);
    if (!snapshot) {
        throw new Error('This execution payload has no file diffs to examine.');
    }
    const existing = rehabState.sessions.find(
        s => s && s.source && s.source.fingerprint === snapshot.source.fingerprint
    );
    if (existing) {
        return await fetchRehabSession(existing.id);
    }
    return await intakeRehabSession(snapshot);
}
