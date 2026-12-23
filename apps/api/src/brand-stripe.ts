/**
 * Pay with Stripe: a hosted brand's own Stripe account pays its partners
 * (docs/brand-stripe-payouts.md).
 *
 * The brand pastes a restricted key for its own Stripe account. Partners
 * onboard as connected accounts of that account, and a Connect payout is a
 * transfer out of the brand's Stripe balance made with that key. OpenPartner
 * plans the payout and tells Stripe to send it; the money is never in an
 * OpenPartner account.
 *
 * Three rules hold everything else up:
 *
 *   1. A payout names who pays it. `Payout.metadata.payer` is frozen with
 *      the intent, and every Stripe call for that payout uses the client
 *      for exactly that account (`stripeForPayout`).
 *   2. There is no falling back. If the brand's key is missing, refused,
 *      unreadable or for another account, the payout is HELD. Using the
 *      platform's client instead would either spend OpenPartner's money or
 *      look for the brand's transfer in the wrong account, find nothing,
 *      and pay again.
 *   3. One Stripe account backs one tenant, and never OpenPartner's own.
 */

import Stripe from 'stripe';
import type { Knex } from 'knex';
import { ulid } from 'ulid';
import {
  TABLES,
  type BrandStripeConnectionRow,
  type AdminRow,
  type PartnerRow,
  type PayoutRow,
  type TenantRow,
  type PlatformSettingRow,
} from '@openpartner/db';
import { openBound, sealBound } from './crypto.js';
import { db as privilegedDb } from './db.js';
import { getMode, stripe as platformStripe } from './stripe.js';
import { tryTenantPayoutLock } from './funding/state.js';
import { resolveBrandName } from './brand-name.js';
import { brandStripeAttentionEmail } from './email-templates.js';
import { getMailer } from './mailer.js';
import { getPortalBaseUrl } from './portal-url.js';
import { fromStripeMinor, toStripeMinor } from './stripe-amounts.js';

// ---------- Ops switch ------------------------------------------------------

export interface BrandStripeSettings {
  /** Whether hosted brands may connect their own Stripe to pay partners. */
  enabled: boolean;
}

const SETTINGS_KEY = 'brandStripePayouts';

export async function getBrandStripeSettings(db: Knex): Promise<BrandStripeSettings> {
  const row = await db<PlatformSettingRow>(TABLES.PlatformSetting).where({ key: SETTINGS_KEY }).first();
  const v = (row?.value ?? {}) as Partial<BrandStripeSettings>;
  return { enabled: v.enabled === true };
}

export async function setBrandStripeSettings(
  db: Knex,
  next: BrandStripeSettings,
  operatorEmail: string,
): Promise<BrandStripeSettings> {
  const value: BrandStripeSettings = { enabled: next.enabled === true };
  await db(TABLES.PlatformSetting)
    .insert({ key: SETTINGS_KEY, value: value as unknown as never, updatedByEmail: operatorEmail, updatedAt: new Date() })
    .onConflict('key')
    .merge({ value: value as unknown as never, updatedByEmail: operatorEmail, updatedAt: new Date() });
  return value;
}

/** Hosted only: on self-host the instance key already is the brand's own
 *  Stripe, and this feature would add nothing. `platformDb` is the
 *  privileged pool (PlatformSetting is a platform table). */
export async function brandStripeOffered(platformDb: Knex = privilegedDb): Promise<boolean> {
  if (getMode() === 'selfhost') return false;
  return (await getBrandStripeSettings(platformDb)).enabled;
}

// ---------- Payer identity --------------------------------------------------

/** Who pays a Connect payout, frozen on the intent. Absent means the
 *  instance's own Stripe key (self-host, and every payout planned before
 *  this existed). */
export interface PayoutPayer {
  kind: 'brand';
  /** The brand's Stripe account. Every call for the payout goes there. */
  accountId: string;
  livemode: boolean;
  connectionId: string;
}

export function payerOf(payout: Pick<PayoutRow, 'metadata'>): PayoutPayer | null {
  const p = (payout.metadata as { payer?: Partial<PayoutPayer> } | null)?.payer;
  if (!p || p.kind !== 'brand') return null;
  if (typeof p.accountId !== 'string' || typeof p.connectionId !== 'string' || typeof p.livemode !== 'boolean') {
    // A payer that can't be read is still a payer: never the platform's.
    return { kind: 'brand', accountId: String(p.accountId ?? ''), livemode: p.livemode === true, connectionId: String(p.connectionId ?? '') };
  }
  return { kind: 'brand', accountId: p.accountId, livemode: p.livemode, connectionId: p.connectionId };
}

/** Why a brand payout can't be acted on right now. Never a reason to use
 *  another client. */
export type PayerHeldReason =
  | 'brand_stripe_disconnected'
  | 'brand_stripe_invalid'
  | 'brand_stripe_account_changed'
  | 'brand_stripe_switched_off'
  | 'brand_stripe_key_unreadable';

export class PayerHeldError extends Error {
  constructor(public readonly reason: PayerHeldReason, public readonly payoutId?: string) {
    super(`payout ${payoutId ?? ''} held: ${reason}`);
    this.name = 'PayerHeldError';
  }
}

// ---------- Clients ---------------------------------------------------------

const sealContext = (conn: Pick<BrandStripeConnectionRow, 'tenantId' | 'id'>, what: string): string =>
  `brand-stripe:${what}:${conn.tenantId}:${conn.id}`;

type ClientFactory = (key: string, conn: BrandStripeConnectionRow) => Stripe;
const defaultFactory: ClientFactory = (key) => new Stripe(key);
let clientFactory: ClientFactory = defaultFactory;
const clients = new Map<string, { version: number; client: Stripe }>();
/** Which connection a client was built for, so a refused call can be
 *  pinned on the right key version from wherever it surfaces. */
const clientOwner = new WeakMap<Stripe, Pick<BrandStripeConnectionRow, 'id' | 'keyVersion' | 'tenantId'>>();

/** Test seam: hand back a fake Stripe for a brand's key. */
export function __setBrandStripeClientFactoryForTests(factory: ClientFactory | null): void {
  clientFactory = factory ?? defaultFactory;
  clients.clear();
}

/** The Stripe client for a connection's key. Cached per key version, so a
 *  rotated key is picked up on the next call. Throws PayerHeldError if the
 *  key can't be opened. */
