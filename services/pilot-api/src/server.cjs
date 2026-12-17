'use strict';
const { loadConfig } = require('./config.cjs');
const { composePilot } = require('./composition.cjs');
const { createProvider } = require('../../staging-api/src/provider.cjs');
const { openHostedPostgres } = require('../../application/src/hosted-postgres.cjs');
const { closeHttpServer } = require('../../operations/src/http-shutdown.cjs');
const { createApp } = require('../../poc-api/src/app.cjs');
async function start() {
  const config = loadConfig();
  const database = await openHostedPostgres(config.database);
  let pilot;
  try {
    const provider = createProvider(config);
    await provider.ready();
    const objectStore = config.storageEnabled
      ? require('../../storage/src/pilot-objects.cjs').pilotObjects({ projectRef: config.database.projectRef, secret: config.secretKey })
      : undefined;
    if (objectStore) await objectStore.verifyBucket();
    pilot = composePilot({ ...config, objectStore, provider, repository: database.repository, pool: database.pool });
    await pilot.start();
    const server = createApp({ origin: config.origin, store: pilot.store, mode: 'managed-pilot', getWorkerHealth: pilot.health,
    // Render sets RENDER=true on its services; its proxy supplies the client address.
    trustProxy: process.env.RENDER === 'true' });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, '0.0.0.0', resolve);
    });
    console.info(config.unpaidExecution
      ? 'Relay private pilot listening. Unpaid supplier execution enabled; payments disabled.'
      : 'Relay private pilot listening. Payments and supplier execution disabled.');
    if (config.agentBuyers) console.info('AI buyers enabled with test money only (no real money moves).');
    else if (config.testBalance) console.info('Test balance enabled (test money only); AI buyers disabled.');
    const sellers = pilot.startReferenceSellers();
    if (sellers) console.info(`Relay reference sellers running in this process: ${sellers}.`);
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      await closeHttpServer(server);
      await pilot.close();
      await database.close();
    };
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
      shutdown().catch(() => { console.error('Pilot shutdown failed.'); process.exitCode = 1; });
    });
  } catch (error) {
    await pilot?.close();
    await database.close();
    throw error;
  }
}
// Configuration errors are bare codes (INVALID_PILOT_AGENT_BUYERS, …): print the code
// so the operator knows which setting to fix. Never a value, a message or a stack.
const startupCode = error => (/^[A-Z][A-Z0-9_]{2,80}$/.test(error?.message || '') ? error.message : null);
if (require.main === module) start().catch(error => {
  const code = startupCode(error);
  console.error(`Pilot startup failed${code ? ` (${code})` : ''}. Check dedicated configuration and migrations.`);
  process.exitCode = 1;
});
module.exports = { start, startupCode };
