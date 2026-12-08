/**
 * Workbench renderers for Batch 1 Comprehension modes:
 *   - Teach-Back / Rubber Duck (`teachback`)
 *   - Hunk-by-Hunk Sign-Off (`hunk_signoff`)
 */

import { formatMarkdown } from './message.js';
import {
    buildModeCompletionBanner,
    verdictLabelAndIcon
} from './rehabModes.js';
import {
    auditTeachBack,
    askTeachBackFollowup,
    auditHunkSignoffItem
} from './rehabExaminerReview.js';

function buildTopModeStrip(exam, ctx, leftContent) {
    const strip = document.createElement('div');
    strip.className = 'px-4 py-2.5 border-b border-gb-bgLight2 bg-gb-bgDarkest flex items-center justify-between gap-2 shrink-0 flex-wrap';

    strip.appendChild(leftContent);

    const right = document.createElement('div');
    right.className = 'flex items-center gap-2 shrink-0';

    const freshBtn = document.createElement('button');
    freshBtn.type = 'button';
    freshBtn.className = 'rehab-tool-btn';
    freshBtn.innerHTML = '<i data-lucide="layout-grid" class="w-3.5 h-3.5"></i> Modes';
    freshBtn.disabled = ctx.isBusy();
    freshBtn.onclick = () => ctx.openModePicker();
    right.appendChild(freshBtn);

    strip.appendChild(right);
    return strip;
}

function renderErrorBanner(message) {
    const err = document.createElement('div');
    err.className = 'p-3 rounded-lg bg-gb-red/15 border border-gb-redAccent/40 text-xs text-gb-redAccent font-mono';
    err.textContent = message;
    return err;
}

/* =========================================================================
 * Mode: Teach-Back / Rubber Duck
 * ========================================================================= */

export function renderTeachBackWorkPane(exam, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 flex flex-col';

    const data = exam.data || (exam.data = { explanation: '', audit: null, followups: [] });
    const audit = data.audit || null;

    const leftBar = document.createElement('div');
    leftBar.className = 'flex items-center gap-2 flex-wrap';
    const badge = document.createElement('span');
    badge.className = 'rehab-tag-chip';
    badge.textContent = 'Teach-Back';
    leftBar.appendChild(badge);

    const hint = document.createElement('span');
    hint.className = 'text-xs text-gb-fgDark';
    hint.textContent = audit ? 'Audited against diff' : 'Explain the change in your own words';
    leftBar.appendChild(hint);

    wrap.appendChild(buildTopModeStrip(exam, ctx, leftBar));

    const body = document.createElement('div');
    body.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-4 scrollbar-hide';

    if (ctx.getError()) {
        body.appendChild(renderErrorBanner(ctx.getError()));
    }

    if (!audit || ctx.isEditingTeachBack()) {
        body.appendChild(buildTeachBackComposer(exam, data, ctx));
    } else {
        body.appendChild(buildTeachBackResult(exam, data, audit, ctx));
    }

    wrap.appendChild(body);
    return wrap;
}

