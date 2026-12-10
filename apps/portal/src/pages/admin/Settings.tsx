import { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Settings as SettingsIcon, Mail, Wallet, Palette, Image as ImageIcon, Trash2, UserPlus, KeyRound, FileText } from 'lucide-react';
import { api, ApiError } from '../../api.js';
import { alpha, theme } from '../../theme.js';
import { Button, Card, ErrorBanner, Input, Label, Page, Select, Textarea } from '../../ui.js';
import { useBrand } from '../../lib/useBrand.js';
import { ConfirmAction } from '../../lib/ConfirmAction.js';
import { NetworkSettingsSection } from './NetworkSettingsSection.js';
import { PaypalPayoutsCard } from './PaypalPayoutsCard.js';
import { BrandStripeCard, useBrandStripe } from './BrandStripeCard.js';
import { StripeConnectSettingsSection, useStripeConnectSettings } from './StripeConnectSettingsSection.js';
import { ReferralStagesSection } from './ReferralStagesSection.js';
import { SettingsSections, type SettingsSection } from './SettingsSections.js';
import { useViewOnly, ViewOnlyFieldset } from '../../lib/viewOnly.js';

type PayoutRail = 'auto' | 'stripe_connect' | 'manual';
type PayoutCadence = 'weekly' | 'biweekly' | 'monthly' | 'manual';

interface PayoutSettings {
  rail: PayoutRail;
  /** Hundredths of a unit of thresholdCurrency. */
  thresholdCents: number;
  /** The brand's default currency. Absent from an API that predates it. */
  thresholdCurrency?: string;
  cadence: PayoutCadence;
}

/** Matches the API cap: 10,000,000 units of the default currency. */
const MAX_THRESHOLD_UNITS = 10_000_000;

/** Every ISO 4217 code the browser knows, labelled with its name. */
function currencyOptions(current: string): Array<{ code: string; label: string }> {
  let codes: string[] = [];
  try {
    codes = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('currency') ?? [];
  } catch {
    codes = [];
  }
  const all = Array.from(new Set([current, 'USD', 'EUR', 'GBP', 'INR', ...codes])).sort();
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames(['en'], { type: 'currency' });
  } catch {
    names = null;
  }
  return all.map((code) => {
    const name = names?.of(code);
    return { code, label: name && name !== code ? `${code} — ${name}` : code };
  });
}

interface ProgramSettings {
  partnerNetworkVisible: boolean;
  /** False on the hosted platform, where the toggle doesn't apply. */
  partnerNetworkToggleAvailable?: boolean;
  routerUrl: string | null;
  programName: string | null;
  supportEmail: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  brandColor: string | null;
  programTermsUrl: string | null;
  /** ISO 4217. Absent from an API that predates it. */
  defaultCurrency?: string;
  whiteLabel: boolean;
}

type BrandAssetKind = 'image' | 'snippet';

interface BrandAsset {
  id: string;
  kind: BrandAssetKind | 'document';
  label: string;
  description: string | null;
  url: string | null;
  body: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

type MailKind = 'smtp' | 'postmark' | 'none';

interface PublicMailSettings {
  kind: MailKind | null;
  from: string | null;
  smtp: { host: string; port: number; secure: boolean; user: string | null; hasPassword: boolean } | null;
  postmark: { hasToken: boolean; messageStream: string } | null;
}

export function AdminSettings() {
  // White-label workspaces are isolated from the Network, so it has no
  // section there.
  const { whiteLabel } = useBrand();
  const viewOnly = useViewOnly();
  // Its only choice is Custom accounts, which hosted instances don't offer.
  const customConnectAccounts = !!useStripeConnectSettings().data?.customAccountsAvailable;
  const brandStripe = !!useBrandStripe().data?.offered;
  const sections: SettingsSection[] = [
    { id: 'brand', group: 'Brand', label: 'Brand info', content: <ProgramSection /> },
    { id: 'resources', group: 'Brand', label: 'Brand resources', content: <BrandResourcesSection /> },
    { id: 'signups', group: 'Partners', label: 'Signups', content: <PartnerSignupSection /> },
    { id: 'portal-access', group: 'Partners', label: 'Portal access', content: <PartnerPortalAccessSection /> },
    { id: 'referral-stages', group: 'Partners', label: 'Referral stages', content: <ReferralStagesSection /> },
    ...(whiteLabel
      ? []
      : [{ id: 'network', group: 'Network', label: 'OpenPartner Network', content: <NetworkSettingsSection /> }]),
    { id: 'payouts', group: 'Payouts', label: 'Payouts', content: <PayoutSection /> },
    ...(customConnectAccounts
      ? [{ id: 'stripe-connect', group: 'Payouts', label: 'Stripe Connect', content: <StripeConnectSettingsSection /> }]
      : []),
    { id: 'statements', group: 'Payouts', label: 'Payout statements', content: <PayoutStatementsSection /> },
    ...(brandStripe ? [{ id: 'stripe-payouts', group: 'Payouts', label: 'Pay with Stripe', content: <BrandStripeCard /> }] : []),
    { id: 'paypal', group: 'Payouts', label: 'Pay with PayPal', content: <PaypalPayoutsCard /> },
    { id: 'email', group: 'Workspace', label: 'Email delivery', content: <MailSection /> },
    ...(viewOnly ? [] : [{ id: 'danger', group: 'Workspace', label: 'Danger zone', content: <DangerZone /> }]),
  ];
  return (
    <Page title="Settings" subtitle="How the partner portal identifies your brand, sends mail, and pays partners.">
      {/* A view-only seat sees every setting, with the forms disabled. */}
      <SettingsSections
        sections={viewOnly ? sections.map((x) => ({ ...x, content: <ViewOnlyFieldset>{x.content}</ViewOnlyFieldset> })) : sections}
      />
    </Page>
  );
}

// ---------- partner signups ----------

interface PartnerSignupSettings {
  policy: 'auto_approve' | 'require_review';
  disabled: boolean;
}

/**
 * Controls the public "become a partner" page (/join on a custom domain,
 * /t/<slug>/join otherwise) — open vs closed, and whether applications
 * activate immediately or wait for admin review. Invites always work
 * regardless of this setting.
 */
function PartnerSignupSection() {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ['partner-signup-settings'],
    queryFn: () => api<PartnerSignupSettings>('/config/partner-signup'),
  });
  const [saved, setSaved] = useState(false);

  const mut = useMutation({
    mutationFn: (patch: Partial<PartnerSignupSettings>) =>
      api<PartnerSignupSettings>('/config/partner-signup', { method: 'POST', body: patch }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['partner-signup-settings'] });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    },
  });

  // The join page lives at the tenant root: on a custom domain that's
  // https://<domain>/join; path-based it's /t/<slug>/join. Deriving from
  // the current URL keeps it correct in both cases.
  const joinUrl = `${window.location.origin}${window.location.pathname.match(/^\/t\/[^/]+/)?.[0] ?? ''}/join`;

  if (isLoading) return <Card>Loading…</Card>;
  const settings = data ?? { policy: 'auto_approve' as const, disabled: false };

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <UserPlus size={18} style={{ color: theme.accentText }} />
        <div style={{ fontSize: 15, fontWeight: 500 }}>Partner signups</div>
      </div>
      <ErrorBanner error={error ?? mut.error} />
      <div style={{ fontSize: 13, color: theme.textMuted, lineHeight: 1.6, marginBottom: 12 }}>
        Your public application page is{' '}
        <a href={joinUrl} target="_blank" rel="noreferrer" style={{ color: theme.accentText }}>
          {joinUrl}
        </a>
        . Direct invites always work, whatever you choose here.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 560 }}>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 13, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={!settings.disabled}
            onChange={(e) => mut.mutate({ disabled: !e.target.checked })}
            style={{ marginTop: 2 }}
          />
          <span>
            <strong>Accept public applications</strong>
            <span style={{ color: theme.textMuted, display: 'block' }}>
              Unchecked = the page shows &ldquo;signups closed&rdquo; and only invited partners can join —
              a fully curated roster.
            </span>
          </span>
        </label>
        <div>
          <Label>When someone applies</Label>
          <Select
            value={settings.policy}
            onChange={(e) => mut.mutate({ policy: e.target.value as PartnerSignupSettings['policy'] })}
            disabled={settings.disabled}
            style={{ maxWidth: 360 }}
          >
            <option value="auto_approve">Approve automatically — they can sign in right away</option>
            <option value="require_review">Hold for review — an admin approves each application</option>
          </Select>
        </div>
        {saved && <div style={{ color: theme.success, fontSize: 13 }}>Saved.</div>}
      </div>
    </Card>
  );
}

