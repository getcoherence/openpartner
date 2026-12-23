/**
 * Pay with Stripe, sandbox (brand-stripe-sandbox.ts): try the connection
 * with a test-mode key and test money.
 *
 *   GET    /config/brand-stripe/sandbox                status; never the key
 *   PUT    /config/brand-stripe/sandbox                verify and store a test key
 *   POST   /config/brand-stripe/sandbox/test-account   onboarding link for the test account
 *   POST   /config/brand-stripe/sandbox/test-transfer  send the fixed test transfer
 *   DELETE /config/brand-stripe/sandbox                disconnect
 *
 *   POST   /webhooks/brand-stripe-sandbox/:id/:kind    Stripe's deliveries
 *
 * No route takes an amount or a destination.
 */

import { Router, raw, type Response } from 'express';
import type Stripe from 'stripe';
import type { Knex } from 'knex';
import { TABLES, type BrandStripeSandboxRow } from '@openpartner/db';
import { z } from '../zod.js';
import { requireAdmin, requireAuth } from '../auth.js';
import { db as privilegedDb } from '../db.js';
import { ipRateLimit } from '../middleware/rate-limit.js';
import { afterCommit, tenantOf } from '../tenancy.js';
import { BRAND_STRIPE_PERMISSIONS, BrandStripeError, brandStripeOffered, sanitizeStripeError } from '../brand-stripe.js';
import {
  brandStripeSandboxView,
  connectBrandStripeSandbox,
  disconnectBrandStripeSandbox,
  ensureBrandStripeSandboxEndpoints,
  noteBrandStripeSandboxEvent,
  openSandboxEndpointSecret,
  refreshBrandStripeSandbox,
  sandboxClient,
  sendBrandStripeSandboxTransfer,
  startBrandStripeSandboxAccount,
} from '../brand-stripe-sandbox.js';

export const brandStripeSandboxRouter = Router();
export const brandStripeSandboxWebhookRouter = Router();

export const connectBrandStripeSandboxSchema = z.object({
  key: z.string().trim().min(12).max(255).describe('A Stripe **test-mode** restricted key (`rk_test_…`) for the brand’s own account.'),
});

export const brandStripeSandboxAccountSchema = z.object({
  returnUrl: z.string().url().describe('Where Stripe sends the admin after onboarding the test account.'),
  refreshUrl: z.string().url().describe('Where Stripe sends the admin if the link has expired.'),
});

function refuse(res: Response, err: unknown) {
  if (!(err instanceof BrandStripeError)) throw err;
  const status =
    err.code === 'not_offered' || err.code === 'not_connected'
      ? 404
      : err.code === 'stripe_unreachable'
        ? 502
        : err.code === 'no_test_account'
          ? 409
          : 422;
  return res.status(status).json({ error: err.code, detail: err.message, ...(err.detail ? { permission: err.detail } : {}) });
}

async function status(db: Knex, tenantId: string, refresh = false) {
  return {
    offered: await brandStripeOffered(privilegedDb),
    sandbox: refresh ? await refreshBrandStripeSandbox(db, tenantId) : await brandStripeSandboxView(db, tenantId),
    permissions: BRAND_STRIPE_PERMISSIONS,
  };
}

brandStripeSandboxRouter.get('/config/brand-stripe/sandbox', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  res.setHeader('Cache-Control', 'no-store');
  res.json(await status(db, tenantId, true));
});

brandStripeSandboxRouter.put('/config/brand-stripe/sandbox', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const body = connectBrandStripeSandboxSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'invalid_body', detail: body.error.flatten() });
  try {
    const adminId = req.principal?.role === 'admin' && req.principal.source === 'session' ? req.principal.adminId : null;
    await connectBrandStripeSandbox(db as Knex.Transaction, privilegedDb, tenantId, { key: body.data.key, adminId }, (fn) =>
      afterCommit(req, 'brand-stripe sandbox old endpoints', fn),
    );
    // Stripe is told about endpoints only once the row is saved.
    afterCommit(req, 'brand-stripe sandbox endpoints', () => ensureBrandStripeSandboxEndpoints(privilegedDb, tenantId));
    res.setHeader('Cache-Control', 'no-store');
    res.json(await status(db, tenantId));
  } catch (err) {
    return refuse(res, err);
  }
});

brandStripeSandboxRouter.post('/config/brand-stripe/sandbox/test-account', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  const body = brandStripeSandboxAccountSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'invalid_body', detail: body.error.flatten() });
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await startBrandStripeSandboxAccount(db, tenantId, body.data));
  } catch (err) {
    return refuse(res, err);
  }
});

brandStripeSandboxRouter.post('/config/brand-stripe/sandbox/test-transfer', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  try {
    await sendBrandStripeSandboxTransfer(db, tenantId);
    res.setHeader('Cache-Control', 'no-store');
    res.json(await status(db, tenantId));
  } catch (err) {
    return refuse(res, err);
  }
});

brandStripeSandboxRouter.delete('/config/brand-stripe/sandbox', requireAuth, requireAdmin, async (req, res) => {
  const { db, tenantId } = tenantOf(req);
  try {
    await disconnectBrandStripeSandbox(db as Knex.Transaction, tenantId);
    res.json(await status(db, tenantId));
  } catch (err) {
    return refuse(res, err);
  }
});

// ---------- Webhook ---------------------------------------------------------

const webhookLimit = ipRateLimit({ name: 'brand-stripe-sandbox-webhook', max: 300, windowMs: 60_000 });
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Deliveries from the endpoints the sandbox registered on a brand's TEST
 * account. The row comes only from the URL and the delivery is verified
 * with that row's signing secret. A live-mode event is never accepted
 * here, and the only thing a delivery can change is this row's test
 * status. Mounted before express.json(): the signature covers the bytes.
 */
brandStripeSandboxWebhookRouter.post(
  '/webhooks/brand-stripe-sandbox/:id/:kind',
  webhookLimit,
  raw({ type: 'application/json', limit: '1mb' }),
  async (req, res) => {
    const { id, kind } = req.params;
    if (!ULID.test(id ?? '') || (kind !== 'account' && kind !== 'connect')) return res.status(404).json({ error: 'not_found' });
    const row = (await privilegedDb<BrandStripeSandboxRow>(TABLES.BrandStripeSandbox).where({ id }).first()) as
      | BrandStripeSandboxRow
      | undefined;
    if (!row) return res.json({ ok: true, skipped: 'no_connection' });
    const secret = openSandboxEndpointSecret(row, kind);
    const signature = req.headers['stripe-signature'];
    if (!secret || typeof signature !== 'string' || !Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'unverifiable' });
    let event: Stripe.Event;
    try {
      event = sandboxClient(row).webhooks.constructEvent(req.body, signature, secret);
    } catch {
      return res.status(400).json({ error: 'invalid_signature' });
    }
    if (event.livemode) return res.json({ ok: true, skipped: 'wrong_mode' });
    try {
      return res.json({ ok: true, result: await noteBrandStripeSandboxEvent(privilegedDb, row, kind, event) });
    } catch (err) {
      console.error(`[brand-stripe-sandbox] event ${event.id} could not be applied for ${row.id}: ${sanitizeStripeError(err)}`);
      return res.status(503).json({ error: 'retry' });
    }
  },
);
