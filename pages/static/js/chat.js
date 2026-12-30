import { store, getActiveConversation, isSubChat, touchConversation, sanitizeGenerationPrefs } from './storage.js';
import { countTokens, applyActiveTokenLimit, updateTokenCount, learnModelTokenLimitFromError } from './tokens.js';
import { createMessageElement, formatMarkdown } from './message.js';
import { createRepoChatGeneratorElement, applyPendingSubChatContext, retrySubChatFetch, getSubChatStatus, maybeAutoFetchSelect } from './agentMode.js';
import { saveHistory, renderSidebar, switchToConversation } from './sidebar.js';
import { handlePrunePayload } from './prune.js';
import { handleExecutionPayload } from './execution.js';
import { handleSelectPayload } from './selectPayload.js';
import { handleTaskPayload } from './taskPayload.js';
import { isStreamingModel } from './models.js';
import { extractReasoningDelta, splitInlineThinking, getInlineTags, buildReplayHistory } from './reasoning.js';
import { renderChatNav, scrollToMessageTop } from './chatNav.js';
import {
    MAX_CONCURRENT_RUNS,
    registerRun,
    unregisterRun,
    isVariantInFlight,
    getActiveRunCount,
    getConversationRuns,
    isConversationProcessing,
    canRunAtSlot,
    abortRun,
    abortConversationRuns,
    markConversationUnread
} from './activeRuns.js';
import {
    MAX_VARIANTS,
    ensureVariants,
    addVariant,
    getVariantCount,
    getActiveVariantIndex,
    getVariantVid,
    findVariantTarget,
    replaceVariantFields
} from './messageTree.js';
import { removeBranchByVid, withBranchChange } from './branchOps.js';
import { buildOutgoingMessages, recordSend } from './pruneCache.js';
import { composePrompt, clearStaged } from './composer.js';
import {
    createTimingSample,
    estimatePromptTokens,
    markTimingChunk,
    closeTimingSample,
    buildTimingStats,
    shouldPaintTiming,
    timingLabel,
    timingDetail
} from './timing.js';

// Upper bound on reader.read() calls for one streamed reply. Far above any
// real response; it only stops a misbehaving server from spinning forever.
const MAX_STREAM_READS = 2000000;

const STREAM_CONTENT_CLASS = 'prose prose-invert prose-gruvbox max-w-none text-sm break-words leading-relaxed';

export function updateHeaderTitle() {
    const active = getActiveConversation();
    const titleEl = document.getElementById('header-chat-title');
    const backBtn = document.getElementById('subchat-back-btn');
    const badgeEl = document.getElementById('subchat-badge');
    const title = (active && active.title) ? active.title : 'New Chat';

    if (titleEl) {
        titleEl.textContent = title;
        titleEl.title = title;
    }
    const sub = isSubChat(active);
    if (badgeEl) {
        badgeEl.classList.toggle('hidden', !sub);
        badgeEl.title = (sub && active.megaTaskName) ? `Task Division: ${active.megaTaskName}` : 'Sub-Chat';
    }
    if (backBtn) {
        backBtn.classList.toggle('hidden', !sub || !active.parentConvId);
        if (sub && active.parentConvId) {
            backBtn.title = `Back to parent chat: ${active.parentTitle || 'Parent Chat'}`;
            backBtn.onclick = () => switchToConversation(active.parentConvId);
        } else {
            backBtn.onclick = null;
        }
    }
    document.title = `${title} - CombineWebUI`;
}

// ES imports are hoisted, so this one works here; it can move up with the others.
import { COMPLETION_FINISHED_EVENT } from './config.js';

