'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('auth deployment config preserves hosted WorkOS as the default', () => {
  const { readAuthConfig } = require('../ha-config');
  const result = readAuthConfig({});
  assert.equal(result.edition, 'hosted');
  assert.equal(result.workosEnabled, true);
  assert.equal(result.haEnabled, false);
  assert.equal(result.haOrigin, null);
});

test('self-hosted provider selection is explicit and hosted HA fallback is forbidden', () => {
  const { readAuthConfig } = require('../ha-config');
  const ha = readAuthConfig({ ATLASSO_EDITION: 'selfhosted', HA_URL: 'https://ha.example.test/' });
  assert.equal(ha.edition, 'selfhosted'); assert.equal(ha.haEnabled, true); assert.equal(ha.workosEnabled, false); assert.equal(ha.haOrigin, 'https://ha.example.test');
  const both = readAuthConfig({ ATLASSO_EDITION: 'selfhosted', ATLASSO_AUTH_PROVIDERS: 'home_assistant,workos', HA_URL: 'https://ha.example.test' });
  assert.equal(both.haEnabled, true); assert.equal(both.workosEnabled, true);
  for (const env of [{ ATLASSO_EDITION: 'anything' }, { ATLASSO_AUTH_PROVIDERS: 'home_assistant', HA_URL: 'https://ha.example.test' }, { ATLASSO_AUTH_PROVIDERS: '' }, { ATLASSO_AUTH_PROVIDERS: 'workos,workos' }, { ATLASSO_AUTH_PROVIDERS: 'unknown' }]) assert.throws(() => readAuthConfig(env), /auth configuration/i);
});

test('HA origin is fixed TLS configuration, never a credential, path or redirect target', () => {
  const { readAuthConfig } = require('../ha-config');
  const base = { ATLASSO_EDITION: 'selfhosted' };
  for (const value of [undefined, '', 'https://user:secret@ha.example.test', 'http://ha.example.test', 'https://ha.example.test/path', 'https://ha.example.test/../', 'https://ha.example.test?token=secret', 'https://ha.example.test/#fragment', ' https://ha.example.test', 'https:\\ha.example.test']) assert.throws(() => readAuthConfig({ ...base, HA_URL: value }), /auth configuration/i);
  assert.throws(() => readAuthConfig({ ...base, HA_URL: 'http://127.0.0.1:8123', HA_ALLOW_HTTP_LOOPBACK: 'true', NODE_ENV: 'production' }), /auth configuration/i);
  const local = readAuthConfig({ ...base, HA_URL: 'http://127.0.0.1:8123', HA_ALLOW_HTTP_LOOPBACK: 'true', NODE_ENV: 'test' });
  assert.equal(local.haOrigin, 'http://127.0.0.1:8123'); assert.equal(local.allowInsecureHaLoopback, true);
});
