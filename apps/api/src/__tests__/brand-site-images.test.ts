/**
 * The logo and cover read off a brand's own site (brand-site-images.ts), and
 * the header reader behind it (image-info.ts), against a local server that
 * plays the site:
 *
 *   - which image wins: square, then sharp, then an SVG over a tiny icon;
 *   - a file is what its bytes say, never its name or Content-Type;
 *   - a page with nothing falls back to the site's home page;
 *   - the outbound guard covers the page, its redirects and its images.
 *
 * GET /admin/site-images, which serves it to the brand, and the operators'
 * /platform-admin/brands/:id/site-logo are tested at the bottom. That part is
 * skipped if DATABASE_URL isn't set.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import ipaddr from 'ipaddr.js';
import request from 'supertest';
import { ulid } from 'ulid';
import { TABLES } from '@openpartner/db';

const ADMIN_KEY = 'op_test_site_images_admin_0123456789abcd';
process.env.ADMIN_API_KEY = ADMIN_KEY;
process.env.OPENPARTNER_MODE = 'selfhost';
process.env.OPENPARTNER_TENANCY = 'multi';
delete process.env.NETWORK_URL;

const { findSiteImages, readHead } = await import('../brand-site-images.js');
const { imageInfo } = await import('../image-info.js');
const { __setOutboundPolicyForTests } = await import('../outbound-guard.js');
const { createApp } = await import('../app.js');
const { db } = await import('../db.js');
const { createPlatformAdminSession, PLATFORM_ADMIN_SESSION_COOKIE } = await import('../platform-admin-sessions.js');

const skipIntegration = !process.env.DATABASE_URL || process.env.INTEGRATION === 'skip';

// ----- image headers, as each format writes its size -----

function png(width: number, height: number, padTo = 64): Buffer {
  const b = Buffer.alloc(Math.max(padTo, 33));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14)]);
  // A Huffman table first: its marker sits in the start-of-frame range.
  const dht = Buffer.from([0xff, 0xc4, 0x00, 0x04, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc2, 0x00, 0x0b, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x01, 0, 0, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, dht, sof]);
}

function webp(kind: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): Buffer {
  const b = Buffer.alloc(40);
  b.write('RIFF', 0, 'latin1');
  b.write('WEBP', 8, 'latin1');
  b.write(kind, 12, 'latin1');
  if (kind === 'VP8X') {
    b.writeUIntLE(width - 1, 24, 3);
    b.writeUIntLE(height - 1, 27, 3);
  } else if (kind === 'VP8L') {
    b[20] = 0x2f;
    b.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21);
  } else {
    b.writeUInt16LE(width, 26);
    b.writeUInt16LE(height, 28);
  }
  return b;
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';

// ----- the site -----

type Reply = { body: string | Buffer; type?: string; status?: number; location?: string };
let site: Record<string, Reply>;
let hits: string[];
let server: Server;
let origin: string;

const page = (head: string): Reply => ({ body: `<!doctype html><html><head>${head}</head><body>Hi</body></html>`, type: 'text/html' });

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    hits.push(req.url ?? '/');
    const r = site[path] ?? site['*'] ?? { body: 'not found', status: 404, type: 'text/plain' };
    res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'image/png', ...(r.location ? { location: r.location } : {}) });
    res.end(r.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  site = {};
  hits = [];
  __setOutboundPolicyForTests({ allowedPorts: null, privateCidrs: [ipaddr.parseCIDR('127.0.0.1/32')] });
});
afterAll(async () => {
  __setOutboundPolicyForTests(null);
  await new Promise((r) => server.close(r));
  await db.destroy();
});

describe('imageInfo', () => {
  it('reads the type and size of each format we store', () => {
    expect(imageInfo(png(180, 200))).toEqual({ contentType: 'image/png', width: 180, height: 200 });
    expect(imageInfo(jpeg(1200, 630))).toEqual({ contentType: 'image/jpeg', width: 1200, height: 630 });
    for (const kind of ['VP8 ', 'VP8L', 'VP8X'] as const) {
      expect(imageInfo(webp(kind, 1408, 768))).toEqual({ contentType: 'image/webp', width: 1408, height: 768 });
    }
  });

  it('is null for anything else, and for a file cut short', () => {
    for (const b of [Buffer.alloc(0), Buffer.from('<!doctype html>'), Buffer.from(SVG), png(10, 10).subarray(0, 20), jpeg(10, 10).subarray(0, 25), png(0, 10)]) {
      expect(imageInfo(b)).toBeNull();
    }
  });
});

describe('readHead', () => {
  it('resolves what the markup points at, with or without quotes, against <base>', () => {
    const head = readHead(
      `<base href="/app/">
       <link rel=apple-touch-icon href=touch.png>
       <link href='/i.png?a=1&amp;b=2' sizes="192x192" rel='icon'><link rel="shortcut icon" href="/tiny.png" sizes="16x16 32x32">
       <link rel="manifest" href="/m.json"><link rel="stylesheet" href="/x.css"><link rel="icon" href="data:image/png;base64,xx">
       <meta content="https://cdn.test/og.png" property="og:image"><meta name="twitter:image" content="/tw.png"><meta property="og:image:width" content="1200">
       <script type="application/ld+json">{"@graph":[{"@type":"Organization","logo":{"@type":"ImageObject","url":"/ld.png"}}]}</script>
       <script type="application/ld+json">{broken</script>`,
      'https://acme.test/signup',
    );
    expect(head).toEqual({
      touchIcons: ['https://acme.test/app/touch.png'],
      icons: ['https://acme.test/i.png?a=1&b=2'],
      manifest: 'https://acme.test/m.json',
      structuredLogos: ['https://acme.test/ld.png'],
      covers: ['https://cdn.test/og.png', 'https://acme.test/tw.png'],
    });
  });

  it('stays quick on a page built to be slow', () => {
    const started = Date.now();
    for (const evil of ['<link '.repeat(80_000), `<link ${'a'.repeat(500_000)}`, '<script type="application/ld+json">'.repeat(14_000), `<meta ${'a= '.repeat(1300)}>`.repeat(120)]) {
      readHead(evil, 'https://acme.test/');
    }
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('findSiteImages', () => {
  const size = (i: { bytes: Buffer } | null) => {
    const info = i && imageInfo(i.bytes);
    return info && [info.width, info.height];
  };

  it('takes the touch icon as the logo and the social image as the cover', async () => {
    site['/'] = page('<link rel="apple-touch-icon" href="/touch.png"><link rel="icon" href="/fav.png" sizes="96x96"><meta property="og:image" content="/og.jpg">');
    site['/touch.png'] = { body: png(180, 180) };
    site['/fav.png'] = { body: png(96, 96) };
    site['/og.jpg'] = { body: jpeg(1200, 630), type: 'image/jpeg' };
    const found = await findSiteImages(`${origin}/?utm_source=x#top`);
    expect(size(found.logo)).toEqual([180, 180]);
    expect(found.cover?.contentType).toBe('image/jpeg');
    expect(size(found.cover)).toEqual([1200, 630]);
    // The visit leaves the query behind.
    expect(hits[0]).toBe('/');
  });

  it('prefers a square mark to a wide wordmark, and never the social image as the logo', async () => {
    site['/'] = page(
      '<link rel="icon" href="/mark.png"><meta property="og:image" content="/og.png"><script type="application/ld+json">{"logo":["/word.png"],"x":{"logo":"/og.png"}}</script>',
    );
    site['/word.png'] = { body: png(600, 200) };
    site['/mark.png'] = { body: png(100, 100) };
    site['/og.png'] = { body: png(1200, 630) };
    expect(size((await findSiteImages(origin)).logo)).toEqual([100, 100]);
    delete site['/mark.png'];
    expect(size((await findSiteImages(origin)).logo)).toEqual([600, 200]);
    delete site['/word.png'];
    expect((await findSiteImages(origin)).logo).toBeNull();
  });

  it('reads the web manifest, past icons drawn to be cut or tinted', async () => {
    site['/'] = page('<link rel="manifest" href="/app/m.json">');
    site['/app/m.json'] = {
      type: 'application/json',
      body: JSON.stringify({
        icons: [
          { src: 'mask.png', sizes: '512x512', purpose: 'maskable' },
          { src: 'big.png', sizes: '512x512', purpose: 'any maskable' },
        ],
      }),
    };
    site['/app/mask.png'] = { body: png(400, 400) };
    site['/app/big.png'] = { body: png(512, 512) };
    expect(size((await findSiteImages(origin)).logo)).toEqual([512, 512]);
  });

  it('hands over an SVG when nothing else is sharp, but not a starter template’s', async () => {
    site['/'] = page('<link rel="icon" href="/logo.svg" type="image/svg+xml"><link rel="icon" href="/fav.png">');
    site['/logo.svg'] = { body: SVG, type: 'image/svg+xml' };
    site['/fav.png'] = { body: png(64, 64) };
    expect((await findSiteImages(origin)).logo?.contentType).toBe('image/svg+xml');

    site['/'] = page('<link rel="icon" href="/vite.svg" type="image/svg+xml"><link rel="icon" href="/fav.png">');
    site['/vite.svg'] = { body: SVG, type: 'image/svg+xml' };
    expect(size((await findSiteImages(origin)).logo)).toEqual([64, 64]);
  });

  it('believes the bytes: a single-page app answers every path with its HTML', async () => {
    const app = page('<link rel="icon" href="/icon.png"><link rel="icon" href="/logo.svg"><meta property="og:image" content="/og.png">');
    site['*'] = { ...app, type: 'image/png' };
    expect(await findSiteImages(origin)).toEqual({ logo: null, cover: null });
  });

  it('leaves out a tiny logo, a cover that isn’t a banner, and a file over the upload limit', async () => {
    site['/'] = page('<link rel="apple-touch-icon" href="/t.png"><meta property="og:image" content="/square.png"><meta name="twitter:image" content="/huge.png">');
    site['/t.png'] = { body: png(48, 48) };
    site['/square.png'] = { body: png(1024, 1024) };
    site['/huge.png'] = { body: png(1200, 630, 2 * 1024 * 1024 + 1) };
    expect(await findSiteImages(origin)).toEqual({ logo: null, cover: null });
  });

  it('looks at the home page for whatever a deep link doesn’t have', async () => {
    site['/signup'] = page('<meta property="og:image" content="/signup-og.png">');
    site['/'] = page('<link rel="apple-touch-icon" href="/t.png"><meta property="og:image" content="/og.png">');
    site['/t.png'] = { body: png(180, 180) };
    site['/signup-og.png'] = { body: png(1200, 600) };
    site['/og.png'] = { body: png(1200, 630) };
    const found = await findSiteImages(`${origin}/signup`);
    expect(size(found.logo)).toEqual([180, 180]);
    expect(size(found.cover)).toEqual([1200, 600]);
  });

  it('follows redirects, and resolves images against where it ended up', async () => {
    site['/'] = { status: 301, location: '/en/', body: '' };
    site['/en/'] = page('<link rel="apple-touch-icon" href="t.png">');
    site['/en/t.png'] = { body: png(180, 180) };
    expect(size((await findSiteImages(origin)).logo)).toEqual([180, 180]);
    site['/en/'] = { status: 302, location: '/', body: '' };
    expect(await findSiteImages(origin)).toEqual({ logo: null, cover: null });
  });

  it('never leaves the guard: not for the page, a redirect or an image', async () => {
    const port = new URL(origin).port;
    site['/'] = page(`<link rel="apple-touch-icon" href="http://localhost:${port}/t.png">`);
    site['/t.png'] = { body: png(180, 180) };
    expect((await findSiteImages(origin)).logo).toBeNull();
    site['/'] = { status: 302, location: `http://localhost:${port}/in`, body: '' };
    expect((await findSiteImages(origin)).logo).toBeNull();
    expect(hits).not.toContain('/in');

    __setOutboundPolicyForTests(null);
    hits = [];
    expect(await findSiteImages(origin)).toEqual({ logo: null, cover: null });
    expect(hits).toEqual([]);
  });

  it('doesn’t offer Stripe’s logo for a Stripe-hosted checkout, and shrugs at a bad address', async () => {
    expect(await findSiteImages('https://buy.stripe.com/test_abc')).toEqual({ logo: null, cover: null });
    expect(await findSiteImages('not a url')).toEqual({ logo: null, cover: null });
  });
});

describe.skipIf(skipIntegration)('GET /admin/site-images', () => {
  const app = createApp({ enableLogger: false });
  const tenants: string[] = [];

  async function brand(destinationUrl: string): Promise<{ slug: string; tenantId: string; programId: string }> {
    const tenantId = ulid();
    const slug = `si${ulid().slice(-8).toLowerCase()}`;
    const programId = ulid();
    await db(TABLES.Tenant).insert({ id: tenantId, slug, displayName: slug, status: 'active', approvalStatus: 'pending' });
    tenants.push(tenantId);
    await db(TABLES.Program).insert({
      id: programId,
      tenantId,
      name: 'Main',
      commissionRule: JSON.stringify([{ trigger: 'every', type: 'percent', value: 20 }]),
      destinationUrl,
      attributionWindowDays: 60,
      attributionModel: 'last_click',
    });
    return { slug, tenantId, programId };
  }
  const look = (slug: string, programId: string) =>
    request(app).get(`/t/${slug}/admin/site-images`).query({ programId }).set('Authorization', `Bearer ${ADMIN_KEY}`);

  afterEach(async () => {
    for (const id of tenants.splice(0)) {
      await db(TABLES.Program).where({ tenantId: id }).del();
      await db(TABLES.Tenant).where({ id }).del();
    }
  });

  it('returns the files of the program’s site and saves nothing', async () => {
    site['/'] = page('<link rel="apple-touch-icon" href="/t.png">');
    site['/t.png'] = { body: png(180, 180) };
    const b = await brand(`${origin}/`);
    const res = await look(b.slug, b.programId);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ logo: { contentType: 'image/png', data: png(180, 180).toString('base64') }, cover: null });
    expect((await db(TABLES.Tenant).where({ id: b.tenantId }).first('logoUrl')).logoUrl).toBeNull();
  });

  it('is for the brand’s own admins and its own programs, twenty times an hour', async () => {
    const b = await brand(`${origin}/`);
    const other = await brand(`${origin}/`);
    expect((await request(app).get(`/t/${b.slug}/admin/site-images`).query({ programId: b.programId })).status).toBe(401);
    expect((await look(b.slug, other.programId)).status).toBe(404);
    expect((await look(b.slug, '')).status).toBe(400);
    expect(hits).toEqual([]);

    for (let i = 0; i < 20; i += 1) expect((await look(b.slug, b.programId)).status).toBe(200);
    expect((await look(b.slug, b.programId)).status).toBe(429);
    expect((await look(other.slug, other.programId)).status).toBe(200);
  });

  it('offers an operator the logo of the brand’s site, and saves nothing', async () => {
    const admin = { id: ulid(), email: `ops-${ulid().slice(-8).toLowerCase()}@example.test`, name: 'Ops', role: 'admin' as const, createdAt: new Date(), revokedAt: null };
    await db(TABLES.PlatformAdmin).insert(admin);
    try {
      const cookie = `${PLATFORM_ADMIN_SESSION_COOKIE}=${(await createPlatformAdminSession(db, admin)).plaintext}`;
      const lookFor = (id: string) => request(app).get(`/platform-admin/brands/${id}/site-logo`).set('Cookie', cookie);
      site['/'] = page('<link rel="apple-touch-icon" href="/t.png">');
      site['/t.png'] = { body: png(180, 180) };
      const b = await brand(`${origin}/`);

      expect((await request(app).get(`/platform-admin/brands/${b.tenantId}/site-logo`)).status).toBe(401);
      expect((await lookFor('nope')).status).toBe(404);
      const res = await lookFor(b.tenantId);
      expect(res.body).toEqual({ site: `${origin}/`, logo: { contentType: 'image/png', data: png(180, 180).toString('base64') } });
      expect((await db(TABLES.Tenant).where({ id: b.tenantId }).first('logoUrl')).logoUrl).toBeNull();

      await db(TABLES.Program).where({ tenantId: b.tenantId }).del();
      expect((await lookFor(b.tenantId)).body).toEqual({ site: null, logo: null });
    } finally {
      await db(TABLES.PlatformAdminSession).where({ platformAdminId: admin.id }).del();
      await db(TABLES.PlatformAdmin).where({ id: admin.id }).del();
    }
  });
});