export function brandStripeClient(conn: BrandStripeConnectionRow): Stripe {
  if (!conn.keyEnc || conn.status === 'disconnected') throw new PayerHeldError('brand_stripe_disconnected');
  const cached = clients.get(conn.id);
  if (cached && cached.version === conn.keyVersion) return cached.client;
  let key: string;
  try {
    key = openBound(conn.keyEnc, sealContext(conn, 'key'));
  } catch {
    throw new PayerHeldError('brand_stripe_key_unreadable');
  }
  const client = clientFactory(key, conn);
  clients.set(conn.id, { version: conn.keyVersion, client });
  clientOwner.set(client, { id: conn.id, keyVersion: conn.keyVersion, tenantId: conn.tenantId });
  return client;
}

export async function getBrandStripeConnection(db: Knex, tenantId: string): Promise<BrandStripeConnectionRow | null> {
  return ((await db<BrandStripeConnectionRow>(TABLES.BrandStripeConnection).where({ tenantId }).first()) ?? null) as
    | BrandStripeConnectionRow
    | null;
}

/** The connection that pays this tenant's new Connect payouts: active, and
 *  the brand has confirmed it holds funds back in Stripe. */
export async function payingBrandStripe(db: Knex, tenantId: string): Promise<BrandStripeConnectionRow | null> {
  const conn = await getBrandStripeConnection(db, tenantId);
  if (!conn || conn.status !== 'active' || !conn.keyEnc || !conn.balanceConfirmedAt) return null;
  return conn;
}

/** The connection partners onboard under: any that still holds a key. An
 *  invalid key can't onboard anyone, but the partner page should say
 *  "Stripe", not flip back to manual, while the brand repairs it. */
export async function onboardingBrandStripe(db: Knex, tenantId: string): Promise<BrandStripeConnectionRow | null> {
  const conn = await getBrandStripeConnection(db, tenantId);
  return conn && conn.status !== 'disconnected' && conn.keyEnc ? conn : null;
}

export function payerFor(conn: BrandStripeConnectionRow): PayoutPayer {
  return { kind: 'brand', accountId: conn.stripeAccountId, livemode: conn.livemode, connectionId: conn.id };
}

export interface ResolvedPayer {
  stripe: Stripe;
  /** Set for a brand payer, so a refused key can be marked on the right
   *  key version. */
  connection: BrandStripeConnectionRow | null;
}

/**
 * The Stripe client for one payout: the account frozen on it, or nothing.
 *
 * `db` must see the connection row: the privileged pool, or a transaction
 * scoped to the payout's tenant. `instance` is what a payout with no payer
 * uses (the instance's own key).
 */
export async function stripeForPayout(
  db: Knex,
  payout: Pick<PayoutRow, 'id' | 'tenantId' | 'metadata'>,
  instance: () => Stripe,
): Promise<ResolvedPayer> {
  const payer = payerOf(payout);
  if (!payer) return { stripe: instance(), connection: null };
  const conn = (await db<BrandStripeConnectionRow>(TABLES.BrandStripeConnection)
    .where({ tenantId: payout.tenantId })
    .first()) as BrandStripeConnectionRow | undefined;
  if (!conn || conn.status === 'disconnected' || !conn.keyEnc) throw new PayerHeldError('brand_stripe_disconnected', payout.id);
  if (conn.stripeAccountId !== payer.accountId || conn.livemode !== payer.livemode) {
    throw new PayerHeldError('brand_stripe_account_changed', payout.id);
  }
  if (conn.status === 'invalid') throw new PayerHeldError('brand_stripe_invalid', payout.id);
  // With the ops switch off nothing NEW is sent. A payout Stripe may
  // already have seen still gets its client: it has to be reconciled.
  if ((payout.metadata as { transferState?: string } | null)?.transferState === 'intent' && !(await brandStripeOffered())) {
    throw new PayerHeldError('brand_stripe_switched_off', payout.id);
  }
  try {
    return { stripe: brandStripeClient(conn), connection: conn };
  } catch (err) {
    if (err instanceof PayerHeldError) throw new PayerHeldError(err.reason, payout.id);
    throw err;
  }
}

// ---------- Errors ----------------------------------------------------------

/** Stripe said the credential itself is the problem: revoked, or missing a
 *  permission. Says nothing about whether an earlier request went through. */
export function isCredentialError(err: unknown): boolean {
  const e = err as { statusCode?: number; type?: string; code?: string };
  // 403 `account_invalid` is about ONE connected account (the partner
  // deleted it or revoked access), not the key. Reading it as a dead key
  // would hold every payout the brand has over one partner's account.
  if (isAccountGone(err)) return false;
  return (
    e?.statusCode === 401 ||
    e?.statusCode === 403 ||
    e?.type === 'StripeAuthenticationError' ||
    e?.type === 'StripePermissionError'
  );
}

/** Stripe says this connected account is not reachable from the paying
 *  account: deleted, or the partner revoked access. */
export function isAccountGone(err: unknown): boolean {
  return (err as { code?: string })?.code === 'account_invalid';
}

/** Text with anything shaped like a Stripe key or signing secret cut out,
 *  including the masked form Stripe echoes back (rk_test_****abcd). */
export function redactStripeSecrets(text: string): string {
  return text.replace(/(sk|rk|pk|whsec)_(live|test)?_?[A-Za-z0-9*]{4,}/g, '$1_…');
}

/**
 * Store what Stripe itself just said about a partner's connected account.
 * It takes no place in event ordering (`eventCreated` is left alone): an
 * event from a brand's account is applied from a fresh read too, so there
 * is no stale payload to out-rank, and a stamp here could shut out the
 * very event that re-enables the account. This is what makes a
 * partner ready when the brand's Stripe isn't delivering events here.
 * `null` means Stripe says the account is gone.
 */
export async function recordAccountRead(
  db: Knex,
  tenantId: string,
  accountId: string,
  account: Pick<Stripe.Account, 'charges_enabled' | 'payouts_enabled' | 'details_submitted' | 'country'> | null,
): Promise<void> {
  const patch = account
    ? {
        chargesEnabled: account.charges_enabled,
        payoutsEnabled: account.payouts_enabled,
        detailsSubmitted: account.details_submitted,
        ...(account.country ? { country: account.country } : {}),
      }
    : { payoutsEnabled: false };
  await db(TABLES.Partner)
    .where({ tenantId, stripeConnectAccountId: accountId })
    .whereRaw(`("metadata"->'stripe'->>'accountId') = ?`, [accountId])
    .update({
      metadata: db.raw(`jsonb_set("metadata", '{stripe}', ("metadata"->'stripe') || ?::jsonb, true)`, [
        JSON.stringify({ ...patch, updatedAt: new Date().toISOString() }),
      ]),
      updatedAt: new Date(),
    });
}

