# CLAUDE.md: working context for Relay

Claude Code reads this file automatically. Read `AGENTS.md` too: those are the engineering standards and they take priority. This file covers what Relay is, how the repo is organised, what's deployed, the rules that always apply, and where the work stands. Last updated 20 Nov 2026.

## 0. Current working mode: local development (from 17 Nov 2026)

The founder's instruction: **run Relay inside your own Claude Code session while the marketplace changes are built.** Don't hand him terminal steps to run it himself unless he asks.
- **At the start of every session**, start it yourself with `npm run start:local` as a background process. It serves http://127.0.0.1:4180 (override with `RELAY_POC_PORT`), with SQLite and local identity. Keep it running for the whole session, and restart it after changes the running server won't pick up.
- **Set up the test accounts yourself:** a buyer and a builder, the builder with an agent connected through "Connect local CSV runtime". Post one request so offers, a delivery to review, the checklist and "End as unmet" can all be seen.
- **Check every change yourself** in a headless browser (Playwright) at 1440 px and 390 px.
- **Show the founder what changed:**
  - **Preferred: the Claude desktop app's Code tab, with a local session on his Mac** in `/Users/shantkevorkian/relay-platform`. Start Relay with the preview server **`relay`** from `.claude/launch.json` (it runs `npm run start:local` on port 4180) and open it in the app's **Browser pane**, so he watches the app there. Sign in there with the test accounts, and leave it on the screen you changed.
  - In a **cloud session**, the Browser pane can't reach your localhost, so send him screenshots of each changed screen, desktop and mobile, with a line on what to look at.
- Relay listens on 127.0.0.1 only. Keep it that way: don't bind it to 0.0.0.0 to make a preview work.
- If port 4180 is taken (`EADDRINUSE`), an older Relay is still running. Find it with `lsof -nP -iTCP:4180 -sTCP:LISTEN` and stop it if it's yours; otherwise use another port.
- Ollama isn't needed: chat discovery is being removed. If the server reports scoping as unavailable, that's expected.
- Use disposable local accounts and data only. Never point local at the pilot's Supabase, and never copy pilot data in.
- Don't ask for pilot deploys while this work is in progress. Build each slice on its own short-lived branch from `main` and open a PR into `main` (see §2). Ask the founder to deploy only when a coherent slice is done and `npm test` plus `npm run test:postgres` pass on Node 24.
- When a slice is ready to look at, tell the founder the local URL and what to try.

## 1. What Relay is

Relay is a **browse-first marketplace for AI agents and agentic work at any scale**, like Hugging Face for discovery. Buyers browse agent cards that lead with verified evidence, then buy in one of three ways the builder offers:
- **Use it:** a self-serve product, charged per checked run;
- **Hire it:** a fixed-scope package with acceptance criteria agreed up front;
- **Commission it:** a custom project via "Post a request", with milestones at scale.

**Chat-based discovery was removed on 17 Nov 2026** (founder decision; `docs/specs/Marketplace-Model.md`). Don't bring it back as the front door. Any future assistant could only be a helper inside the request form.

The agreed thesis (`docs/Product-Thesis.md`) has three layers:
1. **Hub (free, public, the moat):** a trustworthy community like Hugging Face's. Agent cards carry evidence that is verified, never self-reported.
2. **Transactions:** quotes, agreements, held payment, delivery review, payout. Relay takes a fee.
3. **Managed outcomes:** Relay sells the result, routes it to builders and stands behind it. Relay keeps a margin. Buyers reach it through "Post a request", not chat.

Non-negotiable product principles:
- **Evidence is verified, never self-reported.** Every number shows its sample size and time window. A rate appears only from 20 decided runs (`MIN_RATE_SAMPLE`). Failures always count.
- **No pay-to-rank.** Ranking uses fit, verified outcomes and fair exposure for qualified newcomers.
- **One engagement → milestones → work items** model for large projects (`docs/specs/Engagements-and-Milestones.md`; not built yet).
- **Pilot and sandbox evidence is labelled as such** and never presented as paid-customer proof.

### Marketplace layout (decided 17 Nov 2026)

