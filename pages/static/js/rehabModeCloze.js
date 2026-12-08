/**
 * Workbench renderer for Batch 3 Smart Inline Cloze modes:
 *   - Semantic Expression Cloze (`cloze`)
 *   - Contract & Boundary Cloze (`contract_cloze`)
 */

import {
    buildModeCompletionBanner,
    getExamModeLabel,
    verdictLabelAndIcon
} from './rehabModes.js';
import {
    checkClozeAnswerLocal,
    checkClozeEquivalence,
    formatClozeClue
} from './rehabExaminerCloze.js';

export function syncClozeDraftValue(exam, blank, value, sourceEl, ctx) {
    ctx.setDraft(`${exam.id}:${blank.id}`, value);
    const synced = document.querySelectorAll(`[data-cloze-sync="${blank.id}"]`);
    for (let i = 0; i < synced.length; i++) {
        if (synced[i] !== sourceEl && synced[i].value !== value) {
            synced[i].value = value;
        }
    }
}

export async function checkSingleClozeBlank(exam, blank, rawAnswer, ctx) {
    const answer = typeof rawAnswer === 'string' ? rawAnswer.trim() : '';
    if (!answer) {
        ctx.setError(`Type an expression for ${blank.id} first, or click Reveal.`);
        ctx.render();
        return;
    }
    ctx.setError('');
    blank.userAnswer = answer;
    const res = checkClozeAnswerLocal(blank.target, answer);
    if (res.matched) {
        blank.verdict = 'strong';
        blank.matchKind = res.kind;
        blank.feedback = res.kind === 'exact'
            ? 'Exact match with the diff.'
            : 'Matches the diff (ignoring formatting/quote style).';
        blank.revealed = false;
    } else {
        blank.verdict = 'missed';
        blank.matchKind = 'mismatch';
        blank.feedback = 'Does not match verbatim. Edit & retry, check LLM equivalence if your expression is logically equivalent, or reveal.';
    }
    ctx.setDraft(`${exam.id}:${blank.id}`, answer);
    await ctx.saveSession();
    ctx.render();
}

/** Builds the Map<lineKey, blankWithDraft> consumed by renderFileDiffElement. */
export function buildFileClozeMap(exam, filePath, ctx) {
    const map = new Map();
    if (!exam || !exam.data || !Array.isArray(exam.data.blanks)) return map;
    exam.data.blanks.forEach(blank => {
        if (!blank || blank.filePath !== filePath || !blank.lineKey) return;
        map.set(blank.lineKey, Object.assign({}, blank, {
            draftValue: ctx.getDraft(`${exam.id}:${blank.id}`, blank.userAnswer || '')
        }));
    });
    return map;
}

