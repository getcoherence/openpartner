/**
 * PATCH /programs/:id with nothing in it.
 *
 * `{}` (or only fields the schema doesn't know) used to 500: the handler
 * built an empty patch and Knex refuses an empty update. It now answers the
 * program as it is, in a save's shape, without writing the row, re-syncing
 * the Network listing or keeping an audit entry. A real change still does
 * all three, which the control test shows, so the "nothing happened"
 * checks can fail.
 *
 * Single-tenant self-host against a fake Network. Skipped when DATABASE_URL
 * is unset, like the rest of the integration suite.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { DEFAULT_TENANT_ID, TABLES } from '@openpartner/db';

const ADMIN_KEY = 'op_test_program_noop_0123456789abcdef0123';
process.env.ADMIN_API_KEY = ADMIN_KEY;
process.env.OPENPARTNER_MODE = 'selfhost';
process.env.OPENPARTNER_TENANCY = 'single';

const { db } = await import('../db.js');
const { createApp } = await import('../app.js');
const { encryptSecret } = await import('../crypto.js');

const skipIntegration = !process.env.DATABASE_URL || process.env.INTEGRATION === 'skip';
const app = createApp({ enableLogger: false });
const auth = { Authorization: `Bearer ${ADMIN_KEY}` };
const T = DEFAULT_TENANT_ID;

let netServer: Server;
let netCalls: string[] = [];
let savedMembership: unknown;
const programIds: string[] = [];

beforeAll(async () => {
  if (skipIntegration) return;
  const netUrl = await new Promise<string>((resolve) => {
    netServer = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        netCalls.push(`${req.method} ${req.url}`);
        res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.method === 'POST' ? { id: `off_noop_${netCalls.length}` } : { ok: true }));
      });
    }).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(netServer.address() as AddressInfo).port}`));
  });
  savedMembership =
    (await db(TABLES.Config).where({ tenantId: T, key: 'network_membership' }).first())?.value ?? null;
  const value = {
    enabled: true,
    networkUrl: netUrl,
    vendorId: 'vnd_noop_test',
    vendorTokenCiphertext: encryptSecret('vntok_test'),
    autoEnroll: true,
    scopedKeyId: null,
  };
  await db(TABLES.Config)
    .insert({ tenantId: T, key: 'network_membership', value: value as never, updatedAt: new Date() })
    .onConflict(['tenantId', 'key'])
    .merge({ value: value as never, updatedAt: new Date() });
});

beforeEach(async () => {
  if (skipIntegration) return;
  await db(TABLES.Tenant).where({ id: T }).update({ whiteLabel: false });
  netCalls = [];
});

afterAll(async () => {
  if (netServer) await new Promise<void>((r) => netServer.close(() => r()));
  if (!skipIntegration) {
    await db(TABLES.AuditLog).where({ tenantId: T }).whereIn('targetId', programIds).del();
    if (programIds.length) await db(TABLES.Program).whereIn('id', programIds).del();
    await db(TABLES.Tenant).where({ id: T }).update({ whiteLabel: false });
    if (savedMembership) {
      await db(TABLES.Config)
        .where({ tenantId: T, key: 'network_membership' })
        .update({ value: savedMembership as never, updatedAt: new Date() });
    } else {
      await db(TABLES.Config).where({ tenantId: T, key: 'network_membership' }).del();
    }
  }
  await db.destroy();
});

/** A listed program whose destination draws a save warning, so the
 *  response shape is checked along with the row. */
async function createProgram(extra: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/programs')
    .set(auth)
    .send({
      name: 'No-op Program',
      destinationUrl: 'https://buy.stripe.com/test_noop123',
      commissionRule: [{ trigger: 'every', type: 'percent', value: 20 }],
      shareOnNetwork: true,
      marketplaceDescription: 'A program nobody edits.',
      ...extra,
    });
  expect(res.status).toBe(201);
  programIds.push(res.body.id as string);
  netCalls = [];
  return res.body as Record<string, unknown> & { id: string; warnings?: unknown[] };
}

const rowOf = (id: string) => db(TABLES.Program).where({ id, tenantId: T }).first();
const patchEntries = (id: string) => db(TABLES.AuditLog).where({ tenantId: T, action: 'PATCH /programs/:id', targetId: id });

describe.skipIf(skipIntegration)('PATCH /programs/:id that changes nothing', () => {
  it('answers 200 with the program as saved, and writes, syncs and logs nothing', async () => {
    const created = await createProgram();
    expect(created.warnings).toHaveLength(1);
    const before = await rowOf(created.id);

    const res = await request(app).patch(`/programs/${created.id}`).set(auth).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual(created);
    expect(await rowOf(created.id)).toEqual(before);
    expect(netCalls).toEqual([]);
    expect(await patchEntries(created.id)).toEqual([]);
  });

  it('treats a body of only unknown fields the same way', async () => {
    const created = await createProgram();
    const before = await rowOf(created.id);

    const res = await request(app).patch(`/programs/${created.id}`).set(auth).send({ notAField: 'x' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(created);
    expect(await rowOf(created.id)).toEqual(before);
    expect(netCalls).toEqual([]);
    expect(await patchEntries(created.id)).toEqual([]);
  });

  it('still saves, syncs and logs a real change (control)', async () => {
    const created = await createProgram();

    const res = await request(app).patch(`/programs/${created.id}`).set(auth).send({ name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: created.id, name: 'Renamed', warnings: created.warnings });
    expect((await rowOf(created.id))?.name).toBe('Renamed');
    expect(netCalls.some((c) => c.startsWith(`PATCH /vendors/me/offerings/${created.networkOfferingId}`))).toBe(true);
    expect(await patchEntries(created.id)).toHaveLength(1);
  });

  it('is a no-op for a white-label tenant whose program is already off the Network', async () => {
    const created = await createProgram({ shareOnNetwork: false });
    await db(TABLES.Tenant).where({ id: T }).update({ whiteLabel: true });
    expect((await request(app).get('/billing/white-label').set(auth)).body).toMatchObject({ effective: true });
    const before = await rowOf(created.id);

    const res = await request(app).patch(`/programs/${created.id}`).set(auth).send({});
    expect(res.status).toBe(200);
    expect(await rowOf(created.id)).toEqual(before);
    expect(await patchEntries(created.id)).toEqual([]);
  });

  it('still takes a white-label program off the Network when the row says it is on', async () => {
    const created = await createProgram();
    await db(TABLES.Tenant).where({ id: T }).update({ whiteLabel: true });

    const res = await request(app).patch(`/programs/${created.id}`).set(auth).send({});
    expect(res.status).toBe(200);
    expect(res.body.shareOnNetwork).toBe(false);
    expect((await rowOf(created.id))?.shareOnNetwork).toBe(false);
    expect(await patchEntries(created.id)).toHaveLength(1);
  });
});
