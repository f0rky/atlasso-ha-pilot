-- Plant / Horticultor module tables
-- Applied by scripts/migrate.js

-- ─── Nutrient types ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS nutrient_types (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  category    TEXT,
  description TEXT,
  item_id     UUID REFERENCES items(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS nutrient_types_user_idx ON nutrient_types(user_id);
CREATE INDEX IF NOT EXISTS nutrient_types_item_idx ON nutrient_types(item_id);

-- ─── Plant details (core plant metadata) ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS plant_details (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id           UUID NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
  species           TEXT,
  genus             TEXT,
  origin            TEXT,
  environment       TEXT CHECK (environment IN ('indoor', 'outdoor')),
  growing_medium    TEXT,
  plant_type        TEXT,
  generation_number INTEGER NOT NULL DEFAULT 0,
  acquired_date     DATE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS plant_details_user_idx ON plant_details(user_id);
CREATE INDEX IF NOT EXISTS plant_details_item_idx ON plant_details(item_id);

-- ─── Plant information (reference / care notes) ───────────────────────────────
CREATE TABLE IF NOT EXISTS plant_info (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id                UUID NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
  climate_requirements   TEXT,
  seasonal_behaviour     TEXT,
  scent                  TEXT,
  colour                 TEXT,
  visual_characteristics TEXT,
  care_notes             TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS plant_info_user_idx ON plant_info(user_id);
CREATE INDEX IF NOT EXISTS plant_info_item_idx ON plant_info(item_id);

-- ─── Plant dates (notable events) ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS plant_dates (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id    UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  date_type  TEXT NOT NULL,
  date       DATE NOT NULL,
  notes      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS plant_dates_user_idx ON plant_dates(user_id);
CREATE INDEX IF NOT EXISTS plant_dates_item_idx ON plant_dates(item_id);
CREATE INDEX IF NOT EXISTS plant_dates_date_idx ON plant_dates(date);

-- ─── Pollination events ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pollination_events (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pollinator_item_id        UUID REFERENCES items(id) ON DELETE SET NULL,
  receiver_item_id          UUID REFERENCES items(id) ON DELETE SET NULL,
  offspring_item_id         UUID REFERENCES items(id) ON DELETE SET NULL,
  open_pollination          BOOLEAN NOT NULL DEFAULT false,
  pollen_source_description TEXT,
  pollination_date          DATE,
  notes                     TEXT,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS pollination_user_idx       ON pollination_events(user_id);
CREATE INDEX IF NOT EXISTS pollination_pollinator_idx ON pollination_events(pollinator_item_id);
CREATE INDEX IF NOT EXISTS pollination_receiver_idx   ON pollination_events(receiver_item_id);
CREATE INDEX IF NOT EXISTS pollination_offspring_idx  ON pollination_events(offspring_item_id);

-- ─── Plant parents (manual/external parent entries) ───────────────────────────
CREATE TABLE IF NOT EXISTS plant_parents (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id        UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  parent_role    TEXT NOT NULL CHECK (parent_role IN ('mother', 'father', 'clone source', 'donor', 'other')),
  parent_item_id UUID REFERENCES items(id) ON DELETE SET NULL,
  parent_name    TEXT,
  parent_species TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS plant_parents_user_idx   ON plant_parents(user_id);
CREATE INDEX IF NOT EXISTS plant_parents_item_idx   ON plant_parents(item_id);
CREATE INDEX IF NOT EXISTS plant_parents_parent_idx ON plant_parents(parent_item_id);

-- ─── Feeding log ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS feeding_log (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id          UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  nutrient_type_id UUID REFERENCES nutrient_types(id) ON DELETE SET NULL,
  fed_date         DATE NOT NULL,
  quantity         TEXT,
  notes            TEXT,
  photo_filename   TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS feeding_log_user_idx     ON feeding_log(user_id);
CREATE INDEX IF NOT EXISTS feeding_log_item_idx     ON feeding_log(item_id);
CREATE INDEX IF NOT EXISTS feeding_log_nutrient_idx ON feeding_log(nutrient_type_id);
CREATE INDEX IF NOT EXISTS feeding_log_date_idx     ON feeding_log(fed_date);
