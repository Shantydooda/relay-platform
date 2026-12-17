'use strict';

// `npm run sellers:local`: runs the reference sellers against a local Relay
// (build contract §9). Start Relay first with `npm run start:local`.
// Private state goes to .relay/reference-sellers.json (gitignored, mode 0600);
// re-running reuses the account, agents and credentials it holds.

const { resolve } = require('node:path');
const { run } = require('../src/cli.cjs');

const root = resolve(__dirname, '../../..');
const origin = process.env.RELAY_ORIGIN || `http://127.0.0.1:${process.env.RELAY_POC_PORT || 4180}`;

run({ origin, config: resolve(root, '.relay/reference-sellers.json'), state: resolve(root, '.relay/reference-sellers.status.json') })
  .catch(error => {
    console.error(`Reference sellers stopped: ${error.message}`);
    if (/ECONNREFUSED|fetch failed/.test(`${error.message} ${error.cause?.code || ''}`)) console.error(`Is Relay running on ${origin}? Start it with npm run start:local.`);
    process.exitCode = 1;
  });
