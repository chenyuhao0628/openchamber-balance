import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeSecrets } from '../src/service/secrets.ts';

test('redaction covers primitive JSON, escaped secrets, property names and nested mapped values', () => {
  const secret = 'fixture-"quoted"-\\key';
  const input = { [secret]: [secret, { plan: `plan ${secret}`, detail: secret }], untouched: 42 };
  const safe = sanitizeSecrets(input, [secret]);
  assert.equal(JSON.stringify(safe).includes(JSON.stringify(secret).slice(1, -1)), false);
  assert.equal(sanitizeSecrets(secret, [secret]), '{key}');
  assert.equal(sanitizeSecrets(1234, ['1234']), null);
  assert.equal(safe.untouched, 42);
  assert.equal(sanitizeSecrets(null, [secret]), null);
});

test('redaction covers URL encoded, form encoded and mixed percent encoded keys', () => {
  const secret = 'fixture+query /密钥';
  const encoded = encodeURIComponent(secret);
  const form = new URLSearchParams({ key: secret }).toString().slice(4);
  const mixed = encoded.replace('fixture', '%66i%78ture').replace(/%[A-F0-9]{2}/g, part => part.toLowerCase());
  for (const value of [secret, encoded, form, mixed]) {
    assert.equal(sanitizeSecrets(`https://fixture.example/?key=${value}&limit=1`, [secret]), 'https://fixture.example/?key={key}&limit=1');
  }
});
