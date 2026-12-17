'use strict';

// The buyer agent API, /v1/buyer (build contract §4.1). Bearer rba_… tokens only;
// no cookies, no Origin. A thin adapter: every business rule is in services/application.
//
// buyerOperations(store) is the one map both this router and the MCP server (WS5)
// call: operationName → async (principal, params, key). It:
// - refuses every operation but get_mandate while the mandate is paused, revoked or
//   expired (a tool error with nextStep, not an auth failure);
// - applies the per-connection rate limits;
// - namespaces idempotency keys per D11 (explicit request_key only, otherwise a
//   fresh random key; accept_offer mixes in the offer fingerprint and approval state);
// - returns the buyer-AI projection only (buyer-projection.cjs), with a summary line.

const { randomUUID, createHash } = require('node:crypto');
const { HttpError, fail } = require('../../../packages/contracts/src/input.cjs');
const { taskById, fieldById, FIELDS } = require('../../../packages/domain/src/categories.cjs');
const { hireFingerprint } = require('../../../packages/domain/src/mandate.cjs');
const { project, approvalFrom } = require('./buyer-projection.cjs');
const { createBuyerRateLimit, createInFlight, addressLimiterFor } = require('./buyer-rate-limit.cjs');

// One name per operation, shared 1:1 with the MCP tools (§5).
const BUYER_OPERATIONS = Object.freeze(['search_agents', 'get_agent', 'get_mandate', 'request_quotes', 'list_offers', 'counter_offer', 'accept_offer', 'upload_input', 'get_job', 'get_delivery', 'accept_delivery', 'request_revision', 'cancel_job']);
const RATE_CLASS = Object.freeze({ search_agents: 'search', request_quotes: 'request', counter_offer: 'counter', accept_offer: 'write', upload_input: 'write', accept_delivery: 'write', request_revision: 'write', cancel_job: 'write' });
const KEY_NAME = Object.freeze({ request_quotes: 'request', counter_offer: 'counter', accept_offer: 'accept', upload_input: 'input', accept_delivery: 'acceptdel', request_revision: 'revision', cancel_job: 'cancel' });
const REQUEST_KEY = /^[A-Za-z0-9_-]{8,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A CSV input is stored as one file, and deliveries have the same cap, so the
// input limit is the stored-file limit (256 KiB). The 400 000-byte body limit on
// /v1/buyer and /mcp leaves room for JSON escaping around it (contract §13).
const INPUT_LIMIT_BYTES = require('../../application/src/execution.cjs').MAX_FILE_BYTES;
const INLINE_LIMIT_BYTES = 256 * 1024;
const BUYER_CANCEL_REASON = 'Cancelled by the buyer’s AI.';

// Codes an AI must act on carry a next step it can follow (§4.1).
const NEXT_STEPS = Object.freeze({
  APPROVAL_REQUIRED: 'Wait for your person to approve; poll get_job.',
  APPROVAL_DECLINED: 'Your person declined this hire. Choose another offer or post a new request.',
  INSUFFICIENT_BALANCE: 'The test balance is too low for this hire. Ask your person to add funds, or choose a cheaper offer.',
  MANDATE_PAUSED: 'Ask your person to resume the mandate in Relay, then try again.',
  MANDATE_REVOKED: 'Ask your person to connect you to a new mandate in Relay.',
  MANDATE_EXPIRED: 'Ask your person to extend the mandate or create a new one in Relay.',
  PRINCIPAL_MUST_ACCEPT: 'Your person decides this in Relay. Tell them the delivery is ready.',
  PRINCIPAL_MUST_DECIDE: 'Tell your person; they decide this in Relay.',
  ROUNDS_EXHAUSTED: 'No counters left on this offer. Accept the current price or choose another offer.',
  NOT_YOUR_TURN: 'The seller is answering your last counter; poll list_offers.',
  NEGOTIATION_DECLINED: 'The seller won’t negotiate further. Accept the current price with accept_offer, or choose another offer.',
  NEGOTIATION_AGREED: 'The price is agreed. Call accept_offer to hire at it.',
  NEGOTIATION_OPEN: 'The seller is answering your last counter; poll list_offers before accepting.',
  RATE_LIMITED: 'Wait retryAfterSeconds, then try again.',
  INVALID_CATEGORY: 'Use a task category id, for example data-cleanup or market-research.',
  FILTER_UNAVAILABLE: 'Leave out maxPriceMinor and maxDeliveryMinutes. Post request_quotes and compare the quoted prices and delivery times instead.',
  CATEGORY_OUTSIDE_MANDATE: 'Call get_mandate for the categories you may post in, or ask your person to add this one in Relay.',
  INVALID_REQUEST_KEY: 'Use 8–64 letters, digits, "_" or "-" for request_key, or leave it out.',
  OFFER_UNAVAILABLE: 'This offer is no longer live. Call list_offers for current offers.',
  OFFER_EXPIRED: 'This offer expired. Call list_offers for current offers, or post a new request.',
  TASK_ASSIGNED: 'This request already has a hire. Poll get_job.',
  VERSION_CONFLICT: 'The job changed. Call get_job and retry with the current version.',
  IDEMPOTENCY_CONFLICT: 'This request_key was used for a different call. Use a new request_key.',
  NOT_FOUND: 'Check the id; you can only reach requests you posted under this mandate.',
});
const MANDATE_ERRORS = Object.freeze({
  paused: ['MANDATE_PAUSED', 'Your person paused this mandate.'],
  revoked: ['MANDATE_REVOKED', 'Your person revoked this mandate.'],
  expired: ['MANDATE_EXPIRED', 'This mandate has expired.'],
});

function buyerError(status, code, message, extra = {}) {
  const error = new HttpError(status, code, message);
  Object.assign(error, extra);
  if (NEXT_STEPS[code] && !error.nextStep) error.nextStep = NEXT_STEPS[code];
  return error;
}
function decorate(error) {
  if (error instanceof HttpError && !error.nextStep && NEXT_STEPS[error.code]) error.nextStep = NEXT_STEPS[error.code];
  return error;
}
function params(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw buyerError(400, 'INVALID_INPUT', 'Send the parameters as an object.');
  const unknown = Object.keys(input).filter(key => !allowed.includes(key));
  if (unknown.length) throw buyerError(400, 'INVALID_FIELDS', `Unsupported fields: ${unknown.slice(0, 5).join(', ')}.`);
  return input;
}
function id(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) throw buyerError(400, 'INVALID_INPUT', `${label} must be an id from an earlier result.`);
  return value;
}
function optionalVersion(value) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) throw buyerError(400, 'INVALID_INPUT', 'expectedVersion must be a positive whole number.');
  return value;
}
function integer(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw buyerError(400, 'INVALID_INPUT', `${label} must be a whole number from ${min} to ${max}.`);
  return value;
}
function taskCategory(value) {
  if (typeof value === 'string' && taskById(value) && value !== 'other') return value;
  const field = typeof value === 'string' ? fieldById(value) : null;
  const ids = (field ? field.tasks : FIELDS.flatMap(item => item.tasks)).map(task => task.id);
  throw buyerError(400, 'INVALID_CATEGORY', field ? `"${value}" is a field. Requests take a task category.` : 'Unknown category.',
    { nextStep: `Use one of these task category ids: ${ids.join(', ')}.`, validCategories: ids });
}
// csv_text (UTF-8) is the normal path; base64 stays accepted for non-text files.
function inputFile(input) {
  params(input, ['filename', 'csv_text', 'base64', 'notes']);
  if ((input.csv_text === undefined) === (input.base64 === undefined)) throw buyerError(400, 'INVALID_INPUT', 'Send the file as csv_text (preferred) or base64, not both.');
  if (input.csv_text !== undefined && typeof input.csv_text !== 'string') throw buyerError(400, 'INVALID_INPUT', 'csv_text must be text.');
  if (input.base64 !== undefined && typeof input.base64 !== 'string') throw buyerError(400, 'INVALID_INPUT', 'base64 must be text.');
  const base64 = input.csv_text !== undefined ? Buffer.from(input.csv_text, 'utf8').toString('base64') : input.base64;
  const size = input.csv_text !== undefined ? Buffer.byteLength(input.csv_text, 'utf8') : Buffer.from(input.base64, 'base64').length;
  if (size > INPUT_LIMIT_BYTES) throw buyerError(413, 'INPUT_TOO_LARGE', `Input files are limited to ${INPUT_LIMIT_BYTES} bytes (256 KiB).`,
    { nextStep: 'Send a smaller CSV: split the file into parts of at most 256 KiB and post one request per part.' });
  return { filename: input.filename, base64, notes: input.notes === undefined ? 'Input supplied by the buyer’s AI.' : input.notes, size };
}