/**
 * The partner as this brand's Stripe rail sees them: with no connected
 * account unless it was onboarded under the brand's Stripe account, in a
 * country that account can pay. One rule for the planner and for what the
 * partner is told. No brand rail: the partner unchanged.
 */
export function partnerOnBrandRail<P extends Pick<PartnerRow, 'stripeConnectAccountId' | 'metadata'>>(
  partner: P,
  brand: Pick<BrandStripeConnectionRow, 'stripeAccountId' | 'country'> | null,
): P {
  if (!brand || !partner.stripeConnectAccountId) return partner;
  const readiness = (partner.metadata as { stripe?: { accountId?: string; sourceAccountId?: string; country?: string } } | null)?.stripe;
  const payable =
    readiness?.accountId === partner.stripeConnectAccountId &&
    readiness.sourceAccountId === brand.stripeAccountId &&
    brandStripeReaches(brand.country, readiness.country);
  return payable ? partner : { ...partner, stripeConnectAccountId: null };
}

/** A Stripe error as something safe to store and show: no key material, no
 *  raw object. */
export function sanitizeStripeError(err: unknown): string {
  const e = err as { message?: unknown; code?: unknown; type?: unknown };
  const raw = typeof e?.message === 'string' ? e.message : String(e?.type ?? 'Stripe error');
  // Stripe echoes the key back masked (rk_test_****abcd); drop that too.
  const cleaned = raw.replace(/(sk|rk|pk|whsec)_(live|test)?_?[A-Za-z0-9*]{4,}/g, '$1_…').replace(/\s+/g, ' ').trim();
  const code = typeof e?.code === 'string' ? ` (${e.code})` : '';
  return `${cleaned}${code}`.slice(0, 300);
}

/**
 * Stripe refused the brand's key. The connection goes `invalid`: nothing
 * new is planned on it and open payouts are held where they are, until a
 * working key for the same account is saved.
 *
 * Guarded on the key version the caller actually used, so a worker that
 * was holding the old key can't fail a key rotated in since.
 */
export async function markBrandStripeInvalid(
  platformDb: Knex,
  conn: Pick<BrandStripeConnectionRow, 'id' | 'keyVersion' | 'tenantId'>,
  err: unknown,
): Promise<boolean> {
  const updated = await platformDb<BrandStripeConnectionRow>(TABLES.BrandStripeConnection)
    .where({ id: conn.id, keyVersion: conn.keyVersion, status: 'active' })
    .update({ status: 'invalid', lastError: sanitizeStripeError(err), lastErrorAt: new Date(), updatedAt: new Date() });
  if (updated > 0) {
    console.error(`[brand-stripe] ALERT: Stripe refused the key for tenant ${conn.tenantId} (connection ${conn.id}); payouts held until it is replaced`);
    // Once per refusal: only the pass that flipped the status gets here.
    await alertBrandStripeAdmins(platformDb, conn.tenantId, 'key_refused', sanitizeStripeError(err));
  }
  return updated > 0;
}

/** Email the brand's active full admins. A mail failure is logged and
 *  never undoes what the caller did. */
async function alertBrandStripeAdmins(
  db: Knex,
  tenantId: string,
  kind: 'key_refused' | 'cap_reached',
  detail: string | null,
): Promise<void> {
  try {
    const tenant = (await db<TenantRow>(TABLES.Tenant).where({ id: tenantId }).first()) as TenantRow | undefined;
    const admins = (await db<AdminRow>(TABLES.Admin)
      .where({ tenantId, role: 'admin' })
      .whereNotNull('activatedAt')
      .whereNull('revokedAt')
      .select('id', 'email')) as Array<Pick<AdminRow, 'id' | 'email'>>;
    if (admins.length === 0) return;
    const tmpl = brandStripeAttentionEmail({
      brandName: await resolveBrandName(db, tenantId),
      kind,
      detail,
      settingsUrl: `${getPortalBaseUrl(tenant ? { slug: tenant.slug, customDomain: tenant.customDomain } : null)}/admin/settings#stripe-payouts`,
    });
    for (const admin of admins) {
      try {
        await getMailer().send(
          { db, tenantId },
          { to: admin.email, subject: tmpl.subject, text: tmpl.text, html: tmpl.html, tag: 'brand_stripe', metadata: { purpose: 'brand_stripe', kind, adminId: admin.id } },
        );
      } catch (err) {
        console.error('[brand-stripe] admin alert failed', { tenantId, adminId: admin.id, err: err instanceof Error ? err.message : String(err) });
      }
    }
  } catch (err) {
    console.error('[brand-stripe] admin alert failed', { tenantId, err: err instanceof Error ? err.message : String(err) });
  }
}

// ---------- Monthly cap -----------------------------------------------------
//
// A guard against our own mistakes, not against an attacker
// (docs/brand-stripe-payouts.md, Security). In the account's default
// currency only: a cap can't be compared across currencies without a rate,
// and that is the currency nearly all of a brand's payouts are in.

function monthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** One writer at a time per tenant for the cap check and the claim that
 *  follows it, and for anything that adds or removes webhook endpoints. */
export async function lockBrandStripe(trx: Knex.Transaction, tenantId: string, what: 'cap' | 'endpoints'): Promise<void> {
  await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`brand-stripe-${what}:${tenantId}`]);
}

/**
 * What counts against this calendar month (UTC), in the account's default
 * currency and Stripe's integer form:
 *
 *  - every payout whose first send was this month (`sentMonth`, stamped
 *    when the executor claims it) and that Stripe may have seen. One
 *    abandoned before Stripe saw it doesn't count; one sent and later
 *    reversed does, including a duplicate an operator had reversed;
 *  - unless `sentOnly`, every payout planned and not yet sent, whatever
 *    month it was planned in: it will be sent now.
 */
