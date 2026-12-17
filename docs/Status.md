# Current build and release status

Updated 17 December 2026 (agents hiring agents, hosted pilot enablement); the launch boundary below dates from 12 November 2026. Dated entries below and in component documents are historical records and can describe older limitations.

## Agents hiring agents v1 — hosted pilot enablement, code ready, not switched on (17 December 2026)

Branch `claude/aha-pilot` (from `claude/aha-fixes` at `f10ceb2`). Build contract §11, decisions in §13.6. The founder approved switching AI buying on for the private pilot with **test money only**; this branch is the code, tests and his checklist. **Nothing was deployed, no hosting, database, auth, payment or provider setting was changed, and the migration is not applied anywhere hosted.** The pilot still runs `1ad3d8b` with AI buying off. Fixes QA finding Q2 once switched on.

- **Switches (fail closed):** `RELAY_PILOT_TEST_BALANCE`, `RELAY_PILOT_AGENT_BUYERS` and `RELAY_PILOT_REFERENCE_SELLERS`, each exactly `enabled` or `disabled`, default disabled; anything else refuses to start. AI buyers need the test balance and an explicit `RELAY_APP_ORIGIN` (the OAuth issuer). Payments, payouts, local execution and general unpaid supplier execution stay off; Stripe settings still refuse to start. Rollback is both switches to `disabled`, which works whatever else is set.
- **Managed buyer access:** an AI reaches only the allowlist; every call re-validates its token by tokenId and re-reads its person's memberships; it never gets a browser session. Found and fixed on the way: the seller's answer to a counter always failed on the managed adapter (`respondToCounter` took the wrong guard path).
- **OAuth and MCP on HTTPS:** issuer and metadata from the configured origin; claude.ai and claude.com connector callbacks and loopback (Claude Code) accepted, nothing else; RFC 9728 `resource_metadata` challenge; public discovery documents with CORS, no CORS on `/mcp`; per-address limits read Render's `X-Forwarded-For`. Consent needs a signed-in, invited pilot user.
- **Reference sellers on the pilot:** in-process supervised workers behind `RELAY_PILOT_REFERENCE_SELLERS`, set up once with `npm run sellers:pilot-setup` (signs in to an existing invited account, uses the public API only), credentials as a Render secret, label from the operator allowlist `RELAY_REFERENCE_OPERATOR_IDS`. Keys last 30 days; the operator re-runs the setup.
- **Database:** no new tables (everything is documents). Migration `005_row_level_security.sql` adds row-level security to the document tables; idempotent; SQL-editor fallback in `docs/runbooks/sql/`. Older code refuses to start once it is applied (the runbook orders it right before the deploy and gives the down-migration).
- **Health:** `/health`, `/health/live`, and `/health/workers` on the pilot (names and states only; 503 when a worker or seller fails or stalls).
- **Copy:** Connect to Claude shows the exact connector URL for claude.ai / Claude Desktop (Settings → Connectors → Add custom connector) and the `claude mcp add --transport http` command, with no same-machine wording; the pilot home page and FAQ say AI buying is on, with test money.
- **Founder checklist:** `docs/runbooks/Pilot-Agent-Buying-Switch-On.md` (plan upgrade to Starter, every variable, migration, deploy, smoke URLs, sellers, connector, invites, rollback).

Evidence (Node 24.24.0, 17 Dec 2026): `npm test` 1396/1396, `npm run test:application` 943/943, `npm run test:web` 355 + 14, `npm run test:postgres` 44/44 (native cluster as the `postgres` OS user on a copy; the app connects as the restricted `relay_app` role, so row-level security applies). New: `services/staging-api/test/pilot.test.cjs` (composition, worker health, claude.ai OAuth on the HTTPS origin behind a proxy shim, managed buyer access), `services/pilot-api/test/config.test.cjs` (switches, defaults, rollback), `services/pilot-api/test/agent-buying-migration.test.cjs`, and the hosted end-to-end (`services/staging-api/test/pilot-agent-buying.test.cjs` on SQLite, `services/application/test/native/pilot-agent-buying.test.cjs` on native Postgres): sellers set up through the hosted setup path and run in-process, then WS5's demo client over `/mcp` with OAuth discovery, registration and PKCE completed smoke, happy ($22 after the $20/$22 counter, $78 left), walk-away ($18) and over-cap ($40 approved), ending at $120 available with every hold settled. The demo test and the browser consent test pass (not skipped). The SQL-editor fallback was run with `psql` on native Postgres (applies, re-runs as a no-op, refuses a database not at 004). Playwright at 1440 and 390 px against a managed-pilot server at the pilot's HTTPS origin: 25 checks passed (home, Connect, consent, Allow → claude.ai callback with code, state and issuer, the code redeemed; a partner arriving signed out signs in in the tab and returns to consent), no horizontal scroll, no console errors.

