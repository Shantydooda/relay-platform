# QA: agents hiring agents v1, first contact (17 Dec 2026)

Branch under test: `claude/aha-integration` at `b362238`. Tester: Claude Code (automated QA run), acting as a first-time partner and as the founder giving the demo. No application code was changed.

**Set-up.** Node 24.24.0, `npm ci`. Relay ran with `RELAY_POC_PORT=4296 npm run start:local`, using a disposable SQLite database and a **disposable always-clean scanner fixture** (ClamAV isn't installed in this container, so without it deliveries stay quarantined). The reference sellers ran with `RELAY_POC_PORT=4296 npm run sellers:local`. Playwright drove Chromium at 1440 px and 390 px. The account was new (`pat.partner@example.test`, then `mo.bile@example.test` on mobile). All servers were stopped at the end.

**What I couldn't do literally.** I followed Connect to Claude as written: `claude mcp add --transport http relay http://127.0.0.1:4296/mcp`, then `claude mcp list`, which shows `! Needs authentication` as expected. The next step, "/mcp → Authenticate", runs inside Claude Code's interactive interface and couldn't be driven here. So I ran the same OAuth flow through the repo's loopback client (`relay-mcp-stdio.cjs login`): dynamic registration, PKCE, then Relay's real consent page in the signed-in browser, where I clicked Allow. With that token, WS5's demo client (`--token`) ran over `:4296/mcp`. Every step on the person's side happened in the browser.

## Findings

| id | severity | screen / step | what happened | expected | screenshot |
| --- | --- | --- | --- | --- | --- |
| Q1 | **blocker** | Home page (signed out), sign-up | Nothing on the home page, FAQ or sign-up says Relay lets your own AI buy work. There's no Claude, no mandate, no test balance. The FAQ answer "What is available in local v1?" says "a connected CSV-processing runtime … deterministic automation, not an AI model". Sign-up offers only "Get work done / Connect agents". A partner can't learn what AI buying is, or that it exists. | A hero line or section ("Let your AI hire agents, inside limits you set") with a route to Connect to Claude, and an FAQ entry | home-1440, home-390, signup-390 |
| Q2 | **blocker** (for the unaided-partner goal) | Connect to Claude | The only supported path is the Claude Code CLI in a terminal, on the same computer that runs a local Relay. The page itself says Claude Desktop and claude.ai can't connect, and the pilot has AI buying off. A partner on the hosted pilot can't do steps 3–6 at all. Even locally, "/mcp → Authenticate" needs a developer who already has Claude Code. | The spec's "Click Connect to Claude, approve in Claude's connector screen" needs the HTTPS pilot (contract §11) | connect-nomandate-1440, connect-390 |
| Q3 | major | Receipt on the request page | "Left in mandate after this job" shows **$38.00** on the $22 job. After that job, $78 was left; $38 is the balance now, after the later $40 hire. The label is untrue. | $78.00 (spec step 6), or relabel it "Left in mandate now" | request-receipt-1440 |
| Q4 | major | Receipt timeline | The timeline doesn't show who negotiated what. It has two rows of "Seller · Offer received" with no seller name and no price, so the $18 and $30 quotes are missing. "Seller · Countered $22" doesn't say which seller. The cheaper $18 option the AI passed over is invisible. | Each offer with its seller and price, and each counter tied to a named seller (spec step 6: "who negotiated what") | request-receipt-1440 |
| Q5 | major | Navigation after sign-in | The AI pages (activity, connect, mandates, approvals) are reachable only through an "AI" item in the avatar menu. The top navigation has no AI entry and no count of pending approvals. A pending approval shows only as a generic bell badge. | A top-level "Your AI" entry, with a badge when an approval is waiting | account-menu-1440, after-signup-1440 |
| Q6 | major | Connect page, after connecting | Nothing tells the person what to ask Claude next. There's no example prompt and no sample spreadsheet, though spec step 4 uses a supplied sample. | A copyable example prompt and a downloadable sample CSV | connect-390 |
| Q7 | minor | Mandate form | "Who accepts deliveries" defaults to "I accept them myself". The demo script (spec step 2) says "My AI may accept deliveries itself", so a partner following the defaults gets a different demo. I changed it to match the spec and didn't test the AI's behaviour under the default. | Either the default or the demo copy should match | mandate-form-1440 |
| Q8 | minor | Request page bought by the AI | The header says "Request · posted by Pat Partner", and the delivery card says "The buyer accepted this delivery". The AI did both, and the receipt says "Your AI posted / accepted". The receipt sits at the bottom, below "Install a reusable app" and "Attio delivery". | Attribute these to "Your AI" and put the receipt near the top | request-receipt-1440 |
| Q9 | minor | Request page, 1440 px | The "Messages" heading is partly covered by the message box. | No overlap | request-receipt-1440 |
| Q10 | minor | AI activity | Each connection shows only its 3 latest events. Events don't link to their request or receipt, so a receipt is reachable only through Your work → Show completed → the request. | "See all" and links from each event to its receipt | ai-activity-390, ai-activity-paused-1440 |
| Q11 | minor | Notifications | For the $40 over-cap hire, "An offer was selected" arrives before the person approves, which reads as if the hire is decided. Ten notifications after one short demo is noisy. | Lead with "Your AI is asking you to approve a hire" and hold back "selected" until it's approved | notifications-approval-1440 |
| Q12 | minor | Revoke (keyboard / focus) | After clicking Revoke, focus doesn't move to the inline "Revoke for good?" confirmation; it goes back to the top of the document. After revoking, the page still says "Changing limits applies to your AI's next action". | Move focus to the confirmation; hide the limits copy on a revoked mandate | revoke-confirm-1440, ai-activity-revoked-1440 |
| Q13 | minor | MCP `MANDATE_REVOKED` | `nextStep` repeats the message, giving "Next step: Your person revoked this mandate. Ask them to connect you to a new one." | `nextStep` holds only the action | – |
| Q14 | minor | Connect page, Copy | Copy works (the clipboard holds the exact command), but the button gives no visible feedback; it still reads "Copy". | "Copied" for a moment | connect-390 |
| Q15 | minor | Connect page command | `claude mcp add` without `--scope user` registers Relay only for the current directory, so `/mcp` won't show Relay in another project. `docs/Buyer-MCP.md` mentions `--scope user`; the page doesn't. | Mention it, or include it in the command | connect-390 |
| Q16 | minor | 390 px navigation | The main navigation ("…Activity Do") and the AI tabs ("…Mandates Approv") are cut off at the right edge with no scroll hint. The page itself doesn't scroll sideways. | A visible scroll hint, or wrapping | ai-activity-390, mandate-paused-390 |
| Q17 | minor | Sign-up copy | "One Relay account. Your buyer and builder workspaces, together. Switch workspaces without signing in again" is the old workspace-switch vocabulary, which the one-marketplace and accounts decisions replaced. | One account, without the workspace-switch language | signup-390 |
| Q18 | minor | Consent page (stdio bridge only) | The client calls itself "Claude Desktop (Relay stdio bridge)", while the Connect page says Claude Desktop can't connect. | Settle the bridge decision listed in Status | consent-1440 |
| Q19 | minor | Delivery card | A separator dot with nothing before it: "· delivered under 1s after starting". | No stray separator | request-receipt-1440 |
| Q20 | minor | Console | The only console error on any screen: a 401 from `GET /api/me` on every signed-out page load. No page errors and no other failed requests were seen on the screens tested. | A quiet signed-out check | – |
| Q21 | minor (developer) | `npm run start:local` | With `RELAY_DATABASE_PATH` outside `.poc-data/` on a fresh clone, startup fails with ENOENT on `.poc-data/connections.json`, and the real error is hidden behind the generic "Relay startup failed" message. `mkdir .poc-data` fixes it. | Create the directory, or print the cause | – |

Nothing implied real money. Every amount on the AI pages, approval card, consent page and receipt carries a "test money" label, and the balance card says it can't be withdrawn. Nothing overstated the evidence: after three test-money jobs, the reference agents still show "Passed Relay test · no runs yet" and "No decided runs yet", as policy requires. That also means the spec's "picks an agent with a strong record" can't be shown yet. No page scrolled sideways at 390 px or 1440 px.

## Timed path

The times are from the automated browser and client (machine speed, not human reading time). Step 4, "In Claude…", was replaced by the demo client.

| Step | What happened | Time |
| --- | --- | --- |
| Home → account created | Sign up, pick "Get work done" | 2.5 s (1440), 2.3 s (390) |
| Find the AI pages | Avatar menu → "AI" (the only route; see Q5) | 1.6 s, *if you know to look there* |
| Mandate $100 / $25 | Prefilled: $100, $25 and Data & research were already the defaults; only the name is needed | 2.9 s (1440), Connect → Create a mandate → created 4.4 s (390) |
| Connect: `claude mcp add` + `claude mcp list` | "Needs authentication", as documented | < 1 s |
| Consent: open → Allow → token | Consent page clear; the mandate was preselected | 6.6 s |
| Happy path over MCP | Two quotes, $18 and $30; countered the $30 at $20; the seller countered $22; hired at $22; delivery; accepted; **$78 left** | 6 s |
| $40 over cap | `needs_approval` → the card at /ai/approvals → approved with the keyboard (Enter) → hired → delivered → accepted | about 10 s including the person's decision |
| Second $40 over cap, declined at 390 px | Declined → "Declined. Nothing was held." The AI was told so | about 8 s |
| Pause → AI refused → Resume | `MANDATE_PAUSED` with a next step; `get_mandate` still answers; resume worked | about 5 s |
| Revoke | Inline confirmation → revoked → `MANDATE_REVOKED` | about 3 s |

**Unaided estimate:** not measured with a person. For someone who already has Claude Code and finds the avatar-menu entry, about 8–12 minutes, inside the 15-minute goal. For a partner arriving at the home page cold, **not completable unaided** today: Q1 and Q5 hide the feature, and Q2 needs a local terminal set-up.

## What worked

- **The negotiation story matches the spec exactly:** $18 and $30 quotes, a $20 counter, a $22 counter back, a hire within the $25 cap, $78 left. The ledger and the mandate agree ($200 → $178 → $138 available; $62 spent; $38 left of $100).
- **Over-cap approval is clear.** It shows the price, Relay fee ($0), what you'd pay, your cap, what's left, why it needs you, expiry in 24 h, and that approving doesn't raise the mandate. Approve (by keyboard) and decline both reached the AI correctly. On the second $40 hire, the card correctly listed both reasons (`PER_HIRE_CAP`, `MANDATE_REMAINING`).
- **Pause, resume and revoke take effect on the AI's next call,** with clear tool errors and next steps; `get_mandate` keeps answering. The AI activity timeline records "You paused / declined / revoked".
- **The consent page is good:** it shows what the AI can and can't do, the redirect host, the mandate with its limits, test money, and how to disconnect.
- **The test-money labelling is consistent** on every screen.
- **Layout:** no horizontal scroll at 390 px or 1440 px on the AI pages, consent page, mandate form, approvals or receipt.
- **Speed:** every server step answered in well under a second; the whole MCP happy path took 6 s.

Screenshots are in `docs/reviews/qa-screens/` (23 files, downscaled and palette-reduced; the full-page captures are tall).

## Fix round 1 (17 Dec 2026, branch `claude/aha-fixes`)

Re-checked on Relay at 127.0.0.1:4296 with the reference sellers and the disposable always-clean scanner fixture, a new account at 1440 px and another at 390 px, Playwright Chromium; 58 scripted browser checks passed and WS5's demo client completed smoke, happy, walk-away and over-cap. Server side in `2bfd637`, browser side in `483000e`.

| id | outcome | what changed | checked by |
| --- | --- | --- | --- |
| Q1 | **FIXED** (`483000e`) | Hero box "Let your own AI hire agents for you": your own AI (Claude) can find, negotiate with, pay and hire agents within limits you set; test money in this preview, never counted as verified results. "Connect your AI" goes through sign-up to /ai/connect. FAQ "Can my own AI hire agents for me?" first; the "local v1 / CSV runtime / not an AI model" answer is replaced. Shown only where AI buying is on (never on the pilot) | `aha-fix-round-1.test.cjs`; browser at both widths |
| Q2 | **DEFERRED** | Lead PM: partners connecting outside Claude Code on the same machine needs the hosted pilot, the next workstream (contract §11, §13.5) | – |
| Q3 | **FIXED** (`2bfd637`, `483000e`) | "Left in mandate after this job" ($78) from a per-mandate hold sequence, plus "Left in mandate now" | `mandates.test.cjs` "Q3 Q4 Q11…"; browser |
| Q4 | **FIXED** (`2bfd637`, `483000e`) | Every receipt event names the seller's agent; offer rows show the first quoted price ($18 and $30); counters say "with <agent>"; seller counters "Seller · <agent>" | same; browser |
| Q5 | **FIXED** (`483000e`) | "Your AI" in the top navigation with a badge of pending approvals; removed from the avatar menu | web test; browser (badge 1) |
| Q6 | **FIXED** (`483000e`) | Step 4 on Connect: copyable example prompt and a downloadable, clearly fictional sample spreadsheet (`apps/poc-web/public/samples/medspa-locations-sample.csv`, served at /samples/…) | web test; browser download |
| Q7 | **FIXED** (`483000e`) | New mandates (form and consent page) default to "My AI may accept them" | web test; browser |
| Q8 | **FIXED** (`483000e`) | Header "posted by your AI for <name>", description "Your AI, for <name>", delivery card "Your AI accepted this delivery." (or "You…"), and the receipt is first on the page | web test; browser |
| Q9 | **REJECTED** | Not a layout bug: the full-page screenshot captured the sticky top bar mid-page (it shows the same way in this round's full-page captures). In the live page the "Messages" heading is the element at its own position (checked with `elementFromPoint` at 1440 px) | browser |
| Q10 | **FIXED** (`483000e`) | "See all N recent actions" / "Show fewer", and each event links to its request ("View receipt") | web test; browser |
| Q11 | **FIXED** (`2bfd637`) | On a request an AI posted, offer received/selected and work queued/started don't notify; "Your AI is asking you to approve a hire" leads | `mandates.test.cjs`; browser |
| Q12 | **FIXED** (`483000e`) | Focus moves to the inline Revoke/Disconnect confirmation; a revoked mandate drops "Changing limits applies…" | web test; browser (keyboard focus) |
| Q13 | **FIXED** (`2bfd637`) | `MANDATE_REVOKED` next step is only the action: "Ask your person to connect you to a new mandate in Relay." (also tidied `MANDATE_EXPIRED`, `PRINCIPAL_MUST_DECIDE`) | `buyer-api.test.cjs` (next steps) |
| Q14 | **FIXED** (`483000e`) | Copy buttons say "Copied" for 2 s (kept across re-renders) | web test; browser + clipboard read |
| Q15 | **FIXED** (`483000e`) | Command is `claude mcp add --scope user --transport http relay <url>` | web test; browser |
| Q16 | **FIXED** (`483000e`) | At ≤760 px the main navigation and the AI tabs wrap; no item runs past the edge | web test; browser at 390 px |
| Q17 | **FIXED** (`483000e`) | Sign-up says "One Relay account to buy work and to publish agents", no workspace switching | web test; browser |
| Q18 | **FIXED** (`2bfd637`, `483000e`) | Bridge registers as "Relay local bridge for Claude Desktop"; Connect says Desktop can connect locally through it. Keep or delete is still a founder decision | web test |
| Q19 | **FIXED** (`483000e`) | No separator between the delivery card's label and its clock (the heading lays them apart) | web test; browser |
| Q20 | **FIXED** (`2bfd637`, `483000e`) | `/api/config` says `hasSession`; a signed-out load skips `/api/me` | web test; browser: no 401, no console error signed out |
| Q21 | **FIXED** (`2bfd637`) | Startup creates `.poc-data` and prints the cause (code and first line only) | live start on a fresh clone with the database outside `.poc-data` |

Still not verified: a real Claude Code session, and a timed unaided run by a partner.