export function renderChat(preserveScroll = false) {
    const chatContainer = document.getElementById('chat-container');
    if (!chatContainer) return;

    updateHeaderTitle();

    // Captured before the wipe so in-place edits do not yank the view downward.
    const oldScroll = chatContainer.scrollTop;
    chatContainer.innerHTML = '';

    const active = getActiveConversation();
    if (isSubChat(active) && active.pendingContext && active.messages.length === 0) {
        applyPendingSubChatContext(active);
    }
    const history = active ? active.messages : [];

    if (history.length === 0) {
        const empty = document.createElement('div');
        if (isSubChat(active)) {
            empty.className = 'flex flex-col items-center justify-center h-full text-gb-bgLight3 gap-4 mt-10 px-4 w-full max-w-2xl animate-fade-in-up';
            empty.appendChild(buildSubChatEmptyState(active));
        } else {
            const repoGen = createRepoChatGeneratorElement();
            if (repoGen) {
                empty.className = 'repo-gen-empty-shell my-auto w-full max-w-[960px] px-2 py-2 flex flex-col items-stretch';
                empty.appendChild(repoGen);
            } else {
                empty.className = 'flex flex-col items-center justify-center h-full text-gb-bgLight3 gap-4 mt-10 px-4 w-full max-w-2xl animate-fade-in-up';
                empty.innerHTML = '<i data-lucide="message-square-dashed" class="w-16 h-16 opacity-50"></i><p class="font-medium text-gb-fgDark">No chat history. Start a conversation below.</p>';
            }
        }
        chatContainer.appendChild(empty);
    } else {
        history.forEach((msg, i) => {
            chatContainer.appendChild(createMessageElement(msg, i));
        });
    }

    if (preserveScroll) {
        chatContainer.scrollTop = oldScroll;
    } else {
        chatContainer.scrollTop = chatContainer.scrollHeight;
    }
    renderChatNav();
    lucide.createIcons();
}

function buildSubChatEmptyState(subChat) {
    const card = document.createElement('div');
    card.className = 'repo-gen-card';

    const status = getSubChatStatus(subChat);
    const head = document.createElement('div');
    head.className = 'flex items-center gap-2 text-sm font-bold text-gb-fgLightest';

    const desc = document.createElement('p');
    desc.className = 'text-xs text-gb-fgDark leading-relaxed';

    if (status === 'loading') {
        head.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 text-gb-aquaAccent animate-spin"></i><span>Preparing Sub-Chat Context…</span>';
        desc.textContent = 'Asking combineCopy --agent to resolve the files and assemble the prompt into the composer.';
    } else if (status === 'error') {
        head.innerHTML = '<i data-lucide="alert-triangle" class="w-4 h-4 text-gb-redAccent"></i><span>Could Not Fetch Files</span>';
        desc.textContent = subChat.subChatError || 'The repo agent failed to prepare this sub-task.';
    } else if (status === 'no-agent') {
        head.innerHTML = '<i data-lucide="plug-zap" class="w-4 h-4 text-gb-yellowAccent"></i><span>Agent Not Connected</span>';
        desc.textContent = 'The sub-task prompt is ready in the composer. Connect combineCopy --agent and click Fetch Files to pull in the context automatically.';
    } else {
        head.innerHTML = '<i data-lucide="list-tree" class="w-4 h-4 text-gb-purpleAccent"></i><span>Sub-Chat Ready</span>';
        const count = typeof subChat.subChatFilesCount === 'number' ? subChat.subChatFilesCount : null;
        desc.textContent = count !== null
            ? `Loaded ${count.toLocaleString()} file${count === 1 ? '' : 's'} and the sub-task prompt into the composer. Review and press Send.`
            : 'This isolated Sub-Chat is hidden from All Chats. Review the prompt in the composer and press Send.';
    }

    card.append(head, desc);

    if (status === 'error' || status === 'no-agent') {
        const actions = document.createElement('div');
        actions.className = 'flex items-center gap-2 pt-1';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'repo-gen-fetch-btn';
        retryBtn.innerHTML = '<i data-lucide="refresh-cw" class="w-4 h-4"></i><span>Fetch Files</span>';
        retryBtn.onclick = () => retrySubChatFetch(subChat);
        actions.appendChild(retryBtn);
        card.appendChild(actions);
    }

    return card;
}

