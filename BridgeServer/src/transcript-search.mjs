/**
 * TranscriptSearchIndex — Zero-dependency full-text search over parsed Antigravity
 * conversation transcripts. Uses mtime+stepCount-keyed in-memory caches backed by
 * BrainScanner so CJK 1–2 char substrings, English terms, and multi-word AND queries
 * return exact UTF-16 highlight ranges in single-digit milliseconds.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeAssistantLeakedTail } from './brain-scanner.mjs';
import { stripInlineAttachmentMarkdown } from './inline-attachments.mjs';

const SAFE_CONV_RE = /^[0-9a-zA-Z_-]{6,64}$/;
const MAX_QUERY_LENGTH = 160;
const MAX_TERMS = 8;
const MAX_GLOBAL_CONVERSATIONS = 80;
const MAX_SINGLE_CONV_HITS = 200;

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeSliceStart(str, idx) {
  if (idx <= 0) return 0;
  if (idx >= str.length) return str.length;
  return isLowSurrogate(str.charCodeAt(idx)) ? idx + 1 : idx;
}

function safeSliceEnd(str, idx) {
  if (idx <= 0) return 0;
  if (idx >= str.length) return str.length;
  return isHighSurrogate(str.charCodeAt(idx - 1)) ? idx - 1 : idx;
}

export function tokenizeSearchQuery(rawQuery) {
  const trimmed = String(rawQuery || '').trim().slice(0, MAX_QUERY_LENGTH);
  if (!trimmed) return [];
  const seen = new Set();
  const terms = [];
  for (const part of trimmed.toLowerCase().split(/\s+/)) {
    if (!part || seen.has(part)) continue;
    seen.add(part);
    terms.push(part);
    if (terms.length >= MAX_TERMS) break;
  }
  return terms;
}

export function normalizeSearchableText(rawText, role = 'assistant') {
  let text = String(rawText || '');
  if (!text) return '';
  if (role === 'assistant' && text.includes('<SYSTEM_MESSAGE>')) {
    text = sanitizeAssistantLeakedTail(text).displayContent;
  }
  if (!text) return '';
  if (text.includes('://')) {
    text = stripInlineAttachmentMarkdown(text);
  }
  // Strip noisy Markdown syntax markers while preserving code identifiers, paths, and symbols.
  if (text.includes('```')) text = text.replace(/```[a-zA-Z0-9_-]*\s*/g, ' ');
  if (text.includes('#')) text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  if (text.includes('>')) text = text.replace(/^\s*>\s?/gm, '');
  if (text.includes('-') || text.includes('*') || text.includes('+')) text = text.replace(/^\s*[-*+]\s+/gm, '· ');
  if (text.includes('**')) text = text.replace(/\*\*(.+?)\*\*/gs, '$1');
  if (text.includes('__')) text = text.replace(/__(.+?)__/gs, '$1');
  if (text.includes('`')) text = text.replace(/`([^`\n]+)`/g, '$1');
  // Collapse whitespace while preserving readable CJK & code tokens.
  return text.replace(/\s+/g, ' ').trim();
}

export function findUTF16MatchRanges(text, terms) {
  if (!text || !Array.isArray(terms) || terms.length === 0) return [];
  const lower = text.toLowerCase();
  const rawRanges = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    while (from <= lower.length - term.length) {
      const idx = lower.indexOf(term, from);
      if (idx === -1) break;
      rawRanges.push({ location: idx, length: term.length });
      from = idx + term.length;
      if (rawRanges.length >= 64) break;
    }
  }
  if (rawRanges.length === 0) return [];
  rawRanges.sort((a, b) => a.location - b.location || b.length - a.length);
  const merged = [rawRanges[0]];
  for (let i = 1; i < rawRanges.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = rawRanges[i];
    const prevEnd = prev.location + prev.length;
    const curEnd = cur.location + cur.length;
    if (cur.location <= prevEnd) {
      prev.length = Math.max(prevEnd, curEnd) - prev.location;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

export function extractSnippetWithRanges(plainText, terms, { maxChars = 124, leadingContext = 32 } = {}) {
  if (!plainText || !terms.length) {
    return { snippet: String(plainText || '').slice(0, maxChars), matchRanges: [] };
  }
  const lower = plainText.toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }
  if (firstIdx === -1) {
    const clipped = plainText.length > maxChars
      ? `${plainText.slice(0, safeSliceEnd(plainText, maxChars)).trimEnd()}…`
      : plainText;
    return { snippet: clipped, matchRanges: [] };
  }

  let start = Math.max(0, firstIdx - leadingContext);
  start = safeSliceStart(plainText, start);
  let end = Math.min(plainText.length, start + maxChars);
  end = safeSliceEnd(plainText, end);

  // If the end hit the tail of the string, pull start earlier so we show full context.
  if (end === plainText.length && end - start < maxChars && start > 0) {
    start = safeSliceStart(plainText, Math.max(0, end - maxChars));
  }

  // Nudge start/end to avoid cutting ASCII words mid-token when nearby whitespace exists.
  if (start > 0 && /[a-zA-Z0-9_]/.test(plainText[start]) && /[a-zA-Z0-9_]/.test(plainText[start - 1])) {
    const nextSpace = plainText.indexOf(' ', start);
    if (nextSpace !== -1 && nextSpace < firstIdx && nextSpace - start <= 14) {
      start = nextSpace + 1;
    }
  }
  if (end < plainText.length && /[a-zA-Z0-9_]/.test(plainText[end - 1]) && /[a-zA-Z0-9_]/.test(plainText[end])) {
    const prevSpace = plainText.lastIndexOf(' ', end);
    if (prevSpace > firstIdx + 8 && end - prevSpace <= 14) {
      end = prevSpace;
    }
  }

  const core = plainText.slice(start, end).trim();
  const prefix = start > 0 ? '…' : '';
  const suffix = end < plainText.length ? '…' : '';
  const snippet = `${prefix}${core}${suffix}`;
  const matchRanges = findUTF16MatchRanges(snippet, terms);
  return { snippet, matchRanges };
}

function matchesAllTerms(lowerText, terms) {
  for (const term of terms) {
    if (!lowerText.includes(term)) return false;
  }
  return true;
}

export class TranscriptSearchIndex {
  constructor(brainScanner) {
    this.brainScanner = brainScanner;
    this.docCache = new Map();
  }

  invalidateConversation(convId) {
    if (convId) this.docCache.delete(convId);
  }

  #findConvDir(convId) {
    if (this.brainScanner.isConversationDeletedOrKilled?.(convId)) {
      this.docCache.delete(convId);
      return null;
    }
    for (const appData of this.brainScanner.discoverAppDataDirs()) {
      const convDir = join(appData, 'brain', convId);
      if (existsSync(convDir)) return convDir;
    }
    return null;
  }

  #buildDocFromItem(item) {
    if (!item || (item.role !== 'user' && item.role !== 'assistant')) return null;
    const plainText = normalizeSearchableText(item.content, item.role);
    if (!plainText) return null;
    return {
      itemId: String(item.id || `step-${item.stepIndex ?? 0}`),
      stepIndex: typeof item.stepIndex === 'number' ? item.stepIndex : 0,
      role: item.role,
      isTurnFinal: item.role === 'user' ? true : Boolean(item.isTurnFinal),
      createdAt: item.createdAt || '',
      timestampMs: item.createdAt ? (Date.parse(item.createdAt) || 0) : 0,
      plainText,
      lowerText: plainText.toLowerCase(),
    };
  }

  #getConversationDocs(convId, knownConvDir = null) {
    const convDir = knownConvDir || this.#findConvDir(convId);
    if (!convDir) return [];
    const parsed = this.brainScanner.parseTranscript(convDir);
    if (!parsed || !Array.isArray(parsed.items)) return [];

    const items = parsed.items;
    const cacheKey = `${convDir}|${parsed.mtimeMs || 0}|${parsed.stepCount || 0}|${items.length}`;
    const cached = this.docCache.get(convId);
    if (cached && cached.key === cacheKey) {
      return cached.docs;
    }

    // Incremental doc update: when only the tail of `items` grew or updated in place,
    // keep all normalized docs for `items[0 .. prevLen - 2]` and only re-normalize the tail!
    let docs;
    let startIdx = 0;
    if (
      cached &&
      cached.convDir === convDir &&
      cached.sourceLen >= 1 &&
      items.length >= cached.sourceLen &&
      items[0]?.id === cached.firstId &&
      (cached.sourceLen < 2 ||
        (items[cached.sourceLen - 2]?.id === cached.penultimateId &&
          items[cached.sourceLen - 2]?.content === cached.penultimateContent))
    ) {
      docs = cached.docs.slice(0, cached.prefixDocCount);
      startIdx = cached.sourceLen - 1;
    } else {
      docs = [];
    }

    let prefixDocCount = docs.length;
    const lastIdx = items.length - 1;
    for (let i = startIdx; i < items.length; i += 1) {
      if (i === lastIdx) {
        prefixDocCount = docs.length;
      }
      const doc = this.#buildDocFromItem(items[i]);
      if (doc) docs.push(doc);
    }

    this.docCache.set(convId, {
      key: cacheKey,
      convDir,
      sourceLen: items.length,
      firstId: items[0]?.id ?? null,
      penultimateId: items.length >= 2 ? (items[items.length - 2]?.id ?? null) : null,
      penultimateContent: items.length >= 2 ? (items[items.length - 2]?.content ?? '') : '',
      prefixDocCount,
      docs,
    });
    return docs;
  }

  #matchDocs(docs, terms, { limit = 50, prioritizeFinal = false } = {}) {
    const hits = [];
    if (terms.length === 1) {
      const term0 = terms[0];
      for (let i = docs.length - 1; i >= 0; i -= 1) {
        const doc = docs[i];
        if (doc.lowerText.includes(term0)) hits.push(doc);
      }
    } else {
      for (let i = docs.length - 1; i >= 0; i -= 1) {
        const doc = docs[i];
        if (matchesAllTerms(doc.lowerText, terms)) hits.push(doc);
      }
    }
    const totalMatches = hits.length;
    if (totalMatches === 0) return { totalMatches: 0, hits: [], latestMatchMs: 0 };

    const latestMatchMs = hits[0].timestampMs || 0;
    let selected = hits;
    if (prioritizeFinal && hits.length > limit) {
      const primary = hits.filter((h) => h.isTurnFinal);
      const secondary = hits.filter((h) => !h.isTurnFinal);
      selected = [...primary, ...secondary].slice(0, limit);
    } else if (hits.length > limit) {
      selected = hits.slice(0, limit);
    }

    return {
      totalMatches,
      latestMatchMs,
      hits: selected.map((doc) => {
        const { snippet, matchRanges } = extractSnippetWithRanges(doc.plainText, terms);
        return {
          itemId: doc.itemId,
          stepIndex: doc.stepIndex,
          role: doc.role,
          isTurnFinal: doc.isTurnFinal,
          createdAt: doc.createdAt,
          snippet,
          matchRanges,
        };
      }),
    };
  }

  async searchConversation({ conversationId, query, limit = 100 }) {
    const convId = String(conversationId || '');
    if (!SAFE_CONV_RE.test(convId)) {
      return { error: '无效的会话 ID', statusCode: 400 };
    }
    const trimmed = String(query || '').trim().slice(0, MAX_QUERY_LENGTH);
    const terms = tokenizeSearchQuery(trimmed);
    if (terms.length === 0) {
      return { query: '', conversationId: convId, terms: [], totalHits: 0, hits: [] };
    }
    const convDir = this.#findConvDir(convId);
    if (!convDir) {
      return { error: '未找到该会话', statusCode: 404 };
    }
    const clampedLimit = Math.max(1, Math.min(MAX_SINGLE_CONV_HITS, Math.floor(Number(limit) || 100)));
    const docs = this.#getConversationDocs(convId);
    const matched = this.#matchDocs(docs, terms, { limit: clampedLimit, prioritizeFinal: false });
    return {
      query: trimmed,
      conversationId: convId,
      terms,
      totalHits: matched.totalMatches,
      hits: matched.hits,
    };
  }

  async searchAll({ query, scope = 'all', limit = 40, hitsPerConversation = 3 } = {}) {
    const trimmed = String(query || '').trim().slice(0, MAX_QUERY_LENGTH);
    const terms = tokenizeSearchQuery(trimmed);
    const normalizedScope = scope === 'active' || scope === 'archived' ? scope : 'all';
    if (terms.length === 0) {
      return {
        query: '',
        scope: normalizedScope,
        terms: [],
        totalConversations: 0,
        totalHits: 0,
        results: [],
      };
    }

    const clampedConvLimit = Math.max(1, Math.min(MAX_GLOBAL_CONVERSATIONS, Math.floor(Number(limit) || 40)));
    const clampedHitsPerConv = Math.max(1, Math.min(10, Math.floor(Number(hitsPerConversation) || 3)));
    const scan = await this.brainScanner.scanAll({
      includeMetadata: false,
      includeKnownProjects: false,
      includeArtifacts: false,
      includeStepsDb: false,
    });

    const candidates = [];
    const seenIds = new Set();
    if (normalizedScope === 'all' || normalizedScope === 'active') {
      for (const ws of scan.workspaces || []) {
        for (const conv of ws.conversations || []) {
          if (seenIds.has(conv.id)) continue;
          seenIds.add(conv.id);
          candidates.push({ ...conv, archived: Boolean(conv.archived) });
        }
      }
    }
    if (normalizedScope === 'all' || normalizedScope === 'archived') {
      for (const conv of scan.archivedConversations || []) {
        if (seenIds.has(conv.id)) continue;
        seenIds.add(conv.id);
        candidates.push({ ...conv, archived: true });
      }
    }

    const results = [];
    let totalHits = 0;

    for (const conv of candidates) {
      const title = String(conv.title || '');
      const workspaceName = String(conv.workspaceName || '');
      const flagNote = String(conv.flagNote || '');
      const metaCombined = `${title} ${workspaceName} ${flagNote}`.toLowerCase();
      const titleMatches = matchesAllTerms(metaCombined, terms);
      const titleMatchRanges = findUTF16MatchRanges(title, terms);

      const knownDir = this.brainScanner.convDirById?.get(conv.id) || null;
      const docs = this.#getConversationDocs(conv.id, knownDir);
      const matched = this.#matchDocs(docs, terms, {
        limit: clampedHitsPerConv,
        prioritizeFinal: true,
      });

      if (matched.totalMatches === 0 && !titleMatches) continue;
      totalHits += matched.totalMatches;

      results.push({
        conversationId: conv.id,
        title,
        workspaceName,
        archived: Boolean(conv.archived),
        isPinned: Boolean(conv.isPinned),
        isFlagged: Boolean(conv.isFlagged),
        flagNote: flagNote || null,
        updatedMs: conv.updatedMs || 0,
        latestMatchMs: matched.latestMatchMs || conv.updatedMs || 0,
        totalMatches: matched.totalMatches,
        titleMatchRanges,
        hits: matched.hits,
      });
    }

    // Prune stale cache entries for deleted conversations.
    if (this.docCache.size > candidates.length + 64) {
      for (const cachedId of this.docCache.keys()) {
        if (!seenIds.has(cachedId)) this.docCache.delete(cachedId);
      }
    }

    results.sort((a, b) => {
      // Active conversations slightly ahead when match timestamps tie; newest match wins.
      if (b.latestMatchMs !== a.latestMatchMs) return b.latestMatchMs - a.latestMatchMs;
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      if (b.totalMatches !== a.totalMatches) return b.totalMatches - a.totalMatches;
      return b.updatedMs - a.updatedMs;
    });

    return {
      query: trimmed,
      scope: normalizedScope,
      terms,
      totalConversations: results.length,
      totalHits,
      results: results.slice(0, clampedConvLimit),
    };
  }
}