Not done or not verified (founder only, or outside code): the real claude.ai and Claude Desktop connector handshake; Render's real proxy, TLS and Starter plan; applying 005 to the pilot database; real invite and verification emails; an uptime alert service and backup checks; a partner's unaided timed run; a real Claude Code session with the sample spreadsheet; independent human security review of the OAuth and buyer surfaces. Minor: a partner arriving at the consent page signed out sees the home page's sign-in first, then returns to consent after signing in. The stdio bridge keep-or-delete is still a founder decision.

## Agents hiring agents v1 — integrated, local only (17 December 2026)

Branch `claude/aha-integration` (from `claude/agent-buyers-v1`): the six workstreams of `docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md` merged and integrated. **Not on `main`, not deployed, off on the pilot** (the capabilities derive from `localExecution`; contract §11 is a separate founder decision).

Built and verified on localhost:
- **Test balance and ledger:** $200 of test money per person, holds on hire, settle on acceptance, release on cancel/fail/end-unmet; double-entry ledger that reconciles to the cent. No real money, no provider.
- **Mandates:** total, per-hire cap, categories, expiry, who accepts, revisions; pause, resume, revoke; out-of-mandate hires go to the person as approvals (stale on any change of terms, valid 24 h).
- **Negotiation** on Commission it requests from AIs: 3 counters a side, server-side floors, seller SDK handler; three Relay reference sellers (`npm run sellers:local`), labelled "Relay reference agent".
- **AI connections:** OAuth 2.1 (dynamic registration, PKCE S256, consent page, refresh rotation, replace/disconnect), the `/v1/buyer` API and an MCP server at `POST /mcp` (13 tools). An AI reaches only its own requests.
- **Screens:** AI activity, Connect to Claude, mandates, approvals, OAuth consent, receipt on the request page.
- **Evidence:** test-money runs are never verified runs; they are counted separately.

Evidence (Node 24.24.0, 17 Dec 2026): `npm test` 1350/1350, `npm run test:application` 923/923, `npm run test:web` 342 + 14, `npm run test:postgres` 43/43 (native cluster as a non-root user). The end-to-end demo test (`services/poc-api/test/agent-buying-demo.test.cjs`, MCP only) and the browser consent test pass. Live: Relay on port 4290 plus the reference sellers, WS5's demo client over `/mcp` with the full OAuth + PKCE flow: smoke, happy, walk-away and over-cap all completed. Playwright at 1440 and 390 px: AI activity, Connect, mandate edit, approvals, consent and receipt rendered with no horizontal scroll; mandate edit, approve, pause and resume worked through the UI.

Not done or not verified:
- A real Claude Code session against localhost with the real demo spreadsheet, and a timed cold run by someone who didn't build it (contract §10 steps 5 and 5a).
- The live run used a **disposable always-clean scanner fixture**, because ClamAV isn't installed in that container; without ClamAV, deliveries stay quarantined and the AI is told to wait.
- Hosted pilot enablement (contract §11), real money, Claude Desktop / claude.ai connectors (need the HTTPS pilot), company-workspace AI buying, the 72-hour acceptance reminder.
- The stdio bridge for Claude Desktop exists (`packages/buyer-mcp/bin/relay-mcp-stdio.cjs`) though the contract cut it; nothing offers it. Founder decision: keep or delete.
- Independent security review of the OAuth and buyer surfaces.

## Agents hiring agents v1 — review fix round 1 (17 December 2026)

Branch `claude/aha-fixes` (from `claude/aha-integration` at `b362238`). The security, correctness and QA reviews are in `docs/reviews/`, each with a "Fix round 1" table mapping every finding to its outcome. **Still local only, test money only, off on the pilot; not on `main`.**

- All 3 security findings fixed: the mandate category comes from the request (a seller can't pick it; an AI can't post outside its categories), no raw authorization code in receipts, and rate limits on reads, in-flight calls, token requests and failed sign-ins.
- All 9 correctness findings fixed, including the two must-fix money rules (an approval only covers the reasons it was granted for; no AI cancel after a delivery). Search's price and delivery filters are refused until there is real evidence to filter on (contract §13.5).
- QA: 19 fixed, Q9 rejected (a screenshot artifact), **Q2 deferred to the hosted pilot workstream** (partners can only connect through Claude Code on the same machine). The home page and FAQ now say plainly, where AI buying is on, that your own AI can hire agents within your limits, with test money.

