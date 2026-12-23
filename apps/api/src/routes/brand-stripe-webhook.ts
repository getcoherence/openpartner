/**
 * POST /webhooks/brand-stripe/:connectionId/:kind — events from a brand's
 * own Stripe account, delivered to the two endpoints OpenPartner registered
 * on it when the brand connected (brand-stripe.ts):
 *
 *   account   transfer.created / transfer.updated / transfer.reversed.
 *             These fire on the account that MADE the transfer, which is
 *             the brand's own.
 *   connect   account.updated for the partners' connected accounts.
 *
 * The tenant comes only from the URL. The route looks the connection up by
 * id, verifies the delivery with THAT connection's signing secret, and
 * acts only inside that connection's tenant. A brand controls its own
 * Stripe objects and can read its own signing secret, so a valid signature
 * proves the event is that brand's and nothing more:
 *
 *   - a transfer may select a payout only in this tenant (the handler runs
 *     under the tenant's row-level security) and only one whose frozen
 *     payer is this connection's account;
 *   - an account may select a partner only in this tenant, by the account
 *     id stored when the partner onboarded.
 *
 * Events are triggers, not facts. Stripe doesn't deliver in order, so the
 * object is read back from Stripe with the brand's key and that is what is
 * applied. The payload is never trusted for state. Nothing here reaches
 * the platform's billing, funding or conversion handlers.
 *
 * Mounted before express.json() (the signature covers the exact bytes).
 * Answers 200 for anything verified, handled or not, and for a connection
 * that is gone; 400 for a delivery that fails verification; 503 when
 * Stripe couldn't be read back, so Stripe redelivers.
 */

import { Router, raw } from 'express';
import type Stripe from 'stripe';
import { TABLES, type BrandStripeConnectionRow, type PayoutRow } from '@openpartner/db';
import { db as privilegedDb } from '../db.js';
import { ipRateLimit } from '../middleware/rate-limit.js';
import {
  PayerHeldError,
  brandStripeClient,
  ensureBrandStripeEndpoints,
  getBrandStripeConnection,
  isCredentialError,
  noteStripeFailure,
  openEndpointSecret,
  payerOf,
  sanitizeStripeError,
} from '../brand-stripe.js';
import { listTransferGroup } from '../payout-transfers.js';
import { withTenantTransaction } from '../tenancy.js';
import { handleConnectEvent } from './stripe-webhook.js';

export const brandStripeWebhookRouter = Router();

const webhookLimit = ipRateLimit({ name: 'brand-stripe-webhook', max: 600, windowMs: 60_000 });
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const TRANSFER_EVENTS = new Set(['transfer.created', 'transfer.updated', 'transfer.reversed']);

/**
 * Apply what Stripe says about one transfer right now to the payout it
 * belongs to. Shared by the webhook and the daily re-read
 * (sweepBrandStripeTransfers).
 */
export async function applyBrandTransfer(
  conn: BrandStripeConnectionRow,
  transfer: Stripe.Transfer,
  eventType: 'transfer.created' | 'transfer.updated' | 'transfer.reversed',
  stripe: Stripe,
): Promise<string> {
  const payoutId = transfer.transfer_group;
  // Only the immutable group names a payout here. The metadata stamp is
  // the brand's to edit.
  if (!payoutId || !ULID.test(payoutId)) return 'not_a_payout_transfer';
  return withTenantTransaction(conn.tenantId, async (trx) => {
    const payout = (await trx<PayoutRow>(TABLES.Payout).where({ id: payoutId, tenantId: conn.tenantId }).first()) as
      | PayoutRow
      | undefined;
    if (!payout) return 'unknown_payout';
    const payer = payerOf(payout);
    if (!payer || payer.accountId !== conn.stripeAccountId || payer.livemode !== conn.livemode) return 'not_this_account';
    const event = {
      id: `brand_${transfer.id}`,
      type: eventType,
      created: Math.floor(Date.now() / 1000),
      data: { object: transfer },
    } as unknown as Stripe.Event;
    return (await handleConnectEvent(trx, event, conn.tenantId, { stripe, overdue: [] })) ?? 'ignored';
  });
}