function maxConcurrentAlert() {
    alert(`Maximum of ${MAX_CONCURRENT_RUNS} concurrent generations reached. Please stop or wait for one to finish.`);
}

async function sendUserMessage(text) {
    applyActiveTokenLimit();
    if (countTokens(text) > store.activeTokenLimit) return false;

    const active = getActiveConversation();
    if (!active || isConversationProcessing(active.id)) return false;
    if (getActiveRunCount() >= MAX_CONCURRENT_RUNS) {
        maxConcurrentAlert();
        return false;
    }

    // Stamped at send time so the token counter can bucket usage by day.
    active.messages.push({ role: 'user', content: text, ts: Date.now() });
    updateTokenCount();
    touchConversation(active.id);
    renderSidebar();

    await triggerAPI(active);
    return true;
}

export async function handleSend() {
    const promptInput = document.getElementById('prompt-input');
    if (!promptInput) return;

    // With a pasted payload staged, the box holds only the request; the full
    // payload is rebuilt around it here.
    const text = composePrompt(promptInput.value).trim();
    if (!text) return;

    applyActiveTokenLimit();
    if (countTokens(text) > store.activeTokenLimit) return;

    const active = getActiveConversation();
    if (!active || isConversationProcessing(active.id)) return;
    if (getActiveRunCount() >= MAX_CONCURRENT_RUNS) {
        maxConcurrentAlert();
        return;
    }

    promptInput.value = '';
    clearStaged();
    await sendUserMessage(text);
}

export async function sendQuickMessage(rawText) {
    if (isConversationProcessing(store.activeConvId)) return;
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (!text) return;
    await sendUserMessage(text);
}

/** Syncs Send/Stop and Approve controls strictly to the currently viewed chat. */
export function syncProcessingUI() {
    const sendBtn = document.getElementById('send-btn');
    const approveBtn = document.getElementById('approve-btn');
    if (!sendBtn || !approveBtn) return;

    const activeRuns = getConversationRuns(store.activeConvId);
    const isProcessing = activeRuns.length > 0;

    if (isProcessing) {
        sendBtn.disabled = false;
        sendBtn.classList.remove('opacity-50', 'cursor-not-allowed');
        const label = activeRuns.length > 1 ? `Stop (${activeRuns.length})` : 'Stop';
        sendBtn.innerHTML = `<i data-lucide="square" class="w-5 h-5 text-gb-bgDarkest fill-current"></i> ${label}`;
        sendBtn.title = activeRuns.length > 1
            ? `Stop generation (${activeRuns.length} responses running in this chat)`
            : 'Stop generation for this chat';
        sendBtn.classList.remove('bg-gb-blue', 'hover:bg-gb-blueAccent');
        sendBtn.classList.add('bg-gb-red', 'hover:bg-gb-redAccent');
        approveBtn.disabled = true;
        approveBtn.classList.add('opacity-50', 'cursor-not-allowed');
    } else {
        sendBtn.classList.add('bg-gb-blue', 'hover:bg-gb-blueAccent');
        sendBtn.classList.remove('bg-gb-red', 'hover:bg-gb-redAccent');
        sendBtn.innerHTML = '<i data-lucide="send" class="w-5 h-5 text-gb-bgDarkest"></i> Send';
        sendBtn.title = 'Send prompt (Ctrl+Enter)';
        approveBtn.disabled = false;
        approveBtn.classList.remove('opacity-50', 'cursor-not-allowed');
    }
    try {
        lucide.createIcons({ root: sendBtn });
    } catch (e) {
        console.warn('Failed to render send button icon', e);
    }
}

/** Stops all in-flight requests in a specific conversation. */
export function stopConversationGeneration(convId) {
    return abortConversationRuns(convId);
}

