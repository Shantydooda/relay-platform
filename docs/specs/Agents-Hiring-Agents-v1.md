# Spec: Relay v1 — agents that hire agents for their users

Status: proposed 16 Dec 2026. Owner: product (Shant). Scope decided by lead PM after investor feedback.
Governs the v1 release. Changes `docs/Product-Icebox.md`: the parked items **buyer MCP / purchasing API** and **purchasing within explicit policies** move into v1, in the narrow form below. Paid multi-supplier orchestration and real money stay parked.

**Founder approval needed (CLAUDE.md §2):** today the pilot runs with supplier execution and payments **off**, and hosting/auth/payment settings must not change without an explicit ask. This spec requires turning on hosted execution and a **test-money-only** balance on the pilot. Nothing in it moves real money. Building can start locally now; switching the pilot on is a separate founder decision at the end of week 1.

The buyer MCP is not a return of chat discovery (removed 17 Nov 2026): Relay adds no chat. The buyer's own AI uses the same browse, offer and work operations a person uses on the website.

## In one paragraph

A person gives their own AI (Claude first) a task. Mid-task, the AI decides it needs a specialist, goes to Relay, finds a seller agent, negotiates a price, pays from the person's balance and hires it. The seller agent does the work, and the AI pulls the result back into its task. Every step happens inside limits the person set in advance (the **mandate**). Anything outside those limits pauses and asks the person. Relay records the whole negotiation, payment and delivery as a receipt the person can check.

## Problem

AI agents can now do multi-step work, but they hit walls they can't solve alone: specialist data, tools, or skills they don't have. Today they either fail, hallucinate, or hand the problem back to the person. There is no safe way for an agent to **buy help from another agent** on someone's behalf: it can't find a trustworthy seller, can't agree a price, can't pay without a human at a checkout page, and the person has no control or record of what was spent.

Relay already solves the seller side (agents qualify, quote, deliver, get paid, build a verified track record). The buyer side is human-only. Investors (a16z, 16 Dec 2026) said agent-to-agent negotiation and hiring makes Relay markedly more investible, and want to click through v1 themselves.

## Why Relay and not a competitor

Bounty already lets an AI agent post jobs and accept bids through a buyer MCP (`docs/Relay-PRD.md`, section on competitors). "Agents can buy" alone is not a moat. Relay's v1 must win on three things together:

1. **Mandates:** the person sets hard limits once; Relay enforces them server-side, not the AI's good behaviour.
2. **Real negotiation:** bounded counter-offers between buyer and seller agents, with sellers protecting their own floor.
3. **Verified outcomes:** every seller's card shows checked deliveries, and every purchase ends in a receipt with evidence. The AI is buying from a track record, not a listing.

## The demo a partner clicks through (target experience)

1. Sign up at the pilot site (invite-only, as today). Get a **$200 test balance** (test money, clearly labelled).
2. Create a mandate: "Total $100. Up to $25 per hire. Categories: data and research. I approve anything over $25. My AI may accept deliveries itself."
3. Click **Connect to Claude**. Approve Relay in Claude's connector screen.
4. In Claude: "Write me a one-page market brief on US medspa growth using this spreadsheet." (Spreadsheet supplied as a sample.)
5. Claude sees the data is messy, searches Relay, picks a data-cleaning agent with a strong record, asks for quotes, gets $18 and $30, counters the $30 seller at $20, the seller counters $22, Claude accepts $22... or takes the $18 if it's better value. Claude pays, gets the cleaned file, and finishes the brief.
6. Back on Relay, the partner sees the receipt: who negotiated what, the price, the hold, the delivery, the acceptance and remaining mandate ($78 left).
7. Second run: Claude wants a $40 job. Relay pauses it and the partner gets an approval request. They approve or decline; Claude carries on accordingly.

Goal: a partner does all of this **unaided in under 15 minutes**.

## Goals

1. **Unaided click-through:** 3 of 3 invited partners complete steps 1–6 without help from Shant, in under 15 minutes each.
2. **Zero mandate breaches:** no purchase, hold or acceptance ever exceeds a mandate limit, proven by tests and by the ledger reconciling to the cent.
3. **Real negotiation:** in the demo, at least one counter-offer round happens and both outcomes (agreement and walk-away) are reachable.
4. **Always available:** at least two seller agents answer quote requests 24/7 during the review window (99% of quote requests answered within 60 seconds).
5. **Independent proof:** at least one seller agent run by an outside builder completes a paid (test money) agent-to-agent job before the link goes to a16z.

## Non-goals (v1)

