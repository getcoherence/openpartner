import { useEffect, useState } from 'react';
import { creatorApi } from './creator-api.js';

export type HandleStatus = 'idle' | 'checking' | 'available' | 'taken';

/** What a handle may contain, as it's typed. */
export const cleanHandle = (typed: string): string => typed.toLowerCase().replace(/[^a-z0-9_-]/g, '');

/**
 * Whether a handle is free, looked up 350ms after the last keystroke.
 * `own` is the creator's current handle, which isn't taken from them. Too
 * short to be a handle, or a lookup that failed: 'idle', so the form still
 * works (saving a taken one is refused anyway).
 */
export function useHandleStatus(handle: string, own: string | null = null): HandleStatus {
  const [status, setStatus] = useState<HandleStatus>('idle');
  useEffect(() => {
    if (handle.length < 2 || handle === own?.toLowerCase()) {
      setStatus('idle');
      return;
    }
    setStatus('checking');
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const r = await creatorApi<{ available: boolean }>(
          `/creators/handle-available?handle=${encodeURIComponent(handle)}`,
          { signal: ctrl.signal },
        );
        setStatus(r.available ? 'available' : 'taken');
      } catch {
        if (!ctrl.signal.aborted) setStatus('idle');
      }
    }, 350);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [handle, own]);
  return status;
}
