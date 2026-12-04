'use strict';

const assert = require('assert/strict');
const {
  coverTransform,
  inverseCoverTransform,
  paddedCrop,
  BarcodeAcceptanceGate,
  DetectionTracker,
  ScannerGeneration,
  SingletonStartupGate,
  CaptureSession,
  sourceFrameDimensions,
  sourceBoxToViewport,
  viewportPointToSource,
  preferredRearCamera,
  candidateEligibility,
  isValidEan8,
  isValidEan13,
  isValidUpcA,
  isValidUpcE,
  createDraftState,
  reduceDraft,
} = require('../public/capture-core.js');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function testStaleNativePostAwaitHasNoSideEffects() {
  const generations = new ScannerGeneration();
  const first = generations.begin('rear');
  const detection = deferred();
  const effects = [];
  const nativeCompletion = (async () => {
    const barcodes = await detection.promise;
    if (!generations.owns(first, 'rear')) return;
    effects.push('badge');
    if (barcodes.length === 1) effects.push('accept');
  })();

  generations.begin('front');
  detection.resolve([{ rawValue: '5901234123457' }]);
  await nativeCompletion;
  assert.deepEqual(effects, [], 'a native detect resolved after camera replacement has zero badge/read side effects');
}

async function testStaleFallbackAndQuaggaStartupCancellation() {
  const generations = new ScannerGeneration();
  const first = generations.begin('rear');
  const nativeStart = deferred();
  const effects = [];
  const fallback = (async () => {
    await nativeStart.promise;
    if (!generations.owns(first, 'rear')) return;
    effects.push('quagga-launch');
  })();
  generations.begin('front');
  nativeStart.resolve(false);
  await fallback;
  assert.deepEqual(effects, [], 'a stale fallback handoff cannot launch Quagga');

}

async function testQuaggaSingletonStartupIsSerialized() {
  const generations = new ScannerGeneration();
  const gate = new SingletonStartupGate();
  const events = [];
  const callbacks = [];
  const entered = { A: deferred(), B: deferred() };
  let singletonOwner = null;
  const launch = (owner, label) => {
    const attempt = gate.begin(owner);
    return gate.run(attempt, {
      isOwner: (token) => generations.owns(token, token.cameraId),
      initialize: () => new Promise((resolve) => {
        events.push(`init-${label}`);
        entered[label].resolve();
        callbacks.push(() => { singletonOwner = label; resolve(); });
      }),
      cleanup: async () => { events.push(`stop-${singletonOwner}`); singletonOwner = null; },
      start: () => { events.push(`start-${label}`); singletonOwner = label; },
    });
  };

  const ownerA = generations.begin('rear');
  const startupA = launch(ownerA, 'A');
  await entered.A.promise;
  const ownerB = generations.begin('front');
  const startupB = launch(ownerB, 'B');
  await Promise.resolve();
  assert.deepEqual(events, ['init-A'], 'B cannot initialize while A init is pending');

  callbacks[0]();
  assert.equal(await startupA, false, 'late A cannot publish itself as running');
  await entered.B.promise;
  assert.deepEqual(events, ['init-A', 'stop-A', 'init-B'], 'A is cleared inside its gate slot before B initializes');
  callbacks[1]();
  assert.equal(await startupB, true);
  assert.deepEqual(events, ['init-A', 'stop-A', 'init-B', 'start-B'], 'late A cannot stop or prevent B after B owns the singleton');
  assert.equal(singletonOwner, 'B');
}

