/**
 * What an image file is and how big it is, read from its own header bytes.
 * For files fetched from somewhere we don't control, where neither the
 * Content-Type nor the extension can be believed: single-page apps answer
 * any path, `/apple-touch-icon.png` included, with a 200 and their HTML.
 *
 * Only the types we store (storage.ts): PNG, JPEG and WebP.
 */

export interface ImageInfo {
  contentType: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Null when the bytes aren't a PNG, JPEG or WebP, or stop short of a size. */
export function imageInfo(bytes: Buffer): ImageInfo | null {
  const found = png(bytes) ?? jpeg(bytes) ?? webp(bytes);
  return found && found.width > 0 && found.height > 0 ? found : null;
}

function png(b: Buffer): ImageInfo | null {
  if (b.byteLength < 24 || !b.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  return { contentType: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function jpeg(b: Buffer): ImageInfo | null {
  if (b.byteLength < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 <= b.byteLength) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    // Padding, and the markers that carry no length.
    if (marker === 0xff) at += 1;
    else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) at += 2;
    // A start-of-frame has the size. C4, C8 and CC share its range but aren't one.
    else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { contentType: 'image/jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    } else at += 2 + b.readUInt16BE(at + 2);
  }
  return null;
}

function webp(b: Buffer): ImageInfo | null {
  if (b.byteLength < 30 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
  const size = (width: number, height: number): ImageInfo => ({ contentType: 'image/webp', width, height });
  switch (b.toString('latin1', 12, 16)) {
    case 'VP8X':
      return size(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    case 'VP8L': {
      const bits = b.readUInt32LE(21);
      return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    case 'VP8 ':
      return size(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    default:
      return null;
  }
}
