import { store, getActiveConversation, findSubChat } from './storage.js';
import { countTokens, updateTokenCount } from './tokens.js';
import { setModelSourceActive, invalidateFileIndex, setPruneState, DEFAULT_MANUAL_REASON, fileBlockKey } from './pruneManual.js';
import { openPruneDrawer } from './pruneDrawer.js';
import { createModelAvatar, deriveShortName } from './avatar.js';
import { migrateLegacyThinking, escapeThinkingTags, getInlineTags } from './reasoning.js';
import { parseCombineCopyPrompt } from './promptParser.js';
import { saveHistory } from './sidebar.js';
import { MAX_CONCURRENT_RUNS, isConversationProcessing, canRunAtSlot, getActiveRunCount, isConversationUnread } from './activeRuns.js';
import { renderChat, addModelResponse, syncProcessingUI } from './chat.js';
import { openModelModal } from './models.js';
import {
    MAX_VARIANTS,
    getVariantCount,
    getActiveVariantIndex,
    getVariantView,
    getVariantVid,
    hasVariantArray,
    isVariantInFlight
} from './messageTree.js';
import { switchBranch } from './branchOps.js';
import { createActionBar, copyTextToClipboard } from './messageActions.js';
import { extractAllExecutionPayloads, stripExecutionBlocks } from './execution.js';
import { OPEN_REHAB_EXECUTION_EVENT, AGENT_TASK_EVENT } from './config.js';
import { findSessionForExecution } from './rehabStore.js';
import { extractAllPrunePayloads, handlePrunePayload, getPruneTargets } from './prune.js';
import { getSelectItems } from './selectPayload.js';
import { getTaskItems } from './taskPayload.js';
import { buildSelectAgentButton, buildExecutionAgentButton, openOrCreateTaskSubChat, getSubChatStatus } from './agentMode.js';
import { enhanceCodeBlocks } from './codeblock.js';
import { getPendingSummary, countPendingAt, requestPruneCommit, formatCountdown } from './pruneCache.js';
import { sanitizeStats, timingLabel, timingDetail } from './timing.js';

export { copyTextToClipboard } from './messageActions.js';

const LATEX_SYMBOL_MAP = [
    { pattern: /\\(?:rightarrow|to)\b/g, replacement: '→' },
    { pattern: /\\(?:leftarrow|gets)\b/g, replacement: '←' },
    { pattern: /\\(?:Rightarrow|implies)\b/g, replacement: '⇒' },
    { pattern: /\\Leftarrow\b/g, replacement: '⇐' },
    { pattern: /\\(?:leftrightarrow|iff)\b/g, replacement: '↔' },
    { pattern: /\\Leftrightarrow\b/g, replacement: '⇔' },
    { pattern: /\\uparrow\b/g, replacement: '↑' },
    { pattern: /\\downarrow\b/g, replacement: '↓' },
    { pattern: /\\mapsto\b/g, replacement: '↦' },
    { pattern: /\\(?:le|leq)\b/g, replacement: '≤' },
    { pattern: /\\(?:ge|geq)\b/g, replacement: '≥' },
    { pattern: /\\(?:neq|ne)\b/g, replacement: '≠' },
    { pattern: /\\approx\b/g, replacement: '≈' },
    { pattern: /\\pm\b/g, replacement: '±' },
    { pattern: /\\times\b/g, replacement: '×' },
    { pattern: /\\cdot\b/g, replacement: '·' },
    { pattern: /\\(?:dots|cdots|ldots)\b/g, replacement: '…' },
    { pattern: /\\in\b/g, replacement: '∈' },
    { pattern: /\\notin\b/g, replacement: '∉' },
    { pattern: /\\subset\b/g, replacement: '⊂' },
    { pattern: /\\subseteq\b/g, replacement: '⊆' },
    { pattern: /\\forall\b/g, replacement: '∀' },
    { pattern: /\\exists\b/g, replacement: '∃' },
    { pattern: /\\infty\b/g, replacement: '∞' }
];

/**
 * Replaces LaTeX math arrows and common relation symbols (e.g. $\rightarrow$, \rightarrow)
 * while protecting code fences and inline backtick code.
 */
export function replaceLatexSymbols(text) {
    if (typeof text !== 'string' || !text) return '';

    // Split text into code blocks/spans and prose segments
    const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);

    for (let i = 0; i < parts.length; i += 2) {
        let seg = parts[i];
        if (!seg) continue;

        // 1. Unwrap inline math blocks like `$\rightarrow$` or `$$ \to $$`
        seg = seg.replace(/\$\$?([\s\S]*?)\$\$/g, (match, inner) => {
            let transformed = inner;
            for (const sym of LATEX_SYMBOL_MAP) {
                transformed = transformed.replace(sym.pattern, sym.replacement);
            }
            return transformed.trim();
        });

        // 2. Replace standalone LaTeX commands in prose text
        for (const sym of LATEX_SYMBOL_MAP) {
            seg = seg.replace(sym.pattern, sym.replacement);
        }

        parts[i] = seg;
    }

    return parts.join('');
}

/**
 * `options.enhanceCode` defaults to true. Streaming call sites pass false: the
 * chrome would be torn down and rebuilt on every delta, and the copy target is
 * not final until the fence actually closes.
 */
export function formatMarkdown(text, options) {
    const withSymbols = replaceLatexSymbols(text || '');
    // Thinking tags reaching this point survived extraction, so they are text.
    // DOMPurify would otherwise drop the element and keep only its contents.
    const preprocessed = escapeThinkingTags(withSymbols, getInlineTags());
    const cleanHtml = DOMPurify.sanitize(marked.parse(preprocessed));
    const parser = new DOMParser();
    const doc = parser.parseFromString(cleanHtml, 'text/html');

    const blockquotes = doc.querySelectorAll('blockquote');
    blockquotes.forEach(bq => {
        const firstP = bq.querySelector('p:first-child');
        if (!firstP) return;

        const match = firstP.innerHTML.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<br>|\n)?([\s\S]*)$/i);
        if (match) {
            const type = match[1].toUpperCase();
            const restOfP = match[2];

            const alertDiv = doc.createElement('div');

            let alertBgClass = 'bg-gb-bgDarkest border-gb-fgDark text-gb-fgLight';
            let iconSvg = '';
            let titleColor = 'text-gb-fgLight';

            switch(type) {
                case 'NOTE':
                    alertBgClass = 'bg-gb-blueAccent/25 border border-gb-blueAccent/35 text-gb-fgLight';
                    titleColor = 'text-gb-blueAccent';
                    iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><path d="M12 16v-4"></path><path d="M12 8h.01"></path></svg>`;
                    break;
                case 'TIP':
                    alertBgClass = 'bg-gb-greenAccent/25 border border-gb-greenAccent/35 text-gb-fgLight';
                    titleColor = 'text-gb-greenAccent';
                    iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.9 1.2 1.5 1.5 2.5"></path><path d="M9 18h6"></path><path d="M10 22h4"></path></svg>`;
                    break;
                case 'IMPORTANT':
                    alertBgClass = 'bg-gb-purpleAccent/25 border border-gb-purpleAccent/35 text-gb-fgLight';
                    titleColor = 'text-gb-purpleAccent';
                    iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;
                    break;
                case 'WARNING':
                    alertBgClass = 'bg-gb-redAccent/25 border border-gb-redAccent/35 text-gb-fgLight';
                    titleColor = 'text-gb-redAccent';
                    iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"></path><path d="M12 9v4"></path><path d="M12 17h.01"></path></svg>`;
                    break;
                case 'CAUTION':
                    alertBgClass = 'bg-gb-red/30 border border-gb-red/40 text-gb-fgLight';
                    titleColor = 'text-gb-redAccent';
                    iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"></polygon><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;
                    break;
            }
            alertDiv.className = `not-prose github-alert my-4 p-4 rounded-lg shadow-sm ${alertBgClass}`;

            const titleDiv = doc.createElement('div');
            titleDiv.className = `flex items-center gap-2 font-bold mb-2 ${titleColor} text-sm uppercase tracking-wide`;
            titleDiv.innerHTML = `${iconSvg}<span>${type}</span>`;

            const contentDiv = doc.createElement('div');
            contentDiv.className = 'text-sm text-gb-fgLight prose prose-invert prose-gruvbox max-w-none';

            firstP.innerHTML = restOfP;
            while(bq.firstChild) {
                contentDiv.appendChild(bq.firstChild);
            }

            if (!restOfP.trim() && contentDiv.firstChild === firstP && !firstP.childNodes.length) {
                firstP.remove();
            }

            alertDiv.appendChild(titleDiv);
            alertDiv.appendChild(contentDiv);

            bq.parentNode.replaceChild(alertDiv, bq);
        }
    });

    if (!options || options.enhanceCode !== false) {
        enhanceCodeBlocks(doc);
    }

    return doc.body.innerHTML;
}

/**
 * Generic collapsed panel. The body is built lazily on first expand so large
 * system prompts cost nothing until the user actually opens them.
 */
