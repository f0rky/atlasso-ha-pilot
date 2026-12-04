'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const readYaml = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')); // JSON is a YAML 1.2 subset.

test('amd64 local package defaults to ingress with no privileged API or host access', () => {
  const config = readYaml('ha-package/atlasso/config.yaml');
  assert.deepEqual(config.arch, ['amd64']);
  assert.equal(config.slug, 'atlasso_ha_pilot');
  assert.equal(config.ingress, true);
  assert.equal(config.ingress_port, 8099);
  assert.equal(config.init, true);
  assert.equal(config.startup, 'application');
  assert.equal(config.boot, 'manual');
  assert.deepEqual(config.ports, { '3007/tcp': null });
  for (const key of ['host_network', 'host_pid', 'host_ipc', 'supervisor_api', 'homeassistant_api', 'full_access', 'docker_api', 'apparmor']) assert.notEqual(config[key], true);
  for (const key of ['privileged', 'devices', 'map', 'image', 'environment']) assert.equal(config[key], undefined);
  assert.deepEqual(config.options, { ha_url: '', app_url: '', database_url: '', database_ssl: true, database_dedicated: false });
  assert.throws(() => adapter()(config.options), /Invalid HA app options/);
  assert.equal(config.schema.database_url, 'password');
  assert.equal(config.schema.workos_api_key, 'password?');
  assert.equal(config.schema.database_ssl, 'bool');
  assert.equal(config.schema.database_dedicated, 'bool');
  const repository = readYaml('ha-package/repository.yaml');
  assert.equal(typeof repository.name, 'string');
  assert.equal(repository.url, undefined);
});

test('build staging binds the reviewed Node digest and qualified root recipe without app duplication', () => {
  const build = readYaml('ha-package/atlasso/build.yaml');
  assert.match(build.args.NODE_BASE, /^docker\.io\/library\/node:22\.23\.4-bookworm-slim@sha256:[a-f0-9]{64}$/);
  assert.equal(build.args.NODE_BASE, 'docker.io/library/node:22.23.4-bookworm-slim@sha256:aaa4b5baf1ecff3b283486bb1f90405cdda225a3e6f79660d2c559fa510a7292');
  const staging = readYaml('ha-package/staging.json');
  assert.equal(staging.sourceDockerfile, 'Dockerfile');
  assert.equal(staging.sourceDockerignore, '.dockerignore');
  assert.equal(staging.target, 'app');
  assert.equal(staging.platform, 'linux/amd64');
  assert.equal(staging.materializeNodeBaseDefault, true);
  assert.equal(staging.ingressTrustedPeer, '172.30.32.2');
  assert.equal(fs.existsSync(path.join(root, 'ha-package/atlasso/server.js')), false);
  assert.equal(fs.existsSync(path.join(root, 'ha-package/atlasso/package.json')), false);
});

const fixture = () => ({ ha_url: 'https://ha.example.test', app_url: 'https://pilot.example.test', database_url: 'postgresql://pilot:synthetic@db.example.test:5432/atlasso_pilot', database_ssl: true, database_dedicated: true });
const adapter = () => require('../ha-package/options.js').optionsToEnv;

test('rejects unsafe, oversized, unknown and incomplete options without echoing values', () => {
  const cases = [null, [], {}, { ...fixture(), injected_env: 'sentinel-private' }];
  for (const field of ['ha_url', 'app_url']) {
    for (const value of [...(field === 'ha_url' ? [''] : []), 'http://ha.example.test', 'https://user:sentinel-private@ha.test', 'https://ha.test/path', 'https://ha.test?x=1', 'https://ha.test/#x', ' https://ha.test', 'https://ha.test\\evil', 'x'.repeat(2049), 4]) cases.push({ ...fixture(), [field]: value });
  }
  for (const value of ['', 'mysql://u:sentinel-private@db.test/pilot', 'postgresql://u:sentinel-private@db.test:5433/pilot', 'postgresql://u:sentinel-private@db.test/postgres', 'postgresql://u:sentinel-private@db.test/pilot?sslmode=disable', 'postgresql://db.test/pilot', 'x'.repeat(4097)]) cases.push({ ...fixture(), database_url: value });
  for (const value of ['true', 1, null, undefined]) cases.push({ ...fixture(), database_ssl: value });
  for (const value of [false, 'true', undefined]) cases.push({ ...fixture(), database_dedicated: value });
  for (const options of cases) assert.throws(() => adapter()(options), error => error.message === 'Invalid HA app options');
  assert.equal(adapter()({ ...fixture(), database_ssl: false }).DATABASE_SSL, 'false');
});

test('WorkOS opt-in requires complete bounded credentials and exact APP_URL callback', () => {
  const workos = { workos_api_key: 'synthetic-key', workos_client_id: 'client_synthetic', workos_redirect_uri: 'https://pilot.example.test/auth/callback' };
  const env = adapter()({ ...fixture(), ...workos });
  assert.equal(env.ATLASSO_AUTH_PROVIDERS, 'home_assistant,workos');
  assert.equal(env.WORKOS_API_KEY, workos.workos_api_key);
  assert.equal(env.WORKOS_CLIENT_ID, workos.workos_client_id);
  assert.equal(env.WORKOS_REDIRECT_URI, workos.workos_redirect_uri);
  for (const key of Object.keys(workos)) {
    const partial = { ...fixture(), ...workos }; delete partial[key];
    assert.throws(() => adapter()(partial), /Invalid HA app options/);
  }
  for (const value of ['https://other.test/auth/callback', 'https://pilot.example.test/auth/callback?x=1', 'http://pilot.example.test/auth/callback']) assert.throws(() => adapter()({ ...fixture(), ...workos, workos_redirect_uri: value }), /Invalid HA app options/);
  for (const key of ['workos_api_key', 'workos_client_id']) for (const value of ['x'.repeat(513), 'bad\nvalue', 42]) assert.throws(() => adapter()({ ...fixture(), ...workos, [key]: value }), /Invalid HA app options/);
  assert.equal(adapter()({ ...fixture(), workos_api_key: '', workos_client_id: '', workos_redirect_uri: '' }).ATLASSO_AUTH_PROVIDERS, 'home_assistant');
});

