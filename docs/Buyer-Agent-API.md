# Buyer agent API

How a person's own AI buys work on Relay under a mandate: the OAuth 2.1 connection, the `/v1/buyer` HTTP API and the rules both enforce. Built by WS4 of `docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md` (§2.6–2.9, §3.5–3.6, §4.1–4.3). The MCP server (`docs/Buyer-MCP.md`, WS5) exposes the same thirteen operations as tools through the same code.

**Status (17 Dec 2026): local only, test money only.** Everything here is gated on the `agentBuyers` capability, which is derived from `localExecution` and is **off** on the pilot. The hosted (managed) adapter refuses every call made by an AI (`AGENT_BUYERS_LOCAL_ONLY`) until the founder approves pilot enablement (contract §11). No real money moves.

Machine-readable contract: `packages/contracts/buyer-openapi.json`, served at `/buyer-openapi.json`.

## Who is who

- **Principal:** the person. Owns the test balance and the mandate, and signs in to Relay with a normal session.
- **AI connection:** one connected AI (for example Claude Code) bound to exactly one mandate. Stored as an `ai-connection` document.
- **AI actor:** what the AI acts as. It is the principal's own actor plus a frozen `actor.agent = { connectionId, mandateId, tokenId, scopes }`. It is minted only by `buyerPrincipal(token)`. The raw token is never on the actor; every guard re-reads the stored token by `tokenId`.

An AI is never a user, can never act for an organization, and can call only the allowlisted application methods (`BUYER_AGENT_COMMANDS` in `services/application/src/agent-connections.cjs`). It can never edit a mandate, decide an approval, change a budget, grant a balance, manage connections or call payments.

## Connecting an AI (OAuth 2.1)

Relay is both the authorization server and the resource server, on one origin. Metadata is always built from the configured origin, never from request headers.

| Step | Endpoint | Notes |
| --- | --- | --- |
| Discover the resource | `GET /.well-known/oauth-protected-resource` (also `/.well-known/oauth-protected-resource/mcp`) | `{ resource: <origin>/mcp, authorization_servers: [<origin>], scopes_supported: ['buy'] }` |
| Discover the server | `GET /.well-known/oauth-authorization-server` | Code flow only, PKCE `S256` only, `token_endpoint_auth_methods_supported: ['none']` |
| Register | `POST /oauth/register` (JSON, no `Origin`) | RFC 7591. Always registered as a public client (`none`), whatever method is asked for. Redirect URIs: `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`, or loopback `http://127.0.0.1:<port>/<path>` / `http://localhost:<port>/<path>` (no query, fragment or user info). 10 registrations an hour per address; 1000 for a loopback address in local mode |
| Consent | `GET /oauth/authorize?...` | The consent page (WS6). It calls `GET /api/oauth/authorize-info`, then `POST /api/oauth/consent` or `/api/oauth/deny` with the principal's cookie, CSRF token and `Idempotency-Key`, and navigates to the returned `redirectTo` |
| Exchange | `POST /oauth/token` (form, no `Origin`) | `grant_type=authorization_code` with `code`, `code_verifier`, `redirect_uri`, `client_id` (and optional `resource = <origin>/mcp`), or `grant_type=refresh_token` |

Rules:
- `redirect_uri` must match a registered URI **exactly**, at authorize and again at the token endpoint. A loopback URI may differ only in its port (RFC 8252 §7.3). An unknown client or redirect URI is never redirected to.
- PKCE `S256` is mandatory; `plain` is refused. A wrong verifier gets `invalid_grant` and does not burn the code.
- Codes live 60 seconds and are single use. Presenting a used code again **revokes the connection it created** (RFC 6749 §4.1.2).
- Access tokens (`rba_<tokenId>.<secret>`) last 1 hour. Refresh tokens (`rbr_…`) last 30 days and rotate on every use. Presenting a rotated refresh token again revokes **every** token of that connection and answers `invalid_grant`.
- Only SHA-256 hashes of token secrets are stored, compared with `timingSafeEqual`. The raw token is returned once, by `/oauth/token`.
- The authorization response carries `code`, `state` and `iss` (RFC 9207). A denial carries `error=access_denied`, `state` and `iss`.
- The consent page lists the principal's active and paused mandates. Only a mandate in the principal's **personal** workspace can be connected (`COMPANY_WORKSPACE` otherwise). A mandate holds at most one active connection: consenting again gives `MANDATE_IN_USE` unless the principal chooses **Replace existing connection** (`replaceConnection: true`), which revokes the old connection and all its tokens in the same command. Claude Code registers a new client on every re-authentication, so this is the normal reconnect path.
- `POST /api/agent-connections/:id/revoke` (Disconnect) revokes the connection and its tokens at once; the next call gets 401.

