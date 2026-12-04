/**
 * scanning-worker.js — Atlasso barcode detection web worker
 *
 * Stage 1 of the smart scanning pipeline: uses onnxruntime-web to run a
 * YOLOv8n barcode detection model and returns bounding boxes for all barcodes
 * visible in the current video frame. The main thread handles Stage 2 (crop +
 * decode with BarcodeDetector / ZXing).
 *
 * Message protocol (main → worker):
 *   { type: 'init' }                            — preload model in background
 *   { type: 'detect', sessionId, frameId, pixels, width, height }
 *                                               — versioned RGBA frame snapshot
 *
 * Message protocol (worker → main):
 *   { type: 'status',       text }              — progress text for the badge
 *   { type: 'ready' }                           — model loaded, detection active
 *   { type: 'no-model' }                        — model failed; fallback needed
 *   { type: 'boxes', sessionId, frameId, width, height, boxes }
 *                                               — boxes in the exact source frame px
 *   { type: 'detect-error', sessionId, frameId, text }
 *                                               — non-fatal single-frame error
 */

// ── Model config ──────────────────────────────────────────────────────────────
// RezaNavazani/barcode_detection (HuggingFace) — YOLOv8 barcode detection, ~12 MB.
// This is the primary ONNX-exported barcode detection model.
//
// Fallback URL is the Piero2411 repo — NOTE: that repo only has a .pt file,
// so the fallback will 404.  A future improvement is to host our own ONNX export:
//   pip install ultralytics
//   yolo export model=YOLOV8s_Barcode_Detection.pt format=onnx imgsz=640
// then update MODEL_URL_FALLBACK to the self-hosted URL.
const MODEL_URL          = 'https://huggingface.co/RezaNavazani/barcode_detection/resolve/main/ONNX/yolov8_barcode_detection.onnx';
const MODEL_URL_FALLBACK = 'https://huggingface.co/Piero2411/YOLOV8s-Barcode-Detection/resolve/main/best.onnx';
const MODEL_CACHE        = 'atlasso-yolo-v1';
const INPUT_W      = 640;
const INPUT_H      = 640;
// Calibrated conservatively: weak boxes cause noisy crop decodes and visual churn.
const CONF_THRESH  = 0.52;
const IOU_THRESH   = 0.45;
const MAX_DET      = 10;

// ── onnxruntime-web — loaded via importScripts ────────────────────────────────
importScripts('https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort.min.js');

let session    = null;
let modelReady = false;
let loadingP   = null; // single in-flight Promise guard

// ── Model loading ─────────────────────────────────────────────────────────────

