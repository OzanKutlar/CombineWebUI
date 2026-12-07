import { store, persistSelectedModel, persistHiddenModels, persistAutoNameModel, persistRehabModel, isPreserveEnabled, setPreserveEnabled, isFavoriteModel, toggleFavoriteModel } from './storage.js';
import { getModelLogo, createProviderLogoImg } from './avatar.js';
import { MAX_FAVORITE_MODELS } from './config.js';
import { applyActiveTokenLimit, updateTokenCount } from './tokens.js';
import { getAutoNameCandidates, resolveAutoNameModel, isCopilotNamingModel } from './autoName.js';
import { isMeteredRehabModel } from './rehabModel.js';

const PICKER_MODE_CHAT = 'chat';
const PICKER_MODE_AUTONAME = 'autoName';
const PICKER_MODE_REHAB = 'rehab';
const PICKER_MODE_ADD_VARIANT = 'addVariant';

// Only set in addVariant mode: { selectedId, onSelect }. Cleared on close.
let pickerOptions = null;

// Which selection the shared Model Matrix modal is currently performing.
// Always reset by closeModelModal so a stale mode cannot leak into a later
// render triggered from elsewhere (model refresh, cross-tab preference sync).
let activePickerMode = PICKER_MODE_CHAT;
let showHiddenModels = false;

function currentPickerSelection() {
    if (activePickerMode === PICKER_MODE_AUTONAME) return store.autoNameModel;
    if (activePickerMode === PICKER_MODE_REHAB) return store.rehabModel;
    if (activePickerMode === PICKER_MODE_ADD_VARIANT) {
        return (pickerOptions && typeof pickerOptions.selectedId === 'string') ? pickerOptions.selectedId : '';
    }
    return store.selectedModel;
}

function isUtilityPickerMode() {
    return activePickerMode === PICKER_MODE_AUTONAME || activePickerMode === PICKER_MODE_REHAB;
}

/**
 * Reflects the resolved naming/foldering model on its trigger button and gates
 * the bulk Auto Name / Auto Folder buttons. Re-run whenever the candidate set
 * or the stored choice can change (fetch, hide, unhide, remote sync).
 */
export function renderAutoNameControls() {
    const modelBtn = document.getElementById('auto-name-model-btn');
    const textEl = document.getElementById('auto-name-model-text');
    const badgeEl = document.getElementById('auto-name-model-badge');
    const autoNameBtn = document.getElementById('auto-name-btn');
    const autoFolderBtn = document.getElementById('auto-folder-btn');

    const candidates = getAutoNameCandidates();
    const hasCandidates = candidates.length > 0;

    if (autoNameBtn) autoNameBtn.classList.toggle('hidden', !hasCandidates);
    if (autoFolderBtn) autoFolderBtn.classList.toggle('hidden', !hasCandidates);
    if (!modelBtn) return;

    modelBtn.classList.toggle('hidden', !hasCandidates);
    if (!hasCandidates) {
        if (textEl) textEl.textContent = 'No models';
        if (badgeEl) badgeEl.classList.add('hidden');
        return;
    }

    const resolved = resolveAutoNameModel();
    const model = candidates.find(m => m.id === resolved) || null;
    const costly = model ? isCopilotNamingModel(model.id) : false;

    if (textEl) {
        textEl.textContent = model ? (model.display_name || model.id) : 'Select model';
        textEl.title = model ? model.id : '';
    }

    // The multiplier badge only appears for credit-consuming models, so its
    // presence alone signals cost at a glance.
    if (badgeEl) {
        badgeEl.classList.toggle('hidden', !costly);
        badgeEl.textContent = (model && model.multiplier_label) ? model.multiplier_label : '1x';
    }

    modelBtn.title = model
        ? 'Naming & foldering model: ' + model.id + (costly ? ' (metered endpoint, consumes credits)' : ' (unmetered endpoint)')
        : 'Select the model used to auto-name and auto-folder chats';

    const busy = store.isAutoNaming === true;
    modelBtn.disabled = busy;
    modelBtn.classList.toggle('opacity-50', busy);
    modelBtn.classList.toggle('cursor-not-allowed', busy);
}

