'use strict';

const assert = require('assert/strict');
const { EventEmitter } = require('events');
const { resolveItem, normalizeLookupResult, requestOpenAIJson } = require('../resolution-core');
const { lookupISBN, smartLookup } = require('../openfoodfacts');

async function knownLookupWins() {
  const result = await resolveItem({
    barcode: 'known',
    lookup: async () => ({ fields: [{ key: 'name', value: 'Verified product', source: 'atlasso', confidence: 1 }] }),
    classify: async () => ({ name: 'AI guess', category: { value: 'Tools', confidence: 0.72 } }),
  });
  assert.deepEqual(result.fields, [
    { field: 'name', value: 'Verified product', source: 'atlasso', confidence: 1, verified: true },
    { field: 'category', value: 'Tools', source: 'image_classifier', confidence: 0.72, verified: false },
  ]);
  assert.equal(result.suggestions[0].verified, false);
  assert.equal(result.branches.lookup.status, 'ok');
}

async function partialAndUnknownFallback() {
  const partial = await resolveItem({
    lookup: async () => ({ fields: [{ key: 'brand', value: 'Acme', source: 'upcitemdb' }] }),
    classify: async () => ({ name: 'Hammer', brand: 'Wrong brand' }),
  });
  assert.deepEqual(partial.fields.map((field) => [field.field, field.value, field.verified]), [
    ['brand', 'Acme', true], ['name', 'Hammer', false],
  ]);

  const unknown = await resolveItem({
    lookup: async () => null,
    classify: async () => ({ name: 'Unlabelled item', condition: 'good' }),
  });
  assert.equal(unknown.branches.lookup.status, 'unknown');
  assert.equal(unknown.manual_required, false);
  assert.ok(unknown.fields.every((field) => field.verified === false));
}

async function conflictAndMalformedAreSafe() {
  const conflict = await resolveItem({
    lookup: async () => ({ product_name: 'Lookup name', brands: 'Lookup brand' }),
    classify: async () => ({ name: 'Classifier name', brand: 'Classifier brand' }),
  });
  assert.equal(conflict.fields.find((field) => field.field === 'name').value, 'Lookup name');
  assert.equal(conflict.suggestions.find((field) => field.field === 'name').value, 'Classifier name');

  const malformed = await resolveItem({
    lookup: async () => null,
    classify: async () => 'not JSON',
  });
  assert.equal(malformed.branches.classifier.status, 'malformed');
  assert.deepEqual(malformed.suggestions, []);
  assert.equal(malformed.manual_required, true);
}

async function timeoutAbortsAdapterAndBranchesRunConcurrently() {
  const started = [];
  let aborted = false;
  const result = await resolveItem({
    timeoutMs: 20,
    lookup: async ({ signal }) => new Promise((resolve) => {
      started.push('lookup');
      signal.addEventListener('abort', () => { aborted = true; resolve(null); }, { once: true });
    }),
    classify: async () => {
      started.push('classifier');
      return { name: 'Quick suggestion' };
    },
  });
  assert.deepEqual(started, ['lookup', 'classifier'], 'both adapters must start before either is awaited');
  assert.equal(result.branches.lookup.status, 'timeout');
  assert.equal(aborted, true);
  assert.equal(result.fields[0].verified, false);
}

function fakeRequest(onRequest) {
  return (options, callback) => {
    const request = new EventEmitter();
    request.write = (body) => { request.body = body; };
    request.end = () => { onRequest({ options, callback, request }); };
    request.destroy = (error) => { request.destroyedWith = error; request.emit('error', error); };
    return request;
  };
}

