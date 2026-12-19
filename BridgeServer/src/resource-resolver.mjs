/**
 * ResourceResolver — Desktop-parity secure file resolution, syntax-aware Markdown
 * image/link rewriting, HTTP Range support, and native Swarm Board reader.
 */
import { createHash, createHmac } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, posix, relative, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readImageDimensions } from './image-dimensions.mjs';

export const RESOURCE_MAX_BYTES = 64 * 1024 * 1024;
export const MARKDOWN_RENDER_MAX_BYTES = 10 * 1024 * 1024;
export const RESOURCE_ID_RE = /^r_[0-9a-f]{24}$/i;
export const RENDER_VERSION = 'v1';

const MAX_REGISTRY_ENTRIES = 10_000;
const MAX_CITATION_CACHE_ENTRIES = 256;
const MAX_PARENT_VERIFY_DEPTH = 8;

const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);

const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif',
};

const VIDEO_MIME_BY_EXT = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

const AUDIO_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
};

const CODE_SPEC_BY_EXT = {
  '.swift': ['swift', 'text/x-swift; charset=utf-8'],
  '.m': ['objc', 'text/x-objectivec; charset=utf-8'],
  '.mm': ['objc', 'text/x-objectivec; charset=utf-8'],
  '.h': ['c', 'text/x-c; charset=utf-8'],
  '.hpp': ['cpp', 'text/x-c++; charset=utf-8'],
  '.hh': ['cpp', 'text/x-c++; charset=utf-8'],
  '.c': ['c', 'text/x-c; charset=utf-8'],
  '.cc': ['cpp', 'text/x-c++; charset=utf-8'],
  '.cpp': ['cpp', 'text/x-c++; charset=utf-8'],
  '.cxx': ['cpp', 'text/x-c++; charset=utf-8'],
  '.js': ['javascript', 'text/javascript; charset=utf-8'],
  '.mjs': ['javascript', 'text/javascript; charset=utf-8'],
  '.cjs': ['javascript', 'text/javascript; charset=utf-8'],
  '.jsx': ['jsx', 'text/jsx; charset=utf-8'],
  '.ts': ['typescript', 'text/typescript; charset=utf-8'],
  '.mts': ['typescript', 'text/typescript; charset=utf-8'],
  '.cts': ['typescript', 'text/typescript; charset=utf-8'],
  '.tsx': ['tsx', 'text/tsx; charset=utf-8'],
  '.py': ['python', 'text/x-python; charset=utf-8'],
  '.pyi': ['python', 'text/x-python; charset=utf-8'],
  '.rb': ['ruby', 'text/x-ruby; charset=utf-8'],
  '.go': ['go', 'text/x-go; charset=utf-8'],
  '.rs': ['rust', 'text/x-rust; charset=utf-8'],
  '.java': ['java', 'text/x-java; charset=utf-8'],
  '.kt': ['kotlin', 'text/x-kotlin; charset=utf-8'],
  '.kts': ['kotlin', 'text/x-kotlin; charset=utf-8'],
  '.cs': ['csharp', 'text/x-csharp; charset=utf-8'],
  '.php': ['php', 'text/x-php; charset=utf-8'],
  '.dart': ['dart', 'text/x-dart; charset=utf-8'],
  '.zig': ['zig', 'text/plain; charset=utf-8'],
  '.lua': ['lua', 'text/x-lua; charset=utf-8'],
  '.r': ['r', 'text/plain; charset=utf-8'],
  '.sh': ['bash', 'text/x-shellscript; charset=utf-8'],
  '.bash': ['bash', 'text/x-shellscript; charset=utf-8'],
  '.zsh': ['bash', 'text/x-shellscript; charset=utf-8'],
  '.fish': ['fish', 'text/plain; charset=utf-8'],
  '.ps1': ['powershell', 'text/plain; charset=utf-8'],
  '.json': ['json', 'application/json; charset=utf-8'],
  '.jsonc': ['json', 'application/json; charset=utf-8'],
  '.json5': ['json', 'application/json; charset=utf-8'],
  '.jsonl': ['json', 'application/x-ndjson; charset=utf-8'],
  '.ndjson': ['json', 'application/x-ndjson; charset=utf-8'],
  '.yaml': ['yaml', 'text/yaml; charset=utf-8'],
  '.yml': ['yaml', 'text/yaml; charset=utf-8'],
  '.toml': ['toml', 'text/plain; charset=utf-8'],
  '.xml': ['xml', 'application/xml; charset=utf-8'],
  '.plist': ['xml', 'application/xml; charset=utf-8'],
  '.entitlements': ['xml', 'application/xml; charset=utf-8'],
  '.storyboard': ['xml', 'application/xml; charset=utf-8'],
  '.xib': ['xml', 'application/xml; charset=utf-8'],
  '.xcworkspacedata': ['xml', 'application/xml; charset=utf-8'],
  '.html': ['html', 'text/html; charset=utf-8'],
  '.htm': ['html', 'text/html; charset=utf-8'],
  '.css': ['css', 'text/css; charset=utf-8'],
  '.scss': ['scss', 'text/x-scss; charset=utf-8'],
  '.sass': ['sass', 'text/plain; charset=utf-8'],
  '.less': ['less', 'text/plain; charset=utf-8'],
  '.vue': ['html', 'text/plain; charset=utf-8'],
  '.svelte': ['html', 'text/plain; charset=utf-8'],
  '.sql': ['sql', 'text/x-sql; charset=utf-8'],
  '.graphql': ['graphql', 'text/plain; charset=utf-8'],
  '.gql': ['graphql', 'text/plain; charset=utf-8'],
  '.proto': ['protobuf', 'text/plain; charset=utf-8'],
  '.pbtxt': ['protobuf', 'text/plain; charset=utf-8'],
  '.pbxproj': ['text', 'text/plain; charset=utf-8'],
  '.xcconfig': ['ini', 'text/plain; charset=utf-8'],
  '.strings': ['text', 'text/plain; charset=utf-8'],
  '.ini': ['ini', 'text/plain; charset=utf-8'],
  '.cfg': ['ini', 'text/plain; charset=utf-8'],
  '.conf': ['ini', 'text/plain; charset=utf-8'],
  '.diff': ['diff', 'text/x-diff; charset=utf-8'],
  '.patch': ['diff', 'text/x-diff; charset=utf-8'],
  '.dockerfile': ['dockerfile', 'text/plain; charset=utf-8'],
  '.makefile': ['makefile', 'text/plain; charset=utf-8'],
  '.mk': ['makefile', 'text/plain; charset=utf-8'],
  '.cmake': ['cmake', 'text/plain; charset=utf-8'],
  '.gradle': ['groovy', 'text/plain; charset=utf-8'],
  '.groovy': ['groovy', 'text/plain; charset=utf-8'],
  '.scala': ['scala', 'text/plain; charset=utf-8'],
  '.ex': ['elixir', 'text/plain; charset=utf-8'],
  '.exs': ['elixir', 'text/plain; charset=utf-8'],
  '.erl': ['erlang', 'text/plain; charset=utf-8'],
  '.hs': ['haskell', 'text/plain; charset=utf-8'],
  '.clj': ['clojure', 'text/plain; charset=utf-8'],
  '.pl': ['perl', 'text/plain; charset=utf-8'],
  '.tex': ['latex', 'text/x-tex; charset=utf-8'],
  '.vim': ['vim', 'text/plain; charset=utf-8'],
  '.metal': ['cpp', 'text/plain; charset=utf-8'],
  '.glsl': ['glsl', 'text/plain; charset=utf-8'],
  '.wgsl': ['wgsl', 'text/plain; charset=utf-8'],
  '.tf': ['hcl', 'text/plain; charset=utf-8'],
  '.hcl': ['hcl', 'text/plain; charset=utf-8'],
};

const CODE_BASENAMES = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile',
  podfile: 'ruby',
  gemfile: 'ruby',
  fastfile: 'ruby',
  appfile: 'ruby',
  brewfile: 'ruby',
  rakefile: 'ruby',
  vagrantfile: 'ruby',
  procfile: 'yaml',
  jenkinsfile: 'groovy',
  'cmakelists.txt': 'cmake',
  'package.json': 'json',
};

const TEXT_EXTS = new Set(['.txt', '.log', '.csv', '.tsv', '.rst', '.adoc', '.org', '.out']);
const TEXT_BASENAMES = new Set([
  'license', 'licence', 'readme', 'changelog', 'authors', 'notice', 'copying',
  '.gitignore', '.gitattributes', '.gitmodules', '.editorconfig', '.nvmrc',
  '.prettierrc', '.eslintrc', '.dockerignore', '.swiftformat', '.swiftlint.yml',
]);

const BINARY_MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.dmg': 'application/x-apple-diskimage',
  '.ipa': 'application/octet-stream',
  '.apk': 'application/vnd.android.package-archive',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.usdz': 'model/vnd.usdz+zip',
};

const BLOCKED_EXACT_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  'keychains',
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.dockercfg',
  '.git-credentials',
]);
const BLOCKED_ANTIGRAVITYZ_FILES = new Set([
  'config.json',
  'auth.json',
  'meta.json',
  'state.json',
  'conversations-meta.json',
  'workspaces.json',
  'push-devices.json',
  'ls-endpoint.json',
]);

export class ResourceError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function statBigIntSafe(p) {
  try {
    return statSync(p, { bigint: true });
  } catch {
    return null;
  }
}

function canonicalPathSafe(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return resolvePath(p);
  }
}

export function openVerifiedFileDescriptor(realPath, expectedStatBig = null) {
  let fd;
  try {
    fd = openSync(realPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK || 0));
  } catch (err) {
    if (err?.code === 'ELOOP') {
      throw new ResourceError(403, 'FORBIDDEN_SYMLINK', '拒绝直接打开符号链接目标');
    }
    if (err?.code === 'ENOENT') {
      throw new ResourceError(404, 'NOT_FOUND', 'Mac 上未找到该文件');
    }
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      throw new ResourceError(403, 'FORBIDDEN_PATH', '无权读取该文件');
    }
    throw new ResourceError(400, 'OPEN_FAILED', '无法打开该资源文件');
  }
  try {
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) {
      throw new ResourceError(400, 'NOT_A_FILE', '该路径不是普通文件');
    }
    if (expectedStatBig && (fdStat.dev !== expectedStatBig.dev || fdStat.ino !== expectedStatBig.ino)) {
      throw new ResourceError(403, 'FORBIDDEN_SYMLINK', '资源底层文件在校验后发生变化，拒绝访问');
    }
    return { fd, statBig: fdStat };
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error
    }
    throw err;
  }
}

