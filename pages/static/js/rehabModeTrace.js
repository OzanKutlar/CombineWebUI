/**
 * Workbench renderers for Batch 4 Execution & Data-Flow Tracing modes:
 *   - Dry-Run Tracer ("Mental Compiler", `tracer`)
 *   - Follow-the-Value ("Cross-File Data-Flow Chain", `dataflow`)
 */

import { formatMarkdown } from './message.js';
import {
    buildModeCompletionBanner,
    verdictLabelAndIcon
} from './rehabModes.js';
import {
    gradeDryRunCase,
    askDryRunFollowup,
    gradeDataFlowStage
} from './rehabExaminerTrace.js';

const KIND_META = Object.freeze({
    happy: { label: 'Happy Path', cls: 'rehab-pill-strong' },
    edge: { label: 'Edge Case', cls: 'rehab-pill-partial' },
    weird: { label: 'Weird / Adversarial', cls: 'rehab-pill-missed' }
});

function renderErrorBanner(message) {
    const err = document.createElement('div');
    err.className = 'p-3 rounded-lg bg-gb-red/15 border border-gb-redAccent/40 text-xs text-gb-redAccent font-mono';
    err.textContent = message;
    return err;
}

/* =========================================================================
 * Mode: Dry-Run Tracer ("Mental Compiler")
 * ========================================================================= */

export function renderTracerWorkPane(exam, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 flex flex-col';

    const data = exam.data || (exam.data = { cases: [] });
    const cases = Array.isArray(data.cases) ? data.cases : [];
    const safeIdx = Math.max(0, Math.min(ctx.getTraceCaseIdx(), Math.max(0, cases.length - 1)));
    ctx.setTraceCaseIdx(safeIdx);

    // Top stepper strip
    const strip = document.createElement('div');
    strip.className = 'px-4 py-2.5 border-b border-gb-bgLight2 bg-gb-bgDarkest flex items-center justify-between gap-2 shrink-0 flex-wrap';

    const steps = document.createElement('div');
    steps.className = 'flex items-center gap-1.5 flex-wrap';
    cases.forEach((c, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        let cls = 'rehab-step';
        if (idx === safeIdx) cls += ' rehab-step-active';
        if (c.grade) cls += ` rehab-step-${c.grade.verdict}`;
        btn.className = cls;
        const kindShort = c.kind ? (c.kind[0].toUpperCase() + c.kind.slice(1)) : `Case ${idx + 1}`;
        btn.textContent = `${c.id} · ${kindShort}`;
        btn.onclick = () => {
            ctx.setTraceCaseIdx(idx);
            ctx.setError('');
            if (c.file) ctx.focusFileByPath(c.file);
            else ctx.render();
        };
        steps.appendChild(btn);
    });
    strip.appendChild(steps);

    const modesBtn = document.createElement('button');
    modesBtn.type = 'button';
    modesBtn.className = 'rehab-tool-btn';
    modesBtn.innerHTML = '<i data-lucide="layout-grid" class="w-3.5 h-3.5"></i> Modes';
    modesBtn.disabled = ctx.isBusy();
    modesBtn.onclick = () => ctx.openModePicker();
    strip.appendChild(modesBtn);
    wrap.appendChild(strip);

    const body = document.createElement('div');
    body.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-4 scrollbar-hide';

    if (ctx.getError()) {
        body.appendChild(renderErrorBanner(ctx.getError()));
    }

    if (exam.status === 'completed' && exam.summary) {
        body.appendChild(buildModeCompletionBanner(exam, () => ctx.openModePicker()));
    }

    const activeCase = cases[safeIdx];
    if (activeCase) {
        body.appendChild(buildDryRunCaseCard(exam, cases, activeCase, safeIdx, ctx));
    } else {
        const empty = document.createElement('div');
        empty.className = 'tc-empty';
        empty.textContent = 'No Dry-Run cases found in this session.';
        body.appendChild(empty);
    }

    wrap.appendChild(body);
    return wrap;
}

