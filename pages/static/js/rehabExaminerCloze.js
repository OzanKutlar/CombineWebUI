/**
 * Smart Inline Cloze examiner engine powering:
 *   - Semantic Expression Cloze (`cloze`)
 *   - Contract & Boundary Cloze (`contract_cloze`)
 *
 * All LLM-selected targets are verified verbatim against actual rendered `+`
 * diff lines so small models can never corrupt the diff or invent fake answers.
 */

import { REHAB_MAX_TOKENS_GENERATE } from './config.js';
import {
    collectAddedDiffLines,
    buildSingleHunkDiffDigest
} from './rehabDiff.js';
import {
    REHAB_CATEGORIES,
    normalizeCategory,
    requestCompletionJson
} from './rehabExaminer.js';

const MAX_CANDIDATE_PROMPT_CHARS = 16000;

function buildCandidateLinesDigest(candidates) {
    const lines = [];
    let used = 0;
    let lastFile = '';
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (c.filePath !== lastFile) {
            const hdr = `--- FILE: ${c.filePath} ---`;
            lines.push(hdr);
            used += hdr.length + 1;
            lastFile = c.filePath;
        }
        const row = `${c.lineId} (line ${c.lineNum}): ${c.text}`;
        if (used + row.length > MAX_CANDIDATE_PROMPT_CHARS) break;
        lines.push(row);
        used += row.length + 1;
    }
    return lines.join('\n');
}

function stripWrappingBackticks(str) {
    const trimmed = typeof str === 'string' ? str.trim() : '';
    if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
        return trimmed.slice(1, -1).trim();
    }
    return trimmed;
}

function resolveCandidateForBlank(rawItem, byId, candidates, usedLineKeys) {
    const target = stripWrappingBackticks(rawItem.target || rawItem.expression || rawItem.blank || '');
    if (!target || target.length < 2 || target.length > 90) return null;

    const rawId = typeof rawItem.lineId === 'string' ? rawItem.lineId.trim().toUpperCase() : '';
    const direct = rawId ? byId.get(rawId) : null;
    if (direct && !usedLineKeys.has(direct.lineKey) && direct.text.includes(target)) {
        return { candidate: direct, target };
    }

    // Small-model recovery: if lineId drifted slightly, find the unique/first
    // unused candidate line containing the exact verbatim target.
    const hintFile = typeof rawItem.file === 'string' ? rawItem.file.trim().toLowerCase() : '';
    let fallback = null;
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (usedLineKeys.has(c.lineKey)) continue;
        if (!c.text.includes(target)) continue;
        if (hintFile && c.filePath.toLowerCase().endsWith(hintFile)) {
            return { candidate: c, target };
        }
        if (!fallback) fallback = c;
    }
    return fallback ? { candidate: fallback, target } : null;
}

/**
 * Generates 3-6 verbatim-verified Cloze blanks for either Semantic Expression
 * Cloze (`cloze`) or Contract & Boundary Cloze (`contract_cloze`).
 */
export async function generateClozeExam(session, modelId, options = {}) {
    const mode = options.mode === 'contract_cloze' ? 'contract_cloze' : 'cloze';
    const count = Math.max(2, Math.min(6, Number(options.count) || 4));
    const candidates = collectAddedDiffLines(session);
    if (candidates.length === 0) {
        throw new Error('This diff has no added code lines suitable for Cloze blanks.');
    }

    const focusGuidance = mode === 'contract_cloze'
        ? [
            'Focus specifically on CONTRACT & BOUNDARY edges across the diff:',
            '- Default parameter values, boundary caps/constants, dict/JSON payload keys, HTTP status codes, route paths, or early-exit return sentinels (e.g. None, null, [], False, 404).',
            '- Pick expressions a developer can deduce by reading callers, sibling files, or surrounding guards.'
        ].join('\n')
        : [
            'Focus specifically on LOAD-BEARING EXPRESSIONS inside the diff:',
            '- Guard conditions, comparison/boolean expressions, key method calls, slice/index logic, fallback values, or state-mutation arguments.',
            '- Avoid boring imports, comments, or bare boilerplate keywords.'
        ].join('\n');

    const systemPrompt = [
        'You are selecting fill-in-the-blank expressions from real added (`+`) code lines for a coding comprehension drill.',
        `Select up to ${count} distinct lines from the numbered list below.`,
        focusGuidance,
        'CRITICAL RULES:',
        '- "target" MUST be an EXACT, character-for-character verbatim substring of the chosen line (4 to 45 chars is ideal; never the whole line unless the line is very short).',
        '- Pick at most ONE blank per lineId. Spread picks across different hunks/files when possible.',
        '- "hint" must be a crisp 4-8 word intent clue describing what the masked expression accomplishes WITHOUT giving away the exact code.',
        `- "category" must be EXACTLY one of: ${REHAB_CATEGORIES.join(', ')}.`,
        '- Return ONLY pure JSON matching this exact shape:',
        '{"blanks":[{"lineId":"L12","target":"checked >= MAX_REHAB_SESSIONS","hint":"stop scanning once session cap is hit","category":"edge-cases"}]}'
    ].join('\n');

    const userParts = [];
    if (session.title) userParts.push(`Change title: ${session.title}`);
    if (session.commitMessage) userParts.push(`Commit message: ${session.commitMessage}`);
    userParts.push(`Candidate added lines:\n${buildCandidateLinesDigest(candidates)}`);

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userParts.join('\n\n') }
        ],
        { maxTokens: REHAB_MAX_TOKENS_GENERATE, signal: options.signal, temperature: 0.2 }
    );

    const rawBlanks = Array.isArray(parsed.blanks) ? parsed.blanks : [];
    const byId = new Map(candidates.map(c => [c.lineId, c]));
    const usedLineKeys = new Set();
    const verified = [];

    for (let i = 0; i < rawBlanks.length && verified.length < count; i++) {
        const item = rawBlanks[i];
        if (!item || typeof item !== 'object') continue;
        const resolved = resolveCandidateForBlank(item, byId, candidates, usedLineKeys);
        if (!resolved) continue;
        const { candidate, target } = resolved;
        usedLineKeys.add(candidate.lineKey);
        verified.push({
            id: `B${verified.length + 1}`,
            fileIndex: candidate.fileIndex,
            filePath: candidate.filePath,
            hunkIndex: candidate.hunkIndex,
            lineIndex: candidate.lineIndex,
            lineKey: candidate.lineKey,
            lineNum: candidate.lineNum,
            lineText: candidate.text,
            target,
            hint: (typeof item.hint === 'string' && item.hint.trim())
                ? item.hint.trim().slice(0, 140)
                : 'Fill in the missing expression',
            category: normalizeCategory(item.category),
            userAnswer: '',
            verdict: null,
            matchKind: '',
            feedback: '',
            revealed: false,
            hintLevel: 0
        });
    }

    if (verified.length === 0) {
        throw new Error('Could not anchor any valid verbatim blanks from the model response. Try generating again or pick another Examiner model.');
    }

    const now = Date.now();
    return {
        id: `exam_${now}`,
        mode,
        model: modelId,
        difficulty: 'standard',
        createdAt: now,
        completedAt: null,
        status: 'in_progress',
        questions: [],
        data: {
            blanks: verified
        },
        summary: {
            strong: 0,
            partial: 0,
            missed: 0,
            answered: 0,
            total: verified.length,
            scorePercent: null,
            weakTags: []
        }
    };
}