export function renderClozeWorkPane(exam, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'flex-1 min-h-0 flex flex-col';

    const data = exam.data || (exam.data = { blanks: [] });
    const blanks = Array.isArray(data.blanks) ? data.blanks : [];
    const solvedCount = blanks.filter(b => b && b.verdict === 'strong').length;
    const checkedCount = blanks.filter(b => b && b.verdict).length;

    const strip = document.createElement('div');
    strip.className = 'px-4 py-2.5 border-b border-gb-bgLight2 bg-gb-bgDarkest flex items-center justify-between gap-2 shrink-0 flex-wrap';

    const left = document.createElement('div');
    left.className = 'flex items-center gap-2 flex-wrap';
    const tag = document.createElement('span');
    tag.className = 'rehab-tag-chip';
    tag.textContent = getExamModeLabel(exam.mode);
    left.appendChild(tag);

    const progress = document.createElement('span');
    progress.className = 'text-xs font-mono text-gb-fgMedium';
    progress.textContent = `${solvedCount}/${blanks.length} solved (${checkedCount} checked)`;
    left.appendChild(progress);
    strip.appendChild(left);

    const right = document.createElement('div');
    right.className = 'flex items-center gap-2 shrink-0';

    const unchecked = blanks.filter(b => b && b.verdict !== 'strong' && !b.revealed);
    if (unchecked.length > 0) {
        const checkAllBtn = document.createElement('button');
        checkAllBtn.type = 'button';
        checkAllBtn.disabled = ctx.isBusy();
        checkAllBtn.className = 'px-3 py-1 rounded-md bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 disabled:opacity-50';
        checkAllBtn.innerHTML = '<i data-lucide="check-check" class="w-3.5 h-3.5"></i> Check All';
        checkAllBtn.onclick = () => handleCheckAllBlanks(exam, blanks, ctx);
        right.appendChild(checkAllBtn);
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
    body.className = 'flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-3.5 scrollbar-hide';

    if (ctx.getError()) {
        const err = document.createElement('div');
        err.className = 'p-3 rounded-lg bg-gb-red/15 border border-gb-redAccent/40 text-xs text-gb-redAccent font-mono';
        err.textContent = ctx.getError();
        body.appendChild(err);
    }

    if (exam.status === 'completed' && exam.summary) {
        body.appendChild(buildModeCompletionBanner(exam, () => ctx.openModePicker()));
    }

    const intro = document.createElement('p');
    intro.className = 'text-xs text-gb-fgDark leading-relaxed';
    intro.textContent = exam.mode === 'contract_cloze'
        ? 'Contract edges are masked directly inside the diff on the left. Switch across file tabs to inspect callers, fill each blank, and press Enter for instant checking.'
        : 'Load-bearing expressions are masked directly inside the diff on the left. Type directly in the diff or below and press Enter for instant checking.';
    body.appendChild(intro);

    blanks.forEach(blank => body.appendChild(buildClozeCard(exam, blank, ctx)));

    wrap.appendChild(body);
    return wrap;
}

function buildClozeCard(exam, blank, ctx) {
    const card = document.createElement('div');
    card.className = 'rehab-hunk-card';

    const head = document.createElement('div');
    head.className = 'flex items-center justify-between gap-2 flex-wrap';

    const left = document.createElement('div');
    left.className = 'flex items-center gap-2 min-w-0 flex-wrap';

    const idPill = document.createElement('span');
    idPill.className = 'text-[11px] font-mono font-bold text-gb-purpleAccent shrink-0';
    idPill.textContent = blank.id;
    left.appendChild(idPill);

    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'text-xs font-mono font-bold text-gb-aquaAccent hover:underline truncate';
    const shortFile = (blank.filePath || '').split('/').pop() || blank.filePath;
    jumpBtn.textContent = `${shortFile} · L${blank.lineNum || '?'}`;
    jumpBtn.title = `Jump left diff pane to ${blank.filePath}`;
    jumpBtn.onclick = () => {
        ctx.focusLine(blank.fileIndex, blank.lineKey);
        requestAnimationFrame(() => {
            const diffInput = document.querySelector(`[data-cloze-sync="${blank.id}"][data-cloze-origin="diff"]`);
            if (diffInput && !diffInput.disabled) diffInput.focus();
        });
    };
    left.appendChild(jumpBtn);

    if (blank.category) {
        const cat = document.createElement('span');
        cat.className = 'rehab-tag-chip';
        cat.textContent = blank.category;
        left.appendChild(cat);
    }
    head.appendChild(left);

    if (blank.verdict) {
        const vInfo = verdictLabelAndIcon(blank.verdict);
        const pill = document.createElement('span');
        pill.className = `rehab-pill ${vInfo.cls}`;
        pill.textContent = blank.revealed ? 'Revealed' : vInfo.label;
        head.appendChild(pill);
    }
    card.appendChild(head);

    const hintEl = document.createElement('div');
    hintEl.className = 'text-xs text-gb-fgLight mt-2 leading-relaxed';
    hintEl.textContent = blank.hint || 'Fill in the missing expression';
    card.appendChild(hintEl);

    if ((blank.hintLevel || 0) > 0 && blank.verdict !== 'strong' && !blank.revealed) {
        const clueBox = document.createElement('div');
        clueBox.className = 'mt-1.5 text-[11px] font-mono text-gb-yellowAccent bg-gb-bg px-2.5 py-1 rounded border border-gb-yellowAccent/30';
        clueBox.textContent = `Clue: ${formatClozeClue(blank.target, blank.hintLevel)}`;
        card.appendChild(clueBox);
    }

    const draftKey = `${exam.id}:${blank.id}`;
    const inputRow = document.createElement('div');
    inputRow.className = 'flex items-center gap-2 mt-2.5';

    const input = document.createElement('input');
    input.type = 'text';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.dataset.clozeSync = blank.id;
    input.dataset.clozeOrigin = 'card';
    input.className = 'form-input text-xs font-mono flex-1';
    input.placeholder = 'Type the missing expression...';
    input.value = ctx.getDraft(draftKey, blank.userAnswer || '');
    input.disabled = ctx.isBusy() || blank.verdict === 'strong' || Boolean(blank.revealed);
    input.addEventListener('input', () => syncClozeDraftValue(exam, blank, input.value, input, ctx));
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !ctx.isBusy()) {
            e.preventDefault();
            checkSingleClozeBlank(exam, blank, input.value, ctx);
        }
    });
    inputRow.appendChild(input);

    if (blank.verdict !== 'strong' && !blank.revealed) {
        const checkBtn = document.createElement('button');
        checkBtn.type = 'button';
        checkBtn.disabled = ctx.isBusy();
        checkBtn.className = 'px-2.5 py-1.5 rounded bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest text-xs font-bold shrink-0 disabled:opacity-50';
        checkBtn.textContent = 'Check';
        checkBtn.onclick = () => checkSingleClozeBlank(exam, blank, input.value, ctx);
        inputRow.appendChild(checkBtn);
    }
    card.appendChild(inputRow);

    // Secondary actions row: Clue / LLM Equivalence Check / Reveal
    if (blank.verdict !== 'strong' && !blank.revealed) {
        const subActions = document.createElement('div');
        subActions.className = 'flex flex-wrap items-center gap-2 mt-2';

        const clueBtn = document.createElement('button');
        clueBtn.type = 'button';
        clueBtn.disabled = ctx.isBusy() || (blank.hintLevel || 0) >= 2;
        clueBtn.className = 'rehab-tool-btn';
        clueBtn.innerHTML = `<i data-lucide="lightbulb" class="w-3 h-3 text-gb-yellowAccent"></i> ${(blank.hintLevel || 0) === 0 ? 'Clue' : 'More Clue'}`;
        clueBtn.onclick = () => {
            blank.hintLevel = Math.min(2, (blank.hintLevel || 0) + 1);
            ctx.render();
        };
        subActions.appendChild(clueBtn);

        if (blank.verdict === 'missed' && blank.userAnswer) {
            const equivBtn = document.createElement('button');
            equivBtn.type = 'button';
            equivBtn.disabled = ctx.isBusy();
            equivBtn.className = 'rehab-tool-btn text-gb-purpleAccent';
            equivBtn.innerHTML = ctx.getBusyTask() === `cloze_equiv:${blank.id}`
                ? '<i data-lucide="loader-2" class="w-3 h-3 animate-spin"></i> Checking equivalence...'
                : '<i data-lucide="sparkles" class="w-3 h-3"></i> Equivalent? (LLM)';
            equivBtn.onclick = () => handleCheckEquivalence(exam, blank, ctx);
            subActions.appendChild(equivBtn);
        }

        const revBtn = document.createElement('button');
        revBtn.type = 'button';
        revBtn.disabled = ctx.isBusy();
        revBtn.className = 'rehab-tool-btn text-gb-fgDark';
        revBtn.innerHTML = '<i data-lucide="eye" class="w-3 h-3"></i> Reveal';
        revBtn.onclick = async () => {
            blank.revealed = true;
            blank.verdict = 'missed';
            blank.matchKind = 'revealed';
            blank.feedback = 'Revealed original expression from the diff.';
            await ctx.saveSession();
            ctx.render();
        };
        subActions.appendChild(revBtn);

        card.appendChild(subActions);
    }

    if (blank.feedback) {
        const fb = document.createElement('div');
        fb.className = `mt-2 p-2.5 rounded-lg text-xs border rehab-verdict-${blank.verdict || 'partial'}`;
        const msg = document.createElement('div');
        msg.className = 'text-gb-fgLight';
        msg.textContent = blank.feedback;
        fb.appendChild(msg);
        if (blank.revealed || blank.verdict === 'strong' || blank.verdict === 'partial') {
            const orig = document.createElement('div');
            orig.className = 'mt-1 font-mono text-[11px] text-gb-aquaAccent';
            orig.textContent = `Diff expression: ${blank.target}`;
            fb.appendChild(orig);
        }
        card.appendChild(fb);
    }

    return card;
}

