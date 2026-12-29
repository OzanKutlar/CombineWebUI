import { store, initModelLimitStorage, loadHistoryFromBackend, importHistoryToBackend, openChatDb, loadConversationsFromDb, normalizeHistory, readLegacyLocalStorageConversations, getActiveConversation, syncUIPreferencesFromBackend } from './storage.js';
import { initRealtimeSync } from './sync.js';
import { initTheme, applyTheme } from './theme.js';
import { applyActiveTokenLimit, updateTokenCount } from './tokens.js';
import { wireConfirmModal, showConfirmModal, closeConfirmModal, isConfirmModalOpen } from './modals.js';
import { fetchModels, openModelModal, closeModelModal, isModelModalOpen, toggleShowHiddenModels } from './models.js';
import { openSettingsModal, closeSettingsModal, addEndpoint, addProviderGroup, saveSettings, switchSettingsPanel } from './settings.js';
import { renderSidebar, initConversations, createNewChat, createNewFolder, saveConversations, startAutoNaming, startAutoFolder, setSidebarViewMode, wireChatsModal, closeChatsModal } from './sidebar.js';
import { wireAutoFolderModal, closeAutoFolderModal } from './autoFolderModal.js';
import { wireSaveProgressModal, closeSaveProgressModal, isSaveProgressActive } from './saveProgress.js';
import { hasAnyActiveRun, isConversationProcessing } from './activeRuns.js';
import { renderChat, handleSend, sendQuickMessage, stopActiveConversationGeneration } from './chat.js';
import { wireChatNav } from './chatNav.js';
import { closeActiveDropdown } from './messageActions.js';
import { closePopupMenu } from './popupMenu.js';
import { wirePruneDrawer, closePruneDrawer, isPruneDrawerOpen, renderPruneDrawer } from './pruneDrawer.js';
import { PRUNE_PENDING_EVENT, OPEN_CREDIT_SETTINGS_EVENT, REHAB_UPDATED_EVENT, AGENT_STATE_EVENT } from './config.js';
import { initAgentMode, isAgentModalOpen, closeAgentModal } from './agentMode.js';
import { wireCodeBlocks } from './codeblock.js';
import { wireSearchModal, closeSearchModal, isSearchModalOpen } from './search.js';
import { wireTokenCounterModal, closeTokenCounterModal } from './tokenCounterModal.js';
import { wireComposer, closePasteContextModal } from './composerView.js';
import { wireImportChat, isImportChatOpen, requestCloseImportChat } from './importChatView.js';
import { wireCopilotQuota } from './copilotQuota.js';
import { wireQuotaMeter } from './quotaMeter.js';
import { wireRehabModal, openRehabDeck, closeRehabModal, isRehabModalOpen } from './rehabModal.js';
import { refreshRehabSessions } from './rehabStore.js';

marked.setOptions({ breaks: true, gfm: true });

