/**
 * Pay with Stripe: a hosted brand's own Stripe account pays its partners
 * (brand-stripe.ts, docs/brand-stripe-payouts.md).
 *
 * DB-backed. Each brand's Stripe is a hand-rolled fake keyed by the
 * restricted key, so a test can assert which account a call reached, and
 * that the instance's own client was never touched.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { resolvePayoutMethod } from '../payout-method.js';
import { __setMailerForTests } from '../mailer.js';
import request from 'supertest';
import { ulid } from 'ulid';
import { TABLES, DEFAULT_TENANT_ID, type BrandStripeConnectionRow } from '@openpartner/db';
import { db } from '../db.js';
import { createApp } from '../app.js';
import { openBound } from '../crypto.js';
import { runPayouts } from '../payouts.js';
import { executePayoutTransfers, idempotencyKeyFor } from '../payout-transfers.js';
import {
  BrandStripeError,
  __resetBrandStripeForTests,
  __setPlatformAccountLookupForTests,
  __setBrandStripeClientFactoryForTests,
  brandStripeReaches,
  brandStripeSentThisMonth,
  sendBrandStripeCapNotice,
  brandStripeView,
  partnerOnBrandRail,
  confirmBrandStripeBalance,
  connectBrandStripe,
  ensureBrandStripeEndpoints,
  setBrandStripeCap,
  disconnectBrandStripe,
  getBrandStripeConnection,
  openEndpointSecret,
  sanitizeStripeError,
  setBrandStripeSettings,
} from '../brand-stripe.js';
import { sweepBrandStripeTransfers } from '../routes/brand-stripe-webhook.js';

const skipIntegration = !process.env.DATABASE_URL || process.env.INTEGRATION === 'skip';
const TENANT = DEFAULT_TENANT_ID;
const OTHER = ulid();
const KEY_A = 'rk_' + 'test_AAAAAAAAAAAAAAAAAAAAaaaa';
const KEY_A2 = 'rk_' + 'test_AAAAAAAAAAAAAAAAAAAArot8';
const KEY_B = 'rk_' + 'test_BBBBBBBBBBBBBBBBBBBBbbbb';
const KEY_OTHER_ACCOUNT = 'rk_' + 'test_CCCCCCCCCCCCCCCCCCCCcccc';
const ACCOUNT_OF: Record<string, string> = {
  [KEY_A]: 'acct_brand_a',
  [KEY_A2]: 'acct_brand_a',
  [KEY_B]: 'acct_brand_b',
  [KEY_OTHER_ACCOUNT]: 'acct_brand_c',
};

const real = new Stripe('sk_test_signing_only');
const ADMIN_KEY = 'op_test_brand_stripe_0123456789abcdef';
process.env.ADMIN_API_KEY = ADMIN_KEY;
const admin = { Authorization: `Bearer ${ADMIN_KEY}` };
const app = createApp({ enableLogger: false });

// ---- Fake Stripe ----------------------------------------------------------

interface FakeTransfer {
  id: string;
  amount: number;
  currency: string;
  destination?: string;
  transfer_group?: string;
  metadata: Record<string, string>;
  amount_reversed?: number;
  reversed?: boolean;
  created?: number;
}

interface Fake {
  key: string;
  stripe: Stripe;
  transfers: FakeTransfer[];
  create: ReturnType<typeof vi.fn>;
  accountsCreate: ReturnType<typeof vi.fn>;
  /** Thrown by every call while set: a revoked key, a missing permission. */
  fail: Error | null;
  failOnly: string | null;
  /** What Stripe says about any connected account, over the ready default. */
  accountPatch: Record<string, unknown>;
}

const fakes = new Map<string, Fake>();
const sent: Array<{ to: string; subject: string; text: string }> = [];

function credentialError(status = 401): Error {
  return Object.assign(new Error('Invalid API Key provided: rk_' + 'test_AAAAAAAAAAAAAAAAAAAAaaaa'), {
    statusCode: status,
    type: status === 401 ? 'StripeAuthenticationError' : 'StripePermissionError',
  });
}

function fakeFor(key: string): Fake {
  const existing = fakes.get(key);
  if (existing) return existing;
  const f: Fake = { key, transfers: [], fail: null, failOnly: null, accountPatch: {} } as unknown as Fake;
  const guard = (name: string) => {
    if (f.fail && (!f.failOnly || f.failOnly === name)) throw f.fail;
  };
  f.create = vi.fn(async (params: { amount: number; currency: string; destination?: string; transfer_group?: string; metadata: Record<string, string> }) => {
    guard('transfers.create');
    const t: FakeTransfer = { id: `tr_${ulid()}`, ...params, created: Math.floor(Date.now() / 1000) };
    f.transfers.push(t);
    return t;
  });
  f.accountsCreate = vi.fn(async (params: { country?: string }) => {
    guard('accounts.create');
    return { id: `acct_partner_${ulid().slice(0, 8)}`, type: 'standard', country: params.country };
  });
  f.stripe = {
    accounts: {
      retrieveCurrent: vi.fn(async () => {
        guard('accounts.retrieveCurrent');
        return { id: ACCOUNT_OF[key], country: 'US', default_currency: 'usd' };
      }),
      list: vi.fn(async () => {
        guard('accounts.list');
        return { data: [] };
      }),
      create: f.accountsCreate,
      retrieve: vi.fn(async (id: string) => {
        guard('accounts.retrieve');
        return { id, type: 'standard', charges_enabled: true, payouts_enabled: true, details_submitted: true, capabilities: { transfers: 'active' }, ...f.accountPatch };
      }),
    },
    accountLinks: { create: vi.fn(async () => ({ url: 'https://connect.stripe.test/onboard', expires_at: 1 })) },
    balance: {
      retrieve: vi.fn(async () => {
        guard('balance.retrieve');
        return { available: [{ amount: 12_000, currency: 'usd' }] };
      }),
    },
    transfers: {
      create: f.create,
      list: vi.fn(async ({ transfer_group }: { transfer_group?: string }) => {
        guard('transfers.list');
        return { data: f.transfers.filter((t) => !transfer_group || t.transfer_group === transfer_group), has_more: false };
      }),
      retrieve: vi.fn(async (id: string) => {
        guard('transfers.retrieve');
        const t = f.transfers.find((x) => x.id === id);
        if (!t) throw Object.assign(new Error('No such transfer'), { statusCode: 404, type: 'StripeInvalidRequestError' });
        return t;
      }),
    },
    webhookEndpoints: {
      list: vi.fn(async () => {
        guard('webhookEndpoints.list');
        return { data: [] };
      }),
      create: vi.fn(async (params: { url: string; connect?: boolean }) => ({ id: `we_${ulid()}`, secret: `whsec_${params.connect ? 'connect' : 'account'}_${key.slice(-4)}` })),
      del: vi.fn(async () => ({ deleted: true })),
    },
    webhooks: real.webhooks,
  } as unknown as Stripe;
  fakes.set(key, f);
  return f;
}