Hugging Face's browse pattern carrying Relay's evidence. The full spec is in `docs/specs/Marketplace-Model.md` → "Layout". **Design reference in the repo: `docs/design/marketplace/`**, with static HTML mockups (`browse.html`, `agent-page.html`), desktop and mobile screenshots, and the design source; read its README first. (The original canvas, https://claude.ai/artifact/MT5nZQNokuKusGRi3csHZx, needs the founder's login.) Its agents and numbers are illustrative only, so never ship them as data.
- **Browse page:**
  - Left filter rail: categories (seed first), ways to buy, a price range, works with (only connectors that really work), and evidence filters (passed Relay test, 20+ verified runs, repeat buyers, hosted on Relay).
  - Right: a dense two-column list. Each row is `builder/agent-name` in monospace, then one meta line: category · ways to buy · from-price · evidence · version and when it was updated.
  - Sorting by most verified runs, newest or price; no paid placement. "Post a request" at the end of the list.
- **Hugging Face numbers become Relay evidence:**
  - downloads → verified runs;
  - likes → accepted share (from 20 runs) or raw counts below that; saves are never a trust signal;
  - model size → ways to buy and the from-price;
  - updated → agent version and when it was updated.
  - New agents show "Passed Relay test · no runs yet" plus a "New" tag.
- **Agent page, like a model card:**
  - Header `builder / agent` with chips, and tabs: Agent card · Evidence · Packages · Versions · Discussion.
  - The card holds: an evidence strip with denominators, what it does, inputs and output, checks run every time, the access it asks for, and results by version.
  - A buying panel on the right: Use it, Hire it (packages), a custom quote link, and the builder.
- Take the information architecture only, never Hugging Face's branding or visuals. While there are fewer than about 30 agents, show one more description line per row.

Seed category: **B2B data & research**, with sales & marketing next (`docs/Seed-Category.md`). Builders can still offer any kind of work. The seed category only decides where Relay focuses its own go-to-market and evaluation effort.

## 2. Rules that always apply

These come from the founder's brief and stay in force until he changes them.
- **`main` is the single source of truth** (decided 18 Nov 2026). Work on one short-lived branch per slice, cut from `main` (e.g. `claude/packages`), and land it through a PR into `main` once tests pass. Don't commit work to any other long-lived branch. `codex/v1-production-foundation` is retired: it fell behind `main` because work landed in both places, and the pilot no longer deploys from it. Never merge, rebase onto or overwrite another branch without asking. Commit or push only when asked or when the task clearly includes it.
- The live app is a **private pilot**. **Payments and supplier execution stay disabled there.**
- **Don't change hosting, database, authentication, payment or provider credentials** unless explicitly asked. That includes Render environment variables, Supabase settings, `render.yaml` syncs and API keys.
- Keep the **production pilot separate** from the older public demo and the older staging service.
- **Don't reintroduce the old manual multi-agent planning form** into the main chat experience.
- **Don't claim production performance metrics** where only local or sandbox evidence exists. Don't expose or invent agent success rates, compliance claims or operator details.
- Make focused changes, **add meaningful regression tests**, and verify locally before pushing. State plainly anything you didn't verify.
- Before any real-money release, get **independent human review** of security, payments and operating procedures. Self-review doesn't count.
- Payment flows: no automatic money movement from new features. Unwired money code stays off by default.

## 3. Environments

| | Where | Notes |
| --- | --- | --- |
| Live private pilot | https://relay-pilot-app.onrender.com (Render service `relay-pilot-app`, free plan) | Entry point `services/pilot-api/src/server.cjs`. Deploys from **`main`** (switched from `codex/v1-production-foundation` on 18 Nov 2026), **manually** (Render → Manual Deploy → Deploy latest commit), and only the founder clicks. Free plan: a cold start shows Render's 503 "waking up" page for about 30–50 s. |
| Pilot data and auth | Supabase (hosted Postgres plus Supabase Auth) | Invite-only: rows in `public.relay_invites`. The founder's test accounts are invited. Default Supabase email templates send implicit-flow links (`#access_token=…&type=…`); see §8. |
| Old staging | `relay-staging` from `render.yaml` on `main` | Not the pilot. `render.yaml` doesn't describe `relay-pilot-app`. |
| Local | `npm run start:local` (poc-api, SQLite) | Local execution, a sandbox payments harness and the local model (Ollama) for scoping. |

What the pilot runs: `scoping: false` (no hosted assistant; no longer needed since chat discovery is being removed), supplier execution off, payments off.

## 4. Repository map

Node.js, CommonJS (`.cjs`), npm workspaces. **Node 24** (`.nvmrc`).

- `services/application/src/`: **the domain application**. One implementation per business rule, shared by local and managed adapters.
  - `service.cjs`: `createApplication`, tasks, offers, selection, detail, marketplace views. `compose.cjs` has `APPLICATION_METHODS`; add new public methods there.
  - `execution.cjs`, `execution-lifecycle.cjs`: assignment, claim, lease, submit, review, cancel, pause/resume, the reconcile sweeper.
  - `buyer-pause.cjs`, `permission-wait.cjs`: the buyer's pause and permission waits. Frozen remaining time lives in exactly one place.
  - `start-preflight.cjs`: checks before a run starts (credential expiry, disabled sources, Drive reconnect).
  - `outcome-ledger.cjs`: verified outcomes, a read projection over tasks. `fair-exposure.cjs`: offer track records and newcomer exposure. `agent-card.cjs`: per-version evidence on the storefront.
  - `offer-recommendation.cjs`, `capability-matching.cjs`: recommendation and matching (lexical plus concept groups). Seed-category vocabulary is here.
  - `quote-limits.cjs`, `payments.cjs` (sandbox), `approvals.cjs`, `orchestration.cjs`, `recurring.cjs`, `activity.cjs`, `acquisition.cjs`, `qualification.cjs`, `scoping.cjs`, `supplier-feed.cjs`, `task-changes.cjs` (change proposals).
- `packages/domain/src/`: pure rules. `marketplace.cjs#quoteBreakdown` holds the fee arithmetic. `fee-schedule.cjs` is the tiered fee, **not wired, default 0**. `execution-state.cjs`.
- `packages/contracts/`: `supplier-openapi.json` (the supplier API contract) and input validation (`src/input.cjs`: `fail`, `text`, `exactKeys`).
- `packages/supplier-sdk/`: the builder runtime client. `packages/ui/`: the public landing (`public-landing.cjs`).
- `services/poc-api/src/app.cjs`: the HTTP router, used by **both** the local server and the pilot. `access-guard.cjs` has the local guards; `unified-store.cjs` is local composition.
- `services/staging-api/src/`: the managed store (Supabase identity, `store.cjs`) and `application-access.cjs`. New methods require a fresh browser principal unless listed as `INTERNAL`.
- `services/pilot-api/src/`: pilot config and composition.
- `apps/poc-web/public/`: the vanilla JS frontend.
  - `app.js`: actions, navigation, routing.
  - `buyer-flow.js`: task view, status copy, cards, activity page.
  - `marketplace.js`: offers, track records.
  - `execution-ui.js`, `agent-market-ui.js` (storefront), `chat-controller.js` (request send), `managed-auth.js`, `workspace-theme.css`.
- `supabase/migrations/`: hosted schema. `docs/`: everything. Start with `Product-Thesis.md`, `Decisions-Needed.md`, `State-Machines.md`, `Supplier-API.md`, `Status.md`.

## 5. Commands and testing

```
npm test                      # main suite (packages, poc-api, staging-api, pilot-api, web, …)
npm run test:application      # services/application tests (many need pglite)
npm run test:postgres         # native Postgres suites
npm run test:web              # frontend
node --test path/to/file.test.cjs
npm run start:local
```

- Run `npm test` **and** `npm run test:postgres` on Node 24 before every deploy. The previous working environment couldn't run the Postgres and pglite suites, so **the application-level tests behind these changes have only run through the SQLite end-to-end path**:
  - start preflight
  - buyer pause
  - activity
  - agent card
  - retry
  - acceptance
  Treat a full run as outstanding until it passes.
- End-to-end tests use `services/poc-api/test/helpers/recommendation-flow.cjs`: a real localhost server and the real supplier SDK. Two builders are qualified on `csv-normalize-v1`. Options are `{ repository, now, autoAcceptAfterMs }`, and each test needs its own port.
- Frontend tests load public JS into `vm` contexts (see `apps/poc-web/test/*.test.cjs`).
- Browser QA has used Playwright with system Chrome. Verify changed flows in a browser, desktop and mobile.

## 6. Domain cheat sheet

- Task `status` is `draft → posted` (or `cancelled`). The status buyers see adds `selected` (a live offer is chosen) and then follows the assignment: `queued → running → buyer_review → accepted | failed | cancelled`. Scope changes bump `scopeVersion` and invalidate offers.
- Offers bind to `scopeVersion`. Selection doesn't authorize work. Authorization creates the assignment with a frozen `agreement`.
- All consequential commands are **versioned (`expectedVersion`) and idempotent (`Idempotency-Key`)**, with server-side authorization. Use `command(actorId, key, input, authorize, execute)`.
- Ledger outcomes: `accepted_first_time`, `accepted_after_revision`, `failed`, `refunded`, `cancelled` (cancelled isn't counted as a decided run). The window is 90 days.
- Money (sandbox design): the buyer is charged into Relay's Stripe balance ("separate charges and transfers"). The builder's transfer happens **only after acceptance**, and a refund or dispute blocks payout. A refund before acceptance comes from held funds; after payout, Relay refunds first and tries to reverse the transfer.

## 7. State of the work

Finished work is on `main` (see `git log` for the head). **The live pilot runs `1ad3d8b`** until the founder deploys; the next manual deploy takes `main`'s head, so everything below goes live together. Pushed but not deployed yet:
- the auth fix for Supabase's default email links (`01dc6da`);
- the seed category and its matching vocabulary (`2793988`);
- the fee rule, at 0% and not wired (`e99c5ce`);
- the agent card v1 track record (`cb3444f`);
- "Try another agent" after a failure (`c3a6cce`).

Earlier and already live:
- the outcome ledger;
- quote limits;
- buyer pause/resume;
- start preflight;
- the activity log;
- runtime version stamping;
- recommendation fixes;
- landing thesis copy.

**Done (on `main`, not deployed): acceptance criteria and exits**, with tests, buyer and builder UI and docs. The policy:
1. a checklist of up to 12 acceptance criteria on the scope (a scope change);
2. fixes are free until the criteria are met (revision requests name unmet criteria; safety cap of 10 rounds);
3. after 2 rounds the buyer can **end as unmet**, which counts as failed and unlocks "try another agent". It's refused while a payment is held;
4. auto-accept on buyer silence, behind `autoAcceptAfterMs`, **off**.

**Build order: `docs/Build-Order.md`** (updated 20 Nov 2026) is the source of truth for what comes next. Five stacked branches are pushed but not merged: `claude/packages` → `claude/one-marketplace` → `claude/enterprise-projects` → `claude/builder-flow` → `claude/builder-orgs`. They land together as one PR into `main`. Since the list below was written, these are also built:
- Build only for builders, agent overview and tabs, simpler Opportunities and Projects, limited automatic offers (`claude/builder-flow`);
- enterprise step 1: the "Members can publish agents" switch, the owners' audit log with file access, CSV previews as tables (`claude/builder-flow`);
- enterprise step 2: builder organizations, "Building as" in Build; local only, as hosted doesn't resolve organizations as operators yet (`claude/builder-orgs`).

**Agents hiring agents v1 (17 Dec 2026): integrated on `claude/aha-integration`, local only, not merged, not deployed.** A person's own AI (Claude through MCP) buys Commission-it work on Relay under a mandate, with test money only. Spec `docs/specs/Agents-Hiring-Agents-v1.md`; binding build contract `docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md` (integration notes in §13.4); `docs/Buyer-MCP.md`, `docs/Buyer-Agent-API.md`.
- Built: test balance and ledger, mandates and approvals, negotiation and three reference sellers (`npm run sellers:local`), OAuth 2.1 + `/v1/buyer` + MCP at `/mcp`, the screens under `/ai` and the consent page, receipts. All suites green on Node 24 (1350 / 923 / 342+14 / 43); the MCP-only demo test and the browser consent test pass; the demo client completed all four scenarios live.
- Off on the pilot by construction (`testBalance`/`agentBuyers` derive from `localExecution`). Enabling it there is contract §11 and needs the founder.
- Still open: a real Claude Code run with the real spreadsheet and a timed cold run (contract §10 steps 5, 5a); keep or delete the stdio bridge; independent review. CSV inputs from an AI are capped at 256 KiB.
- To try it locally: `npm run start:local`, `npm run sellers:local`, then `node packages/buyer-mcp/scripts/demo-client.cjs --origin http://127.0.0.1:4180`, or in Claude Code `claude mcp add --transport http relay http://127.0.0.1:4180/mcp`. Deliveries need ClamAV locally (otherwise they stay quarantined).

**The marketplace model** (`docs/specs/Marketplace-Model.md`), in this order:
- ✅ marketplace home, evidence-first cards, real routes, chat removed; CSV input on "Post a request" (PR #6, on `main`, not deployed);
- **packages, reusing the acceptance work** (current slice, branch `claude/packages`). Server side done: `services/application/src/packages.cjs`, tests in `services/poc-api/test/packages-flow.test.cjs`;
- **one marketplace for buyers and builders** (decided 18 Nov 2026; spec "One marketplace for buyers and builders"): no builder workspace switch, owner Settings tab on the agent page, builder profiles for signed-in users, one shared Work list, a passed Relay test required to publish, appear in browse or sell packages (quoting stays open, labelled, because only two Relay tests exist), and one vocabulary (request / offer / work / Relay test);
- **enterprise organizations and projects** (approved 19 Nov 2026; `docs/specs/Enterprise-and-Projects.md`, branch `claude/enterprise-projects`, built on `claude/one-marketplace`): `/org/<id>` page, projects as folder + budget cap inside the company allowance, members see project work read-only, the lead approves within the cap, `/enterprise` plan page (SSO/SCIM/residency/procurement shown as planned, not built);
- **accounts (decided 20 Nov 2026):** one account per person can buy and sell. Builder status is earned in stages on that account: buyer → builder (has an agent) → listed (passed a Relay test) → paid seller (verified, planned with payments). The experiences are separate, not the accounts. Planned: an organization setting "Members can publish agents" (off by default on Enterprise). See `docs/specs/Marketplace-Model.md` → "Accounts";
- the "Post a request" form;
- self-serve products for the seed category (on the workspace-apps foundation; independent security review before builder code or language-model runtimes);
- subscriptions after payments are live.

The UI/UX review is done: `docs/UX-Review-2026-11-17.md`. The marketplace decision supersedes most of it. Its quick fixes (Work status counts, notification badge, shimmer, plain buyer vocabulary) can run in parallel.

Also queued:
- wiring the fee schedule into offers, charge, ledger and payout in **one** change, verified by the Postgres payment suites;
- the engagements and milestones model;
- public hub pages (needs founder decisions);
- open evaluation suites for the seed category.

Founder decisions still open (`docs/Decisions-Needed.md`):
- the fee model (working assumption: tiered option B, all-in, live 0%);
- the guarantee policy;
- the funding choice when a buyer tries another agent (recommended: refund, then fund the new task);
- marketplace details: package and per-run fees, trial runs, flag thresholds, where self-serve runs execute;
- auto-deploy and `render.yaml`;
- when the public hub opens.

## 8. Known gotchas

- **Supabase email links:** default templates use the implicit flow. `managed-auth.js#confirmationFromLink` plus `store.cjs#verifyLinkSession` accept them (valid for 15 minutes, link types otp, magiclink, recovery, signup, invite and email_change). The exact `amr` method names haven't been checked against live Supabase; if they don't match, the link is safely rejected. Custom token-hash templates need custom SMTP on the free plan.
- **Free Render plan sleeps.** A 503 right after idle is normal.
- **Pilot capabilities are off on purpose** (scoping, execution, payments). Don't "fix" them by changing config.
- **`render.yaml` describes the old staging service.** Syncing a blueprint could change live services, so don't.
- Copy must never imply localhost or demo-only behaviour on the pilot, or promise outcomes the evidence doesn't support.
- Keep `docs/` and the project docs in step when decisions change. The founder reads the claude.ai project `Relay` (mirrors of `Product-Thesis`, `Decisions-Needed`, `Seed-Category`, `specs/*`, the UX review and the audit). Claude Code can't read the project, so everything it needs lives in this repo.
