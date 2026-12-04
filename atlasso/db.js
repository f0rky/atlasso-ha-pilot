// PostgreSQL database connection and schema bootstrap for Atlasso
// Uses the `pg` Pool for connection management.
// Run `npm run migrate` to apply migrations; this module only exports
// the pool and a readiness check.

const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL environment variable is required');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: true },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  console.error('PostgreSQL pool error:', err);
});

/**
 * Convenience wrapper — run a query and return the result.
 * Usage: await db.query('SELECT ...', [params])
 */
async function query(text, params) {
  const start = Date.now();
  const result = await pool.query(text, params);
  const duration = Date.now() - start;
  if (process.env.NODE_ENV === 'development' && duration > 200) {
    console.warn(`Slow query (${duration}ms): ${text.slice(0, 80)}`);
  }
  return result;
}

/**
 * Run a function inside a transaction.
 * Usage: await db.transaction(async (client) => { ... })
 */
async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Bootstrap schema on startup — idempotent, safe to run every start.
 * Creates tables if they don't exist.
 */
async function bootstrap() {
  await pool.query(`
    -- Enable UUID generation
    CREATE EXTENSION IF NOT EXISTS "pgcrypto";

    -- ─── Users ────────────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS users (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workos_user_id TEXT UNIQUE NOT NULL,
      email         TEXT NOT NULL,
      display_name  TEXT NOT NULL,
      profile_pic_url TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- ─── User settings ────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id       UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      theme         TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark', 'light', 'auto')),
      default_space_id UUID,   -- FK added after spaces table exists
      outdoor_default BOOLEAN NOT NULL DEFAULT false,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- ─── Spaces ───────────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS spaces (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name          TEXT NOT NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS spaces_user_idx ON spaces(user_id);

    -- ─── Locations ────────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS locations (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      atlasso_id    TEXT UNIQUE NOT NULL,   -- L-prefix, e.g. "LK1TCH"
      space_id      UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      parent_id     UUID REFERENCES locations(id) ON DELETE SET NULL,
      name          TEXT NOT NULL,
      icon_url      TEXT,
      sort_order    INTEGER NOT NULL DEFAULT 0,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS locations_user_idx ON locations(user_id);
    CREATE INDEX IF NOT EXISTS locations_space_idx ON locations(space_id);
    CREATE INDEX IF NOT EXISTS locations_parent_idx ON locations(parent_id);

    -- ─── Items ────────────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS items (
      id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      atlasso_id        TEXT UNIQUE,   -- A-prefix for assets, P for plants, NULL if consumable
      type              TEXT NOT NULL CHECK (type IN ('asset', 'consumable', 'plant')),
      name              TEXT NOT NULL,
      description       TEXT,
      barcode           TEXT,
      brand             TEXT,
      category          TEXT,
      image_url         TEXT,
      serial_number     TEXT,
      purchase_price    NUMERIC(12, 2),
      estimated_value   NUMERIC(12, 2),
      condition         TEXT CHECK (condition IN ('new', 'like-new', 'good', 'fair', 'poor')),
      restock_threshold INTEGER,
      default_quantity  INTEGER NOT NULL DEFAULT 1,
      created_by        UUID REFERENCES users(id),
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS items_user_idx ON items(user_id);
    CREATE INDEX IF NOT EXISTS items_barcode_idx ON items(barcode);
    CREATE INDEX IF NOT EXISTS items_atlasso_id_idx ON items(atlasso_id);

    -- ─── Item photos ──────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS item_photos (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id     UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      filename    TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS item_photos_item_idx ON item_photos(item_id);
    CREATE INDEX IF NOT EXISTS item_photos_user_idx ON item_photos(user_id);

    -- ─── Stock ────────────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS stock (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id         UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      location_id     UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      quantity        INTEGER NOT NULL DEFAULT 0,
      last_action     TEXT CHECK (last_action IN ('check-in', 'check-out', 'transfer', 'adjust', 'consume')),
      last_action_by  UUID REFERENCES users(id),
      last_action_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (item_id, location_id)
    );

    CREATE INDEX IF NOT EXISTS stock_user_idx ON stock(user_id);
    CREATE INDEX IF NOT EXISTS stock_item_idx ON stock(item_id);
    CREATE INDEX IF NOT EXISTS stock_location_idx ON stock(location_id);

    -- ─── Movements (audit trail) ──────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS movements (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id         UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      action          TEXT NOT NULL CHECK (action IN ('check-in', 'check-out', 'transfer', 'adjust', 'consume')),
      from_location_id UUID REFERENCES locations(id) ON DELETE SET NULL,
      to_location_id  UUID REFERENCES locations(id) ON DELETE SET NULL,
      quantity        INTEGER NOT NULL DEFAULT 1,
      reason          TEXT,
      notes           TEXT,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS movements_user_idx ON movements(user_id);
    CREATE INDEX IF NOT EXISTS movements_item_idx ON movements(item_id);
    CREATE INDEX IF NOT EXISTS movements_created_idx ON movements(created_at DESC);

    -- ─── Shopping list ────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS shopping_list (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id         UUID REFERENCES items(id) ON DELETE SET NULL,
      name            TEXT NOT NULL,
      quantity_needed INTEGER NOT NULL DEFAULT 1,
      auto_added      BOOLEAN NOT NULL DEFAULT false,
      checked         BOOLEAN NOT NULL DEFAULT false,
      added_by        UUID REFERENCES users(id),
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      checked_at      TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS shopping_user_idx ON shopping_list(user_id);
    CREATE INDEX IF NOT EXISTS shopping_checked_idx ON shopping_list(user_id, checked);

    -- ─── Pending scans ────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS pending_scans (
      id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      barcode           TEXT NOT NULL,
      barcode_format    TEXT,
      location_id       UUID REFERENCES locations(id) ON DELETE SET NULL,
      action            TEXT CHECK (action IN ('check-in', 'check-out')),
      quantity          INTEGER NOT NULL DEFAULT 1,
      resolved          BOOLEAN NOT NULL DEFAULT false,
      resolved_item_id  UUID REFERENCES items(id) ON DELETE SET NULL,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS pending_scans_user_idx ON pending_scans(user_id);
    CREATE INDEX IF NOT EXISTS pending_scans_resolved_idx ON pending_scans(user_id, resolved);

    -- ─── Product cache (shared, no user_id) ──────────────────────────────────
    CREATE TABLE IF NOT EXISTS product_cache (
      barcode     TEXT PRIMARY KEY,
      data        JSONB NOT NULL,
      fetched_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- ─── User preferences ─────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS user_preferences (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id     UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      location_id UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      last_action TEXT NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, item_id, location_id)
    );

    -- ─── Space members ────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS space_members (
      id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      space_id  UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      user_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role      TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (space_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS space_members_space_idx ON space_members(space_id);
    CREATE INDEX IF NOT EXISTS space_members_user_idx ON space_members(user_id);

    -- Backfill space creators as owners (idempotent)
    INSERT INTO space_members (space_id, user_id, role)
    SELECT id, user_id, 'owner' FROM spaces
    ON CONFLICT (space_id, user_id) DO NOTHING;

    -- ─── Space invitations ────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS space_invitations (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      space_id      UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      inviter_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      invitee_email TEXT NOT NULL DEFAULT '',
      token         TEXT UNIQUE NOT NULL,
      expires_at    TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '7 days',
      accepted_at   TIMESTAMPTZ,
      accepted_by   UUID REFERENCES users(id),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS space_invitations_space_idx ON space_invitations(space_id);
    CREATE INDEX IF NOT EXISTS space_invitations_token_idx ON space_invitations(token);
  `);
}

module.exports = { query, transaction, pool, bootstrap };
