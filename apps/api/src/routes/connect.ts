/**
 * Stripe Connect onboarding: Standard by default, Custom payouts by opt-in.
 *
 * We use AccountLinks (the modern hosted onboarding), not legacy OAuth. The
 * partner clicks "Connect Stripe" ("Set up payouts" for Custom) in the
 * portal → we create the configured account type or reuse their saved
 * account → return a one-time URL → partner completes on Stripe →
 * bounces back to return_url → we read stripeConnectAccountId as stored.
 *
 * Custom accounts have no Stripe dashboard, so /connect/update hands the
 * partner an account_update link to change their bank or details later.
 *
 * Active/ready status is confirmed via the `account.updated` webhook, not at
 * the callback — the callback fires before Stripe has finalized verification.
 *
 * Multi-tenant: Connect accounts are stamped with openpartner_tenant_id so
 * the webhook handler can resolve the tenant on inbound account.* events.
 */

import { Router } from 'express';
import { createHash } from 'node:crypto';
import type Stripe from 'stripe';
import { z } from '../zod.js';
import { TABLES, type PartnerRow } from '@openpartner/db';
import { requireAuth, requirePartnerOrAdmin } from '../auth.js';
import { getMode, requireStripe } from '../stripe.js';
import {
  PayerHeldError,
  brandStripeClient,
  brandStripeCountries,
  brandStripeOffered,
  brandStripeReaches,
  isAccountGone,
  noteStripeFailure,
  recordAccountRead,
  onboardingBrandStripe,
} from '../brand-stripe.js';
import type { BrandStripeConnectionRow } from '@openpartner/db';
import type { Knex } from 'knex';
import type { Response } from 'express';
import type { PartnerStripeReadiness } from '../payout-method.js';
import { tenantOf } from '../tenancy.js';
import { readConnectSettings } from '../connect-settings.js';
import { countryCodeSchema } from '../country-access.js';

const linkSchema = z.object({
  returnUrl: z.string().url(),
  refreshUrl: z.string().url(),
});

const startSchema = linkSchema.extend({
  // Where the partner is based. Required to create a Custom account: Stripe
  // fixes an account's country at creation. Standard accounts ask on Stripe.
  country: countryCodeSchema().optional(),
});

export const connectRouter = Router();

/**
 * Whose Stripe account partners onboard under. On a hosted brand that pays
 * from its own Stripe (brand-stripe.ts) it is the brand's, reached with the
 * brand's key; everywhere else the instance's. Never mixed: an account
 * created under one can't be paid from the other.
 */
async function connectClient(db: Knex, tenantId: string): Promise<{ stripe: Stripe; brand: BrandStripeConnectionRow | null }> {
  if (getMode() !== 'selfhost' && (await brandStripeOffered())) {
    const brand = await onboardingBrandStripe(db, tenantId);
    if (brand) return { stripe: brandStripeClient(brand), brand };
  }
  return { stripe: requireStripe(), brand: null };
}

/** The brand's key can't be used right now: the partner can't do anything
 *  about it, and it is not a server fault. */
function brandUnavailable(res: Response, err: unknown): boolean {
  if (err instanceof PayerHeldError || (err as { statusCode?: number })?.statusCode === 401 || (err as { statusCode?: number })?.statusCode === 403) {
    res.status(409).json({ error: 'stripe_payouts_unavailable' });
    return true;
  }
  return false;
}

const readinessOf = (partner: Pick<PartnerRow, 'metadata'>): PartnerStripeReadiness | undefined =>
  (partner.metadata as { stripe?: PartnerStripeReadiness } | null)?.stripe;

/** Whether the partner's saved account belongs to the account partners
 *  onboard under now. One from before a brand connected its own Stripe
 *  does not, and is treated as no account. */
