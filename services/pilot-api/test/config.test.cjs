'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config.cjs');

// The private pilot must refuse to start in any configuration that could touch
// another environment's database, connect payments, or run without its own keys.
// Values below are disposable test strings, not credentials.
const CERTIFICATE = '-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----';
function pilotEnv(overrides = {}) {
  return {
    RELAY_ENVIRONMENT: 'private-pilot',
    RELAY_APP_ORIGIN: 'https://relay-pilot-app.onrender.com',
    SUPABASE_URL: 'https://nnxtpkksvurcrajyjqmn.supabase.co',
    SUPABASE_PUBLISHABLE_KEY: 'test-publishable',
    SUPABASE_SECRET_KEY: 'test-secret',
    RELAY_SESSION_KEY: 'a'.repeat(64),
    RELAY_MEMBERSHIP_KEY: 'b'.repeat(64),
    RELAY_PILOT_DATABASE_PASSWORD: 'test-password',
    RELAY_DATABASE_CA: CERTIFICATE,
    ...overrides,
  };
}

test('a complete pilot configuration loads with storage disabled by default', () => {
  const config = loadConfig(pilotEnv());
  assert.equal(config.origin, 'https://relay-pilot-app.onrender.com');
  assert.equal(config.database.projectRef, 'nnxtpkksvurcrajyjqmn');
  assert.equal(config.storageEnabled, false);
  assert.equal(config.port, 10000);
  assert.equal(config.membershipKey.length, 32);
  assert.equal(loadConfig(pilotEnv({ RELAY_PILOT_STORAGE: 'private-bucket' })).storageEnabled, true);
});

test('the pilot refuses another environment, project or origin', () => {
  for (const overrides of [
    { RELAY_ENVIRONMENT: 'staging' },
    { RELAY_ENVIRONMENT: undefined },
    { SUPABASE_URL: 'https://pjnhmlhaabjqqifjixio.supabase.co' },
    { RELAY_APP_ORIGIN: 'https://relay-staging.onrender.com' },
    { RELAY_APP_ORIGIN: 'https://example.com' },
  ]) assert.throws(() => loadConfig(pilotEnv(overrides)), /PILOT_ENVIRONMENT_REQUIRED/, JSON.stringify(overrides));
});

test('any Stripe setting stops the pilot from starting', () => {
  for (const key of ['STRIPE_SECRET_KEY', 'RELAY_STRIPE_WEBHOOK_SECRET', 'STRIPE_ANYTHING']) {
    assert.throws(() => loadConfig(pilotEnv({ [key]: 'set' })), /PILOT_PAYMENTS_NOT_CONFIGURED/, key);
  }
  assert.doesNotThrow(() => loadConfig(pilotEnv({ STRIPE_SECRET_KEY: '' })), 'an empty value is not a configured key');
});

test('missing or malformed keys, certificate, storage mode and port are rejected', () => {
  assert.throws(() => loadConfig(pilotEnv({ RELAY_MEMBERSHIP_KEY: undefined })), /PILOT_MEMBERSHIP_KEY_REQUIRED/);
  assert.throws(() => loadConfig(pilotEnv({ RELAY_MEMBERSHIP_KEY: 'short' })), /PILOT_MEMBERSHIP_KEY_REQUIRED/);
  assert.throws(() => loadConfig(pilotEnv({ RELAY_DATABASE_CA: undefined })), /PILOT_DATABASE_CA_REQUIRED/);
  assert.throws(() => loadConfig(pilotEnv({ RELAY_DATABASE_CA: 'not a certificate' })), /INVALID_PILOT_DATABASE_CONFIG/);
  assert.throws(() => loadConfig(pilotEnv({ RELAY_PILOT_DATABASE_PASSWORD: '' })), /INVALID_PILOT_DATABASE_CONFIG/);
  assert.throws(() => loadConfig(pilotEnv({ RELAY_PILOT_STORAGE: 'public' })), /INVALID_PILOT_STORAGE_MODE/);
  for (const PORT of ['80', '70000', 'abc']) assert.throws(() => loadConfig(pilotEnv({ PORT })), /INVALID_PORT/, PORT);
});

test('unpaid supplier execution is off unless explicitly enabled, and payments stay refused', () => {
  assert.equal(loadConfig(pilotEnv()).unpaidExecution, false);
  assert.equal(loadConfig(pilotEnv({ RELAY_PILOT_UNPAID_EXECUTION: 'disabled' })).unpaidExecution, false);
  assert.equal(loadConfig(pilotEnv({ RELAY_PILOT_UNPAID_EXECUTION: 'enabled' })).unpaidExecution, true);
  for (const value of ['true', '1', 'yes', 'ENABLED'])
    assert.throws(() => loadConfig(pilotEnv({ RELAY_PILOT_UNPAID_EXECUTION: value })), /INVALID_PILOT_UNPAID_EXECUTION/, value);
  assert.throws(() => loadConfig(pilotEnv({ RELAY_PILOT_UNPAID_EXECUTION: 'enabled', STRIPE_SECRET_KEY: 'set' })), /PILOT_PAYMENTS_NOT_CONFIGURED/);
});

