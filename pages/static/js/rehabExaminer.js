/**
 * Examiner LLM engine for Rehab Exam Studio.
 *
 * Mode 1 (Oral Defense) is active now; EXAM_MODES is structured as a pluggable
 * registry so Mode 2 (Bug Hunt) and Mode 3 (Code Reconstruction) drop in on
 * subsequent payloads without reshaping the studio or persistence layer.
 */

import { REHAB_MAX_TOKENS_GENERATE, REHAB_MAX_TOKENS_GRADE } from './config.js';
import { scanJsonObjects, safeJsonParse } from './execution.js';
import { buildExaminerDiffDigest, buildSingleFileDiffDigest } from './rehabDiff.js';
import { store } from './storage.js';

export const REHAB_CATEGORIES = Object.freeze([
    'control-flow',
    'edge-cases',
    'state-mutation',
    'error-handling',
    'data-flow',
    'api-contract',
    'architecture'
]);

export const EXAM_MODES = Object.freeze([
    {
        id: 'defense',
        label: 'Oral Defense',
        icon: 'message-square-code',
        description: 'Defend the diff in your own words: execution traces, invariants, trade-offs, and failure modes.',
        available: true
    },
    {
        id: 'bughunt',
        label: 'Bug Hunt',
        icon: 'bug',
        description: 'Spot subtle injected flaws directly in a shadow copy of the diff.',
        available: false
    },
    {
        id: 'reconstruct',
        label: 'Code Reconstruction',
        icon: 'code-2',
        description: 'Rewrite a core logic block from scratch and get semantic grading against the original.',
        available: false
    }
]);

const MAX_SSE_CHUNKS = 50000;

function isModelStreamingEnabled(modelId) {
    const found = (store.allModels || []).find(m => m && m.id === modelId);
    return found ? found.stream_enabled !== false : true;
}

function extractUpstreamError(rawText, status) {
    try {
        const parsed = JSON.parse(rawText);
        if (parsed && parsed.error && parsed.error.message) return String(parsed.error.message);
    } catch (e) {
        // Non-JSON upstream error body; fall back to plain preview.
    }
    return `Examiner request failed (HTTP ${status}): ${(rawText || '').slice(0, 200)}`;
}

function extractFirstJsonObject(text) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const direct = safeJsonParse(text.trim());
    if (direct && typeof direct === 'object') return direct;
    const candidates = scanJsonObjects(text);
    for (let i = 0; i < candidates.length; i++) {
        const parsed = safeJsonParse(candidates[i].raw);
        if (parsed && typeof parsed === 'object') return parsed;
    }
    return null;
}

async function requestCompletionJson(modelId, messages, { maxTokens, signal }) {
    if (!modelId) throw new Error('Select an Examiner model first.');
    const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
            model: modelId,
            stream: false,
            temperature: 0.3,
            max_tokens: maxTokens,
            messages
        })
    });
    if (!res.ok) {
        const errText = await res.text();
        throw new Error(extractUpstreamError(errText, res.status));
    }
    const data = await res.json();
    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const msg = choice && choice.message ? choice.message : null;
    const content = (msg && typeof msg.content === 'string') ? msg.content : '';
    const parsed = extractFirstJsonObject(content);
    if (parsed) return parsed;

    const reasoning = (msg && typeof msg.reasoning_content === 'string') ? msg.reasoning_content : '';
    const fallback = extractFirstJsonObject(reasoning);
    if (fallback) return fallback;

    throw new Error('The Examiner model did not return valid JSON. Try again or pick another Examiner model.');
}

function normalizeCategory(raw) {
    const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return REHAB_CATEGORIES.includes(clean) ? clean : 'control-flow';
}

function normalizeGeneratedQuestions(rawList, sessionFiles, maxCount) {
    if (!Array.isArray(rawList)) return [];
    const defaultFile = (Array.isArray(sessionFiles) && sessionFiles[0]) ? sessionFiles[0].path : '';
    const out = [];
    const limit = Math.min(rawList.length, maxCount);
    for (let i = 0; i < limit; i++) {
        const item = rawList[i];
        if (!item || typeof item !== 'object') continue;
        const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : (typeof item.question === 'string' ? item.question.trim() : '');
        if (!prompt) continue;
        out.push({
            id: `Q${out.length + 1}`,
            category: normalizeCategory(item.category),
            file: (typeof item.file === 'string' && item.file.trim()) ? item.file.trim() : defaultFile,
            focus: (typeof item.focus === 'string') ? item.focus.trim().slice(0, 120) : '',
            prompt,
            rubric: (typeof item.rubric === 'string') ? item.rubric.trim() : '',
            answer: '',
            skipped: false,
            grade: null,
            followups: []
        });
    }
    return out;
}

