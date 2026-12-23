/**
 * The platform's support address (platform-settings.ts):
 *
 *   - operators set and clear it from the console (admins only, audited);
 *   - a brand admin on the hosted platform reads it for the sidebar's Help
 *     link (GET /admin/platform-support); partners don't.
 *
 * platform-support-selfhost.test.ts covers the single-tenant side. Skipped
 * if DATABASE_URL isn't set.
 */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { ulid } from 'ulid';
import { TABLES, type PlatformAdminRow } from '@openpartner/db';

const ADMIN_KEY = 'op_test_platform_support_admin_0123456789';
process.env.ADMIN_API_KEY = ADMIN_KEY;
process.env.OPENPARTNER_MODE = 'revshare';
process.env.OPENPARTNER_TENANCY = 'multi';
process.env.PORTAL_URL = 'http://localhost:5673';
const OPS_ADMIN = `ops-ps-${ulid().slice(-6).toLowerCase()}@openpartner.test`;
const OPS_SUPPORT = `support-ps-${ulid().slice(-6).toLowerCase()}@openpartner.test`;
process.env.PLATFORM_ADMIN_EMAILS = `${OPS_ADMIN},${OPS_SUPPORT}`;
delete process.env.NETWORK_URL;
delete process.env.PLATFORM_OPS_EMAIL;

const { db } = await import('../db.js');
const { createApp } = await import('../app.js');
const { createPlatformAdminSession, PLATFORM_ADMIN_SESSION_COOKIE } = await import('../platform-admin-sessions.js');

const skipIntegration = !process.env.DATABASE_URL || process.env.INTEGRATION === 'skip';
const app = createApp({ enableLogger: false });

const tenants: string[] = [];
const operators: string[] = [];

async function brand(): Promise<string> {
  const id = ulid();
  const slug = `ps${ulid().slice(-8).toLowerCase()}`;
  await db(TABLES.Tenant).insert({ id, slug, displayName: `Brand ${slug}`, status: 'active', approvalStatus: 'approved' });
  tenants.push(id);
  return slug;
}

async function operatorCookie(email: string, role: 'admin' | 'support'): Promise<string> {
  const admin: PlatformAdminRow = { id: ulid(), email, name: 'Ops', role, createdAt: new Date(), revokedAt: null };
  await db<PlatformAdminRow>(TABLES.PlatformAdmin).insert(admin);
  operators.push(admin.id);
  return `${PLATFORM_ADMIN_SESSION_COOKIE}=${(await createPlatformAdminSession(db, admin)).plaintext}`;
}

const brandRead = (slug: string) =>
  request(app).get(`/t/${slug}/admin/platform-support`).set('Authorization', `Bearer ${ADMIN_KEY}`);

afterEach(async () => {
  if (skipIntegration) return;
  for (const id of tenants.splice(0)) {
    await db(TABLES.AuditLog).where({ tenantId: id }).del();
    await db(TABLES.Tenant).where({ id }).del();
  }
  await db(TABLES.PlatformAuditLog).whereIn('platformAdminEmail', [OPS_ADMIN, OPS_SUPPORT]).del();
  for (const id of operators.splice(0)) {
    await db(TABLES.PlatformAdminSession).where({ platformAdminId: id }).del();
    await db(TABLES.PlatformAdmin).where({ id }).del();
  }
  await db(TABLES.PlatformSetting).where({ key: 'support' }).del();
});

afterAll(async () => {
  await db.destroy();
});

describe.skipIf(skipIntegration)('platform support address', () => {
  it('is unset until an operator saves one, then reaches brand admins', async () => {
    const slug = await brand();
    const admin = await operatorCookie(OPS_ADMIN, 'admin');
    expect((await request(app).get('/platform-admin/support').set('Cookie', admin)).body).toEqual({ settings: { email: null } });
    expect((await brandRead(slug)).body).toEqual({ email: null });

    const saved = await request(app).put('/platform-admin/support').set('Cookie', admin).send({ email: ' Help@OpenPartner.test ' });
    expect([saved.status, saved.body]).toEqual([200, { settings: { email: 'help@openpartner.test' } }]);
    expect((await brandRead(slug)).body).toEqual({ email: 'help@openpartner.test' });
    expect(await db(TABLES.PlatformAuditLog).where({ platformAdminEmail: OPS_ADMIN, action: 'support.settings' }).pluck('detail')).toEqual([
      { email: 'help@openpartner.test' },
    ]);

    expect((await request(app).put('/platform-admin/support').set('Cookie', admin).send({ email: null })).status).toBe(200);
    expect((await brandRead(slug)).body).toEqual({ email: null });
  });

  it('refuses a bad address, a read-only operator, and anyone who is not the brand’s admin', async () => {
    const slug = await brand();
    const admin = await operatorCookie(OPS_ADMIN, 'admin');
    const support = await operatorCookie(OPS_SUPPORT, 'support');
    expect((await request(app).put('/platform-admin/support').set('Cookie', admin).send({ email: 'not an address' })).status).toBe(400);
    expect((await request(app).put('/platform-admin/support').set('Cookie', admin).send({})).status).toBe(400);
    expect((await request(app).put('/platform-admin/support').set('Cookie', support).send({ email: 'help@openpartner.test' })).status).toBe(403);
    expect((await request(app).get('/platform-admin/support')).status).toBe(401);
    expect((await request(app).get(`/t/${slug}/admin/platform-support`)).status).toBe(401);
  });
});
