import { store } from './storage.js';
import { createModelAvatar } from './avatar.js';
import { aggregateModels, dateFromDayKey } from './tokenStats.js';
import { OPEN_CREDIT_SETTINGS_EVENT } from './config.js';
import { buildRing } from './quotaRing.js';
import {
    quotaLevel,
    creditSnapshot,
    hasCreditAllowance,
    parseResetDate,
    cycleStartKey,
    filterDailySince,
    workdaysElapsedSince,
    describeResetIn,
    creditParts,
    burnRate,
    runOutDate,
    turnsLeft,
    elsewhereCredits,
    shareOf,
    formatAmount
} from './quotaMath.js';

/**
 * The Token Counter's Copilot tab: GitHub's reading for each allowance, plus
 * this app's estimated credit spend by model for the current billing cycle.
 *
 * GitHub's numbers are authoritative. Per-model credits are estimates from
 * Settings > Credits and the token counter's cached-input estimate; the gap
 * between the two is shown as spend outside this app.
 */

const RING_SIZE = 72;
const RING_STROKE = 7;
const AVATAR_SLOTS = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
const SHORT_DATE = { month: 'short', day: 'numeric' };
const SHORT_DATE_UTC = { month: 'short', day: 'numeric', timeZone: 'UTC' };
const TIME_FORMAT = { hour: '2-digit', minute: '2-digit' };
const COLUMNS = [
    { label: 'Model' },
    { label: 'Input', align: 'text-right', tone: 'text-gb-blueAccent' },
    { label: 'Cached', align: 'text-right', tone: 'text-gb-aquaAccent' },
    { label: 'Output', align: 'text-right', tone: 'text-gb-greenAccent' },
    { label: 'Credits', align: 'text-right', tone: 'text-gb-fgLightest' },
    { label: 'Share', align: 'text-right' },
    { label: 'Cache hit', align: 'text-right', tone: 'text-gb-aquaAccent', title: 'Share of input tokens estimated as cached' },
    { label: 'Turns', align: 'text-right' },
    { label: 'Avg / turn', align: 'text-right' },
    { label: 'Turns left', align: 'text-right', tone: 'text-gb-purpleAccent', title: 'Remaining AI credits / average credits per turn' }
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (typeof text === 'string') element.textContent = text;
    return element;
}

function lucideIcon(name) {
    const element = document.createElement('i');
    element.setAttribute('data-lucide', name);
    return element;
}

function refreshIcons(root) {
    try {
        lucide.createIcons({ root });
    } catch (e) {
        console.warn('Failed to render Copilot tab icons', e);
    }
}

function isMeteredModel(modelId) {
    const models = Array.isArray(store.allModels) ? store.allModels : [];
    const model = models.find(m => m && m.id === modelId);
    return Boolean(model && model.is_metered === true);
}

function segmentColor(index) {
    return 'rgb(var(--gb-avatar-' + ((index % AVATAR_SLOTS) + 1) + '))';
}

function rateFor(credits, modelId) {
    const models = (credits && credits.models) || {};
    return models[modelId] || null;
}

function requestCreditSettings() {
    window.dispatchEvent(new CustomEvent(OPEN_CREDIT_SETTINGS_EVENT));
}

function buildSetRateButton(label) {
    const button = node('button', 'quota-link', label);
    button.type = 'button';
    button.addEventListener('click', requestCreditSettings);
    return button;
}

