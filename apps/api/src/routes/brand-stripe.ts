/**
 * Pay with Stripe (brand-stripe.ts): a hosted brand connects its own Stripe
 * account with a restricted key, and its Connect payouts are transfers from
 * that account's balance.
 *
 *   GET    /config/brand-stripe                  status; never the key
 *   PUT    /config/brand-stripe                  verify and store a key
 *   POST   /config/brand-stripe/confirm-balance  the brand holds funds back
 *   PUT    /config/brand-stripe/cap              monthly cap, or none
 *   GET    /config/brand-stripe/balance          available vs. planned
 *   DELETE /config/brand-stripe                  disconnect
 *
 * No route here takes an amount or a destination. Transfers are only ever
 * created by the executor, from a committed payout intent.
 */

import { Router, type Response } from 'express';
import type { Knex } from 'knex';
import { z } from '../zod.js';
import { requireAdmin, requireAuth } from '../auth.js';
import { db as privilegedDb } from '../db.js';
import { afterCommit, tenantOf } from '../tenancy.js';
import {
  BRAND_STRIPE_PERMISSIONS,
  BrandStripeError,
  brandStripeBalance,
  brandStripeCountries,
  brandStripeOffered,
  brandStripeView,
  ensureBrandStripeEndpoints,
  setBrandStripeCap,
  confirmBrandStripeBalance,
  connectBrandStripe,
  disconnectBrandStripe,
  getBrandStripeConnection,
  sanitizeStripeError,
} from '../brand-stripe.js';

export const brandStripeRouter = Router();

export const connectBrandStripeSchema = z.object({
  key: z.string().trim().min(12).max(255).describe('A Stripe restricted key (`rk_live_…`) for the brand’s own account.'),
});

export const brandStripeCapSchema = z.object({
  monthlyCap: z
    .number()
    .positive()
    .max(100_000_000)
    .nullable()
    .describe('The most to send partners from your Stripe account in one calendar month (UTC), in the account’s default currency. `null` removes the cap.'),
});

function refuse(res: Response, err: unknown) {
  if (!(err instanceof BrandStripeError)) throw err;
  const status =
    err.code === 'not_offered' || err.code === 'not_connected'
      ? 404
      : err.code === 'stripe_unreachable'
        ? 502
        : err.code === 'busy' || err.code === 'open_payouts' || err.code === 'different_account' || err.code === 'funding_active' || err.code === 'account_in_use'
          ? 409
          : 422;
  return res.status(status).json({ error: err.code, detail: err.message, ...(err.detail ? { permission: err.detail } : {}) });
}

async function status(db: Knex, tenantId: string) {
  const offered = await brandStripeOffered(privilegedDb);
  const connection = await brandStripeView(db, tenantId);
  return {
    offered,
    connection,
    permissions: BRAND_STRIPE_PERMISSIONS,
    /** Partner countries this account can pay; elsewhere stays manual. */
    countries: brandStripeCountries(connection.country),
  };
}

brandStripeRouter.get('/config/brand-stripe', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  res.setHeader('Cache-Control', 'no-store');
  res.json(await status(db, tenantId));
});

brandStripeRouter.put('/config/brand-stripe', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const body = connectBrandStripeSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'invalid_body', detail: body.error.flatten() });
  try {
    const adminId = req.principal?.role === 'admin' && req.principal.source === 'session' ? req.principal.adminId : null;
    await connectBrandStripe(db as Knex.Transaction, privilegedDb, tenantId, { key: body.data.key, adminId }, (fn) =>
      afterCommit(req, 'brand-stripe old endpoints', fn),
    );
    // Stripe is told about endpoints only once the connection is saved.
    afterCommit(req, 'brand-stripe endpoints', () => ensureBrandStripeEndpoints(privilegedDb, tenantId));
    res.setHeader('Cache-Control', 'no-store');
    res.json(await status(db, tenantId));
  } catch (err) {
    return refuse(res, err);
  }
});

brandStripeRouter.post('/config/brand-stripe/confirm-balance', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  try {
    await confirmBrandStripeBalance(db, tenantId);
    res.json(await status(db, tenantId));
  } catch (err) {
    return refuse(res, err);
  }
});

brandStripeRouter.put('/config/brand-stripe/cap', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const body = brandStripeCapSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'invalid_body', detail: body.error.flatten() });
  try {
    await setBrandStripeCap(db, tenantId, body.data.monthlyCap);
    res.json(await status(db, tenantId));
  } catch (err) {
    return refuse(res, err);
  }
});

brandStripeRouter.get('/config/brand-stripe/balance', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  res.setHeader('Cache-Control', 'no-store');
  if (!(await getBrandStripeConnection(db, tenantId))) return res.status(404).json({ error: 'not_connected' });
  try {
    res.json({ balance: await brandStripeBalance(db, tenantId) });
  } catch (err) {
    res.status(502).json({ error: 'stripe_unreachable', detail: sanitizeStripeError(err) });
  }
});

brandStripeRouter.delete('/config/brand-stripe', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  try {
    await disconnectBrandStripe(db as Knex.Transaction, tenantId);
    res.json(await status(db, tenantId));
  } catch (err) {
    return refuse(res, err);
  }
});
