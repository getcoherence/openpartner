/**
 * Campaign → Network Offering sync.
 *
 * The brand admin only manages campaigns. When a campaign has
 * `shareOnNetwork=true` and the tenant is connected to the Network, every
 * save triggers an auto-upsert of the corresponding Network Offering. The
 * Offering becomes a back-end mirror — never user-edited directly.
 *
 * Sync semantics:
 *   shareOnNetwork=true && no networkOfferingId  → create offering, store id
 *   shareOnNetwork=true && have networkOfferingId → patch existing offering
 *   shareOnNetwork=false && have networkOfferingId → patch published=false
 *
 * Failures are non-fatal: if the Network is down or rejects the call, we
 * log + continue (the campaign save itself succeeds). The brand can re-save
 * the campaign to retry, or unflip + reflip the toggle.
 *
 * The terms payload mirrors what the previous offering admin form built —
 * compound rules + customer reward + attribution snapshot — so creator-side
 * filters and the discover card render identically.
 */

import type { Knex } from 'knex';
import {
  TABLES,
  type ProgramRow,
  type CommissionRule,
  type CommissionSubRule,
} from '@openpartner/db';
import { parseCommissionRule } from './attribution.js';
import { getNetworkMembership } from './network-client.js';
import { networkProxy, NetworkProxyError } from './network-client.js';
import { getWhiteLabelState } from './white-label.js';

interface OfferingTerms {
  commissionDescription?: string;
  cookieWindowDays?: number;
  payoutHoldbackDays?: number;
  attributionWindowDays?: number;
  attributionModel?: string;
  /** Legacy single-rule mirror for older Network clients. */
  commissionType?: 'percent' | 'fixed';
  commissionValue?: number;
  recurring?: boolean;
  /** Compound rule snapshot — preferred. */
  commissionRules?: CommissionSubRule[];
  customerReward?: unknown;
  /** Curated category slugs (PROGRAM_CATEGORIES). Surfaces on the
   *  marketplace card as a chip and powers category-based filtering. */
  categories?: string[];
  campaignEndsAt?: string | null;
  /** Two-tier commissions (docs/two-tier-commissions.md): what a partner
   *  earns of their recruits' commissions here. Null = nothing. Drives the
   *  marketplace's "Pays for recruits" chip and filter. */
  recruiterCommission?: { percent: number; months: number | null } | null;
}

/**
 * Upsert (or unpublish) the Network offering tied to this campaign.
 * Returns the offering id when one exists post-sync — caller persists it
 * back to Campaign.networkOfferingId so subsequent edits hit the same row.
 *
 * Returns null when no sync happened (Network not configured for tenant,
 * or campaign was never on the Network and shareOnNetwork is false).
 *
 * Throws never. Errors are logged.
 */
