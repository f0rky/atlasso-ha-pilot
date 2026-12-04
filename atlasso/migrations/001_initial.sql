-- Atlasso initial schema
-- Applied by scripts/migrate.js

-- Enable UUID generation
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─── Users ────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workos_user_id  TEXT UNIQUE NOT NULL,
  email           TEXT NOT NULL,
  display_name    TEXT NOT NULL,
  profile_pic_url TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── User settings ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS user_settings (
  user_id          UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  theme            TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark', 'light', 'auto')),
  default_space_id UUID,
  outdoor_default  BOOLEAN NOT NULL DEFAULT false,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Spaces ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS spaces (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS spaces_user_idx ON spaces(user_id);

-- FK from user_settings → spaces (deferred because spaces created after user_settings)
ALTER TABLE user_settings
  ADD CONSTRAINT user_settings_default_space_fk
  FOREIGN KEY (default_space_id) REFERENCES spaces(id) ON DELETE SET NULL
  NOT VALID;

-- ─── Locations ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS locations (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  atlasso_id  TEXT UNIQUE NOT NULL,
  space_id    UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  parent_id   UUID REFERENCES locations(id) ON DELETE SET NULL,
  name        TEXT NOT NULL,
  icon_url    TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS locations_user_idx   ON locations(user_id);
CREATE INDEX IF NOT EXISTS locations_space_idx  ON locations(space_id);
CREATE INDEX IF NOT EXISTS locations_parent_idx ON locations(parent_id);

-- ─── Items ────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS items (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  atlasso_id        TEXT UNIQUE,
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

CREATE INDEX IF NOT EXISTS items_user_idx        ON items(user_id);
CREATE INDEX IF NOT EXISTS items_barcode_idx     ON items(barcode);
CREATE INDEX IF NOT EXISTS items_atlasso_id_idx  ON items(atlasso_id);
CREATE INDEX IF NOT EXISTS items_updated_idx     ON items(user_id, updated_at DESC);

-- ─── Item photos ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS item_photos (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id    UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  filename   TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS item_photos_item_idx ON item_photos(item_id);
CREATE INDEX IF NOT EXISTS item_photos_user_idx ON item_photos(user_id);

-- ─── Stock ────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS stock (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id        UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  location_id    UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  quantity       INTEGER NOT NULL DEFAULT 0,
  last_action    TEXT CHECK (last_action IN ('check-in', 'check-out', 'transfer', 'adjust', 'consume')),
  last_action_by UUID REFERENCES users(id),
  last_action_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, item_id, location_id)
);

CREATE INDEX IF NOT EXISTS stock_user_idx     ON stock(user_id);
CREATE INDEX IF NOT EXISTS stock_item_idx     ON stock(item_id);
CREATE INDEX IF NOT EXISTS stock_location_idx ON stock(location_id);

-- ─── Movements (audit trail) ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS movements (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id          UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  action           TEXT NOT NULL CHECK (action IN ('check-in', 'check-out', 'transfer', 'adjust', 'consume')),
  from_location_id UUID REFERENCES locations(id) ON DELETE SET NULL,
  to_location_id   UUID REFERENCES locations(id) ON DELETE SET NULL,
  quantity         INTEGER NOT NULL DEFAULT 1,
  reason           TEXT,
  notes            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS movements_user_idx    ON movements(user_id);
CREATE INDEX IF NOT EXISTS movements_item_idx    ON movements(item_id);
CREATE INDEX IF NOT EXISTS movements_created_idx ON movements(created_at DESC);

-- ─── Shopping list ────────────────────────────────────────────────────────────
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

CREATE INDEX IF NOT EXISTS shopping_user_idx    ON shopping_list(user_id);
CREATE INDEX IF NOT EXISTS shopping_checked_idx ON shopping_list(user_id, checked);

-- ─── Pending scans ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pending_scans (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  barcode          TEXT NOT NULL,
  barcode_format   TEXT,
  location_id      UUID REFERENCES locations(id) ON DELETE SET NULL,
  action           TEXT CHECK (action IN ('check-in', 'check-out')),
  quantity         INTEGER NOT NULL DEFAULT 1,
  resolved         BOOLEAN NOT NULL DEFAULT false,
  resolved_item_id UUID REFERENCES items(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS pending_scans_user_idx     ON pending_scans(user_id);
CREATE INDEX IF NOT EXISTS pending_scans_resolved_idx ON pending_scans(user_id, resolved);

-- ─── Product cache (shared across users) ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS product_cache (
  barcode    TEXT PRIMARY KEY,
  data       JSONB NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── User preferences ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS user_preferences (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id     UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  last_action TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, item_id, location_id)
);
