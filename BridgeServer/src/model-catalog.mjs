/**
 * ModelCatalog — Antigravity 2.0 Model & Thinking Effort catalog.
 * Combines live dynamic `GetUserStatus.cascadeModelConfigData` parsing with a
 * static offline fallback, plus bidirectional lookup for transcript `step.model`,
 * `<USER_SETTINGS_CHANGE>` display names, and model tier aliases.
 */
import { createHash } from 'node:crypto';
import { safeTruncate } from './unicode-safe.mjs';

export const MODEL_FAMILIES = [
  {
    familyId: 'gemini-4-neon',
    familyName: 'Gemini 4 Neon',
    shortFamily: 'Neon',
    provider: 'google',
    variants: [
      { id: 'gemini-4-neon-low', thinking: 'low', thinkingLabel: 'Low', displayName: 'Gemini 4 Neon (Low)', shortLabel: 'Neon · Low' },
      { id: 'gemini-4-neon-medium', thinking: 'medium', thinkingLabel: 'Medium', displayName: 'Gemini 4 Neon (Medium)', shortLabel: 'Neon · Med' },
      { id: 'gemini-4-neon-high', thinking: 'high', thinkingLabel: 'High', displayName: 'Gemini 4 Neon (High)', shortLabel: 'Neon · High' },
      { id: 'gemini-4-neon-xhigh', thinking: 'xhigh', thinkingLabel: 'XHigh', displayName: 'Gemini 4 Neon (XHigh)', shortLabel: 'Neon · XHigh' },
    ],
  },
  {
    familyId: 'gemini-4-carbon',
    familyName: 'Gemini 4 Carbon',
    shortFamily: 'Carbon',
    provider: 'google',
    variants: [
      { id: 'gemini-4-carbon-low', thinking: 'low', thinkingLabel: 'Low', displayName: 'Gemini 4 Carbon (Low)', shortLabel: 'Carbon · Low' },
      { id: 'gemini-4-carbon-medium', thinking: 'medium', thinkingLabel: 'Medium', displayName: 'Gemini 4 Carbon (Medium)', shortLabel: 'Carbon · Med' },
      { id: 'gemini-4-carbon-high', thinking: 'high', thinkingLabel: 'High', displayName: 'Gemini 4 Carbon (High)', shortLabel: 'Carbon · High' },
    ],
  },
  {
    familyId: 'gemini-4-hydrogen',
    familyName: 'Gemini 4 Hydrogen',
    shortFamily: 'Hydrogen',
    provider: 'google',
    variants: [
      { id: 'gemini-4-hydrogen-low', thinking: 'low', thinkingLabel: 'Low', displayName: 'Gemini 4 Hydrogen (Low)', shortLabel: 'Hydrogen · Low' },
      { id: 'gemini-4-hydrogen-medium', thinking: 'medium', thinkingLabel: 'Medium', displayName: 'Gemini 4 Hydrogen (Medium)', shortLabel: 'Hydrogen · Med' },
      { id: 'gemini-4-hydrogen-high', thinking: 'high', thinkingLabel: 'High', displayName: 'Gemini 4 Hydrogen (High)', shortLabel: 'Hydrogen · High' },
      { id: 'gemini-4-hydrogen-xhigh', thinking: 'xhigh', thinkingLabel: 'XHigh', displayName: 'Gemini 4 Hydrogen (XHigh)', shortLabel: 'Hydrogen · XHigh' },
    ],
  },
  {
    familyId: 'gemini-4-argon',
    familyName: 'Gemini 4 Argon',
    shortFamily: 'Argon',
    provider: 'google',
    variants: [
      { id: 'gemini-4-argon-low', thinking: 'low', thinkingLabel: 'Low', displayName: 'Gemini 4 Argon (Low)', shortLabel: 'Argon · Low' },
      { id: 'gemini-4-argon-medium', thinking: 'medium', thinkingLabel: 'Medium', displayName: 'Gemini 4 Argon (Medium)', shortLabel: 'Argon · Med' },
      { id: 'gemini-4-argon-high', thinking: 'high', thinkingLabel: 'High', displayName: 'Gemini 4 Argon (High)', shortLabel: 'Argon · High' },
    ],
  },
  {
    familyId: 'orchestrator',
    familyName: 'Orchestrator',
    shortFamily: 'Orchestrator',
    provider: 'google',
    variants: [
      { id: 'gemini-pro-orchestrator-neon', thinking: 'high', thinkingLabel: 'Neon', displayName: 'Orchestrator (Neon)', shortLabel: 'Orch · Neon' },
      { id: 'gemini-pro-orchestrator', thinking: 'high', thinkingLabel: 'Carbon', displayName: 'Orchestrator (Carbon)', shortLabel: 'Orch · Carbon' },
      { id: 'gemini-pro-orchestrator-argon', thinking: 'high', thinkingLabel: 'Argon', displayName: 'Orchestrator (Argon)', shortLabel: 'Orch · Argon' },
    ],
  },
  {
    familyId: 'gemini-3.8-flash',
    familyName: 'Gemini 3.8 Flash',
    shortFamily: '3.8 Flash',
    provider: 'google',
    variants: [
      { id: 'gemini-3.8-flash-low', thinking: 'low', thinkingLabel: 'Low', displayName: 'Gemini 3.8 Flash (Low)', shortLabel: 'Flash · Low' },
      { id: 'gemini-3.8-flash-medium', thinking: 'medium', thinkingLabel: 'Medium', displayName: 'Gemini 3.8 Flash (Medium)', shortLabel: 'Flash · Med' },
      { id: 'gemini-3.8-flash-high', thinking: 'high', thinkingLabel: 'High', displayName: 'Gemini 3.8 Flash (High)', shortLabel: 'Flash · High' },
    ],
  },
  {
    familyId: 'claude-opus-5-5',
    familyName: 'Claude Opus 5.5',
    shortFamily: 'Opus 5.5',
    provider: 'anthropic',
    variants: [
      { id: 'claude-opus-5-5-low', thinking: 'low', thinkingLabel: 'Low', displayName: 'Claude Opus 5.5 (Low)', shortLabel: 'Opus · Low' },
      { id: 'claude-opus-5-5-medium', thinking: 'medium', thinkingLabel: 'Medium', displayName: 'Claude Opus 5.5 (Medium)', shortLabel: 'Opus · Med' },
      { id: 'claude-opus-5-5-high', thinking: 'high', thinkingLabel: 'High', displayName: 'Claude Opus 5.5 (High)', shortLabel: 'Opus · High' },
    ],
  },
  {
    familyId: 'claude-sonnet-5-5',
    familyName: 'Claude Sonnet 5.5',
    shortFamily: 'Sonnet 5.5',
    provider: 'anthropic',
    variants: [
      { id: 'claude-sonnet-5-5-low', thinking: 'low', thinkingLabel: 'Low', displayName: 'Claude Sonnet 5.5 (Low)', shortLabel: 'Sonnet · Low' },
      { id: 'claude-sonnet-5-5-medium', thinking: 'medium', thinkingLabel: 'Medium', displayName: 'Claude Sonnet 5.5 (Medium)', shortLabel: 'Sonnet · Med' },
      { id: 'claude-sonnet-5-5-high', thinking: 'high', thinkingLabel: 'High', displayName: 'Claude Sonnet 5.5 (High)', shortLabel: 'Sonnet · High' },
    ],
  },
  {
    familyId: 'gpt-oss-120b',
    familyName: 'GPT-OSS 120B',
    shortFamily: 'GPT-OSS',
    provider: 'oss',
    variants: [
      { id: 'gpt-oss-120b-medium', thinking: 'medium', thinkingLabel: 'Medium', displayName: 'GPT-OSS 120B (Medium)', shortLabel: 'GPT-OSS · Med' },
    ],
  },
];

