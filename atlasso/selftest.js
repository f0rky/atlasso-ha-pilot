'use strict';

// Hermetic contract checks for `node server.js --selftest`.
// This module intentionally imports only pure application helpers and uses mocks.

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');

const PROJECT_ROOT = __dirname;

function forbidExternalIO() {
  const forbidden = (operation) => () => {
    throw new Error(`selftest blocked external I/O: ${operation}`);
  };

  http.get = forbidden('http.get');
  http.request = forbidden('http.request');
  https.get = forbidden('https.get');
  https.request = forbidden('https.request');
  net.connect = forbidden('net.connect');
  net.createConnection = forbidden('net.createConnection');
  tls.connect = forbidden('tls.connect');
  global.fetch = forbidden('fetch');
}

function useSyntheticConfiguration() {
  for (const name of [
    'DATABASE_URL', 'DATABASE_SSL', 'OPENAI_API_KEY', 'WORKOS_API_KEY',
    'WORKOS_CLIENT_ID', 'WORKOS_REDIRECT_URI', 'APP_URL', 'SERP_API_KEY',
    'SESSION_SECRET',
    'ATLASSO_EDITION', 'ATLASSO_AUTH_PROVIDERS', 'ATLASSO_AUTH_COOKIE_PREFIX',
    'ATLASSO_HA_DIRECT_ENABLED', 'ATLASSO_HA_DATABASE_MODE', 'HA_URL',
    'HA_INGRESS_PORT', 'HA_ALLOW_HTTP_LOOPBACK',
  ]) {
    delete process.env[name];
  }
  process.env.SESSION_SECRET = 'selftest-session-secret';
}

function assertStartupGuard(serverSource) {
  const selftestIndex = serverSource.indexOf("process.argv.includes('--selftest')");
  const dotenvIndex = serverSource.indexOf("require('dotenv').config()");
  const dbIndex = serverSource.indexOf("require('./db')");
  const startIndex = serverSource.indexOf('start().catch(');

  assert.ok(selftestIndex >= 0, 'server must expose a --selftest path');
  assert.ok(dotenvIndex > selftestIndex, 'selftest must run before dotenv reads .env');
  assert.ok(dbIndex > selftestIndex, 'selftest must run before database module loading');
  assert.ok(startIndex > selftestIndex, 'selftest must run before normal startup');
  assert.match(serverSource, /await db\.bootstrap\(\);/, 'normal startup must bootstrap the database');
  assert.match(serverSource, /const HOST = process\.env\.HOST \|\| '127\.0\.0\.1';/, 'normal startup must default to loopback');
  assert.match(serverSource, /app\.listen\(PORT, HOST/, 'normal startup must bind the configured local host and port');
}

function assertScannerVersioningContract() {
  const scanSource = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'scan.html'), 'utf8');
  const workerSource = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'scanning-worker.js'), 'utf8');
  assert.match(scanSource, /<script src="capture-core\.js"><\/script>/, 'scanner must load the base-relative local capture helpers');
  assert.match(scanSource, /sessionId: frame\.sessionId, frameId: frame\.frameId, pixels: imgData\.data/, 'scanner must version worker frames');
  assert.match(workerSource, /postMessage\(\{ type: 'boxes', sessionId, frameId, width, height, boxes \}\)/, 'worker must echo source-frame metadata');
  assert.match(scanSource, /capture\.acceptResult\(msg\)/, 'scanner must reject stale, orphaned, out-of-order, or dimension-mismatched worker results');
  assert.match(scanSource, /createImageBitmap\(snapshot\)/, 'full-frame decoding must use the retained snapshot');
  assert.match(scanSource, /putImageData\(snapshot, 0, 0\)/, 'crop decoding must use the retained snapshot');
  assert.match(scanSource, /CaptureCore\.sourceBoxToViewport/, 'overlay must use retained source-frame dimensions');
  assert.match(scanSource, /CaptureCore\.viewportPointToSource/, 'hit mapping must invert retained source-frame dimensions');
  assert.match(scanSource, /capture\.inFlightFrameId !== null/, 'main thread must allow only one inference in flight');
  assert.match(scanSource, /new CaptureCore\.DetectionTracker/, 'worker detections must use stable track IDs');
  assert.match(scanSource, /acceptDecoderRead/, 'native and ZXing paths must pass through the acceptance gate');
  assert.match(scanSource, /scanner-result-sheet/, 'accepted scans must use the calm contextual sheet');
  assert.match(scanSource, /lookupController\?\.abort\(\)/, 'rescans and exits must abort stale context requests');
  assert.match(scanSource, /lookupGeneration/, 'context responses must be generation-gated');
  assert.match(scanSource, /\/api\/barcode\/\$\{encodeURIComponent\(barcode\)\}\/context/, 'scanner must request local context before enrichment');
  assert.doesNotMatch(scanSource, /yolo-debug-panel|Debug log/, 'production scanner must not expose debug telemetry');
  assert.match(workerSource, /const CONF_THRESH\s*=\s*0\.52/, 'worker threshold must be calibrated conservatively');
}

