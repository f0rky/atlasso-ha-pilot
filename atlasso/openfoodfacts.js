// Open Food Facts product lookup with PostgreSQL caching

const https = require('https');
const { getLegacyProduct, writeLegacyProduct } = require('./product-cache');

let defaultDb;
function getDefaultDb() {
  if (!defaultDb) defaultDb = require('./db');
  return defaultDb;
}

const CACHE_TTL_DAYS = 30;

async function getCache(barcode, database) {
  const { rows } = await (database || getDefaultDb()).query('SELECT * FROM product_cache WHERE barcode = $1', [barcode]);
  return rows[0] || null;
}

async function setCache(barcode, data, database) {
  await writeLegacyProduct(database || getDefaultDb(), barcode, data);
}

function requestJson(url, { signal, request = https.get, timeout = 15000, headers = {} } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let req;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => {
      req?.destroy?.(signal.reason);
      finish(null);
    };
    if (signal?.aborted) return finish(null);
    req = request(url, { timeout, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return finish(null);
        try { finish(JSON.parse(body)); } catch { finish(null); }
      });
      res.on('error', () => finish(null));
    });
    req.on('error', () => finish(null));
    req.on('timeout', () => { req.destroy(); finish(null); });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Look up a barcode via Open Food Facts API.
 * Returns cached result if available and fresh, otherwise fetches from API.
 * @param {string} barcode - EAN/UPC barcode
 * @returns {Promise<object|null>} Product data or null if not found
 */
async function lookupBarcode(barcode) {
  const cached = await getCache(barcode);
  if (cached) {
    const age = (Date.now() - new Date(cached.fetched_at).getTime()) / (1000 * 60 * 60 * 24);
    if (age < CACHE_TTL_DAYS) {
      return getLegacyProduct(cached.data);
    }
  }

  const data = await fetchFromOFF(barcode);
  if (data) await setCache(barcode, data);
  return data;
}

async function fetchFromOFF(barcode, options = {}) {
  const json = await requestJson(
    `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(barcode)}.json`,
    { ...options, headers: { 'User-Agent': 'Atlasso/1.0 (inventory tracker)' } }
  );
  if (!json?.product || json.status !== 1) return null;
  const p = json.product;
  return {
    product_name: p.product_name || p.product_name_en || null,
    brands: p.brands || null,
    image_front_small_url: p.image_front_small_url || null,
    categories_tags: p.categories_tags || [],
    quantity: p.quantity || null,
    barcode,
  };
}

/**
 * Look up a book by ISBN via Google Books API (no key needed for basic search).
 */
async function fetchFromGoogleBooks(isbn, options = {}) {
  const json = await requestJson(
    `https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`,
    { ...options, headers: { 'User-Agent': 'Atlasso/1.0 (inventory tracker)' } }
  );
  if (!json || json.totalItems <= 0 || !json.items?.[0]) return null;
  const vol = json.items[0].volumeInfo;
  const thumb = vol.imageLinks?.thumbnail || vol.imageLinks?.smallThumbnail || null;
  return {
    product_name: vol.title || null,
    brands: vol.authors ? vol.authors.join(', ') : null,
    image_front_small_url: thumb ? thumb.replace('http://', 'https://') : `https://covers.openlibrary.org/b/isbn/${isbn}-M.jpg`,
    categories_tags: vol.categories || [],
    quantity: vol.pageCount ? `${vol.pageCount} pages` : null,
    barcode: isbn,
    type: 'book',
  };
}

/**
 * Look up a book by ISBN — tries Open Library first, falls back to Google Books.
 */