/**
 * Whether the chat page should request a streamed response for this model.
 * Web UI only: it reflects the per-endpoint Stream checkbox in Settings and
 * has no bearing on what external API clients may ask for.
 *
 * Unknown model ids, and servers predating the stream_enabled field, default
 * to streaming so the behaviour can never flip silently.
 */
export function isStreamingModel(modelId) {
    if (!modelId || typeof modelId !== 'string') return true;
    const model = store.allModels.find(m => m && m.id === modelId);
    if (!model) return true;
    return model.stream_enabled !== false;
}

/**
 * Shows the selected model's provider logo beside its name. Models without a
 * logo get no icon at all rather than the name-pill fallback, which would only
 * repeat the text next to it.
 */
function setSelectedModelIcon(modelId) {
    const icon = document.getElementById('selected-model-icon');
    if (!icon) return;
    const logo = (typeof modelId === 'string' && modelId) ? getModelLogo(modelId) : '';
    // A logo that already failed to load stays hidden until its URL changes.
    if (!logo || icon.dataset.failedSrc === logo) {
        icon.classList.add('hidden');
        return;
    }
    icon.onerror = () => {
        icon.dataset.failedSrc = logo;
        icon.classList.add('hidden');
    };
    if (icon.getAttribute('src') !== logo) icon.setAttribute('src', logo);
    icon.title = modelId;
    icon.classList.remove('hidden');
}

export function updateSelectedModelUI() {
    const btnText = document.getElementById('selected-model-text');
    const model = store.allModels.find(m => m && m.id === store.selectedModel) || null;
    setSelectedModelIcon(model ? model.id : '');
    renderFavoriteModels();
    if (!btnText) return;
    if (!model) {
        btnText.textContent = 'Select a model...';
        btnText.title = '';
        return;
    }
    // Only metered models carry a multiplier label.
    btnText.textContent = model.multiplier_label
        ? `${model.id} (${model.multiplier_label})`
        : model.id;
    btnText.title = model.id;
}

/**
 * Switches the chat model. Shared by the picker and the favorites bar so both
 * persist, re-limit and repaint identically. Returns false for unknown ids.
 */
export function selectChatModel(modelId) {
    if (!modelId || typeof modelId !== 'string') return false;
    if (!store.allModels.some(m => m && m.id === modelId)) return false;
    store.selectedModel = modelId;
    persistSelectedModel();
    applyActiveTokenLimit();
    updateSelectedModelUI();
    renderModelMatrix();
    updateTokenCount();
    return true;
}

/** Favorites that can be drawn right now: present, visible and with a logo. */
function getRenderableFavorites() {
    const favorites = Array.isArray(store.favoriteModels) ? store.favoriteModels : [];
    const entries = [];
    favorites.forEach(id => {
        if (store.hiddenModels.includes(id)) return;
        const model = store.allModels.find(m => m && m.id === id);
        // Absent from the model list means its endpoint is offline. The id is
        // kept in storage so the button returns once the endpoint is back.
        if (!model) return;
        const logo = getModelLogo(id);
        if (!logo) return;
        entries.push({ model, logo });
    });
    return entries;
}

function favoriteTooltip(model, isActive) {
    const label = model.display_name || model.id;
    const parts = [label];
    if (label !== model.id) parts.push(model.id);
    if (model.endpoint_name) parts.push('Hosted by ' + model.endpoint_name);
    if (model.multiplier_label) parts.push('Multiplier: ' + model.multiplier_label);
    parts.push(isActive ? 'Current chat model' : 'Click to switch to this model');
    return parts.join('\n');
}

function onFavoriteClick(modelId) {
    if (!modelId || modelId === store.selectedModel) return;
    // Same guard as the picker: switching mid-stream breaks the request.
    if (store.isProcessing) {
        alert('Please stop the current generation before changing models.');
        return;
    }
    selectChatModel(modelId);
}

function createFavoriteButton(entry) {
    const model = entry.model;
    const isActive = model.id === store.selectedModel;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = isActive ? 'fav-model-btn fav-model-btn-active' : 'fav-model-btn';
    btn.title = favoriteTooltip(model, isActive);
    btn.setAttribute('aria-label', (model.display_name || model.id) + (isActive ? ' (current model)' : ''));
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    btn.onclick = () => onFavoriteClick(model.id);

    const img = createProviderLogoImg(entry.logo, '', 'md');
    img.classList.add('pointer-events-none');
    // A broken logo would leave an empty square, so the button goes instead.
    img.onerror = () => {
        const bar = btn.parentElement;
        btn.remove();
        if (bar && bar.childElementCount === 0) bar.classList.add('hidden');
    };
    btn.appendChild(img);
    return btn;
}

