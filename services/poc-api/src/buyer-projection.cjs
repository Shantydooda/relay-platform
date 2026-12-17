'use strict';

// The buyer-AI projection (build contract §4.1): an allowlist of fields per
// operation, with every seller-written string wrapped as { untrusted: true, text }.
// WS0 stub: identity. WS4 owns this file.

function project(operation, value) {
  return value;
}

module.exports = { project };
