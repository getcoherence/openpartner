/**
 * Brand admin onboarding state.
 *
 * Single GET that the Dashboard's "Getting started" card consumes.
 * We aggregate counts + a Network-connected flag here so the card
 * doesn't have to fan out four separate queries on every render.
 *
 * Response is intentionally booleans + small ints — every item the
 * UI shows is something the admin can check off without the response
 * giving them lookup IDs to chase.
 *
 * The Network steps are optional: a white-label brand is kept off the
 * Network, and any other brand can say "Not now" (`POST /config/onboarding`,
 * onboarding-settings.ts). Either way `complete` stops waiting on them.
 */

import { Router } from 'express';
import { z } from '../zod.js';
import { TABLES, type ProgramRow, type PartnerRow } from '@openpartner/db';
import { requireAdmin, requireAuth } from '../auth.js';
import { getTenancyMode, tenantOf } from '../tenancy.js';
import { getNetworkMembership, networkProxy, NetworkProxyError } from '../network-client.js';
import { getTenantBillingState } from '../billing-plan.js';
import { brandSetupFor } from '../brand-setup.js';
import { getWhiteLabelState } from '../white-label.js';
import { WIZARD_LAST_STEP, readOnboardingSettings, saveOnboardingSettings } from '../onboarding-settings.js';
import { db as platformDb } from '../db.js';
import { getSetupWizardSettings, getSupportSettings, getTrackingGateSettings } from '../platform-settings.js';
import { isTrackingVerified } from '../tracking-verification.js';
import { findSiteImages, type SiteImage } from '../brand-site-images.js';
import { KeyedLimiter } from '../middleware/rate-limit.js';

export const onboardingRouter = Router();

interface BrandOnboardingStatus {
  brandInfoComplete: boolean;
  campaignCount: number;
  networkConnected: boolean;
  offeringPublishedCount: number;
  /** The brand said "Not now" to the Network listing. Joining the Network
   *  clears it (onboarding-settings.ts). */
  networkListingSkipped: boolean;
  partnerCount: number;
  /** Pending creator applications waiting for brand approval on the
   *  Network. Drives the "X partners are waiting" subscribe-now banner
   *  on the Dashboard. 0 when Network is unreachable or not connected. */
  pendingPartnershipRequests: number;
  /** True when billing is set up OR not required (selfhost / enterprise). */
  billingReady: boolean;
  /** ISO timestamp the in-product evaluation window ends. Null when there's
   *  no trial concept (selfhost / enterprise / legacy tenants). The UI
   *  shows "Subscribe by <date>" / urgency styling off this. */
  trialEndsAt: string | null;
  /** Whole days from now until trialEndsAt. Negative when expired. Null
   *  when trialEndsAt is null. */
  trialDaysRemaining: number | null;
  /** OpenPartner has seen real conversion data (SDK identify / events /
   *  a verified coupon redemption) — partners can actually be credited. */
  trackingInstalled: boolean;
  /** The brand has a logo. Required of a brand in review. */
  logoSet: boolean;
  /** Brand review state; a pending brand's listing stays hidden. */
  approvalStatus: 'pending' | 'approved' | 'rejected';
  /** True once everything actionable is done — card hides. */
  complete: boolean;
  /** The first-run setup wizard (hosted). `available`: this brand may use
   *  it. `redirect`: the portal should open it instead of the dashboard. */
  wizard: SetupWizardStatus;
}

export interface SetupWizardStatus {
  available: boolean;
  redirect: boolean;
  /** The brand may open nothing else: it is in signup review and still has
   *  a step of its own to do (setupWizardRequired). */
  required: boolean;
  completedAt: string | null;
  exitedAt: string | null;
  /** The furthest step saved; the wizard resumes after it. */
  step: number;
  /** The program the wizard edits: the brand's oldest. */
  programId: string | null;
  /** Hint lines for the commission step (platform-settings.ts). */
  hints: { percent: string; fixed: string };
}