function computeFdBoundaryFingerprint(fd, endOffset) {
  if (!Number.isSafeInteger(endOffset) || endOffset <= 0) return 'empty';
  const headLen = Math.min(128, endOffset);
  const headBuf = Buffer.allocUnsafe(headLen);
  const headRead = readSync(fd, headBuf, 0, headLen, 0);
  const tailStart = Math.max(0, endOffset - 128);
  const tailLen = endOffset - tailStart;
  const tailBuf = Buffer.allocUnsafe(tailLen);
  const tailRead = readSync(fd, tailBuf, 0, tailLen, tailStart);
  return createHash('sha1')
    .update(headBuf.subarray(0, headRead))
    .update(tailBuf.subarray(0, tailRead))
    .digest('hex');
}

function readJsonlFdChunked(fd, fileSize, startOffset, onCompleteLine) {
  const CHUNK_SIZE = 256 * 1024;
  const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);
  let carryBuf = Buffer.alloc(0);
  let pos = startOffset;
  let lastCommittedOffset = startOffset;

  while (pos < fileSize) {
    const toRead = Math.min(CHUNK_SIZE, fileSize - pos);
    const bytesRead = readSync(fd, readBuf, 0, toRead, pos);
    if (bytesRead <= 0) break;
    const slice = readBuf.subarray(0, bytesRead);
    const combined = carryBuf.length > 0 ? Buffer.concat([carryBuf, slice]) : slice;

    let lineStart = 0;
    let nlIdx = combined.indexOf(0x0a, lineStart);
    while (nlIdx !== -1) {
      const lineStr = combined.subarray(lineStart, nlIdx).toString('utf-8').trim();
      if (lineStr) onCompleteLine(lineStr);
      lineStart = nlIdx + 1;
      nlIdx = combined.indexOf(0x0a, lineStart);
    }
    const remaining = combined.length - lineStart;
    lastCommittedOffset = pos + bytesRead - remaining;
    carryBuf = remaining > 0 ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
    pos += bytesRead;
  }

  const tailLine = carryBuf.length > 0 ? carryBuf.toString('utf-8').trim() : '';
  return { committedOffset: lastCommittedOffset, tailLine };
}

function safeSinglePassDecodePercent(input) {
  return String(input || '').replace(/%(?:[0-9A-Fa-f]{2})+/g, (match) => {
    try {
      return decodeURIComponent(match);
    } catch {
      return match;
    }
  });
}

export function fileStatEtag(prefix, stBig) {
  const hash = createHash('sha1')
    .update(`${stBig.ino}:${stBig.mtimeNs}:${stBig.size}`)
    .digest('hex')
    .slice(0, 16);
  return `"${prefix}-${hash}"`;
}

export function computeResourceId(convId, realPath, secret = 'levity-resource-scope') {
  const digest = createHmac('sha256', String(secret || 'levity-resource-scope'))
    .update(`${String(convId)}\0${String(realPath)}`)
    .digest('hex')
    .slice(0, 24);
  return `r_${digest}`;
}

export function classifyResourceFile(filePath) {
  const name = basename(String(filePath || ''));
  const lowerName = name.toLowerCase();
  const ext = extname(name).toLowerCase();

  if (MARKDOWN_EXTS.has(ext)) {
    return {
      ext,
      kind: 'markdown',
      mimeType: 'text/markdown; charset=utf-8',
      language: 'markdown',
      isTextPreviewable: true,
    };
  }
  if (Object.hasOwn(IMAGE_MIME_BY_EXT, ext)) {
    return {
      ext,
      kind: 'image',
      mimeType: IMAGE_MIME_BY_EXT[ext],
      language: null,
      isTextPreviewable: false,
    };
  }
  if (ext === '.pdf') {
    return {
      ext,
      kind: 'pdf',
      mimeType: 'application/pdf',
      language: null,
      isTextPreviewable: false,
    };
  }
  if (Object.hasOwn(VIDEO_MIME_BY_EXT, ext)) {
    return {
      ext,
      kind: 'video',
      mimeType: VIDEO_MIME_BY_EXT[ext],
      language: null,
      isTextPreviewable: false,
    };
  }
  if (Object.hasOwn(AUDIO_MIME_BY_EXT, ext)) {
    return {
      ext,
      kind: 'audio',
      mimeType: AUDIO_MIME_BY_EXT[ext],
      language: null,
      isTextPreviewable: false,
    };
  }
  if (Object.hasOwn(CODE_BASENAMES, lowerName)) {
    return {
      ext,
      kind: 'code',
      mimeType: 'text/plain; charset=utf-8',
      language: CODE_BASENAMES[lowerName],
      isTextPreviewable: true,
    };
  }
  if (Object.hasOwn(CODE_SPEC_BY_EXT, ext)) {
    const [language, mimeType] = CODE_SPEC_BY_EXT[ext];
    return {
      ext,
      kind: 'code',
      mimeType,
      language,
      isTextPreviewable: true,
    };
  }
  if (TEXT_EXTS.has(ext) || TEXT_BASENAMES.has(lowerName)) {
    return {
      ext,
      kind: 'text',
      mimeType: 'text/plain; charset=utf-8',
      language: null,
      isTextPreviewable: true,
    };
  }
  return {
    ext,
    kind: 'binary',
    mimeType: BINARY_MIME_BY_EXT[ext] || 'application/octet-stream',
    language: null,
    isTextPreviewable: false,
  };
}

export function parseLineRangeFragment(fragment) {
  if (!fragment || typeof fragment !== 'string') {
    return { lineStart: null, lineEnd: null };
  }
  const clean = safeSinglePassDecodePercent(fragment.trim().replace(/^#/, ''));
  const m = /^L(\d+)(?:-(?:L)?(\d+))?$/i.exec(clean);
  if (!m) return { lineStart: null, lineEnd: null };
  const start = Number.parseInt(m[1], 10);
  if (!Number.isSafeInteger(start) || start < 1) {
    return { lineStart: null, lineEnd: null };
  }
  if (m[2] !== undefined) {
    const end = Number.parseInt(m[2], 10);
    if (Number.isSafeInteger(end) && end >= 1) {
      return end < start
        ? { lineStart: end, lineEnd: start }
        : { lineStart: start, lineEnd: end };
    }
  }
  return { lineStart: start, lineEnd: null };
}

export function parseResourceTarget(rawInput) {
  if (typeof rawInput !== 'string') {
    throw new ResourceError(400, 'INVALID_URL', '缺少有效的资源路径或链接');
  }
  let raw = rawInput.trim();
  if (raw.startsWith('<') && raw.endsWith('>') && raw.length >= 2) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw || raw.includes('\0')) {
    throw new ResourceError(400, 'INVALID_URL', '无效的资源路径');
  }

  // 1. levity-file:///r/<resourceId> or levity-file://r/<resourceId>
  if (/^levity-file:\/\//i.test(raw)) {
    const hashIdx = raw.indexOf('#');
    const beforeHash = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
    const rawFragment = hashIdx === -1 ? null : raw.slice(hashIdx + 1);
    const { lineStart, lineEnd } = parseLineRangeFragment(rawFragment);
    const stripped = beforeHash.replace(/^levity-file:\/\/+/i, '');
    const m = /^r\/(r_[0-9a-f]{24})$/i.exec(stripped);
    if (!m) {
      throw new ResourceError(400, 'INVALID_RESOURCE_ID', '无效的 levity-file 资源引用');
    }
    return {
      kind: 'resource_id',
      resourceId: m[1].toLowerCase(),
      fromFileUri: false,
      lineStart,
      lineEnd,
      rawFragment,
    };
  }

  // 2. file:// URI — separate fragment BEFORE single-pass percent decoding so `%23` stays literal `#`.
  if (/^file:\/\//i.test(raw)) {
    const hashIdx = raw.indexOf('#');
    const beforeHash = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
    const rawFragment = hashIdx === -1 ? null : raw.slice(hashIdx + 1);
    const { lineStart, lineEnd } = parseLineRangeFragment(rawFragment);

    const afterScheme = beforeHash.slice(7); // after "file://"
    if (/%2f|%5c|%00/i.test(afterScheme)) {
      throw new ResourceError(400, 'INVALID_URL', 'file:// 路径包含非法转义分隔符');
    }
    let decodedPath = '';
    let literalQueryFallbackPath = null;
    if (afterScheme.startsWith('/')) {
      if (afterScheme.includes('?')) {
        literalQueryFallbackPath = safeSinglePassDecodePercent(afterScheme);
      }
      try {
        const u = new URL(`file://${afterScheme}`);
        decodedPath = fileURLToPath(u);
      } catch {
        // Fallback when filename contains a literal unencoded `%` (e.g. `file:///tmp/100%_done.md`)
        const qIdx = afterScheme.indexOf('?');
        const rawPathPart = qIdx === -1 ? afterScheme : afterScheme.slice(0, qIdx);
        decodedPath = safeSinglePassDecodePercent(rawPathPart);
      }
    } else if (/^localhost\//i.test(afterScheme)) {
      const rest = afterScheme.slice('localhost'.length);
      if (rest.includes('?')) {
        literalQueryFallbackPath = safeSinglePassDecodePercent(rest);
      }
      try {
        const u = new URL(`file://localhost${rest}`);
        decodedPath = fileURLToPath(u);
      } catch {
        const qIdx = rest.indexOf('?');
        const rawPathPart = qIdx === -1 ? rest : rest.slice(0, qIdx);
        decodedPath = safeSinglePassDecodePercent(rawPathPart);
      }
    } else {
      throw new ResourceError(400, 'INVALID_URL', '不支持远程主机的 file:// 链接');
    }

    if (!decodedPath || !decodedPath.startsWith('/') || decodedPath.includes('\0')) {
      throw new ResourceError(400, 'INVALID_URL', '无效的 file:// 路径');
    }
    if (literalQueryFallbackPath && (literalQueryFallbackPath === decodedPath || literalQueryFallbackPath.includes('\0'))) {
      literalQueryFallbackPath = null;
    }
    return {
      kind: 'absolute',
      path: decodedPath,
      rawPath: decodedPath,
      literalQueryFallbackPath,
      encodedFallbackPath: null,
      fromFileUri: true,
      lineStart,
      lineEnd,
      rawFragment,
    };
  }

  // Reject any other explicit URL scheme (http:, https:, javascript:, data:, conversation:, sidecar:, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    throw new ResourceError(400, 'UNSUPPORTED_SCHEME', '不支持此链接协议');
  }

  // 3. Raw absolute (/..., ~/...) or relative (./..., subdir/...) path
  // Check trailing `#L...` line range first; also preserve fallback strip for `#heading` anchors.
  let body = raw;
  let rawFragment = null;
  let lineStart = null;
  let lineEnd = null;
  let anchorStrippedBody = null;

  const lineSuffixMatch = /#((?:L|%4c|%6c)\d+(?:-(?:L|%4c|%6c)?\d+)?)$/i.exec(raw);
  if (lineSuffixMatch) {
    body = raw.slice(0, lineSuffixMatch.index);
    rawFragment = lineSuffixMatch[1];
    ({ lineStart, lineEnd } = parseLineRangeFragment(rawFragment));
  } else {
    const hashIdx = raw.indexOf('#');
    if (hashIdx > 0) {
      anchorStrippedBody = raw.slice(0, hashIdx);
      rawFragment = raw.slice(hashIdx + 1);
      const parsedFrag = parseLineRangeFragment(rawFragment);
      if (parsedFrag.lineStart !== null) {
        body = anchorStrippedBody;
        anchorStrippedBody = null;
        lineStart = parsedFrag.lineStart;
        lineEnd = parsedFrag.lineEnd;
      }
    }
  }

  if (!body || body.includes('\0')) {
    throw new ResourceError(400, 'INVALID_URL', '无效的资源路径');
  }

  const expandHome = (p) => {
    if (p === '~') return homedir();
    if (p.startsWith('~/')) return join(homedir(), p.slice(2));
    return p;
  };

  const expanded = expandHome(body);
  const expandedAnchor = anchorStrippedBody ? expandHome(anchorStrippedBody) : null;
  const isAbs = expanded.startsWith('/');
  return {
    kind: isAbs ? 'absolute' : 'relative',
    path: expanded,
    rawPath: expanded,
    anchorFallbackPath: expandedAnchor,
    fromFileUri: false,
    lineStart,
    lineEnd,
    rawFragment,
  };
}

