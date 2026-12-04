'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
function owningModule() { assert.ok(fs.existsSync(path.join(root, 'ha-schema.js')), 'HA pilot schema admission module must exist'); return require('../ha-schema'); }
const connection = { issuer: 'home-assistant:fixture-connection' };
function fixture(tables = [], metadata = [], versions = [], schemas = ['public'], foreign = [], temporary = [], publicRelations = []) {
  const queries = [];
  const client = { async query(sql, values) {
    queries.push({sql, values});
    if (sql.includes('pg_my_temp_schema()')) return {rows:temporary};
    if (sql.includes('current_schemas(false)')) return {rows:[{schemas:sql.includes('::text[]') ? schemas : '{'+schemas.join(',')+'}'}]};
    if (sql.includes('FROM pg_class') && sql.includes("n.nspname = 'public'")) return {rows:publicRelations};
    if (sql.includes('FROM pg_class')) return {rows:foreign};
    if (sql.includes('FROM pg_tables')) return {rows: tables.map(tablename => ({tablename}))};
    if (sql.includes('SELECT version, issuer FROM public.atlasso_ha_pilot_meta')) return {rows: metadata};
    if (sql.includes('SELECT version FROM public.schema_migrations')) return {rows: versions.map(version => ({version}))};
    return {rows: []};
  }};
  return {queries, db: {transaction: fn => fn(client)}};
}
test('nonpublic search paths and retained nonpublic relations are rejected before migration', async () => {
  for (const f of [fixture([],[],[],['retained','public']),fixture([],[],[],['public'],[{schema:'retained',name:'users'}])]) {
    await assert.rejects(owningModule().prepareHaSchema(f.db,{connection,migrationsDir:path.join(root,'migrations')}), /namespace/);
    assert.equal(f.queries.filter(q=>/CREATE|INSERT|ALTER|DELETE|UPDATE/i.test(q.sql)).length,0);
  }
});
test('temporary relations are refused even when the explicit path is public', async () => {
  const f=fixture([],[],[],['public'],[],[{name:'users'}]);
  await assert.rejects(owningModule().prepareHaSchema(f.db,{connection,migrationsDir:path.join(root,'migrations')}), /temporary/);
  assert.equal(f.queries.filter(q=>/CREATE|INSERT|ALTER|DELETE|UPDATE/i.test(q.sql)).length,0);
});
test('system schema prefix exclusion treats underscore literally', async () => {
  const f=fixture();
  await owningModule().prepareHaSchema(f.db,{connection,migrationsDir:path.join(root,'migrations')});
  const catalog=f.queries.find(q=>q.sql.includes('FROM pg_class') && !q.sql.includes('pg_my_temp_schema()'));
  assert.ok(catalog);
  assert.doesNotMatch(catalog.sql,/LIKE 'pg_%'/);
  assert.match(catalog.sql,/left\(n\.nspname, 3\) <> 'pg_'/);
});
test('proven pilot restart reads matching namespace and versions without writes', async () => {
  const versions = fs.readdirSync(path.join(root, 'migrations')).filter(f => f.endsWith('.sql')).sort().map(f => f.slice(0, -4));
  const f = fixture(['users', 'auth_identities', 'schema_migrations', 'atlasso_ha_pilot_meta'], [{version:1, issuer:connection.issuer}], versions);
  await owningModule().prepareHaSchema(f.db, {connection, migrationsDir:path.join(root, 'migrations')});
  assert.equal(f.queries.filter(q => /CREATE|INSERT|ALTER|DELETE|UPDATE/i.test(q.sql)).length, 0);
  for (const metadata of [[{version:1, issuer:'different-namespace'}], [], [{version:2, issuer:connection.issuer}]]) {
    const bad = fixture(['atlasso_ha_pilot_meta'], metadata, versions);
    await assert.rejects(owningModule().prepareHaSchema(bad.db, {connection, migrationsDir:path.join(root, 'migrations')}), /binding mismatch/);
    assert.equal(bad.queries.filter(q => /CREATE|INSERT|ALTER|DELETE|UPDATE/i.test(q.sql)).length, 0);
  }
  const partial = fixture(['atlasso_ha_pilot_meta'], [{version:1, issuer:connection.issuer}], versions.slice(0, -1));
  await assert.rejects(owningModule().prepareHaSchema(partial.db, {connection, migrationsDir:path.join(root, 'migrations')}), /migration mismatch/);
});
test('foreign public schema is refused before any DDL or migration write', async () => {
  const f = fixture(['users', 'items']);
  await assert.rejects(owningModule().prepareHaSchema(f.db, {connection, migrationsDir: path.join(root, 'migrations')}), /fresh empty database/);
  assert.equal(f.queries.filter(q => /CREATE|INSERT|ALTER|DELETE|UPDATE/i.test(q.sql)).length, 0);
});
test('fresh admission refuses retained public non-table relations before any write', async () => {
  for (const relkind of ['S','v','m','f']) {
    const f = fixture([],[],[],['public'],[],[],[{name:'retained_relation',kind:relkind}]);
    await assert.rejects(owningModule().prepareHaSchema(f.db,{connection,migrationsDir:path.join(root,'migrations')}), /fresh empty database/);
    assert.equal(f.queries.filter(q=>/CREATE|INSERT|ALTER|DELETE|UPDATE/i.test(q.sql)).length,0);
  }
});
test('fresh HA pilot applies actual ordered SQL and binds the connection atomically', async () => {
  const f = fixture();
  await owningModule().prepareHaSchema(f.db, {connection, migrationsDir: path.join(root, 'migrations')});
  const bodies = fs.readdirSync(path.join(root, 'migrations')).filter(f => f.endsWith('.sql')).sort().map(f => fs.readFileSync(path.join(root, 'migrations', f), 'utf8'));
  for (const body of bodies) assert.equal(f.queries.filter(q => q.sql === body).length, 1);
  assert.equal(f.queries.filter(q => q.sql.includes('INSERT INTO atlasso_ha_pilot_meta')).length, 1);
  assert.equal(f.queries.at(-1).values[0], connection.issuer);
});
