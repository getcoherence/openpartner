import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { alpha, theme } from '../../theme.js';
import { Button, Card, ErrorBanner, Page, SectionHeading, formatDate } from '../../ui.js';
import {
  papi,
  friendlyPlatformError,
  type FeaturedEntry,
  type NetworkVendor,
  type NetworkVendorProgram,
  type PlatformOperator,
} from './lib.js';

/** The Network refuses a longer list. */
const FEATURED_MAX = 24;

/** A brand with more programs than this lists them folded. */
const OPEN_PROGRAMS_MAX = 5;

/**
 * Marketplace featured placement. Featured brands and programs list above
 * everything else on the public /marketplace page (in their own section)
 * and at the top of creators' Discover feed, in the order set here. A
 * featured program gets a card of its own, apart from its brand's.
 *
 * The Network owns marketplace listing, so this reads + writes its Vendor
 * and Offering rows through the ops API. Every change sends the whole
 * featured list — reordering is just a different order.
 */
export function MarketplacePage({ operator }: { operator: PlatformOperator }) {
  const qc = useQueryClient();
  const canWrite = operator.role === 'admin';

  const vendors = useQuery({
    queryKey: ['platform-marketplace'],
    queryFn: () => papi<{ vendors: NetworkVendor[] }>('/platform-admin/marketplace'),
  });

  const save = useMutation({
    mutationFn: (list: FeaturedEntry[]) =>
      papi('/platform-admin/marketplace/featured', { method: 'PUT', body: { items: list } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['platform-marketplace'] }),
  });

  const all = vendors.data?.vendors ?? [];
  // A Network that predates featuring programs omits their list.
  const networkSupportsFeatured = all.length === 0 || all.some((v) => v.offerings !== undefined);
  const featured = placementsOf(all);
  const listed = all
    .filter((v) => isListed(v) && (v.featuredRank == null || programsOf(v).length > 1))
    .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));

  const current: FeaturedEntry[] = featured.map(({ kind, id, until }) => ({ kind, id, until }));
  const busy = save.isPending || !networkSupportsFeatured;

  function move(index: number, delta: -1 | 1) {
    const next = [...current];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item!);
    save.mutate(next);
  }

  const featureControl = (kind: FeaturedEntry['kind'], id: string, name: string) =>
    current.some((e) => e.kind === kind && e.id === id) ? (
      <span style={{ fontSize: 12.5, color: theme.textDim }}>Featured</span>
    ) : (
      canWrite && (
        <Button
          size="sm"
          aria-label={`Feature ${name}`}
          disabled={busy || current.length >= FEATURED_MAX}
          onClick={() => save.mutate([...current, { kind, id, until: null }])}
        >
          Feature
        </Button>
      )
    );

  return (
    <Page
      title="Marketplace"
      subtitle="Featured brands and programs sit above everything else on the public marketplace and at the top of creators’ Discover feed."
    >
      {!canWrite && (
        <div
          style={{
            background: theme.infoSoft,
            border: `1px solid ${alpha(theme.info, 0.267)}`,
            color: theme.info,
            padding: '10px 14px',
            borderRadius: theme.radiusSm,
            fontSize: 13,
            marginBottom: 16,
          }}
        >
          You’re signed in as a read-only operator. Featuring is disabled.
        </div>
      )}

      {!networkSupportsFeatured && (
        <div
          style={{
            background: theme.warnSoft,
            color: theme.warn,
            padding: '10px 14px',
            borderRadius: theme.radiusSm,
            fontSize: 13,
            marginBottom: 16,
          }}
        >
          Featuring is off until the Network is updated.
        </div>
      )}

      <ErrorBanner error={save.error ? friendlyPlatformError(save.error) : vendors.error} />

      {vendors.isLoading ? (
        <Card>Loading…</Card>
      ) : (
        <>
          <SectionHeading>Featured</SectionHeading>
          {featured.length === 0 ? (
            <Card style={{ color: theme.textDim, fontSize: 13.5, marginBottom: 28 }}>
              Nothing featured. Feature a brand or program below to pin it above every other listing.
            </Card>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 28 }}>
              {featured.map((p, i) => (
                <Card key={`${p.kind}:${p.id}`} style={{ padding: '14px 16px' }}>
                  <Row
                    rank={i + 1}
                    logoUrl={p.logoUrl}
                    name={p.name}
                    detail={`${p.detail} · ${p.until ? `ends ${formatDate(p.until)}` : 'no end date'}`}
                    pills={[isExpired(p.until) ? 'Expired' : null, p.hiddenReason]}
                  >
                    {canWrite && (
                      <>
                        <UntilInput
                          value={p.until}
                          disabled={busy}
                          onCommit={(until) => save.mutate(current.map((e, j) => (j === i ? { ...e, until } : e)))}
                        />
                        <IconButton label="Move up" disabled={busy || i === 0} onClick={() => move(i, -1)}>
                          <ArrowUp size={14} />
                        </IconButton>
                        <IconButton
                          label="Move down"
                          disabled={busy || i === featured.length - 1}
                          onClick={() => move(i, 1)}
                        >
                          <ArrowDown size={14} />
                        </IconButton>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          onClick={() => save.mutate(current.filter((_, j) => j !== i))}
                        >
                          Unfeature
                        </Button>
                      </>
                    )}
                  </Row>
                </Card>
              ))}
            </div>
          )}

          <SectionHeading>Listed brands</SectionHeading>
          {listed.length === 0 ? (
            <Card style={{ color: theme.textDim, fontSize: 13.5 }}>No other brands are listed on the marketplace.</Card>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {listed.map((v) => (
                <Card key={v.id} style={{ padding: '14px 16px' }}>
                  <Row logoUrl={v.logoUrl ?? null} name={nameOf(v)} detail={brandDetail(v)}>
                    {featureControl('brand', v.id, nameOf(v))}
                  </Row>
                  {/* A brand's only program is what its own card already shows. */}
                  {programsOf(v).length > 1 && (
                    <details open={programsOf(v).length <= OPEN_PROGRAMS_MAX} style={{ marginTop: 12, paddingLeft: 44 }}>
                      <summary style={{ cursor: 'pointer', fontSize: 12.5, color: theme.textMuted }}>Programs</summary>
                      <ul aria-label={`${nameOf(v)} programs`} style={{ listStyle: 'none', margin: '8px 0 0', padding: 0 }}>
                        {programsOf(v).map((o) => (
                          <li
                            key={o.id}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 12,
                              padding: '8px 0',
                              borderTop: `1px solid ${theme.borderSubtle}`,
                            }}
                          >
                            <span style={{ flex: 1, minWidth: 0, fontSize: 13.5 }}>{o.title}</span>
                            {featureControl('program', o.id, o.title)}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </Card>
              ))}
            </div>
          )}
        </>
      )}
    </Page>
  );
}

