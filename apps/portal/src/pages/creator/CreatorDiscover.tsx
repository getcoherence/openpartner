import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { Circle, Globe, HelpCircle } from 'lucide-react';
import { Button, Card, EmptyState, ErrorBanner, Input, Label, Page, Select } from '../../ui.js';
import { theme } from '../../theme.js';
import { plainDescription } from '../../lib/description.js';
import { ApiError, creatorApi, creatorPath, inPromoteArea } from './creator-api.js';
import {
  formatCustomerReward,
  formatPercent,
  type CommissionSubRuleLike,
  type CustomerRewardLike,
  type RecruiterShareLike,
} from '../../lib/commission-summary.js';
import { PROGRAM_CATEGORIES, categoryLabel } from '@openpartner/db';
import { ListingBanner, type OfferingVideo } from './ListingBanner.js';
import {
  cardKey,
  commissionLineOf,
  discoverCards,
  groupByBrand,
  summarizeBrandTerms,
  type BrandEntry,
  type BrandFeed,
  type VendorFields,
} from './brand-summary.js';

export type MyStatus = 'none' | 'pending' | 'approved' | 'rejected' | 'cancelled';
type AttributionModel = 'last_click' | 'first_click' | 'linear' | 'position';

export interface OfferingTerms {
  commissionDescription?: string;
  cookieWindowDays?: number;
  payoutCadence?: string;
  payoutHoldbackDays?: number;
  attributionWindowDays?: number;
  attributionModel?: AttributionModel;
  /** Legacy single-rule mirror — still surfaced for older offerings
   *  whose Network row predates the compound-rules refactor. */
  commissionType?: 'percent' | 'fixed';
  commissionValue?: number;
  recurring?: boolean;
  /** Compound rule snapshot. Preferred — when present we re-derive the
   *  display summary client-side so even an offering whose Network
   *  commissionDescription wasn't re-stamped renders rule-faithfully. */
  commissionRules?: CommissionSubRuleLike[];
  /** Customer-side reward. Drives the "Dual reward" chip + extends the
   *  derived summary with "customers get …". */
  customerReward?: CustomerRewardLike | null;
  /** Curated category slugs (PROGRAM_CATEGORIES). Drives both the
   *  Category filter and the chip strip. */
  categories?: string[];
  /** ISO timestamp when the bound vendor  Program expires. Null =
   *  indefinite (no end date). Absent = legacy offering created
   *  before the snapshot was added — duration UI omits the chip
   *  rather than guessing. */
  campaignEndsAt?: string | null;
  /** What the program pays of the commissions of partners you recruit.
   *  Drives the "Pays for recruits" chip and filter. */
  recruiterCommission?: RecruiterShareLike | null;
}

interface OfferingListItem {
  id: string;
  title: string;
  description: string | null;
  productUrl: string;
  vendorId: string;
  vendorName: string;
  vendorLogoUrl: string | null;
  vendorPartnerCount: number;
  terms: OfferingTerms;
  createdAt: string;
  myStatus: MyStatus;
  /** Operator-featured brand or program — the Network lists these first. */
  featured?: boolean;
  /** Brand's banner; null = logo-wash fallback. */
  coverImageUrl?: string | null;
  /** The program's own logo; null = the brand's. */
  logoUrl?: string | null;
  video?: OfferingVideo | null;
}

/** One program inside a brand entry: the vendor fields live on the brand. */
type BrandProgram = Omit<OfferingListItem, keyof VendorFields>;

/** One brand with its programs — the Network's GET /marketplace/brands. */
type BrandListItem = BrandEntry<BrandProgram>;

/** Discover's feed, one entry per brand so a brand with many programs takes
 *  one card. A Network predating /marketplace/brands 404s it; then its
 *  /offerings feed is grouped here instead. */
async function loadBrands(sort: 'newest' | 'popular'): Promise<BrandListItem[]> {
  const qs = sort === 'newest' ? '' : `&sort=${sort}`;
  try {
    return discoverCards(await creatorApi<BrandFeed<BrandProgram>>(`/marketplace/brands?limit=100${qs}`));
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) throw err;
  }
  const { offerings } = await creatorApi<{ offerings: OfferingListItem[] }>(`/offerings?limit=100${qs}`);
  return groupByBrand(offerings);
}

const MODEL_LABELS: Record<AttributionModel, string> = {
  last_click: 'Last click',
  first_click: 'First click',
  linear: 'Linear',
  position: 'Position',
};

/** Days between now and `endsAt`, rounded up. Returns null when the
 *  field is unknown (legacy offering) or explicitly null (indefinite)
 *  — both qualify for any "min remaining" filter since they're at least
 *  as long as any bounded program. Returns 0 for already-ended (which
 *  shouldn't appear in the listing but defensively guards the UI). */
function daysRemaining(endsAt: string | null | undefined): number | null {
  if (endsAt === undefined || endsAt === null) return null;
  const end = new Date(endsAt);
  if (Number.isNaN(end.getTime())) return null;
  const ms = end.getTime() - Date.now();
  if (ms <= 0) return 0;
  return Math.ceil(ms / (24 * 60 * 60 * 1000));
}

