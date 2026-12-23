import 'express-async-errors';
import './env.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import type { DestinationStream } from 'pino';
import rateLimit from 'express-rate-limit';
import { ulid } from 'ulid';
import { trustProxyFromEnv } from '@openpartner/db';

import { stripeWebhookRouter } from './routes/stripe-webhook.js';
import { stripeAppWebhookRouter } from './routes/stripe-app-webhook.js';
import { paypalWebhookRouter } from './routes/paypal-webhook.js';
import { brandStripeWebhookRouter } from './routes/brand-stripe-webhook.js';
import { brandStripeRouter } from './routes/brand-stripe.js';
import { brandStripeSandboxRouter, brandStripeSandboxWebhookRouter } from './routes/brand-stripe-sandbox.js';
import { paypalRouter } from './routes/paypal.js';
import { stripeAppCallbackRouter, stripeAppRouter } from './routes/stripe-app.js';
import { identifyRouter } from './routes/identify.js';
import { consentRegionRouter } from './routes/consent-region.js';
import { eventsRouter } from './routes/events.js';
import { conversionsRouter } from './routes/conversions.js';
import { refundsRouter } from './routes/refunds.js';
import { partnersRouter } from './routes/partners.js';
import { programsRouter } from './routes/programs.js';
import { linksRouter } from './routes/links.js';
import { dashboardRouter } from './routes/dashboard.js';
import { apiKeysRouter } from './routes/api-keys.js';
import { connectRouter } from './routes/connect.js';
import { payoutsRouter } from './routes/payouts.js';
import { recoveryRouter } from './routes/recovery.js';
import { commissionsRouter } from './routes/commissions.js';
import { bonusesRouter } from './routes/bonuses.js';
import { bountiesRouter } from './routes/bounties.js';
import { exportRouter } from './routes/export.js';
import { importPartnersRouter } from './routes/import-partners.js';
import { couponsRouter } from './routes/coupons.js';
import { billingRouter } from './routes/billing.js';
import { fundingRouter } from './routes/funding.js';
import { authRouter } from './routes/auth.js';
import { partnerAuthRouter } from './routes/partner-auth.js';
import { adminOverviewRouter } from './routes/admin-overview.js';
import { funnelRouter } from './routes/funnel.js';
import { trackingHealthRouter } from './routes/tracking-health.js';
import { journeyRouter } from './routes/journey.js';
import { referralsRouter } from './routes/referrals.js';
import { recruitsRouter } from './routes/recruits.js';
import { settingsRouter } from './routes/settings.js';
import { mountStaticUploads, uploadsRouter } from './routes/uploads.js';
import { brandResourcesRouter } from './routes/brand-resources.js';
import { adminsRouter } from './routes/admins.js';
import { auditLogRouter } from './routes/audit-log.js';
import { installRouter } from './routes/install.js';
import { fraudReviewRouter } from './routes/fraud-review.js';
import { webhooksRouter } from './routes/webhooks.js';
import { metricsRouter } from './routes/metrics.js';
import { signupRouter } from './routes/signup.js';
import { bookingClaimsRouter } from './routes/booking-claims.js';
import { partnerSignupRouter } from './routes/partner-signup.js';
import { networkPartnerRouter } from './routes/network-partner.js';
import { accountDeletionRouter } from './routes/account-deletion.js';
import { accountLocationRouter } from './routes/account-location.js';
import { partnerCampaignsRouter } from './routes/partner-campaigns.js';
import { partnerPostbacksRouter } from './routes/partner-postbacks.js';
import { partnerSigninLinkRouter } from './routes/partner-signin-link.js';
import { payoutProfilesRouter } from './routes/payout-profiles.js';
import { onboardingRouter } from './routes/onboarding.js';
import { creatorPortalRouter } from './routes/creator-portal.js';
import { signinRouter } from './routes/signin.js';
import { portalDomainGateRouter, portalDomainsRouter } from './routes/portal-domains.js';
import { clicksRouter } from './routes/clicks.js';
import { networkRecipientsRouter } from './routes/network-recipients.js';
import { sessionHomeRouter } from './routes/session-home.js';
import { platformAuthRouter } from './routes/platform-auth.js';
import { platformTwoFactorRouter, twoFactorRouter } from './routes/two-factor.js';
import { platformAdminRouter } from './routes/platform-admin.js';
import { emailPreferencesRouter } from './routes/email-preferences.js';
import { openapiRouter } from './routes/openapi.js';
import { mcpRouter } from './routes/mcp.js';
import { passwordPlatformRouter, passwordTenantRouter } from './routes/password-auth.js';
import { googleAuthRouter } from './routes/google-auth.js';
import { tenantMiddleware } from './tenancy.js';
import { trialGate } from './middleware/trial-gate.js';
import { approvalGate } from './middleware/approval-gate.js';
import { corsOriginDecider } from './cors-origins.js';
import { redactRequest, redactResponse, redactUrl } from './request-log.js';

