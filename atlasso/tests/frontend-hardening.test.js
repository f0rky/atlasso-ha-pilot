'use strict';
// Owning hermetic regressions: executes production functions, never starts the app.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', 'public');
const source = file => fs.readFileSync(path.join(root, file), 'utf8');
function fn(file, name) {
  const text = source(file);
  const start = text.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.notEqual(start, -1, name);
  // Production functions are indented four/six spaces; next same-level close is their end.
  const indent = text.slice(text.lastIndexOf('\n', start) + 1, start);
  const end = text.indexOf(`\n${indent}}`, start);
  assert.notEqual(end, -1, name + ' end');
  return text.slice(start, end + indent.length + 2);
}
function env(extra = {}) {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', value: '', style: {}, disabled: false, classList: { toggle() {}, add() {}, remove() {} }, listeners: {}, addEventListener(type, cb) { this.listeners[type] = cb; }, replaceChildren() { this.innerHTML = ''; } });
    return nodes.get(id);
  };
  const ctx = vm.createContext({ URL, AbortController, console, navigator: {}, localStorage: { getItem() {} }, document: { documentElement: { setAttribute() {} }, addEventListener() {}, querySelectorAll() { return []; }, getElementById: get }, window: { location: { origin: 'https://inventory.test', href: 'https://inventory.test/' } }, ...extra });
  vm.runInContext('(function () {\n' + source('app.js') + '\n})();', ctx);
  ctx.atlasso = ctx.window.atlasso;
  return { ctx, get, run: text => vm.runInContext(text, ctx) };
}

test('actual items renderer rejects hostile image URLs and encodes names and links', () => {
  for (const image_url of ['x" onerror="alert(1)', 'javascript:alert(1)', 'data:image/svg+xml,<svg onload=alert(1)>', '//evil.test/x', 'https://evil.test/x']) {
    const e = env({ allItems: [{ id: 'a" onclick="bad', type: 'asset', name: '\" onerror=\"bad', image_url }], searchQuery: '', activeFilter: '', itemTypeIcon: () => '<svg></svg>' });
    e.run(fn('items.html', 'escapeHtml') + '\n' + fn('items.html', 'renderItems'));
    e.run('renderItems()');
    const html = e.get('items-list').innerHTML;
    assert.doesNotMatch(html, /src="(?:javascript:|data:|https:\/\/evil|\/\/evil|x")/);
    assert.doesNotMatch(html, /id=a" onclick=/);
    assert.match(html, /&quot; onerror=&quot;bad/);
  }
});

