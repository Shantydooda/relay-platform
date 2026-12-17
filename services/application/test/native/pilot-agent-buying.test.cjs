'use strict';
// Build contract §11, step 7: the hosted pilot's AI buying end to end on a native
// PostgreSQL cluster, connected as the restricted runtime role (relay_app: not the
// owner, no DDL, so row-level security applies to it). The flow itself is in
// services/staging-api/test/helpers/pilot-agent-buying.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readConfig, adminPool, migrateLocal } = require('../../scripts/local-postgres.cjs');
const { openLocalPostgres } = require('../../src/postgres.cjs');
const { runHostedAgentBuying } = require('../../../staging-api/test/helpers/pilot-agent-buying.cjs');

async function nativeDatabase(t) {
  const config = readConfig(), database = 'relay_pilot_aha_' + randomUUID().replaceAll('-', ''), admin = adminPool(config);
  let opened;
  await admin.query(`CREATE DATABASE ${database} OWNER relay_migrator`);
  t.after(async () => {
    await opened?.close();
    try { await admin.query(`DROP DATABASE ${database} WITH (FORCE)`); } finally { await admin.end(); }
  });
  await admin.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
  await admin.query(`GRANT CONNECT ON DATABASE ${database} TO relay_app`);
  const qa = { ...config, runtime: { ...config.runtime, database }, migrator: { ...config.migrator, database } };
  await migrateLocal(qa);
  opened = await openLocalPostgres(qa.runtime);
  const role = await opened.pool.query("SELECT current_user AS name, (SELECT relowner::regrole::text FROM pg_class WHERE relname = 'relay_v1_documents') AS owner, (SELECT relrowsecurity FROM pg_class WHERE relname = 'relay_v1_documents') AS rls");
  assert.deepEqual(role.rows[0], { name: 'relay_app', owner: 'relay_migrator', rls: true });
  return opened;
}

test('native pilot: AI buying end to end over /mcp on the managed adapter as relay_app (smoke, happy, walk-away, over-cap)', { timeout: 300000 }, async t => {
  const database = await nativeDatabase(t);
  const { reports } = await runHostedAgentBuying(t, { repository: database.repository, origin: 'https://relay-pilot-native.onrender.com' });
  assert.deepEqual(reports.map(report => [report.scenario, report.status]), [['smoke', 'completed'], ['happy', 'completed'], ['walk-away', 'completed'], ['over-cap', 'completed']]);
});