/**
 * Stops the currently viewed in-flight variant when racing multiple responses
 * in the active chat; otherwise stops all in-flight runs in the active chat.
 */
export function stopActiveConversationGeneration() {
    const conv = getActiveConversation();
    if (!conv) return 0;
    const runs = getConversationRuns(conv.id);
    if (runs.length === 0) return 0;

    const slot = conv.messages[runs[0].index];
    const visibleVid = slot ? getVariantVid(slot, getActiveVariantIndex(slot)) : '';
    if (visibleVid && isVariantInFlight(visibleVid)) {
        return abortRun(visibleVid) ? 1 : 0;
    }
    return abortConversationRuns(conv.id);
}

/**
 * Updates the thinking panel in place during streaming. Full re-renders would
 * collapse the panel and reset scroll on every delta.
 */
function updateThinkingPanel(index, traceText) {
    const panel = document.getElementById(`thinking-panel-${index}`);
    if (!panel) return;

    const trace = (traceText || '').trim();
    if (!trace) {
        panel.classList.add('hidden');
        return;
    }

    const prefs = store.thinkingPrefs || {};
    if (prefs.show !== false) panel.classList.remove('hidden');

    const body = document.getElementById(`thinking-body-${index}`);
    // Only pay for markdown parsing while the panel is actually open. A
    // collapsed panel renders from msg.reasoning when it is expanded.
    if (body && !body.classList.contains('hidden')) {
        const wasAtBottom = body.scrollHeight - body.clientHeight <= body.scrollTop + 40;
        // Code block chrome is skipped mid-stream; the post-run render
        // reformats with it enabled.
        body.innerHTML = formatMarkdown(trace, { enhanceCode: false });
        if (wasAtBottom) body.scrollTop = body.scrollHeight;
    }

    const meta = document.getElementById(`thinking-meta-${index}`);
    if (meta) meta.textContent = `~${countTokens(trace).toLocaleString()} tok`;

    const preview = document.getElementById(`thinking-preview-${index}`);
    if (preview) preview.textContent = trace.replace(/\s+/g, ' ').slice(-140);
}

/**
 * Repaints the speed strip in place. No re-render, so scroll position and the
 * selected response tab both survive a mid-stream update.
 */
function paintTimingFooter(index, stats) {
    const row = document.getElementById(`msg-timing-${index}`);
    if (!row) return;

    const label = timingLabel(stats);
    // Empty means no rate yet, which leaves the strip absent rather than blank.
    if (!label) return;

    const detail = timingDetail(stats);
    const text = row.querySelector('.timing-text');
    if (text) {
        text.textContent = label;
        text.title = detail;
    }
    row.title = detail;
    row.classList.remove('hidden');
}

/** Throttled live update, so a fast stream cannot drive a DOM write per delta. */
function paintStreamTiming(sink, timing) {
    if (!shouldPaintTiming(timing, Date.now())) return;
    paintTimingFooter(sink.index, buildTimingStats(timing));
}

/**
 * Persists the final snapshot before the render that displays it. Never throws:
 * a telemetry failure must not cost the user a reply they already paid for.
 */
function applyTimingPatch(conv, index, vid, timing, streaming) {
    if (!timing) return;
    try {
        const stats = closeTimingSample(timing, { streaming });
        if (!stats) return;
        const target = findVariantTarget(conv, index, vid);
        // An errored variant keeps its error body and no timing, and an abort
        // that captured nothing has already removed the variant entirely.
        if (!target || target.isError) return;
        target.timing = stats;
    } catch (e) {
        console.warn('Failed to record reply timing', e);
    }
}

/**
 * Where one in-flight response writes. Every write re-resolves the variant by
 * vid, so the reply keeps landing in the right place after the user switches
 * tabs mid-stream, and the DOM is only painted while that variant is on screen.
 */
