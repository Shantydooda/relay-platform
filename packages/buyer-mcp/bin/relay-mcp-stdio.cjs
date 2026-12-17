#!/usr/bin/env node
'use strict';

// A small stdio bridge so Claude Desktop (which launches local MCP servers as
// processes speaking newline-delimited JSON-RPC on stdin/stdout) can use a Relay
// running on this computer. It holds no rules: each message is forwarded as-is
// to POST <origin>/mcp with the bearer token, and the answer is written back.
//
//   1. Once, in a terminal:   node packages/buyer-mcp/bin/relay-mcp-stdio.cjs login --origin http://127.0.0.1:4180
//      It registers as a public loopback client, prints Relay's consent URL, waits
//      for the redirect on 127.0.0.1, exchanges the code (PKCE S256) and saves the
//      tokens to ~/.relay/mcp-127.0.0.1-4180.json (mode 0600).
//   2. Claude Desktop runs:   node packages/buyer-mcp/bin/relay-mcp-stdio.cjs --origin http://127.0.0.1:4180
//      It refreshes the access token before it expires (refresh tokens rotate) and
//      once more on a 401. When signing in again is needed, every request answers a
//      JSON-RPC error that says to run `login`.
//
// Local only: the origin must be http://127.0.0.1:<port>. Logs go to stderr; stdout
// carries only protocol messages. Not part of the server; no runtime dependencies.

const { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } = require('node:fs');
const { homedir } = require('node:os');
const { dirname, join } = require('node:path');
const { createInterface } = require('node:readline');
const { randomBytes } = require('node:crypto');
const client = require('../src/client.cjs');

const REFRESH_MARGIN_MS = 120000;