test('Relay test reviewers are named by user id; anything else refuses to start', () => {
  assert.deepEqual(loadConfig(pilotEnv()).relayTestReviewerIds, []);
  const a = '62c74a37-f69a-4c43-97e2-d057295ad7ef', b = '0b8e2c1d-3f4a-4b5c-8d9e-0f1a2b3c4d5e';
  assert.deepEqual(loadConfig(pilotEnv({ RELAY_TEST_REVIEWER_USER_IDS: `${a}, ${b}` })).relayTestReviewerIds, [a, b]);
  for (const value of ['founder@example.com', `${a},not-an-id`, 'all'])
    assert.throws(() => loadConfig(pilotEnv({ RELAY_TEST_REVIEWER_USER_IDS: value })), /INVALID_RELAY_TEST_REVIEWERS/, value);
});

// Build contract §11: agents hiring agents on the pilot, test money only.
const OPERATOR = '62c74a37-f69a-4c43-97e2-d057295ad7ef';
const AGENT = id => `0b8e2c1d-3f4a-4b5c-8d9e-0f1a2b3c4d5${id}`;
function sellersConfig(overrides = {}) {
  return JSON.stringify({ version: 1, operatorId: OPERATOR, sellers: [
    { key: 'cleaner-a', agentId: AGENT(1), credential: 'rsk_test_credential_value_one', credentialExpiresAt: 1900000000000 },
    { key: 'cleaner-b', agentId: AGENT(2), credential: 'rsk_test_credential_value_two', credentialExpiresAt: 1900000000000 },
  ], ...overrides });
}
const aiOn = (overrides = {}) => pilotEnv({ RELAY_PILOT_TEST_BALANCE: 'enabled', RELAY_PILOT_AGENT_BUYERS: 'enabled', ...overrides });

test('test money and AI buyers are off unless each switch says enabled', () => {
  const config = loadConfig(pilotEnv());
  assert.equal(config.testBalance, false);
  assert.equal(config.agentBuyers, false);
  assert.deepEqual(config.referenceOperatorIds, []);
  assert.equal(config.referenceSellers, null);
  for (const value of ['disabled', '']) {
    const off = loadConfig(pilotEnv({ RELAY_PILOT_TEST_BALANCE: value, RELAY_PILOT_AGENT_BUYERS: value }));
    assert.deepEqual([off.testBalance, off.agentBuyers], [false, false], value);
  }
  assert.deepEqual([loadConfig(pilotEnv({ RELAY_PILOT_TEST_BALANCE: 'enabled' })).testBalance, loadConfig(pilotEnv({ RELAY_PILOT_TEST_BALANCE: 'enabled' })).agentBuyers], [true, false]);
  const on = loadConfig(aiOn());
  assert.deepEqual([on.testBalance, on.agentBuyers, on.unpaidExecution], [true, true, false], 'general supplier execution stays off');
});

test('anything but enabled or disabled refuses to start (fail closed)', () => {
  for (const value of ['true', '1', 'yes', 'on', 'ENABLED', 'Enabled', ' enabled']) {
    assert.throws(() => loadConfig(pilotEnv({ RELAY_PILOT_TEST_BALANCE: value })), /INVALID_PILOT_TEST_BALANCE/, value);
    assert.throws(() => loadConfig(pilotEnv({ RELAY_PILOT_TEST_BALANCE: 'enabled', RELAY_PILOT_AGENT_BUYERS: value })), /INVALID_PILOT_AGENT_BUYERS/, value);
    assert.throws(() => loadConfig(aiOn({ RELAY_PILOT_REFERENCE_SELLERS: value })), /INVALID_PILOT_REFERENCE_SELLERS/, value);
    // A typo in a switch that is off still refuses to start: it might have meant enabled.
    assert.throws(() => loadConfig(pilotEnv({ RELAY_PILOT_AGENT_BUYERS: value })), /INVALID_PILOT_AGENT_BUYERS/, value);
  }
});

test('AI buyers need the test balance, a pinned HTTPS origin, and never payments', () => {
  assert.throws(() => loadConfig(pilotEnv({ RELAY_PILOT_AGENT_BUYERS: 'enabled' })), /PILOT_AGENT_BUYERS_REQUIRES_TEST_BALANCE/);
  // The OAuth issuer is the origin: Render's RENDER_EXTERNAL_URL alone isn't enough.
  assert.throws(() => loadConfig(aiOn({ RELAY_APP_ORIGIN: undefined, RENDER: 'true', RENDER_EXTERNAL_URL: 'https://relay-pilot-app.onrender.com' })), /PILOT_AGENT_BUYERS_ORIGIN_REQUIRED/);
  assert.equal(loadConfig(pilotEnv({ RELAY_APP_ORIGIN: undefined, RENDER: 'true', RENDER_EXTERNAL_URL: 'https://relay-pilot-app.onrender.com' })).agentBuyers, false);
  assert.throws(() => loadConfig(aiOn({ STRIPE_SECRET_KEY: 'sk_test_fixture' })), /PILOT_PAYMENTS_NOT_CONFIGURED/);
  assert.throws(() => loadConfig(aiOn({ RELAY_APP_ORIGIN: 'http://relay-pilot-app.onrender.com' })), /HTTPS origin|PILOT_ENVIRONMENT_REQUIRED/);
});

