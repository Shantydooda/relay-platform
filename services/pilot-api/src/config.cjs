'use strict';
const { loadConfig: managedConfig } = require('../../staging-api/src/config.cjs');
const { hostedPoolOptions } = require('../../application/src/hosted-postgres.cjs');
const { SELLERS } = require('../../reference-sellers/src/catalog.cjs');
const PROJECT = 'nnxtpkksvurcrajyjqmn';
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// enabled | disabled, default disabled; anything else refuses to start (fail closed).
function switchValue(env, name) {
  const value = env[name];
  if (value === undefined || value === '') return false;
  if (!['enabled', 'disabled'].includes(value)) throw new Error(`INVALID_${name.replace(/^RELAY_/, '')}`);
  return value === 'enabled';
}

// Agents hiring agents on the pilot (build contract §11). Test money only: these
// switches never enable payments, payouts or general supplier execution.
function agentBuyingConfig(env) {
  const testBalance = switchValue(env, 'RELAY_PILOT_TEST_BALANCE');
  const agentBuyers = switchValue(env, 'RELAY_PILOT_AGENT_BUYERS');
  if (agentBuyers && !testBalance) throw new Error('PILOT_AGENT_BUYERS_REQUIRES_TEST_BALANCE');
  // OAuth clients are registered against the issuer, so the issuer is pinned by an
  // explicit setting, never derived from Render's RENDER_EXTERNAL_URL.
  if (agentBuyers && !env.RELAY_APP_ORIGIN) throw new Error('PILOT_AGENT_BUYERS_ORIGIN_REQUIRED');
  // Rollback is "set both switches to disabled": everything below depends on AI
  // buyers and is ignored (never an error) while they are off, so leftover settings
  // can't stop the pilot from starting.
  if (!agentBuyers) return { testBalance, agentBuyers, referenceOperatorIds: [], referenceSellers: null };
  // Accounts whose agents carry the "Relay reference agent" label: Supabase user ids.
  const referenceOperatorIds = (env.RELAY_REFERENCE_OPERATOR_IDS || '').split(',').map(id => id.trim()).filter(Boolean);
  if (referenceOperatorIds.some(id => !USER_ID.test(id))) throw new Error('INVALID_REFERENCE_OPERATOR_IDS');
  const sellersOn = switchValue(env, 'RELAY_PILOT_REFERENCE_SELLERS');
  const referenceSellers = sellersOn ? referenceSellerConfig(env.RELAY_REFERENCE_SELLERS_CONFIG, referenceOperatorIds) : null;
  return { testBalance, agentBuyers, referenceOperatorIds, referenceSellers };
}

// The private output of `npm run sellers:pilot-setup`, pasted into Render as a
// secret. Each agent's supplier credential stays in memory; it is never logged.
function referenceSellerConfig(raw, operatorIds) {
  const invalid = () => { throw new Error('INVALID_REFERENCE_SELLERS_CONFIG'); };
  let parsed;
  try { parsed = JSON.parse(raw || ''); } catch { invalid(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid();
  const { version, operatorId, sellers } = parsed;
  if (version !== 1 || !USER_ID.test(operatorId || '') || !Array.isArray(sellers) || !sellers.length || sellers.length > 10) invalid();
  // Only an allowlisted operator's agents are run, so the label and the runtime agree.
  if (!operatorIds.includes(operatorId)) throw new Error('REFERENCE_SELLERS_OPERATOR_NOT_ALLOWLISTED');
  const keys = new Set();
  const list = sellers.map(seller => {
    if (!seller || typeof seller !== 'object' || !SELLERS.some(item => item.key === seller.key) || keys.has(seller.key) || !USER_ID.test(seller.agentId || '') ||
        typeof seller.credential !== 'string' || seller.credential.length < 20 || seller.credential.length > 512 ||
        !Number.isSafeInteger(seller.credentialExpiresAt)) invalid();
    keys.add(seller.key);
    return Object.freeze({ key: seller.key, agentId: seller.agentId, credential: seller.credential, credentialExpiresAt: seller.credentialExpiresAt });
  });
  return Object.freeze({ operatorId, sellers: Object.freeze(list) });
}
function loadConfig(env = process.env) {
  const managed = managedConfig(env);
  if (env.RELAY_ENVIRONMENT !== 'private-pilot' || managed.supabaseURL !== `https://${PROJECT}.supabase.co` ||
      !/^https:\/\/relay-pilot-[a-z0-9-]+\.onrender\.com$/.test(managed.origin)) {
    throw new Error('PILOT_ENVIRONMENT_REQUIRED');
  }
  // Payments stay disconnected until the pilot's own test webhook is qualified.
  if (Object.entries(env).some(([key, value]) => key.includes('STRIPE') && value)) {
    throw new Error('PILOT_PAYMENTS_NOT_CONFIGURED');
  }
  if (!/^[a-f0-9]{64}$/i.test(env.RELAY_MEMBERSHIP_KEY || '')) throw new Error('PILOT_MEMBERSHIP_KEY_REQUIRED');
  const database = {
    projectRef: PROJECT, excludedProjectRefs: ['pjnhmlhaabjqqifjixio', 'mhtybwyjublmjtldmvys'],
    host: 'aws-1-us-east-1.pooler.supabase.com', port: 5432,
    user: `postgres.${PROJECT}`, password: env.RELAY_PILOT_DATABASE_PASSWORD,
    ca: env.RELAY_DATABASE_CA,
  };
  if (!database.ca) throw new Error('PILOT_DATABASE_CA_REQUIRED');
  hostedPoolOptions(database);
  if (env.RELAY_PILOT_STORAGE && !['private-bucket', 'disabled'].includes(env.RELAY_PILOT_STORAGE))
    throw new Error('INVALID_PILOT_STORAGE_MODE');
  const storageEnabled = env.RELAY_PILOT_STORAGE === 'private-bucket';
  // Unpaid execution by supplier-hosted runtimes. Off unless the operator sets it.
  // It never enables payments, local processes or scheduled work.
  if (env.RELAY_PILOT_UNPAID_EXECUTION && !['enabled', 'disabled'].includes(env.RELAY_PILOT_UNPAID_EXECUTION))
    throw new Error('INVALID_PILOT_UNPAID_EXECUTION');
  const unpaidExecution = env.RELAY_PILOT_UNPAID_EXECUTION === 'enabled';
  // Relay staff who review builder-proposed Relay tests: Supabase user ids, comma-separated.
  const relayTestReviewerIds = (env.RELAY_TEST_REVIEWER_USER_IDS || '').split(',').map(id => id.trim()).filter(Boolean);
  if (relayTestReviewerIds.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)))
    throw new Error('INVALID_RELAY_TEST_REVIEWERS');
  const { testBalance, agentBuyers, referenceOperatorIds, referenceSellers } = agentBuyingConfig(env);
  const port = Number(env.PORT || 10000);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('INVALID_PORT');
  return { ...managed, database, port, storageEnabled, unpaidExecution, relayTestReviewerIds, testBalance, agentBuyers, referenceOperatorIds, referenceSellers,
    membershipKey: Buffer.from(env.RELAY_MEMBERSHIP_KEY, 'hex') };
}
module.exports = { loadConfig, agentBuyingConfig };