// ---------- partner portal access ----------

interface PartnerAccessSettings {
  uninvitedPortalAccess: boolean;
}

/**
 * The default for partners added without an invite — by an integration
 * (POST /partners with sendInvite:false), a CSV import, or "Add partner"
 * with the invite unticked. A headless program turns it off so its
 * customers can't request a portal sign-in link. Per-partner overrides
 * live on the Partners page.
 */
export function PartnerPortalAccessSection() {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ['partner-access-settings'],
    queryFn: () => api<PartnerAccessSettings>('/config/partner-access'),
  });
  const [saved, setSaved] = useState(false);
  const mut = useMutation({
    mutationFn: (patch: Partial<PartnerAccessSettings>) =>
      api<PartnerAccessSettings>('/config/partner-access', { method: 'POST', body: patch }),
    onSuccess: (next) => {
      qc.setQueryData(['partner-access-settings'], next);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    },
  });

  if (isLoading) return <Card>Loading…</Card>;
  const settings = data ?? { uninvitedPortalAccess: true };

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <KeyRound size={18} style={{ color: theme.accentText }} />
        <div style={{ fontSize: 15, fontWeight: 500 }}>Partner portal access</div>
      </div>
      <ErrorBanner error={error ?? mut.error} />
      <div style={{ fontSize: 13, color: theme.textMuted, lineHeight: 1.6, marginBottom: 12, maxWidth: 560 }}>
        Invited partners always get the portal. This is for partners added without an invite: by your integration
        (<code>sendInvite: false</code>), a CSV import, or Add partner with the invite unticked.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 560 }}>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 13, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={settings.uninvitedPortalAccess}
            onChange={(e) => mut.mutate({ uninvitedPortalAccess: e.target.checked })}
            disabled={mut.isPending}
            style={{ marginTop: 2 }}
          />
          <span>
            <strong>Partners added without an invite can sign in to the portal</strong>
            <span style={{ color: theme.textMuted, display: 'block' }}>
              Unchecked = they can&rsquo;t request a sign-in link and we never email them about the portal. Use this
              when your own app shows customers their referrals. Applies to partners added from now on; change
              existing partners on the Partners page.
            </span>
          </span>
        </label>
        {saved && <div style={{ color: theme.success, fontSize: 13 }}>Saved.</div>}
      </div>
    </Card>
  );
}

// ---------- program ----------

