/**
 * Execution & Data-Flow Tracing examiner engine powering:
 *   - Dry-Run Tracer ("Mental Compiler", `tracer`)
 *   - Follow-the-Value ("Cross-File Data-Flow Chain", `dataflow`)
 */

import { REHAB_MAX_TOKENS_GENERATE, REHAB_MAX_TOKENS_GRADE } from './config.js';
import { buildExaminerDiffDigest, buildSingleFileDiffDigest } from './rehabDiff.js';
import {
    REHAB_CATEGORIES,
    normalizeCategory,
    requestCompletionJson,
    streamCompletionMarkdown
} from './rehabExaminer.js';

const CASE_KINDS = Object.freeze(['happy', 'edge', 'weird']);
const STAGE_DEFAULTS = Object.freeze([
    { key: 'origin', label: '1. Origin / Entry', blanked: false },
    { key: 'transform', label: '2. Validation / Transform', blanked: true },
    { key: 'consumer', label: '3. Consumer / Storage', blanked: true },
    { key: 'fallback', label: '4. If Missing / Invalid', blanked: true }
]);

function normalizeVerdict(raw, fallback = 'partial') {
    const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (clean === 'strong' || clean === 'partial' || clean === 'missed') return clean;
    return fallback;
}

function resolveSessionFilePath(session, rawFile) {
    const files = Array.isArray(session && session.files) ? session.files : [];
    const fallback = files[0] ? files[0].path : '';
    const clean = typeof rawFile === 'string' ? rawFile.replace(/\\/g, '/').trim() : '';
    if (!clean) return fallback;
    const norm = clean.toLowerCase();
    const exact = files.find(f => (f.path || '').replace(/\\/g, '/').toLowerCase() === norm);
    if (exact) return exact.path;
    const ends = files.find(f => (f.path || '').replace(/\\/g, '/').toLowerCase().endsWith(norm));
    return ends ? ends.path : fallback;
}

/* =========================================================================
 * Mode: Dry-Run Tracer ("Mental Compiler")
 * ========================================================================= */

/**
 * Generates 3 concrete test inputs (happy, edge, weird) anchored to real
 * changed functions/hunks in the diff.
 */
export async function generateDryRunExam(session, modelId, options = {}) {
    const diffDigest = buildExaminerDiffDigest(session);
    if (!diffDigest) throw new Error('This session has no diff content to trace.');

    const systemPrompt = [
        'You are a pragmatic senior engineer creating a 3-case Dry-Run Execution Trace drill from a real code diff.',
        'Generate EXACTLY 3 concrete test cases covering changed logic in the diff:',
        '1. kind="happy": a normal realistic input exercising the main changed path.',
        '2. kind="edge": an empty, boundary, zero, or cap-hitting input.',
        '3. kind="weird": a malformed, unexpected, missing-field, or adversarial input.',
        'Hard rules:',
        '- Every test case MUST be grounded strictly in code visible in the diff.',
        '- Keep "input" compact and concrete (1-3 short lines showing exact arguments or state).',
        '- Keep "ask" to 1 crisp sentence asking what value is returned, what state mutates, or which branch executes.',
        `- Set "category" to EXACTLY one of: ${REHAB_CATEGORIES.join(', ')}.`,
        '- Return ONLY pure JSON matching this exact shape:',
        '{"cases":[{"id":"C1","kind":"happy","file":"path/to/file.py","target":"func_name","category":"control-flow","input":"items = [10, 20]","ask":"What does func_name(items) return and which branch runs?"}]}'
    ].join('\n');

    const parts = [];
    if (session.title) parts.push(`Change title: ${session.title}`);
    if (session.commitMessage) parts.push(`Commit message: ${session.commitMessage}`);
    parts.push(`Diff:\n${diffDigest}`);

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: parts.join('\n\n') }
        ],
        { maxTokens: REHAB_MAX_TOKENS_GENERATE, signal: options.signal, temperature: 0.25 }
    );

    const rawCases = Array.isArray(parsed.cases) ? parsed.cases : [];
    const cases = [];
    for (let i = 0; i < rawCases.length && cases.length < 3; i++) {
        const item = rawCases[i];
        if (!item || typeof item !== 'object') continue;
        const input = typeof item.input === 'string' ? item.input.trim() : '';
        const ask = typeof item.ask === 'string' ? item.ask.trim() : '';
        if (!input && !ask) continue;
        const rawKind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : '';
        const kind = CASE_KINDS.includes(rawKind) ? rawKind : CASE_KINDS[cases.length] || 'edge';
        cases.push({
            id: `C${cases.length + 1}`,
            kind,
            file: resolveSessionFilePath(session, item.file),
            target: typeof item.target === 'string' ? item.target.trim().slice(0, 120) : '',
            category: normalizeCategory(item.category),
            input: input || '(see prompt)',
            ask: ask || 'Predict the exact return value, state change, or branch taken.',
            prediction: '',
            skipped: false,
            grade: null,
            followups: []
        });
    }

    if (cases.length === 0) {
        throw new Error('Could not generate concrete Dry-Run inputs from this diff. Try again or pick another Examiner model.');
    }

    const now = Date.now();
    return {
        id: `exam_${now}`,
        mode: 'tracer',
        model: modelId,
        difficulty: 'standard',
        createdAt: now,
        completedAt: null,
        status: 'in_progress',
        questions: [],
        data: {
            cases
        },
        summary: {
            strong: 0,
            partial: 0,
            missed: 0,
            answered: 0,
            total: cases.length,
            scorePercent: null,
            weakTags: []
        }
    };
}