function near(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${message || 'values differ'}: ${actual} !== ${expected}`);
}

function testCoverMapping() {
  const transform = coverTransform(1920, 1080, 1000, 1000);
  assert.equal(transform.scale, 1000 / 1080);
  near(transform.offsetX, -388.8888888888889, 'cover crop offset');
  const viewport = transform.sourceToViewport({ x: 960, y: 540 });
  near(viewport.x, 500, 'source center maps to viewport center');
  near(viewport.y, 500, 'source center maps to viewport center');
  const source = inverseCoverTransform(transform, viewport);
  near(source.x, 960, 'inverse x');
  near(source.y, 540, 'inverse y');
}

function testCropBounds() {
  assert.deepEqual(paddedCrop({ x: 2, y: 3, width: 10, height: 10 }, 100, 80, 0.2), { x: 0, y: 1, width: 14, height: 14 });
  assert.deepEqual(paddedCrop({ x: 99.9, y: 79.9, width: 0, height: 0 }, 100, 80), { x: 99, y: 79, width: 1, height: 1 });
}

function testSourceFrameCoordinateContract() {
  const source = sourceFrameDimensions(1920, 1080);
  const sourceBox = { x: 768, y: 432, width: 384, height: 216 };
  const viewportBox = sourceBoxToViewport(sourceBox, source, 400, 600);
  near(viewportBox.x, 93.33333333333331, 'cover viewport x uses retained source width');
  near(viewportBox.y, 240, 'cover viewport y uses retained source height');
  near(viewportBox.width, 213.33333333333334, 'cover viewport box width');
  near(viewportBox.height, 120, 'cover viewport box height');
  const pointer = viewportPointToSource({ x: viewportBox.x + viewportBox.width / 2, y: viewportBox.y + viewportBox.height / 2 }, source, 400, 600);
  near(pointer.x, 960, 'pointer inverse maps into source-frame pixels');
  near(pointer.y, 540, 'pointer inverse maps into source-frame pixels');
  assert.deepEqual(paddedCrop(sourceBox, source.width, source.height, 0), sourceBox, 'crop uses the same source-frame box');
}

function fakeSnapshot(width, height, marker) { return { width, height, marker }; }

function testCaptureSessionOwnership() {
  const session = new CaptureSession(7);
  const first = session.beginFrame(fakeSnapshot(1280, 720, 'immutable-one'), 1280, 720);
  assert.equal(first.sessionId, 7);
  assert.equal(session.beginFrame(fakeSnapshot(1280, 720, 'queued'), 1280, 720), null, 'one inference is allowed in flight');
  assert.equal(session.acceptResult({ sessionId: 6, frameId: 1, width: 1280, height: 720 }), null, 'stale session is rejected');
  assert.equal(session.acceptResult({ sessionId: 7, frameId: 2, width: 1280, height: 720 }), null, 'orphan frame is rejected');
  assert.equal(session.acceptResult({ sessionId: 7, frameId: 1, width: 640, height: 720 }), null, 'dimension mismatch is rejected');
  const accepted = session.acceptResult({ sessionId: 7, frameId: 1, width: 1280, height: 720 });
  assert.equal(accepted.snapshot.marker, 'immutable-one', 'result returns the exact retained snapshot');
  assert.equal(session.acceptResult({ sessionId: 7, frameId: 1, width: 1280, height: 720 }), null, 'duplicate/out-of-order result is rejected');
  const second = session.beginFrame(fakeSnapshot(640, 480, 'two'), 640, 480);
  assert.equal(second.frameId, 2);
  assert.equal(session.rejectResult({ sessionId: 7, frameId: 1 }), false, 'stale errors cannot release the current inference slot');
  assert.equal(session.rejectResult({ sessionId: 7, frameId: 2 }), true, 'matching errors release the inference slot');

  let cancelled = 0;
  session.registerCancellation(() => { cancelled++; });
  session.stop();
  assert.equal(cancelled, 1, 'session timers/work are cancelled on stop');
  assert.equal(session.beginFrame(fakeSnapshot(1, 1, 'late'), 1, 1), null, 'stopped sessions reject capture');
  assert.equal(session.acceptResult({ sessionId: 7, frameId: 2, width: 640, height: 480 }), null, 'stopped sessions reject worker messages');
  session.registerCancellation(() => { cancelled++; });
  assert.equal(cancelled, 2, 'late timer registration is cancelled immediately');
}

function testCandidateEligibility() {
  const visible = { box: { x: 1, y: 2, width: 30, height: 10 }, confidence: 0.53, missedFrames: 0, stable: false, pinned: false };
  assert.deepEqual(candidateEligibility(visible), { render: true, decode: false }, 'validated detector boxes may render before decode eligibility');
  assert.deepEqual(candidateEligibility({ ...visible, confidence: 0.8, stable: true }), { render: true, decode: true }, 'stable confident geometry may decode');
  assert.deepEqual(candidateEligibility({ ...visible, pinned: true }), { render: true, decode: true }, 'explicitly pinned live geometry may decode');
  assert.deepEqual(candidateEligibility({ ...visible, missedFrames: 1, pinned: true }), { render: false, decode: false }, 'stale geometry is never drawn or decoded');
}

function testBarcodeAcceptance() {
  const gate = new BarcodeAcceptanceGate({ evidenceWindowMs: 500, cooldownMs: 1000 });
  assert.equal(gate.read('123', 0), null);
  assert.equal(gate.read('456', 100), null, 'different value cannot contribute evidence');
  assert.equal(gate.read('123', 200), '123', 'unrelated noisy reads do not erase per-code evidence');
  assert.equal(gate.read('123', 400), null, 'accepted value is cooling down');
  assert.equal(gate.read('123', 1400), null, 'cooldown expiry still needs fresh evidence');
  assert.equal(gate.read('123', 1500), '123');
  assert.equal(gate.read('999', 2000), null);
  assert.equal(gate.read('999', 2601), null, 'evidence outside window is rejected');
}

function testBarcodeChecksums() {
  assert.equal(isValidEan8('96385074'), true);
  assert.equal(isValidEan8('96385075'), false);
  assert.equal(isValidEan13('5901234123457'), true);
  assert.equal(isValidEan13('5901234123458'), false);
  assert.equal(isValidUpcA('036000291452'), true);
  assert.equal(isValidUpcA('036000291453'), false);
  assert.equal(isValidUpcE('04252614'), true);
  assert.equal(isValidUpcE('04252615'), false);
  const gate = new BarcodeAcceptanceGate();
  assert.equal(gate.read('5901234123458', 0, 'EAN_13'), null, 'invalid automatic numeric reads cannot create evidence');
  assert.equal(gate.read('5901234123458', 1, 'EAN_13'), null);
  assert.equal(gate.read('CODE-128-OK', 2, 'CODE_128'), null, 'Code 128 remains eligible');
  assert.equal(gate.read('CODE-128-OK', 3, 'CODE_128'), 'CODE-128-OK');
}

function detection(x, confidence, label = 'item') {
  return { box: { x, y: 10, width: 20, height: 20 }, confidence, label };
}

function testTracking() {
  const tracker = new DetectionTracker({ iouThreshold: 0.2, emaAlpha: 0.5, minObservations: 2, maxMissedFrames: 1 });
  tracker.update({ frameId: 1, detections: [detection(10, 0.6), detection(11, 0.8)] });
  assert.equal(tracker.getTracks().length, 0, 'unconfirmed tracks stay hidden');
  const second = tracker.update({ frameId: 2, detections: [detection(14, 0.8)] });
  assert.equal(second.tracks.length, 1, 'overlapping detections deduplicate into one stable track');
  const track = second.tracks[0];
  assert.equal(track.id, 1);
  near(track.box.x, 12.5, 'EMA smooths box');
  near(track.confidence, 0.8, 'EMA smooths confidence');
  assert.ok(track.bestCrop && track.bestCrop.score >= 0.8, 'best crop metadata retained');

  const stale = tracker.update({ frameId: 1, detections: [detection(80, 1)] });
  assert.equal(stale.stale, true, 'out-of-order frames are ignored');
  assert.equal(tracker.getTracks().length, 1);

  tracker.pin(track.id);
  tracker.update({ frameId: 3, detections: [] });
  assert.equal(tracker.getTracks()[0].pinned, true, 'pinned selection survives a brief miss');
  tracker.update({ frameId: 4, detections: [] });
  assert.equal(tracker.getTracks().length, 1, 'a pinned selection survives ordinary expiry');
  assert.equal(tracker.getTracks()[0].pinned, true, 'pinned identity remains actionable outside view');
  tracker.unpin();
  tracker.update({ frameId: 5, detections: [] });
  assert.equal(tracker.getTracks().length, 0, 'an explicitly unpinned expired track is removed');
}

function testSelectedPersistenceAndValidation() {
  const tracker = new DetectionTracker({ minObservations: 1, maxMissedFrames: 0 });
  tracker.update({ frameId: 1, detections: [detection(10, 0.8)] });
  const selected = tracker.getTracks()[0];
  tracker.select(selected.id);
  tracker.update({ frameId: 2, detections: [] });
  assert.equal(tracker.getTracks().length, 1, 'selected candidate remains actionable outside camera view');
  assert.equal(tracker.getTracks()[0].selected, true);
  tracker.unpin();
  tracker.update({ frameId: 3, detections: [] });
  assert.equal(tracker.getTracks().length, 0, 'explicit unpin/rescan clears an expired selection');
  assert.throws(() => new DetectionTracker({ emaAlpha: NaN }), RangeError);
  assert.throws(() => new DetectionTracker({ iouThreshold: 0 }), RangeError);
  assert.throws(() => new DetectionTracker({ maxMissedFrames: -1 }), RangeError);
  const safe = new DetectionTracker({ minObservations: 1 });
  safe.update({ frameId: 1, detections: [{ box: { x: NaN, y: 0, width: 1, height: 1 }, confidence: 0.9 }] });
  assert.equal(safe.getTracks().length, 0, 'malformed detection geometry is ignored');
}

function testTrackingOrderAndSelection() {
  const tracker = new DetectionTracker({ minObservations: 1, maxMissedFrames: 2 });
  tracker.update({ frameId: 1, detections: [detection(50, 0.6, 'b'), detection(5, 0.9, 'a')] });
  const [first, second] = tracker.getTracks();
  assert.equal(first.confidence, 0.9, 'default ordering is score descending');
  tracker.select(second.id);
  assert.equal(tracker.getTracks()[0].id, second.id, 'selected track sorts ahead of score');
  tracker.pin(first.id);
  assert.equal(tracker.getTracks()[0].id, first.id, 'pinned track sorts first');
  tracker.update({ frameId: 2, detections: [detection(5, 0.9, 'a'), detection(50, 0.6, 'b')] });
  assert.equal(tracker.getTracks()[0].id, first.id, 'ordering remains deterministic across input order');
}

function testTrackingStability() {
  const stable = new DetectionTracker({ iouThreshold: 0.2, stabilityIouThreshold: 0.7, minObservations: 3, minStableObservations: 3 });
  stable.update({ frameId: 1, detections: [detection(10, 0.8)] });
  stable.update({ frameId: 2, detections: [detection(11, 0.8)] });
  stable.update({ frameId: 3, detections: [detection(12, 0.8)] });
  assert.equal(stable.getTracks()[0].stable, true, 'consecutive similar geometry becomes stable');
  const jumping = new DetectionTracker({ iouThreshold: 0.05, stabilityIouThreshold: 0.7, minObservations: 3, minStableObservations: 3 });
  jumping.update({ frameId: 1, detections: [detection(10, 0.8)] });
  jumping.update({ frameId: 2, detections: [detection(25, 0.8)] });
  jumping.update({ frameId: 3, detections: [detection(10, 0.8)] });
  assert.equal(jumping.getTracks()[0].stable, false, 'jumping geometry never qualifies as stable');
}

function record(value, source, confidence) {
  return { value, source, confidence };
}

function testDraftMergeAndOwnership() {
  let state = createDraftState();
  state = reduceDraft(state, { type: 'requestStarted', request: 'lookup', generation: 1 });
  state = reduceDraft(state, { type: 'requestStarted', request: 'classifier', generation: 1 });
  state = reduceDraft(state, { type: 'mergeResult', request: 'classifier', generation: 1, status: 'partial', fields: { name: record('Classifier name', 'classifier', 0.4), brand: record('Suggested brand', 'classifier', 0.3) } });
  state = reduceDraft(state, { type: 'mergeResult', request: 'lookup', generation: 1, status: 'known', fields: { name: record('Verified name', 'lookup', 0.99), barcode: record('123', 'lookup', 1) } });
  assert.equal(state.fields.name, 'Verified name', 'lookup has priority over classifier suggestion');
  assert.equal(state.fields.brand, 'Suggested brand', 'partial suggestion is retained');
  assert.equal(state.fieldMeta.name.source, 'lookup');
  assert.equal(state.resolution.lookup.status, 'known');
  assert.equal(state.resolution.classifier.status, 'partial');
  state = reduceDraft(state, { type: 'requestStarted', request: 'barcode', generation: 1 });
  state = reduceDraft(state, { type: 'mergeResult', request: 'barcode', generation: 1, status: 'unknown', fields: {} });
  assert.equal(state.resolution.barcode.status, 'unknown', 'unknown outcomes are retained without inventing fields');

  state = reduceDraft(state, { type: 'userEdit', field: 'name', value: 'My name' });
  state = reduceDraft(state, { type: 'requestStarted', request: 'lookup', generation: 2 });
  state = reduceDraft(state, { type: 'mergeResult', request: 'lookup', generation: 2, status: 'known', fields: { name: record('Late provider name', 'lookup', 1), category: record('Tools', 'lookup', 0.9) } });
  assert.equal(state.fields.name, 'My name', 'provider responses never overwrite user-owned fields');
  assert.equal(state.fields.category, 'Tools');

  state = reduceDraft(state, { type: 'addPhoto', photo: { id: 'p1', status: 'uploaded' } });
  state = reduceDraft(state, { type: 'mergeResult', request: 'classifier', generation: 0, status: 'unknown', fields: { description: record('stale', 'classifier', 0.2) } });
  assert.equal(state.fields.description, undefined, 'late async response is rejected');
  assert.deepEqual(state.photos, [{ id: 'p1', status: 'uploaded' }], 'photos persist through merges');
  assert.equal(reduceDraft(state, { type: 'finalize' }).finalized, false, 'explicit confirmation is required');
  state = reduceDraft(state, { type: 'confirm' });
  assert.equal(reduceDraft(state, { type: 'finalize' }).finalized, true);
}

function testPreferredRearCamera() {
  const labelled = [
    { kind: 'videoinput', deviceId: 'front', label: 'Front Camera' },
    { kind: 'videoinput', deviceId: 'rear', label: 'Back Camera' },
  ];
  assert.deepEqual(preferredRearCamera(labelled), { index: 1, video: { deviceId: { exact: 'rear' } } }, 'a labelled rear camera is selected directly');

  const iOSBlankLabels = [
    { kind: 'videoinput', deviceId: 'front-first', label: '' },
    { kind: 'videoinput', deviceId: 'rear-second', label: '' },
  ];
  assert.deepEqual(preferredRearCamera(iOSBlankLabels), { index: null, video: { facingMode: { ideal: 'environment' } } }, 'blank iOS labels must request the environment camera instead of assuming device zero is rear');
}

async function run() {
  testCoverMapping();
  testCropBounds();
  testSourceFrameCoordinateContract();
  testCaptureSessionOwnership();
  testCandidateEligibility();
  testBarcodeAcceptance();
  testBarcodeChecksums();
  testTracking();
  testSelectedPersistenceAndValidation();
  testTrackingOrderAndSelection();
  testTrackingStability();
  testDraftMergeAndOwnership();
  testPreferredRearCamera();
  await testStaleNativePostAwaitHasNoSideEffects();
  await testStaleFallbackAndQuaggaStartupCancellation();
  await testQuaggaSingletonStartupIsSerialized();
  console.log('capture-core tests PASS');
}

if (require.main === module) run().catch((err) => { console.error(err); process.exitCode = 1; });
module.exports = { run };
