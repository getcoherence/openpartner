/**
 * Pay with Stripe, sandbox: a hosted brand tries the connection with a
 * TEST-mode restricted key before it trusts it with money
 * (docs/brand-stripe-payouts.md).
 *
 * What a test proves, in order:
 *
 *   1. the key has the permissions the rail needs (the same check a live
 *      key gets);
 *   2. Stripe accepts the two webhook endpoints;
 *   3. a connected account can be onboarded under the brand's account;
 *   4. a transfer to it goes through;
 *   5. Stripe delivers that transfer's event here.
 *
 * Kept apart from the live connection (brand-stripe.ts) on purpose. This
 * module reads and writes BrandStripeSandbox only. It never writes a
 * Payout, a Commission or a Partner, and nothing that plans or sends a
 * payout imports it, so a test key can't pay anyone and a test can't count
 * towards a fee or the monthly cap. The one amount it sends is fixed here,
 * to the one test account it created.
 */

import Stripe from 'stripe';
import type { Knex } from 'knex';
import { ulid } from 'ulid';
import { TABLES, type BrandStripeSandboxRow } from '@openpartner/db';
import {
  BrandStripeError,
  brandStripeOffered,
  brandStripeWebhookUrl,
  isAccountGone,
  isCredentialError,
  sanitizeStripeError,
  verifyKey,
} from './brand-stripe.js';
import { openBound, sealBound } from './crypto.js';
import { toStripeMinor } from './stripe-amounts.js';

/** What one test transfer sends, in the account's default currency. */
const TEST_AMOUNT = 1;

const sealContext = (row: Pick<BrandStripeSandboxRow, 'tenantId' | 'id'>, what: string): string =>
  `brand-stripe-sandbox:${what}:${row.tenantId}:${row.id}`;

type ClientFactory = (key: string) => Stripe;
const defaultFactory: ClientFactory = (key) => new Stripe(key);
let clientFactory: ClientFactory = defaultFactory;

/** Test seam: hand back a fake Stripe for a sandbox key. */
export function __setBrandStripeSandboxClientFactoryForTests(factory: ClientFactory | null): void {
  clientFactory = factory ?? defaultFactory;
}

export function sandboxClient(row: BrandStripeSandboxRow): Stripe {
  let key: string;
  try {
    key = openBound(row.keyEnc, sealContext(row, 'key'));
  } catch {
    throw new BrandStripeError('not_connected', 'The sandbox key can no longer be read. Connect it again.');
  }
  // A sealed value that isn't a test key is never used, whatever wrote it.
  if (!key.startsWith('rk_test_')) throw new BrandStripeError('not_connected', 'The sandbox key is not a test-mode key.');
  return clientFactory(key);
}

export async function getBrandStripeSandbox(db: Knex, tenantId: string): Promise<BrandStripeSandboxRow | null> {
  return ((await db<BrandStripeSandboxRow>(TABLES.BrandStripeSandbox).where({ tenantId }).first()) ?? null) as
    | BrandStripeSandboxRow
    | null;
}

export interface BrandStripeSandboxView {
  connected: boolean;
  keyPreview: string | null;
  stripeAccountId: string | null;
  country: string | null;
  defaultCurrency: string | null;
  /** Both event endpoints are registered on the test account. */
  webhooks: boolean;
  webhookError: string | null;
  /** The test connected account, once the admin has started one. */
  testAccount: { id: string; ready: boolean } | null;
  /** The last test transfer: sent (`id`), or refused (`error`). */
  testTransfer: { id: string | null; amount: number; currency: string | null; at: string | null; error: string | null } | null;
  /** Stripe delivered an event for the last test transfer. */
  transferEventAt: string | null;
  connectedAt: string | null;
}