async function loadModel() {
  if (modelReady) return true;
  if (loadingP) return loadingP;

  loadingP = (async () => {
    postMessage({ type: 'status', text: 'YOLO — loading model…' });

    let bytes = null;

    // Cache API check first
    try {
      const cache  = await caches.open(MODEL_CACHE);
      const cached = await cache.match(MODEL_URL);
      if (cached) {
        bytes = await cached.arrayBuffer();
        postMessage({ type: 'status', text: 'YOLO — loading from cache…' });
      }
    } catch { /* cache not available in this context */ }

    if (!bytes) {
      postMessage({ type: 'status', text: 'YOLO — downloading model (~12 MB)…' });
      try {
        // Try primary URL; fall back to alternate if non-OK (e.g. 404, rate-limit)
        let res = await fetch(MODEL_URL);
        if (!res.ok) {
          postMessage({ type: 'status', text: `YOLO — primary URL returned ${res.status}, trying fallback…` });
          res = await fetch(MODEL_URL_FALLBACK);
          if (!res.ok) throw new Error(`HTTP ${res.status} on both URLs`);
        }
        bytes = await res.arrayBuffer();
        // Persist for next load — cache under primary URL so SW can serve it
        try {
          const cache = await caches.open(MODEL_CACHE);
          await cache.put(MODEL_URL, new Response(bytes.slice(0)));
        } catch {}
      } catch (err) {
        // Status BEFORE no-model — main thread terminates the worker on no-model,
        // so any message posted after it may never be seen.
        postMessage({ type: 'status', text: `YOLO — model load failed: ${err.message}` });
        postMessage({ type: 'no-model' });
        loadingP = null;
        return false;
      }
    }

    // ── ORT session creation ──────────────────────────────────────────────────
    // Always use plain WASM (no SIMD, no threading).
    //
    // SIMD WASM requires SharedArrayBuffer which in turn requires the server to
    // send COOP+COEP headers.  Most mobile servers (including typical dev and
    // production setups) do not send these, so the SIMD WASM binary fails to
    // load and ORT throws before the session is created.
    //
    // At 5 fps the SIMD throughput advantage (~2×) is irrelevant — the
    // bottleneck is the first model download, not inference speed.
    //
    // numThreads=1 and proxy=false because we are already inside a Web Worker;
    // a proxy worker would be a nested worker with no benefit.
    ort.env.wasm.wasmPaths  = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/';
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd       = false; // must be set BEFORE first InferenceSession.create
    ort.env.wasm.proxy      = false;

    try {
      postMessage({ type: 'status', text: 'YOLO — initialising ORT…' });
      session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
    } catch (err) {
      postMessage({ type: 'status', text: `YOLO — ORT init failed: ${err.message}` });
      postMessage({ type: 'no-model' });
      loadingP = null;
      return false;
    }

    modelReady = true;
    postMessage({ type: 'ready' });
    postMessage({ type: 'status', text: 'YOLO — active' });
    return true;
  })();

  return loadingP;
}

// ── Pre-processing ────────────────────────────────────────────────────────────
// Resize + normalise RGBA frame → CHW float32 tensor [1, 3, INPUT_H, INPUT_W]
// Uses simple nearest-neighbour stretch (no letterboxing for speed).

function preprocess(pixels, srcW, srcH) {
  const n      = INPUT_W * INPUT_H;
  const float  = new Float32Array(3 * n);
  const scaleX = srcW / INPUT_W;
  const scaleY = srcH / INPUT_H;

  for (let y = 0; y < INPUT_H; y++) {
    const srcY = Math.floor(y * scaleY);
    for (let x = 0; x < INPUT_W; x++) {
      const srcX = Math.floor(x * scaleX);
      const si   = (srcY * srcW + srcX) * 4;
      const di   = y * INPUT_W + x;
      float[di]          = pixels[si]     / 255; // R
      float[n  + di]     = pixels[si + 1] / 255; // G
      float[2 * n + di]  = pixels[si + 2] / 255; // B
    }
  }

  return new ort.Tensor('float32', float, [1, 3, INPUT_H, INPUT_W]);
}

// ── Post-processing ───────────────────────────────────────────────────────────
// YOLOv8 ONNX export can produce two layouts:
//   Standard:   [1, 4+nc, 8400]  — rows = attributes, cols = anchors
//   Transposed: [1, 8400, 4+nc]  — rows = anchors, cols = attributes
// We detect which layout is in use by comparing the last two dims: the anchor
// count for 640×640 is 8400 (80²+40²+20²), so whichever dim is larger is anchors.

let debugLogDone = false;