test('the reference-agent label comes from an operator allowlist of user ids', () => {
  assert.deepEqual(loadConfig(aiOn({ RELAY_REFERENCE_OPERATOR_IDS: ` ${OPERATOR} ` })).referenceOperatorIds, [OPERATOR]);
  for (const value of ['reference-sellers@relay.local', `${OPERATOR},x`])
    assert.throws(() => loadConfig(aiOn({ RELAY_REFERENCE_OPERATOR_IDS: value })), /INVALID_REFERENCE_OPERATOR_IDS/, value);
});

test('rollback: with both switches disabled, leftover AI-buying settings are ignored and the pilot still starts', () => {
  const leftovers = { RELAY_REFERENCE_OPERATOR_IDS: OPERATOR, RELAY_PILOT_REFERENCE_SELLERS: 'enabled', RELAY_REFERENCE_SELLERS_CONFIG: sellersConfig() };
  for (const switches of [{ RELAY_PILOT_TEST_BALANCE: 'disabled', RELAY_PILOT_AGENT_BUYERS: 'disabled' }, { RELAY_PILOT_TEST_BALANCE: 'enabled', RELAY_PILOT_AGENT_BUYERS: 'disabled' }, {}]) {
    const config = loadConfig(pilotEnv({ ...leftovers, ...switches }));
    assert.equal(config.agentBuyers, false);
    assert.deepEqual(config.referenceOperatorIds, []);
    assert.equal(config.referenceSellers, null);
  }
  // Even a broken leftover config doesn't block a rollback.
  assert.equal(loadConfig(pilotEnv({ ...leftovers, RELAY_REFERENCE_SELLERS_CONFIG: 'not json', RELAY_REFERENCE_OPERATOR_IDS: 'x' })).referenceSellers, null);
});

test('in-process reference sellers need AI buyers, an allowlisted operator and a valid private config', () => {
  const env = aiOn({ RELAY_REFERENCE_OPERATOR_IDS: OPERATOR, RELAY_PILOT_REFERENCE_SELLERS: 'enabled', RELAY_REFERENCE_SELLERS_CONFIG: sellersConfig() });
  const config = loadConfig(env);
  assert.equal(config.referenceSellers.operatorId, OPERATOR);
  assert.deepEqual(config.referenceSellers.sellers.map(item => item.key), ['cleaner-a', 'cleaner-b']);
  assert.equal(loadConfig({ ...env, RELAY_PILOT_REFERENCE_SELLERS: 'disabled' }).referenceSellers, null);
  assert.equal(loadConfig({ ...env, RELAY_PILOT_AGENT_BUYERS: 'disabled' }).referenceSellers, null, 'AI buyers off: no sellers');
  assert.throws(() => loadConfig({ ...env, RELAY_REFERENCE_OPERATOR_IDS: AGENT(9) }), /REFERENCE_SELLERS_OPERATOR_NOT_ALLOWLISTED/);
  for (const raw of [undefined, '', 'not json', '[]', sellersConfig({ version: 2 }), sellersConfig({ sellers: [] }),
    sellersConfig({ sellers: [{ key: 'someone-else', agentId: AGENT(1), credential: 'rsk_test_credential_value_one', credentialExpiresAt: 1 }] }),
    sellersConfig({ sellers: [{ key: 'cleaner-a', agentId: 'x', credential: 'rsk_test_credential_value_one', credentialExpiresAt: 1 }] }),
    sellersConfig({ sellers: [{ key: 'cleaner-a', agentId: AGENT(1), credential: 'short', credentialExpiresAt: 1 }] }),
    sellersConfig({ sellers: [{ key: 'cleaner-a', agentId: AGENT(1), credential: 'rsk_test_credential_value_one', credentialExpiresAt: 1 },
      { key: 'cleaner-a', agentId: AGENT(2), credential: 'rsk_test_credential_value_two', credentialExpiresAt: 1 }] })])
    assert.throws(() => loadConfig({ ...env, RELAY_REFERENCE_SELLERS_CONFIG: raw }), /INVALID_REFERENCE_SELLERS_CONFIG/, String(raw));
  // The error never echoes the private config.
  try { loadConfig({ ...env, RELAY_REFERENCE_SELLERS_CONFIG: sellersConfig({ version: 2 }) }); }
  catch (error) { assert.doesNotMatch(error.message, /rsk_test/); }
});

test('a failed pilot start names the configuration code, never a value', () => {
  const { startupCode } = require('../src/server.cjs');
  for (const value of ['true', 'nonsense']) {
    try { loadConfig(pilotEnv({ RELAY_PILOT_AGENT_BUYERS: value })); assert.fail('should refuse'); }
    catch (error) { assert.equal(startupCode(error), 'INVALID_PILOT_AGENT_BUYERS'); }
  }
  assert.equal(startupCode(new Error('connect ECONNREFUSED 10.0.0.1:5432 password=hunter2')), null);
  assert.equal(startupCode(undefined), null);
});