export function createApp(options: { enableLogger?: boolean; logDestination?: DestinationStream } = {}) {
  const app = express();
  const MODE = process.env.OPENPARTNER_MODE ?? 'selfhost';

  // Trust the first proxy hop so req.ip is the client IP, not the load
  // balancer. DO App Platform and Caddy both terminate TLS and forward
  // with X-Forwarded-For. Trusting a second hop blindly would let a client
  // spoof their IP by setting X-Forwarded-For themselves, so
  // TRUST_PROXY=cloudflare (hosted: Cloudflare sits in front of App
  // Platform's ingress) trusts it only when it's a Cloudflare address
  // (packages/db/src/trusted-proxy.ts).
  app.set('trust proxy', trustProxyFromEnv(process.env.TRUST_PROXY) ?? 1);

  app.use(helmet());
  // CORS: credentials: true so the portal can send the op_session cookie
  // cross-origin in dev (portal on :5673, api on :4601). In prod the
  // portal proxy serves /api same-origin so this is a no-op. We must
  // not fall through to origin:true with credentials — that reflects
  // any requesting origin back in Access-Control-Allow-Origin, turning
  // the browser's session cookie into a CSRF payload. Require an
  // explicit allowlist; error in production if unset.
  const corsOrigins = [
    ...(process.env.PORTAL_URL ? [process.env.PORTAL_URL.replace(/\/$/, '')] : []),
    ...(process.env.CORS_EXTRA_ORIGINS
      ? process.env.CORS_EXTRA_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
      : []),
    ...(process.env.NODE_ENV !== 'production'
      ? ['http://localhost:5673', 'http://127.0.0.1:5673']
      : []),
  ];
  if (corsOrigins.length === 0 && process.env.NODE_ENV === 'production') {
    throw new Error('PORTAL_URL must be set in production so CORS has an origin allowlist');
  }
  // /attribution/identify is the browser SDK's stitch call (and
  // /attribution/landing its landing beacon, /consent-region its consent
  // rule lookup), made from the
  // BRAND'S OWN website origin (acme.com) — an origin we can never
  // allowlist ahead of time. It gets analytics-collector CORS: any origin,
  // NO credentials (the endpoint is deliberately unauthenticated,
  // rate-limited, reads no cookies, and returns nothing sensitive — see
  // routes/identify.ts). Mounted BEFORE the global CORS so it also owns
  // the OPTIONS preflight for this path; the global middleware runs after
  // but never unsets headers, so the open ACAO survives for this route
  // only. Everything else keeps the strict allowlist + credentials.
  const IDENTIFY_PATH = /^(?:\/(?:api\/)?t\/[a-z0-9-]+)?\/(?:attribution\/(?:identify|landing)|consent-region)\/?$/;
  const identifyCors = cors({ origin: true, credentials: false });
  app.use((req, res, next) => (IDENTIFY_PATH.test(req.path) ? identifyCors(req, res, next) : next()));

  // Origin callback = static seed allowlist ∪ cached verified custom
  // domains (white-label; see cors-origins.ts). Still no `origin: true` —
  // an origin is echoed back only after it matches one of the two sets;
  // anything else gets no Access-Control-Allow-Origin at all. Requests
  // without an Origin header (same-origin, curl) skip the DB entirely.
  const strictCors = cors({
    origin: corsOriginDecider(new Set(corsOrigins)),
    credentials: true,
  });
  app.use((req, res, next) => (IDENTIFY_PATH.test(req.path) ? next() : strictCors(req, res, next)));
  app.use(cookieParser());

  // CSRF: we deliberately do NOT mount a CSRF-token middleware. Defense
  // is layered:
  //   1. Session cookies are issued with SameSite=Lax (auth-sessions.ts +
  //      platform-sessions.ts) — modern browsers refuse to attach them
  //      on cross-site state-changing requests, which kills the basic
  //      CSRF attack vector (a malicious site fetch()'ing our endpoints
  //      with credentials: include can't get the cookie sent).
  //   2. CORS allowlist is explicit (no `origin: true` reflection;
  //      see corsOrigins above), so a cross-origin XHR / fetch can't
  //      read the response even if it could send the request.
  //   3. The state-changing surface that bypasses cookies entirely —
  //      bearer-token API access — uses scoped keys, not session
  //      cookies, so it isn't CSRF-relevant.
  // CodeQL flags the cookie middleware as unprotected (js/missing-token-
  // validation) because it can't see the SameSite property on the cookies
  // we issue downstream — that's a static-analysis false positive.

  // Global rate limit. Caps a single IP at 600 requests / 5 min — well
  // above any legitimate single-user workload (the portal does ~30 req
  // on a cold dashboard load) but tight enough that a runaway script
  // or credential-stuffing loop hits the wall fast. Self-hosters who
  // sit behind a CDN with rate-limiting (Cloudflare, etc.) get this as
  // belt-and-suspenders; deployments without an edge layer get baseline
  // protection here. /health is exempt so kube-probes don't drain the
  // budget; the click-router hot path runs in a separate service so
  // it's unaffected. Standard headers turn off the legacy X-RateLimit-*
  // (we use the IETF draft).
  app.use(
    rateLimit({
      windowMs: 5 * 60 * 1000,
      limit: 600,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      // Skip endpoints we trust externally:
      //   /health, /metrics — kube-probes / Prometheus scrape, no auth, high freq
      //   /webhooks/* — Stripe etc. retry on rejection; rate-limiting them
      //     would amplify upstream backpressure into our queues
      //   /uploads/* — static handler for FS-backed image assets
      skip: (req) =>
        req.path === '/health' ||
        req.path === '/metrics' ||
        req.path.startsWith('/webhooks/') ||
        req.path.startsWith('/uploads/'),
      message: { error: 'rate_limited' },
    }),
  );

  // Request correlation: accept an inbound X-Request-Id for callers that
  // want to correlate across services, generate a ULID otherwise, and
  // echo it back as X-Request-Id so a client can paste it into a support
  // ticket. pino-http picks up req.id automatically.
  app.use((req, res, next) => {
    const inbound = req.header('x-request-id');
    const reqId = inbound && inbound.length <= 128 ? inbound : ulid();
    (req as Request & { id?: string }).id = reqId;
    res.setHeader('X-Request-Id', reqId);
    next();
  });

  if (options.enableLogger !== false) {
    app.use(
      pinoHttp(
        {
          genReqId: (req) => (req as Request & { id?: string }).id ?? ulid(),
          // URL-borne tokens (GET /postback), auth headers and the cookies a
          // response sets never reach the log store. See request-log.ts.
          serializers: { req: redactRequest, res: redactResponse },
        },
        options.logDestination,
      ),
    );
  }

  // Stripe webhook must see the raw body for signature verification — mount it
  // BEFORE express.json() so its own raw-body parser takes effect.
  app.use(stripeWebhookRouter);
  // Hosted brands' own Stripe accounts, via the OpenPartner Stripe App —
  // its own route and signing secrets (stripe-app-webhook.ts). Raw body too.
  app.use(stripeAppWebhookRouter);
  // Brands' own PayPal apps, for Pay with PayPal: verified by PayPal, raw
  // body, the tenant from the connection the URL names (paypal-webhook.ts).
  app.use(paypalWebhookRouter);
  // A brand's own Stripe account (Pay with Stripe): raw body, tenant from
  // the connection in the URL.
  app.use(brandStripeWebhookRouter);
  app.use(brandStripeSandboxWebhookRouter);

  // /import is a full-database bundle; 1 MB caps out around a few
  // hundred Click rows. Give it its own parser before the global one
  // kicks in. Everything else stays at 1 MB so a random public endpoint
  // can't tie up the process with a 500 MB JSON blob.
  app.use('/import', express.json({ limit: '256mb' }));
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'api', mode: MODE });
  });

  // Static handler for FS-backed uploads (no-op when STORAGE_KIND=s3).
  // Mounted before any auth middleware — uploaded assets are public-read
  // by design (avatars + logos appear in unauthenticated contexts).
  mountStaticUploads(app);

  // ----- Public, non-tenant routes (mounted BEFORE tenantMiddleware) -----
  // These either run before any tenant exists (install), or are platform-
  // wide (metrics scraped by Prometheus). They use the privileged db
  // directly and are responsible for their own access control.
  app.use(installRouter);
  app.use(signupRouter);
  // A public storefront request continuing as a brand (booking-claims.ts).
  app.use(bookingClaimsRouter);
  app.use(signinRouter);
  app.use(sessionHomeRouter);
  app.use(platformAuthRouter);
  // The two-step code for an OpenPartner account sign-in (routes/two-factor.ts).
  app.use(platformTwoFactorRouter);
  // Platform-ops console (brand review). Cross-tenant, privileged-pool,
  // its own operator auth — must sit before tenantMiddleware.
  app.use(platformAdminRouter);
  // Password + Google sign-in for platform identities and ops (the tenant
  // half of password sign-in is mounted with partnerAuthRouter below).
  // Both end in the magic-link verify endpoints (signin-handoff.ts).
  app.use(passwordPlatformRouter);
  app.use(googleAuthRouter);
  // Signed one-click unsubscribe for platform reminder mail.
  app.use(emailPreferencesRouter);
  app.use(metricsRouter);
  // Cert/entitlement allow-gate for white-label custom domains — public,
  // server-to-server (the Phase-3 Caddy droplet's on_demand_tls `ask`).
  app.use(portalDomainGateRouter);
  // Creator portal is platform-level (no tenant), proxies to Network.
  // Mount before tenantMiddleware so it's reachable from app.openpartner.dev/*
  // without a /t/<slug>/ prefix.
  app.use(creatorPortalRouter);
  // API reference (GET /openapi.json, GET /docs). The document is the same
  // for every tenant; mounted again below so /t/<slug>/docs resolves too.
  app.use(openapiRouter);
  // Stripe App OAuth callback: Stripe redirects to one fixed URL with no
  // tenant in it; the signed state names the tenant (routes/stripe-app.ts).
  app.use(stripeAppCallbackRouter);
  // The SDK's consent rule lookup, tenant prefix or not, with no tenant
  // transaction: it's one call per page view (routes/consent-region.ts).
  app.use(consentRegionRouter);

  // ----- Tenant scope -----
  // Everything below runs inside a per-request transaction with
  // app.tenant_id set, so RLS scopes every query to the current tenant.
  // In single-tenancy mode, tenantId is always 'default'. In multi-tenancy
  // mode, it's resolved from /t/<slug>/... in the URL.
  app.use(tenantMiddleware);

  // Soft trial-gate. Returns 402 on a small allowlist of expensive write
  // endpoints when the tenant's trial expired without conversion. Reads,
  // SDK callbacks, click ingestion, billing routes, and auth all stay
  // open. Mounted right after tenantMiddleware so it has tenant scope.
  // Brand-approval gate. 403s the "go live" write actions (invite partner,
  // creator self-signup, roster import, marketplace publish, creator-app
  // approval) while a brand is still pending review. Config + reads stay
  // open so the brand can set up. Mounted BEFORE trialGate so a pending
  // brand hears "you're under review" rather than "pick a plan" — approval
  // is the earlier gate. Both run after tenantMiddleware for tenant scope.
  app.use(approvalGate);

  app.use(trialGate);

  // Tenant-path form of the API reference (/t/<slug>/openapi.json).
  app.use(openapiRouter);
  app.use(authRouter);
  app.use(partnerAuthRouter);
  app.use(twoFactorRouter);
  app.use(passwordTenantRouter);
  app.use(portalDomainsRouter);
  app.use(partnerSignupRouter);
  app.use(adminsRouter);
  app.use(auditLogRouter);
  app.use(settingsRouter);
  app.use(uploadsRouter);
  app.use(brandResourcesRouter);
  app.use(funnelRouter);
  app.use(trackingHealthRouter);
  app.use(referralsRouter);
  app.use(journeyRouter);
  app.use(recruitsRouter);
  app.use(fraudReviewRouter);
  app.use(webhooksRouter);
  app.use(identifyRouter);
  app.use(eventsRouter);
  app.use(conversionsRouter);
  app.use(refundsRouter);
  app.use(partnersRouter);
  app.use(partnerSigninLinkRouter);
  app.use(programsRouter);
  app.use(linksRouter);
  app.use(clicksRouter);
  app.use(networkRecipientsRouter);
  app.use(dashboardRouter);
  app.use(apiKeysRouter);
  app.use(connectRouter);
  app.use(stripeAppRouter);
  app.use(payoutsRouter);
  app.use(paypalRouter);
  app.use(brandStripeSandboxRouter);
  app.use(brandStripeRouter);
  app.use(recoveryRouter);
  app.use(commissionsRouter);
  app.use(bonusesRouter);
  app.use(bountiesRouter);
  app.use(exportRouter);
  app.use(importPartnersRouter);
  app.use(couponsRouter);
  app.use(billingRouter);
  app.use(fundingRouter);
  app.use(adminOverviewRouter);
  app.use(networkPartnerRouter);
  app.use(accountDeletionRouter);
  app.use(accountLocationRouter);
  app.use(partnerCampaignsRouter);
  app.use(partnerPostbacksRouter);
  app.use(payoutProfilesRouter);
  app.use(onboardingRouter);
  // Read-only MCP server for the brand's AI agents (docs/mcp.md).
  app.use(mcpRouter);

  // Nothing matched: answer in the API's own error shape, not Express's
  // default HTML "Cannot GET /…" page. A /t/<slug>/ path whose workspace
  // doesn't exist is answered earlier, by tenantMiddleware.
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    req.log?.error({ err }, 'request_failed');
    // Echo message + stack to stderr so CI logs surface 500s that the
    // test harness would otherwise swallow. Safe — these are
    // unauthenticated server-side error paths; we're logging them
    // anyway via pino when the logger's on.
    console.error(`[500] ${req.method} ${redactUrl(req.originalUrl ?? req.url)} ${err?.message}\n${err?.stack ?? ''}`);
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