function assertBarcodeContextContract() {
  const serverSource = fs.readFileSync(path.join(PROJECT_ROOT, 'server.js'), 'utf8');
  const pluginSource = fs.readFileSync(path.join(PROJECT_ROOT, 'lookup-plugins.js'), 'utf8');
  assert.match(serverSource, /app\.get\('\/api\/barcode\/:barcode\/context'/, 'authenticated local barcode context endpoint must exist');
  assert.match(serverSource, /lookupLocalBarcodeContext\(req\.params\.barcode, \{ db, userId: req\.user\.id \}\)/, 'context endpoint must pass authenticated ownership');
  assert.match(pluginSource, /async function lookupLocalBarcodeContext/, 'local context must be extracted for hermetic testing');
  assert.match(pluginSource, /LIMIT 20/, 'local context must bound all matches');
}

function assertDraftWorkflowContract() {
  const enrichSource = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'enrich.html'), 'utf8');
  const serverSource = fs.readFileSync(path.join(PROJECT_ROOT, 'server.js'), 'utf8');
  assert.match(enrichSource, /<script src="draft-state\.js"><\/script>/, 'review page must load the base-relative pure draft reducer');
  assert.match(enrichSource, /AbortController/, 'uploads must be cancellable');
  assert.match(enrichSource, /photo\.status === 'failed'/, 'failed uploads must remain visible/retryable');
  assert.match(enrichSource, /requestStarted/, 'resolution responses must be generation-gated');
  assert.match(enrichSource, /photoResolutionController\?\.abort\(\)/, 'replacing or removing a photo must abort an old analysis request');
  assert.match(enrichSource, /Always record a new generation/, 'removing the final photo must invalidate a late result');
  assert.match(enrichSource, /#enrich-form input, #enrich-form select, #enrich-form textarea/, 'every saved editable control must invalidate review');
  assert.match(enrichSource, /pagehide/, 'abandoning a draft must clean up known staged photos');
  assert.match(enrichSource, /draft\.confirmed/, 'save must require explicit review confirmation');
  assert.match(serverSource, /app\.delete\('\/api\/enrich\/staged\/:stageId'/, 'unused stages must have a cleanup endpoint');
  assert.match(serverSource, /STAGING_TTL_MS/, 'aborted or abandoned stage uploads must expire server-side');
  assert.match(serverSource, /ownsStagedPhoto\(stageId, userId\)/, 'attaching stages must check ownership');
}

async function assertAtlassoIdContract() {
  const { generateAtlassoId, CHARSET } = require('./atlasso-id');
  const queries = [];
  const db = {
    async query(sql, params) {
      queries.push({ sql, params });
      assert.match(sql, /^SELECT 1 FROM (items|locations) WHERE atlasso_id = \$1 LIMIT 1$/);
      assert.equal(params.length, 1);
      return { rows: [] };
    },
  };

  for (const [type, prefix] of Object.entries({ asset: 'A', location: 'L', plant: 'P' })) {
    const id = await generateAtlassoId(type, db);
    assert.match(id, new RegExp(`^${prefix}[${CHARSET}]{5}$`));
  }
  assert.equal(queries.length, 3, 'each generated ID must be collision-checked');
  await assert.rejects(() => generateAtlassoId('invalid', db), /Unsupported Atlasso ID type/);
}

async function assertSessionCookieContract() {
  const { setSessionCookie, clearSessionCookie, authMiddleware } = require('./auth');
  const headers = {};
  const response = { getHeader(name) { return headers[name]; }, setHeader(name, value) { headers[name] = value; } };

  setSessionCookie(response, 'user-123');
  const issued = headers['Set-Cookie'].at(-1);
  assert.match(issued, /^atlasso_session=[A-Za-z0-9_-]+;/);
  assert.match(issued, /HttpOnly/);
  assert.match(issued, /SameSite=Lax/);
  assert.match(issued, /Secure/);

  clearSessionCookie(response);
  assert.match(headers['Set-Cookie'].at(-1), /^atlasso_session=;/);

  const middleware = authMiddleware({ query: async () => { throw new Error('DB must not be queried without a valid cookie'); } });
  let statusCode;
  let payload;
  await middleware(
    { headers: {}, originalUrl: '/api/items' },
    { status(code) { statusCode = code; return this; }, json(body) { payload = body; } },
    () => { throw new Error('unauthenticated API request must not continue'); }
  );
  assert.equal(statusCode, 401);
  assert.deepEqual(payload, { error: 'Unauthorized' });
}

async function run() {
  forbidExternalIO();
  useSyntheticConfiguration();

  const serverSource = fs.readFileSync(path.join(PROJECT_ROOT, 'server.js'), 'utf8');
  const packageJson = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.equal(packageJson.scripts.selftest, 'node server.js --selftest');
  assertStartupGuard(serverSource);
  assertScannerVersioningContract();
  assertBarcodeContextContract();
  assertDraftWorkflowContract();
  await assertAtlassoIdContract();
  await assertSessionCookieContract();
  await require('./tests/capture-core.test.js').run();
  require('./tests/draft-state.test.js').run();
  await require('./tests/product-cache.test.js').run();
  await require('./tests/barcode-context.test.js').run();
  await require('./tests/barcode-hardening-contract.test.js').run();
  await require('./tests/scanner-flow-contract.test.js').run();
  await require('./tests/resolution-core.test.js').run();
  require('./tests/database-config.test.js').run();
  await require('./tests/dependency-hardening.test.js').run();
  const { execFileSync } = require('child_process');
  const output = execFileSync(process.execPath, ['--test', 'auth-hardening.test.js', 'tests/backend-hardening.test.js', 'tests/frontend-hardening.test.js', 'tests/container-foundation.test.js',
    'tests/ha-auth.test.js', 'tests/ha-config.test.js', 'tests/ha-connection.test.js',
    'tests/ha-html-pages.test.js', 'tests/ha-ingress.test.js', 'tests/ha-provider.test.js',
    'tests/ha-prefix-frontend.test.js', 'tests/identity-store.test.js', 'tests/ha-runtime.test.js', 'tests/ha-schema.test.js',
    'tests/ha-linking.test.js', 'tests/ha-package.test.js', 'tests/ha-account-ui.test.js',
    'tests/ha-stage-package.test.js', 'tests/ha-bootstrap.test.js', 'tests/selftest-output.test.js'], {
    cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, AUTH_COOKIE_SECURE: 'true' },
  });
  process.stdout.write(output);

  console.log('SELFTEST PASS: startup isolation, configuration guard, sessions, capture, resolution, database TLS, native dependencies, auth/backend/frontend hardening verified');
}

module.exports = { run };