function ProgramSection() {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ['program-settings'],
    queryFn: () => api<ProgramSettings>('/config/program'),
  });

  const [partnerNetworkVisible, setPartnerNetworkVisible] = useState(true);
  const [routerUrl, setRouterUrl] = useState('');
  const [programName, setProgramName] = useState('');
  const [supportEmail, setSupportEmail] = useState('');
  const [brandColor, setBrandColor] = useState('');
  const [programTermsUrl, setProgramTermsUrl] = useState('');
  const [defaultCurrency, setDefaultCurrency] = useState('USD');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!data) return;
    setDefaultCurrency(data.defaultCurrency ?? 'USD');
    setPartnerNetworkVisible(data.partnerNetworkVisible ?? true);
    setRouterUrl(data.routerUrl ?? '');
    setProgramName(data.programName ?? '');
    setSupportEmail(data.supportEmail ?? '');
    setBrandColor(data.brandColor ?? '');
    setProgramTermsUrl(data.programTermsUrl ?? '');
  }, [data]);

  const mut = useMutation({
    mutationFn: () =>
      api<ProgramSettings>('/config/program', {
        method: 'POST',
        body: { programName, supportEmail, brandColor, programTermsUrl, routerUrl, partnerNetworkVisible, defaultCurrency },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['program-settings'] });
      // The minimum payout is read in the default currency.
      qc.invalidateQueries({ queryKey: ['payout-settings'] });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    },
  });

  if (isLoading) return <Card>Loading…</Card>;

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <SettingsIcon size={18} style={{ color: theme.accentText }} />
        <div style={{ fontSize: 15, fontWeight: 500 }}>Brand info</div>
      </div>
      <ErrorBanner error={error ?? mut.error} />
      <BrandImageUploader
        endpoint="/uploads/logo"
        currentUrl={data?.logoUrl ?? null}
        brandName={data?.programName ?? null}
        label="Brand logo"
        hint="PNG, JPEG, or WebP. Max 2 MB. Square images render best in the sidebar (we display ~28×28)."
      />
      <BrandImageUploader
        endpoint="/uploads/favicon"
        currentUrl={data?.faviconUrl ?? null}
        brandName={data?.programName ?? null}
        label="Favicon (browser-tab icon)"
        hint="A square simplified mark — usually not your full logo. PNG/WebP, 64×64 or larger. Falls back to your logo when unset."
        previewSize={32}
      />
      <div style={{ marginBottom: 16 }}>
        <Label>Brand name</Label>
        <Input value={programName} onChange={(e) => setProgramName(e.target.value)} placeholder="e.g. Acme" maxLength={120} />
        <Hint>
          Shown to partners in the portal.
          {data?.whiteLabel ? ' Leave blank to fall back to your workspace name.' : ' Leave blank to fall back to "OpenPartner".'}
        </Hint>
      </div>
      <div style={{ marginBottom: 16 }}>
        <Label>Support email</Label>
        <Input
          type="email"
          value={supportEmail}
          onChange={(e) => setSupportEmail(e.target.value)}
          placeholder="support@yourdomain.com"
          maxLength={254}
        />
        <Hint>Partners see this in their portal footer.</Hint>
      </div>
      <div className="op-grid-collapse" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 16 }}>
        <div>
          <Label>Brand color</Label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="color"
              // #16a34a: the color-picker's starting value (a brand color the
              // admin is choosing), not a UI color — same in both themes.
              value={brandColor || '#16a34a'}
              onChange={(e) => setBrandColor(e.target.value)}
              style={{
                width: 38,
                height: 38,
                padding: 0,
                border: `1px solid ${theme.borderSubtle}`,
                borderRadius: theme.radiusSm,
                background: 'transparent',
                cursor: 'pointer',
              }}
            />
            <Input
              value={brandColor}
              onChange={(e) => setBrandColor(e.target.value)}
              placeholder="#16a34a"
              maxLength={9}
              style={{ fontFamily: theme.fontMono }}
            />
          </div>
          <Hint>Hex code. {data?.whiteLabel ? 'Blank uses the default green.' : "Blank = OpenPartner's default green."}</Hint>
        </div>
        <div>
          <Label>Program terms URL</Label>
          <Input
            type="url"
            value={programTermsUrl}
            onChange={(e) => setProgramTermsUrl(e.target.value)}
            placeholder="https://yourdomain.com/partner-terms"
            maxLength={2048}
          />
          <Hint>Linked from the partner portal footer. Blank = no terms link shown.</Hint>
        </div>
      </div>
      <div style={{ marginBottom: 16 }}>
        <Label>Default currency</Label>
        <Select value={defaultCurrency} onChange={(e) => setDefaultCurrency(e.target.value)} style={{ maxWidth: 320 }}>
          {currencyOptions(defaultCurrency).map((c) => (
            <option key={c.code} value={c.code}>
              {c.label}
            </option>
          ))}
        </Select>
        <Hint>
          Events, conversions and coupon redemptions sent without a currency are recorded in it, and the minimum payout is
          set in it. Changing it doesn&rsquo;t relabel anything already recorded: every amount keeps the currency it came in.
        </Hint>
      </div>
      {/* Self-host only, and moot for white-label (already hidden). */}
      {data?.partnerNetworkToggleAvailable && !data.whiteLabel && (
        <div style={{ marginBottom: 16 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={partnerNetworkVisible} onChange={(e) => setPartnerNetworkVisible(e.target.checked)} />
            Show Network in the partner portal
          </label>
          <Hint>Controls partner navigation and portal pages. Your brand's Network connection and admin access remain available.</Hint>
        </div>
      )}
      <div style={{ marginBottom: 16 }}>
        <Label>Public router URL</Label>
        <Input type="url" value={routerUrl} onChange={(e) => setRouterUrl(e.target.value)} placeholder="https://links.yourdomain.com" maxLength={2048} />
        <Hint>Public origin serving /r links. Required for complete share links on single-tenant self-host installations.</Hint>
      </div>
      <Row>
        <Button onClick={() => mut.mutate()} disabled={mut.isPending}>
          {mut.isPending ? 'Saving…' : 'Save program info'}
        </Button>
        {saved && <span style={{ color: theme.success, fontSize: 13 }}>Saved.</span>}
      </Row>
    </Card>
  );
}

// ---------- brand resources (assets library) ----------

