/**
 * Row types matching the initial schema migration 1:1.
 *
 * These are the canonical on-the-wire shapes for export/import too — keeping
 * them close to the migration columns is what makes round-trip portability
 * between hosted and self-hosted tractable. If you add a column, update both.
 */

import type { CommissionProductRef } from './event-products.js';

/**
 * Tenant: the top-level isolation boundary in multi-tenant deployments.
 * In single-tenant (self-host) mode, every row's tenantId is the seeded
 * 'default' tenant, so the same code paths work without changes.
 */
export interface TenantRow {
  id: string;
  slug: string;
  displayName: string;
  status: 'active' | 'suspended' | 'cancelled';
  /** Brand-review decision, orthogonal to billing `status`. New signups
   *  land 'pending' and can configure but not go live (router serves no
   *  clicks, partner onboarding is 403-gated) until a platform operator
   *  approves. 'rejected' brands are also status='suspended' (fully dark).
   *  Existing/seeded/self-host tenants backfilled to 'approved'. See
   *  migration 20260712000000_tenant_approval + approval-gate.ts. */
  approvalStatus: 'pending' | 'approved' | 'rejected';
  /** Rejection reason / review note, shown in the ops console + optionally
   *  emailed to the brand on rejection. Null until reviewed. */
  approvalReason: string | null;
  /** When the last approve/reject/reinstate decision was made. */
  reviewedAt: Date | null;
  /** Email of the platform operator who made the last decision. */
  reviewedByEmail: string | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  customDomain: string | null;
  /** White-label entitlement (provisioned flag). When true AND on an
   *  entitling billing state, the portal drops all OpenPartner platform
   *  branding. See apps/api/src/white-label.ts. Hosted-only; DESIGNED to
   *  be inert on self-hosted import, though `Tenant` is not yet in the
   *  export bundle (docs/data-portability.md). */
  whiteLabel: boolean;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  suspendedAt: Date | null;
  pendingDeletionAt: Date | null;
  deletionReason: string | null;
  /** Set on the FIRST successful coupon redemption (any path). Used to
   *  gate large coupon mints behind a "you've actually wired up the
   *  /coupons/redeem integration" check. Null = never verified. */
  couponIntegrationVerifiedAt: Date | null;
  /** When the brand first passed a test click through to identify
   *  (apps/api/src/tracking-verification.ts). Null = never. */
  trackingTestPassedAt: Date | null;
  /** Public URL for the tenant's brand logo, set via the upload endpoint.
   *  Null when the brand hasn't uploaded one — UI falls back to text. */
  logoUrl: string | null;
  /** Browser-tab icon, distinct from the logo (square mark vs lockup).
   *  Null = fall back to logoUrl, then a generated monogram. */
  faviconUrl: string | null;
  /** Per-tenant billing tier. Null = legacy tenant predating per-tenant
   *  pricing (resolver falls back to OPENPARTNER_MODE). 'enterprise' has
   *  no Stripe subscription; billed out of band. */
  billingPlan: BillingPlan | null;
  /** Trial expiry. Null when no trial (legacy / enterprise) or when the
   *  trial has already converted to a paid subscription. */
  trialEndsAt: Date | null;
  /** When the tenant first activated a trial. Set on the first
   *  checkout.session.completed that includes a trial period; never
   *  cleared. Used to refuse second-and-later trials so a user can't
   *  trial-loop by cancelling and re-subscribing. */
  firstTrialActivatedAt: Date | null;
  /** Payout rail preference. Null = 'auto' (legacy: pick per-partner at
   *  payout time). See migration 20260622000000_tenant_payout_settings. */
  payoutRailPreference: PayoutRailPreference | null;
  /** Minimum (partner, currency) balance to issue a payout, in hundredths
   *  of a unit of `defaultCurrency`. Balances in other currencies have no
   *  minimum. Null or 0 = no threshold (legacy: pay any amount). */
  payoutThresholdCents: number | null;
  /** The brand's own currency, ISO 4217 upper case. Conversions that
   *  arrive without a currency are stored in it, and the portal formats
   *  currency-less amounts in it. Defaults to USD. */
  defaultCurrency: string;
  /** How often payouts run for this tenant. Null = 'weekly' (legacy:
   *  every Monday). */
  payoutCadence: PayoutCadence | null;
  /** Hex brand color partners see in the portal. Null = fall back to the
   *  default accent. See migration 20260623000000_brand_resources. */
  brandColor: string | null;
  /** Optional URL to a public terms page for this brand's partner
   *  program. Rendered as a footer link in the partner portal. */
  programTermsUrl: string | null;
}

export type BrandAssetKind = 'image' | 'document' | 'snippet';
export const BRAND_ASSET_KINDS: readonly BrandAssetKind[] = ['image', 'document', 'snippet'];

/**
 * Per-tenant marketing asset partners can pull from in the portal.
 * Image/document have a `url` pointing at object storage; snippet has a
 * `body` of inline text. The DB CHECK constraint enforces the xor.
 */
