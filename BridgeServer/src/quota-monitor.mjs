/**
 * QuotaMonitor — Queries Antigravity's local Connect LanguageServerService
 * (`RetrieveUserQuotaSummary` + `GetUserStatus`) using the documented
 * `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN` environment contract
 * to surface all 4 live quota bars (Gemini 5h + Weekly, Claude/GPT 5h + Weekly)
 * AND the live dynamic `cascadeModelConfigData` model catalog in one pass.
 */
import { normalizeLoopbackBaseUrl } from './conversation-service.mjs';
import { computeModelCatalogRevision, MODEL_FAMILIES, parseDynamicModelCatalog } from './model-catalog.mjs';

function clampFraction(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

// Only real selectable CLI IDs are usable for delivery. The display catalog can
// contain static fallbacks and synthetic slugs for label-only entries.
function selectableIds(config) {
  const rows = config?.clientModelConfigs;
  if (!Array.isArray(rows) || !rows.length) return null;
  return [...new Set(rows.flatMap(row => {
    const id = typeof row?.modelId === 'string' ? row.modelId.trim().replace(/^["']|["']$/g, '').trim() : '';
    return !row?.disabled && row?.label && /^[a-z0-9][a-z0-9._:/-]*$/i.test(id) &&
      !/^(?:models\/)?(?:MODEL_PLACEHOLDER_|MODEL_ALIAS_|(?:default|inherit|flash|flash_lite|pro)$)/i.test(id) ? [id] : [];
  }))];
}

function detectWindowType(remainingPercent, resetTime, weeklyPercent = null) {
  if (typeof weeklyPercent === 'number' && weeklyPercent <= 0) {
    return 'weekly_locked';
  }
  if (!resetTime) return 'five_hour';
  const resetMs = Date.parse(resetTime);
  if (!Number.isFinite(resetMs)) return 'five_hour';
  const hoursAhead = (resetMs - Date.now()) / 3_600_000;
  if (hoursAhead > 6.2 && remainingPercent <= 1) {
    return 'weekly_locked';
  }
  return 'five_hour';
}

export class QuotaMonitor {
  constructor({ metaStore = null, fetchFn = globalThis.fetch, minRefreshMs = 15_000 } = {}) {
    this.metaStore = metaStore;
    this.fetchFn = fetchFn;
    this.minRefreshMs = minRefreshMs;
    this.cachedSnapshot = null;
    this.cachedModelCatalog = null;
    this.messageModelIds = null;
    this.lastCatalogEndpointKey = '';
    this.lastFetchedAt = 0;
    this._inFlightSnapshot = null;
  }

  resolveEndpoints() {
    const candidates = [];
    // Prefer fresh hook-persisted endpoint so LS port/token rotation heals without sidecar restart.
    const saved = this.metaStore?.getLsEndpoint?.();
    if (saved?.address && saved?.csrf) {
      candidates.push({ address: saved.address, csrf: saved.csrf });
    }
    const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const envCsrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    if (envAddr && envCsrf) {
      if (!candidates.some((c) => c.address === envAddr && c.csrf === envCsrf)) {
        candidates.push({ address: envAddr, csrf: envCsrf });
      }
    }
    const valid = [];
    for (const c of candidates) {
      const baseUrl = normalizeLoopbackBaseUrl(c.address);
      if (baseUrl) {
        valid.push({ address: c.address, baseUrl, csrf: c.csrf });
      }
    }
    return valid;
  }

  resolveEndpoint() {
    return this.resolveEndpoints()[0] || null;
  }

  getModelCatalog() {
    if (this.cachedModelCatalog?.modelFamilies?.length) {
      return this.cachedModelCatalog;
    }
    const defaultModelId = 'gemini-4-neon-high';
    return {
      modelFamilies: MODEL_FAMILIES,
      defaultModelId,
      revision: computeModelCatalogRevision(MODEL_FAMILIES, defaultModelId),
    };
  }

  // Re-read this particular desktop's status on send. Never trust a cached
  // subscription catalog after a relaunch into personal-key mode (or vice versa).
  async readMessageModelIds() {
    for (const endpoint of this.resolveEndpoints()) {
      try {
        const status = await this.#callRpc(endpoint.baseUrl, endpoint.csrf, 'GetUserStatus', AbortSignal.timeout(1800));
        if (!status) continue;
        const config = status.userStatus?.cascadeModelConfigData;
        this.messageModelIds = selectableIds(config);
        const catalog = parseDynamicModelCatalog(config);
        if (catalog) this.cachedModelCatalog = catalog;
        return this.messageModelIds;
      } catch { /* Try the next live desktop endpoint on rotation. */ }
    }
    return null;
  }

  async #callRpc(baseUrl, csrf, methodName, signal) {
    const invoke = async (headerName) =>
      this.fetchFn(
        `${baseUrl}/exa.language_server_pb.LanguageServerService/${methodName}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            [headerName]: csrf,
          },
          body: '{}',
          signal,
        }
      );

    let res = await invoke('x-antigravity-csrf-token');
    // Targeted read-only fallback for older Antigravity builds rejecting the renamed CSRF header.
    if (res && (res.status === 401 || res.status === 403)) {
      res = await invoke('x-codeium-csrf-token');
    }
    if (!res || !res.ok) return null;
    return await res.json();
  }

  async getSnapshot({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.cachedSnapshot && now - this.lastFetchedAt < this.minRefreshMs) {
      return this.cachedSnapshot;
    }
    if (this._inFlightSnapshot) {
      return this._inFlightSnapshot;
    }

    const endpoints = this.resolveEndpoints();
    if (endpoints.length === 0 || typeof this.fetchFn !== 'function') {
      return this.cachedSnapshot;
    }

    const job = (async () => {
      for (const endpoint of endpoints) {
        const endpointKey = `${endpoint.baseUrl}|${endpoint.csrf.slice(0, 8)}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1800);
        try {
          const [summarySettled, statusSettled] = await Promise.allSettled([
            this.#callRpc(endpoint.baseUrl, endpoint.csrf, 'RetrieveUserQuotaSummary', controller.signal),
            this.#callRpc(endpoint.baseUrl, endpoint.csrf, 'GetUserStatus', controller.signal),
          ]);

          const summaryData = summarySettled.status === 'fulfilled' ? summarySettled.value : null;
          const statusData = statusSettled.status === 'fulfilled' ? statusSettled.value : null;
          if (!summaryData && !statusData) {
            continue;
          }

          const dynamicCatalog = parseDynamicModelCatalog(statusData?.userStatus?.cascadeModelConfigData);
          if (statusData) this.messageModelIds = selectableIds(statusData.userStatus?.cascadeModelConfigData);
          if (dynamicCatalog) {
            this.cachedModelCatalog = dynamicCatalog;
            this.lastCatalogEndpointKey = endpointKey;
          } else if (this.lastCatalogEndpointKey && this.lastCatalogEndpointKey !== endpointKey) {
            this.cachedModelCatalog = null;
            this.lastCatalogEndpointKey = endpointKey;
          }

          const activeFamilies = this.cachedModelCatalog?.modelFamilies || MODEL_FAMILIES;
          const parsed = QuotaMonitor.parseCombined(summaryData, statusData?.userStatus, activeFamilies);
          if (parsed) {
            this.cachedSnapshot = parsed;
            this.lastFetchedAt = Date.now();
          }
          return this.cachedSnapshot;
        } catch {
          // Try next rotated endpoint candidate
        } finally {
          clearTimeout(timer);
        }
      }
      return this.cachedSnapshot;
    })();

    this._inFlightSnapshot = job;
    try {
      return await job;
    } finally {
      if (this._inFlightSnapshot === job) {
        this._inFlightSnapshot = null;
      }
    }
  }

  /**
   * Derives a clean third-party pool title from the active model catalog so the
   * UI shows "Claude" when only Claude models are currently available, while
   * automatically expanding to "Claude · GPT" (or other providers) whenever
   * additional third-party families appear in the live catalog.
   */
  static resolveThirdPartyPoolLabel(families, fallbackDisplayName = '') {
    const list = Array.isArray(families) ? families : [];
    let hasClaude = false;
    let hasGpt = false;
    const otherShortNames = [];

    for (const fam of list) {
      if (!fam || fam.provider === 'google') continue;
      const id = String(fam.id || '').toLowerCase();
      const name = String(fam.familyName || fam.shortFamily || '').toLowerCase();
      if (fam.provider === 'anthropic' || id.includes('claude') || name.includes('claude')) {
        hasClaude = true;
      } else if (id.includes('gpt') || name.includes('gpt') || fam.provider === 'openai') {
        hasGpt = true;
      } else {
        const clean = String(fam.shortFamily || fam.familyName || '').trim();
        if (clean && !otherShortNames.includes(clean)) {
          otherShortNames.push(clean);
        }
      }
    }

    const parts = [];
    if (hasClaude) parts.push('Claude');
    if (hasGpt) parts.push('GPT');
    for (const extra of otherShortNames) {
      if (!parts.includes(extra)) parts.push(extra);
    }
    if (parts.length > 0) {
      return parts.join(' · ');
    }

    const disp = String(fallbackDisplayName || '').toLowerCase();
    if (disp.includes('claude') && disp.includes('gpt')) return 'Claude · GPT';
    if (disp.includes('claude')) return 'Claude';
    if (disp.includes('gpt')) return 'GPT';
    return 'Claude · GPT';
  }

  static parseQuotaSummaryGroups(summaryPayload, thirdPartyLabel = null) {
    const groups = summaryPayload?.response?.groups || summaryPayload?.groups;
    if (!Array.isArray(groups) || groups.length === 0) return null;

    const byPoolId = new Map();
    for (const grp of groups) {
      const disp = String(grp?.displayName || '').toLowerCase();
      const buckets = Array.isArray(grp?.buckets) ? grp.buckets : [];
      if (buckets.length === 0) continue;

      const bucketIdsJoined = buckets.map((b) => String(b?.bucketId || '').toLowerCase()).join(' ');
      let poolId = null;
      let label = null;
      if (disp.includes('gemini') || bucketIdsJoined.includes('gemini')) {
        poolId = 'gemini';
        label = 'Gemini';
      } else if (
        disp.includes('claude') ||
        disp.includes('gpt') ||
        bucketIdsJoined.includes('3p-')
      ) {
        poolId = 'claude_gpt';
        label = thirdPartyLabel || QuotaMonitor.resolveThirdPartyPoolLabel(null, grp?.displayName);
      } else {
        continue;
      }

      const fiveHBucket = buckets.find(
        (b) => b?.window === '5h' || String(b?.bucketId || '').endsWith('-5h')
      );
      const weeklyBucket = buckets.find(
        (b) => b?.window === 'weekly' || String(b?.bucketId || '').endsWith('-weekly')
      );

      const fiveHFrac = clampFraction(fiveHBucket?.remainingFraction);
      const weeklyFrac = clampFraction(weeklyBucket?.remainingFraction);
      if (fiveHFrac === null && weeklyFrac === null) continue;

      const primaryFrac = fiveHFrac !== null ? fiveHFrac : weeklyFrac;
      const remainingFraction = Number(primaryFrac.toFixed(4));
      const remainingPercent = Math.round(primaryFrac * 100);
      const resetTime = fiveHFrac !== null
        ? (fiveHBucket?.resetTime ? String(fiveHBucket.resetTime) : null)
        : (weeklyBucket?.resetTime ? String(weeklyBucket.resetTime) : null);

      const weeklyFraction = weeklyFrac !== null ? Number(weeklyFrac.toFixed(4)) : null;
      const weeklyPercent = weeklyFrac !== null ? Math.round(weeklyFrac * 100) : null;
      const weeklyResetTime = weeklyBucket?.resetTime ? String(weeklyBucket.resetTime) : null;

      byPoolId.set(poolId, {
        id: poolId,
        label,
        remainingFraction,
        remainingPercent,
        resetTime,
        weeklyFraction,
        weeklyPercent,
        weeklyResetTime,
        windowType: detectWindowType(remainingPercent, resetTime, weeklyPercent),
      });
    }

    return byPoolId.size > 0 ? byPoolId : null;
  }

  static parseCombined(summaryPayload, userStatus, families = MODEL_FAMILIES) {
    const activeFamilies =
      parseDynamicModelCatalog(userStatus?.cascadeModelConfigData)?.modelFamilies ||
      (Array.isArray(families) && families.length > 0 ? families : MODEL_FAMILIES);
    const thirdPartyLabel = QuotaMonitor.resolveThirdPartyPoolLabel(activeFamilies);
    const summaryPools = QuotaMonitor.parseQuotaSummaryGroups(summaryPayload, thirdPartyLabel);
    const statusParsed = QuotaMonitor.parseUserStatus(userStatus, activeFamilies);

    if (!summaryPools && !statusParsed) return null;

    if (!summaryPools) {
      return statusParsed;
    }

    const pools = [];
    for (const key of ['gemini', 'claude_gpt']) {
      if (summaryPools.has(key)) {
        pools.push(summaryPools.get(key));
      } else {
        const fallback = statusParsed?.pools?.find((p) => p.id === key);
        if (fallback) pools.push(fallback);
      }
    }

    const byModelId = { ...(statusParsed?.byModelId || {}) };
    for (const fam of activeFamilies) {
      const poolKey = fam.provider === 'anthropic' || fam.provider === 'oss' ? 'claude_gpt' : 'gemini';
      const pool = summaryPools.get(poolKey);
      if (!pool) continue;
      const usePoolPrimary = pool.remainingFraction !== null && pool.remainingFraction !== undefined;
      for (const variant of fam.variants) {
        const existing = byModelId[variant.id];
        byModelId[variant.id] = {
          id: variant.id,
          label: variant.displayName,
          remainingFraction: usePoolPrimary ? pool.remainingFraction : (existing?.remainingFraction ?? null),
          remainingPercent: usePoolPrimary ? pool.remainingPercent : (existing?.remainingPercent ?? null),
          resetTime: usePoolPrimary ? pool.resetTime : (existing?.resetTime ?? null),
          weeklyFraction: pool.weeklyFraction,
          weeklyPercent: pool.weeklyPercent,
          weeklyResetTime: pool.weeklyResetTime,
          windowType: pool.windowType,
        };
      }
    }

    const rawTier = userStatus?.userTier?.name ? String(userStatus.userTier.name) : null;
    return {
      tierName: statusParsed?.tierName || rawTier,
      pools,
      byModelId,
      updatedAt: new Date().toISOString(),
    };
  }

  static parseUserStatus(userStatus, families = MODEL_FAMILIES) {
    if (!userStatus || typeof userStatus !== 'object') return null;
    const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
    if (!Array.isArray(configs) || configs.length === 0) return null;

    const activeFamilies =
      parseDynamicModelCatalog(userStatus?.cascadeModelConfigData)?.modelFamilies ||
      (Array.isArray(families) && families.length > 0 ? families : MODEL_FAMILIES);
    const thirdPartyLabel = QuotaMonitor.resolveThirdPartyPoolLabel(activeFamilies);

    const rawByModelIdLower = new Map();
    const rawByLabelLower = new Map();
    for (const cfg of configs) {
      const label = String(cfg?.label || '').trim();
      const modelId = typeof cfg?.modelId === 'string' ? cfg.modelId.trim() : '';
      const frac = clampFraction(cfg?.quotaInfo?.remainingFraction);
      if ((!label && !modelId) || frac === null) continue;
      const resetTime = cfg?.quotaInfo?.resetTime ? String(cfg.quotaInfo.resetTime) : null;
      const entry = {
        label: label || modelId,
        remainingFraction: Number(frac.toFixed(4)),
        remainingPercent: Math.round(frac * 100),
        resetTime,
      };
      if (modelId) rawByModelIdLower.set(modelId.toLowerCase(), entry);
      if (label) rawByLabelLower.set(label.toLowerCase(), entry);
    }
    if (rawByModelIdLower.size === 0 && rawByLabelLower.size === 0) return null;

    const byModelId = {};
    let geminiRepresentative = null;
    let claudeGptRepresentative = null;

    for (const fam of activeFamilies) {
      for (const variant of fam.variants) {
        const hit =
          rawByModelIdLower.get(variant.id.toLowerCase()) ||
          rawByLabelLower.get(variant.displayName.toLowerCase());
        if (!hit) continue;
        const windowType = detectWindowType(hit.remainingPercent, hit.resetTime);
        const entry = {
          id: variant.id,
          label: variant.displayName,
          remainingFraction: hit.remainingFraction,
          remainingPercent: hit.remainingPercent,
          resetTime: hit.resetTime,
          weeklyFraction: null,
          weeklyPercent: null,
          weeklyResetTime: null,
          windowType,
        };
        byModelId[variant.id] = entry;
        if (fam.provider === 'google' && !geminiRepresentative) {
          geminiRepresentative = {
            id: 'gemini',
            label: 'Gemini',
            remainingFraction: hit.remainingFraction,
            remainingPercent: hit.remainingPercent,
            resetTime: hit.resetTime,
            weeklyFraction: null,
            weeklyPercent: null,
            weeklyResetTime: null,
            windowType,
          };
        } else if ((fam.provider === 'anthropic' || fam.provider === 'oss') && !claudeGptRepresentative) {
          claudeGptRepresentative = {
            id: 'claude_gpt',
            label: thirdPartyLabel,
            remainingFraction: hit.remainingFraction,
            remainingPercent: hit.remainingPercent,
            resetTime: hit.resetTime,
            weeklyFraction: null,
            weeklyPercent: null,
            weeklyResetTime: null,
            windowType,
          };
        }
      }
    }

    const pools = [];
    if (geminiRepresentative) pools.push(geminiRepresentative);
    if (claudeGptRepresentative) pools.push(claudeGptRepresentative);

    if (pools.length === 0) {
      const first = rawByModelIdLower.values().next().value || rawByLabelLower.values().next().value;
      if (first) {
        pools.push({
          id: 'default',
          label: 'Gemini',
          remainingFraction: first.remainingFraction,
          remainingPercent: first.remainingPercent,
          resetTime: first.resetTime,
          weeklyFraction: null,
          weeklyPercent: null,
          weeklyResetTime: null,
          windowType: detectWindowType(first.remainingPercent, first.resetTime),
        });
      }
    }

    return {
      tierName: userStatus?.userTier?.name ? String(userStatus.userTier.name) : null,
      pools,
      byModelId,
      updatedAt: new Date().toISOString(),
    };
  }
}
