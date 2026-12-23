import { Router, raw } from 'express';
import type { Knex } from 'knex';
import Stripe from 'stripe';
import { ulid } from 'ulid';
import {
  DEFAULT_TENANT_ID,
  TABLES,
  type ClickRow,
  type CouponRow,
  type EventRow,
  type IdentityRow,
  type PartnerRow,
  type PayoutRow,
  type TenantRow,
} from '@openpartner/db';
import { appDb, db } from '../db.js';
import { attributeEvent, CORRECTIVE_EVENT_TYPES, lockCustomer } from '../attribution.js';
import { clickUserId } from '../conversion-ingest.js';
import { ingestCurrency } from '../currency.js';
import { inferPlanFromPriceIds, persistMerchantSubscription, updateTenantPlanFromStripeSub } from './billing.js';
import {
  deferChargeWhilePendingReview,
  handleCancellationScheduleChanged,
  handleTenantSubscriptionEnded,
  notifyTenantInvoiceOverdue,
  notifyTenantInvoicePaymentFailed,
  subscriptionCancelScheduled,
} from '../billing-lifecycle.js';
import { applyWhiteLabelFromSubscription, subscriptionHasWhiteLabel, whiteLabelPriceId } from '../white-label-billing.js';
import { ensureCouponClickAndIdentity, findCouponByCode } from './coupons.js';
import { handleFundingEvent, InboxEventHeldError } from '../funding/webhook.js';
import {
  BILLING_CUSTOMER_ROLE,
  markInvoicePaid,
  mirrorHostedBillingState,
  type InvoiceOverdue,
  type MirroredSubscriptionStatus,
} from '../billing-plan.js';
import { adoptInvoiceSubscription, invoiceDueTracked, refreshInvoiceDue } from '../invoice-billing.js';
import { getMode } from '../stripe.js';
import { fromStripeMinor, majorToCents, stripeMinorToCents } from '../stripe-amounts.js';
import { getTenancyMode } from '../tenancy.js';
import { recordTestLink } from '../test-clicks.js';
import {
  checkoutLine,
  invoiceLine,
  productFields,
  subscriptionLine,
  type ProductFields,
} from '../product-commissions.js';
import { looksLikeClickId, noteTrackingIssue } from '../tracking-issues.js';
import {
  announceRefund,
  applyRefund,
  lockConversions,
  reapplyRecordedRefunds,
  refundCounts,
  type RefundAnnouncements,
  type RefundedShare,
} from '../refunds.js';
import type { PartnerStripeReadiness } from '../payout-method.js';
import type { PayoutReversalMeta } from '../clawback-netting.js';

const stripeKey = process.env.STRIPE_SECRET_KEY;

// Webhook signing secrets, bound to the Stripe "Event destination" that
// issued them so a secret from one destination can't authorize an event
// family from the other (confused-deputy hardening — spec review #11):
//   - STRIPE_WEBHOOK_SECRET_PLATFORM → Destination A: platform-account events
//     (checkout.*, customer.*, invoice.*, charge.*, payment_intent.*)
//   - STRIPE_WEBHOOK_SECRET_CONNECT  → Destination B: connected-account events
//     (account.updated, transfer.*)
// Each accepts a comma-separated list (multiple endpoints / rotation).
// STRIPE_WEBHOOK_SECRET is the LEGACY combined var: when the split vars are
// unset it verifies BOTH families (unchanged behavior) and family
// enforcement is skipped for it. Migrate to the split vars to turn on
// enforcement — see docs/deploy-production.md.
function parseSecrets(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
const platformWebhookSecrets = parseSecrets(process.env.STRIPE_WEBHOOK_SECRET_PLATFORM);
const connectWebhookSecrets = parseSecrets(process.env.STRIPE_WEBHOOK_SECRET_CONNECT);
const legacyWebhookSecrets = parseSecrets(process.env.STRIPE_WEBHOOK_SECRET);
const anyWebhookSecret =
  platformWebhookSecrets.length + connectWebhookSecrets.length + legacyWebhookSecrets.length > 0;

if (
  legacyWebhookSecrets.length > 0 &&
  platformWebhookSecrets.length === 0 &&
  connectWebhookSecrets.length === 0
) {
  console.warn(
    '[stripe-webhook] using legacy STRIPE_WEBHOOK_SECRET for all event families; set ' +
      'STRIPE_WEBHOOK_SECRET_PLATFORM + STRIPE_WEBHOOK_SECRET_CONNECT to enable secret-family enforcement.',
  );
}

const stripe = stripeKey ? new Stripe(stripeKey) : null;

export const stripeWebhookRouter = Router();

type SecretFamily = 'platform' | 'connect' | 'legacy';

/** Verify the signature against each configured secret, returning which
 *  destination family the matching secret belongs to. */
function verifyWebhook(
  stripeClient: Stripe,
  body: Buffer,
  sig: string,
): { event: Stripe.Event; family: SecretFamily } | null {
  const groups: Array<[SecretFamily, string[]]> = [
    ['platform', platformWebhookSecrets],
    ['connect', connectWebhookSecrets],
    ['legacy', legacyWebhookSecrets],
  ];
  for (const [family, secrets] of groups) {
    for (const secret of secrets) {
      try {
        return { event: stripeClient.webhooks.constructEvent(body, sig, secret), family };
      } catch {
        // Not this secret — try the next.
      }
    }
  }
  return null;
}

// The destination family each handled event type must arrive on. Types not
// listed here are unconstrained (the handlers skip anything they don't map).
const PLATFORM_EVENT_TYPES = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'customer.created',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
  // Pay-by-invoice billing (invoice-billing.ts): each one re-reads the
  // tenant's open invoices. Optional on the destination: the nightly
  // reconcile catches what they would have.
  'invoice.finalized',
  'invoice.voided',
  'invoice.marked_uncollectible',
  'invoice.overdue',
  'charge.refunded',
  'charge.dispute.created',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'payment_intent.canceled',
  // transfer.* are PLATFORM-account events: we create Connect transfers with
  // the platform key (funding/executor.ts), so Stripe fires transfer.created
  // / transfer.updated / transfer.reversed on the platform account — they
  // arrive on Destination A, NOT the connected-account destination.
  // transfer.created is the round-10 orphan detector's feed; registered on
  // Destination A 2026-08-14.
  'transfer.created',
  'transfer.updated',
  'transfer.reversed',
]);
// Only account.updated is a genuine connected-account event (event.account
// set, delivered via the Connect destination).
const CONNECT_EVENT_TYPES = new Set(['account.updated']);
function expectedFamilyForType(type: string): SecretFamily | null {
  if (PLATFORM_EVENT_TYPES.has(type)) return 'platform';
  if (CONNECT_EVENT_TYPES.has(type)) return 'connect';
  return null;
}

/**
 * Stripe webhook → raw event log.
 *
 * Stripe events have no URL tenant — the webhook URL is platform-wide. We
 * resolve tenantId from event metadata (every Stripe object we create is
 * stamped with `openpartner_tenant_id`) with DB-backed fallbacks for objects
 * that pre-date the stamping. Once resolved, the actual writes happen inside
 * an `appDb.transaction(...)` with `SET LOCAL app.tenant_id` so RLS catches
 * any cross-tenant mistake as a second line of defense.
 *
 * Each Stripe event we care about becomes an immutable Event row, then goes
 * through the attribution engine. We map:
 *   - checkout.session.completed  → 'signup' (client_reference_id flow), plus
 *                                   'invoice_paid' for a paid one-time
 *                                   (mode=payment) session's amount_total
 *   - checkout.session.async_payment_succeeded
 *                                 → that 'invoice_paid', when a delayed
 *                                   payment method clears after completion
 *   - customer.created            → 'signup'
 *   - customer.subscription.created → 'subscription_created'
 *   - invoice.paid                → 'invoice_paid' (carries revenue)
 *
 * A Stripe Customer is tied to the user an Identity row names in one of
 * two ways:
 *   - Checkout `client_reference_id` (the cref): we stitch Identity.userId =
 *     the cus_ id ourselves, at checkout.session.completed or, when revenue
 *     arrives first, from the customer's completed Checkout Sessions.
 *   - customer metadata `openpartner_user_id`: the merchant's own userId,
 *     the one their app passed to identify().
 * A merchant can use both. When the Customer already carries their
 * openpartner_user_id at checkout, the cref is stitched to that id and the
 * metadata is left alone, so the user isn't split across two ids, and
 * each merchant userId gets one signup however many events report it.
 * The brand's end-customers only post here on a single-tenant self-host,
 * where STRIPE_SECRET_KEY is the brand's own account
 * (receivesBrandStripeEvents). A hosted brand's own account posts to
 * /webhooks/stripe-app instead (stripe-app-webhook.ts), which runs the same
 * mapping through processBrandStripeEvent.
 */
stripeWebhookRouter.post(
  '/webhooks/stripe',
  raw({ type: 'application/json' }),
  async (req, res) => {
    if (!stripe || !anyWebhookSecret) {
      return res.status(503).json({ error: 'stripe_not_configured' });
    }

    const sig = req.header('stripe-signature');
    if (!sig) return res.status(400).json({ error: 'missing_signature' });

    const verified = verifyWebhook(stripe, req.body, sig);
    if (!verified) return res.status(400).json({ error: 'invalid_signature' });
    const { event, family } = verified;

    // Confused-deputy guard: a secret bound to one destination must not
    // authorize an event type belonging to the other (e.g. the Connect
    // secret carrying a forged checkout.session.completed). Skipped for the
    // legacy combined secret, which has no family binding. 2xx so Stripe
    // stops retrying a permanently-rejected event.
    if (family !== 'legacy') {
      const expected = expectedFamilyForType(event.type);
      if (expected !== null && expected !== family) {
        console.warn('[stripe-webhook] secret-family mismatch', {
          type: event.type,
          verifiedFamily: family,
          expectedFamily: expected,
        });
        return res.json({ ok: true, skipped: event.type, reason: 'secret_family_mismatch' });
      }
    }

    // Funding-pipeline events (PaymentIntents/charges/transfers stamped
    // with our funding metadata, or transfers grouped under a funding
    // batch) are platform-money events, not merchant conversion events —
    // they route to the funding state machine on the privileged pool and
    // never reach attribution. Runs regardless of
    // HOSTED_FUNDING_ENABLED: a late webhook after a flag flip must still
    // land in the inbox and CAS safely.
    let funding: string | null;
    try {
      funding = await handleFundingEvent(db, stripe, event);
    } catch (err) {
      if (err instanceof InboxEventHeldError) {
        // Another worker is mid-handler on this event. 409 (not 2xx) so
        // Stripe redelivers: if that worker dies, this redelivery is the
        // only thing that will ever process the event.
        return res.status(409).json({ error: 'event_in_flight', eventId: event.id });
      }
      throw err;
    }
    if (funding) return res.json({ ok: true, funding });

    const tenantId = await resolveTenantForEvent(event, family);
    if (!tenantId) {
      // Genuinely unresolvable — most likely a connected-account event for
      // an account we don't recognize. 2xx so Stripe stops retrying.
      return res.json({ ok: true, skipped: event.type, reason: 'unresolved_tenant' });
    }

    // What a refund did to commissions inside the transaction below. The
    // commission.* webhooks fire only once runInTenant has committed, so a
    // rollback never announces a reversal that didn't happen.
    let refunds: NonNullable<MappedEvent['refund']>[] = [];
    // Overdue pay-by-invoice notices, mailed only once the transaction has
    // committed: an email can't be rolled back with it.
    const billing: TenantBillingContext = { stripe, overdue: [] };
    const source: BrandStripeSource = {
      stripe,
      brandAccount: receivesBrandStripeEvents(),
      writeCustomerMetadata: true,
      keyRevenueByTransaction: false,
    };
    const result = await runInTenant(tenantId, async (trx) => {
      const connectResult = await handleConnectEvent(trx, event!, tenantId, billing);
      if (connectResult) return { connect: connectResult };

      const processed = await processBrandStripeEvent(trx, source, event!, tenantId);
      refunds = processed.refunds;
      return processed.result;
    });

    for (const r of refunds) void announceRefund(tenantId, r.announce, { kind: 'refund', refundEventId: r.refundEventId });
    for (const overdue of billing.overdue) {
      try {
        await notifyTenantInvoiceOverdue(db, tenantId, overdue);
      } catch (err) {
        // The nightly reconcile retries an unsent notice.
        console.error('[stripe-webhook] overdue notice failed', { tenantId, err });
      }
    }
    res.json({ ok: true, ...result });
  },
);

/**
 * The Stripe account a brand event came from, as the shared mapping below
 * needs it. Two routes feed the mapping:
 *   - /webhooks/stripe, where STRIPE_SECRET_KEY's account is the brand's
 *     own only on a single-tenant self-host (receivesBrandStripeEvents);
 *   - /webhooks/stripe-app (stripe-app-webhook.ts), a hosted brand's own
 *     account, connected through the OpenPartner Stripe App.
 */