/** Render-ready chip describing the program's runway. Returns null
 *  for unknown (no chip — don't lie about Ongoing). `kind: 'soon'`
 *  bumps the chip to accent tone so a 12-day window pops vs a 6-month
 *  one. */
function formatDuration(
  endsAt: string | null | undefined,
): { label: string; kind: 'ongoing' | 'soon' | 'date' } | null {
  if (endsAt === undefined) return null;
  if (endsAt === null) return { label: 'Ongoing', kind: 'ongoing' };
  const end = new Date(endsAt);
  if (Number.isNaN(end.getTime())) return null;
  const days = daysRemaining(endsAt);
  if (days === null || days <= 0) return null;
  if (days <= 14) return { label: `Ends in ${days}d`, kind: 'soon' };
  if (days <= 60) return { label: `Ends in ${days}d`, kind: 'date' };
  // For longer windows show the actual date — "Ends in 184d" is harder
  // to picture than "Ends Sep 12".
  const now = new Date();
  const fmt = end.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(end.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
  return { label: `Ends ${fmt}`, kind: 'date' };
}

export function CreatorDiscoverPage() {
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [sort, setSort] = useState<'newest' | 'popular'>('newest');

  // Filter state. All filter-by-* defaults to 'any' so the grid renders
  // the full result set on first load. Client-side filter — the network
  // /offerings endpoint stays simple, and the dataset is small enough at
  // launch (a few hundred offerings) that filtering in the browser is
  // imperceptible. Move to server-side when we cross ~1k.
  const [model, setModel] = useState<'any' | AttributionModel>('any');
  const [maxHoldback, setMaxHoldback] = useState<'any' | '0' | '14' | '30' | '60' | '90'>('any');
  const [minWindow, setMinWindow] = useState<'any' | '30' | '60' | '90'>('any');
  const [recurringOnly, setRecurringOnly] = useState(false);
  const [recruitsOnly, setRecruitsOnly] = useState(false);
  const [minCommission, setMinCommission] = useState<'any' | '10' | '20' | '30'>('any');
  /** Selected category slug, or 'any'. Single-select keeps the filter
   *  bar compact; brands tag a program with up to 5 categories so the
   *  match still picks up multi-tagged programs. */
  const [category, setCategory] = useState<'any' | string>('any');
  // Min remaining runway on the program. Indefinite (no end date) and
  // unknown (legacy offerings without a snapshot) always qualify —
  // they're at least as long as any bounded program, so excluding them
  // would over-hide.
  const [minDuration, setMinDuration] = useState<'any' | '30' | '90' | '365'>('any');
  // Filters start collapsed: with only a few programs on the Network they
  // take more room than they save. The Filters button opens them, and
  // shows how many are set.
  const [showFilters, setShowFilters] = useState(false);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQ(q.trim()), 250);
    return () => window.clearTimeout(t);
  }, [q]);

  const { data, isLoading, error } = useQuery({
    queryKey: ['creator-discover', sort],
    queryFn: () => loadBrands(sort),
    retry: false,
  });

  // A brand shows when any of its programs passes the search and filters,
  // and its card says how many do.
  const filtered = useMemo(() => {
    if (!data) return [];
    const query = debouncedQ.toLowerCase();
    const programMatches = (o: BrandProgram, vendorName: string) => {
      const t = o.terms ?? {};
      if (query && ![vendorName, o.title, o.description ?? ''].join(' ').toLowerCase().includes(query)) return false;
      if (model !== 'any' && t.attributionModel !== model) return false;
      if (maxHoldback !== 'any') {
        const cap = Number(maxHoldback);
        const h = t.payoutHoldbackDays ?? 0;
        if (h > cap) return false;
      }
      if (minWindow !== 'any') {
        const min = Number(minWindow);
        const w = t.attributionWindowDays ?? 0;
        if (w < min) return false;
      }
      if (recurringOnly && !t.recurring) return false;
      if (recruitsOnly && !t.recruiterCommission) return false;
      if (minCommission !== 'any') {
        const min = Number(minCommission);
        // Only filter by commission % when the offering explicitly
        // exposes a percent rule. Fixed-fee offerings stay visible
        // (they're a different shape; filtering them out would over-
        // hide).
        if (t.commissionType === 'percent' && (t.commissionValue ?? 0) < min) return false;
      }
      if (minDuration !== 'any') {
        const min = Number(minDuration);
        const remaining = daysRemaining(t.campaignEndsAt);
        // null = indefinite OR unknown — always qualifies (longest
        // possible runway). Bounded programs only qualify when their
        // remaining days clear the threshold.
        if (remaining !== null && remaining < min) return false;
      }
      if (category !== 'any') {
        const cats = t.categories ?? [];
        if (!cats.includes(category)) return false;
      }
      return true;
    };
    return data
      .map((brand) => ({ brand, matching: brand.offerings.filter((o) => programMatches(o, brand.vendorName)) }))
      .filter((b) => b.matching.length > 0);
  }, [data, debouncedQ, model, maxHoldback, minWindow, recurringOnly, recruitsOnly, minCommission, minDuration, category]);

  const activeFilterCount =
    (model !== 'any' ? 1 : 0) +
    (maxHoldback !== 'any' ? 1 : 0) +
    (minWindow !== 'any' ? 1 : 0) +
    (recurringOnly ? 1 : 0) +
    (recruitsOnly ? 1 : 0) +
    (minCommission !== 'any' ? 1 : 0) +
    (minDuration !== 'any' ? 1 : 0) +
    (category !== 'any' ? 1 : 0);

  function clearFilters() {
    setModel('any');
    setMaxHoldback('any');
    setMinWindow('any');
    setRecurringOnly(false);
    setRecruitsOnly(false);
    setMinCommission('any');
    setMinDuration('any');
    setCategory('any');
  }

  return (
    <Page title="Discover programs" subtitle="Partner programs across the OpenPartner Network. Apply to any.">
      <ErrorBanner error={error} />
      <CreatorOnboarding />
      <RecommendedStrip />
      <Card>
        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 240 }}>
            <Label>Search</Label>
            <Input placeholder="Brand, program or description…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div style={{ minWidth: 160 }}>
            <Label>Sort</Label>
            <Select value={sort} onChange={(e) => setSort(e.target.value as 'newest' | 'popular')}>
              <option value="newest">Newest</option>
              <option value="popular">Most partners</option>
            </Select>
          </div>
          <button
            type="button"
            aria-expanded={showFilters}
            onClick={() => setShowFilters((s) => !s)}
            style={{
              background: showFilters ? `${theme.accentA15}` : 'transparent',
              border: `1px solid ${showFilters ? theme.accent : theme.border}`,
              borderRadius: theme.radiusSm,
              color: showFilters ? theme.accentText : theme.text,
              cursor: 'pointer',
              padding: '9px 14px',
              fontSize: 13,
              fontWeight: 500,
              whiteSpace: 'nowrap',
            }}
          >
            Filters{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ''}
          </button>
        </div>
        {showFilters && (
          <div
            style={{
              marginTop: 14,
              paddingTop: 14,
              borderTop: `1px solid ${theme.borderSubtle}`,
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
              gap: 12,
            }}
          >
            <div>
              <LabelWithHelp
                label="Attribution model"
                hint="How the brand splits credit when a customer touches several creator links before converting. Last click pays the most recent referrer; first click pays the discoverer; linear/position split across all touches."
              />
              <Select value={model} onChange={(e) => setModel(e.target.value as typeof model)}>
                <option value="any">Any</option>
                <option value="last_click">Last click</option>
                <option value="first_click">First click</option>
                <option value="linear">Linear</option>
                <option value="position">Position</option>
              </Select>
            </div>
            <div>
              <LabelWithHelp
                label="Min attribution window"
                hint="The longest gap between someone's click on your link and their eventual purchase that still pays you. Bigger window = more conversions credited to you, especially for products with long evaluation cycles."
              />
              <Select value={minWindow} onChange={(e) => setMinWindow(e.target.value as typeof minWindow)}>
                <option value="any">Any</option>
                <option value="30">≥ 30 days</option>
                <option value="60">≥ 60 days</option>
                <option value="90">≥ 90 days</option>
              </Select>
            </div>
            <div>
              <LabelWithHelp
                label="Max payout holdback"
                hint="Time after a customer converts before the brand can approve + pay your commission. Aligns with their refund window or trial — shorter holdback = faster cash, but expect some clawbacks if customers cancel."
              />
              <Select value={maxHoldback} onChange={(e) => setMaxHoldback(e.target.value as typeof maxHoldback)}>
                <option value="any">Any</option>
                <option value="0">No holdback</option>
                <option value="14">≤ 14 days</option>
                <option value="30">≤ 30 days</option>
                <option value="60">≤ 60 days</option>
                <option value="90">≤ 90 days</option>
              </Select>
            </div>
            <div>
              <LabelWithHelp
                label="Min commission"
                hint="Lower bound on the percent-of-sale commission. Filters by the program's stated rate — fixed-fee programs (e.g. $50 per signup) stay visible regardless, since percent thresholds don't apply to them."
              />
              <Select value={minCommission} onChange={(e) => setMinCommission(e.target.value as typeof minCommission)}>
                <option value="any">Any</option>
                <option value="10">≥ 10%</option>
                <option value="20">≥ 20%</option>
                <option value="30">≥ 30%</option>
              </Select>
            </div>
            <div>
              <LabelWithHelp
                label="Category"
                hint="Industry / product type the brand tagged this program with. Programs can carry up to 5 categories, so a 'SaaS analytics tool' shows up under both SaaS and Analytics."
              />
              <Select value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="any">Any</option>
                {PROGRAM_CATEGORIES.map((c) => (
                  <option key={c.slug} value={c.slug}>{c.label}</option>
                ))}
              </Select>
            </div>
            <div>
              <LabelWithHelp
                label="Min remaining duration"
                hint="How long the program is guaranteed to keep accepting your conversions. Indefinite programs (no end date set) always qualify — they're the longest possible runway. Useful when you're investing time in a piece of content and want it to keep paying you."
              />
              <Select value={minDuration} onChange={(e) => setMinDuration(e.target.value as typeof minDuration)}>
                <option value="any">Any</option>
                <option value="30">≥ 30 days</option>
                <option value="90">≥ 90 days</option>
                <option value="365">≥ 1 year</option>
              </Select>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', paddingBottom: 2 }}>
              <Label>&nbsp;</Label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: theme.text, padding: '9px 0' }}>
                <input type="checkbox" checked={recurringOnly} onChange={(e) => setRecurringOnly(e.target.checked)} />
                Recurring only
                <HelpIcon hint="Show only programs that pay commission on every renewal of a subscription, not just the first invoice. Best for SaaS / membership products where the customer keeps paying month after month." />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: theme.text, padding: '9px 0' }}>
                <input type="checkbox" checked={recruitsOnly} onChange={(e) => setRecruitsOnly(e.target.checked)} />
                Pays for recruits
                <HelpIcon hint="Programs that also pay you a share of what the partners you recruit earn." />
              </label>
            </div>
            {activeFilterCount > 0 && (
              <div style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: 9 }}>
                <button
                  type="button"
                  onClick={clearFilters}
                  style={{ background: 'transparent', border: 'none', color: theme.accentText, cursor: 'pointer', fontSize: 13, padding: 0 }}
                >
                  Clear all
                </button>
              </div>
            )}
          </div>
        )}
      </Card>
      <div style={{ height: 18 }} />
      {isLoading ? (
        <Card>Loading…</Card>
      ) : filtered.length === 0 ? (
        <EmptyState
          title={
            debouncedQ
              ? `No matches for "${debouncedQ}"`
              : activeFilterCount > 0
                ? 'No programs match your filters'
                : 'No programs yet'
          }
          hint={
            activeFilterCount > 0
              ? 'Try widening one of the filters above.'
              : debouncedQ
                ? 'Try a different keyword.'
                : 'Vendors are joining all the time — check back soon.'
          }
          icon={<Globe size={28} strokeWidth={1.25} />}
        />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 16 }}>
          {filtered.map(({ brand, matching }) =>
            brand.programCount === 1 ? (
              <OfferingDiscoverCard
                key={cardKey(brand)}
                offering={{ ...brand, ...brand.offerings[0]! }}
                asProgram={brand.kind === 'program'}
              />
            ) : (
              <BrandDiscoverCard key={cardKey(brand)} brand={brand} matching={matching.length} />
            ),
          )}
        </div>
      )}
    </Page>
  );
}

