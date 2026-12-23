# Brand Stripe payouts — spec

**Status:** built behind an ops switch that is **off by default**
(`/platform` → Brands → Pay with Stripe). Written Dec 9 2026 and revised the
same day after a sandbox spike and an independent review (Codex); see
"Review" at the end. "What is built" below says what exists, what does not,
and what was run against a real Stripe sandbox. Counsel and tax (open
decision 2) are still launch gates: the switch stays off until they are
answered.

Lets a hosted brand pay its partners automatically through Stripe, from the
brand's own Stripe balance. OpenPartner plans the payout and tells Stripe to
send it. The money never enters an OpenPartner account.

## Why

Hosted brands ask for automatic Stripe payouts. Today they can't have them:

- A hosted brand's partners connect to OpenPartner's Stripe platform. A
  transfer to them spends the platform's balance, so the money has to be
  collected from the brand first. That is the funded rail
  (`docs/payout-funding.md`). It is built, switched off, and puts OpenPartner
  in the flow of funds.
- So hosted brands pay by hand, by PayPal or Wise file, or through their own
  PayPal app (`docs/paypal-payouts.md`).

Self-hosted installs already have what the brands are asking for. There the
Stripe key is the brand's own, partners connect to the brand's account, and
`runPayouts` transfers straight from the brand's balance
(`docs/direct-connect-payouts.md`). This spec gives a hosted brand the same
rail by letting it supply its own key.

At least one competitor ships this model: the brand pastes a restricted key
limited to three Connect permissions, and affiliates onboard to the brand's
account.

## How it works

```
brand's Stripe balance ──transfer──▶ partner's connected account ──▶ partner's bank
        ▲                                   ▲
        │ restricted key                    │ onboarded under the brand's account
   OpenPartner (plans, instructs, records; holds nothing)
```

1. The brand turns on Connect in its own Stripe account and creates a
   restricted key with the permissions below.
2. A brand admin pastes the key into **Settings → Payouts → Pay with Stripe**.
   OpenPartner checks it, seals it and stores it.
3. Partners see **Stripe Connect** in their portal again and onboard. Their
   connected account belongs to the brand's Stripe account.
4. Each payout run plans payouts as today. For a brand with a connection, a
   Connect payout is a direct transfer made with the brand's key.

### Restricted key permissions

| Permission | Why |
|---|---|
| Accounts: write | Create and read partners' connected accounts, and verify the key. Not part of the Dashboard's "Connect Accounts" group |
| Account Links: write | Send partners to Stripe onboarding |
| Transfers: write | Send payouts; list them to reconcile. Also allows payouts to the brand's own bank |
| Webhook Endpoints, Event Destinations: write | Register the events endpoint below, so reversals are seen promptly |
| Balance: read | Show "your balance is short by $X" before a run |

Names are as the Stripe Dashboard shows them. All five are set under "In
your account"; "In connected accounts" stays at None. This exact set passed
the sandbox spike below.

Everything else stays **None**. The key can't read charges, customers or
subscriptions. Revenue tracking keeps using the Stripe App, which stays
read-only.

OpenPartner refuses a full secret key (`sk_`). In production it refuses a
test-mode key.

## What is reused and what has to change

**Reused**

- The planner's grouping, thresholds and compliance holds (`payouts.ts`).
- The shape of the intent / execute / reconcile discipline in
  `payout-transfers.ts`: frozen intent, idempotency key from the payout id,
  reconcile by listing the `transfer_group`.
- `Partner.stripeConnectAccountId`, the partner Connect routes and the
  partner portal's Connect page.

The executor, the webhook handler and clawback netting are **not** reusable
unchanged. The sections below say what each needs.

### 1. Payer identity, frozen on every intent

Today one Stripe client serves a whole executor pass
(`payout-transfers.ts`, `opts.stripe ?? requireStripe()`), and nothing on a
payout says which Stripe account pays it.

