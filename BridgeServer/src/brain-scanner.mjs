/**
 * BrainScanner — Discovers conversations, reads official `conversation_summaries.db`
 * (read-only) & `annotations/*.pbtxt` for Desktop-renamed titles and pinned status,
 * parses untruncated transcripts, active model/thinking settings, and interactive
 * questions/permission waits, resolves workspace grouping, and nests subagents.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve as resolvePath, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readImageDimensions } from './image-dimensions.mjs';
import { stripInlineAttachmentMarkdown } from './inline-attachments.mjs';
import {
  isInternalOrchestratorWorkerModel,
  isOrchestratorExecutorModel,
  lookupModelInfo,
  resolveOrchestratorModelInfo,
} from './model-catalog.mjs';
import { computeResourceId, isBlockedSecretPath } from './resource-resolver.mjs';
import { safeTruncate } from './unicode-safe.mjs';
import { DesktopProjects, findWorkspaceDirectory, isLazyHomeDirectory, workspacePathMetadata } from './workspace-paths.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CONV_RE = /^[0-9a-zA-Z_-]{6,64}$/;
const ARTIFACT_EXTS = new Set(['.md', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.txt', '.json']);
const LEAK_NOTICE = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.';
const LEAK_METADATA_RE = /^\[Message\]\s+timestamp=\S+\s+sender=[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/task-\d+\b/;
export const LEAKED_ASSISTANT_PREVIEW_FALLBACK = '打开查看异常回复';

export function sanitizeAssistantLeakedTail(text) {
  if (!text.includes('<SYSTEM_MESSAGE>')) return { displayContent: text, leakedTail: null };

  // Keep the separators so the tail can be sliced out of the original string verbatim.
  const parts = text.split(/(\r?\n)/);
  let offset = 0;
  let fence = null;
  let tailStart = null;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const lineStart = offset;
    offset += line.length + (parts[i + 1]?.length ?? 0);
    if (tailStart !== null) {
      // Once the unfenced 5-line protocol header has matched, lines inside the leaked
      // `<SYSTEM_MESSAGE>` payload are raw command logs (which may contain truncated,
      // unclosed Markdown code fences) and must not mask the closing protocol tag.
      if (line === '</SYSTEM_MESSAGE>' || line === '</SYSTEM_MESSAGE>model') {
        return { displayContent: text.slice(0, tailStart).trimEnd(), leakedTail: text.slice(tailStart) };
      }
      continue;
    }
    if (/^(?: {4}| {0,3}[\t>])/.test(line)) continue;

    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      const rest = line.slice(line.indexOf(marker) + marker.length);
      if (fence) {
        if (marker[0] === fence[0] && marker.length >= fence.length && !/[^ \t]/.test(rest)) fence = null;
      } else if (marker[0] === '~' || !rest.includes('`')) {
        fence = marker;
      }
      continue;
    }
    if (fence) continue;

    if (line === 'user' && parts[i + 2] === LEAK_NOTICE && parts[i + 4] === '' &&
        parts[i + 6] === '<SYSTEM_MESSAGE>' && LEAK_METADATA_RE.test(parts[i + 8] ?? '')) {
      tailStart = lineStart;
    }
  }
  return { displayContent: text, leakedTail: null };
}

export function normalizeSilentTokens(tokens) {
  if (!Array.isArray(tokens)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of tokens) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(lower);
  }
  return out;
}

export function normalizeSilentPromptMarkers(markers) {
  if (!Array.isArray(markers)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of markers) {
    const clean = String(raw || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function isSilentReplyText(text, silentReplyTokens = []) {
  if (typeof text !== 'string' || !text) return false;
  const normalized = normalizeSilentTokens(silentReplyTokens);
  if (normalized.length === 0) return false;
  const { displayContent } = sanitizeAssistantLeakedTail(text);
  let s = displayContent.replace(/[\u200B-\u200F\u2060\uFEFF]/g, '').trim();
  if (!s) return false;
  // Unwrap optional matched formatting delimiters around a standalone configured silent token
  // (e.g. `TOKEN`, **TOKEN**, [TOKEN], "TOKEN"), never matching prose.
  let prev;
  do {
    prev = s;
    if (s.startsWith('```') && s.endsWith('```') && s.length >= 6) {
      s = s.slice(3, -3).trim();
    } else if (
      (s.startsWith('**') && s.endsWith('**') && s.length >= 4) ||
      (s.startsWith('__') && s.endsWith('__') && s.length >= 4)
    ) {
      s = s.slice(2, -2).trim();
    } else if (
      (s.startsWith('`') && s.endsWith('`') && s.length >= 2) ||
      (s.startsWith('*') && s.endsWith('*') && s.length >= 2) ||
      (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
      (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
      (s.startsWith('[') && s.endsWith(']') && s.length >= 2) ||
      (s.startsWith('(') && s.endsWith(')') && s.length >= 2)
    ) {
      s = s.slice(1, -1).trim();
    }
  } while (s !== prev);
  return normalized.includes(s.toLowerCase());
}

function replyDigest(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function assistantReplySignature(stepIdx, content, attachmentCount) {
  return `${stepIdx}:${content.length}:${attachmentCount}:${replyDigest(content)}`;
}

const EXPLICIT_CANCEL_ERROR_RE =
  /(?:stream was interrupted|user_canceled|user cancelled|canceled by user|cancelled by user|stopped by user|aborted by user|用户已取消|已中止)/i;
const TRANSIENT_RETRY_ERROR_RE = /^API error\s*\(attempt\s+\d+\)/i;
const INTERNAL_UNRESOLVED_MODEL_KEY_RE = /^(?:models\/)?(?:MODEL_PLACEHOLDER_|MODEL_ALIAS_)/i;
const RAW_ORCHESTRATOR_WORKER_NAME_RE = /(?:^|[-_])worker(?:[-_]|$)/i;

function readProtoVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  let bytesRead = 0;
  while (pos < buf.length && bytesRead < 10) {
    const byte = buf[pos++];
    bytesRead += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      const numVal = result <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(result) : Number.MAX_SAFE_INTEGER;
      return [numVal, pos];
    }
    shift += 7n;
  }
  return [null, buf.length];
}

function readProtoFieldsChecked(buf) {
  const fields = [];
  if (!buf || buf.length === 0) return { fields, complete: true };
  let pos = 0;
  while (pos < buf.length) {
    const [tag, afterTag] = readProtoVarint(buf, pos);
    if (tag === null || tag === 0) return { fields, complete: false };
    const fieldNumber = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (fieldNumber <= 0) return { fields, complete: false };
    pos = afterTag;
    if (wireType === 0) {
      const [val, next] = readProtoVarint(buf, pos);
      if (val === null) return { fields, complete: false };
      fields.push({ fieldNumber, wireType, value: val });
      pos = next;
    } else if (wireType === 2) {
      const [len, next] = readProtoVarint(buf, pos);
      if (len === null || len < 0 || next + len > buf.length) return { fields, complete: false };
      fields.push({ fieldNumber, wireType, value: buf.subarray(next, next + len) });
      pos = next + len;
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) return { fields, complete: false };
      pos += 8;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) return { fields, complete: false };
      pos += 4;
    } else {
      return { fields, complete: false };
    }
  }
  return { fields, complete: pos === buf.length };
}

function readProtoFields(buf) {
  return readProtoFieldsChecked(buf).fields;
}

function extractTimestampFromMetadataBytes(metaBuf) {
  for (const field of readProtoFields(metaBuf)) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      let secs = null;
      let nanos = 0;
      for (const tsField of readProtoFields(field.value)) {
        if (tsField.fieldNumber === 1 && tsField.wireType === 0) secs = tsField.value;
        else if (tsField.fieldNumber === 2 && tsField.wireType === 0) nanos = tsField.value;
      }
      if (secs !== null && secs > 1_000_000_000) {
        const ms = secs * 1000 + Math.floor(Math.max(0, nanos) / 1_000_000);
        return new Date(ms).toISOString();
      }
    }
  }
  return null;
}

function extractTailErrorDetailsFromRow(row) {
  if (!row || typeof row.idx !== 'number') return null;
  let createdAt = null;
  let shortMsg = '';
  let fullMsg = '';
  let detailMsg = '';

  if (row.step_payload) {
    try {
      const payloadBuf = Buffer.from(row.step_payload);
      for (const top of readProtoFields(payloadBuf)) {
        if (top.fieldNumber === 5 && top.wireType === 2 && !createdAt) {
          createdAt = extractTimestampFromMetadataBytes(top.value);
        } else if (top.fieldNumber === 24 && top.wireType === 2) {
          for (const errContainer of readProtoFields(top.value)) {
            if (errContainer.fieldNumber === 3 && errContainer.wireType === 2) {
              for (const errField of readProtoFields(errContainer.value)) {
                if (errField.wireType !== 2) continue;
                const txt = errField.value.toString('utf8').trim();
                if (!txt) continue;
                if (errField.fieldNumber === 1 && !shortMsg) shortMsg = txt;
                else if (errField.fieldNumber === 2 && !fullMsg) fullMsg = txt;
                else if (errField.fieldNumber === 9 && !detailMsg) detailMsg = txt;
              }
            }
          }
        }
      }
    } catch {
      // Ignore malformed protobuf bytes in tail row
    }
  }

  if (!createdAt && row.metadata) {
    try {
      createdAt = extractTimestampFromMetadataBytes(Buffer.from(row.metadata));
    } catch {
      // Ignore malformed metadata bytes
    }
  }

  let fallbackDetails = '';
  if (!shortMsg && !fullMsg && !detailMsg && row.error_details) {
    try {
      const raw = Buffer.from(row.error_details).toString('utf8').trim();
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        fallbackDetails = String(parsed?.error?.message || parsed?.message || '').trim();
      } else {
        const readable = raw.match(/[\x20-\x7e\u00a0-\uffff]{6,}/)?.[0] || '';
        fallbackDetails = readable.trim();
      }
    } catch {
      // Ignore malformed error_details
    }
  }

  const allErrorTexts = [shortMsg, fullMsg, detailMsg, fallbackDetails].filter(Boolean);
  const combinedErrorText = allErrorTexts.join('\n');
  const text = allErrorTexts[0] || '执行过程中出现错误';
  return {
    stepIdx: row.idx,
    status: row.status,
    text,
    createdAt,
    isExplicitCancel: EXPLICIT_CANCEL_ERROR_RE.test(combinedErrorText),
    isRetryAttempt: allErrorTexts.some((t) => TRANSIENT_RETRY_ERROR_RE.test(t)),
    fromSqliteTail: true,
  };
}

function extractExecutorMetadataFromRow(row) {
  if (!row?.data) return null;
  try {
    const buf = Buffer.from(row.data);
    const topRes = readProtoFieldsChecked(buf);
    if (!topRes.complete) return null;
    let lastStepIdx = null;
    let modelEnum = null;
    let plannerModelName = null;
    let hasPlanExecute = false;
    let executionModelEnum = null;
    let sawPlannerConfig = false;
    for (const top of topRes.fields) {
      if (top.fieldNumber === 3 && top.wireType === 0) {
        lastStepIdx = top.value;
      } else if (top.fieldNumber === 10 && top.wireType === 2) {
        const ccRes = readProtoFieldsChecked(top.value);
        if (!ccRes.complete) return null;
        for (const cc of ccRes.fields) {
          if (cc.fieldNumber === 1 && cc.wireType === 2) {
            const pcRes = readProtoFieldsChecked(cc.value);
            if (!pcRes.complete) return null;
            sawPlannerConfig = true;
            for (const pc of pcRes.fields) {
              if (pc.fieldNumber === 1 && pc.wireType === 0) {
                modelEnum = pc.value;
              } else if (pc.fieldNumber === 28 && pc.wireType === 2) {
                const modelStr = pc.value.toString('utf8').trim();
                if (modelStr) plannerModelName = modelStr;
              } else if (pc.fieldNumber === 60 && pc.wireType === 2) {
                const peRes = readProtoFieldsChecked(pc.value);
                if (!peRes.complete) return null;
                hasPlanExecute = true;
                for (const pe of peRes.fields) {
                  if (pe.fieldNumber === 1 && pe.wireType === 0) {
                    executionModelEnum = pe.value;
                  }
                }
              }
            }
          }
        }
      }
    }
    if (!sawPlannerConfig) return null;
    if (lastStepIdx === null && !plannerModelName && !hasPlanExecute) return null;
    const isEnumExecutionWorker = Boolean(
      hasPlanExecute &&
      modelEnum !== null &&
      executionModelEnum !== null &&
      modelEnum === executionModelEnum
    );
    return {
      lastStepIdx: lastStepIdx === null ? 0 : lastStepIdx,
      modelEnum,
      plannerModelName,
      hasPlanExecute,
      executionModelEnum,
      isEnumExecutionWorker,
    };
  } catch {
    return null;
  }
}

/**
 * Strip comments, quoted strings, and nested `{ ... }` message blocks from proto
 * text format so top-level boolean checks (`pinned`, `archived`, `plan_execute`)
 * cannot be spoofed by title text, comments, or nested fields.
 */
function stripPbtxtTopLevelNoise(txt) {
  const src = String(txt || '');
  let out = '';
  let i = 0;
  let nestDepth = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      if (nestDepth === 0) out += '""';
      continue;
    }
    if (ch === '{' || ch === '<') {
      nestDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}' || ch === '>') {
      if (nestDepth > 0) nestDepth -= 1;
      i += 1;
      continue;
    }
    if (nestDepth === 0) out += ch;
    i += 1;
  }
  return out;
}

function extractStepErrorText(step) {
  for (const candidate of [step?.error, step?.content]) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed) return trimmed;
    }
  }
  return '执行过程中出现错误';
}

function errorReplySignature(stepIdx, errText) {
  return `${stepIdx}:err:${errText.length}:${replyDigest(errText)}`;
}

function extractSettingsChanges(raw) {
  if (!raw || typeof raw !== 'string' || !raw.includes('<')) return { modelName: null };
  let modelName = null;
  const re = /<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/gi;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const block = m[1];
    // Preserve decimal model versions (e.g. `Claude Opus 5.5 (High)`, `Gemini 3.8 Flash (High)`)
    // by stopping only at a sentence terminator (`\. ` / `\.\n` / end-of-line) instead of the first dot.
    const modelMatch = /setting\s+`Model Selection`\s+from\s+[\s\S]*?\s+to\s+([^\n]+?)\.(?=\s|$)/i.exec(block);
    if (modelMatch && modelMatch[1]) {
      modelName = modelMatch[1].trim();
    }
  }
  return { modelName };
}

function stripUserWrapper(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  const body = reqMatch
    ? reqMatch[1]
    : raw
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
        .replace(/The user has uploaded \d+ attachment\(s\)[\s\S]*$/gi, '');
  return body
    .replace(/\n+The user has uploaded \d+ attachment\(s\) — inspect them directly with read_file:\n-[\s\S]*$/, '')
    .replace(/\n*\[Workspace:\s*[^\]]+\]/g, '')
    .replace(/\n*\[SESSION_MODE:\s*[^\n]+/g, '')
    .trimEnd()
    .replace(/(?:\n+\[附件:\s*[^\]]+\]\(file:\/\/[^)]+\))+$/g, '')
    .trim();
}

function inferAttachmentKind(mimeOrName = '') {
  const s = String(mimeOrName || '').toLowerCase();
  if (s.startsWith('image/') || /\.(png|jpe?g|webp|gif|heic|svg)$/.test(s)) return 'image';
  if (s.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/.test(s)) return 'video';
  if (s.startsWith('audio/') || /\.(m4a|mp3|wav|aac|ogg)$/.test(s)) return 'audio';
  return 'file';
}

function mimeFromImageExt(fileName = '') {
  const ext = extname(String(fileName || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.heic') return 'image/heic';
  return 'image/png';
}

function extractAssistantInlineImages(rawContent, convDir, stepMedia = null) {
  const source = String(rawContent || '');
  if ((!Array.isArray(stepMedia) || stepMedia.length === 0) && !source.includes('![')) {
    const cleaned = source.includes('\n\n\n')
      ? source.replace(/\n{3,}/g, '\n\n').trim()
      : source.trim();
    return {
      cleanedContent: cleaned,
      legacyContent: null,
      attachments: [],
    };
  }
  const found = new Map();
  const resolvedConvDir = resolvePath(convDir);
  const allowedPrefix = resolvedConvDir + sep;
  let realConvDir;
  let realConvPrefix;
  let resolvableDirs;

  const ensureRealDirs = () => {
    if (!realConvDir) {
      realConvDir = realpathSync(resolvedConvDir);
      realConvPrefix = realConvDir + sep;
      resolvableDirs = [
        join(realConvDir, '.user_uploaded'),
        join(realConvDir, 'uploads'),
        realConvDir,
        join(realConvDir, 'scratch'),
      ];
    }
  };

  const registerPath = (cleanTarget, altText) => {
    if (!cleanTarget.startsWith('/')) return null;
    const resolved = resolvePath(cleanTarget);
    if (!resolved.startsWith(allowedPrefix)) return null;
    const fName = basename(resolved);
    if (!fName || fName.startsWith('.') || inferAttachmentKind(fName) !== 'image') return null;
    let sizeBytes = 0;
    let dims = null;
    try {
      ensureRealDirs();
      const realFile = realpathSync(resolved);
      if (!realFile.startsWith(realConvPrefix)) return null;
      const parentDir = dirname(realFile);
      if (!resolvableDirs.includes(parentDir)) return null;
      // Ensure download resolution by basename resolves to this exact canonical file (no shadowing).
      let matchedExact = false;
      for (const dir of resolvableDirs) {
        const probe = join(dir, fName);
        if (!existsSync(probe)) continue;
        try {
          const probeReal = realpathSync(probe);
          if (probeReal.startsWith(realConvPrefix) && statSync(probeReal).isFile()) {
            matchedExact = probeReal === realFile;
            break;
          }
        } catch {
          // Ignore unreadable probe
        }
      }
      if (!matchedExact) return null;
      const st = statSync(realFile);
      if (!st.isFile()) return null;
      sizeBytes = st.size;
      dims = readImageDimensions(realFile, st);
    } catch {
      return null;
    }
    if (!found.has(fName)) {
      found.set(fName, {
        id: `img-${fName}`,
        name: (altText || '').trim() || fName,
        fileName: fName,
        kind: 'image',
        mimeType: mimeFromImageExt(fName),
        sizeBytes,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      });
    }
    return fName;
  };

  const tryRegisterLocalImage = (rawTarget, altText = '') => {
    const target = rawTarget.trim().replace(/^<([^>]+)>$/, '$1');
    try {
      if (target.startsWith('file://')) return registerPath(fileURLToPath(target), altText);
      if (!target.startsWith('/')) return null;
      return registerPath(target, altText)
        ?? (target.includes('%') ? registerPath(decodeURIComponent(target), altText) : null);
    } catch {
      return null;
    }
  };

  if (Array.isArray(stepMedia)) {
    for (const m of stepMedia) {
      const uri = String(m?.uri || '').trim();
      if (uri && !tryRegisterLocalImage(uri) && uri.includes(',')) {
        tryRegisterLocalImage(uri.split(',')[0]);
      }
    }
  }

  const legacyParts = [];
  let legacyStart = 0;
  const content = source.replace(/!\[((?:\\.|[^\]\\])*)\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g, (full, alt, target, offset) => {
    const cleanAlt = String(alt || '').replace(/\\\]/g, ']').replace(/[\r\n]+/g, ' ').replace(/\]/g, ')').trim();
    const fileName = tryRegisterLocalImage(target, cleanAlt);
    if (!fileName) return full;
    legacyParts.push(source.slice(legacyStart, offset));
    legacyStart = offset + full.length;
    // encodeURIComponent leaves parentheses unescaped, where they would delimit Markdown.
    const encoded = encodeURIComponent(fileName).replace(/\(/g, '%28').replace(/\)/g, '%29');
    return `![${cleanAlt}](levity-attachment://${encoded})`;
  });
  const legacyContent = (legacyParts.join('') + source.slice(legacyStart)).replace(/\n{3,}/g, '\n\n').trim();

  return {
    cleanedContent: legacyParts.length ? content : legacyContent,
    legacyContent: legacyParts.length ? legacyContent : null,
    attachments: [...found.values()],
  };
}

function extractDesktopAttachments(step) {
  const hasMedia = Array.isArray(step?.media) && step.media.length > 0;
  const rawContent = String(step?.content || '');
  const hasUploadedMeta = rawContent.includes('.user_uploaded/');
  if (!hasMedia && !hasUploadedMeta) return [];

  const found = new Map();
  if (hasMedia) {
    for (const m of step.media) {
      const uri = String(m?.uri || '').trim();
      const filePath = uri.startsWith('file://') ? uriToPath(uri) : uri;
      const fName = basename(filePath);
      if (!fName) continue;
      const mimeType = String(m?.mime_type || m?.mimeType || 'application/octet-stream');
      const kind = inferAttachmentKind(mimeType || fName);
      let sizeBytes = 0;
      let dims = null;
      try {
        if (filePath && existsSync(filePath)) {
          const st = statSync(filePath);
          sizeBytes = st.size;
          if (kind === 'image') dims = readImageDimensions(filePath, st);
        }
      } catch {
        // Ignore
      }
      found.set(fName, {
        id: fName,
        name: fName,
        fileName: fName,
        kind,
        mimeType,
        sizeBytes,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      });
    }
  }
  const metaMatch = hasUploadedMeta ? /<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/i.exec(rawContent) : null;
  if (metaMatch) {
    const lineRe = /^-\s*(\/[^\n]+\/\.user_uploaded\/([^\s\n]+))\s*$/gm;
    let m;
    while ((m = lineRe.exec(metaMatch[1])) !== null) {
      const fullPath = m[1].trim();
      const fName = m[2].trim();
      if (!fName || found.has(fName)) continue;
      const kind = inferAttachmentKind(fName);
      let sizeBytes = 0;
      let dims = null;
      try {
        if (existsSync(fullPath)) {
          const st = statSync(fullPath);
          sizeBytes = st.size;
          if (kind === 'image') dims = readImageDimensions(fullPath, st);
        }
      } catch {
        // Ignore
      }
      found.set(fName, {
        id: fName,
        name: fName,
        fileName: fName,
        kind,
        mimeType: kind === 'image' ? mimeFromImageExt(fName) : 'application/octet-stream',
        sizeBytes,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      });
    }
  }
  if (hasUploadedMeta) {
    // Also extract mobile-injected `[附件: name](file:///.../.user_uploaded/<fileName>)` links from `<USER_REQUEST>`
    // so `USER_INPUT` carries attachments immediately even before `[AntigravityZ_USER_PROMPT]` SYSTEM_MESSAGE flushes
    // (and on `--as-user` turns that emit no SYSTEM_MESSAGE at all).
    const linkRe = /\[附件:\s*([^\]]+)\]\((file:\/\/[^)\n]+)\)/g;
    let lm;
    while ((lm = linkRe.exec(rawContent)) !== null) {
      const displayName = lm[1].trim();
      const filePath = uriToPath(lm[2].trim());
      if (!filePath || !filePath.includes('/.user_uploaded/')) continue;
      const fName = basename(filePath);
      if (!fName || found.has(fName)) continue;
      const kind = inferAttachmentKind(fName);
      let sizeBytes = 0;
      let dims = null;
      try {
        if (existsSync(filePath)) {
          const st = statSync(filePath);
          sizeBytes = st.size;
          if (kind === 'image') dims = readImageDimensions(filePath, st);
        }
      } catch {
        // Ignore
      }
      found.set(fName, {
        id: fName,
        name: displayName || fName,
        fileName: fName,
        kind,
        mimeType: kind === 'image' ? mimeFromImageExt(fName) : 'application/octet-stream',
        sizeBytes,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      });
    }
  }
  return [...found.values()];
}

function extractMobilePrompt(raw, silentPromptMarkers = []) {
  if (!raw || typeof raw !== 'string') return null;
  // Configured silent system wakeup markers must remain 100% invisible (never rendered as user bubbles),
  // even if an untrusted payload inside them happens to quote `[AntigravityZ_USER_PROMPT]`.
  if (Array.isArray(silentPromptMarkers) && silentPromptMarkers.length > 0) {
    let earliestMarkerIdx = -1;
    for (const marker of silentPromptMarkers) {
      if (!marker) continue;
      const idx = raw.indexOf(marker);
      if (idx !== -1 && (earliestMarkerIdx === -1 || idx < earliestMarkerIdx)) {
        earliestMarkerIdx = idx;
      }
    }
    if (earliestMarkerIdx !== -1) {
      const mobileIdx = raw.indexOf('[AntigravityZ_USER_PROMPT');
      const switchIdx = raw.indexOf('[AntigravityZ_MODEL_SWITCH');
      const firstMobileIdx =
        mobileIdx !== -1 && switchIdx !== -1
          ? Math.min(mobileIdx, switchIdx)
          : Math.max(mobileIdx, switchIdx);
      if (firstMobileIdx === -1 || earliestMarkerIdx < firstMobileIdx) {
        return null;
      }
    }
  }
  const switchOnlyMatch = /\[AntigravityZ_MODEL_SWITCH\s+model=([^\s\]]+)\]/.exec(raw);
  if (switchOnlyMatch) {
    const info = lookupModelInfo(switchOnlyMatch[1]);
    return {
      clientMessageId: null,
      modelId: switchOnlyMatch[1].trim(),
      mode: null,
      isControlOnly: true,
      text: `切换模型为 ${info ? info.displayName : switchOnlyMatch[1].trim()}`,
    };
  }
  if (!raw.includes('[AntigravityZ_USER_PROMPT')) return null;
  const headerMatch = /\[AntigravityZ_USER_PROMPT([^\]]*)\]/.exec(raw);
  const headerAttrs = headerMatch ? headerMatch[1] : '';
  const idMatch = /\bid=([^\s\]]+)/.exec(headerAttrs);
  const modelMatch = /\bmodel=([^\s\]]+)/.exec(headerAttrs);
  const modeMatch = /\bmode=([^\s\]]+)/.exec(headerAttrs);
  const promptMatch = /<USER_PROMPT>\s*([\s\S]*?)\s*<\/USER_PROMPT>/i.exec(raw);
  if (!promptMatch) return null;
  return {
    clientMessageId: idMatch?.[1]?.trim() || null,
    modelId: modelMatch?.[1]?.trim() || null,
    mode: modeMatch?.[1]?.trim() || null,
    isControlOnly: false,
    text: promptMatch[1].trim(),
  };
}

function normalizeUserDedupText(str) {
  return String(str || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFE00-\uFE0F\uFEFF]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSameUserTurnText(a, b) {
  const na = normalizeUserDedupText(a);
  const nb = normalizeUserDedupText(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(nb) || nb.startsWith(na);
}

function extractBalancedJsonObject(str, fromIndex = 0) {
  if (!str || typeof str !== 'string') return null;
  const start = str.indexOf('{', Math.max(0, fromIndex));
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  const limit = Math.min(str.length, start + 32768);
  for (let i = start; i < limit; i += 1) {
    const ch = str[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return str.slice(start, i + 1);
      }
    }
  }
  return null;
}

export function parseAskQuestionArgs(args) {
  if (!args) return null;
  let rawQuestions = args.questions;
  if (typeof rawQuestions === 'string') {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;
  const normalized = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const item = rawQuestions[i];
    if (!item || typeof item.question !== 'string') continue;
    const text = item.question.trim();
    if (!text) continue;
    const opts = Array.isArray(item.options)
      ? item.options.map((o) => String(o ?? '').trim()).filter(Boolean)
      : [];
    normalized.push({
      id: `q-${i}`,
      question: text,
      options: opts,
      multiSelect: Boolean(item.is_multi_select ?? item.multiSelect),
    });
  }
  if (normalized.length === 0) return null;
  const q0 = normalized[0];
  return {
    question: q0.question,
    options: q0.options,
    multiSelect: q0.multiSelect,
    questions: normalized,
  };
}

const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'done', 'skipped', 'failed']);

