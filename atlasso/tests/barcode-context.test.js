'use strict';

const assert = require('assert/strict');
const { lookupLocalBarcodeContext } = require('../lookup-plugins');

function fakeDb(rows) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows };
    },
  };
}

async function testNoMatchAndOwnershipQuery() {
  const db = fakeDb([]);
  const result = await lookupLocalBarcodeContext('missing', { db, userId: 'user-a' });
  assert.deepEqual(result, { barcode: 'missing', matched: false, matchCount: 0, items: [], totalQuantity: 0, locations: [] });
  assert.equal(db.calls.length, 1, 'context makes exactly one local DB query');
  assert.equal(db.calls[0].params[0], 'missing');
  assert.equal(db.calls[0].params[1], 'user-a');
  assert.match(db.calls[0].sql, /i\.user_id = \$2/, 'query scopes direct ownership');
  assert.match(db.calls[0].sql, /space_members sm/, 'query scopes shared-space ownership');
  assert.match(db.calls[0].sql, /LIMIT 20/, 'result is bounded');
  assert.match(db.calls[0].sql, /visible_sm\.user_id = \$2/, 'projected placements are independently membership-scoped');
  assert.match(db.calls[0].sql, /shared_st\.quantity > 0/, 'historical zero stock cannot grant scanner read access');
}

async function testOneMatchNoStock() {
  const db = fakeDb([{ id: 'item-1', name: 'Widget', barcode: '012', atlasso_id: 'A123', type: 'asset', total_quantity: '0', locations: [] }]);
  const result = await lookupLocalBarcodeContext('012', { db, userId: 'user-a' });
  assert.equal(result.matched, true);
  assert.equal(result.matchCount, 1);
  assert.equal(result.totalQuantity, 0);
  assert.deepEqual(result.items[0].locations, []);
}

async function testMultipleMatchesLocationsAndStock() {
  const db = fakeDb([
    { id: 'item-1', name: 'Bolts', barcode: '012', atlasso_id: null, type: 'consumable', total_quantity: '3', locations: [{ id: 'loc-a', name: 'Bin A', space_name: 'Garage', quantity: 3 }] },
    { id: 'item-2', name: 'Bolts spare', barcode: '012', atlasso_id: null, type: 'consumable', total_quantity: 5, locations: [{ id: 'loc-b', name: 'Bin B', space_name: 'Shed', quantity: 2 }, { id: 'loc-c', name: 'Bin C', space_name: 'Shed', quantity: 3 }] },
  ]);
  const result = await lookupLocalBarcodeContext('012', { db, userId: 'member-a' });
  assert.equal(result.matchCount, 2);
  assert.equal(result.totalQuantity, 8);
  assert.equal(result.locations.length, 3);
  assert.deepEqual(result.locations.map((location) => location.item_id), ['item-1', 'item-2', 'item-2']);
}

async function testAlternateLookupEntitlement() {
  const { runAllPlugins } = require('../lookup-plugins');
  let localSql;
  const db = { async query(sql, params) {
    if (sql.includes('SELECT * FROM items')) {
      localSql = sql;
      assert.deepEqual(params, ['012', 'member-a']);
      return { rows: [{ id: 'shared-positive', name: 'Visible item' }] };
    }
    assert.match(sql, /SELECT data, fetched_at/);
    return { rows: [{ data: { lookupPluginsV1: { version: 1, pluginResults: [] } }, fetched_at: new Date() }] };
  } };
  const result = await runAllPlugins('012', { db, userId: 'member-a' });
  assert.match(localSql, /st\.quantity > 0/, 'alternate local lookup must not retain zero-stock entitlement');
  assert.match(localSql, /user_id = \$2/, 'direct owner remains eligible without stock');
  assert.equal(result.atlasso.item.id, 'shared-positive');
}

async function run() {
  await testAlternateLookupEntitlement();
  await testNoMatchAndOwnershipQuery();
  await testOneMatchNoStock();
  await testMultipleMatchesLocationsAndStock();
  console.log('barcode-context tests PASS');
}

if (require.main === module) run().catch((error) => { console.error(error); process.exitCode = 1; });
module.exports = { run };
