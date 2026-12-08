/**
 * Unified line-level diff engine, DOM renderer, manual diff/payload parser,
 * and bounded LLM diff digest builder for Rehab Exam Studio.
 */

import { REHAB_MAX_DIGEST_CHARS } from './config.js';
import { extractAllExecutionPayloads } from './execution.js';

const MAX_LCS_LINES = 700;
const CONTEXT_LINES = 3;
const MAX_RENDER_LINES = 2500;
const MAX_PARSE_LINES = 20000;
const DIFF_GIT_RE = new RegExp('^diff --git a/(.+?) b/(.+)$');

function splitLines(text) {
    if (typeof text !== 'string' || text === '') return [];
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines;
}

/**
 * Computes line-level edit operations between oldLines and newLines.
 * Trims matching prefix/suffix first and falls back safely if the changed
 * core exceeds MAX_LCS_LINES so the UI thread can never stall.
 */
function computeLineOps(oldLines, newLines) {
    let start = 0;
    const minLen = Math.min(oldLines.length, newLines.length);
    while (start < minLen && oldLines[start] === newLines[start]) start++;

    let endOld = oldLines.length - 1;
    let endNew = newLines.length - 1;
    while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
        endOld--;
        endNew--;
    }

    const ops = [];
    for (let i = 0; i < start; i++) {
        ops.push({ type: 'ctx', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
    }

    const midOld = oldLines.slice(start, endOld + 1);
    const midNew = newLines.slice(start, endNew + 1);

    if (midOld.length === 0) {
        for (let j = 0; j < midNew.length; j++) {
            ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midNew[j] });
        }
    } else if (midNew.length === 0) {
        for (let i = 0; i < midOld.length; i++) {
            ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midOld[i] });
        }
    } else if (midOld.length > MAX_LCS_LINES || midNew.length > MAX_LCS_LINES) {
        for (let i = 0; i < midOld.length; i++) {
            ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midOld[i] });
        }
        for (let j = 0; j < midNew.length; j++) {
            ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midNew[j] });
        }
    } else {
        const n = midOld.length;
        const m = midNew.length;
        const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
        for (let i = n - 1; i >= 0; i--) {
            for (let j = m - 1; j >= 0; j--) {
                dp[i][j] = midOld[i] === midNew[j]
                    ? dp[i + 1][j + 1] + 1
                    : Math.max(dp[i + 1][j], dp[i][j + 1]);
            }
        }
        let i = 0;
        let j = 0;
        while (i < n && j < m) {
            if (midOld[i] === midNew[j]) {
                ops.push({ type: 'ctx', oldLine: start + i + 1, newLine: start + j + 1, text: midOld[i] });
                i++;
                j++;
            } else if (dp[i + 1][j] >= dp[i][j + 1]) {
                ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midOld[i] });
                i++;
            } else {
                ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midNew[j] });
                j++;
            }
        }
        while (i < n) {
            ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midOld[i] });
            i++;
        }
        while (j < m) {
            ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midNew[j] });
            j++;
        }
    }

    const tailCount = oldLines.length - 1 - endOld;
    const newTailStart = endNew + 1;
    for (let k = 0; k < tailCount; k++) {
        ops.push({
            type: 'ctx',
            oldLine: endOld + 1 + k + 1,
            newLine: newTailStart + k + 1,
            text: oldLines[endOld + 1 + k]
        });
    }
    return ops;
}

function groupOpsIntoHunks(ops, contextLines = CONTEXT_LINES) {
    const changeIndices = [];
    for (let i = 0; i < ops.length; i++) {
        if (ops[i].type !== 'ctx') changeIndices.push(i);
    }
    if (changeIndices.length === 0) return [];

    const ranges = [];
    let curStart = Math.max(0, changeIndices[0] - contextLines);
    let curEnd = Math.min(ops.length - 1, changeIndices[0] + contextLines);
    for (let k = 1; k < changeIndices.length; k++) {
        const nextStart = Math.max(0, changeIndices[k] - contextLines);
        const nextEnd = Math.min(ops.length - 1, changeIndices[k] + contextLines);
        if (nextStart <= curEnd + 1) {
            curEnd = Math.max(curEnd, nextEnd);
        } else {
            ranges.push([curStart, curEnd]);
            curStart = nextStart;
            curEnd = nextEnd;
        }
    }
    ranges.push([curStart, curEnd]);

    return ranges.map(([rStart, rEnd]) => {
        const slice = ops.slice(rStart, rEnd + 1);
        const firstOld = slice.find(l => l.oldLine !== null);
        const firstNew = slice.find(l => l.newLine !== null);
        const oldCount = slice.filter(l => l.type !== 'add').length;
        const newCount = slice.filter(l => l.type !== 'del').length;
        const oldStart = firstOld ? firstOld.oldLine : 0;
        const newStart = firstNew ? firstNew.newLine : 0;
        return {
            header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
            lines: slice
        };
    });
}