function buildDryRunCaseCard(exam, cases, tc, idx, ctx) {
    const card = document.createElement('div');
    card.className = 'flex flex-col gap-4';

    const metaRow = document.createElement('div');
    metaRow.className = 'flex flex-wrap items-center gap-2';

    const km = KIND_META[tc.kind] || KIND_META.edge;
    const kindPill = document.createElement('span');
    kindPill.className = `rehab-pill ${km.cls}`;
    kindPill.textContent = km.label;
    metaRow.appendChild(kindPill);

    if (tc.file) {
        const fileBtn = document.createElement('button');
        fileBtn.type = 'button';
        fileBtn.className = 'rehab-tool-btn font-mono';
        fileBtn.innerHTML = '<i data-lucide="file-code" class="w-3 h-3 text-gb-aquaAccent"></i><span></span>';
        fileBtn.querySelector('span').textContent = tc.file;
        fileBtn.onclick = () => ctx.focusFileByPath(tc.file);
        metaRow.appendChild(fileBtn);
    }

    if (tc.target) {
        const sym = document.createElement('span');
        sym.className = 'rehab-tag-chip';
        sym.textContent = tc.target;
        metaRow.appendChild(sym);
    }
    card.appendChild(metaRow);

    const inputBox = document.createElement('div');
    inputBox.className = 'bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg overflow-hidden';
    const inHead = document.createElement('div');
    inHead.className = 'px-3 py-1.5 border-b border-gb-bgLight2 text-[10px] font-bold uppercase tracking-wider text-gb-aquaAccent';
    inHead.textContent = 'Concrete Input / State';
    const inPre = document.createElement('pre');
    inPre.className = 'p-3 text-xs font-mono text-gb-fgLightest bg-gb-codeBg overflow-x-auto whitespace-pre-wrap leading-relaxed';
    inPre.textContent = tc.input || '';
    inputBox.appendChild(inHead);
    inputBox.appendChild(inPre);
    card.appendChild(inputBox);

    const askEl = document.createElement('div');
    askEl.className = 'text-sm font-bold text-gb-fgLightest leading-relaxed';
    askEl.textContent = tc.ask || 'Predict the outcome.';
    card.appendChild(askEl);

    if (!tc.grade) {
        card.appendChild(buildDryRunComposer(exam, tc, ctx));
    } else {
        card.appendChild(buildDryRunResult(exam, cases, tc, idx, ctx));
    }
    return card;
}

function buildDryRunComposer(exam, tc, ctx) {
    const box = document.createElement('div');
    box.className = 'flex flex-col gap-3';

    const draftKey = `${exam.id}:${tc.id}`;
    const area = document.createElement('textarea');
    area.rows = 4;
    area.className = 'w-full bg-gb-bgDarkest border border-gb-bgLight2 text-gb-fgLight text-sm rounded-lg p-3 outline-none focus:ring-1 focus:ring-gb-blueAccent resize-y leading-relaxed';
    area.placeholder = 'Predict the exact return value, state mutation, or branch taken (1-3 concise lines). Ctrl+Enter to verify...';
    area.value = ctx.getDraft(draftKey, tc.prediction || '');
    area.disabled = ctx.isBusy();
    area.addEventListener('input', () => ctx.setDraft(draftKey, area.value));
    area.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !ctx.isBusy()) {
            e.preventDefault();
            handleGradeDryRun(exam, tc, area.value, false, ctx);
        }
    });
    box.appendChild(area);

    const actions = document.createElement('div');
    actions.className = 'flex items-center justify-between gap-2 flex-wrap';

    const skipBtn = document.createElement('button');
    skipBtn.type = 'button';
    skipBtn.disabled = ctx.isBusy();
    skipBtn.className = 'px-3 py-2 rounded-lg bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-fgDark hover:text-gb-fgLight text-xs font-semibold border border-gb-bgLight3 disabled:opacity-50';
    skipBtn.textContent = 'Skip & Reveal Trace';
    skipBtn.onclick = () => handleGradeDryRun(exam, tc, '', true, ctx);

    const right = document.createElement('div');
    right.className = 'flex items-center gap-2';
    if (ctx.getBusyTask() === 'tracer_grade') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'px-3 py-2 rounded-lg bg-gb-bgLight1 text-gb-fgLight text-xs font-bold border border-gb-bgLight3';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.onclick = () => ctx.cancelBusy();
        right.appendChild(cancelBtn);
    }

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.disabled = ctx.isBusy();
    submitBtn.className = 'px-4 py-2 rounded-lg bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
    submitBtn.innerHTML = ctx.getBusyTask() === 'tracer_grade'
        ? '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> Tracing...'
        : '<i data-lucide="play" class="w-3.5 h-3.5"></i> Verify Trace';
    submitBtn.onclick = () => handleGradeDryRun(exam, tc, area.value, false, ctx);
    right.appendChild(submitBtn);

    actions.appendChild(skipBtn);
    actions.appendChild(right);
    box.appendChild(actions);
    return box;
}

