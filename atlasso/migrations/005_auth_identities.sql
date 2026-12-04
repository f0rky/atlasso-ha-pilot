-- CANDIDATE ONLY: future fresh Home Assistant target; never apply to retained production.
-- The migration runner supplies the transaction. Re-running the body is supported.
-- Keep UUID users.id and every inventory/ownership FK unchanged.
ALTER TABLE users ALTER COLUMN workos_user_id DROP NOT NULL;
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;

CREATE TABLE IF NOT EXISTS auth_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('workos', 'home_assistant')),
  issuer TEXT NOT NULL CHECK (length(issuer) BETWEEN 1 AND 512),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 1024),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT auth_identities_index_bytes CHECK (octet_length(provider) + octet_length(issuer) + octet_length(subject) <= 2000),
  CONSTRAINT auth_identities_provider_issuer_subject_key UNIQUE (provider, issuer, subject),
  CONSTRAINT auth_identities_workos_issuer CHECK (provider <> 'workos' OR issuer = 'workos')
);
CREATE INDEX IF NOT EXISTS auth_identities_user_idx ON auth_identities(user_id);

INSERT INTO auth_identities (user_id, provider, issuer, subject)
SELECT id, 'workos', 'workos', workos_user_id FROM users
WHERE workos_user_id IS NOT NULL
ON CONFLICT (provider, issuer, subject) DO NOTHING;

-- Never silently bless a pre-existing conflicting tuple on a manual rerun.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM users u JOIN auth_identities a
      ON a.provider = 'workos' AND a.issuer = 'workos' AND a.subject = u.workos_user_id
    WHERE a.user_id <> u.id
  ) THEN
    RAISE EXCEPTION 'Conflicting legacy identity ownership';
  END IF;
END $$;
