import { store } from './storage.js';
import { createModelAvatar } from './avatar.js';
import { el, refreshIcons, buildInput, buildField, buildSwitch, buildEmptyState } from './settingsDom.js';

/**
 * Settings > Credits: per-model Copilot AI credit rates.
 *
 * Rates are credits per 1,000,000 tokens, the unit GitHub publishes them in,
 * and one credit is $0.01. Rows are built once per dialog open; the filter and
 * the Copilot-only switch only toggle visibility, so a half-typed rate is never
 * thrown away. Nothing is written until Save Changes.
 */

const RATE_FIELDS = [
    { key: 'input', label: 'Input' },
    { key: 'cached_input', label: 'Cached input' },
    { key: 'output', label: 'Output' }
];
const MAX_CREDIT_RATE = 1000000;
const DOLLARS_PER_CREDIT = 0.01;
const INVALID_CLASS = 'form-input-invalid';
const HIDDEN_CLASS = 'credit-hidden';

const panel = {
    loaded: false,
    savedJson: '',
    rates: {},
    // Rates of models hidden in the picker. They get no row, so they are held
    // here and merged back on save rather than being dropped.
    keptRates: {},
    filter: '',
    copilotOnly: true,
    rows: []
};

function listEl() {
    return document.getElementById('credit-list');
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function requestCreditRates() {
    const res = await fetch('/v1/model_credits');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const models = data ? data.models : null;
    if (!models || typeof models !== 'object' || Array.isArray(models)) {
        throw new Error('The server sent credit rates in an unexpected shape');
    }
    return models;
}

function modelsById() {
    const map = new Map();
    (Array.isArray(store.allModels) ? store.allModels : []).forEach(m => {
        if (m && typeof m.id === 'string' && m.id) map.set(m.id, m);
    });
    return map;
}

function isHiddenModel(modelId) {
    return Array.isArray(store.hiddenModels) && store.hiddenModels.indexOf(modelId) !== -1;
}

/** Saved rates of the hidden models among `ids`, so a save never drops them. */
function keptHiddenRates(ids, rates) {
    const kept = {};
    ids.forEach(id => {
        if (isHiddenModel(id) && rates[id]) kept[id] = rates[id];
    });
    return kept;
}

/** Every listed model plus any id that already has rates, sorted by id. */
function creditModelIds(models, rates) {
    const ids = new Set(models.keys());
    Object.keys(rates).forEach(id => ids.add(id));
    return Array.from(ids).sort((a, b) => a.localeCompare(b));
}

/** Same text for the same rates whatever the key order, so saves can be skipped. */
function stableRatesJson(models) {
    const source = models || {};
    const ids = Object.keys(source).sort();
    return JSON.stringify(ids.map(id => [id].concat(RATE_FIELDS.map(f => Number(source[id][f.key]) || 0))));
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

function parseRate(text) {
    const raw = String(text === undefined || text === null ? '' : text).trim();
    if (!raw) return { ok: true, value: 0 };
    const value = Number(raw);
    const ok = Number.isFinite(value) && value >= 0 && value <= MAX_CREDIT_RATE;
    return { ok, value: ok ? value : 0 };
}

function formatDollars(credits) {
    const dollars = credits * DOLLARS_PER_CREDIT;
    if (dollars === 0) return '$0';
    return '$' + (dollars < 0.01 ? dollars.toFixed(4) : dollars.toFixed(2));
}

function rowRates(row) {
    const rates = {};
    let valid = true;
    RATE_FIELDS.forEach(f => {
        const parsed = parseRate(row.inputs[f.key].value);
        rates[f.key] = parsed.value;
        if (!parsed.ok) valid = false;
    });
    return { rates, valid };
}

function isSet(rates) {
    return RATE_FIELDS.some(f => rates[f.key] > 0);
}

function describeRates(rates) {
    if (!isSet(rates)) return 'Not counted toward credit usage until a rate is set.';
    const parts = RATE_FIELDS.map(f => formatDollars(rates[f.key]) + ' ' + f.label.toLowerCase());
    return '≈ ' + parts.join(' · ') + ' per 1M tokens';
}

function markInputValidity(input) {
    const ok = parseRate(input.value).ok;
    input.classList.toggle(INVALID_CLASS, !ok);
    if (ok) input.removeAttribute('aria-invalid');
    else input.setAttribute('aria-invalid', 'true');
    return ok;
}

function syncRow(row) {
    const { rates, valid } = rowRates(row);
    row.card.classList.toggle('credit-row-set', valid && isSet(rates));
    row.hint.textContent = valid
        ? describeRates(rates)
        : 'Each rate must be a number from 0 to 1,000,000.';
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function describeModel(model) {
    if (!model) return 'Not in the current model list';
    const endpoint = model.endpoint_name || 'Custom';
    return model.is_metered === true ? endpoint + ' · Copilot' : endpoint;
}

function buildRateInput(value) {
    return buildInput(value > 0 ? value : '', {
        type: 'number',
        min: 0,
        max: MAX_CREDIT_RATE,
        step: 'any',
        mono: true,
        placeholder: '0'
    });
}

function buildRowHead(modelId, model) {
    const head = el('div', 'credit-row-head');
    const titles = el('div', 'credit-row-titles');
    const title = el('span', 'ep-card-title', modelId);
    title.title = modelId;
    titles.append(title, el('span', 'ep-card-sub', describeModel(model)));
    head.append(createModelAvatar(modelId), titles, el('span', 'credit-unset', 'Not set'));
    return head;
}

function buildCreditRow(modelId, model, rates) {
    const card = el('div', 'ep-card credit-row');
    const inputs = {};
    const grid = el('div', 'form-grid credit-inputs');
    RATE_FIELDS.forEach(f => {
        inputs[f.key] = buildRateInput(Number(rates && rates[f.key]) || 0);
        grid.appendChild(buildField(f.label, inputs[f.key]));
    });
    const hint = el('span', 'form-hint credit-hint');
    card.append(buildRowHead(modelId, model), grid, hint);

    const row = {
        modelId,
        // Rated models stay listed under Copilot only, so a rate is never hidden.
        copilotRelevant: Boolean(model && model.is_metered === true) || Boolean(rates),
        search: modelId.toLowerCase(),
        card,
        inputs,
        hint
    };
    Object.values(inputs).forEach(input => {
        input.addEventListener('input', () => {
            markInputValidity(input);
            syncRow(row);
        });
    });
    syncRow(row);
    return row;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

function isRowShown(row) {
    if (panel.copilotOnly && !row.copilotRelevant) return false;
    return !panel.filter || row.search.indexOf(panel.filter) !== -1;
}

function applyFilters() {
    let shown = 0;
    panel.rows.forEach(row => {
        const visible = isRowShown(row);
        row.card.classList.toggle(HIDDEN_CLASS, !visible);
        if (visible) shown += 1;
    });
    const none = document.getElementById('credit-none');
    if (none) none.classList.toggle(HIDDEN_CLASS, shown > 0 || panel.rows.length === 0);
}

function wireFilterInput() {
    const input = document.getElementById('credit-filter');
    if (!input) return;
    input.value = '';
    if (input._creditWired) return;
    input._creditWired = true;
    input.addEventListener('input', () => {
        panel.filter = input.value.trim().toLowerCase();
        applyFilters();
    });
}

function renderCopilotOnlySwitch() {
    const slot = document.getElementById('credit-copilot-only-slot');
    if (!slot) return;
    slot.innerHTML = '';
    slot.appendChild(buildSwitch('Copilot only', panel.copilotOnly, (on) => {
        panel.copilotOnly = on;
        applyFilters();
    }, 'Show only Copilot models and models that already have rates'));
}

function revealRow(row) {
    panel.filter = '';
    panel.copilotOnly = false;
    const input = document.getElementById('credit-filter');
    if (input) input.value = '';
    renderCopilotOnlySwitch();
    applyFilters();
    row.card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderCreditList() {
    const list = listEl();
    if (!list) return;
    list.innerHTML = '';

    const models = modelsById();
    const ids = creditModelIds(models, panel.rates);
    const shownIds = ids.filter(id => !isHiddenModel(id));
    panel.keptRates = keptHiddenRates(ids, panel.rates);
    panel.rows = shownIds.map(id => buildCreditRow(id, models.get(id) || null, panel.rates[id] || null));

    if (ids.length === 0) {
        list.appendChild(buildEmptyState('coins', 'No models yet', 'Add an endpoint first. Its models appear here.'));
    } else if (panel.rows.length === 0) {
        list.appendChild(buildEmptyState('eye-off', 'All models are hidden', 'Unhide models in the model picker to set their rates.'));
    }
    panel.rows.forEach(row => list.appendChild(row.card));

    const none = buildEmptyState('filter-x', 'No models match', 'Clear the filter, or turn off Copilot only to see every model.');
    none.id = 'credit-none';
    list.appendChild(none);

    applyFilters();
    refreshIcons(list);
}

function renderLoadError(error) {
    const list = listEl();
    if (!list) return;
    list.innerHTML = '';
    panel.rows = [];
    const message = (error && error.message) ? error.message : 'Unknown error';
    list.appendChild(buildEmptyState('alert-triangle', 'Could not load credit rates',
        message + '. Saved rates are left untouched.'));
    refreshIcons(list);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Loads the saved rates and builds the panel. Never throws; errors show in the panel. */
export async function loadCreditPanel() {
    panel.loaded = false;
    panel.keptRates = {};
    panel.filter = '';
    panel.copilotOnly = true;
    wireFilterInput();
    renderCopilotOnlySwitch();
    try {
        panel.rates = await requestCreditRates();
    } catch (e) {
        console.error('Failed to load credit rates', e);
        renderLoadError(e);
        return;
    }
    panel.savedJson = stableRatesJson(panel.rates);
    panel.loaded = true;
    renderCreditList();
}

/** Rates from every row. Marks bad inputs and throws when any rate is invalid. */
function collectCreditRates() {
    const models = Object.assign({}, panel.keptRates);
    let badCount = 0;
    panel.rows.forEach(row => {
        Object.values(row.inputs).forEach(input => {
            if (!markInputValidity(input)) badCount += 1;
        });
        const { rates, valid } = rowRates(row);
        if (valid && isSet(rates)) models[row.modelId] = rates;
    });
    if (badCount > 0) {
        const noun = badCount === 1 ? 'rate is' : 'rates are';
        throw new Error(badCount + ' credit ' + noun + ' not a number from 0 to 1,000,000');
    }
    return models;
}

/** Shows and focuses the first invalid rate. Call once the Credits panel is visible. */
export function revealInvalidRate() {
    for (const row of panel.rows) {
        const input = Object.values(row.inputs).find(i => i.classList.contains(INVALID_CLASS));
        if (!input) continue;
        revealRow(row);
        input.focus({ preventScroll: true });
        return;
    }
}

async function readErrorMessage(res) {
    try {
        const data = await res.json();
        if (data && typeof data.message === 'string' && data.message) return data.message;
    } catch (e) {
        console.debug('The credit save error had no JSON body', e);
    }
    return 'HTTP ' + res.status;
}

/**
 * Writes changed rates. Returns false when there was nothing to save, and does
 * nothing if the panel never loaded, so a failed load cannot wipe saved rates.
 * Throws on invalid input or a failed request.
 */
export async function saveCreditRates() {
    if (!panel.loaded) return false;
    const models = collectCreditRates();
    if (stableRatesJson(models) === panel.savedJson) return false;

    const res = await fetch('/v1/model_credits', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models })
    });
    if (!res.ok) throw new Error(await readErrorMessage(res));

    const data = await res.json();
    const saved = data && data.model_credits ? data.model_credits.models : null;
    panel.rates = (saved && typeof saved === 'object') ? saved : models;
    panel.savedJson = stableRatesJson(panel.rates);
    return true;
}
