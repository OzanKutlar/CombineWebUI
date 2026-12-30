/**
 * Client controller for Agentic Mode: manages the server-side enable switch,
 * connected combineCopy --agent instances, inline SELECT/EXECUTION routing
 * buttons, and task result ingestion back into the composer.
 */
import { AGENT_STATE_EVENT, AGENT_TASK_EVENT, STORAGE_KEY_AGENT_AUTOSEND } from './config.js';
import { stageOrAppendContext } from './composerView.js';
import { clearStaged } from './composer.js';
import { handleSend, renderChat } from './chat.js';
import { isConversationProcessing } from './activeRuns.js';
import { getActiveConversation, findSubChat, saveConversationToBackend, store } from './storage.js';
import { createNewChat, createSubChat, switchToConversation } from './sidebar.js';

const state = {
    enabled: false,
    agents: [],
    autoSendSelect: loadAutoSendPref(),
    tasksById: new Map(),
    taskIdByCardKey: new Map(),
    cardTypeByTaskId: new Map(),
    handledSelectTasks: new Set(),
    handledBootstrapTasks: new Set(),
    handledTaskPromptTasks: new Set(),
    subChatIdByTaskId: new Map(),
    taskIdBySubChatId: new Map(),
    bootstrapTaskId: null,
    selectedBootstrapAgentId: '',
    bootstrapOptions: {
        cli: false,
        xml: null,
        function_map: false,
        prune: false,
        diff: false,
        divide: false,
    },
};

let activePickerCleanup = null;

function loadAutoSendPref() {
    try {
        return localStorage.getItem(STORAGE_KEY_AGENT_AUTOSEND) === 'true';
    } catch (e) {
        return false;
    }
}

function saveAutoSendPref(enabled) {
    state.autoSendSelect = Boolean(enabled);
    try {
        localStorage.setItem(STORAGE_KEY_AGENT_AUTOSEND, state.autoSendSelect ? 'true' : 'false');
    } catch (e) {
        console.warn('Could not persist auto-send agent preference', e);
    }
}

function el(id) {
    return document.getElementById(id);
}

function refreshIcons(root) {
    try {
        if (root) lucide.createIcons({ root });
        else lucide.createIcons();
    } catch (e) {
        console.warn('Failed to render agent icons', e);
    }
}

function closePicker() {
    if (activePickerCleanup) {
        activePickerCleanup();
        activePickerCleanup = null;
    }
}

export function isAgentModeEnabled() {
    return state.enabled === true;
}

export function getConnectedAgents() {
    return state.agents.slice();
}

export function isAgentModalOpen() {
    const modal = el('agent-modal');
    return Boolean(modal) && !modal.classList.contains('opacity-0');
}

export function openAgentModal() {
    const modal = el('agent-modal');
    const box = el('agent-modal-box');
    if (!modal || !box) return;
    modal.classList.remove('opacity-0', 'pointer-events-none');
    box.classList.remove('translate-y-8');
    box.classList.add('translate-y-0');
    renderAgentModal();
    fetchAgentState().catch(e => console.warn('Failed to refresh agent state', e));
}

export function closeAgentModal() {
    const modal = el('agent-modal');
    const box = el('agent-modal-box');
    if (!modal || !box) return;
    modal.classList.add('opacity-0', 'pointer-events-none');
    box.classList.remove('translate-y-0');
    box.classList.add('translate-y-8');
}

function renderHeaderIndicator() {
    const dot = el('agent-mode-dot');
    const badge = el('agent-count-badge');
    const btn = el('agent-mode-btn');
    const count = state.agents.length;

    if (dot) {
        dot.classList.toggle('agent-dot-on', state.enabled);
        dot.classList.toggle('agent-dot-off', !state.enabled);
    }
    if (badge) {
        badge.textContent = String(count);
        badge.classList.toggle('hidden', !state.enabled || count === 0);
    }
    if (btn) {
        if (!state.enabled) {
            btn.title = 'Agentic Mode is closed (click to enable)';
        } else {
            btn.title = count > 0
                ? `Agentic Mode on · ${count} repo agent${count === 1 ? '' : 's'} connected`
                : 'Agentic Mode on · waiting for combineCopy --agent';
        }
    }
}