/**
 * Produces unified diff hunks for a stored rehab file entry, preferring full
 * oldText/newText diffs when available and falling back cleanly to hunks.
 */
export function buildFileDiffHunks(fileEntry) {
    if (!fileEntry || typeof fileEntry !== 'object') return [];
    const hasOld = typeof fileEntry.oldText === 'string';
    const hasNew = typeof fileEntry.newText === 'string';

    if (hasOld && hasNew) {
        const oldLines = splitLines(fileEntry.oldText);
        const newLines = splitLines(fileEntry.newText);
        const ops = computeLineOps(oldLines, newLines);
        return groupOpsIntoHunks(ops, CONTEXT_LINES);
    }

    if (Array.isArray(fileEntry.hunks) && fileEntry.hunks.length > 0) {
        return fileEntry.hunks.map((hunk, idx) => {
            const oldLines = splitLines(hunk.search || '');
            const newLines = splitLines(hunk.replace || '');
            const ops = computeLineOps(oldLines, newLines);
            return {
                header: `@@ Hunk ${idx + 1} @@`,
                lines: ops
            };
        });
    }

    if (hasNew) {
        const newLines = splitLines(fileEntry.newText);
        return [{
            header: `@@ -0,0 +1,${newLines.length} @@`,
            lines: newLines.map((text, idx) => ({ type: 'add', oldLine: null, newLine: idx + 1, text }))
        }];
    }

    if (hasOld) {
        const oldLines = splitLines(fileEntry.oldText);
        return [{
            header: `@@ -1,${oldLines.length} +0,0 @@`,
            lines: oldLines.map((text, idx) => ({ type: 'del', oldLine: idx + 1, newLine: null, text }))
        }];
    }

    return [];
}

export function makeDiffLineKey(filePath, hunkIndex, lineIndex) {
    return `${filePath || ''}::${hunkIndex}:${lineIndex}`;
}

/**
 * Renders a unified line-numbered diff DOM block. Every code line is inserted
 * via textContent (never HTML). Supports interactive line clicking, active
 * line highlights, inline pin markers, and explored-hunk badges.
 */
