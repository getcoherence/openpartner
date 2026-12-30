/**
 * Vendor-side client for the OpenPartner Network.
 *
 * The Network is the marketplace coordinator at network.openpartner.dev
 * (a separate service in the openpartner-network repo). Vendors push
 * partner upserts and revokes to it so a creator joining one vendor's
 * program can be matched with other vendors' programs.
 *
 * Hard rule: a vendor request that succeeds locally must never fail
 * because the Network is down. Every push goes through `dispatch()`
 * which tries the call once with a 5s timeout and, on failure,
 * persists a NetworkOutbox row for the scheduler to drain.
 *
 * Per-tenant: every call is scoped via `network_membership` Config.
 * Tenants without that row treat the Network as disabled and short-
 * circuit (the partner mutation path is a no-op for them).
 *
 * Per-partner: a partner's data is only pushed once that partner opted in
 * (PartnerNetworkConsent). The gating lives in network-consent.ts; callers
 * outside it must not call pushPartnerUpsert / backfillPartners directly.
 *
 * The wire contract is documented in docs/network-protocol.md. If you
 * change a payload shape here, update the doc — the Network repo
 * builds against it.
 */

import { ulid } from 'ulid';
import type { Knex } from 'knex';
import { TABLES, type AudienceSize, type NetworkOutboxRow } from '@openpartner/db';
import { decryptSecret, encryptSecret } from './crypto.js';
import { getWhiteLabelState } from './white-label.js';
import { getTenancyMode } from './tenancy.js';
import { bookingFeeBpsFor } from './booking-fee.js';
import { resolveBrandName } from './brand-name.js';
import { CLIENT_IP_HEADER, signClientIp } from './routes/creator-portal.js';
import { CONVERSATION_IMAGE_TYPES } from './conversation-images.js';

const CONFIG_KEY = 'network_membership';
// Outbox / fire-and-forget pushes — short timeout, the scheduler retries.
const PUSH_TIMEOUT_MS = 5_000;
// Synchronous admin proxy calls (/admin/network/*). Network can cold-start
// from idle on App Platform basic-xs, which takes 10-20s, so a 5s budget
// here meant every first-after-idle render of the Network admin page
// failed with 504. Keep it generous; the request blocks the admin UI.
const PROXY_TIMEOUT_MS = 30_000;
// Admin calls that wait on the Network's email verifier, which hands an
// unsure answer on to up to two more providers. Saving an address by hand
// once took over 10s and the console gave up while the Network carried on.
const VERIFY_CALL_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 8; // exponential backoff: ~24h max wall time

// ---------- config shape ----------

export interface NetworkMembership {
  enabled: boolean;
  networkUrl: string; // e.g. https://network.openpartner.dev
  vendorTokenCiphertext: string; // encrypted bearer for vendor → Network
  scopedKeyId: string | null; // ApiKey.id of the scoped key Network calls back with
  /** "Offer the Network to my partners". The stored name predates partner
   *  consent: it no longer enrolls anyone. On = partners see the join-page
   *  checkbox, the portal prompt and the setting; off = they are never
   *  asked and never pushed. See network-consent.ts. */
  autoEnroll: boolean;
  /** Network's id for our vendor row. Persisted at signup so account
   *  restore can call /vendors/admin-restore (which needs the id —
   *  by then the vendorToken is gone). Optional for backward compat
   *  with rows written before this field existed. */
  vendorId?: string;
}

interface PublicNetworkMembership {
  enabled: boolean;
  networkUrl: string;
  hasVendorToken: boolean;
  scopedKeyId: string | null;
  autoEnroll: boolean;
  /** The Network's key may pay bonuses (`bonuses:write`). Keys issued
   *  before Network bounties lack it until the brand re-authorizes. */
  bonusesAuthorized: boolean;
  /** What this instance registers as (networkTier). The portal shows
   *  Network billing only to self_hosted. */
  tier: NetworkTier;
}

export type NetworkTier = 'hosted' | 'self_hosted';

/** The tier this deployment registers with the Network. Hosted plans
 *  include Network access; a self-hosted instance subscribes to it. */
export function networkTier(): NetworkTier {
  return getTenancyMode() === 'multi' ? 'hosted' : 'self_hosted';
}

/** The scope POST /bonuses needs; part of NETWORK_FEDERATION_SCOPES. */
export const NETWORK_BONUS_SCOPE = 'bonuses:write';

export async function getNetworkMembership(
  db: Knex,
  tenantId: string,
): Promise<NetworkMembership | null> {
  const row = await db(TABLES.Config).where({ tenantId, key: CONFIG_KEY }).first();
  return (row?.value as NetworkMembership | undefined) ?? null;
}

export async function getPublicNetworkMembership(
  db: Knex,
  tenantId: string,
): Promise<PublicNetworkMembership> {
  const m = await getNetworkMembership(db, tenantId);
  if (!m) {
    return {
      enabled: false,
      networkUrl: '',
      hasVendorToken: false,
      scopedKeyId: null,
      autoEnroll: false,
      bonusesAuthorized: false,
      tier: networkTier(),
    };
  }
  return {
    enabled: m.enabled,
    networkUrl: m.networkUrl,
    hasVendorToken: !!m.vendorTokenCiphertext,
    scopedKeyId: m.scopedKeyId,
    autoEnroll: m.autoEnroll,
    bonusesAuthorized: await federationKeyHasScope(db, tenantId, m.scopedKeyId, NETWORK_BONUS_SCOPE),
    tier: networkTier(),
  };
}

/** Does the live federation key hold `scope`? A null-scoped (full admin)
 *  key holds everything. */
export async function federationKeyHasScope(
  db: Knex,
  tenantId: string,
  scopedKeyId: string | null,
  scope: string,
): Promise<boolean> {
  if (!scopedKeyId) return false;
  const key = (await db(TABLES.ApiKey)
    .where({ id: scopedKeyId, tenantId })
    .whereNull('revokedAt')
    .first('scopes')) as { scopes: string[] | null } | undefined;
  if (!key) return false;
  return key.scopes === null || key.scopes.includes(scope);
}

/**
 * Add `scope` to the brand's live federation key, in place: the Network
 * keeps calling with the key it has, now allowed to do one more thing.
 * Federation keys issued before a scope joined NETWORK_FEDERATION_SCOPES
 * lack it, and this side has no way to hand the Network a re-issued key.
 * Returns false when there is no live federation key.
 */
export async function grantFederationScope(db: Knex, tenantId: string, scope: string): Promise<boolean> {
  const m = await getNetworkMembership(db, tenantId);
  if (!m?.scopedKeyId) return false;
  const key = (await db(TABLES.ApiKey)
    .where({ id: m.scopedKeyId, tenantId })
    .whereNull('revokedAt')
    .forUpdate()
    .first('id', 'scopes')) as { id: string; scopes: string[] | null } | undefined;
  if (!key) return false;
  if (key.scopes === null || key.scopes.includes(scope)) return true;
  await db(TABLES.ApiKey)
    .where({ id: key.id, tenantId })
    .update({ scopes: JSON.stringify([...key.scopes, scope]) as unknown as never });
  return true;
}

export interface SaveNetworkMembershipInput {
  enabled?: boolean;
  networkUrl?: string;
  /** Plaintext token. Undefined = keep existing; '' = clear. */
  vendorToken?: string;
  scopedKeyId?: string | null;
  autoEnroll?: boolean;
  vendorId?: string;
}

export async function saveNetworkMembership(
  db: Knex,
  tenantId: string,
  input: SaveNetworkMembershipInput,
): Promise<void> {
  const current = (await getNetworkMembership(db, tenantId)) ?? {
    enabled: false,
    networkUrl: '',
    vendorTokenCiphertext: '',
    scopedKeyId: null,
    autoEnroll: false,
  };

  const next: NetworkMembership = {
    enabled: input.enabled ?? current.enabled,
    networkUrl: input.networkUrl ?? current.networkUrl,
    vendorTokenCiphertext:
      input.vendorToken === undefined
        ? current.vendorTokenCiphertext
        : input.vendorToken === ''
          ? ''
          : encryptSecret(input.vendorToken),
    scopedKeyId: input.scopedKeyId === undefined ? current.scopedKeyId : input.scopedKeyId,
    autoEnroll: input.autoEnroll ?? current.autoEnroll,
    vendorId: input.vendorId ?? current.vendorId,
  };

  const now = new Date();
  await db(TABLES.Config)
    .insert({ tenantId, key: CONFIG_KEY, value: next as unknown as never, updatedAt: now })
    .onConflict(['tenantId', 'key'])
    .merge({ value: next as unknown as never, updatedAt: now });
}

// ---------- payload shapes (must match docs/network-protocol.md) ----------

export interface PartnerUpsertPayload {
  vendorPartnerId: string;
  email: string;
  name: string;
  profile?: Record<string, unknown>;
  joinedVendorAt: string;
  status: 'pending' | 'active' | 'revoked';
  metadata?: { source: 'self_signup' | 'admin_invite' | 'backfill' };
  /** Join-page application answers the Network uses to fill BLANKS in the
   *  creator's Network profile (platform rows + audienceSize). Only public
   *  signup sends it; an older Network strips the unknown key. */
  creatorProfile?: PartnerUpsertCreatorProfile;
}

export interface PartnerUpsertCreatorProfile {
  websiteUrl?: string;
  /** At most 5. */
  socialUrls?: string[];
  audienceSize?: AudienceSize;
}

export interface PartnerUpsertResponse {
  networkCreatorId: string;
  alreadyExisted: boolean;
  /** Always an array here: pushPartnerUpsert reads a reply that omits it
   *  as []. */
  affiliations: Array<{
    vendorId: string;
    vendorPartnerId: string;
    status: string;
    displayName: string;
  }>;
}

// ---------- dispatch ----------

/**
 * Run an op against the Network. Tries once synchronously with a short
 * timeout; on failure persists to NetworkOutbox and returns null. The
 * caller MUST treat null as a non-fatal "queued for retry".
 *
 * Returns the parsed response on success. Specific call sites that
 * care about the response (e.g. signup wanting networkCreatorId
 * immediately) await this; revoke fires void.
 */
export async function dispatch<T>(
  db: Knex,
  tenantId: string,
  op: NetworkOutboxRow['op'],
  payload: Record<string, unknown>,
): Promise<T | null> {
  // White-label tenants are isolated from the Network — never push their
  // data, even if a stale membership row still says enabled. Source-side
  // guarantee; the enable routes also 409 (defense in depth).
  if ((await getWhiteLabelState(db, tenantId)).effective) return null;
  const m = await getNetworkMembership(db, tenantId);
  if (!m || !m.enabled || !m.vendorTokenCiphertext) {
    return null; // Network not configured for this tenant — silent no-op.
  }

  // Same fallback as callNetwork: heal tenants that ended up with an
  // empty networkUrl on their membership row (email-verify path before
  // /start-connect was called) by reading from process.env.NETWORK_URL.
  const networkUrl = m.networkUrl || process.env.NETWORK_URL;
  if (!networkUrl) {
    console.error('[network] no networkUrl on membership and NETWORK_URL env unset');
    return null;
  }

  let token: string;
  try {
    token = decryptSecret(m.vendorTokenCiphertext);
  } catch (err) {
    // Bad ciphertext (encryption key rotated without re-storing). Don't
    // queue — the outbox would have the same problem on every retry.
    console.error('[network] vendor token undecryptable, skipping push', err);
    return null;
  }

  const url = endpointForOp(networkUrl, op);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'user-agent': 'OpenPartner-Vendor/1',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`network ${res.status}: ${await res.text().catch(() => '<no body>')}`);
    }
    return (await res.json().catch(() => null)) as T | null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await enqueue(db, tenantId, op, payload, msg);
    return null;
  }
}

async function enqueue(
  db: Knex,
  tenantId: string,
  op: NetworkOutboxRow['op'],
  payload: Record<string, unknown>,
  err: string,
): Promise<void> {
  await db(TABLES.NetworkOutbox).insert({
    id: ulid(),
    tenantId,
    op,
    payload: payload as unknown as never,
    attempts: 1,
    nextAttemptAt: nextBackoff(1),
    lastAttemptAt: new Date(),
    lastError: err,
    status: 'pending',
  });
}

function nextBackoff(attempts: number): Date {
  // 30s, 1m, 2m, 5m, 15m, 1h, 4h, 12h — total ~24h with MAX_ATTEMPTS=8.
  const schedule = [30, 60, 120, 300, 900, 3600, 14400, 43200];
  const seconds = schedule[Math.min(attempts - 1, schedule.length - 1)] ?? 43200;
  return new Date(Date.now() + seconds * 1000);
}

function endpointForOp(networkUrl: string, op: NetworkOutboxRow['op']): string {
  const base = networkUrl.replace(/\/$/, '');
  switch (op) {
    case 'partner_upsert':
    case 'partner_revoke':
    case 'backfill_partner':
      return `${base}/partners/upsert`;
    case 'partner_unlink':
      return `${base}/partners/unlink`;
    default:
      throw new Error(`unknown network op: ${op}`);
  }
}

// ---------- public surface ----------

export async function pushPartnerUpsert(
  db: Knex,
  tenantId: string,
  payload: PartnerUpsertPayload,
): Promise<PartnerUpsertResponse | null> {
  const reply = await dispatch<Partial<PartnerUpsertResponse>>(
    db,
    tenantId,
    'partner_upsert',
    payload as unknown as Record<string, unknown>,
  );
  if (!reply) return null;
  // By the time the reply is read the Network already has the partner, so
  // a field it left out must not throw here. A Network that omits
  // `affiliations` used to 500 POST /network/me/consent on `.length`.
  return {
    networkCreatorId: reply.networkCreatorId as string,
    alreadyExisted: reply.alreadyExisted === true,
    affiliations: Array.isArray(reply.affiliations) ? reply.affiliations : [],
  };
}

