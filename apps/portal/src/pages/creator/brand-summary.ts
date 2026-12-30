/**
 * A brand's programs summarised for its Discover card: the in-app twin of
 * the marketing site's summarizeBrand (openpartner-marketing,
 * src/lib/offerings.ts). Programs with the same terms read exactly as one
 * program would; otherwise the commission is the range across them, so the
 * card never promises a rate only some programs pay.
 *
 * Creator Discover and the brand portal's partner Discover
 * (pages/partner/Discover.tsx) both read it.
 */
import {
  formatCustomerReward,
  formatPercent,
  renderCommissionSummary,
  trimNumber,
  type CommissionSubRuleLike,
  type CustomerRewardLike,
  type RecruiterShareLike,
} from '../../lib/commission-summary.js';

export interface SummaryTerms {
  commissionDescription?: string;
  commissionRules?: CommissionSubRuleLike[];
  recurring?: boolean;
  customerReward?: CustomerRewardLike | null;
  recruiterCommission?: RecruiterShareLike | null;
  attributionWindowDays?: number;
  categories?: string[];
}

/** The partner-side commission: derived from the rules, else the Network's
 *  stored text (offerings predating compound rules). */
export function commissionLineOf(terms: SummaryTerms): string | null {
  return terms.commissionRules
    ? renderCommissionSummary(terms.commissionRules, null)
    : (terms.commissionDescription ?? null);
}

/** "30" when every value is the same, else "10–30". */
function rangeOf(values: number[]): string | null {
  if (values.length === 0) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  return min === max ? trimNumber(min) : `${trimNumber(min)}–${trimNumber(max)}`;
}

/** "$50" or "$10–50 EUR" across fixed rules; null when they mix currencies. */
function fixedRange(rules: CommissionSubRuleLike[]): string | null {
  const currencies = new Set(rules.map((r) => (r.currency ?? 'usd').toUpperCase()));
  if (rules.length === 0 || currencies.size > 1) return null;
  const cur = [...currencies][0];
  return `$${rangeOf(rules.map((r) => r.value))}${cur !== 'USD' ? ` ${cur}` : ''}`;
}

const isRecurring = (t: SummaryTerms) => (t.commissionRules ?? []).some((r) => r.recurring) || !!t.recurring;

export function brandCommissionLine(programs: SummaryTerms[]): string | null {
  const lines = programs.map(commissionLineOf);
  if (lines.every((l) => l === lines[0])) return lines[0] ?? null;
  const rules = programs.flatMap((t) => t.commissionRules ?? []);
  const percents = rules.filter((r) => r.type === 'percent').map((r) => r.value);
  const fixed = rules.filter((r) => r.type === 'fixed');
  const varies = programs.every(isRecurring) ? 'recurring, varies by program' : 'varies by program';
  if (percents.length > 0) {
    return fixed.length > 0
      ? `${rangeOf(percents)}% or ${fixedRange(fixed) ?? 'a flat fee'} flat on some programs`
      : `${rangeOf(percents)}% ${varies}`;
  }
  const flat = fixedRange(fixed);
  return flat ? `${flat} ${varies}` : 'Varies by program';
}

/** The brand fields an /offerings feed item carries on every program. */
export interface VendorFields {
  vendorId: string;
  vendorName: string;
  vendorLogoUrl: string | null;
  vendorPartnerCount: number;
  featured?: boolean;
}

/** One brand with its programs: an entry of the Network's GET /marketplace/brands. */
export interface BrandEntry<P> {
  /** 'program' = a single program featured on its own, the only one in
   *  `offerings`. Set on the feed's featured entries. */
  kind?: 'brand' | 'program';
  vendorId: string;
  vendorName: string;
  vendorLogoUrl: string | null;
  vendorPartnerCount: number;
  featured: boolean;
  programCount: number;
  offerings: P[];
}

/** The Network's GET /marketplace/brands. `featured` holds the featured
 *  brands and programs in the operator's order; a Network that predates
 *  featuring a single program omits it and leads `brands` with its featured
 *  brands. */
export interface BrandFeed<P> {
  brands: BrandEntry<P>[];
  featured?: BrandEntry<P>[];
}

/** Discover's cards in order: what's featured, then every other brand. */
export function discoverCards<P>({ brands, featured }: BrandFeed<P>): BrandEntry<P>[] {
  return featured ? [...featured, ...brands.filter((b) => !b.featured)] : brands;
}

/** A brand can have its own card and one per featured program. */
export function cardKey(entry: BrandEntry<{ id: string }>): string {
  return entry.kind === 'program' ? entry.offerings[0]!.id : entry.vendorId;
}

/** An /offerings feed grouped by brand, in feed order: Discover's feed on a
 *  Network predating GET /marketplace/brands. */
export function groupByBrand<O extends VendorFields>(offerings: O[]): BrandEntry<Omit<O, keyof VendorFields>>[] {
  const byVendor = new Map<string, BrandEntry<Omit<O, keyof VendorFields>>>();
  for (const { vendorId, vendorName, vendorLogoUrl, vendorPartnerCount, featured, ...program } of offerings) {
    const brand = byVendor.get(vendorId) ?? {
      vendorId,
      vendorName,
      vendorLogoUrl,
      vendorPartnerCount,
      featured: !!featured,
      programCount: 0,
      offerings: [],
    };
    brand.offerings.push(program);
    brand.programCount += 1;
    byVendor.set(vendorId, brand);
  }
  return [...byVendor.values()];
}

/** One value when every program agrees, else null. */
function shared<T>(values: T[]): T | null {
  return values.length > 0 && values.every((v) => v === values[0]) ? values[0]! : null;
}

/** What a brand's Discover card shows, across the programs it lists. */
export function summarizeBrandTerms(programs: SummaryTerms[]) {
  const rewards = programs.map((t) => (t.customerReward ? formatCustomerReward(t.customerReward) : null));
  const recruits = programs.map((t) => (t.recruiterCommission ? formatPercent(t.recruiterCommission.percent) : null));
  const sharedReward = shared(rewards);
  const sharedRecruits = shared(recruits);

  // The categories most of its programs share lead.
  const tally = new Map<string, number>();
  for (const t of programs) for (const c of t.categories ?? []) tally.set(c, (tally.get(c) ?? 0) + 1);
  const window = rangeOf(programs.map((t) => t.attributionWindowDays).filter((d): d is number => d != null));

  return {
    commissionLine: brandCommissionLine(programs),
    reward: sharedReward ? `Customers: ${sharedReward}` : rewards.some(Boolean) ? 'Audience discount' : null,
    recruits: sharedRecruits ? `Pays for recruits: ${sharedRecruits}` : recruits.some(Boolean) ? 'Pays for recruits' : null,
    categories: [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([slug]) => slug),
    window: window ? `${window}d window` : null,
  };
}