export function BrandResourcesSection() {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ['brand-resources'],
    queryFn: () =>
      api<{
        brand: {
          displayName: string | null;
          logoUrl: string | null;
          brandColor: string | null;
          programTermsUrl: string | null;
          supportEmail: string | null;
        };
        assets: BrandAsset[];
      }>('/brand-resources'),
  });

  if (isLoading) return <Card>Loading…</Card>;

  const assets = data?.assets ?? [];

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <Palette size={18} style={{ color: theme.accentText }} />
        <div style={{ fontSize: 15, fontWeight: 500 }}>Brand resources</div>
      </div>
      <ErrorBanner error={error} />
      <Hint>
        Logos, hero images, and copy snippets partners can pull into their content.
        Visible to every active partner in the portal under Resources.
      </Hint>

      <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {assets.length === 0 ? (
          <div style={{ fontSize: 13, color: theme.textMuted, padding: '14px 0' }}>
            No resources yet. Upload an image or add a copy snippet below.
          </div>
        ) : (
          assets.map((a) => (
            <AssetRow
              key={a.id}
              asset={a}
              onChange={() => qc.invalidateQueries({ queryKey: ['brand-resources'] })}
            />
          ))
        )}
      </div>

      <div style={{ marginTop: 16, borderTop: `1px solid ${theme.borderSubtle}`, paddingTop: 16 }}>
        <AddImageForm onAdded={() => qc.invalidateQueries({ queryKey: ['brand-resources'] })} />
      </div>
      <div style={{ marginTop: 12 }}>
        <AddSnippetForm onAdded={() => qc.invalidateQueries({ queryKey: ['brand-resources'] })} />
      </div>
    </Card>
  );
}

function AssetRow({ asset, onChange }: { asset: BrandAsset; onChange: () => void }) {
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(asset.label);
  const [description, setDescription] = useState(asset.description ?? '');
  const [body, setBody] = useState(asset.body ?? '');

  const save = useMutation({
    mutationFn: () =>
      api(`/brand-resources/${asset.id}`, {
        method: 'PATCH',
        body: {
          label,
          description,
          ...(asset.kind === 'snippet' ? { body } : {}),
        },
      }),
    onSuccess: () => {
      setEditing(false);
      onChange();
    },
  });

  const del = useMutation({
    mutationFn: () => api(`/brand-resources/${asset.id}`, { method: 'DELETE' }),
    onSuccess: onChange,
  });

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 12,
        background: theme.surface2,
        border: `1px solid ${theme.borderSubtle}`,
        borderRadius: theme.radiusSm,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        {asset.kind === 'image' && asset.url ? (
          <img
            src={asset.url}
            alt={asset.label}
            style={{
              width: 48,
              height: 48,
              objectFit: 'contain',
              borderRadius: 4,
              background: theme.bg,
              flexShrink: 0,
            }}
          />
        ) : (
          <div
            style={{
              width: 48,
              height: 48,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 4,
              background: theme.bg,
              color: theme.textMuted,
              flexShrink: 0,
            }}
          >
            <ImageIcon size={18} />
          </div>
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 500 }}>{asset.label}</div>
          <div style={{ fontSize: 11, color: theme.textMuted, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            {asset.kind}
          </div>
        </div>
        <button
          onClick={() => setEditing((v) => !v)}
          style={{
            background: 'transparent',
            border: 'none',
            color: theme.accentText,
            cursor: 'pointer',
            fontSize: 12,
            padding: 0,
          }}
        >
          {editing ? 'Cancel' : 'Edit'}
        </button>
        <ConfirmAction prompt="Delete for good?" confirmLabel="Yes, delete" onConfirm={() => del.mutate()} error={del.error}>
          {(ask) => (
            <button
              onClick={ask}
              disabled={del.isPending}
              aria-label={`Delete ${asset.label}`}
              title="Delete"
              style={{
                display: 'flex',
                alignItems: 'center',
                background: 'transparent',
                border: 'none',
                color: theme.danger,
                cursor: 'pointer',
                fontSize: 12,
                padding: 0,
              }}
            >
              <Trash2 size={14} />
            </button>
          )}
        </ConfirmAction>
      </div>
      {!editing && asset.kind === 'snippet' && asset.body && (
        <div style={{ fontSize: 12, color: theme.textMuted, whiteSpace: 'pre-wrap' }}>{asset.body}</div>
      )}
      {!editing && asset.description && (
        <div style={{ fontSize: 11, color: theme.textDim }}>{asset.description}</div>
      )}
      {editing && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label" maxLength={200} />
          <Input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Description (optional)"
            maxLength={1000}
          />
          {asset.kind === 'snippet' && (
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              maxLength={4000}
              rows={3}
              style={{
                fontFamily: theme.fontMono,
                fontSize: 13,
                padding: 10,
                background: theme.bg,
                color: theme.text,
                border: `1px solid ${theme.borderSubtle}`,
                borderRadius: theme.radiusSm,
                resize: 'vertical',
              }}
            />
          )}
          <ErrorBanner error={save.error} />
          <Row>
            <Button onClick={() => save.mutate()} disabled={save.isPending || !label.trim()}>
              {save.isPending ? 'Saving…' : 'Save'}
            </Button>
          </Row>
        </div>
      )}
    </div>
  );
}