async function handleGradeDryRun(exam, tc, rawPred, skipped, ctx) {
    const prediction = typeof rawPred === 'string' ? rawPred.trim() : '';
    if (!skipped && !prediction) {
        ctx.setError('Write your predicted outcome first, or click "Skip & Reveal Trace".');
        ctx.render();
        return;
    }
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }
    const signal = ctx.startBusy('tracer_grade');
    try {
        const grade = await gradeDryRunCase(ctx.getSession(), tc, prediction, modelId, { skipped, signal });
        tc.prediction = prediction;
        tc.skipped = skipped;
        tc.grade = grade;
        exam.model = modelId;
        ctx.clearDraft(`${exam.id}:${tc.id}`);
        await ctx.saveSession();
    } catch (e) {
        if (e.name !== 'AbortError') {
            ctx.setError(e.message || 'Trace verification failed.');
        }
    } finally {
        ctx.endBusy();
    }
}

function buildDryRunResult(exam, cases, tc, idx, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'flex flex-col gap-3.5';
    const g = tc.grade;
    const vInfo = verdictLabelAndIcon(g.verdict);

    const verdictBox = document.createElement('div');
    verdictBox.className = `rehab-verdict rehab-verdict-${g.verdict}`;
    verdictBox.innerHTML = `<div class="flex items-center gap-2 font-bold text-sm"><i data-lucide="${vInfo.icon}" class="w-4 h-4"></i><span>${vInfo.label}</span></div>`;
    const fb = document.createElement('div');
    fb.className = 'prose prose-invert prose-gruvbox max-w-none text-sm mt-2 leading-relaxed';
    fb.innerHTML = formatMarkdown(g.feedback || '');
    verdictBox.appendChild(fb);
    wrap.appendChild(verdictBox);

    if (g.expectedOutcome || (Array.isArray(g.steps) && g.steps.length > 0)) {
        const traceBox = document.createElement('div');
        traceBox.className = 'bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg p-3.5 flex flex-col gap-2';
        if (g.expectedOutcome) {
            const outHead = document.createElement('div');
            outHead.className = 'text-[10px] font-bold uppercase tracking-wider text-gb-aquaAccent';
            outHead.textContent = 'Expected Outcome';
            const outBody = document.createElement('div');
            outBody.className = 'text-xs font-mono text-gb-fgLightest';
            outBody.textContent = g.expectedOutcome;
            traceBox.appendChild(outHead);
            traceBox.appendChild(outBody);
        }
        if (Array.isArray(g.steps) && g.steps.length > 0) {
            const stHead = document.createElement('div');
            stHead.className = 'text-[10px] font-bold uppercase tracking-wider text-gb-fgDark mt-1';
            stHead.textContent = 'Execution Steps';
            traceBox.appendChild(stHead);
            const ol = document.createElement('ol');
            ol.className = 'rehab-trace-steps';
            g.steps.forEach(step => {
                const li = document.createElement('li');
                li.textContent = step;
                ol.appendChild(li);
            });
            traceBox.appendChild(ol);
        }
        wrap.appendChild(traceBox);
    }

    if (tc.prediction) {
        const yours = document.createElement('div');
        yours.className = 'bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg p-3 text-xs';
        yours.innerHTML = '<div class="text-[10px] font-bold uppercase tracking-wider text-gb-fgDark mb-1">Your prediction</div>';
        const yBody = document.createElement('div');
        yBody.className = 'text-gb-fgMedium whitespace-pre-wrap leading-relaxed';
        yBody.textContent = tc.prediction;
        yours.appendChild(yBody);
        wrap.appendChild(yours);
    }

    wrap.appendChild(buildDryRunFollowup(exam, tc, ctx));

    const nextIdx = cases.findIndex((item, i) => i > idx && !item.grade);
    if (nextIdx >= 0) {
        const nav = document.createElement('div');
        nav.className = 'flex justify-end';
        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'px-4 py-2 rounded-lg bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95';
        nextBtn.innerHTML = 'Next Input Case <i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>';
        nextBtn.onclick = () => {
            ctx.setTraceCaseIdx(nextIdx);
            ctx.setError('');
            if (cases[nextIdx].file) ctx.focusFileByPath(cases[nextIdx].file);
            else ctx.render();
        };
        nav.appendChild(nextBtn);
        wrap.appendChild(nav);
    }
    return wrap;
}