async function lookupISBN(isbn, { signal, request, database } = {}) {
  const activeDatabase = database || getDefaultDb();
  if (signal?.aborted) return null;

  const cached = await getCache(isbn, activeDatabase);
  if (signal?.aborted) return null;
  if (cached) {
    const age = (Date.now() - new Date(cached.fetched_at).getTime()) / (1000 * 60 * 60 * 24);
    if (age < CACHE_TTL_DAYS) {
      return getLegacyProduct(cached.data);
    }
  }

  const json = await requestJson(
    `https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`,
    { signal, request, headers: { 'User-Agent': 'Atlasso/1.0 (inventory tracker)' } }
  );
  if (signal?.aborted) return null;

  const book = json?.[`ISBN:${isbn}`];
  const olData = book?.title ? {
    product_name: book.title,
    brands: book.authors ? book.authors.map((author) => author.name).join(', ') : null,
    image_front_small_url: book.cover
      ? (book.cover.medium || book.cover.small || book.cover.large)
      : `https://covers.openlibrary.org/b/isbn/${isbn}-M.jpg`,
    categories_tags: book.subjects ? book.subjects.map((subject) => subject.name).slice(0, 5) : [],
    quantity: book.number_of_pages ? `${book.number_of_pages} pages` : null,
    barcode: isbn,
    type: 'book',
  } : null;

  const data = olData || (signal?.aborted ? null : await fetchFromGoogleBooks(isbn, { signal, request }));
  if (data && !signal?.aborted) await setCache(isbn, data, activeDatabase);
  return data;
}

/**
 * Search UPC Item DB by keyword/SKU (for non-numeric part numbers like JH328A).
 */
async function searchUPCItemDB(query, options = {}) {
  const json = await requestJson(
    `https://api.upcitemdb.com/prod/trial/search?s=${encodeURIComponent(query)}&type=product`,
    { ...options, headers: { 'User-Agent': 'Atlasso/1.0 (inventory tracker)', Accept: 'application/json' } }
  );
  if (json?.code !== 'OK' || !json.items?.length) return null;
  const item = json.items[0];
  return {
    product_name: item.title || null,
    brands: item.brand || null,
    image_front_small_url: item.images?.[0] || null,
    categories_tags: item.category ? [item.category] : [],
    quantity: item.size || null,
    barcode: query,
  };
}

/**
 * Look up any retail product via UPC Item DB (free, no key, 100/day).
 */
async function fetchFromUPCItemDB(barcode, options = {}) {
  const json = await requestJson(
    `https://api.upcitemdb.com/prod/trial/lookup?upc=${encodeURIComponent(barcode)}`,
    { ...options, headers: { 'User-Agent': 'Atlasso/1.0 (inventory tracker)', Accept: 'application/json' } }
  );
  if (json?.code !== 'OK' || !json.items?.length) return null;
  const item = json.items[0];
  return {
    product_name: item.title || null,
    brands: item.brand || null,
    image_front_small_url: item.images?.[0] || null,
    categories_tags: item.category ? [item.category] : [],
    quantity: item.size || null,
    barcode,
  };
}

/**
 * Smart lookup — detects barcode type and routes to correct API.
 * ISBN (978/979 prefix) → Open Library → Google Books
 * Everything else → Open Food Facts → UPC Item DB
 */
async function smartLookup(barcode, { signal, request, database } = {}) {
  const activeDatabase = database || getDefaultDb();
  if (signal?.aborted) return null;
  if (/^(978|979)\d{10}$/.test(barcode)) {
    return lookupISBN(barcode, { signal, request, database: activeDatabase });
  }

  const cached = await getCache(barcode, activeDatabase);
  if (cached) {
    const age = (Date.now() - new Date(cached.fetched_at).getTime()) / (1000 * 60 * 60 * 24);
    if (age < CACHE_TTL_DAYS) {
      return getLegacyProduct(cached.data);
    }
  }

  const isNumeric = /^\d+$/.test(barcode);
  let data;
  if (!isNumeric) {
    data = await searchUPCItemDB(barcode, { signal, request });
  } else {
    data = await fetchFromOFF(barcode, { signal, request });
    if (!data && !signal?.aborted) data = await fetchFromUPCItemDB(barcode, { signal, request });
  }

  if (data && !signal?.aborted) await setCache(barcode, data, activeDatabase);
  return data;
}

module.exports = { lookupBarcode, lookupISBN, smartLookup };
