'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('HTML bootstrap precedes assets and scopes relative paths without rewriting inline code', () => {
  const { renderPageHtml } = require('../html-pages');
  const source = '<!doctype html><html><head><link rel="manifest" href="manifest.json"><link rel="stylesheet" href="style.css"></head><body><script>const sample="/api/items";</script></body></html>';
  const prefix = '/api/hassio_ingress/SYNTHETIC_TOKEN';
  const html = renderPageHtml(source, prefix);
  assert.ok(html.indexOf('window.ATLASSO_BASE_PATH') < html.indexOf('href="style.css"'));
  assert.match(html, /<base href="\/api\/hassio_ingress\/SYNTHETIC_TOKEN\/">/);
  assert.match(html, /src="\/api\/hassio_ingress\/SYNTHETIC_TOKEN\/app-url.js"/);
  assert.ok(html.includes('const sample="/api/items";'), 'renderer does not rewrite application JS');
  assert.ok(!html.includes('rel="manifest"'));
  const direct = renderPageHtml(source, '');
  assert.match(direct, /<base href="\/">/); assert.ok(direct.includes('rel="manifest"'));
  for (const invalid of ['//evil.test', '/untrusted', prefix + '/..', prefix + '?x=1', prefix + '"<script>']) assert.throws(() => renderPageHtml(source, invalid), /Invalid HTML base/);
});

test('known HTML delivery covers every actual public page and never reads arbitrary paths', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const { knownPageName, createPageMiddleware } = require('../html-pages');
  const publicDir = path.join(__dirname, '..', 'public');
  const pages = fs.readdirSync(publicDir).filter(name => name.endsWith('.html'));
  for (const page of pages) assert.equal(knownPageName('/' + page), page);
  assert.equal(knownPageName('/'), 'index.html'); assert.equal(knownPageName('/%69ndex.html'), 'index.html');
  const reads = []; const middleware = createPageMiddleware({ publicDir, readFile: filename => { reads.push(filename); return fs.readFileSync(filename, 'utf8'); }, contextFor: () => ({ basePath: '/api/hassio_ingress/TOKEN' }) });
  for (const page of pages) {
    const res = { type() { return this; }, setHeader() {}, send(value) { this.body = value; } };
    middleware({ method: 'GET', path: '/' + page }, res, () => assert.fail('known page fell through'));
    assert.ok(res.body.includes('window.ATLASSO_BASE_PATH="/api/hassio_ingress/TOKEN"'));
  }
  const before = reads.length;
  for (const pathname of ['/../.env', '/unknown.html', '/favicon.ico', '/api/items', '/%ZZ']) {
    let next = false; middleware({ method: 'GET', path: pathname }, {}, () => { next = true; }); assert.ok(next);
  }
  assert.equal(reads.length, before);
});