function accountIsCurrent(partner: PartnerRow, brand: BrandStripeConnectionRow | null): boolean {
  if (!partner.stripeConnectAccountId) return false;
  if (!brand) return !readinessOf(partner)?.sourceAccountId;
  const r = readinessOf(partner);
  return r?.accountId === partner.stripeConnectAccountId && r.sourceAccountId === brand.stripeAccountId;
}

connectRouter.post(
  '/partners/:id/connect/start',
  requireAuth,
  requirePartnerOrAdmin('id'),
  async (req, res) => {
    const { db, tenantId } = tenantOf(req);
    const body = startSchema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_body', detail: body.error.flatten() });

    const partner = await db<PartnerRow>(TABLES.Partner).where({ id: req.params.id, tenantId }).first();
    if (!partner) return res.status(404).json({ error: 'partner_not_found' });
    let stripe: Stripe;
    let brand: BrandStripeConnectionRow | null;
    try {
      ({ stripe, brand } = await connectClient(db, tenantId));
    } catch (err) {
      if (brandUnavailable(res, err)) return;
      throw err;
    }
    try {

    const settings = await readConnectSettings(db, tenantId);
    // Under a brand's own Stripe the account is always Standard: the
    // partner owns it, and Stripe onboards them.
    let isCustom = !brand && settings.accountMode === 'custom_payouts';
    const previousAccountId = partner.stripeConnectAccountId;
    let accountId = accountIsCurrent(partner, brand) ? previousAccountId : null;
    if (brand && accountId) {
      // The partner may have deleted the account or revoked access since.
      // Stripe says so positively; then they start again with a new one.
      try {
        await stripe.accounts.retrieve(accountId);
      } catch (err) {
        if (!isAccountGone(err)) throw err;
        accountId = null;
      }
    }
    if (!accountId) {
      let custom: Partial<Stripe.AccountCreateParams> = {};
      if (brand) {
        // Stripe will create an account anywhere and only refuse at the
        // transfer, so the country is checked before the partner starts.
        const country = body.data.country;
        if (!country) return res.status(400).json({ error: 'country_required', countries: brandStripeCountries(brand.country) });
        if (!brandStripeReaches(brand.country, country)) {
          return res.status(409).json({ error: 'country_not_supported', countries: brandStripeCountries(brand.country) });
        }
        custom = { country };
      }
      if (isCustom) {
        const country = body.data.country;
        if (!country) return res.status(400).json({ error: 'country_required' });
        const platform = await stripe.accounts.retrieveCurrent();
        // A partner outside the platform's country can only receive
        // transfers, under the recipient service agreement.
        const crossBorder = country !== platform.country;
        const usTax = country === 'US' && !crossBorder;
        custom = {
          country,
          capabilities: {
            transfers: { requested: true },
            ...(usTax && settings.collectTaxInformation ? { tax_reporting_us_1099_misc: { requested: true } } : {}),
            ...(usTax && settings.collect1099KTaxInformation ? { tax_reporting_us_1099_k: { requested: true } } : {}),
          },
          ...(crossBorder ? { tos_acceptance: { service_agreement: 'recipient' } } : {}),
          ...(settings.productDescription ? {
            business_profile: { product_description: settings.productDescription },
          } : {}),
        };
      }
      const params: Stripe.AccountCreateParams = {
        type: isCustom ? 'custom' : 'standard',
        ...custom,
        email: partner.email,
        metadata: {
          openpartner_partner_id: partner.id,
          openpartner_tenant_id: tenantId,
        },
      };
      // Changing settings after a rolled-back attempt must not reuse a key
      // with different Stripe parameters. Identical retries still deduplicate.
      const generation =
        ((readinessOf(partner) as { retiredAccountIds?: string[] } | undefined)?.retiredAccountIds?.length ?? 0) +
        (previousAccountId ? 1 : 0);
      const fingerprint = createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 24);
      let account: Stripe.Account;
      try {
        account = await stripe.accounts.create(params, {
          // If account-link creation fails, the request's DB transaction rolls
          // back. Reuse the Stripe account when the partner retries that request.
          // A replaced account moves the key on. Stripe replays the saved
          // response for a repeated key, which would hand back the account
          // that was just found deleted.
          idempotencyKey: `connect-account:${tenantId}:${partner.id}:${fingerprint}${generation ? `:g${generation}` : ''}`,
        });
      } catch (err) {
        // Stripe refusing the account (a country it can't onboard, or no
        // cross-border payouts from the platform's country) is the partner's
        // or operator's to fix, not a server error.
        if ((err as { type?: string }).type === 'StripeInvalidRequestError') {
          return res.status(400).json({ error: 'stripe_account_rejected', detail: (err as Error).message });
        }
        throw err;
      }
      accountId = account.id;
      // Only while still unlinked. Two starts can race: the idempotency key
      // hands both the same account, and the slower one must not reset
      // readiness the first has since earned.
      await db<PartnerRow>(TABLES.Partner)
        .where({ id: partner.id, tenantId })
        .where((qb) => {
          void qb.whereNull('stripeConnectAccountId');
          // An account under another Stripe account is replaced; it is
          // kept below as history.
          if (previousAccountId) void qb.orWhere({ stripeConnectAccountId: previousAccountId });
        })
        .update({
          stripeConnectAccountId: accountId,
          // Readiness is stored beside the id, so it goes with it: whatever
          // an earlier account had earned says nothing about this one.
          metadata: db.raw(`jsonb_set(coalesce("metadata", '{}'::jsonb), '{stripe}', ?::jsonb, true)`, [
            JSON.stringify({
              accountId,
              ...(brand ? { sourceAccountId: brand.stripeAccountId, country: body.data.country } : {}),
              ...(previousAccountId && previousAccountId !== accountId
                ? { retiredAccountIds: [...((readinessOf(partner) as { retiredAccountIds?: string[] } | undefined)?.retiredAccountIds ?? []), previousAccountId] }
                : {}),
              chargesEnabled: false,
              payoutsEnabled: false,
              detailsSubmitted: false,
              updatedAt: new Date().toISOString(),
            }),
          ]),
          updatedAt: new Date(),
        });
      const linked = await db<PartnerRow>(TABLES.Partner)
        .where({ id: partner.id, tenantId })
        .first('stripeConnectAccountId');
      // A concurrent start linked first. Its account is the partner's.
      if (linked?.stripeConnectAccountId) accountId = linked.stripeConnectAccountId;
    } else if (!brand) {
      // The saved account's type controls its onboarding even if the admin
      // has since selected a different type for new partners.
      const account = await stripe.accounts.retrieve(accountId);
      isCustom = account.type === 'custom';
    }

    // Saved account IDs remain authoritative. Reuse both legacy Standard and
    // current Custom accounts without converting them or changing capabilities.

    const link = await stripe.accountLinks.create({
      account: accountId,
      return_url: body.data.returnUrl,
      refresh_url: body.data.refreshUrl,
      type: 'account_onboarding',
      // Collect known identity and tax requirements up front, including those
      // that would otherwise only become due after the partner receives funds.
      ...(isCustom ? {
        collection_options: {
          fields: settings.collectEventuallyDue ? 'eventually_due' as const : 'currently_due' as const,
          future_requirements: settings.collectFutureRequirements ? 'include' as const : 'omit' as const,
        },
      } : {}),
    });

    res.json({ url: link.url, expiresAt: link.expires_at });
    } catch (err) {
      await noteStripeFailure(stripe, err);
      if (brand && brandUnavailable(res, err)) return;
      throw err;
    }
  },
);