/** The instance's own client. Nothing on a brand payout may reach it. */
function instanceStripe() {
  const create = vi.fn(async () => {
    throw new Error('the instance client must never pay a brand payout');
  });
  const list = vi.fn(async () => ({ data: [], has_more: false }));
  return { stripe: { transfers: { create, list, retrieve: vi.fn() } } as unknown as Stripe, create, list };
}

// ---- Seeding --------------------------------------------------------------

async function seedPartner(tenantId: string, sourceAccountId: string | null, ready = true, country = 'US'): Promise<{ id: string; accountId: string }> {
  const id = ulid();
  const accountId = `acct_p_${id.slice(0, 10)}`;
  await db(TABLES.Partner).insert({
    id,
    tenantId,
    email: `p${id}@example.test`,
    name: 'P',
    stripeConnectAccountId: accountId,
    metadata: { stripe: { accountId, payoutsEnabled: ready, ...(sourceAccountId ? { sourceAccountId, country } : {}) } },
  });
  return { id, accountId };
}

async function seedApproved(tenantId: string, partnerId: string, amount = '40.00'): Promise<string> {
  const programId = ulid();
  await db(TABLES.Program).insert({
    id: programId, tenantId, name: 'prog',
    commissionRule: JSON.stringify([{ trigger: 'every', type: 'percent', value: 20 }]),
    destinationUrl: 'https://x.test', attributionWindowDays: 60, attributionModel: 'last_click',
  });
  const clickId = ulid();
  await db(TABLES.Click).insert({ id: clickId, tenantId, partnerId, programId, landingUrl: 'https://x.test/', ts: new Date() });
  const eventId = ulid();
  await db(TABLES.Event).insert({ id: eventId, tenantId, userId: `u-${clickId}`, type: 'invoice_paid', value: amount, currency: 'USD', ts: new Date() });
  const attributionId = ulid();
  await db(TABLES.Attribution).insert({
    id: attributionId, tenantId, eventId, clickId, partnerId, programId, model: 'last_click', weight: '1', computedAt: new Date(),
  });
  const id = ulid();
  await db(TABLES.Commission).insert({ id, tenantId, partnerId, attributionId, amount, currency: 'USD', status: 'approved' });
  return id;
}

/** As the route does it: save, then (once committed) register endpoints. */
const connect = async (tenantId: string, key: string) => {
  await db.transaction((trx) => connectBrandStripe(trx, db, tenantId, { key }));
  await ensureBrandStripeEndpoints(db, tenantId);
  return brandStripeView(db, tenantId);
};
// As the route and the scheduler do: the cap email goes out only once the
// run has committed.
const plan = async (tenantId: string) => {
  const run = await db.transaction((trx) => runPayouts(trx, tenantId));
  if (run.pendingCapNotice) await sendBrandStripeCapNotice(tenantId, run.pendingCapNotice, db);
  return run;
};

async function connectAndConfirm(tenantId: string, key: string): Promise<BrandStripeConnectionRow> {
  await connect(tenantId, key);
  await confirmBrandStripeBalance(db, tenantId);
  return (await getBrandStripeConnection(db, tenantId))!;
}

const payoutOf = async (id: string) =>
  (await db(TABLES.Payout).where({ id }).first()) as {
    id: string; status: string; stripeTransferId: string | null;
    metadata: { transferState?: string; payer?: { kind: string; accountId: string }; reversal?: unknown; lastError?: string; sentMonth?: string };
  };

const TABLES_TO_CLEAN = [
  TABLES.CommissionAdjustment, TABLES.Commission, TABLES.Attribution, TABLES.Event, TABLES.Click,
  TABLES.OperatorRecoveryRequest, TABLES.Payout, TABLES.Program, TABLES.Partner, TABLES.HostedFundingAuthorization,
  TABLES.BrandStripeConnection, TABLES.Admin,
];

async function clean() {
  for (const tenantId of [TENANT, OTHER]) {
    for (const t of TABLES_TO_CLEAN) await db(t).where({ tenantId }).del();
  }
}

let tenantBefore: Record<string, unknown> | undefined;
const envBefore = { mode: process.env.OPENPARTNER_MODE, node: process.env.NODE_ENV, portal: process.env.PORTAL_URL };
const hosted = { billingPlan: 'flex', stripeCustomerId: 'cus_test', stripeSubscriptionId: 'sub_test' };

beforeAll(async () => {
  if (skipIntegration) return;
  const t = await db(TABLES.Tenant).where({ id: TENANT }).first();
  tenantBefore = { billingPlan: t.billingPlan, stripeCustomerId: t.stripeCustomerId, stripeSubscriptionId: t.stripeSubscriptionId, payoutRailPreference: t.payoutRailPreference };
  await db(TABLES.Tenant).insert({ id: OTHER, slug: `brand-stripe-${OTHER.toLowerCase()}`, displayName: 'Other brand', ...hosted });
});

beforeEach(async () => {
  if (skipIntegration) return;
  await clean();
  fakes.clear();
  process.env.OPENPARTNER_MODE = 'flat';
  process.env.PORTAL_URL = 'https://app.example.com';
  __resetBrandStripeForTests();
  __setBrandStripeClientFactoryForTests((key) => fakeFor(key).stripe);
  __setPlatformAccountLookupForTests(async () => 'acct_openpartner_platform');
  sent.length = 0;
  __setMailerForTests({
    async send(_ctx, msg) {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
    },
  });
  await db(TABLES.Tenant).where({ id: TENANT }).update({ ...hosted, payoutRailPreference: 'auto' });
  await setBrandStripeSettings(db, { enabled: true }, 'ops@example.com');
});

afterAll(async () => {
  if (skipIntegration) return;
  await clean();
  await db(TABLES.Tenant).where({ id: OTHER }).del();
  if (tenantBefore) await db(TABLES.Tenant).where({ id: TENANT }).update(tenantBefore);
  await db(TABLES.PlatformSetting).where({ key: 'brandStripePayouts' }).del();
  __setBrandStripeClientFactoryForTests(null);
  __setPlatformAccountLookupForTests(null);
  __setMailerForTests(null);
  process.env.OPENPARTNER_MODE = envBefore.mode;
  process.env.NODE_ENV = envBefore.node;
  process.env.PORTAL_URL = envBefore.portal;
  if (envBefore.mode === undefined) delete process.env.OPENPARTNER_MODE;
  if (envBefore.portal === undefined) delete process.env.PORTAL_URL;
});

// ---- Pure -----------------------------------------------------------------

describe('pay with Stripe: rules that need no database', () => {
  it('reaches only the partner countries tested from the brand’s own', () => {
    expect(brandStripeReaches('US', 'GB')).toBe(true);
    expect(brandStripeReaches('us', 'de')).toBe(true);
    expect(brandStripeReaches('US', 'IN')).toBe(false);
    expect(brandStripeReaches('GB', 'GB')).toBe(false);
    expect(brandStripeReaches('US', null)).toBe(false);
  });

  it('never keeps key material in a stored error', () => {
    const cleaned = sanitizeStripeError(credentialError());
    expect(cleaned).not.toContain('AAAAAAAA');
    expect(cleaned).toContain('Invalid API Key');
  });
});

// ---- Connecting -----------------------------------------------------------