/** Repaints the header favorites bar and hides it when nothing is renderable. */
export function renderFavoriteModels() {
    const bar = document.getElementById('favorite-models-bar');
    if (!bar) return;
    bar.innerHTML = '';
    const entries = getRenderableFavorites();
    bar.classList.toggle('hidden', entries.length === 0);
    entries.forEach(entry => bar.appendChild(createFavoriteButton(entry)));
}

/**
 * Star toggle for a matrix card. Models without a logo get a greyed-out star
 * that only explains the rule, since they would have nothing to show in the bar.
 * aria-disabled is used instead of disabled so the tooltip still shows and the
 * click cannot fall through to selecting the card.
 */
function createFavoriteStar(modelId) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.innerHTML = '<i data-lucide="star" class="w-3.5 h-3.5"></i>';

    if (!getModelLogo(modelId)) {
        btn.className = 'model-fav-star-disabled transition-opacity p-1 rounded shrink-0 opacity-0 group-hover:opacity-100';
        btn.title = 'Only models with a provider icon can be favorited. Assign one under Settings > Providers.';
        btn.setAttribute('aria-disabled', 'true');
        btn.onclick = (e) => e.stopPropagation();
        return btn;
    }

    const isFav = isFavoriteModel(modelId);
    btn.className = isFav
        ? 'model-fav-star-on transition-opacity p-1 rounded hover:bg-gb-bgLight2 shrink-0 opacity-100'
        : 'transition-opacity p-1 rounded hover:bg-gb-bgLight2 shrink-0 text-gb-fgDark opacity-0 group-hover:opacity-100 hover:text-gb-yellowAccent';
    btn.title = isFav ? 'Remove from favorites' : 'Add to favorites (one-click switch button in the header)';
    btn.setAttribute('aria-pressed', isFav ? 'true' : 'false');
    btn.onclick = (e) => {
        e.stopPropagation();
        if (!toggleFavoriteModel(modelId)) {
            alert(`You can have up to ${MAX_FAVORITE_MODELS} favorite models, including ones that are hidden or whose endpoint is offline. Remove one first.`);
            return;
        }
        renderModelMatrix();
    };
    return btn;
}

export async function fetchModels() {
    const btnText = document.getElementById('selected-model-text');
    try {
        if (btnText) btnText.textContent = 'Loading models...';
        const res = await fetch('/v1/models');
        const data = await res.json();
        store.allModels = data.data || [];
        store.allProviders = data.providers || [];

        const isSelectedValid = store.selectedModel
            && store.allModels.some(m => m.id === store.selectedModel)
            && !store.hiddenModels.includes(store.selectedModel);

        if (!isSelectedValid) {
            const available = store.allModels.find(m => !store.hiddenModels.includes(m.id));
            if (available) {
                store.selectedModel = available.id;
                persistSelectedModel();
            }
        }

        applyActiveTokenLimit();
        updateSelectedModelUI();
        renderModelMatrix();
        updateTokenCount();
    } catch (e) {
        console.error('Failed to fetch models', e);
        if (btnText) btnText.textContent = 'Error loading models';
        setSelectedModelIcon('');
    }
}

export function toggleShowHiddenModels() {
    showHiddenModels = !showHiddenModels;
    renderModelMatrix();
}

