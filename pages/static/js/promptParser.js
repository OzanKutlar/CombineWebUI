/**
 * Parses raw combineCopy payloads into their logical sections so the UI can
 * show the user's request prominently and collapse everything else.
 *
 * File blocks are located across the *entire* raw text before any header
 * detection happens. This matters for two reasons: emitters like `-js`
 * without `--system` ship file context with no `--- FILE CONTEXT ---` header
 * at all (just a bare preamble), and a header string appearing inside a
 * pasted file's own body must never be allowed to split the message.
 */

const HEADERS = [
    { id: 'user_request', title: 'User Request', icon: 'user', match: '--- USER REQUEST ---' },
    { id: 'user_reminder', title: 'User Request (Reminder)', icon: 'repeat', match: '--- USER REQUEST (Reminder) ---' },
    { id: 'ast_map', title: 'Directory AST Map', icon: 'git-branch', match: '--- DIRECTORY AST MAP ---' },
    { id: 'file_context', title: 'File Context', icon: 'folder-open', match: '--- FILE CONTEXT ---' },
    { id: 'requested_file_context', title: 'File Context', icon: 'folder-open', match: '--- REQUESTED FILE CONTEXT ---' },
    { id: 'git_diff', title: 'Uncommitted Git Diff', icon: 'git-compare', match: '--- CURRENT UNCOMMITTED GIT DIFF ---' },
    { id: 'system_prompt', title: 'System Instructions', icon: 'shield', match: '--- SYSTEM INSTRUCTIONS ---' },
    { id: 'system_reminder', title: 'System Reminder', icon: 'alert-circle', match: '--- SYSTEM REMINDER ---' },
    { id: 'missing_files', title: 'System Note: Missing Files', icon: 'file-x', match: '--- SYSTEM NOTE: MISSING FILES ---' },
    { id: 'prune_note', title: 'System Note: Context Pruning', icon: 'scissors', match: '--- SYSTEM NOTE: CONTEXT PRUNING ---' },
    { id: 'search_results', title: 'System Note: Search Results', icon: 'search', match: '--- SYSTEM NOTE: SEARCH RESULTS ---' }
];

const MAX_FILE_BLOCKS = 2000;
const PRUNED_PREFIX = '(Has been removed from context because:';
const HIDDEN_RANGE_RE = /\/\/ \.\.\. \(lines \d+-\d+ hidden\) \.\.\./g;
const REPO_LINE_RE = /^REPOSITORY:[ \t]*(.+?)[ \t]*$/;

function matchRepoLine(line) {
    const m = REPO_LINE_RE.exec(line);
    return m ? m[1].trim() : '';
}

function blockStartRegex() {
    return /-{35}\r?\nFILE: (.*?)\r?\n-{35}\r?\n/g;
}

/**
 * Strips the opening/closing markdown fence from a file block's raw body.
 * Unlike a lazy match to the first backtick fence, this looks at the body's
 * own first and last non-blank lines, so a fence embedded in the file's own
 * content (e.g. a Markdown file, or this very file) can't cut the block
 * short.
 */
function stripOuterFence(body) {
    const lines = body.split(/\r\n|\n/);

    let start = 0;
    while (start < lines.length && lines[start].trim() === '') start++;
    if (start < lines.length && /^```[\w.+-]*$/.test(lines[start].trim())) {
        start++;
    }

    let end = lines.length;
    let last = lines.length - 1;
    while (last >= start && lines[last].trim() === '') last--;
    if (last >= start && lines[last].trim() === '```') {
        end = last;
    }

    return lines.slice(start, end).join('\n');
}

/**
 * Scans the entire raw text for FILE blocks, independent of any header
 * detection. Returns each file's parsed content plus its `[start, end)`
 * character range in `text`, so callers can mask headers that fall inside a
 * file's own body and exclude the block's text from surrounding sections.
 */