function buildAgentRow(agent) {
    const row = document.createElement('div');
    row.className = 'agent-modal-card';

    const left = document.createElement('div');
    left.className = 'flex flex-col gap-1 min-w-0 flex-1';

    const titleRow = document.createElement('div');
    titleRow.className = 'flex items-center gap-2 flex-wrap';

    const name = document.createElement('span');
    name.className = 'text-sm font-bold text-gb-fgLightest truncate';
    name.textContent = agent.repo_name || 'workspace';
    titleRow.appendChild(name);

    const modeBadge = document.createElement('span');
    modeBadge.className = 'prune-badge prune-badge-ext uppercase';
    modeBadge.textContent = agent.apply_ui || 'tui';
    titleRow.appendChild(modeBadge);

    const statusBadge = document.createElement('span');
    const isBusy = agent.status === 'busy';
    statusBadge.className = 'prune-badge ' + (isBusy ? 'prune-badge-pending' : 'prune-badge-repo');
    statusBadge.textContent = isBusy ? 'busy' : 'idle';
    titleRow.appendChild(statusBadge);

    if (agent.branch) {
        const branch = document.createElement('span');
        branch.className = 'text-[11px] font-mono text-gb-fgDark';
        branch.textContent = agent.commit ? `${agent.branch} @ ${agent.commit}` : agent.branch;
        titleRow.appendChild(branch);
    }

    const path = document.createElement('span');
    path.className = 'text-[11px] font-mono text-gb-fgDark truncate';
    path.textContent = agent.root_dir || '';
    path.title = agent.root_dir || '';

    left.append(titleRow, path);

    const actions = document.createElement('div');
    actions.className = 'flex items-center gap-2 shrink-0';

    const treeBtn = document.createElement('button');
    treeBtn.type = 'button';
    treeBtn.className = 'ctx-action-btn shrink-0';
    treeBtn.title = 'Fetch file tree & system prompt into a chat';
    treeBtn.innerHTML = '<i data-lucide="folder-tree"></i><span>Fetch Tree</span>';
    treeBtn.onclick = () => {
        const active = getActiveConversation();
        const needsNewChat = Boolean(active && Array.isArray(active.messages) && active.messages.length > 0);
        closeAgentModal();
        requestRepoBootstrap(agent, null, { newChat: needsNewChat })
            .catch(e => console.error('Failed to fetch file tree', e));
    };

    const disconnect = document.createElement('button');
    disconnect.type = 'button';
    disconnect.className = 'ctx-action-btn ctx-action-danger shrink-0';
    disconnect.title = 'Disconnect this agent';
    disconnect.innerHTML = '<i data-lucide="unplug"></i><span>Disconnect</span>';
    disconnect.onclick = () => disconnectAgent(agent.id);

    actions.append(treeBtn, disconnect);
    row.append(left, actions);
    return row;
}

function renderAgentModal() {
    const toggle = el('agent-mode-toggle');
    const autoSend = el('agent-autosend-toggle');
    const subtitle = el('agent-modal-subtitle');
    const countEl = el('agent-modal-count');
    const list = el('agent-list');

    if (toggle) toggle.checked = state.enabled;
    if (autoSend) autoSend.checked = state.autoSendSelect;
    if (subtitle) {
        subtitle.textContent = state.enabled
            ? 'Open · accepting combineCopy --agent connections'
            : 'Closed by default · allow combineCopy --agent to connect';
    }
    const count = state.agents.length;
    if (countEl) countEl.textContent = `${count} connected`;
    if (!list) return;

    list.innerHTML = '';
    if (count === 0) {
        const empty = document.createElement('div');
        empty.className = 'p-4 rounded-lg border border-dashed border-gb-bgLight2 text-xs text-gb-fgDark text-center leading-relaxed';
        empty.textContent = state.enabled
            ? 'No agents connected yet. Run combineCopy --agent inside a repository to register it here.'
            : 'Agentic Mode is closed. Enable the toggle above, then run combineCopy --agent inside a repository.';
        list.appendChild(empty);
        return;
    }
    state.agents.forEach(agent => list.appendChild(buildAgentRow(agent)));
    refreshIcons(list);
}

