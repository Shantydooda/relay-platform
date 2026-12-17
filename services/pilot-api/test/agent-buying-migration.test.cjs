'use strict';

// Build contract §11 / §13.6: the one migration agents hiring agents adds on the
// pilot (row-level security on the document tables that now hold test balances,
// ledger entries, mandates, OAuth clients, codes and token hashes), and the SQL
// editor fallback the runbook gives the founder. Both must be idempotent and the
// fallback must record exactly the checksum the app checks at startup.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { migrate, assertCurrentSchema, loadMigrations } = require('../../application/src/migrations.cjs');
const { createPostgresRepository } = require('../../application/src/repository.cjs');

const ROOT = resolve(__dirname, '../../..');
const MIGRATION = 'services/application/migrations/005_row_level_security.sql';
const EDITOR = 'docs/runbooks/sql/apply-005_row_level_security.sql';
const read = file => readFileSync(resolve(ROOT, file), 'utf8');
const statements = sql => sql.split('\n').filter(line => line.trim() && !line.trim().startsWith('--')).join('\n');

test('the SQL editor fallback applies exactly migration 005 and records its real checksum', () => {
  const migration = read(MIGRATION), editor = read(EDITOR);
  const checksum = createHash('sha256').update(migration).digest('hex');
  assert.equal(loadMigrations().at(-1).name, '005_row_level_security.sql');
  assert.equal(loadMigrations().at(-1).checksum, checksum);
  assert.equal(editor.match(new RegExp(checksum, 'g')).length, 2, 'guard and insert both use the current checksum');
  assert.ok(statements(editor).includes(statements(migration)), 'the editor file carries the migration unchanged');
  assert.doesNotMatch(editor, /sk_(live|test)_|eyJ[A-Za-z0-9]|postgres(ql)?:\/\/|PASSWORD\s*=/i, 'no credentials or connection strings');
});

test('migration 005 is idempotent and closes the document tables to Supabase API roles', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await migrate(db);
  // Re-running the whole history is a no-op; re-running 005's SQL changes nothing.
  assert.deepEqual((await migrate(db)).applied, []);
  await db.exec(read(MIGRATION));
  await db.exec(read(MIGRATION));
  await assertCurrentSchema(db);
  const rls = await db.query("SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('relay_v1_documents','relay_v1_receipts') ORDER BY relname");
  assert.deepEqual(rls.rows.map(row => [row.relname, row.relrowsecurity]), [['relay_v1_documents', true], ['relay_v1_receipts', true]]);

  // The app's own role still reads and writes (owner here).
  const repository = await createPostgresRepository(db);
  const id = randomUUID();
  await repository.transaction('fixture', repo => repo.save('buyer-token', { id, ownerId: 'u', tenantId: 'c', status: 'active', version: 1, secretHash: 'h' }));
  assert.equal((await repository.read(repo => repo.get('buyer-token', id))).secretHash, 'h');

  // Even with a mistaken grant, Supabase's API roles see and change nothing.
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$;`);
    await db.exec(`GRANT USAGE ON SCHEMA relay_private TO ${role}; GRANT SELECT, INSERT, UPDATE, DELETE ON relay_private.relay_v1_documents, relay_private.relay_v1_receipts TO ${role};`);
    const seen = await db.transaction(async tx => {
      await tx.query(`SET LOCAL ROLE ${role}`);
      const rows = (await tx.query('SELECT count(*)::int AS count FROM relay_private.relay_v1_documents')).rows[0].count;
      const removed = (await tx.query('DELETE FROM relay_private.relay_v1_documents')).affectedRows;
      return { rows, removed };
    });
    assert.deepEqual(seen, { rows: 0, removed: 0 }, role);
    await assert.rejects(db.transaction(async tx => {
      await tx.query(`SET LOCAL ROLE ${role}`);
      await tx.query("INSERT INTO relay_private.relay_v1_documents VALUES ('x','x','x','x','x',1,'{}')");
    }), /row-level security/, role);
  }
  assert.equal((await repository.read(repo => repo.get('buyer-token', id))).id, id, 'the row is still there');
});

test('the SQL editor fallback brings a 004 database to current, refuses a wrong one, and is safe to run twice', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await migrate(db, loadMigrations().slice(0, 4));
  await assert.rejects(assertCurrentSchema(db), /pending/);
  await db.exec(read(EDITOR));
  await db.exec(read(EDITOR));
  await assertCurrentSchema(db);
  // Running the normal migrate afterwards finds nothing to do.
  assert.deepEqual((await migrate(db)).applied, []);

  const empty = await PGlite.create();
  t.after(() => empty.close());
  await migrate(empty, loadMigrations().slice(0, 2));
  // The guard raises first; the SQL editor shows that error and runs nothing after it.
  await assert.rejects(empty.exec(read(EDITOR)), /not all applied|transaction is aborted/);
  await empty.exec('ROLLBACK');
  const rls = await empty.query("SELECT relrowsecurity FROM pg_class WHERE relname = 'relay_v1_documents'");
  assert.equal(rls.rows[0].relrowsecurity, false, 'nothing changed on the wrong database');
});
