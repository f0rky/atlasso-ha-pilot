/**
 * sw.js — Atlasso service worker
 *
 * Responsibilities:
 *   1. Cache the YOLO ONNX model (~30 MB) after first download so subsequent
 *      page loads and offline sessions don't re-fetch it from HuggingFace.
 *   2. Cache the onnxruntime-web WASM binaries and the zxing-js library to
 *      ensure the scanning pipeline works offline after first visit.
 *
 * All other requests (API calls, HTML, CSS, JS) pass through without caching
 * so the app always gets fresh data and the latest code.
 */

const CACHE_NAME = 'atlasso-yolo-v1'; // keep in sync with scanning-worker.js

// URLs to cache aggressively on first fetch
const CACHE_URLS = new Set([
  // YOLO model — RezaNavazani/barcode_detection (~12 MB YOLOv8 ONNX)
  'https://huggingface.co/RezaNavazani/barcode_detection/resolve/main/ONNX/yolov8_barcode_detection.onnx',
  // onnxruntime-web WASM bundles
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort.min.js',
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort-wasm-simd.wasm',
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort-wasm.wasm',
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort-wasm-simd-threaded.wasm',
  // zxing crop-decode library
  'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js',
]);

// ── Install ───────────────────────────────────────────────────────────────────
// Don't pre-cache anything on install — the 30 MB model shouldn't be
// downloaded until the user actually opens the scan page.
self.addEventListener('install', () => {
  self.skipWaiting();
});

// ── Activate ──────────────────────────────────────────────────────────────────
// Purge any caches from older SW versions so stale WASM/model files are cleared.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(k => k.startsWith('atlasso-yolo-') && k !== CACHE_NAME)
          .map(k => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

// ── Fetch ─────────────────────────────────────────────────────────────────────
// Cache-first for model / WASM / library assets; network-only for everything else.
self.addEventListener('fetch', (event) => {
  const url = event.request.url;

  if (!CACHE_URLS.has(url)) return; // let browser handle normally

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Serve from cache if available
      const cached = await cache.match(event.request);
      if (cached) return cached;

      // Fetch from network and cache the response
      try {
        const response = await fetch(event.request);
        if (response.ok) {
          // Clone before consuming — cache gets the clone
          cache.put(event.request, response.clone());
        }
        return response;
      } catch (err) {
        // Offline and not in cache: let the error propagate naturally
        throw err;
      }
    })
  );
});
