'use strict';
// Build contract §0.7 and §9: the reference sellers reuse Relay's own packages
// (supplier SDK, agent runtime CSV code) and add no third-party runtime dependency.
const test = require('node:test');
const assert = require('node:assert/strict');
const pkg = require('../package.json');

test('the reference sellers package is private and adds no third-party runtime dependency', () => {
  assert.equal(pkg.name, '@relay/reference-sellers');
  assert.equal(pkg.private, true);
  assert.deepEqual(Object.keys(pkg.dependencies || {}).filter(name => !name.startsWith('@relay/')), []);
});
