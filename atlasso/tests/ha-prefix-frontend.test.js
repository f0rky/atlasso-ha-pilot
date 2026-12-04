'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', 'public');
const source = file => fs.readFileSync(path.join(root, file), 'utf8');
const base = '/api/hassio_ingress/fixture-token_1';
function fixture(prefix = '', helper = true, extra = {}) {
  const callbacks = {};
  const window = { ATLASSO_BASE_PATH: prefix, location: { origin: 'https://ha.test', href: `https://ha.test${prefix}/item.html`, pathname: `${prefix}/item.html`, search: '?id=one', hash: '' }, addEventListener(name, fn) { callbacks[name] = fn; } };
  const context = vm.createContext({ URL, console, navigator: {}, localStorage: { getItem() {} }, document: { documentElement: { setAttribute() {} }, addEventListener() {}, querySelectorAll() { return []; } }, window, ...extra });
  if (helper) vm.runInContext(source('app-url.js'), context);
  return { context, window, callbacks, run: code => vm.runInContext(code, context) };
}
test('canonical URL helper preserves direct baseline and prefixes once', () => {
  for (const prefix of ['', base]) {
    const f = fixture(prefix);
    for (const value of ['/', '/api/items?id=a%26b#part', '/photos/u/i/a.jpg']) assert.equal(f.window.atlassoUrl(value), prefix + value);
    if (prefix) assert.equal(f.window.atlassoUrl(prefix + '/photos/u/i/a.jpg'), prefix + '/photos/u/i/a.jpg');
    assert.equal(f.window.atlassoUrl.basePath, prefix);
  }
});
test('app transport, media and service worker respect ingress without changing direct mode', async () => {
  for (const prefix of ['', base]) {
    const sent = []; const registrations = [];
    const f = fixture(prefix, true, { fetch: async (url, opts) => { sent.push({ url, opts }); return { status: 200, ok: true, json: async () => ({}) }; }, navigator: { serviceWorker: { register(url) { registrations.push(url); return Promise.resolve(); } } } });
    f.run(source('app.js'));
    const signal = { fixture: true };
    await f.window.atlasso.api.post('/api/items', { name: 'fixture' }, { signal, headers: { 'Idempotency-Key': 'one' } });
    assert.equal(sent[0].url, prefix + '/api/items');
    assert.equal(sent[0].opts.signal, signal);
    assert.equal(sent[0].opts.headers['Idempotency-Key'], 'one');
    assert.equal(sent[0].opts.body, '{"name":"fixture"}');
    assert.equal(f.window.atlasso.url('/scan.html'), prefix + '/scan.html');
    assert.equal(f.window.atlasso.safeImageUrl('/photos/u/i/a.jpg'), 'https://ha.test' + prefix + '/photos/u/i/a.jpg');
    const safe = f.window.atlasso.safeImageUrl('/photos/u/i/a.jpg');
    assert.equal(f.window.atlasso.safeImageUrl(safe), safe);
    assert.equal(f.window.atlasso.safeImageUrl('https://images.openfoodfacts.org/a.jpg'), 'https://images.openfoodfacts.org/a.jpg');
    assert.equal(f.window.atlasso.safeImageUrl('/photos/u/../secret'), '');
    assert.equal(f.window.atlasso.safeImageUrl('https://ha.test/photos/u/i/a.jpg'), 'https://ha.test' + prefix + '/photos/u/i/a.jpg');
    assert.equal(f.window.atlasso.safeImageUrl('https://ha.test/photos/u/../secret'), '');
    if (f.callbacks.load) f.callbacks.load();
    assert.deepEqual(registrations, prefix ? [] : ['/sw.js']);
  }
});
test('missing helper is compatible only with direct legacy fixtures', () => {
  const direct = fixture('', false); direct.run(source('app.js')); assert.equal(direct.window.atlasso.url('/api/me'), '/api/me');
  for (const prefix of [base, null, false, 0]) {
    const ingress = fixture(prefix, false); assert.throws(() => ingress.run(source('app.js')));
  }
});
test('page raw fetches, worker and print image use the actual URL helper', async () => {
  const cases = [];
  for (const file of ['invite.html', 'location.html', 'item.html', 'enrich.html']) {
    for (const match of source(file).matchAll(/fetch\(window\.atlassoUrl\((?:'[^']*'|`[^`]*`)\)(?:,\s*\{[^}]*\})?\)/g)) {
      cases.push({ file, expression: match[0] });
    }
  }
  assert.equal(cases.length, 9);
  for (const prefix of ['', base]) {
    const calls = []; const multipart = { multipart: true }; const signal = { abort: true };
    const f = fixture(prefix, true, { fetch(url, opts) { calls.push({ url, opts }); }, fd: multipart, formData: multipart, controller: { signal }, token: 'token', locId: 'loc', item: { id: 'item' }, photo: { stageId: 'stage' }, stageId: 'stage' });
    for (const entry of cases) {
      f.run(entry.expression); const call = calls.at(-1);
      assert.ok(call.url.startsWith(prefix + '/api/'), entry.file);
      if (/body:/.test(entry.expression)) assert.equal(call.opts.body, multipart);
      if (/signal:/.test(entry.expression)) assert.equal(call.opts.signal, signal);
      if (/keepalive:/.test(entry.expression)) assert.equal(call.opts.keepalive, true);
      if (/method:/.test(entry.expression)) assert.equal(call.opts.method, /method: '([^']+)'/.exec(entry.expression)[1]);
    }
    const worker = source('scan.html').match(/new Worker\(([^;]+)\);/)[0];
    f.context.Worker = function(url) { calls.push({ url }); };
    f.run(worker); assert.equal(calls.at(-1).url, prefix + '/scanning-worker.js');
    const label = source('niimprint.js').match(/const url = ([^;]+);/)[0];
    f.context.atlassoId = 'ATL-1'; f.context.itemName = 'Name';
    assert.equal(f.run(label + '\nurl'), prefix + '/api/labels/ATL-1?text=Name');
  }
});
test('static resources are base-relative and dynamic hrefs explicitly use URL helper', () => {
  for (const file of fs.readdirSync(root).filter(f => f.endsWith('.html'))) {
    const text = source(file);
    assert.doesNotMatch(text, /<script\s+src="\$\{/, file);
    assert.doesNotMatch(text, /(?:href|src|action)=["']\/(?!\/)/, file);
    for (const match of text.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) new vm.Script(match[1], { filename: file });
  }
  assert.doesNotMatch(source('invite.html'), /src="(?:\/)?app\.js"/);
  for (const file of ['item.html', 'location.html']) assert.match(source(file), /window\.atlassoUrl\(`\/api\/labels\//);
  assert.match(source('settings.html'), /user\.email \?/);
  assert.match(source('settings.html'), /m\.email \?/);
});
function productionFunction(file, name) {
  const text = source(file); const start = text.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.notEqual(start, -1);
  const indent = text.slice(text.lastIndexOf('\n', start) + 1, start);
  const end = text.indexOf(`\n${indent}}`, start);
  assert.notEqual(end, -1);
  return text.slice(start, end + indent.length + 2);
}
test('settings profile and membership render null email without placeholder or empty line', async () => {
  for (const prefix of ['', base]) {
    const nodes = new Map();
    const get = id => { if (!nodes.has(id)) nodes.set(id, { innerHTML: '', addEventListener() {}, classList: { add() {} }, style: {} }); return nodes.get(id); };
    const f = fixture(prefix, true, { fetch: async () => ({ ok: true, status: 200, json: async () => [{ id: 'u', display_name: 'Fixture User', email: null, role: 'member' }] }) });
    f.context.document.getElementById = get;
    f.run(source('app.js'));
    Object.assign(f.context, { atlasso: f.window.atlasso, user: { id: 'u', display_name: 'Fixture User', email: null }, settings: {}, spaces: [], api: { get: async () => [{ id: 'u', display_name: 'Fixture User', email: null, role: 'member' }] } });
    f.run(productionFunction('settings.html', 'render')); f.run('render()');
    assert.match(get('main-content').innerHTML, /Fixture User/);
    assert.doesNotMatch(get('main-content').innerHTML, /font-size:0\.8125rem;color:var\(--text-secondary\)/);
    f.context.openModal = () => {};
    f.run(productionFunction('settings.html', 'openMembersModal'));
    await f.run('openMembersModal({id:"s",name:"Space",role:"member"})');
    assert.match(get('members-modal-body').innerHTML, /Fixture User/);
    assert.doesNotMatch(get('members-modal-body').innerHTML, /font-size:0\.75rem;color:var\(--text-secondary\)/);
  }
});
test('active navigation resolves relative links against the injected base and does not mark Home everywhere', () => {
  for (const prefix of ['', base]) {
    const f = fixture(prefix, true, { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) });
    f.window.location.href = 'https://ha.test' + prefix + '/nested/items.html';
    f.window.location.pathname = prefix + '/nested/items.html';
    let ready;
    const nodes = ['./', 'items.html', 'scan.html'].map(href => ({ active: false, getAttribute() { return href; }, setAttribute() {}, classList: { add() { nodes.find(n => n.getAttribute() === href).active = true; } } }));
    f.context.document.baseURI = 'https://ha.test' + prefix + '/';
    f.context.document.addEventListener = (name, cb) => { if (name === 'DOMContentLoaded') ready = cb; };
    f.context.document.querySelectorAll = () => nodes;
    f.run(source('app.js')); ready();
    assert.deepEqual(nodes.map(n => n.active), [false, false, false]);
  }
});
test('URL helper rejects malformed prefixes and unsafe internal paths', () => {
  for (const prefix of [null, false, 0, '/', '//evil', '/api/hassio_ingress/', '/api/hassio_ingress/a/..', '/api/hassio_ingress/a?b', '/api/hassio_ingress/a\\b']) assert.throws(() => fixture(prefix));
  const f = fixture(base);
  for (const value of ['https://evil.test/x', '//evil/x', 'relative', '/a/../b', '/%2e%2e/b', '/a/%252e%252e/b', '/a\\b', '/a\nb', '/a%2fb', '/a%5cb', '/x%00', '/%zz']) assert.throws(() => f.window.atlassoUrl(value), value);
});