/**
 * Dub-style marketplace card.
 *
 * Layout (top → bottom): logo + brand name → description (line-clamp-3)
 * → chip strip with derived commission summary as the lead chip
 * → CTA pinned to the bottom of a fixed-height card so the grid lines
 * up regardless of how long any one description is.
 *
 * The full description lives on the offering detail page — only the
 * card truncates. Per-card height = 280px to fit ~3 lines of description
 * + chips + CTA without internal scroll on standard zooms.
 *
 * A brand's only program reads as the brand. `asProgram` (a program
 * featured on its own) leads with the program's name and logo instead, and
 * says whose it is.
 */
function OfferingDiscoverCard({ offering: o, asProgram }: { offering: OfferingListItem; asProgram: boolean }) {
  const logoUrl = (asProgram && o.logoUrl) || o.vendorLogoUrl;
  // Derive partner-side and customer-side strings independently so the
  // chip row can render them as TWO chips (one lead "you earn …", one
  // accent "customers get …") instead of a single mashed pill that's
  // hard to scan at a glance.
  //
  // Pass an empty/null customerReward to renderCommissionSummary so it
  // returns ONLY the partner-side string. The customer-side chip pulls
  // from formatCustomerReward independently. Falls back to the legacy
  // commissionDescription when the rule snapshot is absent (older
  // offerings predating the May 2026 refactor).
  const commissionLine = commissionLineOf(o.terms);
  const customerRewardLine = o.terms.customerReward
    ? formatCustomerReward(o.terms.customerReward)
    : null;

  return (
    <Card
      style={{
        display: 'flex',
        flexDirection: 'column',
        minHeight: 280,
        overflow: 'hidden',
      }}
    >
      {/* Bleeds to the card edges over the Card's 20px padding. */}
      <ListingBanner coverUrl={o.coverImageUrl} logoUrl={logoUrl} style={{ margin: '-20px -20px 14px' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
        <BrandMark logoUrl={logoUrl} name={asProgram ? o.title : o.vendorName} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <Link
            to={creatorPath(asProgram ? `/offerings/${o.id}` : `/vendors/${o.vendorId}`)}
            style={{
              color: theme.text,
              fontSize: 15,
              fontWeight: 600,
              display: 'block',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {asProgram ? o.title : o.vendorName}
          </Link>
          {asProgram ? (
            <Link to={creatorPath(`/vendors/${o.vendorId}`)} style={{ color: theme.textDim, fontSize: 11 }}>
              by {o.vendorName}
            </Link>
          ) : (
            o.vendorPartnerCount > 0 && (
              <div style={{ color: theme.textDim, fontSize: 11 }}>
                {o.vendorPartnerCount} partner{o.vendorPartnerCount === 1 ? '' : 's'}
              </div>
            )
          )}
        </div>
        {o.featured && <FeaturedPill />}
      </div>

      {o.description && (
        <Link
          to={creatorPath(`/offerings/${o.id}`)}
          style={{
            color: theme.textMuted,
            fontSize: 13,
            lineHeight: 1.45,
            display: '-webkit-box',
            WebkitLineClamp: 3,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            marginBottom: 12,
            textDecoration: 'none',
          }}
          title={plainDescription(o.description)}
        >
          {plainDescription(o.description)}
        </Link>
      )}

      <div style={{ flex: 1 }} />

      <OfferingChips
        terms={o.terms}
        commissionLine={commissionLine}
        customerRewardLine={customerRewardLine}
      />

      <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 10 }}>
        <Link to={creatorPath(`/offerings/${o.id}`)}>
          <Button variant={o.myStatus === 'approved' || o.myStatus === 'pending' ? 'secondary' : 'primary'}>
            {ctaForStatus(o.myStatus)}
          </Button>
        </Link>
        {o.myStatus !== 'none' && o.myStatus !== 'rejected' && (
          <span style={{ fontSize: 12, color: o.myStatus === 'approved' ? theme.success : theme.textMuted }}>
            {o.myStatus === 'approved' ? '✓ Active' : o.myStatus === 'pending' ? 'Awaiting brand review' : null}
          </span>
        )}
      </div>
    </Card>
  );
}

/**
 * A brand with several programs: one card naming them, with the commission
 * summarised across them (summarizeBrandTerms), opening the brand's page.
 * While search or filters narrow it, it says how many of its programs match.
 */
function BrandDiscoverCard({ brand, matching }: { brand: BrandListItem; matching: number }) {
  const s = summarizeBrandTerms(brand.offerings.map((o) => o.terms));
  const names = [...new Set(brand.offerings.map((o) => o.title))].slice(0, 3);
  const more = brand.programCount - names.length;
  const active = brand.offerings.filter((o) => o.myStatus === 'approved').length;
  const pending = brand.offerings.filter((o) => o.myStatus === 'pending').length;
  const cover = brand.offerings.find((o) => o.coverImageUrl)?.coverImageUrl ?? null;
  const to = creatorPath(`/vendors/${brand.vendorId}`);
  const chips: Chip[] = [];
  if (s.commissionLine) chips.push({ label: s.commissionLine, tone: 'lead' });
  if (s.reward) chips.push({ label: s.reward, tone: 'accent' });
  if (s.recruits) chips.push({ label: s.recruits, tone: 'accent' });
  for (const slug of s.categories) chips.push({ label: categoryLabel(slug), tone: 'muted' });
  if (s.window) chips.push({ label: s.window, tone: 'muted' });

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', minHeight: 280, overflow: 'hidden' }}>
      <ListingBanner coverUrl={cover} logoUrl={brand.vendorLogoUrl} style={{ margin: '-20px -20px 14px' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
        <BrandMark logoUrl={brand.vendorLogoUrl} name={brand.vendorName} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <Link
            to={to}
            style={{
              color: theme.text,
              fontSize: 15,
              fontWeight: 600,
              display: 'block',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {brand.vendorName}
          </Link>
          <div style={{ color: theme.textDim, fontSize: 11 }}>
            {brand.programCount} programs
            {brand.vendorPartnerCount > 0 &&
              ` · ${brand.vendorPartnerCount} partner${brand.vendorPartnerCount === 1 ? '' : 's'}`}
          </div>
        </div>
        {brand.featured && <FeaturedPill />}
      </div>

      <Link
        to={to}
        style={{
          color: theme.textMuted,
          fontSize: 13,
          lineHeight: 1.45,
          display: '-webkit-box',
          WebkitLineClamp: 3,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
          marginBottom: 12,
          textDecoration: 'none',
        }}
      >
        {names.join(', ')}
        {more > 0 && ` + ${more} more`}
      </Link>

      <div style={{ flex: 1 }} />

      <ChipRow chips={chips} />

      <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 10 }}>
        <Link to={to}>
          <Button>View programs</Button>
        </Link>
        {matching < brand.offerings.length ? (
          <span style={{ fontSize: 12, color: theme.textMuted }}>
            {matching} of {brand.offerings.length} match
          </span>
        ) : active > 0 ? (
          <span style={{ fontSize: 12, color: theme.success }}>✓ Active on {active}</span>
        ) : pending > 0 ? (
          <span style={{ fontSize: 12, color: theme.textMuted }}>{pending} awaiting brand review</span>
        ) : null}
      </div>
    </Card>
  );
}

/** Featured cards sort to the top of the feed — say so, rather than
 *  leave the placement looking organic. */
function FeaturedPill() {
  return (
    <span
      style={{
        flexShrink: 0,
        fontSize: 10.5,
        fontWeight: 700,
        textTransform: 'uppercase',
        letterSpacing: '0.04em',
        color: theme.accentText,
        background: theme.accentA15,
        borderRadius: 4,
        padding: '2px 6px',
      }}
    >
      Featured
    </span>
  );
}

/** 28×28 brand mark next to the vendor name on a discover card.
 *  Uses Tenant.logoUrl when the brand has uploaded one (mirrored from
 *  openpartner via the heartbeat); falls back to a colored letter
 *  chip so cards don't look skeletal for brands that haven't set a
 *  logo. */
function BrandMark({ logoUrl, name }: { logoUrl: string | null; name: string }) {
  const initial = name.charAt(0).toUpperCase() || '?';
  return (
    <div
      style={{
        width: 28,
        height: 28,
        borderRadius: 6,
        background: logoUrl ? theme.surface2 : theme.accent,
        color: theme.accentInk,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontWeight: 700,
        fontSize: 12,
        overflow: 'hidden',
        flexShrink: 0,
        border: `1px solid ${theme.borderSubtle}`,
      }}
    >
      {logoUrl ? (
        <img src={logoUrl} alt={name} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
      ) : (
        initial
      )}
    </div>
  );
}

/** Filter label with a hover-help icon that explains the dimension.
 *  Creators picking filters often don't know what "attribution window"
 *  or "holdback" mean in concrete terms — the inline ? avoids forcing
 *  them out to docs. Tooltip uses native title for zero JS cost. */
function LabelWithHelp({ label, hint }: { label: string; hint: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 6 }}>
      <span style={{ fontSize: 12, color: theme.textMuted, fontWeight: 500 }}>{label}</span>
      <HelpIcon hint={hint} />
    </div>
  );
}

function HelpIcon({ hint }: { hint: string }) {
  return (
    <span
      title={hint}
      aria-label={hint}
      style={{ display: 'inline-flex', color: theme.textDim, cursor: 'help' }}
    >
      <HelpCircle size={13} strokeWidth={1.75} />
    </span>
  );
}

/** Tiny label-on-top row used inside a discover card. Replaces the
 *  former unlabeled paragraph text — creators should never see "50%"
 *  or a free-form description floating without context. `emphasize`
 *  bumps the value typography for the headline commission line. */
function CardField({ label, value, emphasize }: { label: string; value: string; emphasize?: boolean }) {
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontSize: 10, color: theme.textDim, fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase' }}>
        {label}
      </div>
      <div
        style={{
          fontSize: emphasize ? 14 : 13,
          color: emphasize ? theme.text : theme.textMuted,
          fontWeight: emphasize ? 500 : 400,
          marginTop: 2,
          lineHeight: 1.4,
        }}
      >
        {value}
      </div>
    </div>
  );
}

