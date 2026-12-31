/**
 * ConversationService — Wraps official Antigravity v2.35.0+ Connect HTTP+JSON
 * `product.v1.ConversationService` (`GetConversation`, `UpdateConversation`,
 * `DeleteConversation`) using the documented `ANTIGRAVITY_LS_ADDRESS` &
 * `ANTIGRAVITY_CSRF_TOKEN` contract (`x-antigravity-csrf-token`).
 */

import { safeJsonStringify, safeTruncate } from './unicode-safe.mjs';

const SAFE_CONV_RE = /^[0-9a-zA-Z_-]{6,64}$/;

export class ConversationServiceError extends Error {
  constructor(code, message, statusCode = 500, { isConnectNotFound = false } = {}) {
    super(message);
    this.name = 'ConversationServiceError';
    this.code = code;
    this.statusCode = statusCode;
    this.isConnectNotFound = Boolean(isConnectNotFound);
  }
}

export function normalizeLoopbackBaseUrl(rawAddress) {
  const trimmed = String(rawAddress || '').trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    return null;
  }
  return parsed.origin;
}

export class ConversationService {
  constructor({ metaStore = null, fetchFn = globalThis.fetch, timeoutMs = 8000 } = {}) {
    this.metaStore = metaStore;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
    this._queues = new Map();
  }

  resolveEndpoints() {
    const candidates = [];
    // Prefer fresh hook-persisted LS endpoint first so credential/port rotation after Antigravity restart heals immediately.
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

  #enqueue(conversationId, taskFn) {
    const prev = this._queues.get(conversationId) || Promise.resolve();
    const next = prev.then(taskFn);
    const tracked = next
      .then(() => {}, () => {})
      .finally(() => {
        if (this._queues.get(conversationId) === tracked) {
          this._queues.delete(conversationId);
        }
      });
    this._queues.set(conversationId, tracked);
    return next;
  }

