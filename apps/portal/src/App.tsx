import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { createBrowserRouter, Link, Navigate, Route, RouterProvider, Routes, useLocation, useNavigate, useRouteError } from 'react-router';
import {
  LayoutDashboard,
  Link2,
  Receipt,
  Banknote,
  CreditCard,
  Users,
  Tag,
  ShieldCheck,
  Download,
  LifeBuoy,
  LogOut,
  Webhook,
  Settings,
  Mail,
  UserCog,
  Globe,
  Megaphone,
  Inbox,
  ChevronRight,
  ChevronsUpDown,
  Check,
  Plus,
  X,
  Menu,
  Palette,
  AlertTriangle,
  Trophy,
  KeyRound,
  Landmark,
  CalendarCheck,
  MessagesSquare,
  UserCheck,
  UserPlus,
  Activity,
  Route as RouteIcon,
  Lock,
  History,
  Handshake,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { clearApiKey, api, ApiError, TWO_FACTOR_REQUIRED, type Principal } from './api.js';
import { useTenantBase } from './tenant-base.js';
import { alpha, theme } from './theme.js';
import { useIsMobile } from './lib/useMediaQuery.js';
import { ConfirmPrompt } from './lib/ConfirmAction.js';
import { useBrand, useConnectPayouts, usePublicBrand } from './lib/useBrand.js';
import { listingSteps, type BrandOnboardingStatus } from './lib/listing-steps.js';
import { signOutOfWorkspace } from './lib/sign-out.js';
import { Dashboard } from './pages/Dashboard.js';
import { LinksPage } from './pages/Links.js';
import { CommissionsPage } from './pages/Commissions.js';
import { AdminPartnerReferrals, ReferralsPage } from './pages/Referrals.js';
import { RecruitPage, useShowRecruiting } from './pages/PartnerRecruiting.js';
import { PayoutsPage } from './pages/Payouts.js';
import { ConnectPage } from './pages/Connect.js';
import { PayoutDetailsPage } from './pages/PayoutDetails.js';
import { AdminPartners } from './pages/AdminPartners.js';
import { AdminPartnerPrograms } from './pages/AdminPartnerPrograms.js';
import { AdminPartnerCoupons } from './pages/AdminPartnerCoupons.js';
import { AdminPartnerCommission } from './pages/AdminPartnerCommission.js';
import { AdminPrograms } from './pages/AdminPrograms.js';
import { AdminReview } from './pages/AdminReview.js';
import { AdminExport } from './pages/AdminExport.js';
import { LoginPage } from './pages/auth/Login.js';
import { MagicLandingPage } from './pages/auth/MagicLanding.js';
import { WebhooksPage } from './pages/admin/Webhooks.js';
import { AdminIntegrations } from './pages/admin/Integrations.js';
import { AdminTrackingHealth } from './pages/admin/TrackingHealth.js';
import { AdminJourney } from './pages/admin/Journey.js';
import { AdminSettings } from './pages/admin/Settings.js';
import { AdminBilling } from './pages/admin/Billing.js';
import { SetupWizardGate, SetupWizardPage, useSetupWizard } from './pages/admin/SetupWizard.js';
import { AdminWhiteLabel } from './pages/admin/WhiteLabel.js';
import { AdminAdmins } from './pages/admin/Admins.js';
import { AdminAuditLog } from './pages/admin/AuditLog.js';
import { AdminNetwork } from './pages/admin/Network.js';
import { AdminNetworkComplete } from './pages/admin/NetworkComplete.js';
import { AdminNetworkRequests } from './pages/admin/NetworkRequests.js';
import { AdminNetworkCreators } from './pages/admin/NetworkCreators.js';
import { NetworkCreatorStorefrontPage } from './pages/admin/NetworkCreatorStorefront.js';
import { IndexedCreatorPage } from './pages/admin/NetworkIndexedCreators.js';
import { AdminNetworkBookings } from './pages/admin/NetworkBookings.js';
import { AdminNetworkBookingReport } from './pages/admin/NetworkBookingReport.js';
import { AdminNetworkClaim, AdminNetworkMessages, AdminNetworkThread, useBrandUnreadMessages } from './pages/admin/NetworkMessages.js';
import { UnreadDot } from './pages/creator/conversation-shared.js';
import { AdminNetworkBilling } from './pages/admin/NetworkBilling.js';
import { AdminNetworkPromote, fetchPromoteState, PROMOTE_STATE_KEY } from './pages/admin/NetworkPromote.js';
import { BrandLocationPrompt, useBrandLocationMissing } from './pages/admin/BrandLocation.js';
import { DiscoverPage } from './pages/partner/Discover.js';
import { OfferingDetailPage } from './pages/partner/OfferingDetail.js';
import { VendorDetailPage } from './pages/partner/VendorDetail.js';
import { MyAffiliationsPage } from './pages/partner/MyAffiliations.js';
import { MyRequestsPage } from './pages/partner/MyRequests.js';
import { MyProfilePage } from './pages/partner/MyProfile.js';
import { NetworkProfileBanner } from './pages/partner/NetworkProfileBanner.js';
import { NetworkListingNotice } from './pages/admin/NetworkListingNotice.js';
import { NetworkConsentPrompt, usePartnerNetworkAccess } from './pages/partner/NetworkConsent.js';
import { PartnerPostbacksPage } from './pages/partner/Postbacks.js';
import { PartnerBountiesPage } from './pages/partner/Bounties.js';
import { AdminProgramBounties } from './pages/AdminProgramBounties.js';
import { InstallPage } from './pages/Install.js';
import { LandingPage } from './pages/Landing.js';
import { SignupPage } from './pages/Signup.js';
import { SigninPage } from './pages/Signin.js';
import { WorkspacesPage } from './pages/Workspaces.js';
import { GoCreatorPage } from './pages/GoLinks.js';
import { AddBrandPage } from './pages/AddBrand.js';
import { PartnerJoinPage } from './pages/PartnerJoin.js';
import { BrandDocument } from './lib/BrandDocument.js';
import { UnsavedChangesGuard } from './lib/useUnsavedChanges.js';
import { isViewOnly, ViewOnlyBadge, ViewOnlyProvider } from './lib/viewOnly.js';
import { ThemeToggle } from './lib/ThemeToggle.js';
import { CookieSettingsButton } from './lib/ConsentBanner.js';
import { PlatformMagicLandingPage } from './pages/auth/PlatformMagicLanding.js';
import { PlatformTwoFactorPage, TwoFactorChallenge, TwoFactorSetupGate } from './pages/auth/TwoFactor.js';
import { PlatformLoginPage } from './pages/platform/PlatformLogin.js';
import { PlatformAuthPage } from './pages/platform/PlatformAuth.js';
import { PlatformConsole } from './pages/platform/PlatformConsole.js';
import { CreatorSignupPage } from './pages/creator/CreatorSignup.js';
import { CreatorSigninPage } from './pages/creator/CreatorSignin.js';
import { CreatorMagicLandingPage } from './pages/creator/CreatorMagicLanding.js';
import { CreatorResetPasswordPage } from './pages/creator/CreatorResetPassword.js';
import { CreatorShell } from './pages/creator/CreatorShell.js';
import { CreatorPublicProfilePage } from './pages/creator/CreatorPublicProfile.js';
import { PublicReportPage } from './pages/PublicReport.js';
import { BookingConfirmPage } from './pages/creator/BookingConfirm.js';
import { CreatorIndexClaimPage } from './pages/creator/CreatorIndexClaim.js';
import { FraudReviewPage } from './pages/FraudReview.js';
import { ResetPasswordPage, TenantResetPasswordPage } from './pages/auth/ResetPassword.js';
import { AccountPage, TenantAccountPage } from './pages/Account.js';

interface AuthState {
  loading: boolean;
  principal: Principal | null;
  /** Signed in, but the two-step code isn't in yet. */
  twoFactorPending?: boolean;
}

interface InstallStatus {
  needsSetup: boolean;
  reason?: 'multi_tenant';
}

/**
 * A data router at the root, so useBlocker works (UnsavedChangesGuard asks
 * before Back leaves unsaved edits). The routes stay descendant <Routes>.
 */
export function App() {
  const [router] = useState(() =>
    createBrowserRouter([{ path: '*', element: <AppRoutes />, errorElement: <RethrowRouteError /> }]),
  );
  return <RouterProvider router={router} />;
}

/**
 * Leaves a render error uncaught, as it was under BrowserRouter: React
 * Router's default error page would show the stack trace.
 */
function RethrowRouteError(): never {
  throw useRouteError();
}

function AppRoutes() {
  // First-run gate. Three modes the probe can return:
  //   { needsSetup: true }                     — single-tenant, no admin yet
  //   { needsSetup: false }                    — single-tenant, ready
  //   { needsSetup: false, reason: 'multi_tenant' } — multi-tenant deploy
  //
  // Multi-tenant flips the routing entirely: root is the public landing,
  // /signup creates a tenant, and the Shell only mounts under /t/<slug>/.
  const install = useQuery({
    queryKey: ['install-status'],
    queryFn: async () => {
      const r = await fetch('/api/install/status');
      return (await r.json()) as InstallStatus;
    },
    staleTime: Infinity,
  });

  // White-label custom-domain probe. On portal.<tenant>.com the API
  // resolves the tenant from the Host header, so a PREFIX-LESS /api/branding
  // returns the tenant's slug — on the platform origin it returns null.
  // A host-resolved tenant means the whole origin belongs to that tenant:
  // mount the Shell at root (like single-tenant) instead of the platform
  // landing/signup table, so emailed links to /auth/magic and deep links
  // like /admin/billing work without a /t/<slug>/ prefix.
  const isMultiTenant = install.data?.reason === 'multi_tenant';
  const hostBrand = useQuery({
    queryKey: ['host-tenant-probe'],
    enabled: isMultiTenant,
    queryFn: async () => {
      const r = await fetch('/api/branding', { credentials: 'include' });
      if (!r.ok) return { tenantSlug: null };
      return (await r.json()) as { tenantSlug: string | null };
    },
    staleTime: Infinity,
  });

  if (install.isLoading) return null;
  if (isMultiTenant && hostBrand.isPending) return null;
  const needsSetup = install.data?.needsSetup ?? false;
  const hostTenantSlug = isMultiTenant ? (hostBrand.data?.tenantSlug ?? null) : null;

  return (
    <>
      <BrandDocument />
      <UnsavedChangesGuard />
      <Routes>
        {isMultiTenant && hostTenantSlug ? (
          <>
            {/* Custom-domain origin — the whole host is one tenant. */}
            <Route path="/login" element={<LoginPage />} />
            <Route path="/join" element={<PartnerJoinPage />} />
            <Route path="/auth/magic" element={<MagicLandingPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage loginPath="/login" />} />
            <Route path="/go/creators/:handle" element={<GoCreatorPage multiTenant={false} />} />
            <Route path="/*" element={<Shell />} />
          </>
        ) : isMultiTenant ? (
          <>
            <Route path="/" element={<LandingPage />} />
            <Route path="/signup" element={<SignupPage />} />
            <Route path="/signin" element={<SigninPage />} />
            <Route path="/signin/two-factor" element={<PlatformTwoFactorPage />} />
            <Route path="/workspaces" element={<WorkspacesPage />} />
            <Route path="/brands/new" element={<AddBrandPage />} />
            <Route path="/account" element={<AccountPage />} />
            {/* Platform-password reset links (brand admins; ?scope=account). */}
            <Route path="/reset-password" element={<ResetPasswordPage loginPath="/signin" />} />
            {/* Platform-identity magic link (one email regardless of how many brands you admin). */}
            <Route path="/auth/magic" element={<PlatformMagicLandingPage />} />
            {/* Platform-ops console — OpenPartner staff, separate operator session. */}
            <Route path="/platform/login" element={<PlatformLoginPage />} />
            <Route path="/platform/auth" element={<PlatformAuthPage />} />
            <Route path="/platform/reset-password" element={<ResetPasswordPage loginPath="/platform/login" variant="ops" />} />
            <Route path="/platform/*" element={<PlatformConsole />} />
            {/* Platform-level Creator surfaces — separate auth from vendor admins. */}
            <Route path="/creator/signup" element={<CreatorSignupPage />} />
            <Route path="/creator/login" element={<CreatorSigninPage />} />
            <Route path="/creator/auth/magic" element={<CreatorMagicLandingPage />} />
            {/* The Network's "forgot password" link. */}
            <Route path="/creator/reset-password" element={<CreatorResetPasswordPage />} />
            {/* The creator index's invite email (claim works signed out). */}
            <Route path="/creator/claim" element={<CreatorIndexClaimPage />} />
            <Route path="/creator/*" element={<CreatorShell />} />
            {/* Public creator profiles — no auth, browsable from anywhere. */}
            <Route path="/creators/:handle" element={<CreatorPublicProfilePage />} />
            {/* A shared booking report; the token is in the URL fragment. */}
            <Route path="/reports" element={<PublicReportPage />} />
            {/* A brand confirming a booking request sent from a creator's storefront. */}
            <Route path="/booking/confirm" element={<BookingConfirmPage />} />
            {/* A creator's in-app storefront in whichever workspace the brand
                signs in to — the public storefront links here. */}
            <Route path="/go/creators/:handle" element={<GoCreatorPage multiTenant />} />
            <Route path="/t/:slug/login" element={<LoginPage />} />
            <Route path="/t/:slug/join" element={<PartnerJoinPage />} />
            <Route path="/t/:slug/auth/magic" element={<MagicLandingPage />} />
            <Route path="/t/:slug/reset-password" element={<TenantResetPasswordPage />} />
            <Route path="/t/:slug/*" element={<Shell />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </>
        ) : needsSetup ? (
          <>
            <Route path="/install" element={<InstallPage />} />
            <Route path="/auth/magic" element={<MagicLandingPage />} />
            <Route path="*" element={<Navigate to="/install" replace />} />
          </>
        ) : (
          <>
            <Route path="/install" element={<Navigate to="/" replace />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/join" element={<PartnerJoinPage />} />
            <Route path="/auth/magic" element={<MagicLandingPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage loginPath="/login" />} />
            <Route path="/go/creators/:handle" element={<GoCreatorPage multiTenant={false} />} />
            <Route path="/*" element={<Shell />} />
          </>
        )}
      </Routes>
    </>
  );
}

function Shell() {
  const [auth, setAuth] = useState<AuthState>({ loading: true, principal: null });
  const location = useLocation();
  const tenantBase = useTenantBase();
  const isMobile = useIsMobile();
  // White-label tenants are isolated from the shared Network — gate the
  // Network/Discover routes on this so direct navigation can't reach them
  // even though the nav links are also hidden.
  const { whiteLabel, isLoading: brandLoading } = useBrand();
  // Brand approval gate: /branding carries the tenant's approvalStatus.
  // usePublicBrand hits it through api() so it's tenant-scoped under the
  // /t/<slug>/ prefix (a prefix-less fetch would resolve to the platform
  // origin and never see the tenant's status).
  const { approvalStatus } = usePublicBrand();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const qc = useQueryClient();
  const [whoamiRound, setWhoamiRound] = useState(0);

  useEffect(() => {
    api<Principal>('/auth/whoami')
      .then((p) => setAuth({ loading: false, principal: p }))
      .catch((e) =>
        setAuth({ loading: false, principal: null, twoFactorPending: e instanceof ApiError && e.message === TWO_FACTOR_REQUIRED }),
      );
  }, [whoamiRound]);

  /** The code is in, or two-step is set up: read who's signed in again,
   *  and drop whatever was refused before. */
  const reloadAuth = () => {
    qc.invalidateQueries();
    setAuth({ loading: true, principal: null });
    setWhoamiRound((n) => n + 1);
  };

  // Close the drawer whenever the route changes — a NavItem tap navigates,
  // which should dismiss the overlay. Also covers backdrop/programmatic nav.
  useEffect(() => {
    setDrawerOpen(false);
  }, [location.pathname]);

  // Partners: the Network section applies when the brand offers it or the
  // partner opted in (they can always reach the setting to leave). Waited
  // on so a deep link to /network/... isn't routed away while it loads.
  const partnerNetwork = usePartnerNetworkAccess(auth.principal?.role === 'partner');
  // Hosted brands from before signup asked where they're based.
  const brandLocationMissing = useBrandLocationMissing(auth.principal?.role === 'admin');
  const setupWizard = useSetupWizard(auth.principal?.role === 'admin' && !isViewOnly(auth.principal));

  if (auth.loading || brandLoading || partnerNetwork.loading) return <CenteredMessage>Loading…</CenteredMessage>;
  // Two-step sign-in (docs/two-step-sign-in.md): a sign-in waiting for its
  // code, whichever way in it took, and a brand that requires it of an
  // admin who hasn't set it up.
  if (auth.twoFactorPending) return <TwoFactorChallenge onDone={reloadAuth} />;
  if (!auth.principal) return <Navigate to={`${tenantBase}/login`} state={{ from: location }} replace />;
  const twoFactor = auth.principal.twoFactor;
  if (twoFactor?.required && !twoFactor.verified) return <TwoFactorSetupGate onDone={reloadAuth} />;

  const showNetwork = !whiteLabel && (auth.principal.role === 'admin' ? true : partnerNetwork.show);
  // The one-time "join the Network?" prompt: partners the brand offers it
  // to who haven't answered yet.
  const showNetworkConsentPrompt =
    auth.principal.role === 'partner' && !!partnerNetwork.consent?.offered && partnerNetwork.consent.status === null;
  // A partner browsing the Network acts as a Network creator, so the same
  // incomplete-profile gate applies; nudge them on those pages (not on the
  // profile page itself).
  const shellPath = location.pathname.slice(tenantBase.length);
  const showNetworkProfileBanner =
    auth.principal.role === 'partner' &&
    showNetwork &&
    shellPath.startsWith('/network/') &&
    !shellPath.startsWith('/network/profile');
  // A brand whose marketplace listing is still in review (or turned down)
  // hears it on its Network pages. A brand still in signup review already
  // has the banner above, which covers the listing.
  const showNetworkListingNotice =
    auth.principal.role === 'admin' &&
    showNetwork &&
    approvalStatus !== 'pending' &&
    shellPath.startsWith('/admin/network/');

  // The first-run setup wizard is a page of its own, without the menu: an
  // admin who can edit, on the path the dashboard sends new brands to.
  const canSetUp = auth.principal.role === 'admin' && !isViewOnly(auth.principal);
  const onSetup = shellPath.replace(/\/$/, '') === '/setup';
  // A brand in signup review with a step of its own still open has no other
  // page: every path leads to the wizard (wizard.required, onboarding.ts).
  // Nothing renders while that is being read, so no page flashes first; a
  // failed read shows the portal. A view-only seat can't do the steps, so
  // it isn't held.
  if (canSetUp && !onSetup) {
    if (setupWizard.isPending) return <CenteredMessage>Loading…</CenteredMessage>;
    if (setupWizard.data?.wizard?.required) return <Navigate to={`${tenantBase}/setup`} replace />;
  }
  if (canSetUp && onSetup) {
    return (
      <ViewOnlyProvider principal={auth.principal}>
        <SetupWizardPage />
      </ViewOnlyProvider>
    );
  }

  const shell = (
    <div style={{ display: 'flex', minHeight: '100vh', background: theme.bg }}>
      {isMobile ? (
        <MobileDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)}>
          <Sidebar principal={auth.principal} variant="drawer" />
        </MobileDrawer>
      ) : (
        <Sidebar principal={auth.principal} />
      )}
      {/* The window scrolls, not main. overflow-x: clip (unlike auto) keeps
          main from being a scroll container, so position: sticky inside it
          (the mobile top bar, the Settings section menu) sticks to the
          viewport. Wide content scrolls in its own wrapper. */}
      <main style={{ flex: 1, minWidth: 0, overflowX: 'clip' }}>
        {isMobile && <MobileTopBar onMenu={() => setDrawerOpen(true)} />}
        {auth.principal.role === 'admin' && approvalStatus === 'pending' && <PendingReviewBanner isMobile={isMobile} />}
        {auth.principal.role === 'admin' && brandLocationMissing && !isViewOnly(auth.principal) && (
          <BrandLocationPrompt isMobile={isMobile} />
        )}
        {showNetworkConsentPrompt && <NetworkConsentPrompt isMobile={isMobile} />}
        {showNetworkProfileBanner && <NetworkProfileBanner isMobile={isMobile} />}
        {showNetworkListingNotice && <NetworkListingNotice isMobile={isMobile} />}
        <Routes>
          <Route
            index
            element={
              <SetupWizardGate enabled={canSetUp}>
                <Dashboard principal={auth.principal} />
              </SetupWizardGate>
            }
          />

          <Route path="links" element={<LinksPage principal={auth.principal} />} />
          <Route path="commissions" element={<CommissionsPage principal={auth.principal} />} />
          <Route path="payouts" element={<PayoutsPage principal={auth.principal} />} />
          <Route path="connect" element={<ConnectPage principal={auth.principal} />} />
          <Route path="payout-details" element={<PayoutDetailsPage principal={auth.principal} />} />
          <Route path="account" element={<TenantAccountPage />} />

          {/* Network discovery — open to anyone signed in (vendor admin can
              browse too). Hidden entirely for white-label tenants. */}
          {showNetwork && (
            <>
              <Route path="network/discover" element={<DiscoverPage />} />
              <Route path="network/offerings/:id" element={<OfferingDetailPage principal={auth.principal} />} />
              <Route path="network/vendors/:id" element={<VendorDetailPage />} />
            </>
          )}

          {/* Partner-only Network surfaces. */}
          {auth.principal.role === 'partner' && (
            <>
              {showNetwork && (
                <>
                  <Route path="network/affiliations" element={<MyAffiliationsPage />} />
                  <Route path="network/requests" element={<MyRequestsPage />} />
                  <Route path="network/profile" element={<MyProfilePage />} />
                </>
              )}
              <Route path="referrals" element={<ReferralsPage principal={auth.principal} />} />
              <Route path="recruit" element={<RecruitPage principal={auth.principal} />} />
              <Route path="coupons" element={<AdminPartnerCoupons ownPartnerId={auth.principal.partnerId!} />} />
              <Route path="postbacks" element={<PartnerPostbacksPage principal={auth.principal} />} />
              <Route path="bounties" element={<PartnerBountiesPage />} />
            </>
          )}

          {auth.principal.role === 'admin' && (
            <>
              <Route path="admin/partners" element={<AdminPartners />} />
              <Route path="admin/partners/:id/programs" element={<AdminPartnerPrograms />} />
              <Route path="admin/partners/:id/coupons" element={<AdminPartnerCoupons />} />
              <Route path="admin/partners/:id/referrals" element={<AdminPartnerReferrals />} />
              <Route path="admin/partners/:id/commission" element={<AdminPartnerCommission />} />
              <Route path="admin/programs" element={<AdminPrograms />} />
              <Route path="admin/programs/:id/bounties" element={<AdminProgramBounties />} />
              <Route path="admin/review" element={<AdminReview />} />
              {/* The export is every customer and partner at once: not a view-only seat's. */}
              <Route path="admin/export" element={isViewOnly(auth.principal) ? <Navigate to="/" replace /> : <AdminExport />} />
              <Route path="admin/fraud-review" element={<FraudReviewPage />} />
              <Route path="admin/webhooks" element={<WebhooksPage />} />
              <Route path="admin/integrations" element={<AdminIntegrations />} />
              <Route path="admin/tracking-health" element={<AdminTrackingHealth />} />
              <Route path="admin/journey" element={<AdminJourney />} />
              <Route path="admin/admins" element={<AdminAdmins />} />
              <Route path="admin/audit-log" element={isViewOnly(auth.principal) ? <Navigate to="/" replace /> : <AdminAuditLog />} />
              <Route path="admin/settings" element={<AdminSettings />} />
              <Route path="admin/billing" element={<AdminBilling />} />
              <Route path="admin/white-label" element={<AdminWhiteLabel />} />
              {/* Brand-side Network management — isolated for white-label. */}
              {!whiteLabel && (
                <>
                  <Route path="admin/network" element={<AdminNetwork />} />
                  <Route path="admin/network/complete" element={<AdminNetworkComplete />} />
                  <Route path="admin/network/requests" element={<AdminNetworkRequests />} />
                  <Route path="admin/network/creators" element={<AdminNetworkCreators />} />
                  <Route path="admin/network/creators/:handle" element={<NetworkCreatorStorefrontPage />} />
                  <Route path="admin/network/indexed-creators/:id" element={<IndexedCreatorPage />} />
                  <Route path="admin/network/bookings" element={<AdminNetworkBookings />} />
                  <Route path="admin/network/bookings/:id/report" element={<AdminNetworkBookingReport />} />
                  <Route path="admin/network/messages" element={<AdminNetworkMessages />} />
                  <Route path="admin/network/messages/:id" element={<AdminNetworkThread />} />
                  <Route path="admin/network/claim" element={<AdminNetworkClaim />} />
                  <Route path="admin/network/billing" element={<AdminNetworkBilling />} />
                  <Route path="admin/network/promote/*" element={<AdminNetworkPromote />} />
                </>
              )}
            </>
          )}

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </div>
  );
  return <ViewOnlyProvider principal={auth.principal}>{shell}</ViewOnlyProvider>;
}

/** Mobile-only top bar: hamburger + brand. Sticky so it stays reachable
 *  while the page scrolls. Reuses the cached 'program-settings' query so
 *  the brand name/logo match the drawer without a second fetch. */
function MobileTopBar({ onMenu }: { onMenu: () => void }) {
  const { programName, logoUrl, whiteLabel } = useBrand();
  return (
    <header
      style={{
        position: 'sticky',
        top: 0,
        zIndex: 30,
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        height: 56,
        padding: '0 16px',
        background: theme.sidebar,
        borderBottom: `1px solid ${theme.borderSubtle}`,
      }}
    >
      <button
        onClick={onMenu}
        aria-label="Open menu"
        style={{
          background: 'transparent',
          border: 'none',
          color: theme.text,
          cursor: 'pointer',
          display: 'inline-flex',
          padding: 6,
          marginLeft: -6,
        }}
      >
        <Menu size={22} />
      </button>
      <BrandMark logoUrl={logoUrl} programName={programName} whiteLabel={whiteLabel} size={24} />
      <div style={{ fontSize: 15, fontWeight: 600, letterSpacing: '-0.01em' }}>{programName}</div>
    </header>
  );
}

/** Slide-in drawer shell for the mobile sidebar. Stays mounted so the
 *  panel can transition in/out; a tap on the backdrop or any nav link
 *  inside closes it (route-change in Shell also closes it). */
function MobileDrawer({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <>
      <div
        onClick={onClose}
        style={{
          position: 'fixed',
          inset: 0,
          background: theme.overlay,
          opacity: open ? 1 : 0,
          pointerEvents: open ? 'auto' : 'none',
          transition: 'opacity 180ms ease',
          zIndex: 49,
        }}
      />
      <div
        onClick={(e) => {
          if ((e.target as HTMLElement).closest('a')) onClose();
        }}
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          bottom: 0,
          width: 'min(280px, 84vw)',
          transform: open ? 'translateX(0)' : 'translateX(-100%)',
          transition: 'transform 200ms ease',
          boxShadow: open ? theme.shadowDrawer : 'none',
          display: 'flex',
          zIndex: 50,
        }}
      >
        {children}
      </div>
    </>
  );
}