const BY_ID = new Map();
const BY_DISPLAY_LOWER = new Map();

for (const fam of MODEL_FAMILIES) {
  for (const v of fam.variants) {
    const record = {
      ...v,
      familyId: fam.familyId,
      familyName: fam.familyName,
      shortFamily: fam.shortFamily,
      provider: fam.provider,
    };
    BY_ID.set(v.id.toLowerCase(), record);
    BY_DISPLAY_LOWER.set(v.displayName.toLowerCase(), record);
  }
}

function inferProvider(modelId, label) {
  const s = `${modelId || ''} ${label || ''}`.toLowerCase();
  if (s.includes('claude') || s.includes('opus') || s.includes('sonnet') || s.includes('haiku')) {
    return 'anthropic';
  }
  if (s.includes('gpt') || s.includes('openai') || s.includes('oss')) {
    return 'oss';
  }
  return 'google';
}

function shortenFamilyName(familyName) {
  const clean = String(familyName || '').trim();
  if (/^gemini\s+4\s+/i.test(clean)) return clean.replace(/^gemini\s+4\s+/i, '');
  if (/^gemini\s+/i.test(clean)) return clean.replace(/^gemini\s+/i, '');
  if (/^claude\s+/i.test(clean)) return clean.replace(/^claude\s+/i, '');
  if (/^gpt-oss\b/i.test(clean)) return 'GPT-OSS';
  if (/^orchestrator\b/i.test(clean)) return 'Orchestrator';
  return clean.length > 14 ? safeTruncate(clean, 14) : clean;
}

