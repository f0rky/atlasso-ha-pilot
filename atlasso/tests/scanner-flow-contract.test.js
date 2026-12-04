'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');

const scanSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'scan.html'), 'utf8');
const enrichSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'enrich.html'), 'utf8');
const quaggaVendorSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'vendor', 'quagga2.min.js'), 'utf8');
const { acquireNativeVideo } = require('../public/capture-core.js');

function functionBody(name, nextName) {
  const start = scanSource.indexOf(`function ${name}`);
  const end = scanSource.indexOf(`function ${nextName}`, start + 1);
  assert.notEqual(start, -1, `${name} must exist`);
  assert.notEqual(end, -1, `${nextName} must follow ${name}`);
  return scanSource.slice(start, end);
}

function functionSource(name) {
  const functionStart = scanSource.indexOf(`function ${name}`);
  assert.notEqual(functionStart, -1, `${name} must exist`);
  const start = scanSource.slice(Math.max(0, functionStart - 6), functionStart) === 'async '
    ? functionStart - 6
    : functionStart;
  const brace = scanSource.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < scanSource.length; index++) {
    if (scanSource[index] === '{') depth++;
    if (scanSource[index] === '}' && --depth === 0) return scanSource.slice(start, index + 1);
  }
  assert.fail(`${name} must have a complete body`);
}

