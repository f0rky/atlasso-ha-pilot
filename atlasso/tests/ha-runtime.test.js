'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readAuthConfig} = require('../ha-config');
const env = {ATLASSO_EDITION:'selfhosted', HA_URL:'https://ha.example.test', ATLASSO_HA_DATABASE_MODE:'fresh-pilot', HA_INGRESS_PORT:'8099', ATLASSO_HA_DIRECT_ENABLED:'false'};
function runtime(options = {}) {
  assert.ok(require('node:fs').existsSync(require('node:path').join(__dirname, '..', 'ha-runtime.js')), 'HA runtime module must exist');
  return require('../ha-runtime').createRuntime({env, dataDir:'/fixture/data', authFactory: options => ({config:readAuthConfig(options.env), ...options}), connectionLoader:() => ({origin:env.HA_URL, issuer:'home-assistant:fixture'}), ...options});
}
test('runtime rejects unsafe pilot configuration before reading or creating connection storage', () => {
  let loads = 0;
  const connectionLoader = () => {loads++; throw new Error('storage reached');};
  for (const change of [{ATLASSO_HA_DATABASE_MODE:undefined}, {HA_INGRESS_PORT:'3007'}, {HA_INGRESS_PORT:'bad'}, {ATLASSO_HA_DIRECT_ENABLED:'true'}, {ATLASSO_HA_DIRECT_ENABLED:'true',APP_URL:'https://app.test/path'}]) {
    assert.throws(() => runtime({env:{...env,...change},connectionLoader}), /HA runtime configuration/);
  }
  assert.equal(loads, 0);
  const admitted = runtime();
  assert.equal(admitted.ingressPort, 8099);
  assert.equal(admitted.auth.haConnection.issuer, 'home-assistant:fixture');
});
test('ingress-only deployments explicitly disable direct HA OAuth without an invented APP_URL', () => {
  assert.equal(readAuthConfig(env).haDirectEnabled, false);
  assert.equal(readAuthConfig({...env, ATLASSO_HA_DIRECT_ENABLED:'true'}).haDirectEnabled, true);
  assert.throws(() => readAuthConfig({...env, ATLASSO_HA_DIRECT_ENABLED:'yes'}), /configuration/);
});