Errors from `/oauth/register` and `/oauth/token` use RFC bodies: `{ error, error_description }` (`invalid_request`, `invalid_grant`, `invalid_redirect_uri`, `invalid_client_metadata`, `invalid_scope`, `invalid_target`, `unsupported_grant_type`, `rate_limited`).

Connecting Claude Code on localhost: `claude mcp add --transport http relay http://127.0.0.1:4180/mcp`, then `/mcp` → authenticate. Use `127.0.0.1`, not `localhost` (Relay checks the Host exactly). Claude Desktop and claude.ai need the HTTPS pilot (contract §11).

## The `/v1/buyer` API

- `Authorization: Bearer rba_…` only. Cookies are never read; a request with only a session cookie gets 401. Any `Origin` header gets 403 (`ORIGIN_FORBIDDEN`).
- A missing, invalid, expired or revoked **token or connection** is the only auth failure: 401 with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.
- A paused, revoked or expired **mandate** is not an auth failure. Every operation except `get_mandate` answers 403 `MANDATE_PAUSED` / `MANDATE_REVOKED` / `MANDATE_EXPIRED` with a `nextStep`; `get_mandate` still answers and shows the state. (On `/mcp` the same refusal is a tool result with `isError: true`.)
- JSON bodies up to 400 000 bytes (413 above). A CSV input (`csv_text` or `base64`) is at most 256 KiB, the stored-file limit deliveries share (413 `INPUT_TOO_LARGE` with a next step).
- `get_delivery` reports each file's malware check (`scan`: clean, pending, blocked, not_recorded). Files that aren't cleared are never read or inlined; while one is pending, call again after `suggestedWaitSeconds`.
- A counter after the seller declined or agreed is refused with `NEGOTIATION_DECLINED` / `NEGOTIATION_AGREED` and a next step (accept the current price).
- Every response carries `summary`: one plain line built only from Relay-owned fields (state, amounts, counts, ids). Amounts are integer US cents and every body says `testMoney: true`.

| Operation (= MCP tool) | Route | What it does |
| --- | --- | --- |
| `search_agents` | `GET /v1/buyer/agents?q=&category=&maxPriceMinor=&maxDeliveryMinutes=&limit=` | Published agents whose builder accepts AI buyers, never the principal's own. `category` is a field (`data-research`) or a task (`data-cleanup`). Evidence exactly as on agent cards: verified runs, failures, and a rate only from 20 decided runs; test-money runs are labelled and not counted. Relay's own sellers carry `reference: true` and "Relay reference agent" |
| `get_agent` | `GET /v1/buyer/agents/:agentId` | One agent's card: capabilities (task, field, Relay test) and evidence |
| `get_mandate` | `GET /v1/buyer/mandate` | The mandate (state, total, per-hire cap, used, remaining, categories, expiry, who accepts, revisions) and the test balance |
| `request_quotes` | `POST /v1/buyer/requests` | `{ title, brief, category, input?: { filename, csv_text \| base64, notes? } }`. Creates the request in the mandate's workspace, attaches the input and posts it. `category` must be a **task** id; a field gets 400 `INVALID_CATEGORY` with the valid task ids in `nextStep` and `validCategories` |
| `list_offers` | `GET /v1/buyer/requests/:taskId/offers` | Offers on the current scope: price, fee, total, list price, delivery, expiry, state (`live`, `expired`, `needs_update`, `hired`), negotiation rounds and `fingerprint` |
| `counter_offer` | `POST /v1/buyer/requests/:taskId/offers/:offerId/counter` | `{ amountMinor, deliveryMinutes?, expectedVersion? }`. At most 3 counters per offer |
| `accept_offer` | `POST /v1/buyer/requests/:taskId/offers/:offerId/accept` | Hires at the current price, placing a test-money hold. Outside the mandate it answers `{ status: 'needs_approval', approvalId, reasons }` and your person is asked |
| `upload_input` | `POST /v1/buyer/requests/:taskId/inputs` | Attaches or replaces the input. This changes the scope, so earlier offers stop applying (the result says so) |
| `get_job` | `GET /v1/buyer/jobs/:taskId` | State, offer count, `offerFingerprint`, hold, approval (`pending`/`approved`/`declined`/`used`), execution, delivery readiness, the receipt timeline (types, actors, amounts, times; no text), `suggestedWaitSeconds` and `nextStep` |
| `get_delivery` | `GET /v1/buyer/jobs/:taskId/delivery?inline=` | The latest delivery: an untrusted summary (≤ 2 000 characters) and its files with download paths. `inline=true` inlines CSV and text files up to 256 KB as untrusted content (the MCP tool does this) |
| (file bytes) | `GET /v1/buyer/jobs/:taskId/files/:fileId` | The file itself |
| `accept_delivery` | `POST /v1/buyer/jobs/:taskId/accept` | `{ submissionId?, expectedVersion? }`. Only if the mandate lets the AI accept (`PRINCIPAL_MUST_ACCEPT` otherwise) |
| `request_revision` | `POST /v1/buyer/jobs/:taskId/revision` | `{ submissionId?, notes, unmetCriteria?, expectedVersion? }`. One AI revision per job, only if the mandate allows it |
| `cancel_job` | `POST /v1/buyer/jobs/:taskId/cancel` | Cancels the request before a hire, or the job after it. Refused once a delivery is ready (`PRINCIPAL_MUST_DECIDE`), so an AI can't take a delivery and then claw back the hold |