async function handleCheckAllBlanks(exam, blanks, ctx) {
    let changed = false;
    blanks.forEach(blank => {
        if (!blank || blank.verdict === 'strong' || blank.revealed) return;
        const val = ctx.getDraft(`${exam.id}:${blank.id}`, blank.userAnswer || '').trim();
        if (!val) return;
        changed = true;
        blank.userAnswer = val;
        const res = checkClozeAnswerLocal(blank.target, val);
        if (res.matched) {
            blank.verdict = 'strong';
            blank.matchKind = res.kind;
            blank.feedback = res.kind === 'exact'
                ? 'Exact match with the diff.'
                : 'Matches the diff (ignoring formatting/quote style).';
        } else {
            blank.verdict = 'missed';
            blank.matchKind = 'mismatch';
            blank.feedback = 'Does not match verbatim. Edit & retry, check LLM equivalence, or reveal.';
        }
    });
    if (!changed) {
        ctx.setError('Fill in at least one blank before clicking Check All.');
        ctx.render();
        return;
    }
    ctx.setError('');
    await ctx.saveSession();
    ctx.render();
}

async function handleCheckEquivalence(exam, blank, ctx) {
    const modelId = ctx.resolveModel(exam.model);
    if (!modelId) {
        ctx.setError('Select an Examiner model first.');
        ctx.render();
        return;
    }
    const signal = ctx.startBusy(`cloze_equiv:${blank.id}`);
    try {
        const res = await checkClozeEquivalence(ctx.getSession(), blank, blank.userAnswer, modelId, { signal });
        blank.verdict = res.verdict;
        blank.matchKind = res.verdict === 'strong' ? 'llm_equivalent' : 'llm_checked';
        blank.feedback = res.feedback;
        exam.model = modelId;
        await ctx.saveSession();
    } catch (e) {
        if (e.name !== 'AbortError') {
            ctx.setError(e.message || 'Equivalence check failed.');
        }
    } finally {
        ctx.endBusy();
    }
}