/**
 * Mode 1 (Oral Defense): generates 2-4 sharp, diff-grounded open-ended questions.
 */
export async function generateDefenseExam(session, modelId, options = {}) {
    const count = Math.max(2, Math.min(4, Number(options.count) || 3));
    const difficulty = options.difficulty === 'strict' ? 'strict' : 'standard';
    const previousPrompts = Array.isArray(options.previousPrompts) ? options.previousPrompts.filter(Boolean).slice(-12) : [];
    const diffDigest = buildExaminerDiffDigest(session);
    if (!diffDigest) throw new Error('This session has no diff content to examine.');

    const strictnessGuidance = difficulty === 'strict'
        ? 'Be demanding like a staff engineer in a high-stakes code review: probe subtle edge cases, failure paths, state invariants, ordering/concurrency hazards, and caller assumptions.'
        : 'Be practical and fair like a senior teammate: focus on the core mechanism, real edge cases, why key guards/structures exist, and what breaks if assumptions change.';

    const avoidSection = previousPrompts.length > 0
        ? `\nAvoid repeating or rephrasing these previously asked questions:\n${previousPrompts.map((p, i) => `${i + 1}. ${p}`).join('\n')}\n`
        : '';

    const systemPrompt = [
        'You are a pragmatic senior software engineer conducting an Oral Defense exam on a real code diff.',
        `Generate exactly ${count} sharp, escalating open-ended questions that verify the developer genuinely understands the change.`,
        strictnessGuidance,
        'Hard rules:',
        '- Every question MUST be grounded strictly in the diff provided. Never ask about unseen files or language trivia.',
        '- Never produce multiple-choice options. Each question must be answerable in 1 to 4 concise sentences.',
        '- Mix angles across questions: trace a concrete input, justify a design/guard choice, predict what breaks on an edge case or if a line changes.',
        `- Set category to EXACTLY one of: ${REHAB_CATEGORIES.join(', ')}.`,
        '- Include a concise hidden grading rubric listing the 2-3 specific points a strong answer must cover.',
        '- Return ONLY pure JSON matching this exact shape (no markdown commentary outside JSON):',
        '{"questions":[{"id":"Q1","category":"edge-cases","file":"path/to/file.py","focus":"short 3-5 word topic","prompt":"Clear open-ended question?","rubric":"Key points a strong answer mentions."}]}'
    ].join('\n');

    const contextParts = [];
    if (session.title) contextParts.push(`Change title: ${session.title}`);
    if (session.commitMessage) contextParts.push(`Commit message: ${session.commitMessage}`);
    if (session.userRequest) contextParts.push(`Original request: ${session.userRequest.slice(0, 800)}`);
    contextParts.push(`Diff:\n${diffDigest}`);
    if (avoidSection) contextParts.push(avoidSection);

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: contextParts.join('\n\n') }
        ],
        { maxTokens: REHAB_MAX_TOKENS_GENERATE, signal: options.signal }
    );

    const questions = normalizeGeneratedQuestions(parsed.questions, session.files, count);
    if (questions.length === 0) {
        throw new Error('The Examiner returned no usable questions. Try generating again.');
    }

    const now = Date.now();
    return {
        id: `exam_${now}`,
        mode: 'defense',
        model: modelId,
        difficulty,
        createdAt: now,
        completedAt: null,
        status: 'in_progress',
        questions,
        summary: {
            strong: 0,
            partial: 0,
            missed: 0,
            answered: 0,
            total: questions.length,
            scorePercent: null,
            weakTags: []
        }
    };
}

/**
 * Grades one Oral Defense answer semantically against the actual diff and rubric.
 */