async function applyBrandAccount(conn: BrandStripeConnectionRow, account: Stripe.Account, stripe: Stripe): Promise<string> {
  return withTenantTransaction(conn.tenantId, async (trx) => {
    const event = {
      id: `brand_${account.id}`,
      type: 'account.updated',
      // Read back just now, so it is the newest snapshot there is.
      created: Math.floor(Date.now() / 1000),
      data: { object: account },
    } as unknown as Stripe.Event;
    return (await handleConnectEvent(trx, event, conn.tenantId, { stripe, overdue: [] })) ?? 'ignored';
  });
}

brandStripeWebhookRouter.post(
  '/webhooks/brand-stripe/:connectionId/:kind',
  webhookLimit,
  raw({ type: 'application/json', limit: '1mb' }),
  async (req, res) => {
    const { connectionId, kind } = req.params;
    if (!ULID.test(connectionId ?? '') || (kind !== 'account' && kind !== 'connect')) {
      return res.status(404).json({ error: 'not_found' });
    }
    const conn = (await privilegedDb<BrandStripeConnectionRow>(TABLES.BrandStripeConnection)
      .where({ id: connectionId })
      .first()) as BrandStripeConnectionRow | undefined;
    // Gone or disconnected: nothing can verify it, and nothing wants it.
    if (!conn || conn.status === 'disconnected') return res.json({ ok: true, skipped: 'no_connection' });
    const secret = openEndpointSecret(conn, kind);
    const signature = req.headers['stripe-signature'];
    if (!secret || typeof signature !== 'string' || !Buffer.isBuffer(req.body)) {
      return res.status(400).json({ error: 'unverifiable' });
    }

    let stripe: Stripe;
    try {
      stripe = brandStripeClient(conn);
    } catch (err) {
      if (err instanceof PayerHeldError) return res.status(503).json({ error: 'connection_unavailable' });
      throw err;
    }
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.body, signature, secret);
    } catch {
      return res.status(400).json({ error: 'invalid_signature' });
    }
    if (event.livemode !== conn.livemode) return res.json({ ok: true, skipped: 'wrong_mode' });

    try {
      if (kind === 'account' && TRANSFER_EVENTS.has(event.type)) {
        const id = (event.data.object as { id?: unknown }).id;
        if (typeof id !== 'string') return res.json({ ok: true, skipped: 'no_object' });
        const transfer = await stripe.transfers.retrieve(id);
        // A re-read of a transfer that has reversals is applied as an
        // update, whatever the event was: the handler reads the amounts.
        const type = event.type === 'transfer.created' ? 'transfer.created' : 'transfer.updated';
        return res.json({ ok: true, result: await applyBrandTransfer(conn, transfer, type, stripe) });
      }
      if (kind === 'connect' && event.type === 'account.updated') {
        const accountId = event.account ?? (event.data.object as { id?: string }).id;
        if (typeof accountId !== 'string') return res.json({ ok: true, skipped: 'no_object' });
        const account = await stripe.accounts.retrieve(accountId);
        return res.json({ ok: true, result: await applyBrandAccount(conn, account, stripe) });
      }
    } catch (err) {
      await noteStripeFailure(stripe, err);
      console.error(
        `[brand-stripe] event ${event.id} (${event.type}) could not be applied for connection ${conn.id}: ${sanitizeStripeError(err)}`,
      );
      return res.status(503).json({ error: 'retry' });
    }
    return res.json({ ok: true, skipped: event.type });
  },
);

/**
 * Daily backstop for missed events: re-read the transfer behind every
 * recent payout a brand's account paid and apply what Stripe says now.
 * A reversal is the brand's own act in its own Dashboard, and a delivery
 * can be lost; without this a lost one would never be seen.
 */