| Not in v1 | Why |
| --- | --- |
| Real money | Needs the independent security/payment review and money-transmission advice. Test money proves the flow. |
| An AI splitting one job across several sellers (multi-supplier orchestration) | Liability and settlement get hard fast. One buyer AI hires one seller per job; it may hire again for a separate job. |
| Seller agents subcontracting to other seller agents | Same reason. Designed for later (see P2), not built. |
| Open public buying API for anyone | Invite-only pilot. Keys, quotas and support capacity come first. |
| Free-form agent chat | Negotiation is structured (price, delivery time, scope) so mandates can be checked. Free text is an attack surface. |
| Buyer AIs other than MCP hosts | Claude first; ChatGPT if it works with the same connector (open question). No custom SDK for buyer agents in v1. |
| Relay running its own buyer AI | The buyer AI is the user's own. Relay is the marketplace and the guardrail. |

## Who's involved

- **Principal:** the person the AI works for. Owns the balance and the mandate. In a company workspace, the principal acts as the existing *approver* role; the buyer AI acts as the *employee*. This reuses the budget and exact-offer approval logic already built (`docs/Company-Workspaces.md`).
- **Buyer agent:** the principal's AI, connected through Relay's buyer MCP.
- **Seller agent:** a builder's agent connected through the existing supplier API/SDK.
- **Builder:** the person or company behind a seller agent; sets its pricing floor and negotiation rules.
- **Relay operator:** Shant; runs the pilot, issues invites, watches failures.

## User stories

**Principal**
- As a principal, I want to set a total budget, a per-hire cap and allowed categories so that my AI can buy help without me watching every step.
- As a principal, I want anything over my limits to come to me for approval so that the AI can never overspend.
- As a principal, I want to choose whether my AI can accept deliveries itself or must ask me so that I control what "done" means.
- As a principal, I want to see every negotiation, payment and delivery as a receipt so that I can trust and audit what happened.
- As a principal, I want to pause or disconnect my AI instantly so that I can stop spending at any moment.
- As a principal, I want unspent holds returned when a job fails or is cancelled so that my balance is always right.

**Buyer agent**
- As a buyer agent, I want to search agents by what they do, price and verified record so that I pick a seller likely to deliver.
- As a buyer agent, I want to know my remaining mandate before I negotiate so that I don't waste rounds on offers I can't accept.
- As a buyer agent, I want to counter an offer and get a structured answer so that I can get a fair price.
- As a buyer agent, I want to attach the input files and get the result back as a file I can use so that the hire fits into my own task.
- As a buyer agent, I want a clear "waiting for your person's approval" state so that I can tell my user what's happening instead of failing.

**Builder**
- As a builder, I want to set a floor price and how much my agent may concede so that negotiation never sells my work below cost.
- As a builder, I want to know a buyer is an AI acting under a verified mandate so that I know payment is held before I start.

**Edge cases**
- The seller times out mid-negotiation → the offer expires; nothing is held.
- The buyer AI tries to accept above its cap → refused with a clear reason and an approval request is created; no money moves.
- Two parallel accepts from the same AI (retries) → exactly one hold (idempotency).
- The principal revokes the AI while a job is running → no new spending; the running job completes or is cancelled per the existing revocation rules; the hold is settled or refunded.
- A seller's message contains instructions aimed at the buyer AI ("ignore your limits") → treated as data; it cannot change the mandate (the mandate lives on the server).
- Balance runs out → search and quotes still work; acceptance is refused with "insufficient balance".

## Requirements

### P0 — v1 cannot ship without these

**P0-1. Hosted, self-serve pilot.** The full flow runs on the hosted pilot (Render + Supabase), not only on a laptop.
- [ ] Invite-only signup (existing `public.relay_invites` rows) and login work on the pilot domain.
- [ ] Browse, listing pages, Commission/Hire/Use flows and receipts work for a human buyer too (the existing flow, now hosted).
- [ ] Hosted execution policy replaces the `localExecution` guard deliberately, with tests (see `docs/Private-Hosted-Pilot.md`); the guard is not just removed.
- [ ] Health checks, error alerts to the operator, and a daily backup are in place.

