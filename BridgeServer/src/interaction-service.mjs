/**
 * InteractionService — Native Antigravity Connect HTTP+JSON client for resolving
 * blocking `CORTEX_STEP_TYPE_ASK_QUESTION` interactions via
 * `exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction`.
 *
 * Supports both structured answers (`interactionAnswers` from modern Levity clients)
 * and exact option-matched fallback parsing for legacy plain-text submissions.
 */
import { createHash } from 'node:crypto';
import { normalizeLoopbackBaseUrl } from './conversation-service.mjs';

const SAFE_CONV_RE = /^[0-9a-zA-Z_-]{6,64}$/;
const RECOMMENDED_PREFIX_RE = /^(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|（\s*推荐\s*）|\(\s*推荐\s*\)|【\s*推荐\s*】)\s*/i;

export class InteractionServiceError extends Error {
  constructor(code, message, statusCode = 500, { fallbackAllowed = false, canonicalKey = null } = {}) {
    super(message);
    this.name = 'InteractionServiceError';
    this.code = code;
    this.statusCode = statusCode;
    this.fallbackAllowed = Boolean(fallbackAllowed);
    this.canonicalKey = canonicalKey || null;
  }
}

function isAskQuestionWaitingStatus(status) {
  return (
    status === 'CORTEX_STEP_STATUS_WAITING' ||
    status === 'CORTEX_STEP_STATUS_PENDING' ||
    status === 'CORTEX_STEP_STATUS_RUNNING'
  );
}

function resolveTrajectoryStepIndex(step, arrayIndex, trajectoryId) {
  const srcInfo = step?.metadata?.sourceTrajectoryStepInfo;
  if (
    srcInfo &&
    typeof srcInfo.stepIndex === 'number' &&
    (!srcInfo.trajectoryId || srcInfo.trajectoryId === trajectoryId)
  ) {
    return srcInfo.stepIndex;
  }
  return arrayIndex;
}

function stripRecommendedPrefix(raw) {
  return String(raw || '').trim().replace(RECOMMENDED_PREFIX_RE, '').trim();
}

function normalizeNativeQuestions(step) {
  const rawList =
    step?.requestedInteraction?.askQuestion?.questions ||
    step?.askQuestion?.questions ||
    [];
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const question = String(item.question || '').trim();
    if (!question) continue;
    const rawOpts = Array.isArray(item.options) ? item.options : [];
    const options = [];
    for (let j = 0; j < rawOpts.length; j += 1) {
      const opt = rawOpts[j];
      if (typeof opt === 'string') {
        const text = opt.trim();
        if (text) options.push({ id: String(j + 1), text });
      } else if (opt && typeof opt === 'object') {
        const text = String(opt.text || opt.label || '').trim();
        const id = String(opt.id ?? j + 1).trim();
        if (text && id) options.push({ id, text });
      }
    }
    out.push({
      question,
      options,
      isMultiSelect: Boolean(item.isMultiSelect ?? item.is_multi_select),
    });
  }
  return out;
}

/**
 * Matches ONLY against explicit option IDs (`opt.id`).
 * Never conflates option IDs with display text (prevents `"1"` text matching option `"0"` with id `"1"`).
 */
function matchOptionById(rawId, options) {
  const clean = String(rawId ?? '').trim();
  if (!clean || !Array.isArray(options) || options.length === 0) return null;
  for (const opt of options) {
    if (opt.id === clean) return opt.id;
  }
  return null;
}

/**
 * Matches ONLY against option display text (`opt.text`, with optional `(Recommended)` prefix stripped).
 * Never falls back to `opt.id`.
 */