/** Chip row at the bottom of a discover card. Lead chip is the rule-derived
 *  commission line (rendered prominently); secondary chips are the
 *  filterable dimensions so the grid stays self-explanatory and matches
 *  the filter values above. Recurring + Dual reward + Ending-soon get
 *  accent tone so they pop against the muted secondary chips.
 *
 *  Caller passes commissionLine (vs. reading from terms) so we can derive
 *  client-side from the rule snapshot when present, while still falling back
 *  to whatever the Network stored.
 */
export function OfferingChips({
  terms,
  commissionLine,
  customerRewardLine,
}: {
  terms: OfferingTerms;
  commissionLine?: string | null;
  /** Pre-formatted "20% off for 3 months"-style string. When set, we
   *  render it as its own accent chip prefixed with "Customers:" so
   *  partner-side and customer-side terms are visually separable. */
  customerRewardLine?: string | null;
}) {
  const chips: Chip[] = [];
  if (commissionLine) chips.push({ label: commissionLine, tone: 'lead' });
  if (customerRewardLine) chips.push({ label: `Customers: ${customerRewardLine}`, tone: 'accent' });
  if (terms.recruiterCommission) {
    chips.push({ label: `Pays for recruits: ${formatPercent(terms.recruiterCommission.percent)}`, tone: 'accent' });
  }
  // Category chips render right after the lead — top-of-mind axis creators
  // sort by. Cap at 2 displayed so a heavily-tagged program doesn't crowd
  // out the attribution / payout chips below.
  for (const slug of (terms.categories ?? []).slice(0, 2)) {
    chips.push({ label: categoryLabel(slug), tone: 'muted' });
  }
  if (terms.attributionModel) chips.push({ label: MODEL_LABELS[terms.attributionModel], tone: 'muted' });
  if (terms.attributionWindowDays) chips.push({ label: `${terms.attributionWindowDays}d window`, tone: 'muted' });
  if (terms.cookieWindowDays) chips.push({ label: `${terms.cookieWindowDays}d cookie`, tone: 'muted' });
  if (terms.payoutHoldbackDays != null && terms.payoutHoldbackDays > 0) {
    chips.push({ label: `${terms.payoutHoldbackDays}d holdback`, tone: 'muted' });
  }
  if (terms.payoutCadence) chips.push({ label: `${terms.payoutCadence} payouts`, tone: 'muted' });
  const duration = formatDuration(terms.campaignEndsAt);
  if (duration) chips.push({ label: duration.label, tone: duration.kind === 'soon' ? 'accent' : 'muted' });
  return <ChipRow chips={chips} />;
}