interface Placement extends FeaturedEntry {
  name: string;
  logoUrl: string | null;
  detail: string;
  /** Why it isn't showing: featuring never overrides the listing rules. */
  hiddenReason: string | null;
}

/** The featured brands and programs in rank order. */
function placementsOf(vendors: NetworkVendor[]): Placement[] {
  const ranked: Array<Placement & { rank: number }> = [];
  for (const v of vendors) {
    if (v.featuredRank != null) {
      ranked.push({
        kind: 'brand',
        id: v.id,
        until: v.featuredUntil ?? null,
        rank: v.featuredRank,
        name: nameOf(v),
        logoUrl: v.logoUrl ?? null,
        detail: brandDetail(v),
        hiddenReason: brandHiddenReason(v),
      });
    }
    for (const o of v.offerings ?? []) {
      if (o.featuredRank == null) continue;
      ranked.push({
        kind: 'program',
        id: o.id,
        until: o.featuredUntil,
        rank: o.featuredRank,
        name: o.title,
        logoUrl: o.logoUrl ?? v.logoUrl ?? null,
        detail: `Program by ${nameOf(v)}`,
        hiddenReason: brandUnlistedReason(v) ?? (o.published ? null : 'Not shown — program isn’t published'),
      });
    }
  }
  return ranked.sort((a, b) => a.rank - b.rank);
}

function isExpired(until: string | null): boolean {
  return !!until && new Date(until).getTime() <= Date.now();
}

/** Its published programs. */
function programsOf(v: NetworkVendor): NetworkVendorProgram[] {
  return (v.offerings ?? []).filter((o) => o.published);
}

function brandUnlistedReason(v: NetworkVendor): string | null {
  if (v.status !== 'active') return `Not shown — brand is ${v.status}`;
  if ((v.reviewStatus ?? 'approved') !== 'approved') return 'Not shown — brand is awaiting review';
  return null;
}