function createAccordion(title, iconName, subtitle, buildBody) {
    const wrap = document.createElement('div');
    wrap.className = 'mt-3 border border-gb-bgLight2 rounded-lg bg-gb-bgDarkest overflow-hidden';

    const head = document.createElement('button');
    head.className = 'w-full flex justify-between items-center p-3 bg-gb-bgLight1 hover:bg-gb-bgLight2 transition-colors text-sm font-bold text-gb-fgMedium';

    const subtitleHtml = subtitle
        ? `<span class="text-xs font-mono text-gb-fgDark font-normal">${subtitle}</span>`
        : '';
    head.innerHTML = `<div class="flex items-center gap-2"><i data-lucide="${iconName}" class="w-4 h-4 text-gb-blueAccent"></i> <span>${title}</span>${subtitleHtml}</div><i data-lucide="chevron-down" class="w-4 h-4 transition-transform duration-300 accordion-icon"></i>`;

    const body = document.createElement('div');
    body.className = 'hidden flex-col gap-1 p-2 bg-gb-bgDarkest max-h-96 overflow-y-auto scrollbar-hide';

    let built = false;
    head.onclick = () => {
        if (!built) {
            try {
                buildBody(body);
            } catch (e) {
                console.error('Failed to build accordion body', e);
            }
            built = true;
            lucide.createIcons();
        }
        body.classList.toggle('hidden');
        body.classList.toggle('flex');
        const icon = head.querySelector('.accordion-icon');
        if (icon) icon.classList.toggle('rotate-180');
    };

    wrap.appendChild(head);
    wrap.appendChild(body);
    return wrap;
}

function toggleMessageFile(msgIndex, file) {
    if (isConversationProcessing(store.activeConvId)) {
        alert('Please stop the current generation before changing the context.');
        return;
    }
    const active = getActiveConversation();
    const msg = (active && Array.isArray(active.messages)) ? active.messages[msgIndex] : null;
    const key = fileBlockKey(file);
    if (!msg || !key) return;
    const touched = setPruneState([msg], [key], !file.isPruned, DEFAULT_MANUAL_REASON);
    if (touched > 0) {
        saveHistory();
        renderChat(true);
        updateTokenCount();
    }
}

function buildFilesBody(files, msgIndex) {
    return (bodyDiv) => {
        files.forEach(f => {
            const fItem = document.createElement('div');
            fItem.className = `flex flex-col gap-1 p-2 rounded border transition-colors text-xs font-mono ${f.isPruned ? 'bg-gb-bg border-gb-bgLight2 opacity-60' : 'bg-gb-bgLight1 border-gb-bgLight3'}`;

            const fHeader = document.createElement('div');
            fHeader.className = 'flex items-center justify-between gap-2';

            const iconHtml = f.isPruned
                ? '<i data-lucide="scissors" class="w-3.5 h-3.5 text-gb-redAccent shrink-0"></i>'
                : '<i data-lucide="file-code" class="w-3.5 h-3.5 text-gb-aquaAccent shrink-0"></i>';
            const titleClass = f.isPruned ? 'line-through text-gb-fgDark' : 'text-gb-fgLight';
            const tokens = f.tokenCount !== undefined ? f.tokenCount : countTokens(f.content || '');

            const left = document.createElement('div');
            left.className = 'flex items-center gap-2 min-w-0';
            left.innerHTML = `${iconHtml} <span class="${titleClass} truncate path-label"></span>`;
            left.querySelector('.path-label').textContent = f.path;
            fHeader.appendChild(left);

            const right = document.createElement('div');
            right.className = 'flex items-center gap-2 shrink-0';
            const tokSpan = document.createElement('span');
            tokSpan.className = 'text-[10px] text-gb-fgDark';
            tokSpan.textContent = `~${tokens.toLocaleString()} tok`;
            right.appendChild(tokSpan);

            if (Number.isInteger(msgIndex)) {
                const toggleBtn = document.createElement('button');
                toggleBtn.type = 'button';
                toggleBtn.className = 'ctx-action-btn ' + (f.isPruned ? 'ctx-action-restore' : 'ctx-action-danger');
                toggleBtn.innerHTML = f.isPruned
                    ? '<i data-lucide="plus"></i><span>Add</span>'
                    : '<i data-lucide="trash-2"></i><span>Remove</span>';
                toggleBtn.title = f.isPruned ? 'Re-add this file to context' : 'Remove this file from context';
                toggleBtn.onclick = (e) => {
                    e.stopPropagation();
                    toggleMessageFile(msgIndex, f);
                };
                right.appendChild(toggleBtn);
            }

            fHeader.appendChild(right);
            fItem.appendChild(fHeader);

            if (f.isPartial && !f.isPruned) {
                const badge = document.createElement('span');
                badge.className = 'file-partial-badge mt-1';
                badge.textContent = 'PARTIAL';
                fItem.appendChild(badge);
            }

            if (f.isPruned) {
                const reasonDiv = document.createElement('div');
                reasonDiv.className = 'mt-1 text-gb-fgMedium text-[11px] bg-[#321c1a] p-1.5 rounded border border-gb-redAccent/30 italic whitespace-normal';
                reasonDiv.textContent = f.prunedReason;
                fItem.appendChild(reasonDiv);
            }

            bodyDiv.appendChild(fItem);
        });
    };
}

function buildSectionBody(text) {
    return (bodyDiv) => {
        const pre = document.createElement('pre');
        pre.className = 'prompt-section-body';
        pre.textContent = text;
        bodyDiv.appendChild(pre);
    };
}

function buildFileGroupSubtitle(groupFiles) {
    let totalFileTokens = 0;
    groupFiles.forEach(f => {
        f.tokenCount = countTokens(f.content || '');
        totalFileTokens += f.tokenCount;
    });
    const prunedCount = groupFiles.filter(f => f.isPruned).length;
    const partialCount = groupFiles.filter(f => f.isPartial && !f.isPruned).length;
    const activeCount = groupFiles.length - prunedCount;
    const parts = [];
    parts.push(prunedCount > 0 ? `${activeCount}/${groupFiles.length} files` : `${groupFiles.length} file${groupFiles.length === 1 ? '' : 's'}`);
    if (prunedCount > 0) parts.push(`${prunedCount} pruned`);
    if (partialCount > 0) parts.push(`${partialCount} partial`);
    parts.push(`~${totalFileTokens.toLocaleString()} tok`);
    return parts.join(' \u00b7 ');
}

function renderStructuredUserMessage(content, parsed, index) {
    content.className = 'w-full flex flex-col gap-2';

    const textDiv = document.createElement('div');
    textDiv.className = 'whitespace-pre-wrap font-mono text-sm text-gb-fgLight break-words leading-relaxed';
    if (parsed.userRequest) {
        textDiv.textContent = parsed.userRequest;
    } else {
        textDiv.innerHTML = '<div class="italic text-gb-fgDark flex items-center gap-2 bg-gb-bgDarkest p-3 rounded border border-gb-bgLight2"><i data-lucide="info" class="w-4 h-4"></i> No user request text in this payload.</div>';
    }
    content.appendChild(textDiv);

    if (parsed.files.length > 0) {
        const repos = Array.isArray(parsed.repositories) ? parsed.repositories : [];
        const looseIndices = Array.isArray(parsed.looseFileIndices) ? parsed.looseFileIndices : [];

        repos.forEach(repo => {
            const repoFiles = repo.fileIndices.map(i => parsed.files[i]).filter(Boolean);
            const acc = createAccordion(
                `Repo ${repo.name} added`,
                'git-branch',
                buildFileGroupSubtitle(repoFiles),
                buildFilesBody(repoFiles, index)
            );
            // Escape-safe title text assignment
            const titleSpan = acc.querySelector('button span');
            if (titleSpan) titleSpan.textContent = `Repo ${repo.name} added`;
            content.appendChild(acc);
        });

        const looseFiles = looseIndices.length > 0
            ? looseIndices.map(i => parsed.files[i]).filter(Boolean)
            : (repos.length === 0 ? parsed.files : []);
        if (looseFiles.length > 0) {
            content.appendChild(createAccordion(
                `${looseFiles.length} Files Provided`,
                'folder-open',
                buildFileGroupSubtitle(looseFiles),
                buildFilesBody(looseFiles, index)
            ));
        }

        // Sibling rather than a child of the accordion head, which is itself a
        // <button> and cannot legally nest one.
        const manageRow = document.createElement('div');
        manageRow.className = 'flex justify-end';

        const manageBtn = document.createElement('button');
        manageBtn.className = 'text-xs font-bold text-gb-fgDark hover:text-gb-aquaAccent flex items-center gap-1.5 px-2 py-1 rounded hover:bg-gb-bgLight1 transition-colors';
        manageBtn.innerHTML = '<i data-lucide="scissors" class="w-3.5 h-3.5"></i> Manage files';
        manageBtn.title = 'Open the pruning drawer scoped to this message';
        manageBtn.onclick = () => openPruneDrawer(index);

        manageRow.appendChild(manageBtn);
        content.appendChild(manageRow);
    }

    parsed.sections.forEach(section => {
        const approxTokens = countTokens(section.body);
        const title = section.repository ? `${section.title} \u00b7 ${section.repository}` : section.title;
        const acc = createAccordion(
            section.title,
            section.icon,
            `~${approxTokens.toLocaleString()} tok`,
            buildSectionBody(section.body)
        );
        const titleSpan = acc.querySelector('button span');
        if (titleSpan) titleSpan.textContent = title;
        content.appendChild(acc);
    });
}

