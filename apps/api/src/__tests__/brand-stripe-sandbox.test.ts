/**
 * Pay with Stripe, sandbox (brand-stripe-sandbox.ts): a test key and test
 * money, kept apart from the live connection and from every payout.
 *
 * DB-backed, with a hand-rolled fake Stripe per key.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import request from 'supertest';
import { ulid } from 'ulid';
import { TABLES, DEFAULT_TENANT_ID, type BrandStripeSandboxRow } from '@openpartner/db';
import { db } from '../db.js';
import { createApp } from '../app.js';
import { sealBound } from '../crypto.js';
import { setBrandStripeSettings, getBrandStripeConnection } from '../brand-stripe.js';
import {
  __setBrandStripeSandboxClientFactoryForTests,
  getBrandStripeSandbox,
  openSandboxEndpointSecret,
} from '../brand-stripe-sandbox.js';

const skipIntegration = !process.env.DATABASE_URL || process.env.INTEGRATION === 'skip';
const TENANT = DEFAULT_TENANT_ID;
const KEY = 'rk_' + 'test_SandboxAAAAAAAAAAAAAAaaaa';
const KEY_ROTATED = 'rk_' + 'test_SandboxAAAAAAAAAAAAAArot8';
const KEY_OTHER = 'rk_' + 'test_SandboxBBBBBBBBBBBBBBbbbb';
const LIVE_KEY = 'rk_' + 'live_SandboxCCCCCCCCCCCCCCcccc';
const ACCOUNT_OF: Record<string, string> = { [KEY]: 'acct_sbx_a', [KEY_ROTATED]: 'acct_sbx_a', [KEY_OTHER]: 'acct_sbx_b' };

const real = new Stripe('sk_test_signing_only');
const ADMIN_KEY = 'op_test_brand_stripe_sbx_0123456789abcdef';
process.env.ADMIN_API_KEY = ADMIN_KEY;
const admin = { Authorization: `Bearer ${ADMIN_KEY}` };
const app = createApp({ enableLogger: false });

interface Fake {
  stripe: Stripe;
  transfers: Array<{ id: string; amount: number; currency: string; destination: string }>;
  endpointsCreated: Array<{ id: string; url: string; connect?: boolean }>;
  endpointsDeleted: string[];
  accountsDeleted: string[];
  accountReady: boolean;
  transferError: Error | null;
  linkError: Error | null;
  accountsCreate: ReturnType<typeof vi.fn>;
}
const fakes = new Map<string, Fake>();

function fakeFor(key: string): Fake {
  const existing = fakes.get(key);
  if (existing) return existing;
  const f = { transfers: [], endpointsCreated: [], endpointsDeleted: [], accountsDeleted: [], accountReady: false, transferError: null, linkError: null } as unknown as Fake;
  const byIdempotencyKey = new Map<string, { id: string }>();
  f.accountsCreate = vi.fn(async (_params: unknown, opts?: { idempotencyKey?: string }) => {
    const k = opts?.idempotencyKey ?? ulid();
    const made = byIdempotencyKey.get(k) ?? { id: `acct_test_${ulid().slice(0, 10)}` };
    byIdempotencyKey.set(k, made);
    return { ...made, type: 'standard' };
  });
  f.stripe = {
    accounts: {
      retrieveCurrent: vi.fn(async () => ({ id: ACCOUNT_OF[key], country: 'US', default_currency: 'usd' })),
      list: vi.fn(async () => ({ data: [] })),
      create: f.accountsCreate,
      retrieve: vi.fn(async (id: string) => ({ id, type: 'standard', details_submitted: f.accountReady, payouts_enabled: f.accountReady })),
      del: vi.fn(async (id: string) => {
        f.accountsDeleted.push(id);
        return { id, deleted: true };
      }),
    },
    accountLinks: {
      create: vi.fn(async () => {
        if (f.linkError) throw f.linkError;
        return { url: 'https://connect.stripe.test/onboard', expires_at: 1 };
      }),
    },
    balance: { retrieve: vi.fn(async () => ({ available: [{ amount: 0, currency: 'usd' }] })) },
    transfers: {
      list: vi.fn(async () => ({ data: [], has_more: false })),
      create: vi.fn(async (params: { amount: number; currency: string; destination: string }) => {
        if (f.transferError) throw f.transferError;
        const t = { id: `tr_${ulid()}`, ...params };
        f.transfers.push(t);
        return t;
      }),
    },
    webhookEndpoints: {
      list: vi.fn(async () => ({ data: [] })),
      create: vi.fn(async (params: { url: string; connect?: boolean }) => {
        const e = { id: `we_${ulid()}`, url: params.url, connect: params.connect };
        f.endpointsCreated.push(e);
        return { id: e.id, secret: `whsec_${params.connect ? 'connect' : 'account'}_${key.slice(-4)}` };
      }),
      del: vi.fn(async (id: string) => {
        f.endpointsDeleted.push(id);
        return { deleted: true };
      }),
    },
    webhooks: real.webhooks,
  } as unknown as Stripe;
  fakes.set(key, f);
  return f;
}

const get = () => request(app).get('/config/brand-stripe/sandbox').set(admin);
const put = (key: string) => request(app).put('/config/brand-stripe/sandbox').set(admin).send({ key });
const startAccount = () =>
  request(app)
    .post('/config/brand-stripe/sandbox/test-account')
    .set(admin)
    .send({ returnUrl: 'https://app.example.com/admin/settings', refreshUrl: 'https://app.example.com/admin/settings' });
const sendTransfer = () => request(app).post('/config/brand-stripe/sandbox/test-transfer').set(admin);
const row = async () => (await getBrandStripeSandbox(db, TENANT)) as BrandStripeSandboxRow;

const deliver = (id: string, kind: string, secret: string, event: Record<string, unknown>) => {
  const payload = JSON.stringify({ livemode: false, ...event });
  return request(app)
    .post(`/webhooks/brand-stripe-sandbox/${id}/${kind}`)
    .set('Content-Type', 'application/json')
    .set('Stripe-Signature', real.webhooks.generateTestHeaderString({ payload, secret }))
    .send(payload);
};

/** Connected, endpoints registered (they follow the commit). */
async function connected(key = KEY): Promise<BrandStripeSandboxRow> {
  expect((await put(key)).status).toBe(200);
  await vi.waitFor(async () => expect((await row()).accountEndpointId).toBeTruthy());
  return row();
}