export async function sweepBrandStripeTransfers(opts: { days?: number; limit?: number } = {}): Promise<{
  checked: number;
  changed: number;
  skipped: number;
  /** Transfers found in a settled payout's group that the payout doesn't
   *  record: money that moved outside the ledger. Logged as an alarm. */
  orphans: number;
}> {
  const since = new Date(Date.now() - (opts.days ?? 90) * 86_400_000);
  const out = { checked: 0, changed: 0, skipped: 0, orphans: 0 };
  const connections = (await privilegedDb<BrandStripeConnectionRow>(TABLES.BrandStripeConnection)
    .where({ status: 'active' })
    .whereNotNull('keyEnc')) as BrandStripeConnectionRow[];
  for (const conn of connections) {
    // A connection whose endpoints never got registered (Stripe was down,
    // the process died after the save) gets them here.
    await ensureBrandStripeEndpoints(privilegedDb, conn.tenantId).catch((err) => {
      console.error(`[brand-stripe] could not register endpoints for connection ${conn.id}: ${sanitizeStripeError(err)}`);
    });
    let stripe: Stripe;
    try {
      stripe = brandStripeClient(conn);
    } catch {
      out.skipped += 1;
      continue;
    }
    // Every payout in the window, a page at a time. A fixed newest-N would
    // re-read the same rows every day and never reach an older reversal.
    const page = opts.limit ?? 200;
    let after: string | null = null;
    let dead = false;
    while (!dead) {
      const payouts = (await privilegedDb<PayoutRow>(TABLES.Payout)
        .where({ tenantId: conn.tenantId })
        .whereRaw(`("metadata"->'payer'->>'accountId') = ?`, [conn.stripeAccountId])
        .where('createdAt', '>=', since)
        .modify((qb) => {
          if (after) void qb.where('id', '<', after);
        })
        .orderBy('id', 'desc')
        .limit(page)
        .select('id', 'stripeTransferId', 'status', 'metadata')) as Array<
        Pick<PayoutRow, 'id' | 'stripeTransferId' | 'status' | 'metadata'>
      >;
      if (payouts.length === 0) break;
      after = payouts[payouts.length - 1]!.id;
      for (const payout of payouts) {
        try {
          // The whole group, not only the transfer on the row: a POST that
          // landed late, after the payout was settled some other way, is a
          // second transfer nothing else would ever look at.
          const group = await listTransferGroup(stripe, payout.id, `brand sweep of ${payout.id}`);
          if (group === 'cannot_verify') {
            // An incomplete group proves nothing. A refused key ends the
            // pass for this connection (the listing has marked it).
            out.skipped += 1;
            const nowConn = await getBrandStripeConnection(privilegedDb, conn.tenantId);
            if (!nowConn || nowConn.status !== 'active') {
              dead = true;
              break;
            }
            continue;
          }
          out.checked += 1;
          for (const transfer of group) {
            if (transfer.id !== payout.stripeTransferId) {
              // A sibling with nothing left in it moved no money: the
              // surplus half of a duplicate an operator already reversed.
              // Raising it again every day would bury a real alarm.
              const back = Number(transfer.amount_reversed ?? 0);
              if (transfer.reversed === true || (back > 0 && back >= Number(transfer.amount))) continue;
              // Exactly what the missed transfer.created event would have
              // done: an open intent takes it in its stride, a settled
              // payout raises the orphan alarm for an operator.
              const result = await applyBrandTransfer(conn, transfer, 'transfer.created', stripe);
              if (result === 'transfer_created_orphan') out.orphans += 1;
              continue;
            }
            const reversedNow = Number(transfer.amount_reversed ?? 0);
            const fully = transfer.reversed === true || (reversedNow > 0 && reversedNow >= Number(transfer.amount));
            if (reversedNow === 0 && !fully) continue;
            // Already recorded: nothing to apply.
            const recorded = (payout.metadata as { reversal?: { transferId?: string; amountReversedMinor?: number } } | null)?.reversal;
            const seen = recorded?.transferId === transfer.id ? Number(recorded?.amountReversedMinor ?? 0) : 0;
            if (seen >= reversedNow && (!fully || payout.status === 'failed')) continue;
            await applyBrandTransfer(conn, transfer, 'transfer.updated', stripe);
            out.changed += 1;
          }
        } catch (err) {
          await noteStripeFailure(stripe, err);
          out.skipped += 1;
          if (isCredentialError(err)) {
            dead = true;
            break;
          }
        }
      }
      if (payouts.length < page) break;
    }
  }
  return out;
}
