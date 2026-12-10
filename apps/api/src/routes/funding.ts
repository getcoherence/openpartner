/**
 * Funding authorization gate — spec §10/§12 (brand surface).
 *
 * Before any batch can charge a brand, the brand must have BOTH accepted
 * the funding terms and completed a bank-debit SetupIntent (us_bank_account
 * — the ACH-first launch rail; card is counsel-gated). The flow uses
 * Stripe Checkout in setup mode, matching the existing subscription
 * checkout UX: redirect out, mandate + bank verification handled by
 * Stripe, redirect back, /complete verifies the live session and writes
 * the HostedFundingAuthorization row.
 *
 * Revocation stops NEW batches only — money already reserved or in flight
 * follows the state machine to its terminal state.
 *
 * None of it is offered until HOSTED_FUNDING_ENABLED is on. Authorizing
 * early saved a real ACH mandate against funding terms that aren't
 * published until launch, from a card that read as if funding were live.
 * With the flag off, setup and completion refuse, and the Billing card
 * stays hidden unless the tenant already has an authorization or batches
 * to show, so revoke keeps working.
 */

import { onboardingBrandStripe } from '../brand-stripe.js';
import { Router } from 'express';
import { z } from '../zod.js';
import type Stripe from 'stripe';
import { TABLES, type HostedFundingBatchRow } from '@openpartner/db';
import { requireAdmin, requireAuth } from '../auth.js';
import { requireStripe } from '../stripe.js';
import { tenantOf } from '../tenancy.js';
import { getTenantBillingState } from '../billing-plan.js';
import { fundingEnabled, FUNDING_TERMS_VERSION, minorToMajorString, payoutLockKey } from '../funding/state.js';
import { getFundingAuthorization } from '../funding/reserve.js';
import { ulid } from 'ulid';

export const fundingRouter = Router();

const FUNDING_NOT_ENABLED = {
  error: 'funding_not_enabled',
  detail:
    'Commission funding isn’t available yet. Until it is, pay partners on the manual rail (Settings → Payout settings → Manual).',
};

/**
 * Map an internal `failureReason` onto a stable, brand-safe code. Unknown
 * reasons collapse to 'needs_review' rather than being echoed — the point
 * is to say what the admin can DO, not to expose our state machine.
 */
function attentionCodeOf(reason: string | null): string | null {
  if (!reason) return null;
  if (reason.startsWith('charge.refunded')) return 'funding_charge_refunded';
  if (reason.startsWith('charge.dispute')) return 'funding_charge_disputed';
  if (reason.startsWith('reconcile_detected')) return 'funding_charge_refunded';
  if (reason.startsWith('orphan_payment_intent')) return 'needs_review';
  if (reason.startsWith('payment_won_but_unverifiable')) return 'needs_review';
  if (reason.includes('timeout') || reason.includes('retries_exhausted')) return 'funding_timed_out';
  if (reason === 'authorization_missing_or_revoked') return 'authorization_revoked';
  if (reason === 'no_stripe_customer') return 'billing_not_set_up';
  return 'needs_review';
}

fundingRouter.get('/billing/funding', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const state = await getTenantBillingState(db, tenantId);
  if (state.mode === 'selfhost') {
    return res.json({ available: false, reason: 'selfhost' });
  }
  const auth = await getFundingAuthorization(db, tenantId);
  const batches = (await db(TABLES.HostedFundingBatch)
    .where({ tenantId })
    .orderBy('createdAt', 'desc')
    .limit(10)) as HostedFundingBatchRow[];
  const enabled = fundingEnabled();
  if (!enabled && !auth && batches.length === 0) {
    return res.json({ available: false, reason: 'not_enabled' });
  }
  res.json({
    available: true,
    enabled,
    termsVersion: FUNDING_TERMS_VERSION,
    currency: 'usd',
    authorization: auth
      ? {
          acceptedAt: auth.acceptedAt,
          termsVersion: auth.termsVersion,
          paymentMethodType: auth.paymentMethodType,
        }
      : null,
    batches: batches.map((b) => ({
      id: b.id,
      status: b.status,
      currency: b.currency,
      principal: minorToMajorString(b.principalMinor, b.currency),
      grossCharge: minorToMajorString(b.grossChargeMinor, b.currency),
      residual: minorToMajorString(b.residualMinor ?? 0, b.currency),
      createdAt: b.createdAt,
      fundedAt: b.fundedAt,
      settledAt: b.settledAt,
      // NORMALIZED, not the raw column. `failureReason` carries raw
      // Stripe error text, internal state-machine reasons and Stripe
      // object ids (`orphan_payment_intent:pi_…`) — an internal contract
      // that shouldn't leak into a brand-facing surface. But dropping it
      // entirely left a brand admin with "something is wrong, ask someone
      // with log access", so it maps to a small closed set of codes they
      // can act on. Raw detail stays in the logs for operators.
      needsAttention: !!b.failureReason,
      attentionCode: attentionCodeOf(b.failureReason),
    })),
  });
});

const setupSchema = z.object({
  successUrl: z.string().url(),
  cancelUrl: z.string().url(),
  /** Explicit terms acceptance — the portal checkbox. Must match the
   *  current version so stale UI can't record acceptance of terms the
   *  admin never saw. */
  termsVersion: z.literal(FUNDING_TERMS_VERSION),
});