function buildTeachBackComposer(exam, data, ctx) {
    const box = document.createElement('div');
    box.className = 'flex flex-col gap-3.5';

    const promptBox = document.createElement('div');
    promptBox.className = 'bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg p-3.5 flex flex-col gap-1.5';
    promptBox.innerHTML = '<div class="text-sm font-bold text-gb-fgLightest flex items-center gap-2"><i data-lucide="speech" class="w-4 h-4 text-gb-aquaAccent"></i> Walk through this diff like you\'re explaining it in a PR</div><p class="text-xs text-gb-fgDark leading-relaxed">Cover 3 things in 3-6 concise lines: <span class="text-gb-fgLight">what changed</span>, <span class="text-gb-fgLight">why it\'s structured this way</span>, and <span class="text-gb-fgLight">what edge cases or guards matter</span>. Toggle <span class="text-gb-purpleAccent font-semibold">Recall Mode</span> on the left for extra challenge.</p>';
    box.appendChild(promptBox);

    const draftKey = `${exam.id}:teachback`;
    const area = document.createElement('textarea');
    area.rows = 7;
    area.className = 'w-full bg-gb-bgDarkest border border-gb-bgLight2 text-gb-fgLight text-sm rounded-lg p-3.5 outline-none focus:ring-1 focus:ring-gb-blueAccent resize-y leading-relaxed';
    area.placeholder = 'Example: This diff adds bounded sanitization to normalize_session so malformed inbox files get quarantined instead of crashing startup...';
    area.value = ctx.getDraft(draftKey, data.explanation || '');
    area.disabled = ctx.isBusy();
    area.addEventListener('input', () => ctx.setDraft(draftKey, area.value));
    area.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !ctx.isBusy()) {
            e.preventDefault();
            handleAuditTeachBack(exam, area.value, ctx);
        }
    });
    box.appendChild(area);

    const actions = document.createElement('div');
    actions.className = 'flex items-center justify-between gap-2 flex-wrap';

    const leftActions = document.createElement('div');
    leftActions.className = 'flex items-center gap-2';
    if (data.audit) {
        const cancelEdit = document.createElement('button');
        cancelEdit.type = 'button';
        cancelEdit.className = 'px-3 py-2 rounded-lg bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-fgLight text-xs font-semibold border border-gb-bgLight3';
        cancelEdit.textContent = 'Back to Audit';
        cancelEdit.disabled = ctx.isBusy();
        cancelEdit.onclick = () => {
            ctx.setEditingTeachBack(false);
            ctx.render();
        };
        leftActions.appendChild(cancelEdit);
    }
    actions.appendChild(leftActions);

    const rightActions = document.createElement('div');
    rightActions.className = 'flex items-center gap-2';

    if (ctx.getBusyTask() === 'teachback_audit') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'px-3 py-2 rounded-lg bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-fgLight text-xs font-bold border border-gb-bgLight3';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.onclick = () => ctx.cancelBusy();
        rightActions.appendChild(cancelBtn);
    }

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.disabled = ctx.isBusy();
    submitBtn.className = 'px-4 py-2 rounded-lg bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
    submitBtn.innerHTML = ctx.getBusyTask() === 'teachback_audit'
        ? '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> Auditing against diff...'
        : '<i data-lucide="check-check" class="w-4 h-4"></i> Audit My Understanding';
    submitBtn.onclick = () => handleAuditTeachBack(exam, area.value, ctx);
    rightActions.appendChild(submitBtn);

    actions.appendChild(rightActions);
    box.appendChild(actions);
    return box;
}

async function handleAuditTeachBack(exam, rawText, ctx) {
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (!text) {
        ctx.setError('Write a brief explanation of the diff first.');
        ctx.render();
        return;
    }
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }
    const signal = ctx.startBusy('teachback_audit');
    try {
        const audit = await auditTeachBack(ctx.getSession(), text, modelId, { signal });
        exam.model = modelId;
        exam.data = exam.data || {};
        exam.data.explanation = text;
        exam.data.audit = audit;
        exam.status = 'completed';
        exam.completedAt = Date.now();
        ctx.clearDraft(`${exam.id}:teachback`);
        ctx.setEditingTeachBack(false);
        await ctx.saveSession();
    } catch (e) {
        if (e.name !== 'AbortError') {
            ctx.setError(e.message || 'Teach-Back audit failed.');
        }
    } finally {
        ctx.endBusy();
    }
}

function buildBucketCard(title, icon, items, cls, emptyText) {
    const card = document.createElement('div');
    card.className = `rehab-bucket ${cls}`;
    const head = document.createElement('div');
    head.className = 'rehab-bucket-head';
    head.innerHTML = `<i data-lucide="${icon}" class="w-4 h-4 shrink-0"></i><span></span><span class="ml-auto font-mono text-[11px] opacity-80">${items.length}</span>`;
    head.querySelector('span').textContent = title;
    card.appendChild(head);

    if (items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'text-xs text-gb-fgDark italic mt-1';
        empty.textContent = emptyText;
        card.appendChild(empty);
        return card;
    }
    const ul = document.createElement('ul');
    ul.className = 'list-disc pl-5 text-xs text-gb-fgLight space-y-1.5 mt-2 leading-relaxed';
    items.forEach(item => {
        const li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
    });
    card.appendChild(ul);
    return card;
}