export interface BrandStripeSource {
  /** Reads go to this account: the platform key, or the brand's OAuth
   *  access token. */
  stripe: Stripe;
  /** Are this account's customers the brand's end-customers? Gates every
   *  path that would otherwise attribute OpenPartner's own billing
   *  customers to partners (coupon redemption, checkout-session reads). */
  brandAccount: boolean;
  /** May the checkout stitch backfill openpartner_user_id onto the
   *  Customer? Not over the Stripe App: it reads customers, never writes
   *  them, and resolution falls back to the Identity row. */
  writeCustomerMetadata: boolean;
  /** Key an invoice's revenue Event on the invoice id rather than the
   *  Stripe event id, so a conversion the brand also forwarded under that
   *  invoice id is the same Event (stripe-app.ts recordedFromStripe). Off
   *  on /webhooks/stripe, whose existing Events are keyed on event ids: a
   *  redelivery after a key change would record the payment twice. */
  keyRevenueByTransaction: boolean;
  /** Merged into every recorded Event's metadata. */
  eventMetadata?: Record<string, unknown>;
  /** How the event reached the pipeline, as StripeEventLog records it.
   *  Default 'webhook'; the catch-up (stripe-event-catchup.ts) says so. */
  via?: 'webhook' | 'catchup';
}

/**
 * The brand-event pipeline both routes share: coupon auto-redemption, then
 * mapStripeEvent, then one recorded + attributed Event per conversion. Runs
 * inside the caller's tenant transaction. The refunds it applied come back
 * for the caller's post-commit announcements (announceRefund), so a rollback
 * never announces a reversal that didn't happen.
 */
export async function processBrandStripeEvent(
  trx: Knex.Transaction,
  source: BrandStripeSource,
  event: Stripe.Event,
  tenantId: string,
): Promise<{ result: Record<string, unknown>; refunds: NonNullable<MappedEvent['refund']>[] }> {
  // A brand's own events are logged whatever they come to, in the same
  // transaction: the catch-up replays only events with no row, so a skipped
  // event stays skipped and a rolled-back one is tried again. OpenPartner's
  // billing account (brandAccount false) has nothing to catch up.
  if (source.brandAccount) {
    await trx(TABLES.StripeEventLog)
      .insert({ stripeEventId: event.id, tenantId, type: event.type, via: source.via ?? 'webhook' })
      .onConflict('stripeEventId')
      .ignore();
  }

  // Coupon auto-redemption (brand accounts only): if the event carries a
  // discount code that matches an OpenPartner Coupon in this tenant, ensure
  // the synthetic Click + Identity exist BEFORE the standard attribution
  // path runs. The next attributeEvent() call then finds the click and
  // credits the partner — same code path as a clicked share-link conversion.
  const redeemed = await maybeRedeemStripeCoupons(trx, source, event, tenantId);
  if (redeemed) {
    console.log('[stripe-webhook] auto-redeemed coupons', { eventId: event.id, redeemed: redeemed.codes });
  }

  const mapped = await mapStripeEvent(trx, source, event, tenantId, redeemed);
  // Usually one Event per Stripe event. A paid one-time checkout records
  // two: the signup, then its revenue.
  const conversions = mapped === null ? [] : Array.isArray(mapped) ? mapped : [mapped];
  if (conversions.length === 0) return { result: { skipped: event.type }, refunds: [] };

  const results = [];
  for (const m of conversions) results.push(await recordMappedEvent(trx, tenantId, event, source, m));
  return {
    result: results.length === 1 ? results[0]! : { ...results[0]!, events: results },
    refunds: conversions.flatMap((m) => (m.refund ? [m.refund] : [])),
  };
}

/**
 * Insert one mapped Event and attribute it.
 *
 * Idempotency: a Stripe retry (5xx, timeout) re-delivers the same event.id.
 * Insert with ON CONFLICT DO NOTHING on the per-tenant (tenantId,
 * externalEventId) unique, then handle the dedupe path. The key is the
 * Stripe event id unless the mapping names its own (a checkout's revenue is
 * keyed on the session, which two different Stripe events can report), or
 * the source keys revenue by transaction (an invoice's, on its id).
 */
async function recordMappedEvent(
  trx: Knex.Transaction,
  tenantId: string,
  event: Stripe.Event,
  source: BrandStripeSource,
  mapped: MappedEvent,
): Promise<Record<string, unknown>> {
  const eventId = mapped.id ?? ulid();
  const invoiceKey =
    source.keyRevenueByTransaction && mapped.type === 'invoice_paid' && typeof mapped.metadata?.stripeInvoiceId === 'string'
      ? mapped.metadata.stripeInvoiceId
      : null;
  const externalEventId = mapped.externalEventId ?? invoiceKey ?? event.id;
  const products = await stripeProducts(trx, tenantId, source, event, mapped, externalEventId);
  // The customer lock before the Event row, as on every path that attributes
  // (lockCustomer); after stripeProducts, so it isn't held across Stripe
  // calls. Not for a corrective event: it attributes nothing, and a refund
  // holds its conversions' Event rows by now.
  if (!CORRECTIVE_EVENT_TYPES.has(mapped.type)) await lockCustomer(trx, tenantId, mapped.userId);
  const inserted = await trx<EventRow>(TABLES.Event)
    .insert({
      id: eventId,
      tenantId,
      userId: mapped.userId,
      type: mapped.type,
      value: mapped.value != null ? mapped.value.toFixed(2) : null,
      // Stripe sends lower case ("inr"); stored upper case like every path.
      currency: await ingestCurrency(trx, tenantId, mapped.currency),
      externalEventId,
      metadata: {
        stripeEventId: event.id,
        stripeType: event.type,
        ...(source.eventMetadata ?? {}),
        ...(mapped.metadata ?? {}),
        ...products,
      },
      ts: new Date(event.created * 1000),
    })
    .onConflict(['tenantId', 'externalEventId'])
    .ignore()
    .returning('*');

  if (inserted.length === 0) {
    // Retry of a previously-processed event — the first delivery
    // already attributed it. Return 2xx so Stripe stops retrying.
    const existing = await trx<EventRow>(TABLES.Event).where({ tenantId, externalEventId }).first();
    // Unless the brand's own call took the key first. recordedFromStripe
    // refuses a forwarded Checkout Session or invoice id now, but an Event
    // recorded before that (or forwarded while a connection was down) still
    // holds it, and this conversion goes unrecorded. Redelivery can't help.
    if (existing && existing.metadata?.stripeEventId == null) {
      console.warn('[stripe-webhook] key already taken by a forwarded conversion; not recorded', {
        stripeEventId: event.id,
        externalEventId,
        type: mapped.type,
        value: mapped.value ?? null,
        heldBy: { eventId: existing.id, type: existing.type, value: existing.value },
      });
    }
    return { idempotent: true, eventId: existing?.id };
  }

  // Corrective events (refund, dispute, payment_failed) are recorded for
  // the audit trail but don't drive new attribution rows — a refund's
  // commissions were already handled in mapStripeEvent (applyRefund).
  if (CORRECTIVE_EVENT_TYPES.has(mapped.type)) {
    return { eventId, corrective: mapped.type };
  }

  const attribution = await attributeEvent(trx, inserted[0] as EventRow);
  return { eventId, attribution };
}

/** Most lines read from Stripe for one sale's products. */
const MAX_STRIPE_PRODUCT_LINES = 1000;

/**
 * What a sale was for (docs/product-commissions.md): its products, read
 * from the Stripe object's line items, for commission rules limited to
 * products. Raw data, so it's written with the Event and never after.
 *
 *   invoice.paid                     the invoice's lines, from the payload;
 *                                    Stripe sends ten, so an invoice with
 *                                    more is read in full
 *   customer.subscription.created    the subscription's items, from the
 *                                    payload
 *   one-time Checkout revenue        the session's line items, read from
 *                                    Stripe (webhooks don't carry them)
 *
 * A read happens only for an Event not yet recorded. One that fails for
 * good (permissions, deleted) leaves the list marked incomplete; a
 * transient failure throws, so Stripe redelivers the event.
 */
async function stripeProducts(
  trx: Knex.Transaction,
  tenantId: string,
  source: BrandStripeSource,
  event: Stripe.Event,
  mapped: MappedEvent,
  externalEventId: string,
): Promise<ProductFields> {
  const recorded = async () =>
    Boolean(await trx<EventRow>(TABLES.Event).where({ tenantId, externalEventId }).first('id'));

  if (mapped.type === 'invoice_paid' && event.type === 'invoice.paid') {
    const invoice = event.data.object as Stripe.Invoice;
    const lines: unknown[] = invoice.lines?.data ?? [];
    if (!invoice.lines?.has_more || !invoice.id) return productFields(lines.map(invoiceLine), invoice.currency);
    if (await recorded()) return {};
    const invoiceId = invoice.id;
    const all = await stripeReadOrNull('invoices.listLineItems', invoiceId, () =>
      source.stripe.invoices.listLineItems(invoiceId, { limit: 100 }).autoPagingToArray({ limit: MAX_STRIPE_PRODUCT_LINES }),
    );
    const complete = all !== null && all.length < MAX_STRIPE_PRODUCT_LINES;
    return productFields((all ?? lines).map(invoiceLine), invoice.currency, complete);
  }

  if (mapped.type === 'subscription_created' && event.type === 'customer.subscription.created') {
    const sub = event.data.object as Stripe.Subscription;
    const items: unknown[] = sub.items?.data ?? [];
    return productFields(items.map(subscriptionLine), sub.currency, !sub.items?.has_more);
  }

  const sessionId = mapped.metadata?.stripeCheckoutSessionId;
  if (mapped.type === 'invoice_paid' && typeof sessionId === 'string') {
    if (await recorded()) return {};
    const session = event.data.object as Stripe.Checkout.Session;
    const items = await stripeReadOrNull('checkout.sessions.listLineItems', sessionId, () =>
      source.stripe.checkout.sessions
        // taxes are expandable only: without them an inclusive tax stays in
        // the line's amount (checkoutLine).
        .listLineItems(sessionId, { limit: 100, expand: ['data.taxes'] })
        .autoPagingToArray({ limit: MAX_STRIPE_PRODUCT_LINES }),
    );
    if (items === null) return { productsIncomplete: true };
    return productFields(items.map(checkoutLine), session.currency, items.length < MAX_STRIPE_PRODUCT_LINES);
  }

  return {};
}

/**
 * Run a callback inside an appDb transaction with `app.tenant_id` pinned to
 * the given tenant. Mirrors what tenantMiddleware does for HTTP requests, but
 * we can't use that here because Stripe webhooks have no URL tenant.
 */
async function runInTenant<T>(tenantId: string, fn: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  return appDb.transaction(async (trx) => {
    // tenantId is sourced from a DB lookup or our own metadata stamp on
    // the Stripe object — never directly user-controlled — and single-
    // quotes are escaped before inlining. Postgres SET LOCAL doesn't
    // accept bind params, so the inline interpolation is required.
    // nosemgrep: javascript.lang.security.audit.sqli.node-knex-sqli.node-knex-sqli
    await trx.raw(`set local app.tenant_id = '${tenantId.replace(/'/g, "''")}'`);
    return fn(trx);
  });
}

/**
 * Resolve which tenant an event belongs to. Strategy:
 *
 *   1. Read `openpartner_tenant_id` from the event object's metadata. Every
 *      Stripe object we create is stamped with this on construction, so for
 *      anything created post-multi-tenant deploy the lookup is constant-time.
 *   2. For events whose payload doesn't carry our metadata (older Connect
 *      accounts, transfers identified only by payoutId), fall back to DB
 *      lookup via the privileged `db` (cross-tenant scan).
 *   3. On a single-tenant self-host, a customer event, a Checkout Session
 *      or a dispute neither step resolves belongs to the one tenant there is
 *      (unless a connected account sent it). A partner coupon may be the
 *      only thing tying it to a partner (maybeRedeemStripeCoupons).
 *      mapStripeEvent then decides whether it's attributable.
 *   4. If nothing yields a tenant, return null and the caller skips the
 *      event with 2xx so Stripe stops retrying.
 */
