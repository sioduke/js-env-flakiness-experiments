'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

test('single-test smoke check: Node.js built-in test runner works', () => {
  assert.equal(path.join('alpha', 'beta'), path.join('alpha', 'beta'));
});
