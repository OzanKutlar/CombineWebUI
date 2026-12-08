/**
 * Workbench renderers for Batch 2 Interactive Line-Anchored modes:
 *   - PR Reviewer ("Attack the Diff", `pr_review`)
 *   - Line Spotlight ("Click-to-Interrogate", `spotlight`)
 */

import { formatMarkdown } from './message.js';
import { verdictLabelAndIcon } from './rehabModes.js';
import { makeDiffLineKey } from './rehabDiff.js';
import {
    replyAsPrAuthor,
    verifyLineSpotlight,
    probeLineSpotlight
} from './rehabExaminerReview.js';

const PROBE_PRESETS = Object.freeze([
    { label: 'What breaks if deleted?', prompt: 'What concrete bug or failure happens if we delete this line?' },
    { label: 'Edge cases here?', prompt: 'What edge-case inputs or states hit this line, and how does it behave?' },
    { label: 'Why written this way?', prompt: 'Why is this line structured this way instead of a simpler alternative?' },
    { label: 'Trace an input', prompt: 'Trace one concrete input through this line and show what value/branch results.' }
]);

function buildTopStrip(tagText, metaNode, rightButtons, ctx) {
    const strip = document.createElement('div');
    strip.className = 'px-4 py-2.5 border-b border-gb-bgLight2 bg-gb-bgDarkest flex items-center justify-between gap-2 shrink-0 flex-wrap';

    const left = document.createElement('div');
    left.className = 'flex items-center gap-2 flex-wrap min-w-0';
    const tag = document.createElement('span');
    tag.className = 'rehab-tag-chip';
    tag.textContent = tagText;
    left.appendChild(tag);
    if (metaNode) left.appendChild(metaNode);
    strip.appendChild(left);

    const right = document.createElement('div');
    right.className = 'flex items-center gap-2 shrink-0';
    (rightButtons || []).forEach(btn => right.appendChild(btn));

    const modesBtn = document.createElement('button');
    modesBtn.type = 'button';
    modesBtn.className = 'rehab-tool-btn';
    modesBtn.innerHTML = '<i data-lucide="layout-grid" class="w-3.5 h-3.5"></i> Modes';
    modesBtn.disabled = ctx.isBusy();
    modesBtn.onclick = () => ctx.openModePicker();
    right.appendChild(modesBtn);

    strip.appendChild(right);
    return strip;
}

function renderErrorBanner(message) {
    const err = document.createElement('div');
    err.className = 'p-3 rounded-lg bg-gb-red/15 border border-gb-redAccent/40 text-xs text-gb-redAccent font-mono';
    err.textContent = message;
    return err;
}

function formatLineBadge(target) {
    const shortFile = (target.filePath || '').split('/').pop() || target.filePath;
    const num = target.lineNum ? `L${target.lineNum}` : `H${(target.hunkIndex || 0) + 1}`;
    return `${shortFile} · ${num}`;
}

function buildTargetSnippetCard(target, onClear) {
    const card = document.createElement('div');
    card.className = 'bg-gb-bgDarkest border border-gb-blueAccent/45 rounded-lg p-3 flex flex-col gap-1.5';

    const top = document.createElement('div');
    top.className = 'flex items-center justify-between gap-2';
    const lbl = document.createElement('span');
    lbl.className = 'text-[11px] font-mono font-bold text-gb-aquaAccent truncate';
    lbl.textContent = formatLineBadge(target);
    top.appendChild(lbl);

    if (onClear) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'text-gb-fgDark hover:text-gb-fgLightest';
        clearBtn.title = 'Clear line selection';
        clearBtn.innerHTML = '<i data-lucide="x" class="w-3.5 h-3.5"></i>';
        clearBtn.onclick = onClear;
        top.appendChild(clearBtn);
    }
    card.appendChild(top);

    const code = document.createElement('div');
    code.className = 'text-xs font-mono text-gb-fgLightest bg-gb-codeBg px-2.5 py-1.5 rounded border border-gb-bgLight2 overflow-x-auto whitespace-pre';
    code.textContent = `${target.lineSign || ' '}${target.lineText || ''}`;
    card.appendChild(code);
    return card;
}