interface Chip {
  label: string;
  tone?: 'accent' | 'muted' | 'lead';
}

/** A card's chips: the lead (commission) and accent ones tinted, the rest
 *  muted. */
function ChipRow({ chips }: { chips: Chip[] }) {
  if (chips.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {chips.map((c, i) => {
        const isLead = c.tone === 'lead';
        const isAccent = c.tone === 'accent';
        return (
          <span
            key={i}
            style={{
              fontSize: isLead ? 12 : 11,
              fontWeight: isLead ? 600 : 500,
              padding: isLead ? '4px 10px' : '3px 8px',
              borderRadius: 999,
              background: isLead || isAccent ? `${theme.accentA15}` : theme.surface2,
              color: isLead || isAccent ? theme.accentText : theme.textMuted,
              border: `1px solid ${isLead || isAccent ? `${theme.accentA55}` : theme.borderSubtle}`,
              whiteSpace: isLead ? 'normal' : 'nowrap',
              maxWidth: '100%',
            }}
          >
            {c.label}
          </span>
        );
      })}
    </div>
  );
}

interface Recommendation {
  id: string;
  title: string;
  description: string | null;
  vendorId: string;
  vendorName: string;
  terms: { commissionDescription?: string; payoutHoldbackDays?: number };
  reasons: string[];
}

