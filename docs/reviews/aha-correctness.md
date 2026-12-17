# Agents hiring agents v1: adversarial correctness review

Reviewed 17 Dec 2026 against `origin/claude/aha-integration` at `b362238` (`git diff origin/main...HEAD`). The review is scheduled and runs on its own; it is not an independent human review (AGENTS.md).
Specs: `docs/specs/Agents-Hiring-Agents-v1.md` and `docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md`, including §13.4.
No application code was changed. Each finding marked **confirmed** was reproduced with a throwaway test on SQLite **and** PGlite (Node 24), and that test was then deleted.

## Findings

| id | severity | file:line | what's wrong | failing scenario | recommended fix |
| --- | --- | --- | --- | --- | --- |
| C1 | **blocker** (confirmed) | `services/application/src/mandates.cjs:191` (`lockAndConsume`); `packages/domain/src/mandate.cjs:194` (`approvalStatus`) | When a hire is outside the mandate, the locked check accepts **any** approved approval whose fingerprint matches. It never checks that the reasons the approval was granted for still cover the hire's current reasons. An approval given only for `PER_HIRE_CAP` is later used when the hire also breaks `MANDATE_REMAINING`. That overspends the total budget, which spec Goal 2 says must never happen ("Mandate breaches: 0"). | Mandate total $50, cap $25. The AI asks for a $40 hire, which needs approval for `PER_HIRE_CAP` only. The principal approves; the approvals screen shows $50 remaining at that moment. The AI then makes two in-mandate $25 hires, so $0 is left. The AI calls `accept_offer` on the $40 offer again: **hired**, with $90 held or settled under a $50 mandate. Reproduced on both adapters. | In `lockAndConsume` and `checkHire`, require `verdict.reasons ⊆ approval.reasons`. Also store the `remainingMinor` the principal saw and require the current remaining amount to be at least that, or refuse with `APPROVAL_REQUIRED`. When the reasons grow, `requestApproval` then asks the principal again. Add a regression test for exactly this sequence. |
| C2 | **major** (confirmed) | `packages/domain/src/mandate.cjs:185` (`evaluateReview`, cancel rule); `services/application/src/execution-lifecycle.cjs:49` | Rule E4, "an AI cannot take the delivery and then cancel to get its hold back", only checks for a **ready** submission. After the AI requests a revision, the assignment is `queued` and the submission is `revision_requested`, so the AI may cancel. The hold is then released, and `download` still serves the earlier submission's files. | With `revisionsWithoutAsking: true`: the seller delivers, the AI downloads the delivery (`get_delivery` inlines it), calls `request_revision`, then `cancel_job`. The hold is `released` with reason `cancelled`, and the AI still downloads `clean.csv`. The seller is unpaid for delivered work. Reproduced on both adapters. | Make the AI cancel rule "no AI cancel once any submission exists on this assignment" (`task.submissions.some(s => s.assignmentId === job.id)`, or any submission at all for v1), returning `PRINCIPAL_MUST_DECIDE`. Optionally also refuse AI downloads of submissions from a cancelled assignment. |
| C3 | **major** (confirmed) | `services/application/src/negotiation.cjs:142–163` (`counterOffer` doesn't check `live()`); `negotiation.cjs:80` ("closed is final") | `counterOffer` accepts a counter on an offer that is not the selected one, but `syncIndex` closes that offer's `negotiation-index` row (because `live()` requires no other selection), and a closed row never reopens. The counter sits in `awaiting_seller`. The seller's `negotiations()` feed never shows it, `accept_offer` on that offer returns `NEGOTIATION_OPEN` until it expires, and every later counter on that offer is invisible to the seller for good. | A request has offers A ($40) and B ($30), cap $25. `accept_offer(A)` returns `needs_approval` and commits `selectedOfferId = A`. The AI then counters B at $24. B's index row is `closed`, B's negotiation is `awaiting_seller`, and the seller's feed has 0 rows. Reproduced on both adapters. This is the demo's natural path: ask for approval on one offer, haggle on another. | Pick one rule. (a) In `counterOffer`, refuse with `NOT_YOUR_TURN`/`OFFER_UNAVAILABLE` unless `live(task, offer)`. Or (b) better for the demo: drop the selection condition from `live()` for the index (a selection without a hire doesn't end other negotiations), and let a row reopen while the offer is live and on the current scope. Add a test: counter on B while A is selected and awaiting approval, and the seller sees it. |
| C4 | **major** (confirmed by reading; no test needed) | `services/poc-api/src/buyer-api.cjs:190–193`; `services/application/src/marketplace-browse.cjs:60–110` | `search_agents`' `maxPriceMinor` and `maxDeliveryMinutes` filters silently do nothing. Browse rows have no `typicalPriceMinor`, `evidence.typicalPriceMinor` or `typicalDeliveryMinutes`, so `price` and `delivery` are always `null` and every row passes. Every result also returns `typicalPriceMinor: null`. Spec P0-5 requires filtering by price range and delivery time, and returning the typical price. | An AI calls `search_agents({ maxPriceMinor: 1000 })` and gets the $30 and $40 reference sellers. It may then spend quote and counter rounds, and rate-limit budget, on agents it ruled out. | Either compute a typical price and delivery from the agent's real (non-test-money) accepted agreements, with sample size and window as the evidence rule requires, and filter on them; or refuse the two parameters with `INVALID_FIELDS` until they work, and record the gap in contract §13. Don't accept a filter that is ignored. |
| C5 | minor (confirmed by reading) | `services/poc-api/src/buyer-projection.cjs:190–208` (`approvalFrom`, `jobNext`); `services/poc-api/src/buyer-api.cjs:259–266` | `get_job` and the D11 state hash work out the approval's status from **timeline events** alone. Going stale or expiring writes no event, so a stale or expired approval reads `pending` or `approved` for good. `get_job` keeps saying "Wait for your person…; poll get_job" (30 s). The person can't decide it (`STALE_APPROVAL`/`APPROVAL_EXPIRED`), and `accept_offer` with the same `request_key` keeps replaying the stored `needs_approval`, the loop D11 was revised to prevent. | An approval is pending on offer A; the AI counters and the seller counters back, so the fingerprint changes and the approval is stale. Or 24 h pass with no decision. `get_job` still says pending and waiting. Recovery needs the AI to guess that it should call `accept_offer` again with a new key. | Have `receipt` (or `get_job`) return each approval's **current** status from `rules.approvalStatus(approval, currentFingerprint, now)`, and use that in `jobNext` and in the D11 hash. For stale or expired, say "the offer changed or the request lapsed; call accept_offer again to ask your person". |
| C6 | minor | `packages/domain/src/negotiation.cjs:118` (`applyBuyerCounter`), `:175` (`applySellerResponse`) | D4 says that while an approval is pending or approved, the offer's expiry is extended to the approval's 24 h. A buyer counter (allowed in `open` while an approval is pending or approved) resets `expiresAt` to now + 10 min, and a seller **decline** (price unchanged, so the approval stays valid) does too. An **approved** approval whose fingerprint still matches then dies with the offer 10 minutes later. | The principal approves $40. The AI tries a counter at $35, and the seller declines. The approval is still `approved` and matches, but the offer expires in 10 min. If the AI accepts later, it gets `OFFER_EXPIRED` and has to start again. | When changing `expiresAt` in negotiation, keep `max(new, live approval.expiresAt)` while a pending or approved approval matches the current fingerprint. Or refuse counters while an approval for that offer is pending or approved. |
| C7 | minor | `services/application/src/mandates.cjs:186` | If the hire has come back within the mandate (for example, the principal raised the cap) by the time `lockAndConsume` runs, the approved approval is not marked `used`. It stays `approved` in `/ai/approvals` after the hire, and the hold's `approvalId` is null. This breaks §2.5 "consumed (`used`) by exactly one hold" in the bookkeeping sense, and the receipt loses the link. | Approve a $40 hire, raise the cap to $50, then accept. The hold is placed, and the approval still shows "approved", actionable-looking, forever. | When `approvalId` is passed, mark it `used` even when the verdict is now allowed, and record it on the hold. |
| C8 | minor | `services/application/src/mandates.cjs:146,181` | The mandate applies only to AI actors (`mandateApplies` needs `actor.agent`), but a principal's own web hire of an AI-stamped task (`/api/tasks/:id/hire` or `authorizeLocal('test-balance')`) still files the hold under the mandate (`tenantId = mandateId`). So it counts toward the mandate's usage without the mandate lock or check, and can push usage past `totalMinor` (shown clamped as $0 remaining). That is consistent with §3.2 "the mandate does not apply" to the principal, but the receipt and `/ai` then show "spend under this mandate" above its total. | The principal hires a $60 offer in person on a task their AI posted under a $50 mandate. `/ai` shows the mandate at $0 remaining with $60 used. | File principal-made holds under `principal:<uid>` even on AI tasks, or show them separately as "hired by you". Either way, write the choice into §13. |
| C9 | minor | `services/application/src/mandates.cjs:524` (`ledgerFor`) | The receipt's ledger section reads at most 1,000 of the principal's `ledger-entry` rows by `owner_id`, in id order (`<txId>:<n>`, where txIds start `grant:`, `hold:`, `release:`, `settle:`), then filters. Once a principal has about 1,000 entries (about 330 hires), later receipts can silently miss their hold, release or settle lines. | A long rehearsal account. Its receipts start showing a hold with no settle line. | Read the hold's own transactions directly: `tenant_id` = `hold:<id>`, `settle:<id>`, `release:<id>`. The txIds are deterministic. |

