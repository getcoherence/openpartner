/**
 * Netting refund clawbacks off a partner's next payout
 * (docs/refund-clawback-netting.md).
 *
 * A refund of an already-paid commission can't reverse it — paid rows are
 * ledger history — so `applyRefund` records a negative CommissionAdjustment
 * (`refund_clawback`). The payout planner deducts those from the partner's
 * next manual or direct-Connect payout and stamps the payout on them
 * (`appliedPayoutId`); the direct-Connect executor un-stamps them wherever
 * it abandons that payout. Every payout that nets keeps
 *
 *   amount = Σ its commissions + Σ the adjustments stamped with its id
 *
 * The hosted-funding rail never nets: a funding batch charges the brand the
 * sum of per-commission allocations and has no row for a deduction (§4 of
 * the design note). Its partners' clawbacks stay outstanding until a manual
 * or direct-Connect payout picks them up.
 *
 * Only `refund_clawback` rows are ever netted. A `transfer_reversed`
 * adjustment means the money already came back; and a clawback on a
 * commission whose transfer was then reversed is capped out (see
 * `outstandingClawbacks`), so nothing is recovered twice.
 */

import type { Knex } from 'knex';
import { TABLES, type CommissionAdjustmentRow, type CommissionRow, type PayoutRow } from '@openpartner/db';
import { majorToCents, toStripeMinor } from './stripe-amounts.js';

// Amounts here are integer hundredths of the major unit ("cents"), the
// storage precision of Commission.amount and CommissionAdjustment.amount,
// whatever the currency. The planner converts the net figure to Stripe's
// integer form for the currency (stripe-amounts.ts) only when it freezes a
// transfer intent.

export interface ClawbackNetting {
  /** The clawbacks to deduct, oldest first. */
  adjustmentIds: string[];
  /** What they deduct, as a positive amount in hundredths. */
  clawbackCents: number;
}

/** `Payout.metadata.reversal`: how much of a direct-Connect payout's
 *  transfer Stripe has reported reversed (routes/stripe-webhook.ts), in
 *  Stripe's integer form for the currency. */
export interface PayoutReversalMeta {
  transferId: string;
  transferAmountMinor: number;
  amountReversedMinor: number;
}

/** What a payout still leaves with the partner, as an exact fraction
 *  `held / of` in Stripe's integer form. `of` is 0 when nothing is held and
 *  no amounts are known. */
export interface PayoutHeld {
  held: number;
  of: number;
}

/**
 * How much of a payout the partner still holds.
 *
 * A reversed transfer is money the partner gave back. The funded rail
 * writes that as `transfer_reversed` adjustments and a `PayoutReversal`
 * ledger; the direct rail keeps the reversed amount in `metadata.reversal`
 * and marks a fully reversed payout `failed`. Both leave the commissions
 * `paid` until an operator decides what the reversal meant, and until then
 * a clawback must not be taken from money that is no longer there.
 *
 * Recorded amounts decide wherever there are any. A payout that is
 * `failed` or `reversed` with none recorded holds nothing: that is what
 * those statuses meant before amounts were kept, and the cautious reading
 * for the partner. (Before amounts were kept, a partial `transfer.reversed`
 * also failed the payout. Such a payout reads as nothing held until a later
 * event for its transfer records the real figure.)
 *
 * A partial reversal isn't tied to particular commissions, so it is spread
 * evenly: half the transfer back means half of each commission is held.
 */
export function payoutHeld(
  payout: Pick<PayoutRow, 'status' | 'amount' | 'currency' | 'metadata' | 'stripeTransferId'>,
  ledgerReversedMinor: number,
): PayoutHeld {
  const meta = (payout.metadata ?? {}) as { reversal?: Partial<PayoutReversalMeta>; amountMinor?: number };
  // A reversal recorded for a transfer the payout has since moved off (an
  // operator re-armed it and a later attempt paid) is not about this money.
  const recorded = meta.reversal?.transferId === payout.stripeTransferId ? meta.reversal : undefined;
  const reversedMinor = Math.max(Math.trunc(Number(recorded?.amountReversedMinor ?? 0)), Math.trunc(ledgerReversedMinor));
  const totalMinor = Math.trunc(
    Number(recorded?.transferAmountMinor ?? 0) ||
      Number(meta.amountMinor ?? 0) ||
      toStripeMinor(payout.amount, payout.currency),
  );
  if (reversedMinor > 0) {
    if (!(totalMinor > 0)) return { held: 0, of: 0 };
    return { held: Math.max(0, totalMinor - reversedMinor), of: totalMinor };
  }
  if (payout.status === 'failed' || payout.status === 'reversed') return { held: 0, of: 0 };
  return { held: 1, of: 1 };
}

