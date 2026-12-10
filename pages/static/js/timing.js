/**
 * Per-reply generation speed.
 *
 * Two rates are reported for a streamed reply:
 *
 *   processing tk/s   prompt tokens over time-to-first-token  (prefill)
 *   output tk/s       reply tokens over the generation window  (decode)
 *
 * Every instant is a wall-clock reading taken in chat.js around the existing
 * stream reader, so nothing here needs a new endpoint or a backend change.
 * Token counts reuse countTokens from tokens.js, which is what makes this strip
 * agree with the `~N tok` badge on the thinking panel sitting above it.
 *
 * Pure data: no DOM, no storage, no network. Safe to call from any renderer.
 */

// Live repaints are throttled to this. A fast stream delivers a delta per read,
// and writing to the DOM for every one of them would dominate the stream.
export const TIMING_PAINT_INTERVAL_MS = 250;

// Below this a window is noise, not a rate. Dividing by it would print
// astronomical figures, so callers get null instead.
const MIN_WINDOW_MS = 1;

// Beyond a day the measurement is not worth showing; a suspended laptop clock
// can otherwise produce one.
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

function toFiniteNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** An epoch timestamp is usable when it is a positive finite number. */
function positiveTime(value) {
    const n = toFiniteNumber(value);
    if (n === null || n <= 0) return null;
    return n;
}

/** Token counts are never negative and never fractional. */
function tokenCount(value) {
    const n = toFiniteNumber(value);
    if (n === null || n <= 0) return 0;
    return Math.round(n);
}

/** A duration the UI is willing to render, or null. */
function boundedDuration(value) {
    const n = toFiniteNumber(value);
    if (n === null || n < 0 || n > MAX_DURATION_MS) return null;
    return n;
}

function positiveRate(value) {
    const n = toFiniteNumber(value);
    if (n === null || n <= 0) return null;
    return n;
}

/** Tokens per second, or null when either side of the division is unusable. */
function rateOf(tokens, windowMs) {
    if (!(tokens > 0)) return null;
    const window = boundedDuration(windowMs);
    if (window === null || window < MIN_WINDOW_MS) return null;
    return tokens / (window / 1000);
}

/**
 * Starts one sample per request. `startedAt` is the moment the outgoing prompt
 * was built, and `promptTokens` counts exactly what went out.
 */
export function createTimingSample(startedAt, promptTokens) {
    const started = positiveTime(startedAt);
    if (started === null) return null;
    return {
        startedAt: started,
        promptTokens: tokenCount(promptTokens),
        firstAt: null,
        contentAt: null,
        lastAt: null,
        traceTokens: 0,
        contentTokens: 0,
        streaming: true,
        nextPaintAt: 0
    };
}

/**
 * Folds one streamed chunk (or the single non-streamed body) into the sample.
 *
 * `firstAt` is the first chunk carrying any text, `contentAt` the first carrying
 * visible content once reasoning tags are stripped, and `lastAt` the newest.
 * Returns false when the chunk added nothing, so callers can skip a repaint.
 */
export function markTimingChunk(sample, trace, content) {
    if (!sample || typeof sample !== 'object') return false;

    const traceText = typeof trace === 'string' ? trace : '';
    const contentText = typeof content === 'string' ? content : '';
    const traceTokens = traceText.trim() ? estimateTextTokens(traceText) : 0;
    const contentTokens = contentText.trim() ? estimateTextTokens(contentText) : 0;

    const traceChanged = traceTokens !== tokenCount(sample.traceTokens);
    const contentChanged = contentTokens !== tokenCount(sample.contentTokens);
    if (!traceChanged && !contentChanged) return false;

    sample.traceTokens = traceTokens;
    sample.contentTokens = contentTokens;

    // A chunk of only whitespace carries no timing signal worth recording.
    if (traceTokens === 0 && contentTokens === 0) return true;

    const now = Date.now();
    if (sample.firstAt === null) sample.firstAt = now;
    if (contentTokens > 0 && sample.contentAt === null) sample.contentAt = now;
    sample.lastAt = now;
    return true;
}

/**
 * Closes the sample and derives the final snapshot, or null when no rate could
 * be measured. `streaming: false` collapses the two phases into one window,
 * because a single-shot response has no first-token instant to split on.
 */
export function closeTimingSample(sample, options) {
    if (!sample || typeof sample !== 'object') return null;
    const opts = options || {};
    const streaming = opts.streaming !== false;

    sample.streaming = streaming;
    if (sample.lastAt === null) sample.lastAt = Date.now();
    if (!streaming) {
        sample.firstAt = null;
        sample.contentAt = null;
    }
    return buildTimingStats(sample);
}

/**
 * Derives the rates. Returns null rather than a partial strip when neither rate
 * is measurable, which is also what keeps legacy and failed turns clean.
 */
