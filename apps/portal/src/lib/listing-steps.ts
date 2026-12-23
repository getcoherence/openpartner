/**
 * The numbered steps a brand in signup review works through to get listed
 * ("Step 3: Set up tracking"). The dashboard's card and the banner on every
 * admin page read the same list, so they never disagree about what is next.
 *
 * The last step is ours: an operator approves the brand once the steps
 * before it are done (tracking above all, see tracking-verification.ts on
 * the API). It can't be clicked and is never `done` while the brand is
 * pending; `next` is null once the brand has nothing left that we wait for.
 */

export interface BrandOnboardingStatus {
  brandInfoComplete: boolean;
  campaignCount: number;
  networkConnected: boolean;
  offeringPublishedCount: number;
  /** "Not now" to the Network listing. Absent on an older API, which
   *  doesn't know the setting (the control stays hidden). */
  networkListingSkipped?: boolean;
  partnerCount: number;
  pendingPartnershipRequests: number;
  billingReady: boolean;
  trialEndsAt: string | null;
  trialDaysRemaining: number | null;
  /** Absent on an older API — treated as not-yet-known (step hidden). */
  trackingInstalled?: boolean;
  /** Absent on an older API, which doesn't require one (step hidden). */
  logoSet?: boolean;
  approvalStatus?: 'pending' | 'approved' | 'rejected';
  complete: boolean;
  /** The first-run setup wizard; absent on an older API. */
  wizard?: { available: boolean; required?: boolean };
}

export type ListingStepKey = 'program' | 'logo' | 'marketplace' | 'tracking' | 'review';

export interface ListingStep {
  key: ListingStepKey;
  /** 1-based, as shown: "Step 2". */
  number: number;
  label: string;
  hint?: string;
  done: boolean;
  /** Set aside with "Not now" (the marketplace step only). */
  skipped: boolean;
  /** Where the brand does it. Null for the review step, which is ours. */
  href: string | null;
}

export interface ListingSteps {
  /** "Get listed", or "Go live" for a brand with no marketplace listing. */
  title: string;
  steps: ListingStep[];
  /** The first step the brand still has to do; null once only review is left. */
  next: ListingStep | null;
}

/** Null unless the brand is in signup review. */
export function listingSteps(
  data: BrandOnboardingStatus,
  opts: { whiteLabel: boolean; tenantBase: string },
): ListingSteps | null {
  if (data.approvalStatus !== 'pending') return null;
  const { whiteLabel, tenantBase } = opts;
  const skipped = data.networkListingSkipped === true;
  const mine: Array<Omit<ListingStep, 'number'>> = [
    {
      key: 'program',
      label: 'Create a program',
      done: data.campaignCount > 0,
      skipped: false,
      href: `${tenantBase}/admin/programs`,
    },
  ];
  if (data.logoSet !== undefined) {
    mine.push({
      key: 'logo',
      label: 'Add your logo',
      done: data.logoSet,
      skipped: false,
      href: `${tenantBase}/admin/settings`,
    });
  }
  // A white-label brand is kept off the marketplace, so it has no such step.
  if (!whiteLabel) {
    mine.push({
      key: 'marketplace',
      label: 'Share it on the marketplace',
      hint: skipped ? 'Skipped' : 'Optional',
      done: data.networkConnected && data.offeringPublishedCount > 0,
      skipped,
      href: data.networkConnected ? `${tenantBase}/admin/programs` : `${tenantBase}/admin/network`,
    });
  }
  if (data.trackingInstalled !== undefined) {
    mine.push({
      key: 'tracking',
      label: 'Set up tracking',
      hint: 'Send a test click',
      done: data.trackingInstalled,
      skipped: false,
      href: `${tenantBase}/admin/tracking-health`,
    });
  }
  // The marketplace is the brand's choice, so it never holds review up: what
  // we wait for is a program, a logo and verified tracking, as the wizard does
  // (setupWizardRequired on the API).
  const next = mine.find((s) => !s.done && s.key !== 'marketplace') ?? null;
  const steps: ListingStep[] = mine.map((s, i) => ({ ...s, number: i + 1 }));
  steps.push({
    key: 'review',
    number: steps.length + 1,
    label: 'We approve your brand',
    hint: next ? 'After the steps above' : 'In review. We’ll email you.',
    done: false,
    skipped: false,
    href: null,
  });
  const listed = !whiteLabel && !skipped;
  return {
    title: listed ? 'Get listed' : 'Go live',
    steps,
    next: next ? steps.find((s) => s.key === next.key)! : null,
  };
}
