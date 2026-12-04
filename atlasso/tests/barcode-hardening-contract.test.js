'use strict';

// Hermetic regression checks for the local barcode fixture and crop-decoder
// contract. These tests deliberately do not load CDN browser decoder bundles.

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const scanSource = fs.readFileSync(path.join(root, 'public', 'scan.html'), 'utf8');
const fixturesDir = path.join(root, 'tests', 'fixtures', 'barcodes');
const manifest = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'manifest.json'), 'utf8'));

function functionSource(name) {
  const functionStart = scanSource.indexOf(`function ${name}`);
  assert.notEqual(functionStart, -1, `${name} must exist`);
  const start = scanSource.slice(Math.max(0, functionStart - 6), functionStart) === 'async '
    ? functionStart - 6
    : functionStart;
  const parameterEnd = scanSource.indexOf(')', start);
  const brace = scanSource.indexOf('{', parameterEnd + 1);
  let depth = 0;
  for (let index = brace; index < scanSource.length; index++) {
    if (scanSource[index] === '{') depth++;
    if (scanSource[index] === '}' && --depth === 0) return scanSource.slice(start, index + 1);
  }
  assert.fail(`${name} must have a complete body`);
}

function testFixturesAreDeterministicAndComplete() {
  assert.equal(manifest.length, 3, 'fixture manifest has the clean, degraded, and invalid cases');
  const successes = manifest.filter((item) => item.expected_decode === 'success');
  const failures = manifest.filter((item) => item.expected_decode === 'failure');
  assert.equal(successes.length, 2, 'clean and degraded fixtures expect a decode');
  assert.equal(failures.length, 1, 'invalid fixture expects a handled no-decode');
  for (const item of manifest) {
    assert.match(item.filename, /^[a-z0-9_]+\.png$/, 'fixture filename must be safe and stable');
    assert.ok(fs.statSync(path.join(fixturesDir, item.filename)).size > 100, `${item.filename} must be a non-empty PNG`);
  }
  const output = execFileSync('python3', [
    path.join(root, 'scripts', 'generate_barcode_fixtures.py'),
    '--outdir', 'tests/fixtures/barcodes',
    '--verify-fixtures',
  ], { cwd: root, encoding: 'utf8' });
  assert.match(output, /FIXTURE VERIFY PASS barcode-fixtures/);
}

function testStructuredDecoderContract() {
  const makeResult = functionSource('makeDecodeResult');
  const decode = functionSource('decodeBarcodeFromCanvas');
  assert.match(scanSource, /const BARCODE_RETRY_VARIANTS = \['original', 'grayscale', 'threshold'\]/, 'retry variants are explicit and bounded');
  assert.match(scanSource, /const BARCODE_MAX_VARIANTS = BARCODE_RETRY_VARIANTS\.length/, 'retry bound cannot silently exceed declared variants');
  assert.match(makeResult, /status,\s*text: values\.text \|\| null,[\s\S]*?confidence: values\.confidence \|\| \(status === 'decoded' \? 'low' : 'none'\),[\s\S]*?attempts,[\s\S]*?retried:[\s\S]*?error:/, 'all decode exits carry structured status, text, confidence, attempts, retry, and error fields');
  const confidence = functionSource('decodeConfidence');
  assert.match(confidence, /variant === 'original' && decoder === 'zxing'.*?'high'/s, 'an original ZXing decode is high quality');
  assert.match(confidence, /variant === 'threshold' && decoder !== 'zxing'.*?'low'/s, 'threshold fallback output is low quality');
  assert.match(confidence, /return 'medium'/, 'other successful decoder/variant combinations remain medium quality');
  const normalizeFormat = functionSource('normalizeDecodeFormat');
  assert.match(normalizeFormat, /typeof format === 'number'[\s\S]*?ZXing\.BarcodeFormat\?\.\[format\]/, 'numeric ZXing enums must normalize through the browser enum name');
  assert.ok(normalizeFormat.includes("replace(/[\\s-]+/g, '_').toUpperCase()"), 'format labels normalize to stable uppercase identifiers');
  const normalize = new Function('ZXing', `return (${normalizeFormat});`)({ BarcodeFormat: { 7: 'EAN_13' } });
  assert.equal(normalize(7), 'EAN_13', 'numeric ZXing EAN-13 enum maps to its stable name');
  assert.equal(normalize('ean-13'), 'EAN_13', 'string decoder formats retain established normalization');
  const normalizeWithoutZxing = new Function('ZXing', `return (${normalizeFormat});`)(undefined);
  assert.equal(normalizeWithoutZxing(7), '7', 'numeric formats remain safe when the ZXing global is unavailable');
  assert.match(decode, /if \(!canvas \|\| typeof canvas\.toDataURL !== 'function'\)/, 'bad canvas is a structured result, not an uncaught exception');
  assert.match(decode, /for \(const variantName of BARCODE_RETRY_VARIANTS\.slice\(0, BARCODE_MAX_VARIANTS\)\)/, 'the retry loop observes the hard bound');
  assert.match(decode, /reader\?\.reset\?\.\(\)/, 'ZXing reader cleanup always runs');
  assert.match(decode, /isExpectedNoDecode\(err\)/, 'ordinary no-result errors are classified separately from operational decoder errors');
  assert.match(decode, /makeDecodeResult\(sawOperationalError[\s\S]*?'decode_error'\s*:\s*'no_decode'/, 'terminal failures remain structured');
}

function testCallSiteUsesStructuredResultSafely() {
  const start = scanSource.indexOf('async function tryDecodeCrop');
  const end = scanSource.indexOf('// Called when any decode path produces a result.', start);
  const crop = scanSource.slice(start, end);
  assert.match(crop, /decoded = await decodeBarcodeFromCanvas\(decodeCanvas\)/, 'crop decode invokes the structured decoder');
  assert.match(crop, /if \(decoded\.status === 'decoded'\)/, 'only successful structured results reach acceptance');
  assert.match(crop, /decoded\.attempts\.length/, 'failure reporting remains observable without raw decoder exception text');
  assert.match(crop, /makeDecodeResult\('decode_error'/, 'canvas failures are converted to structured errors');
}

async function run() {
  testFixturesAreDeterministicAndComplete();
  testStructuredDecoderContract();
  testCallSiteUsesStructuredResultSafely();
  console.log('barcode-hardening contract tests PASS');
}

if (require.main === module) run().catch((error) => { console.error(error); process.exitCode = 1; });
module.exports = { run };