export async function brandStripeSentThisMonth(
  db: Knex,
  conn: Pick<BrandStripeConnectionRow, 'tenantId' | 'stripeAccountId' | 'defaultCurrency'>,
  now: Date = new Date(),
  opts: { sentOnly?: boolean } = {},
): Promise<number> {
  if (!conn.defaultCurrency) return 0;
  const month = monthKey(now);
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const sent = `(
    ("metadata"->>'sentMonth' = ? or ("metadata"->>'sentMonth' is null and "createdAt" >= ? and "createdAt" < ?))
    and coalesce("metadata"->>'transferState', '') <> 'intent'
    and ("status" <> 'failed' or "stripeTransferId" is not null
      or ("metadata"->>'transferState') in ('posted','reconcile_required','duplicate_review')
      or ("metadata"->>'moneySeen') = 'true')
  )`;
  const waiting = `(("metadata"->>'transferState') = 'intent' and "status" <> 'failed')`;
  const [row] = (await db(TABLES.Payout)
    .where({ tenantId: conn.tenantId })
    .whereRaw(`("metadata"->'payer'->>'accountId') = ?`, [conn.stripeAccountId])
    .whereRaw(`upper("currency") = ?`, [conn.defaultCurrency.toUpperCase()])
    .whereRaw(opts.sentOnly ? sent : `(${sent} or ${waiting})`, [month, from, to])
    .select(db.raw(`coalesce(sum(("metadata"->>'amountMinor')::bigint), 0) as total`))) as unknown as Array<{ total: string }>;
  return Number(row?.total ?? 0);
}

/**
 * The executor's check, immediately before a payout's first send. The
 * planner already held what didn't fit, but a cap can be set or lowered
 * after planning, and a payout planned last month is sent this month.
 * Call inside a transaction that holds `lockBrandStripe(trx, …, 'cap')`
 * and claims the payout before it ends. True means: don't send.
 */
export async function brandStripeOverCap(trx: Knex.Transaction, payout: PayoutRow, now: Date = new Date()): Promise<boolean> {
  const payer = payerOf(payout);
  if (!payer || payer.kind !== 'brand') return false;
  const conn = await getBrandStripeConnection(trx, payout.tenantId);
  if (!conn || conn.stripeAccountId !== payer.accountId) return false;
  if (conn.monthlyCapMinor == null || !conn.defaultCurrency) return false;
  if (payout.currency.toUpperCase() !== conn.defaultCurrency.toUpperCase()) return false;
  const amount = Number((payout.metadata as { amountMinor?: unknown } | null)?.amountMinor);
  if (!Number.isFinite(amount)) return false;
  const sent = await brandStripeSentThisMonth(trx, conn, now, { sentOnly: true });
  return sent + amount > Number(conn.monthlyCapMinor);
}

/** The month a payout's first send belongs to. */
export function brandStripeSentMonth(now: Date): string {
  return monthKey(now);
}

/** How much of the cap is left this month, or null when there is no cap. */
export async function brandStripeCapLeft(
  db: Knex,
  conn: BrandStripeConnectionRow,
  now: Date = new Date(),
): Promise<{ currency: string; leftMinor: number } | null> {
  if (conn.monthlyCapMinor == null || !conn.defaultCurrency) return null;
  const left = Number(conn.monthlyCapMinor) - (await brandStripeSentThisMonth(db, conn, now));
  return { currency: conn.defaultCurrency.toUpperCase(), leftMinor: Math.max(0, left) };
}

/** Set or clear the cap. `cap` is in major units of the default currency. */
export async function setBrandStripeCap(db: Knex, tenantId: string, cap: number | null): Promise<BrandStripeView> {
  const conn = await onboardingBrandStripe(db, tenantId);
  if (!conn) throw new BrandStripeError('not_connected', 'Connect a Stripe key first.');
  const minor = cap === null ? null : toStripeMinor(cap, conn.defaultCurrency);
  if (minor !== null && minor <= 0) throw new BrandStripeError('invalid_cap', 'Enter an amount above zero, or leave it empty for no cap.');
  await db(TABLES.BrandStripeConnection)
    .where({ id: conn.id, tenantId })
    // capNotifiedFor stays: one email a calendar month, however often the
    // cap is saved.
    .update({ monthlyCapMinor: minor, updatedAt: new Date() });
  return brandStripeView(db, tenantId);
}

/** The planner held payouts back for the cap. Marks the month in the
 *  planner's own transaction and returns the cap to mail about, or null
 *  when the admins have already heard this month. The caller sends it with
 *  `sendBrandStripeCapNotice` once that transaction has committed, so a
 *  run that rolls back neither mails nor uses up the month's one email. */
export async function noteBrandStripeCapReached(db: Knex, conn: BrandStripeConnectionRow, now: Date = new Date()): Promise<string | null> {
  const month = monthKey(now);
  const first = await db(TABLES.BrandStripeConnection)
    .where({ id: conn.id, tenantId: conn.tenantId })
    .where((qb) => {
      void qb.whereNull('capNotifiedFor').orWhereNot({ capNotifiedFor: month });
    })
    .update({ capNotifiedFor: month });
  if (first === 0) return null;
  return `${fromStripeMinor(Number(conn.monthlyCapMinor), conn.defaultCurrency).toFixed(2)} ${conn.defaultCurrency ?? ''}`.trim();
}

export async function sendBrandStripeCapNotice(tenantId: string, cap: string, platformDb: Knex = privilegedDb): Promise<void> {
  try {
    await alertBrandStripeAdmins(platformDb, tenantId, 'cap_reached', cap);
  } catch (err) {
    console.error('[brand-stripe] cap notice failed', err);
  }
}

/** Call from any catch around a Stripe call on the payout rail. If the
 *  client is a brand's and Stripe refused the credential, the connection
 *  goes invalid. A no-op for the instance's own client and other errors. */
export async function noteStripeFailure(stripe: Stripe, err: unknown, platformDb: Knex = privilegedDb): Promise<void> {
  if (!isCredentialError(err)) return;
  const owner = clientOwner.get(stripe);
  if (!owner) return;
  try {
    await markBrandStripeInvalid(platformDb, owner, err);
  } catch (markErr) {
    console.error('[brand-stripe] could not mark connection invalid', markErr);
  }
}

// ---------- Connect / rotate / disconnect -----------------------------------

export type BrandStripeErrorCode =
  | 'not_offered'
  | 'invalid_cap'
  | 'full_key_refused'
  | 'not_a_restricted_key'
  | 'test_key_refused'
  | 'live_key_refused'
  | 'no_test_account'
  | 'stripe_refused'
  | 'invalid_key'
  | 'missing_permission'
  | 'platform_account_refused'
  | 'account_in_use'
  | 'different_account'
  | 'funding_active'
  | 'open_payouts'
  | 'busy'
  | 'not_connected'
  | 'stripe_unreachable';