function shortenThinkingLabel(thinkingLabel) {
  const clean = String(thinkingLabel || '').trim();
  if (/^medium$/i.test(clean)) return 'Med';
  return clean || 'High';
}

function parseLabelParts(label) {
  const clean = String(label || '').trim();
  const paren = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(clean);
  if (paren) {
    return {
      familyName: paren[1].trim(),
      thinkingLabel: paren[2].trim(),
    };
  }
  return {
    familyName: clean,
    thinkingLabel: 'Default',
  };
}

function slugifyFamily(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'custom';
}

const THINKING_ORDER = new Map([
  ['low', 0],
  ['medium', 1],
  ['med', 1],
  ['high', 2],
  ['xhigh', 3],
  ['neon', 0],
  ['carbon', 1],
  ['argon', 2],
]);

function thinkingSortRank(thinking) {
  const key = String(thinking || '').toLowerCase();
  return THINKING_ORDER.has(key) ? THINKING_ORDER.get(key) : 99;
}

export function computeModelCatalogRevision(modelFamilies, defaultModelId = null) {
  const payload = JSON.stringify({
    defaultModelId: defaultModelId || null,
    families: (modelFamilies || []).map((f) => ({
      id: f.familyId,
      name: f.familyName,
      provider: f.provider,
      tag: f.tagTitle || null,
      variants: (f.variants || []).map((v) => ({
        id: v.id,
        name: v.displayName,
        tag: v.tagTitle || null,
        desc: v.tagDescription || null,
      })),
    })),
  });
  return createHash('sha1').update(payload).digest('hex').slice(0, 12);
}

/**
 * Parse live `cascadeModelConfigData` returned by Antigravity `GetUserStatus` /
 * `GetCascadeModelConfigData` into Levity's `ModelFamilyOption[]` format.
 * Preserves ALL selectable configs (even those without `quotaInfo`) and extracts
 * official `tagTitle` (`New` / `Leaving Soon` / `Notice`), `tagDescription`,
 * and `defaultModelId`.
 */
