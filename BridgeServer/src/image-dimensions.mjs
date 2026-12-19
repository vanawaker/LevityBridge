/**
 * Zero-dependency image dimension reader for PNG, JPEG (with EXIF orientation),
 * WebP (VP8/VP8L/VP8X), GIF, and ISOBMFF (HEIC/HEIF/AVIF).
 *
 * Used by BridgeServer to emit `width` and `height` on image `MessageAttachment`
 * payloads so the iOS client reserves exact display frames before thumbnails load.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';

const MAX_DIM = 65535;
const HEADER_READ_BYTES = 131072; // 128 KiB covers EXIF APP1 + SOF / ISOBMFF meta boxes
const MAX_CACHE_ENTRIES = 2048;

const dimCache = new Map(); // cacheKey -> { width, height } | null

function validDims(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  if (width < 1 || height < 1 || width > MAX_DIM || height > MAX_DIM) return null;
  return { width, height };
}

function parseExifOrientation(buf, tiffStart, limit) {
  if (tiffStart + 8 > limit) return 1;
  const byteOrder = buf.toString('ascii', tiffStart, tiffStart + 2);
  const le = byteOrder === 'II';
  if (!le && byteOrder !== 'MM') return 1;

  const readU16 = (pos) => (le ? buf.readUInt16LE(pos) : buf.readUInt16BE(pos));
  const readU32 = (pos) => (le ? buf.readUInt32LE(pos) : buf.readUInt32BE(pos));

  if (readU16(tiffStart + 2) !== 42) return 1;
  const ifdOffset = readU32(tiffStart + 4);
  const ifdPos = tiffStart + ifdOffset;
  if (ifdPos < tiffStart + 8 || ifdPos + 2 > limit) return 1;

  const entryCount = Math.min(readU16(ifdPos), 128);
  for (let i = 0; i < entryCount; i += 1) {
    const entry = ifdPos + 2 + i * 12;
    if (entry + 12 > limit) break;
    const tag = readU16(entry);
    if (tag === 0x0112) {
      const value = readU16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function parseJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  let orientation = 1;

  while (offset + 1 < buf.length) {
    while (offset < buf.length && buf[offset] !== 0xff) {
      offset += 1;
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;

    // EOI or SOS: image headers are over
    if (marker === 0xd9 || marker === 0xda) break;
    // Standalone markers without length payload
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;

    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2) break;
    const segEnd = offset + segLen;

    // EXIF APP1
    if (
      marker === 0xe1 &&
      segLen >= 16 &&
      offset + 8 <= buf.length &&
      buf.toString('ascii', offset + 2, offset + 8) === 'Exif\0\0'
    ) {
      const limit = Math.min(segEnd, buf.length);
      orientation = parseExifOrientation(buf, offset + 8, limit);
    }

    // SOF0..SOF15 (excluding DHT 0xC4, JPG 0xC8, DAC 0xCC)
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isSof && offset + 7 <= buf.length) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      const swapped = orientation >= 5 && orientation <= 8;
      return swapped ? validDims(height, width) : validDims(width, height);
    }

    offset = segEnd;
  }
  return null;
}

function parseWebp(buf) {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return validDims(w, h);
  }
  if (chunk === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    const w = (bits & 0x3fff) + 1;
    const h = ((bits >> 14) & 0x3fff) + 1;
    return validDims(w, h);
  }
  if (chunk === 'VP8 ') {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const w = buf.readUInt16LE(26) & 0x3fff;
    const h = buf.readUInt16LE(28) & 0x3fff;
    return validDims(w, h);
  }
  return null;
}

function parseIsoBmff(buf) {
  if (buf.length < 24 || buf.toString('ascii', 4, 8) !== 'ftyp') return null;
  let best = null;
  let bestArea = 0;
  let rotated = false;

  // Scan for `ispe` (Image Spatial Extents) and `irot` (Image Rotation) boxes.
  for (let pos = 12; pos + 16 <= buf.length; pos += 1) {
    if (
      buf[pos] === 0x69 && // 'i'
      buf[pos + 1] === 0x73 && // 's'
      buf[pos + 2] === 0x70 && // 'p'
      buf[pos + 3] === 0x65 // 'e'
    ) {
      const boxSize = buf.readUInt32BE(pos - 4);
      const versionFlags = buf.readUInt32BE(pos + 4);
      if (boxSize >= 20 && boxSize <= 64 && versionFlags === 0 && pos + 16 <= buf.length) {
        const w = buf.readUInt32BE(pos + 8);
        const h = buf.readUInt32BE(pos + 12);
        const dims = validDims(w, h);
        if (dims && dims.width * dims.height > bestArea) {
          best = dims;
          bestArea = dims.width * dims.height;
        }
      }
    } else if (
      buf[pos] === 0x69 && // 'i'
      buf[pos + 1] === 0x72 && // 'r'
      buf[pos + 2] === 0x6f && // 'o'
      buf[pos + 3] === 0x74 && // 't'
      pos + 5 <= buf.length
    ) {
      const boxSize = buf.readUInt32BE(pos - 4);
      if (boxSize === 9) {
        const angle = buf[pos + 4] & 0x03;
        if (angle === 1 || angle === 3) {
          rotated = true;
        }
      }
    }
  }
  if (!best) return null;
  return rotated ? { width: best.height, height: best.width } : best;
}

export function parseImageDimensionsFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;

  // PNG
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return validDims(buf.readUInt32BE(16), buf.readUInt32BE(20));
  }

  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return parseJpeg(buf);
  }

  // WebP
  if (buf.length >= 30 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) {
    return parseWebp(buf);
  }

  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return validDims(buf.readUInt16LE(6), buf.readUInt16LE(8));
  }

  // HEIC / HEIF / AVIF (ISOBMFF)
  if (buf.length >= 24 && buf.toString('ascii', 4, 8) === 'ftyp') {
    return parseIsoBmff(buf);
  }

  return null;
}

export function readImageDimensions(filePath, st = null) {
  if (!filePath) return null;
  let stat = st;
  try {
    if (!stat) stat = statSync(filePath);
    if (!stat.isFile() || stat.size < 10) return null;
  } catch {
    return null;
  }

  const mtimePart = typeof stat.mtimeNs === 'bigint' ? stat.mtimeNs.toString() : String(stat.mtimeMs || 0);
  const sizeNum = typeof stat.size === 'bigint' ? Number(stat.size) : Number(stat.size || 0);
  const cacheKey = `${filePath}|${mtimePart}|${sizeNum}`;
  if (dimCache.has(cacheKey)) {
    const hit = dimCache.get(cacheKey);
    // Refresh LRU recency
    dimCache.delete(cacheKey);
    dimCache.set(cacheKey, hit);
    return hit;
  }

  let fd = null;
  let dims = null;
  try {
    const toRead = Math.min(sizeNum, HEADER_READ_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    fd = openSync(filePath, 'r');
    const bytesRead = readSync(fd, buf, 0, toRead, 0);
    dims = parseImageDimensionsFromBuffer(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
  } catch {
    dims = null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }

  if (dimCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = dimCache.keys().next().value;
    if (oldestKey !== undefined) dimCache.delete(oldestKey);
  }
  dimCache.set(cacheKey, dims);
  return dims;
}

export function clearImageDimensionCache() {
  dimCache.clear();
}