/* =========================================================================
 * Mode: PR Reviewer ("Attack the Diff")
 * ========================================================================= */

export function renderPrReviewWorkPane(exam, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 flex flex-col';

    const data = exam.data || (exam.data = { threads: [] });
    const threads = Array.isArray(data.threads) ? data.threads : [];
    const flaggedCount = threads.filter(t => t && t.status === 'flagged').length;
    const resolvedCount = threads.filter(t => t && t.status === 'resolved').length;

    const meta = document.createElement('span');
    meta.className = 'text-xs font-mono text-gb-fgMedium';
    meta.textContent = `${threads.length} comment${threads.length === 1 ? '' : 's'}${flaggedCount ? ` · ${flaggedCount} bug flag` : ''}${resolvedCount ? ` · ${resolvedCount} resolved` : ''}`;

    const rightBtns = [];
    if (threads.length > 0) {
        const finishBtn = document.createElement('button');
        finishBtn.type = 'button';
        finishBtn.disabled = ctx.isBusy();
        const isDone = exam.status === 'completed';
        finishBtn.className = isDone
            ? 'rehab-tool-btn text-gb-greenAccent'
            : 'px-3 py-1 rounded-md bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
        finishBtn.innerHTML = isDone
            ? '<i data-lucide="check-circle-2" class="w-3.5 h-3.5"></i> Reviewed'
            : '<i data-lucide="check" class="w-3.5 h-3.5"></i> Finish Review';
        finishBtn.onclick = async () => {
            exam.status = isDone ? 'in_progress' : 'completed';
            exam.completedAt = exam.status === 'completed' ? Date.now() : null;
            await ctx.saveSession();
            ctx.render();
        };
        rightBtns.push(finishBtn);
    }

    wrap.appendChild(buildTopStrip('PR Reviewer', meta, rightBtns, ctx));

    const body = document.createElement('div');
    body.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-4 scrollbar-hide';

    if (ctx.getError()) {
        body.appendChild(renderErrorBanner(ctx.getError()));
    }

    const selected = ctx.getSelectedLine();
    if (selected) {
        body.appendChild(buildNewPrCommentBox(exam, selected, ctx));
    } else {
        const tip = document.createElement('div');
        tip.className = 'bg-gb-bgDarkest border border-dashed border-gb-bgLight3 rounded-lg p-3.5 flex items-center gap-2.5 text-xs text-gb-fgMedium';
        tip.innerHTML = '<i data-lucide="mouse-pointer-click" class="w-4 h-4 text-gb-aquaAccent shrink-0"></i><span>Click any line in the diff on the left to pin an inline review comment and challenge the PR author.</span>';
        body.appendChild(tip);
    }

    if (threads.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'text-xs text-gb-fgDark text-center py-6';
        empty.textContent = 'No inline review comments yet. Look for edge cases, missing bounds, unclear naming, or risky state mutations.';
        body.appendChild(empty);
    } else {
        const list = document.createElement('div');
        list.className = 'flex flex-col gap-3';
        // Show most recent / active line threads first
        const ordered = threads.slice().reverse();
        ordered.forEach(thread => list.appendChild(buildPrThreadCard(exam, thread, ctx)));
        body.appendChild(list);
    }

    wrap.appendChild(body);
    return wrap;
}