- Every payout intent freezes the **source Stripe account id** and
  `livemode` beside the amount and destination.
- Every later call for that payout resolves its client from that frozen
  identity: the POST, finalization read, group listing, reversal, retry and
  operator recovery.
- **Never fall back between payers.** A payer is one of: the self-host
  instance account, the hosted funded platform account, or one named brand
  account. If the brand's credential is missing, invalid, unreadable or for a
  different account, the result is "held", never "use the platform client".
  A fallback would either spend OpenPartner's money or look for a brand's
  transfer in the wrong account, find nothing and pay again.
- OpenPartner's own platform account is refused as a brand connection. One
  Stripe account may back only one tenant.

### 2. The connection

**`BrandStripeConnection`** sidecar table, one row per tenant: `tenantId`,
`keyEnc`, `keyPreview`, `keyVersion`, `stripeAccountId`, `country`,
`livemode`, endpoint ids and sealed secrets, `status`
(`active` | `invalid` | `disconnected`), `lastError` (sanitized),
`connectedAt`, `verifiedAt`. RLS by tenant; added to `app-role-grants.ts`.

- **Rotation is allowed, replacement is not.** A new key for the same
  `stripeAccountId` replaces the old one. A key for a different account is
  refused while the tenant has any payout whose frozen source is the old
  account and is not finally settled. PayPal already draws this line
  (`paypal-connection.ts`).
- Connection changes take the same lock as planning and executor claims, and
  carry `keyVersion`, so a stale worker can't act on, or mark invalid, a
  credential that has since been rotated.
- **Disconnect keeps the row.** The key is deleted; the account id, mode and
  dates stay, so old payouts remain interpretable. Disconnect is refused
  while any intent is open, any payout is in `duplicate_review`, or any
  recovery request or delayed recheck is pending. The setup card says
  plainly that after disconnect OpenPartner can no longer see reversals on
  past payouts.

### 3. Executor and error handling

`isDefiniteStripeError` treats every 4xx except 409 and 429 as proof that no
transfer exists, and the executor then releases the commissions. That is
wrong for 401 and 403 on this rail: a revoked key after an ambiguous earlier
POST proves nothing about that POST, and releasing would let a repaired key
pay twice.

- Authentication, permission, decryption and account-mismatch failures are a
  **third outcome**: the intent is held as it is, the connection goes
  `invalid`, the brand's admins are emailed.
- A new key for the same account resumes inside the original idempotency
  window. Past it, the intent is reconciled by listing, never reposted
  blind.
- This applies to every Stripe call in the executor and recovery, including
  listings and finalization reads.

### 4. Everything that uses the platform client today

Becomes payer-aware:

- `executePayoutTransfers`, `advanceIntent`, `finalizeTransfer`, group
  reconciliation, `releaseIntentForRetry`, `disposeIntent`,
  `resolveDuplicateReview` (`payout-transfers.ts`)
- `operator-recovery.ts` (it imports the platform client directly, lists a
  group to decide a payout is safe to redo, and rechecks later) and
  `routes/recovery.ts`
- the two scheduler jobs that call the executor
- `routes/connect.ts` (account create, retrieve, links, status)
- the operator runbook in `docs/direct-connect-payouts.md`

Must **keep** the platform client or the Stripe App client, and not be
touched: platform billing and usage metering, fee terms, subscription
reconciliation, the funded rail's own transfers, hosted sales
reconciliation, Stripe event catch-up, coupon and reward backfills, setup
checks. The restricted payout key has none of their permissions. A blanket
replacement of the `stripe` import would break them.

### 5. Rail transitions

"A brand with a funding authorization can't add a connection" is not enough.
Revoking an authorization leaves its open batches running, and the direct
planner selects approved, unclaimed commissions without looking at funding
allocations. A brand could revoke, connect, and have the same commissions
paid by both rails.

- A connection is refused while the tenant has a live authorization, an open
  batch, an open funded transfer intent, a live allocation or an unresolved
  residual. Funding setup is refused while a connection is active. Both
  checks run under one lock.