/**
 * Plain (non-combineCopy) text. Anything over ~1000 tokens collapses behind a
 * Show/Hide toggle so a pasted wall of text does not dominate the thread.
 */
function renderPlainUserMessage(content, msg) {
    content.className = 'w-full flex flex-col gap-2';
    const textDiv = document.createElement('div');
    textDiv.className = 'whitespace-pre-wrap font-mono text-sm text-gb-fgLight break-words leading-relaxed';

    const tokens = countTokens(msg.content);
    if (tokens > 1000) {
        textDiv.innerHTML = `
        <div class="flex flex-col gap-2">
            <div class="italic text-gb-fgDark flex items-center justify-between bg-gb-bgDarkest p-3 rounded border border-gb-bgLight2">
                <div class="flex items-center gap-2"><i data-lucide="file-text" class="w-4 h-4"></i> Long message : ${tokens.toLocaleString()} Tokens</div>
                <button class="text-gb-blueAccent hover:text-gb-fgLightest text-xs font-bold uppercase hover:underline btn-toggle-long">Show</button>
            </div>
            <div class="hidden long-text-content whitespace-pre-wrap"></div>
        </div>`;

        const toggleBtn = textDiv.querySelector('.btn-toggle-long');
        const contentContainer = textDiv.querySelector('.long-text-content');
        contentContainer.textContent = msg.content;
        toggleBtn.onclick = () => {
            const hidden = contentContainer.classList.contains('hidden');
            contentContainer.classList.toggle('hidden', !hidden);
            toggleBtn.textContent = hidden ? 'Hide' : 'Show';
        };
    } else {
        textDiv.textContent = msg.content;
    }
    content.appendChild(textDiv);
}

/**
 * Turns this card's own prunes on or off. Each reply owns its own source on
 * the user messages it touched, so another card's prunes are never affected.
 * A card saved before sources existed registers its source first, honouring
 * the state the toggle just set.
 */
function togglePrunedMessages(msg) {
    const active = getActiveConversation();
    if (!active || !msg || !msg.pruneInfo) return;

    const info = msg.pruneInfo;
    if (typeof info.sourceKey !== 'string' || !info.sourceKey) {
        handlePrunePayload(msg, active);
        return;
    }

    const isActive = info.isPruned === true;
    let touched = false;
    getPruneTargets(info).forEach(idx => {
        if (idx < 0 || idx >= active.messages.length) return;
        if (setModelSourceActive(active.messages[idx], info.sourceKey, isActive)) touched = true;
    });
    if (touched) invalidateFileIndex();
}

function renderAssistantMessage(content, msg, msgIndex) {
    if (!msg.content) {
        content.className = 'flex items-center gap-2 text-gb-aquaAccent font-semibold animate-pulse py-2';
        content.innerHTML = '<i data-lucide="loader-2" class="w-5 h-5 animate-spin"></i><span>Thinking...</span>';
        return;
    }

    content.className = 'prose prose-invert prose-gruvbox max-w-none text-sm break-words leading-relaxed flex flex-col gap-3';
    content.innerHTML = '';

    const displayContent = msg.content;
    const execInfo = msg.executionInfo;
    const pruneInfo = msg.pruneInfo;

    const execPayloads = (execInfo && !execInfo.parseFailed) ? extractAllExecutionPayloads(displayContent) : [];
    const prunePayloads = extractAllPrunePayloads(displayContent);

    // Merge both execution and prune payload blocks in chronological document order
    const regions = [];
    const execItems = (execInfo && Array.isArray(execInfo.items) && execInfo.items.length > 0) ? execInfo.items : [execInfo];
    execPayloads.forEach((p, idx) => {
        regions.push({
            type: 'exec',
            start: p.start,
            end: p.end,
            payloadIndex: idx,
            payload: p,
            item: execItems[idx] || p
        });
    });

    const pruneItems = (pruneInfo && Array.isArray(pruneInfo.items) && pruneInfo.items.length > 0) ? pruneInfo.items : [];
    prunePayloads.forEach((p, idx) => {
        regions.push({
            type: 'prune',
            start: p.start,
            end: p.end,
            payload: p,
            item: pruneItems[idx] || p
        });
    });

    // Read from the cache written when the response finished; no parse here.
    getSelectItems(msg).forEach(item => {
        regions.push({
            type: 'select',
            start: item.start,
            end: item.end,
            item
        });
    });

    getTaskItems(msg).forEach(item => {
        regions.push({
            type: 'task',
            start: item.start,
            end: item.end,
            item
        });
    });

    regions.sort((a, b) => a.start - b.start);

    if (regions.length === 0) {
        const blockDiv = document.createElement('div');
        blockDiv.innerHTML = formatMarkdown(displayContent);
        content.appendChild(blockDiv);

        if (execInfo && execInfo.parseFailed) {
            content.appendChild(createExecutionCard(execInfo, ''));
        }
        if (pruneInfo && !pruneInfo.items) {
            // Legacy fallback if pruneInfo exists without items
            content.appendChild(createPruneCard(null, msg, ''));
        }
        return;
    }

    let cursor = 0;
    regions.forEach(region => {
        // Two scanners can claim the same span; the earlier region wins.
        if (region.start < cursor) return;
        const beforeChunk = displayContent.slice(cursor, region.start).trim();
        if (beforeChunk) {
            const beforeDiv = document.createElement('div');
            beforeDiv.innerHTML = formatMarkdown(beforeChunk);
            content.appendChild(beforeDiv);
        }

        if (region.type === 'exec') {
            const p = region.payload;
            const item = region.item;
            const payloadMd = (p.data && typeof p.data.markdown === 'string' && p.data.markdown.trim())
                ? p.data.markdown.trim()
                : (item && item.markdown ? item.markdown.trim() : '');
            if (payloadMd) {
                const mdDiv = document.createElement('div');
                mdDiv.innerHTML = formatMarkdown(payloadMd);
                content.appendChild(mdDiv);
            }
            const activeConv = getActiveConversation();
            content.appendChild(createExecutionCard(item, p.fullBlock || p.raw, {
                convId: activeConv ? activeConv.id : '',
                msgIndex,
                payloadIndex: region.payloadIndex
            }));
        } else if (region.type === 'prune') {
            content.appendChild(createPruneCard(region.item, msg, region.payload.fullBlock || region.payload.raw));
        } else if (region.type === 'select') {
            const activeConv = getActiveConversation();
            content.appendChild(createSelectCard(region.item, displayContent.slice(region.start, region.end), {
                convId: activeConv ? activeConv.id : '',
                msgIndex,
                start: region.start
            }));
        } else if (region.type === 'task') {
            const activeConv = getActiveConversation();
            content.appendChild(createTaskCard(region.item, displayContent.slice(region.start, region.end), {
                conv: activeConv,
                msgIndex,
                start: region.start
            }));
        }

        cursor = region.end;
    });

    const afterChunk = displayContent.slice(cursor).trim();
    if (afterChunk) {
        const afterDiv = document.createElement('div');
        afterDiv.innerHTML = formatMarkdown(afterChunk);
        content.appendChild(afterDiv);
    }
}

function actionIconFor(action) {
    switch (action) {
        case 'create': return 'file-plus';
        case 'delete': return 'file-x';
        case 'command': return 'terminal';
        default: return 'file-diff';
    }
}

function formatCount(value, approx, sign) {
    if (value === null || value === undefined) return '\u2014';
    return (approx ? '~' : '') + sign + value.toLocaleString();
}

/**
 * Compact card for a detected EXECUTION payload: total file count and
 * aggregate +/- line counts, the commit message, a per-file breakdown, and a
 * copy button that yields the exact original payload (msg.content is never
 * mutated, only the displayed copy is stripped).
 */
/**
 * Compact card for a detected PRUNE payload matching the layout of the Execution card,
 * showing individual dropped files, reason, token savings, and context toggle.
 */
function buildApplyNowButton(conv) {
    const btn = document.createElement('button');
    btn.className = 'px-2.5 py-1 rounded bg-gb-bgLight2 hover:bg-gb-bgLight3 text-gb-fgLight border border-gb-bgLight3 font-bold transition-all active:scale-95 flex items-center gap-1.5 shrink-0';
    btn.innerHTML = '<i data-lucide="zap" class="w-3.5 h-3.5 text-gb-yellowAccent"></i> Apply now';
    btn.title = 'Break the cache and send these files pruned on the next request';
    btn.onclick = () => {
        if (conv && isConversationProcessing(conv.id)) {
            alert('Please stop the current generation before changing the context.');
            return;
        }
        if (!requestPruneCommit(conv)) return;
        saveHistory();
        renderChat(true);
        updateTokenCount();
    };
    return btn;
}

/**
 * Status strip shown on a prune card while some of its files are held back
 * because the selected model's prompt cache is warm.
 */
