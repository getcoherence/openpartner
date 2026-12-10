import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { theme } from '../../theme.js';
import { Button, Card, ErrorBanner } from '../../ui.js';
import { papi, friendlyPlatformError } from './lib.js';

interface BrandStripeState {
  settings: { enabled: boolean };
}

/**
 * Pay with Stripe (API brand-stripe.ts): whether brands may connect their
 * own Stripe account to pay partners. Turning it off stops new payouts on
 * that rail; payouts already sent stay recorded.
 */
export function BrandStripePanel({ canWrite }: { canWrite: boolean }) {
  const qc = useQueryClient();
  const key = ['platform-brand-stripe'];
  const state = useQuery({ queryKey: key, queryFn: () => papi<BrandStripeState>('/platform-admin/brand-stripe') });
  const save = useMutation({
    mutationFn: (enabled: boolean) => papi<BrandStripeState>('/platform-admin/brand-stripe', { method: 'PUT', body: { enabled } }),
    onSuccess: (next) => qc.setQueryData(key, next),
  });
  const s = state.data?.settings;
  if (!s) return null;

  return (
    <Card style={{ marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>Pay with Stripe</div>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <span style={{ fontSize: 13, color: s.enabled ? theme.success : theme.textMuted }}>
            {s.enabled ? 'Brands can connect their own Stripe' : 'Off'}
          </span>
          {canWrite && (
            <Button size="sm" variant="secondary" disabled={save.isPending} onClick={() => save.mutate(!s.enabled)}>
              {s.enabled ? 'Turn off' : 'Turn on'}
            </Button>
          )}
        </div>
      </div>
      <ErrorBanner error={save.error ? friendlyPlatformError(save.error) : null} />
    </Card>
  );
}
