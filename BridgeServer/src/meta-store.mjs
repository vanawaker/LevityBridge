/**
 * MetaStore — Persists Bridge authentication secrets (mode 0600),
 * custom conversation titles, model/mode preferences, workspace associations,
 * APNs device subscriptions, and PreInvocation hook injection queues.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isValidApnsToken } from './apns-pusher.mjs';
import { safeTruncate } from './unicode-safe.mjs';

function isValidAuthRecord(rec) {
  return Boolean(
    rec &&
    typeof rec === 'object' &&
    !Array.isArray(rec) &&
    typeof rec.token === 'string' &&
    rec.token.trim().length > 0 &&
    typeof rec.hookSecret === 'string' &&
    rec.hookSecret.trim().length > 0
  );
}

export class MetaStore {
  constructor({ stateDir = null, requireExistingAuth = false } = {}) {
    this.stateDir = stateDir || join(homedir(), '.gemini', 'antigravity', 'antigravityz');
    mkdirSync(this.stateDir, { recursive: true });
    this.requireExistingAuth =
      Boolean(requireExistingAuth) ||
      ['1', 'true', 'yes'].includes(String(process.env.LEVITY_REQUIRE_EXISTING_AUTH || '').trim().toLowerCase());
    this.authPath = join(this.stateDir, 'auth.json');
    this.metaPath = join(this.stateDir, 'conversations-meta.json');
    this.workspacesPath = join(this.stateDir, 'workspaces.json');
    this.pushDevicesPath = join(this.stateDir, 'push-devices.json');
    this.lsEndpointPath = join(this.stateDir, 'ls-endpoint.json');
    this.uploadStagingDir = join(this.stateDir, 'uploads-staging');
    mkdirSync(this.uploadStagingDir, { recursive: true });

    this.pendingMessages = new Map();   // convId -> Array<{ clientMessageId, text, attachments, sentAt }>
    this.hookInjections = new Map();    // convId -> Array<{ clientMessageId, text, systemDirective, enqueuedAt }>
    this.stagedUploads = new Map();     // uploadId -> { uploadId, uploadKey?, contentSha256?, name, fileName, mimeType, kind, sizeBytes, stagedPath, createdAt }
    this.stagedUploadsByKey = new Map(); // uploadKey -> same entry reference

    this.serverIdMigrationError = null;
    this.metaLoadError = null;
    this.pushDevicesLoadError = null;

    this.auth = this.#loadOrInitAuth();
    this.conversations = this.#loadProtectedJsonObject(this.metaPath, 'conversations-meta.json', (err) => {
      this.metaLoadError = err;
    });
    const workspaces = this.#loadJsonObject(this.workspacesPath);
    this.workspaces = {
      favorites: Array.isArray(workspaces.favorites) ? workspaces.favorites : [],
      recents: Array.isArray(workspaces.recents) ? workspaces.recents : [],
    };
    this.pushDevices = this.#loadProtectedJsonObject(this.pushDevicesPath, 'push-devices.json', (err) => {
      this.pushDevicesLoadError = err;
    });
    this.lsEndpoint = this.#loadJsonObject(this.lsEndpointPath);
  }

  #loadOrInitAuth() {
    let raw = null;
    let fileExists = false;
    try {
      raw = readFileSync(this.authPath, 'utf-8');
      fileExists = true;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        fileExists = false;
      } else {
        throw new Error(
          `Auth state file at ${this.authPath} is unreadable (${err?.code || err?.message || 'read_error'}); refusing to regenerate pairing identity.`
        );
      }
    }

    if (fileExists) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(
          `Auth state file at ${this.authPath} contains invalid JSON (${err?.message || 'parse_error'}); refusing to regenerate pairing identity.`
        );
      }
      if (!isValidAuthRecord(parsed)) {
        throw new Error(
          `Auth state file at ${this.authPath} is missing required token/hookSecret; refusing to overwrite existing pairing identity.`
        );
      }
      if (typeof parsed.serverId === 'string' && parsed.serverId.trim()) {
        return parsed;
      }
      return this.#migrateServerIdIntoAuth(parsed);
    }

    if (this.requireExistingAuth) {
      throw new Error(
        `Existing auth state file required at ${this.authPath}, but file does not exist.`
      );
    }

    const fresh = {
      token: randomBytes(24).toString('base64url'),
      hookSecret: randomBytes(18).toString('hex'),
      serverId: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    this.#writeAtomic(this.authPath, JSON.stringify(fresh, null, 2), 0o600);
    return fresh;
  }

  #migrateServerIdIntoAuth(existingAuth) {
    // Isolate migration write failures from auth loading so a transient disk/rename error
    // NEVER wipes or regenerates existing pairing tokens or hook secrets, AND never
    // advertises an unpersisted ephemeral serverId to clients.
    const lockPath = `${this.authPath}.migrate.lock`;
    let lockFd = null;
    try {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          lockFd = openSync(lockPath, 'wx', 0o600);
          break;
        } catch (err) {
          if (err?.code !== 'EEXIST') {
            this.serverIdMigrationError = err?.code || err?.message || 'lock_error';
            break;
          }
          // Another process is migrating auth.json right now; re-read if it already wrote serverId.
          try {
            const latest = JSON.parse(readFileSync(this.authPath, 'utf-8'));
            if (isValidAuthRecord(latest) && typeof latest.serverId === 'string' && latest.serverId.trim()) {
              return latest;
            }
          } catch {
            // Keep waiting briefly
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
        }
      }

      // If lock was NOT acquired, check once more if another process persisted serverId;
      // otherwise NEVER write without holding the lock and NEVER invent an ephemeral serverId.
      if (lockFd === null) {
        try {
          const latest = JSON.parse(readFileSync(this.authPath, 'utf-8'));
          if (isValidAuthRecord(latest) && typeof latest.serverId === 'string' && latest.serverId.trim()) {
            return latest;
          }
        } catch {
          // Fall through with serverId: null
        }
        this.serverIdMigrationError = this.serverIdMigrationError || 'lock_unavailable';
        return { ...existingAuth, serverId: null };
      }

      // Re-read and strictly validate under lock: NEVER overwrite auth.json if it vanished,
      // became unreadable/corrupt, or rotated while we waited for the lock.
      let latest;
      try {
        latest = JSON.parse(readFileSync(this.authPath, 'utf-8'));
      } catch (err) {
        this.serverIdMigrationError = err?.code || err?.message || 'lock_reread_failed';
        return { ...existingAuth, serverId: null };
      }
      if (!isValidAuthRecord(latest)) {
        this.serverIdMigrationError = 'lock_reread_invalid';
        return { ...existingAuth, serverId: null };
      }
      if (typeof latest.serverId === 'string' && latest.serverId.trim()) {
        return latest;
      }

      const upgraded = {
        ...latest,
        serverId: randomUUID(),
      };
      try {
        this.#writeAtomic(this.authPath, JSON.stringify(upgraded, null, 2), 0o600);
        const verified = JSON.parse(readFileSync(this.authPath, 'utf-8'));
        if (
          verified?.serverId === upgraded.serverId &&
          verified?.token === latest.token &&
          verified?.hookSecret === latest.hookSecret
        ) {
          this.serverIdMigrationError = null;
          return verified;
        }
        this.serverIdMigrationError = 'readback_mismatch';
        return { ...latest, serverId: null };
      } catch (err) {
        // Keep existing token/hookSecret intact on transient write failure,
        // and omit serverId rather than exposing an unpersisted ephemeral ID.
        this.serverIdMigrationError = err?.code || err?.message || 'write_failed';
        return { ...latest, serverId: null };
      }
    } finally {
      if (lockFd !== null) {
        try { closeSync(lockFd); } catch { /* ignore */ }
        try { unlinkSync(lockPath); } catch { /* ignore */ }
      }
    }
  }

  #loadProtectedJsonObject(filePath, label, onError) {
    let raw = null;
    try {
      raw = readFileSync(filePath, 'utf-8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return {};
      }
      const msg = `${label} unreadable (${err?.code || err?.message || 'read_error'})`;
      console.error(`[Levity MetaStore] ${msg}; refusing to overwrite existing file.`);
      onError?.(msg);
      return {};
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
      const msg = `${label} must be a JSON object`;
      console.error(`[Levity MetaStore] ${msg}; refusing to overwrite existing file.`);
      onError?.(msg);
      return {};
    } catch (err) {
      const msg = `${label} corrupt JSON (${err?.message || 'parse_error'})`;
      console.error(`[Levity MetaStore] ${msg}; refusing to overwrite existing file.`);
      onError?.(msg);
      return {};
    }
  }

  #loadJsonObject(filePath) {
    try {
      if (existsSync(filePath)) {
        const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      }
    } catch {
      // Ignore corrupt cache
    }
    return {};
  }

  #saveMeta() {
    if (this.metaLoadError) {
      console.error(`[Levity MetaStore] Skipping write to ${this.metaPath} to preserve corrupt/unreadable file (${this.metaLoadError}).`);
      return;
    }
    this.#writeAtomic(this.metaPath, JSON.stringify(this.conversations, null, 2), 0o600);
  }

  #savePushDevices() {
    if (this.pushDevicesLoadError) {
      throw new Error(`Refusing to overwrite ${this.pushDevicesPath} while existing file failed to load (${this.pushDevicesLoadError})`);
    }
    this.#writeAtomic(this.pushDevicesPath, JSON.stringify(this.pushDevices, null, 2), 0o600);
  }

  #writeAtomic(targetPath, content, mode = 0o600) {
    const tmp = `${targetPath}.tmp.${process.pid}`;
    writeFileSync(tmp, content, { encoding: 'utf-8', mode });
    try {
      chmodSync(tmp, mode);
    } catch {
      // Ignore on filesystems without chmod
    }
    renameSync(tmp, targetPath);
  }

  rotateToken() {
    this.auth = {
      ...this.auth,
      token: randomBytes(24).toString('base64url'),
      rotatedAt: new Date().toISOString(),
    };
    this.#writeAtomic(this.authPath, JSON.stringify(this.auth, null, 2), 0o600);
    return this.auth.token;
  }

  getToken() {
    return process.env.ANTIGRAVITYZ_TOKEN || this.auth.token;
  }

  getHookSecret() {
    return this.auth.hookSecret;
  }

  getServerId() {
    const id = this.auth?.serverId;
    return typeof id === 'string' && id.trim() ? id.trim() : null;
  }

  setLsEndpoint({ address, csrf } = {}) {
    const cleanAddr = String(address || '').trim();
    const cleanCsrf = String(csrf || '').trim();
    if (!cleanAddr || !cleanCsrf) return;
    if (this.lsEndpoint?.address === cleanAddr && this.lsEndpoint?.csrf === cleanCsrf) return;
    this.lsEndpoint = {
      address: cleanAddr,
      csrf: cleanCsrf,
      updatedAt: new Date().toISOString(),
    };
    this.#writeAtomic(this.lsEndpointPath, JSON.stringify(this.lsEndpoint, null, 2), 0o600);
  }

  getLsEndpoint() {
    if (this.lsEndpoint?.address && this.lsEndpoint?.csrf) {
      return this.lsEndpoint;
    }
    return null;
  }

  getConversationMeta(convId) {
    return this.conversations[convId] || null;
  }

  getConversationViewedMs(convId) {
    const val = this.conversations[convId]?.iosViewedMs;
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  }

  getLastMobileUserMessageAt(convId) {
    const val = this.conversations[convId]?.lastMobileUserMessageAt;
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : null;
  }

  recordMobileUserMessageAt(convId, timestampMs = Date.now()) {
    if (!convId) return null;
    const numeric = Number(timestampMs);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return this.getLastMobileUserMessageAt(convId);
    }
    const prev = this.conversations[convId] || {};
    const prevMs =
      typeof prev.lastMobileUserMessageAt === 'number' && Number.isFinite(prev.lastMobileUserMessageAt) && prev.lastMobileUserMessageAt > 0
        ? Math.floor(prev.lastMobileUserMessageAt)
        : 0;
    const nextMs = Math.max(prevMs, Math.floor(numeric));
    if (nextMs === prevMs) {
      return prevMs;
    }
    this.conversations[convId] = {
      ...prev,
      lastMobileUserMessageAt: nextMs,
      updatedAt: new Date(nextMs).toISOString(),
    };
    this.#saveMeta();
    return nextMs;
  }

  markConversationViewed(convId, viewedMs = Date.now(), cursor = null, options = {}) {
    if (!convId) return 0;
    const prev = this.conversations[convId] || {};
    const prevMs = typeof prev.iosViewedMs === 'number' ? prev.iosViewedMs : 0;
    const nextMs = options.preserveViewedMs
      ? prevMs
      : Math.max(prevMs, Math.floor(Number(viewedMs) || Date.now()));

    const prevStepIndex =
      typeof prev.iosViewedStepIndex === 'number' && Number.isFinite(prev.iosViewedStepIndex)
        ? prev.iosViewedStepIndex
        : null;
    const prevReplySig = typeof prev.iosViewedReplySig === 'string' ? prev.iosViewedReplySig : '';

    let nextStepIndex = prevStepIndex;
    let nextReplySig = prevReplySig;
    if (cursor && typeof cursor.stepIndex === 'number' && Number.isFinite(cursor.stepIndex)) {
      const incomingStep = Math.floor(cursor.stepIndex);
      const incomingSig = typeof cursor.replySig === 'string' ? cursor.replySig : '';
      if (prevStepIndex === null || incomingStep > prevStepIndex) {
        nextStepIndex = incomingStep;
        nextReplySig = incomingSig;
      } else if (incomingStep === prevStepIndex && incomingSig && incomingSig !== prevReplySig) {
        nextReplySig = incomingSig;
      }
    }

    const clearManualUnread = options.clearManualUnread !== false && Boolean(prev.manualUnread);
    if (
      nextMs === prevMs &&
      nextStepIndex === prevStepIndex &&
      nextReplySig === prevReplySig &&
      !clearManualUnread
    ) {
      return prevMs;
    }

    const updated = {
      ...prev,
      iosViewedMs: nextMs,
      updatedAt: new Date(nextMs || Date.now()).toISOString(),
    };
    if (nextStepIndex !== null) {
      updated.iosViewedStepIndex = nextStepIndex;
      updated.iosViewedReplySig = nextReplySig;
    }
    if (clearManualUnread) {
      updated.manualUnread = false;
      delete updated.manualUnreadUpdatedAtMs;
    }
    this.conversations[convId] = updated;
    this.#saveMeta();
    return nextMs;
  }

  isConversationManualUnread(convId) {
    return Boolean(this.conversations[convId]?.manualUnread);
  }

  setConversationManualUnread(convId, unread) {
    if (!convId) return null;
    const prev = this.conversations[convId] || {};
    const nextUnread = Boolean(unread);
    const nowMs = Date.now();
    const next = {
      ...prev,
      manualUnread: nextUnread,
      updatedAt: new Date(nowMs).toISOString(),
    };
    if (nextUnread) {
      next.manualUnreadUpdatedAtMs = nowMs;
    } else {
      delete next.manualUnreadUpdatedAtMs;
    }
    this.conversations[convId] = next;
    this.#saveMeta();
    return this.conversations[convId];
  }

  isConversationFlagged(convId) {
    return Boolean(this.conversations[convId]?.flagged);
  }

  setConversationFlagged(convId, flagged, flagNote = undefined) {
    if (!convId) return null;
    const prev = this.conversations[convId] || {};
    const nextFlagged = Boolean(flagged);
    const nowMs = Date.now();
    const next = {
      ...prev,
      flagged: nextFlagged,
      flaggedUpdatedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
    };
    if (!nextFlagged) {
      delete next.flagNote;
    } else if (flagNote !== undefined) {
      const cleanNote = String(flagNote ?? '').replace(/\s+/g, ' ').trim();
      if (cleanNote) {
        next.flagNote = Array.from(cleanNote).slice(0, 60).join('');
      } else {
        delete next.flagNote;
      }
    }
    this.conversations[convId] = next;
    this.#saveMeta();
    return this.conversations[convId];
  }

  setConversationTitle(convId, title) {
    const clean = safeTruncate(String(title || '').trim(), 80);
    if (!clean) return null;
    const nowMs = Date.now();
    this.conversations[convId] = {
      ...(this.conversations[convId] || {}),
      title: clean,
      renamedOnMobile: true,
      titleUpdatedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
    };
    this.#saveMeta();
    return this.conversations[convId];
  }

  markConversationDeleted(convId) {
    if (!convId) return;
    const nowMs = Date.now();
    this.pendingMessages.delete(convId);
    this.hookInjections.delete(convId);
    this.conversations[convId] = {
      deleted: true,
      deletedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
    };
    this.#saveMeta();
  }

  isConversationDeleted(convId) {
    return Boolean(convId && this.conversations[convId]?.deleted === true);
  }

  setConversationSettings(convId, { model, mode } = {}) {
    if (!convId) return null;
    const prev = this.conversations[convId] || {};
    const next = {
      ...prev,
      updatedAt: new Date().toISOString(),
    };
    if (typeof model === 'string') {
      const cleanModel = model.trim();
      if (!cleanModel || cleanModel === 'inherit' || cleanModel === 'default') {
        delete next.desiredModel;
      } else {
        next.desiredModel = cleanModel;
        next.modelUpdatedAtMs = Date.now();
      }
    }
    if (typeof mode === 'string' && ['agent', 'plan', 'boost', 'goal'].includes(mode)) {
      next.sessionMode = mode;
    }
    this.conversations[convId] = next;
    this.#saveMeta();
    return next;
  }

  rememberWorkspace(convId, workspacePath) {
    if (!convId || !workspacePath) return;
    const prev = this.conversations[convId] || {};
    if (prev.workspacePath === workspacePath) return;
    this.conversations[convId] = {
      ...prev,
      workspacePath,
      updatedAt: new Date().toISOString(),
    };
    this.#saveMeta();
  }

  listRememberedWorkspaces() {
    return Object.values(this.conversations).map((entry) => entry?.workspacePath).filter(Boolean);
  }

  listWorkspacePaths() {
    return { favorites: [...this.workspaces.favorites], recents: [...this.workspaces.recents] };
  }

  #saveWorkspaces(next) {
    this.#writeAtomic(this.workspacesPath, JSON.stringify(next, null, 2), 0o600);
    this.workspaces = next;
  }

  setWorkspaceFavorite(path, isFavorite) {
    const { favorites } = this.workspaces;
    if (isFavorite === favorites.includes(path)) return;
    this.#saveWorkspaces({
      ...this.workspaces,
      favorites: isFavorite ? [...favorites, path] : favorites.filter((item) => item !== path),
    });
  }

  rememberRecentWorkspace(path) {
    const { recents } = this.workspaces;
    if (recents[0] === path) return;
    this.#saveWorkspaces({
      ...this.workspaces,
      recents: [path, ...recents.filter((item) => item !== path)].slice(0, 30),
    });
  }

  registerCreatedConversation(convId, { title, workspacePath, model, mode } = {}) {
    const nowMs = Date.now();
    this.conversations[convId] = {
      ...(this.conversations[convId] || {}),
      ...(title ? { title: safeTruncate(String(title).trim(), 80), titleUpdatedAtMs: nowMs } : {}),
      ...(workspacePath ? { workspacePath } : {}),
      ...(model && model !== 'inherit' && model !== 'default' ? { desiredModel: model, modelUpdatedAtMs: nowMs } : {}),
      ...(mode && ['agent', 'plan', 'boost', 'goal'].includes(mode) ? { sessionMode: mode } : {}),
      createdVia: 'ios',
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
    this.#saveMeta();
  }

  // ---- APNs Device Subscriptions ----

  registerPushDevice({ token, environment = 'production', deviceId = '', environmentConfirmed = false }) {
    const cleanToken = String(token || '').trim().toLowerCase();
    if (!isValidApnsToken(cleanToken)) {
      throw new Error('Invalid APNs device token');
    }
    const env = environment === 'sandbox' ? 'sandbox' : 'production';
    this.pushDevices[cleanToken] = {
      token: cleanToken,
      environment: env,
      environmentConfirmed: Boolean(environmentConfirmed),
      deviceId: String(deviceId || '').slice(0, 120),
      updatedAt: new Date().toISOString(),
    };
    this.#savePushDevices();
    return this.pushDevices[cleanToken];
  }

  removePushDevice(tokenOrFilter) {
    let token = '';
    let deviceId = '';
    if (typeof tokenOrFilter === 'string') {
      token = tokenOrFilter.trim().toLowerCase();
    } else if (tokenOrFilter && typeof tokenOrFilter === 'object') {
      token = String(tokenOrFilter.token || '').trim().toLowerCase();
      deviceId = String(tokenOrFilter.deviceId || '').trim();
    }
    let changed = false;
    if (token && this.pushDevices[token]) {
      delete this.pushDevices[token];
      changed = true;
    }
    if (deviceId) {
      for (const [key, entry] of Object.entries(this.pushDevices)) {
        if (entry?.deviceId === deviceId) {
          delete this.pushDevices[key];
          changed = true;
        }
      }
    }
    if (changed) {
      this.#savePushDevices();
    }
    return changed;
  }

  listPushDevices() {
    return Object.values(this.pushDevices);
  }

  // ---- Staged Uploads & Conversation Attachments ----

  registerStagedUpload(meta) {
    if (!meta?.uploadId) return null;
    const now = Date.now();
    for (const [k, v] of this.stagedUploads.entries()) {
      if (now - (v.createdAt || 0) > 3600_000) {
        this.stagedUploads.delete(k);
        if (v.uploadKey && this.stagedUploadsByKey.get(v.uploadKey) === v) {
          this.stagedUploadsByKey.delete(v.uploadKey);
        }
      }
    }
    const entry = { ...meta, createdAt: now };
    this.stagedUploads.set(meta.uploadId, entry);
    if (entry.uploadKey) {
      this.stagedUploadsByKey.set(entry.uploadKey, entry);
    }
    return entry;
  }

  getStagedUpload(uploadId) {
    return this.stagedUploads.get(uploadId) || null;
  }

  getStagedUploadByKey(uploadKey) {
    if (!uploadKey) return null;
    const entry = this.stagedUploadsByKey.get(uploadKey) || null;
    if (!entry) return null;
    if (Date.now() - (entry.createdAt || 0) > 3600_000 || !this.stagedUploads.has(entry.uploadId)) {
      this.stagedUploadsByKey.delete(uploadKey);
      return null;
    }
    return entry;
  }

  consumeStagedUpload(uploadId) {
    const entry = this.stagedUploads.get(uploadId) || null;
    if (entry) {
      this.stagedUploads.delete(uploadId);
      if (entry.uploadKey && this.stagedUploadsByKey.get(entry.uploadKey) === entry) {
        this.stagedUploadsByKey.delete(entry.uploadKey);
      }
    }
    return entry;
  }

  recordMessageAttachments(convId, clientMessageId, attachments) {
    if (!convId || !Array.isArray(attachments) || attachments.length === 0) return;
    const prev = this.conversations[convId] || {};
    const byMsg = { ...(prev.attachmentsByMsgId || {}) };
    const key = clientMessageId || `att-${Date.now()}`;
    byMsg[key] = attachments.map((a) => ({
      id: a.id || a.uploadId || a.fileName,
      name: a.name,
      fileName: a.fileName,
      kind: a.kind || 'file',
      mimeType: a.mimeType || 'application/octet-stream',
      sizeBytes: Number(a.sizeBytes || 0),
      ...(Number.isInteger(a.width) && a.width > 0 && Number.isInteger(a.height) && a.height > 0
        ? { width: a.width, height: a.height }
        : {}),
    }));
    this.conversations[convId] = {
      ...prev,
      attachmentsByMsgId: byMsg,
      updatedAt: new Date().toISOString(),
    };
    this.#saveMeta();
  }

  getMessageAttachmentsMap(convId) {
    return this.conversations[convId]?.attachmentsByMsgId || {};
  }

  // ---- Optimistic Mobile Messages & PreInvocation Hook Queue ----

  addPendingMessage(convId, { clientMessageId, text, attachments = [], afterStep = null }) {
    const list = this.pendingMessages.get(convId) || [];
    const now = Date.now();
    const filtered = list.filter((m) => now - m.sentAt < 180_000 && m.clientMessageId !== clientMessageId);
    filtered.push({ clientMessageId, text, attachments, sentAt: now, ...(afterStep != null ? { afterStep } : {}) });
    this.pendingMessages.set(convId, filtered);
  }

  getPendingMessages(convId) {
    const list = this.pendingMessages.get(convId) || [];
    const now = Date.now();
    return list.filter((m) => now - m.sentAt < 180_000);
  }

  clearPendingMessage(convId, clientMessageId) {
    const list = this.pendingMessages.get(convId);
    if (!list) return;
    this.pendingMessages.set(
      convId,
      list.filter((m) => m.clientMessageId !== clientMessageId)
    );
  }

  enqueueHookInjection(convId, { clientMessageId, text, systemDirective = '', userMarkdown = '' }) {
    if (!convId) return;
    const now = Date.now();
    const existing = (this.hookInjections.get(convId) || []).filter((item) => now - item.enqueuedAt < 60_000);
    existing.push({
      clientMessageId,
      text: String(text || '').trim(),
      systemDirective: String(systemDirective || '').trim(),
      userMarkdown: String(userMarkdown || '').trim(),
      enqueuedAt: now,
    });
    this.hookInjections.set(convId, existing);
  }

  peekHookInjections(convId) {
    if (!convId || !this.hookInjections.has(convId)) return [];
    const now = Date.now();
    const items = (this.hookInjections.get(convId) || []).filter((item) => now - item.enqueuedAt < 60_000);
    if (items.length === 0) {
      this.hookInjections.delete(convId);
    }
    return items;
  }

  dequeueHookInjections(convId) {
    if (!convId || !this.hookInjections.has(convId)) return [];
    const now = Date.now();
    const items = (this.hookInjections.get(convId) || []).filter((item) => now - item.enqueuedAt < 60_000);
    this.hookInjections.delete(convId);
    return items;
  }

  removeHookInjection(convId, clientMessageId) {
    if (!convId || !clientMessageId || !this.hookInjections.has(convId)) return;
    const next = (this.hookInjections.get(convId) || []).filter((item) => item.clientMessageId !== clientMessageId);
    if (next.length === 0) {
      this.hookInjections.delete(convId);
    } else {
      this.hookInjections.set(convId, next);
    }
  }
}