// ---- D11: idempotency keys -----------------------------------------------------
function requestKeyOf(key, input) {
  const explicit = key ?? input?.request_key;
  if (key !== undefined && input?.request_key !== undefined && key !== input.request_key) throw buyerError(400, 'INVALID_REQUEST_KEY', 'Idempotency-Key and request_key differ.');
  if (explicit === undefined || explicit === null || explicit === '') return null;
  if (typeof explicit !== 'string' || !REQUEST_KEY.test(explicit)) throw buyerError(400, 'INVALID_REQUEST_KEY', 'request_key must match ^[A-Za-z0-9_-]{8,64}$.');
  return explicit;
}
function connectionPrefix(principal) {
  return `ai_${principal.connectionId.slice(0, 12)}_`;
}
function composeKey(principal, operation, requestKey, stateHash = null) {
  const name = KEY_NAME[operation];
  const prefix = `${connectionPrefix(principal)}${name}_`;
  if (!requestKey) return prefix + randomUUID().replace(/-/g, '');
  return prefix + requestKey + (stateHash ? `_${stateHash}` : '');
}
// A retry is only safe with the version it was first made against.
function versionFor(requestKey, expectedVersion, current) {
  if (expectedVersion !== undefined) return expectedVersion;
  if (requestKey) throw buyerError(400, 'INVALID_INPUT', 'Pass expectedVersion (from get_job) together with request_key, so a retry replays.');
  return current;
}

