import { getQuotaState, isQuotaShown } from './copilotQuota.js';
import { openTokenCounterModal } from './tokenCounterModal.js';
import { QUOTA_UPDATED_EVENT } from './config.js';
import { buildRing } from './quotaRing.js';
import {
    headlineSnapshot,
    creditsNotIncluded,
    quotaLevel,
    formatAmount,
    parseResetDate,
    describeResetIn
} from './quotaMath.js';

/**
 * The composer's quota meter, beside the send hint: a ring, the remaining
 * amount, a ten-cell bar and the reset countdown. Hidden unless paired.
 */

const RING_SIZE = 16;
const RING_STROKE = 3;
const CELL_COUNT = 10;

function span(className, text) {
    const node = document.createElement('span');
    if (className) node.className = className;
    if (typeof text === 'string') node.textContent = text;
    return node;
}

function buildCells(percent) {
    const cells = span('quota-cells');
    const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
    const lit = Math.round(clamped / (100 / CELL_COUNT));
    for (let i = 0; i < CELL_COUNT; i++) {
        let className = 'quota-cell';
        if (i < lit) className += ' quota-cell-on';
        if (i === lit - 1) className += ' quota-cell-edge';
        cells.appendChild(span(className));
    }
    return cells;
}

function describeSnapshot(snapshot) {
    if (snapshot.unlimited) return snapshot.label + ': unlimited';
    if (!snapshot.has_quota) return snapshot.label + ': not included in your plan';
    return snapshot.label + ': ' + formatAmount(snapshot.remaining) + ' of ' + formatAmount(snapshot.entitlement) + ' left';
}

function meterTitle(state) {
    const lines = ['Copilot quota'];
    if (state.data) state.data.snapshots.forEach(s => lines.push(describeSnapshot(s)));
    if (state.error) lines.push('Last refresh failed: ' + state.error);
    lines.push('Click for details');
    return lines.join('\n');
}

function fillHeadline(button, snapshot, data, stale) {
    const value = span('quota-meter-value');
    value.append(
        span('quota-meter-strong', formatAmount(snapshot.remaining)),
        span('', ' / ' + formatAmount(snapshot.entitlement) + ' ' + snapshot.label.toLowerCase())
    );
    button.append(buildRing(snapshot.percent_remaining, RING_SIZE, RING_STROKE), value, buildCells(snapshot.percent_remaining));

    if (creditsNotIncluded(data) && snapshot.id !== 'premium_interactions') {
        button.appendChild(span('quota-tag', 'no AI credits on plan'));
    }
    const reset = parseResetDate(data.reset_at);
    if (reset) button.appendChild(span('quota-meter-muted', describeResetIn(reset, new Date())));
    if (stale) button.appendChild(span('quota-tag quota-tag-stale', 'stale'));
}

function fillUnlimited(button) {
    button.append(buildRing(100, RING_SIZE, RING_STROKE), span('quota-meter-value', 'Copilot unlimited'));
}

function fillUnavailable(button) {
    button.appendChild(span('quota-meter-value', '⚠ Copilot quota unavailable'));
}

export function renderQuotaMeter() {
    const button = document.getElementById('quota-meter');
    if (!button) return;
    button.innerHTML = '';
    if (!isQuotaShown()) {
        button.className = 'quota-meter quota-hidden';
        return;
    }

    const state = getQuotaState();
    const data = state.data;
    const snapshot = data ? headlineSnapshot(data) : null;
    const level = snapshot ? quotaLevel(snapshot.percent_remaining) : 'none';
    const stale = state.status === 'stale';

    button.className = 'quota-meter quota-level-' + level + (stale ? ' quota-meter-stale' : '');
    button.title = meterTitle(state);
    if (!data) fillUnavailable(button);
    else if (snapshot) fillHeadline(button, snapshot, data, stale);
    else fillUnlimited(button);
}

export function wireQuotaMeter() {
    const button = document.getElementById('quota-meter');
    if (!button) return;
    button.setAttribute('aria-label', 'Copilot quota details');
    button.addEventListener('click', () => openTokenCounterModal('copilot'));
    window.addEventListener(QUOTA_UPDATED_EVENT, renderQuotaMeter);
    renderQuotaMeter();
}