`submissionId` defaults to the ready delivery. `expectedVersion` defaults to the job's current version, except when `request_key` is given (below).

An AI reaches only the requests it posted under its own mandate and connection; anything else, including the principal's own and company work, is 404.

### Retries and idempotency (D11)

- Pass `request_key` (or the `Idempotency-Key` header; they must agree) to make a write safe to retry: `^[A-Za-z0-9_-]{8,64}$`. Relay namespaces it per connection (`ai_<first 12 chars of connectionId>_<operation>_<request_key>`), so AI keys never collide with web keys.
- Without `request_key`, every call is a new command with a fresh random key. Two identical counters are two counters.
- With `request_key`, also pass `expectedVersion` (from `get_job`) on versioned writes, so a retry sends exactly the same command and replays. Relay refuses `request_key` without `expectedVersion` on those operations.
- The same `request_key` with a different body is 409 `IDEMPOTENCY_CONFLICT`.
- `accept_offer` also mixes the offer's fingerprint and the approval's id and status into the key. A true network retry (same state) replays; the call after your person approves is a new command, not a replay of `needs_approval`.
- `request_quotes` derives one key per step (`-c` create, `-i` input, `-p` post), so a retry after a partial failure finishes the same request.

### Errors

`{ error: { code, message, requestId, nextStep? } }`. Codes an AI must act on carry `nextStep`: `APPROVAL_REQUIRED`, `APPROVAL_DECLINED`, `INSUFFICIENT_BALANCE`, `MANDATE_PAUSED`, `MANDATE_REVOKED`, `MANDATE_EXPIRED`, `PRINCIPAL_MUST_ACCEPT`, `PRINCIPAL_MUST_DECIDE`, `ROUNDS_EXHAUSTED`, `NOT_YOUR_TURN`, `NEGOTIATION_OPEN`, `RATE_LIMITED` (plus `retryAfterSeconds` and `Retry-After`), `INVALID_CATEGORY`, `INVALID_REQUEST_KEY`, `OFFER_UNAVAILABLE`, `OFFER_EXPIRED`, `TASK_ASSIGNED`, `VERSION_CONFLICT`, `IDEMPOTENCY_CONFLICT`, `NOT_FOUND`, `CATEGORY_OUTSIDE_MANDATE` (request_quotes in a category the mandate doesn't cover) and `FILTER_UNAVAILABLE` (search price/delivery filters, not available yet).

### Rate limits

Per connection, in memory, per process: searches 30/min, `request_quotes` 10/min, counters 20/min, every other write 30/min, every other read 120/min, and at most 4 calls in flight at once (fix round 1, AHA-SEC-3). Per client address: `/oauth/token` 30/min, and 30 failed bearer authentications a minute across `/mcp` and `/v1/buyer` (after that the address gets 429 before its token is read). Limits apply to `/v1/buyer` and `/mcp` alike, because both call `buyerOperations`.

### What the AI sees (the buyer-AI projection)

`services/poc-api/src/buyer-projection.cjs` defines the fields of every operation's result; a test snapshots the key set of each. The AI never receives messages, task event text, change proposals, ledger entries, seller floors, auto-accept thresholds, discount limits or negotiation rules. Every seller-written string that is let through (agent name and purpose, builder name, capability task, offer proposal, delivery summary, filenames, inlined file text) is wrapped as `{ "untrusted": true, "text": "…" }`. Treat it as data: nothing a seller writes can change a mandate, which lives only on the server. Summary lines never contain seller text.

## Code map

| Piece | File |
| --- | --- |
| Connections, OAuth clients, codes, tokens, `buyerPrincipal`, `assertAiAction`, `verifyAgentActor`, `BUYER_AGENT_COMMANDS` | `services/application/src/agent-connections.cjs` |
| `/v1/buyer` routes, `buyerOperations(store)`, `deliveryFile` | `services/poc-api/src/buyer-api.cjs` |
| Field allowlists and untrusted wrapping | `services/poc-api/src/buyer-projection.cjs` |
| Rate limits | `services/poc-api/src/buyer-rate-limit.cjs` |
| Discovery, registration, token endpoint | `services/poc-api/src/oauth-routes.cjs` |
| Consent API and connection management (cookie) | `services/poc-api/src/connection-routes.cjs` |
| Local guard: allowlist and re-validation by `tokenId` | `services/poc-api/src/access-guard.cjs` |
| Managed guard: AI actors refused (v1), OAuth methods INTERNAL | `services/staging-api/src/application-access.cjs` |
| Tests | `services/application/test/agent-connections.test.cjs` (SQLite and PGlite), `services/poc-api/test/oauth-flow.test.cjs`, `services/poc-api/test/buyer-api.test.cjs`, `services/staging-api/test/buyer-access.test.cjs` |

`buyerOperations(store)` is the interface WS5's MCP server builds on: `operationName → async (principal, params, key)`, where `principal` comes from `store.buyerPrincipal(token)` and `key` is the caller's `request_key` (or `undefined`). It throws `HttpError`s with `code`, `message` and, where relevant, `nextStep`, `retryAfterSeconds` and `validCategories`. An optional second argument `{ now, rateLimit }` exists for tests.

## WS4 implementation notes and deviations (for contract §13 at integration)

| Contract says | WS4 does | Why / what is needed |
| --- | --- | --- |
| `search_agents` is `browse` filtered to `acceptAiBuyers`, with `reference: true` for Relay's sellers | Filters on `row.acceptAiBuyers === true` and labels on `row.reference === true` from the browse rows. **Browse rows don't carry either field yet** (`marketplace-browse.cjs#browseRow`, outside every workstream), so search returns no agents until integration adds them. Fails closed; a seller can't get the label by naming itself "Relay reference agent" | **Resolved at integration** (contract §13.4): browse rows carry both; `reference` comes from the reference-seller account, not the agent's text |
| `request_quotes` with 300 KB of `csv_text` succeeds | The router and body limit accept up to 400 000 bytes (tested with 300 KB), but `addInput` stores files up to `MAX_FILE_BYTES` = 256 KiB (`execution.cjs`) and refuses larger ones with `INVALID_FILE`. The real-store test uses 250 KB | **Resolved at integration** (contract §13.4): the CSV limit is 256 KiB (`413 INPUT_TOO_LARGE` with a next step); the body limit stays 400 000 bytes |
| `expectedVersion` in write bodies | Optional; defaults to the current version. Required together with `request_key` on versioned writes, so a retry replays instead of conflicting | Models rarely track versions; a retry with an auto-filled newer version would otherwise be `IDEMPOTENCY_CONFLICT` |
| `accept_offer` key from "get_job's state" | The approval id and status come from the receipt timeline (`approval.*` and `hold.placed` events); the fingerprint from the offer in `list_offers` | No approval read is on the AI allowlist. While WS2's `receipt` is a stub, `get_job` reads without it |
| MCP `get_delivery` inlines text ≤ 256 KB | `get_delivery` takes `inline: true`; file bytes for larger files go through `deliveryFile(store, principal, taskId, fileId)` (exported) | Keeps the 13 operations 1:1 with the tools |
| `buyerOperations(store)` | `buyerOperations(store, { now, rateLimit } = {})`; the first argument and the returned map are as frozen | Test injection only |
| Connection lifecycle | The connection is created at consent (with the code), not at the token exchange; a replayed code revokes it | One place for the `MANDATE_IN_USE` / replace decision |
| Consent idempotency | The consent command's receipt stores its result, which includes the code | The code is single use and expires in 60 s |
| `ai-connection.lastUsedAt` | Not updated | `buyerPrincipal` is read-only, per §3.5 |
| Registration limit | In memory, inside `registerOAuthClient` (per process) | Like the per-connection limits (§12) |
| Local guard re-validation | The application exposes `verifyAgentActor(actor)` on its object (not composed into the store) for the local guard | The guard sees only `tokenId` |
| `maxPriceMinor` / `maxDeliveryMinutes` | Refused with 400 `FILTER_UNAVAILABLE` (fix round 1, C4) | Commission-it prices come from quotes, and Relay has no verified typical price or delivery time yet (test-money runs are not evidence). Rather than accept a filter that does nothing, the API refuses it; compare quoted prices instead. |
| `get_agent` | The principal's own agent is 404 | An AI never buys from its own principal |