## What I checked and found sound

**Money and the ledger (`test-balance.cjs`, `packages/domain/src/ledger.cjs`)**
- A hold is placed exactly once per assignment: `placeHold` refuses when `assignment.holdId` is set, and is reached only from `authorizeWithin` under the task row lock. A retry with the same key replays; a different key gets `TASK_ASSIGNED`/`VERSION_CONFLICT`.
- The signup grant is written once, under `balance:<uid>` with the deterministic `grant:signup:<uid>` tx id.
- Settle happens only on `accepted`. Release happens on `cancelled`/`failed`. Both run from `saveTask`, so every terminal path is covered:
  - accept-delivery;
  - cancelExecution;
  - supplier `fail`;
  - the claim-path failures (`SUPPLIER_UNAVAILABLE`, `RETRY_EXHAUSTED`);
  - the reconcile sweeper (`EXECUTION_TIMEOUT`, `SUPPLIER_UNAVAILABLE`, `RETRY_EXHAUSTED`);
  - `endUnmet` (reason `ended_unmet`; `checkEnd` allows it because `refunds.plan` returns null for `test-balance`).
- No path moves a `test-balance` assignment from failed or cancelled back to live: `retryExecution` is `local-unpaid` only, and a change proposal is refused by `assertUnfunded` while the hold is held. So a released hold can never meet a later acceptance.
- Buyer silence never settles test money: the auto-accept sweeper skips `test-balance`.
- `task.status = cancelled` with a live assignment is impossible (`mutateTask('cancel')` refuses `TASK_ASSIGNED`), so a hold can't be orphaned that way.
- Postings: every transaction sums to zero, settle splits exactly into payout plus fee, and entries are write-once. `reconcile` checks per-transaction and global zero sums, cached totals, overdraft and hold sums. The 50-random-operation reconciliation test passes on both adapters.
- `availableMinor ≥ 0` is checked under the balance lock in `placeHold`. An approval never overrides the balance (E3).