function buildPruneStatusRow(pruneInfo) {
    if (!pruneInfo || pruneInfo.isPruned === false) return null;
    const conv = getActiveConversation();
    const modelId = store.selectedModel;
    if (!conv || !modelId) return null;

    const indices = Array.isArray(pruneInfo.targetIndices) ? pruneInfo.targetIndices : [];
    const summary = getPendingSummary(conv, modelId, Date.now());
    const pending = countPendingAt(summary, indices);
    if (pending === 0) return null;

    const row = document.createElement('div');
    row.className = 'px-4 py-2 flex items-center justify-between gap-3 border-b border-gb-bgLight2 text-xs font-mono bg-gb-yellowAccent/10';

    const files = `${pending} file${pending === 1 ? '' : 's'}`;
    const label = document.createElement('span');
    label.className = 'text-gb-yellowAccent min-w-0 whitespace-normal break-words';
    label.textContent = summary.commitRequested
        ? `${files} pending \u00b7 applies on the next send`
        : `${files} pending \u00b7 ${deriveShortName(modelId)} cache is warm \u00b7 applies in ~${formatCountdown(summary.secondsLeft)}, on a model switch, or now`;
    row.appendChild(label);

    if (!summary.commitRequested) row.appendChild(buildApplyNowButton(conv));
    return row;
}

function createPruneCard(item, msg, fallbackRaw) {
    const card = document.createElement('div');
    card.className = 'mt-2 mb-2 bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg overflow-hidden shadow-sm not-prose';

    const pruneInfo = msg.pruneInfo || {};
    const isPruned = pruneInfo.isPruned !== false;
    const dropped = (item && Array.isArray(item.dropped)) ? item.dropped : [];
    const kept = (item && Array.isArray(item.kept)) ? item.kept : [];

    const totalSaved = (item && typeof item.tokensSaved === 'number' && item.tokensSaved > 0)
        ? item.tokensSaved
        : (pruneInfo.tokensSaved || 0);

    const header = document.createElement('div');
    header.className = 'p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-gb-bgLight2';

    const infoDiv = document.createElement('div');
    infoDiv.className = 'flex items-center gap-3 min-w-0';
    const droppedCount = dropped.length;
    const titleText = `Context Pruned &middot; ${droppedCount} file${droppedCount === 1 ? '' : 's'}`;
    const savedHtml = totalSaved > 0
        ? `<span class="exec-stat-del">-${totalSaved.toLocaleString()} tok</span>`
        : '<span class="text-gb-fgDark">pruned</span>';

    infoDiv.innerHTML = `<div class="p-2 bg-gb-bgLight1 rounded-md border border-gb-bgLight3 shrink-0"><i data-lucide="scissors" class="w-5 h-5 text-gb-aquaAccent"></i></div><div class="flex flex-col min-w-0"><span class="text-sm font-bold text-gb-fgLightest">${titleText}</span><span class="text-xs font-mono">${savedHtml}</span></div>`;

    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'flex items-center gap-2 shrink-0';

    const toggleBtn = document.createElement('button');
    toggleBtn.className = `px-3 py-1.5 rounded font-bold text-xs transition-all duration-300 shadow-md hover:scale-[1.02] active:scale-95 flex items-center gap-1.5 ${isPruned ? 'bg-gb-bgLight2 hover:bg-gb-bgLight3 text-gb-fgLight border border-gb-bgLight3' : 'bg-gb-blue hover:bg-gb-blueAccent text-gb-bgDarkest'}`;
    toggleBtn.innerHTML = isPruned
        ? '<i data-lucide="rotate-ccw" class="w-3.5 h-3.5"></i> Re-add Files'
        : '<i data-lucide="scissors" class="w-3.5 h-3.5"></i> Prune Files';

    toggleBtn.onclick = () => {
        pruneInfo.isPruned = !isPruned;
        togglePrunedMessages(msg);
        saveHistory();
        renderChat(true);
        updateTokenCount();
    };
    actionsDiv.appendChild(toggleBtn);

    header.appendChild(infoDiv);
    header.appendChild(actionsDiv);
    card.appendChild(header);

    // The status covers the whole payload set, so only the first card shows it.
    const items = Array.isArray(pruneInfo.items) ? pruneInfo.items : [];
    if (items.indexOf(item) <= 0) {
        const statusRow = buildPruneStatusRow(msg.pruneInfo);
        if (statusRow) card.appendChild(statusRow);
    }

    if (dropped.length > 0) {
        const list = document.createElement('div');
        list.className = 'flex flex-col divide-y divide-gb-bgLight2';

        dropped.forEach(f => {
            const row = document.createElement('div');
            row.className = 'exec-file-row flex flex-col gap-1 px-4 py-2.5 text-xs font-mono';

            const top = document.createElement('div');
            top.className = 'flex items-center justify-between gap-2 min-w-0';

            const left = document.createElement('div');
            left.className = 'flex items-center gap-2 min-w-0';
            left.innerHTML = '<i data-lucide="file-x" class="w-3.5 h-3.5 shrink-0 text-gb-redAccent"></i><span class="truncate text-gb-fgLight font-semibold path-span"></span>';
            left.querySelector('.path-span').textContent = f.path;
            top.appendChild(left);

            if (typeof f.tokens === 'number' && f.tokens > 0) {
                const right = document.createElement('div');
                right.className = 'shrink-0';
                right.innerHTML = `<span class="exec-stat-del">-${f.tokens.toLocaleString()} tok</span>`;
                top.appendChild(right);
            }
            row.appendChild(top);

            if (f.reason) {
                const reasonDiv = document.createElement('div');
                reasonDiv.className = 'text-[11px] text-gb-fgDark italic pl-5.5 whitespace-normal break-words';
                reasonDiv.textContent = f.reason;
                row.appendChild(reasonDiv);
            }

            list.appendChild(row);
        });
        card.appendChild(list);
    }

    if (kept.length > 0) {
        const keptSection = document.createElement('div');
        keptSection.className = 'border-t border-gb-bgLight2 bg-[#1d2021] text-xs';
        keptSection.innerHTML = `
            <button class="w-full flex justify-between items-center px-4 py-2 text-gb-fgDark hover:text-gb-fgMedium font-semibold transition-colors">
                <span>${kept.length} file${kept.length === 1 ? '' : 's'} kept in context</span>
                <i data-lucide="chevron-down" class="w-3.5 h-3.5"></i>
            </button>
            <div class="px-4 pb-3 flex flex-col gap-1 hidden font-mono text-[11px] text-gb-fgDark border-t border-gb-bgLight2 pt-2">
            </div>
        `;
        const btn = keptSection.querySelector('button');
        const drawer = keptSection.querySelector('div');
        // Paths come from the model, so they go in as text, never as markup.
        kept.forEach(k => drawer.appendChild(createPruneKeptRow(k)));
        btn.onclick = () => {
            drawer.classList.toggle('hidden');
            const icon = btn.querySelector('i');
            if (icon) icon.classList.toggle('rotate-180');
        };
        card.appendChild(keptSection);
    }

    return card;
}

const PAYLOAD_COPY_IDLE_HTML = '<i data-lucide="copy" class="w-4 h-4"></i> <span>Copy Payload</span>';
const PAYLOAD_COPY_DONE_HTML = '<i data-lucide="check" class="w-4 h-4 text-gb-greenAccent"></i> <span class="text-gb-greenAccent">Copied</span>';
const SELECT_BADGE_CLASS = 'shrink-0 px-1.5 py-0.5 rounded bg-gb-bgLight1 border border-gb-bgLight3 text-[10px] text-gb-fgMedium';

/**
 * Shared "Copy Payload" button used by the execution and context request cards.
 */
function buildCopyPayloadButton(rawText) {
    const btn = document.createElement('button');
    btn.className = 'h-8 px-3 shrink-0 text-gb-fgDark hover:text-gb-fgLightest rounded-xl hover:bg-gb-bgLight1 transition-all duration-200 active:scale-95 flex items-center justify-center gap-2 text-xs font-bold';
    btn.innerHTML = PAYLOAD_COPY_IDLE_HTML;
    btn.onclick = async () => {
        let success = false;
        try {
            success = await copyTextToClipboard(typeof rawText === 'string' ? rawText : '');
        } catch (e) {
            console.error('Failed to copy payload', e);
        }
        if (!success) return;
        btn.innerHTML = PAYLOAD_COPY_DONE_HTML;
        lucide.createIcons();
        setTimeout(() => {
            if (!btn.isConnected) return;
            btn.innerHTML = PAYLOAD_COPY_IDLE_HTML;
            lucide.createIcons();
        }, 2000);
    };
    return btn;
}

/**
 * One row of the prune card's "kept in context" list. The path comes from the
 * model, so it is set as text and never parsed as markup.
 */
function createPruneKeptRow(entry) {
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2';
    row.innerHTML = '<i data-lucide="file-check" class="w-3 h-3 text-gb-greenAccent shrink-0"></i>';
    const label = document.createElement('span');
    label.className = 'truncate';
    label.textContent = (entry && typeof entry.path === 'string') ? entry.path : '';
    row.appendChild(label);
    return row;
}

function selectPlural(count, singular, plural) {
    return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

function selectTextSpan(text, className) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    span.title = text;
    return span;
}