async function resolveTenantForEvent(event: Stripe.Event, family: SecretFamily): Promise<string | null> {
  // The openpartner_tenant_id metadata stamp is authoritative only for
  // objects WE create in our platform account (platform/legacy families).
  // A connected account can influence its own object metadata, so connect
  // events resolve purely from the connected-account id / our payout id
  // below — metadata may confirm a mapping, never establish one.
  if (family !== 'connect') {
    const obj = event.data.object as { metadata?: Record<string, string> | null };
    const direct = obj?.metadata?.openpartner_tenant_id;
    if (direct) return direct;
  }

  switch (event.type) {
    case 'account.updated': {
      const account = event.data.object as Stripe.Account;
      // Resolve by the connected-account id only (authoritative) — the link
      // is always established server-side at /connect/start, so we never need
      // (and must not trust) account.metadata to pick the tenant.
      const linked = await db<PartnerRow>(TABLES.Partner)
        .where({ stripeConnectAccountId: account.id })
        .first(['tenantId']);
      return linked?.tenantId ?? null;
    }
    case 'transfer.created':
    case 'transfer.updated':
    case 'transfer.reversed': {
      const transfer = event.data.object as Stripe.Transfer;
      // transfer_group FIRST, metadata as the legacy fallback (round 10).
      // The group is set at creation, immutable, and stamped with the
      // payout ULID; metadata is mutable, so preferring it let a FORGED
      // openpartner_payout_id redirect an event away from its real payout
      // into "unresolved tenant", acknowledged 2xx and lost. A group value
      // that is not one of our payout ids simply finds no row and the
      // event is skipped.
      const payoutId = transfer.transfer_group ?? transfer.metadata?.openpartner_payout_id;
      if (!payoutId) return null;
      const row = await db<PayoutRow>(TABLES.Payout).where({ id: payoutId }).first(['tenantId']);
      return row?.tenantId ?? null;
    }
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object as Stripe.Checkout.Session;
      // Merchant-subscription checkout (the brand subscribing to Flex /
      // Revshare via /admin/billing) stamps openpartner_tenant_id on
      // session metadata at create time. Prefer that — it's a constant-
      // time read with no DB round-trip.
      const metaTenantId = session.metadata?.openpartner_tenant_id;
      if (metaTenantId) return metaTenantId;
      // Rewardful-style merchant→customer checkout: tenant resolves via
      // the Click row identified by client_reference_id (the cref).
      if (session.client_reference_id) {
        const row = await db<ClickRow>(TABLES.Click)
          .where({ id: session.client_reference_id })
          .first(['tenantId']);
        if (row) return row.tenantId;
      }
      // A customer who typed a partner's code without clicking a partner
      // link has no cref. On a single-tenant self-host the session is the
      // one tenant's either way; mapStripeEvent skips it unless a partner
      // coupon was redeemed. Not a connected account's session (see the
      // customer events below).
      if (event.account) return null;
      return receivesBrandStripeEvents() ? DEFAULT_TENANT_ID : null;
    }
    case 'customer.created':
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.trial_will_end':
    case 'invoice.paid':
    case 'invoice.payment_failed':
    case 'invoice.finalized':
    case 'invoice.voided':
    case 'invoice.marked_uncollectible':
    case 'invoice.overdue':
    case 'charge.refunded': {
      const customerId = extractCustomerId(event.data.object as { customer?: unknown; id?: string });
      if (!customerId) {
        // A guest one-time purchase (a mode=payment Checkout that created no
        // Customer) is refunded on a charge with no customer. On a
        // single-tenant self-host it's the one tenant's; mapStripeEvent
        // finds the purchase by its PaymentIntent, or skips the refund.
        if (event.type !== 'charge.refunded' || event.account) return null;
        return receivesBrandStripeEvents() ? DEFAULT_TENANT_ID : null;
      }
      // First, check whether this is a merchant-self-subscription
      // Customer (created by /billing/checkout). We persist the
      // customer id on Tenant.stripeCustomerId on first checkout,
      // so the lookup is a constant-time indexed read and avoids a
      // Stripe API roundtrip to inspect Customer.metadata.
      const tenantRow = await db('Tenant')
        .where({ stripeCustomerId: customerId })
        .first<{ id: string }>('id');
      if (tenantRow) return tenantRow.id;
      // Fallback: rewardful-style customer (came in through attribution).
      // Resolves via the Identity → Click chain — covers Customers
      // stitched at checkout.session.completed by the Rewardful path.
      const identity = await db(TABLES.Identity)
        .join(TABLES.Click, `${TABLES.Click}.id`, `${TABLES.Identity}.clickId`)
        .where(`${TABLES.Identity}.userId`, customerId)
        .first<{ tenantId: string }>(`${TABLES.Click}.tenantId as tenantId`);
      if (identity) return identity.tenantId;
      // The join above only finds customers already stitched by cus_ id. It
      // misses customers bridged by metadata.openpartner_user_id (Identity
      // holds the merchant's userId) and Checkout customers whose
      // checkout.session.completed hasn't been processed yet. On a
      // single-tenant self-host both belong to the one tenant; mapStripeEvent
      // resolves the user, or skips the event when nothing links it. Not
      // when event.account is set: that's a connected account's event
      // (delivered on the legacy combined secret), and its customers aren't
      // the brand's.
      if (event.account) return null;
      return receivesBrandStripeEvents() ? DEFAULT_TENANT_ID : null;
    }
    case 'charge.dispute.created': {
      // A Dispute names its charge and PaymentIntent, never a customer, so
      // the customer lookups above can't place it. On a single-tenant
      // self-host it's the one tenant's; mapStripeEvent finds the disputed
      // payment's user, or skips it. Anywhere else the account is
      // OpenPartner's billing account or one shared by many brands (see
      // receivesBrandStripeEvents): its disputes are no brand's attribution,
      // and stay unresolved without a Stripe read. Not a connected
      // account's (as above).
      if (event.account) return null;
      return receivesBrandStripeEvents() ? DEFAULT_TENANT_ID : null;
    }
    default:
      return null;
  }
}

/**
 * Is STRIPE_SECRET_KEY the brand's own Stripe account, so its end-customers'
 * events post here? Only on a single-tenant self-host. Hosted deployments
 * run on OpenPartner's billing account, and a multi-tenant self-host has one
 * key for many brands (same rule as rewardStripe in customer-rewards.ts).
 */
function receivesBrandStripeEvents(): boolean {
  return getMode() === 'selfhost' && getTenancyMode() === 'single';
}

/**
 * Pull a customer id out of an arbitrary Stripe event object — handles the
 * `customer` field being either a string id, an embedded Customer object,
 * a deleted-customer marker, or absent. For customer.* events the id is on
 * the object itself.
 */
function extractCustomerId(obj: { customer?: unknown; id?: string; object?: string }): string | null {
  if (obj.object === 'customer' && obj.id) return obj.id;
  const c = obj.customer;
  if (typeof c === 'string') return c;
  if (c && typeof c === 'object' && 'id' in c && typeof (c as { id: unknown }).id === 'string') {
    return (c as { id: string }).id;
  }
  return null;
}

interface TenantBillingIds {
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
}

async function tenantBillingIds(trx: Knex.Transaction, tenantId: string): Promise<TenantBillingIds> {
  const row = await trx<TenantRow>(TABLES.Tenant)
    .where({ id: tenantId })
    .first(['stripeCustomerId', 'stripeSubscriptionId']);
  return {
    stripeCustomerId: row?.stripeCustomerId ?? null,
    stripeSubscriptionId: row?.stripeSubscriptionId ?? null,
  };
}

/**
 * Is this event about the tenant's OWN billing — the Customer that
 * /billing/checkout created to subscribe the brand to OpenPartner? A
 * merchant end-customer's events resolve to the same tenant (via the
 * Identity chain), and must go through attribution, never the
 * tenant-billing state paths. The subscription-id fallback covers legacy /
 * concierge-provisioned tenants whose stripeCustomerId was never persisted
 * but whose subscription pointer is on file.
 */
function isOwnBilling(
  ids: TenantBillingIds,
  customerId: string | null,
  subscriptionId?: string,
): boolean {
  if (ids.stripeCustomerId && customerId && ids.stripeCustomerId === customerId) return true;
  if (subscriptionId && ids.stripeSubscriptionId && ids.stripeSubscriptionId === subscriptionId) return true;
  return false;
}

/** What the tenant-billing handlers need beyond the transaction: the
 *  platform Stripe client, and the overdue notices to send after commit. */
export interface TenantBillingContext {
  stripe: Stripe;
  overdue: InvoiceOverdue[];
}

/**
 * Re-read a pay-by-invoice tenant's open invoices (invoice-billing.ts
 * refreshInvoiceDue) and queue an overdue notice when one is past due.
 */
async function refreshTenantInvoices(
  trx: Knex.Transaction,
  ctx: TenantBillingContext,
  tenantId: string,
  customerId: string,
): Promise<boolean> {
  const overdue = await refreshInvoiceDue(trx, ctx.stripe, tenantId, customerId);
  if (overdue) ctx.overdue.push(overdue);
  return !!overdue;
}

/**
 * `Payout.metadata.reversal` for a transfer event: how much of the payout's
 * transfer has been reversed, in Stripe's integer form. Never less than
 * what an earlier event for the same transfer recorded.
 */
function reversalRecord(
  payout: Pick<PayoutRow, 'metadata'> | undefined,
  transfer: Stripe.Transfer,
  full: boolean,
): PayoutReversalMeta {
  const prev = (payout?.metadata as { reversal?: Partial<PayoutReversalMeta> } | null | undefined)?.reversal;
  const before = prev?.transferId === transfer.id ? Number(prev.amountReversedMinor ?? 0) : 0;
  const transferAmountMinor = Number(transfer.amount);
  const now = full ? transferAmountMinor : Number(transfer.amount_reversed ?? 0);
  return {
    transferId: transfer.id,
    transferAmountMinor,
    amountReversedMinor: Math.min(Math.max(before, now), transferAmountMinor),
  };
}