function testContextPreservesExistingActionFlows() {
  const body = functionBody('handleBarcode', 'showLocalItem');
  const localFlow = functionBody('showLocalItem', 'showLookupPanel');
  const unknownFlow = functionBody('showUnknownBarcode', 'showError');
  assert.match(body, /showLocalItem\(context\.items\[0\], barcode\)/, 'known local items must use the existing mode-aware action flow');
  assert.match(body, /showUnknownBarcode\(barcode\)/, 'unknown codes must use the existing link/add/action flow');
  assert.doesNotMatch(body, /scanner-review-add|enrichNewBarcode|Already in your inventory/, 'context must not replace action flows with a generic result sheet');
  assert.match(localFlow, /qty-inc/, 'known check-in/out items retain quantity controls');
  assert.match(localFlow, /api\.post\(`\/api\/stock\/\$\{action\}`/, 'known check-in/out items retain stock mutations');
  assert.match(localFlow, /batchMode/, 'known items retain batch mode');
  assert.match(unknownFlow, /api\.put\(`\/api\/items\/\$\{selectedItemId\}`/, 'unknown barcode flow retains barcode-link mutation');
  assert.match(unknownFlow, /api\.post\(`\/api\/stock\/\$\{scanMode\}`/, 'unknown barcode flow retains linked stock mutation');
}

function testExplicitEntriesSupersedePausedScannerResults() {
  const explicit = functionBody('handleExplicitBarcode', 'onScanSuccess');
  const success = functionBody('onScanSuccess', 'renderContextSheet');
  assert.match(explicit, /onScanSuccess\(String\(barcode\), format, \{ explicit: true \}\)/, 'manual, USB, and photo values must opt into explicit handling');
  assert.match(success, /if \(!explicit && !scanning\) return/, 'only automatic decodes may be blocked while paused');
  assert.match(success, /lookupController\?\.abort\(\)/, 'explicit values must cancel stale context requests');
  assert.match(success, /lookupGeneration\+\+/, 'explicit values must invalidate stale context responses');
  assert.match(success, /scan-result-sheet'\)\.style\.display = 'none'/, 'explicit values must replace the prior sheet');
}

function testOverlayHasNoTechnicalTelemetry() {
  const start = scanSource.indexOf('function drawBoxes');
  const end = scanSource.indexOf('// Hit-test', start);
  assert.notEqual(start, -1, 'drawBoxes must exist');
  assert.notEqual(end, -1, 'Hit-test must follow drawBoxes');
  const body = scanSource.slice(start, end);
  assert.doesNotMatch(body, /fillText|measureText|track\.confidence|observations/, 'production overlay must not render detector labels or telemetry');
  assert.match(body, /strokeRect/, 'overlay retains a nontechnical target outline');
}

function testSourceFrameAndSessionContracts() {
  const send = functionBody('sendFrame', 'handleWorkerMessage');
  const worker = functionBody('handleWorkerMessage', 'selectBestTrackId');
  const draw = functionBody('drawBoxes', 'renderCandidateCards');
  const decode = functionBody('tryDecodeCrop', 'handleDecodeResult');
  assert.match(send, /capture\.inFlightFrameId !== null/, 'main thread must not queue more than one inference');
  assert.match(send, /capture\.beginFrame\(snapshot, vw, vh\)/, 'immutable snapshot and dimensions must enter one capture contract');
  assert.match(worker, /capture\.acceptResult\(msg\)/, 'worker results must pass session/frame/orphan/dimension validation');
  assert.match(worker, /yoloSourceFrame = frame\.source/, 'accepted frame dimensions must be retained for overlay and input mapping');
  assert.match(draw, /sourceBoxToViewport\(track\.box, yoloSourceFrame/, 'overlay must use retained source-frame geometry');
  assert.match(draw, /viewportPointToSource\([^;]+yoloSourceFrame/s, 'pointer hit testing must invert the same retained source-frame geometry');
  assert.doesNotMatch(draw, /videoWidth|videoHeight/, 'overlay and hit tests must not reinterpret boxes using mutable video dimensions');
  assert.match(decode, /const vw = snapshot\.width/, 'crop dimensions come from the exact retained snapshot');
  assert.match(worker, /candidateEligibility\(selected\)/, 'decode eligibility must be explicit');
  assert.match(draw, /candidateEligibility\(track\)\.render/, 'render eligibility must be independently explicit');
}

function testQuaggaReaderNamesMatchVendoredBuild() {
  // Quagga2 builds reader constructors from a string-keyed registry. An unsupported
  // name aborts construction of the entire crop decode pass, even for otherwise valid EAN/UPC.
  assert.match(quaggaVendorSource, /i2of5_reader:/, 'vendored Quagga2 build must expose the ITF reader key we configure');
  assert.match(scanSource, /'i2of5_reader'/, 'crop decode must use Quagga2’s registered Interleaved 2 of 5 reader');
  assert.doesNotMatch(scanSource, /'itf_reader'/, 'the unsupported BarcodeDetector format name must not be passed to Quagga2');
}

function testAddFromPhotoPrefersRearCameraOnUnlabelledMobileDevices() {
  assert.match(enrichSource, /<script src="capture-core\.js"><\/script>/, 'add-from-photo route loads the base-relative shared deterministic camera selector');
  assert.match(enrichSource, /CaptureCore\.preferredRearCamera\(captureDevices\)/, 'add-from-photo camera startup delegates blank-label handling to the rear-camera selector');
  assert.doesNotMatch(enrichSource, /captureDeviceIdx = rearIdx >= 0 \? rearIdx : 0/, 'unlabelled mobile cameras must not default to the first enumerated device');
}

function testPhotoCaptureHasOneDraftOwner() {
  const snapListeners = enrichSource.match(/document\.getElementById\('snap-btn'\)\.addEventListener\('click'/g) || [];
  assert.equal(snapListeners.length, 1, 'one shutter tap must create exactly one staged upload');
  assert.match(enrichSource, /canvas\.toBlob\(blob => \{\s*captureInProgress = false;[\s\S]*?handleDraftFiles\(/, 'the sole shutter owner queues the draft-layer photo after releasing its capture lock');
  assert.doesNotMatch(enrichSource, /handleFiles\(\[new File\(\[blob\], 'snap\.jpg'/, 'legacy photo staging must not run alongside draft capture');
  const fileListeners = enrichSource.match(/photo-input'\)\.addEventListener\('change'/g) || [];
  assert.equal(fileListeners.length, 1, 'gallery selection must have one draft owner');
}

function testMobilePhotoRemovalIsTouchSafeAndRetakeable() {
  assert.match(enrichSource, /\.photo-thumb \.photo-remove \{[\s\S]*?width: 32px;[\s\S]*?height: 32px;[\s\S]*?touch-action: manipulation;/, 'remove control has a 32px mobile touch target');
  assert.match(enrichSource, /remove\.className = 'photo-remove';[\s\S]*?aria-label.*Remove photo[\s\S]*?event\.preventDefault\(\); event\.stopPropagation\(\); removePhoto\(photo\.id\);/s, 'removal is explicit and cannot propagate into another photo/camera action');
  assert.match(enrichSource, /document\.getElementById\('snap-btn'\)\.disabled = draft\.photos\.length >= 3;/, 'removing a photo drops the count below the shutter cap and re-enables capture');
}

function testPhotoCaptureAndAnalysisRemainBoundedAndIndependent() {
  assert.match(enrichSource, /if \(captureInProgress\) return;/, 'an in-flight frame encode debounces only the shutter, not photo analysis');
  assert.match(enrichSource, /captureInProgress = false;\s*snapButton\.disabled = draft\.photos\.length >= 3;/s, 'the shutter is re-enabled after each capture attempt below the photo limit');
  assert.match(enrichSource, /PHOTO_ANALYSIS_TIMEOUT_MS = 30000/, 'photo-detail analysis has a bounded deadline');
  assert.match(enrichSource, /const timeout = setTimeout\(\(\) => controller\.abort\('timeout'\), PHOTO_ANALYSIS_TIMEOUT_MS\);\s*photoResolutionTimeout = timeout;/s, 'a stuck enrichment request is aborted at its deadline');
  assert.match(enrichSource, /clearTimeout\(timeout\);\s*if \(photoResolutionTimeout === timeout\) photoResolutionTimeout = null;/s, 'each analysis clears only its own deadline, including after a newer run begins');
}

function testAddFromPhotoUploadCannotRemainIndefinitelyPending() {
  assert.match(enrichSource, /const PHOTO_UPLOAD_TIMEOUT_MS = 30000/, 'each photo upload has a bounded completion deadline');
  assert.match(enrichSource, /setTimeout\(\(\) => controller\.abort\('timeout'\), PHOTO_UPLOAD_TIMEOUT_MS\)/, 'a stalled fetch is explicitly aborted');
  assert.match(enrichSource, /status: timedOut \? 'failed' : error\.name === 'AbortError' \? 'cancelled' : 'failed'/, 'a timeout must become retryable failure rather than permanent Uploading');
  assert.match(enrichSource, /clearTimeout\(timeout\);\s*uploads\.delete\(photoId\);/s, 'the deadline and active upload entry are cleaned after every outcome');
}

function testFallbackAndExplicitRoutesRemainBounded() {
  assert.match(scanSource, /launchCamera_fallback/, 'bounded fallback wrapper remains available');
  assert.match(scanSource, /launchNativeDetector/, 'native BarcodeDetector route remains available');
  assert.match(scanSource, /launchQuaggaScanner/, 'Quagga2 route remains available');
  assert.match(scanSource, /launchZxingFallback/, 'html5-qrcode\/ZXing route remains available');
  assert.match(scanSource, /ai-photo-input/, 'photo input remains available');
  assert.match(scanSource, /manual-input/, 'manual and USB wedge input remains available');
  assert.match(scanSource, /capture\.registerCancellation\(\(\) => clearTimeout\(guidanceTimer\)\)/, 'YOLO guidance timer is session-owned');
  assert.match(scanSource, /clearTimeout\(nativeDetectTimer\)/, 'native fallback timer is cancelled on stop/rescan');
  assert.doesNotMatch(scanSource, /new Promise\(r => setTimeout\(r, (1500|2500)\)\)/, 'fallback transitions must not use orphanable global delays');
  assert.match(scanSource, /const scannerGeneration = new CaptureCore\.ScannerGeneration\(\)/, 'all camera engines share one generation owner');
  assert.match(scanSource, /const barcodes = await detector\.detect\(video\);\s*if \(!ownsNativeLoop\(\)\) return;/, 'native detection rechecks ownership immediately after detect resolves');
  assert.match(scanSource, /quaggaStartupGate\.run\(attempt/, 'Quagga startup must pass through the singleton serialization gate');
  assert.doesNotMatch(scanSource, /Quagga\.init\([\s\S]{0,500}ownsScannerGeneration[\s\S]{0,200}Quagga\.stop/, 'a stale init callback must never stop the global singleton');
  assert.match(scanSource, /await candidate\.start\([\s\S]+if \(!ownsScannerGeneration\(ownership, cameraId\)\) \{\s*try \{ await candidate\.stop\(\); \} catch \{\}/, 'late html5-qrcode start is stopped before publication');
  assert.match(scanSource, /if \(ownedStream && nativeStream !== ownedStream\) \{\s*ownedStream\.getTracks\(\)\.forEach\(t => t\.stop\(\)\);\s*return;/, 'attempt cleanup stops only its owned stream when a newer native stream is published');
}

async function testFailedNativeAcquisitionIsCleanedBeforeFallback() {
  const events = [];
  const track = { stopped: false, stop() { this.stopped = true; events.push('native-stop'); } };
  const stream = { getTracks: () => [track] };
  let currentStream = null;
  const video = { parentNode: {}, remove() { this.parentNode = null; events.push('video-remove'); }, async play() { throw new Error('video.play failed'); } };
  const realNativeLaunch = async (_cameraId, _ownership, attempt) => acquireNativeVideo({
    acquireStream: async () => { events.push('native-acquired'); return stream; },
    publishStream: (acquired) => { currentStream = acquired; attempt.stream = acquired; events.push('native-publish'); },
    clearPublishedStream: (acquired) => {
      if (currentStream === acquired) currentStream = null;
      if (attempt.stream === acquired) attempt.stream = null;
      events.push('native-clear');
    },
    createVideo: () => video,
    appendVideo: () => { events.push('video-publish'); },
    isOwner: () => true,
  });
  const launchCameraFallback = new Function(
    'launchNativeDetector', 'ownsScannerGeneration', 'stopNativeScanner', 'launchQuaggaScanner', 'launchZxingFallback',
    `let nativeDetecting = false; ${functionSource('launchCamera_fallback')}; return launchCamera_fallback;`
  )(
    realNativeLaunch,
    () => true,
    (ownedStream) => {
      assert.equal(ownedStream, currentStream, 'failed attempt cleans its acquired stream');
      ownedStream.getTracks().forEach((ownedTrack) => ownedTrack.stop());
      if (currentStream === ownedStream) currentStream = null;
    },
    async () => {
      assert.equal(track.stopped, true, 'native tracks must stop before Quagga is allowed');
      assert.equal(currentStream, null, 'native published state clears before Quagga is allowed');
      events.push('quagga-launch');
    },
    async () => { events.push('zxing-launch'); }
  );

  await launchCameraFallback('rear', { generation: 1 });
  assert.deepEqual(events, ['native-acquired', 'native-publish', 'video-publish', 'video-remove', 'native-clear', 'native-stop', 'quagga-launch']);
}

function testStaleNativeCleanupCannotStopNewOwner() {
  const createHarness = new Function(`
    let nativeStream = null;
    let nativeDetecting = true;
    let nativeScanSession = 7;
    let nativeDetectTimer = null;
    ${functionSource('stopNativeScanner')}
    return {
      setStream(stream) { nativeStream = stream; },
      stopNativeScanner,
      state() { return { nativeStream, nativeDetecting, nativeScanSession }; },
    };
  `);
  const harness = createHarness();
  let oldStops = 0;
  let newStops = 0;
  const oldStream = { getTracks: () => [{ stop: () => { oldStops++; } }] };
  const newStream = { getTracks: () => [{ stop: () => { newStops++; } }] };
  harness.setStream(newStream);

  harness.stopNativeScanner(oldStream);

  assert.equal(oldStops, 1, 'stale cleanup stops the stale attempt tracks');
  assert.equal(newStops, 0, 'stale cleanup cannot stop newer native tracks');
  assert.deepEqual(harness.state(), { nativeStream: newStream, nativeDetecting: true, nativeScanSession: 7 }, 'stale cleanup cannot invalidate the newer native engine');
}

async function run() {
  testContextPreservesExistingActionFlows();
  testExplicitEntriesSupersedePausedScannerResults();
  testOverlayHasNoTechnicalTelemetry();
  testSourceFrameAndSessionContracts();
  testQuaggaReaderNamesMatchVendoredBuild();
  testAddFromPhotoPrefersRearCameraOnUnlabelledMobileDevices();
  testPhotoCaptureHasOneDraftOwner();
  testMobilePhotoRemovalIsTouchSafeAndRetakeable();
  testPhotoCaptureAndAnalysisRemainBoundedAndIndependent();
  testAddFromPhotoUploadCannotRemainIndefinitelyPending();
  testFallbackAndExplicitRoutesRemainBounded();
  await testFailedNativeAcquisitionIsCleanedBeforeFallback();
  testStaleNativeCleanupCannotStopNewOwner();
  console.log('scanner-flow contract tests PASS');
}

if (require.main === module) run().catch((err) => { console.error(err); process.exitCode = 1; });
module.exports = { run };