function createSelectRow(iconName, iconColor) {
    const row = document.createElement('div');
    row.className = 'exec-file-row flex flex-col gap-1 px-4 py-2 text-xs font-mono min-w-0';
    const top = document.createElement('div');
    top.className = 'flex items-center gap-2 min-w-0';
    const icon = document.createElement('i');
    icon.setAttribute('data-lucide', iconName);
    icon.className = `w-3.5 h-3.5 shrink-0 ${iconColor}`;
    top.appendChild(icon);
    row.appendChild(top);
    return { row, top };
}

function createSelectFileRow(path) {
    const { row, top } = createSelectRow('file-text', 'text-gb-aquaAccent');
    top.appendChild(selectTextSpan(String(path), 'truncate text-gb-fgLight'));
    return row;
}

function createSelectFunctionRow(entry) {
    const { row, top } = createSelectRow('braces', 'text-gb-purpleAccent');
    top.appendChild(selectTextSpan(String(entry.path || ''), 'truncate text-gb-fgLight'));
    const chips = document.createElement('div');
    chips.className = 'flex flex-wrap gap-1 pl-5.5';
    const names = Array.isArray(entry.names) ? entry.names : [];
    names.forEach(name => chips.appendChild(selectTextSpan(String(name), SELECT_BADGE_CLASS)));
    row.appendChild(chips);
    return row;
}

function createSelectSearchRow(entry) {
    const { row, top } = createSelectRow('search', 'text-gb-blueAccent');
    top.appendChild(selectTextSpan(String(entry.query || ''), 'truncate text-gb-fgLight font-semibold'));
    if (entry.regex === true) top.appendChild(selectTextSpan('regex', SELECT_BADGE_CLASS));
    if (entry.caseSensitive === false) top.appendChild(selectTextSpan('case-insensitive', SELECT_BADGE_CLASS));
    const hasPath = typeof entry.path === 'string' && entry.path.length > 0;
    const scope = hasPath ? entry.path : 'no path, you will be asked which files to search';
    row.appendChild(selectTextSpan(scope, `pl-5.5 truncate text-[11px] text-gb-fgDark${hasPath ? '' : ' italic'}`));
    return row;
}

function buildSelectSection(label, rows) {
    const section = document.createElement('div');
    section.className = 'flex flex-col border-b border-gb-bgLight2 last:border-b-0';
    const head = document.createElement('div');
    head.className = 'px-4 pt-2.5 pb-1 text-[10px] font-bold uppercase tracking-wider text-gb-fgDark';
    head.textContent = label;
    section.appendChild(head);
    const list = document.createElement('div');
    list.className = 'flex flex-col divide-y divide-gb-bgLight2';
    rows.forEach(row => list.appendChild(row));
    section.appendChild(list);
    return section;
}

function countSelectEntries(files, functions, search) {
    const symbols = functions.reduce((sum, f) => sum + (Array.isArray(f.names) ? f.names.length : 0), 0);
    return {
        files: files.length,
        symbols,
        searches: search.length,
        total: files.length + symbols + search.length
    };
}

function selectSummaryText(counts) {
    const parts = [];
    if (counts.files > 0) parts.push(selectPlural(counts.files, 'file', 'files'));
    if (counts.symbols > 0) parts.push(selectPlural(counts.symbols, 'symbol', 'symbols'));
    if (counts.searches > 0) parts.push(selectPlural(counts.searches, 'search', 'searches'));
    return parts.length > 0 ? parts.join(' · ') : 'nothing requested';
}

function buildSelectHeader(counts, rawBlock, item, selectCtx) {
    const header = document.createElement('div');
    header.className = 'p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-gb-bgLight2';

    const infoDiv = document.createElement('div');
    infoDiv.className = 'flex items-center gap-3 min-w-0';
    infoDiv.innerHTML = '<div class="p-2 bg-gb-bgLight1 rounded-md border border-gb-bgLight3 shrink-0"><i data-lucide="file-search" class="w-5 h-5 text-gb-aquaAccent"></i></div>';

    const textCol = document.createElement('div');
    textCol.className = 'flex flex-col min-w-0';
    const titleRow = document.createElement('div');
    titleRow.className = 'flex items-center gap-2 flex-wrap';
    titleRow.appendChild(selectTextSpan(`Context Request · ${selectPlural(counts.total, 'item', 'items')}`, 'text-sm font-bold text-gb-fgLightest'));
    if (item && typeof item.repository === 'string' && item.repository.trim()) {
        const badge = document.createElement('span');
        badge.className = 'prune-badge prune-badge-repo';
        badge.textContent = item.repository.trim();
        badge.title = 'Target repository: ' + item.repository.trim();
        titleRow.appendChild(badge);
    }
    textCol.appendChild(titleRow);
    textCol.appendChild(selectTextSpan(selectSummaryText(counts), 'text-xs font-mono text-gb-fgDark'));
    infoDiv.appendChild(textCol);

    const actionsRow = document.createElement('div');
    actionsRow.className = 'flex items-center gap-2 shrink-0 flex-wrap';
    const cardKey = selectCtx ? `${selectCtx.convId}:${selectCtx.msgIndex}:select:${selectCtx.start}` : '';
    const agentBtn = buildSelectAgentButton(item, rawBlock, cardKey);
    if (agentBtn) actionsRow.appendChild(agentBtn);
    actionsRow.appendChild(buildCopyPayloadButton(rawBlock));

    header.appendChild(infoDiv);
    header.appendChild(actionsRow);
    return header;
}

/**
 * Card for a SELECT payload: the files, symbols and searches the model asked
 * for. Read-only, with direct routing to a connected repo agent when enabled.
 */
function createSelectCard(item, rawBlock, selectCtx) {
    const files = Array.isArray(item && item.files) ? item.files : [];
    const functions = Array.isArray(item && item.functions) ? item.functions.filter(f => f && typeof f === 'object') : [];
    const search = Array.isArray(item && item.search) ? item.search.filter(s => s && typeof s === 'object') : [];
    const counts = countSelectEntries(files, functions, search);

    const card = document.createElement('div');
    card.className = 'mt-2 mb-2 bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg overflow-hidden shadow-sm not-prose';
    card.appendChild(buildSelectHeader(counts, rawBlock, item, selectCtx));

    if (files.length > 0) card.appendChild(buildSelectSection('Files', files.map(p => createSelectFileRow(p))));
    if (functions.length > 0) card.appendChild(buildSelectSection('Symbols', functions.map(f => createSelectFunctionRow(f))));
    if (search.length > 0) card.appendChild(buildSelectSection('Searches', search.map(s => createSelectSearchRow(s))));

    if (counts.total === 0) {
        const empty = document.createElement('div');
        empty.className = 'px-4 py-3 text-xs text-gb-fgDark italic';
        empty.textContent = 'This request did not name any files, symbols or searches.';
        card.appendChild(empty);
    }
    return card;
}

function buildTaskStatusChip(subChat) {
    if (!subChat) return null;
    const chip = document.createElement('span');
    if (isConversationProcessing(subChat.id)) {
        chip.className = 'task-status-chip task-status-busy';
        chip.textContent = 'Running';
        return chip;
    }
    const status = getSubChatStatus(subChat);
    if (status === 'loading') {
        chip.className = 'task-status-chip task-status-busy';
        chip.textContent = 'Loading files…';
        return chip;
    }
    if (status === 'error') {
        chip.className = 'task-status-chip task-status-error';
        chip.textContent = 'Fetch error';
        return chip;
    }
    if (isConversationUnread(subChat.id)) {
        chip.className = 'task-status-chip task-status-ready';
        chip.textContent = 'New reply';
        return chip;
    }
    const count = Array.isArray(subChat.messages) ? subChat.messages.length : 0;
    chip.className = 'task-status-chip task-status-open';
    chip.textContent = count > 0 ? `${count} msg${count === 1 ? '' : 's'}` : 'Open';
    return chip;
}

