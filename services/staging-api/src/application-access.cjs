'use strict';
const { composeIdentity } = require('../../application/src/compose.cjs');
const { fail } = require('../../poc-api/src/security.cjs');
const { BUYER_AGENT_COMMANDS } = require('../../application/src/agent-connections.cjs');

// AHA-V1:managed-buyer (build contract §3.6, §11). An AI actor (a buyer token's
// principal, `actor.agent`) may call only the managed allowlist column, by the
// names this guard sees (`marketplace.<name>`). On every call it is re-validated
// through the application by tokenId (verifyAgentActor: token, connection and
// principal still current) and its person's memberships are read again from the
// membership authority. It never goes through refreshActor: an AI holds no browser
// session, and a cookie principal must never be minted for it. Where AI buyers are
// off (no `agentBuyers` capability, or no membership resolver), every AI call is
// refused, as in v1.
const MANAGED_BUYER_COMMANDS = new Set(BUYER_AGENT_COMMANDS.map(entry => entry.managed));
function carriesAgent(value) {
  return !!(value && typeof value === 'object' && (value.agent || value.actor?.agent));
}
function refusal(status, code, message) {
  try { fail(status, code, message); }
  catch (error) { return Promise.reject(error); }
}
const agentBuyerRefusal = () => refusal(403, 'AGENT_BUYERS_LOCAL_ONLY', 'AI buyers aren’t available on this Relay yet.');
const agentActionRefusal = () => refusal(403, 'AI_ACTION_UNAVAILABLE', 'Your AI can’t do this here.');

// These methods authorize a supplier credential themselves, or are invoked only
// by internal workers/provider event handlers. New application methods default
// to requiring a fresh browser principal, not to bypassing this boundary.
const INTERNAL = new Set([
  'runtimePrincipal',
  'heartbeat',
  'assignments',
  'claim',
  'progress',
  'submit',
  'failExecution',
  'qualificationJobs',
  'submitQualification',
  'evaluationJobs',
  'submitEvaluation',
  'supplierEvents',
  'supplierAssignment',
  'supplierOpportunities',
  'supplierAssignments',
  'reconcileScoping',
  'waitForScoping',
  'reconcileFileScans',
  'reconcileApps',
  'reconcileSchedules',
  'reconcilePayments',
  'reconcileExecutions',
  'reconcileAutoAccept',
  'receivePaymentEvent',
  'readAgentTool',
  'requestToolPermission',
  'requestAccess',
  'readAccess',
  'endBlocked',
  // The buyer's Relay Connector authenticates with its own key.
  'connectorHello',
  'connectorNextRead',
  'connectorAnswer',
  // AHA-V1:managed-buyer. OAuth and the buyer token authorize themselves; the
  // seller's negotiation feed and its answer to a counter authorize the supplier
  // credential (§3.6), like claim and submit. respondToCounter takes the runtime
  // principal first, so it can't take the actor-first supplier path below (found
  // by the hosted end-to-end test, contract §13.6).
  'buyerPrincipal',
  'registerOAuthClient',
  'exchangeOAuthToken',
  'negotiations',
  'respondToCounter',
]);
const SUPPLIER_COMMANDS = new Set([
  'marketplace.quote',
  'supplierMessage',
  'proposeChange',
]);
function composeManagedAccess(identity, application, refreshActor, boundary, { resolveMemberships } = {}) {
  const runtimePrincipals = new WeakSet();
  const guarded = (work) => (boundary ? boundary.run(work) : work());
  const agentBuyers = !!application.features?.agentBuyers && typeof application.verifyAgentActor === 'function' && typeof resolveMemberships === 'function';
  // The AI's actor for one call: the token re-validated now, the person's current
  // memberships, nothing taken from the caller beyond user id and agent ids.
  async function currentAgentActor(actor) {
    await application.verifyAgentActor(actor);
    let memberships;
    try { memberships = await resolveMemberships(actor.user.id); }
    catch (error) {
      if (error.code === 'OPERATOR_UNAVAILABLE') fail(401, 'CONNECTION_REVOKED', 'This AI connection is no longer available.');
      throw error;
    }
    if (!Array.isArray(memberships) || !memberships.length) fail(401, 'CONNECTION_REVOKED', 'This AI connection is no longer available.');
    const { connectionId, mandateId, tokenId, scopes } = actor.agent;
    return Object.freeze({ user: Object.freeze({ id: actor.user.id, name: actor.user.name }), memberships, scope: 'app', recoveryRequired: false,
      agent: Object.freeze({ connectionId, mandateId, tokenId, scopes: Object.freeze([...(scopes || [])]) }) });
  }
  function wrapAgent(name, fn) {
    if (!agentBuyers || !MANAGED_BUYER_COMMANDS.has(name)) return null;
    return (actor, ...args) => guarded(async () => {
      if (!actor?.agent || !actor.user?.id || actor.onBehalfOf || actor.organization) fail(403, 'AI_ACTION_UNAVAILABLE', 'Your AI can’t do this here.');
      return fn(await currentAgentActor(actor), ...args);
    });
  }
  function wrap(name, fn) {
    const inner = wrapMethod(name, fn);
    const agent = wrapAgent(name, fn);
    return (...args) => {
      if (!carriesAgent(args[0])) return inner(...args);
      if (!agentBuyers) return agentBuyerRefusal();
      // A principal handed to an internal method never carries an AI.
      return agent && args[0]?.agent ? agent(...args) : agentActionRefusal();
    };
  }
  function wrapMethod(name, fn) {
    if (name === 'runtimePrincipal')
      return (...args) =>
        guarded(async () => {
          const principal = await fn(...args);
          runtimePrincipals.add(principal);
          return principal;
        });
    // These wait on someone else (a model job, a buyer's system or Relay Connector);
    // their own reads and transactions take the boundary per step.
    if (['waitForScoping', 'reconcileFileScans', 'readAccess', 'connectorNextRead'].includes(name)) return fn;
    if (INTERNAL.has(name)) return (...args) => guarded(() => fn(...args));
    return (actor, ...args) =>
      guarded(async () => {
        // Only principals minted by this store may enter the supplier alternative.
        // The domain command still checks current key, scope and ownership.
        const runtime = args.at(-1);
        if (
          SUPPLIER_COMMANDS.has(name) &&
          runtime &&
          runtimePrincipals.has(runtime) &&
          runtime.actor === actor
        ) {
          return fn(actor, ...args);
        }
        const current = await refreshActor(actor);
        if (current.scope !== 'app')
          fail(
            403,
            'RECOVERY_ONLY',
            'Finish resetting your password before continuing.',
          );
        return fn(current, ...args);
      });
  }
  const guardedApplication = {};
  for (const [name, value] of Object.entries(application)) {
    if (typeof value === 'function')
      guardedApplication[name] = wrap(name, value);
    else if (name === 'marketplace')
      guardedApplication[name] = Object.fromEntries(
        Object.entries(value).map(([method, fn]) => [
          method,
          typeof fn === 'function' ? wrap(`marketplace.${method}`, fn) : fn,
        ]),
      );
    else guardedApplication[name] = value;
  }
  return composeIdentity(identity, guardedApplication);
}
module.exports = { composeManagedAccess, MANAGED_BUYER_COMMANDS };