export function parseUpdateStepsArgs(args) {
  if (!args || typeof args !== 'object') return null;
  let rawSteps = args.steps;
  if (typeof rawSteps === 'string') {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;
  const normalized = [];
  for (const entry of rawSteps) {
    if (!entry || typeof entry !== 'object') continue;
    const title = String(entry.title ?? '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const rawStatus = String(entry.status ?? 'pending').trim().toLowerCase();
    const status = VALID_STEP_STATUSES.has(rawStatus) ? rawStatus : 'pending';
    normalized.push({ title: safeTruncate(title, 120), status });
    if (normalized.length >= 20) break;
  }
  return normalized.length > 0 ? normalized : null;
}

export function parseUpdateFocusArgs(args) {
  if (!args || typeof args !== 'object') return null;
  const raw = typeof args.focus === 'string' ? args.focus : '';
  const clean = raw.replace(/^"|"$/g, '').replace(/\s+/g, ' ').trim();
  return clean ? safeTruncate(clean, 140) : null;
}

export function formatTaskStepsSummary(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  const total = steps.length;
  const doneCount = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  const active = steps.find((s) => s.status === 'in_progress');
  const failed = steps.find((s) => s.status === 'failed');
  if (active) {
    return `${doneCount}/${total} · ${active.title}`;
  }
  if (failed) {
    return `${doneCount}/${total} · 失败：${failed.title}`;
  }
  if (doneCount === total) {
    return `已完成 ${doneCount}/${total} 步`;
  }
  return `任务清单 ${doneCount}/${total}`;
}

function summarizeToolArgs(name, args) {
  if (!args || typeof args !== 'object') return '';
  const clean = (v) => String(v ?? '').replace(/^"|"$/g, '');
  if (name === 'update_focus') {
    const focus = parseUpdateFocusArgs(args);
    return focus || '更新状态';
  }
  if (name === 'update_steps') {
    const steps = parseUpdateStepsArgs(args);
    return steps ? formatTaskStepsSummary(steps) : '更新任务清单';
  }
  if (args.toolSummary) return clean(args.toolSummary);
  if (args.Path) return basename(clean(args.Path)) || clean(args.Path);
  if (args.CommandLine) return safeTruncate(clean(args.CommandLine), 80);
  if (args.query) return safeTruncate(clean(args.query), 80);
  if (args.Role) return `${clean(args.TypeName || 'subagent')}: ${clean(args.Role)}`;
  if (name === 'ask_question') {
    const parsed = parseAskQuestionArgs(args);
    if (parsed?.question) return safeTruncate(parsed.question, 80);
  }
  if (name === 'swarm' && args.action) {
    const act = clean(args.action);
    const mod = args.model ? ` → ${clean(args.model)}` : '';
    return `swarm ${act}${mod}`;
  }
  for (const val of Object.values(args)) {
    if (typeof val === 'string' && val.trim()) {
      return safeTruncate(clean(val), 60);
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
      return String(val);
    }
  }
  return name;
}

function humanizeToolActivity(name, args) {
  const clean = (v) => String(v ?? '').replace(/^"|"$/g, '').trim();
  const fileBase = args?.Path ? basename(clean(args.Path)) : '';
  const summary = args?.toolSummary ? clean(args.toolSummary) : '';
  switch (name) {
    case 'update_focus': {
      const focus = parseUpdateFocusArgs(args);
      return focus || '思考中…';
    }
    case 'update_steps': {
      const steps = parseUpdateStepsArgs(args);
      if (steps) {
        const active = steps.find((s) => s.status === 'in_progress');
        if (active) return active.title;
        return formatTaskStepsSummary(steps);
      }
      return '更新任务进度…';
    }
    case 'read_file':
    case 'view_file':
      return fileBase ? `正在读文件 · ${fileBase}` : '正在读文件…';
    case 'write_file':
    case 'edit_file':
      return fileBase ? `正在改代码 · ${fileBase}` : '正在改代码…';
    case 'run_command':
      return summary ? `正在跑命令 · ${summary}` : '正在跑命令…';
    case 'search_web':
      return '正在搜网页…';
    case 'invoke_subagent':
      return args?.Role ? `正在调度子代理 · ${clean(args.Role)}` : '正在调度子代理…';
    case 'swarm':
      return '正在编排多代理…';
    case 'schedule':
      return '正在设置定时任务…';
    case 'ask_question':
      return '等待你的确认…';
    default: {
      const s = summarizeToolArgs(name || 'tool', args);
      return s && s !== name ? `正在执行 · ${s}` : '思考中…';
    }
  }
}

const MAX_PENDING_TASK_AGE_MS = 20 * 60 * 1000;

function isPlausibleWorkspacePathOrUri(value) {
  if (!value || typeof value !== 'string') return false;
  return (
    value.startsWith('/') ||
    value.startsWith('~/') ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ||
    /^[a-z]:[\\/]/i.test(value)
  );
}

export function uriToPath(uriOrPath, { allowCommaSplit = true, depth = 0, requireValidCandidate = false } = {}) {
  if (!uriOrPath || depth > 4) return '';
  if (Array.isArray(uriOrPath)) {
    for (const item of uriOrPath) {
      const resolved = uriToPath(item, { allowCommaSplit: false, depth: depth + 1, requireValidCandidate: true });
      if (resolved) return resolved;
    }
    return '';
  }
  if (typeof uriOrPath === 'object') {
    for (const key of [
      'workspaceFolderAbsoluteUri',
      'folderUri',
      'workspaceUri',
      'uri',
      'folderPath',
      'path',
    ]) {
      const candidate = uriOrPath[key];
      if (!candidate) continue;
      const resolved = uriToPath(candidate, { allowCommaSplit: false, depth: depth + 1, requireValidCandidate: true });
      if (resolved) return resolved;
    }
    return '';
  }
  if (typeof uriOrPath !== 'string') return '';
  const trimmed = uriOrPath.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[') || trimmed.startsWith('"') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== trimmed) {
        return uriToPath(parsed, { allowCommaSplit: false, depth: depth + 1, requireValidCandidate });
      }
    } catch {
      // Not valid JSON; continue with plain URI/path handling.
    }
  }
  const first =
    allowCommaSplit && /,\s*file:\/\//i.test(trimmed)
      ? trimmed.split(/,\s*(?=file:\/\/)/i)[0].trim()
      : trimmed;
  if (!first) return '';
  let resolved = first;
  if (/^file:\/\//i.test(first)) {
    const normalizedFileUri = `file://${first.slice(7)}`;
    try {
      resolved = fileURLToPath(normalizedFileUri);
    } catch {
      const stripped = first.replace(/^file:\/\//i, '');
      try {
        resolved = decodeURIComponent(stripped);
      } catch {
        resolved = stripped;
      }
    }
  }
  if (resolved.length > 1 && resolved.endsWith('/')) {
    resolved = resolved.replace(/\/+$/, '') || '/';
  }
  if (requireValidCandidate && !isPlausibleWorkspacePathOrUri(resolved)) {
    return '';
  }
  return resolved;
}

function parsePbtxtTitle(txt) {
  const m = /\btitle:\s*"((?:[^"\\]|\\.)*)"/.exec(String(txt || ''));
  if (!m) return '';
  const raw = m[1];
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= '0' && next <= '7') {
        let oct = next;
        if (i + 2 < raw.length && raw[i + 2] >= '0' && raw[i + 2] <= '7') {
          oct += raw[i + 2];
          if (i + 3 < raw.length && raw[i + 3] >= '0' && raw[i + 3] <= '7') {
            oct += raw[i + 3];
          }
        }
        bytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
        continue;
      }
      if (next === 'n') { bytes.push(0x0a); i++; continue; }
      if (next === 'r') { bytes.push(0x0d); i++; continue; }
      if (next === 't') { bytes.push(0x09); i++; continue; }
      if (next === '"' || next === '\\' || next === "'") {
        bytes.push(next.charCodeAt(0));
        i++;
        continue;
      }
    }
    const cp = raw.codePointAt(i);
    if (cp > 0xffff) i++;
    const chBuf = Buffer.from(String.fromCodePoint(cp), 'utf8');
    for (const b of chBuf) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8').trim();
}

const EMPTY_PROGRESS_REVISION = createHash('sha1')
  .update(JSON.stringify({ f: null, s: [] }))
  .digest('hex')
  .slice(0, 10);

function computeProgressRevision(activeFocus, taskSteps) {
  const steps = Array.isArray(taskSteps) ? taskSteps : [];
  const focus = activeFocus || null;
  if (!focus && steps.length === 0) return EMPTY_PROGRESS_REVISION;
  return createHash('sha1')
    .update(JSON.stringify({ f: focus, s: steps }))
    .digest('hex')
    .slice(0, 10);
}

function isGenericThinkingLabel(text) {
  const s = String(text || '').trim();
  return !s || s === '思考中…' || s === '思考中' || s === 'Thinking…' || s === 'Thinking';
}

function compactSubagentRoleName(role, title = '') {
  const raw = String(role || title || '').trim();
  if (!raw) return '';
  const swarmMatch = /^Swarm Worker\s*\(([^)]+)\)$/i.exec(raw);
  const shortName = (swarmMatch ? swarmMatch[1] : raw).trim();
  if (!shortName || /^会话\s+[0-9a-f]{6,}$/i.test(shortName)) return '';
  return shortName.length > 26 ? `${safeTruncate(shortName, 25)}…` : shortName;
}

function formatRunningSubagentsStatus(runningSubs) {
  if (!Array.isArray(runningSubs) || runningSubs.length === 0) return '';
  const pickSpecificDetail = (sub) => {
    const raw = String(sub?.activityDetail || '').trim();
    return isGenericThinkingLabel(raw) ? '' : raw;
  };
  const lead = runningSubs.find((s) => Boolean(pickSpecificDetail(s))) || runningSubs[0];
  const leadRole = compactSubagentRoleName(lead.role, lead.title);
  const leadDetail = pickSpecificDetail(lead);

  if (runningSubs.length === 1) {
    if (leadRole && leadDetail) return `子代理 ${leadRole} · ${leadDetail}`;
    if (leadRole) return `子代理 ${leadRole} 运行中…`;
    if (leadDetail) return `1 个子代理运行中 · ${leadDetail}`;
    return '1 个子代理运行中…';
  }

  const uniqueRoles = [];
  for (const sub of runningSubs) {
    const r = compactSubagentRoleName(sub.role, sub.title);
    if (r && !uniqueRoles.includes(r)) uniqueRoles.push(r);
    if (uniqueRoles.length >= 2) break;
  }
  if (leadDetail) {
    return `${runningSubs.length} 个子代理运行中 · ${leadRole ? `${leadRole}: ` : ''}${leadDetail}`;
  }
  if (uniqueRoles.length > 0) {
    const suffix = runningSubs.length > uniqueRoles.length ? '等' : '';
    return `${runningSubs.length} 个子代理运行中（${uniqueRoles.join('、')}${suffix}）`;
  }
  return `${runningSubs.length} 个子代理运行中…`;
}

function applyRunningSubagentsRollup({
  runState,
  activityDetail,
  activeFocus,
  pendingInteraction,
  taskSteps,
  subagents,
}) {
  const runningSubs = Array.isArray(subagents)
    ? subagents.filter((s) => s && s.runState === 'running')
    : [];
  if (runningSubs.length === 0) {
    return {
      runState,
      activityDetail,
      activeFocus,
      progressRevision: computeProgressRevision(activeFocus, taskSteps),
      hasRunningSubagents: false,
      runningSubagentCount: 0,
      promotedFromIdle: false,
    };
  }
  const subLabel = formatRunningSubagentsStatus(runningSubs);
  let nextRunState = runState;
  let nextActivityDetail = activityDetail;
  let nextActiveFocus = activeFocus;
  let promotedFromIdle = false;

  if (runState === 'idle') {
    nextRunState = 'running';
    nextActivityDetail = subLabel;
    nextActiveFocus = activeFocus || subLabel;
    promotedFromIdle = true;
  } else if (runState === 'running' && !pendingInteraction) {
    if (!activeFocus && isGenericThinkingLabel(activityDetail)) {
      nextActivityDetail = subLabel;
      nextActiveFocus = subLabel;
    }
  }
  return {
    runState: nextRunState,
    activityDetail: nextActivityDetail,
    activeFocus: nextActiveFocus,
    progressRevision: computeProgressRevision(nextActiveFocus, taskSteps),
    hasRunningSubagents: true,
    runningSubagentCount: runningSubs.length,
    promotedFromIdle,
  };
}

const SIG_EDGE_BYTES = 512;
const SIG_MID_BYTES = 256;

function statBigIntSafe(filePath) {
  try {
    return statSync(filePath, { bigint: true, throwIfNoEntry: false }) || null;
  } catch {
    return null;
  }
}

function readExactAt(fd, buf, length, position) {
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) return false;
    total += n;
  }
  return true;
}

export class BrainScanner {
  constructor({
    appDataDirs = null,
    projectsRoot = process.env.ANTIGRAVITYZ_PROJECTS_ROOT || join(homedir(), 'Projects'),
    projectsConfigDir = null,
    agentController = null,
    metaStore = null,
    modelCatalogProvider = null,
    silentPromptMarkers = [],
    silentReplyTokens = [],
    blockedResourcePaths = [],
  } = {}) {
    this.explicitAppDataDirs = appDataDirs;
    this.projectsRoot = projectsRoot;
    this.desktopProjects = new DesktopProjects(projectsConfigDir || undefined);
    this.agentController = agentController;
    this.metaStore = metaStore;
    this.silentPromptMarkers = normalizeSilentPromptMarkers(silentPromptMarkers);
    this.silentReplyTokens = normalizeSilentTokens(silentReplyTokens);
    this.blockedResourcePaths = Array.isArray(blockedResourcePaths)
      ? blockedResourcePaths.filter((p) => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
      : [];
    this.transcriptCache = new Map();
    this.metadataCache = new Map();
    this.summariesDbCache = new Map();
    this.summariesMergedCache = new Map();
    this.annotationsDirCache = new Map();
    this.artifactsCache = new Map();
    this.realpathCache = new Map();
    this.convDirById = new Map();
    this.convStepsDbCache = new Map();
    this.subagentsByParent = new Map();
    this.subagentDescDirCache = new Map();
    this.subagentDescFileCache = new Map();
    this._lastScanCompletedAtMs = 0;
    this.annotationsCache = new Map();
    this.annPlanExecuteTrack = new Map();
    this.recentMobileModelSends = new Map();
    this.liveHooks = new Map();
    this._hookSeq = 0;
    this.liveProgress = new Map(); // convId -> { focus, steps, updatedAt, stepIdx }
    this.latestTaskStepsByConv = new Map(); // convId -> TaskStepItem[]
    this.confirmedOverrides = new Map(); // convId -> { title?, pinned?, archived?, setAtMs }
    this.inFlightTools = new Map(); // convId -> { id, name, summary, bypassSandbox, commandLine, askQuestion, startedAt, progressRollback }
    this.lastAskHookByConv = new Map(); // convId -> { id, prompt, startedAt, hookSeq }
    this.answeredInteractions = new Map(); // convId -> { id, prompt, questionsSig, answerPreview, answeredAtMs }
    this.stepClientIdAliases = new Map(); // convId -> Map<stepIndex, { clientMessageId, attachments, boundAtMs }>
    this.modelCatalogProvider = modelCatalogProvider;
    this.resourceIdProvider = null;
    this._scanEpoch = 0;
    this._inflightScans = new Map();
    this.incrementalParseHits = 0;
    this.fullParseCount = 0;
  }

  isSilentReply(text) {
    return isSilentReplyText(text, this.silentReplyTokens);
  }

  getCachedTaskSteps(convId) {
    return this.latestTaskStepsByConv.get(convId) || [];
  }

  hasRunningSubagentsForParent(convId) {
    if (!convId) return false;
    const subs = this.subagentsByParent.get(convId);
    return Array.isArray(subs) && subs.some((s) => s && s.runState === 'running');
  }

  readSubagentDescriptors(convDir) {
    const result = new Map();
    if (!convDir) return result;
    const subDir = join(convDir, '.system_generated', 'subagents');
    const dirStat = statBigIntSafe(subDir);
    if (!dirStat) {
      this.subagentDescDirCache.delete(subDir);
      return result;
    }
    let files;
    const cachedDir = this.subagentDescDirCache.get(subDir);
    if (cachedDir && cachedDir.ino === dirStat.ino && cachedDir.mtimeNs === dirStat.mtimeNs) {
      files = cachedDir.files;
    } else {
      try {
        files = readdirSync(subDir).filter((f) => f.endsWith('.json'));
      } catch {
        return result;
      }
      this.subagentDescDirCache.set(subDir, {
        ino: dirStat.ino,
        mtimeNs: dirStat.mtimeNs,
        files,
      });
    }
    for (const file of files) {
      const fullPath = join(subDir, file);
      const fStat = statBigIntSafe(fullPath);
      if (!fStat) continue;
      const fKey = `${fStat.ino}:${fStat.mtimeNs}:${fStat.size}`;
      let parsedEntry = this.subagentDescFileCache.get(fullPath);
      if (!parsedEntry || parsedEntry.key !== fKey) {
        try {
          const raw = JSON.parse(readFileSync(fullPath, 'utf-8'));
          const childId = String(raw?.conversationId || basename(file, '.json')).trim();
          const role = String(raw?.subagentDescriptor?.role || '').trim();
          const typeName = String(raw?.subagentDescriptor?.typeName || '').trim();
          const killed = String(raw?.state || '').trim() === 'SUBAGENT_STATE_KILLED';
          parsedEntry = { key: fKey, entry: childId ? { childId, role, typeName, killed } : null };
        } catch {
          parsedEntry = { key: fKey, entry: null };
        }
        if (this.subagentDescFileCache.size > 2048) this.subagentDescFileCache.clear();
        this.subagentDescFileCache.set(fullPath, parsedEntry);
      }
      if (parsedEntry.entry) {
        result.set(parsedEntry.entry.childId, parsedEntry.entry);
      }
    }
    return result;
  }

  recordConfirmedAnnotationOverride(convId, patch = {}) {
    if (!convId) return;
    const prev = this.confirmedOverrides.get(convId) || {};
    this.confirmedOverrides.set(convId, {
      ...prev,
      ...patch,
      setAtMs: Date.now(),
    });
    this.summariesDbCache.clear();
    this.summariesMergedCache.clear();
    this._scanEpoch += 1;
  }

  markConversationDeleted(convId) {
    if (!convId) return;
    this.confirmedOverrides.delete(convId);
    this.liveHooks.delete(convId);
    this.liveProgress.delete(convId);
    this.latestTaskStepsByConv.delete(convId);
    this.inFlightTools.delete(convId);
    this.metadataCache.delete(convId);
    this.convDirById.delete(convId);
    this.summariesDbCache.clear();
    this.summariesMergedCache.clear();
    this._scanEpoch += 1;
    if (this.metaStore?.markConversationDeleted) {
      this.metaStore.markConversationDeleted(convId);
    }
  }

  isConversationDeletedOrKilled(convId) {
    if (!convId || !SAFE_CONV_RE.test(convId)) return true;
    const lowerId = String(convId).toLowerCase();
    if (this.metaStore?.isConversationDeleted?.(convId)) return true;
    if (this.metaStore?.conversations && typeof this.metaStore.conversations === 'object') {
      for (const [k, v] of Object.entries(this.metaStore.conversations)) {
        if (v?.deleted === true && k.toLowerCase() === lowerId) return true;
      }
    }
    for (const appData of this.discoverAppDataDirs()) {
      const dbIndex = this.readDesktopSummariesIndex(appData);
      if (dbIndex.get(convId)?.killed) return true;
      for (const [k, v] of dbIndex.entries()) {
        if (v?.killed && k.toLowerCase() === lowerId) return true;
      }
    }
    return false;
  }

  resolveConversationDir(convId) {
    if (!convId || !SAFE_CONV_RE.test(convId)) return null;
    if (this.isConversationDeletedOrKilled(convId)) return null;
    const lowerRequested = String(convId).toLowerCase();
    for (const appData of this.discoverAppDataDirs()) {
      const brainRoot = join(appData, 'brain');
      const convDir = join(brainRoot, convId);
      let lst;
      try {
        lst = lstatSync(convDir);
      } catch {
        continue;
      }
      // Never allow a symlinked conversation directory inside brain/ to masquerade as another conversation.
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      try {
        const realBrainRoot = realpathSync.native(brainRoot);
        const realConvDir = realpathSync.native(convDir);
        if (!realConvDir.startsWith(realBrainRoot + sep)) continue;
        if (dirname(realConvDir) !== realBrainRoot) continue;
        if (!statSync(realConvDir).isDirectory()) continue;
        const realConvId = basename(realConvDir);
        if (!SAFE_CONV_RE.test(realConvId)) continue;
        if (realConvId.toLowerCase() !== lowerRequested) continue;
        if (this.isConversationDeletedOrKilled(realConvId)) return null;
        this.convDirById.set(realConvId, realConvDir);
        return { convId: realConvId, requestedConvId: convId, convDir: realConvDir, realConvDir, appData, brainRoot, realBrainRoot };
      } catch {
        continue;
      }
    }
    return null;
  }

  resolveConversationWorkspacePath(convId) {
    const convInfo = this.resolveConversationDir(convId);
    if (!convInfo) return null;
    const canonicalId = convInfo.convId;
    const dbIndex = this.readDesktopSummariesIndex(convInfo.appData);
    const dbEntry = dbIndex.get(canonicalId) || dbIndex.get(convId) || null;
    const meta = this.metadataCache.get(canonicalId)?.meta || this.metadataCache.get(convId)?.meta || null;
    const hook = this.liveHooks.get(canonicalId) || this.liveHooks.get(convId) || null;
    const savedMeta = this.metaStore
      ? (this.metaStore.getConversationMeta(canonicalId) || this.metaStore.getConversationMeta(convId))
      : null;
    const desktopProjects = this.readDesktopProjects();
    const { workspacePath } = this.resolveWorkspaceBinding({
      dbEntry,
      meta,
      hook,
      savedMeta,
      desktopProjects,
    });
    if (!workspacePath || workspacePath.startsWith('project://')) return null;
    return workspacePath;
  }

  getSwarmMemberLiveState(memberConvId, parentConvId = null) {
    if (!memberConvId || !SAFE_CONV_RE.test(memberConvId)) return null;
    if (parentConvId) {
      const subs = this.subagentsByParent.get(parentConvId);
      if (Array.isArray(subs)) {
        const matched = subs.find((s) => s && s.id === memberConvId);
        if (matched) {
          return {
            runState: matched.runState || 'idle',
            activityDetail: matched.activityDetail || null,
          };
        }
      }
    }
    for (const subs of this.subagentsByParent.values()) {
      if (!Array.isArray(subs)) continue;
      const matched = subs.find((s) => s && s.id === memberConvId);
      if (matched) {
        return {
          runState: matched.runState || 'idle',
          activityDetail: matched.activityDetail || null,
        };
      }
    }
    const convInfo = this.resolveConversationDir(memberConvId);
    if (convInfo) {
      const canonicalMemberId = convInfo.convId;
      const dbEntry = this.readDesktopSummariesIndex(convInfo.appData).get(canonicalMemberId) || null;
      const rawParsed = this.parseTranscript(convInfo.convDir);
      const rawPending = this.resolvePendingInteraction(canonicalMemberId, rawParsed, convInfo.convDir);
      const { parsed, runStatus, pendingInteraction } = this.#resolveEffectiveTranscriptAndRunState(
        canonicalMemberId,
        rawParsed,
        dbEntry,
        rawPending,
        { convDir: convInfo.convDir, includeStepsDb: true }
      );
      const progress = this.resolveActiveProgress(canonicalMemberId, parsed, runStatus);
      const activityDetail =
        runStatus.activity === 'waiting'
          ? (pendingInteraction?.prompt || runStatus.detail)
          : (progress.activeFocus || runStatus.detail);
      return {
        runState: runStatus.state || 'idle',
        activityDetail: activityDetail || null,
      };
    }
    const hook = this.liveHooks.get(memberConvId);
    if (hook && Date.now() - (hook.updatedAt || 0) < 90_000) {
      return {
        runState: hook.activity === 'idle' ? 'idle' : 'running',
        activityDetail: hook.detail || null,
      };
    }
    return null;
  }