function buildNewPrCommentBox(exam, selected, ctx) {
    const box = document.createElement('div');
    box.className = 'flex flex-col gap-2.5';
    box.appendChild(buildTargetSnippetCard(selected, () => {
        ctx.setSelectedLine(null);
        ctx.render();
    }));

    const draftKey = `${exam.id}:pr_new:${selected.lineKey}`;
    const area = document.createElement('textarea');
    area.rows = 3;
    area.className = 'w-full bg-gb-bgDarkest border border-gb-bgLight2 text-gb-fgLight text-xs rounded-lg p-3 outline-none focus:ring-1 focus:ring-gb-blueAccent resize-y leading-relaxed';
    area.placeholder = 'Write your inline review comment (e.g., "What happens if this input is empty or None?")... Ctrl+Enter to send.';
    area.value = ctx.getDraft(draftKey, '');
    area.disabled = ctx.isBusy();
    area.addEventListener('input', () => ctx.setDraft(draftKey, area.value));
    area.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !ctx.isBusy()) {
            e.preventDefault();
            handleCreatePrThread(exam, selected, area.value, ctx);
        }
    });
    box.appendChild(area);

    const row = document.createElement('div');
    row.className = 'flex justify-end gap-2';
    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.disabled = ctx.isBusy();
    sendBtn.className = 'px-3.5 py-1.5 rounded-lg bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
    sendBtn.innerHTML = '<i data-lucide="send" class="w-3.5 h-3.5"></i> Post Comment & Ask Author';
    sendBtn.onclick = () => handleCreatePrThread(exam, selected, area.value, ctx);
    row.appendChild(sendBtn);
    box.appendChild(row);
    return box;
}

async function handleCreatePrThread(exam, selected, rawComment, ctx) {
    const comment = typeof rawComment === 'string' ? rawComment.trim() : '';
    if (!comment) {
        ctx.setError('Write a review comment before posting.');
        ctx.render();
        return;
    }
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }

    exam.data = exam.data || { threads: [] };
    exam.data.threads = Array.isArray(exam.data.threads) ? exam.data.threads : [];

    const thread = {
        id: `T${Date.now().toString(36)}`,
        fileIndex: selected.fileIndex,
        filePath: selected.filePath,
        hunkIndex: selected.hunkIndex,
        lineIndex: selected.lineIndex,
        lineKey: selected.lineKey,
        lineNum: selected.lineNum,
        lineSign: selected.lineSign,
        lineText: selected.lineText,
        status: 'open',
        messages: [{ role: 'user', content: comment }]
    };
    exam.data.threads.push(thread);
    ctx.clearDraft(`${exam.id}:pr_new:${selected.lineKey}`);
    ctx.setSelectedLine(null);

    await streamPrAuthorReply(exam, thread, comment, modelId, ctx, true);
}

async function streamPrAuthorReply(exam, thread, userComment, modelId, ctx, alreadyAppended) {
    const prior = alreadyAppended ? thread.messages.slice(0, -1) : thread.messages.slice();
    if (!alreadyAppended) {
        thread.messages.push({ role: 'user', content: userComment });
    }
    const signal = ctx.startBusy(`pr_reply:${thread.id}`);
    const slotId = `rehab-pr-stream-${thread.id}`;
    const liveSlot = document.getElementById(slotId);
    if (liveSlot) {
        liveSlot.classList.remove('hidden');
        liveSlot.textContent = 'PR Author is replying...';
    }
    try {
        const snapshotThread = Object.assign({}, thread, { messages: prior });
        const reply = await replyAsPrAuthor(ctx.getSession(), snapshotThread, userComment, modelId, {
            signal,
            onDelta: (soFar) => {
                const slot = document.getElementById(slotId);
                if (slot) {
                    slot.classList.remove('hidden');
                    slot.innerHTML = formatMarkdown(soFar, { enhanceCode: false });
                }
            }
        });
        if (reply) {
            thread.messages.push({ role: 'assistant', content: reply });
            exam.model = modelId;
            await ctx.saveSession();
        }
    } catch (e) {
        if (e.name !== 'AbortError') {
            ctx.setError(e.message || 'PR Author reply failed.');
        }
    } finally {
        ctx.endBusy();
    }
}