export class BrandStripeError extends Error {
  constructor(public readonly code: BrandStripeErrorCode, message: string, public readonly detail?: string) {
    super(message);
    this.name = 'BrandStripeError';
  }
}

export const BRAND_STRIPE_PERMISSIONS = [
  { name: 'Accounts', level: 'Write' },
  { name: 'Account Links', level: 'Write' },
  { name: 'Transfers', level: 'Write' },
  { name: 'Webhook Endpoints, Event Destinations', level: 'Write' },
  { name: 'Balance', level: 'Read' },
] as const;

const ACCOUNT_EVENTS: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = [
  'transfer.created',
  'transfer.updated',
  'transfer.reversed',
];
const CONNECT_EVENTS: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = ['account.updated'];

/** Where Stripe delivers this connection's events. Null when Stripe
 *  couldn't reach it (not https, or a local or test host). */
export function brandStripeWebhookUrl(connectionId: string, kind: 'account' | 'connect'): string | null {
  const base = (process.env.PORTAL_URL ?? '').replace(/\/$/, '');
  let url: URL;
  try {
    url = new URL(`${base}/api/webhooks/brand-stripe/${connectionId}/${kind}`);
  } catch {
    return null;
  }
  const host = url.hostname;
  if (url.protocol !== 'https:') return null;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.test') || host.endsWith('.local')) return null;
  if (/^(127\.|10\.|192\.168\.|0\.)/.test(host) || host === '[::1]') return null;
  return url.toString();
}

export interface BrandStripeView {
  connected: boolean;
  status: 'active' | 'invalid' | 'disconnected' | null;
  keyPreview: string | null;
  stripeAccountId: string | null;
  country: string | null;
  defaultCurrency: string | null;
  livemode: boolean | null;
  /** Both event endpoints are registered. False on a deployment Stripe
   *  can't reach: reversals are then only seen by the daily check. */
  webhooks: boolean;
  webhookError: string | null;
  /** The admin confirmed funds are held back in Stripe. Payouts go out
   *  only after this. */
  balanceConfirmed: boolean;
  /** Payouts on this account that are not finished. Blocks disconnect and
   *  a switch to another account. */
  openPayouts: number;
  /** The monthly cap and what counts against it so far this month, in
   *  major units of `defaultCurrency`. Null cap: none set. */
  monthlyCap: number | null;
  sentThisMonth: number;
  lastError: string | null;
  connectedAt: string | null;
  verifiedAt: string | null;
  disconnectedAt: string | null;
}

/** Connect payouts on this tenant that still need Stripe: an open intent,
 *  or one parked for a human. */
export async function openBrandPayouts(db: Knex, tenantId: string): Promise<number> {
  const [row] = (await db(TABLES.Payout)
    .where({ tenantId })
    .whereRaw(`("metadata"->'payer'->>'kind') = 'brand'`)
    .whereRaw(`("metadata"->>'transferState') in ('intent','posted','reconcile_required','duplicate_review')`)
    .count<Array<{ count: string }>>({ count: '*' })) as Array<{ count: string }>;
  return Number(row?.count ?? 0);
}

export async function brandStripeView(db: Knex, tenantId: string): Promise<BrandStripeView> {
  const conn = await getBrandStripeConnection(db, tenantId);
  if (!conn) {
    return {
      connected: false, status: null, keyPreview: null, stripeAccountId: null, country: null, defaultCurrency: null,
      livemode: null, webhooks: false, webhookError: null, balanceConfirmed: false, openPayouts: 0, monthlyCap: null, sentThisMonth: 0, lastError: null,
      connectedAt: null, verifiedAt: null, disconnectedAt: null,
    };
  }
  const live = conn.status !== 'disconnected';
  return {
    connected: live,
    status: conn.status,
    keyPreview: live ? conn.keyPreview : null,
    stripeAccountId: conn.stripeAccountId,
    country: conn.country,
    defaultCurrency: conn.defaultCurrency,
    livemode: conn.livemode,
    webhooks: live && !!conn.accountEndpointId && !!conn.connectEndpointId,
    webhookError: live ? conn.webhookError : null,
    balanceConfirmed: live && !!conn.balanceConfirmedAt,
    openPayouts: await openBrandPayouts(db, tenantId),
    monthlyCap: live && conn.monthlyCapMinor != null ? fromStripeMinor(Number(conn.monthlyCapMinor), conn.defaultCurrency) : null,
    sentThisMonth: live ? fromStripeMinor(await brandStripeSentThisMonth(db, conn), conn.defaultCurrency) : 0,
    lastError: conn.status === 'invalid' ? conn.lastError : null,
    connectedAt: conn.connectedAt.toISOString(),
    verifiedAt: conn.verifiedAt?.toISOString() ?? null,
    disconnectedAt: conn.disconnectedAt?.toISOString() ?? null,
  };
}

type PlatformAccountLookup = () => Promise<string | null>;
/** The install's own Stripe account id; null only when the install has no
 *  Stripe key at all. */
const defaultPlatformLookup: PlatformAccountLookup = async () =>
  platformStripe ? (await platformStripe.accounts.retrieveCurrent()).id : null;
let platformLookup = defaultPlatformLookup;
let platformAccountId: Promise<string | null> | null = null;

/**
 * Refuse a key for the install's own Stripe account. Fails CLOSED: when
 * the install has a Stripe key and its account can't be read right now,
 * nothing is connected, because a key for that account would then make
 * "brand" payouts out of OpenPartner's own balance.
 */
async function assertNotPlatformAccount(accountId: string): Promise<void> {
  let own: string | null;
  try {
    platformAccountId ??= platformLookup();
    own = await platformAccountId;
  } catch {
    platformAccountId = null;
    throw new BrandStripeError('stripe_unreachable', 'Stripe could not be reached. Try again in a moment.');
  }
  if (own && own === accountId) {
    throw new BrandStripeError('platform_account_refused', 'That key belongs to OpenPartner’s own Stripe account.');
  }
}

/** Test seam: forget the cached platform account id. */
export function __resetBrandStripeForTests(): void {
  platformAccountId = null;
  clients.clear();
}

/** Test seam: how the install's own Stripe account id is read. */
export function __setPlatformAccountLookupForTests(lookup: PlatformAccountLookup | null): void {
  platformLookup = lookup ?? defaultPlatformLookup;
  platformAccountId = null;
}

/** The hosted funded rail and this one must never both hold a tenant's
 *  commissions. Anything of the funded rail still in motion blocks a
 *  connection (docs/brand-stripe-payouts.md §5). */