export function renderFileDiffElement(fileEntry, options = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'rehab-diff-table';

    const hunks = buildFileDiffHunks(fileEntry);
    if (hunks.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'p-6 text-center text-xs font-mono text-gb-fgDark';
        empty.textContent = 'No textual diff lines available for this file.';
        wrap.appendChild(empty);
        return wrap;
    }

    const filePath = options.filePath || fileEntry.path || '';
    const onLineClick = typeof options.onLineClick === 'function' ? options.onLineClick : null;
    const selectedLineKey = typeof options.selectedLineKey === 'string' ? options.selectedLineKey : '';
    const lineMarkers = options.lineMarkers instanceof Map ? options.lineMarkers : null;
    const exploredHunks = options.exploredHunks instanceof Set ? options.exploredHunks : null;
    const clozeBlanks = options.clozeBlanks instanceof Map ? options.clozeBlanks : null;
    const onClozeInput = typeof options.onClozeInput === 'function' ? options.onClozeInput : null;
    const onClozeSubmit = typeof options.onClozeSubmit === 'function' ? options.onClozeSubmit : null;
    const clozeDisabled = Boolean(options.clozeDisabled);
    let renderedLines = 0;

    for (let h = 0; h < hunks.length; h++) {
        const hunk = hunks[h];
        const headerRow = document.createElement('div');
        headerRow.className = 'rehab-diff-hunk flex items-center justify-between gap-2';
        headerRow.dataset.hunkIndex = String(h);
        const hText = document.createElement('span');
        hText.textContent = hunk.header;
        headerRow.appendChild(hText);
        if (exploredHunks && exploredHunks.has(h)) {
            const badge = document.createElement('span');
            badge.className = 'rehab-hunk-explored';
            badge.textContent = 'Explored';
            headerRow.appendChild(badge);
        }
        wrap.appendChild(headerRow);

        for (let i = 0; i < hunk.lines.length; i++) {
            if (renderedLines >= MAX_RENDER_LINES) {
                const trunc = document.createElement('div');
                trunc.className = 'rehab-diff-hunk text-gb-yellowAccent';
                trunc.textContent = `... diff display truncated at ${MAX_RENDER_LINES} lines ...`;
                wrap.appendChild(trunc);
                return wrap;
            }
            renderedLines++;
            const line = hunk.lines[i];
            const lineKey = makeDiffLineKey(filePath, h, i);
            const row = document.createElement('div');
            row.className = `rehab-diff-row rehab-diff-${line.type}`;
            row.dataset.lineKey = lineKey;
            if (selectedLineKey && selectedLineKey === lineKey) {
                row.classList.add('rehab-diff-selected');
            }
            if (onLineClick) {
                row.classList.add('rehab-diff-clickable');
                row.onclick = () => onLineClick({
                    lineKey,
                    filePath,
                    hunkIndex: h,
                    hunkHeader: hunk.header,
                    lineIndex: i,
                    line,
                    row
                });
            }

            const oldNum = document.createElement('span');
            oldNum.className = 'rehab-diff-num';
            oldNum.textContent = line.oldLine !== null ? String(line.oldLine) : '';

            const newNum = document.createElement('span');
            newNum.className = 'rehab-diff-num';
            newNum.textContent = line.newLine !== null ? String(line.newLine) : '';

            const sign = document.createElement('span');
            sign.className = 'rehab-diff-sign';
            sign.textContent = line.type === 'add' ? '+' : (line.type === 'del' ? '-' : ' ');

            const code = document.createElement('span');
            code.className = 'rehab-diff-code';
            const blank = clozeBlanks ? clozeBlanks.get(lineKey) : null;
            const targetPos = (blank && typeof blank.target === 'string' && blank.target.length > 0)
                ? line.text.indexOf(blank.target)
                : -1;
            if (blank && targetPos >= 0) {
                const before = line.text.slice(0, targetPos);
                const after = line.text.slice(targetPos + blank.target.length);
                if (before) code.appendChild(document.createTextNode(before));
                code.appendChild(buildInlineClozeControl(blank, { onClozeInput, onClozeSubmit, disabled: clozeDisabled }));
                if (after) code.appendChild(document.createTextNode(after));
            } else {
                code.textContent = line.text;
            }

            row.appendChild(oldNum);
            row.appendChild(newNum);
            row.appendChild(sign);
            row.appendChild(code);

            const marker = lineMarkers ? lineMarkers.get(lineKey) : null;
            if (marker && marker.label) {
                const pin = document.createElement('span');
                pin.className = `rehab-line-pin rehab-line-pin-${marker.tone || 'info'}`;
                pin.textContent = marker.label;
                row.appendChild(pin);
            }

            wrap.appendChild(row);
        }
    }

    return wrap;
}

function formatHunksAsUnifiedText(fileEntry) {
    const hunks = buildFileDiffHunks(fileEntry);
    const lines = [`=== FILE: ${fileEntry.path} (${fileEntry.action || 'modify'}) ===`];
    hunks.forEach(hunk => {
        lines.push(hunk.header);
        hunk.lines.forEach(line => {
            const prefix = line.type === 'add' ? '+' : (line.type === 'del' ? '-' : ' ');
            const num = line.newLine !== null ? line.newLine : (line.oldLine !== null ? line.oldLine : '');
            lines.push(`${num ? String(num).padStart(4, ' ') : '    '} ${prefix}${line.text}`);
        });
    });
    return lines.join('\n');
}

/** Compact bounded diff digest handed to the Examiner LLM. */
export function buildExaminerDiffDigest(session, maxChars = REHAB_MAX_DIGEST_CHARS) {
    if (!session || !Array.isArray(session.files)) return '';
    const parts = [];
    let used = 0;
    for (let i = 0; i < session.files.length; i++) {
        const block = formatHunksAsUnifiedText(session.files[i]);
        if (used + block.length > maxChars) {
            const remaining = Math.max(0, maxChars - used - 80);
            if (remaining > 200) {
                parts.push(block.slice(0, remaining) + '\n... [truncated to fit examiner budget] ...');
            } else {
                parts.push(`... [${session.files.length - i} remaining file(s) omitted for budget] ...`);
            }
            break;
        }
        parts.push(block);
        used += block.length + 2;
    }
    return parts.join('\n\n');
}

