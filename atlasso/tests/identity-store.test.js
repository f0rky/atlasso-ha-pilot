'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const storePath = path.join(__dirname, '..', 'identity-store.js');
const store = fs.existsSync(storePath) ? require(storePath) : {};
const U = '11111111-1111-4111-8111-111111111111';
const V = '22222222-2222-4222-8222-222222222222';
const I = '33333333-3333-4333-8333-333333333333';
const ha = (subject = 'ha-user') => ({ provider: 'home_assistant', issuer: 'https://ha.example', subject, profile: { displayName: 'Fixture' } });
const workos = (subject = 'user_workos') => ({ ...ha(subject), provider: 'workos', issuer: 'workos' });
const user = { id: U, workos_user_id: null, email: null, display_name: 'Fixture' };
const row = { id: I, user_id: U, provider: 'home_assistant', issuer: 'https://ha.example', subject: 'ha-user' };
function scripted(steps) {
  const log = [];
  let transactions = 0;
  const db = { log, get transactions() { return transactions; }, async transaction(fn) {
    transactions++; log.push('BEGIN');
    try {
      const result = await fn({ async query(sql, params = []) {
        log.push({ sql, params });
        const step = steps.shift();
        assert.ok(step, `Unexpected query: ${sql}`);
        assert.match(sql, step[0]);
        if (step[2]) step[2](params, sql);
        if (step[1] instanceof Error) throw step[1];
        return { rows: step[1] || [] };
      } });
      assert.equal(steps.length, 0, 'All expected SQL executed');
      log.push('COMMIT'); return result;
    } catch (err) { log.push('ROLLBACK'); throw err; }
  } };
  return db;
}
const globalLock = [/SELECT pg_advisory_xact_lock\(1096043603, 1\)/, []];
const lock = [/pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/, [], params => {
  assert.deepEqual(JSON.parse(params[0]), ['home_assistant', 'https://ha.example', 'ha-user']);
  assert.ok(!params[0].includes('\0'));
}];

test('HA provisioning stores nullable legacy references and returns durable UUID identity in one transaction', async () => {
  assert.equal(typeof store.resolveIdentity, 'function');
  const db = scripted([
    globalLock, lock, [/SELECT .* FROM auth_identities/s, []],
    [/INSERT INTO users/s, [user], p => assert.deepEqual(p, [null, null, 'Fixture', null])],
    [/INSERT INTO auth_identities/s, [row], p => assert.deepEqual(p, [U, 'home_assistant', 'https://ha.example', 'ha-user'])],
  ]);
  assert.deepEqual(await store.resolveIdentity(db, ha()), { user, identity: row });
  assert.equal(db.transactions, 1);
  assert.equal(db.log.at(-1), 'COMMIT');
});

test('rejects malformed identity inputs before opening a transaction', async () => {
  const cases = [null, {}, { ...ha(), provider: 'email' }, { ...ha(), issuer: '' },
    { ...ha(), issuer: 'x'.repeat(513) }, { ...ha(), subject: 'x'.repeat(1025) },
    { ...ha(), subject: '界'.repeat(800) },
    { ...ha(), subject: 'x\u0000y' }, { ...ha(), subject: 'x\ny' },
    { ...ha(), profile: {} }, { ...ha(), profile: { displayName: 'x', email: 3 } },
    { ...ha(), profile: { displayName: 'x', pictureUrl: 'javascript:alert(1)' } }];
  for (const identity of cases) {
    const db = scripted([]);
    await assert.rejects(store.resolveIdentity(db, identity), e => e.status === 400 && e.message === 'Invalid identity');
    assert.equal(db.transactions, 0);
  }
});

test('storage failures roll back and never expose provider subjects or SQL details', async () => {
  const db = scripted([globalLock, lock, [/SELECT .* FROM auth_identities/s, []],
    [/INSERT INTO users/s, [user]], [/INSERT INTO auth_identities/s, new Error('SECRET SQL subject email')]]);
  await assert.rejects(store.resolveIdentity(db, ha()), e => e.status === 500 && e.message === 'Identity operation failed' && !e.cause);
  assert.equal(db.log.at(-1), 'ROLLBACK');
});

const anyTupleLock = [/pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/, []];
test('canonical WorkOS resolution reuses the legacy account UUID without an email merge', async () => {
  const legacy = { ...user, workos_user_id: 'user_workos' };
  const wr = { ...row, provider: 'workos', issuer: 'workos', subject: 'user_workos' };
  const db = scripted([globalLock, anyTupleLock, [/SELECT .* FROM auth_identities/s, []],
    [/SELECT .* FROM users WHERE workos_user_id = \$1.*FOR UPDATE/s, [legacy]],
    [/INSERT INTO auth_identities/s, [wr], p => assert.equal(p[0], U)]]);
  assert.equal(store.WORKOS_ISSUER, 'workos');
  assert.deepEqual(await store.resolveIdentity(db, workos()), { user: legacy, identity: wr });
});

