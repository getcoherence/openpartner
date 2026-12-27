import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { clearAttachmentCache } from './conversation-media.js';
import { creatorApi } from './creator-api.js';

/** Sign out of the creator portal, leaving nothing behind for whoever signs
 *  in next on this tab. */
export function useCreatorSignOut(): () => Promise<void> {
  const nav = useNavigate();
  const qc = useQueryClient();
  return async () => {
    try {
      await creatorApi('/creators/signout', { method: 'POST' });
    } catch {
      /* ignore */
    }
    // Conversation images are kept in memory; nobody else gets them.
    clearAttachmentCache();
    // Nor anything else read for this creator: the next one to sign
    // in on this tab starts from nothing (rate history, bookings…).
    qc.clear();
    nav('/');
  };
}