- The direct planner excludes commissions with a live funding allocation,
  independently of the connect-time check.
- Connecting Stripe never converts or resends a pending manual file or PayPal
  batch.

### 6. Webhooks

The first draft proposed one Connect endpoint. That is the wrong shape.
`transfer.*` events fire on the **account that created the transfer**, which
is the brand's own account, not on the connected account
(`routes/stripe-webhook.ts` says the same of the platform today).

- **Two endpoints per connection**, each with its own sealed secret and a
  pinned API version:
  - on the brand's account: `transfer.created`, `transfer.updated`,
    `transfer.reversed`
  - Connect (connected accounts): `account.updated`
- `transfer.created` feeds the existing orphan alarm; `transfer.updated`
  carries partial reversals. Leaving either out disables a safety check.
- **Tenant binding comes only from the URL.** The route looks the connection
  up by id on the privileged pool, verifies that connection's secret, and
  uses that connection's tenant. Object metadata and `transfer_group` may
  select a payout only inside that tenant and only where the frozen source
  account matches. The brand controls its own Stripe objects and can read
  its own signing secret, so a valid signature authorizes nothing beyond
  that brand.
- Brand events never enter the platform's billing, funding or conversion
  handlers. The route is mounted before `express.json()`.
- **Events are triggers, not facts.** Stripe does not guarantee order. On any
  transfer or account event the handler re-reads the object from Stripe and
  applies that, under the payout lock, with reversal state only ever moving
  forward. Events are deduplicated by id.
- The spike proved the endpoints can be registered. It did **not** prove
  delivery of each event family end to end.
- A daily pass re-reads transfer groups for payouts in the retention window,
  including failed and cancelled ones, as a backstop for missed events.

### 7. Reversal accounting

The direct rail has no ledger entry for a reversal. A full reversal flips the
payout's status and nothing else; a partial one is logged and left
(`routes/stripe-webhook.ts`, "documented gap"). The funded rail writes
`transfer_reversed` adjustments; the direct rail does not.

So clawback netting is not safe unchanged. Example: pay $100, record a $20
refund clawback, then the brand reverses the whole $100. The clawback still
stands, and the partner's next payout loses $20 they already gave back.

- Full and partial reversals write compensating adjustments, allocated across
  the payout's commissions, idempotently.
- Netting counts money already returned by reversal.
- A stale `transfer.updated` must not set a reversed payout back to paid.

These are gaps in the direct rail **today**, so they affect self-hosted
installs already. They should be fixed whether or not this feature is built.

### 8. Partner readiness and stored accounts

- Readiness is stored against a specific destination and source account, and
  is reset in the same write whenever a partner's destination changes.
  Today a new account id is stored without clearing the old
  `payoutsEnabled`, so a fresh, unclaimed account could inherit "ready". The
  spike showed Stripe will transfer to such an account.
- The executor re-reads the account from Stripe before a partner's first
  payout.
- Existing `stripeConnectAccountId` values on hosted belong to OpenPartner's
  platform, and there are very few of them. On connect, an id is
  retired only when Stripe **positively** says the account is not accessible
  to this platform. A timeout or a permission error retires nothing. Retired
  ids are kept as history.

### 9. Country and rail rules

- Hosted Standard onboarding collects the partner's country first (today
  only the Custom branch does) and checks Stripe's actual country afterward.
- Eligibility is enforced on the server per partner. The portal gate is one
  boolean per tenant today and has to become per partner.
- `auto`: an ineligible partner is paid manually, even if an old account id
  exists.
- `stripe_connect` (forced): an ineligible partner is **held and reported**,
  not silently paid by hand. *(Open decision; the alternative is manual fallback.)*
- The planner, the portal, payout-profile messages and the compliance
  held-versus-warning listing all read the same resolver and change
  together.
- Launch matrix: US brand, USD, partners in US, GB, DE and CA. Everything
  else stays manual until tested.

