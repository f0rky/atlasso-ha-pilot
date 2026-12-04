'use strict';
// Barcode lookup plugin system
// Each plugin: run(barcode, ctx) → Promise<{ source, fields } | null>
// Fields shape: { name, brand, image_url, category, description }
// Atlasso runs first and is authoritative — no online source overwrites its fields.

const https = require('https');
const { getPluginResults, writePluginResults } = require('./product-cache');

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function httpsGet(url, { headers = {}, signal, request = https.get } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    const req = request(url, { timeout: 10000, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return finish(null);
        try { finish(JSON.parse(body)); } catch { finish(null); }
      });
    });
    req.on('error', () => finish(null));
    req.on('timeout', () => { req.destroy(); finish(null); });
    if (signal) {
      if (signal.aborted) { req.destroy(signal.reason); return finish(null); }
      signal.addEventListener('abort', () => { req.destroy(signal.reason); finish(null); }, { once: true });
    }
  });
}

// ─── Plugin: Atlasso local item lookup ───────────────────────────────────────
// Looks up the user's items table (and shared-space items) by barcode.
// Designed to be swapped out for a real Atlasso service call later.
async function pluginAtlasso(barcode, { db, userId }) {
  const { rows } = await db.query(`
    SELECT * FROM items WHERE barcode = $1
      AND (user_id = $2 OR EXISTS (
        SELECT 1 FROM stock st JOIN locations l ON l.id = st.location_id
        WHERE st.item_id = items.id AND st.quantity > 0
          AND l.space_id IN (SELECT space_id FROM space_members WHERE user_id = $2)
      ))
    LIMIT 1
  `, [barcode, userId]);
  if (!rows.length) return null;
  const item = rows[0];
  return {
    source: 'atlasso',
    item,
    fields: {
      name:        item.name        || null,
      brand:       item.brand       || null,
      image_url:   item.image_url   || null,
      category:    item.category    || null,
      description: item.description || null,
    },
  };
}

// ─── Plugin: Open Food Facts ─────────────────────────────────────────────────
async function pluginOFF(barcode, { signal } = {}) {
  const json = await httpsGet(
    `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(barcode)}.json`,
    { headers: { 'User-Agent': 'Atlasso/1.0 (inventory)' }, signal }
  );
  if (!json?.product || json.status !== 1) return null;
  const p = json.product;
  return {
    source: 'openfoodfacts',
    fields: {
      name:        p.product_name || p.product_name_en || null,
      brand:       p.brands || null,
      image_url:   p.image_front_small_url || null,
      category:    p.categories_tags?.[0]?.replace(/^[a-z]{2}:/, '') || null,
      description: p.quantity || null,
    },
  };
}

// ─── Plugin: UPC Item DB ─────────────────────────────────────────────────────
async function pluginUPCItemDB(barcode, { signal } = {}) {
  const json = await httpsGet(
    `https://api.upcitemdb.com/prod/trial/lookup?upc=${encodeURIComponent(barcode)}`,
    { headers: { 'User-Agent': 'Atlasso/1.0', Accept: 'application/json' }, signal }
  );
  if (!json || json.code !== 'OK' || !json.items?.length) return null;
  const item = json.items[0];
  return {
    source: 'upcitemdb',
    fields: {
      name:        item.title       || null,
      brand:       item.brand       || null,
      image_url:   item.images?.[0] || null,
      category:    item.category    || null,
      description: item.size        || null,
    },
  };
}

// ─── Plugin: Google Shopping via SerpAPI ─────────────────────────────────────
// Skipped gracefully when SERP_API_KEY is absent.
async function pluginSerpAPI(barcode, { signal } = {}) {
  const key = process.env.SERP_API_KEY;
  if (!key) return null;
  const json = await httpsGet(
    `https://serpapi.com/search.json?engine=google_shopping&q=${encodeURIComponent(barcode)}&api_key=${encodeURIComponent(key)}&num=1`,
    { signal }
  );
  const r = json?.shopping_results?.[0];
  if (!r) return null;
  return {
    source: 'serpapi',
    fields: {
      name:        r.title     || null,
      brand:       null,
      image_url:   r.thumbnail || null,
      category:    null,
      description: r.price     || null,
    },
  };
}

// ─── Vendor plugins (expandable) ─────────────────────────────────────────────
// Add vendor-specific lookup functions here. Each is an async function
// that accepts a barcode and returns { source, fields } or null.
const vendorPlugins = [
  // Example stub: Apple products (prefix 888462, 194252, etc.)
  // async function pluginApple(barcode) { return null; },
  // Example stub: Ubiquiti SKUs (e.g. USW-LITE-8-POE)
  // async function pluginUbiquiti(barcode) { return null; },
];

// ─── Field merger ─────────────────────────────────────────────────────────────
// Atlasso fields are authoritative. Others fill blank fields first-come-first-served.
function mergeFields(atlassoResult, others) {
  const merged = {};
  const attribution = {};

  if (atlassoResult) {
    for (const [k, v] of Object.entries(atlassoResult.fields)) {
      if (v != null && v !== '') { merged[k] = v; attribution[k] = 'atlasso'; }
    }
  }

  for (const r of others) {
    if (!r) continue;
    for (const [k, v] of Object.entries(r.fields)) {
      if (!(k in merged) && v != null && v !== '') {
        merged[k] = v; attribution[k] = r.source;
      }
    }
  }

  return Object.entries(merged).map(([key, value]) => ({
    key,
    value: String(value),
    source: attribution[key],
    confidence: attribution[key] === 'atlasso' ? 1 : 0.8,
    verified: true,
  }));
}

