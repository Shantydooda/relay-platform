# Security review: agents hiring agents v1 (`claude/aha-integration` @ b362238)

Adversarial review of `git diff origin/main...b362238`: OAuth 2.1, buyer tokens, AI scope, mandates, the test balance and ledger, negotiation, the buyer API (`/v1/buyer`), MCP (`/mcp`), file delivery, logging and the managed/pilot adapter. 17 Dec 2026. Automated self-review by Claude Code. This is **not** the independent human review that CLAUDE.md §2 and AGENTS.md require before real money.

Method: read the new code paths, then tried each suspected issue against a live local Relay (Node 24, `services/poc-api/src/server.cjs` on 127.0.0.1:4295, plus in-memory servers from `services/poc-api/test/helpers/agent-buying-flow.cjs` on 4296–4298). The table lists only issues reproduced end to end. No application code was changed.

## Findings

| id | severity | file:line | what's wrong | concrete attack / repro | recommended fix |
| --- | --- | --- | --- | --- | --- |
| AHA-SEC-1 | **major** | `packages/domain/src/mandate.cjs:24` (`hireField`), `:156` (`evaluateHire`); `services/application/src/service.cjs:498` (quote takes any `capabilityId` of the agent); `services/application/src/service.cjs:201` (`agentBuyerStamp` has no category check); `services/application/src/negotiation.cjs:122` (`visibleTo`) | **The seller decides the mandate's category check.** The field a hire is checked against comes from the `capabilityId` the seller puts on its quote, not from the request's own category. The quote path only checks that the capability belongs to the agent, not that its field matches the request's field. `visibleTo` only requires the agent to have *some* capability in the request's field. Also, an AI can post requests in any category: `request_quotes` never checks the mandate's categories. | Reproduced: a mandate with `categories: ['data-research']`. (1) The AI calls `request_quotes` with `category: 'outreach'` (sales-marketing field) → accepted. (2) A seller agent with two capabilities, `data-cleanup` and `outreach` (the `outreach` one makes the request visible), quotes with its **`data-cleanup`** `capabilityId` over the supplier API. (3) The AI calls `accept_offer` → `status: hired`, test-money hold 1800, `approvalId: null`. The task is still `categoryId: 'outreach'`. If the seller quotes with its `outreach` capability instead, the same hire needs approval. So any multi-capability seller can turn an out-of-mandate kind of work into an in-mandate hire with no approval. Prompt injection can supply the "post an outreach request" step. | Check the hire against the **request's** field: `hireField` should take the task's `categoryId` field, and when an `agentBuyer` task is quoted, the quoted capability's field must equal the task's field (refuse at quote time). Also either refuse `request_quotes` outside the mandate's categories, or mark the request so every hire on it needs approval. Add a regression test with a two-capability seller. |
| AHA-SEC-2 | minor | `services/application/src/agent-connections.cjs:326` (consent result carries the raw `code` in `redirectTo`); `:301` (it runs inside `command`); `services/application/src/service.cjs:164` (`saveReceipt` persists the result) | **The raw authorization code is stored in plaintext, and a retried consent replays it.** `oauth-code` rows are keyed by `sha256(code)`, but the whole consent result, `redirectTo` included, is saved in `relay_v1_receipts`. A consent retried with the same `Idempotency-Key` returns the same code, even after it was redeemed. | Reproduced: scanning every SQLite table after consent finds the raw code only in `relay_v1_receipts`. Access-token secrets are not found anywhere. POSTing `/api/oauth/consent` again with the same key → 200 with the same code. If that redirect is followed again (an SPA retry after a dropped response, or a back/forward re-navigation), the MCP client redeems the used code → `invalid_grant`. Under the code-replay rule that revokes the connection that was just created: the live access token goes from 200 to 401. The impact is a plaintext secret at rest (60 s lifetime, single use) and a self-inflicted disconnect. | Keep the code out of the receipt: save `{ connectionId, mandateId, codeId }` and mint the redirect outside the receipt. Or have a replay of a completed consent return 409 `CONSENT_COMPLETED` (or issue a fresh code for the same connection) rather than the used code. |
| AHA-SEC-3 | minor | `services/poc-api/src/buyer-api.cjs:24` (`RATE_CLASS` has no read class); `:159-163`; `packages/buyer-mcp/src/server.cjs` (`tools/list`, `ping`, no per-connection concurrency bound); `services/poc-api/src/oauth-routes.cjs` (`/oauth/token` has no limit) | **Reads and token requests are unlimited.** Only search and writes are rate-limited. `get_job` (detail + offers with fair-exposure + receipt and timeline), `list_offers`, `get_delivery` (with `inline: true` it reads and verifies every file up to 256 KiB), `get_agent` and `get_mandate` have no limit and no concurrency cap. `/oauth/token` and failed-bearer paths have no per-IP limit. | Reproduced: one AI connection fired 300 parallel `get_job` calls on `/mcp` → 300 OK, 0 rate-limited, in 759 ms (the same run shows `search_agents` correctly limited: 10 of 40 refused). A buggy or looping buyer AI (or a stolen token) can keep the single-process server busy indefinitely. On Postgres it would hold pool connections. | Add a `read` class (e.g. 120/min per connection) and a small per-connection in-flight cap (e.g. 4) in `buyerOperations`. Add a per-IP limit on `/oauth/token` and on 401 responses from `/mcp` and `/v1/buyer`. |

