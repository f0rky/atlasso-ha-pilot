'use strict';

const assert = require('assert/strict');
const { createDraftState, reducer, readyStageIds, guidance } = require('../public/draft-state.js');

function reduce(state, ...actions) { return actions.reduce(reducer, state); }

function testConcurrentPhotosAndRetry() {
  let state = createDraftState({ barcode: '0123' });
  state = reduce(state,
    { type: 'photoAdded', photo: { id: 'one', generation: 1, status: 'uploading' } },
    { type: 'photoAdded', photo: { id: 'two', generation: 1, status: 'uploading' } },
    { type: 'photoStatus', id: 'two', generation: 1, patch: { status: 'uploaded', stageId: 'stage-two' } },
    { type: 'photoStatus', id: 'one', generation: 1, patch: { status: 'failed', error: 'offline' } }
  );
  assert.deepEqual(state.photos.map((photo) => [photo.id, photo.status]), [['one', 'failed'], ['two', 'uploaded']], 'capture order survives concurrent completion');
  assert.deepEqual(readyStageIds(state), ['stage-two']);
  state = reducer(state, { type: 'photoStatus', id: 'one', generation: 1, patch: { status: 'uploading', error: null } });
  assert.equal(state.photos[0].status, 'uploading', 'failed photo remains retryable');
  state = reducer(state, { type: 'photoStatus', id: 'one', generation: 2, patch: { status: 'uploaded', stageId: 'stale' } });
  assert.equal(state.photos[0].status, 'uploading', 'a stale upload generation cannot replace a retry');
}

function testCancellationRemovalAndGuidance() {
  let state = createDraftState();
  assert.match(guidance(state), /front-label/);
  state = reduce(state,
    { type: 'photoAdded', photo: { id: 'cancelled', generation: 1, status: 'uploading' } },
    { type: 'photoStatus', id: 'cancelled', generation: 1, patch: { status: 'cancelled' } }
  );
  assert.equal(state.photos[0].status, 'cancelled');
  assert.match(guidance(state), /Retry failed/);
  state = reducer(state, { type: 'photoRemoved', id: 'cancelled' });
  assert.equal(state.photos.length, 0, 'cancelled photo can be removed without a save');
}

function testLateResolutionAndUserOwnership() {
  let state = createDraftState({ barcode: 'x' });
  state = reduce(state,
    { type: 'requestStarted', name: 'barcode', generation: 1 },
    { type: 'requestStarted', name: 'photos', generation: 1 },
    { type: 'mergeResolution', name: 'photos', generation: 1, fields: [{ field: 'name', value: 'AI guess', source: 'image_classifier', verified: false, confidence: 0.4 }] },
    { type: 'mergeResolution', name: 'barcode', generation: 1, fields: [{ field: 'name', value: 'Verified name', source: 'upc', verified: true, confidence: 0.99 }] },
    { type: 'userEdit', field: 'name', value: 'My edited name' },
    { type: 'requestStarted', name: 'barcode', generation: 2 },
    { type: 'mergeResolution', name: 'barcode', generation: 1, fields: [{ field: 'name', value: 'old result', verified: true }] },
    { type: 'mergeResolution', name: 'barcode', generation: 2, fields: [{ field: 'name', value: 'new result', verified: true }, { field: 'brand', value: 'Acme', verified: true }] }
  );
  assert.equal(state.fields.name, 'My edited name');
  assert.equal(state.fields.brand, 'Acme');
  assert.equal(state.fieldMeta.name.source, 'user');
}

function testRemovingReadyPhotoFreesCaptureSlot() {
  let state = reduce(createDraftState(),
    { type: 'photoAdded', photo: { id: 'one', status: 'uploaded', stageId: 'stage-one' } },
    { type: 'photoAdded', photo: { id: 'two', status: 'uploaded', stageId: 'stage-two' } },
    { type: 'photoAdded', photo: { id: 'three', status: 'uploaded', stageId: 'stage-three' } },
    { type: 'photoRemoved', id: 'two' }
  );
  assert.equal(state.photos.length, 2, 'removing a ready photo frees a capture slot');
  assert.deepEqual(readyStageIds(state), ['stage-one', 'stage-three'], 'removed staged photo is excluded from later analysis and save');
  state = reducer(state, { type: 'photoAdded', photo: { id: 'replacement', status: 'queued' } });
  assert.equal(state.photos.length, 3, 'a replacement can fill the freed slot');
}

