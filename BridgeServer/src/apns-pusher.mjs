/**
 * ApnsPusher — Zero-dependency Apple Push Notification service (APNs) HTTP/2 client
 * with ES256 token authentication, foreground presence suppression, and dead-token pruning.
 */
import { createHash, sign as cryptoSign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http2 from 'node:http2';
import { stripInlineAttachmentMarkdown } from './inline-attachments.mjs';
import { safeJsonStringify, safeTruncate } from './unicode-safe.mjs';

const PRESENCE_LEASE_MS = 45_000;
const JWT_TTL_SEC = 50 * 60;
const TOKEN_RE = /^[0-9a-f]{32,200}$/i;

function base64Url(input) {
  return Buffer.from(input).toString('base64url');
}

export function isValidApnsToken(token) {
  return TOKEN_RE.test(String(token || '').trim());
}

export function hashDeviceToken(token) {
  return createHash('sha256').update(String(token).toLowerCase()).digest('hex').slice(0, 24);
}

function firstNonBlankString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function parseStrictBooleanEnv(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s) return { set: false, valid: true, value: false };
  if (['1', 'true', 'yes'].includes(s)) return { set: true, valid: true, value: true };
  if (['0', 'false', 'no'].includes(s)) return { set: true, valid: true, value: false };
  return { set: true, valid: false, value: false, raw: s };
}

