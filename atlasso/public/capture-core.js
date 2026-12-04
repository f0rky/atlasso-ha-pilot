'use strict';

/*
 * Deterministic capture helpers. This file intentionally has no DOM, network,
 * camera, storage, or clock dependencies so it can run in a browser or Node.
 */
(function exposeCaptureCore(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CaptureCore = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function captureCoreFactory() {
  function finitePositive(value, name) {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive finite number`);
    return value;
  }

  function coverTransform(sourceW, sourceH, viewportW, viewportH) {
    finitePositive(sourceW, 'sourceW');
    finitePositive(sourceH, 'sourceH');
    finitePositive(viewportW, 'viewportW');
    finitePositive(viewportH, 'viewportH');
    const scale = Math.max(viewportW / sourceW, viewportH / sourceH);
    const renderedW = sourceW * scale;
    const renderedH = sourceH * scale;
    const offsetX = (viewportW - renderedW) / 2;
    const offsetY = (viewportH - renderedH) / 2;
    const transform = { sourceW, sourceH, viewportW, viewportH, scale, renderedW, renderedH, offsetX, offsetY };
    transform.sourceToViewport = (point) => sourceToViewport(transform, point);
    transform.viewportToSource = (point) => viewportToSource(transform, point);
    return transform;
  }

  function sourceToViewport(transform, point) {
    return { x: transform.offsetX + point.x * transform.scale, y: transform.offsetY + point.y * transform.scale };
  }

  function viewportToSource(transform, point) {
    return { x: (point.x - transform.offsetX) / transform.scale, y: (point.y - transform.offsetY) / transform.scale };
  }

  function inverseCoverTransform(transform, point) {
    return viewportToSource(transform, point);
  }

  function paddedCrop(box, sourceW, sourceH, padding = 0.20) {
    finitePositive(sourceW, 'sourceW');
    finitePositive(sourceH, 'sourceH');
    if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y) || !Number.isFinite(box.width) || !Number.isFinite(box.height)) {
      throw new TypeError('box must contain finite x, y, width, and height');
    }
    if (!Number.isFinite(padding) || padding < 0) throw new RangeError('padding must be a non-negative finite number');
    const width = Math.max(0, box.width);
    const height = Math.max(0, box.height);
    const horizontal = width * padding;
    const vertical = height * padding;
    const left = Math.max(0, Math.min(sourceW - 1, box.x - horizontal));
    const top = Math.max(0, Math.min(sourceH - 1, box.y - vertical));
    const right = Math.max(left + 1, Math.min(sourceW, box.x + width + horizontal));
    const bottom = Math.max(top + 1, Math.min(sourceH, box.y + height + vertical));
    const x = Math.floor(left);
    const y = Math.floor(top);
    return { x, y, width: Math.max(1, Math.ceil(right) - x), height: Math.max(1, Math.ceil(bottom) - y) };
  }

  const SOURCE_FRAME_SPACE = 'source-frame-pixels';

  function sourceFrameDimensions(width, height) {
    return Object.freeze({
      space: SOURCE_FRAME_SPACE,
      width: finitePositive(width, 'source width'),
      height: finitePositive(height, 'source height'),
    });
  }

  function sourceBoxToViewport(box, source, viewportW, viewportH) {
    if (!source || source.space !== SOURCE_FRAME_SPACE) throw new TypeError('source-frame dimensions required');
    const transform = coverTransform(source.width, source.height, viewportW, viewportH);
    const topLeft = transform.sourceToViewport(box);
    return {
      x: topLeft.x,
      y: topLeft.y,
      width: box.width * transform.scale,
      height: box.height * transform.scale,
    };
  }

  function viewportPointToSource(point, source, viewportW, viewportH) {
    if (!source || source.space !== SOURCE_FRAME_SPACE) throw new TypeError('source-frame dimensions required');
    return coverTransform(source.width, source.height, viewportW, viewportH).viewportToSource(point);
  }

  function preferredRearCamera(devices) {
    const cameras = Array.isArray(devices) ? devices.filter((device) => device?.kind === 'videoinput') : [];
    const index = cameras.findIndex((device) => /back|rear|environment/i.test(String(device.label || '')) && device.deviceId);
    if (index >= 0) return { index, video: { deviceId: { exact: cameras[index].deviceId } } };
    // iOS commonly keeps labels blank after a handoff from another page. Do not
    // mistake its first enumerated device for the rear camera: ask the browser.
    return { index: null, video: { facingMode: { ideal: 'environment' } } };
  }

  function candidateEligibility(track, { minimumConfidence = 0.60 } = {}) {
    const render = Boolean(track && track.box && track.missedFrames === 0 &&
      Number.isFinite(track.confidence) && track.confidence >= 0 &&
      Number.isFinite(track.box.x) && Number.isFinite(track.box.y) &&
      Number.isFinite(track.box.width) && track.box.width > 0 &&
      Number.isFinite(track.box.height) && track.box.height > 0);
    const decode = Boolean(render && (track.pinned || (track.stable && track.confidence >= minimumConfidence)));
    return { render, decode };
  }

  // Issues immutable ownership tokens for asynchronous scanner launches. A token
  // is useful only until the next begin/invalidate boundary and only for the
  // camera it was issued for.
  class ScannerGeneration {
    constructor() {
      this.generation = 0;
      this.token = null;
    }

    begin(cameraId = null) {
      this.token = Object.freeze({ generation: ++this.generation, cameraId: cameraId || null });
      return this.token;
    }

    owns(token, cameraId = token?.cameraId ?? null) {
      return Boolean(token && token === this.token && token.generation === this.generation && token.cameraId === (cameraId || null));
    }

    invalidate() {
      this.generation++;
      this.token = null;
    }
  }

  // Serializes access to Quagga's process-wide singleton. Superseding an attempt
  // only invalidates its token; cleanup happens inside its exclusive gate slot,
  // before the next attempt is allowed to initialize the singleton.
  class SingletonStartupGate {
    constructor() {
      this.sequence = 0;
      this.current = null;
      this.tail = Promise.resolve();
    }

    begin(owner) {
      this.current = Object.freeze({ sequence: ++this.sequence, owner });
      return this.current;
    }

    invalidate() {
      this.sequence++;
      this.current = null;
    }

    owns(attempt) {
      return Boolean(attempt && attempt === this.current && attempt.sequence === this.sequence);
    }

    run(attempt, { isOwner, initialize, cleanup, start }) {
      const execute = async () => {
        if (!this.owns(attempt) || !isOwner(attempt.owner)) return false;
        try {
          await initialize();
        } catch (error) {
          try { await cleanup(); } catch {}
          throw error;
        }
        if (!this.owns(attempt) || !isOwner(attempt.owner)) {
          await cleanup();
          return false;
        }
        try {
          await start();
        } catch (error) {
          try { await cleanup(); } catch {}
          throw error;
        }
        if (!this.owns(attempt) || !isOwner(attempt.owner)) {
          await cleanup();
          return false;
        }
        return true;
      };
      const result = this.tail.catch(() => {}).then(execute);
      this.tail = result.then(() => {}, () => {});
      return result;
    }
  }

  async function acquireNativeVideo({ acquireStream, publishStream, clearPublishedStream, createVideo, appendVideo, isOwner }) {
    let stream = null;
    let video = null;
    try {
      stream = await acquireStream();
      if (!isOwner()) throw new Error('Stale native acquisition');
      publishStream(stream);
      video = createVideo(stream);
      appendVideo(video);
      await video.play();
      if (!isOwner()) throw new Error('Stale native acquisition');
      return { stream, video };
    } catch (error) {
      if (video?.parentNode) video.remove();
      if (stream) {
        clearPublishedStream(stream);
        stream.getTracks().forEach((track) => track.stop());
      }
      throw error;
    }
  }

  // Owns the immutable source snapshots and all asynchronous work for one camera
  // generation. Only one frame may be in inference; stopping invalidates frames,
  // worker replies, and registered timers together.
  class CaptureSession {
    constructor(sessionId) {
      if (!Number.isInteger(sessionId) || sessionId < 1) throw new RangeError('sessionId must be a positive integer');
      this.sessionId = sessionId;
      this.nextFrameId = 0;
      this.lastResultFrameId = 0;
      this.inFlightFrameId = null;
      this.frames = new Map();
      this.cancellations = new Set();
      this.active = true;
    }

    beginFrame(snapshot, width, height) {
      if (!this.active || this.inFlightFrameId !== null) return null;
      if (!snapshot || snapshot.width !== width || snapshot.height !== height) throw new TypeError('snapshot dimensions must match source frame');
      const frameId = ++this.nextFrameId;
      const frame = Object.freeze({ sessionId: this.sessionId, frameId, source: sourceFrameDimensions(width, height), snapshot });
      this.frames.set(frameId, frame);
      this.inFlightFrameId = frameId;
      return frame;
    }

    acceptResult(message) {
      if (!this.active || !message || message.sessionId !== this.sessionId ||
          message.frameId !== this.inFlightFrameId || message.frameId <= this.lastResultFrameId) return null;
      const frame = this.frames.get(message.frameId);
      if (!frame || message.width !== frame.source.width || message.height !== frame.source.height) return null;
      this.lastResultFrameId = message.frameId;
      this.inFlightFrameId = null;
      this.frames.clear();
      return frame;
    }

    rejectResult(message) {
      if (!this.active || !message || message.sessionId !== this.sessionId || message.frameId !== this.inFlightFrameId) return false;
      this.frames.delete(message.frameId);
      this.inFlightFrameId = null;
      return true;
    }

    isCurrent(sessionId, frameId) {
      return this.active && sessionId === this.sessionId && frameId === this.lastResultFrameId;
    }

    registerCancellation(cancel) {
      if (typeof cancel !== 'function') throw new TypeError('cancel must be a function');
      if (!this.active) { cancel(); return () => {}; }
      this.cancellations.add(cancel);
      return () => this.cancellations.delete(cancel);
    }

    stop() {
      if (!this.active) return;
      this.active = false;
      this.frames.clear();
      this.inFlightFrameId = null;
      for (const cancel of this.cancellations) cancel();
      this.cancellations.clear();
    }
  }

  class BarcodeAcceptanceGate {
    constructor({ evidenceWindowMs = 750, cooldownMs = 2500 } = {}) {
      if (evidenceWindowMs < 0 || cooldownMs < 0) throw new RangeError('gate durations must be non-negative');
      this.evidenceWindowMs = evidenceWindowMs;
      this.cooldownMs = cooldownMs;
      // Keep independent evidence for each code. A noisy decode of another code
      // must not erase corroboration that was already earned by the real code.
      this.evidence = new Map();
      this.acceptedAt = new Map();
    }

    read(value, timestamp, format) {
      if (value === undefined || value === null || value === '') return null;
      if (!Number.isFinite(timestamp)) throw new TypeError('timestamp must be finite');
      const key = String(value);
      if (!isValidAutomaticBarcode(key, format)) return null;
      const lastAccepted = this.acceptedAt.get(key);
      if (lastAccepted !== undefined && timestamp - lastAccepted < this.cooldownMs) return null;
      const previous = this.evidence.get(key);
      if (previous !== undefined && timestamp - previous <= this.evidenceWindowMs) {
        this.evidence.delete(key);
        this.acceptedAt.set(key, timestamp);
        return key;
      }
      this.evidence.set(key, timestamp);
      for (const [candidate, seenAt] of this.evidence) {
        if (timestamp - seenAt > this.evidenceWindowMs) this.evidence.delete(candidate);
      }
      return null;
    }
  }

  function checksumMatches(digits) {
    let sum = 0;
    for (let i = 0; i < digits.length - 1; i++) sum += Number(digits[i]) * ((digits.length - 2 - i) % 2 === 0 ? 3 : 1);
    return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]);
  }

  function isValidEan8(value) { return /^\d{8}$/.test(value) && checksumMatches(value); }
  function isValidEan13(value) { return /^\d{13}$/.test(value) && checksumMatches(value); }
  function isValidUpcA(value) { return /^\d{12}$/.test(value) && checksumMatches(value); }
  function expandUpcE(value) {
    if (!/^\d{8}$/.test(value)) return null;
    const ns = value[0]; const body = value.slice(1, 7); const check = value[7];
    const d = body.split('');
    let upca;
    if (d[5] <= '2') upca = `${ns}${d[0]}${d[1]}${d[5]}0000${d[2]}${d[3]}${d[4]}${check}`;
    else if (d[5] === '3') upca = `${ns}${d[0]}${d[1]}${d[2]}00000${d[3]}${d[4]}${check}`;
    else if (d[5] === '4') upca = `${ns}${d[0]}${d[1]}${d[2]}${d[3]}00000${d[4]}${check}`;
    else upca = `${ns}${d[0]}${d[1]}${d[2]}${d[3]}${d[4]}0000${d[5]}${check}`;
    return upca;
  }
  function isValidUpcE(value) { const expanded = expandUpcE(value); return Boolean(expanded && isValidUpcA(expanded)); }
  function normalizedFormat(format) { return String(format || '').trim().replace(/[\s-]+/g, '_').toUpperCase(); }
  function isValidAutomaticBarcode(value, format) {
    switch (normalizedFormat(format)) {
      case 'EAN_8': return isValidEan8(value);
      case 'EAN_13': return isValidEan13(value);
      case 'UPC_A': return isValidUpcA(value);
      case 'UPC_E': return isValidUpcE(value);
      default: return true; // Code 128/39 and unknown symbologies still need corroboration.
    }
  }

  function iou(a, b) {
    const left = Math.max(a.x, b.x);
    const top = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
    const union = a.width * a.height + b.width * b.height - intersection;
    return union > 0 ? intersection / union : 0;
  }

  function cloneTrack(track) {
    return {
      id: track.id,
      label: track.label,
      box: { ...track.box },
      confidence: track.confidence,
      observations: track.observations,
      stableObservations: track.stableObservations,
      stable: track.stable,
      missedFrames: track.missedFrames,
      pinned: track.pinned,
      selected: track.selected,
      bestCrop: track.bestCrop ? { ...track.bestCrop, box: { ...track.bestCrop.box } } : null,
    };
  }

  class DetectionTracker {
    constructor({ iouThreshold = 0.35, stabilityIouThreshold = 0.55, emaAlpha = 0.35, minObservations = 2, minStableObservations = minObservations, maxMissedFrames = 3 } = {}) {
      if (!Number.isFinite(iouThreshold) || iouThreshold <= 0 || iouThreshold > 1) throw new RangeError('iouThreshold must be in (0, 1]');
      if (!Number.isFinite(emaAlpha) || emaAlpha <= 0 || emaAlpha > 1) throw new RangeError('emaAlpha must be in (0, 1]');
      if (!Number.isInteger(minObservations) || minObservations < 1) throw new RangeError('minObservations must be a positive integer');
      if (!Number.isFinite(stabilityIouThreshold) || stabilityIouThreshold <= 0 || stabilityIouThreshold > 1) throw new RangeError('stabilityIouThreshold must be in (0, 1]');
      if (!Number.isInteger(minStableObservations) || minStableObservations < 1) throw new RangeError('minStableObservations must be a positive integer');
      if (!Number.isInteger(maxMissedFrames) || maxMissedFrames < 0) throw new RangeError('maxMissedFrames must be a non-negative integer');
      this.iouThreshold = iouThreshold;
      this.emaAlpha = emaAlpha;
      this.minObservations = minObservations;
      this.stabilityIouThreshold = stabilityIouThreshold;
      this.minStableObservations = minStableObservations;
      this.maxMissedFrames = maxMissedFrames;
      this.lastFrameId = -Infinity;
      this.nextId = 1;
      this.tracks = [];
      this.selectedId = null;
      this.pinnedId = null;
    }

    update({ frameId, detections = [] }) {
      if (!Number.isFinite(frameId)) throw new TypeError('frameId must be finite');
      if (frameId <= this.lastFrameId) return { stale: true, tracks: this.getTracks() };
      this.lastFrameId = frameId;
      const candidates = detections
        .filter((d) => d && d.box && Number.isFinite(d.confidence) &&
          Number.isFinite(d.box.x) && Number.isFinite(d.box.y) &&
          Number.isFinite(d.box.width) && d.box.width > 0 &&
          Number.isFinite(d.box.height) && d.box.height > 0)
        .sort((a, b) => b.confidence - a.confidence || a.box.x - b.box.x || a.box.y - b.box.y)
        .filter((d, index, all) => !all.slice(0, index).some((other) => iou(other.box, d.box) >= this.iouThreshold));
      const unmatched = new Set(this.tracks.map((track) => track.id));
      for (const detection of candidates) {
        const match = this.tracks
          .filter((track) => unmatched.has(track.id) && (!detection.label || !track.label || track.label === detection.label))
          .map((track) => ({ track, score: iou(track.box, detection.box) }))
          .filter(({ score }) => score >= this.iouThreshold)
          .sort((a, b) => b.score - a.score || a.track.id - b.track.id)[0];
        if (match) {
          const track = match.track;
          unmatched.delete(track.id);
          track.box = smoothBox(track.box, detection.box, this.emaAlpha);
          track.confidence = smooth(track.confidence, detection.confidence, this.emaAlpha);
          track.observations += 1;
          track.stableObservations = match.score >= this.stabilityIouThreshold ? track.stableObservations + 1 : 1;
          track.stable = track.stableObservations >= this.minStableObservations;
          track.missedFrames = 0;
          if (detection.confidence >= track.bestCrop.score) track.bestCrop = { score: detection.confidence, box: { ...detection.box }, frameId };
        } else {
          const track = {
            id: this.nextId++, label: detection.label || null, box: { ...detection.box }, confidence: detection.confidence,
            observations: 1, stableObservations: 1, stable: this.minStableObservations <= 1, missedFrames: 0, pinned: false, selected: false,
            bestCrop: { score: detection.confidence, box: { ...detection.box }, frameId },
          };
          this.tracks.push(track);
          unmatched.delete(track.id);
        }
      }
      for (const id of unmatched) {
        const track = this.tracks.find((candidate) => candidate.id === id);
        if (track) track.missedFrames += 1;
        if (track) track.stable = false;
      }
      // A user-selected/pinned object remains actionable even if it leaves view.
      // It is removed only after explicit unpin/rescan, never merely by detector misses.
      this.tracks = this.tracks.filter((track) =>
        track.missedFrames <= this.maxMissedFrames || track.id === this.selectedId || track.id === this.pinnedId
      );
      if (!this.tracks.some((track) => track.id === this.selectedId)) this.selectedId = null;
      if (!this.tracks.some((track) => track.id === this.pinnedId)) this.pinnedId = null;
      this.syncSelection();
      return { stale: false, tracks: this.getTracks() };
    }

    select(id) { this.selectedId = id; this.syncSelection(); return this.getTracks(); }
    pin(id) { this.pinnedId = id; this.selectedId = id; this.syncSelection(); return this.getTracks(); }
    unpin() { this.pinnedId = null; this.selectedId = null; this.syncSelection(); return this.getTracks(); }
    syncSelection() {
      for (const track of this.tracks) {
        track.pinned = track.id === this.pinnedId;
        track.selected = track.id === this.selectedId;
      }
    }
    getTracks() {
      return this.tracks
        .filter((track) => track.observations >= this.minObservations)
        .slice()
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(b.selected) - Number(a.selected) || b.confidence - a.confidence || a.id - b.id)
        .map(cloneTrack);
    }
  }

  function smooth(oldValue, newValue, alpha) { return oldValue * (1 - alpha) + newValue * alpha; }
  function smoothBox(oldBox, newBox, alpha) {
    return {
      x: smooth(oldBox.x, newBox.x, alpha), y: smooth(oldBox.y, newBox.y, alpha),
      width: smooth(oldBox.width, newBox.width, alpha), height: smooth(oldBox.height, newBox.height, alpha),
    };
  }

  function createDraftState() {
    return { fields: {}, fieldMeta: {}, userOwned: {}, photos: [], requestGenerations: {}, resolution: {}, confirmed: false, finalized: false };
  }

  function sourcePriority(source) {
    return ({ user: 100, lookup: 80, local: 80, barcode: 80, classifier: 40, unknown: 0 })[source] || 20;
  }

  function reduceDraft(state, action) {
    const current = state || createDraftState();
    const next = { ...current, fields: { ...current.fields }, fieldMeta: { ...current.fieldMeta }, userOwned: { ...current.userOwned }, photos: current.photos.slice(), requestGenerations: { ...current.requestGenerations }, resolution: { ...current.resolution } };
    switch (action && action.type) {
      case 'requestStarted':
        next.requestGenerations[action.request] = Math.max(next.requestGenerations[action.request] || 0, action.generation);
        return next;
      case 'userEdit':
        next.fields[action.field] = action.value;
        next.userOwned[action.field] = true;
        next.fieldMeta[action.field] = { source: 'user', confidence: 1 };
        return next;
      case 'addPhoto':
        next.photos.push({ ...action.photo });
        return next;
      case 'confirm':
        next.confirmed = true;
        return next;
      case 'finalize':
        next.finalized = Boolean(next.confirmed);
        return next;
      case 'mergeResult': {
        if (next.requestGenerations[action.request] !== action.generation) return current;
        next.resolution[action.request] = { status: action.status || 'unknown', generation: action.generation };
        for (const [field, incoming] of Object.entries(action.fields || {})) {
          if (!incoming || incoming.value === undefined || incoming.value === null || incoming.value === '' || next.userOwned[field]) continue;
          const oldMeta = next.fieldMeta[field];
          const blank = next.fields[field] === undefined || next.fields[field] === null || next.fields[field] === '';
          if (blank || sourcePriority(incoming.source) >= sourcePriority(oldMeta && oldMeta.source)) {
            next.fields[field] = incoming.value;
            next.fieldMeta[field] = { source: incoming.source || action.request || 'unknown', confidence: incoming.confidence ?? null, verified: Boolean(incoming.verified) };
          }
        }
        return next;
      }
      default:
        return current;
    }
  }

  return { SOURCE_FRAME_SPACE, sourceFrameDimensions, sourceBoxToViewport, viewportPointToSource, preferredRearCamera, candidateEligibility, ScannerGeneration, SingletonStartupGate, acquireNativeVideo, CaptureSession, coverTransform, sourceToViewport, viewportToSource, inverseCoverTransform, paddedCrop, BarcodeAcceptanceGate, DetectionTracker, createDraftState, reduceDraft, iou, isValidEan8, isValidEan13, isValidUpcA, isValidUpcE, isValidAutomaticBarcode };
}));
