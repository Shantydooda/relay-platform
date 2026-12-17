'use strict';
// Build contract §0.7: MCP and OAuth are hand-rolled on node:http and node:crypto.
// @modelcontextprotocol/sdk may only ever be a devDependency, for the conformance test.
const test = require('node:test');
const assert = require('node:assert/strict');
const pkg = require('../package.json');

test('the buyer MCP package has no runtime dependencies', () => {
  assert.equal(pkg.name, '@relay/buyer-mcp');
  assert.equal(pkg.private, true);
  assert.deepEqual(Object.keys(pkg.dependencies || {}), []);
  assert.deepEqual(Object.keys(pkg.peerDependencies || {}), []);
  assert.deepEqual(Object.keys(pkg.optionalDependencies || {}), []);
});

test('only the MCP SDK may be a dev dependency, for the conformance test', () => {
  assert.deepEqual(Object.keys(pkg.devDependencies || {}).filter(name => name !== '@modelcontextprotocol/sdk'), []);
});