test('all inventory/provider image attribute sinks use the shared origin gate', () => {
  for (const file of ['index.html', 'item.html', 'items.html', 'location.html', 'locations.html', 'settings.html', 'scan.html']) {
    for (const match of source(file).matchAll(/src="\$\{([^}]+)\}"/g)) {
      assert.match(match[1], /^atlasso\.imageSrc\(/, `${file}: ${match[0]}`);
    }
  }
});

test('image gate admits reviewed local/provider origins, never credentials or lookalikes', () => {
  const e = env();
  for (const url of ['/photos/test.jpg', 'https://images.openfoodfacts.org/test.jpg']) assert.ok(e.ctx.atlasso.safeImageUrl(url));
  for (const url of ['https://images.openfoodfacts.org.evil.test/x', 'https://images.openfoodfacts.org@evil.test/x', 'https://user:pass@inventory.test/x', 'blob:https://inventory.test/x', 'https://inventory.test:444/x', '/x\\\\evil', '/x\\nfoo']) assert.equal(e.ctx.atlasso.safeImageUrl(url), '', url);
});

test('WorkOS-hosted profile images are admitted without opening other remote origins', () => {
  const e = env();
  const picture = 'https://workoscdn.com/images/v1/synthetic-profile.png?size=64&variant=avatar';
  assert.equal(e.ctx.atlasso.safeImageUrl(picture), picture);
  assert.equal(e.ctx.atlasso.imageSrc(picture), picture.replace('&', '&amp;'));
  for (const bad of ['http://workoscdn.com/avatar.png', 'https://workoscdn.com.evil.test/avatar.png', 'https://evil.workoscdn.com/avatar.png', 'https://workoscdn.com:444/avatar.png', 'https://workoscdn.com@evil.test/avatar.png', 'https://user:pass@workoscdn.com/avatar.png', 'https://workoscdn.com/x" onerror="bad']) {
    assert.equal(e.ctx.atlasso.safeImageUrl(bad), '', bad);
  }
});

test('actual dashboard renders a WorkOS profile image with safe attribute escaping', async () => {
  const picture = 'https://workoscdn.com/images/v1/synthetic-profile.png';
  const e = env({ api: { get: async path => {
    if (path === '/api/me') return { user: { display_name: 'Fixture "profile"', profile_pic_url: picture } };
    if (path === '/api/dashboard') return { stats: { items: 0, locations: 0, restock: 0, pending: 0 }, recent_activity: [] };
    if (path === '/api/shopping') return [];
    throw new Error('Unexpected fixture request');
  } } });
  e.run(fn('index.html', 'escapeHtml') + '\n' + fn('index.html', 'loadDashboard'));
  await e.run('loadDashboard()');
  assert.match(e.get('user-avatar').innerHTML, /src="https:\/\/workoscdn\.com\/images\/v1\/synthetic-profile\.png"/);
  assert.match(e.get('user-avatar').innerHTML, /alt="Fixture &quot;profile&quot;"/);
  assert.doesNotMatch(e.get('main-content').innerHTML, /Dashboard failed to load/);
});

test('mode and location changes revoke an already-rendered confirmation callback', async () => {
  for (const change of ['setMode("check-out")', 'document.getElementById("location-sel").value = "B"; invalidateScannerResult()']) {
    const writes = [];
    const e = env({ scanMode: 'check-in', locationId: 'A', batchMode: false, lookupGeneration: 4, lookupController: null, scannerGeneration: { invalidate() {} }, scanning: false, api: { post: async (...args) => writes.push(args) }, toast() {}, rescan() {} });
    e.get('location-sel').value = 'A';
    for (const name of ['escapeHtml', 'setMode', 'showLocalItem']) e.run(fn('scan.html', name));
    if (source('scan.html').includes('function invalidateScannerResult(')) e.run(fn('scan.html', 'invalidateScannerResult'));
    e.run('showLocalItem({id:"item",name:"Item",type:"asset"}, "code")');
    const obsolete = e.get('confirm-action').listeners.click;
    e.run(change);
    await obsolete();
    assert.equal(writes.length, 0, change);
    assert.equal(e.ctx.lookupGeneration, 5);
    assert.equal(e.get('result-area').innerHTML, '');
  }
});

test('lookup transport failure exposes retry, never the confirmed-no-match path', async () => {
  let calls = 0; let unknown = 0;
  const e = env({ lookupGeneration: 0, lookupController: null, scannerResultState: '', api: { get: async () => { if (++calls === 1) throw new Error('offline'); return { matched: false }; } }, showUnknownBarcode() { unknown++; }, showLocalItem() {} });
  for (const name of ['escapeHtml', 'renderContextSheet', 'handleBarcode']) e.run(fn('scan.html', name));
  await e.run('handleBarcode("code", "manual")');
  assert.equal(unknown, 0);
  assert.equal(e.ctx.scannerResultState, 'lookup-error');
  assert.match(e.get('scan-result-sheet').innerHTML, /retry-lookup/);
  await e.get('retry-lookup').listeners.click();
  assert.equal(calls, 2); assert.equal(unknown, 1);
});

function saveFixture(responses) {
  const DraftState = require('../public/draft-state.js');
  const draft = { ...DraftState.createDraftState(), confirmed: true, photos: [{ id: 'p1', stageId: 's1', status: 'uploaded', file: { synthetic: true }, localUrl: 'blob:local-1' }, { id: 'p2', stageId: 's2', status: 'uploaded', file: { synthetic: true }, localUrl: 'blob:local-2' }] };
  const calls = []; const actions = [];
  const e = env({ DraftState, draft, savedItem: null, creationRequest: null, crypto: require('node:crypto').webcrypto, saveInProgress: false, attachedStageIds: new Set(), location: { href: '' }, dispatch(action) { actions.push(action); e.ctx.draft = DraftState.reducer(e.ctx.draft, action); } });
  e.ctx.atlasso.api.post = async (url, body) => { calls.push({ url, body }); return url === '/api/items' ? { id: 'saved-item' } : responses.shift(); };
  e.ctx.atlasso.toast = () => {};
  e.get('item-name').value = 'Name'; e.get('item-type').value = 'asset';
  e.run(fn('enrich.html', 'finalSave'));
  return { ...e, calls, actions, save: () => e.run('finalSave({preventDefault(){},stopImmediatePropagation(){}})') };
}

test('partial HTTP200 attachment never finalizes and retry stays on the saved item', async () => {
  const e = saveFixture([{ attached: 1, attached_ids: ['s1'], rejected_ids: ['s2'] }, { attached: 1, attached_ids: ['s2-new'], rejected_ids: [] }]);
  await e.save();
  assert.equal(e.ctx.location.href, '');
  assert.equal(e.actions.filter(a => a.type === 'finalize').length, 0);
  assert.equal(e.get('save-btn').disabled, false);
  assert.equal(e.ctx.draft.photos[1].localUrl, 'blob:local-2');
  assert.equal(e.ctx.draft.photos[1].status, 'failed');
  assert.equal(e.ctx.draft.photos[1].stageId, null);
  let uploadedFile;
  Object.assign(e.ctx, { uploads: new Map(), PHOTO_UPLOAD_TIMEOUT_MS: 30000, setTimeout: () => 1, clearTimeout() {}, renderDraft() {}, queuePhotoResolution() {}, FormData: class { append(name, file) { uploadedFile = file; } }, fetch: async () => ({ ok: true, json: async () => ({ stage_id: 's2-new' }) }) });
  e.run(fn('enrich.html', 'uploadPhoto'));
  await e.run('uploadPhoto("p2")');
  assert.ok(uploadedFile.synthetic);
  assert.equal(e.ctx.draft.photos[1].localUrl, 'blob:local-2');
  e.ctx.draft.confirmed = true;
  await e.save();
  assert.equal(e.calls.filter(c => c.url === '/api/items').length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(e.calls.at(-1))), { url: '/api/items/saved-item/attach-staged', body: { stage_ids: ['s2-new'] } });
  assert.equal(e.ctx.location.href, '/item.html?id=saved-item');
});

