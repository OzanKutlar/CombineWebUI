import { scanJsonObjects, safeJsonParse, hasXmlPayloadTag } from './execution.js';

/**
 * TASK (task division / orchestration) payloads, in both JSON and XML format.
 *
 * Parsing happens once when a response finishes or after "Parse Again", and
 * the result is cached on the message as `taskInfo`. Rendering only reads the
 * cache. Messages that never mention TASK are skipped immediately.
 */

const MAX_TASKS = 100;
const MAX_TASK_PATHS = 200;
const MAX_TASK_NAMES = 50;
const MAX_XML_PAYLOAD_SCANS = 50;
const MAX_XML_TAG_MATCHES = 2000;
const FENCE_WINDOW = 64;
const TASK_MARKER = 'TASK';

function cleanString(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function normalizeFiles(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, MAX_TASK_PATHS).map(item => cleanString(item)).filter(Boolean);
}

function normalizeNames(names) {
    const list = typeof names === 'string' ? names.split(/[,\n]/) : names;
    if (!Array.isArray(list)) return [];
    return list.slice(0, MAX_TASK_NAMES).map(item => cleanString(item)).filter(Boolean);
}

function normalizeFunctions(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    list.slice(0, MAX_TASK_PATHS).forEach(entry => {
        if (!entry || typeof entry !== 'object') return;
        const path = cleanString(entry.path);
        const names = normalizeNames(entry.names);
        if (path && names.length > 0) out.push({ path, names });
    });
    return out;
}

function normalizeSingleTask(raw, position) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return {
        task_name: cleanString(raw.task_name) || `Task ${position + 1}`,
        sub_prompt: cleanString(raw.sub_prompt),
        files: normalizeFiles(raw.files),
        functions: normalizeFunctions(raw.functions)
    };
}

/**
 * Reduces a parsed TASK payload to { mega_task_name, repository, tasks }.
 * Returns null when no usable tasks are present.
 */
export function normalizeTaskPayload(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (!Array.isArray(data.tasks)) return null;
    const rawPhase = cleanString(data.phase).toUpperCase();
    const phase = rawPhase === 'MULTI_WORK' ? 'MULTI_WORK' : 'TASK';
    const tasks = [];
    for (let i = 0; i < data.tasks.length && tasks.length < MAX_TASKS; i++) {
        const rawTask = data.tasks[i];
        const clean = normalizeSingleTask(rawTask, tasks.length);
        if (clean) {
            const branch = rawTask && typeof rawTask === 'object' ? cleanString(rawTask.branch) : '';
            if (branch) clean.branch = branch;
            tasks.push(clean);
        }
    }
    if (tasks.length === 0) return null;
    return {
        phase,
        mega_task_name: cleanString(data.mega_task_name) || (phase === 'MULTI_WORK' ? 'Multi Work Session' : 'Unnamed Task'),
        repository: cleanString(data.repository),
        tasks
    };
}

function isTaskJson(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const phase = typeof data.phase === 'string' ? data.phase.trim().toUpperCase() : '';
    if (phase !== TASK_MARKER && phase !== 'MULTI_WORK') return false;
    return Array.isArray(data.tasks);
}

function scanJsonTaskPayloads(text) {
    const results = [];
    scanJsonObjects(text).forEach(candidate => {
        if (candidate.raw.indexOf('"TASK"') === -1) return;
        const data = safeJsonParse(candidate.raw);
        if (!isTaskJson(data)) return;
        const normalized = normalizeTaskPayload(data);
        if (!normalized) return;
        results.push({ format: 'json', start: candidate.start, end: candidate.end, ...normalized });
    });
    return results;
}

function tagValues(chunk, tag) {
    const re = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'gi');
    const out = [];
    let m;
    while (out.length < MAX_XML_TAG_MATCHES && (m = re.exec(chunk)) !== null) {
        out.push(m[1]);
    }
    return out;
}

function firstTagValue(chunk, tag) {
    const m = chunk.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'i'));
    return m ? m[1] : '';
}