test('ingress-only options never invent a direct URL and disable direct auth', () => {
  for (const app_url of [undefined, '']) {
    const env = adapter()({ ...fixture(), app_url });
    assert.equal(env.ATLASSO_HA_DIRECT_ENABLED, 'false');
    assert.equal(env.APP_URL, undefined);
    assert.throws(() => adapter()({ ...fixture(), app_url, workos_api_key: 'synthetic', workos_client_id: 'synthetic', workos_redirect_uri: 'https://pilot.example.test/auth/callback' }), /Invalid HA app options/);
  }
});

test('pure options adapter returns only the explicit deployment environment', () => {
  const options = fixture();
  const before = JSON.stringify(options);
  assert.deepEqual(adapter()(options), {
    NODE_ENV: 'production', HOST: '0.0.0.0', PORT: '3007', HA_INGRESS_PORT: '8099',
    ATLASSO_EDITION: 'selfhosted', ATLASSO_AUTH_PROVIDERS: 'home_assistant',
    ATLASSO_AUTH_COOKIE_PREFIX: 'atlasso_ha_pilot', ATLASSO_DATA_DIR: '/data/atlasso',
    ATLASSO_HA_DATABASE_MODE: 'fresh-pilot', ATLASSO_HA_DIRECT_ENABLED: 'true',
    HA_URL: options.ha_url, APP_URL: options.app_url,
    DATABASE_URL: options.database_url, DATABASE_SSL: 'true',
  });
  assert.equal(JSON.stringify(options), before);
});

test('launcher consumes only marked FD3, bounded and validated before startup', () => {
  const launcher = require('../ha-package/launcher');
  const raw = Buffer.from(JSON.stringify(fixture()));
  let closed = 0; let reads = 0; let starts = 0;
  const value = { mode: 0o100600, uid: 0, gid: 0, nlink: 1, size: raw.length, dev: 1, ino: 2, mtimeMs: 1, ctimeMs: 1, isFile: () => true };
  const io = {
    constants: fs.constants,
    fstatSync: fd => { assert.equal(fd, 3); return {...value}; },
    readFileSync: (file, encoding) => { assert.equal(file, '/proc/self/fdinfo/3'); assert.equal(encoding, 'utf8'); return 'flags:\t0104000\n'; },
    readSync: (fd, buffer, offset, length, position) => { assert.equal(fd, 3); reads++; return raw.copy(buffer, offset, position, position + length); },
    closeSync: fd => { assert.equal(fd, 3); closed++; },
    openSync: () => { throw new Error('must not reopen pathname'); },
  };
  const env = { ATLASSO_HA_BOOTSTRAP_FD: '3', NODE_OPTIONS: '--require=evil' };
  launcher.run({env, readOptions: () => launcher.readOptions(env, io), start: () => { starts++; }});
  assert.equal(starts, 1); assert.equal(closed, 1); assert.ok(reads > 0);
  assert.equal(env.ATLASSO_HA_BOOTSTRAP_FD, undefined);
  assert.equal(env.ATLASSO_DATA_DIR, '/data/atlasso');
  for (const marker of ['', '4', '/data/options.json']) {
    assert.throws(() => launcher.readOptions({ATLASSO_HA_BOOTSTRAP_FD: marker}, io), /Unable to read HA app options/);
  }
  for (const change of [{uid:1000}, {gid:1000}, {mode:0o100644}, {nlink:2}, {size:16385}, {isFile:()=>false}]) {
    assert.throws(() => launcher.readOptions({ATLASSO_HA_BOOTSTRAP_FD:'3'}, {...io,fstatSync:()=>({...value,...change})}), /Unable to read HA app options/);
  }
  for (const flags of ['flags:\t0104001\n', 'flags:\t0104002\n', 'bad']) {
    assert.throws(() => launcher.readOptions({ATLASSO_HA_BOOTSTRAP_FD:'3'}, {...io,readFileSync:()=>flags}), /Unable to read HA app options/);
  }
  let stats = 0;
  assert.throws(() => launcher.readOptions({ATLASSO_HA_BOOTSTRAP_FD:'3'}, {...io,fstatSync:()=>({...value,ino:++stats})}), /Unable to read HA app options/);
});

test('standalone launcher keeps exact pathname read and injected-options compatibility', () => {
  const launcher = require('../ha-package/launcher');
  let opened = false;
  const raw = Buffer.from(JSON.stringify(fixture()));
  const io = {
    constants: fs.constants,
    openSync: (file, flags) => { assert.equal(file, '/data/options.json'); assert.ok(flags & fs.constants.O_NOFOLLOW); assert.ok(flags & fs.constants.O_NONBLOCK); opened = true; return 8; },
    fstatSync: () => ({mode:0o100600,uid:0,gid:0,nlink:1,size:raw.length,dev:1,ino:1,mtimeMs:1,ctimeMs:1,isFile:()=>true}),
    readSync: (fd, buffer, offset, length, position) => raw.copy(buffer,offset,position,position+length),
    closeSync: fd => assert.equal(fd,8),
  };
  assert.equal(launcher.readOptions({},io),raw.toString()); assert.equal(opened,true);
  assert.equal(launcher.run({readOptions:()=>raw.toString(),env:{},start:()=>42}),42);
});