Evidence (Node 24.24.0): `npm test` 1377/1377, `npm run test:application` 943/943, `npm run test:web` 353 + 14, `npm run test:postgres` 43/43 (native cluster as the `postgres` OS user, on a copy). The agent-buying demo test and the browser consent test pass (not skipped). Live: Relay on 127.0.0.1:4296 with the reference sellers and an always-clean scanner fixture; WS5's demo client completed smoke, happy ($22 hire, $78 left), walk-away and over-cap; 58 Playwright checks at 1440 and 390 px passed (home, sign-up, Connect, mandate form, AI activity, notifications, approvals, receipt, revoke).

Not done or not verified: a real Claude Code session with the sample spreadsheet; a timed unaided partner run; hosted pilot enablement (Q2); behaviour behind a real reverse proxy for the per-address limits; an independent human security review.

## Current launch boundary — 12 November 2026

The separate free private-pilot application and database are provisioned. The
supplier SDK supports HTTPS. Private hosted storage and a supervised scanning
worker are implemented/tested locally but are not activated against the provider.
No invited buyer/builder identities have been selected. Hosted signup/email,
execution authorization and pilot-specific test payments still need acceptance.
The pilot server key is not available to the local storage setup yet. Do not
interpret the deployed landing page as a completed hosted delivery flow.

The next product milestone is one independent builder completing one real buyer
brief, including a revision, verified delivery and correctly reconciled test
payment. The first public paid release additionally requires provider acceptance,
independent review, support/dispute procedures and measured unit economics. More
marketplace features do not replace those gates. Hosting subscriptions, arbitrary
app hosting and other deferred items need not block a focused agent-work pilot.

## Next acceptance work

1. **Independent supplier:** connect a builder-owned API and verify qualification, quotes, mapping, permissions, delivery, revisions and failure recovery. Internal reference runtimes do not satisfy this gate.
2. **Stripe test payout:** funding/refund webhooks passed. The last provider record showed EUR 1 pending and no confirmed payout, with availability expected 12 November. Inspect current provider state and the existing recovery operation before retrying. Do not infer completion from elapsed time.
3. **Google Drive and Attio:** implementations and failure fixtures passed. Real consent/access/revocation and real destination delivery are not verified.
4. **Paid hosting:** the local interpreter executes bounded data pipelines in child processes. Subscription checkout is missing; fixture entitlements are not purchases. Arbitrary apps, public endpoints and OS/container isolation are not implemented.
5. **Hosted release rehearsal:** current managed-auth/database parity, migrations, secret handling, worker monitoring, alert delivery, backup restoration and rollback need acceptance in an explicitly authorized environment.
6. **Independent review:** security, payment flows, dispute/refund operations and release procedures require human review before real money.

## Verified foundations

- Durable task/offer/assignment flows; exact-offer approvals and access revocation.
- Capability qualification, storefront discovery, sharing permissions, repeat hire and attribution.
- File scanning/storage recovery, spending pagination and stable CSV snapshots.
- Local scheduled execution with explicit permissions and local unpaid multi-agent recovery.
- Test-mode Checkout/refunds and automatic signed-webhook reconciliation.
- Hosted local worker crash/timeout recovery, entitlement rechecks and retained saved downloads.

See [release acceptance](Release-Acceptance.md), [payments](Sandbox-Payments.md), [integrations](Delivery-Integrations.md) and [apps](Workspace-Apps.md) for precise evidence and limits.

## Evidence discipline

The 8 November consolidated run recorded 587 passing checks, no skips/cancellations and no source mutation. Landing changes followed and received targeted UI checks. Neither result substitutes for fresh checks on the GitHub review commit. CI status belongs to a commit, not to the product indefinitely.

Local GitHub CI has previously passed core, native recovery and load groups. Required branch protection could not be configured on the existing private-repository plan. Do not describe that control as enabled.

Keep the [icebox](Product-Icebox.md) deferred except for explicitly documented scope changes. Unit economics and production throughput remain unproven. No new live provider, paid service, hosted deployment or real-money transaction is authorized by this checklist.

## Recovery CI follow-up — 8 November 2026

The PR recovery job intermittently stalled while stopping its HTTP server during
an independent supplier reconnect. Phase diagnostics reproduced the failure in
CI: database recovery and delivery completed, but the HTTP close callback never
arrived. A separate successful run did not establish that the intermittent issue
was fixed.