/** Stamp the Network identity back on the Partner (the admin UI's "already
 *  on the Network" marker). Not consent and not billing — see
 *  usage-billing.ts NETWORK_ORIGIN_SOURCE for what the Network fee keys on. */
export async function stampPartnerNetworkSync(
  db: Knex,
  partnerId: string,
  result: PartnerUpsertResponse,
): Promise<void> {
  await db(TABLES.Partner)
    .where({ id: partnerId })
    .update({
      metadata: db.raw(`jsonb_set(coalesce("metadata", '{}'::jsonb), '{network}', ?::jsonb, true)`, [
        JSON.stringify({
          creatorId: result.networkCreatorId,
          preExisting: result.alreadyExisted,
          affiliations: result.affiliations.length,
          syncedAt: new Date().toISOString(),
        }),
      ]),
      updatedAt: new Date(),
    });
}

/**
 * Mirror a brand-side revoke. Sent through /partners/upsert with
 * status 'revoked', so it carries the full upsert body: the Network
 * validates email, name and joinedVendorAt on every upsert, and the
 * vendorPartnerId-only body this used to send was rejected (400) on every
 * attempt until the outbox gave up. Callers only send it for a partner
 * who consented to the Network, so the email is never new to it.
 */
export async function pushPartnerRevoke(
  db: Knex,
  tenantId: string,
  partner: { id: string; email: string; name: string; createdAt: Date },
): Promise<void> {
  await dispatch(db, tenantId, 'partner_revoke', {
    vendorPartnerId: partner.id,
    email: partner.email,
    name: partner.name,
    joinedVendorAt: partner.createdAt.toISOString(),
    status: 'revoked',
    revokedAt: new Date().toISOString(),
  });
}

/**
 * Remove this vendor's affiliation with one partner from the Network —
 * the partner withdrew (or declined) Network consent. Only the
 * vendorPartnerId goes over the wire, so it is safe to send for a partner
 * the Network may never have heard of. Contract: POST /partners/unlink in
 * docs/network-protocol.md. A Network that predates the endpoint answers
 * 404; drainOutbox keeps those rows queued instead of giving up, so they
 * deliver once the Network ships it.
 */
export async function pushPartnerUnlink(
  db: Knex,
  tenantId: string,
  vendorPartnerId: string,
  reason: 'consent_withdrawn' | 'consent_declined',
): Promise<void> {
  const payload = { vendorPartnerId, reason };
  // dispatch() is a silent no-op while membership is switched off, which
  // would lose a withdrawal. Queue it instead: drainOutbox delivers it if
  // the brand turns membership back on with the same credentials.
  const m = await getNetworkMembership(db, tenantId);
  if (m && !m.enabled && m.vendorTokenCiphertext) {
    await enqueue(db, tenantId, 'partner_unlink', payload, 'network membership disabled; held for delivery');
    return;
  }
  await dispatch(db, tenantId, 'partner_unlink', payload);
}

// ---------- backfill (used by Settings → Network → "Backfill") ----------

export interface BackfillPartnersResult {
  total: number;
  pushed: number;
  queued: number; // pushed to outbox after Network failure
}

export async function backfillPartners(
  db: Knex,
  tenantId: string,
  partners: Array<{ id: string; email: string; name: string; createdAt: Date; activatedAt: Date | null; revokedAt: Date | null }>,
): Promise<BackfillPartnersResult> {
  let pushed = 0;
  let queued = 0;
  for (const p of partners) {
    const status: PartnerUpsertPayload['status'] = p.revokedAt
      ? 'revoked'
      : p.activatedAt
        ? 'active'
        : 'pending';
    const result = await pushPartnerUpsert(db, tenantId, {
      vendorPartnerId: p.id,
      email: p.email,
      name: p.name,
      joinedVendorAt: p.createdAt.toISOString(),
      status,
      metadata: { source: 'backfill' },
    });
    if (result) {
      await stampPartnerNetworkSync(db, p.id, result);
      pushed += 1;
    } else {
      queued += 1;
    }
  }
  return { total: partners.length, pushed, queued };
}

// ---------- Self-serve onboarding helpers ----------
// These talk to Network /vendors/signup + /vendors/verify-and-issue-token.
// Unlike the upsert path, failures here surface to the admin immediately
// (no outbox); a failed signup is something the admin will retry by hand.

export interface SignupInput {
  networkUrl: string;
  instanceUrl: string;
  scopedKey: string;
  displayName: string;
  contactEmail: string;
  contactName?: string;
  tier: 'hosted' | 'self_hosted';
  portalCallbackUrl: string;
  /** When set, send as admin bearer for the fast-path signup (skips
   *  email verify, returns vendorToken inline). Only set on hosted
   *  tenants where the brand admin's email was already verified by
   *  openpartner's signup. */
  adminAuthToken?: string;
  /** The brand's operator-review state (Tenant.approvalStatus). Honored by
   *  the Network only on the admin fast path; it keeps the brand's listings
   *  out of discovery until approved. Omitted → the Network fails closed to
   *  'pending' on the admin path. */
  reviewStatus?: VendorReviewStatus;
}

export type SignupResult =
  | { vendorId: string; status: 'pending'; emailSent: boolean }
  | { vendorId: string; vendorToken: string; status: 'active'; displayName: string };

export async function signupWithNetwork(input: SignupInput): Promise<SignupResult> {
  const url = `${input.networkUrl.replace(/\/$/, '')}/vendors/signup`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'OpenPartner-Vendor/1',
  };
  if (input.adminAuthToken) {
    headers.authorization = `Bearer ${input.adminAuthToken}`;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      instanceUrl: input.instanceUrl,
      scopedKey: input.scopedKey,
      displayName: input.displayName,
      tier: input.tier,
      contact: { email: input.contactEmail, name: input.contactName },
      portalCallbackUrl: input.portalCallbackUrl,
      ...(input.reviewStatus ? { reviewStatus: input.reviewStatus } : {}),
    }),
    // Network's signup is synchronous: row insert + magic-link insert +
    // Postmark send all inside one transaction. Cold-start can push the
    // mail send past the old 10s budget; bump to 30s so we don't ETIMEDOUT
    // a request that ultimately succeeds (the user gets the email but
    // sees a 502 in the UI, then double-clicks and lands on already-pending).
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`network signup failed (${res.status}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as SignupResult;
}

export interface VerifyResult {
  vendorId: string;
  vendorToken: string;
  displayName: string;
  issuedAt: string;
}

export async function completeNetworkConnect(networkUrl: string, ntoken: string): Promise<VerifyResult> {
  const url = `${networkUrl.replace(/\/$/, '')}/vendors/verify-and-issue-token`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'OpenPartner-Vendor/1' },
    body: JSON.stringify({ token: ntoken }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`network verify failed (${res.status}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as VerifyResult;
}

// ---------- Direct Network proxy calls (used by /admin/network/* routes) ----------
//
// The vendor admin's portal needs to manage offerings + review
// partnership requests against the Network. Both require the
// vendorToken (server-side secret in network_membership). The portal
// can't hold it, so the openpartner backend proxies on behalf of the
// admin: load membership → use vendorToken → call Network → return.