function viewOf(row: BrandStripeSandboxRow | null): BrandStripeSandboxView {
  if (!row) {
    return {
      connected: false, keyPreview: null, stripeAccountId: null, country: null, defaultCurrency: null, webhooks: false,
      webhookError: null, testAccount: null, testTransfer: null, transferEventAt: null, connectedAt: null,
    };
  }
  return {
    connected: true,
    keyPreview: row.keyPreview,
    stripeAccountId: row.stripeAccountId,
    country: row.country,
    defaultCurrency: row.defaultCurrency,
    webhooks: !!row.accountEndpointId && !!row.connectEndpointId,
    webhookError: row.webhookError,
    testAccount: row.testAccountId ? { id: row.testAccountId, ready: row.testAccountReady } : null,
    testTransfer:
      row.testTransferId || row.testTransferError
        ? {
            id: row.testTransferId,
            amount: TEST_AMOUNT,
            currency: row.defaultCurrency,
            at: row.testTransferAt?.toISOString() ?? null,
            error: row.testTransferError,
          }
        : null,
    transferEventAt: row.transferEventAt?.toISOString() ?? null,
    connectedAt: row.connectedAt.toISOString(),
  };
}

export async function brandStripeSandboxView(db: Knex, tenantId: string): Promise<BrandStripeSandboxView> {
  return viewOf(await getBrandStripeSandbox(db, tenantId));
}

function sandboxWebhookUrl(id: string, kind: 'account' | 'connect'): string | null {
  // The same reachability rule as the live endpoints, on its own path.
  return brandStripeWebhookUrl(id, kind)?.replace('/webhooks/brand-stripe/', '/webhooks/brand-stripe-sandbox/') ?? null;
}

type Endpoints = Pick<
  BrandStripeSandboxRow,
  'accountEndpointId' | 'accountEndpointSecretEnc' | 'connectEndpointId' | 'connectEndpointSecretEnc' | 'webhookError'
>;
const NO_ENDPOINTS: Endpoints = {
  accountEndpointId: null, accountEndpointSecretEnc: null, connectEndpointId: null, connectEndpointSecretEnc: null, webhookError: null,
};

async function deleteEndpoints(client: Stripe, ids: Array<string | null | undefined>): Promise<void> {
  for (const id of ids) {
    // Best effort: a leftover endpoint only delivers events nothing accepts.
    if (id) await client.webhookEndpoints.del(id).catch(() => undefined);
  }
}

async function registerEndpoints(client: Stripe, row: Pick<BrandStripeSandboxRow, 'id' | 'tenantId'>): Promise<Endpoints> {
  const accountUrl = sandboxWebhookUrl(row.id, 'account');
  const connectUrl = sandboxWebhookUrl(row.id, 'connect');
  if (!accountUrl || !connectUrl) {
    return { ...NO_ENDPOINTS, webhookError: 'This deployment has no public https address, so Stripe events are not delivered.' };
  }
  let first: string | null = null;
  try {
    const account = await client.webhookEndpoints.create({
      url: accountUrl,
      enabled_events: ['transfer.created', 'transfer.updated', 'transfer.reversed'],
      description: 'OpenPartner sandbox: test transfers',
    });
    first = account.id;
    const connect = await client.webhookEndpoints.create({
      url: connectUrl,
      enabled_events: ['account.updated'],
      connect: true,
      description: 'OpenPartner sandbox: test account',
    });
    return {
      accountEndpointId: account.id,
      accountEndpointSecretEnc: account.secret ? sealBound(account.secret, sealContext(row, 'account-endpoint')) : null,
      connectEndpointId: connect.id,
      connectEndpointSecretEnc: connect.secret ? sealBound(connect.secret, sealContext(row, 'connect-endpoint')) : null,
      webhookError: null,
    };
  } catch (err) {
    await deleteEndpoints(client, [first]);
    return { ...NO_ENDPOINTS, webhookError: sanitizeStripeError(err) };
  }
}

/** The signing secret for one of the sandbox endpoints, or null. */
export function openSandboxEndpointSecret(row: BrandStripeSandboxRow, kind: 'account' | 'connect'): string | null {
  const sealed = kind === 'account' ? row.accountEndpointSecretEnc : row.connectEndpointSecretEnc;
  if (!sealed) return null;
  try {
    return openBound(sealed, sealContext(row, `${kind}-endpoint`));
  } catch {
    return null;
  }
}

