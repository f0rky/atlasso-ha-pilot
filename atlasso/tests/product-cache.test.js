'use strict';

const assert = require('assert/strict');
const {
  getLegacyProduct,
  getPluginResults,
  withLegacyProduct,
  withPluginResults,
  writeLegacyProduct,
  writePluginResults,
} = require('../product-cache');

function pluginWriteThenLegacyReadIsCompatible() {
  const barcode = '0123456789012';
  const pluginResults = [{
    source: 'openfoodfacts',
    fields: {
      name: 'Plugin-first product',
      brand: 'Acme Foods',
      image_url: 'https://example.invalid/product.jpg',
      category: 'snacks',
      description: '150 g',
    },
  }];

  // This models a plugin-first INSERT followed by the legacy smartLookup reader.
  const cacheData = withPluginResults(null, barcode, pluginResults);
  assert.deepEqual(getPluginResults(cacheData), pluginResults);
  assert.deepEqual(getLegacyProduct(JSON.stringify(cacheData)), {
    product_name: 'Plugin-first product',
    brands: 'Acme Foods',
    image_front_small_url: 'https://example.invalid/product.jpg',
    categories_tags: ['snacks'],
    quantity: '150 g',
    barcode,
  });
}

async function realPluginWriteSerializesLegacyProjection() {
  const barcode = '0123456789012';
  const pluginResults = [{
    source: 'openfoodfacts',
    fields: { name: 'Written plugin-first product', brand: 'Acme Foods' },
  }];
  const calls = [];
  const db = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [] };
    },
  };

  await writePluginResults(db, barcode, pluginResults);
  assert.equal(calls.length, 1, 'plugin write must remain one SQL statement');
  assert.equal(calls[0].params[0], barcode);
  assert.deepEqual(getLegacyProduct(calls[0].params[1]), {
    product_name: 'Written plugin-first product',
    brands: 'Acme Foods',
    image_front_small_url: null,
    categories_tags: [],
    quantity: null,
    barcode,
  }, 'the real serialized plugin patch must be readable by smartLookup');
}

function envelopeIsNeverMistakenForAProduct() {
  assert.equal(getLegacyProduct({ lookupPluginsV1: { version: 1, pluginResults: [] } }), null);
  assert.equal(getLegacyProduct('{not json'), null);
}

function legacyWritesRetainPluginMetadata() {
  const initial = withPluginResults(null, '42', [{ source: 'upcitemdb', fields: { name: 'Cached plugin' } }]);
  const legacyProduct = { product_name: 'Canonical legacy product', barcode: '42' };
  const updated = withLegacyProduct(initial, legacyProduct);
  assert.deepEqual(getPluginResults(updated), initial.lookupPluginsV1.pluginResults);
  assert.deepEqual(getLegacyProduct(updated), legacyProduct);
}

async function atomicWritesPreserveBothNamespacesUnderEitherOrdering() {
  const legacy = { product_name: 'Legacy winner', barcode: '42' };
  const plugins = [{ source: 'off', fields: { name: 'Plugin product' } }];

  function fakeDb() {
    let data = null;
    const queries = [];
    return {
      queries,
      get data() { return data; },
      async query(sql, [, encoded]) {
        queries.push(sql);
        assert.doesNotMatch(sql, /SELECT\s+data/i, 'cache writers must not perform a race-prone read');
        const patch = JSON.parse(encoded);
        if (sql.includes('product-cache:legacy')) {
          data = data?.lookupPluginsV1
            ? { ...data, ...patch, lookupPluginsV1: { ...data.lookupPluginsV1, legacyProduct: patch } }
            : { ...(data || {}), ...patch };
        } else if (sql.includes('product-cache:plugins')) {
          const existing = data || {};
          const existingEnvelope = existing.lookupPluginsV1 || {};
          const rootProduct = { ...existing };
          delete rootProduct.lookupPluginsV1;
          const preservedLegacy = existingEnvelope.legacyProduct
            || (Object.keys(rootProduct).length ? rootProduct : null)
            || patch.lookupPluginsV1.legacyProduct;
          data = {
            ...rootProduct,
            lookupPluginsV1: {
              ...existingEnvelope,
              ...patch.lookupPluginsV1,
              legacyProduct: preservedLegacy,
            },
          };
        } else {
          throw new Error('unexpected SQL');
        }
        return { rows: [] };
      },
    };
  }

  for (const order of [['legacy', 'plugins'], ['plugins', 'legacy']]) {
    const database = fakeDb();
    for (const writer of order) {
      if (writer === 'legacy') await writeLegacyProduct(database, '42', legacy);
      else await writePluginResults(database, '42', plugins);
    }
    assert.deepEqual(getLegacyProduct(database.data), legacy, `${order.join(' then ')} must retain legacy product`);
    assert.deepEqual(getPluginResults(database.data), plugins, `${order.join(' then ')} must retain plugin metadata`);
    assert.equal(database.queries.length, 2);
  }
}

async function run() {
  pluginWriteThenLegacyReadIsCompatible();
  await realPluginWriteSerializesLegacyProjection();
  envelopeIsNeverMistakenForAProduct();
  legacyWritesRetainPluginMetadata();
  await atomicWritesPreserveBothNamespacesUnderEitherOrdering();
  console.log('product-cache tests PASS');
}

if (require.main === module) run();
module.exports = { run };