// Connect-side events. These don't produce attribution Events — they update
// Partner (onboarding progress) and Payout (transfer resolution) rows.
export async function handleConnectEvent(
  trx: Knex.Transaction,
  event: Stripe.Event,
  tenantId: string,
  ctx: TenantBillingContext,
): Promise<string | null> {
  switch (event.type) {
    case 'account.updated': {
      const account = event.data.object as Stripe.Account;
      // Resolve the target partner by the connected-account id — NEVER by
      // account.metadata. The partner↔account link is established
      // server-side at /connect/start (accounts.create → persist
      // stripeConnectAccountId), so the partner is always already linked by
      // the time account.updated fires. A Standard account can influence its
      // own metadata, so selecting the partner from
      // account.metadata.openpartner_partner_id would let one partner
      // re-point another's stripeConnectAccountId and hijack their payouts.
      const target = (await trx<PartnerRow>(TABLES.Partner)
        .where({ tenantId, stripeConnectAccountId: account.id })
        .forUpdate()
        .first(['id', 'metadata'])) as Pick<PartnerRow, 'id' | 'metadata'> | undefined;
      if (!target) return 'account_updated_unlinked_account';
      // Stripe doesn't deliver in order. An older snapshot of the same
      // account must not undo a newer one, or a delayed "payouts enabled"
      // would re-open an account Stripe has since restricted.
      const stored = (target.metadata as { stripe?: PartnerStripeReadiness } | null)?.stripe;
      if (stored?.accountId === account.id && typeof stored.eventCreated === 'number') {
        if (stored.eventCreated > event.created) return 'account_updated_stale';
        // `created` is in whole seconds, so two events can tie and their
        // order is unknowable. Then the restricted one stands: a later
        // event re-opens the account, a wrong "enabled" sends money.
        if (
          stored.eventCreated === event.created &&
          stored.payoutsEnabled === false &&
          account.payouts_enabled === true
        ) {
          return 'account_updated_stale';
        }
      }
      const readiness: PartnerStripeReadiness = {
        // Where the account lives and the country the partner gave are
        // set at onboarding (routes/connect.ts) and stay with the account.
        ...(stored?.accountId === account.id && stored.sourceAccountId ? { sourceAccountId: stored.sourceAccountId } : {}),
        // Stripe's own country for the account wins over the one the
        // partner picked: it decides whether the brand's account can pay it.
        ...(stored?.accountId === account.id && (account.country || stored.country)
          ? { country: account.country || stored.country }
          : {}),
        ...(stored?.accountId === account.id && stored.retiredAccountIds ? { retiredAccountIds: stored.retiredAccountIds } : {}),
        accountId: account.id,
        chargesEnabled: account.charges_enabled,
        payoutsEnabled: account.payouts_enabled,
        detailsSubmitted: account.details_submitted,
        eventCreated: event.created,
        updatedAt: new Date().toISOString(),
      };
      await trx<PartnerRow>(TABLES.Partner)
        .where({ id: target.id, tenantId })
        .update({
          metadata: trx.raw(
            `jsonb_set(coalesce("metadata", '{}'::jsonb), '{stripe}', ?::jsonb, true)`,
            [JSON.stringify(readiness)],
          ),
          updatedAt: new Date(),
        });
      return 'account_updated';
    }
    case 'checkout.session.completed': {
      // On a single-tenant self-host every Checkout Session here is one of
      // the brand's end-customers' (billing.ts refuses OpenPartner billing
      // in selfhost), and one without a cref still resolves to the tenant.
      // Persisting it would overwrite Tenant.stripeCustomerId /
      // stripeSubscriptionId with that customer's ids.
      if (receivesBrandStripeEvents()) return null;
      const session = event.data.object as Stripe.Checkout.Session;
      // Disambiguator: a Rewardful-style merchant→customer checkout carries
      // client_reference_id (the cref). Our merchant→OpenPartner subscription
      // checkout (created in billing.ts) doesn't. So presence of
      // client_reference_id means "skip the merchant-subscription path and
      // let mapStripeEvent do attribution."
      if (session.client_reference_id) return null;
      if (session.mode === 'subscription' && typeof session.customer === 'string' && typeof session.subscription === 'string') {
        // trialEndsAt + firstTrialActivatedAt are owned by signup — don't
        // touch them here. A subscription started during that trial carries
        // its remainder as sub.trial_end (billing-plan.ts checkoutTrialEnd),
        // which is never later than the sign-up deadline, so there is
        // nothing to copy back.
        await persistMerchantSubscription(trx, tenantId, {
          stripeCustomerId: session.customer,
          stripeSubscriptionId: session.subscription,
        });
        return 'merchant_subscription_persisted';
      }
      return null;
    }
    case 'customer.subscription.updated': {
      // Plan switch via Stripe Customer Portal. Detect the new plan from
      // the price IDs on the active items and update Tenant.billingPlan
      // to match. Only act when the price IDs are ones we recognize —
      // third-party additions (e.g. one-off line items) shouldn't
      // reclassify the tenant.
      const sub = event.data.object as Stripe.Subscription;
      // Only the tenant's OWN plan subscription (the Customer created by
      // /billing/checkout) may drive plan / white-label / mirror state.
      // Subscription events for a merchant's END-CUSTOMERS also resolve
      // to this tenant (via the Identity chain) — those must fall through
      // to the attribution path, not clobber the tenant's billing mirror.
      const ids = await tenantBillingIds(trx, tenantId);
      if (!isOwnBilling(ids, extractCustomerId(sub), sub.id)) return null;
      // Staleness: an updated may touch billing state ONLY when it refers to
      // the tenant's CURRENT subscription. Stripe guarantees no event
      // ordering, so after a cancel the pointer can be null (deleted already
      // cleared it) or point at a replacement sub — in both cases a
      // late/resent/out-of-order updated for the old sub must not resurrect
      // or overwrite state. A null pointer is only re-established by
      // checkout.session.completed on a real (re)subscribe, so an updated
      // never legitimately needs to adopt one from null (regardless of the
      // snapshot's status — an active stale snapshot is exactly the
      // resurrection case).
      if (ids.stripeSubscriptionId !== sub.id) {
        return ids.stripeSubscriptionId
          ? 'subscription_updated_stale_ignored'
          : 'subscription_updated_no_pointer_ignored';
      }
      const priceIds = sub.items.data.map((it) => it.price.id);
      const newPlan = inferPlanFromPriceIds(priceIds);
      if (newPlan) {
        await updateTenantPlanFromStripeSub(trx, tenantId, newPlan);
      }
      // White-label add-on: the subscription is the source of truth for
      // hosted flex/revshare tenants — mirror presence of the add-on price
      // onto Tenant.whiteLabel. Losing the add-on also revokes
      // custom-domain routing + the DO edge (spec §8.2). No-op when the
      // add-on price env isn't configured.
      let wl: 'enabled' | 'disabled' | 'unchanged' = 'unchanged';
      if (whiteLabelPriceId()) {
        wl = await applyWhiteLabelFromSubscription(trx, tenantId, subscriptionHasWhiteLabel(priceIds));
      }
      // Refresh subscriptionId so the local mirror reflects current
      // Stripe state. trialEndsAt stays untouched — it's signup-owned.
      await persistMerchantSubscription(trx, tenantId, {
        stripeSubscriptionId: sub.id,
      });
      // HostedBillingState mirror (spec §4 finding 13): hasActivePlan and
      // funding eligibility read this instead of live Stripe calls.
      await mirrorHostedBillingState(trx, tenantId, sub.status as MirroredSubscriptionStatus, sub.collection_method);
      // Pay-by-invoice: Stripe flips the subscription to past_due when its
      // LATEST invoice passes the due date, and back on paying it, even with
      // an older one still open. Overdue follows the open invoices instead.
      let overdueNote: string | null = null;
      const subCustomer = extractCustomerId(sub);
      if (subCustomer && (sub.collection_method === 'send_invoice' || (await invoiceDueTracked(trx, tenantId)))) {
        if (await refreshTenantInvoices(trx, ctx, tenantId, subCustomer)) overdueNote = 'invoice_overdue';
      }
      // Cancellation (un)scheduling — previous_attributes carries the old
      // values only when they actually changed in this event, so this
      // fires on real transitions and alerts ops weeks before the
      // subscription actually ends. Both scheduling mechanisms count:
      // cancel_at_period_end (Customer Portal) and a bare cancel_at
      // (dashboard "cancel at a date" / Subscription Schedules). Redelivery
      // of the same event stays silent via the Config marker inside
      // handleCancellationScheduleChanged.
      const prev = event.data.previous_attributes as Partial<Stripe.Subscription> | undefined;
      let cancelNote: string | null = null;
      if (prev && ('cancel_at_period_end' in prev || 'cancel_at' in prev)) {
        const scheduledNow = subscriptionCancelScheduled(sub);
        const scheduledBefore =
          ('cancel_at_period_end' in prev ? !!prev.cancel_at_period_end : !!sub.cancel_at_period_end) ||
          ('cancel_at' in prev ? prev.cancel_at != null : sub.cancel_at != null);
        if (scheduledNow !== scheduledBefore) {
          cancelNote = await handleCancellationScheduleChanged(trx, tenantId, sub, scheduledNow);
        }
      }
      const parts = [
        newPlan ? `subscription_updated_plan_${newPlan}` : 'subscription_updated',
        ...(wl !== 'unchanged' ? [`white_label_${wl}`] : []),
        ...(cancelNote ? [cancelNote] : []),
        ...(overdueNote ? [overdueNote] : []),
      ];
      return parts.join('+');
    }
    case 'customer.subscription.deleted': {
      // Cancellation (manual via Portal or dunning exhaustion). The shared
      // transition clears the local subscription pointer, disables white-
      // label (revoking custom-domain routing + DO edge), mirrors
      // 'canceled', and alerts ops. Tenant stays active so the admin can
      // re-subscribe via /billing/checkout without losing data. The
      // conditional clear inside handleTenantSubscriptionEnded makes this
      // safe against retries and stale events for a since-replaced sub —
      // those return null and are acknowledged without touching state.
      const sub = event.data.object as Stripe.Subscription;
      const ids = await tenantBillingIds(trx, tenantId);
      if (!isOwnBilling(ids, extractCustomerId(sub), sub.id)) return null;
      const wl = await handleTenantSubscriptionEnded(trx, tenantId, 'webhook', sub.id);
      if (wl === null) return 'subscription_deleted_stale_ignored';
      return `subscription_deleted_${sub.status}${wl !== 'unchanged' ? `+white_label_${wl}` : ''}`;
    }
    case 'customer.subscription.trial_will_end': {
      // The tenant's own plan, three days from its first charge. A brand
      // still in review is not charged yet (billing-lifecycle.ts).
      const sub = event.data.object as Stripe.Subscription;
      const ids = await tenantBillingIds(trx, tenantId);
      if (!isOwnBilling(ids, extractCustomerId(sub), sub.id)) return null;
      if (ids.stripeSubscriptionId !== sub.id) return 'trial_will_end_stale_ignored';
      return `trial_will_end_${await deferChargeWhilePendingReview(trx, ctx.stripe, tenantId, sub)}`;
    }
    case 'customer.subscription.created': {
      // A pay-by-invoice subscription the brand started (invoice-billing.ts
      // startInvoiceSubscription) whose request died before the pointer
      // committed: record it, so it is never invoiced unseen. Any other
      // subscription falls through to attribution, as before. Never on a
      // single-tenant self-host, where every subscription is an
      // end-customer's.
      if (receivesBrandStripeEvents()) return null;
      const sub = event.data.object as Stripe.Subscription;
      if (sub.metadata?.openpartner_collection !== 'send_invoice' || sub.metadata?.openpartner_tenant_id !== tenantId) {
        return null;
      }
      return `invoice_subscription_${await adoptInvoiceSubscription(trx, tenantId, sub)}`;
    }
    case 'invoice.paid':
    case 'invoice.finalized':
    case 'invoice.voided':
    case 'invoice.marked_uncollectible':
    case 'invoice.overdue': {
      // The tenant's OWN OpenPartner invoices only: they are never a
      // merchant conversion, so they stop here. A merchant end-customer's
      // invoice falls through to attribution.
      const invoice = event.data.object as Stripe.Invoice;
      const invoiceCustomer = extractCustomerId(invoice);
      const ids = await tenantBillingIds(trx, tenantId);
      if (!invoiceCustomer || !isOwnBilling(ids, invoiceCustomer)) return null;
      const label = `tenant_${event.type.replace('.', '_')}`;
      if (event.type === 'invoice.paid' && invoice.amount_paid > 0) await markInvoicePaid(trx, tenantId);
      if (invoice.collection_method !== 'send_invoice' && !(await invoiceDueTracked(trx, tenantId))) return label;
      const overdue = await refreshTenantInvoices(trx, ctx, tenantId, invoiceCustomer);
      return overdue ? `${label}+invoice_overdue` : label;
    }
    case 'invoice.payment_failed': {
      // Dunning on the tenant's own OpenPartner invoice → ops alert (and
      // short-circuit: our own billing invoice is not a merchant
      // conversion event). A merchant end-customer's failed invoice falls
      // through to the attribution audit path instead. Deduped per
      // (invoice, attempt) inside so Stripe redeliveries don't re-mail.
      const invoice = event.data.object as Stripe.Invoice;
      const ids = await tenantBillingIds(trx, tenantId);
      if (!isOwnBilling(ids, extractCustomerId(invoice))) return null;
      const outcome = await notifyTenantInvoicePaymentFailed(trx, tenantId, invoice);
      return `tenant_invoice_payment_failed_${outcome}`;
    }
    case 'transfer.created': {
      // DETECTOR ONLY — no state is written. This closes the observation
      // gap behind the prove-absence limit (round 10): an operator action
      // taken on an empty listing (dispose, all-reversed resolution) is a
      // documented risk decision precisely because an unbounded in-flight
      // POST can still land afterwards. When it does, Stripe tells us —
      // this is where we listen. A transfer arriving for a payout that is
      // no longer expecting one is money moved outside the ledger, and it
      // must be LOUD; disposition stays with a human. Hosted funded
      // transfers (group = funding batch id) never reach this: the funding
      // inbox takes them first (detectFundedTransferCreated).
      const transfer = event.data.object as Stripe.Transfer;
      const payoutId = transfer.transfer_group ?? transfer.metadata?.openpartner_payout_id;
      if (!payoutId) return null;
      const payout = (await trx<PayoutRow>(TABLES.Payout)
        .where({ id: payoutId })
        .first()) as PayoutRow | undefined;
      if (!payout) return null;
      const state = (payout.metadata as { transferState?: string } | null)?.transferState;
      const benign =
        (state === 'posted' || state === 'reconcile_required' || state === 'intent') &&
        payout.stripeTransferId == null;
      if (benign || payout.stripeTransferId === transfer.id) {
        return 'transfer_created_observed';
      }
      console.error(
        `[payouts] ALERT: transfer ${transfer.id} was CREATED for payout ${payoutId} which is ${state ?? 'unknown'}/${payout.status} on transfer ${payout.stripeTransferId ?? 'none'} — money moved outside the ledger (a late POST landing after a disposition?); operator reconciliation required`,
      );
      return 'transfer_created_orphan';
    }
    case 'transfer.updated':
    case 'transfer.reversed': {
      const transfer = event.data.object as Stripe.Transfer;
      // transfer_group FIRST (round 10): it is immutable and stamped with
      // the payout ULID at creation. Preferring the MUTABLE metadata stamp
      // let a forged openpartner_payout_id redirect a reversal away from
      // its real payout. Metadata remains only as the fallback for
      // group-less transfers.
      const payoutId = transfer.transfer_group ?? transfer.metadata?.openpartner_payout_id;
      if (!payoutId) return null;
      // `transfer.reversed` fires for a partial reversal too, so the event
      // type alone doesn't say the whole transfer came back. The object
      // does: `reversed`, or everything reversed. A `transfer.reversed` that
      // carries no amount at all is read as full, the cautious reading.
      const amountReversed = Number(transfer.amount_reversed ?? 0);
      const reversed =
        transfer.reversed === true ||
        (amountReversed > 0 && amountReversed >= Number(transfer.amount)) ||
        (event.type === 'transfer.reversed' && amountReversed === 0);
      const partialOnly = !reversed && amountReversed > 0;

      // Serialize this whole decision against the executor's finalization.
      //
      // Round 7: the exact-id match and the metadata fallback below are two
      // statements, and the executor commits its finalization in its OWN
      // transaction. Without this lock the executor could stamp
      // `stripeTransferId` BETWEEN them — the first match missed because the
      // id was still null, the fallback then missed because it requires the
      // id to be null, and the event fell through to "unmatched" and was
      // acknowledged 2xx. A reversed transfer, a payout recorded paid, and
      // no second chance: exactly the hole the fallback was added to close,
      // reintroduced one statement later.
      //
      // Taking the row lock first means we either see the pre-finalization
      // state (and the fallback applies) or the post-finalization state (and
      // the exact-id match applies). There is no longer an in-between.
      const locked = (await trx<PayoutRow>(TABLES.Payout)
        .where({ id: payoutId })
        .forUpdate()
        .first()) as PayoutRow | undefined;

      const onRecorded = locked?.stripeTransferId === transfer.id;
      // How much of this transfer Stripe says has come back, kept on the
      // payout so refund clawbacks stop counting money the partner no
      // longer holds (clawback-netting.ts). It only ever grows: events
      // arrive out of order, and an older snapshot shows less.
      const reversalMeta = trx.raw(`"metadata" || ?::jsonb`, [
        JSON.stringify({ reversal: reversalRecord(locked, transfer, reversed) }),
      ]);

      // A PARTIAL reversal on the recorded transfer never changes the
      // payout's status (round 10): `transfer.updated` arrives with
      // `reversed` still false and a non-zero amount_reversed, and a status
      // write here used to flip even a `failed` payout back to paid. It is
      // recorded, and which commissions it was for stays an operator's call.
      if (partialOnly && onRecorded) {
        await trx<PayoutRow>(TABLES.Payout)
          .where({ id: payoutId, stripeTransferId: transfer.id })
          .update({ metadata: reversalMeta });
        console.error(
          `[payouts] ALERT: transfer ${transfer.id} on payout ${payoutId} is PARTIALLY reversed (${transfer.amount_reversed}/${transfer.amount}) — recorded, status left ${locked.status}; partial reversals need operator disposition on this rail`,
        );
        return 'transfer_partial_reversal_recorded';
      }

      // An update that shows no reversal says nothing new about a payout
      // that is already settled. In particular it must not turn `failed`
      // back into `paid`: Stripe doesn't deliver in order, so a snapshot
      // taken before a reversal can arrive after it.
      if (!reversed && onRecorded && locked.status !== 'pending') {
        return 'transfer_updated_no_change';
      }

      // Apply ONLY to the transfer this payout actually recorded. A payout
      // can have several transfers in its group across key generations
      // (payout-transfers.ts) — without this, a reversal of a superseded
      // attempt would mark the CURRENT, legitimately paid payout failed,
      // and a stale `transfer.updated` could mark a pending one paid.
      const updated = partialOnly
        ? 0
        : await trx<PayoutRow>(TABLES.Payout)
            .where({ id: payoutId, stripeTransferId: transfer.id })
            .update({
              status: reversed ? 'failed' : 'paid',
              completedAt: reversed ? null : new Date(),
              ...(reversed ? { metadata: reversalMeta } : {}),
            });
      if (updated === 0 && (reversed || partialOnly)) {
        // NOT YET STAMPED is a different case from NOT OURS, and
        // collapsing them lost reversals (round-6 review).
        //
        // The executor posts the transfer and only writes
        // `stripeTransferId` when it finalizes. A reversal landing in that
        // gap matched nothing, was logged as "unmatched", and the event
        // was acknowledged — so the reversal was gone, and the executor
        // then recorded the payout `paid` from a create response that
        // still said `reversed: false`.
        //
        // The transfer carries what we need to identify it without the id:
        // `openpartner_payout_id` and `openpartner_key_generation` are
        // stamped at creation and are immutable. Match on those, fenced on
        // the generation, and terminalize the intent so the executor's
        // finalize CAS loses rather than overwriting this with `paid`.
        //
        // A PARTIAL reversal in that gap is claimed the same way. The
        // executor refuses to record `paid` over any reversed amount when
        // it re-reads a transfer, but a first attempt finalizes from the
        // create response, which predates the reversal.
        //
        // And only for the transfer the intent froze: the group can hold
        // others (a duplicate, something made by hand), and adopting one of
        // those would leave the real transfer's money unrecorded.
        const frozen = (locked?.metadata ?? {}) as { amountMinor?: unknown; destinationAccountId?: unknown };
        const destination = typeof transfer.destination === 'string' ? transfer.destination : transfer.destination?.id;
        const isFrozenTransfer =
          (typeof frozen.amountMinor !== 'number' || frozen.amountMinor === Number(transfer.amount)) &&
          (typeof frozen.destinationAccountId !== 'string' ||
            destination === undefined ||
            frozen.destinationAccountId === destination) &&
          (!locked?.currency || !transfer.currency || locked.currency.toLowerCase() === transfer.currency.toLowerCase());
        const stampedGeneration = transfer.metadata?.openpartner_key_generation ?? '0';
        const claimed = !isFrozenTransfer
          ? 0
          : await trx<PayoutRow>(TABLES.Payout)
          .where({ id: payoutId })
          .whereNull('stripeTransferId')
          .whereRaw(`coalesce("metadata"->>'keyGeneration', '0') = ?`, [stampedGeneration])
          .whereRaw(`("metadata"->>'transferState') in ('posted','reconcile_required')`)
          .update({
            status: 'failed',
            completedAt: null,
            stripeTransferId: transfer.id,
            metadata: trx.raw(
              `"metadata" || ?::jsonb`,
              [
                JSON.stringify({
                  transferState: 'confirmed',
                  lastError: `reversed_before_finalize:${transfer.id}`,
                  reversal: reversalRecord(locked, transfer, reversed),
                }),
              ],
            ),
          });
        if (claimed > 0) {
          console.error(
            `[payouts] transfer ${transfer.id} was reversed before payout ${payoutId} finalized — recorded failed from metadata; its commissions stay claimed for operator disposition`,
          );
          return 'transfer_reversed_before_finalize';
        }
      }
      // A payout parked in `duplicate_review` is a HUMAN's problem, and
      // this event changes what that human is looking at. Claiming or
      // terminalizing here would be wrong — other transfers in the group
      // may still hold money — but dropping the event as "unmatched" is
      // worse (round 9): the only reversal notification gets consumed
      // while an operator mid-resolution validates against a pre-reversal
      // listing, then records the reversed transfer as the kept one,
      // paid, with the money gone. So RECORD it and move the review
      // nonce; `resolveDuplicateReview` fences its commit on the nonce it
      // observed, so any resolution validated before this write loses its
      // CAS and must re-look.
      //
      // Two deliberate widenings relative to the fallback above: no
      // key-generation fence (a duplicate group spans generations by
      // construction, and every member's reversal is relevant to the
      // review), and PARTIAL reversals count — they arrive as
      // transfer.updated with `reversed` still false but a non-zero
      // amount_reversed, and a partially-reversed transfer can no longer
      // be the kept one.
      const reversalActivity = reversed || Number(transfer.amount_reversed ?? 0) > 0;
      if (updated === 0 && reversalActivity) {
        const lockedMeta = (locked?.metadata ?? {}) as {
          transferState?: string;
          reversedTransferIds?: unknown;
        };
        if (lockedMeta.transferState === 'duplicate_review') {
          // We hold the row lock, so this read-modify-write cannot race
          // another delivery; the state predicate below is belt-and-braces.
          const seen = Array.isArray(lockedMeta.reversedTransferIds)
            ? (lockedMeta.reversedTransferIds as unknown[]).filter(
                (v): v is string => typeof v === 'string',
              )
            : [];
          const reversedIds = seen.includes(transfer.id) ? seen : [...seen, transfer.id];
          // The nonce is a FRESH ulid, never the event id (round 10).
          // Connect events return before the event-id dedupe, so Stripe
          // REDELIVERING an old event would write its id back — an ABA
          // that let a resolution fenced on the older value commit against
          // a listing that predates a newer reversal. A value that never
          // repeats cannot be restored; a redelivery just forces one more
          // (cheap) re-verification.
          const recorded = await trx(TABLES.Payout)
            .where({ id: payoutId })
            .whereRaw(`("metadata"->>'transferState') = 'duplicate_review'`)
            .update({
              metadata: trx.raw(`"metadata" || ?::jsonb`, [
                JSON.stringify({
                  duplicateReviewNonce: ulid(),
                  reversedTransferIds: reversedIds,
                }),
              ]),
            });
          if (recorded > 0) {
            console.error(
              `[payouts] transfer ${transfer.id} saw reversal activity while payout ${payoutId} sits in duplicate_review — recorded on the review; any in-flight operator resolution re-verifies`,
            );
            return 'transfer_reversal_in_duplicate_review';
          }
        }
      }
      if (updated === 0) {
        // Either we never recorded this transfer, or the payout is on a
        // different one. Both mean a transfer exists that our ledger does
        // not own — exactly the state the executor's duplicate detection
        // is for, and worth saying out loud when it's a reversal.
        console.error(
          `[payouts] ${event.type} for transfer ${transfer.id} does not match the transfer recorded on payout ${payoutId} — not applied; check for duplicate transfers`,
        );
        return `${event.type.replace('.', '_')}_unmatched`;
      }
      return reversed ? 'transfer_reversed' : 'transfer_updated';
    }
    default:
      return null;
  }
}