export function scanFileBlocks(text, potentialMarks = []) {
    const files = [];
    if (typeof text !== 'string' || !text) return files;

    const re = blockStartRegex();
    const starts = [];
    let m;
    let guard = 0;
    while ((m = re.exec(text)) !== null) {
        guard += 1;
        if (guard > MAX_FILE_BLOCKS) break;
        starts.push({ headerStart: m.index, bodyStart: m.index + m[0].length, path: (m[1] || '').trim() });
    }

    for (let i = 0; i < starts.length; i++) {
        const cur = starts[i];
        let blockEnd = (i + 1 < starts.length) ? starts[i + 1].headerStart : text.length;

        let earlyEnd = null;
        for (let j = 0; j < potentialMarks.length; j++) {
            const pm = potentialMarks[j];
            if (pm.offset > cur.bodyStart && pm.offset < blockEnd) {
                if (pm.isRepo) {
                    let nextBoundary = blockEnd;
                    for (let k = j + 1; k < potentialMarks.length; k++) {
                        if (!potentialMarks[k].isRepo && potentialMarks[k].offset < nextBoundary) {
                            nextBoundary = potentialMarks[k].offset;
                            break;
                        }
                    }
                    const tail = text.slice(pm.lineEnd, nextBoundary);
                    if (tail.trim() === '') {
                        const before = text.slice(cur.bodyStart, pm.offset);
                        if (i + 1 < starts.length || /\n```\s*\n*$/.test(before)) {
                            earlyEnd = pm.offset;
                            break;
                        }
                    }
                    continue;
                }
                const textBefore = text.slice(cur.bodyStart, pm.offset);
                if (/\n```\s*\n*$/.test(textBefore)) {
                    earlyEnd = pm.offset;
                    break;
                }
            }
        }

        if (earlyEnd !== null) {
            blockEnd = earlyEnd;
        }

        const rawBody = text.slice(cur.bodyStart, blockEnd);
        const content = stripOuterFence(rawBody).trim();
        const isPruned = content.startsWith(PRUNED_PREFIX);
        const hiddenMatches = content.match(HIDDEN_RANGE_RE);

        files.push({
            path: cur.path,
            content,
            isPruned,
            prunedReason: isPruned
                ? content.replace(PRUNED_PREFIX, '').replace(/\)$/, '').trim()
                : '',
            isPartial: !isPruned && Boolean(hiddenMatches),
            hiddenRangeCount: hiddenMatches ? hiddenMatches.length : 0,
            start: cur.headerStart,
            end: blockEnd
        });
    }
    return files;
}

// Retained for any external caller still expecting the old name/shape.
export function parseFileBlocks(text) {
    return scanFileBlocks(text).map(f => ({
        path: f.path,
        content: f.content,
        isPruned: f.isPruned,
        prunedReason: f.prunedReason
    }));
}

/**
 * scanFileBlocks() with the header marks computed for you.
 *
 * Callers that only want the file blocks (the prune core, for one) must still
 * pass the marks, or the final block will swallow every trailing section that
 * follows it. This wraps the same two steps parseCombineCopyPrompt() performs
 * internally so the two can never drift apart on where a block ends.
 */
function collectPotentialMarks(text, lines, lineOffsets) {
    const marks = [];
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        const offset = lineOffsets[i] !== undefined ? lineOffsets[i] : 0;
        const def = matchHeader(trimmed);
        if (def) {
            marks.push({ line: i, def, offset, isRepo: false });
            continue;
        }
        const repoName = matchRepoLine(trimmed);
        if (repoName) {
            const nextOffset = (i + 1 < lineOffsets.length) ? lineOffsets[i + 1] : text.length;
            marks.push({ line: i, repoName, offset, lineEnd: nextOffset, isRepo: true });
        }
    }
    return marks;
}

function assignRepositories(files, headerMarks, repoMarkers) {
    const events = [];
    headerMarks.forEach(m => events.push({ offset: m.offset, isRepo: false }));
    repoMarkers.forEach(r => events.push({ offset: r.start, isRepo: true, name: r.name }));
    events.sort((a, b) => a.offset - b.offset);

    let eventIdx = 0;
    let currentRepo = null;
    files.forEach(file => {
        while (eventIdx < events.length && events[eventIdx].offset <= file.start) {
            currentRepo = events[eventIdx].isRepo ? events[eventIdx].name : null;
            eventIdx += 1;
        }
        file.repository = currentRepo;
    });
}

export function scanFileBlocksForText(text) {
    if (typeof text !== 'string' || !text) return [];

    const lines = text.split('\n');
    const lineOffsets = computeLineOffsets(text);
    const potentialMarks = collectPotentialMarks(text, lines, lineOffsets);
    const files = scanFileBlocks(text, potentialMarks);

    const headerMarks = [];
    const rawRepos = [];
    potentialMarks.forEach(pm => {
        if (isInsideAnyBlock(pm.offset, files)) return;
        if (pm.isRepo) rawRepos.push({ name: pm.repoName, start: pm.offset, end: pm.lineEnd });
        else headerMarks.push({ offset: pm.offset, def: pm.def });
    });

    const repoMarkers = rawRepos.filter(r => {
        let prevDef = null;
        for (let j = 0; j < headerMarks.length; j++) {
            if (headerMarks[j].offset < r.start) prevDef = headerMarks[j].def;
            else break;
        }
        return prevDef === null || prevDef.id === 'file_context' || prevDef.id === 'requested_file_context';
    });
    assignRepositories(files, headerMarks, repoMarkers);
    return files;
}