/** "Recommended for you" strip above the open Discover grid. Lifts
 *  application volume for creators who don't browse. Hidden when the
 *  recommender has nothing to show — better than padding with noise. */
function RecommendedStrip() {
  const { data, isLoading } = useQuery({
    queryKey: ['creator-recommendations'],
    queryFn: () => creatorApi<{ recommendations: Recommendation[] }>('/creators/me/recommendations'),
    retry: false,
    staleTime: 5 * 60_000,
  });

  if (isLoading || !data || data.recommendations.length === 0) return null;

  return (
    <Card style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 4 }}>Recommended for you</div>
      <p style={{ fontSize: 13, color: theme.textMuted, margin: '0 0 14px' }}>
        Programs that match your profile, ranked by category overlap + commission richness.
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 10 }}>
        {data.recommendations.map((r) => (
          <Link
            key={r.id}
            to={creatorPath(`/offerings/${r.id}`)}
            style={{
              textDecoration: 'none',
              padding: '12px 14px',
              background: theme.surface2,
              border: `1px solid ${theme.borderSubtle}`,
              borderRadius: theme.radiusSm,
              color: theme.text,
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            <div style={{ fontSize: 11, color: theme.textMuted }}>{r.vendorName}</div>
            <div style={{ fontSize: 14, fontWeight: 500 }}>{r.title}</div>
            {r.terms?.commissionDescription && (
              <div style={{ fontSize: 12, color: theme.textMuted, marginTop: 2 }}>{r.terms.commissionDescription}</div>
            )}
            {r.reasons.length > 0 && (
              <div style={{ fontSize: 11, color: theme.accentText, marginTop: 6 }}>
                {r.reasons.slice(0, 2).join(' · ')}
              </div>
            )}
          </Link>
        ))}
      </div>
    </Card>
  );
}

