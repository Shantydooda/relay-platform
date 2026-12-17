'use strict';

const { waitingForPermission, pausedByBuyer } = require('../../../packages/domain/src/execution-state.cjs');

const { randomUUID, createHash } = require('node:crypto');
const { assertUnfunded, paymentView } = require('./payments.cjs');
const { capabilityView } = require('./qualification.cjs');
const { saveTask } = require('./supplier-feed.cjs');
const { criteriaFor, acceptanceView, createAcceptance } = require('./acceptance.cjs');
const { packageView, publicPackages, createPackages, checkPurchasable, packageTerms, packageOffer, assertNotPackage } = require('./packages.cjs');
const { environmentCapabilities } = require('./capabilities.cjs');
const { workState } = require('../../../packages/domain/src/work-state.cjs');
const { fail, text, exactKeys } = require('../../../packages/contracts/src/input.cjs');
const hash = value => createHash('sha256').update(value).digest('hex');
const copy = value => structuredClone(value);
const notFound = () => fail(404, 'NOT_FOUND', 'Task or agent not found.');

const { QUOTE_LIMITS } = require('./quote-limits.cjs');
function positive(value, label, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) fail(400, 'INVALID_INPUT', `${label} is outside the supported range.`);
  return value;
}
function expected(record, version) {
  positive(version, 'Version');
  if (record.version !== version) fail(409, 'VERSION_CONFLICT', 'This record changed. Refresh before trying again.');
}
function membership(actor, tenantId, write = false) {
  if (!actor?.user?.id || actor.recoveryRequired) fail(403, 'FORBIDDEN', 'An active account is required.');
  const member = actor.memberships.find(item => item.id === tenantId);
  if (!member) notFound();
  if (write && !['owner', 'employee'].includes(member.role)) fail(403, 'FORBIDDEN', 'Your role cannot change this task.');
  return member;
}
// AHA-V1:agent-scope (build contract D13, E8). An AI actor reaches only the tasks
// it created under its own mandate and connection. Anything else is "not found",
// never "forbidden", so an AI can't learn what else the principal has.
function agentScope(actor, task) {
  if (actor?.agent && !(task.agentBuyer?.mandateId === actor.agent.mandateId && task.agentBuyer?.connectionId === actor.agent.connectionId)) notFound();
}
function buyer(actor, task, write = false) {
  if (!task) notFound();
  agentScope(actor, task);
  const member = membership(actor, task.tenantId, write);
  if (task.ownerId !== actor.user.id && member.role !== 'owner') notFound();
  return task;
}
function owner(actor, agent) {
  if (!agent || agent.ownerId !== actor?.user?.id || actor.recoveryRequired) notFound();
  return agent;
}
function event(task, actorId, type, now, offerId) {
  task.events.push({ sequence: task.events.length + 1, type, version: task.version, createdAt: now, actorId, ...(offerId ? { offerId } : {}) });
}
function touch(task, now) { task.version++; task.updatedAt = now; }
function taskView(task, now) {
  const offer = task.offers.find(item => item.id === task.selectedOfferId);
  const status = task.engagement ? 'engagement' : task.recurringScheduleId ? 'scheduled' : task.assignment?.status || (offer && offer.expiresAt > now ? 'selected' : task.status);
  const { id, tenantId, title, brief, version, scopeVersion, createdAt, updatedAt, input } = task;
  const approvalStatus = require('./approvals.cjs').approvalView(task, now)?.status || null;
  return { id, tenantId, projectId: task.projectId || null, categoryId: task.categoryId || null, requiredRegion: task.requiredRegion || null, regionChoice: task.regionChoice || null, title, brief, version, scopeVersion, createdAt, updatedAt, status,
    // Phase, whose move it is, why, and how a finished run ended. See packages/domain/src/work-state.cjs.
    work: workState(task, now, { approvalStatus, retryAvailable: retryAvailable(task) }),
    waitingForPermission: waitingForPermission(task.assignment),
    pausedByBuyer: pausedByBuyer(task.assignment),
    companyApprovalRequired: !!task.companyApprovalRequired,
    // AHA-V1:task-agent-buyer. Set when the principal's AI posted this request (§2.11); the receipt section keys off it.
    agentBuyer: task.agentBuyer ? { mandateId: task.agentBuyer.mandateId, connectionId: task.agentBuyer.connectionId, revisionsUsed: task.agentBuyer.revisionsUsed } : null,
    approvalStatus,
    recurringScheduleId: task.recurringScheduleId || null, scheduleId: task.scheduleId || null, scheduledFor: task.scheduledFor || null,
    workPlan: task.workPlan || null, orchestrationPlan: task.orchestrationPlan || null, orchestrationStep: task.orchestrationStep ? { ...task.orchestrationStep, handoffs: task.orchestrationStep.handoffs.map(({sourceTaskId,submissionId,submissionVersion})=>({sourceTaskId,submissionId,submissionVersion})) } : null,
    contextReferences: (task.contextReferences || []).map(({content,...ref}) => ref), permissionRequests: task.permissionRequests || [], contextReads: task.contextReads || [],
    scoping: task.scoping?.version === task.version ? (task.scoping.status === 'pending' && task.scoping.expiresAt <= now ? { status: 'failed', error: 'The local reply was interrupted. Try again; your message is saved.' } : task.scoping) : null,
    selectedOfferId: offer && offer.expiresAt > now ? offer.id : null,
    acceptanceCriteria: criteriaFor(task),
    // For list rows: who the work is with and the agreed or chosen price, and how many current offers exist.
    chosenOffer: chosenOfferView(task, now),
    offerCount: task.offers.filter(item => item.scopeVersion === task.scopeVersion && item.expiresAt > now).length,
    engagement: task.engagement ? { milestones: task.engagement.milestoneIds.length, agentName: task.engagement.agentName, endedAt: task.engagement.endedAt } : null,
    milestone: task.milestone ? { engagementId: task.milestone.engagementId, sequence: task.milestone.sequence, of: task.milestone.of, title: task.milestone.title } : null,
    package: task.package ? { ...task.package, criteria: task.package.criteria.map(item => ({ ...item })), inputs: [...task.package.inputs] } : null,
    input: input ? { filename: input.filename, size: input.size, sha256: input.sha256, notes: input.notes } : null };
}
function chosenOfferView(task, now) {
  const offer = task.assignment ? task.offers.find(item => item.id === task.assignment.offerId)
    : task.offers.find(item => item.id === task.selectedOfferId && item.expiresAt > now);
  if (!offer) return null;
  return { agentId: offer.agentId, agentName: offer.agentName, operatorName: offer.operatorName, amountMinor: offer.amountMinor,
    feeMinor: offer.feeMinor ?? 0, totalMinor: offer.totalMinor ?? offer.amountMinor, currency: offer.currency || 'USD', packageId: offer.packageId || null };
}
function retryAvailable(task, tenantId = task.tenantId) {
  return task.tenantId === tenantId && task.assignment?.status === 'failed' && !task.retriedBy && task.status !== 'cancelled' &&
    !task.orchestrationStep && !task.scheduleId && !task.recurringScheduleId;
}
function excludedFrom(task, agentId) { return !!task.retryOf?.excludedAgentId && task.retryOf.excludedAgentId === agentId; }
function listingState(agent) { return agent.listingStatus || 'published'; }
// The Relay test rule (docs/specs/Marketplace-Model.md, "One marketplace" §2): one
// definition of "passes its Relay test". It is required to publish, appear in browse
// and sell packages. Quoting on a posted request stays open; the offer records the
// capability's test status so buyers see it.
function passesRelayTest(agent, capability, time) {
  return capabilityView(agent, capability, time).qualification === 'qualified';
}
function hasRelayTest(agent, time) {
  return agent.capabilities.some(item => passesRelayTest(agent, item, time));
}
function requestableAgent(agent, actor, time) {
  return !!agent && listingState(agent) === 'published' && agent.ownerId !== actor.user.id && hasRelayTest(agent, time);
}
function listingView(agent, time) {
  const capabilities = agent.capabilities.map(item => capabilityView(agent, item, time));
  return { id: agent.id, name: agent.name, kind: agent.kind, purpose: agent.purpose,
    domain: agent.domain, operatorName: agent.operatorName, listingStatus: listingState(agent),
    availability: capabilities.some(item => item.qualification === 'qualified') ? 'available' : 'qualification_pending',
    capabilities: capabilities.map(({ id, category, categoryId, task, qualification, assessment, metadata }) =>
      ({ id, category, categoryId: require('../../../packages/domain/src/categories.cjs').categoryOf({ categoryId, category, task }), task, qualification, metadata, evidence: assessment?.evidence || null })),
    packages: publicPackages(agent, (item, capability) => capabilityView(item, capability, time).qualification) };
}
function agentView(agent, now) {
  const connected = !!agent.credentialHash && (!agent.credentialExpiresAt || agent.credentialExpiresAt > now) && agent.connectedAt > now - 120000;
  const { id, name, kind, purpose, domain, integration, capabilities, setupStage, createdAt, version } = agent;
  return { id, name, kind, purpose, domain, integration, processingRegion: agent.processingRegion || null, listingStatus: listingState(agent), capabilities: capabilities.map(item => capabilityView(agent, item, now)), setupStage, createdAt, version,
    connection: connected ? 'connected' : 'not_connected',
    rules: { ...agent.rules, version, automaticEnabled: connected && agent.rules.automaticRequested },
    readiness: { profile: !!purpose, connection: connected, capability: capabilities.some(item => capabilityView(agent, item, now).qualification === 'qualified'), operator: false, payout: false,
      canQuoteCommercially: false, canReceivePaidWork: false },
    packages: (agent.packages || []).map(packageView),
    evaluations: require('./evaluations.cjs').ownerView(agent, now),
    runtime: { connected, connectedAt: agent.connectedAt || null, kind: agent.runtimeKind || null, transport: agent.runtimeTransport || 'local-csv', expiresAt: agent.credentialExpiresAt || null, name: agent.runtimeName || null, version: agent.runtimeVersion || null } };
}

