'use strict';

// Synthetic-only API/database qualification. Never reads .env or production data.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const DOCKER = '/mnt/c/Program Files/Docker/Docker/resources/bin/docker.exe';
const FIXTURE = 'atlasso-audit-fixture-20261201';
const DATABASE = 'postgresql://atlasso_test@127.0.0.1:55437/atlasso_test';

function validateDatabaseTarget(value) {
  if (value !== DATABASE) throw new Error('Only the exact owned synthetic database endpoint is permitted');
  return value;
}
function validateContainer(value) {
  assert.equal(value.Config.Labels['atlasso.audit.fixture'], '20261201');
  assert.equal(value.Name, '/' + FIXTURE);
  assert.deepEqual(value.Mounts, [], 'No production bind/volume is permitted');
  assert.equal(value.HostConfig.PortBindings['5432/tcp'].length, 1);
  assert.equal(value.HostConfig.PortBindings['5432/tcp'][0].HostIp, '127.0.0.1');
  assert.equal(value.HostConfig.PortBindings['5432/tcp'][0].HostPort, '55437');
  assert.ok(value.HostConfig.Tmpfs['/var/lib/postgresql/data']);
  assert.equal(value.State.Running, true);
}
function suppressStartup(source) {
  const token = 'start().catch((err) => {';
  assert.equal(source.split(token).length, 2, 'Pin exactly one normal startup call');
  return source.replace(token, 'Promise.resolve().catch((err) => {');
}
function mountPreviewAccess(app, auth, users) {
  const roles = ['owner', 'member', 'outsider'];
  assert.equal(users.length, roles.length);
  const allowedHost = value => ['127.0.0.1:3107', 'localhost:3107'].includes(value);
  app.get('/__audit', (req, res) => {
    if (!allowedHost(req.headers.host)) return res.status(403).send('Loopback preview only');
    res.type('html').send('<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Atlasso synthetic preview</title><body><h1>Atlasso test preview</h1><p>Synthetic inventory only. No production data, live login or paid AI. Choose a fixture role:</p>' + roles.map(role => '<form method="post" action="/__audit/login/' + role + '"><button type="submit">Test as ' + role + '</button></form>').join('') + '</body></html>');
  });
  app.post('/__audit/login/:role', (req, res) => {
    if (!allowedHost(req.headers.host) || !['http://127.0.0.1:3107', 'http://localhost:3107'].includes(req.headers.origin)) return res.status(403).send('Loopback preview origin required');
    const index = roles.indexOf(req.params.role);
    if (index < 0) return res.status(404).send('Unknown fixture role');
    auth.setSessionCookie(res, users[index].id);
    res.redirect('/');
  });
}
function selftest() {
  assert.equal(validateDatabaseTarget(DATABASE), DATABASE);
  for (const invalid of ['postgresql://atlasso@127.0.0.1:5433/atlasso', DATABASE + '?sslmode=disable', DATABASE.replace('55437', '5433')]) {
    assert.throws(() => validateDatabaseTarget(invalid), /owned synthetic/);
  }
  const fixture = { Name: '/' + FIXTURE, Config: { Labels: { 'atlasso.audit.fixture': '20261201' } }, Mounts: [], State: { Running: true }, HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '55437' }] }, Tmpfs: { '/var/lib/postgresql/data': 'rw' } } };
  validateContainer(fixture);
  for (const mutate of [x => x.Mounts.push({ Source: '/production' }), x => { x.Config.Labels = {}; }, x => { x.HostConfig.PortBindings['5432/tcp'][0].HostPort = '5433'; }, x => { x.State.Running = false; }]) {
    const bad = JSON.parse(JSON.stringify(fixture)); mutate(bad); assert.throws(() => validateContainer(bad));
  }
  const sample = 'const start = () => {}; start().catch((err) => {});';
  assert.ok(!suppressStartup(sample).includes('start().catch'));
  assert.throws(() => suppressStartup('nothing'));
  assert.throws(() => suppressStartup(sample + sample));
  suppressStartup(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'));
  const routes = new Map(); const issued = [];
  mountPreviewAccess({ get: (p, h) => routes.set('GET ' + p, h), post: (p, h) => routes.set('POST ' + p, h) }, { setSessionCookie: (_res, id) => issued.push(id) }, rolesFixture());
  function rolesFixture() { return ['owner', 'member', 'outsider'].map(id => ({ id })); }
  function response() { return { code: 200, status(code) { this.code = code; return this; }, type() { return this; }, send(body) { this.body = body; return this; }, redirect(target) { this.target = target; } }; }
  const login = routes.get('POST /__audit/login/:role');
  for (const [host, origin, role, expected] of [['127.0.0.1:3107', 'http://127.0.0.1:3107', 'owner', 200], ['localhost:3107', 'http://localhost:3107', 'member', 200], ['evil.test', 'http://localhost:3107', 'owner', 403], ['localhost:3107', 'https://evil.test', 'owner', 403], ['localhost:3107', undefined, 'owner', 403], ['localhost:3107', 'http://localhost:3107', 'unknown', 404]]) {
    const res = response(); const before = issued.length; login({ headers: { host, origin }, params: { role } }, res); assert.equal(res.code, expected);
    assert.equal(issued.length, before + (expected === 200 ? 1 : 0)); if (expected === 200) assert.equal(res.target, '/');
  }
  assert.deepEqual(issued, ['owner', 'member']);
  const page = response(); routes.get('GET /__audit')({ headers: { host: 'localhost:3107' } }, page); assert.match(page.body, /Synthetic inventory only/); assert.match(page.body, /Test as outsider/);
  const deniedPage = response(); routes.get('GET /__audit')({ headers: { host: 'evil.test' } }, deniedPage); assert.equal(deniedPage.code, 403);
  assert.match(loadApp.toString(), /if \(previewUsers\) mountPreviewAccess\(app, auth, previewUsers\)/, 'Preview access must be wired only to explicit synthetic users');
  console.log('SELFTEST PASS audit-integration: target admission, fixture ownership, forbidden mounts/ports, startup suppression and synthetic preview access');
}
function loadAuth(env) {
  const filename = path.join(ROOT, 'auth.js');
  const module = { exports: {} };
  const localRequire = require('module').createRequire(filename);
  vm.runInThisContext('(function(require,module,exports,process,__dirname,__filename){' + fs.readFileSync(filename, 'utf8') + '\n})', { filename })(localRequire, module, module.exports, { env }, ROOT, filename);
  return module.exports;
}
function loadApp(db, directory, env, auth, previewUsers) {
  let app;
  const realExpress = require('express');
  const express = Object.assign(function () {
    app = realExpress();
    if (previewUsers) mountPreviewAccess(app, auth, previewUsers);
    return app;
  }, realExpress);
  const timerHandles = [];
  const denied = () => { throw new Error('Live provider transport forbidden in audit fixture'); };
  const guardedFs = Object.assign({}, fs, {
    readFileSync(filename, ...args) {
      const resolved = path.resolve(String(filename));
      if (!resolved.startsWith(directory + path.sep)) throw new Error('Fixture read outside synthetic storage forbidden');
      return fs.readFileSync(filename, ...args);
    },
  });
  const localRequire = require('module').createRequire(path.join(ROOT, 'server.js'));
  const injected = (name) => {
    if (name === 'express') return express;
    if (name === 'dotenv') return { config() {} };
    if (name === 'fs') return guardedFs;
    if (name === './db') return db;
    if (name === './auth') return auth;
    if (name === 'os') return Object.assign({}, require('os'), { homedir: () => directory });
    if (name === './resolution-core') return Object.assign({}, localRequire(name), { requestOpenAIJson: denied, resolveItem: denied });
    if (name === './lookup-plugins') return Object.assign({}, localRequire(name), { runAllPlugins: denied });
    if (name === './openfoodfacts') return { smartLookup: denied };
    if (name === 'https') return { request: denied, get: denied };
    return localRequire(name);
  };
  const source = suppressStartup(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'));
  const module = { exports: {} };
  vm.runInThisContext('(function(require,module,exports,process,__dirname,__filename,setInterval){' + source + '\n})', { filename: path.join(ROOT, 'server.js') })(injected, module, module.exports, { env, argv: ['node', 'fixture'], exit: denied }, directory, path.join(ROOT, 'server.js'), (fn, ms) => { const t = setInterval(fn, ms); timerHandles.push(t); return t; });
  assert.ok(app, 'Actual server must mount its Express app');
  return { app, cleanup() { timerHandles.forEach(clearInterval); } };
}
async function main() {
  validateDatabaseTarget(DATABASE);
  const inspected = JSON.parse(execFileSync(DOCKER, ['inspect', FIXTURE], { encoding: 'utf8' }));
  assert.equal(inspected.length, 1); validateContainer(inspected[0]);
  const { Pool } = require('pg');
  const schema = 'audit_' + crypto.randomBytes(6).toString('hex');
  const control = new Pool({ connectionString: DATABASE, ssl: false, max: 1 });
  const pool = new Pool({ connectionString: DATABASE, ssl: false, max: 10, options: '-c search_path=' + schema + ',public' });
  const scratch = process.env.TMPDIR;
  assert.ok(scratch && scratch.startsWith('/home/bretthealy/.hermes/profiles/atlasso/'), 'Use active profile scratch only');
  const directory = fs.mkdtempSync(path.join(scratch, 'atlasso-api-fixture-'));
  fs.symlinkSync(path.join(ROOT, 'public'), path.join(directory, 'public'), 'dir');
  const db = { pool, query: (text, values) => pool.query(text, values), async transaction(fn) { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } } };
  let loaded, server;
  const results = [];
  try {
    await control.query('CREATE SCHEMA ' + schema);
    for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).filter(x => x.endsWith('.sql')).sort()) await pool.query(fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf8'));
    const users = [];
    for (const name of ['owner', 'member', 'outsider']) users.push((await pool.query('INSERT INTO users(workos_user_id,email,display_name) VALUES($1,$2,$3) RETURNING *', ['fixture-' + name, name + '@example.invalid', 'Fixture ' + name])).rows[0]);
    const [owner, member, outsider] = users;
    const spaces = [];
    for (const [user, name] of [[owner, 'Shared'], [owner, 'Private'], [outsider, 'Other']]) spaces.push((await pool.query('INSERT INTO spaces(user_id,name) VALUES($1,$2) RETURNING *', [user.id, name])).rows[0]);
    for (const [space, user, role] of [[spaces[0], owner, 'owner'], [spaces[0], member, 'member'], [spaces[1], owner, 'owner'], [spaces[2], outsider, 'owner']]) await pool.query('INSERT INTO space_members(space_id,user_id,role) VALUES($1,$2,$3)', [space.id, user.id, role]);
    const locations = [];
    for (let i = 0; i < spaces.length; i++) locations.push((await pool.query('INSERT INTO locations(user_id,atlasso_id,space_id,name) VALUES($1,$2,$3,$4) RETURNING *', [spaces[i].user_id, 'LTEST' + i, spaces[i].id, 'Fixture location ' + i])).rows[0]);
    const item = (await pool.query("INSERT INTO items(user_id,type,name,barcode) VALUES($1,'consumable','Fixture shared item','5901234123457') RETURNING *", [owner.id])).rows[0];
    const privateItem = (await pool.query("INSERT INTO items(user_id,type,name) VALUES($1,'consumable','Fixture private item') RETURNING *", [owner.id])).rows[0];
    await pool.query('INSERT INTO stock(user_id,item_id,location_id,quantity) VALUES($1,$2,$3,2),($1,$2,$4,7)', [owner.id, item.id, locations[0].id, locations[1].id]);
    const env = { NODE_ENV: 'test', SESSION_SECRET: 'synthetic-audit-session-key', AUTH_COOKIE_SECURE: 'false', APP_URL: 'http://127.0.0.1:3107', WORKOS_CLIENT_ID: 'client_fixture', DATABASE_URL: DATABASE, DATABASE_SSL: 'false', HOST: '127.0.0.1', PORT: '3107' };
    const auth = loadAuth(env);
    loaded = loadApp(db, directory, env, auth, process.argv.includes('--serve') ? users : undefined);
    server = await new Promise((resolve, reject) => { const s = loaded.app.listen(3107, '127.0.0.1', () => resolve(s)); s.on('error', reject); });
    const cookies = {};
    for (const user of users) {
      const headers = {};
      auth.setSessionCookie({ getHeader(name) { return headers[name]; }, setHeader(name, value) { headers[name] = value; cookies[user.id] = (Array.isArray(value) ? value : [value]).map(x => x.split(';')[0]).join('; '); } }, user.id);
    }
    async function request(user, method, target, body) {
      const headers = {}; if (user) headers.cookie = cookies[user.id]; if (body !== undefined) headers['content-type'] = 'application/json';
      const r = await fetch('http://127.0.0.1:3107' + target, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
      const text = await r.text(); let json; try { json = JSON.parse(text); } catch {} return { status: r.status, json, text };
    }
    async function check(name, fn) { await fn(); results.push(name); console.log('PASS', name); }
    await check('anonymous AI dispatch rejected before provider', async () => assert.equal((await request(null, 'POST', '/api/scan/ai-read', { image: 'fixture' })).status, 401));
    await check('foreign item cannot manufacture stock entitlement', async () => {
      const r = await request(outsider, 'POST', '/api/stock/check-in', { item_id: privateItem.id, location_id: locations[2].id, quantity: 1 }); assert.ok([403,404].includes(r.status), JSON.stringify(r));
      assert.equal((await pool.query('SELECT count(*) FROM stock WHERE item_id=$1', [privateItem.id])).rows[0].count, '0');
    });
    await check('shared detail and totals exclude private placements', async () => {
      const detail = await request(member, 'GET', '/api/items/' + item.id); assert.equal(detail.status, 200); assert.equal(detail.json.stock.length, 1); assert.equal(detail.json.stock[0].location_id, locations[0].id);
      const list = await request(member, 'GET', '/api/items'); assert.equal(list.status, 200); assert.equal(Number(list.json.find(x => x.id === item.id).total_quantity), 2);
      const context = await request(member, 'GET', '/api/barcode/5901234123457/context'); assert.equal(context.status, 200);
      assert.equal(context.json.totalQuantity, 2, 'scanner context must not aggregate private stock');
      assert.equal(context.json.locations.length, 1, 'scanner context must not expose private placement names/IDs');
      assert.equal(context.json.locations[0].id, locations[0].id);
    });
    await check('strict movement validation preserves stock', async () => {
      for (const quantity of [-1, 0, 1.5, '2abc', 2147483648]) { const r = await request(owner, 'POST', '/api/stock/check-out', { item_id: item.id, location_id: locations[0].id, quantity }); assert.equal(r.status, 400, JSON.stringify({ quantity, r })); }
      assert.equal((await pool.query('SELECT quantity FROM stock WHERE item_id=$1 AND location_id=$2', [item.id, locations[0].id])).rows[0].quantity, 2);
    });
    await check('overdraw transfer rejects and conserves real SQL balances', async () => {
      const r = await request(owner, 'POST', '/api/stock/transfer', { item_id: item.id, from_location_id: locations[0].id, to_location_id: locations[1].id, quantity: 5 }); assert.ok([400,409].includes(r.status), JSON.stringify(r));
      assert.equal(Number((await pool.query('SELECT sum(quantity) AS total FROM stock WHERE item_id=$1', [item.id])).rows[0].total), 9);
    });
    await check('competing withdrawals allow exactly one winner', async () => {
      const responses = await Promise.all([1,2].map(() => request(owner, 'POST', '/api/stock/check-out', { item_id: item.id, location_id: locations[0].id, quantity: 2 })));
      assert.deepEqual(responses.map(x => x.status).sort(), [200, 409], JSON.stringify(responses));
      assert.equal(responses.find(x => x.status === 409).json.error, 'Insufficient stock');
      assert.equal((await pool.query('SELECT quantity FROM stock WHERE item_id=$1 AND location_id=$2', [item.id, locations[0].id])).rows[0].quantity, 0);
      const context = await request(member, 'GET', '/api/barcode/5901234123457/context');
      assert.equal(context.json.matched, false, 'historical zero stock must not retain scanner item access');
    });
    await check('item creation rolls back when movement insert fails', async () => {
      await pool.query("CREATE FUNCTION reject_audit_movement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture movement failure'; END $$; CREATE TRIGGER audit_reject_movement BEFORE INSERT ON movements FOR EACH ROW EXECUTE FUNCTION reject_audit_movement()");
      const before = (await pool.query('SELECT count(*) FROM items')).rows[0].count;
      try { const r = await request(owner, 'POST', '/api/items', { type: 'consumable', name: 'Fixture rollback', location_id: locations[0].id, quantity: 1 }); assert.equal(r.status, 500); assert.equal(r.json.error, 'fixture movement failure', 'prove the inserted item reached the movement trigger'); assert.equal((await pool.query('SELECT count(*) FROM items')).rows[0].count, before); }
      finally { await pool.query('DROP TRIGGER audit_reject_movement ON movements; DROP FUNCTION reject_audit_movement()'); }
    });
    await check('missing stage attachment is explicit failure', async () => {
      const r = await request(owner, 'POST', '/api/items/' + item.id + '/attach-staged', { stage_ids: ['0123456789abcdef'] });
      assert.ok(r.status >= 400 || (r.json.rejected_ids && r.json.rejected_ids.length) || (r.json.rejected && r.json.rejected.length), JSON.stringify(r));
    });
    await check('anonymous item lookup denied', async () => { const r = await request(null, 'GET', '/api/items/by-atlasso-id/ATEST1'); assert.equal(r.status, 401); });
    const image = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).png().toBuffer();
    async function upload(user, target, field) {
      const form = new FormData(); form.append(field, new Blob([image], { type: 'image/png' }), 'fixture.png');
      const r = await fetch('http://127.0.0.1:3107' + target, { method: 'POST', headers: { cookie: cookies[user.id] }, body: form, redirect: 'manual' });
      return { status: r.status, json: await r.json() };
    }
    await check('real multipart photo is private and deletion removes actual bytes', async () => {
      // The withdrawal test exhausted the shared placement; restore it explicitly
      // so the positive member media check has real current read entitlement.
      assert.equal((await request(owner, 'POST', '/api/stock/check-in', { item_id: item.id, location_id: locations[0].id, quantity: 1 })).status, 200);
      const uploaded = await upload(owner, '/api/items/' + item.id + '/photos', 'photos'); assert.equal(uploaded.status, 201, JSON.stringify(uploaded));
      const photo = uploaded.json[0]; const filename = path.join(directory, 'data', photo.filename);
      assert.equal(fs.existsSync(filename), true);
      const allowed = await request(member, 'GET', photo.filename); assert.equal(allowed.status, 200);
      const denied = await request(outsider, 'GET', photo.filename); assert.equal(denied.status, 404);
      const anonymous = await request(null, 'GET', photo.filename); assert.ok([302,401].includes(anonymous.status));
      const deleted = await request(owner, 'DELETE', '/api/items/' + item.id + '/photos/' + photo.id); assert.equal(deleted.status, 200);
      assert.equal(fs.existsSync(filename), false);
      assert.equal((await pool.query('SELECT image_url FROM items WHERE id=$1', [item.id])).rows[0].image_url, null);
      assert.equal((await request(owner, 'GET', photo.filename)).status, 404);
    });
    await check('real stage attachment compensates DB failure and retries once', async () => {
      const staged = await upload(owner, '/api/enrich/stage-photo', 'photo'); assert.equal(staged.status, 200);
      const id = staged.json.stage_id; const source = path.join(directory, 'data', 'staging', id + '.jpg'); assert.ok(fs.existsSync(source));
      await pool.query("CREATE FUNCTION reject_audit_photo() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture photo failure'; END $$; CREATE TRIGGER audit_reject_photo BEFORE INSERT ON item_photos FOR EACH ROW EXECUTE FUNCTION reject_audit_photo()");
      try {
        const failed = await request(owner, 'POST', '/api/items/' + item.id + '/attach-staged', { stage_ids: [id] }); assert.equal(failed.status, 500);
        assert.ok(fs.existsSync(source), 'failed photo publication retains original staged bytes');
        assert.equal((await pool.query('SELECT count(*) FROM item_photos WHERE item_id=$1', [item.id])).rows[0].count, '0');
      } finally { await pool.query('DROP TRIGGER audit_reject_photo ON item_photos; DROP FUNCTION reject_audit_photo()'); }
      const attached = await request(owner, 'POST', '/api/items/' + item.id + '/attach-staged', { stage_ids: [id] }); assert.equal(attached.status, 200); assert.deepEqual(attached.json.attached_ids, [id]);
      const repeated = await request(owner, 'POST', '/api/items/' + item.id + '/attach-staged', { stage_ids: [id] }); assert.equal(repeated.status, 200); assert.deepEqual(repeated.json.attached_ids, [id]);
      assert.equal((await pool.query('SELECT count(*) FROM item_photos WHERE item_id=$1', [item.id])).rows[0].count, '1');
    });
    await check('real icon upload denies foreign write and serves authorized media privately', async () => {
      const denied = await upload(outsider, '/api/locations/' + locations[0].id + '/icon', 'photo'); assert.ok([403,404].includes(denied.status));
      assert.equal(fs.existsSync(path.join(directory, 'data', 'location-icons', locations[0].id + '.jpg')), false);
      const allowed = await upload(owner, '/api/locations/' + locations[0].id + '/icon', 'photo'); assert.equal(allowed.status, 200);
      assert.equal((await request(member, 'GET', allowed.json.icon_url)).status, 200);
      assert.equal((await request(outsider, 'GET', allowed.json.icon_url)).status, 404);
    });
    await check('icon references cannot manufacture private media entitlement', async () => {
      const icon = await upload(owner, '/api/locations/' + locations[1].id + '/icon', 'photo'); assert.equal(icon.status, 200);
      const forged = await request(outsider, 'PUT', '/api/locations/' + locations[2].id, { icon_url: icon.json.icon_url });
      assert.ok([400,403,404].includes(forged.status), JSON.stringify(forged));
      assert.equal((await request(outsider, 'GET', icon.json.icon_url)).status, 404);
    });
    await check('plant references reject foreign objects and retain owned positives', async () => {
      const plant = (await pool.query("INSERT INTO items(user_id,type,name) VALUES($1,'plant','Fixture plant') RETURNING *", [outsider.id])).rows[0];
      const nutrient = (await pool.query("INSERT INTO nutrient_types(user_id,name) VALUES($1,'Private nutrient') RETURNING *", [owner.id])).rows[0];
      for (const [method, target, body] of [
        ['POST', '/api/items/' + plant.id + '/parents', { parent_role: 'mother', parent_item_id: privateItem.id }],
        ['POST', '/api/items/' + plant.id + '/pollination', { receiver_item_id: plant.id, pollinator_item_id: privateItem.id }],
        ['POST', '/api/nutrients', { name: 'Bad foreign link', item_id: privateItem.id }],
        ['POST', '/api/items/' + plant.id + '/feedings', { fed_date: '2026-12-01', nutrient_type_id: nutrient.id }],
      ]) assert.ok([403,404].includes((await request(outsider, method, target, body)).status), target);
      const own = await request(outsider, 'POST', '/api/nutrients', { name: 'Owned nutrient', item_id: plant.id }); assert.equal(own.status, 201);
      const updated = await request(outsider, 'PUT', '/api/nutrients/' + own.json.id, { item_id: privateItem.id }); assert.ok([403,404].includes(updated.status));
      assert.equal((await request(outsider, 'POST', '/api/items/' + plant.id + '/parents', { parent_role: 'mother', parent_item_id: plant.id })).status, 201);
      assert.equal((await request(outsider, 'POST', '/api/items/' + plant.id + '/feedings', { fed_date: '2026-12-01', nutrient_type_id: own.json.id })).status, 201);
      assert.equal((await request(outsider, 'POST', '/api/items/' + plant.id + '/pollination', { receiver_item_id: plant.id, pollinator_item_id: plant.id })).status, 201);
      // Deliberately recreate legacy foreign links only in the random synthetic schema.
      await pool.query("INSERT INTO plant_parents(user_id,item_id,parent_role,parent_item_id) VALUES($1,$2,'father',$3)", [outsider.id, plant.id, privateItem.id]);
      await pool.query('INSERT INTO nutrient_types(user_id,name,item_id) VALUES($1,$2,$3)', [outsider.id, 'Legacy nutrient link', privateItem.id]);
      await pool.query("INSERT INTO feeding_log(user_id,item_id,nutrient_type_id,fed_date) VALUES($1,$2,$3,'2026-12-01')", [outsider.id, plant.id, nutrient.id]);
      await pool.query('INSERT INTO pollination_events(user_id,receiver_item_id,pollinator_item_id) VALUES($1,$2,$3)', [outsider.id, plant.id, privateItem.id]);
      for (const target of ['/api/items/' + plant.id + '/parents', '/api/items/' + plant.id + '/feedings', '/api/items/' + plant.id + '/pollination', '/api/nutrients']) {
        const r = await request(outsider, 'GET', target); assert.equal(r.status, 200);
        assert.ok(!JSON.stringify(r.json).includes(privateItem.id), target + ' leaked foreign item ID');
        assert.ok(!JSON.stringify(r.json).includes(nutrient.id), target + ' leaked foreign nutrient ID');
        assert.ok(!JSON.stringify(r.json).includes('Fixture private item'), target + ' leaked foreign item name');
        assert.ok(!JSON.stringify(r.json).includes('Private nutrient'), target + ' leaked foreign nutrient name');
      }
    });
    await check('movement and dashboard redact inaccessible transfer endpoints', async () => {
      await pool.query("INSERT INTO movements(user_id,item_id,action,from_location_id,to_location_id,quantity) VALUES($1,$2,'transfer',$3,$4,1)", [owner.id, item.id, locations[0].id, locations[1].id]);
      for (const target of ['/api/movements', '/api/dashboard']) {
        const r = await request(member, 'GET', target); assert.equal(r.status, 200);
        const rows = target === '/api/dashboard' ? r.json.recent_activity : r.json;
        assert.ok(rows.some(row => row.action === 'transfer'), 'positive visible movement missing');
        assert.ok(!JSON.stringify(rows).includes(locations[1].id), 'private endpoint ID leaked');
        assert.ok(!JSON.stringify(rows).includes('Fixture location 1'), 'private endpoint name leaked');
      }
    });
    await check('dashboard drops historical zero-stock item entitlement', async () => {
      const before = await request(member, 'GET', '/api/dashboard'); assert.equal(before.status, 200);
      await pool.query('UPDATE stock SET quantity=0 WHERE item_id=$1 AND location_id=$2', [item.id, locations[0].id]);
      const after = await request(member, 'GET', '/api/dashboard'); assert.equal(after.status, 200);
      assert.equal(after.json.stats.items, before.json.stats.items - 1);
    });
    await check('restock counts require item entitlement and independently visible placements', async () => {
      const beforeMember = (await request(member, 'GET', '/api/dashboard')).json.stats.restock;
      const beforeOwner = (await request(owner, 'GET', '/api/dashboard')).json.stats.restock;
      const zeroOnly = (await pool.query("INSERT INTO items(user_id,type,name,restock_threshold) VALUES($1,'consumable','Zero-only foreign fixture',1) RETURNING *", [owner.id])).rows[0];
      await pool.query('INSERT INTO stock(user_id,item_id,location_id,quantity) VALUES($1,$2,$3,0)', [owner.id, zeroOnly.id, locations[0].id]);
      assert.equal((await request(member, 'GET', '/api/dashboard')).json.stats.restock, beforeMember, 'historical zero stock must not grant restock visibility');
      const inaccessible = (await pool.query("INSERT INTO items(user_id,type,name,restock_threshold) VALUES($1,'consumable','Inaccessible placement fixture',1) RETURNING *", [owner.id])).rows[0];
      await pool.query('INSERT INTO stock(user_id,item_id,location_id,quantity) VALUES($1,$2,$3,0)', [owner.id, inaccessible.id, locations[2].id]);
      assert.equal((await request(owner, 'GET', '/api/dashboard')).json.stats.restock, beforeOwner + 1, 'owned item must not count inaccessible placement; owned zero-only visible placement still counts');
      const secondVisible = (await pool.query("INSERT INTO locations(user_id,atlasso_id,space_id,name) VALUES($1,'LRESTOCK',$2,'Second visible fixture') RETURNING *", [owner.id, spaces[0].id])).rows[0];
      const entitled = (await pool.query("INSERT INTO items(user_id,type,name,restock_threshold) VALUES($1,'consumable','Entitled visible-zero fixture',1) RETURNING *", [owner.id])).rows[0];
      await pool.query('INSERT INTO stock(user_id,item_id,location_id,quantity) VALUES($1,$2,$3,0),($1,$2,$4,2)', [owner.id, entitled.id, locations[0].id, secondVisible.id]);
      assert.equal((await request(member, 'GET', '/api/dashboard')).json.stats.restock, beforeMember + 1, 'entitled item retains visible zero-stock restock calculation');
      const created = await request(owner, 'POST', '/api/items', { type: 'consumable', name: 'Explicit zero threshold fixture', restock_threshold: 0 });
      assert.equal(created.status, 201); assert.equal(created.json.restock_threshold, 0);
    });
    console.log('INTEGRATION PASS', results.length, 'checks; PostgreSQL + actual Express HTTP; synthetic sessions, providers blocked');
    if (process.argv.includes('--serve')) {
      console.log('PREVIEW http://127.0.0.1:3107; schema=' + schema + '; fixture=' + directory);
      // Review-only synthetic session receipt, never a production credential.
      fs.writeFileSync(path.join(directory, 'review-session.json'), JSON.stringify({ cookie: cookies[owner.id], owner: owner.id, member: member.id, item: item.id, locations: locations.map(x => x.id), schema }, null, 2), { mode: 0o600 });
      console.log('SESSION_RECEIPT', path.join(directory, 'review-session.json'));
      await new Promise(resolve => { process.once('SIGTERM', resolve); process.once('SIGINT', resolve); });
    }
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (loaded) loaded.cleanup();
    await pool.end();
    await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await control.end();
    console.log('FIXTURE CLEANUP schema removed; synthetic files retained at', directory);
  }
}
if (require.main === module) {
  if (process.argv.includes('--selftest')) { try { selftest(); } catch (error) { console.error(error); process.exitCode = 1; } }
  else main().catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { selftest, validateDatabaseTarget, validateContainer, suppressStartup };
