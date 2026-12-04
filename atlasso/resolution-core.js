'use strict';

// Pure, dependency-injected orchestration for barcode lookup and image suggestions.
// Lookup records are structured facts; classifier records are always suggestions.

const https = require('https');

const DEFAULT_TIMEOUT_MS = 10_000;

function abortError(reason) {
  if (reason instanceof Error) return reason;
  const error = new Error(reason ? String(reason) : 'Request aborted');
  error.name = 'AbortError';
  return error;
}

// One-shot and abort-aware by construction.  `request` is injectable solely for
// hermetic tests; production uses https.request and never retries a generation.
function requestOpenAIJson(payload, {
  apiKey,
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  request = https.request,
} = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let req;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const fail = (error) => finish(reject, error);
    const onAbort = () => {
      const error = abortError(signal?.reason);
      req?.destroy?.(error);
      fail(error);
    };
    const onTimeout = () => {
      const error = timeoutError('OpenAI request');
      req?.destroy?.(error);
      fail(error);
    };

    if (!apiKey) return fail(new Error('OpenAI not configured'));
    if (signal?.aborted) return onAbort();

    try {
      req = request({
        hostname: 'api.openai.com', path: '/v1/chat/completions', method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Content-Length': Buffer.byteLength(payload),
        },
      }, (response) => {
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('error', fail);
        response.on('end', () => {
          if (!Number.isInteger(response.statusCode) || response.statusCode < 200 || response.statusCode >= 300) {
            const error = new Error(`OpenAI returned HTTP ${response.statusCode}`);
            error.code = 'HTTP_STATUS';
            error.statusCode = response.statusCode;
            return fail(error);
          }
          try { finish(resolve, JSON.parse(body)); }
          catch {
            const error = new Error('Bad OpenAI response');
            error.code = 'BAD_RESPONSE';
            fail(error);
          }
        });
      });
      req.on('error', fail);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(onTimeout, timeoutMs);
      req.write(payload);
      req.end();
    } catch (error) {
      fail(error);
    }
  });
}

function nonBlank(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

function confidence(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : fallback;
}

function record(field, value, source, confidenceValue, verified) {
  if (!field || !nonBlank(value)) return null;
  return {
    field: String(field),
    value: String(value),
    source: String(source || (verified ? 'lookup' : 'classifier')),
    confidence: confidence(confidenceValue, verified ? 0.8 : 0.5),
    verified: Boolean(verified),
  };
}

function normalizeLookupResult(result) {
  if (!result) return [];
  const input = Array.isArray(result.records) ? result.records : Array.isArray(result.fields) ? result.fields : [];
  if (input.length) {
    return input.map((entry) => record(
      entry.field || entry.key,
      entry.value,
      entry.source || result.source || 'lookup',
      entry.confidence,
      true
    )).filter(Boolean);
  }
  // Accept the product shape returned by the older smartLookup endpoint.
  const product = result.product || result;
  const mappings = {
    name: product.product_name || product.name,
    brand: product.brands || product.brand,
    image_url: product.image_front_small_url || product.image_url,
    category: Array.isArray(product.categories_tags) ? product.categories_tags[0] : product.category,
    description: product.quantity || product.description,
  };
  return Object.entries(mappings).map(([field, value]) => record(field, value, result.source || 'barcode_lookup', result.confidence, true)).filter(Boolean);
}

function normalizeClassifierResult(result) {
  if (result?.malformed === true) return { records: [], malformed: true };
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { records: [], malformed: Boolean(result) };
  const source = result.source || 'image_classifier';
  const fields = Array.isArray(result.records) ? result.records : result.fields || result;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return { records: [], malformed: true };
  const allowed = ['name', 'brand', 'category', 'condition', 'description', 'serial_number', 'image_url'];
  const records = [];
  for (const field of allowed) {
    const entry = fields[field];
    const value = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry.value : entry;
    const candidate = record(field, value, (entry && entry.source) || source, (entry && entry.confidence) || result.confidence, false);
    if (candidate) records.push(candidate);
  }
  return { records, malformed: records.length === 0 };
}

function timeoutError(branch) {
  const err = new Error(`${branch} timed out`);
  err.code = 'TIMEOUT';
  return err;
}

async function runBranch(name, adapter, input, timeoutMs) {
  if (typeof adapter !== 'function') return { status: 'skipped', value: null };
  const controller = new AbortController();
  let timer;
  try {
    const work = Promise.resolve().then(() => adapter({ ...input, signal: controller.signal }));
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(timeoutError(name));
        reject(timeoutError(name));
      }, timeoutMs);
    });
    const value = await Promise.race([work, timeout]);
    return { status: value ? 'ok' : 'unknown', value };
  } catch (error) {
    return { status: error?.code === 'TIMEOUT' || controller.signal.aborted ? 'timeout' : 'error', value: null, error: error?.message || String(error) };
  } finally {
    clearTimeout(timer);
  }
}

function mergeRecords(lookupRecords, classifierRecords) {
  const selected = new Map();
  for (const item of lookupRecords) {
    if (!selected.has(item.field)) selected.set(item.field, item);
  }
  for (const item of classifierRecords) {
    if (!selected.has(item.field)) selected.set(item.field, item);
  }
  return [...selected.values()];
}

async function resolveItem({ barcode, images = [], lookup, classify, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const input = { barcode, images };
  // Start both branches before awaiting either; no retries are performed here.
  const [lookupBranch, classifierBranch] = await Promise.all([
    runBranch('lookup', lookup, input, timeoutMs),
    runBranch('classifier', classify, input, timeoutMs),
  ]);
  const lookupRecords = lookupBranch.status === 'ok' ? normalizeLookupResult(lookupBranch.value) : [];
  const normalizedClassifier = classifierBranch.status === 'ok'
    ? normalizeClassifierResult(classifierBranch.value)
    : { records: [], malformed: false };
  if (classifierBranch.status === 'ok' && normalizedClassifier.malformed) classifierBranch.status = 'malformed';
  const fields = mergeRecords(lookupRecords, normalizedClassifier.records);
  return {
    version: 1,
    barcode: barcode || null,
    fields,
    suggestions: normalizedClassifier.records,
    branches: { lookup: lookupBranch, classifier: classifierBranch },
    manual_required: fields.length === 0,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  normalizeLookupResult,
  normalizeClassifierResult,
  mergeRecords,
  requestOpenAIJson,
  resolveItem,
};
