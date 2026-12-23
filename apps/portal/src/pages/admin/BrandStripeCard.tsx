import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Circle, CreditCard, FlaskConical, Unplug } from 'lucide-react';
import { api, ApiError } from '../../api.js';
import { alpha, theme } from '../../theme.js';
import { Button, Card, ErrorBanner, Input, formatDate } from '../../ui.js';
import { ConfirmAction } from '../../lib/ConfirmAction.js';

/** GET /config/brand-stripe */
export interface BrandStripeStatus {
  offered: boolean;
  connection: {
    connected: boolean;
    status: 'active' | 'invalid' | 'disconnected' | null;
    keyPreview: string | null;
    stripeAccountId: string | null;
    country: string | null;
    defaultCurrency: string | null;
    livemode: boolean | null;
    webhooks: boolean;
    webhookError: string | null;
    balanceConfirmed: boolean;
    openPayouts: number;
    monthlyCap: number | null;
    sentThisMonth: number;
    lastError: string | null;
    connectedAt: string | null;
    verifiedAt: string | null;
    disconnectedAt: string | null;
  };
  permissions: Array<{ name: string; level: string }>;
  countries: string[];
}

interface BalanceLine {
  currency: string;
  availableMinor: number;
  committedMinor: number;
}

const KEY = ['brand-stripe'];

export function useBrandStripe() {
  return useQuery({ queryKey: KEY, queryFn: () => api<BrandStripeStatus>('/config/brand-stripe') });
}

/** Stripe's integer amounts as money. Zero-decimal currencies are rare on
 *  this rail (USD accounts today), so two decimals unless Intl says none. */
function money(minor: number, currency: string): string {
  const fmt = new Intl.NumberFormat(undefined, { style: 'currency', currency });
  const digits = fmt.resolvedOptions().maximumFractionDigits ?? 2;
  return fmt.format(minor / 10 ** digits);
}

/**
 * Admin Settings: pay partners from the brand's own Stripe balance
 * (docs/brand-stripe-payouts.md). The brand pastes a restricted key; the
 * key goes to the API once and is never shown again.
 */
