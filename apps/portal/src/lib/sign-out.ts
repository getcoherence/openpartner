import { api, clearApiKey } from '../api.js';
import { clearAttachmentCache } from '../pages/creator/conversation-media.js';

/**
 * Sign out of this workspace and of the platform identity behind it.
 *
 * Both sessions go: the workspace session (op_session) and the
 * platform-identity session (op_platform_session). The latter outlives a
 * workspace logout otherwise, and since the Workspaces page auto-enters
 * when there is only one workspace, the user would be silently signed back
 * in on the next navigation.
 *
 * /auth/platform-signout is a non-tenant route (mounted before
 * tenantMiddleware in the API), so it can't go through api(), which
 * prepends the /t/<slug> prefix: it is fetched directly.
 */
export async function signOutOfWorkspace(): Promise<void> {
  clearApiKey();
  await Promise.all([
    api('/auth/signout', { method: 'POST' }).catch(() => {}),
    fetch('/api/auth/platform-signout', { method: 'POST', credentials: 'include' }).catch(() => {}),
  ]);
  // Conversation images are kept in memory; nobody else gets them.
  clearAttachmentCache();
}