function buildDryRunFollowup(exam, tc, ctx) {
    const section = document.createElement('div');
    section.className = 'border border-gb-bgLight2 rounded-lg bg-gb-bgDarkest p-3 flex flex-col gap-2.5';
    const head = document.createElement('div');
    head.className = 'text-[11px] font-bold uppercase tracking-wider text-gb-fgDark flex items-center gap-1.5';
    head.innerHTML = '<i data-lucide="messages-square" class="w-3.5 h-3.5 text-gb-blueAccent"></i> Ask About This Trace';
    section.appendChild(head);

    const thread = document.createElement('div');
    thread.className = 'flex flex-col gap-2';
    (tc.followups || []).forEach(turn => {
        const b = document.createElement('div');
        b.className = turn.role === 'user'
            ? 'rehab-followup-user'
            : 'rehab-followup-ai prose prose-invert prose-gruvbox max-w-none text-xs';
        if (turn.role === 'user') b.textContent = turn.content;
        else b.innerHTML = formatMarkdown(turn.content);
        thread.appendChild(b);
    });
    const streamSlot = document.createElement('div');
    streamSlot.id = 'rehab-tracer-stream';
    streamSlot.className = 'rehab-followup-ai prose prose-invert prose-gruvbox max-w-none text-xs hidden';
    thread.appendChild(streamSlot);
    section.appendChild(thread);

    const row = document.createElement('div');
    row.className = 'flex gap-2';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'form-input text-xs flex-1';
    input.placeholder = 'Ask what happens if another variable changes...';
    input.disabled = ctx.isBusy();

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.disabled = ctx.isBusy();
    btn.className = 'px-3 py-1.5 rounded bg-gb-bgLight1 hover:bg-gb-bgLight2 text-gb-blueAccent border border-gb-bgLight3 text-xs font-bold shrink-0 disabled:opacity-50';
    btn.textContent = ctx.getBusyTask() === 'tracer_followup' ? '...' : 'Ask';

    const send = () => {
        const text = input.value.trim();
        if (!text || ctx.isBusy()) return;
        input.value = '';
        handleDryRunFollowup(exam, tc, text, ctx);
    };
    btn.onclick = send;
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            send();
        }
    });
    row.appendChild(input);
    row.appendChild(btn);
    section.appendChild(row);
    return section;
}

async function handleDryRunFollowup(exam, tc, userText, ctx) {
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) return;
    tc.followups = Array.isArray(tc.followups) ? tc.followups : [];
    const prior = tc.followups.slice();
    tc.followups.push({ role: 'user', content: userText });

    const signal = ctx.startBusy('tracer_followup');
    const live = document.getElementById('rehab-tracer-stream');
    if (live) {
        live.classList.remove('hidden');
        live.textContent = 'Tracing...';
    }
    try {
        const snapshot = Object.assign({}, tc, { followups: prior });
        const reply = await askDryRunFollowup(ctx.getSession(), snapshot, userText, modelId, {
            signal,
            onDelta: (soFar) => {
                const slot = document.getElementById('rehab-tracer-stream');
                if (slot) {
                    slot.classList.remove('hidden');
                    slot.innerHTML = formatMarkdown(soFar, { enhanceCode: false });
                }
            }
        });
        if (reply) {
            tc.followups.push({ role: 'assistant', content: reply });
            await ctx.saveSession();
        }
    } catch (e) {
        if (e.name !== 'AbortError') ctx.setError(e.message || 'Follow-up failed.');
    } finally {
        ctx.endBusy();
    }
}