export function parseDynamicModelCatalog(cascadeModelConfigData) {
  const configs = cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs) || configs.length === 0) return null;

  const groupedMeta =
    cascadeModelConfigData?.groupedModels && typeof cascadeModelConfigData.groupedModels === 'object'
      ? cascadeModelConfigData.groupedModels
      : {};
  const defaultRef = cascadeModelConfigData?.defaultOverrideModelConfig?.modelOrAlias || null;
  const defaultModelRef = typeof defaultRef?.model === 'string' && defaultRef.model.trim() ? defaultRef.model.trim() : null;
  const defaultAliasRef = typeof defaultRef?.alias === 'string' && defaultRef.alias.trim() ? defaultRef.alias.trim() : null;

  const familyOrder = [];
  const familyMap = new Map();
  const modelKeys = new Map();
  let defaultModelId = null;

  for (const cfg of configs) {
    if (cfg?.disabled === true) continue;
    const label = String(cfg?.label || '').trim();
    if (!label) continue;

    const rawModelId = typeof cfg?.modelId === 'string' ? cfg.modelId.trim() : '';
    const placeholderId = typeof cfg?.modelOrAlias?.model === 'string' ? cfg.modelOrAlias.model.trim() : '';
    const aliasId = typeof cfg?.modelOrAlias?.alias === 'string' ? cfg.modelOrAlias.alias.trim() : '';
    const staticById = rawModelId ? BY_ID.get(rawModelId.toLowerCase()) : null;
    const staticByLabel = BY_DISPLAY_LOWER.get(label.toLowerCase()) || null;
    const staticMatch = staticById || staticByLabel;

    const resolvedId = rawModelId || staticMatch?.id || slugifyFamily(label);
    if (!resolvedId) continue;
    // Internal keys are valid only within this exact live catalog. Never infer
    // them from a static label, or choose among conflicting mappings.
    for (const key of [placeholderId, aliasId]) {
      if (!rawModelId || !key) continue;
      modelKeys.set(key, modelKeys.has(key) && modelKeys.get(key) !== rawModelId ? null : rawModelId);
    }

    if (
      (defaultModelRef && placeholderId && placeholderId === defaultModelRef) ||
      (defaultAliasRef && ((aliasId && aliasId === defaultAliasRef) || resolvedId === defaultAliasRef || placeholderId === defaultAliasRef))
    ) {
      defaultModelId = resolvedId;
    }

    const parsedParts = parseLabelParts(label);
    let familyId = staticMatch?.familyId || '';
    let familyName = staticMatch?.familyName || parsedParts.familyName;
    let shortFamily = staticMatch?.shortFamily || shortenFamilyName(familyName);
    let thinkingLabel = staticMatch?.thinkingLabel || parsedParts.thinkingLabel;
    let thinking = staticMatch?.thinking || thinkingLabel.toLowerCase();

    if (!familyId) {
      // Match against official `groupedModels` keys if present
      for (const [gKey, gVal] of Object.entries(groupedMeta)) {
        if (resolvedId === gKey || resolvedId.startsWith(`${gKey}-`)) {
          familyId = gKey;
          if (typeof gVal?.displayName === 'string' && gVal.displayName.trim()) {
            familyName = gVal.displayName.trim();
            shortFamily = shortenFamilyName(familyName);
          }
          break;
        }
      }
      if (!familyId) {
        familyId = slugifyFamily(familyName);
      }
    }

    const provider = staticMatch?.provider || inferProvider(resolvedId, label);
    const shortLabel =
      staticMatch?.shortLabel ||
      `${familyId === 'orchestrator' ? 'Orch' : shortFamily} · ${shortenThinkingLabel(thinkingLabel)}`;

    const tagTitle = typeof cfg?.tagTitle === 'string' && cfg.tagTitle.trim() ? cfg.tagTitle.trim() : undefined;
    const tagDescription =
      typeof cfg?.tagDescription === 'string' && cfg.tagDescription.trim() ? cfg.tagDescription.trim() : undefined;

    if (!familyMap.has(familyId)) {
      const famObj = {
        familyId,
        familyName,
        shortFamily,
        provider,
        ...(tagTitle ? { tagTitle } : {}),
        ...(tagDescription ? { tagDescription } : {}),
        variants: [],
      };
      familyMap.set(familyId, famObj);
      familyOrder.push(familyId);
    }

    const family = familyMap.get(familyId);
    if (family.variants.some((v) => v.id === resolvedId)) continue;
    if (!family.tagTitle && tagTitle) family.tagTitle = tagTitle;
    if (!family.tagDescription && tagDescription) family.tagDescription = tagDescription;

    family.variants.push({
      id: resolvedId,
      thinking,
      thinkingLabel,
      displayName: label,
      shortLabel,
      ...(tagTitle ? { tagTitle } : {}),
      ...(tagDescription ? { tagDescription } : {}),
    });
  }

  const variantSortRank = (v) => {
    const labelKey = String(v?.thinkingLabel || '').trim().toLowerCase();
    if (labelKey && THINKING_ORDER.has(labelKey)) return THINKING_ORDER.get(labelKey);
    return thinkingSortRank(v?.thinking);
  };
  const modelFamilies = [];
  for (const fid of familyOrder) {
    const fam = familyMap.get(fid);
    if (!fam || fam.variants.length === 0) continue;
    fam.variants.sort((a, b) => variantSortRank(a) - variantSortRank(b));
    modelFamilies.push(fam);
  }

  if (modelFamilies.length === 0) return null;

  if (!defaultModelId) {
    const preferred =
      modelFamilies.flatMap((f) => f.variants).find((v) => v.id === 'gemini-4-neon-high') ||
      modelFamilies[0].variants[modelFamilies[0].variants.length - 1] ||
      modelFamilies[0].variants[0];
    defaultModelId = preferred?.id || null;
  }

  return {
    modelFamilies,
    modelKeys,
    defaultModelId,
    revision: computeModelCatalogRevision(modelFamilies, defaultModelId),
  };
}