/**
 * Save a test-mode restricted key. A live key is refused here, as a test
 * key is refused on the live connection. A new key for the same Stripe
 * account keeps the endpoints and the test account; another account
 * starts the test over.
 *
 * `db` is the request's tenant transaction. `defer` runs work once it has
 * committed: removing the endpoints of an account being left.
 */
export async function connectBrandStripeSandbox(
  db: Knex.Transaction,
  platformDb: Knex,
  tenantId: string,
  input: { key: string; adminId?: string | null },
  defer: (fn: () => Promise<void>) => void = (fn) => void fn(),
): Promise<BrandStripeSandboxView> {
  if (!(await brandStripeOffered(platformDb))) throw new BrandStripeError('not_offered', 'Pay with Stripe is not available.');
  const key = input.key.trim();
  if (/^sk_/.test(key)) {
    throw new BrandStripeError('full_key_refused', 'That is a full secret key. Create a restricted key with only the permissions listed.');
  }
  if (/^rk_live_/.test(key)) {
    throw new BrandStripeError('live_key_refused', 'That is a live key. The sandbox takes a test-mode key, which starts with rk_test_.');
  }
  if (!/^rk_test_[A-Za-z0-9]{10,}$/.test(key)) {
    throw new BrandStripeError('not_a_restricted_key', 'Enter a Stripe test-mode restricted key. It starts with rk_test_.');
  }
  const existing = (await db<BrandStripeSandboxRow>(TABLES.BrandStripeSandbox).where({ tenantId }).forUpdate().first()) as
    | BrandStripeSandboxRow
    | undefined;
  const account = await verifyKey(clientFactory(key));

  const now = new Date();
  const id = existing?.id ?? ulid();
  const base = {
    keyEnc: sealBound(key, sealContext({ id, tenantId }, 'key')),
    keyPreview: `…${key.slice(-4)}`,
    stripeAccountId: account.id,
    country: account.country,
    defaultCurrency: account.currency,
    updatedAt: now,
  };
  if (!existing) {
    await db(TABLES.BrandStripeSandbox).insert({ id, tenantId, ...base, connectedByAdminId: input.adminId ?? null, connectedAt: now });
  } else if (existing.stripeAccountId === account.id) {
    await db(TABLES.BrandStripeSandbox).where({ id, tenantId }).update(base);
  } else {
    try {
      const old = sandboxClient(existing);
      defer(() => deleteEndpoints(old, [existing.accountEndpointId, existing.connectEndpointId]));
    } catch {
      // An unreadable key can't remove them.
    }
    await db(TABLES.BrandStripeSandbox)
      .where({ id, tenantId })
      .update({
        ...base,
        ...NO_ENDPOINTS,
        testAccountId: null,
        testAccountReady: false,
        testTransferId: null,
        testTransferAt: null,
        testTransferError: null,
        transferEventAt: null,
        accountEventAt: null,
        connectedByAdminId: input.adminId ?? null,
        connectedAt: now,
      });
  }
  return brandStripeSandboxView(db, tenantId);
}

/**
 * Register the sandbox's two webhook endpoints if it has none. Called once
 * a save has COMMITTED, never inside it: an endpoint is something in the
 * brand's Stripe account and must only exist for a row that does.
 */
export async function ensureBrandStripeSandboxEndpoints(platformDb: Knex, tenantId: string): Promise<void> {
  let made: { client: Stripe; endpoints: Endpoints } | null = null;
  try {
    await platformDb.transaction(async (trx) => {
      // The row lock a replace or disconnect also takes, so one of the two
      // sees what the other did.
      const row = (await trx<BrandStripeSandboxRow>(TABLES.BrandStripeSandbox).where({ tenantId }).forUpdate().first()) as
        | BrandStripeSandboxRow
        | undefined;
      if (!row || (row.accountEndpointId && row.connectEndpointId)) return;
      const client = sandboxClient(row);
      const endpoints = await registerEndpoints(client, row);
      made = { client, endpoints };
      await trx(TABLES.BrandStripeSandbox).where({ id: row.id }).update({ ...endpoints, updatedAt: new Date() });
    });
  } catch (err) {
    // Not saved, so nothing may stay in Stripe.
    const m = made as { client: Stripe; endpoints: Endpoints } | null;
    if (m) await deleteEndpoints(m.client, [m.endpoints.accountEndpointId, m.endpoints.connectEndpointId]);
    console.error('[brand-stripe-sandbox] endpoint registration failed', sanitizeStripeError(err));
  }
}