interface MappedEvent {
  userId: string;
  type: string;
  value?: number;
  currency?: string;
  metadata?: Record<string, unknown>;
  /** Idempotency key. Defaults to the Stripe event id. */
  externalEventId?: string;
  /** The Event's id, when it had to be known before insertion (a refund's
   *  clawbacks and replacement commissions name it). Defaults to a new one. */
  id?: string;
  /** What a refund did to commissions. Not persisted on the Event; the
   *  webhook handler announces it after commit. */
  refund?: { refundEventId: string; announce: RefundAnnouncements };
}

// invoice.billing_reason values for invoices after a subscription's first.
const RENEWAL_BILLING_REASONS = new Set(['subscription_cycle', 'subscription_update', 'subscription_threshold']);

async function mapStripeEvent(
  trx: Knex.Transaction,
  source: BrandStripeSource,
  event: Stripe.Event,
  tenantId: string,
  redeemed: RedeemedCoupons | null,
): Promise<MappedEvent | MappedEvent[] | null> {
  const { stripe } = source;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      // Rewardful-style flow: merchant adds client_reference_id (the cref)
      // to Stripe Checkout. We stitch the resulting Stripe customer to that
      // click here, so subsequent invoice.paid / subscription events resolve
      // without an explicit op.identify() call from the merchant's app.
      const session = event.data.object as Stripe.Checkout.Session;
      const cref = session.client_reference_id;
      const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;

      // completed records the signup, plus a one-time session's revenue
      // when it's already paid. async_payment_succeeded (a delayed method —
      // SEPA, ACH, Bacs — clearing later) records only that revenue.
      const recordSignup = event.type === 'checkout.session.completed';
      const signup = (userId: string): MappedEvent | null => (recordSignup ? { userId, type: 'signup' } : null);
      const revenue = (userId: string) => checkoutPaymentRevenue(session, userId);

      // No partner link behind this session: no cref, or one that names no
      // click. A partner code redeemed on it still makes it a referred
      // signup. A one-time purchase by a customer already tied to a click
      // (an earlier checkout's stitch, or the merchant's metadata) is
      // credited the way invoice.paid credits a renewal.
      const withoutLink = async (): Promise<MappedEvent[] | null> => {
        if (redeemed) {
          return checkoutEvents(
            recordSignup ? await couponSignup(trx, tenantId, redeemed) : null,
            revenue(redeemed.userId),
          );
        }
        // Only where the brand's own customers check out, as in
        // stitchFromCompletedCheckouts. Anywhere else this is OpenPartner's
        // billing account, and the Stripe read would find nobody.
        if (!customerId || !source.brandAccount || !checkoutPaymentRevenue(session, customerId)) return null;
        const userId = await resolveUserIdFromCustomer(trx, tenantId, source, customerId);
        if (!userId) return null;
        if (userId !== customerId) await lockMerchantUser(trx, tenantId, userId);
        return checkoutEvents(revenue(userId));
      };

      if (!cref) return withoutLink();

      // A cref that names no click: counted for Admin → Tracking health,
      // split by shape. One shaped like a click id is a click this tenant
      // doesn't have (a stale link, another program's script); anything
      // else is the brand's own id in client_reference_id, where partner
      // clicks can't ride. Brand accounts only: on OpenPartner's billing
      // account the field is ours. An admin's test click (test-clicks.ts)
      // isn't a click either: the checkout links the test, and the sale is
      // recorded as if nothing had carried it.
      const unlinked = async (): Promise<MappedEvent[] | null> => {
        if (source.brandAccount) {
          if (looksLikeClickId(cref) && (await recordTestLink(trx, tenantId, cref, 'checkout'))) return withoutLink();
          await noteTrackingIssue(
            trx,
            tenantId,
            looksLikeClickId(cref) ? 'stripe_unknown_click' : 'stripe_foreign_reference',
            cref,
          );
        }
        return withoutLink();
      };

      if (!customerId) {
        // A guest checkout: mode=payment without a Customer, a Stripe
        // Payment Link's default. Key the user to the partner coupon's
        // guest user when a code was redeemed too, so both clicks share
        // it; otherwise to the click's own user, as
        // /attribution/conversions does without a userId.
        const userId = redeemed?.userId ?? clickUserId(cref);
        const stitch = await stitchCheckoutCustomer(trx, tenantId, cref, userId);
        if (!stitch) return unlinked();
        return checkoutEvents(signup(userId), revenue(userId));
      }

      // A merchant using both linking methods has already set their own
      // openpartner_user_id on the Customer. That id is the user: keying
      // this checkout to the cus_ id split them in two (invoices before
      // and after the metadata overwrite below landed under different
      // userIds, so first-invoice bonuses fired twice) and recorded a
      // second signup next to customer.created's. An openpartner_user_id
      // equal to the cus_ id is our own backfill from an earlier checkout.
      const fetched = await stripeReadOrNull('customers.retrieve', customerId, () =>
        stripe.customers.retrieve(customerId),
      );
      const customer = fetched && !fetched.deleted ? fetched : null;
      const metadataUserId = customer ? customerUserId(source, customer) : null;
      if (metadataUserId && metadataUserId !== customerId) {
        // Locked before the stitch so a concurrent customer.created or
        // invoice.paid for this user either sees our Identity or has
        // committed the Event our backlog pass below picks up.
        await lockMerchantUser(trx, tenantId, metadataUserId);
        const stitch = await stitchCheckoutCustomer(trx, tenantId, cref, metadataUserId);
        if (!stitch) return unlinked();
        // Events that beat this stitch (customer.created's signup, an
        // early invoice) were recorded under the merchant's id with no
        // click to credit.
        if (stitch.firstStitch) await attributeUnattributedEvents(trx, tenantId, metadataUserId);
        // The merchant's metadata stays as they set it. No tenant stamp
        // either: no later event reads one off the Customer.
        const signupDue = !(await signupRecorded(trx, tenantId, metadataUserId));
        return checkoutEvents(signupDue ? signup(metadataUserId) : null, revenue(metadataUserId));
      }

      const stitch = await stitchCheckoutCustomer(trx, tenantId, cref, customerId);
      if (!stitch) return unlinked();

      // Backfill metadata so the cheaper resolve path (metadata lookup)
      // works for downstream invoice.paid / subscription events. Best-
      // effort: if the API call fails (deleted customer, network blip),
      // resolveUserIdFromCustomer will fall back to the Identity table —
      // which is also the only path over the Stripe App, which can't write
      // customers.
      if (source.writeCustomerMetadata) {
        try {
          await stripe.customers.update(customerId, {
            metadata: { openpartner_user_id: customerId, openpartner_tenant_id: stitch.click.tenantId },
          });
        } catch {
          // Non-fatal.
        }
      }

      return checkoutEvents(signup(customerId), revenue(customerId));
    }
    case 'customer.created': {
      const customer = event.data.object as Stripe.Customer;
      const userId = customerUserId(source, customer);
      if (!userId) return null;
      // checkout.session.completed records this user's signup too when the
      // customer also checks out with a cref. One per merchant userId.
      if (userId !== customer.id) {
        await lockMerchantUser(trx, tenantId, userId);
        if (await signupRecorded(trx, tenantId, userId)) return null;
      }
      return { userId, type: 'signup' };
    }
    case 'customer.subscription.created': {
      const sub = event.data.object as Stripe.Subscription;
      const userId =
        sub.metadata?.openpartner_user_id ??
        (await resolveUserIdFromCustomer(trx, tenantId, source, sub.customer)) ??
        (await stitchFromCompletedCheckouts(trx, source, tenantId, sub.customer));
      if (!userId) return null;
      // Keyed to a merchant-set userId: wait out a concurrent checkout
      // stitch for this user, so attribution below sees its Identity.
      if (userId !== extractCustomerId(sub)) await lockMerchantUser(trx, tenantId, userId);
      return { userId, type: 'subscription_created' };
    }
    case 'invoice.paid': {
      const invoice = event.data.object as Stripe.Invoice;
      // A renewal or plan change belongs to a subscription whose checkout
      // was stitched long ago, so a customer still unlinked here was never
      // referred. Skip the Checkout Sessions read that would otherwise run
      // on every renewal of every such customer.
      const fromCheckout = !RENEWAL_BILLING_REASONS.has(invoice.billing_reason ?? '');
      const userId =
        (await resolveUserIdFromCustomer(trx, tenantId, source, invoice.customer)) ??
        (fromCheckout ? await stitchFromCompletedCheckouts(trx, source, tenantId, invoice.customer) : null);
      if (!userId) return null;
      // As for customer.subscription.created.
      if (userId !== extractCustomerId(invoice)) await lockMerchantUser(trx, tenantId, userId);
      // `charge` was moved off the Invoice type in recent SDK versions, but the
      // webhook payload still carries it on API versions before
      // 2025-03-31.basil and is useful for refund lookups. Read it tolerantly.
      // A basil or later payload has neither this nor payment_intent.
      // charge.refunded then finds the invoice through its InvoicePayment
      // (invoicePaidBy), once per refund, rather than a read here on every
      // invoice.
      const rawCharge = (invoice as unknown as { charge?: string | { id: string } | null }).charge;
      const chargeId = typeof rawCharge === 'string' ? rawCharge : rawCharge?.id ?? null;
      // Same story for payment_intent. A one-time Checkout's post-payment
      // invoice is paid by the session's PaymentIntent, and its refund
      // charge may not name the invoice.
      const rawPaymentIntent = (invoice as unknown as { payment_intent?: string | { id: string } | null })
        .payment_intent;
      const paymentIntentId =
        typeof rawPaymentIntent === 'string' ? rawPaymentIntent : rawPaymentIntent?.id ?? null;
      return {
        userId,
        type: 'invoice_paid',
        value: fromStripeMinor(invoice.amount_paid, invoice.currency),
        currency: invoice.currency?.toUpperCase() ?? undefined,
        // Captured for refund/dispute lookup. Without these, charge.refunded
        // can't find the original Event to walk back to its Commissions.
        metadata: {
          stripeInvoiceId: invoice.id,
          ...(chargeId ? { stripeChargeId: chargeId } : {}),
          ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
        },
      };
    }
    case 'charge.refunded': {
      const charge = event.data.object as Stripe.Charge;
      const paymentIntentId =
        typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id ?? null;
      // A guest one-time purchase has no Customer to resolve; its revenue
      // Event names the PaymentIntent.
      const userId =
        (await resolveUserIdFromCustomer(trx, tenantId, source, charge.customer)) ??
        (await userIdForPaymentIntent(trx, tenantId, paymentIntentId));
      if (!userId) return null;
      // Absent, not null, from API version 2025-03-31.basil on: Stripe moved
      // the charge → invoice pointer to InvoicePayment (see below).
      const rawInvoice = (charge as unknown as { invoice?: string | { id: string } | null }).invoice;
      let invoiceId = typeof rawInvoice === 'string' ? rawInvoice : rawInvoice?.id ?? null;

      // "Full" is measured against what was actually COLLECTED
      // (charge.amount_captured), NOT the intended charge.amount: a $100 auth
      // captured for $60 and then fully refunded ($60) is a full refund even
      // though amount_refunded (6000) < amount (10000). Fall back to
      // charge.amount when amount_captured is absent.
      const captured = typeof charge.amount_captured === 'number' ? charge.amount_captured : null;
      const collected = captured ?? (typeof charge.amount === 'number' ? charge.amount : null);
      const isFullRefund = collected != null && collected > 0 && charge.amount_refunded >= collected;
      // A partial refund keeps the share of the collected amount the
      // customer kept. charge.amount_refunded is cumulative, so a $30 then a
      // $20 refund of a $100 charge leave each commission at 50%: applyRefund
      // works from the cumulative share, never the increment. With nothing
      // to measure against, nothing is applied.
      const refunded: RefundedShare | null = isFullRefund
        ? { full: true }
        : collected != null && collected > 0
          ? { full: false, refundedMinor: charge.amount_refunded, ofMinor: collected }
          : null;

      // The refunded revenue is the invoice's (a subscription charge) or the
      // PaymentIntent's (a one-time Checkout).
      let conversions = await conversionsForPayment(trx, tenantId, { invoiceId, paymentIntentId });
      // From 2025-03-31.basil the charge names no invoice, and invoice.paid
      // names no PaymentIntent to match by (an invoice can take several
      // payments now). The invoice is the InvoicePayment's. Not read when the
      // payload says there's no invoice (null) or the PaymentIntent already
      // matched a purchase.
      let split: string[] | null = null;
      if (conversions.length === 0 && !('invoice' in charge) && paymentIntentId) {
        const paid = await invoicePaidBy(trx, tenantId, stripe, paymentIntentId);
        if (paid && 'split' in paid) {
          split = paid.split;
          console.warn(
            `[stripe-webhook] refund of ${paymentIntentId}: the payment paid part of an invoice, or several (${split.join(', ')}); commissions left alone — report the refund with POST /attribution/refunds`,
          );
        } else if (paid) {
          invoiceId = paid.invoiceId;
          conversions = paid.conversions;
        }
      }
      // Every refund of a conversion takes this lock first (refunds.ts), so
      // a redelivery of this Stripe event waits for the first delivery and
      // then finds its refund Event: the same id, and commissions that
      // converge on the same target instead of being reduced twice.
      await lockConversions(trx, conversions.map((e) => e.id));
      const recorded = await trx<EventRow>(TABLES.Event).where({ tenantId, externalEventId: event.id }).first('id');
      const refundEventId = recorded?.id ?? ulid();
      const applied =
        refunded && conversions.length > 0 ? await applyRefund(trx, { conversions, refunded, refundEventId }) : null;
      const counts = refundCounts(applied?.commissions ?? []);
      if (counts.heldInTransfer > 0) {
        console.error(
          `[funding] ${invoiceId ? `invoice ${invoiceId}` : `payment ${paymentIntentId}`} refund: ${counts.heldInTransfer} commission(s) mid-transfer — held; a later refund of this charge or an admin must finish them`,
        );
      }

      return {
        id: refundEventId,
        userId,
        type: 'refund',
        // Cumulative, as Stripe reports it: the charge's total refunded.
        value: -fromStripeMinor(charge.amount_refunded, charge.currency),
        currency: charge.currency?.toUpperCase() ?? undefined,
        metadata: {
          stripeChargeId: charge.id,
          ...(invoiceId ? { stripeInvoiceId: invoiceId } : {}),
          // Deliberately not stripeInvoiceId: the usage ledger and a later
          // replay (reapplyRecordedRefunds) would take this charge's refunded
          // share as the invoice's.
          ...(split ? { stripeSplitInvoiceIds: split, splitPaymentReversalSkipped: true } : {}),
          ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
          amountRefunded: charge.amount_refunded,
          ...(collected != null ? { chargeCollected: collected } : {}),
          fullRefund: isFullRefund,
          ...(conversions.length > 0 && !refunded ? { partialRefundReversalSkipped: true } : {}),
          reversedCommissions: counts.reversed,
          ...(counts.reduced > 0 ? { reducedCommissions: counts.reduced } : {}),
          // Paid commissions stay paid; each gets a refund_clawback
          // CommissionAdjustment for the refunded revenue the partner holds.
          alreadyPaidCommissions: counts.paid,
          ...(counts.clawbackRecorded > 0 ? { clawbackCommissions: counts.clawbackRecorded } : {}),
          ...(counts.heldInTransfer > 0 ? { heldInTransferCommissions: counts.heldInTransfer } : {}),
        },
        ...(applied ? { refund: { refundEventId, announce: applied.announce } } : {}),
      };
    }
    case 'charge.dispute.created': {
      // A dispute is recorded (`dispute_created`) and reverses nothing:
      // disputes can be won, and clawing back commissions on every one
      // would create a worse experience than the rare lost one. A lost
      // dispute is reported to POST /attribution/refunds as a `chargeback`,
      // or an admin reverses the commissions.
      const dispute = event.data.object as Stripe.Dispute;
      const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id;
      const paymentIntentId =
        typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id ?? null;
      // The customer is on the disputed charge, not the Dispute. A charge
      // that's gone or out of reach (stripeReadOrNull) leaves the
      // PaymentIntent, as does a guest one-time purchase, which has no
      // Customer at all.
      const charge = chargeId
        ? await stripeReadOrNull('charges.retrieve', chargeId, () => stripe.charges.retrieve(chargeId))
        : null;
      const userId =
        (await resolveUserIdFromCustomer(trx, tenantId, source, charge?.customer ?? null)) ??
        (await userIdForPaymentIntent(trx, tenantId, paymentIntentId));
      if (!userId) return null;
      return {
        userId,
        type: 'dispute_created',
        value: -fromStripeMinor(dispute.amount, dispute.currency),
        currency: dispute.currency?.toUpperCase() ?? undefined,
        metadata: {
          stripeDisputeId: dispute.id,
          ...(chargeId ? { stripeChargeId: chargeId } : {}),
          ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
          reason: dispute.reason,
          status: dispute.status,
        },
      };
    }
    case 'invoice.payment_failed': {
      // Recorded for audit but no commission reversal — invoice.paid wouldn't
      // have fired for this invoice in the first place, so there's nothing to
      // reverse. Useful when an admin is debugging "why didn't this convert?"
      const invoice = event.data.object as Stripe.Invoice;
      const userId = await resolveUserIdFromCustomer(trx, tenantId, source, invoice.customer);
      if (!userId) return null;
      return {
        userId,
        type: 'invoice_payment_failed',
        value: -fromStripeMinor(invoice.amount_due, invoice.currency),
        currency: invoice.currency?.toUpperCase() ?? undefined,
        metadata: {
          stripeInvoiceId: invoice.id,
          attemptCount: invoice.attempt_count,
        },
      };
    }
    default:
      return null;
  }
}