export class ApnsPusher {
  constructor({
    metaStore,
    keyPath = firstNonBlankString(process.env.LEVITY_APNS_KEY_PATH, process.env.ANTIGRAVITYZ_APNS_KEY_PATH),
    keyId = firstNonBlankString(process.env.LEVITY_APNS_KEY_ID, process.env.ANTIGRAVITYZ_APNS_KEY_ID),
    teamId = firstNonBlankString(process.env.LEVITY_APNS_TEAM_ID, process.env.ANTIGRAVITYZ_APNS_TEAM_ID),
    bundleId = firstNonBlankString(process.env.LEVITY_APNS_BUNDLE_ID, process.env.ANTIGRAVITYZ_APNS_BUNDLE_ID) || 'xyz.spaceshuttle.antigravityz',
    relayUrl = process.env.LEVITY_PUSH_RELAY_URL ?? 'https://push.spaceshuttle.xyz/v1/push',
    relayKey = firstNonBlankString(process.env.LEVITY_PUSH_RELAY_KEY),
    defaultEnv = firstNonBlankString(process.env.LEVITY_APNS_ENV, process.env.ANTIGRAVITYZ_APNS_ENV) || 'production',
    transport,
    requireDirect,
    sendFn = null,
  } = {}) {
    this.metaStore = metaStore;
    this.keyPath = String(keyPath || '').trim();
    this.keyId = String(keyId || '').trim();
    this.teamId = String(teamId || '').trim();
    this.bundleId = String(bundleId || '').trim() || 'xyz.spaceshuttle.antigravityz';
    const rawRelay = String(relayUrl ?? '').trim();
    this.relayUrl = rawRelay && rawRelay.toLowerCase() !== 'off' ? rawRelay : '';
    this.relayKey = String(relayKey || '').trim();
    this.defaultEnv = defaultEnv === 'sandbox' ? 'sandbox' : 'production';
    this.configError = null;

    // Resolve transport: ignore blank env vars, but fail closed if caller explicitly passed
    // a non-undefined empty/non-string/unrecognized value so typos NEVER fall back to public relay.
    const envTransport = firstNonBlankString(process.env.LEVITY_APNS_TRANSPORT, process.env.ANTIGRAVITYZ_APNS_TRANSPORT);
    if (transport === undefined) {
      const t = (envTransport || 'auto').toLowerCase();
      if (['auto', 'direct', 'relay', 'disabled'].includes(t)) {
        this.requestedTransport = t;
      } else {
        this.requestedTransport = 'disabled';
        this.configError = 'invalid_apns_transport';
        console.error(`[Levity APNs] Invalid APNs transport "${t}"; failing closed to disabled.`);
      }
    } else if (typeof transport !== 'string' || !transport.trim()) {
      this.requestedTransport = 'disabled';
      this.configError = 'invalid_apns_transport';
      console.error('[Levity APNs] Invalid empty/non-string APNs transport; failing closed to disabled.');
    } else {
      const t = transport.trim().toLowerCase();
      if (['auto', 'direct', 'relay', 'disabled'].includes(t)) {
        this.requestedTransport = t;
      } else {
        this.requestedTransport = 'disabled';
        this.configError = 'invalid_apns_transport';
        console.error(`[Levity APNs] Invalid APNs transport "${t}"; failing closed to disabled.`);
      }
    }

    // Resolve requireDirect strictly: invalid explicit boolean/env values fail closed to disabled (never silently false -> relay).
    let resolvedRequireDirect = false;
    if (requireDirect === undefined) {
      const envReq = parseStrictBooleanEnv(
        firstNonBlankString(process.env.LEVITY_APNS_REQUIRE_DIRECT, process.env.ANTIGRAVITYZ_APNS_REQUIRE_DIRECT)
      );
      if (!envReq.valid) {
        this.requestedTransport = 'disabled';
        this.configError = this.configError || 'invalid_apns_require_direct';
        resolvedRequireDirect = true;
        console.error(`[Levity APNs] Invalid APNs requireDirect env value "${envReq.raw}"; failing closed to disabled.`);
      } else {
        resolvedRequireDirect = envReq.value;
      }
    } else if (typeof requireDirect === 'boolean') {
      resolvedRequireDirect = requireDirect;
    } else {
      this.requestedTransport = 'disabled';
      this.configError = this.configError || 'invalid_apns_require_direct';
      resolvedRequireDirect = true;
      console.error('[Levity APNs] Invalid non-boolean APNs requireDirect option; failing closed to disabled.');
    }

    this.requireDirect = resolvedRequireDirect || this.requestedTransport === 'direct';
    this.sendFn = sendFn;

    this.privateKeyPem = '';
    const hasAnyDirectField = Boolean(this.keyPath || this.keyId || this.teamId);
    // Strict privacy boundary: if the host explicitly requested direct APNs OR configured
    // direct APNs credentials, NEVER silently fall back to the public push relay on key/config errors.
    this.directEnforced = this.requireDirect || (this.requestedTransport === 'auto' && hasAnyDirectField);

    if (this.requestedTransport !== 'relay' && this.requestedTransport !== 'disabled') {
      if (this.keyPath) {
        if (!existsSync(this.keyPath)) {
          this.configError = 'direct_apns_key_missing';
          console.error(`[Levity APNs] Direct APNs key file not found at ${this.keyPath}; refusing relay fallback.`);
        } else {
          try {
            const pem = readFileSync(this.keyPath, 'utf-8');
            if (!pem || !pem.trim()) {
              this.configError = 'direct_apns_key_empty';
              console.error(`[Levity APNs] Direct APNs key file is empty at ${this.keyPath}; refusing relay fallback.`);
            } else {
              this.privateKeyPem = pem;
            }
          } catch (err) {
            this.configError = 'direct_apns_key_unreadable';
            console.error('[Levity APNs] Unable to read direct APNs key file; refusing relay fallback:', err?.message);
          }
        }
      }
      if (this.directEnforced && !this.configError && !this.hasDirectKey()) {
        this.configError = 'direct_apns_incomplete_config';
        console.error('[Levity APNs] Direct APNs configuration is incomplete (keyPath/keyId/teamId/bundleId); refusing relay fallback.');
      }
    }

    this.cachedJwt = { token: '', issuedAtSec: 0 };
    this.presenceByDevice = new Map(); // deviceId -> { active, visibleConversationId, expiresAt }
    this.notifiedEventIds = new Set();
  }

  hasDirectKey() {
    return Boolean(this.privateKeyPem && this.keyId && this.teamId && this.bundleId);
  }

  getTransportMode() {
    if (this.requestedTransport === 'disabled') return 'disabled';
    if (this.requestedTransport === 'relay') {
      return this.relayUrl ? 'relay' : 'disabled';
    }
    if (this.directEnforced) {
      return this.hasDirectKey() && !this.configError ? 'direct' : 'disabled';
    }
    if (this.hasDirectKey()) return 'direct';
    if (this.relayUrl) return 'relay';
    return 'disabled';
  }

  getConfigError() {
    return this.configError;
  }

  isConfigured() {
    if (this.requestedTransport === 'disabled') return false;
    if (this.directEnforced && (!this.hasDirectKey() || Boolean(this.configError))) {
      return false;
    }
    if (this.sendFn) return true;
    return this.getTransportMode() !== 'disabled';
  }

  updatePresence({ deviceId, active = true, visibleConversationId = null }) {
    if (!deviceId) return;
    const cleanId = String(deviceId).slice(0, 120);
    if (!active) {
      this.presenceByDevice.delete(cleanId);
      return;
    }
    this.presenceByDevice.set(cleanId, {
      active: true,
      visibleConversationId: visibleConversationId ? String(visibleConversationId) : null,
      expiresAt: Date.now() + PRESENCE_LEASE_MS,
    });
  }