test('link is idempotent on same account and refuses a different owner without writes', async () => {
  for (const owner of [U, V]) {
    const db = scripted([globalLock, lock, [/SELECT .* FROM users WHERE id = \$1.*FOR UPDATE/s, [user]],
      [/SELECT .* FROM auth_identities/s, [{ ...row, user_id: owner }]]]);
    if (owner === U) assert.deepEqual(await store.linkIdentity(db, U, ha()), { user, identity: row });
    else await assert.rejects(store.linkIdentity(db, U, ha()), e => e.status === 409);
  }
});

test('link first WorkOS credential updates the legacy field but rejects conflicting legacy references', async () => {
  const wr = { ...row, provider: 'workos', issuer: 'workos', subject: 'user_workos' };
  const updated = { ...user, workos_user_id: 'user_workos' };
  const db = scripted([globalLock, anyTupleLock, [/SELECT .* FROM users WHERE id = \$1.*FOR UPDATE/s, [user]],
    [/SELECT .* FROM auth_identities/s, []], [/SELECT .* FROM users WHERE workos_user_id = \$1.*FOR UPDATE/s, []],
    [/UPDATE users SET workos_user_id = \$2.*RETURNING/s, [updated], p => assert.deepEqual(p, [U, 'user_workos'])],
    [/INSERT INTO auth_identities/s, [wr]]]);
  assert.deepEqual(await store.linkIdentity(db, U, workos()), { user: updated, identity: wr });
  const conflict = scripted([globalLock, anyTupleLock, [/SELECT .* FROM users WHERE id = \$1.*FOR UPDATE/s, [{ ...user, workos_user_id: 'other' }]],
    [/SELECT .* FROM auth_identities/s, []]]);
  await assert.rejects(store.linkIdentity(conflict, U, workos()), e => e.status === 409);
  const otherOwner = scripted([globalLock, anyTupleLock, [/SELECT .* FROM users WHERE id = \$1.*FOR UPDATE/s, [user]],
    [/SELECT .* FROM auth_identities/s, []], [/SELECT .* FROM users WHERE workos_user_id = \$1.*FOR UPDATE/s, [{ ...updated, id: V }]]]);
  await assert.rejects(store.linkIdentity(otherOwner, U, workos()), e => e.status === 409);
});

test('list and unlink are account scoped; final credential is never deleted', async () => {
  const db = scripted([[/SELECT .* FROM auth_identities WHERE user_id = \$1.*ORDER BY/s, [row], p => assert.deepEqual(p, [U])]]);
  assert.deepEqual(await store.listIdentities(db, U), [row]);
  const final = scripted([globalLock, [/SELECT .* FROM users WHERE id = \$1.*FOR UPDATE/s, [user]],
    [/SELECT .* FROM auth_identities WHERE user_id = \$1/s, [row]]]);
  await assert.rejects(store.unlinkIdentity(final, U, I), e => e.status === 409);
  const wrong = scripted([globalLock, [/SELECT .* FROM users WHERE id = \$1.*FOR UPDATE/s, [user]],
    [/SELECT .* FROM auth_identities WHERE user_id = \$1/s, []]]);
  await assert.rejects(store.unlinkIdentity(wrong, U, I), e => e.status === 404);
  const wr = { ...row, id: V, provider: 'workos', issuer: 'workos', subject: 'user_workos' };
  const remove = scripted([globalLock, [/SELECT .* FROM users WHERE id = \$1.*FOR UPDATE/s, [{ ...user, workos_user_id: 'user_workos' }]],
    [/SELECT .* FROM auth_identities WHERE user_id = \$1/s, [row, wr]],
    [/DELETE FROM auth_identities WHERE id = \$1 AND user_id = \$2/s, [wr], p => assert.deepEqual(p, [V, U])],
    [/UPDATE users SET workos_user_id = NULL/s, []]]);
  assert.deepEqual(await store.unlinkIdentity(remove, U, V), wr);
});

test('UUID and link identity validation precedes all database activity', async () => {
  for (const invoke of [db => store.linkIdentity(db, 'invalid', ha()), db => store.linkIdentity(db, U, {}),
    db => store.listIdentities(db, 'invalid'), db => store.unlinkIdentity(db, U, 'invalid')]) {
    const db = scripted([]);
    await assert.rejects(invoke(db), e => e.status === 400);
    assert.equal(db.transactions, 0);
  }
});