/**
 * The invoice_paid Events that recorded a refunded payment: an invoice's
 * (metadata.stripeInvoiceId) or a one-time Checkout's PaymentIntent
 * (metadata.stripePaymentIntentId). applyRefund walks Event → Attribution →
 * Commission from these.
 */
async function conversionsForPayment(
  trx: Knex.Transaction,
  tenantId: string,
  payment: { invoiceId: string | null; paymentIntentId: string | null },
): Promise<EventRow[]> {
  if (!payment.invoiceId && !payment.paymentIntentId) return [];
  // Scoped to the tenant explicitly; the attributions and commissions
  // applyRefund reaches are reached from these events only.
  return (await trx<EventRow>(TABLES.Event)
    .where({ tenantId, type: 'invoice_paid' })
    .where((q) => {
      if (payment.invoiceId) q.orWhereRaw(`"metadata"->>'stripeInvoiceId' = ?`, [payment.invoiceId]);
      if (payment.paymentIntentId) {
        q.orWhereRaw(`"metadata"->>'stripePaymentIntentId' = ?`, [payment.paymentIntentId]);
      }
    })) as EventRow[];
}

/**
 * The invoice a refunded PaymentIntent paid, from its InvoicePayments, for
 * API versions from 2025-03-31.basil, whose Charge no longer names it.
 *
 * A charge's refunded share is its invoice's only when the payment paid
 * exactly that one invoice, all of it: the only shape earlier versions had,
 * and what Stripe Billing collecting a subscription invoice still does.
 * Since basil one payment can pay several invoices, or part of one (with the
 * rest paid by other payments or out of band). Those come back as `split`:
 * which invoice a partial refund came out of, and how one payment's refund
 * adds to another's, isn't something the charge says. "All of it" compares
 * what the payment paid with the invoice's amount_paid as invoice.paid
 * recorded it.
 *
 * Null when the payment paid no invoice, or the read failed permanently (a
 * restricted key or Stripe App install that can't read invoices): the refund
 * is then recorded and reverses nothing, as before this lookup existed.
 */
async function invoicePaidBy(
  trx: Knex.Transaction,
  tenantId: string,
  stripe: Stripe,
  paymentIntentId: string,
): Promise<{ invoiceId: string; conversions: EventRow[] } | { split: string[] } | null> {
  const list = await stripeReadOrNull('invoicePayments.list', paymentIntentId, () =>
    stripe.invoicePayments.list({
      payment: { type: 'payment_intent', payment_intent: paymentIntentId },
      status: 'paid',
      limit: 100,
    }),
  );
  const payments = (list?.data ?? []).filter((p) => {
    const pi = p.payment?.payment_intent;
    return p.status === 'paid' && (typeof pi === 'string' ? pi : pi?.id) === paymentIntentId;
  });
  const invoiceIds = [...new Set(payments.map((p) => (typeof p.invoice === 'string' ? p.invoice : p.invoice.id)))];
  if (invoiceIds.length === 0) return null;
  if (invoiceIds.length > 1) return { split: invoiceIds };

  const invoiceId = invoiceIds[0]!;
  const conversions = await conversionsForPayment(trx, tenantId, { invoiceId, paymentIntentId: null });
  const paidCents = payments.reduce((sum, p) => sum + stripeMinorToCents(p.amount_paid ?? 0, p.currency), 0);
  const partOfInvoice = conversions.some((c) => c.value != null && paidCents < majorToCents(c.value));
  return partOfInvoice ? { split: [invoiceId] } : { invoiceId, conversions };
}