function applyState(nextEnabled, nextAgents) {
    state.enabled = Boolean(nextEnabled);
    state.agents = Array.isArray(nextAgents) ? nextAgents : [];
    renderHeaderIndicator();
    if (isAgentModalOpen()) renderAgentModal();
    window.dispatchEvent(new CustomEvent(AGENT_STATE_EVENT, {
        detail: { enabled: state.enabled, agents: state.agents }
    }));
}

export async function fetchAgentState() {
    const res = await fetch('/v1/agents');
    if (!res.ok) return;
    const data = await res.json();
    applyState(Boolean(data && data.enabled), data && data.agents);
}

async function setAgentModeEnabled(enabled) {
    const res = await fetch('/v1/agents/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: Boolean(enabled) })
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    applyState(Boolean(data && data.enabled), data && data.agents);
}

async function disconnectAgent(agentId) {
    try {
        await fetch(`/v1/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' });
        await fetchAgentState();
    } catch (e) {
        console.error('Failed to disconnect agent', e);
    }
}

export function handleAgentStateUpdate(data) {
    if (!data || typeof data !== 'object') return;
    applyState(Boolean(data.enabled), data.agents);
}

function focusPromptInput() {
    const input = el('prompt-input');
    if (input) input.focus();
}

function handleCompletedSelectTask(task) {
    if (!task || task.type !== 'select' || task.status !== 'completed') return;
    if (state.handledSelectTasks.has(task.id)) return;
    state.handledSelectTasks.add(task.id);

    const content = typeof task.content === 'string' ? task.content : '';
    if (!content.trim()) return;
    const res = stageOrAppendContext(content);
    if (res.ok && state.autoSendSelect && !isConversationProcessing(store.activeConvId)) {
        handleSend().catch(e => console.error('Auto-send after SELECT failed', e));
    }
}

function handleCompletedBootstrapTask(task) {
    if (!task || task.type !== 'bootstrap' || task.status !== 'completed') return;
    if (state.handledBootstrapTasks.has(task.id)) return;
    state.handledBootstrapTasks.add(task.id);

    const content = typeof task.content === 'string' ? task.content : '';
    if (!content.trim()) return;
    const res = stageOrAppendContext(content);
    if (res.ok) focusPromptInput();
}

/**
 * Stages a completed sub-chat context into the composer. Clears any prior
 * staged payload so the sub-chat starts with only its own prompt and files.
 */
export function applyPendingSubChatContext(subChat) {
    if (!subChat || typeof subChat.pendingContext !== 'string' || !subChat.pendingContext.trim()) return false;
    const content = subChat.pendingContext;
    const fallbackPrompt = (subChat.taskMeta && typeof subChat.taskMeta.sub_prompt === 'string')
        ? subChat.taskMeta.sub_prompt
        : '';
    clearStaged();
    const input = el('prompt-input');
    if (input) input.value = '';
    const res = stageOrAppendContext(content);
    if (input && !input.value.trim() && fallbackPrompt) {
        input.value = fallbackPrompt;
        input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    subChat.pendingContext = '';
    subChat.subChatState = res.ok ? 'ready' : 'no-agent';
    saveConversationToBackend(subChat);
    focusPromptInput();
    return res.ok;
}

function handleTaskPromptUpdate(task) {
    if (!task || task.type !== 'task_prompt') return;
    const subChatId = state.subChatIdByTaskId.get(task.id);
    if (!subChatId) return;
    const subChat = store.conversations.find(c => c.id === subChatId);
    if (!subChat) return;

    if (task.status === 'completed') {
        if (state.handledTaskPromptTasks.has(task.id)) return;
        state.handledTaskPromptTasks.add(task.id);
        const content = typeof task.content === 'string' ? task.content : '';
        if (!content.trim()) {
            subChat.subChatState = 'error';
            subChat.subChatError = 'Agent returned an empty sub-task prompt.';
            saveConversationToBackend(subChat);
            if (store.activeConvId === subChat.id) renderChat(true);
            return;
        }
        subChat.pendingContext = content;
        subChat.subChatError = '';
        subChat.subChatFilesCount = (task.summary && typeof task.summary.files_count === 'number')
            ? task.summary.files_count
            : null;
        subChat.subChatState = 'ready';
        if (store.activeConvId === subChat.id) {
            applyPendingSubChatContext(subChat);
            renderChat(true);
        } else {
            saveConversationToBackend(subChat);
        }
        return;
    }

    if (task.status === 'error' || task.status === 'cancelled') {
        subChat.subChatState = 'error';
        subChat.subChatError = task.error || task.message || 'Agent failed to prepare sub-chat files.';
        saveConversationToBackend(subChat);
        if (store.activeConvId === subChat.id) renderChat(true);
    }
}

export function handleAgentTaskUpdate(task) {
    if (!task || typeof task !== 'object' || !task.id) return;
    state.tasksById.set(task.id, task);
    if (task.type === 'select' && task.status === 'completed') {
        handleCompletedSelectTask(task);
    } else if (task.type === 'bootstrap' && task.status === 'completed') {
        handleCompletedBootstrapTask(task);
    } else if (task.type === 'task_prompt') {
        handleTaskPromptUpdate(task);
    }
    window.dispatchEvent(new CustomEvent(AGENT_TASK_EVENT, { detail: task }));
}

function resolveAgentTarget(repoName) {
    if (!state.enabled || state.agents.length === 0) {
        return { agent: null, candidates: [] };
    }
    const cleanRepo = typeof repoName === 'string' ? repoName.trim().toLowerCase() : '';
    if (cleanRepo) {
        const matches = state.agents.filter(a => String(a.repo_name || '').trim().toLowerCase() === cleanRepo);
        if (matches.length === 1) return { agent: matches[0], candidates: matches };
        if (matches.length > 1) return { agent: null, candidates: matches };
        return { agent: null, candidates: [] };
    }
    if (state.agents.length === 1) {
        return { agent: state.agents[0], candidates: state.agents };
    }
    return { agent: null, candidates: state.agents.slice() };
}

async function dispatchTask(agent, type, payload, raw, cardKey) {
    const res = await fetch(`/v1/agents/${encodeURIComponent(agent.id)}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, payload, raw, options: { repo_name: agent.repo_name } })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.message || `HTTP ${res.status}`);
    }
    if (data.task && data.task.id) {
        state.tasksById.set(data.task.id, data.task);
        if (cardKey) {
            state.taskIdByCardKey.set(cardKey, data.task.id);
            state.cardTypeByTaskId.set(data.task.id, type);
        }
        window.dispatchEvent(new CustomEvent(AGENT_TASK_EVENT, { detail: data.task }));
    }
}

