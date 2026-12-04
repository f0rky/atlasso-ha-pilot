/**
 * NiimPrint — Web Bluetooth print service for Niimbot D110
 *
 * Wraps @mmote/niimbluelib (loaded as global `niimbluelib` via UMD script tag).
 * Handles platform detection, iOSWebBLE interstitial, connect/print/disconnect,
 * error classification, and last-device persistence in localStorage.
 */

const LAST_DEVICE_KEY = 'atlasso-niim-last-device';

/** Detect if running on iOS (iPhone/iPad) */
function isIos() {
  return /iP(hone|ad|od)/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/** Detect if running in Safari (not Chrome/Firefox on iOS) */
function isIosSafari() {
  if (!isIos()) return false;
  const ua = navigator.userAgent;
  return /Safari/.test(ua) && !/CriOS|FxiOS|OPiOS|mercury/.test(ua);
}

/** Translate raw BLE/niimbluelib errors into user-friendly messages */
function classifyError(err) {
  const msg = (err?.message || String(err)).toLowerCase();
  if (msg.includes('user cancelled') || msg.includes('chooser cancelled') ||
      err?.name === 'NotFoundError') {
    return 'Print cancelled.';
  }
  if (err?.name === 'NotSupportedError' || msg.includes('not supported')) {
    return 'Bluetooth is not supported on this device or browser.';
  }
  if (msg.includes('rfid') || msg.includes('tag')) {
    return 'RFID tag not detected — use genuine Niimbot label rolls only.';
  }
  if (msg.includes('timeout') || msg.includes('timed out')) {
    return 'Printer timed out. Move closer and try again.';
  }
  if (msg.includes('connection') || msg.includes('disconnect') || msg.includes('gatt')) {
    return 'Connection lost. Move closer and try again.';
  }
  return `Print failed: ${err?.message || err}`;
}

/**
 * Fetch the label PNG from the Atlasso label API and draw it onto a canvas
 * sized for the D110 printhead (96px wide at 203 dpi, ~12mm).
 *
 * The canvas is sized to 96px wide with proportional height so the barcode
 * fits within the 12mm label roll. ImageEncoder will encode the resulting canvas.
 */
async function labelToCanvas(atlassoId, itemName) {
  const PRINTHEAD_PX = 96;
  const url = window.atlassoUrl(`/api/labels/${encodeURIComponent(atlassoId)}?text=${encodeURIComponent((itemName || '').slice(0, 20))}`);

  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('Failed to load label image'));
    img.src = url;
  });

  // Scale to printhead width, maintain aspect ratio
  const scale = PRINTHEAD_PX / img.naturalWidth;
  const h = Math.round(img.naturalHeight * scale);

  const canvas = document.createElement('canvas');
  canvas.width = PRINTHEAD_PX;
  canvas.height = h;

  const ctx = canvas.getContext('2d');
  // White background (thermal printers treat non-white as black)
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  return canvas;
}

/** Shared NiimbotBluetoothClient instance (one at a time) */
let _client = null;

function getClient() {
  if (!_client) {
    _client = new niimbluelib.NiimbotBluetoothClient();
  }
  return _client;
}

function destroyClient() {
  _client = null;
}

const NiimPrint = {
  /**
   * True when Web Bluetooth API is available (native or iOSWebBLE polyfill).
   * On iOS Safari without iOSWebBLE, navigator.bluetooth is undefined.
   */
  isBluetoothAvailable() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  },

  isIos,
  isIosSafari,

  /** Device name stored from last successful connection */
  getLastDeviceName() {
    return localStorage.getItem(LAST_DEVICE_KEY) || null;
  },

  /**
   * Connect to a Niimbot printer via BLE picker.
   * Stores device name in localStorage on success.
   * @returns {Promise<string>} device name
   * @throws user-friendly error string
   */
  async connect() {
    try {
      const client = getClient();
      if (client.isConnected()) {
        await client.disconnect();
      }
      const info = await client.connect();
      const name = info?.deviceName || 'Niimbot printer';
      localStorage.setItem(LAST_DEVICE_KEY, name);
      return name;
    } catch (err) {
      destroyClient();
      throw new Error(classifyError(err));
    }
  },

  /**
   * Print a label for the given item.
   * Connects first if not already connected.
   * @param {string} atlassoId  Item's Atlasso ID (for label API)
   * @param {string} itemName   Item name (for label text)
   * @param {function} [onProgress]  Called with 0–100 progress
   */
  async print(atlassoId, itemName, onProgress) {
    const { NiimbotBluetoothClient, ImageEncoder, LabelType } = niimbluelib;
    let client;
    try {
      client = getClient();

      if (!client.isConnected()) {
        const info = await client.connect();
        const name = info?.deviceName || 'Niimbot printer';
        localStorage.setItem(LAST_DEVICE_KEY, name);
      }

      // Fetch printer info to determine the correct print task
      await client.fetchPrinterInfo();

      const taskName = client.getPrintTaskType() ?? 'D110';

      // Build canvas from label API
      const canvas = await labelToCanvas(atlassoId, itemName);
      const encodedImage = ImageEncoder.encodeCanvas(canvas, 'left');

      if (onProgress) {
        client.on('printprogress', (evt) => {
          const pct = Math.round(
            ((evt.page - 1) / evt.pagesTotal + evt.pagePrintProgress / 100 / evt.pagesTotal) * 100
          );
          onProgress(Math.min(pct, 99));
        });
      }

      const printTask = client.abstraction.newPrintTask(taskName, {
        totalPages: 1,
        labelType: LabelType.WithGaps,
        density: 3,
        statusPollIntervalMs: 100,
        statusTimeoutMs: 10000,
        pageTimeoutMs: 15000,
      });

      await printTask.printInit();
      await printTask.printPage(encodedImage, 1);
      await printTask.waitForPageFinished();
      await printTask.waitForFinished();
      await client.abstraction.printEnd();

      if (onProgress) onProgress(100);
    } catch (err) {
      // On error, destroy client so next attempt starts fresh
      if (client) {
        try { await client.disconnect(); } catch (_) {}
        destroyClient();
      }
      throw new Error(classifyError(err));
    }
  },

  async disconnect() {
    if (_client) {
      try { await _client.disconnect(); } catch (_) {}
      destroyClient();
    }
  },
};

window.NiimPrint = NiimPrint;