function matchHeader(line) {
    for (let i = 0; i < HEADERS.length; i++) {
        if (line === HEADERS[i].match) return HEADERS[i];
    }
    return null;
}

/** Starting character offset of each line in `text`, split on '\n'. */
function computeLineOffsets(text) {
    const offsets = [0];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') offsets.push(i + 1);
    }
    return offsets;
}

function isInsideAnyBlock(offset, blocks) {
    for (let i = 0; i < blocks.length; i++) {
        if (offset >= blocks[i].start && offset < blocks[i].end) return true;
    }
    return false;
}

/** Removes the given [start, end) ranges from `text`; ranges share `text`'s coordinates. */
function stripRanges(text, ranges) {
    if (!ranges || ranges.length === 0) return text;
    const sorted = ranges.slice().sort((a, b) => a.start - b.start);
    let result = '';
    let cursor = 0;
    for (let i = 0; i < sorted.length; i++) {
        const r = sorted[i];
        if (r.start < cursor) continue;
        result += text.slice(cursor, r.start);
        cursor = Math.max(cursor, r.end);
    }
    result += text.slice(cursor);
    return result;
}

/** Narrows [start, end) to its first and last non-whitespace characters. */
function trimRange(text, start, end) {
    let s = start;
    let e = end;
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    return { start: s, end: e };
}

/** End of [start, end), pulled back to the first file block that begins inside it. */
function clipBeforeFiles(start, end, files) {
    let clipped = end;
    for (let i = 0; i < files.length; i++) {
        const fileStart = files[i].start;
        if (fileStart >= start && fileStart < clipped) clipped = fileStart;
    }
    return clipped;
}

/**
 * The prose segments of a header-less preamble, between its file blocks.
 * The first one is primary: an edited request is written there and the rest
 * are emptied, mirroring how userRequest joins them.
 */
function preambleSpans(raw, limit, files) {
    const ranges = files
        .filter(f => f.start < limit)
        .map(f => ({ start: f.start, end: Math.min(f.end, limit) }))
        .sort((a, b) => a.start - b.start);

    const spans = [];
    let cursor = 0;
    for (let i = 0; i <= ranges.length; i++) {
        const gapEnd = i < ranges.length ? ranges[i].start : limit;
        if (gapEnd > cursor) {
            const span = trimRange(raw, cursor, gapEnd);
            if (span.end > span.start) {
                spans.push({ start: span.start, end: span.end, kind: 'preamble', primary: spans.length === 0 });
            }
        }
        if (i < ranges.length) cursor = Math.max(cursor, ranges[i].end);
    }
    return spans;
}

function emptyResult() {
    return {
        isStructured: false,
        userRequest: null,
        sections: [],
        files: [],
        requestSpans: [],
        repositories: [],
        looseFileIndices: [],
        repoMarkers: []
    };
}

function groupFilesByRepository(files) {
    const repositories = [];
    const repoIndexByName = new Map();
    const looseFileIndices = [];

    files.forEach((file, idx) => {
        const repoName = (file && typeof file.repository === 'string') ? file.repository.trim() : '';
        if (!repoName) {
            looseFileIndices.push(idx);
            return;
        }
        if (!repoIndexByName.has(repoName)) {
            repoIndexByName.set(repoName, repositories.length);
            repositories.push({ name: repoName, fileIndices: [] });
        }
        repositories[repoIndexByName.get(repoName)].fileIndices.push(idx);
    });

    return { repositories, looseFileIndices };
}

/**
 * Returns { isStructured, userRequest, sections, files, requestSpans, repositories, looseFileIndices, repoMarkers }.
 * When isStructured is false the caller should render the raw text unchanged.
 */
