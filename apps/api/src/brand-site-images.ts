/**
 * A logo and a cover image read off a brand's own website, so setup can
 * offer them for the brand to accept instead of an empty upload field.
 * GET /admin/site-images (routes/onboarding.ts) serves them to the setup
 * wizard's Logo step, which saves what the brand keeps through the normal
 * uploads. Nothing is stored or changed here.
 *
 * Logo: the square marks a site already publishes for phones and browser
 * tabs (apple-touch-icon, sized icons, the web manifest's), then the logo in
 * its structured data. Those are what a marketplace card's tile needs; the
 * wordmark in a page header isn't square. When a site has nothing of a
 * decent size but an SVG, that is returned as it is: we can't store an SVG
 * (a script vector, see routes/uploads.ts), so the portal draws it into a PNG.
 *
 * Cover: the image the site gives social networks for a link to it
 * (og:image, twitter:image), when it is wide enough to be a banner.
 *
 * The address and everything the page points at is somebody else's to
 * choose, so every hop goes through safeFetch at its strictest trust level,
 * what comes back is judged by its bytes (image-info.ts), and the reads and
 * the time are capped. Anything that fails is just not offered.
 */

import { imageInfo, type ImageInfo } from './image-info.js';
import { safeFetch } from './outbound-guard.js';
import { isStripeCheckout, SETUP_CHECK_USER_AGENT, within } from './setup-checks.js';
import { MAX_UPLOAD_BYTES } from './storage.js';

export interface SiteImage {
  contentType: ImageInfo['contentType'] | 'image/svg+xml';
  bytes: Buffer;
}

export interface SiteImages {
  logo: SiteImage | null;
  cover: SiteImage | null;
}

/** The whole lookup. The brand is waiting, and the request holds a database
 *  connection meanwhile. */
const DEADLINE_MS = 10_000;
const HOP_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 5;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_SVG_BYTES = 256 * 1024;
const MAX_LOGO_FETCHES = 8;
const MAX_COVER_FETCHES = 3;

/** Below this a logo is a smudge on a card; from SHARP_LOGO_PX it is sharp
 *  there on a high-density screen, and more pixels don't make it better. */
const MIN_LOGO_PX = 64;
const SHARP_LOGO_PX = 128;
const MIN_COVER_WIDTH = 600;

/** Starter-template icons: a brand that never replaced one has no logo there. */
const TEMPLATE_ICON_RE = /\/(vite|next|vercel)\.svg$/i;

export async function findSiteImages(siteUrl: string): Promise<SiteImages> {
  const none: SiteImages = { logo: null, cover: null };
  // A Stripe-hosted checkout is Stripe's page, with Stripe's logo.
  if (isStripeCheckout(siteUrl)) return none;
  let page: URL;
  try {
    page = new URL(siteUrl);
  } catch {
    return none;
  }
  // Without its query, so a visit counted or keyed there isn't ours.
  page.search = '';
  page.hash = '';

  const deadline = Date.now() + DEADLINE_MS;
  const found = await lookAt(page, deadline);
  // A deep link (a sign-up page, a path with {click_id}) may carry nothing.
  if ((!found.logo || !found.cover) && page.pathname !== '/') {
    const home = await lookAt(new URL('/', page), deadline);
    return { logo: found.logo ?? home.logo, cover: found.cover ?? home.cover };
  }
  return found;
}

async function lookAt(page: URL, deadline: number): Promise<SiteImages> {
  const res = await get(page.toString(), MAX_HTML_BYTES, deadline, { truncate: true });
  if (!res) return { logo: null, cover: null };
  const head = readHead(res.bytes.toString('utf8'), res.url);
  const [logo, cover] = await Promise.all([pickLogo(head, res.url, deadline), pickCover(head, deadline)]);
  return { logo, cover };
}

// ---------------------------------------------------------------------------
// Choosing
// ---------------------------------------------------------------------------

