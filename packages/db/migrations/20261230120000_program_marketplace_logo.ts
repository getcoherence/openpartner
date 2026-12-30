import type { Knex } from 'knex';

/**
 * A program's own logo.
 *
 *   marketplaceLogoUrl: public URL of a square logo the brand uploaded via
 *                       POST /uploads/program-logo, for a program that
 *                       promotes a product with its own identity. Null =
 *                       the marketplace shows the brand's logo.
 *
 * Syncs to the Network Offering (logoUrl) with the cover and video. A plain
 * nullable column, exported with the rest of Program (schemaVersion 14).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('Program', (t) => {
    t.text('marketplaceLogoUrl').nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('Program', (t) => {
    t.dropColumn('marketplaceLogoUrl');
  });
}