test('WorkOS uses only the canonical verified issuer to avoid cross-issuer legacy merging', async () => {
  const db = scripted([]);
  await assert.rejects(store.resolveIdentity(db, { ...workos(), issuer: 'foreign-issuer' }), e => e.status === 400);
  assert.equal(db.transactions, 0);
});

test('migration 005 explicitly preserves users UUID ownership and backfills the canonical tuple', () => {
  const file = path.join(__dirname, '..', 'migrations', '005_auth_identities.sql');
  assert.ok(fs.existsSync(file), 'Migration 005 must exist');
  const sql = fs.readFileSync(file, 'utf8');
  assert.match(sql, /ALTER TABLE users ALTER COLUMN workos_user_id DROP NOT NULL/i);
  assert.match(sql, /ALTER TABLE users ALTER COLUMN email DROP NOT NULL/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS auth_identities/i);
  assert.match(sql, /REFERENCES users\(id\) ON DELETE CASCADE/i);
  assert.match(sql, /UNIQUE\s*\(provider, issuer, subject\)/i);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS .* ON auth_identities\(user_id\)/i);
  assert.match(sql, /SELECT id, 'workos', 'workos', workos_user_id FROM users/i);
  assert.match(sql, /ON CONFLICT \(provider, issuer, subject\) DO NOTHING/i);
  assert.doesNotMatch(sql, /UPDATE users SET id|DELETE FROM users|INSERT INTO users/i);
});