export interface BrandAssetRow {
  id: string;
  tenantId: string;
  kind: BrandAssetKind;
  label: string;
  description: string | null;
  url: string | null;
  body: string | null;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

export type PortalDomainStatus = 'pending' | 'verified' | 'failed';
export type PortalDomainEdgeKind = 'do_native' | 'droplet';

/**
 * White-label custom-domain registration (sidecar table — exported like
 * every other table, but carries hosted-edge semantics that are inert on
 * self-hosted import; a self-hosted instance re-derives its own edge).
 * See migration 20260702000000_portal_custom_domain.
 */
export interface PortalCustomDomainRow {
  id: string;
  tenantId: string;
  /** Globally unique host (e.g. "portal.xispark.com"). */
  domain: string;
  /** Hex token the customer publishes as `_openpartner.<domain>` TXT
   *  (`openpartner-verify=<token>`). Rotated on registration and on every
   *  failed (re-)verification cycle. */
  verificationToken: string;
  /** Not terminal — the re-verification job demotes verified → failed when
   *  the TXT proof disappears. */
  status: PortalDomainStatus;
  edgeKind: PortalDomainEdgeKind;
  verifiedAt: Date | null;
  lastCheckedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type BillingPlan = 'flex' | 'revshare' | 'enterprise';
export const BILLING_PLANS: readonly BillingPlan[] = ['flex', 'revshare', 'enterprise'];

export type PayoutRailPreference = 'auto' | 'stripe_connect' | 'manual';
export const PAYOUT_RAIL_PREFERENCES: readonly PayoutRailPreference[] = [
  'auto',
  'stripe_connect',
  'manual',
];

export type PayoutCadence = 'weekly' | 'biweekly' | 'monthly' | 'manual';
export const PAYOUT_CADENCES: readonly PayoutCadence[] = [
  'weekly',
  'biweekly',
  'monthly',
  'manual',
];

/** ID of the seeded default tenant — used in single-host mode and during migration backfills. */
export const DEFAULT_TENANT_ID = '01J0000000DEFAULTTENANT0000';

/**
 * Commission rules.
 *
 * A Campaign's commissionRule is an ARRAY of triggered sub-rules. One event can
 * fire multiple sub-rules (e.g., a `subscription_created` matches both a
 * first-sale bonus AND an every-event recurring rule), each producing its own
 * Commission row against the same Attribution.
 *
 * Triggers:
 *   every      — fires on every event whose type matches `eventType` (or every
 *                event if `eventType` is omitted; preserves single-rule behavior)
 *   first      — fires only on the FIRST event of `eventType` for this
 *                (partner, user) pair. "$200 first-sale bonus"-style payouts.
 *                "First" is the earliest attributed event by time, ties
 *                broken by Event id, and the rule pays at most once: an
 *                older event that arrives after a newer one has already
 *                been paid the first-time commission counts as subsequent.
 *                The Commission's `metadata.trigger` records which one was
 *                paid it (attribution.ts isFirstConversion).
 *   subsequent — fires on every event of `eventType` for this (partner, user)
 *                EXCEPT the first. Pairs with a `first` rule to express
 *                "50% on first invoice, 20% on every subsequent invoice"
 *                without the rules double-firing on event #1.
 *
 * recurringMonths caps how long a `recurring` rule keeps firing, measured from
 * the earliest attributed event (by time) of the rule's `eventType` for this
 * (partner, user). Null = indefinite.
 *
 * Wire format is a JSON array on Campaign.commissionRule. The
 * 20260520000000_compound_commission_rules migration backfilled pre-array rows
 * into 1-element arrays — `parseCommissionRule` in attribution.ts also tolerates
 * the legacy single-object shape so a half-applied migration can't break attribution.
 *
 * Slabs: a sub-rule may vary its rate with `bands` (the event's own value)
 * or `tiers` (the partner's attributed performance over a window), never
 * both. `value` stays the base rate either way, so a consumer that ignores
 * slabs still reads a valid rule. Full semantics: docs/commission-slabs.md.
 */
export type CommissionRuleTrigger = 'every' | 'first' | 'subsequent';

/** One step of a value band. Pays `value` when the event's value is
 *  strictly ABOVE `above` (and not above the next step's `above`). */
export interface CommissionBandLevel {
  above: number;
  /** Percent (20 = 20%) or fixed amount, per the sub-rule's `type`. */
  value: number;
}

/**
 * Value bands: the rate depends on the event's own value.
 *
 *   whole    — the whole event pays the rate of the band its value falls in
 *   marginal — tax-bracket style: each slice of the value pays its band's
 *              rate. Percent rules only.
 *
 * The sub-rule's `value` is the base band, from zero up to and including
 * levels[0].above. Thresholds are in the sub-rule's `currency` when set
 * (see CommissionSubRule.currency), else in the event's own currency.
 */
export interface CommissionBands {
  mode: 'whole' | 'marginal';
  /** 1–10 steps, `above` strictly ascending. */
  levels: CommissionBandLevel[];
}

/** One step of a performance tier. Applies once the partner's metric is
 *  AT LEAST `atLeast` (and below the next step's). */
export interface CommissionTierLevel {
  atLeast: number;
  value: number;
}

export type CommissionTierMetric = 'revenue' | 'conversions';
export type CommissionTierWindow = 'lifetime' | 'calendar_month' | 'rolling_days';

/**
 * Performance tiers: the rate depends on the partner's attributed
 * performance in this program over a window, measured from the raw
 * Attribution × Event history strictly BEFORE the event being accrued.
 * Not retroactive: the event that crosses a threshold pays the old rate;
 * later events pay the new one.
 *
 *   revenue     — Σ Event.value × Attribution.weight, events in the
 *                 threshold currency only
 *   conversions — Σ Attribution.weight (a 50/50 split counts half)
 *
 * Counts events of `eventType`, defaulting to the sub-rule's own eventType;
 * validation requires one of the two. calendar_month is the UTC month of
 * the event; rolling_days is the `windowDays` before it.
 */
export interface CommissionTiers {
  metric: CommissionTierMetric;
  window: CommissionTierWindow;
  /** Required for rolling_days. */
  windowDays?: number;
  eventType?: string;
  /** 1–10 steps, `atLeast` strictly ascending. */
  levels: CommissionTierLevel[];
}

export interface CommissionSubRule {
  trigger: CommissionRuleTrigger;
  /** Event-type filter. Required for `first`, optional for `every` (omit = all events). */
  eventType?: string;
  type: 'percent' | 'fixed';
  /** Percent: 20 means 20%. Fixed: an amount in `currency` (else the
   *  event's currency). With bands or tiers, the base rate (below the
   *  first threshold). */
  value: number;
  /** Currency of the rule's money amounts: a fixed value, and the
   *  thresholds of bands / revenue tiers. Unset = the event's currency.
   *  A fixed rule's Commission is booked in this currency (₹100 per lead
   *  is ₹100 whatever the event's currency); a percent rule's Commission
   *  is a share of the event's value, so it is in the event's currency.
   *  Nothing is converted. See docs/commission-slabs.md. */
  currency?: string;
  /** When true, the rule keeps firing on subsequent matching events
   *  (renewals), including renewals past the attribution window that
   *  Program.renewalsStayWithPartner carries. A rule without it pays
   *  only while the earning click is inside the window. Combined with
   *  recurringMonths to cap duration. */
  recurring?: boolean;
  /** Cap (in months) after the first attributed event of this type for
   *  the (partner, user) pair. Null/omitted = no cap. */
  recurringMonths?: number;
  bands?: CommissionBands;
  tiers?: CommissionTiers;
  /** Limit the rule to sales of these products: product or price ids,
   *  matched against the Event's `metadata.products`. A percent rule pays on
   *  those products' share of the sale; a fixed rule pays once per sale
   *  that includes one; `first` / `subsequent` and recurringMonths count
   *  only sales that include one. Omitted = every sale, products or not.
   *  See docs/product-commissions.md and event-products.ts. */
  products?: CommissionProductRef[];
}

export type CommissionRule = CommissionSubRule[];

/**
 * Customer-side reward (dual-sided incentives, Path A — coupon-based).
 *
 * Configured per-Campaign. When set, every auto-minted Coupon for that
 * Campaign also provisions a matching Stripe Coupon + PromotionCode so
 * the customer's discount applies automatically at checkout.
 *
 * Maps to Stripe's Coupon API:
 *   percent_off  → coupon.percent_off
 *   amount_off   → coupon.amount_off (cents) + currency
 *   free_months  → coupon.percent_off=100 + duration='repeating' + duration_in_months=value
 *
 * `duration` controls how many invoices the discount applies to. 'once' = first
 * invoice only, 'forever' = every invoice indefinitely, 'repeating' = first N
 * invoices (durationInMonths required).
 */
export type CustomerRewardType = 'percent_off' | 'amount_off' | 'free_months';
export type CustomerRewardDuration = 'once' | 'forever' | 'repeating';

export interface CustomerReward {
  type: CustomerRewardType;
  /** percent_off: 20 = 20%. amount_off: 20 = $20 (currency required).
   *  free_months: 1 = 1 free month (delivered as percent_off=100 over N months). */
  value: number;
  /** Required for amount_off. ISO 4217 lowercase, e.g. 'usd'. */
  currency?: string;
  /** Ignored for free_months (always treated as repeating). */
  duration: CustomerRewardDuration;
  /** Required when duration='repeating'. */
  durationInMonths?: number;
}

export type AttributionModel = 'last_click' | 'first_click' | 'linear' | 'position';

export type CommissionStatus = 'accrued' | 'approved' | 'paid' | 'reversed';

// partially_reversed / reversed are DERIVED from PayoutReversal rows
// (spec §4, finding 11) — never set except by the reversal handler.
export type PayoutStatus = 'pending' | 'paid' | 'failed' | 'partially_reversed' | 'reversed';

export type PayoutMethod = 'stripe_connect' | 'manual' | 'external';

export interface PartnerRow {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  stripeConnectAccountId: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  // null until the partner accepts their invite magic link
  activatedAt: Date | null;
  // non-null = admin has suspended the partner; sessions + future
  // attribution stop, historical commissions untouched
  revokedAt: Date | null;
  // Admin-supplied free-text reason surfaced in the revoke notification
  // email and shown if the partner later tries to sign in.
  revokeReason: string | null;
  // false = the partner can't sign in to the partner portal: no magic
  // links, no sessions. For headless programs, where the brand's own app
  // is the partner's only view. Default true. See partner-portal-access.ts.
  portalAccess: boolean;
  /** The partner who recruited this one (docs/two-tier-commissions.md), or
   *  null. Set from the recruiter's join-page link or by an admin; in a
   *  program with recruiterCommissionPercent the recruiter earns that share
   *  of this partner's commissions. */
  recruitedByPartnerId: string | null;
  /** When the recruitment started: the join, or the admin setting it. Only
   *  this partner's events from then on pay their recruiter, and
   *  Program.recruiterCommissionMonths counts from here. Set iff
   *  recruitedByPartnerId is. */
  recruitedAt: Date | null;
  /** This partner's own code for recruiting others (`?ref=` on the join
   *  page). Minted the first time they ask for it; unique per tenant. */
  recruitCode: string | null;
}

export type CommissionType = 'percent' | 'fixed';
export type PartnerCommissionSource = 'approval' | 'backfill' | 'amendment';

/**
 * Per-Partner commission snapshot. Sidecar to Partner. Presence of a
 * row means commission accrual reads from here instead of the live
 * Campaign rule — preserves the rate the partner was approved under
 * even after the brand edits the Campaign. Absence falls back to the
 * Campaign rule (legacy partners + non-Network partners).
 *
 * Scope: `programId` null = partner-wide (every program without its own
 * row); set = that one program. Resolution order is program-specific →
 * partner-wide → Program rule. The winning row also sets holdbackDays; a
 * null there means the Program's holdback (EFFECTIVE_HOLDBACK_SQL).
 * At most one row of each scope per (partner, program), enforced by
 * partial unique indexes.
 */
export interface PartnerCommissionRow {
  /** 'pcm_' + ULID. Rows that predate program scoping carry
   *  'pcm_' + partnerId. */
  id: string;
  partnerId: string;
  tenantId: string;
  /** Null = partner-wide default. */
  programId: string | null;
  /** Legacy single-rule columns. Still populated for backwards compat — the
   *  resolver prefers `commissionRules` (the array form) when present and
   *  only falls back to these for snapshots predating compound rules. */
  commissionType: CommissionType;
  /** Decimal — comes back as string from pg. Percent stored as 20 for 20%. */
  commissionValue: string;
  recurring: boolean;
  /** Compound rule snapshot. Null = use legacy columns above. New snapshots
   *  always populate this; resolveCommissionRule prefers it when present. */
  commissionRules: CommissionRule | null;
  holdbackDays: number | null;
  source: PartnerCommissionSource;
  snapshottedAt: Date;
}

/**
 * A partner's own decision about joining the OpenPartner Network
 * (PartnerNetworkConsent, one row per partner). No row = never asked.
 *
 *   granted   — opted in: `source` says how, `consentedAt` when.
 *   withdrawn — opted in, then turned it off in the portal setting:
 *               `source` + `consentedAt` still describe the consent that
 *               was withdrawn, `withdrawnAt` is when.
 *   declined  — said no to the first-login prompt (`declinedAt`). Never
 *               consented, so `source` and `consentedAt` are null.
 *
 * Only `granted` partners are ever pushed to the Network.
 */
export type NetworkConsentStatus = 'granted' | 'withdrawn' | 'declined';

/** How consent was given. `network_offering` = the partner joined this
 *  program from a Network offering (already a Network member);
 *  `grandfathered` = pushed under the old brand-level auto-enroll, before
 *  partners were asked. */
export const NETWORK_CONSENT_SOURCES = [
  'join_page',
  'portal_prompt',
  'portal_setting',
  'network_offering',
  'grandfathered',
] as const;
export type NetworkConsentSource = (typeof NETWORK_CONSENT_SOURCES)[number];

export interface PartnerNetworkConsentRow {
  partnerId: string;
  tenantId: string;
  status: NetworkConsentStatus;
  source: NetworkConsentSource | null;
  consentedAt: Date | null;
  withdrawnAt: Date | null;
  declinedAt: Date | null;
  updatedAt: Date;
}

/**
 * How a partner wants manual-rail payouts sent (PartnerPayoutProfile, one
 * row per partner; docs/manual-payout-files.md). The brand sends the money
 * itself, from its own PayPal or Wise account.
 *
 *   paypal — a PayPal account email (PayPal Payouts batch file)
 *   bank   — a bank account: IBAN, or a local account number plus routing
 *            code such as a sort code, ABA routing number or IFSC (Wise
 *            batch file)
 *   upi    — an Indian UPI ID, paid by the brand one at a time
 *   other  — free-text instructions, paid by the brand one at a time
 */
export const PAYOUT_PROFILE_METHODS = ['paypal', 'bank', 'upi', 'other'] as const;
export type PayoutProfileMethod = (typeof PAYOUT_PROFILE_METHODS)[number];

/** Who last saved a payout profile: the partner in the portal, an admin
 *  in the portal, or an API key. */
export type PayoutProfileUpdatedBy = 'partner' | 'admin' | 'api';

export interface PartnerPayoutProfileRow {
  partnerId: string;
  tenantId: string;
  method: PayoutProfileMethod;
  /** Where the account is held, or null where the method has none. */
  country: string | null;
  /** The method's details as JSON, sealed with AES-256-GCM. Read and write
   *  it only through apps/api/src/payout-profile.ts. */
  details: string;
  updatedBy: PayoutProfileUpdatedBy;
  createdAt: Date;
  updatedAt: Date;
}

export type MagicLinkPurpose =
  | 'partner_invite'
  | 'partner_signin'
  | 'admin_invite'
  | 'admin_signin'
  | 'platform_signin'
  /** Sign-in link for the platform-ops console (brand review). Consumed by
   *  /auth/platform-admin-verify → PlatformAdminSession. Distinct from
   *  platform_signin, which is the customer multi-brand identity. */
  | 'platform_admin_signin'
  /** Explicit "add this identity to the existing browser bundle" intent
   *  (sent when the user clicks Add another account in the identity
   *  switcher). Differentiates an intentional stack from a fresh sign-in
   *  by a different user on the same device — the latter must NOT
   *  silently inherit the prior bundle. */
  | 'platform_add_account'
  /** "Forgot password" link. principalKind 'platform' (principalId = email)
   *  resets a brand admin's / operator's password and is redeemed by
   *  POST /password/reset; principalKind 'partner' resets one brand's
   *  partner password via POST /auth/password/reset. */
  | 'password_reset'
  /** Minted by the brand's backend (POST /partners/{id}/signin-link) and
   *  handed to the partner's browser, never emailed. Verifies like
   *  partner_signin; each one has a PartnerSigninLinkLog row. */
  | 'partner_signin_link';

export type PrincipalKind = 'partner' | 'admin' | 'platform';

/** See migration 20261019010000_password_credential for what each kind
 *  keys on. */
export type PasswordCredentialKind = 'platform' | 'partner' | 'signup';

export interface PasswordCredentialRow {
  id: string;
  tenantId: string;
  principalKind: PasswordCredentialKind;
  principalId: string;
  /** scrypt$N$r$p$salt$hash, base64 parts (apps/api/src/passwords.ts). */
  passwordHash: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A person's authenticator (migration 20261109120000_two_factor,
 *  apps/api/src/two-factor.ts). Keyed like a platform PasswordCredential. */
export interface TwoFactorCredentialRow {
  id: string;
  tenantId: string;
  principalKind: 'platform';
  /** Lower-cased email. */
  principalId: string;
  /** The TOTP secret, sealed (crypto.ts encryptSecret). */
  secret: string;
  /** Null while setup waits for the first code. */
  enabledAt: Date | null;
  /** pg returns bigint as a string. */
  lastUsedStep: string | null;
  recoveryCodes: Array<{ hash: string; usedAt: string | null }>;
  recoverySalt: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A session's second factor: pending = made for someone with two-step on
 *  and waiting for their code (it resolves to nobody until then);
 *  `secondFactorAt` = when a code was proven for it. */
export interface SecondFactorColumns {
  secondFactorPending: boolean;
  secondFactorAt: Date | null;
  secondFactorAttempts: number;
}

export interface MagicLinkTokenRow {
  id: string;
  tenantId: string;
  prefix: string;
  tokenHash: string;
  email: string;
  purpose: MagicLinkPurpose;
  principalKind: PrincipalKind;
  principalId: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}

export interface SessionRow extends SecondFactorColumns {
  id: string;
  tenantId: string;
  prefix: string;
  tokenHash: string;
  principalKind: PrincipalKind;
  principalId: string;
  expiresAt: Date;
  createdAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
}

export interface PlatformSessionRow extends SecondFactorColumns {
  id: string;
  prefix: string;
  tokenHash: string;
  email: string;
  expiresAt: Date;
  createdAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  /** Null = legacy session not yet attached to a multi-identity bundle.
   *  See migration 20260624000000_platform_session_bundle. */
  bundleId: string | null;
}

/**
 * Per-device "wallet" of authenticated identities. One bundle holds N
 * PlatformSession rows; the active session is whichever one the
 * op_platform_session cookie names. Switching rotates the target session's
 * token in place and rewrites the cookie.
 */
export interface PlatformSessionBundleRow {
  /** sha256 (hex) of the op_bundle_id cookie. The cookie itself is never
   *  stored: it is a bearer credential for every identity in the bundle.
   *  See migration 20261020030000_platform_session_bundle_hashed_id. */
  id: string;
  createdAt: Date;
  lastUsedAt: Date;
}

/** 'viewer' sees the admin portal and changes nothing
 *  (docs/view-only-seats.md). */
export type AdminRole = 'admin' | 'viewer';

export const ADMIN_ROLES = ['admin', 'viewer'] as const satisfies readonly AdminRole[];

export interface AdminRow {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  role: AdminRole;
  activatedAt: Date | null;
  revokedAt: Date | null;
  revokeReason: string | null;
  lastSignInAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Platform admins are Coherence support staff who can read across all
 * tenants for triage / debugging. Stored separately from tenant-scoped
 * Admins. Their requests run on the privileged pool, which bypasses RLS;
 * tenant policies themselves have no platform-admin override.
 */
export interface PlatformAdminRow {
  id: string;
  email: string;
  name: string;
  /** Restrict scope: 'support' = read-only, 'admin' = read+write across tenants. */
  role: 'support' | 'admin';
  createdAt: Date;
  revokedAt: Date | null;
}

/**
 * Cross-tenant operator session for the platform-ops console (brand
 * review). Magic-link issued, cookie-backed (op_platform_admin_session).
 * Platform-scoped — no tenantId, no RLS; only the privileged pool touches
 * it. See apps/api/src/platform-admin-sessions.ts.
 */
export interface PlatformAdminSessionRow {
  id: string;
  prefix: string;
  tokenHash: string;
  platformAdminId: string;
  email: string;
  /** Snapshot of PlatformAdmin.role at issue time. 'support' = read-only,
   *  'admin' = may approve/reject/ban. */
  role: 'support' | 'admin';
  expiresAt: Date;
  revokedAt: Date | null;
  lastSeenAt: Date | null;
  createdAt: Date;
}

/** Signup blocklist entry. `type='email'` matches a full address exactly;
 *  `type='domain'` matches the part after @. Checked in POST /signup. */
export interface SignupBlocklistRow {
  id: string;
  type: 'email' | 'domain';
  value: string;
  reason: string | null;
  createdByEmail: string | null;
  createdAt: Date;
}

/** Append-only record of a platform-operator action for accountability. */
export interface PlatformAuditLogRow {
  id: string;
  platformAdminId: string | null;
  platformAdminEmail: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detail: Record<string, unknown>;
  createdAt: Date;
}

/** One sign-in link a brand's backend minted for a partner (migration
 *  20261022000000_partner_signin_link_log). Append-only. */
export interface PartnerSigninLinkLogRow {
  id: string;
  tenantId: string;
  partnerId: string;
  magicLinkTokenId: string;
  /** 'api_key': an ApiKey row (actorId); 'operator_key': ADMIN_API_KEY. */
  actorKind: 'api_key' | 'operator_key';
  actorId: string | null;
  returnTo: string | null;
  ip: string | null;
  expiresAt: Date;
  createdAt: Date;
}

/** Who acted, for an AuditLog row: a signed-in admin, an ApiKey row (scoped
 *  keys included) or the deployment's ADMIN_API_KEY. */
export type AuditActorKind = 'admin' | 'api_key' | 'operator_key';

/** One thing a brand's admin or API key did (migration
 *  20261108120000_audit_log, docs/audit-log.md). Append-only. */
export interface AuditLogRow {
  id: string;
  tenantId: string;
  actorKind: AuditActorKind;
  /** Admin.id or ApiKey.id; null for the operator key. */
  actorId: string | null;
  /** The admin's email or the key's label when it happened. */
  actorLabel: string | null;
  /** "METHOD /route/:pattern", or an event name such as "signin". */
  action: string;
  targetId: string | null;
  params: Record<string, string> | null;
  /** Names of the request body's top-level fields; never their values. */
  fields: string[] | null;
  detail: Record<string, unknown> | null;
  status: number | null;
  ip: string | null;
  createdAt: Date;
}

/** Operator runtime switch (platform-scoped; migration 20261012000000). */
export interface PlatformSettingRow {
  key: string;
  value: Record<string, unknown>;
  updatedByEmail: string | null;
  updatedAt: Date;
}

/** A platform reminder actually sent to a brand admin. Unique per
 *  (tenantId, kind, step) — the row is the dedupe claim. */
export interface BrandNotificationRow {
  id: string;
  tenantId: string;
  /** 'tracking_required': the tracking gate's one-time notice (step 1). */
  kind: 'setup_incomplete' | 'tracking_required';
  step: number;
  recipientEmail: string;
  sentByEmail: string | null;
  sentAt: Date;
}

/** Opt-out from one scope of platform-sent, non-essential email. */
export interface EmailOptOutRow {
  id: string;
  email: string;
  scope: 'brand_setup';
  createdAt: Date;
}

/** Where a brand or partner said it is based (platform-scoped compliance
 *  record, append-only; migration 20261019000000). */
export interface LocationDeclarationRow {
  id: string;
  subjectKind: 'tenant' | 'partner';
  subjectId: string;
  tenantId: string;
  country: string;
  outsideOccupiedRegions: boolean | null;
  ipCountry: string | null;
  source: 'signup' | 'add_brand' | 'prompt' | 'join' | 'api';
  declaredByEmail: string | null;
  createdAt: Date;
}

/** One entry of the US Consolidated Screening List that a screened name
 *  came close to. */
export interface SanctionsScreeningMatch {
  /** The list it is on, e.g. "Specially Designated Nationals (SDN) - Treasury Department". */
  source: string;
  name: string;
  /** Fuzzy-match score, 0-100 (100 = exact). Null when the list gave none. */
  score: number | null;
  /** The list's own id for the entry, when it has one. */
  entryId: string | null;
  type: string | null;
  programs: string[];
  countries: string[];
}

/** A screening of a brand or partner name against the US Consolidated
 *  Screening List (platform-scoped compliance record, append-only apart
 *  from the one-time review; migration 20261019010000). */
export interface SanctionsScreeningRow {
  id: string;
  subjectKind: 'tenant' | 'partner';
  subjectId: string;
  tenantId: string;
  screenedName: string;
  country: string | null;
  result: 'clear' | 'possible_match' | 'error' | 'skipped';
  matches: SanctionsScreeningMatch[];
  errorDetail: string | null;
  trigger: 'signup' | 'add_brand' | 'first_payable' | 'rescreen' | 'backfill' | 'ops';
  screenedAt: Date;
  decision: 'cleared' | 'confirmed_match' | null;
  reviewedByEmail: string | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  decisionCarriedFromId: string | null;
}

export interface ProgramRow {
  id: string;
  tenantId: string;
  name: string;
  commissionRule: CommissionRule;
  /** How old a click may be and still win a customer's FIRST conversion
   *  of an event type. With renewalsStayWithPartner, later events of that
   *  type keep the first one's attribution however old the click is. */
  attributionWindowDays: number;
  attributionModel: AttributionModel;
  /** True (default): a repeat event — a type the customer already has an
   *  attributed conversion of — keeps that conversion's partners and
   *  weights instead of being re-decided against the window. Past the
   *  window only `recurring` sub-rules pay on it, up to recurringMonths.
   *  False: every event is attributed on its own within the window.
   *  Spec: docs/renewal-attribution.md. */
  renewalsStayWithPartner: boolean;
  /** True: this program's coupon codes credit only when the customer has
   *  no partner link click inside the window. False (default): a code
   *  competes as a click stamped at checkout, so under last click it beats
   *  an earlier link. Decides first conversions; renewals follow the
   *  winner (renewalsStayWithPartner). Migration 20261024120000. */
  couponsYieldToLinks: boolean;
  /** Where partner share-links for this Campaign land by default. Brand
   *  controls this; partners can only override if deepLinkAllowedDomains
   *  is set and their override matches. */
  destinationUrl: string;
  /** Comma-separated host allowlist enabling per-Link destination
   *  overrides (deep-linking to product pages). Null = partners can't
   *  override the Campaign default. */
  deepLinkAllowedDomains: string | null;
  /** Days a commission must age past accruedAt before it can be
   *  approved + paid out. Null/0 = no holdback (immediately approvable).
   *  Used by brands with a refund window or trial — e.g. set to 30
   *  for a 30-day money-back guarantee so partners don't get paid on
   *  conversions that might still refund. Surfaced on the offering
   *  listing so creators see the terms before applying. */
  holdbackDays: number | null;
  /** Optional scheduled start. Null = no start gate (active immediately). */
  startsAt: Date | null;
  /** Optional scheduled end. Null = runs forever. After this date the
   *  campaign is "ended" — links keep redirecting, but no new
   *  applications + no commission accrual on later events. */
  endsAt: Date | null;
  /** When the "ends in 7 days" reminder was sent to brand admin +
   *  participating partners. Null = not sent yet (or endsAt was
   *  pushed back past the window and the flag was cleared so a fresh
   *  reminder fires before the new end). */
  endNotificationSentAt: Date | null;
  /** Customer-side reward (dual-sided incentive). Null = partner-only.
   *  When set, auto-minted Coupons for this Campaign also provision a
   *  Stripe Coupon + PromotionCode. */
  customerReward: CustomerReward | null;
  /** Industry / product categories. Multi-value, drawn from the curated
   *  PROGRAM_CATEGORIES list. Drives marketplace filtering + the
   *  Category chip on the discover card. Empty array = uncategorized
   *  (legitimate; the brand can leave this blank). */
  categories: string[];
  /** When true, partners may rename their own coupon code from the
   *  creator portal. Defaults to false (admin-only). The vendor's
   *  PATCH /partners/:id/coupons/:couponId gates federated callers on
   *  this flag — admin auth always bypasses. */
  partnersMayCustomizeCode: boolean;
  /** When true AND the brand has a Network membership configured, every
   *  campaign save upserts the corresponding Network Offering so the
   *  marketplace listing stays in sync. False = private campaign,
   *  partner-only — no marketplace presence. Defaults to false at the
   *  DB level; the API route applies a smarter default (true when the
   *  brand is on the Network) for new campaigns. */
  shareOnNetwork: boolean;
  /** Public-facing description shown on the Network marketplace card.
   *  Null/empty = card renders without a description block (just brand
   *  mark + chips + CTA). Internal `name` stays admin-only. */
  marketplaceDescription: string | null;
  /** Wide (≈3:1) banner for the marketplace card + detail page, uploaded
   *  via POST /uploads/program-cover. Null = logo-washed fallback banner. */
  marketplaceCoverUrl: string | null;
  /** The program's own square logo, uploaded via POST /uploads/program-logo.
   *  Null = the marketplace shows the brand's. */
  marketplaceLogoUrl: string | null;
  /** Canonical YouTube / Vimeo / Loom URL (see program-video.ts), embedded
   *  on the marketplace detail page. */
  marketplaceVideoUrl: string | null;
  /** The Network's Offering row id we're synced against. Null until
   *  the first successful federation upsert; subsequent edits PATCH
   *  this id instead of creating a new offering. */
  networkOfferingId: string | null;
  /** Event types the brand declares are sales in this program, on top of
   *  invoice_paid / subscription_created (which always are) — e.g.
   *  `order_paid` paid with fixed bounties. Their value is partner-
   *  attributed revenue for the hosted platform fee (docs/platform-fee.md).
   *  Empty = none beyond the two. */
  revenueEventTypes: string[];
  /** Platform-operator takedown (anti-spam). When set, the router refuses
   *  to serve this program's partner links regardless of the brand's
   *  approvalStatus — a per-program removal that leaves the brand live.
   *  Null = normal. See migration 20260712020000_program_moderation. */
  blockedAt: Date | null;
  blockedReason: string | null;
  /** Email of the operator who blocked it. */
  blockedByEmail: string | null;
  /** Two-tier commissions (docs/two-tier-commissions.md): a recruiter earns
   *  this percent of each commission their recruit earns in this program
   *  (10 = 10%). Decimal, comes back as string from pg. Null = off. */
  recruiterCommissionPercent: string | null;
  /** How many months after Partner.recruitedAt the recruiter keeps earning
   *  that share. Null = for as long as the recruit earns. */
  recruiterCommissionMonths: number | null;
  createdAt: Date;
}

export interface PartnerProgramRow {
  id: string;
  tenantId: string;
  partnerId: string;
  programId: string;
  /** Why this grant exists. 'admin' = brand admin assignment;
   *  'offering' = auto-granted when a Network application was approved
   *  for the Offering tied to this Campaign. */
  source: 'admin' | 'offering';
  createdAt: Date;
}

export interface LinkRow {
  id: string;
  tenantId: string;
  linkKey: string;
  partnerId: string;
  programId: string;
  /** Override of Campaign.destinationUrl. Null = inherit. Set only when
   *  the Campaign allows deep-linking and the partner picked a custom
   *  destination on an allowed host. */
  destinationUrl: string | null;
  createdAt: Date;
}

export type ClickFraudFlag = 'velocity' | 'manual' | 'revoked' | null;

export interface ClickRow {
  id: string;
  tenantId: string;
  /** Null for synthetic clicks generated by coupon-code redemptions
   *  (no Link involved — customer entered a code, not clicked a URL). */
  linkId: string | null;
  partnerId: string;
  programId: string;
  landingUrl: string;
  ipHash: string | null;
  userAgent: string | null;
  referer: string | null;
  /** UTM params parsed off the inbound URL at click time. Null for
   *  pre-Tier-3 rows + clicks without UTMs in the URL. */
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmTerm: string | null;
  utmContent: string | null;
  /** The publisher's own sub-ID (`?sub_id=` on the partner link), echoed
   *  back on commission.* webhooks and the `{sub_id}` postback macro.
   *  Null when the link carried none. */
  subId: string | null;
  /** ISO 3166-1 alpha-2, lowercase. From cf-ipcountry header. Null
   *  when the click bypassed Cloudflare or pre-dates Tier 3. */
  country: string | null;
  fraudFlag: ClickFraudFlag;
  ts: Date;
}

/** The browser SDK saw a click arrive on the brand's site (migration
 *  20261024100000_click_landing_tracking_issue). One row per click, the
 *  first landing; append-only. */
export interface ClickLandingRow {
  clickId: string;
  tenantId: string;
  landedAt: Date;
  /** The landing page's hostname only; never its path or query. */
  host: string | null;
}

/** An admin's test of a program's tracking chain (migration
 *  20261028010000_test_click, apps/api/src/test-clicks.ts). Never a Click:
 *  nothing that reads clicks can see it. Not exported. */
export interface TestClickRow {
  id: string;
  tenantId: string;
  programId: string;
  /** sha256 hex of the single-use token in the test link. */
  tokenHash: string;
  createdAt: Date;
  /** The link must be opened by then. */
  expiresAt: Date;
  /** The click id the router sent to the destination; null until opened. */
  clickId: string | null;
  clickedAt: Date | null;
  /** The URL the router redirected to, click id included. */
  destination: string | null;
  landedAt: Date | null;
  /** The landing page's hostname only. */
  landingHost: string | null;
  /** When it was first linked to a customer (the "identify" step). */
  identifiedAt: Date | null;
  /** What linked it; null on rows linked before the column (all identify). */
  linkedVia: TestClickLinkedVia | null;
}

/** How a test click was linked to a customer (apps/api/src/test-clicks.ts). */
export type TestClickLinkedVia = 'identify' | 'checkout' | 'conversion' | 'paypal';

/** What a TrackingIssue counts (apps/api/src/tracking-issues.ts). */
export type TrackingIssueKind =
  | 'identify_unknown_click'
  | 'landing_unknown_click'
  | 'conversion_unknown_click'
  | 'stripe_unknown_click'
  | 'stripe_foreign_reference'
  | 'paypal_unknown_click'
  | 'paypal_foreign_reference'
  | 'paypal_dispute_unmatched'
  | 'coupon_unknown_code'
  | 'reward_code_refused';

/** Dropped input, counted per (tenant, day, kind). Not exported. */
export interface TrackingIssueRow {
  tenantId: string;
  /** YYYY-MM-DD, UTC. */
  day: string;
  kind: TrackingIssueKind;
  count: number;
  /** The latest value seen, cut to 64 characters. */
  sampleRef: string | null;
  /** What went wrong with it, for kinds that know (Stripe's answer to a
   *  partner code's discount), cut to 500 characters. Migration
   *  20261028000000. */
  detail: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

/** A Tracking health flag (apps/api/src/tracking-flags.ts). */
export type TrackingFlagKind = 'linkage_drop' | 'fast_sales';

/** A setup check (apps/api/src/setup-checks.ts), as the alert job records
 *  it: `setup_<check id>`. */
export type SetupAlertKind =
  | 'setup_destination'
  | 'setup_script'
  | 'setup_linking'
  | 'setup_stripe'
  | 'setup_codes'
  | 'setup_partners';

/** One episode of a flag the alert job has seen, so it emails each once
 *  (apps/api/src/tracking-alerts.ts). Not exported. */
export interface TrackingAlertRow {
  id: string;
  tenantId: string;
  kind: TrackingFlagKind | SetupAlertKind;
  /** `<browser>|<device>|<metric>` for a linkage drop; the partner id for
   *  fast sales; a program id or `account` for a setup check. */
  subject: string;
  openedAt: Date;
  lastSeenAt: Date;
  notifiedAt: Date | null;
  resolvedAt: Date | null;
  detail: Record<string, unknown>;
}

export interface IdentityRow {
  id: string;
  tenantId: string;
  clickId: string;
  userId: string;
  stitchedAt: Date;
}

export type EventType =
  | 'signup'
  | 'trial_started'
  | 'subscription_created'
  | 'invoice_paid'
  | (string & {});

export interface EventRow {
  id: string;
  tenantId: string;
  userId: string;
  type: EventType;
  value: string | null; // decimal comes back as string from pg
  currency: string | null;
  externalEventId: string | null;
  metadata: Record<string, unknown>;
  ts: Date;
}

export interface AttributionRow {
  id: string;
  tenantId: string;
  eventId: string;
  partnerId: string;
  programId: string;
  clickId: string;
  model: AttributionModel;
  weight: string; // decimal as string
  computedAt: Date;
}

export interface CommissionRow {
  id: string;
  tenantId: string;
  /** Exactly one of attributionId / bonusId is set (a CHECK enforces it):
   *  an attributed sale's commission, or a bonus's (BonusRow). */
  attributionId: string | null;
  bonusId: string | null;
  /** Set on a recruiter commission (docs/two-tier-commissions.md): the
   *  recruit's commission it is a share of. It sits on that commission's
   *  attribution, so `partnerId` (the recruiter) differs from the
   *  attribution's partner. A refund's replacement of a recruiter commission
   *  keeps the same source. Null on every other commission. */
  sourceCommissionId: string | null;
  partnerId: string;
  amount: string; // decimal as string
  currency: string;
  status: CommissionStatus;
  accruedAt: Date;
  paidAt: Date | null;
  payoutId: string | null;
  /** How the amount was computed, for audit. `rateType` is the sub-rule's
   *  `percent` | `fixed` (absent on rows accrued before Oct 2026); `slab`
   *  (see CommissionSlabTrace in apps/api/src/commission-slabs.ts) when a
   *  band or tier set the rate; `refund` on a replacement accrued for the
   *  share a partial refund left (refunds.ts). */
  metadata: Record<string, unknown>;
}

/** Where a bonus came from. A plain string in the database, so a new
 *  source needs no migration (apps/api/src/bonuses.ts validates it). */
export type BonusSource = 'manual' | 'performance_bounty' | 'network';

/** CORE + portable: a reward paid to a partner that isn't tied to an
 *  attributed sale (docs/bounties.md). Immutable; each has exactly one
 *  Commission (CommissionRow.bonusId), and reversing the bonus reverses it. */
export interface BonusRow {
  id: string;
  tenantId: string;
  partnerId: string;
  /** Holdback and earnings-by-program come from here. */
  programId: string | null;
  amount: string; // decimal as string, > 0
  currency: string;
  source: BonusSource | (string & {});
  /** Set when source = 'performance_bounty'. */
  bountyId: string | null;
  /** Caller's idempotency key, unique per (tenant, source) where set. */
  externalRef: string | null;
  /** Shown to the partner. */
  note: string | null;
  /** Admin id or API key id that awarded it; null for the bounty sweep. */
  createdBy: string | null;
  createdAt: Date;
}

export type BountyMetric = 'conversions' | 'revenue' | 'leads' | 'commissions';
export type BountyScope = 'new' | 'lifetime';
export type BountyStatus = 'draft' | 'active' | 'ended' | 'archived';

/** CORE + portable: a goal on a program that pays a bonus (BonusRow, source
 *  'performance_bounty') once a partner reaches it (docs/bounties.md §7).
 *  A partner earns a bounty once. */
export interface BountyRow {
  id: string;
  tenantId: string;
  programId: string;
  name: string;
  /** Shown to partners. Plain text, at most 5,000 characters. */
  description: string | null;
  metric: BountyMetric;
  /** conversions / revenue only: count this event type only. */
  eventType: string | null;
  threshold: string; // decimal as string; a currency amount for revenue/commissions
  /** new: activity in [startsAt, endsAt). lifetime: all history before endsAt. */
  scope: BountyScope;
  startsAt: Date;
  endsAt: Date | null;
  rewardAmount: string; // decimal as string
  currency: string;
  /** Null: every partner in the program. Else an allowlist of partner ids. */
  partnerIds: string[] | null;
  status: BountyStatus;
  createdAt: Date;
  updatedAt: Date;
  endedAt: Date | null;
  /** Stamps for the "bounty started" and "ending soon" partner emails. */
  startNotifiedAt: Date | null;
  endingSoonNotifiedAt: Date | null;
}

export interface ConfigRow {
  tenantId: string;
  key: string;
  value: unknown;
  updatedAt: Date;
}

export type ApiScope =
  | 'partners:read'
  | 'partners:write'
  | 'links:read'
  | 'links:write'
  | 'commissions:read'
  | 'payouts:read'
  | 'bonuses:write'
  | (string & {}); // permit future additions without a migration

export interface ApiKeyRow {
  id: string;
  tenantId: string;
  prefix: string;
  keyHash: string;
  partnerId: string | null;
  scopes: ApiScope[] | null;
  label: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

/** Credential for the inbound GET /postback conversion URL. Records
 *  conversions only; never a Bearer key. Hash-only, one live per tenant. */
export interface ConversionPostbackTokenRow {
  id: string;
  tenantId: string;
  prefix: string;
  tokenHash: string;
  /** IPs / CIDRs postbacks may come from. Empty = any source. */
  ipAllowlist: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

// ---- Outbound webhooks ----

export type WebhookEventType =
  | 'attribution.created'
  | 'commission.accrued'
  | 'commission.approved'
  | 'commission.paid'
  | 'commission.reversed'
  | 'bonus.awarded'
  | 'bonus.approved'
  | 'bonus.paid'
  | 'bonus.reversed'
  | 'partner.created'
  | 'partner.activated'
  | 'partnership.approved'
  | 'payout.created'
  | 'coupon.registered'
  | 'coupon.deactivated'
  | (string & {});

export interface WebhookEndpointRow {
  id: string;
  tenantId: string;
  url: string;
  secretPrefix: string;
  secret: string;
  events: WebhookEventType[];
  active: boolean;
  label: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
}

export type WebhookDeliveryStatus = 'pending' | 'delivered' | 'failed';

export interface WebhookDeliveryRow {
  id: string;
  tenantId: string;
  endpointId: string;
  eventId: string;
  eventType: WebhookEventType;
  payload: unknown;
  status: WebhookDeliveryStatus;
  httpStatus: number | null;
  error: string | null;
  attempts: number;
  createdAt: Date;
  deliveredAt: Date | null;
  lastAttemptAt: Date | null;
}

export interface PayoutRow {
  id: string;
  tenantId: string;
  partnerId: string;
  amount: string;
  currency: string;
  method: PayoutMethod;
  stripeTransferId: string | null;
  status: PayoutStatus;
  metadata: Record<string, unknown>;
  createdAt: Date;
  completedAt: Date | null;
}

// ---- Partner postbacks ----

/** Events a partner postback can subscribe to. Restricted to the
 *  partner's own earnings; partner-state events stay tenant-scoped. */
export type PartnerPostbackEvent =
  | 'commission.accrued'
  | 'commission.approved'
  | 'commission.paid'
  | 'commission.reversed'
  | 'bonus.awarded'
  | 'bonus.paid';

export interface PartnerPostbackRow {
  id: string;
  tenantId: string;
  partnerId: string;
  /** Sealed (apps/api/src/postback-url.ts), or plaintext until the seal
   *  sweep reaches the row. Never returned by the API as stored. */
  url: string;
  /** The URL with its path and query values masked, in the clear for
   *  display. Null on a row the sweep hasn't sealed yet. */
  urlPreview: string | null;
  events: PartnerPostbackEvent[];
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
  lastFiredAt: Date | null;
  lastStatus: number | null;
  lastError: string | null;
  successCount: number;
  failureCount: number;
}

/** `partner_unlink` removes one vendor↔partner affiliation when the partner
 *  withdraws or declines Network consent (docs/network-protocol.md). */
export type NetworkOutboxOp = 'partner_upsert' | 'partner_revoke' | 'backfill_partner' | 'partner_unlink';
export type NetworkOutboxStatus = 'pending' | 'dead';

export interface NetworkOutboxRow {
  id: string;
  tenantId: string;
  op: NetworkOutboxOp;
  payload: Record<string, unknown>;
  attempts: number;
  nextAttemptAt: Date;
  createdAt: Date;
  lastAttemptAt: Date | null;
  lastError: string | null;
  status: NetworkOutboxStatus;
}

export interface CouponRow {
  id: string;
  tenantId: string;
  partnerId: string;
  programId: string;
  /** User-facing string. Per-tenant unique. Lookups are case-insensitive
   *  but storage is whatever the creator/admin picked at mint time. */
  code: string;
  /** Stripe Coupon ID provisioned alongside the OpenPartner Coupon when
   *  the bound Campaign has a customerReward. Null = no customer-side
   *  reward, OR no promo in the brand's Stripe yet (Stripe wasn't reachable
   *  at mint time; on hosted, a connect and an hourly sweep backfill it —
   *  apps/api/src/customer-rewards.ts backfillCustomerRewards). */
  stripeCouponId: string | null;
  /** Stripe PromotionCode ID — what the customer types at checkout. */
  stripePromotionCodeId: string | null;
  /** The brand's admin typed this code (not generated, not the partner's
   *  pick). Lets the Stripe webhook credit the partner for a promo the
   *  brand already had in Stripe under this string; any other code matches
   *  only promos made for it (migration 20261021020000). */
  brandChosen: boolean;
  /** When the partner / admin retired this code. NULL = active (still
   *  redeemable at checkout, still attributes). Non-null = deactivated:
   *  the Stripe PromotionCode is disabled too, so customers entering the
   *  old string get an invalid-code error. Historical redemptions remain
   *  attributed to this row. */
  deactivatedAt: Date | null;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// Hosted payout funding (docs/payout-funding.md §4). Hosted-only sidecars —
// designed to export losslessly and be inert on self-hosted import — NOT
// yet in EXPORT_TABLES, see docs/data-portability.md. All *Minor columns are
// integer minor units with canonical lowercase currency.
// ---------------------------------------------------------------------------

export type FundingBatchStatus =
  | 'reserved'
  | 'invoicing'
  | 'payment_processing'
  | 'funded'
  | 'transferring'
  | 'settled'
  | 'settled_with_residual'
  | 'funding_failed'
  | 'funding_disputed'
  | 'release_requested'
  | 'released'
  | 'recovery_required';

export type FundingAllocationState =
  | 'reserved'
  | 'canceled'
  | 'transfer_pending'
  | 'transferred'
  | 'released'
  | 'recovery_required';

export type FundingTransferState =
  | 'pending'
  | 'posted'
  | 'confirmed'
  | 'failed'
  | 'reconcile_required'
  /** Parked for an operator: duplicate, superseded-generation or
   *  unauthenticated transfers. The executor does not scan it. */
  | 'duplicate_review';

export interface HostedFundingBatchRow {
  id: string;
  tenantId: string;
  currency: string;
  principalMinor: string; // bigint columns surface as strings via pg
  grossChargeMinor: string;
  quotedFeeMinor: string;
  actualStripeFeeMinor: string | null;
  paymentMethodType: string | null;
  pricingVersion: string;
  status: FundingBatchStatus;
  stripePaymentIntentId: string | null;
  stripeChargeId: string | null;
  residualMinor: string;
  residualDisposition: 'refund' | 'manual_payout' | 'credit_next_batch' | null;
  failureReason: string | null;
  fundingAttempts: number;
  fundedAt: Date | null;
  settledAt: Date | null;
  releasedAt: Date | null;
  /** Reconcile-sweep scheduling (per-object, see funding/reconcile.ts).
   *  Null = never swept; ordered by eligibility time instead. */
  sweepDueAt: Date | null;
  sweepLeaseAt: Date | null;
  sweepLeaseToken: string | null;
  sweepFailCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostedFundingAllocationRow {
  id: string;
  tenantId: string;
  batchId: string;
  commissionId: string;
  partnerId: string;
  amountMinor: string;
  state: FundingAllocationState;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostedFundingTransferRow {
  id: string;
  tenantId: string;
  batchId: string;
  partnerId: string;
  currency: string;
  amountMinor: string;
  destinationAccountId: string;
  idempotencyKey: string;
  state: FundingTransferState;
  stripeTransferId: string | null;
  payoutId: string | null;
  lastError: string | null;
  postedAt: Date | null;
  /** Fence for an operator's duplicate_review resolution. Set when the
   *  intent is parked; the funding webhook moves it on reversal activity. */
  reviewNonce: string | null;
  /** Reconcile-sweep scheduling (per-object, see funding/reconcile.ts). */
  sweepDueAt: Date | null;
  sweepLeaseAt: Date | null;
  sweepLeaseToken: string | null;
  sweepFailCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostedFundingAuthorizationRow {
  id: string;
  tenantId: string;
  /** Null = authorized via the env operator key (no Admin row). */
  adminId: string | null;
  termsVersion: string;
  stripePaymentMethodId: string;
  paymentMethodType: string;
  acceptedAt: Date;
  revokedAt: Date | null;
}

export interface HostedBillingStateRow {
  tenantId: string;
  subscriptionStatus: 'active' | 'trialing' | 'past_due' | 'unpaid' | 'paused' | 'canceled' | null;
  delinquentFundingCount: number;
  /** How the live subscription is collected, as Stripe last reported it.
   *  Null on rows mirrored before 20261019050000. */
  collectionMethod: BillingCollectionMethod | null;
  /** The oldest open pay-by-invoice invoice with an amount still due, and
   *  its due date. Null when none is open. */
  oldestOpenInvoiceId: string | null;
  oldestOpenInvoiceDueAt: Date | null;
  /** When a non-zero invoice was first seen paid. Sticky. Until then an
   *  overdue invoice gets no grace. */
  invoicePaidAt: Date | null;
  updatedAt: Date;
}

/** How a hosted tenant's OpenPartner subscription is collected: a card
 *  charged automatically, or an invoice the brand pays from Stripe's hosted
 *  invoice page (docs/invoice-billing.md). */
export type BillingCollectionMethod = 'send_invoice' | 'charge_automatically';

/** HOSTED BILLING SIDECAR (not exported — see docs/data-portability.md):
 *  how one tenant pays its OpenPartner subscription. See
 *  apps/api/src/invoice-billing.ts and docs/invoice-billing.md. */
export interface HostedBillingProfileRow {
  tenantId: string;
  /** The ops choice. Null: the country default (PlatformSetting
   *  'invoiceBilling'). */
  collectionMethod: BillingCollectionMethod | null;
  /** Invoice payment terms, in days. */
  daysUntilDue: number;
  /** Days a pay-by-invoice subscription may stay past due before partner
   *  onboarding pauses. */
  graceDays: number;
  /** Indian GST registration number, upper case. Printed on invoices as
   *  the Stripe customer tax ID in_gst. */
  gstin: string | null;
  /** The brand admin who last set the GSTIN, and when. */
  gstinUpdatedByEmail: string | null;
  gstinUpdatedAt: Date | null;
  /** The operator who last set the collection terms. */
  updatedByEmail: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Which OpenPartner Stripe App developer key issued a connection's tokens.
 *  A refresh must use the same one. */
export type StripeAppKeyMode = 'live' | 'test' | 'sandbox';

/** Hosted-only sidecar: a brand's own Stripe account, connected through the
 *  OpenPartner Stripe App (migration 20261017000000). Credentials — never
 *  exported. At most one live row per tenant and per Stripe account. */
/** A brand Stripe event the attribution pipeline processed (migration
 *  20261024110000_stripe_event_log). Not exported. */
export interface StripeEventLogRow {
  stripeEventId: string;
  tenantId: string;
  type: string;
  via: 'webhook' | 'catchup';
  receivedAt: Date;
}

export interface TenantStripeConnectionRow {
  id: string;
  tenantId: string;
  stripeAccountId: string;
  livemode: boolean;
  keyMode: StripeAppKeyMode;
  /** AES-GCM envelope (crypto.ts). Null once disconnected. */
  refreshTokenEnc: string | null;
  accessTokenEnc: string | null;
  accessTokenExpiresAt: Date | null;
  permissionsVersion: number;
  permissionsGranted: string[] | null;
  connectedByAdminId: string | null;
  connectedAt: Date;
  lastRefreshedAt: Date | null;
  refreshFailedAt: Date | null;
  refreshError: string | null;
  lastEventAt: Date | null;
  /** When a reward backfill last finished checking every partner code's
   *  promotion code against this account. Cleared by every connect; the
   *  hourly sweep re-runs the check while it's null (migration
   *  20261021010000). */
  rewardsVerifiedAt: Date | null;
  /** When this connection's events started being logged in StripeEventLog;
   *  the Stripe catch-up never reaches back past it (migration
   *  20261024110000). */
  eventLogSince: Date;
  disconnectedAt: Date | null;
  disconnectReason: 'admin' | 'deauthorized' | 'replaced' | null;
  updatedAt: Date;
}

export type PaypalEnvironment = 'live' | 'sandbox';

/** A brand's own PayPal REST app (migration 20261022010000). Credentials
 *  for one deployment: never exported. */
export type BrandStripeConnectionStatus = 'active' | 'invalid' | 'disconnected';

/** A hosted brand's own Stripe account, used to pay its partners
 *  (migration 20261209120000; docs/brand-stripe-payouts.md). */
export interface BrandStripeConnectionRow {
  id: string;
  tenantId: string;
  /** Sealed restricted key, bound to this tenant and row. Null once
   *  disconnected. */
  keyEnc: string | null;
  keyPreview: string;
  keyVersion: number;
  stripeAccountId: string;
  country: string | null;
  defaultCurrency: string | null;
  livemode: boolean;
  accountEndpointId: string | null;
  accountEndpointSecretEnc: string | null;
  connectEndpointId: string | null;
  connectEndpointSecretEnc: string | null;
  webhookError: string | null;
  /** The admin confirmed funds are held back in Stripe; null = payouts
   *  not yet switched on. */
  balanceConfirmedAt: Date | null;
  /** Most sent in a calendar month (UTC), default currency, Stripe's
   *  integer form. pg returns bigint as a string. Null: no cap. */
  monthlyCapMinor: string | number | null;
  /** Month (YYYY-MM) the admins were last told the cap held payouts. */
  capNotifiedFor: string | null;
  status: BrandStripeConnectionStatus;
  lastError: string | null;
  lastErrorAt: Date | null;
  connectedByAdminId: string | null;
  connectedAt: Date;
  verifiedAt: Date | null;
  disconnectedAt: Date | null;
  updatedAt: Date;
}

/** A hosted brand's TEST-mode Stripe key and what a test run showed
 *  (migration 20261211120000). Nothing that pays a payout reads it. */
export interface BrandStripeSandboxRow {
  id: string;
  tenantId: string;
  keyEnc: string;
  keyPreview: string;
  stripeAccountId: string;
  country: string | null;
  defaultCurrency: string | null;
  accountEndpointId: string | null;
  accountEndpointSecretEnc: string | null;
  connectEndpointId: string | null;
  connectEndpointSecretEnc: string | null;
  webhookError: string | null;
  /** The test connected account the admin onboards. */
  testAccountId: string | null;
  testAccountReady: boolean;
  testTransferId: string | null;
  testTransferAt: Date | null;
  testTransferError: string | null;
  /** Stripe delivered an event for the last test transfer. */
  transferEventAt: Date | null;
  /** Stripe delivered account.updated for the test account. */
  accountEventAt: Date | null;
  connectedByAdminId: string | null;
  connectedAt: Date;
  updatedAt: Date;
}

export interface PaypalConnectionRow {
  id: string;
  tenantId: string;
  environment: PaypalEnvironment;
  clientId: string;
  /** AES-GCM envelope (crypto.ts). Null once disconnected. */
  clientSecretEnc: string | null;
  accessTokenEnc: string | null;
  accessTokenExpiresAt: Date | null;
  appId: string | null;
  payoutsScope: boolean;
  /** Sealed PayPal webhook id; null when none is registered. */
  webhookIdEnc: string | null;
  webhookError: string | null;
  active: boolean;
  connectedByAdminId: string | null;
  connectedAt: Date;
  verifiedAt: Date | null;
  lastError: string | null;
  lastErrorAt: Date | null;
  disconnectedAt: Date | null;
  disconnectReason: 'admin' | 'replaced' | null;
  /** 'payouts': Pay with PayPal's app. 'checkout': an app connected only to
   *  report payments, never to send (migration 20261102140000). */
  purpose: PaypalConnectionPurpose;
  /** Payment tracking on since; null = off (docs/paypal-payments.md). */
  paymentsSince: Date | null;
  lastPaymentEventAt: Date | null;
  /** Whether this app may call Transaction Search; null until tried. */
  transactionSearch: 'ok' | 'unavailable' | null;
  transactionSearchCheckedAt: Date | null;
  updatedAt: Date;
}

export type PaypalConnectionPurpose = 'payouts' | 'checkout';

/** One provider payment fact a deployment settled (migration
 *  20261102140000_paypal_payment_tracking). Not exported. */
export interface PaymentEventLogRow {
  tenantId: string;
  provider: 'paypal';
  /** The provider's id for the fact, prefixed by its kind
   *  (`capture:…`, `sale:…`, `refund:…`, `subscription:…`, `dispute:…`). */
  eventKey: string;
  connectionId: string | null;
  /** The provider's event type, or its transaction event code. */
  type: string;
  via: 'webhook' | 'catchup';
  outcome: string;
  receivedAt: Date;
}

/** A PayPal subscription's custom_id and the click it named (migration
 *  20261102140000). A cache of PayPal's data: not exported. */
export interface PaypalSubscriptionRow {
  tenantId: string;
  subscriptionId: string;
  connectionId: string;
  environment: PaypalEnvironment;
  customId: string | null;
  clickId: string | null;
  planId: string | null;
  status: string | null;
  createdAt: Date | null;
  firstSeenAt: Date;
  updatedAt: Date;
}

export type PaypalBatchState =
  | 'intent'
  | 'posted'
  | 'submitted'
  | 'completed'
  | 'failed'
  | 'denied'
  | 'released'
  | 'reconcile_required';

/** One PayPal Payouts batch sent with a brand's credentials (migration
 *  20261022010000). Its id is the payouts' export id and PayPal's
 *  sender_batch_id. */
export interface PaypalPayoutBatchRow {
  id: string;
  tenantId: string;
  connectionId: string;
  environment: PaypalEnvironment;
  runId: string;
  currency: string;
  itemCount: number;
  total: string;
  state: PaypalBatchState;
  /** Sealed frozen request body; null once PayPal has the batch. */
  requestEnc: string | null;
  payoutBatchId: string | null;
  batchStatus: string | null;
  itemSummary: Record<string, number>;
  attempts: number;
  postedAt: Date | null;
  leaseAt: Date | null;
  lastSyncedAt: Date | null;
  nextSyncAt: Date | null;
  lastError: string | null;
  createdBy: 'admin' | 'api';
  createdAt: Date;
  completedAt: Date | null;
  resolution: 'released' | 'linked' | null;
  /** A batch that sends a balance PayPal can't send in its own currency
   *  (INR) in `currency` (USD), at the rate quoted before sending
   *  (migration 20261023010000). Null when the payouts are sent in their
   *  own currency. */
  conversion: PaypalBatchConversion | null;
  updatedAt: Date;
}

export interface PaypalBatchConversion {
  /** The payouts' own currency (INR). */
  sourceCurrency: string;
  /** What the payouts add up to in it. */
  sourceTotal: string;
  /** Units of the batch currency per unit of sourceCurrency, a decimal
   *  string: each item's sent amount is its source amount times this,
   *  rounded per item. */
  rate: string;
  rateSource: 'ecb';
  /** The ECB reference date the rate is from (YYYY-MM-DD). */
  rateDate: string;
  /** When the brand was shown the rate. */
  quotedAt: string;
}

export interface StripeWebhookInboxRow {
  stripeEventId: string;
  type: string;
  outcome: string | null;
  processedAt: Date;
}

export interface PayoutReversalRow {
  id: string;
  tenantId: string;
  payoutId: string;
  stripeReversalId: string;
  amountMinor: string;
  reason: string | null;
  balanceTransactionId: string | null;
  createdAt: Date;
}

/** CORE + portable: compensating-entry ledger. Paid commissions are
 *  immutable history — clawbacks and corrections append here. */
export interface CommissionAdjustmentRow {
  id: string;
  tenantId: string;
  commissionId: string;
  amount: string; // decimal, major units (core-table convention)
  currency: string;
  reason: 'transfer_reversed' | 'funding_disputed' | 'admin_correction' | 'refund_clawback';
  actorAdminId: string | null;
  /** refund_clawback only: the payout that netted it off the partner.
   *  Null = outstanding. Cleared when that payout is abandoned. */
  appliedPayoutId: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

/** HOSTED BILLING SIDECAR (not exported — see docs/data-portability.md):
 *  what the platform-fee meter has billed or credited per conversion.
 *  Append-only; a conversion's billed amount is the sum of its rows. See
 *  apps/api/src/usage-ledger.ts. */
export interface UsageLedgerRow {
  id: string;
  tenantId: string;
  /** Exactly one of eventId / bonusId: the conversion or bonus billed. */
  eventId: string | null;
  bonusId: string | null;
  /** The report that carried the row (`<meter identifier>@<run time>`),
   *  or op-usage-opening-<tenant> for the cutover balance. */
  reportKey: string;
  reason: 'opening' | 'billed' | 'refunded' | 'reversed' | 'removed';
  currency: string;
  amount: string; // decimal, signed, the conversion's currency
  /** Null: no published rate, held out of the meter. */
  usdPerUnit: string | null;
  amountUsd: string; // decimal, signed
  /** The fee terms the conversion was billed under (usage-ledger.ts
   *  FeeTerms). Null on rows from before the commission floor: the old rule. */
  terms: Record<string, unknown> | null;
  createdAt: Date;
}

/** HOSTED BILLING SIDECAR (not exported — see docs/data-portability.md):
 *  how the platform fee applies to one tenant. See
 *  apps/api/src/fee-terms.ts and docs/platform-fee.md. */
export interface HostedFeeTermsRow {
  tenantId: string;
  planSubscriptionId: string | null;
  /** Start of the tenant's paid Stripe subscription. */
  planStartedAt: Date | null;
  /** Conversions first attributed at or after this are billed on the
   *  commission-floor rule. Null: the old rule. */
  effectiveAt: Date | null;
  effectiveSource: 'new_plan' | 'notice' | 'contract' | null;
  noticeSentAt: Date | null;
  noticeSentByEmail: string | null;
  noticeRecipients: string[] | null;
  /** Contract overrides; null = the plan's platform rates. Fractions. */
  revenueRate: string | null;
  commissionRate: string | null;
  monthlyMinimumUsd: string | null;
  contractNote: string | null;
  updatedByEmail: string | null;
  updatedAt: Date;
}

/** HOSTED BILLING SIDECAR (not exported): what the commission-floor rule
 *  would have billed, next to what the old rule did, per usage report. */
export interface UsageFeeShadowRow {
  id: string;
  tenantId: string;
  reportKey: string;
  rangeStart: Date | null;
  rangeEnd: Date;
  mode: string;
  conversions: number;
  oldBasisUsd: string;
  newBasisUsd: string;
  oldFeeUsd: string;
  newFeeUsd: string;
  floorConversions: number;
  renamedSaleConversions: number;
  heldOut: Record<string, number> | null;
  createdAt: Date;
}

export type OperatorRecoveryRail = 'direct_connect' | 'hosted_funding';
export type OperatorRecoveryKind =
  | 'release_intent_for_retry'
  | 'dispose_intent'
  | 'resolve_duplicate_review'
  | 'force_release_batch';
export type OperatorRecoveryStatus = 'pending' | 'applied' | 'refused' | 'failed' | 'canceled';

/** OPERATIONAL SIDECAR (not exported — see docs/data-portability.md):
 *  durable, auditable operator decisions on frozen money state. The apply
 *  loop (apps/api/src/operator-recovery.ts) calls the existing operator
 *  functions under their own fences; this row is the tombstone recording
 *  who accepted which risk, when, on what evidence. Terminal rows are
 *  never edited into a new decision — a new decision is a new row. */
export interface OperatorRecoveryRequestRow {
  id: string;
  tenantId: string;
  rail: OperatorRecoveryRail;
  kind: OperatorRecoveryKind;
  /** payoutId (direct_connect); on hosted_funding the transfer intent id
   *  for release_intent_for_retry, otherwise the batchId. */
  targetId: string;
  params: Record<string, unknown>;
  requestedBy: string;
  note: string | null;
  status: OperatorRecoveryStatus;
  /** The operator function's literal return value from the last attempt,
   *  or an apply-loop verdict (tenant_mismatch / invalid_request / ...). */
  outcome: string | null;
  attempts: number;
  nextAttemptAt: Date | null;
  /** Claim lease — apply loop + recheck pass, token-fenced writes. */
  leaseAt: Date | null;
  leaseToken: string | null;
  /** Post-apply transfer-group re-check (direct_connect kinds only). */
  recheckDueAt: Date | null;
  recheckAttempts: number;
  recheckOutcome: string | null;
  appliedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