describe.skipIf(skipIntegration)('pay with Stripe: connecting', () => {
  it('stores the key sealed to its tenant and row, and never shows it', async () => {
    const view = await connect(TENANT, KEY_A);
    expect(view).toMatchObject({ connected: true, status: 'active', stripeAccountId: 'acct_brand_a', keyPreview: '…aaaa', webhooks: true, balanceConfirmed: false });
    expect(JSON.stringify(view)).not.toContain(KEY_A);

    const row = (await getBrandStripeConnection(db, TENANT))!;
    expect(row.keyEnc).not.toContain(KEY_A);
    expect(openBound(row.keyEnc!, `brand-stripe:key:${TENANT}:${row.id}`)).toBe(KEY_A);
    // The same envelope on another tenant's row opens nothing.
    expect(() => openBound(row.keyEnc!, `brand-stripe:key:${OTHER}:${row.id}`)).toThrow();
    expect(openEndpointSecret(row, 'account')).toBe('whsec_account_aaaa');
    expect(openEndpointSecret(row, 'connect')).toBe('whsec_connect_aaaa');
  });

  it('refuses a full secret key, a publishable key and, in production, a test key', async () => {
    await expect(connect(TENANT, 'sk_live_0123456789abcdefghij')).rejects.toMatchObject({ code: 'full_key_refused' });
    await expect(connect(TENANT, 'pk_live_0123456789abcdefghij')).rejects.toMatchObject({ code: 'not_a_restricted_key' });
    process.env.NODE_ENV = 'production';
    try {
      await expect(connect(TENANT, KEY_A)).rejects.toMatchObject({ code: 'test_key_refused' });
    } finally {
      process.env.NODE_ENV = envBefore.node;
    }
    expect(await getBrandStripeConnection(db, TENANT)).toBeNull();
  });

  it('names the permission a key is missing', async () => {
    const f = fakeFor(KEY_A);
    f.fail = credentialError(403);
    f.failOnly = 'transfers.list';
    const err = (await connect(TENANT, KEY_A).catch((e) => e)) as BrandStripeError;
    expect(err).toMatchObject({ code: 'missing_permission', detail: 'Transfers' });
    expect(await getBrandStripeConnection(db, TENANT)).toBeNull();
  });

  it('one Stripe account backs one brand', async () => {
    await connect(TENANT, KEY_A);
    await expect(connect(OTHER, KEY_A2)).rejects.toMatchObject({ code: 'account_in_use' });
  });

  it('is refused while hosted funding is set up, and when the switch is off', async () => {
    await db(TABLES.HostedFundingAuthorization).insert({
      id: ulid(), tenantId: TENANT, adminId: null, termsVersion: 'test', stripePaymentMethodId: 'pm_x',
      paymentMethodType: 'us_bank_account', acceptedAt: new Date(), revokedAt: null,
    });
    await expect(connect(TENANT, KEY_A)).rejects.toMatchObject({ code: 'funding_active' });
    await setBrandStripeSettings(db, { enabled: false }, 'ops@example.com');
    await expect(connect(OTHER, KEY_B)).rejects.toMatchObject({ code: 'not_offered' });
  });

  it('is never offered on self-host', async () => {
    process.env.OPENPARTNER_MODE = 'selfhost';
    await expect(connect(TENANT, KEY_A)).rejects.toMatchObject({ code: 'not_offered' });
  });
});

// ---- Paying ---------------------------------------------------------------

describe.skipIf(skipIntegration)('pay with Stripe: payouts', () => {
  it('pays from the brand’s account, with the payer frozen on the payout, and never touches the instance’s client', async () => {
    const conn = await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    const commissionId = await seedApproved(TENANT, partner.id);

    const run = await plan(TENANT);
    expect(run.payouts).toHaveLength(1);
    const payoutId = run.payouts[0]!.payoutId;
    expect((await payoutOf(payoutId)).metadata.payer).toEqual({
      kind: 'brand', accountId: 'acct_brand_a', livemode: false, connectionId: conn.id,
    });

    const instance = instanceStripe();
    const result = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instance.stripe });
    expect(result.confirmed).toHaveLength(1);
    expect(instance.create).not.toHaveBeenCalled();
    expect(instance.list).not.toHaveBeenCalled();
    const f = fakeFor(KEY_A);
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.create.mock.calls[0]![0]).toMatchObject({ amount: 4000, destination: partner.accountId, transfer_group: payoutId });
    expect(f.create.mock.calls[0]![1]).toMatchObject({ idempotencyKey: idempotencyKeyFor(payoutId) });
    expect((await payoutOf(payoutId)).status).toBe('paid');
    expect((await db(TABLES.Commission).where({ id: commissionId }).first()).status).toBe('paid');
  });

  it('plans nothing on Stripe until the brand confirms it holds funds back', async () => {
    await connect(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    await seedApproved(TENANT, partner.id);
    const run = await plan(TENANT);
    expect(run.payouts).toHaveLength(0);
    expect(run.skippedUnfunded).toEqual([{ partnerId: partner.id, currency: 'USD', amount: 40 }]);
  });

  it('an account from before the brand connected is not paid from the brand’s Stripe', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const legacy = await seedPartner(TENANT, null);
    await seedApproved(TENANT, legacy.id);
    const run = await plan(TENANT);
    // `auto`: with no account under the brand's Stripe, the partner is paid by hand.
    expect(run.payouts).toHaveLength(1);
    expect((await db(TABLES.Payout).where({ id: run.payouts[0]!.payoutId }).first()).method).toBe('manual');
    expect(fakeFor(KEY_A).create).not.toHaveBeenCalled();
  });

  it('two brands in one pass each pay from their own account', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    await connectAndConfirm(OTHER, KEY_B);
    const a = await seedPartner(TENANT, 'acct_brand_a');
    const b = await seedPartner(OTHER, 'acct_brand_b');
    await seedApproved(TENANT, a.id, '40.00');
    await seedApproved(OTHER, b.id, '70.00');
    await plan(TENANT);
    await plan(OTHER);

    const instance = instanceStripe();
    const result = await executePayoutTransfers(db, { stripe: instance.stripe });
    expect(result.confirmed).toHaveLength(2);
    expect(fakeFor(KEY_A).create.mock.calls.map((c) => [c[0].amount, c[0].destination])).toEqual([[4000, a.accountId]]);
    expect(fakeFor(KEY_B).create.mock.calls.map((c) => [c[0].amount, c[0].destination])).toEqual([[7000, b.accountId]]);
    expect(instance.create).not.toHaveBeenCalled();
  });

  it('a refused key holds the payout: nothing is released, and the repaired key sends it once', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    const commissionId = await seedApproved(TENANT, partner.id);
    const payoutId = (await plan(TENANT)).payouts[0]!.payoutId;

    const f = fakeFor(KEY_A);
    f.fail = credentialError(401);
    f.failOnly = 'transfers.create'; // revoked between the account read and the POST
    const instance = instanceStripe();
    const first = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instance.stripe });
    expect(first.failed).toHaveLength(0);
    expect(first.confirmed).toHaveLength(0);
    // Held, not failed: the commission is still claimed by this payout.
    expect((await payoutOf(payoutId)).status).toBe('pending');
    expect((await db(TABLES.Commission).where({ id: commissionId }).first()).payoutId).toBe(payoutId);
    const invalid = (await getBrandStripeConnection(db, TENANT))!;
    expect(invalid.status).toBe('invalid');
    expect(invalid.lastError).not.toContain('AAAAAAAA');
    // The payout is exported: no key text on it either.
    expect((await payoutOf(payoutId)).metadata.lastError).not.toContain('AAAAAAAA');

    // While invalid, nothing is attempted and nothing new is planned.
    const second = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instance.stripe });
    expect(second.held).toEqual([{ payoutId, reason: 'brand_stripe_invalid' }]);
    await seedApproved(TENANT, partner.id, '10.00');
    expect((await plan(TENANT)).payouts).toHaveLength(0);

    // A new key for the SAME account resumes the same payout under the same idempotency key.
    await connect(TENANT, KEY_A2);
    const later = () => new Date(Date.now() + 60 * 60 * 1000); // past the retry cooldown, inside the key's window
    const third = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instance.stripe, now: later });
    expect(third.confirmed.map((c) => c.payoutId)).toEqual([payoutId]);
    const rotated = fakeFor(KEY_A2);
    expect(rotated.create).toHaveBeenCalledTimes(1);
    expect(rotated.create.mock.calls[0]![1]).toMatchObject({ idempotencyKey: idempotencyKeyFor(payoutId) });
    expect(instance.create).not.toHaveBeenCalled();
  });

  it('with a payout in flight: another account is refused, disconnect is refused, and a swapped account holds it', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    await seedApproved(TENANT, partner.id);
    const payoutId = (await plan(TENANT)).payouts[0]!.payoutId;

    await expect(connect(TENANT, KEY_OTHER_ACCOUNT)).rejects.toMatchObject({ code: 'different_account' });
    await expect(db.transaction((trx) => disconnectBrandStripe(trx, TENANT))).rejects.toMatchObject({ code: 'open_payouts' });
    expect((await brandStripeView(db, TENANT)).openPayouts).toBe(1);

    // Whatever put another account on the row, the payout stays with its own.
    await db(TABLES.BrandStripeConnection).where({ tenantId: TENANT }).update({ stripeAccountId: 'acct_brand_c' });
    const instance = instanceStripe();
    const result = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instance.stripe });
    expect(result.held).toEqual([{ payoutId, reason: 'brand_stripe_account_changed' }]);
    expect(fakeFor(KEY_A).create).not.toHaveBeenCalled();
    expect(instance.create).not.toHaveBeenCalled();
  });

  it('disconnect deletes the key and keeps what past payouts need to stay readable', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    await seedApproved(TENANT, partner.id);
    const payoutId = (await plan(TENANT)).payouts[0]!.payoutId;
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });

    const view = await db.transaction((trx) => disconnectBrandStripe(trx, TENANT));
    expect(view).toMatchObject({ connected: false, status: 'disconnected', stripeAccountId: 'acct_brand_a', keyPreview: null });
    const row = (await getBrandStripeConnection(db, TENANT))!;
    expect(row.keyEnc).toBeNull();
    expect(row.accountEndpointSecretEnc).toBeNull();
    expect((await payoutOf(payoutId)).metadata.payer?.accountId).toBe('acct_brand_a');
    // Hosted Connect is back on its fail-closed guard.
    await seedApproved(TENANT, partner.id);
    expect((await plan(TENANT)).payouts.filter((p) => !p.error)).toHaveLength(0);
  });
});