**Mandate locking (D6, §7)**
- `lockAndConsume` takes the mandate row lock (`FOR UPDATE`) before computing usage.
- Postgres write transactions are `READ COMMITTED` (`repository.cjs:265`), so the usage `page` after the lock sees the other transaction's committed hold. SQLite serializes transactions.
- Lock order task → agent → mandate → balance holds in `acceptOffer`/`placeHold`. `decideMandateApproval` takes the advisory `mandate:<id>` lock, then task, then mandate; nothing takes the mandate row before the advisory lock, so there's no cycle.
- `checkHire` is read-only, and detail with a pending approval works in the `REPEATABLE READ READ ONLY` transaction (native test).

**Approvals (D4, §2.5, E5)**
- Only a non-AI principal can decide.
- Stale and expired approvals are refused.
- Approve doesn't revive a paused, revoked or expired mandate.
- Decline removes the expiry extension.
- `APPROVAL_DECLINED` on the same fingerprint.
- The fingerprint covers only economic terms, so bookkeeping writes don't make an approval stale.
- The 24 h extension keeps the offer selectable (`selectWithin` reads the extended `expiresAt`).

The exceptions are C1, C6 and C7.

**Negotiation (§6)**
- At most 3 counters per side; accept and decline don't count.
- Turn-taking (`open`/`awaiting_buyer` for the buyer, `awaiting_seller` plus the round number for the seller), `STALE_ROUND`, and the expiry derived on read.
- `DELIVERY_TOO_SHORT` on both sides.
- Buyer counters must be strictly lower than the current price. Seller counters must lie between the buyer's counter and the current price.
- The floor, minimum payout and maximum discount are re-checked on every seller response, including auto-accept.
- Every amount change is repriced through `pricing.priced`.
- `NEGOTIATION_OPEN` on accept while the seller is answering.
- `negotiable()` excludes packages, milestones, engagements, orchestration and schedules.
- `stripSellerOnly` keeps floor and auto-accept keys out of buyer views. Seller rules survive `configure`.