function brandHiddenReason(v: NetworkVendor): string | null {
  const unlisted = brandUnlistedReason(v);
  if (unlisted) return unlisted;
  if ((v.publishedOfferingCount ?? 0) === 0) return 'Not shown — no published programs';
  // A program with its own card isn't repeated on its brand's.
  const programs = programsOf(v);
  const allOnTheirOwn =
    programs.length > 0 && programs.every((o) => o.featuredRank != null && !isExpired(o.featuredUntil));
  return allOnTheirOwn ? 'Not shown — its programs have their own cards' : null;
}

/** On the marketplace right now: live credential, approved, something published. */
function isListed(v: NetworkVendor): boolean {
  return brandUnlistedReason(v) === null && (v.publishedOfferingCount ?? 0) > 0;
}

function nameOf(v: NetworkVendor): string {
  return v.displayName ?? v.id;
}

function brandDetail(v: NetworkVendor): string {
  const programs = v.publishedOfferingCount ?? 0;
  const partners = v.partnerCount ?? 0;
  return `${programs} program${programs === 1 ? '' : 's'} · ${partners} partner${partners === 1 ? '' : 's'}`;
}

function Row({
  rank,
  logoUrl,
  name,
  detail,
  pills = [],
  children,
}: {
  rank?: number;
  logoUrl: string | null;
  name: string;
  detail: string;
  pills?: Array<string | null>;
  children?: React.ReactNode;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      {rank !== undefined && (
        <div style={{ width: 18, textAlign: 'center', fontSize: 13, fontWeight: 600, color: theme.textDim }}>{rank}</div>
      )}
      <Logo url={logoUrl} name={name} />
      <div style={{ flex: 1, minWidth: 160 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 14.5, fontWeight: 600 }}>{name}</span>
          {pills.map((text) => text && <Pill key={text}>{text}</Pill>)}
        </div>
        <div style={{ fontSize: 12, color: theme.textDim, marginTop: 3 }}>{detail}</div>
      </div>
      {children && <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>{children}</div>}
    </div>
  );
}

/**
 * Optional end date for a placement, saved explicitly. Chrome's date input
 * reports intermediate values while you type (year "0002", or '' for an
 * impossible day) and each save is a Network write, so nothing commits until
 * Save / Enter. The placement runs through the end of the chosen day, UTC.
 */
function UntilInput({
  value,
  disabled,
  onCommit,
}: {
  value: string | null;
  disabled: boolean;
  onCommit: (until: string | null) => void;
}) {
  const saved = value ? value.slice(0, 10) : '';
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);
  const dirty = draft !== saved;
  const save = () => onCommit(draft ? `${draft}T23:59:59Z` : null);

  return (
    <>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: theme.textDim }}>
        Ends
        <input
          type="date"
          aria-label="Featured until"
          value={draft}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && dirty) save();
          }}
          style={{
            padding: '5px 8px',
            fontSize: 12.5,
            background: theme.surface2,
            border: `1px solid ${theme.border}`,
            borderRadius: theme.radiusSm,
            color: theme.text,
            colorScheme: 'dark',
          }}
        />
      </label>
      {dirty && (
        <Button size="sm" disabled={disabled} onClick={save}>
          {draft ? 'Save date' : 'Remove date'}
        </Button>
      )}
    </>
  );
}

function Logo({ url, name }: { url: string | null; name: string }) {
  if (url) {
    return (
      <img
        src={url}
        alt=""
        // Fixed white backdrop: brand logos are drawn for light backgrounds.
        style={{ width: 32, height: 32, borderRadius: 7, objectFit: 'contain', background: '#fff', flexShrink: 0 }}
      />
    );
  }
  return (
    <div
      aria-hidden
      style={{
        width: 32,
        height: 32,
        borderRadius: 7,
        background: theme.surface2,
        color: theme.textDim,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: 14,
        fontWeight: 600,
        flexShrink: 0,
      }}
    >
      {(name.trim()[0] ?? '?').toUpperCase()}
    </div>
  );
}

function Pill({ children }: { children: React.ReactNode }) {
  return (
    <span
      style={{
        fontSize: 10.5,
        fontWeight: 700,
        textTransform: 'uppercase',
        letterSpacing: '0.04em',
        color: theme.warn,
        background: theme.warnSoft,
        borderRadius: 4,
        padding: '2px 6px',
      }}
    >
      {children}
    </span>
  );
}

function IconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 30,
        height: 30,
        background: 'transparent',
        color: theme.text,
        border: `1px solid ${theme.border}`,
        borderRadius: theme.radiusSm,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.4 : 1,
      }}
    >
      {children}
    </button>
  );
}