function buildPrThreadCard(exam, thread, ctx) {
    const selected = ctx.getSelectedLine();
    const isFocused = selected && selected.lineKey === thread.lineKey;
    const card = document.createElement('div');
    card.className = 'rehab-thread-card' + (isFocused ? ' rehab-thread-card-active' : '');

    const head = document.createElement('div');
    head.className = 'flex items-center justify-between gap-2 flex-wrap';

    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'text-xs font-mono font-bold text-gb-aquaAccent hover:underline flex items-center gap-1.5 min-w-0';
    jumpBtn.innerHTML = '<i data-lucide="map-pin" class="w-3.5 h-3.5 shrink-0"></i><span class="truncate"></span>';
    jumpBtn.querySelector('span').textContent = formatLineBadge(thread);
    jumpBtn.onclick = () => ctx.focusLine(thread.fileIndex, thread.lineKey);
    head.appendChild(jumpBtn);

    const controls = document.createElement('div');
    controls.className = 'flex items-center gap-1.5 shrink-0';

    const flagBtn = document.createElement('button');
    flagBtn.type = 'button';
    flagBtn.disabled = ctx.isBusy();
    flagBtn.className = 'rehab-tool-btn' + (thread.status === 'flagged' ? ' text-gb-redAccent border-gb-redAccent/60' : '');
    flagBtn.innerHTML = '<i data-lucide="flag" class="w-3 h-3"></i> Bug Flag';
    flagBtn.onclick = async () => {
        thread.status = thread.status === 'flagged' ? 'open' : 'flagged';
        await ctx.saveSession();
        ctx.render();
    };
    controls.appendChild(flagBtn);

    const resBtn = document.createElement('button');
    resBtn.type = 'button';
    resBtn.disabled = ctx.isBusy();
    resBtn.className = 'rehab-tool-btn' + (thread.status === 'resolved' ? ' text-gb-greenAccent border-gb-greenAccent/60' : '');
    resBtn.innerHTML = '<i data-lucide="check" class="w-3 h-3"></i> Resolved';
    resBtn.onclick = async () => {
        thread.status = thread.status === 'resolved' ? 'open' : 'resolved';
        await ctx.saveSession();
        ctx.render();
    };
    controls.appendChild(resBtn);

    head.appendChild(controls);
    card.appendChild(head);

    if (thread.lineText) {
        const snippet = document.createElement('div');
        snippet.className = 'text-[11px] font-mono text-gb-fgDark bg-gb-codeBg/80 px-2 py-1 rounded border border-gb-bgLight2/60 truncate mt-1.5 cursor-pointer';
        snippet.textContent = `${thread.lineSign || ' '}${thread.lineText}`;
        snippet.onclick = () => ctx.focusLine(thread.fileIndex, thread.lineKey);
        card.appendChild(snippet);
    }

    const msgs = document.createElement('div');
    msgs.className = 'flex flex-col gap-2 mt-2.5';
    (thread.messages || []).forEach(turn => {
        const bubble = document.createElement('div');
        bubble.className = turn.role === 'user'
            ? 'rehab-followup-user'
            : 'rehab-followup-ai prose prose-invert prose-gruvbox max-w-none text-xs';
        if (turn.role === 'user') bubble.textContent = turn.content;
        else bubble.innerHTML = formatMarkdown(turn.content);
        msgs.appendChild(bubble);
    });
    const streamSlot = document.createElement('div');
    streamSlot.id = `rehab-pr-stream-${thread.id}`;
    streamSlot.className = 'rehab-followup-ai prose prose-invert prose-gruvbox max-w-none text-xs hidden';
    msgs.appendChild(streamSlot);
    card.appendChild(msgs);

    const replyRow = document.createElement('div');
    replyRow.className = 'flex gap-2 mt-2.5';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'form-input text-xs flex-1';
    input.placeholder = 'Push back or ask a follow-up...';
    input.disabled = ctx.isBusy();

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.disabled = ctx.isBusy();
    sendBtn.className = 'px-3 py-1.5 rounded bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-blueAccent border border-gb-bgLight3 text-xs font-bold shrink-0 disabled:opacity-50';
    sendBtn.textContent = ctx.getBusyTask() === `pr_reply:${thread.id}` ? '...' : 'Reply';

    const send = () => {
        const text = input.value.trim();
        if (!text || ctx.isBusy()) return;
        const modelId = ctx.resolveModel(exam.model);
        if (!modelId) {
            ctx.setError('Select an Examiner model first.');
            ctx.render();
            return;
        }
        input.value = '';
        streamPrAuthorReply(exam, thread, text, modelId, ctx, false);
    };
    sendBtn.onclick = send;
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            send();
        }
    });

    replyRow.appendChild(input);
    replyRow.appendChild(sendBtn);
    card.appendChild(replyRow);

    return card;
}