function createVariantSink(conv, index, vid) {
    return {
        index,
        vid,
        patch(fields) {
            const target = findVariantTarget(conv, index, vid);
            if (target) Object.assign(target, fields);
            return target;
        },
        visibleContentEl() {
            if (store.activeConvId !== conv.id) return null;
            const el = document.getElementById(`msg-content-${index}`);
            return (el && el.dataset.vid === vid) ? el : null;
        }
    };
}

function paintContent(el, text, chatContainer) {
    el.className = STREAM_CONTENT_CLASS;
    el.innerHTML = formatMarkdown(text, { enhanceCode: false });
    if (!chatContainer) return;
    const atBottom = chatContainer.scrollHeight - chatContainer.clientHeight <= chatContainer.scrollTop + 100;
    if (atBottom) chatContainer.scrollTop = chatContainer.scrollHeight;
}

/** Folds one SSE line into the accumulator. Returns true when text changed. */
function applySseLine(line, acc) {
    if (acc.done || !line.startsWith('data: ')) return false;
    const dataStr = line.slice(6);
    if (dataStr === '[DONE]') {
        acc.done = true;
        return false;
    }

    let parsed;
    try {
        parsed = JSON.parse(dataStr);
    } catch (e) {
        // Expected for keep-alives and partial chunks; nothing to apply.
        return false;
    }

    const choice = (parsed && Array.isArray(parsed.choices)) ? parsed.choices[0] : null;
    const delta = (choice && choice.delta) || {};
    let updated = false;

    const reasoningDelta = extractReasoningDelta(delta);
    if (reasoningDelta) {
        acc.reasoning += reasoningDelta;
        updated = true;
    }
    if (typeof delta.content === 'string' && delta.content) {
        acc.raw += delta.content;
        updated = true;
    }
    return updated;
}

function paintStreamProgress(sink, acc, inlineTags, chatContainer, timing) {
    // Streaming mode lets a dangling open tag be treated as an in-progress
    // thought. Reconciled once the stream drains.
    const split = splitInlineThinking(acc.raw, acc.reasoning, inlineTags, { streaming: true });
    const trace = split.extractedThink.trim();
    const content = split.cleanContent;

    // Fed from the same post-parse text the panel shows, so the rate and the
    // `~N tok` badge can never describe different amounts of thinking.
    if (timing) markTimingChunk(timing, trace, content);

    const traceChanged = trace !== acc.lastTrace;
    const contentChanged = content !== acc.lastContent;
    if (!traceChanged && !contentChanged) return;

    acc.lastTrace = trace;
    acc.lastContent = content;
    sink.patch({ reasoning: trace, content });

    const el = sink.visibleContentEl();
    if (!el) return;
    try {
        if (traceChanged) updateThinkingPanel(sink.index, trace);
        if (contentChanged && content) paintContent(el, content, chatContainer);
        if (timing) paintStreamTiming(sink, timing);
    } catch (e) {
        // A paint failure must not kill the request; the final render repaints.
        console.warn('Failed to paint a streamed delta', e);
    }
}