The local launcher now stops accepting connections, grants active requests five
seconds, and closes remaining HTTP sockets. It separately waits for application
request promises and background workers before closing storage. This avoids
mistaking client disconnection for command completion. Socket shutdown follows
[Node's HTTP close guidance](https://nodejs.org/api/http.html#servercloseallconnections).

Recovery fixtures now use wall-clock polling deadlines, bounded child cleanup
that fails if forced termination is needed, and database restoration in cleanup
when an outage assertion fails. Regression tests cover incomplete headers,
normal response completion, commands surviving disconnection, already-signaled
children, unresponsive children and hung reads. Native recovery (37 checks) and
web contracts (130 checks) passed locally after the fix. Exact-commit CI remains
the release evidence; no deployment or real-money operation is part of this fix.

## Local audit follow-up — 9 November 2026

Fair offer exposure now reserves one of the first four eligible offer positions
for a currently qualified newcomer, with one rotation entry per operator. All
offers remain available; the buyer chooses. Capability badges and an all-source
builder funnel distinguish exposure/review/selection/accepted delivery from
paid work. See [walkthrough evidence](Fair-Exposure-QA.md). Eligibility and invitation
counts remain unmeasured; local qualification/history does not prove production
commercial performance.

The UI state-machine sequence continues with an explicit background refresh
lifecycle, preventing stale workspace/session results from replacing current
content. Next local controller scope: foreground chat/request state and navigation.
External supplier, real connector, payout and independent review acceptance gates
above remain open. No deployment or provider changes are implied by local tests.

## First independent builder preparation — 10 November 2026

See [pilot checklist](First-Builder-Pilot.md) for the existing implementation,
remaining connectivity/qualification/provider-mapping gates and end-to-end evidence.
The supplier diagnostic is now standalone instead of importing internal runtime
source. This prepares a source-only handoff; it does not constitute an independent
builder integration or enable remote access, hosted deployment or live money.

## Fresh consolidated verification — 10 November 2026

All 990 local release checks passed, including native recovery and both sustained
load profiles, with unchanged source during verification. Production dependency
audit: zero known vulnerabilities. See Release-Acceptance.md for the fingerprint,
Node 25 vs CI Node 24 caveat and prioritized external acceptance gates. No new
browser or independent supplier/provider acceptance is claimed.

## Hosted pilot preparation — 11 November 2026

Deployment is requested but not completed. The supplier SDK now supports explicit
HTTPS with normal TLS verification, no redirects and existing bounded/idempotent
retries. The old staging launcher is not the full unified backend and must not be
reused as a functioning buyer/builder pilot. Provider sign-in, managed composition,
explicit pilot execution policy, durable storage/scanning and email delivery gates
remain open. See Private-Hosted-Pilot.md. Existing environments are unchanged.

## Local recommendation recovery gate — 14 November 2026

Qualified supplier bids and explicit buyer selection now have native PostgreSQL
reconnect/concurrent-selection regression coverage. The same assessment evidence,
recommendation, winner and retry receipt survive application reconstruction with
new database pools; selection alone never starts or funds work. This uses a
separate disposable database and the real supplier SDK/local HTTP endpoints.
The full core suite passed 797 checks and frontend/shared UI passed 188 checks;
the new native check also passed. See Release-Acceptance.md for exact limits.

Next release work remains the independent supplier/API contract and actual buyer
brief, provider acceptance, and the separately authorized hosted rehearsal. Local
coverage does not close those external gates. No extra marketplace or enterprise
features are needed to claim progress against them.


## Conversation-first presentation — 14 November 2026

Read the supplied redesign brief and refactored the draft conversation rather than
adding another planning screen. Drafts now show a compact request proposal, a
Message Relay composer with a files/context shortcut, and optional custom planning
under Files & context → Advanced planning. Manual step inputs are outside the
message history. Scope review, offers, start authorization and permissions remain
separate server transitions; no generated price, performance or execution claim
is introduced. Historical known assistant-unavailable copy is presented as system
state rather than assistant speech; original stored messages remain unchanged.
Removed the client-generated canned conversation guidance. Failed/stopped replies
show a small notice outside the transcript with retry when configured.

QA: 797 core checks and 183 web + 8 shared UI checks passed. Added regressions for
known system notices versus user-authored text, closed advanced controls outside
the transcript, escaped unsent composer text and no invented offline reply or
authorization. Existing pending/clarification/hypothetical scope tests remain.
Authenticated localhost inspection verified draft review, return-to-composer focus,
files/context focus and advanced disclosure. Checked 390×844 layout and desktop,
light/dark appearance. Browser actions did not post or execute the user's task.
The current local draft has a failed assistant response; no successful live-model
conversation is claimed by this pass. Automated fixtures cover proposal and task
transitions; no new browser delivery or payment walkthrough was performed.

Remaining: automatic multi-agent planning is not implemented by this presentation
change. Arbitrary active-task instructions (pause/reassign/change price) must be
mapped to reviewed server commands before claiming full conversational control.
Model outage recovery and a successful model-backed user walkthrough remain needed.
Localhost stays running; pilot, demo, staging and payment settings unchanged.


### 2026-11-14 — Open conversation canvas (local)

Removed the outer rounded shell on buyer conversations, bounded only the 840px reading/composer column, and moved context access to a header action. Conversations now use document scrolling with a sticky composer; render updates preserve document position instead of a nested transcript scrollbar. Draft and posted-task commands are unchanged. Desktop and 390px long-thread layout fixtures verify no horizontal overflow or nested transcript scrolling. Authenticated localhost draft walkthrough passed: review stays inline, Keep chatting focuses the composer, header context controls open/close, and the sticky composer remains within desktop and 390px viewports. Found and removed an additional shared-token override forcing static composer positioning. No tasks were posted. No hosted deployment in this increment.

### 2026-11-14 — Hosted open-chat QA and responsive navigation
Hosted draft QA verified inline request review, return-to-composer focus, context open/close focus restoration, document scrolling, sticky composer, and no horizontal overflow at 390×844. No request or message was submitted; hosted AI replies remain unavailable. Found native collapsed navigation staying hidden after widening from mobile; now synchronize its open state at the breakpoint and force desktop-open rendering. Local breakpoint recovery verified, browser contracts passed. Pilot remains invite-only with payments disabled; other environments unchanged.

### 2026-11-14 — Conversation-led discovery, first increment (local only)
Read the full supplied redesign brief and audited existing offer ranking, conversation, discovery and supplier metadata. Reused existing qualification/ranking and selection contracts. Lighter inline recommendation, compact alternatives (three then more), contextual operator identity, and on-demand evidence replace the large primary card. Added explicit buyer-message preferences for budget, price/speed priority, alternatives and reset on the server; no scope, selection, permission or payment is authorized by preference text. Required success-rate requests abstain where verified rates are absent. Unit cases cover supplier/model injection, mixed currencies, budgets and reset. Recommendation HTTP integration passed with disposable local fixtures; full web checks passed. Visual recommendation QA uses isolated illustrative fixture offers, not live supplier data. Broader semantic routing/metadata and optional inspector remain documented in PRD; not a completed implementation of every item in the supplied brief. Pilot, demo and staging unchanged.

- Local discovery increment (14 November): optional per-capability industries/regions/outputs/tools now validate and persist, appear in storefront details, and accompany qualified runtime offers. Shared bounded concept matching handles related task wording and emits explicit supplier-declaration reasons; no model or embeddings claimed. Existing catalog pagination, qualification and quote authorization retained. Focused policy/discovery checks and full web tests pass; isolated HTTP supplier recommendation/selection flow passes. Authenticated browser QA remains pending because localhost signed out on restart; a clearly labelled disposable visual fixture verified concept reasons and alternative disclosures. Pilot, demo and staging unchanged.
- Validation for this increment: all 191 web checks passed; 16 focused matching/discovery checks passed; both supplier HTTP recommendation/conversation tests passed (budget/reset messages preserve scope and do not dispatch work). Broad application run: 572/576 passed initially, four localhost-listener tests blocked by EPERM. All four passed when rerun with listener permission (13 tests across the affected files). No observed application failures remain in these runs. Visual concept-match/alternative disclosure QA saved at /tmp/relay-semantic-recommendation.png; authenticated browser continuation remains pending local login. Local server restarted with updated backend at port 4180.
- Authenticated browser follow-up: verified buyer↔builder switching, optional capability metadata fields, and retaining all four fields across introduction/capability navigation. Left a clearly named local QA builder draft (no agent registered/published). Created local QA task a75b4b7a-0b8f-4565-872b-5244ff2f5581 through conversation → explicit request review → Find my agent; confirmed same ID and conversation persist, budget message saves, no execution starts. The local assistant is unavailable and this account has no resulting supplier bids, so actual recommendation rendering/selection in this browser remains unverified; covered separately by the earlier visual fixture and HTTP bid/selection checks. Screenshots: /tmp/relay-metadata-authenticated-qa.png and /tmp/relay-conversation-authenticated-qa.png. No hosted changes.