/**
 * Grades one Dry-Run prediction and returns a short line-by-line execution trace.
 */
export async function gradeDryRunCase(session, testCase, prediction, modelId, options = {}) {
    const skipped = Boolean(options.skipped);
    const trimmed = typeof prediction === 'string' ? prediction.trim() : '';
    const fileDiff = buildSingleFileDiffDigest(session, testCase.file, 11000);

    const systemPrompt = [
        'You are a rigorous senior engineer grading a developer\'s Dry-Run execution prediction against a real code diff.',
        'Trace the concrete input step-by-step through the actual code in the diff.',
        'Verdicts:',
        '- "strong": accurately predicts the outcome, state change, or branch.',
        '- "partial": gets the general direction right but misses a detail, return value, or edge branch.',
        '- "missed": wrong outcome, wrong branch, or skipped.',
        '- Return ONLY pure JSON matching this exact shape:',
        '{"verdict":"strong|partial|missed","feedback":"1-3 concise sentences responding to their prediction.","expectedOutcome":"1 crisp sentence stating the exact result/mutation.","steps":["Step 1: ...","Step 2: ..."]}'
    ].join('\n');

    const userContent = [
        `Relevant diff (${testCase.file}):\n${fileDiff}`,
        `Target: ${testCase.target || '(changed hunk)'}`,
        `Concrete input (${testCase.kind}):\n${testCase.input}`,
        `Prompt: ${testCase.ask}`,
        skipped
            ? 'Developer action: SKIPPED / reveal trace. Mark verdict "missed" and provide the exact step trace.'
            : `Developer prediction:\n${trimmed}`
    ].join('\n\n');

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
        ],
        { maxTokens: REHAB_MAX_TOKENS_GRADE, signal: options.signal, temperature: 0.2 }
    );

    const verdict = skipped ? 'missed' : normalizeVerdict(parsed.verdict, 'partial');
    const steps = Array.isArray(parsed.steps)
        ? parsed.steps.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim().slice(0, 260)).slice(0, 7)
        : [];

    return {
        verdict,
        feedback: (typeof parsed.feedback === 'string' && parsed.feedback.trim())
            ? parsed.feedback.trim()
            : 'Trace checked against the diff.',
        expectedOutcome: typeof parsed.expectedOutcome === 'string' ? parsed.expectedOutcome.trim() : '',
        steps
    };
}