export function lookupModelInfo(raw, dynamicFamilies = null, defaultModelId = null) {
  if (!raw || typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!clean || clean === 'inherit' || clean === 'default' || clean === 'None') return null;
  const lower = clean.toLowerCase();

  if (Array.isArray(dynamicFamilies) && dynamicFamilies.length > 0) {
    for (const fam of dynamicFamilies) {
      for (const v of fam.variants || []) {
        if (v.id.toLowerCase() === lower || v.displayName.toLowerCase() === lower) {
          return {
            ...v,
            familyId: fam.familyId,
            familyName: fam.familyName,
            shortFamily: fam.shortFamily,
            provider: fam.provider,
          };
        }
      }
    }
  }

  if (BY_ID.has(lower)) return BY_ID.get(lower);
  if (BY_DISPLAY_LOWER.has(lower)) return BY_DISPLAY_LOWER.get(lower);

  if (lower === 'pro') {
    if (defaultModelId) {
      const fromDefault = lookupModelInfo(defaultModelId, dynamicFamilies, null);
      if (fromDefault) return fromDefault;
    }
    return BY_ID.get('gemini-4-neon-high') || BY_ID.get('gemini-4-carbon-high') || null;
  }
  if (lower === 'flash') return BY_ID.get('gemini-3.8-flash-high') || null;
  if (lower === 'flash_lite') return BY_ID.get('gemini-3.8-flash-low') || null;

  return {
    id: clean,
    thinking: 'high',
    thinkingLabel: 'Default',
    displayName: clean,
    shortLabel: clean.length > 18 ? safeTruncate(clean, 18) : clean,
    familyId: 'custom',
    familyName: clean,
    shortFamily: clean,
    provider: inferProvider(clean, clean),
  };
}

/**
 * Returns true for Antigravity's non-selectable internal Orchestrator worker IDs
 * (e.g. `gemini-flash-worker-agy` / `M669`) that are NOT present in the live or
 * static selectable catalog. Never matches a model exposed in `dynamicFamilies`.
 */
export function isInternalOrchestratorWorkerModel(rawOrInfo, dynamicFamilies = null) {
  const raw =
    typeof rawOrInfo === 'string'
      ? rawOrInfo
      : rawOrInfo && typeof rawOrInfo === 'object'
        ? rawOrInfo.id || rawOrInfo.familyName || ''
        : '';
  if (!raw || typeof raw !== 'string') return false;
  const clean = raw.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!clean) return false;
  const lower = clean.toLowerCase();
  if (Array.isArray(dynamicFamilies) && dynamicFamilies.length > 0) {
    for (const fam of dynamicFamilies) {
      for (const v of fam?.variants || []) {
        if (v?.id?.toLowerCase() === lower || v?.displayName?.toLowerCase() === lower) {
          return false;
        }
      }
    }
  }
  if (BY_ID.has(lower) || BY_DISPLAY_LOWER.has(lower)) return false;
  return /(?:^|[-_])worker(?:[-_]|$)/i.test(lower);
}

/**
 * Returns true for faster executor-tier models that Antigravity Orchestrator
 * commonly offloads routine steps to (`Gemini Helium`, `Gemini Hydrogen`,
 * `Flash`, `Claude Sonnet`, or internal `*-worker-*` models). Used to prefer
 * the turn's planner model when resolving an active Orchestrator session's primary model.
 */