function isBlockedSinglePath(normalizedPath, stateDirs) {
  if (!normalizedPath || typeof normalizedPath !== 'string') return true;
  const resolved = resolvePath(normalizedPath);
  const lowerResolved = resolved.toLowerCase();

  for (const sDir of stateDirs) {
    if (!sDir) continue;
    const lowerDir = sDir.toLowerCase();
    if (lowerResolved === lowerDir || lowerResolved.startsWith(lowerDir + sep)) {
      return true;
    }
  }

  const segs = resolved.split(sep).filter(Boolean);
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    const lower = seg.toLowerCase();
    if (
      BLOCKED_EXACT_SEGMENTS.has(lower) ||
      lower.startsWith('.env.') ||
      lower.startsWith('id_rsa') ||
      lower.startsWith('id_ed25519') ||
      lower.endsWith('.p8') ||
      lower.endsWith('.p12') ||
      lower.endsWith('.pem') ||
      lower.endsWith('.key')
    ) {
      return true;
    }
    if (
      lower === 'antigravityz' &&
      i === segs.length - 2 &&
      BLOCKED_ANTIGRAVITYZ_FILES.has(segs[i + 1].toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

export function isBlockedSecretPath(candidatePath, realPath = null, { stateDir = null, blockedPaths = [] } = {}) {
  const home = homedir();
  const stateDirs = new Set();
  const addDir = (d) => {
    if (!d) return;
    stateDirs.add(resolvePath(d));
    stateDirs.add(canonicalPathSafe(d));
  };
  addDir(stateDir);
  addDir(join(home, '.gemini', 'antigravity', 'antigravityz'));
  addDir(join(home, '.antigravityz'));
  if (Array.isArray(blockedPaths)) {
    for (const bp of blockedPaths) {
      addDir(bp);
    }
  }

  if (candidatePath && isBlockedSinglePath(candidatePath, stateDirs)) return true;
  if (realPath && isBlockedSinglePath(realPath, stateDirs)) return true;
  return false;
}

function isBlockedSingleSystemGenerated(normalizedPath) {
  if (!normalizedPath) return false;
  const segs = resolvePath(normalizedPath).split(sep).filter(Boolean);
  const idx = segs.findIndex((s) => s.toLowerCase() === '.system_generated');
  if (idx === -1) return false;
  const tail = segs.slice(idx + 1);
  // ONLY `.system_generated/logs/media/<file...>` is readable.
  if (
    tail.length >= 3 &&
    tail[0].toLowerCase() === 'logs' &&
    tail[1].toLowerCase() === 'media'
  ) {
    return false;
  }
  return true;
}

export function isBlockedSystemGeneratedPath(candidatePath, realPath = null) {
  if (candidatePath && isBlockedSingleSystemGenerated(candidatePath)) return true;
  if (realPath && isBlockedSingleSystemGenerated(realPath)) return true;
  return false;
}

export function buildContentDisposition(fileName) {
  const cleanName = basename(String(fileName || 'file')).replace(/[\r\n]/g, '_') || 'file';
  const asciiFallback = cleanName
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim() || 'file';
  const rfc5987 = encodeURIComponent(cleanName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `inline; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987}`;
}

function stripWeakPrefix(tag) {
  const s = String(tag || '').trim();
  return s.startsWith('W/') || s.startsWith('w/') ? s.slice(2).trim() : s;
}

export function matchesIfRange(ifRangeHeader, etag, mtimeMs) {
  if (!ifRangeHeader) return true;
  const raw = String(ifRangeHeader).trim();
  if (!raw) return true;
  // RFC 9110 §13.1.5: ETag in If-Range requires strong comparison (no W/ weak validator).
  if (raw.startsWith('"') || raw.startsWith('W/') || raw.startsWith('w/')) {
    if (raw.startsWith('W/') || raw.startsWith('w/')) return false;
    if (!etag || etag.startsWith('W/') || etag.startsWith('w/')) return false;
    return raw === etag;
  }
  const parsedDate = Date.parse(raw);
  if (!Number.isFinite(parsedDate)) return false;
  // RFC 9110 §13.1.5: HTTP-date comparison in If-Range must match exact second.
  const fileSecMs = Math.floor(Number(mtimeMs || 0) / 1000) * 1000;
  const headerSecMs = Math.floor(parsedDate / 1000) * 1000;
  return fileSecMs === headerSecMs;
}

export function parseByteRange(rangeHeader, fileSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') {
    return { ok: false, unsatisfiable: false };
  }
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) {
    return { ok: false, unsatisfiable: false };
  }
  const spec = trimmed.slice(6).trim();
  // Support single range; reject multi-range or empty cleanly.
  if (!spec || spec.includes(',')) {
    return { ok: false, unsatisfiable: false };
  }
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) {
    return { ok: false, unsatisfiable: true };
  }
  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
    return { ok: false, unsatisfiable: true };
  }
  const sizeBig = BigInt(fileSize);

  // Suffix range: bytes=-N (RFC 9110 §14.1.2: clamp suffix length >= fileSize to 0..fileSize-1)
  if (!startStr) {
    if (!/^\d+$/.test(endStr)) return { ok: false, unsatisfiable: true };
    const suffixBig = BigInt(endStr);
    if (suffixBig <= 0n) {
      return { ok: false, unsatisfiable: true };
    }
    const startBig = suffixBig >= sizeBig ? 0n : sizeBig - suffixBig;
    return { ok: true, start: Number(startBig), end: fileSize - 1 };
  }

  if (!/^\d+$/.test(startStr)) return { ok: false, unsatisfiable: true };
  const startBig = BigInt(startStr);
  if (startBig < 0n || startBig >= sizeBig) {
    return { ok: false, unsatisfiable: true };
  }
  const start = Number(startBig);

  if (!endStr) {
    return { ok: true, start, end: fileSize - 1 };
  }
  if (!/^\d+$/.test(endStr)) return { ok: false, unsatisfiable: true };
  const endBig = BigInt(endStr);
  if (endBig < startBig) {
    return { ok: false, unsatisfiable: true };
  }
  const lastByteBig = sizeBig - 1n;
  const clampedEnd = endBig > lastByteBig ? fileSize - 1 : Number(endBig);
  return { ok: true, start, end: clampedEnd };
}

export function extractScreenshotLines(text) {
  const out = [];
  if (!text || typeof text !== 'string') return out;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:[-*•]\s*)?Screenshot:\s*([^|\r\n]+?)(?:\s*\|\s*([^\r\n]*))?\s*$/i.exec(line);
    if (!m) continue;
    let rawPath = m[1].trim();
    rawPath = rawPath.replace(/^[`'"<]+|[`'">]+$/g, '').trim();
    if (!rawPath) continue;
    const caption = String(m[2] || '').trim();
    out.push({ rawPath, caption });
  }
  return out;
}

/**
 * Syntax-aware Markdown walker.
 * - Never visits or rewrites inside fenced code blocks (``` / ~~~), EXCEPT ````carousel` fences
 *   whose slide prose/images ARE visited (while nested inner code fences inside a carousel remain untouched!).
 * - Never visits or rewrites inside `$$...$$` display/inline math blocks or `` `...` `` inline code spans.
 * - Handles backslash escapes (`\!`, `\[`), backticks inside `![alt](...)`, balanced brackets,
 *   angle-bracketed destinations `<...>`, and balanced parens `(foo(1).png)`.
 */