async function requireSandbox(db: Knex, tenantId: string): Promise<BrandStripeSandboxRow> {
  const row = (await db<BrandStripeSandboxRow>(TABLES.BrandStripeSandbox).where({ tenantId }).forUpdate().first()) as
    | BrandStripeSandboxRow
    | undefined;
  if (!row) throw new BrandStripeError('not_connected', 'Connect a test key first.');
  return row;
}

/** Map a Stripe failure to something the route can answer with. */
function refused(err: unknown): never {
  if (err instanceof BrandStripeError) throw err;
  if (isCredentialError(err)) {
    throw new BrandStripeError('invalid_key', 'Stripe refused the test key. Connect it again.', sanitizeStripeError(err));
  }
  const status = (err as { statusCode?: number }).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    throw new BrandStripeError('stripe_refused', sanitizeStripeError(err));
  }
  throw new BrandStripeError('stripe_unreachable', 'Stripe could not be reached. Try again in a moment.');
}

const accountReady = (a: Pick<Stripe.Account, 'details_submitted' | 'payouts_enabled'>): boolean =>
  a.details_submitted === true && a.payouts_enabled === true;

/**
 * Start (or continue) onboarding the one test connected account, and hand
 * back Stripe's onboarding link for the admin. The account is a Standard
 * account of the brand's own, exactly what a partner gets.
 */
export async function startBrandStripeSandboxAccount(
  db: Knex,
  tenantId: string,
  input: { returnUrl: string; refreshUrl: string },
): Promise<{ url: string; expiresAt: number }> {
  const row = await requireSandbox(db, tenantId);
  const client = sandboxClient(row);
  try {
    let accountId = row.testAccountId;
    if (accountId) {
      try {
        await client.accounts.retrieve(accountId);
      } catch (err) {
        if (!isAccountGone(err) && (err as { statusCode?: number }).statusCode !== 404) throw err;
        accountId = null;
      }
    }
    if (!accountId) {
      const account = await client.accounts.create(
        {
          type: 'standard',
          ...(row.country ? { country: row.country } : {}),
          metadata: { openpartner_sandbox: 'true', openpartner_tenant_id: tenantId },
        },
        // If the link below fails the request rolls back and the id is
        // lost: a retry gets the same account back, not a second one. A
        // replaced account moves the key on.
        { idempotencyKey: `brand-stripe-sandbox-account:${row.id}:${row.connectedAt.getTime()}:${row.testAccountId ?? 'first'}` },
      );
      accountId = account.id;
      await db(TABLES.BrandStripeSandbox)
        .where({ id: row.id, tenantId })
        .update({ testAccountId: accountId, testAccountReady: false, accountEventAt: null, updatedAt: new Date() });
    }
    const link = await client.accountLinks.create({
      account: accountId,
      return_url: input.returnUrl,
      refresh_url: input.refreshUrl,
      type: 'account_onboarding',
    });
    return { url: link.url, expiresAt: link.expires_at };
  } catch (err) {
    refused(err);
  }
}

/** Ask Stripe whether the test account can be paid yet. Stripe's answer is
 *  what counts: the event is only a prompt to look. */
export async function refreshBrandStripeSandbox(db: Knex, tenantId: string): Promise<BrandStripeSandboxView> {
  const row = await getBrandStripeSandbox(db, tenantId);
  if (!row?.testAccountId || row.testAccountReady) return viewOf(row);
  try {
    const account = await sandboxClient(row).accounts.retrieve(row.testAccountId);
    if (accountReady(account)) {
      await db(TABLES.BrandStripeSandbox).where({ id: row.id, tenantId }).update({ testAccountReady: true, updatedAt: new Date() });
    }
  } catch (err) {
    if (isAccountGone(err)) {
      await db(TABLES.BrandStripeSandbox)
        .where({ id: row.id, tenantId })
        .update({ testAccountId: null, testAccountReady: false, updatedAt: new Date() });
    }
    // Anything else: show what is stored. This is a status read.
  }
  return brandStripeSandboxView(db, tenantId);
}