export function BrandStripeCard() {
  const qc = useQueryClient();
  const { data, error, isLoading } = useBrandStripe();
  const set = (next: BrandStripeStatus) => qc.setQueryData(KEY, next);
  const refresh = () => qc.invalidateQueries({ queryKey: KEY });

  const confirm = useMutation({
    mutationFn: () => api<BrandStripeStatus>('/config/brand-stripe/confirm-balance', { method: 'POST' }),
    onSuccess: set,
  });
  const disconnect = useMutation({
    mutationFn: () => api<BrandStripeStatus>('/config/brand-stripe', { method: 'DELETE' }),
    onSuccess: set,
    onError: refresh,
  });

  if (isLoading) return <Card>Loading…</Card>;
  if (!data?.offered) return null;
  const conn = data.connection;

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <CreditCard size={18} style={{ color: theme.accentText }} />
        <div style={{ fontSize: 15, fontWeight: 500 }}>Pay with Stripe</div>
      </div>
      <ErrorBanner error={error ?? confirm.error ?? disconnect.error} />
      <div style={{ fontSize: 13, color: theme.textMuted, lineHeight: 1.55, maxWidth: 760 }}>
        Pay partners automatically from your own Stripe balance. The money goes from your Stripe account straight to
        your partners and never passes through OpenPartner.
      </div>

      {!conn.connected ? (
        <>
          <ol style={{ fontSize: 12.5, color: theme.textDim, lineHeight: 1.6, margin: '10px 0 14px', paddingLeft: 18, maxWidth: 760 }}>
            <li>Turn on Connect in your Stripe account.</li>
            <li>
              In Stripe, open Developers → API keys and create a restricted key with exactly these permissions, all
              under “In your account”. Leave everything else on None.
              <PermissionList permissions={data.permissions} />
            </li>
            <li>Paste the key below. It is stored encrypted and never shown again.</li>
          </ol>
          <KeyForm label="Connect" onSaved={set} />
          <Note>
            Stripe bills you its Connect fees.{' '}
            <a href="https://stripe.com/connect/pricing" target="_blank" rel="noreferrer" style={{ color: theme.accentText }}>
              Stripe’s pricing
            </a>
          </Note>
        </>
      ) : (
        <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Box highlight={conn.status === 'active' && conn.balanceConfirmed}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 220, fontSize: 13 }}>
                <span style={{ fontWeight: 600 }}>{conn.stripeAccountId}</span>
                <span style={{ color: theme.textMuted }}>
                  {' '}
                  · key <code>{conn.keyPreview}</code>
                  {conn.livemode === false ? ' · test mode' : ''} · checked{' '}
                  {formatDate(conn.verifiedAt ?? conn.connectedAt ?? '', { relative: true })}
                </span>
              </div>
              {conn.status === 'active' && conn.balanceConfirmed && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5, color: theme.success }}>
                  <CheckCircle2 size={14} /> Paying partners
                </span>
              )}
              <ConfirmAction
                prompt="Disconnect Stripe?"
                confirmLabel="Yes, disconnect"
                title="OpenPartner deletes the key and can no longer see reversals on past payouts. Partners go back to manual payouts."
                onConfirm={() => disconnect.mutate()}
              >
                {(ask) => (
                  <Button size="sm" variant="ghost" icon={<Unplug size={13} />} onClick={ask} disabled={disconnect.isPending || conn.openPayouts > 0}>
                    Disconnect
                  </Button>
                )}
              </ConfirmAction>
            </div>
            {conn.status === 'invalid' && (
              <Note tone="danger">
                Stripe refused this key{conn.lastError ? `: ${conn.lastError}` : ''}. Payouts are on hold. Enter a new
                key for the same Stripe account to resume them.
              </Note>
            )}
            {conn.openPayouts > 0 && (
              <Note>
                {conn.openPayouts} payout{conn.openPayouts === 1 ? '' : 's'} in progress. Disconnecting is available
                once they finish.
              </Note>
            )}
            {!conn.webhooks && conn.webhookError && (
              <Note tone="warn">
                <span title={conn.webhookError ?? undefined}>
                  Stripe isn’t sending events here. Reversals are picked up by a daily check instead.
                </span>
              </Note>
            )}
            {data.countries.length > 0 && <Note>Partners in {data.countries.join(', ')} can be paid. Others stay on manual payouts.</Note>}
          </Box>

          {conn.status === 'active' && !conn.balanceConfirmed && (
            <Box>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Keep money in Stripe for payouts</div>
              <div style={{ fontSize: 12.5, color: theme.textMuted, lineHeight: 1.55, marginTop: 4, maxWidth: 720 }}>
                Stripe pays your balance out to your bank every day by default, which leaves nothing to pay partners
                from. In Stripe, switch to manual payouts or set a minimum balance. Payouts start once you confirm.
              </div>
              <div style={{ marginTop: 10 }}>
                <Button size="sm" onClick={() => confirm.mutate()} disabled={confirm.isPending}>
                  I’ve done this
                </Button>
              </div>
            </Box>
          )}

          {conn.status === 'active' && <Balance />}
          {conn.defaultCurrency && <Cap conn={conn} onSaved={set} />}
          <KeyForm label="Replace key" collapsed onSaved={set} />
          <Note>
            The Transfers permission also lets this key pay your Stripe balance out to your own bank. A payout to a
            partner’s Stripe account can’t always be recovered once they have withdrawn it.
          </Note>
        </div>
      )}
      <Sandbox />
    </Card>
  );
}

