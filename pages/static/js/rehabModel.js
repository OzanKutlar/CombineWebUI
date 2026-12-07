import { store, persistRehabModel } from './storage.js';
import { getAutoNameCandidates, isCopilotNamingModel, preferredDefaultModel } from './autoName.js';

/**
 * Examiner model resolution for Rehab Exam Studio. Mirrors autoName.js:
 * any non-hidden model may conduct exams, defaulting to an unmetered model
 * when one is configured so out-of-the-box exams cost no premium credits.
 */
export function getRehabCandidates() {
    return getAutoNameCandidates();
}

export function isMeteredRehabModel(modelId) {
    return isCopilotNamingModel(modelId);
}

export function getRehabModelObj(modelId) {
    const target = modelId || resolveRehabModel();
    if (!target) return null;
    return getRehabCandidates().find(m => m.id === target) || null;
}

export function resolveRehabModel() {
    const candidates = getRehabCandidates();
    if (candidates.length === 0) return null;

    const stored = store.rehabModel;
    if (stored && candidates.some(m => m.id === stored)) return stored;

    const fallback = preferredDefaultModel(candidates);
    if (!fallback) return null;

    store.rehabModel = fallback.id;
    persistRehabModel();
    return store.rehabModel;
}
