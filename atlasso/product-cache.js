'use strict';

// Shared `product_cache.data` envelope contract. The root may be a legacy product
// object, while versioned plugin metadata is stored under `lookupPluginsV1`.
const PLUGIN_NAMESPACE = 'lookupPluginsV1';
const PLUGIN_VERSION = 1;

function parseCacheData(data) {
  if (typeof data !== 'string') return data;
  try { return JSON.parse(data); } catch { return null; }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pluginEnvelope(data) {
  const value = parseCacheData(data);
  const envelope = isObject(value) ? value[PLUGIN_NAMESPACE] : null;
  return isObject(envelope) && envelope.version === PLUGIN_VERSION ? envelope : null;
}

function getPluginResults(data) {
  const results = pluginEnvelope(data)?.pluginResults;
  return Array.isArray(results) ? results : null;
}

function productFromPluginResults(barcode, pluginResults) {
  const fields = {};
  for (const result of pluginResults || []) {
    if (!isObject(result) || !isObject(result.fields)) continue;
    for (const [key, value] of Object.entries(result.fields)) {
      if (fields[key] == null && value != null && value !== '') fields[key] = value;
    }
  }
  if (!Object.keys(fields).length) return null;
  return {
    product_name: fields.name || null,
    brands: fields.brand || null,
    image_front_small_url: fields.image_url || null,
    categories_tags: fields.category ? [fields.category] : [],
    quantity: fields.description || null,
    barcode,
  };
}

// A root envelope is metadata, not a product. Its legacy product projection lets
// existing smartLookup consumers keep receiving the established product shape.
function getLegacyProduct(data) {
  const value = parseCacheData(data);
  if (!isObject(value)) return null;
  const envelope = pluginEnvelope(value);
  if (envelope?.legacyProduct && isObject(envelope.legacyProduct)) return envelope.legacyProduct;
  // An atomic legacy write can leave the historical product at the root while a
  // concurrent plugin write adds metadata. Preserve that product rather than
  // treating the metadata namespace itself as a product.
  const rootProduct = { ...value };
  delete rootProduct[PLUGIN_NAMESPACE];
  if (Object.keys(rootProduct).length) return rootProduct;
  return value[PLUGIN_NAMESPACE] ? null : value;
}

function withPluginResults(data, barcode, pluginResults) {
  const value = parseCacheData(data);
  const base = isObject(value) ? { ...value } : {};
  const existingEnvelope = pluginEnvelope(value);
  const legacyProduct = existingEnvelope?.legacyProduct || getLegacyProduct(value) || productFromPluginResults(barcode, pluginResults);
  base[PLUGIN_NAMESPACE] = {
    version: PLUGIN_VERSION,
    pluginResults,
    legacyProduct: legacyProduct || null,
  };
  return base;
}

function withLegacyProduct(data, product) {
  const value = parseCacheData(data);
  const base = isObject(value) ? { ...value } : {};
  const envelope = pluginEnvelope(base);
  if (envelope) {
    base[PLUGIN_NAMESPACE] = { ...envelope, legacyProduct: product };
    return base;
  }
  return product;
}

// These are single-statement PostgreSQL writes. Do not replace them with a
// SELECT/read/merge/UPSERT sequence: the two cache clients can race each other.
const LEGACY_WRITE_SQL = `
  /* product-cache:legacy */
  INSERT INTO product_cache (barcode, data, fetched_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (barcode) DO UPDATE SET
    data = CASE
      WHEN product_cache.data ? '${PLUGIN_NAMESPACE}' THEN jsonb_set(
        product_cache.data || EXCLUDED.data,
        '{${PLUGIN_NAMESPACE}}',
        COALESCE(product_cache.data->'${PLUGIN_NAMESPACE}', '{}'::jsonb)
          || jsonb_build_object('legacyProduct', EXCLUDED.data),
        true
      )
      ELSE product_cache.data || EXCLUDED.data
    END,
    fetched_at = NOW()
`;

const PLUGIN_WRITE_SQL = `
  /* product-cache:plugins */
  INSERT INTO product_cache (barcode, data, fetched_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (barcode) DO UPDATE SET
    data = jsonb_set(
      COALESCE(product_cache.data, '{}'::jsonb) || (EXCLUDED.data - '${PLUGIN_NAMESPACE}'),
      '{${PLUGIN_NAMESPACE}}',
      (
        COALESCE(product_cache.data->'${PLUGIN_NAMESPACE}', '{}'::jsonb)
          || EXCLUDED.data->'${PLUGIN_NAMESPACE}'
      ) || jsonb_build_object(
        'legacyProduct',
        COALESCE(
          product_cache.data->'${PLUGIN_NAMESPACE}'->'legacyProduct',
          NULLIF(product_cache.data - '${PLUGIN_NAMESPACE}', '{}'::jsonb),
          EXCLUDED.data->'${PLUGIN_NAMESPACE}'->'legacyProduct'
        )
      ),
      true
    ),
    fetched_at = NOW()
`;

async function writeLegacyProduct(db, barcode, product) {
  await db.query(LEGACY_WRITE_SQL, [barcode, JSON.stringify(product)]);
}

async function writePluginResults(db, barcode, pluginResults) {
  const patch = withPluginResults(null, barcode, pluginResults);
  await db.query(PLUGIN_WRITE_SQL, [barcode, JSON.stringify(patch)]);
}

module.exports = {
  LEGACY_WRITE_SQL,
  PLUGIN_WRITE_SQL,
  getLegacyProduct,
  getPluginResults,
  productFromPluginResults,
  withLegacyProduct,
  withPluginResults,
  writeLegacyProduct,
  writePluginResults,
};