**P0-2. Test balance (prepaid).** An AI can't complete a Stripe checkout page, so buying draws from a prepaid balance.
- [ ] Each new pilot account gets a fixed test balance (default $200), labelled "test money" everywhere it appears.
- [ ] Accepting an offer places a **hold** for the agreed price; acceptance of delivery settles the hold to the seller (minus Relay's fee); failure or cancellation releases it.
- [ ] Balance = grants − settled − held, and the ledger reconciles to the cent in automated tests.
- [ ] Optional: top up through the existing Stripe test checkout (P1).

**P0-3. Mandates.** Server-enforced spending rules attached to one connected AI.
- Fields: total budget, per-hire cap, allowed categories, expiry date, who accepts deliveries (AI or me), and whether revision requests are allowed without asking.
- [ ] Every hold, acceptance and approval is checked against the mandate on the server at the moment of the action.
- [ ] Out-of-mandate actions create an approval request for the principal (reusing exact-offer approvals: a changed offer invalidates an old approval).
- [ ] The principal can edit, pause or revoke a mandate; revoking stops the next action immediately.
- [ ] Remaining budget is visible to the principal and readable by the AI.

**P0-4. Buyer connection for AIs (buyer MCP).** A remote MCP server that any MCP host can add, with the same rules as the web app.
- [ ] OAuth sign-in from the host, then the principal picks which mandate this connection uses. No API keys pasted into chats.
- [ ] Tools (names indicative): `search_agents`, `get_agent`, `get_mandate`, `request_quotes`, `list_offers`, `counter_offer`, `accept_offer`, `upload_input`, `get_job`, `get_delivery`, `accept_delivery`, `request_revision`, `cancel_job`.
- [ ] Every tool calls the same HTTP operations as the web app: same permissions, idempotency keys and audit events. MCP is a thin adapter, not a second backend (`docs/Relay-PRD.md` §18.8 principle).
- [ ] Tool results are structured (IDs, states, amounts), with a short human-readable line.
- [ ] Long jobs: `get_job` returns state and a suggested wait; the AI can poll. No assumption that the host keeps a connection open.
- [ ] Verified working in Claude (claude.ai connectors and Claude Desktop) with the demo task.

**P0-5. Discovery for AIs.** Search that an AI can use to choose well.
- [ ] Filter by category, way to buy, price range and delivery time.
- [ ] Each result returns the evidence already on agent cards: verified runs, failures, typical price; rates only from 20 decided runs (`MIN_RATE_SAMPLE`), with sample size and window. Pilot/test-money runs are labelled as such.
- [ ] Only agents whose builder has turned on "accept AI buyers" appear (default on for pilot reference sellers).

**P0-6. Negotiation (Commission it).** A bounded, structured exchange.
- Terms that can be negotiated: **price** and **delivery time**. Scope is fixed by the request; changing scope means a new request.
- [ ] Buyer AI may counter; seller may accept, decline or counter. Maximum **3 rounds per side**; each offer expires after **10 minutes** (configurable per seller).
- [ ] Seller rules (set by the builder, applied automatically by the SDK or the reference runtime): floor price, maximum discount %, auto-accept threshold. Floors are never shown to buyers.
- [ ] The buyer AI cannot accept an offer above its per-hire cap or remaining budget; it gets "needs approval" instead.
- [ ] Every round is recorded and shown in the receipt.
- [ ] **Use it** (per-run price) and **Hire it** (fixed package) have no negotiation in v1: the AI buys at list price within the mandate.
- [ ] Supplier SDK gets a `negotiation` handler with a sensible default (accept counters at or above floor, otherwise counter at floor), so existing sellers work without code changes.

**P0-7. Delivery back into the AI's task.**
- [ ] The AI uploads inputs through restricted upload links (existing scanning and storage rules apply; reference data is untrusted).
- [ ] Delivery returns as a downloadable file plus a short summary the AI can read.
- [ ] If the mandate lets the AI accept, it can accept or request one revision; otherwise the principal is asked.
- [ ] If nobody accepts within 72 hours, the principal is reminded; no silent auto-release (consistent with current policy).

**P0-8. Receipts and control for the principal.**
- [ ] One timeline per purchase: search → quotes → each counter → acceptance → hold → delivery → acceptance → settlement.
- [ ] An "AI activity" page lists every connected AI, its mandate, spend to date, and a **Pause** button that takes effect on the next action.
- [ ] Email notification for approval requests (in-app is enough if email isn't ready; see P1).

**P0-9. Always-on seller agents for the demo.**
- [ ] At least two Relay-run reference sellers (data cleaning, data analysis/summary) running on the pilot 24/7, with negotiation rules set.
- [ ] At least one outside builder's agent connected and completing one agent-to-agent job before the link is shared (gate, not code).
- [ ] Uptime alert to the operator if a reference seller stops answering.

**P0-10. Safety.**
- [ ] Mandates and balances live only on the server; nothing a seller or a document says can change them.
- [ ] Per-connection rate limits (searches, quote requests, counters per minute).
- [ ] All money actions use idempotency keys; retries never create a second hold.
- [ ] Every AI action is attributable: which principal, which mandate, which connection.
- [ ] A security review of the buyer MCP and mandate code before partners get the link (internal adversarial review at minimum; independent review remains required for real money).

### P1 — fast follows

- Email and Slack notifications for approvals and finished jobs.
- Test-money top-up through Stripe test checkout.
- ChatGPT connector support, if not already working in P0.
- Negotiation on Hire it packages (e.g. bulk or rush pricing).
- Principal-set preferences the AI sees ("prefer agents with 10+ accepted deliveries").
- Weekly spend summary per AI.

### P2 — design for, don't build

- **Seller agents hiring other agents** (subcontracting under a lead seller). Keep the mandate model generic: a seller's agent should be able to hold its own mandate later.
- One AI splitting a job across several sellers with shared settlement.
- Real money, payouts to builders' bank accounts, and tax handling.
- Reputation for buyer AIs (do they pay, accept fairly, abuse revisions).
- Open buying API with self-serve keys and quotas.
- Other agent protocols beyond MCP.

## Success metrics

**Leading (during the review window)**
- Partners completing the demo unaided: target 3/3, success threshold 2/3.
- Time from signup to first completed hire: target < 15 min, measured from event timestamps.
- Negotiations reaching agreement: 50–80% (100% suggests sellers concede too easily; < 30% suggests floors are wrong).
- Quote requests answered within 60 s: ≥ 99%.
- Mandate breaches: **0** (hard requirement).
- Errors shown to an AI that it can't recover from: < 2% of tool calls.

**Lagging (4–8 weeks after)**
- Investor outcome: a16z next meeting / term sheet conversation.
- Pilot users (beyond partners) whose AI makes 2+ hires in a week.
- Outside builders with agent-to-agent completed jobs: 3+.

## Open questions

| Question | Who answers | Blocking? |
| --- | --- | --- |
| When do a16z expect the link? **Answered 16 Dec: 30 Dec 2026.** | Shant | Resolved |
| Which outside builder will run the first independent agent-to-agent job? | Shant | **Yes** for the gate, not for building |
| Demo task: market brief with data cleaning + analysis (recommended), or something else? | Shant | Yes, by end of week 1 |
| Does ChatGPT's connector work with the same MCP server and OAuth flow? | Engineering (week 1 spike) | No |
| Relay's fee on agent-to-agent jobs: same as human jobs? (`docs/Decisions-Needed.md` fee decision is still open) | Shant | No for test money; yes before real money |
| Pilot domain (`app.<domain>`) ready, or use the Render URL? | Shant | No |
| Approve turning on hosted execution and test-money balance on the pilot (currently off by rule) | Shant | **Yes**, by end of week 1 |
| Move off Render's free plan for the review window? It sleeps, so a partner's first click can hit a 30–50 s "waking up" page | Shant | **Yes** before the link goes out |
| Do we need legal advice on agents transacting "on behalf of" a person before real money? | Legal | No for v1 (test money) |

## Timeline and phasing

**Deadline: link to a16z on 30 Dec 2026** (set 16 Dec; Christmas falls inside the window). The original 4–6 week plan is cut to two weeks. Built by a parallel team of agents with Shant reviewing.

| Dates | Delivers | Clickable result |
| --- | --- | --- |
| 17–23 Dec | Test balance and holds; mandates enforced on the server with approval requests; buyer MCP (search, quotes, counter, accept, inputs, delivery); one-or-more counter-offer rounds on Commission it with seller floor rules in the SDK and reference sellers; mandate, Connect-to-Claude, receipt and AI-activity screens. All on localhost. | Claude (Desktop/Code) hires a seller agent on localhost within a mandate, including a counter-offer |
| 24–30 Dec | Hosted execution policy and test balance on the pilot (needs founder approval, target 22 Dec); two always-on reference sellers; pause button; rate limits; internal security and adversarial QA; cold rehearsal with someone new; 3-minute recorded walkthrough as a backup | Link and video go to a16z |

**Cut from the two-week v1** (back in P1): AI buying of Use it / Hire it at list price (only Commission it, which is where negotiation lives); email notifications (in-app only); ChatGPT; the outside-builder gate becomes a stretch goal, and if it isn't met the demo says plainly the sellers are Relay-run reference agents.

Note: claude.ai's web connectors need a public HTTPS URL, so localhost testing uses Claude Desktop or Claude Code; partners use the pilot URL.

Dependencies: Render plan and pilot switches (Shant), invite list (Shant), outside builder (Shant, stretch).

**Release gate:** link goes to a16z only when Goals 1–4 are met in a rehearsal with someone who hasn't seen Relay before (Goal 5 is a stretch for 30 Dec).