fundingRouter.post('/billing/funding/setup', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const state = await getTenantBillingState(db, tenantId);
  if (state.mode === 'selfhost') return res.status(400).json({ error: 'no_billing_in_selfhost' });
  if (!fundingEnabled()) return res.status(409).json(FUNDING_NOT_ENABLED);
  // The two hosted rails never both hold a brand's commissions
  // (docs/brand-stripe-payouts.md). A brand paying from its own Stripe
  // disconnects that first.
  if (await onboardingBrandStripe(db, tenantId)) {
    return res.status(409).json({ error: 'brand_stripe_connected', detail: 'This brand pays partners from its own Stripe account. Disconnect it before setting up commission funding.' });
  }
  if (!state.stripeCustomerId || !state.stripeSubscriptionId) {
    return res.status(409).json({
      error: 'subscription_required',
      detail: 'Activate a plan before setting up commission funding.',
    });
  }
  const body = setupSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'invalid_body', detail: body.error.flatten() });

  const principal = req.principal;
  // Null = authorized via the env operator key (no Admin row exists).
  const adminId = principal && 'adminId' in principal ? principal.adminId : null;

  const stripe = requireStripe();
  const session = await stripe.checkout.sessions.create({
    mode: 'setup',
    customer: state.stripeCustomerId,
    // ACH-first launch (spec §12): bank debit only. Do NOT add 'card'
    // here without reading §12 — the card fee path is counsel-gated.
    payment_method_types: ['us_bank_account'],
    success_url: body.data.successUrl,
    cancel_url: body.data.cancelUrl,
    metadata: {
      openpartner_tenant_id: tenantId,
      ...(adminId ? { openpartner_admin_id: adminId } : {}),
      openpartner_funding_terms: body.data.termsVersion,
    },
  });
  res.json({ url: session.url });
});

fundingRouter.post('/billing/funding/complete', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  // A setup started before the flag was pulled records nothing.
  if (!fundingEnabled()) return res.status(409).json(FUNDING_NOT_ENABLED);
  // The two hosted rails never both hold a brand's commissions
  // (docs/brand-stripe-payouts.md). A brand paying from its own Stripe
  // disconnects that first.
  if (await onboardingBrandStripe(db, tenantId)) {
    return res.status(409).json({ error: 'brand_stripe_connected', detail: 'This brand pays partners from its own Stripe account. Disconnect it before setting up commission funding.' });
  }
  const body = z.object({ sessionId: z.string().min(1) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'invalid_body', detail: body.error.flatten() });

  const stripe = requireStripe();
  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.retrieve(body.data.sessionId, {
      expand: ['setup_intent'],
    });
  } catch {
    return res.status(404).json({ error: 'session_not_found' });
  }
  // The session id arrives via redirect query param — verify it is OUR
  // session for THIS tenant and actually completed before trusting it.
  if (session.metadata?.openpartner_tenant_id !== tenantId) {
    return res.status(403).json({ error: 'session_tenant_mismatch' });
  }
  if (session.status !== 'complete') {
    return res.status(409).json({ error: 'session_incomplete', status: session.status });
  }
  const si = typeof session.setup_intent === 'object' ? session.setup_intent : null;
  const paymentMethodId =
    si && typeof si.payment_method === 'string'
      ? si.payment_method
      : si && si.payment_method && typeof si.payment_method === 'object'
        ? si.payment_method.id
        : null;
  if (!si || si.status !== 'succeeded' || !paymentMethodId) {
    return res.status(409).json({ error: 'setup_incomplete', status: si?.status ?? 'missing' });
  }

  const termsVersion = session.metadata?.openpartner_funding_terms ?? FUNDING_TERMS_VERSION;
  // Metadata round-trips through Stripe — re-verify the admin still
  // exists rather than trusting it into the FK.
  const claimedAdminId = session.metadata?.openpartner_admin_id ?? null;
  const adminRow = claimedAdminId
    ? await db(TABLES.Admin).where({ id: claimedAdminId }).first(['id'])
    : null;
  const adminId = adminRow ? claimedAdminId : null;

  // One live authorization per tenant (unique tenantId, revoked rows
  // deleted on replace) — completing setup again rotates the mandate.
  // Under the tenant's payout lock, the one connecting a brand's own
  // Stripe takes, and re-checked inside it: of a funding setup and a
  // Stripe connection racing each other exactly one is recorded.
  // The lock is WAITED for: Checkout has already succeeded, and answering
  // "busy" would drop a mandate the admin just gave.
  const refused = await db.transaction(async (trx): Promise<'brand_stripe_connected' | null> => {
    const [classId, objId] = payoutLockKey(tenantId);
    await trx.raw('select pg_advisory_xact_lock(?, ?)', [classId, objId]);
    if (await onboardingBrandStripe(trx, tenantId)) return 'brand_stripe_connected';
    await trx(TABLES.HostedFundingAuthorization).where({ tenantId }).del();
    await trx(TABLES.HostedFundingAuthorization).insert({
      id: ulid(),
      tenantId,
      adminId,
      termsVersion,
      stripePaymentMethodId: paymentMethodId,
      paymentMethodType: 'us_bank_account',
      acceptedAt: new Date(),
      revokedAt: null,
    });
    return null;
  });
  if (refused) {
    return res.status(409).json({ error: refused, detail: 'This brand pays partners from its own Stripe account. Disconnect it before setting up commission funding.' });
  }

  const auth = await getFundingAuthorization(db, tenantId);
  res.json({ ok: true, authorization: { acceptedAt: auth!.acceptedAt, termsVersion: auth!.termsVersion } });
});

fundingRouter.post('/billing/funding/revoke', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const updated = await db(TABLES.HostedFundingAuthorization)
    .where({ tenantId })
    .whereNull('revokedAt')
    .update({ revokedAt: new Date() });
  if (updated === 0) return res.status(404).json({ error: 'no_active_authorization' });
  // In-flight batches follow the state machine to terminal states; only
  // NEW reservations stop (runPayouts checks the live authorization).
  res.json({ ok: true, revoked: true });
});