function normalizeCodeToken(str) {
    if (typeof str !== 'string') return '';
    return str
        .trim()
        .replace(/;+$/, '')
        .replace(/'/g, '"')
        .replace(/\s*([()\[\]{},.:=<>!+\-*/%&|?]+)\s*/g, '$1')
        .replace(/\s+/g, ' ');
}

/**
 * Instant ground-truth check against the real diff substring.
 * Ignores trivial spacing/quote differences so fair answers pass immediately.
 */
export function checkClozeAnswerLocal(target, userAnswer) {
    const cleanUser = typeof userAnswer === 'string' ? userAnswer.trim() : '';
    if (!cleanUser) return { matched: false, kind: 'empty' };
    const cleanTarget = typeof target === 'string' ? target.trim() : '';
    if (cleanUser === cleanTarget) return { matched: true, kind: 'exact' };
    if (normalizeCodeToken(cleanUser) === normalizeCodeToken(cleanTarget)) {
        return { matched: true, kind: 'normalized' };
    }
    return { matched: false, kind: 'mismatch' };
}

/** Generates a progressive non-LLM character clue for a target expression. */
export function formatClozeClue(target, level) {
    const str = typeof target === 'string' ? target : '';
    if (!str || level <= 0) return '';
    if (level === 1) {
        if (str.length <= 3) return `${str[0]}${'•'.repeat(Math.max(0, str.length - 1))} (${str.length} chars)`;
        return `${str[0]}${'•'.repeat(Math.min(18, str.length - 2))}${str[str.length - 1]} (${str.length} chars)`;
    }
    const chars = [];
    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (i === 0 || i === str.length - 1 || /[^A-Za-z0-9_]/.test(ch) || i % 3 === 0) {
            chars.push(ch);
        } else {
            chars.push('•');
        }
    }
    return chars.join('');
}

/**
 * Narrow single-hunk semantic equivalence check for non-exact answers that may
 * still be logically equivalent (e.g., `!arr.length` vs `arr.length === 0`).
 */
export async function checkClozeEquivalence(session, blank, userAnswer, modelId, options = {}) {
    const trimmed = typeof userAnswer === 'string' ? userAnswer.trim() : '';
    if (!trimmed) throw new Error('Enter an expression first.');
    const hunkDiff = buildSingleHunkDiffDigest(session, blank.filePath, blank.hunkIndex, 6000);

    const systemPrompt = [
        'You are checking whether a developer\'s fill-in-the-blank code expression is semantically equivalent to the original expression in this single diff line.',
        'Verdicts:',
        '- "strong": semantically equivalent in this context (same behavior/types/edge cases, even if written differently).',
        '- "partial": right idea, but differs on an edge case, operator, type, or naming.',
        '- "missed": wrong behavior or invalid syntax.',
        '- Return ONLY pure JSON matching this exact shape:',
        '{"verdict":"strong|partial|missed","feedback":"1-2 crisp sentences comparing their expression to the original."}'
    ].join('\n');

    const userContent = [
        `Hunk context (${blank.filePath}):\n${hunkDiff}`,
        `Original line: ${blank.lineText}`,
        `Original masked expression: ${blank.target}`,
        `Developer\'s expression: ${trimmed}`
    ].join('\n\n');

    const parsed = await requestCompletionJson(
        modelId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
        ],
        { maxTokens: 600, signal: options.signal, temperature: 0.1 }
    );

    let verdict = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toLowerCase() : 'missed';
    if (verdict !== 'strong' && verdict !== 'partial' && verdict !== 'missed') verdict = 'partial';
    return {
        verdict,
        feedback: (typeof parsed.feedback === 'string' && parsed.feedback.trim())
            ? parsed.feedback.trim()
            : 'Checked against original expression.'
    };
}