// Stateful SQL-boundary simulation, NOT a PostgreSQL emulator/qualification.
// The global advisory call is a real async mutex here; mutations use an isolated
// snapshot and only commit after the exported repository callback succeeds.
function memoryDB(seed = { users: [], identities: [], inventory: ['untouched'] }) {
  let state = structuredClone(seed);
  let tail = Promise.resolve();
  let next = 10;
  const id = () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`;
  let failInsert = false;
  const effects = { userInserts: 0, legacyUpdates: 0, injectedFailures: 0 };
  return {
    effects,
    get state() { return structuredClone(state); },
    failNextIdentityInsert() { failInsert = true; },
    async transaction(fn) {
      let release;
      let local;
      const client = { async query(sql, p = []) {
        if (sql === 'SELECT pg_advisory_xact_lock(1096043603, 1)') {
          const before = tail;
          tail = new Promise(resolve => { release = resolve; });
          await before;
          local = structuredClone(state);
          return { rows: [] };
        }
        if (sql.includes('hashtextextended')) {
          assert.ok(local, 'Global lock acquired before tuple lock');
          assert.equal(JSON.parse(p[0]).length, 3);
          return { rows: [] };
        }
        const s = local || state;
        let rows;
        if (sql.startsWith('SELECT * FROM auth_identities WHERE provider')) rows = s.identities.filter(r => r.provider === p[0] && r.issuer === p[1] && r.subject === p[2]);
        else if (sql.startsWith('SELECT * FROM auth_identities WHERE user_id')) rows = s.identities.filter(r => r.user_id === p[0]);
        else if (sql.startsWith('SELECT * FROM users WHERE workos_user_id')) rows = s.users.filter(r => r.workos_user_id === p[0]);
        else if (sql.startsWith('SELECT * FROM users WHERE id')) rows = s.users.filter(r => r.id === p[0]);
        else {
          assert.ok(local, 'Every mutation needs global transaction lock');
          if (sql.startsWith('INSERT INTO users')) {
            const r = { id: id(), workos_user_id: p[0], email: p[1], display_name: p[2], profile_pic_url: p[3] };
            if (p[0] && s.users.some(u => u.workos_user_id === p[0])) throw new Error('duplicate legacy reference');
            s.users.push(r); effects.userInserts++; rows = [r];
          } else if (sql.startsWith('INSERT INTO auth_identities')) {
            if (failInsert) { failInsert = false; effects.injectedFailures++; throw new Error('injected identity insert failure'); }
            if (s.identities.some(r => r.provider === p[1] && r.issuer === p[2] && r.subject === p[3])) throw new Error('duplicate identity');
            const r = { id: id(), user_id: p[0], provider: p[1], issuer: p[2], subject: p[3] };
            s.identities.push(r); rows = [r];
          } else if (sql.startsWith('DELETE FROM auth_identities')) {
            rows = s.identities.filter(r => r.id === p[0] && r.user_id === p[1]);
            s.identities = s.identities.filter(r => !(r.id === p[0] && r.user_id === p[1]));
          } else if (sql.startsWith('UPDATE users SET workos_user_id')) {
            rows = s.users.filter(r => r.id === p[0]);
            for (const r of rows) { r.workos_user_id = sql.includes('= NULL') ? null : p[1]; effects.legacyUpdates++; }
          } else assert.fail(`Unmodeled SQL: ${sql}`);
        }
        return { rows: structuredClone(rows) };
      } };
      try {
        const result = await fn(client);
        if (local) state = local;
        return result;
      } finally { if (release) release(); }
    },
  };
}

test('concurrent absent-identity resolves create exactly one account and one credential', async () => {
  const db = memoryDB();
  const results = await Promise.all(Array.from({ length: 12 }, () => store.resolveIdentity(db, ha())));
  assert.equal(new Set(results.map(r => r.user.id)).size, 1);
  assert.equal(new Set(results.map(r => r.identity.id)).size, 1);
  assert.equal(db.state.users.length, 1);
  assert.equal(db.state.identities.length, 1);
  assert.deepEqual(db.state.inventory, ['untouched']);
});

test('concurrent explicit links to different accounts yield one winner and a 409', async () => {
  const db = memoryDB({ users: [user, { ...user, id: V }], identities: [], inventory: ['untouched'] });
  const results = await Promise.allSettled([store.linkIdentity(db, U, ha()), store.linkIdentity(db, V, ha())]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  assert.equal(db.state.identities.length, 1);
  assert.equal(db.state.users.length, 2);
});

test('concurrent unlink attempts cannot remove the final credential or inventory', async () => {
  const second = { ...row, id: V, subject: 'second' };
  const db = memoryDB({ users: [user], identities: [row, second], inventory: ['untouched'] });
  const results = await Promise.allSettled([store.unlinkIdentity(db, U, I), store.unlinkIdentity(db, U, V)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  assert.equal(db.state.identities.length, 1);
  assert.deepEqual(db.state.users, [user]);
  assert.deepEqual(db.state.inventory, ['untouched']);
});

test('concurrent unlink/link and resolve/link serialize without orphan accounts', async () => {
  const db = memoryDB({ users: [user], identities: [row], inventory: ['untouched'] });
  const results = await Promise.allSettled([store.unlinkIdentity(db, U, I), store.linkIdentity(db, U, ha('second'))]);
  assert.equal(results[0].reason.status, 409);
  assert.equal(results[1].status, 'fulfilled');
  assert.equal(db.state.identities.length, 2);
  const race = memoryDB({ users: [user], identities: [row], inventory: ['untouched'] });
  const linked = store.linkIdentity(race, U, ha('new'));
  const resolved = store.resolveIdentity(race, ha('new'));
  assert.equal((await linked).user.id, (await resolved).user.id);
  assert.equal(race.state.users.length, 1);
  assert.equal(race.state.identities.length, 2);
});

test('failed inserts roll back new accounts and first WorkOS reference updates', async () => {
  const db = memoryDB();
  db.failNextIdentityInsert();
  await assert.rejects(store.resolveIdentity(db, ha()), e => e.status === 500);
  assert.equal(db.effects.userInserts, 1, 'Account write succeeded before injected failure');
  assert.equal(db.effects.injectedFailures, 1);
  assert.equal(db.state.users.length, 0);
  assert.equal(db.state.identities.length, 0);
  const link = memoryDB({ users: [user], identities: [row], inventory: ['untouched'] });
  link.failNextIdentityInsert();
  await assert.rejects(store.linkIdentity(link, U, workos()), e => e.status === 500);
  assert.equal(link.effects.legacyUpdates, 1, 'Legacy reference write succeeded before injected failure');
  assert.equal(link.effects.injectedFailures, 1);
  assert.deepEqual(link.state.users, [user]);
  assert.deepEqual(link.state.identities, [row]);
  assert.deepEqual(link.state.inventory, ['untouched']);
});

test('matching emails never merge accounts; opaque subject and issuer are exact keys', async () => {
  const db = memoryDB();
  const one = await store.resolveIdentity(db, { ...ha('A:b'), profile: { displayName: 'One', email: 'same@example.test' } });
  const two = await store.resolveIdentity(db, { ...ha('a:b'), profile: { displayName: 'Two', email: 'same@example.test' } });
  const three = await store.resolveIdentity(db, { ...ha('A:b'), issuer: 'https://other.example', profile: { displayName: 'Three', email: 'same@example.test' } });
  assert.equal(new Set([one.user.id, two.user.id, three.user.id]).size, 3);
  assert.equal(db.state.users.length, 3);
  assert.ok(db.state.users.every(u => u.workos_user_id === null));
});