async function resolveUserIdFromCustomer(
  trx: Knex.Transaction,
  tenantId: string,
  source: BrandStripeSource,
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null,
): Promise<string | null> {
  if (!customer) return null;
  let customerId: string | null = null;
  let metadataUserId: string | null = null;

  if (typeof customer === 'string') {
    customerId = customer;
    const fetched = await stripeReadOrNull('customers.retrieve', customer, () => source.stripe.customers.retrieve(customer));
    if (fetched && !fetched.deleted) metadataUserId = customerUserId(source, fetched);
  } else {
    if ('deleted' in customer && customer.deleted) return null;
    customerId = (customer as Stripe.Customer).id;
    metadataUserId = customerUserId(source, customer as Stripe.Customer);
  }

  if (metadataUserId) return metadataUserId;
  if (!customerId) return null;

  // Fallback: Stripe Billing flow stitches Identity rows with userId =
  // customer.id. This covers the race where invoice.paid arrives before our
  // metadata-backfill on checkout.session.completed lands on Stripe's side.
  const identity = await trx<IdentityRow>(TABLES.Identity).where({ tenantId, userId: customerId }).first();
  return identity ? customerId : null;
}

/**
 * The merchant userId a Customer's metadata names (openpartner_user_id).
 * OpenPartner's own billing Customers can carry one too: a brand a partner
 * referred to OpenPartner, as a user of OpenPartner's own partner program
 * (house-program.ts), whose tenant reads the billing account over the
 * Stripe App. Anywhere else (/webhooks/stripe, where the account isn't a
 * brand's) the Customer is the brand paying for its own plan, the event
 * resolved to the brand's own tenant, and the id names none of its users:
 * read there, it would record the brand's own signup, subscription or
 * refund as one of its conversions.
 */
function customerUserId(source: BrandStripeSource, customer: Stripe.Customer): string | null {
  if (!source.brandAccount && customer.metadata?.openpartner_role === BILLING_CUSTOMER_ROLE) return null;
  return customer.metadata?.openpartner_user_id ?? null;
}

/** Coupons maybeRedeemStripeCoupons matched, and the userId their
 *  Identity rows are keyed on. */
interface RedeemedCoupons {
  userId: string;
  /** userId is the Customer's own openpartner_user_id (not its cus_ id, or
   *  a guest's email), so it gets one signup (signupRecorded). */
  merchantSet: boolean;
  codes: string[];
}

/**
 * The signup for a Checkout Session no partner link is behind, when a
 * partner code was redeemed on it (maybeRedeemStripeCoupons), keyed like
 * the coupon's Identity. A merchant-set userId gets one signup, as at a
 * cref checkout.
 */
async function couponSignup(
  trx: Knex.Transaction,
  tenantId: string,
  redeemed: RedeemedCoupons | null,
): Promise<MappedEvent | null> {
  if (!redeemed) return null;
  if (redeemed.merchantSet) {
    // maybeRedeemStripeCoupons took this lock before stitching; it's
    // re-entrant within the transaction.
    await lockMerchantUser(trx, tenantId, redeemed.userId);
    if (await signupRecorded(trx, tenantId, redeemed.userId)) return null;
  }
  return {
    userId: redeemed.userId,
    type: 'signup',
    metadata: { source: 'coupon', code: redeemed.codes.join(',') },
  };
}

/** The user whose revenue Event (invoice_paid) recorded this PaymentIntent:
 *  how a refund or dispute of a guest one-time purchase (no Customer) finds
 *  the referred user. */
async function userIdForPaymentIntent(
  trx: Knex.Transaction,
  tenantId: string,
  paymentIntentId: string | null,
): Promise<string | null> {
  if (!paymentIntentId) return null;
  const row = await trx<EventRow>(TABLES.Event)
    .where({ tenantId, type: 'invoice_paid' })
    .whereRaw(`"metadata"->>'stripePaymentIntentId' = ?`, [paymentIntentId])
    .first('userId');
  return row?.userId ?? null;
}

/**
 * The revenue a paid one-time (mode=payment) Checkout Session collected, as
 * the user's conversion, or null when the session carries none of its own:
 *   - subscription sessions: their revenue arrives as invoice.paid, so the
 *     session's amount_total would count the first invoice twice
 *   - payment_status not 'paid' yet: a delayed method (SEPA, ACH, Bacs)
 *     reports at checkout.session.async_payment_succeeded, or never
 *   - invoice_creation enabled (session.invoice set): its post-payment
 *     invoice sends invoice.paid for the same money
 *   - nothing charged (a 100% discount)
 *
 * Recorded as `invoice_paid`, deliberately, rather than a new type. Every
 * consumer of "money was collected" keys on it: the funnel's paid stage,
 * billable GMV (DEFAULT_REVENUE_EVENT_TYPES), refund reversal, and the
 * commission rules brands already have ("20% of every invoice_paid"). A new
 * type would leave those rules paying nothing on one-time sales until each
 * brand found and edited them. The raw Event still says what it was:
 * stripeType checkout.session.*, checkoutMode 'payment', no
 * stripeInvoiceId. Keyed on the session id, so completed and a later
 * async_payment_succeeded can't both record it.
 */
function checkoutPaymentRevenue(session: Stripe.Checkout.Session, userId: string): MappedEvent | null {
  if (session.mode !== 'payment' || session.payment_status !== 'paid' || session.invoice) return null;
  const amount = session.amount_total ?? 0;
  if (amount <= 0) return null;
  const paymentIntentId =
    typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
  return {
    userId,
    type: 'invoice_paid',
    value: fromStripeMinor(amount, session.currency),
    currency: session.currency?.toUpperCase() ?? undefined,
    externalEventId: session.id,
    metadata: {
      stripeCheckoutSessionId: session.id,
      checkoutMode: 'payment',
      // charge.refunded finds the purchase by it (conversionsForPayment).
      ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
    },
  };
}

/** A checkout's conversions in recording order (signup, then revenue), or
 *  null when it has none. */
function checkoutEvents(...events: Array<MappedEvent | null>): MappedEvent[] | null {
  const recorded = events.filter((e): e is MappedEvent => e !== null);
  return recorded.length > 0 ? recorded : null;
}

/**
 * Stitch the Click named by a Checkout Session's client_reference_id (the
 * cref) to a user: the session's cus_ id, or the merchant's own userId when
 * the Customer carries one. Unknown crefs are silently dropped so a bad
 * client_reference_id can't inflate a partner's numbers, and so is another
 * tenant's: the Click lookup names the resolved tenant (RLS backs it up).
 * Returns the Click and whether this (click, user) pair is new, or null.
 */
async function stitchCheckoutCustomer(
  trx: Knex.Transaction,
  tenantId: string,
  cref: string,
  userId: string,
): Promise<{ click: ClickRow; firstStitch: boolean } | null> {
  const click = await trx<ClickRow>(TABLES.Click).where({ id: cref, tenantId }).first();
  if (!click) return null;
  // The customer lock before the Identity row (lockCustomer).
  await lockCustomer(trx, tenantId, userId);
  const inserted = await trx<IdentityRow>(TABLES.Identity)
    .insert({ id: ulid(), tenantId: click.tenantId, clickId: cref, userId })
    .onConflict(['clickId', 'userId'])
    .ignore()
    .returning('id');
  return { click, firstStitch: inserted.length > 0 };
}

/**
 * Serialize webhook work on one merchant-set userId (a Customer's own
 * openpartner_user_id) until the request transaction ends. Stripe sends
 * customer.created, checkout.session.completed and the first invoice.paid
 * for a customer within moments of each other, and each one reads what
 * another writes: the signup dedupe reads the signup, attribution reads
 * the Identity the checkout stitches, the checkout's backlog pass reads
 * the early events. Unserialized, each read misses the other's
 * uncommitted write. It's attribution's customer lock (lockCustomer), so
 * attributeEvent, which takes it again, adds no second lock to order.
 */
async function lockMerchantUser(trx: Knex.Transaction, tenantId: string, userId: string): Promise<void> {
  await lockCustomer(trx, tenantId, userId);
}

/**
 * Has this tenant recorded a signup for the user already? Checked under
 * lockMerchantUser, for merchant-set userIds only: a cus_-keyed customer's
 * second checkout records a second signup, as it always has.
 */
async function signupRecorded(trx: Knex.Transaction, tenantId: string, userId: string): Promise<boolean> {
  const row = await trx<EventRow>(TABLES.Event).where({ tenantId, userId, type: 'signup' }).first('id');
  return row != null;
}

/**
 * Attribute the user's events that have no Attribution yet, now that a
 * stitch gave the user a click. The same backlog pass identify() runs on a
 * first stitch, minus events that are already attributed (re-running one
 * against the new click could credit a second partner) and corrective
 * events, which never attribute. A refund recorded before the event
 * attributed applies to its new commissions.
 */
async function attributeUnattributedEvents(trx: Knex.Transaction, tenantId: string, userId: string): Promise<void> {
  const events = await trx<EventRow>(TABLES.Event)
    .where({ tenantId, userId })
    .whereNotIn('type', [...CORRECTIVE_EVENT_TYPES])
    .whereNotExists(function () {
      this.select(trx.raw('1'))
        .from(TABLES.Attribution)
        .whereRaw(`"${TABLES.Attribution}"."eventId" = "${TABLES.Event}"."id"`);
    })
    // Ties by Event id, as attributeBacklogForUser does, so the event that
    // takes a `first` commission doesn't depend on row order.
    .orderBy([
      { column: 'ts', order: 'asc' },
      { column: 'id', order: 'asc' },
    ]);
  for (const event of events) {
    const result = await attributeEvent(trx, event as EventRow);
    if (result.status === 'attributed') await reapplyRecordedRefunds(trx, event as EventRow);
  }
}

/**
 * Run a Stripe read whose permanent failure means "nothing to find": the
 * object doesn't exist in this account (resource_missing), or a restricted
 * key lacks that one permission. Those fail the same way on every
 * redelivery, so a 500 would only have Stripe retry the event for three
 * days. Log and return null; the caller carries on as if nothing matched
 * and the event is acknowledged.
 * Anything else (connection, Stripe 5xx, rate limit, unknown) propagates
 * as a 500, so Stripe redelivers the event. That includes an invalid or
 * revoked key: every Stripe call is failing then, and redelivery keeps the
 * events until the operator fixes the key.
 */
async function stripeReadOrNull<T>(call: string, id: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (!isPermanentStripeError(err)) throw err;
    const { type, code, message } = err as { type?: string; code?: string; message?: string };
    console.warn('[stripe-webhook] Stripe read failed permanently; treating as not found', { call, id, type, code, message });
    return null;
  }
}

function isPermanentStripeError(err: unknown): boolean {
  const { type, code } = (err ?? {}) as { type?: string; code?: string };
  if (type === 'StripePermissionError') return true;
  return type === 'StripeInvalidRequestError' && code === 'resource_missing';
}

/**
 * Out-of-order recovery for the client_reference_id flow. Stripe doesn't
 * order events, so invoice.paid or customer.subscription.created can land
 * before checkout.session.completed has stitched the customer. Read the
 * customer's completed Checkout Sessions and stitch now, as that event
 * will; its own stitch is then a no-op. Not for renewal invoices (see
 * RENEWAL_BILLING_REASONS).
 *
 * Answering non-2xx to wait for a redelivery instead would fail most
 * deliveries: on a self-host, every customer no partner referred lands
 * here too, and never resolves. A transient Stripe error propagates as a
 * 500, so Stripe redelivers the event; a permanent one reads as no
 * sessions (stripeReadOrNull).
 */
async function stitchFromCompletedCheckouts(
  trx: Knex.Transaction,
  source: BrandStripeSource,
  tenantId: string,
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null,
): Promise<string | null> {
  if (!customer || !source.brandAccount) return null;
  if (typeof customer !== 'string' && 'deleted' in customer && customer.deleted) return null;
  const customerId = typeof customer === 'string' ? customer : customer.id;

  const sessions = await stripeReadOrNull('checkout.sessions.list', customerId, () =>
    source.stripe.checkout.sessions.list({ customer: customerId, status: 'complete', limit: 10 }),
  );
  if (!sessions) return null;
  let stitched = false;
  for (const session of sessions.data) {
    if (!session.client_reference_id) continue;
    if (await stitchCheckoutCustomer(trx, tenantId, session.client_reference_id, customerId)) stitched = true;
  }
  return stitched ? customerId : null;
}