/**
 * Who gets the wizard: a hosted (multi-tenant) brand, with the operator
 * switch on, that either has no program yet or already started the wizard.
 * A brand that set itself up before the wizard existed has programs and no
 * start stamp, so it never sees it.
 */
export function setupWizardStatus(input: {
  multiTenant: boolean;
  enabled: boolean;
  hints: { percent: string; fixed: string };
  campaignCount: number;
  firstProgramId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  exitedAt: string | null;
  step: number;
  /** setupWizardRequired. Overrides the switch, "Finish later" and a
   *  finished wizard: the steps it stands for are still open. */
  required?: boolean;
}): SetupWizardStatus {
  const required = input.multiTenant && input.required === true;
  const eligible = input.multiTenant && input.enabled && (input.campaignCount === 0 || !!input.startedAt);
  const available = required || (eligible && !input.completedAt);
  return {
    available,
    redirect: required || (available && !input.exitedAt),
    required,
    completedAt: input.completedAt,
    exitedAt: input.exitedAt,
    step: input.step,
    programId: input.firstProgramId,
    hints: input.hints,
  };
}

/**
 * A hosted brand in signup review is held in the wizard until the steps that
 * are its own are done: a program, a logo (a listing without one looks
 * abandoned), and verified tracking (the wizard's last step,
 * tracking-verification.ts). We approve after that, so until then no
 * other page helps it. An approved brand is never held, which is also the
 * way out for one that can't verify yet: an operator's "Approve anyway".
 */
export function setupWizardRequired(input: {
  approvalStatus: 'pending' | 'approved' | 'rejected';
  campaignCount: number;
  logoSet: boolean;
  trackingInstalled: boolean;
}): boolean {
  return input.approvalStatus === 'pending' && !(input.campaignCount > 0 && input.logoSet && input.trackingInstalled);
}

