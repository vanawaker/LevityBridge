/**
 * Surrogate-safe UTF-16 string slicing and strict-UTF-8 / RFC 8259 JSON serialization.
 *
 * JavaScript's `String.prototype.slice` cuts on UTF-16 code units and can bisect
 * supplementary Unicode characters (e.g. emoji) into lone surrogates (`U+D800`–`U+DFFF`).
 * Node's `JSON.stringify` emits lone surrogates as `\ud83d`, which strict JSON decoders
 * (including Apple Foundation's `JSONDecoder`) reject as malformed JSON.
 */

export function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

export function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function safeSliceStart(str, idx) {
  const s = String(str ?? '');
  if (!Number.isFinite(idx) || idx <= 0) return 0;
  if (idx >= s.length) return s.length;
  return isLowSurrogate(s.charCodeAt(idx)) ? idx + 1 : idx;
}

export function safeSliceEnd(str, idx) {
  const s = String(str ?? '');
  if (!Number.isFinite(idx) || idx <= 0) return 0;
  if (idx >= s.length) return s.length;
  // Back off 1 UTF-16 code unit ONLY when cutting inside an actual valid surrogate pair
  // (high surrogate at idx - 1 paired with low surrogate at idx); preserve pre-existing lone
  // high surrogates so `toWellFormedString` replaces them visibly with U+FFFD.
  return isHighSurrogate(s.charCodeAt(idx - 1)) && isLowSurrogate(s.charCodeAt(idx)) ? idx - 1 : idx;
}

export function toWellFormedString(str) {
  const s = String(str ?? '');
  if (typeof s.isWellFormed === 'function') {
    return s.isWellFormed() ? s : s.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < s.length && isLowSurrogate(s.charCodeAt(i + 1))) {
        out += s[i] + s[i + 1];
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (isLowSurrogate(code)) {
      out += '\uFFFD';
    } else {
      out += s[i];
    }
  }
  return out;
}

/**
 * Truncates `str` to at most `maxUnits` UTF-16 code units without splitting a
 * surrogate pair, and heals any remaining lone surrogates.
 */
export function safeTruncate(str, maxUnits) {
  const s = String(str ?? '');
  if (!Number.isFinite(maxUnits) || maxUnits <= 0 || s.length === 0) return '';
  const sliced = s.length <= maxUnits ? s : s.slice(0, safeSliceEnd(s, maxUnits));
  return toWellFormedString(sliced);
}

const HEX4_RE = /^[0-9a-fA-F]{4}$/;

/**
 * Replaces lone UTF-16 surrogate `\uXXXX` escapes inside serialized JSON text with `\ufffd`
 * while preserving valid surrogate pairs (`\uD8xx\uDCxx`) and literal escaped text (`\\ud83d`).
 */
export function sanitizeJsonLoneSurrogates(jsonText) {
  const s = toWellFormedString(jsonText);
  if (s.indexOf('\\ud') === -1 && s.indexOf('\\uD') === -1) {
    return s;
  }

  let out = '';
  let lastFlushed = 0;
  let i = 0;
  const len = s.length;

  while (i < len) {
    const bs = s.indexOf('\\', i);
    if (bs === -1) break;

    let runEnd = bs + 1;
    while (runEnd < len && s.charCodeAt(runEnd) === 0x5c) {
      runEnd += 1;
    }
    const slashes = runEnd - bs;

    if (
      (slashes & 1) === 1 &&
      runEnd + 5 <= len &&
      s.charCodeAt(runEnd) === 0x75 // 'u'
    ) {
      const hex = s.slice(runEnd + 1, runEnd + 5);
      if (HEX4_RE.test(hex)) {
        const code = parseInt(hex, 16);
        if (isHighSurrogate(code)) {
          const nextEsc = runEnd + 5;
          if (
            nextEsc + 6 <= len &&
            s.charCodeAt(nextEsc) === 0x5c &&
            s.charCodeAt(nextEsc + 1) === 0x75
          ) {
            const nextHex = s.slice(nextEsc + 2, nextEsc + 6);
            if (HEX4_RE.test(nextHex) && isLowSurrogate(parseInt(nextHex, 16))) {
              // Valid surrogate pair escape; preserve both units untouched.
              i = nextEsc + 6;
              continue;
            }
          }
          // Lone high surrogate escape -> replace `\uXXXX` with `\ufffd`
          out += s.slice(lastFlushed, runEnd - 1) + '\\ufffd';
          lastFlushed = runEnd + 5;
          i = lastFlushed;
          continue;
        }
        if (isLowSurrogate(code)) {
          // Lone low surrogate escape -> replace `\uXXXX` with `\ufffd`
          out += s.slice(lastFlushed, runEnd - 1) + '\\ufffd';
          lastFlushed = runEnd + 5;
          i = lastFlushed;
          continue;
        }
      }
    }

    i = runEnd;
  }

  if (lastFlushed === 0) return s;
  return out + s.slice(lastFlushed);
}

/**
 * Fast RFC 8259 / Foundation-compatible JSON serializer that guarantees zero lone
 * UTF-16 surrogates across both keys and values.
 */
export function safeJsonStringify(value, space = undefined) {
  const raw = JSON.stringify(value, undefined, space);
  if (raw === undefined) return undefined;
  return sanitizeJsonLoneSurrogates(raw);
}
