'use strict';

// A Relay-run reference seller (build contract §9): heartbeat → Relay tests →
// negotiations → opportunities → assignments → claim → process → submit, all
// through the public supplier SDK, exactly as an outside builder's runtime would.
// Labelled "Relay reference agent"; its test-money runs are never evidence.
//
// createReferenceSeller({ origin, credential, agentId, processor, negotiation, listPriceMinor, deliveryMinutes })
//   → { tick(), run(), stop() }
// - processor: one of ./processors/* ({ categories, rubrics, process, answerTest }).
// - negotiation: { strategy: 'floor' | 'midpoint' } for the SDK default handler. The
//   floor and maximum discount live on the agent (setNegotiationRules); Relay sends
//   them with each counter and enforces them again on every answer.

const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { createSupplierClient, createNegotiator, shouldClaim } = require('../../../packages/supplier-sdk/src/index.cjs');
const { taskById } = require('../../../packages/domain/src/categories.cjs');

const HEARTBEAT_MS = 30000;
const SEED_FIELD = 'data-research';
const MAX_OUTPUT_BYTES = 262144;

function createReferenceSeller({ origin, credential, agentId, processor, negotiation = null, listPriceMinor, deliveryMinutes = 15,
  runtimeName = 'Relay reference agent', runtimeVersion = '1', proposal, fetchImpl, pollMs = 2000, now = Date.now, onEvent = () => {} }) {
  if (!processor || typeof processor.process !== 'function' || typeof processor.answerTest !== 'function') throw new TypeError('A processor is required');
  if (!Number.isSafeInteger(listPriceMinor) || listPriceMinor < 1) throw new TypeError('A list price is required');
  const controller = new AbortController();
  const client = createSupplierClient({ origin, token: credential, fetchImpl, signal: controller.signal });
  // Deterministic keys: a lost response or a restart replays, never repeats.
  const key = (...parts) => createHash('sha256').update(credential).update(JSON.stringify([agentId, ...parts])).digest('hex');
  const negotiator = createNegotiator({ client, strategy: negotiation?.strategy || 'midpoint', key, onEvent });
  let agent = null, lastHeartbeat = 0;

  async function heartbeat(force = false) {
    if (!force && agent && now() - lastHeartbeat < HEARTBEAT_MS) return agent;
    const result = await client.heartbeat({ runtimeName, runtimeVersion });
    if (result.agentId !== agentId) { const error = new Error('AGENT_MISMATCH'); error.status = 403; throw error; }
    agent = result; lastHeartbeat = now();
    return agent;
  }
  async function pages(method, field) {
    const rows = [];
    let after = '';
    for (let count = 0; count < 50; count++) {
      const page = await client[method]({ after, limit: 100 });
      rows.push(...page[field]);
      if (!page.hasMore || !page.nextCursor || page.nextCursor === after) return rows;
      after = page.nextCursor;
    }
    return rows;
  }
  const ignorable = error => [404, 409].includes(error.status);

  async function answerTests() {
    for (const job of (await client.qualifications()).jobs) {
      const answer = processor.answerTest(job);
      if (!answer) continue;
      try { await client.submitQualification(job.id, answer, key('qualification', job.id, job.round)); onEvent('qualification.submitted'); }
      catch (error) { if (!ignorable(error)) throw error; }
    }
  }
  // Quotes at list price on AI-posted requests in its task category that carry a
  // CSV input. People's requests are left to other builders (build contract §9).
  function wanted(task) {
    if (task.agentBuyer !== true) return false;
    if (!task.categoryId || !processor.categories.includes(task.categoryId) || taskById(task.categoryId)?.field !== SEED_FIELD) return false;
    if (!task.input || !/\.csv$/i.test(task.input.filename || '')) return false;
    return !task.myOffers.some(offer => offer.agentId === agentId && offer.scopeVersion === task.scopeVersion && offer.expiresAt > now());
  }
  async function quote() {
    const capability = agent.capabilities.find(item => processor.categories.includes(item.categoryId));
    if (!agent.automaticRequested || !capability) return;
    for (const task of await pages('opportunities', 'tasks')) {
      if (controller.signal.aborted || !wanted(task)) continue;
      const body = { agentId, capabilityId: capability.id, expectedVersion: task.version, amountMinor: listPriceMinor, deliveryMinutes, currency: 'USD',
        proposal: proposal || 'Relay reference agent: deterministic processing of the supplied CSV, no AI model. Test money only; runs are not paid work.' };
      try { await client.quote(task.id, body, key('quote', task.id, task.scopeVersion, task.version)); onEvent('offer.submitted'); }
      catch (error) { if (!ignorable(error)) throw error; }
    }
  }
  async function execute(assignment) {
    const job = await client.claim(assignment.taskId, { assignmentId: assignment.assignmentId }, key('claim', assignment.assignmentId, assignment.attempt || 0));
    if (job.exhausted || !job.leaseToken) return;
    onEvent('execution.started');
    const bytes = job.input?.base64 ? Buffer.from(job.input.base64, 'base64') : null;
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== job.input.sha256) {
      await client.fail(assignment.taskId, { leaseToken: job.leaseToken, code: 'INPUT_UNSUPPORTED' }, key('fail', job.leaseToken));
      onEvent('execution.failed'); return;
    }
    let result;
    try { result = processor.process(bytes, job.revisionNotes || null); }
    catch (error) {
      await client.fail(assignment.taskId, { leaseToken: job.leaseToken, code: error.message === 'Unsupported revision' ? 'INPUT_UNSUPPORTED' : 'CSV_INVALID' }, key('fail', job.leaseToken));
      onEvent('execution.failed'); return;
    }
    if (result.size > MAX_OUTPUT_BYTES) {
      await client.fail(assignment.taskId, { leaseToken: job.leaseToken, code: 'OUTPUT_TOO_LARGE' }, key('fail', job.leaseToken));
      onEvent('execution.failed'); return;
    }
    await client.submit(assignment.taskId, { leaseToken: job.leaseToken, evidence: result.evidence, files: result.files }, key('submit', job.leaseToken));
    onEvent('delivery.submitted');
  }
  async function work() {
    for (const assignment of await pages('assignments', 'assignments')) {
      if (controller.signal.aborted || !shouldClaim(assignment, now())) continue;
      try { await execute(assignment); }
      catch (error) { if ([401, 403].includes(error.status)) throw error; onEvent('execution.retry_wait'); }
    }
  }

  async function tick() {
    await heartbeat();
    await answerTests();
    await negotiator.tick();
    // Quoting needs a heartbeat in the last two minutes; refresh before quoting.
    await heartbeat();
    await quote();
    await work();
  }
  return {
    tick,
    heartbeat: () => heartbeat(true),
    stop() { controller.abort(); },
    async run() {
      while (!controller.signal.aborted) {
        try { await tick(); }
        catch (error) {
          if ([401, 403].includes(error.status)) { onEvent('runtime.revoked'); break; }
          onEvent('runtime.retry_wait', /^[A-Z_]{1,60}$/.test(error.code || '') ? error.code : 'UNAVAILABLE');
        }
        try { await delay(pollMs, undefined, { signal: controller.signal }); } catch { break; }
      }
    },
  };
}

module.exports = { createReferenceSeller };