// ---- Events ---------------------------------------------------------------

describe.skipIf(skipIntegration)('pay with Stripe: events from the brand’s account', () => {
  async function paidPayout(tenantId: string, key: string, source: string) {
    const conn = await connectAndConfirm(tenantId, key);
    const partner = await seedPartner(tenantId, source);
    await seedApproved(tenantId, partner.id);
    const payoutId = (await plan(tenantId)).payouts[0]!.payoutId;
    await executePayoutTransfers(db, { tenantId, stripe: instanceStripe().stripe });
    const transfer = fakeFor(key).transfers.find((t) => t.transfer_group === payoutId)!;
    return { conn: (await getBrandStripeConnection(db, tenantId))!, payoutId, transfer, connectedAt: conn.connectedAt };
  }

  const deliver = (connectionId: string, kind: string, secret: string, event: Record<string, unknown>) => {
    const payload = JSON.stringify({ livemode: false, ...event });
    return request(app)
      .post(`/webhooks/brand-stripe/${connectionId}/${kind}`)
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', real.webhooks.generateTestHeaderString({ payload, secret }))
      .send(payload);
  };

  it('a reversal is read back from Stripe and recorded on the payout', async () => {
    const { conn, payoutId, transfer } = await paidPayout(TENANT, KEY_A, 'acct_brand_a');
    transfer.amount_reversed = 1000;
    // The payload claims nothing was reversed. What Stripe says now is what counts.
    const res = await deliver(conn.id, 'account', 'whsec_account_aaaa', {
      id: 'evt_1', type: 'transfer.updated', data: { object: { id: transfer.id, amount_reversed: 0 } },
    });
    expect(res.status).toBe(200);
    expect(res.body.result).toBe('transfer_partial_reversal_recorded');
    expect((await payoutOf(payoutId)).metadata.reversal).toEqual({ transferId: transfer.id, transferAmountMinor: 4000, amountReversedMinor: 1000 });

    transfer.amount_reversed = 4000;
    transfer.reversed = true;
    await deliver(conn.id, 'account', 'whsec_account_aaaa', { id: 'evt_2', type: 'transfer.reversed', data: { object: { id: transfer.id } } });
    expect((await payoutOf(payoutId)).status).toBe('failed');
  });

  it('refuses a delivery signed with anything but that connection’s secret', async () => {
    const { conn, payoutId, transfer } = await paidPayout(TENANT, KEY_A, 'acct_brand_a');
    transfer.amount_reversed = 4000;
    transfer.reversed = true;
    const event = { id: 'evt_x', type: 'transfer.reversed', data: { object: { id: transfer.id } } };
    expect((await deliver(conn.id, 'account', 'whsec_account_bbbb', event)).status).toBe(400);
    // The Connect endpoint's secret is not the account endpoint's.
    expect((await deliver(conn.id, 'account', 'whsec_connect_aaaa', event)).status).toBe(400);
    expect((await payoutOf(payoutId)).status).toBe('paid');
  });

  it('a brand’s event can’t reach another brand’s payout', async () => {
    const victim = await paidPayout(TENANT, KEY_A, 'acct_brand_a');
    const attacker = await connectAndConfirm(OTHER, KEY_B);
    // Brand B makes a transfer in its own account naming brand A's payout.
    const forged: FakeTransfer = {
      id: 'tr_forged', amount: 4000, currency: 'usd', transfer_group: victim.payoutId,
      metadata: { openpartner_payout_id: victim.payoutId }, amount_reversed: 4000, reversed: true,
    };
    fakeFor(KEY_B).transfers.push(forged);
    const res = await deliver(attacker.id, 'account', 'whsec_account_bbbb', {
      id: 'evt_f', type: 'transfer.reversed', data: { object: { id: 'tr_forged' } },
    });
    expect(res.status).toBe(200);
    expect(res.body.result).toBe('unknown_payout');
    expect(await payoutOf(victim.payoutId)).toMatchObject({ status: 'paid', stripeTransferId: victim.transfer.id });
  });

  it('account.updated sets readiness from what Stripe says now, keeping where the account lives', async () => {
    const conn = await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a', false);
    const res = await deliver(conn.id, 'connect', 'whsec_connect_aaaa', {
      id: 'evt_a', type: 'account.updated', account: partner.accountId, data: { object: { id: partner.accountId, payouts_enabled: false } },
    });
    expect(res.body.result).toBe('account_updated');
    const stored = (await db(TABLES.Partner).where({ id: partner.id }).first()).metadata.stripe;
    expect(stored).toMatchObject({ accountId: partner.accountId, payoutsEnabled: true, sourceAccountId: 'acct_brand_a' });
  });

  it('the daily re-read finds a reversal no event delivered', async () => {
    const { payoutId, transfer } = await paidPayout(TENANT, KEY_A, 'acct_brand_a');
    transfer.amount_reversed = 4000;
    transfer.reversed = true;
    expect(await sweepBrandStripeTransfers()).toMatchObject({ checked: 1, changed: 1 });
    expect((await payoutOf(payoutId)).status).toBe('failed');
    expect(await sweepBrandStripeTransfers()).toMatchObject({ changed: 0 });
  });
});