async function pickLogo(head: Head, pageUrl: string, deadline: number): Promise<SiteImage | null> {
  const manifest = head.manifest ? await manifestIcons(head.manifest, deadline) : [];
  const covers = new Set(head.covers);
  const urls = [
    ...head.touchIcons,
    ...head.icons,
    ...manifest,
    // Some sites name their social image as the logo in structured data.
    ...head.structuredLogos.filter((u) => !covers.has(u)),
    new URL('/apple-touch-icon.png', pageUrl).toString(),
  ];
  const isSvg = (u: string) => new URL(u).pathname.toLowerCase().endsWith('.svg');
  const raster = unique(urls.filter((u) => !isSvg(u))).slice(0, MAX_LOGO_FETCHES);
  const files = await Promise.all(raster.map((u) => getImage(u, deadline)));

  // Square first, then sharp, then the order above (sort is stable).
  const [best] = files
    .filter((f): f is Raster => !!f && Math.min(f.width, f.height) >= MIN_LOGO_PX && ratio(f) <= 4 && ratio(f) >= 0.5)
    .map((file) => ({ file, square: ratio(file) <= 1.2 && ratio(file) >= 0.8, px: Math.min(file.width, file.height, SHARP_LOGO_PX) }))
    .sort((a, b) => Number(b.square) - Number(a.square) || b.px - a.px);
  if (best?.square && best.px >= SHARP_LOGO_PX) return best.file;

  for (const url of unique(urls.filter((u) => isSvg(u) && !TEMPLATE_ICON_RE.test(new URL(u).pathname))).slice(0, 2)) {
    const svg = await getSvg(url, deadline);
    if (svg) return svg;
  }
  return best?.file ?? null;
}

async function pickCover(head: Head, deadline: number): Promise<SiteImage | null> {
  const files = await Promise.all(head.covers.slice(0, MAX_COVER_FETCHES).map((u) => getImage(u, deadline)));
  return files.find((f) => f && f.width >= MIN_COVER_WIDTH && ratio(f) >= 1.4 && ratio(f) <= 5) ?? null;
}

const ratio = (i: { width: number; height: number }) => i.width / i.height;
const unique = (urls: string[]) => [...new Set(urls)];

// ---------------------------------------------------------------------------
// Reading the page
// ---------------------------------------------------------------------------

/** Absolute http(s) URLs the page's markup points at. */
interface Head {
  touchIcons: string[];
  /** Largest declared size first; ones declared too small are left out. */
  icons: string[];
  manifest: string | null;
  structuredLogos: string[];
  covers: string[];
}

export function readHead(html: string, pageUrl: string): Head {
  let base = pageUrl;
  const touchIcons: string[] = [];
  const icons: Array<{ url: string; px: number }> = [];
  const covers: string[] = [];
  let manifest: string | null = null;

  // Bounded and stopping at the next "<", so a hostile page can't make it slow.
  for (const [, name, rest] of html.matchAll(/<(base|link|meta)\b([^<>]{1,4000})>/gi)) {
    const attrs = attributes(rest!);
    if (name!.toLowerCase() === 'base') {
      base = absolute(attrs.href, pageUrl) ?? base;
    } else if (name!.toLowerCase() === 'meta') {
      const key = (attrs.property ?? attrs.name ?? '').toLowerCase();
      const url = /^(og:image(:url|:secure_url)?|twitter:image(:src)?)$/.test(key) ? absolute(attrs.content, base) : null;
      if (url) covers.push(url);
    } else {
      const rel = (attrs.rel ?? '').toLowerCase().split(/\s+/);
      const url = absolute(attrs.href, base);
      if (!url) continue;
      if (rel.includes('manifest')) manifest ??= url;
      else if (rel.some((r) => r.startsWith('apple-touch-icon'))) touchIcons.push(url);
      else if (rel.includes('icon')) {
        const px = declaredSize(attrs.sizes);
        if (px === null || px >= MIN_LOGO_PX) icons.push({ url, px: px ?? 0 });
      }
    }
  }
  return {
    touchIcons,
    icons: icons.sort((a, b) => b.px - a.px).map((i) => i.url),
    manifest,
    structuredLogos: structuredLogos(html).flatMap((u) => absolute(u, base) ?? []),
    covers: unique(covers),
  };
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-z][a-z:-]{0,40})\s{0,20}=\s{0,20}(?:"([^"]*)"|'([^']*)'|([^\s"']+))/gi)) {
    out[m[1]!.toLowerCase()] ??= (m[2] ?? m[3] ?? m[4] ?? '').replace(/&amp;/gi, '&').trim();
  }
  return out;
}