function describeTaskButton(task, idleLabel, idleIcon) {
    if (!task) {
        return { label: idleLabel, icon: idleIcon, cls: '', disabled: false, title: '' };
    }
    if (task.status === 'pending' || task.status === 'running') {
        const verb = task.type === 'select' ? 'Fetching...' : (task.status === 'running' ? 'In combineCopy...' : 'Queued...');
        return { label: verb, icon: 'loader-2', cls: ' agent-card-btn-busy', disabled: true, title: 'Waiting for agent response' };
    }
    if (task.status === 'completed') {
        if (task.type === 'select') {
            const count = task.summary && typeof task.summary.files_count === 'number' ? task.summary.files_count : null;
            const label = count !== null ? `Added ${count} file${count === 1 ? '' : 's'}` : 'Added to composer';
            return { label, icon: 'check', cls: ' agent-card-btn-ok', disabled: false, title: 'Click to fetch again' };
        }
        const msg = task.message || 'Done';
        return { label: msg.length > 26 ? 'Applied' : msg, icon: 'check', cls: ' agent-card-btn-ok', disabled: false, title: msg };
    }
    if (task.status === 'cancelled') {
        return { label: 'Cancelled', icon: 'slash', cls: ' agent-card-btn-warn', disabled: false, title: task.message || 'Cancelled in combineCopy' };
    }
    return { label: 'Failed (retry)', icon: 'alert-triangle', cls: ' agent-card-btn-error', disabled: false, title: task.error || 'Agent task failed' };
}

function openRepoPicker(anchor, candidates, onPick) {
    closePicker();
    const menu = document.createElement('div');
    menu.className = 'agent-picker-menu';
    candidates.forEach(agent => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'popup-menu-item';
        item.textContent = `${agent.repo_name} (${agent.apply_ui || 'tui'})`;
        item.title = agent.root_dir || '';
        item.onclick = (e) => {
            e.stopPropagation();
            closePicker();
            onPick(agent);
        };
        menu.appendChild(item);
    });
    const host = anchor.parentElement;
    if (!host) return;
    host.style.position = 'relative';
    host.appendChild(menu);

    const onDocClick = () => closePicker();
    setTimeout(() => document.addEventListener('click', onDocClick, { once: true }), 0);
    activePickerCleanup = () => {
        menu.remove();
        document.removeEventListener('click', onDocClick);
    };
}