function postprocess(output, srcW, srcH) {
  const data = output.data;
  const dims = output.dims;

  const d1 = dims[dims.length - 2];
  const d2 = dims[dims.length - 1];

  // Log shape on first inference so we can verify against the real model
  if (!debugLogDone) {
    debugLogDone = true;
    const msg = `[YOLO-DEBUG] output: name="${session.outputNames[0]}" dims=[${dims.join(',')}] (d1=${d1}, d2=${d2}) → layout=${d1 > d2 ? 'transposed [anchors,attrs]' : 'standard [attrs,anchors]'}`;
    console.log(msg);
    postMessage({ type: 'status', text: msg });
  }

  // transposed = true  → data[anchor * numAttrs + attr]
  // transposed = false → data[attr * numAnchors + anchor]
  const transposed  = d1 > d2;
  const numAnchors  = transposed ? d1 : d2;
  const numAttrs    = transposed ? d2 : d1;

  const sx = srcW / INPUT_W;
  const sy = srcH / INPUT_H;
  const raw = [];

  for (let i = 0; i < numAnchors; i++) {
    let cx, cy, bw, bh, conf;

    if (transposed) {
      const base = i * numAttrs;
      cx = data[base];
      cy = data[base + 1];
      bw = data[base + 2];
      bh = data[base + 3];
      conf = 0;
      for (let a = 4; a < numAttrs; a++) {
        const s = data[base + a];
        if (s > conf) conf = s;
      }
    } else {
      cx = data[0 * numAnchors + i];
      cy = data[1 * numAnchors + i];
      bw = data[2 * numAnchors + i];
      bh = data[3 * numAnchors + i];
      conf = 0;
      for (let r = 4; r < numAttrs; r++) {
        const s = data[r * numAnchors + i];
        if (s > conf) conf = s;
      }
    }

    if (conf < CONF_THRESH) continue;

    const x1 = Math.max(0, (cx - bw / 2) * sx);
    const y1 = Math.max(0, (cy - bh / 2) * sy);
    const x2 = Math.min(srcW, (cx + bw / 2) * sx);
    const y2 = Math.min(srcH, (cy + bh / 2) * sy);

    if (x2 <= x1 || y2 <= y1) continue;
    raw.push({ x1, y1, x2, y2, conf });
  }

  return nms(raw);
}

// Greedy NMS — sort by confidence, suppress overlapping boxes
function nms(boxes) {
  boxes.sort((a, b) => b.conf - a.conf);
  const kept       = [];
  const suppressed = new Set();

  for (let i = 0; i < boxes.length; i++) {
    if (suppressed.has(i)) continue;
    kept.push(boxes[i]);
    if (kept.length >= MAX_DET) break;
    for (let j = i + 1; j < boxes.length; j++) {
      if (!suppressed.has(j) && iou(boxes[i], boxes[j]) > IOU_THRESH) {
        suppressed.add(j);
      }
    }
  }
  return kept;
}

function iou(a, b) {
  const ix1   = Math.max(a.x1, b.x1);
  const iy1   = Math.max(a.y1, b.y1);
  const ix2   = Math.min(a.x2, b.x2);
  const iy2   = Math.min(a.y2, b.y2);
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  const areaA = (a.x2 - a.x1) * (a.y2 - a.y1);
  const areaB = (b.x2 - b.x1) * (b.y2 - b.y1);
  return inter / (areaA + areaB - inter + 1e-6);
}

// ── Message handler ───────────────────────────────────────────────────────────

let inferring = false; // guard against stacked detect calls

self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    loadModel(); // fire-and-forget; result arrives via postMessage
    return;
  }

  if (data.type === 'detect') {
    if (inferring) return; // drop frame if previous inference still running
    inferring = true;

    if (!modelReady) {
      const ok = await loadModel();
      if (!ok) { inferring = false; return; }
    }

    try {
      const { pixels, width, height, sessionId, frameId } = data;
      const tensor  = preprocess(pixels, width, height);
      const feeds   = { [session.inputNames[0]]: tensor };
      const outputs = await session.run(feeds);
      const raw     = outputs[session.outputNames[0]];
      const boxes   = postprocess(raw, width, height);
      // Echo the main thread's version metadata. It is deliberately attached to
      // the inference result rather than derived here: only the captured source
      // snapshot with the same session/frame pair is safe to crop and decode.
      postMessage({ type: 'boxes', sessionId, frameId, width, height, boxes });
    } catch (err) {
      postMessage({ type: 'detect-error', sessionId: data.sessionId, frameId: data.frameId, text: err.message });
    }

    inferring = false;
  }
};