/**
 * Send one test transfer to the test account. The amount and the
 * destination are fixed here; the caller supplies neither. A refusal from
 * Stripe (no test funds, an account not ready) is the result of the test,
 * so it is stored and shown, not thrown.
 */
export async function sendBrandStripeSandboxTransfer(db: Knex, tenantId: string): Promise<BrandStripeSandboxView> {
  const row = await requireSandbox(db, tenantId);
  if (!row.testAccountId) throw new BrandStripeError('no_test_account', 'Set up the test partner account first.');
  const client = sandboxClient(row);
  const currency = (row.defaultCurrency ?? 'USD').toLowerCase();
  const now = new Date();
  try {
    const transfer = await client.transfers.create({
      amount: toStripeMinor(TEST_AMOUNT, currency),
      currency,
      destination: row.testAccountId,
      description: 'OpenPartner sandbox test transfer',
      metadata: { openpartner_sandbox: 'true' },
    });
    await db(TABLES.BrandStripeSandbox)
      .where({ id: row.id, tenantId })
      .update({ testTransferId: transfer.id, testTransferAt: now, testTransferError: null, transferEventAt: null, updatedAt: now });
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (isCredentialError(err) || typeof status !== 'number' || status >= 500) refused(err);
    await db(TABLES.BrandStripeSandbox)
      .where({ id: row.id, tenantId })
      .update({ testTransferId: null, testTransferAt: now, testTransferError: sanitizeStripeError(err), transferEventAt: null, updatedAt: now });
  }
  return brandStripeSandboxView(db, tenantId);
}

/**
 * Record a verified delivery from the sandbox endpoints. Only the test
 * transfer and the test account are of interest; anything else on the
 * brand's test account is ignored. `platformDb` is the privileged pool.
 */
export async function noteBrandStripeSandboxEvent(
  platformDb: Knex,
  row: BrandStripeSandboxRow,
  kind: 'account' | 'connect',
  event: Stripe.Event,
): Promise<string> {
  const now = new Date();
  if (kind === 'account' && event.type.startsWith('transfer.')) {
    const id = (event.data.object as { id?: unknown }).id;
    if (typeof id !== 'string' || id !== row.testTransferId) return 'not_the_test_transfer';
    await platformDb(TABLES.BrandStripeSandbox)
      .where({ id: row.id, testTransferId: id })
      .whereNull('transferEventAt')
      .update({ transferEventAt: now, updatedAt: now });
    return 'transfer_event';
  }
  if (kind === 'connect' && event.type === 'account.updated') {
    const accountId = event.account ?? (event.data.object as { id?: string }).id;
    if (typeof accountId !== 'string' || accountId !== row.testAccountId) return 'not_the_test_account';
    // Read back: events don't arrive in order.
    const account = await sandboxClient(row).accounts.retrieve(accountId);
    await platformDb(TABLES.BrandStripeSandbox)
      .where({ id: row.id, testAccountId: accountId })
      .update({ testAccountReady: accountReady(account), accountEventAt: now, updatedAt: now });
    return 'account_event';
  }
  return 'ignored';
}

/**
 * Disconnect the sandbox: remove its endpoints and its test account from
 * the brand's test data where Stripe allows, and delete the row. Nothing
 * else refers to it.
 */
export async function disconnectBrandStripeSandbox(db: Knex.Transaction, tenantId: string): Promise<BrandStripeSandboxView> {
  const row = await requireSandbox(db, tenantId);
  try {
    const client = sandboxClient(row);
    await deleteEndpoints(client, [row.accountEndpointId, row.connectEndpointId]);
    if (row.testAccountId) await client.accounts.del(row.testAccountId).catch(() => undefined);
  } catch {
    // An unreadable key can't tidy up in Stripe; disconnect regardless.
  }
  await db(TABLES.BrandStripeSandbox).where({ id: row.id, tenantId }).del();
  return viewOf(null);
}