export function scrollDiffToHunk(container, hunkIndex) {
    if (!container || typeof hunkIndex !== 'number') return;
    const target = container.querySelector(`.rehab-diff-hunk[data-hunk-index="${hunkIndex}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

function buildInlineClozeControl(blank, { onClozeInput, onClozeSubmit, disabled }) {
    const holder = document.createElement('span');
    holder.className = 'inline-flex items-center gap-1 align-baseline';

    const input = document.createElement('input');
    input.type = 'text';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.dataset.clozeSync = blank.id;
    input.dataset.clozeOrigin = 'diff';
    const verdictCls = blank.verdict ? ` rehab-cloze-${blank.verdict}` : '';
    input.className = `rehab-cloze-input${verdictCls}`;
    const widthCh = Math.max(8, Math.min(34, (blank.target || '').length + 2));
    input.style.width = `${widthCh}ch`;
    input.placeholder = blank.id || '???';
    input.title = blank.hint ? `${blank.id}: ${blank.hint}` : blank.id;
    input.value = typeof blank.draftValue === 'string' ? blank.draftValue : (blank.userAnswer || '');
    input.disabled = disabled || blank.verdict === 'strong' || Boolean(blank.revealed);

    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('input', () => {
        if (onClozeInput) onClozeInput(blank, input.value, input);
    });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !disabled && onClozeSubmit) {
            e.preventDefault();
            onClozeSubmit(blank, input.value);
        }
    });
    holder.appendChild(input);

    if (blank.revealed || blank.verdict === 'missed') {
        const rev = document.createElement('span');
        rev.className = 'rehab-cloze-reveal';
        rev.textContent = `=> ${blank.target}`;
        rev.title = 'Original expression in the diff';
        holder.appendChild(rev);
    }
    return holder;
}

/**
 * Collects candidate added (`+`) code lines across the session with compact
 * sequential IDs (`L1`, `L2`, ...) so small models can anchor Cloze targets
 * accurately without miscounting line numbers or paths.
 */
export function collectAddedDiffLines(session, maxLines = 220) {
    if (!session || !Array.isArray(session.files)) return [];
    const out = [];
    for (let fIdx = 0; fIdx < session.files.length; fIdx++) {
        const file = session.files[fIdx];
        const filePath = file.path || `file_${fIdx + 1}`;
        const hunks = buildFileDiffHunks(file);
        for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
            const hunk = hunks[hIdx];
            for (let lIdx = 0; lIdx < hunk.lines.length; lIdx++) {
                if (out.length >= maxLines) return out;
                const line = hunk.lines[lIdx];
                if (line.type !== 'add') continue;
                const trimmed = (line.text || '').trim();
                if (trimmed.length < 5) continue;
                if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
                out.push({
                    lineId: `L${out.length + 1}`,
                    fileIndex: fIdx,
                    filePath,
                    hunkIndex: hIdx,
                    lineIndex: lIdx,
                    lineKey: makeDiffLineKey(filePath, hIdx, lIdx),
                    lineNum: line.newLine !== null ? line.newLine : (lIdx + 1),
                    text: line.text
                });
            }
        }
    }
    return out;
}

export function scrollDiffToLine(container, lineKey) {
    if (!container || !lineKey) return;
    const rows = container.querySelectorAll('.rehab-diff-row[data-line-key]');
    for (let i = 0; i < rows.length; i++) {
        if (rows[i].dataset.lineKey === lineKey) {
            rows[i].scrollIntoView({ behavior: 'smooth', block: 'center' });
            return;
        }
    }
}

/**
 * Enumerates every diff hunk across all files in a session (bounded) so modes
 * like Hunk-by-Hunk Sign-Off and Line Spotlight can index and track coverage.
 */
export function enumerateSessionHunks(session, maxTotal = 60) {
    if (!session || !Array.isArray(session.files)) return [];
    const out = [];
    for (let fIdx = 0; fIdx < session.files.length; fIdx++) {
        const file = session.files[fIdx];
        const hunks = buildFileDiffHunks(file);
        for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
            if (out.length >= maxTotal) return out;
            const hunk = hunks[hIdx];
            let added = 0;
            let removed = 0;
            let preview = '';
            for (let i = 0; i < hunk.lines.length; i++) {
                const line = hunk.lines[i];
                if (line.type === 'add') {
                    added++;
                    if (!preview && line.text.trim()) preview = line.text.trim().slice(0, 120);
                } else if (line.type === 'del') {
                    removed++;
                }
            }
            if (!preview && hunk.lines[0]) {
                preview = (hunk.lines[0].text || '').trim().slice(0, 120);
            }
            out.push({
                id: `H${out.length + 1}`,
                fileIndex: fIdx,
                filePath: file.path || `file_${fIdx + 1}`,
                hunkIndex: hIdx,
                header: hunk.header,
                preview,
                added,
                removed
            });
        }
    }
    return out;
}

/** Builds a focused unified diff digest for a single hunk within one file. */
export function buildSingleHunkDiffDigest(session, filePath, hunkIndex, maxChars = 6000) {
    if (!session || !Array.isArray(session.files)) return '';
    const normTarget = (filePath || '').replace(/\\/g, '/').trim().toLowerCase();
    const file = session.files.find(f => (f.path || '').replace(/\\/g, '/').toLowerCase() === normTarget)
        || session.files[0];
    if (!file) return '';
    const hunks = buildFileDiffHunks(file);
    const safeIdx = Math.max(0, Math.min(Number(hunkIndex) || 0, Math.max(0, hunks.length - 1)));
    const hunk = hunks[safeIdx];
    if (!hunk) return '';
    const lines = [`=== FILE: ${file.path} (${file.action || 'modify'}) ===`, hunk.header];
    hunk.lines.forEach(line => {
        const prefix = line.type === 'add' ? '+' : (line.type === 'del' ? '-' : ' ');
        const num = line.newLine !== null ? line.newLine : (line.oldLine !== null ? line.oldLine : '');
        lines.push(`${num ? String(num).padStart(4, ' ') : '    '} ${prefix}${line.text}`);
    });
    const text = lines.join('\n');
    return text.length > maxChars ? text.slice(0, maxChars) + '\n... [truncated] ...' : text;
}

export function buildSingleFileDiffDigest(session, targetPath, maxChars = 12000) {
    if (!session || !Array.isArray(session.files) || session.files.length === 0) return '';
    const normTarget = (targetPath || '').replace(/\\/g, '/').trim().toLowerCase();
    const matched = normTarget
        ? session.files.find(f => (f.path || '').replace(/\\/g, '/').toLowerCase() === normTarget)
            || session.files.find(f => (f.path || '').replace(/\\/g, '/').toLowerCase().endsWith(normTarget))
        : null;
    if (matched) {
        const text = formatHunksAsUnifiedText(matched);
        return text.length > maxChars ? text.slice(0, maxChars) + '\n... [truncated] ...' : text;
    }
    return buildExaminerDiffDigest(session, maxChars);
}

/**
 * Parses either a pasted EXECUTION payload (JSON/XML) or a raw unified `git diff`
 * into a Rehab intake bundle ready for POST /v1/rehab/intake.
 */
export function parseManualDiffOrPayload(rawText, optionalTitle = '') {
    if (typeof rawText !== 'string' || !rawText.trim()) return null;
    const trimmed = rawText.trim();

    const execPayloads = extractAllExecutionPayloads(trimmed);
    if (execPayloads.length > 0 && execPayloads[0].data) {
        const data = execPayloads[0].data;
        const files = (Array.isArray(data.files) ? data.files : [])
            .filter(f => f && typeof f === 'object' && (f.action || 'modify').toLowerCase() !== 'command' && f.path)
            .map(f => {
                const action = (f.action || 'modify').toLowerCase();
                const hunks = Array.isArray(f.search_replace)
                    ? f.search_replace.map(b => ({ search: b.search || '', replace: b.replace || '' }))
                    : [];
                const oldText = action === 'create' ? '' : null;
                const newText = typeof f.content === 'string' ? f.content : null;
                let added = 0;
                let removed = 0;
                if (hunks.length > 0) {
                    hunks.forEach(h => {
                        const ops = computeLineOps(splitLines(h.search), splitLines(h.replace));
                        ops.forEach(o => {
                            if (o.type === 'add') added++;
                            else if (o.type === 'del') removed++;
                        });
                    });
                } else if (newText !== null) {
                    added = splitLines(newText).length;
                }
                return { path: f.path, action, hunks, oldText, newText, added, removed };
            });
        if (files.length > 0) {
            const commitMsg = typeof data.commit_message === 'string' ? data.commit_message.trim() : '';
            const title = optionalTitle.trim() || (commitMsg ? commitMsg.split(/\r?\n/)[0].trim() : files[0].path);
            return {
                title,
                repository: typeof data.repository === 'string' ? data.repository.trim() : '',
                commitMessage: commitMsg,
                userRequest: '',
                source: { kind: 'manual' },
                files
            };
        }
    }

    return parseUnifiedGitDiff(trimmed, optionalTitle);
}

function finalizeParsedGitFile(file) {
    if (!file || !file.path) return null;
    const hunks = file._hunks
        .map(h => ({ search: h.search.join('\n'), replace: h.replace.join('\n') }))
        .filter(h => h.search || h.replace);
    if (hunks.length === 0) return null;
    return {
        path: file.path,
        action: file.action,
        hunks,
        oldText: null,
        newText: null,
        added: file.added,
        removed: file.removed
    };
}

function stripDiffPrefix(rawPath, prefix) {
    return rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
}

export function parseUnifiedGitDiff(rawText, optionalTitle = '') {
    const lines = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const files = [];
    let current = null;
    let activeHunk = null;

    const limit = Math.min(lines.length, MAX_PARSE_LINES);
    for (let i = 0; i < limit; i++) {
        const line = lines[i];
        if (line.startsWith('diff --git ')) {
            const done = finalizeParsedGitFile(current);
            if (done) files.push(done);
            const match = DIFF_GIT_RE.exec(line);
            current = {
                path: match ? match[2] : 'diff.txt',
                action: 'modify',
                _hunks: [],
                added: 0,
                removed: 0
            };
            activeHunk = null;
            continue;
        }
        if (line.startsWith('new file mode')) {
            if (current) current.action = 'create';
            continue;
        }
        if (line.startsWith('deleted file mode')) {
            if (current) current.action = 'delete';
            continue;
        }
        if (line.startsWith('+++ ')) {
            const cleanPath = stripDiffPrefix(line.slice(4).trim(), 'b/');
            if (cleanPath && cleanPath !== '/dev/null') {
                if (!current) {
                    current = { path: cleanPath, action: 'modify', _hunks: [], added: 0, removed: 0 };
                } else {
                    current.path = cleanPath;
                }
            }
            continue;
        }
        if (line.startsWith('--- ')) {
            if (!current) {
                const cleanPath = stripDiffPrefix(line.slice(4).trim(), 'a/');
                if (cleanPath && cleanPath !== '/dev/null') {
                    current = { path: cleanPath, action: 'modify', _hunks: [], added: 0, removed: 0 };
                }
            }
            continue;
        }
        if (line.startsWith('@@ ')) {
            if (!current) {
                current = { path: 'pasted.diff', action: 'modify', _hunks: [], added: 0, removed: 0 };
            }
            activeHunk = { search: [], replace: [] };
            current._hunks.push(activeHunk);
            continue;
        }
        if (!activeHunk) continue;
        if (line.startsWith('+') && !line.startsWith('+++')) {
            activeHunk.replace.push(line.slice(1));
            current.added++;
        } else if (line.startsWith('-') && !line.startsWith('---')) {
            activeHunk.search.push(line.slice(1));
            current.removed++;
        } else if (line.startsWith(' ')) {
            const body = line.slice(1);
            activeHunk.search.push(body);
            activeHunk.replace.push(body);
        }
    }

    const tail = finalizeParsedGitFile(current);
    if (tail) files.push(tail);
    if (files.length === 0) return null;

    const title = optionalTitle.trim()
        || (files.length > 1 ? `${files[0].path} (+${files.length - 1} more)` : files[0].path);

    return {
        title,
        repository: '',
        commitMessage: '',
        userRequest: '',
        source: { kind: 'manual' },
        files
    };
}