function matchOptionByText(rawText, options) {
  const clean = String(rawText ?? '').trim();
  if (!clean || !Array.isArray(options) || options.length === 0) return null;
  for (const opt of options) {
    if (opt.text === clean) return opt.id;
  }
  const stripped = stripRecommendedPrefix(clean);
  if (stripped) {
    for (const opt of options) {
      if (stripRecommendedPrefix(opt.text) === stripped) return opt.id;
    }
  }
  return null;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Splits a legacy formatted multi-question answer string (`1. Question: ...`) back into
 * per-question answer substrings using the exact native question prompts.
 */
function splitLegacyAnswerTextByQuestions(fallbackText, nativeQuestions) {
  const raw = String(fallbackText || '').trim();
  if (!raw || nativeQuestions.length === 0) return nativeQuestions.map(() => '');
  if (nativeQuestions.length === 1) {
    const q0 = nativeQuestions[0].question;
    const singlePrefixRe = new RegExp(`^1\\.\\s*${escapeRegExp(q0)}\\s*[:：]\\s*`);
    return [raw.replace(singlePrefixRe, '').trim()];
  }

  const anchors = [];
  let searchFrom = 0;
  for (let i = 0; i < nativeQuestions.length; i += 1) {
    const qText = nativeQuestions[i].question;
    const headerRe = new RegExp(`(?:^|\\n)${i + 1}\\.\\s*${escapeRegExp(qText)}\\s*[:：]\\s*`);
    const slice = raw.slice(searchFrom);
    const m = headerRe.exec(slice);
    if (m) {
      const matchStart = searchFrom + m.index;
      const contentStart = matchStart + m[0].length;
      anchors.push({ index: i, matchStart, contentStart });
      searchFrom = contentStart;
    }
  }

  if (anchors.length === 0) {
    // Fallback: line-by-line numbered headers (`1. ...: answer`) when question wording drifted slightly
    const lines = raw.split(/\r?\n/);
    const perQ = nativeQuestions.map(() => '');
    let currentIdx = -1;
    for (const line of lines) {
      const m = /^(\d+)\.\s*[^:：\n]+[:：]\s*(.*)$/.exec(line);
      if (m) {
        const idx = Number(m[1]) - 1;
        if (idx >= 0 && idx < nativeQuestions.length) {
          currentIdx = idx;
          perQ[currentIdx] = m[2].trim();
          continue;
        }
      }
      if (currentIdx >= 0) {
        perQ[currentIdx] = perQ[currentIdx] ? `${perQ[currentIdx]}\n${line}` : line;
      }
    }
    return perQ.map((s) => s.trim());
  }

  const perQ = nativeQuestions.map(() => '');
  for (let a = 0; a < anchors.length; a += 1) {
    const cur = anchors[a];
    const nextStart = a + 1 < anchors.length ? anchors[a + 1].matchStart : raw.length;
    perQ[cur.index] = raw.slice(cur.contentStart, nextStart).trim();
  }
  return perQ;
}

/**
 * Matches known option display texts within a single question's legacy plain-text answer
 * without mangling ambiguous free-form custom responses.
 *
 * - Single-select: ONLY exact full-string match against an option's text selects that option;
 *   anything else (e.g. `"No、Yes"` or prose mentioning an option) is preserved verbatim as `writeInResponse`.
 * - Multi-select: Peels leading option prefixes in order (matching PendingQuestionFormatter's
 *   `[selectedOptions..., customText]` layout bounded by `、` / `, `), leaving any remaining
 *   trailing custom commentary untouched.
 */
function parseLegacySingleQuestionAnswer(answerRaw, nativeQuestion) {
  const trimmed = String(answerRaw || '').trim();
  if (!trimmed) {
    return { selectedOptionIds: [], writeInResponse: '', skipped: true };
  }
  const options = Array.isArray(nativeQuestion?.options) ? nativeQuestion.options : [];
  if (options.length === 0) {
    return { selectedOptionIds: [], writeInResponse: trimmed, skipped: false };
  }

  // Exact single-option display-text match fast path (never matches option IDs)
  const exactId = matchOptionByText(trimmed, options);
  if (exactId) {
    return { selectedOptionIds: [exactId], writeInResponse: '', skipped: false };
  }

  // Single-select non-exact text is always a custom write-in — never carve options out of it!
  if (!nativeQuestion.isMultiSelect) {
    return { selectedOptionIds: [], writeInResponse: trimmed, skipped: false };
  }

  // Multi-select: match leading options greedily (longest-first among remaining unmatched options)
  // separated by standard Levity list delimiters (`、` or `, `).
  const candidateOpts = options
    .map((opt, order) => ({ ...opt, order, stripped: stripRecommendedPrefix(opt.text) }))
    .sort((a, b) => b.text.length - a.text.length);

  let remaining = trimmed;
  const matchedOrder = [];
  const matchedIds = new Set();

  let progressed = true;
  while (progressed && remaining.length > 0) {
    progressed = false;
    for (const opt of candidateOpts) {
      if (matchedIds.has(opt.id)) continue;
      const forms = opt.stripped && opt.stripped !== opt.text ? [opt.text, opt.stripped] : [opt.text];
      let matchedLen = -1;
      for (const form of forms) {
        if (!form || !remaining.startsWith(form)) continue;
        const after = remaining.slice(form.length);
        if (after.length === 0) {
          matchedLen = form.length;
          break;
        }
        const sepMatch = /^\s*(?:、|,\s*|\n)\s*/.exec(after);
        if (sepMatch) {
          matchedLen = form.length + sepMatch[0].length;
          break;
        }
      }
      if (matchedLen > 0) {
        remaining = remaining.slice(matchedLen).trimStart();
        matchedIds.add(opt.id);
        matchedOrder.push(opt);
        progressed = true;
        break;
      }
    }
  }

  matchedOrder.sort((a, b) => a.order - b.order);
  const selectedOptionIds = matchedOrder.map((o) => o.id);
  const writeInResponse = remaining.trim();

  return {
    selectedOptionIds,
    writeInResponse,
    skipped: selectedOptionIds.length === 0 && !writeInResponse,
  };
}

/**
 * Pure builder mapping structured `interactionAnswers` (preferred) OR legacy `fallbackText`
 * onto Antigravity's native `.exa.cortex_pb.AskQuestionEntry[]` list.
 */
export function buildAskQuestionEntries(
  nativeQuestions,
  { interactionAnswers = null, fallbackText = '' } = {}
) {
  if (!Array.isArray(nativeQuestions) || nativeQuestions.length === 0) {
    return [];
  }

  const hasStructured = Array.isArray(interactionAnswers) && interactionAnswers.length > 0;
  const legacySegments = hasStructured ? null : splitLegacyAnswerTextByQuestions(fallbackText, nativeQuestions);

  return nativeQuestions.map((nq, idx) => {
    let selectedOptionIds = [];
    let writeInResponse = '';
    let skipped = false;

    if (hasStructured) {
      const byIndex = interactionAnswers.find(
        (a) => a && typeof a === 'object' && Number.isInteger(a.questionIndex) && a.questionIndex === idx
      );
      if (
        byIndex &&
        typeof byIndex.question === 'string' &&
        byIndex.question.trim() &&
        byIndex.question.trim() !== nq.question
      ) {
        throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已更新为新问题，请刷新后重新选择', 409);
      }
      const byQuestion = interactionAnswers.find(
        (a) =>
          a &&
          typeof a === 'object' &&
          !Number.isInteger(a.questionIndex) &&
          typeof a.question === 'string' &&
          a.question.trim() === nq.question
      );
      const positionalCandidate = idx < interactionAnswers.length ? interactionAnswers[idx] : null;
      const canUsePositional =
        positionalCandidate &&
        typeof positionalCandidate === 'object' &&
        !Number.isInteger(positionalCandidate.questionIndex) &&
        !(typeof positionalCandidate.question === 'string' && positionalCandidate.question.trim());
      const ans = byIndex || byQuestion || (canUsePositional ? positionalCandidate : null);

      if (!ans || ans.skipped === true) {
        skipped = true;
      } else {
        const seen = new Set();
        const unmatchedCustom = [];
        if (Array.isArray(ans.selectedOptionIds)) {
          for (const rawId of ans.selectedOptionIds) {
            const clean = String(rawId ?? '').trim();
            if (!clean) continue;
            const id = matchOptionById(clean, nq.options);
            if (id) seen.add(id);
            else unmatchedCustom.push(clean);
          }
        }
        if (Array.isArray(ans.selectedOptions)) {
          for (const rawText of ans.selectedOptions) {
            const clean = String(rawText ?? '').trim();
            if (!clean) continue;
            const id = matchOptionByText(clean, nq.options);
            if (id) seen.add(id);
            else unmatchedCustom.push(clean);
          }
        }
        // Preserve original option order
        selectedOptionIds = nq.options.filter((o) => seen.has(o.id)).map((o) => o.id);
        if (!nq.isMultiSelect && selectedOptionIds.length > 1) {
          selectedOptionIds = selectedOptionIds.slice(0, 1);
        }
        const rawWriteIn = typeof ans.writeInResponse === 'string' ? ans.writeInResponse.trim() : '';
        const writeInParts = [...unmatchedCustom, ...(rawWriteIn ? [rawWriteIn] : [])];
        writeInResponse = writeInParts.join('\n').trim();
        skipped = selectedOptionIds.length === 0 && !writeInResponse;
      }
    } else {
      const parsed = parseLegacySingleQuestionAnswer(legacySegments[idx] || '', nq);
      selectedOptionIds = parsed.selectedOptionIds;
      writeInResponse = parsed.writeInResponse;
      skipped = parsed.skipped;
    }

    return {
      question: nq.question,
      options: nq.options,
      ...(nq.isMultiSelect ? { isMultiSelect: true } : {}),
      selectedOptionIds,
      ...(writeInResponse ? { writeInResponse } : {}),
      skipped,
    };
  });
}

/**
 * Formats structured `interactionAnswers` into readable plain text for legacy CLI fallback
 * if a client omitted `text`. Resolves both `selectedOptionIds` and `selectedOptions`.
 */
export function formatStructuredAnswersAsText(interactionAnswers, nativeQuestions = []) {
  if (!Array.isArray(interactionAnswers) || interactionAnswers.length === 0) return '';
  const qList = Array.isArray(nativeQuestions) ? nativeQuestions : [];
  const lines = [];
  const sorted = [...interactionAnswers]
    .filter((a) => a && typeof a === 'object' && a.skipped !== true)
    .sort((a, b) => {
      const ai = Number.isInteger(a.questionIndex) ? a.questionIndex : 0;
      const bi = Number.isInteger(b.questionIndex) ? b.questionIndex : 0;
      return ai - bi;
    });
  for (let i = 0; i < sorted.length; i += 1) {
    const ans = sorted[i];
    const qTitle = typeof ans.question === 'string' ? ans.question.trim() : '';
    let matchedQ = null;
    if (Number.isInteger(ans.questionIndex) && ans.questionIndex >= 0 && ans.questionIndex < qList.length) {
      matchedQ = qList[ans.questionIndex];
    } else if (qTitle) {
      matchedQ = qList.find((item) => String(item?.question || '').trim() === qTitle) || null;
    } else if (i < qList.length) {
      matchedQ = qList[i];
    }
    const rawOpts = Array.isArray(matchedQ?.options) ? matchedQ.options : [];
    const normalizedOpts = rawOpts.map((opt, idx) =>
      typeof opt === 'string'
        ? { id: String(idx + 1), text: opt.trim() }
        : { id: String(opt?.id ?? idx + 1).trim(), text: String(opt?.text || opt?.label || '').trim() }
    );
    const seenLabels = new Set();
    const parts = [];
    const pushPart = (val) => {
      const clean = String(val ?? '').trim();
      if (!clean || seenLabels.has(clean)) return;
      seenLabels.add(clean);
      parts.push(clean);
    };
    if (Array.isArray(ans.selectedOptionIds)) {
      for (const rawId of ans.selectedOptionIds) {
        const cleanId = String(rawId ?? '').trim();
        if (!cleanId) continue;
        const found = normalizedOpts.find((o) => o.id === cleanId);
        pushPart(found?.text || cleanId);
      }
    }
    if (Array.isArray(ans.selectedOptions)) {
      for (const rawOpt of ans.selectedOptions) {
        pushPart(rawOpt);
      }
    }
    if (typeof ans.writeInResponse === 'string' && ans.writeInResponse.trim()) {
      pushPart(ans.writeInResponse);
    }
    if (parts.length === 0) continue;
    const body = parts.join('、');
    const q = typeof ans.question === 'string' ? ans.question.trim() : '';
    if (sorted.length === 1 && !q) {
      lines.push(body);
    } else {
      const num = Number.isInteger(ans.questionIndex) ? ans.questionIndex + 1 : i + 1;
      lines.push(q ? `${num}. ${q}: ${body}` : `${num}. ${body}`);
    }
  }
  return lines.join('\n').trim();
}

function canonicalizeResponseTuple(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.map((e) => [
    String(e?.question || '').trim(),
    Array.isArray(e?.selectedOptionIds) ? e.selectedOptionIds.map((x) => String(x || '').trim()).filter(Boolean) : [],
    String(e?.writeInResponse || '').trim(),
    Boolean(e?.skipped),
  ]);
}

function responsesMatchSubmitted(recordedEntries, expectedResponses) {
  if (!Array.isArray(recordedEntries) || !Array.isArray(expectedResponses)) return false;
  if (recordedEntries.length !== expectedResponses.length) return false;
  const a = canonicalizeResponseTuple(recordedEntries);
  const b = canonicalizeResponseTuple(expectedResponses);
  return JSON.stringify(a) === JSON.stringify(b);
}

function verifyReadBackStepMatchesSubmission(checkBody, { trajectoryId, stepIndex, cancelled, responses }) {
  const traj = checkBody?.trajectory;
  if (!traj || String(traj.trajectoryId || '').trim() !== trajectoryId) {
    return false;
  }
  const steps = Array.isArray(traj.steps) ? traj.steps : [];
  const step = steps.find((s, i) => resolveTrajectoryStepIndex(s, i, trajectoryId) === stepIndex);
  if (!step || step.type !== 'CORTEX_STEP_TYPE_ASK_QUESTION') {
    return false;
  }
  if (isAskQuestionWaitingStatus(step.status)) {
    return false;
  }

  // Prefer explicit completedInteractions verification when Antigravity populates it,
  // checking BOTH embedded trajectoryId/stepIndex (when present) and exact askQuestion payload.
  const completed = Array.isArray(step.completedInteractions) ? step.completedInteractions : [];
  const completedAskRecords = completed
    .map((ci) => {
      const container = ci?.response && typeof ci.response === 'object' ? ci.response : ci;
      const aq = container?.askQuestion || null;
      if (!aq || typeof aq !== 'object') return null;
      const embTraj = typeof container?.trajectoryId === 'string' ? container.trajectoryId.trim() : '';
      const embStep = typeof container?.stepIndex === 'number' ? container.stepIndex : null;
      return { aq, embTraj, embStep };
    })
    .filter(Boolean);
  if (completedAskRecords.length > 0) {
    return completedAskRecords.some(({ aq, embTraj, embStep }) => {
      if (embTraj && embTraj !== trajectoryId) return false;
      if (embStep !== null && embStep !== stepIndex) return false;
      const recCancelled = Boolean(aq.cancelled);
      if (cancelled) return recCancelled === true;
      return recCancelled === false && responsesMatchSubmitted(aq.responses, responses);
    });
  }

  if (cancelled) {
    return step.status === 'CORTEX_STEP_STATUS_CANCELED';
  }
  if (step.status !== 'CORTEX_STEP_STATUS_DONE') {
    return false;
  }
  // Verify persisted question responses on `step.askQuestion.questions` (Antigravity's resolved step shape).
  const recordedQuestions = step?.askQuestion?.questions;
  if (!Array.isArray(recordedQuestions) || recordedQuestions.length === 0) {
    return false;
  }
  return responsesMatchSubmitted(recordedQuestions, responses);
}

export function buildCanonicalAskQuestionRetryKey({
  conversationId,
  trajectoryId,
  stepIndex,
  cancelled,
  responses,
}) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'native_ask_v1',
        String(conversationId || ''),
        String(trajectoryId || ''),
        Number(stepIndex),
        Boolean(cancelled),
        cancelled ? [] : canonicalizeResponseTuple(responses),
      ])
    )
    .digest('hex');
}