test('activation deletes only obsolete owned scanner caches', async () => {
  const listeners = {}; const deleted = [];
  const ctx = vm.createContext({ self: { addEventListener(name, cb) { listeners[name] = cb; }, clients: { claim() {} } }, caches: { keys: async () => ['atlasso-yolo-v0', 'atlasso-yolo-v1', 'another-app', 'atlasso-not-yolo'], delete: async name => deleted.push(name) } });
  vm.runInContext(source('sw.js'), ctx);
  let work; listeners.activate({ waitUntil(promise) { work = promise; } }); await work;
  assert.deepEqual(deleted, ['atlasso-yolo-v0']);
});

test('actual item and location detail renderers keep hostile attributes inert', async () => {
  const hostile = '\" onerror=\"ATTACK';
  for (const file of ['item.html', 'location.html']) {
    const e = env({ item: { id: hostile, name: hostile, type: 'asset', image_url: hostile, photos: [{ filename: hostile }], stock: [{ location_id: hostile, location_name: hostile, space_name: hostile, quantity: 1 }], atlasso_id: hostile }, loc: { id: hostile, name: hostile, space_name: hostile, icon_url: hostile, atlasso_id: hostile, space_latitude: hostile, space_longitude: '0' }, stockItems: [{ item_id: hostile, item_name: hostile, item_image_url: hostile, quantity: 1 }], api: { get: async () => [] }, row: () => '', relativeTime: () => '', itemTypeIcon: () => '<svg></svg>', initPrintButtons() {} });
    e.run(fn(file, 'escapeHtml') + '\n' + fn(file, 'render')); e.run('render()');
    const html = e.get('main-content').innerHTML;
    assert.doesNotMatch(html, /(?:src|href|download|data-loc-id)="[^>]*?" onerror="ATTACK/, file);
    assert.match(html, /&quot; onerror=&quot;ATTACK/);
    await Promise.resolve();
  }
});

test('unknown-item link callback cannot submit obsolete stock mode after linking waits', async () => {
  let release; let stockWrites = 0;
  const e = env({ scanMode: 'check-in', lookupGeneration: 1, api: { get: async () => [], put: () => new Promise(resolve => { release = resolve; }), post: async () => { stockWrites++; } }, toast() {}, rescan() {} });
  e.get('location-sel').value = 'A';
  e.run(fn('scan.html', 'escapeHtml') + '\n' + fn('scan.html', 'showUnknownBarcode'));
  e.run('showUnknownBarcode("123")'); e.get('link-item-sel').value = 'item';
  const pending = e.get('link-and-action-btn').listeners.click();
  e.ctx.scanMode = 'check-out'; e.ctx.lookupGeneration++;
  release(); await pending;
  assert.equal(stockWrites, 0);
});

test('page exit preserves stages needed to recover an already-saved item', () => {
  const requests = [];
  const e = env({ savedItem: { id: 'saved' }, draft: { finalized: false, photos: [{ stageId: 's1', status: 'uploaded' }] }, DraftState: require('../public/draft-state.js'), photoResolutionController: null, photoResolutionTimeout: null, uploads: new Map(), fetch: url => { requests.push(url); return Promise.resolve(); } });
  let cleanup; e.ctx.window.addEventListener = (name, cb) => { cleanup = cb; };
  const text = source('enrich.html'); const start = text.lastIndexOf("window.addEventListener('pagehide',"); const end = text.indexOf("document.getElementById('photo-input').addEventListener", start);
  e.run(text.slice(start, end)); cleanup();
  assert.deepEqual(requests, []);
});

test('creation retry reuses a stable idempotency key and frozen payload after response loss', async () => {
  const e = saveFixture([]); e.ctx.draft.photos = [];
  let attempts = 0; const requests = [];
  e.ctx.atlasso.api.post = async (...args) => { requests.push(args); if (++attempts === 1) throw new Error('response lost'); return { id: 'saved' }; };
  await e.save(); e.get('item-name').value = 'Edited during recovery'; await e.save();
  assert.equal(requests.length, 2);
  assert.ok(requests[0][2]?.headers?.['Idempotency-Key']);
  assert.equal(requests[0][2].headers['Idempotency-Key'], requests[1][2].headers['Idempotency-Key']);
  assert.equal(requests[0][1].name, requests[1][1].name);
  let sent;
  const transport = env({ fetch: async (url, opts) => { sent = opts; return { ok: true, status: 201, json: async () => ({ id: 'saved' }) }; } });
  await transport.ctx.atlasso.api.post('/api/items', {}, { headers: { 'Idempotency-Key': 'fixture-key' } });
  assert.equal(sent.headers['Idempotency-Key'], 'fixture-key');
});

test('saving locks original item details while attachment recovery remains available', async () => {
  const e = saveFixture([{ attached: 0, attached_ids: [], rejected_ids: ['s1', 's2'] }]);
  const nameControl = e.get('item-name');
  e.ctx.document.querySelectorAll = () => [nameControl];
  await e.save();
  assert.equal(nameControl.disabled, true);
  assert.equal(e.get('save-btn').disabled, false);
});

test('control invalidation preserves camera ownership and offers an explicit rescan when paused', () => {
  let cameraInvalidations = 0;
  const e = env({ lookupGeneration: 0, lookupController: null, scannerResultState: 'result', scanning: false, scannerGeneration: { invalidate() { cameraInvalidations++; } } });
  e.run(fn('scan.html', 'invalidateScannerResult')); e.run('invalidateScannerResult()');
  assert.equal(cameraInvalidations, 0);
  assert.match(e.get('scan-result-sheet').innerHTML, /data-rescan/);
  assert.equal(e.get('scan-result-sheet').style.display, 'block');
});

test('actual draft provenance badge safely renders hostile provider metadata', () => {
  const e = env(); e.run(fn('enrich.html', 'badge'));
  const html = e.run('badge({source: `provider\" onmouseover=\"bad<svg>`, verified: false})');
  assert.match(html, /&quot; onmouseover=&quot;bad&lt;svg&gt;/);
  assert.doesNotMatch(html, /title="[^"]*" onmouseover=/);
});

test('camera error renderer treats device errors as text, not markup', () => {
  const e = env(); e.run(fn('scan.html', 'escapeHtml') + '\n' + fn('scan.html', 'showError'));
  e.run('showError(`<img src=x onerror=ATTACK>`)');
  assert.match(e.get('result-area').innerHTML, /&lt;img/);
  assert.doesNotMatch(e.get('result-area').innerHTML, /<img/);
});

test('HTTP409 rejected-stage receipts enable reupload without losing the local file', async () => {
  const e = saveFixture([]);
  e.ctx.atlasso.api.post = async url => {
    if (url === '/api/items') return { id: 'saved' };
    const error = new Error('expired'); error.status = 409; error.data = { attached: 0, attached_ids: [], rejected_ids: ['s2'] }; throw error;
  };
  await e.save();
  assert.equal(e.ctx.draft.photos[0].stageId, 's1');
  assert.equal(e.ctx.draft.photos[1].stageId, null);
  assert.equal(e.ctx.draft.photos[1].status, 'failed');
  assert.ok(e.ctx.draft.photos[1].file);
  const transport = env({ fetch: async () => ({ ok: false, status: 409, json: async () => ({ error: 'expired', rejected_ids: ['s2'] }) }) });
  await assert.rejects(transport.ctx.atlasso.api.post('/fixture', {}), error => error.status === 409 && error.data.rejected_ids[0] === 's2');
});

test('malformed or incomplete attachment receipts cannot finalize the draft', async () => {
  for (const receipt of [{ attached: 0 }, { attached: 1, attached_ids: ['s1'], rejected_ids: [] }, { attached: 2, attached_ids: ['s1', 's1'], rejected_ids: [] }, { attached: 2, attached_ids: ['s1', 'foreign'], rejected_ids: [] }, { attached: 0, attached_ids: ['s1', 's2'], rejected_ids: [] }]) {
    const e = saveFixture([receipt]); await e.save();
    assert.equal(e.ctx.location.href, ''); assert.equal(e.ctx.draft.finalized, false);
    assert.equal(e.get('save-btn').disabled, false); assert.ok(e.ctx.draft.photos.every(p => p.file && p.localUrl));
  }
});

test('transport failure retains stages and concurrent save clicks never create twice', async () => {
  const e = saveFixture([]); let release; let creates = 0; let attaches = 0;
  e.ctx.atlasso.api.post = async url => {
    if (url === '/api/items') { creates++; return new Promise(resolve => { release = () => resolve({ id: 'saved' }); }); }
    if (++attaches === 1) throw new Error('offline');
    return { attached: 2, attached_ids: ['s1', 's2'], rejected_ids: [] };
  };
  const first = e.save(); await e.save(); assert.equal(creates, 1); release(); await first;
  assert.deepEqual(Array.from(e.ctx.draft.photos, p => p.stageId), ['s1', 's2']);
  await e.save(); assert.equal(creates, 1); assert.equal(attaches, 2); assert.equal(e.ctx.location.href, '/item.html?id=saved');
});

test('current stock confirmation dispatches once with the rendered mode and location', async () => {
  const writes = [];
  const e = env({ scanMode: 'check-in', lookupGeneration: 3, batchMode: false, api: { post: async (...args) => writes.push(args) }, toast() {}, rescan() {} });
  e.get('location-sel').value = 'A';
  e.run(fn('scan.html', 'escapeHtml') + '\n' + fn('scan.html', 'showLocalItem'));
  e.run('showLocalItem({id:"item",name:"Name",type:"asset"},"code")');
  const confirm = e.get('confirm-action').listeners.click;
  await Promise.all([confirm(), confirm()]);
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['/api/stock/check-in', { item_id: 'item', location_id: 'A', quantity: 1 }]]);
});