The exceptions are C3 and C6.

**Idempotency (D11)**
- Keys are namespaced `ai_<conn12>_<tool>_`.
- With no `request_key`, each call gets a fresh random key. An explicit `request_key` requires `expectedVersion`, so retries replay.
- `accept_offer` mixes in the fingerprint and approval state.
- `request_quotes` uses derived `-c/-i/-p` sub-keys, so a partial failure resumes cleanly.
- Seller responses use the actor `agent:<id>`.

The exception is C5's stale or expired case.

**AI scope and permissions (D13, E1, E4, E8)**
- `agentScope` turns every task lookup outside the AI's mandate and connection into a 404.
- The AI never takes the supplier download path.
- `checkAction` runs on create, input, mutate, counter, accept and review.
- `assertAiAction` allows only post, and cancel before hire.
- Review rules read the mandate named on the task.
- The AI gets at most one revision. `acceptBy: 'principal'` is enforced. Revoking mid-job blocks the AI and leaves the principal able to accept or cancel, settling or releasing the hold.

**Evidence (§9)**
- `taskOutcome` returns null for test-money runs unless they are asked for, so cards, browse, repeat buyers and rates exclude them.
- `summarizeOutcomes` counts `testMoneyRuns` separately and labels them.
- `fair-exposure#acceptedFor` skips `test-balance`.

The builder-private funnels (`fair-exposure#funnel`, `acquisition.cjs`) still count test-money deliveries. They are labelled "local unpaid and sandbox work included" and are not shown to buyers, so I'm noting them here rather than raising a finding.

**Regressions to existing human flows**
- Human offers keep 24 h (D8).
- `visibleTo` and the field filter apply to AI requests only.
- Every existing `paymentStatus` site still returns `not_applicable_local_unpaid` for `local-unpaid`.
- `selectWithin` keeps the old `select` checks in the same order, plus `assertSelectable`, which only fires for AI offers.
- `assertUnfunded`'s new branch only fires on a held `test-balance` hold.

## Test runs (Node 24, this machine)

- `services/application/test/{test-balance,mandates,negotiation,agent-buying-hooks}.test.cjs`: **72/72 pass** (SQLite and PGlite).
- `npm test`: **1350/1350 pass**.
- Native Postgres (`npm run test:postgres`, on a local cluster set up with `db:local:setup` and run as the `postgres` OS user, because initdb refuses root): **41/43 pass**.
  - All agents-hiring-agents native tests pass: the two mandate races, the read-only `checkHire` detail test and both balance races.
  - The 2 failures are older outage tests that this diff doesn't touch: "migration safety, separate connections, restart and paired backup recovery" and "native HTTP buyer/worker delivery survives app and database outages" (`Expected HTTP state was not reached within 20000ms`, `ECONNREFUSED`). Both stop and restart the cluster or the app, so this unusual setup is the likely cause. I didn't trace them to a root cause, so treat a clean native run on a normal developer machine as still outstanding before the PR (CLAUDE.md §5).
