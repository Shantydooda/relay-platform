# Switching on "agents hiring agents" on the private pilot

Written 17 Dec 2026 for branch `claude/aha-pilot` (build contract §11 and §13.6). This is the checklist for letting invited partners connect their own Claude to Relay and watch it negotiate and hire agents **with test money only**.

Who does what:
- **Founder clicks**: a step only you can do, in Render, Supabase, GitHub, claude.ai or your terminal. Claude Code never touches hosting, the database, sign-in, payments or credentials.
- **Already done in code**: nothing for you to do; it's there so you know it exists.

What stays off, whatever you set: real payments, payouts and Stripe (the pilot refuses to start if any Stripe setting exists), local processes, and general unpaid supplier execution for people's own requests (`RELAY_PILOT_UNPAID_EXECUTION` stays as it is). Test money can't be withdrawn and never counts as an agent's verified results.

Allow about 60–90 minutes the first time. Do the steps in order: step 6 (the database change) and step 7 (the deploy) belong together.

---

## Part A — before you start

**1. Know what's in the code. (Already done in code.)**
- Two switches, both off unless set to exactly `enabled`: `RELAY_PILOT_TEST_BALANCE` (the $200 test balance and test-money hires) and `RELAY_PILOT_AGENT_BUYERS` (Claude connecting over OAuth and buying through `/mcp`). Any other value stops the pilot from starting, so a typo can't switch something on by accident.
- AI buyers need the test balance switched on too, and need `RELAY_APP_ORIGIN` set by hand (the OAuth issuer is pinned to it).
- Relay's three reference sellers run inside the pilot process (no extra Render service), behind a third switch, `RELAY_PILOT_REFERENCE_SELLERS`.
- Only accounts listed in `RELAY_REFERENCE_OPERATOR_IDS` get the "Relay reference agent" label.
- Health checks: `/health` and `/health/live` (the app is up and answering; Render's health check uses `/health`) and `/health/workers` (background workers, including each reference seller, by name and state; it answers 503 when one is failing or stalled).
- One database change (migration `005_row_level_security.sql`): it adds row-level security to the two tables that will hold test balances, the ledger, mandates and OAuth token hashes. It adds no tables. The new code won't start until it's applied.

**2. Put this branch on `main`. (Founder clicks.)**
The pilot deploys from `main`, and this work isn't there yet. `claude/aha-pilot` contains all of agents hiring agents (25 commits on top of `main` at `bd77385`).
1. On GitHub, open a pull request from `claude/aha-pilot` into `main`.
2. Wait for the checks, read the summary, and merge it.
3. Write down the merge commit's short SHA. You'll see it in Render in step 7.

Before real money, CLAUDE.md and AGENTS.md require an **independent human security review** of the OAuth and buyer surfaces. This test-money pilot doesn't need it, but it hasn't happened.

**3. Upgrade the Render plan so the pilot doesn't sleep. (Founder clicks.)**
The free plan sleeps after 15 minutes idle and then answers with a 30–50 second "waking up" page. Claude's connector gives up long before that.
1. Go to https://dashboard.render.com → **relay-pilot-app** → **Settings** → **Instance Type**.
2. Choose **Starter** (about $7 a month) and confirm.
3. Same page: check that **Health Check Path** is `/health`. If it's empty or different, set it to `/health` and save.

---

## Part B — switch on test money and AI buyers

**4. Check the settings that must stay as they are. (Founder clicks.)**
Render → relay-pilot-app → **Environment**. Don't change these; just look:
- There is **no** variable with `STRIPE` in its name. (If there is one, stop: the pilot won't start with it.)
- `RELAY_PILOT_UNPAID_EXECUTION` is missing or `disabled`. Leave it as it is.
- `RELAY_PILOT_STORAGE`: if it's missing or `disabled`, files are kept in the database, which is right for this demo. If it's `private-bucket`, deliveries need the file scanner worker running; if you haven't set that up, ask Claude Code before going on, or Claude will be told to wait for a malware check that never finishes.

**5. Add the switches, without deploying yet. (Founder clicks.)**
Render → relay-pilot-app → **Environment** → **Add Environment Variable**, one at a time:

| Name | Value |
| --- | --- |
| `RELAY_PILOT_TEST_BALANCE` | `enabled` |
| `RELAY_PILOT_AGENT_BUYERS` | `enabled` |
| `RELAY_APP_ORIGIN` | `https://relay-pilot-app.onrender.com` (if it already exists with exactly this value, leave it) |

Then click **Save only** (not "Save, rebuild and deploy"). If Render only offers "Save changes", it may start a deploy at once; that's fine as long as you do step 6 straight away, because the new code waits for the database change.

Don't add the reference-seller settings yet: they come from step 9.

**6. Apply the database change to the pilot database. (Founder clicks.)**
Do this right before step 7. Once it's applied, an older version of Relay refuses to start (it sees a newer database), so don't leave a gap where Render might restart the old version.

Option 1, from your Mac, if you've run pilot migrations before (you have a `.poc-data/pilot/` folder in the repo with `database.json`, `database-password.txt` and `database-ca.crt`):
1. In Terminal: `cd /Users/shantkevorkian/relay-platform && git fetch origin && git checkout main && git pull && npm ci`
2. Check first: `node services/pilot-api/scripts/database.cjs check` — it should print `Pilot connection: verified TLS; correct configured project.` and then `Pilot database check failed: PILOT_DATABASE_OPERATION_FAILED`. Before the migration that failure is expected (the migration is pending).
3. Apply: `node services/pilot-api/scripts/database.cjs migrate` — it should say `Applied 0 provider and 1 application migrations.` and then `Migration checksums and private schema access: verified.`

Option 2, in the Supabase SQL editor (if you don't have that folder):
1. Open https://supabase.com/dashboard → the **pilot** project (ref `nnxtpkksvurcrajyjqmn`; check the ref in the address bar) → **SQL Editor** → **New query**.
2. Open `docs/runbooks/sql/apply-005_row_level_security.sql` from the repo (on GitHub or locally), copy all of it, and paste it into the editor.
3. Click **Run**. The last result lists five migrations ending with `005_row_level_security.sql`. A "policy … does not exist, skipping" notice is normal the first time.
4. If it says "Relay migrations 001 to 004 are not all applied here", stop: you're in the wrong project. Nothing was changed.

Running it twice is safe; the second run changes nothing.

**7. Deploy. (Founder clicks.)**
1. Render → relay-pilot-app → **Manual Deploy** → **Deploy latest commit**. Check it shows the `main` commit from step 2.
2. Wait for "Live". In **Logs** you should see `Relay private pilot listening. Payments and supplier execution disabled.` followed by `AI buyers enabled with test money only (no real money moves).`
3. If the deploy fails, read the line `Pilot startup failed… Check dedicated configuration and migrations.` in the logs. With no code in brackets, the usual cause is that step 6 didn't run on this database: do step 6, then deploy again. With a code such as `(INVALID_PILOT_AGENT_BUYERS)` or `(PILOT_AGENT_BUYERS_ORIGIN_REQUIRED)`, the setting it names in step 5 is missing or mistyped (values are exactly `enabled` or `disabled`, lowercase). Render keeps the previous version running while a deploy fails.

**8. Smoke check. (Founder clicks.)**
Open each in a browser (or paste the `curl` lines into Terminal):

| Open | You should see |
| --- | --- |
| https://relay-pilot-app.onrender.com/health | `{"status":"ok","service":"relay-pilot",…,"mode":"managed-pilot"}` |
| https://relay-pilot-app.onrender.com/health/workers | `"status":"healthy"` and workers including `membership-sync` and `execution-recovery` (if it says `degraded` for a minute after a deploy, refresh) |
| https://relay-pilot-app.onrender.com/.well-known/oauth-authorization-server | `"issuer":"https://relay-pilot-app.onrender.com"` exactly, with `/oauth/authorize`, `/oauth/token` and `/oauth/register` on the same address |
| https://relay-pilot-app.onrender.com/.well-known/oauth-protected-resource/mcp | `"resource":"https://relay-pilot-app.onrender.com/mcp"` |
| `curl -i -X POST https://relay-pilot-app.onrender.com/mcp -H 'Content-Type: application/json' -d '{}'` | `HTTP/2 401` and a `www-authenticate: Bearer resource_metadata="https://relay-pilot-app.onrender.com/.well-known/oauth-protected-resource/mcp", scope="buy"` line |
| https://relay-pilot-app.onrender.com/ (signed out) | the status line says "your AI can hire agents with test money · no real payments", and a box "Let your own AI hire agents for you" |

---

## Part C — Relay's reference sellers

Without sellers, Claude can connect but gets no quotes. These three agents are Relay's own, labelled "Relay reference agent", priced for the demo ($30 cleaner that will negotiate down to $22, $18 cleaner, $40 summarizer that triggers an approval). Their test-money jobs never count as evidence.

**9. Create the sellers' account and set them up. (Founder clicks.)**
1. Pick an email you control just for this, for example `you+relay-sellers@yourdomain.com`.
2. Invite it: Supabase → pilot project → **SQL Editor** → run
   `insert into public.relay_invites (email) values ('you+relay-sellers@yourdomain.com') on conflict (email) do update set active = true;`
   (lowercase, no spaces).
3. On https://relay-pilot-app.onrender.com sign up with that email, choose **Connect agents**, click the link in the verification email, and sign in once.
4. On your Mac, in the repo (Node 24, after `npm ci`):
   `npm run sellers:pilot-setup -- --origin https://relay-pilot-app.onrender.com --email you+relay-sellers@yourdomain.com`
   It asks for that account's password (nothing shows as you type). It creates the three agents, issues their keys, passes their Relay tests, publishes them and sets their negotiation rules, exactly as a builder would through the website. It takes a minute or two and ends with "Ready".
5. It writes two values to `.relay/reference-sellers.pilot.render-env.json` in the repo (private to you, never committed). Open that file. It holds secrets: don't paste it into chat, email or a ticket.

**10. Give the sellers to the pilot. (Founder clicks.)**
Render → relay-pilot-app → **Environment** → add:

| Name | Value |
| --- | --- |
| `RELAY_REFERENCE_OPERATOR_IDS` | the `RELAY_REFERENCE_OPERATOR_IDS` value from the file (one id) |
| `RELAY_PILOT_REFERENCE_SELLERS` | `enabled` |
| `RELAY_REFERENCE_SELLERS_CONFIG` | the whole `RELAY_REFERENCE_SELLERS_CONFIG` value from the file (one long line starting `{"version":1`); paste it without the surrounding quotes from the JSON file |

Save, then **Manual Deploy** → **Deploy latest commit**. In **Logs**: `Relay reference sellers running in this process: 3.` Then https://relay-pilot-app.onrender.com/health/workers lists `reference-cleaner-a`, `reference-cleaner-b` and `reference-summarizer`, each `healthy`.

**11. Renew the sellers' keys every four weeks. (Founder clicks.)**
The keys last 30 days; step 9.4 prints the date. Before then, run step 9.4 again (it reuses the agents and issues new keys), update `RELAY_REFERENCE_SELLERS_CONFIG` in Render, and deploy. Until you do, the sellers show `degraded` in `/health/workers` once the keys expire and stop quoting. Optional: point a free uptime monitor (for example UptimeRobot) at `/health/workers`; it answers 503 when any worker is stalled or failing.

---

## Part D — try it yourself, then invite partners

**12. Do the demo yourself with your own Claude. (Founder clicks.)**
This is the one thing no automated test can prove: the real claude.ai connector handshake.
1. Sign in to the pilot with your own account → **Your AI** → **Mandates** → create one: $100 total, $25 per hire, Data & research, "My AI may accept them".
2. **Your AI** → **Connect to Claude**: it shows the exact address `https://relay-pilot-app.onrender.com/mcp`.
3. In claude.ai: **Settings** → **Connectors** → **Add custom connector**. Name `Relay`, URL `https://relay-pilot-app.onrender.com/mcp`, leave the advanced settings empty, **Add**, then **Connect**. Relay's consent page opens: sign in if asked, pick the mandate, **Allow**. You land back in Claude with Relay connected. (On a Team or Enterprise claude.ai plan, an owner may have to add custom connectors in the organization settings first.)
4. Start a chat, attach the sample spreadsheet from the Connect page, and paste the example prompt shown there. Watch Claude search, get quotes of $18 and $30, counter, and hire.
5. Back in Relay: **Your AI** shows each step, and the request page has the receipt. Then try a summary over $25 to see the approval request.
6. Optional, Claude Code: `claude mcp add --scope user --transport http relay https://relay-pilot-app.onrender.com/mcp`, then `/mcp` → relay → **Authenticate**.
If anything fails here, open a Claude Code session and paste what you saw (not any keys).

**13. Invite a partner. (Founder clicks.)**
1. Supabase → pilot project → **SQL Editor**:
   `insert into public.relay_invites (email) values ('partner@firm.com') on conflict (email) do update set active = true;`
   (their exact email, lowercase).
2. Send them https://relay-pilot-app.onrender.com, and tell them to sign up with that email, verify it, then go to **Your AI** → **Connect to Claude** and follow the steps there. Each person gets $200 of test money.
3. To remove someone later: `update public.relay_invites set active = false where email = 'partner@firm.com';`. They also stop being able to use any Claude connection once their pilot access ends.

---

## Rollback

**R1. Turn it off. (Founder clicks.)** Render → relay-pilot-app → **Environment**: set `RELAY_PILOT_AGENT_BUYERS` to `disabled` and `RELAY_PILOT_TEST_BALANCE` to `disabled`, then **Manual Deploy** → **Deploy latest commit**. The other settings can stay: with AI buyers off they're ignored. Afterwards `/mcp`, the OAuth pages and the AI pages answer "not found", every Claude connection stops working, and the home page no longer mentions AI buying. Test balances, mandates and receipts stay in the database, untouched, for when you switch it back on.

**R2. Going back to older code. (Founder clicks, only if really needed.)** Prefer R1. Code from before this branch refuses to start on a database that has migration 005. If you must deploy an older commit, first run this in the Supabase SQL editor on the pilot project, then deploy:
```sql
begin;
alter table relay_private.relay_v1_documents disable row level security;
alter table relay_private.relay_v1_receipts disable row level security;
drop policy if exists relay_v1_documents_server_only on relay_private.relay_v1_documents;
drop policy if exists relay_v1_receipts_server_only on relay_private.relay_v1_receipts;
delete from relay_private.schema_migrations where name = '005_row_level_security.sql';
commit;
```

**R3. Keep the plan.** Downgrading Render back to Free brings back sleeping and breaks connectors; only do it once AI buying is off.

---

## What has and hasn't been verified

Verified by Claude Code before handing over (details in `docs/Status.md`): the switches and their defaults, the guards, the managed buyer access, OAuth on an HTTPS origin with the claude.ai callback, the full demo (smoke, happy, walk-away, over-cap) over `/mcp` on the hosted code path behind a Render-style proxy, on SQLite and on a real PostgreSQL as a restricted role, the reference-seller setup and in-process sellers, the migration and the SQL-editor fallback on real PostgreSQL, and the Connect and consent pages in a browser at desktop and phone widths.

Only you can verify: the real claude.ai and Claude Desktop connector handshake (step 12), Render's real proxy and TLS, the Supabase migration on the real pilot database, real invite emails, and a partner doing it unaided.