// ---- Found in review ------------------------------------------------------

describe.skipIf(skipIntegration)('pay with Stripe: guards found in review', () => {
  const sentPayout = async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    const commissionId = await seedApproved(TENANT, partner.id);
    const payoutId = (await plan(TENANT)).payouts[0]!.payoutId;
    return { partner, commissionId, payoutId };
  };

  it('refuses a key for the install’s own Stripe account, and connects nothing when that account can’t be read', async () => {
    __setPlatformAccountLookupForTests(async () => 'acct_brand_a');
    await expect(connect(TENANT, KEY_A)).rejects.toMatchObject({ code: 'platform_account_refused' });
    __setPlatformAccountLookupForTests(async () => {
      throw new Error('timeout');
    });
    await expect(connect(TENANT, KEY_A)).rejects.toMatchObject({ code: 'stripe_unreachable' });
    expect(await getBrandStripeConnection(db, TENANT)).toBeNull();
  });

  it('keeps the key while a recovery decision still has Stripe to look at', async () => {
    const { payoutId } = await sentPayout();
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    const requestId = ulid();
    await db(TABLES.OperatorRecoveryRequest).insert({
      id: requestId, tenantId: TENANT, rail: 'direct_connect', kind: 'dispose_intent', targetId: payoutId,
      params: JSON.stringify({}), requestedBy: 'ops@example.com', status: 'applied', recheckDueAt: new Date(Date.now() + 86_400_000),
    });
    const disconnect = () => db.transaction((trx) => disconnectBrandStripe(trx, TENANT));
    await expect(disconnect()).rejects.toMatchObject({ code: 'open_payouts' });
    await expect(connect(TENANT, KEY_OTHER_ACCOUNT)).rejects.toMatchObject({ code: 'different_account' });
    await db(TABLES.OperatorRecoveryRequest).where({ id: requestId }).update({ recheckDueAt: null });
    await disconnect();
    expect((await getBrandStripeConnection(db, TENANT))!.status).toBe('disconnected');
  });

  it('a held payout goes to the back of the queue instead of being picked first every pass', async () => {
    const { payoutId } = await sentPayout();
    const f = fakeFor(KEY_A);
    f.fail = credentialError(401);
    f.failOnly = 'transfers.create';
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    const at = new Date(Date.now() + 5 * 60_000);
    const pass = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe, now: () => at });
    expect(pass.held).toEqual([{ payoutId, reason: 'brand_stripe_invalid' }]);
    const meta = (await db(TABLES.Payout).where({ id: payoutId }).first()).metadata;
    expect(meta).toMatchObject({ heldAt: at.toISOString(), heldReason: 'brand_stripe_invalid', transferState: 'posted' });
  });

  it('with the switch off: nothing new is sent, and a refused key can still be replaced for the same account', async () => {
    const { payoutId, commissionId } = await sentPayout();
    await setBrandStripeSettings(db, { enabled: false }, 'ops@example.com');
    const f = fakeFor(KEY_A);
    // An intent Stripe never saw is abandoned and its commission released,
    // so nothing is left waiting on an operator.
    const off = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    expect(off.canceled).toEqual([{ payoutId, reason: 'brand_stripe_switched_off' }]);
    expect(f.create).not.toHaveBeenCalled();
    expect((await payoutOf(payoutId)).metadata.transferState).toBe('canceled');
    expect((await db(TABLES.Commission).where({ id: commissionId }).first()).payoutId).toBeNull();

    await connect(TENANT, KEY_A2);
    expect((await getBrandStripeConnection(db, TENANT))!.keyPreview).toBe('…rot8');
    await expect(connect(TENANT, KEY_OTHER_ACCOUNT)).rejects.toMatchObject({ code: 'not_offered' });
    await expect(connect(OTHER, KEY_B)).rejects.toMatchObject({ code: 'not_offered' });

    await setBrandStripeSettings(db, { enabled: true }, 'ops@example.com');
    const again = (await plan(TENANT)).payouts[0]!.payoutId;
    const on = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    expect(on.confirmed.map((c) => c.payoutId)).toEqual([again]);
  });

  it('asks Stripe about the destination before a first transfer, and sends nothing to a restricted account', async () => {
    const { payoutId, commissionId, partner } = await sentPayout();
    const f = fakeFor(KEY_A);
    f.accountPatch = { payouts_enabled: false };
    const result = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    expect(f.create).not.toHaveBeenCalled();
    expect(result.confirmed).toHaveLength(0);
    // Released for the next run, and the partner is no longer shown ready.
    expect((await db(TABLES.Commission).where({ id: commissionId }).first()).payoutId).toBeNull();
    expect((await payoutOf(payoutId)).metadata.transferState).toBe('canceled');
    expect((await db(TABLES.Partner).where({ id: partner.id }).first()).metadata.stripe.payoutsEnabled).toBe(false);
  });

  it('sends nothing this pass when the destination can’t be read', async () => {
    const { payoutId } = await sentPayout();
    const f = fakeFor(KEY_A);
    f.fail = Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
    f.failOnly = 'accounts.retrieve';
    const result = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    expect(f.create).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
    expect((await db(TABLES.Payout).where({ id: payoutId }).first()).metadata).toMatchObject({
      transferState: 'intent', heldReason: 'destination_unreadable',
    });
    expect((await getBrandStripeConnection(db, TENANT))!.status).toBe('active');
  });

  it('an account in a country the brand’s Stripe can’t pay is paid manually, and the partner is told so', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a', true, 'IN');
    await seedApproved(TENANT, partner.id);
    const profile = await request(app).get(`/partners/${partner.id}/payout-profile`).set(admin).expect(200);
    expect(profile.body.paidVia).toBe('manual');
    const run = await plan(TENANT);
    expect(run.payouts).toMatchObject([{ partnerId: partner.id, method: 'manual' }]);
    expect(fakeFor(KEY_A).create).not.toHaveBeenCalled();
  });

  it('the partner’s status page makes them ready when no event arrives, and takes Stripe’s own country', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a', false);
    fakeFor(KEY_A).accountPatch = { country: 'GB' };
    const status = await request(app).get(`/partners/${partner.id}/connect/status`).set(admin).expect(200);
    expect(status.body).toMatchObject({ connected: true, payoutsEnabled: true });
    const stored = (await db(TABLES.Partner).where({ id: partner.id }).first()).metadata.stripe;
    expect(stored).toMatchObject({ payoutsEnabled: true, country: 'GB', sourceAccountId: 'acct_brand_a', accountId: partner.accountId });
  });

  it('the daily re-read reaches every payout in the window, not only the newest', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const payoutIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const partner = await seedPartner(TENANT, 'acct_brand_a');
      await seedApproved(TENANT, partner.id);
    }
    for (const p of (await plan(TENANT)).payouts) payoutIds.push(p.payoutId);
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    const oldest = [...payoutIds].sort()[0]!;
    const transfer = fakeFor(KEY_A).transfers.find((t) => t.transfer_group === oldest)!;
    transfer.amount_reversed = 4000;
    transfer.reversed = true;
    expect(await sweepBrandStripeTransfers({ limit: 1 })).toMatchObject({ checked: 3, changed: 1 });
    expect((await payoutOf(oldest)).status).toBe('failed');
  });

  it('funding setup is refused while the brand’s own Stripe is connected', async () => {
    await connect(TENANT, KEY_A);
    const before = process.env.HOSTED_FUNDING_ENABLED;
    process.env.HOSTED_FUNDING_ENABLED = '1';
    try {
      const res = await request(app).post('/billing/funding/setup').set(admin).send({ returnUrl: 'https://app.example.com/admin/billing' });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('brand_stripe_connected');
    } finally {
      if (before === undefined) delete process.env.HOSTED_FUNDING_ENABLED;
      else process.env.HOSTED_FUNDING_ENABLED = before;
    }
  });
});