async function openAIHttpContractIsBoundedAndHermetic() {
  let seen;
  const response = new EventEmitter();
  response.statusCode = 200;
  const success = requestOpenAIJson('{"model":"test"}', {
    apiKey: 'test-key',
    request: fakeRequest(({ options, callback, request }) => {
      seen = { options, request };
      callback(response);
      queueMicrotask(() => { response.emit('data', '{"ok":true}'); response.emit('end'); });
    }),
  });
  assert.deepEqual(await success, { ok: true });
  assert.equal(seen.options.hostname, 'api.openai.com');
  assert.equal(seen.options.path, '/v1/chat/completions');
  assert.equal(seen.options.headers.Authorization, 'Bearer test-key');
  assert.equal(seen.request.body, '{"model":"test"}');

  const badStatus = new EventEmitter();
  badStatus.statusCode = 429;
  await assert.rejects(() => requestOpenAIJson('{}', {
    apiKey: 'test-key',
    request: fakeRequest(({ callback }) => { callback(badStatus); queueMicrotask(() => badStatus.emit('end')); }),
  }), (error) => error.code === 'HTTP_STATUS' && error.statusCode === 429);

  let timedOutRequest;
  await assert.rejects(() => requestOpenAIJson('{}', {
    apiKey: 'test-key', timeoutMs: 10,
    request: fakeRequest(({ request }) => { timedOutRequest = request; }),
  }), (error) => error.code === 'TIMEOUT');
  assert.equal(timedOutRequest.destroyedWith.code, 'TIMEOUT');

  const controller = new AbortController();
  let abortedRequest;
  const aborted = requestOpenAIJson('{}', {
    apiKey: 'test-key', signal: controller.signal,
    request: fakeRequest(({ request }) => { abortedRequest = request; }),
  });
  controller.abort(new Error('caller cancelled'));
  await assert.rejects(() => aborted, /caller cancelled/);
  assert.match(abortedRequest.destroyedWith.message, /caller cancelled/);
}

async function resolverAbortStopsSmartLookupHttpAndCacheWrite() {
  let destroyed = false;
  const queries = [];
  const database = {
    async query(sql) {
      queries.push(sql);
      // The only permitted lookup query is its initial cache read.
      return { rows: [] };
    },
  };
  const request = () => {
    const req = new EventEmitter();
    req.destroy = () => { destroyed = true; req.emit('error', new Error('aborted')); };
    return req;
  };

  const result = await resolveItem({
    barcode: '0123456789012',
    timeoutMs: 10,
    lookup: ({ barcode, signal }) => smartLookup(barcode, { signal, request, database }),
  });

  assert.equal(result.branches.lookup.status, 'timeout');
  assert.equal(destroyed, true, 'resolver abort must destroy the injected provider request');
  assert.equal(queries.length, 1, 'abort must prevent fallback provider and cache write');
  assert.match(queries[0], /^SELECT \* FROM product_cache/, 'only the initial cache read may run');
}

async function isbnAbortStopsOpenLibraryFallbackAndCacheWrite() {
  const requests = [];
  const queries = [];
  let destroyedWith;
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const database = {
    async query(sql) {
      queries.push(sql);
      return { rows: [] };
    },
  };
  const request = (url) => {
    requests.push(url);
    const req = new EventEmitter();
    req.destroy = (error) => { destroyedWith = error; req.emit('error', error); };
    requestStarted();
    return req;
  };
  const controller = new AbortController();
  const lookup = lookupISBN('9780140328721', { signal: controller.signal, request, database });

  await started;
  controller.abort(new Error('ISBN lookup cancelled'));

  assert.equal(await lookup, null);
  assert.match(destroyedWith.message, /ISBN lookup cancelled/);
  assert.deepEqual(requests, [
    'https://openlibrary.org/api/books?bibkeys=ISBN:9780140328721&format=json&jscmd=data',
  ], 'abort must prevent the Google Books fallback');
  assert.equal(queries.length, 1, 'abort must prevent cache writes');
  assert.match(queries[0], /^SELECT \* FROM product_cache/, 'only the initial cache read may run');
}

function sourceAndConfidenceNormalization() {
  const records = normalizeLookupResult({ records: [
    { field: 'name', value: '  Item ', source: 'local', confidence: 2 },
    { field: 'brand', value: '', source: 'ignored' },
  ] });
  assert.deepEqual(records, [{ field: 'name', value: '  Item ', source: 'local', confidence: 1, verified: true }]);
}

async function run() {
  await knownLookupWins();
  await partialAndUnknownFallback();
  await conflictAndMalformedAreSafe();
  await timeoutAbortsAdapterAndBranchesRunConcurrently();
  await openAIHttpContractIsBoundedAndHermetic();
  await resolverAbortStopsSmartLookupHttpAndCacheWrite();
  await isbnAbortStopsOpenLibraryFallbackAndCacheWrite();
  sourceAndConfidenceNormalization();
  console.log('resolution-core tests PASS');
}

if (require.main === module) run().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { run };