onboardingRouter.get('/admin/onboarding-status', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);

  // Brand info is "complete" if either program_settings.programName is
  // explicitly set OR the Tenant has a displayName from signup. We
  // accept the signup value because re-typing it in Settings just to
  // satisfy a checkbox is dumb.
  // Every count names the tenant: a pool that bypasses RLS would otherwise
  // tick these boxes from other tenants' rows.
  const programRow = await db(TABLES.Config).where({ tenantId, key: 'program_settings' }).first();
  const programName = ((programRow?.value as { programName?: string })?.programName ?? '').trim();
  const tenant = await db('Tenant').where({ id: tenantId }).first(['displayName', 'logoUrl']);
  const logoSet = !!tenant?.logoUrl;
  const displayName = ((tenant?.displayName as string | undefined) ?? '').trim();
  const brandInfoComplete = programName.length > 0 || displayName.length > 0;

  const campaignRows = await db<ProgramRow>(TABLES.Program)
    .where({ tenantId })
    .count<Array<{ count: string }>>({ count: '*' });
  const campaignCount = Number(campaignRows[0]?.count ?? 0);

  const partnerRows = await db<PartnerRow>(TABLES.Partner)
    .where({ tenantId })
    .whereNull('revokedAt')
    .count<Array<{ count: string }>>({ count: '*' });
  const partnerCount = Number(partnerRows[0]?.count ?? 0);

  const membership = await getNetworkMembership(db, tenantId);
  const networkConnected = !!(membership?.enabled && membership.vendorTokenCiphertext);

  // Offering count: only when connected. Network would 503 otherwise
  // and we don't want a transient Network outage to block onboarding.
  let offeringPublishedCount = 0;
  let pendingPartnershipRequests = 0;
  if (networkConnected) {
    try {
      const r = await networkProxy.listOfferings(db, tenantId);
      offeringPublishedCount = Array.isArray(r.offerings)
        ? r.offerings.filter((o: unknown) => (o as { published?: boolean }).published).length
        : 0;
    } catch (err) {
      if (!(err instanceof NetworkProxyError)) throw err;
      // Leave as 0; surface as "not done yet" rather than failing the
      // whole probe because the Network can't be reached.
    }
    try {
      const r = await networkProxy.listRequests(db, tenantId, 'pending');
      pendingPartnershipRequests = Array.isArray(r.requests) ? r.requests.length : 0;
    } catch (err) {
      if (!(err instanceof NetworkProxyError)) throw err;
      // Same fallback semantics — Network outage shouldn't suppress
      // the rest of the onboarding probe.
    }
  }

  // Billing readiness: selfhost has no billing, so always "ready".
  // Enterprise tenants are billed out of band — we treat as "ready"
  // since there's no Checkout flow for them. Everyone else needs an
  // active Stripe subscription.
  const billingState = await getTenantBillingState(db, tenantId);
  const billingReady =
    billingState.mode === 'selfhost' ||
    billingState.plan === 'enterprise' ||
    !!billingState.stripeSubscriptionId;

  // Surface the signup-set evaluation window so the dashboard can render
  // a "Subscribe by <date>" pressure task instead of an "activate trial"
  // task. Selfhost + enterprise + legacy tenants without a trialEndsAt
  // get null — the UI falls back to a plain "Set up billing" label.
  const trialEndsAt = billingState.trialEndsAt;
  let trialDaysRemaining: number | null = null;
  if (trialEndsAt) {
    const msPerDay = 24 * 60 * 60 * 1000;
    trialDaysRemaining = Math.ceil((trialEndsAt.getTime() - Date.now()) / msPerDay);
  }

  const setup = (await brandSetupFor(db, [tenantId])).get(tenantId);
  const trackingInstalled = !!setup?.steps.find((s) => s.key === 'tracking')?.done;
  const approvalRow = await db('Tenant').where({ id: tenantId }).first(['approvalStatus']);
  const approvalStatus = (approvalRow?.approvalStatus as BrandOnboardingStatus['approvalStatus'] | undefined) ?? 'approved';

  // Listing on the Network is optional. A white-label brand can't join it
  // (the portal drops both Network steps for it), and any other brand can
  // skip it. "Offer the Network to your partners" (autoEnroll) says
  // nothing either way: it is about partners, not the brand's listing.
  const onboarding = await readOnboardingSettings(db, tenantId);
  const { networkListingSkipped } = onboarding;
  const whiteLabel = (await getWhiteLabelState(db, tenantId)).effective;
  const networkSettled =
    whiteLabel || networkListingSkipped || (networkConnected && offeringPublishedCount > 0);

  const complete =
    trackingInstalled &&
    brandInfoComplete &&
    campaignCount > 0 &&
    networkSettled &&
    partnerCount > 0 &&
    billingReady;

  const wizardSettings = await getSetupWizardSettings(platformDb);
  const firstProgram = await db<ProgramRow>(TABLES.Program).where({ tenantId }).orderBy('createdAt', 'asc').first('id');
  const wizard = setupWizardStatus({
    multiTenant: getTenancyMode() === 'multi',
    enabled: wizardSettings.enabled,
    hints: wizardSettings.hints,
    campaignCount,
    firstProgramId: firstProgram?.id ?? null,
    startedAt: onboarding.wizardStartedAt,
    completedAt: onboarding.wizardCompletedAt,
    exitedAt: onboarding.wizardExitedAt,
    step: onboarding.wizardStep,
    required: setupWizardRequired({ approvalStatus, campaignCount, logoSet, trackingInstalled }),
  });

  const out: BrandOnboardingStatus = {
    brandInfoComplete,
    campaignCount,
    networkConnected,
    offeringPublishedCount,
    networkListingSkipped,
    partnerCount,
    pendingPartnershipRequests,
    billingReady,
    trialEndsAt: trialEndsAt ? trialEndsAt.toISOString() : null,
    trialDaysRemaining,
    trackingInstalled,
    logoSet,
    approvalStatus,
    complete,
    wizard,
  };
  res.json(out);
});