export function ctaForStatus(s: MyStatus): string {
  switch (s) {
    case 'approved':
      return 'View link';
    case 'pending':
      return 'View application';
    case 'rejected':
      return 'View & reapply';
    case 'cancelled':
    case 'none':
    default:
      return 'View & apply';
  }
}

interface CreatorProfile {
  id: string;
  email: string;
  name: string;
  handle: string | null;
  bio: string | null;
  /** The Network's discovery bar. Absent on an older Network. */
  profileComplete?: boolean;
  profileMissing?: Array<{ field: string; label: string }>;
  /** Operator review. Absent on an older Network. */
  reviewStatus?: 'pending' | 'approved' | 'rejected';
  /** Getting started steps the creator dismissed, with when. Absent on an
   *  older Network, which can't remember them. */
  checklistDismissed?: Partial<Record<ChecklistStep, string>>;
}

/** Getting started steps a creator can dismiss. */
type ChecklistStep = 'storefront' | 'programs';

interface RequestRow {
  id: string;
  status: string;
}

/** The parts of GET /creators/me/storefront the checklist reads. */
interface StorefrontStatus {
  bookingsOpen: boolean;
  packages: unknown[];
}

const PROFILE_KEY = ['creator-my-profile'];

/** Nudge for new creators: finish the profile (the Network's discovery
 *  bar, so brands can find them), get approved, set up a storefront, and
 *  join a first program. A creator can say no to the last two: some only
 *  want a storefront, some only programs. Card disappears once all are
 *  done or dismissed. */