function buildTeachBackResult(exam, data, audit, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'flex flex-col gap-3.5';

    wrap.appendChild(buildModeCompletionBanner(exam, () => ctx.openModePicker()));

    const vInfo = verdictLabelAndIcon(audit.verdict);
    const summaryBox = document.createElement('div');
    summaryBox.className = `rehab-verdict rehab-verdict-${audit.verdict || 'partial'}`;
    summaryBox.innerHTML = `<div class="flex items-center justify-between gap-2"><span class="flex items-center gap-2 font-bold text-sm"><i data-lucide="${vInfo.icon}" class="w-4 h-4"></i><span>${vInfo.label}</span></span><span class="font-mono text-xs font-bold">${typeof audit.scorePercent === 'number' ? audit.scorePercent + '%' : ''}</span></div>`;
    if (audit.summary) {
        const p = document.createElement('div');
        p.className = 'prose prose-invert prose-gruvbox max-w-none text-sm mt-2 leading-relaxed';
        p.innerHTML = formatMarkdown(audit.summary);
        summaryBox.appendChild(p);
    }
    wrap.appendChild(summaryBox);

    wrap.appendChild(buildBucketCard('Nailed', 'check-circle-2', audit.nailed || [], 'rehab-bucket-nailed', 'No verified points extracted.'));
    wrap.appendChild(buildBucketCard('Misconceptions', 'alert-octagon', audit.misconceptions || [], 'rehab-bucket-misconception', 'No factual misconceptions detected.'));
    wrap.appendChild(buildBucketCard('Blind Spots', 'eye-off', audit.blindSpots || [], 'rehab-bucket-blindspot', 'No major omissions flagged.'));

    const metaRow = document.createElement('div');
    metaRow.className = 'flex items-center justify-between gap-2 flex-wrap';

    const details = document.createElement('details');
    details.className = 'bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg overflow-hidden text-xs flex-1 min-w-[200px]';
    const sum = document.createElement('summary');
    sum.className = 'px-3 py-2 font-bold text-gb-fgMedium cursor-pointer select-none hover:bg-gb-bgLight1';
    sum.textContent = 'Your submitted walkthrough';
    const body = document.createElement('div');
    body.className = 'px-3 pb-3 pt-1 text-gb-fgMedium whitespace-pre-wrap leading-relaxed';
    body.textContent = data.explanation || '';
    details.appendChild(sum);
    details.appendChild(body);
    metaRow.appendChild(details);

    const reviseBtn = document.createElement('button');
    reviseBtn.type = 'button';
    reviseBtn.className = 'rehab-tool-btn shrink-0';
    reviseBtn.innerHTML = '<i data-lucide="pencil" class="w-3.5 h-3.5"></i> Revise & Re-Audit';
    reviseBtn.disabled = ctx.isBusy();
    reviseBtn.onclick = () => {
        ctx.setEditingTeachBack(true);
        ctx.render();
    };
    metaRow.appendChild(reviseBtn);
    wrap.appendChild(metaRow);

    wrap.appendChild(buildTeachBackFollowup(exam, data, ctx));
    return wrap;
}

function buildTeachBackFollowup(exam, data, ctx) {
    const section = document.createElement('div');
    section.className = 'border border-gb-bgLight2 rounded-lg bg-gb-bgDarkest p-3 flex flex-col gap-2.5';

    const head = document.createElement('div');
    head.className = 'text-[11px] font-bold uppercase tracking-wider text-gb-fgDark flex items-center gap-1.5';
    head.innerHTML = '<i data-lucide="messages-square" class="w-3.5 h-3.5 text-gb-blueAccent"></i> Follow Up / Clarify With Examiner';
    section.appendChild(head);

    const thread = document.createElement('div');
    thread.className = 'flex flex-col gap-2';
    (data.followups || []).forEach(turn => {
        const bubble = document.createElement('div');
        bubble.className = turn.role === 'user'
            ? 'rehab-followup-user'
            : 'rehab-followup-ai prose prose-invert prose-gruvbox max-w-none text-xs';
        if (turn.role === 'user') bubble.textContent = turn.content;
        else bubble.innerHTML = formatMarkdown(turn.content);
        thread.appendChild(bubble);
    });
    const streamSlot = document.createElement('div');
    streamSlot.id = 'rehab-tb-followup-stream';
    streamSlot.className = 'rehab-followup-ai prose prose-invert prose-gruvbox max-w-none text-xs hidden';
    thread.appendChild(streamSlot);
    section.appendChild(thread);

    const row = document.createElement('div');
    row.className = 'flex gap-2';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'form-input text-xs flex-1';
    input.placeholder = 'Ask about a blind spot or push back on a misconception...';
    input.disabled = ctx.isBusy();

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.disabled = ctx.isBusy();
    sendBtn.className = 'px-3 py-1.5 rounded bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-blueAccent border border-gb-bgLight3 text-xs font-bold shrink-0 disabled:opacity-50';
    sendBtn.textContent = ctx.getBusyTask() === 'teachback_followup' ? '...' : 'Ask';

    const send = () => {
        const msg = input.value.trim();
        if (!msg || ctx.isBusy()) return;
        input.value = '';
        handleTeachBackFollowup(exam, msg, ctx);
    };
    sendBtn.onclick = send;
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            send();
        }
    });

    row.appendChild(input);
    row.appendChild(sendBtn);
    section.appendChild(row);
    return section;
}