function wireEvents() {
    wireConfirmModal();
    wireAutoFolderModal();
    wireSaveProgressModal();
    wireChatNav();
    wirePruneDrawer();
    wireCodeBlocks();
    wireSearchModal();
    wireChatsModal();
    wireTokenCounterModal();
    wireComposer();
    wireImportChat();
    wireQuotaMeter();
    wireRehabModal();
    initAgentMode();

    // The Copilot tab's Set credit rates links land on Settings > Credits.
    // openSettingsModal picks its default tab before its first await, so the
    // switch made right after it wins.
    window.addEventListener(OPEN_CREDIT_SETTINGS_EVENT, () => {
        closeTokenCounterModal();
        const opening = openSettingsModal();
        switchSettingsPanel('credits');
        opening.catch(e => console.error('Failed to open Settings on the Credits tab', e));
    });

    // Prune cards and the drawer show cache-deferred state, which changes when
    // a model's cache cools or a different model is selected.
    window.addEventListener(PRUNE_PENDING_EVENT, () => {
        if (isConversationProcessing(store.activeConvId)) return;
        renderChat(true);
        if (isPruneDrawerOpen()) renderPruneDrawer();
    });

    // Keep Execution Card score pills in sync when exams are saved or updated.
    window.addEventListener(REHAB_UPDATED_EVENT, () => {
        if (isConversationProcessing(store.activeConvId)) return;
        const active = getActiveConversation();
        if (active && Array.isArray(active.messages) && active.messages.some(m => m && m.executionInfo)) {
            renderChat(true);
        }
    });

    // Show or hide agent routing buttons and empty-chat repo generator when agents change.
    window.addEventListener(AGENT_STATE_EVENT, () => {
        if (isConversationProcessing(store.activeConvId)) return;
        const active = getActiveConversation();
        if (!active || !Array.isArray(active.messages)) return;
        const hasCards = active.messages.some(m => m && (m.executionInfo || m.selectInfo));
        if (active.messages.length === 0 || hasCards) {
            renderChat(true);
        }
    });

    // Any outside click or Escape dismisses an open message dropdown.
    document.addEventListener('click', closeActiveDropdown);
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        // Topmost overlays back out one layer at a time.
        if (isConfirmModalOpen()) {
            closeConfirmModal();
            return;
        }
        if (isModelModalOpen()) {
            closeModelModal();
            return;
        }
        // Search can open on top of the Chats modal; Escape backs out of it alone.
        if (isSearchModalOpen()) {
            closeSearchModal();
            return;
        }
        // Asks before discarding pasted messages, so it is handled on its own.
        if (isImportChatOpen()) {
            requestCloseImportChat();
            return;
        }
        if (isRehabModalOpen()) {
            closeRehabModal();
            return;
        }
        if (isAgentModalOpen()) {
            closeAgentModal();
            return;
        }
        closeActiveDropdown();
        closePopupMenu();
        closeAutoFolderModal();
        closePruneDrawer();
        closeSearchModal();
        closeTokenCounterModal();
        closePasteContextModal();
        closeChatsModal();
        if (!isSaveProgressActive()) {
            closeSaveProgressModal();
        }
    });

    const promptInput = document.getElementById('prompt-input');
    const sendBtn = document.getElementById('send-btn');
    const approveBtn = document.getElementById('approve-btn');

    promptInput.addEventListener('input', updateTokenCount);
    promptInput.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            if (isConversationProcessing(store.activeConvId)) return;
            handleSend();
        }
    });

    sendBtn.addEventListener('click', () => {
        if (isConversationProcessing(store.activeConvId)) {
            stopActiveConversationGeneration();
            return;
        }
        handleSend();
    });

    if (approveBtn) {
        approveBtn.addEventListener('click', () => {
            sendQuickMessage('Looks Good Go ahead');
        });
    }

    const foldersModeBtn = document.getElementById('view-mode-folders-btn');
    const recentModeBtn = document.getElementById('view-mode-recent-btn');
    if (foldersModeBtn) {
        foldersModeBtn.addEventListener('click', () => setSidebarViewMode('folders'));
    }
    if (recentModeBtn) {
        recentModeBtn.addEventListener('click', () => setSidebarViewMode('recent'));
    }

    document.getElementById('new-chat-btn').addEventListener('click', () => {
        createNewChat();
    });

    document.getElementById('new-folder-btn').addEventListener('click', () => createNewFolder());

    document.getElementById('clear-btn').addEventListener('click', () => {
        if (isConversationProcessing(store.activeConvId)) {
            alert('Please stop the current generation before clearing.');
            return;
        }
        const active = getActiveConversation();
        if (!active) return;
        showConfirmModal('Clear Current Thread', 'Are you sure you want to clear all messages in this thread?', () => {
            active.messages = [];
            active.title = 'New Chat';
            saveConversations();
            renderSidebar();
            renderChat();
            updateTokenCount();
        });
    });

    document.getElementById('clear-all-convs-btn').addEventListener('click', () => {
        if (hasAnyActiveRun()) {
            alert('Please stop all active generations before deleting chats.');
            return;
        }
        showConfirmModal('Delete All Chats', 'Are you absolutely sure you want to delete ALL conversations? This cannot be undone.', () => {
            store.conversations = [];
            store.folders = [];
            store.activeConvId = '';
            initConversations();
            saveConversations();
            renderSidebar();
            renderChat();
            updateTokenCount();
        });
    });

    document.getElementById('model-select-btn').addEventListener('click', () => openModelModal('chat'));

    const autoNameModelBtn = document.getElementById('auto-name-model-btn');
    if (autoNameModelBtn) {
        autoNameModelBtn.addEventListener('click', () => openModelModal('autoName'));
    }

    document.getElementById('close-model-modal-btn').addEventListener('click', closeModelModal);
    document.getElementById('show-hidden-models-btn').addEventListener('click', toggleShowHiddenModels);
    document.getElementById('auto-name-btn').addEventListener('click', startAutoNaming);
    document.getElementById('auto-folder-btn').addEventListener('click', startAutoFolder);

    const modelModal = document.getElementById('model-modal');
    modelModal.addEventListener('click', (e) => {
        if (e.target === modelModal) closeModelModal();
    });

    const rehabBtn = document.getElementById('rehab-btn');
    if (rehabBtn) rehabBtn.addEventListener('click', openRehabDeck);
    document.getElementById('settings-btn').addEventListener('click', openSettingsModal);
    document.getElementById('close-settings-btn').addEventListener('click', closeSettingsModal);
    document.getElementById('cancel-settings-btn').addEventListener('click', closeSettingsModal);
    document.getElementById('add-endpoint-btn').addEventListener('click', addEndpoint);
    const addGroupBtn = document.getElementById('add-provider-group-btn');
    if (addGroupBtn) {
        addGroupBtn.addEventListener('click', addProviderGroup);
    }
    document.getElementById('save-settings-btn').addEventListener('click', saveSettings);

    const settingsModal = document.getElementById('settings-modal');
    settingsModal.addEventListener('click', (e) => {
        if (e.target === settingsModal) closeSettingsModal();
    });
}

