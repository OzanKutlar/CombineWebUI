/**
 * Small-model-friendly comprehension & review examiner engines:
 *   - Teach-Back / Rubber Duck (audit user's summary against the real diff)
 *   - Hunk-by-Hunk Sign-Off (audit each 1-line note strictly against its own hunk)
 */

import { REHAB_MAX_TOKENS_GRADE } from './config.js';
import {
    buildExaminerDiffDigest,
    buildSingleHunkDiffDigest,
    enumerateSessionHunks
} from './rehabDiff.js';
import {
    REHAB_CATEGORIES,
    normalizeCategory,
    requestCompletionJson,
    streamCompletionMarkdown
} from './rehabExaminer.js';

function cleanStringList(raw, limit = 6) {
    if (!Array.isArray(raw)) return [];
    return raw
        .filter(item => typeof item === 'string' && item.trim())
        .map(item => item.trim().slice(0, 400))
        .slice(0, limit);
}

function normalizeVerdict(raw, fallback = 'partial') {
    const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (clean === 'strong' || clean === 'partial' || clean === 'missed') return clean;
    return fallback;
}

/** Creates an instant Teach-Back session (zero upfront LLM generation). */
export function createTeachBackExam(modelId) {
    const now = Date.now();
    return {
        id: `exam_${now}`,
        mode: 'teachback',
        model: modelId || '',
        difficulty: 'standard',
        createdAt: now,
        completedAt: null,
        status: 'in_progress',
        questions: [],
        data: {
            explanation: '',
            audit: null,
            followups: []
        },
        summary: {
            strong: 0,
            partial: 0,
            missed: 0,
            answered: 0,
            total: 1,
            scorePercent: null,
            weakTags: []
        }
    };
}

/**
 * Audits the developer's plain-English walkthrough strictly against the diff.
 * Returns 3 concrete buckets: nailed, misconceptions, and blindSpots.
 */
export async function auditTeachBack(session, explanation, modelId, options = {}) {
    const trimmed = typeof explanation === 'string' ? explanation.trim() : '';
    if (!trimmed) throw new Error('Write a short walkthrough of the diff before auditing.');
    const diffDigest = buildExaminerDiffDigest(session);
    if (!diffDigest) throw new Error('This session has no diff content to audit against.');

    const systemPrompt = [
        'You are a pragmatic senior engineer auditing a developer\'s Teach-Back summary against a real code diff.',
        'Your ONLY job is to fact-check their summary against the actual diff and report 3 concrete buckets:',
        '1. nailed: accurate mechanisms, guards, or intent they correctly captured.',
        '2. misconceptions: anything factually wrong or backwards compared to the diff (empty list if none).',
        '3. blindSpots: important branches, guards, state changes, or failure modes in the diff they completely omitted.',
        'Hard rules:',
        '- Never penalize informal phrasing if the technical understanding is right.',
        '- Be concise and concrete: each bullet should be 1 short sentence citing specific symbols/lines.',
        `- Set weakTags to 0-3 tags from: ${REHAB_CATEGORIES.join(', ')} (only for genuine misconceptions or blindSpots).`,
        '- Return ONLY pure JSON matching this exact shape:',
        '{"verdict":"strong|partial|missed","scorePercent":85,"summary":"1-2 sentence overall takeaway.","nailed":["..."],"misconceptions":["..."],"blindSpots":["..."],"weakTags":["edge-cases"]}'
    ].join('\n');

    const userParts = [];
    if (session.title) userParts.push(`Change title: ${session.title}`);
    if (session.commitMessage) userParts.push(`Commit message: ${session.commitMessage}`);
    userParts.push(`Diff:\n${diffDigest}`);
    userParts.push(`Developer\'s Teach-Back explanation:\n${trimmed}`);

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userParts.join('\n\n') }
        ],
        { maxTokens: REHAB_MAX_TOKENS_GRADE, signal: options.signal }
    );

    const verdict = normalizeVerdict(parsed.verdict, 'partial');
    let scorePercent = typeof parsed.scorePercent === 'number' && !Number.isNaN(parsed.scorePercent)
        ? Math.max(0, Math.min(100, Math.round(parsed.scorePercent)))
        : (verdict === 'strong' ? 90 : (verdict === 'partial' ? 60 : 25));
    if (verdict === 'strong' && scorePercent < 75) scorePercent = 85;
    if (verdict === 'missed' && scorePercent > 45) scorePercent = 30;

    const rawTags = Array.isArray(parsed.weakTags) ? parsed.weakTags : [];
    const weakTags = [];
    rawTags.forEach(tag => {
        const clean = typeof tag === 'string' ? tag.trim().toLowerCase() : '';
        if (REHAB_CATEGORIES.includes(clean) && !weakTags.includes(clean)) {
            weakTags.push(clean);
        }
    });

    return {
        verdict,
        scorePercent,
        summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
        nailed: cleanStringList(parsed.nailed, 6),
        misconceptions: cleanStringList(parsed.misconceptions, 6),
        blindSpots: cleanStringList(parsed.blindSpots, 6),
        weakTags
    };
}