function AddImageForm({ onAdded }: { onAdded: () => void }) {
  const [label, setLabel] = useState('');
  const [description, setDescription] = useState('');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onPick(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!label.trim()) {
      setError('Add a label first so partners know what the image is for.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError('Image too large — max 2 MB.');
      return;
    }
    setError(null);
    setUploading(true);
    try {
      const upload = await api<{ url: string }>('/uploads/brand-asset', { method: 'POST', body: file });
      await api('/brand-resources/images', {
        method: 'POST',
        body: { label: label.trim(), description: description.trim() || undefined, url: upload.url },
      });
      setLabel('');
      setDescription('');
      onAdded();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <Label>Add image</Label>
      <div style={{ display: 'flex', gap: 8 }}>
        <Input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Label (e.g. Hero banner 1200x630)"
          maxLength={200}
          style={{ flex: 1 }}
        />
        <Input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Description (optional)"
          maxLength={1000}
          style={{ flex: 1 }}
        />
        <label style={{ display: 'inline-block' }}>
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            onChange={onPick}
            style={{ display: 'none' }}
            disabled={uploading}
          />
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '8px 14px',
              background: theme.accent,
              color: theme.accentInk,
              borderRadius: theme.radiusSm,
              fontSize: 13,
              fontWeight: 500,
              cursor: uploading ? 'wait' : 'pointer',
              opacity: uploading ? 0.6 : 1,
              whiteSpace: 'nowrap',
            }}
          >
            {uploading ? 'Uploading…' : 'Upload'}
          </span>
        </label>
      </div>
      {error && <div style={{ fontSize: 12, color: theme.danger }}>{error}</div>}
      <Hint>PNG, JPEG, or WebP. Max 2 MB.</Hint>
    </div>
  );
}

function AddSnippetForm({ onAdded }: { onAdded: () => void }) {
  const [label, setLabel] = useState('');
  const [body, setBody] = useState('');

  const mut = useMutation({
    mutationFn: () =>
      api('/brand-resources/snippets', {
        method: 'POST',
        body: { label: label.trim(), body: body.trim() },
      }),
    onSuccess: () => {
      setLabel('');
      setBody('');
      onAdded();
    },
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <Label>Add copy snippet</Label>
      <Input
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        placeholder="Label (e.g. One-liner tagline)"
        maxLength={200}
      />
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder="The snippet text partners can copy verbatim"
        rows={3}
        maxLength={4000}
        style={{
          fontFamily: theme.fontMono,
          fontSize: 13,
          padding: 10,
          background: theme.bg,
          color: theme.text,
          border: `1px solid ${theme.borderSubtle}`,
          borderRadius: theme.radiusSm,
          resize: 'vertical',
        }}
      />
      <ErrorBanner error={mut.error} />
      <Row>
        <Button onClick={() => mut.mutate()} disabled={mut.isPending || !label.trim() || !body.trim()}>
          {mut.isPending ? 'Adding…' : 'Add snippet'}
        </Button>
      </Row>
    </div>
  );
}

// ---------- payouts ----------

function PayoutSection() {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ['payout-settings'],
    queryFn: () => api<PayoutSettings>('/config/payouts'),
  });

  const [rail, setRail] = useState<PayoutRail>('auto');
  // Stored as hundredths of the default currency; rendered in whole units.
  const [thresholdDollars, setThresholdDollars] = useState('0');
  const thresholdCurrency = data?.thresholdCurrency ?? 'USD';
  const [cadence, setCadence] = useState<PayoutCadence>('weekly');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!data) return;
    setRail(data.rail);
    setThresholdDollars(String(Math.round(data.thresholdCents) / 100));
    setCadence(data.cadence);
  }, [data]);

  const mut = useMutation({
    mutationFn: () => {
      const parsed = Number(thresholdDollars);
      const cents = Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : 0;
      return api<PayoutSettings>('/config/payouts', {
        method: 'POST',
        body: { rail, thresholdCents: cents, cadence },
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['payout-settings'] });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    },
  });

  if (isLoading) return <Card>Loading…</Card>;

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <Wallet size={18} style={{ color: theme.accentText }} />
        <div style={{ fontSize: 15, fontWeight: 500 }}>Payouts</div>
      </div>
      <ErrorBanner error={error ?? mut.error} />
      <Hint>
        How partner balances turn into transfers. Affects every program. Per-program
        holdback (refund window) is set on each program.
      </Hint>

      <div style={{ marginTop: 16, marginBottom: 16 }}>
        <Label>Payout rail</Label>
        <Select value={rail} onChange={(e) => setRail(e.target.value as PayoutRail)}>
          <option value="auto">Auto — Stripe Connect if partner has one, else manual</option>
          <option value="stripe_connect">Stripe Connect only — require connected account</option>
          <option value="manual">Manual only — operator transfers off-platform</option>
        </Select>
        <Hint>
          Auto is the default. Forcing Stripe Connect surfaces unconnected partners as
          failed payouts with a "complete onboarding" message — useful when you want
          every partner to self-serve their payouts.
        </Hint>
      </div>

      <div style={{ marginBottom: 16 }}>
        <Label>Minimum payout ({thresholdCurrency})</Label>
        <Input
          type="number"
          min="0"
          max={MAX_THRESHOLD_UNITS}
          step="1"
          value={thresholdDollars}
          onChange={(e) => setThresholdDollars(e.target.value)}
          style={{ maxWidth: 160 }}
        />
        <Hint>
          Balances in {thresholdCurrency}, your default currency (Brand info), below this stay in "approved" status and roll
          into the next payout run. Balances in other currencies pay out at any amount. 0 = no minimum.
        </Hint>
      </div>

      <div style={{ marginBottom: 18 }}>
        <Label>Payout cadence</Label>
        <Select value={cadence} onChange={(e) => setCadence(e.target.value as PayoutCadence)}>
          <option value="weekly">Weekly — every Monday 09:00 UTC</option>
          <option value="biweekly">Biweekly — every other Monday (even ISO weeks)</option>
          <option value="monthly">Monthly — first Monday of the month</option>
          <option value="manual">Manual — never automatic, you trigger from the Payouts page</option>
        </Select>
        <Hint>
          Weekly is the default. Manual is for brands that audit every run before paying;
          set to manual and trigger from the Payouts page when you're ready.
        </Hint>
      </div>

      <Row>
        <Button onClick={() => mut.mutate()} disabled={mut.isPending}>
          {mut.isPending ? 'Saving…' : 'Save payout settings'}
        </Button>
        {saved && <span style={{ color: theme.success, fontSize: 13 }}>Saved.</span>}
      </Row>
    </Card>
  );
}

// ---------- payout statements ----------