async function callNetwork<T>(
  db: Knex,
  tenantId: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  /** `rawContentType`: send a Buffer body as-is with this content-type
   *  (image uploads) instead of JSON. `evenIfDisabled`: call with the stored
   *  token when the membership is switched off, for reading back what the
   *  Network already holds (the export); nothing that acts on the Network. */
  opts?: { actingVendorPartnerId?: string; rawContentType?: string; evenIfDisabled?: boolean },
): Promise<T> {
  const m = await getNetworkMembership(db, tenantId);
  if (!m || (!m.enabled && !opts?.evenIfDisabled) || !m.vendorTokenCiphertext) {
    throw new NetworkProxyError(503, 'network_not_configured');
  }
  // Fall back to process.env.NETWORK_URL when the membership row has
  // an empty networkUrl. Some tenants ended up in this state when the
  // email-verify path ran without a prior /start-connect to seed the
  // row — they still have a vendorToken but no URL. Heal silently
  // here; the next saveNetworkMembership write persists the env value.
  const networkUrl = m.networkUrl || process.env.NETWORK_URL;
  if (!networkUrl) {
    throw new NetworkProxyError(503, 'network_url_unresolvable');
  }
  let token: string;
  try {
    token = decryptSecret(m.vendorTokenCiphertext);
  } catch (err) {
    throw new NetworkProxyError(500, `vendor_token_undecryptable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const url = `${networkUrl.replace(/\/$/, '')}${path}`;
  const raw = opts?.rawContentType !== undefined && Buffer.isBuffer(body);
  const headers: Record<string, string> = {
    'content-type': raw ? opts!.rawContentType! : 'application/json',
    authorization: `Bearer ${token}`,
    'user-agent': 'OpenPartner-Vendor/1',
  };
  if (opts?.actingVendorPartnerId) {
    // Tells the Network: this call is the vendor proxying on behalf of one
    // of its own partners. The Network resolves the Creator via
    // VendorAffiliation(vendorId, vendorPartnerId).
    headers['x-act-as-vendor-partner'] = opts.actingVendorPartnerId;
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: raw ? new Uint8Array(body as Buffer) : body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
  } catch (err) {
    // ECONNREFUSED / DNS / TLS / timeout — fetch throws bare TypeError
    // or AbortError, neither of which is a NetworkProxyError. Wrap so
    // callers' narrow catches treat it the same as a 5xx upstream and
    // don't 500 the whole user-facing request.
    const message = err instanceof Error ? err.message : String(err);
    throw new NetworkProxyError(503, `network_unreachable: ${message}`);
  }
  const text = await res.text();
  if (!res.ok) {
    // Log the full upstream response so federation_failed / similar
    // errors with a long detail field are visible in API logs without
    // having to dig through browser devtools. Status ≥400 only — 2xx
    // would be noisy.
    console.error('[network-client] upstream error', {
      method,
      path,
      status: res.status,
      body: text.length > 1000 ? `${text.slice(0, 1000)}…(truncated)` : text,
    });
    throw new NetworkProxyError(res.status, text.slice(0, 500) || `http_${res.status}`);
  }
  return text ? (JSON.parse(text) as T) : (null as unknown as T);
}

/** The header that makes a vendor-token call act as the vendor's own
 *  promoter profile (the Network's creator-auth.ts). */
export const ACTING_BRAND_PROFILE_HEADER = 'x-act-as-brand-profile';

/**
 * One call to a creator route on the Network as this brand's own promoter
 * profile (brand-profile.ts): the brand's token plus
 * ACTING_BRAND_PROFILE_HEADER. A brand profile has no sign-in of its own,
 * so this is how the brand's team works it, from the brand's portal.
 *
 * Unlike callNetwork, the Network's answer comes back as it is, refusals
 * included: the portal pages on top were written against the Network's own
 * replies. Only "can't reach it at all" throws.
 */
export async function callNetworkAsBrandProfile(
  db: Knex,
  tenantId: string,
  method: string,
  pathAndQuery: string,
  body?: unknown,
  rawContentType?: string,
): Promise<{ status: number; contentType: string; body: string }> {
  const m = await getNetworkMembership(db, tenantId);
  if (!m || !m.enabled || !m.vendorTokenCiphertext) throw new NetworkProxyError(503, 'network_not_configured');
  const networkUrl = m.networkUrl || process.env.NETWORK_URL;
  if (!networkUrl) throw new NetworkProxyError(503, 'network_url_unresolvable');
  let token: string;
  try {
    token = decryptSecret(m.vendorTokenCiphertext);
  } catch (err) {
    throw new NetworkProxyError(500, `vendor_token_undecryptable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const raw = rawContentType !== undefined && Buffer.isBuffer(body);
  const sendsBody = method !== 'GET' && method !== 'HEAD';
  let res: Response;
  try {
    res = await fetch(`${networkUrl.replace(/\/$/, '')}${pathAndQuery}`, {
      method,
      headers: {
        'content-type': raw ? rawContentType! : 'application/json',
        authorization: `Bearer ${token}`,
        'user-agent': 'OpenPartner-Vendor/1',
        [ACTING_BRAND_PROFILE_HEADER]: '1',
      },
      body: !sendsBody ? undefined : raw ? new Uint8Array(body as Buffer) : body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
  } catch (err) {
    throw new NetworkProxyError(503, `network_unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { status: res.status, contentType: res.headers.get('content-type') ?? '', body: await res.text() };
}

export class NetworkProxyError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'NetworkProxyError';
  }
}

/**
 * GET a file the Network serves this brand: a conversation image. The
 * brand's token, as callNetwork uses it, but the body comes back as bytes,
 * and only as one of CONVERSATION_IMAGE_TYPES. Anything else is an error, so
 * it can never be relayed to a browser as a page.
 */
async function fetchNetworkFile(db: Knex, tenantId: string, path: string): Promise<{ contentType: string; body: Buffer }> {
  const m = await getNetworkMembership(db, tenantId);
  if (!m || !m.enabled || !m.vendorTokenCiphertext) throw new NetworkProxyError(503, 'network_not_configured');
  const networkUrl = m.networkUrl || process.env.NETWORK_URL;
  if (!networkUrl) throw new NetworkProxyError(503, 'network_url_unresolvable');
  let token: string;
  try {
    token = decryptSecret(m.vendorTokenCiphertext);
  } catch (err) {
    throw new NetworkProxyError(500, `vendor_token_undecryptable: ${err instanceof Error ? err.message : String(err)}`);
  }
  let res: Response;
  try {
    res = await fetch(`${networkUrl.replace(/\/$/, '')}${path}`, {
      headers: { authorization: `Bearer ${token}`, 'user-agent': 'OpenPartner-Vendor/1' },
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
  } catch (err) {
    throw new NetworkProxyError(503, `network_unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    const text = await res.text();
    throw new NetworkProxyError(res.status, text.slice(0, 500) || `http_${res.status}`);
  }
  const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (!CONVERSATION_IMAGE_TYPES.includes(contentType)) throw new NetworkProxyError(502, 'unexpected_content_type');
  return { contentType, body: Buffer.from(await res.arrayBuffer()) };
}

/** GET /vendors/me/export (docs/network-protocol.md): Network rows keyed by
 *  table name, minus what is the creator's, and the creators they name as
 *  their public face. */
export interface NetworkVendorExport {
  exportedAt: string;
  vendorId: string;
  tables: Record<string, Array<Record<string, unknown>>>;
  creators: Array<{ id: string; name: string | null; handle: string | null; avatarUrl: string | null }>;
}

// Thin wrappers — they're a 1:1 with Network endpoints. Kept here so
// the route handlers stay declarative.
/** The Network's view of a brand's promoter profile (its
 *  src/brand-profile.ts BrandProfileView). */
export interface NetworkBrandProfile {
  creatorId: string;
  email: string;
  name: string;
  handle: string | null;
  avatarUrl: string | null;
  profileComplete: boolean;
  profileMissing: Array<{ field: string; label: string }>;
  active: boolean;
  createdAt: string;
}

export const networkProxy = {
  listOfferings: (db: Knex, tenantId: string) =>
    callNetwork<{ offerings: unknown[] }>(db, tenantId, 'GET', '/vendors/me/offerings'),
  createOffering: (db: Knex, tenantId: string, body: unknown) =>
    callNetwork<unknown>(db, tenantId, 'POST', '/vendors/me/offerings', body),
  updateOffering: (db: Knex, tenantId: string, id: string, body: unknown) =>
    callNetwork<unknown>(db, tenantId, 'PATCH', `/vendors/me/offerings/${encodeURIComponent(id)}`, body),
  deleteOffering: (db: Knex, tenantId: string, id: string) =>
    callNetwork<{ ok: boolean }>(db, tenantId, 'DELETE', `/vendors/me/offerings/${encodeURIComponent(id)}`),
  listRequests: (db: Knex, tenantId: string, status?: string) =>
    callNetwork<{ requests: unknown[] }>(db, tenantId, 'GET', `/vendors/me/requests${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  approveRequest: (db: Knex, tenantId: string, id: string, body: unknown) =>
    callNetwork<unknown>(db, tenantId, 'POST', `/vendors/me/requests/${encodeURIComponent(id)}/approve`, body),
  rejectRequest: (db: Knex, tenantId: string, id: string, body: unknown) =>
    callNetwork<unknown>(db, tenantId, 'POST', `/vendors/me/requests/${encodeURIComponent(id)}/reject`, body),
  whoami: (db: Knex, tenantId: string) =>
    callNetwork<{ id: string; displayName: string; status: string; partnerCount: number }>(
      db,
      tenantId,
      'GET',
      '/vendors/me',
    ),

  /** The brand's own promoter profile (brand-profile.ts): read it and
   *  create it. Working it goes through callNetworkAsBrandProfile. */
  getBrandProfile: (db: Knex, tenantId: string) =>
    callNetwork<{ profile: NetworkBrandProfile | null }>(db, tenantId, 'GET', '/vendors/me/brand-profile'),
  createBrandProfile: (
    db: Knex,
    tenantId: string,
    body: { email: string; websiteUrl?: string; country?: string; outsideOccupiedRegions?: boolean },
  ) =>
    callNetwork<{ profile: NetworkBrandProfile; created: boolean }>(db, tenantId, 'PUT', '/vendors/me/brand-profile', body),

  /** Brand-side creator discovery — search the Network's creator
   *  directory with full-text + filter params. The querystring is
   *  forwarded verbatim, so the brand UI can pass whatever Network's
   *  schema accepts (q, categories, locations, platforms, minFollowers,
   *  maxFollowers, minRevenue90d, sort, limit). */
  discoverCreators: (db: Knex, tenantId: string, querystring: string) =>
    callNetwork<{ creators: unknown[] }>(
      db,
      tenantId,
      'GET',
      `/vendors/me/discover/creators${querystring ? `?${querystring}` : ''}`,
    ),

  /** Storefront bookings (Network docs/creator-storefront.md §8): request a
   *  creator's package, pay upfront through Checkout on the creator's own
   *  Stripe account once they agree a price, approve the delivered work.
   *  Each one lives in the (creator, brand) conversation below. */
  listBookings: (db: Knex, tenantId: string, status?: string) =>
    callNetwork<{ bookings: unknown[] }>(
      db,
      tenantId,
      'GET',
      `/vendors/me/bookings${status ? `?status=${encodeURIComponent(status)}` : ''}`,
    ),
  createBooking: (db: Knex, tenantId: string, body: unknown) =>
    callNetwork<{ booking: unknown; conversationId: string }>(db, tenantId, 'POST', '/vendors/me/bookings', body),
  bookingAction: (
    db: Knex,
    tenantId: string,
    id: string,
    action: 'cancel' | 'approve' | 'recheck' | 'checkout' | 'sync' | 'track',
    body?: unknown,
  ) => callNetwork<{ booking?: unknown; url?: string }>(db, tenantId, 'POST', `/vendors/me/bookings/${encodeURIComponent(id)}/${action}`, body ?? {}),
  /** A booking's delivery dates and its draft (the Network's
   *  docs/creator-storefront.md §9): propose new dates, answer or withdraw a
   *  proposal, approve the draft or ask for changes. */
  bookingSchedule: (
    db: Knex,
    tenantId: string,
    id: string,
    action: 'schedule' | 'schedule/accept' | 'schedule/decline' | 'draft/approve' | 'draft/changes',
    body: unknown,
  ) => callNetwork<{ booking: unknown }>(db, tenantId, 'POST', `/vendors/me/bookings/${encodeURIComponent(id)}/${action}`, body),
  withdrawBookingSchedule: (db: Knex, tenantId: string, id: string) =>
    callNetwork<{ booking: unknown }>(db, tenantId, 'DELETE', `/vendors/me/bookings/${encodeURIComponent(id)}/schedule`),
  /** Continue a public storefront request as this brand (§8.4). */
  claimBooking: (db: Knex, tenantId: string, body: unknown) =>
    callNetwork<{ booking: unknown; conversationId: string }>(db, tenantId, 'POST', '/vendors/me/bookings/claim', body),

  /** A delivered booking's report, what the creator may share from it, and
   *  the brand's share links (Network docs/campaign-reports.md). */
  bookingReport: (db: Knex, tenantId: string, id: string) =>
    callNetwork<{ report: unknown }>(db, tenantId, 'GET', `/vendors/me/bookings/${encodeURIComponent(id)}/report`),
  refreshBookingReport: (db: Knex, tenantId: string, id: string) =>
    callNetwork<{ report: unknown }>(db, tenantId, 'POST', `/vendors/me/bookings/${encodeURIComponent(id)}/report/refresh`, {}),
  setBookingReportSharing: (db: Knex, tenantId: string, id: string, body: unknown) =>
    callNetwork<{ creatorShare: string | null; effective: string }>(
      db,
      tenantId,
      'PATCH',
      `/vendors/me/bookings/${encodeURIComponent(id)}/report-sharing`,
      body,
    ),
  listBookingReportShares: (db: Knex, tenantId: string, id: string) =>
    callNetwork<{ shares: unknown[] }>(db, tenantId, 'GET', `/vendors/me/bookings/${encodeURIComponent(id)}/report/shares`),
  createBookingReportShare: (db: Knex, tenantId: string, id: string, body: unknown) =>
    callNetwork<{ share: unknown; url: string }>(db, tenantId, 'POST', `/vendors/me/bookings/${encodeURIComponent(id)}/report/shares`, body),
  revokeBookingReportShare: (db: Knex, tenantId: string, id: string, shareId: string) =>
    callNetwork<{ shares: unknown[] }>(
      db,
      tenantId,
      'POST',
      `/vendors/me/bookings/${encodeURIComponent(id)}/report/shares/${encodeURIComponent(shareId)}/revoke`,
      {},
    ),
  setReportSharingDefault: (db: Knex, tenantId: string, body: unknown) =>
    callNetwork<{ defaultCreatorShare: string }>(db, tenantId, 'PATCH', '/vendors/me/report-sharing', body),

  /** Conversations with creators (§8.1). */
  listConversations: (db: Knex, tenantId: string) =>
    callNetwork<{ conversations: unknown[]; unreadTotal: number }>(db, tenantId, 'GET', '/vendors/me/conversations'),
  startConversation: (db: Knex, tenantId: string, body: unknown) =>
    callNetwork<{ conversationId: string; message: unknown }>(db, tenantId, 'POST', '/vendors/me/conversations', body),
  getConversation: (db: Knex, tenantId: string, id: string, before?: string) =>
    callNetwork<unknown>(
      db,
      tenantId,
      'GET',
      `/vendors/me/conversations/${encodeURIComponent(id)}${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    ),
  postConversationMessage: (db: Knex, tenantId: string, id: string, body: unknown) =>
    callNetwork<{ message: unknown }>(db, tenantId, 'POST', `/vendors/me/conversations/${encodeURIComponent(id)}/messages`, body),
  /** A ticket for the conversation's live socket, plus the socket's URL on
   *  this brand's Network (the browser opens it directly). */
  conversationRealtime: async (db: Knex, tenantId: string, id: string, body: { authorName?: string }) => {
    const ticket = await callNetwork<{ ticket: string; expiresAt: string }>(
      db,
      tenantId,
      'POST',
      `/vendors/me/conversations/${encodeURIComponent(id)}/realtime`,
      body,
    );
    const m = await getNetworkMembership(db, tenantId);
    return { ...ticket, url: realtimeSocketUrl(m?.networkUrl || process.env.NETWORK_URL || '') };
  },
  /** An image to send in the conversation (the raw file) → { attachment }. */
  uploadConversationAttachment: (db: Knex, tenantId: string, id: string, image: Buffer, contentType: string) =>
    callNetwork<{ attachment: unknown }>(db, tenantId, 'POST', `/vendors/me/conversations/${encodeURIComponent(id)}/attachments`, image, {
      rawContentType: contentType,
    }),
  /** An image's file, for the brand's portal to show. */
  conversationAttachmentFile: (db: Knex, tenantId: string, id: string, attachmentId: string) =>
    fetchNetworkFile(db, tenantId, `/vendors/me/conversations/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`),
  /** All of the above the Network holds for this brand: its conversations,
   *  their messages, and its bookings with their payment records, for the
   *  workspace export (export.ts exportNetwork). Also while the membership
   *  is switched off: the records are still there, and still the brand's. */
  exportVendorData: (db: Knex, tenantId: string) =>
    callNetwork<NetworkVendorExport>(db, tenantId, 'GET', '/vendors/me/export', undefined, { evenIfDisabled: true }),

  /** Invite a creator to apply to one of this vendor's offerings.
   *  Network mints an OfferingInvitation + emails the creator a
   *  deeplink. Idempotent per (offering, creator) — re-inviting the
   *  same creator refreshes the token + expiry. */
  inviteCreator: (db: Knex, tenantId: string, offeringId: string, body: { creatorId: string; message?: string }) =>
    callNetwork<{ ok: true; expiresAt: string }>(
      db,
      tenantId,
      'POST',
      `/vendors/me/offerings/${encodeURIComponent(offeringId)}/invitations`,
      body,
    ),

  // Billing — same pattern (vendor token held server-side, portal can't
  // hit Stripe directly). Forwards body straight through; the Network's
  // route does all validation.
  getBilling: (db: Knex, tenantId: string) =>
    callNetwork<{
      billingRequired: boolean;
      bundledWithMainPlan: boolean;
      /** When this self-hosted vendor must be paying by (null = not yet
       *  required), and whether it's on hold for not paying. */
      requiredFrom?: string | null;
      billingHold?: boolean;
      subscriptionStatus: string | null;
      stripeCustomerId: string | null;
      stripeSubscriptionId: string | null;
      currentPeriodEnd: string | null;
      networkPriceConfigured: boolean;
      networkUsagePriceConfigured: boolean;
      billingEnabled: boolean;
    }>(db, tenantId, 'GET', '/vendors/me/billing'),

  createCheckout: (db: Knex, tenantId: string, body: { successUrl: string; cancelUrl: string }) =>
    callNetwork<{ url: string }>(db, tenantId, 'POST', '/vendors/me/billing/checkout', body),

  openPortal: (db: Knex, tenantId: string, body: { returnUrl: string }) =>
    callNetwork<{ url: string }>(db, tenantId, 'POST', '/vendors/me/billing/portal', body),

  // Account deletion lifecycle. delete uses the tenant's vendorToken so
  // the call is naturally scoped to "this vendor"; restore goes through
  // the admin endpoint because by that point the vendorToken is gone.
  deleteVendor: (db: Knex, tenantId: string) =>
    callNetwork<{ ok: boolean }>(db, tenantId, 'POST', '/vendors/me/delete'),

  // The creator index (openpartner-network docs/creator-index.md §4, §5):
  // creators not on OpenPartner yet. The caller adds `creatorIndex=1` (or
  // `creatorIndex: true`) only for brands on Flex or Enterprise; the
  // Network honours it from hosted instances only.
  searchIndexedCreators: (db: Knex, tenantId: string, querystring: string) =>
    callNetwork<{ creators: unknown[]; nextCursor: string | null; total: number }>(
      db,
      tenantId,
      'GET',
      `/vendors/me/discover/indexed-creators?${querystring}`,
    ),
  getIndexedCreator: (db: Knex, tenantId: string, id: string) =>
    callNetwork<{ creator: unknown }>(db, tenantId, 'GET', `/vendors/me/discover/indexed-creators/${encodeURIComponent(id)}?creatorIndex=1`),
  createCreatorInvite: (db: Knex, tenantId: string, body: unknown) =>
    callNetwork<{ invite: unknown }>(db, tenantId, 'POST', '/vendors/me/creator-invites', body),
  listCreatorInvites: (db: Knex, tenantId: string) =>
    callNetwork<{ invites: unknown[] }>(db, tenantId, 'GET', '/vendors/me/creator-invites'),
  withdrawCreatorInvite: (db: Knex, tenantId: string, id: string) =>
    callNetwork<null>(db, tenantId, 'DELETE', `/vendors/me/creator-invites/${encodeURIComponent(id)}`),
};

/**
 * Platform-operator moderation calls, authenticated with the Network's
 * ADMIN_API_KEY (we hold it as NETWORK_ADMIN_API_KEY). These are how a
 * brand-level takedown in the /platform ops console reaches the marketplace:
 * a suspended Vendor's offerings are excluded from GET /offerings and its
 * detail pages 404 (the Network already filters `Vendor.status='active'`),
 * and its vendorToken stops working.
 *
 * Best-effort by contract — callers log and continue. A brand must still go
 * dark locally even if the Network is unreachable; the operator can re-run
 * the action to retry the propagation.
 */
/** A non-2xx from a Network admin call. `code` is the Network's `{ error }`
 *  when it sent one (e.g. 'profile_complete'), so the ops console can show
 *  the actual reason instead of a status line. */
export class NetworkAdminError extends Error {
  constructor(
    message: string,
    public status: number,
    public code: string | null,
  ) {
    super(message);
    this.name = 'NetworkAdminError';
  }
}

async function callNetworkAdmin<T = void>(
  networkUrl: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 10_000,
): Promise<T> {
  const adminKey = process.env.NETWORK_ADMIN_API_KEY;
  if (!adminKey) throw new Error('NETWORK_ADMIN_API_KEY not set — cannot moderate on the Network');
  const url = `${networkUrl.replace(/\/$/, '')}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      ...extraHeaders,
      'content-type': 'application/json',
      authorization: `Bearer ${adminKey}`,
      'user-agent': 'OpenPartner-Vendor/1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    let code: string | null = null;
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === 'string') code = parsed.error;
    } catch {
      /* non-JSON error body */
    }
    throw new NetworkAdminError(`network admin call failed (${res.status}): ${text.slice(0, 300)}`, res.status, code);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

/** The public storefront request behind an emailed link (Network
 *  docs/creator-storefront.md §8.4), including the address it was sent to.
 *  Admin key: only this server reads it, for the booking-claim landing
 *  page and to create a brand for that address. */
export interface BookingClaimPreview {
  creator: { id: string; name: string; handle: string | null; avatarUrl: string | null };
  packageTitle: string | null;
  contactName: string;
  contactEmail: string;
  company: string | null;
  website: string | null;
  brief: string;
  budgetNote: string | null;
  expiresAt: string;
}

export async function previewBookingClaim(networkUrl: string, token: string): Promise<BookingClaimPreview> {
  return callNetworkAdmin<BookingClaimPreview>(networkUrl, 'POST', '/bookings/preview', { token });
}

/** Ops console: the booking fee self-hosted brands pay (hosted brands pay
 *  their plan's rate, bookingFeeBpsFor). */
export async function getNetworkBookingFee(networkUrl: string): Promise<{ settings: { defaultBps: number }; maxBps: number; defaultBps: number }> {
  return callNetworkAdmin(networkUrl, 'GET', '/admin/booking-fee');
}

export async function setNetworkBookingFee(
  networkUrl: string,
  body: { defaultBps: number; updatedByEmail?: string },
): Promise<{ settings: { defaultBps: number } }> {
  return callNetworkAdmin(networkUrl, 'PUT', '/admin/booking-fee', body);
}

/** Ops console: when self-hosted brands must be paying for Network access
 *  (openpartner-network selfhost-billing.ts). Null requiredFrom = gate off. */
export interface SelfHostedNetworkBilling {
  settings: { requiredFrom: string | null; graceDays: number };
  updatedAt: string | null;
  vendors: { listed: number; paying: number; held: number };
}

export async function getSelfHostedNetworkBilling(
  networkUrl: string,
): Promise<SelfHostedNetworkBilling & { maxGraceDays: number; updatedByEmail: string | null }> {
  return callNetworkAdmin(networkUrl, 'GET', '/admin/self-hosted-billing');
}

/** Saving runs the Network's sweep at once: deadline notices go out, or
 *  holds land, as the response's `sweep` counts. */
export async function setSelfHostedNetworkBilling(
  networkUrl: string,
  body: { requiredFrom: string | null; graceDays: number; updatedByEmail?: string },
): Promise<SelfHostedNetworkBilling & { sweep: { noticed: number; held: number; released: number } }> {
  return callNetworkAdmin(networkUrl, 'PUT', '/admin/self-hosted-billing', body);
}

/** The platform-level Network origin. Creator moderation is cross-tenant, so
 *  it uses the env URL rather than any one brand's membership Config. */
export function platformNetworkUrl(): string | null {
  const v = (process.env.NETWORK_URL ?? '').trim();
  return v.length > 0 ? v : null;
}

/** Where a browser opens a conversation's live socket on this Network:
 *  https://network.openpartner.dev/api → wss://network.openpartner.dev/api/realtime. */
export function realtimeSocketUrl(networkUrl: string): string | null {
  const base = networkUrl.trim().replace(/\/$/, '');
  if (!/^https?:\/\//i.test(base)) return null;
  return `${base.replace(/^http/i, 'ws')}/realtime`;
}

// ---------- Creator "Continue with Google" (docs/creator-sign-in.md) ----------
//
// routes/google-auth.ts has verified the address with Google. The Network
// hands back the token its sign-in email would have carried (the signup
// confirmation's, for a new creator), and the browser redeems it at
// /creators/verify through the creator-portal proxy — so the session, the
// country check and takedowns stay the Network's. The browser's address
// rides along, signed, for the Network's country checks, as on every
// proxied creator request.

function creatorClientIpHeader(clientIp: string | null | undefined): Record<string, string> {
  const key = process.env.NETWORK_ADMIN_API_KEY;
  return key && clientIp ? { [CLIENT_IP_HEADER]: signClientIp(clientIp, key) } : {};
}

/** A sign-in token for the creator with this verified address. Throws
 *  NetworkAdminError: code 'no_creator' (404) when there's none — the
 *  Network never creates one here — 'creator_not_active', or a country
 *  refusal. */
export async function adminCreatorSigninToken(networkUrl: string, email: string, clientIp: string | null | undefined): Promise<string> {
  const r = await callNetworkAdmin<{ token: string }>(
    networkUrl,
    'POST',
    '/admin/creators/signin-token',
    { email },
    creatorClientIpHeader(clientIp),
  );
  return r.token;
}

export interface AdminCreatorSignupInput {
  /** Verified by Google — never taken from the browser. */
  email: string;
  name: string;
  handle?: string;
  country: string;
  outsideOccupiedRegions?: boolean;
}

/** Create the creator for a Google-verified address (the Network accepts a
 *  signup without its confirmation email only over this admin key) and
 *  return the token to sign them in with. Throws NetworkAdminError code
 *  'creator_exists' (409, no token) when the address already has one. */
export async function adminCreatorSignup(
  networkUrl: string,
  input: AdminCreatorSignupInput,
  clientIp: string | null | undefined,
): Promise<{ token: string }> {
  return callNetworkAdmin<{ token: string }>(
    networkUrl,
    'POST',
    '/admin/creators/signup',
    { ...input },
    creatorClientIpHeader(clientIp),
  );
}

/** Suspend the brand's Vendor on the Network — pulls every offering it has
 *  published off the marketplace immediately. */
export async function adminSuspendVendor(networkUrl: string, vendorId: string, reason: string): Promise<void> {
  await callNetworkAdmin(networkUrl, 'POST', `/admin/vendors/${encodeURIComponent(vendorId)}/suspend`, { reason });
}

/** Undo adminSuspendVendor — the brand's offerings become listable again
 *  (subject to their own published flags). The Network only reactivates a
 *  SUSPENDED vendor; anything else 404s. */
export async function adminReactivateVendor(networkUrl: string, vendorId: string): Promise<void> {
  await callNetworkAdmin(networkUrl, 'POST', `/admin/vendors/${encodeURIComponent(vendorId)}/reactivate`, {});
}

// ---------- Marketplace featured placement (platform-ops console) ----------
//
// The Network decides what the marketplace lists, so featured placement is a
// field on its Vendor (a brand) and Offering (one program) rows, ranked in
// one order. The public /marketplace page renders them in their own section.
// The console reads state from adminListVendors.

/** One featured placement: a brand (Network vendor id) or a single program
 *  (Network offering id). */
export interface FeaturedItem {
  kind: 'brand' | 'program';
  id: string;
  until: string | null;
}

/** Replace the featured list. Order is display order; anything left out is
 *  unfeatured. Throws NetworkAdminError `vendor_not_found` or
 *  `offering_not_found` on an unknown id. */
export async function adminSetFeatured(networkUrl: string, items: FeaturedItem[]): Promise<void> {
  await callNetworkAdmin(networkUrl, 'PUT', '/admin/featured', { items });
}

/** Mirrors Tenant.approvalStatus onto the Network's Vendor.reviewStatus. */
export type VendorReviewStatus = 'pending' | 'approved' | 'rejected';

/** Push the brand's approval decision to the Network. Only reviewStatus=
 *  'approved' vendors are discoverable, so this is what lists (or hides) a
 *  brand's marketplace offerings. Idempotent on the Network side. */
export async function adminSetVendorReview(
  networkUrl: string,
  vendorId: string,
  status: VendorReviewStatus,
  reason?: string | null,
  opts: {
    /** Have the Network email the vendor the decision (operator decisions on
     *  self-serve vendors; brand approval sends its own email instead). */
    notifyVendor?: boolean;
  } = {},
): Promise<{ changed?: boolean; notified?: boolean }> {
  const res = await callNetworkAdmin<{ changed?: boolean; notified?: boolean } | undefined>(
    networkUrl,
    'POST',
    `/admin/vendors/${encodeURIComponent(vendorId)}/review`,
    {
      status,
      ...(reason ? { reason: reason.slice(0, 500) } : {}),
      ...(opts.notifyVendor ? { notifyVendor: true } : {}),
    },
  );
  return res ?? {};
}

/** One vendor in the Network's review queue (GET /admin/vendor-review). */
export interface NetworkVendorReviewEntry {
  id: string;
  displayName: string;
  logoUrl: string | null;
  instanceUrl: string;
  tier: 'hosted' | 'self_hosted';
  /** Credential liveness: 'pending' = onboarding email not verified yet. */
  status: string;
  contactEmail: string;
  contactName: string | null;
  partnerCount: number;
  lastHeartbeatAt: string | null;
  suspensionReason: string | null;
  reviewStatus: VendorReviewStatus;
  reviewedAt: string | null;
  reviewReason: string | null;
  /** Self-hosted Network billing (openpartner-network selfhost-billing.ts).
   *  Absent from a Network that predates it. */
  subscriptionStatus?: string | null;
  billingHoldAt?: string | null;
  createdAt: string;
  offeringCount: number;
  publishedOfferingCount: number;
  /** Most recent first, capped. Text only — never render productUrl as a link. */
  offerings: Array<{
    id: string;
    title: string;
    description: string | null;
    productUrl: string;
    published: boolean;
    createdAt: string;
  }>;
}

export async function adminVendorReviewQueue(networkUrl: string): Promise<NetworkVendorReviewEntry[]> {
  const res = await callNetworkAdmin<{ vendors: NetworkVendorReviewEntry[] }>(networkUrl, 'GET', '/admin/vendor-review');
  return res.vendors ?? [];
}

export interface NetworkVendorSummary {
  id: string;
  instanceUrl: string;
  status: string;
  /** Absent on a Network that predates the review gate. */
  reviewStatus?: VendorReviewStatus;
  displayName?: string;
  logoUrl?: string | null;
  partnerCount?: number;
  createdAt?: string;
  /** Featured placement — absent on a Network that predates it. Null = not
   *  featured; lower ranks list first. */
  featuredRank?: number | null;
  /** ISO end of the placement; null = no end date. */
  featuredUntil?: string | null;
  publishedOfferingCount?: number;
  /** Its published programs, and any featured one that no longer is.
   *  Absent on a Network that predates featuring a single program. */
  offerings?: Array<{
    id: string;
    title: string;
    logoUrl: string | null;
    published: boolean;
    featuredRank: number | null;
    featuredUntil: string | null;
  }>;
}

export async function adminListVendors(networkUrl: string): Promise<NetworkVendorSummary[]> {
  const res = await callNetworkAdmin<{ vendors: NetworkVendorSummary[] }>(networkUrl, 'GET', '/admin/vendors');
  return res.vendors ?? [];
}

// ---------- Creator moderation (platform-ops console) ----------
//
// Creators/partners are Network-owned — a creator is one identity across
// every brand, so blocking one is a NETWORK-level act, not a per-tenant one
// (a brand revoking a partner from its own roster is the separate,
// tenant-scoped POST /partners/:id/revoke). These wrap the Network's
// ADMIN_API_KEY-gated /admin/creators endpoints.

export interface NetworkCreatorSummary {
  id: string;
  email: string;
  name: string;
  handle: string | null;
  status: 'active' | 'suspended' | 'blocked';
  avatarUrl: string | null;
  bio: string | null;
  categories: string[];
  blockedAt: string | null;
  blockedReason: string | null;
  blockedByEmail: string | null;
  lastSignInAt: string | null;
  createdAt: string;
  affiliationCount: number;
  platformCount: number;
  /** False when the creator hasn't met the discovery bar (avatar + bio +
   *  category + a connected platform) — they're hidden from the marketplace
   *  until they do. */
  profileComplete: boolean;
  profileMissing: Array<{ field: string; label: string }>;
  /** Profile-completion reminders sent so far (absent on an older Network). */
  remindersSent?: number;
  lastRemindedAt?: string | null;
  /** Set when the creator unsubscribed from reminder emails. */
  emailOptOutAt?: string | null;
  /** Storefront imports refused because another account holds the page
   *  (the Network's docs/creator-storefront.md §7.3). Absent on an older
   *  Network. */
  importConflicts?: NetworkImportConflict[];
  // ---- Creator review (the Network's creator-review.ts). All absent on a
  // Network that predates the review gate. ----
  /** Shown to brands and the public only once 'approved' (and complete). */
  reviewStatus?: CreatorReviewStatus;
  /** Which half of the pending queue they're in; null when in neither.
   *  Absent on a Network that doesn't split it. */
  reviewQueue?: CreatorReviewQueue | null;
  reviewedAt?: string | null;
  /** The operator's internal note on the last decision. */
  reviewReason?: string | null;
  reviewedByEmail?: string | null;
  /** When the creator last changed their profile; compare with
   *  lastMessageAt for "edited since your message". */
  profileUpdatedAt?: string;
  /** Their platforms, for the reviewer to read (text, never links). */
  platforms?: Array<{
    platform: string;
    handle: string;
    profileUrl: string | null;
    followerCount: number | null;
    verified: boolean;
  }>;
  messageCount?: number;
  unreadMessageCount?: number;
  lastMessageAt?: string | null;
}

export type CreatorReviewStatus = 'pending' | 'approved' | 'rejected';

/** The Network's creator-review.ts reviewQueueOf: 'never_signed_in' is a
 *  pending creator with no session yet and an unfinished profile. */
export type CreatorReviewQueue = 'review' | 'never_signed_in';

/** An operator's message to a creator, as the ops console sees it. */
export interface NetworkCreatorMessage {
  id: string;
  body: string;
  sentByEmail: string | null;
  createdAt: string;
  /** Null when it wasn't emailed (asked not to, or the send failed). */
  emailedAt: string | null;
  /** When the creator marked it read in their portal. */
  readAt: string | null;
}

export interface NetworkImportConflict {
  source: string;
  /** The page's id on the source, e.g. the Passionfroot slug. */
  sourceKey: string;
  /** The claim ops can release; null once it's gone. */
  claimId: string | null;
  /** 'refused': this creator tried; 'claimant': this creator holds the page. */
  role: 'refused' | 'claimant';
  otherCreatorId: string | null;
  otherEmail: string | null;
  attempts: number;
  lastAttemptAt: string;
}

/** `review` narrows to one review state; `complete` to complete profiles
 *  (with review 'pending': the creators ready for review); `queue` to one
 *  half of the pending queue. A Network that predates one ignores it. */
export async function adminListCreators(
  networkUrl: string,
  opts: { review?: CreatorReviewStatus; complete?: boolean; queue?: CreatorReviewQueue } = {},
): Promise<NetworkCreatorSummary[]> {
  const body = await callNetworkAdmin<{ creators: NetworkCreatorSummary[] }>(
    networkUrl,
    'GET',
    `/admin/creators?limit=500${opts.review ? `&review=${opts.review}` : ''}${opts.complete ? '&complete=true' : ''}${opts.queue ? `&queue=${opts.queue}` : ''}`,
  );
  return body.creators ?? [];
}

/** Record an operator decision on a creator. Idempotent on the Network;
 *  `notifyCreator` emails the outcome (approved/rejected, on a change). */
export async function adminSetCreatorReview(
  networkUrl: string,
  creatorId: string,
  decision: {
    status: CreatorReviewStatus;
    reason: string | null;
    reviewedByEmail: string;
    notifyCreator: boolean;
    replyTo: string | null;
  },
): Promise<{ reviewStatus: CreatorReviewStatus; changed: boolean; notified: boolean }> {
  return callNetworkAdmin(networkUrl, 'POST', `/admin/creators/${encodeURIComponent(creatorId)}/review`, {
    status: decision.status,
    ...(decision.reason ? { reason: decision.reason } : {}),
    reviewedByEmail: decision.reviewedByEmail,
    notifyCreator: decision.notifyCreator,
    ...(decision.replyTo ? { replyTo: decision.replyTo } : {}),
  });
}

/** Send a creator a message: shown in their portal, emailed when `email`.
 *  A retry with the same `idempotencyKey` returns the first send
 *  (`replayed`) instead of messaging the creator twice. */
export async function adminSendCreatorMessage(
  networkUrl: string,
  creatorId: string,
  msg: { body: string; sentByEmail: string; email: boolean; replyTo: string | null; idempotencyKey: string | null },
): Promise<{ message: NetworkCreatorMessage; emailed: boolean; replayed?: boolean }> {
  return callNetworkAdmin(networkUrl, 'POST', `/admin/creators/${encodeURIComponent(creatorId)}/messages`, {
    body: msg.body,
    sentByEmail: msg.sentByEmail,
    email: msg.email,
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
    ...(msg.idempotencyKey ? { idempotencyKey: msg.idempotencyKey } : {}),
  });
}

export async function adminListCreatorMessages(networkUrl: string, creatorId: string): Promise<NetworkCreatorMessage[]> {
  const body = await callNetworkAdmin<{ messages: NetworkCreatorMessage[] }>(
    networkUrl,
    'GET',
    `/admin/creators/${encodeURIComponent(creatorId)}/messages`,
  );
  return body.messages ?? [];
}

export async function adminBlockCreator(
  networkUrl: string,
  creatorId: string,
  reason: string,
  blockedByEmail: string,
): Promise<void> {
  await callNetworkAdmin(networkUrl, 'POST', `/admin/creators/${encodeURIComponent(creatorId)}/block`, {
    reason,
    blockedByEmail,
  });
}

export async function adminUnblockCreator(networkUrl: string, creatorId: string): Promise<void> {
  await callNetworkAdmin(networkUrl, 'POST', `/admin/creators/${encodeURIComponent(creatorId)}/unblock`, {});
}

/** Release a storefront import claim so another account can import the
 *  page. Returns what was released. */
export async function adminReleaseStorefrontImport(
  networkUrl: string,
  claimId: string,
): Promise<{ source: string; sourceKey: string; creatorId: string }> {
  const body = await callNetworkAdmin<{ released: { source: string; sourceKey: string; creatorId: string } }>(
    networkUrl,
    'DELETE',
    `/admin/storefront-imports/${encodeURIComponent(claimId)}`,
  );
  return body.released;
}

// ---------- Country access (platform-ops console) ----------
//
// One list for both services: the operator edits it in the ops console and
// we push it to the Network, which keeps its own copy for creators (and its
// sanctions defaults until the first push). See country-access-sync.ts.

export interface NetworkCountryAccessSettings {
  enforce: boolean;
  blocked: Array<{ code: string; basis: 'sanctions' | 'policy' }>;
}

export interface NetworkCountryAccess {
  settings: NetworkCountryAccessSettings;
  /** When we last pushed the list; null = never, and the Network applies
   *  its sanctions defaults. */
  syncedAt: string | null;
  updatedByEmail: string | null;
  /** Creators from before the Network asked where they're based. */
  creatorsWithoutCountry?: number;
}

export async function adminGetCountryAccess(networkUrl: string): Promise<NetworkCountryAccess> {
  return callNetworkAdmin<NetworkCountryAccess>(networkUrl, 'GET', '/admin/country-access');
}

/** Full replace of the Network's copy. */
export async function adminSetCountryAccess(
  networkUrl: string,
  settings: NetworkCountryAccessSettings,
  updatedByEmail: string | null,
): Promise<{ settings: NetworkCountryAccessSettings; syncedAt: string | null }> {
  return callNetworkAdmin(networkUrl, 'PUT', '/admin/country-access', {
    enforce: settings.enforce,
    blocked: settings.blocked.map((b) => ({ code: b.code, basis: b.basis })),
    ...(updatedByEmail ? { updatedByEmail } : {}),
  });
}

// ---------- Creator profile-completion reminders ----------
//
// The Network owns creators, their completeness rules, the sent log and the
// unsubscribe flow; openpartner only decides WHEN a sweep runs (its
// scheduler + the operator switch in the ops console) and offers a manual
// send. See the Network's src/creator-reminders.ts.

export interface CreatorReminderPreview {
  creatorId: string;
  email: string;
  name: string;
  step: number;
  missing: string[];
}

export interface CreatorReminderRunResult {
  dryRun: boolean;
  eligible: CreatorReminderPreview[];
  sent: number;
  failed: number;
}

export async function adminRunCreatorReminders(
  networkUrl: string,
  opts: { dryRun: boolean; limit?: number },
): Promise<CreatorReminderRunResult> {
  return callNetworkAdmin<CreatorReminderRunResult>(networkUrl, 'POST', '/admin/creator-reminders/run', {
    dryRun: opts.dryRun,
    ...(opts.limit ? { limit: opts.limit } : {}),
    // The public base the Network should put in unsubscribe links — the
    // same URL we reach it on, including any ingress path prefix.
    publicUrl: networkUrl,
  });
}

// The storefront nudge: one email to creators a week in with no open
// storefront. Same split as the profile reminders. See the Network's
// src/storefront-nudge.ts.

export interface StorefrontNudgePreview {
  creatorId: string;
  email: string;
  name: string;
  handle: string | null;
  /** Their biggest channel, when it has 1,000 or more followers. */
  audience: { platform: string; count: number } | null;
  /** Packages saved, drafts included, and how many are published. */
  packages: number;
  publishedPackages: number;
  bookingsOpen: boolean;
  paymentsReady: boolean;
}

export interface StorefrontNudgeRunResult {
  dryRun: boolean;
  eligible: StorefrontNudgePreview[];
  sent: number;
  failed: number;
}

/** Creators per run. The Network sends one at a time, so this keeps a run
 *  well inside the timeout below; the rest go out the next day. */
const STOREFRONT_NUDGE_RUN_LIMIT = 100;

export async function adminRunStorefrontNudge(
  networkUrl: string,
  opts: { dryRun: boolean },
): Promise<StorefrontNudgeRunResult> {
  return callNetworkAdmin<StorefrontNudgeRunResult>(
    networkUrl,
    'POST',
    '/admin/storefront-nudge/run',
    { dryRun: opts.dryRun, limit: STOREFRONT_NUDGE_RUN_LIMIT, publicUrl: networkUrl },
    {},
    // A run's sends happen before the Network answers.
    90_000,
  );
}

// ---------- Creator index ops (openpartner-network docs/creator-index.md §6) ----------

export interface CreatorIndexSettings {
  enabled: boolean;
  invitesEnabled: boolean;
  /** Ops can send the "claim your profile" outreach email. Optional: a
   *  Network that predates it doesn't send it. */
  outreachEnabled?: boolean;
  /** How batches send it. Optional: an older Network doesn't send it. */
  outreachStyle?: OutreachStyle;
  monthlyBudgetUsd: number;
  /** Members' Instagram and TikTok reads. Optional: an older Network
   *  doesn't send it. */
  memberStatsBudgetUsd?: number;
  minFollowers: number;
  /** Too big to need OpenPartner: not listed or emailed. Null: no cap.
   *  Optional: an older Network doesn't send it. */
  maxFollowers?: number | null;
  /** Kept in the index but hidden over it: not shown to brands or emailed.
   *  Null: none. Optional: an older Network doesn't send it. */
  hideOverFollowers?: number | null;
  minPostsPer30d: number;
  refreshDays: number;
  excludedCountries: string[];
  hiddenRegions: string[];
  seedQueries: string[];
  /** Where each seed query is searched. Optional so an older Network's
   *  answer still reads. */
  discoverySources?: { storefronts: boolean; sponsorPages: boolean; mediaKits?: boolean; people: boolean; creatorDatabase?: boolean; newsletters?: boolean };
  /** Creators the creator database source takes per Discover run. */
  creatorDatabasePerRun?: number;
  /** Keep only creators who already take partnerships. */
  requirePartnershipSignal?: boolean;
  /** Profiles read at the same time (1–20). */
  readConcurrency?: number;
  /** Paid address lookups when a creator published none. */
  contactEnrichment?: { creatorData: boolean; ownDomain: boolean };
  classifierModel: string;
}

export interface StoredCreatorIndexSettings {
  settings: CreatorIndexSettings;
  defaults: CreatorIndexSettings;
  classifierModels: string[];
  updatedAt: string | null;
  updatedByEmail: string | null;
  /** Which of the Network's data sources have credentials, by its own names. */
  configured: Record<string, boolean>;
  /** The mailbox the outreach email goes from, if the Network has one. */
  outreachMailer?: NetworkMailbox;
  /** The mailbox brands' invites go from: never the outreach one. */
  inviteMailer?: NetworkMailbox;
  /** Whether a mailbox can be connected by Microsoft sign-in. */
  mailboxOAuth?: boolean;
}

/** One of the creator index's mailboxes on the Network. `via` and
 *  `connection` are missing from a Network that predates connections. */
export interface NetworkMailbox {
  configured: boolean;
  from: string | null;
  via?: 'microsoft_account' | 'graph_app' | 'smtp' | 'console' | null;
  connection?: NetworkMailboxConnection | null;
}

export interface NetworkMailboxConnection {
  /** 'lost': Microsoft refused the refresh token; nothing is sent from the
   *  mailbox until it's reconnected or disconnected. */
  status: 'connected' | 'lost';
  account: string;
  accountName: string | null;
  sendAs: string | null;
  sendAsName: string | null;
  connectedAt: string;
  connectedByEmail: string;
  lastRefreshedAt: string | null;
  lostAt: string | null;
  lostReason: string | null;
}

export type NetworkMailboxKind = 'outreach' | 'invite';

/** Both mailboxes, for the lost-connection alert. */
export async function adminGetMailboxes(
  networkUrl: string,
): Promise<{ oauthAvailable: boolean; outreach: NetworkMailbox; invite: NetworkMailbox }> {
  return callNetworkAdmin(networkUrl, 'GET', '/admin/mailboxes');
}

/** Start a Microsoft sign-in for one mailbox. The Network keeps the state
 *  and the PKCE verifier; Microsoft sends the browser back to redirectUri. */
export async function adminStartMailboxConnect(
  networkUrl: string,
  kind: NetworkMailboxKind,
  body: { redirectUri: string; startedByEmail: string; sendAs?: string | null },
): Promise<{ authorizeUrl: string; expiresAt: string }> {
  return callNetworkAdmin(networkUrl, 'POST', `/admin/mailboxes/${kind}/connect`, body);
}

/** Hand the Network the code Microsoft redirected with; it exchanges it and
 *  keeps the tokens. */
export async function adminCompleteMailboxConnect(
  networkUrl: string,
  body: { state: string; code: string; completedByEmail: string },
): Promise<{ kind: NetworkMailboxKind; mailbox: NetworkMailbox }> {
  return callNetworkAdmin(networkUrl, 'POST', '/admin/mailboxes/connect/complete', body, {}, 20_000);
}

export async function adminSetMailboxSendAs(
  networkUrl: string,
  kind: NetworkMailboxKind,
  sendAs: string | null,
): Promise<{ kind: NetworkMailboxKind; mailbox: NetworkMailbox }> {
  return callNetworkAdmin(networkUrl, 'PUT', `/admin/mailboxes/${kind}/send-as`, { sendAs });
}

export async function adminDisconnectMailbox(
  networkUrl: string,
  kind: NetworkMailboxKind,
): Promise<{ kind: NetworkMailboxKind; removed: boolean; mailbox: NetworkMailbox }> {
  return callNetworkAdmin(networkUrl, 'DELETE', `/admin/mailboxes/${kind}`);
}

export async function adminGetCreatorIndexSettings(networkUrl: string): Promise<StoredCreatorIndexSettings> {
  return callNetworkAdmin<StoredCreatorIndexSettings>(networkUrl, 'GET', '/admin/creator-index/settings');
}

export async function adminSetCreatorIndexSettings(
  networkUrl: string,
  settings: CreatorIndexSettings & { updatedByEmail?: string },
): Promise<{ settings: CreatorIndexSettings; updatedAt: string | null; updatedByEmail: string | null; visibilityChanged: number }> {
  return callNetworkAdmin(networkUrl, 'PUT', '/admin/creator-index/settings', { ...settings });
}

/** The Network's rate table and calculator limits (its
 *  docs/rate-suggestions.md §8). Opaque here: the Network normalises it,
 *  and the ops console edits it. */
export interface NetworkRatesState {
  settings: Record<string, unknown>;
  defaults: Record<string, unknown>;
  updatedAt: string | null;
  updatedByEmail: string | null;
  spend: { todayUsd: number; monthUsd: number; youtubeToday: number };
}

export async function adminGetRates(networkUrl: string): Promise<NetworkRatesState> {
  return callNetworkAdmin<NetworkRatesState>(networkUrl, 'GET', '/admin/rates');
}

export async function adminSetRates(
  networkUrl: string,
  body: { settings: Record<string, unknown>; updatedByEmail?: string },
): Promise<NetworkRatesState> {
  return callNetworkAdmin<NetworkRatesState>(networkUrl, 'PUT', '/admin/rates', body);
}

export async function adminCreatorIndexStats(networkUrl: string): Promise<Record<string, unknown>> {
  return callNetworkAdmin<Record<string, unknown>>(networkUrl, 'GET', '/admin/creator-index/stats');
}

export async function adminSearchIndexedCreators(networkUrl: string, querystring: string): Promise<{ creators: unknown[]; total?: number; nextCursor?: string | null }> {
  return callNetworkAdmin<{ creators: unknown[]; total?: number; nextCursor?: string | null }>(networkUrl, 'GET', `/admin/creator-index/creators${querystring ? `?${querystring}` : ''}`);
}

export async function adminGetIndexedCreator(networkUrl: string, id: string): Promise<{ creator: unknown; invites: Record<string, number> }> {
  return callNetworkAdmin(networkUrl, 'GET', `/admin/creator-index/creators/${encodeURIComponent(id)}`);
}

export async function adminRemoveIndexedCreator(networkUrl: string, id: string): Promise<void> {
  return callNetworkAdmin<void>(networkUrl, 'DELETE', `/admin/creator-index/creators/${encodeURIComponent(id)}`);
}

/** Hide or unhide the creators ticked, or everyone the list's filters match. */
export async function adminHideIndexedCreators(
  networkUrl: string,
  body: { hidden: boolean; ids?: string[]; match?: Record<string, unknown> },
): Promise<{ changed: number }> {
  return callNetworkAdmin(networkUrl, 'POST', '/admin/creator-index/creators/hidden', body);
}

/** Block a domain: no index email to anyone there, and their listings go
 *  (the Network's creator-index/blocked-domains.ts). It reads every stored
 *  address to find them, so it gets longer than most calls. */
export async function adminBlockIndexDomain(networkUrl: string, domain: string): Promise<{ domain: string; alreadyBlocked: boolean; removed: number }> {
  return callNetworkAdmin(networkUrl, 'POST', '/admin/creator-index/blocked-domains', { domain }, {}, 30_000);
}

export async function adminUnblockIndexDomain(networkUrl: string, domain: string): Promise<void> {
  return callNetworkAdmin<void>(networkUrl, 'DELETE', `/admin/creator-index/blocked-domains/${encodeURIComponent(domain)}`);
}

export interface IndexedCreatorContact {
  address: string;
  foundOn: string | null;
  verified: boolean;
}

/** One indexed creator's address in full (the list shows it masked). */
export async function adminGetIndexedCreatorContact(networkUrl: string, id: string): Promise<{ contact: IndexedCreatorContact }> {
  return callNetworkAdmin(networkUrl, 'GET', `/admin/creator-index/creators/${encodeURIComponent(id)}/contact`);
}

/** Set an address ops found published on `sourceUrl`; the Network takes ops'
 *  word for the page and verifies the address first. */
export async function adminSetIndexedCreatorContact(
  networkUrl: string,
  id: string,
  body: { email: string; sourceUrl: string },
): Promise<{ creator: unknown }> {
  return callNetworkAdmin(networkUrl, 'PUT', `/admin/creator-index/creators/${encodeURIComponent(id)}/contact`, body, {}, VERIFY_CALL_TIMEOUT_MS);
}

/** A US creator's state ops found (`US-TX`), with the page that shows it. */
export async function adminSetIndexedCreatorState(
  networkUrl: string,
  id: string,
  body: { region: string; sourceUrl: string },
): Promise<{ creator: unknown }> {
  return callNetworkAdmin(networkUrl, 'PUT', `/admin/creator-index/creators/${encodeURIComponent(id)}/location`, body);
}

/** What came of one URL ops picked, and the candidate's or listing's id to
 *  follow it by. A Network that predates picks sends counts only. */
export interface IndexPickItem {
  result: string;
  id: string | null;
}

export async function adminQueueIndexSeeds(
  networkUrl: string,
  urls: string[],
  detail = false,
): Promise<Record<string, number> & { items?: IndexPickItem[] }> {
  return callNetworkAdmin(networkUrl, 'POST', '/admin/creator-index/seeds', { urls, ...(detail ? { detail: true } : {}) });
}

/** Where the URLs ops picked got to: queued, listed, rejected (and why). */
export async function adminIndexPickStatus(
  networkUrl: string,
  ids: string[],
): Promise<{ items: Array<{ id: string; state: string; reason: string | null; listingId: string | null }> }> {
  return callNetworkAdmin(networkUrl, 'GET', `/admin/creator-index/seeds/status?ids=${encodeURIComponent(ids.join(','))}`);
}

/** Run one of the index jobs now. Reads take most of a minute each. */
/** Starts the job on the Network, which answers at once ({ started: true })
 *  and runs it in the background; 409 already_running if it's going. */
export async function adminRunCreatorIndexJob(networkUrl: string, job: 'discover' | 'read' | 'refresh'): Promise<Record<string, unknown>> {
  return callNetworkAdmin<Record<string, unknown>>(networkUrl, 'POST', `/admin/creator-index/run/${job}`, {}, {}, 30_000);
}

// ---- Brand outreach (openpartner-network docs/brand-outreach.md §6) ----

export interface BrandOutreachSettings {
  enabled: boolean;
  /** Absent from a Network that predates the email. */
  outreachEnabled?: boolean;
  outreachStyle?: 'designed' | 'plain';
  monthlyBudgetUsd: number;
  /** Absent from a Network that predates them. */
  sources?: { productHunt: boolean; jobPosts: boolean; creatorMentions: boolean };
  jobQueries?: string[];
  minCreatorMentions?: number;
  excludedCountries?: string[];
  /** Absent from a Network that predates the size check. */
  maxEmployees?: number;
  maxFundingUsdMillions?: number;
  queries: string[];
  lookbackDays: number;
  sendAfterDays: number;
  maxLaunchAgeDays: number;
  readConcurrency: number;
}

export interface StoredBrandOutreachSettings {
  settings: BrandOutreachSettings;
  updatedAt: string | null;
  updatedByEmail: string | null;
}

export async function adminGetBrandOutreachSettings(networkUrl: string): Promise<StoredBrandOutreachSettings & Record<string, unknown>> {
  return callNetworkAdmin(networkUrl, 'GET', '/admin/brand-outreach/settings');
}

export async function adminSetBrandOutreachSettings(
  networkUrl: string,
  settings: BrandOutreachSettings & { updatedByEmail?: string },
): Promise<StoredBrandOutreachSettings> {
  return callNetworkAdmin(networkUrl, 'PUT', '/admin/brand-outreach/settings', { ...settings });
}

export async function adminBrandOutreachStats(networkUrl: string): Promise<Record<string, unknown>> {
  return callNetworkAdmin<Record<string, unknown>>(networkUrl, 'GET', '/admin/brand-outreach/stats');
}

export async function adminListBrandProspects(networkUrl: string, querystring: string): Promise<{ prospects: unknown[]; nextCursor: string | null }> {
  return callNetworkAdmin(networkUrl, 'GET', `/admin/brand-outreach/prospects${querystring ? `?${querystring}` : ''}`);
}

/** One prospect's address in full (the list shows it masked). */
export async function adminGetBrandProspectContact(networkUrl: string, id: string): Promise<{ contact: { email: string; foundOn: string | null } }> {
  return callNetworkAdmin(networkUrl, 'GET', `/admin/brand-outreach/prospects/${encodeURIComponent(id)}/contact`);
}

/** Reject a prospect by hand: emptied, and never read again. */
export async function adminRejectBrandProspect(networkUrl: string, id: string, reviewedByEmail: string): Promise<void> {
  return callNetworkAdmin<void>(networkUrl, 'POST', `/admin/brand-outreach/prospects/${encodeURIComponent(id)}/reject`, { reviewedByEmail });
}

/** Approve a prospect held for review: qualified as a US company. With no
 *  address found, one ops found published on the company's site; the
 *  Network checks it as the read checks one. */
export async function adminApproveBrandProspect(
  networkUrl: string,
  id: string,
  body: { reviewedByEmail: string; country?: string; email?: string; sourceUrl?: string },
): Promise<{ prospect: unknown }> {
  return callNetworkAdmin(networkUrl, 'POST', `/admin/brand-outreach/prospects/${encodeURIComponent(id)}/approve`, body, {}, VERIFY_CALL_TIMEOUT_MS);
}

/** Find email: a founder's work address at the company's domain, looked
 *  up for a held prospect with none (people search, email finder,
 *  verifier). It stays held for ops to approve. */
export async function adminFindBrandProspectAddress(
  networkUrl: string,
  id: string,
  body: { reviewedByEmail: string; country?: string },
): Promise<{ prospect: unknown }> {
  return callNetworkAdmin(networkUrl, 'POST', `/admin/brand-outreach/prospects/${encodeURIComponent(id)}/find-address`, body, {}, VERIFY_CALL_TIMEOUT_MS);
}

export async function adminQueueBrandSeeds(networkUrl: string, urls: string[]): Promise<Record<string, number>> {
  return callNetworkAdmin<Record<string, number>>(networkUrl, 'POST', '/admin/brand-outreach/seeds', { urls });
}

/** One batch of brand outreach's email, or its dry run (the batch, as it
 *  would go). A send starts in the background on the Network (202). */
export async function adminRunBrandOutreach(
  networkUrl: string,
  body: { dryRun?: boolean; limit?: number; excludeDomains: string[] },
): Promise<Record<string, unknown>> {
  return callNetworkAdmin<Record<string, unknown>>(networkUrl, 'POST', '/admin/brand-outreach/outreach/run', body, {}, 60_000);
}

/** The email about a made-up company, to seed addresses. */
export async function adminSendBrandOutreachSample(networkUrl: string, body: { to: string[]; style?: 'designed' | 'plain' }): Promise<Record<string, unknown>> {
  return callNetworkAdmin<Record<string, unknown>>(networkUrl, 'POST', '/admin/brand-outreach/outreach/sample', body, {}, 120_000);
}

/** Starts the job on the Network, which answers at once ({ started: true })
 *  and runs it in the background; 409 already_running if it's going. */
export async function adminRunBrandOutreachJob(networkUrl: string, job: 'discover' | 'read'): Promise<Record<string, unknown>> {
  return callNetworkAdmin<Record<string, unknown>>(networkUrl, 'POST', `/admin/brand-outreach/run/${job}`, {}, {}, 30_000);
}

export interface CreatorIndexInviteRunResult {
  ran: boolean;
  dryRun: boolean;
  candidates: number;
  sent: number;
  skipped: number;
  failed: number;
  expired: number;
  unreachable: number;
  targets?: string[];
}

/** The weekly invite email (§5.2). The Network decides who is due and
 *  whether invites are on at all; the mute and remove links point at
 *  `networkUrl`. */
export async function adminRunCreatorIndexInvites(networkUrl: string, opts: { dryRun: boolean }): Promise<CreatorIndexInviteRunResult> {
  return callNetworkAdmin<CreatorIndexInviteRunResult>(
    networkUrl,
    'POST',
    '/admin/creator-index/invites/run',
    { dryRun: opts.dryRun, publicUrl: networkUrl },
    {},
    // A run's sends happen before the Network answers.
    90_000,
  );
}

export interface CreatorIndexOutreachTarget {
  id: string;
  name: string | null;
  country: string | null;
  region: string | null;
  shownToBrands: boolean;
  totalReach: number;
  /** Masked by the Network. */
  address: string;
  addressFoundOn: string | null;
  /** How the email would open. */
  opening: string;
  skip?: string;
}

export interface CreatorIndexOutreachPreview {
  dryRun: true;
  enabled: boolean;
  mailerConfigured: boolean;
  sender: string | null;
  due: number;
  candidates: number;
  excluded: Record<string, number>;
  countriesNotCleared: Record<string, number>;
  targets: CreatorIndexOutreachTarget[];
}

/** The outreach email (§5.5): a dry run answers with the batch; a send
 *  starts on the Network in the background ({ started: true }), or 409s
 *  with outreach_off, mailer_not_configured or already_running. The mute
 *  and remove links point at `networkUrl`. */
export async function adminRunCreatorIndexOutreach(
  networkUrl: string,
  opts: { dryRun: boolean; limit: number },
): Promise<CreatorIndexOutreachPreview | { started: true }> {
  return callNetworkAdmin(
    networkUrl,
    'POST',
    '/admin/creator-index/outreach/run',
    { dryRun: opts.dryRun, limit: opts.limit, publicUrl: networkUrl },
    {},
    // A dry run reads every listed creator, and the page each address in
    // the batch came from.
    90_000,
  );
}

/** How the outreach email looks: the shared layout with a button and a
 *  screenshot, or a person's plain mail. */
export const OUTREACH_STYLES = ['designed', 'plain'] as const;
export type OutreachStyle = (typeof OUTREACH_STYLES)[number];

export interface CreatorIndexOutreachSample {
  sender: string | null;
  senderName: string | null;
  /** Absent from a Network that predates the styles. */
  style?: OutreachStyle;
  subject: string;
  sent: string[];
  /** maybeSent: the mailbox may have taken it, so it may still arrive. */
  failed: Array<{ to: string; error: string; maybeSent: boolean }>;
}

/** The outreach email (§5.5) to each of `to`, one message apiece, for a
 *  seed test: about a made-up creator, with links that open nothing, and
 *  counted nowhere. In `style`, else the one batches send. 409s with
 *  mailer_not_configured or already_running, 429 with rate_limited. */
export async function adminSendCreatorIndexOutreachSample(networkUrl: string, to: string[], style?: OutreachStyle): Promise<CreatorIndexOutreachSample> {
  return callNetworkAdmin(
    networkUrl,
    'POST',
    '/admin/creator-index/outreach/sample',
    { to, ...(style ? { style } : {}), publicUrl: networkUrl },
    {},
    // Up to 20 messages, which the outreach mailer spaces a few seconds apart.
    120_000,
  );
}

/** Send one creator their next reminder now. Throws NetworkAdminError with
 *  `code` profile_complete | opted_out | not_eligible | email_unverified |
 *  max_reminders_sent | not_found when it can't. */
export async function adminRemindCreator(networkUrl: string, creatorId: string): Promise<{ ok: true; step: number }> {
  return callNetworkAdmin<{ ok: true; step: number }>(
    networkUrl,
    'POST',
    `/admin/creators/${encodeURIComponent(creatorId)}/remind`,
    { publicUrl: networkUrl },
  );
}

export async function adminRestoreVendor(networkUrl: string, vendorId: string): Promise<{ vendorId: string; vendorToken: string }> {
  const adminKey = process.env.NETWORK_ADMIN_API_KEY;
  if (!adminKey) throw new Error('NETWORK_ADMIN_API_KEY not set — cannot restore vendor');
  const url = `${networkUrl.replace(/\/$/, '')}/vendors/admin-restore`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${adminKey}`,
      'user-agent': 'OpenPartner-Vendor/1',
    },
    body: JSON.stringify({ vendorId }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`network restore failed (${res.status}): ${text.slice(0, 300)}`);
  return JSON.parse(text) as { vendorId: string; vendorToken: string };
}

// ---------- Partner-acting Network proxy ----------
// Used by openpartner partner-role routes (/api/network/partner/*) to
// forward calls to Network's existing /creators/me/* + /offerings + /vendors/:id
// endpoints. Auth is the vendor bearer plus an x-act-as-vendor-partner
// header carrying the partner's vendor-local id; the Network's
// requireCreatorOrActingVendor resolves the creator from
// VendorAffiliation(vendorId, vendorPartnerId). It accepts the header only
// on the acting-as-creator routes below (its ACTING_VENDOR_ROUTES), so one
// added here needs a matching entry on the Network side.
//
// The Network scopes what it returns to this brand (openpartner-network#28):
// affiliations, their earnings, requests and cancel only see this brand's
// own rows, and another brand's affiliation or request id is 404. Apply
// takes any brand's offering, so Discover still works, but a 409
// request_already_exists on another brand's offering carries no requestId
// or status. The partner sees everything across brands in their own
// Network portal (the hosted app's /creator/* pages).

export const partnerProxy = {
  // Discovery (public on Network — no acting header needed)
  listOfferings: (db: Knex, tenantId: string, qs: string) =>
    callNetwork<{ offerings: unknown[] }>(db, tenantId, 'GET', `/offerings${qs ? `?${qs}` : ''}`),
  /** The same feed, one entry per brand with its programs. */
  listBrands: (db: Knex, tenantId: string, qs: string) =>
    callNetwork<{ brands: unknown[] }>(db, tenantId, 'GET', `/marketplace/brands${qs ? `?${qs}` : ''}`),
  getOffering: (db: Knex, tenantId: string, id: string) =>
    callNetwork<unknown>(db, tenantId, 'GET', `/offerings/${encodeURIComponent(id)}`),
  getVendor: (db: Knex, tenantId: string, id: string) =>
    callNetwork<unknown>(db, tenantId, 'GET', `/vendors/${encodeURIComponent(id)}`),

  // Acting-as-creator (need the header)
  applyToOffering: (db: Knex, tenantId: string, vendorPartnerId: string, id: string, body: unknown) =>
    callNetwork<unknown>(db, tenantId, 'POST', `/offerings/${encodeURIComponent(id)}/apply`, body, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  listMyAffiliations: (db: Knex, tenantId: string, vendorPartnerId: string) =>
    callNetwork<{ affiliations: unknown[] }>(db, tenantId, 'GET', '/creators/me/affiliations', undefined, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  getAffiliationEarnings: (db: Knex, tenantId: string, vendorPartnerId: string, affId: string) =>
    callNetwork<unknown>(
      db,
      tenantId,
      'GET',
      `/creators/me/affiliations/${encodeURIComponent(affId)}/earnings`,
      undefined,
      { actingVendorPartnerId: vendorPartnerId },
    ),
  listMyRequests: (db: Knex, tenantId: string, vendorPartnerId: string) =>
    callNetwork<{ requests: unknown[] }>(db, tenantId, 'GET', '/creators/me/requests', undefined, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  cancelRequest: (db: Knex, tenantId: string, vendorPartnerId: string, reqId: string) =>
    callNetwork<{ ok: boolean }>(
      db,
      tenantId,
      'POST',
      `/creators/me/requests/${encodeURIComponent(reqId)}/cancel`,
      undefined,
      { actingVendorPartnerId: vendorPartnerId },
    ),
  getMyProfile: (db: Knex, tenantId: string, vendorPartnerId: string) =>
    callNetwork<unknown>(db, tenantId, 'GET', '/creators/me', undefined, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  updateMyProfile: (db: Knex, tenantId: string, vendorPartnerId: string, body: unknown) =>
    callNetwork<unknown>(db, tenantId, 'PATCH', '/creators/me', body, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  // Platforms + avatar: the rest of what the Network's completeness bar
  // asks for, so a partner can finish their profile from the brand portal.
  listMyPlatforms: (db: Knex, tenantId: string, vendorPartnerId: string) =>
    callNetwork<{ platforms: unknown[] }>(db, tenantId, 'GET', '/creators/me/platforms', undefined, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  upsertMyPlatform: (db: Knex, tenantId: string, vendorPartnerId: string, platform: string, body: unknown) =>
    callNetwork<unknown>(db, tenantId, 'PUT', `/creators/me/platforms/${encodeURIComponent(platform)}`, body, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  deleteMyPlatform: (db: Knex, tenantId: string, vendorPartnerId: string, platform: string) =>
    callNetwork<{ ok: boolean }>(db, tenantId, 'DELETE', `/creators/me/platforms/${encodeURIComponent(platform)}`, undefined, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  // Account verification (YouTube description code, website DNS TXT):
  // start issues the code, verify checks it. Network-side logic only.
  startPlatformVerification: (db: Knex, tenantId: string, vendorPartnerId: string, platform: string) =>
    callNetwork<unknown>(db, tenantId, 'POST', `/creators/me/platforms/${encodeURIComponent(platform)}/verify/start`, {}, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  checkPlatformVerification: (db: Knex, tenantId: string, vendorPartnerId: string, platform: string) =>
    callNetwork<unknown>(db, tenantId, 'POST', `/creators/me/platforms/${encodeURIComponent(platform)}/verify`, {}, {
      actingVendorPartnerId: vendorPartnerId,
    }),
  uploadMyAvatar: (db: Knex, tenantId: string, vendorPartnerId: string, image: Buffer, contentType: string) =>
    callNetwork<{ avatarUrl: string }>(db, tenantId, 'POST', '/creators/me/uploads/avatar', image, {
      actingVendorPartnerId: vendorPartnerId,
      rawContentType: contentType,
    }),
  // The banner on the public profile and the marketplace storefront card.
  uploadMyCover: (db: Knex, tenantId: string, vendorPartnerId: string, image: Buffer, contentType: string) =>
    callNetwork<{ coverImageUrl: string }>(db, tenantId, 'POST', '/creators/me/uploads/cover', image, {
      actingVendorPartnerId: vendorPartnerId,
      rawContentType: contentType,
    }),
  // The cover from the partner's verified YouTube banner, kept in step by the Network.
  useMyYouTubeBanner: (db: Knex, tenantId: string, vendorPartnerId: string) =>
    callNetwork<{ coverImageUrl: string; coverSource: { platform: 'youtube'; url: string } | null }>(
      db,
      tenantId,
      'POST',
      '/creators/me/cover/youtube',
      {},
      { actingVendorPartnerId: vendorPartnerId },
    ),
};

// ---------- Network-originated payouts reporting ----------
//
// The Network bills self-hosted vendors 3% on payouts whose Partner
// came from the marketplace. Vendor side aggregates the period's
// Network-originated payout total and POSTs to /vendors/me/report-
// payouts; the Network turns it into a Stripe meter event.
//
// Cadence: piggyback on the openpartner scheduler (daily), keyed
// against a Config high-water mark. Hosted-tier vendors get 204'd by
// the Network (their billing is bundled), so this is a no-op cost
// from their perspective.
//
// Payouts are per currency. Non-USD totals are converted at the ECB
// reference rate (fx.ts) as the GMV meter does; one with no published
// rate is held out and alerted on, and a feed outage skips the run
// without advancing the mark.

export interface NetworkPayoutsReportResult {
  rangeStart: Date | null;
  rangeEnd: Date;
  amountUsd: number;
  /** Network-originated payouts in the window, per currency. */
  payoutsByCurrency?: Record<string, number>;
  fx?: import('./fx.js').FxSnapshot;
  /** Payouts in currencies with no published rate: not reported. */
  heldOut?: Record<string, number>;
  reported: boolean;
  reason?: string;
}

export async function reportNetworkPayoutsToNetwork(
  db: Knex,
  tenantId: string,
): Promise<NetworkPayoutsReportResult> {
  const m = await getNetworkMembership(db, tenantId);
  const rangeEnd = new Date();
  if (!m || !m.enabled || !m.networkUrl || !m.vendorTokenCiphertext) {
    return { rangeStart: null, rangeEnd, amountUsd: 0, reported: false, reason: 'network_not_configured' };
  }
  let token: string;
  try {
    token = decryptSecret(m.vendorTokenCiphertext);
  } catch {
    return { rangeStart: null, rangeEnd, amountUsd: 0, reported: false, reason: 'token_undecryptable' };
  }

  const { CONFIG_KEYS, getConfig, setConfig } = await import('./config.js');
  const { aggregateNetworkOriginatedPayouts } = await import('./usage-billing.js');
  const { convertToUsd, FxUnavailableError } = await import('./fx.js');

  const lastIso = await getConfig<string>(db, tenantId, CONFIG_KEYS.LastNetworkPayoutsReportedAt);
  const rangeStart = lastIso ? new Date(lastIso) : null;
  const payoutsByCurrency = await aggregateNetworkOriginatedPayouts(db, tenantId, rangeStart, rangeEnd);

  let conversion: Awaited<ReturnType<typeof convertToUsd>>;
  try {
    conversion = await convertToUsd(payoutsByCurrency);
  } catch (err) {
    if (!(err instanceof FxUnavailableError)) throw err;
    console.error(
      `[network-payouts] ALERT: not reported, no FX rates tenant=${tenantId} ` +
        `payouts=${JSON.stringify(payoutsByCurrency)}: ${err.message}`,
    );
    return { rangeStart, rangeEnd, amountUsd: 0, payoutsByCurrency, reported: false, reason: 'fx_rates_unavailable' };
  }
  const { amountUsd, fx, heldOut } = conversion;
  const audit = {
    payoutsByCurrency,
    ...(fx ? { fx } : {}),
    ...(Object.keys(heldOut).length > 0 ? { heldOut } : {}),
  };
  if (audit.heldOut) {
    console.error(
      `[network-payouts] ALERT: payouts held out, no reference rate tenant=${tenantId} ` +
        `range=${rangeStart ? rangeStart.toISOString() : 'genesis'}..${rangeEnd.toISOString()} ` +
        `heldOut=${JSON.stringify(audit.heldOut)}`,
    );
  }

  if (amountUsd <= 0) {
    // Advance the high-water mark anyway so we don't re-scan the
    // same window. The Network endpoint short-circuits on 0 too,
    // but skipping the round-trip is cheaper.
    await setConfig(db, tenantId, CONFIG_KEYS.LastNetworkPayoutsReportedAt, rangeEnd.toISOString());
    return { rangeStart, rangeEnd, amountUsd: 0, ...audit, reported: false, reason: 'no_network_payouts_in_range' };
  }

  const url = `${m.networkUrl.replace(/\/$/, '')}/vendors/me/report-payouts`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'user-agent': 'OpenPartner-Vendor/1',
    },
    body: JSON.stringify({
      amountUsd,
      sinceIso: rangeStart ? rangeStart.toISOString() : null,
      untilIso: rangeEnd.toISOString(),
    }),
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '<no body>');
    // DON'T advance the high-water mark on Network failures — next
    // tick re-includes this period's payouts. Same idempotency model
    // as the meter event: the Network's identifier dedups at Stripe.
    return {
      rangeStart,
      rangeEnd,
      amountUsd,
      ...audit,
      reported: false,
      reason: `network ${res.status}: ${text.slice(0, 200)}`,
    };
  }
  await setConfig(db, tenantId, CONFIG_KEYS.LastNetworkPayoutsReportedAt, rangeEnd.toISOString());
  return { rangeStart, rangeEnd, amountUsd, ...audit, reported: true };
}

// ---------- Heartbeat (Network liveness probe) ----------
//
// The Network uses partnerCount + lastHeartbeatAt to (a) populate the
// vendor's "active partners" stat in admin UIs, and (b) prune abandoned
// instances from creator-facing search after extended silence.
//
// Cadence: hourly via the scheduler — frequent enough that the displayed
// count feels live to brand admins, infrequent enough to be polite to
// the Network. Also opportunistically fired by `/admin/network/me` so a
// brand admin who just landed on the page after a partner was added
// sees fresh data on the next request, and after a logo upload or a
// Brand info save so the listing picks up the new logo or name.
//
// Counting: non-revoked Partners. lastEventAt is the most recent Event
// timestamp (any kind), giving the Network signal even from tenants
// who haven't added partners but are processing conversions.

export interface HeartbeatResult {
  sent: boolean;
  partnerCount: number;
  reason?: string;
}

/** The Network's cap on Vendor.displayName (signup and heartbeat alike). */
const NETWORK_DISPLAY_NAME_MAX = 120;
/** Tenant.displayName of the self-host seed row (migration 20260507000000). */
const SEEDED_TENANT_NAME = 'Default tenant';

export async function sendHeartbeat(db: Knex, tenantId: string): Promise<HeartbeatResult> {
  // White-label tenants are isolated — suppress the liveness heartbeat so
  // the marketplace prunes them from creator search and never surfaces a
  // white-label brand.
  if ((await getWhiteLabelState(db, tenantId)).effective) {
    return { sent: false, partnerCount: 0, reason: 'white_label_suppressed' };
  }
  const m = await getNetworkMembership(db, tenantId);
  if (!m || !m.enabled || !m.networkUrl || !m.vendorTokenCiphertext) {
    return { sent: false, partnerCount: 0, reason: 'network_not_configured' };
  }
  let token: string;
  try {
    token = decryptSecret(m.vendorTokenCiphertext);
  } catch {
    return { sent: false, partnerCount: 0, reason: 'token_undecryptable' };
  }

  // Each local query is independently caught — without this a missing
  // column or RLS denial bubbles up as a generic 500 from whichever
  // route invoked us, hiding the real cause behind a meaningless
  // status code. Returning a descriptive reason lets the admin
  // diagnose without server log access.
  let partnerCount = 0;
  try {
    // tenantId named explicitly: a pool that bypasses RLS would otherwise
    // report the whole platform's partner count as this brand's.
    const partnerRows = await db(TABLES.Partner)
      .where({ tenantId })
      .whereNull('revokedAt')
      .count<Array<{ count: string }>>({ count: '*' });
    partnerCount = Number(partnerRows[0]?.count ?? 0);
  } catch (err) {
    return { sent: false, partnerCount: 0, reason: `local_partner_count_failed: ${errMsg(err)}` };
  }

  let lastEventAt: string | undefined;
  try {
    // Event uses `ts` for the event timestamp, not `createdAt` — the
    // raw event time is the contract-relevant value (when the
    // conversion happened in the customer's session), not the row
    // insert time. Using `createdAt` here was a typo that 500'd the
    // heartbeat in prod and poisoned the request transaction.
    const lastEventRow = await db(TABLES.Event)
      .where({ tenantId })
      .orderBy('ts', 'desc')
      .first<{ ts: Date } | undefined>('ts');
    lastEventAt = lastEventRow?.ts ? new Date(lastEventRow.ts).toISOString() : undefined;
  } catch (err) {
    return { sent: false, partnerCount, reason: `local_event_lookup_failed: ${errMsg(err)}` };
  }

  // Mirror Tenant.logoUrl up to the Network so the marketplace
  // listing can show the brand mark next to the vendor name. Empty
  // string clears (vendor uploaded then removed); undefined leaves
  // alone (legacy tenants without a logo column populated).
  let logoUrl = '';
  try {
    const tenantRow = await db(TABLES.Tenant).where({ id: tenantId }).first<{ logoUrl: string | null } | undefined>('logoUrl');
    logoUrl = tenantRow?.logoUrl ?? '';
  } catch (err) {
    // Most likely: Tenant.logoUrl migration not applied. Don't fail
    // the heartbeat — drop the field and continue. partnerCount +
    // lastEventAt still propagate, which is more useful than a 500.
    console.warn('[network-client] tenant logoUrl read failed; skipping logo propagation', err);
  }

  // The brand name the portal shows (brand-name.ts), so a rename under
  // Brand info reaches the listing. Left out when there's nothing worth
  // sending: the self-host seed row's placeholder would overwrite the name
  // the admin gave at connect, and a name over the Network's cap would fail
  // the whole heartbeat. Best-effort, like the logo.
  let displayName: string | null = null;
  try {
    const name = (await resolveBrandName(db, tenantId))?.trim();
    if (name && name !== SEEDED_TENANT_NAME && name.length <= NETWORK_DISPLAY_NAME_MAX) displayName = name;
  } catch (err) {
    console.warn('[network-client] brand name read failed; skipping it', err);
  }

  // The booking fee rate the brand's plan gives it (booking-fee.ts), so the
  // Network can show it before the brand pays. Best-effort, like the logo.
  let bookingFeeBps: number | null = null;
  try {
    bookingFeeBps = await bookingFeeBpsFor(db, tenantId);
  } catch (err) {
    console.warn('[network-client] booking fee rate read failed; skipping it', err);
  }

  // A self-hosted router can run on its own origin (Settings → Router URL),
  // which the Network can't derive from instanceUrl. Sent so the share
  // URLs it hands creators point there; null clears one the brand removed.
  // Hosted brands use the platform's router and send nothing. Best-effort,
  // like the logo.
  const selfHosted = getTenancyMode() === 'single';
  let routerUrl: string | null | undefined;
  if (selfHosted) {
    try {
      const row = (await db(TABLES.Config).where({ tenantId, key: 'program_settings' }).first('value')) as { value: unknown } | undefined;
      routerUrl = ((row?.value ?? {}) as { routerUrl?: string | null }).routerUrl ?? null;
    } catch (err) {
      console.warn('[network-client] router URL read failed; skipping it', err);
    }
  }

  const url = `${m.networkUrl.replace(/\/$/, '')}/vendors/me/heartbeat`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'user-agent': 'OpenPartner-Vendor/1',
      },
      body: JSON.stringify({
        partnerCount,
        ...(lastEventAt ? { lastEventAt } : {}),
        logoUrl,
        ...(displayName ? { displayName } : {}),
        ...(bookingFeeBps != null ? { bookingFeeBps } : {}),
        ...(routerUrl !== undefined ? { routerUrl } : {}),
      }),
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '<no body>');
      return { sent: false, partnerCount, reason: `network ${res.status}: ${text.slice(0, 200)}` };
    }
    return { sent: true, partnerCount };
  } catch (err) {
    return { sent: false, partnerCount, reason: errMsg(err) };
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------- outbox drain (called from scheduler.ts) ----------

export async function drainOutbox(db: Knex, tenantId: string): Promise<{ drained: number; succeeded: number; dead: number }> {
  const m = await getNetworkMembership(db, tenantId);
  if (!m || !m.enabled || !m.networkUrl || !m.vendorTokenCiphertext) {
    return { drained: 0, succeeded: 0, dead: 0 };
  }
  let token: string;
  try {
    token = decryptSecret(m.vendorTokenCiphertext);
  } catch {
    return { drained: 0, succeeded: 0, dead: 0 };
  }

  // Only this tenant's rows: they go out under this tenant's Network
  // token. Named explicitly so a pool that bypasses RLS can't send another
  // tenant's queued partner data as this brand.
  const due = await db<NetworkOutboxRow>(TABLES.NetworkOutbox)
    .where({ tenantId, status: 'pending' })
    .andWhere('nextAttemptAt', '<=', new Date())
    .orderBy('nextAttemptAt', 'asc')
    .limit(100);

  let succeeded = 0;
  let dead = 0;

  // A queued push must not outlive the consent it was queued under: a
  // partner who withdrew (or never consented) since gets nothing sent.
  // Unlinks are what a withdrawal sends, so they always go.
  const pushedPartnerIds = [
    ...new Set(
      due
        .filter((row) => row.op !== 'partner_unlink')
        .map((row) => (row.payload as { vendorPartnerId?: unknown }).vendorPartnerId)
        .filter((id): id is string => typeof id === 'string'),
    ),
  ];
  const consented = new Set<string>(
    pushedPartnerIds.length === 0
      ? []
      : ((await db(TABLES.PartnerNetworkConsent)
          .whereIn('partnerId', pushedPartnerIds)
          .where({ tenantId, status: 'granted' })
          .pluck('partnerId')) as string[]),
  );

  for (const row of due) {
    if (row.op !== 'partner_unlink') {
      const partnerId = (row.payload as { vendorPartnerId?: unknown }).vendorPartnerId;
      if (typeof partnerId !== 'string' || !consented.has(partnerId)) {
        await db(TABLES.NetworkOutbox).where({ id: row.id }).del();
        continue;
      }
    }
    let endpointMissing = false;
    try {
      const url = endpointForOp(m.networkUrl, row.op);
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'user-agent': 'OpenPartner-Vendor/1',
        },
        body: JSON.stringify(row.payload),
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      if (!res.ok) {
        // /partners/unlink answers 200 even when there is nothing to
        // remove, so a 404 means a Network that predates the endpoint.
        endpointMissing = row.op === 'partner_unlink' && res.status === 404;
        throw new Error(`network ${res.status}`);
      }
      await db(TABLES.NetworkOutbox).where({ id: row.id }).del();
      succeeded += 1;
    } catch (err) {
      const attempts = row.attempts + 1;
      const msg = err instanceof Error ? err.message : String(err);
      // An unlink waiting for the Network to ship the endpoint never goes
      // dead: dropping it would leave the partner on the Network after
      // they withdrew. It retries at the longest backoff until delivered.
      if (attempts >= MAX_ATTEMPTS && !endpointMissing) {
        await db(TABLES.NetworkOutbox).where({ id: row.id }).update({
          status: 'dead',
          attempts,
          lastAttemptAt: new Date(),
          lastError: msg,
        });
        dead += 1;
      } else {
        await db(TABLES.NetworkOutbox).where({ id: row.id }).update({
          attempts,
          nextAttemptAt: nextBackoff(attempts),
          lastAttemptAt: new Date(),
          lastError: msg,
        });
      }
    }
  }

  return { drained: due.length, succeeded, dead };
}