  async #callRpcOnEndpoint(endpoint, methodName, payload, { timeoutMs = this.timeoutMs, allowLegacyCsrf = false } = {}) {
    const invoke = async (headerName) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.fetchFn(
          `${endpoint.baseUrl}/product.v1.ConversationService/${methodName}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              [headerName]: endpoint.csrf,
            },
            body: safeJsonStringify(payload || {}),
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
              throw new ConversationServiceError('INVALID_RESPONSE', `ConversationService.${methodName} 返回了无效 JSON`, 502);
            }
            body = null;
          }
        }
        return { res, body };
      } catch (err) {
        if (err instanceof ConversationServiceError) throw err;
        if (err?.name === 'AbortError') {
          throw new ConversationServiceError('TIMEOUT', '桌面端响应超时', 504);
        }
        throw new ConversationServiceError('NETWORK_ERROR', err?.message || '无法连接本地 Antigravity 服务', 503);
      } finally {
        clearTimeout(timer);
      }
    };

    let { res, body } = await invoke('x-antigravity-csrf-token');
    if (allowLegacyCsrf && res && (res.status === 401 || res.status === 403)) {
      ({ res, body } = await invoke('x-codeium-csrf-token'));
    }

    if (!res.ok) {
      const msg = body?.message || body?.error || `ConversationService.${methodName} HTTP ${res.status}`;
      const isConnectNotFound = body?.code === 'not_found';
      if (res.status === 404 || isConnectNotFound) {
        throw new ConversationServiceError(
          'NOT_FOUND',
          '未找到该会话，可能已在桌面端删除',
          404,
          { isConnectNotFound }
        );
      }
      if (res.status === 401 || res.status === 403 || body?.code === 'unauthenticated') {
        throw new ConversationServiceError('UNAUTHENTICATED', '桌面端会话服务凭据已轮换，请稍候重试', 503);
      }
      if (res.status === 501 || body?.code === 'unimplemented') {
        throw new ConversationServiceError('UNSUPPORTED', '当前 Antigravity 桌面版本暂不支持此操作（需 v2.35.0+）', 501);
      }
      throw new ConversationServiceError('RPC_ERROR', msg, res.status >= 400 && res.status < 600 ? res.status : 502);
    }
    return body || {};
  }

  async #callRpc(methodName, payload, { timeoutMs = this.timeoutMs, allowLegacyCsrf = false } = {}) {
    const endpoints = this.resolveEndpoints();
    if (endpoints.length === 0 || typeof this.fetchFn !== 'function') {
      throw new ConversationServiceError(
        'LS_UNAVAILABLE',
        '桌面端 Antigravity 服务尚未就绪，请先打开或活跃任意一个桌面会话后再试',
        503
      );
    }

    let lastErr = null;
    for (let i = 0; i < endpoints.length; i++) {
      try {
        return await this.#callRpcOnEndpoint(endpoints[i], methodName, payload, { timeoutMs, allowLegacyCsrf });
      } catch (err) {
        lastErr = err;
        const retryableEndpointErr =
          err instanceof ConversationServiceError &&
          (err.code === 'UNAUTHENTICATED' || err.code === 'NETWORK_ERROR');
        if (!retryableEndpointErr || i === endpoints.length - 1) {
          throw err;
        }
      }
    }
    throw lastErr;
  }

  async getConversation(conversationId) {
    const id = String(conversationId || '').trim();
    if (!SAFE_CONV_RE.test(id)) {
      throw new ConversationServiceError('INVALID_ID', '无效的会话 ID', 400);
    }
    const res = await this.#callRpc('GetConversation', { conversationId: id }, { allowLegacyCsrf: true });
    return res?.conversation || res;
  }

  async updateAnnotations(conversationId, annotations = {}) {
    const id = String(conversationId || '').trim();
    if (!SAFE_CONV_RE.test(id)) {
      throw new ConversationServiceError('INVALID_ID', '无效的会话 ID', 400);
    }
    const clean = {};
    if (Object.prototype.hasOwnProperty.call(annotations, 'title')) {
      const title = safeTruncate(String(annotations.title ?? '').trim(), 120);
      if (!title) {
        throw new ConversationServiceError('INVALID_TITLE', '会话标题不能为空', 400);
      }
      clean.title = title;
    }
    if (Object.prototype.hasOwnProperty.call(annotations, 'pinned')) {
      if (typeof annotations.pinned !== 'boolean') {
        throw new ConversationServiceError('INVALID_PINNED', 'pinned 必须为布尔值', 400);
      }
      clean.pinned = annotations.pinned;
    }
    if (Object.prototype.hasOwnProperty.call(annotations, 'archived')) {
      if (typeof annotations.archived !== 'boolean') {
        throw new ConversationServiceError('INVALID_ARCHIVED', 'archived 必须为布尔值', 400);
      }
      clean.archived = annotations.archived;
    }
    if (Object.keys(clean).length === 0) {
      throw new ConversationServiceError('EMPTY_UPDATE', '缺少需要更新的字段', 400);
    }

    return this.#enqueue(id, async () => {
      try {
        const res = await this.#callRpc('UpdateConversation', {
          conversationId: id,
          annotations: clean,
        });
        const conv = res?.conversation || res;
        return {
          ok: true,
          conversationId: id,
          annotations: conv?.annotations || clean,
          conversation: conv,
        };
      } catch (err) {
        // On timeout, read back authoritative state rather than blindly replaying.
        if (err instanceof ConversationServiceError && err.code === 'TIMEOUT') {
          try {
            const readback = await this.getConversation(id);
            const ann = readback?.annotations || {};
            const matches = Object.entries(clean).every(([k, v]) => ann[k] === v);
            if (matches) {
              return {
                ok: true,
                conversationId: id,
                annotations: ann,
                conversation: readback,
              };
            }
          } catch {
            // Fall through and surface original timeout error
          }
        }
        throw err;
      }
    });
  }

  async deleteConversation(conversationId) {
    const id = String(conversationId || '').trim();
    if (!SAFE_CONV_RE.test(id)) {
      throw new ConversationServiceError('INVALID_ID', '无效的会话 ID', 400);
    }
    return this.#enqueue(id, async () => {
      try {
        await this.#callRpc('DeleteConversation', { conversationId: id });
        return { ok: true, conversationId: id, deleted: true };
      } catch (err) {
        if (err instanceof ConversationServiceError && err.code === 'TIMEOUT') {
          try {
            await this.getConversation(id);
          } catch (rbErr) {
            if (rbErr instanceof ConversationServiceError && rbErr.isConnectNotFound) {
              return { ok: true, conversationId: id, deleted: true };
            }
          }
        }
        throw err;
      }
    });
  }
}