export function Sidebar({ principal, variant = 'sidebar' }: { principal: Principal; variant?: 'sidebar' | 'drawer' }) {
  const nav = useNavigate();
  const tenantBase = useTenantBase();
  const { programName, supportEmail, logoUrl, whiteLabel } = useBrand();
  const connectPayouts = useConnectPayouts();
  const partnerNetwork = usePartnerNetworkAccess(principal.role === 'partner');
  // Only once a program pays for recruiting (or there are recruits to see).
  const showRecruiting = useShowRecruiting(principal);
  // Pages that need partners stay locked until the brand can take them.
  const locked = useSetupLock(principal.role === 'admin');
  // An admin's help comes from the platform; a partner's from the brand.
  const platformSupport = usePlatformSupport(principal.role === 'admin');
  const isDrawer = variant === 'drawer';

  return (
    <aside
      style={{
        // Sidebar: sticky + 100vh pins the aside to the viewport so the
        // middle nav's overflow:auto actually scrolls. Without this, the
        // aside would grow with the main content and the inner overflow
        // would never trigger.
        // Drawer (mobile): the MobileDrawer wrapper owns positioning; the
        // aside just fills it as a normal flex column.
        width: isDrawer ? '100%' : 248,
        height: isDrawer ? '100%' : '100vh',
        ...(isDrawer ? {} : { position: 'sticky', top: 0 }),
        background: theme.sidebar,
        borderRight: isDrawer ? 'none' : `1px solid ${theme.borderSubtle}`,
        display: 'flex',
        flexDirection: 'column',
        padding: '20px 14px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '4px 8px', marginBottom: 20 }}>
        <BrandMark logoUrl={logoUrl} programName={programName} whiteLabel={whiteLabel} size={26} />
        <div style={{ fontSize: 15, fontWeight: 600, letterSpacing: '-0.01em' }}>{programName}</div>
      </div>

      {principal.role === 'admin' ? (
        <IdentitySwitcher principal={principal} />
      ) : (
        <PrincipalChip principal={principal} />
      )}

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 14, overflow: 'auto' }}>
        {/* Top-level nav — no header, always visible. */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          <NavItem to="/" icon={<LayoutDashboard size={16} />}>Dashboard</NavItem>
          <NavItem to="/links" icon={<Link2 size={16} />} locked={locked}>Links</NavItem>
          {principal.role === 'partner' && <NavItem to="/referrals" icon={<UserCheck size={16} />}>Referrals</NavItem>}
          {principal.role === 'partner' && <NavItem to="/coupons" icon={<Tag size={16} />}>Coupons</NavItem>}
          {principal.role === 'partner' && <NavItem to="/bounties" icon={<Trophy size={16} />}>Bounties</NavItem>}
          {principal.role === 'partner' && showRecruiting && (
            <NavItem to="/recruit" icon={<UserPlus size={16} />}>Recruit partners</NavItem>
          )}
          <NavItem to="/commissions" icon={<Receipt size={16} />} locked={locked}>Commissions</NavItem>
          <NavItem to="/payouts" icon={<Banknote size={16} />} locked={locked}>Payouts</NavItem>
          {principal.role === 'partner' && <NavItem to="/payout-details" icon={<Landmark size={16} />}>Payout details</NavItem>}
          {/* Only where the brand pays through Connect; /connect itself
              still answers a bookmark (pages/Connect.tsx). */}
          {principal.role === 'partner' && connectPayouts && (
            <NavItem to="/connect" icon={<CreditCard size={16} />}>Stripe Connect</NavItem>
          )}
          {principal.role === 'partner' && <NavItem to="/postbacks" icon={<Webhook size={16} />}>Postbacks</NavItem>}
          {principal.role === 'partner' && <NavItem to="/account" icon={<KeyRound size={16} />}>Sign-in &amp; password</NavItem>}
        </div>

        {principal.role === 'partner' && partnerNetwork.show && (
          <NavSection title="Network" collapsible storageKey="partner-network">
            <NavItem to="/network/discover" icon={<Globe size={16} />}>Discover programs</NavItem>
            <NavItem to="/network/affiliations" icon={<Megaphone size={16} />}>My partnership</NavItem>
            <NavItem to="/network/requests" icon={<Inbox size={16} />}>My applications</NavItem>
            <NavItem to="/network/profile" icon={<UserCog size={16} />}>Network profile</NavItem>
          </NavSection>
        )}

        {principal.role === 'admin' && !whiteLabel && <NetworkNav locked={locked} />}

        {principal.role === 'admin' && (
          <NavSection title="Admin" collapsible storageKey="admin-admin">
            <NavItem to="/admin/partners" icon={<Users size={16} />} locked={locked}>Partners</NavItem>
            <NavItem to="/admin/programs" icon={<Tag size={16} />}>Programs</NavItem>
            <NavItem to="/admin/review" icon={<ShieldCheck size={16} />} locked={locked}>Review queue</NavItem>
            {!isViewOnly(principal) && <NavItem to="/admin/export" icon={<Download size={16} />}>Export / import</NavItem>}
            <NavItem to="/admin/fraud-review" icon={<ShieldCheck size={16} />} locked={locked}>Fraud review</NavItem>
            <NavItem to="/admin/webhooks" icon={<Webhook size={16} />}>Webhooks</NavItem>
            <NavItem to="/admin/integrations" icon={<Link2 size={16} />}>Integrations</NavItem>
            <NavItem to="/admin/tracking-health" icon={<Activity size={16} />}>Tracking health</NavItem>
            <NavItem to="/admin/journey" icon={<RouteIcon size={16} />} locked={locked}>Customer journey</NavItem>
            <NavItem to="/admin/admins" icon={<UserCog size={16} />}>Admins</NavItem>
            {!isViewOnly(principal) && <NavItem to="/admin/audit-log" icon={<History size={16} />}>Audit log</NavItem>}
            <NavItem to="/admin/settings" icon={<Settings size={16} />}>Settings</NavItem>
            <NavItem to="/admin/billing" icon={<CreditCard size={16} />}>Billing</NavItem>
            <NavItem to="/admin/white-label" icon={<Palette size={16} />}>White label</NavItem>
          </NavSection>
        )}
      </div>

      <ThemeToggle labels style={{ marginTop: 14 }} />

      <button
        onClick={async () => {
          await signOutOfWorkspace();
          nav(`${tenantBase}/login`);
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          marginTop: 8,
          background: 'transparent',
          color: theme.textMuted,
          border: `1px solid ${theme.borderSubtle}`,
          borderRadius: theme.radiusSm,
          padding: '9px 12px',
          fontSize: 13,
          cursor: 'pointer',
          transition: 'all 120ms',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = theme.surface;
          e.currentTarget.style.color = theme.text;
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = 'transparent';
          e.currentTarget.style.color = theme.textMuted;
        }}
      >
        <LogOut size={14} />
        Sign out
      </button>

      {(platformSupport ?? supportEmail) && (
        <a
          href={`mailto:${platformSupport ?? supportEmail}`}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            justifyContent: 'center',
            marginTop: 10,
            color: theme.textDim,
            fontSize: 12,
            textDecoration: 'none',
          }}
        >
          {platformSupport ? <LifeBuoy size={11} /> : <Mail size={11} />}
          {platformSupport ? `Help: ${platformSupport}` : supportEmail}
        </a>
      )}

      <CookieSettingsButton style={{ marginTop: 6, alignSelf: 'center' }} />
    </aside>
  );
}