/* =========================================================================
 * Mode: Follow-the-Value ("Cross-File Data-Flow Chain")
 * ========================================================================= */

export function renderDataFlowWorkPane(exam, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 flex flex-col';

    const data = exam.data || (exam.data = { subject: 'Value', summary: '', stages: [] });
    const stages = Array.isArray(data.stages) ? data.stages : [];
    const blankStages = stages.filter(s => s && s.blanked);
    const gradedCount = blankStages.filter(s => s.grade).length;
    const readyCount = blankStages.filter(s => !s.grade && ctx.getDraft(`${exam.id}:${s.id}`, s.answer || '').trim()).length;

    const strip = document.createElement('div');
    strip.className = 'px-4 py-2.5 border-b border-gb-bgLight2 bg-gb-bgDarkest flex items-center justify-between gap-2 shrink-0 flex-wrap';

    const left = document.createElement('div');
    left.className = 'flex items-center gap-2 flex-wrap';
    const tag = document.createElement('span');
    tag.className = 'rehab-tag-chip';
    tag.textContent = 'Data-Flow Chain';
    left.appendChild(tag);

    const prog = document.createElement('span');
    prog.className = 'text-xs font-mono text-gb-fgMedium';
    prog.textContent = `${gradedCount}/${blankStages.length} stages verified`;
    left.appendChild(prog);
    strip.appendChild(left);

    const right = document.createElement('div');
    right.className = 'flex items-center gap-2 shrink-0';

    if (ctx.getBusyTask() === 'dataflow_grade') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'rehab-tool-btn text-gb-redAccent';
        cancelBtn.textContent = ctx.getBusyLabel() || 'Cancel';
        cancelBtn.onclick = () => ctx.cancelBusy();
        right.appendChild(cancelBtn);
    } else if (readyCount > 0) {
        const verifyAllBtn = document.createElement('button');
        verifyAllBtn.type = 'button';
        verifyAllBtn.disabled = ctx.isBusy();
        verifyAllBtn.className = 'px-3 py-1 rounded-md bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
        verifyAllBtn.innerHTML = `<i data-lucide="check-check" class="w-3.5 h-3.5"></i> Verify ${readyCount} Stage${readyCount === 1 ? '' : 's'}`;
        verifyAllBtn.onclick = () => handleVerifyPendingStages(exam, data, blankStages, ctx);
        right.appendChild(verifyAllBtn);
    }

    const modesBtn = document.createElement('button');
    modesBtn.type = 'button';
    modesBtn.className = 'rehab-tool-btn';
    modesBtn.innerHTML = '<i data-lucide="layout-grid" class="w-3.5 h-3.5"></i> Modes';
    modesBtn.disabled = ctx.isBusy();
    modesBtn.onclick = () => ctx.openModePicker();
    right.appendChild(modesBtn);

    strip.appendChild(right);
    wrap.appendChild(strip);

    const body = document.createElement('div');
    body.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-3 scrollbar-hide';

    if (ctx.getError()) {
        body.appendChild(renderErrorBanner(ctx.getError()));
    }

    if (exam.status === 'completed' && exam.summary) {
        body.appendChild(buildModeCompletionBanner(exam, () => ctx.openModePicker()));
    }

    const subjCard = document.createElement('div');
    subjCard.className = 'bg-gb-bgDarkest border border-gb-aquaAccent/35 rounded-lg p-3.5 flex flex-col gap-1';
    subjCard.innerHTML = '<div class="text-[10px] font-bold uppercase tracking-wider text-gb-aquaAccent flex items-center gap-1.5"><i data-lucide="git-branch" class="w-3.5 h-3.5"></i> Tracked Value</div>';
    const subjTitle = document.createElement('div');
    subjTitle.className = 'text-sm font-mono font-bold text-gb-fgLightest';
    subjTitle.textContent = data.subject || 'Changed Value';
    subjCard.appendChild(subjTitle);
    if (data.summary) {
        const sub = document.createElement('div');
        sub.className = 'text-xs text-gb-fgDark leading-relaxed';
        sub.textContent = data.summary;
        subjCard.appendChild(sub);
    }
    body.appendChild(subjCard);

    stages.forEach((stage, idx) => {
        if (idx > 0) {
            const conn = document.createElement('div');
            conn.className = 'rehab-chain-connector';
            conn.innerHTML = '<i data-lucide="arrow-down" class="w-3.5 h-3.5"></i>';
            body.appendChild(conn);
        }
        body.appendChild(buildDataFlowStageCard(exam, data, stage, ctx));
    });

    wrap.appendChild(body);
    return wrap;
}