test('all inline scripts parse without evaluating app startup', () => {
  for (const file of fs.readdirSync(root).filter(f => f.endsWith('.html'))) {
    for (const match of source(file).matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) new vm.Script(match[1], { filename: file });
  }
});

test('fixed-route hyperlink components encode identifiers and map coordinates', () => {
  for (const file of fs.readdirSync(root).filter(f => f.endsWith('.html'))) {
    for (const match of source(file).matchAll(/href="[^"\n]*?\$\{((?:item|loc|p|data|group)\.[^}]+)\}/g)) assert.fail(`${file}: unencoded hyperlink ${match[1]}`);
  }
});

test('a late draft change cannot be finalized by an older attachment response', async () => {
  const e = saveFixture([]); let release;
  e.ctx.atlasso.api.post = async url => url === '/api/items' ? { id: 'saved' } : new Promise(resolve => { release = () => resolve({ attached: 2, attached_ids: ['s1', 's2'], rejected_ids: [] }); });
  const pending = e.save(); await new Promise(setImmediate);
  e.ctx.draft = e.ctx.DraftState.reducer(e.ctx.draft, { type: 'unconfirm' }); release(); await pending;
  assert.equal(e.ctx.location.href, ''); assert.equal(e.ctx.draft.finalized, false);
  assert.equal(e.get('save-btn').disabled, false);
});