/** `⌊cents × held / of⌋`, in integers: a float share loses a unit on exact
 *  fits (1 − 80/100 is 0.19999…), and a clawback that should just fit
 *  would never be netted. */
export function heldCents(cents: number, share: PayoutHeld): number {
  if (!(share.of > 0) || share.held <= 0) return 0;
  if (share.held >= share.of) return cents;
  return Number((BigInt(Math.trunc(cents)) * BigInt(share.held)) / BigInt(share.of));
}

export const NO_NETTING: ClawbackNetting = { adjustmentIds: [], clawbackCents: 0 };

/** `Payout.metadata.netting`: an audit copy of what the planner netted, in
 *  hundredths. The stamps on CommissionAdjustment are the source of truth. */
export interface PayoutNettingMeta {
  /** Σ the payout's commissions, before clawbacks. */
  grossCents: number;
  clawbackCents: number;
  adjustmentIds: string[];
}

/** The optional `payout.created` fields that let a subscriber reconcile
 *  `amount` with the commissions it lists. Empty when nothing was netted.
 *  `amount` is grossAmount − clawbackAmount, rounded to what Stripe can
 *  send in currencies without fractions (¥100.50 → ¥101). */
export function nettingPayloadFields(
  netting: unknown,
): { grossAmount?: string; clawbackAmount?: string; clawbackAdjustmentIds?: string[] } {
  const n = netting as Partial<PayoutNettingMeta> | null | undefined;
  if (!n || typeof n.clawbackCents !== 'number' || n.clawbackCents <= 0 || typeof n.grossCents !== 'number') return {};
  return {
    grossAmount: (n.grossCents / 100).toFixed(2),
    clawbackAmount: (n.clawbackCents / 100).toFixed(2),
    clawbackAdjustmentIds: Array.isArray(n.adjustmentIds) ? n.adjustmentIds : [],
  };
}

/**
 * The partner's outstanding refund clawbacks in `currency` that may be
 * netted now. Run inside the planner's transaction.
 *
 * Each clawback is capped by what the partner still holds from its
 * commission: the share of the amount its payout still leaves with them
 * (`payoutHeld`), less every other adjustment on it (a reversed
 * transfer, or clawbacks already netted). A full transfer reversal writes
 * `transfer_reversed` for the whole amount, which leaves nothing to take,
 * so a clawback recorded before that reversal is left alone rather than
 * recovered a second time. Clawbacks are taken whole, oldest first, while
 * they fit.
 *
 * Locks the commissions' payouts, then the commissions, before reading
 * their adjustments.
 * `applyRefund` and the funding reversal handler take the same lock before
 * they write one, so neither can land between the cap and the stamp.
 */