function walkMarkdownSegments(markdownText, { onImage, onLink }) {
  const source = String(markdownText ?? '');
  if (!source) return '';

  const lineParts = source.split(/(\r?\n)/);
  const blocks = []; // { raw: boolean, text: string }
  let activeTextBuf = '';
  let codeFence = null;     // { char, len }
  let carouselFence = null; // { char, len }
  let inMathBlock = false;

  const flushActive = () => {
    if (activeTextBuf) {
      blocks.push({ raw: false, text: activeTextBuf });
      activeTextBuf = '';
    }
  };
  const pushRaw = (chunk) => {
    flushActive();
    blocks.push({ raw: true, text: chunk });
  };

  for (let i = 0; i < lineParts.length; i += 2) {
    const line = lineParts[i];
    const eol = lineParts[i + 1] ?? '';
    const fullLine = line + eol;

    // 1. Inside an active non-carousel fenced code block
    if (codeFence) {
      pushRaw(fullLine);
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === codeFence.char && closeMatch[1].length >= codeFence.len) {
        codeFence = null;
      }
      continue;
    }

    // 2. Inside a multi-line `$$` block math section
    if (inMathBlock) {
      pushRaw(fullLine);
      if (/^\s*\$\$[ \t]*$/.test(line)) {
        inMathBlock = false;
      }
      continue;
    }

    // 3. Check fence open/close
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const rest = fenceMatch[2] || '';
      const char = marker[0];
      const len = marker.length;

      // Closing an active carousel fence?
      if (carouselFence && char === carouselFence.char && len >= carouselFence.len && !/[^ \t]/.test(rest)) {
        carouselFence = null;
        pushRaw(fullLine);
        continue;
      }

      // Opening a fence (for backticks, CommonMark forbids backticks in info string)
      if (char === '~' || !rest.includes('`')) {
        const infoToken = rest.trim().split(/\s+/)[0]?.toLowerCase() || '';
        if (!carouselFence && infoToken === 'carousel') {
          carouselFence = { char, len };
          pushRaw(fullLine);
          continue;
        }
        codeFence = { char, len };
        pushRaw(fullLine);
        continue;
      }
    }

    // 4. Standalone multi-line `$$` display math delimiter
    if (/^\s*\$\$[ \t]*$/.test(line)) {
      inMathBlock = true;
      pushRaw(fullLine);
      continue;
    }

    activeTextBuf += fullLine;
  }
  flushActive();

  const processInlineText = (text) => {
    let out = '';
    let i = 0;
    const n = text.length;

    const findMatchingBackticks = (startIdx, tickCount) => {
      let j = startIdx;
      while (j < n) {
        if (text[j] === '\n' && text[j + 1] === '\n') return -1;
        if (text[j] === '\r' && text[j + 1] === '\n' && text[j + 2] === '\r' && text[j + 3] === '\n') return -1;
        if (text[j] === '`') {
          let run = 0;
          while (j + run < n && text[j + run] === '`') run += 1;
          if (run === tickCount) return j + run;
          j += run;
          continue;
        }
        j += 1;
      }
      return -1;
    };

    const findMatchingInlineMath = (startIdx) => {
      let j = startIdx;
      while (j < n - 1) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === '\n' && text[j + 1] === '\n') return -1;
        if (text[j] === '$' && text[j + 1] === '$') {
          return j + 2;
        }
        j += 1;
      }
      return -1;
    };

    const findClosingBracket = (openIdx) => {
      let j = openIdx + 1;
      let depth = 1;
      while (j < n) {
        const ch = text[j];
        if (ch === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (ch === '\n' && text[j + 1] === '\n') return -1;
        if (ch === '`') {
          let run = 0;
          while (j + run < n && text[j + run] === '`') run += 1;
          const endTick = findMatchingBackticks(j + run, run);
          if (endTick !== -1) {
            j = endTick;
            continue;
          }
          j += run;
          continue;
        }
        if (ch === '[') {
          depth += 1;
        } else if (ch === ']') {
          depth -= 1;
          if (depth === 0) return j;
        }
        j += 1;
      }
      return -1;
    };

    const parseLinkDestination = (parenOpenIdx) => {
      let j = parenOpenIdx + 1;
      while (j < n && (text[j] === ' ' || text[j] === '\t')) j += 1;
      if (j >= n || text[j] === '\n' || text[j] === '\r') return null;

      let target = '';
      let isAngle = false;
      if (text[j] === '<') {
        isAngle = true;
        j += 1;
        const start = j;
        while (j < n && text[j] !== '>' && text[j] !== '\n' && text[j] !== '\r') {
          if (text[j] === '\\' && j + 1 < n) {
            j += 2;
            continue;
          }
          j += 1;
        }
        if (j >= n || text[j] !== '>') return null;
        target = text.slice(start, j);
        j += 1; // past '>'
      } else {
        const start = j;
        let parenDepth = 0;
        let firstWsIdx = -1;
        while (j < n) {
          const ch = text[j];
          if (ch === '\n' || ch === '\r') return null;
          if (ch === '\\' && j + 1 < n) {
            j += 2;
            continue;
          }
          if ((ch === ' ' || ch === '\t') && firstWsIdx === -1 && parenDepth === 0) {
            firstWsIdx = j;
          }
          if (ch === '(') {
            parenDepth += 1;
          } else if (ch === ')') {
            if (parenDepth === 0) break;
            parenDepth -= 1;
          }
          j += 1;
        }
        if (j >= n || text[j] !== ')') return null;
        if (firstWsIdx !== -1) {
          // Check if the suffix after the first space is a valid Markdown link title ("...", '...', or (...)).
          let k = firstWsIdx;
          while (k < j && (text[k] === ' ' || text[k] === '\t')) k += 1;
          const quote = k < j ? text[k] : '';
          let matchedTitle = false;
          if (quote === '"' || quote === "'" || quote === '(') {
            const closeQuote = quote === '(' ? ')' : quote;
            let q = k + 1;
            while (q < j && text[q] !== closeQuote) {
              if (text[q] === '\\' && q + 1 < j) {
                q += 2;
                continue;
              }
              q += 1;
            }
            if (q < j && text[q] === closeQuote) {
              let afterQ = q + 1;
              while (afterQ < j && (text[afterQ] === ' ' || text[afterQ] === '\t')) afterQ += 1;
              if (afterQ === j) {
                matchedTitle = true;
              }
            }
          }
          if (matchedTitle) {
            target = text.slice(start, firstWsIdx);
            const trailing = text.slice(firstWsIdx, j);
            return target ? { target, isAngle, trailing, endIdx: j + 1 } : null;
          }
          // Otherwise treat unquoted spaces inside `(...)` as part of a local file path (e.g. `/Users/a/My Folder/pic.png`).
          target = text.slice(start, j).trim();
          return target ? { target, isAngle, trailing: '', endIdx: j + 1 } : null;
        }
        target = text.slice(start, j);
        return target ? { target, isAngle, trailing: '', endIdx: j + 1 } : null;
      }

      if (!target) return null;
      const tailStart = j;
      // Optional title after angle-bracketed `<...>` before closing ')'
      while (j < n && (text[j] === ' ' || text[j] === '\t')) j += 1;
      if (j < n && text[j] !== ')') {
        const quote = text[j];
        if (quote === '"' || quote === "'" || quote === '(') {
          const closeQuote = quote === '(' ? ')' : quote;
          j += 1;
          while (j < n && text[j] !== closeQuote && text[j] !== '\n' && text[j] !== '\r') {
            if (text[j] === '\\' && j + 1 < n) {
              j += 2;
              continue;
            }
            j += 1;
          }
          if (j >= n || text[j] !== closeQuote) return null;
          j += 1;
          while (j < n && (text[j] === ' ' || text[j] === '\t')) j += 1;
        }
      }
      if (j >= n || text[j] !== ')') return null;
      const trailing = text.slice(tailStart, j); // preserves optional title
      return { target, isAngle, trailing, endIdx: j + 1 };
    };

    while (i < n) {
      const ch = text[i];

      // Escaped ASCII punctuation (e.g. `\![alt](x)` or `\`code\``)
      if (ch === '\\' && i + 1 < n && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(text[i + 1])) {
        out += text.slice(i, i + 2);
        i += 2;
        continue;
      }

      // Inline code span: exact matching run of backticks
      if (ch === '`') {
        let run = 0;
        while (i + run < n && text[i + run] === '`') run += 1;
        const closeEnd = findMatchingBackticks(i + run, run);
        if (closeEnd !== -1) {
          out += text.slice(i, closeEnd);
          i = closeEnd;
          continue;
        }
        out += text.slice(i, i + run);
        i += run;
        continue;
      }

      // Inline display math `$$...$$`
      if (ch === '$' && text[i + 1] === '$') {
        const closeEnd = findMatchingInlineMath(i + 2);
        if (closeEnd !== -1) {
          out += text.slice(i, closeEnd);
          i = closeEnd;
          continue;
        }
        out += '$$';
        i += 2;
        continue;
      }

      // Image `![alt](target)`
      if (ch === '!' && text[i + 1] === '[') {
        const closeBracket = findClosingBracket(i + 1);
        if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
          const parsedDest = parseLinkDestination(closeBracket + 1);
          if (parsedDest) {
            const altText = text.slice(i + 2, closeBracket);
            const replacement = onImage ? onImage({ altText, target: parsedDest.target, trailing: parsedDest.trailing }) : null;
            if (typeof replacement === 'string') {
              out += replacement;
            } else {
              out += text.slice(i, parsedDest.endIdx);
            }
            i = parsedDest.endIdx;
            continue;
          }
        }
      }

      // Link `[label](target)` (also recursively processes nested images inside `[label]`, e.g. `[![img](a.png)](b.md)`)
      if (ch === '[') {
        const closeBracket = findClosingBracket(i);
        if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
          const parsedDest = parseLinkDestination(closeBracket + 1);
          if (parsedDest) {
            const rawLabel = text.slice(i + 1, closeBracket);
            const processedLabel = rawLabel.includes('![') ? processInlineText(rawLabel) : rawLabel;
            if (onLink) {
              onLink({ label: rawLabel, target: parsedDest.target });
            }
            out += `[${processedLabel}](${parsedDest.isAngle ? `<${parsedDest.target}>` : parsedDest.target}${parsedDest.trailing})`;
            i = parsedDest.endIdx;
            continue;
          }
        }
      }

      out += ch;
      i += 1;
    }
    return out;
  };

  return blocks.map((b) => (b.raw ? b.text : processInlineText(b.text))).join('');
}

function isExternalOrNonFileTarget(target) {
  const t = String(target || '').trim();
  if (!t || t.startsWith('#')) return true;
  if (/^(?:https?|mailto|tel|data|javascript|conversation|sidecar|levity-attachment):/i.test(t)) {
    return true;
  }
  return false;
}

function canonicalCitationKey(candidatePath) {
  try {
    const resolved = resolvePath(candidatePath);
    const parentReal = realpathSync(dirname(resolved));
    return join(parentReal, basename(resolved));
  } catch {
    return resolvePath(candidatePath);
  }
}