function buildAgentCardButton({ type, repoName, payload, raw, cardKey, idleIcon }) {
    const target = resolveAgentTarget(repoName);
    if (!target.agent && target.candidates.length === 0) return null;

    const btn = document.createElement('button');
    btn.type = 'button';
    const idleLabel = target.agent
        ? (type === 'select' ? `Fetch · ${target.agent.repo_name}` : `Send · ${target.agent.repo_name}`)
        : (type === 'select' ? 'Fetch via Agent' : 'Send to Agent');

    const paint = () => {
        const taskId = cardKey ? state.taskIdByCardKey.get(cardKey) : null;
        const task = taskId ? state.tasksById.get(taskId) : null;
        const desc = describeTaskButton(task, idleLabel, idleIcon);
        btn.className = 'agent-card-btn' + desc.cls;
        btn.disabled = desc.disabled;
        btn.title = desc.title || (target.agent
            ? `${type === 'select' ? 'Fetch files from' : 'Send edits to'} ${target.agent.repo_name} (${target.agent.root_dir})`
            : 'Choose which connected repo agent should handle this payload');
        const spin = desc.icon === 'loader-2' ? ' animate-spin' : '';
        btn.innerHTML = `<i data-lucide="${desc.icon}" class="w-3.5 h-3.5${spin}"></i><span></span>`;
        btn.querySelector('span').textContent = desc.label;
        refreshIcons(btn);
    };

    const sendTo = (agent) => {
        btn.disabled = true;
        dispatchTask(agent, type, payload, raw, cardKey)
            .catch(err => {
                console.error('Failed to route payload to agent', err);
                btn.disabled = false;
                btn.className = 'agent-card-btn agent-card-btn-error';
                btn.title = err.message || 'Failed to reach agent';
                btn.innerHTML = '<i data-lucide="alert-triangle" class="w-3.5 h-3.5"></i><span>Error</span>';
                refreshIcons(btn);
            });
    };

    btn.onclick = (e) => {
        e.stopPropagation();
        if (target.agent) {
            sendTo(target.agent);
            return;
        }
        openRepoPicker(btn, target.candidates, sendTo);
    };

    const onTaskEvent = (ev) => {
        if (!btn.isConnected) {
            window.removeEventListener(AGENT_TASK_EVENT, onTaskEvent);
            return;
        }
        const task = ev.detail;
        const tracked = cardKey ? state.taskIdByCardKey.get(cardKey) : null;
        if (task && task.id === tracked) paint();
    };
    window.addEventListener(AGENT_TASK_EVENT, onTaskEvent);

    paint();
    return btn;
}

export function buildSelectAgentButton(item, rawBlock, cardKey) {
    if (!state.enabled || state.agents.length === 0) return null;
    const repoName = item && typeof item.repository === 'string' ? item.repository : '';
    const payload = {
        phase: 'SELECT',
        repository: repoName,
        files: Array.isArray(item && item.files) ? item.files : [],
        functions: Array.isArray(item && item.functions) ? item.functions : [],
        search: Array.isArray(item && item.search) ? item.search : []
    };
    return buildAgentCardButton({
        type: 'select',
        repoName,
        payload,
        raw: rawBlock || '',
        cardKey,
        idleIcon: 'folder-down'
    });
}

export function buildExecutionAgentButton(info, rawBlock, cardKey) {
    if (!state.enabled || state.agents.length === 0) return null;
    const repoName = info && typeof info.repository === 'string' ? info.repository : '';
    return buildAgentCardButton({
        type: 'apply',
        repoName,
        payload: { phase: 'EXECUTION', repository: repoName },
        raw: rawBlock || '',
        cardKey,
        idleIcon: 'send'
    });
}

function resolveBootstrapAgent() {
    if (state.agents.length === 0) return null;
    const match = state.agents.find(a => a.id === state.selectedBootstrapAgentId);
    if (match) return match;
    state.selectedBootstrapAgentId = state.agents[0].id;
    return state.agents[0];
}