test('definitive pre-creation validation failure unlocks details for correction', async () => {
  const e = saveFixture([]); const control = e.get('item-name');
  e.ctx.document.querySelectorAll = () => [control];
  e.ctx.atlasso.api.post = async () => { const error = new Error('invalid quantity'); error.status = 400; throw error; };
  await e.save();
  assert.equal(control.disabled, false); assert.equal(e.ctx.creationRequest, null);
  assert.ok(e.ctx.draft.photos[0].file);
});

test('a later admission refusal cannot discard an earlier uncertain creation identity', async () => {
  const e = saveFixture([]); let calls = 0;
  e.ctx.atlasso.api.post = async () => { const error = new Error('unavailable'); if (++calls > 1) error.status = 403; throw error; };
  await e.save(); const key = e.ctx.creationRequest.key; await e.save();
  assert.equal(e.ctx.creationRequest?.key, key);
});

test('deferred stock completions cannot clear newer results or restart newer lookups', async () => {
  for (const flow of ['known', 'batch', 'linked', 'pending']) {
    for (const fails of [false, true]) {
      let release; let reject; let posts = 0; let rescans = 0;
      const e = env({ scanMode: 'check-in', lookupGeneration: 1, batchMode: flow === 'batch', batchLog: [], renderBatchList() {}, api: { get: async () => [], put: async () => {}, post: () => { posts++; return new Promise((yes, no) => { release = yes; reject = no; }); } }, toast() {}, rescan() { rescans++; } });
      e.get('location-sel').value = 'A';
      e.run(fn('scan.html', 'escapeHtml') + '\n' + fn('scan.html', flow === 'known' || flow === 'batch' ? 'showLocalItem' : 'showUnknownBarcode'));
      let pending;
      if (flow === 'known' || flow === 'batch') {
        e.run('showLocalItem({id:"item",name:"Name",type:"asset"},"code")');
        if (flow === 'known') pending = e.get('confirm-action').listeners.click();
      } else {
        e.run('showUnknownBarcode("code")'); e.get('link-item-sel').value = 'item';
        pending = e.get(flow === 'linked' ? 'link-and-action-btn' : 'save-later-btn').listeners.click();
      }
      await new Promise(setImmediate); assert.equal(posts, 1);
      e.ctx.lookupGeneration++; e.ctx.scanMode = 'check-out'; e.get('location-sel').value = 'B';
      e.get('result-area').innerHTML = 'newer result'; e.get('scan-result-sheet').innerHTML = 'newer context';
      if (fails) reject(new Error('old failure')); else release({});
      if (pending) await pending; await new Promise(setImmediate);
      assert.equal(posts, 1, flow + ': no replay');
      if (flow === 'batch') assert.equal(e.ctx.batchLog.length, fails ? 0 : 1, 'admitted success remains recorded');
      assert.equal(rescans, 0, flow + ': no obsolete rescan');
      assert.equal(e.get('result-area').innerHTML, 'newer result', flow);
      assert.equal(e.get('scan-result-sheet').innerHTML, 'newer context', flow);
    }
  }
});

