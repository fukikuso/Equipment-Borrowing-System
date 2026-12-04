const test = require('node:test');
const assert = require('node:assert/strict');
const isCspcEmail = require('../utils/emailPolicy');

test('accepts CSPC root and subdomain email addresses', () => {
  assert.equal(isCspcEmail('student@cspc.edu.ph'), true);
  assert.equal(isCspcEmail('student@my.cspc.edu.ph'), true);
  assert.equal(isCspcEmail(' Student@MY.CSPC.EDU.PH '), true);
});

test('rejects non-CSPC and lookalike email domains', () => {
  assert.equal(isCspcEmail('student@gmail.com'), false);
  assert.equal(isCspcEmail('student@notcspc.edu.ph'), false);
  assert.equal(isCspcEmail('student@cspc.edu.ph.example.com'), false);
  assert.equal(isCspcEmail('student@my.cscp.edu.ph'), false);
});