export async function askTeachBackFollowup(session, exam, userMessage, modelId, options = {}) {
    const data = exam.data || {};
    const audit = data.audit || {};
    const diffDigest = buildExaminerDiffDigest(session, 14000);

    const messages = [
        {
            role: 'system',
            content: [
                'You are a pragmatic senior engineer discussing a Teach-Back code walkthrough with the developer.',
                'Stay concise (under ~150 words) and cite exact symbols or lines from the diff.',
                'If the developer clarifies a point validly, acknowledge it honestly.'
            ].join('\n')
        },
        {
            role: 'user',
            content: [
                `Diff:\n${diffDigest}`,
                `Developer walkthrough:\n${data.explanation || ''}`,
                `Your audit (${audit.verdict || 'ungraded'}, ${audit.scorePercent ?? '?'}%): ${audit.summary || ''}`
            ].join('\n\n')
        }
    ];

    const prior = Array.isArray(data.followups) ? data.followups.slice(-12) : [];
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

/** Creates an instant Hunk-by-Hunk Sign-Off session pre-indexed from the diff. */
export function createHunkSignoffExam(session, modelId) {
    const now = Date.now();
    const hunks = enumerateSessionHunks(session).map(h => ({
        id: h.id,
        fileIndex: h.fileIndex,
        filePath: h.filePath,
        hunkIndex: h.hunkIndex,
        header: h.header,
        preview: h.preview,
        added: h.added,
        removed: h.removed,
        note: '',
        grade: null
    }));
    return {
        id: `exam_${now}`,
        mode: 'hunk_signoff',
        model: modelId || '',
        difficulty: 'standard',
        createdAt: now,
        completedAt: null,
        status: 'in_progress',
        questions: [],
        data: {
            hunks
        },
        summary: {
            strong: 0,
            partial: 0,
            missed: 0,
            answered: 0,
            total: hunks.length,
            scorePercent: null,
            weakTags: []
        }
    };
}

/**
 * Audits ONE hunk sign-off note strictly against that single isolated hunk.
 * Tiny prompt + single-hunk context makes small models remarkably accurate.
 */
export async function auditHunkSignoffItem(session, hunkEntry, modelId, options = {}) {
    const note = typeof hunkEntry.note === 'string' ? hunkEntry.note.trim() : '';
    if (!note) throw new Error('Write a short 1-line note for this hunk first.');
    const hunkDiff = buildSingleHunkDiffDigest(session, hunkEntry.filePath, hunkEntry.hunkIndex);
    if (!hunkDiff) throw new Error('Could not locate diff lines for this hunk.');

    const systemPrompt = [
        'You are a concise senior code reviewer verifying a developer\'s 1-line sign-off note against ONE single diff hunk.',
        'Grade strictly on whether the note accurately states what this hunk changes or guarantees—never nitpick wording.',
        'Verdicts:',
        '- "strong": accurately captures the core change/guarantee of this hunk.',
        '- "partial": mostly right but omits a key branch, guard, or side effect in this hunk.',
        '- "missed": inaccurate, reversed, or vague hand-waving.',
        `- Set category to EXACTLY one of: ${REHAB_CATEGORIES.join(', ')}.`,
        '- Return ONLY pure JSON matching this exact shape:',
        '{"verdict":"strong|partial|missed","category":"control-flow","feedback":"1-2 crisp sentences directly checking the note against the hunk.","missedDetail":"Short missing nuance, or empty string if strong."}'
    ].join('\n');

    const userContent = [
        `Hunk diff:\n${hunkDiff}`,
        `Developer sign-off note: ${note}`
    ].join('\n\n');

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
        ],
        { maxTokens: 900, signal: options.signal }
    );

    const verdict = normalizeVerdict(parsed.verdict, 'partial');
    return {
        verdict,
        category: normalizeCategory(parsed.category),
        feedback: (typeof parsed.feedback === 'string' && parsed.feedback.trim())
            ? parsed.feedback.trim()
            : 'No feedback returned.',
        missedDetail: typeof parsed.missedDetail === 'string' ? parsed.missedDetail.trim() : ''
    };
}

/* =========================================================================
 * Mode: PR Reviewer ("Attack the Diff")
 * ========================================================================= */

export function createPrReviewExam(modelId) {
    const now = Date.now();
    return {
        id: `exam_${now}`,
        mode: 'pr_review',
        model: modelId || '',
        difficulty: 'standard',
        createdAt: now,
        completedAt: null,
        status: 'in_progress',
        questions: [],
        data: {
            threads: []
        },
        summary: {
            strong: 0,
            partial: 0,
            missed: 0,
            answered: 0,
            total: 0,
            scorePercent: null,
            weakTags: []
        }
    };
}

/**
 * Streams a concise PR-Author response to a reviewer comment pinned to one line.
 */