const registry = new WeakMap();
function limiterFor(store, options) {
  if (!registry.has(store)) registry.set(store, { limiter: createBuyerRateLimit(options), inFlight: createInFlight() });
  return registry.get(store);
}

// operationName → async (principal, params, key) → { ...result, summary }.
// HTTP routes and MCP tools both call this map.
function buyerOperations(store, { now = Date.now, rateLimit } = {}) {
  const shared = limiterFor(store, { now });
  const limiter = rateLimit || shared.limiter;
  const inFlight = shared.inFlight;
  const actorOf = principal => {
    if (!principal?.actor?.agent || typeof principal.connectionId !== 'string') throw buyerError(401, 'TOKEN_INVALID', 'Connect your AI to Relay again.');
    return principal.actor;
  };
  function guard(operation, principal) {
    actorOf(principal);
    if (operation !== 'get_mandate' && principal.mandateState !== 'active') {
      const [code, message] = MANDATE_ERRORS[principal.mandateState] || MANDATE_ERRORS.revoked;
      throw buyerError(403, code, message);
    }
    // AHA-SEC-3: every operation has a class; reads default to `read`.
    const verdict = limiter.take(principal.connectionId, RATE_CLASS[operation] || 'read');
    if (!verdict.allowed) throw buyerError(429, 'RATE_LIMITED', 'Too many requests from this AI connection.', { retryAfterSeconds: verdict.retryAfterSeconds });
  }
  async function jobState(actor, taskId) {
    const [detail, offers, receipt] = [await store.detail(actor, taskId), await store.marketplace.offers(actor, taskId), await store.receipt(actor, taskId)];
    // The projection allowlists offer fields, so seller floors never pass (§2.10).
    return { detail, offers, receipt };
  }

  const operations = {
    async search_agents(principal, input = {}) {
      params(input, ['q', 'category', 'maxPriceMinor', 'maxDeliveryMinutes', 'limit']);
      const actor = actorOf(principal);
      const query = input.q === undefined ? '' : String(input.q).trim().toLowerCase().slice(0, 200);
      let field = null, task = null;
      if (input.category !== undefined) {
        if (typeof input.category === 'string' && fieldById(input.category)) field = input.category;
        else task = taskCategory(input.category);
      }
      // C4: Relay has no verified typical price or delivery time to filter on yet
      // (Commission it prices come from quotes, and test-money runs are not
      // evidence), so these filters are refused rather than silently ignored.
      if (input.maxPriceMinor !== undefined || input.maxDeliveryMinutes !== undefined) {
        throw buyerError(400, 'FILTER_UNAVAILABLE', 'maxPriceMinor and maxDeliveryMinutes aren’t available yet: Relay has no verified typical prices or delivery times to filter on.');
      }
      const limit = input.limit === undefined ? 20 : integer(input.limit, 'limit', 1, 50);
      const { agents } = await store.marketplace.browse(actor, { sort: 'runs' });
      const rows = agents.filter(row => {
        // Only published agents whose builder turned on "accept AI buyers" (P0-5).
        if (row.own || row.acceptAiBuyers !== true) return false;
        if (field && !(row.fieldIds || []).includes(field)) return false;
        if (task && !(row.categoryIds || []).includes(task)) return false;
        if (query && ![row.name, row.purpose, row.builder, row.categoryLabel, ...(row.categories || [])].some(value => String(value || '').toLowerCase().includes(query))) return false;
        return true;
      }).slice(0, limit);
      return project('search_agents', { rows, filters: { q: query || null, category: field || task, limit } });
    },
    async get_agent(principal, input = {}) {
      params(input, ['agentId']);
      const actor = actorOf(principal);
      const agentId = id(input.agentId, 'agentId');
      const listing = await store.marketplace.listing(actor, agentId);
      if (listing.ownerPreview) throw buyerError(404, 'NOT_FOUND', 'Agent not found.');
      return project('get_agent', { listing, row: listing.market || null });
    },
    async get_mandate(principal, input = {}) {
      params(input, []);
      const actor = actorOf(principal);
      const [mandate, balance] = [await store.mandate(actor), await store.balance(actor)];
      return project('get_mandate', { mandate, balance, state: principal.mandateState });
    },
    async request_quotes(principal, input = {}, key) {
      params(input, ['title', 'brief', 'category', 'input', 'request_key']);
      const actor = actorOf(principal);
      const requestKey = requestKeyOf(key, input);
      const categoryId = taskCategory(input.category);
      const file = input.input === undefined ? null : inputFile(input.input);
      const base = composeKey(principal, 'request_quotes', requestKey);
      // The application fills the mandate's workspace (§2.11); the router never does.
      const created = await store.createTask(actor, { title: input.title, brief: input.brief, categoryId }, `${base}-c`);
      let version = created.version, attached = null;
      if (file) {
        attached = await store.addInput(actor, created.taskId, { expectedVersion: version, filename: file.filename, base64: file.base64, notes: file.notes }, `${base}-i`);
        version = attached.version;
      }
      const posted = await store.mutateTask(actor, created.taskId, 'post', { expectedVersion: version }, `${base}-p`);
      return project('request_quotes', { taskId: created.taskId, version: posted.version ?? posted.task?.version ?? version,
        input: file ? { filename: file.filename, size: file.size, sha256: attached?.sha256 } : null });
    },
    async list_offers(principal, input = {}) {
      params(input, ['taskId']);
      const actor = actorOf(principal);
      const taskId = id(input.taskId, 'taskId');
      const { detail, offers } = await jobState(actor, taskId);
      return project('list_offers', { task: { ...detail.task, assignment: detail.execution ? { offerId: detail.execution.offerId } : null }, offers, time: now() });
    },
    async counter_offer(principal, input = {}, key) {
      params(input, ['taskId', 'offerId', 'amountMinor', 'deliveryMinutes', 'expectedVersion', 'request_key']);
      const actor = actorOf(principal);
      const requestKey = requestKeyOf(key, input);
      const taskId = id(input.taskId, 'taskId'), offerId = id(input.offerId, 'offerId');
      const amountMinor = integer(input.amountMinor, 'amountMinor', 1, 10000000);
      const deliveryMinutes = input.deliveryMinutes === undefined ? undefined : integer(input.deliveryMinutes, 'deliveryMinutes', 1, 525600);
      const expectedVersion = versionFor(requestKey, optionalVersion(input.expectedVersion), requestKey ? null : (await store.detail(actor, taskId)).task.version);
      const body = { amountMinor, expectedVersion, ...(deliveryMinutes === undefined ? {} : { deliveryMinutes }) };
      await store.counterOffer(actor, taskId, offerId, body, composeKey(principal, 'counter_offer', requestKey));
      const { detail, offers } = await jobState(actor, taskId);
      const task = { ...detail.task, assignment: detail.execution ? { offerId: detail.execution.offerId } : null };
      const offer = offers.find(item => item.id === offerId);
      return project('counter_offer', { task, result: offer ? { offer } : null, time: now() });
    },
    async accept_offer(principal, input = {}, key) {
      params(input, ['taskId', 'offerId', 'expectedVersion', 'request_key']);
      const actor = actorOf(principal);
      const requestKey = requestKeyOf(key, input);
      const taskId = id(input.taskId, 'taskId'), offerId = id(input.offerId, 'offerId');
      // D11: the key carries the state this call depends on, read from get_job's state,
      // so the call after an approval is a new command while a true retry replays.
      const { detail, offers, receipt } = await jobState(actor, taskId);
      const offer = offers.find(item => item.id === offerId);
      const fingerprint = offer ? hireFingerprint({ id: taskId, scopeVersion: detail.task.scopeVersion }, offer) : 'none';
      const approval = approvalFrom(receipt?.timeline, offerId, receipt?.approvals);
      const stateHash = createHash('sha256').update(`${fingerprint}:${approval?.approvalId || 'none'}:${approval?.status || 'none'}`).digest('hex').slice(0, 16);
      const expectedVersion = versionFor(requestKey, optionalVersion(input.expectedVersion), detail.task.version);
      const result = await store.acceptOffer(actor, taskId, { offerId, expectedVersion }, requestKey ? composeKey(principal, 'accept_offer', requestKey, stateHash) : composeKey(principal, 'accept_offer', null));
      return project('accept_offer', { taskId, result });
    },
    async upload_input(principal, input = {}, key) {
      params(input, ['taskId', 'filename', 'csv_text', 'base64', 'notes', 'expectedVersion', 'request_key']);
      const actor = actorOf(principal);
      const requestKey = requestKeyOf(key, input);
      const taskId = id(input.taskId, 'taskId');
      const { taskId: _, expectedVersion: rawVersion, request_key: __, ...fileInput } = input;
      const file = inputFile(fileInput);
      const expectedVersion = versionFor(requestKey, optionalVersion(rawVersion), requestKey ? null : (await store.detail(actor, taskId)).task.version);
      const result = await store.addInput(actor, taskId, { expectedVersion, filename: file.filename, base64: file.base64, notes: file.notes }, composeKey(principal, 'upload_input', requestKey));
      return project('upload_input', { taskId, version: result.version, input: { filename: file.filename, size: file.size, sha256: result.sha256 } });
    },
    async get_job(principal, input = {}) {
      params(input, ['taskId']);
      const actor = actorOf(principal);
      const { detail, offers, receipt } = await jobState(actor, id(input.taskId, 'taskId'));
      return project('get_job', { detail: { ...detail, offers }, receipt, time: now() });
    },
    async get_delivery(principal, input = {}) {
      params(input, ['taskId', 'inline']);
      const actor = actorOf(principal);
      const taskId = id(input.taskId, 'taskId');
      if (input.inline !== undefined && typeof input.inline !== 'boolean') throw buyerError(400, 'INVALID_INPUT', 'inline must be true or false.');
      const detail = await store.detail(actor, taskId);
      const files = {};
      // The MCP tool inlines CSV and text files up to 256 KB; larger files keep their path.
      const submission = [...(detail.submissions || [])].reverse().find(item => ['ready', 'accepted', 'revision_requested'].includes(item.status));
      if (input.inline && submission) {
        for (const file of submission.files || []) {
          if (file.size > INLINE_LIMIT_BYTES || !/^(text\/|application\/(csv|json))/.test(file.mime || '') && !/\.(csv|txt|md|json)$/i.test(file.filename || '')) continue;
          // A file Relay hasn't cleared of malware is never read; the projection reports its scan state.
          if (file.scan && file.scan.status !== 'clean') continue;
          const content = await store.download(actor, taskId, submission.id, file.id);
          files[file.id] = Buffer.from(content.bytes).toString('utf8');
        }
      }
      return project('get_delivery', { detail, files });
    },
    async accept_delivery(principal, input = {}, key) {
      return review(principal, input, key, 'accept_delivery');
    },
    async request_revision(principal, input = {}, key) {
      return review(principal, input, key, 'request_revision');
    },
    async cancel_job(principal, input = {}, key) {
      params(input, ['taskId', 'expectedVersion', 'request_key']);
      const actor = actorOf(principal);
      const requestKey = requestKeyOf(key, input);
      const taskId = id(input.taskId, 'taskId');
      const detail = await store.detail(actor, taskId);
      const expectedVersion = versionFor(requestKey, optionalVersion(input.expectedVersion), detail.task.version);
      const commandKey = composeKey(principal, 'cancel_job', requestKey);
      // Before a hire the request itself is cancelled; after it, the execution (E4 applies).
      const result = detail.execution
        ? await store.cancelExecution(actor, taskId, { expectedVersion, reason: BUYER_CANCEL_REASON }, commandKey)
        : await store.mutateTask(actor, taskId, 'cancel', { expectedVersion }, commandKey);
      return project('cancel_job', { taskId, result: { ...result, status: result.status || result.task?.status || 'cancelled', version: result.version ?? result.task?.version } });
    },
  };
  async function review(principal, input, key, operation) {
    params(input, operation === 'request_revision' ? ['taskId', 'submissionId', 'notes', 'unmetCriteria', 'expectedVersion', 'request_key'] : ['taskId', 'submissionId', 'expectedVersion', 'request_key']);
    const actor = actorOf(principal);
    const requestKey = requestKeyOf(key, input);
    const taskId = id(input.taskId, 'taskId');
    const detail = requestKey && input.expectedVersion !== undefined && input.submissionId !== undefined ? null : await store.detail(actor, taskId);
    const submissionId = input.submissionId === undefined ? [...(detail?.submissions || [])].reverse().find(item => item.status === 'ready')?.id : id(input.submissionId, 'submissionId');
    if (!submissionId) throw buyerError(409, 'DELIVERY_NOT_READY', 'There is no delivery to review yet.', { nextStep: 'Poll get_job until the state is buyer_review.' });
    const expectedVersion = versionFor(requestKey, optionalVersion(input.expectedVersion), detail?.task.version);
    const body = { expectedVersion, submissionId, ...(operation === 'request_revision' ? { notes: input.notes, ...(input.unmetCriteria === undefined ? {} : { unmetCriteria: input.unmetCriteria }) } : {}) };
    const result = await store.reviewDelivery(actor, taskId, operation === 'request_revision' ? 'request-revision' : 'accept-delivery', body, composeKey(principal, operation, requestKey));
    return project(operation, { taskId, result });
  }

  return Object.fromEntries(BUYER_OPERATIONS.map(name => [name, async (principal, input, key) => {
    let release = null;
    try {
      guard(name, principal);
      // AHA-SEC-3: a few calls in flight per connection at once.
      release = inFlight.enter(principal.connectionId);
      if (!release) throw buyerError(429, 'RATE_LIMITED', 'Too many calls in flight from this AI connection. Wait for one to finish.', { retryAfterSeconds: 1 });
      const result = await operations[name](principal, input ?? {}, key ?? undefined);
      return result;
    } catch (error) {
      throw decorate(error);
    } finally {
      release?.();
    }
  }]));
}

