'use strict';

// Agents hiring agents (docs/specs/Agents-Hiring-Agents-v1.md; build contract §8):
// /ai (AI activity), /ai/connect (Connect to Claude), /ai/mandates[/<id>],
// /ai/approvals, /oauth/authorize (consent) and the receipt section on a
// request an AI posted. Same shape as integrations-ui.js: parse / apply / path /
// load / page / click. All money is test money and is labelled as such.
//
// WS0 stub: matches no route and renders nothing. WS6 owns this file.
const RelayAgentBuying = {
  // ---- Routes ------------------------------------------------------------
  parse(pathname) { return null; },
  apply(route, target = state) { return false; },
  path(current = state) { return null; },

  // ---- Data --------------------------------------------------------------
  async load(target = state) {},

  // ---- Views -------------------------------------------------------------
  page() { return ''; },
  // The receipt timeline on a posted request with task.agentBuyer set.
  receiptSection(task) { return ''; },

  // ---- Actions (data-action="ai-…") ---------------------------------------
  async click(button) {},
};
