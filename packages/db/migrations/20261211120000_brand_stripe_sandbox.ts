import type { Knex } from 'knex';

/**
 * Pay with Stripe: a sandbox to try the connection with test money
 * (docs/brand-stripe-payouts.md).
 *
 * A brand pastes a TEST-mode restricted key here. OpenPartner checks its
 * permissions, registers the two webhook endpoints, lets the admin onboard
 * one test connected account and sends it one test transfer. It is a
 * separate table from BrandStripeConnection on purpose: nothing that plans
 * or sends a payout reads this one, so a test key can never pay a payout
 * and no Payout, Commission or fee row is ever written for a test.
 *
 * BrandStripeSandbox — one row per tenant, deleted on disconnect.
 *
 *   keyEnc            The test-mode restricted key, sealed and bound to
 *                     this tenant and row.
 *   *Endpoint*        The webhook endpoints registered on the test
 *                     account, with their sealed signing secrets.
 *   testAccountId     The test connected account the admin onboards.
 *   testAccountReady  Stripe says it can be paid.
 *   testTransfer*     The last test transfer, or why Stripe refused it.
 *   transferEventAt   When Stripe delivered an event for that transfer.
 *   accountEventAt    When Stripe delivered account.updated for the test
 *                     account.
 *
 * A deployment's credential and test state: never exported.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('BrandStripeSandbox', (t) => {
    t.string('id', 32).primary();
    t.string('tenantId', 32).notNullable().unique().references('id').inTable('Tenant').onDelete('CASCADE');
    t.text('keyEnc').notNullable();
    t.string('keyPreview', 16).notNullable();
    t.string('stripeAccountId', 64).notNullable();
    t.string('country', 2).nullable();
    t.string('defaultCurrency', 3).nullable();
    t.string('accountEndpointId', 64).nullable();
    t.text('accountEndpointSecretEnc').nullable();
    t.string('connectEndpointId', 64).nullable();
    t.text('connectEndpointSecretEnc').nullable();
    t.text('webhookError').nullable();
    t.string('testAccountId', 64).nullable();
    t.boolean('testAccountReady').notNullable().defaultTo(false);
    t.string('testTransferId', 64).nullable();
    t.timestamp('testTransferAt', { useTz: true }).nullable();
    t.text('testTransferError').nullable();
    t.timestamp('transferEventAt', { useTz: true }).nullable();
    t.timestamp('accountEventAt', { useTz: true }).nullable();
    t.string('connectedByAdminId', 32).nullable();
    t.timestamp('connectedAt', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updatedAt', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.raw(`alter table "BrandStripeSandbox" enable row level security`);
  await knex.raw(`alter table "BrandStripeSandbox" force row level security`);
  await knex.raw(`
    create policy tenant_isolation on "BrandStripeSandbox"
      using ("tenantId" = current_setting('app.tenant_id', true))
      with check ("tenantId" = current_setting('app.tenant_id', true))
  `);
  await knex.raw(`
    do $$
    begin
      if exists (select 1 from pg_roles where rolname = 'openpartner_app') then
        execute 'grant select, insert, update, delete on "BrandStripeSandbox" to openpartner_app';
      end if;
    end
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('BrandStripeSandbox');
}