function testNoSaveBeforeConfirmation() {
  let state = createDraftState();
  assert.equal(reducer(state, { type: 'finalize' }).finalized, false);
  state = reducer(state, { type: 'confirm' });
  assert.equal(reducer(state, { type: 'finalize' }).finalized, true);
}

function testPhotoStatusOutcomeInvalidatesConfirmation() {
  let state = reduce(createDraftState(),
    { type: 'photoAdded', photo: { id: 'photo', generation: 1, status: 'queued' } },
    { type: 'confirm' }
  );
  state = reducer(state, { type: 'photoStatus', id: 'photo', generation: 1, patch: { status: 'uploaded', stageId: 'stage-one' } });
  assert.equal(state.confirmed, false, 'an upload outcome that adds an attachment requires renewed review');

  state = reduce(state,
    { type: 'confirm' },
    { type: 'photoStatus', id: 'photo', generation: 1, patch: { status: 'uploaded', stageId: 'stage-one' } }
  );
  assert.equal(state.confirmed, true, 'a duplicate status update does not discard a still-current review');

  state = reduce(state,
    { type: 'confirm' },
    { type: 'photoStatus', id: 'photo', generation: 1, patch: { stageId: 'stage-two' } }
  );
  assert.equal(state.confirmed, false, 'a changed staged attachment requires renewed review');
}

function testMergeInvalidatesOnlyWhenItChangesTheReviewedDraft() {
  let state = createDraftState();
  state = reduce(state,
    { type: 'requestStarted', name: 'barcode', generation: 1 },
    { type: 'mergeResolution', name: 'barcode', generation: 1, fields: [{ field: 'name', value: 'Original', source: 'lookup', verified: true, confidence: 1 }] },
    { type: 'confirm' }
  );
  state = reducer(state, { type: 'mergeResolution', name: 'barcode', generation: 1, fields: [{ field: 'name', value: 'Original', source: 'lookup', verified: true, confidence: 1 }] });
  assert.equal(state.confirmed, true, 'a duplicate result does not discard a still-current review');
  state = reducer(state, { type: 'mergeResolution', name: 'barcode', generation: 1, fields: [{ field: 'name', value: 'Original', source: 'catalog', verified: true, confidence: 0.98 }] });
  assert.equal(state.confirmed, false, 'a changed visible source badge also requires renewed review');
  state = reducer(state, { type: 'confirm' });
  state = reducer(state, { type: 'mergeResolution', name: 'barcode', generation: 1, fields: [{ field: 'name', value: 'Replacement', source: 'lookup', verified: true, confidence: 1 }] });
  assert.equal(state.confirmed, false, 'a late resolution that changes a field requires renewed review');

  state = reduce(state,
    { type: 'confirm' },
    { type: 'requestStarted', name: 'photos', generation: 1 },
    { type: 'requestStarted', name: 'photos', generation: 2 },
    { type: 'mergeResolution', name: 'photos', generation: 1, fields: [{ field: 'brand', value: 'Removed photo result', verified: false }] }
  );
  assert.equal(state.fields.brand, undefined, 'an invalidated photo generation cannot merge after photo removal');
  assert.equal(state.confirmed, true, 'an ignored stale result does not alter confirmation');
}

function run() {
  testConcurrentPhotosAndRetry();
  testCancellationRemovalAndGuidance();
  testLateResolutionAndUserOwnership();
  testRemovingReadyPhotoFreesCaptureSlot();
  testNoSaveBeforeConfirmation();
  testPhotoStatusOutcomeInvalidatesConfirmation();
  testMergeInvalidatesOnlyWhenItChangesTheReviewedDraft();
  console.log('draft-state tests PASS');
}
if (require.main === module) run();
module.exports = { run };