  getActiveViewerDeviceIds(conversationId) {
    const viewers = new Set();
    if (!conversationId) return viewers;
    const now = Date.now();
    for (const [id, entry] of this.presenceByDevice.entries()) {
      if (now >= entry.expiresAt) {
        this.presenceByDevice.delete(id);
        continue;
      }
      if (entry.active && entry.visibleConversationId === conversationId) {
        viewers.add(id);
      }
    }
    return viewers;
  }

  getActiveViewerCount(conversationId) {
    return this.getActiveViewerDeviceIds(conversationId).size;
  }

  isConversationActivelyViewed(conversationId) {
    return this.getActiveViewerCount(conversationId) > 0;
  }

  #buildJwt() {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.cachedJwt.token && nowSec - this.cachedJwt.issuedAtSec < JWT_TTL_SEC) {
      return this.cachedJwt.token;
    }
    const header = base64Url(JSON.stringify({ alg: 'ES256', kid: this.keyId }));
    const claims = base64Url(JSON.stringify({ iss: this.teamId, iat: nowSec }));
    const signingInput = `${header}.${claims}`;
    const signature = cryptoSign('sha256', Buffer.from(signingInput), {
      key: this.privateKeyPem,
      dsaEncoding: 'ieee-p1363',
    });
    const jwt = `${signingInput}.${signature.toString('base64url')}`;
    this.cachedJwt = { token: jwt, issuedAtSec: nowSec };
    return jwt;
  }

  async #sendViaRelay({ token, environment, payload, collapseId }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    timer.unref?.();
    try {
      const headers = { 'content-type': 'application/json' };
      if (this.relayKey) {
        headers['x-levity-relay-key'] = this.relayKey;
      }
      const resp = await fetch(this.relayUrl, {
        method: 'POST',
        headers,
        body: safeJsonStringify({
          token,
          environment: environment === 'sandbox' ? 'sandbox' : 'production',
          collapseId,
          payload,
        }),
        signal: controller.signal,
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.sent !== false) {
        return { sent: true, status: data.status || resp.status };
      }
      return {
        sent: false,
        status: data.status || resp.status,
        permanent: Boolean(data.permanent || resp.status === 410),
        reason: data.reason || data.error || `relay_http_${resp.status}`,
      };
    } catch (err) {
      return { sent: false, permanent: false, reason: err?.message || 'relay_network_error' };
    } finally {
      clearTimeout(timer);
    }
  }

  async #sendSingleHttp2({ token, environment, payload, collapseId }) {
    if (!this.isConfigured()) {
      return { skipped: true, reason: this.configError || 'apns_not_configured' };
    }
    if (this.sendFn) {
      return this.sendFn({ token, environment, payload, collapseId, bundleId: this.bundleId });
    }
    const mode = this.getTransportMode();
    if (mode === 'relay') {
      return this.#sendViaRelay({ token, environment, payload, collapseId });
    }
    if (mode !== 'direct' || !this.hasDirectKey()) {
      return { skipped: true, reason: this.configError || 'apns_not_configured' };
    }

    const env = environment === 'sandbox' ? 'sandbox' : (environment === 'production' ? 'production' : this.defaultEnv);
    const host = env === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';

    return new Promise((resolve) => {
      const client = http2.connect(host);
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        try {
          client.close();
        } catch {
          // Ignore close errors
        }
        resolve(res);
      };

      client.on('error', (err) => {
        finish({ sent: false, permanent: false, reason: err?.message || 'connect_error' });
      });

      let authHeader = '';
      try {
        authHeader = `bearer ${this.#buildJwt()}`;
      } catch (err) {
        finish({ sent: false, permanent: false, reason: err?.message || 'jwt_sign_error' });
        return;
      }

      const headers = {
        ':method': 'POST',
        ':path': `/3/device/${token}`,
        authorization: authHeader,
        'apns-topic': this.bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
      };
      if (collapseId) {
        headers['apns-collapse-id'] = String(collapseId).slice(0, 64);
      }

      const req = client.request(headers);
      let status = 0;
      const chunks = [];
      req.setEncoding('utf8');
      req.on('response', (h) => {
        status = Number(h[':status']) || 0;
      });
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const raw = chunks.join('');
        if (status >= 200 && status < 300) {
          finish({ sent: true, status });
          return;
        }
        let reason = raw;
        try {
          reason = JSON.parse(raw)?.reason || raw;
        } catch {
          // Keep raw string
        }
        finish({
          sent: false,
          status,
          permanent: status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered',
          reason,
        });
      });
      req.on('error', (err) => {
        finish({ sent: false, permanent: false, reason: err?.message || 'request_error' });
      });

      req.end(safeJsonStringify(payload));
      setTimeout(() => {
        finish({ sent: false, permanent: false, reason: 'timeout' });
      }, 10_000).unref?.();
    });
  }

  rememberDedupeKey(eventKey) {
    if (!eventKey) return false;
    if (this.notifiedEventIds.has(eventKey)) return true;
    this.notifiedEventIds.add(eventKey);
    if (this.notifiedEventIds.size > 2000) {
      for (const old of this.notifiedEventIds) {
        this.notifiedEventIds.delete(old);
        if (this.notifiedEventIds.size <= 1000) break;
      }
    }
    return false;
  }

  async notifyConversation({
    conversationId,
    title,
    subtitle = '',
    body,
    kind = 'completed',
    eventKey = '',
    badge = null,
    force = false,
  }) {
    if (eventKey && !force && this.rememberDedupeKey(eventKey)) {
      return { ok: true, skipped: true, reason: 'duplicate_event' };
    }
    if (!force && conversationId && this.isConversationActivelyViewed(conversationId)) {
      return { ok: true, suppressed: true, reason: 'actively_viewed' };
    }
    if (!this.isConfigured()) {
      return { ok: true, configured: false, sent: 0 };
    }

    const devices = this.metaStore ? this.metaStore.listPushDevices() : [];
    if (devices.length === 0) {
      return { ok: true, configured: true, sent: 0, total: 0 };
    }

    const alert = {
      title: safeTruncate(stripInlineAttachmentMarkdown(title || 'Levity'), 80),
      body: safeTruncate(stripInlineAttachmentMarkdown(body || 'Session updated').replace(/\s+/g, ' ').trim(), 180),
    };
    if (subtitle) {
      alert.subtitle = safeTruncate(stripInlineAttachmentMarkdown(subtitle), 60);
    }

    const aps = {
      alert,
      sound: 'default',
      'thread-id': conversationId || 'general',
    };
    if (typeof badge === 'number' && Number.isFinite(badge) && badge >= 0) {
      aps.badge = Math.floor(badge);
    }

    const payload = {
      aps,
      conversationId: conversationId || '',
      kind,
    };

    // Never collapse by conversationId (which overwrites previous unread notifications in iOS Notification Center).
    // Only deduplicate identical event retries by eventKey hash; `aps.thread-id` groups per-session stacks natively.
    const collapseId = eventKey
      ? `agz-${createHash('sha256').update(String(eventKey)).digest('hex').slice(0, 32)}`
      : '';
    let sent = 0;
    let failed = 0;

    for (const dev of devices) {
      let res = await this.#sendSingleHttp2({
        token: dev.token,
        environment: dev.environment || this.defaultEnv,
        payload,
        collapseId,
      });
      if (res.sent && !dev.environmentConfirmed) {
        this.metaStore?.registerPushDevice?.({
          token: dev.token,
          environment: dev.environment || this.defaultEnv,
          deviceId: dev.deviceId,
          environmentConfirmed: true,
        });
      }
      // Automatic fallback if Xcode Debug token hit production endpoint or vice versa
      if (!res.sent && res.reason === 'BadDeviceToken' && !dev.environmentConfirmed) {
        const altEnv = (dev.environment || this.defaultEnv) === 'sandbox' ? 'production' : 'sandbox';
        const retryRes = await this.#sendSingleHttp2({
          token: dev.token,
          environment: altEnv,
          payload,
          collapseId,
        });
        if (retryRes.sent) {
          res = retryRes;
          this.metaStore?.registerPushDevice?.({
            token: dev.token,
            environment: altEnv,
            deviceId: dev.deviceId,
            environmentConfirmed: true,
          });
        } else if (!retryRes.permanent) {
          // Do not prune device token if the alternate-environment check failed transiently.
          res = retryRes;
        }
      }

      if (res.sent) {
        sent += 1;
      } else {
        failed += 1;
        if (res.permanent && this.metaStore) {
          this.metaStore.removePushDevice(dev.token);
        }
      }
    }

    return { ok: true, configured: true, sent, failed, total: devices.length };
  }
}