## What was checked and found sound

Each item below was read in code, and the ones marked † were also exercised against the live server.

**OAuth 2.1**
- † PKCE S256 only: challenge format enforced, `plain` refused. A wrong verifier does not burn the code; the right verifier still works afterwards.
- † Codes: 60 s, single use. A replay returns `invalid_grant` and revokes the connection and its token family. The revocation commits even though the request fails (the outcome is returned, then thrown).
- † Redirect URIs: exact match for `https://claude.ai|claude.com/api/mcp/auth_callback`, loopback only otherwise (`http://127.0.0.1|localhost`, no userinfo/query/fragment). `localhost@evil`, `127.0.0.1.evil`, query strings, fragments, `[::1]` and `javascript:` are refused at registration. The code is bound to the exact redirect URI it was issued for: a loopback port swap is refused at exchange.
- Never redirects for a bad client or redirect URI (RFC 6749 §4.1.2.1). Deny redirects only to the registered URI. `iss` is added (RFC 9207). The SPA re-checks the redirect target before `location.assign`.
- † Refresh rotation: reusing a rotated refresh token revokes the whole family, including the new access token (old and new both return 401 afterwards). The refresh exchange runs in one transaction keyed on the token.
- † Registration and token endpoints refuse any `Origin` (403). The `resource` indicator must be `<origin>/mcp`.
- Consent page (`/oauth/authorize`):
  - `X-Frame-Options: DENY` and CSP `frame-ancestors 'none'` (no clickjacking);
  - consent/deny are cookie POSTs behind the app's cross-site (`Sec-Fetch-Site`), Origin and CSRF-token checks, and the session cookie is `SameSite=Strict`;
  - only the top-level `GET /oauth/authorize` navigation is allowed cross-site;
  - the client name is rendered escaped, and the redirect host is shown.
- Observation, not a finding: the refresh grant accepts a request with no `client_id` (`agent-connections.cjs:386`). The binding is still checked when `client_id` is sent, and for public clients the id is not a secret, so this gives no extra capability.

**Token storage**
- Access and refresh secrets are 256-bit random values, stored only as SHA-256 and compared in constant time. † A scan of every table found no raw access-token secret.
- The raw token never travels on the actor. The access guard re-validates by `tokenId` on every call (`verifyAgentActor`): status, expiry, connection, mandate and owner.
- The stdio bridge writes credentials with mode 0600 in a 0700 directory, and checks `state` and `iss` on the redirect.

**AI scope**
- † A second principal's AI gets `NOT_FOUND` from `get_job` and `cancel_job` on the first principal's task.
- † After a connection is replaced, the new connection cannot reach the old connection's tasks (`agentScope` binds both `mandateId` and `connectionId`).
- AI actors are allowlisted to 16 methods in the local guard (`access-guard.cjs`). Long-poll and connector reads refuse AI actors outright.
- The supplier path in `readFile`/`scanFile` is closed to AI actors even when their principal is the operator.
- Mandates, approvals, connections, balance opening and seller rules are human-only (`humanOnly`/`principalOnly`/`notForAi`).
- An AI reads only its own mandate (`get_mandate` ignores and refuses other ids).

**Mandate enforcement** (category check aside: see AHA-SEC-1)
- Per-hire cap and remaining budget use the buyer total; counters are re-priced (`pricing.priced`) before the hold.
- † A paused mandate refuses everything except `get_mandate` (`MANDATE_PAUSED`).
- A revoked or expired mandate is a hard stop that approvals never override.
- Approvals:
  - bound to a fingerprint of the economic terms (price, fee, total, delivery, offer, scope version), so a counter, seller counter, re-quote or scope change makes them stale;
  - expire after 24 h;
  - consumed exactly once under the mandate lock in `lockAndConsume`;
  - only the owning principal decides them, and only while the task is open.
- `accept_offer` keys include the offer fingerprint and the approval state, so a true retry replays while the call after an approval is a new command.
- The command framework re-runs authorization before returning a cached receipt.
- Parallel accepts: `placeHold` re-checks the mandate under its row lock, then the balance under the balance lock. SQLite serializes them locally; the native Postgres race suites (`test/native/*-races.test.cjs`) were **not** run here.

