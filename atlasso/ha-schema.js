'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Fresh pilot admission only, never an automatic upgrade of retained hosted data.
async function prepareHaSchema(db, {connection, migrationsDir}) {
  if (!connection || typeof connection.issuer !== 'string' || !connection.issuer) throw new Error('HA connection required');
  const files = fs.readdirSync(migrationsDir).filter(name => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
  if (!files.length) throw new Error('HA migrations missing');
  return db.transaction(async client => {
    const {rows: paths} = await client.query('SELECT current_schemas(false)::text[] AS schemas');
    if (paths.length !== 1 || !Array.isArray(paths[0].schemas) || paths[0].schemas.length !== 1 || paths[0].schemas[0] !== 'public') throw new Error('Unsupported HA database namespace');
    const {rows: temporary} = await client.query("SELECT relname FROM pg_class WHERE relnamespace = pg_my_temp_schema()");
    if (temporary.length) throw new Error('HA database temporary relations are unsupported');
    const {rows: foreign} = await client.query("SELECT n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname <> 'public' AND n.nspname <> 'information_schema' AND left(n.nspname, 3) <> 'pg_' AND c.relkind IN ('r','p','v','m','f','S')");
    if (foreign.length) throw new Error('Retained relations outside HA database namespace');
    await client.query('SELECT pg_advisory_xact_lock(1096043603, 2)');
    const {rows: tables} = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
    if (tables.some(row => row.tablename === 'atlasso_ha_pilot_meta')) {
      const {rows: metadata} = await client.query('SELECT version, issuer FROM public.atlasso_ha_pilot_meta');
      if (metadata.length !== 1 || metadata[0].version !== 1 || metadata[0].issuer !== connection.issuer) throw new Error('HA pilot connection binding mismatch');
      const {rows: applied} = await client.query('SELECT version FROM public.schema_migrations');
      const expected = files.map(file => file.slice(0, -4));
      if (applied.length !== expected.length || expected.some(version => !applied.some(row => row.version === version))) throw new Error('HA pilot migration mismatch');
      return;
    }
    if (tables.length) throw new Error('HA pilot requires a fresh empty database');
    const {rows: retainedPublic} = await client.query("SELECT c.relname AS name, c.relkind AS kind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')");
    if (retainedPublic.length) throw new Error('HA pilot requires a fresh empty database');
    await client.query('CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    for (const file of files) {
      await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
      await client.query('INSERT INTO schema_migrations(version) VALUES($1)', [file.slice(0, -4)]);
    }
    await client.query('CREATE TABLE atlasso_ha_pilot_meta (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL CHECK(version=1), issuer TEXT NOT NULL)');
    await client.query('INSERT INTO atlasso_ha_pilot_meta(id,version,issuer) VALUES(1,1,$1)', [connection.issuer]);
  });
}
module.exports = {prepareHaSchema};