function absolute(href: unknown, base: string): string | null {
  if (typeof href !== 'string' || !href) return null;
  try {
    const url = new URL(href, base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The largest side in `sizes="32x32 192x192"`; null for none, or "any". */
function declaredSize(sizes: unknown): number | null {
  if (typeof sizes !== 'string') return null;
  const px = sizes.split(/\s+/).map((s) => parseInt(s, 10)).filter((n) => n > 0);
  return px.length ? Math.max(...px) : null;
}

/** Every `logo` in the page's JSON-LD: a URL, or an ImageObject with one. */
function structuredLogos(html: string): string[] {
  const out: string[] = [];
  const walk = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    if (Array.isArray(node)) return node.forEach((n) => walk(n, depth + 1));
    for (const [key, value] of Object.entries(node)) {
      if (key === 'logo') {
        const image = (Array.isArray(value) ? value[0] : value) as string | { url?: unknown; contentUrl?: unknown } | null;
        const url = typeof image === 'string' ? image : (image?.url ?? image?.contentUrl);
        if (typeof url === 'string') out.push(url);
      } else walk(value, depth + 1);
    }
  };
  // Split, not a lazy regex across the page: linear whatever the page holds.
  for (const part of html.split(/<script\b/i).slice(1)) {
    const open = part.indexOf('>');
    if (open < 0 || !/application\/ld\+json/i.test(part.slice(0, Math.min(open, 500)))) continue;
    try {
      walk(JSON.parse(part.slice(open + 1).split(/<\/script/i, 1)[0]!), 0);
    } catch {
      // Malformed structured data is the site's to fix, and only one source.
    }
  }
  return out;
}

async function manifestIcons(url: string, deadline: number): Promise<string[]> {
  const res = await get(url, MAX_MANIFEST_BYTES, deadline);
  if (!res) return [];
  try {
    const { icons } = JSON.parse(res.bytes.toString('utf8')) as { icons?: unknown };
    if (!Array.isArray(icons)) return [];
    return (icons as Array<{ src?: unknown; sizes?: unknown; purpose?: unknown } | null>)
      // "maskable" and "monochrome" icons are drawn for a phone to cut or tint.
      .filter((i) => typeof i?.purpose !== 'string' || i.purpose.split(/\s+/).includes('any'))
      .map((i) => ({ url: absolute(i?.src, res.url), px: declaredSize(i?.sizes) ?? 0 }))
      .sort((a, b) => b.px - a.px)
      .flatMap((i) => i.url ?? []);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

type Raster = SiteImage & ImageInfo;

async function getImage(url: string, deadline: number): Promise<Raster | null> {
  const res = await get(url, MAX_UPLOAD_BYTES, deadline);
  const info = res && imageInfo(res.bytes);
  return info ? { ...info, bytes: res.bytes } : null;
}

async function getSvg(url: string, deadline: number): Promise<SiteImage | null> {
  const res = await get(url, MAX_SVG_BYTES, deadline);
  if (!res || !/^\s*(<\?xml|<!--|<!doctype svg|<svg)/i.test(res.bytes.toString('utf8', 0, 200))) return null;
  return res.bytes.includes('<svg') ? { contentType: 'image/svg+xml', bytes: res.bytes } : null;
}

/** GET through the guard, following redirects a guarded hop at a time. Null
 *  for anything but a 2xx, and for a body over `max` unless `truncate`. */
async function get(
  start: string,
  max: number,
  deadline: number,
  opts: { truncate?: boolean } = {},
): Promise<{ url: string; bytes: Buffer } | null> {
  let url = start;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const left = deadline - Date.now();
      if (left <= 0) return null;
      // safeFetch's own timeout starts after its DNS lookup; this covers both.
      const res = await within(
        safeFetch(url, {
          timeoutMs: Math.min(HOP_TIMEOUT_MS, left),
          readBytes: max + 1,
          headers: { 'user-agent': SETUP_CHECK_USER_AGENT, accept: 'text/html,image/*;q=0.9,*/*;q=0.8' },
        }),
        left,
      );
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (location) {
        url = new URL(location, url).toString();
        continue;
      }
      if (!res.ok || !res.bytes) return null;
      if (res.bytes.byteLength > max && !opts.truncate) return null;
      return { url, bytes: res.bytes.subarray(0, max) };
    }
  } catch {
    // Refused by the guard, unreachable, or too slow.
  }
  return null;
}