export async function syncCampaignToMarketplace(
  db: Knex,
  tenantId: string,
  campaign: ProgramRow,
  derivedSummary: string,
): Promise<string | null> {
  const membership = await getNetworkMembership(db, tenantId);
  if (!membership?.enabled) {
    // Brand not on the Network — nothing to do. Even a campaign with
    // shareOnNetwork=true is effectively a no-op until they connect.
    return campaign.networkOfferingId;
  }
  // White-label tenants are isolated from the marketplace. Without this,
  // a program save with a stale shareOnNetwork=true would RE-publish the
  // offering that withdrawTenantFromMarketplace just unpublished (this
  // path uses the proxy, which — unlike dispatch() — has no built-in
  // white-label suppression).
  if ((await getWhiteLabelState(db, tenantId)).effective) {
    return campaign.networkOfferingId;
  }

  const terms = buildTermsPayload(campaign, derivedSummary);

  // Path A: campaign opted out of the marketplace — or an operator blocked
  // it (blockProgram unpublished the offering; a brand re-saving the program
  // must not quietly re-list it). If we have a networkOfferingId on file,
  // flip its published flag to false. We don't DELETE — preserves history +
  // the path back if they re-enable / the block is lifted.
  if (!campaign.shareOnNetwork || campaign.blockedAt) {
    if (!campaign.networkOfferingId) return null;
    try {
      await networkProxy.updateOffering(db, tenantId, campaign.networkOfferingId, {
        published: false,
      });
    } catch (err) {
      logSyncError('unpublish', campaign.id, err);
    }
    return campaign.networkOfferingId;
  }

  // Path B: shareOnNetwork=true. Update if we know about an existing
  // offering, otherwise create a new one and capture the id back.
  if (campaign.networkOfferingId) {
    try {
      await networkProxy.updateOffering(db, tenantId, campaign.networkOfferingId, {
        title: campaign.name,
        description: campaign.marketplaceDescription ?? null,
        productUrl: campaign.destinationUrl,
        terms,
        published: true,
        ...mediaPayload(campaign),
      });
    } catch (err) {
      logSyncError('update', campaign.id, err);
    }
    return campaign.networkOfferingId;
  }

  try {
    const created = (await networkProxy.createOffering(db, tenantId, {
      title: campaign.name,
      description: campaign.marketplaceDescription ?? undefined,
      productUrl: campaign.destinationUrl,
      vendorProgramId: campaign.id,
      terms,
      published: true,
      ...mediaPayload(campaign),
    })) as { id?: string } | null;
    return created?.id ?? null;
  } catch (err) {
    logSyncError('create', campaign.id, err);
    return null;
  }
}

/**
 * Cover, logo + video for the listing. The Network only accepts https
 * images (they render on the public marketplace), and one refused field
 * fails the whole offering write — so a self-host serving uploads over
 * plain http lists without them rather than not syncing at all. An older
 * Network that predates these fields ignores them.
 */
function mediaPayload(campaign: ProgramRow): {
  coverImageUrl: string | null;
  logoUrl: string | null;
  videoUrl: string | null;
} {
  const https = (url: string | null) => (url?.startsWith('https://') ? url : null);
  return {
    coverImageUrl: https(campaign.marketplaceCoverUrl),
    logoUrl: https(campaign.marketplaceLogoUrl),
    videoUrl: campaign.marketplaceVideoUrl ?? null,
  };
}

/** Exported for tests. */
export function buildTermsPayload(campaign: ProgramRow, derivedSummary: string): OfferingTerms {
  let rules: CommissionRule;
  try {
    rules = parseCommissionRule(campaign.commissionRule);
  } catch {
    rules = [];
  }
  // Best-effort legacy single-rule mirror so older Network consumers still
  // render something. Same logic as backfill-commission-snapshots.ts. A
  // slab rule mirrors its base rate — the floor, never a rate only some
  // partners reach.
  const legacy = rules.find((r) => r.trigger === 'every') ?? rules[0];
  return {
    commissionDescription: clampDescription(derivedSummary),
    payoutHoldbackDays: campaign.holdbackDays ?? undefined,
    attributionWindowDays: campaign.attributionWindowDays,
    attributionModel: campaign.attributionModel,
    commissionType: legacy?.type,
    commissionValue: legacy?.value,
    recurring: legacy?.recurring ?? false,
    // Verbatim, bands/tiers included. A Network that predates slabs strips
    // them (its approval snapshot is then refused in POST /partners, so the
    // partner accrues on the live tiered rule); commissionDescription above
    // is what still tells creators the rate is tiered.
    commissionRules: rules,
    customerReward: campaign.customerReward ?? null,
    categories: campaign.categories ?? [],
    campaignEndsAt: campaign.endsAt ? campaign.endsAt.toISOString() : null,
    recruiterCommission:
      campaign.recruiterCommissionPercent != null
        ? { percent: Number(campaign.recruiterCommissionPercent), months: campaign.recruiterCommissionMonths ?? null }
        : null,
  };
}

