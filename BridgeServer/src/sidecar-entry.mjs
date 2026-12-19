/**
 * Sidecar Entry — Boots the Levity Bridge Server (:19818), loads optional
 * local host configuration (`~/.gemini/antigravity/antigravityz/config.json`),
 * mounts optional trusted local host extensions, and registers the official
 * Antigravity Auxiliary Pane pairing dashboard.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AgentController } from './agent-controller.mjs';
import { ApnsPusher } from './apns-pusher.mjs';
import { BrainScanner } from './brain-scanner.mjs';
import { BridgeServer } from './bridge-server.mjs';
import { MetaStore } from './meta-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const auxDir = join(__dirname, 'aux-pane');

function assertOwnedAndNonGroupWorldWritable(targetPath, label, { disallowSymlink = false } = {}) {
  const lst = lstatSync(targetPath);
  if (disallowSymlink && lst.isSymbolicLink()) {
    throw new Error(`${label} must not be a symbolic link: ${targetPath}`);
  }
  const st = disallowSymlink ? lst : statSync(targetPath);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${label} must be owned by the current user (uid ${process.getuid()}): ${targetPath}`);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error(`${label} must not be group- or world-writable (mode ${(st.mode & 0o777).toString(8)}): ${targetPath}`);
  }
  return st;
}

export function loadHostConfig(stateDir) {
  const cfgPath = join(stateDir, 'config.json');
  let raw;
  try {
    raw = readFileSync(cfgPath, 'utf-8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {};
    }
    throw new Error(
      `Host config at ${cfgPath} exists but is unreadable (${err?.code || err?.message || 'read_error'}); refusing to fall back to public defaults.`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Host config at ${cfgPath} contains invalid JSON (${err?.message || 'parse_error'}); refusing to fall back to public defaults.`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Host config at ${cfgPath} must be a JSON object; refusing to fall back to public defaults.`
    );
  }
  if (parsed.apns !== undefined) {
    if (!parsed.apns || typeof parsed.apns !== 'object' || Array.isArray(parsed.apns)) {
      throw new Error(
        `Host config at ${cfgPath} has invalid "apns" field (must be a JSON object); refusing to fall back to public defaults.`
      );
    }
    if (
      parsed.apns.transport !== undefined &&
      (typeof parsed.apns.transport !== 'string' || !parsed.apns.transport.trim())
    ) {
      throw new Error(
        `Host config at ${cfgPath} has invalid "apns.transport" (must be a non-empty string); refusing to fall back to public defaults.`
      );
    }
    if (parsed.apns.requireDirect !== undefined && typeof parsed.apns.requireDirect !== 'boolean') {
      throw new Error(
        `Host config at ${cfgPath} has invalid "apns.requireDirect" (must be a boolean); refusing to fall back to public defaults.`
      );
    }
  }
  if (parsed.blockedResourcePaths !== undefined) {
    if (
      !Array.isArray(parsed.blockedResourcePaths) ||
      !parsed.blockedResourcePaths.every((item) => typeof item === 'string' && item.trim().length > 0)
    ) {
      throw new Error(
        `Host config at ${cfgPath} has invalid "blockedResourcePaths" field (must be an array of non-empty path strings).`
      );
    }
  }
  if (parsed.localExtensionModule) {
    assertOwnedAndNonGroupWorldWritable(cfgPath, 'Host config file', { disallowSymlink: true });
  }
  return parsed;
}

export function validateLocalExtensionPath(modulePath) {
  if (typeof modulePath !== 'string' || !modulePath.trim()) {
    throw new Error('localExtensionModule must be a non-empty absolute path');
  }
  const trimmed = modulePath.trim();
  if (!isAbsolute(trimmed)) {
    throw new Error(`localExtensionModule must be an absolute path: ${trimmed}`);
  }
  const resolved = resolvePath(trimmed);
  const lst = assertOwnedAndNonGroupWorldWritable(resolved, 'Local extension module', { disallowSymlink: true });
  if (!lst.isFile()) {
    throw new Error(`Local extension module must be a regular file: ${resolved}`);
  }
  const parentPath = dirname(resolved);
  assertOwnedAndNonGroupWorldWritable(parentPath, 'Local extension parent directory', { disallowSymlink: true });
  const realPath = realpathSync(resolved);
  const realParent = realpathSync(parentPath);
  if (dirname(realPath) !== realParent || basename(realPath) !== basename(resolved)) {
    throw new Error(`Local extension module path resolved unexpectedly (${resolved} -> ${realPath})`);
  }
  assertOwnedAndNonGroupWorldWritable(realPath, 'Local extension module (canonical)', { disallowSymlink: true });
  assertOwnedAndNonGroupWorldWritable(realParent, 'Local extension parent directory (canonical)', { disallowSymlink: true });
  return realPath;
}

export async function loadLocalExtensionModule(modulePath, context) {
  const realPath = validateLocalExtensionPath(modulePath);
  const mod = await import(pathToFileURL(realPath).href);
  const register = typeof mod.registerLevityExtension === 'function'
    ? mod.registerLevityExtension
    : (typeof mod.default === 'function' ? mod.default : null);
  if (!register) {
    throw new Error(`Local extension module must export registerLevityExtension(ctx) or default function: ${realPath}`);
  }
  await register(context);
  return realPath;
}

function firstNonBlankEnv(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

export function resolveApnsOptionsFromHost(hostCfg = {}, env = process.env) {
  if (hostCfg?.apns !== undefined && (!hostCfg.apns || typeof hostCfg.apns !== 'object' || Array.isArray(hostCfg.apns))) {
    throw new Error('Invalid hostCfg.apns (must be a JSON object); refusing to fall back to public defaults.');
  }
  const apnsCfg = hostCfg?.apns || {};
  if (
    apnsCfg.transport !== undefined &&
    (typeof apnsCfg.transport !== 'string' || !apnsCfg.transport.trim())
  ) {
    throw new Error('Invalid hostCfg.apns.transport (must be a non-empty string); refusing to fall back to public defaults.');
  }
  if (apnsCfg.requireDirect !== undefined && typeof apnsCfg.requireDirect !== 'boolean') {
    throw new Error('Invalid hostCfg.apns.requireDirect (must be a boolean); refusing to fall back to public defaults.');
  }

  const rawRequireDirectEnv = firstNonBlankEnv(env.LEVITY_APNS_REQUIRE_DIRECT, env.ANTIGRAVITYZ_APNS_REQUIRE_DIRECT);
  let requireDirect;
  if (rawRequireDirectEnv) {
    const normalized = rawRequireDirectEnv.toLowerCase();
    if (['1', 'true', 'yes'].includes(normalized)) {
      requireDirect = true;
    } else if (['0', 'false', 'no'].includes(normalized)) {
      requireDirect = false;
    } else {
      // Pass invalid non-empty boolean string through so ApnsPusher fails closed to disabled
      // instead of silently coercing it to false and overriding hostCfg.apns.requireDirect=true!
      requireDirect = rawRequireDirectEnv;
    }
  } else {
    requireDirect = Boolean(apnsCfg.requireDirect);
  }

  // Blank/whitespace-only env vars MUST NOT override an explicit hostCfg.apns.transport (e.g. "direct").
  const envTransport = firstNonBlankEnv(env.LEVITY_APNS_TRANSPORT, env.ANTIGRAVITYZ_APNS_TRANSPORT);
  const transport = envTransport || (typeof apnsCfg.transport === 'string' ? apnsCfg.transport.trim() : '') || 'auto';

  const opts = {
    keyPath: firstNonBlankEnv(env.LEVITY_APNS_KEY_PATH, env.ANTIGRAVITYZ_APNS_KEY_PATH, apnsCfg.keyPath),
    keyId: firstNonBlankEnv(env.LEVITY_APNS_KEY_ID, env.ANTIGRAVITYZ_APNS_KEY_ID, apnsCfg.keyId),
    teamId: firstNonBlankEnv(env.LEVITY_APNS_TEAM_ID, env.ANTIGRAVITYZ_APNS_TEAM_ID, apnsCfg.teamId),
    bundleId: firstNonBlankEnv(env.LEVITY_APNS_BUNDLE_ID, env.ANTIGRAVITYZ_APNS_BUNDLE_ID, apnsCfg.bundleId) || 'xyz.spaceshuttle.antigravityz',
    defaultEnv: firstNonBlankEnv(env.LEVITY_APNS_ENV, env.ANTIGRAVITYZ_APNS_ENV, apnsCfg.env) || 'production',
    relayKey: firstNonBlankEnv(env.LEVITY_PUSH_RELAY_KEY, apnsCfg.relayKey),
    transport,
    requireDirect,
  };
  if (env.LEVITY_PUSH_RELAY_URL !== undefined && String(env.LEVITY_PUSH_RELAY_URL).trim() !== '') {
    opts.relayUrl = String(env.LEVITY_PUSH_RELAY_URL).trim();
  } else if (apnsCfg.relayUrl !== undefined) {
    opts.relayUrl = apnsCfg.relayUrl;
  }
  return opts;
}

export async function startBridgeMain() {
  const metaStore = new MetaStore();
  const hostCfg = loadHostConfig(metaStore.stateDir);
  const projectsRoot =
    process.env.ANTIGRAVITYZ_PROJECTS_ROOT ||
    hostCfg.projectsRoot ||
    join(homedir(), 'Projects');
  const expectedMount =
    process.env.ANTIGRAVITYZ_REQUIRED_MOUNT ||
    hostCfg.expectedMount ||
    '';

  const localExtensionModule =
    typeof hostCfg.localExtensionModule === 'string' && hostCfg.localExtensionModule.trim()
      ? hostCfg.localExtensionModule.trim()
      : null;
  const validatedExtensionRealPath = localExtensionModule
    ? validateLocalExtensionPath(localExtensionModule)
    : null;

  const configuredBlockedPaths = Array.isArray(hostCfg.blockedResourcePaths)
    ? hostCfg.blockedResourcePaths.map((p) => p.trim())
    : [];
  const blockedResourcePaths = [
    ...configuredBlockedPaths,
    ...(validatedExtensionRealPath ? [localExtensionModule, validatedExtensionRealPath] : []),
  ];

  let scannerRef = null;
  const agentController = new AgentController({
    projectsRoot,
    expectedMount,
    brainDirsProvider: () => (scannerRef ? scannerRef.discoverAppDataDirs() : []),
  });
  const brainScanner = new BrainScanner({
    projectsRoot,
    agentController,
    metaStore,
    silentPromptMarkers: Array.isArray(hostCfg.silentPromptMarkers) ? hostCfg.silentPromptMarkers : [],
    silentReplyTokens: Array.isArray(hostCfg.silentReplyTokens) ? hostCfg.silentReplyTokens : [],
    blockedResourcePaths,
  });
  scannerRef = brainScanner;
  await agentController.detectMessageModelSupport();

  const apnsPusher = new ApnsPusher({
    metaStore,
    ...resolveApnsOptionsFromHost(hostCfg, process.env),
  });

  const bridge = new BridgeServer({
    metaStore,
    brainScanner,
    agentController,
    apnsPusher,
    managedSidecar: agentController.isSidecarRuntime(),
    blockedResourcePaths,
    onRequestRestart: () => {
      const hardExit = setTimeout(() => process.exit(0), 2500);
      hardExit.unref?.();
      bridge.stop().finally(() => {
        clearTimeout(hardExit);
        process.exit(0);
      });
    },
  });

  if (validatedExtensionRealPath) {
    await loadLocalExtensionModule(validatedExtensionRealPath, {
      registerLocalRoute: (method, pathname, handler) => bridge.registerLocalRoute(method, pathname, handler),
      getConversationActivitySnapshot: (convId) => bridge.getConversationActivitySnapshot(convId),
    });
    console.log(`[LevityBridge] Loaded local extension module: ${validatedExtensionRealPath}`);
  }

  await bridge.start();
  const info = bridge.getPairingInfo();
  const apnsMode = apnsPusher.getTransportMode();
  const apnsErr = apnsPusher.getConfigError();
  console.log(
    `[LevityBridge] Bridge listening on 0.0.0.0:${info.port} (APNs: ${apnsMode}${apnsErr ? ` [${apnsErr}]` : ''})`
  );
  console.log(`[LevityBridge] Preferred URL: ${info.primaryUrl}`);

  try {
    const req = createRequire(import.meta.url);
    const searchPaths = (process.env.NODE_PATH || '').split(':').filter(Boolean);
    const resolved = req.resolve('sidecar_sdk', { paths: [...searchPaths, process.cwd()] });
    const sdk = await import(pathToFileURL(resolved).href);
    if (sdk?.SidecarApp && sdk?.Response) {
      const app = new sdk.SidecarApp();
      app.page('/', () => readFileSync(join(auxDir, 'index.html'), 'utf-8'));
      app.api(
        '/styles.css',
        () => new sdk.Response(readFileSync(join(auxDir, 'styles.css'), 'utf-8'), { contentType: 'text/css' }),
        'GET'
      );
      app.api(
        '/app.js',
        () =>
          new sdk.Response(readFileSync(join(auxDir, 'app.js'), 'utf-8'), {
            contentType: 'application/javascript',
          }),
        'GET'
      );
      app.api('/api/status', () => bridge.getPairingInfo(), 'GET');
      app.api('/api/bridge-update-status', () => bridge.checkBridgeUpdate(true), 'GET');
      app.api(
        '/api/bridge-update',
        async (data) => {
          if (!bridge.matchesPairingToken(data?.token)) {
            return { ok: false, httpStatus: 401, status: 'unauthorized', message: 'Refresh the pairing panel and try again.' };
          }
          const result = await bridge.performBridgeUpdate();
          // The SDK serializes this return value. Give it time to deliver the response.
          if (result.ok && result.restarting) bridge.scheduleRestart();
          return result;
        },
        'POST'
      );
      app.api(
        '/api/rotate-token',
        () => {
          metaStore.rotateToken();
          return bridge.getPairingInfo();
        },
        'POST'
      );
      app.run();
      console.log('[LevityBridge] Auxiliary pane registered via sidecar_sdk');
    }
  } catch {
    console.log('[LevityBridge] Running without sidecar_sdk (standalone daemon mode)');
  }
}

const isEntryPoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isEntryPoint) {
  startBridgeMain().catch((err) => {
    console.error('[LevityBridge] Fatal startup error:', err);
    process.exit(1);
  });
}