function unwrapXmlText(text) {
    if (typeof text !== 'string') return '';
    const cdata = text.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
    if (cdata) return cdata[1];
    return text
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function xmlField(chunk, tag) {
    return unwrapXmlText(firstTagValue(chunk, tag)).trim();
}

function parseXmlTaskFiles(taskBody) {
    const filesSection = firstTagValue(taskBody, 'files');
    if (!filesSection) return [];
    const paths = tagValues(filesSection, 'path').map(p => unwrapXmlText(p).trim()).filter(Boolean);
    if (paths.length > 0) return paths;
    return tagValues(filesSection, 'file').map(body => {
        const nested = firstTagValue(body, 'path');
        return unwrapXmlText(nested || body).trim();
    }).filter(Boolean);
}

function parseXmlTaskFunctions(taskBody) {
    const fnSection = firstTagValue(taskBody, 'functions');
    if (!fnSection) return [];
    const items = tagValues(fnSection, 'item');
    const blocks = items.length > 0 ? items : tagValues(fnSection, 'function');
    return blocks.map(entry => {
        const names = tagValues(entry, 'name').map(n => unwrapXmlText(n).trim()).filter(Boolean);
        return {
            path: xmlField(entry, 'path'),
            names: names.length > 0 ? names : xmlField(entry, 'names')
        };
    });
}

function stripXmlSections(raw, tags) {
    let stripped = raw;
    tags.forEach(tag => {
        stripped = stripped.replace(new RegExp('<' + tag + '>[\\s\\S]*?</' + tag + '>', 'gi'), '');
    });
    return stripped;
}

function parseTaskXml(raw) {
    const phase = xmlField(raw, 'phase').toUpperCase();
    if (phase !== TASK_MARKER && phase !== 'MULTI_WORK') return null;
    const header = stripXmlSections(raw, ['tasks']);
    const taskBlocks = tagValues(raw, 'task');
    if (taskBlocks.length === 0) return null;
    const tasks = taskBlocks.map(body => ({
        task_name: xmlField(body, 'task_name'),
        branch: xmlField(body, 'branch'),
        sub_prompt: xmlField(body, 'sub_prompt'),
        files: parseXmlTaskFiles(body),
        functions: parseXmlTaskFunctions(body)
    }));
    return normalizeTaskPayload({
        phase,
        mega_task_name: xmlField(header, 'mega_task_name'),
        repository: xmlField(header, 'repository'),
        tasks
    });
}

function expandFence(text, start, end) {
    const before = text.slice(Math.max(0, start - FENCE_WINDOW), start).match(/```(?:xml)?\s*$/i);
    if (!before) return { start, end };
    const after = text.slice(end, end + FENCE_WINDOW).match(/^\s*```/);
    if (!after) return { start, end };
    return { start: start - before[0].length, end: end + after[0].length };
}

function scanXmlTaskPayloads(text) {
    if (!hasXmlPayloadTag(text)) return [];
    const results = [];
    const re = /<([a-zA-Z0-9_]+_payload)>[\s\S]*?<\/\1>/gi;
    let m;
    let scans = 0;
    while (scans < MAX_XML_PAYLOAD_SCANS && (m = re.exec(text)) !== null) {
        scans++;
        const data = parseTaskXml(m[0]);
        if (!data) continue;
        const span = expandFence(text, m.index, m.index + m[0].length);
        results.push({ format: 'xml', start: span.start, end: span.end, ...data });
    }
    return results;
}

/**
 * Every TASK payload in `text`, in document order.
 */
export function extractAllTaskPayloads(text) {
    if (typeof text !== 'string' || text.indexOf(TASK_MARKER) === -1) return [];
    const found = scanJsonTaskPayloads(text).concat(scanXmlTaskPayloads(text));
    found.sort((a, b) => a.start - b.start);
    return found;
}

/**
 * Parses `msg.content` and caches the result on `msg.taskInfo`.
 */
export function handleTaskPayload(msg) {
    if (!msg || typeof msg !== 'object') return;
    const content = typeof msg.content === 'string' ? msg.content : '';
    if (msg.isError || content.indexOf(TASK_MARKER) === -1) {
        delete msg.taskInfo;
        return;
    }
    let items = [];
    try {
        items = extractAllTaskPayloads(content);
    } catch (e) {
        console.error('Failed to parse TASK payloads', e);
    }
    msg.taskInfo = { contentLength: content.length, items };
}

function isItemInBounds(item, content) {
    if (!item || !Number.isInteger(item.start) || !Number.isInteger(item.end)) return false;
    if (item.start < 0 || item.end > content.length || item.end <= item.start) return false;
    return content.slice(item.start, item.end).indexOf(TASK_MARKER) !== -1;
}

function isCacheValid(info, content) {
    if (!info || !Array.isArray(info.items)) return false;
    if (info.contentLength !== content.length) return false;
    return info.items.every(item => isItemInBounds(item, content));
}

/**
 * Cached TASK payload items for rendering.
 */
export function getTaskItems(msg) {
    if (!msg || msg.isError || typeof msg.content !== 'string') return [];
    if (msg.content.indexOf(TASK_MARKER) === -1) return [];
    if (!isCacheValid(msg.taskInfo, msg.content)) handleTaskPayload(msg);
    const info = msg.taskInfo;
    return (info && Array.isArray(info.items)) ? info.items : [];
}