/** GET /config/payout-statements. The tax-lines placeholder isn't edited
 *  here: it stays off until a brand's accountant says which lines it needs. */
interface PayoutStatementSettings {
  legalName: string | null;
  address: string | null;
  footer: string | null;
  numberPrefix: string | null;
}

/**
 * What every payout statement (GET /payouts/:id/statement) prints about the
 * brand. Empty fields fall back: no legal name prints the brand name.
 */
export function PayoutStatementsSection() {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ['payout-statement-settings'],
    queryFn: () => api<PayoutStatementSettings>('/config/payout-statements'),
  });
  const [legalName, setLegalName] = useState('');
  const [address, setAddress] = useState('');
  const [footer, setFooter] = useState('');
  const [numberPrefix, setNumberPrefix] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!data) return;
    setLegalName(data.legalName ?? '');
    setAddress(data.address ?? '');
    setFooter(data.footer ?? '');
    setNumberPrefix(data.numberPrefix ?? '');
  }, [data]);

  const mut = useMutation({
    mutationFn: () =>
      api<PayoutStatementSettings>('/config/payout-statements', {
        method: 'POST',
        body: { legalName, address, footer, numberPrefix },
      }),
    onSuccess: (next) => {
      qc.setQueryData(['payout-statement-settings'], next);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    },
  });

  if (isLoading) return <Card>Loading…</Card>;

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <FileText size={18} style={{ color: theme.accentText }} />
        <div style={{ fontSize: 15, fontWeight: 500 }}>Payout statements</div>
      </div>
      <ErrorBanner error={error ?? mut.error} />
      <Hint>
        Every payout has a statement: what it paid, for which commissions, bonuses and refund deductions. Open one from
        the Statement link on the Payouts page. Partners see the statements for their own payouts. A statement records a
        payment; it isn&rsquo;t a tax invoice.
      </Hint>

      <div style={{ marginTop: 16, marginBottom: 16, maxWidth: 560 }}>
        <Label>Legal name</Label>
        <Input value={legalName} onChange={(e) => setLegalName(e.target.value)} maxLength={200} placeholder="Your registered company name" />
        <Hint>Empty prints your brand name.</Hint>
      </div>

      <div style={{ marginBottom: 16, maxWidth: 560 }}>
        <Label>Address</Label>
        <Textarea value={address} onChange={(e) => setAddress(e.target.value)} maxLength={500} rows={3} />
      </div>

      <div style={{ marginBottom: 16, maxWidth: 560 }}>
        <Label>Statement number prefix</Label>
        <Input
          value={numberPrefix}
          onChange={(e) => setNumberPrefix(e.target.value)}
          maxLength={20}
          placeholder="PS-"
          style={{ maxWidth: 200 }}
        />
        <Hint>Goes before the payout ID to make each statement&rsquo;s number. Letters, digits and / _ . # - only.</Hint>
      </div>

      <div style={{ marginBottom: 18, maxWidth: 560 }}>
        <Label>Footer</Label>
        <Textarea value={footer} onChange={(e) => setFooter(e.target.value)} maxLength={2000} rows={3} />
        <Hint>Printed at the bottom of every statement: a contact for payout questions, say, or a registration number.</Hint>
      </div>

      <Row>
        <Button onClick={() => mut.mutate()} disabled={mut.isPending}>
          {mut.isPending ? 'Saving…' : 'Save statement settings'}
        </Button>
        {saved && <span style={{ color: theme.success, fontSize: 13 }}>Saved.</span>}
      </Row>
    </Card>
  );
}

// ---------- mail ----------