export function renderModelMatrix() {
    const container = document.getElementById('model-matrix-container');
    if (!container) return;
    container.innerHTML = '';

    const showHiddenBtn = document.getElementById('show-hidden-models-btn');
    if (showHiddenBtn) {
        if (store.hiddenModels.length > 0) {
            showHiddenBtn.classList.remove('hidden');
            const labelEl = document.getElementById('show-hidden-label');
            if (labelEl) {
                labelEl.textContent = `${showHiddenModels ? 'Hide hidden' : 'Show hidden'} (${store.hiddenModels.length})`;
            }
            const iconEl = showHiddenBtn.querySelector('i');
            if (iconEl) {
                iconEl.setAttribute('data-lucide', showHiddenModels ? 'eye-off' : 'eye');
            }
        } else {
            showHiddenBtn.classList.add('hidden');
            showHiddenModels = false;
        }
    }

    const groups = {};
    store.allProviders.forEach(p => { groups[p.id] = Object.assign({}, p, { models: [] }); });
    if (!groups['other']) groups['other'] = { id: 'other', name: 'Other', models: [] };

    store.allModels.forEach(m => {
        const isHidden = store.hiddenModels.includes(m.id);
        if (isHidden && !showHiddenModels) return;
        const pid = m.provider_id || 'other';
        if (groups[pid]) groups[pid].models.push(m);
        else groups['other'].models.push(m);
    });

    Object.values(groups).forEach(group => {
        if (group.models.length === 0) return;

        const section = document.createElement('div');
        section.className = 'flex flex-col gap-4';

        const header = document.createElement('div');
        header.className = 'flex items-center gap-3 border-b border-gb-bgLight2 pb-2';

        if (group.logo && group.logo !== '') {
            header.appendChild(createProviderLogoImg(group.logo, group.name, 'lg'));
        } else {
            const icon = document.createElement('i');
            icon.setAttribute('data-lucide', 'box');
            icon.className = 'w-8 h-8 text-gb-fgDark';
            header.appendChild(icon);
        }

        const title = document.createElement('h3');
        title.className = 'text-lg font-bold text-gb-fgLightest';
        title.textContent = group.name;
        header.appendChild(title);
        section.appendChild(header);

        const grid = document.createElement('div');
        grid.className = 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3';

        group.models.forEach(m => {
            const btn = document.createElement('div');
            const isHidden = store.hiddenModels.includes(m.id);
            const isSelected = m.id === currentPickerSelection();
            let cardStyle = isSelected ? 'bg-gb-blueAccent/10 border-gb-blueAccent shadow-md hover:bg-gb-blueAccent/20' : 'bg-gb-bgDarkest border-gb-bgLight2 hover:border-gb-blueAccent hover:bg-gb-bgLight1';
            if (isHidden) {
                cardStyle += ' opacity-40 hover:opacity-80 border-dashed';
            }
            btn.className = `group flex flex-col text-left p-3 rounded-lg border transition-all duration-200 cursor-pointer ${cardStyle}`;

            btn.onclick = () => applyPickerSelection(m.id);

            const topRow = document.createElement('div');
            topRow.className = 'flex justify-between items-start gap-2 mb-2 w-full';

            const nameSpan = document.createElement('span');
            nameSpan.className = `text-sm font-bold truncate flex-1 ${isSelected ? 'text-gb-blueAccent' : 'text-gb-fgLight'}`;
            nameSpan.textContent = m.display_name || m.id;
            topRow.appendChild(nameSpan);

            const badgesDiv = document.createElement('div');
            badgesDiv.className = 'flex items-center gap-1.5 shrink-0';

            if (m.endpoint_name) {
                const epBadge = document.createElement('span');
                epBadge.className = 'text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-gb-bgLight2 text-gb-aquaAccent border border-gb-bgLight3 shrink-0 flex items-center gap-1';
                epBadge.innerHTML = `<i data-lucide="server" class="w-2.5 h-2.5"></i><span>${m.endpoint_name}</span>`;
                epBadge.title = `Hosted by ${m.endpoint_name}`;
                badgesDiv.appendChild(epBadge);
            }

            if (m.multiplier_label) {
                const multBadge = document.createElement('span');
                multBadge.className = `text-xs px-1.5 py-0.5 rounded font-mono shrink-0 ${parseFloat(m.multiplier) > 1.0 ? 'bg-gb-red/20 text-gb-redAccent border border-gb-red/30' : 'bg-gb-bgLight2 text-gb-fgDark border border-gb-bgLight3'}`;
                multBadge.textContent = m.multiplier_label;
                badgesDiv.appendChild(multBadge);
            }
            topRow.appendChild(badgesDiv);
            btn.appendChild(topRow);

            const bottomRow = document.createElement('div');
            bottomRow.className = 'flex justify-between items-center w-full mt-1';

            const idRow = document.createElement('div');
            idRow.className = 'text-xs text-gb-fgDark font-mono truncate flex-1';
            idRow.textContent = m.id;
            bottomRow.appendChild(idRow);

            // Favorites are a chat-model shortcut, so they are not offered
            // while picking a naming or examiner model.
            if (!isUtilityPickerMode()) {
                bottomRow.appendChild(createFavoriteStar(m.id));
            }

            // Per-model thinking preservation. Off unless explicitly enabled.
            const preserveOn = isPreserveEnabled(m.id);
            const preserveBtn = document.createElement('button');
            preserveBtn.className = `transition-opacity p-1 rounded hover:bg-gb-bgLight2 shrink-0 ${preserveOn ? 'text-gb-aquaAccent opacity-100' : 'text-gb-fgDark opacity-0 group-hover:opacity-100 hover:text-gb-aquaAccent'}`;
            preserveBtn.innerHTML = '<i data-lucide="brain" class="w-3.5 h-3.5"></i>';
            preserveBtn.title = preserveOn
                ? 'Thinking is replayed into context for this model (click to disable)'
                : 'Replay this model\u2019s thinking into context on later turns';
            preserveBtn.onclick = (e) => {
                e.stopPropagation();
                setPreserveEnabled(m.id, !preserveOn);
                renderModelMatrix();
            };
            // Thinking preservation is a chat-completion concept, so it is not
            // offered while picking a naming or examiner model.
            if (!isUtilityPickerMode()) {
                bottomRow.appendChild(preserveBtn);
            }

            const hideBtn = document.createElement('button');
            if (isHidden) {
                hideBtn.className = 'opacity-100 transition-opacity text-gb-aquaAccent hover:text-gb-fgLightest p-1 rounded hover:bg-gb-bgLight2 shrink-0';
                hideBtn.innerHTML = '<i data-lucide="eye" class="w-3.5 h-3.5"></i>';
                hideBtn.title = 'Unhide Model';
                hideBtn.onclick = (e) => {
                    e.stopPropagation();
                    store.hiddenModels = store.hiddenModels.filter(id => id !== m.id);
                    persistHiddenModels();
                    renderModelMatrix();
                };
            } else {
                hideBtn.className = 'opacity-0 group-hover:opacity-100 transition-opacity text-gb-fgDark hover:text-gb-redAccent p-1 rounded hover:bg-gb-bgLight2 shrink-0';
                hideBtn.innerHTML = '<i data-lucide="eye-off" class="w-3.5 h-3.5"></i>';
                hideBtn.title = 'Hide Model';
                hideBtn.onclick = (e) => {
                    e.stopPropagation();
                    store.hiddenModels.push(m.id);
                    persistHiddenModels();
                    if (store.selectedModel === m.id) {
                        const available = store.allModels.find(am => !store.hiddenModels.includes(am.id));
                        store.selectedModel = available ? available.id : '';
                        persistSelectedModel();
                        applyActiveTokenLimit();
                        updateSelectedModelUI();
                        updateTokenCount();
                    }
                    renderModelMatrix();
                };
            }
            if (!isUtilityPickerMode()) {
                bottomRow.appendChild(hideBtn);
            }
            btn.appendChild(bottomRow);

            grid.appendChild(btn);
        });

        section.appendChild(grid);
        container.appendChild(section);
    });

    renderAutoNameControls();
    renderFavoriteModels();
    lucide.createIcons();
}

