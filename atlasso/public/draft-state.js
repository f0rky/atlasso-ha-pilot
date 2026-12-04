'use strict';

/* Client-only in-progress draft reducer. No DOM, network, storage, or clock. */
(function exposeDraftState(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DraftState = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function draftStateFactory() {
  const blank = (value) => value === undefined || value === null || value === '';
  const clonePhoto = (photo) => ({ ...photo });

  function createDraftState({ barcode = '' } = {}) {
    return {
      barcode,
      fields: barcode ? { barcode } : {},
      fieldMeta: barcode ? { barcode: { source: 'barcode', confidence: 1, verified: true } } : {},
      userOwned: {},
      photos: [],
      requests: {},
      confirmed: false,
      finalized: false,
    };
  }

  function clone(state) {
    return {
      ...state,
      fields: { ...state.fields }, fieldMeta: { ...state.fieldMeta }, userOwned: { ...state.userOwned },
      photos: state.photos.map(clonePhoto), requests: { ...state.requests },
    };
  }

  function reducer(state, action) {
    const current = state || createDraftState();
    if (!action || !action.type) return current;
    const next = clone(current);
    switch (action.type) {
      case 'requestStarted':
        next.requests[action.name] = Math.max(next.requests[action.name] || 0, action.generation);
        return next;
      case 'mergeResolution': {
        if (next.requests[action.name] !== action.generation) return current;
        let changed = false;
        for (const field of action.fields || []) {
          if (!field || !field.field || blank(field.value) || next.userOwned[field.field]) continue;
          const old = next.fieldMeta[field.field];
          const oldVerified = Boolean(old?.verified);
          // Facts can replace suggestions, but a later suggestion cannot replace a fact.
          if (blank(next.fields[field.field]) || Boolean(field.verified) || !oldVerified) {
            const meta = {
              source: field.source || (field.verified ? 'lookup' : 'suggestion'),
              confidence: Number.isFinite(field.confidence) ? field.confidence : null,
              verified: Boolean(field.verified),
            };
            changed = changed || next.fields[field.field] !== field.value
              || old?.source !== meta.source || old?.confidence !== meta.confidence || old?.verified !== meta.verified;
            next.fields[field.field] = field.value;
            next.fieldMeta[field.field] = meta;
          }
        }
        // Resolution changes (including its visible provenance) require a fresh review.
        if (changed) next.confirmed = false;
        return next;
      }
      case 'userEdit':
        next.fields[action.field] = action.value;
        next.userOwned[action.field] = true;
        next.fieldMeta[action.field] = { source: 'user', confidence: 1, verified: true };
        next.confirmed = false;
        return next;
      case 'photoAdded':
        next.photos.push({ id: action.photo.id, status: 'queued', order: next.photos.length, ...action.photo });
        next.confirmed = false;
        return next;
      case 'photoStatus': {
        const photo = next.photos.find((candidate) => candidate.id === action.id);
        if (!photo || (action.generation !== undefined && photo.generation !== action.generation)) return current;
        const patch = action.patch || {};
        // A changed upload status or staged attachment changes what the reviewer is approving.
        const outcomeChanged = (Object.hasOwn(patch, 'status') && photo.status !== patch.status)
          || (Object.hasOwn(patch, 'stageId') && photo.stageId !== patch.stageId);
        Object.assign(photo, patch);
        if (outcomeChanged) next.confirmed = false;
        return next;
      }
      case 'photoRemoved':
        next.photos = next.photos.filter((photo) => photo.id !== action.id);
        next.confirmed = false;
        return next;
      case 'confirm':
        next.confirmed = true;
        return next;
      case 'unconfirm':
        next.confirmed = false;
        return next;
      case 'finalize':
        if (!next.confirmed) return current;
        next.finalized = true;
        return next;
      default:
        return current;
    }
  }

  function readyStageIds(state) {
    return state.photos.filter((photo) => photo.status === 'uploaded' && photo.stageId).map((photo) => photo.stageId);
  }

  function guidance(state) {
    const photos = state.photos.filter((photo) => photo.status !== 'removed');
    if (!photos.length) return 'Add a clear front-label photo while product lookup continues.';
    if (photos.some((photo) => photo.status === 'uploading' || photo.status === 'queued')) return 'Photo upload is in progress. You can keep editing or add another angle.';
    if (photos.some((photo) => photo.status === 'failed' || photo.status === 'cancelled')) return 'Retry failed photos or remove them before final review.';
    if (photos.length === 1) return 'Helpful next photo: barcode, ingredients, serial number, or the back label.';
    if (photos.length < 3) return 'Optional: add another angle only if a label or condition detail is missing.';
    return 'Three photos ready. Review details and confirm when accurate.';
  }

  return { createDraftState, reducer, readyStageIds, guidance };
}));