function MailSection() {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ['mail-settings'],
    queryFn: () => api<PublicMailSettings>('/config/mail'),
  });

  const [kind, setKind] = useState<MailKind>('smtp');
  const [from, setFrom] = useState('');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpSecure, setSmtpSecure] = useState(false);
  const [smtpUser, setSmtpUser] = useState('');
  const [smtpPass, setSmtpPass] = useState('');
  const [pmToken, setPmToken] = useState('');
  const [pmStream, setPmStream] = useState('outbound');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!data) return;
    setKind(data.kind ?? 'smtp');
    setFrom(data.from ?? '');
    if (data.smtp) {
      setSmtpHost(data.smtp.host);
      setSmtpPort(String(data.smtp.port));
      setSmtpSecure(data.smtp.secure);
      setSmtpUser(data.smtp.user ?? '');
    }
    if (data.postmark) {
      setPmStream(data.postmark.messageStream);
    }
  }, [data]);

  const mut = useMutation({
    mutationFn: () =>
      api<PublicMailSettings>('/config/mail', {
        method: 'POST',
        body: {
          kind,
          from: from || undefined,
          smtp:
            kind === 'smtp'
              ? {
                  host: smtpHost || undefined,
                  port: smtpPort ? Number(smtpPort) : undefined,
                  secure: smtpSecure,
                  user: smtpUser || undefined,
                  password: smtpPass || undefined,
                }
              : undefined,
          postmark:
            kind === 'postmark'
              ? { serverToken: pmToken || undefined, messageStream: pmStream || undefined }
              : undefined,
        },
      }),
    onSuccess: () => {
      setSmtpPass('');
      setPmToken('');
      qc.invalidateQueries({ queryKey: ['mail-settings'] });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    },
  });

  // Tests the SAVED settings (what partner invites will actually use), so a
  // bad host/password surfaces here with the transport's own error text.
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const test = useMutation({
    mutationFn: () => api<{ ok: boolean; to: string; transport: string }>('/config/mail/test', { method: 'POST' }),
    onSuccess: (r) => setTestResult({ ok: true, text: `Sent to ${r.to} via ${r.transport} — check your inbox (and spam).` }),
    onError: (err) =>
      setTestResult({
        ok: false,
        text: err instanceof ApiError ? String(err.message) : 'Test failed — could not reach the API.',
      }),
  });

  if (isLoading) return <Card>Loading…</Card>;

  const hasStoredSmtpPassword = data?.smtp?.hasPassword ?? false;
  const hasStoredPmToken = data?.postmark?.hasToken ?? false;

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <Mail size={18} style={{ color: theme.accentText }} />
        <div style={{ fontSize: 15, fontWeight: 500 }}>Email delivery</div>
      </div>
      <ErrorBanner error={error ?? mut.error} />
      <div
        style={{
          background: theme.successSoft,
          border: `1px solid ${alpha(theme.success, 0.333)}`,
          borderRadius: theme.radiusSm,
          padding: 12,
          marginBottom: 14,
        }}
      >
        <div style={{ fontSize: 14, fontWeight: 500, color: theme.success, marginBottom: 4 }}>
          Email is set up by default
        </div>
        <div style={{ fontSize: 13, color: theme.textMuted, lineHeight: 1.55 }}>
          Partner invites, sign-in links, and notifications send through OpenPartner&rsquo;s
          email infrastructure as <code>&ldquo;Your brand via OpenPartner&rdquo; &lt;noreply@openpartner.dev&gt;</code>.
          Replies go to your support email if you&rsquo;ve set one. This section is optional —
          configure your own SMTP or Postmark only if you want emails to come from your
          own domain.
        </div>
      </div>

      <div style={{ marginTop: 14, marginBottom: 12 }}>
        <Label>Provider</Label>
        <Select value={kind} onChange={(e) => setKind(e.target.value as MailKind)}>
          <option value="smtp">SMTP (Gmail, SES, Mailgun, SendGrid, Postfix, …)</option>
          <option value="postmark">Postmark HTTP API</option>
          <option value="none">None — fall through to env / console</option>
        </Select>
      </div>

      {kind !== 'none' && (
        <div style={{ marginBottom: 12 }}>
          <Label>"From" address</Label>
          <Input type="email" value={from} onChange={(e) => setFrom(e.target.value)} placeholder='"Acme Partners" <partners@acme.com>' />
        </div>
      )}
      {kind === 'smtp' && (
        <>
          <div className="op-grid-collapse" style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 12, marginBottom: 12 }}>
            <div>
              <Label>SMTP host</Label>
              <Input value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} placeholder="smtp.example.com" />
            </div>
            <div>
              <Label>Port</Label>
              <Input value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} placeholder="587" />
            </div>
          </div>
          <div style={{ marginBottom: 12 }}>
            <Label>Username (optional)</Label>
            <Input value={smtpUser} onChange={(e) => setSmtpUser(e.target.value)} placeholder="apikey or username" />
          </div>
          <div style={{ marginBottom: 12 }}>
            <Label>
              Password{' '}
              {hasStoredSmtpPassword && (
                <span style={{ color: theme.textDim, fontWeight: 400, fontSize: 12 }}>— saved ✓ (enter to rotate)</span>
              )}
            </Label>
            <Input
              type="password"
              value={smtpPass}
              onChange={(e) => setSmtpPass(e.target.value)}
              placeholder={hasStoredSmtpPassword ? 'Saved — leave blank to keep, type to replace' : ''}
            />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: theme.textMuted, marginBottom: 16 }}>
            <input type="checkbox" checked={smtpSecure} onChange={(e) => setSmtpSecure(e.target.checked)} />
            Use implicit TLS (port 465). Leave unchecked for STARTTLS on 587.
          </label>
        </>
      )}
      {kind === 'postmark' && (
        <>
          <div style={{ marginBottom: 12 }}>
            <Label>
              Server token{' '}
              {hasStoredPmToken && (
                <span style={{ color: theme.textDim, fontWeight: 400, fontSize: 12 }}>— saved ✓ (enter to rotate)</span>
              )}
            </Label>
            <Input
              type="password"
              value={pmToken}
              onChange={(e) => setPmToken(e.target.value)}
              placeholder={hasStoredPmToken ? 'Saved — leave blank to keep, type to replace' : ''}
            />
          </div>
          <div style={{ marginBottom: 16 }}>
            <Label>Message stream</Label>
            <Input value={pmStream} onChange={(e) => setPmStream(e.target.value)} placeholder="outbound" />
          </div>
        </>
      )}

      <Row>
        <Button onClick={() => mut.mutate()} disabled={mut.isPending}>
          {mut.isPending ? 'Saving…' : 'Save mail settings'}
        </Button>
        <Button
          variant="secondary"
          onClick={() => {
            setTestResult(null);
            test.mutate();
          }}
          disabled={test.isPending || mut.isPending}
        >
          {test.isPending ? 'Sending…' : 'Send test email'}
        </Button>
        {saved && <span style={{ color: theme.success, fontSize: 13 }}>Saved.</span>}
      </Row>
      {testResult && (
        <div style={{ color: testResult.ok ? theme.success : theme.danger, fontSize: 13, marginTop: 10 }}>
          {testResult.text}
          {!testResult.ok &&
            ' — check the host/port/credentials above (a connection timeout usually means a wrong hostname or filtered port). The test uses the last SAVED settings, so save any edits before retrying.'}
        </div>
      )}
    </Card>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>{children}</div>;
}

function Hint({ children }: { children: ReactNode }) {
  return <div style={{ fontSize: 12, color: theme.textDim, marginTop: 6 }}>{children}</div>;
}

