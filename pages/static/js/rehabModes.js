/**
 * Central mode registry and shared display helpers for Rehab Studio.
 *
 * All 9 modes are registered here with their group, launch style (instant vs
 * LLM-generated), and rollout status across batches.
 */

export const MODE_GROUPS = Object.freeze([
    { id: 'comprehension', label: 'Comprehension (Zero-Wait)' },
    { id: 'review', label: 'Interactive Line Review' },
    { id: 'cloze', label: 'Smart Cloze' },
    { id: 'trace', label: 'Execution & Data Flow' },
    { id: 'classic', label: 'Classic Exam' }
]);

export const EXAM_MODES = Object.freeze([
    {
        id: 'teachback',
        group: 'comprehension',
        label: 'Teach-Back',
        shortLabel: 'Teach-Back',
        icon: 'speech',
        instant: true,
        available: true,
        batchLabel: '',
        description: 'Summarize what changed, why, and key edge cases in your own words. The model audits what you nailed, misread, or missed.'
    },
    {
        id: 'hunk_signoff',
        group: 'comprehension',
        label: 'Hunk-by-Hunk Sign-Off',
        shortLabel: 'Hunk Sign-Off',
        icon: 'list-checks',
        instant: true,
        available: true,
        batchLabel: '',
        description: 'Write a 1-line guarantee/intent note per diff hunk and audit each note strictly against its own isolated hunk.'
    },
    {
        id: 'pr_review',
        group: 'review',
        label: 'PR Reviewer',
        shortLabel: 'PR Review',
        icon: 'message-square-warning',
        instant: true,
        available: false,
        batchLabel: 'Batch 2',
        description: 'Click diff lines to leave inline review comments; the model plays the PR author defending or conceding each point.'
    },
    {
        id: 'spotlight',
        group: 'review',
        label: 'Line Spotlight',
        shortLabel: 'Spotlight',
        icon: 'crosshair',
        instant: true,
        available: false,
        batchLabel: 'Batch 2',
        description: 'Click any line to verify your hypothesis or probe what breaks if it changes, tracking hunks explored across the diff.'
    },
    {
        id: 'cloze',
        group: 'cloze',
        label: 'Semantic Cloze',
        shortLabel: 'Cloze',
        icon: 'text-cursor-input',
        instant: false,
        available: false,
        batchLabel: 'Batch 3',
        description: 'Fill in load-bearing expressions blanked directly inside the diff with instant ground-truth checking.'
    },
    {
        id: 'contract_cloze',
        group: 'cloze',
        label: 'Contract & Boundary Cloze',
        shortLabel: 'Contract Cloze',
        icon: 'braces',
        instant: false,
        available: false,
        batchLabel: 'Batch 3',
        description: 'Deduce masked API keys, defaults, status codes, and early-exit returns by inspecting callers across files.'
    },
    {
        id: 'tracer',
        group: 'trace',
        label: 'Dry-Run Tracer',
        shortLabel: 'Dry-Run',
        icon: 'play',
        instant: false,
        available: false,
        batchLabel: 'Batch 4',
        description: 'Predict outputs, state mutations, and branches for 3 concrete inputs (happy, edge, weird) before revealing the trace.'
    },
    {
        id: 'dataflow',
        group: 'trace',
        label: 'Follow-the-Value Chain',
        shortLabel: 'Data-Flow',
        icon: 'git-branch',
        instant: false,
        available: false,
        batchLabel: 'Batch 4',
        description: 'Trace a changed field across files through Origin, Validation, Consumer, and Missing/Invalid stages.'
    },
    {
        id: 'defense',
        group: 'classic',
        label: 'Oral Defense',
        shortLabel: 'Oral Defense',
        icon: 'message-square-code',
        instant: false,
        available: true,
        batchLabel: '',
        description: 'Defend the diff against 2-4 generated open-ended questions covering traces, invariants, and failure modes.'
    }
]);

export function getExamMode(modeId) {
    return EXAM_MODES.find(m => m.id === modeId) || EXAM_MODES[EXAM_MODES.length - 1];
}

export function getExamModeLabel(modeId) {
    const found = EXAM_MODES.find(m => m.id === modeId);
    return found ? found.shortLabel : (modeId || 'Exam');
}

export function verdictLabelAndIcon(verdict) {
    if (verdict === 'strong') return { label: 'Strong', icon: 'check-circle-2', cls: 'rehab-pill-strong' };
    if (verdict === 'partial') return { label: 'Partially Right', icon: 'alert-circle', cls: 'rehab-pill-partial' };
    return { label: 'Gap / Missed', icon: 'x-circle', cls: 'rehab-pill-missed' };
}

export function buildModeCompletionBanner(exam, onFresh) {
    const s = exam.summary || {};
    const pct = typeof s.scorePercent === 'number' ? s.scorePercent : 0;
    const cls = pct >= 80 && (s.missed || 0) === 0
        ? 'border-gb-greenAccent/40 bg-gb-greenAccent/10'
        : (pct >= 50 ? 'border-gb-yellowAccent/40 bg-gb-yellowAccent/10' : 'border-gb-redAccent/40 bg-gb-redAccent/10');
    const banner = document.createElement('div');
    banner.className = `rounded-lg border p-3.5 flex flex-wrap items-center justify-between gap-3 ${cls}`;

    const left = document.createElement('div');
    left.className = 'flex flex-col gap-0.5';
    const head = document.createElement('span');
    head.className = 'text-sm font-bold text-gb-fgLightest';
    head.textContent = `${getExamModeLabel(exam.mode)} Complete · ${pct}%`;
    const sub = document.createElement('span');
    sub.className = 'text-xs font-mono text-gb-fgMedium';
    sub.textContent = `${s.strong || 0} strong · ${s.partial || 0} partial · ${s.missed || 0} missed`;
    left.appendChild(head);
    left.appendChild(sub);

    const againBtn = document.createElement('button');
    againBtn.type = 'button';
    againBtn.className = 'px-3 py-1.5 rounded bg-gb-bg border border-gb-bgLight3 hover:border-gb-blueAccent text-gb-fgLight text-xs font-bold flex items-center gap-1.5 transition-all';
    againBtn.innerHTML = '<i data-lucide="sparkles" class="w-3.5 h-3.5 text-gb-aquaAccent"></i> Switch / New Mode';
    againBtn.onclick = onFresh;

    banner.appendChild(left);
    banner.appendChild(againBtn);
    return banner;
}