async function fundingInMotion(db: Knex, tenantId: string): Promise<boolean> {
  const auth = await db(TABLES.HostedFundingAuthorization).where({ tenantId }).whereNull('revokedAt').first('id');
  if (auth) return true;
  // States from the hosted-funding migration. `transferred` is a finished
  // payout and `settled_with_residual` a closed batch (its own open-batch
  // index treats it so): history, which must not block a brand forever.
  const allocation = await db(TABLES.HostedFundingAllocation)
    .where({ tenantId })
    .whereIn('state', ['reserved', 'transfer_pending', 'recovery_required'])
    .first('id');
  if (allocation) return true;
  const batch = await db(TABLES.HostedFundingBatch)
    .where({ tenantId })
    .whereNotIn('status', ['settled', 'settled_with_residual', 'released'])
    .first('id');
  if (batch) return true;
  // A closed batch can still hold collected money nobody has refunded or
  // credited. Until that is decided its commissions stay with funding.
  const residual = await db(TABLES.HostedFundingBatch)
    .where({ tenantId, status: 'settled_with_residual' })
    .whereNull('residualDisposition')
    .first('id');
  if (residual) return true;
  const transfer = await db(TABLES.HostedFundingTransfer)
    .where({ tenantId })
    .whereIn('state', ['pending', 'posted', 'reconcile_required'])
    .first('id');
  return !!transfer;
}

/**
 * Recovery work that still needs this account's key: a request not yet
 * applied, or one applied whose follow-up look at Stripe (for a transfer
 * that lands late) hasn't finished. Without the key that look can't
 * happen, and a late transfer would pay commissions already released.
 */
async function recoveryOutstanding(db: Knex, tenantId: string): Promise<boolean> {
  const row = await db(TABLES.OperatorRecoveryRequest)
    .where({ tenantId, rail: 'direct_connect' })
    .where((qb) => {
      void qb.where({ status: 'pending' }).orWhereNotNull('recheckDueAt');
    })
    .first('id');
  return !!row;
}

/** Exported for the sandbox (brand-stripe-sandbox.ts), which holds a test
 *  key to the same permissions. */
export async function verifyKey(client: Stripe): Promise<{ id: string; country: string | null; currency: string | null }> {
  let account: Stripe.Account;
  try {
    account = await client.accounts.retrieveCurrent();
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 401) throw new BrandStripeError('invalid_key', 'Stripe did not accept this key. Check it was copied in full and has not been deleted.');
    if (status === 403) {
      throw new BrandStripeError('missing_permission', 'This key is missing a permission.', 'Accounts');
    }
    throw new BrandStripeError('stripe_unreachable', 'Stripe could not be reached. Try again in a moment.');
  }
  // Every call the rail makes later, tried now, so a missing permission
  // shows up here and not on payout day or when a partner tries to onboard.
  const checks: Array<[string, () => Promise<unknown>]> = [
    ['Balance', () => client.balance.retrieve()],
    ['Accounts', () => client.accounts.list({ limit: 1 })],
    ['Transfers', () => client.transfers.list({ limit: 1 })],
    ['Webhook Endpoints, Event Destinations', () => client.webhookEndpoints.list({ limit: 1 })],
  ];
  for (const [name, call] of checks) {
    try {
      await call();
    } catch (err) {
      if (isCredentialError(err)) throw new BrandStripeError('missing_permission', 'This key is missing a permission.', name);
      throw new BrandStripeError('stripe_unreachable', 'Stripe could not be reached. Try again in a moment.');
    }
  }
  return { id: account.id, country: account.country ?? null, currency: account.default_currency?.toUpperCase() ?? null };
}

async function registerEndpoints(
  client: Stripe,
  conn: Pick<BrandStripeConnectionRow, 'id' | 'tenantId'>,
): Promise<Partial<BrandStripeConnectionRow>> {
  const accountUrl = brandStripeWebhookUrl(conn.id, 'account');
  const connectUrl = brandStripeWebhookUrl(conn.id, 'connect');
  if (!accountUrl || !connectUrl) {
    return { webhookError: 'This deployment has no public https address, so Stripe events are not delivered.' };
  }
  let created: string | null = null;
  try {
    const account = await client.webhookEndpoints.create({
      url: accountUrl,
      enabled_events: ACCOUNT_EVENTS,
      description: 'OpenPartner: partner payouts',
    });
    created = account.id;
    const connect = await client.webhookEndpoints.create({
      url: connectUrl,
      enabled_events: CONNECT_EVENTS,
      connect: true,
      description: 'OpenPartner: partner accounts',
    });
    return {
      accountEndpointId: account.id,
      accountEndpointSecretEnc: account.secret ? sealBound(account.secret, sealContext(conn, 'account-endpoint')) : null,
      connectEndpointId: connect.id,
      connectEndpointSecretEnc: connect.secret ? sealBound(connect.secret, sealContext(conn, 'connect-endpoint')) : null,
      webhookError: null,
    };
  } catch (err) {
    // Never leave the first endpoint behind with nothing recording it.
    if (created) await client.webhookEndpoints.del(created).catch(() => undefined);
    return { webhookError: sanitizeStripeError(err) };
  }
}

/** Remove endpoints registered for a write that then failed. */
async function discardEndpoints(client: Stripe, endpoints: Partial<BrandStripeConnectionRow>): Promise<void> {
  for (const id of [endpoints.accountEndpointId, endpoints.connectEndpointId]) {
    if (id) await client.webhookEndpoints.del(id).catch(() => undefined);
  }
}

async function removeEndpoints(client: Stripe, conn: BrandStripeConnectionRow): Promise<void> {
  for (const id of [conn.accountEndpointId, conn.connectEndpointId]) {
    if (!id) continue;
    try {
      await client.webhookEndpoints.del(id);
    } catch {
      // Best effort: the key may already be dead, and a leftover endpoint
      // only delivers events nothing accepts.
    }
  }
}

/** The signing secret for one of a connection's endpoints, or null. */
export function openEndpointSecret(conn: BrandStripeConnectionRow, kind: 'account' | 'connect'): string | null {
  const sealed = kind === 'account' ? conn.accountEndpointSecretEnc : conn.connectEndpointSecretEnc;
  if (!sealed) return null;
  try {
    return openBound(sealed, sealContext(conn, `${kind}-endpoint`));
  } catch {
    return null;
  }
}