async function handleTeachBackFollowup(exam, userText, ctx) {
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) return;
    exam.data = exam.data || {};
    exam.data.followups = Array.isArray(exam.data.followups) ? exam.data.followups : [];
    const prior = exam.data.followups.slice();
    exam.data.followups.push({ role: 'user', content: userText });

    const signal = ctx.startBusy('teachback_followup');
    const liveSlot = document.getElementById('rehab-tb-followup-stream');
    if (liveSlot) {
        liveSlot.classList.remove('hidden');
        liveSlot.textContent = 'Thinking...';
    }
    try {
        const snapshotExam = Object.assign({}, exam, {
            data: Object.assign({}, exam.data, { followups: prior })
        });
        const reply = await askTeachBackFollowup(ctx.getSession(), snapshotExam, userText, modelId, {
            signal,
            onDelta: (soFar) => {
                const slot = document.getElementById('rehab-tb-followup-stream');
                if (slot) {
                    slot.classList.remove('hidden');
                    slot.innerHTML = formatMarkdown(soFar, { enhanceCode: false });
                }
            }
        });
        if (reply) {
            exam.data.followups.push({ role: 'assistant', content: reply });
            await ctx.saveSession();
        }
    } catch (e) {
        if (e.name !== 'AbortError') {
            ctx.setError(e.message || 'Follow-up request failed.');
        }
    } finally {
        ctx.endBusy();
    }
}

/* =========================================================================
 * Mode: Hunk-by-Hunk Sign-Off
 * ========================================================================= */

export function renderHunkSignoffWorkPane(exam, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 flex flex-col';

    const data = exam.data || (exam.data = { hunks: [] });
    const hunks = Array.isArray(data.hunks) ? data.hunks : [];

    const auditedCount = hunks.filter(h => h && h.grade).length;
    const readyCount = hunks.filter(h => h && !h.grade && (ctx.getDraft(`${exam.id}:${h.id}`, h.note || '')).trim()).length;

    const leftBar = document.createElement('div');
    leftBar.className = 'flex items-center gap-2 flex-wrap';
    const tag = document.createElement('span');
    tag.className = 'rehab-tag-chip';
    tag.textContent = 'Hunk Sign-Off';
    leftBar.appendChild(tag);

    const progress = document.createElement('span');
    progress.className = 'text-xs font-mono text-gb-fgMedium';
    progress.textContent = `${auditedCount}/${hunks.length} audited`;
    leftBar.appendChild(progress);

    const strip = buildTopModeStrip(exam, ctx, leftBar);
    const rightGroup = strip.lastElementChild;

    if (ctx.getBusyTask() === 'hunk_audit') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'rehab-tool-btn text-gb-redAccent';
        cancelBtn.textContent = ctx.getBusyLabel() || 'Cancel';
        cancelBtn.onclick = () => ctx.cancelBusy();
        rightGroup.insertBefore(cancelBtn, rightGroup.firstChild);
    } else if (readyCount > 0) {
        const auditAllBtn = document.createElement('button');
        auditAllBtn.type = 'button';
        auditAllBtn.disabled = ctx.isBusy();
        auditAllBtn.className = 'px-3 py-1 rounded-md bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
        auditAllBtn.innerHTML = `<i data-lucide="check-check" class="w-3.5 h-3.5"></i> Audit ${readyCount} Note${readyCount === 1 ? '' : 's'}`;
        auditAllBtn.onclick = () => handleAuditPendingHunks(exam, hunks, ctx);
        rightGroup.insertBefore(auditAllBtn, rightGroup.firstChild);
    }

    wrap.appendChild(strip);

    const body = document.createElement('div');
    body.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-3.5 scrollbar-hide';

    if (ctx.getError()) {
        body.appendChild(renderErrorBanner(ctx.getError()));
    }

    if (exam.status === 'completed' && exam.summary) {
        body.appendChild(buildModeCompletionBanner(exam, () => ctx.openModePicker()));
    }

    if (hunks.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tc-empty';
        empty.textContent = 'No diff hunks were found in this session.';
        body.appendChild(empty);
        wrap.appendChild(body);
        return wrap;
    }

    const intro = document.createElement('p');
    intro.className = 'text-xs text-gb-fgDark leading-relaxed';
    intro.textContent = 'Click any hunk card to jump the diff pane to it. Write 1 concise line describing what that hunk guarantees or changes, then audit individually or all at once.';
    body.appendChild(intro);

    hunks.forEach((hunk, idx) => {
        body.appendChild(buildHunkSignoffCard(exam, hunk, idx, ctx));
    });

    wrap.appendChild(body);
    return wrap;
}

