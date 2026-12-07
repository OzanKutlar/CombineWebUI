import { parseCombineCopyPrompt } from './promptParser.js';

/**
 * Staged combineCopy paste.
 *
 * When a structured payload is pasted, the prompt box keeps only the user
 * request. The full payload is held here, and on send it is rebuilt from the
 * original text: removed files and sections are cut out, and the request
 * spans are replaced with whatever the prompt box now says. Nothing else is
 * touched, so an unedited paste is sent byte for byte as it was copied.
 *
 * Pure data, no DOM. composerView.js owns the UI.
 */

// Far beyond any real payload; only stops a runaway clipboard from stalling.
const MAX_PASTE_CHARS = 20000000;
const MAX_EDITS = 4000;
// Every combineCopy header and FILE block contains it, so it is a cheap gate.
const PASTE_MARKER = '---';
const FILE_SEP = '-'.repeat(35);
const FILE_CONTEXT_HEADER_RE = /^--- (?:REQUESTED )?FILE CONTEXT ---[ \t]*\r?\n?/m;

let staged = null;
const listeners = new Set();

function notify() {
    listeners.forEach(fn => {
        try {
            fn();
        } catch (e) {
            console.error('Composer listener failed', e);
        }
    });
}

/** Called after any change to the staged payload, including clearing it. */
export function onComposerChange(fn) {
    if (typeof fn === 'function') listeners.add(fn);
}

/** The parsed payload for pasted text, or null when it is not worth parsing. */
export function parsePasteText(text) {
    if (typeof text !== 'string' || !text || text.length > MAX_PASTE_CHARS) return null;
    if (text.indexOf(PASTE_MARKER) === -1) return null;
    try {
        return parseCombineCopyPrompt(text);
    } catch (e) {
        console.warn('Could not parse the pasted text', e);
        return null;
    }
}

/** Only payloads carrying something besides the request are staged. */
export function isStageablePaste(parsed) {
    if (!parsed || parsed.isStructured !== true) return false;
    const files = Array.isArray(parsed.files) ? parsed.files.length : 0;
    const sections = Array.isArray(parsed.sections) ? parsed.sections.length : 0;
    return files + sections > 0;
}

export function stagePayload(raw, parsed) {
    if (typeof raw !== 'string' || !raw || !isStageablePaste(parsed)) return false;
    staged = { raw, parsed, removedFiles: new Set(), removedSections: new Set() };
    notify();
    return true;
}

function normalizeFilePath(path) {
    return typeof path === 'string' ? path.trim().replace(/\\/g, '/') : '';
}

function fileKey(file) {
    const path = normalizeFilePath(file && file.path);
    if (!path) return '';
    const repo = (file && typeof file.repository === 'string') ? file.repository.trim() : '';
    return repo ? (repo + '::' + path) : path;
}