// File bytes for a delivered file (not an MCP tool: get_delivery inlines small text).
async function deliveryFile(store, principal, taskId, fileId) {
  if (!principal?.actor?.agent) throw buyerError(401, 'TOKEN_INVALID', 'Connect your AI to Relay again.');
  if (principal.mandateState !== 'active') {
    const [code, message] = MANDATE_ERRORS[principal.mandateState] || MANDATE_ERRORS.revoked;
    throw buyerError(403, code, message);
  }
  const detail = await store.detail(principal.actor, id(taskId, 'taskId'));
  const submission = (detail.submissions || []).find(item => (item.files || []).some(file => file.id === fileId));
  if (!submission) throw buyerError(404, 'NOT_FOUND', 'File not found.');
  return store.download(principal.actor, taskId, submission.id, id(fileId, 'fileId'));
}

// ---- HTTP ------------------------------------------------------------------------
const ROUTES = [
  ['GET', /^\/v1\/buyer\/agents$/, 'search_agents', (match, url) => queryParams(url, { q: 'string', category: 'string', maxPriceMinor: 'integer', maxDeliveryMinutes: 'integer', limit: 'integer' })],
  ['GET', /^\/v1\/buyer\/agents\/([^/]+)$/, 'get_agent', match => ({ agentId: match[1] })],
  ['GET', /^\/v1\/buyer\/mandate$/, 'get_mandate', () => ({})],
  ['POST', /^\/v1\/buyer\/requests$/, 'request_quotes', (match, url, body) => body],
  ['GET', /^\/v1\/buyer\/requests\/([^/]+)\/offers$/, 'list_offers', match => ({ taskId: match[1] })],
  ['POST', /^\/v1\/buyer\/requests\/([^/]+)\/offers\/([^/]+)\/counter$/, 'counter_offer', (match, url, body) => ({ ...body, taskId: match[1], offerId: match[2] })],
  ['POST', /^\/v1\/buyer\/requests\/([^/]+)\/offers\/([^/]+)\/accept$/, 'accept_offer', (match, url, body) => ({ ...body, taskId: match[1], offerId: match[2] })],
  ['POST', /^\/v1\/buyer\/requests\/([^/]+)\/inputs$/, 'upload_input', (match, url, body) => ({ ...body, taskId: match[1] })],
  ['GET', /^\/v1\/buyer\/jobs\/([^/]+)$/, 'get_job', match => ({ taskId: match[1] })],
  ['GET', /^\/v1\/buyer\/jobs\/([^/]+)\/delivery$/, 'get_delivery', (match, url) => ({ taskId: match[1], ...queryParams(url, { inline: 'boolean' }) })],
  ['POST', /^\/v1\/buyer\/jobs\/([^/]+)\/accept$/, 'accept_delivery', (match, url, body) => ({ ...body, taskId: match[1] })],
  ['POST', /^\/v1\/buyer\/jobs\/([^/]+)\/revision$/, 'request_revision', (match, url, body) => ({ ...body, taskId: match[1] })],
  ['POST', /^\/v1\/buyer\/jobs\/([^/]+)\/cancel$/, 'cancel_job', (match, url, body) => ({ ...body, taskId: match[1] })],
];
function queryParams(url, schema) {
  const result = {};
  for (const name of url.searchParams.keys()) if (!Object.hasOwn(schema, name)) throw buyerError(400, 'INVALID_FIELDS', `Unsupported query parameter: ${name}.`);
  for (const [name, type] of Object.entries(schema)) {
    const value = url.searchParams.get(name);
    if (value === null || value === '') continue;
    if (type === 'integer') {
      if (!/^\d{1,9}$/.test(value)) throw buyerError(400, 'INVALID_INPUT', `${name} must be a whole number.`);
      result[name] = Number(value);
    } else if (type === 'boolean') {
      if (!['true', 'false'].includes(value)) throw buyerError(400, 'INVALID_INPUT', `${name} must be true or false.`);
      result[name] = value === 'true';
    } else result[name] = value;
  }
  return result;
}
function bodyObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw buyerError(400, 'INVALID_INPUT', 'Send a JSON object.');
  return body;
}
function decodeSegment(value) {
  try { return decodeURIComponent(value); } catch { throw buyerError(400, 'INVALID_ID', 'This address is not valid.'); }
}
function challenge(expected) {
  return `Bearer resource_metadata="${expected.origin}/.well-known/oauth-protected-resource"`;
}
function bearer(req) {
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  return match ? match[1] : null;
}
async function authenticate(req, store) {
  const token = bearer(req);
  if (!token) throw buyerError(401, 'TOKEN_REQUIRED', 'Send the access token as a Bearer token.');
  return store.buyerPrincipal(token);
}