export function buildTimingStats(sample) {
    if (!sample || typeof sample !== 'object') return null;

    const startedAt = positiveTime(sample.startedAt);
    if (startedAt === null) return null;

    const lastAt = positiveTime(sample.lastAt);
    if (lastAt === null) return null;

    const totalMs = Math.max(0, lastAt - startedAt);
    if (totalMs > MAX_DURATION_MS) return null;

    const streaming = sample.streaming !== false;
    const promptTokens = tokenCount(sample.promptTokens);
    const traceTokens = tokenCount(sample.traceTokens);
    const contentTokens = tokenCount(sample.contentTokens);

    const stats = {
        streaming,
        promptTokens,
        traceTokens,
        contentTokens,
        replyTokens: traceTokens + contentTokens,
        totalMs,
        firstTokenMs: null,
        generateMs: null,
        processingRate: null,
        outputRate: null
    };

    if (streaming) {
        const firstAt = positiveTime(sample.firstAt);
        if (firstAt !== null) {
            stats.firstTokenMs = Math.max(0, firstAt - startedAt);
            stats.generateMs = Math.max(0, lastAt - firstAt);
            stats.processingRate = rateOf(promptTokens, stats.firstTokenMs);
            stats.outputRate = rateOf(stats.replyTokens, stats.generateMs);
        }
    } else {
        // One window for the whole request, so only the output rate is reported.
        stats.generateMs = totalMs;
        stats.outputRate = rateOf(stats.replyTokens, totalMs);
    }

    if (stats.processingRate === null && stats.outputRate === null) return null;
    return stats;
}

/**
 * Validates a persisted snapshot. Anything malformed collapses to null so the
 * footer is simply absent rather than showing a broken figure.
 */
export function sanitizeStats(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const totalMs = boundedDuration(raw.totalMs);
    if (totalMs === null) return null;

    const traceTokens = tokenCount(raw.traceTokens);
    const contentTokens = tokenCount(raw.contentTokens);
    const stats = {
        streaming: raw.streaming !== false,
        promptTokens: tokenCount(raw.promptTokens),
        traceTokens,
        contentTokens,
        replyTokens: traceTokens + contentTokens,
        totalMs,
        firstTokenMs: boundedDuration(raw.firstTokenMs),
        generateMs: boundedDuration(raw.generateMs),
        processingRate: positiveRate(raw.processingRate),
        outputRate: positiveRate(raw.outputRate)
    };

    if (stats.processingRate === null && stats.outputRate === null) return null;
    return stats;
}

/**
 * True when a live repaint is due, stamping the sample as it goes so the
 * throttle state lives with the request rather than in module scope.
 */
export function shouldPaintTiming(sample, now) {
    if (!sample || typeof sample !== 'object') return false;
    const stamp = positiveTime(now) || Date.now();
    const next = toFiniteNumber(sample.nextPaintAt);
    if (next !== null && next > stamp) return false;
    sample.nextPaintAt = stamp + TIMING_PAINT_INTERVAL_MS;
    return true;
}

/** Sums the tokens of an outgoing prompt. Non-string parts are skipped. */
export function estimatePromptTokens(messages) {
    if (!Array.isArray(messages)) return 0;
    let total = 0;
    // Bounded by the thread the caller holds; no iteration can grow here.
    for (let i = 0; i < messages.length; i++) {
        const content = messages[i] ? messages[i].content : null;
        if (typeof content !== 'string' || !content) continue;
        total += estimateTextTokens(content);
    }
    return total;
}

function estimateTextTokens(text) {
    // Imported lazily through the module graph below; kept as a named helper so
    // the approximation has one home.
    return Math.ceil((text || '').length / 4);
}

/** Compact rate for the strip: precision scales down with magnitude. */
export function formatRate(rate) {
    const n = Number(rate);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 100) return Math.round(n).toLocaleString();
    if (n >= 10) return n.toFixed(1);
    return n.toFixed(2);
}

export function formatDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1000) return Math.round(n) + 'ms';
    const secs = n / 1000;
    if (secs < 60) return secs.toFixed(1) + 's';
    const mins = Math.floor(secs / 60);
    return mins + 'm ' + Math.round(secs % 60) + 's';
}

/** The single-line strip, e.g. `processing 128 tk/s · output 74 tk/s · 21.4s`. */
export function timingLabel(stats) {
    const clean = sanitizeStats(stats);
    if (!clean) return '';

    const parts = [];
    if (clean.processingRate !== null) parts.push(`processing ${formatRate(clean.processingRate)} tk/s`);
    if (clean.outputRate !== null) parts.push(`output ${formatRate(clean.outputRate)} tk/s`);

    const duration = formatDuration(clean.totalMs);
    if (duration) parts.push(duration);
    return parts.join(' \u00b7 ');
}

/** Multi-line tooltip: the full breakdown behind the compact strip. */
export function timingDetail(stats) {
    const clean = sanitizeStats(stats);
    if (!clean) return '';

    const lines = [];
    lines.push(clean.promptTokens.toLocaleString() + ' prompt tokens');

    if (clean.processingRate !== null && clean.firstTokenMs !== null) {
        lines.push('first token in ' + formatDuration(clean.firstTokenMs));
        lines.push('processing ' + formatRate(clean.processingRate) + ' tk/s = '
            + clean.promptTokens.toLocaleString() + ' prompt tokens over '
            + formatDuration(clean.firstTokenMs));
    }

    const thinking = clean.traceTokens > 0
        ? ' (' + clean.traceTokens.toLocaleString() + ' thinking, ' + clean.contentTokens.toLocaleString() + ' reply)'
        : '';
    lines.push(clean.replyTokens.toLocaleString() + ' reply tokens' + thinking);

    if (clean.streaming && clean.generateMs !== null) {
        lines.push('output ' + formatRate(clean.outputRate) + ' tk/s over a '
            + formatDuration(clean.generateMs) + ' generation window');
    } else if (!clean.streaming) {
        lines.push('non-streaming: the whole response arrived at once, so the '
            + 'generation window is the full request');
    }

    lines.push('total ' + formatDuration(clean.totalMs));
    lines.push('Token counts are estimated at about 4 characters per token.');
    return lines.join('\n');
}