function buildHunkSignoffCard(exam, hunk, idx, ctx) {
    const isActive = ctx.getActiveHunkKey() === hunk.id;
    const card = document.createElement('div');
    card.className = 'rehab-hunk-card' + (isActive ? ' rehab-hunk-card-active' : '');

    // Clickable header jumps left diff pane to this file + hunk
    const header = document.createElement('div');
    header.className = 'flex items-center justify-between gap-2 cursor-pointer select-none';
    header.onclick = () => {
        ctx.focusHunk(hunk.fileIndex, hunk.hunkIndex, hunk.id);
    };

    const left = document.createElement('div');
    left.className = 'flex items-center gap-2 min-w-0 flex-wrap';

    const idPill = document.createElement('span');
    idPill.className = 'text-[11px] font-mono font-bold text-gb-aquaAccent shrink-0';
    idPill.textContent = hunk.id || `H${idx + 1}`;
    left.appendChild(idPill);

    const fileLabel = document.createElement('span');
    fileLabel.className = 'text-xs font-mono font-bold text-gb-fgLightest truncate';
    fileLabel.textContent = (hunk.filePath || '').split('/').pop() || hunk.filePath;
    fileLabel.title = hunk.filePath;
    left.appendChild(fileLabel);

    const hunkTag = document.createElement('span');
    hunkTag.className = 'text-[10px] font-mono text-gb-fgDark truncate';
    hunkTag.textContent = hunk.header || `Hunk ${hunk.hunkIndex + 1}`;
    left.appendChild(hunkTag);

    const stats = document.createElement('span');
    stats.className = 'text-[10px] font-mono shrink-0';
    stats.innerHTML = `<span class="exec-stat-add">+${hunk.added || 0}</span> <span class="exec-stat-del">-${hunk.removed || 0}</span>`;
    left.appendChild(stats);

    header.appendChild(left);

    if (hunk.grade) {
        const vInfo = verdictLabelAndIcon(hunk.grade.verdict);
        const pill = document.createElement('span');
        pill.className = `rehab-pill ${vInfo.cls}`;
        pill.textContent = vInfo.label;
        header.appendChild(pill);
    }
    card.appendChild(header);

    if (hunk.preview) {
        const prev = document.createElement('div');
        prev.className = 'text-[11px] font-mono text-gb-fgDark truncate mt-1 bg-gb-codeBg/60 px-2 py-1 rounded border border-gb-bgLight2/60 cursor-pointer';
        prev.textContent = hunk.preview;
        prev.title = 'Jump diff pane to this hunk';
        prev.onclick = () => ctx.focusHunk(hunk.fileIndex, hunk.hunkIndex, hunk.id);
        card.appendChild(prev);
    }

    const draftKey = `${exam.id}:${hunk.id}`;
    const inputRow = document.createElement('div');
    inputRow.className = 'flex items-center gap-2 mt-2.5';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'form-input text-xs flex-1';
    input.placeholder = '1-line sign-off: what does this hunk guarantee or change?';
    input.value = ctx.getDraft(draftKey, hunk.note || '');
    input.disabled = ctx.isBusy();
    input.addEventListener('focus', () => {
        if (ctx.getActiveHunkKey() !== hunk.id) {
            ctx.focusHunk(hunk.fileIndex, hunk.hunkIndex, hunk.id, { skipRerender: true });
        }
    });
    input.addEventListener('input', () => {
        const prevEmpty = !ctx.getDraft(draftKey, hunk.note || '').trim();
        ctx.setDraft(draftKey, input.value);
        const nowEmpty = !input.value.trim();
        if (prevEmpty !== nowEmpty && !hunk.grade) {
            // Re-render only when crossing empty/non-empty so the top "Audit N Notes" button updates.
            ctx.render();
        }
    });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !ctx.isBusy()) {
            e.preventDefault();
            handleAuditSingleHunk(exam, hunk, input.value, ctx);
        }
    });

    const auditBtn = document.createElement('button');
    auditBtn.type = 'button';
    auditBtn.disabled = ctx.isBusy();
    auditBtn.className = 'px-2.5 py-1.5 rounded bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-blueAccent border border-gb-bgLight3 text-xs font-bold shrink-0 disabled:opacity-50';
    auditBtn.textContent = hunk.grade ? 'Re-Audit' : 'Audit';
    auditBtn.onclick = () => handleAuditSingleHunk(exam, hunk, input.value, ctx);

    inputRow.appendChild(input);
    inputRow.appendChild(auditBtn);
    card.appendChild(inputRow);

    if (hunk.grade) {
        const fb = document.createElement('div');
        fb.className = `mt-2.5 p-2.5 rounded-lg text-xs leading-relaxed border rehab-verdict-${hunk.grade.verdict || 'partial'}`;
        const main = document.createElement('div');
        main.className = 'text-gb-fgLight';
        main.textContent = hunk.grade.feedback || '';
        fb.appendChild(main);
        if (hunk.grade.missedDetail) {
            const miss = document.createElement('div');
            miss.className = 'text-gb-fgMedium mt-1 font-mono text-[11px]';
            miss.textContent = `Missed detail: ${hunk.grade.missedDetail}`;
            fb.appendChild(miss);
        }
        card.appendChild(fb);
    }

    return card;
}