const envBefore = { mode: process.env.OPENPARTNER_MODE, node: process.env.NODE_ENV, portal: process.env.PORTAL_URL };
let settingBefore: { value: unknown } | undefined;

beforeAll(async () => {
  if (skipIntegration) return;
  settingBefore = await db(TABLES.PlatformSetting).where({ key: 'brandStripePayouts' }).first();
});

beforeEach(async () => {
  if (skipIntegration) return;
  await db(TABLES.BrandStripeSandbox).where({ tenantId: TENANT }).del();
  fakes.clear();
  process.env.OPENPARTNER_MODE = 'flat';
  process.env.PORTAL_URL = 'https://app.example.com';
  process.env.NODE_ENV = envBefore.node;
  __setBrandStripeSandboxClientFactoryForTests((key) => fakeFor(key).stripe);
  await setBrandStripeSettings(db, { enabled: true }, 'ops@example.com');
});

afterAll(async () => {
  if (skipIntegration) return;
  await db(TABLES.BrandStripeSandbox).where({ tenantId: TENANT }).del();
  await db(TABLES.PlatformSetting).where({ key: 'brandStripePayouts' }).del();
  if (settingBefore) await db(TABLES.PlatformSetting).insert(settingBefore);
  __setBrandStripeSandboxClientFactoryForTests(null);
  for (const [k, v] of [['OPENPARTNER_MODE', envBefore.mode], ['NODE_ENV', envBefore.node], ['PORTAL_URL', envBefore.portal]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe.skipIf(skipIntegration)('pay with Stripe: sandbox', () => {
  it('is not offered while the feature is off, or on a self-hosted install', async () => {
    await setBrandStripeSettings(db, { enabled: false }, 'ops@example.com');
    expect((await put(KEY)).body).toMatchObject({ error: 'not_offered' });
    expect((await get()).body).toMatchObject({ offered: false, sandbox: { connected: false } });
    await setBrandStripeSettings(db, { enabled: true }, 'ops@example.com');
    process.env.OPENPARTNER_MODE = 'selfhost';
    expect((await put(KEY)).status).toBe(404);
  });

  it('takes a test-mode restricted key only, in production too', async () => {
    expect((await put(LIVE_KEY)).body).toMatchObject({ error: 'live_key_refused' });
    expect((await put('sk_' + 'test_SandboxDDDDDDDDDDDDDDdddd')).body).toMatchObject({ error: 'full_key_refused' });
    expect((await put('not-a-key-at-all')).body).toMatchObject({ error: 'not_a_restricted_key' });
    expect(await getBrandStripeSandbox(db, TENANT)).toBeNull();

    // Load the sealing key before the mode flips: production has no dev key.
    sealBound('prime', 'prime');
    process.env.NODE_ENV = 'production';
    const res = await put(KEY);
    expect(res.status).toBe(200);
    expect(res.body.sandbox).toMatchObject({ connected: true, keyPreview: '…aaaa', stripeAccountId: 'acct_sbx_a', defaultCurrency: 'USD' });
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it('stores the key sealed and leaves the live connection untouched', async () => {
    const r = await connected();
    expect(r.keyEnc).not.toContain(KEY);
    expect(r.keyEnc).not.toContain('SandboxAAAA');
    expect(await getBrandStripeConnection(db, TENANT)).toBeNull();
    // The live route still refuses a test key in production.
    process.env.NODE_ENV = 'production';
    const live = await request(app).put('/config/brand-stripe').set(admin).send({ key: KEY });
    expect(live.body).toMatchObject({ error: 'test_key_refused' });
  });

  it('registers both endpoints on its own webhook path once the key is saved', async () => {
    const r = await connected();
    const f = fakeFor(KEY);
    expect(f.endpointsCreated.map((e) => e.url)).toEqual([
      `https://app.example.com/api/webhooks/brand-stripe-sandbox/${r.id}/account`,
      `https://app.example.com/api/webhooks/brand-stripe-sandbox/${r.id}/connect`,
    ]);
    expect(f.endpointsCreated[1]!.connect).toBe(true);
    expect((await get()).body.sandbox).toMatchObject({ webhooks: true, webhookError: null });
  });

  it('says so when the deployment has no address Stripe can reach', async () => {
    process.env.PORTAL_URL = 'http://localhost:5673';
    expect((await put(KEY)).status).toBe(200);
    await vi.waitFor(async () => expect((await row()).webhookError).toMatch(/no public https address/));
    expect(fakeFor(KEY).endpointsCreated).toEqual([]);
  });

  it('a new key for the same account keeps the endpoints and the test account; another account starts over', async () => {
    const first = await connected();
    await startAccount();
    const withAccount = await row();
    expect(withAccount.testAccountId).toBeTruthy();

    expect((await put(KEY_ROTATED)).body.sandbox).toMatchObject({ keyPreview: '…rot8', webhooks: true });
    const rotated = await row();
    expect(rotated.accountEndpointId).toBe(first.accountEndpointId);
    expect(rotated.testAccountId).toBe(withAccount.testAccountId);

    expect((await put(KEY_OTHER)).status).toBe(200);
    await vi.waitFor(async () => expect((await row()).accountEndpointId).not.toBe(first.accountEndpointId));
    const moved = await row();
    expect(moved).toMatchObject({ stripeAccountId: 'acct_sbx_b', testAccountId: null, testTransferId: null });
    // The account that was left has its endpoints removed, with its own key.
    await vi.waitFor(() => expect(fakeFor(KEY_ROTATED).endpointsDeleted.sort()).toEqual([first.accountEndpointId, first.connectEndpointId].sort()));
  });

  it('creates one test account and hands back Stripe’s onboarding link', async () => {
    await connected();
    const res = await startAccount();
    expect(res.body).toEqual({ url: 'https://connect.stripe.test/onboard', expiresAt: 1 });
    const f = fakeFor(KEY);
    expect(f.accountsCreate).toHaveBeenCalledTimes(1);
    expect(f.accountsCreate.mock.calls[0]![0]).toMatchObject({ type: 'standard', country: 'US', metadata: { openpartner_sandbox: 'true' } });
    // A second link is for the same account.
    await startAccount();
    expect(f.accountsCreate).toHaveBeenCalledTimes(1);
    expect((await get()).body.sandbox.testAccount).toMatchObject({ id: (await row()).testAccountId, ready: false });
  });

  it('a failed link does not leave a second test account behind on retry', async () => {
    await connected();
    const f = fakeFor(KEY);
    f.linkError = Object.assign(new Error('link refused'), { statusCode: 400, type: 'StripeInvalidRequestError' });
    expect((await startAccount()).body).toMatchObject({ error: 'stripe_refused' });
    f.linkError = null;
    expect((await startAccount()).status).toBe(200);
    const ids = await Promise.all(f.accountsCreate.mock.results.map((r) => r.value as Promise<{ id: string }>));
    expect(new Set(ids.map((a) => a.id)).size).toBe(1);
  });

  it('reads readiness from Stripe on a status read', async () => {
    await connected();
    await startAccount();
    expect((await get()).body.sandbox.testAccount.ready).toBe(false);
    fakeFor(KEY).accountReady = true;
    expect((await get()).body.sandbox.testAccount.ready).toBe(true);
  });

  it('sends one fixed test transfer to the test account, and nothing else', async () => {
    expect((await sendTransfer()).status).toBe(404);
    await connected();
    expect((await sendTransfer()).body).toMatchObject({ error: 'no_test_account' });
    await startAccount();
    const payoutsBefore = Number(((await db(TABLES.Payout).where({ tenantId: TENANT }).count({ c: '*' })) as Array<{ c: string }>)[0]!.c);

    // A body can't choose the amount or the destination.
    const res = await sendTransfer().send({ amount: 999_999, destination: 'acct_someone_else', currency: 'eur' });
    expect(res.status).toBe(200);
    const f = fakeFor(KEY);
    expect(f.transfers).toHaveLength(1);
    expect(f.transfers[0]).toMatchObject({ amount: 100, currency: 'usd', destination: (await row()).testAccountId });
    expect(res.body.sandbox.testTransfer).toMatchObject({ id: f.transfers[0]!.id, amount: 1, currency: 'USD', error: null });
    expect(res.body.sandbox.transferEventAt).toBeNull();

    const payoutsAfter = Number(((await db(TABLES.Payout).where({ tenantId: TENANT }).count({ c: '*' })) as Array<{ c: string }>)[0]!.c);
    expect(payoutsAfter).toBe(payoutsBefore);
  });

  it('shows what Stripe said when it refuses the transfer, with no key in it', async () => {
    await connected();
    await startAccount();
    fakeFor(KEY).transferError = Object.assign(new Error(`You have insufficient funds in your Stripe account. ${KEY}`), {
      statusCode: 400,
      type: 'StripeInvalidRequestError',
      code: 'balance_insufficient',
    });
    const res = await sendTransfer();
    expect(res.status).toBe(200);
    expect(res.body.sandbox.testTransfer).toMatchObject({ id: null });
    expect(res.body.sandbox.testTransfer.error).toMatch(/insufficient funds.*balance_insufficient/);
    expect(JSON.stringify(res.body)).not.toContain('SandboxAAAA');
  });

  it('records Stripe’s delivery for the test transfer, and only for it', async () => {
    const r = await connected();
    await startAccount();
    await sendTransfer();
    const transferId = (await row()).testTransferId!;
    const secret = openSandboxEndpointSecret(await row(), 'account')!;

    const other = await deliver(r.id, 'account', secret, { id: 'evt_1', type: 'transfer.created', data: { object: { id: 'tr_not_ours' } } });
    expect(other.body).toMatchObject({ ok: true, result: 'not_the_test_transfer' });
    expect((await row()).transferEventAt).toBeNull();

    const ours = await deliver(r.id, 'account', secret, { id: 'evt_2', type: 'transfer.created', data: { object: { id: transferId } } });
    expect(ours.body).toMatchObject({ ok: true, result: 'transfer_event' });
    expect((await get()).body.sandbox.transferEventAt).toBeTruthy();
  });

  it('marks the test account ready from account.updated, read back from Stripe', async () => {
    const r = await connected();
    await startAccount();
    const accountId = (await row()).testAccountId!;
    const secret = openSandboxEndpointSecret(await row(), 'connect')!;
    fakeFor(KEY).accountReady = true;
    // The payload says not ready; what Stripe says now is what counts.
    const res = await deliver(r.id, 'connect', secret, {
      id: 'evt_3', type: 'account.updated', account: accountId, data: { object: { id: accountId, payouts_enabled: false } },
    });
    expect(res.body).toMatchObject({ ok: true, result: 'account_event' });
    expect(await row()).toMatchObject({ testAccountReady: true });
  });

  it('refuses a delivery it can’t verify, and never accepts a live-mode event', async () => {
    const r = await connected();
    await startAccount();
    await sendTransfer();
    const transferId = (await row()).testTransferId!;
    const secret = openSandboxEndpointSecret(await row(), 'account')!;
    const event = { id: 'evt_4', type: 'transfer.created', data: { object: { id: transferId } } };

    expect((await deliver(r.id, 'account', 'whsec_wrong', event)).status).toBe(400);
    // The connect endpoint's secret doesn't open the account endpoint.
    expect((await deliver(r.id, 'account', openSandboxEndpointSecret(await row(), 'connect')!, event)).status).toBe(400);
    expect((await deliver(r.id, 'account', secret, { ...event, livemode: true })).body).toMatchObject({ skipped: 'wrong_mode' });
    expect((await deliver(ulid(), 'account', secret, event)).body).toMatchObject({ skipped: 'no_connection' });
    expect((await deliver(r.id, 'other', secret, event)).status).toBe(404);
    expect((await row()).transferEventAt).toBeNull();
  });

  it('disconnect removes the endpoints and the test account, and deletes the row', async () => {
    const r = await connected();
    await startAccount();
    const accountId = (await row()).testAccountId!;
    const res = await request(app).delete('/config/brand-stripe/sandbox').set(admin);
    expect(res.body.sandbox).toMatchObject({ connected: false });
    const f = fakeFor(KEY);
    expect(f.endpointsDeleted.sort()).toEqual([r.accountEndpointId, r.connectEndpointId].sort());
    expect(f.accountsDeleted).toEqual([accountId]);
    expect(await getBrandStripeSandbox(db, TENANT)).toBeNull();
    expect((await request(app).delete('/config/brand-stripe/sandbox').set(admin)).status).toBe(404);
  });
});
