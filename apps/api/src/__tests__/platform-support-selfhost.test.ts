/**
 * A single-tenant install never serves a platform support address
 * (GET /admin/platform-support), even with one on file: its admins are
 * their own operators. platform-support.test.ts covers the hosted side.
 * Skipped if DATABASE_URL isn't set.
 */

import { afterAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const ADMIN_KEY = 'op_test_platform_support_selfhost_012345';
process.env.ADMIN_API_KEY = ADMIN_KEY;
process.env.OPENPARTNER_MODE = 'selfhost';
process.env.OPENPARTNER_TENANCY = 'single';

vi.mock('../platform-settings.js', async () => {
  const actual = await vi.importActual<typeof import('../platform-settings.js')>('../platform-settings.js');
  return { ...actual, getSupportSettings: async () => ({ email: 'help@openpartner.test' }) };
});

const { db } = await import('../db.js');
const { createApp } = await import('../app.js');

const skipIntegration = !process.env.DATABASE_URL || process.env.INTEGRATION === 'skip';
const app = createApp({ enableLogger: false });

afterAll(async () => {
  await db.destroy();
});

describe.skipIf(skipIntegration)('platform support address, single tenant', () => {
  it('is never served', async () => {
    const res = await request(app).get('/admin/platform-support').set('Authorization', `Bearer ${ADMIN_KEY}`);
    expect([res.status, res.body]).toEqual([200, { email: null }]);
  });
});