/** Reads an SSE response into the variant behind `sink`. */
async function consumeStream(res, sink, inlineTags, chatContainer, timing) {
    if (!res.body || typeof res.body.getReader !== 'function') {
        throw new Error('The server returned a streaming response with no readable body.');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const acc = { raw: '', reasoning: '', done: false, lastTrace: '', lastContent: '' };
    let buffer = '';
    let drained = false;

    for (let reads = 0; reads < MAX_STREAM_READS; reads++) {
        const { value, done } = await reader.read();
        if (done) {
            drained = true;
            break;
        }
        buffer += decoder.decode(value, { stream: true });

        // Each pass shortens the buffer, so this ends once no newline is left.
        let boundary = buffer.indexOf('\n');
        while (boundary !== -1) {
            const line = buffer.slice(0, boundary).trim();
            buffer = buffer.slice(boundary + 1);
            if (applySseLine(line, acc)) paintStreamProgress(sink, acc, inlineTags, chatContainer, timing);
            boundary = buffer.indexOf('\n');
        }
    }

    if (!drained) {
        reader.cancel().catch(e => console.warn('Failed to cancel an over-long stream', e));
        throw new Error('The response stream exceeded the maximum number of reads.');
    }

    // The stream is over, so an open tag that never closed was never a
    // thought. Re-parse strictly and hand that text back to the content.
    const finalSplit = splitInlineThinking(acc.raw, acc.reasoning, inlineTags);
    const reasoning = finalSplit.extractedThink.trim();
    sink.patch({ reasoning, content: finalSplit.cleanContent });
    if (sink.visibleContentEl()) updateThinkingPanel(sink.index, reasoning);
}

/**
 * Reads a single non-streamed JSON response, used when the model's endpoint
 * has streaming turned off in Settings.
 */
async function consumeSingleResponse(res, sink, inlineTags, chatContainer, timing) {
    const data = await res.json();
    const choice = (data && Array.isArray(data.choices)) ? data.choices[0] : null;
    const message = (choice && choice.message) ? choice.message : {};
    const rawOutput = typeof message.content === 'string' ? message.content : '';

    // Same extraction the stream uses: structured reasoning fields first, then
    // any inline <think> block lifted out of the visible content.
    const split = splitInlineThinking(rawOutput, extractReasoningDelta(message), inlineTags);
    const trace = split.extractedThink.trim();
    // One chunk, so the whole body lands at once. This records the token counts
    // only; closeTimingSample drops the instants it stamps, leaving the full
    // request as a single generation window.
    markTimingChunk(timing, trace, split.cleanContent);
    sink.patch({ reasoning: trace, content: split.cleanContent });

    const el = sink.visibleContentEl();
    if (!el) return;
    updateThinkingPanel(sink.index, trace);
    // The post-run render repaints regardless; this only stops a blank flash.
    // Where the view ends up is decided by finishRun, same as for streams.
    if (split.cleanContent) paintContent(el, split.cleanContent, null);
}

/** A response body can only be read once, so it is read as text and parsed. */
async function readErrorMessage(res) {
    const fallback = `Server returned HTTP ${res.status}`;
    let text = '';
    try {
        text = await res.text();
    } catch (e) {
        console.warn('Could not read the error response body', e);
        return fallback;
    }
    if (!text) return fallback;

    try {
        const data = JSON.parse(text);
        if (data && data.error && data.error.message) return data.error.message;
        return JSON.stringify(data, null, 2);
    } catch (e) {
        // Not JSON: the raw body is the most useful message available.
        return text;
    }
}

function buildCompletionPayload(model, replayHistory, useStream) {
    const prefs = sanitizeGenerationPrefs(store.generationPrefs);
    const body = {
        model,
        messages: replayHistory,
        stream: useStream
    };
    if (prefs.maxOutputTokens !== null) {
        body.max_tokens = prefs.maxOutputTokens;
    }
    if (prefs.maxThinkingTokens !== null) {
        body.thinking = { type: 'enabled', budget_tokens: prefs.maxThinkingTokens };
    }
    if (prefs.reasoningEffort) {
        body.reasoning_effort = prefs.reasoningEffort;
    }
    return body;
}

async function requestCompletion(model, replayHistory, useStream, signal) {
    const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildCompletionPayload(model, replayHistory, useStream)),
        signal
    });

    if (!res.ok) {
        throw new Error(await readErrorMessage(res));
    }
    return res;
}