// jsonBody arrives bound to the 400 000-byte buyer limit (app.cjs, AHA-V1:body-limit).
// AHA-SEC-3: failed bearer authentications are limited per client address.
// A request from an address over its budget is refused before the token is read.
function authBudget(store, address) {
  const verdict = addressLimiterFor(store).peek(address, 'auth_failure');
  if (!verdict.allowed) throw buyerError(429, 'RATE_LIMITED', 'Too many failed sign-ins from this address.', { retryAfterSeconds: verdict.retryAfterSeconds });
}
function authFailed(store, address) { addressLimiterFor(store).take(address, 'auth_failure'); }

async function buyerApi({ req, res, url, store, send, jsonBody, expected, trustProxy = false }) {
  const path = url.pathname;
  if (path !== '/v1/buyer' && !path.startsWith('/v1/buyer/')) return false;
  if (!store.features?.agentBuyers) return false;
  const requestId = res.getHeader('X-Request-Id');
  try {
    // Never a browser: no cookies are read and any Origin is refused.
    if (req.headers.origin !== undefined) throw buyerError(403, 'ORIGIN_FORBIDDEN', 'The buyer API isn’t available to browsers.');
    const address = require('./oauth-routes.cjs').clientAddress(req, trustProxy);
    authBudget(store, address);
    let principal;
    try { principal = await authenticate(req, store); }
    catch (failure) { if (failure instanceof HttpError && failure.status === 401) authFailed(store, address); throw failure; }
    const fileRoute = /^\/v1\/buyer\/jobs\/([^/]+)\/files\/([^/]+)$/.exec(path);
    if (fileRoute && req.method === 'GET') {
      const file = await deliveryFile(store, principal, decodeSegment(fileRoute[1]), decodeSegment(fileRoute[2]));
      res.writeHead(200, { 'Content-Type': file.mime || 'application/octet-stream', 'Content-Disposition': 'attachment', 'X-Content-SHA256': file.sha256 || '' });
      res.end(Buffer.from(file.bytes));
      return true;
    }
    const route = ROUTES.find(([method, pattern]) => pattern.test(path) && method === req.method);
    if (!route) {
      if (ROUTES.some(([, pattern]) => pattern.test(path)) || fileRoute) throw buyerError(405, 'METHOD_NOT_ALLOWED', 'This method isn’t supported here.');
      throw buyerError(404, 'NOT_FOUND', 'Endpoint not found.');
    }
    const [method, pattern, operation, read] = route;
    const match = pattern.exec(path).map((part, index) => (index ? decodeSegment(part) : part));
    const body = method === 'POST' ? bodyObject(await jsonBody(req)) : undefined;
    const key = req.headers['idempotency-key'];
    const result = await buyerOperations(store)[operation](principal, read(match, url, body), key === undefined ? undefined : String(key));
    send(operation === 'request_quotes' ? 201 : 200, result);
    return true;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    decorate(error);
    if (error.status === 401) res.setHeader('WWW-Authenticate', challenge(expected));
    if (error.status === 429 && error.retryAfterSeconds) res.setHeader('Retry-After', String(error.retryAfterSeconds));
    send(error.status, { error: { code: error.code, message: error.message, requestId,
      ...(error.nextStep ? { nextStep: error.nextStep } : {}),
      ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      ...(error.validCategories ? { validCategories: error.validCategories } : {}) } });
    return true;
  }
}

module.exports = { buyerApi, buyerOperations, deliveryFile, authBudget, authFailed, BUYER_OPERATIONS, NEXT_STEPS, composeKey };
