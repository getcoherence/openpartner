/**
 * Brand images on their way to an upload: files somebody picks, and the
 * logo and cover the API found on the brand's own site
 * (GET /admin/site-images; for an operator, /platform-admin/brands/:id/site-logo).
 * All end up as a File plus something to show for it, so they save the same way.
 */
import { api } from '../api.js';

export interface PickedImage {
  file: File;
  /** A data: URL of the same bytes. */
  src: string;
}

/** What the upload routes take (the API's storage.ts). */
export const IMAGE_ACCEPT = 'image/jpeg,image/png,image/webp';
const MAX_BYTES = 2 * 1024 * 1024;
/** Side of the PNG an SVG logo is drawn into. */
const SVG_SIDE = 512;
/** What a white logo is put on. */
const DARK = '#111111';

/** Rejects, in words to show, a file the API would refuse. */
export async function readImage(file: File): Promise<PickedImage> {
  if (!IMAGE_ACCEPT.split(',').includes(file.type)) throw new Error('Use a PNG, JPEG or WebP image.');
  if (file.size > MAX_BYTES) throw new Error('That image is over 2 MB.');
  return { file, src: await dataUrl(file) };
}

/** A file as the API found it. */
export interface SiteImage {
  contentType: string;
  /** base64 */
  data: string;
}

/** What the program's own site has. Either is null when there's none to use. */
export async function siteImages(programId: string): Promise<{ logo: PickedImage | null; cover: PickedImage | null }> {
  const found = await api<{ logo: SiteImage | null; cover: SiteImage | null }>(
    `/admin/site-images?programId=${encodeURIComponent(programId)}`,
  );
  const [logo, cover] = await Promise.all([foundLogo(found.logo), foundImage(found.cover, 'cover')]);
  return { logo, cover };
}

/** A logo found on a site, ready to upload and readable on our white tile. */
export function foundLogo(image: SiteImage | null): Promise<PickedImage | null> {
  return foundImage(image, 'logo', onDarkIfWhite);
}

async function foundImage(
  image: SiteImage | null,
  name: string,
  finish: (blob: Blob) => Promise<Blob> = async (blob) => blob,
): Promise<PickedImage | null> {
  if (!image) return null;
  try {
    const bytes = Uint8Array.from(atob(image.data), (c) => c.charCodeAt(0));
    const drawn = image.contentType === 'image/svg+xml' ? await drawSvg(bytes) : new Blob([bytes], { type: image.contentType });
    if (!drawn) return null;
    const blob = await finish(drawn);
    return await readImage(new File([blob], name, { type: blob.type }));
  } catch {
    // Not offered: they upload one instead.
    return null;
  }
}

/** Whether RGBA pixels are a white mark with nothing behind it: made for a
 *  dark page, and invisible on a white one. */
export function isWhiteOnClear(pixels: Uint8ClampedArray): boolean {
  let clear = 0;
  let ink = 0;
  let light = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3]! / 255;
    if (alpha < 0.1) clear += 1;
    ink += alpha;
    light += (alpha * (0.2126 * pixels[i]! + 0.7152 * pixels[i + 1]! + 0.0722 * pixels[i + 2]!)) / 255;
  }
  return clear > pixels.length / 4 / 10 && ink > 0 && light / ink > 0.85;
}

/** A white mark with nothing behind it, put on a dark square. Any other
 *  logo comes back untouched, as does one this browser can't draw. */
async function onDarkIfWhite(blob: Blob): Promise<Blob> {
  try {
    const img = await loadImage(blob);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return blob;
    ctx.drawImage(img, 0, 0);
    if (!isWhiteOnClear(ctx.getImageData(0, 0, canvas.width, canvas.height).data)) return blob;
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = DARK;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return (await toPng(canvas)) ?? blob;
  } catch {
    return blob;
  }
}

async function loadImage(blob: Blob): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = await dataUrl(blob);
  await img.decode();
  return img;
}

function toPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('That image can’t be read.'));
    reader.readAsDataURL(blob);
  });
}

/**
 * An SVG as a square PNG: we don't store SVGs, which can carry scripts.
 * Nothing in it runs here either. A parsed document is inert, and an SVG
 * shown by an <img> runs no scripts and loads nothing.
 */
async function drawSvg(bytes: Uint8Array): Promise<Blob | null> {
  const svg = new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'image/svg+xml').documentElement;
  if (svg.nodeName !== 'svg') return null;
  const box = (svg.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  const width = box[2] || parseFloat(svg.getAttribute('width') ?? '') || SVG_SIDE;
  const height = box[3] || parseFloat(svg.getAttribute('height') ?? '') || SVG_SIDE;
  const scale = SVG_SIDE / Math.max(width, height);
  // Sized explicitly: Firefox draws nothing for an SVG with only a viewBox.
  if (!svg.hasAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width * scale));
  svg.setAttribute('height', String(height * scale));

  const img = await loadImage(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }));
  const canvas = document.createElement('canvas');
  canvas.width = SVG_SIDE;
  canvas.height = SVG_SIDE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, (SVG_SIDE - width * scale) / 2, (SVG_SIDE - height * scale) / 2, width * scale, height * scale);
  return toPng(canvas);
}
