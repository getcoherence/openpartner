import type { Knex } from 'knex';
import type { PartnerRow, PayoutMethod, PayoutRailPreference } from '@openpartner/db';
import { stripe, type OpenPartnerMode } from './stripe.js';
import { fundingEnabled } from './funding/state.js';
import { getFundingAuthorization } from './funding/reserve.js';
import { brandStripeOffered, onboardingBrandStripe } from './brand-stripe.js';

/**
 * Which rail a partner's payout goes out on, from the tenant's rail
 * preference:
 *   auto            (legacy) stripe_connect if a Connect account exists, else manual
 *   stripe_connect  always stripe_connect — partners without a Connect
 *                   account get a 'failed' payout with a clear error
 *                   instead of silently being paid manually
 *   manual          force manual — operator handles all transfers off-platform
 *
 * Shared by the planner (payouts.ts) and the compliance-hold listing
 * (sanctions-screening.ts), which reports whether a hold stops a payout
 * or only warns about one the brand sends itself.
 */
export function resolvePayoutMethod(
  railPreference: PayoutRailPreference,
  partner: Pick<PartnerRow, 'stripeConnectAccountId'>,
): PayoutMethod {
  if (railPreference === 'manual') return 'manual';
  if (railPreference === 'stripe_connect') return 'stripe_connect';
  return partner.stripeConnectAccountId ? 'stripe_connect' : 'manual';
}

/** `Partner.metadata.stripe`: what Stripe last said about the partner's
 *  connected account (routes/stripe-webhook.ts, `account.updated`). */
export interface PartnerStripeReadiness {
  /** The account this describes. Absent on rows written before it was
   *  recorded. */
  accountId?: string;
  chargesEnabled?: boolean;
  payoutsEnabled?: boolean;
  detailsSubmitted?: boolean;
  /** `created` of the event it came from, in seconds. */
  eventCreated?: number;
  /** The Stripe account this connected account belongs to, when that is a
   *  brand's own (brand-stripe.ts). Absent = the instance's account. */
  sourceAccountId?: string;
  /** The country the partner gave when onboarding under a brand's
   *  account. */
  country?: string;
  updatedAt?: string;
}

/**
 * Whether a transfer may go to the partner's connected account: the account
 * is linked and Stripe has said payouts are enabled on *that* account.
 *
 * Stripe accepts a transfer to an account nobody has onboarded, so this is
 * the only gate. The readiness is tied to the account id because it is
 * stored beside it, not on it: if the id ever changes, what was true of the
 * old account says nothing about the new one.
 */
export function connectAccountReady(partner: Pick<PartnerRow, 'stripeConnectAccountId' | 'metadata'>): boolean {
  if (!partner.stripeConnectAccountId) return false;
  const readiness = (partner.metadata as { stripe?: PartnerStripeReadiness } | null)?.stripe;
  if (readiness?.payoutsEnabled !== true) return false;
  return readiness.accountId === undefined || readiness.accountId === partner.stripeConnectAccountId;
}

/** Whether the partner's connected account belongs to `sourceAccountId`
 *  (a brand's own Stripe account). An account onboarded under any other
 *  account can't be paid from this one. */
export function connectAccountUnder(
  partner: Pick<PartnerRow, 'stripeConnectAccountId' | 'metadata'>,
  sourceAccountId: string,
): boolean {
  if (!partner.stripeConnectAccountId) return false;
  const readiness = (partner.metadata as { stripe?: PartnerStripeReadiness } | null)?.stripe;
  return readiness?.accountId === partner.stripeConnectAccountId && readiness.sourceAccountId === sourceAccountId;
}

/**
 * Whether a Connect payout for a tenant in this billing mode has to go
 * through hosted funding (payouts.ts, "HOSTED CONNECT = FUNDED FLOW OR
 * NOTHING"). On self-host the platform account is the brand's own Stripe,
 * so a transfer spends the brand's money; on hosted it would spend the
 * platform's. The env var is the operator's deliberate override.
 */
export function connectNeedsFunding(mode: OpenPartnerMode): boolean {
  return mode !== 'selfhost' && process.env.OPENPARTNER_ALLOW_UNFUNDED_CONNECT_PAYOUTS !== '1';
}

/**
 * Whether this brand can pay partners through Stripe Connect at all, so
 * the partner portal only offers Connect where a connected account would
 * get paid. No when Stripe isn't configured or the brand pays manually;
 * on hosted, only once funding is on and the brand has authorized it.
 * Otherwise runPayouts refuses the transfer and the commissions sit
 * approved while the partner waits on a payout that never comes.
 */
export async function connectPayoutsAvailable(
  db: Knex,
  tenantId: string,
  railPreference: PayoutRailPreference,
  mode: OpenPartnerMode,
): Promise<boolean> {
  if (railPreference === 'manual') return false;
  // A hosted brand paying from its own Stripe account (brand-stripe.ts).
  if (mode !== 'selfhost' && (await brandStripeOffered()) && (await onboardingBrandStripe(db, tenantId))) return true;
  if (!stripe) return false;
  if (!connectNeedsFunding(mode)) return true;
  return fundingEnabled() && (await getFundingAuthorization(db, tenantId)) !== null;
}