/**
 * Admin sidebar chip with a multi-identity switcher popover.
 *
 * Two layers of switching:
 *   - Identities: sibling platform sessions in the device-local bundle.
 *     Listed by email. The active identity (whichever the
 *     op_platform_session cookie names) sits at the top; clicking another
 *     rotates that session's token and lands the user on /workspaces to
 *     pick a brand for it.
 *   - Workspaces: for the ACTIVE identity, the popover surfaces the
 *     brands that email admins so the user can switch tenant without
 *     re-entering the picker.
 *
 * "Add another account" goes to /signin — magic-link verify attaches the
 * new platform session to the existing bundle cookie if present, so the
 * stacked identity shows up here on next render.
 *
 * Degrades when /me/identities returns an empty bundle (legacy session
 * predating multi-identity): falls back to workspace-only mode.
 */
interface WorkspaceRow {
  tenantSlug: string;
  tenantDisplayName: string;
  adminId: string;
  activated: boolean;
  role?: 'admin' | 'viewer';
}

interface PlatformMe {
  email: string;
  workspaces: WorkspaceRow[];
}

interface IdentityRow {
  sessionId: string;
  email: string;
  lastSeenAt: string | null;
  createdAt: string;
  isActive: boolean;
}

interface IdentityList {
  bundleId: string | null;
  identities: IdentityRow[];
}