async function handleAuditSingleHunk(exam, hunk, rawNote, ctx) {
    const note = typeof rawNote === 'string' ? rawNote.trim() : '';
    if (!note) {
        ctx.setError(`Write a 1-line sign-off note for ${hunk.id} first.`);
        ctx.render();
        return;
    }
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }
    const signal = ctx.startBusy('hunk_audit', `Auditing ${hunk.id}...`);
    try {
        hunk.note = note;
        const grade = await auditHunkSignoffItem(ctx.getSession(), hunk, modelId, { signal });
        hunk.grade = grade;
        exam.model = modelId;
        ctx.clearDraft(`${exam.id}:${hunk.id}`);
        await ctx.saveSession();
    } catch (e) {
        if (e.name !== 'AbortError') {
            ctx.setError(e.message || `Failed auditing ${hunk.id}.`);
        }
    } finally {
        ctx.endBusy();
    }
}

async function handleAuditPendingHunks(exam, hunks, ctx) {
    const pending = hunks.filter(h => h && !h.grade && ctx.getDraft(`${exam.id}:${h.id}`, h.note || '').trim());
    if (pending.length === 0) return;
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }

    const signal = ctx.startBusy('hunk_audit', `Auditing 1/${pending.length}...`);
    try {
        for (let i = 0; i < pending.length; i++) {
            if (signal.aborted) break;
            const hunk = pending[i];
            ctx.setBusyLabel(`Auditing ${i + 1}/${pending.length}...`);
            hunk.note = ctx.getDraft(`${exam.id}:${hunk.id}`, hunk.note || '').trim();
            const grade = await auditHunkSignoffItem(ctx.getSession(), hunk, modelId, { signal });
            hunk.grade = grade;
            exam.model = modelId;
            ctx.clearDraft(`${exam.id}:${hunk.id}`);
            await ctx.saveSession();
        }
    } catch (e) {
        if (e.name !== 'AbortError') {
            ctx.setError(e.message || 'Failed auditing hunks.');
        }
    } finally {
        ctx.endBusy();
    }
}
