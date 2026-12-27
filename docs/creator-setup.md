# Creator setup: the first visit

A creator whose profile isn't finished gets three steps instead of the creator portal: channels, photo and handle, then bio and categories. Those are the five things the Network needs before brands can find a profile or the creator can apply to a program. Creators who left their first visit without finishing almost never came back, and reminder emails didn't change that.

- **Who sees it:** the Network decides (`setupRequired` on `GET /creators/me`; `src/creator-setup.ts` in getcoherence/openpartner-network, described in its `docs/creator-auth.md`). Any incomplete profile is held, whenever the creator signed up, except one that already has something under way with a brand, one we rejected, one being deleted, and a brand's promoter profile.
- **Where:** at whatever address the creator opened (`CreatorSetupGate` in `apps/portal/src/pages/creator/CreatorSetup.tsx`, inside `CreatorShell`). There is no redirect, so a link to a program or a storefront opens that page once the steps are done. The marketplace, public profiles and the claim page are outside it.
- **Leaving partway:** each step saves when it is passed, and the photo as soon as it is chosen. The next visit starts at the first step that isn't done, also from a reminder email.
- **Ways out:** Sign out, and "Your data", which can download the data or delete the account.
- **Still shown while held:** the country question and messages from OpenPartner.
- **Afterwards:** a card says the profile is in review, or live for a creator we had already approved, and its button opens the portal.

The hold is the portal's only. The Network refuses nothing because of it, so a brand acting for its own partner is unaffected.

| Step | Writes |
|---|---|
| Channels | `PUT /creators/me/platforms/:platform` for each, `DELETE` to take one off. A pasted profile link works; followers are optional |
| Photo and handle | `POST /creators/me/uploads/avatar`, then `PATCH /creators/me` `avatarUrl`, `handle`. The handle starts as the one from their first channel, else their name. A photo over 2 MB is shrunk in the browser first |
| About you | `PATCH /creators/me` `bio`, `categories` |

## Deploying

Deploy the Network first. A portal in front of a Network without `setupRequired` holds nobody and shows the banner for an unfinished profile as before. If the portal can't read the profile it opens as usual.
