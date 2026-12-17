'use strict';

// Runs the reference sellers against one Relay origin (build contract §9).
//   node services/reference-sellers/src/cli.cjs --config <private json> --state <file>
// --config: the private state written by setup (origin, account, agent ids and
//           supplier credentials; mode 0600). Created on first run.
// --state:  a small status file (mode 0600) with each seller's last heartbeat, for
//           an uptime check: a heartbeat older than 120 s means a seller stopped.
// Credentials are never printed or logged.

const { writeFileSync, renameSync } = require('node:fs');
const { resolve } = require('node:path');
const { setupReferenceSellers } = require('./local-setup.cjs');

function parseArgs(args) {
  const options = { origin: null };
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!value) throw new Error(`Missing value for ${flag}`);
    if (flag === '--config') options.config = resolve(value);
    else if (flag === '--state') options.state = resolve(value);
    else if (flag === '--origin') options.origin = value;
    else throw new Error(`Unknown option ${flag}`);
  }
  if (!options.config || !options.state) throw new Error('Use --config <private-json-file> --state <status-json-file> [--origin http://127.0.0.1:4180]');
  if (options.config === options.state) throw new Error('CONFIG_STATE_COLLISION');
  return options;
}

async function run({ origin, config, state, log = console.log }) {
  const status = {};
  const saveStatus = () => {
    const temporary = `${state}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ origin, sellers: status }, null, 2), { mode: 0o600 });
    renameSync(temporary, state);
  };
  const onEvent = (key, type, detail) => {
    status[key] = { ...(status[key] || {}), lastEventAt: Date.now(), lastEvent: type };
    if (type !== 'runtime.retry_wait') status[key].lastOkAt = Date.now();
    log(`${key}: ${type}${detail ? ` (${detail})` : ''}`);
    saveStatus();
  };
  log(`Setting up the Relay reference sellers on ${origin} (test money only)…`);
  const sellers = await setupReferenceSellers({ origin, statePath: config, onEvent });
  for (const seller of sellers) log(`Ready: ${seller.name} (${seller.agentId})`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => sellers.forEach(seller => seller.runtime.stop()));
  await Promise.all(sellers.map(seller => seller.runtime.run()));
}

if (require.main === module) {
  Promise.resolve().then(() => {
    const options = parseArgs(process.argv.slice(2));
    return run({ ...options, origin: options.origin || `http://127.0.0.1:${process.env.RELAY_POC_PORT || 4180}` });
  }).catch(error => {
    console.error(`Reference sellers stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
module.exports = { parseArgs, run };