describe.skipIf(skipIntegration)('pay with Stripe: cap, alerts and cleanup', () => {
  async function seedAdmin(tenantId: string, email: string, extra: Record<string, unknown> = {}) {
    await db(TABLES.Admin).insert({ id: ulid(), tenantId, email, name: 'A', role: 'admin', activatedAt: new Date(), ...extra });
  }

  it('emails the brand’s admins once when Stripe refuses the key, with no key text in it', async () => {
    await seedAdmin(TENANT, 'owner@example.com');
    await seedAdmin(TENANT, 'viewer@example.com', { role: 'viewer' });
    await seedAdmin(TENANT, 'gone@example.com', { revokedAt: new Date() });
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    await seedApproved(TENANT, partner.id);
    await plan(TENANT);
    const f = fakeFor(KEY_A);
    f.fail = credentialError(401);
    f.failOnly = 'transfers.create';
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    expect(sent.map((m) => m.to)).toEqual(['owner@example.com']);
    expect(sent[0]!.subject).toContain('key was refused');
    expect(sent[0]!.text).toContain('/admin/settings#stripe-payouts');
    expect(sent[0]!.text).not.toContain('AAAAAAAA');
  });

  it('holds what would pass the monthly cap, still sends what fits, and tells the admins once', async () => {
    await seedAdmin(TENANT, 'owner@example.com');
    await connectAndConfirm(TENANT, KEY_A);
    const view = await setBrandStripeCap(db, TENANT, 50);
    expect(view).toMatchObject({ monthlyCap: 50, sentThisMonth: 0 });
    const big = await seedPartner(TENANT, 'acct_brand_a');
    const small = await seedPartner(TENANT, 'acct_brand_a');
    const bigCommission = await seedApproved(TENANT, big.id, '40.00');
    await seedApproved(TENANT, small.id, '30.00');

    const run = await plan(TENANT);
    // One of the two fits under 50; the other waits, untouched.
    expect(run.payouts).toHaveLength(1);
    expect(run.heldForCap).toHaveLength(1);
    const heldPartner = run.heldForCap![0]!.partnerId;
    const heldCommission = await db(TABLES.Commission).where({ tenantId: TENANT, partnerId: heldPartner }).first();
    expect(heldCommission).toMatchObject({ status: 'approved', payoutId: null });
    expect(bigCommission).toBeTruthy();

    // A second run the same month holds it again and sends no second email.
    expect((await plan(TENANT)).heldForCap).toHaveLength(1);
    expect(sent.filter((m) => m.subject.includes('monthly cap'))).toHaveLength(1);
    // Saving the cap again doesn't buy another email this month.
    await setBrandStripeCap(db, TENANT, 50);
    expect((await plan(TENANT)).heldForCap).toHaveLength(1);
    expect(sent.filter((m) => m.subject.includes('monthly cap'))).toHaveLength(1);

    // Raising the cap lets it go.
    await setBrandStripeCap(db, TENANT, null);
    const after = await plan(TENANT);
    expect(after.payouts).toMatchObject([{ partnerId: heldPartner, method: 'stripe_connect' }]);
    expect(after.heldForCap).toBeUndefined();
  });

  it('counts a payout Stripe may have seen against the cap, and not one abandoned before it', async () => {
    const conn = await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    await seedApproved(TENANT, partner.id, '40.00');
    const payoutId = (await plan(TENANT)).payouts[0]!.payoutId;
    expect(await brandStripeSentThisMonth(db, conn)).toBe(4000);
    await setBrandStripeSettings(db, { enabled: false }, 'ops@example.com');
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    expect((await payoutOf(payoutId)).metadata.transferState).toBe('canceled');
    expect(await brandStripeSentThisMonth(db, conn)).toBe(0);
  });

  it('sets and clears the cap over the API, and refuses nonsense', async () => {
    await connect(TENANT, KEY_A);
    const set = await request(app).put('/config/brand-stripe/cap').set(admin).send({ monthlyCap: 2500.5 }).expect(200);
    expect(set.body.connection.monthlyCap).toBe(2500.5);
    await request(app).put('/config/brand-stripe/cap').set(admin).send({ monthlyCap: -1 }).expect(400);
    const cleared = await request(app).put('/config/brand-stripe/cap').set(admin).send({ monthlyCap: null }).expect(200);
    expect(cleared.body.connection.monthlyCap).toBeNull();
  });

  it('registers endpoints only after the connection is saved, and a failed save leaves none in Stripe', async () => {
    const f = fakeFor(KEY_A);
    const endpoints = f.stripe.webhookEndpoints.create as ReturnType<typeof vi.fn>;
    await expect(
      db.transaction(async (trx) => {
        await connectBrandStripe(trx, db, TENANT, { key: KEY_A });
        throw new Error('the request failed after the save');
      }),
    ).rejects.toThrow('the request failed');
    expect(endpoints).not.toHaveBeenCalled();
    expect(await getBrandStripeConnection(db, TENANT)).toBeNull();

    // Over the route: saved, then registered. The response was written
    // before that, so the next read is the one that shows them.
    const res = await request(app).put('/config/brand-stripe').set(admin).send({ key: KEY_A }).expect(200);
    expect(endpoints).toHaveBeenCalledTimes(2);
    expect(res.body.connection).toMatchObject({ connected: true, webhookError: null });
    const read = await request(app).get('/config/brand-stripe').set(admin).expect(200);
    expect(read.body.connection).toMatchObject({ connected: true, webhooks: true });
    expect((await getBrandStripeConnection(db, TENANT))!.connectEndpointId).toBeTruthy();
    // Nothing to do a second time.
    await ensureBrandStripeEndpoints(db, TENANT);
    expect(endpoints).toHaveBeenCalledTimes(2);
  });

  it('the daily job registers endpoints a connection never got', async () => {
    await db.transaction((trx) => connectBrandStripe(trx, db, TENANT, { key: KEY_A }));
    expect((await getBrandStripeConnection(db, TENANT))!.accountEndpointId).toBeNull();
    await sweepBrandStripeTransfers();
    expect((await getBrandStripeConnection(db, TENANT))!.accountEndpointId).toBeTruthy();
  });

  it('the daily re-read raises the alarm for a second transfer in a settled payout’s group', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    await seedApproved(TENANT, partner.id);
    const payoutId = (await plan(TENANT)).payouts[0]!.payoutId;
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    const f = fakeFor(KEY_A);
    expect(await sweepBrandStripeTransfers()).toMatchObject({ checked: 1, orphans: 0, changed: 0 });
    // A POST that landed late: same group, a transfer the payout doesn't record.
    f.transfers.push({ ...f.transfers[0]!, id: 'tr_late_duplicate' });
    expect(await sweepBrandStripeTransfers()).toMatchObject({ checked: 1, orphans: 1 });
    expect((await payoutOf(payoutId)).status).toBe('paid');
  });

  it('a cap set after planning still stops the send, and the commission waits for the next run', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    await seedApproved(TENANT, partner.id, '40.00');
    const payoutId = (await plan(TENANT)).payouts[0]!.payoutId;
    await setBrandStripeCap(db, TENANT, 10);
    const pass = await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    expect(pass.canceled).toEqual([{ payoutId, reason: 'over_monthly_cap' }]);
    expect(fakeFor(KEY_A).transfers).toHaveLength(0);
    expect(await db(TABLES.Commission).where({ tenantId: TENANT, partnerId: partner.id }).first()).toMatchObject({ status: 'approved', payoutId: null });
    // The next run holds it instead of planning it again.
    const next = await plan(TENANT);
    expect(next.payouts).toHaveLength(0);
    expect(next.heldForCap).toHaveLength(1);
  });

  it('counts a send in the month it went out, and a payout still waiting whatever month it was planned', async () => {
    const conn = await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    await seedApproved(TENANT, partner.id, '40.00');
    const payoutId = (await plan(TENANT)).payouts[0]!.payoutId;
    // Planned last month, not sent yet: it will go out now, so it counts now.
    await db(TABLES.Payout).where({ id: payoutId }).update({ createdAt: new Date(Date.now() - 40 * 86_400_000) });
    expect(await brandStripeSentThisMonth(db, conn)).toBe(4000);
    expect(await brandStripeSentThisMonth(db, conn, new Date(), { sentOnly: true })).toBe(0);
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    expect((await payoutOf(payoutId)).metadata.sentMonth).toBe(new Date().toISOString().slice(0, 7));
    expect(await brandStripeSentThisMonth(db, conn, new Date(), { sentOnly: true })).toBe(4000);
    // Next month starts from zero.
    const next = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 2));
    expect(await brandStripeSentThisMonth(db, conn, next)).toBe(0);
    // A duplicate an operator had reversed ends failed with no transfer on
    // the row. Its money still left the account this month.
    await db(TABLES.Payout)
      .where({ id: payoutId })
      .update({
        status: 'failed',
        stripeTransferId: null,
        metadata: db.raw(`"metadata" || ?::jsonb`, [JSON.stringify({ transferState: 'canceled', moneySeen: true })]),
      });
    expect(await brandStripeSentThisMonth(db, conn)).toBe(4000);
    await db(TABLES.Payout)
      .where({ id: payoutId })
      .update({ metadata: db.raw(`"metadata" - 'moneySeen'`) });
    expect(await brandStripeSentThisMonth(db, conn)).toBe(0);
  });

  it('the daily re-read stays quiet about a surplus transfer that was reversed in full', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    await seedApproved(TENANT, partner.id);
    await plan(TENANT);
    await executePayoutTransfers(db, { tenantId: TENANT, stripe: instanceStripe().stripe });
    const f = fakeFor(KEY_A);
    const first = f.transfers[0]!;
    f.transfers.push({ ...first, id: 'tr_reversed_surplus', reversed: true, amount_reversed: first.amount });
    expect(await sweepBrandStripeTransfers()).toMatchObject({ checked: 1, orphans: 0 });
  });

  it('leaves the old account’s endpoints alone until the new connection has saved', async () => {
    await connect(TENANT, KEY_A);
    const del = fakeFor(KEY_A).stripe.webhookEndpoints.del as ReturnType<typeof vi.fn>;
    const before = await getBrandStripeConnection(db, TENANT);
    const deferred: Array<() => Promise<void>> = [];
    await expect(
      db.transaction(async (trx) => {
        await connectBrandStripe(trx, db, TENANT, { key: KEY_B }, (fn) => deferred.push(fn));
        throw new Error('the save failed');
      }),
    ).rejects.toThrow('the save failed');
    // Rolled back: account A is still connected and its endpoints still exist.
    expect(del).not.toHaveBeenCalled();
    expect(await getBrandStripeConnection(db, TENANT)).toMatchObject({
      stripeAccountId: before!.stripeAccountId,
      accountEndpointId: before!.accountEndpointId,
    });
    // Saved: only then are they removed.
    deferred.length = 0;
    await db.transaction((trx) => connectBrandStripe(trx, db, TENANT, { key: KEY_B }, (fn) => deferred.push(fn)));
    expect(del).not.toHaveBeenCalled();
    for (const fn of deferred) await fn();
    expect(del).toHaveBeenCalledTimes(2);
  });

  it('the rule the hold listing and the planner share: only an account the brand’s Stripe can pay counts as Stripe', () => {
    const brand = { stripeAccountId: 'acct_brand_a', country: 'US' };
    const partner = (stripe: Record<string, unknown>) => ({ stripeConnectAccountId: 'acct_p', metadata: { stripe: { accountId: 'acct_p', ...stripe } } });
    const via = (p: ReturnType<typeof partner>) => resolvePayoutMethod('auto', partnerOnBrandRail(p, brand));
    expect(via(partner({ sourceAccountId: 'acct_brand_a', country: 'GB' }))).toBe('stripe_connect');
    expect(via(partner({ sourceAccountId: 'acct_brand_a', country: 'IN' }))).toBe('manual');
    expect(via(partner({}))).toBe('manual'); // an account from before the brand connected
    expect(resolvePayoutMethod('auto', partnerOnBrandRail(partner({}), null))).toBe('stripe_connect'); // no brand rail: unchanged
  });
});