function CreatorOnboarding() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const profile = useQuery({
    queryKey: PROFILE_KEY,
    queryFn: () => creatorApi<CreatorProfile>('/creators/me'),
    staleTime: 30_000,
    retry: false,
  });
  const requests = useQuery({
    queryKey: ['creator-my-requests'],
    queryFn: () => creatorApi<{ requests: RequestRow[] }>('/creators/me/requests'),
    staleTime: 30_000,
    retry: false,
  });
  // A partnership a brand started (an invite, a booking) is a first program too.
  const affiliations = useQuery({
    queryKey: ['creator-my-affiliations'],
    queryFn: () => creatorApi<{ affiliations: unknown[] }>('/creators/me/affiliations'),
    staleTime: 30_000,
    retry: false,
  });
  // A brand's promoter profile has no storefront (pages/admin/NetworkPromote.tsx).
  const promoting = inPromoteArea();
  const storefront = useQuery({
    queryKey: ['creator-storefront'],
    queryFn: () => creatorApi<StorefrontStatus>('/creators/me/storefront'),
    enabled: !promoting,
    staleTime: 30_000,
    retry: false,
  });
  // Remembered by the Network, so the step stays gone on every device.
  const dismiss = useMutation({
    mutationFn: (step: ChecklistStep) =>
      creatorApi<Pick<CreatorProfile, 'checklistDismissed'>>('/creators/me', { method: 'PATCH', body: { checklistDismissed: { [step]: true } } }),
    onSuccess: (r) => qc.setQueryData<CreatorProfile>(PROFILE_KEY, (p) => (p ? { ...p, checklistDismissed: r.checklistDismissed } : p)),
  });

  // Wait for everything, so a done card doesn't flash up while loading.
  if (!profile.data || requests.isPending || affiliations.isPending || (!promoting && storefront.isPending)) return null;
  // Older Network without the completeness fields: fall back to the
  // handle + bio check this card used before.
  const profileDone =
    profile.data.profileComplete ?? (!!profile.data.handle && !!profile.data.bio && profile.data.bio.length > 0);
  const missing = profile.data.profileMissing ?? [];
  const joined = (requests.data?.requests ?? []).length > 0 || (affiliations.data?.affiliations ?? []).length > 0;
  // An older Network has no review step.
  const review = profile.data.reviewStatus;
  const approved = !review || review === 'approved';
  const dismissed = profile.data.checklistDismissed;
  const sf = storefront.data;
  // An older Network can't remember a "No thanks", so it isn't offered the
  // storefront step at all (it was never on the checklist there).
  const offerStorefront = !!sf && !!dismissed && !dismissed.storefront;
  const storefrontDone = !!sf?.bookingsOpen;
  const programsDismissed = !!dismissed?.programs;
  if (profileDone && approved && (!offerStorefront || storefrontDone) && (joined || programsDismissed)) return null;

  const items: Array<{ key: string; done: boolean; label: string; hint: string; action?: ReactNode }> = [
    {
      key: 'profile',
      done: profileDone,
      label: 'Complete your profile so brands can find you',
      hint: missing.length > 0
        ? `Still needed: ${missing.map((m) => m.label.toLowerCase()).join(', ')}.`
        : 'Add a handle, photo, bio, a category, and a social platform.',
      action: (
        <Button size="sm" variant="secondary" onClick={() => navigate(creatorPath('/profile'))}>
          Finish profile
        </Button>
      ),
    },
    ...(review
      ? [
          {
            key: 'review',
            done: approved,
            label: 'Get approved by OpenPartner',
            hint:
              review === 'rejected'
                ? 'Your profile wasn’t approved for the OpenPartner Network.'
                : 'We check every new creator profile before brands see it.',
          },
        ]
      : []),
    ...(offerStorefront
      ? [
          {
            key: 'storefront',
            done: storefrontDone,
            label: 'Set up your storefront',
            hint:
              sf.packages.length === 0
                ? 'List what you sell to brands, with your prices, so they can book you directly.'
                : 'Connect Stripe and turn on bookings, and brands can book your packages.',
            action: (
              <>
                <Button size="sm" variant="ghost" onClick={() => dismiss.mutate('storefront')} disabled={dismiss.isPending}>
                  No thanks
                </Button>
                <Button size="sm" variant="secondary" onClick={() => navigate(creatorPath('/storefront'))}>
                  Set up
                </Button>
              </>
            ),
          },
        ]
      : []),
    ...(programsDismissed && !joined
      ? []
      : [
          {
            key: 'apply',
            done: joined,
            label: 'Apply to your first program',
            hint: approved
              ? 'Browse below and click "View & apply" on anything that fits.'
              : 'You can apply once your profile is approved. Browse below in the meantime.',
            // For a creator who's only here for a storefront.
            action: dismissed && (
              <Button size="sm" variant="ghost" onClick={() => dismiss.mutate('programs')} disabled={dismiss.isPending}>
                Not now
              </Button>
            ),
          },
        ]),
  ];

  return (
    <Card style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 15, fontWeight: 500, marginBottom: 4 }}>Getting started</div>
      <div style={{ fontSize: 13, color: theme.textMuted, marginBottom: 14 }}>
        Brands only find complete, approved profiles. This card goes away once you&rsquo;re done.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {/* Only what's left: a finished step drops off the list. */}
        {items
          .filter((it) => !it.done)
          .map((it) => (
            <CreatorStep key={it.key} label={it.label} hint={it.hint} action={it.action} />
          ))}
      </div>
      <ErrorBanner error={dismiss.error} />
    </Card>
  );
}

function CreatorStep({ label, hint, action }: { label: string; hint?: string; action?: ReactNode }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 12,
        padding: '10px 12px',
        background: theme.surface2,
        border: `1px solid ${theme.borderSubtle}`,
        borderRadius: theme.radiusSm,
      }}
    >
      <div style={{ color: theme.textDim, display: 'inline-flex' }}>
        <Circle size={18} />
      </div>
      <div style={{ flex: '1 1 220px', minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 500, color: theme.text }}>{label}</div>
        {hint && <div style={{ fontSize: 12, color: theme.textDim, marginTop: 2 }}>{hint}</div>}
      </div>
      {action && <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginLeft: 'auto' }}>{action}</div>}
    </div>
  );
}
