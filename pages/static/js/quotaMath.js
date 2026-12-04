import { CREDIT_UNIT, dayKeyFromDate, dateFromDayKey, rangeStartKey } from './tokenStats.js';
import { QUOTA_LOW_PERCENT, QUOTA_CRITICAL_PERCENT } from './config.js';

/**
 * Pure helpers for the Copilot quota meter and the Copilot tab. No DOM access.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const CREDITS_SNAPSHOT_ID = 'premium_interactions';
// Bounds for the workday walks: longer than any billing cycle, and a run-out
// horizon past which the allowance simply outlasts the cycle.
const MAX_CYCLE_DAYS = 62;
const MAX_PROJECTION_DAYS = 400;
const SATURDAY = 6;
const SUNDAY = 0;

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

export function isWorkday(date) {
    const day = date.getDay();
    return day !== SATURDAY && day !== SUNDAY;
}

function startOfDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Built from calendar fields, so a daylight-saving change cannot skip or repeat a day. */
function addDays(date, days) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/** How much of `date`'s day has passed, from 0 to 1. */
function dayFraction(date) {
    return (date.getTime() - startOfDay(date).getTime()) / DAY_MS;
}

/**
 * Mon-Fri days since the cycle started: every earlier workday in full, plus the
 * elapsed part of today when today is one. Never below one, so the rate cannot
 * spike at the start of a cycle or over a weekend.
 */
export function workdaysElapsedSince(startKey, now) {
    const start = dateFromDayKey(startKey);
    const ref = now || new Date();
    if (!start) return 1;
    const today = startOfDay(ref);
    let count = 0;
    let cursor = start;
    for (let i = 0; i < MAX_CYCLE_DAYS && cursor < today; i++) {
        if (isWorkday(cursor)) count += 1;
        cursor = addDays(cursor, 1);
    }
    if (isWorkday(today)) count += dayFraction(ref);
    return Math.max(1, count);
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

/** Credits per workday. */
export function burnRate(used, workdays) {
    return workdays > 0 ? Math.max(0, Number(used) || 0) / workdays : 0;
}

/**
 * When `remaining` credits run out at `ratePerWorkday`, spending only on
 * Mon-Fri. Uses up the rest of today first when today is a workday. Returns
 * null when the allowance outlasts MAX_PROJECTION_DAYS, or with no spending.
 */
export function runOutDate(remaining, ratePerWorkday, now) {
    if (!(ratePerWorkday > 0)) return null;
    const ref = now || new Date();
    let workdaysLeft = Math.max(0, Number(remaining) || 0) / ratePerWorkday;

    if (isWorkday(ref)) {
        const restOfToday = 1 - dayFraction(ref);
        if (workdaysLeft <= restOfToday) return new Date(ref.getTime() + workdaysLeft * DAY_MS);
        workdaysLeft -= restOfToday;
    }

    let cursor = startOfDay(ref);
    for (let i = 0; i < MAX_PROJECTION_DAYS; i++) {
        cursor = addDays(cursor, 1);
        if (!isWorkday(cursor)) continue;
        if (workdaysLeft <= 1) return new Date(cursor.getTime() + workdaysLeft * DAY_MS);
        workdaysLeft -= 1;
    }
    return null;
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