function IdentitySwitcher({ principal }: { principal: Principal }) {
  const [open, setOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  // Asked under the row, not with window.confirm: see ConfirmAction.
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const { label, initial, hue } = describePrincipal(principal);
  // On a white-label portal the multi-workspace machinery is platform UX
  // that must not leak: "Add another account" / "Create a new brand" talk
  // about OUR platform's accounts and plans, and their routes only exist
  // on the platform origin (dead links on a custom domain). The chip
  // itself (identity + sign out) stays.
  const { whiteLabel } = useBrand();
  const tenantBase = useTenantBase();

  // Best-effort: 401 just means no platform session (admin signed in via
  // api key or pre-platform-sessions session). We still render the chip;
  // the popover degrades to "current workspace only".
  const workspaces = useQuery({
    queryKey: ['platform-workspaces'],
    queryFn: async () => {
      const res = await fetch('/api/me/workspaces', { credentials: 'include' });
      if (res.status === 401) return { email: null, workspaces: [] as WorkspaceRow[] };
      if (!res.ok) throw new Error(`workspaces: ${res.status}`);
      return (await res.json()) as PlatformMe;
    },
    staleTime: 60_000,
    retry: false,
  });

  const identities = useQuery({
    queryKey: ['platform-identities'],
    queryFn: async () => {
      const res = await fetch('/api/me/identities', { credentials: 'include' });
      if (res.status === 401) return { bundleId: null, identities: [] as IdentityRow[] };
      if (!res.ok) throw new Error(`identities: ${res.status}`);
      return (await res.json()) as IdentityList;
    },
    staleTime: 60_000,
    retry: false,
  });

  // Resolve the current workspace by matching the slug in the URL (
  // /t/<slug>/...). Doing it from URL avoids passing slug through every
  // layer of the admin tree.
  const currentSlug = (() => {
    const m = window.location.pathname.match(/^\/t\/([^/]+)/);
    return m?.[1] ?? null;
  })();

  async function enter(slug: string): Promise<void> {
    if (slug === currentSlug) {
      setOpen(false);
      return;
    }
    setBusyAction(`enter:${slug}`);
    try {
      const res = await fetch('/api/workspaces/enter', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ slug }),
      });
      const body = (await res.json()) as { ok?: boolean; home?: string; error?: string };
      if (!res.ok || !body.ok || !body.home) {
        throw new Error(body.error ?? `enter: ${res.status}`);
      }
      // Hard reload into the new workspace — the api key + react-query
      // caches are scoped per-tenant in subtle ways (links, partner ids,
      // etc.); reload keeps state honest instead of trying to invalidate
      // every cache.
      window.location.assign(body.home);
    } catch {
      setBusyAction(null);
    }
  }

  async function switchIdentity(sessionId: string): Promise<void> {
    setBusyAction(`switch:${sessionId}`);
    try {
      const res = await fetch('/api/identities/switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ sessionId }),
      });
      if (!res.ok) throw new Error(`switch: ${res.status}`);
      // Backend cleared the tenant cookie — land on the workspace picker
      // so the user chooses which brand to enter as this identity.
      window.location.assign('/workspaces');
    } catch {
      setBusyAction(null);
    }
  }

  async function removeIdentity(sessionId: string): Promise<void> {
    setBusyAction(`remove:${sessionId}`);
    try {
      const res = await fetch(`/api/identities/${sessionId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const body = (await res.json()) as { ok?: boolean; fellThroughTo?: string | null };
      if (!res.ok || !body.ok) throw new Error(`remove: ${res.status}`);
      if (body.fellThroughTo) {
        // Server promoted a sibling; land on workspaces for that identity.
        window.location.assign('/workspaces');
      } else {
        // Was the only identity, or removed a non-active one — refresh
        // the popover data either way.
        await identities.refetch();
        setBusyAction(null);
      }
    } catch {
      setBusyAction(null);
    }
  }

  async function signOut(all: boolean): Promise<void> {
    setBusyAction(all ? 'signout-all' : 'signout');
    try {
      const res = await fetch('/api/auth/platform-signout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ all }),
      });
      const body = (await res.json()) as { fellThroughTo?: string };
      if (res.ok && body.fellThroughTo) {
        // Auto-fall-through to the next bundled identity — land on the
        // picker so user enters a workspace as that identity.
        window.location.assign('/workspaces');
      } else {
        clearApiKey();
        window.location.assign('/signin');
      }
    } catch {
      setBusyAction(null);
    }
  }

  const allWorkspaces = workspaces.data?.workspaces ?? [];
  const hasMany = allWorkspaces.length > 1;
  const identityRows = identities.data?.identities ?? [];
  const activeIdentity = identityRows.find((i) => i.isActive) ?? null;
  const otherIdentities = identityRows.filter((i) => !i.isActive);

  return (
    <div style={{ position: 'relative', marginBottom: 18 }}>
      <button
        onClick={() => {
          setOpen((v) => !v);
          setConfirmRemove(null);
        }}
        style={{
          width: '100%',
          background: theme.surface,
          border: `1px solid ${theme.borderSubtle}`,
          borderRadius: theme.radiusSm,
          padding: '10px 12px',
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          cursor: 'pointer',
          color: theme.text,
          textAlign: 'left',
        }}
      >
        <div
          style={{
            width: 28,
            height: 28,
            borderRadius: '50%',
            background: hue.bg,
            color: hue.fg,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 12,
            fontWeight: 600,
            flexShrink: 0,
          }}
        >
          {initial}
        </div>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              fontSize: 13,
              fontWeight: 500,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {label}
          </div>
          <div
            style={{
              fontSize: 11,
              color: theme.textDim,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {activeIdentity?.email ??
              workspaces.data?.email ??
              (isViewOnly(principal) ? principal.admin?.email : principal.role === 'admin' ? 'Admin' : '')}
          </div>
        </div>
        <ChevronsUpDown size={14} style={{ color: theme.textMuted }} />
      </button>
      {isViewOnly(principal) && <ViewOnlyBadge style={{ marginTop: 8 }} />}

      {open && (
        <>
          {/* Click-outside layer */}
          <div
            onClick={() => setOpen(false)}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 40,
            }}
          />
          <div
            style={{
              position: 'absolute',
              top: 'calc(100% + 6px)',
              left: 0,
              right: 0,
              background: theme.surface,
              border: `1px solid ${theme.borderSubtle}`,
              borderRadius: theme.radiusSm,
              boxShadow: theme.shadowPopover,
              padding: 6,
              zIndex: 41,
              maxHeight: 360,
              overflow: 'auto',
            }}
          >
            {(workspaces.isLoading || identities.isLoading) && (
              <div style={{ padding: '8px 10px', fontSize: 12, color: theme.textMuted }}>
                Loading…
              </div>
            )}

            {!workspaces.isLoading && hasMany && (
              <SwitcherSectionLabel>Brands for this account</SwitcherSectionLabel>
            )}
            {allWorkspaces.map((w) => {
              const active = w.tenantSlug === currentSlug;
              const busy = busyAction === `enter:${w.tenantSlug}`;
              return (
                <SwitcherRow
                  key={w.tenantSlug}
                  active={active}
                  busy={busy}
                  disabled={busyAction !== null}
                  onClick={() => enter(w.tenantSlug)}
                  title={w.tenantDisplayName}
                  subtitle={w.role === 'viewer' ? `/t/${w.tenantSlug}/ · View only` : `/t/${w.tenantSlug}/`}
                  right={busy ? <Spinner /> : active ? <Check size={14} style={{ color: theme.accentText }} /> : null}
                />
              );
            })}

            {otherIdentities.length > 0 && (
              <>
                <SwitcherSectionLabel>Other accounts</SwitcherSectionLabel>
                {otherIdentities.map((id) => {
                  const busy = busyAction === `switch:${id.sessionId}` || busyAction === `remove:${id.sessionId}`;
                  return (
                    <Fragment key={id.sessionId}>
                      <SwitcherRow
                        active={false}
                        busy={busy}
                        disabled={busyAction !== null}
                        onClick={() => switchIdentity(id.sessionId)}
                        title={id.email}
                        subtitle="Click to switch"
                        right={
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfirmRemove(id.sessionId);
                            }}
                            disabled={busyAction !== null}
                            title="Remove account from this device"
                            style={{
                              background: 'transparent',
                              border: 'none',
                              cursor: busyAction === null ? 'pointer' : 'wait',
                              color: theme.textDim,
                              padding: 2,
                              display: 'flex',
                            }}
                          >
                            {busy ? <Spinner /> : <X size={14} />}
                          </button>
                        }
                      />
                      {confirmRemove === id.sessionId && (
                        <div style={{ padding: '0 10px 8px' }}>
                          <ConfirmPrompt
                            prompt="Sign out on this device?"
                            confirmLabel="Yes, sign out"
                            onConfirm={() => {
                              setConfirmRemove(null);
                              void removeIdentity(id.sessionId);
                            }}
                            onCancel={() => setConfirmRemove(null)}
                          />
                        </div>
                      )}
                    </Fragment>
                  );
                })}
              </>
            )}

            <div
              style={{
                borderTop: `1px solid ${theme.borderSubtle}`,
                marginTop: 4,
                paddingTop: 4,
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <Link
                to={`${tenantBase}/account`}
                onClick={() => setOpen(false)}
                style={switcherActionStyle}
                onMouseEnter={switcherActionHoverOn}
                onMouseLeave={switcherActionHoverOff}
              >
                <KeyRound size={14} />
                Sign-in &amp; password
              </Link>
              {!whiteLabel && (
                <>
                  <a
                    href="/signin?add=1"
                    style={switcherActionStyle}
                    onMouseEnter={switcherActionHoverOn}
                    onMouseLeave={switcherActionHoverOff}
                  >
                    <Plus size={14} />
                    Add another account
                  </a>
                  {/* Honest label (§13): a new brand is its own independently-
                      billed tenant that shares this sign-in — not a free
                      addition to the current bill. The authenticated flow
                      reuses the platform email so the brand can never be
                      orphaned from this switcher. */}
                  <a
                    href="/brands/new"
                    style={switcherActionStyle}
                    onMouseEnter={switcherActionHoverOn}
                    onMouseLeave={switcherActionHoverOff}
                  >
                    <Plus size={14} />
                    Create a new brand (own plan)
                  </a>
                </>
              )}
              <button
                onClick={() => void signOut(false)}
                disabled={busyAction !== null}
                style={{ ...switcherActionStyle, background: 'transparent', cursor: busyAction === null ? 'pointer' : 'wait' }}
                onMouseEnter={switcherActionHoverOn}
                onMouseLeave={switcherActionHoverOff}
              >
                <LogOut size={14} />
                Sign out {activeIdentity ? activeIdentity.email : ''}
              </button>
              {identityRows.length > 1 && (
                <button
                  onClick={() => void signOut(true)}
                  disabled={busyAction !== null}
                  style={{ ...switcherActionStyle, background: 'transparent', cursor: busyAction === null ? 'pointer' : 'wait', color: theme.danger }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = theme.surface2;
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'transparent';
                  }}
                >
                  <LogOut size={14} />
                  Sign out all accounts
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// ---------- IdentitySwitcher small pieces ----------

function SwitcherSectionLabel({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        fontSize: 10,
        color: theme.textDim,
        textTransform: 'uppercase',
        letterSpacing: '0.05em',
        padding: '8px 10px 4px',
      }}
    >
      {children}
    </div>
  );
}

function SwitcherRow({
  active,
  busy,
  disabled,
  onClick,
  title,
  subtitle,
  right,
}: {
  active: boolean;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
  title: string;
  subtitle: string;
  right: ReactNode;
}) {
  return (
    <div
      onClick={() => {
        if (!disabled) onClick();
      }}
      style={{
        background: active ? theme.surface2 : 'transparent',
        borderRadius: 6,
        padding: '8px 10px',
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        cursor: disabled ? (busy ? 'wait' : 'not-allowed') : 'pointer',
        color: theme.text,
        opacity: disabled && !busy ? 0.5 : 1,
      }}
      onMouseEnter={(e) => {
        if (!active && !disabled) e.currentTarget.style.background = theme.surface2;
      }}
      onMouseLeave={(e) => {
        if (!active) e.currentTarget.style.background = 'transparent';
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: 13,
            fontWeight: 500,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {title}
        </div>
        <div
          style={{
            fontSize: 11,
            color: theme.textMuted,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {subtitle}
        </div>
      </div>
      {right}
    </div>
  );
}

function Spinner() {
  return <span style={{ fontSize: 11, color: theme.accentText }}>…</span>;
}

const switcherActionStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  padding: '8px 10px',
  borderRadius: 6,
  color: theme.textMuted,
  fontSize: 13,
  textDecoration: 'none',
  background: 'transparent',
  border: 'none',
  textAlign: 'left',
  cursor: 'pointer',
  width: '100%',
};

function switcherActionHoverOn(e: React.MouseEvent<HTMLElement>): void {
  e.currentTarget.style.background = theme.surface2;
  e.currentTarget.style.color = theme.text;
}
function switcherActionHoverOff(e: React.MouseEvent<HTMLElement>): void {
  e.currentTarget.style.background = 'transparent';
  e.currentTarget.style.color = theme.textMuted;
}

function PrincipalChip({ principal }: { principal: Principal }) {
  const { label, sublabel, initial, hue } = describePrincipal(principal);
  return (
    <div
      style={{
        background: theme.surface,
        border: `1px solid ${theme.borderSubtle}`,
        borderRadius: theme.radiusSm,
        padding: '10px 12px',
        marginBottom: 18,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
      }}
    >
      <div
        style={{
          width: 28,
          height: 28,
          borderRadius: '50%',
          background: hue.bg,
          color: hue.fg,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 12,
          fontWeight: 600,
        }}
      >
        {initial}
      </div>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 13, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</div>
        <div style={{ fontSize: 11, color: theme.textDim, textTransform: 'uppercase', letterSpacing: '0.05em' }}>{sublabel}</div>
      </div>
    </div>
  );
}

function describePrincipal(p: Principal): { label: string; sublabel: string; initial: string; hue: { bg: string; fg: string } } {
  if (p.role === 'admin') {
    const name = p.admin?.name ?? 'Admin';
    return {
      label: name,
      sublabel: p.source === 'env' ? 'admin (env)' : 'admin',
      initial: name[0]?.toUpperCase() ?? 'A',
      hue: { bg: theme.accentSoft, fg: theme.accentText },
    };
  }
  return {
    label: p.partner?.name ?? 'Partner',
    sublabel: 'partner',
    initial: p.partner?.name?.[0]?.toUpperCase() ?? 'P',
    hue: { bg: theme.infoChip, fg: theme.info },
  };
}

function NavSection({
  title,
  collapsible,
  storageKey,
  children,
}: {
  title: string;
  collapsible?: boolean;
  /** Required when collapsible — disambiguates sections that share a
   *  title (e.g. partner-side vs brand-side "Network"). Persists the
   *  open/closed state across page reloads. */
  storageKey?: string;
  children: ReactNode;
}) {
  // Default closed when collapsible — matches the user's stated
  // preference. localStorage persists per storageKey across reloads.
  const lsKey = storageKey ? `op:nav-collapsed:${storageKey}` : null;
  const [collapsed, setCollapsed] = useState(() => {
    if (!collapsible) return false;
    if (typeof window === 'undefined' || !lsKey) return true;
    const raw = window.localStorage.getItem(lsKey);
    if (raw === '0') return false;
    if (raw === '1') return true;
    return true; // default-collapsed when no preference yet
  });
  function toggle() {
    setCollapsed((prev) => {
      const next = !prev;
      if (lsKey && typeof window !== 'undefined') {
        window.localStorage.setItem(lsKey, next ? '1' : '0');
      }
      return next;
    });
  }

  const headerCommonStyle: React.CSSProperties = {
    fontSize: 11,
    color: theme.textDim,
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    fontWeight: 600,
    padding: '0 8px 8px',
  };

  return (
    <div>
      {collapsible ? (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!collapsed}
          style={{
            ...headerCommonStyle,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            width: '100%',
            background: 'transparent',
            border: 'none',
            cursor: 'pointer',
            // Only inherit font-family — the `font` shorthand would
            // reset fontSize/letterSpacing/fontWeight back to the UA
            // defaults (16px) and undo the headerCommonStyle spread.
            fontFamily: 'inherit',
          }}
        >
          <ChevronRight
            size={11}
            style={{
              transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)',
              transition: 'transform 100ms ease',
            }}
          />
          {title}
        </button>
      ) : (
        <div style={headerCommonStyle}>{title}</div>
      )}
      {!collapsed && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>{children}</div>
      )}
    </div>
  );
}

/** Network sidebar section. Before the brand connects it holds just "Get
 *  connected": the other pages all error out without a vendorToken. Once
 *  connected, the connection's settings live on Admin → Settings, so the
 *  section is only the pages brands work in. Billing is for self-hosted
 *  instances; hosted plans include the Network. */
/**
 * Why the pages that need partners are locked (API GET /admin/setup-lock):
 * the brand has no partner yet and isn't both approved and tracking-verified.
 * Null when nothing is locked, for partners, and until the answer arrives,
 * so a slow call never hides a page.
 */
function useSetupLock(enabled: boolean): string | null {
  const { data } = useQuery({
    queryKey: ['admin-setup-lock'],
    queryFn: () => api<{ locked: boolean; reason: 'review' | 'tracking' | null }>('/admin/setup-lock'),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
  if (!data?.locked) return null;
  return data.reason === 'review'
    ? 'Unlocks once your brand is approved and your tracking is verified'
    : 'Unlocks once your tracking is verified: send a test click from Tracking health';
}

/** The platform's support address, on a hosted brand whose operator set one. */
function usePlatformSupport(enabled: boolean): string | null {
  const { data } = useQuery({
    queryKey: ['admin-platform-support'],
    queryFn: () => api<{ email: string | null }>('/admin/platform-support'),
    enabled,
    staleTime: 10 * 60_000,
    retry: false,
  });
  return data?.email ?? null;
}

function NetworkNav({ locked }: { locked: string | null }) {
  const { data } = useQuery({
    queryKey: ['network-membership'],
    queryFn: () => api<{ enabled: boolean; hasVendorToken: boolean; tier?: 'hosted' | 'self_hosted' }>('/config/network'),
    staleTime: 60_000,
    retry: false,
  });
  const connected = !!(data?.enabled && data.hasVendorToken);
  const unread = useBrandUnreadMessages(connected);
  // Once the brand has set itself up as a promoter, its promoter pages get
  // a section of their own; until then Promote is one link, to the setup.
  const promote = useQuery({ queryKey: PROMOTE_STATE_KEY, queryFn: fetchPromoteState, enabled: connected, staleTime: 60_000, retry: false });
  const promoting = connected && !!promote.data?.profile?.active;
  return (
    <>
    <NavSection title="Network" collapsible storageKey="admin-network">
      {connected ? (
        <>
          <NavItem to="/admin/network/requests" icon={<Inbox size={16} />} locked={locked}>Requests</NavItem>
          <NavItem to="/admin/network/creators" icon={<Users size={16} />} locked={locked}>Discover creators</NavItem>
          <NavItem to="/admin/network/messages" icon={<MessagesSquare size={16} />} locked={locked}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              Messages <UnreadDot count={unread} />
            </span>
          </NavItem>
          <NavItem to="/admin/network/bookings" icon={<CalendarCheck size={16} />} locked={locked}>Bookings</NavItem>
          {!promoting && (
            <NavItem to="/admin/network/promote" icon={<Handshake size={16} />} locked={locked}>Promote</NavItem>
          )}
          {data?.tier !== 'hosted' && (
            <NavItem to="/admin/network/billing" icon={<CreditCard size={16} />}>Billing</NavItem>
          )}
        </>
      ) : (
        <NavItem to="/admin/network" icon={<Globe size={16} />} exact>Get connected</NavItem>
      )}
    </NavSection>
    {promoting && (
      <NavSection title="Promote" collapsible storageKey="admin-promote">
        <NavItem to="/admin/network/promote/discover" icon={<Globe size={16} />} locked={locked}>Programs</NavItem>
        <NavItem to="/admin/network/promote/affiliations" icon={<Handshake size={16} />} locked={locked}>Partnerships</NavItem>
        <NavItem to="/admin/network/promote/links" icon={<Link2 size={16} />} locked={locked}>Links and codes</NavItem>
        <NavItem to="/admin/network/promote/requests" icon={<Inbox size={16} />} locked={locked}>Applications</NavItem>
        <NavItem to="/admin/network/promote/profile" icon={<UserCog size={16} />} locked={locked}>Profile</NavItem>
      </NavSection>
    )}
    </>
  );
}

function NavItem({
  to,
  icon,
  children,
  exact,
  locked,
}: {
  to: string;
  icon: ReactNode;
  children: ReactNode;
  /** When true, this item only highlights on an exact pathname match.
   *  Use for parent routes whose children are also rendered as their
   *  own nav items — otherwise prefix-matching makes the parent stay
   *  highlighted alongside the active child. */
  exact?: boolean;
  /** Shown greyed out with a lock, not a link; the text says what unlocks it. */
  locked?: string | null;
}) {
  const location = useLocation();
  const tenantBase = useTenantBase();
  const href = to.startsWith('/') ? `${tenantBase}${to === '/' ? '' : to}` || '/' : to;
  if (locked) {
    return (
      <span
        title={locked}
        aria-disabled="true"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '8px 10px',
          borderRadius: 6,
          color: theme.textMuted,
          opacity: 0.55,
          fontSize: 13.5,
          cursor: 'not-allowed',
        }}
      >
        <span style={{ display: 'inline-flex' }}>{icon}</span>
        <span style={{ flex: 1 }}>{children}</span>
        <Lock size={12} aria-label="Locked" />
      </span>
    );
  }
  // Default prefix-match requires the next char to be '/' so that
  // '/admin/network' doesn't accidentally match '/admin/network-foo'
  // or '/admin/network-archive'. `exact` opts out of prefix matching
  // entirely for routes whose children have their own nav entries.
  const active =
    location.pathname === href ||
    (!exact && href !== '/' && location.pathname.startsWith(`${href}/`));
  return (
    <Link
      to={href}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '8px 10px',
        borderRadius: 6,
        background: active ? theme.surface : 'transparent',
        color: active ? theme.text : theme.textMuted,
        fontSize: 13.5,
        fontWeight: active ? 500 : 400,
        transition: 'all 120ms',
      }}
      onMouseEnter={(e) => {
        if (!active) {
          e.currentTarget.style.background = theme.surface;
          e.currentTarget.style.color = theme.text;
        }
      }}
      onMouseLeave={(e) => {
        if (!active) {
          e.currentTarget.style.background = 'transparent';
          e.currentTarget.style.color = theme.textMuted;
        }
      }}
    >
      <span style={{ display: 'inline-flex', color: active ? theme.accentText : 'inherit' }}>{icon}</span>
      {children}
    </Link>
  );
}

function Logo({ size = 26, alt = 'OpenPartner' }: { size?: number; alt?: string } = {}) {
  return (
    <img
      src="/logo-mark-green.svg"
      alt={alt}
      width={size}
      height={size}
      style={{ display: 'block' }}
    />
  );
}

/**
 * Brand mark for the portal header. Renders, in order of preference:
 *   1. the tenant's uploaded logo (`logoUrl`),
 *   2. for a white-label tenant with no logo, a neutral monogram from the
 *      brand name — NEVER the OpenPartner mark (that would leak platform
 *      branding into a white-label portal),
 *   3. otherwise the OpenPartner logo mark.
 */
function BrandMark({
  logoUrl,
  programName,
  whiteLabel,
  size = 26,
}: {
  logoUrl: string | null;
  programName: string;
  whiteLabel: boolean;
  size?: number;
}) {
  if (logoUrl) {
    return (
      <img
        src={logoUrl}
        alt={programName}
        style={{ width: size, height: size, borderRadius: 6, objectFit: 'contain', background: theme.surface2 }}
      />
    );
  }
  if (whiteLabel) {
    const initial = (programName.trim()[0] ?? '?').toUpperCase();
    return (
      <div
        aria-label={programName}
        style={{
          width: size,
          height: size,
          borderRadius: 6,
          background: theme.surface2,
          color: 'inherit',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: Math.round(size * 0.55),
          fontWeight: 700,
        }}
      >
        {initial}
      </div>
    );
  }
  return <Logo size={size} alt={programName} />;
}

/**
 * Slim banner shown to a brand admin while their workspace is in signup
 * review. It names the next numbered step to getting listed
 * (lib/listing-steps.ts) and links to it; once only our approval is left it
 * says so. It can't be dismissed: it goes when the brand is approved.
 * Only for approvalStatus === 'pending' (see Shell); never for partners.
 */
function PendingReviewBanner({ isMobile }: { isMobile: boolean }) {
  const tenantBase = useTenantBase();
  const { whiteLabel } = useBrand();
  // Shared with the dashboard's card (same key), so both name the same step.
  const { data } = useQuery({
    queryKey: ['admin-onboarding-status'],
    queryFn: () => api<BrandOnboardingStatus>('/admin/onboarding-status'),
    staleTime: 30_000,
    retry: false,
  });
  const listing = data ? listingSteps(data, { whiteLabel, tenantBase }) : null;
  const next = listing?.next ?? null;
  // Nothing left for the brand to do: the wait is ours, so it reads calmer.
  const waiting = !!listing && !next;
  const tone = waiting ? theme.info : theme.warn;
  return (
    <div style={{ maxWidth: 1280, margin: '0 auto', padding: isMobile ? '16px 16px 0' : '24px 40px 0' }}>
      <div
        role="status"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          background: waiting ? theme.infoSoft : theme.warnSoft,
          border: `1px solid ${alpha(tone, 0.333)}`,
          borderRadius: theme.radiusMd,
          padding: '12px 14px',
        }}
      >
        <AlertTriangle size={18} style={{ color: tone, flexShrink: 0 }} />
        <div style={{ flex: 1, minWidth: 0, fontSize: 13, lineHeight: 1.5, color: theme.text }}>
          {listing && next ? (
            <>
              <strong style={{ color: tone }}>{listing.title}.</strong>{' '}
              Step {next.number} of {listing.steps.length}:{' '}
              {next.href ? (
                <Link to={next.href} style={{ color: theme.text, fontWeight: 500 }}>
                  {next.label}
                </Link>
              ) : (
                next.label
              )}
            </>
          ) : listing ? (
            <>
              <strong style={{ color: tone }}>In review.</strong> Your steps are done. We&rsquo;ll email you when
              your brand is approved.
            </>
          ) : (
            <strong style={{ color: tone }}>Your brand is in review.</strong>
          )}
        </div>
      </div>
    </div>
  );
}

function CenteredMessage({ children }: { children: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', color: theme.textMuted }}>
      {children}
    </div>
  );
}
