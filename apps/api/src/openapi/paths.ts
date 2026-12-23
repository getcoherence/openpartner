/**
 * Every documented tenant-API operation.
 *
 * Request schemas are imported from the route modules that validate with
 * them. The few query parameters a route reads without a zod schema
 * (dashboard/funnel `since`, webhook `hard`, export `tenantId`, every
 * `GET /postback` parameter) are described here and marked as such.
 *
 * Adding a route to one of the documented routers fails
 * __tests__/openapi.test.ts until it is registered here or listed in
 * UNDOCUMENTED_ROUTES with a reason.
 */

import { utcDateTime, z } from '../zod.js';
import * as partners from '../routes/partners.js';
import * as signinLinks from '../routes/partner-signin-link.js';
import * as programs from '../routes/programs.js';
import * as assignments from '../routes/partner-campaigns.js';
import * as links from '../routes/links.js';
import * as identify from '../routes/identify.js';
import * as events from '../routes/events.js';
import * as clicks from '../routes/clicks.js';
import * as coupons from '../routes/coupons.js';
import * as commissions from '../routes/commissions.js';
import * as bonuses from '../routes/bonuses.js';
import * as conversions from '../routes/conversions.js';
import * as refunds from '../routes/refunds.js';
import * as dashboard from '../routes/dashboard.js';
import * as webhooks from '../routes/webhooks.js';
import * as apiKeys from '../routes/api-keys.js';
import * as auditLog from '../routes/audit-log.js';
import * as exportRoutes from '../routes/export.js';
import * as settings from '../routes/settings.js';
import * as payouts from '../routes/payouts.js';
import * as paypal from '../routes/paypal.js';
import * as brandStripe from '../routes/brand-stripe.js';
import * as brandStripeSandbox from '../routes/brand-stripe-sandbox.js';
import * as referrals from '../routes/referrals.js';
import * as journey from '../routes/journey.js';
import { EXPORTABLE_TABLES } from '../export.js';
import { MAX_IP_ALLOWLIST } from '../conversion-postback.js';
import type { OperationRegistry } from './registry.js';
import * as S from './schemas.js';

/** Routes outside the documented routers that still honour a scoped key.
 *  The drift test fails on any other scoped route missing from the spec,
 *  so the generated scope table can't silently omit one. */
export const SCOPED_ROUTES_OUTSIDE_SPEC: Record<string, string> = {
  'GET /brand-resources': 'partners:read: brand logo, colours and shareable assets, read by Network creator dashboards.',
  'POST /network/notify-recipients':
    'partners:read: which addresses are still active admins, asked by the Network before each conversation or booking email to the brand.',
  'POST /mcp': 'reports:read: the read-only MCP server (docs/mcp.md), which describes its own tools over tools/list.',
};

/** Authenticated routes outside the spec that carry no admin, partner or
 *  scope guard: the handler decides who may call them, so a scoped key
 *  reaches the handler. The drift test fails on any route of that shape
 *  that isn't listed here, so a new one shows up in review. */
const NETWORK_PROXY = 'Partner-facing OpenPartner Network proxy for the portal; the handler checks the caller.';
const NETWORK_CONSENT = "The partner's own OpenPartner Network opt-in, for the portal; the handler checks the caller is a partner.";
export const HANDLER_GUARDED_ROUTES_OUTSIDE_SPEC: Record<string, string> = {
  'GET /auth/whoami': 'Who the current session or key is; any authenticated caller.',
  'GET /auth/password':
    "Whether the signed-in person has a password (portal sign-in settings); the handler refuses API keys — only an admin or partner session cookie has one.",
  'PUT /auth/password':
    "Set or change the signed-in person's own password; the handler refuses API keys, and needs the current password once one is set.",
  'GET /me/bounties': "The calling partner's performance bounties and progress (partner portal); the handler refuses anyone but a partner.",
  'GET /config/program': 'Program branding the portal renders; any authenticated caller.',
  'GET /network/discover': NETWORK_PROXY,
  'GET /network/discover/brands': NETWORK_PROXY,
  'GET /network/offerings/:id': NETWORK_PROXY,
  'POST /network/offerings/:id/apply': NETWORK_PROXY,
  'GET /network/vendors/:id': NETWORK_PROXY,
  'GET /network/me/profile': NETWORK_PROXY,
  'PATCH /network/me/profile': NETWORK_PROXY,
  'GET /network/me/platforms': NETWORK_PROXY,
  'PUT /network/me/platforms/:platform': NETWORK_PROXY,
  'DELETE /network/me/platforms/:platform': NETWORK_PROXY,
  'POST /network/me/platforms/:platform/verify/start': NETWORK_PROXY,
  'POST /network/me/platforms/:platform/verify': NETWORK_PROXY,
  'GET /network/me/requests': NETWORK_PROXY,
  'POST /network/me/requests/:id/cancel': NETWORK_PROXY,
  'GET /network/me/affiliations': NETWORK_PROXY,
  'GET /network/me/affiliations/:id/earnings': NETWORK_PROXY,
  'POST /network/me/uploads/avatar': NETWORK_PROXY,
  'POST /network/me/uploads/cover': NETWORK_PROXY,
  'POST /network/me/cover/youtube': NETWORK_PROXY,
  'GET /network/me/consent': NETWORK_CONSENT,
  'POST /network/me/consent': NETWORK_CONSENT,
};

/** Routes on documented routers that are deliberately left out of the spec. */
export const UNDOCUMENTED_ROUTES: Record<string, string> = {
  'POST /partners/backfill-commission-snapshots': 'One-shot maintenance job for pre-snapshot partners, not an integration surface.',
  'GET /openapi.json': 'The spec itself.',
  'GET /docs': 'The rendered reference page.',
};

const sinceQuery = z.object({
  since: utcDateTime().optional().openapi({ description: 'ISO-8601 start of the window. Default: 30 days ago. Not validated by the route: send a valid timestamp.' }),
});

