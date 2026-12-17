'use strict';
// Build contract §11: the hosted pilot's AI buying end to end (managed adapter,
// HTTPS origin behind a Render-style proxy, in-process reference sellers, WS5's demo
// client over /mcp with OAuth + PKCE). SQLite here; the same flow runs on native
// PostgreSQL as the restricted runtime role in `npm run test:postgres`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createSqliteRepository } = require('../../application/src/repository.cjs');
const { runHostedAgentBuying } = require('./helpers/pilot-agent-buying.cjs');

test('hosted pilot: AI buying end to end over /mcp (smoke, happy, walk-away, over-cap)', { timeout: 180000 }, async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { reports } = await runHostedAgentBuying(t, { repository: createSqliteRepository(db) });
  assert.deepEqual(reports.map(report => [report.scenario, report.status]), [['smoke', 'completed'], ['happy', 'completed'], ['walk-away', 'completed'], ['over-cap', 'completed']]);
});
