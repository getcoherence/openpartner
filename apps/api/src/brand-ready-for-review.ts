/**
 * "Ready to approve": tell platform ops when a brand in signup review has
 * finished the steps that are its own.
 *
 * A pending brand is held in the setup wizard until it has a program, a logo
 * and verified tracking (setupWizardRequired, routes/onboarding.ts). The moment
 * that is true the brand is told "In review. We'll email you", and the next
 * move is ours, so the operator hears about it here rather than by looking
 * at the Brands tab.
 *
 * A sweep, not a hook on the test click: tracking is verified from several
 * places (identify, a Stripe webhook, a conversion call, a postback), and a
 * brand may add its program last. One email per brand, remembered in
 * PlatformSetting so a brand that waits several runs isn't announced again;
 * a failed send records nothing, so the next run retries. The first run
 * after deploy announces every brand already waiting.
 *
 * Hosted multi-tenant only: a self-hosted install has no review.
 */

import { TABLES, type PlatformSettingRow, type TenantRow } from '@openpartner/db';
import { db } from './db.js';
import { opsConsoleUrl } from './brand-review.js';
import { opsBrandReadyForReviewEmail } from './email-templates.js';
import { sendOpsEmail } from './platform-ops-mail.js';
import { getTenancyMode } from './tenancy.js';
import { trackingVerifiedFor } from './tracking-verification.js';

const ALERTED_KEY = 'brand_ready_for_review_alerted';
/** Remember at most this many announced brand ids (oldest dropped first). */
const ALERTED_MEMORY = 2000;

export interface ReadyForReviewResult {
  /** Pending brands with a program, a logo and verified tracking. */
  ready: number;
  /** Of those, announced on this run. */
  alerted: number;
}

export async function alertOpsToBrandsReadyForReview(): Promise<ReadyForReviewResult> {
  const out: ReadyForReviewResult = { ready: 0, alerted: 0 };
  if (getTenancyMode() !== 'multi') return out;

  const pending = (await db(TABLES.Tenant)
    .where({ approvalStatus: 'pending' })
    .whereNotNull('logoUrl')
    .whereExists(function hasProgram() {
      void this.select(db.raw('1')).from(TABLES.Program).whereRaw('?? = ??', [`${TABLES.Program}.tenantId`, `${TABLES.Tenant}.id`]);
    })
    .select('id', 'slug', 'displayName')) as Array<Pick<TenantRow, 'id' | 'slug' | 'displayName'>>;
  if (pending.length === 0) return out;
  const verified = await trackingVerifiedFor(db, pending.map((t) => t.id));
  const ready = pending.filter((t) => verified.has(t.id));
  out.ready = ready.length;
  if (ready.length === 0) return out;

  const row = await db<PlatformSettingRow>(TABLES.PlatformSetting).where({ key: ALERTED_KEY }).first();
  const seen = ((row?.value as { tenantIds?: string[] } | undefined)?.tenantIds ?? []).filter(Boolean);
  const fresh = ready.filter((t) => !seen.includes(t.id));
  if (fresh.length === 0) return out;

  const sentIds: string[] = [];
  for (const t of fresh) {
    const admins = (await db(TABLES.Admin)
      .where({ tenantId: t.id })
      .whereNull('revokedAt')
      .orderBy('createdAt', 'asc')
      .limit(3)
      .select('email')) as Array<{ email: string }>;
    const tmpl = opsBrandReadyForReviewEmail(
      t.displayName ?? t.slug,
      t.slug,
      admins.map((a) => a.email),
      opsConsoleUrl(),
    );
    if (await sendOpsEmail(db, tmpl, 'ops_brand_ready_for_review')) sentIds.push(t.id);
  }
  if (sentIds.length === 0) return out;

  const tenantIds = [...seen, ...sentIds].slice(-ALERTED_MEMORY);
  await db(TABLES.PlatformSetting)
    .insert({ key: ALERTED_KEY, value: { tenantIds } as unknown as never, updatedByEmail: null, updatedAt: new Date() })
    .onConflict('key')
    .merge({ value: { tenantIds } as unknown as never, updatedAt: new Date() });
  out.alerted = sentIds.length;
  return out;
}