export async function outstandingClawbacks(
  trx: Knex,
  tenantId: string,
  partnerId: string,
  currency: string,
): Promise<ClawbackNetting> {
  const candidates = (await trx(`${TABLES.CommissionAdjustment} as a`)
    .join(`${TABLES.Commission} as c`, 'c.id', 'a.commissionId')
    .where('a.tenantId', tenantId)
    .where('c.tenantId', tenantId)
    .where('c.partnerId', partnerId)
    .where('a.reason', 'refund_clawback')
    .whereNull('a.appliedPayoutId')
    .whereRaw('upper(a."currency") = upper(?)', [currency])
    .select('a.commissionId', 'c.payoutId')) as Array<{ commissionId: string; payoutId: string | null }>;
  if (candidates.length === 0) return NO_NETTING;

  // Payouts before commissions: the reversal handlers and the executor's
  // recovery paths lock a payout and then its commissions, and taking them
  // the other way round here could deadlock against one.
  const lockedPayoutIds = [...new Set(candidates.map((r) => r.payoutId).filter((id): id is string => !!id))].sort();
  if (lockedPayoutIds.length > 0) {
    await trx<PayoutRow>(TABLES.Payout).whereIn('id', lockedPayoutIds).where({ tenantId }).orderBy('id').forUpdate().select('id');
  }

  const commissionIds = [...new Set(candidates.map((r) => r.commissionId))].sort();
  const commissions = (await trx<CommissionRow>(TABLES.Commission)
    .whereIn('id', commissionIds)
    .orderBy('id')
    .forUpdate()
    .select('id', 'amount', 'status', 'payoutId')) as Array<
    Pick<CommissionRow, 'id' | 'amount' | 'status' | 'payoutId'>
  >;

  // What each commission's payout still leaves with the partner. Those
  // payouts were locked above, so a reversal being recorded on one right
  // now is either seen here or waits for this run.
  const payoutIds = [...new Set(commissions.map((c) => c.payoutId).filter((id): id is string => !!id))].sort();
  const heldShare = new Map<string, PayoutHeld>();
  if (payoutIds.length > 0) {
    const payouts = (await trx<PayoutRow>(TABLES.Payout)
      .whereIn('id', payoutIds)
      .where({ tenantId })
      .select('id', 'status', 'amount', 'currency', 'metadata', 'stripeTransferId')) as Array<
      Pick<PayoutRow, 'id' | 'status' | 'amount' | 'currency' | 'metadata' | 'stripeTransferId'>
    >;
    const ledger = (await trx(TABLES.PayoutReversal)
      .whereIn('payoutId', payoutIds)
      .groupBy('payoutId')
      .select('payoutId')
      .sum({ total: 'amountMinor' })) as unknown as Array<{ payoutId: string; total: string | null }>;
    const ledgerMinor = new Map(ledger.map((r) => [r.payoutId, Number(r.total ?? 0)]));
    for (const p of payouts) heldShare.set(p.id, payoutHeld(p, ledgerMinor.get(p.id) ?? 0));
  }

  // Re-read under the lock: everything written before it is visible now.
  const adjustments = (await trx<CommissionAdjustmentRow>(TABLES.CommissionAdjustment)
    .whereIn('commissionId', commissionIds)
    .orderBy('createdAt')
    .orderBy('id')) as CommissionAdjustmentRow[];

  const out: ClawbackNetting = { adjustmentIds: [], clawbackCents: 0 };
  for (const commission of commissions) {
    const mine = adjustments.filter((a) => a.commissionId === commission.id);
    const isOpen = (a: CommissionAdjustmentRow) =>
      a.reason === 'refund_clawback' &&
      a.appliedPayoutId == null &&
      a.currency.toUpperCase() === currency.toUpperCase() &&
      majorToCents(a.amount) < 0;
    const open = mine.filter(isOpen);
    if (open.length === 0) continue;
    if (commission.status !== 'paid') {
      // Clawbacks are only ever written against paid commissions.
      console.error(
        `[payouts] ALERT: commission ${commission.id} carries refund clawbacks but is ${commission.status} — not netted`,
      );
      continue;
    }
    // A payout the ledger doesn't know (an imported or hand-entered id)
    // is taken as held in full, as before.
    const share = (commission.payoutId ? heldShare.get(commission.payoutId) : undefined) ?? { held: 1, of: 1 };
    let holdsCents =
      heldCents(majorToCents(commission.amount), share) +
      mine.filter((a) => !isOpen(a)).reduce((s, a) => s + majorToCents(a.amount), 0);
    for (const a of open) {
      const takeCents = -majorToCents(a.amount);
      if (takeCents > holdsCents) {
        console.warn(
          `[payouts] refund clawback ${a.id} (${a.amount} ${a.currency}) on commission ${commission.id} is not netted: the partner holds only ${(Math.max(holdsCents, 0) / 100).toFixed(2)} from it after other adjustments`,
        );
        continue;
      }
      holdsCents -= takeCents;
      out.adjustmentIds.push(a.id);
      out.clawbackCents += takeCents;
    }
  }
  return out;
}

/**
 * Stamp the netted clawbacks with their payout, in the planner's
 * transaction. Compare-and-set on `appliedPayoutId is null`: a short count
 * means another run netted one of them first, and the caller's run aborts —
 * nothing has been announced or sent to Stripe yet.
 */
export async function stampClawbacks(trx: Knex, payoutId: string, adjustmentIds: readonly string[]): Promise<void> {
  if (adjustmentIds.length === 0) return;
  const stamped = await trx(TABLES.CommissionAdjustment)
    .whereIn('id', adjustmentIds)
    .where({ reason: 'refund_clawback' })
    .whereNull('appliedPayoutId')
    .update({ appliedPayoutId: payoutId });
  if (stamped !== adjustmentIds.length) {
    throw new Error(
      `payout ${payoutId}: netted ${stamped}/${adjustmentIds.length} refund clawbacks — another payout run took one concurrently; aborting`,
    );
  }
}

/** What the clawbacks stamped with `payoutId` deduct, as a positive amount
 *  in hundredths. */
export async function nettedClawbackCents(db: Knex, payoutId: string): Promise<number> {
  const rows = (await db(TABLES.CommissionAdjustment)
    .where({ appliedPayoutId: payoutId })
    .select('amount')) as Array<{ amount: string }>;
  return -rows.reduce((s, r) => s + majorToCents(r.amount), 0);
}

/** Return the clawbacks a dead payout netted to the outstanding pool. Run
 *  in the transaction that terminalizes the payout. */
export async function releaseNettedClawbacks(trx: Knex, payoutId: string): Promise<void> {
  await trx(TABLES.CommissionAdjustment).where({ appliedPayoutId: payoutId }).update({ appliedPayoutId: null });
}
