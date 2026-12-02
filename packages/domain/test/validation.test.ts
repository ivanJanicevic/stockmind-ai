import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeAccount, validateAccount } from '../src/validation.js';

// The valid samples below are constructed, not taken from a public source: the
// control digits were computed with 98 − (first 16 digits × 100 mod 97).
// 160-5100000000001-84, 205-0000000012345-10, 160-0000000000001-73.

test('normalizeAccount accepts the dashed, plain and short forms', () => {
  assert.equal(normalizeAccount('160-5100000000001-84'), '160-5100000000001-84');
  assert.equal(normalizeAccount('160510000000000184'), '160-5100000000001-84');
  assert.equal(normalizeAccount('205-12345-10'), '205-0000000012345-10');
  assert.equal(normalizeAccount(' 160-1-73 '), '160-0000000000001-73');
});

test('normalizeAccount rejects anything that is not an account', () => {
  assert.equal(normalizeAccount(''), null);
  assert.equal(normalizeAccount('16-5100000000001-84'), null);
  assert.equal(normalizeAccount('160-51000000000011-84'), null);
  assert.equal(normalizeAccount('160-5100000000001-8'), null);
  assert.equal(normalizeAccount('16051000000000018'), null);
  assert.equal(normalizeAccount('160-ABC-84'), null);
});

test('validateAccount accepts accounts with correct control digits', () => {
  assert.equal(validateAccount('160-5100000000001-84'), true);
  assert.equal(validateAccount('160510000000000184'), true);
  assert.equal(validateAccount('205-12345-10'), true);
  assert.equal(validateAccount('160-0000000000001-73'), true);
});

test('validateAccount rejects wrong control digits and malformed input', () => {
  assert.equal(validateAccount('160-5100000000001-23'), false); // control should be 84
  assert.equal(validateAccount('160-5100000000002-84'), false); // one digit changed
  assert.equal(validateAccount('000-0000000000001-00'), false); // old prototype placeholder (control 95)
  assert.equal(validateAccount('not an account'), false);
});
