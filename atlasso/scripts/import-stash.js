// Import Stash (SQLite) data into Atlasso (PostgreSQL)
// Safe to re-run — skips records that already exist by atlasso_id / name match.
//
// Usage:
//   node scripts/import-stash.js <path/to/stash.db> <atlasso-user-email>
//
// Requirements:
//   - better-sqlite3 must be available (it's a Stash dependency)
//   - DATABASE_URL (and optionally DATABASE_SSL) must be set in src/atlasso/.env

'use strict';

const path = require('path');
const fs   = require('fs');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const Database = require('better-sqlite3');
const { Pool } = require('pg');

// ─── Args ─────────────────────────────────────────────────────────────────────
const [,, stashDbPath, userEmail] = process.argv;

if (!stashDbPath || !userEmail) {
  console.error('Usage: node scripts/import-stash.js <path/to/stash.db> <atlasso-user-email>');
  process.exit(1);
}

const resolvedPath = path.resolve(stashDbPath);
if (!fs.existsSync(resolvedPath)) {
  console.error(`File not found: ${resolvedPath}`);
  process.exit(1);
}

// ─── DB connections ───────────────────────────────────────────────────────────
const stash = new Database(resolvedPath, { readonly: true });
stash.pragma('foreign_keys = ON');

const pg = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function toTs(sqliteDate) {
  if (!sqliteDate) return new Date();
  const d = new Date(sqliteDate);
  return isNaN(d.getTime()) ? new Date() : d;
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function run() {
  const client = await pg.connect();

  try {
    // ── 1. Resolve Atlasso user ──────────────────────────────────────────────
    const { rows: userRows } = await client.query(
      'SELECT id FROM users WHERE email = $1',
      [userEmail.toLowerCase().trim()]
    );
    if (!userRows.length) {
      console.error(`No Atlasso user found with email: ${userEmail}`);
      console.error('Make sure the user has logged in to Atlasso at least once.');
      process.exit(1);
    }
    const userId = userRows[0].id;
    console.log(`✓ User: ${userEmail} → ${userId}\n`);

    // ── 2. Spaces ────────────────────────────────────────────────────────────
    // Stash spaces have no atlasso_id, so match by (user_id, name).
    const spaceMap = {}; // stash int id → atlasso UUID
    const stashSpaces = stash.prepare('SELECT * FROM spaces ORDER BY id').all();
    console.log(`Spaces (${stashSpaces.length}):`);

    for (const sp of stashSpaces) {
      const existing = await client.query(
        'SELECT id FROM spaces WHERE user_id = $1 AND name = $2',
        [userId, sp.name]
      );
      if (existing.rows.length) {
        spaceMap[sp.id] = existing.rows[0].id;
        console.log(`  ✓ "${sp.name}" (already exists)`);
      } else {
        const { rows } = await client.query(
          `INSERT INTO spaces (user_id, name, created_at)
           VALUES ($1, $2, $3) RETURNING id`,
          [userId, sp.name, toTs(sp.created_at)]
        );
        spaceMap[sp.id] = rows[0].id;
        console.log(`  + "${sp.name}" → ${spaceMap[sp.id]}`);
      }
    }

    // ── 3. Locations ─────────────────────────────────────────────────────────
    // Two-pass: first pass imports roots (parent_id IS NULL), second pass children.
    // Ordering by parent_id NULLS FIRST handles one level of nesting per pass;
    // for deeper hierarchies we loop until all are resolved.
    const locationMap = {}; // stash int id → atlasso UUID
    const stashLocations = stash.prepare('SELECT * FROM locations ORDER BY id').all();
    console.log(`\nLocations (${stashLocations.length}):`);

    let remaining = [...stashLocations];
    let prevRemaining = remaining.length + 1;

    while (remaining.length > 0 && remaining.length < prevRemaining) {
      prevRemaining = remaining.length;
      const nextRound = [];

      for (const loc of remaining) {
        // Check if already imported
        const existing = await client.query(
          'SELECT id FROM locations WHERE user_id = $1 AND atlasso_id = $2',
          [userId, loc.stash_id]
        );
        if (existing.rows.length) {
          locationMap[loc.id] = existing.rows[0].id;
          console.log(`  ✓ "${loc.name}" (${loc.stash_id}) already exists`);
          continue;
        }

        const spaceId = spaceMap[loc.space_id];
        if (!spaceId) {
          console.warn(`  ! "${loc.name}" skipped: unmapped space_id ${loc.space_id}`);
          continue;
        }

        // Parent must already be mapped if it exists
        if (loc.parent_id && !locationMap[loc.parent_id]) {
          nextRound.push(loc); // defer to next pass
          continue;
        }

        const parentId = loc.parent_id ? locationMap[loc.parent_id] : null;
        const { rows } = await client.query(
          `INSERT INTO locations (user_id, atlasso_id, space_id, parent_id, name, icon_url, sort_order, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [userId, loc.stash_id, spaceId, parentId, loc.name, loc.icon_url || null,
           loc.sort_order || 0, toTs(loc.created_at)]
        );
        locationMap[loc.id] = rows[0].id;
        console.log(`  + "${loc.name}" → ${locationMap[loc.id]}`);
      }

      remaining = nextRound;
    }

    if (remaining.length > 0) {
      console.warn(`  ! ${remaining.length} location(s) could not be resolved (circular parent or missing space).`);
    }

    // ── 4. Items ─────────────────────────────────────────────────────────────
    const itemMap = {}; // stash int id → atlasso UUID
    const stashItems = stash.prepare('SELECT * FROM items ORDER BY id').all();
    console.log(`\nItems (${stashItems.length}):`);

    for (const item of stashItems) {
      // Stash items may have a stash_id text ID; if not, fabricate one
      const atlassoId = item.stash_id || `stash-item-${item.id}`;

      const existing = await client.query(
        'SELECT id FROM items WHERE user_id = $1 AND atlasso_id = $2',
        [userId, atlassoId]
      );
      if (existing.rows.length) {
        itemMap[item.id] = existing.rows[0].id;
        console.log(`  ✓ "${item.name}" (already exists)`);
        continue;
      }

      const { rows } = await client.query(
        `INSERT INTO items
           (user_id, atlasso_id, type, name, description, barcode, brand, category,
            image_url, serial_number, purchase_price, estimated_value, condition,
            restock_threshold, default_quantity, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id`,
        [
          userId, atlassoId, item.type, item.name,
          item.description   || null,
          item.barcode       || null,
          item.brand         || null,
          item.category      || null,
          item.image_url     || null,
          item.serial_number || null,
          item.purchase_price  != null ? item.purchase_price  : null,
          item.estimated_value != null ? item.estimated_value : null,
          item.condition     || null,
          item.restock_threshold  != null ? item.restock_threshold  : null,
          item.default_quantity   != null ? item.default_quantity   : 1,
          toTs(item.created_at),
          toTs(item.updated_at),
        ]
      );
      itemMap[item.id] = rows[0].id;
      console.log(`  + "${item.name}" [${item.type}] → ${itemMap[item.id]}`);
    }

    // ── Plant data ───────────────────────────────────────────────────────────
    const plantItems = stashItems.filter(i => i.type === 'plant');
    if (plantItems.length > 0) {
      console.log(`\nPlant details (${plantItems.length} plant items):`);
      let plantOk = 0;
      for (const pItem of plantItems) {
        const pgItemId = itemMap[pItem.id];
        if (!pgItemId) continue;

        // plant_details
        const pd = stash.prepare('SELECT * FROM plant_details WHERE item_id = ?').get(pItem.id);
        if (pd) {
          await client.query(
            `INSERT INTO plant_details (user_id, item_id, species, genus, origin, environment, growing_medium, plant_type, generation_number, acquired_date)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (item_id) DO NOTHING`,
            [userId, pgItemId, pd.species || null, pd.genus || null, pd.origin || null,
             pd.environment || null, pd.growing_medium || null, pd.plant_type || null,
             pd.generation_number || 0, pd.acquired_date || null]
          );
        }

        // plant_info
        const pi = stash.prepare('SELECT * FROM plant_info WHERE item_id = ?').get(pItem.id);
        if (pi) {
          await client.query(
            `INSERT INTO plant_info (user_id, item_id, climate_requirements, seasonal_behaviour, scent, colour, visual_characteristics, care_notes)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (item_id) DO NOTHING`,
            [userId, pgItemId, pi.climate_requirements || null, pi.seasonal_behaviour || null,
             pi.scent || null, pi.colour || null, pi.visual_characteristics || null, pi.care_notes || null]
          );
        }

        // plant_dates
        const dates = stash.prepare('SELECT * FROM plant_dates WHERE item_id = ?').all(pItem.id);
        for (const d of dates) {
          await client.query(
            `INSERT INTO plant_dates (user_id, item_id, date_type, date, notes, created_at)
             VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
            [userId, pgItemId, d.date_type, d.date, d.notes || null, toTs(d.created_at)]
          );
        }

        plantOk++;
      }
      console.log(`  + ${plantOk} plant records with extended data`);
    }

    // ── 5. Stock ─────────────────────────────────────────────────────────────
    const stashStock = stash.prepare('SELECT * FROM stock').all();
    console.log(`\nStock (${stashStock.length} records):`);
    let stockOk = 0, stockSkip = 0;

    for (const s of stashStock) {
      const pgItem = itemMap[s.item_id];
      const pgLoc  = locationMap[s.location_id];
      if (!pgItem || !pgLoc) { stockSkip++; continue; }

      await client.query(
        `INSERT INTO stock (user_id, item_id, location_id, quantity, last_action, last_action_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, item_id, location_id)
         DO UPDATE SET
           quantity      = EXCLUDED.quantity,
           last_action   = EXCLUDED.last_action,
           last_action_at = EXCLUDED.last_action_at`,
        [userId, pgItem, pgLoc, s.quantity, s.last_action || null, toTs(s.last_action_at)]
      );
      stockOk++;
    }
    console.log(`  + ${stockOk} upserted, ${stockSkip} skipped (unmapped item/location)`);

    // ── 6. Movements ─────────────────────────────────────────────────────────
    // Movements are append-only; skip any already-imported by checking count per item.
    // Simplest idempotency: only import if movements table has 0 rows for this user.
    const { rows: existingMovRows } = await client.query(
      'SELECT COUNT(*) AS n FROM movements WHERE user_id = $1',
      [userId]
    );
    const existingMovCount = parseInt(existingMovRows[0].n, 10);
    const stashMovements = stash.prepare('SELECT * FROM movements ORDER BY id').all();
    console.log(`\nMovements (${stashMovements.length} in Stash, ${existingMovCount} already in Atlasso):`);

    if (existingMovCount > 0) {
      console.log('  ✓ Movements already imported — skipping to avoid duplicates.');
    } else {
      let movOk = 0, movSkip = 0;
      for (const m of stashMovements) {
        const pgItem  = itemMap[m.item_id];
        if (!pgItem) { movSkip++; continue; }
        const fromLoc = m.from_location_id ? (locationMap[m.from_location_id] || null) : null;
        const toLoc   = m.to_location_id   ? (locationMap[m.to_location_id]   || null) : null;

        await client.query(
          `INSERT INTO movements
             (user_id, item_id, action, from_location_id, to_location_id, quantity, reason, notes, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [userId, pgItem, m.action, fromLoc, toLoc, m.quantity || 1,
           m.reason || null, m.notes || null, toTs(m.created_at)]
        );
        movOk++;
      }
      console.log(`  + ${movOk} imported, ${movSkip} skipped (unmapped item)`);
    }

    // ── 7. Shopping list (unchecked only) ────────────────────────────────────
    const { rows: existingShopRows } = await client.query(
      'SELECT COUNT(*) AS n FROM shopping_list WHERE user_id = $1',
      [userId]
    );
    const existingShopCount = parseInt(existingShopRows[0].n, 10);
    const stashShopping = stash.prepare('SELECT * FROM shopping_list WHERE checked = 0 ORDER BY id').all();
    console.log(`\nShopping list (${stashShopping.length} unchecked in Stash, ${existingShopCount} already in Atlasso):`);

    if (existingShopCount > 0) {
      console.log('  ✓ Shopping list already has entries — skipping to avoid duplicates.');
    } else {
      let shopOk = 0;
      for (const sl of stashShopping) {
        const pgItem = sl.item_id ? (itemMap[sl.item_id] || null) : null;
        await client.query(
          `INSERT INTO shopping_list (user_id, item_id, name, quantity_needed, auto_added, checked, created_at)
           VALUES ($1, $2, $3, $4, $5, false, $6)`,
          [userId, pgItem, sl.name, sl.quantity_needed || 1, !!sl.auto_added, toTs(sl.created_at)]
        );
        shopOk++;
      }
      console.log(`  + ${shopOk} imported`);
    }

    // ── Summary ───────────────────────────────────────────────────────────────
    console.log('\n✅ Import complete!');
    console.log(`   Spaces:    ${Object.keys(spaceMap).length}`);
    console.log(`   Locations: ${Object.keys(locationMap).length}`);
    console.log(`   Items:     ${Object.keys(itemMap).length}`);

  } finally {
    client.release();
    await pg.end();
    stash.close();
  }
}

run().catch(err => {
  console.error('\n❌ Import failed:', err.message || err);
  process.exit(1);
});