function effectiveBootstrapOptions(agent, override) {
    const base = override && typeof override === 'object' ? override : state.bootstrapOptions;
    return {
        cli: Boolean(base.cli),
        xml: typeof base.xml === 'boolean' ? base.xml : Boolean(agent && agent.xml_mode),
        function_map: Boolean(base.function_map),
        prune: Boolean(base.prune),
        diff: Boolean(base.diff),
        divide: Boolean(base.divide),
    };
}

export function getSubChatStatus(subChat) {
    if (!subChat) return 'none';
    const taskId = state.taskIdBySubChatId.get(subChat.id);
    const task = taskId ? state.tasksById.get(taskId) : null;
    if (task && (task.status === 'pending' || task.status === 'running')) return 'loading';
    return subChat.subChatState || 'idle';
}

async function dispatchSubChatTaskPrompt(agent, subChat) {
    if (!agent || !agent.id || !subChat || !subChat.taskMeta) return;
    const opts = effectiveBootstrapOptions(agent, null);
    opts.divide = false;
    subChat.subChatState = 'loading';
    subChat.subChatError = '';
    saveConversationToBackend(subChat);
    if (store.activeConvId === subChat.id) renderChat(true);

    try {
        const res = await fetch(`/v1/agents/${encodeURIComponent(agent.id)}/tasks`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: 'task_prompt',
                payload: {
                    task_name: subChat.taskMeta.task_name || subChat.title,
                    sub_prompt: subChat.taskMeta.sub_prompt || '',
                    files: Array.isArray(subChat.taskMeta.files) ? subChat.taskMeta.files : [],
                    functions: Array.isArray(subChat.taskMeta.functions) ? subChat.taskMeta.functions : [],
                    repository: subChat.taskMeta.repository || agent.repo_name || ''
                },
                raw: '',
                options: opts
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(data.message || `HTTP ${res.status}`);
        }
        if (data.task && data.task.id) {
            state.tasksById.set(data.task.id, data.task);
            state.subChatIdByTaskId.set(data.task.id, subChat.id);
            state.taskIdBySubChatId.set(subChat.id, data.task.id);
            window.dispatchEvent(new CustomEvent(AGENT_TASK_EVENT, { detail: data.task }));
        }
    } catch (err) {
        console.error('Failed to dispatch task_prompt to agent', err);
        subChat.subChatState = 'error';
        subChat.subChatError = (err && err.message) ? err.message : 'Failed to reach agent.';
        saveConversationToBackend(subChat);
        if (store.activeConvId === subChat.id) renderChat(true);
    }
}