/**
 * Resolution order: backend blob -> legacy IndexedDB store -> legacy
 * localStorage key. Anything found outside the backend is re-saved.
 */
async function loadHistory() {
    let history = await loadHistoryFromBackend();
    let needsResave = history ? history.needsResave : false;

    if (!history || history.conversations.length === 0) {
        try {
            store.chatDb = await openChatDb();
            const legacyDb = await loadConversationsFromDb();
            const normalized = normalizeHistory(legacyDb);
            if (normalized && normalized.conversations.length > 0) {
                history = normalized;
                needsResave = true;
            }
        } catch (e) {
            console.warn('Legacy chat IndexedDB unavailable', e);
        }
    }

    if (!history || history.conversations.length === 0) {
        const legacyLocal = readLegacyLocalStorageConversations();
        const normalized = normalizeHistory(legacyLocal);
        if (normalized && normalized.conversations.length > 0) {
            history = normalized;
            needsResave = true;
        }
    }

    store.conversations = history ? history.conversations : [];
    store.folders = history ? history.folders : [];

    if (needsResave && store.conversations.length > 0) {
        console.log('Migrating chat history to the { folders, conversations } shape...');
        await importHistoryToBackend({ folders: store.folders, conversations: store.conversations });
    }
}

async function initializeApp() {
    // First, so the locally cached theme is in place before anything renders.
    // The inline bootstrap in index.html already painted it; this keeps the
    // store and the DOM agreeing and stamps the meta theme-color.
    initTheme();

    await initModelLimitStorage();
    applyActiveTokenLimit();

    await syncUIPreferencesFromBackend();
    // Corrects the local value only if the server disagreed.
    applyTheme(store.theme);
    await loadHistory();
    initConversations();

    wireEvents();

    await fetchModels();

    renderSidebar();
    renderChat();
    updateTokenCount();
    lucide.createIcons();

    initRealtimeSync();

    // After fetchModels, so replies can be told apart as Copilot or not. Not
    // awaited: the quota must never hold up the page, and it never rejects.
    wireCopilotQuota();
    refreshRehabSessions().then(() => {
        const active = getActiveConversation();
        if (active && !isConversationProcessing(active.id) && Array.isArray(active.messages) && active.messages.some(m => m && m.executionInfo)) {
            renderChat(true);
        }
    }).catch(e => console.warn('Could not load rehab sessions on startup', e));
}

initializeApp().catch(e => {
    console.error('Failed to initialize the chat UI', e);
});