function buildTaskRow(task, idx, item, taskCtx, updateProgress) {
    const row = document.createElement('div');
    row.className = 'task-card-row';

    const parentConv = taskCtx && taskCtx.conv;
    const taskKey = taskCtx ? `${taskCtx.msgIndex}:${taskCtx.start}:${idx}` : `0:0:${idx}`;

    const top = document.createElement('div');
    top.className = 'flex items-start justify-between gap-3';

    const left = document.createElement('div');
    left.className = 'flex items-start gap-2.5 min-w-0 flex-1';

    const num = document.createElement('span');
    num.className = 'task-card-index';
    num.textContent = String(idx + 1);
    left.appendChild(num);

    const meta = document.createElement('div');
    meta.className = 'flex flex-col gap-1 min-w-0 flex-1';

    const titleRow = document.createElement('div');
    titleRow.className = 'flex items-center gap-2 flex-wrap';
    titleRow.appendChild(selectTextSpan(task.task_name || `Task ${idx + 1}`, 'text-sm font-bold text-gb-fgLightest'));
    if (task.branch) {
        const branchBadge = document.createElement('span');
        branchBadge.className = 'prune-badge agent-badge-mw font-mono';
        branchBadge.textContent = task.branch;
        branchBadge.title = 'Target git branch: ' + task.branch;
        titleRow.appendChild(branchBadge);
    }

    const chipHost = document.createElement('span');
    chipHost.className = 'inline-flex items-center';
    titleRow.appendChild(chipHost);
    meta.appendChild(titleRow);

    const filesCount = Array.isArray(task.files) ? task.files.length : 0;
    const fnCount = Array.isArray(task.functions) ? task.functions.length : 0;
    const summaryParts = [];
    if (filesCount > 0) summaryParts.push(selectPlural(filesCount, 'file', 'files'));
    if (fnCount > 0) summaryParts.push(selectPlural(fnCount, 'partial file', 'partial files'));
    if (summaryParts.length > 0) {
        meta.appendChild(selectTextSpan(summaryParts.join(' · '), 'text-[11px] font-mono text-gb-fgDark'));
    }
    left.appendChild(meta);

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'task-open-btn shrink-0';

    const paint = () => {
        const subChat = parentConv ? findSubChat(parentConv.id, taskKey) : null;
        chipHost.innerHTML = '';
        const chip = buildTaskStatusChip(subChat);
        if (chip) chipHost.appendChild(chip);
        const isOpen = Boolean(subChat);
        const isLoading = subChat && getSubChatStatus(subChat) === 'loading';
        openBtn.innerHTML = `<i data-lucide="${isLoading ? 'loader-2' : (isOpen ? 'arrow-up-right' : 'message-square-plus')}" class="w-3.5 h-3.5${isLoading ? ' animate-spin' : ''}"></i><span></span>`;
        openBtn.querySelector('span').textContent = isOpen ? 'Open Sub-Chat' : 'Start Sub-Chat';
        openBtn.title = isOpen
            ? 'Resume this hidden Sub-Chat'
            : 'Open a hidden Sub-Chat and load its prompt + files via Agent Mode';
        openBtn.classList.toggle('task-open-btn-active', isOpen);
        lucide.createIcons({ root: openBtn });
        if (updateProgress) updateProgress();
    };

    openBtn.onclick = (e) => {
        e.stopPropagation();
        if (!parentConv) return;
        openOrCreateTaskSubChat({
            parentConv,
            task,
            taskKey,
            megaTaskName: item.mega_task_name || '',
            repoName: item.repository || '',
            branch: task.branch || '',
            anchorEl: openBtn
        });
        paint();
    };

    const onTaskEvent = () => {
        if (!row.isConnected) {
            window.removeEventListener(AGENT_TASK_EVENT, onTaskEvent);
            return;
        }
        paint();
    };
    window.addEventListener(AGENT_TASK_EVENT, onTaskEvent);

    top.append(left, openBtn);
    row.appendChild(top);

    if (task.sub_prompt || filesCount > 0 || fnCount > 0) {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'task-detail-toggle';
        toggleBtn.innerHTML = '<span>Details</span><i data-lucide="chevron-down" class="w-3.5 h-3.5 transition-transform"></i>';

        const detail = document.createElement('div');
        detail.className = 'hidden flex-col gap-2 mt-2 pl-7 text-xs';

        if (task.sub_prompt) {
            const promptPre = document.createElement('pre');
            promptPre.className = 'task-subprompt-pre';
            promptPre.textContent = task.sub_prompt;
            detail.appendChild(promptPre);
        }

        if (filesCount > 0 || fnCount > 0) {
            const fileList = document.createElement('div');
            fileList.className = 'flex flex-col gap-1';
            (task.files || []).forEach(p => fileList.appendChild(selectTextSpan(p, 'text-[11px] font-mono text-gb-aquaAccent truncate')));
            (task.functions || []).forEach(f => {
                const names = Array.isArray(f.names) ? f.names.join(', ') : '';
                fileList.appendChild(selectTextSpan(`${f.path} (${names})`, 'text-[11px] font-mono text-gb-purpleAccent truncate'));
            });
            detail.appendChild(fileList);
        }

        toggleBtn.onclick = () => {
            const hidden = detail.classList.contains('hidden');
            detail.classList.toggle('hidden', !hidden);
            detail.classList.toggle('flex', hidden);
            const icon = toggleBtn.querySelector('i');
            if (icon) icon.classList.toggle('rotate-180', hidden);
        };
        row.append(toggleBtn, detail);
    }

    paint();
    return row;
}

/**
 * Card for a TASK (orchestration / task division) payload. Each sub-task
 * opens an isolated Sub-Chat hidden from the All Chats list and sidebar.
 */
function createTaskCard(item, rawBlock, taskCtx) {
    const tasks = Array.isArray(item && item.tasks) ? item.tasks : [];
    const card = document.createElement('div');
    card.className = 'mt-2 mb-2 bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg overflow-hidden shadow-sm not-prose';

    const header = document.createElement('div');
    header.className = 'p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-gb-bgLight2';

    const isMultiWork = item && item.phase === 'MULTI_WORK';
    const infoDiv = document.createElement('div');
    infoDiv.className = 'flex items-center gap-3 min-w-0';
    infoDiv.innerHTML = `<div class="p-2 bg-gb-bgLight1 rounded-md border border-gb-bgLight3 shrink-0"><i data-lucide="${isMultiWork ? 'git-branch' : 'list-tree'}" class="w-5 h-5 text-gb-purpleAccent"></i></div>`;

    const textCol = document.createElement('div');
    textCol.className = 'flex flex-col min-w-0';
    const titleRow = document.createElement('div');
    titleRow.className = 'flex items-center gap-2 flex-wrap';
    const cardPrefix = isMultiWork ? 'Multi Work' : 'Task Division';
    titleRow.appendChild(selectTextSpan(`${cardPrefix} · ${item.mega_task_name || 'Unnamed Task'}`, 'text-sm font-bold text-gb-fgLightest'));
    if (item && typeof item.repository === 'string' && item.repository.trim()) {
        const badge = document.createElement('span');
        badge.className = 'prune-badge prune-badge-repo';
        badge.textContent = item.repository.trim();
        titleRow.appendChild(badge);
    }
    textCol.appendChild(titleRow);

    const subtitle = document.createElement('span');
    subtitle.className = 'text-xs font-mono text-gb-fgDark';
    textCol.appendChild(subtitle);
    infoDiv.appendChild(textCol);

    const actionsRow = document.createElement('div');
    actionsRow.className = 'flex items-center gap-2 shrink-0 flex-wrap';
    actionsRow.appendChild(buildCopyPayloadButton(rawBlock));

    header.append(infoDiv, actionsRow);
    card.appendChild(header);

    const updateProgress = () => {
        const parentConv = taskCtx && taskCtx.conv;
        let opened = 0;
        if (parentConv) {
            tasks.forEach((_, idx) => {
                if (findSubChat(parentConv.id, `${taskCtx.msgIndex}:${taskCtx.start}:${idx}`)) opened++;
            });
        }
        subtitle.textContent = opened > 0
            ? `${selectPlural(tasks.length, 'sub-task', 'sub-tasks')} · ${opened}/${tasks.length} opened`
            : selectPlural(tasks.length, 'sub-task', 'sub-tasks');
    };

    const list = document.createElement('div');
    list.className = 'flex flex-col divide-y divide-gb-bgLight2';
    tasks.forEach((task, idx) => list.appendChild(buildTaskRow(task, idx, item, taskCtx, updateProgress)));
    card.appendChild(list);
    updateProgress();
    return card;
}

function buildRehabCardButton(rawToCopy, execCtx) {
    const existing = findSessionForExecution(execCtx.convId, rawToCopy);
    const latest = existing && existing.latestExam;
    const btn = document.createElement('button');
    btn.type = 'button';

    let cls = 'rehab-card-btn';
    let label = 'Rehab Exam';
    if (latest && latest.status === 'completed' && typeof latest.scorePercent === 'number') {
        label = `Rehab · ${latest.scorePercent}%`;
        cls += existing.status === 'mastered'
            ? ' rehab-card-btn-strong'
            : (latest.scorePercent >= 50 ? ' rehab-card-btn-partial' : ' rehab-card-btn-missed');
    } else if (latest) {
        label = 'Rehab · Continue';
        cls += ' rehab-card-btn-partial';
    }
    btn.className = cls;
    btn.title = 'Open this diff in the Rehab Exam Studio with your chosen Examiner LLM';
    btn.innerHTML = '<i data-lucide="graduation-cap" class="w-3.5 h-3.5"></i><span></span>';
    btn.querySelector('span').textContent = label;
    btn.onclick = () => {
        window.dispatchEvent(new CustomEvent(OPEN_REHAB_EXECUTION_EVENT, {
            detail: {
                convId: execCtx.convId,
                msgIndex: execCtx.msgIndex,
                payloadIndex: execCtx.payloadIndex || 0
            }
        }));
    };
    return btn;
}

