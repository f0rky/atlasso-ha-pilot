-- Migration 004: Space sharing
-- Adds space_members and space_invitations for multi-user inventory sharing.
-- Changes stock uniqueness from (user_id, item_id, location_id) to
-- (item_id, location_id) so shared-space stock is a single quantity.

-- ─── Space members ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS space_members (
  id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id  UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role      TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (space_id, user_id)
);

CREATE INDEX IF NOT EXISTS space_members_user_idx  ON space_members(user_id);
CREATE INDEX IF NOT EXISTS space_members_space_idx ON space_members(space_id);

-- ─── Space invitations ────────────────────────────────────────────────────────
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

CREATE INDEX IF NOT EXISTS space_invitations_token_idx ON space_invitations(token);
CREATE INDEX IF NOT EXISTS space_invitations_space_idx ON space_invitations(space_id);

-- ─── Backfill existing space creators as owners ───────────────────────────────
INSERT INTO space_members (space_id, user_id, role)
SELECT id, user_id, 'owner' FROM spaces
ON CONFLICT (space_id, user_id) DO NOTHING;

-- ─── Change stock uniqueness to (item_id, location_id) ───────────────────────
-- In a single-user setup there are no duplicate (item_id, location_id) rows.
-- If duplicates somehow exist, keep the one with the largest quantity.
DO $$
DECLARE dup RECORD;
BEGIN
  FOR dup IN
    SELECT item_id, location_id FROM stock
    GROUP BY item_id, location_id HAVING COUNT(*) > 1
  LOOP
    -- Sum quantities into the oldest row then delete the rest
    UPDATE stock SET
      quantity = (SELECT SUM(quantity) FROM stock WHERE item_id = dup.item_id AND location_id = dup.location_id)
    WHERE item_id = dup.item_id AND location_id = dup.location_id
      AND id = (SELECT id FROM stock WHERE item_id = dup.item_id AND location_id = dup.location_id ORDER BY created_at LIMIT 1);

    DELETE FROM stock
    WHERE item_id = dup.item_id AND location_id = dup.location_id
      AND id != (SELECT id FROM stock WHERE item_id = dup.item_id AND location_id = dup.location_id ORDER BY created_at LIMIT 1);
  END LOOP;
END $$;

-- Drop old constraint, add new one
ALTER TABLE stock DROP CONSTRAINT IF EXISTS stock_user_id_item_id_location_id_key;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_item_location_key') THEN
    ALTER TABLE stock ADD CONSTRAINT stock_item_location_key UNIQUE (item_id, location_id);
  END IF;
END $$;
