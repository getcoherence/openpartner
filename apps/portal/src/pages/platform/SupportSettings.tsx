import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Card, ErrorBanner, Input, Label } from '../../ui.js';
import { papi, friendlyPlatformError } from './lib.js';

interface SupportState {
  settings: { email: string | null };
}

/**
 * The address brand admins reach the platform at (API platform-settings.ts):
 * shown as the Help link in every brand's admin sidebar. Blank hides it.
 */
export function SupportPanel({ canWrite }: { canWrite: boolean }) {
  const qc = useQueryClient();
  const key = ['platform-support'];
  const state = useQuery({ queryKey: key, queryFn: () => papi<SupportState>('/platform-admin/support') });
  const [email, setEmail] = useState('');
  const s = state.data?.settings;
  useEffect(() => {
    if (s) setEmail(s.email ?? '');
  }, [s]);

  const save = useMutation({
    mutationFn: (next: string | null) => papi<SupportState>('/platform-admin/support', { method: 'PUT', body: { email: next } }),
    onSuccess: (next) => qc.setQueryData(key, next),
  });

  if (!s) return null;
  const changed = email.trim().toLowerCase() !== (s.email ?? '');

  return (
    <Card style={{ marginBottom: 16 }}>
      <div style={{ fontSize: 14, fontWeight: 600 }}>Support address</div>
      <ErrorBanner error={save.error ? friendlyPlatformError(save.error) : null} />
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap', marginTop: 12 }}>
        <div style={{ flex: '1 1 260px', maxWidth: 420 }}>
          <Label htmlFor="platform-support-email">Help link in brand dashboards</Label>
          <Input
            id="platform-support-email"
            type="email"
            value={email}
            maxLength={254}
            disabled={!canWrite}
            placeholder="Not shown"
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        {canWrite && changed && (
          <Button size="sm" disabled={save.isPending} onClick={() => save.mutate(email.trim() || null)}>
            Save
          </Button>
        )}
      </div>
    </Card>
  );
}