/** Title, subtitle and the Copilot-cost warning, per picker mode. */
function updateModalChrome() {
    const isNaming = activePickerMode === PICKER_MODE_AUTONAME;
    const isRehab = activePickerMode === PICKER_MODE_REHAB;
    const isAdding = activePickerMode === PICKER_MODE_ADD_VARIANT;
    const titleEl = document.getElementById('model-modal-title');
    const subtitleEl = document.getElementById('model-modal-subtitle');
    const warnEl = document.getElementById('model-modal-cost-warning');

    if (titleEl) {
        if (isNaming) titleEl.textContent = 'Select Naming & Foldering Model';
        else if (isRehab) titleEl.textContent = 'Select Examiner Model';
        else if (isAdding) titleEl.textContent = 'Add Response From Model';
        else titleEl.textContent = 'Select AI Model';
    }
    if (subtitleEl) {
        if (isNaming) subtitleEl.textContent = 'Used by Auto Name and Auto Folder';
        else if (isRehab) subtitleEl.textContent = 'Conducts Rehab exams and grades your answers';
        else if (isAdding) subtitleEl.textContent = 'Generates another reply for this turn, beside the existing ones';
        else subtitleEl.textContent = 'Used for chat completions';
    }
    if (warnEl) {
        const showWarn = (isNaming && isCopilotNamingModel(store.autoNameModel))
            || (isRehab && isMeteredRehabModel(store.rehabModel));
        warnEl.classList.toggle('hidden', !showWarn);
        const warnText = warnEl.querySelector('span');
        if (warnText) {
            warnText.textContent = isRehab
                ? 'Metered model: generating and grading Rehab exams consumes upstream credits.'
                : 'Metered model: each Auto Name run consumes upstream credits per chat.';
        }
    }
}

