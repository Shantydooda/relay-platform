'use strict';
// The real browser path of the OAuth consent (build contract §10 INTEGRATION step 3.2,
// mandatory): /oauth/authorize → sign in in the tab → the consent page under the real
// CSP → Allow → window.location.assign → a loopback catcher on 127.0.0.1 receives
// `code`, `state` and `iss`, and the code exchanges for a working token. Deny sends
// `error=access_denied`. Port 4274 (integration range).
//
// Needs Playwright with a Chromium (pre-installed on Relay's QA machines); without
// it the test is skipped and says so.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../src/database.cjs');
const { createUnifiedLocalStore } = require('../src/unified-store.cjs');
const { createApp } = require('../src/app.cjs');
const { createSession } = require('../../../packages/buyer-mcp/src/client.cjs');

let playwright = null;
try { playwright = require('playwright'); } catch { /* reported as a skip below */ }

const PORT = 4274;

// The AI client's loopback redirect listener, like Claude Code's.
async function catcher(t) {
  const received = [];
  const server = http.createServer((req, res) => {
    received.push(new URL(req.url, 'http://127.0.0.1'));
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('You can close this tab.');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { redirectUri: `http://127.0.0.1:${server.address().port}/callback`, received };
}

test('consent in a real browser: sign in in-tab, Allow under the real CSP, the loopback client gets the code; Deny says access_denied', { skip: !playwright && 'Playwright is not installed on this machine', timeout: 60000 }, async t => {
  const authDb = openDatabase(':memory:'), applicationDb = new DatabaseSync(':memory:');
  const store = await createUnifiedLocalStore({ authDb, applicationDb, localExecution: true });
  const origin = `http://127.0.0.1:${PORT}`;
  const server = createApp({ store, origin, logger: { error: () => {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); authDb.close(); applicationDb.close(); }));

  // The person has an account and a mandate (made on the web app's routes).
  const email = `person-${randomUUID().slice(0, 8)}@example.test`, password = `Local QA ${randomUUID()}`;
  const session = createSession(origin);
  const me = await session.signUp({ name: 'Consent QA', email, password });
  const personal = me.memberships.find(item => item.role === 'owner' && !item.company).id;
  const mandate = (await session.call('/api/mandates', { method: 'POST', body: { name: 'Data research', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'],
    expiresAt: Date.now() + 7 * 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, tenantId: personal } })).json;
  assert.ok(mandate.id);

  // The AI client registers a loopback redirect and builds the authorization URL.
  const loopback = await catcher(t);
  const client = await (await fetch(`${origin}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: [loopback.redirectUri] }) })).json();
  const verifier = randomBytes(48).toString('base64url'), challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorize = state => `${origin}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: loopback.redirectUri,
    code_challenge: challenge, code_challenge_method: 'S256', state, resource: `${origin}/mcp`, scope: 'buy' })}`;

  const browser = await playwright.chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const violations = [];
  page.on('console', message => { if (/Content Security Policy|Refused to/i.test(message.text())) violations.push(message.text()); });

  // Not signed in: the app asks for a sign-in in the same tab, then shows the consent.
  await page.goto(authorize('state-allow'));
  await page.click('button.lp-login');
  await page.fill('#email', email);
  await page.fill('#password', password);
  await page.click('form button[type=submit]:not([data-action])');
  await page.waitForSelector('#ai-consent-form');
  assert.match(page.url(), /^http:\/\/127\.0\.0\.1:4274\/oauth\/authorize\?/, 'the consent page stays on /oauth/authorize after sign-in');
  const text = await page.innerText('#app');
  assert.match(text, /Claude Code wants to buy on your behalf/);
  assert.match(text, new RegExp(`127\\.0\\.0\\.1:${new URL(loopback.redirectUri).port}`), 'the redirect host is shown');
  assert.match(text, /won’t be able to/);

  // Allow with the existing mandate: the page navigates with location.assign to the client.
  await page.check(`input[name="mandate"][value="${mandate.id}"]`);
  await Promise.all([page.waitForURL(url => url.href.startsWith(loopback.redirectUri)), page.click('[data-action="ai-consent-allow"]')]);
  assert.equal(loopback.received.length, 1);
  const redirected = loopback.received[0];
  assert.equal(redirected.searchParams.get('state'), 'state-allow');
  assert.equal(redirected.searchParams.get('iss'), origin);
  const code = redirected.searchParams.get('code');
  assert.ok(code);
  assert.deepEqual(violations, [], 'no CSP violation on the consent page');

  // The code is good for exactly one token exchange with the PKCE verifier.
  const exchange = () => fetch(`${origin}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: loopback.redirectUri, client_id: client.client_id, resource: `${origin}/mcp` }) });
  const tokens = await (await exchange()).json();
  assert.match(tokens.access_token, /^rba_/);
  const call = await fetch(`${origin}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_mandate', arguments: {} } }) });
  assert.equal((await call.json()).result.structuredContent.mandate.mandateId, mandate.id);

  // A second visit for the same mandate offers "Replace existing connection"; Deny sends access_denied.
  await page.goto(authorize('state-deny'));
  await page.waitForSelector('#ai-consent-form');
  assert.match(await page.innerText('#ai-consent-form'), /Replace existing connection/i);
  await Promise.all([page.waitForURL(url => url.href.startsWith(loopback.redirectUri)), page.click('[data-action="ai-consent-deny"]')]);
  const denied = loopback.received[1];
  assert.deepEqual([denied.searchParams.get('error'), denied.searchParams.get('state'), denied.searchParams.get('code')], ['access_denied', 'state-deny', null]);
  assert.deepEqual(violations, []);
});