export function parseCombineCopyPrompt(raw) {
    if (typeof raw !== 'string' || !raw) return emptyResult();

    const lines = raw.split('\n');
    const lineOffsets = computeLineOffsets(raw);
    const potentialMarks = collectPotentialMarks(raw, lines, lineOffsets);
    const files = scanFileBlocks(raw, potentialMarks);

    const marks = [];
    const rawRepos = [];
    for (let i = 0; i < potentialMarks.length; i++) {
        const pm = potentialMarks[i];
        // A header or REPOSITORY line inside a file's own body is just text,
        // not a real section or repository boundary.
        if (isInsideAnyBlock(pm.offset, files)) continue;
        if (pm.isRepo) {
            rawRepos.push({ name: pm.repoName, start: pm.offset, end: pm.lineEnd });
        } else {
            marks.push({ line: pm.line, def: pm.def, offset: pm.offset });
        }
    }

    // Only treat REPOSITORY: lines in the preamble or inside file context
    // sections as file-context repository markers (when the payload is structured).
    const hasStructuredAnchor = files.length > 0 || marks.length > 0;
    const repoMarkers = hasStructuredAnchor ? rawRepos.filter(r => {
        let prevDef = null;
        for (let j = 0; j < marks.length; j++) {
            if (marks[j].offset < r.start) prevDef = marks[j].def;
            else break;
        }
        return prevDef === null || prevDef.id === 'file_context' || prevDef.id === 'requested_file_context';
    }) : [];

    assignRepositories(files, marks, repoMarkers);

    let userRequest = null;
    // Character ranges holding the request, so a composer can swap it out
    // while leaving every other byte of the payload untouched.
    const requestSpans = [];

    // Everything before the first recognised header (or the whole text, when
    // there are no headers at all) used to be discarded outright. Emitters
    // like `combineCopy -js` without `--system` ship bare file context with
    // no header whatsoever, so that text is now kept: file blocks and
    // repository markers in it are already captured above, and any remaining
    // prose becomes the request.
    const firstMarkOffset = marks.length > 0 ? lineOffsets[marks[0].line] : raw.length;
    if (firstMarkOffset > 0 && hasStructuredAnchor) {
        const preambleExclusions = files
            .filter(f => f.start < firstMarkOffset)
            .map(f => ({ start: f.start, end: Math.min(f.end, firstMarkOffset) }))
            .concat(
                repoMarkers
                    .filter(r => r.start < firstMarkOffset)
                    .map(r => ({ start: r.start, end: Math.min(r.end, firstMarkOffset) }))
            );
        const preambleText = stripRanges(raw.slice(0, firstMarkOffset), preambleExclusions).trim();
        if (preambleText) {
            userRequest = preambleText;
            preambleSpans(raw, firstMarkOffset, preambleExclusions).forEach(span => requestSpans.push(span));
        }
    }

    const sections = [];
    let sawFileContext = files.length > 0;

    for (let mIdx = 0; mIdx < marks.length; mIdx++) {
        const start = marks[mIdx].line + 1;
        const end = (mIdx + 1 < marks.length) ? marks[mIdx + 1].line : lines.length;
        const body = lines.slice(start, end).join('\n').trim();
        const def = marks[mIdx].def;
        const headerStart = lineOffsets[marks[mIdx].line];
        const bodyStart = start < lineOffsets.length ? lineOffsets[start] : raw.length;
        const bodyEnd = (mIdx + 1 < marks.length) ? lineOffsets[marks[mIdx + 1].line] : raw.length;

        // The reminder duplicates the request verbatim; first non-empty wins.
        // Clipped at the first file block, so FILE blocks placed directly under
        // the header are not mistaken for request text.
        if (def.id === 'user_request' || def.id === 'user_reminder') {
            const span = trimRange(raw, bodyStart, clipBeforeFiles(bodyStart, bodyEnd, files));
            const requestText = raw.slice(span.start, span.end);
            requestSpans.push({ start: span.start, end: span.end, kind: 'header', empty: span.end === span.start });
            if (userRequest === null && requestText) userRequest = requestText;
            continue;
        }

        if (def.id === 'file_context' || def.id === 'requested_file_context') {
            sawFileContext = true;
            continue; // files themselves are already fully captured above
        }

        if (!body) continue;
        const firstBodyLine = body.split(/\r?\n/, 1)[0].trim();
        const sectionRepo = matchRepoLine(firstBodyLine) || null;
        sections.push({
            id: def.id + '_' + mIdx,
            title: def.title,
            icon: def.icon,
            repository: sectionRepo,
            body,
            // Header line through the end of the body, stopping short of any
            // file block so removing a section never removes a file.
            start: headerStart,
            end: clipBeforeFiles(headerStart, bodyEnd, files)
        });
    }

    const isStructured = files.length > 0 || userRequest !== null || sawFileContext || sections.length > 0;
    if (!isStructured) return emptyResult();

    const { repositories, looseFileIndices } = groupFilesByRepository(files);
    return {
        isStructured: true,
        userRequest,
        sections,
        files,
        requestSpans,
        repositories,
        looseFileIndices,
        repoMarkers
    };
}