/* =========================================================================
 * Mode: Line Spotlight (Click-to-Interrogate)
 * ========================================================================= */

export function renderSpotlightWorkPane(exam, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 flex flex-col';

    const data = exam.data || (exam.data = { totalHunks: 0, exploredHunks: [], entries: [] });
    const explored = Array.isArray(data.exploredHunks) ? data.exploredHunks : [];
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const totalHunks = Math.max(data.totalHunks || 0, explored.length);
    const pct = totalHunks > 0 ? Math.min(100, Math.round((explored.length / totalHunks) * 100)) : 0;

    const progressWrap = document.createElement('div');
    progressWrap.className = 'flex items-center gap-2';
    const progressLbl = document.createElement('span');
    progressLbl.className = 'text-xs font-mono text-gb-fgMedium';
    progressLbl.textContent = `Hunks explored ${explored.length}/${totalHunks}`;
    const track = document.createElement('div');
    track.className = 'rehab-progress-track';
    const fill = document.createElement('div');
    fill.className = 'rehab-progress-fill';
    fill.style.width = `${pct}%`;
    track.appendChild(fill);
    progressWrap.appendChild(progressLbl);
    progressWrap.appendChild(track);

    const rightBtns = [];
    if (entries.length > 0) {
        const isDone = exam.status === 'completed';
        const doneBtn = document.createElement('button');
        doneBtn.type = 'button';
        doneBtn.disabled = ctx.isBusy();
        doneBtn.className = isDone
            ? 'rehab-tool-btn text-gb-greenAccent'
            : 'px-3 py-1 rounded-md bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
        doneBtn.innerHTML = isDone
            ? '<i data-lucide="check-circle-2" class="w-3.5 h-3.5"></i> Completed'
            : '<i data-lucide="check" class="w-3.5 h-3.5"></i> Complete';
        doneBtn.onclick = async () => {
            exam.status = isDone ? 'in_progress' : 'completed';
            exam.completedAt = exam.status === 'completed' ? Date.now() : null;
            await ctx.saveSession();
            ctx.render();
        };
        rightBtns.push(doneBtn);
    }

    wrap.appendChild(buildTopStrip('Line Spotlight', progressWrap, rightBtns, ctx));

    const body = document.createElement('div');
    body.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-4 scrollbar-hide';

    if (ctx.getError()) {
        body.appendChild(renderErrorBanner(ctx.getError()));
    }

    const selected = ctx.getSelectedLine();
    if (selected) {
        body.appendChild(buildSpotlightComposer(exam, selected, ctx));
    } else {
        const tip = document.createElement('div');
        tip.className = 'bg-gb-bgDarkest border border-dashed border-gb-bgLight3 rounded-lg p-3.5 flex items-center gap-2.5 text-xs text-gb-fgMedium';
        tip.innerHTML = '<i data-lucide="crosshair" class="w-4 h-4 text-gb-purpleAccent shrink-0"></i><span>Click any line in the left diff pane to either <strong>Verify your read</strong> or <strong>Probe what it does</strong>.</span>';
        body.appendChild(tip);
    }

    const liveProbe = document.createElement('div');
    liveProbe.id = 'rehab-spotlight-stream';
    liveProbe.className = 'rehab-followup-ai prose prose-invert prose-gruvbox max-w-none text-xs hidden';
    body.appendChild(liveProbe);

    if (entries.length > 0) {
        const logHead = document.createElement('div');
        logHead.className = 'text-[11px] font-bold uppercase tracking-wider text-gb-fgDark pt-1';
        logHead.textContent = `Spotlight Log (${entries.length})`;
        body.appendChild(logHead);

        const list = document.createElement('div');
        list.className = 'flex flex-col gap-2.5';
        entries.slice().reverse().forEach(entry => list.appendChild(buildSpotlightEntryCard(entry, ctx)));
        body.appendChild(list);
    }

    wrap.appendChild(body);
    return wrap;
}