// ---- Routes ---------------------------------------------------------------

describe.skipIf(skipIntegration)('pay with Stripe: settings routes', () => {
  it('connects, confirms the balance, reports it, and disconnects, never returning the key', async () => {
    const before = await request(app).get('/config/brand-stripe').set(admin).expect(200);
    expect(before.body).toMatchObject({ offered: true, connection: { connected: false } });
    expect(before.body.permissions.map((p: { name: string }) => p.name)).toContain('Transfers');

    const put = await request(app).put('/config/brand-stripe').set(admin).send({ key: KEY_A }).expect(200);
    expect(put.body.connection).toMatchObject({ connected: true, stripeAccountId: 'acct_brand_a', balanceConfirmed: false });
    expect(put.body.countries).toEqual(['US', 'GB', 'DE', 'CA']);
    expect(JSON.stringify(put.body)).not.toContain(KEY_A);

    const confirmed = await request(app).post('/config/brand-stripe/confirm-balance').set(admin).expect(200);
    expect(confirmed.body.connection.balanceConfirmed).toBe(true);
    const balance = await request(app).get('/config/brand-stripe/balance').set(admin).expect(200);
    expect(balance.body.balance).toEqual([{ currency: 'USD', availableMinor: 12_000, committedMinor: 0 }]);

    const gone = await request(app).delete('/config/brand-stripe').set(admin).expect(200);
    expect(gone.body.connection).toMatchObject({ connected: false, status: 'disconnected' });
  });

  it('answers a bad key with what is wrong, not a server error', async () => {
    const full = await request(app).put('/config/brand-stripe').set(admin).send({ key: 'sk_live_0123456789abcdefghij' });
    expect(full.status).toBe(422);
    expect(full.body.error).toBe('full_key_refused');
    fakeFor(KEY_A).fail = credentialError(401);
    const dead = await request(app).put('/config/brand-stripe').set(admin).send({ key: KEY_A });
    expect(dead.status).toBe(422);
    expect(dead.body.error).toBe('invalid_key');
  });
});

