'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('HA connection namespace survives restart and refuses automatic origin migration', t => {
  const { loadHaConnection } = require('../ha-connection');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-connection-fixture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = { haEnabled: true, haOrigin: 'https://ha.example.test' };
  const first = loadHaConnection({ config, dataDir: directory });
  const second = loadHaConnection({ config, dataDir: directory });
  assert.equal(first.issuer, second.issuer);
  assert.match(first.issuer, /^home-assistant:[a-f0-9-]{36}$/);
  assert.equal(first.origin, config.haOrigin);
  const filename = path.join(directory, 'ha-connection.json');
  const original = fs.readFileSync(filename);
  assert.equal(fs.statSync(filename).mode & 0o077, 0);
  assert.throws(() => loadHaConnection({ config: { ...config, haOrigin: 'https://different.example.test' }, dataDir: directory }), /explicit identity connection migration/i);
  assert.deepEqual(fs.readFileSync(filename), original);
});

test('invalid, writable or symlinked HA bindings fail closed without replacement', t => {
  const { loadHaConnection } = require('../ha-connection');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-binding-fixture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = { haEnabled: true, haOrigin: 'https://ha.example.test' };
  const filename = path.join(directory, 'ha-connection.json');
  const valid = { version: 1, origin: config.haOrigin, id: '11111111-1111-4111-8111-111111111111' };
  for (const value of [{ ...valid, id: 'not-a-uuid' }, { ...valid, version: 2 }, { ...valid, extra: 'x'.repeat(5000) }]) {
    const body = JSON.stringify(value); fs.writeFileSync(filename, body, { mode: 0o600 });
    assert.throws(() => loadHaConnection({ config, dataDir: directory }), /Invalid HA connection binding/);
    assert.equal(fs.readFileSync(filename, 'utf8'), body);
  }
  fs.writeFileSync(filename, JSON.stringify(valid)); fs.chmodSync(filename, 0o666);
  assert.throws(() => loadHaConnection({ config, dataDir: directory }), /Invalid HA connection binding/);
  fs.unlinkSync(filename);
  const other = path.join(directory, 'other.json'); fs.writeFileSync(other, JSON.stringify(valid), { mode: 0o600 }); fs.symlinkSync(other, filename);
  assert.throws(() => loadHaConnection({ config, dataDir: directory }), /Invalid HA connection binding/);
  assert.equal(fs.readFileSync(other, 'utf8'), JSON.stringify(valid));
});

test('a new HA namespace is flushed before it can be used to provision accounts', t => {
  const { loadHaConnection } = require('../ha-connection');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-durable-fixture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const original = fs.fsyncSync; const flushed = [];
  t.after(() => { fs.fsyncSync = original; });
  fs.fsyncSync = fd => { flushed.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file'); return original(fd); };
  const connection = loadHaConnection({ config: { haEnabled: true, haOrigin: 'https://ha.example.test' }, dataDir: directory });
  assert.ok(connection.issuer); assert.deepEqual(flushed, ['file', 'directory']);
});