function buildSpotlightComposer(exam, selected, ctx) {
    const box = document.createElement('div');
    box.className = 'flex flex-col gap-3';
    box.appendChild(buildTargetSnippetCard(selected, () => {
        ctx.setSelectedLine(null);
        ctx.render();
    }));

    const tab = ctx.getSpotlightTab();
    const tabs = document.createElement('div');
    tabs.className = 'flex gap-1.5';
    [
        ['verify', 'Verify My Read', 'check-circle-2'],
        ['probe', 'Probe This Line', 'help-circle']
    ].forEach(([id, label, icon]) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'prune-chip flex-1 flex items-center justify-center gap-1.5' + (tab === id ? ' prune-chip-active' : '');
        btn.innerHTML = `<i data-lucide="${icon}" class="w-3.5 h-3.5"></i><span>${label}</span>`;
        btn.disabled = ctx.isBusy();
        btn.onclick = () => {
            ctx.setSpotlightTab(id);
            ctx.render();
        };
        tabs.appendChild(btn);
    });
    box.appendChild(tabs);

    if (tab === 'verify') {
        const draftKey = `${exam.id}:sp_verify:${selected.lineKey}`;
        const area = document.createElement('textarea');
        area.rows = 3;
        area.className = 'w-full bg-gb-bgDarkest border border-gb-bgLight2 text-gb-fgLight text-xs rounded-lg p-3 outline-none focus:ring-1 focus:ring-gb-blueAccent resize-y leading-relaxed';
        area.placeholder = 'I think this line is here because... (Ctrl+Enter to verify)';
        area.value = ctx.getDraft(draftKey, '');
        area.disabled = ctx.isBusy();
        area.addEventListener('input', () => ctx.setDraft(draftKey, area.value));
        area.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !ctx.isBusy()) {
                e.preventDefault();
                handleSpotlightVerify(exam, selected, area.value, ctx);
            }
        });
        box.appendChild(area);

        const row = document.createElement('div');
        row.className = 'flex justify-end gap-2';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.disabled = ctx.isBusy();
        btn.className = 'px-3.5 py-1.5 rounded-lg bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
        btn.innerHTML = ctx.getBusyTask() === 'spotlight_verify'
            ? '<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i> Checking...'
            : '<i data-lucide="check-check" class="w-3.5 h-3.5"></i> Verify My Read';
        btn.onclick = () => handleSpotlightVerify(exam, selected, area.value, ctx);
        row.appendChild(btn);
        box.appendChild(row);
    } else {
        const chips = document.createElement('div');
        chips.className = 'flex flex-wrap gap-1.5';
        PROBE_PRESETS.forEach(preset => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.disabled = ctx.isBusy();
            chip.className = 'rehab-probe-chip';
            chip.textContent = preset.label;
            chip.onclick = () => handleSpotlightProbe(exam, selected, preset.prompt, ctx);
            chips.appendChild(chip);
        });
        box.appendChild(chips);

        const row = document.createElement('div');
        row.className = 'flex gap-2';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'form-input text-xs flex-1';
        input.placeholder = 'Or ask anything specific about this line...';
        input.disabled = ctx.isBusy();

        const askBtn = document.createElement('button');
        askBtn.type = 'button';
        askBtn.disabled = ctx.isBusy();
        askBtn.className = 'px-3.5 py-1.5 rounded-lg bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold shrink-0 disabled:opacity-50';
        askBtn.textContent = ctx.getBusyTask() === 'spotlight_probe' ? '...' : 'Probe';

        const send = () => {
            const q = input.value.trim();
            if (!q || ctx.isBusy()) return;
            input.value = '';
            handleSpotlightProbe(exam, selected, q, ctx);
        };
        askBtn.onclick = send;
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                send();
            }
        });
        row.appendChild(input);
        row.appendChild(askBtn);
        box.appendChild(row);
    }

    return box;
}