/**
 * Whether the portal locks the pages that only work once partners can join
 * (Partners, Commissions, Payouts, the Network's creator pages): while the
 * brand has no partner yet and isn't both approved and tracking-verified
 * (tracking-verification.ts). A brand that already has partners keeps every
 * page, whatever its state. The setup pages are never locked. Hosted only:
 * a self-hosted install is its own operator.
 */
onboardingRouter.get('/admin/setup-lock', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const tenant = await db('Tenant').where({ id: tenantId }).first(['approvalStatus']);
  const approved = (tenant?.approvalStatus ?? 'approved') === 'approved';
  const verified = await isTrackingVerified(db, tenantId);
  const hasPartner = !!(await db(TABLES.Partner).where({ tenantId }).first('id'));
  const { enforceFrom } = await getTrackingGateSettings(platformDb);
  res.json({
    locked: getTenancyMode() === 'multi' && !hasPartner && !(approved && verified),
    reason: !approved ? 'review' : !verified ? 'tracking' : null,
    trackingVerified: verified,
    trackingGateFrom: enforceFrom,
  });
});

/** Each lookup is a dozen or so fetches of someone's site. */
const siteImagesLimit = new KeyedLimiter(20, 60 * 60_000);

const inline = (image: SiteImage | null) =>
  image && { contentType: image.contentType, data: image.bytes.toString('base64') };

/**
 * `?programId=`: the logo and cover image found on the site that program
 * sends visitors to (brand-site-images.ts), for the setup wizard to offer.
 * The files come back in the body and nothing is saved: what the brand keeps,
 * the portal uploads like any other (POST /uploads/logo, /uploads/program-cover).
 * Either is null when the site has none we can use.
 */
onboardingRouter.get('/admin/site-images', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const query = z.object({ programId: z.string().min(1).max(64) }).safeParse(req.query);
  if (!query.success) return res.status(400).json({ error: 'invalid_query', detail: query.error.flatten() });
  const program = await db<ProgramRow>(TABLES.Program)
    .where({ tenantId, id: query.data.programId })
    .first('destinationUrl');
  if (!program) return res.status(404).json({ error: 'program_not_found' });
  if (!siteImagesLimit.hit(tenantId)) return res.status(429).json({ error: 'too_many_lookups' });
  const found = await findSiteImages(program.destinationUrl);
  res.json({ logo: inline(found.logo), cover: inline(found.cover) });
});

/**
 * The address a brand admin writes to for help with the platform itself
 * (platform-settings.ts), for the sidebar's Help link. Hosted only: null on
 * a single-tenant install, and until an operator sets one.
 */
onboardingRouter.get('/admin/platform-support', requireAuth, requireAdmin, async (_req, res) => {
  res.json({ email: getTenancyMode() === 'multi' ? (await getSupportSettings(platformDb)).email : null });
});

export const onboardingSettingsSchema = z.object({
  networkListingSkipped: z.boolean().optional(),
  /** Setup wizard progress (onboarding-settings.ts). Started and completed
   *  are one-way; exited is "Finish later" and its undo. */
  wizardStarted: z.literal(true).optional(),
  wizardCompleted: z.literal(true).optional(),
  wizardExited: z.boolean().optional(),
  wizardStep: z.number().int().min(0).max(WIZARD_LAST_STEP).optional(),
});

onboardingRouter.get('/config/onboarding', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  res.json(await readOnboardingSettings(db, tenantId));
});

/** "Not now" (and its undo) on the Getting started card's Network step,
 *  and the setup wizard's progress. Omitted fields keep their value. */
onboardingRouter.post('/config/onboarding', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const body = onboardingSettingsSchema.safeParse(req.body ?? {});
  if (!body.success) return res.status(400).json({ error: 'invalid_body', detail: body.error.flatten() });
  res.json(await saveOnboardingSettings(db, tenantId, body.data));
});