### 10. Balance

- Holding funds back is a **setup prerequisite**, not a tip: the card walks
  the brand through a manual payout schedule or a minimum balance, and the
  connection is not `active` for payouts until the brand confirms it.
- The Payouts page shows, per currency, what the next run needs against the
  available balance, net of intents already open. It is a snapshot: the
  brand or Stripe's own payout can drain the balance after it.
- No implicit currency conversion. A commission in a currency the balance
  doesn't hold fails with a message that says so.
- A short-balance failure releases the commissions; they are replanned on the
  tenant's next payout run, not on the executor's 15-minute tick. The brand
  is emailed.

### 11. Routes, switch, portal

- `GET /config/brand-stripe` (status and preview, never the key),
  `PUT` (verify and store), `DELETE` (disconnect, rules above). Admin seats
  only; view-only refused by the existing gate; audit-labelled. Decide
  whether a privileged API key may call them.
- Ops switch `brandStripePayouts` in `PlatformSetting`, off by default,
  hosted only.
- A "Pay with Stripe" card in Settings → Payouts beside "Pay with PayPal".
- Platform fee unchanged: billed on the subscription, no application fee on
  a transfer. Compliance holds stay.

## Portability

- Credentials are never exported.
- The **non-secret** payer identity is: the source account id and mode
  frozen on each payout, and the connection's account id, mode and dates.
  Leaving the whole connection out, as the first draft did, would lose the
  provenance needed to interpret or recover a payout, which principle 2 does
  not allow.
- `Partner.stripeConnectAccountId` is exported as today. On self-host with a
  key for the same Stripe account the partner connections keep working.
- **Open intents need a cutover.** An exported open intent must not execute
  on the new install while hosted workers may still execute it. Import marks
  them quarantined; an operator verifies the Stripe account matches the
  frozen source, reconciles, then activates. Covers JSON, CSV and SQL.
- Self-host behaviour is unchanged, and `getMode()` is not turned into a
  payer selector (principle 3).

## Security

Holding a key that can move a brand's money is the real cost of this feature.

- Sealed at rest and bound to its tenant and connection. `crypto.ts`
  authenticates the ciphertext but not where it belongs, so an envelope could
  be moved between rows today; this needs associated data.
- Never returned, never exported. Stripe errors are sanitized before they are
  stored in `lastError` or logged; raw error objects are logged in the
  executor today.
- Transfers are created only by the executor from a committed intent. No
  route takes an amount or a destination.
- **What the checks do not prove.** An `rk_` prefix and a successful account
  read show the key works, not that it has only the five permissions. The
  card states the limits as the brand's to set. A capability check at
  connect time confirms the calls needed will succeed, so a missing
  permission is found before a partner onboards.
- **The monthly cap and run emails are guards against our mistakes.** They do
  not stop an attacker who controls the application and its sealing key.
  The brand's own Stripe alerts, and an IP restriction on the key where our
  egress addresses are stable, are the outside controls.
- Key rotation, cache invalidation on rotation, and a revocation procedure
  are part of the build.

## What it costs the brand

Stripe bills the brand, as the platform, its Connect fees. Stripe's pricing
page lists $2 per monthly active account, 0.25% of payout volume and $0.25
per payout where the platform handles pricing. The setup card should link to
Stripe's pricing rather than quote it.

## What is built

Code: `apps/api/src/brand-stripe.ts` (connection, payer identity, clients),
`routes/brand-stripe.ts` (settings), `routes/brand-stripe-webhook.ts` (events
and the daily re-read), and the payer-aware changes in `payouts.ts`,
`payout-transfers.ts`, `operator-recovery.ts` and `routes/connect.ts`.
Portal: `pages/admin/BrandStripeCard.tsx`, the country picker in
`pages/Connect.tsx`.

### Sandbox (Dec 11)

