/**
 * Client controller for Agentic Mode: manages server-side agent settings,
 * concurrent combineCopy --agent (--multi-work) instances, branch worktree
 * orchestration, auto-fetch/auto-send SELECT handling, and safe auto apply.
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
    autoApplyCommit: false,
    autoFetch: false,
    agents: [],
    autoSendSelect: loadAutoSendPref(),
    tasksById: new Map(),
    taskIdByCardKey: new Map(),
    cardTypeByTaskId: new Map(),
    convIdByTaskId: new Map(),
    handledSelectTasks: new Set(),
    autoFetchedSelectKeys: new Set(),
    handledBootstrapTasks: new Set(),
    handledBranchWorkTasks: new Set(),
    handledTaskPromptTasks: new Set(),
    subChatIdByTaskId: new Map(),
    taskIdBySubChatId: new Map(),
    bootstrapTaskId: null,
    selectedBootstrapAgentId: '',
    selectedBootstrapBranch: '',
    bootstrapNewBranchMode: false,
    bootstrapNewBranchName: '',
    bootstrapOptions: {
        cli: false,
        xml: null,
        function_map: false,
        prune: false,
        diff: false,
        divide: false,
        multi_work: false,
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

function activeBranchBinding() {
    const conv = getActiveConversation();
    return conv && conv.agentBranch && typeof conv.agentBranch === 'object' ? conv.agentBranch : null;
}

function bindConversationBranch(conv, agent, branch, baseBranch, taskName, worktreePath) {
    if (!conv || !agent) return;
    conv.agentBranch = {
        agentId: agent.id,
        repoName: agent.repo_name || '',
        branch: branch || agent.branch || '',
        baseBranch: baseBranch || agent.base_branch || agent.branch || '',
        taskName: taskName || '',
        worktreePath: worktreePath || '',
    };
    saveConversationToBackend(conv);
}

function agentSupportsBranch(agent, branch) {
    if (!agent || !branch) return false;
    if (agent.branch === branch) return true;
    if (Array.isArray(agent.branches) && agent.branches.includes(branch)) return true;
    if (Array.isArray(agent.worktrees) && agent.worktrees.some(wt => wt && wt.branch === branch)) return true;
    return false;
}

function formatAgentShortLabel(agent) {
    const branch = agent.branch ? ` · ${agent.branch}` : '';
    const ui = agent.apply_ui || 'tui';
    const mw = agent.multi_work ? ' · mw' : '';
    const shortId = agent.id ? ` [${agent.id.slice(-4)}]` : '';
    return `${agent.repo_name}${branch} (${ui}${mw})${shortId}`;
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

function taskStatusByBranch(agent) {
    const map = new Map();
    (agent.multi_work_tasks || []).forEach(it => {
        if (it && it.branch) map.set(it.branch, it);
    });
    return map;
}

function buildBranchList(agent, statusHost) {
    const branches = Array.isArray(agent.branches) ? agent.branches : [];
    if (branches.length === 0) return null;
    const taskMap = taskStatusByBranch(agent);

    const wrap = document.createElement('div');
    wrap.className = 'agent-branch-list';

    branches.forEach(branchName => {
        const pill = document.createElement('span');
        const isActive = branchName === agent.branch;
        pill.className = 'agent-branch-pill' + (isActive ? ' agent-branch-pill-active' : '');

        const label = document.createElement('span');
        label.textContent = branchName;
        pill.appendChild(label);

        const taskInfo = taskMap.get(branchName);
        if (taskInfo && taskInfo.status && taskInfo.status !== 'pending') {
            const st = document.createElement('span');
            st.className = 'text-[10px] opacity-75';
            st.textContent = `[${taskInfo.status}]`;
            pill.appendChild(st);
        }

        if (agent.multi_work) {
            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'agent-branch-pill-btn';
            openBtn.textContent = 'Open';
            openBtn.title = `Open branched work chat on ${branchName}`;
            openBtn.onclick = () => {
                const active = getActiveConversation();
                const needsNewChat = Boolean(active && Array.isArray(active.messages) && active.messages.length > 0);
                closeAgentModal();
                requestOpenBranchWork(agent, { branch: branchName, base_branch: agent.base_branch || agent.branch, bootstrap: true }, { newChat: needsNewChat })
                    .catch(err => console.error('Failed to open branch work', err));
            };
            pill.appendChild(openBtn);

            if (taskInfo && taskInfo.status === 'done' && branchName !== agent.base_branch) {
                const mergeBtn = document.createElement('button');
                mergeBtn.type = 'button';
                mergeBtn.className = 'agent-branch-pill-btn agent-branch-pill-merge';
                mergeBtn.textContent = 'Merge';
                mergeBtn.title = `Merge ${branchName} into ${agent.base_branch || 'base branch'}`;
                mergeBtn.onclick = () => {
                    statusHost.textContent = `Merging ${branchName}...`;
                    statusHost.className = 'text-[11px] font-mono text-gb-aquaAccent mt-1';
                    dispatchBranchWorkAction(agent, { action: 'merge', branch: branchName, base_branch: agent.base_branch || agent.branch })
                        .catch(err => {
                            statusHost.textContent = err.message || 'Merge failed';
                            statusHost.className = 'text-[11px] font-mono text-gb-redAccent mt-1';
                        });
                };
                pill.appendChild(mergeBtn);
            }
        }
        wrap.appendChild(pill);
    });
    return wrap;
}

function buildNewBranchForm(agent, statusHost) {
    const form = document.createElement('div');
    form.className = 'agent-branch-form hidden';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'form-input text-xs font-mono';
    nameInput.placeholder = 'Work item name (e.g. Add auth tests)';

    const branchInput = document.createElement('input');
    branchInput.type = 'text';
    branchInput.className = 'form-input text-xs font-mono';
    branchInput.placeholder = 'Branch name or slug (optional, e.g. feat/auth-tests)';

    const promptInput = document.createElement('input');
    promptInput.type = 'text';
    promptInput.className = 'form-input text-xs font-mono';
    promptInput.placeholder = 'Short prompt note (optional)';

    const actions = document.createElement('div');
    actions.className = 'flex items-center justify-end gap-2';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ctx-action-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.onclick = () => form.classList.add('hidden');

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'repo-gen-fetch-btn text-xs py-1 px-3';
    submitBtn.innerHTML = '<i data-lucide="git-branch-plus" class="w-3.5 h-3.5"></i><span>Open Worktree & Chat</span>';
    submitBtn.onclick = () => {
        const taskName = nameInput.value.trim();
        const branch = branchInput.value.trim();
        if (!taskName && !branch) {
            statusHost.textContent = 'Enter a work item name or branch name.';
            statusHost.className = 'text-[11px] font-mono text-gb-redAccent mt-1';
            return;
        }
        const active = getActiveConversation();
        const needsNewChat = Boolean(active && Array.isArray(active.messages) && active.messages.length > 0);
        closeAgentModal();
        requestOpenBranchWork(agent, {
            task_name: taskName,
            branch,
            sub_prompt: promptInput.value.trim(),
            base_branch: agent.base_branch || agent.branch,
            bootstrap: true,
        }, { newChat: needsNewChat }).catch(err => {
            console.error('Failed to open branched work', err);
        });
    };

    actions.append(cancelBtn, submitBtn);
    form.append(nameInput, branchInput, promptInput, actions);
    return form;
}

function buildAgentRow(agent) {
    const card = document.createElement('div');
    card.className = 'agent-modal-card flex-col items-stretch';

    const top = document.createElement('div');
    top.className = 'flex items-center justify-between gap-3 flex-wrap';

    const left = document.createElement('div');
    left.className = 'flex flex-col gap-1 min-w-0 flex-1';

    const titleRow = document.createElement('div');
    titleRow.className = 'flex items-center gap-2 flex-wrap';

    const name = document.createElement('span');
    name.className = 'text-sm font-bold text-gb-fgLightest truncate';
    name.textContent = agent.repo_name || 'workspace';
    titleRow.appendChild(name);

    if (agent.multi_work) {
        const mwBadge = document.createElement('span');
        mwBadge.className = 'prune-badge agent-badge-mw uppercase';
        mwBadge.textContent = 'multi-work';
        titleRow.appendChild(mwBadge);
    }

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

    if (agent.id) {
        const idTag = document.createElement('span');
        idTag.className = 'text-[10px] font-mono text-gb-bgLight3';
        idTag.textContent = agent.id.slice(-4);
        idTag.title = `Agent ID: ${agent.id}`;
        titleRow.appendChild(idTag);
    }

    const path = document.createElement('span');
    path.className = 'text-[11px] font-mono text-gb-fgDark truncate';
    path.textContent = agent.root_dir || '';
    path.title = agent.root_dir || '';

    left.append(titleRow, path);

    const actions = document.createElement('div');
    actions.className = 'flex items-center gap-2 shrink-0 flex-wrap';

    const statusHost = document.createElement('div');
    statusHost.className = 'hidden';

    let newBranchForm = null;
    if (agent.multi_work) {
        newBranchForm = buildNewBranchForm(agent, statusHost);
        const newBrBtn = document.createElement('button');
        newBrBtn.type = 'button';
        newBrBtn.className = 'ctx-action-btn shrink-0';
        newBrBtn.title = 'Create or open an isolated git worktree branch on this repo';
        newBrBtn.innerHTML = '<i data-lucide="git-branch-plus"></i><span>+ Branch Work</span>';
        newBrBtn.onclick = () => {
            newBranchForm.classList.toggle('hidden');
            refreshIcons(newBranchForm);
        };
        actions.appendChild(newBrBtn);

        if (agent.base_branch && agent.branch && agent.branch !== agent.base_branch) {
            const baseBtn = document.createElement('button');
            baseBtn.type = 'button';
            baseBtn.className = 'ctx-action-btn shrink-0';
            baseBtn.title = `Switch to base branch ${agent.base_branch}`;
            baseBtn.innerHTML = '<i data-lucide="undo-2"></i><span>Base</span>';
            baseBtn.onclick = () => {
                dispatchBranchWorkAction(agent, { action: 'base', base_branch: agent.base_branch })
                    .catch(err => {
                        statusHost.textContent = err.message || 'Could not switch to base branch';
                        statusHost.className = 'text-[11px] font-mono text-gb-redAccent mt-1';
                    });
            };
            actions.appendChild(baseBtn);
        }
    }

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
    top.append(left, actions);
    card.appendChild(top);

    const branchList = buildBranchList(agent, statusHost);
    if (branchList) card.appendChild(branchList);
    if (newBranchForm) card.appendChild(newBranchForm);
    card.appendChild(statusHost);
    return card;
}

function groupAgentsByRepo(agents) {
    const groups = new Map();
    agents.forEach(agent => {
        const key = (agent.repo_root || agent.repo_name || 'workspace').toLowerCase();
        if (!groups.has(key)) {
            groups.set(key, { repoName: agent.repo_name || 'workspace', agents: [] });
        }
        groups.get(key).agents.push(agent);
    });
    return Array.from(groups.values());
}

function renderAgentModal() {
    const toggle = el('agent-mode-toggle');
    const autoFetch = el('agent-autofetch-toggle');
    const autoSend = el('agent-autosend-toggle');
    const autoApply = el('agent-auto-apply-commit-toggle');
    const subtitle = el('agent-modal-subtitle');
    const countEl = el('agent-modal-count');
    const list = el('agent-list');

    if (toggle) toggle.checked = state.enabled;
    if (autoFetch) autoFetch.checked = state.autoFetch;
    if (autoSend) autoSend.checked = state.autoSendSelect;
    if (autoApply) autoApply.checked = state.autoApplyCommit;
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
            ? 'No agents connected yet. Run combineCopy --agent (or --agent --multi-work for concurrent branches) inside a repository.'
            : 'Agentic Mode is closed. Enable the toggle above, then run combineCopy --agent inside a repository.';
        list.appendChild(empty);
        return;
    }
    const groups = groupAgentsByRepo(state.agents);
    groups.forEach(group => {
        if (group.agents.length === 1) {
            list.appendChild(buildAgentRow(group.agents[0]));
            return;
        }
        const groupBox = document.createElement('div');
        groupBox.className = 'agent-repo-group';
        const head = document.createElement('div');
        head.className = 'agent-repo-group-head';
        const title = document.createElement('span');
        title.className = 'text-xs font-bold uppercase tracking-wider text-gb-fgLight';
        title.textContent = group.repoName;
        const gCount = document.createElement('span');
        gCount.className = 'text-[11px] font-mono text-gb-fgDark';
        gCount.textContent = `${group.agents.length} concurrent agents`;
        head.append(title, gCount);
        groupBox.appendChild(head);
        group.agents.forEach(agent => groupBox.appendChild(buildAgentRow(agent)));
        list.appendChild(groupBox);
    });
    refreshIcons(list);
}

function applyState(data) {
    if (!data || typeof data !== 'object') return;
    if ('enabled' in data) state.enabled = Boolean(data.enabled);
    if ('auto_apply_commit' in data) state.autoApplyCommit = Boolean(data.auto_apply_commit);
    if ('auto_fetch' in data) state.autoFetch = Boolean(data.auto_fetch);
    if (Array.isArray(data.agents)) state.agents = data.agents;
    renderHeaderIndicator();
    if (isAgentModalOpen()) renderAgentModal();
    window.dispatchEvent(new CustomEvent(AGENT_STATE_EVENT, {
        detail: {
            enabled: state.enabled,
            auto_apply_commit: state.autoApplyCommit,
            auto_fetch: state.autoFetch,
            agents: state.agents,
        }
    }));
}

export async function fetchAgentState() {
    const res = await fetch('/v1/agents');
    if (!res.ok) return;
    const data = await res.json();
    applyState(data);
}

async function updateAgentConfig(patch) {
    const res = await fetch('/v1/agents/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    applyState(data);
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
    applyState(data);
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
    const targetConvId = state.convIdByTaskId.get(task.id) || store.activeConvId;
    if (store.activeConvId !== targetConvId) return;
    const res = stageOrAppendContext(content);
    if (res.ok && state.autoSendSelect && !isConversationProcessing(targetConvId)) {
        handleSend().catch(e => console.error('Auto-send after SELECT failed', e));
    }
}

function handleCompletedBootstrapTask(task) {
    if (!task || task.type !== 'bootstrap' || task.status !== 'completed') return;
    if (state.handledBootstrapTasks.has(task.id)) return;
    state.handledBootstrapTasks.add(task.id);

    const content = typeof task.content === 'string' ? task.content : '';
    if (!content.trim()) return;
    const targetConvId = state.convIdByTaskId.get(task.id) || store.activeConvId;
    if (targetConvId !== store.activeConvId) return;
    const res = stageOrAppendContext(content);
    if (res.ok) focusPromptInput();
}

function handleCompletedBranchWorkTask(task) {
    if (!task || task.type !== 'branch_work' || task.status !== 'completed') return;
    if (state.handledBranchWorkTasks.has(task.id)) return;
    state.handledBranchWorkTasks.add(task.id);

    const summary = task.summary || {};
    const targetConvId = state.convIdByTaskId.get(task.id) || store.activeConvId;
    const targetConv = store.conversations.find(c => c.id === targetConvId);
    const agent = state.agents.find(a => a.id === task.agent_id);
    if (targetConv && summary.branch && summary.action === 'open') {
        bindConversationBranch(targetConv, agent || { id: task.agent_id, repo_name: task.repo_name, branch: summary.branch, base_branch: summary.base_branch }, summary.branch, summary.base_branch, '', summary.worktree_path);
    }
    const content = typeof task.content === 'string' ? task.content : '';
    if (!content.trim() || store.activeConvId !== targetConvId) return;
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
        if (task.summary && task.summary.branch) {
            const agent = state.agents.find(a => a.id === task.agent_id);
            bindConversationBranch(subChat, agent || { id: task.agent_id, repo_name: task.repo_name, branch: task.summary.branch }, task.summary.branch, '', subChat.taskMeta && subChat.taskMeta.task_name, task.summary.worktree_path);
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
    } else if (task.type === 'branch_work' && task.status === 'completed') {
        handleCompletedBranchWorkTask(task);
    } else if (task.type === 'task_prompt') {
        handleTaskPromptUpdate(task);
    }
    window.dispatchEvent(new CustomEvent(AGENT_TASK_EVENT, { detail: task }));
}

function resolveAgentTarget(repoName, preferredBranch, preferredAgentId) {
    if (!state.enabled || state.agents.length === 0) {
        return { agent: null, candidates: [] };
    }
    if (preferredAgentId) {
        const exact = state.agents.find(a => a.id === preferredAgentId);
        if (exact) return { agent: exact, candidates: [exact] };
    }
    const cleanRepo = typeof repoName === 'string' ? repoName.trim().toLowerCase() : '';
    const cleanBranch = typeof preferredBranch === 'string' ? preferredBranch.trim() : '';
    let pool = cleanRepo
        ? state.agents.filter(a => String(a.repo_name || '').trim().toLowerCase() === cleanRepo)
        : state.agents.slice();

    if (pool.length === 0) return { agent: null, candidates: [] };
    if (cleanBranch) {
        const exactBranch = pool.filter(a => a.branch === cleanBranch);
        if (exactBranch.length === 1) return { agent: exactBranch[0], candidates: exactBranch };
        const advertises = pool.filter(a => agentSupportsBranch(a, cleanBranch));
        if (advertises.length === 1) return { agent: advertises[0], candidates: advertises };
        if (advertises.length > 1) return { agent: null, candidates: advertises };
    }
    if (pool.length === 1) return { agent: pool[0], candidates: pool };
    return { agent: null, candidates: pool };
}

async function dispatchTask(agent, type, payload, raw, cardKey, extraOptions) {
    const binding = activeBranchBinding();
    const options = { repo_name: agent.repo_name };
    if (binding && (!binding.repoName || binding.repoName.toLowerCase() === String(agent.repo_name || '').toLowerCase())) {
        if (binding.branch) options.branch = binding.branch;
        if (binding.baseBranch) options.base_branch = binding.baseBranch;
    }
    if (type === 'apply') {
        options.auto_apply_commit = state.autoApplyCommit;
    }
    if (extraOptions && typeof extraOptions === 'object') {
        Object.assign(options, extraOptions);
    }

    const res = await fetch(`/v1/agents/${encodeURIComponent(agent.id)}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, payload, raw, options })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.message || `HTTP ${res.status}`);
    }
    if (data.task && data.task.id) {
        state.tasksById.set(data.task.id, data.task);
        const convId = (extraOptions && extraOptions.convId) || store.activeConvId;
        if (convId) state.convIdByTaskId.set(data.task.id, convId);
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
        item.textContent = formatAgentShortLabel(agent);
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
    const binding = activeBranchBinding();
    const target = resolveAgentTarget(repoName, binding && binding.branch, binding && binding.agentId);
    if (!target.agent && target.candidates.length === 0) return null;

    const btn = document.createElement('button');
    btn.type = 'button';
    const branchHint = target.agent && binding && binding.branch ? ` @ ${binding.branch}` : '';
    const idleLabel = target.agent
        ? (type === 'select' ? `Fetch · ${target.agent.repo_name}${branchHint}` : `Send · ${target.agent.repo_name}${branchHint}`)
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

export function maybeAutoFetchSelect(conv, msg, msgIndex) {
    if (!state.enabled || !state.autoFetch || !conv || !msg) return;
    const info = msg.selectInfo;
    if (!info || !Array.isArray(info.items) || info.items.length === 0) return;
    const binding = conv.agentBranch && typeof conv.agentBranch === 'object' ? conv.agentBranch : null;
    info.items.forEach(item => {
        if (!item) return;
        const cardKey = `${conv.id}:${msgIndex}:select:${item.start}`;
        if (state.autoFetchedSelectKeys.has(cardKey) || state.taskIdByCardKey.has(cardKey)) return;
        const repoName = typeof item.repository === 'string' ? item.repository : '';
        const target = resolveAgentTarget(repoName, binding && binding.branch, binding && binding.agentId);
        if (!target.agent) return;
        state.autoFetchedSelectKeys.add(cardKey);
        const payload = {
            phase: 'SELECT',
            repository: repoName,
            files: Array.isArray(item.files) ? item.files : [],
            functions: Array.isArray(item.functions) ? item.functions : [],
            search: Array.isArray(item.search) ? item.search : [],
        };
        dispatchTask(target.agent, 'select', payload, item.raw || '', cardKey, { convId: conv.id })
            .catch(err => console.warn('Auto-fetch SELECT dispatch failed', err));
    });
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
    state.selectedBootstrapBranch = state.agents[0].branch || '';
    return state.agents[0];
}

function effectiveBootstrapOptions(agent, override) {
    const base = override && typeof override === 'object' ? override : state.bootstrapOptions;
    const multiWork = Boolean(base.multi_work);
    return {
        cli: Boolean(base.cli),
        xml: typeof base.xml === 'boolean' ? base.xml : Boolean(agent && agent.xml_mode),
        function_map: Boolean(base.function_map),
        prune: Boolean(base.prune),
        diff: Boolean(base.diff),
        divide: multiWork ? false : Boolean(base.divide),
        multi_work: multiWork,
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
    opts.multi_work = false;
    if (subChat.taskMeta.branch) opts.branch = subChat.taskMeta.branch;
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
                    branch: subChat.taskMeta.branch || '',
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
    const branch = subChat.taskMeta.branch || '';
    const target = resolveAgentTarget(repoName, branch, subChat.agentBranch && subChat.agentBranch.agentId);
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

export function openOrCreateTaskSubChat({ parentConv, task, taskKey, megaTaskName, repoName, branch, anchorEl }) {
    if (!parentConv || !task || !taskKey) return;
    const existing = findSubChat(parentConv.id, taskKey);
    if (existing) {
        switchToConversation(existing.id);
        return;
    }

    const taskBranch = branch || (task && task.branch) || '';
    const launch = (agent) => {
        const enrichedTask = taskBranch ? { ...task, branch: taskBranch } : task;
        const subChat = createSubChat(parentConv, enrichedTask, taskKey, megaTaskName, repoName || (agent && agent.repo_name) || '');
        if (!subChat) return;
        if (taskBranch && agent) {
            bindConversationBranch(subChat, agent, taskBranch, agent.base_branch || agent.branch || '', task.task_name || '', '');
        }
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

    const target = resolveAgentTarget(repoName || '', taskBranch, '');
    if (target.agent) {
        launch(target.agent);
    } else if (target.candidates.length > 1 && anchorEl) {
        openRepoPicker(anchorEl, target.candidates, launch);
    } else {
        launch(target.candidates[0] || null);
    }
}

async function dispatchBranchWorkAction(agent, payload, opts, convId) {
    const res = await fetch(`/v1/agents/${encodeURIComponent(agent.id)}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            type: 'branch_work',
            payload,
            raw: '',
            options: opts || {}
        })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.message || `HTTP ${res.status}`);
    }
    if (data.task && data.task.id) {
        state.tasksById.set(data.task.id, data.task);
        if (convId) state.convIdByTaskId.set(data.task.id, convId);
        if (payload.bootstrap) state.bootstrapTaskId = data.task.id;
        window.dispatchEvent(new CustomEvent(AGENT_TASK_EVENT, { detail: data.task }));
    }
    return data.task;
}

export async function requestOpenBranchWork(agent, branchPayload, cfg) {
    if (!agent || !agent.id) return;
    if (cfg && cfg.newChat) createNewChat();
    const conv = getActiveConversation();
    const opts = effectiveBootstrapOptions(agent, null);
    opts.bootstrap = Boolean(branchPayload && branchPayload.bootstrap);
    const payload = { action: 'open', ...(branchPayload || {}) };
    if (conv && payload.branch) {
        bindConversationBranch(conv, agent, payload.branch, payload.base_branch || agent.base_branch || agent.branch, payload.task_name || '', '');
    }
    return dispatchBranchWorkAction(agent, payload, opts, conv && conv.id);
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
        state.convIdByTaskId.set(data.task.id, store.activeConvId);
        window.dispatchEvent(new CustomEvent(AGENT_TASK_EVENT, { detail: data.task }));
    }
}

function buildBootstrapChip(label, title, active, onToggle) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'repo-gen-opt' + (active ? ' repo-gen-opt-active' : '');
    btn.title = title;
    if (active) {
        const check = document.createElement('i');
        check.setAttribute('data-lucide', 'check');
        check.className = 'repo-gen-opt-icon';
        check.setAttribute('aria-hidden', 'true');
        btn.appendChild(check);
    }
    const text = document.createElement('span');
    text.textContent = label;
    btn.appendChild(text);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.onclick = () => onToggle(!active);
    return btn;
}

function makeMetaSpan(value) {
    const span = document.createElement('span');
    span.className = 'repo-gen-meta';
    span.textContent = value;
    return span;
}

function setBootstrapStatus(statusWrap, statusEl, variant, nodes) {
    if (!variant) {
        statusWrap.className = 'repo-gen-status-wrap repo-gen-hidden';
        statusEl.className = 'repo-gen-status';
        statusEl.replaceChildren();
        return;
    }
    statusWrap.className = 'repo-gen-status-wrap';
    statusEl.className = `repo-gen-status repo-gen-status-${variant}`;
    const dot = document.createElement('span');
    dot.className = 'repo-gen-status-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'repo-gen-status-text';
    text.append(...nodes);
    statusEl.replaceChildren(dot, text);
}

function paintBootstrapStatus(statusWrap, statusEl, fetchBtn) {
    const task = state.bootstrapTaskId ? state.tasksById.get(state.bootstrapTaskId) : null;
    if (!task) {
        setBootstrapStatus(statusWrap, statusEl, null, []);
        fetchBtn.disabled = false;
        fetchBtn.innerHTML = '<i data-lucide="folder-tree" class="w-4 h-4"></i><span>Fetch File Tree</span>';
        return;
    }
    if (task.status === 'pending' || task.status === 'running') {
        const prefix = task.status === 'running' ? 'Scanning ' : 'Waiting for ';
        setBootstrapStatus(statusWrap, statusEl, 'busy', [prefix, makeMetaSpan(task.repo_name), '...']);
        fetchBtn.disabled = true;
        fetchBtn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i><span>Fetching...</span>';
        return;
    }
    fetchBtn.disabled = false;
    fetchBtn.innerHTML = '<i data-lucide="folder-tree" class="w-4 h-4"></i><span>Fetch File Tree</span>';
    if (task.status === 'completed') {
        const count = task.summary && typeof task.summary.files_count === 'number' ? task.summary.files_count : null;
        const branch = task.summary && task.summary.branch ? ` @ ${task.summary.branch}` : '';
        const metaText = count !== null
            ? `${task.repo_name}${branch} (${count.toLocaleString()} files)`
            : `${task.repo_name}${branch}`;
        const hint = document.createElement('span');
        hint.className = 'repo-gen-status-hint';
        hint.textContent = ' · type your request below';
        setBootstrapStatus(statusWrap, statusEl, 'ok', ['Loaded ', makeMetaSpan(metaText), hint]);
    } else {
        setBootstrapStatus(statusWrap, statusEl, 'error', [task.error || task.message || 'Failed to fetch file tree']);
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
    head.className = 'repo-gen-head';
    head.innerHTML = '<i data-lucide="folder-git-2" class="w-4 h-4 text-gb-greenAccent"></i><span>Start from Repo</span>';

    const desc = document.createElement('p');
    desc.className = 'repo-gen-desc';
    desc.textContent = 'Select a connected repository (and optional branch worktree) to fetch its AST map + system instructions.';

    const row = document.createElement('div');
    row.className = 'repo-gen-controls';

    const select = document.createElement('select');
    select.className = 'form-input repo-gen-select flex-1 min-w-0';
    select.setAttribute('aria-label', 'Select connected repository');
    state.agents.forEach(agent => {
        const opt = document.createElement('option');
        opt.value = agent.id;
        opt.textContent = formatAgentShortLabel(agent);
        opt.selected = agent.id === selected.id;
        select.appendChild(opt);
    });

    const fetchBtn = document.createElement('button');
    fetchBtn.type = 'button';
    fetchBtn.className = 'repo-gen-fetch-btn';
    fetchBtn.innerHTML = '<i data-lucide="folder-tree" class="w-4 h-4"></i><span>Fetch File Tree</span>';

    row.append(select, fetchBtn);

    const branchHost = document.createElement('div');
    branchHost.className = 'repo-gen-branch-host';

    const renderBranchRow = () => {
        branchHost.innerHTML = '';
        const current = resolveBootstrapAgent();
        if (!current || !current.multi_work) return;

        const brRow = document.createElement('div');
        brRow.className = 'flex items-center gap-2 flex-wrap';

        const brSelect = document.createElement('select');
        brSelect.className = 'form-input repo-gen-select flex-1 min-w-[160px]';
        brSelect.setAttribute('aria-label', 'Select branch');
        const branches = Array.isArray(current.branches) && current.branches.length > 0
            ? current.branches
            : (current.branch ? [current.branch] : []);
        if (!state.selectedBootstrapBranch || !branches.includes(state.selectedBootstrapBranch)) {
            state.selectedBootstrapBranch = current.branch || branches[0] || '';
        }
        branches.forEach(b => {
            const opt = document.createElement('option');
            opt.value = b;
            opt.textContent = b === current.branch ? `${b} (active)` : b;
            opt.selected = b === state.selectedBootstrapBranch;
            brSelect.appendChild(opt);
        });
        brSelect.disabled = state.bootstrapNewBranchMode;
        brSelect.onchange = () => { state.selectedBootstrapBranch = brSelect.value; };

        const newToggle = buildBootstrapChip('+ New Branch', 'Create an isolated git worktree branch on this repo', state.bootstrapNewBranchMode, (next) => {
            state.bootstrapNewBranchMode = next;
            renderBranchRow();
        });

        brRow.append(brSelect, newToggle);
        branchHost.appendChild(brRow);

        if (state.bootstrapNewBranchMode) {
            const newInput = document.createElement('input');
            newInput.type = 'text';
            newInput.className = 'form-input repo-gen-select';
            newInput.placeholder = 'New branch name (e.g. mw/refactor-auth)';
            newInput.value = state.bootstrapNewBranchName;
            newInput.oninput = () => { state.bootstrapNewBranchName = newInput.value; };
            branchHost.appendChild(newInput);
        }
        refreshIcons(branchHost);
    };

    select.onchange = () => {
        state.selectedBootstrapAgentId = select.value;
        const next = resolveBootstrapAgent();
        state.selectedBootstrapBranch = (next && next.branch) || '';
        state.bootstrapNewBranchMode = false;
        renderBranchRow();
        renderOpts();
    };

    const optsRow = document.createElement('div');
    optsRow.className = 'repo-gen-opts';

    const makeChip = (def) => buildBootstrapChip(def.label, def.title, def.val, (next) => {
        state.bootstrapOptions[def.key] = next;
        if (def.key === 'multi_work' && next) state.bootstrapOptions.divide = false;
        if (def.key === 'divide' && next) state.bootstrapOptions.multi_work = false;
        renderOpts();
    });

    const renderOpts = () => {
        const current = resolveBootstrapAgent();
        const eff = effectiveBootstrapOptions(current, null);
        optsRow.replaceChildren();
        const coreDefs = [
            { key: 'cli', label: 'CLI Mode', title: 'Allow the AI to emit CLI command actions', val: eff.cli },
            { key: 'xml', label: 'XML', title: 'Request XML payloads instead of JSON', val: eff.xml },
            { key: 'function_map', label: 'Function Map', title: 'Include AST function/class signatures (slower on large repos)', val: eff.function_map },
            { key: 'prune', label: 'Prune', title: 'Include context pruning instructions', val: eff.prune },
            { key: 'diff', label: 'Git/TFS Diff', title: 'Include current uncommitted diff', val: eff.diff },
        ];
        const modeDefs = [
            { key: 'divide', label: 'Divide Tasks', title: 'Plan and split a large request into a TASK payload for Sub-Chats', val: eff.divide },
            { key: 'multi_work', label: 'Multi Work', title: 'Plan parallel branched work items as a MULTI_WORK payload', val: eff.multi_work },
        ];
        coreDefs.forEach(def => optsRow.appendChild(makeChip(def)));
        const modeGroup = document.createElement('div');
        modeGroup.className = 'repo-gen-opt-group';
        modeDefs.forEach(def => modeGroup.appendChild(makeChip(def)));
        optsRow.appendChild(modeGroup);
        refreshIcons(optsRow);
    };
    renderBranchRow();
    renderOpts();

    const statusWrap = document.createElement('div');
    statusWrap.className = 'repo-gen-status-wrap repo-gen-hidden';
    const statusEl = document.createElement('div');
    statusEl.className = 'repo-gen-status';
    statusWrap.appendChild(statusEl);

    const syncStatus = () => {
        paintBootstrapStatus(statusWrap, statusEl, fetchBtn);
        refreshIcons(card);
    };

    fetchBtn.onclick = () => {
        const current = resolveBootstrapAgent();
        if (!current) return;
        fetchBtn.disabled = true;
        const newBranch = state.bootstrapNewBranchMode ? state.bootstrapNewBranchName.trim() : '';
        const targetBranch = newBranch || state.selectedBootstrapBranch;
        const useBranchWork = Boolean(current.multi_work && (newBranch || (targetBranch && targetBranch !== current.branch)));
        const actionPromise = useBranchWork
            ? requestOpenBranchWork(current, {
                branch: targetBranch,
                task_name: targetBranch,
                base_branch: current.base_branch || current.branch,
                bootstrap: true,
            }, { newChat: false })
            : requestRepoBootstrap(current, null, { newChat: false });

        actionPromise.catch(err => {
            console.error('Failed to fetch file tree', err);
            setBootstrapStatus(statusWrap, statusEl, 'error', [err.message || 'Failed to fetch file tree']);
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

    card.append(head, desc, row, branchHost, optsRow, statusWrap);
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
                await updateAgentConfig({ enabled: toggle.checked });
            } catch (e) {
                console.error('Failed to update Agentic Mode', e);
                toggle.checked = state.enabled;
            } finally {
                toggle.disabled = false;
            }
        });
    }

    const autoFetch = el('agent-autofetch-toggle');
    if (autoFetch) {
        autoFetch.addEventListener('change', async () => {
            autoFetch.disabled = true;
            try {
                await updateAgentConfig({ auto_fetch: autoFetch.checked });
            } catch (e) {
                console.error('Failed to update Auto-fetch setting', e);
                autoFetch.checked = state.autoFetch;
            } finally {
                autoFetch.disabled = false;
            }
        });
    }

    const autoSend = el('agent-autosend-toggle');
    if (autoSend) {
        autoSend.checked = state.autoSendSelect;
        autoSend.addEventListener('change', () => saveAutoSendPref(autoSend.checked));
    }

    const autoApply = el('agent-auto-apply-commit-toggle');
    if (autoApply) {
        autoApply.addEventListener('change', async () => {
            autoApply.disabled = true;
            try {
                await updateAgentConfig({ auto_apply_commit: autoApply.checked });
            } catch (e) {
                console.error('Failed to update Auto apply & commit setting', e);
                autoApply.checked = state.autoApplyCommit;
            } finally {
                autoApply.disabled = false;
            }
        });
    }

    renderHeaderIndicator();
    fetchAgentState().catch(e => console.warn('Could not load initial agent state', e));
}
