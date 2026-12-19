#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const pluginDir =
  process.env.LEVITY_PLUGIN_DIR ||
  path.join(os.homedir(), '.gemini', 'config', 'plugins', 'levity-bridge');
const hookRelayPath = path.join(repoRoot, 'scripts', 'hook-relay.mjs');
const sidecarEntryPath = path.join(repoRoot, 'BridgeServer', 'src', 'sidecar-entry.mjs');

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function isCompatibleNode(candidatePath) {
  if (!candidatePath || !fs.existsSync(candidatePath)) return false;
  try {
    fs.accessSync(candidatePath, fs.constants.X_OK);
    const out = execFileSync(
      candidatePath,
      [
        '-e',
        "import('node:sqlite').then(() => { const [maj, min] = process.versions.node.split('.').map(Number); if (maj > 22 || (maj === 22 && min >= 13)) process.stdout.write('OK'); else process.exit(2); }).catch(() => process.exit(3));",
      ],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return out.trim() === 'OK';
  } catch {
    return false;
  }
}

export function resolveStableNodeBin() {
  const candidates = [];
  if (process.env.LEVITY_NODE_BIN) candidates.push(process.env.LEVITY_NODE_BIN);
  const cellarMatch = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(process.execPath);
  if (cellarMatch) {
    candidates.push(`${cellarMatch[1]}/opt/${cellarMatch[2]}/bin/node`);
  }
  candidates.push(
    '/opt/homebrew/opt/node@24/bin/node',
    '/opt/homebrew/opt/node/bin/node',
    '/opt/homebrew/bin/node',
    '/usr/local/opt/node@24/bin/node',
    '/usr/local/opt/node/bin/node',
    '/usr/local/bin/node',
    process.execPath
  );

  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (isCompatibleNode(cand)) return cand;
  }
  throw new Error(
    `No compatible Node.js (>= 22.13 with node:sqlite) found. Tried: ${[...seen].join(', ')}. Set LEVITY_NODE_BIN to a Node 24+ binary.`
  );
}

const nodeBin = resolveStableNodeBin();

fs.mkdirSync(path.join(pluginDir, 'assets'), { recursive: true });
fs.mkdirSync(path.join(pluginDir, 'sidecars', 'bridge'), { recursive: true });

const pkgVersion = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version || '1.0.5';
  } catch {
    return '1.0.5';
  }
})();

const pluginManifest = {
  name: 'levity-bridge',
  displayName: 'LevityBridge',
  version: pkgVersion,
  description:
    'Open-source companion bridge plugin syncing Antigravity desktop sessions with Levity on iPhone, iPad, and iPhone Duo over LAN or Tailscale.',
  author: {
    name: 'LevityBridge Contributors',
  },
  logo: 'assets/logo.svg',
  suggestedPrompts: [
    'Open the LevityBridge pairing panel to scan the QR code',
    'Check LevityBridge connection health',
  ],
};

const hookCommand = `${shellQuote(nodeBin)} ${shellQuote(hookRelayPath)}`;
const hooksManifest = {
  'levity-bridge-telemetry': {
    enabled: true,
    SessionStart: [{ type: 'command', command: hookCommand, timeout: 5 }],
    PreInvocation: [{ type: 'command', command: hookCommand, timeout: 5 }],
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand, timeout: 5 }] }],
    PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand, timeout: 5 }] }],
    PostInvocation: [{ type: 'command', command: hookCommand, timeout: 5 }],
    Stop: [{ type: 'command', command: hookCommand, timeout: 5 }],
  },
};

const sidecarManifest = {
  command: nodeBin,
  args: [sidecarEntryPath],
  restart_policy: 'always',
  display_name: 'LevityBridge',
  description: 'Levity companion session bridge and QR pairing auxiliary pane.',
  has_web_ui: true,
  agent_permissions: {
    allows_user_interactions: false,
  },
  ui_config: {
    display_name: 'Levity',
    views: [
      {
        path: '/',
        entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
        title: 'Levity',
      },
    ],
  },
};

const logoSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="none">
  <defs>
    <linearGradient id="levityGrad" x1="28" y1="28" x2="228" y2="228" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#4B90FF"/>
      <stop offset="52%" stop-color="#9B72CB"/>
      <stop offset="100%" stop-color="#D96570"/>
    </linearGradient>
    <linearGradient id="glassShine" x1="40" y1="30" x2="180" y2="190" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.42"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.06"/>
    </linearGradient>
  </defs>
  <rect x="26" y="26" width="204" height="204" rx="52" fill="#0B1022"/>
  <rect x="28" y="28" width="200" height="200" rx="50" fill="url(#levityGrad)" fill-opacity="0.22" stroke="url(#levityGrad)" stroke-width="6"/>
  <rect x="38" y="38" width="180" height="180" rx="42" fill="url(#glassShine)"/>
  <path d="M96 74V176H172" stroke="url(#levityGrad)" stroke-width="22" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M180 62L185 75L198 80L185 85L180 98L175 85L162 80L175 75L180 62Z" fill="#DCE8FF"/>
</svg>
`;

function writeAtomicWithBackup(filePath, content, backups) {
  const existed = fs.existsSync(filePath);
  const previous = existed ? fs.readFileSync(filePath) : null;
  backups.push({ filePath, existed, previous });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, filePath);
}

function rollbackBackups(backups) {
  const rollbackErrors = [];
  for (let i = backups.length - 1; i >= 0; i -= 1) {
    const { filePath, existed, previous } = backups[i];
    try {
      if (existed && previous !== null) {
        const tmpPath = `${filePath}.rb.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmpPath, previous);
        fs.renameSync(tmpPath, filePath);
      } else if (!existed && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (rbErr) {
      rollbackErrors.push(`${filePath}: ${rbErr?.message || rbErr}`);
    }
  }
  return rollbackErrors;
}

const backups = [];
try {
  writeAtomicWithBackup(path.join(pluginDir, 'plugin.json'), JSON.stringify(pluginManifest, null, 2) + '\n', backups);
  writeAtomicWithBackup(path.join(pluginDir, 'hooks.json'), JSON.stringify(hooksManifest, null, 2) + '\n', backups);
  writeAtomicWithBackup(path.join(pluginDir, 'sidecars', 'bridge', 'sidecar.json'), JSON.stringify(sidecarManifest, null, 2) + '\n', backups);
  writeAtomicWithBackup(path.join(pluginDir, 'assets', 'logo.svg'), logoSvg, backups);
} catch (err) {
  const rollbackErrors = rollbackBackups(backups);
  if (rollbackErrors.length > 0) {
    console.error('[LevityBridge] Installer rollback errors:', rollbackErrors.join('; '));
    err.rollbackErrors = rollbackErrors;
  }
  throw err;
}

console.log(JSON.stringify({ ok: true, pluginDir, nodeBin, repoRoot }, null, 2));
