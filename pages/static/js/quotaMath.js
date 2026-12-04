import { CREDIT_UNIT, dayKeyFromDate, dateFromDayKey, rangeStartKey } from './tokenStats.js';
import { QUOTA_LOW_PERCENT, QUOTA_CRITICAL_PERCENT } from './config.js';

/**
 * Pure helpers for the Copilot quota meter and the Copilot tab. No DOM access.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const CREDITS_SNAPSHOT_ID = 'premium_interactions';

export function quotaLevel(percentRemaining) {
    const percent = Number(percentRemaining) || 0;
    if (percent >= QUOTA_LOW_PERCENT) return 'ok';
    if (percent >= QUOTA_CRITICAL_PERCENT) return 'low';
    return 'critical';
}

function snapshotsOf(data) {
    return (data && Array.isArray(data.snapshots)) ? data.snapshots : [];
}

/** The allowance the meter leads with, as chosen by the server, or null. */
export function headlineSnapshot(data) {
    const id = data ? data.headline : null;
    if (!id) return null;
    return snapshotsOf(data).find(s => s && s.id === id) || null;
}

/** The AI credits allowance (GitHub's premium_interactions snapshot), or null. */
export function creditSnapshot(data) {
    return snapshotsOf(data).find(s => s && s.id === CREDITS_SNAPSHOT_ID) || null;
}

export function hasCreditAllowance(snapshot) {
    return Boolean(snapshot && snapshot.has_quota && !snapshot.unlimited);
}

/** True on a credit-billed plan that includes no AI credits, such as Copilot Free. */
export function creditsNotIncluded(data) {
    const snapshot = creditSnapshot(data);
    return Boolean(data && data.token_based_billing && snapshot && !snapshot.has_quota);
}

export function parseResetDate(text) {
    if (typeof text !== 'string' || !text) return null;
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * First day of the billing cycle as a local YYYY-MM-DD key: one month before
 * the reset. Falls back to the calendar month when the reset is unknown.
 */
export function cycleStartKey(resetDate, now) {
    if (!(resetDate instanceof Date)) return rangeStartKey('month', now);
    const start = new Date(Date.UTC(resetDate.getUTCFullYear(), resetDate.getUTCMonth() - 1, resetDate.getUTCDate()));
    return dayKeyFromDate(start);
}

/** Day keys sort lexicographically, so a string compare is a date compare. */
export function filterDailySince(daily, startKey) {
    if (!Array.isArray(daily)) return [];
    return daily.filter(b => b && typeof b.date === 'string' && b.date >= startKey);
}

/** Days since the cycle started, never below one so a rate cannot explode. */
export function daysElapsedSince(startKey, now) {
    const start = dateFromDayKey(startKey);
    const ref = now || new Date();
    if (!start) return 1;
    return Math.max(1, (ref.getTime() - start.getTime()) / DAY_MS);
}

export function describeResetIn(resetDate, now) {
    const ms = resetDate.getTime() - (now || new Date()).getTime();
    if (ms <= 0) return 'resets soon';
    const days = Math.floor(ms / DAY_MS);
    if (days >= 1) return 'resets in ' + days + 'd';
    return 'resets in ' + Math.max(1, Math.ceil(ms / HOUR_MS)) + 'h';
}

/** Credits split into uncached input, cached input and output, or null without a rate. */
export function creditParts(inputTokens, cachedTokens, outputTokens, rate) {
    if (!rate || typeof rate !== 'object') return null;
    const input = Math.max(0, Number(inputTokens) || 0);
    const cached = Math.min(input, Math.max(0, Number(cachedTokens) || 0));
    const output = Math.max(0, Number(outputTokens) || 0);
    return {
        input: (input - cached) * (Number(rate.input) || 0) / CREDIT_UNIT,
        cached: cached * (Number(rate.cached_input) || 0) / CREDIT_UNIT,
        output: output * (Number(rate.output) || 0) / CREDIT_UNIT
    };
}

export function burnRate(used, days) {
    return days > 0 ? Math.max(0, Number(used) || 0) / days : 0;
}

export function runOutDate(remaining, ratePerDay, now) {
    if (!(ratePerDay > 0)) return null;
    const left = Math.max(0, Number(remaining) || 0);
    return new Date((now || new Date()).getTime() + (left / ratePerDay) * DAY_MS);
}

export function turnsLeft(remaining, creditsPerTurn) {
    if (!(creditsPerTurn > 0)) return null;
    return Math.floor(Math.max(0, Number(remaining) || 0) / creditsPerTurn);
}

/** Credits GitHub counted that this app did not send: other editors, the CLI, naming runs. */
export function elsewhereCredits(usedByGitHub, attributed) {
    return Math.max(0, (Number(usedByGitHub) || 0) - (Number(attributed) || 0));
}

export function shareOf(part, whole) {
    return whole > 0 ? Math.max(0, Number(part) || 0) / whole : 0;
}

/** Whole numbers stay whole; small fractions keep enough digits to read. */
export function formatAmount(value) {
    const n = Number(value) || 0;
    const digits = Number.isInteger(n) ? 0 : (Math.abs(n) < 10 ? 2 : 1);
    return n.toLocaleString(undefined, { maximumFractionDigits: digits });
}
