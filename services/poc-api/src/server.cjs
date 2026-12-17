'use strict';

const { resolve, join, dirname } = require('node:path');
const { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } = require('node:fs');
const { openDatabase } = require('./database.cjs');
const { openApplicationDatabase } = require('../../application/src/sqlite.cjs');
const { openLocalPostgres } = require('../../application/src/postgres.cjs');
const { createApp } = require('./app.cjs');
const { createUnifiedLocalStore } = require('./unified-store.cjs');
const { startWorker, workerHealth } = require('../../operations/src/worker.cjs');
const { createLocalRuntimeManager } = require('../../agent-runtime/src/manager.cjs');

async function start() {
  if (process.env.NODE_ENV === 'production') throw new Error('Use the separately reviewed deployment launcher for hosting.');
  const port = Number(process.env.RELAY_POC_PORT || 4180);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid local port');
  const origin = `http://127.0.0.1:${port}`;
  const databasePath = resolve(process.env.RELAY_DATABASE_PATH || resolve(__dirname, '../../../.poc-data/relay.sqlite'));
  const postgresHome = resolve(process.env.RELAY_LOCAL_PG_HOME || resolve(__dirname, '../../../.poc-data/postgres'));
  const enabledFile = join(postgresHome, 'enabled.json');
  let authDb, applicationDb, native;
  try {
    if (existsSync(enabledFile)) {
      const enabled = JSON.parse(readFileSync(enabledFile, 'utf8'));
      if (enabled.backend !== 'postgres' || enabled.identityPath !== databasePath) throw new Error('Local backend configuration does not match this identity store.');
      const config = JSON.parse(readFileSync(join(postgresHome, 'runtime.json'), 'utf8'));
      native = await openLocalPostgres(config);
    } else {
      applicationDb = openApplicationDatabase(`${databasePath}.application.sqlite`);
    }
    authDb = openDatabase(databasePath);
    const modelConfigPath = resolve(__dirname, '../../../.poc-data/scoping.json');
    const modelConfig = existsSync(modelConfigPath) ? JSON.parse(readFileSync(modelConfigPath, 'utf8')) : null;
    const scopingProvider = modelConfig ? require('../../scoping/src/ollama.cjs').createOllamaProvider(modelConfig) : null;
    const paymentProvider = process.env.RELAY_STRIPE_SANDBOX_KEY
      ? require('../../payments/src/stripe-sandbox.cjs').createStripeSandbox({ secretKey: process.env.RELAY_STRIPE_SANDBOX_KEY, origin }) : null;
    const objectStore = require('../../storage/src/local-objects.cjs').localObjects(`${databasePath}.objects`);
    const scanConfigPath = resolve(__dirname, '../../../.poc-data/scanner.json');
    const scanConfig = !process.env.RELAY_CLAMSCAN_PATH && existsSync(scanConfigPath) ? JSON.parse(readFileSync(scanConfigPath, 'utf8')) : {};
    const fileScanner = require('../../storage/src/scanner.cjs').clamScanner(process.env.RELAY_CLAMSCAN_PATH || scanConfig.executable, scanConfig);
    const driveConfigPath = resolve(__dirname, '../../../.poc-data/google-drive.json');
    if (existsSync(driveConfigPath) && (statSync(driveConfigPath).mode & 0o077)) throw new Error('Drive config must be readable only by its owner');
    const driveProvider = existsSync(driveConfigPath) ? require('../../connectors/src/google-drive.cjs').createGoogleDrive({ ...JSON.parse(readFileSync(driveConfigPath, 'utf8')), origin }) : null;
    const attioConfigPath = resolve(__dirname, '../../../.poc-data/attio.json');
    if (existsSync(attioConfigPath) && (statSync(attioConfigPath).mode & 0o077)) throw new Error('Attio config must be private (chmod 600).');
    const attioProvider = existsSync(attioConfigPath) ? require('../../connectors/src/attio.cjs').createAttio({ ...JSON.parse(readFileSync(attioConfigPath, 'utf8')), origin }) : null;
    // Buyer connections: credentials are sealed with a key kept outside the database,
    // in a private local file created on first start (docs/specs/Buyer-Connections.md).
    const connectionKeyPath = resolve(__dirname, '../../../.poc-data/connections.json');
    // Q21: a fresh clone may have no .poc-data yet (the database can live elsewhere).
    mkdirSync(dirname(connectionKeyPath), { recursive: true, mode: 0o700 });
    if (!existsSync(connectionKeyPath)) writeFileSync(connectionKeyPath, JSON.stringify({ encryptionKey: require('node:crypto').randomBytes(32).toString('hex') }), { mode: 0o600 });
    if (statSync(connectionKeyPath).mode & 0o077) throw new Error('Connection key file must be private (chmod 600).');
    const connectionVault = require('../../connectors/src/vault.cjs').createVault(JSON.parse(readFileSync(connectionKeyPath, 'utf8')).encryptionKey);
    const readers = require('../../connectors/src/saas-readers.cjs');
    const connectionProviders = [require('../../connectors/src/erp-fixture.cjs').createSampleErp(), readers.createGitHubReader(), readers.createHubSpotReader(), readers.createAttioReader(),
      ...require('../../application/src/relay-connector.cjs').connectorSystems()];
    // Relay's fee (pricing.cjs): off unless RELAY_FEE_SCHEDULE is set, e.g. "100000:2000,1000000:1200,*:800".
    // Ending paid sandbox work refunds it (payments.cjs `refunds`): off unless RELAY_REFUND_ON_END=1.
    const store = await createUnifiedLocalStore({ feeSchedule: process.env.RELAY_FEE_SCHEDULE || '', refundOnEnd: process.env.RELAY_REFUND_ON_END === '1', connectionVault, connectionProviders, attioProvider, driveProvider, objectStore, fileScanner, authDb, applicationDb, repository: native?.repository, storage: native ? 'postgres' : 'sqlite', localExecution: true, scopingProvider, paymentProvider, paymentRecoveryUserIds: (process.env.RELAY_PAYMENT_RECOVERY_USER_IDS || '').split(',').filter(Boolean), relayTestReviewerIds: (process.env.RELAY_TEST_REVIEWER_USER_IDS || '').split(',').filter(Boolean) });
    const runtimeManager = createLocalRuntimeManager(origin);
    const paymentWebhookVerifier = paymentProvider && process.env.RELAY_STRIPE_WEBHOOK_SECRET
      ? require('../../payments/src/webhook.cjs').createWebhookVerifier({ secret: process.env.RELAY_STRIPE_WEBHOOK_SECRET }) : null;
    const workers = [];
    const server = createApp({ store, origin, runtimeManager, paymentWebhookVerifier,
      getWorkerHealth: () => workerHealth(workers) });
    const signatureUpdater = require('../../storage/src/signatures.cjs').startSignatureUpdater(scanConfig);
    workers.push(require('../../storage/src/worker.cjs').startScanWorker(store));
    workers.push(require('../../payments/src/worker.cjs').startPaymentWorker(store));
    let executionCursors = {}, scheduleCursor = '', appCursor = '', scopingCursor = '';
    workers.push(startWorker({ name: 'conversation-recovery', run: async () => {
      scopingCursor = (await store.reconcileScoping(scopingCursor)).next;
    } }));
    workers.push(startWorker({ name: 'execution-recovery', run: async () => {
      executionCursors = (await store.reconcileExecutions(executionCursors)).cursors;
    } }));
    workers.push(startWorker({ name: 'scheduled-tasks', run: async () => {
      scheduleCursor = (await store.reconcileSchedules(scheduleCursor)).next;
    } }));
    workers.push(startWorker({ name: 'scheduled-apps', run: async () => {
      appCursor = (await store.reconcileApps(appCursor)).next;
    } }));
    let stopping = false;
    let stopPromise;
    function shutdown() {
      if (stopping) return stopPromise;
      stopping = true;
      console.info('Relay shutdown: stopping background workers.');
      workers.forEach(worker => worker.stop());
      signatureUpdater.stop();
      runtimeManager.close();
      stopPromise = (async () => {
        await require('../../operations/src/http-shutdown.cjs').closeHttpServer(server);
        console.info('Relay shutdown: draining workers.');
        await signatureUpdater.done();
        await Promise.all(workers.map(worker => worker.done()));
        console.info('Relay shutdown: closing storage.');
        await store.waitForScoping();
        await native?.close();
        applicationDb?.close();
        authDb.close();
        console.info('Relay shutdown: complete.');
      })();
      return stopPromise;
    }
    server.on('error', error => {
      console.error(`Relay failed to start (${error.code || 'UNKNOWN'}).`);
      shutdown().catch(() => {}).finally(() => { process.exitCode = 1; });
    });
    server.listen(port, '127.0.0.1', () => console.log(`Relay v1 local development\nLocal: ${origin}\nShared application backend · ${native ? 'native PostgreSQL' : 'SQLite'} tasks · local identity\nOptional CSV runtime supports explicit local test execution. Real-money payments are disabled.\nDemo and hosted staging unchanged.`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => shutdown().catch(() => { process.exitCode = 1; }));
    return { server, shutdown };
  } catch (error) {
    await native?.close(); applicationDb?.close(); authDb?.close();
    throw error;
  }
}
// The cause is printed as its code and message only (Q21): never a stack, a config value or a secret.
function startupCause(error) {
  const code = typeof error?.code === 'string' ? error.code : null;
  const message = typeof error?.message === 'string' ? error.message.split('\n')[0].slice(0, 300) : 'unknown error';
  return code ? `${code}: ${message}` : message;
}
if (require.main === module) start().catch(error => {
  console.error('Relay startup failed. Check local storage, migration status and optional local-model/connector configuration. No fallback database was selected.');
  console.error(`Cause: ${startupCause(error)}`);
  process.exitCode = 1;
});
module.exports = { start, startupCause };
