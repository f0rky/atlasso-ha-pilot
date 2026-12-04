'use strict';

const WORKOS_ISSUER = 'workos';
class IdentityError extends Error {
  constructor(status, message) { super(message); this.status = status; this.statusCode = status; }
}
function text(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value);
}
function validateIdentity(identity) {
  const invalid = () => { throw new IdentityError(400, 'Invalid identity'); };
  if (!identity || !['workos', 'home_assistant'].includes(identity.provider) ||
      (identity.provider === 'workos' && identity.issuer !== WORKOS_ISSUER) ||
      !text(identity.issuer, 512) || !text(identity.subject, 1024) ||
      !identity.profile || !text(identity.profile.displayName, 256)) invalid();
  // Bound UTF-8 index bytes as well as JS string lengths (PostgreSQL btree key limit).
  if (Buffer.byteLength(identity.provider + identity.issuer + identity.subject, 'utf8') > 2000) invalid();
  const { email, pictureUrl } = identity.profile;
  if (email != null && !text(email, 320)) invalid();
  if (pictureUrl != null) {
    if (!text(pictureUrl, 2048)) invalid();
    try {
      const url = new URL(pictureUrl);
      if (url.protocol !== 'https:' || url.username || url.password) invalid();
    } catch { invalid(); }
  }
  // Snapshot trusted adapter values before any await; never normalize identity keys.
  return { provider: identity.provider, issuer: identity.issuer, subject: identity.subject,
    profile: { displayName: identity.profile.displayName, email: email ?? null, pictureUrl: pictureUrl ?? null } };
}
async function transaction(db, fn) {
  try { return await db.transaction(fn); }
  catch (err) {
    if (err instanceof IdentityError) throw err;
    throw new IdentityError(500, 'Identity operation failed');
  }
}

async function lockMutation(client, identity) {
  // Acquire in this order everywhere: global mutation lock, tuple lock, user row.
  // The two-int lock namespace is separate from the hashed bigint namespace.
  await client.query('SELECT pg_advisory_xact_lock(1096043603, 1)');
  if (identity) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [JSON.stringify([identity.provider, identity.issuer, identity.subject])]);
}
function uuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new IdentityError(400, 'Invalid account or identity ID');
  }
  return value.toLowerCase();
}
async function findIdentity(client, identity) {
  return (await client.query('SELECT * FROM auth_identities WHERE provider = $1 AND issuer = $2 AND subject = $3',
    [identity.provider, identity.issuer, identity.subject])).rows[0];
}
async function insertIdentity(client, userId, identity) {
  return (await client.query('INSERT INTO auth_identities (user_id, provider, issuer, subject) VALUES ($1, $2, $3, $4) RETURNING *',
    [userId, identity.provider, identity.issuer, identity.subject])).rows[0];
}
async function legacyUser(client, identity) {
  return (await client.query('SELECT * FROM users WHERE workos_user_id = $1 FOR UPDATE', [identity.subject])).rows[0];
}
async function resolveIdentity(db, input) {
  const identity = validateIdentity(input);
  return transaction(db, async client => {
    await lockMutation(client, identity);
    const existing = await findIdentity(client, identity);
    if (existing) {
      const user = (await client.query('SELECT * FROM users WHERE id = $1', [existing.user_id])).rows[0];
      if (!user) throw new IdentityError(500, 'Identity operation failed');
      return { user, identity: existing };
    }
    let user = identity.provider === 'workos' ? await legacyUser(client, identity) : null;
    if (!user) user = (await client.query('INSERT INTO users (workos_user_id, email, display_name, profile_pic_url) VALUES ($1, $2, $3, $4) RETURNING *',
      [identity.provider === 'workos' ? identity.subject : null, identity.profile.email, identity.profile.displayName, identity.profile.pictureUrl])).rows[0];
    return { user, identity: await insertIdentity(client, user.id, identity) };
  });
}

async function linkIdentity(db, inputUserId, input) {
  const userId = uuid(inputUserId);
  const identity = validateIdentity(input);
  return transaction(db, async client => {
    await lockMutation(client, identity);
    let user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId])).rows[0];
    if (!user) throw new IdentityError(404, 'Account not found');
    const existing = await findIdentity(client, identity);
    if (existing && existing.user_id !== userId) throw new IdentityError(409, 'Identity already linked');
    if (identity.provider === 'workos') {
      if (user.workos_user_id && user.workos_user_id !== identity.subject) throw new IdentityError(409, 'Conflicting WorkOS identity');
      const legacy = await legacyUser(client, identity);
      if (legacy && legacy.id !== userId) throw new IdentityError(409, 'Identity already linked');
      if (!user.workos_user_id) user = (await client.query('UPDATE users SET workos_user_id = $2 WHERE id = $1 RETURNING *', [userId, identity.subject])).rows[0];
    }
    return { user, identity: existing || await insertIdentity(client, userId, identity) };
  });
}

async function listIdentities(db, inputUserId) {
  const userId = uuid(inputUserId);
  return transaction(db, async client => (await client.query('SELECT * FROM auth_identities WHERE user_id = $1 ORDER BY created_at, id', [userId])).rows);
}

async function unlinkIdentity(db, inputUserId, inputIdentityId) {
  const userId = uuid(inputUserId);
  const identityId = uuid(inputIdentityId);
  return transaction(db, async client => {
    await lockMutation(client);
    const user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId])).rows[0];
    if (!user) throw new IdentityError(404, 'Account not found');
    const identities = (await client.query('SELECT * FROM auth_identities WHERE user_id = $1', [userId])).rows;
    const identity = identities.find(row => row.id === identityId);
    if (!identity) throw new IdentityError(404, 'Identity not found');
    if (identities.length <= 1) throw new IdentityError(409, 'Cannot unlink final identity');
    await client.query('DELETE FROM auth_identities WHERE id = $1 AND user_id = $2 RETURNING *', [identityId, userId]);
    if (identity.provider === 'workos' && user.workos_user_id === identity.subject) {
      await client.query('UPDATE users SET workos_user_id = NULL WHERE id = $1 AND workos_user_id = $2', [userId, identity.subject]);
    }
    return identity;
  });
}

module.exports = { WORKOS_ISSUER, resolveIdentity, linkIdentity, listIdentities, unlinkIdentity };