/** Writes the picked model to whichever target the modal was opened for. */
function applyPickerSelection(modelId) {
    if (!modelId || typeof modelId !== 'string') return;

    if (activePickerMode === PICKER_MODE_ADD_VARIANT) {
        // Captured before closing, which clears the options. The chat model
        // selection is deliberately left alone.
        const onSelect = (pickerOptions && typeof pickerOptions.onSelect === 'function') ? pickerOptions.onSelect : null;
        closeModelModal();
        if (!onSelect) return;
        try {
            onSelect(modelId);
        } catch (e) {
            console.error('Add-response callback failed', e);
        }
        return;
    }

    if (activePickerMode === PICKER_MODE_REHAB) {
        const onSelect = (pickerOptions && typeof pickerOptions.onSelect === 'function') ? pickerOptions.onSelect : null;
        store.rehabModel = modelId;
        persistRehabModel();
        renderModelMatrix();
        closeModelModal();
        if (onSelect) {
            try {
                onSelect(modelId);
            } catch (e) {
                console.error('Rehab model callback failed', e);
            }
        }
        return;
    }

    if (activePickerMode === PICKER_MODE_AUTONAME) {
        store.autoNameModel = modelId;
        persistAutoNameModel();
        renderModelMatrix();
        closeModelModal();
        return;
    }

    selectChatModel(modelId);
    closeModelModal();
}

/**
 * `options` is read in addVariant and rehab modes: `{ selectedId, onSelect }`,
 * where onSelect receives the picked model id after the modal has closed.
 */
export function openModelModal(mode, options) {
    let nextMode = PICKER_MODE_CHAT;
    if (mode === PICKER_MODE_AUTONAME) nextMode = PICKER_MODE_AUTONAME;
    else if (mode === PICKER_MODE_REHAB) nextMode = PICKER_MODE_REHAB;
    else if (mode === PICKER_MODE_ADD_VARIANT) nextMode = PICKER_MODE_ADD_VARIANT;

    // Changing the chat model mid-generation breaks the in-flight request;
    // changing the naming model mid-run breaks the naming loop instead.
    if (nextMode === PICKER_MODE_AUTONAME) {
        if (store.isAutoNaming) {
            alert('A naming run is already in progress. Please wait for it to finish.');
            return;
        }
    } else if (nextMode !== PICKER_MODE_REHAB && store.isProcessing) {
        alert('Please stop the current generation before changing models.');
        return;
    }

    activePickerMode = nextMode;
    const acceptsOptions = nextMode === PICKER_MODE_ADD_VARIANT || nextMode === PICKER_MODE_REHAB;
    pickerOptions = (acceptsOptions && options && typeof options === 'object') ? options : null;

    const modal = document.getElementById('model-modal');
    const box = document.getElementById('model-modal-box');
    if (!modal || !box) return;
    modal.classList.remove('opacity-0', 'pointer-events-none');
    box.classList.remove('translate-y-8');
    box.classList.add('translate-y-0');
    updateModalChrome();
    renderModelMatrix();
}

export function isModelModalOpen() {
    const modal = document.getElementById('model-modal');
    return Boolean(modal && !modal.classList.contains('pointer-events-none'));
}

export function closeModelModal() {
    activePickerMode = PICKER_MODE_CHAT;
    pickerOptions = null;
    showHiddenModels = false;
    const modal = document.getElementById('model-modal');
    const box = document.getElementById('model-modal-box');
    if (!modal || !box) return;
    modal.classList.add('opacity-0', 'pointer-events-none');
    box.classList.remove('translate-y-0');
    box.classList.add('translate-y-8');
}