function Balance() {
  const { data, error } = useQuery({
    queryKey: [...KEY, 'balance'],
    queryFn: () => api<{ balance: BalanceLine[] | null }>('/config/brand-stripe/balance'),
  });
  if (error || !data?.balance?.length) return null;
  return (
    <Box>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Stripe balance</div>
      {data.balance.map((b) => {
        const short = b.committedMinor > b.availableMinor;
        return (
          <div key={b.currency} style={{ fontSize: 12.5, color: short ? theme.danger : theme.textMuted, lineHeight: 1.6 }}>
            {money(b.availableMinor, b.currency)} available
            {b.committedMinor > 0 ? ` · ${money(b.committedMinor, b.currency)} in payouts not yet sent` : ''}
            {short ? ` · short by ${money(b.committedMinor - b.availableMinor, b.currency)}` : ''}
          </div>
        );
      })}
    </Box>
  );
}

/** Optional monthly cap, in the account's default currency. */
function Cap({ conn, onSaved }: { conn: BrandStripeStatus['connection']; onSaved: (s: BrandStripeStatus) => void }) {
  const currency = conn.defaultCurrency ?? 'USD';
  const [value, setValue] = useState(conn.monthlyCap == null ? '' : String(conn.monthlyCap));
  const parsed = value.trim() === '' ? null : Number(value);
  const valid = parsed === null || (Number.isFinite(parsed) && parsed > 0);
  const changed = parsed !== conn.monthlyCap;
  const save = useMutation({
    mutationFn: () => api<BrandStripeStatus>('/config/brand-stripe/cap', { method: 'PUT', body: { monthlyCap: parsed } }),
    onSuccess: onSaved,
  });
  const fmt = (n: number) => new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(n);
  return (
    <Box>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && changed) save.mutate();
        }}
        style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}
      >
        <label style={{ fontSize: 13, fontWeight: 600 }}>
          Monthly cap ({currency})
          <Input
            value={value}
            onChange={(e) => setValue(e.target.value)}
            inputMode="decimal"
            placeholder="No cap"
            aria-invalid={!valid}
            style={{ display: 'block', marginTop: 6, width: 160 }}
          />
        </label>
        <Button size="sm" variant="secondary" type="submit" disabled={!valid || !changed || save.isPending}>
          Save
        </Button>
        <span style={{ fontSize: 12.5, color: theme.textMuted, paddingBottom: 7 }}>
          {fmt(conn.sentThisMonth)} sent this month{conn.monthlyCap != null ? ` of ${fmt(conn.monthlyCap)}` : ''}
        </span>
      </form>
      <ErrorBanner error={save.error} />
    </Box>
  );
}

/** GET /config/brand-stripe/sandbox */
export interface BrandStripeSandboxStatus {
  offered: boolean;
  sandbox: {
    connected: boolean;
    keyPreview: string | null;
    stripeAccountId: string | null;
    country: string | null;
    defaultCurrency: string | null;
    webhooks: boolean;
    webhookError: string | null;
    testAccount: { id: string; ready: boolean } | null;
    testTransfer: { id: string | null; amount: number; currency: string | null; at: string | null; error: string | null } | null;
    transferEventAt: string | null;
    connectedAt: string | null;
  };
  permissions: Array<{ name: string; level: string }>;
}

const SANDBOX_KEY = ['brand-stripe', 'sandbox'];

/**
 * Try the connection with a Stripe test key and test money. Nothing here
 * is a payout: the API sends one fixed test transfer to one test account.
 */