connectRouter.post(
  '/partners/:id/connect/update',
  requireAuth,
  requirePartnerOrAdmin('id'),
  async (req, res) => {
    const { db, tenantId } = tenantOf(req);
    const body = linkSchema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_body', detail: body.error.flatten() });

    const partner = await db<PartnerRow>(TABLES.Partner).where({ id: req.params.id, tenantId }).first();
    if (!partner) return res.status(404).json({ error: 'partner_not_found' });
    if (!partner.stripeConnectAccountId) return res.status(409).json({ error: 'connect_not_started' });

    // Standard accounts manage their details in their own Stripe dashboard;
    // Stripe only issues account_update links for Custom accounts.
    const { stripe, brand } = await connectClient(db, tenantId).catch(() => ({ stripe: null, brand: null }));
    if (!stripe || brand || !accountIsCurrent(partner, brand)) return res.status(409).json({ error: 'not_a_custom_account' });
    const account = await stripe.accounts.retrieve(partner.stripeConnectAccountId);
    if (account.type !== 'custom') return res.status(409).json({ error: 'not_a_custom_account' });

    const link = await stripe.accountLinks.create({
      account: account.id,
      return_url: body.data.returnUrl,
      refresh_url: body.data.refreshUrl,
      type: 'account_update',
    });

    res.json({ url: link.url, expiresAt: link.expires_at });
  },
);

