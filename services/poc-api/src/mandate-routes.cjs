'use strict';

// Principal (cookie) routes for mandates, approvals, receipts and AI activity
// (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §4.3). Mounted inside
// app.cjs's unifiedBackend block (AHA-V1:principal-routes), after the Origin,
// cookie and CSRF checks. Thin: every rule lives in services/application/src/mandates.cjs.
// Returns true when it handled the request. Serves nothing without the capability.

const UUID = '[0-9a-f-]{36}';
const MANDATE = new RegExp(`^/api/mandates/(${UUID})$`);
const MANDATE_STATUS = new RegExp(`^/api/mandates/(${UUID})/status$`);
const APPROVAL = new RegExp(`^/api/mandate-approvals/(${UUID})$`);
const RECEIPT = new RegExp(`^/api/tasks/(${UUID})/receipt$`);
const HIRE = new RegExp(`^/api/tasks/(${UUID})/hire$`);

async function mandateRoutes({ path, method, url, req, actor, key, store, send, jsonBody }) {
  if (!store.features?.agentBuyers) return false;
  const reply = async (status, work) => { send(status, await work()); return true; };
  if (!path.startsWith('/api/mandate') && path !== '/api/ai-activity' && !RECEIPT.test(path) && !HIRE.test(path)) return false;

  if (path === '/api/mandates' && method === 'GET') return reply(200, () => store.mandates(actor));
  if (path === '/api/mandates' && method === 'POST') return reply(201, async () => store.createMandate(actor, await jsonBody(req), key));
  let match = path.match(MANDATE);
  if (match && method === 'GET') return reply(200, () => store.mandate(actor, match[1]));
  if (match && method === 'PATCH') return reply(200, async () => store.updateMandate(actor, match[1], await jsonBody(req), key));
  match = path.match(MANDATE_STATUS);
  if (match && method === 'POST') return reply(200, async () => store.setMandateStatus(actor, match[1], await jsonBody(req), key));
  if (path === '/api/mandate-approvals' && method === 'GET') return reply(200, () => store.mandateApprovals(actor, { status: url.searchParams.get('status') || undefined }));
  match = path.match(APPROVAL);
  if (match && method === 'POST') return reply(200, async () => store.decideMandateApproval(actor, match[1], await jsonBody(req), key));
  if (path === '/api/ai-activity' && method === 'GET') return reply(200, () => store.aiActivity(actor));
  match = path.match(RECEIPT);
  if (match && method === 'GET') return reply(200, () => store.receipt(actor, match[1]));
  match = path.match(HIRE);
  if (match && method === 'POST') return reply(200, async () => store.acceptOffer(actor, match[1], await jsonBody(req), key));
  return false;
}

module.exports = { mandateRoutes };