- Throwaway tests for C1–C3: written, run on both adapters, all three behaviours reproduced, then deleted. The repo is unchanged apart from this file.

## Not verified

- A real Claude Code or MCP-host run, and the hosted pilot (out of scope; contract §13.4 already lists them as outstanding).
- The OAuth, token and rate-limit paths were only skimmed for correctness. A security review is a separate job.
- The frontend (`agent-buying-ui.js`) was not exercised in a browser.

## Fix round 1 (17 Dec 2026, branch `claude/aha-fixes`)

Every finding was re-checked against the code and reproduced where a test could do so; each fix has a regression test that runs on SQLite and PGlite. Server fixes are in commit `2bfd637`; the receipt ordering follow-up for Q3 is in `483000e`.

| id | outcome | what changed | regression test (`services/application/test/mandates.test.cjs` unless noted) |
| --- | --- | --- | --- |
| C1 | **FIXED** (`2bfd637`) | `approvalCovers`: every current reason must be an approved reason, and with `MANDATE_REMAINING` the remaining amount must not have shrunk since the person decided (`remainingAtDecisionMinor`). Checked in `checkHire`, `acceptOffer` and under the lock in `lockAndConsume`. An approved approval that no longer covers is stored `stale` and the person is asked again | "C1 an approval granted for one reason never covers…" (your exact $50/$25/$40 sequence), "C1 an over-budget approval lapses…"; domain "approvalCovers (C1)" |
| C2 | **FIXED** (`2bfd637`) | The AI cancel rule is "no AI cancel once anything was delivered on this hire" (`mandate.cjs#hasDelivered`) | "C2 an AI can't cancel after a delivery, even once it asked for a revision"; domain evaluateReview case |
| C3 | **FIXED** (`2bfd637`), option (b) | `live()` no longer requires the offer to be the selected one, so a selection waiting on approval doesn't close other negotiations; `accept_offer` re-selects | "C3 a counter on another offer while one waits for approval reaches its seller" (counter, seller feed, seller accepts, hire at $24) |
| C4 | **FIXED** (`2bfd637`) | The filters are refused with `400 FILTER_UNAVAILABLE` and a next step, and removed from the MCP tool schema; recorded in contract §13.5 (P0-5's price filter is not met until real evidence exists) | `buyer-api.test.cjs` "C4: search refuses price and delivery filters…" |
| C5 | **FIXED** (`2bfd637`) | `receipt.approvals` gives each approval's status now (`approvalStatus` against the current fingerprint); `get_job`, its `nextStep` ("call accept_offer again") and the D11 key use it | "C5 the receipt reports each approval's status now…"; `buyer-api.test.cjs` "C5: get_job reports a stale or expired approval…" |
| C6 | **FIXED** (`2bfd637`) | `mandates.keepApprovalExtension` runs after every buyer counter and seller answer: a pending or approved approval that still matches keeps the offer alive to its 24 h | "C6 a negotiation step keeps an approved offer alive…" (approve, counter, seller declines, accept at +11 min) |
| C7 | **FIXED** (`2bfd637`) | A matching approval is consumed (`used`) and recorded on the hold even when the hire is back within limits | "C7 an approval is used even when the hire came back within the mandate" |
| C8 | **FIXED** (`2bfd637`) | A person's own hire on their AI's request is filed under `principal:<uid>` with `hiredBy: 'principal'`, so it never counts against the mandate; the receipt says "Hired by: You, outside the mandate". Recorded in contract §13.5 | "C8 a person's own hire on their AI's request is outside the mandate" |
| C9 | **FIXED** (`2bfd637`) | `ledgerFor` reads `hold:<id>`, `settle:<id>` and `release:<id>` directly | "C9 the receipt ledger reads a hold's own transactions…" (1,001 earlier entries) |

Native Postgres on this run: `npm run test:postgres` **43/43**, including the two outage tests that failed in your environment (cluster run as the `postgres` OS user on a copy of the repo).