function createExecutionCard(itemOrMsg, fallbackRaw, execCtx) {
    const info = (itemOrMsg && itemOrMsg.executionInfo) ? itemOrMsg.executionInfo : itemOrMsg;
    const card = document.createElement('div');
    card.className = 'mt-2 mb-2 bg-gb-bgDarkest border border-gb-bgLight2 rounded-lg overflow-hidden shadow-sm not-prose';

    if (!info || info.parseFailed) {
        card.classList.add('border-gb-redAccent/40');
        const warn = document.createElement('div');
        warn.className = 'p-3 flex items-center gap-2 text-sm text-gb-fgLight';
        warn.innerHTML = '<i data-lucide="alert-triangle" class="w-4 h-4 text-gb-redAccent shrink-0"></i> <span>Execution payload detected but could not be parsed.</span>';
        card.appendChild(warn);
        return card;
    }

    const header = document.createElement('div');
    header.className = 'p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-gb-bgLight2';

    const infoDiv = document.createElement('div');
    infoDiv.className = 'flex items-center gap-3 min-w-0';
    const files = Array.isArray(info.files) ? info.files : [];
    const fileCount = files.length;
    const totals = info.totals || { known: false, added: 0, removed: 0 };
    const totalsHtml = totals.known
        ? `<span class="exec-stat-add">+${totals.added.toLocaleString()}</span> <span class="exec-stat-del">-${totals.removed.toLocaleString()}</span>`
        : '<span class="text-gb-fgDark">\u2014</span>';
    infoDiv.innerHTML = `<div class="p-2 bg-gb-bgLight1 rounded-md border border-gb-bgLight3 shrink-0"><i data-lucide="file-diff" class="w-5 h-5 text-gb-aquaAccent"></i></div><div class="flex flex-col min-w-0"><div class="flex items-center gap-2 flex-wrap"><span class="text-sm font-bold text-gb-fgLightest">Execution Payload &middot; ${fileCount} file${fileCount === 1 ? '' : 's'}</span></div><span class="text-xs font-mono">${totalsHtml}</span></div>`;
    if (info.repository) {
        const badge = document.createElement('span');
        badge.className = 'prune-badge prune-badge-repo';
        badge.textContent = info.repository;
        badge.title = 'Target repository: ' + info.repository;
        infoDiv.querySelector('.flex.items-center.gap-2').appendChild(badge);
    }

    const rawToCopy = info.fullBlock || info.raw || fallbackRaw || (itemOrMsg && itemOrMsg.content) || '';
    const actionsRow = document.createElement('div');
    actionsRow.className = 'flex items-center gap-2 shrink-0 flex-wrap';
    const execCardKey = execCtx ? `${execCtx.convId}:${execCtx.msgIndex}:exec:${execCtx.payloadIndex || 0}` : '';
    const agentBtn = buildExecutionAgentButton(info, rawToCopy, execCardKey);
    if (agentBtn) actionsRow.appendChild(agentBtn);
    const hasExamFiles = files.some(f => f && f.action !== 'command');
    if (execCtx && Number.isInteger(execCtx.msgIndex) && hasExamFiles) {
        actionsRow.appendChild(buildRehabCardButton(rawToCopy, execCtx));
    }
    actionsRow.appendChild(buildCopyPayloadButton(rawToCopy));

    header.appendChild(infoDiv);
    header.appendChild(actionsRow);
    card.appendChild(header);

    if (info.commitMessage) {
        const commitRow = document.createElement('div');
        commitRow.className = 'px-4 py-2 text-xs font-mono text-gb-fgDark border-b border-gb-bgLight2 whitespace-pre-wrap break-words';
        commitRow.textContent = info.commitMessage;
        card.appendChild(commitRow);
    }

    const list = document.createElement('div');
    list.className = 'flex flex-col divide-y divide-gb-bgLight2';
    info.files.forEach(f => {
        const row = document.createElement('div');
        row.className = 'exec-file-row flex items-center justify-between gap-3 px-4 py-2 text-xs font-mono';

        const left = document.createElement('div');
        left.className = 'flex items-center gap-2 min-w-0';
        const actionColor = f.action === 'create' ? 'text-gb-greenAccent'
            : f.action === 'delete' ? 'text-gb-redAccent'
            : f.action === 'command' ? 'text-gb-purpleAccent'
            : 'text-gb-blueAccent';
        left.innerHTML = `<i data-lucide="${actionIconFor(f.action)}" class="w-3.5 h-3.5 shrink-0 ${actionColor}"></i> <span class="truncate text-gb-fgLight"></span>`;
        left.querySelector('span').textContent = f.action === 'command' ? f.command : f.path;

        const right = document.createElement('div');
        right.className = 'shrink-0 flex items-center gap-2';
        if (f.action !== 'command') {
            const addText = formatCount(f.added, f.approx, '+');
            const delText = formatCount(f.removed, f.approx, '-');
            right.innerHTML = `<span class="exec-stat-add">${addText}</span><span class="exec-stat-del">${delText}</span>`;
        }

        row.appendChild(left);
        row.appendChild(right);
        list.appendChild(row);
    });
    card.appendChild(list);

    return card;
}

/**
 * Collapsible thinking trace. Body is plain text rather than markdown, so
 * even a very large trace costs nothing beyond a text node.
 */
function createThinkingPanel(msg, index) {
    const prefs = store.thinkingPrefs || {};
    const trace = (typeof msg.reasoning === 'string' ? msg.reasoning : '').trim();

    const panel = document.createElement('div');
    panel.id = `thinking-panel-${index}`;
    panel.className = 'mb-3 border border-gb-bgLight2 rounded-lg bg-gb-bgDarkest overflow-hidden';
    if (!trace || prefs.show === false) panel.classList.add('hidden');

    const head = document.createElement('button');
    head.className = 'w-full flex justify-between items-center gap-3 p-2.5 bg-gb-bgLight1 hover:bg-gb-bgLight2 transition-colors text-xs font-bold text-gb-fgMedium';
    head.innerHTML = `<div class="flex items-center gap-2 shrink-0"><i data-lucide="brain" class="w-4 h-4 text-gb-aquaAccent"></i><span>Thinking</span><span id="thinking-meta-${index}" class="font-mono font-normal text-gb-fgDark"></span></div><span id="thinking-preview-${index}" class="flex-1 truncate text-left font-normal font-mono text-gb-fgDark opacity-70"></span><i data-lucide="chevron-down" class="w-4 h-4 shrink-0 transition-transform duration-300 thinking-chevron"></i>`;

    // Same prose treatment as the assistant's answer body, so traces are read
    // at the same size and with the same formatting rather than as a dump.
    const body = document.createElement('div');
    body.id = `thinking-body-${index}`;
    body.className = 'thinking-body prose prose-invert prose-gruvbox max-w-none text-sm break-words leading-relaxed hidden';

    if (trace) {
        const meta = head.querySelector(`#thinking-meta-${index}`);
        if (meta) meta.textContent = `~${countTokens(trace).toLocaleString()} tok`;
        const preview = head.querySelector(`#thinking-preview-${index}`);
        if (preview) preview.textContent = trace.replace(/\s+/g, ' ').slice(0, 160);
    }

    const expanded = msg.reasoningExpanded === true
        || (msg.reasoningExpanded === undefined && prefs.autoExpand === true);
    if (expanded && trace) {
        // Formatting is deferred until the panel is actually open: parsing a
        // large trace on every render (or every stream delta) is wasted work
        // while it is collapsed.
        body.innerHTML = formatMarkdown(trace);
        body.classList.remove('hidden');
        const chevron = head.querySelector('.thinking-chevron');
        if (chevron) chevron.classList.add('rotate-180');
    }

    head.onclick = () => {
        const willExpand = body.classList.contains('hidden');
        if (willExpand) {
            body.innerHTML = formatMarkdown(msg.reasoning || '');
        }
        body.classList.toggle('hidden', !willExpand);
        msg.reasoningExpanded = willExpand;
        const chevron = head.querySelector('.thinking-chevron');
        if (chevron) chevron.classList.toggle('rotate-180', willExpand);
    };

    panel.appendChild(head);
    panel.appendChild(body);
    return panel;
}

const PROCESSING_SWITCH_MESSAGE = 'Please stop the current generation before switching responses here. Only the turn being generated can be switched while it streams.';

function resolveEndpointName(modelId) {
    if (!modelId || typeof modelId !== 'string') return '';
    const models = Array.isArray(store.allModels) ? store.allModels : [];
    const modelObj = models.find(m => m && (m.id === modelId || m.raw_id === modelId));
    if (modelObj && modelObj.endpoint_name) return String(modelObj.endpoint_name);
    const epMatch = modelId.match(/\(([^)]+)\)$/);
    return epMatch ? epMatch[1] : '';
}

/** Short names, with a #n suffix wherever the same model answered twice. */
function buildVariantLabels(msg, count) {
    const entries = [];
    const totals = new Map();
    for (let k = 0; k < count; k++) {
        const view = getVariantView(msg, k) || {};
        const model = typeof view.model === 'string' ? view.model : '';
        entries.push({ view, model });
        totals.set(model, (totals.get(model) || 0) + 1);
    }

    const seen = new Map();
    return entries.map(({ view, model }) => {
        const n = (seen.get(model) || 0) + 1;
        seen.set(model, n);
        const base = model ? deriveShortName(model) : 'AI Output';
        return { view, model, text: totals.get(model) > 1 ? `${base} #${n}` : base };
    });
}

function slotHasInFlightVariant(msg) {
    const count = getVariantCount(msg);
    for (let k = 0; k < count; k++) {
        if (isVariantInFlight(getVariantVid(msg, k))) return true;
    }
    return false;
}