function Sandbox() {
  const qc = useQueryClient();
  const { data, error } = useQuery({
    queryKey: SANDBOX_KEY,
    queryFn: () => api<BrandStripeSandboxStatus>('/config/brand-stripe/sandbox'),
    // Stripe finishes these on its own time: the test account's onboarding
    // and the transfer's event.
    refetchInterval: (q) => {
      const s = q.state.data?.sandbox;
      const waiting = !!s && ((!!s.testAccount && !s.testAccount.ready) || (!!s.testTransfer?.id && !s.transferEventAt && s.webhooks));
      return waiting ? 5000 : false;
    },
  });
  const set = (next: BrandStripeSandboxStatus) => qc.setQueryData(SANDBOX_KEY, next);
  const refresh = () => qc.invalidateQueries({ queryKey: SANDBOX_KEY });
  const [adding, setAdding] = useState(false);

  const account = useMutation({
    mutationFn: () =>
      api<{ url: string }>('/config/brand-stripe/sandbox/test-account', {
        method: 'POST',
        body: { returnUrl: window.location.href, refreshUrl: window.location.href },
      }),
    onSuccess: ({ url }) => window.location.assign(url),
  });
  const transfer = useMutation({
    mutationFn: () => api<BrandStripeSandboxStatus>('/config/brand-stripe/sandbox/test-transfer', { method: 'POST' }),
    onSuccess: set,
  });
  const disconnect = useMutation({
    mutationFn: () => api<BrandStripeSandboxStatus>('/config/brand-stripe/sandbox', { method: 'DELETE' }),
    onSuccess: set,
    onError: refresh,
  });

  const s = data?.sandbox;
  if (!s) return error ? <ErrorBanner error={error} /> : null;
  const sent = s.testTransfer?.id ?? null;
  const amount =
    s.defaultCurrency != null ? new Intl.NumberFormat(undefined, { style: 'currency', currency: s.defaultCurrency }).format(1) : '1.00';

  return (
    <div style={{ marginTop: 14 }}>
      <Box>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <FlaskConical size={15} style={{ color: theme.textMuted }} />
          <div style={{ flex: 1, minWidth: 200, fontSize: 13 }}>
            <span style={{ fontWeight: 600 }}>Sandbox</span>
            <span style={{ color: theme.textMuted }}>
              {s.connected ? (
                <>
                  {' '}
                  · {s.stripeAccountId} · key <code>{s.keyPreview}</code>
                </>
              ) : (
                ' · not connected'
              )}
            </span>
          </div>
          {s.connected ? (
            <ConfirmAction prompt="Disconnect the sandbox?" confirmLabel="Yes, disconnect" onConfirm={() => disconnect.mutate()}>
              {(ask) => (
                <Button size="sm" variant="ghost" icon={<Unplug size={13} />} onClick={ask} disabled={disconnect.isPending}>
                  Disconnect
                </Button>
              )}
            </ConfirmAction>
          ) : (
            !adding && (
              <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
                Connect test key
              </Button>
            )
          )}
        </div>
        <ErrorBanner error={account.error ?? transfer.error ?? disconnect.error} />

        {!s.connected && adding && (
          <div style={{ marginTop: 10 }}>
            <Note>A test-mode restricted key with the same permissions. Test money only: nothing here is a payout.</Note>
            <div style={{ marginTop: 8 }}>
              <SandboxKeyForm
                onSaved={(next) => {
                  setAdding(false);
                  set(next);
                  // The endpoints are registered just after the key is saved.
                  setTimeout(refresh, 1500);
                }}
              />
            </div>
          </div>
        )}

        {s.connected && (
          <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Step state="done" label="Test key accepted" />
            <Step
              state={s.webhooks ? 'done' : s.webhookError ? 'warn' : 'todo'}
              label={s.webhooks ? 'Webhook endpoints registered' : s.webhookError ? 'Webhook endpoints not registered' : 'Registering webhook endpoints…'}
              title={s.webhookError ?? undefined}
            />
            <Step
              state={s.testAccount?.ready ? 'done' : 'todo'}
              label={s.testAccount?.ready ? 'Test partner account ready' : s.testAccount ? 'Test partner account: finish in Stripe' : 'Test partner account'}
            >
              {!s.testAccount?.ready && (
                <Button size="sm" variant="secondary" onClick={() => account.mutate()} disabled={account.isPending}>
                  {s.testAccount ? 'Continue in Stripe' : 'Set up in Stripe'}
                </Button>
              )}
            </Step>
            <Step
              state={sent ? 'done' : s.testTransfer?.error ? 'warn' : 'todo'}
              label={sent ? `Test transfer sent (${sent})` : s.testTransfer?.error ? 'Stripe refused the test transfer' : 'Test transfer'}
            >
              {s.testAccount && (
                <Button size="sm" variant="secondary" onClick={() => transfer.mutate()} disabled={transfer.isPending}>
                  {transfer.isPending ? 'Sending…' : sent ? 'Send again' : `Send ${amount} test`}
                </Button>
              )}
            </Step>
            {s.testTransfer?.error && (
              <Note tone="warn">
                {s.testTransfer.error}
                {/balance_insufficient|insufficient/i.test(s.testTransfer.error) ? ' Add test funds to your Stripe sandbox balance, then send again.' : ''}
              </Note>
            )}
            <Step
              state={s.transferEventAt ? 'done' : !s.webhooks && s.webhookError ? 'warn' : 'todo'}
              label={
                s.transferEventAt
                  ? 'Stripe’s event received'
                  : !s.webhooks && s.webhookError
                    ? 'Stripe’s events can’t be delivered here'
                    : sent
                      ? 'Waiting for Stripe’s event…'
                      : 'Stripe’s event received'
              }
              title={!s.webhooks ? (s.webhookError ?? undefined) : undefined}
            />
            <div>
              <SandboxKeyForm collapsed onSaved={set} />
            </div>
          </div>
        )}
      </Box>
    </div>
  );
}