export async function replyAsPrAuthor(session, thread, userComment, modelId, options = {}) {
    const hunkDiff = buildSingleHunkDiffDigest(session, thread.filePath, thread.hunkIndex, 7000);
    const lineRef = thread.lineNum ? `line ${thread.lineNum}` : `hunk #${(thread.hunkIndex || 0) + 1}`;

    const messages = [
        {
            role: 'system',
            content: [
                'You are the PR Author responding to a teammate\'s inline code review comment on a specific line in your diff.',
                'Hard rules:',
                '- Ground your response strictly in the diff hunk provided.',
                '- If the reviewer caught a genuine bug, missing guard, or fragile assumption, concede it clearly (e.g. "Good catch — ...") and suggest the concise fix.',
                '- If the code already handles it or there is a deliberate trade-off, point directly to the exact line/symbol that handles it.',
                '- Keep replies direct and under ~140 words.'
            ].join('\n')
        },
        {
            role: 'user',
            content: [
                `Diff hunk (${thread.filePath}, ${lineRef}):\n${hunkDiff}`,
                `Pinned line: ${thread.lineSign || ' '}${thread.lineText || ''}`
            ].join('\n\n')
        }
    ];

    const prior = Array.isArray(thread.messages) ? thread.messages.slice(-10) : [];
    prior.forEach(turn => {
        if (turn && (turn.role === 'user' || turn.role === 'assistant') && turn.content) {
            messages.push({ role: turn.role, content: turn.content });
        }
    });
    messages.push({ role: 'user', content: userComment });

    return await streamCompletionMarkdown(modelId, messages, {
        maxTokens: 1000,
        signal: options.signal,
        onDelta: options.onDelta
    });
}

/* =========================================================================
 * Mode: Line Spotlight (Click-to-Interrogate)
 * ========================================================================= */

export function createSpotlightExam(session, modelId) {
    const now = Date.now();
    const totalHunks = enumerateSessionHunks(session).length;
    return {
        id: `exam_${now}`,
        mode: 'spotlight',
        model: modelId || '',
        difficulty: 'standard',
        createdAt: now,
        completedAt: null,
        status: 'in_progress',
        questions: [],
        data: {
            totalHunks,
            exploredHunks: [],
            entries: []
        },
        summary: {
            strong: 0,
            partial: 0,
            missed: 0,
            answered: 0,
            total: totalHunks,
            scorePercent: null,
            weakTags: []
        }
    };
}

/**
 * Verifies the developer's hypothesis about a single clicked line against its hunk.
 */
export async function verifyLineSpotlight(session, target, hypothesis, modelId, options = {}) {
    const trimmed = typeof hypothesis === 'string' ? hypothesis.trim() : '';
    if (!trimmed) throw new Error('Write what you think this line does first.');
    const hunkDiff = buildSingleHunkDiffDigest(session, target.filePath, target.hunkIndex, 6500);

    const systemPrompt = [
        'You are a pragmatic senior engineer checking a developer\'s quick read of ONE highlighted line inside a diff hunk.',
        'Verdicts:',
        '- "strong": their explanation of this line\'s purpose/effect is accurate.',
        '- "partial": mostly right, but misses an important nuance, branch, or side effect.',
        '- "missed": inaccurate or backwards.',
        `- Set category to EXACTLY one of: ${REHAB_CATEGORIES.join(', ')}.`,
        '- Return ONLY pure JSON matching this exact shape:',
        '{"verdict":"strong|partial|missed","category":"control-flow","feedback":"1-3 concise sentences responding to their read.","clarification":"One short concrete takeaway or edge case if relevant, else empty string."}'
    ].join('\n');

    const userContent = [
        `Hunk diff (${target.filePath}):\n${hunkDiff}`,
        `Highlighted line: ${target.lineSign || ' '}${target.lineText || ''}`,
        `Developer\'s read: ${trimmed}`
    ].join('\n\n');

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
        ],
        { maxTokens: 900, signal: options.signal }
    );

    return {
        verdict: normalizeVerdict(parsed.verdict, 'partial'),
        category: normalizeCategory(parsed.category),
        feedback: (typeof parsed.feedback === 'string' && parsed.feedback.trim())
            ? parsed.feedback.trim()
            : 'No feedback returned.',
        clarification: typeof parsed.clarification === 'string' ? parsed.clarification.trim() : ''
    };
}

/**
 * Streams a focused answer to a targeted probe on a single clicked diff line.
 */
export async function probeLineSpotlight(session, target, question, modelId, options = {}) {
    const trimmed = typeof question === 'string' ? question.trim() : '';
    if (!trimmed) throw new Error('Enter a question or pick a probe chip first.');
    const hunkDiff = buildSingleHunkDiffDigest(session, target.filePath, target.hunkIndex, 6500);

    const messages = [
        {
            role: 'system',
            content: [
                'You are a concise senior engineer answering a targeted question about ONE highlighted line in a code diff.',
                'Be concrete, cite surrounding symbols in the hunk, and keep the answer under ~140 words.'
            ].join('\n')
        },
        {
            role: 'user',
            content: [
                `Hunk diff (${target.filePath}):\n${hunkDiff}`,
                `Highlighted line: ${target.lineSign || ' '}${target.lineText || ''}`,
                `Question: ${trimmed}`
            ].join('\n\n')
        }
    ];

    return await streamCompletionMarkdown(modelId, messages, {
        maxTokens: 1000,
        signal: options.signal,
        onDelta: options.onDelta
    });
}