export async function askDryRunFollowup(session, testCase, userMessage, modelId, options = {}) {
    const fileDiff = buildSingleFileDiffDigest(session, testCase.file, 10000);
    const grade = testCase.grade || {};
    const messages = [
        {
            role: 'system',
            content: [
                'You are a senior engineer discussing a concrete Dry-Run execution trace with the developer.',
                'Cite exact lines/symbols from the diff and stay under ~140 words.'
            ].join('\n')
        },
        {
            role: 'user',
            content: [
                `Relevant diff (${testCase.file}):\n${fileDiff}`,
                `Input (${testCase.kind}): ${testCase.input}`,
                `Developer prediction: ${testCase.prediction || '(skipped)'}`,
                `Expected outcome: ${grade.expectedOutcome || ''}`
            ].join('\n\n')
        }
    ];
    const prior = Array.isArray(testCase.followups) ? testCase.followups.slice(-10) : [];
    prior.forEach(turn => {
        if (turn && (turn.role === 'user' || turn.role === 'assistant') && turn.content) {
            messages.push({ role: turn.role, content: turn.content });
        }
    });
    messages.push({ role: 'user', content: userMessage });

    return await streamCompletionMarkdown(modelId, messages, {
        maxTokens: 1200,
        signal: options.signal,
        onDelta: options.onDelta
    });
}

/* =========================================================================
 * Mode: Follow-the-Value ("Cross-File Data-Flow Chain")
 * ========================================================================= */

/**
 * Picks a key changed field/parameter/object and builds a 4-stage Lifecycle
 * Chain (Origin anchor + 3 blanked stages to trace across the diff).
 */
export async function generateDataFlowExam(session, modelId, options = {}) {
    const diffDigest = buildExaminerDiffDigest(session);
    if (!diffDigest) throw new Error('This session has no diff content to trace.');

    const systemPrompt = [
        'You are a senior engineer designing a Follow-the-Value Data-Flow Chain drill from a real code diff.',
        'Pick ONE important field, parameter, state object, or payload value introduced or modified in the diff.',
        'Map its lifecycle into EXACTLY 4 stages:',
        '1. key="origin": Where the value is created, parsed, or received (this stage is shown to the developer as the starting anchor).',
        '2. key="transform": How the value is validated, sanitized, clamped, or transformed.',
        '3. key="consumer": Where the value is persisted, rendered, returned, or consumed downstream.',
        '4. key="fallback": What happens if the value is missing, empty, null, or invalid.',
        'Hard rules:',
        '- Ground every stage strictly in the diff provided (if single-file, trace across functions/hunks within that file).',
        '- For "origin", write a concise 1-2 sentence "anchorText" stating exactly where the value enters.',
        '- For stages 2, 3, and 4, write a crisp 1-sentence "prompt" asking the developer to trace that stage WITHOUT leaking the answer, plus the target "file" path.',
        '- Return ONLY pure JSON matching this exact shape:',
        '{"subject":"exam.data","summary":"Tracks how mode-specific exam payloads move from client save to disk.","stages":[{"key":"origin","label":"1. Origin / Entry","file":"pages/static/js/rehabModal.js","anchorText":"Created by createTeachBackExam() with explanation and audit fields.","prompt":""},{"key":"transform","label":"2. Validation / Transform","file":"src/rehab.py","anchorText":"","prompt":"How does src/rehab.py sanitize and bound this payload before saving?"},{"key":"consumer","label":"3. Consumer / Storage","file":"src/rehab.py","anchorText":"","prompt":"Where is the sanitized payload stored and summarized?"},{"key":"fallback","label":"4. If Missing / Invalid","file":"src/rehab.py","anchorText":"","prompt":"What happens if the payload is not a dict or exceeds depth bounds?"}]}'
    ].join('\n');

    const parts = [];
    if (session.title) parts.push(`Change title: ${session.title}`);
    if (session.commitMessage) parts.push(`Commit message: ${session.commitMessage}`);
    parts.push(`Diff:\n${diffDigest}`);

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: parts.join('\n\n') }
        ],
        { maxTokens: REHAB_MAX_TOKENS_GENERATE, signal: options.signal, temperature: 0.25 }
    );

    const rawStages = Array.isArray(parsed.stages) ? parsed.stages : [];
    const byKey = new Map();
    rawStages.forEach(s => {
        if (s && typeof s === 'object' && typeof s.key === 'string') {
            byKey.set(s.key.trim().toLowerCase(), s);
        }
    });

    const stages = STAGE_DEFAULTS.map((def, idx) => {
        const raw = byKey.get(def.key) || rawStages[idx] || {};
        const isOrigin = def.key === 'origin';
        const anchorText = isOrigin
            ? (typeof raw.anchorText === 'string' && raw.anchorText.trim()
                ? raw.anchorText.trim()
                : (typeof raw.prompt === 'string' ? raw.prompt.trim() : 'Inspect the entry point in the diff.'))
            : '';
        const prompt = isOrigin
            ? ''
            : (typeof raw.prompt === 'string' && raw.prompt.trim()
                ? raw.prompt.trim()
                : `Trace how this value is handled in stage: ${def.label}.`);
        return {
            id: `DF${idx + 1}`,
            key: def.key,
            label: (typeof raw.label === 'string' && raw.label.trim()) ? raw.label.trim().slice(0, 60) : def.label,
            file: resolveSessionFilePath(session, raw.file),
            blanked: !isOrigin,
            anchorText,
            prompt,
            answer: '',
            skipped: false,
            grade: null
        };
    });

    const subject = (typeof parsed.subject === 'string' && parsed.subject.trim())
        ? parsed.subject.trim().slice(0, 120)
        : 'Changed value';
    const summary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 300) : '';
    const blankCount = stages.filter(s => s.blanked).length;

    const now = Date.now();
    return {
        id: `exam_${now}`,
        mode: 'dataflow',
        model: modelId,
        difficulty: 'standard',
        createdAt: now,
        completedAt: null,
        status: 'in_progress',
        questions: [],
        data: {
            subject,
            summary,
            stages
        },
        summary: {
            strong: 0,
            partial: 0,
            missed: 0,
            answered: 0,
            total: blankCount,
            scorePercent: null,
            weakTags: []
        }
    };
}