/** The Network refuses a commissionDescription over 200 characters, and one
 *  refused field fails the whole offering write. Slab phrases make long
 *  multi-rule summaries more likely, so trim rather than not sync. */
export const NETWORK_DESCRIPTION_MAX = 200;

function clampDescription(summary: string): string {
  if (summary.length <= NETWORK_DESCRIPTION_MAX) return summary;
  // Cut on a whole character: slicing UTF-16 units can leave half of an
  // emoji (a lone surrogate), which the Network's jsonb terms column
  // rejects — failing the very write this trim exists to save.
  let cut = summary.slice(0, NETWORK_DESCRIPTION_MAX - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/**
 * Unpublish every marketplace offering this tenant has (spec §7.4) —
 * called when the white-label entitlement turns ON so a previously
 * federated brand disappears from Discover immediately rather than
 * waiting for the Network's stale-heartbeat pruning. Offerings are
 * unpublished, not deleted (history + the path back if the brand later
 * drops white-label and re-enables sharing). shareOnNetwork flags are
 * left untouched; the syncCampaignToMarketplace white-label guard keeps
 * them inert while the entitlement is live. Throws never.
 */
export async function withdrawTenantFromMarketplace(
  db: Knex,
  tenantId: string,
): Promise<{ unpublished: number; failed: number }> {
  const membership = await getNetworkMembership(db, tenantId);
  if (!membership?.enabled) return { unpublished: 0, failed: 0 };
  const programs = await db<ProgramRow>(TABLES.Program)
    .where({ tenantId })
    .whereNotNull('networkOfferingId')
    .select(['id', 'networkOfferingId']);
  let unpublished = 0;
  let failed = 0;
  for (const p of programs) {
    try {
      await networkProxy.updateOffering(db, tenantId, p.networkOfferingId!, { published: false });
      unpublished += 1;
    } catch (err) {
      logSyncError('unpublish', p.id, err);
      failed += 1;
    }
  }
  if (failed > 0) {
    console.error(
      `[white-label] marketplace withdraw incomplete for tenant ${tenantId}: ${failed} offering(s) still published — hide them on the Network side manually`,
    );
  }
  return { unpublished, failed };
}

function logSyncError(op: 'create' | 'update' | 'unpublish', programId: string, err: unknown): void {
  const detail =
    err instanceof NetworkProxyError
      ? `${err.status} ${err.message}`
      : err instanceof Error
        ? err.message
        : String(err);
  console.error(`[campaign-marketplace-sync] ${op} failed`, { programId, detail });
}

/** Default for new-campaign shareOnNetwork when the caller didn't specify.
 *  True when the brand is on the Network so the common case is one-click
 *  publish; false otherwise. White-label tenants always default false —
 *  their (deliberately retained) membership row must not resurrect
 *  marketplace behavior: with the toggle hidden in their UI, a true
 *  default made the marketplace-description requirement an invisible,
 *  unfixable 400 on every campaign create. */
export async function defaultShareOnNetwork(db: Knex, tenantId: string): Promise<boolean> {
  if ((await getWhiteLabelState(db, tenantId)).effective) return false;
  const membership = await getNetworkMembership(db, tenantId);
  return Boolean(membership?.enabled);
}

/** Re-load the campaign after a sync and persist any newly-discovered
 *  networkOfferingId. Idempotent — skips the UPDATE when the value is
 *  already correct, so writing this on every save is fine. */
export async function persistNetworkOfferingId(
  db: Knex,
  programId: string,
  networkOfferingId: string | null,
): Promise<void> {
  await db<ProgramRow>(TABLES.Program)
    .where({ id: programId })
    .andWhere((qb) => {
      if (networkOfferingId == null) qb.whereNotNull('networkOfferingId');
      else qb.where('networkOfferingId', '!=', networkOfferingId).orWhereNull('networkOfferingId');
    })
    .update({ networkOfferingId });
}