/**
 * Save a restricted key: a first connection, a new key for the same
 * account, or (only with nothing in flight) another account.
 *
 * `db` is the request's tenant transaction; `platformDb` the privileged
 * pool. Takes the tenant's payout lock, the one planning and funding
 * reservation take, so a run can't plan against a connection that is
 * changing under it.
 */
export async function connectBrandStripe(
  db: Knex.Transaction,
  platformDb: Knex,
  tenantId: string,
  input: { key: string; adminId?: string | null },
  /** Runs work once the caller's transaction has COMMITTED. Removing the
   *  endpoints of an account being left is such work: done inside the
   *  save, a save that failed would keep the old connection with its
   *  endpoints already gone from Stripe. */
  defer: (fn: () => Promise<void>) => void = (fn) => void fn(),
): Promise<BrandStripeView> {
  // With the switch off nothing new is connected, but a brand already
  // connected can still replace a refused key for the SAME account:
  // payouts Stripe may have seen have to be reconciled either way.
  const offered = await brandStripeOffered(platformDb);
  const current = offered ? null : await onboardingBrandStripe(db, tenantId);
  if (!offered && !current) throw new BrandStripeError('not_offered', 'Pay with Stripe is not available.');
  const key = input.key.trim();
  if (/^sk_/.test(key)) {
    throw new BrandStripeError('full_key_refused', 'That is a full secret key. Create a restricted key with only the permissions listed.');
  }
  if (!/^rk_(live|test)_[A-Za-z0-9]{10,}$/.test(key)) {
    throw new BrandStripeError('not_a_restricted_key', 'Enter a Stripe restricted key. It starts with rk_live_.');
  }
  const livemode = key.startsWith('rk_live_');
  if (!livemode && process.env.NODE_ENV === 'production') {
    throw new BrandStripeError('test_key_refused', 'That is a test-mode key. Create the key in live mode, or use the Sandbox for a test key.');
  }
  if (!(await tryTenantPayoutLock(db, tenantId))) {
    throw new BrandStripeError('busy', 'A payout run is in progress. Try again in a moment.');
  }
  if (await fundingInMotion(db, tenantId)) {
    throw new BrandStripeError('funding_active', 'This brand has hosted payout funding set up or in progress. It has to finish and be switched off first.');
  }

  // After the lock, so endpoints a registration is saving right now are
  // on the row this reads.
  await lockBrandStripe(db, tenantId, 'endpoints');
  const existing = await getBrandStripeConnection(db, tenantId);
  const id = existing?.id ?? ulid();
  const probe = { id, tenantId } as BrandStripeConnectionRow;
  const client = clientFactory(key, { ...(existing ?? probe), livemode } as BrandStripeConnectionRow);
  const account = await verifyKey(client);

  await assertNotPlatformAccount(account.id);
  const taken = await platformDb<BrandStripeConnectionRow>(TABLES.BrandStripeConnection)
    .where({ stripeAccountId: account.id, livemode })
    .whereNot({ status: 'disconnected' })
    .whereNot({ tenantId })
    .first('id');
  if (taken) throw new BrandStripeError('account_in_use', 'That Stripe account is already connected to another brand.');

  const sameAccount = !!existing && existing.stripeAccountId === account.id && existing.livemode === livemode;
  if (!offered && !sameAccount) throw new BrandStripeError('not_offered', 'Pay with Stripe is not available.');
  if (
    existing &&
    !sameAccount &&
    ((await openBrandPayouts(db, tenantId)) > 0 || (await recoveryOutstanding(db, tenantId)))
  ) {
    throw new BrandStripeError(
      'different_account',
      'Payouts sent from the current Stripe account are still in progress. Enter a new key for the same account, or wait until they finish.',
    );
  }

  const now = new Date();
  const base = {
    keyEnc: sealBound(key, sealContext(probe, 'key')),
    keyPreview: `…${key.slice(-4)}`,
    stripeAccountId: account.id,
    country: account.country,
    defaultCurrency: account.currency,
    livemode,
    status: 'active' as const,
    lastError: null,
    lastErrorAt: null,
    verifiedAt: now,
    disconnectedAt: null,
    updatedAt: now,
  };

  if (!existing) {
    // No endpoints yet: they are registered once this row has committed
    // (ensureBrandStripeEndpoints), so a save that fails leaves nothing
    // behind in the brand's Stripe account.
    await db(TABLES.BrandStripeConnection).insert({
      id, tenantId, ...base, keyVersion: 1, connectedByAdminId: input.adminId ?? null, connectedAt: now,
    });
  } else {
    // The same account keeps its endpoints (their secrets stay valid) and
    // its balance confirmation. Another account starts over.
    const keepEndpoints = sameAccount && !!existing.accountEndpointId && !!existing.connectEndpointId;
    if (!keepEndpoints && existing.keyEnc && (existing.accountEndpointId || existing.connectEndpointId)) {
      // Endpoints on the account being left, with the key that still
      // opens it, once this save has committed.
      try {
        const oldClient = brandStripeClient(existing);
        defer(async () => {
          try {
            await removeEndpoints(oldClient, existing);
          } catch {
            // A refused key can't remove them.
          }
        });
      } catch {
        // An unreadable key can't remove them.
      }
    }
    await db(TABLES.BrandStripeConnection)
      .where({ id: existing.id, tenantId })
      .update({
        ...base,
        ...(keepEndpoints
          ? {}
          : { accountEndpointId: null, accountEndpointSecretEnc: null, connectEndpointId: null, connectEndpointSecretEnc: null, webhookError: null }),
        keyVersion: existing.keyVersion + 1,
        ...(sameAccount && existing.status !== 'disconnected' ? {} : { balanceConfirmedAt: null, connectedAt: now, connectedByAdminId: input.adminId ?? null }),
      });
  }
  clients.delete(id);
  return brandStripeView(db, tenantId);
}

/**
 * Register the connection's two webhook endpoints if it has none. Called
 * once a save has COMMITTED and by the daily job, never inside the save:
 * an endpoint is something in the brand's Stripe account, and it must only
 * exist for a connection that does. `platformDb` is the privileged pool;
 * each write is its own statement, so nothing here can roll back after
 * Stripe has been told.
 */