export function retrySubChatFetch(subChat) {
    if (!subChat || !subChat.taskMeta) return;
    const repoName = subChat.taskMeta.repository || '';
    const target = resolveAgentTarget(repoName);
    const agent = target.agent || (target.candidates.length > 0 ? target.candidates[0] : null);
    if (!agent) {
        subChat.subChatState = 'no-agent';
        subChat.subChatError = '';
        const input = el('prompt-input');
        if (input && !input.value.trim() && subChat.taskMeta.sub_prompt) {
            input.value = subChat.taskMeta.sub_prompt;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        saveConversationToBackend(subChat);
        if (store.activeConvId === subChat.id) renderChat(true);
        return;
    }
    dispatchSubChatTaskPrompt(agent, subChat);
}

export function openOrCreateTaskSubChat({ parentConv, task, taskKey, megaTaskName, repoName, anchorEl }) {
    if (!parentConv || !task || !taskKey) return;
    const existing = findSubChat(parentConv.id, taskKey);
    if (existing) {
        switchToConversation(existing.id);
        return;
    }

    const launch = (agent) => {
        const subChat = createSubChat(parentConv, task, taskKey, megaTaskName, repoName || (agent && agent.repo_name) || '');
        if (!subChat) return;
        if (agent) {
            dispatchSubChatTaskPrompt(agent, subChat);
            return;
        }
        subChat.subChatState = 'no-agent';
        saveConversationToBackend(subChat);
        const input = el('prompt-input');
        if (input && task.sub_prompt) {
            clearStaged();
            input.value = task.sub_prompt;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
        }
        renderChat(true);
    };

    const target = resolveAgentTarget(repoName || '');
    if (target.agent) {
        launch(target.agent);
    } else if (target.candidates.length > 1 && anchorEl) {
        openRepoPicker(anchorEl, target.candidates, launch);
    } else {
        launch(target.candidates[0] || null);
    }
}

export async function requestRepoBootstrap(agent, options, cfg) {
    if (!agent || !agent.id) return;
    if (cfg && cfg.newChat) createNewChat();
    const opts = effectiveBootstrapOptions(agent, options);
    const res = await fetch(`/v1/agents/${encodeURIComponent(agent.id)}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'bootstrap', payload: opts, raw: '', options: opts })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.message || `HTTP ${res.status}`);
    }
    if (data.task && data.task.id) {
        state.bootstrapTaskId = data.task.id;
        state.tasksById.set(data.task.id, data.task);
        window.dispatchEvent(new CustomEvent(AGENT_TASK_EVENT, { detail: data.task }));
    }
}

function buildBootstrapChip(label, title, active, onToggle) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'repo-gen-opt' + (active ? ' repo-gen-opt-active' : '');
    btn.title = title;
    btn.textContent = label;
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.onclick = () => onToggle(!active);
    return btn;
}

function paintBootstrapStatus(statusEl, fetchBtn) {
    const task = state.bootstrapTaskId ? state.tasksById.get(state.bootstrapTaskId) : null;
    if (!task) {
        statusEl.textContent = '';
        statusEl.className = 'text-xs font-mono text-gb-fgDark hidden';
        fetchBtn.disabled = false;
        fetchBtn.innerHTML = '<i data-lucide="folder-tree" class="w-4 h-4"></i><span>Fetch File Tree</span>';
        return;
    }
    if (task.status === 'pending' || task.status === 'running') {
        statusEl.textContent = task.status === 'running' ? `Scanning ${task.repo_name}...` : `Waiting for ${task.repo_name}...`;
        statusEl.className = 'text-xs font-mono text-gb-aquaAccent';
        fetchBtn.disabled = true;
        fetchBtn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i><span>Fetching...</span>';
        return;
    }
    fetchBtn.disabled = false;
    fetchBtn.innerHTML = '<i data-lucide="folder-tree" class="w-4 h-4"></i><span>Fetch File Tree</span>';
    if (task.status === 'completed') {
        const count = task.summary && typeof task.summary.files_count === 'number' ? task.summary.files_count : null;
        statusEl.textContent = count !== null
            ? `Loaded ${task.repo_name} (${count.toLocaleString()} files) · type your request below`
            : `Loaded ${task.repo_name} · type your request below`;
        statusEl.className = 'text-xs font-mono text-gb-greenAccent';
    } else {
        statusEl.textContent = task.error || task.message || 'Failed to fetch file tree';
        statusEl.className = 'text-xs font-mono text-gb-redAccent';
    }
}

/**
 * Compact card shown inside an empty chat when Agentic Mode has at least one
 * connected repo agent. Fetches the AST map and system prompt into the composer.
 */
export function createRepoChatGeneratorElement() {
    if (!state.enabled || state.agents.length === 0) return null;
    const selected = resolveBootstrapAgent();
    if (!selected) return null;

    const card = document.createElement('div');
    card.className = 'repo-gen-card';

    const head = document.createElement('div');
    head.className = 'flex items-center gap-2 text-sm font-bold text-gb-fgLightest';
    head.innerHTML = '<i data-lucide="folder-git-2" class="w-4 h-4 text-gb-greenAccent"></i><span>Start from Repo</span>';

    const desc = document.createElement('p');
    desc.className = 'text-xs text-gb-fgDark leading-relaxed';
    desc.textContent = 'Select a connected repository and fetch its AST map + system instructions into the composer.';

    const row = document.createElement('div');
    row.className = 'flex flex-col sm:flex-row gap-2';

    const select = document.createElement('select');
    select.className = 'form-input font-mono text-xs flex-1 min-w-0';
    select.setAttribute('aria-label', 'Select connected repository');
    state.agents.forEach(agent => {
        const opt = document.createElement('option');
        opt.value = agent.id;
        const branch = agent.branch ? ` (${agent.branch})` : '';
        opt.textContent = `${agent.repo_name}${branch}`;
        opt.selected = agent.id === selected.id;
        select.appendChild(opt);
    });
    select.onchange = () => {
        state.selectedBootstrapAgentId = select.value;
        renderOpts();
    };

    const fetchBtn = document.createElement('button');
    fetchBtn.type = 'button';
    fetchBtn.className = 'repo-gen-fetch-btn';
    fetchBtn.innerHTML = '<i data-lucide="folder-tree" class="w-4 h-4"></i><span>Fetch File Tree</span>';

    row.append(select, fetchBtn);

    const optsRow = document.createElement('div');
    optsRow.className = 'flex flex-wrap items-center gap-1.5';

    const renderOpts = () => {
        const current = resolveBootstrapAgent();
        const eff = effectiveBootstrapOptions(current, null);
        optsRow.innerHTML = '';
        const defs = [
            { key: 'cli', label: 'CLI Mode', title: 'Allow the AI to emit CLI command actions', val: eff.cli },
            { key: 'xml', label: 'XML', title: 'Request XML payloads instead of JSON', val: eff.xml },
            { key: 'function_map', label: 'Function Map', title: 'Include AST function/class signatures (slower on large repos)', val: eff.function_map },
            { key: 'prune', label: 'Prune', title: 'Include context pruning instructions', val: eff.prune },
            { key: 'diff', label: 'Git/TFS Diff', title: 'Include current uncommitted diff', val: eff.diff },
            { key: 'divide', label: 'Divide Tasks', title: 'Plan and split a large request into a TASK payload for Sub-Chats', val: eff.divide },
        ];
        defs.forEach(def => {
            optsRow.appendChild(buildBootstrapChip(def.label, def.title, def.val, (next) => {
                state.bootstrapOptions[def.key] = next;
                renderOpts();
            }));
        });
    };
    renderOpts();

    const statusEl = document.createElement('div');
    statusEl.className = 'text-xs font-mono text-gb-fgDark hidden';

    const syncStatus = () => {
        paintBootstrapStatus(statusEl, fetchBtn);
        refreshIcons(card);
    };

    fetchBtn.onclick = () => {
        const current = resolveBootstrapAgent();
        if (!current) return;
        fetchBtn.disabled = true;
        requestRepoBootstrap(current, null, { newChat: false }).catch(err => {
            console.error('Failed to fetch file tree', err);
            statusEl.textContent = err.message || 'Failed to fetch file tree';
            statusEl.className = 'text-xs font-mono text-gb-redAccent';
            fetchBtn.disabled = false;
            fetchBtn.innerHTML = '<i data-lucide="folder-tree" class="w-4 h-4"></i><span>Fetch File Tree</span>';
            refreshIcons(card);
        });
    };

    const onTaskEvent = (ev) => {
        if (!card.isConnected) {
            window.removeEventListener(AGENT_TASK_EVENT, onTaskEvent);
            return;
        }
        if (ev.detail && ev.detail.id === state.bootstrapTaskId) syncStatus();
    };
    window.addEventListener(AGENT_TASK_EVENT, onTaskEvent);

    card.append(head, desc, row, optsRow, statusEl);
    syncStatus();
    return card;
}

export function initAgentMode() {
    const openBtn = el('agent-mode-btn');
    if (openBtn) openBtn.addEventListener('click', openAgentModal);

    const closeBtn = el('close-agent-modal-btn');
    if (closeBtn) closeBtn.addEventListener('click', closeAgentModal);

    const doneBtn = el('agent-modal-done-btn');
    if (doneBtn) doneBtn.addEventListener('click', closeAgentModal);

    const modal = el('agent-modal');
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeAgentModal();
        });
    }

    const toggle = el('agent-mode-toggle');
    if (toggle) {
        toggle.addEventListener('change', async () => {
            toggle.disabled = true;
            try {
                await setAgentModeEnabled(toggle.checked);
            } catch (e) {
                console.error('Failed to update Agentic Mode', e);
                toggle.checked = state.enabled;
            } finally {
                toggle.disabled = false;
            }
        });
    }

    const autoSend = el('agent-autosend-toggle');
    if (autoSend) {
        autoSend.checked = state.autoSendSelect;
        autoSend.addEventListener('change', () => saveAutoSendPref(autoSend.checked));
    }

    renderHeaderIndicator();
    fetchAgentState().catch(e => console.warn('Could not load initial agent state', e));
}