function BrandImageUploader({
  endpoint,
  currentUrl,
  brandName,
  label,
  hint,
  previewSize = 56,
}: {
  endpoint: string;
  currentUrl: string | null;
  brandName: string | null;
  label: string;
  hint: string;
  previewSize?: number;
}) {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const upload = useMutation({
    mutationFn: (file: File) => api<Record<string, string>>(endpoint, { method: 'POST', body: file }),
    onSuccess: () => {
      setError(null);
      qc.invalidateQueries({ queryKey: ['program-settings'] });
      qc.invalidateQueries({ queryKey: ['public-branding'] });
      qc.invalidateQueries({ queryKey: ['session-home'] });
    },
    onError: (err) => setError(err instanceof Error ? err.message : 'upload failed'),
  });

  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError('Image too large — max 2 MB.');
      return;
    }
    upload.mutate(file);
  };

  return (
    <div style={{ marginBottom: 16, display: 'flex', alignItems: 'center', gap: 14 }}>
      <div
        style={{
          width: previewSize,
          height: previewSize,
          borderRadius: theme.radiusSm,
          background: theme.surface2,
          border: `1px solid ${theme.borderSubtle}`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          flexShrink: 0,
        }}
      >
        {currentUrl ? (
          <img src={currentUrl} alt={brandName ?? label} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
        ) : (
          <span style={{ fontSize: Math.round(previewSize * 0.4), fontWeight: 600, color: theme.accentText }}>
            {brandName?.charAt(0).toUpperCase() ?? '?'}
          </span>
        )}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Label>{label}</Label>
        <div>
          <label style={{ display: 'inline-block' }}>
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={onPick}
              style={{ display: 'none' }}
              disabled={upload.isPending}
            />
            <span
              style={{
                display: 'inline-block',
                padding: '6px 12px',
                background: theme.surface2,
                border: `1px solid ${theme.border}`,
                borderRadius: theme.radiusSm,
                fontSize: 13,
                color: theme.text,
                cursor: upload.isPending ? 'wait' : 'pointer',
                opacity: upload.isPending ? 0.6 : 1,
              }}
            >
              {upload.isPending ? 'Uploading…' : currentUrl ? 'Replace image' : 'Upload image'}
            </span>
          </label>
        </div>
        <Hint>{hint}</Hint>
        {error && <div style={{ marginTop: 6, fontSize: 12, color: theme.danger }}>{error}</div>}
      </div>
    </div>
  );
}

// ---------- danger zone ----------

interface DeletionStatus {
  pendingDeletionAt: string | null;
  deletionReason: string | null;
  graceWindowDays: number;
  hardDeleteAt: string | null;
}

function DangerZone() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['account-deletion-status'],
    queryFn: () => api<DeletionStatus>('/account/deletion-status'),
  });

  const [confirmSlug, setConfirmSlug] = useState('');
  const [reason, setReason] = useState('');
  const [showForm, setShowForm] = useState(false);

  const del = useMutation({
    mutationFn: () => api('/account/delete', { method: 'POST', body: { confirmSlug, reason: reason || undefined } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['account-deletion-status'] });
      setShowForm(false);
      setConfirmSlug('');
      setReason('');
    },
  });

  const restore = useMutation({
    mutationFn: () => api('/account/restore', { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['account-deletion-status'] }),
  });

  if (isLoading) return null;

  const pending = !!data?.pendingDeletionAt;

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <div style={{ fontSize: 15, fontWeight: 500, color: theme.danger }}>Danger zone</div>
      </div>

      {pending ? (
        <>
          <div style={{ background: alpha(theme.danger, 0.082), border: `1px solid ${alpha(theme.danger, 0.333)}`, padding: 14, borderRadius: 6, marginBottom: 14 }}>
            <div style={{ fontSize: 14, fontWeight: 500, color: theme.danger }}>
              Account scheduled for deletion
            </div>
            <div style={{ fontSize: 13, color: theme.textMuted, marginTop: 6 }}>
              All data will be permanently deleted on{' '}
              <strong>{data?.hardDeleteAt ? new Date(data.hardDeleteAt).toLocaleDateString() : '—'}</strong>.
              You can recover any time before then.
            </div>
            {data?.deletionReason && (
              <div style={{ fontSize: 12, color: theme.textDim, marginTop: 8 }}>
                Reason on file: {data.deletionReason}
              </div>
            )}
          </div>
          <ErrorBanner error={restore.error} />
          <Button onClick={() => restore.mutate()} disabled={restore.isPending}>
            {restore.isPending ? 'Restoring…' : 'Recover account'}
          </Button>
        </>
      ) : !showForm ? (
        <>
          <Hint>
            Deleting permanently removes your brand workspace, partners, links, commissions,
            and payouts after a 30-day grace period. You&rsquo;ll be locked out immediately;
            inside the grace window you can recover. Stripe billing cancels at the end of
            the current period.
          </Hint>
          <div style={{ marginTop: 14, display: 'flex', gap: 8 }}>
            <a
              href="/api/export.json"
              style={{
                background: 'transparent',
                color: theme.text,
                border: `1px solid ${theme.borderSubtle}`,
                borderRadius: theme.radiusSm,
                padding: '8px 14px',
                fontSize: 13,
                textDecoration: 'none',
                display: 'inline-flex',
                alignItems: 'center',
              }}
            >
              Download workspace data
            </a>
            <Button variant="secondary" onClick={() => setShowForm(true)}>Delete this account</Button>
          </div>
        </>
      ) : (
        <>
          <Hint>Type your URL slug to confirm. This locks you out immediately.</Hint>
          <div style={{ marginTop: 12, marginBottom: 12 }}>
            <Label>Confirm slug</Label>
            <Input value={confirmSlug} onChange={(e) => setConfirmSlug(e.target.value)} placeholder="your-slug" />
          </div>
          <div style={{ marginBottom: 14 }}>
            <Label>Reason (optional, helps us improve)</Label>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Switching platforms, project ended, …" />
          </div>
          <ErrorBanner error={del.error} />
          <Row>
            <Button onClick={() => del.mutate()} disabled={del.isPending || !confirmSlug}>
              {del.isPending ? 'Deleting…' : 'Permanently delete'}
            </Button>
            <Button variant="secondary" onClick={() => setShowForm(false)}>Cancel</Button>
          </Row>
        </>
      )}
    </Card>
  );
}