export async function ensureBrandStripeEndpoints(platformDb: Knex, tenantId: string): Promise<void> {
  const peek = await getBrandStripeConnection(platformDb, tenantId);
  if (!peek || peek.status !== 'active' || !peek.keyEnc) return;
  if (peek.accountEndpointId && peek.connectEndpointId) return;
  let created: { client: Stripe; endpoints: Partial<BrandStripeConnectionRow> } | null = null;
  try {
    // Under the lock a replace or disconnect takes before it reads the
    // row: either it sees the endpoints saved here and removes them, or
    // this waits for it and reads what it left. The two Stripe calls are
    // inside the transaction for that reason; it writes one row.
    await platformDb.transaction(async (trx) => {
      await lockBrandStripe(trx, tenantId, 'endpoints');
      const conn = await getBrandStripeConnection(trx, tenantId);
      if (!conn || conn.status !== 'active' || !conn.keyEnc) return;
      if (conn.accountEndpointId && conn.connectEndpointId) return;
      const client = brandStripeClient(conn);
      const endpoints = await registerEndpoints(client, conn);
      created = { client, endpoints };
      const saved = await trx(TABLES.BrandStripeConnection)
        .where({ id: conn.id, keyVersion: conn.keyVersion, status: 'active' })
        .update({ ...endpoints, updatedAt: new Date() });
      if (saved === 0) throw new Error('connection changed');
    });
  } catch (err) {
    // Not saved, so nothing may stay in Stripe.
    const made = created as { client: Stripe; endpoints: Partial<BrandStripeConnectionRow> } | null;
    if (made) await discardEndpoints(made.client, made.endpoints);
    else console.error('[brand-stripe] endpoint registration failed', sanitizeStripeError(err));
  }
}

/** The admin confirms the brand keeps money in its Stripe balance for
 *  payouts. Until then nothing is planned on this rail. */
export async function confirmBrandStripeBalance(db: Knex, tenantId: string): Promise<BrandStripeView> {
  const updated = await db(TABLES.BrandStripeConnection)
    .where({ tenantId })
    .whereNot({ status: 'disconnected' })
    .update({ balanceConfirmedAt: new Date(), updatedAt: new Date() });
  if (updated === 0) throw new BrandStripeError('not_connected', 'Connect a Stripe key first.');
  return brandStripeView(db, tenantId);
}

/**
 * Disconnect. The key is deleted; the account id, mode and dates stay, so
 * past payouts remain readable. Refused while any payout on this account
 * still needs Stripe, because after this OpenPartner can no longer see it.
 */
export async function disconnectBrandStripe(db: Knex.Transaction, tenantId: string): Promise<BrandStripeView> {
  if (!(await tryTenantPayoutLock(db, tenantId))) {
    throw new BrandStripeError('busy', 'A payout run is in progress. Try again in a moment.');
  }
  await lockBrandStripe(db, tenantId, 'endpoints');
  const conn = await getBrandStripeConnection(db, tenantId);
  if (!conn || conn.status === 'disconnected') throw new BrandStripeError('not_connected', 'Stripe is not connected.');
  if ((await openBrandPayouts(db, tenantId)) > 0) {
    throw new BrandStripeError('open_payouts', 'Payouts sent from this Stripe account are still in progress. Disconnect once they finish.');
  }
  if (await recoveryOutstanding(db, tenantId)) {
    throw new BrandStripeError('open_payouts', 'A payout on this account is under review. Disconnect once that is resolved.');
  }
  try {
    await removeEndpoints(brandStripeClient(conn), conn);
  } catch {
    // An unreadable key can't remove its endpoints; disconnect regardless.
  }
  await db(TABLES.BrandStripeConnection)
    .where({ id: conn.id, tenantId })
    .update({
      status: 'disconnected',
      keyEnc: null,
      accountEndpointSecretEnc: null,
      connectEndpointSecretEnc: null,
      accountEndpointId: null,
      connectEndpointId: null,
      webhookError: null,
      balanceConfirmedAt: null,
      keyVersion: conn.keyVersion + 1,
      disconnectedAt: new Date(),
      updatedAt: new Date(),
    });
  clients.delete(conn.id);
  return brandStripeView(db, tenantId);
}

// ---------- Reach and balance -----------------------------------------------

/**
 * Partner countries a brand's Standard connected accounts can be paid in,
 * by the brand's own country. Stripe creates the account anywhere and only
 * refuses at the transfer, so this is checked before a partner onboards.
 * Tested in a sandbox from a US account (docs/brand-stripe-payouts.md);
 * anything not listed stays on manual payouts.
 */
const REACH: Record<string, readonly string[]> = {
  US: ['US', 'GB', 'DE', 'CA'],
};

export function brandStripeReaches(brandCountry: string | null, partnerCountry: string | null | undefined): boolean {
  if (!brandCountry || !partnerCountry) return false;
  return (REACH[brandCountry.toUpperCase()] ?? []).includes(partnerCountry.toUpperCase());
}

export function brandStripeCountries(brandCountry: string | null): string[] {
  return [...(REACH[(brandCountry ?? '').toUpperCase()] ?? [])];
}

export interface BrandStripeBalanceLine {
  currency: string;
  /** Available now in Stripe, in Stripe's integer form. */
  availableMinor: number;
  /** Open payouts on this rail not yet sent. */
  committedMinor: number;
}

/** What Stripe says is available, against payouts already planned and not
 *  yet sent. A snapshot: Stripe's own payout to the brand's bank can drain
 *  it a minute later. */
export async function brandStripeBalance(db: Knex, tenantId: string): Promise<BrandStripeBalanceLine[] | null> {
  const conn = await getBrandStripeConnection(db, tenantId);
  if (!conn || conn.status !== 'active' || !conn.keyEnc) return null;
  const balance = await brandStripeClient(conn).balance.retrieve();
  const open = (await db(TABLES.Payout)
    .where({ tenantId })
    .whereRaw(`("metadata"->'payer'->>'kind') = 'brand'`)
    .whereRaw(`("metadata"->>'transferState') in ('intent','posted','reconcile_required')`)
    .select('currency', db.raw(`sum(("metadata"->>'amountMinor')::bigint) as minor`))
    .groupBy('currency')) as unknown as Array<{ currency: string; minor: string }>;
  const lines = new Map<string, BrandStripeBalanceLine>();
  for (const a of balance.available) {
    const currency = a.currency.toUpperCase();
    lines.set(currency, { currency, availableMinor: a.amount, committedMinor: 0 });
  }
  for (const o of open) {
    const currency = o.currency.toUpperCase();
    const line = lines.get(currency) ?? { currency, availableMinor: 0, committedMinor: 0 };
    line.committedMinor = Number(o.minor ?? 0);
    lines.set(currency, line);
  }
  return [...lines.values()];
}