// ─── Cache helpers ─────────────────────────────────────────────────────────────
async function getCachedExternal(db, barcode) {
  try {
    const { rows } = await db.query('SELECT data, fetched_at FROM product_cache WHERE barcode = $1', [barcode]);
    if (!rows.length) return null;
    const age = Date.now() - new Date(rows[0].fetched_at).getTime();
    if (age > CACHE_TTL_MS) return null;
    // Product-cache metadata is versioned; old root-level product values are ignored here.
    return getPluginResults(rows[0].data);
  } catch { return null; }
}

async function setCachedExternal(db, barcode, pluginResults) {
  try {
    await writePluginResults(db, barcode, pluginResults);
  } catch { /* non-fatal */ }
}

// ─── Fast local barcode context ───────────────────────────────────────────────
// This intentionally never calls cache or provider plugins. It is the first
// response shown after a scan, so its query is bounded and ownership-filtered.
async function lookupLocalBarcodeContext(barcode, { db, userId } = {}) {
  if (!db || !userId) throw new TypeError('lookupLocalBarcodeContext requires db and userId');
  const { rows } = await db.query(`
    SELECT i.id, i.name, i.barcode, i.atlasso_id, i.type,
           COALESCE(SUM(st.quantity), 0)::integer AS total_quantity,
           COALESCE(json_agg(DISTINCT jsonb_build_object(
             'id', l.id, 'name', l.name, 'space_name', s.name, 'quantity', st.quantity
           )) FILTER (WHERE l.id IS NOT NULL), '[]'::json) AS locations
    FROM items i
    LEFT JOIN stock st ON st.item_id = i.id AND st.quantity > 0
      AND EXISTS (
        SELECT 1 FROM locations visible_l
        JOIN space_members visible_sm ON visible_sm.space_id = visible_l.space_id
        WHERE visible_l.id = st.location_id AND visible_sm.user_id = $2
      )
    LEFT JOIN locations l ON l.id = st.location_id
    LEFT JOIN spaces s ON s.id = l.space_id
    WHERE i.barcode = $1
      AND (i.user_id = $2 OR EXISTS (
        SELECT 1 FROM stock shared_st
        JOIN locations shared_l ON shared_l.id = shared_st.location_id
        JOIN space_members sm ON sm.space_id = shared_l.space_id
        WHERE shared_st.item_id = i.id AND shared_st.quantity > 0 AND sm.user_id = $2
      ))
    GROUP BY i.id
    ORDER BY i.name, i.id
    LIMIT 20
  `, [barcode, userId]);
  const items = rows.map((row) => ({
    id: row.id, name: row.name, barcode: row.barcode, atlasso_id: row.atlasso_id,
    type: row.type, total_quantity: Number(row.total_quantity) || 0,
    locations: Array.isArray(row.locations) ? row.locations : [],
  }));
  const locations = items.flatMap((item) => item.locations.map((location) => ({ ...location, item_id: item.id })));
  return {
    barcode,
    matched: items.length > 0,
    matchCount: items.length,
    items,
    totalQuantity: items.reduce((total, item) => total + item.total_quantity, 0),
    locations,
  };
}

// ─── Main orchestrator ─────────────────────────────────────────────────────────
// Returns:
//   atlasso : { matched: bool, item: object|null }
//   fields  : [{ key, value, source }]  — merged across all plugins
//   hasData : bool
async function runAllPlugins(barcode, { db, userId, signal } = {}) {
  // 1. Atlasso first (local, authoritative, no caching needed)
  let atlassoResult = null;
  try { atlassoResult = await pluginAtlasso(barcode, { db, userId }); } catch {}

  // 2. External plugins — serve from cache when fresh
  let externalResults = await getCachedExternal(db, barcode);

  if (!externalResults) {
    const [offR, upcR, serpR] = await Promise.all([
      pluginOFF(barcode, { signal }).catch(() => null),
      pluginUPCItemDB(barcode, { signal }).catch(() => null),
      pluginSerpAPI(barcode, { signal }).catch(() => null),
    ]);
    let vendorR = null;
    for (const fn of vendorPlugins) {
      try { vendorR = await fn(barcode, { signal }); if (vendorR) break; } catch {}
    }
    externalResults = [offR, upcR, serpR, vendorR].filter(Boolean);
    if (externalResults.length > 0 && !signal?.aborted) {
      await setCachedExternal(db, barcode, externalResults);
    }
  }

  const fields = mergeFields(atlassoResult, externalResults);

  return {
    atlasso: atlassoResult
      ? { matched: true, item: atlassoResult.item }
      : { matched: false, item: null },
    fields,
    hasData: fields.length > 0,
  };
}

module.exports = { runAllPlugins, lookupLocalBarcodeContext };