function Step({
  state,
  label,
  title,
  children,
}: {
  state: 'done' | 'todo' | 'warn';
  label: string;
  title?: string;
  children?: React.ReactNode;
}) {
  const icon =
    state === 'done' ? (
      <CheckCircle2 size={14} style={{ color: theme.success }} />
    ) : state === 'warn' ? (
      <AlertTriangle size={14} style={{ color: theme.warn }} />
    ) : (
      <Circle size={14} style={{ color: theme.textDim }} />
    );
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12.5 }} title={title}>
      {icon}
      <span style={{ flex: 1, minWidth: 180, color: state === 'todo' ? theme.textMuted : theme.text }}>{label}</span>
      {children}
    </div>
  );
}

const SANDBOX_REFUSALS: Record<string, string> = {
  full_key_refused: 'That is a full secret key. Create a restricted key with only the permissions listed.',
  live_key_refused: 'That is a live key. The sandbox takes a test-mode key, which starts with rk_test_.',
  not_a_restricted_key: 'Enter a Stripe test-mode restricted key. It starts with rk_test_.',
  invalid_key: 'Stripe did not accept this key. Check it was copied in full and has not been deleted.',
  stripe_unreachable: 'Stripe could not be reached. Try again in a moment.',
};

function SandboxKeyForm({ collapsed, onSaved }: { collapsed?: boolean; onSaved: (s: BrandStripeSandboxStatus) => void }) {
  const [open, setOpen] = useState(!collapsed);
  const [key, setKey] = useState('');
  const save = useMutation({
    mutationFn: () => api<BrandStripeSandboxStatus>('/config/brand-stripe/sandbox', { method: 'PUT', body: { key: key.trim() } }),
    onSuccess: (next) => {
      setKey('');
      if (collapsed) setOpen(false);
      onSaved(next);
    },
  });
  const failure = save.error as Error | null;
  const refusal = failure instanceof ApiError ? (failure.detail as { error?: string; permission?: string } | null) : null;
  const code = refusal?.error;
  const message =
    code === 'missing_permission'
      ? `This key is missing a permission: ${refusal?.permission ?? 'check the list above'}.`
      : code && SANDBOX_REFUSALS[code]
        ? SANDBOX_REFUSALS[code]
        : failure
          ? failure.message
          : null;
  if (!open) {
    return (
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        Replace test key
      </Button>
    );
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
      style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', maxWidth: 620 }}
    >
      <label style={{ flex: 1, minWidth: 260, fontSize: 12.5, color: theme.textMuted }}>
        Test-mode restricted key
        <Input
          type="password"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder="rk_test_…"
          autoComplete="new-password"
          spellCheck={false}
        />
      </label>
      <Button type="submit" size="sm" disabled={save.isPending || !key.trim()}>
        {save.isPending ? 'Checking…' : 'Connect'}
      </Button>
      {message && <div style={{ flexBasis: '100%', fontSize: 12.5, color: theme.danger }}>{message}</div>}
    </form>
  );
}