test('accepted decode awaiting camera stop loses ownership on controls, rescan or newer entry', async () => {
  for (const continuation of ['resolve', 'reject']) {
    for (const supersede of ['controls', 'lookup', 'explicit']) {
      let release; let reject; const lookups = [];
      const e = env({ scanning: true, lookupGeneration: 1, lookupController: null, scannerResultState: 'scanning', acceptedBarcodeAt: new Map(), scannerGeneration: { token: 0, invalidate() { this.token++; } }, barcodeGate: { read: value => value }, setScannerBadge() {}, stopYoloScanner() {}, stopNativeScanner() {}, stopQuaggaScanner() {}, scanner: { stop: () => new Promise((yes, no) => { release = yes; reject = no; }) }, handleBarcode: async value => { lookups.push(value); } });
      for (const name of ['acceptDecoderRead', 'onScanSuccess', 'invalidateScannerResult']) e.run(fn('scan.html', name));
      const old = e.run('acceptDecoderRead("old", "ean", "fixture")');
      await new Promise(setImmediate);
      if (supersede === 'controls') e.run('invalidateScannerResult()');
      if (supersede === 'lookup') { e.ctx.lookupGeneration++; e.ctx.scanning = true; e.ctx.scannerGeneration.invalidate(); }
      if (supersede === 'explicit') {
        e.ctx.scanner = null;
        await e.run('onScanSuccess("new", "manual", {explicit:true})');
      }
      e.get('scan-result-sheet').innerHTML = 'new context or Scan again';
      if (continuation === 'resolve') release(); else reject(new Error('old stop failed'));
      await old;
      assert.deepEqual(lookups, supersede === 'explicit' ? ['new'] : [], supersede + '/' + continuation);
      assert.equal(e.get('scan-result-sheet').innerHTML, 'new context or Scan again');
    }
  }
});