function markHunkExplored(exam, selected) {
    exam.data = exam.data || { totalHunks: 0, exploredHunks: [], entries: [] };
    if (!Array.isArray(exam.data.exploredHunks)) exam.data.exploredHunks = [];
    const key = `${selected.fileIndex}:${selected.hunkIndex}`;
    if (!exam.data.exploredHunks.includes(key)) {
        exam.data.exploredHunks.push(key);
    }
}

async function handleSpotlightVerify(exam, selected, rawHypothesis, ctx) {
    const hypothesis = typeof rawHypothesis === 'string' ? rawHypothesis.trim() : '';
    if (!hypothesis) {
        ctx.setError('Write what you think this line does first.');
        ctx.render();
        return;
    }
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }

    const signal = ctx.startBusy('spotlight_verify');
    try {
        const grade = await verifyLineSpotlight(ctx.getSession(), selected, hypothesis, modelId, { signal });
        markHunkExplored(exam, selected);
        exam.data.entries = Array.isArray(exam.data.entries) ? exam.data.entries : [];
        exam.data.entries.push({
            id: `S${Date.now().toString(36)}`,
            kind: 'verify',
            fileIndex: selected.fileIndex,
            filePath: selected.filePath,
            hunkIndex: selected.hunkIndex,
            lineIndex: selected.lineIndex,
            lineKey: selected.lineKey,
            lineNum: selected.lineNum,
            lineSign: selected.lineSign,
            lineText: selected.lineText,
            prompt: hypothesis,
            grade
        });
        exam.model = modelId;
        ctx.clearDraft(`${exam.id}:sp_verify:${selected.lineKey}`);
        await ctx.saveSession();
    } catch (e) {
        if (e.name !== 'AbortError') {
            ctx.setError(e.message || 'Verification failed.');
        }
    } finally {
        ctx.endBusy();
    }
}

async function handleSpotlightProbe(exam, selected, question, ctx) {
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }
    const signal = ctx.startBusy('spotlight_probe');
    const liveSlot = document.getElementById('rehab-spotlight-stream');
    if (liveSlot) {
        liveSlot.classList.remove('hidden');
        liveSlot.textContent = 'Analyzing line...';
    }
    try {
        const answer = await probeLineSpotlight(ctx.getSession(), selected, question, modelId, {
            signal,
            onDelta: (soFar) => {
                const slot = document.getElementById('rehab-spotlight-stream');
                if (slot) {
                    slot.classList.remove('hidden');
                    slot.innerHTML = formatMarkdown(soFar, { enhanceCode: false });
                }
            }
        });
        if (answer) {
            markHunkExplored(exam, selected);
            exam.data.entries = Array.isArray(exam.data.entries) ? exam.data.entries : [];
            exam.data.entries.push({
                id: `S${Date.now().toString(36)}`,
                kind: 'probe',
                fileIndex: selected.fileIndex,
                filePath: selected.filePath,
                hunkIndex: selected.hunkIndex,
                lineIndex: selected.lineIndex,
                lineKey: selected.lineKey,
                lineNum: selected.lineNum,
                lineSign: selected.lineSign,
                lineText: selected.lineText,
                prompt: question,
                answer
            });
            exam.model = modelId;
            await ctx.saveSession();
        }
    } catch (e) {
        if (e.name !== 'AbortError') {
            ctx.setError(e.message || 'Probe request failed.');
        }
    } finally {
        ctx.endBusy();
    }
}