function localOrigin(value) {
  const url = new URL(value || 'http://127.0.0.1:4180');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search) {
    throw new client.RelayClientError('The stdio bridge is for a local Relay only: use --origin http://127.0.0.1:<port>.');
  }
  return url.origin;
}
function defaultCredentialsPath(origin) {
  const url = new URL(origin);
  return join(homedir(), '.relay', `mcp-${url.hostname}-${url.port}.json`);
}
function readCredentials(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}
// Written atomically and readable by this user only: it holds a refresh token.
function writeCredentials(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

async function login({ origin, credentialsPath = defaultCredentialsPath(origin), openUrl, log = message => process.stderr.write(`${message}\n`) }) {
  const { resource, server } = await client.discover(`${origin}/mcp`);
  const listener = await client.loopbackListener();
  try {
    const registered = await client.register(server, { redirectUri: listener.redirectUri, clientName: 'Relay local bridge for Claude Desktop' });
    const { verifier, challenge } = client.pkce();
    const state = randomBytes(16).toString('base64url');
    const url = client.authorizationUrl(server, { clientId: registered.client_id, redirectUri: listener.redirectUri, challenge, state, resource: resource.resource });
    log(`Open this address in the browser where you are signed in to Relay, choose a mandate and click Allow:\n\n  ${url}\n`);
    if (openUrl) await openUrl(url);
    const redirected = await listener.received;
    const code = client.codeFromRedirect(redirected, { state, issuer: server.issuer });
    const tokens = await client.exchangeCode(server, { code, verifier, redirectUri: listener.redirectUri, clientId: registered.client_id, resource: resource.resource });
    writeCredentials(credentialsPath, { origin, clientId: registered.client_id, tokenEndpoint: server.token_endpoint, tokens });
    log(`Connected. Saved the tokens to ${credentialsPath}. Claude Desktop can now start the bridge.`);
    return { credentialsPath, clientId: registered.client_id };
  } finally {
    listener.close();
  }
}

// The forwarding loop. input/output are streams (process.stdin/stdout by default).
function createBridge({ origin, credentialsPath = defaultCredentialsPath(origin), log = message => process.stderr.write(`${message}\n`), now = Date.now }) {
  let credentials = readCredentials(credentialsPath);
  let refreshing = null;
  const LOGIN = `Relay is not connected. In a terminal, run: node packages/buyer-mcp/bin/relay-mcp-stdio.cjs login --origin ${origin}`;

  async function refresh() {
    if (!credentials?.tokens?.refresh_token) throw new client.RelayClientError(LOGIN);
    refreshing ||= client.refreshTokens({ token_endpoint: credentials.tokenEndpoint }, { refreshToken: credentials.tokens.refresh_token, clientId: credentials.clientId })
      .then(tokens => { credentials = { ...credentials, tokens }; writeCredentials(credentialsPath, credentials); log('Refreshed the Relay access token.'); })
      .catch(failure => { credentials = null; throw new client.RelayClientError(`${LOGIN} (${failure.oauthError || failure.message})`); })
      .finally(() => { refreshing = null; });
    return refreshing;
  }
  async function token() {
    if (!credentials) credentials = readCredentials(credentialsPath);
    if (!credentials?.tokens?.access_token) throw new client.RelayClientError(LOGIN);
    const expiresAt = (credentials.tokens.obtainedAt || 0) + (credentials.tokens.expires_in || 0) * 1000;
    if (expiresAt - now() < REFRESH_MARGIN_MS) await refresh();
    return credentials.tokens.access_token;
  }
  async function forward(message) {
    const post = async () => client.request(`${origin}/mcp`, { method: 'POST', body: JSON.stringify(message),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${await token()}` } });
    let response = await post();
    if (response.status === 401) { await refresh(); response = await post(); }
    return response;
  }
  // One line in, at most one line out.
  async function handleLine(line) {
    if (!line.trim()) return null;
    let message;
    try { message = JSON.parse(line); }
    catch { return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } }; }
    const id = message && typeof message === 'object' && !Array.isArray(message) ? message.id : undefined;
    try {
      const response = await forward(message);
      if (response.status === 202) return null;
      // HTTP-level refusals (401, 403, 413) carry id null: give the host its own id back.
      if (response.json && response.json.jsonrpc === '2.0') return response.json.id === null && id !== undefined ? { ...response.json, id } : response.json;
      return id === undefined ? null : { jsonrpc: '2.0', id, error: { code: -32603, message: `Relay answered HTTP ${response.status}.` } };
    } catch (failure) {
      log(failure.message);
      return id === undefined ? null : { jsonrpc: '2.0', id, error: { code: -32603, message: failure instanceof client.RelayClientError ? failure.message : 'Could not reach Relay. Is it running?' } };
    }
  }
  function attach(input = process.stdin, output = process.stdout) {
    const lines = createInterface({ input, crlfDelay: Infinity });
    let queue = Promise.resolve();
    lines.on('line', line => {
      queue = queue.then(() => handleLine(line)).then(answer => { if (answer) output.write(`${JSON.stringify(answer)}\n`); });
    });
    return new Promise(resolve => lines.on('close', () => queue.then(resolve)));
  }
  return { handleLine, attach };
}

function parseArgs(argv) {
  const args = { command: 'serve' };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === 'login' || value === 'serve') args.command = value;
    else if (value === '--origin') args.origin = argv[++index];
    else if (value === '--credentials') args.credentials = argv[++index];
    else throw new client.RelayClientError(`Unexpected argument ${value}.`);
  }
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const origin = localOrigin(args.origin || process.env.RELAY_ORIGIN);
  const credentialsPath = args.credentials || process.env.RELAY_MCP_CREDENTIALS || defaultCredentialsPath(origin);
  if (args.command === 'login') { await login({ origin, credentialsPath }); return; }
  await createBridge({ origin, credentialsPath }).attach();
}

if (require.main === module) {
  main().catch(failure => { process.stderr.write(`${failure.message || failure}\n`); process.exitCode = 1; });
}

module.exports = { login, createBridge, localOrigin, defaultCredentialsPath, main };