export function isOrchestratorExecutorModel(info, dynamicFamilies = null) {
  if (!info || typeof info !== 'object') return false;
  if (isInternalOrchestratorWorkerModel(info, dynamicFamilies)) return true;
  const key = `${info.familyId || ''} ${info.id || ''} ${info.shortFamily || ''}`.toLowerCase();
  return /\b(?:helium|hydrogen|flash|sonnet)\b|gemini-helium|gemini-4-hydrogen|gemini-3\.\d+-flash|claude-sonnet/.test(key);
}

const STATIC_ORCH_VARIANTS =
  MODEL_FAMILIES.find((f) => f && f.familyId === 'orchestrator')?.variants || [];

function matchOrchestratorPresetVariant(variants, plannerInfo) {
  if (!Array.isArray(variants) || variants.length === 0 || !plannerInfo) return null;
  const shortLower = String(plannerInfo.shortFamily || '').trim().toLowerCase();
  const familyLower = String(plannerInfo.familyId || '').trim().toLowerCase();
  const thinkingLower = String(plannerInfo.thinking || '').trim().toLowerCase();
  return (
    variants.find((v) => {
      const labelLower = String(v?.thinkingLabel || '').trim().toLowerCase();
      if (!labelLower) return false;
      const familyMatches =
        shortLower === labelLower ||
        familyLower === labelLower ||
        familyLower.endsWith(`-${labelLower}`);
      if (!familyMatches) return false;
      if (labelLower === 'neon') {
        return thinkingLower === 'high' || thinkingLower === 'xhigh' || thinkingLower === '';
      }
      return thinkingLower === 'high' || thinkingLower === '';
    }) || null
  );
}

/**
 * Promotes a resolved planner model into its corresponding Antigravity
 * Orchestrator representation when `plan_execute` is active on a conversation.
 *
 * - Matches live/static preset Orchestrator variants (e.g. `Gemini Carbon` ->
 *   `gemini-pro-orchestrator` / `Orch · Carbon`, `Gemini Neon` ->
 *   `gemini-pro-orchestrator-neon` / `Orch · Neon`).
 * - For custom Desktop Orchestrator planners without a matching preset ID
 *   (e.g. `Claude Opus 5.5`), returns a display-only custom Orchestrator record
 *   (`id: null`, `isCustomOrchestrator: true`, `orchestratorPlannerModelId`) so
 *   mobile displays Orchestrator accurately and avoids clobbering Desktop with
 *   a non-Orchestrator `--model=` override.
 */