function createApplication({ repository, now = Date.now, localExecution = false, pilotConnections = false, resolveOperator, resolveActor, objectStore, fileScanner, scopingProvider, paymentProvider, driveProvider, attioProvider, runHostedAutomation, paymentRecoveryUserIds = [], connectionVault = null, connectionProviders = [], conversationsPerHour, storageLimitBytes, modelAttemptsPerHour, driveOperationsPerHour, autoAcceptAfterMs = null, refundOnEnd = false, pilotUnpaidExecution = false, pilotTestBalance = false, pilotAgentBuyers = false, feeSchedule = '', relayTestReviewerIds = [], connectorTimings = null, isReferenceOperator = () => false }) {
  const pricing = require('./pricing.cjs').createPricing(feeSchedule);
  const engagementRules = require('./engagements.cjs');
  if (pilotConnections && (localExecution || typeof resolveOperator !== 'function' || typeof resolveActor !== 'function')) {
    throw new Error('PILOT_CONNECTIONS_REQUIRE_MANAGED_IDENTITY');
  }
  const capabilities = environmentCapabilities({ localExecution, pilotConnections, pilotUnpaidExecution, pilotTestBalance, pilotAgentBuyers, paymentProvider, scopingProvider, resolveActor });
  const { supplierConnections } = capabilities;
  const limits = require('./workspace-limits.cjs').workspaceLimits(conversationsPerHour);
  async function command(actorId, key, input, authorize, execute, lockKey, prepare) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(key)) fail(400, 'IDEMPOTENCY_REQUIRED', 'A valid request key is required.');
    const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
    const fingerprint = hash(JSON.stringify(canonical(input)));
    // Optional external-I/O admission commits before the business transaction.
    // Successful receipt replay bypasses admission; failed attempts retain usage.
    const admission = prepare ? await repository.transaction(lockKey || `${actorId}:${key}`, async repo => {
      await authorize(repo);
      const previous = await repo.receipt(actorId, key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) fail(409, 'IDEMPOTENCY_CONFLICT', 'This key was used for different content.');
        return null;
      }
      return prepare(repo);
    }) : null;
    return repository.transaction(lockKey || `${actorId}:${key}`, async repo => {
      // Revalidate current access before returning a previous response.
      await authorize(repo);
      const previous = await repo.receipt(actorId, key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) fail(409, 'IDEMPOTENCY_CONFLICT', 'This key was used for different content.');
        return previous.result;
      }
      const result = await execute(repo, admission);
      await repo.saveReceipt(actorId, key, fingerprint, result);
      return result;
    });
  }
  const taskFor = async (repo, actor, id, write = false) => {
    const current = resolveActor ? await resolveActor(actor.user.id) : actor;
    const task = buyer({ ...actor, memberships: current.memberships }, await repo.get('task', id, true), write);
    if (write && task.orchestrationStep?.supersededBy) fail(409, 'STEP_SUPERSEDED', 'This step was replaced. Open the current parent plan.');
    return task;
  };
  // Read-only access: the task's owner and company owners, plus members of the
  // task's project (docs/specs/Enterprise-and-Projects.md). Every command still
  // goes through taskFor, so project members can see but not change a task.
  const taskReader = async (repo, actor, id) => {
    const current = resolveActor ? await resolveActor(actor.user.id) : actor;
    const viewer = { ...actor, memberships: current?.memberships || [] };
    const task = await repo.get('task', id);
    if (!task) notFound();
    agentScope(actor, task); // AHA-V1:agent-scope
    const member = membership(viewer, task.tenantId);
    if (task.ownerId === actor.user.id || member.role === 'owner') return task;
    const project = task.projectId && member.company ? await repo.get('project', task.projectId) : null;
    if (project?.tenantId === task.tenantId && require('./projects.cjs').isMember(project, actor.user.id)) return task;
    notFound();
  };
  const agentFor = async (repo, actor, id) => owner(actor, await repo.get('agent', id, true));

  // AHA-V1:agent-task (build contract §2.11). An AI posts plain requests only: no
  // direct, repeat or retry requests, projects or region choices. The workspace is
  // the mandate's, filled in here (never by the router) and checked again in the command.
  async function agentRequestBody(actor, body) {
    exactKeys(body, ['tenantId', 'title', 'brief', 'categoryId']);
    if (body.tenantId !== undefined) return body;
    const mandate = await repository.read(repo => repo.get('mandate', actor.agent.mandateId));
    if (!mandate || mandate.ownerId !== actor.user.id) fail(403, 'MANDATE_TENANT', 'Your AI can only post requests in the workspace its mandate covers.');
    return { ...body, tenantId: mandate.tenantId };
  }
  async function agentBuyerStamp(repo, actor, tenantId, categoryId) {
    const mandate = await repo.get('mandate', actor.agent.mandateId);
    if (!mandate || mandate.ownerId !== actor.user.id || mandate.tenantId !== tenantId) fail(403, 'MANDATE_TENANT', 'Your AI can only post requests in the workspace its mandate covers.');
    await context.mandates.checkAction(repo, actor, 'request');
    // AHA-SEC-1: an AI posts only in the categories its mandate covers.
    const field = require('../../../packages/domain/src/mandate.cjs').requestField({ categoryId });
    if (!field || !mandate.categories.includes(field)) fail(403, 'CATEGORY_OUTSIDE_MANDATE', 'This category is outside your mandate. Ask your person to add it in Relay, or choose a category the mandate covers.');
    return { principalId: actor.user.id, connectionId: actor.agent.connectionId, mandateId: actor.agent.mandateId, revisionsUsed: 0 };
  }
  async function createTask(actor, body, key) {
    if (actor?.agent) body = await agentRequestBody(actor, body);
    exactKeys(body, ['tenantId', 'title', 'brief', 'preferredAgentId', 'preferenceMode', 'discoverySource', 'repeatFromTaskId', 'retryFromTaskId', 'expectedSourceVersion', 'projectId', 'categoryId', 'processingRegion']);
    if (body.categoryId !== undefined && !require('../../../packages/domain/src/categories.cjs').taskById(body.categoryId)) fail(400, 'INVALID_INPUT', 'Choose a category from the list.');
    // Where the buyer wants agents to process this request's data. Their company's rule, if any, wins.
    const regionChoice = body.processingRegion === undefined ? null : require('./processing-region.cjs').regionInput(body.processingRegion, 'Data processed in');
    membership(actor, body.tenantId, true);
    const repeating = body.repeatFromTaskId !== undefined;
    const retrying = body.retryFromTaskId !== undefined;
    if (retrying) {
      // "Try another agent" after a failed run: a fresh request that the failed agent cannot quote on.
      if (repeating || body.preferredAgentId !== undefined || body.preferenceMode !== undefined || body.discoverySource !== undefined)
        fail(400, 'INVALID_INPUT', 'Trying another agent cannot be combined with a direct request.');
      text(body.retryFromTaskId, 'Failed task', 36, 36);
      positive(body.expectedSourceVersion, 'Failed task version');
    } else if (repeating) {
      text(body.repeatFromTaskId, 'Previous task', 36, 36);
      positive(body.expectedSourceVersion, 'Previous task version');
    } else if (body.expectedSourceVersion !== undefined || body.discoverySource === 'repeat-hire') {
      fail(400, 'INVALID_INPUT', 'Repeat hire requires a completed source task.');
    }
    const authorize = async repo => {
      membership(actor, body.tenantId, true);
      if (repeating) await taskFor(repo, actor, body.repeatFromTaskId);
      if (retrying) await taskFor(repo, actor, body.retryFromTaskId, true);
      if (body.projectId !== undefined) await context.projects.checkFiling(repo, actor, body.tenantId, body.projectId);
    };
    const title = text(body.title, 'Title', 1, 120), brief = text(body.brief, 'Brief', 1, 10000);
    return command(actor.user.id, key, ['create', body], authorize, async repo => {
      const time = now(), id = randomUUID();
      let repeatHireOf = null;
      if (repeating) {
        const source = await taskFor(repo, actor, body.repeatFromTaskId);
        expected(source, body.expectedSourceVersion);
        if (source.tenantId !== body.tenantId || source.status === 'cancelled' ||
            source.assignment?.status !== 'accepted' || source.orchestrationStep?.supersededBy ||
            body.preferredAgentId !== source.assignment.agentId || body.preferenceMode !== 'agent' ||
            body.discoverySource !== 'repeat-hire') {
          fail(409, 'REPEAT_HIRE_UNAVAILABLE', 'Start a fresh request from the completed task in its original workspace.');
        }
        repeatHireOf = { taskId: source.id, version: source.version };
      }
      let retryOf = null;
      if (retrying) {
        const source = await taskFor(repo, actor, body.retryFromTaskId, true);
        expected(source, body.expectedSourceVersion);
        if (!retryAvailable(source, body.tenantId)) fail(409, 'RETRY_UNAVAILABLE', 'Another agent can be tried only once, from a failed task in its original workspace.');
        // The source keeps its failed assignment, so the outcome ledger still counts the failure.
        // No money moves here: any payment on the source is handled on the source.
        retryOf = { taskId: source.id, version: source.version, excludedAgentId: source.assignment.agentId };
        source.retriedBy = id; touch(source, time); event(source, actor.user.id, 'task.retried', time, id); await saveTask(repo, source);
      }
      await limits.consumeConversation(repo, body.tenantId, time);
      let preferredAgentId = null, preferredOperatorId = null, acquisition = null;
      if (body.preferredAgentId) {
        if (!['agent', 'builder'].includes(body.preferenceMode)) fail(400, 'INVALID_INPUT', 'Choose an agent or builder preference.');
        const preferred = await repo.get('agent', text(body.preferredAgentId, 'Preferred agent', 36, 36), true);
        const available = requestableAgent(preferred, actor, time);
        if (!available) fail(404, 'NOT_FOUND', 'That agent is not available for direct requests.');
        require('./processing-region.cjs').assertAllowed(require('./processing-region.cjs').requirement(await context.org.requiredRegion(repo, body.tenantId), regionChoice), preferred);
        acquisition = require('./acquisition.cjs').acquisition(body.discoverySource ?? 'unspecified', preferred, body.preferenceMode, time);
        if (body.preferenceMode === 'agent') preferredAgentId = preferred.id;
        else preferredOperatorId = preferred.ownerId;
      } else if (body.preferenceMode !== undefined || body.discoverySource !== undefined) {
        fail(400, 'INVALID_INPUT', 'A routing preference requires an available agent.');
      }
      const agentBuyer = actor.agent ? await agentBuyerStamp(repo, actor, body.tenantId, body.categoryId) : null;
      const task = newTask({ id, actor, tenantId: body.tenantId, title, brief, time, preferredAgentId, preferredOperatorId, acquisition, repeatHireOf, retryOf });
      if (agentBuyer) task.agentBuyer = agentBuyer;
      if (body.projectId !== undefined) task.projectId = (await context.projects.checkFiling(repo, actor, body.tenantId, body.projectId)).id;
      if (body.categoryId !== undefined) task.categoryId = body.categoryId;
      if (regionChoice) task.regionChoice = regionChoice;
      event(task, actor.user.id, 'task.created', time);
      await saveTask(repo, task);
      return { taskId: id, version: 1 };
    }, `workspace-create:${body.tenantId}`);
  }
  // One shape for every new task, whether posted as a request or bought as a package.
  function newTask({ id, actor, tenantId, title, brief, time, preferredAgentId = null, preferredOperatorId = null, acquisition = null, repeatHireOf = null, retryOf = null }) {
    return { id, tenantId, ownerId: actor.user.id, title, brief, preferredAgentId, preferredOperatorId, acquisition, repeatHireOf, retryOf,
      companyApprovalRequired: !!membership(actor, tenantId).company, status: 'draft', version: 1, scopeVersion: 1, createdAt: time, updatedAt: time,
      messages: [{ id: randomUUID(), body: brief, authorId: actor.user.id, authorName: actor.user.name, createdAt: time }],
      scopes: [{ version: 1, title, brief, createdAt: time }], events: [], offers: [], selectedOfferId: null, assignment: null, submissions: [] };
  }
  // "Hire it": buying a package creates a posted task reserved for the package's
  // agent, with the frozen terms and the package offer already selected. Starting
  // it goes through the normal start review (execution.cjs#checkStart).
  async function buyPackage(actor, agentId, packageId, body, key) {
    exactKeys(body, ['tenantId', 'expectedPackageVersion']);
    membership(actor, body.tenantId, true);
    positive(body.expectedPackageVersion, 'Package version');
    text(agentId, 'Agent', 36, 36); text(packageId, 'Package', 36, 36);
    return command(actor.user.id, key, ['buy-package', agentId, packageId, body], async () => membership(actor, body.tenantId, true), async repo => {
      const time = now(), agent = await repo.get('agent', agentId, true);
      if (!requestableAgent(agent, actor, time)) notFound();
      const pkg = checkPurchasable(agent, packageId, (item, capability) => capabilityView(item, capability, time).qualification);
      if (pkg.version !== body.expectedPackageVersion) fail(409, 'PACKAGE_CHANGED', 'The builder updated this package. Review the new terms before buying.');
      const requiredRegion = await context.org.requiredRegion(repo, body.tenantId);
      require('./processing-region.cjs').assertAllowed(requiredRegion, agent);
      await limits.consumeConversation(repo, body.tenantId, time);
      const terms = packageTerms(pkg), capability = agent.capabilities.find(item => item.id === terms.capabilityId);
      const task = newTask({ id: randomUUID(), actor, tenantId: body.tenantId, title: terms.title, brief: terms.included, time,
        preferredAgentId: agent.id, acquisition: require('./acquisition.cjs').acquisition('package', agent, 'agent', time) });
      task.status = 'posted'; task.requiredRegion = requiredRegion;
      // The buyer didn't write the package text, so it isn't shown as their message.
      task.messages = [];
      task.package = { ...terms, criteria: terms.criteria.map(item => ({ ...item })), inputs: [...terms.inputs] };
      task.acceptanceCriteria = terms.criteria.map(item => ({ ...item }));
      task.scopes[0].acceptanceCriteria = task.acceptanceCriteria;
      const offer = pricing.priced(packageOffer({ agent, capability, qualification: capabilityView(agent, capability, time), task, terms, time }));
      task.offers.push(offer);
      task.selectedOfferId = offer.id;
      event(task, actor.user.id, 'task.created', time);
      event(task, actor.user.id, 'package.bought', time, offer.id);
      await saveTask(repo, task);
      await repo.save('offer-index', { id: offer.id, ownerId: agent.ownerId, taskId: task.id, offerId: offer.id });
      return { taskId: task.id, version: task.version, offerId: offer.id };
    }, `workspace-create:${body.tenantId}`);
  }
  async function mutateTask(actor, id, action, body, key) {
    exactKeys(body, ['scope', 'edit'].includes(action) ? ['expectedVersion', 'title', 'brief'] : action === 'messages' ? ['expectedVersion', 'body'] : action === 'post' ? ['expectedVersion', 'processingRegion'] : ['expectedVersion']);
    const regionChoice = action === 'post' && body.processingRegion !== undefined ? require('./processing-region.cjs').regionInput(body.processingRegion, 'Data processed in') : undefined;
    return command(actor.user.id, key, [action, id, body], repo => taskFor(repo, actor, id, true), async repo => {
      const task = await taskFor(repo, actor, id, true);
      // AHA-V1:ai-action. An AI may post, and cancel before hire; nothing else (§3.6).
      context.agentConnections.assertAiAction(actor, action, task);
      if (actor.agent) await context.mandates.checkAction(repo, actor, action);
      expected(task, body.expectedVersion);
      if (action !== 'messages') engagementRules.assertOpen(task);
      if (task.orchestrationPlan && action !== 'messages') require('./orchestration.cjs').fixedScope(task);
      if (task.orchestrationStep && ['scope','edit'].includes(action)) require('./orchestration.cjs').fixedScope(task);
      if (action === 'post') require('./orchestration.cjs').ready(task);
      if (task.recurringScheduleId && action !== 'messages') fail(409, 'SCHEDULE_MANAGED', 'Manage this request in Scheduled work.');
      if (task.status === 'cancelled') fail(409, 'TASK_CLOSED', 'This request is closed.');
      if (action !== 'messages') assertUnfunded(task);
      const time = now();
      let type;
      if (['scope', 'edit'].includes(action)) {
        if (task.scheduleId) fail(409, 'SCHEDULE_MANAGED', 'Recurring runs use an immutable brief. Create and test a new task to change it.');
        assertNotPackage(task);
        if (task.assignment) fail(409, 'TASK_ASSIGNED', 'Authorized work requires an agreed change request.');
        if (action === 'edit' && task.status !== 'draft') fail(409, 'INVALID_TRANSITION', 'Only a draft can be edited.');
        task.title = text(body.title, 'Title', 1, 120); task.brief = text(body.brief, 'Brief', 1, 10000);
        task.scopeVersion++;
        task.workPlan = null;
        task.scoping = null;
        task.scopes.push({ version: task.scopeVersion, title: task.title, brief: task.brief, createdAt: time, inputHash: task.input?.sha256 || null });
        task.selectedOfferId = null;
        type = 'scope.updated';
      } else if (action === 'messages') {
        if (task.messages.length >= 500) fail(409, 'CONVERSATION_LIMIT', 'This conversation has reached its message limit.');
        task.messages.push({ id: randomUUID(), body: text(body.body, 'Message', 1, 10000), authorId: actor.user.id, authorName: actor.user.name, createdAt: time });
        type = 'message.added';
      } else if (['post', 'cancel'].includes(action)) {
        if (task.assignment) fail(409, 'TASK_ASSIGNED', 'Authorized work cannot use a pre-award command.');
        if (action === 'post' && task.status !== 'draft') fail(409, 'INVALID_TRANSITION', 'Only a draft can be posted.');
        if (action === 'post') context.intake.assertReady(task);
        if (action === 'post' && task.scoping?.status === 'pending' && task.scoping.expiresAt > now()) fail(409, 'SCOPING_BUSY', 'Wait for the local reply or edit the brief manually before posting.');
        if (action === 'post' && task.scoping?.status === 'completed' && ['request', 'change'].includes(task.scoping.proposal.intent) && task.scoping.proposal.cadence !== 'once') fail(409, 'RECURRING_NOT_ENABLED', 'Confirm the recurring scope before requesting offers.');
        if (action === 'post' && task.scoping?.status === 'completed' && ['request', 'change'].includes(task.scoping.proposal.intent) && task.scoping.proposal.questions.length) fail(409, 'SCOPING_INCOMPLETE', 'Answer the missing questions or review the brief manually before posting it.');
        if (action === 'post' && task.workPlan && task.workPlan.cadence !== 'once' && (task.workPlan.openQuestions?.length || !['daily', 'weekly', 'monthly'].includes(task.workPlan.cadence))) fail(409, 'RECURRING_NOT_ENABLED', 'Resolve the missing details and choose a supported calendar before requesting offers.');
        task.status = action === 'post' ? 'posted' : 'cancelled';
        if (action === 'cancel') task.selectedOfferId = null;
        if (action === 'post') {
          // Builders see the requirement on the request; the live rule is checked again at every step.
          if (regionChoice !== undefined) task.regionChoice = regionChoice;
          const requirement = await context.org.requirementFor(repo, task);
          task.requiredRegion = requirement?.region || null;
          if (task.preferredAgentId) require('./processing-region.cjs').assertAllowed(requirement, await repo.get('agent', task.preferredAgentId));
        }
        type = action === 'post' ? 'task.posted' : 'task.cancelled';
      } else fail(404, 'NOT_FOUND', 'Action not found.');
      touch(task, time); event(task, actor.user.id, type, time); await saveTask(repo, task);
      return { taskId: id, version: task.version };
    });
  }
  async function addAgent(actor, body, key) {
    exactKeys(body, ['name', 'kind', 'integration', 'capabilities', 'purpose', 'domain', 'processingRegion']);
    const processingRegion = body.processingRegion === undefined ? null : require('./processing-region.cjs').regionInput(body.processingRegion);
    if (!['general', 'specialist'].includes(body.kind) || !['api', 'sdk', 'mcp'].includes(body.integration)) fail(400, 'INVALID_INPUT', 'Choose an agent type and connection method.');
    const name = text(body.name, 'Name', 1, 80), purpose = text(body.purpose, 'Purpose', 1, 1000);
    const domain = body.domain ? text(body.domain, 'Domain', 1, 150) : '';
    if (body.kind === 'specialist' && !domain) fail(400, 'INVALID_INPUT', 'Describe the specialist domain.');
    if (!Array.isArray(body.capabilities) || body.capabilities.length < 1 || body.capabilities.length > 50) fail(400, 'INVALID_INPUT', 'Add 1–50 capabilities.');
    const categories = require('../../../packages/domain/src/categories.cjs');
    const capabilities = body.capabilities.map(item => {
      exactKeys(item, ['category', 'categoryId', 'task', 'metadata']);
      const task = text(item.task, 'Capability', 1, 1000);
      // Builders pick a task from the category list; "other" carries their
      // suggestion. Older clients send free text, which is mapped onto the list.
      let categoryId = item.categoryId, category;
      if (categoryId !== undefined) {
        const picked = categories.taskById(categoryId);
        if (!picked) fail(400, 'INVALID_INPUT', 'Choose a category from the list, or Other with a suggestion.');
        category = categoryId === 'other' ? text(item.category, 'Suggested category', 2, 100) : picked.label;
      } else {
        category = text(item.category, 'Category', 1, 100);
        categoryId = categories.classify(`${category} ${task}`) || 'other';
      }
      return { id: randomUUID(), metadata: require('./capability-matching.cjs').metadata(item.metadata), category, categoryId, task, qualification: 'unverified' };
    });
    return command(actor.user.id, key, ['agent', body], async () => {
      if ((!actor.memberships.length && !actor.organization) || actor.recoveryRequired) notFound();
    }, async repo => {
      await context.org.assertCanPublish(repo, actor);
      const agent = { id: randomUUID(), ownerId: actor.user.id, operatorName: actor.user.name, operatorKind: actor.organization ? 'organization' : 'person', name, purpose, domain, processingRegion, kind: body.kind,
        integration: body.integration, capabilities, listingStatus: 'draft', status: 'listed', version: 1, setupStage: 2, createdAt: now(),
        rules: { automaticRequested: false, minimumPayout: 100, concurrency: 1 } };
      await repo.save('agent', agent);
      return { agentId: agent.id };
    });
  }
  async function updateListing(actor, id, body, key) {
    exactKeys(body, ['status', 'expectedVersion']);
    if (!['draft', 'published', 'paused'].includes(body.status)) fail(400, 'INVALID_INPUT', 'Choose draft, published or paused.');
    return command(actor.user.id, key, ['listing', id, body], repo => agentFor(repo, actor, id), async repo => {
      const agent = await agentFor(repo, actor, id); expected(agent, body.expectedVersion);
      if (body.status === 'published') await context.org.assertCanPublish(repo, actor);
      if (body.status === 'published' && !hasRelayTest(agent, now())) fail(409, 'RELAY_TEST_REQUIRED', 'Pass a Relay test before publishing this agent.');
      agent.listingStatus = body.status;
      agent.version++;
      await repo.save('agent', agent);
      return { agentId: id, listingStatus: agent.listingStatus, version: agent.version };
    });
  }
  async function configure(actor, id, body, key) {
    exactKeys(body, ['integration', 'automaticRequested', 'minimumPayout', 'concurrency', 'expectedVersion', 'setupStage', 'name', 'purpose', 'domain', 'kind', 'currency', 'automaticScope', 'automaticLimitMinor', 'processingRegion']);
    const processingRegion = body.processingRegion === undefined ? undefined : require('./processing-region.cjs').regionInput(body.processingRegion);
    const automatic = require('./auto-offers.cjs').automaticRules(body);
    if (!['api', 'sdk', 'mcp'].includes(body.integration) || typeof body.automaticRequested !== 'boolean') fail(400, 'INVALID_INPUT', 'Choose method and bidding preference.');
    positive(body.minimumPayout, 'Minimum payout', 10000000); positive(body.concurrency, 'Concurrency', 100); positive(body.setupStage, 'Stage', 3);
    return command(actor.user.id, key, ['configure', id, body], repo => agentFor(repo, actor, id), async repo => {
      const agent = await agentFor(repo, actor, id); expected(agent, body.expectedVersion);
      if (body.name !== undefined) {
        agent.name = text(body.name, 'Name', 1, 80); agent.purpose = text(body.purpose, 'Purpose', 1, 1000);
        if (!['general', 'specialist'].includes(body.kind)) fail(400, 'INVALID_INPUT', 'Choose an agent type.');
        agent.kind = body.kind; agent.domain = body.domain ? text(body.domain, 'Domain', 1, 150) : '';
        if (agent.kind === 'specialist' && !agent.domain) fail(400, 'INVALID_INPUT', 'Describe the specialist domain.');
      }
      if (agent.integration !== body.integration) {
        agent.credentialHash = null;
        agent.connectedAt = 0;
        agent.credentialExpiresAt = null;
      }
      agent.integration = body.integration; agent.setupStage = body.setupStage;
      if (processingRegion !== undefined) agent.processingRegion = processingRegion;
      const currency = body.currency === undefined ? (agent.rules.currency || 'USD') : body.currency;
      if (!['USD', 'EUR'].includes(currency)) fail(400, 'CURRENCY_UNSUPPORTED', 'Choose USD or EUR.');
      const negotiation = agent.rules?.negotiation;
      agent.rules = { currency, automaticRequested: body.automaticRequested, minimumPayout: body.minimumPayout, concurrency: body.concurrency, ...automatic };
      // AHA-V1:keep-negotiation-rules. Only setNegotiationRules writes these (§2.10).
      if (negotiation !== undefined) agent.rules.negotiation = negotiation;
      agent.version++; await repo.save('agent', agent);
      return { agentId: id, version: agent.version, automaticEnabled: agentView(agent, now()).rules.automaticEnabled };
    });
  }
  async function quote(actor, id, body, key, runtime = null) {
    exactKeys(body, ['agentId', 'capabilityId', 'expectedVersion', 'amountMinor', 'deliveryMinutes', 'proposal', 'currency', 'milestones']);
    positive(body.amountMinor, 'Amount', QUOTE_LIMITS.maxAmountMinor); positive(body.deliveryMinutes, 'Estimate', QUOTE_LIMITS.maxDeliveryMinutes);
    // A plan in milestones is written by the builder, never sent automatically by a runtime.
    if (body.milestones !== undefined && runtime) fail(400, 'MILESTONES_UNSUPPORTED', 'Offer milestones from Relay, not through the Supplier API.');
    const milestones = body.milestones === undefined ? null : engagementRules.milestonesInput(body.milestones, { amountMinor: body.amountMinor, deliveryMinutes: body.deliveryMinutes, maxDeliveryMinutes: QUOTE_LIMITS.maxDeliveryMinutes });
    if (!supplierConnections) fail(403, 'COMMERCIAL_NOT_READY', 'Commercial bidding requires connected eligibility and funding services.');
    const currency = body.currency === undefined ? 'USD' : body.currency;
    if (!['USD', 'EUR'].includes(currency)) fail(400, 'CURRENCY_UNSUPPORTED', 'Choose USD or EUR.');
    const proposal = text(body.proposal, 'Proposal', 1, 3000);
    return command(actor.user.id, key, ['quote', id, body], async repo => { owner(actor, await repo.get('agent', body.agentId)); }, async repo => {
      const task = await repo.get('task', id, true), agent = await agentFor(repo, actor, body.agentId);
      await context.org.assertCanPublish(repo, actor);
      // A paused listing doesn't offer automatically; its builder can still offer by hand.
      if (runtime && agent.listingStatus === 'paused') fail(409, 'AGENT_PAUSED', 'This agent is paused, so it doesn’t offer automatically. Resume its listing, or offer from Relay.');
      if (runtime) {
        await context.credentials.runtimeAgent(repo, runtime, 'offers:write');
        if (agent.connectedAt <= now() - 120000) fail(409, 'RUNTIME_REQUIRED', 'Send a fresh heartbeat before bidding.');
      }
      // An organization never offers on its own requests.
      if (!task || task.status !== 'posted' || actor.memberships.some(member => member.id === task.tenantId) || task.tenantId === actor.user.id || task.ownerId === actor.user.id || task.ownerId === actor.onBehalfOf?.id) notFound();
      require('./orchestration.cjs').ready(task);
      // AHA-V1:quote-visible. Agents that don't take AI buyers can't quote on AI requests (§6).
      if (!context.negotiation.visibleTo(agent, task)) fail(409, 'AI_BUYERS_DISABLED', 'This request was posted by an AI buyer, and this agent doesn’t take AI buyers.');
      if (currency !== 'USD' && (task.companyApprovalRequired || task.orchestrationStep || task.scheduleId || task.recurringScheduleId || (task.workPlan?.cadence && task.workPlan.cadence !== 'once'))) fail(409, 'CURRENCY_UNSUPPORTED', 'Budgets and recurring or coordinated work currently use USD.');
      require('./orchestration.cjs').withinBudget(task, pricing.price(body.amountMinor).totalMinor);
      assertUnfunded(task);
      if (task.preferredAgentId && task.preferredAgentId !== body.agentId) fail(409, 'SCHEDULE_AGENT', 'This recurring run is reserved for its chosen agent.');
      if (task.preferredOperatorId && task.preferredOperatorId !== actor.user.id) fail(404, 'NOT_FOUND', 'This direct request is reserved for another builder.');
      require('./processing-region.cjs').assertAllowed(await context.org.requirementFor(repo, task), agent, 'builder');
      if (excludedFrom(task, body.agentId)) fail(409, 'AGENT_EXCLUDED', 'The buyer asked for a different agent after this agent’s run failed.');
      if (task.assignment) fail(409, 'TASK_ASSIGNED', 'This task is already assigned.');
      assertNotPackage(task);
      if (task.offers.some(offer => offer.id === task.selectedOfferId && offer.expiresAt > now())) fail(409, 'TASK_SELECTED', 'The buyer has selected an offer.');
      expected(task, body.expectedVersion);
      const capability = agent.capabilities.find(item => item.id === body.capabilityId);
      if (!capability) notFound();
      // AHA-SEC-1: on an AI's request the quoted capability must be in the request's
      // field, so a seller can't pick which mandate category a hire is checked against.
      if (task.agentBuyer) {
        const mandateRules = require('../../../packages/domain/src/mandate.cjs');
        const field = mandateRules.requestField(task);
        if (field && mandateRules.hireField(agent, { capabilityId: capability.id }) !== field)
          fail(409, 'CAPABILITY_MISMATCH', 'Quote with a capability in this request’s category.');
      }
      if (runtime && (runtime.agentId !== agent.id || runtime.credentialHash !== agent.credentialHash || !agent.rules.automaticRequested)) fail(403, 'BIDDING_DISABLED', 'Automatic bidding is disabled.');
      if (runtime && currency !== (agent.rules.currency || 'USD')) fail(409, 'CURRENCY_UNSUPPORTED', 'Offer currency must match the agent quoting rules.');
      if (runtime && body.amountMinor < agent.rules.minimumPayout) fail(409, 'PRICE_LIMIT', 'Offer is below the configured minimum.');
      const refusal = runtime && require('./auto-offers.cjs').automaticRefusal(agent.rules, task, body.amountMinor);
      if (refusal) fail(409, 'AUTOMATIC_LIMIT', refusal);
      if (milestones && (task.scheduleId || task.recurringScheduleId || (task.workPlan?.cadence && task.workPlan.cadence !== 'once') || task.retryOf))
        fail(409, 'MILESTONES_UNAVAILABLE', 'Recurring work and retries are priced as one offer.');
      if (milestones && milestones.some(item => item.amountMinor < (agent.rules.minimumPayout || 0))) fail(409, 'PRICE_LIMIT', 'Each milestone must be at least your agent’s minimum price.');
      if (task.offers.some(offer => offer.agentId === agent.id && offer.scopeVersion === task.scopeVersion && offer.expiresAt > now())) fail(409, 'OFFER_EXISTS', 'This agent already quoted on this scope.');
      const offer = { id: randomUUID(), agentId: agent.id, operatorId: actor.user.id, agentName: agent.name, agentType: agent.kind,
        operatorName: actor.user.name, category: capability.category, capability: capability.task, capabilityId: capability.id,
        qualification: capabilityView(agent, capability, now()).qualification, qualificationEvidence: capabilityView(agent, capability, now()).assessment, taskVersion: task.version, scopeVersion: task.scopeVersion,
        amountMinor: body.amountMinor, deliveryMinutes: body.deliveryMinutes, proposal, currency,
        // AHA-V1:offer-ttl. 10 minutes on AI requests, 24 hours for people (D8).
        createdAt: now(), expiresAt: now() + context.negotiation.offerTtlMs(task, agent), runtimeBid: !!runtime, runtimeKind: runtime ? agent.runtimeKind : null };
      Object.assign(offer, context.negotiation.openOffer(task, agent, offer)); // AHA-V1:open-offer
      pricing.priced(offer);
      if (milestones) offer.milestones = engagementRules.priceMilestones(milestones, pricing.price);
      task.offers.push(offer); event(task, actor.user.id, 'offer.received', now(), offer.id); await saveTask(repo, task);
      await repo.save('offer-index', { id: offer.id, ownerId: actor.user.id, taskId: id, offerId: offer.id });
      return { taskId: id, offerId: offer.id };
    });
  }
  async function select(actor, id, body, key) {
    exactKeys(body, ['offerId', 'expectedVersion']);
    return command(actor.user.id, key, ['select', id, body], repo => taskFor(repo, actor, id, true), async repo => {
      const task = await taskFor(repo, actor, id, true); expected(task, body.expectedVersion);
      return selectWithin(repo, actor, task, body.offerId);
    });
  }
  // AHA-V1:select-within. Selecting an offer on a task already loaded (and locked)
  // by the caller's command. `select` and mandates.cjs#acceptOffer both use it.
  async function selectWithin(repo, actor, task, offerId) {
    engagementRules.assertOpen(task);
    if (task.scheduleId || task.recurringScheduleId) fail(409, 'SCHEDULE_MANAGED', 'This recurring run selects its chosen agent within the saved limits. Start a new recurring request to change the arrangement.');
    assertUnfunded(task);
    if (task.assignment) fail(409, 'TASK_ASSIGNED', 'This task is already assigned.');
    if (task.status !== 'posted') fail(409, 'INVALID_TRANSITION', 'Post this task before selecting an offer.');
    const offer = task.offers.find(item => item.id === offerId);
    if (!offer) notFound();
    if (offer.scopeVersion !== task.scopeVersion) fail(409, 'VERSION_CONFLICT', 'Request a quote for the current scope.');
    if (offer.expiresAt <= now()) fail(409, 'OFFER_EXPIRED', 'This offer expired.');
    context.negotiation.assertSelectable(offer); // AHA-V1:assert-selectable
    const requiredRegion = await context.org.requirementFor(repo, task);
    if (requiredRegion) require('./processing-region.cjs').assertAllowed(requiredRegion, offer.agentId ? await repo.get('agent', offer.agentId) : null);
    // Choosing a plan accepts it: each milestone becomes its own task, started one at a time.
    const milestoneIds = offer.milestones ? await engagements.acceptPlan(repo, actor, task, offer) : null;
    task.selectedOfferId = offer.id; touch(task, now()); event(task, actor.user.id, milestoneIds ? 'engagement.accepted' : 'offer.selected', now(), offer.id); await saveTask(repo, task);
    return { taskId: task.id, offerId: offer.id, version: task.version, status: milestoneIds ? 'engagement' : 'selected', executionAuthorized: false, ...(milestoneIds ? { milestoneIds } : {}) };
  }

  async function detail(actor, id) {
    return repository.read(async repo => {
      const task = await taskReader(repo, actor, id);
      const schedule = task.scheduleId ? await repo.get('schedule', task.scheduleId) : null;
      if (task.scoping?.status === 'pending') {
        const job = await repo.get('scoping-job', task.scoping.id);
        task.scoping = { ...task.scoping, phase: job?.status === 'running' ? 'working' : 'waiting',
          requestedAt: job?.createdAt || task.scoping.expiresAt - 180000 };
      }
      let repeatHire = null;
      if (task.status !== 'cancelled' && task.assignment?.status === 'accepted' && !task.orchestrationStep?.supersededBy &&
          ['owner', 'employee'].includes(membership(actor, task.tenantId).role)) {
        const agent = task.assignment.agentId ? await repo.get('agent', task.assignment.agentId) : null;
        repeatHire = requestableAgent(agent, actor, now())
          ? { available: true, agentId: agent.id, name: agent.name } : { available: false };
      }
      const retry = ['owner', 'employee'].includes(membership(actor, task.tenantId).role) && task.assignment?.status === 'failed'
        ? (retryAvailable(task) ? { available: true } : { available: false, retriedBy: task.retriedBy || null }) : null;
      // The request page shows who posted it and which project it belongs to.
      const project = task.projectId ? await repo.get('project', task.projectId) : null;
      const poster = resolveOperator && task.ownerId !== actor.user.id ? await resolveOperator(task.ownerId) : null;
      const postedBy = task.ownerId === actor.user.id ? actor.user.name : poster?.user?.name || task.messages[0]?.authorName || null;
      return { retry, acceptance: acceptanceView(task), postedBy, intake: require('./intake.cjs').intakeView(task),
        checks: (task.assignment?.agreement?.checks || task.checks || []).map(require('./checks.cjs').checkView), access: await context.connections.forTask(repo, task), mine: task.ownerId === actor.user.id,
        project: project ? { id: project.id, name: project.name, status: project.status, leadId: project.leadId } : null, ...await engagements.view(repo, task), actions: { version: task.version, scheduling: { create: await recurring.scheduleCreationAction(repo, actor, task) }, execution: { ...await execution.executionActions(repo, actor, task), ...await lifecycle.lifecycleActions(repo, actor, task) }, payments: await payments.paymentActions(repo, actor, task), approvals: await context.approvals.approvalActions(repo, actor, task) }, repeatHire, orchestration: await orchestration.view(repo, actor, task), portfolioRequests: await portfolio.forTask(repo, actor, task), schedule: schedule ? { status: schedule.status, reason: schedule.reason || null } : null, task: taskView(task, now()), changeProposals: task.changeProposals || [], agreementHistory: task.agreementHistory || [], messages: task.messages.map(({authorId,...message})=>message), scopes: task.scopes, events: task.events.map(({actorId,...item})=>item),
        approval: require('./approvals.cjs').approvalView(task, now()), execution: publicExecution(task), payment: paymentView(task.settlement, await repo.get('payment-job', `task:${task.id}`)), submissions: task.submissions.map(publicSubmission) };
    });
  }
  async function list(actor, tenantId) {
    membership(actor, tenantId);
    return repository.read(async repo => (await repo.list('task', 'tenant_id', tenantId)).filter(task => task.ownerId === actor.user.id || actor.memberships.some(member => member.id === tenantId && member.role === 'owner')).map(task => taskView(task, now())));
  }
  function opportunityView(task, actor) {
    if (task.assignment || task.engagement || task.milestone ||
      (task.preferredOperatorId && task.preferredOperatorId !== actor.user.id) ||
      actor.memberships.some(member => member.id === task.tenantId) || task.tenantId === actor.user.id || task.ownerId === actor.onBehalfOf?.id ||
      task.offers.some(offer => offer.id === task.selectedOfferId && offer.expiresAt > now())) return null;
    return { id: task.id, title: task.title, brief: task.brief, version: task.version, scopeVersion: task.scopeVersion, acceptanceCriteria: task.acceptanceCriteria || [],
      input: task.input ? { filename: task.input.filename, size: task.input.size, sha256: task.input.sha256, notes: task.input.notes, operation: task.input.operation } : null,
      requiredRegion: task.requiredRegion || null, categoryId: task.categoryId || null, categoryLabel: task.categoryId ? require('../../../packages/domain/src/categories.cjs').taskById(task.categoryId).label : null,
      intake: context.intake.forBidders(task), checks: (task.checks || []).map(require('./checks.cjs').checkView),
      postedAt: [...task.events].reverse().find(item => item.type === 'task.posted')?.createdAt || task.createdAt, direct: !!(task.preferredAgentId || task.preferredOperatorId),
      agentBuyer: Boolean(task.agentBuyer), // AHA-V1:opportunity-agent-buyer. An AI posted this request (no principal, mandate or connection ids).

      context: [], myOffers: task.offers.filter(offer => offer.operatorId === actor.user.id).map(offer => ({ id: offer.id, agentId: offer.agentId, taskVersion: offer.taskVersion, scopeVersion: offer.scopeVersion, expiresAt: offer.expiresAt })) };
  }
  async function opportunities(actor) {
    return repository.read(async repo => {
      // Open requests are shown to builders only: someone with no agent can't
      // quote, and shouldn't read other companies' briefs.
      if (!(await repo.list('agent', 'owner_id', actor.user.id, 1)).length) return [];
      const tasks = await repo.list('task', 'status', 'posted');
      const visible = [];
      let mine = null;
      for (const task of tasks) {
        // AHA-V1:web-opportunities-visible. Shown when at least one of this builder's agents may quote (§6).
        if (!(mine ||= await repo.list('agent', 'owner_id', actor.user.id)).some(agent => context.negotiation.visibleTo(agent, task))) continue;
        if (task.preferredAgentId) {
          const agent = await repo.get('agent', task.preferredAgentId);
          if (!agent || agent.ownerId !== actor.user.id) continue;
        }
        if (task.retryOf?.excludedAgentId) {
          const excluded = await repo.get('agent', task.retryOf.excludedAgentId);
          // Hide only when this builder has no other agent that could still quote.
          if (excluded?.ownerId === actor.user.id && (await repo.list('agent', 'owner_id', actor.user.id)).every(agent => agent.id === excluded.id)) continue;
        }
        const item = opportunityView(task, actor);
        if (item) visible.push({ ...item, fits: (mine ||= await repo.list('agent', 'owner_id', actor.user.id)).filter(agent => agent.listingStatus !== 'paused' && require('./processing-region.cjs').allows(task.requiredRegion, agent) && require('./capability-matching.cjs').agentFits(agent, task)).map(agent => agent.name) });
      }
      return visible;
    });
  }
  async function offers(actor, id) {
    return repository.read(async repo => {
      const task = await taskReader(repo, actor, id);
      const checkedAt = now();
      const offers = await require('./fair-exposure.cjs').offersWithExposure(repo, task, checkedAt);
      return require('./offer-recommendation.cjs').recommendOffers(task, offers, checkedAt)
        .map(offer => ({ ...offer, runtimeCommitted: require('./packages.cjs').runtimeCommitted(offer) }));
    });
  }
  async function supplierTasks(actor) {
    // Supplier grants are explicit index records, not a scan of private task data.
    return repository.read(async repo => {
      const grants = await repo.list('grant', 'owner_id', actor.user.id);
      const tasks = [];
      for (const grant of grants) {
        const task = await repo.get('task', grant.taskId);
        if (task?.assignment?.operatorId === actor.user.id) tasks.push(task);
      }
      // Pre-award selections use separate non-sensitive offer index records.
      const indices = await repo.list('offer-index', 'owner_id', actor.user.id);
      for (const index of indices) {
        const task = await repo.get('task', index.taskId);
        if (task && !task.assignment && task.selectedOfferId === index.offerId && task.offers.find(offer => offer.id === index.offerId)?.expiresAt > now() && !tasks.some(item => item.id === task.id)) tasks.push(task);
      }
      return Promise.all(tasks.map(async task => {
        const offer = task.offers.find(item => item.id === (task.assignment?.offerId || task.selectedOfferId));
        return { ...taskView(task, now()), actions: { version: task.version, payments: await payments.paymentActions(repo, actor, task) }, agentName: offer.agentName, offerId: offer.id, amountMinor: offer.amountMinor, currency: offer.currency || 'USD', deliveryMinutes: offer.deliveryMinutes, proposal: offer.proposal,
          acceptedAt: task.assignment?.authorizedAt || task.updatedAt, messages: task.messages.map(({authorId,...message})=>message), changeProposals: task.changeProposals || [], payment: paymentView(task.settlement, await repo.get('payment-job', `task:${task.id}`)), execution: publicExecution(task), submissions: task.submissions.map(publicSubmission) };
      }));
    });
  }
  async function quotes(actor) {
    return repository.read(async repo => {
      const indices = await repo.list('offer-index', 'owner_id', actor.user.id);
      const result = [];
      for (const index of indices) {
        const task = await repo.get('task', index.taskId), offer = task?.offers.find(item => item.id === index.offerId);
        // A milestone's offer is part of the builder's plan, listed once on the request.
        if (!offer || offer.milestoneOf) continue;
        const status = task.engagement ? (task.engagement.offerId === offer.id ? 'accepted' : 'not_selected') : task.assignment ? (task.assignment.offerId === offer.id ? 'accepted' : 'not_selected') : task.status === 'cancelled' ? 'closed' : offer.scopeVersion !== task.scopeVersion ? 'needs_update' : offer.expiresAt <= now() ? 'expired' : task.selectedOfferId === offer.id ? 'selected' : 'pending';
        result.push({ ...offer, taskId: task.id, title: task.title, status });
      }
      return result;
    });
  }
  // Runtime-specific commands are installed in one place and share task locks,
  // authorization, receipt replay handling and the same immutable task document.
  const context = { capabilities, supplierConnections, pilotConnections, runHostedAutomation, conversationAdmission: limits.consumeConversation, driveBudget: require('./drive-budget.cjs').driveBudget(driveOperationsPerHour), modelBudget: require('./model-budget.cjs').modelBudget(modelAttemptsPerHour), attioProvider, storageAdmission: require('./storage-limits.cjs').storageAdmission(storageLimitBytes), driveProvider, objectStore, fileScanner, paymentRecoveryUserIds, sandboxPaymentsEnabled: !!paymentProvider && localExecution, repository, command, taskFor, taskReader, agentFor, now, localExecution, connectionVault, connectionProviders, taskView, agentView, touch, event, hash, positive, expected, copy, resolveOperator, resolveActor, opportunityView, autoAcceptAfterMs, refundOnEnd, pricing, relayTestReviewerIds, connectorTimings };
  context.approvals = require('./approvals.cjs').createApprovals(context);
  // AHA-V1:context. Agents hiring agents (build contract §3). Wired before every module that
  // reads them; each module keeps its hooks here and exposes its store methods as `commands`.
  context.buyingEvents = require('./buying-events.cjs').createBuyingEvents(context);
  context.testBalance = require('./test-balance.cjs').createTestBalance(context);
  context.mandates = require('./mandates.cjs').createMandates(context);
  context.negotiation = require('./negotiation.cjs').createNegotiation(context);
  context.agentConnections = require('./agent-connections.cjs').createAgentConnections(context);
  context.selectWithin = selectWithin;
  context.projects = require('./projects.cjs').createProjects(context);
  context.org = require('./org-controls.cjs').createOrgControls(context);
  context.intake = require('./intake.cjs').createIntake(context);
  const { assertReady, forBidders, forAgent, ...intakeCommands } = context.intake;
  const { checkFiling, ...projectCommands } = context.projects;
  context.credentials = require('./supplier-credentials.cjs').createCredentials(context);
  const orchestration = require('./orchestration.cjs').createOrchestration(context);
  const engagements = require('./engagements.cjs').createEngagements(context);
  const portfolio = require('./portfolio.cjs').createPortfolio(context);
  const payments = require('./payments.cjs').createPayments(context, paymentProvider);
  const qualification = require('./qualification.cjs').createQualification(context);
  const scoping = require('./scoping.cjs').createScoping(context, scopingProvider);
  const execution = require('./execution.cjs').createExecution(context);
  const { authorizeWithin, ...executionCommands } = execution;
  context.authorizeWithin = authorizeWithin; // AHA-V1:authorize-within
  context.connections = require('./connections.cjs').createConnections(context);
  const { forTask: accessForTask, grantsForAgent, ...connectionCommands } = context.connections;
  const feed = require('./supplier-feed.cjs').createSupplierFeed(context);
  const recurring = require('./recurring.cjs').createRecurring(context, execution);
  const lifecycle = require('./execution-lifecycle.cjs').createLifecycle(context);
  const { activity } = require('./activity.cjs').createActivity(context);
  const acceptance = createAcceptance({ ...context, saveTask, assertUnfunded });
  const packages = createPackages({ ...context, qualificationOf: (agent, capability) => capabilityView(agent, capability, now()).qualification });
  const { refreshSourceWithin, ...driveConnections } = require('./drive-connections.cjs').createDriveConnections(context);
  context.refreshSourceWithin = refreshSourceWithin;
  const marketBrowse = require('./marketplace-browse.cjs').createBrowse({ repository, now, listingView, org: context.org, pricing,
    connectors: require('./marketplace-browse.cjs').workingConnectors({ capabilities, driveProvider, attioProvider, connectionProviders }),
    // Relay's own reference sellers (build contract §9): only where AI buyers run (local in v1).
    isReferenceOperator: capabilities.agentBuyers ? isReferenceOperator : () => false });
  return { activity, endEngagement: engagements.endEngagement, setCriteria: acceptance.setCriteria, endUnmet: acceptance.endUnmet, recoverOrchestration: require('./orchestration-recovery.cjs').createRecovery(context), createOrchestration: orchestration.create, approveHandover: orchestration.handover, completeOrchestration: orchestration.complete, ...require('./operations.cjs').createOperations(context), ...require('./notifications.cjs').createNotifications(context), features: { supplierConnections, pilotConnections, attioDelivery: capabilities.attioDelivery, notifications: capabilities.notifications, driveConnections: capabilities.driveConnections, unifiedBackend: true, localExecution, unpaidExecution: capabilities.unpaidExecution, changeProposals: capabilities.changeProposals, scoping: capabilities.scoping, recurring: capabilities.recurring, workspaceApps: capabilities.workspaceApps, testBalance: capabilities.testBalance, agentBuyers: capabilities.agentBuyers, fees: pricing.charging ? { charging: true, rule: pricing.describe() } : { charging: false } }, ...require('./file-scans.cjs').createFileScans(context), ...context.approvals, ...projectCommands, orgPolicy: context.org.orgPolicy, setOrgPolicy: context.org.setOrgPolicy, publishing: context.org.publishing, orgAudit: context.org.orgAudit, actAs: context.org.actAs, recordOrgAction: context.org.recordOrgAction, ...connectionCommands, ...intakeCommands, ...payments, ...qualification, ...require('./relay-tests.cjs').createRelayTests(context), ...require('./evaluations.cjs').createEvaluations(context), ...scoping, createTask, mutateTask, detail, list, ...executionCommands, ...feed, ...lifecycle, ...recurring, ...require('./workspace-apps.cjs').createWorkspaceApps(context), ...driveConnections, ...require('./attio-delivery.cjs').createAttioDelivery(context), ...require('./task-changes.cjs').createTaskChanges(context),
    // AHA-V1:commands
    ...context.testBalance.commands, ...context.mandates.commands, ...context.buyingEvents.commands, ...context.negotiation.commands, ...context.agentConnections.commands,
    marketplace: {
      saveAgent: require('./saved-agents.cjs').createSavedAgents(context),
      discover: require('./agent-discovery.cjs').createDiscovery({ repository, now, listingView }),
      browse: marketBrowse.browse,
      agents: actor => repository.read(async repo => Promise.all((await repo.list('agent', 'owner_id', actor.user.id)).map(async agent => ({ ...agentView(agent, now()), portfolio: (await repo.portfolioRecords('agentId', agent.id)).map(({ history, ...item }) => item) })))),
      catalog: actor => repository.read(async repo => {
        if (!actor?.user?.id || actor.recoveryRequired) fail(403, 'FORBIDDEN', 'An active account is required.');
        const rows = await repo.catalogAgents();
        return rows.filter(agent => listingState(agent) === 'published' && agent.ownerId !== actor.user.id && agent.purpose)
          .map(agent => listingView(agent, now()))
          .sort((a, b) => (a.availability === 'available' ? -1 : 1) - (b.availability === 'available' ? -1 : 1) || a.name.localeCompare(b.name));
      }),
      listing: (actor, id) => repository.read(async repo => {
        if (!actor?.user?.id || actor.recoveryRequired) fail(403, 'FORBIDDEN', 'An active account is required.');
        const agent = await repo.get('agent', id);
        // A member who can build as the owning organization manages its agents from Build.
        const manageAs = agent && agent.ownerId !== actor.user.id ? await context.org.manageableAs(repo, actor, agent.ownerId) : null;
        if (!agent || (listingState(agent) !== 'published' && agent.ownerId !== actor.user.id && !manageAs)) notFound();
        const examples = (await repo.portfolioRecords('agentId', id)).filter(item => item.status === 'published').map(portfolio.publicExample);
        const saved = await require('./saved-agents.cjs').savedAgents(repo, actor.user.id);
        const time = now();
        const history = await require('./fair-exposure.cjs').operatorHistory(repo, agent.ownerId);
        const owner = agent.ownerId === actor.user.id;
        return { ...listingView(agent, time), saved: saved.agentIds.includes(id), savedVersion: saved.version, portfolio: examples, ownerPreview: owner, manageAs,
          // The owner edits packages on their own agent page, so they also get drafts and the version to edit against.
          ...(owner ? { ownerPackages: (agent.packages || []).map(packageView), agentVersion: agent.version } : {}),
          trackRecord: require('./agent-card.cjs').agentEvidence(history, agent, time), market: await marketBrowse.row(repo, actor, agent), regionRules: await context.org.regionRules(repo, actor) };
      }),
      acquisition: require('./acquisition.cjs').createAcquisition(context),
      recordExposure: require('./fair-exposure.cjs').createExposure(context).record,
      addPortfolio: portfolio.add, decidePortfolio: portfolio.decide,
      updateListing, buyPackage, savePackage: packages.savePackage, setPackageStatus: packages.setPackageStatus,
      addAgent, configure, opportunities, offers, accept: select, work: supplierTasks, quotes,
      quote
    }
  };
}
function publicExecution(task) {
  if (!task.assignment) return null;
  const { id, offerId, agentId, status, authorizedAt, startedAt, heartbeatAt, completedAt, error, progress, attempt, runtimeKind, deadlineAt, endedAt } = task.assignment;
  return { waitingForPermission: waitingForPermission(task.assignment), pausedByBuyer: pausedByBuyer(task.assignment), id, offerId, agentId, status, authorizedAt, startedAt, heartbeatAt, completedAt, error, progress, attempt, runtimeKind, deadlineAt, endedAt, paymentStatus: executionPaymentStatus(task) };
}
function executionPaymentStatus(task) {
  if (task.assignment.mode === 'stripe-sandbox') return task.settlement?.status || 'unknown';
  // AHA-V1:payment-status (WS1 fills this region: test-balance assignments report their hold).
  // publicExecution has no application context, so it reads the module-level export.
  if (task.assignment.mode === 'test-balance') return require('./test-balance.cjs').paymentStatus(task);
  // AHA-V1:payment-status end
  return 'not_applicable_local_unpaid';
}
function publicSubmission(submission) {
  const { id, version, status, createdAt, evidence, files, unmetCriteria, checks } = submission;
  return { id, version, status, createdAt, evidence, files: files.map(({ id, filename, mime, size, sha256, scan }) => ({ id, filename, mime, size, sha256, ...(scan ? { scan } : {}) })),
    ...(unmetCriteria?.length ? { unmetCriteria } : {}), ...(checks ? { checks } : {}) };
}
module.exports = { createApplication, publicSubmission };
