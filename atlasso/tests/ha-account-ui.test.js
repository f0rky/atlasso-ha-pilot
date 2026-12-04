'use strict';
// Actual browser module in VM; synthetic DOM and transport only, no listeners/network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const publicDir = path.join(__dirname, '..', 'public');
const source = file => fs.readFileSync(path.join(publicDir, file), 'utf8');
class Node {
  constructor(tag = 'div') { this.tagName = tag; this.children = []; this.hidden = false; this.disabled = false; this.isConnected = true; this.listeners = {}; this._text = ''; }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = nodes; this._text = ''; }
  set textContent(text) { this._text = String(text); this.children = []; }
  get textContent() { return this._text + this.children.map(n => n.textContent).join(' '); }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  async click() { if (!this.disabled) await this.listeners.click?.(); }
}
function fixture({ prefix = '', response, post, confirm = () => true } = {}) {
  const root = new Node(); const signOut = new Node(); const calls = []; const navigations = [];
  const window = { ATLASSO_BASE_PATH: prefix, location: { assign: value => navigations.push(value) }, confirm };
  const document = { createElement: tag => new Node(tag) };
  const ctx = vm.createContext({ window, document, URL, console });
  vm.runInContext(source('app-url.js'), ctx);
  window.atlasso = { api: {
    get: async (...args) => { calls.push(['GET', ...args]); if (response instanceof Error) throw response; return response; },
    post: async (...args) => { calls.push(['POST', ...args]); return post?.(...args); },
  } };
  assert.ok(fs.existsSync(path.join(publicDir, 'account-identities.js')), 'account settings module is implemented');
  vm.runInContext(source('account-identities.js'), ctx);
  const mount = () => window.atlassoAccountIdentities.mount(root, { signOut });
  const buttons = () => { const found = []; const walk = node => { if (node.tagName === 'button') found.push(node); node.children.forEach(walk); }; walk(root); return found; };
  const button = text => { const result = buttons().find(n => n.textContent === text); assert.ok(result, `button: ${text}; got ${root.textContent}`); return result; };
  return { root, signOut, calls, navigations, mount, buttons, button, window };
}
const direct = (identities = [{ id: 'ha-1', provider: 'home_assistant' }], extra = {}) => ({ identities, capabilities: { directOnly: true, canLink: true, providers: ['home_assistant'], authProvider: 'home_assistant', ...extra } });
test('capabilities render only safe provider names and explicitly enabled linking choices', async () => {
  const f = fixture({ response: direct([{ id: '<secret>', provider: 'home_assistant', email: 'secret@example.test', subject: 'private' }, { id: 'other', provider: '<img src=x>' }], { providers: ['home_assistant', 'workos', '<img src=x>'] }) });
  await f.mount(); assert.equal(f.root.hidden, false);
  assert.match(f.root.textContent, /Home Assistant/); assert.match(f.root.textContent, /Other sign-in provider/);
  assert.doesNotMatch(f.root.textContent, /secret|private|<img/);
  f.button('Link WorkOS'); assert.ok(!f.buttons().some(n => n.textContent === 'Link Home Assistant'));
  assert.match(f.root.textContent, /5 minutes/); f.button('Sign in again');
  const haOnly = fixture({ response: direct() }); await haOnly.mount();
  assert.ok(!haOnly.buttons().some(n => /WorkOS/.test(n.textContent)));
});
test('ingress hides sign-out and offers explanation without invented direct URL or mutations', async () => {
  const f = fixture({ prefix: '/api/hassio_ingress/fixture', response: direct(undefined, { canLink: false, authProvider: 'home_assistant_ingress', providers: ['home_assistant', 'workos'] }) });
  await f.mount(); assert.equal(f.signOut.hidden, true); assert.equal(f.buttons().length, 0);
  assert.match(f.root.textContent, /Home Assistant manages/); assert.match(f.root.textContent, /configured direct Atlasso URL/);
  assert.doesNotMatch(f.root.textContent, /cookie|https?:|Sign in again/);
});
test('link click posts only provider and follows server-selected HTTPS OAuth URL', async () => {
  const url = 'https://configured-ha.example.test/auth/authorize?state=synthetic';
  const f = fixture({ response: direct([], { providers: ['home_assistant', 'workos'] }), post: async () => ({ url }) });
  await f.mount(); await f.button('Link Home Assistant').click();
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.filter(c => c[0] === 'POST'))), [['POST', '/api/account/link', { provider: 'home_assistant' }, { redirectOnUnauthorized: false }]]);
  assert.deepEqual(f.navigations, [url]);
});
for (const url of ['javascript:alert(1)', 'data:text/html,bad', '//evil.test/path', 'http://ha.test/auth', 'https://user:pass@ha.test/auth', ' https://ha.test/auth', 'https:\\u005c\\u005cha.test/auth', null]) {
  test(`link refuses unsafe OAuth destination ${JSON.stringify(url)}`, async () => {
    const f = fixture({ response: direct([], { providers: ['workos'] }), post: async () => ({ url }) });
    await f.mount(); await f.button('Link WorkOS').click(); assert.deepEqual(f.navigations, []);
    assert.match(f.root.textContent, /Unable to link/);
  });
}
test('stale direct sign-in denial stays on settings until explicit retry sign-in', async () => {
  const f = fixture({ response: direct([], { providers: ['workos'] }), post: async () => { throw Object.assign(new Error('<secret>'), { status: 401 }); } });
  await f.mount(); await f.button('Link WorkOS').click(); assert.deepEqual(f.navigations, []);
  assert.match(f.root.textContent, /recent direct sign-in/); assert.doesNotMatch(f.root.textContent, /secret/);
  await f.button('Sign in again').click(); assert.deepEqual(f.navigations, ['/auth/login?returnTo=/settings.html']);
});
const pair = [{ id: 'ha/id?x', provider: 'home_assistant' }, { id: 'workos-2', provider: 'workos' }];
test('unlink requires confirmation, encodes identity id, and reauthenticates after receipt', async () => {
  let accepted = false; let confirmations = 0;
  const f = fixture({ response: direct(pair), confirm: text => { confirmations++; assert.match(text, /Unlink Home Assistant/); return accepted; }, post: async () => ({ reauthenticate: true }) });
  await f.mount(); await f.button('Unlink Home Assistant').click(); assert.equal(f.calls.length, 1);
  accepted = true; await f.button('Unlink Home Assistant').click(); assert.equal(confirmations, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[1])), ['POST', '/api/account/identities/ha%2Fid%3Fx/unlink', {}, { redirectOnUnauthorized: false }]);
  assert.deepEqual(f.navigations, ['/auth/login?returnTo=/settings.html']);
});
test('final identity cannot be unlinked even by invoking its saved handler', async () => {
  const f = fixture({ response: direct(), post: async () => ({ reauthenticate: true }) });
  await f.mount(); const unlink = f.button('Unlink Home Assistant'); assert.equal(unlink.disabled, true);
  await unlink.listeners.click(); assert.equal(f.calls.length, 1); assert.match(f.root.textContent, /last sign-in/);
});
test('missing unlink success receipt never navigates or removes identities', async () => {
  const f = fixture({ response: direct(pair), post: async () => ({}) });
  await f.mount(); await f.button('Unlink Home Assistant').click(); assert.deepEqual(f.navigations, []);
  assert.match(f.root.textContent, /Unable to unlink/); f.button('Unlink WorkOS');
});
test('concurrent actions dispatch only one account mutation', async () => {
  let release;
  const f = fixture({ response: direct(pair, { providers: ['home_assistant', 'workos'] }), post: () => new Promise(resolve => { release = resolve; }) });
  await f.mount(); const first = f.button('Unlink Home Assistant').listeners.click();
  await f.button('Unlink WorkOS').listeners.click(); assert.equal(f.calls.length, 2);
  release({ reauthenticate: true }); await first; assert.equal(f.navigations.length, 1);
});
function extracted(name) {
  const text = source('settings.html');
  const start = text.search(new RegExp(`(?:async )?function ${name}\\(`));
  const indent = text.slice(text.lastIndexOf('\n', start) + 1, start);
  return text.slice(start, text.indexOf(`\n${indent}}`, start) + indent.length + 2);
}
test('actual settings render mounts account controls after markup and preserves null-safe escaped profiles', () => {
  assert.match(source('settings.html'), /<script src="account-identities\.js"><\/script>/);
  const main = { innerHTML: '' }; const mounts = [];
  const root = new Node(); const signOut = new Node();
  const ctx = vm.createContext({ user: { display_name: null, profile_pic_url: null }, settings: {}, spaces: [],
    document: { getElementById: id => id === 'main-content' ? main : id === 'account-identities' ? root : id === 'account-sign-out' ? signOut : new Node(), querySelectorAll: () => [] },
    window: { atlassoUrl: path => '/api/hassio_ingress/fixture' + path, atlassoAccountIdentities: { mount(node, options) { assert.match(main.innerHTML, /id="account-identities"/); mounts.push([node, options.signOut]); } } }, atlasso: { imageSrc: () => '' } });
  vm.runInContext(extracted('escapeHtml') + '\n' + extracted('render'), ctx);
  vm.runInContext('render()', ctx); assert.equal(mounts.length, 1); assert.equal(mounts[0][0], root); assert.equal(mounts[0][1], signOut);
  ctx.user.display_name = '<img onerror=bad>'; vm.runInContext('render()', ctx);
  assert.doesNotMatch(main.innerHTML, /<img onerror=bad>/); assert.match(main.innerHTML, /&lt;img onerror=bad&gt;/);
  assert.match(main.innerHTML, /\/api\/hassio_ingress\/fixture\/auth\/logout/);
});
test('detached account view cannot dispatch or navigate after a later settings render', async () => {
  let release;
  const f = fixture({ response: direct([], { providers: ['workos'] }), post: () => new Promise(resolve => { release = resolve; }) });
  await f.mount(); const handler = f.button('Link WorkOS').listeners.click;
  const pending = handler(); f.root.isConnected = false; release({ url: 'https://workos.test/authorize' }); await pending;
  assert.deepEqual(f.navigations, []); await handler(); assert.equal(f.calls.length, 2);
});
test('superseded mount on same node ignores old account response', async () => {
  const f = fixture(); let release;
  f.window.atlasso.api.get = () => new Promise(resolve => { release = resolve; });
  const old = f.mount();
  f.window.atlasso.api.get = async () => direct(undefined, { canLink: false, authProvider: 'home_assistant_ingress' });
  await f.mount(); release(direct()); await old;
  assert.equal(f.signOut.hidden, true); assert.equal(f.buttons().length, 0); assert.match(f.root.textContent, /Home Assistant manages/);
});
test('initial ingress state hides sign-out even if account read fails', async () => {
  const f = fixture({ prefix: '/api/hassio_ingress/fixture', response: Object.assign(new Error('offline'), { status: 503 }) });
  await f.mount(); assert.equal(f.signOut.hidden, true); assert.match(f.root.textContent, /Home Assistant manages/); assert.equal(f.buttons().length, 0);
});
test('direct read auth failure offers explicit sign-in, never reflected server error', async () => {
  const f = fixture({ response: Object.assign(new Error('<secret>'), { status: 401 }) });
  await f.mount(); assert.match(f.root.textContent, /recent direct sign-in/); assert.doesNotMatch(f.root.textContent, /secret/);
  assert.deepEqual(f.navigations, []); await f.button('Sign in again').click(); assert.deepEqual(f.navigations, ['/auth/login?returnTo=/settings.html']);
});
test('provider labels never read inherited object properties', async () => {
  const f = fixture({ response: direct([{ id: 'one', provider: 'constructor' }, null]) }); await f.mount();
  assert.doesNotMatch(f.root.textContent, /function|native code/); assert.match(f.root.textContent, /Other sign-in provider/);
});
test('settings hidden sign-out row overrides its flex display rule', () => {
  assert.ok(/\.settings-row\[hidden\]\s*\{\s*display:\s*none/.test(source('settings.html')));
});
test('actual API wrapper surfaces account 401 without automatic navigation', async () => {
  const f = fixture(); const sent = [];
  const ctx = vm.createContext({ window: { ...f.window, location: { href: '', pathname: '/settings.html' } }, URL, console,
    localStorage: { getItem() {} }, navigator: {}, document: { documentElement: { setAttribute() {} }, addEventListener() {} },
    fetch: async (url, options) => { sent.push([url, options]); return { status: 401, ok: false, json: async () => ({ error: 'A recent direct sign-in is required' }) }; } });
  vm.runInContext(source('app.js'), ctx);
  await assert.rejects(ctx.window.atlasso.api.post('/api/account/link', { provider: 'workos' }, { redirectOnUnauthorized: false }), error => error.status === 401);
  assert.equal(ctx.window.location.href, ''); assert.equal(sent[0][0], '/api/account/link');
});
test('successful navigation keeps mutation consumed until page exit', async () => {
  const f = fixture({ response: direct([], { providers: ['workos'] }), post: async () => ({ url: 'https://workos.test/authorize' }) });
  await f.mount(); const handler = f.button('Link WorkOS').listeners.click;
  await handler(); await handler(); assert.equal(f.calls.length, 2); assert.equal(f.navigations.length, 1);
});
test('malformed and duplicate identity rows cannot enable removal of the last real sign-in', async () => {
  for (const identities of [[{ id: 'one', provider: 'home_assistant' }, null], [{ id: 'one', provider: 'home_assistant' }, { id: 'one', provider: 'home_assistant' }]]) {
    const f = fixture({ response: direct(identities) }); await f.mount();
    const unlink = f.button('Unlink Home Assistant'); assert.equal(unlink.disabled, true);
    await unlink.listeners.click(); assert.equal(f.calls.length, 1);
  }
});
test('hosted 404 hides identity feature and preserves sign-out baseline', async () => {
  const f = fixture({ response: Object.assign(new Error('unavailable'), { status: 404 }) });
  await f.mount(); assert.equal(f.root.hidden, true); assert.equal(f.signOut.hidden, false);
  assert.equal(f.calls[0][1], '/api/account/identities'); assert.equal(f.buttons().length, 0);
});