/**
 * Auto-redeem any OpenPartner Coupons referenced by discount codes on
 * the event. Runs BEFORE the standard event mapping — synthesizes the
 * Click + Identity for the customer so the next attribution pass
 * credits the partner. Returns what matched, or null.
 *
 * Stripe events that carry discount codes:
 *   - checkout.session.completed / async_payment_succeeded (session.discounts;
 *     total_details.breakdown when we read the session back)
 *   - invoice.paid (invoice.discounts + total_discount_amounts, which
 *     arrive as bare ids, so we read the invoice back)
 *
 * Brand accounts only (source.brandAccount): a single-tenant self-host's
 * own account, or a hosted brand's account connected through the Stripe
 * App — where these are the brand's own checkouts and invoices. On
 * /webhooks/stripe anywhere else they're OpenPartner's billing account,
 * where a brand paying for its own plan with a code that happens to equal
 * one of its partner coupons would otherwise credit the brand's
 * subscription to the partner, permanently. Nothing is read from Stripe
 * there either.
 *
 * A discount matches a partner coupon by its PromotionCode id
 * (Coupon.stripePromotionCodeId, no Stripe read), else by the
 * customer-facing promotion_code.code, else by the Stripe Coupon id —
 * brands setting their Stripe Coupon IDs to match OpenPartner codes works
 * that way. A match by string holds only when that promo or coupon was
 * meant for the partner's code (findCouponByDiscountCode).
 */
async function maybeRedeemStripeCoupons(
  trx: Knex.Transaction,
  source: BrandStripeSource,
  event: Stripe.Event,
  tenantId: string,
): Promise<RedeemedCoupons | null> {
  if (!source.brandAccount) return null;
  const { stripe } = source;
  const obj = event.data.object as unknown as Record<string, unknown>;
  const ts = new Date(event.created * 1000);

  // Customer ID — same shape across the event types we handle. A guest
  // Checkout (payment mode, no Customer) falls back to the prefilled email.
  const customerId = extractCustomerId(obj as { customer?: unknown; id?: string; object?: string });
  const guestEmail = typeof obj.customer_email === 'string' ? obj.customer_email : null;
  if (!customerId && !guestEmail) return null;

  let userId: string | null = null;
  let merchantSet = false;
  let firstStitch = false;
  const codes: string[] = [];
  for (const d of await collectDiscounts(stripe, event)) {
    const coupon =
      (await findCouponByPromotionCodeId(trx, tenantId, d)) ?? (await findCouponByDiscountCode(trx, stripe, tenantId, d));
    if (!coupon || codes.includes(coupon.code)) continue;
    if (!userId) {
      userId = customerId ? await couponUserId(stripe, customerId) : guestEmail!;
      merchantSet = customerId != null && userId !== customerId;
      // As at a cref checkout: lock a merchant-set userId before the
      // stitch, so a concurrent delivery for this user sees our Identity
      // or has committed the Event the backlog pass below picks up. A cus_
      // or guest-email user isn't locked here: the redemption only adds a
      // new synthetic Click and its Identity, rows nobody else can be
      // holding, and this delivery may go on to lock a merchant userId
      // for the same customer (subscription metadata), which would take
      // two customer locks in an order of its own.
      if (merchantSet) await lockMerchantUser(trx, tenantId, userId);
    }
    const { reused } = await ensureCouponClickAndIdentity(trx, tenantId, coupon, userId, ts);
    if (!reused) firstStitch = true;
    codes.push(coupon.code);
  }
  if (!userId) return null;
  // Events that beat this stitch (customer.created's signup) were recorded
  // under the merchant's id with no click to credit.
  if (merchantSet && firstStitch) await attributeUnattributedEvents(trx, tenantId, userId);
  return { userId, merchantSet, codes };
}

/**
 * The userId to key a coupon's Identity on: the one this customer's
 * revenue events resolve to (resolveUserIdFromCustomer), so they credit
 * the coupon's partner. That's the customer's openpartner_user_id metadata
 * when set, else the cus_ id. A cref checkout stitches its click to the
 * same id (mapStripeEvent).
 */
async function couponUserId(stripe: Stripe, customerId: string): Promise<string> {
  const customer = await stripeReadOrNull('customers.retrieve', customerId, () =>
    stripe.customers.retrieve(customerId),
  );
  return (customer && !customer.deleted && customer.metadata?.openpartner_user_id) || customerId;
}

/** The parts of a Stripe PromotionCode or Coupon a string match is judged
 *  on (discountMadeForCoupon). */
interface StripeDiscountObject {
  id: string;
  created?: number;
  metadata?: Record<string, string> | null;
}

interface DiscountRef {
  id?: string;
  coupon?: string | StripeDiscountObject | null;
  promotion_code?: string | (StripeDiscountObject & { code?: string }) | null;
  // Discount objects name their coupon here (API 2025-03-31 onward).
  source?: { coupon?: string | StripeDiscountObject | null } | null;
}

/**
 * The event's discounts, read back from Stripe when the payload doesn't
 * carry them. Webhook payloads expand nothing: an Invoice's discounts are
 * bare di_ ids (and a Discount can't be fetched by id), and a Checkout
 * Session's total_details.breakdown is only returned on request. Only an
 * object that actually discounted something is read back.
 *
 * The invoice read expands each discount's PromotionCode too, so its code
 * needs no further read. The session's breakdown can't: that path
 * (total_details.breakdown.discounts.discount.promotion_code) is past
 * Stripe's four-level expand limit, so those match on the PromotionCode id
 * (findCouponByPromotionCodeId) or read it (resolveDiscountCode).
 *
 * A transient Stripe error propagates as a 500, so Stripe redelivers the
 * event; a permanent one reads as no discounts (stripeReadOrNull) and the
 * event is processed without a redemption.
 */
async function collectDiscounts(stripe: Stripe, event: Stripe.Event): Promise<DiscountRef[]> {
  const inPayload = extractDiscounts(event.data.object);
  if (inPayload.length > 0) return inPayload;

  if (event.type === 'invoice.paid') {
    const invoice = event.data.object as Stripe.Invoice;
    if (!invoice.id || !invoiceCarriesDiscount(invoice)) return [];
    const invoiceId = invoice.id;
    const full = await stripeReadOrNull('invoices.retrieve', invoiceId, () =>
      stripe.invoices.retrieve(invoiceId, {
        expand: ['discounts.promotion_code', 'total_discount_amounts.discount.promotion_code'],
      }),
    );
    return full ? extractDiscounts(full) : [];
  }
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    const session = event.data.object as Stripe.Checkout.Session;
    if (!((session.total_details?.amount_discount ?? 0) > 0)) return [];
    const full = await stripeReadOrNull('checkout.sessions.retrieve', session.id, () =>
      stripe.checkout.sessions.retrieve(session.id, { expand: ['total_details.breakdown'] }),
    );
    return full ? extractDiscounts(full) : [];
  }
  return [];
}

/** Does the invoice list any discount, even as a bare id? Invoice-level
 *  discounts are in `discounts`; total_discount_amounts also covers
 *  line-item ones. */
function invoiceCarriesDiscount(invoice: Stripe.Invoice): boolean {
  return (invoice.discounts?.length ?? 0) > 0 || (invoice.total_discount_amounts?.length ?? 0) > 0;
}

/** Discount objects on a Checkout Session or Invoice. Bare ids are skipped
 *  (collectDiscounts reads those back), and a discount listed twice is
 *  returned once. */
function extractDiscounts(object: unknown): DiscountRef[] {
  const obj = object as Record<string, unknown>;
  const out: DiscountRef[] = [];
  const add = (d: unknown) => {
    if (typeof d !== 'object' || d === null) return;
    const ref = d as DiscountRef;
    if (ref.id && out.some((o) => o.id === ref.id)) return;
    out.push(ref);
  };

  // Checkout Session and Invoice: discounts. Invoice: total_discount_amounts.
  if (Array.isArray(obj.discounts)) obj.discounts.forEach(add);
  if (Array.isArray(obj.total_discount_amounts)) {
    for (const item of obj.total_discount_amounts as Array<{ discount?: unknown }>) add(item.discount);
  }
  // Checkout Session: total_details.breakdown.discounts.
  const totalDetails = obj.total_details as
    | { breakdown?: { discounts?: Array<{ discount?: unknown }> } | null }
    | null
    | undefined;
  for (const item of totalDetails?.breakdown?.discounts ?? []) add(item.discount);
  return out;
}

/**
 * The partner coupon whose Stripe PromotionCode this discount applied,
 * matched by id with no Stripe read. Coupons minted with a customer reward
 * record it (provisionCustomerReward); their Stripe Coupon ids are
 * auto-generated, so the coupon-id fallback in resolveDiscountCode never
 * matches them.
 */
async function findCouponByPromotionCodeId(
  trx: Knex.Transaction,
  tenantId: string,
  d: DiscountRef,
): Promise<CouponRow | null> {
  const id = typeof d.promotion_code === 'string' ? d.promotion_code : d.promotion_code?.id;
  if (!id) return null;
  const row = await trx<CouponRow>(TABLES.Coupon)
    .where({ tenantId, stripePromotionCodeId: id })
    .whereNull('deactivatedAt')
    .first();
  return row ?? null;
}

/**
 * The partner coupon a discount names by string: its promotion code's
 * customer-facing code, else its Stripe Coupon id (resolveDiscountCode).
 *
 * A string alone doesn't make the discount the partner's. A partner code
 * minted while the brand's Stripe was out of reach (on hosted, before the
 * Stripe App connect), or before codes were checked at all, was never
 * checked against it, so it can equal a
 * promo the brand already runs, a sitewide WELCOME10, and would be
 * credited with every order using it. The match holds only when the brand
 * meant that promo or coupon for the code (discountMadeForCoupon).
 * Otherwise the discount credits no partner, as an unknown code wouldn't.
 */
async function findCouponByDiscountCode(
  trx: Knex.Transaction,
  stripe: Stripe,
  tenantId: string,
  d: DiscountRef,
): Promise<CouponRow | null> {
  const found = await resolveDiscountCode(stripe, d);
  if (!found) return null;
  const coupon = await findCouponByCode(trx, tenantId, found.code);
  if (!coupon) return null;
  if (await discountMadeForCoupon(stripe, coupon, found)) return coupon;
  console.warn("[stripe-webhook] a discount matches a partner code by string but is the brand's own promo; not credited", {
    tenantId,
    couponId: coupon.id,
    code: coupon.code,
    stripeObject: 'promotionCode' in found ? found.promotionCode.id : stripeObjectId(found.coupon),
  });
  return null;
}

/** A discount's customer-facing code and the Stripe object it is: the
 *  PromotionCode as read, else the Coupon whose id is the code, by id or
 *  as the payload carried it. */
type DiscountCode =
  | { code: string; promotionCode: StripeDiscountObject }
  | { code: string; coupon: string | StripeDiscountObject };

async function resolveDiscountCode(stripe: Stripe, d: DiscountRef): Promise<DiscountCode | null> {
  // Prefer the customer-facing PromotionCode string.
  if (d.promotion_code) {
    if (typeof d.promotion_code === 'object' && d.promotion_code.code) {
      return { code: d.promotion_code.code, promotionCode: d.promotion_code };
    }
    const id = typeof d.promotion_code === 'string' ? d.promotion_code : d.promotion_code.id;
    // A transient failure is a 500, so Stripe redelivers the event rather
    // than dropping the redemption for good.
    const promo = await stripeReadOrNull('promotionCodes.retrieve', id, () => stripe.promotionCodes.retrieve(id));
    if (promo?.code) return { code: promo.code, promotionCode: promo };
  }
  // Fallback: the Coupon's Stripe ID, for brands who set their Stripe
  // Coupon IDs to match OpenPartner codes.
  const coupon = d.coupon ?? d.source?.coupon;
  if (coupon) return { code: stripeObjectId(coupon), coupon };
  return null;
}

/**
 * Did the brand mean this promotion code or coupon for the partner code it
 * names?
 *
 *   - A promotion code we created for that code: metadata source
 *     'openpartner' and openpartner_code (provisionCustomerReward). Also
 *     one whose id the Coupon row doesn't hold, such as one minted under an
 *     earlier connection.
 *   - Anything, when the brand's admin typed the code (Coupon.brandChosen):
 *     mapping a promo the brand already runs onto a partner is theirs to
 *     do (routes/coupons.ts).
 *   - Otherwise, one created no earlier than the partner's code: the brand
 *     made it for that code. That's the setup the portal asks for when we
 *     can't mint the promo ("create a promotion code with the same
 *     string"), and a self-host brand setting a Stripe Coupon id to match.
 *
 * Anything older is the brand's own promo, which the code merely shadows:
 * the mint-time check (codeExistsInStripe) refuses exactly those codes
 * whenever it can reach the brand's Stripe. Compared in whole seconds,
 * Stripe's resolution. A coupon the payload names by id is read back
 * (transient failure: a 500, so Stripe redelivers; permanent: no match).
 */
async function discountMadeForCoupon(stripe: Stripe, coupon: CouponRow, found: DiscountCode): Promise<boolean> {
  if ('promotionCode' in found) {
    const meta = found.promotionCode.metadata;
    if (meta?.source === 'openpartner' && meta.openpartner_code?.toLowerCase() === coupon.code.toLowerCase()) return true;
  }
  if (coupon.brandChosen) return true;
  const object = 'promotionCode' in found ? found.promotionCode : await stripeCouponObject(stripe, found.coupon);
  if (typeof object?.created !== 'number') return false;
  return object.created >= Math.floor(coupon.createdAt.getTime() / 1000);
}

async function stripeCouponObject(stripe: Stripe, coupon: string | StripeDiscountObject): Promise<StripeDiscountObject | null> {
  if (typeof coupon === 'object' && typeof coupon.created === 'number') return coupon;
  const id = stripeObjectId(coupon);
  return stripeReadOrNull('coupons.retrieve', id, () => stripe.coupons.retrieve(id));
}

function stripeObjectId(object: string | { id: string }): string {
  return typeof object === 'string' ? object : object.id;
}