export function registerPaths(r: OperationRegistry): void {
  // ---------------------------------------------------------------- Partners
  r.operation({
    method: 'post',
    path: '/partners',
    tag: 'Partners',
    operationId: 'createPartner',
    summary: 'Create a partner',
    description: `
Creates a partner and grants it programs.

- \`sendInvite: false\` creates the partner **active immediately** and sends no email. Use this when your own app is the partner's UI (headless / in-app referral). The default sends a magic-link invite.
- \`portalAccess: false\` keeps the partner out of the hosted partner portal: \`POST /auth/signin\` sends them nothing (it answers as it does for an unknown email), and no invite or portal email goes to them. It needs \`sendInvite: false\` (\`400 invite_requires_portal_access\` otherwise). Omitted, it is \`true\` for an invited partner and the tenant default (\`GET /config/partner-access\`) for one created without an invite. Change it later with \`PATCH /partners/{id}\`.
- \`programIds\` omitted grants **every current program**. Pass an explicit list (even \`[]\`) to control access.
- A coupon is auto-minted per granted program.
- Fires \`partner.created\`, then, for a \`sendInvite: false\` partner (active now), \`partner.activated\` with \`invited: false\`. An invited partner fires \`partner.activated\` when they accept.
- \`recruitedByPartnerId\` names the partner who recruited this one (two-tier commissions). In programs with \`recruiterCommissionPercent\` that partner earns that share of this one's commissions from now on. The recruiter must be in this tenant and not revoked (\`400 recruiter_not_found\`, \`400 recruiter_revoked\`).

**\`partners:create\`** is the scope for an in-app integration's runtime key: it can only create partners, and only without an invite or commission terms. A request with \`sendInvite\` omitted or \`true\`, a \`commissionSnapshot\`, \`programCommissions\` or \`recruitedByPartnerId\` answers \`403 forbidden_scope\` with \`required: "partners:write"\`.

**\`country\`** (optional, ISO 3166-1 alpha-2) is where the partner is based. OpenPartner Cloud doesn't serve some countries: a blocked one answers \`422 country_not_supported\`, and \`"UA"\` needs \`outsideOccupiedRegions: true\` (\`422 occupied_region_confirmation_required\` otherwise). An accepted country is recorded, and if it is blocked later, the partner's Stripe payouts are held. Self-hosted installs ignore it.

An email that's already a partner answers \`409 email_taken\`. The one exception is the OpenPartner Network's own registered key approving a creator who is already your partner: it grants them the new program instead, answering \`200\` with the existing partner and \`existing: true\` (\`409 partner_revoked\` for a partner you revoked).

**OpenPartner Network:** this call shares nothing with the OpenPartner Network. A partner's name and email reach it only if the partner opts in themselves, while the tenant offers the Network (\`autoEnroll\` on, \`GET /config/network\`): they're asked on the join page, once on first portal sign-in, and in a portal setting. \`metadata\` is never sent. To keep customer-referral partners from being asked, turn offering off: \`POST /config/network {"autoEnroll": false}\`.

On OpenPartner Cloud the brand needs an active plan (\`402 plan_required\`), an approved account (\`403 brand_pending_review\`) and, once the platform requires it, verified tracking: a test click that reached \`identify\`, or a partner click linked to a customer (\`403 tracking_not_verified\`).`,
    access: { kind: 'admin', scope: ['partners:write', 'partners:create'] },
    body: partners.createSchema.openapi('CreatePartnerRequest'),
    responses: { 201: { description: 'Created.', schema: S.PartnerCreated } },
    errors: {
      400: ['unknown_campaign_ids', 'invite_requires_portal_access', 'recruiter_not_found', 'recruiter_revoked'],
      402: ['plan_required'],
      403: ['brand_pending_review', 'tracking_not_verified'],
      409: ['email_taken', 'partner_revoked'],
      422: ['country_not_supported', 'occupied_region_confirmation_required'],
    },
  });

  r.operation({
    method: 'get',
    path: '/partners',
    tag: 'Partners',
    operationId: 'listPartners',
    summary: 'List or search partners',
    description:
      'Newest first, keyset-paginated. `email` is an exact match ("find by email"); `q` is a case-insensitive substring match on name or email. Filters keep the same order and cursor scheme.',
    access: { kind: 'admin', scope: 'partners:read' },
    query: partners.listQuerySchema,
    responses: { 200: { description: 'One page.', schema: S.PartnerPage } },
    errors: { 400: ['invalid_cursor'] },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id',
    tag: 'Partners',
    operationId: 'getPartner',
    summary: 'Get a partner',
    access: { kind: 'partnerOrAdmin', scope: 'partners:read' },
    responses: { 200: { description: 'The partner.', schema: S.Partner } },
    errors: { 404: ['not_found'] },
  });

  r.operation({
    method: 'patch',
    path: '/partners/:id',
    tag: 'Partners',
    operationId: 'updatePartner',
    summary: "Change a partner's portal access or recruiter",
    description: `
\`portalAccess: false\` ends the partner's portal sessions and unused sign-in links at once. From then on \`POST /auth/signin\` sends them nothing, and no invite or portal email goes to them. Their partner API keys (\`POST /partners/{id}/api-keys\`) keep working; revoke those with \`DELETE /api-keys/{keyId}\`.

\`portalAccess: true\` sends nothing. An active partner can then request a sign-in link on the portal; one who never accepted an invite needs \`POST /partners/{id}/invite\`.

\`recruitedByPartnerId\` sets, changes or (\`null\`) clears who recruited this partner, for two-tier commissions. The recruitment starts at the change (\`recruitedAt\`), so a new recruiter earns only on commissions from then on, and commissions already accrued stay with whoever earned them. Refused: the partner themselves (\`recruiter_is_partner\`), a partner this one recruited (\`recruiter_cycle\`: two partners can't recruit each other), a revoked partner or one not in this tenant.

Fields this operation doesn't accept answer \`400 invalid_body\`.`,
    access: { kind: 'admin', scope: 'partners:write' },
    body: partners.updateSchema.openapi('UpdatePartnerRequest'),
    responses: { 200: { description: 'The partner, as saved.', schema: S.Partner } },
    errors: {
      400: ['recruiter_not_found', 'recruiter_is_partner', 'recruiter_revoked', 'recruiter_cycle'],
      404: ['not_found'],
    },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/recruits',
    tag: 'Partners',
    operationId: 'getPartnerRecruits',
    summary: "A partner's recruit link and recruits",
    description: `
Two-tier commissions: in a program with \`recruiterCommissionPercent\`, a partner earns that share of each commission earned by the partners they recruited. One level only: they earn nothing on partners their recruits bring in.

- **\`recruitUrl\`** is the join page with the partner's \`ref\`. Someone who joins through it is recorded as their recruit (\`recruitedByPartnerId\`). The code is minted on the first read while a program pays a share; until then, and for a revoked partner, the link is null.
- **\`programs\`**: the programs that pay a share. A partner calling sees the running programs they're granted; an admin or a \`partners:read\` key sees them all.
- **\`recruits\`**: newest first (up to \`limit\`), with what each has earned the partner per currency: live recruiter commissions net of clawbacks. \`total\` counts all of them.

A recruiter commission is a commission like any other, on the recruit's sale (\`sourceCommissionId\` names the recruit's commission). It is approved together with that commission, cut by the same share when the sale is refunded, and reversed when an admin reverses it.`,
    access: { kind: 'partnerOrAdmin', scope: 'partners:read' },
    responses: { 200: { description: "The partner's recruiting.", schema: S.PartnerRecruits } },
    errors: { 404: ['not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/import/partners-csv',
    tag: 'Partners',
    operationId: 'importPartnersCsv',
    summary: 'Bulk-create partners from CSV',
    description: `
Creates many partners in one request: the way to load an existing customer base without spending your rate limit on one \`POST /partners\` per row.

Send \`text/csv\` with a header row: \`email\` and \`name\` (required), \`activatedAt\` (ISO-8601, default now) and \`metadata\` (a JSON object string, e.g. \`"{""appUserId"":""u_1""}"\`). Quoted fields may contain commas but not line breaks. Tools that can't send \`text/csv\` can POST \`{"csv": "..."}\` as JSON instead.

Unlike \`POST /partners\`, an import:
- grants every partner **every current program** (there is no \`programIds\`),
- sends no email, mints no coupons, fires no \`partner.created\` or \`partner.activated\` webhooks,
- gives every partner the tenant's default portal access for partners added without an invite (\`GET /config/partner-access\`),
- shares nothing with the OpenPartner Network: as with \`POST /partners\`, only a partner's own opt-in does.

Rows whose email already exists are reported as \`skipped_email_taken\` with the existing \`partnerId\`, so re-running an import is safe. \`?dryRun=true\` validates and reports without writing. The file is written in one transaction, so a failed import writes nothing. A repeated email later in the same file is skipped like one already on the roster. Send very large rosters in batches of a few thousand rows.`,
    access: { kind: 'admin', scope: 'partners:write' },
    query: z.object({
      dryRun: z.enum(['true', '1', 'false', '0']).optional().openapi({ description: 'Validate and report without writing. Not validated by the route: only `true` and `1` switch it on.' }),
    }),
    requestContent: {
      'text/csv': { schema: z.string().openapi({ example: 'email,name,metadata\nada@example.com,Ada Lovelace,"{""appUserId"":""u_1""}"\n' }) },
      'application/json': { schema: z.object({ csv: z.string() }) },
    },
    responses: {
      200: {
        description: 'Per-row results.',
        schema: z.object({
          dryRun: z.boolean(),
          summary: z.object({ total: z.number().int(), created: z.number().int(), skipped: z.number().int(), invalid: z.number().int() }),
          report: z.array(
            z.object({
              row: z.number().int().openapi({ description: 'Line number in the file, counting the header as 1.' }),
              email: z.string(),
              status: z.enum(['created', 'skipped_email_taken', 'invalid']),
              reason: z.enum(['invalid_email', 'missing_name', 'metadata_not_valid_json', 'invalid_activatedAt']).optional(),
              partnerId: z.string().optional(),
            }),
          ),
        }),
      },
    },
    errors: {
      400: ['empty_body', 'invalid_csv', 'no_rows'],
      402: ['trial_expired'],
      403: ['brand_pending_review', 'tracking_not_verified'],
    },
  });

  r.operation({
    method: 'post',
    path: '/partners/:id/invite',
    tag: 'Partners',
    operationId: 'invitePartner',
    summary: 'Send or resend the invite email',
    description:
      'For a partner who has not activated yet. For an applicant held for review, this is also the approval. A partner without portal access gets `409 portal_access_disabled` (the invite is a sign-in link), and an applicant stays unapproved.',
    access: { kind: 'admin', scope: 'partners:write' },
    responses: { 200: { description: 'Sent.', schema: z.object({ ok: z.literal(true), approved: z.boolean() }) } },
    errors: { 404: ['not_found'], 409: ['already_activated', 'portal_access_disabled'], 422: ['mail_send_failed'] },
  });

  const signinLinkDescription = `
Mints a link that signs the partner in to the partner portal, so your users go from your app to their referral dashboard without a second login. Call it from your backend when the user clicks through (a "Refer & earn" button that hits your server), and redirect the browser to \`url\` at once: it works **once**, for **five minutes**, and signs in whoever opens it. Don't email it, log it, or render it into a page ahead of time.

The link goes to your white-label domain when one is verified (\`refer.example.com/auth/magic?…\`), otherwise to the portal on OpenPartner's own domain. \`returnTo\` (a portal path such as \`/links\`) picks the page it lands on.

The partner must be one \`POST /auth/signin\` would email: active, not revoked, with portal access. Otherwise \`409\`: \`partner_revoked\`, \`pending_review\` (an applicant not yet approved), \`portal_access_disabled\` (turn it on with \`PATCH /partners/{id}\`), or \`partner_not_activated\` (invited, but hasn't accepted; partners created with \`sendInvite: false\` are active at once). The checks run again when the link is opened, along with the served-country check on the partner's own connection.

**\`partners:signin\`** is the scope for this, and nothing else grants it, \`partners:write\` included. The OpenPartner Network's federation key is refused even if it holds the scope. Portal sessions get \`403 api_key_required\`: this is a server-to-server call. Each key may mint 600 links a minute, and each partner 10 (\`429 rate_limited\`), and every link minted is recorded with the key that asked for it.

On OpenPartner Cloud the brand needs an approved account (\`403 brand_pending_review\`).`;

  r.operation({
    method: 'post',
    path: '/partners/:id/signin-link',
    tag: 'Partners',
    operationId: 'createPartnerSigninLink',
    summary: 'Sign a partner in to the portal from your app',
    description: signinLinkDescription,
    access: { kind: 'admin', scope: 'partners:signin' },
    body: signinLinks.signinLinkSchema.openapi('PartnerSigninLinkRequest'),
    responses: { 201: { description: 'Minted. Redirect to `url` now.', schema: S.PartnerSigninLink } },
    errors: {
      403: ['api_key_required', 'brand_pending_review'],
      404: ['partner_not_found'],
      409: ['partner_revoked', 'pending_review', 'portal_access_disabled', 'partner_not_activated'],
      429: ['rate_limited'],
    },
  });

  r.operation({
    method: 'post',
    path: '/partners/signin-link',
    tag: 'Partners',
    operationId: 'lookupPartnerSigninLink',
    summary: 'Sign a partner in, by email or your own user id',
    description: `
The same as \`POST /partners/{id}/signin-link\`, naming the partner by something your app already holds instead of the OpenPartner id: exactly one of \`email\` or \`metadata\`.

- \`email\` is unique per brand. Send only addresses your app has verified.
- \`metadata\` is one key and value you stored on the partner when you created it, e.g. \`{ "appUserId": "u_123" }\` for \`POST /partners\` with \`"metadata": { "appUserId": "u_123" }\`. Values match as stored, so a number only matches a number. Two partners carrying the same value: \`409 ambiguous_partner\`. Storing the partner id on your user and calling the \`{id}\` form is quicker still.
${signinLinkDescription}`,
    access: { kind: 'admin', scope: 'partners:signin' },
    body: signinLinks.signinLinkLookupSchema.openapi('PartnerSigninLinkLookupRequest'),
    responses: { 201: { description: 'Minted. Redirect to `url` now.', schema: S.PartnerSigninLink } },
    errors: {
      403: ['api_key_required', 'brand_pending_review'],
      404: ['partner_not_found'],
      409: ['ambiguous_partner', 'partner_revoked', 'pending_review', 'portal_access_disabled', 'partner_not_activated'],
      429: ['rate_limited'],
    },
  });

  r.operation({
    method: 'post',
    path: '/partners/:id/revoke',
    tag: 'Partners',
    operationId: 'revokePartner',
    summary: 'Suspend a partner',
    description:
      "Ends the partner's sessions and partner keys and stops future attribution to them. Existing links keep redirecting (clicks are flagged `revoked`); past commissions are untouched.\n\nEmails the partner a suspension notice unless `notify: false`. For a partner without portal access the default is the other way round: they are emailed only with `notify: true`.",
    access: { kind: 'admin', scope: 'partners:write' },
    body: partners.revokeSchema.openapi('RevokePartnerRequest'),
    responses: {
      200: {
        description: 'Revoked.',
        schema: z.object({ ok: z.literal(true), revokedAt: z.string().datetime(), notified: z.boolean(), notifyError: z.string().nullable() }),
      },
    },
    errors: { 404: ['not_found'], 409: ['already_revoked'] },
  });

  r.operation({
    method: 'post',
    path: '/partners/:id/reinstate',
    tag: 'Partners',
    operationId: 'reinstatePartner',
    summary: 'Undo a revoke',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Reinstated.', schema: S.Ok } },
    errors: { 404: ['not_found'], 409: ['not_revoked'] },
  });

  // One request body, two scopes: partner-wide and per-program.
  const commissionOverrideRequest = partners.overrideSchema.openapi('CommissionOverrideRequest');

  r.operation({
    method: 'get',
    path: '/partners/:id/commission-snapshot',
    tag: 'Partners',
    operationId: 'getPartnerCommissionOverride',
    summary: "Get a partner's commission override",
    access: { kind: 'partnerOrAdmin' },
    responses: { 200: { description: 'The override, or null.', schema: z.object({ snapshot: S.orNull(S.CommissionSnapshot) }) } },
  });

  r.operation({
    method: 'put',
    path: '/partners/:id/commission-snapshot',
    tag: 'Partners',
    operationId: 'setPartnerCommissionOverride',
    summary: "Set a partner's commission override",
    description:
      "Replaces the program's commission rule for this partner's future commissions on every program that has no program-scoped terms for them (see `setPartnerProgramCommission`). Omitting `commissionRules` clears any compound rules.\n\n**The override replaces the whole rule set; it doesn't merge.** A program that pays $25 on `approved` and $400 on `loan_funded`, overridden with only the `loan_funded` rule, pays this partner nothing on `approved`. To change one stage, send the program's full `commissionRule` array with that one rule edited.",
    access: { kind: 'admin' },
    body: commissionOverrideRequest,
    responses: { 200: { description: 'Saved.', schema: z.object({ snapshot: S.CommissionSnapshot }) } },
    errors: { 404: ['partner_not_found'] },
  });

  r.operation({
    method: 'delete',
    path: '/partners/:id/commission-snapshot',
    tag: 'Partners',
    operationId: 'clearPartnerCommissionOverride',
    summary: "Clear a partner's commission override",
    description: 'Clears the partner-wide terms only. Program-scoped terms stay.',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Cleared.', schema: S.Ok } },
    errors: { 404: ['partner_not_found'] },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/programs/:programId/commission',
    tag: 'Partners',
    operationId: 'getPartnerProgramCommission',
    summary: "Get a partner's commission terms on one program",
    access: { kind: 'partnerOrAdmin' },
    responses: { 200: { description: 'The program-scoped terms, or null.', schema: z.object({ snapshot: S.orNull(S.CommissionSnapshot) }) } },
  });

  r.operation({
    method: 'put',
    path: '/partners/:id/programs/:programId/commission',
    tag: 'Partners',
    operationId: 'setPartnerProgramCommission',
    summary: "Set a partner's commission terms on one program",
    description: `
Same body as \`setPartnerCommissionOverride\`, for one program. On that program these terms beat the partner-wide override and set the holdback too (omitted = the program's own). The partner doesn't need a grant on the program: terms can be agreed before access, and outlive a revoked grant.

**These terms replace the whole rule set; they don't merge.** The engine uses this row's \`commissionRules\` instead of the partner-wide override and the program's \`commissionRule\`, so any stage the row leaves out pays this partner nothing. For example, a program pays $25 on \`approved\` and $400 on \`loan_funded\`. Terms holding only \`{ "eventType": "loan_funded", "type": "fixed", "value": 500 }\` pay $500 on \`loan_funded\` and **$0 on \`approved\`**.

To raise one stage, start from the rules the partner earns on today, change that one rule, and send the whole array. \`GET /partners/{id}/programs\` returns each program's \`commissionRule\` and this partner's program-scoped \`commission\`; \`GET /partners/{id}/commission-snapshot\` returns the partner-wide override.

\`\`\`json
{ "commissionType": "fixed", "commissionValue": 25, "recurring": false,
  "commissionRules": [
    { "trigger": "every", "eventType": "approved",    "type": "fixed", "value": 25 },
    { "trigger": "every", "eventType": "loan_funded", "type": "fixed", "value": 500 }
  ] }
\`\`\`

The legacy \`commissionType\`/\`commissionValue\`/\`recurring\` columns are still required. When \`commissionRules\` is set the engine ignores them, so fill them from one of the rules.`,
    access: { kind: 'admin' },
    body: commissionOverrideRequest,
    responses: { 200: { description: 'Saved.', schema: z.object({ snapshot: S.CommissionSnapshot }) } },
    errors: { 404: ['partner_not_found', 'program_not_found'] },
  });

  r.operation({
    method: 'delete',
    path: '/partners/:id/programs/:programId/commission',
    tag: 'Partners',
    operationId: 'clearPartnerProgramCommission',
    summary: "Clear a partner's commission terms on one program",
    description: "Commissions on the program fall back to the partner-wide override, or the program's rule.",
    access: { kind: 'admin' },
    responses: { 200: { description: 'Cleared.', schema: S.Ok } },
    errors: { 404: ['partner_not_found'] },
  });

  // ---------------------------------------------------------------- Programs
  r.operation({
    method: 'get',
    path: '/programs',
    tag: 'Programs',
    operationId: 'listPrograms',
    summary: 'List programs',
    access: { kind: 'admin' },
    responses: { 200: { description: 'All programs, newest first.', schema: S.ProgramList } },
  });

  r.operation({
    method: 'get',
    path: '/programs/stats',
    tag: 'Programs',
    operationId: 'getProgramStats',
    summary: "Each program's results over a window",
    description: `
Clicks, partners, conversions, attributed revenue and commission by status for every program, over [\`since\`, \`until\`). The default window is the 30 days before \`until\`, which defaults to now.

- A click, conversion or commission counts toward the program it was made in. A bonus's commission counts toward the bonus's program; a bonus with no program counts toward none.
- \`partners\` counts the partners enrolled in the program now, plus any with clicks, conversions or commission in it during the window, such as a partner removed from the program after earning in it.
- Amounts are per currency, never converted or added together. Commission is by accrual date, in its status today.

\`since\` at or after \`until\` answers \`400 invalid_window\`.`,
    access: { kind: 'admin' },
    query: programs.programStatsQuerySchema.extend({
      since: utcDateTime().optional().openapi({ description: 'ISO-8601 start of the window (UTC, `Z`), inclusive. Default: 30 days before `until`.' }),
      until: utcDateTime().optional().openapi({ description: 'ISO-8601 end of the window (UTC, `Z`), exclusive. Default: now.' }),
    }),
    responses: { 200: { description: 'One row per program.', schema: S.ProgramStatsList } },
    errors: { 400: ['invalid_window'] },
  });

  r.operation({
    method: 'get',
    path: '/programs/products',
    tag: 'Programs',
    operationId: 'listSeenProducts',
    summary: 'Products on recent sales',
    description: `
The products and prices on the brand's recent sales, for limiting a commission rule to some of them (a sub-rule's \`products\`). Stripe sales list their invoice, subscription or Checkout line items; events and conversions sent to the API list the \`products\` they were sent with.`,
    access: { kind: 'admin' },
    responses: { 200: { description: 'Products and prices, newest first.', schema: S.SeenProductList } },
  });

  r.operation({
    method: 'get',
    path: '/me/programs',
    tag: 'Programs',
    operationId: 'listMyPrograms',
    summary: 'Programs the caller can create links for',
    description: "A partner sees its granted programs that are currently active. An admin sees every program. Commission terms aren't included.",
    access: { kind: 'handler', rule: 'admin key or a partner key. Scoped keys get `403 forbidden`.', partner: true },
    responses: { 200: { description: 'Programs.', schema: z.object({ programs: z.array(S.PartnerVisibleProgram) }) } },
  });

  r.operation({
    method: 'post',
    path: '/programs',
    tag: 'Programs',
    operationId: 'createProgram',
    summary: 'Create a program',
    description:
      "A program is one set of terms: commission rule, attribution window and model, destination URL.\n\n`shareOnNetwork` defaults to **true** when the tenant is on the OpenPartner Network, which lists the program on the public marketplace and makes `marketplaceDescription` required. Pass `shareOnNetwork: false` for a private program such as customer referral.\n\n`holdbackDays` above 0 means commissions are **approved automatically** that many days after they accrue (by the scheduled jobs), and then paid by the next payout run. 0 or omitted means every commission waits for `POST /commissions/{id}/approve`.\n\n`attributionWindowDays` decides which click wins a customer's first conversion of each event type. With `renewalsStayWithPartner` (default true), repeats of that event type, such as monthly `invoice_paid` renewals, keep the same partners and weights for as long as the customer pays, even when another partner's link is clicked later. Past the window, only sub-rules with `recurring: true` pay on them, up to `recurringMonths`.\n\n**Destination and the click id.** The router appends `?cref=<click id>` to `destinationUrl`. To put the id in a parameter of your own instead, write the `{click_id}` macro where it goes, exactly like that (`%7Bclick_id%7D` works too). It may go in the path, query or fragment, not the host. Any other brace text, such as `{{click_id}}`, `{ click_id }`, `{CLICK_ID}` or `{subid}`, is refused with `400`, because the router would send it through as text. A Stripe Payment Link (`buy.stripe.com`) reads the referral only from `client_reference_id`: without `?client_reference_id={click_id}` the program still saves, with a `warnings` entry.\n\n`grantToAllPartners: true` grants the new program to every current partner. On OpenPartner Cloud, once the platform requires it, that needs verified tracking (`403 tracking_not_verified`).",
    access: { kind: 'admin' },
    body: programs.createSchema.openapi('CreateProgramRequest'),
    responses: { 201: { description: 'Created. `warnings` flags a destination that will probably lose referrals.', schema: S.ProgramSaved } },
    errors: { 402: ['trial_expired'], 403: ['tracking_not_verified'] },
  });

  r.operation({
    method: 'patch',
    path: '/programs/:id',
    tag: 'Programs',
    operationId: 'updateProgram',
    summary: 'Update a program',
    description:
      'Changes apply to future commissions. Partners with a commission override keep it. Changing `attributionWindowDays` or `renewalsStayWithPartner` decides events attributed from then on; renewals of customers already won keep their partner whatever the new window.',
    access: { kind: 'admin' },
    body: programs.updateSchema.openapi('UpdateProgramRequest'),
    responses: { 200: { description: 'The updated program. `warnings` flags a destination that will probably lose referrals.', schema: S.ProgramSaved } },
    errors: { 404: ['not_found'] },
  });

  r.operation({
    method: 'delete',
    path: '/programs/:id',
    tag: 'Programs',
    operationId: 'deleteProgram',
    summary: 'Delete an unused program',
    description: `
For a program made by mistake, such as a duplicate. Only a program nothing uses can be deleted (\`deletable\` in \`GET /programs\`): no partner grant, link, click, coupon, conversion, partner commission terms, bonus, bounty or test click. Anything else answers \`409 program_in_use\`; end the program instead by setting \`endsAt\`.

A program listed on the OpenPartner Network has its listing taken down first. If the Network can't be reached, or is switched off for this brand, nothing is deleted and the answer is \`409 network_listing_not_removed\`.`,
    access: { kind: 'admin' },
    responses: { 200: { description: 'Deleted.', schema: S.Ok } },
    errors: { 404: ['not_found'], 409: ['program_in_use', 'network_listing_not_removed'] },
  });

  // ------------------------------------------------------ Program assignments
  r.operation({
    method: 'get',
    path: '/partners/:id/programs',
    tag: 'Program assignments',
    operationId: 'listPartnerPrograms',
    summary: "List programs with this partner's grant state",
    access: { kind: 'admin' },
    responses: { 200: { description: 'Every program, flagged granted or not.', schema: z.object({ programs: z.array(S.ProgramGrant) }) } },
    errors: { 404: ['partner_not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/partners/:id/programs',
    tag: 'Program assignments',
    operationId: 'grantPartnerPrograms',
    summary: 'Grant programs to a partner',
    description: 'Idempotent. Unknown program ids are skipped. Mints a coupon per newly granted program.',
    access: { kind: 'admin' },
    body: assignments.addSchema.openapi('GrantProgramsRequest'),
    responses: { 201: { description: 'The program ids granted.', schema: z.object({ added: z.array(z.string()) }) } },
    errors: { 403: ['brand_pending_review', 'tracking_not_verified'], 404: ['partner_not_found', 'no_valid_campaigns'] },
  });

  r.operation({
    method: 'delete',
    path: '/partners/:id/programs/:programId',
    tag: 'Program assignments',
    operationId: 'revokePartnerProgram',
    summary: 'Revoke a program grant',
    description: "Blocks new links on that program and retires the partner's coupons on it. Existing links keep redirecting.",
    access: { kind: 'admin' },
    responses: { 200: { description: 'Revoked.', schema: z.object({ ok: z.literal(true), retiredCoupons: z.array(z.string()) }) } },
    errors: { 404: ['grant_not_found'] },
  });

  // ------------------------------------------------------------------- Links
  r.operation({
    method: 'get',
    path: '/partners/:id/links',
    tag: 'Links',
    operationId: 'listPartnerLinks',
    summary: "List a partner's links",
    access: { kind: 'partnerOrAdmin', scope: 'links:read' },
    responses: { 200: { description: 'Newest first.', schema: z.object({ links: z.array(S.Link) }) } },
  });

  r.operation({
    method: 'post',
    path: '/partners/:id/links',
    tag: 'Links',
    operationId: 'createPartnerLink',
    summary: 'Create a share link',
    description:
      "`linkKey` is the short code in the share URL and is unique per tenant. A partner caller must hold a grant for the program; admin and scoped callers don't. `destinationUrl` overrides the program's destination only when the program allows deep links to that host.",
    access: { kind: 'partnerOrAdmin', scope: 'links:write' },
    body: links.createSchema.openapi('CreateLinkRequest'),
    responses: { 201: { description: 'Created. `warnings` flags a destination override that will probably lose referrals.', schema: S.LinkSaved } },
    errors: {
      400: ['destination_override_not_allowed'],
      403: ['campaign_not_granted'],
      404: ['partner_not_found', 'campaign_not_found'],
      409: ['linkKey_taken', 'campaign_not_active'],
    },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/links/:linkId/results',
    tag: 'Links',
    operationId: 'getLinkResults',
    summary: "One link's clicks and the conversions credited to them",
    description:
      "Clicks on the link in the click window, and the events credited through them up to `conversionUntil` (default: `clickUntil` plus the program's attribution window). Leads and sales count distinct events; revenue is each sale's value times the link's share of its credit, per currency, with refunds reported separately. `linkId` may be the link's id or its `linkKey`. The OpenPartner Network reads it for booking reports.",
    access: { kind: 'partnerOrAdmin', scope: 'partners:read' },
    query: links.linkResultsQuerySchema,
    responses: { 200: { description: 'Results.', schema: S.LinkResults } },
    errors: { 400: ['invalid_query'], 404: ['partner_not_found', 'link_not_found'] },
  });

  // ------------------------------------------------------------- Attribution
  r.operation({
    method: 'post',
    path: '/attribution/identify',
    tag: 'Attribution',
    operationId: 'identify',
    summary: 'Stitch a click to a user',
    description: `
Links the click id (\`cref\`) a visitor arrived with to your user id. The browser SDK calls this on signup and login; your backend can call it instead if it receives the \`cref\`.

Repeat calls for the same pair are no-ops. Events already recorded for the user that have not attributed yet are attributed when the stitch lands (\`backfilledAttributions\`); an event that already attributed keeps its credit, and refunds and other corrective events are never attributed. Calling it on login too stitches a user who clicked on another device.

Unauthenticated by design. It accepts any origin (CORS) and is limited to 120 requests per minute per client IP. Use the same \`userId\` you later send to \`POST /attribution/events\`.`,
    access: { kind: 'public' },
    body: identify.schema.openapi('IdentifyRequest'),
    responses: { 200: { description: 'Stitched (or already stitched).', schema: S.IdentifyResult } },
    errors: { 404: ['click_not_found'], 429: ['rate_limited'] },
  });

  r.operation({
    method: 'post',
    path: '/attribution/landing',
    tag: 'Attribution',
    operationId: 'reportLanding',
    summary: 'Report that a click arrived on your site',
    description: `
The browser SDK calls this once per click, when it first captures the click id from the landing URL. Admin → Tracking health compares landings with clicks, so clicks lost between the partner link and your page show up: a redirect that dropped \`?cref=\`, a page without the script, a consent banner holding it back.

Only the first call for a click records anything (\`firstLanding\`). The page's hostname is taken from the browser's \`Origin\` header (or \`Referer\`), never its path or query. A click id this program doesn't have is a \`404\` and is counted on Tracking health, since it usually means the script's API URL names another program.

Unauthenticated by design, like identify: any origin (CORS), 120 requests per minute per client IP. Turn it off in the SDK with \`reportLanding: false\` (script tag: \`data-landing="off"\`).`,
    access: { kind: 'public' },
    body: identify.landingSchema.openapi('LandingRequest'),
    responses: { 200: { description: 'Recorded (or already recorded).', schema: S.LandingResult } },
    errors: { 404: ['click_not_found'], 429: ['rate_limited'] },
  });

  r.operation({
    method: 'get',
    path: '/consent-region',
    tag: 'Attribution',
    operationId: 'getConsentRegion',
    summary: 'The consent rule for this visitor',
    description: `
The browser SDK calls this on page load in \`consent: 'regional'\` mode (script tag: \`data-consent="pending" data-consent-region="on"\`), before it reads or writes anything. Where the answer is \`opt_in\`, or when the call fails or takes longer than 1.5 seconds, the SDK waits for \`setConsent('granted')\` as in \`'pending'\` mode. Where it's \`opt_out\`, the SDK starts tracking unless \`setConsent('denied')\` came first, or the browser sends a Global Privacy Control or Do Not Track signal (unless the SDK was told to ignore those: \`privacySignals: 'ignore'\`, script tag \`data-gpc="ignore"\`).

The country comes from the client IP address. Nothing is stored, and the response isn't cacheable. Unauthenticated: any origin (CORS), no credentials, 300 requests per minute per client IP.`,
    access: { kind: 'public' },
    responses: { 200: { description: 'The rule.', schema: S.ConsentRegion } },
    errors: { 429: ['rate_limited'] },
  });

  r.operation({
    method: 'post',
    path: '/attribution/events',
    tag: 'Attribution',
    operationId: 'recordEvent',
    summary: 'Record a conversion event',
    description: `
Server-to-server conversion ingest. The event is attributed to the partner whose click the user was stitched to (within the program's window and model) and commissions accrue.

**Renewals.** Send each renewal as its own event with the same \`userId\` and \`type\` (one \`invoice_paid\` per payment). Once the customer has an attributed event of that type, each later one keeps that event's partners and weights, however old the click, while the program has \`renewalsStayWithPartner\` on (the default).

**Event types.** Any string is accepted. Two have built-in meaning:
- \`signup\` is the funnel's *signups* stage, as are \`trial_started\`, \`subscription_created\` and \`invoice_paid\` (\`signup\` and \`trial_started\` are *leads* in the timeseries).
- \`invoice_paid\` is the funnel's *paid* stage, and on OpenPartner Cloud it is billable GMV, as is \`subscription_created\`. Report payments as \`invoice_paid\`. Other types with a value still accrue commission but are not counted as GMV.

\`value\` is a JSON number in major units (\`49.99\`), not a string. Omit it for an event with no value; \`null\` is refused. \`currency\` is an ISO 4217 code in any case, stored upper case (\`inr\` is \`INR\`). Without one the event is stored in the brand's default currency (Settings → Program; USD unless changed), so send it whenever the brand takes more than one currency.

**Idempotency.** Always send \`externalEventId\`: your system's stable id for this one event (invoice id, order id, deal id + stage). A retry with the same key returns \`200\` with \`replayed: true\` and the original result, writing nothing. Reusing a key for a different userId, type, value or currency returns \`409 external_event_id_conflict\`. Keys are per tenant, up to 120 characters, and shared with \`POST /coupons/redeem\`.

**Refunds.** Report them to \`POST /attribution/refunds\`. A \`refund\` or \`chargeback\` event sent here is recorded but never attributed (\`attribution.status\` \`corrective\`) and reverses nothing.

**Don't report a payment twice.** If your Stripe account also sends webhooks to this deployment (\`/webhooks/stripe\`, single-tenant self-host), those payments are already recorded: invoices keyed by the Stripe event id, one-time Checkout payments by the Checkout Session id. Reporting the same payment here under your own invoice id records it a second time. Checkout Session ids are reserved for the webhook there: one (\`cs_live_…\`, \`cs_test_…\`) as the key returns \`409 recorded_from_stripe\`.

**Stripe connected (OpenPartner Cloud).** Once your Stripe account is connected through the OpenPartner Stripe App, Stripe invoices and Checkout payments are recorded from Stripe itself, keyed by the invoice or Checkout Session id. An \`externalEventId\` that is one of those ids (\`in_…\`, \`cs_live_…\`, \`cs_test_…\`) returns \`409 recorded_from_stripe\`: Stripe's record of the payment wins.`,
    access: { kind: 'admin', scope: 'events:write' },
    body: events.schema.openapi('RecordEventRequest'),
    responses: { 200: { description: 'Recorded (or replayed).', schema: S.EventResult } },
    errors: { 409: ['external_event_id_conflict', 'recorded_from_stripe'] },
  });

  r.operation({
    method: 'post',
    path: '/attribution/conversions',
    tag: 'Attribution',
    operationId: 'recordConversion',
    summary: 'Record a conversion against a click',
    description: `
For senders that hold a click id but never saw an identify: a lender reporting a funded loan, a CRM, an affiliate network. The click id reaches them through the destination URL's \`{click_id}\` macro, or the \`cref\` the router appends. One call stitches the click to a user and records the event, in one transaction.

Send \`userId\` when you have your own id for the user: attribution then follows the program's model across every click that user is stitched to, as on \`POST /attribution/events\`. Without it the click's own synthetic user is used, and this click alone is credited. Events recorded for the user before this stitch are not backfilled; \`POST /attribution/identify\` does that.

\`value\` and \`currency\` work as on \`POST /attribution/events\`: without a currency the event is stored in the brand's default currency.

**Scope.** Conversions are scoped to the tenant, not to a program. The click id already says which program the click came through, so there's no \`programId\` to send, and a click from any program in this tenant is accepted. A click id this tenant doesn't have is \`404 click_not_found\`. Keys with \`events:write\` (and the postback token) work across every program in the tenant, so a sender holding one can report against any of its clicks.

**Idempotency.** \`externalEventId\` is required. A retry with the same key returns \`200\` with \`replayed: true\` and the original result, even if the click has been flagged since. Keys are unique across the **whole tenant**: one namespace shared by \`POST /attribution/events\`, \`GET /postback\` (\`txn_id\`), \`POST /coupons/redeem\` and the Stripe webhook. Reusing a key for a different click, userId, type, value or currency returns \`409 external_event_id_conflict\`, and that conversion is not recorded. With your Stripe account connected, a Stripe invoice or Checkout Session id as the key returns \`409 recorded_from_stripe\`, as on \`POST /attribution/events\`, and so does a Checkout Session id on a single-tenant self-host whose Stripe webhook points at \`/webhooks/stripe\`. So:
- **One key per stage.** A loan reported as \`approved\` and later \`loan_funded\` needs two keys, e.g. \`loan-881:approved\` and \`loan-881:funded\`.
- **Prefix keys per sender.** Two suppliers' order ids can collide: \`acme:loan-881:funded\`, \`zenlend:loan-881:funded\`.

**Outcome.** Every \`200\` carries \`outcome\` (and sometimes \`reason\`), which says what the conversion came to: \`attributed\`, \`no_matching_rule\` (credited, but no commission rule takes this \`type\`, which usually means a typo'd stage name) or \`not_attributed\` (e.g. \`outside_window\`). The conversion is recorded in every case, so don't retry on these. Fix the cause and send the next conversion.

A click flagged by velocity limits or a revoked partner earns nothing: \`422 click_flagged\`.

**Test clicks.** The click id of a test sent from Admin → Tracking health → Send a test click answers \`200\` \`{ "ok": true, "test": true }\`: the test is marked linked to a customer, and nothing is recorded.`,
    access: { kind: 'admin', scope: 'events:write' },
    body: conversions.conversionSchema.openapi('RecordConversionRequest'),
    responses: {
      200: { description: 'Recorded (or replayed), or a test click linked.', schema: z.union([S.ConversionResult, S.ConversionTestResult]) },
    },
    errors: { 404: ['click_not_found'], 409: ['external_event_id_conflict', 'recorded_from_stripe'], 422: ['click_flagged'] },
  });

  r.operation({
    method: 'get',
    path: '/postback',
    tag: 'Attribution',
    operationId: 'conversionPostback',
    summary: 'Record a conversion from a postback URL',
    description: `
\`POST /attribution/conversions\` for senders that can only fire a URL: affiliate networks, many lenders, tracking pixels. Same result: the click is stitched to a user and the event recorded, in one transaction.

\`\`\`
GET /postback?click_id={click_id}&type=sale&amount=49.00&currency=USD&txn_id={transaction_id}&token=opcp_…
\`\`\`

**The token is in the URL.** Proxies, browser history and the sender's own logs keep query strings, so treat a postback URL as leaked from the day you hand it out, and use \`POST /attribution/conversions\` with a Bearer key whenever the sender can set a header. The postback token is built for this: it records conversions and nothing else, is never accepted as a Bearer key (and an API key is never accepted as \`token\`), can be pinned to the sender's IPs (\`ipAllowlist\`), and rotating it on the Integrations page stops the old URL at once. OpenPartner's own request log redacts it. Always use \`https://\`.

**One token per tenant.** The token records conversions for every program in the tenant, so any sender holding it can report against any click. When several suppliers or networks send postbacks, pin the token to their addresses with \`ipAllowlist\` (\`PATCH /conversion-postback\`), and rotate it when one leaves.

**Idempotency.** \`txn_id\` is the \`externalEventId\`: a network re-firing the postback records once. Keys are unique across the whole tenant, in one namespace with \`POST /attribution/conversions\`, \`POST /attribution/events\`, \`POST /coupons/redeem\` and the Stripe webhook. Reusing one for a different conversion is \`409 external_event_id_conflict\`, and that conversion is not recorded. Send a different \`txn_id\` for each stage (\`loan-881:approved\`, \`loan-881:funded\`), prefixed per sender.

**Responses are plain text**, not JSON. A \`200\` is \`ok\` followed by what the conversion came to:

| Body | Meaning |
| --- | --- |
| \`ok attributed\` | A partner was credited and earned commission. |
| \`ok attributed no_commission\` | Credited, but nothing accrued: the program has ended, a \`first\` rule already paid, a cap was reached, the amount was zero, or it's a renewal past the attribution window, which only \`recurring\` rules pay. |
| \`ok no_matching_rule\` | Credited, but no commission rule takes this \`type\`. Usually a typo'd stage name. Admin → Integrations lists these types. |
| \`ok not_attributed outside_window\` | No partner credited: the click is older than the program's attribution window. |
| \`ok not_attributed no_click\` | No partner credited: the partner was revoked. |
| \`ok not_attributed\` | A replay of a conversion that wasn't attributed the first time. |

All of these are \`200\` because the conversion is recorded: a retry would only replay it. Match on the \`ok\` prefix to tell success from an error. Errors are the bare code (\`invalid_parameters\` is followed by the offending names, e.g. \`invalid_parameters: click_id, txn_id\`). Every response is \`Cache-Control: no-store\`. \`HEAD\` answers \`405\` and records nothing, so a link checker can't create a conversion.

The token is checked before anything else, so a caller without one learns nothing about the parameters or clicks. Mint it under **Admin → Integrations** (or \`POST /conversion-postback/token\`).`,
    access: { kind: 'postbackToken' },
    // Read by the handler without a zod schema of this shape (it has
    // aliases and treats '' as an unfilled network macro).
    query: z.object({
      token: z.string().openapi({ description: 'The conversion postback token, `opcp_…`. Required.' }),
      click_id: z.string().max(64).openapi({ description: 'The click id, from the destination URL\'s `{click_id}` macro. Alias: `cref`. Required.' }),
      type: z.string().max(255).openapi({ description: 'Event type, e.g. `sale`, `loan_funded`. Required.' }),
      txn_id: z.string().max(120).openapi({ description: 'The sender\'s transaction id: the idempotency key (`externalEventId`). Alias: `transaction_id`. Required.' }),
      amount: z.string().optional().openapi({ description: 'Decimal value, e.g. `49.00`. Alias: `value`. Empty (an unfilled macro) means no amount.' }),
      currency: z.string().length(3).optional().openapi({ description: 'ISO 4217 code.' }),
      user_id: z.string().max(255).optional().openapi({ description: 'Your own id for the user, as on `POST /attribution/conversions`.' }),
      pixel: z.enum(['1']).optional().openapi({ description: '`1` answers a 1×1 transparent GIF instead of `ok`, for senders that fire the postback as an image.' }),
    }),
    textErrors: true,
    responses: {
      200: {
        description:
          'Recorded (or replayed): `ok` and the outcome, or a 1×1 GIF with `pixel=1`. A test click from Admin → Tracking health is linked and nothing is recorded: `ok test_click`.',
        content: {
          'text/plain': {
            schema: z.enum([...conversions.POSTBACK_BODIES, conversions.TEST_POSTBACK_BODY]).openapi({ example: 'ok attributed' }),
          },
          'image/gif': { schema: z.string().openapi({ format: 'binary' }) },
        },
      },
    },
    errors: {
      400: ['repeated_parameter', 'invalid_parameters'],
      401: ['missing_token', 'invalid_token'],
      403: ['ip_not_allowed'],
      404: ['click_not_found'],
      409: ['external_event_id_conflict'],
      422: ['click_flagged'],
    },
  });

  r.operation({
    method: 'get',
    path: '/conversion-postback',
    tag: 'Attribution',
    operationId: 'getConversionPostbackToken',
    summary: 'Get the conversion postback token',
    description:
      "The live postback token's prefix, IP allowlist and last use, or `null` when postbacks are off. The token itself is never shown again after it's minted.",
    access: { kind: 'admin' },
    responses: { 200: { description: 'The live token, or null.', schema: z.object({ token: S.orNull(S.PostbackToken) }) } },
  });

  r.operation({
    method: 'post',
    path: '/conversion-postback/token',
    tag: 'Attribution',
    operationId: 'rotateConversionPostbackToken',
    summary: 'Mint or rotate the conversion postback token',
    description: `
Mints the token \`GET /postback\` authenticates with, and returns it **once** as \`plaintext\`. A tenant has one live token: minting again revokes the old one immediately, so every URL carrying it stops working. Do that when a sender leaves, or when a URL may have leaked.

The token covers every program in the tenant, so a sender holding it can report against any click. \`ipAllowlist\` limits where it's accepted from: IP addresses or CIDR ranges, matched against the client address the API sees through one trusted proxy hop. Omitted, the previous token's allowlist carries over.`,
    access: { kind: 'admin' },
    body: z
      .object({
        ipAllowlist: z.array(z.string().max(64)).max(MAX_IP_ALLOWLIST).optional().openapi({ example: ['203.0.113.0/24'] }),
      })
      .openapi('RotatePostbackTokenRequest'),
    responses: {
      201: {
        description: 'Minted. `plaintext` is shown only here.',
        schema: z.object({ plaintext: z.string().openapi({ example: 'opcp_…' }), token: S.PostbackToken }),
      },
    },
  });

  r.operation({
    method: 'patch',
    path: '/conversion-postback',
    tag: 'Attribution',
    operationId: 'updateConversionPostbackAllowlist',
    summary: "Set the postback token's IP allowlist",
    description:
      'Replaces the allowlist on the live token without rotating it, so URLs already handed out keep working. `[]` accepts any address.',
    access: { kind: 'admin' },
    body: z
      .object({ ipAllowlist: z.array(z.string().max(64)).max(MAX_IP_ALLOWLIST).openapi({ example: ['203.0.113.0/24', '198.51.100.7'] }) })
      .openapi('UpdatePostbackAllowlistRequest'),
    responses: { 200: { description: 'Updated.', schema: z.object({ token: S.PostbackToken }) } },
    errors: { 404: ['no_postback_token'] },
  });

  r.operation({
    method: 'delete',
    path: '/conversion-postback/token',
    tag: 'Attribution',
    operationId: 'revokeConversionPostbackToken',
    summary: 'Turn postbacks off',
    description: 'Revokes the live token without minting another. `GET /postback` then answers `401 invalid_token`.',
    access: { kind: 'admin' },
    responses: {
      200: {
        description: '`revoked` is false when there was no live token.',
        schema: z.object({ ok: z.literal(true), revoked: z.boolean() }),
      },
    },
  });

  r.operation({
    method: 'get',
    path: '/attribution/unmatched-event-types',
    tag: 'Attribution',
    operationId: 'listUnmatchedEventTypes',
    summary: 'Event types that matched no commission rule',
    description: `
Event types from the last 30 days that were credited to a partner but that no commission rule on the partner's terms takes, so the partner earned nothing. A sender reporting \`funded\` when the program pays on \`loan_funded\` shows up here. Admin → Integrations shows the same list as a warning.

Checked against the rules as they are now: adding a rule for the type, or fixing the sender, clears the entry for later events. OpenPartner's own types (\`signup\`, \`trial_started\`, \`subscription_created\`, \`invoice_paid\`, \`refund\`, \`dispute_created\`, \`invoice_payment_failed\`) are left out, because a program that pays only on payments is meant to pay nothing on signups. Newest first.`,
    access: { kind: 'admin' },
    responses: { 200: { description: 'Newest first; empty when every type matched a rule.', schema: S.UnmatchedEventTypes } },
  });

  r.operation({
    method: 'post',
    path: '/attribution/refunds',
    tag: 'Attribution',
    operationId: 'recordRefund',
    summary: 'Report a refund or chargeback',
    description: `
Reports that a conversion was refunded, in full or in part, or charged back. Reference the conversion by the \`externalEventId\` you sent with it (\`conversionExternalEventId\`, preferred) or by the \`eventId\` OpenPartner returned (\`conversionEventId\`): exactly one. Conversions recorded from Stripe, by the self-host Stripe webhook or, on OpenPartner Cloud, the OpenPartner Stripe App, can be referenced too, but their Stripe refunds are already handled there; don't report those twice.

The refund is recorded as a corrective event (type \`refund\` or \`chargeback\`, a negative \`value\`) that is never attributed, and the conversion's commissions follow it. Each commission ends up worth its original amount times the share of the conversion the customer kept:
- **Not yet paid** (\`accrued\`, \`approved\`): reversed, firing \`commission.reversed\` (reason \`refund\` or \`chargeback\`) and the partner's postback. On a partial refund a replacement commission for the kept amount follows (\`commission.accrued\` with \`replacesCommissionId\`), keeping the original's status and accrual date, so its holdback doesn't restart.
- **Already paid**: it stays paid. A negative adjustment records the refunded revenue the partner holds (\`clawback_recorded\`). OpenPartner deducts it from the partner's next manual or self-hosted Stripe Connect payout; a partner who owes more than they are due is not paid until enough accrues. Funded Stripe Connect payouts on hosted OpenPartner don't deduct it: recover those with the partner.
- **In a payout right now**: left alone (\`held_in_transfer\`). Retry the same request once the payout settles.

\`amount\` is in major units and defaults to everything not yet refunded. Partial refunds add up: two refunds of 30 and 20 on a 100 conversion leave each commission at 50%. A conversion with no \`value\` can only be refunded in full. A \`chargeback\` reverses commissions like a refund, so report it once it is final, not when a dispute opens.

**Idempotency.** \`externalEventId\` is required: your id for this refund (refund id, credit note id). A retry with the same key returns \`200\` with \`replayed: true\`, records nothing new, and re-applies the refund, which also finishes any commission that was held in transfer. Reusing a key for a different conversion, kind or amount returns \`409 external_event_id_conflict\`. Keys share one namespace with \`POST /attribution/events\`.`,
    access: { kind: 'admin', scope: 'events:write' },
    body: refunds.refundSchema.openapi('RecordRefundRequest'),
    responses: { 200: { description: 'Recorded (or replayed).', schema: S.RefundResult } },
    errors: {
      404: ['conversion_not_found'],
      409: ['external_event_id_conflict'],
      422: ['not_a_conversion', 'currency_mismatch', 'partial_refund_needs_value', 'refund_exceeds_remaining', 'nothing_to_refund'],
    },
  });

  r.operation({
    method: 'post',
    path: '/clicks',
    tag: 'Attribution',
    operationId: 'ingestClick',
    summary: 'Ingest a click recorded elsewhere',
    description:
      "For callers that run their own redirect (the OpenPartner Network's creator domains use it). Partner and program are derived from `linkKey`, never trusted from the caller. Idempotent on `id`. Most integrations don't need this: the click router records clicks itself.",
    access: { kind: 'admin', scope: 'clicks:write' },
    body: clicks.ingestSchema.openapi('IngestClickRequest'),
    responses: {
      201: { description: 'Recorded.', schema: S.ClickIngestResult },
      200: { description: 'Already recorded (`replayed: true`).', schema: S.ClickIngestResult },
    },
    errors: { 404: ['link_not_found'] },
  });

  // ----------------------------------------------------------------- Coupons
  r.operation({
    method: 'get',
    path: '/partners/:id/coupons',
    tag: 'Coupons',
    operationId: 'listPartnerCoupons',
    summary: "List a partner's coupon codes",
    description: 'Includes deactivated codes, with 90-day redemption counts and revenue.',
    access: { kind: 'partnerOrAdmin' },
    responses: { 200: { description: 'Oldest first.', schema: z.object({ coupons: z.array(S.CouponWithStats) }) } },
  });

  r.operation({
    method: 'post',
    path: '/partners/:id/coupons',
    tag: 'Coupons',
    operationId: 'createPartnerCoupon',
    summary: 'Mint a coupon code',
    description:
      'Admins can mint any code. Partners and `partners:write` keys can mint only on programs with `partnersMayCustomizeCode`, up to 5 active and 10 per day per program, and never a code that already exists in Stripe. `code` defaults to a generated one.',
    access: {
      kind: 'handler',
      rule: "admin key; the partner's own key when the program has `partnersMayCustomizeCode` and the partner holds a grant; or a scoped key with `partners:write` when the program has `partnersMayCustomizeCode`.",
      scopes: ['partners:write'],
      partner: true,
    },
    body: coupons.createSchema.openapi('CreateCouponRequest'),
    responses: { 201: { description: 'Minted.', schema: S.Coupon } },
    errors: {
      402: ['trial_expired'],
      403: ['partner_customization_disabled', 'campaign_not_granted'],
      404: ['partner_not_found', 'program_not_found'],
      409: ['verification_required', 'active_codes_cap_reached', 'code_taken', 'campaign_not_active'],
      429: ['daily_code_limit_reached'],
      503: ['code_check_unavailable'],
    },
  });

  r.operation({
    method: 'delete',
    path: '/partners/:id/coupons/:couponId',
    tag: 'Coupons',
    operationId: 'deactivatePartnerCoupon',
    summary: 'Deactivate a coupon code',
    description: 'Idempotent. Users the code already stitched keep attributing; new redemptions of it stop.',
    access: {
      kind: 'handler',
      rule: 'same as minting: admin key, or the partner / a `partners:write` key when the program has `partnersMayCustomizeCode`.',
      scopes: ['partners:write'],
      partner: true,
    },
    responses: { 200: { description: 'The deactivated coupon.', schema: S.Coupon } },
    errors: { 403: ['partner_customization_disabled', 'campaign_not_granted'], 404: ['coupon_not_found', 'program_not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/coupons/redeem',
    tag: 'Coupons',
    operationId: 'redeemCoupon',
    summary: 'Record a coupon redemption',
    description:
      "Call from your checkout when a customer uses a partner code. Records the conversion and stitches the user to the partner, so their later events attribute too. `externalEventId` is required and works as on `POST /attribution/events` (same namespace), as do `value` and `currency`: without a currency the redemption is stored in the brand's default currency. With your Stripe account connected, codes entered at Stripe Checkout are redeemed from Stripe, and a Stripe invoice or Checkout Session id as the key returns `409 recorded_from_stripe`. The same goes for a Checkout Session id on a single-tenant self-host whose Stripe webhook points at `/webhooks/stripe`: the webhook records a one-time Checkout's payment under it, and redeems a code entered at Stripe Checkout itself. Redeem a code your own app took under your own order id, when the customer applies it and before they pay: a redemption made after the payment isn't credited with it.",
    access: { kind: 'admin', scope: 'events:write' },
    body: coupons.redeemSchema.openapi('RedeemCouponRequest'),
    responses: {
      201: { description: 'Recorded.', schema: S.CouponRedeemResult },
      200: { description: 'Replayed (`replayed: true`).', schema: S.CouponRedeemResult },
    },
    errors: { 404: ['coupon_not_found'], 409: ['external_event_id_conflict', 'recorded_from_stripe'] },
  });

  // ------------------------------------------------------------- Commissions
  const commissionListDescription =
    'Newest accrual first, keyset-paginated: pass `nextCursor` back as `cursor`. Lifecycle: `accrued` → `approved` → `paid`, or `reversed`.';
  r.operation({
    method: 'get',
    path: '/partners/:id/commissions',
    tag: 'Commissions',
    operationId: 'listPartnerCommissions',
    summary: "List a partner's commissions",
    description: commissionListDescription,
    access: { kind: 'partnerOrAdmin', scope: 'commissions:read' },
    query: commissions.listQuerySchema,
    responses: { 200: { description: 'One page.', schema: S.CommissionPage } },
    errors: { 400: ['invalid_cursor'] },
  });

  r.operation({
    method: 'get',
    path: '/commissions',
    tag: 'Commissions',
    operationId: 'listCommissions',
    summary: 'List all commissions',
    description: commissionListDescription,
    access: { kind: 'admin', scope: 'commissions:read' },
    query: commissions.listQuerySchema,
    responses: { 200: { description: 'One page.', schema: S.CommissionPage } },
    errors: { 400: ['invalid_cursor'] },
  });

  r.operation({
    method: 'post',
    path: '/commissions/:id/approve',
    tag: 'Commissions',
    operationId: 'approveCommission',
    summary: 'Approve an accrued commission',
    description:
      "Refused while the holdback is running. Fires `commission.approved`. With a holdback above 0 the scheduled jobs approve matured commissions on their own; with none, this is the only way they're approved.\n\nA recruiter's share of this commission (two-tier, `sourceCommissionId`) is approved with it and returned in `recruiterCommissions`. A recruiter commission itself can't be approved before the commission it is a share of (`409 source_not_approved`).",
    access: { kind: 'admin' },
    responses: {
      200: {
        description: 'Approved.',
        schema: z.object({ commission: S.Commission, recruiterCommissions: z.array(S.Commission).optional() }),
      },
    },
    errors: { 404: ['not_found'], 409: ['holdback_active', 'not_approvable', 'source_not_approved'] },
  });

  r.operation({
    method: 'post',
    path: '/commissions/:id/reverse',
    tag: 'Commissions',
    operationId: 'reverseCommission',
    summary: 'Reverse an accrued or approved commission',
    description:
      "Fires `commission.reversed` with `reason: \"manual\"`.\n\nA recruiter's share of it (two-tier, `sourceCommissionId`) goes with it, in `recruiterCommissions`: an accrued or approved one is `reversed`; a paid one stays paid and gets a refund clawback for what the recruiter holds, netted off their next manual or direct payout (`clawbacks`); one a payout is moving right now is left as it is (`heldInTransfer`).\n\nTo finish a held share, call this again on the same (already reversed) commission once the payout settles: it answers `200` with what it did to the share (a clawback, if it was paid), and `409 not_reversible` once there is nothing left to do.",
    access: { kind: 'admin' },
    responses: {
      200: {
        description: 'Reversed.',
        schema: z.object({
          commission: S.Commission,
          recruiterCommissions: z
            .object({
              reversed: z.array(S.Commission),
              clawbacks: z.array(z.object({ commissionId: z.string(), partnerId: z.string(), amount: S.Decimal, currency: z.string() })),
              heldInTransfer: z.array(z.string()),
            })
            .optional(),
        }),
      },
    },
    errors: { 409: ['commission_in_transfer', 'not_reversible'] },
  });

  // ----------------------------------------------------------------- Bonuses
  r.operation({
    method: 'post',
    path: '/bonuses',
    tag: 'Bonuses',
    operationId: 'awardBonus',
    summary: 'Pay a partner a bonus',
    description: `
A reward that isn't tied to a sale: a launch bonus, a contest prize, a thank-you. It is written as a bonus and one commission (\`source: "bonus"\` in commission lists, \`bonusId\` set, no \`attributionId\`), so it is approved, paid and reversed like any commission, but it never counts as a sale, a lead or toward a tier.

- \`amount\` is in major units with at most two decimals (\`400 invalid_amount\` otherwise).
- Approved at once and paid in the next payout run. \`hold: true\` holds it for the program's holdback first (\`programId\`), or the partner's own.
- \`externalRef\` makes a retry safe: the same value returns the original (\`200\`, \`replayed: true\`). The same \`externalRef\` with a different partner, program, amount or currency is \`409 external_ref_conflict\`.
- Fires \`bonus.awarded\`, then \`bonus.approved\` unless held. Never \`commission.*\`.
- On OpenPartner Cloud's commission-floor fee terms a bonus is billed at the commission rate, like a fixed commission with no sale amount.

Called with the brand's OpenPartner Network federation key, the bonus is recorded as \`source: "network"\`; every other caller pays \`manual\` bonuses. On OpenPartner Cloud the brand needs an active plan (\`402 plan_required\`) and an approved account (\`403 brand_pending_review\`).`,
    access: { kind: 'admin', scope: 'bonuses:write' },
    body: bonuses.createBonusSchema.openapi('AwardBonusRequest'),
    responses: {
      201: { description: 'Awarded.', schema: S.BonusAwarded },
      200: { description: 'Replayed (`replayed: true`).', schema: S.BonusAwarded },
    },
    errors: {
      400: ['invalid_amount'],
      402: ['plan_required'],
      403: ['brand_pending_review'],
      404: ['partner_not_found', 'program_not_found'],
      409: ['partner_revoked', 'external_ref_conflict'],
    },
  });

  r.operation({
    method: 'get',
    path: '/bonuses',
    tag: 'Bonuses',
    operationId: 'listBonuses',
    summary: 'List bonuses',
    description: 'Newest first, keyset-paginated: pass `nextCursor` back as `cursor`. Each carries its commission\'s id and status.',
    access: { kind: 'admin', scope: ['commissions:read', 'bonuses:write'] },
    query: bonuses.listBonusesQuerySchema,
    responses: { 200: { description: 'One page.', schema: S.BonusPage } },
    errors: { 400: ['invalid_cursor'] },
  });

  r.operation({
    method: 'get',
    path: '/bonuses/:id',
    tag: 'Bonuses',
    operationId: 'getBonus',
    summary: 'Get a bonus',
    access: { kind: 'admin', scope: ['commissions:read', 'bonuses:write'] },
    responses: { 200: { description: 'The bonus.', schema: z.object({ bonus: S.BonusListItem }) } },
    errors: { 404: ['not_found'] },
  });

  // ----------------------------------------------------------------- Payouts
  r.operation({
    method: 'post',
    path: '/payouts/run',
    tag: 'Payouts',
    operationId: 'runPayouts',
    summary: 'Run a payout batch now',
    description:
      "Groups approved commissions per partner and currency. Stripe Connect partners are transferred. Everyone else (every headless partner) gets a `manual` payout: the Payout is `pending` and its commissions are marked `paid` right away, before any money moves. You send the money yourself, then `POST /payouts/{id}/confirm`. Totals under the payout threshold carry over. The scheduled jobs run this on the tenant's payout cadence (weekly by default; set it to Manual to run it only yourself).",
    access: { kind: 'admin' },
    responses: { 200: { description: 'What happened to each payout.', schema: S.PayoutRunResult } },
  });

  r.operation({
    method: 'get',
    path: '/payouts',
    tag: 'Payouts',
    operationId: 'listPayouts',
    summary: 'List all payouts',
    description:
      "Every partner's payouts with the partner's name, newest first, keyset-paginated: pass `nextCursor` back as `cursor` (`limit`, default 50, at most 200). Filter with `status`. A `manual` payout stays `pending` until you confirm you sent it.",
    access: { kind: 'admin', scope: 'payouts:read' },
    query: payouts.listPayoutsQuerySchema,
    responses: { 200: { description: 'One page.', schema: S.PayoutPage } },
    errors: { 400: ['invalid_cursor'] },
  });

  r.operation({
    method: 'get',
    path: '/payouts/holds',
    tag: 'Payouts',
    operationId: 'listPayoutHolds',
    summary: 'List partners whose payouts are on hold',
    description:
      "OpenPartner Cloud only. Partners with approved commissions who are on a compliance hold: their declared country isn't served, or their sanctions screening has a possible match that's waiting for review, a confirmed match, or no answer yet. Payouts through Stripe (`effect: \"held\"`) aren't made; the commissions stay approved and are paid on the first run after the hold lifts. A partner you pay yourself (`effect: \"warning\"`) still gets a `manual` payout, so check before you send it. OpenPartner reviews every match; you don't need to do anything.",
    access: { kind: 'admin' },
    responses: { 200: { description: 'Held partners.', schema: S.PayoutHolds } },
  });

  r.operation({
    method: 'post',
    path: '/payouts/:id/confirm',
    tag: 'Payouts',
    operationId: 'confirmManualPayout',
    summary: 'Mark a manual payout as sent',
    description: `Only a \`pending\` manual payout. On OpenPartner Cloud a payout on a do-not-pay hold (the partner or their payout account in a country OpenPartner doesn’t serve, or a confirmed sanctions-list match) is refused with \`409 not_confirmable\` and a \`reason\`.

The body is optional. For a payout you sent one at a time (a bank transfer, UPI, a cheque), \`reference\` records what identifies the payment: the bank's UTR, the UPI transaction ID, the cheque number. Up to 100 characters on one line, trimmed. It is kept on the payout as \`metadata.externalReference\` and printed on its statement as the \`Payment reference\` (\`GET /payouts/{id}/statement\`), unless the payout is in a PayPal or Wise file, whose own reference is printed instead. It can't be added or changed after the payout is confirmed.`,
    access: { kind: 'admin' },
    body: payouts.confirmPayoutSchema.openapi('ConfirmManualPayoutRequest'),
    optionalBody: true,
    responses: { 200: { description: 'Confirmed.', schema: z.object({ payout: S.Payout }) } },
    errors: { 404: ['payout_not_found'], 409: ['not_confirmable'] },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/payouts',
    tag: 'Payouts',
    operationId: 'listPartnerPayouts',
    summary: "List a partner's payouts",
    description:
      'The 200 most recent, newest first. A payout PayPal can’t send in its own currency (INR) that Pay with PayPal sent in USD carries `sent`: the USD amount and the ECB rate and date it was converted at. Its `amount` and `currency` stay its own.',
    access: { kind: 'partnerOrAdmin', scope: 'payouts:read' },
    responses: { 200: { description: 'Payouts.', schema: z.object({ payouts: z.array(S.PayoutWithSent) }) } },
  });

  r.operation({
    method: 'get',
    path: '/payouts/:id/statement',
    tag: 'Payouts',
    operationId: 'getPayoutStatement',
    summary: "Get a payout's statement",
    description: `Remittance advice for one payout: who paid whom, how, and for what. A printable HTML page by default (print it, or save it as a PDF from the browser's print dialog); \`?format=json\` returns the same data.

It lists the payout's commissions (date, program, the event it was earned on, amount), its bonuses, and the refund clawbacks deducted from it, with totals per currency and the amount paid. It names your business (the legal name and address from \`POST /config/payout-statements\`, else the program name; on OpenPartner Cloud, the GSTIN on your billing profile), the partner, and where the payout went, **masked**: a full account number, email or UPI ID is never shown. A pending or failed payout says so.

It is built from the payout's records each time, so it always agrees with them. It is not a tax invoice.`,
    access: {
      kind: 'handler',
      rule: "an admin key, a key holding `payouts:read`, or a partner (session or key) for one of their own payouts. Another partner's payout answers `404 payout_not_found`, like one that doesn't exist.",
      scopes: ['payouts:read'],
      partner: true,
    },
    query: payouts.statementQuerySchema,
    responses: {
      200: {
        description: 'The statement.',
        content: {
          'text/html': { schema: z.string() },
          'application/json': { schema: z.object({ statement: S.PayoutStatement }) },
        },
      },
    },
    errors: { 400: ['invalid_query'], 404: ['payout_not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/payouts/confirm',
    tag: 'Payouts',
    operationId: 'confirmManualPayouts',
    summary: 'Mark many manual payouts as sent',
    description:
      'Each id is confirmed as `POST /payouts/{id}/confirm` would, or reported in `notConfirmable` (with a `reason` for a do-not-pay hold); one that can’t be confirmed doesn’t stop the rest. Up to 5,000 ids. To confirm a PayPal or Wise file, use `POST /payouts/exports/{exportId}/confirm`, which confirms exactly the payouts in it. This takes no payment references: to record one for a payout you sent one at a time, confirm it with `POST /payouts/{id}/confirm`. No webhooks: `payout.created` and `commission.paid` fired when the run made the payouts.',
    access: { kind: 'admin' },
    body: payouts.bulkConfirmSchema,
    responses: { 200: { description: 'What was confirmed, and what wasn’t.', schema: S.BulkConfirmResult } },
  });

  r.operation({
    method: 'get',
    path: '/payouts/runs',
    tag: 'Payouts',
    operationId: 'listManualPayoutRuns',
    summary: 'List payout runs with manual payouts to send',
    description: 'Runs that still have `pending` manual payouts, newest first, a page at a time (`limit`, default 50, at most 200; `nextCursor`).',
    access: { kind: 'admin' },
    query: payouts.manualRunsQuerySchema,
    responses: { 200: { description: 'One page of runs.', schema: S.ManualPayoutRuns } },
    errors: { 400: ['invalid_cursor'] },
  });

  r.operation({
    method: 'get',
    path: '/payouts/runs/:runId',
    tag: 'Payouts',
    operationId: 'getManualPayoutRun',
    summary: 'Summarise a run’s manual payouts to send',
    description:
      "What a new PayPal or Wise file would take (`ready`), the files already made that still hold payouts to confirm (`exports`), and why the rest are in no file (`excluded`). List the payouts themselves with `GET /payouts/runs/{runId}/payouts`. See docs/manual-payout-files.md.",
    access: { kind: 'admin' },
    responses: { 200: { description: 'The run.', schema: S.ManualPayoutRun } },
    errors: { 404: ['run_not_found'] },
  });

  r.operation({
    method: 'get',
    path: '/payouts/runs/:runId/payouts',
    tag: 'Payouts',
    operationId: 'listManualPayoutRunPayouts',
    summary: 'List a run’s manual payouts to send',
    description:
      'Pending manual payouts in id order, a page at a time (`limit`, default 100, at most 500; `nextCursor`): each one’s file, or why it’s in none, with compliance warnings and masked payout details. Confirmed payouts leave the list.',
    access: { kind: 'admin' },
    query: payouts.manualRunPayoutsQuerySchema,
    responses: { 200: { description: 'One page of payouts.', schema: S.ManualRunPayoutPage } },
    errors: { 400: ['invalid_cursor'], 404: ['run_not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/payouts/runs/:runId/exports',
    tag: 'Payouts',
    operationId: 'createManualPayoutFile',
    summary: 'Make a batch file for your PayPal or Wise account',
    description: `The next file of a run for one provider and currency: the first payouts no file holds yet that belong in it, in id order, up to what one upload takes. The money goes from you to the partner; it never passes through OpenPartner.

The file's payouts are fixed here: each is stamped with the \`exportId\`, held out of every other file, and confirmed together with \`POST /payouts/exports/{exportId}/confirm\` once your batch has gone out. If you never upload it, \`POST /payouts/exports/{exportId}/discard\` releases them.

- **\`paypal\`**: PayPal Payouts (Send Money → Make a Mass Payment). No header row; ten columns: recipient, amount, currency, Customer ID (the payout id), note, \`PAYPAL\`, three empty Venmo columns, purpose \`SERVICES\`. \`currency\` is the payout currency. EUR and BRL amounts use a decimal comma; HUF, JPY and TWD are whole units. Up to 5,000 rows.
- **\`wise\`**: Wise batch payments, "Send to bank accounts". A header row; \`currency\` is the source currency you pay in, and each row's \`targetCurrency\` is the partner's account currency. Up to 1,000 rows.`,
    access: { kind: 'admin' },
    body: payouts.createManualExportSchema,
    responses: { 201: { description: 'The file and the payouts it holds.', schema: S.ManualExportFile } },
    errors: { 404: ['nothing_to_export'] },
  });

  r.operation({
    method: 'get',
    path: '/payouts/exports/:exportId.csv',
    tag: 'Payouts',
    operationId: 'downloadManualPayoutFile',
    summary: 'Download a batch file again',
    description:
      'The payouts the file still holds that aren’t confirmed, with the partners’ current details. A payout whose partner has since switched to details that don’t fit the file, or that is now on a do-not-pay hold, is left out (`changedCount` and `doNotPayCount` on `GET /payouts/runs/{runId}`). If you uploaded the first copy, don’t upload this one: confirm the file instead.',
    access: { kind: 'admin' },
    responses: {
      200: { description: 'The file (UTF-8 CSV).', content: { 'text/csv': { schema: z.string() } } },
    },
    errors: { 404: ['file_not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/payouts/exports/:exportId/confirm',
    tag: 'Payouts',
    operationId: 'confirmManualPayoutFile',
    summary: 'Mark a batch file’s payouts as sent',
    description:
      'Confirms exactly the payouts the file holds that aren’t confirmed yet, whatever a fresh look at the run would put in a file now. A payout now on a do-not-pay hold is refused and reported.',
    access: { kind: 'admin' },
    responses: { 200: { description: 'What was confirmed, and what wasn’t.', schema: S.BulkConfirmResult } },
    errors: { 404: ['export_not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/payouts/exports/:exportId/discard',
    tag: 'Payouts',
    operationId: 'discardManualPayoutFile',
    summary: 'Discard a batch file you never uploaded',
    description: 'Releases the file’s payouts that aren’t confirmed, so a new file can take them. Only for a file that never went out: once you’ve uploaded it, confirm it instead.',
    access: { kind: 'admin' },
    responses: {
      200: { description: 'Released.', schema: z.object({ released: z.number().int().openapi({ description: 'Payouts released.' }) }) },
    },
    errors: { 404: ['export_not_found'] },
  });

  // ------------------------------------------------------- Pay with Stripe
  const brandStripeResponse = { 200: { description: 'The connection as it now stands.', schema: S.BrandStripeStatus } };
  const brandStripeIntro = 'OpenPartner Cloud only (`404 not_offered` elsewhere, and while the feature is not switched on for the platform).';

  r.operation({
    method: 'get',
    path: '/config/brand-stripe',
    tag: 'Payouts',
    operationId: 'getBrandStripe',
    summary: 'Your Stripe account for payouts',
    description: `Whether Pay with Stripe is available, the Stripe account connected for paying partners, the permissions its key needs and the partner countries it can pay. The key is never returned. ${brandStripeIntro}`,
    access: { kind: 'admin' },
    responses: brandStripeResponse,
  });

  r.operation({
    method: 'put',
    path: '/config/brand-stripe',
    tag: 'Payouts',
    operationId: 'connectBrandStripe',
    summary: 'Connect your Stripe account for payouts',
    description: `Saves a Stripe **restricted** key for your own Stripe account, after Stripe has accepted it. Partners then onboard as connected accounts of your Stripe account, and a Stripe payout is a transfer from your Stripe balance to theirs: the money never passes through OpenPartner. The key is sealed at rest, never returned, never logged and never exported.

The key needs the permissions in \`permissions\`. A full secret key (\`sk_…\`) is refused, and so is a test-mode key in production. Nothing is sent until you confirm money is held back (\`POST /config/brand-stripe/confirm-balance\`).

Saving again replaces the key. A key for a different Stripe account is refused while payouts from the current one are unfinished (\`409 different_account\`), and a Stripe account can back one brand only (\`409 account_in_use\`). Refused while hosted payout funding is set up or has money in motion (\`409 funding_active\`). ${brandStripeIntro}`,
    access: { kind: 'admin' },
    body: brandStripe.connectBrandStripeSchema,
    responses: brandStripeResponse,
    errors: {
      404: ['not_offered'],
      409: ['busy', 'different_account', 'funding_active', 'account_in_use'],
      422: ['full_key_refused', 'not_a_restricted_key', 'test_key_refused', 'invalid_key', 'missing_permission', 'platform_account_refused'],
      502: ['stripe_unreachable'],
    },
  });

  r.operation({
    method: 'post',
    path: '/config/brand-stripe/confirm-balance',
    tag: 'Payouts',
    operationId: 'confirmBrandStripeBalance',
    summary: 'Confirm you hold money back in Stripe',
    description:
      'Stripe pays your balance out to your bank every day by default, which leaves nothing to pay partners from. Switch to manual payouts or set a minimum balance in Stripe, then confirm here. Stripe payouts start after this.',
    access: { kind: 'admin' },
    responses: brandStripeResponse,
    errors: { 404: ['not_connected'] },
  });

  r.operation({
    method: 'put',
    path: '/config/brand-stripe/cap',
    tag: 'Payouts',
    operationId: 'setBrandStripeCap',
    summary: 'Set a monthly cap on Stripe payouts',
    description:
      'The most OpenPartner sends partners from your Stripe account in one calendar month (UTC), in the account’s default currency. A payout that would pass it is not sent: its commissions stay approved, the run reports it in `heldForCap`, and your admins are emailed once that month. Payouts in other currencies are not capped. `null` removes the cap.',
    access: { kind: 'admin' },
    body: brandStripe.brandStripeCapSchema,
    responses: brandStripeResponse,
    errors: { 404: ['not_connected'], 422: ['invalid_cap'] },
  });

  r.operation({
    method: 'get',
    path: '/config/brand-stripe/balance',
    tag: 'Payouts',
    operationId: 'getBrandStripeBalance',
    summary: 'Your Stripe balance against planned payouts',
    description: 'Per currency: what is available in your Stripe balance now, and what payouts already planned from it will take. In Stripe’s integer form (cents for USD).',
    access: { kind: 'admin' },
    responses: {
      200: {
        description: 'Balances.',
        schema: z.object({
          balance: z.array(z.object({ currency: z.string(), availableMinor: z.number().int(), committedMinor: z.number().int() })),
        }),
      },
    },
    errors: { 404: ['not_connected'], 502: ['stripe_unreachable'] },
  });

  r.operation({
    method: 'delete',
    path: '/config/brand-stripe',
    tag: 'Payouts',
    operationId: 'disconnectBrandStripe',
    summary: 'Disconnect your Stripe account',
    description:
      'Deletes the saved key and removes OpenPartner’s webhook endpoints from your account. The account id and dates are kept so past payouts stay readable. Refused while payouts from the account are unfinished or under review (`409 open_payouts`): after this OpenPartner can no longer see them.',
    access: { kind: 'admin' },
    responses: brandStripeResponse,
    errors: { 404: ['not_connected'], 409: ['busy', 'open_payouts'] },
  });

  // ---------------------------------------------- Pay with Stripe: sandbox
  const sandboxResponse = { 200: { description: 'The sandbox as it now stands.', schema: S.BrandStripeSandboxStatus } };
  const sandboxIntro =
    'The sandbox uses a test-mode key and test money. It never creates a payout, and nothing sent in it counts towards a fee or your monthly cap.';

  r.operation({
    method: 'get',
    path: '/config/brand-stripe/sandbox',
    tag: 'Payouts',
    operationId: 'getBrandStripeSandbox',
    summary: 'Your Stripe sandbox for payouts',
    description: `The test key connected for trying Pay with Stripe, and how far the test has got: webhook endpoints, the test partner account, the test transfer and whether Stripe delivered its event. ${sandboxIntro}`,
    access: { kind: 'admin' },
    responses: sandboxResponse,
  });

  r.operation({
    method: 'put',
    path: '/config/brand-stripe/sandbox',
    tag: 'Payouts',
    operationId: 'connectBrandStripeSandbox',
    summary: 'Connect a Stripe test key',
    description: `Saves a Stripe **test-mode restricted** key (\`rk_test_…\`), after Stripe has accepted it with the same permissions a live key needs. A live key is refused here (\`422 live_key_refused\`). The key is sealed at rest and never returned. ${sandboxIntro} ${brandStripeIntro}`,
    access: { kind: 'admin' },
    body: brandStripeSandbox.connectBrandStripeSandboxSchema,
    responses: sandboxResponse,
    errors: {
      404: ['not_offered'],
      422: ['full_key_refused', 'live_key_refused', 'not_a_restricted_key', 'invalid_key', 'missing_permission'],
      502: ['stripe_unreachable'],
    },
  });

  r.operation({
    method: 'post',
    path: '/config/brand-stripe/sandbox/test-account',
    tag: 'Payouts',
    operationId: 'startBrandStripeSandboxAccount',
    summary: 'Set up the test partner account',
    description:
      'Creates one test connected account under your Stripe test account, the same kind a partner gets, and returns Stripe’s onboarding link for it. Stripe accepts its test values there. Calling again returns a fresh link for the same account.',
    access: { kind: 'admin' },
    body: brandStripeSandbox.brandStripeSandboxAccountSchema,
    responses: {
      200: { description: 'Stripe’s onboarding link.', schema: z.object({ url: z.string(), expiresAt: z.number().int() }) },
    },
    errors: { 404: ['not_connected'], 422: ['invalid_key', 'stripe_refused'], 502: ['stripe_unreachable'] },
  });

  r.operation({
    method: 'post',
    path: '/config/brand-stripe/sandbox/test-transfer',
    tag: 'Payouts',
    operationId: 'sendBrandStripeSandboxTransfer',
    summary: 'Send a test transfer',
    description:
      'Sends one test transfer of 1 unit of your account’s default currency from your Stripe test balance to the test partner account. The amount and the destination are fixed. If Stripe refuses it (no test funds, or the test account is not ready), the answer is still `200` and `testTransfer.error` says why. `transferEventAt` is set once Stripe delivers the transfer’s event.',
    access: { kind: 'admin' },
    responses: sandboxResponse,
    errors: { 404: ['not_connected'], 409: ['no_test_account'], 422: ['invalid_key'], 502: ['stripe_unreachable'] },
  });

  r.operation({
    method: 'delete',
    path: '/config/brand-stripe/sandbox',
    tag: 'Payouts',
    operationId: 'disconnectBrandStripeSandbox',
    summary: 'Disconnect the Stripe test key',
    description: 'Deletes the test key, removes OpenPartner’s webhook endpoints from your test account and deletes the test partner account where Stripe allows it.',
    access: { kind: 'admin' },
    responses: sandboxResponse,
    errors: { 404: ['not_connected'] },
  });

  // ------------------------------------------------------- Pay with PayPal
  const paypalEnvironment = { environment: paypal.paypalEnvironmentParam };
  const connectionResponse = z.object({ connection: S.PaypalConnection });
  const batchResponse = z.object({ batch: S.PaypalBatch });

  r.operation({
    method: 'get',
    path: '/config/paypal',
    tag: 'Payouts',
    operationId: 'listPaypalConnections',
    summary: 'Your connected PayPal apps',
    description: 'The PayPal REST apps Pay with PayPal sends with, live and/or sandbox, and which one is active. The secret is never returned. See docs/paypal-payouts.md.',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Connections.', schema: z.object({ connections: z.array(S.PaypalConnection) }) } },
  });

  r.operation({
    method: 'post',
    path: '/config/paypal',
    tag: 'Payouts',
    operationId: 'connectPaypal',
    summary: 'Connect your PayPal app',
    description: `Saves your PayPal REST app's client id and secret for one environment, after a token call proves them. The secret is sealed at rest, never returned, never logged and never exported. Pay with PayPal then calls PayPal's Payouts API as your app: money goes from your PayPal balance to your partners and never passes through OpenPartner.

The first environment you connect becomes the one Pay with PayPal uses; switch with \`POST /config/paypal/{environment}/activate\`. Connecting again replaces that environment's credentials. A different app's are refused (\`409 open_batches\`) while batches sent with the current ones are in flight; a new secret for the same app takes them over.

OpenPartner also registers a webhook on the app for the Payouts events, when the deployment has a public https address.`,
    access: { kind: 'admin' },
    body: paypal.connectPaypalSchema,
    responses: { 201: { description: 'Connected.', schema: connectionResponse } },
    errors: { 409: ['open_batches'], 422: ['credentials_refused'], 502: ['paypal_unreachable'] },
  });

  r.operation({
    method: 'post',
    path: '/config/paypal/:environment/verify',
    tag: 'Payouts',
    operationId: 'verifyPaypalConnection',
    summary: 'Check your PayPal credentials again',
    description: 'A fresh token call with the saved credentials. Also refreshes whether PayPal has enabled Payouts on the app (`payoutsEnabled`).',
    access: { kind: 'admin' },
    params: paypalEnvironment,
    responses: { 200: { description: 'Verified.', schema: connectionResponse } },
    errors: { 404: ['not_connected'], 422: ['credentials_refused', 'credentials_unreadable'], 502: ['paypal_unreachable'] },
  });

  r.operation({
    method: 'post',
    path: '/config/paypal/:environment/activate',
    tag: 'Payouts',
    operationId: 'activatePaypalEnvironment',
    summary: 'Choose live or sandbox for Pay with PayPal',
    description: 'Pay with PayPal sends with this environment from now on. Batches already sent keep the app they were sent with.',
    access: { kind: 'admin' },
    params: paypalEnvironment,
    responses: { 200: { description: 'Active.', schema: connectionResponse } },
    errors: { 404: ['not_connected'] },
  });

  r.operation({
    method: 'delete',
    path: '/config/paypal/:environment',
    tag: 'Payouts',
    operationId: 'disconnectPaypal',
    summary: 'Disconnect a PayPal app',
    description:
      'Removes OpenPartner’s webhook from the app and wipes the saved secret and token. Refused while batches sent with it are in flight (`409 open_batches`): their status can only be read with it. Never makes the other environment active.',
    access: { kind: 'admin' },
    params: paypalEnvironment,
    responses: { 204: { description: 'Disconnected.' } },
    errors: { 404: ['not_connected'], 409: ['open_batches'] },
  });

  // ------------------------------------------ PayPal payments as conversions
  const paymentAppResponse = z.object({ app: S.PaypalPaymentApp });

  r.operation({
    method: 'get',
    path: '/config/paypal-payments',
    tag: 'Attribution',
    operationId: 'listPaypalPaymentApps',
    summary: 'Your PayPal apps and which report payments',
    description:
      'Every connected PayPal app, Pay with PayPal’s and checkout apps, and whether each reports the payments it takes as conversions. See docs/paypal-payments.md.',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Apps.', schema: z.object({ apps: z.array(S.PaypalPaymentApp) }) } },
  });

  r.operation({
    method: 'post',
    path: '/config/paypal/:environment/payments',
    tag: 'Attribution',
    operationId: 'setPaypalPaymentTracking',
    summary: 'Record the payments Pay with PayPal’s app takes',
    description: `With \`tracking: true\`, a payment your checkout takes through this app is recorded as a conversion when its order's \`purchase_units[].custom_id\` (or a subscription's \`custom_id\`) carries the visitor's partner click (\`openpartner.getReferral()\`): an \`invoice_paid\` Event for each capture and subscription payment, \`subscription_created\` when a subscription is approved, refunds through the same path as \`POST /attribution/refunds\`, a payment PayPal reverses (a card chargeback, for example) as a \`chargeback\`, and disputes recorded without reversing anything until one is resolved for the buyer with you debited: then the refunds PayPal lists on it are recorded, each once. OpenPartner adds the payment events to the app's webhook, and reads the app's recent payments every hour for any the webhook missed.

Payments from before tracking was turned on are never recorded. A sandbox app's payments are recorded the same way (their Events say \`paypalEnvironment: sandbox\`) and never billed. A payment carrying a test click (\`POST /admin/tracking-health/test-click\`) links the test instead.`,
    access: { kind: 'admin' },
    params: paypalEnvironment,
    body: paypal.paypalPaymentTrackingSchema,
    responses: { 200: { description: 'The app.', schema: paymentAppResponse } },
    errors: { 404: ['not_connected'], 409: ['already_tracked'], 422: ['credentials_refused', 'credentials_unreadable'], 502: ['paypal_unreachable'] },
  });

  r.operation({
    method: 'post',
    path: '/config/paypal-payments',
    tag: 'Attribution',
    operationId: 'connectPaypalCheckoutApp',
    summary: 'Connect the PayPal app your checkout runs on',
    description: `For a checkout that runs on another PayPal app than the one Pay with PayPal sends with: saves that app's client id and secret for one environment, after a token call proves them, sealed and never returned, logged or exported like Pay with PayPal's. The app only reports payments (as \`POST /config/paypal/{environment}/payments\` describes) and never sends any. PayPal sends a webhook only to the app a payment went through, which is why the checkout's own app is needed.

Pay with PayPal's own app is refused (\`409 same_app_as_payouts\`): turn tracking on for it instead. Connecting again replaces that environment's checkout app.`,
    access: { kind: 'admin' },
    body: paypal.connectPaypalSchema,
    responses: { 201: { description: 'Connected and tracking.', schema: paymentAppResponse } },
    errors: { 409: ['same_app_as_payouts'], 422: ['credentials_refused'], 502: ['paypal_unreachable'] },
  });

  r.operation({
    method: 'delete',
    path: '/config/paypal-payments/:environment',
    tag: 'Attribution',
    operationId: 'disconnectPaypalCheckoutApp',
    summary: 'Disconnect a checkout app',
    description: 'Removes OpenPartner’s webhook from the app and wipes its saved secret and token. Conversions it recorded stay.',
    access: { kind: 'admin' },
    params: paypalEnvironment,
    responses: { 204: { description: 'Disconnected.' } },
    errors: { 404: ['not_connected'] },
  });

  r.operation({
    method: 'post',
    path: '/payouts/runs/:runId/paypal-batches',
    tag: 'Payouts',
    operationId: 'sendRunWithPaypal',
    summary: 'Pay a run’s PayPal partners through your PayPal app',
    description: `Sends the next PayPal Payouts batch of a run, in one currency, with your active PayPal app: the same payouts a PayPal file would take (partners whose payout details are a PayPal email, a currency PayPal sends, under PayPal's per-payment limit, nothing on a do-not-pay hold), up to 5,000. The money goes from your PayPal balance to the partners; it never passes through OpenPartner.

The payouts are stamped with the batch id (\`exportId\`, \`via: "api"\`) before anything is sent, so they are in no other file or batch. The batch id is also PayPal's \`sender_batch_id\` and \`PayPal-Request-Id\`: a re-send after a timeout or crash reaches the same batch, and PayPal never pays one twice.

PayPal pays asynchronously. Follow the batch with \`GET /payouts/paypal-batches/{batchId}\`: paid items confirm their payouts; failed, returned or refunded ones go back to pending (and your admins are emailed); unclaimed ones wait for the partner to claim them.

**INR.** PayPal can't send INR (it isn't a PayPal API currency): an INR payout is \`currency_not_supported\` unless you turn on \`POST /config/paypal-payouts\` \`{"sendUnsupportedAs": "USD"}\`. Then quote first (\`POST /payouts/runs/{runId}/paypal-batches/quote\`) and send with \`{"currency": "INR", "sendAs": "USD", "quoteId": "…"}\` within 15 minutes: the batch sends exactly the quoted payouts at exactly the quoted ECB rate. A quote that expired is \`409 quote_expired\`; one whose payouts changed since (another batch took one, a partner changed their PayPal email, PayPal gave one back) or whose PayPal app is no longer the active one is \`409 quote_changed\`; quote again. The payouts stay in INR; each one's stamp records what was sent (\`conversion\`).

With your **sandbox** app active, the batch is a rehearsal: PayPal's sandbox moves test money, so no payout is marked paid, and once PayPal settles every item the payouts go back to pending (\`rehearsal\` on the batch says what happened).`,
    access: { kind: 'admin' },
    body: paypal.sendWithPaypalSchema,
    responses: { 201: { description: 'The batch, as it stands after the first send.', schema: batchResponse } },
    errors: {
      400: ['invalid_quote'],
      404: ['nothing_to_send'],
      409: ['paypal_not_connected', 'conversion_not_enabled', 'quote_expired', 'quote_changed'],
      422: ['currency_not_supported', 'conversion_not_needed'],
    },
  });

  r.operation({
    method: 'post',
    path: '/payouts/runs/:runId/paypal-batches/quote',
    tag: 'Payouts',
    operationId: 'quotePaypalConversion',
    summary: 'Quote sending INR balances through PayPal in USD',
    description: `For balances PayPal can't send in their own currency (INR), with \`POST /config/paypal-payouts\` \`{"sendUnsupportedAs": "USD"}\` on. Quotes the next batch the send would make: the European Central Bank reference rate (crossed through EUR, published once a business day), its date, each payout's USD amount (its INR amount × rate, rounded half up to the cent on its own), the INR and USD totals, and a signed \`quoteId\` valid for 15 minutes.

Send with \`POST /payouts/runs/{runId}/paypal-batches\` \`{"currency": "INR", "sendAs": "USD", "quoteId": "…"}\`. Nothing is held: the send checks the payouts are still exactly these. A payout over PayPal's per-payment limit in USD, or under a cent, is listed in \`leftOut\` instead; when that's every payout, the \`404 nothing_to_send\` carries the \`leftOut\` list.

The rate is the ECB mid-market reference rate; you send that USD amount from your PayPal balance. PayPal then converts it to INR for the partner's Indian bank at PayPal's own rate, which is between the partner and PayPal. If the ECB rates can't be read, nothing is quoted (\`503 fx_unavailable\`): no rate is ever guessed.`,
    access: { kind: 'admin' },
    body: paypal.quotePaypalConversionSchema,
    responses: { 200: { description: 'The quote.', schema: z.object({ quote: S.PaypalConversionQuote }) } },
    errors: {
      404: ['nothing_to_send'],
      409: ['paypal_not_connected', 'conversion_not_enabled'],
      422: ['currency_not_supported', 'conversion_not_needed'],
      503: ['fx_unavailable'],
    },
  });

  r.operation({
    method: 'get',
    path: '/config/paypal-payouts',
    tag: 'Payouts',
    operationId: 'getPaypalPayoutSettings',
    summary: 'Your Pay with PayPal settings',
    description: 'Whether balances PayPal can’t send in their own currency (INR) are sent in USD instead. Off by default. Exported with your settings (the `paypal_payouts` Config key).',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Settings.', schema: S.PaypalPayoutSettings } },
  });

  r.operation({
    method: 'post',
    path: '/config/paypal-payouts',
    tag: 'Payouts',
    operationId: 'updatePaypalPayoutSettings',
    summary: 'Change your Pay with PayPal settings',
    description:
      '`{"sendUnsupportedAs": "USD"}`: INR payouts to partners with a PayPal email become ready for Pay with PayPal, sent in USD at an ECB rate you are quoted and see before each batch. `null` turns it off; batches already sent are unaffected. Omitted fields keep their value.',
    access: { kind: 'admin' },
    body: paypal.paypalPayoutSettingsSchema,
    responses: { 200: { description: 'Saved.', schema: S.PaypalPayoutSettings } },
  });

  r.operation({
    method: 'get',
    path: '/payouts/runs/:runId/paypal-batches',
    tag: 'Payouts',
    operationId: 'listRunPaypalBatches',
    summary: 'List a run’s PayPal Payouts batches',
    description: 'Newest first, up to 50.',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Batches.', schema: z.object({ batches: z.array(S.PaypalBatch) }) } },
  });

  r.operation({
    method: 'get',
    path: '/payouts/paypal-batches/:batchId',
    tag: 'Payouts',
    operationId: 'getPaypalBatch',
    summary: 'Get a PayPal Payouts batch',
    description: 'Where the batch stands, as of the last read from PayPal (`lastSyncedAt`).',
    access: { kind: 'admin' },
    responses: { 200: { description: 'The batch.', schema: batchResponse } },
    errors: { 404: ['batch_not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/payouts/paypal-batches/:batchId/sync',
    tag: 'Payouts',
    operationId: 'syncPaypalBatch',
    summary: 'Check a PayPal Payouts batch now',
    description: 'Reads the batch from PayPal now instead of at the next poll, and applies what it says. A batch whose send had no answer yet is re-sent (it reaches the same batch).',
    access: { kind: 'admin' },
    responses: { 200: { description: 'The batch.', schema: batchResponse } },
    errors: { 404: ['batch_not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/payouts/paypal-batches/:batchId/resolve',
    tag: 'Payouts',
    operationId: 'resolvePaypalBatch',
    summary: 'Settle a PayPal batch OpenPartner can’t',
    description: `For a batch in \`reconcile_required\` (OpenPartner can't tell whether it went out), after you've looked in your PayPal account:

- \`{"action": "link", "payoutBatchId": "…"}\`: PayPal shows the batch. It is read back and adopted only if its sender_batch_id is this batch's id.
- \`{"action": "retry"}\`: send the same request again. Only within 29 days of the first send, while PayPal still refuses a duplicate.
- \`{"action": "release"}\`: no such batch went out. The payouts go back to pending. Also abandons a batch still in \`intent\`, and a **sandbox** batch in any open state (it moves test money only).`,
    access: { kind: 'admin' },
    body: paypal.resolvePaypalBatchSchema,
    responses: { 200: { description: 'The batch.', schema: batchResponse } },
    errors: { 404: ['batch_not_found'], 409: ['not_resolvable', 'not_retryable', 'not_connected'], 422: ['batch_not_ours'], 502: ['paypal_unreachable'] },
  });

  r.operation({
    method: 'post',
    path: '/payouts/:id/paypal-cancel',
    tag: 'Payouts',
    operationId: 'cancelUnclaimedPaypalPayout',
    summary: 'Cancel an unclaimed PayPal payout',
    description:
      'PayPal returns an unclaimed payment after 30 days. This cancels it now: PayPal returns the money to your balance and the payout goes back to pending. If the partner has just claimed it, nothing is cancelled and the payout follows what PayPal says.',
    access: { kind: 'admin' },
    responses: {
      200: {
        description: 'What PayPal said.',
        schema: z.object({ ok: z.literal(true), released: z.boolean(), status: z.string().openapi({ description: 'The item’s transaction_status now.' }) }),
      },
    },
    errors: { 404: ['payout_not_found'], 409: ['not_unclaimed', 'not_connected'], 502: ['paypal_unreachable'] },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/payout-profile',
    tag: 'Payouts',
    operationId: 'getPartnerPayoutProfile',
    summary: "Get a partner's payout details",
    description:
      "Where the partner wants manual payouts sent, in full, how they are paid today (`paidVia`), and the brand's payout rail (`rail`). Sensitive: show it only to the partner and the people who pay them.",
    access: { kind: 'partnerOrAdmin', scope: ['payout_profiles:read', 'payout_profiles:write'] },
    responses: { 200: { description: 'The payout details, or null.', schema: S.PartnerPayoutProfile } },
    errors: { 404: ['partner_not_found'] },
  });

  r.operation({
    method: 'put',
    path: '/partners/:id/payout-profile',
    tag: 'Payouts',
    operationId: 'setPartnerPayoutProfile',
    summary: "Set a partner's payout details",
    description:
      "Replaces the partner's payout details, for the manual rail's batch files. Stored encrypted. The partner is emailed a masked notice of every change (unless they have no portal access), so a change they didn't make doesn't go unnoticed.",
    access: { kind: 'partnerOrAdmin', scope: 'payout_profiles:write' },
    body: S.PayoutDetails,
    responses: { 200: { description: 'Saved.', schema: S.PartnerPayoutProfile } },
    errors: { 404: ['partner_not_found'] },
  });

  r.operation({
    method: 'delete',
    path: '/partners/:id/payout-profile',
    tag: 'Payouts',
    operationId: 'deletePartnerPayoutProfile',
    summary: "Remove a partner's payout details",
    access: { kind: 'partnerOrAdmin', scope: 'payout_profiles:write' },
    responses: { 204: { description: 'Removed.' } },
    errors: { 404: ['partner_not_found', 'payout_profile_not_found'] },
  });

  // ------------------------------------------------------- Partner reporting
  r.operation({
    method: 'get',
    path: '/partners/:id/dashboard',
    tag: 'Partner reporting',
    operationId: 'getPartnerDashboard',
    summary: 'Headline stats for a partner',
    description:
      'Clicks, attributed events and revenue, and commission totals by status, since `since`. Amounts in different currencies are never added together: `attributedRevenue` and `commissionByStatus` are in `currency` (the brand\'s default currency), and the `…ByCurrency` fields hold every currency.',
    access: { kind: 'partnerOrAdmin', scope: 'partners:read' },
    query: sinceQuery.extend({
      includeLinks: z.enum(['true', '1', 'false', '0']).optional().openapi({ description: 'Add a per-link breakdown.' }),
    }),
    responses: { 200: { description: 'Stats.', schema: S.PartnerDashboard } },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/timeseries',
    tag: 'Partner reporting',
    operationId: 'getPartnerTimeseries',
    summary: 'Daily or weekly series for charts',
    description:
      "Dense buckets (zero-filled). Defaults to the last 30 days, bucketed by day, or by week past 90 days. Event counts are per attribution: an event credited through two of this partner's clicks (a multi-touch model) counts twice. `leads` counts `signup` and `trial_started`; `sales` counts any event with a value above 0.",
    access: { kind: 'partnerOrAdmin', scope: 'partners:read' },
    query: dashboard.timeseriesQuerySchema,
    responses: { 200: { description: 'Series.', schema: S.PartnerTimeseries } },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/events',
    tag: 'Partner reporting',
    operationId: 'listPartnerEvents',
    summary: 'Attributed events for a partner',
    description:
      "Newest first, offset-paginated (default 50, max 200), with the click each event was credited through. A partner calling gets `userId: null` and the customer's `referralId` instead, and only events of the types the brand shows as referral stages (`GET /config/referrals`); admins and scoped keys get every type and the userId.",
    access: { kind: 'partnerOrAdmin', scope: 'partners:read' },
    query: dashboard.eventsQuerySchema,
    responses: { 200: { description: 'Events.', schema: S.PartnerEventList } },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/customers',
    tag: 'Partner reporting',
    operationId: 'listPartnerCustomers',
    summary: 'Customers a partner brought in',
    description:
      "One row per attributed userId, by attributed revenue. Offset-paginated (default 50, max 200). A partner calling gets `userId: null` and the customer's `referralId` instead, and counts, dates and revenue over only the event types the brand shows as referral stages. For each customer's stages, see `GET /partners/{id}/referrals`.",
    access: { kind: 'partnerOrAdmin', scope: 'partners:read' },
    query: dashboard.customersQuerySchema,
    responses: { 200: { description: 'Customers.', schema: S.PartnerCustomerList } },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/breakdowns',
    tag: 'Partner reporting',
    operationId: 'getPartnerBreakdown',
    summary: 'Top click sources by one dimension',
    access: { kind: 'partnerOrAdmin', scope: 'partners:read' },
    query: dashboard.breakdownQuerySchema,
    responses: { 200: { description: 'Top values.', schema: S.PartnerBreakdown } },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/funnel',
    tag: 'Partner reporting',
    operationId: 'getPartnerFunnel',
    summary: 'Click → identity → signup → paid funnel',
    description:
      "One cohort: the partner's clicks since `since` (default: the last 30 days), and the users those clicks produced. Later stages count distinct users whose conversion was attributed to one of those clicks, so a customer won by an older click is never in it, renewals included. `signups` counts `signup`, `trial_started`, `subscription_created` and `invoice_paid` events and `paid` only `invoice_paid`, so report conversions under those types for this view to fill in. Each stage is a subset of the one before; rates are step over step.",
    access: { kind: 'partnerOrAdmin' },
    query: sinceQuery,
    responses: { 200: { description: 'Funnel.', schema: S.PartnerFunnel } },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/referrals',
    tag: 'Partner reporting',
    operationId: 'listPartnerReferrals',
    summary: "A partner's referrals and the stages each has reached",
    description: `
One row per customer the partner referred: a userId with at least one event credited to the partner, of any type, whether or not it earned anything. So a CRM stage that pays nothing (\`lead_created\`, \`demo_booked\`) still shows the partner their customer moving.

- **Stages** are the event types the brand shows partners (\`GET /config/referrals\`), with its labels, in its order. Every other type is hidden: it still makes the customer a referral and still counts toward \`commission\`, but its type and dates never appear.
- **No userId for partners.** A partner sees \`referralId\` (pseudonymous) and \`label\`: "Referral #12" (its \`number\`), or the \`metadata.customerLabel\` you send on events if you turn \`showCustomerLabels\` on. Admins and scoped keys also get \`userId\`, so a headless brand can show its own customer names.
- **Reversals:** \`commission\` counts live commissions net of refund clawbacks; a stage whose commissions were all reversed or clawed back says \`reversed: true\` and is skipped by \`latestStage\`.
- A revoked partner's referrals stay readable to the brand as history. The partner's own sessions and keys stop working when they're revoked, including keys minted for them afterwards.

Newest referral first: the customer who most recently became the partner's referral leads, and \`number\` counts up in the same order. \`referredAt\` is when they first clicked the partner's link. Keyset-paginated: pass \`nextCursor\` back as \`cursor\`. The cursor is encrypted and carries no readable data.`,
    access: { kind: 'partnerOrAdmin', scope: 'partners:read' },
    query: referrals.listQuerySchema,
    responses: { 200: { description: 'One page.', schema: S.PartnerReferralPage } },
    errors: { 400: ['invalid_cursor'], 404: ['not_found'] },
  });

  // ---------------------------------------------------------------- Webhooks
  r.operation({
    method: 'post',
    path: '/webhooks',
    tag: 'Webhooks',
    operationId: 'createWebhookEndpoint',
    summary: 'Subscribe a webhook endpoint',
    description:
      'Returns the signing `secret` once. The URL must be publicly reachable over HTTP(S): a URL that resolves to a private, loopback or link-local address, `localhost`, or (hosted) a port other than 80/443 is refused with `400 destination_not_allowed`, whose `reason` names the rule (`destination_not_public`, `blocked_hostname`, `port_not_allowed`, …). Every delivery checks again, so a DNS change made later still cannot reach a private address. See **Webhook events** for the catalogue.',
    access: { kind: 'admin', scope: 'webhooks:write' },
    body: webhooks.createSchema.openapi('CreateWebhookRequest'),
    responses: {
      201: { description: 'Subscribed.', schema: z.object({ endpoint: S.WebhookEndpoint, secret: z.string().openapi({ description: '`whsec_…`. Shown once.' }) }) },
    },
    errors: { 400: ['destination_not_allowed'] },
  });

  r.operation({
    method: 'get',
    path: '/webhooks',
    tag: 'Webhooks',
    operationId: 'listWebhookEndpoints',
    summary: 'List webhook endpoints',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Endpoints, including inactive ones.', schema: z.object({ endpoints: z.array(S.WebhookEndpoint) }) } },
  });

  r.operation({
    method: 'get',
    path: '/webhooks/:id',
    tag: 'Webhooks',
    operationId: 'getWebhookEndpoint',
    summary: 'Get a webhook endpoint',
    access: { kind: 'admin' },
    responses: { 200: { description: 'The endpoint.', schema: z.object({ endpoint: S.WebhookEndpoint }) } },
    errors: { 404: ['not_found'] },
  });

  r.operation({
    method: 'patch',
    path: '/webhooks/:id',
    tag: 'Webhooks',
    operationId: 'updateWebhookEndpoint',
    summary: 'Update a webhook endpoint',
    description: 'A new `url` gets the same check as `createWebhookEndpoint`.',
    access: { kind: 'admin' },
    body: webhooks.updateSchema.openapi('UpdateWebhookRequest'),
    responses: { 200: { description: 'The updated endpoint.', schema: z.object({ endpoint: S.WebhookEndpoint }) } },
    errors: { 400: ['destination_not_allowed'], 404: ['not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/webhooks/:id/secret',
    tag: 'Webhooks',
    operationId: 'rotateWebhookSecret',
    summary: "Rotate an endpoint's signing secret",
    description:
      'Returns the new `secret` once; the old one stops working immediately. Deliveries fail until your receiver has the new secret: retry them from the delivery log afterwards (`retryWebhookDelivery` signs with the current secret). Also how an endpoint restored from a SQL dump gets a secret you know.',
    access: { kind: 'admin' },
    responses: {
      200: { description: 'Rotated.', schema: z.object({ endpoint: S.WebhookEndpoint, secret: z.string().openapi({ description: '`whsec_…`. Shown once.' }) }) },
    },
    errors: { 404: ['not_found'] },
  });

  r.operation({
    method: 'delete',
    path: '/webhooks/:id',
    tag: 'Webhooks',
    operationId: 'deleteWebhookEndpoint',
    summary: 'Unsubscribe a webhook endpoint',
    description: 'Deactivates it and keeps its delivery log. `?hard=1` deletes the endpoint and its log.',
    access: { kind: 'admin', scope: 'webhooks:write' },
    query: z.object({ hard: z.enum(['1']).optional().openapi({ description: 'Not validated by the route: only `1` has an effect.' }) }),
    responses: { 200: { description: 'Done.', schema: S.Ok } },
  });

  r.operation({
    method: 'get',
    path: '/webhooks/:id/deliveries',
    tag: 'Webhooks',
    operationId: 'listWebhookDeliveries',
    summary: "List an endpoint's recent deliveries",
    description:
      'The 100 most recent, newest first. Failed deliveries are not retried automatically; use this to find them. Needs an admin key (`webhooks:write` only covers subscribing and unsubscribing).',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Deliveries.', schema: z.object({ deliveries: z.array(S.WebhookDelivery) }) } },
  });

  r.operation({
    method: 'post',
    path: '/webhooks/:id/test',
    tag: 'Webhooks',
    operationId: 'testWebhookEndpoint',
    summary: 'Send a signed test event',
    description:
      'Sends a sample payload for `event` (or a generic `webhook.test`) to this endpoint regardless of its subscriptions, and returns the delivery. Samples have the real payload shape plus `_synthetic: true` and `_endpointId`.',
    access: { kind: 'admin' },
    query: webhooks.testQuerySchema,
    responses: {
      200: { description: 'The delivery attempt.', schema: z.object({ delivery: S.orNull(S.WebhookDelivery), event: z.string() }) },
    },
    errors: { 400: ['endpoint_inactive'], 404: ['not_found'] },
  });

  r.operation({
    method: 'post',
    path: '/webhooks/:id/deliveries/:deliveryId/retry',
    tag: 'Webhooks',
    operationId: 'retryWebhookDelivery',
    summary: 'Redeliver a delivery',
    description: 'Resends the same envelope (same `id`), freshly signed.',
    access: { kind: 'admin' },
    responses: { 200: { description: 'The delivery after the attempt.', schema: z.object({ delivery: S.WebhookDelivery }) } },
    errors: { 400: ['endpoint_mismatch'], 404: ['not_found'] },
  });

  // ---------------------------------------------------------------- API keys
  r.operation({
    method: 'post',
    path: '/api-keys',
    tag: 'API keys',
    operationId: 'createAdminKey',
    summary: 'Mint an unscoped admin key',
    description: 'Full tenant access. Prefer a scoped key for integrations.',
    access: { kind: 'admin' },
    body: apiKeys.createSchema.openapi('CreateKeyRequest'),
    responses: { 201: { description: 'Minted.', schema: S.CreatedKey } },
  });

  r.operation({
    method: 'post',
    path: '/api-keys/scoped',
    tag: 'API keys',
    operationId: 'createScopedKey',
    summary: 'Mint a scoped key',
    description:
      'A key that can call only the operations its scopes unlock (see **Authentication** in the introduction for the table). Scope strings are not validated: a misspelt scope silently unlocks nothing.',
    access: { kind: 'admin' },
    body: apiKeys.scopedCreateSchema.openapi('CreateScopedKeyRequest'),
    responses: { 201: { description: 'Minted.', schema: S.CreatedKey.extend({ scopes: z.array(z.string()) }) } },
  });

  r.operation({
    method: 'get',
    path: '/api-keys',
    tag: 'API keys',
    operationId: 'listScopedKeys',
    summary: 'List scoped keys',
    description: 'Scoped keys only (admin keys are not listed), including revoked ones. Never returns the key itself.',
    access: { kind: 'admin' },
    query: apiKeys.listQuerySchema,
    responses: { 200: { description: 'Keys.', schema: z.object({ apiKeys: z.array(S.ApiKeySummary) }) } },
  });

  r.operation({
    method: 'post',
    path: '/partners/:id/api-keys',
    tag: 'API keys',
    operationId: 'createPartnerKey',
    summary: 'Mint a partner key',
    description: "A key that acts as this one partner: it reads and writes only that partner's own resources. Revoking the partner revokes its keys, and a key minted for a revoked partner doesn't authenticate (`401`) until they're reinstated.",
    access: { kind: 'partnerOrAdmin' },
    body: apiKeys.createSchema,
    responses: { 201: { description: 'Minted.', schema: S.CreatedKey } },
    errors: { 404: ['partner_not_found'] },
  });

  r.operation({
    method: 'get',
    path: '/partners/:id/api-keys',
    tag: 'API keys',
    operationId: 'listPartnerKeys',
    summary: "List a partner's keys",
    access: { kind: 'partnerOrAdmin' },
    responses: { 200: { description: 'Keys.', schema: z.object({ apiKeys: z.array(S.ApiKeySummary) }) } },
  });

  r.operation({
    method: 'get',
    path: '/auth/introspect',
    tag: 'API keys',
    operationId: 'introspectKey',
    summary: 'Describe the calling key',
    description: 'What the credential you sent can do: its scopes, the partner it is bound to, or unrestricted admin access. Useful when a call answers `403 forbidden_scope`.',
    access: { kind: 'handler', rule: 'any key or session.', partner: true },
    responses: {
      200: {
        description: 'The caller.',
        schema: z.union([
          z.object({ role: z.literal('scoped'), scopes: z.array(z.string()) }),
          z.object({ role: z.literal('admin'), unrestricted: z.literal(true) }),
          z.object({ role: z.literal('partner'), restrictedTo: z.object({ partnerId: z.string() }) }),
        ]),
      },
    },
  });

  r.operation({
    method: 'delete',
    path: '/api-keys/:keyId',
    tag: 'API keys',
    operationId: 'revokeKey',
    summary: 'Revoke a key',
    access: { kind: 'handler', rule: "admin key (any key), or a partner key (that partner's own keys). Scoped keys get `403 forbidden`.", partner: true },
    responses: { 200: { description: 'Revoked.', schema: S.Ok } },
    errors: { 404: ['not_found'] },
  });

  // --------------------------------------------------------------- Audit log
  r.operation({
    method: 'get',
    path: '/audit-log',
    tag: 'Audit log',
    operationId: 'listAuditLog',
    summary: 'List audit log entries',
    description: `
What your admins and API keys did: every successful write, each sign-in, and the reads that hand over bulk data or credentials (exports, payout files, payout details, postback URLs). Newest first, keyset-paginated: pass \`nextCursor\` back as \`cursor\`.

Conversion and click ingestion, Network message threads and previews aren't logged; neither are partners' own requests. Request bodies are never stored, only their field names.`,
    access: { kind: 'admin' },
    query: auditLog.listAuditLogQuerySchema,
    responses: { 200: { description: 'One page.', schema: S.AuditLogPage } },
    errors: { 400: ['invalid_cursor'] },
  });

  r.operation({
    method: 'get',
    path: '/audit-log/actors',
    tag: 'Audit log',
    operationId: 'listAuditLogActors',
    summary: 'List who the audit log names',
    description: "Each admin and API key with an entry, under its latest label: the values for `actorId`. The operator key has no id and isn't listed.",
    access: { kind: 'admin' },
    responses: { 200: { description: 'Actors.', schema: S.AuditLogActors } },
  });

  r.operation({
    method: 'get',
    path: '/audit-log.csv',
    tag: 'Audit log',
    operationId: 'downloadAuditLog',
    summary: 'Download the audit log (CSV)',
    description: `The same filters as the list, newest first, at most ${auditLog.AUDIT_CSV_MAX_ROWS.toLocaleString('en-US')} rows: narrow \`from\` and \`to\` for more. The download is itself an entry.`,
    access: { kind: 'admin' },
    query: auditLog.listAuditLogQuerySchema.omit({ limit: true, cursor: true }),
    responses: { 200: { description: 'CSV.', content: { 'text/csv': { schema: z.string() } } } },
  });

  // ------------------------------------------------------------------ Export
  r.operation({
    method: 'get',
    path: '/export/:table.:format',
    tag: 'Export',
    operationId: 'exportTable',
    summary: 'Export one table',
    description: 'JSON (array of rows), CSV, or a SQL dump. `tenantId` applies to `sql` only.',
    access: { kind: 'admin' },
    params: {
      table: z.enum(EXPORTABLE_TABLES as unknown as [string, ...string[]]).openapi({ description: 'Table name.' }),
      format: z.enum(['json', 'csv', 'sql']),
    },
    query: z.object({
      tenantId: z.string().optional().openapi({ description: 'SQL only. Bake this literal tenant id into the dump instead of the portable `:tenant_id` psql variable.' }),
    }),
    responses: {
      200: {
        description: 'The table.',
        content: {
          'application/json': { schema: z.array(z.record(z.string(), z.unknown())) },
          'text/csv': { schema: z.string() },
          'application/sql': { schema: z.string() },
        },
      },
    },
    errors: { 400: ['unsupported_format', 'invalid_tenant_id'], 404: ['table_not_exportable'] },
  });

  r.operation({
    method: 'get',
    path: '/export.json',
    tag: 'Export',
    operationId: 'exportAllJson',
    summary: 'Export the whole tenant (JSON)',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Every exportable table.', schema: S.ExportBundle } },
  });

  r.operation({
    method: 'get',
    path: '/export.sql',
    tag: 'Export',
    operationId: 'exportAllSql',
    summary: 'Export the whole tenant (SQL)',
    description: 'Restore with `psql "$DATABASE_URL" -v tenant_id=<destination tenant id> -f openpartner-export.sql`.',
    access: { kind: 'admin' },
    query: z.object({ tenantId: z.string().optional().openapi({ description: 'Bake a literal tenant id instead of the psql variable.' }) }),
    responses: { 200: { description: 'SQL dump.', content: { 'application/sql': { schema: z.string() } } } },
    errors: { 400: ['invalid_tenant_id'] },
  });

  r.operation({
    method: 'post',
    path: '/import',
    tag: 'Export',
    operationId: 'importBundle',
    summary: 'Import an export bundle (self-host only)',
    description:
      'Idempotent: rows whose primary key exists are skipped. Accepts bundles up to 256 MB on single-tenant installs (1 MB under a `/t/<slug>` path). Credentials are never in a bundle: restored webhook endpoints get a fresh signing secret and come back paused, and `report.credentials` shows those secrets once. See docs/data-portability.md.',
    access: { kind: 'admin' },
    body: exportRoutes.importSchema.openapi('ImportRequest'),
    responses: { 200: { description: 'Rows inserted and skipped per table.', schema: S.ImportResult } },
    errors: { 400: ['unsupported_schema_version'], 403: ['import_disabled_on_hosted'] },
  });

  // ----------------------------------------------------- Network settings
  r.operation({
    method: 'get',
    path: '/config/network',
    tag: 'Network settings',
    operationId: 'getNetworkMembership',
    summary: "Get the tenant's OpenPartner Network membership",
    description:
      '`enabled && autoEnroll` means the tenant offers the Network to its partners: each is asked whether to join, and only those who opt in are shared. Nothing is shared for a partner who hasn\'t.',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Membership.', schema: S.NetworkMembership } },
  });

  r.operation({
    method: 'post',
    path: '/config/network',
    tag: 'Network settings',
    operationId: 'updateNetworkMembership',
    summary: 'Update Network membership (e.g. stop offering the Network to partners)',
    description:
      '`autoEnroll` is the stored name for "offer the Network to my partners". Send `{"autoEnroll": false}` to stop asking partners and stop sharing anyone, whatever they chose. Partners already on the Network stay on it. Reconnecting the Network later (Admin → Network → Connect) turns `autoEnroll` back on, so re-check after any reconnect.',
    access: { kind: 'admin' },
    body: settings.networkMembershipSchema.openapi('UpdateNetworkMembershipRequest'),
    responses: { 200: { description: 'The saved membership.', schema: S.NetworkMembership } },
    errors: { 403: ['brand_pending_review'], 409: ['white_label_network_conflict'] },
  });

  r.operation({
    method: 'post',
    path: '/config/network/authorize-bonuses',
    tag: 'Network settings',
    operationId: 'authorizeNetworkBonuses',
    summary: 'Let the OpenPartner Network pay bonuses',
    description:
      "Adds `bonuses:write` to the Network's existing federation key, so OpenPartner Network bounties can pay your partners through `POST /bonuses`. Keys issued since Network bounties launched already hold it (`bonusesAuthorized` on `GET /config/network`). An admin key or portal session only: a scoped key can't widen a key.",
    access: { kind: 'admin' },
    responses: { 200: { description: 'The membership, now with `bonusesAuthorized: true`.', schema: S.NetworkMembership } },
    errors: { 409: ['network_not_connected'] },
  });

  // ------------------------------------------------ Stripe Connect configuration
  const connectSettingsResponse = settings.connectSettingsSchema.required()
    .extend({ customAccountsAvailable: z.boolean() })
    .openapi('StripeConnectSettings');
  r.operation({
    method: 'get',
    path: '/config/stripe-connect',
    tag: 'Payouts',
    operationId: 'getStripeConnectSettings',
    summary: 'Get the account setup for new Stripe Connect partners',
    description: '`customAccountsAvailable` is true only when `OPENPARTNER_MODE=selfhost`. Hosted instances use Standard accounts.',
    access: { kind: 'admin' },
    responses: { 200: { description: 'Defaults to Standard accounts.', schema: connectSettingsResponse } },
  });
  r.operation({
    method: 'post',
    path: '/config/stripe-connect',
    tag: 'Payouts',
    operationId: 'updateStripeConnectSettings',
    summary: 'Choose Standard accounts or Custom affiliate payout accounts',
    description: 'Settings for partners\' new Stripe Connect accounts. Omitted fields keep their values. Account type, capabilities and description apply only to accounts created afterwards; existing accounts are never converted. `custom_payouts` requires `OPENPARTNER_MODE=selfhost`; hosted instances return `403 custom_accounts_disabled_on_hosted`.',
    access: { kind: 'admin' },
    body: settings.connectSettingsSchema.openapi('UpdateStripeConnectSettingsRequest'),
    responses: { 200: { description: 'The saved settings.', schema: connectSettingsResponse } },
    errors: { 403: ['custom_accounts_disabled_on_hosted'] },
  });

  // ------------------------------------------------ Partner portal access
  r.operation({
    method: 'get',
    path: '/config/partner-access',
    tag: 'Partners',
    operationId: 'getPartnerAccessSettings',
    summary: 'Get the portal-access default for partners added without an invite',
    access: { kind: 'admin' },
    responses: { 200: { description: 'The setting.', schema: S.PartnerAccessSettings } },
  });

  r.operation({
    method: 'post',
    path: '/config/partner-access',
    tag: 'Partners',
    operationId: 'updatePartnerAccessSettings',
    summary: 'Set the portal-access default for partners added without an invite',
    description:
      'Send `{"uninvitedPortalAccess": false}` before a headless program creates its partners, so a partner created with `sendInvite: false` (or imported) can\'t sign in to the hosted portal unless the request says `portalAccess: true`. Applies to partners created from then on; change existing ones with `PATCH /partners/{id}`. Omitted fields keep their value. Also on Admin → Settings.',
    access: { kind: 'admin' },
    body: settings.partnerAccessSchema.openapi('UpdatePartnerAccessSettingsRequest'),
    responses: { 200: { description: 'The saved setting.', schema: S.PartnerAccessSettings } },
  });

  // ------------------------------------------------ Payout statements
  r.operation({
    method: 'get',
    path: '/config/payout-statements',
    tag: 'Payouts',
    operationId: 'getPayoutStatementSettings',
    summary: 'Get what payout statements print',
    access: { kind: 'admin' },
    responses: { 200: { description: 'The settings.', schema: S.PayoutStatementSettings } },
  });

  r.operation({
    method: 'post',
    path: '/config/payout-statements',
    tag: 'Payouts',
    operationId: 'updatePayoutStatementSettings',
    summary: 'Set what payout statements print',
    description:
      'Your legal name and address, a footer, and a prefix for statement numbers (`GET /payouts/{id}/statement`). Omitted fields keep their value; `""` or `null` clears one. `taxLines` is a placeholder, off by default: OpenPartner records no tax amounts yet, so ask your accountant which lines (GST, TDS) you need before turning it on. Also on Admin → Settings.',
    access: { kind: 'admin' },
    body: settings.payoutStatementSettingsSchema.openapi('UpdatePayoutStatementSettingsRequest'),
    responses: { 200: { description: 'The saved settings.', schema: S.PayoutStatementSettings } },
  });

  // ------------------------------------------------------- Referral stages
  r.operation({
    method: 'get',
    path: '/config/referrals',
    tag: 'Partner reporting',
    operationId: 'getReferralSettings',
    summary: 'Get which stages partners see on their referrals',
    access: { kind: 'admin' },
    responses: { 200: { description: 'The setting.', schema: S.ReferralSettings } },
  });

  r.operation({
    method: 'post',
    path: '/config/referrals',
    tag: 'Partner reporting',
    operationId: 'updateReferralSettings',
    summary: 'Set which stages partners see on their referrals',
    description:
      'Sets the stages partners see on `GET /partners/{id}/referrals` and the partner portal\'s Referrals page: `{"stages": [{"eventType": "lead_created", "label": "Lead"}, {"eventType": "demo_booked", "label": "Demo booked"}, {"eventType": "deal_won", "label": "Deal won"}, {"eventType": "invoice_paid", "label": "Paid"}]}`. `stages` replaces the whole list, in the order given (at most 20; a label at most 60 characters). `refund`, `chargeback`, `dispute_created` and `invoice_payment_failed` are never attributed, so they can\'t be stages (`400 corrective_stage`); a type listed twice is `400 duplicate_stage`. `showCustomerLabels: true` shows partners the `metadata.customerLabel` you send on events. That is your decision as the data\'s controller, so it is off by default. Omitted fields keep their value. Also on Admin → Settings.',
    access: { kind: 'admin' },
    body: referrals.settingsSchema.openapi('UpdateReferralSettingsRequest'),
    responses: { 200: { description: 'The saved setting.', schema: S.ReferralSettings } },
    errors: { 400: ['duplicate_stage', 'corrective_stage'] },
  });

  // ------------------------------------------------------- Customer journey
  r.operation({
    method: 'get',
    path: '/events/:id/journey',
    tag: 'Attribution',
    operationId: 'getEventJourney',
    summary: 'Who got credit for a conversion, and why',
    description:
      "The journey of the event's customer: every partner touch linked to them (link clicks and codes), oldest first, and their events. `selected` explains this event: what became of each touch (credited, outside its window, a code that gave way to a link…), how the credit was decided, and who each attribution model would credit over the same touches. `recorded` is what was actually written and earned. Only partner touches are recorded, so paid search, organic and direct visits are gaps in the path, not steps.",
    access: { kind: 'admin' },
    responses: { 200: { description: 'The journey.', schema: S.Journey } },
    errors: { 404: ['event_not_found'] },
  });

  r.operation({
    method: 'get',
    path: '/customers/:userId/journey',
    tag: 'Attribution',
    operationId: 'getCustomerJourney',
    summary: "A customer's partner journey",
    description:
      'The same journey, looked up by your customer id. `selected` explains `?eventId=`, or without it the customer\'s latest conversion.',
    access: { kind: 'admin' },
    query: journey.customerJourneyQuerySchema,
    responses: { 200: { description: 'The journey.', schema: S.Journey } },
    errors: { 400: ['invalid_user_id'], 404: ['customer_not_found', 'event_not_found'] },
  });
}