async function handleRunFailure(conv, index, vid, model, err) {
    if (err && err.name === 'AbortError') {
        // Only discard when nothing was captured. A run stopped mid-reasoning
        // still has a trace worth keeping.
        const target = findVariantTarget(conv, index, vid);
        const hasAnything = Boolean(target)
            && (Boolean(target.content) || Boolean((target.reasoning || '').trim()));
        if (target && !hasAnything) removeBranchByVid(conv, index, vid);
        return true;
    }

    const message = (err && err.message) ? err.message : String(err);
    try {
        await learnModelTokenLimitFromError(message, model);
    } catch (learnErr) {
        console.warn('Could not learn a token limit from the error', learnErr);
    }
    // Only this response turns red; its siblings are untouched.
    replaceVariantFields(conv, index, vid, { content: message, model, isError: true, ts: Date.now() });
    return false;
}

/**
 * Parses payloads on a finished response. Execution info is stored on the
 * variant wherever it lives. Prunes are applied only if the response is still
 * on screen; a hidden one is picked up by the branch replay when switched to.
 */
function finalizeVariant(conv, index, vid) {
    const target = findVariantTarget(conv, index, vid);
    if (!target || target.isError) return;

    const pathView = conv.messages.slice(0, index).concat([target]);
    handleExecutionPayload(target, pathView);
    // Parsed once here and cached; rendering only reads selectInfo / taskInfo.
    handleSelectPayload(target);
    handleTaskPayload(target);
    if (target === conv.messages[index]) {
        // Fresh: a file the user restored by hand is pruned again only when a
        // new reply asks for it, never by a replay of an old one.
        handlePrunePayload(target, conv, { fresh: true });
    }
}

/**
 * Glides up to the top of a reply that just finished on screen. Deferred a
 * frame so the post-run render, icons and code block chrome are laid out
 * before anything is measured.
 */
function scheduleScrollToReplyTop(conv, index) {
    const run = () => {
        // The user may have switched threads in the frame since.
        if (store.activeConvId !== conv.id) return;
        try {
            scrollToMessageTop(index, { onlyIfAbove: true });
        } catch (e) {
            console.warn('Failed to scroll to the finished reply', e);
        }
    };

    if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(run);
    } else {
        run();
    }
}

function finishRun(conv, index, vid, wasAborted) {
    try {
        finalizeVariant(conv, index, vid);
    } catch (e) {
        console.error('Failed to post-process the response', e);
    }

    const stillExists = store.conversations.some(c => c.id === conv.id);
    const target = findVariantTarget(conv, index, vid);
    const isActiveConv = store.activeConvId === conv.id;
    const onScreen = isActiveConv && Boolean(target) && target === conv.messages[index];

    if (stillExists) {
        if (!wasAborted && target && !target.isError && target === conv.messages[index]) {
            try {
                maybeAutoFetchSelect(conv, target, index);
            } catch (autoErr) {
                console.warn('Auto-fetch SELECT failed', autoErr);
            }
        }
        touchConversation(conv.id);
        saveHistory(conv);
        if (isActiveConv) {
            // Keep wherever the stream left the view; jumping to the bottom here
            // is what used to strand the reader at the end of the reply.
            renderChat(true);
        } else if (!wasAborted && target) {
            markConversationUnread(conv.id);
            renderSidebar();
        }
    } else {
        renderSidebar();
    }

    syncProcessingUI();
    if (isActiveConv) {
        updateTokenCount();
        if (onScreen) scheduleScrollToReplyTop(conv, index);
    }
    // Lets the Copilot quota refresh after a metered reply.
    window.dispatchEvent(new CustomEvent(COMPLETION_FINISHED_EVENT, {
        detail: { model: (target && typeof target.model === 'string') ? target.model : '' }
    }));
}