export async function gradeDefenseAnswer(session, question, userAnswer, modelId, options = {}) {
    const skipped = Boolean(options.skipped);
    const trimmed = typeof userAnswer === 'string' ? userAnswer.trim() : '';
    const fileDiff = buildSingleFileDiffDigest(session, question.file);

    const systemPrompt = [
        'You are a fair, rigorous senior engineer grading an Oral Defense answer about a real code diff.',
        'Grade strictly on technical correctness and real understanding of the code—NEVER penalise informal wording or different terminology if the mechanism is right.',
        'Verdicts:',
        '- "strong": accurately explains the core mechanism and key consequence/edge case.',
        '- "partial": gets the gist right but misses a meaningful nuance, branch, or failure mode.',
        '- "missed": wrong, vague hand-waving, or skipped.',
        'Return ONLY pure JSON matching this exact shape:',
        '{"verdict":"strong|partial|missed","feedback":"2-4 concise sentences responding directly to what the developer wrote (markdown allowed).","missedPoints":["short specific gap if any"],"modelAnswer":"Concise 2-3 sentence reference answer grounded in the diff."}'
    ].join('\n');

    const userContent = [
        `Relevant diff:\n${fileDiff}`,
        `Question (${question.category}): ${question.prompt}`,
        question.rubric ? `Grading rubric: ${question.rubric}` : '',
        skipped
            ? 'Developer action: SKIPPED / asked to reveal the answer. Mark verdict as "missed" and clearly explain the right answer.'
            : `Developer answer:\n${trimmed}`
    ].filter(Boolean).join('\n\n');

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
        ],
        { maxTokens: REHAB_MAX_TOKENS_GRADE, signal: options.signal }
    );

    let verdict = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toLowerCase() : 'missed';
    if (skipped || (verdict !== 'strong' && verdict !== 'partial' && verdict !== 'missed')) {
        verdict = skipped ? 'missed' : 'partial';
    }
    const score = verdict === 'strong' ? 2 : (verdict === 'partial' ? 1 : 0);
    const missedPoints = Array.isArray(parsed.missedPoints)
        ? parsed.missedPoints.filter(p => typeof p === 'string' && p.trim()).map(p => p.trim()).slice(0, 6)
        : [];

    return {
        verdict,
        score,
        feedback: (typeof parsed.feedback === 'string' && parsed.feedback.trim())
            ? parsed.feedback.trim()
            : 'No detailed feedback was returned.',
        missedPoints,
        modelAnswer: (typeof parsed.modelAnswer === 'string') ? parsed.modelAnswer.trim() : ''
    };
}

/**
 * Streams a concise Socratic follow-up / debate reply inside a graded question card.
 */
export async function askDefenseFollowup(session, question, userMessage, modelId, options = {}) {
    if (!modelId) throw new Error('Select an Examiner model first.');
    const fileDiff = buildSingleFileDiffDigest(session, question.file, 10000);
    const grade = question.grade || {};
    const onDelta = typeof options.onDelta === 'function' ? options.onDelta : () => {};

    const messages = [
        {
            role: 'system',
            content: [
                'You are the senior engineer Examiner discussing one Oral Defense question with the developer.',
                'Be direct, concrete, and concise (under ~150 words unless code tracing requires more).',
                'Reference exact lines or symbols from the diff. If the developer pushes back with a valid engineering point, acknowledge it honestly.'
            ].join('\n')
        },
        {
            role: 'user',
            content: [
                `Relevant diff:\n${fileDiff}`,
                `Original question: ${question.prompt}`,
                `Developer original answer: ${question.answer || '(skipped)'}`,
                `Your grade (${grade.verdict || 'ungraded'}): ${grade.feedback || ''}`
            ].join('\n\n')
        }
    ];

    const prior = Array.isArray(question.followups) ? question.followups.slice(-12) : [];
    prior.forEach(turn => {
        if (turn && (turn.role === 'user' || turn.role === 'assistant') && turn.content) {
            messages.push({ role: turn.role, content: turn.content });
        }
    });
    messages.push({ role: 'user', content: userMessage });

    const stream = isModelStreamingEnabled(modelId);
    const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: options.signal,
        body: JSON.stringify({
            model: modelId,
            stream,
            temperature: 0.3,
            max_tokens: 1500,
            messages
        })
    });
    if (!res.ok) {
        const errText = await res.text();
        throw new Error(extractUpstreamError(errText, res.status));
    }

    if (!stream || !res.body) {
        const data = await res.json();
        const text = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
        onDelta(text);
        return text.trim();
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    let chunks = 0;

    while (chunks < MAX_SSE_CHUNKS) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks++;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
                const parsed = JSON.parse(payload);
                const delta = parsed && parsed.choices && parsed.choices[0] && parsed.choices[0].delta;
                if (delta && typeof delta.content === 'string' && delta.content) {
                    fullText += delta.content;
                    onDelta(fullText);
                }
            } catch (e) {
                // Ignore partial keepalive frames.
            }
        }
    }

    return fullText.trim();
}