  #applyConfirmedOverride(convId, dbEntry) {
    const ov = this.confirmedOverrides.get(convId);
    if (!ov) return dbEntry;
    const age = Date.now() - (ov.setAtMs || 0);
    if (age > 45_000) {
      this.confirmedOverrides.delete(convId);
      return dbEntry;
    }
    // Check if authoritative DB / annotations already converged
    const base = dbEntry ? { ...dbEntry } : {
      title: '',
      workspaceUri: '',
      projectId: '',
      status: '',
      parentConversationId: '',
      nestingDepth: 0,
      notFullyIdle: false,
      killed: false,
      archived: false,
      modifiedMs: ov.setAtMs,
      pinned: false,
      lastUserViewMs: 0,
      hasAnnotationFile: false,
      planExecute: false,
      planExecuteExplicitFalse: false,
      planExecuteObservedMtimeMs: 0,
      annMtimeMs: 0,
    };
    let stillPending = false;
    if (typeof ov.title === 'string') {
      if (base.title !== ov.title) {
        base.title = ov.title;
        stillPending = true;
      }
    }
    if (typeof ov.pinned === 'boolean') {
      if (Boolean(base.pinned) !== ov.pinned) {
        base.pinned = ov.pinned;
        stillPending = true;
      }
    }
    if (typeof ov.archived === 'boolean') {
      if (Boolean(base.archived) !== ov.archived) {
        base.archived = ov.archived;
        stillPending = true;
      }
    }
    if (!stillPending) {
      this.confirmedOverrides.delete(convId);
    }
    return base;
  }

  readDesktopProjects() {
    return this.desktopProjects.read();
  }

  discoverAppDataDirs() {
    if (Array.isArray(this.explicitAppDataDirs) && this.explicitAppDataDirs.length > 0) {
      return this.explicitAppDataDirs.filter((d) => existsSync(join(d, 'brain')));
    }
    const candidates = [];
    const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    if (execDataDir) {
      let cur = execDataDir;
      while (cur && cur !== resolvePath(cur, '..')) {
        if (basename(cur) === 'sidecar_data') {
          const parent = resolvePath(cur, '..');
          if (existsSync(join(parent, 'brain'))) candidates.push(parent);
          break;
        }
        cur = resolvePath(cur, '..');
      }
    }
    const geminiRoot = join(homedir(), '.gemini');
    for (const sub of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
      const full = join(geminiRoot, sub);
      if (!candidates.includes(full) && existsSync(join(full, 'brain'))) {
        candidates.push(full);
      }
    }
    return candidates;
  }

  readDesktopSummariesIndex(appData) {
    const dbPath = join(appData, 'conversation_summaries.db');
    const dbStat = statBigIntSafe(dbPath);
    let dbCacheKey = 'none';
    let dbMap = null;

    if (dbStat) {
      try {
        const walStat = statBigIntSafe(`${dbPath}-wal`);
        dbCacheKey = `${dbStat.ino}:${dbStat.mtimeNs}:${dbStat.size}:${walStat?.ino || 0}:${walStat?.mtimeNs || 0}:${walStat?.size || 0}`;
        const cachedDb = this.summariesDbCache.get(appData);
        if (cachedDb && cachedDb.key === dbCacheKey) {
          dbMap = cachedDb.map;
        } else {
          const freshMap = new Map();
          const db = new DatabaseSync(dbPath, { readOnly: true });
          try {
            let rows = [];
            try {
              rows = db
                .prepare(
                  `SELECT conversation_id, title, workspace_uris, project_id, status, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_modified_time
                   FROM conversation_summaries`
                )
                .all();
            } catch {
              rows = db
                .prepare(
                  `SELECT conversation_id, title, workspace_uris, status, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_modified_time
                   FROM conversation_summaries`
                )
                .all();
            }
            for (const row of rows) {
              if (!row?.conversation_id) continue;
              const modifiedMs = row.last_modified_time ? Date.parse(row.last_modified_time) || 0 : 0;
              freshMap.set(row.conversation_id, {
                title: typeof row.title === 'string' ? row.title.trim() : '',
                workspaceUri: typeof row.workspace_uris === 'string' ? row.workspace_uris.trim() : '',
                projectId: typeof row.project_id === 'string' ? row.project_id.trim() : '',
                status: typeof row.status === 'string' ? row.status.trim() : '',
                parentConversationId: typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '',
                nestingDepth: Number(row.nesting_depth || 0),
                notFullyIdle: Boolean(row.not_fully_idle),
                killed: Boolean(row.killed),
                modifiedMs,
                pinned: false,
              });
            }
            try {
              const parentRows = db
                .prepare(`SELECT conversation_id, parent_id FROM conversation_parents`)
                .all();
              for (const pr of parentRows) {
                if (!pr?.conversation_id || !pr?.parent_id) continue;
                const existing = freshMap.get(pr.conversation_id);
                if (existing) {
                  if (!existing.parentConversationId) {
                    existing.parentConversationId = String(pr.parent_id).trim();
                  }
                  existing.nestingDepth = Math.max(existing.nestingDepth || 0, 1);
                } else {
                  freshMap.set(pr.conversation_id, {
                    title: '',
                    workspaceUri: '',
                    status: '',
                    parentConversationId: String(pr.parent_id).trim(),
                    nestingDepth: 1,
                    notFullyIdle: false,
                    killed: false,
                    modifiedMs: 0,
                    pinned: false,
                  });
                }
              }
            } catch {
              // Optional table in synthetic test DBs
            }
          } finally {
            db.close();
          }
          this.summariesDbCache.set(appData, { key: dbCacheKey, map: freshMap });
          dbMap = freshMap;
        }
      } catch {
        // Ignore transient SQLite lock/checkpoint states
      }
    }

    const annDir = join(appData, 'annotations');
    const annDirStat = statBigIntSafe(annDir);
    let annList = null;
    let annDirKey = 'none';
    if (annDirStat && annDirStat.isDirectory()) {
      annDirKey = `${annDirStat.ino}:${annDirStat.mtimeNs}`;
      const cachedDir = this.annotationsDirCache.get(annDir);
      if (cachedDir && cachedDir.key === annDirKey) {
        annList = cachedDir.files;
      } else {
        try {
          const files = [];
          for (const entry of readdirSync(annDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.pbtxt')) continue;
            files.push({
              convId: entry.name.slice(0, -'.pbtxt'.length),
              fPath: join(annDir, entry.name),
            });
          }
          annList = files;
          this.annotationsDirCache.set(annDir, { key: annDirKey, files });
        } catch {
          annList = null;
        }
      }
    }

    const parsedAnns = [];
    let annSigParts = annDirKey;
    if (annList && annList.length > 0) {
      const sigChunks = [annDirKey];
      for (const item of annList) {
        const st = statBigIntSafe(item.fPath);
        if (!st) continue;
        const annCacheKey = `${st.ino}:${st.mtimeNs}:${st.size}`;
        sigChunks.push(annCacheKey);
        let ann = this.annotationsCache.get(item.fPath);
        if (!ann || ann.cacheKey !== annCacheKey) {
          try {
            const txt = readFileSync(item.fPath, 'utf-8');
            const topLevel = stripPbtxtTopLevelNoise(txt);
            const pinned = /\bpinned\s*:\s*true\b/.test(topLevel);
            const archived = /\barchived\s*:\s*true\b/.test(topLevel);
            const planExecute = /\bplan_execute\s*:\s*true\b/.test(topLevel);
            const planExecuteExplicitFalse = !planExecute && /\bplan_execute\s*:\s*false\b/.test(topLevel);
            const mtimeMs = Number(st.mtimeNs) / 1e6;
            const prevTrack = this.annPlanExecuteTrack.get(item.fPath);
            let planExecuteObservedMtimeMs = mtimeMs;
            if (!prevTrack) {
              this.annPlanExecuteTrack.set(item.fPath, { value: planExecute, observedMtimeMs: mtimeMs });
            } else if (prevTrack.value !== planExecute) {
              this.annPlanExecuteTrack.set(item.fPath, { value: planExecute, observedMtimeMs: mtimeMs });
            } else {
              planExecuteObservedMtimeMs = prevTrack.observedMtimeMs;
            }
            const title = parsePbtxtTitle(txt);
            const viewMatch = /last_user_view_time:\s*\{\s*seconds:\s*(\d+)(?:\s+nanos:\s*(\d+))?\s*\}/.exec(txt);
            const lastUserViewMs = viewMatch
              ? Number(viewMatch[1]) * 1000 + Math.floor(Number(viewMatch[2] || 0) / 1e6)
              : 0;
            ann = {
              cacheKey: annCacheKey,
              mtimeMs,
              pinned,
              archived,
              planExecute,
              planExecuteExplicitFalse,
              planExecuteObservedMtimeMs,
              title,
              lastUserViewMs,
            };
            this.annotationsCache.set(item.fPath, ann);
          } catch {
            continue;
          }
        }
        parsedAnns.push({ convId: item.convId, ann });
      }
      annSigParts = sigChunks.join('|');
    }

    const mergedKey = `${dbCacheKey}||${annSigParts}`;
    const cachedMerged = this.summariesMergedCache.get(appData);
    if (cachedMerged && cachedMerged.key === mergedKey) {
      return cachedMerged.map;
    }

    const result = new Map();
    if (dbMap) {
      for (const [k, v] of dbMap.entries()) {
        result.set(k, { ...v });
      }
    }
    for (const { convId, ann } of parsedAnns) {
      const existing = result.get(convId) || {
        title: '',
        workspaceUri: '',
        projectId: '',
        status: '',
        parentConversationId: '',
        nestingDepth: 0,
        notFullyIdle: false,
        killed: false,
        archived: false,
        modifiedMs: ann.mtimeMs,
        pinned: false,
        lastUserViewMs: 0,
        hasAnnotationFile: true,
        planExecute: false,
        planExecuteExplicitFalse: false,
        planExecuteObservedMtimeMs: 0,
        annMtimeMs: 0,
      };
      existing.pinned = Boolean(ann.pinned);
      existing.archived = Boolean(ann.archived);
      existing.hasAnnotationFile = true;
      existing.planExecute = Boolean(ann.planExecute);
      existing.planExecuteExplicitFalse = Boolean(ann.planExecuteExplicitFalse);
      existing.planExecuteObservedMtimeMs = ann.planExecuteObservedMtimeMs || 0;
      existing.annMtimeMs = Math.max(existing.annMtimeMs || 0, ann.mtimeMs || 0);
      // Desktop Antigravity updates `annotations/<id>.pbtxt` atomically upon every rename,
      // often before `conversation_summaries.db` WAL checkpoints flush.
      if (ann.title) {
        existing.title = ann.title;
      }
      existing.lastUserViewMs = Math.max(existing.lastUserViewMs || 0, ann.lastUserViewMs || 0);
      result.set(convId, existing);
    }

    this.summariesMergedCache.set(appData, { key: mergedKey, map: result });
    return result;
  }

  recordHookEvent(payload) {
    const convId = payload?.conversationId;
    if (!convId || !SAFE_CONV_RE.test(convId)) return null;
    const hookName = String(payload.hookEventName || '');
    const toolCall = payload?.toolCall || null;
    const toolName = toolCall?.name || payload?.toolName || payload?.tool_name || null;
    const prev = this.liveHooks.get(convId) || {};
    const workspacePaths = Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0
      ? payload.workspacePaths
      : (prev.workspacePaths || []);

    let activity = prev.activity || 'idle';
    let detail = prev.detail || '';
    let stoppedAt = prev.stoppedAt || 0;
    let continuationActive = false;
    const prevProg = this.liveProgress.get(convId) || { focus: null, steps: null, updatedAt: 0, stepIdx: -1 };
    let nextProg = prevProg;
    if (hookName === 'SessionStart') {
      this.inFlightTools.delete(convId);
      this.lastAskHookByConv.delete(convId);
      this.liveProgress.delete(convId);
      nextProg = { focus: null, steps: null, updatedAt: Date.now(), stepIdx: -1 };
      activity = 'thinking';
      detail = '思考中…';
      stoppedAt = 0;
    } else if (hookName === 'PreInvocation') {
      // PreInvocation can fire before each model step inside a multi-step turn; keep active checklist/focus intact.
      // When synthesized at the end of a mobile send, never revert a newer/same-ms Stop/activity hook or wipe a newer PreToolUse.
      const synthBefore = typeof payload?.syntheticBeforeMs === 'number' ? payload.syntheticBeforeMs : null;
      const synthBeforeSeq = typeof payload?.syntheticBeforeHookSeq === 'number' ? payload.syntheticBeforeHookSeq : null;
      if (
        (synthBeforeSeq !== null && (prev.hookSeq || 0) > synthBeforeSeq) ||
        (synthBefore !== null && ((prev.stoppedAt || 0) >= synthBefore || (prev.updatedAt || 0) > synthBefore))
      ) {
        return prev;
      }
      const existingInFlight = this.inFlightTools.get(convId);
      if (
        !existingInFlight ||
        (synthBeforeSeq !== null && (existingInFlight.hookSeq || 0) <= synthBeforeSeq) ||
        (synthBeforeSeq === null && (synthBefore === null || (existingInFlight.startedAt || 0) <= synthBefore))
      ) {
        this.inFlightTools.delete(convId);
      }
      activity = 'thinking';
      detail = prevProg.focus || '思考中…';
      stoppedAt = 0;
    } else if (hookName === 'PreToolUse') {
      const args = toolCall?.args || toolCall?.arguments || payload?.toolInput || payload?.tool_input || {};
      const clean = (v) => String(v ?? '').replace(/^"|"$/g, '');
      const bypass = args.BypassSandbox === true || clean(args.BypassSandbox) === 'true';
      const summary = summarizeToolArgs(toolName || 'tool', args);
      const askQuestion = toolName === 'ask_question' ? parseAskQuestionArgs(args) : null;
      const hookStepIdx = typeof payload.stepIdx === 'number' ? payload.stepIdx : null;
      let progressRollback = null;
      if (toolName === 'update_focus') {
        const parsedFocus = parseUpdateFocusArgs(args);
        if (parsedFocus) {
          progressRollback = { ...prevProg };
          nextProg = {
            ...prevProg,
            focus: parsedFocus,
            updatedAt: Date.now(),
            stepIdx: hookStepIdx ?? prevProg.stepIdx,
          };
          this.liveProgress.set(convId, nextProg);
        }
      } else if (toolName === 'update_steps') {
        const parsedSteps = parseUpdateStepsArgs(args);
        if (parsedSteps) {
          progressRollback = { ...prevProg };
          nextProg = {
            ...prevProg,
            steps: parsedSteps,
            updatedAt: Date.now(),
            stepIdx: hookStepIdx ?? prevProg.stepIdx,
          };
          this.liveProgress.set(convId, nextProg);
        }
      }
      const inFlightId = toolCall?.id || `pre-${Date.now()}`;
      const nextHookSeq = this._hookSeq + 1;
      this.inFlightTools.set(convId, {
        id: inFlightId,
        stepIdx: hookStepIdx,
        name: toolName || 'tool',
        summary,
        bypassSandbox: bypass,
        commandLine: clean(args.CommandLine),
        askQuestion,
        progressRollback,
        startedAt: Date.now(),
        hookSeq: nextHookSeq,
      });
      if (askQuestion) {
        this.lastAskHookByConv.set(convId, {
          id: inFlightId,
          prompt: askQuestion.question,
          startedAt: Date.now(),
          hookSeq: nextHookSeq,
        });
      }
      activity = askQuestion ? 'waiting' : 'working';
      detail = askQuestion
        ? '等待你的确认…'
        : (toolName === 'update_focus' || toolName === 'update_steps'
          ? humanizeToolActivity(toolName, args)
          : (prevProg.focus || humanizeToolActivity(toolName || 'tool', args)));
      stoppedAt = 0;
    } else if (hookName === 'PostToolUse') {
      const prevInFlight = this.inFlightTools.get(convId);
      const toolFailed = Boolean(
        payload?.error ||
        payload?.toolError ||
        payload?.isError ||
        payload?.toolResult?.isError ||
        payload?.toolResponse?.isError ||
        payload?.toolCall?.error
      );
      if (toolFailed && prevInFlight?.progressRollback) {
        nextProg = prevInFlight.progressRollback;
        if (nextProg.focus || (Array.isArray(nextProg.steps) && nextProg.steps.length > 0)) {
          this.liveProgress.set(convId, nextProg);
        } else {
          this.liveProgress.delete(convId);
        }
      }
      this.inFlightTools.delete(convId);
      if (toolName === 'ask_question' || prevInFlight?.askQuestion) {
        this.lastAskHookByConv.delete(convId);
      }
      activity = 'thinking';
      detail = nextProg.focus || '思考中…';
      stoppedAt = 0;
    } else if (hookName === 'PostInvocation') {
      this.inFlightTools.delete(convId);
      activity = 'working';
      detail = nextProg.focus || '正在回复…';
      stoppedAt = 0;
    } else if (hookName === 'Stop') {
      this.inFlightTools.delete(convId);
      this.lastAskHookByConv.delete(convId);
      activity = 'idle';
      detail = '';
      stoppedAt = Date.now();
      continuationActive = Boolean(payload?.continuationActive);
      if (!continuationActive) {
        // Expire live override on turn Stop so the next turn starts cleanly from authoritative transcript state.
        nextProg = { focus: null, steps: null, updatedAt: 0, stepIdx: -1 };
        this.liveProgress.delete(convId);
      }
    }

    const incomingModel = typeof payload.modelName === 'string' && payload.modelName.trim() ? payload.modelName.trim() : null;
    const nowHookMs = Date.now();
    // Only treat hook modelName as an explicit switch when it transitions from a previously observed hook modelName.
    // An initial hook event (prev.modelName absent) must NEVER override authoritative PLANNER_RESPONSE.model from transcript.
    const modelActuallyChanged = Boolean(incomingModel && prev.modelName && incomingModel !== prev.modelName);
    const isProgressOnlyTick =
      (hookName === 'PreToolUse' || hookName === 'PostToolUse') &&
      (toolName === 'update_focus' || toolName === 'update_steps') &&
      prev.activity &&
      prev.activity !== 'idle';
    const entry = {
      conversationId: convId,
      hookEventName: hookName,
      activity,
      detail,
      activeFocus: nextProg.focus || null,
      taskSteps: Array.isArray(nextProg.steps) ? nextProg.steps : null,
      toolName,
      workspacePaths,
      modelName: incomingModel || prev.modelName || null,
      modelChangedAt: modelActuallyChanged ? nowHookMs : (prev.modelChangedAt || 0),
      modelUpdatedAt: incomingModel ? nowHookMs : (prev.modelUpdatedAt || 0),
      stoppedAt,
      continuationActive,
      terminationReason: hookName === 'Stop' && typeof payload?.terminationReason === 'string'
        ? payload.terminationReason
        : null,
      turnUpdatedAt: isProgressOnlyTick ? (prev.turnUpdatedAt || prev.updatedAt || nowHookMs) : nowHookMs,
      updatedAt: nowHookMs,
      hookSeq: ++this._hookSeq,
    };
    this.liveHooks.set(convId, entry);
    this._scanEpoch += 1;

    if (this.metaStore && workspacePaths.length > 0) {
      this.metaStore.rememberWorkspace(convId, workspacePaths[0]);
    }
    return entry;
  }

  recordExplicitMobileModelSend(convId, modelId, { afterStep = -1, sentAtMs = Date.now() } = {}) {
    if (!convId || !SAFE_CONV_RE.test(convId) || !modelId || typeof modelId !== 'string') return;
    const clean = modelId.trim();
    if (!clean) return;
    const effectiveSentAtMs = typeof sentAtMs === 'number' && Number.isFinite(sentAtMs) ? sentAtMs : Date.now();
    const prev = this.recentMobileModelSends.get(convId);
    // Out-of-order concurrent RPC completions must never overwrite a newer explicit selection.
    if (prev && prev.sentAtMs > effectiveSentAtMs) return;
    let baseAnnPlanObservedMs = 0;
    for (const [fPath, track] of this.annPlanExecuteTrack.entries()) {
      if (basename(fPath) === `${convId}.pbtxt` && track?.observedMtimeMs > baseAnnPlanObservedMs) {
        baseAnnPlanObservedMs = track.observedMtimeMs;
      }
    }
    this.recentMobileModelSends.set(convId, {
      modelId: clean,
      afterStep: typeof afterStep === 'number' && Number.isFinite(afterStep) ? afterStep : -1,
      sentAtMs: effectiveSentAtMs,
      baseAnnPlanObservedMs,
    });
    this._scanEpoch += 1;
  }

  *#historicalWorkspacePaths(desktopProjects) {
    for (const appData of this.discoverAppDataDirs()) {
      for (const [id, dbEntry] of this.readDesktopSummariesIndex(appData)) {
        if (dbEntry.killed) continue;
        yield this.resolveWorkspaceBinding({
          dbEntry, meta: this.metadataCache.get(id)?.meta, desktopProjects,
        }).workspacePath;
      }
    }
    for (const { meta } of this.metadataCache.values()) {
      yield this.resolveWorkspaceBinding({ meta, desktopProjects }).workspacePath;
    }
    for (const hook of this.liveHooks.values()) {
      yield this.resolveWorkspaceBinding({ hook, desktopProjects }).workspacePath;
    }
  }

  listKnownProjectFolders({
    desktopProjects = this.readDesktopProjects(),
    historicalPaths = this.#historicalWorkspacePaths(desktopProjects),
  } = {}) {
    const seen = new Map();
    const resolved = new Map();
    const add = (path, source) => {
      if (!resolved.has(path)) resolved.set(path, findWorkspaceDirectory(path));
      const directory = resolved.get(path);
      if (!directory || seen.has(directory.resolvedPath)) return;
      seen.set(directory.resolvedPath, { ...workspacePathMetadata(directory.path), source });
    };

    const links = [];
    for (const root of new Set([this.projectsRoot, join(homedir(), 'Projects')])) {
      const directory = findWorkspaceDirectory(root);
      if (!directory || isLazyHomeDirectory(directory.path) || isLazyHomeDirectory(directory.resolvedPath)) continue;
      try {
        for (const entry of readdirSync(directory.path, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue;
          const path = join(directory.path, entry.name);
          if (entry.isDirectory()) add(path, 'projectsRoot');
          else if (entry.isSymbolicLink()) links.push(path);
        }
      } catch {
        // Ignore unreadable directories
      }
    }
    for (const path of links) add(path, 'projectsRoot');
    for (const { id, folderPaths } of [...desktopProjects.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      for (const path of folderPaths) {
        if (!seen.has(path)) seen.set(path, { ...workspacePathMetadata(path), source: 'desktopProject' });
        seen.get(path).desktopProjectId ??= id;
      }
    }
    const saved = this.metaStore?.listWorkspacePaths();
    for (const path of saved?.favorites || []) add(path, 'favorite');
    for (const path of saved?.recents || []) add(path, 'recent');
    for (const path of historicalPaths) add(path, 'history');
    for (const path of this.metaStore?.listRememberedWorkspaces() || []) add(path, 'history');
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  }

  findTranscriptPath(convDir) {
    const fullPath = join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (existsSync(fullPath)) return fullPath;
    const compactPath = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(compactPath)) return compactPath;
    return null;
  }

  #findTranscriptWithStat(convDir) {
    const logsDir = join(convDir, '.system_generated', 'logs');
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    const fullStat = statBigIntSafe(fullPath);
    if (fullStat) return { tPath: fullPath, st: fullStat };
    const compactPath = join(logsDir, 'transcript.jsonl');
    const compactStat = statBigIntSafe(compactPath);
    if (compactStat) return { tPath: compactPath, st: compactStat };
    return null;
  }

  #createTranscriptState() {
    const candidateRoots = [this.projectsRoot];
    const homeProjects = join(homedir(), 'Projects');
    if (!candidateRoots.includes(homeProjects)) candidateRoots.push(homeProjects);
    return {
      mergedItems: [],
      spawnedSubagents: [],
      turnPendingTasks: new Map(),
      turnPendingSubagents: new Map(),
      firstUserText: '',
      lastPreviewSource: null,
      cachedPreviewSource: null,
      cachedPreviewValue: '',
      lastTimestamp: null,
      rawLastAssistantReplyMs: 0,
      hasMtimeFallbackReply: false,
      lastAssistantStepIndex: -1,
      lastTriggerStepIndex: -1,
      lastUserTurnStepIndex: -1,
      lastUserTurnMs: 0,
      lastNoReplyStepIndex: -1,
      lastAssistantSigMeta: null,
      cachedSigMeta: null,
      cachedReplySig: '',
      cachedLegacyImageReplySig: '',
      hasNonBookkeepingStepAfterLastAssistant: false,
      stepCount: 0,
      lastStepIndex: null,
      lastStepType: null,
      detectedModelRaw: null,
      detectedModelMs: 0,
      detectedModelStepIndex: -1,
      turnFirstModelRaw: null,
      turnFirstModelMs: 0,
      turnModelHistory: [],
      prevTurnFirstModelRaw: null,
      detectedMode: null,
      activeFocus: null,
      taskSteps: [],
      lastProgressUpdatedMs: 0,
      unansweredQuestion: null,
      pendingToolBatch: null, // { ownerIndex, toolStartOffset, meta, cursor }
      pendingError: null, // { stepIdx, text, createdAt, isRetryAttempt, isExplicitCancel }
      workspaceScores: new Map(),
      candidateRoots,
      candidatePrefixes: candidateRoots.map((r) => ({ root: r, prefix: r + sep })),
    };
  }

  #cloneTranscriptState(state) {
    return {
      ...state,
      mergedItems: state.mergedItems.slice(),
      spawnedSubagents: state.spawnedSubagents.slice(),
      turnPendingTasks: new Map(state.turnPendingTasks),
      turnPendingSubagents: new Map(state.turnPendingSubagents),
      taskSteps: state.taskSteps.slice(),
      pendingToolBatch: state.pendingToolBatch
        ? {
            ownerIndex: state.pendingToolBatch.ownerIndex,
            toolStartOffset: state.pendingToolBatch.toolStartOffset,
            meta: state.pendingToolBatch.meta,
            cursor: state.pendingToolBatch.cursor,
          }
        : null,
      pendingError: state.pendingError ? { ...state.pendingError } : null,
      workspaceScores: new Map(state.workspaceScores),
    };
  }

  #consumeTranscriptBuffer(state, buf, convDir, cowMode) {
    const clonedIndices = cowMode ? new Set() : null;
    const ensureMutableItem = (idx) => {
      if (!cowMode || clonedIndices.has(idx)) return state.mergedItems[idx];
      const orig = state.mergedItems[idx];
      const cloned = {
        ...orig,
        toolCalls: orig.toolCalls.map((t) => ({ ...t })),
        attachments: Array.isArray(orig.attachments) ? orig.attachments.slice() : [],
        ...(Array.isArray(orig.segments) ? { segments: orig.segments.map((s) => ({ ...s })) } : {}),
      };
      state.mergedItems[idx] = cloned;
      clonedIndices.add(idx);
      return cloned;
    };

    const commitErrorToState = (err) => {
      if (!err) return;
      const errText = err.text || '执行过程中出现错误';
      state.activeFocus = null;
      state.lastPreviewSource = {
        kind: 'raw',
        text: errText,
        collapseSpaces: false,
      };
      const errMs = err.createdAt ? Date.parse(err.createdAt) : 0;
      if (Number.isFinite(errMs) && errMs > 0) {
        if (errMs > state.rawLastAssistantReplyMs) {
          state.rawLastAssistantReplyMs = errMs;
        }
      } else {
        state.hasMtimeFallbackReply = true;
      }
      if (err.stepIdx >= state.lastAssistantStepIndex) {
        state.lastAssistantStepIndex = err.stepIdx;
        state.lastAssistantSigMeta = {
          kind: 'error',
          stepIdx: err.stepIdx,
          content: errText,
          attCount: 0,
          legacyContent: null,
        };
        state.hasNonBookkeepingStepAfterLastAssistant = false;
      }
      state.mergedItems.push({
        id: `step-${err.stepIdx}`,
        stepIndex: err.stepIdx,
        role: 'error',
        origin: 'system',
        content: errText,
        thinking: null,
        toolCalls: [],
        attachments: [],
        createdAt: err.createdAt || null,
      });
    };

    const scoreTextForProjects = (str, weight) => {
      if (!str || typeof str !== 'string') return;
      for (const { root, prefix } of state.candidatePrefixes) {
        let idx = str.indexOf(prefix);
        while (idx !== -1) {
          const rest = str.slice(idx + prefix.length);
          const projName = rest.split(/[/\s"'`\\]/)[0];
          if (projName && !projName.startsWith('.')) {
            const fullProj = join(root, projName);
            state.workspaceScores.set(fullProj, (state.workspaceScores.get(fullProj) || 0) + weight);
          }
          idx = str.indexOf(prefix, idx + prefix.length);
        }
      }
    };

    const cleanVal = (v) => String(v ?? '').replace(/^"|"$/g, '').trim();
    const bufLen = buf.length;
    let pos = 0;

    while (pos < bufLen) {
      let end = buf.indexOf(0x0a, pos);
      if (end === -1) end = bufLen;
      let lineEnd = end;
      if (lineEnd > pos && buf[lineEnd - 1] === 0x0d) lineEnd -= 1;
      const start = pos;
      pos = end + 1;
      if (lineEnd <= start) continue;

      const trimmed = buf.toString('utf8', start, lineEnd).trim();
      if (!trimmed) continue;

      let step;
      try {
        step = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!step || typeof step !== 'object' || Array.isArray(step)) continue;

      state.stepCount += 1;
      const stepIdx = typeof step.step_index === 'number' ? step.step_index : state.stepCount - 1;
      state.lastStepIndex = stepIdx;
      const createdAt = step.created_at || null;
      if (createdAt) state.lastTimestamp = createdAt;
      const previousStepType = state.lastStepType;
      state.lastStepType = step.type || null;

      if (step.type === 'USER_INPUT') {
        if (state.pendingError) {
          commitErrorToState(state.pendingError);
          state.pendingError = null;
        }
        if (stepIdx > state.lastTriggerStepIndex) {
          state.lastTriggerStepIndex = stepIdx;
        }
        if (stepIdx > state.lastUserTurnStepIndex) {
          state.lastUserTurnStepIndex = stepIdx;
          const uMs = createdAt ? Date.parse(createdAt) || 0 : 0;
          if (uMs > state.lastUserTurnMs) state.lastUserTurnMs = uMs;
        }
        if (state.lastAssistantStepIndex >= 0) {
          state.hasNonBookkeepingStepAfterLastAssistant = true;
        }
        state.pendingToolBatch = null;
        state.unansweredQuestion = null;
        state.activeFocus = null;
        state.taskSteps = [];
        state.turnPendingTasks.clear();
        state.turnPendingSubagents.clear();
        if (state.turnFirstModelRaw) {
          state.prevTurnFirstModelRaw = state.turnFirstModelRaw;
        }
        state.turnFirstModelRaw = null;
        state.turnFirstModelMs = 0;
        state.turnModelHistory = [];
        const rawContent = step.content || '';
        const settings = extractSettingsChanges(rawContent);
        if (settings.modelName) {
          state.detectedModelRaw = settings.modelName;
          state.detectedModelStepIndex = stepIdx;
          const stepMs = createdAt ? Date.parse(createdAt) || 0 : 0;
          if (stepMs > state.detectedModelMs) state.detectedModelMs = stepMs;
          state.turnFirstModelRaw = settings.modelName;
          state.turnFirstModelMs = stepMs;
          state.turnModelHistory.push({ model: settings.modelName, stepIdx });
        }
        const desktopAtts = extractDesktopAttachments(step);
        const text = stripUserWrapper(rawContent);
        if (!text && desktopAtts.length === 0) continue;
        if (text) scoreTextForProjects(text, 2);
        if (!state.firstUserText && text) state.firstUserText = text;
        state.lastPreviewSource = {
          kind: 'raw',
          text: text || `[附件] ${desktopAtts.map((a) => a.name).join('、')}`,
          collapseSpaces: false,
        };

        // Deduplicate if `[AntigravityZ_USER_PROMPT]` SYSTEM_MESSAGE arrived right before USER_INPUT
        const lastIdx = state.mergedItems.length - 1;
        const prevItem = lastIdx >= 0 ? state.mergedItems[lastIdx] : null;
        if (
          prevItem &&
          prevItem.role === 'user' &&
          prevItem.origin === 'ios' &&
            previousStepType === 'SYSTEM_MESSAGE' &&
          isSameUserTurnText(prevItem.content, text)
        ) {
          const mutPrev = ensureMutableItem(lastIdx);
          mutPrev.stepIndex = stepIdx;
          mutPrev.createdAt = createdAt || mutPrev.createdAt;
          if (desktopAtts.length > 0 && (!mutPrev.attachments || mutPrev.attachments.length === 0)) {
            mutPrev.attachments = desktopAtts;
          }
          continue;
        }

        state.mergedItems.push({
          id: `step-${stepIdx}`,
          stepIndex: stepIdx,
          role: 'user',
          origin: step.source === 'USER_EXPLICIT' ? 'desktop' : 'ios',
          content: text,
          thinking: null,
          toolCalls: [],
          attachments: desktopAtts,
          createdAt,
        });
      } else if (step.type === 'SYSTEM_MESSAGE') {
        if (stepIdx > state.lastTriggerStepIndex) {
          state.lastTriggerStepIndex = stepIdx;
        }
        const sysContent = String(step.content || '');
        const mobile = extractMobilePrompt(sysContent, this.silentPromptMarkers);
        if (mobile && mobile.text) {
          if (stepIdx > state.lastUserTurnStepIndex) {
            state.lastUserTurnStepIndex = stepIdx;
          }
          if (state.pendingError) {
            commitErrorToState(state.pendingError);
            state.pendingError = null;
          }
          if (state.lastAssistantStepIndex >= 0) {
            state.hasNonBookkeepingStepAfterLastAssistant = true;
          }
          state.pendingToolBatch = null;
          state.unansweredQuestion = null;
          state.activeFocus = null;
          state.taskSteps = [];
          state.turnPendingTasks.clear();
          state.turnPendingSubagents.clear();
          if (state.turnFirstModelRaw) {
            state.prevTurnFirstModelRaw = state.turnFirstModelRaw;
          }
          state.turnFirstModelRaw = null;
          state.turnFirstModelMs = 0;
          state.turnModelHistory = [];
          if (mobile.mode) state.detectedMode = mobile.mode;
          if (!state.firstUserText && !mobile.isControlOnly) state.firstUserText = mobile.text;
          state.lastPreviewSource = {
            kind: 'raw',
            text: mobile.text,
            collapseSpaces: false,
          };

          // Deduplicate when PreInvocation hook injected `USER_INPUT` right BEFORE `[AntigravityZ_USER_PROMPT]` SYSTEM_MESSAGE!
          const lastIdx = state.mergedItems.length - 1;
          const prevItem = lastIdx >= 0 ? state.mergedItems[lastIdx] : null;
          if (
            prevItem &&
            prevItem.role === 'user' &&
            isSameUserTurnText(prevItem.content, mobile.text)
          ) {
            const mutPrev = ensureMutableItem(lastIdx);
            if (mobile.clientMessageId) {
              mutPrev.id = mobile.clientMessageId;
            }
            mutPrev.origin = 'ios';
            mutPrev.content = mobile.text;
            mutPrev.stepIndex = stepIdx;
            mutPrev.createdAt = createdAt || mutPrev.createdAt;
            continue;
          }

          state.mergedItems.push({
            id: mobile.clientMessageId || `step-${stepIdx}`,
            stepIndex: stepIdx,
            role: 'user',
            origin: 'ios',
            content: mobile.text,
            thinking: null,
            toolCalls: [],
            attachments: [],
            createdAt,
          });
        } else if (state.turnPendingTasks.size > 0 || state.turnPendingSubagents.size > 0) {
          // Track completion of background tasks & subagents launched during the active turn.
          // Ignore periodic "still running after Ns" heartbeat notices so an actually running task stays tracked.
          const isStillRunningNotice = /Background command is still running after/i.test(sysContent);
          const senderMatch = /\bsender=([^\s\n]+)/.exec(sysContent);
          if (senderMatch && !isStillRunningNotice) {
            state.turnPendingTasks.delete(senderMatch[1]);
            state.turnPendingSubagents.delete(senderMatch[1]);
          }
          if (state.turnPendingTasks.size > 0) {
            const taskDoneMatch =
              /Task id "([^"]+)"\s+(?:finished|failed|cancelled|canceled|killed|stopped|exited)/i.exec(sysContent);
            if (taskDoneMatch) {
              state.turnPendingTasks.delete(taskDoneMatch[1]);
            }
          }
        }
      } else if (step.type === 'PLANNER_RESPONSE') {
        // Any subsequent PLANNER_RESPONSE (even tool-only) proves same-turn recovery from a deferred retry error.
        if (state.pendingError) {
          state.pendingError = null;
        }
        if (typeof step.model === 'string' && step.model.trim()) {
          const stepModel = step.model.trim();
          const stepMs = createdAt ? Date.parse(createdAt) || 0 : 0;
          if (!state.turnFirstModelRaw) {
            state.turnFirstModelRaw = stepModel;
            state.turnFirstModelMs = stepMs;
          }
          state.detectedModelRaw = stepModel;
          state.detectedModelStepIndex = stepIdx;
          if (stepMs > state.detectedModelMs) state.detectedModelMs = stepMs;
          // Keep the latest stepIdx per unique model in the current turn so long alternating
          // executor sequences (e.g. Helium <-> M559) can NEVER evict an earlier concrete planner!
          const existingHistIdx = state.turnModelHistory.findIndex((e) => e.model === stepModel);
          if (existingHistIdx !== -1) {
            state.turnModelHistory.splice(existingHistIdx, 1);
          }
          state.turnModelHistory.push({ model: stepModel, stepIdx });
          if (state.turnModelHistory.length > 32) state.turnModelHistory.shift();
        }
        const rawToolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        const batchMeta = [];
        const mappedTools = rawToolCalls.map((tc, i) => {
          const args = tc?.args || {};
          const tName = tc?.name || 'tool';
          const rawDaemon = args.IsDaemon;
          const isDaemon = rawDaemon === true || cleanVal(rawDaemon).toLowerCase() === 'true';
          const parsedFocus = tName === 'update_focus' ? parseUpdateFocusArgs(args) : null;
          const parsedSteps = tName === 'update_steps' ? parseUpdateStepsArgs(args) : null;
          batchMeta.push({ isDaemon, parsedFocus, parsedSteps });
          if (args.Path) {
            const cleanPath = cleanVal(args.Path);
            const weight = (tName === 'write_file' || tName === 'edit_file') ? 5 : (tName === 'run_command' ? 3 : 1);
            scoreTextForProjects(cleanPath, weight);
          }
          if (args.CommandLine) scoreTextForProjects(String(args.CommandLine), 3);

          if (tName === 'manage_task' && cleanVal(args.Action) === 'kill') {
            const killId = cleanVal(args.TaskId);
            if (killId) state.turnPendingTasks.delete(killId);
          }
          if (tName === 'manage_subagents') {
            const act = cleanVal(args.Action);
            if (act === 'kill_all') {
              state.turnPendingSubagents.clear();
            } else if (act === 'kill' && Array.isArray(args.ConversationIds)) {
              for (const cid of args.ConversationIds) {
                state.turnPendingSubagents.delete(cleanVal(cid));
              }
            }
          }

          if (tName === 'ask_question') {
            const parsedQ = parseAskQuestionArgs(args);
            if (parsedQ) {
              state.unansweredQuestion = {
                id: tc?.id || `ask-${stepIdx}-${i}`,
                kind: 'question',
                title: '等待你的确认',
                prompt: parsedQ.question,
                options: parsedQ.options,
                multiSelect: parsedQ.multiSelect,
                questions: parsedQ.questions,
              };
            }
          }
          if (tName === 'invoke_subagent') {
            state.spawnedSubagents.push({
              role: cleanVal(args.Role || 'Subagent'),
              typeName: cleanVal(args.TypeName || 'subagent'),
            });
          }
          return {
            id: tc?.id || `tc-${stepIdx}-${i}`,
            name: tName,
            summary: summarizeToolArgs(tName, args),
            status: 'done',
            outputPreview: '',
          };
        });

        const rawAssistantContent = typeof step.content === 'string' ? step.content.trim() : '';
        const { cleanedContent: rawExtractedContent, legacyContent: rawLegacyContent, attachments: assistantAtts } = extractAssistantInlineImages(
          rawAssistantContent,
          convDir,
          step.media
        );
        const thinking = typeof step.thinking === 'string' ? step.thinking.trim() : '';
        const { displayContent: rawDisplayContent, leakedTail: rawLeakedTail } = sanitizeAssistantLeakedTail(rawExtractedContent);
        if (state.turnPendingTasks.size > 0 || state.turnPendingSubagents.size > 0) {
          const embeddedSystemText = rawLeakedTail || (rawAssistantContent.includes('<SYSTEM_MESSAGE>') ? rawAssistantContent : '');
          if (embeddedSystemText) {
            // Antigravity occasionally concatenates a background-task completion <SYSTEM_MESSAGE> onto the tail
            // of the previous PLANNER_RESPONSE instead of emitting a standalone SYSTEM_MESSAGE step.
            for (const m of embeddedSystemText.matchAll(
              /Task id "([^"]+)"\s+(?:finished|failed|cancelled|canceled|killed|stopped|exited)/gi
            )) {
              if (m[1]) state.turnPendingTasks.delete(m[1]);
            }
            for (const m of embeddedSystemText.matchAll(
              /\bsender=([^\s\n]+)[\s\S]{0,180}?(?:finished|failed|cancelled|canceled|killed|stopped|exited)/gi
            )) {
              if (m[1]) {
                state.turnPendingTasks.delete(m[1]);
                state.turnPendingSubagents.delete(m[1]);
              }
            }
          }
        }

        const isSilentReply = assistantAtts.length === 0 && this.isSilentReply(rawDisplayContent);
        if (isSilentReply && mappedTools.length === 0) {
          if (stepIdx >= state.lastNoReplyStepIndex) {
            state.lastNoReplyStepIndex = stepIdx;
          }
          state.activeFocus = null;
          state.pendingToolBatch = null;
          // If this silent reply turn previously pushed an empty tool-only assistant bubble
          // after the current trigger step, drop that orphan bubble too so no blank turn lingers.
          const lastIdx = state.mergedItems.length - 1;
          const prev = lastIdx >= 0 ? state.mergedItems[lastIdx] : null;
          if (
            prev &&
            prev.role === 'assistant' &&
            !prev.content &&
            (!prev.attachments || prev.attachments.length === 0) &&
            prev.stepIndex > state.lastTriggerStepIndex
          ) {
            state.mergedItems.pop();
            if (clonedIndices) clonedIndices.delete(lastIdx);
          }
          continue;
        }

        const content = isSilentReply ? '' : rawExtractedContent;
        const legacyContent = isSilentReply ? null : rawLegacyContent;
        const displayContent = isSilentReply ? '' : rawDisplayContent;
        const leakedTail = isSilentReply ? null : rawLeakedTail;

        if (content || assistantAtts.length > 0) {
          const replyMs = createdAt ? Date.parse(createdAt) : 0;
          if (Number.isFinite(replyMs) && replyMs > 0) {
            if (replyMs > state.rawLastAssistantReplyMs) {
              state.rawLastAssistantReplyMs = replyMs;
            }
          } else {
            state.hasMtimeFallbackReply = true;
          }
          if (stepIdx >= state.lastAssistantStepIndex) {
            state.lastAssistantStepIndex = stepIdx;
            state.lastAssistantSigMeta = {
              kind: 'assistant',
              stepIdx,
              content,
              attCount: assistantAtts.length,
              legacyContent,
            };
            state.hasNonBookkeepingStepAfterLastAssistant = false;
          }
        } else if (mappedTools.length > 0 && state.lastAssistantStepIndex >= 0) {
          state.hasNonBookkeepingStepAfterLastAssistant = true;
        }
        if (displayContent) {
          state.lastPreviewSource = {
            kind: 'raw',
            text: displayContent,
            collapseSpaces: true,
          };
        } else if (assistantAtts.length > 0) {
          state.lastPreviewSource = {
            kind: 'raw',
            text: `[图片] ${assistantAtts.map((a) => a.name).join('、')}`,
            collapseSpaces: false,
          };
        } else if (leakedTail !== null) {
          state.lastPreviewSource = {
            kind: 'literal',
            text: LEAKED_ASSISTANT_PREVIEW_FALLBACK,
          };
        }

        const isTurnFinal = mappedTools.length === 0 && (Boolean(content) || assistantAtts.length > 0);
        const hasVisibleBody = Boolean(content) || assistantAtts.length > 0;
        if (isTurnFinal) {
          state.activeFocus = null;
        }

        const lastIdx = state.mergedItems.length - 1;
        const prev = lastIdx >= 0 ? state.mergedItems[lastIdx] : null;
        let ownerIndex;
        let toolStartOffset;
        if (
          prev &&
          prev.role === 'assistant' &&
          !prev.content &&
          (!prev.attachments || prev.attachments.length === 0)
        ) {
          const mutPrev = ensureMutableItem(lastIdx);
          if (thinking) {
            mutPrev.thinking = mutPrev.thinking ? `${mutPrev.thinking}\n\n${thinking}` : thinking;
          }
          toolStartOffset = mutPrev.toolCalls.length;
          if (hasVisibleBody) {
            mutPrev.preContentToolCount = toolStartOffset;
          }
          if (mappedTools.length > 0) {
            mutPrev.toolCalls.push(...mappedTools);
          }
          if (thinking || mappedTools.length > 0 || hasVisibleBody) {
            if (!Array.isArray(mutPrev.segments)) mutPrev.segments = [];
            mutPrev.segments.push({
              stepIndex: stepIdx,
              ...(thinking ? { thinking } : {}),
              toolStart: toolStartOffset,
              toolCount: mappedTools.length,
              ...(hasVisibleBody ? { hasContent: true } : {}),
            });
          }
          if (content) mutPrev.content = content;
          if (assistantAtts.length > 0) {
            mutPrev.attachments = [...(mutPrev.attachments || []), ...assistantAtts];
          }
          mutPrev.isTurnFinal = Boolean(isTurnFinal);
          mutPrev.stepIndex = stepIdx;
          mutPrev.createdAt = createdAt || mutPrev.createdAt;
          ownerIndex = lastIdx;
        } else {
          ownerIndex = state.mergedItems.length;
          toolStartOffset = 0;
          const initialSegments =
            thinking || mappedTools.length > 0 || hasVisibleBody
              ? [
                  {
                    stepIndex: stepIdx,
                    ...(thinking ? { thinking } : {}),
                    toolStart: 0,
                    toolCount: mappedTools.length,
                    ...(hasVisibleBody ? { hasContent: true } : {}),
                  },
                ]
              : undefined;
          state.mergedItems.push({
            id: `step-${stepIdx}`,
            stepIndex: stepIdx,
            role: 'assistant',
            origin: 'agent',
            content,
            ...(legacyContent !== null ? { legacyContent } : {}),
            thinking: thinking || null,
            toolCalls: mappedTools,
            ...(hasVisibleBody ? { preContentToolCount: 0 } : {}),
            ...(initialSegments ? { segments: initialSegments } : {}),
            attachments: assistantAtts,
            isTurnFinal,
            createdAt,
          });
        }
        state.pendingToolBatch = mappedTools.length > 0
          ? { ownerIndex, toolStartOffset, meta: batchMeta, cursor: 0 }
          : null;
      } else if (step.type === 'GENERIC') {
        const out = String(step.content || '').trim();
        if (state.turnPendingTasks.size > 0 && out) {
          for (const re of [
            /Wait cancelled\s*\(\s*task\s+([^\s),]+)/gi,
            /Task\s+(?:id\s+)?"([^"]+)"\s+(?:finished|failed|cancelled|canceled|killed|stopped|exited)/gi,
            /\bTask\s+([0-9a-zA-Z_-]+\/task-\d+)\s+(?:finished|failed|cancelled|canceled|killed|stopped|exited)/gi,
          ]) {
            for (const match of out.matchAll(re)) {
              if (match[1]) state.turnPendingTasks.delete(match[1]);
            }
          }
        }
        if (state.pendingToolBatch) {
          if (state.lastAssistantStepIndex >= 0) {
            state.hasNonBookkeepingStepAfterLastAssistant = true;
          }
          const batch = state.pendingToolBatch;
          const toolIdx = batch.toolStartOffset + batch.cursor;
          const ownerItem = state.mergedItems[batch.ownerIndex];
          const existingTool = ownerItem?.toolCalls?.[toolIdx];
          const targetMeta = batch.meta?.[batch.cursor] || { isDaemon: false };
          if (existingTool) {
            const mutOwner = ensureMutableItem(batch.ownerIndex);
            const targetTool = mutOwner.toolCalls[toolIdx];
            targetTool.outputPreview = safeTruncate(out, 600);
            targetTool.status = step.status === 'ERROR' ? 'error' : 'done';
            if (step.status !== 'ERROR') {
              const stepMs = createdAt ? Date.parse(createdAt) || 0 : 0;
              if (targetMeta.parsedFocus) {
                state.activeFocus = targetMeta.parsedFocus;
                if (stepMs > state.lastProgressUpdatedMs) state.lastProgressUpdatedMs = stepMs;
              }
              if (targetMeta.parsedSteps) {
                state.taskSteps = targetMeta.parsedSteps;
                if (stepMs > state.lastProgressUpdatedMs) state.lastProgressUpdatedMs = stepMs;
              }
            }
            if (targetTool.name === 'ask_question' && step.status === 'DONE') {
              state.unansweredQuestion = null;
            }
            if (targetTool.name === 'invoke_subagent') {
              const convMatch = /conversationId["\s:=]+([0-9a-f-]{36})/i.exec(out);
              if (convMatch) {
                targetTool.subagentConversationId = convMatch[1];
                const parsedMs = createdAt ? Date.parse(createdAt) : 0;
                state.turnPendingSubagents.set(convMatch[1], Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : null);
              }
            }
            const isAsyncBgTool =
              targetTool.name === 'run_command' ||
              targetTool.name === 'run_workflow' ||
              targetTool.name === 'schedule';
            if (!targetMeta.isDaemon && isAsyncBgTool) {
              const bgTaskMatch = /^Tool is running as a background task with task id:\s*([^\s\n]+)/im.exec(out);
              if (bgTaskMatch) {
                const parsedMs = createdAt ? Date.parse(createdAt) : 0;
                state.turnPendingTasks.set(bgTaskMatch[1], Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : null);
              } else if (
                step.status === 'RUNNING' &&
                (targetTool.name === 'run_command' || targetTool.name === 'run_workflow')
              ) {
                const parsedMs = createdAt ? Date.parse(createdAt) : 0;
                state.turnPendingTasks.set(`step-${stepIdx}`, Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : null);
              }
            }
            batch.cursor += 1;
          }
        }
      } else if (step.type === 'ERROR_MESSAGE' || step.status === 'ERROR') {
        const errText = extractStepErrorText(step);
        const isExplicitCancel = EXPLICIT_CANCEL_ERROR_RE.test(errText);
        const isRetryAttempt = TRANSIENT_RETRY_ERROR_RE.test(errText);
        const errCandidate = {
          stepIdx,
          text: errText,
          createdAt,
          isRetryAttempt,
          isExplicitCancel,
        };
        // Explicit user cancel/interrupt or non-retry fatal status==='ERROR' commits immediately;
        // transient API retries (`API error (attempt N)`) and non-cancel DONE error notices stay as
        // a deferred candidate so same-turn recovery clears them cleanly without corrupting focus,
        // preview, read cursors, or emitting transient red error bars.
        const isImmediateTerminal = !isRetryAttempt && (isExplicitCancel || step.status === 'ERROR');
        if (isImmediateTerminal) {
          state.pendingError = null;
          commitErrorToState(errCandidate);
        } else {
          state.pendingError = errCandidate;
        }
      }
    }
  }

  #finalizeTranscriptState(state, mtimeMs) {
    let lastPreview = '';
    if (state.lastPreviewSource) {
      if (state.cachedPreviewSource === state.lastPreviewSource) {
        lastPreview = state.cachedPreviewValue;
      } else {
        const src = state.lastPreviewSource;
        if (src.kind === 'literal') {
          lastPreview = src.text;
        } else if (src.collapseSpaces) {
          lastPreview = safeTruncate(stripInlineAttachmentMarkdown(src.text).replace(/\s+/g, ' '), 140);
        } else {
          lastPreview = safeTruncate(stripInlineAttachmentMarkdown(src.text), 140);
        }
        state.cachedPreviewSource = src;
        state.cachedPreviewValue = lastPreview;
      }
    }

    let lastAssistantReplySig = '';
    let lastAssistantLegacyImageReplySig = '';
    if (state.lastAssistantSigMeta) {
      if (state.cachedSigMeta === state.lastAssistantSigMeta) {
        lastAssistantReplySig = state.cachedReplySig;
        lastAssistantLegacyImageReplySig = state.cachedLegacyImageReplySig;
      } else {
        const meta = state.lastAssistantSigMeta;
        if (meta.kind === 'assistant') {
          lastAssistantReplySig = assistantReplySignature(meta.stepIdx, meta.content, meta.attCount);
          lastAssistantLegacyImageReplySig = meta.legacyContent === null
            ? ''
            : assistantReplySignature(meta.stepIdx, meta.legacyContent, meta.attCount);
        } else if (meta.kind === 'error') {
          lastAssistantReplySig = errorReplySignature(meta.stepIdx, meta.content);
          lastAssistantLegacyImageReplySig = '';
        }
        state.cachedSigMeta = meta;
        state.cachedReplySig = lastAssistantReplySig;
        state.cachedLegacyImageReplySig = lastAssistantLegacyImageReplySig;
      }
    }

    let inferredWorkspace = null;
    let bestScore = 0;
    for (const [projPath, sc] of state.workspaceScores.entries()) {
      if (sc > bestScore) {
        bestScore = sc;
        inferredWorkspace = projPath;
      }
    }

    const nowMs = Date.now();
    const pendingTaskStartedTimes = [...state.turnPendingTasks.values()].map((t) =>
      Number.isFinite(t) && t > 0 ? t : mtimeMs
    );
    const pendingSubagentStartedTimes = [...state.turnPendingSubagents.values()].map((t) =>
      Number.isFinite(t) && t > 0 ? t : mtimeMs
    );
    const pendingTaskCount = pendingTaskStartedTimes.filter((t) => nowMs - t < MAX_PENDING_TASK_AGE_MS).length;
    const pendingSubagentCount = pendingSubagentStartedTimes.filter((t) => nowMs - t < MAX_PENDING_TASK_AGE_MS).length;
    const hasPendingBackgroundTasks = pendingTaskCount > 0 || pendingSubagentCount > 0;

    let lastAssistantReplyMs = state.hasMtimeFallbackReply
      ? Math.max(state.rawLastAssistantReplyMs, mtimeMs)
      : state.rawLastAssistantReplyMs;

    const MAX_TURN_GENERATION_MS = 20 * 60 * 1000;
    if (
      state.lastAssistantStepIndex >= 0 &&
      state.lastStepIndex === state.lastAssistantStepIndex &&
      !state.hasNonBookkeepingStepAfterLastAssistant &&
      mtimeMs > lastAssistantReplyMs &&
      mtimeMs - lastAssistantReplyMs <= MAX_TURN_GENERATION_MS
    ) {
      lastAssistantReplyMs = mtimeMs;
    }

    return {
      items: state.mergedItems.slice(),
      firstUserText: state.firstUserText,
      lastPreview,
      lastTimestamp: state.lastTimestamp,
      lastAssistantReplyMs,
      lastAssistantStepIndex: state.lastAssistantStepIndex,
      lastTriggerStepIndex: state.lastTriggerStepIndex,
      lastUserTurnStepIndex: state.lastUserTurnStepIndex,
      lastUserTurnMs: state.lastUserTurnMs,
      lastNoReplyStepIndex: state.lastNoReplyStepIndex,
      lastAssistantReplySig,
      lastAssistantLegacyImageReplySig,
      stepCount: state.stepCount,
      lastStepIndex: state.lastStepIndex,
      lastStepType: state.lastStepType,
      inferredWorkspace,
      detectedModelRaw: state.detectedModelRaw,
      detectedModelMs: state.detectedModelMs,
      detectedModelStepIndex: state.detectedModelStepIndex,
      turnFirstModelRaw: state.turnFirstModelRaw,
      turnFirstModelMs: state.turnFirstModelMs,
      turnModelHistory: state.turnModelHistory.slice(),
      prevTurnFirstModelRaw: state.prevTurnFirstModelRaw,
      detectedMode: state.detectedMode,
      activeFocus: state.activeFocus,
      taskSteps: state.taskSteps.slice(),
      lastProgressUpdatedMs: state.lastProgressUpdatedMs,
      unansweredQuestion: state.unansweredQuestion,
      spawnedSubagents: state.spawnedSubagents.slice(),
      hasPendingBackgroundTasks,
      pendingTaskCount,
      pendingSubagentCount,
      pendingTaskStartedTimes,
      pendingSubagentStartedTimes,
      hasNonBookkeepingStepAfterLastAssistant: state.hasNonBookkeepingStepAfterLastAssistant,
      pendingError: state.pendingError ? { ...state.pendingError } : null,
      mtimeMs,
    };
  }

  parseTranscript(convDir) {
    const emptyResult = {
      items: [],
      firstUserText: '',
      lastPreview: '',
      lastTimestamp: null,
      lastAssistantReplyMs: 0,
      lastAssistantStepIndex: -1,
      lastTriggerStepIndex: -1,
      lastUserTurnStepIndex: -1,
      lastUserTurnMs: 0,
      lastNoReplyStepIndex: -1,
      lastAssistantReplySig: '',
      lastAssistantLegacyImageReplySig: '',
      stepCount: 0,
      lastStepIndex: null,
      lastStepType: null,
      inferredWorkspace: null,
      detectedModelRaw: null,
      detectedModelMs: 0,
      detectedModelStepIndex: -1,
      turnFirstModelRaw: null,
      turnFirstModelMs: 0,
      turnModelHistory: [],
      prevTurnFirstModelRaw: null,
      detectedMode: null,
      activeFocus: null,
      taskSteps: [],
      lastProgressUpdatedMs: 0,
      unansweredQuestion: null,
      spawnedSubagents: [],
      hasPendingBackgroundTasks: false,
      pendingTaskCount: 0,
      pendingSubagentCount: 0,
      pendingTaskStartedTimes: [],
      pendingSubagentStartedTimes: [],
      hasNonBookkeepingStepAfterLastAssistant: false,
      pendingError: null,
      mtimeMs: 0,
    };
    const found = this.#findTranscriptWithStat(convDir);
    if (!found) return emptyResult;
    const { tPath, st } = found;
    const size = Number(st.size);
    const mtimeMs = Number(st.mtimeNs) / 1e6;

    const cached = this.transcriptCache.get(tPath);
    if (
      cached &&
      cached.ino === st.ino &&
      cached.dev === st.dev &&
      cached.mtimeNs === st.mtimeNs &&
      cached.size === size
    ) {
      return cached.parsed;
    }

    // Fast path: incremental byte-offset tail parse for append-only growth!
    if (
      cached &&
      cached.state &&
      cached.committedOffset > 0 &&
      cached.ino === st.ino &&
      cached.dev === st.dev &&
      size > cached.committedOffset
    ) {
      const prevOff = cached.committedOffset;
      const tailLen = cached.tailSig.length;
      const deltaLen = size - prevOff;
      let canIncremental = true;
      let tailAndDeltaBuf = null;
      let fd = -1;
      try {
        fd = openSync(tPath, 'r');
        const headBuf = Buffer.allocUnsafe(cached.headSig.length);
        if (!readExactAt(fd, headBuf, headBuf.length, 0) || !headBuf.equals(cached.headSig)) {
          canIncremental = false;
        }
        if (canIncremental && cached.midSig) {
          const midBuf = Buffer.allocUnsafe(cached.midSig.length);
          if (!readExactAt(fd, midBuf, midBuf.length, cached.midOffset) || !midBuf.equals(cached.midSig)) {
            canIncremental = false;
          }
        }
        if (canIncremental) {
          tailAndDeltaBuf = Buffer.allocUnsafe(tailLen + deltaLen);
          if (
            !readExactAt(fd, tailAndDeltaBuf, tailLen + deltaLen, prevOff - tailLen) ||
            !tailAndDeltaBuf.subarray(0, tailLen).equals(cached.tailSig)
          ) {
            canIncremental = false;
          }
        }
      } catch {
        canIncremental = false;
      } finally {
        if (fd !== -1) {
          try {
            closeSync(fd);
          } catch {
            // Ignore close error
          }
        }
      }

      if (canIncremental && tailAndDeltaBuf) {
        const deltaBuf = tailAndDeltaBuf.subarray(tailLen);
        const lastNl = deltaBuf.lastIndexOf(0x0a);
        if (lastNl >= 0) {
          const committedSlice = deltaBuf.subarray(0, lastNl + 1);
          this.#consumeTranscriptBuffer(cached.state, committedSlice, convDir, true);
          cached.committedOffset = prevOff + lastNl + 1;
          const totalAvail = tailLen + lastNl + 1;
          const newTailLen = Math.min(SIG_EDGE_BYTES, cached.committedOffset, totalAvail);
          cached.tailSig = Buffer.from(tailAndDeltaBuf.subarray(totalAvail - newTailLen, totalAvail));
        }

        let finalState = cached.state;
        if (lastNl < deltaBuf.length - 1) {
          const trailingSlice = deltaBuf.subarray(lastNl + 1);
          finalState = this.#cloneTranscriptState(cached.state);
          this.#consumeTranscriptBuffer(finalState, trailingSlice, convDir, true);
        }

        const parsed = this.#finalizeTranscriptState(finalState, mtimeMs);
        cached.mtimeNs = st.mtimeNs;
        cached.size = size;
        cached.parsed = parsed;
        this.incrementalParseHits += 1;
        return parsed;
      }
    }

    // Full parse path (cold load, truncation, rotation, inode swap, or in-place rewrite)
    let fullBuf;
    try {
      fullBuf = readFileSync(tPath);
    } catch {
      return emptyResult;
    }
    this.fullParseCount += 1;
    const state = this.#createTranscriptState();
    const lastNl = fullBuf.lastIndexOf(0x0a);
    let committedOffset = 0;
    let headSig = null;
    let midOffset = -1;
    let midSig = null;
    let tailSig = null;

    if (lastNl >= 0) {
      committedOffset = lastNl + 1;
      this.#consumeTranscriptBuffer(state, fullBuf.subarray(0, committedOffset), convDir, false);
      const headLen = Math.min(SIG_EDGE_BYTES, committedOffset);
      headSig = Buffer.from(fullBuf.subarray(0, headLen));
      const tailLen = Math.min(SIG_EDGE_BYTES, committedOffset);
      tailSig = Buffer.from(fullBuf.subarray(committedOffset - tailLen, committedOffset));
      if (committedOffset > SIG_EDGE_BYTES * 2) {
        midOffset = Math.floor(committedOffset / 2) - Math.floor(SIG_MID_BYTES / 2);
        midSig = Buffer.from(fullBuf.subarray(midOffset, midOffset + SIG_MID_BYTES));
      }
    }

    let finalState = state;
    if (committedOffset < fullBuf.length) {
      const trailing = fullBuf.subarray(committedOffset);
      if (committedOffset > 0) {
        finalState = this.#cloneTranscriptState(state);
        this.#consumeTranscriptBuffer(finalState, trailing, convDir, true);
      } else {
        this.#consumeTranscriptBuffer(finalState, trailing, convDir, false);
      }
    }

    const parsed = this.#finalizeTranscriptState(finalState, mtimeMs);
    this.transcriptCache.set(tPath, {
      ino: st.ino,
      dev: st.dev,
      mtimeNs: st.mtimeNs,
      size: fullBuf.length,
      committedOffset,
      headSig,
      midOffset,
      midSig,
      tailSig,
      state: committedOffset > 0 ? state : null,
      parsed,
    });
    return parsed;
  }

  #extractPromptFromPermissionsBlob(rawBlob) {
    if (!rawBlob) return '';
    try {
      const buf = Buffer.from(rawBlob);
      const ascii = buf.toString('utf8');
      const matches = ascii.match(/[\x20-\x7e\u4e00-\u9fff]{6,}/g) || [];
      const cleaned = matches
        .map((s) => s.trim())
        .filter((s) => s !== 'command' && !s.startsWith('*.command'));
      if (cleaned.length > 0) {
        cleaned.sort((a, b) => b.length - a.length);
        return safeTruncate(cleaned[0], 180);
      }
    } catch {
      // Ignore malformed blob
    }
    return '';
  }

  #extractWaitingStepDetails(row, matchingInFlight = null) {
    let toolName = matchingInFlight?.name || '';
    let toolSummary = matchingInFlight?.summary || '';
    let commandLine = matchingInFlight?.commandLine || '';
    let targetPath = '';
    let askReason = '';
    let parsedArgs = null;

    if (row?.step_payload) {
      try {
        const rawLatin = Buffer.from(row.step_payload).toString('latin1');
        const rawUtf8 = Buffer.from(row.step_payload).toString('utf8');

        const toolMatch = /call_[0-9A-Za-z_]+[\x00-\x1f]+([a-z][a-z0-9_]{1,40})[\x00-\x1f]+/.exec(rawLatin);
        if (toolMatch?.[1] && !toolName) {
          toolName = toolMatch[1];
        } else if (!toolName && rawUtf8.includes('ask_question')) {
          toolName = 'ask_question';
        }

        const searchFrom = toolName ? Math.max(0, rawUtf8.indexOf(toolName)) : 0;
        const jsonCandidate =
          extractBalancedJsonObject(rawUtf8, searchFrom) ||
          extractBalancedJsonObject(rawUtf8, 0);
        if (jsonCandidate) {
          try {
            parsedArgs = JSON.parse(jsonCandidate);
            if (typeof parsedArgs.toolSummary === 'string' && parsedArgs.toolSummary.trim()) {
              toolSummary = parsedArgs.toolSummary.trim();
            }
            if (typeof parsedArgs.CommandLine === 'string' && parsedArgs.CommandLine.trim()) {
              commandLine = parsedArgs.CommandLine.trim();
            }
            if (typeof parsedArgs.Path === 'string' && parsedArgs.Path.trim()) {
              targetPath = parsedArgs.Path.trim();
            }
          } catch {
            // Ignore partial JSON match
          }
        }

        const askIdx = rawUtf8.indexOf('\x03ask*');
        if (askIdx !== -1) {
          const afterAsk = rawUtf8.slice(askIdx + 5, askIdx + 460);
          const reasonMatch = /([A-Z\u4e00-\u9fff][\x20-\x7e\u4e00-\u9fff]{12,360})/.exec(afterAsk);
          if (reasonMatch?.[1]) {
            askReason = reasonMatch[1].trim();
          }
        }
      } catch {
        // Ignore payload parse errors
      }
    }

    if (toolName === 'ask_question' && parsedArgs) {
      const q = parseAskQuestionArgs(parsedArgs);
      if (q) {
        return {
          id: `ask-step-${row.idx}`,
          kind: 'question',
          title: '等待你的确认',
          prompt: q.question,
          options: q.options,
          multiSelect: q.multiSelect,
          questions: q.questions,
        };
      }
    }

    const decodedPerm = this.#extractPromptFromPermissionsBlob(row?.permissions);
    const primaryTarget = commandLine || targetPath || decodedPerm || toolSummary;
    const promptParts = [];
    if (primaryTarget) promptParts.push(primaryTarget);
    if (askReason && askReason !== primaryTarget) promptParts.push(askReason);

    return {
      id: `perm-step-${row.idx}`,
      kind: 'permission_waiting',
      title: toolSummary ? `等待授权 · ${toolSummary}` : '桌面端等待系统授权',
      prompt: promptParts.join('\n') || '请在电脑端或网页版确认权限请求',
      options: [],
      multiSelect: false,
    };
  }

  /**
   * Authoritative permission-wait check backed directly by Antigravity 2.0's live SQLite trajectory DB
   * (`~/.gemini/antigravity/conversations/<convId>.db`).
   *
   * Verified against live Antigravity 2.0 step state machine:
   * - `status = 1`: PENDING (queued), `status = 2`: RUNNING (including Auto-mode LLM safety check), `status = 3`: DONE.
   * - `status = 9`: `CORTEX_STEP_STATUS_WAITING` ("Waiting for user input.") — entered ONLY when manual user approval
   *   is required! Crucially, `permissions` remains `NULL` while `status = 9` (it is only populated AFTER the user
   *   submits their decision), while `step_payload` already holds the tool args & safety review reason.
   */
  readAuthoritativePermissionWait(convId, convDir, inFlight = null) {
    const state = this.readAuthoritativeStepsState(convId, convDir, inFlight);
    return state.waiting;
  }

  readAuthoritativeStepsState(convId, convDir, inFlight = null) {
    if (!convDir) return { hasDb: false, waiting: null, tailError: null, execMeta: null };
    const appDataDir = resolvePath(convDir, '..', '..');
    const dbPath = join(appDataDir, 'conversations', `${convId}.db`);
    const dbStat = statBigIntSafe(dbPath);
    if (!dbStat) return { hasDb: false, waiting: null, tailError: null, execMeta: null };

    try {
      const now = Date.now();
      const walStat = statBigIntSafe(`${dbPath}-wal`);
      const cacheKey = `${dbStat.ino}:${dbStat.mtimeNs}:${dbStat.size}:${walStat?.ino || 0}:${walStat?.mtimeNs || 0}:${walStat?.size || 0}`;
      const inFlightId = inFlight?.id || null;
      const cached = this.convStepsDbCache.get(dbPath);
      if (cached && cached.key === cacheKey && (cached.waiting === null || cached.inFlightId === inFlightId)) {
        return {
          hasDb: true,
          waiting: cached.waiting,
          tailError: cached.tailError ?? null,
          execMeta: cached.execMeta ?? null,
        };
      }

      let waiting = null;
      let tailError = null;
      let execMeta = null;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        // 1. Authoritative WAITING (status = 9): permission prompt or waiting question
        let row = null;
        try {
          row = db
            .prepare(
              `SELECT idx, status, permissions, step_payload
               FROM steps
               WHERE status = 9
               ORDER BY idx DESC
               LIMIT 1`
            )
            .get();
        } catch {
          row = db
            .prepare(
              `SELECT idx, status, permissions
               FROM steps
               WHERE status = 9
               ORDER BY idx DESC
               LIMIT 1`
            )
            .get();
        }
        if (row) {
          const matchingInFlight = inFlight && inFlight.stepIdx === row.idx ? inFlight : null;
          waiting = this.#extractWaitingStepDetails(row, matchingInFlight);
        }

        // 2. Active ask_question steps live in status = 1 (PENDING) or 2 (RUNNING) while
        // waiting for the user to select an answer in the Antigravity UI! Detect immediately
        // BEFORE the user submits, instead of waiting for post-submit transcript flush.
        let activeQueryFailed = false;
        if (!waiting) {
          let activeRows = [];
          try {
            activeRows = db
              .prepare(
                `SELECT idx, status, permissions, step_payload
                 FROM steps
                 WHERE status IN (1, 2)
                 ORDER BY idx DESC
                 LIMIT 4`
              )
              .all();
          } catch {
            activeQueryFailed = true;
            activeRows = [];
          }
          for (const activeRow of activeRows) {
            if (!activeRow?.step_payload) continue;
            const payloadBuf = Buffer.from(activeRow.step_payload);
            if (!payloadBuf.includes('ask_question')) continue;
            const candidate = this.#extractWaitingStepDetails(activeRow, inFlight);
            if (candidate && candidate.kind === 'question') {
              waiting = candidate;
              break;
            }
          }
        }
        if (!waiting && activeQueryFailed) {
          return { hasDb: false, waiting: null, tailError: null, execMeta: null };
        }

        // 3. Fallback for terminal ERROR_MESSAGE rows (step_type = 17) that Desktop failed to
        // flush into transcript.jsonl / transcript_full.jsonl. Only examine the strictly latest
        // row so historical recovered errors are never re-surfaced.
        try {
          const tailRow = db
            .prepare(
              `SELECT idx, step_type, status, metadata, error_details, step_payload
               FROM steps
               ORDER BY idx DESC
               LIMIT 1`
            )
            .get();
          if (tailRow && tailRow.step_type === 17 && (tailRow.status == null || tailRow.status === 3 || tailRow.status === 4)) {
            tailError = extractTailErrorDetailsFromRow(tailRow);
          }
        } catch {
          // Minimal fixture DBs may omit step_type/metadata/error_details; ignore safely.
        }

        // 4. Latest executor_metadata row reveals whether Antigravity actually ran the latest
        // turn in Orchestrator (`planExecuteConfig`) mode and which planner model led the turn.
        // Keep raw DB facts + contiguous same-regime `backtrackCandidates` in the cache so
        // `resolveModelAndMode` can resolve worker backtracking using live `dynamicFamilies`
        // and current turn boundaries without stale catalog assumptions.
        try {
          const emRow = db
            .prepare(`SELECT idx, data FROM executor_metadata ORDER BY idx DESC LIMIT 1`)
            .get();
          if (emRow) {
            execMeta = extractExecutorMetadataFromRow(emRow);
            const latestLooksLikeWorkerName = Boolean(
              execMeta?.plannerModelName && RAW_ORCHESTRATOR_WORKER_NAME_RE.test(execMeta.plannerModelName)
            );
            if (execMeta && execMeta.hasPlanExecute && (execMeta.isEnumExecutionWorker || latestLooksLikeWorkerName)) {
              const prevStmt = db.prepare(
                `SELECT idx, data FROM executor_metadata WHERE idx < ? ORDER BY idx DESC LIMIT 256`
              );
              const backtrackCandidates = [];
              for (const prevRow of prevStmt.iterate(emRow.idx)) {
                const prevMeta = extractExecutorMetadataFromRow(prevRow);
                if (!prevMeta || !prevMeta.hasPlanExecute) break;
                if (
                  execMeta.executionModelEnum !== null &&
                  prevMeta.executionModelEnum !== null &&
                  prevMeta.executionModelEnum !== execMeta.executionModelEnum
                ) {
                  break;
                }
                if (!prevMeta.isEnumExecutionWorker) {
                  const prevHasAuthoritativeNonWorkerEnum = Boolean(
                    prevMeta.modelEnum !== null &&
                    prevMeta.executionModelEnum !== null &&
                    prevMeta.modelEnum !== prevMeta.executionModelEnum
                  );
                  if (prevMeta.plannerModelName || prevHasAuthoritativeNonWorkerEnum) {
                    backtrackCandidates.push({
                      lastStepIdx: prevMeta.lastStepIdx,
                      modelEnum: prevMeta.modelEnum,
                      plannerModelName: prevMeta.plannerModelName || null,
                      hasAuthoritativeNonWorkerEnum: prevHasAuthoritativeNonWorkerEnum,
                    });
                  }
                  // Stop immediately upon reaching an authoritative non-worker enum planner
                  // (even if its plannerModelName is absent, so a retired/nameless planner is
                  // NEVER skipped in favor of an older row), or a clear non-worker-named planner.
                  if (
                    prevHasAuthoritativeNonWorkerEnum ||
                    (prevMeta.plannerModelName && !RAW_ORCHESTRATOR_WORKER_NAME_RE.test(prevMeta.plannerModelName)) ||
                    backtrackCandidates.length >= 8
                  ) {
                    break;
                  }
                }
              }
              execMeta = {
                ...execMeta,
                backtrackCandidates,
              };
            }
          }
        } catch {
          // Minimal fixture DBs may omit executor_metadata; ignore safely.
        }
      } finally {
        db.close();
      }
      this.convStepsDbCache.set(dbPath, { key: cacheKey, inFlightId, checkedAt: now, waiting, tailError, execMeta });
      return { hasDb: true, waiting, tailError, execMeta };
    } catch {
      return { hasDb: false, waiting: null, tailError: null, execMeta: null };
    }
  }

  readAuthoritativeExecutorMeta(convId, convDir, { includeStepsDb = true } = {}) {
    if (!convDir) return null;
    if (includeStepsDb) {
      return this.readAuthoritativeStepsState(convId, convDir, this.inFlightTools.get(convId) || null).execMeta ?? null;
    }
    const appDataDir = resolvePath(convDir, '..', '..');
    const dbPath = join(appDataDir, 'conversations', `${convId}.db`);
    return this.convStepsDbCache.get(dbPath)?.execMeta ?? null;
  }

  #questionInteractionSignature(interaction) {
    if (!interaction || interaction.kind !== 'question') return '';
    if (Array.isArray(interaction.questions) && interaction.questions.length > 0) {
      return JSON.stringify(
        interaction.questions.map((q) => [
          String(q?.question || '').trim(),
          Array.isArray(q?.options) ? q.options.map((o) => String(o || '').trim()) : [],
          Boolean(q?.multiSelect),
        ])
      );
    }
    return JSON.stringify([
      String(interaction.prompt || '').trim(),
      Array.isArray(interaction.options) ? interaction.options.map((o) => String(o || '').trim()) : [],
      Boolean(interaction.multiSelect),
    ]);
  }

  markInteractionAnsweredOnMobile(convId, interaction, answerText = '', { knownStepId = null } = {}) {
    if (!convId || !interaction || interaction.kind !== 'question') return;
    const rawId = String(interaction.id || '');
    const expectedPrompt = String(interaction.prompt || '').trim();
    const expectedSig = this.#questionInteractionSignature(interaction);
    let stepId = /^ask-step-\d+$/.test(rawId)
      ? rawId
      : (knownStepId && /^ask-step-\d+$/.test(String(knownStepId)) ? String(knownStepId) : null);
    if (!stepId) {
      // Probe live SQLite step ID ONLY when its prompt & questions signature match the answered interaction,
      // so we never accidentally bind to a brand-new question that appeared during the send!
      const convDir = this.convDirById.get(convId) || null;
      if (convDir) {
        const dbState = this.readAuthoritativeStepsState(convId, convDir, null);
        const w = dbState.waiting;
        if (
          w?.kind === 'question' &&
          /^ask-step-\d+$/.test(String(w.id || '')) &&
          String(w.prompt || '').trim() === expectedPrompt &&
          this.#questionInteractionSignature(w) === expectedSig
        ) {
          stepId = w.id;
        }
      }
    }
    this.answeredInteractions.set(convId, {
      id: rawId,
      stepId,
      prompt: expectedPrompt,
      questionsSig: expectedSig,
      answerPreview: safeTruncate(String(answerText || '').trim(), 240),
      answeredAtMs: Date.now(),
    });
  }

  #decoratePendingInteraction(
    convId,
    interaction,
    { allowClearOnNull = true, allowClearOnMismatch = true } = {}
  ) {
    if (!interaction) {
      if (allowClearOnNull) {
        this.answeredInteractions.delete(convId);
      }
      return null;
    }
    if (interaction.kind !== 'question') return interaction;
    const record = this.answeredInteractions.get(convId);
    if (!record) return interaction;
    const curId = String(interaction.id || '');
    const curIsStepId = /^ask-step-\d+$/.test(curId);
    // Exact pinned SQLite step match never expires while that exact step remains open in SQLite.
    const pinnedStepMatches = Boolean(record.stepId && curIsStepId && record.stepId === curId);
    if (!pinnedStepMatches && Date.now() - record.answeredAtMs > 2 * 60 * 60 * 1000) {
      if (allowClearOnMismatch) {
        this.answeredInteractions.delete(convId);
      }
      return interaction;
    }
    // If we already know the authoritative SQLite step ID (`ask-step-<idx>`) for the answered
    // question and SQLite moved straight to a DIFFERENT `ask-step-<idx>` without an intervening
    // null scan, they are guaranteed distinct prompts — NEVER inherit the old answer even if
    // the wording and options are identical!
    if (record.stepId && curIsStepId && record.stepId !== curId) {
      if (allowClearOnMismatch) {
        this.answeredInteractions.delete(convId);
      }
      return interaction;
    }
    // Distinct hook IDs (`tc-ask-1` vs `tc-ask-2`) on the same turn must not collide by text alone.
    const recordIsHookId = Boolean(record.id && !/^ask-step-\d+$/.test(record.id));
    const curIsHookId = Boolean(curId && !curIsStepId);
    if (recordIsHookId && curIsHookId && record.id !== curId) {
      if (allowClearOnMismatch) {
        this.answeredInteractions.delete(convId);
      }
      return interaction;
    }
    const idMatches = pinnedStepMatches || Boolean(record.id && curId && record.id === curId);
    const normPrompt = String(interaction.prompt || '').trim();
    const curSig = this.#questionInteractionSignature(interaction);
    const contentMatches = Boolean(
      !record.stepId &&
      record.prompt &&
      normPrompt &&
      record.prompt === normPrompt &&
      (!record.questionsSig || !curSig || record.questionsSig === curSig)
    );
    if (idMatches || contentMatches) {
      if (curIsStepId && !record.stepId) {
        // Bridge hook inFlight ID -> authoritative SQLite step ID and pin it permanently for this turn.
        record.stepId = curId;
      }
      return {
        ...interaction,
        answeredOnMobile: true,
        answeredPreview: record.answerPreview || null,
      };
    }
    // A brand-new distinct ask_question replaced the previous one; drop the stale answered record
    // ONLY on authoritative reads so non-authoritative transcript/search scans never erase state.
    if (allowClearOnMismatch) {
      this.answeredInteractions.delete(convId);
    }
    return interaction;
  }

  resolvePendingInteraction(convId, parsedTranscript, convDir = null) {
    const inFlight = this.inFlightTools.get(convId);
    if (inFlight) {
      if (inFlight.askQuestion) {
        return this.#decoratePendingInteraction(convId, {
          id: inFlight.id,
          kind: 'question',
          title: '等待你的确认',
          prompt: inFlight.askQuestion.question,
          options: inFlight.askQuestion.options,
          multiSelect: inFlight.askQuestion.multiSelect,
          questions: inFlight.askQuestion.questions,
        });
      }
      if (
        inFlight.stepIdx !== null &&
        parsedTranscript.lastStepIndex !== null &&
        parsedTranscript.lastStepIndex >= inFlight.stepIdx
      ) {
        this.inFlightTools.delete(convId);
      }
    }

    const dbState = this.readAuthoritativeStepsState(convId, convDir, inFlight);
    if (dbState.waiting) {
      return this.#decoratePendingInteraction(convId, dbState.waiting);
    }
    // When the live SQLite steps DB exists and reports NO active waiting/ask_question step,
    // trust SQLite as authoritative so a brief post-submit transcript flush lag NEVER fires
    // a stale ghost notification after the user already answered!
    if (dbState.hasDb) {
      return this.#decoratePendingInteraction(convId, null, { allowClearOnNull: true });
    }

    if (parsedTranscript.unansweredQuestion) {
      return this.#decoratePendingInteraction(convId, parsedTranscript.unansweredQuestion, {
        allowClearOnNull: false,
        allowClearOnMismatch: false,
      });
    }
    // Transient SQLite unavailability/lock without a transcript hit is non-authoritative:
    // preserve any recorded answered state instead of prematurely wiping it.
    return this.#decoratePendingInteraction(convId, null, {
      allowClearOnNull: false,
      allowClearOnMismatch: false,
    });
  }

  setBlockedResourcePaths(paths = []) {
    this.blockedResourcePaths = Array.isArray(paths)
      ? paths.filter((p) => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
      : [];
    this.artifactsCache.clear();
  }

  listArtifacts(convDir, precomputedDirStat = null, convId = null) {
    try {
      const dirStat = precomputedDirStat || statBigIntSafe(convDir);
      if (!dirStat) return [];
      const blockedKey = Array.isArray(this.blockedResourcePaths)
        ? this.blockedResourcePaths.join('\0')
        : '';
      const dirKey = `${dirStat.ino}:${dirStat.mtimeNs}:${blockedKey}`;
      const cached = this.artifactsCache.get(convDir);
      if (cached && cached.dirKey === dirKey) {
        if (cached.mutableFiles.length === 0) return cached.artifacts;
        let allSame = true;
        const sigs = [];
        for (const f of cached.mutableFiles) {
          const st = statBigIntSafe(f.full);
          if (!st) {
            allSame = false;
            break;
          }
          sigs.push(`${st.ino}:${st.mtimeNs}:${st.size}`);
        }
        if (allSame && sigs.join('|') === cached.mutableFilesKey) {
          return cached.artifacts;
        }
      }

      const resolvedConvId = convId || basename(convDir);
      const stateDir = this.metaStore?.stateDir || null;
      const secret = this.metaStore?.getHookSecret?.() || 'levity-resource-scope';
      const entries = readdirSync(convDir, { withFileTypes: true });
      const artifacts = [];
      const allFiles = [];
      const textFiles = [];
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const ext = extname(entry.name).toLowerCase();
        if (!ARTIFACT_EXTS.has(ext)) continue;
        const full = join(convDir, entry.name);
        const secretOpts = { stateDir, blockedPaths: this.blockedResourcePaths || [] };
        if (isBlockedSecretPath(full, null, secretOpts)) continue;
        let realFull = null;
        try {
          realFull = realpathSync(full);
        } catch {
          realFull = null;
        }
        if (realFull && isBlockedSecretPath(full, realFull, secretOpts)) continue;
        const st = statBigIntSafe(full);
        if (!st) continue;
        let resourceId = null;
        if (this.resourceIdProvider) {
          resourceId = this.resourceIdProvider(resolvedConvId, full);
        } else if (realFull) {
          resourceId = computeResourceId(resolvedConvId, realFull, secret);
        }
        const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.svg'].includes(ext);
        const sig = `${st.ino}:${st.mtimeNs}:${st.size}`;
        const fileMeta = { full, sig };
        allFiles.push(fileMeta);
        if (!isImage) textFiles.push(fileMeta);
        artifacts.push({
          name: entry.name,
          relativePath: entry.name,
          ...(resourceId ? { resourceId } : {}),
          ext,
          kind: isImage ? 'image' : 'markdown',
          sizeBytes: Number(st.size),
          updatedAt: new Date(Number(st.mtimeNs) / 1e6).toISOString(),
        });
      }
      artifacts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      // For small dirs check all files; for screenshot-heavy dirs only re-stat mutable text artifacts
      // when dir mtimeNs is unchanged (any created/renamed/deleted screenshot changes dirKey).
      const mutableFiles = allFiles.length <= 4 ? allFiles : textFiles;
      if (this.artifactsCache.size > 512) {
        this.artifactsCache.clear();
      }
      this.artifactsCache.set(convDir, {
        dirKey,
        mutableFiles,
        mutableFilesKey: mutableFiles.map((f) => f.sig).join('|'),
        artifacts,
      });
      return artifacts;
    } catch {
      return [];
    }
  }

  async resolveMetadata(convId) {
    const now = Date.now();
    const cached = this.metadataCache.get(convId);
    if (cached) {
      const ttl = cached.meta ? 600_000 : 300_000;
      if (now - cached.fetchedAt < ttl) {
        return cached.meta;
      }
    }
    if (!this.agentController) return null;
    try {
      const meta = await this.agentController.getConversationMetadata(convId);
      if (this.metadataCache.size > 1024 && !this.metadataCache.has(convId)) {
        this.metadataCache.clear();
      }
      this.metadataCache.set(convId, { fetchedAt: now, meta: meta || null });
      return meta || null;
    } catch {
      return cached?.meta || null;
    }
  }

  evaluatePendingBackgroundTasks(parsedTranscript, dbEntry = null, nowMs = Date.now()) {
    const taskTimes = Array.isArray(parsedTranscript?.pendingTaskStartedTimes)
      ? parsedTranscript.pendingTaskStartedTimes
      : [];
    const subTimes = Array.isArray(parsedTranscript?.pendingSubagentStartedTimes)
      ? parsedTranscript.pendingSubagentStartedTimes
      : [];
    const activeTaskTimes = taskTimes.filter((t) => Number.isFinite(t) && t > 0 && nowMs - t < MAX_PENDING_TASK_AGE_MS);
    const activeSubTimes = subTimes.filter((t) => Number.isFinite(t) && t > 0 && nowMs - t < MAX_PENDING_TASK_AGE_MS);
    if (activeTaskTimes.length === 0 && activeSubTimes.length === 0) {
      return { hasPendingBackgroundTasks: false, pendingTaskCount: 0, pendingSubagentCount: 0 };
    }
    if (dbEntry && dbEntry.status === 'CASCADE_RUN_STATUS_IDLE' && !dbEntry.notFullyIdle) {
      const latestPendingStart = Math.max(0, ...activeTaskTimes, ...activeSubTimes);
      if (!dbEntry.modifiedMs || dbEntry.modifiedMs >= latestPendingStart - 1000) {
        return { hasPendingBackgroundTasks: false, pendingTaskCount: 0, pendingSubagentCount: 0 };
      }
    }
    return {
      hasPendingBackgroundTasks: true,
      pendingTaskCount: activeTaskTimes.length,
      pendingSubagentCount: activeSubTimes.length,
    };
  }

  computeRunState(convId, parsedTranscript, dbEntry = null, pendingInteraction = null) {
    if (pendingInteraction?.kind === 'permission_waiting') {
      return {
        state: 'running',
        activity: 'waiting',
        detail: '桌面端等待系统授权…',
      };
    }
    if (pendingInteraction?.kind === 'question') {
      return {
        state: 'running',
        activity: 'waiting',
        detail: pendingInteraction.answeredOnMobile ? '已提交回答，等待桌面端确认…' : '等待你的确认…',
      };
    }

    const hook = this.liveHooks.get(convId);
    const now = Date.now();
    const pendingBg = this.evaluatePendingBackgroundTasks(parsedTranscript, dbEntry, now);
    const lastItem = parsedTranscript.items[parsedTranscript.items.length - 1];
    const lastItemMs = lastItem?.createdAt ? Date.parse(lastItem.createdAt) || 0 : 0;

    // If Desktop cancelled/interrupted generation (writing an ERROR_MESSAGE like
    // "Error: The stream was interrupted...") or finished a turn-final reply / flipped SQLite
    // explicitly back to IDLE AFTER the last active hook WITHOUT firing a `Stop` hook,
    // expire the stale live hook immediately instead of hanging in `思考中…` for 90s!
    const hookInvalidatedByTerminalTranscript = Boolean(
      hook &&
      hook.activity !== 'idle' &&
      (
        (lastItem?.role === 'error' && (lastItemMs >= hook.updatedAt - 1000 || parsedTranscript.mtimeMs >= hook.updatedAt)) ||
        (lastItem?.role === 'assistant' && lastItem.isTurnFinal && Math.max(lastItemMs, parsedTranscript.lastAssistantReplyMs || 0) > hook.updatedAt + 500 && dbEntry?.status === 'CASCADE_RUN_STATUS_IDLE' && !dbEntry?.notFullyIdle) ||
        (dbEntry?.status === 'CASCADE_RUN_STATUS_IDLE' && !dbEntry?.notFullyIdle && dbEntry?.modifiedMs > hook.updatedAt + 800 && !pendingBg.hasPendingBackgroundTasks)
      )
    );
    if (hookInvalidatedByTerminalTranscript) {
      this.inFlightTools.delete(convId);
      this.liveHooks.set(convId, {
        ...hook,
        hookEventName: 'Stop',
        continuationActive: false,
        activity: 'idle',
        detail: '',
        stoppedAt: now,
        updatedAt: now,
      });
    }

    const effectiveHook = this.liveHooks.get(convId);
    if (effectiveHook && now - effectiveHook.updatedAt < 90_000 && effectiveHook.activity !== 'idle') {
      return {
        state: 'running',
        activity: effectiveHook.activity,
        detail: effectiveHook.detail || '思考中…',
      };
    }
    if (pendingBg.hasPendingBackgroundTasks) {
      const detailMsg =
        pendingBg.pendingSubagentCount > 0 && pendingBg.pendingTaskCount === 0
          ? '等待子代理完成…'
          : '等待后台任务完成…';
      return {
        state: 'running',
        activity: 'working',
        detail: detailMsg,
      };
    }

    const hasNewerUserTurnAfterStop =
      Boolean(effectiveHook?.stoppedAt) &&
      lastItem?.role === 'user' &&
      lastItemMs > effectiveHook.stoppedAt + 200;
    // Antigravity fires the `Stop` hook synchronously BEFORE SQLite flips
    // `conversation_summaries.status` / `not_fully_idle` back to idle (often 1–5s later).
    // Trust a recent non-continuation `Stop` hook (or terminal error/interrupt step) over stale
    // SQLite running flags so `runState`, `lastPreview`, and `hasUnread` flip atomically!
    const hasAuthoritativeRecentStop =
      (
        (Boolean(effectiveHook && effectiveHook.hookEventName === 'Stop' && !effectiveHook.continuationActive) &&
          now - effectiveHook.updatedAt < 15_000) ||
        hookInvalidatedByTerminalTranscript
      ) &&
      !hasNewerUserTurnAfterStop;

    const endedWithNoReply = Boolean(
      typeof parsedTranscript.lastNoReplyStepIndex === 'number' &&
      parsedTranscript.lastNoReplyStepIndex >= 0 &&
      parsedTranscript.lastNoReplyStepIndex > (typeof parsedTranscript.lastTriggerStepIndex === 'number' ? parsedTranscript.lastTriggerStepIndex : -1)
    );
    const hasTerminalAssistantReply = Boolean(
      (lastItem?.role === 'assistant' &&
        lastItem.isTurnFinal &&
        !parsedTranscript.hasNonBookkeepingStepAfterLastAssistant) ||
      (endedWithNoReply && parsedTranscript.lastStepIndex === parsedTranscript.lastNoReplyStepIndex)
    );
    // When SQLite already says CASCADE_RUN_STATUS_IDLE and only `not_fully_idle` remains true
    // (for example, a standing IsDaemon dev server / cron OR a leaked Antigravity background-task
    // handle whose completion notice already landed), do NOT regress a completed reply back to
    // `思考中…` once the 15s Stop grace window expires.
    const hasStaleNotFullyIdleOnly = Boolean(
      dbEntry &&
      dbEntry.status === 'CASCADE_RUN_STATUS_IDLE' &&
      dbEntry.notFullyIdle &&
      !pendingBg.hasPendingBackgroundTasks &&
      hasTerminalAssistantReply
    );

    if (
      !hasAuthoritativeRecentStop &&
      dbEntry &&
      (dbEntry.status === 'CASCADE_RUN_STATUS_RUNNING' || (dbEntry.notFullyIdle && !hasStaleNotFullyIdleOnly))
    ) {
      return {
        state: 'running',
        activity: 'thinking',
        detail: '思考中…',
      };
    }
    const isFreshTurnStep = lastItemMs > 0 ? now - lastItemMs < 25_000 : true;
    const sqliteAuthoritativelyIdleAfterStep = Boolean(
      dbEntry &&
      dbEntry.status === 'CASCADE_RUN_STATUS_IDLE' &&
      !dbEntry.notFullyIdle &&
      (
        (lastItem?.role === 'assistant' && (!lastItemMs || !dbEntry.modifiedMs || dbEntry.modifiedMs >= lastItemMs - 1000)) ||
        (lastItem?.role === 'user' && lastItemMs > 0 && dbEntry.modifiedMs > lastItemMs + 1000)
      )
    );
    if (
      !hasAuthoritativeRecentStop &&
      !sqliteAuthoritativelyIdleAfterStep &&
      !endedWithNoReply &&
      isFreshTurnStep &&
      parsedTranscript.mtimeMs &&
      now - parsedTranscript.mtimeMs < 25_000
    ) {
      if (lastItem && (lastItem.role === 'user' || (lastItem.role === 'assistant' && !lastItem.content))) {
        return {
          state: 'running',
          activity: 'thinking',
          detail: '思考中…',
        };
      }
    }
    if (lastItem?.role === 'error') {
      const isStreamInterrupted = EXPLICIT_CANCEL_ERROR_RE.test(lastItem.content || '');
      if (isStreamInterrupted) {
        return { state: 'idle', activity: 'idle', detail: '' };
      }
      return { state: 'error', activity: 'error', detail: '执行出错' };
    }
    return { state: 'idle', activity: 'idle', detail: '' };
  }

  #materializePendingError(parsed, err) {
    if (!err) return parsed;
    const errText = err.text || '执行过程中出现错误';
    const errMs = err.createdAt ? Date.parse(err.createdAt) : 0;
    let lastAssistantReplyMs = parsed.lastAssistantReplyMs || 0;
    if (Number.isFinite(errMs) && errMs > 0) {
      lastAssistantReplyMs = Math.max(lastAssistantReplyMs, errMs);
    } else if (parsed.mtimeMs > 0) {
      lastAssistantReplyMs = Math.max(lastAssistantReplyMs, parsed.mtimeMs);
    }
    const MAX_TURN_GENERATION_MS = 20 * 60 * 1000;
    if (
      err.stepIdx >= (parsed.lastAssistantStepIndex ?? -1) &&
      parsed.lastStepIndex === err.stepIdx &&
      parsed.mtimeMs > lastAssistantReplyMs &&
      parsed.mtimeMs - lastAssistantReplyMs <= MAX_TURN_GENERATION_MS
    ) {
      lastAssistantReplyMs = parsed.mtimeMs;
    }
    const advancesCursor = err.stepIdx >= (parsed.lastAssistantStepIndex ?? -1);
    const errorItem = {
      id: `step-${err.stepIdx}`,
      stepIndex: err.stepIdx,
      role: 'error',
      origin: 'system',
      content: errText,
      thinking: null,
      toolCalls: [],
      attachments: [],
      createdAt: err.createdAt || null,
    };
    return {
      ...parsed,
      items: [...parsed.items, errorItem],
      activeFocus: null,
      lastPreview: safeTruncate(stripInlineAttachmentMarkdown(errText), 140),
      lastAssistantReplyMs,
      lastAssistantStepIndex: advancesCursor ? err.stepIdx : parsed.lastAssistantStepIndex,
      lastAssistantReplySig: advancesCursor
        ? errorReplySignature(err.stepIdx, errText)
        : parsed.lastAssistantReplySig,
      lastAssistantLegacyImageReplySig: advancesCursor ? '' : parsed.lastAssistantLegacyImageReplySig,
      hasNonBookkeepingStepAfterLastAssistant: false,
      pendingError: null,
    };
  }

  #resolveEffectiveTranscriptAndRunState(
    convId,
    parsed,
    dbEntry = null,
    pendingInteraction = null,
    { convDir = null, includeStepsDb = true } = {}
  ) {
    let runStatus = this.computeRunState(convId, parsed, dbEntry, pendingInteraction);
    let pendingErr = parsed?.pendingError || null;
    if (includeStepsDb) {
      const effectiveDir = convDir || this.convDirById.get(convId) || null;
      if (effectiveDir) {
        const dbState = this.readAuthoritativeStepsState(convId, effectiveDir, null);
        const tailErr = dbState?.tailError;
        const lastStepIndex = typeof parsed?.lastStepIndex === 'number' ? parsed.lastStepIndex : -1;
        const existingPendingIdx = pendingErr?.stepIdx ?? -1;
        if (tailErr && tailErr.stepIdx > Math.max(lastStepIndex, existingPendingIdx)) {
          pendingErr = tailErr;
        }
      }
    }
    if (!pendingErr) {
      return { parsed, runStatus, pendingInteraction };
    }

    const hook = this.liveHooks.get(convId);
    const now = Date.now();
    const errMs = pendingErr.createdAt ? Date.parse(pendingErr.createdAt) || 0 : 0;
    const pendingBg = this.evaluatePendingBackgroundTasks(parsed, dbEntry, now);

    const hasAuthoritativeStop = Boolean(
      hook &&
      hook.hookEventName === 'Stop' &&
      !hook.continuationActive &&
      (now - hook.updatedAt < 15_000 || (errMs > 0 && hook.stoppedAt >= errMs - 1000))
    );
    const hookPredatesTerminalError = Boolean(
      pendingErr.fromSqliteTail &&
      !pendingErr.isRetryAttempt &&
      errMs > 0 &&
      hook &&
      hook.hookEventName === 'PreInvocation' &&
      hook.updatedAt <= errMs
    );
    const hasActiveHook = Boolean(
      hook &&
      hook.activity !== 'idle' &&
      now - hook.updatedAt < 90_000 &&
      !hookPredatesTerminalError
    );
    const fatalSqliteErrorOnIdle = Boolean(
      pendingErr.fromSqliteTail &&
      !pendingErr.isRetryAttempt &&
      dbEntry &&
      dbEntry.status === 'CASCADE_RUN_STATUS_IDLE' &&
      !pendingBg.hasPendingBackgroundTasks &&
      (!errMs || !dbEntry.modifiedMs || errMs >= dbEntry.modifiedMs - 1000)
    );
    const sqliteRunning = Boolean(
      dbEntry &&
      !fatalSqliteErrorOnIdle &&
      (dbEntry.status === 'CASCADE_RUN_STATUS_RUNNING' || dbEntry.notFullyIdle)
    );
    const sqliteAuthoritativelyIdle = Boolean(
      dbEntry &&
      dbEntry.status === 'CASCADE_RUN_STATUS_IDLE' &&
      (!dbEntry.notFullyIdle || fatalSqliteErrorOnIdle) &&
      (!errMs || !dbEntry.modifiedMs || dbEntry.modifiedMs >= errMs - 1000)
    );
    const retryRefMs = pendingErr.fromSqliteTail && pendingErr.isRetryAttempt
      ? Math.max(parsed.mtimeMs || 0, errMs || 0)
      : (parsed.mtimeMs || 0);
    const isFreshRetryBackoff = Boolean(
      (pendingErr.isRetryAttempt || !pendingErr.fromSqliteTail) &&
      retryRefMs > 0 &&
      now - retryRefMs < 25_000 &&
      !hasAuthoritativeStop &&
      !sqliteAuthoritativelyIdle
    );

    const hasUnansweredPendingInteraction = Boolean(
      pendingInteraction && !pendingInteraction.answeredOnMobile
    );
    const shouldHoldPending =
      !hasAuthoritativeStop &&
      (hasActiveHook ||
        hasUnansweredPendingInteraction ||
        pendingBg.hasPendingBackgroundTasks ||
        sqliteRunning ||
        isFreshRetryBackoff);

    if (shouldHoldPending) {
      if (runStatus.state !== 'running') {
        runStatus = {
          state: 'running',
          activity: 'thinking',
          detail: '思考中…',
        };
      }
      return { parsed, runStatus, pendingInteraction };
    }

    const resolvedParsed = this.#materializePendingError(parsed, pendingErr);
    const resolvedRunStatus = pendingErr.isExplicitCancel
      ? { state: 'idle', activity: 'idle', detail: '' }
      : { state: 'error', activity: 'error', detail: '执行出错' };
    let effectivePendingInteraction = pendingInteraction;
    if (pendingInteraction?.answeredOnMobile) {
      const answeredRec = this.answeredInteractions?.get(convId) || null;
      const errorBelongsToAnsweredTurn =
        !answeredRec ||
        errMs === 0 ||
        errMs >= (answeredRec.answeredAtMs || 0) - 500 ||
        pendingErr.fromSqliteTail;
      if (errorBelongsToAnsweredTurn) {
        effectivePendingInteraction = null;
      }
    }
    return {
      parsed: resolvedParsed,
      runStatus: resolvedRunStatus,
      pendingInteraction: effectivePendingInteraction,
    };
  }

  resolveTitle({ convId, parsed, dbEntry, savedMeta, meta }) {
    const autoTitle = parsed.firstUserText
      ? safeTruncate(parsed.firstUserText.replace(/\s+/g, ' '), 48)
      : `会话 ${convId.slice(0, 8)}`;

    // Desktop Antigravity (`annotations/*.pbtxt` + `conversation_summaries.db`) is always
    // the authoritative single source of truth for conversation titles.
    if (dbEntry?.title) {
      return dbEntry.title;
    }
    return savedMeta?.title || meta?.subagentSpec?.role || autoTitle;
  }

  #canonicalPathCached(p) {
    if (!p) return '';
    const now = Date.now();
    const cached = this.realpathCache.get(p);
    if (cached && now - cached.ts < 10_000) return cached.val;
    let val = p;
    try {
      val = realpathSync(p);
    } catch {
      val = p;
    }
    if (this.realpathCache.size > 512) this.realpathCache.clear();
    this.realpathCache.set(p, { val, ts: now });
    return val;
  }

  resolveWorkspaceBinding({ dbEntry, meta, hook, savedMeta, desktopProjects }) {
    let workspacePath = '';
    let workspaceName = '';
    const projectId = dbEntry?.projectId || meta?.projectId || '';
    const realProject =
      projectId && projectId !== 'outside-of-project'
        ? desktopProjects?.get(projectId) || null
        : null;

    if (dbEntry?.workspaceUri) {
      workspacePath = uriToPath(dbEntry.workspaceUri);
    }
    if (!workspacePath && meta?.workspaceUris?.length) {
      workspacePath = uriToPath(meta.workspaceUris);
    }
    if (!workspacePath && meta?.workspaces?.length) {
      workspacePath = uriToPath(meta.workspaces);
    }
    if (!workspacePath && realProject) {
      workspacePath = realProject.folderPath || `project://${realProject.id}`;
      workspaceName = realProject.name || (realProject.folderPath ? basename(realProject.folderPath) : '项目');
    }
    if (!workspacePath && hook?.workspacePaths?.length) {
      workspacePath = uriToPath(hook.workspacePaths);
    }
    if (!workspacePath && savedMeta?.workspacePath) {
      workspacePath = uriToPath(savedMeta.workspacePath);
    }

    if (workspacePath && !workspaceName) {
      if (realProject && realProject.name) {
        let matchesRealProject =
          (realProject.folderPath && workspacePath === realProject.folderPath) ||
          (Array.isArray(realProject.folderPaths) && realProject.folderPaths.includes(workspacePath));
        if (!matchesRealProject) {
          const canonicalWorkspace = this.#canonicalPathCached(workspacePath);
          matchesRealProject = Boolean(
            (realProject.folderPath && canonicalWorkspace === this.#canonicalPathCached(realProject.folderPath)) ||
              (Array.isArray(realProject.folderPaths) &&
                realProject.folderPaths.some((fp) => canonicalWorkspace === this.#canonicalPathCached(fp)))
          );
        }
        workspaceName = matchesRealProject ? realProject.name : basename(workspacePath);
      } else {
        workspaceName = basename(workspacePath);
      }
    }

    return {
      workspacePath: workspacePath || null,
      workspaceName: workspacePath ? (workspaceName || basename(workspacePath)) : '通用对话',
    };
  }

  resolveModelAndMode(convId, parsed, { dbEntry = null, execMeta = null } = {}) {
    const savedMeta = this.metaStore ? this.metaStore.getConversationMeta(convId) : null;
    const hook = this.liveHooks.get(convId);
    const catalog = this.modelCatalogProvider ? this.modelCatalogProvider() : null;
    const dynamicFamilies = catalog?.modelFamilies || null;
    const defaultModelId = catalog?.defaultModelId || null;

    const normalizeRawModelKey = (raw) => {
      if (!raw || typeof raw !== 'string') return '';
      return raw.trim().replace(/^["']|["']$/g, '').trim();
    };
    const isUnresolvedInternal = (raw) => INTERNAL_UNRESOLVED_MODEL_KEY_RE.test(normalizeRawModelKey(raw));
    const resolveStrictInfo = (raw) => {
      const normalized = normalizeRawModelKey(raw);
      if (!normalized || isUnresolvedInternal(normalized)) return null;
      const info = lookupModelInfo(normalized, dynamicFamilies, defaultModelId);
      if (!info || isUnresolvedInternal(info.id)) return null;
      return info;
    };
    const resolveLive = (raw) => {
      const normalized = normalizeRawModelKey(raw);
      if (!normalized) return null;
      if (catalog?.modelKeys?.has(normalized)) {
        const mapped = catalog.modelKeys.get(normalized);
        return resolveStrictInfo(mapped);
      }
      if (isUnresolvedInternal(normalized)) {
        return null;
      }
      return resolveStrictInfo(normalized);
    };

    const currentUserTurnStartStep =
      typeof parsed?.lastUserTurnStepIndex === 'number' ? parsed.lastUserTurnStepIndex : -1;
    const rawExecMeta = execMeta;
    if (rawExecMeta && rawExecMeta.hasPlanExecute) {
      const rawName = rawExecMeta.plannerModelName || null;
      // When protobuf enum fields explicitly prove `modelEnum !== executionModelEnum`, the row
      // is structurally NOT an execution worker (even if a retired custom model's ID contains
      // `-worker-`, e.g. `my-worker-pro`). Never backtrack away from an authoritative planner enum!
      const hasAuthoritativeNonWorkerEnum = Boolean(
        rawExecMeta.modelEnum !== null &&
        rawExecMeta.executionModelEnum !== null &&
        rawExecMeta.modelEnum !== rawExecMeta.executionModelEnum
      );
      const latestIsInternalWorker = Boolean(
        !hasAuthoritativeNonWorkerEnum &&
        rawName &&
        isInternalOrchestratorWorkerModel(rawName, dynamicFamilies)
      );
      const candidates = Array.isArray(rawExecMeta.backtrackCandidates)
        ? rawExecMeta.backtrackCandidates
        : [];
      if (latestIsInternalWorker) {
        const recovered = candidates.find(
          (c) =>
            c &&
            (c.hasAuthoritativeNonWorkerEnum ||
              (c.plannerModelName && !isInternalOrchestratorWorkerModel(c.plannerModelName, dynamicFamilies)))
        );
        if (recovered && recovered.plannerModelName) {
          execMeta = {
            ...rawExecMeta,
            rawModelName: rawName,
            plannerModelName: recovered.plannerModelName,
            modelEnum: recovered.modelEnum,
            recoveredFromWorker: true,
            workerOnly: false,
            hasAuthoritativeNonWorkerEnum: Boolean(recovered.hasAuthoritativeNonWorkerEnum),
          };
        } else {
          execMeta = {
            ...rawExecMeta,
            rawModelName: rawName,
            plannerModelName: null,
            recoveredFromWorker: false,
            workerOnly: true,
            namelessPlanner: Boolean(recovered && !recovered.plannerModelName),
            hasAuthoritativeNonWorkerEnum,
          };
        }
      } else if (rawExecMeta.isEnumExecutionWorker) {
        // Selectable model whose enum matches executionModelEnum (e.g. Helium + Helium):
        // ONLY backtrack to an earlier planner row from the SAME real user turn (`lastUserTurnStepIndex`,
        // unaffected by background task heartbeats / system notifications) so an intentional
        // new-turn switch to a fast custom planner is NEVER overwritten by a previous turn!
        const sameTurnRecovered =
          currentUserTurnStartStep >= 0
            ? candidates.find(
                (c) =>
                  c &&
                  typeof c.lastStepIdx === 'number' &&
                  c.lastStepIdx >= currentUserTurnStartStep &&
                  (c.hasAuthoritativeNonWorkerEnum ||
                    (c.plannerModelName && !isInternalOrchestratorWorkerModel(c.plannerModelName, dynamicFamilies)))
              )
            : null;
        if (sameTurnRecovered) {
          if (sameTurnRecovered.plannerModelName) {
            execMeta = {
              ...rawExecMeta,
              rawModelName: rawName,
              plannerModelName: sameTurnRecovered.plannerModelName,
              modelEnum: sameTurnRecovered.modelEnum,
              recoveredFromWorker: true,
              workerOnly: false,
              hasAuthoritativeNonWorkerEnum: Boolean(sameTurnRecovered.hasAuthoritativeNonWorkerEnum),
            };
          } else {
            // Same-turn nameless authoritative non-worker planner row: fail closed instead of
            // promoting the downstream execution model (e.g. Helium) to a custom planner!
            execMeta = {
              ...rawExecMeta,
              rawModelName: rawName,
              plannerModelName: null,
              recoveredFromWorker: false,
              workerOnly: true,
              namelessPlanner: true,
              hasAuthoritativeNonWorkerEnum: false,
            };
          }
        }
      } else if (hasAuthoritativeNonWorkerEnum) {
        execMeta = {
          ...rawExecMeta,
          hasAuthoritativeNonWorkerEnum: true,
        };
      }
    }

    const rawHookKey = normalizeRawModelKey(hook?.modelName);
    const rawTranscriptModelStep =
      typeof parsed?.detectedModelStepIndex === 'number' ? parsed.detectedModelStepIndex : -1;
    const execLastStep = typeof execMeta?.lastStepIdx === 'number' ? execMeta.lastStepIdx : -1;
    // Use `lastUserTurnStepIndex` (real user turns only) rather than `lastTriggerStepIndex` so
    // background heartbeat SYSTEM_MESSAGE rows do NOT falsely invalidate covering `executor_metadata`.
    const latestTurnStep = Math.max(
      currentUserTurnStartStep,
      typeof parsed?.lastAssistantStepIndex === 'number' ? parsed.lastAssistantStepIndex : -1
    );
    const execMetaCoversLatestTurn = Boolean(
      execMeta && (latestTurnStep >= 0 ? execLastStep >= latestTurnStep : execLastStep >= 0)
    );
    const detectedModelNewerThanExecMeta = Boolean(
      execMeta && rawTranscriptModelStep >= 0 && rawTranscriptModelStep > execLastStep
    );
    const workerBoundaryHit = Boolean(
      execMeta?.workerOnly &&
      (
        execMetaCoversLatestTurn ||
        (currentUserTurnStartStep >= 0 && execLastStep >= currentUserTurnStartStep) ||
        rawTranscriptModelStep < 0 ||
        rawTranscriptModelStep <= execLastStep ||
        isInternalOrchestratorWorkerModel(parsed?.detectedModelRaw, dynamicFamilies)
      )
    );
    // When SQLite recorded a `workerOnly` regime boundary and the transcript's latest observed
    // `step.model` is strictly OLDER than that `workerOnly` row (e.g. omitted `step.model`, even
    // after a subsequent `USER_INPUT` arrives), ignore the stale earlier-turn `transcript.jsonl` model.
    const transcriptModelFromEarlierTurn = Boolean(
      workerBoundaryHit &&
      rawTranscriptModelStep >= 0 &&
      (
        (execLastStep >= 0 && rawTranscriptModelStep < execLastStep) ||
        (currentUserTurnStartStep >= 0 && rawTranscriptModelStep < currentUserTurnStartStep)
      )
    );
    const transcriptRaw = transcriptModelFromEarlierTurn
      ? ''
      : normalizeRawModelKey(parsed?.detectedModelRaw);
    const hookModelChangedMs = hook?.modelChangedAt || 0;
    const transcriptModelMs = transcriptModelFromEarlierTurn ? 0 : (parsed?.detectedModelMs || 0);
    const parsedMtimeMs = parsed?.mtimeMs || 0;
    const lastUserTurnMs = parsed?.lastUserTurnMs || 0;
    const staleHookAcrossWorkerBoundary = Boolean(
      workerBoundaryHit &&
      rawHookKey &&
      (
        !hookModelChangedMs ||
        (parsedMtimeMs > 0 && hookModelChangedMs <= parsedMtimeMs) ||
        (lastUserTurnMs > 0 && hookModelChangedMs <= lastUserTurnMs)
      )
    );
    const hookRaw = staleHookAcrossWorkerBoundary ? '' : rawHookKey;

    const hasAnnFile = Boolean(dbEntry?.hasAnnotationFile);
    const annPlanExecute = Boolean(dbEntry?.planExecute);
    const annExplicitFalse = Boolean(dbEntry?.planExecuteExplicitFalse);
    const annPlanObservedMs = dbEntry?.planExecuteObservedMtimeMs || dbEntry?.annMtimeMs || 0;

    // If Levity itself just explicitly sent `--as-user --model=<modelId>` via user override,
    // hold that authoritative model until `executor_metadata` lands past `afterStep` (or until
    // a transcript assistant step lands when no conversation SQLite DB exists, or Desktop
    // explicitly toggles `plan_execute` afterward), so a rapid follow-up cannot bounce back.
    const mobileSwitch = this.recentMobileModelSends.get(convId);
    if (mobileSwitch) {
      const hasConvExecDb = Boolean(execMeta);
      const turnAdvanced = hasConvExecDb
        ? Boolean(execMetaCoversLatestTurn && execLastStep > mobileSwitch.afterStep)
        : Boolean(typeof parsed?.lastAssistantStepIndex === 'number' && parsed.lastAssistantStepIndex > mobileSwitch.afterStep);
      const desktopToggledAfterSend =
        annPlanObservedMs > Math.max(mobileSwitch.sentAtMs, mobileSwitch.baseAnnPlanObservedMs || 0);
      const expired = Date.now() - mobileSwitch.sentAtMs > 60_000;
      if (turnAdvanced || desktopToggledAfterSend || expired) {
        this.recentMobileModelSends.delete(convId);
      } else {
        const switchedInfo = resolveLive(mobileSwitch.modelId);
        if (switchedInfo) {
          return {
            detectedModelId: switchedInfo.id || null,
            currentModelId: switchedInfo.id || null,
            currentModelDisplay: switchedInfo.displayName || null,
            currentModelShort: switchedInfo.shortLabel || null,
            isCustomOrchestrator: false,
            preserveDesktopOrchestrator: false,
            orchestratorPlannerModelId: switchedInfo.id || null,
            sessionMode: savedMeta?.sessionMode || parsed.detectedMode || 'agent',
          };
        }
      }
    }

    // Pick the single authoritative signal FIRST, then resolve strictly.
    // An unresolved newer placeholder/alias must never fall back to an older model signal.
    let hookSwitchedAfterTranscript = false;
    let authoritativeRaw = null;
    if (hookRaw && transcriptRaw) {
      hookSwitchedAfterTranscript =
        hookRaw !== transcriptRaw &&
        hookModelChangedMs > 0 &&
        transcriptModelMs > 0 &&
        hookModelChangedMs > transcriptModelMs + 2000;
      authoritativeRaw = hookSwitchedAfterTranscript ? hookRaw : transcriptRaw;
    } else {
      authoritativeRaw =
        transcriptRaw ||
        hookRaw ||
        (execMetaCoversLatestTurn && execMeta?.plannerModelName ? normalizeRawModelKey(execMeta.plannerModelName) : null) ||
        null;
    }

    const rawDetectedInfo = authoritativeRaw ? resolveLive(authoritativeRaw) : null;
    const hasDetectedModelSignal = Boolean(
      authoritativeRaw ||
      parsed?.detectedModelRaw ||
      execMeta?.plannerModelName ||
      execMeta?.rawModelName ||
      execMeta?.workerOnly
    );

    // Antigravity Orchestrator (`plan_execute: true`) logs the underlying planner/executor model
    // in `transcript.jsonl` (`step.model`) rather than `gemini-pro-orchestrator*`. Reconcile with
    // `annotations/<id>.pbtxt` (`plan_execute`) and the latest `executor_metadata` row.
    // `annPlanObservedMs` only advances when `plan_execute` actually flips (never on pure title/view edits).
    const annPlanNewerThanTranscript = Boolean(
      annPlanObservedMs > 0 && (parsedMtimeMs === 0 || annPlanObservedMs >= parsedMtimeMs)
    );

    const execMetaInCurrentTurn = Boolean(
      execMetaCoversLatestTurn ||
      (execMeta && currentUserTurnStartStep >= 0 && execLastStep >= currentUserTurnStartStep)
    );

    let isOrchestratorActive = false;
    if (execMetaCoversLatestTurn || (execMetaInCurrentTurn && execMeta?.hasPlanExecute)) {
      if (execMeta.hasPlanExecute) {
        // Turn ran in Orchestrator; respect a Desktop toggle OFF (`plan_execute:false`
        // or removing `plan_execute:true`) ONLY when that annotation change occurred at or
        // after the completed turn, never letting an older stale `false` override a newer turn.
        const desktopTurnedOff =
          hasAnnFile && !annPlanExecute && annPlanNewerThanTranscript;
        isOrchestratorActive = !desktopTurnedOff;
      } else {
        // Turn ran without Orchestrator; only promote if `plan_execute:true` was set/observed
        // at or after the last transcript mtime (a pure rename/view with stale `true` will not bump it).
        isOrchestratorActive = Boolean(annPlanExecute && annPlanNewerThanTranscript);
      }
    } else if (annPlanExecute) {
      // Turn is in-flight or conversations/<id>.db executor_metadata isn't present.
      isOrchestratorActive = true;
    }

    const isConflictingModelKey = (raw) => {
      const clean = normalizeRawModelKey(raw);
      if (!clean || !catalog?.modelKeys) return false;
      const strippedUpper = clean.replace(/^models\//i, '').toUpperCase();
      for (const [k, v] of catalog.modelKeys.entries()) {
        if (v === null && String(k).trim().replace(/^models\//i, '').toUpperCase() === strippedUpper) {
          return true;
        }
      }
      return false;
    };

    const matchesRecoveredWorkerSignal = (raw) => {
      const clean = normalizeRawModelKey(raw);
      if (!clean || !execMeta?.hasPlanExecute) return false;
      if (isConflictingModelKey(clean)) return false;
      const strippedUpper = clean.replace(/^models\//i, '').toUpperCase();
      if (
        execMeta.recoveredFromWorker &&
        execMeta.rawModelName &&
        clean.toLowerCase() === normalizeRawModelKey(execMeta.rawModelName).toLowerCase()
      ) {
        return true;
      }
      if (typeof execMeta.executionModelEnum === 'number' && Number.isFinite(execMeta.executionModelEnum)) {
        const enumId = execMeta.executionModelEnum;
        const placeholderShort = enumId >= 1000 ? `MODEL_PLACEHOLDER_M${enumId - 1000}` : null;
        const placeholderExact = `MODEL_PLACEHOLDER_M${enumId}`;
        if (strippedUpper === placeholderExact || (placeholderShort && strippedUpper === placeholderShort)) {
          return true;
        }
      }
      return false;
    };

    const transcriptResolvedInfo = transcriptRaw ? resolveLive(transcriptRaw) : null;
    const conflictingTranscriptKey = Boolean(transcriptRaw && isConflictingModelKey(transcriptRaw));
    const unresolvedNonWorkerTranscript = Boolean(
      transcriptRaw && !transcriptResolvedInfo && !matchesRecoveredWorkerSignal(transcriptRaw)
    );

    // Check whether ANY step in the current turn newer than `execLastStep` logged a concrete
    // non-executor planner (e.g. retired Opus at step 11 followed by Helium at step 12) or an
    // unresolved retired alias, so older `execMeta` NEVER overwrites a newer planner turn!
    const execPlannerResolved =
      execMeta?.hasPlanExecute && execMeta?.plannerModelName
        ? resolveLive(execMeta.plannerModelName)
        : null;
    const execPresetId = execPlannerResolved
      ? (resolveOrchestratorModelInfo(execPlannerResolved, dynamicFamilies, { allowCustomPlanner: true })?.id || null)
      : null;
    const execPlannerUnresolved = Boolean(
      execMeta?.hasPlanExecute && execMeta?.plannerModelName && !execPlannerResolved
    );
    let newerTurnNonExecutorRaw = null;
    const turnHistory = Array.isArray(parsed?.turnModelHistory) ? parsed.turnModelHistory : [];
    if (execMeta && execLastStep >= 0 && turnHistory.length > 0 && !transcriptModelFromEarlierTurn) {
      for (let i = turnHistory.length - 1; i >= 0; i -= 1) {
        const entry = turnHistory[i];
        if (!entry || typeof entry.stepIdx !== 'number' || entry.stepIdx <= execLastStep) break;
        const candRaw = normalizeRawModelKey(entry.model);
        if (!candRaw || matchesRecoveredWorkerSignal(candRaw)) continue;
        const candInfo = resolveLive(candRaw);
        if (!candInfo) {
          newerTurnNonExecutorRaw = candRaw;
          break;
        }
        if (isOrchestratorExecutorModel(candInfo, dynamicFamilies)) continue;
        // Same preset ID matching covering `execMeta` (e.g. repeated `gemini-pro-orchestrator`
        // step while `execMeta` explicitly names underlying Carbon High or an unresolved planner)
        // does NOT shadow `execMeta`, whereas a DIFFERENT known preset (e.g. retired Neon preset)
        // or any concrete base model (Opus) DOES!
        if (
          candInfo.familyId === 'orchestrator' &&
          (execPlannerUnresolved || (execPresetId && candInfo.id === execPresetId))
        ) {
          continue;
        }
        newerTurnNonExecutorRaw = candRaw;
        break;
      }
    }
    const newerNonExecutorTranscriptModel = Boolean(
      newerTurnNonExecutorRaw ||
      (detectedModelNewerThanExecMeta &&
        transcriptRaw &&
        !matchesRecoveredWorkerSignal(transcriptRaw) &&
        (!transcriptResolvedInfo ||
          (!isOrchestratorExecutorModel(transcriptResolvedInfo, dynamicFamilies) &&
            !(
              transcriptResolvedInfo.familyId === 'orchestrator' &&
              (execPlannerUnresolved || (execPresetId && transcriptResolvedInfo.id === execPresetId))
            ))))
    );
    const transcriptBlocksOldExecRecovery = Boolean(
      conflictingTranscriptKey || unresolvedNonWorkerTranscript || newerNonExecutorTranscriptModel
    );
    const rawMatchesWorkerPlaceholder = Boolean(
      isOrchestratorActive &&
      !rawDetectedInfo &&
      !conflictingTranscriptKey &&
      !unresolvedNonWorkerTranscript &&
      matchesRecoveredWorkerSignal(authoritativeRaw)
    );
    const rawIsExecutorSignal = Boolean(
      isOrchestratorActive &&
      (rawMatchesWorkerPlaceholder || (rawDetectedInfo && isOrchestratorExecutorModel(rawDetectedInfo, dynamicFamilies)))
    );
    const hookSwitchedToNonExecutor = Boolean(hookSwitchedAfterTranscript && !rawIsExecutorSignal);

    const execPlannerTrusted = Boolean(
      execMetaCoversLatestTurn &&
      execMeta?.hasPlanExecute &&
      execMeta?.plannerModelName &&
      !transcriptBlocksOldExecRecovery &&
      (execMeta?.hasAuthoritativeNonWorkerEnum || !isInternalOrchestratorWorkerModel(execMeta.plannerModelName, dynamicFamilies))
    );

    let detectedInfo = rawDetectedInfo;
    const recoveredWorkerExecMeta = Boolean(
      isOrchestratorActive &&
      execMetaCoversLatestTurn &&
      execMeta?.hasPlanExecute &&
      execMeta?.recoveredFromWorker &&
      execMeta?.plannerModelName &&
      !transcriptBlocksOldExecRecovery &&
      !isInternalOrchestratorWorkerModel(execMeta.plannerModelName, dynamicFamilies) &&
      !hookSwitchedToNonExecutor
    );
    if (isOrchestratorActive && rawDetectedInfo && rawDetectedInfo.familyId === 'orchestrator') {
      // Honor covering (or same-turn) authoritative `executor_metadata` when transcript logged
      // the SAME preset ID (or when DB planner is unresolved), so a retired underlying Carbon
      // planner or unresolved DB placeholder is NEVER skipped even if a text step bumped ahead of SQLite!
      const sameTurnExecTrusted = Boolean(
        execMetaInCurrentTurn &&
        execMeta?.hasPlanExecute &&
        execMeta?.plannerModelName &&
        !transcriptBlocksOldExecRecovery &&
        !hookSwitchedToNonExecutor &&
        (execMeta?.hasAuthoritativeNonWorkerEnum || !isInternalOrchestratorWorkerModel(execMeta.plannerModelName, dynamicFamilies))
      );
      if (sameTurnExecTrusted) {
        const execPlanner = resolveLive(execMeta.plannerModelName);
        detectedInfo = execPlanner
          ? (resolveOrchestratorModelInfo(execPlanner, dynamicFamilies, { allowCustomPlanner: true }) || null)
          : null;
      } else {
        detectedInfo = resolveOrchestratorModelInfo(rawDetectedInfo, dynamicFamilies) || rawDetectedInfo;
      }
    } else if (isOrchestratorActive && !rawDetectedInfo) {
      if (recoveredWorkerExecMeta && matchesRecoveredWorkerSignal(authoritativeRaw)) {
        const execPlanner = resolveLive(execMeta.plannerModelName);
        if (execPlanner) {
          detectedInfo =
            resolveOrchestratorModelInfo(execPlanner, dynamicFamilies, { allowCustomPlanner: true }) ||
            null;
        }
      } else if (rawMatchesWorkerPlaceholder && newerTurnNonExecutorRaw) {
        // Live/retired concrete planner newer than `execMeta` (e.g. Opus tool step) followed by an
        // M669 worker hook: resolve from that newer planner instead of failing closed!
        const newerPlanner = resolveLive(newerTurnNonExecutorRaw);
        detectedInfo = newerPlanner
          ? (resolveOrchestratorModelInfo(newerPlanner, dynamicFamilies, { allowCustomPlanner: true }) || null)
          : null;
      } else if (
        workerBoundaryHit &&
        execMeta?.hasPlanExecute &&
        (!authoritativeRaw || isInternalOrchestratorWorkerModel(authoritativeRaw, dynamicFamilies))
      ) {
        // Worker-only turn with no transcript step.model (or stale earlier-turn transcript stripped):
        // surface clean display-only Orchestrator and fail closed without leaking desiredModel.
        detectedInfo = resolveOrchestratorModelInfo(
          { id: execMeta.rawModelName || 'worker' },
          dynamicFamilies,
          { allowCustomPlanner: false }
        );
      }
    } else if (isOrchestratorActive && rawDetectedInfo && rawDetectedInfo.familyId !== 'orchestrator') {
      const rawIsExecutor = rawIsExecutorSignal;
      let plannerInfo = rawDetectedInfo;
      let plannerConfirmed = !rawIsExecutor;
      let plannerFailedClosed = false;

      const sameTurnPresetHookNeedsExecCheck = Boolean(
        rawIsExecutor &&
        execMetaInCurrentTurn &&
        execMeta?.hasPlanExecute &&
        execMeta?.plannerModelName &&
        !transcriptBlocksOldExecRecovery &&
        (execMeta?.hasAuthoritativeNonWorkerEnum || !isInternalOrchestratorWorkerModel(execMeta.plannerModelName, dynamicFamilies)) &&
        (execPlannerUnresolved ||
          (transcriptResolvedInfo?.familyId === 'orchestrator' && execPresetId && transcriptResolvedInfo.id === execPresetId))
      );

      if (
        (execPlannerTrusted || sameTurnPresetHookNeedsExecCheck) &&
        (!detectedModelNewerThanExecMeta || rawIsExecutor) &&
        (!hookSwitchedAfterTranscript || rawIsExecutor)
      ) {
        const execPlanner = resolveLive(execMeta.plannerModelName);
        if (!execPlanner) {
          // Authoritative planner in executor_metadata is an unresolved/retired placeholder: fail closed.
          plannerFailedClosed = true;
        } else {
          // Authoritative `executor_metadata` explicitly names the planner (even if it is
          // a fast/custom model such as Sonnet or Helium in a custom Orchestrator setup).
          plannerInfo = execPlanner;
          plannerConfirmed = true;
        }
      } else if (rawIsExecutor) {
        const seenCandidates = new Set([normalizeRawModelKey(authoritativeRaw)]);
        // When `executor_metadata` explicitly stopped at a nameless authoritative non-worker
        // planner row (`namelessPlanner`), NEVER fall back to an earlier same-turn `turnFirstModelRaw`!
        // Otherwise walk `turnModelHistory` newest -> oldest so a newer planner (e.g. Opus before
        // Helium) beats an older Carbon even when SQLite `executor_metadata` is truncated/absent.
        const fallbackExecPlanner =
          !workerBoundaryHit &&
          !transcriptBlocksOldExecRecovery &&
          execMeta?.hasPlanExecute &&
          execMeta?.plannerModelName &&
          (execMeta?.hasAuthoritativeNonWorkerEnum || !isInternalOrchestratorWorkerModel(execMeta.plannerModelName, dynamicFamilies))
            ? execMeta.plannerModelName
            : null;
        const recentTurnHistoryRaws =
          !transcriptModelFromEarlierTurn && !execMeta?.namelessPlanner && turnHistory.length > 0
            ? [...turnHistory].reverse().map((e) => e?.model)
            : [];
        const candidateRaws = execMeta?.namelessPlanner
          ? [newerTurnNonExecutorRaw]
          : workerBoundaryHit
            ? [newerTurnNonExecutorRaw, hookSwitchedAfterTranscript ? transcriptRaw : null, ...recentTurnHistoryRaws, parsed?.turnFirstModelRaw]
            : [
                newerTurnNonExecutorRaw,
                hookSwitchedAfterTranscript ? transcriptRaw : null,
                ...recentTurnHistoryRaws,
                parsed?.turnFirstModelRaw,
                parsed?.prevTurnFirstModelRaw,
                fallbackExecPlanner,
              ];
        for (const rawCand of candidateRaws) {
          const cand = normalizeRawModelKey(rawCand);
          if (!cand || seenCandidates.has(cand)) continue;
          seenCandidates.add(cand);
          const candidateInfo = resolveLive(cand);
          if (!candidateInfo) {
            plannerFailedClosed = true;
            break;
          }
          if (!isOrchestratorExecutorModel(candidateInfo, dynamicFamilies)) {
            plannerInfo = candidateInfo;
            plannerConfirmed = true;
            break;
          }
        }
      }

      if (plannerFailedClosed) {
        detectedInfo = null;
      } else {
        detectedInfo =
          resolveOrchestratorModelInfo(plannerInfo, dynamicFamilies, { allowCustomPlanner: plannerConfirmed }) ||
          rawDetectedInfo;
      }
    }

    if (
      detectedInfo &&
      !execMeta?.hasAuthoritativeNonWorkerEnum &&
      isInternalOrchestratorWorkerModel(detectedInfo, dynamicFamilies)
    ) {
      detectedInfo = null;
    }

    // Preserve Desktop's native Orchestrator configuration via non-`--as-user` wakeup
    // (`agentapi send-message --title=Antigravity`, which leaves Desktop's exact planner +
    // `planExecuteConfig` 100% untouched across Desktop, Official App, and Levity) whenever
    // the latest recorded `executor_metadata` turn ALREADY ran in Orchestrator and no
    // unexecuted non-executor hook switch or explicit mobile switch is pending.
    const preserveDesktopOrchestrator = Boolean(
      isOrchestratorActive &&
      execMeta?.hasPlanExecute &&
      !hookSwitchedToNonExecutor &&
      detectedInfo?.familyId === 'orchestrator' &&
      Boolean(detectedInfo?.id || detectedInfo?.orchestratorPlannerModelId)
    );

    // Always prioritize Desktop's real running model (even if unresolved/retired) over stale local preferences;
    // fall back to savedMeta.desiredModel ONLY when a newly created session has not yet observed any model.
    const fallbackCreatedInfo = hasDetectedModelSignal
      ? null
      : resolveStrictInfo(savedMeta?.desiredModel);
    const effective = detectedInfo || fallbackCreatedInfo;
    return {
      detectedModelId: detectedInfo?.id || null,
      currentModelId: effective?.id || null,
      currentModelDisplay: effective?.displayName || null,
      currentModelShort: effective?.shortLabel || null,
      isCustomOrchestrator: Boolean(effective?.isCustomOrchestrator),
      preserveDesktopOrchestrator,
      orchestratorPlannerModelId:
        effective?.orchestratorPlannerModelId ||
        (effective?.familyId === 'orchestrator' ? effective.id : null) ||
        null,
      sessionMode: savedMeta?.sessionMode || parsed.detectedMode || 'agent',
    };
  }

  resolveActiveProgress(convId, parsed, runStatus) {
    const isRunning = runStatus?.state === 'running';
    const live = this.liveProgress.get(convId);
    const liveFresh = Boolean(live && Date.now() - (live.updatedAt || 0) < 90_000);
    const transcriptMs = parsed?.lastProgressUpdatedMs || 0;
    const preferLive = Boolean(liveFresh && (live.updatedAt || 0) >= transcriptMs);

    const rawSteps = preferLive && Array.isArray(live?.steps) && live.steps.length > 0
      ? live.steps
      : (Array.isArray(parsed?.taskSteps) ? parsed.taskSteps : []);
    const activeFocus = isRunning
      ? ((preferLive ? live?.focus : null) || parsed?.activeFocus || (liveFresh ? live?.focus : null) || null)
      : null;

    // Only surface checklist while active OR while the current turn has visible checklist progress.
    const taskSteps = rawSteps.length > 0 ? rawSteps.map((s) => ({ title: s.title, status: s.status })) : [];
    const progressRevision = computeProgressRevision(activeFocus, taskSteps);

    return { activeFocus, taskSteps, progressRevision };
  }

  async scanAll({ includeMetadata = true, includeKnownProjects = true, includeArtifacts = true, includeStepsDb = true } = {}) {
    const coalescingKey = `${this._scanEpoch}:${includeMetadata ? 1 : 0}:${includeKnownProjects ? 1 : 0}:${includeArtifacts ? 1 : 0}:${includeStepsDb ? 1 : 0}`;
    const inflight = this._inflightScans.get(coalescingKey);
    if (inflight) return inflight;

    const task = this.#runScanAll({ includeMetadata, includeKnownProjects, includeArtifacts, includeStepsDb });
    this._inflightScans.set(coalescingKey, task);
    try {
      return await task;
    } finally {
      if (this._inflightScans.get(coalescingKey) === task) {
        this._inflightScans.delete(coalescingKey);
      }
    }
  }

  async #runScanAll({ includeMetadata = true, includeKnownProjects = true, includeArtifacts = true, includeStepsDb = true } = {}) {
    const appDataDirs = this.discoverAppDataDirs();
    const rawConvs = [];

    for (const appData of appDataDirs) {
      const surface = basename(appData) === 'antigravity-cli' ? 'cli' : 'desktop';
      const dbIndex = this.readDesktopSummariesIndex(appData);

      const brainRoot = join(appData, 'brain');
      let entries = [];
      try {
        entries = readdirSync(brainRoot, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory() || !SAFE_CONV_RE.test(entry.name)) continue;
        const convId = entry.name;
        if (this.metaStore?.isConversationDeleted?.(convId)) continue;
        const rawDbEntry = dbIndex.get(convId) || null;
        if (rawDbEntry?.killed) continue;
        const dbEntry = this.#applyConfirmedOverride(convId, rawDbEntry);

        const convDir = join(brainRoot, convId);
        const dirStat = statBigIntSafe(convDir);
        if (!dirStat) continue;
        this.convDirById.set(convId, convDir);
        const parsed = this.parseTranscript(convDir);
        const artifacts = includeArtifacts ? this.listArtifacts(convDir, dirStat, convId) : [];
        rawConvs.push({
          id: convId,
          appData,
          surface,
          convDir,
          dirMtimeMs: Number(dirStat.mtimeNs) / 1e6,
          dbEntry,
          parsed,
          artifacts,
        });
      }
    }

    rawConvs.sort((a, b) => {
      const ta = a.parsed.mtimeMs || a.dirMtimeMs;
      const tb = b.parsed.mtimeMs || b.dirMtimeMs;
      return tb - ta;
    });

    if (includeMetadata && this.agentController) {
      // `conversation_summaries.db` already supplies title/workspace/parent/depth in <1ms;
      // only fall back to `agentapi get-conversation-metadata` for conversations missing from the DB index.
      const needsMeta = rawConvs
        .filter((c) => c.surface === 'desktop' && UUID_RE.test(c.id) && !c.dbEntry)
        .slice(0, 6);
      if (needsMeta.length > 0) {
        await Promise.all(needsMeta.map((c) => this.resolveMetadata(c.id)));
      }
    }

    const desktopProjects = this.readDesktopProjects();
    const byId = new Map();
    for (const c of rawConvs) {
      const meta = this.metadataCache.get(c.id)?.meta || null;
      const savedMeta = this.metaStore ? this.metaStore.getConversationMeta(c.id) : null;
      const hook = this.liveHooks.get(c.id);
      const dbEntry = c.dbEntry;

      const { workspacePath, workspaceName } = this.resolveWorkspaceBinding({
        dbEntry,
        meta,
        hook,
        savedMeta,
        desktopProjects,
      });

      const parentId =
        dbEntry?.parentConversationId ||
        meta?.parentConversationId ||
        savedMeta?.parentConversationId ||
        '';
      const isSubagent = Boolean(
        parentId ||
          (dbEntry?.nestingDepth && dbEntry.nestingDepth > 0) ||
          (meta?.nestingDepth && meta.nestingDepth > 0) ||
          meta?.subagentSpec
      );

      const title = this.resolveTitle({
        convId: c.id,
        parsed: c.parsed,
        dbEntry,
        savedMeta,
        meta,
      });

      const pendingMsgs = this.metaStore ? this.metaStore.getPendingMessages(c.id) : [];
      const latestPending = pendingMsgs.length > 0 ? pendingMsgs[pendingMsgs.length - 1] : null;
      const rawPendingInteraction = includeStepsDb
        ? this.resolvePendingInteraction(c.id, c.parsed, c.convDir)
        : this.#decoratePendingInteraction(c.id, c.parsed.unansweredQuestion || null, {
            allowClearOnNull: false,
            allowClearOnMismatch: false,
          });
      const { parsed: effectiveParsed, runStatus, pendingInteraction } = this.#resolveEffectiveTranscriptAndRunState(
        c.id,
        c.parsed,
        dbEntry,
        rawPendingInteraction,
        { convDir: c.convDir, includeStepsDb }
      );
      const nowScanMs = Date.now();
      let updatedMs = effectiveParsed.mtimeMs || c.dirMtimeMs;
      let effectivePreview = effectiveParsed.lastPreview || '暂无消息';
      if (latestPending && latestPending.sentAt > updatedMs) {
        updatedMs = latestPending.sentAt;
        if (latestPending.text) {
          effectivePreview = safeTruncate(stripInlineAttachmentMarkdown(latestPending.text).replace(/\s+/g, ' '), 140);
        }
      }
      if (runStatus.state === 'running' && hook && hook.activity !== 'idle' && nowScanMs - hook.updatedAt < 90_000) {
        updatedMs = Math.max(updatedMs, hook.turnUpdatedAt || hook.updatedAt);
      }
      const updatedAt = effectiveParsed.lastTimestamp && updatedMs === effectiveParsed.mtimeMs
        ? effectiveParsed.lastTimestamp
        : new Date(updatedMs).toISOString();
      const execMeta = this.readAuthoritativeExecutorMeta(c.id, c.convDir, { includeStepsDb });
      const modelAndMode = this.resolveModelAndMode(c.id, effectiveParsed, { dbEntry, execMeta });
      const progress = this.resolveActiveProgress(c.id, effectiveParsed, runStatus);
      const effectiveActivityDetail =
        runStatus.activity === 'waiting'
          ? runStatus.detail
          : (progress.activeFocus || runStatus.detail);
      const pinned = Boolean(dbEntry?.pinned);
      const archived = Boolean(dbEntry?.archived);
      const flagged = Boolean(savedMeta?.flagged);
      const flagNote =
        flagged && typeof savedMeta?.flagNote === 'string' && savedMeta.flagNote.trim()
          ? savedMeta.flagNote.trim()
          : null;
      const desktopViewedMs = dbEntry?.lastUserViewMs || 0;
      const iosViewedMs = savedMeta?.iosViewedMs || 0;
      const iosViewedStepIndex =
        typeof savedMeta?.iosViewedStepIndex === 'number' && Number.isFinite(savedMeta.iosViewedStepIndex)
          ? savedMeta.iosViewedStepIndex
          : null;
      const iosViewedReplySig = typeof savedMeta?.iosViewedReplySig === 'string' ? savedMeta.iosViewedReplySig : '';
      const lastReplyMs = effectiveParsed.lastAssistantReplyMs || 0;
      const lastAssistantStepIndex =
        typeof effectiveParsed.lastAssistantStepIndex === 'number' ? effectiveParsed.lastAssistantStepIndex : -1;
      const lastAssistantReplySig = effectiveParsed.lastAssistantReplySig || '';
      // Older cursors can omit the digest or fingerprint the reply with image Markdown removed.
      const legacyReplySig = lastAssistantReplySig.slice(0, lastAssistantReplySig.lastIndexOf(':'));
      const legacyImageReplySig = effectiveParsed.lastAssistantLegacyImageReplySig || '';
      const legacyImageReplySigWithoutDigest = legacyImageReplySig.slice(0, legacyImageReplySig.lastIndexOf(':'));
      const manualUnreadFlag = Boolean(savedMeta?.manualUnread);
      const manualUnreadUpdatedAtMs =
        typeof savedMeta?.manualUnreadUpdatedAtMs === 'number' && Number.isFinite(savedMeta.manualUnreadUpdatedAtMs)
          ? savedMeta.manualUnreadUpdatedAtMs
          : 0;
      const clearedByNewerDesktopView =
        manualUnreadFlag && manualUnreadUpdatedAtMs > 0 && desktopViewedMs > manualUnreadUpdatedAtMs + 1000;
      if (clearedByNewerDesktopView) {
        this.metaStore?.setConversationManualUnread?.(c.id, false);
      }
      const manualUnread = manualUnreadFlag && !clearedByNewerDesktopView;
      let hasUnread = false;
      if (!archived && runStatus.state !== 'running') {
        if ((pendingInteraction && !pendingInteraction.answeredOnMobile) || manualUnread) {
          hasUnread = true;
        } else if (lastReplyMs > 0) {
          const readOnDesktop = desktopViewedMs > 0 && lastReplyMs <= desktopViewedMs + 1500;
          let readOnIos = false;
          if (iosViewedStepIndex !== null && lastAssistantStepIndex >= 0) {
            readOnIos =
              lastAssistantStepIndex < iosViewedStepIndex ||
              (lastAssistantStepIndex === iosViewedStepIndex &&
                (!iosViewedReplySig || iosViewedReplySig === lastAssistantReplySig || iosViewedReplySig === legacyReplySig ||
                  iosViewedReplySig === legacyImageReplySig || iosViewedReplySig === legacyImageReplySigWithoutDigest));
          } else if (iosViewedMs > 0) {
            readOnIos = lastReplyMs <= iosViewedMs + 250;
          }
          if (readOnDesktop || readOnIos) {
            hasUnread = false;
          } else if (desktopViewedMs > 0 || iosViewedMs > 0 || iosViewedStepIndex !== null) {
            hasUnread = true;
          } else {
            hasUnread = nowScanMs - lastReplyMs < 6 * 3600 * 1000;
          }
        }
      }

      this.latestTaskStepsByConv.set(c.id, progress.taskSteps);
      byId.set(c.id, {
        id: c.id,
        title,
        pinned,
        archived,
        flagged,
        flagNote,
        hasUnread,
        manualUnread,
        lastReplyMs,
        surface: c.surface,
        workspacePath: workspacePath || null,
        workspaceName,
        parentConversationId: parentId || null,
        isSubagent,
        subagentRole: meta?.subagentSpec?.role || null,
        lastPreview: effectivePreview,
        stepCount: effectiveParsed.stepCount,
        messageCount: effectiveParsed.items.length,
        artifactCount: c.artifacts.length,
        runState: runStatus.state,
        activityDetail: effectiveActivityDetail,
        activeFocus: progress.activeFocus,
        taskStepsCount: progress.taskSteps.length,
        taskStepsDoneCount: progress.taskSteps.filter((s) => s.status === 'done' || s.status === 'skipped').length,
        progressRevision: progress.progressRevision,
        currentModelId: modelAndMode.currentModelId,
        currentModelDisplay: modelAndMode.currentModelDisplay,
        currentModelShort: modelAndMode.currentModelShort,
        sessionMode: modelAndMode.sessionMode,
        pendingInteraction,
        updatedAt,
        updatedMs,
        convDir: c.convDir,
        subagents: [],
      });
    }

    const descriptorByChildId = new Map();
    for (const conv of byId.values()) {
      const descriptors = this.readSubagentDescriptors(conv.convDir);
      for (const [childId, desc] of descriptors.entries()) {
        descriptorByChildId.set(childId, desc);
      }
    }

    const resolveRootParent = (conv) => {
      let curId = conv.parentConversationId;
      const visited = new Set([conv.id]);
      let lastValid = null;
      for (let depth = 0; depth < 8 && curId; depth += 1) {
        if (visited.has(curId)) break;
        visited.add(curId);
        const candidate = byId.get(curId);
        if (!candidate) break;
        lastValid = candidate;
        if (!candidate.isSubagent || !candidate.parentConversationId) {
          return candidate;
        }
        curId = candidate.parentConversationId;
      }
      return lastValid;
    };

    const rootConversations = [];
    for (const conv of byId.values()) {
      if (conv.isSubagent && conv.parentConversationId) {
        const rootParent = resolveRootParent(conv);
        if (!rootParent) continue;
        const descriptor = descriptorByChildId.get(conv.id) || null;
        if (descriptor?.killed) continue;
        const resolvedRole = conv.subagentRole || descriptor?.role || '';
        const isAutoTitle = !conv.title || conv.title === `会话 ${conv.id.slice(0, 8)}`;
        const resolvedTitle = isAutoTitle && resolvedRole ? resolvedRole : conv.title;
        rootParent.subagents.push({
          id: conv.id,
          title: resolvedTitle,
          role: resolvedRole || resolvedTitle,
          lastPreview: conv.lastPreview,
          runState: conv.runState,
          activityDetail: conv.activityDetail,
          stepCount: conv.stepCount,
          updatedAt: conv.updatedAt,
        });
      } else if (!conv.isSubagent) {
        rootConversations.push(conv);
      }
    }

    const nextSubagentsByParent = new Map();
    for (const conv of rootConversations) {
      conv.subagents.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (conv.subagents.length > 0) {
        nextSubagentsByParent.set(conv.id, conv.subagents);
      }
      const rolledUp = applyRunningSubagentsRollup({
        runState: conv.runState,
        activityDetail: conv.activityDetail,
        activeFocus: conv.activeFocus,
        pendingInteraction: conv.pendingInteraction,
        taskSteps: this.latestTaskStepsByConv.get(conv.id) || [],
        subagents: conv.subagents,
      });
      if (rolledUp.hasRunningSubagents) {
        conv.runState = rolledUp.runState;
        conv.activityDetail = rolledUp.activityDetail;
        conv.activeFocus = rolledUp.activeFocus;
        conv.progressRevision = rolledUp.progressRevision;
        if (rolledUp.promotedFromIdle) {
          conv.hasUnread = false;
        }
      }
    }
    this.subagentsByParent = nextSubagentsByParent;
    this._lastScanCompletedAtMs = Date.now();

    const workspaceMap = new Map();
    const ensureWorkspace = (wsPath, wsName, isGlobal = false) => {
      const key = isGlobal ? '__global__' : wsPath;
      if (!workspaceMap.has(key)) {
        workspaceMap.set(key, {
          id: key,
          name: wsName,
          path: isGlobal ? null : wsPath,
          isGlobal,
          conversations: [],
          activeCount: 0,
          latestUpdatedMs: 0,
        });
      }
      return workspaceMap.get(key);
    };

    let unreadCount = 0;
    const archivedConversations = [];
    for (const conv of rootConversations) {
      const savedMeta = this.metaStore ? this.metaStore.getConversationMeta(conv.id) : null;
      if (conv.messageCount === 0 && !savedMeta) continue;
      const { convDir, ...publicSummary } = conv;
      if (conv.archived) {
        archivedConversations.push(publicSummary);
        continue;
      }
      if (conv.hasUnread) unreadCount++;

      const isGlobal = !conv.workspacePath;
      const group = ensureWorkspace(conv.workspacePath, conv.workspaceName, isGlobal);
      group.conversations.push(publicSummary);
      if (conv.runState === 'running') group.activeCount++;
      if (conv.updatedMs > group.latestUpdatedMs) group.latestUpdatedMs = conv.updatedMs;
    }

    archivedConversations.sort((a, b) => b.updatedMs - a.updatedMs);

    const workspaces = [...workspaceMap.values()].sort((a, b) => {
      if (a.activeCount !== b.activeCount) return b.activeCount - a.activeCount;
      return b.latestUpdatedMs - a.latestUpdatedMs;
    });

    for (const ws of workspaces) {
      ws.conversations.sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return b.updatedMs - a.updatedMs;
      });
    }

    return {
      workspaces,
      archivedConversations,
      knownProjects: includeKnownProjects ? this.listKnownProjectFolders({
        desktopProjects,
        historicalPaths: [...byId.values()].map((conv) => conv.workspacePath),
      }) : [],
      totalConversations: rootConversations.length - archivedConversations.length,
      unreadCount,
    };
  }

  getConversationReadCursor(convId) {
    const state = this.getConversationReadState(convId);
    return {
      stepIndex: state.stepIndex,
      replySig: state.replySig,
    };
  }

  getConversationReadState(convId) {
    if (!SAFE_CONV_RE.test(String(convId || ''))) {
      return { stepIndex: -1, replySig: '', isRunning: false };
    }
    for (const appData of this.discoverAppDataDirs()) {
      const convDir = join(appData, 'brain', convId);
      if (!existsSync(convDir)) continue;
      const rawParsed = this.parseTranscript(convDir);
      const dbIndex = this.readDesktopSummariesIndex(appData);
      const rawDbEntry = dbIndex.get(convId) || null;
      const dbEntry = this.#applyConfirmedOverride(convId, rawDbEntry);
      const rawPendingInteraction = this.resolvePendingInteraction(convId, rawParsed, convDir);
      const { parsed, runStatus, pendingInteraction } = this.#resolveEffectiveTranscriptAndRunState(
        convId,
        rawParsed,
        dbEntry,
        rawPendingInteraction,
        { convDir, includeStepsDb: true }
      );
      const isRunning = runStatus.state === 'running' || Boolean(this.hasRunningSubagentsForParent?.(convId));
      return {
        stepIndex: typeof parsed.lastAssistantStepIndex === 'number' ? parsed.lastAssistantStepIndex : -1,
        replySig: parsed.lastAssistantReplySig || '',
        isRunning,
      };
    }
    return { stepIndex: -1, replySig: '', isRunning: false };
  }

  async getConversationDetail(convId, { subagentsFresh = false, reconcilePending = true } = {}) {
    if (!SAFE_CONV_RE.test(convId)) return null;
    if (this.metaStore?.isConversationDeleted?.(convId)) return null;
    for (const appData of this.discoverAppDataDirs()) {
      const convDir = join(appData, 'brain', convId);
      if (!existsSync(convDir)) continue;
      const dbIndex = this.readDesktopSummariesIndex(appData);
      const rawDbEntry = dbIndex.get(convId) || null;
      if (rawDbEntry?.killed) return null;
      const dbEntry = this.#applyConfirmedOverride(convId, rawDbEntry);
      const rawParsed = this.parseTranscript(convDir);
      const artifacts = this.listArtifacts(convDir, null, convId);
      const meta = dbEntry ? (this.metadataCache.get(convId)?.meta || null) : await this.resolveMetadata(convId);
      const savedMeta = this.metaStore ? this.metaStore.getConversationMeta(convId) : null;
      const rawPendingInteraction = this.resolvePendingInteraction(convId, rawParsed, convDir);
      const { parsed, runStatus, pendingInteraction } = this.#resolveEffectiveTranscriptAndRunState(
        convId,
        rawParsed,
        dbEntry,
        rawPendingInteraction,
        { convDir, includeStepsDb: true }
      );
      const execMeta = this.readAuthoritativeExecutorMeta(convId, convDir, { includeStepsDb: true });
      const modelAndMode = this.resolveModelAndMode(convId, parsed, { dbEntry, execMeta });
      const progress = this.resolveActiveProgress(convId, parsed, runStatus);
      const baseActivityDetail =
        runStatus.activity === 'waiting'
          ? runStatus.detail
          : (progress.activeFocus || runStatus.detail);

      const desktopProjects = this.readDesktopProjects();
      const hook = this.liveHooks.get(convId);
      const { workspacePath, workspaceName } = this.resolveWorkspaceBinding({
        dbEntry,
        meta,
        hook,
        savedMeta,
        desktopProjects,
      });

      let title = this.resolveTitle({
        convId,
        parsed,
        dbEntry,
        savedMeta,
        meta,
      });

      let dbHasDirectChild = false;
      for (const entry of dbIndex.values()) {
        if (!entry?.killed && entry?.parentConversationId === convId) {
          dbHasDirectChild = true;
          break;
        }
      }
      const hasSubagentDir = existsSync(join(convDir, '.system_generated', 'subagents'));
      const shouldRefreshSubagents =
        !subagentsFresh &&
        (this.subagentsByParent.size === 0 ||
          this.subagentsByParent.has(convId) ||
          dbHasDirectChild ||
          hasSubagentDir);
      if (shouldRefreshSubagents) {
        await this.scanAll({ includeMetadata: false, includeKnownProjects: false, includeArtifacts: false });
      }
      const subagents = this.subagentsByParent.get(convId) || [];

      const rolledUp = applyRunningSubagentsRollup({
        runState: runStatus.state,
        activityDetail: baseActivityDetail,
        activeFocus: progress.activeFocus,
        pendingInteraction,
        taskSteps: progress.taskSteps,
        subagents,
      });

      const attMap = this.metaStore ? this.metaStore.getMessageAttachmentsMap(convId) : {};
      const attByFileName = new Map();
      for (const [msgKey, attList] of Object.entries(attMap)) {
        if (!Array.isArray(attList) || attList.length === 0) continue;
        for (const a of attList) {
          if (a?.fileName && !attByFileName.has(a.fileName)) {
            attByFileName.set(a.fileName, { msgId: msgKey, attachments: attList });
          }
        }
      }
      const nowAliasMs = Date.now();
      let convAliases = this.stepClientIdAliases.get(convId) || null;
      if (convAliases) {
        for (const [sIdx, entry] of convAliases.entries()) {
          if (nowAliasMs - entry.boundAtMs > 10 * 60 * 1000) {
            convAliases.delete(sIdx);
          }
        }
        if (convAliases.size === 0) {
          this.stepClientIdAliases.delete(convId);
          convAliases = null;
        }
      }

      const usedIds = new Set(parsed.items.map((x) => x.id));
      const items = parsed.items.map((rawItem) => {
        let it = rawItem;
        if (convAliases) {
          for (const [sIdx, entry] of convAliases.entries()) {
            if (it.id === entry.clientMessageId) {
              convAliases.delete(sIdx);
            }
          }
          if (typeof it.stepIndex === 'number') {
            const alias = convAliases.get(it.stepIndex);
            if (alias && it.role === 'user' && !String(it.id || '').startsWith('ios-') && !usedIds.has(alias.clientMessageId)) {
              usedIds.delete(it.id);
              usedIds.add(alias.clientMessageId);
              it = {
                ...it,
                id: alias.clientMessageId,
                origin: 'ios',
                attachments:
                  Array.isArray(alias.attachments) && alias.attachments.length > 0
                    ? alias.attachments
                    : it.attachments,
              };
            }
          }
        }
        const savedAtts = attMap[it.id];
        if (Array.isArray(savedAtts) && savedAtts.length > 0) {
          return { ...it, attachments: savedAtts };
        }
        // If `USER_INPUT` extracted `.user_uploaded/<fileName>` directly from `<USER_REQUEST>` before
        // `SYSTEM_MESSAGE` merged (or on `--as-user` turns), upgrade to the richer `attMap` metadata
        // (preserving exact `uploadId` & `mimeType` so iOS attachment tile IDs never churn).
        if (it.role === 'user' && Array.isArray(it.attachments) && it.attachments.length > 0) {
          for (const a of it.attachments) {
            const matchedMeta = a?.fileName ? attByFileName.get(a.fileName) : null;
            if (matchedMeta) {
              const canRebindId =
                !String(it.id || '').startsWith('ios-') &&
                matchedMeta.msgId.startsWith('ios-') &&
                !matchedMeta.msgId.startsWith('ios-init-') &&
                !usedIds.has(matchedMeta.msgId);
              if (canRebindId) {
                usedIds.delete(it.id);
                usedIds.add(matchedMeta.msgId);
              }
              return {
                ...it,
                ...(canRebindId ? { id: matchedMeta.msgId, origin: 'ios' } : {}),
                attachments: matchedMeta.attachments,
              };
            }
          }
        }
        // For new-conversation initial user step (`step-0`), bind `ios-init-*` attachments if present
        if (it.stepIndex === 0 && it.role === 'user' && (!it.attachments || it.attachments.length === 0)) {
          const initKey = Object.keys(attMap).find((k) => k.startsWith('ios-init-'));
          if (initKey && Array.isArray(attMap[initKey])) {
            return { ...it, attachments: attMap[initKey] };
          }
        }
        return it;
      });
      const pending = this.metaStore ? this.metaStore.getPendingMessages(convId) : [];
      const claimedIndices = new Set();
      for (const p of pending) {
        const exactIdx = items.findIndex((it) => it.id === p.clientMessageId);
        if (exactIdx !== -1) {
          claimedIndices.add(exactIdx);
          if (reconcilePending && this.metaStore) this.metaStore.clearPendingMessage(convId, p.clientMessageId);
          continue;
        }
        const pendingAtts =
          (Array.isArray(p.attachments) && p.attachments.length > 0 ? p.attachments : null) ||
          (Array.isArray(attMap[p.clientMessageId]) && attMap[p.clientMessageId].length > 0
            ? attMap[p.clientMessageId]
            : null);
        const pendingFileNames = new Set((pendingAtts || []).map((a) => a?.fileName).filter(Boolean));

        // Prefer matching an unclaimed `USER_INPUT` by uploaded fileName first (exact 1:1 even on duplicate text),
        // otherwise fall back to latest unclaimed user turn with matching text & recent timestamp.
        let matchIdx = -1;
        if (pendingFileNames.size > 0) {
          for (let idx = items.length - 1; idx >= 0; idx -= 1) {
            if (claimedIndices.has(idx)) continue;
            const it = items[idx];
            if (it.role !== 'user' || String(it.id || '').startsWith('ios-')) continue;
            if (p.afterStep != null && it.stepIndex <= p.afterStep) continue;
            if (Array.isArray(it.attachments) && it.attachments.some((a) => pendingFileNames.has(a?.fileName))) {
              matchIdx = idx;
              break;
            }
          }
        }
        if (matchIdx === -1 && p.afterStep != null) {
          // Native --as-user has no second SYSTEM_MESSAGE carrying the client ID.
          // Match new rows in arrival order, never an older identical message or a prefix.
          matchIdx = items.findIndex((it, idx) => !claimedIndices.has(idx) && it.role === 'user' &&
            !it.pending && !String(it.id || '').startsWith('ios-') && it.stepIndex > p.afterStep &&
            normalizeUserDedupText(it.content) === normalizeUserDedupText(p.text) &&
            !pendingFileNames.size && !it.attachments?.length);
        } else if (matchIdx === -1) {
          for (let idx = items.length - 1; idx >= 0; idx -= 1) {
            if (claimedIndices.has(idx)) continue;
            const it = items[idx];
            if (it.role !== 'user' || String(it.id || '').startsWith('ios-')) continue;
            if (
              (it.content === p.text || it.content.startsWith(p.text) || isSameUserTurnText(it.content, p.text)) &&
              Date.parse(it.createdAt || 0) >= p.sentAt - 15_000
            ) {
              matchIdx = idx;
              break;
            }
          }
        }

        if (matchIdx !== -1) {
          claimedIndices.add(matchIdx);
          const matched = items[matchIdx];
          const mergedAtts = pendingAtts || matched.attachments || [];
          // Keep row ID pinned to `p.clientMessageId` across the gap between `USER_INPUT` and `SYSTEM_MESSAGE`
          // so iOS never tears down the user bubble/image and pops it back in 1s later!
          items[matchIdx] = {
            ...matched,
            id: p.clientMessageId,
            origin: 'ios',
            attachments: mergedAtts,
          };
          if (reconcilePending && typeof matched.stepIndex === 'number' && matched.stepIndex >= 0 && matched.stepIndex < 999_000) {
            if (!convAliases) {
              convAliases = new Map();
              this.stepClientIdAliases.set(convId, convAliases);
            }
            convAliases.set(matched.stepIndex, {
              clientMessageId: p.clientMessageId,
              attachments: mergedAtts,
              boundAtMs: nowAliasMs,
            });
          }
          if (reconcilePending && this.metaStore) this.metaStore.clearPendingMessage(convId, p.clientMessageId);
        } else {
          items.push({
            id: p.clientMessageId,
            stepIndex: 999999,
            role: 'user',
            origin: 'ios',
            content: p.text,
            thinking: null,
            toolCalls: [],
            attachments: pendingAtts || [],
            createdAt: new Date(p.sentAt).toISOString(),
            pending: false,
          });
        }
      }

      let isSubagentInMap = false;
      for (const list of this.subagentsByParent.values()) {
        if (list.some((s) => s.id === convId)) {
          isSubagentInMap = true;
          break;
        }
      }
      const parentConversationId =
        dbEntry?.parentConversationId || meta?.parentConversationId || null;
      const isSubagent = Boolean(
        parentConversationId || (dbEntry?.nestingDepth || 0) > 0 || isSubagentInMap
      );
      if (isSubagent && parentConversationId && (!title || title === `会话 ${convId.slice(0, 8)}`)) {
        const parentDir = this.convDirById.get(parentConversationId) || join(appData, 'brain', parentConversationId);
        const desc = this.readSubagentDescriptors(parentDir).get(convId);
        if (desc?.role) title = desc.role;
      }

      const pendingBg = this.evaluatePendingBackgroundTasks(parsed, dbEntry);
      return {
        id: convId,
        title,
        pinned: Boolean(dbEntry?.pinned),
        archived: Boolean(dbEntry?.archived),
        parentConversationId,
        isSubagent,
        surface: basename(appData) === 'antigravity-cli' ? 'cli' : 'desktop',
        workspacePath: workspacePath || null,
        workspaceName,
        runState: rolledUp.runState,
        activityDetail: rolledUp.activityDetail,
        activeFocus: rolledUp.activeFocus,
        taskSteps: progress.taskSteps,
        progressRevision: rolledUp.progressRevision,
        hasPendingBackgroundTasks: pendingBg.hasPendingBackgroundTasks || rolledUp.hasRunningSubagents,
        notFullyIdle: Boolean(dbEntry?.notFullyIdle),
        lastTriggerStepIndex: typeof parsed.lastTriggerStepIndex === 'number' ? parsed.lastTriggerStepIndex : -1,
        lastNoReplyStepIndex: typeof parsed.lastNoReplyStepIndex === 'number' ? parsed.lastNoReplyStepIndex : -1,
        lastAssistantStepIndex: typeof parsed.lastAssistantStepIndex === 'number' ? parsed.lastAssistantStepIndex : -1,
        lastAssistantReplySig: parsed.lastAssistantReplySig || '',
        detectedModelId: modelAndMode.detectedModelId,
        currentModelId: modelAndMode.currentModelId,
        currentModelDisplay: modelAndMode.currentModelDisplay,
        currentModelShort: modelAndMode.currentModelShort,
        isCustomOrchestrator: modelAndMode.isCustomOrchestrator,
        preserveDesktopOrchestrator: modelAndMode.preserveDesktopOrchestrator,
        orchestratorPlannerModelId: modelAndMode.orchestratorPlannerModelId,
        sessionMode: modelAndMode.sessionMode,
        pendingInteraction,
        items,
        subagents,
        artifacts,
        convDir,
      };
    }
    return null;
  }

  resolveUploadedFilePath(convId, fileName) {
    if (!SAFE_CONV_RE.test(convId)) return null;
    if (this.isConversationDeletedOrKilled(convId)) return null;
    const cleanName = basename(String(fileName || '').trim());
    if (!cleanName || cleanName.startsWith('.')) return null;

    for (const appData of this.discoverAppDataDirs()) {
      const convDir = resolvePath(join(appData, 'brain', convId));
      if (!existsSync(convDir)) continue;
      let realConvPrefix;
      try {
        realConvPrefix = realpathSync(convDir) + sep;
      } catch {
        continue;
      }
      const candidateDirs = [
        resolvePath(join(convDir, '.user_uploaded')),
        resolvePath(join(convDir, 'uploads')),
        convDir,
        resolvePath(join(convDir, 'scratch')),
      ];
      for (const dir of candidateDirs) {
        const candidate = resolvePath(join(dir, cleanName));
        if (candidate.startsWith(dir + sep) && existsSync(candidate)) {
          try {
            const realCandidate = realpathSync(candidate);
            if (!realCandidate.startsWith(realConvPrefix)) continue;
            if (statSync(realCandidate).isFile()) return candidate;
          } catch {
            // Ignore unreadable file
          }
        }
      }
    }
    return null;
  }
}
