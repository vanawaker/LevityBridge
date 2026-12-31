/**
 * BridgeServer — Zero-dependency HTTP REST + Native RFC-6455 WebSocket Server
 * with monotonic `seq` ring-buffer replay, native Apple APNs push notifications,
 * PreInvocation `userMessage` hook injection, and interactive approval/question bridging.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, createReadStream, existsSync, mkdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces, hostname as osHostname, tmpdir } from 'node:os';
import { basename, extname, join, sep } from 'node:path';
import { URL } from 'node:url';
import { promisify } from 'node:util';
import { constants as zlibConstants, deflateRawSync, gzipSync, inflateRawSync } from 'node:zlib';
import { ApnsPusher } from './apns-pusher.mjs';
import { LEAKED_ASSISTANT_PREVIEW_FALLBACK, sanitizeAssistantLeakedTail } from './brain-scanner.mjs';
import { BridgeUpdater } from './bridge-updater.mjs';
import { ConversationService, ConversationServiceError } from './conversation-service.mjs';
import {
  formatStructuredAnswersAsText,
  InteractionService,
  InteractionServiceError,
} from './interaction-service.mjs';
import { parseImageDimensionsFromBuffer } from './image-dimensions.mjs';
import { stripInlineAttachmentMarkdown } from './inline-attachments.mjs';
import { MODEL_FAMILIES } from './model-catalog.mjs';
import { generateQrSvg } from './qr-svg.mjs';
import { QuotaMonitor } from './quota-monitor.mjs';
import { safeJsonStringify, safeTruncate, sanitizeJsonLoneSurrogates } from './unicode-safe.mjs';
import {
  buildContentDisposition,
  classifyResourceFile,
  isBlockedSecretPath,
  isBlockedSystemGeneratedPath,
  matchesIfRange,
  openVerifiedFileDescriptor,
  parseByteRange,
  RESOURCE_MAX_BYTES,
  ResourceError,
  ResourceResolver,
} from './resource-resolver.mjs';
import { TranscriptSearchIndex } from './transcript-search.mjs';
import {
  canonicalWorkspacePath, findWorkspaceDirectory, listWorkspaceDirectories, localWorkspacePath,
  matchingDesktopProjects, openWorkspaceDirectory, resolveWorkspaceDirectory, WorkspaceError,
  workspaceLocations, workspacePathMetadata,
} from './workspace-paths.mjs';

const execFileAsync = promisify(execFile);
const ALERT_TITLE_MAX_UTF16 = 80;

function truncateUtf16Safe(text, maxUtf16) {
  const s = String(text || '');
  if (s.length <= maxUtf16) return s;
  if (maxUtf16 <= 1) return maxUtf16 === 1 ? '…' : '';
  let out = '';
  const limit = maxUtf16 - 1;
  for (const ch of s) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

export function formatConversationAlertTitle(conversationTitle, suffix = '') {
  const rawTitle = stripInlineAttachmentMarkdown(typeof conversationTitle === 'string' ? conversationTitle : '')
    .toWellFormed()
    .replace(/\s+/g, ' ')
    .trim();
  const cleanTitle =
    rawTitle && rawTitle !== 'Antigravity' && rawTitle !== 'Levity' ? rawTitle : '';
  const cleanSuffix = stripInlineAttachmentMarkdown(typeof suffix === 'string' ? suffix : '')
    .toWellFormed()
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanTitle && cleanSuffix) {
    if (cleanTitle === cleanSuffix) return truncateUtf16Safe(cleanTitle, ALERT_TITLE_MAX_UTF16);
    const sep = ' · ';
    if (cleanTitle.length + sep.length + cleanSuffix.length <= ALERT_TITLE_MAX_UTF16) {
      return `${cleanTitle}${sep}${cleanSuffix}`;
    }
    const cappedSuffix = cleanSuffix.length > 30 ? truncateUtf16Safe(cleanSuffix, 30) : cleanSuffix;
    const maxTitleUtf16 = Math.max(12, ALERT_TITLE_MAX_UTF16 - cappedSuffix.length - sep.length);
    return `${truncateUtf16Safe(cleanTitle, maxTitleUtf16)}${sep}${cappedSuffix}`;
  }
  if (cleanTitle) return truncateUtf16Safe(cleanTitle, ALERT_TITLE_MAX_UTF16);
  if (cleanSuffix) return truncateUtf16Safe(cleanSuffix, ALERT_TITLE_MAX_UTF16);
  return 'Levity';
}
const THUMB_CACHE_DIR = join(tmpdir(), 'antigravityz-thumbs');
const THUMB_SUPPORTED_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.heic']);
const inflightThumbs = new Map();
const WORKSPACE_METHODS = { suggestions: 'GET', list: 'POST', resolve: 'POST', favorites: 'POST' };

function copyFdToTempFile(fd, sizeBytes, destPath) {
  const buf = Buffer.allocUnsafe(sizeBytes);
  let offset = 0;
  while (offset < sizeBytes) {
    const n = readSync(fd, buf, offset, sizeBytes - offset, offset);
    if (n <= 0) break;
    offset += n;
  }
  writeFileSync(destPath, offset === sizeBytes ? buf : buf.subarray(0, offset), { mode: 0o600 });
}

async function ensureCachedThumbnail(sourcePath, st, { sourceFd = null } = {}) {
  const ext = extname(sourcePath).toLowerCase();
  if (!THUMB_SUPPORTED_EXTS.has(ext) || st.size < 90 * 1024) {
    return null;
  }
  const keyHash = createHash('sha1')
    .update(`${sourcePath}|${st.mtimeMs}|${st.size}`)
    .digest('hex')
    .slice(0, 20);
  const thumbPath = join(THUMB_CACHE_DIR, `${keyHash}.jpg`);
  if (existsSync(thumbPath)) {
    return thumbPath;
  }
  if (inflightThumbs.has(thumbPath)) {
    return inflightThumbs.get(thumbPath);
  }
  // When a verified fd is provided, snapshot bytes synchronously BEFORE launching async `sips`
  // so `sips` NEVER re-opens the user path (zero TOCTOU) and `fd` can safely be closed/reused.
  let tempSrcPath = null;
  if (sourceFd !== null) {
    try {
      mkdirSync(THUMB_CACHE_DIR, { recursive: true });
      tempSrcPath = join(THUMB_CACHE_DIR, `${keyHash}.src.${randomUUID()}${ext}`);
      copyFdToTempFile(sourceFd, st.size, tempSrcPath);
    } catch {
      if (tempSrcPath) {
        try {
          unlinkSync(tempSrcPath);
        } catch {
          // Ignore
        }
      }
      return null;
    }
  }
  const sipsInputPath = tempSrcPath || sourcePath;
  const thumbTmpPath = join(THUMB_CACHE_DIR, `${keyHash}.tmp.${randomUUID()}.jpg`);
  const job = (async () => {
    try {
      mkdirSync(THUMB_CACHE_DIR, { recursive: true });
      await execFileAsync(
        'sips',
        ['-Z', '720', '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', sipsInputPath, '--out', thumbTmpPath],
        { timeout: 8000 }
      );
      if (existsSync(thumbTmpPath)) {
        renameSync(thumbTmpPath, thumbPath);
      }
      return existsSync(thumbPath) ? thumbPath : null;
    } catch {
      return null;
    } finally {
      for (const cleanupPath of [tempSrcPath, thumbTmpPath]) {
        if (!cleanupPath) continue;
        try {
          if (existsSync(cleanupPath)) unlinkSync(cleanupPath);
        } catch {
          // Ignore
        }
      }
      inflightThumbs.delete(thumbPath);
    }
  })();
  inflightThumbs.set(thumbPath, job);
  return job;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
const WS_COMPRESS_THRESHOLD_BYTES = 512;
const RING_BUFFER_LIMIT = 500;
const WS_DETAIL_TAIL_LIMIT = 8;
const WS_REPLAY_MAX_BYTES = 512 * 1024;
const WS_CLIENT_IDLE_TIMEOUT_MS = 38_000;
const WS_CLIENT_MAX_BACKPRESSURE_BYTES = 2 * 1024 * 1024;
const HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const HTTP_HEADERS_TIMEOUT_MS = 70_000;

const MIME_BY_EXT = {
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

function classifyUploadKind(mimeType = '', fileName = '') {
  const m = String(mimeType || '').toLowerCase();
  const n = String(fileName || '').toLowerCase();
  if (m.startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|svg)$/.test(n)) return 'image';
  if (m.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/.test(n)) return 'video';
  if (m.startsWith('audio/') || /\.(m4a|mp3|wav|aac|ogg)$/.test(n)) return 'audio';
  return 'file';
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf-8');
  const bufB = Buffer.from(String(b || ''), 'utf-8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

function isLoopbackAddress(remoteIp = '') {
  return (
    remoteIp === '127.0.0.1' ||
    remoteIp === '::1' ||
    remoteIp === '::ffff:127.0.0.1'
  );
}

function stripWeakEtagPrefix(tag) {
  const trimmed = String(tag || '').trim();
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
}

function matchesIfNoneMatch(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const target = stripWeakEtagPrefix(etag);
  for (const part of raw.split(',')) {
    const candidate = stripWeakEtagPrefix(part);
    if (candidate === '*' || candidate === target) return true;
  }
  return false;
}

function fileStatEtag(prefix, st) {
  const hash = createHash('sha1')
    .update(`${st.ino}:${st.mtimeNs}:${st.size}`)
    .digest('hex')
    .slice(0, 16);
  return `"${prefix}-${hash}"`;
}

function encodeWsFrame(opcode, payloadBuffer, { rsv1 = false } = {}) {
  const firstByte = 0x80 | (rsv1 ? 0x40 : 0) | opcode;
  const len = payloadBuffer.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuffer]);
}

function deflateWsPayload(rawBuffer) {
  const deflated = deflateRawSync(rawBuffer, {
    level: 4,
    finishFlush: zlibConstants.Z_SYNC_FLUSH,
  });
  if (
    deflated.length >= 4 &&
    deflated[deflated.length - 4] === 0x00 &&
    deflated[deflated.length - 3] === 0x00 &&
    deflated[deflated.length - 2] === 0xff &&
    deflated[deflated.length - 1] === 0xff
  ) {
    return deflated.subarray(0, deflated.length - 4);
  }
  return deflated;
}

function encodeWsText(obj, { compress = false } = {}) {
  const jsonText = typeof obj === 'string' ? sanitizeJsonLoneSurrogates(obj) : safeJsonStringify(obj);
  const data = Buffer.from(jsonText, 'utf-8');
  if (compress && data.length >= WS_COMPRESS_THRESHOLD_BYTES) {
    const compressed = deflateWsPayload(data);
    if (compressed.length < data.length) {
      return encodeWsFrame(0x01, compressed, { rsv1: true });
    }
  }
  return encodeWsFrame(0x01, data);
}

function fingerprintSummary(conv) {
  const subFp = (conv.subagents || [])
    .map((s) => `${s.id}:${s.stepCount}:${s.runState}:${s.role || ''}`)
    .join(',');
  const interactFp = conv.pendingInteraction
    ? `${conv.pendingInteraction.kind}:${conv.pendingInteraction.id}:${conv.pendingInteraction.answeredOnMobile ? '1' : '0'}:${conv.pendingInteraction.answeredPreview || ''}`
    : '';
  return [
    conv.stepCount,
    conv.messageCount,
    conv.artifactCount,
    conv.runState,
    conv.title,
    conv.pinned ? '1' : '0',
    conv.archived ? '1' : '0',
    conv.flagged ? '1' : '0',
    conv.flagNote || '',
    conv.hasUnread ? '1' : '0',
    conv.manualUnread ? '1' : '0',
    conv.currentModelId || '',
    conv.currentModelDisplay || '',
    conv.sessionMode || 'agent',
    conv.workspacePath || '',
    conv.workspaceName || '',
    conv.lastPreview || '',
    conv.updatedMs || 0,
    interactFp,
    subFp,
  ].join('|');
}

function fingerprintProgress(conv) {
  return `${conv.activityDetail || ''}|${conv.activeFocus || ''}|${conv.progressRevision || ''}`;
}

export function isTailscaleCgnatIPv4(address) {
  if (typeof address !== 'string') return false;
  const parts = address.trim().split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

export function discoverNetworkAddresses(port, customIfaces = null) {
  const ifaces = customIfaces || networkInterfaces();
  let tailscaleIp = null;
  let tailscaleFromTunnel = false;
  let lanIp = null;
  const all = [];

  for (const [name, list] of Object.entries(ifaces)) {
    const isTunnelIface = /^(utun|tailscale|ts)/i.test(name);
    for (const info of list || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      all.push({ interface: name, address: info.address });
      if (isTailscaleCgnatIPv4(info.address)) {
        if (!tailscaleIp || (!tailscaleFromTunnel && isTunnelIface)) {
          tailscaleIp = info.address;
          tailscaleFromTunnel = isTunnelIface;
        }
      } else if (
        !lanIp &&
        (info.address.startsWith('192.168.') ||
          info.address.startsWith('10.') ||
          /^172\.(1[6-9]|2\d|3[0-1])\./.test(info.address))
      ) {
        lanIp = info.address;
      }
    }
  }

  const preferredHost = process.env.ANTIGRAVITYZ_PUBLIC_HOST || tailscaleIp || lanIp || '127.0.0.1';
  const primaryUrl = `http://${preferredHost}:${port}`;
  return {
    hostname: osHostname(),
    port,
    tailscaleIp,
    lanIp,
    preferredHost,
    primaryUrl,
    interfaces: all,
  };
}

export class BridgeServer {
  constructor({
    port = Number(process.env.ANTIGRAVITYZ_PORT || 19818),
    host = process.env.ANTIGRAVITYZ_BIND || '0.0.0.0',
    metaStore,
    brainScanner,
    agentController,
    apnsPusher = null,
    quotaMonitor = null,
    conversationService = null,
    interactionService = null,
    pollIntervalMs = 750,
    questionSettleDelayMs = 350,
    bridgeUpdater = null,
    onRequestRestart = null,
    managedSidecar = true,
    localRouteHandlers = [],
    blockedResourcePaths = [],
  }) {
    this.port = port;
    this.host = host;
    this.metaStore = metaStore;
    this.brainScanner = brainScanner;
    this.searchIndex = new TranscriptSearchIndex(brainScanner);
    this.blockedResourcePaths = Array.isArray(blockedResourcePaths)
      ? blockedResourcePaths.filter((p) => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
      : [];
    if (this.brainScanner && this.blockedResourcePaths.length > 0) {
      const existingBlocked = Array.isArray(this.brainScanner.blockedResourcePaths)
        ? this.brainScanner.blockedResourcePaths
        : [];
      const mergedBlocked = [...new Set([...existingBlocked, ...this.blockedResourcePaths])];
      if (typeof this.brainScanner.setBlockedResourcePaths === 'function') {
        this.brainScanner.setBlockedResourcePaths(mergedBlocked);
      } else {
        this.brainScanner.blockedResourcePaths = mergedBlocked;
      }
    }
    this.resourceResolver = new ResourceResolver({
      brainScanner,
      metaStore,
      blockedPaths: this.blockedResourcePaths,
    });
    if (this.brainScanner) {
      this.brainScanner.resourceIdProvider = (convId, fullPath) =>
        this.resourceResolver.registerKnownConversationFile(convId, fullPath);
    }
    this.agentController = agentController;
    if (this.agentController && !this.agentController.brainDirsProvider && this.brainScanner) {
      this.agentController.brainDirsProvider = () => this.brainScanner.discoverAppDataDirs();
    }
    this.apnsPusher = apnsPusher || new ApnsPusher({ metaStore });
    this.quotaMonitor = quotaMonitor || new QuotaMonitor({ metaStore });
    this.conversationService = conversationService || new ConversationService({ metaStore });
    this.interactionService = interactionService || new InteractionService({ metaStore });
    if (this.brainScanner) {
      this.brainScanner.modelCatalogProvider = () => this.quotaMonitor?.getModelCatalog?.() ?? null;
    }
    this.pollIntervalMs = pollIntervalMs;
    this.questionSettleDelayMs = Number.isFinite(questionSettleDelayMs) ? Math.max(0, questionSettleDelayMs) : 350;
    this.bridgeUpdater = bridgeUpdater ?? new BridgeUpdater({ onRequestRestart });
    this.onRequestRestart = onRequestRestart ?? this.bridgeUpdater.onRequestRestart;
    this.managedSidecar = managedSidecar && typeof this.onRequestRestart === 'function';
    this.serverId = this.metaStore?.getServerId?.() || null;
    this.instanceId = randomUUID();
    this.restartScheduled = false;
    this.localRoutes = new Map(); // pathname -> Map<METHOD, handler>
    if (Array.isArray(localRouteHandlers)) {
      for (const route of localRouteHandlers) {
        if (route && typeof route === 'object') {
          this.registerLocalRoute(route.method || 'GET', route.pathname, route.handler);
        }
      }
    }

    this.seq = 0;
    this.ringBuffer = [];
    this.wsClients = new Set();
    this.convFingerprints = new Map();
    this.progressFingerprints = new Map();
    this.lastArtifactsSigByConv = new Map();
    this.archivedIds = new Set();
    this.emittedDeletedIds = new Set();
    this.lastArchivedFingerprint = null;
    this.lastQuotaFingerprint = '';
    this.lastModelCatalogRevision = '';
    this.lastUnreadCount = 0;
    this.notifiedInteractions = new Set();
    this.lastMobileUserMessageAtByConv = new Map();
    this.inFlightMobileSends = new Map();
    this.inFlightInteractionAnswers = new Map(); // convId -> Promise<{ status, payload }>
    this.recentClientMessageResults = new Map(); // `${convId}:${clientMessageId}` -> { status, payload, cachedAt }
    this.inFlightClientMessagePromises = new Map(); // `${convId}:${clientMessageId}` -> Promise<{ status, payload }>
    this.uncertainSends = new Map();
    this.httpServer = null;
    this.pollTimer = null;
    this.pingTimer = null;
    this._hookPollTimer = null;
    this._postSendTimers = new Set();
    this._pollPromise = null;
    this._pollPending = false;
    this._responseCache = new Map();
  }

  #withRestartSupport(status) {
    return !this.managedSidecar && status.canSelfUpdate
      ? { ...status, canSelfUpdate: false, blockReason: 'manual_restart_required' }
      : status;
  }

  #versionHandshake() {
    const updateInfo = this.#withRestartSupport(this.bridgeUpdater.getCachedSummary());
    return {
      version: updateInfo.currentVersion,
      protocolVersion: 2,
      capabilities: [
        'inline_images',
        'bridge_update_check',
        'self_update',
        'workspace_browser',
        'message_search',
        'conversation_management',
        'etag_304',
        'delta_sync',
        'resources',
        'swarm_board',
        'ws_compact',
        'upload_idempotency',
        'message_idempotency',
        ...(this.agentController?.supportsMessageModel ? ['message_model'] : []),
        ...(this.interactionService?.isAvailable?.() ? ['native_ask_question'] : []),
      ],
      serverId: this.serverId,
      instanceId: this.instanceId,
      updateInfo,
    };
  }

  async checkBridgeUpdate(force = false) {
    return this.#withRestartSupport(await this.bridgeUpdater.checkForUpdates({ force }));
  }

  async performBridgeUpdate() {
    if (this.restartScheduled) {
      return { ok: false, httpStatus: 409, status: 'already_updating', message: 'Bridge update is already in progress.' };
    }
    if (!this.managedSidecar) {
      const environment = await this.bridgeUpdater.inspectEnvironment();
      return {
        ok: false, httpStatus: 409, status: environment.blockReason ?? 'manual_restart_required',
        message: 'Update and restart this Bridge on the desktop.',
      };
    }
    return this.bridgeUpdater.performUpdate();
  }

  scheduleRestart() {
    if (this.restartScheduled || !this.managedSidecar) return;
    this.restartScheduled = true;
    setTimeout(() => this.onRequestRestart(), 450);
  }

  getPairingInfo() {
    const actualPort = this.getBoundPort();
    const net = discoverNetworkAddresses(actualPort);
    const token = this.metaStore.getToken();
    const pairingUri = `antigravityz://pair?url=${encodeURIComponent(net.primaryUrl)}&token=${encodeURIComponent(token)}&name=${encodeURIComponent(net.hostname)}`;
    return {
      ...net,
      ...this.#versionHandshake(),
      token,
      pairingUri,
      qrSvg: generateQrSvg(pairingUri, { margin: 2, fg: '#F8FAFC', bg: '#0B1020' }),
      connectedClients: this.wsClients.size,
      agentApiReady: this.agentController.isAvailable(),
      apnsConfigured: this.apnsPusher.isConfigured(),
      currentSeq: this.seq,
    };
  }

  getHealthStatus() {
    const actualPort = this.getBoundPort();
    const net = discoverNetworkAddresses(actualPort);
    return {
      ok: true,
      service: 'AntigravityZ Bridge',
      ...this.#versionHandshake(),
      hostname: net.hostname,
      tailscaleIp: net.tailscaleIp,
      lanIp: net.lanIp,
      port: actualPort,
      connectedClients: this.wsClients.size,
      agentApiReady: this.agentController.isAvailable(),
      apnsConfigured: this.apnsPusher.isConfigured(),
      currentSeq: this.seq,
    };
  }

  getAuthenticatedStatus() {
    const apnsTransport = this.apnsPusher?.getTransportMode?.()
      || (this.apnsPusher?.isConfigured?.() ? 'relay' : 'disabled');
    const apnsConfigError = this.apnsPusher?.getConfigError?.() || null;
    return {
      ...this.getHealthStatus(),
      ...(this.agentController?.supportsMessageModel ? { messageModelIds: this.quotaMonitor.messageModelIds ?? [] } : {}),
      apnsTransport,
      ...(apnsConfigError ? { apnsConfigError } : {}),
      projectsRoot: this.brainScanner?.projectsRoot || null,
    };
  }

  getPublicStatus() {
    return this.getAuthenticatedStatus();
  }

  registerLocalRoute(method, pathname, handler) {
    const cleanMethod = String(method || 'GET').trim().toUpperCase();
    const cleanPath = String(pathname || '').trim();
    if (!['GET', 'POST'].includes(cleanMethod)) {
      throw new Error(`Unsupported local route method: ${cleanMethod}`);
    }
    if (!cleanPath.startsWith('/') || cleanPath.startsWith('/api/v1/') || cleanPath === '/local-pair' || cleanPath === '/internal/hook') {
      throw new Error(`Reserved or invalid local route pathname: ${cleanPath}`);
    }
    if (typeof handler !== 'function') {
      throw new Error(`Local route handler must be a function for ${cleanPath}`);
    }
    let methods = this.localRoutes.get(cleanPath);
    if (!methods) {
      methods = new Map();
      this.localRoutes.set(cleanPath, methods);
    }
    methods.set(cleanMethod, handler);
  }

  getBoundPort() {
    const addr = this.httpServer?.address();
    return typeof addr === 'object' && addr ? addr.port : this.port;
  }

  #clientSupportsCapability(req, parsedUrl, capName) {
    const target = String(capName || '').toLowerCase();
    if (!target) return false;
    const rawHeader = String(req?.headers?.['x-levity-capabilities'] || '').toLowerCase();
    if (rawHeader && rawHeader.split(/[,\s]+/).includes(target)) return true;
    const qCaps = String(parsedUrl?.searchParams?.get('capabilities') || '').toLowerCase();
    if (qCaps && qCaps.split(/[,\s]+/).includes(target)) return true;
    return false;
  }

  #clientSupportsInlineImages(req, parsedUrl) {
    if (this.#clientSupportsCapability(req, parsedUrl, 'inline_images')) return true;
    return parsedUrl?.searchParams?.get('inlineImages') === '1';
  }

  #artifactsSignature(artifacts) {
    if (!Array.isArray(artifacts) || artifacts.length === 0) return '';
    return `${artifacts.length}:${artifacts
      .map((a) => `${a?.name || ''}:${a?.sizeBytes ?? ''}:${a?.updatedMs ?? ''}`)
      .join('|')}`;
  }

  #recordArtifactsUnchanged(convId, artifacts) {
    const sig = this.#artifactsSignature(artifacts);
    const unchanged = Boolean(sig) && this.lastArtifactsSigByConv.get(convId) === sig;
    this.lastArtifactsSigByConv.set(convId, sig);
    return unchanged;
  }

  #dropWsClient(client, { destroySocket = false } = {}) {
    if (!client) return;
    if (destroySocket && client.socket && !client.socket.destroyed) {
      try {
        client.socket.destroy();
      } catch {
        // Ignore
      }
    }
    if (client.deviceId) {
      this.apnsPusher.updatePresence({ deviceId: client.deviceId, active: false });
    }
    this.wsClients.delete(client);
  }

  #serializeEventForClient(envelope, supportsInlineImages, client = null) {
    const {
      _legacyDetail,
      _redundantForCompactClient,
      _artifactsUnchanged,
      detail,
      ...rest
    } = envelope;
    const omitHeavyDetail =
      envelope.type === 'conversation_updated' &&
      Boolean(client?.hasReportedPresence) &&
      client.visibleConversationId !== envelope.conversationId;
    if (omitHeavyDetail) {
      return rest;
    }
    if (detail === undefined && _legacyDetail === undefined) {
      return rest;
    }
    let selectedDetail = supportsInlineImages ? detail : (_legacyDetail ?? detail);
    if (
      client?.supportsWsCompact &&
      _artifactsUnchanged &&
      selectedDetail &&
      Array.isArray(selectedDetail.artifacts) &&
      selectedDetail.artifacts.length > 0
    ) {
      selectedDetail = {
        ...selectedDetail,
        artifacts: [],
        artifactsOmitted: true,
      };
    }
    return {
      ...rest,
      detail: selectedDetail,
    };
  }

  #coalesceReplayEvents(sinceSeq) {
    const pending = [];
    for (const ev of this.ringBuffer) {
      if (ev.seq > sinceSeq) pending.push(ev);
    }
    if (pending.length <= 1) return pending;

    let latestWorkspacesIdx = -1;
    let latestArchivedList = null;
    let latestQuotaIdx = -1;
    let latestCatalogIdx = -1;
    const latestConvUpdatedById = new Map();
    const latestLiveActivityById = new Map();
    const latestTaskProgressById = new Map();

    for (let i = 0; i < pending.length; i += 1) {
      const ev = pending[i];
      if (ev.type === 'workspaces_updated') {
        latestWorkspacesIdx = i;
        if (Array.isArray(ev.archivedConversations)) {
          latestArchivedList = ev.archivedConversations;
        }
      } else if (ev.type === 'quota_updated') {
        latestQuotaIdx = i;
      } else if (ev.type === 'model_catalog_updated') {
        latestCatalogIdx = i;
      } else if (ev.type === 'conversation_updated' && ev.conversationId) {
        latestConvUpdatedById.set(ev.conversationId, i);
      } else if (ev.type === 'live_activity' && ev.conversationId) {
        latestLiveActivityById.set(ev.conversationId, i);
      } else if (ev.type === 'task_progress' && ev.conversationId) {
        latestTaskProgressById.set(ev.conversationId, i);
      }
    }

    const result = [];
    for (let i = 0; i < pending.length; i += 1) {
      const ev = pending[i];
      if (ev.type === 'workspaces_updated') {
        if (i !== latestWorkspacesIdx) continue;
        if (!Array.isArray(ev.archivedConversations) && latestArchivedList !== null) {
          result.push({ ...ev, archivedConversations: latestArchivedList });
        } else {
          result.push(ev);
        }
        continue;
      }
      if (ev.type === 'quota_updated' && i !== latestQuotaIdx) continue;
      if (ev.type === 'model_catalog_updated' && i !== latestCatalogIdx) continue;
      if (ev.type === 'conversation_updated' && ev.conversationId && latestConvUpdatedById.get(ev.conversationId) !== i) {
        continue;
      }
      if (ev.type === 'live_activity' && ev.conversationId && latestLiveActivityById.get(ev.conversationId) !== i) {
        continue;
      }
      if (ev.type === 'task_progress' && ev.conversationId && latestTaskProgressById.get(ev.conversationId) !== i) {
        continue;
      }
      result.push(ev);
    }
    return result;
  }

  emitEvent(type, payload = {}) {
    this.seq += 1;
    const envelope = {
      seq: this.seq,
      type,
      timestamp: new Date().toISOString(),
      ...payload,
    };
    this.ringBuffer.push(envelope);
    if (this.ringBuffer.length > RING_BUFFER_LIMIT) {
      this.ringBuffer.shift();
    }
    const frameCache = new Map();
    for (const client of [...this.wsClients]) {
      if (!client.socket || client.socket.destroyed || client.socket.writableEnded) {
        this.#dropWsClient(client);
        continue;
      }
      if (client.socket.writableLength > WS_CLIENT_MAX_BACKPRESSURE_BYTES) {
        this.#dropWsClient(client, { destroySocket: true });
        continue;
      }
      if (
        envelope.type === 'workspaces_updated' &&
        envelope._redundantForCompactClient &&
        client.supportsWsCompact
      ) {
        continue;
      }
      try {
        const omitHeavyDetail =
          envelope.type === 'conversation_updated' &&
          Boolean(client.hasReportedPresence) &&
          client.visibleConversationId !== envelope.conversationId;
        const compress = Boolean(client.perMessageDeflate);
        let variant;
        if (omitHeavyDetail) {
          variant = 'summary';
        } else {
          const imgMode = client.supportsInlineImages ? 'modern' : 'legacy';
          const artMode = client.supportsWsCompact && envelope._artifactsUnchanged ? 'compact' : 'full';
          variant = `${imgMode}:${artMode}`;
        }
        const cacheKey = `${variant}:${compress ? 1 : 0}`;
        let frame = frameCache.get(cacheKey);
        if (!frame) {
          const serialized = this.#serializeEventForClient(envelope, client.supportsInlineImages, client);
          frame = encodeWsText(serialized, { compress });
          frameCache.set(cacheKey, frame);
        }
        client.socket.write(frame);
      } catch {
        this.#dropWsClient(client, { destroySocket: true });
      }
    }
    return this.#serializeEventForClient(envelope, true);
  }

  async #dispatchAlert({ conversationId, title, subtitle = '', body, kind, eventKey }) {
    const cleanTitle =
      stripInlineAttachmentMarkdown(typeof title === 'string' ? title : '')
        .toWellFormed()
        .replace(/\s+/g, ' ')
        .trim() || 'Levity';
    const preview = body == null ? body : stripInlineAttachmentMarkdown(body);
    const cleanSubtitle = stripInlineAttachmentMarkdown(subtitle)
      .toWellFormed()
      .replace(/\s+/g, ' ')
      .trim();
    this.emitEvent('notification_event', {
      conversationId,
      notificationTitle: cleanTitle,
      notificationSubtitle: cleanSubtitle,
      notificationBody: preview,
      notificationKind: kind,
    });
    const badgeCount = Math.max(1, this.lastUnreadCount || 0);
    await this.apnsPusher.notifyConversation({
      conversationId,
      title: cleanTitle,
      subtitle: cleanSubtitle,
      body: preview,
      kind,
      eventKey,
      badge: badgeCount,
    });
  }

  async pollChanges() {
    if (this._pollPromise) {
      this._pollPending = true;
      return this._pollPromise;
    }
    this._pollPromise = (async () => {
      try {
        do {
          this._pollPending = false;
          await this.#runSinglePollChanges();
        } while (this._pollPending);
      } finally {
        this._pollPromise = null;
      }
    })();
    return this._pollPromise;
  }

  async #runSinglePollChanges() {
    try {
      const scan = await this.brainScanner.scanAll({ includeMetadata: false, includeKnownProjects: false });
      this.lastUnreadCount = typeof scan.unreadCount === 'number' ? scan.unreadCount : 0;
      let listChanged = false;
      let structuralListChanged = false;
      let updatedActiveConvCount = 0;
      const seenIds = new Set();
      const archivedList = scan.archivedConversations || [];

      for (const ws of scan.workspaces) {
        for (const conv of ws.conversations) {
          seenIds.add(conv.id);
          const fp = fingerprintSummary(conv);
          const progFp = fingerprintProgress(conv);
          const prevFp = this.convFingerprints.get(conv.id);
          const prevProgFp = this.progressFingerprints.get(conv.id);
          const isInitialBoot = this.seq === 0 && prevFp === undefined;

          if (prevFp === undefined) {
            this.convFingerprints.set(conv.id, fp);
            this.progressFingerprints.set(conv.id, progFp);
            if (!isInitialBoot) {
              listChanged = true;
              structuralListChanged = true;
              const detail = await this.brainScanner.getConversationDetail(conv.id, { subagentsFresh: true });
              const artifactsUnchanged = this.#recordArtifactsUnchanged(conv.id, detail?.artifacts);
              this.emitEvent('conversation_updated', {
                conversationId: conv.id,
                summary: conv,
                detail: detail ? this.#stripPrivateDetail(detail, { limit: WS_DETAIL_TAIL_LIMIT, supportsInlineImages: true }) : null,
                _legacyDetail: detail ? this.#stripPrivateDetail(detail, { limit: WS_DETAIL_TAIL_LIMIT, supportsInlineImages: false }) : null,
                _artifactsUnchanged: artifactsUnchanged,
              });
            }
          } else if (prevFp !== fp) {
            this.convFingerprints.set(conv.id, fp);
            this.progressFingerprints.set(conv.id, progFp);
            listChanged = true;
            updatedActiveConvCount += 1;
            const detail = await this.brainScanner.getConversationDetail(conv.id, { subagentsFresh: true });
            const artifactsUnchanged = this.#recordArtifactsUnchanged(conv.id, detail?.artifacts);
            this.emitEvent('conversation_updated', {
              conversationId: conv.id,
              summary: conv,
              detail: detail ? this.#stripPrivateDetail(detail, { limit: WS_DETAIL_TAIL_LIMIT, supportsInlineImages: true }) : null,
              _legacyDetail: detail ? this.#stripPrivateDetail(detail, { limit: WS_DETAIL_TAIL_LIMIT, supportsInlineImages: false }) : null,
              _artifactsUnchanged: artifactsUnchanged,
            });
          } else if (prevProgFp !== progFp) {
            // Emit lightweight task_progress event without re-reading 30-item detail or broadcasting workspaces!
            this.progressFingerprints.set(conv.id, progFp);
            const cachedSteps = this.brainScanner.getCachedTaskSteps
              ? this.brainScanner.getCachedTaskSteps(conv.id)
              : [];
            this.emitEvent('task_progress', {
              conversationId: conv.id,
              activityDetail: conv.activityDetail || '',
              activeFocus: conv.activeFocus || null,
              taskSteps: cachedSteps,
              progressRevision: conv.progressRevision || '',
            });
          }

          // Alert once when a main conversation enters permission_waiting or unanswered ask_question
          if (!isInitialBoot && !conv.isSubagent && conv.pendingInteraction && !conv.pendingInteraction.answeredOnMobile) {
            const key = `${conv.id}:${conv.pendingInteraction.kind}:${conv.pendingInteraction.id}`;
            if (!this.notifiedInteractions.has(key)) {
              this.notifiedInteractions.add(key);
              void this.#dispatchAlert({
                conversationId: conv.id,
                title: formatConversationAlertTitle(conv.title, conv.pendingInteraction.title),
                subtitle: '',
                body: conv.pendingInteraction.prompt,
                kind: 'action_required',
                eventKey: key,
              });
            }
          }
        }
      }

      const archivedIdSet = new Set();
      // Also surface pending interactions & live progress on running archived conversations (while keeping normal Stop silent).
      for (const conv of archivedList) {
        archivedIdSet.add(conv.id);
        const progFp = fingerprintProgress(conv);
        const prevProgFp = this.progressFingerprints.get(conv.id);
        if (prevProgFp !== undefined && prevProgFp !== progFp) {
          this.progressFingerprints.set(conv.id, progFp);
          const cachedSteps = this.brainScanner.getCachedTaskSteps
            ? this.brainScanner.getCachedTaskSteps(conv.id)
            : [];
          this.emitEvent('task_progress', {
            conversationId: conv.id,
            activityDetail: conv.activityDetail || '',
            activeFocus: conv.activeFocus || null,
            taskSteps: cachedSteps,
            progressRevision: conv.progressRevision || '',
          });
        } else if (prevProgFp === undefined) {
          this.progressFingerprints.set(conv.id, progFp);
        }
        if (this.seq > 0 && !conv.isSubagent && conv.pendingInteraction && !conv.pendingInteraction.answeredOnMobile) {
          const key = `${conv.id}:${conv.pendingInteraction.kind}:${conv.pendingInteraction.id}`;
          if (!this.notifiedInteractions.has(key)) {
            this.notifiedInteractions.add(key);
            void this.#dispatchAlert({
              conversationId: conv.id,
              title: formatConversationAlertTitle(conv.title, conv.pendingInteraction.title),
              subtitle: '',
              body: conv.pendingInteraction.prompt,
              kind: 'action_required',
              eventKey: key,
            });
          }
        }
      }

      // Detect conversations archived, unarchived, or deleted on Desktop so mobile updates live
      for (const oldId of [...this.convFingerprints.keys()]) {
        if (!seenIds.has(oldId)) {
          this.convFingerprints.delete(oldId);
          this.lastArtifactsSigByConv.delete(oldId);
          listChanged = true;
          structuralListChanged = true;
          if (!archivedIdSet.has(oldId)) {
            this.progressFingerprints.delete(oldId);
            this.searchIndex.invalidateConversation(oldId);
            this.resourceResolver.invalidateConversation(oldId);
            if (!this.emittedDeletedIds.delete(oldId)) {
              this.emitEvent('conversation_deleted', { conversationId: oldId });
            }
          }
        }
      }
      for (const oldArchivedId of [...this.archivedIds]) {
        if (!archivedIdSet.has(oldArchivedId) && !seenIds.has(oldArchivedId)) {
          this.progressFingerprints.delete(oldArchivedId);
          this.lastArtifactsSigByConv.delete(oldArchivedId);
          this.searchIndex.invalidateConversation(oldArchivedId);
          this.resourceResolver.invalidateConversation(oldArchivedId);
          listChanged = true;
          structuralListChanged = true;
          if (!this.emittedDeletedIds.delete(oldArchivedId)) {
            this.emitEvent('conversation_deleted', { conversationId: oldArchivedId });
          }
        }
      }
      this.archivedIds = archivedIdSet;

      const archivedFp = archivedList
        .map((c) => {
          const intFp = c.pendingInteraction
            ? `${c.pendingInteraction.kind}:${c.pendingInteraction.id}:${c.pendingInteraction.answeredOnMobile ? '1' : '0'}:${c.pendingInteraction.answeredPreview || ''}`
            : '';
          return `${c.id}:${c.title}:${c.pinned ? '1' : '0'}:${c.runState}:${c.updatedMs}:${c.lastPreview}:${c.flagged ? '1' : '0'}:${c.flagNote || ''}:${intFp}`;
        })
        .join('|');
      const archivedChanged =
        this.lastArchivedFingerprint === null || this.lastArchivedFingerprint !== archivedFp;
      if (this.lastArchivedFingerprint !== null && this.lastArchivedFingerprint !== archivedFp) {
        listChanged = true;
        structuralListChanged = true;
      }
      this.lastArchivedFingerprint = archivedFp;

      if (listChanged) {
        const wsPayload = {
          workspaces: scan.workspaces,
          _redundantForCompactClient: !structuralListChanged && !archivedChanged && updatedActiveConvCount > 0,
        };
        if (archivedChanged) {
          wsPayload.archivedConversations = archivedList;
        }
        this.emitEvent('workspaces_updated', wsPayload);
      }

      const quota = await this.quotaMonitor.getSnapshot();
      if (quota) {
        const qFp = JSON.stringify({
          t: quota.tierName,
          p: quota.pools?.map(
            (x) => `${x.id}:${x.remainingFraction}:${x.resetTime}:${x.weeklyFraction}:${x.weeklyResetTime}`
          ),
        });
        if (this.lastQuotaFingerprint && this.lastQuotaFingerprint !== qFp) {
          this.emitEvent('quota_updated', { quota });
        }
        this.lastQuotaFingerprint = qFp;
      }

      const catalog = this.quotaMonitor?.getModelCatalog?.() ?? null;
      if (catalog?.revision) {
        const revision = this.agentController?.supportsMessageModel
          ? JSON.stringify([catalog.revision, this.quotaMonitor.messageModelIds ?? []]) : catalog.revision;
        if (this.lastModelCatalogRevision && this.lastModelCatalogRevision !== revision) {
          this.emitEvent('model_catalog_updated', {
            modelFamilies: catalog.modelFamilies,
            ...(this.agentController?.supportsMessageModel ? { messageModelIds: this.quotaMonitor.messageModelIds ?? [] } : {}),
            defaultModelId: catalog.defaultModelId,
            revision: catalog.revision,
          });
        }
        this.lastModelCatalogRevision = revision;
      }
    } catch (err) {
      console.error('[AntigravityZ] pollChanges error:', err?.message || err);
    }
  }

  #scheduleCoalescedPoll(delayMs = 15) {
    if (this._hookPollTimer) return;
    this._hookPollTimer = setTimeout(() => {
      this._hookPollTimer = null;
      void this.pollChanges();
    }, delayMs);
    this._hookPollTimer.unref?.();
  }

  #compactDetailItem(it, origIdx, totalItemCount, supportsInlineImages) {
    const isRecent = origIdx >= totalItemCount - 6;
    const maxThinking = isRecent ? 2400 : 800;
    const maxToolOut = isRecent ? 900 : 450;
    const { legacyContent, ...publicItem } = it;
    let changed = legacyContent !== undefined;
    let content = publicItem.content;
    if (!supportsInlineImages && typeof legacyContent === 'string') {
      content = legacyContent;
      changed = true;
    }
    let thinking = publicItem.thinking;
    if (typeof thinking === 'string' && thinking.length > maxThinking) {
      thinking = `${safeTruncate(thinking, maxThinking)}\n…`;
      changed = true;
    }
    let toolCalls = publicItem.toolCalls;
    if (Array.isArray(toolCalls) && toolCalls.length > 0) {
      let toolOutTruncated = false;
      for (const tc of toolCalls) {
        if (typeof tc.outputPreview === 'string' && tc.outputPreview.length > maxToolOut) {
          toolOutTruncated = true;
          break;
        }
      }
      if (toolOutTruncated) {
        changed = true;
        toolCalls = toolCalls.map((tc) =>
          typeof tc.outputPreview === 'string' && tc.outputPreview.length > maxToolOut
            ? { ...tc, outputPreview: `${safeTruncate(tc.outputPreview, maxToolOut)}\n…` }
            : tc
        );
      }
    }
    let segments = publicItem.segments;
    if (Array.isArray(segments) && segments.length > 0) {
      let remainingThinking = maxThinking;
      let segThinkingTruncated = false;
      for (const seg of segments) {
        if (typeof seg.thinking === 'string' && seg.thinking.length > 0) {
          if (seg.thinking.length > remainingThinking) {
            segThinkingTruncated = true;
            break;
          }
          remainingThinking -= seg.thinking.length;
        }
      }
      if (segThinkingTruncated) {
        changed = true;
        let budget = maxThinking;
        segments = segments.map((seg) => {
          if (typeof seg.thinking !== 'string' || !seg.thinking.length) return seg;
          if (budget <= 0) {
            const { thinking: _dropped, ...restSeg } = seg;
            return restSeg;
          }
          if (seg.thinking.length <= budget) {
            budget -= seg.thinking.length;
            return seg;
          }
          const clipped = `${safeTruncate(seg.thinking, budget)}\n…`;
          budget = 0;
          return { ...seg, thinking: clipped };
        });
      }
    }
    return changed ? { ...publicItem, content, thinking, toolCalls, ...(segments !== undefined ? { segments } : {}) } : publicItem;
  }

  #stripPrivateDetail(detail, { limit = 30, supportsInlineImages = false, includeItemId = '', includeStep = null } = {}) {
    const {
      convDir,
      detectedModelId,
      isCustomOrchestrator,
      preserveDesktopOrchestrator,
      orchestratorPlannerModelId,
      hasPendingBackgroundTasks,
      notFullyIdle,
      lastTriggerStepIndex,
      lastNoReplyStepIndex,
      items = [],
      ...rest
    } = detail;
    const totalItemCount = items.length;
    let sliceStart = limit && limit > 0 && totalItemCount > limit ? totalItemCount - limit : 0;
    if (sliceStart > 0 && (includeItemId || Number.isFinite(includeStep))) {
      let targetIdx = -1;
      if (includeItemId) {
        targetIdx = items.findIndex((it) => it && it.id === includeItemId);
      }
      if (targetIdx === -1 && Number.isFinite(includeStep)) {
        targetIdx = items.findIndex((it) => it && typeof it.stepIndex === 'number' && it.stepIndex >= includeStep);
      }
      if (targetIdx !== -1) {
        sliceStart = Math.min(sliceStart, Math.max(0, targetIdx - 8));
      }
    }
    const sliced = sliceStart > 0 ? items.slice(sliceStart) : items;
    const compactItems = sliced.map((it, idx) =>
      this.#compactDetailItem(it, sliceStart + idx, totalItemCount, supportsInlineImages)
    );
    return {
      ...rest,
      timelineFormatVersion: 2,
      totalItemCount,
      hasMoreHistory: totalItemCount > compactItems.length,
      items: compactItems,
    };
  }

  #buildDetailResponse(
    detail,
    {
      limit = 30,
      supportsInlineImages = false,
      includeItemId = '',
      includeStep = null,
      hasAfterStepParam = false,
      afterStep = null,
      afterItemId = '',
    } = {}
  ) {
    if (!hasAfterStepParam) {
      return {
        detail: this.#stripPrivateDetail(detail, { limit, supportsInlineImages, includeItemId, includeStep }),
        deltaMode: null,
        afterStep: null,
      };
    }

    const {
      convDir,
      detectedModelId,
      isCustomOrchestrator,
      preserveDesktopOrchestrator,
      orchestratorPlannerModelId,
      hasPendingBackgroundTasks,
      notFullyIdle,
      lastTriggerStepIndex,
      lastNoReplyStepIndex,
      items = [],
      ...rest
    } = detail;
    const totalItemCount = items.length;
    let maxRealStep = -1;
    for (let i = totalItemCount - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (it && typeof it.stepIndex === 'number' && it.stepIndex !== 999999) {
        maxRealStep = it.stepIndex;
        break;
      }
    }

    const canCheckDelta =
      afterStep !== null &&
      !includeItemId &&
      !Number.isFinite(includeStep) &&
      maxRealStep >= 0 &&
      afterStep <= maxRealStep &&
      (!afterItemId || items.some((it) => it && it.id === afterItemId));

    if (canCheckDelta) {
      const matched = [];
      for (let i = 0; i < totalItemCount; i += 1) {
        const it = items[i];
        if (!it || typeof it.stepIndex !== 'number') continue;
        if (
          it.stepIndex > afterStep ||
          (it.stepIndex === afterStep && it.role === 'assistant' && !it.isTurnFinal)
        ) {
          matched.push({ it, origIdx: i });
        }
      }
      if (limit === 0 || matched.length <= limit) {
        const compactDeltaItems = matched.map(({ it, origIdx }) =>
          this.#compactDetailItem(it, origIdx, totalItemCount, supportsInlineImages)
        );
        const lastAsstStep = typeof rest.lastAssistantStepIndex === 'number' ? rest.lastAssistantStepIndex : -1;
        const deltaDeliversLastAssistant =
          lastAsstStep >= 0 &&
          compactDeltaItems.some(
            (it) => it && it.stepIndex === lastAsstStep && (it.role === 'assistant' || it.role === 'error')
          );
        const {
          lastAssistantStepIndex: _omittedAsstStep,
          lastAssistantReplySig: _omittedAsstSig,
          ...restWithoutReadCursor
        } = rest;
        return {
          detail: {
            ...(deltaDeliversLastAssistant ? rest : restWithoutReadCursor),
            timelineFormatVersion: 2,
            totalItemCount,
            hasMoreHistory: limit > 0 ? totalItemCount > limit : false,
            deltaMode: 'delta',
            afterStep,
            lastStepIndex: maxRealStep,
            items: compactDeltaItems,
          },
          deltaMode: 'delta',
          afterStep,
        };
      }
    }

    // Fallback to full tail slice when truncated, compacted, rotated, invalid afterStep, or delta > limit.
    const fullDetail = this.#stripPrivateDetail(detail, { limit, supportsInlineImages, includeItemId, includeStep });
    return {
      detail: {
        ...fullDetail,
        deltaMode: 'full',
        ...(afterStep !== null ? { afterStep } : {}),
        lastStepIndex: maxRealStep >= 0 ? maxRealStep : null,
      },
      deltaMode: 'full',
      afterStep,
    };
  }

  #checkBearerAuth(req) {
    const header = /^Bearer +([^\s]+)$/i.exec(req.headers.authorization || '');
    return Boolean(header && this.matchesPairingToken(header[1]));
  }

  #checkAuth(req, parsedUrl) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ') && this.matchesPairingToken(authHeader.slice(7).trim())) return true;
    const qToken = parsedUrl.searchParams.get('token');
    if (qToken && this.matchesPairingToken(qToken)) return true;
    return false;
  }

  matchesPairingToken(token) {
    return typeof token === 'string' && safeEqual(token, this.metaStore.getToken());
  }

  #sendLocalJson(res, status, data) {
    const rawBuf = Buffer.from(safeJsonStringify(data), 'utf-8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Vary': 'Origin',
      'Content-Length': String(rawBuf.length),
    });
    res.end(rawBuf);
  }

  #isLoopbackHostname(hostname) {
    const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
  }

  #checkStrictLoopbackLocalRequest(req) {
    if (!isLoopbackAddress(req.socket?.remoteAddress || '')) {
      return { ok: false, status: 403, error: 'Loopback only' };
    }
    const boundPort = this.getBoundPort();
    const rawHost = String(req.headers?.host || '').trim();
    if (!rawHost) {
      return { ok: false, status: 403, error: 'Missing Host header' };
    }
    let hostUrl;
    try {
      hostUrl = new URL(`http://${rawHost}`);
    } catch {
      return { ok: false, status: 403, error: 'Invalid Host header' };
    }
    if (!this.#isLoopbackHostname(hostUrl.hostname)) {
      return { ok: false, status: 403, error: 'Loopback Host required' };
    }
    const hostPort = hostUrl.port ? Number(hostUrl.port) : 80;
    if (boundPort > 0 && hostPort !== boundPort) {
      return { ok: false, status: 403, error: 'Host port mismatch' };
    }
    const normalizedHostName = hostUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const originHeader = req.headers?.origin;
    if (originHeader !== undefined) {
      const cleanOrigin = String(originHeader).trim();
      if (!cleanOrigin || cleanOrigin.toLowerCase() === 'null') {
        return { ok: false, status: 403, error: 'Cross-origin or opaque Origin rejected' };
      }
      let originUrl;
      try {
        originUrl = new URL(cleanOrigin);
      } catch {
        return { ok: false, status: 403, error: 'Invalid Origin header' };
      }
      const normalizedOriginHost = originUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const originPort = originUrl.port ? Number(originUrl.port) : 80;
      // Enforce strict same-origin: scheme, exact loopback hostname, and exact port must all match Host.
      if (originUrl.protocol !== 'http:' || normalizedOriginHost !== normalizedHostName || originPort !== hostPort) {
        return { ok: false, status: 403, error: 'Cross-origin request rejected' };
      }
    }
    return { ok: true };
  }

  #sendJson(res, status, data, req = null) {
    const rawBuf = Buffer.from(safeJsonStringify(data), 'utf-8');
    const acceptEnc = String(req?.headers?.['accept-encoding'] || '').toLowerCase();
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-None-Match, If-Range, Range, X-Levity-Capabilities, X-Upload-Key',
      'Access-Control-Expose-Headers': 'ETag, X-Levity-Current-Seq, Accept-Ranges, Content-Range, Content-Disposition',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    };
    if (acceptEnc.includes('gzip') && rawBuf.length > 1024) {
      const zipped = gzipSync(rawBuf, { level: 4 });
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Accept-Encoding';
      headers['Content-Length'] = String(zipped.length);
      res.writeHead(status, headers);
      res.end(zipped);
      return;
    }
    headers['Content-Length'] = String(rawBuf.length);
    res.writeHead(status, headers);
    res.end(rawBuf);
  }

  #sendConditionalJson(req, res, { etag, cacheKey, payload, extraHeaders = {} }) {
    const baseHeaders = {
      'ETag': etag,
      'Cache-Control': 'no-store',
      'Vary': 'Accept-Encoding, X-Levity-Capabilities',
      'X-Levity-Current-Seq': String(this.seq),
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-None-Match, If-Range, Range, X-Levity-Capabilities, X-Upload-Key',
      'Access-Control-Expose-Headers': 'ETag, X-Levity-Current-Seq, Accept-Ranges, Content-Range, Content-Disposition',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      ...extraHeaders,
    };

    if (matchesIfNoneMatch(req?.headers?.['if-none-match'], etag)) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }

    let entry = cacheKey ? this._responseCache.get(cacheKey) : null;
    if (!entry || entry.etag !== etag || entry.seq !== this.seq) {
      const rawBuf = Buffer.from(safeJsonStringify(payload), 'utf-8');
      entry = { etag, seq: this.seq, rawBuf, gzipBuf: null };
      if (cacheKey) {
        if (this._responseCache.size >= 64) {
          const oldestKey = this._responseCache.keys().next().value;
          if (oldestKey !== undefined) this._responseCache.delete(oldestKey);
        }
        this._responseCache.set(cacheKey, entry);
      }
    }

    const headers = {
      ...baseHeaders,
      'Content-Type': 'application/json; charset=utf-8',
    };
    const acceptEnc = String(req?.headers?.['accept-encoding'] || '').toLowerCase();
    if (acceptEnc.includes('gzip') && entry.rawBuf.length > 1024) {
      if (!entry.gzipBuf) {
        entry.gzipBuf = gzipSync(entry.rawBuf, { level: 4 });
      }
      headers['Content-Encoding'] = 'gzip';
      headers['Content-Length'] = String(entry.gzipBuf.length);
      res.writeHead(200, headers);
      res.end(entry.gzipBuf);
      return;
    }
    headers['Content-Length'] = String(entry.rawBuf.length);
    res.writeHead(200, headers);
    res.end(entry.rawBuf);
  }

  #streamFdResponse(res, fd, statusCode, headers, { start, end }) {
    const stream = createReadStream(null, { fd, autoClose: true, start, end });
    res.writeHead(statusCode, headers);
    stream.once('error', () => {
      if (!res.destroyed) res.destroy();
    });
    res.once('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.pipe(res);
  }

  async #readJsonBody(req, maxBytes = 512 * 1024) {
    const buf = await this.#readRawBody(req, maxBytes);
    if (buf.length === 0) return {};
    return JSON.parse(buf.toString('utf-8'));
  }

  async #readRawBody(req, maxBytes = 64 * 1024 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) throw new Error('Payload too large');
      chunks.push(chunk);
    }
    return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
  }

  #markConversationViewed(convId, viewedMs = Date.now(), options = {}) {
    if (!convId || !this.metaStore?.markConversationViewed) return 0;
    const id = String(convId);
    const explicit = Boolean(options.explicit);
    const fromPresence = Boolean(options.fromPresence);
    const diskCursor = this.brainScanner?.getConversationReadState
      ? this.brainScanner.getConversationReadState(id)
      : (this.brainScanner?.getConversationReadCursor
          ? { ...this.brainScanner.getConversationReadCursor(id), isRunning: false }
          : null);

    // Never auto-stamp an actively running conversation as read when the user merely peeks in and leaves:
    // once the run finishes while they're away, it must transition cleanly to unread.
    if (!explicit && diskCursor?.isRunning) {
      return this.metaStore.getConversationViewedMs ? this.metaStore.getConversationViewedMs(id) : 0;
    }

    // Passive presence heartbeats (e.g. open split-view pane) must never silently wipe an explicit manual-unread mark.
    if (fromPresence && !explicit && this.metaStore.isConversationManualUnread?.(id)) {
      return this.metaStore.getConversationViewedMs ? this.metaStore.getConversationViewedMs(id) : 0;
    }

    const hasClientStep =
      typeof options.viewedStepIndex === 'number' && Number.isFinite(options.viewedStepIndex);
    const clientStep = hasClientStep ? Math.floor(options.viewedStepIndex) : null;
    const clientSig = typeof options.viewedReplySig === 'string' ? options.viewedReplySig : '';

    if (!explicit && clientStep !== null && diskCursor) {
      const diskStep = typeof diskCursor.stepIndex === 'number' ? diskCursor.stepIndex : -1;
      const diskSig = typeof diskCursor.replySig === 'string' ? diskCursor.replySig : '';
      const clientBehindDiskStep = diskStep > clientStep;
      const clientBehindSameStepEdit =
        diskStep === clientStep && Boolean(clientSig) && Boolean(diskSig) && clientSig !== diskSig;
      if (clientBehindDiskStep || clientBehindSameStepEdit) {
        // Client snapshot is already behind disk (unfetched newer step or in-place reply edit):
        // do NOT mutate iosViewedStepIndex/iosViewedReplySig/iosViewedMs at all!
        return this.metaStore.getConversationViewedMs ? this.metaStore.getConversationViewedMs(id) : 0;
      }
    }

    return this.metaStore.markConversationViewed(
      id,
      viewedMs,
      diskCursor,
      { clearManualUnread: explicit || !fromPresence }
    );
  }

  async getConversationActivitySnapshot(convId) {
    // Fail closed if persisted conversation metadata failed to load so downstream automations
    // (such as auto-archivers) never mistake missing history for zero mobile activity.
    if (this.metaStore?.metaLoadError) {
      return {
        ok: false,
        error: 'meta_store_corrupt',
        conversationId: convId,
        checkedAt: Date.now(),
      };
    }
    const detail = this.brainScanner?.getConversationDetail
      ? await this.brainScanner.getConversationDetail(convId, { subagentsFresh: true, reconcilePending: false })
      : null;
    const pendingHookInjectionCount = this.metaStore?.peekHookInjections
      ? this.metaStore.peekHookInjections(convId).length
      : 0;
    const inFlightMobileSendCount = this.inFlightMobileSends.get(convId) || 0;
    const pendingMobileMessageCount = this.metaStore?.getPendingMessages
      ? this.metaStore.getPendingMessages(convId).length
      : 0;
    const lastViewedMs = this.metaStore?.getConversationViewedMs
      ? this.metaStore.getConversationViewedMs(convId)
      : 0;

    const memMobileMs = this.lastMobileUserMessageAtByConv.get(convId) || 0;
    const persistedMobileMs = this.metaStore?.getLastMobileUserMessageAt
      ? (this.metaStore.getLastMobileUserMessageAt(convId) || 0)
      : 0;
    const effectiveMobileMs = Math.max(memMobileMs, persistedMobileMs);

    const viewerIds = this.apnsPusher?.getActiveViewerDeviceIds
      ? this.apnsPusher.getActiveViewerDeviceIds(convId)
      : new Set(this.apnsPusher?.isConversationActivelyViewed?.(convId) ? ['apns-viewer'] : []);
    for (const client of this.wsClients) {
      if (client.visibleConversationId === convId) {
        viewerIds.add(client.deviceId || `ws:${client.id}`);
      }
    }
    const activeViewerCount = viewerIds.size;

    return {
      ok: true,
      conversationId: convId,
      found: Boolean(detail),
      archived: Boolean(detail?.archived),
      runState: detail ? (detail.runState || 'unknown') : 'unknown',
      hasPendingInteraction: Boolean(detail?.pendingInteraction),
      hasPendingHookInjection: pendingHookInjectionCount > 0 || inFlightMobileSendCount > 0,
      pendingHookInjectionCount,
      inFlightMobileSendCount,
      pendingMobileMessageCount,
      lastMobileUserMessageAt: effectiveMobileMs > 0 ? effectiveMobileMs : null,
      lastViewedAt: lastViewedMs > 0 ? lastViewedMs : null,
      activeViewerCount,
      isActivelyViewed: activeViewerCount > 0,
      connectedWsClients: this.wsClients.size,
      checkedAt: Date.now(),
    };
  }

  #workspaceDesktopBinding(desktopProjects, path) {
    const matches = matchingDesktopProjects(desktopProjects, path);
    return {
      desktopProjectId: matches[0]?.id ?? null,
      desktopProjectName: matches[0]?.name ?? null,
      matchingDesktopProjects: matches.map(({ id, name }) => ({ id, name })),
    };
  }

  #workspaceReferences(paths, desktopProjects, includeUnavailable = false) {
    const result = [];
    for (const path of paths) {
      if (typeof path !== 'string') continue;
      const directory = findWorkspaceDirectory(path);
      if (!directory && !includeUnavailable) continue;
      const metadata = workspacePathMetadata(directory?.resolvedPath || path);
      const { desktopProjectId, desktopProjectName } = this.#workspaceDesktopBinding(desktopProjects, metadata.path);
      result.push({ ...metadata, available: Boolean(directory), desktopProjectId, desktopProjectName });
    }
    return result;
  }

  async #handleWorkspaceRequest(req, res, route) {
    const send = (status, data) => this.#sendJson(res, status, data, req);
    if (!this.#checkBearerAuth(req)) {
      send(401, { error: 'Unauthorized: 配对令牌无效或已过期', code: 'UNAUTHORIZED' });
      return;
    }
    try {
      if (!Object.hasOwn(WORKSPACE_METHODS, route)) {
        throw new WorkspaceError('NOT_FOUND', 'Not Found');
      }
      const method = WORKSPACE_METHODS[route];
      if (req.method !== method) {
        res.setHeader('Allow', method);
        throw new WorkspaceError('METHOD_NOT_ALLOWED', 'Method Not Allowed', 405);
      }
      const { favorites, recents } = this.metaStore.listWorkspacePaths();
      const desktopProjects = this.brainScanner.readDesktopProjects();
      const projectsRoot = this.brainScanner.projectsRoot;
      if (route === 'suggestions') {
        send(200, {
          favorites: this.#workspaceReferences(favorites, desktopProjects, true),
          recents: this.#workspaceReferences(recents, desktopProjects),
          desktopProjects: [...desktopProjects.values()],
          knownProjects: this.brainScanner.listKnownProjectFolders({ desktopProjects }),
          locations: workspaceLocations(projectsRoot),
        });
        return;
      }

      let body;
      try {
        body = await this.#readJsonBody(req);
      } catch {
        throw new WorkspaceError('INVALID_REQUEST', '请求体必须是有效的 JSON 对象', 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new WorkspaceError('INVALID_REQUEST', '请求体必须是有效的 JSON 对象', 400);
      }
      if (route === 'favorites') {
        if (body.action !== 'add' && body.action !== 'remove') {
          throw new WorkspaceError('INVALID_REQUEST', 'action 必须为 add 或 remove', 400);
        }
        // Allow removing a saved path even if the directory or drive is gone.
        const path = body.action === 'add'
          ? resolveWorkspaceDirectory(body.path, { checkAccess: true }).resolvedPath
          : canonicalWorkspacePath(localWorkspacePath(body.path));
        this.metaStore.setWorkspaceFavorite(path, body.action === 'add');
        send(200, { favorites: this.#workspaceReferences(this.metaStore.listWorkspacePaths().favorites, desktopProjects, true) });
        return;
      }

      const path = route === 'list' && (body.path == null || body.path === '')
        ? projectsRoot || '~'
        : body.path;
      const directory = resolveWorkspaceDirectory(path, { checkAccess: route === 'resolve' });
      const favoritePaths = new Set(favorites);
      const { matchingDesktopProjects: matches, ...binding } = this.#workspaceDesktopBinding(desktopProjects, directory.resolvedPath);
      const metadata = { ...directory, isFavorite: favoritePaths.has(directory.resolvedPath), ...binding };
      if (route === 'resolve') {
        const dir = await openWorkspaceDirectory(directory.resolvedPath);
        await dir.close();
        send(200, { ...metadata, matchingDesktopProjects: matches });
        return;
      }

      const { filter = '', showHidden = false, limit = 100 } = body;
      if (typeof filter !== 'string' || typeof showHidden !== 'boolean' || !Number.isInteger(limit) || limit < 1) {
        throw new WorkspaceError('INVALID_REQUEST', 'filter、showHidden 或 limit 参数无效', 400);
      }
      const children = await listWorkspaceDirectories(directory, { filter, showHidden, limit: Math.min(limit, 200) }, favoritePaths);
      send(200, { ...metadata, isRoot: directory.path === '/', ...children });
    } catch (error) {
      if (error instanceof WorkspaceError) {
        send(error.status, { error: error.message, code: error.code });
      } else {
        send(500, { error: '无法处理目录请求', code: 'INTERNAL_ERROR' });
      }
    }
  }

  #resolveMessageModel(body, detail, ids, { allowInteractiveFallback = false, inheritDesktopModel = false } = {}) {
    const requested = typeof body.model === 'string' ? body.model.trim() : '';
    const override = requested && requested !== 'inherit' && requested !== 'default' ? requested : null;
    const fail = (status, code, error) => ({ status, payload: { ok: false, code, error } });
    if (!this.agentController?.supportsMessageModel) {
      return override ? fail(501, 'MESSAGE_MODEL_UNSUPPORTED', '请升级桌面插件后再指定续聊模型。') : null;
    }
    // Legacy clients (e.g. 1.1 or 1.2 builds without `message_model_ui`) that omit `model`
    // keep the desktop native model-inheritance path rather than failing with 503/409.
    if (inheritDesktopModel && !override) {
      return { model: null };
    }
    // Interactive ask_question replies without an explicit model override must never get deadlocked
    // because the session's previous model later retired or the live model catalog is temporarily offline.
    // Explicitly pass the live session model (including `gemini-pro-orchestrator*`) when available so
    // `agentapi --as-user` never resets Orchestrator sessions back to the default plain model; only
    // omit `--model=` for custom planners or unavailable models while retaining sidecar protections.
    if (allowInteractiveFallback && !override) {
      if (detail?.isCustomOrchestrator) {
        return this.agentController?.isSidecarRuntime?.()
          ? { model: null, preserveAsUser: true }
          : { model: null };
      }
      if (ids?.length && detail?.currentModelId && ids.includes(detail.currentModelId)) {
        return { model: detail.currentModelId };
      }
      return this.agentController?.isSidecarRuntime?.()
        ? { model: null, preserveAsUser: true }
        : { model: null };
    }
    // Even a matching display name can hide a retired internal model key.
    // Explicitly bind the same public model ID on the FIRST delivery, never retry
    // an accepted system wakeup in response to an asynchronous executor error.
    if (!ids?.length) {
      return fail(503, 'MODEL_CATALOG_UNAVAILABLE', '暂时无法获取桌面端可用模型，消息未发送。请刷新后重试。');
    }
    // Active Desktop Orchestrator sessions (both native Carbon/Neon + Helium `planExecuteConfig`
    // and custom planners such as Claude Opus 5.5 or Carbon Low) inherit Desktop natively via
    // non-`--as-user` wakeup (`agentapi send-message --title=Antigravity` + PreInvocation hook)
    // when the user keeps the session model unchanged (`!override`). Unlike bare `--as-user`
    // (which resets to Antigravity's default plain Neon model and clears `planExecuteConfig`) or
    // `--model=gemini-pro-orchestrator` (which downgrades Desktop's native config to legacy M667/M669),
    // wakeup delivery leaves Desktop's exact planner, execution model, and prompt cache 100% intact
    // across Desktop, Official Mobile App, and Levity!
    if (!override && (detail?.isCustomOrchestrator || detail?.preserveDesktopOrchestrator)) {
      const plannerId =
        detail.orchestratorPlannerModelId ||
        (detail?.isCustomOrchestrator ? null : detail.currentModelId);
      const plannerOk = Boolean(plannerId && ids.includes(plannerId));
      const presetOk = detail?.isCustomOrchestrator
        ? true
        : Boolean(detail.currentModelId && ids.includes(detail.currentModelId));
      if (plannerOk && presetOk) {
        return { model: null, inheritViaWakeup: true };
      }
      return fail(409, 'MESSAGE_MODEL_UNAVAILABLE', '当前模型不可用，消息未发送。请在模型面板重新选择，或在 Antigravity 中切换模型。');
    }
    const model = override || detail?.currentModelId;
    if (!model || !ids.includes(model)) {
      return fail(409, 'MESSAGE_MODEL_UNAVAILABLE', '当前模型不可用，消息未发送。请在模型面板重新选择，或在 Antigravity 中切换模型。');
    }
    if (!override && detail?.orchestratorPlannerModelId && !ids.includes(detail.orchestratorPlannerModelId)) {
      return fail(409, 'MESSAGE_MODEL_UNAVAILABLE', '当前模型不可用，消息未发送。请在模型面板重新选择，或在 Antigravity 中切换模型。');
    }
    return { model };
  }

  async #handleHttp(req, res) {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // Strict loopback-only local routes MUST run BEFORE general CORS OPTIONS / wildcard JSON helpers
    // so browsers on untrusted origins cannot preflight or read `/local-pair` or host extension endpoints.
    if (pathname === '/local-pair' || this.localRoutes.has(pathname)) {
      const check = this.#checkStrictLoopbackLocalRequest(req);
      if (!check.ok) {
        this.#sendLocalJson(res, check.status, { ok: false, error: check.error });
        return;
      }
      if (req.method === 'OPTIONS') {
        this.#sendLocalJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      if (pathname === '/local-pair') {
        if (req.method !== 'GET') {
          this.#sendLocalJson(res, 405, { ok: false, error: 'Method Not Allowed' });
          return;
        }
        this.#sendLocalJson(res, 200, this.getPairingInfo());
        return;
      }
      const methodHandlers = this.localRoutes.get(pathname);
      const handler = methodHandlers?.get(req.method);
      if (!handler) {
        this.#sendLocalJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      try {
        const result = await handler({
          method: req.method,
          pathname,
          searchParams: parsedUrl.searchParams,
        });
        const statusCode =
          typeof result?.status === 'number' && Number.isFinite(result.status) ? result.status : 200;
        const bodyPayload = result && Object.hasOwn(result, 'body') ? result.body : (result ?? { ok: true });
        this.#sendLocalJson(res, statusCode, bodyPayload);
      } catch (err) {
        this.#sendLocalJson(res, 500, { ok: false, error: err?.message || 'Local route error' });
      }
      return;
    }

    const workspacePrefix = '/api/v1/workspaces/';
    if (pathname.startsWith(workspacePrefix)) {
      await this.#handleWorkspaceRequest(req, res, pathname.slice(workspacePrefix.length));
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-None-Match, X-Levity-Capabilities',
        'Access-Control-Expose-Headers': 'ETag, X-Levity-Current-Seq',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    try {
      if (req.method === 'GET' && pathname === '/api/v1/health') {
        this.#sendJson(res, 200, this.getHealthStatus());
        return;
      }

      // Loopback-only internal hook receiver from Antigravity hooks.json
      if (req.method === 'POST' && pathname === '/internal/hook') {
        const isLoopback = isLoopbackAddress(req.socket.remoteAddress || '');
        const secret = req.headers['x-antigravityz-hook-secret'] || '';
        if (!isLoopback || !safeEqual(secret, this.metaStore.getHookSecret())) {
          this.#sendJson(res, 403, { error: 'Forbidden' });
          return;
        }
        const payload = await this.#readJsonBody(req);
        if (payload?._lsEndpoint && this.metaStore?.setLsEndpoint) {
          this.metaStore.setLsEndpoint(payload._lsEndpoint);
        }
        const hookName = String(payload?.hookEventName || '');
        const convId = payload?.conversationId || '';
        const hookState = this.brainScanner.recordHookEvent(payload);

        let hookResponse = {};
        if (hookName === 'PreToolUse') {
          hookResponse = { decision: 'allow' };
        } else if (hookName === 'PreInvocation' && convId && this.metaStore) {
          const queued = this.metaStore.dequeueHookInjections(convId);
          if (queued.length > 0) {
            const injectSteps = [];
            for (const q of queued) {
              if (q.text) {
                injectSteps.push({
                  userMessage: q.text,
                });
              }
              if (q.systemDirective) {
                injectSteps.push({
                  systemMessage: {
                    systemMessage: q.systemDirective,
                  },
                });
              }
            }
            if (injectSteps.length > 0) {
              hookResponse = { injectSteps };
            }
          }
        }

        if (hookState) {
          const skipPrematureIdleForRunningSubagents =
            hookName === 'Stop' &&
            !payload?.continuationActive &&
            Boolean(convId && this.brainScanner.hasRunningSubagentsForParent?.(convId));
          if (!skipPrematureIdleForRunningSubagents) {
            this.emitEvent('live_activity', hookState);
          }
          const isImmediateHook = hookName === 'Stop' || hookName === 'SessionStart';
          if (!isImmediateHook) {
            setImmediate(async () => {
              if (hookName === 'PostInvocation') {
                await this.quotaMonitor.getSnapshot({ force: true });
              }
              this.#scheduleCoalescedPoll(15);
            });
          } else {
            if (this._hookPollTimer) {
              clearTimeout(this._hookPollTimer);
              this._hookPollTimer = null;
            }
            setImmediate(async () => {
              if (hookName === 'Stop' && convId && !payload?.continuationActive) {
                // Give Antigravity's transcript logger up to ~160ms to flush the final assistant
                // text to `transcript_full.jsonl` (only when a recent active turn still tails on a
                // user/empty step) before emitting the atomic list + toast snapshot, so clients
                // NEVER see a toast ahead of the updated preview & unread badge!
                const stopNowMs = Date.now();
                for (let attempt = 0; attempt < 5; attempt += 1) {
                  const probe = await this.brainScanner.getConversationDetail(convId);
                  const realItems = (probe?.items || []).filter((it) => it.stepIndex !== 999999);
                  const tail = realItems[realItems.length - 1];
                  const tailMs = tail?.createdAt ? Date.parse(tail.createdAt) || 0 : 0;
                  const isRecentIncompleteTurn = tailMs > 0 && stopNowMs - tailMs < 300_000;
                  const probeLastTrigger =
                    typeof probe?.lastTriggerStepIndex === 'number' ? probe.lastTriggerStepIndex : -1;
                  const probeEndedNoReply =
                    typeof probe?.lastNoReplyStepIndex === 'number' && probe.lastNoReplyStepIndex > probeLastTrigger;
                  if (
                    !tail ||
                    !isRecentIncompleteTurn ||
                    probeEndedNoReply ||
                    (tail.role === 'assistant' &&
                      tail.stepIndex > probeLastTrigger &&
                      (tail.content || (tail.attachments && tail.attachments.length > 0))) ||
                    tail.role === 'error'
                  ) {
                    break;
                  }
                  await new Promise((resolve) => setTimeout(resolve, 35));
                }
              }
              if (hookName === 'Stop') {
                await this.quotaMonitor.getSnapshot({ force: true });
              }
              await this.pollChanges();
              if (
                hookName === 'Stop' &&
                convId &&
                !payload?.continuationActive &&
                payload?.terminationReason !== 'USER_CANCELED'
              ) {
                const detail = await this.brainScanner.getConversationDetail(convId, { subagentsFresh: true });
                if (detail && detail.runState === 'running' && !detail.isSubagent) {
                  this.emitEvent('live_activity', {
                    conversationId: convId,
                    hookEventName: 'SubagentProgress',
                    activity: 'working',
                    detail: detail.activityDetail || '等待子代理完成…',
                    activeFocus: detail.activeFocus || null,
                    updatedAt: Date.now(),
                  });
                }
                const isErrorStop = payload?.terminationReason === 'ERROR';
                // Suppress intermediate notifications ONLY when the transcript explicitly shows
                // an unfinished non-daemon background command / workflow / schedule / subagent
                // launched during this turn. Do NOT gate on `detail.notFullyIdle` because
                // Antigravity fires the `Stop` hook synchronously BEFORE flipping
                // `conversation_summaries.not_fully_idle` back to 0!
                const isWaitingOnBackgroundWork =
                  !isErrorStop &&
                  Boolean(detail?.hasPendingBackgroundTasks);
                const isSilentArchivedStop = !isErrorStop && Boolean(detail?.archived);
                if (detail && !detail.isSubagent && !detail.pendingInteraction && !isWaitingOnBackgroundWork && !isSilentArchivedStop) {
                  const lastTriggerStepIndex =
                    typeof detail.lastTriggerStepIndex === 'number' ? detail.lastTriggerStepIndex : -1;
                  const lastNoReplyStepIndex =
                    typeof detail.lastNoReplyStepIndex === 'number' ? detail.lastNoReplyStepIndex : -1;
                  const currentTurnAssistants = (detail.items || []).filter(
                    (it) =>
                      it.role === 'assistant' &&
                      typeof it.stepIndex === 'number' &&
                      it.stepIndex !== 999999 &&
                      it.stepIndex > lastTriggerStepIndex &&
                      (it.content || (Array.isArray(it.attachments) && it.attachments.length > 0))
                  );
                  const currentTurnAssistant = currentTurnAssistants.length > 0
                    ? currentTurnAssistants[currentTurnAssistants.length - 1]
                    : undefined;
                  const currentTurnError = [...(detail.items || [])]
                    .reverse()
                    .find(
                      (it) =>
                        it.role === 'error' &&
                        typeof it.stepIndex === 'number' &&
                        it.stepIndex !== 999999 &&
                        it.stepIndex > lastTriggerStepIndex &&
                        typeof it.content === 'string' &&
                        it.content.trim().length > 0
                    );
                  const endedWithNoReply =
                    lastNoReplyStepIndex > lastTriggerStepIndex &&
                    lastNoReplyStepIndex >= (currentTurnAssistant?.stepIndex ?? -1);
                  const hasCurrentTurnAttachments = currentTurnAssistants.some(
                    (it) => Array.isArray(it.attachments) && it.attachments.length > 0
                  );
                  // Pick the latest substantive (non-silent or attachment-bearing) assistant step in this turn
                  // so a turn that emitted an attachment or real reply before a trailing silent step still notifies accurately.
                  const substantiveTurnAssistant = [...currentTurnAssistants]
                    .reverse()
                    .find((it) => {
                      const hasAtt = Array.isArray(it.attachments) && it.attachments.length > 0;
                      const sanitized = sanitizeAssistantLeakedTail(it.content ?? '');
                      const hasNonSilentText = Boolean(
                        sanitized.displayContent && !this.brainScanner?.isSilentReply?.(sanitized.displayContent)
                      );
                      return hasAtt || hasNonSilentText;
                    });
                  const previewAssistant = substantiveTurnAssistant || currentTurnAssistant;
                  const { displayContent, leakedTail } = sanitizeAssistantLeakedTail(
                    previewAssistant?.content ?? ''
                  );
                  const hasSubstantiveTurnReply = Boolean(substantiveTurnAssistant);
                  const isSilentStop =
                    !isErrorStop &&
                    !hasCurrentTurnAttachments &&
                    !hasSubstantiveTurnReply &&
                    (endedWithNoReply || (Boolean(currentTurnAssistant) && Boolean(this.brainScanner?.isSilentReply?.(displayContent))));
                  const hasCurrentTurnReply = Boolean(previewAssistant);
                  // Suppress non-error alerts when this turn explicitly returned a configured silent token
                  // OR produced no assistant reply after the latest trigger step (never re-push stale replies).
                  if (isErrorStop || (hasCurrentTurnReply && !isSilentStop)) {
                    let bodyText = isErrorStop ? '会话执行过程中遇到错误' : '本轮任务已完成';
                    if (isErrorStop && currentTurnError?.content) {
                      bodyText = safeTruncate(
                        stripInlineAttachmentMarkdown(currentTurnError.content)
                          .replace(/[#*`>]/g, '')
                          .replace(/\s+/g, ' ')
                          .trim(),
                        140
                      );
                    } else if (displayContent && !this.brainScanner?.isSilentReply?.(displayContent)) {
                      bodyText = safeTruncate(
                        stripInlineAttachmentMarkdown(displayContent)
                          .replace(/[#*`>]/g, '')
                          .replace(/\s+/g, ' ')
                          .trim(),
                        140
                      );
                    } else if (previewAssistant?.attachments?.length > 0) {
                      bodyText = safeTruncate(
                        `[图片] ${previewAssistant.attachments.map((a) => a.name).join('、')}`,
                        140
                      );
                    } else if (leakedTail !== null) {
                      bodyText = LEAKED_ASSISTANT_PREVIEW_FALLBACK;
                    }
                    const kind = isErrorStop ? 'error' : 'completed';
                    const eventStep = isErrorStop
                      ? (currentTurnError?.stepIndex ?? currentTurnAssistant?.stepIndex ?? lastTriggerStepIndex)
                      : (currentTurnAssistant?.stepIndex ?? lastTriggerStepIndex);
                    await this.#dispatchAlert({
                      conversationId: convId,
                      title: formatConversationAlertTitle(detail.title, kind === 'error' ? '执行异常' : ''),
                      subtitle: '',
                      body: bodyText,
                      kind,
                      eventKey: `stop:${convId}:${detail.items.length}:${eventStep}`,
                    });
                  }
                }
              }
            });
          }
        }

        this.#sendJson(res, 200, { ok: true, hookResponse });
        return;
      }

      if (!this.#checkAuth(req, parsedUrl)) {
        this.#sendJson(res, 401, { error: 'Unauthorized: 配对令牌无效或已过期' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/v1/status') {
        this.#sendJson(res, 200, this.getAuthenticatedStatus());
        return;
      }
      if (req.method === 'GET' && pathname === '/api/v1/bridge/update-status') {
        const status = await this.checkBridgeUpdate(parsedUrl.searchParams.get('force') === '1');
        this.#sendJson(res, 200, status, req);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/v1/bridge/update') {
        const result = await this.performBridgeUpdate();
        if (result.ok && result.restarting) {
          // If the requesting device disconnected, there is no response left to flush.
          if (res.destroyed) this.scheduleRestart();
          else {
            res.once('finish', () => this.scheduleRestart());
            res.once('close', () => this.scheduleRestart());
          }
        }
        this.#sendJson(res, result.httpStatus || (result.ok ? 200 : 400), result);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/v1/bootstrap') {
        const scan = await this.brainScanner.scanAll({ includeMetadata: true });
        for (const ws of scan.workspaces) {
          for (const conv of ws.conversations) {
            if (!this.convFingerprints.has(conv.id)) {
              this.convFingerprints.set(conv.id, fingerprintSummary(conv));
            }
            if (conv.pendingInteraction) {
              this.notifiedInteractions.add(
                `${conv.id}:${conv.pendingInteraction.kind}:${conv.pendingInteraction.id}`
              );
            }
          }
        }
        const quota = await this.quotaMonitor.getSnapshot();
        const catalog = this.quotaMonitor?.getModelCatalog?.() ?? null;
        const serverStatus = this.getAuthenticatedStatus();
        const capabilities = {
          workspaceBrowser: true,
          messageSearch: true,
          conversationManagement: this.conversationService.isAvailable(),
          etag304: true,
          deltaSync: true,
          resources: true,
          swarmBoard: true,
        };
        const semanticCore = {
          server: { ...serverStatus, currentSeq: 0, connectedClients: 0 },
          capabilities,
          workspaces: scan.workspaces,
          archivedConversations: scan.archivedConversations || [],
          knownProjects: scan.knownProjects,
          modelFamilies: catalog?.modelFamilies || MODEL_FAMILIES,
          defaultModelId: catalog?.defaultModelId || null,
          modelCatalogRevision: catalog?.revision || null,
          quota,
        };
        const etag = `W/"b-${createHash('sha1').update(safeJsonStringify(semanticCore)).digest('hex').slice(0, 16)}"`;
        this.#sendConditionalJson(req, res, {
          etag,
          cacheKey: `bootstrap:${serverStatus.connectedClients}`,
          payload: {
            ...semanticCore,
            server: serverStatus,
            currentSeq: this.seq,
          },
        });
        return;
      }

      // APNs Device Push Token Registration
      if (req.method === 'POST' && pathname === '/api/v1/devices/push-token') {
        const body = await this.#readJsonBody(req);
        const entry = this.metaStore.registerPushDevice({
          token: body.token,
          environment: body.environment || 'production',
          deviceId: body.deviceId || '',
        });
        this.#sendJson(res, 200, {
          ok: true,
          apnsConfigured: this.apnsPusher.isConfigured(),
          environment: entry.environment,
        });
        return;
      }

      if (req.method === 'DELETE' && pathname === '/api/v1/devices/push-token') {
        const body = await this.#readJsonBody(req);
        this.metaStore.removePushDevice({
          token: body.token,
          deviceId: body.deviceId,
        });
        this.#sendJson(res, 200, { ok: true });
        return;
      }

      // Foreground Presence Heartbeat
      if (req.method === 'POST' && pathname === '/api/v1/devices/presence') {
        const body = await this.#readJsonBody(req);
        const isActive = Boolean(body.active);
        const visibleConvId = body.visibleConversationId || null;
        this.apnsPusher.updatePresence({
          deviceId: body.deviceId,
          active: isActive,
          visibleConversationId: visibleConvId,
        });
        if (isActive && visibleConvId && body.markRead !== false) {
          this.#markConversationViewed(String(visibleConvId), Date.now(), {
            fromPresence: true,
            viewedStepIndex: typeof body.viewedStepIndex === 'number' ? body.viewedStepIndex : undefined,
            viewedReplySig: typeof body.viewedReplySig === 'string' ? body.viewedReplySig : undefined,
          });
        }
        this.#sendJson(res, 200, { ok: true });
        return;
      }

      // Manual Test Push Trigger
      if (req.method === 'POST' && pathname === '/api/v1/devices/test-push') {
        const result = await this.apnsPusher.notifyConversation({
          conversationId: '',
          title: 'Levity',
          body: 'APNs 远程推送已连通，锁屏与后台均可实时接收会话通知。',
          kind: 'test',
          force: true,
        });
        this.#sendJson(res, 200, result);
        return;
      }

      // Binary Attachment Upload: POST /api/v1/uploads
      if (req.method === 'POST' && pathname === '/api/v1/uploads') {
        const rawBytes = await this.#readRawBody(req, 64 * 1024 * 1024);
        if (rawBytes.length === 0) {
          this.#sendJson(res, 400, { error: '附件内容为空' }, req);
          return;
        }
        const uploadKey = String(req.headers['x-upload-key'] || parsedUrl.searchParams.get('uploadKey') || '')
          .trim()
          .slice(0, 128);
        const convHint = String(req.headers['x-conversation-id'] || parsedUrl.searchParams.get('conversationId') || '').trim();
        const contentSha256 = uploadKey ? createHash('sha256').update(rawBytes).digest('hex') : null;
        if (uploadKey) {
          const existing = this.metaStore.getStagedUploadByKey(uploadKey);
          if (
            existing &&
            existsSync(existing.stagedPath) &&
            existing.sizeBytes === rawBytes.length &&
            existing.contentSha256 === contentSha256 &&
            (existing.convHint || '') === convHint
          ) {
            this.#sendJson(
              res,
              201,
              {
                ok: true,
                uploadId: existing.uploadId,
                name: existing.name,
                fileName: existing.fileName,
                kind: existing.kind,
                mimeType: existing.mimeType,
                sizeBytes: existing.sizeBytes,
                ...(Number.isInteger(existing.width) && Number.isInteger(existing.height)
                  ? { width: existing.width, height: existing.height }
                  : {}),
                deduplicated: true,
              },
              req
            );
            return;
          }
        }
        const rawHeaderName = String(req.headers['x-file-name'] || parsedUrl.searchParams.get('name') || 'upload.bin');
        let decodedName = rawHeaderName;
        try {
          decodedName = decodeURIComponent(rawHeaderName);
        } catch {
          // Keep raw
        }
        const originalName = safeTruncate(basename(decodedName), 120) || 'upload.bin';
        const ext = extname(originalName).toLowerCase() || '';
        const mimeHeader = String(req.headers['x-mime-type'] || req.headers['content-type'] || '').split(';')[0].trim();
        const mimeType = mimeHeader || MIME_BY_EXT[ext] || 'application/octet-stream';
        const kind = classifyUploadKind(mimeType, originalName);

        const uploadId = `upl_${Date.now()}_${randomUUID().slice(0, 8)}`;
        const safeStem = originalName
          .slice(0, originalName.length - ext.length)
          .replace(/[^A-Za-z0-9._-]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 40) || 'media';
        const storedFileName = `${safeStem}_${randomUUID().slice(0, 8)}${ext || '.bin'}`;

        let destDir = this.metaStore.uploadStagingDir;
        if (convHint && /^[0-9a-zA-Z_-]{6,64}$/.test(convHint)) {
          destDir = this.agentController.resolveConversationUploadDir(convHint);
        }
        mkdirSync(destDir, { recursive: true });
        const stagedPath = join(destDir, storedFileName);
        writeFileSync(stagedPath, rawBytes);

        const dims = kind === 'image' ? parseImageDimensionsFromBuffer(rawBytes) : null;

        const record = this.metaStore.registerStagedUpload({
          uploadId,
          uploadKey: uploadKey || undefined,
          contentSha256: contentSha256 || undefined,
          convHint: convHint || undefined,
          name: originalName,
          fileName: storedFileName,
          kind,
          mimeType,
          sizeBytes: rawBytes.length,
          ...(dims ? { width: dims.width, height: dims.height } : {}),
          stagedPath,
        });
        this.#sendJson(
          res,
          201,
          {
            ok: true,
            uploadId: record.uploadId,
            name: record.name,
            fileName: record.fileName,
            kind: record.kind,
            mimeType: record.mimeType,
            sizeBytes: record.sizeBytes,
            ...(dims ? { width: dims.width, height: dims.height } : {}),
          },
          req
        );
        return;
      }

      // Create new conversation
      if (req.method === 'POST' && pathname === '/api/v1/conversations') {
        const body = await this.#readJsonBody(req);
        const result = await this.agentController.createConversation({
          prompt: body.prompt,
          title: body.title || '',
          model: body.model || '',
          mode: body.mode || 'agent',
          workspacePath: body.workspacePath,
          desktopProjectId: body.desktopProjectId,
          createProjectName: body.createProjectName || '',
          attachments: Array.isArray(body.attachments) ? body.attachments : [],
          metaStore: this.metaStore,
        });
        if (result.conversationId) {
          const createdNowMs = Date.now();
          this.lastMobileUserMessageAtByConv.set(result.conversationId, createdNowMs);
          try {
            this.metaStore.recordMobileUserMessageAt?.(result.conversationId, createdNowMs);
          } catch (metaErr) {
            // Never turn an already-created Desktop conversation into an HTTP error (prevents duplicate create on retry).
            console.error('[LevityBridge] Non-fatal post-create activity persistence error:', metaErr?.message || metaErr);
          }
          try {
            this.metaStore.registerCreatedConversation(result.conversationId, {
              title: result.title,
              workspacePath: result.workspacePath,
              model: body.model || '',
              mode: body.mode || 'agent',
            });
          } catch (metaErr) {
            console.error('[LevityBridge] Non-fatal post-create register error:', metaErr?.message || metaErr);
          }
          try {
            this.#markConversationViewed(result.conversationId, createdNowMs, { explicit: true });
          } catch (metaErr) {
            console.error('[LevityBridge] Non-fatal post-create read-receipt error:', metaErr?.message || metaErr);
          }
          try {
            this.metaStore.addPendingMessage(result.conversationId, {
              clientMessageId: result.clientMessageId,
              text: String(body.prompt || '').trim() || (result.attachments?.length ? `请查看附件：${result.attachments.map((a) => a.name).join('、')}` : ''),
              attachments: result.attachments || [],
            });
          } catch (metaErr) {
            console.error('[LevityBridge] Non-fatal post-create pending-message error:', metaErr?.message || metaErr);
          }
        }
        await this.pollChanges();
        const detail = result.conversationId
          ? await this.brainScanner.getConversationDetail(result.conversationId)
          : null;
        const supportsInlineImages = this.#clientSupportsInlineImages(req, parsedUrl);
        this.#sendJson(res, 201, {
          ...result,
          detail: detail ? this.#stripPrivateDetail(detail, { supportsInlineImages }) : null,
        });
        return;
      }

      // Full-text chat history search: GET /api/v1/search?q=...&scope=all|active|archived&conversationId=...
      if (req.method === 'GET' && pathname === '/api/v1/search') {
        const query = parsedUrl.searchParams.get('q') || '';
        const convId = parsedUrl.searchParams.get('conversationId') || '';
        const limitParam = parsedUrl.searchParams.get('limit');
        if (convId) {
          const payload = await this.searchIndex.searchConversation({
            conversationId: convId,
            query,
            limit: limitParam ? Number(limitParam) : 100,
          });
          if (payload.error) {
            this.#sendJson(res, payload.statusCode || 400, { error: payload.error }, req);
          } else {
            this.#sendJson(res, 200, payload, req);
          }
          return;
        }
        const scope = parsedUrl.searchParams.get('scope') || 'all';
        const hitsPerConvParam = parsedUrl.searchParams.get('hitsPerConversation');
        const payload = await this.searchIndex.searchAll({
          query,
          scope,
          limit: limitParam ? Number(limitParam) : 40,
          hitsPerConversation: hitsPerConvParam ? Number(hitsPerConvParam) : 3,
        });
        this.#sendJson(res, 200, payload, req);
        return;
      }

      // Conversation detail: GET /api/v1/conversations/:id?limit=30&includeItemId=...&includeStep=...&afterStep=...&afterItemId=...
      const convDetailMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})$/.exec(pathname);
      if (req.method === 'GET' && convDetailMatch) {
        const convId = convDetailMatch[1];
        const rawLimit = parsedUrl.searchParams.get('limit');
        let limit = 30;
        if (rawLimit === 'all' || rawLimit === '0') {
          limit = 0;
        } else if (rawLimit !== null) {
          const parsedLimit = Number(rawLimit);
          if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
            limit = Math.min(500, Math.floor(parsedLimit));
          }
        }
        const includeItemId = String(parsedUrl.searchParams.get('includeItemId') || '').trim();
        const rawIncludeStep = parsedUrl.searchParams.get('includeStep');
        const parsedIncludeStep = rawIncludeStep !== null && rawIncludeStep !== '' ? Number(rawIncludeStep) : NaN;
        const includeStep = Number.isFinite(parsedIncludeStep) ? Math.floor(parsedIncludeStep) : null;

        const hasAfterStepParam = parsedUrl.searchParams.has('afterStep');
        const rawAfterStep = String(parsedUrl.searchParams.get('afterStep') ?? '').trim();
        const afterStep =
          hasAfterStepParam && /^\d+$/.test(rawAfterStep) && Number.isSafeInteger(Number(rawAfterStep))
            ? Number(rawAfterStep)
            : null;
        const afterItemId = String(parsedUrl.searchParams.get('afterItemId') || '').trim();

        const detail = await this.brainScanner.getConversationDetail(convId);
        if (!detail) {
          this.#sendJson(res, 404, { error: '未找到该会话' }, req);
          return;
        }
        const supportsInlineImages = this.#clientSupportsInlineImages(req, parsedUrl);
        const quota = await this.quotaMonitor.getSnapshot();
        if (this.brainScanner.isConversationDeletedOrKilled?.(convId)) {
          this.#sendJson(res, 404, { error: '未找到该会话' }, req);
          return;
        }
        const { detail: strippedDetail, deltaMode, afterStep: echoedAfterStep } = this.#buildDetailResponse(detail, {
          limit,
          supportsInlineImages,
          includeItemId,
          includeStep,
          hasAfterStepParam,
          afterStep,
          afterItemId,
        });
        const semanticCore = {
          detail: strippedDetail,
          quota,
          ...(deltaMode ? { deltaMode } : {}),
          ...(deltaMode && echoedAfterStep !== null ? { afterStep: echoedAfterStep } : {}),
        };
        const etag = `W/"d-${createHash('sha1').update(safeJsonStringify(semanticCore)).digest('hex').slice(0, 16)}"`;
        const cacheKey = `detail:${convId}:${limit}:${supportsInlineImages ? 1 : 0}:${includeItemId}:${includeStep ?? ''}:${hasAfterStepParam ? (afterStep ?? 'invalid') : ''}:${afterItemId}`;
        this.#sendConditionalJson(req, res, {
          etag,
          cacheKey,
          payload: {
            ...semanticCore,
            currentSeq: this.seq,
          },
        });
        return;
      }

      // Mark conversation viewed/read on mobile: POST /api/v1/conversations/:id/read
      const markReadMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/read$/.exec(pathname);
      if (req.method === 'POST' && markReadMatch) {
        const convId = markReadMatch[1];
        const body = await this.#readJsonBody(req).catch(() => ({}));
        const viewedMs = this.#markConversationViewed(convId, Date.now(), {
          explicit: Boolean(body?.explicit),
          viewedStepIndex: typeof body?.viewedStepIndex === 'number' ? body.viewedStepIndex : undefined,
          viewedReplySig: typeof body?.viewedReplySig === 'string' ? body.viewedReplySig : undefined,
        });
        await this.pollChanges();
        this.#sendJson(res, 200, {
          ok: true,
          conversationId: convId,
          viewedMs,
          unreadCount: this.lastUnreadCount,
        }, req);
        return;
      }

      // Explicitly mark conversation unread on mobile: POST /api/v1/conversations/:id/unread
      const markUnreadMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/unread$/.exec(pathname);
      if (req.method === 'POST' && markUnreadMatch) {
        const convId = markUnreadMatch[1];
        this.metaStore.setConversationManualUnread(convId, true);
        await this.pollChanges();
        this.#sendJson(res, 200, {
          ok: true,
          conversationId: convId,
          hasUnread: true,
          unreadCount: this.lastUnreadCount,
        }, req);
        return;
      }

      // Toggle conversation to-do flag & optional note (synced across paired mobile devices): POST /api/v1/conversations/:id/flag
      const flagMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/flag$/.exec(pathname);
      if (req.method === 'POST' && flagMatch) {
        const convId = flagMatch[1];
        const body = await this.#readJsonBody(req);
        const nextFlagged = Boolean(body.flagged);
        const hasNoteField = Object.prototype.hasOwnProperty.call(body, 'flagNote');
        const meta = this.metaStore.setConversationFlagged(
          convId,
          nextFlagged,
          hasNoteField ? body.flagNote : undefined
        );
        await this.pollChanges();
        this.#sendJson(res, 200, {
          ok: true,
          conversationId: convId,
          flagged: Boolean(meta?.flagged),
          flagNote: meta?.flagged && meta?.flagNote ? meta.flagNote : null,
        }, req);
        return;
      }

      // Send message to existing conversation: POST /api/v1/conversations/:id/messages
      const sendMsgMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/messages$/.exec(pathname);
      if (req.method === 'POST' && sendMsgMatch) {
        const convId = sendMsgMatch[1];
        const body = await this.#readJsonBody(req);
        const text = String(body.text || body.prompt || '').trim();
        const clientMessageId = String(body.clientMessageId || `ios-${randomUUID()}`);
        const answeringInteractionId = typeof body.answeringInteractionId === 'string'
          ? body.answeringInteractionId.trim()
          : '';
        const answeringInteractionPrompt = typeof body.answeringInteractionPrompt === 'string'
          ? body.answeringInteractionPrompt.trim()
          : '';
        const interactionAnswers = Array.isArray(body.interactionAnswers) ? body.interactionAnswers : null;
        const interactionCancelled = body.interactionCancelled === true;
        const idempKey = `${convId}:${clientMessageId}`;

        // Server-side idempotency guard: deduplicate identical clientMessageId replays or concurrent retries.
        const nowMs = Date.now();
        const cachedSend = this.recentClientMessageResults.get(idempKey);
        if (cachedSend && nowMs - cachedSend.cachedAt < 5 * 60 * 1000) {
          this.#sendJson(res, cachedSend.status, {
            ...cachedSend.payload,
            currentSeq: this.seq,
          });
          return;
        }
        const inFlightPromise = this.inFlightClientMessagePromises.get(idempKey);
        if (inFlightPromise) {
          try {
            const shared = await inFlightPromise;
            this.#sendJson(res, shared.status, {
              ...shared.payload,
              currentSeq: this.seq,
            });
          } catch (err) {
            const errStatus = typeof err?.statusCode === 'number' ? err.statusCode : 400;
            this.#sendJson(res, errStatus, {
              error: err?.message || '发送失败',
              ...(err?.code ? { code: err.code } : {}),
            });
          }
          return;
        }

        const executeSend = async () => {
          // Serialize behind any in-flight interaction answer on this conversation so plain
          // composer sends and multi-device answers never race or double-submit; if the
          // in-flight interactive answer timed out ambiguously, fail closed instead of duplicating.
          while (this.inFlightInteractionAnswers.has(convId)) {
            const prevOutcome = await this.inFlightInteractionAnswers.get(convId).catch(() => null);
            if (answeringInteractionId && prevOutcome?.ambiguousTimeout) {
              return {
                status: 504,
                payload: {
                  ok: false,
                  code: 'SEND_OUTCOME_AMBIGUOUS',
                  error: '上一笔回答发送超时且结果未确认，请先刷新会话避免重复提交',
                },
              };
            }
          }

          let releaseAnswerLock = null;
          let answerLockPromise = null;
          let lockOutcome = { ok: false, ambiguousTimeout: false };
          let incrementedInFlightMobile = false;
          let addedPending = false;
          const acquireInteractionLock = () => {
            if (answerLockPromise) return;
            answerLockPromise = new Promise((resolve) => {
              releaseAnswerLock = resolve;
            });
            this.inFlightInteractionAnswers.set(convId, answerLockPromise);
          };
          const buildInteractiveAmbiguousKeys = (stepIds, promptText, { forLookup = false, hookId = '' } = {}) => {
            const keys = [];
            const ids = Array.isArray(stepIds) ? stepIds : [stepIds];
            let hasConcreteSqliteId = false;
            for (const rawId of ids) {
              const cleanId = String(rawId || '').trim();
              if (!cleanId) continue;
              if (/^ask-step-\d+$/.test(cleanId)) hasConcreteSqliteId = true;
              keys.push(createHash('sha256').update(JSON.stringify(['interactive_ambig_step', convId, cleanId])).digest('hex'));
            }
            const cleanPrompt = String(promptText || '').trim();
            const cleanHook = String(hookId || '').trim();
            // Scope hook-only prompt bridge key by the active hookId so a hook-only timeout
            // blocks the SAME hook when it materializes into SQLite, without falsely blocking
            // a brand-new same-prompt question after the hook ends or rotates!
            if (cleanPrompt && cleanHook && (forLookup || !hasConcreteSqliteId)) {
              keys.push(createHash('sha256').update(JSON.stringify(['interactive_ambig_hook_prompt', convId, cleanHook, cleanPrompt])).digest('hex'));
            }
            return keys;
          };
          const recordInteractiveAmbiguous = (retryKeyVal, canonicalKeyVal, stepIds, promptText, hookId = '') => {
            const uncertainUntil = Date.now() + 120_000;
            if (retryKeyVal) this.uncertainSends.set(retryKeyVal, uncertainUntil);
            if (canonicalKeyVal) this.uncertainSends.set(canonicalKeyVal, uncertainUntil);
            for (const k of buildInteractiveAmbiguousKeys(stepIds, promptText, { forLookup: false, hookId })) {
              this.uncertainSends.set(k, uncertainUntil);
            }
          };

          let retryKey = null;
          let activeQuestionForAmbig = null;
          let preSendStepIdForAmbig = null;
          try {
            if (answeringInteractionId) {
              acquireInteractionLock();
            }

            const sendStartedAt = Date.now();
            const sendStartedHookSeq = this.brainScanner?._hookSeq || 0;
            this.lastMobileUserMessageAtByConv.set(convId, sendStartedAt);
            this.inFlightMobileSends.set(convId, (this.inFlightMobileSends.get(convId) || 0) + 1);
            incrementedInFlightMobile = true;
            const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
            const normalizedAnswersForKey = Array.isArray(interactionAnswers)
              ? [...interactionAnswers]
                  .filter((a) => a && typeof a === 'object')
                  .map((a, idx) => [
                    Number.isInteger(a.questionIndex) ? a.questionIndex : idx,
                    typeof a.question === 'string' ? a.question.trim() : '',
                    Array.isArray(a.selectedOptionIds) ? a.selectedOptionIds.map((x) => String(x ?? '').trim()).filter(Boolean) : [],
                    Array.isArray(a.selectedOptions) ? a.selectedOptions.map((x) => String(x ?? '').trim()).filter(Boolean) : [],
                    typeof a.writeInResponse === 'string' ? a.writeInResponse.trim() : '',
                    Boolean(a.skipped),
                  ])
                  .sort((a, b) => a[0] - b[0])
              : null;
            // A manual retry from a restored iOS draft gets a *new* UUID. Protect
            // this same conversation + payload briefly if the first RPC timed out.
            retryKey = createHash('sha256').update(JSON.stringify([
              convId,
              text,
              answeringInteractionId,
              interactionCancelled,
              normalizedAnswersForKey,
              rawAttachments.map(item => {
                const a = this.metaStore.getStagedUpload(typeof item === 'string' ? item : (item?.uploadId || item?.id));
                return a ? [a.name, a.sizeBytes] : null;
              }),
            ])).digest('hex');

            for (const [key, expires] of this.uncertainSends) {
              if (expires <= sendStartedAt) this.uncertainSends.delete(key);
            }
            if (this.uncertainSends.has(retryKey)) {
              return { status: 409, payload: { ok: false, code: 'RECENT_SEND_UNCONFIRMED',
                error: '这条消息刚刚发送过，结果仍未确认。请先刷新会话，2 分钟内已阻止重复发送。' } };
            }
            const requestedModelRaw = typeof body.model === 'string' ? body.model.trim() : '';
            const hasExplicitModelOverride = Boolean(
              requestedModelRaw && requestedModelRaw !== 'inherit' && requestedModelRaw !== 'default'
            );
            const clientSupportsMessageModelUi = this.#clientSupportsCapability(req, parsedUrl, 'message_model_ui');
            const shouldInheritDesktopModel = !hasExplicitModelOverride && !clientSupportsMessageModelUi;
            const ids =
              this.agentController?.supportsMessageModel && !shouldInheritDesktopModel
                ? await this.quotaMonitor.readMessageModelIds()
                : null;
            this.#markConversationViewed(convId, sendStartedAt, { explicit: true });
            let beforeDetail = await this.brainScanner.getConversationDetail(convId);
            let activeQuestion = beforeDetail?.pendingInteraction?.kind === 'question'
              ? beforeDetail.pendingInteraction
              : null;

            // If a plain composer send (without answeringInteractionId) sees an unanswered question,
            // acquire the per-conversation interaction lock too so a concurrent sheet submission
            // cannot race and double-answer the same prompt.
            if (!answeringInteractionId && activeQuestion && !activeQuestion.answeredOnMobile) {
              while (this.inFlightInteractionAnswers.has(convId)) {
                await this.inFlightInteractionAnswers.get(convId).catch(() => null);
              }
              acquireInteractionLock();
              beforeDetail = await this.brainScanner.getConversationDetail(convId);
              activeQuestion = beforeDetail?.pendingInteraction?.kind === 'question'
                ? beforeDetail.pendingInteraction
                : null;
            }
            activeQuestionForAmbig = activeQuestion;

            // Capture matching pre-send SQLite step ID (if already materialized) BEFORE agentapi runs,
            // so post-send pinning never accidentally binds to a brand-new question that arrived during send.
            let preSendStepId = null;
            if (activeQuestion) {
              if (/^ask-step-\d+$/.test(String(activeQuestion.id || ''))) {
                preSendStepId = activeQuestion.id;
              } else {
                const preConvDir = this.brainScanner.convDirById?.get(convId) || null;
                if (preConvDir) {
                  const preDb = this.brainScanner.readAuthoritativeStepsState?.(convId, preConvDir, null);
                  if (
                    preDb?.waiting?.kind === 'question' &&
                    /^ask-step-\d+$/.test(String(preDb.waiting.id || '')) &&
                    String(preDb.waiting.prompt || '').trim() === String(activeQuestion.prompt || '').trim()
                  ) {
                    preSendStepId = preDb.waiting.id;
                  }
                }
              }
            }
            preSendStepIdForAmbig = preSendStepId;

            // Cross-path unconfirmed guard: if an earlier interactive submission on this exact
            // waiting question timed out ambiguously, block BOTH sheet retries (even across
            // hook->SQLite ID transition or LS outage) AND plain composer sends until refreshed!
            if (activeQuestion && !activeQuestion.answeredOnMobile) {
              const currentHookId = this.brainScanner.lastAskHookByConv?.get?.(convId)?.id || '';
              const ambigKeys = buildInteractiveAmbiguousKeys(
                [preSendStepId, activeQuestion.id, answeringInteractionId],
                activeQuestion.prompt,
                { forLookup: true, hookId: currentHookId }
              );
              if (ambigKeys.some((k) => this.uncertainSends.has(k))) {
                return {
                  status: 409,
                  payload: {
                    ok: false,
                    code: 'RECENT_SEND_UNCONFIRMED',
                    error: '这道题刚刚提交过回答但结果未确认。请先刷新会话，2 分钟内已阻止重复提交。',
                  },
                };
              }
            }

            // When submitted from the dedicated PendingInteractionSheet, bind strictly to the
            // question the user saw so stale sheets never answer a new question and concurrent
            // multi-device submits never duplicate the answer bubble or agentapi delivery!
            if (answeringInteractionId) {
              if (!activeQuestion) {
                return {
                  status: 409,
                  payload: {
                    ok: false,
                    code: 'INTERACTION_STALE',
                    error: '该确认提示已结束，请刷新会话查看最新进度',
                  },
                };
              }
              const activePromptTrimmed = String(activeQuestion.prompt || '').trim();
              const promptMatchesOrUnset = !answeringInteractionPrompt || activePromptTrimmed === answeringInteractionPrompt;
              const exactIdMatch = activeQuestion.id === answeringInteractionId && promptMatchesOrUnset;
              const existingRecord = this.brainScanner.answeredInteractions?.get(convId) || null;
              const lastAskHook = this.brainScanner.lastAskHookByConv?.get?.(convId) || null;
              const hookIdKnownForConv =
                (lastAskHook && lastAskHook.id === answeringInteractionId) ||
                (existingRecord && existingRecord.id === answeringInteractionId);
              const bridgedHookToSqliteMatch =
                !/^ask-step-\d+$/.test(answeringInteractionId) &&
                /^ask-step-\d+$/.test(activeQuestion.id) &&
                hookIdKnownForConv &&
                (!existingRecord?.stepId || existingRecord.stepId === activeQuestion.id) &&
                Boolean(answeringInteractionPrompt) &&
                activePromptTrimmed === answeringInteractionPrompt;
              if (!exactIdMatch && !bridgedHookToSqliteMatch) {
                return {
                  status: 409,
                  payload: {
                    ok: false,
                    code: 'INTERACTION_STALE',
                    error: '该确认提示已更新为新问题，请刷新后重新选择',
                  },
                };
              }
              // Also verify multi-question titles in structured interactionAnswers against activeQuestion.questions
              if (
                !interactionCancelled &&
                Array.isArray(interactionAnswers) &&
                Array.isArray(activeQuestion.questions) &&
                activeQuestion.questions.length > 0
              ) {
                for (const a of interactionAnswers) {
                  if (!a || typeof a !== 'object') continue;
                  const qStr = typeof a.question === 'string' ? a.question.trim() : '';
                  const hasPayload =
                    Boolean(qStr) ||
                    (Array.isArray(a.selectedOptions) && a.selectedOptions.length > 0) ||
                    (Array.isArray(a.selectedOptionIds) && a.selectedOptionIds.length > 0) ||
                    (typeof a.writeInResponse === 'string' && Boolean(a.writeInResponse.trim()));
                  if (Number.isInteger(a.questionIndex)) {
                    if (a.questionIndex < 0 || a.questionIndex >= activeQuestion.questions.length) {
                      if (hasPayload) {
                        return {
                          status: 409,
                          payload: {
                            ok: false,
                            code: 'INTERACTION_STALE',
                            error: '该确认提示已更新为新问题，请刷新后重新选择',
                          },
                        };
                      }
                    } else if (
                      qStr &&
                      String(activeQuestion.questions[a.questionIndex]?.question || '').trim() !== qStr
                    ) {
                      return {
                        status: 409,
                        payload: {
                          ok: false,
                          code: 'INTERACTION_STALE',
                          error: '该确认提示已更新为新问题，请刷新后重新选择',
                        },
                      };
                    }
                  } else if (
                    qStr &&
                    !activeQuestion.questions.some((qItem) => String(qItem?.question || '').trim() === qStr)
                  ) {
                    return {
                      status: 409,
                      payload: {
                        ok: false,
                        code: 'INTERACTION_STALE',
                        error: '该确认提示已更新为新问题，请刷新后重新选择',
                      },
                    };
                  }
                }
              }
              if (activeQuestion.answeredOnMobile) {
                return {
                  status: 200,
                  payload: {
                    ok: true,
                    conversationId: convId,
                    clientMessageId,
                    alreadyAnswered: true,
                    deliveredAsUser: false,
                    attachments: [],
                  },
                };
              }
            }

            if (interactionCancelled && rawAttachments.length > 0) {
              return {
                status: 400,
                payload: {
                  ok: false,
                  code: 'INVALID_REQUEST',
                  error: '取消提问不能附带附件',
                },
              };
            }

            const isInteractiveAnswer = Boolean(answeringInteractionId && activeQuestion && !activeQuestion.answeredOnMobile);
            const clientSupportsNativeAskQuestion = this.#clientSupportsCapability(req, parsedUrl, 'native_ask_question');
            const effectiveFallbackText =
              text || (isInteractiveAnswer ? formatStructuredAnswersAsText(interactionAnswers, activeQuestion?.questions) : '');
            // Native HandleCascadeUserInteraction has no attachment field; when attachments are present,
            // route through the CLI send workflow so attachments are materialized rather than silently dropped.
            if (isInteractiveAnswer && rawAttachments.length === 0 && this.interactionService?.isAvailable?.()) {
              const stepMatch = /^ask-step-(\d+)$/.exec(String(preSendStepId || activeQuestion.id || ''));
              const expectedStepIndex = stepMatch ? Number(stepMatch[1]) : null;
              try {
                const nativeRes = await this.interactionService.submitAskQuestion(convId, {
                  expectedStepIndex,
                  expectedPrompt: answeringInteractionPrompt || activeQuestion.prompt,
                  interactionAnswers,
                  fallbackText: text,
                  cancelled: interactionCancelled,
                  onBeforeSubmit: (canonicalKey) => {
                    if (canonicalKey && this.uncertainSends.has(canonicalKey)) {
                      throw new InteractionServiceError(
                        'RECENT_SEND_UNCONFIRMED',
                        '这条回答刚刚提交过，结果仍未确认。请先刷新会话，2 分钟内已阻止重复提交。',
                        409,
                        { canonicalKey }
                      );
                    }
                  },
                });
                lockOutcome = { ok: true, ambiguousTimeout: false };
                // Isolate EVERY post-submit local bookkeeping step independently from confirmed native RPC success:
                // an ENOSPC in one metadata write must never skip markInteractionAnsweredOnMobile or fail HTTP 200!
                try {
                  this.metaStore.recordMobileUserMessageAt?.(convId, sendStartedAt);
                } catch (persistErr) {
                  console.error('[LevityBridge] Non-fatal post-native-ask timestamp error:', persistErr?.message);
                }
                try {
                  const answerPreview = effectiveFallbackText || (interactionCancelled ? '已跳过提问' : '已提交回答');
                  this.brainScanner.markInteractionAnsweredOnMobile?.(convId, activeQuestion, answerPreview, {
                    knownStepId: preSendStepId || (nativeRes?.stepIndex !== undefined ? `ask-step-${nativeRes.stepIndex}` : null),
                  });
                } catch (markErr) {
                  console.error('[LevityBridge] Non-fatal post-native-ask answered mark error:', markErr?.message);
                }
                try {
                  const currentInFlight = this.brainScanner.inFlightTools?.get?.(convId);
                  if (currentInFlight?.askQuestion && (currentInFlight.hookSeq || 0) <= sendStartedHookSeq) {
                    this.brainScanner.inFlightTools.delete(convId);
                  }
                } catch (cleanErr) {
                  console.error('[LevityBridge] Non-fatal post-native-ask inFlight cleanup error:', cleanErr?.message);
                }
                try {
                  this.brainScanner.recordHookEvent({
                    conversationId: convId,
                    hookEventName: 'PreInvocation',
                    syntheticBeforeMs: sendStartedAt,
                    syntheticBeforeHookSeq: sendStartedHookSeq,
                  });
                } catch (hookErr) {
                  console.error('[LevityBridge] Non-fatal post-native-ask hook synthesis error:', hookErr?.message);
                }
                return {
                  status: 200,
                  payload: {
                    ok: true,
                    conversationId: convId,
                    clientMessageId,
                    answeredNatively: true,
                    // Legacy iOS clients without `native_ask_question` clean up their optimistic user
                    // bubble and refresh cleanly when `alreadyAnswered: true` since native resolution
                    // does not create a USER_INPUT transcript bubble.
                    alreadyAnswered: !clientSupportsNativeAskQuestion,
                    deliveredAsUser: false,
                    attachments: [],
                  },
                  postSendSync: {
                    convId,
                    shouldSettleQuestion: this.questionSettleDelayMs > 0,
                  },
                };
              } catch (nativeErr) {
                const allowLegacyFallback = Boolean(
                  nativeErr instanceof InteractionServiceError &&
                  nativeErr.fallbackAllowed &&
                  !interactionCancelled &&
                  Boolean(effectiveFallbackText)
                );
                if (!allowLegacyFallback) {
                  if (nativeErr instanceof InteractionServiceError && nativeErr.code === 'RECENT_SEND_UNCONFIRMED') {
                    return {
                      status: 409,
                      payload: {
                        ok: false,
                        code: 'RECENT_SEND_UNCONFIRMED',
                        error: nativeErr.message || '这条回答刚刚提交过，结果仍未确认。请先刷新会话，2 分钟内已阻止重复提交。',
                      },
                    };
                  }
                  if (nativeErr instanceof InteractionServiceError && nativeErr.code === 'INTERACTION_STALE') {
                    return {
                      status: 409,
                      payload: {
                        ok: false,
                        code: 'INTERACTION_STALE',
                        error: nativeErr.message || '该确认提示已结束，请刷新会话',
                      },
                    };
                  }
                  if (nativeErr instanceof InteractionServiceError && nativeErr.code === 'SEND_OUTCOME_AMBIGUOUS') {
                    lockOutcome = { ok: false, ambiguousTimeout: true };
                    const hookIdForAmbig =
                      this.brainScanner.lastAskHookByConv?.get?.(convId)?.id ||
                      (!/^ask-step-\d+$/.test(String(activeQuestion.id || '')) ? activeQuestion.id : '');
                    recordInteractiveAmbiguous(
                      retryKey,
                      nativeErr.canonicalKey,
                      [preSendStepId, activeQuestion.id, answeringInteractionId],
                      activeQuestion.prompt,
                      hookIdForAmbig
                    );
                    return {
                      status: 504,
                      payload: {
                        ok: false,
                        code: 'SEND_OUTCOME_AMBIGUOUS',
                        error: nativeErr.message || '未能确认桌面端是否收到回答，请先刷新会话',
                      },
                    };
                  }
                  throw nativeErr;
                }
              }
            }
            if (interactionCancelled) {
              return {
                status: 501,
                payload: {
                  ok: false,
                  code: 'UNSUPPORTED',
                  error: '当前桌面端暂不支持远程取消提问，请在电脑上操作',
                },
              };
            }
            const cliText = effectiveFallbackText;
            const selection = this.#resolveMessageModel(body, beforeDetail, ids, {
              allowInteractiveFallback: isInteractiveAnswer,
              inheritDesktopModel: shouldInheritDesktopModel,
            });
            if (selection?.status) return selection;
            const model = selection?.model ?? null;
            if ((model || selection?.preserveAsUser) && this.metaStore.peekHookInjections(convId).length) {
              return { status: 409, payload: { ok: false, code: 'PREVIOUS_SEND_PENDING',
                error: '上一条消息仍在等待桌面端接收，请先刷新会话，避免重复发送。' } };
            }
            const existingMeta = this.metaStore.getConversationMeta(convId);
            const sessionMode = existingMeta?.sessionMode || body.mode || 'agent';

            const effectivePendingText =
              cliText || (rawAttachments.length > 0 ? `请查看附件` : '');
            const stagedPreviewAttachments = rawAttachments
              .map((item) => {
                const uploadId = typeof item === 'string' ? item : item?.uploadId || item?.id;
                const staged = uploadId ? this.metaStore.getStagedUpload(uploadId) : null;
                if (!staged) return null;
                return {
                  id: staged.uploadId,
                  name: staged.name,
                  fileName: staged.fileName,
                  kind: staged.kind,
                  mimeType: staged.mimeType,
                  sizeBytes: staged.sizeBytes,
                };
              })
              .filter(Boolean);
            const shouldUseAsUser = Boolean(
              ((activeQuestion && !activeQuestion.answeredOnMobile) && !selection?.inheritViaWakeup) ||
              selection?.preserveAsUser
            );
            const afterStep = (model || shouldUseAsUser)
              ? (beforeDetail?.items ?? []).reduce((n, it) => !it.pending && it.stepIndex < 999000 ? Math.max(n, it.stepIndex) : n, -1)
              : null;
            const preSendExecLastStep = beforeDetail?.convDir
              ? (this.brainScanner.readAuthoritativeExecutorMeta?.(convId, beforeDetail.convDir, { includeStepsDb: false })?.lastStepIdx ?? -1)
              : -1;
            const modelSwitchAfterStep = Math.max(
              typeof afterStep === 'number' ? afterStep : -1,
              typeof beforeDetail?.lastTriggerStepIndex === 'number' ? beforeDetail.lastTriggerStepIndex : -1,
              typeof beforeDetail?.lastAssistantStepIndex === 'number' ? beforeDetail.lastAssistantStepIndex : -1,
              preSendExecLastStep
            );
            this.metaStore.addPendingMessage(convId, {
              clientMessageId,
              text: effectivePendingText,
              attachments: stagedPreviewAttachments,
              afterStep,
            });
            addedPending = true;
            const result = await this.agentController.sendMessage(convId, cliText, {
              clientMessageId,
              workspacePath: beforeDetail?.workspacePath || existingMeta?.workspacePath || null,
              sessionMode,
              attachments: rawAttachments,
              metaStore: this.metaStore,
              asUser: shouldUseAsUser,
              model,
              preserveAsUser: Boolean(selection?.preserveAsUser),
              inheritViaWakeup: Boolean(selection?.inheritViaWakeup),
            });
            lockOutcome = { ok: true, ambiguousTimeout: false };
            if (model && hasExplicitModelOverride) {
              this.brainScanner.recordExplicitMobileModelSend?.(convId, model, {
                afterStep: modelSwitchAfterStep,
                sentAtMs: sendStartedAt,
              });
            }
            // Once agentController.sendMessage succeeded, never let a post-send metadata disk error
            // (e.g. ENOSPC) fail the RPC or prevent caching the idempotent clientMessageId result.
            try {
              this.metaStore.recordMobileUserMessageAt?.(convId, sendStartedAt);
            } catch (persistErr) {
              console.error('[LevityBridge] Non-fatal post-send metadata persistence error:', persistErr?.message);
            }
            if (activeQuestion && !activeQuestion.answeredOnMobile) {
              this.brainScanner.markInteractionAnsweredOnMobile?.(convId, activeQuestion, effectivePendingText, {
                knownStepId: preSendStepId,
              });
            }
            if (result.attachments?.length) {
              this.metaStore.addPendingMessage(convId, {
                clientMessageId,
                text: effectivePendingText,
                attachments: result.attachments,
                afterStep,
              });
            }

            this.brainScanner.recordHookEvent({
              conversationId: convId,
              hookEventName: 'PreInvocation',
              syntheticBeforeMs: sendStartedAt,
              syntheticBeforeHookSeq: sendStartedHookSeq,
            });
            return {
              status: 200,
              payload: result,
              postSendSync: {
                convId,
                shouldSettleQuestion: Boolean(activeQuestion && result.deliveredAsUser && this.questionSettleDelayMs > 0),
              },
            };
          } catch (err) {
            if (err?.killed || err?.code === 'ETIMEDOUT' || Boolean(err?.signal)) {
              lockOutcome = { ok: false, ambiguousTimeout: true };
            }
            if (addedPending) {
              this.metaStore.clearPendingMessage(convId, clientMessageId);
            }
            if (lockOutcome.ambiguousTimeout || err?.code === 'SEND_OUTCOME_AMBIGUOUS') {
              lockOutcome.ambiguousTimeout = true;
              const hookIdForAmbig =
                this.brainScanner.lastAskHookByConv?.get?.(convId)?.id ||
                (!/^ask-step-\d+$/.test(String(activeQuestionForAmbig?.id || '')) ? activeQuestionForAmbig?.id : '');
              recordInteractiveAmbiguous(
                retryKey,
                null,
                [preSendStepIdForAmbig, activeQuestionForAmbig?.id, answeringInteractionId],
                activeQuestionForAmbig?.prompt,
                hookIdForAmbig
              );
              return { status: 504, payload: { ok: false, code: 'SEND_OUTCOME_AMBIGUOUS',
                error: '未能确认桌面端是否收到消息。请先刷新会话，避免重复发送。' } };
            }
            throw err;
          } finally {
            if (answerLockPromise && this.inFlightInteractionAnswers.get(convId) === answerLockPromise) {
              this.inFlightInteractionAnswers.delete(convId);
            }
            releaseAnswerLock?.(lockOutcome);
            if (incrementedInFlightMobile) {
              const remaining = (this.inFlightMobileSends.get(convId) || 1) - 1;
              if (remaining <= 0) this.inFlightMobileSends.delete(convId);
              else this.inFlightMobileSends.set(convId, remaining);
            }
          }
        };

        const sendPromise = executeSend();
        this.inFlightClientMessagePromises.set(idempKey, sendPromise);
        try {
          const outcome = await sendPromise;
          if (outcome.status === 200 || outcome.payload?.code === 'SEND_OUTCOME_AMBIGUOUS') {
            if (this.recentClientMessageResults.size > 256) {
              const cutoff = Date.now() - 5 * 60 * 1000;
              for (const [k, v] of this.recentClientMessageResults.entries()) {
                if (v.cachedAt < cutoff) this.recentClientMessageResults.delete(k);
              }
            }
            this.recentClientMessageResults.set(idempKey, {
              status: outcome.status,
              payload: outcome.payload,
              cachedAt: Date.now(),
            });
          }
          this.#sendJson(
            res,
            outcome.status,
            {
              ...outcome.payload,
              currentSeq: this.seq,
            },
            req
          );
          if (outcome.postSendSync) {
            const { convId: syncConvId, shouldSettleQuestion } = outcome.postSendSync;
            // Flush the tiny HTTP 200 ACK onto the wire FIRST, then broadcast WS updates asynchronously
            // so heavy WS JSON never head-of-line blocks the mobile client's "Sending..." completion!
            const timer = setImmediate(async () => {
              this._postSendTimers.delete(timer);
              if (!this.httpServer) return;
              try {
                if (shouldSettleQuestion && this.questionSettleDelayMs > 0) {
                  await new Promise((resolve) => setTimeout(resolve, this.questionSettleDelayMs));
                  if (!this.httpServer) return;
                }
                const seqBeforePoll = this.seq;
                await this.pollChanges();
                if (!this.httpServer) return;
                const alreadyEmitted = this.ringBuffer.some(
                  (ev) => ev.seq > seqBeforePoll && ev.type === 'conversation_updated' && ev.conversationId === syncConvId
                );
                if (!alreadyEmitted) {
                  const detail = await this.brainScanner.getConversationDetail(syncConvId);
                  if (!this.httpServer) return;
                  const artifactsUnchanged = this.#recordArtifactsUnchanged(syncConvId, detail?.artifacts);
                  this.emitEvent('conversation_updated', {
                    conversationId: syncConvId,
                    detail: detail ? this.#stripPrivateDetail(detail, { limit: WS_DETAIL_TAIL_LIMIT, supportsInlineImages: true }) : null,
                    _legacyDetail: detail ? this.#stripPrivateDetail(detail, { limit: WS_DETAIL_TAIL_LIMIT, supportsInlineImages: false }) : null,
                    _artifactsUnchanged: artifactsUnchanged,
                  });
                }
              } catch {
                // Non-fatal background sync error
              }
            });
            timer.unref?.();
            this._postSendTimers.add(timer);
          }
        } finally {
          this.inFlightClientMessagePromises.delete(idempKey);
        }
        return;
      }

      // Update in-session model / thinking / mode settings: POST /api/v1/conversations/:id/settings
      const settingsMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/settings$/.exec(pathname);
      if (req.method === 'POST' && settingsMatch) {
        const convId = settingsMatch[1];
        const body = await this.#readJsonBody(req);
        if (body.applyNow && body.model && body.model !== 'inherit') {
          await this.agentController.switchConversationModel(convId, body.model);
        }
        const updatedMeta = this.metaStore.setConversationSettings(convId, {
          model: body.model,
          mode: body.mode,
        });
        await this.pollChanges();
        const detail = await this.brainScanner.getConversationDetail(convId);
        const supportsInlineImages = this.#clientSupportsInlineImages(req, parsedUrl);
        this.emitEvent('conversation_updated', {
          conversationId: convId,
          detail: detail ? this.#stripPrivateDetail(detail, { limit: WS_DETAIL_TAIL_LIMIT, supportsInlineImages: true }) : null,
          _legacyDetail: detail ? this.#stripPrivateDetail(detail, { limit: WS_DETAIL_TAIL_LIMIT, supportsInlineImages: false }) : null,
        });
        this.#sendJson(res, 200, {
          ok: true,
          meta: updatedMeta,
          detail: detail ? this.#stripPrivateDetail(detail, { supportsInlineImages }) : null,
          currentSeq: this.seq,
        });
        return;
      }

      // Native bidirectional conversation management via official Antigravity v2.35.0+ ConversationService
      const renameMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/rename$/.exec(pathname);
      if (req.method === 'POST' && renameMatch) {
        const convId = renameMatch[1];
        const body = await this.#readJsonBody(req);
        const title = String(body.title ?? '').trim();
        const result = await this.conversationService.updateAnnotations(convId, { title });
        const confirmedTitle = result.annotations?.title || title;
        this.brainScanner.recordConfirmedAnnotationOverride(convId, { title: confirmedTitle });
        await this.pollChanges();
        this.#sendJson(res, 200, {
          ok: true,
          conversationId: convId,
          title: confirmedTitle,
          currentSeq: this.seq,
        }, req);
        return;
      }

      const pinMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/pin$/.exec(pathname);
      if (req.method === 'POST' && pinMatch) {
        const convId = pinMatch[1];
        const body = await this.#readJsonBody(req);
        if (typeof body.pinned !== 'boolean') {
          this.#sendJson(res, 400, { error: 'pinned 必须为布尔值' }, req);
          return;
        }
        const result = await this.conversationService.updateAnnotations(convId, { pinned: body.pinned });
        const confirmedPinned = typeof result.annotations?.pinned === 'boolean' ? result.annotations.pinned : body.pinned;
        this.brainScanner.recordConfirmedAnnotationOverride(convId, { pinned: confirmedPinned });
        await this.pollChanges();
        this.#sendJson(res, 200, {
          ok: true,
          conversationId: convId,
          pinned: confirmedPinned,
          currentSeq: this.seq,
        }, req);
        return;
      }

      const archiveMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/archive$/.exec(pathname);
      if (req.method === 'POST' && archiveMatch) {
        const convId = archiveMatch[1];
        const body = await this.#readJsonBody(req);
        if (typeof body.archived !== 'boolean') {
          this.#sendJson(res, 400, { error: 'archived 必须为布尔值' }, req);
          return;
        }
        const result = await this.conversationService.updateAnnotations(convId, { archived: body.archived });
        const confirmedArchived = typeof result.annotations?.archived === 'boolean' ? result.annotations.archived : body.archived;
        this.brainScanner.recordConfirmedAnnotationOverride(convId, { archived: confirmedArchived });
        if (confirmedArchived) {
          this.metaStore.setConversationManualUnread(convId, false);
        }
        await this.pollChanges();
        this.#sendJson(res, 200, {
          ok: true,
          conversationId: convId,
          archived: confirmedArchived,
          currentSeq: this.seq,
        }, req);
        return;
      }

      const deleteConvMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})$/.exec(pathname);
      if (req.method === 'DELETE' && deleteConvMatch) {
        const convId = deleteConvMatch[1];
        await this.conversationService.deleteConversation(convId);
        this.brainScanner.markConversationDeleted(convId);
        this.searchIndex.invalidateConversation(convId);
        this.resourceResolver.invalidateConversation(convId);
        this.lastMobileUserMessageAtByConv.delete(convId);
        this.emittedDeletedIds.add(convId);
        this.emitEvent('conversation_deleted', { conversationId: convId });
        await this.pollChanges();
        this.emittedDeletedIds.delete(convId);
        this.#sendJson(res, 200, {
          ok: true,
          conversationId: convId,
          deleted: true,
          currentSeq: this.seq,
        }, req);
        return;
      }

      // Serve user-uploaded attachment safely: GET /api/v1/conversations/:id/uploads/:filename
      const uploadServeMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/uploads\/([^/]+)$/.exec(pathname);
      if (req.method === 'GET' && uploadServeMatch) {
        const convId = uploadServeMatch[1];
        const filename = decodeURIComponent(uploadServeMatch[2]);
        if (filename.includes('..') || filename.includes('/') || filename.includes('\\') || filename.startsWith('.')) {
          this.#sendJson(res, 400, { error: 'Invalid upload filename' });
          return;
        }
        const resolved = this.brainScanner.resolveUploadedFilePath(convId, filename);
        if (!resolved || !existsSync(resolved)) {
          this.#sendJson(res, 404, { error: 'Uploaded file not found' });
          return;
        }
        const uploadStateDir = this.metaStore?.stateDir || null;
        let resolvedReal = null;
        try {
          resolvedReal = realpathSync.native(resolved);
        } catch {
          this.#sendJson(res, 404, { error: 'Uploaded file not found' });
          return;
        }
        if (
          isBlockedSecretPath(resolved, resolvedReal, {
            stateDir: uploadStateDir,
            blockedPaths: this.blockedResourcePaths,
          })
        ) {
          this.#sendJson(res, 403, { error: 'Forbidden path' });
          return;
        }
        const stBig = statSync(resolved, { bigint: true });
        const sizeNum = Number(stBig.size);
        if (!stBig.isFile() || sizeNum > 64 * 1024 * 1024) {
          this.#sendJson(res, 413, { error: 'Uploaded file too large' });
          return;
        }
        const wantThumb = parsedUrl.searchParams.get('thumb') === '1';
        if (wantThumb) {
          const thumbPath = await ensureCachedThumbnail(resolved, {
            mtimeMs: Number(stBig.mtimeNs) / 1e6,
            size: sizeNum,
          });
          if (thumbPath && existsSync(thumbPath)) {
            const thumbStat = statSync(thumbPath, { bigint: true });
            const thumbEtag = fileStatEtag('ut', thumbStat);
            if (matchesIfNoneMatch(req.headers['if-none-match'], thumbEtag)) {
              res.writeHead(304, {
                'ETag': thumbEtag,
                'Cache-Control': 'private, max-age=86400',
                'Access-Control-Expose-Headers': 'ETag',
              });
              res.end();
              return;
            }
            const thumbBuf = readFileSync(thumbPath);
            res.writeHead(200, {
              'Content-Type': 'image/jpeg',
              'Content-Length': thumbBuf.length,
              'ETag': thumbEtag,
              'Cache-Control': 'private, max-age=86400',
              'Access-Control-Expose-Headers': 'ETag',
            });
            res.end(thumbBuf);
            return;
          }
        }
        const uploadEtag = fileStatEtag('u', stBig);
        if (matchesIfNoneMatch(req.headers['if-none-match'], uploadEtag)) {
          res.writeHead(304, {
            'ETag': uploadEtag,
            'Cache-Control': 'private, max-age=3600',
            'Access-Control-Expose-Headers': 'ETag',
          });
          res.end();
          return;
        }
        const ext = extname(filename).toLowerCase();
        const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': sizeNum,
          'ETag': uploadEtag,
          'Cache-Control': 'private, max-age=3600',
          'Access-Control-Expose-Headers': 'ETag',
        });
        res.end(readFileSync(resolved));
        return;
      }

      // Resolve file/link resource securely: POST /api/v1/conversations/:id/resources/resolve (Bearer-only)
      const resourceResolveMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/resources\/resolve$/.exec(pathname);
      if (req.method === 'POST' && resourceResolveMatch) {
        if (!this.#checkBearerAuth(req)) {
          this.#sendJson(res, 401, { error: 'Unauthorized: 配对令牌无效或已过期', code: 'UNAUTHORIZED' }, req);
          return;
        }
        const convId = resourceResolveMatch[1];
        let body;
        try {
          body = await this.#readJsonBody(req);
        } catch {
          this.#sendJson(res, 400, { error: '请求体必须是有效的 JSON 对象', code: 'INVALID_REQUEST' }, req);
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.url !== 'string' || !body.url.trim()) {
          this.#sendJson(res, 400, { error: '缺少有效的 url 参数', code: 'INVALID_URL' }, req);
          return;
        }
        const { descriptor } = this.resourceResolver.resolveResource({
          convId,
          url: body.url,
          parentResourceId: typeof body.parentResourceId === 'string' && body.parentResourceId.trim()
            ? body.parentResourceId.trim()
            : null,
          messageId: typeof body.messageId === 'string' && body.messageId.trim()
            ? body.messageId.trim()
            : null,
        });
        this.#sendJson(res, 200, { ok: true, resource: descriptor }, req);
        return;
      }

      // Fetch authorized resource: GET /api/v1/conversations/:id/resources/:resourceId?variant=raw|thumb|rendered (Bearer-only)
      const resourceFetchMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/resources\/([^/]+)$/.exec(pathname);
      if (req.method === 'GET' && resourceFetchMatch) {
        if (!this.#checkBearerAuth(req)) {
          this.#sendJson(res, 401, { error: 'Unauthorized: 配对令牌无效或已过期', code: 'UNAUTHORIZED' }, req);
          return;
        }
        const convId = resourceFetchMatch[1];
        let resourceId;
        try {
          resourceId = decodeURIComponent(resourceFetchMatch[2]);
        } catch {
          this.#sendJson(res, 400, { error: '无效的资源 ID', code: 'INVALID_RESOURCE_ID' }, req);
          return;
        }
        const variant = String(parsedUrl.searchParams.get('variant') || 'raw').trim().toLowerCase();
        if (variant !== 'raw' && variant !== 'thumb' && variant !== 'rendered') {
          this.#sendJson(res, 400, { error: 'variant 必须为 raw、thumb 或 rendered', code: 'INVALID_VARIANT' }, req);
          return;
        }

        if (variant === 'rendered') {
          const { etag, payload } = this.resourceResolver.renderMarkdownResource(convId, resourceId);
          this.#sendConditionalJson(req, res, { etag, cacheKey: null, payload });
          return;
        }

        const { descriptor, entry, statBig: expectedStat } = this.resourceResolver.getAuthorizedResource(convId, resourceId);
        if (variant === 'thumb' && descriptor.kind !== 'image') {
          this.#sendJson(res, 400, { error: '仅图片资源支持缩略图模式', code: 'UNSUPPORTED_VARIANT' }, req);
          return;
        }

        // Open with O_RDONLY | O_NOFOLLOW and re-verify fstatSync(dev/ino/isFile) to eliminate TOCTOU!
        const { fd, statBig: fdStat } = openVerifiedFileDescriptor(entry.realPath, expectedStat);
        let fdHandedToStream = false;
        try {
          const sizeBytes = Number(fdStat.size);
          if (sizeBytes > RESOURCE_MAX_BYTES) {
            this.#sendJson(res, 413, { error: '资源超过 64 MiB 上限', code: 'PAYLOAD_TOO_LARGE' }, req);
            return;
          }

          const disposition = buildContentDisposition(descriptor.name);
          const mtimeMs = Number(fdStat.mtimeNs) / 1e6;
          if (variant === 'thumb') {
            const thumbPath = await ensureCachedThumbnail(
              entry.realPath,
              { mtimeMs, size: sizeBytes },
              { sourceFd: fd }
            );
            if (thumbPath && existsSync(thumbPath)) {
              const thumbStat = statSync(thumbPath, { bigint: true });
              const thumbEtag = fileStatEtag('rt', thumbStat);
              const thumbHeaders = {
                'ETag': thumbEtag,
                'Content-Disposition': disposition,
                'Cache-Control': 'private, max-age=86400',
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Expose-Headers': 'ETag, Content-Disposition',
              };
              if (matchesIfNoneMatch(req.headers['if-none-match'], thumbEtag)) {
                res.writeHead(304, thumbHeaders);
                res.end();
                return;
              }
              const thumbBuf = readFileSync(thumbPath);
              res.writeHead(200, {
                ...thumbHeaders,
                'Content-Type': 'image/jpeg',
                'Content-Length': String(thumbBuf.length),
              });
              res.end(thumbBuf);
              return;
            }
            // Fall back cleanly to raw (from the same verified fd) for SVG, GIF, or small raster images.
          }

          const resEtag = fileStatEtag('res', fdStat);
          const baseHeaders = {
            'ETag': resEtag,
            'Accept-Ranges': 'bytes',
            'Content-Disposition': disposition,
            'Cache-Control': 'private, max-age=30, must-revalidate',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'ETag, Accept-Ranges, Content-Range, Content-Disposition',
          };
          if (matchesIfNoneMatch(req.headers['if-none-match'], resEtag)) {
            res.writeHead(304, baseHeaders);
            res.end();
            return;
          }

          const rawRange = req.headers.range;
          if (rawRange && matchesIfRange(req.headers['if-range'], resEtag, mtimeMs)) {
            const parsedRange = parseByteRange(rawRange, sizeBytes);
            if (parsedRange.ok) {
              const { start, end } = parsedRange;
              const chunkLen = end - start + 1;
              fdHandedToStream = true;
              this.#streamFdResponse(
                res,
                fd,
                206,
                {
                  ...baseHeaders,
                  'Content-Type': descriptor.mimeType,
                  'Content-Length': String(chunkLen),
                  'Content-Range': `bytes ${start}-${end}/${sizeBytes}`,
                },
                { start, end }
              );
              return;
            }
            if (parsedRange.unsatisfiable) {
              res.writeHead(416, {
                ...baseHeaders,
                'Content-Range': `bytes */${sizeBytes}`,
              });
              res.end();
              return;
            }
          }

          if (sizeBytes === 0) {
            res.writeHead(200, {
              ...baseHeaders,
              'Content-Type': descriptor.mimeType,
              'Content-Length': '0',
            });
            res.end();
            return;
          }
          fdHandedToStream = true;
          this.#streamFdResponse(
            res,
            fd,
            200,
            {
              ...baseHeaders,
              'Content-Type': descriptor.mimeType,
              'Content-Length': String(sizeBytes),
            },
            { start: 0, end: sizeBytes - 1 }
          );
          return;
        } finally {
          if (!fdHandedToStream) {
            try {
              closeSync(fd);
            } catch {
              // Ignore
            }
          }
        }
      }

      // Native Swarm Board API: GET /api/v1/conversations/:id/swarm?limit=80 (Bearer-only, ETag/304)
      const swarmMatch = /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/swarm$/.exec(pathname);
      if (req.method === 'GET' && swarmMatch) {
        if (!this.#checkBearerAuth(req)) {
          this.#sendJson(res, 401, { error: 'Unauthorized: 配对令牌无效或已过期', code: 'UNAUTHORIZED' }, req);
          return;
        }
        const convId = swarmMatch[1];
        const rawLimit = parsedUrl.searchParams.get('limit');
        let limit = 80;
        if (rawLimit === 'all' || rawLimit === '0') {
          limit = 0;
        } else if (rawLimit !== null && rawLimit !== '') {
          const parsedLimit = Number(rawLimit);
          if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
            limit = Math.min(500, Math.floor(parsedLimit));
          }
        }
        const payload = this.resourceResolver.readSwarmBoard(convId, { limit });
        const etag = `W/"sw-${createHash('sha1').update(safeJsonStringify(payload)).digest('hex').slice(0, 16)}"`;
        this.#sendConditionalJson(req, res, { etag, cacheKey: null, payload });
        return;
      }

      // Serve conversation artifact safely (single-file & nested relative subdirs):
      // GET /api/v1/conversations/:id/artifacts/:filename or /artifacts/<subdir>/<file>
      const rawArtifactPathname = String(req.url || '/').split('?')[0];
      const artifactMatch =
        /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/artifacts\/(.+)$/.exec(rawArtifactPathname) ||
        /^\/api\/v1\/conversations\/([0-9a-zA-Z_-]{6,64})\/artifacts\/(.+)$/.exec(pathname);
      if (req.method === 'GET' && artifactMatch) {
        const convId = artifactMatch[1];
        const rawSegments = artifactMatch[2].split('/');
        const decodedSegments = [];
        for (const rawSeg of rawSegments) {
          let seg;
          try {
            seg = decodeURIComponent(rawSeg);
          } catch {
            this.#sendJson(res, 400, { error: 'Invalid artifact path' });
            return;
          }
          if (
            !seg ||
            seg === '.' ||
            seg === '..' ||
            seg.includes('..') ||
            seg.includes('/') ||
            seg.includes('\\') ||
            seg.includes('\0') ||
            seg.startsWith('.')
          ) {
            this.#sendJson(res, 400, { error: 'Invalid artifact filename' });
            return;
          }
          decodedSegments.push(seg);
        }
        const convInfo = this.brainScanner.resolveConversationDir(convId);
        if (!convInfo || !convInfo.convDir) {
          this.#sendJson(res, 404, { error: 'Conversation not found' });
          return;
        }
        const stateDir = this.metaStore?.stateDir || null;
        const secretOpts = { stateDir, blockedPaths: this.blockedResourcePaths };
        const target = join(convInfo.convDir, ...decodedSegments);
        if (isBlockedSecretPath(target, null, secretOpts) || isBlockedSystemGeneratedPath(target, null)) {
          this.#sendJson(res, 403, { error: 'Forbidden path' });
          return;
        }
        if (!existsSync(target)) {
          this.#sendJson(res, 404, { error: 'Artifact not found' });
          return;
        }
        const fileReal = realpathSync.native(target);
        if (
          !fileReal.startsWith(convInfo.realConvDir + sep) ||
          isBlockedSecretPath(target, fileReal, secretOpts) ||
          isBlockedSystemGeneratedPath(target, fileReal)
        ) {
          this.#sendJson(res, 403, { error: 'Forbidden path' });
          return;
        }
        const expectedStat = statSync(fileReal, { bigint: true });
        const { fd, statBig: fdStat } = openVerifiedFileDescriptor(fileReal, expectedStat);
        let fdHandedToStream = false;
        try {
          const sizeNum = Number(fdStat.size);
          if (sizeNum > 15 * 1024 * 1024) {
            this.#sendJson(res, 413, { error: 'Artifact too large' });
            return;
          }
          const artEtag = fileStatEtag('a', fdStat);
          if (matchesIfNoneMatch(req.headers['if-none-match'], artEtag)) {
            res.writeHead(304, {
              'ETag': artEtag,
              'Cache-Control': 'private, max-age=30, must-revalidate',
              'Access-Control-Expose-Headers': 'ETag',
            });
            res.end();
            return;
          }
          const ext = extname(decodedSegments[decodedSegments.length - 1]).toLowerCase();
          const mime = MIME_BY_EXT[ext] || classifyResourceFile(fileReal).mimeType || 'application/octet-stream';
          const artHeaders = {
            'Content-Type': mime,
            'Content-Length': String(sizeNum),
            'ETag': artEtag,
            'Cache-Control': 'private, max-age=30, must-revalidate',
            'Access-Control-Expose-Headers': 'ETag',
          };
          if (sizeNum === 0) {
            res.writeHead(200, artHeaders);
            res.end();
            return;
          }
          fdHandedToStream = true;
          this.#streamFdResponse(res, fd, 200, artHeaders, { start: 0, end: sizeNum - 1 });
          return;
        } finally {
          if (!fdHandedToStream) {
            try {
              closeSync(fd);
            } catch {
              // Ignore
            }
          }
        }
      }

      this.#sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      const status =
        err instanceof ResourceError
          ? err.statusCode
          : err instanceof WorkspaceError
            ? err.status
            : err instanceof ConversationServiceError || err instanceof InteractionServiceError
              ? err.statusCode
              : (typeof err?.statusCode === 'number' ? err.statusCode : 400);
      this.#sendJson(res, status, {
        error: err?.message || 'Internal Server Error',
        ...(err instanceof ResourceError || err instanceof WorkspaceError || err instanceof ConversationServiceError || err instanceof InteractionServiceError || err?.code
          ? { code: err.code }
          : {}),
      });
    }
  }

  #handleUpgrade(req, socket) {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (parsedUrl.pathname !== '/api/v1/stream') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!this.#checkAuth(req, parsedUrl)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    const usePerMessageDeflate = /\bpermessage-deflate\b/i.test(String(req.headers['sec-websocket-extensions'] || ''));
    const handshakeHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    if (usePerMessageDeflate) {
      handshakeHeaders.push('Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover');
    }
    handshakeHeaders.push('\r\n');
    socket.write(handshakeHeaders.join('\r\n'));
    socket.setNoDelay(true);
    socket.setKeepAlive?.(true, 10_000);

    const hasVisibleConvParam = parsedUrl.searchParams.has('visible_conv');
    const initialVisibleConv = hasVisibleConvParam
      ? (String(parsedUrl.searchParams.get('visible_conv') || '').trim() || null)
      : null;
    const nowMs = Date.now();
    const client = {
      id: randomUUID(),
      deviceId: null,
      visibleConversationId: initialVisibleConv,
      hasReportedPresence: hasVisibleConvParam,
      supportsInlineImages: this.#clientSupportsInlineImages(req, parsedUrl),
      supportsWsCompact: this.#clientSupportsCapability(req, parsedUrl, 'ws_compact'),
      perMessageDeflate: usePerMessageDeflate,
      socket,
      connectedAt: nowMs,
      lastActivityAt: nowMs,
      buffer: Buffer.alloc(0),
    };
    this.wsClients.add(client);

    const sinceParam = parsedUrl.searchParams.get('since_seq');
    const sinceSeq = sinceParam !== null ? Number(sinceParam) : null;

    socket.write(
      encodeWsText({
        seq: this.seq,
        type: 'hello',
        currentSeq: this.seq,
        serverTime: new Date().toISOString(),
      })
    );

    if (sinceSeq !== null && !Number.isNaN(sinceSeq) && sinceSeq > this.seq) {
      socket.write(
        encodeWsText({
          seq: this.seq,
          type: 'resync_required',
          currentSeq: this.seq,
        })
      );
    } else if (sinceSeq !== null && !Number.isNaN(sinceSeq) && sinceSeq < this.seq) {
      const oldestBuffered = this.ringBuffer.length > 0 ? this.ringBuffer[0].seq : this.seq + 1;
      if (sinceSeq + 1 < oldestBuffered) {
        socket.write(
          encodeWsText({
            seq: this.seq,
            type: 'resync_required',
            currentSeq: this.seq,
          })
        );
      } else {
        const replayEvents = this.#coalesceReplayEvents(sinceSeq);
        const frames = [];
        let replayBytes = 0;
        let overflowed = false;
        for (const ev of replayEvents) {
          // Never omit artifacts on coalesced replay frames in case an intermediate dropped frame added/changed one.
          const replayEv = ev.type === 'conversation_updated' && ev._artifactsUnchanged
            ? { ...ev, _artifactsUnchanged: false }
            : ev;
          const frame = encodeWsText(
            this.#serializeEventForClient(replayEv, client.supportsInlineImages, client),
            { compress: client.perMessageDeflate }
          );
          replayBytes += frame.length;
          if (replayBytes > WS_REPLAY_MAX_BYTES) {
            overflowed = true;
            break;
          }
          frames.push(frame);
        }
        if (overflowed) {
          socket.write(
            encodeWsText({
              seq: this.seq,
              type: 'resync_required',
              currentSeq: this.seq,
            })
          );
        } else {
          for (const frame of frames) {
            socket.write(frame);
          }
        }
      }
    }

    socket.on('data', (chunk) => this.#onWsData(client, chunk));
    socket.on('close', () => {
      this.#dropWsClient(client);
    });
    socket.on('error', () => {
      this.#dropWsClient(client);
    });
  }

  #onWsData(client, chunk) {
    client.lastActivityAt = Date.now();
    client.buffer = Buffer.concat([client.buffer, chunk]);
    while (client.buffer.length >= 2) {
      const b0 = client.buffer[0];
      const b1 = client.buffer[1];
      const rsv1 = (b0 & 0x40) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (client.buffer.length < 4) return;
        payloadLen = client.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.buffer.length < 10) return;
        payloadLen = Number(client.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      if (payloadLen > 2 * 1024 * 1024) {
        this.#dropWsClient(client, { destroySocket: true });
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (client.buffer.length < offset + maskLen + payloadLen) return;

      let payload = Buffer.from(client.buffer.subarray(offset + maskLen, offset + maskLen + payloadLen));
      if (masked) {
        const mask = client.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }
      client.buffer = client.buffer.subarray(offset + maskLen + payloadLen);

      if (rsv1 && client.perMessageDeflate && (opcode === 0x01 || opcode === 0x02)) {
        try {
          payload = inflateRawSync(Buffer.concat([payload, WS_DEFLATE_TAIL]), {
            finishFlush: zlibConstants.Z_SYNC_FLUSH,
            maxOutputLength: 2 * 1024 * 1024,
          });
        } catch {
          this.#dropWsClient(client, { destroySocket: true });
          return;
        }
      }

      if (opcode === 0x08) {
        try {
          client.socket.end(encodeWsFrame(0x08, Buffer.alloc(0)));
        } catch {
          client.socket.destroy();
        }
        this.#dropWsClient(client);
        return;
      } else if (opcode === 0x09) {
        try {
          client.socket.write(encodeWsFrame(0x0a, payload));
        } catch {
          this.#dropWsClient(client, { destroySocket: true });
        }
      } else if (opcode === 0x0a) {
        // Explicit Pong liveness acknowledgement (lastActivityAt already refreshed above).
      } else if (opcode === 0x01) {
        try {
          const msg = JSON.parse(payload.toString('utf-8'));
          if (msg?.type === 'ping') {
            client.socket.write(encodeWsText({ type: 'pong', seq: this.seq, ts: msg.ts || Date.now() }));
          } else if (msg?.type === 'presence') {
            const isActive = Boolean(msg.active);
            const visibleConvId = msg.visibleConversationId ? String(msg.visibleConversationId) : null;
            client.hasReportedPresence = true;
            client.visibleConversationId = isActive ? visibleConvId : null;
            if (msg.deviceId) {
              client.deviceId = String(msg.deviceId);
              this.apnsPusher.updatePresence({
                deviceId: client.deviceId,
                active: isActive,
                visibleConversationId: visibleConvId,
              });
              if (isActive && visibleConvId && msg.markRead !== false && this.metaStore?.markConversationViewed) {
                this.#markConversationViewed(visibleConvId, Date.now(), {
                  fromPresence: true,
                  viewedStepIndex: typeof msg.viewedStepIndex === 'number' ? msg.viewedStepIndex : undefined,
                  viewedReplySig: typeof msg.viewedReplySig === 'string' ? msg.viewedReplySig : undefined,
                });
              }
            }
          }
        } catch {
          // Ignore malformed client frame
        }
      }
    }
  }

  async start() {
    if (this.httpServer) return this;
    await Promise.all([this.pollChanges(), this.bridgeUpdater.refreshEnvironment()]);

    this.httpServer = createServer((req, res) => {
      this.#handleHttp(req, res);
    });
    this.httpServer.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
    this.httpServer.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
    this.httpServer.on('upgrade', (req, socket) => {
      this.#handleUpgrade(req, socket);
    });

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, this.host, () => {
        this.httpServer.removeListener('error', reject);
        resolve();
      });
    });

    this.pollTimer = setInterval(() => {
      this.pollChanges();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();

    this.pingTimer = setInterval(() => {
      const nowMs = Date.now();
      const pingFrame = encodeWsFrame(0x09, Buffer.from('hb'));
      for (const client of [...this.wsClients]) {
        if (
          !client.socket ||
          client.socket.destroyed ||
          client.socket.writableEnded ||
          client.socket.writableLength > WS_CLIENT_MAX_BACKPRESSURE_BYTES ||
          nowMs - (client.lastActivityAt || client.connectedAt || 0) > WS_CLIENT_IDLE_TIMEOUT_MS
        ) {
          this.#dropWsClient(client, { destroySocket: true });
          continue;
        }
        try {
          client.socket.write(pingFrame);
        } catch {
          this.#dropWsClient(client, { destroySocket: true });
        }
      }
    }, 12_000);
    this.pingTimer.unref?.();

    return this;
  }

  async stop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this._hookPollTimer) {
      clearTimeout(this._hookPollTimer);
      this._hookPollTimer = null;
    }
    for (const timer of this._postSendTimers) {
      clearImmediate(timer);
    }
    this._postSendTimers.clear();
    for (const c of this.wsClients) {
      try {
        c.socket.destroy();
      } catch {
        // Ignore
      }
    }
    this.wsClients.clear();
    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = null;
      server.closeIdleConnections?.();
      await new Promise((resolve) => {
        const forceClose = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, 1500);
        forceClose.unref?.();
        server.close(() => {
          clearTimeout(forceClose);
          resolve();
        });
      });
    }
  }
}
