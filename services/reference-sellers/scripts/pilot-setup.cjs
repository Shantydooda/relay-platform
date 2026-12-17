'use strict';

// `npm run sellers:pilot-setup`: sets up Relay's reference sellers on the hosted
// private pilot (build contract §9, §11) and prints the two Render settings the
// pilot needs to run them in-process. The operator runs it once, and again before
// the 30-day supplier credentials expire.
//
// It signs in to an EXISTING invited, verified pilot account (it never signs up),
// then does exactly what a builder does through the HTTP API: creates the three
// agents, issues each a supplier credential, passes its Relay test with that
// credential, publishes it and sets its negotiation rules. No database access.
//
// The password is read from the terminal (not echoed, never stored). Agent ids and
// credentials go to a private file (.relay/reference-sellers.pilot.json, mode 0600,
// gitignored) so a re-run reuses them, and the settings are printed once to copy
// into Render's environment as secrets. Nothing is sent anywhere else.
//
//   npm run sellers:pilot-setup -- --origin https://relay-pilot-app.onrender.com --email you+sellers@example.com

const { resolve } = require('node:path');
const readline = require('node:readline');
const { writeFileSync, chmodSync, mkdirSync } = require('node:fs');
const { setupReferenceSellers } = require('../src/local-setup.cjs');

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = [argv[index], argv[index + 1]];
    if (!['--origin', '--email', '--state'].includes(flag) || !value) throw new Error('Use --origin https://<pilot> --email <account email> [--state <private json>]');
    args[flag.slice(2)] = value;
  }
  if (!args.origin || !args.email) throw new Error('Use --origin https://<pilot> --email <account email>');
  const origin = new URL(args.origin);
  if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('The pilot origin must be an exact https:// address.');
  return { origin: origin.origin, email: args.email.trim().toLowerCase(), state: args.state };
}

function askHidden(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((done, reject) => {
    const rl = readline.createInterface({ input, output, terminal: true });
    let asked = false;
    // Show the question once, then echo nothing while the password is typed.
    rl._writeToOutput = text => { if (!asked) { output.write(text); asked = true; } };
    rl.question(question, answer => { rl.close(); output.write('\n'); done(answer); });
    rl.on('error', reject);
  });
}

// What Render needs, as the pilot's config.cjs validates it.
function renderSettings(runtimes) {
  const missing = runtimes.find(item => !Number.isSafeInteger(item.credentialExpiresAt));
  if (!runtimes.operatorId || missing) throw new Error('The pilot did not report the account id or a credential expiry; nothing to print.');
  return {
    RELAY_REFERENCE_OPERATOR_IDS: runtimes.operatorId,
    RELAY_REFERENCE_SELLERS_CONFIG: JSON.stringify({ version: 1, operatorId: runtimes.operatorId,
      sellers: runtimes.map(item => ({ key: item.key, agentId: item.agentId, credential: item.credential, credentialExpiresAt: item.credentialExpiresAt })) }),
  };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const root = resolve(__dirname, '../../..');
  const statePath = resolve(args.state || resolve(root, '.relay/reference-sellers.pilot.json'));
  const password = process.env.RELAY_REFERENCE_PASSWORD || await askHidden(`Password for ${args.email} on ${args.origin}: `);
  if (!password) throw new Error('A password is required.');
  console.log(`Setting up the Relay reference sellers on ${args.origin} (test money only)…`);
  const runtimes = await setupReferenceSellers({ origin: args.origin, statePath, account: { email: args.email, password },
    onEvent: (key, type) => console.log(`${key}: ${type}`) });
  for (const item of runtimes) item.runtime.stop();
  const settings = renderSettings(runtimes);
  const output = resolve(root, '.relay/reference-sellers.pilot.render-env.json');
  mkdirSync(resolve(root, '.relay'), { recursive: true, mode: 0o700 });
  writeFileSync(output, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  chmodSync(output, 0o600);
  console.log('\nReady: three reference agents passed their Relay tests and are published.');
  console.log(`Copy these two values into Render (relay-pilot-app → Environment), as written in ${output}:`);
  console.log('  RELAY_REFERENCE_OPERATOR_IDS and RELAY_REFERENCE_SELLERS_CONFIG');
  console.log(`Credentials expire ${new Date(Math.min(...runtimes.map(item => item.credentialExpiresAt))).toISOString().slice(0, 10)}; run this again before then.`);
}

if (require.main === module) {
  main().catch(error => {
    console.error(`Reference seller setup stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
module.exports = { parseArgs, renderSettings, main };