function addCitationKeys(targetSet, rawTarget, baseDirs) {
  if (!rawTarget || typeof rawTarget !== 'string') return;
  const trimmed = rawTarget.trim().replace(/^<([^>]+)>$/, '$1').trim();
  if (!trimmed || isExternalOrNonFileTarget(trimmed)) return;
  if (/^levity-file:\/\//i.test(trimmed)) return;

  let parsed;
  try {
    parsed = parseResourceTarget(trimmed);
  } catch {
    return;
  }
  if (parsed.kind === 'resource_id') return;

  const variants = new Set([parsed.path]);
  if (parsed.anchorFallbackPath) variants.add(parsed.anchorFallbackPath);
  if (!parsed.fromFileUri) {
    for (const v of [...variants]) {
      if (/%[0-9A-Fa-f]{2}/.test(v)) {
        variants.add(safeSinglePassDecodePercent(v));
      }
    }
  }

  for (const v of variants) {
    if (!v) continue;
    if (parsed.kind === 'absolute' || v.startsWith('/')) {
      const abs = resolvePath(v);
      targetSet.add(abs);
      targetSet.add(canonicalCitationKey(abs));
    } else {
      for (const baseDir of baseDirs) {
        if (!baseDir) continue;
        const abs = resolvePath(baseDir, v);
        targetSet.add(abs);
        targetSet.add(canonicalCitationKey(abs));
      }
    }
  }
}

function extractCitationsFromText(text, targetSet, baseDirs) {
  if (!text || typeof text !== 'string') return;

  // 1. Markdown links & images (syntax-aware so code fences don't pollute, except carousel)
  if (text.includes('](')) {
    walkMarkdownSegments(text, {
      onImage: ({ target }) => {
        addCitationKeys(targetSet, target, baseDirs);
        return null;
      },
      onLink: ({ target }) => {
        addCitationKeys(targetSet, target, baseDirs);
      },
    });
  }

  // 2. Explicit `Screenshot: <path> | <caption>` lines
  if (/screenshot:/i.test(text)) {
    for (const entry of extractScreenshotLines(text)) {
      addCitationKeys(targetSet, entry.rawPath, baseDirs);
    }
  }

  // 3. Bare `file://` URIs
  if (/file:\/\//i.test(text)) {
    const fileUriRe = /file:\/\/[^\s<>)"'`\]|]+/gi;
    let m;
    while ((m = fileUriRe.exec(text)) !== null) {
      const rawUri = m[0];
      addCitationKeys(targetSet, rawUri, baseDirs);
      const trimmed = rawUri.replace(/[.,;:!?。，；：！？]+$/, '');
      if (trimmed !== rawUri) addCitationKeys(targetSet, trimmed, baseDirs);
    }
  }

  // 4. Bare absolute POSIX paths in user/assistant prose (e.g. `/Users/.../note.md` or `- /path/.user_uploaded/a.png`)
  if (text.includes('/')) {
    const absPathRe = /(?:^|[\s"'(\[`:：，,])(\/(?:[^\s"'<>()\[\]`|，。；！？])+)/gm;
    let m;
    while ((m = absPathRe.exec(text)) !== null) {
      const rawPath = m[1];
      if (rawPath.length < 3 || rawPath.startsWith('//')) continue;
      addCitationKeys(targetSet, rawPath, baseDirs);
      const trimmed = rawPath.replace(/[.,;:!?]+$/, '');
      if (trimmed !== rawPath) addCitationKeys(targetSet, trimmed, baseDirs);
    }
  }
}

function isSymlinkEscapeOutsideParent(candidatePath, realPath) {
  try {
    const lst = lstatSync(candidatePath);
    if (lst.isSymbolicLink()) {
      const expectedParent = realpathSync(dirname(candidatePath));
      if (dirname(realPath) !== expectedParent) {
        return true;
      }
      // Even within the same directory, verify symlink doesn't point to a different uncited target
      if (basename(realPath) !== basename(candidatePath)) {
        return true;
      }
    }
  } catch {
    return true;
  }
  // Also verify no intermediate symlink escaped: compare `realpathSync(dirname(candidatePath))` vs `dirname(realPath)`
  try {
    const parentReal = realpathSync(dirname(candidatePath));
    if (dirname(realPath) !== parentReal) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

export class ResourceResolver {
  constructor({ brainScanner, metaStore = null, blockedPaths = [] } = {}) {
    this.brainScanner = brainScanner;
    this.metaStore = metaStore;
    this.blockedPaths = Array.isArray(blockedPaths) ? blockedPaths.filter(Boolean) : [];
    // key: `${convId}:${resourceId}` -> { convId, resourceId, realPath, originalPath, parentResourceId, citedByBoard, registeredAt }
    this.registry = new Map();
    this.transcriptCitationCache = new Map();
    this.parentDocCitationCache = new Map();
  }

  #secret() {
    return this.metaStore?.getHookSecret?.() || 'levity-resource-scope';
  }

  computeId(convId, realPath) {
    return computeResourceId(convId, realPath, this.#secret());
  }

  invalidateConversation(convId) {
    if (!convId) return;
    const lowerPrefix = `${String(convId).toLowerCase()}:`;
    for (const key of [...this.registry.keys()]) {
      if (key.toLowerCase().startsWith(lowerPrefix)) this.registry.delete(key);
    }
    const lowerId = String(convId).toLowerCase();
    for (const key of [...this.transcriptCitationCache.keys()]) {
      if (key.toLowerCase() === lowerId) this.transcriptCitationCache.delete(key);
    }
  }

  #storeEntry(entry) {
    const key = `${entry.convId}:${entry.resourceId}`;
    if (this.registry.has(key)) {
      this.registry.delete(key);
    } else if (this.registry.size >= MAX_REGISTRY_ENTRIES) {
      const oldestKey = this.registry.keys().next().value;
      if (oldestKey !== undefined) this.registry.delete(oldestKey);
    }
    this.registry.set(key, entry);
  }

  #getEntry(convId, resourceId) {
    const key = `${convId}:${resourceId}`;
    const entry = this.registry.get(key) || null;
    if (entry) {
      // Refresh LRU order
      this.registry.delete(key);
      this.registry.set(key, entry);
    }
    return entry;
  }

  registerKnownConversationFile(convId, fullPath) {
    if (!convId || !fullPath) return null;
    const stateDir = this.metaStore?.stateDir || null;
    const secretOpts = { stateDir, blockedPaths: this.blockedPaths };
    if (isBlockedSecretPath(fullPath, null, secretOpts)) return null;
    if (isBlockedSystemGeneratedPath(fullPath, null)) return null;
    let realPath;
    try {
      realPath = realpathSync.native(fullPath);
    } catch {
      return null;
    }
    if (isBlockedSecretPath(fullPath, realPath, secretOpts)) return null;
    if (isBlockedSystemGeneratedPath(fullPath, realPath)) return null;
    const canonicalConvId = this.brainScanner?.resolveConversationDir?.(convId)?.convId || convId;
    const resourceId = this.computeId(canonicalConvId, realPath);
    this.#storeEntry({
      convId: canonicalConvId,
      resourceId,
      realPath,
      originalPath: resolvePath(fullPath),
      parentResourceId: null,
      citedByBoard: false,
      registeredAt: Date.now(),
    });
    return resourceId;
  }

  #getConversationContext(convId) {
    if (!this.brainScanner?.resolveConversationDir) {
      throw new ResourceError(500, 'INTERNAL_ERROR', 'BrainScanner 未提供会话目录解析能力');
    }
    const convInfo = this.brainScanner.resolveConversationDir(convId);
    if (!convInfo) {
      throw new ResourceError(404, 'CONVERSATION_NOT_FOUND', '未找到该会话');
    }
    const workspacePath = this.brainScanner.resolveConversationWorkspacePath
      ? this.brainScanner.resolveConversationWorkspacePath(convId)
      : null;
    return { ...convInfo, workspacePath };
  }

  #getAllowedRoots(convCtx) {
    const roots = [];
    const seen = new Set();
    const addRoot = (rawDir) => {
      if (!rawDir || typeof rawDir !== 'string' || !rawDir.startsWith('/')) return;
      try {
        const real = realpathSync(rawDir);
        if (!real || real === sep || !statSync(real).isDirectory()) return;
        if (!seen.has(real)) {
          seen.add(real);
          roots.push(real);
        }
      } catch {
        // Ignore offline/missing roots
      }
    };

    // (a) Current conversation directory
    addRoot(convCtx.realConvDir);

    // (b) Bound workspacePath + projectsRoot + registered Desktop project roots
    if (convCtx.workspacePath && !convCtx.workspacePath.startsWith('project://')) {
      addRoot(convCtx.workspacePath);
    }
    if (this.brainScanner?.projectsRoot) {
      addRoot(this.brainScanner.projectsRoot);
    }
    if (this.brainScanner?.readDesktopProjects) {
      const desktopProjects = this.brainScanner.readDesktopProjects();
      for (const proj of desktopProjects.values()) {
        if (proj?.folderPath) addRoot(proj.folderPath);
        if (Array.isArray(proj?.folderPaths)) {
          for (const fp of proj.folderPaths) addRoot(fp);
        }
      }
    }

    return roots;
  }

  #isInsideRoot(realPath, rootReal) {
    return realPath.startsWith(rootReal + sep);
  }

  #scanJsonlCitationsIncremental(filePath, prevFileCache, baseDirs, baseKey, extractFromRecord, allowedRootDir) {
    if (!filePath || !allowedRootDir) return { fileCache: null, citedSet: null };
    let realFilePath;
    let fd;
    let fdStat;
    try {
      const lst = lstatSync(filePath);
      if (lst.isSymbolicLink() || !lst.isFile()) return { fileCache: null, citedSet: null };
      realFilePath = realpathSync.native(filePath);
      if (!this.#isInsideRoot(realFilePath, allowedRootDir)) {
        return { fileCache: null, citedSet: null };
      }
      fd = openSync(realFilePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK || 0));
      fdStat = fstatSync(fd, { bigint: true });
      if (!fdStat.isFile()) {
        closeSync(fd);
        return { fileCache: null, citedSet: null };
      }
    } catch {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore
        }
      }
      return { fileCache: null, citedSet: null };
    }

    try {
      const fileSize = Number(fdStat.size);
      const isSameLengthRewrite =
        Boolean(prevFileCache) &&
        prevFileCache.size === fileSize &&
        prevFileCache.mtimeNs !== fdStat.mtimeNs;
      let canReuse =
        Boolean(prevFileCache) &&
        !isSameLengthRewrite &&
        prevFileCache.path === realFilePath &&
        prevFileCache.baseKey === baseKey &&
        prevFileCache.dev === fdStat.dev &&
        prevFileCache.ino === fdStat.ino &&
        fileSize >= prevFileCache.committedOffset;

      if (canReuse && prevFileCache.size === fileSize && prevFileCache.mtimeNs === fdStat.mtimeNs) {
        return { fileCache: prevFileCache, citedSet: prevFileCache.effectiveCitedSet };
      }

      if (canReuse && prevFileCache.committedOffset > 0) {
        const currentBoundarySig = computeFdBoundaryFingerprint(fd, prevFileCache.committedOffset);
        if (currentBoundarySig !== prevFileCache.boundarySig) {
          canReuse = false;
        }
      }

      const committedCitedSet = canReuse ? prevFileCache.committedCitedSet : new Set();
      const startOffset = canReuse ? prevFileCache.committedOffset : 0;

      const processLine = (lineStr, destSet) => {
        let obj;
        try {
          obj = JSON.parse(lineStr);
        } catch {
          return;
        }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
        extractFromRecord(obj, destSet, baseDirs);
      };

      const { committedOffset, tailLine } = readJsonlFdChunked(fd, fileSize, startOffset, (lineStr) => {
        processLine(lineStr, committedCitedSet);
      });

      let effectiveCitedSet = committedCitedSet;
      if (tailLine) {
        const tailSet = new Set();
        processLine(tailLine, tailSet);
        if (tailSet.size > 0) {
          effectiveCitedSet = new Set(committedCitedSet);
          for (const k of tailSet) effectiveCitedSet.add(k);
        }
      }

      const nextCache = {
        path: realFilePath,
        baseKey,
        dev: fdStat.dev,
        ino: fdStat.ino,
        mtimeNs: fdStat.mtimeNs,
        size: fileSize,
        committedOffset,
        boundarySig: computeFdBoundaryFingerprint(fd, committedOffset),
        committedCitedSet,
        effectiveCitedSet,
      };
      return { fileCache: nextCache, citedSet: effectiveCitedSet };
    } catch {
      return { fileCache: null, citedSet: null };
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore
      }
    }
  }

  #getTranscriptAndBoardCitedSet(convCtx) {
    const tPath = this.brainScanner?.findTranscriptPath?.(convCtx.convDir) || null;
    const boardPath = join(convCtx.convDir, '.system_generated', 'swarm', 'board.jsonl');
    const baseDirs = [convCtx.realConvDir];
    if (convCtx.workspacePath && !convCtx.workspacePath.startsWith('project://')) {
      baseDirs.push(canonicalPathSafe(convCtx.workspacePath));
    }
    const baseKey = baseDirs.join('\0');

    const prev = this.transcriptCitationCache.get(convCtx.convId) || null;
    const transcriptResult = this.#scanJsonlCitationsIncremental(
      tPath,
      prev?.transcript || null,
      baseDirs,
      baseKey,
      (step, destSet, dirs) => {
        if (typeof step.content === 'string' && step.content) {
          extractCitationsFromText(step.content, destSet, dirs);
        }
        if (Array.isArray(step.media)) {
          for (const m of step.media) {
            if (typeof m?.uri === 'string' && m.uri) {
              addCitationKeys(destSet, m.uri, dirs);
            }
          }
        }
      },
      convCtx.realConvDir
    );

    // Only scan board.jsonl when swarmDir itself stays safely inside convCtx.realConvDir
    let safeBoardPath = null;
    const swarmDir = join(convCtx.convDir, '.system_generated', 'swarm');
    try {
      if (existsSync(swarmDir)) {
        const sLst = lstatSync(swarmDir);
        if (!sLst.isSymbolicLink() && sLst.isDirectory()) {
          const realSwarmDir = realpathSync.native(swarmDir);
          if (realSwarmDir.startsWith(convCtx.realConvDir + sep) && existsSync(boardPath)) {
            const bReal = realpathSync.native(boardPath);
            if (bReal.startsWith(realSwarmDir + sep)) {
              safeBoardPath = bReal;
            }
          }
        }
      }
    } catch {
      safeBoardPath = null;
    }

    const boardResult = this.#scanJsonlCitationsIncremental(
      safeBoardPath,
      prev?.board || null,
      baseDirs,
      baseKey,
      (msg, destSet, dirs) => {
        if (typeof msg.text === 'string' && msg.text) {
          extractCitationsFromText(msg.text, destSet, dirs);
        }
      },
      convCtx.realConvDir
    );

    const combined = new Set();
    if (transcriptResult.citedSet) {
      for (const k of transcriptResult.citedSet) combined.add(k);
    }
    if (boardResult.citedSet) {
      for (const k of boardResult.citedSet) combined.add(k);
    }

    if (this.transcriptCitationCache.size >= MAX_CITATION_CACHE_ENTRIES && !this.transcriptCitationCache.has(convCtx.convId)) {
      const oldest = this.transcriptCitationCache.keys().next().value;
      if (oldest !== undefined) this.transcriptCitationCache.delete(oldest);
    }
    this.transcriptCitationCache.set(convCtx.convId, {
      transcript: transcriptResult.fileCache,
      board: boardResult.fileCache,
    });
    return combined;
  }

  #getParentDocCitedSet(parentRealPath) {
    let opened;
    try {
      opened = openVerifiedFileDescriptor(parentRealPath);
    } catch {
      return new Set();
    }
    try {
      const st = opened.statBig;
      if (Number(st.size) > MARKDOWN_RENDER_MAX_BYTES) {
        return new Set();
      }
      const cacheKey = `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
      const cached = this.parentDocCitationCache.get(parentRealPath);
      if (cached && cached.key === cacheKey) {
        return cached.citedSet;
      }

      const citedSet = new Set();
      const baseDirs = [dirname(parentRealPath)];
      const text = readFileSync(opened.fd, 'utf-8');
      extractCitationsFromText(text, citedSet, baseDirs);

      if (this.parentDocCitationCache.size >= MAX_CITATION_CACHE_ENTRIES) {
        const oldest = this.parentDocCitationCache.keys().next().value;
        if (oldest !== undefined) this.parentDocCitationCache.delete(oldest);
      }
      this.parentDocCitationCache.set(parentRealPath, { key: cacheKey, citedSet });
      return citedSet;
    } catch {
      return new Set();
    } finally {
      try {
        closeSync(opened.fd);
      } catch {
        // Ignore
      }
    }
  }

  #isPathCitedInSet(citedSet, candidatePath, realPath) {
    if (!citedSet || citedSet.size === 0) return false;
    if (isSymlinkEscapeOutsideParent(candidatePath, realPath)) {
      return false;
    }
    return citedSet.has(realPath) || citedSet.has(resolvePath(candidatePath)) || citedSet.has(canonicalCitationKey(candidatePath));
  }

  #computeRelativePath(convCtx, realPath) {
    const toPosix = (p) => p.split(sep).join(posix.sep);
    if (this.#isInsideRoot(realPath, convCtx.realConvDir)) {
      return toPosix(relative(convCtx.realConvDir, realPath));
    }
    if (convCtx.workspacePath && !convCtx.workspacePath.startsWith('project://')) {
      const realWs = canonicalPathSafe(convCtx.workspacePath);
      if (realWs && realWs !== sep && this.#isInsideRoot(realPath, realWs)) {
        return toPosix(relative(realWs, realPath));
      }
    }
    if (this.brainScanner?.projectsRoot) {
      const realProjects = canonicalPathSafe(this.brainScanner.projectsRoot);
      if (realProjects && realProjects !== sep && this.#isInsideRoot(realPath, realProjects)) {
        return toPosix(relative(realProjects, realPath));
      }
    }
    return null;
  }

  #buildDescriptor(convCtx, { resourceId, realPath, statBig, lineStart = null, lineEnd = null }) {
    const info = classifyResourceFile(realPath);
    return {
      resourceId,
      name: basename(realPath),
      relativePath: this.#computeRelativePath(convCtx, realPath),
      ext: info.ext,
      kind: info.kind,
      mimeType: info.mimeType,
      language: info.language,
      sizeBytes: Number(statBig.size),
      updatedAt: new Date(Number(statBig.mtimeNs) / 1e6).toISOString(),
      etag: fileStatEtag('res', statBig),
      lineStart: lineStart ?? null,
      lineEnd: lineEnd ?? null,
      isTextPreviewable: info.isTextPreviewable,
    };
  }

  #verifyPathAccess(convCtx, { candidatePath, parentEntry = null, depth = 0, allowBoardCitation = false }) {
    const stateDir = this.metaStore?.stateDir || null;
    const secretOpts = { stateDir, blockedPaths: this.blockedPaths };
    const normalizedCandidate = resolvePath(candidatePath);

    // 1. Check hard credential/secret blocklist & .system_generated on original path BEFORE probing existence
    if (isBlockedSecretPath(normalizedCandidate, null, secretOpts)) {
      throw new ResourceError(403, 'FORBIDDEN_SECRET', '出于安全策略，该凭据或内部配置文件不可访问');
    }
    if (isBlockedSystemGeneratedPath(normalizedCandidate, null)) {
      throw new ResourceError(403, 'FORBIDDEN_INTERNAL', '系统内部状态文件不可直接访问');
    }

    // 2. Resolve realpath & re-check blocklists
    if (!existsSync(normalizedCandidate)) {
      throw new ResourceError(404, 'NOT_FOUND', 'Mac 上未找到该文件');
    }
    let realPath;
    try {
      realPath = realpathSync(normalizedCandidate);
    } catch {
      throw new ResourceError(404, 'NOT_FOUND', 'Mac 上未找到该文件');
    }

    if (isBlockedSecretPath(normalizedCandidate, realPath, secretOpts)) {
      throw new ResourceError(403, 'FORBIDDEN_SECRET', '出于安全策略，该凭据或内部配置文件不可访问');
    }
    if (isBlockedSystemGeneratedPath(normalizedCandidate, realPath)) {
      throw new ResourceError(403, 'FORBIDDEN_INTERNAL', '系统内部状态文件不可直接访问');
    }

    const statBig = statBigIntSafe(realPath);
    if (!statBig) {
      throw new ResourceError(404, 'NOT_FOUND', 'Mac 上未找到该文件');
    }
    if (!statBig.isFile()) {
      throw new ResourceError(400, 'NOT_A_FILE', '该路径是目录而非文件');
    }

    // 2.5. Reject symlink escape out of current conversation directory immediately
    const logicalConvDir = resolvePath(convCtx.convDir);
    const claimedInsideConv =
      normalizedCandidate.startsWith(logicalConvDir + sep) ||
      normalizedCandidate.startsWith(convCtx.realConvDir + sep);
    if (claimedInsideConv && !this.#isInsideRoot(realPath, convCtx.realConvDir)) {
      throw new ResourceError(403, 'FORBIDDEN_SYMLINK', '拒绝访问逃逸出会话目录的符号链接');
    }

    // 3. Containment checks: (a) convDir, (b) workspacePath + projectsRoot + Desktop project roots
    const allowedRoots = this.#getAllowedRoots(convCtx);
    for (const root of allowedRoots) {
      if (this.#isInsideRoot(realPath, root)) {
        return { realPath, originalPath: normalizedCandidate, statBig };
      }
    }

    // 4. (c) Cited in conversation transcript / Swarm board
    if (allowBoardCitation) {
      if (!isSymlinkEscapeOutsideParent(normalizedCandidate, realPath)) {
        return { realPath, originalPath: normalizedCandidate, statBig };
      }
      throw new ResourceError(403, 'FORBIDDEN_SYMLINK', '拒绝访问越权符号链接目标');
    }

    const transcriptCited = this.#getTranscriptAndBoardCitedSet(convCtx);
    if (this.#isPathCitedInSet(transcriptCited, normalizedCandidate, realPath)) {
      return { realPath, originalPath: normalizedCandidate, statBig };
    }

    // 5. (c) Cited in an already-authorized parent Markdown document
    if (parentEntry && depth < MAX_PARENT_VERIFY_DEPTH) {
      // Re-verify parent authorization first
      const verifiedParent = this.#verifyStoredEntry(convCtx, parentEntry, depth + 1);
      const parentCited = this.#getParentDocCitedSet(verifiedParent.realPath);
      if (this.#isPathCitedInSet(parentCited, normalizedCandidate, realPath)) {
        return { realPath, originalPath: normalizedCandidate, statBig };
      }
    }

    throw new ResourceError(403, 'FORBIDDEN_PATH', '该文件不在当前会话或工作区允许访问的范围内');
  }

  #verifyStoredEntry(convCtx, entry, depth = 0) {
    if (!entry || entry.convId !== convCtx.convId) {
      throw new ResourceError(404, 'RESOURCE_NOT_FOUND', '资源不存在或已失效');
    }
    if (depth > MAX_PARENT_VERIFY_DEPTH) {
      throw new ResourceError(403, 'FORBIDDEN_PATH', '资源引用层级过深');
    }
    const parentEntry = entry.parentResourceId ? this.#getEntry(convCtx.convId, entry.parentResourceId) : null;
    const verified = this.#verifyPathAccess(convCtx, {
      candidatePath: entry.originalPath,
      parentEntry,
      depth,
      allowBoardCitation: false, // Always re-verify against live transcript/board/roots!
    });
    // Prevent TOCTOU symlink swap changing the underlying canonical target of an existing resourceId
    if (verified.realPath !== entry.realPath) {
      throw new ResourceError(403, 'FORBIDDEN_SYMLINK', '资源真实路径已变化，拒绝访问');
    }
    return verified;
  }

  #findFallbackTopLevelArtifactEntry(convCtx, resourceId) {
    try {
      const entries = readdirSync(convCtx.convDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const full = join(convCtx.convDir, entry.name);
        let real;
        try {
          real = realpathSync(full);
        } catch {
          continue;
        }
        if (!this.#isInsideRoot(real, convCtx.realConvDir)) continue;
        const rid = this.computeId(convCtx.convId, real);
        if (rid === resourceId) {
          const restored = {
            convId: convCtx.convId,
            resourceId: rid,
            realPath: real,
            originalPath: resolvePath(full),
            parentResourceId: null,
            citedByBoard: false,
            registeredAt: Date.now(),
          };
          this.#storeEntry(restored);
          return restored;
        }
      }
    } catch {
      // Ignore directory read error
    }
    return null;
  }

  resolveResource({ convId, url, parentResourceId = null, messageId = null, _allowBoardCitation = false }) {
    const convCtx = this.#getConversationContext(convId);
    const canonicalConvId = convCtx.convId;
    const parsed = parseResourceTarget(url);

    // Case 1: levity-file:///r/<resourceId>
    if (parsed.kind === 'resource_id') {
      const entry =
        this.#getEntry(canonicalConvId, parsed.resourceId) ||
        this.#findFallbackTopLevelArtifactEntry(convCtx, parsed.resourceId);
      if (!entry) {
        throw new ResourceError(404, 'RESOURCE_NOT_FOUND', '未找到该资源引用');
      }
      const verified = this.#verifyStoredEntry(convCtx, entry, 0);
      const descriptor = this.#buildDescriptor(convCtx, {
        resourceId: entry.resourceId,
        realPath: verified.realPath,
        statBig: verified.statBig,
        lineStart: parsed.lineStart,
        lineEnd: parsed.lineEnd,
      });
      return { descriptor, entry, statBig: verified.statBig, convCtx };
    }

    // Resolve optional parentResourceId (must belong to same convId & pass live re-verification)
    let parentEntry = null;
    let parentRealDir = null;
    if (parentResourceId) {
      const cleanParentId = String(parentResourceId).trim().toLowerCase();
      if (!RESOURCE_ID_RE.test(cleanParentId)) {
        throw new ResourceError(400, 'INVALID_PARENT_RESOURCE', '无效的父文档资源 ID');
      }
      parentEntry =
        this.#getEntry(canonicalConvId, cleanParentId) ||
        this.#findFallbackTopLevelArtifactEntry(convCtx, cleanParentId);
      if (!parentEntry) {
        throw new ResourceError(404, 'PARENT_RESOURCE_NOT_FOUND', '未找到父文档资源');
      }
      const verifiedParent = this.#verifyStoredEntry(convCtx, parentEntry, 0);
      parentRealDir = dirname(verifiedParent.realPath);
    }

    // Build ordered candidate paths (try raw first, then literal `?` / single-pass percent decode / anchor fallback)
    const buildPathVariants = (rawPath, anchorFallback, literalQueryFallback, fromFileUri) => {
      const list = [rawPath];
      if (literalQueryFallback && !list.includes(literalQueryFallback)) {
        list.push(literalQueryFallback);
      }
      if (!fromFileUri && /%[0-9A-Fa-f]{2}/.test(rawPath)) {
        const decoded = safeSinglePassDecodePercent(rawPath);
        if (decoded !== rawPath && !list.includes(decoded)) list.push(decoded);
      }
      if (anchorFallback && anchorFallback !== rawPath) {
        if (!list.includes(anchorFallback)) list.push(anchorFallback);
        if (!fromFileUri && /%[0-9A-Fa-f]{2}/.test(anchorFallback)) {
          const decodedAnchor = safeSinglePassDecodePercent(anchorFallback);
          if (decodedAnchor !== anchorFallback && !list.includes(decodedAnchor)) list.push(decodedAnchor);
        }
      }
      return list;
    };

    const rawVariants = buildPathVariants(
      parsed.path,
      parsed.anchorFallbackPath,
      parsed.literalQueryFallbackPath,
      parsed.fromFileUri
    );
    const candidatePaths = [];
    if (parsed.kind === 'absolute') {
      for (const v of rawVariants) candidatePaths.push(resolvePath(v));
    } else {
      const baseDirs = [];
      if (parentRealDir) {
        baseDirs.push(parentRealDir);
      } else {
        baseDirs.push(convCtx.realConvDir);
        if (convCtx.workspacePath && !convCtx.workspacePath.startsWith('project://')) {
          baseDirs.push(canonicalPathSafe(convCtx.workspacePath));
        }
      }
      for (const baseDir of baseDirs) {
        for (const v of rawVariants) {
          candidatePaths.push(resolvePath(baseDir, v));
        }
      }
    }

    // First check hard secret blocklist on ALL candidate paths before probing existence
    const stateDir = this.metaStore?.stateDir || null;
    const secretOpts = { stateDir, blockedPaths: this.blockedPaths };
    for (const c of candidatePaths) {
      if (isBlockedSecretPath(c, null, secretOpts)) {
        throw new ResourceError(403, 'FORBIDDEN_SECRET', '出于安全策略，该凭据或内部配置文件不可访问');
      }
    }

    // Pick first existing candidate (or first candidate if none exist, so proper 403/404 is returned)
    let chosenCandidate = candidatePaths[0];
    for (const c of candidatePaths) {
      if (existsSync(c)) {
        chosenCandidate = c;
        break;
      }
    }

    const verified = this.#verifyPathAccess(convCtx, {
      candidatePath: chosenCandidate,
      parentEntry,
      depth: 0,
      allowBoardCitation: _allowBoardCitation,
    });

    const resourceId = this.computeId(canonicalConvId, verified.realPath);
    const existing = this.#getEntry(canonicalConvId, resourceId);
    const entry = {
      convId: canonicalConvId,
      resourceId,
      realPath: verified.realPath,
      originalPath: verified.originalPath,
      parentResourceId: parentEntry?.resourceId || existing?.parentResourceId || null,
      citedByBoard: Boolean(_allowBoardCitation || existing?.citedByBoard),
      registeredAt: Date.now(),
      ...(messageId ? { messageId: String(messageId) } : {}),
    };
    this.#storeEntry(entry);

    const descriptor = this.#buildDescriptor(convCtx, {
      resourceId,
      realPath: verified.realPath,
      statBig: verified.statBig,
      lineStart: parsed.lineStart,
      lineEnd: parsed.lineEnd,
    });
    return { descriptor, entry, statBig: verified.statBig, convCtx };
  }

  getAuthorizedResource(convId, resourceId) {
    const cleanId = String(resourceId || '').trim().toLowerCase();
    if (!RESOURCE_ID_RE.test(cleanId)) {
      throw new ResourceError(400, 'INVALID_RESOURCE_ID', '无效的资源 ID');
    }
    const convCtx = this.#getConversationContext(convId);
    const canonicalConvId = convCtx.convId;
    const entry =
      this.#getEntry(canonicalConvId, cleanId) ||
      this.#findFallbackTopLevelArtifactEntry(convCtx, cleanId);
    if (!entry) {
      throw new ResourceError(404, 'RESOURCE_NOT_FOUND', '资源不存在或已过期，请重新解析');
    }
    const verified = this.#verifyStoredEntry(convCtx, entry, 0);
    const descriptor = this.#buildDescriptor(convCtx, {
      resourceId: entry.resourceId,
      realPath: verified.realPath,
      statBig: verified.statBig,
    });
    return { descriptor, entry, statBig: verified.statBig, convCtx };
  }

  renderMarkdownResource(convId, resourceId) {
    const { descriptor: initialDescriptor, entry, statBig: expectedStat, convCtx } = this.getAuthorizedResource(convId, resourceId);
    if (initialDescriptor.kind !== 'markdown') {
      throw new ResourceError(400, 'UNSUPPORTED_VARIANT', '仅 Markdown 文档支持 rendered 渲染模式');
    }

    const { fd, statBig } = openVerifiedFileDescriptor(entry.realPath, expectedStat);
    let rawMarkdown;
    try {
      if (Number(statBig.size) > MARKDOWN_RENDER_MAX_BYTES) {
        throw new ResourceError(413, 'PAYLOAD_TOO_LARGE', 'Markdown 文档超过 10 MiB 渲染上限');
      }
      rawMarkdown = readFileSync(fd, 'utf-8');
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore
      }
    }

    const descriptor = this.#buildDescriptor(convCtx, {
      resourceId: entry.resourceId,
      realPath: entry.realPath,
      statBig,
    });
    const canonicalConvId = convCtx.convId;
    const images = [];
    const seenImageIds = new Set();
    const links = [];
    const seenLinkKeys = new Set();
    const childStatSigs = [];

    const rewritten = walkMarkdownSegments(rawMarkdown, {
      onImage: ({ altText, target, trailing }) => {
        if (isExternalOrNonFileTarget(target)) return null;
        try {
          const resolved = this.resolveResource({
            convId: canonicalConvId,
            url: target,
            parentResourceId: entry.resourceId,
          });
          if (resolved.descriptor.kind !== 'image') return null;
          const imgDesc = resolved.descriptor;
          if (!seenImageIds.has(imgDesc.resourceId)) {
            seenImageIds.add(imgDesc.resourceId);
            const cleanCaption = String(altText || '').replace(/[\r\n]+/g, ' ').trim();
            const imgDims = readImageDimensions(resolved.realPath, resolved.statBig);
            images.push({
              resourceId: imgDesc.resourceId,
              name: imgDesc.name,
              caption: cleanCaption || null,
              mimeType: imgDesc.mimeType,
              sizeBytes: imgDesc.sizeBytes,
              ...(imgDims ? { width: imgDims.width, height: imgDims.height } : {}),
            });
            childStatSigs.push(`i:${imgDesc.resourceId}:${resolved.statBig.ino}:${resolved.statBig.mtimeNs}:${resolved.statBig.size}`);
          }
          return `![${altText}](levity-file:///r/${imgDesc.resourceId}${trailing})`;
        } catch {
          return null;
        }
      },
      onLink: ({ target }) => {
        if (isExternalOrNonFileTarget(target)) return;
        try {
          const resolved = this.resolveResource({
            convId: canonicalConvId,
            url: target,
            parentResourceId: entry.resourceId,
          });
          const d = resolved.descriptor;
          const dedupKey = `${target}|${d.resourceId}|${d.lineStart ?? ''}|${d.lineEnd ?? ''}`;
          if (!seenLinkKeys.has(dedupKey)) {
            seenLinkKeys.add(dedupKey);
            links.push({
              rawTarget: target,
              resourceId: d.resourceId,
              name: d.name,
              kind: d.kind,
              lineStart: d.lineStart,
              lineEnd: d.lineEnd,
            });
            childStatSigs.push(`l:${d.resourceId}:${resolved.statBig.ino}:${resolved.statBig.mtimeNs}:${resolved.statBig.size}`);
          }
        } catch {
          // Unresolvable or blocked link — leave untouched and omit from resolved links list
        }
      },
    });

    const etagHash = createHash('sha1')
      .update(`${RENDER_VERSION}|${statBig.ino}:${statBig.mtimeNs}:${statBig.size}|${childStatSigs.join('|')}`)
      .digest('hex')
      .slice(0, 16);
    const etag = `W/"rm-${etagHash}"`;

    return {
      etag,
      payload: {
        ok: true,
        resource: descriptor,
        markdown: rewritten,
        images,
        links,
      },
    };
  }

  readSwarmBoard(convId, { limit = 80 } = {}) {
    const convCtx = this.#getConversationContext(convId);
    const canonicalConvId = convCtx.convId;
    const stateDir = this.metaStore?.stateDir || null;
    const swarmDir = join(convCtx.convDir, '.system_generated', 'swarm');
    const swarmFiles = ['swarm.json', 'plan.json', 'members.json', 'board.jsonl'];

    let swarmDirLst;
    try {
      swarmDirLst = lstatSync(swarmDir);
    } catch {
      swarmDirLst = null;
    }

    if (!swarmDirLst) {
      return {
        ok: true,
        available: false,
        title: '',
        goal: null,
        threads: [],
        tasks: {},
        members: [],
        messages: [],
        screenshots: [],
        totalMessages: 0,
      };
    }

    if (swarmDirLst.isSymbolicLink() || !swarmDirLst.isDirectory()) {
      throw new ResourceError(403, 'FORBIDDEN_SYMLINK', 'Swarm 目录包含非法符号链接');
    }
    let realSwarmDir;
    try {
      realSwarmDir = realpathSync.native(swarmDir);
    } catch {
      throw new ResourceError(403, 'FORBIDDEN_SYMLINK', 'Swarm 目录无法安全解析');
    }
    if (!realSwarmDir.startsWith(convCtx.realConvDir + sep)) {
      throw new ResourceError(403, 'FORBIDDEN_SYMLINK', 'Swarm 目录超出当前会话目录范围');
    }

    const openSafeSwarmFile = (fileName) => {
      const candidate = join(realSwarmDir, fileName);
      let lst;
      try {
        lst = lstatSync(candidate);
      } catch {
        return null;
      }
      if (lst.isSymbolicLink()) {
        throw new ResourceError(403, 'FORBIDDEN_SYMLINK', 'Swarm 数据文件包含非法符号链接');
      }
      let realFile;
      try {
        realFile = realpathSync.native(candidate);
      } catch {
        return null;
      }
      if (!realFile.startsWith(realSwarmDir + sep) || isBlockedSecretPath(candidate, realFile, { stateDir, blockedPaths: this.blockedPaths })) {
        throw new ResourceError(403, 'FORBIDDEN_SYMLINK', 'Swarm 数据文件路径越界');
      }
      const stExpected = statBigIntSafe(realFile);
      if (!stExpected) return null;
      return openVerifiedFileDescriptor(realFile, stExpected);
    };

    const hasAnySwarmFile = swarmFiles.some((f) => {
      try {
        lstatSync(join(realSwarmDir, f));
        return true;
      } catch {
        return false;
      }
    });

    if (!hasAnySwarmFile) {
      return {
        ok: true,
        available: false,
        title: '',
        goal: null,
        threads: [],
        tasks: {},
        members: [],
        messages: [],
        screenshots: [],
        totalMessages: 0,
      };
    }

    const readJsonSafe = (fileName) => {
      const opened = openSafeSwarmFile(fileName);
      if (!opened) return null;
      try {
        return JSON.parse(readFileSync(opened.fd, 'utf-8'));
      } catch {
        return null;
      } finally {
        try {
          closeSync(opened.fd);
        } catch {
          // Ignore
        }
      }
    };

    // Verify swarm.json containment too if present
    readJsonSafe('swarm.json');
    const planJson = readJsonSafe('plan.json');
    const membersJson = readJsonSafe('members.json');

    // Goal
    let goal = null;
    if (planJson?.goal && typeof planJson.goal === 'object' && !Array.isArray(planJson.goal)) {
      const gTitle = String(planJson.goal.title ?? '').trim();
      const gLine = String(planJson.goal.line ?? '').trim();
      if (gTitle || gLine) {
        goal = { title: gTitle, line: gLine };
      }
    }

    // Threads
    const threads = Array.isArray(planJson?.threads)
      ? planJson.threads
          .filter((t) => t && typeof t === 'object' && !Array.isArray(t))
          .map((t, idx) => ({
            id: String(t.id || `thread-${idx}`),
            title: String(t.title ?? ''),
            goal: String(t.goal ?? ''),
            tasks: Array.isArray(t.tasks) ? t.tasks.map((x) => String(x ?? '')) : [],
          }))
      : [];

    // Tasks
    const tasks = {};
    if (planJson?.tasks && typeof planJson.tasks === 'object' && !Array.isArray(planJson.tasks)) {
      for (const [k, v] of Object.entries(planJson.tasks)) {
        tasks[String(k)] = typeof v === 'string' ? v : String(v ?? '');
      }
    }

    // Board messages (chunked read from verified fd; tolerate partial trailing JSONL line & non-object JSONL entries)
    const allMessages = [];
    const lastPostByAgent = new Map();
    const screenshots = [];
    let maxSeq = 0;
    const openedBoard = openSafeSwarmFile('board.jsonl');
    if (openedBoard) {
      const processBoardLine = (trimmed) => {
        let obj;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          // Gracefully tolerate truncated/partial trailing JSONL line
          return;
        }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
        let seq;
        if (Number.isInteger(obj.seq) && obj.seq > 0) {
          seq = obj.seq;
          if (seq > maxSeq) maxSeq = seq;
        } else {
          maxSeq += 1;
          seq = maxSeq;
        }
        const agent = String(obj.agent || 'unknown');
        const text = String(obj.text ?? '');
        const time = String(obj.time || '');
        const kind = typeof obj.kind === 'string' && obj.kind.trim() ? obj.kind.trim() : null;

        allMessages.push({ seq, agent, text, time, kind });
        const prevPost = lastPostByAgent.get(agent);
        if (!prevPost || seq >= prevPost.seq) {
          lastPostByAgent.set(agent, { seq, time });
        }

        // Extract `Screenshot: <abs-path> | <caption>` entries and resolve through security guard
        const shotEntries = extractScreenshotLines(text);
        const seenInSeq = new Set();
        for (const shot of shotEntries) {
          try {
            const resolved = this.resolveResource({
              convId: canonicalConvId,
              url: shot.rawPath,
              _allowBoardCitation: true,
            });
            if (resolved.descriptor.kind !== 'image') continue;
            const rid = resolved.descriptor.resourceId;
            if (seenInSeq.has(rid)) continue;
            seenInSeq.add(rid);
            screenshots.push({
              seq,
              agent,
              caption: shot.caption || resolved.descriptor.name,
              time,
              resourceId: rid,
              name: resolved.descriptor.name,
            });
          } catch {
            // Skip invalid/missing/blocked screenshot targets silently
          }
        }
      };

      try {
        const { tailLine } = readJsonlFdChunked(openedBoard.fd, Number(openedBoard.statBig.size), 0, processBoardLine);
        if (tailLine) processBoardLine(tailLine);
      } catch {
        // Ignore unreadable board.jsonl
      } finally {
        try {
          closeSync(openedBoard.fd);
        } catch {
          // Ignore
        }
      }
    }

    // Members + live subagent runState / activityDetail merge
    const members = [];
    const rawMembersMap =
      membersJson?.members && typeof membersJson.members === 'object' && !Array.isArray(membersJson.members)
        ? membersJson.members
        : {};
    for (const [name, m] of Object.entries(rawMembersMap)) {
      if (!m || typeof m !== 'object') continue;
      const memberConvId = typeof m.conversation_id === 'string' && m.conversation_id.trim()
        ? m.conversation_id.trim()
        : (typeof m.conversationId === 'string' && m.conversationId.trim() ? m.conversationId.trim() : null);
      const role = String(m.role || (name === 'coordinator' ? 'coordinator' : 'worker'));
      const model =
        (typeof m.applied_model === 'string' && m.applied_model.trim()) ||
        (typeof m.model === 'string' && m.model.trim()) ||
        (typeof m.desired_model === 'string' && m.desired_model.trim()) ||
        null;
      const phaseUpper = String(m.phase || '').toUpperCase();
      const desiredUpper = String(m.desired_state || '').toUpperCase();
      const killed = Boolean(m.killed || phaseUpper === 'KILLED' || desiredUpper === 'KILLED');

      const live =
        !killed && memberConvId && this.brainScanner?.getSwarmMemberLiveState
          ? this.brainScanner.getSwarmMemberLiveState(memberConvId, canonicalConvId)
          : null;

      let state = 'waiting';
      if (killed) {
        state = 'killed';
      } else if (live?.runState === 'running') {
        state = 'working';
      } else if (phaseUpper === 'STOPPED') {
        state = 'stopped';
      } else if (live?.runState === 'idle') {
        state = 'waiting';
      } else if (String(m.wake_mode || '').toLowerCase() === 'working') {
        state = 'working';
      }

      const lastPost = lastPostByAgent.get(name) || null;
      members.push({
        name,
        conversationId: memberConvId,
        role,
        model,
        state,
        killed,
        activityDetail: live?.activityDetail ? String(live.activityDetail) : null,
        lastPostSeq: lastPost ? lastPost.seq : null,
        lastPostTime: lastPost && lastPost.time ? lastPost.time : null,
      });
    }

    members.sort((a, b) => {
      if ((a.role === 'coordinator') !== (b.role === 'coordinator')) {
        return a.role === 'coordinator' ? -1 : 1;
      }
      if (a.killed !== b.killed) return a.killed ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

    const title = String(membersJson?.title || goal?.title || '').trim();
    const totalMessages = allMessages.length;
    const effectiveLimit = Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.floor(limit)) : 0;
    const messages =
      effectiveLimit > 0 && totalMessages > effectiveLimit
        ? allMessages.slice(totalMessages - effectiveLimit)
        : allMessages;

    return {
      ok: true,
      available: true,
      title,
      goal,
      threads,
      tasks,
      members,
      messages,
      screenshots,
      totalMessages,
    };
  }
}