function PermissionList({ permissions }: { permissions: BrandStripeStatus['permissions'] }) {
  return (
    <ul style={{ margin: '6px 0 2px', paddingLeft: 16 }}>
      {permissions.map((p) => (
        <li key={p.name}>
          <strong style={{ color: theme.text, fontWeight: 600 }}>{p.name}</strong>: {p.level}
        </li>
      ))}
    </ul>
  );
}

const REFUSALS: Record<string, string> = {
  full_key_refused: 'That is a full secret key. Create a restricted key with only the permissions listed.',
  not_a_restricted_key: 'Enter a Stripe restricted key. It starts with rk_live_.',
  test_key_refused: 'That is a test-mode key. Create the key in live mode, or use the Sandbox below for a test key.',
  invalid_key: 'Stripe did not accept this key. Check it was copied in full and has not been deleted.',
  platform_account_refused: 'That key belongs to OpenPartner’s own Stripe account.',
  account_in_use: 'That Stripe account is already connected to another brand.',
  different_account: 'Payouts from the current Stripe account are still in progress. Use a key for the same account, or wait until they finish.',
  funding_active: 'Hosted payout funding is set up or in progress for this brand. It has to finish and be switched off first.',
  busy: 'A payout run is in progress. Try again in a moment.',
  stripe_unreachable: 'Stripe could not be reached. Try again in a moment.',
};

function KeyForm({ label, collapsed, onSaved }: { label: string; collapsed?: boolean; onSaved: (s: BrandStripeStatus) => void }) {
  const [open, setOpen] = useState(!collapsed);
  const [key, setKey] = useState('');
  const save = useMutation({
    mutationFn: () => api<BrandStripeStatus>('/config/brand-stripe', { method: 'PUT', body: { key: key.trim() } }),
    onSuccess: (next) => {
      setKey('');
      if (collapsed) setOpen(false);
      onSaved(next);
    },
  });
  const failure = save.error as Error | null;
  const refusal = failure instanceof ApiError ? (failure.detail as { error?: string; permission?: string } | null) : null;
  const code = refusal?.error;
  const message =
    code === 'missing_permission'
      ? `This key is missing a permission: ${refusal?.permission ?? 'check the list above'}.`
      : code && REFUSALS[code]
        ? REFUSALS[code]
        : failure
          ? failure.message
          : null;

  if (!open) {
    return (
      <div>
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
          {label}
        </Button>
      </div>
    );
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
      style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', maxWidth: 620 }}
    >
      <label style={{ flex: 1, minWidth: 260, fontSize: 12.5, color: theme.textMuted }}>
        Restricted key
        <Input
          type="password"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder="rk_live_…"
          autoComplete="new-password"
          spellCheck={false}
        />
      </label>
      <Button type="submit" size="sm" disabled={save.isPending || !key.trim()}>
        {save.isPending ? 'Checking…' : label}
      </Button>
      {message && <div style={{ flexBasis: '100%', fontSize: 12.5, color: theme.danger }}>{message}</div>}
    </form>
  );
}

function Box({ children, highlight }: { children: React.ReactNode; highlight?: boolean }) {
  return (
    <div
      style={{
        padding: '12px 14px',
        background: highlight ? alpha(theme.success, 0.06) : theme.bg,
        border: `1px solid ${highlight ? alpha(theme.success, 0.35) : theme.borderSubtle}`,
        borderRadius: theme.radiusSm,
      }}
    >
      {children}
    </div>
  );
}

function Note({ children, tone = 'muted' }: { children: React.ReactNode; tone?: 'muted' | 'warn' | 'danger' }) {
  const color = tone === 'danger' ? theme.danger : tone === 'warn' ? theme.warn : theme.textMuted;
  return <div style={{ fontSize: 12.5, color, marginTop: 6, lineHeight: 1.5 }}>{children}</div>;
}