test('owned accepted decode proceeds once when deferred camera stop completes', async () => {
  let release; const lookups = [];
  const e = env({ scanning: true, lookupGeneration: 1, acceptedBarcodeAt: new Map(), scannerGeneration: { token: 0, invalidate() { this.token++; } }, barcodeGate: { read: value => value }, stopYoloScanner() {}, stopNativeScanner() {}, stopQuaggaScanner() {}, scanner: { stop: () => new Promise(resolve => { release = resolve; }) }, handleBarcode: async value => lookups.push(value) });
  e.run(fn('scan.html', 'acceptDecoderRead') + '\n' + fn('scan.html', 'onScanSuccess'));
  const pending = e.run('acceptDecoderRead("owned", "ean", "fixture")');
  assert.deepEqual(lookups, []); release(); await pending; assert.deepEqual(lookups, ['owned']);
});

for (const [file, name, target] of [
  ['item.html', 'load', 'main-content'], ['location.html', 'load', 'main-content'],
  ['items.html', 'loadItems', 'items-list'], ['locations.html', 'load', 'locations-list'],
  ['shopping.html', 'loadList', 'shopping-list'], ['settings.html', 'load', 'main-content'],
  ['settings.html', 'openMembersModal', 'members-modal-body'],
]) {
  test(`${file} actual ${name} renders reflected API errors as inert text`, async () => {
    const hostile = 'invalid UUID: <img src=x onerror=alert(1)> " &';
    let gets = 0;
    const e = env({ itemId: hostile, locId: hostile, membersSpaceId: null, openModal() {}, api: { get: async () => { gets++; throw new Error(hostile); } } });
    e.run(fn(file, 'escapeHtml') + '\n' + fn(file, name));
    await e.run(name === 'openMembersModal' ? `${name}({id:'space',name:'Space'})` : `${name}()`);
    assert.ok(gets > 0, 'actual load API path reached');
    const html = e.get(target).innerHTML;
    assert.doesNotMatch(html, /<img|onerror=alert\(1\)>/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /&quot; &amp;/);
  });
}

