'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

function rawResponse() { return { headers: {}, statusCode: 200, writeHead(code, headers) { this.statusCode = code; this.headers = headers; }, end(body) { this.body = body; } }; }

test('only the Supervisor TCP peer on the dedicated listener can establish ingress identity', () => {
  const { createIngressListener, getIngressContext } = require('../ha-ingress');
  const headers = { 'x-ingress-path': '/api/hassio_ingress/SYNTHETIC_TOKEN', 'x-remote-user-id': 'ha_subject', 'x-remote-user-display-name': 'Fixture Person' };
  const spoof = { headers, socket: { remoteAddress: '172.30.32.2' } };
  assert.equal(getIngressContext(spoof).isIngress, false, 'peer alone without the designated transport is not ingress');
  let handler, admitted;
  createIngressListener(req => { admitted = req; }, { createServer: callback => { handler = callback; return {}; } });
  for (const peer of ['127.0.0.1', '172.30.32.20', '10.0.0.1']) {
    const res = rawResponse(); handler({ headers: { ...headers, 'x-forwarded-for': '172.30.32.2' }, socket: { remoteAddress: peer }, url: '/', method: 'GET' }, res);
    assert.equal(res.statusCode, 403); assert.equal(admitted, undefined);
  }
  handler({ headers, socket: { remoteAddress: '::ffff:172.30.32.2' }, url: '/', method: 'GET' }, rawResponse());
  const context = getIngressContext(admitted);
  assert.equal(context.isIngress, true); assert.equal(context.basePath, headers['x-ingress-path']);
  assert.equal(context.subject, 'ha_subject'); assert.equal(context.displayName, 'Fixture Person');
});

test('invalid ingress prefixes or identity values are rejected before app work', () => {
  const { createIngressListener, getIngressContext } = require('../ha-ingress');
  let handler, calls = 0, context;
  createIngressListener(req => { calls++; context = getIngressContext(req); }, { createServer: callback => { handler = callback; return {}; } });
  const prefix = '/api/hassio_ingress/SYNTHETIC_TOKEN';
  for (const value of [undefined, '//evil.test', '/other/prefix', prefix + '/..', prefix + '?x=1', prefix + '/%2f', [prefix, prefix]]) {
    const res = rawResponse(); handler({ headers: { 'x-ingress-path': value, 'x-remote-user-id': 'valid_id' }, socket: { remoteAddress: '172.30.32.2' }, url: '/', method: 'GET' }, res);
    assert.equal(res.statusCode, 400); assert.equal(calls, 0);
  }
  for (const value of [['one', 'two'], 'bad id', 'x'.repeat(257)]) {
    const res = rawResponse(); handler({ headers: { 'x-ingress-path': prefix, 'x-remote-user-id': value }, socket: { remoteAddress: '172.30.32.2' }, url: '/', method: 'GET' }, res);
    assert.equal(res.statusCode, 400); assert.equal(calls, 0);
  }
  handler({ headers: { 'x-ingress-path': prefix }, socket: { remoteAddress: '172.30.32.2' }, url: '/', method: 'GET' }, rawResponse());
  assert.equal(context.subject, null, 'missing identity stays unknown, never default owner');
  handler({ headers: {}, socket: { remoteAddress: '172.30.32.2' }, url: '/api/health', method: 'GET' }, rawResponse());
  assert.equal(context.basePath, ''); assert.equal(context.subject, null);
});