function buildSpotlightEntryCard(entry, ctx) {
    const card = document.createElement('div');
    card.className = 'rehab-thread-card';

    const head = document.createElement('div');
    head.className = 'flex items-center justify-between gap-2';

    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'text-xs font-mono font-bold text-gb-aquaAccent hover:underline flex items-center gap-1.5 min-w-0';
    jumpBtn.innerHTML = '<i data-lucide="crosshair" class="w-3.5 h-3.5 shrink-0"></i><span class="truncate"></span>';
    jumpBtn.querySelector('span').textContent = formatLineBadge(entry);
    jumpBtn.onclick = () => ctx.focusLine(entry.fileIndex, entry.lineKey);
    head.appendChild(jumpBtn);

    if (entry.kind === 'verify' && entry.grade) {
        const vInfo = verdictLabelAndIcon(entry.grade.verdict);
        const pill = document.createElement('span');
        pill.className = `rehab-pill ${vInfo.cls}`;
        pill.textContent = vInfo.label;
        head.appendChild(pill);
    } else {
        const pill = document.createElement('span');
        pill.className = 'rehab-pill rehab-pill-neutral';
        pill.textContent = 'Probe';
        head.appendChild(pill);
    }
    card.appendChild(head);

    const qDiv = document.createElement('div');
    qDiv.className = 'text-xs font-semibold text-gb-fgLightest mt-1.5';
    qDiv.textContent = entry.prompt || '';
    card.appendChild(qDiv);

    if (entry.kind === 'verify' && entry.grade) {
        const fb = document.createElement('div');
        fb.className = 'text-xs text-gb-fgMedium mt-1.5 leading-relaxed';
        fb.textContent = entry.grade.feedback || '';
        card.appendChild(fb);
        if (entry.grade.clarification) {
            const cl = document.createElement('div');
            cl.className = 'text-[11px] font-mono text-gb-aquaAccent mt-1';
            cl.textContent = entry.grade.clarification;
            card.appendChild(cl);
        }
    } else if (entry.answer) {
        const ans = document.createElement('div');
        ans.className = 'prose prose-invert prose-gruvbox max-w-none text-xs mt-1.5 leading-relaxed';
        ans.innerHTML = formatMarkdown(entry.answer);
        card.appendChild(ans);
    }

    return card;
}

/** Builds per-line pin markers for the left diff pane in PR Review or Spotlight mode. */
export function buildInteractiveLineMarkers(exam, filePath) {
    const markers = new Map();
    if (!exam || !exam.data) return markers;

    if (exam.mode === 'pr_review') {
        const threads = Array.isArray(exam.data.threads) ? exam.data.threads : [];
        const grouped = new Map();
        threads.forEach(t => {
            if (!t || t.filePath !== filePath) return;
            const key = t.lineKey || makeDiffLineKey(t.filePath, t.hunkIndex, t.lineIndex);
            const cur = grouped.get(key) || { count: 0, flagged: false, resolvedAll: true };
            cur.count++;
            if (t.status === 'flagged') cur.flagged = true;
            if (t.status !== 'resolved') cur.resolvedAll = false;
            grouped.set(key, cur);
        });
        grouped.forEach((info, key) => {
            const tone = info.flagged ? 'flag' : (info.resolvedAll ? 'strong' : 'info');
            markers.set(key, {
                tone,
                label: info.flagged ? `! ${info.count}` : `${info.count}`
            });
        });
    } else if (exam.mode === 'spotlight') {
        const entries = Array.isArray(exam.data.entries) ? exam.data.entries : [];
        entries.forEach(e => {
            if (!e || e.filePath !== filePath) return;
            const key = e.lineKey || makeDiffLineKey(e.filePath, e.hunkIndex, e.lineIndex);
            const tone = e.kind === 'verify' && e.grade ? (e.grade.verdict || 'info') : 'info';
            const label = e.kind === 'verify' && e.grade
                ? (e.grade.verdict === 'strong' ? 'OK' : (e.grade.verdict === 'partial' ? '~' : 'X'))
                : '?';
            markers.set(key, { tone, label });
        });
    }
    return markers;
}

export function buildExploredHunksSet(exam, fileIndex) {
    const set = new Set();
    if (!exam || exam.mode !== 'spotlight' || !exam.data) return set;
    const list = Array.isArray(exam.data.exploredHunks) ? exam.data.exploredHunks : [];
    const prefix = `${fileIndex}:`;
    list.forEach(key => {
        if (typeof key === 'string' && key.startsWith(prefix)) {
            const idx = Number(key.slice(prefix.length));
            if (!Number.isNaN(idx)) set.add(idx);
        }
    });
    return set;
}
