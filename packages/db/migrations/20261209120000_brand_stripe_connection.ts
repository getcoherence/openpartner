import type { Knex } from 'knex';

/**
 * Pay with Stripe: a hosted brand's own Stripe account pays its partners
 * (docs/brand-stripe-payouts.md).
 *
 * The brand gives OpenPartner a restricted key for its own Stripe account.
 * Partners onboard as connected accounts of that account, and a Connect
 * payout is a transfer from the brand's Stripe balance, made with the
 * brand's key. Money never enters an OpenPartner account.
 *
 * BrandStripeConnection — one row per tenant, kept after disconnect.
 *
 *   keyEnc              The restricted key, AES-GCM sealed and bound to
 *                       this tenant and row (crypto.ts sealBound). Null
 *                       once disconnected.
 *   keyPreview          The key's last characters, for the admin to
 *                       recognise it.
 *   keyVersion          Bumped on every key change, so a worker holding an
 *                       older key can't mark a newer one invalid.
 *   stripeAccountId     The brand's Stripe account. Frozen on every payout
 *                       it pays (`Payout.metadata.payer`), and kept after
 *                       disconnect so those payouts stay interpretable.
 *   livemode            Whether the key is a live-mode key.
 *   accountEndpoint*    The webhook endpoint OpenPartner registered on the
 *   connectEndpoint*    brand's account (transfer events) and the Connect
 *                       one (connected accounts' account.updated), each
 *                       with its own sealed signing secret.
 *   balanceConfirmedAt  When the admin confirmed funds are held back in
 *                       Stripe. No payouts go out until then: Stripe's
 *                       default daily payout empties the balance.
 *   status              active | invalid (Stripe refused the key) |
 *                       disconnected.
 *
 * A deployment's credential, so never exported, like PaypalConnection. The
 * non-secret identity (account id, mode, dates) is exported
 * (docs/data-portability.md).
 *
 * One Stripe account backs at most one tenant: the unique index is on the
 * account, across tenants, for rows that still hold a key.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('BrandStripeConnection', (t) => {
    t.string('id', 32).primary();
    t.string('tenantId', 32).notNullable().unique().references('id').inTable('Tenant').onDelete('CASCADE');
    t.text('keyEnc').nullable();
    t.string('keyPreview', 16).notNullable();
    t.integer('keyVersion').notNullable().defaultTo(1);
    t.string('stripeAccountId', 64).notNullable();
    t.string('country', 2).nullable();
    t.string('defaultCurrency', 3).nullable();
    t.boolean('livemode').notNullable();
    t.string('accountEndpointId', 64).nullable();
    t.text('accountEndpointSecretEnc').nullable();
    t.string('connectEndpointId', 64).nullable();
    t.text('connectEndpointSecretEnc').nullable();
    t.text('webhookError').nullable();
    t.timestamp('balanceConfirmedAt', { useTz: true }).nullable();
    t.string('status', 16).notNullable().defaultTo('active');
    t.text('lastError').nullable();
    t.timestamp('lastErrorAt', { useTz: true }).nullable();
    t.string('connectedByAdminId', 32).nullable();
    t.timestamp('connectedAt', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('verifiedAt', { useTz: true }).nullable();
    t.timestamp('disconnectedAt', { useTz: true }).nullable();
    t.timestamp('updatedAt', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw(`
    alter table "BrandStripeConnection"
      add constraint brand_stripe_connection_status_check
        check ("status" in ('active', 'invalid', 'disconnected')),
      add constraint brand_stripe_connection_shape_check
        check (
          ("status" <> 'disconnected' and "keyEnc" is not null and "disconnectedAt" is null)
          or ("status" = 'disconnected' and "keyEnc" is null and "disconnectedAt" is not null
              and "accountEndpointSecretEnc" is null and "connectEndpointSecretEnc" is null)
        )
  `);
  await knex.raw(
    `create unique index "BrandStripeConnection_one_tenant_per_account" on "BrandStripeConnection" ("stripeAccountId", "livemode") where "status" <> 'disconnected'`,
  );

  await knex.raw(`alter table "BrandStripeConnection" enable row level security`);
  await knex.raw(`alter table "BrandStripeConnection" force row level security`);
  await knex.raw(`
    create policy tenant_isolation on "BrandStripeConnection"
      using ("tenantId" = current_setting('app.tenant_id', true))
      with check ("tenantId" = current_setting('app.tenant_id', true))
  `);
  await knex.raw(`
    do $$
    begin
      if exists (select 1 from pg_roles where rolname = 'openpartner_app') then
        execute 'grant select, insert, update on "BrandStripeConnection" to openpartner_app';
      end if;
    end
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('BrandStripeConnection');
}
