import type { Knex } from 'knex';

/**
 * Pay with Stripe: an optional monthly cap (docs/brand-stripe-payouts.md).
 *
 *   monthlyCapMinor  The most a brand's own Stripe account sends partners
 *                    in one calendar month (UTC), in the account's default
 *                    currency, in Stripe's integer form. Null: no cap.
 *   capNotifiedFor   The month (YYYY-MM) the brand's admins were last told
 *                    the cap held payouts back, so they are told once.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('BrandStripeConnection', (t) => {
    t.bigInteger('monthlyCapMinor').nullable();
    t.string('capNotifiedFor', 7).nullable();
  });
  await knex.raw(
    `alter table "BrandStripeConnection" add constraint brand_stripe_connection_cap_check check ("monthlyCapMinor" is null or "monthlyCapMinor" > 0)`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`alter table "BrandStripeConnection" drop constraint if exists brand_stripe_connection_cap_check`);
  await knex.schema.alterTable('BrandStripeConnection', (t) => {
    t.dropColumn('monthlyCapMinor');
    t.dropColumn('capNotifiedFor');
  });
}