function buildDataFlowStageCard(exam, data, stage, ctx) {
    const card = document.createElement('div');
    card.className = stage.blanked ? 'rehab-chain-card' : 'rehab-chain-card rehab-chain-anchor';

    const head = document.createElement('div');
    head.className = 'flex items-center justify-between gap-2 flex-wrap';

    const left = document.createElement('div');
    left.className = 'flex items-center gap-2 flex-wrap min-w-0';

    const lbl = document.createElement('span');
    lbl.className = 'text-xs font-bold text-gb-fgLightest';
    lbl.textContent = stage.label || stage.key;
    left.appendChild(lbl);

    if (stage.file) {
        const fileBtn = document.createElement('button');
        fileBtn.type = 'button';
        fileBtn.className = 'rehab-tool-btn font-mono';
        fileBtn.innerHTML = '<i data-lucide="file-code" class="w-3 h-3 text-gb-aquaAccent"></i><span></span>';
        fileBtn.querySelector('span').textContent = (stage.file || '').split('/').pop() || stage.file;
        fileBtn.title = `Jump diff pane to ${stage.file}`;
        fileBtn.onclick = () => ctx.focusFileByPath(stage.file);
        left.appendChild(fileBtn);
    }
    head.appendChild(left);

    if (!stage.blanked) {
        const pill = document.createElement('span');
        pill.className = 'rehab-pill rehab-pill-neutral';
        pill.textContent = 'Anchor';
        head.appendChild(pill);
    } else if (stage.grade) {
        const vInfo = verdictLabelAndIcon(stage.grade.verdict);
        const pill = document.createElement('span');
        pill.className = `rehab-pill ${vInfo.cls}`;
        pill.textContent = vInfo.label;
        head.appendChild(pill);
    }
    card.appendChild(head);

    if (!stage.blanked) {
        const anchor = document.createElement('div');
        anchor.className = 'text-xs text-gb-fgLight mt-2 leading-relaxed';
        anchor.textContent = stage.anchorText || '';
        card.appendChild(anchor);
        return card;
    }

    const prompt = document.createElement('div');
    prompt.className = 'text-xs text-gb-fgMedium mt-2 leading-relaxed';
    prompt.textContent = stage.prompt || '';
    card.appendChild(prompt);

    if (!stage.grade) {
        const draftKey = `${exam.id}:${stage.id}`;
        const area = document.createElement('textarea');
        area.rows = 2;
        area.className = 'w-full mt-2 bg-gb-bg border border-gb-bgLight2 text-gb-fgLight text-xs rounded-lg p-2.5 outline-none focus:ring-1 focus:ring-gb-blueAccent resize-y leading-relaxed';
        area.placeholder = 'Trace this stage in 1-2 concise sentences (Ctrl+Enter to verify)...';
        area.value = ctx.getDraft(draftKey, stage.answer || '');
        area.disabled = ctx.isBusy();
        area.addEventListener('input', () => {
            const wasEmpty = !ctx.getDraft(draftKey, stage.answer || '').trim();
            ctx.setDraft(draftKey, area.value);
            const isEmpty = !area.value.trim();
            if (wasEmpty !== isEmpty) ctx.render();
        });
        area.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !ctx.isBusy()) {
                e.preventDefault();
                handleGradeDataFlowStage(exam, data, stage, area.value, false, ctx);
            }
        });
        card.appendChild(area);

        const row = document.createElement('div');
        row.className = 'flex items-center justify-between gap-2 mt-2';

        const skipBtn = document.createElement('button');
        skipBtn.type = 'button';
        skipBtn.disabled = ctx.isBusy();
        skipBtn.className = 'rehab-tool-btn text-gb-fgDark';
        skipBtn.textContent = 'Skip & Reveal';
        skipBtn.onclick = () => handleGradeDataFlowStage(exam, data, stage, '', true, ctx);

        const checkBtn = document.createElement('button');
        checkBtn.type = 'button';
        checkBtn.disabled = ctx.isBusy();
        checkBtn.className = 'px-3 py-1.5 rounded bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold disabled:opacity-50';
        checkBtn.textContent = 'Verify Stage';
        checkBtn.onclick = () => handleGradeDataFlowStage(exam, data, stage, area.value, false, ctx);

        row.appendChild(skipBtn);
        row.appendChild(checkBtn);
        card.appendChild(row);
    } else {
        if (stage.answer) {
            const yours = document.createElement('div');
            yours.className = 'mt-2 text-xs text-gb-fgMedium bg-gb-bg px-2.5 py-1.5 rounded border border-gb-bgLight2 whitespace-pre-wrap';
            yours.textContent = `Your trace: ${stage.answer}`;
            card.appendChild(yours);
        }
        const fb = document.createElement('div');
        fb.className = `mt-2 p-2.5 rounded-lg text-xs leading-relaxed border rehab-verdict-${stage.grade.verdict || 'partial'}`;
        const fMain = document.createElement('div');
        fMain.className = 'text-gb-fgLight';
        fMain.textContent = stage.grade.feedback || '';
        fb.appendChild(fMain);
        if (stage.grade.referenceTrace) {
            const ref = document.createElement('div');
            ref.className = 'mt-1.5 text-[11px] font-mono text-gb-aquaAccent';
            ref.textContent = `Reference: ${stage.grade.referenceTrace}`;
            fb.appendChild(ref);
        }
        card.appendChild(fb);
    }

    return card;
}