function sectionTitle(text, iconName) {
    const head = node('div', 'quota-section-title');
    head.append(lucideIcon(iconName), node('span', '', text));
    return head;
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

function describeCycle(data, quota, startKey, resetDate, now) {
    const parts = [];
    if (data.plan) parts.push('Plan: ' + data.plan);
    const start = dateFromDayKey(startKey);
    if (start && resetDate) {
        parts.push('Cycle ' + start.toLocaleDateString(undefined, SHORT_DATE) + ' – '
            + resetDate.toLocaleDateString(undefined, SHORT_DATE_UTC));
        parts.push(describeResetIn(resetDate, now));
    }
    if (quota.status === 'stale') parts.push('refresh failed, showing the last reading');
    else if (quota.fetchedAt) parts.push('updated ' + new Date(quota.fetchedAt).toLocaleTimeString(undefined, TIME_FORMAT));
    return parts.join(' · ');
}

function describeMissingQuota(quota) {
    if (quota.status === 'error') return 'Could not load the Copilot quota: ' + (quota.error || 'unknown error');
    return 'Loading the Copilot quota...';
}

// ---------------------------------------------------------------------------
// Allowance rings
// ---------------------------------------------------------------------------

function describeSnapshot(snapshot) {
    if (snapshot.unlimited) return 'Unlimited';
    if (!snapshot.has_quota) return 'Not included in your plan';
    return formatAmount(snapshot.remaining) + ' of ' + formatAmount(snapshot.entitlement) + ' left';
}

function ringLevel(snapshot) {
    if (snapshot.unlimited || !snapshot.has_quota) return 'none';
    return quotaLevel(snapshot.percent_remaining);
}

function ringCenterText(snapshot) {
    if (snapshot.unlimited) return '∞';
    if (!snapshot.has_quota) return '—';
    return Math.round(snapshot.percent_remaining) + '%';
}

function buildRingCard(snapshot) {
    const off = !snapshot.has_quota;
    const card = node('div', 'quota-ring-card quota-level-' + ringLevel(snapshot) + (off ? ' quota-ring-card-off' : ''));
    const percent = snapshot.unlimited ? 100 : (off ? 0 : snapshot.percent_remaining);

    const ringWrap = node('div', 'quota-ring-wrap');
    ringWrap.append(buildRing(percent, RING_SIZE, RING_STROKE), node('span', 'quota-ring-center', ringCenterText(snapshot)));

    const text = node('div', 'quota-ring-text');
    text.append(node('span', 'quota-ring-label', snapshot.label), node('span', 'quota-ring-value', describeSnapshot(snapshot)));
    if (snapshot.overage_count > 0) {
        text.appendChild(node('span', 'quota-note', formatAmount(snapshot.overage_count) + ' over the allowance'));
    }
    card.append(ringWrap, text);
    return card;
}

function buildRings(data) {
    const grid = node('div', 'quota-ring-grid');
    data.snapshots.forEach(snapshot => grid.appendChild(buildRingCard(snapshot)));
    return grid;
}

// ---------------------------------------------------------------------------
// Spend this cycle
// ---------------------------------------------------------------------------

function buildCycleRows(context, startKey) {
    const buckets = filterDailySince(context.daily, startKey);
    const rows = aggregateModels(buckets, context.modelIndex || {}, context.pricing, context.credits);
    return rows
        .filter(row => row.has_credit_rate || isMeteredModel(row.model_id))
        .sort((a, b) => (b.credits - a.credits) || (b.turns - a.turns));
}

function buildSpendBar(rows, elsewhere, scale) {
    const bar = node('div', 'quota-spend-bar');
    if (!(scale > 0)) return bar;
    rows.forEach((row, index) => {
        if (!(row.credits > 0)) return;
        const segment = node('span', 'quota-seg');
        segment.style.width = (shareOf(row.credits, scale) * 100).toFixed(2) + '%';
        segment.style.backgroundColor = segmentColor(index);
        segment.title = row.model_id + ': ' + formatAmount(row.credits) + ' credits';
        bar.appendChild(segment);
    });
    if (elsewhere > 0) {
        const segment = node('span', 'quota-seg quota-seg-elsewhere');
        segment.style.width = (shareOf(elsewhere, scale) * 100).toFixed(2) + '%';
        segment.title = 'Outside this app: ' + formatAmount(elsewhere) + ' credits';
        bar.appendChild(segment);
    }
    return bar;
}

function buildLegend(rows, elsewhere) {
    const legend = node('div', 'quota-legend');
    rows.forEach((row, index) => {
        if (!(row.credits > 0)) return;
        const item = node('span', 'quota-legend-item');
        const swatch = node('span', 'quota-swatch');
        swatch.style.backgroundColor = segmentColor(index);
        item.append(swatch, node('span', '', row.model_id), node('strong', '', formatAmount(row.credits)));
        legend.appendChild(item);
    });
    if (elsewhere > 0) {
        const item = node('span', 'quota-legend-item');
        item.append(node('span', 'quota-swatch quota-swatch-elsewhere'), node('span', '', 'Outside this app'),
            node('strong', '', formatAmount(elsewhere)));
        legend.appendChild(item);
    }
    return legend;
}

function buildSpendNotes(rows, snapshot) {
    const notes = [];
    const unrated = rows.filter(row => !row.has_credit_rate).length;
    if (unrated > 0) {
        const subject = unrated === 1 ? '1 model has no credit rates, so its' : unrated + ' models have no credit rates, so their';
        const note = node('p', 'quota-note', subject + ' replies are not counted. ');
        note.appendChild(buildSetRateButton('Set credit rates'));
        notes.push(note);
    }
    if (snapshot && !snapshot.has_quota) {
        notes.push(node('p', 'quota-note', 'Your plan has no AI credit allowance, so these figures show what this usage would cost.'));
    }
    notes.push(node('p', 'quota-note', 'Estimated from the rates in Settings › Credits, counting a prompt as cached when it was resent within its endpoint cache TTL.'));
    return notes;
}

function buildSpend(rows, snapshot) {
    const section = node('section', 'quota-section');
    const attributed = rows.reduce((sum, row) => sum + (row.credits || 0), 0);
    const allowance = hasCreditAllowance(snapshot);
    const elsewhere = allowance ? elsewhereCredits(snapshot.used, attributed) : 0;
    const scale = allowance ? Math.max(snapshot.entitlement, attributed + elsewhere) : attributed;

    const head = node('div', 'quota-section-head');
    head.append(sectionTitle('Credits this cycle', 'coins'), node('span', 'quota-est', 'estimate'));

    const total = node('div', 'quota-spend-total');
    const detail = allowance
        ? ' credits from this app · ' + formatAmount(snapshot.used) + ' counted by GitHub'
        : ' credits from this app';
    total.append(node('strong', '', formatAmount(attributed)), node('span', '', detail));

    section.append(head, total, buildSpendBar(rows, elsewhere, scale), buildLegend(rows, elsewhere));
    buildSpendNotes(rows, snapshot).forEach(note => section.appendChild(note));
    return section;
}

// ---------------------------------------------------------------------------
// Runway
// ---------------------------------------------------------------------------

function describeRunway(snapshot, rate, resetDate, now) {
    const runOut = runOutDate(snapshot.remaining, rate, now);
    const pace = '≈ ' + formatAmount(rate) + ' credits per workday (Mon–Fri)';
    if (runOut && resetDate && runOut < resetDate) {
        const early = Math.ceil((resetDate.getTime() - runOut.getTime()) / DAY_MS);
        const when = runOut.toLocaleDateString(undefined, SHORT_DATE);
        return { warn: true, text: pace + ' · runs out around ' + when + ', ' + early + (early === 1 ? ' day' : ' days') + ' before the reset' };
    }
    return { warn: false, text: pace + ' · at this pace the allowance lasts until the reset' };
}

function buildRunway(snapshot, startKey, resetDate, now) {
    if (!hasCreditAllowance(snapshot)) return null;
    const section = node('section', 'quota-section');
    section.appendChild(sectionTitle('Runway', 'timer'));
    const line = node('p', 'quota-runway');
    const rate = burnRate(snapshot.used, workdaysElapsedSince(startKey, now));
    if (rate <= 0) {
        line.textContent = 'No AI credits used yet this cycle.';
        line.classList.add('quota-runway-ok');
    } else {
        const runway = describeRunway(snapshot, rate, resetDate, now);
        line.textContent = runway.text;
        line.classList.add(runway.warn ? 'quota-runway-warn' : 'quota-runway-ok');
    }
    section.appendChild(line);
    return section;
}

// ---------------------------------------------------------------------------
// By-model table
// ---------------------------------------------------------------------------

function cell(text, className) {
    return node('td', 'p-3 text-right ' + (className || ''), text);
}

function buildTableHead() {
    const thead = node('thead', 'bg-gb-bg text-gb-fgDark uppercase tracking-wider text-[11px] border-b border-gb-bgLight2');
    const tr = node('tr');
    COLUMNS.forEach(col => {
        const th = node('th', ['p-3', col.align, col.tone].filter(Boolean).join(' '), col.label);
        if (col.title) th.title = col.title;
        tr.appendChild(th);
    });
    thead.appendChild(tr);
    return thead;
}

function buildModelCell(modelId, color) {
    const td = node('td', 'p-3');
    const wrap = node('div', 'quota-model-cell');
    const swatch = node('span', 'quota-swatch' + (color ? '' : ' quota-swatch-empty'));
    if (color) swatch.style.backgroundColor = color;
    const name = node('span', 'truncate font-bold text-gb-fgLight', modelId);
    name.title = modelId;
    wrap.append(swatch, createModelAvatar(modelId), name);
    td.appendChild(wrap);
    return td;
}

function appendCreditCells(tr, row, parts, total) {
    if (!parts) {
        const setCell = node('td', 'p-3 text-right');
        setCell.colSpan = 5;
        setCell.appendChild(buildSetRateButton('Set credit rates'));
        tr.appendChild(setCell);
        return;
    }
    tr.appendChild(cell(formatAmount(parts.input), 'text-gb-blueAccent'));
    tr.appendChild(cell(formatAmount(parts.cached), 'text-gb-aquaAccent'));
    tr.appendChild(cell(formatAmount(parts.output), 'text-gb-greenAccent'));
    tr.appendChild(cell(formatAmount(row.credits), 'text-gb-fgLightest font-bold'));
    tr.appendChild(cell(Math.round(shareOf(row.credits, total) * 100) + '%', 'text-gb-fgDark'));
}

function buildModelRow(row, index, total, remaining, credits) {
    const parts = creditParts(row.input_tokens, row.cached_tokens, row.output_tokens, rateFor(credits, row.model_id));
    const tr = node('tr', 'hover:bg-gb-bgLight1/40 transition-colors' + (parts ? '' : ' quota-row-unrated'));
    tr.appendChild(buildModelCell(row.model_id, row.credits > 0 ? segmentColor(index) : ''));
    appendCreditCells(tr, row, parts, total);

    tr.appendChild(cell(Math.round(shareOf(row.cached_tokens, row.input_tokens) * 100) + '%', 'text-gb-aquaAccent'));
    tr.appendChild(cell(formatAmount(row.turns), 'text-gb-fgDark'));
    const average = (parts && row.turns > 0) ? row.credits / row.turns : 0;
    tr.appendChild(cell(average > 0 ? formatAmount(average) : '—', 'text-gb-fgDark'));
    const left = (remaining !== null && average > 0) ? turnsLeft(remaining, average) : null;
    tr.appendChild(cell(left === null ? '—' : formatAmount(left), 'text-gb-purpleAccent font-semibold'));
    return tr;
}

function buildModelTable(rows, snapshot, credits) {
    const section = node('section', 'quota-section');
    section.appendChild(sectionTitle('By model this cycle', 'cpu'));
    if (rows.length === 0) {
        section.appendChild(node('div', 'tc-empty', 'No Copilot replies recorded this cycle.'));
        return section;
    }
    const total = rows.reduce((sum, row) => sum + (row.credits || 0), 0);
    const remaining = hasCreditAllowance(snapshot) ? snapshot.remaining : null;
    const tbody = node('tbody', 'divide-y divide-gb-bgLight2 bg-gb-bgDarkest text-gb-fgLight');
    rows.forEach((row, index) => tbody.appendChild(buildModelRow(row, index, total, remaining, credits)));

    const table = node('table', 'w-full text-left text-xs font-mono');
    table.append(buildTableHead(), tbody);
    const wrap = node('div', 'overflow-x-auto rounded-lg border border-gb-bgLight2');
    wrap.appendChild(table);
    section.appendChild(wrap);
    return section;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Fills the Copilot tab. `context` holds the quota state, the token counter's
 * daily buckets and model index, and the pricing and credit rates.
 */
export function renderQuotaPanel(host, subtitle, context) {
    if (!host) return;
    const ctx = context || {};
    const quota = ctx.quota || {};
    host.innerHTML = '';

    if (!quota.data) {
        if (subtitle) subtitle.textContent = 'Live from your GitHub account through copilot-api.';
        host.appendChild(node('div', 'tc-empty', describeMissingQuota(quota)));
        return;
    }

    const now = ctx.now || new Date();
    const data = quota.data;
    const resetDate = parseResetDate(data.reset_at);
    const startKey = cycleStartKey(resetDate, now);
    const snapshot = creditSnapshot(data);
    const rows = buildCycleRows(ctx, startKey);

    if (subtitle) subtitle.textContent = describeCycle(data, quota, startKey, resetDate, now);
    host.append(buildRings(data), buildSpend(rows, snapshot));
    const runway = buildRunway(snapshot, startKey, resetDate, now);
    if (runway) host.appendChild(runway);
    host.appendChild(buildModelTable(rows, snapshot, ctx.credits));
    refreshIcons(host);
}