/** One request, written into the variant identified by vid. */
async function runCompletion(conv, index, vid, model) {
    const chatContainer = document.getElementById('chat-container');
    const inlineTags = getInlineTags();
    // Per-endpoint preference from Settings. Copilot models are always true.
    const useStream = isStreamingModel(model);
    const sink = createVariantSink(conv, index, vid);
    const controller = new AbortController();

    if (!registerRun({ convId: conv.id, index, vid, model, controller })) {
        removeBranchByVid(conv, index, vid);
        maxConcurrentAlert();
        return;
    }

    saveHistory(conv);
    if (store.activeConvId === conv.id) {
        renderChat();
    }
    syncProcessingUI();

    // Declared outside the try so the finally block can close it whatever
    // happened. Stays null on a path that never reached the request.
    let timing = null;
    let wasAborted = false;

    try {
        const prefix = conv.messages.slice(0, index);
        const sentAt = Date.now();
        // Prunes are resolved per model here, so a warm cache keeps its prefix.
        const outgoing = buildOutgoingMessages(conv, prefix, model, sentAt);
        // Recorded on the response so the token counter bills what was sent.
        sink.patch({ sentPrunedIdx: outgoing.sentPrunedIdx });
        // Counted from the exact messages going out, so a pruned turn reports
        // the context it actually sent rather than the full thread.
        timing = createTimingSample(sentAt, estimatePromptTokens(outgoing.messages));
        const replayHistory = buildReplayHistory(outgoing.messages, model);
        const res = await requestCompletion(model, replayHistory, useStream, controller.signal);
        // The upstream has read the prompt by now, so its cache holds this form.
        recordSend(conv, prefix, model, outgoing, sentAt);
        if (useStream) {
            await consumeStream(res, sink, inlineTags, chatContainer, timing);
        } else {
            await consumeSingleResponse(res, sink, inlineTags, chatContainer, timing);
        }
    } catch (e) {
        wasAborted = await handleRunFailure(conv, index, vid, model, e);
    } finally {
        unregisterRun(vid);
        // Before finishRun, whose renderChat reads the snapshot off the message.
        applyTimingPatch(conv, index, vid, timing, useStream);
        finishRun(conv, index, vid, wasAborted);
    }
}

/** Appends a new assistant turn and generates it with the selected model. */
export async function triggerAPI(targetConv = null) {
    const conv = (targetConv && targetConv.id) ? targetConv : getActiveConversation();
    if (!conv || isConversationProcessing(conv.id)) return;
    if (getActiveRunCount() >= MAX_CONCURRENT_RUNS) {
        maxConcurrentAlert();
        return;
    }

    // Captured up front so a later model switch cannot mislabel the reply.
    const model = store.selectedModel;
    const index = conv.messages.length;
    const slot = { role: 'assistant', content: '', model, reasoning: '', ts: Date.now() };
    ensureVariants(slot);
    conv.messages.push(slot);

    await runCompletion(conv, index, getVariantVid(slot, 0), model);
}

/**
 * Generates one more response for an existing assistant turn, as a sibling of
 * the replies already there. Multiple models may race on the same slot
 * concurrently; other turns stay blocked until those runs settle.
 */
export async function addModelResponse(index, modelId) {
    if (typeof modelId !== 'string' || !modelId) return false;

    const conv = getActiveConversation();
    if (!conv || !Array.isArray(conv.messages)) return false;
    const slot = conv.messages[index];
    if (!slot || slot.role !== 'assistant') return false;

    if (!canRunAtSlot(conv.id, index)) {
        if (getActiveRunCount() >= MAX_CONCURRENT_RUNS) {
            maxConcurrentAlert();
        } else {
            alert('Please stop the current generation on the active turn before adding a response to a different turn.');
        }
        return false;
    }

    if (getVariantCount(slot) >= MAX_VARIANTS) {
        alert(`This turn already has the maximum of ${MAX_VARIANTS} responses.`);
        return false;
    }

    let vid = '';
    withBranchChange(conv, index, () => {
        vid = addVariant(conv, index, { content: '', model: modelId, reasoning: '', ts: Date.now() });
        return Boolean(vid);
    });
    if (!vid) return false;

    touchConversation(conv.id);
    renderSidebar();
    await runCompletion(conv, index, vid, modelId);
    return true;
}