connectRouter.get(
  '/partners/:id/connect/status',
  requireAuth,
  requirePartnerOrAdmin('id'),
  async (req, res) => {
    const { db, tenantId } = tenantOf(req);
    const partner = await db<PartnerRow>(TABLES.Partner).where({ id: req.params.id, tenantId }).first();
    if (!partner) return res.status(404).json({ error: 'partner_not_found' });

    let stripe: Stripe;
    let brand: BrandStripeConnectionRow | null;
    try {
      ({ stripe, brand } = await connectClient(db, tenantId));
    } catch (err) {
      if (brandUnavailable(res, err)) return;
      throw err;
    }
    if (!accountIsCurrent(partner, brand)) {
      const settings = await readConnectSettings(db, tenantId);
      return res.json({
        connected: false,
        accountMode: brand ? 'standard' : settings.accountMode,
        activityDescriptionPrefilled: !brand && settings.accountMode === 'custom_payouts' && !!settings.productDescription,
        // Under a brand's own Stripe the partner picks a country first,
        // from the ones that account can pay.
        ...(brand ? { countryRequired: true, countries: brandStripeCountries(brand.country) } : {}),
      });
    }

    let account: Stripe.Account;
    try {
      account = await stripe.accounts.retrieve(partner.stripeConnectAccountId!);
    } catch (err) {
      if (brand && isAccountGone(err)) {
        // Deleted, or access revoked: the partner connects again, and
        // nothing more is sent to the old account.
        await recordAccountRead(db, tenantId, partner.stripeConnectAccountId!, null);
        return res.json({ connected: false, accountMode: 'standard', countryRequired: true, countries: brandStripeCountries(brand.country) });
      }
      await noteStripeFailure(stripe, err);
      if (brand && brandUnavailable(res, err)) return;
      throw err;
    }
    // Stripe doesn't contact a Custom account's holder when it needs more
    // details, so the portal asks before payouts pause. /connect/start's
    // onboarding link collects what's due.
    // Under a brand's own Stripe this read is also how the partner becomes
    // ready: that account's events may never reach this install.
    if (brand) await recordAccountRead(db, tenantId, account.id, account);
    const requirements = account.requirements;
    const requirementsDue = !!(requirements?.currently_due?.length || requirements?.past_due?.length);
    res.json({
      connected: true,
      accountId: account.id,
      accountType: account.type,
      chargesEnabled: account.charges_enabled,
      transfersEnabled: account.capabilities?.transfers === 'active',
      payoutsEnabled: account.payouts_enabled,
      detailsSubmitted: account.details_submitted,
      requirementsDue,
      requirementsDueBy: requirementsDue && requirements?.current_deadline
        ? new Date(requirements.current_deadline * 1000).toISOString()
        : null,
    });
  },
);