function extractFileBlockText(raw, file) {
    if (file && isValidRange(raw, file.start, file.end)) {
        const slice = raw.slice(file.start, file.end).trimEnd();
        if (/\n```$/.test(slice)) {
            return slice + '\n\n';
        }
    }
    const path = (file && typeof file.path === 'string') ? file.path.trim() : '';
    const body = (file && typeof file.content === 'string') ? file.content : '';
    return FILE_SEP + '\nFILE: ' + path + '\n' + FILE_SEP + '\n```\n' + body + '\n```\n\n';
}

function deduplicateIncomingFiles(files) {
    const list = [];
    const indexByKey = new Map();
    files.forEach(file => {
        if (!file || typeof file !== 'object') return;
        const key = fileKey(file);
        if (!key) {
            list.push(file);
            return;
        }
        if (indexByKey.has(key)) {
            const prevIdx = indexByKey.get(key);
            if (!file.isPruned || list[prevIdx].isPruned) {
                list[prevIdx] = file;
            }
            return;
        }
        indexByKey.set(key, list.length);
        list.push(file);
    });
    return list;
}

function findFileInsertTarget(raw, parsed) {
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    if (files.length > 0) {
        return { offset: files[files.length - 1].end, needsHeader: false };
    }
    const headerMatch = FILE_CONTEXT_HEADER_RE.exec(raw);
    if (headerMatch) {
        return { offset: headerMatch.index + headerMatch[0].length, needsHeader: false };
    }
    const sections = Array.isArray(parsed.sections) ? parsed.sections : [];
    const afterAst = sections.filter(s => s.id && s.id.indexOf('ast_map_') === 0);
    if (afterAst.length > 0) {
        const lastAst = afterAst[afterAst.length - 1];
        if (Number.isInteger(lastAst.end)) return { offset: lastAst.end, needsHeader: true };
    }
    if (sections.length > 0 && Number.isInteger(sections[0].start)) {
        return { offset: sections[0].start, needsHeader: true };
    }
    return { offset: raw.length, needsHeader: true };
}

function findAstInsertOffset(raw, parsed) {
    const sections = Array.isArray(parsed.sections) ? parsed.sections : [];
    const astSections = sections.filter(s => s.id && s.id.indexOf('ast_map_') === 0);
    if (astSections.length > 0) {
        const last = astSections[astSections.length - 1];
        if (Number.isInteger(last.end)) return last.end;
    }
    const headerMatch = FILE_CONTEXT_HEADER_RE.exec(raw);
    if (headerMatch) return headerMatch.index;
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    if (files.length > 0) return files[0].start;
    return raw.length;
}

function addInsertEdit(editsByOffset, offset, text) {
    if (!text) return;
    editsByOffset.set(offset, (editsByOffset.get(offset) || '') + text);
}

/**
 * Merges files and repo AST maps from a newly pasted payload into the
 * currently staged payload. Matching (repo, path) entries are updated in
 * place; new files for an existing repo stay grouped under its REPOSITORY:
 * header; new repos get their own REPOSITORY: <name> header.
 */
export function appendFilesToStaged(raw, parsed) {
    if (!staged || typeof raw !== 'string' || !raw) return false;
    if (!parsed || parsed.isStructured !== true) return false;
    const incomingFiles = Array.isArray(parsed.files) ? parsed.files : [];
    const incomingSections = Array.isArray(parsed.sections) ? parsed.sections : [];

    const existingAstRepos = new Set();
    (staged.parsed.sections || []).forEach(sec => {
        if (sec && sec.id && sec.id.indexOf('ast_map_') === 0) {
            existingAstRepos.add((sec.repository || '').trim());
        }
    });
    const newAstMaps = incomingSections.filter(sec => {
        if (!sec || !sec.id || sec.id.indexOf('ast_map_') !== 0) return false;
        const repo = (sec.repository || '').trim();
        if (!repo || existingAstRepos.has(repo)) return false;
        existingAstRepos.add(repo);
        return true;
    });

    if (incomingFiles.length === 0 && newAstMaps.length === 0) return false;

    const existingFiles = Array.isArray(staged.parsed.files) ? staged.parsed.files : [];
    const existingByKey = new Map();
    const lastIndexByRepo = new Map();
    existingFiles.forEach((file, idx) => {
        const key = fileKey(file);
        if (key) existingByKey.set(key, idx);
        const repo = (file && typeof file.repository === 'string') ? file.repository.trim() : '';
        lastIndexByRepo.set(repo, idx);
    });

    const removedKeys = new Set();
    staged.removedFiles.forEach(idx => {
        const key = fileKey(existingFiles[idx]);
        if (key) removedKeys.add(key);
    });

    const removedSectionKeys = new Set();
    staged.removedSections.forEach(idx => {
        const sec = staged.parsed.sections[idx];
        if (sec) removedSectionKeys.add((sec.title || '') + '::' + (sec.repository || ''));
    });

    const edits = [];
    const insertsByOffset = new Map();
    const newRepoGroups = new Map();
    let replacedLastFile = false;

    if (newAstMaps.length > 0) {
        const astOffset = findAstInsertOffset(staged.raw, staged.parsed);
        const lead = (astOffset > 0 && staged.raw[astOffset - 1] !== '\n') ? '\n' : '';
        const text = newAstMaps.map(sec => '--- DIRECTORY AST MAP ---\n' + sec.body + '\n\n').join('');
        addInsertEdit(insertsByOffset, astOffset, lead + text);
    }

    deduplicateIncomingFiles(incomingFiles).forEach(incFile => {
        const key = fileKey(incFile);
        if (key) removedKeys.delete(key);

        if (key && existingByKey.has(key)) {
            const existingIdx = existingByKey.get(key);
            const existingFile = existingFiles[existingIdx];
            if (incFile.isPruned && !existingFile.isPruned) return;
            if (isValidRange(staged.raw, existingFile.start, existingFile.end)) {
                edits.push({
                    start: existingFile.start,
                    end: existingFile.end,
                    text: extractFileBlockText(raw, incFile)
                });
                if (existingIdx === existingFiles.length - 1) replacedLastFile = true;
                return;
            }
        }

        const repo = (incFile && typeof incFile.repository === 'string') ? incFile.repository.trim() : '';
        const blockText = extractFileBlockText(raw, incFile);
        if (lastIndexByRepo.has(repo)) {
            const targetIdx = lastIndexByRepo.get(repo);
            const targetFile = existingFiles[targetIdx];
            if (targetIdx === existingFiles.length - 1) replacedLastFile = true;
            const off = targetFile.end;
            const lead = (off > 0 && staged.raw[off - 1] !== '\n') ? '\n' : '';
            addInsertEdit(insertsByOffset, off, (insertsByOffset.has(off) ? '' : lead) + blockText);
        } else {
            if (!newRepoGroups.has(repo)) newRepoGroups.set(repo, []);
            newRepoGroups.get(repo).push(blockText);
        }
    });

    if (newRepoGroups.size > 0) {
        const target = findFileInsertTarget(staged.raw, staged.parsed);
        const lastExistingRepo = existingFiles.length > 0
            ? ((existingFiles[existingFiles.length - 1].repository || '').trim())
            : '';
        let chunk = '';
        if (target.needsHeader && !insertsByOffset.has(target.offset)) {
            chunk += '--- FILE CONTEXT ---\n';
        }
        let firstGroup = true;
        newRepoGroups.forEach((blocks, repo) => {
            if (repo) {
                chunk += 'REPOSITORY: ' + repo + '\n\n' + blocks.join('');
            } else {
                const needsReset = !target.needsHeader && firstGroup && Boolean(lastExistingRepo);
                chunk += (needsReset ? '--- FILE CONTEXT ---\n' : '') + blocks.join('');
            }
            firstGroup = false;
        });
        const lead = (!replacedLastFile && target.offset > 0 && staged.raw[target.offset - 1] !== '\n' && !insertsByOffset.has(target.offset)) ? '\n' : '';
        addInsertEdit(insertsByOffset, target.offset, lead + chunk);
    }

    insertsByOffset.forEach((text, offset) => {
        edits.push({ start: offset, end: offset, text });
    });

    const nextRaw = edits.length > 0 ? applyEdits(staged.raw, edits) : staged.raw;
    if (nextRaw.length > MAX_PASTE_CHARS) return false;
    const nextParsed = edits.length > 0 ? parsePasteText(nextRaw) : staged.parsed;
    if (!isStageablePaste(nextParsed)) return false;

    const nextRemovedFiles = new Set();
    nextParsed.files.forEach((file, idx) => {
        const key = fileKey(file);
        if (key && removedKeys.has(key)) nextRemovedFiles.add(idx);
    });

    const nextRemovedSections = new Set();
    nextParsed.sections.forEach((sec, idx) => {
        const sk = (sec.title || '') + '::' + (sec.repository || '');
        if (removedSectionKeys.has(sk)) nextRemovedSections.add(idx);
    });

    staged = {
        raw: nextRaw,
        parsed: nextParsed,
        removedFiles: nextRemovedFiles,
        removedSections: nextRemovedSections
    };
    notify();
    return true;
}

export function hasStaged() {
    return staged !== null;
}

export function getStaged() {
    return staged;
}

export function clearStaged() {
    if (!staged) return;
    staged = null;
    notify();
}

function toggleIndex(set, list, index) {
    if (!Array.isArray(list) || !Number.isInteger(index) || index < 0 || index >= list.length) return false;
    if (set.has(index)) set.delete(index);
    else set.add(index);
    notify();
    return true;
}

/** Removes or restores one file. Returns false for an invalid index. */
export function toggleFileRemoved(index) {
    if (!staged) return false;
    return toggleIndex(staged.removedFiles, staged.parsed.files, index);
}

/** Removes or restores one section. Returns false for an invalid index. */
export function toggleSectionRemoved(index) {
    if (!staged) return false;
    return toggleIndex(staged.removedSections, staged.parsed.sections, index);
}

export function isFileRemoved(index) {
    return Boolean(staged) && staged.removedFiles.has(index);
}

export function isSectionRemoved(index) {
    return Boolean(staged) && staged.removedSections.has(index);
}

/** Removes or restores every file belonging to `repoName`. Returns true if changed. */
export function setRepoRemoved(repoName, removed) {
    if (!staged || typeof repoName !== 'string' || !repoName) return false;
    const files = staged.parsed.files || [];
    let changed = false;
    files.forEach((file, idx) => {
        if ((file.repository || '') !== repoName) return;
        const wasRemoved = staged.removedFiles.has(idx);
        if (removed && !wasRemoved) {
            staged.removedFiles.add(idx);
            changed = true;
        } else if (!removed && wasRemoved) {
            staged.removedFiles.delete(idx);
            changed = true;
        }
    });
    if (changed) notify();
    return changed;
}

export function isRepoFullyRemoved(repoName) {
    if (!staged || typeof repoName !== 'string' || !repoName) return false;
    const repo = (staged.parsed.repositories || []).find(r => r.name === repoName);
    if (!repo || repo.fileIndices.length === 0) return false;
    return repo.fileIndices.every(idx => staged.removedFiles.has(idx));
}

function isValidRange(raw, start, end) {
    return Number.isInteger(start) && Number.isInteger(end)
        && start >= 0 && end >= start && end <= raw.length;
}

function removalEdits(raw, items, removed) {
    const edits = [];
    if (!Array.isArray(items)) return edits;
    removed.forEach(i => {
        const item = items[i];
        if (item && isValidRange(raw, item.start, item.end)) {
            edits.push({ start: item.start, end: item.end, text: '' });
        }
    });
    return edits;
}

/** What one request span becomes once the request text is `text`. */
function spanReplacement(raw, span, text) {
    if (span.kind === 'preamble') return span.primary ? text : '';
    if (!span.empty) return text;
    if (!text) return '';
    // An empty header body is an insertion point, so it needs its own line.
    const lead = (span.start > 0 && raw[span.start - 1] !== '\n') ? '\n' : '';
    return lead + text + '\n';
}

function requestEdits(raw, parsed, text) {
    const spans = Array.isArray(parsed.requestSpans) ? parsed.requestSpans : [];
    return spans
        .filter(span => span && isValidRange(raw, span.start, span.end))
        .map(span => ({ start: span.start, end: span.end, text: spanReplacement(raw, span, text) }));
}

/** Applies non-overlapping edits front to back. An overlapping edit is skipped. */
function applyEdits(raw, edits) {
    const sorted = edits.slice(0, MAX_EDITS).sort((a, b) => (a.start - b.start) || (a.end - b.end));
    let out = '';
    let cursor = 0;
    sorted.forEach(edit => {
        if (edit.start < cursor) return;
        out += raw.slice(cursor, edit.start) + edit.text;
        cursor = edit.end;
    });
    return out + raw.slice(cursor);
}

/**
 * The text that will actually be sent, given what the prompt box holds.
 * Without a staged payload that is simply the prompt box text.
 */
function orphanRepoMarkerEdits(raw, parsed, removedFiles) {
    const markers = Array.isArray(parsed.repoMarkers) ? parsed.repoMarkers : [];
    if (markers.length === 0) return [];

    const activeRepos = new Set();
    (parsed.files || []).forEach((file, idx) => {
        if (removedFiles.has(idx)) return;
        const repo = (file && typeof file.repository === 'string') ? file.repository.trim() : '';
        if (repo) activeRepos.add(repo);
    });

    const edits = [];
    markers.forEach(marker => {
        if (!marker || activeRepos.has(marker.name)) return;
        if (isValidRange(raw, marker.start, marker.end)) {
            edits.push({ start: marker.start, end: marker.end, text: '' });
        }
    });
    return edits;
}

export function composePrompt(requestText) {
    const text = typeof requestText === 'string' ? requestText : '';
    if (!staged) return text;

    const { raw, parsed } = staged;
    const edits = removalEdits(raw, parsed.files, staged.removedFiles)
        .concat(orphanRepoMarkerEdits(raw, parsed, staged.removedFiles))
        .concat(removalEdits(raw, parsed.sections, staged.removedSections));

    const request = text.trim();
    let prefix = '';
    if (request !== (parsed.userRequest || '').trim()) {
        const swaps = requestEdits(raw, parsed, request);
        // A payload with nowhere to hold a request gets it as a preamble,
        // which is exactly where the parser looks for one.
        if (swaps.length > 0) swaps.forEach(edit => edits.push(edit));
        else if (request) prefix = request + '\n\n';
    }

    if (edits.length === 0) return prefix + raw;
    return prefix + applyEdits(raw, edits);
}
