// Atlasso ID generation — same format as Stash stash-id.js
// 6 chars total: 1 prefix letter + 5 alphanumeric chars
// Charset: 23456789ABCDEFGHJKLMNPQRSTUVWXYZ (no ambiguous O/0/I/1)

const crypto = require('crypto');

const CHARSET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 chars

function generateId(length = 5) {
  const bytes = crypto.randomBytes(length);
  let result = '';
  for (let i = 0; i < length; i++) {
    result += CHARSET[bytes[i] % CHARSET.length];
  }
  return result;
}

/**
 * Generate a unique Atlasso ID with collision check.
 * @param {'asset'|'location'|'plant'} type
 * @param {import('pg').Pool} db
 * @returns {Promise<string>} e.g. "A7HK3M", "LK1TCH", "PK3TH7"
 */
async function generateAtlassoId(type, db) {
  const prefixMap = { asset: 'A', location: 'L', plant: 'P' };
  const tableMap  = { asset: 'items', location: 'locations', plant: 'items' };
  const colMap    = { asset: 'atlasso_id', location: 'atlasso_id', plant: 'atlasso_id' };

  const prefix = prefixMap[type];
  const table  = tableMap[type];
  const col    = colMap[type];

  if (!prefix) throw new Error(`Unsupported Atlasso ID type: ${type}`);

  for (let attempt = 0; attempt < 100; attempt++) {
    const id = prefix + generateId(5);
    const { rows } = await db.query(`SELECT 1 FROM ${table} WHERE ${col} = $1 LIMIT 1`, [id]);
    if (rows.length === 0) return id;
  }
  throw new Error('Failed to generate unique Atlasso ID after 100 attempts');
}

module.exports = { generateAtlassoId, CHARSET };