export function resolveOrchestratorModelInfo(
  plannerInfo,
  dynamicFamilies = null,
  { allowCustomPlanner = true } = {}
) {
  if (!plannerInfo || typeof plannerInfo !== 'object') return null;
  if (plannerInfo.familyId === 'orchestrator') {
    return {
      ...plannerInfo,
      isCustomOrchestrator: false,
      orchestratorPlannerModelId: plannerInfo.orchestratorPlannerModelId || plannerInfo.id || null,
    };
  }

  // If the only observed model is an uncorroborated executor-tier step (not confirmed by
  // authoritative `executor_metadata` or an earlier planner step), or an internal non-selectable
  // worker model (e.g. `gemini-flash-worker-agy`), surface clean Orchestrator display and fail
  // closed (`isCustomOrchestrator: false`) so offload never bypasses retirement.
  if (!allowCustomPlanner || isInternalOrchestratorWorkerModel(plannerInfo, dynamicFamilies)) {
    return {
      id: null,
      thinking: 'high',
      thinkingLabel: 'Orchestrator',
      displayName: 'Orchestrator',
      shortLabel: 'Orchestrator',
      familyId: 'orchestrator',
      familyName: 'Orchestrator',
      shortFamily: 'Orchestrator',
      provider: 'google',
      isCustomOrchestrator: false,
      orchestratorPlannerModelId: null,
    };
  }

  const hasLiveCatalog = Array.isArray(dynamicFamilies) && dynamicFamilies.length > 0;
  const activeFamilies = hasLiveCatalog ? dynamicFamilies : MODEL_FAMILIES;
  const orchFamily = activeFamilies.find((f) => f && f.familyId === 'orchestrator');

  // If the live catalog is present and exposes NO Orchestrator family at all (e.g. account/tier
  // without Orchestrator access), fail closed rather than allowing custom Orchestrator sends.
  if (hasLiveCatalog && (!orchFamily || !Array.isArray(orchFamily.variants) || orchFamily.variants.length === 0)) {
    const baseShort = String(plannerInfo.shortFamily || plannerInfo.familyName || plannerInfo.displayName || '').trim() || 'Custom';
    const effort = String(plannerInfo.thinkingLabel || '').trim();
    const effortSuffix = effort && effort.toLowerCase() !== 'default' ? ` (${effort})` : '';
    return {
      id: null,
      thinking: plannerInfo.thinking || 'high',
      thinkingLabel: baseShort,
      displayName: `Orchestrator · ${baseShort}${effortSuffix}`,
      shortLabel: `Orch · ${baseShort}`,
      familyId: 'orchestrator',
      familyName: 'Orchestrator',
      shortFamily: 'Orchestrator',
      provider: plannerInfo.provider || 'google',
      isCustomOrchestrator: false,
      orchestratorPlannerModelId: null,
    };
  }

  // Match preset Orchestrator variants ONLY when the planner effort matches the preset tier:
  // - Orchestrator (Carbon) -> Carbon (High)
  // - Orchestrator (Neon) -> Neon (High / XHigh)
  // - Orchestrator (Argon) -> Argon (High)
  // Custom effort overrides (e.g. Carbon Low / Medium) preserve Desktop via custom Orchestrator.
  if (orchFamily && Array.isArray(orchFamily.variants) && orchFamily.variants.length > 0) {
    const matched = matchOrchestratorPresetVariant(orchFamily.variants, plannerInfo);
    if (matched) {
      return {
        ...matched,
        familyId: orchFamily.familyId,
        familyName: orchFamily.familyName,
        shortFamily: orchFamily.shortFamily,
        provider: orchFamily.provider,
        isCustomOrchestrator: false,
        orchestratorPlannerModelId: plannerInfo.id || null,
      };
    }
    // If a known static preset (e.g. Orchestrator Carbon) was specifically retired from the live
    // Orchestrator family while another preset (e.g. Neon) remains, fail closed rather than
    // silently reclassifying the retired preset as a custom Orchestrator combination.
    if (hasLiveCatalog && matchOrchestratorPresetVariant(STATIC_ORCH_VARIANTS, plannerInfo)) {
      const baseShort = String(plannerInfo.shortFamily || plannerInfo.familyName || plannerInfo.displayName || '').trim() || 'Custom';
      const effort = String(plannerInfo.thinkingLabel || '').trim();
      const effortSuffix = effort && effort.toLowerCase() !== 'default' ? ` (${effort})` : '';
      return {
        id: null,
        thinking: plannerInfo.thinking || 'high',
        thinkingLabel: baseShort,
        displayName: `Orchestrator · ${baseShort}${effortSuffix}`,
        shortLabel: `Orch · ${baseShort}`,
        familyId: 'orchestrator',
        familyName: 'Orchestrator',
        shortFamily: 'Orchestrator',
        provider: plannerInfo.provider || 'google',
        isCustomOrchestrator: false,
        orchestratorPlannerModelId: null,
      };
    }
  }

  const baseShort = String(plannerInfo.shortFamily || plannerInfo.familyName || plannerInfo.displayName || '').trim() || 'Custom';
  const effort = String(plannerInfo.thinkingLabel || '').trim();
  const effortSuffix = effort && effort.toLowerCase() !== 'default' ? ` (${effort})` : '';
  return {
    id: null,
    thinking: plannerInfo.thinking || 'high',
    thinkingLabel: baseShort,
    displayName: `Orchestrator · ${baseShort}${effortSuffix}`,
    shortLabel: `Orch · ${baseShort}`,
    familyId: 'orchestrator',
    familyName: 'Orchestrator',
    shortFamily: 'Orchestrator',
    provider: plannerInfo.provider || 'google',
    isCustomOrchestrator: true,
    orchestratorPlannerModelId: plannerInfo.id || null,
  };
}