A brand can try the connection with a **test-mode** restricted key before
trusting it with money: `apps/api/src/brand-stripe-sandbox.ts`,
`routes/brand-stripe-sandbox.ts`, table `BrandStripeSandbox`, and the Sandbox
row on the card.

- It is a separate table and module on purpose. Nothing that plans or sends
  a payout reads it, so a test key can never pay a payout, and a test writes
  no Payout, Commission or Partner row and counts towards no fee or cap. The
  live connection still refuses a test key in production; the sandbox
  refuses a live key everywhere.
- What a test proves, in order: the key has the permissions (the same check
  as a live key), Stripe accepts the two webhook endpoints (on their own
  path, `/webhooks/brand-stripe-sandbox/:id/:kind`), a Standard connected
  account can be created, a transfer to it goes through, and Stripe delivers
  that transfer's event here.
- One fixed transfer (1 unit of the account's default currency) to the one
  test account the sandbox created. No route takes an amount or a
  destination.
- A live-mode event is never accepted on the sandbox path, and a delivery
  can only change the sandbox row's own test status.
- It does not rehearse a payout run over the brand's real partners: their
  live Stripe accounts do not exist in the brand's test data.
- Not exported (a credential and test state), and deleted on disconnect.

| Section | Built | Not built |
|---|---|---|
| 1 Payer identity | `Payout.metadata.payer` frozen on the intent; every executor and recovery call resolves its client from it; held, never a fallback; the platform's own account and an account already backing another brand are refused | |
| 2 Connection | Table, key sealed to tenant and row, rotation for the same account, another account or a disconnect refused while payouts are open or a recovery decision still has Stripe to check, disconnect keeps the row, key version guards a stale worker. A key for the install's own account is refused, and nothing connects when that account can't be read | Setup proves the key can read; Account Links and Transfers write are first proven by use |
| 3 Errors | 401 and 403 are never "no transfer exists" (on every rail); the connection goes `invalid` and its payouts are held; a new key for the same account resumes under the same idempotency key. The brand's full admins are emailed once per refusal | |
| 4 Callers | Executor, operator recovery, partner Connect routes | |
| 5 Rail transitions | Connecting refused while funding is authorized or in motion (finished funding history does not block); funding setup refused while connected, under the same tenant lock so the two can't both be recorded; on every rail the planner skips commissions with a live funding allocation | |
| 6 Webhooks | Two endpoints per connection, tenant from the URL only, object re-read from Stripe before anything is applied, daily re-read of every payout in the last 90 days; the daily job lists each payout's whole transfer group, so a transfer that landed late raises the orphan alarm; endpoints are registered only after the connection has committed (and by the daily job if that failed), so a failed save leaves nothing in the brand's Stripe | A pinned API version on the endpoints. Event-id dedupe (applying is idempotent instead). Delivery to a public URL has not been observed |
| 7 Reversals | Shipped separately (the direct-rail fix): reversed amount on the payout, clawbacks capped by what the partner holds | Compensating adjustments, by design (docs/refund-clawback-netting.md) |
| 8 Readiness | Tied to the account and to the Stripe account it lives under; an account from before the brand connected is replaced and its id kept. The account is read from Stripe before a payout's first transfer and when the partner opens their Stripe page, and what Stripe says is stored, so readiness does not depend on events arriving | |
| 9 Countries | Country asked first and checked, then replaced by the country Stripe reports for the account; US brands reach US, GB, DE, CA; one rule (`partnerOnBrandRail`) decides for the planner and for what the partner is told: no payable account under the brand's Stripe means manual on `auto`, not connected when Stripe is forced | |
| 10 Balance | Payouts start only after the admin confirms funds are held back; available against planned, per currency, on the card | The same view on the Payouts page. A short-balance email |
| 11 Routes, switch | All of it. A privileged admin API key may call the routes, like the PayPal ones. Switch off: nothing new connects and no first transfer is sent; payouts Stripe may already have seen are still reconciled, and a refused key can still be replaced for the same account | |
| Portability | The payer is on every exported payout. An imported open payout whose payer is a brand account is held on the new install, never sent with that install's own key | The connection's own account id and dates in the export. An explicit quarantine state |
| Security | Tenant-bound sealing, sanitized errors, no route takes an amount or destination. An optional monthly cap (`PUT /config/brand-stripe/cap`) in the account's default currency: a payout that would pass it is not planned, the run reports it (`heldForCap`) and the admins are emailed once that month | A cap across currencies. An email for every run |

**Run against a real Stripe sandbox (test mode, US account, the five-permission key):**

- Connecting: every permission check passed, and the key was refused while
  the install's own Stripe key was for the same account.
- A partner onboarded under the account; India was refused before any
  account was created.
- A payout was refused while the partner's account was not ready, then a $1
  transfer went out once it was, and the balance view dropped by $1.
- The transfer was reversed in Stripe, part then all. The daily re-read
  recorded both and marked the payout failed.
- **Found and fixed:** deleting the partner's Stripe account made Stripe
  answer 403 for that account, which was read as the brand's key being
  refused and would have held every payout the brand had. Only a refusal of
  the key itself does that now.

A second review (Codex) of the built code found fourteen defects, fixed
with tests: the platform-account check failing open, disconnect while a
recovery re-check was outstanding, held payouts crowding the executor's
queue, funding setup racing a connection, a first transfer going out after
the switch was turned off, the daily re-read stopping at 500 payouts,
readiness that only an event could set, key text reaching a payout's stored
error, funding history blocking a connection forever, and an idempotency
key that would replay a deleted account.

A check of those fixes found five more, also fixed: a destination that
can't be read no longer blocks the queue, an unsent payout is abandoned
(not stranded) when the switch goes off, a read no longer out-ranks the
event that re-enables an account, funding setup waits for the lock instead
of dropping a mandate, and commissions whose funded batch holds an
undecided residual stay off this rail.

Then closed (Dec 10): the daily re-read covers whole transfer groups, the
compliance-hold listing uses the planner's rule, endpoints are registered
after the save commits, admins are emailed when the key is refused, the
monthly cap exists, and the routes are in the OpenAPI spec. The brand
guide and the site copy are a draft on the marketing site, to merge when
the switch goes on.

A third review (Dec 10, of that batch) found nine defects, all fixed: the
cap is checked again under a lock right before a payout's first send, so a
cap set or lowered after planning holds (the intent is canceled and its
commissions wait); a send counts in the month it went out (`sentMonth`),
and a payout still waiting counts now, whatever month it was planned; a
duplicate an operator had reversed keeps counting (`moneySeen`); saving
the cap no longer resets the month's one email, and that email goes out
only after the run commits; registering, replacing and disconnecting
endpoints take one lock, and an account being left keeps its endpoints
until the new connection has saved; the daily re-read pages through a
whole group and ignores a surplus transfer already reversed in full.

Still open from that review, all older than this feature: the direct
executor's replay of an ambiguous POST relies on a local clock against
Stripe's 24-hour key retention (it keeps a one-hour margin); a 403 that is
not about the key is treated as "unknown" and ends with an operator, not an
automatic release.

Not run: a webhook delivery (the sandbox can't reach a local install), live
mode, and a brand outside the US.

## Open decisions

1. **Account type.** Keep Standard mandatory on hosted (principle 4). The
   first draft said liability is the brand's whichever type is used; that
   was too loose. Who bears a connected account's losses depends on how the
   account is configured, and Standard does not guarantee a transfer can be
   recovered once the partner has paid it out. The card must say that.
2. **Counsel and tax are launch gates**, not conclusions drawn from holding
   no funds. Questions: does holding a credential that initiates a
   customer's transfers change anything for us; and who files what for US
   partners. There is no 1099 pipeline in the codebase, and it is unverified
   that Stripe's Standard-account reporting covers affiliate pay.
3. **Forced-Stripe rail, ineligible partner:** hold and report, or allow
   manual fallback (section 9).
4. **Sandbox keys.** Refused in production in this spec. The PayPal rail
   treats sandbox as a rehearsal instead; say if you want the same here.
5. **The funded rail.** This does not replace it, but it removes most of the
   reason to switch it on.

## Sandbox spike (Dec 9 2026)

Run in Stripe test mode on a US platform account with a full test key.
Test accounts, the webhook endpoint and one reversible transfer were removed
afterwards.

**Confirmed**

- **Creating partner accounts.** A US platform can create Standard accounts
  in US, GB, DE, CA, AU, JP, MX, SG, IN and BR, by `type: 'standard'` or by
  the equivalent `controller` properties. Onboarding links work.
- **Verifying a key.** `GET /v1/account` returns the account id, country and
  default currency.
- **Transfers within reach.** USD transfers from the US platform to Standard
  accounts in **US, GB, DE and CA** succeed.
- **Transfers out of reach.** AU, JP, MX, SG and IN are refused: "Funds
  can't be sent to accounts located in XX when the account is under the
  `full` service agreement". BR is refused as "restricted outside of your
  platform's region". Standard accounts can't take the recipient agreement,
  so those partners stay on manual. Stripe lets the account be created and
  only refuses at the transfer, so OpenPartner should check the country
  before sending a partner to onboard.
- **Currency.** A transfer must be in a currency the brand's balance holds.
  With only USD available, GBP and EUR transfers fail `balance_insufficient`.
- **Short balance.** Fails `balance_insufficient`, an invalid-request error,
  which the executor already treats as a definite failure.
- **Webhook.** A Connect webhook endpoint for `account.updated` and
  `transfer.reversed` can be registered by API and returns its secret.

**Found**

- **Stripe transfers to an account that has not onboarded.** A $1 transfer
  to a brand-new Standard account with `details_submitted: false` succeeded
  in test mode. The money then sits in an account nobody has claimed, and a
  reversal can fail once it has moved. The gate on the partner's account
  being ready must stay in OpenPartner; Stripe does not provide it.
- **Funds are not available at once.** A test charge took a few seconds to
  reach the available balance. In live mode card revenue takes days. A brand
  with revenue but a low available balance will see short-balance failures
  near the start; the pre-run warning matters.

**Restricted key, first run**

Key: Account Links, Transfers and Webhook Endpoints on write, Balance on
read, and the Dashboard's "Connect Accounts" group on write. Nothing in
connected accounts.

- **Missing permission.** The "Connect Accounts" group does not include the
  one that matters. Creating, reading and listing connected accounts, and
  `GET /v1/account`, are refused until **Accounts** is granted
  (`connected_account_write`; `connected_account_read` for the reads). The
  five rows the group does contain (Account Credentials, Extension Access
  Policy, Groups, Payout Control Policy, Subscription Settings) were not
  needed by any call.
- **Worked:** balance read; registering and deleting the Connect webhook
  endpoint.
- **Correctly refused:** reading charges, reading customers, refunding a real
  charge, creating a top-up.
- **Wider than its name:** Transfers write also covers payouts. The key could
  list payouts, and creating one got as far as the balance check. So the key
  can send the brand's balance to the brand's own bank. That moves no money
  to a third party, but the setup card should say so.

**Restricted key, second run** (Accounts permission added)

Every call the design needs passed with the restricted key:

- verify the key with `GET /v1/account`; read the balance
- create a Standard connected account; retrieve and list accounts
- create an onboarding link
- transfer with an idempotency key; list by `transfer_group`; retrieve;
  reverse
- register and delete the Connect webhook endpoint
- delete the test account

Reading charges and customers was still refused. A $1 payout to the
platform's own bank succeeded, confirming that Transfers write includes
payouts.

**Restricted key, third run** (the five permissions in the table above, and
nothing else)

The "Connect Accounts" group was switched off, leaving Accounts, Account
Links, Transfers and Webhook Endpoints on write and Balance on read. Every
call passed again, so these five are the set to ask a brand for.

**Found: automatic payouts empty the balance.** The sandbox account is on
Stripe's default daily payout schedule. $45 left in the available balance
after the first run was gone a few hours later, paid out to the bank. A
brand on the default schedule will have little available balance on payout
day, and transfers will fail `balance_insufficient`. The brand has to hold
money back: a manual payout schedule, a minimum balance, or a top-up before
each run. This is the main practical obstacle and belongs in the setup
steps, with the pre-run balance warning.

**Still not verified**

- Reach from a platform outside the US (UK and EU brands).
- Live-mode behaviour of a transfer to an account that has not onboarded.

## Out of scope

- **Stripe Global Payouts.** Pays a bank account with no Stripe account for
  the partner, but only US and UK businesses can send and part of its API is
  still in preview. Revisit later as a second option behind the same card.
- **Doing this through the Stripe App.** Its permission list has no way to
  create connected accounts, and widening a published app's permissions means
  a re-review and every brand re-consenting.
- Custom or Express accounts on hosted.
- Changing how the platform fee is billed.

## Build order

Nothing that moves money is switched on until steps 1 to 4 are done.

1. Direct-rail fixes that stand on their own (section 7): reversal ledger,
   netting against reversals, no resurrection of a reversed payout.
2. Payer identity frozen on intents; payer-aware executor and recovery;
   fail-closed resolution; the held outcome for 401/403 (sections 1, 3, 4).
3. Connection table, sealing bound to tenant, rotation and disconnect rules,
   rail-transition lock (sections 2, 5).
4. Both webhook endpoints, tenant binding by URL, re-read on event, daily
   backstop (section 6). Prove delivery end to end in the sandbox.
5. Readiness and country rules; per-partner portal gate (sections 8, 9).
6. Balance prerequisite and per-currency view (section 10).
7. Routes, ops switch, portal card, export and import (section 11,
   Portability).
8. Counsel and tax answers; UK or EU sandbox run if those brands are wanted.
9. Docs: brand guide, partner payouts page, pricing FAQ line.

**Tests**

- A payout is only ever sent, read, reversed and recovered on its frozen
  source account; two tenants never share a client; the platform client is
  never used for a brand payout.
- Key replaced with another account's while an intent is open: refused.
- Key removed during a POST; 401 or 403 after an ambiguous success: held,
  not released, no second payment after repair.
- Operator recovery on a brand payout looks in the brand's account.
- Revoke funding with an open batch, then connect: refused; planner skips
  allocated commissions.
- Stale readiness after a destination change; transient failure does not
  retire an account id.
- Webhook signed by brand A naming brand B's payout: ignored. Reordered and
  duplicated reversal events; reversal before finalize.
- Partial reversal plus a refund clawback: partner not charged twice.
- Disconnect and reconnect keep history. Non-USD balance. Export and import
  with an open intent.
- Self-host, PayPal and manual flows unchanged, run through the privileged
  cross-tenant workers.

## Review

Codex (GPT-6.1 Sol, read-only) reviewed the first draft against the code on
Dec 9 2026 and returned 16 findings. Its verdict: do not build the "helper
plus reused executor" design; with payer identity, fail-closed credentials,
safe rail transitions and full webhook and reversal accounting, brand-funded
Stripe transfers are a credible way to keep customer money out of
OpenPartner's account.

Eight findings were checked against the code before being adopted, and all
held: the executor takes one client per pass; `isDefiniteStripeError`
returns true for 401 and 403; `operator-recovery.ts` imports the platform
client; `transfer.*` are events of the account that created the transfer;
the direct rail's webhook has no ledger for reversals and logs partial ones
as a documented gap; a new account id is stored without resetting readiness;
`crypto.ts` seals without associated data; the direct planner never looks at
funding allocations. The rest were adopted as written without an
independent check, the export quarantine among them.