async function handleGradeDataFlowStage(exam, data, stage, rawAnswer, skipped, ctx) {
    const answer = typeof rawAnswer === 'string' ? rawAnswer.trim() : '';
    if (!skipped && !answer) {
        ctx.setError(`Write your trace for ${stage.label} first, or click Skip & Reveal.`);
        ctx.render();
        return;
    }
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }
    const signal = ctx.startBusy('dataflow_grade', `Checking ${stage.label}...`);
    try {
        const grade = await gradeDataFlowStage(ctx.getSession(), data, stage, answer, modelId, { skipped, signal });
        stage.answer = answer;
        stage.skipped = skipped;
        stage.grade = grade;
        exam.model = modelId;
        ctx.clearDraft(`${exam.id}:${stage.id}`);
        await ctx.saveSession();
    } catch (e) {
        if (e.name !== 'AbortError') ctx.setError(e.message || 'Stage verification failed.');
    } finally {
        ctx.endBusy();
    }
}

async function handleVerifyPendingStages(exam, data, blankStages, ctx) {
    const pending = blankStages.filter(s => !s.grade && ctx.getDraft(`${exam.id}:${s.id}`, s.answer || '').trim());
    if (pending.length === 0) return;
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }
    const signal = ctx.startBusy('dataflow_grade', `Verifying 1/${pending.length}...`);
    try {
        for (let i = 0; i < pending.length; i++) {
            if (signal.aborted) break;
            const stage = pending[i];
            ctx.setBusyLabel(`Verifying ${i + 1}/${pending.length}...`);
            const answer = ctx.getDraft(`${exam.id}:${stage.id}`, stage.answer || '').trim();
            const grade = await gradeDataFlowStage(ctx.getSession(), data, stage, answer, modelId, { skipped: false, signal });
            stage.answer = answer;
            stage.skipped = false;
            stage.grade = grade;
            exam.model = modelId;
            ctx.clearDraft(`${exam.id}:${stage.id}`);
            await ctx.saveSession();
        }
    } catch (e) {
        if (e.name !== 'AbortError') ctx.setError(e.message || 'Stage verification failed.');
    } finally {
        ctx.endBusy();
    }
}