function selectVariant(msg, index, k) {
    const conv = getActiveConversation();
    if (!conv || conv.messages[index] !== msg) return;
    // The turn being generated is always last, so swapping it cannot strand a
    // tail. Anywhere else the thread must stay put until the request settles.
    if (isConversationProcessing(conv.id) && !slotHasInFlightVariant(msg)) {
        alert(PROCESSING_SWITCH_MESSAGE);
        return;
    }
    if (!switchBranch(conv, index, k)) return;
    saveHistory(conv);
    renderChat(true);
    syncProcessingUI();
    updateTokenCount();
}

function createVariantTab(msg, index, k, isActive, label) {
    const vid = getVariantVid(msg, k);
    const pending = isVariantInFlight(vid);
    const failed = label.view.isError === true;

    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'variant-tab';
    if (isActive) tab.classList.add('variant-tab-active');
    if (failed) tab.classList.add('variant-tab-error');
    if (pending) tab.classList.add('variant-tab-pending');
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false');

    const stateText = pending ? ' (generating)' : (failed ? ' (failed)' : '');
    tab.title = (label.model || 'Unknown model') + stateText;

    const avatar = document.createElement('span');
    avatar.className = 'variant-tab-avatar';
    avatar.appendChild(createModelAvatar(label.model));
    tab.appendChild(avatar);

    const text = document.createElement('span');
    text.className = 'variant-tab-label';
    text.textContent = label.text;
    tab.appendChild(text);

    const epName = resolveEndpointName(label.model);
    if (epName) {
        const ep = document.createElement('span');
        ep.className = 'variant-tab-endpoint';
        ep.textContent = epName;
        ep.title = `Hosted by ${epName}`;
        tab.appendChild(ep);
    }

    if (pending || failed) {
        const status = document.createElement('span');
        status.className = 'variant-tab-status';
        status.innerHTML = pending
            ? '<i data-lucide="loader-2" class="animate-spin"></i>'
            : '<i data-lucide="alert-triangle"></i>';
        tab.appendChild(status);
    }

    tab.onclick = (e) => {
        e.stopPropagation();
        if (!isActive) selectVariant(msg, index, k);
    };
    return tab;
}

function createAddVariantTab(msg) {
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'variant-tab-add';
    add.title = 'Add a response from another model';
    add.setAttribute('aria-label', 'Add a response from another model');
    add.innerHTML = '<i data-lucide="plus"></i>';

    add.onclick = (e) => {
        e.stopPropagation();
        const activeConv = getActiveConversation();
        const currentIndex = activeConv ? activeConv.messages.indexOf(msg) : -1;
        if (!activeConv || currentIndex < 0) return;
        if (!canRunAtSlot(activeConv.id, currentIndex)) {
            alert(getActiveRunCount() >= MAX_CONCURRENT_RUNS
                ? `Maximum of ${MAX_CONCURRENT_RUNS} concurrent generations reached. Please stop or wait for one to finish.`
                : 'Please stop the current generation on the active turn before adding a response to a different turn.');
            return;
        }
        if (getVariantCount(msg) >= MAX_VARIANTS) {
            alert(`This turn already has the maximum of ${MAX_VARIANTS} responses.`);
            return;
        }
        openModelModal('addVariant', {
            selectedId: msg.model || '',
            onSelect: (modelId) => {
                // Resolved at pick time, since a re-render may have run meanwhile.
                const conv = getActiveConversation();
                const slotIndex = conv ? conv.messages.indexOf(msg) : -1;
                if (slotIndex < 0) return;
                addModelResponse(slotIndex, modelId).catch(err => console.error('Failed to add a response', err));
            }
        });
    };
    return add;
}

/** Replaces the model name in assistant headers: one tab per sibling response. */
function createVariantTabs(msg, index) {
    const count = getVariantCount(msg);
    const active = getActiveVariantIndex(msg);
    const labels = buildVariantLabels(msg, count);

    const strip = document.createElement('div');
    strip.className = 'variant-tabs scrollbar-hide';
    if (count > 1) strip.classList.add('variant-tabs-multi');
    strip.setAttribute('role', 'tablist');
    strip.setAttribute('aria-label', 'Model responses');

    labels.forEach((label, k) => {
        strip.appendChild(createVariantTab(msg, index, k, k === active, label));
    });
    strip.appendChild(createAddVariantTab(msg));
    return strip;
}

/**
 * Speed strip at the bottom of a reply. Returns null whenever no rate could be
 * measured, so older turns and failed replies render exactly as they did before
 * timing existed. Styled from existing utilities only, and deliberately free of
 * data-lucide icons: renderChat runs createIcons once, and a footer repainted
 * mid-stream would never pick up a new one.
 */
function createTimingFooter(msg, index) {
    const stats = sanitizeStats(msg && msg.timing);
    if (!stats) {
        const vid = getVariantVid(msg, getActiveVariantIndex(msg));
        if (!isVariantInFlight(vid)) return null;
        const row = document.createElement('div');
        row.id = `msg-timing-${index}`;
        row.className = 'hidden mt-1 flex items-center gap-2 text-[11px] font-mono text-gb-fgDark';
        const text = document.createElement('span');
        text.className = 'timing-text truncate';
        row.appendChild(text);
        return row;
    }

    const label = timingLabel(stats);
    if (!label) return null;

    const detail = timingDetail(stats);

    const row = document.createElement('div');
    row.id = `msg-timing-${index}`;
    row.className = 'mt-1 flex items-center gap-2 text-[11px] font-mono text-gb-fgDark';
    row.title = detail;

    const text = document.createElement('span');
    text.className = 'timing-text truncate';
    text.textContent = label;
    text.title = detail;
    row.appendChild(text);
    return row;
}

export function createMessageElement(msg, index) {
    const isUser = msg.role === 'user';
    const isError = msg.isError === true;

    // Lifts inline <think> blocks out of threads saved before traces existed.
    if (!isUser && !isError) migrateLegacyThinking(msg);

    const div = document.createElement('div');
    div.id = `msg-wrap-${index}`;
    div.dataset.role = isUser ? 'user' : 'assistant';
    div.className = `flex w-full ${isUser ? 'justify-end' : 'justify-start'} mb-6 animate-fade-in-up`;

    let bgClass = isUser ? 'bg-gb-bgLight1 border-gb-bgLight3' : 'bg-gb-bg border-gb-bgLight2';
    if (isError) bgClass = 'bg-[#321c1a] border-gb-redAccent';

    const inner = document.createElement('div');
    // `group relative` anchors the sticky action pill and drives its hover reveal.
    inner.className = `group relative max-w-5xl w-full flex flex-col gap-3 p-5 rounded-lg border shadow-sm ${bgClass} transition-all duration-300 hover:shadow-md`;

    const header = document.createElement('div');
    header.className = 'flex justify-between items-center border-b pb-3 mb-1 border-gb-bgLight2 text-sm font-bold uppercase tracking-wide text-gb-fgMedium';

    const roleDiv = document.createElement('div');
    roleDiv.className = 'flex items-center gap-2 min-w-0 flex-1';
    // Failed replies that belong to a turn keep their tabs, so another model
    // can be tried or picked. Standalone legacy errors keep the red header.
    const showTabs = !isUser && (!isError || hasVariantArray(msg));
    if (isUser) {
        roleDiv.innerHTML = '<i data-lucide="user" class="w-5 h-5 text-gb-blueAccent"></i> <span>User Request</span>';
    } else if (showTabs) {
        roleDiv.appendChild(createVariantTabs(msg, index));
    } else {
        roleDiv.innerHTML = '<i data-lucide="alert-triangle" class="w-5 h-5 text-gb-redAccent"></i> <span class="text-gb-redAccent">Error</span>';
    }
    header.appendChild(roleDiv);

    const content = document.createElement('div');
    content.id = `msg-content-${index}`;
    // Streams paint only when this matches their vid, so a response running
    // behind another tab never overwrites what is on screen.
    if (!isUser) content.dataset.vid = getVariantVid(msg, getActiveVariantIndex(msg));

    // The old transient badge is gone; createThinkingPanel below serves both
    // the live stream and the persisted trace.

    if (isError) {
        content.className = 'whitespace-pre-wrap font-mono text-sm text-gb-fgLight break-words leading-relaxed';
        content.textContent = msg.content;
    } else if (isUser) {
        const parsed = parseCombineCopyPrompt(msg.content);
        if (parsed.isStructured) {
            renderStructuredUserMessage(content, parsed, index);
        } else {
            renderPlainUserMessage(content, msg);
        }
    } else {
        renderAssistantMessage(content, msg, index);
    }

    inner.appendChild(createActionBar(msg, index, isUser, isError, content));
    inner.appendChild(header);
    if (!isUser && !isError) {
        inner.appendChild(createThinkingPanel(msg, index));
    }
    inner.appendChild(content);

    // Last child, so the rate sits under the reply it describes.
    if (!isUser && !isError) {
        const timingRow = createTimingFooter(msg, index);
        if (timingRow) inner.appendChild(timingRow);
    }

    div.appendChild(inner);
    return div;
}