function accountGone(): Error {
  return Object.assign(new Error("The provided key 'rk_test_****aaaa' does not have access to account 'acct_x' (or that account does not exist)."), {
    statusCode: 403, type: 'StripePermissionError', code: 'account_invalid',
  });
}

describe.skipIf(skipIntegration)('pay with Stripe: partner onboarding', () => {
  const links = { returnUrl: 'http://localhost:5673/connect?done=1', refreshUrl: 'http://localhost:5673/connect' };

  async function unlinkedPartner(): Promise<string> {
    const id = ulid();
    await db(TABLES.Partner).insert({ id, tenantId: TENANT, email: `p${id}@example.test`, name: 'P' });
    return id;
  }

  it('asks for a country the brand’s account can pay before creating anything', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const id = await unlinkedPartner();
    const status = await request(app).get(`/partners/${id}/connect/status`).set(admin).expect(200);
    expect(status.body).toMatchObject({ connected: false, accountMode: 'standard', countryRequired: true, countries: ['US', 'GB', 'DE', 'CA'] });

    expect((await request(app).post(`/partners/${id}/connect/start`).set(admin).send(links)).body.error).toBe('country_required');
    const india = await request(app).post(`/partners/${id}/connect/start`).set(admin).send({ ...links, country: 'IN' });
    expect(india.status).toBe(409);
    expect(india.body.error).toBe('country_not_supported');
    expect(fakeFor(KEY_A).accountsCreate).not.toHaveBeenCalled();
  });

  it('creates the account under the brand’s Stripe, not ready until Stripe says so', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const id = await unlinkedPartner();
    const res = await request(app).post(`/partners/${id}/connect/start`).set(admin).send({ ...links, country: 'GB' }).expect(200);
    expect(res.body.url).toContain('stripe');
    const f = fakeFor(KEY_A);
    expect(f.accountsCreate.mock.calls[0]![0]).toMatchObject({ type: 'standard', country: 'GB' });
    const partner = await db(TABLES.Partner).where({ id }).first();
    expect(partner.stripeConnectAccountId).toMatch(/^acct_partner_/);
    expect(partner.metadata.stripe).toMatchObject({
      accountId: partner.stripeConnectAccountId, sourceAccountId: 'acct_brand_a', country: 'GB', payoutsEnabled: false,
    });
  });

  it('replaces an account from before the brand connected, and keeps its id as history', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const legacy = await seedPartner(TENANT, null);
    expect((await request(app).get(`/partners/${legacy.id}/connect/status`).set(admin)).body.connected).toBe(false);
    await request(app).post(`/partners/${legacy.id}/connect/start`).set(admin).send({ ...links, country: 'US' }).expect(200);
    const partner = await db(TABLES.Partner).where({ id: legacy.id }).first();
    expect(partner.stripeConnectAccountId).not.toBe(legacy.accountId);
    expect(partner.metadata.stripe).toMatchObject({ sourceAccountId: 'acct_brand_a', payoutsEnabled: false, retiredAccountIds: [legacy.accountId] });
  });

  it('a partner’s deleted Stripe account is theirs to redo, and never marks the brand’s key refused', async () => {
    // Found against the real sandbox: Stripe answers 403 for an account that
    // is gone. That is about the account, not the key.
    await connectAndConfirm(TENANT, KEY_A);
    const partner = await seedPartner(TENANT, 'acct_brand_a');
    const f = fakeFor(KEY_A);
    f.fail = accountGone();
    f.failOnly = 'accounts.retrieve';

    const status = await request(app).get(`/partners/${partner.id}/connect/status`).set(admin).expect(200);
    expect(status.body).toMatchObject({ connected: false, countryRequired: true });
    await request(app).post(`/partners/${partner.id}/connect/start`).set(admin).send({ ...links, country: 'US' }).expect(200);
    const row = await db(TABLES.Partner).where({ id: partner.id }).first();
    expect(row.stripeConnectAccountId).not.toBe(partner.accountId);
    expect(row.metadata.stripe).toMatchObject({ payoutsEnabled: false, retiredAccountIds: [partner.accountId] });
    // A new idempotency key: the old one would replay the deleted account.
    expect(f.accountsCreate.mock.calls[0]![1].idempotencyKey).toMatch(/:g1$/);
    expect((await getBrandStripeConnection(db, TENANT))!.status).toBe('active');
    expect(sanitizeStripeError(accountGone())).not.toContain('aaaa');
  });

  it('tells the partner payouts are unavailable while the brand’s key is refused', async () => {
    await connectAndConfirm(TENANT, KEY_A);
    const id = await unlinkedPartner();
    fakeFor(KEY_A).fail = credentialError(401);
    const res = await request(app).post(`/partners/${id}/connect/start`).set(admin).send({ ...links, country: 'US' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('stripe_payouts_unavailable');
    expect((await getBrandStripeConnection(db, TENANT))!.status).toBe('invalid');
  });
});