export class InteractionService {
  constructor({ metaStore = null, fetchFn = globalThis.fetch, timeoutMs = 8000 } = {}) {
    this.metaStore = metaStore;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  resolveEndpoints() {
    const candidates = [];
    const saved = this.metaStore?.getLsEndpoint?.();
    if (saved?.address && saved?.csrf) {
      candidates.push({ address: saved.address, csrf: saved.csrf, source: 'meta' });
    }
    const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const envCsrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    if (envAddr && envCsrf) {
      if (!candidates.some((c) => c.address === envAddr && c.csrf === envCsrf)) {
        candidates.push({ address: envAddr, csrf: envCsrf, source: 'env' });
      }
    }
    const valid = [];
    for (const c of candidates) {
      const baseUrl = normalizeLoopbackBaseUrl(c.address);
      if (baseUrl) {
        valid.push({ baseUrl, address: c.address, csrf: c.csrf, source: c.source });
      }
    }
    return valid;
  }

  resolveEndpoint() {
    return this.resolveEndpoints()[0] || null;
  }

  isAvailable() {
    return Boolean(this.resolveEndpoint() && typeof this.fetchFn === 'function');
  }

  async #callRpcOnEndpoint(
    endpoint,
    methodName,
    payload,
    { timeoutMs = this.timeoutMs, allowAuthHeaderRetry = true, isMutation = false } = {}
  ) {
    const invoke = async (headerName) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.fetchFn(
          `${endpoint.baseUrl}/exa.language_server_pb.LanguageServerService/${methodName}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              [headerName]: endpoint.csrf,
            },
            body: JSON.stringify(payload || {}),
            signal: controller.signal,
          }
        );
        let rawText = '';
        if (typeof res.text === 'function') {
          rawText = await res.text();
        } else if (typeof res.json === 'function') {
          const parsedObj = await res.json();
          rawText = parsedObj === undefined ? '' : JSON.stringify(parsedObj);
        }
        let body = null;
        if (rawText && rawText.trim()) {
          try {
            body = JSON.parse(rawText);
          } catch {
            if (res.ok) {
              throw new InteractionServiceError(
                'INVALID_RESPONSE',
                `LanguageServerService.${methodName} 返回了无效 JSON`,
                502
              );
            }
            body = null;
          }
        }
        return { res, body, headerName };
      } catch (err) {
        if (err instanceof InteractionServiceError) throw err;
        if (err?.name === 'AbortError') {
          throw new InteractionServiceError('TIMEOUT', '桌面端响应超时', 504);
        }
        throw new InteractionServiceError(
          'NETWORK_ERROR',
          err?.message || '无法连接本地 Antigravity 服务',
          503,
          { fallbackAllowed: !isMutation }
        );
      } finally {
        clearTimeout(timer);
      }
    };

    const primaryHeader = endpoint.csrfHeader || 'x-antigravity-csrf-token';
    const alternateHeader =
      primaryHeader === 'x-antigravity-csrf-token' ? 'x-codeium-csrf-token' : 'x-antigravity-csrf-token';

    let { res, body, headerName } = await invoke(primaryHeader);
    const firstConnectCode = String(body?.code || '').toLowerCase();
    const shouldRetryAltHeader =
      allowAuthHeaderRetry &&
      !isMutation &&
      res &&
      (res.status === 401 || (res.status === 403 && firstConnectCode !== 'permission_denied'));
    if (shouldRetryAltHeader) {
      ({ res, body, headerName } = await invoke(alternateHeader));
    }

    if (!res.ok) {
      const msg = body?.message || body?.error || `LanguageServerService.${methodName} HTTP ${res.status}`;
      const connectCode = String(body?.code || '').toLowerCase();
      if (res.status === 501 || connectCode === 'unimplemented') {
        throw new InteractionServiceError('UNSUPPORTED', '当前 Antigravity 版本暂不支持原生提交提问', 501, {
          fallbackAllowed: true,
        });
      }
      if (res.status === 504 || connectCode === 'deadline_exceeded') {
        throw new InteractionServiceError('TIMEOUT', '桌面端响应超时', 504);
      }
      if (res.status === 404 || connectCode === 'not_found') {
        if (isMutation) {
          throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已在桌面端结束，请刷新会话', 409, {
            fallbackAllowed: false,
          });
        }
        throw new InteractionServiceError('NOT_FOUND', '未在桌面服务中找到该会话轨迹', 404, {
          fallbackAllowed: true,
        });
      }
      if (connectCode === 'permission_denied') {
        throw new InteractionServiceError('PERMISSION_DENIED', msg || '桌面端拒绝了该交互请求', 403);
      }
      if (res.status === 401 || res.status === 403 || connectCode === 'unauthenticated') {
        throw new InteractionServiceError(
          'UNAUTHENTICATED',
          '桌面端会话服务凭据已轮换，请稍候重试',
          503,
          { fallbackAllowed: !isMutation }
        );
      }
      throw new InteractionServiceError('RPC_ERROR', msg, res.status >= 400 && res.status < 600 ? res.status : 502);
    }
    return { body: body || {}, csrfHeader: headerName };
  }

  async #callRpc(
    methodName,
    payload,
    { timeoutMs = this.timeoutMs, retryableEndpoints = true, endpoint = null, isMutation = false } = {}
  ) {
    if (endpoint) {
      const { body, csrfHeader } = await this.#callRpcOnEndpoint(endpoint, methodName, payload, {
        timeoutMs,
        allowAuthHeaderRetry: !isMutation && !endpoint.csrfHeader,
        isMutation,
      });
      return {
        body,
        endpoint: { ...endpoint, csrfHeader },
      };
    }
    const endpoints = this.resolveEndpoints();
    if (endpoints.length === 0 || typeof this.fetchFn !== 'function') {
      throw new InteractionServiceError(
        'LS_UNAVAILABLE',
        '桌面端 Antigravity 服务尚未就绪',
        503,
        { fallbackAllowed: !isMutation }
      );
    }

    let lastErr = null;
    const limit = retryableEndpoints && !isMutation ? endpoints.length : 1;
    for (let i = 0; i < limit; i += 1) {
      try {
        const { body, csrfHeader } = await this.#callRpcOnEndpoint(endpoints[i], methodName, payload, {
          timeoutMs,
          allowAuthHeaderRetry: !isMutation,
          isMutation,
        });
        return { body, endpoint: { ...endpoints[i], csrfHeader } };
      } catch (err) {
        lastErr = err;
        const canRetry =
          retryableEndpoints &&
          !isMutation &&
          err instanceof InteractionServiceError &&
          (err.code === 'UNAUTHENTICATED' || err.code === 'NETWORK_ERROR');
        if (!canRetry || i === limit - 1) {
          throw err;
        }
      }
    }
    throw lastErr;
  }

  async findActiveAskQuestion(conversationId, { expectedStepIndex = null, expectedPrompt = '' } = {}) {
    const id = String(conversationId || '').trim();
    if (!SAFE_CONV_RE.test(id)) {
      throw new InteractionServiceError('INVALID_ID', '无效的会话 ID', 400);
    }
    const { body: res, endpoint } = await this.#callRpc('GetCascadeTrajectory', { cascadeId: id });
    const traj = res?.trajectory;
    const trajectoryId = typeof traj?.trajectoryId === 'string' ? traj.trajectoryId.trim() : '';
    const steps = Array.isArray(traj?.steps) ? traj.steps : [];
    if (!trajectoryId || steps.length === 0) {
      throw new InteractionServiceError('NOT_FOUND', '未找到该会话轨迹', 404, { fallbackAllowed: true });
    }

    const normExpected = String(expectedPrompt || '').trim();
    const hasExpectedIndex =
      typeof expectedStepIndex === 'number' && Number.isInteger(expectedStepIndex) && expectedStepIndex >= 0;

    // If caller pinned an exact SQLite ask-step-<idx>, inspect that exact step strictly.
    if (hasExpectedIndex) {
      const targetStep = steps.find(
        (s, i) => resolveTrajectoryStepIndex(s, i, trajectoryId) === expectedStepIndex
      );
      if (targetStep && targetStep.type === 'CORTEX_STEP_TYPE_ASK_QUESTION') {
        if (!isAskQuestionWaitingStatus(targetStep.status)) {
          throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已在桌面端结束，请刷新会话', 409);
        }
        const questions = normalizeNativeQuestions(targetStep);
        if (questions.length === 0) {
          throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已失效，请刷新会话', 409);
        }
        if (normExpected && questions[0].question !== normExpected) {
          throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已更新为新问题，请刷新后重新选择', 409);
        }
        return { trajectoryId, stepIndex: expectedStepIndex, questions, endpoint };
      }
      // If an expected ask-step index is now another step type or missing, the interaction is stale —
      // NEVER fall back to CLI and risk sending a stale answer as a fresh user message!
      throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已在桌面端结束，请刷新会话', 409);
    }

    // Hook-only interaction (no pinned SQLite step index): scan from tail for latest native ask_question.
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i];
      if (!step || step.type !== 'CORTEX_STEP_TYPE_ASK_QUESTION') continue;
      const stepIdx = resolveTrajectoryStepIndex(step, i, trajectoryId);
      if (!isAskQuestionWaitingStatus(step.status)) {
        throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已在桌面端结束，请刷新会话', 409);
      }
      const questions = normalizeNativeQuestions(step);
      if (questions.length === 0) continue;
      if (normExpected && questions[0].question !== normExpected) {
        throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已更新为新问题，请刷新后重新选择', 409);
      }
      return { trajectoryId, stepIndex: stepIdx, questions, endpoint };
    }

    throw new InteractionServiceError('NON_NATIVE_STEP', '当前会话未处于原生提问等待状态', 501, {
      fallbackAllowed: true,
    });
  }

  async submitAskQuestion(
    conversationId,
    {
      expectedStepIndex = null,
      expectedPrompt = '',
      interactionAnswers = null,
      fallbackText = '',
      cancelled = false,
      onBeforeSubmit = null,
    } = {}
  ) {
    const active = await this.findActiveAskQuestion(conversationId, {
      expectedStepIndex,
      expectedPrompt,
    });

    if (!cancelled && Array.isArray(interactionAnswers) && interactionAnswers.length > 0) {
      for (const a of interactionAnswers) {
        if (!a || typeof a !== 'object') continue;
        const qStr = typeof a.question === 'string' ? a.question.trim() : '';
        const hasPayload =
          Boolean(qStr) ||
          (Array.isArray(a.selectedOptions) && a.selectedOptions.length > 0) ||
          (Array.isArray(a.selectedOptionIds) && a.selectedOptionIds.length > 0) ||
          (typeof a.writeInResponse === 'string' && Boolean(a.writeInResponse.trim()));
        if (Number.isInteger(a.questionIndex)) {
          if (a.questionIndex < 0 || a.questionIndex >= active.questions.length) {
            if (hasPayload) {
              throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已更新为新问题，请刷新后重新选择', 409);
            }
          } else if (qStr && active.questions[a.questionIndex].question !== qStr) {
            throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已更新为新问题，请刷新后重新选择', 409);
          }
        } else if (qStr && !active.questions.some((nq) => nq.question === qStr)) {
          throw new InteractionServiceError('INTERACTION_STALE', '该确认提示已更新为新问题，请刷新后重新选择', 409);
        }
      }
    }

    const responses = cancelled
      ? []
      : buildAskQuestionEntries(active.questions, { interactionAnswers, fallbackText });

    // Only treat as explicit skip-all when EVERY active native question is explicitly matched with `skipped: true`
    // (out-of-bounds indices or partial stale payloads must never bypass the non-empty answer check).
    let explicitSkipAll = false;
    if (!cancelled && Array.isArray(interactionAnswers) && interactionAnswers.length > 0 && active.questions.length > 0) {
      let matchedExplicitSkips = 0;
      for (let idx = 0; idx < active.questions.length; idx += 1) {
        const nq = active.questions[idx];
        const matched =
          interactionAnswers.find(
            (a) => a && typeof a === 'object' && Number.isInteger(a.questionIndex) && a.questionIndex === idx
          ) ||
          interactionAnswers.find(
            (a) =>
              a &&
              typeof a === 'object' &&
              !Number.isInteger(a.questionIndex) &&
              typeof a.question === 'string' &&
              a.question.trim() === nq.question
          );
        if (matched && matched.skipped === true) {
          matchedExplicitSkips += 1;
        }
      }
      explicitSkipAll = matchedExplicitSkips === active.questions.length;
    }
    if (!cancelled && !explicitSkipAll && (responses.length === 0 || responses.every((r) => r.skipped))) {
      throw new InteractionServiceError('EMPTY_ANSWER', '请至少选择一个选项或填写回答内容', 400);
    }

    const canonicalKey = buildCanonicalAskQuestionRetryKey({
      conversationId,
      trajectoryId: active.trajectoryId,
      stepIndex: active.stepIndex,
      cancelled: Boolean(cancelled),
      responses,
    });
    if (typeof onBeforeSubmit === 'function') {
      await onBeforeSubmit(canonicalKey);
    }

    const payload = {
      cascadeId: conversationId,
      interaction: {
        trajectoryId: active.trajectoryId,
        stepIndex: active.stepIndex,
        askQuestion: {
          cancelled: Boolean(cancelled),
          ...(cancelled ? {} : { responses }),
        },
      },
    };

    try {
      await this.#callRpc('HandleCascadeUserInteraction', payload, {
        endpoint: active.endpoint,
        retryableEndpoints: false,
        isMutation: true,
      });
      return {
        ok: true,
        answeredNatively: true,
        trajectoryId: active.trajectoryId,
        stepIndex: active.stepIndex,
        cancelled: Boolean(cancelled),
        responses,
        canonicalKey,
      };
    } catch (err) {
      if (
        err instanceof InteractionServiceError &&
        (err.code === 'TIMEOUT' || err.code === 'NETWORK_ERROR' || err.code === 'INVALID_RESPONSE')
      ) {
        // Read back the exact trajectory + step + recorded response once before declaring ambiguity.
        try {
          const { body: check } = await this.#callRpc(
            'GetCascadeTrajectory',
            { cascadeId: conversationId },
            { endpoint: active.endpoint, timeoutMs: 3000, retryableEndpoints: false }
          );
          if (
            verifyReadBackStepMatchesSubmission(check, {
              trajectoryId: active.trajectoryId,
              stepIndex: active.stepIndex,
              cancelled: Boolean(cancelled),
              responses,
            })
          ) {
            return {
              ok: true,
              answeredNatively: true,
              trajectoryId: active.trajectoryId,
              stepIndex: active.stepIndex,
              cancelled: Boolean(cancelled),
              responses,
              canonicalKey,
            };
          }
        } catch {
          // Fall through to SEND_OUTCOME_AMBIGUOUS
        }
        throw new InteractionServiceError(
          'SEND_OUTCOME_AMBIGUOUS',
          '未能确认桌面端是否收到回答，请先刷新会话',
          504,
          { canonicalKey }
        );
      }
      throw err;
    }
  }
}