/**
 * Grades one blanked Data-Flow Lifecycle stage strictly against the diff.
 */
export async function gradeDataFlowStage(session, chainData, stage, userAnswer, modelId, options = {}) {
    const skipped = Boolean(options.skipped);
    const trimmed = typeof userAnswer === 'string' ? userAnswer.trim() : '';
    const diffDigest = buildExaminerDiffDigest(session, 16000);

    const systemPrompt = [
        'You are a senior engineer grading one stage of a Follow-the-Value Data-Flow Chain against a real code diff.',
        'Grade strictly on technical accuracy—never penalize concise informal phrasing if the mechanism is right.',
        'Verdicts:',
        '- "strong": accurately traces how the value is handled at this stage.',
        '- "partial": mostly right, but misses a key guard, transformation, or downstream consumer.',
        '- "missed": inaccurate, vague hand-waving, or skipped.',
        '- Return ONLY pure JSON matching this exact shape:',
        '{"verdict":"strong|partial|missed","feedback":"1-3 concise sentences responding to their answer.","referenceTrace":"1-2 crisp sentences citing exact symbols/files in the diff for this stage."}'
    ].join('\n');

    const userContent = [
        `Diff:\n${diffDigest}`,
        `Tracked value: ${chainData.subject || 'value'}`,
        `Stage (${stage.label}, primary file: ${stage.file}): ${stage.prompt}`,
        skipped
            ? 'Developer action: SKIPPED / reveal stage. Mark verdict "missed" and provide the referenceTrace.'
            : `Developer trace answer:\n${trimmed}`
    ].join('\n\n');

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
        ],
        { maxTokens: 1000, signal: options.signal, temperature: 0.2 }
    );

    return {
        verdict: skipped ? 'missed' : normalizeVerdict(parsed.verdict, 'partial'),
        feedback: (typeof parsed.feedback === 'string' && parsed.feedback.trim())
            ? parsed.feedback.trim()
            : 'Checked against the diff.',
        referenceTrace: typeof parsed.referenceTrace === 'string' ? parsed.referenceTrace.trim() : ''
    };
}