**Balance and ledger**
- The hold is checked against available funds under the balance lock, so a negative balance is not reachable.
- Ledger entries are write-once (an existing id throws).
- `syncHold` settles or releases exactly once.
- No buyer- or AI-reachable method writes ledger rows. AI receipts omit ledger rows.

**Negotiation**
- Sellers answer only their own agent's offers via a credential scoped to `offers:write`, on the current round only, within floor and quote limits.
- Floors and seller rules never reach the buyer projection (offer fields are allowlisted).

**Prompt injection**
- Every seller-written string reaching the AI (agent name, purpose, builder, capability text, offer proposal, delivery summary, filenames, inlined file text) is wrapped `{ untrusted: true, text }` and length-capped. Summary lines are built from Relay-owned fields only.
- The MCP `instructions` and the result heading tell the model to treat these as data.
- Delivery `mime` is from a server allowlist.
- Nothing a seller writes can change a mandate, because mandate writes are human-only.

**Files**
- Download goes through `verifiedBytes`: scan status must be `clean` for object-stored files, and size and SHA-256 are re-verified.
- `get_delivery` inline also skips unscanned files.
- `/v1/buyer/jobs/:id/files/:fileId` uses the same task scope as `detail` and is served `Content-Disposition: attachment` with `nosniff`.
- AI input uploads are CSV-only and sized to the stored-file limit. The body limit is 400 000 bytes.

**MCP and buyer API transport**
- `/mcp` refuses a foreign `Origin` (DNS-rebinding defence on top of the exact Host check), needs a bearer token for every method (`initialize` included), POST only, `application/json` only.
- `/v1/buyer` refuses any `Origin` and reads no cookies.
- Cross-site browser requests are refused globally.

**Logs**
- No new log line prints a token, code or secret. The request-failure logs carry only the event, request id and code.
- The demo CLI's optional `--token` argument is visible in the process list; it is a local demo tool only.

**Managed/pilot adapter**
- `agentBuyers` and `testBalance` are `localExecution`, so they are off on managed. `createApp` throws if `agentBuyers` is on in managed mode.
- The OAuth, `/v1/buyer`, `/mcp`, mandate, balance, negotiation and supplier-negotiation routes all return 404 when the feature is off.
- `composeManagedAccess` refuses any call carrying an AI actor (`AGENT_BUYERS_LOCAL_ONLY`), whatever the method.

## Not verified here

- The Postgres/pglite suites, including the mandate and test-balance race tests. Locking was reviewed only on SQLite and by reading the code.
- Behaviour behind a real reverse proxy (`trustProxy` and `X-Forwarded-For` handling for the registration limiter).
- Live Claude hosted-connector behaviour against the hosted callback URLs.

## Fix round 1 (17 Dec 2026, branch `claude/aha-fixes`)

Each finding was re-checked against the code, fixed with a regression test, and re-run on SQLite and PGlite. Server fixes are in commit `2bfd637`; the follow-up docs are in the fix-round docs commit.

| id | outcome | what changed | regression tests |
| --- | --- | --- | --- |
| AHA-SEC-1 | **FIXED** (`2bfd637`) | The category check uses the **request's** field (`mandate.cjs#requestField`; `evaluateHire` takes the task). On an AI request, `quote()` refuses a capability outside the request's field (`409 CAPABILITY_MISMATCH`). An AI can only post in its mandate's fields (`403 CATEGORY_OUTSIDE_MANDATE`, with a next step); "other" can't be posted by an AI | `mandates.test.cjs` "the hire category comes from the request and the quoted capability…" (the reviewer's two-capability seller repro, plus a forged offer); `packages/domain/test/mandate.test.cjs` "evaluateHire with the task"; live: the AI's `request_quotes` for outreach was refused |
| AHA-SEC-2 | **FIXED** (`2bfd637`) | The consent command's stored result holds ids only; the code is minted after it and stored only as a hash. A retried consent gets a fresh code (the unused earlier one becomes `superseded` and is refused without revoking anything); once redeemed, a replay answers `409 CONSENT_COMPLETED` | `agent-connections.test.cjs` "consent replays under the same key…": scans the stored receipt for the code, exchanges the superseded code (refused, connection still active), then replays after redemption (409, token still works) |
| AHA-SEC-3 | **FIXED** (`2bfd637`) | A `read` class (120/min per connection) for every read; at most 4 calls in flight per connection; per address, `/oauth/token` 30/min and 30 failed bearer authentications/min across `/mcp` and `/v1/buyer` (then 429 before the token is read) | `buyer-api.test.cjs` "reads are limited… four calls in flight" and "HTTP: failed bearer sign-ins and token requests are limited per client address" |

Still not verified here: behaviour behind a real reverse proxy (`trustProxy`), and an independent human review (this is self-review).