function photoReadFixture() {
  const images = []; const requests = []; const lookups = []; const revoked = [];
  const e = env({ lookupGeneration: 1, lookupController: null, scannerResultState: 'scanning', scanning: false,
    scanMode: 'check-in', locationId: 'A', acceptedBarcodeAt: new Map(), scannerGeneration: { token: 0, invalidate() { this.token++; } },
    scanner: null, stopYoloScanner() {}, stopNativeScanner() {}, stopQuaggaScanner() {},
    hideScanConfirm() {}, activeCameraId: 'fixture', launchCamera: async () => {},
    handleBarcode: async value => { lookups.push(value); },
    Image: class { constructor() { this.width = this.height = 1; images.push(this); } set src(value) { this.url = value; } },
    api: { post: (...args) => new Promise((resolve, reject) => requests.push({ args, resolve, reject })) },
  });
  e.ctx.URL = { createObjectURL: () => `blob:fixture-${images.length}`, revokeObjectURL: url => revoked.push(url) };
  e.ctx.document.createElement = () => ({ getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/jpeg;base64,fixture' });
  for (const name of ['escapeHtml', 'setMode', 'invalidateScannerResult', 'rescan', 'handleExplicitBarcode', 'onScanSuccess']) e.run(fn('scan.html', name));
  const text = source('scan.html');
  const locationStart = text.indexOf("document.getElementById('location-sel').addEventListener('change',");
  e.run(text.slice(locationStart, text.indexOf('\n    });', locationStart) + '\n    });'.length));
  const start = text.indexOf("document.getElementById('ai-photo-input').addEventListener('change', async (e) => {");
  const end = text.indexOf('\n    });', start) + '\n    });'.length;
  assert.ok(start >= 0 && end > start);
  e.run(text.slice(start, end));
  return { ...e, images, requests, lookups, revoked,
    select: () => e.get('ai-photo-input').listeners.change({ target: { files: [{ type: 'image/jpeg' }], value: '' } }),
  };
}

test('photo listener provider completion cannot overwrite controls that superseded it', async () => {
  const e = photoReadFixture(); const pending = e.select(); pending.catch(() => {});
  e.images[0].onload(); await new Promise(setImmediate);
  assert.equal(e.requests.length, 1);
  e.run('invalidateScannerResult()'); e.get('result-area').innerHTML = 'newer result';
  e.requests[0].resolve({}); await pending;
  assert.equal(e.get('result-area').innerHTML, 'newer result');
});

for (const phase of ['image', 'provider']) {
  for (const outcome of ['barcode', 'no-match', 'failure', 'not-configured']) {
    for (const supersede of ['mode', 'location', 'rescan', 'entry', 'selection']) {
      test(`photo listener ${phase}/${outcome} loses ownership to ${supersede}`, async () => {
        const e = photoReadFixture(); const pending = e.select(); pending.catch(() => {});
        if (phase === 'provider') { e.images[0].onload(); await new Promise(setImmediate); assert.equal(e.requests.length, 1); }
        let newer;
        if (supersede === 'mode') e.run('setMode("check-out")');
        if (supersede === 'location') { e.get('location-sel').value = 'B'; e.get('location-sel').listeners.change({ target: e.get('location-sel') }); }
        if (supersede === 'rescan') e.run('rescan()');
        if (supersede === 'entry') await e.run('handleExplicitBarcode("new-code", "manual")');
        if (supersede === 'selection') newer = e.select();
        e.get('result-area').innerHTML = 'newer result'; e.get('scan-result-sheet').innerHTML = 'newer context';
        const expectedLookups = supersede === 'entry' ? ['new-code'] : [];
        if (phase === 'image') {
          if (outcome === 'failure' || outcome === 'not-configured') e.images[0].onerror(new Error('old image failure'));
          else e.images[0].onload();
          // Drain any incorrectly admitted request so the assertion fails, not hangs.
          await new Promise(setImmediate);
          for (const request of e.requests) request.resolve(outcome === 'barcode' ? { barcode: 'old-code' } : {});
        } else if (outcome === 'failure' || outcome === 'not-configured') {
          e.requests[0].reject(new Error(outcome === 'failure' ? 'old provider failure' : '503 not configured'));
        } else e.requests[0].resolve(outcome === 'barcode' ? { barcode: 'old-code' } : {});
        await pending;
        assert.equal(e.get('result-area').innerHTML, 'newer result');
        assert.equal(e.get('scan-result-sheet').innerHTML, 'newer context');
        assert.deepEqual(e.lookups, expectedLookups);
        assert.equal(e.requests.length, phase === 'image' ? 0 : 1, 'obsolete image preparation must not admit provider work');
        assert.equal(e.revoked.filter(url => url === 'blob:fixture-1').length, 1, 'image URL released once');
        if (newer) {
          e.images[1].onload(); await new Promise(setImmediate);
          e.requests.at(-1).resolve({ barcode: 'new-photo' }); await newer;
          assert.deepEqual(e.lookups, ['new-photo'], 'new selection remains usable');
        }
      });
    }
  }
}

for (const outcome of ['barcode', 'no-match', 'failure', 'image-failure']) {
  test(`owned photo listener completes ${outcome}`, async () => {
    const e = photoReadFixture(); const pending = e.select(); pending.catch(() => {});
    if (outcome === 'image-failure') e.images[0].onerror(new Error('bad image'));
    else {
      e.images[0].onload(); await new Promise(setImmediate);
      assert.equal(e.requests.length, 1);
      if (outcome === 'failure') e.requests[0].reject(new Error('<img src=x onerror=bad>'));
      else e.requests[0].resolve(outcome === 'barcode' ? { barcode: 'owned-code' } : {});
    }
    await pending;
    assert.equal(e.revoked.length, 1);
    if (outcome === 'barcode') assert.deepEqual(e.lookups, ['owned-code']);
    if (outcome === 'no-match') assert.match(e.get('result-area').innerHTML, /No barcode found/);
    if (outcome === 'failure') { assert.match(e.get('result-area').innerHTML, /&lt;img/); assert.doesNotMatch(e.get('result-area').innerHTML, /<img/); }
    if (outcome === 'image-failure') { assert.equal(e.requests.length, 0); assert.match(e.get('result-area').innerHTML, /Could not read photo/); }
  });
}

test('every production HTML escaper protects double and single quoted attributes', () => {
  for (const file of fs.readdirSync(root).filter(f => f.endsWith('.html') && source(f).includes('function escapeHtml('))) {
    const e = env(); e.run(fn(file, 'escapeHtml'));
    assert.equal(e.run(`escapeHtml('"\\\'<> &')`), '&quot;&#39;&lt;&gt; &amp;', file);
  }
});
