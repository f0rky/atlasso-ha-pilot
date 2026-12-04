// Atlasso — Express server
// Multi-user inventory & stock tracking. Auth via WorkOS. DB via PostgreSQL.

'use strict';

// Keep selftest ahead of dotenv, database, secrets, and application startup.
if (process.argv.includes('--selftest')) {
  // Child TAP output can exceed a pipe buffer. Preserve totals/evidence before
  // terminating any handles retained by dependency qualification.
  const finishSelftest = code => process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
  require('./selftest').run().then(
    () => finishSelftest(0),
    (err) => {
      console.error('SELFTEST FAIL:', err.stack || err);
      finishSelftest(1);
    }
  );
} else {
require('dotenv').config();

const express    = require('express');
const path       = require('path');
const fs         = require('fs');
const multer     = require('multer');
const sharp      = require('sharp');
const { createCanvas } = require('canvas');
const JsBarcode  = require('jsbarcode');
const QRCode     = require('qrcode');
const crypto     = require('crypto');
const https      = require('https');
const cookieParser = require('cookie-parser');

const db = require('./db');
const { createRuntime } = require('./ha-runtime');
const { createPageMiddleware, knownPageName, renderPageHtml } = require('./html-pages');
const { createIngressListener, getIngressContext } = require('./ha-ingress');
const { prepareHaSchema } = require('./ha-schema');
const { generateAtlassoId } = require('./atlasso-id');
const { smartLookup } = require('./openfoodfacts');
const { runAllPlugins, lookupLocalBarcodeContext } = require('./lookup-plugins');
const { requestOpenAIJson, normalizeLookupResult, resolveItem } = require('./resolution-core');

// ─── OpenAI key ───────────────────────────────────────────────────────────────
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || (process.env.ATLASSO_EDITION === 'selfhosted' ? null : (() => {
  try {
    const envFile = fs.readFileSync(
      path.join(require('os').homedir(), '.openclaw', 'secrets', 'openai.env'), 'utf-8'
    );
    const m = envFile.match(/OPENAI_API_KEY=(.+)/);
    return m ? m[1].trim() : null;
  } catch { return null; }
})());

// ─── Photo storage ────────────────────────────────────────────────────────────
if (process.env.ATLASSO_DATA_DIR !== undefined && !path.isAbsolute(process.env.ATLASSO_DATA_DIR)) {
  throw new Error('ATLASSO_DATA_DIR must be an absolute path');
}
const DATA_DIR    = process.env.ATLASSO_DATA_DIR === undefined
  ? path.join(__dirname, 'data')
  : path.resolve(process.env.ATLASSO_DATA_DIR);
const PHOTOS_DIR  = path.join(DATA_DIR, 'photos');
const STAGING_DIR = path.join(DATA_DIR, 'staging');
const STAGING_TTL_MS = 30 * 60 * 1000;
const STAGE_ID_RE = /^[a-f0-9]{16}$/i;
// Ownership is intentionally ephemeral because a pre-save draft is client-side only.
const stagedPhotoOwners = new Map();
fs.mkdirSync(STAGING_DIR, { recursive: true });
const runtime = createRuntime({ env: process.env, dataDir: DATA_DIR });
const { authMiddleware, loginHandler, callbackHandler, logoutHandler, haCallbackHandler,
  accountIdentitiesHandler, accountLinkHandler, accountUnlinkHandler } = runtime.auth;

function stagedPhotoPath(stageId) { return path.join(STAGING_DIR, `${stageId}.jpg`); }
function ownsStagedPhoto(stageId, userId) { return stagedPhotoOwners.get(stageId)?.userId === userId; }
function deleteStagedPhoto(stageId) {
  fs.rmSync(stagedPhotoPath(stageId), { force: true });
  stagedPhotoOwners.delete(stageId);
}
function cleanupExpiredStagedPhotos(now = Date.now()) {
  for (const [stageId, entry] of stagedPhotoOwners) {
    if (!entry.busy && now - entry.createdAt >= STAGING_TTL_MS) deleteStagedPhoto(stageId);
  }
  for (const filename of fs.readdirSync(STAGING_DIR)) {
    const match = filename.match(/^([a-f0-9]{16})\.jpg$/i);
    if (!match) continue;
    const stageId = match[1];
    if (stagedPhotoOwners.get(stageId)?.busy) continue;
    try {
      if (now - fs.statSync(stagedPhotoPath(stageId)).mtimeMs >= STAGING_TTL_MS) deleteStagedPhoto(stageId);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}
// Ownership cannot survive a restart, so discard unclaimable leftover draft files.
for (const filename of fs.readdirSync(STAGING_DIR)) {
  const match = filename.match(/^([a-f0-9]{16})\.jpg$/i);
  if (match) deleteStagedPhoto(match[1]);
}
setInterval(cleanupExpiredStagedPhotos, 5 * 60 * 1000).unref();

// ─── App setup ────────────────────────────────────────────────────────────────
const app  = express();
const PORT = process.env.PORT || 3007;
const HOST = process.env.HOST || '127.0.0.1';

app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());

// ─── Auth routes (no auth middleware) ─────────────────────────────────────────
app.get('/auth/login', loginHandler);
app.get('/auth/callback', async (req, res, next) => {
  const handler = await callbackHandler(db);
  return handler(req, res, next);
});
app.get('/auth/logout', logoutHandler);
app.get('/auth/ha/callback', async (req, res, next) => {
  const handler = await haCallbackHandler(db);
  return handler(req, res, next);
});

// ─── HTML page auth gate ──────────────────────────────────────────────────────
// Protect .html pages and / before express.static serves them.
// Static assets (CSS, JS, images) are served freely.
// Auth routes are excluded — they handle their own redirects.
const auth = authMiddleware(db);
app.use((req, res, next) => {
  const p = req.path;
  const isHtmlPage = Boolean(knownPageName(p)) || p.endsWith('.html');
  if (!isHtmlPage || p.startsWith('/auth/') || p === '/invite.html') return next();
  return auth(req, res, next);
});

// ─── Onboarding redirect ──────────────────────────────────────────────────────
// Must sit before express.static so it runs before index.html is served.
// req.user is already set by the auth gate above.
app.get('/', async (req, res, next) => {
  try {
    const [spacesResult, locsResult] = await Promise.all([
      db.query('SELECT COUNT(*) AS count FROM space_members WHERE user_id = $1', [req.user.id]),
      db.query('SELECT COUNT(*) AS count FROM locations l JOIN space_members sm ON sm.space_id = l.space_id WHERE sm.user_id = $1', [req.user.id]),
    ]);
    const hasSpaces    = parseInt(spacesResult.rows[0].count, 10) > 0;
    const hasLocations = parseInt(locsResult.rows[0].count, 10) > 0;
    if (!hasSpaces || !hasLocations) {
      return res.redirect(runtime.url(req, '/onboarding.html'));
    }
  } catch (err) {
    console.error('Onboarding check failed:', err);
  }
  next();
});

// ─── Private media ──────────────────────────────────────────────────────────
app.get('/photos/:ownerId/:itemId/:filename', auth, async (req, res) => {
  const { ownerId, itemId, filename } = req.params;
  if (![ownerId, itemId, filename].every(value => /^[A-Za-z0-9_-]+(?:\.jpg)?$/.test(value))) return res.status(404).end();
  try {
    const url = `/photos/${ownerId}/${itemId}/${filename}`;
    const { rows } = await db.query('SELECT id FROM item_photos WHERE item_id = $1 AND filename = $2', [itemId, url]);
    if (!rows.length || !await userCanAccessItem(db, req.user.id, itemId)) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, no-store');
    return res.sendFile(path.join(PHOTOS_DIR, ownerId, itemId, filename));
  } catch (err) { res.status(500).json({ error: 'Unable to serve photo' }); }
});
// Do not let legacy/unregistered media paths fall through into public static files.
app.use('/photos', (_req, res) => res.status(404).end());
app.get('/location-icons/:filename', auth, async (req, res) => {
  const { filename } = req.params;
  if (!/^[A-Za-z0-9_-]+\.jpg$/.test(filename)) return res.status(404).end();
  try {
    const { rows } = await db.query('SELECT id FROM locations WHERE icon_url = $1 AND space_id IN (SELECT space_id FROM space_members WHERE user_id = $2)', [`/location-icons/${filename}`, req.user.id]);
    if (!rows.length) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, no-store');
    return res.sendFile(path.join(DATA_DIR, 'location-icons', filename));
  } catch { res.status(500).json({ error: 'Unable to serve icon' }); }
});
app.use('/location-icons', (_req, res) => res.status(404).end());

// ─── Static files ─────────────────────────────────────────────────────────────
app.use(createPageMiddleware({ publicDir: path.join(__dirname, 'public') }));
app.use(express.static(path.join(__dirname, 'public'), { index: false, redirect: false, etag: false, maxAge: 0 }));

// ─── Multer config ─────────────────────────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    cb(null, file.mimetype.startsWith('image/'));
  },
});

// ─── Public health endpoint (no auth required) ───────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'atlasso' });
});

// ─── Identity-validating API health endpoint (no auth required) ──────────────
// Must be registered before the /api auth middleware so it is public.
app.get('/api/health', async (_req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  let dbStatus = 'ok';
  try {
    await db.pool.query('SELECT 1');
  } catch {
    dbStatus = 'error';
  }
  res.json({ service: 'atlasso', status: dbStatus === 'ok' ? 'ok' : 'degraded', db: dbStatus });
});

// ─── Auth middleware on all /api/* routes ─────────────────────────────────────
// Only token-based invite previews are public; accepting explicitly requires auth.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' && /^\/invites\/[^/]+$/.test(req.path)) return next();
  return auth(req, res, next);
});

// ─── Space membership helpers ─────────────────────────────────────────────────

async function getUserSpaceIds(db, userId) {
  const { rows } = await db.query(
    'SELECT space_id FROM space_members WHERE user_id = $1',
    [userId]
  );
  return rows.map(r => r.space_id);
}

async function userCanAccessSpace(db, userId, spaceId) {
  const { rows } = await db.query(
    'SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2',
    [spaceId, userId]
  );
  return rows.length > 0;
}

async function userIsSpaceOwner(db, userId, spaceId) {
  const { rows } = await db.query(
    "SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2 AND role = 'owner'",
    [spaceId, userId]
  );
  return rows.length > 0;
}

function stockQuantity(value, minimum = 1) {
  if (typeof value === 'string' && !/^\d+$/.test(value)) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const quantity = Number(value);
  return Number.isSafeInteger(quantity) && quantity >= minimum && quantity <= 2147483647 ? quantity : null;
}

// Item access must be established before adding any relationship that grants access.
// Shared placement is allowed only after existing owner/member entitlement is proven.
async function userCanAccessItem(db, userId, itemId) {
  const { rows } = await db.query(`
    SELECT i.id FROM items i WHERE i.id = $1 AND (i.user_id = $2 OR EXISTS (
      SELECT 1 FROM stock st JOIN locations l ON l.id = st.location_id
      JOIN space_members sm ON sm.space_id = l.space_id AND sm.user_id = $2
      WHERE st.item_id = i.id AND st.quantity > 0
    ))`, [itemId, userId]);
  return rows.length > 0;
}

// Helper: user's photo directory
// SQL aliases and parameter placeholders here are fixed server constants, never request input.
function itemEntitlementSql(alias, userParameter) {
  return `(${alias}.user_id = ${userParameter} OR EXISTS (
    SELECT 1 FROM stock st JOIN locations l ON l.id = st.location_id
    JOIN space_members sm ON sm.space_id = l.space_id AND sm.user_id = ${userParameter}
    WHERE st.item_id = ${alias}.id AND st.quantity > 0
  ))`;
}

function userPhotoDir(userId, itemId) {
  return path.join(PHOTOS_DIR, userId, itemId);
}
function ensurePhotoDir(userId, itemId) {
  const dir = userPhotoDir(userId, itemId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ─────────────────────────────────────────────────────────────────────────────
// API ROUTES
// ─────────────────────────────────────────────────────────────────────────────

// ─── /api/account identities ──────────────────────────────────────────────────
app.get('/api/account/identities', accountIdentitiesHandler(db));
app.post('/api/account/link', accountLinkHandler(db));
app.post('/api/account/identities/:identityId/unlink', accountUnlinkHandler(db));

// ─── /api/me ──────────────────────────────────────────────────────────────────
app.get('/api/me', async (req, res) => {
  try {
    const { rows: settings } = await db.query(
      'SELECT * FROM user_settings WHERE user_id = $1', [req.user.id]
    );
    res.json({
      user: req.user,
      settings: settings[0] || { theme: 'dark', outdoor_default: false },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// ─── /api/settings ────────────────────────────────────────────────────────────
app.get('/api/settings', async (req, res) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM user_settings WHERE user_id = $1', [req.user.id]
    );
    res.json(rows[0] || { theme: 'dark', outdoor_default: false });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.put('/api/settings', async (req, res) => {
  const { theme, outdoor_default, default_space_id } = req.body;
  try {
    await db.query(`
      INSERT INTO user_settings (user_id, theme, outdoor_default, default_space_id, updated_at)
      VALUES ($1, $2, $3, $4, NOW())
      ON CONFLICT (user_id) DO UPDATE SET
        theme = EXCLUDED.theme,
        outdoor_default = EXCLUDED.outdoor_default,
        default_space_id = EXCLUDED.default_space_id,
        updated_at = NOW()
    `, [req.user.id, theme || 'dark', outdoor_default || false, default_space_id || null]);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/spaces ──────────────────────────────────────────────────────────────
app.get('/api/spaces', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT s.*, sm.role
      FROM spaces s
      JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
      ORDER BY sm.role DESC, s.name
    `, [req.user.id]);
    res.json(rows);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/spaces', async (req, res) => {
  const { name, address, latitude, longitude } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const lat = latitude  != null ? parseFloat(latitude)  : null;
  const lng = longitude != null ? parseFloat(longitude) : null;
  try {
    const { rows } = await db.query(
      'INSERT INTO spaces (user_id, name, address, latitude, longitude) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [req.user.id, name.trim(), address?.trim() || null, lat, lng]
    );
    // Add creator as owner in space_members
    await db.query(
      "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'owner')",
      [rows[0].id, req.user.id]
    );
    // Create default user_settings row if needed
    await db.query(`
      INSERT INTO user_settings (user_id, default_space_id)
      VALUES ($1, $2)
      ON CONFLICT (user_id) DO NOTHING
    `, [req.user.id, rows[0].id]);
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.put('/api/spaces/:id', async (req, res) => {
  const { name, address, latitude, longitude } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const lat = latitude  != null ? parseFloat(latitude)  : null;
  const lng = longitude != null ? parseFloat(longitude) : null;
  try {
    if (!await userIsSpaceOwner(db, req.user.id, req.params.id)) {
      return res.status(403).json({ error: 'Only the space owner can edit it' });
    }
    const { rows } = await db.query(
      'UPDATE spaces SET name = $1, address = $2, latitude = $3, longitude = $4 WHERE id = $5 RETURNING *',
      [name.trim(), address?.trim() || null, lat, lng, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/spaces/:id', async (req, res) => {
  try {
    if (!await userIsSpaceOwner(db, req.user.id, req.params.id)) {
      return res.status(403).json({ error: 'Only the space owner can delete it' });
    }
    const { rowCount } = await db.query('DELETE FROM spaces WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/spaces/:id/members ──────────────────────────────────────────────────

app.get('/api/spaces/:id/members', async (req, res) => {
  try {
    if (!await userCanAccessSpace(db, req.user.id, req.params.id)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { rows } = await db.query(`
      SELECT sm.role, sm.joined_at, u.id, u.display_name, u.email, u.profile_pic_url
      FROM space_members sm
      JOIN users u ON u.id = sm.user_id
      WHERE sm.space_id = $1
      ORDER BY sm.role DESC, sm.joined_at
    `, [req.params.id]);
    res.json(rows);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/spaces/:id/invite', async (req, res) => {
  try {
    if (!await userIsSpaceOwner(db, req.user.id, req.params.id)) {
      return res.status(403).json({ error: 'Only space owners can invite members' });
    }
    const { email } = req.body;
    const token = crypto.randomBytes(16).toString('hex');
    const { rows } = await db.query(`
      INSERT INTO space_invitations (space_id, inviter_id, invitee_email, token)
      VALUES ($1, $2, $3, $4)
      RETURNING *
    `, [req.params.id, req.user.id, email?.trim().toLowerCase() || '', token]);

    // Prefer APP_URL so invite links use the public Funnel address when configured,
    // regardless of which host the owner is accessing Atlasso from.
    const baseUrl = process.env.APP_URL ||
      `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    const inviteUrl = `${baseUrl}/invite.html?token=${token}`;
    res.json({ token, invite_url: inviteUrl, expires_at: rows[0].expires_at });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/spaces/:id/members/:memberId', async (req, res) => {
  try {
    const isOwner = await userIsSpaceOwner(db, req.user.id, req.params.id);
    const isSelf = req.params.memberId === req.user.id;
    if (!isOwner && !isSelf) return res.status(403).json({ error: 'Forbidden' });

    // Cannot remove if it would leave the space ownerless
    if (isSelf || req.params.memberId === req.user.id) {
      const { rows: targetMember } = await db.query(
        "SELECT role FROM space_members WHERE space_id = $1 AND user_id = $2",
        [req.params.id, req.params.memberId]
      );
      if (targetMember[0]?.role === 'owner') {
        const { rows: ownerCount } = await db.query(
          "SELECT COUNT(*) FROM space_members WHERE space_id = $1 AND role = 'owner'",
          [req.params.id]
        );
        if (parseInt(ownerCount[0].count, 10) <= 1) {
          return res.status(400).json({ error: 'Cannot remove the only owner. Delete the space instead.' });
        }
      }
    }

    await db.query(
      'DELETE FROM space_members WHERE space_id = $1 AND user_id = $2',
      [req.params.id, req.params.memberId]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/invites (public — no auth required for GET) ─────────────────────────

app.get('/api/invites/:token', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT si.expires_at, s.name AS space_name, u.display_name AS inviter_name
      FROM space_invitations si
      JOIN spaces s ON s.id = si.space_id
      JOIN users u ON u.id = si.inviter_id
      WHERE si.token = $1 AND si.expires_at > NOW() AND si.accepted_at IS NULL
    `, [req.params.token]);
    if (!rows.length) return res.status(404).json({ error: 'Invalid or expired invite' });
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/invites/:token/accept', auth, async (req, res) => {
  try {
    let spaceName;
    await db.transaction(async (client) => {
      const { rows: invitations } = await client.query(
        'SELECT invitee_email FROM space_invitations WHERE token = $1 AND expires_at > NOW() AND accepted_at IS NULL FOR UPDATE', [req.params.token]
      );
      if (!invitations.length) throw Object.assign(new Error('Invalid or expired invite'), { status: 404 });
      const addressedEmail = invitations[0].invitee_email?.trim().toLowerCase();
      if (addressedEmail && (req.user.email_verified !== true || typeof req.user.email !== 'string' || req.user.email.trim().toLowerCase() !== addressedEmail)) {
        throw Object.assign(new Error('Invite requires its addressed verified email'), { status: 403 });
      }
      // Atomically mark invite as accepted — only succeeds if not already used
      const { rows } = await client.query(`
        UPDATE space_invitations
        SET accepted_at = NOW(), accepted_by = $1
        WHERE token = $2 AND expires_at > NOW() AND accepted_at IS NULL
        RETURNING space_id
      `, [req.user.id, req.params.token]);
      if (!rows.length) throw Object.assign(new Error('Invalid or expired invite'), { status: 404 });

      const { space_id } = rows[0];
      await client.query(`
        INSERT INTO space_members (space_id, user_id, role)
        VALUES ($1, $2, 'member')
        ON CONFLICT (space_id, user_id) DO NOTHING
      `, [space_id, req.user.id]);

      const { rows: spaceRows } = await client.query('SELECT name FROM spaces WHERE id = $1', [space_id]);
      spaceName = spaceRows[0]?.name;
    });
    res.json({ ok: true, space_name: spaceName });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/locations ───────────────────────────────────────────────────────────
app.get('/api/locations', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT l.*,
             s.name AS space_name,
             s.address AS space_address,
             s.latitude AS space_latitude,
             s.longitude AS space_longitude,
             COALESCE(SUM(st.quantity), 0) AS item_count,
             MAX(m.created_at) AS last_activity
      FROM locations l
      JOIN spaces s ON s.id = l.space_id
      LEFT JOIN stock st ON st.location_id = l.id AND st.quantity > 0
      LEFT JOIN movements m ON m.to_location_id = l.id
      WHERE l.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1)
      GROUP BY l.id, s.name, s.address, s.latitude, s.longitude
      ORDER BY s.name, l.sort_order, l.name
    `, [req.user.id]);
    res.json(rows);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get('/api/locations/:id', async (req, res) => {
  try {
    const { rows } = await db.query(
      'SELECT l.*, s.name AS space_name, s.address AS space_address, s.latitude AS space_latitude, s.longitude AS space_longitude FROM locations l JOIN spaces s ON s.id = l.space_id WHERE l.id = $1 AND l.space_id IN (SELECT space_id FROM space_members WHERE user_id = $2)',
      [req.params.id, req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/locations', async (req, res) => {
  const { space_id, parent_id, name, sort_order } = req.body;
  if (!space_id || !name?.trim()) {
    return res.status(400).json({ error: 'space_id and name are required' });
  }
  try {
    // Verify user can access the space
    if (!await userCanAccessSpace(db, req.user.id, space_id)) {
      return res.status(400).json({ error: 'Invalid space_id' });
    }

    const atlassoId = await generateAtlassoId('location', db);
    const { rows } = await db.query(`
      INSERT INTO locations (user_id, atlasso_id, space_id, parent_id, name, sort_order)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `, [req.user.id, atlassoId, space_id, parent_id || null, name.trim(), sort_order || 0]);
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.put('/api/locations/:id', async (req, res) => {
  const { name, parent_id, sort_order } = req.body;
  // Only the authorized icon upload route may publish local media references.
  if (req.body.icon_url != null && req.body.icon_url !== '') return res.status(400).json({ error: 'Use the icon upload endpoint' });
  const icon_url = null;
  try {
    const { rows } = await db.query(`
      UPDATE locations
      SET name = COALESCE($1, name),
          parent_id = $2,
          sort_order = COALESCE($3, sort_order),
          icon_url = COALESCE($4, icon_url)
      WHERE id = $5 AND space_id IN (SELECT space_id FROM space_members WHERE user_id = $6)
      RETURNING *
    `, [name || null, parent_id || null, sort_order ?? null, icon_url || null, req.params.id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/locations/:id', async (req, res) => {
  try {
    const { rowCount } = await db.query(
      'DELETE FROM locations WHERE id = $1 AND space_id IN (SELECT space_id FROM space_members WHERE user_id = $2)',
      [req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Upload location icon
app.post('/api/locations/:id/icon', upload.single('photo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No photo' });
  let filePath, published = false;
  try {
    const { rows: permitted } = await db.query(
      'SELECT id FROM locations WHERE id = $1 AND space_id IN (SELECT space_id FROM space_members WHERE user_id = $2)',
      [req.params.id, req.user.id]
    );
    if (!permitted.length) return res.status(404).json({ error: 'Not found' });
    const dir = path.join(DATA_DIR, 'location-icons');
    fs.mkdirSync(dir, { recursive: true });
    // Publish to a unique URL; a denied/racing update cannot overwrite another icon.
    const filename = `${req.params.id}-${crypto.randomBytes(8).toString('hex')}.jpg`;
    filePath = path.join(dir, filename);

    // Apply purple tint overlay (same as Stash)
    await sharp(req.file.buffer)
      .resize(200, 200, { fit: 'cover' })
      .composite([{
        input: Buffer.from(
          `<svg width="200" height="200"><rect width="200" height="200" fill="rgba(168,85,247,0.35)"/></svg>`
        ),
        blend: 'over',
      }])
      .jpeg({ quality: 85 })
      .toFile(filePath);

    const iconUrl = `/location-icons/${filename}`;
    const { rowCount } = await db.query(
      'UPDATE locations SET icon_url = $1 WHERE id = $2 AND space_id IN (SELECT space_id FROM space_members WHERE user_id = $3)',
      [iconUrl, req.params.id, req.user.id]
    );
    if (rowCount !== 1) {
      fs.rmSync(filePath, { force: true });
      return res.status(404).json({ error: 'Not found' });
    }
    published = true;
    res.json({ icon_url: iconUrl });
  } catch (err) {
    if (filePath && !published) fs.rmSync(filePath, { force: true });
    res.status(err.status || 500).json({ error: err.message });
  }
});


// ─── /api/items ───────────────────────────────────────────────────────────────
app.get('/api/items', async (req, res) => {
  const { q, type, category, space_id } = req.query;
  try {
    if (space_id && !await userCanAccessSpace(db, req.user.id, space_id)) return res.status(403).json({ error: 'Space not accessible' });
    let sql = `
      SELECT i.*,
             (SELECT filename FROM item_photos WHERE item_id = i.id ORDER BY sort_order ASC LIMIT 1) AS hero_photo,
             COALESCE(SUM(s.quantity), 0) AS total_quantity
      FROM items i
      LEFT JOIN stock s ON s.item_id = i.id AND s.location_id IN (
        SELECT l.id FROM locations l JOIN space_members sm ON sm.space_id = l.space_id AND sm.user_id = $1
      )
      WHERE (
        i.user_id = $1
        OR EXISTS (
          SELECT 1 FROM stock st
          JOIN locations l ON l.id = st.location_id
          WHERE st.item_id = i.id AND st.quantity > 0
            AND l.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1)
        )
      )
    `;
    const params = [req.user.id];
    let p = 2;

    if (q) { sql += ` AND i.name ILIKE $${p}`; params.push(`%${q}%`); p++; }
    if (type) { sql += ` AND i.type = $${p}`; params.push(type); p++; }
    if (category) { sql += ` AND i.category = $${p}`; params.push(category); p++; }
    if (space_id) {
      sql += ` AND EXISTS (
        SELECT 1 FROM stock st JOIN locations l ON l.id = st.location_id
        WHERE st.item_id = i.id AND l.space_id = $${p}
      )`;
      params.push(space_id); p++;
    }

    sql += ' GROUP BY i.id ORDER BY i.updated_at DESC LIMIT 200';
    const { rows } = await db.query(sql, params);
    res.json(rows);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get('/api/items/:id', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT i.*,
              (SELECT json_agg(ip ORDER BY ip.sort_order) FROM item_photos ip WHERE ip.item_id = i.id) AS photos,
              COALESCE(
                (SELECT json_agg(json_build_object(
                  'location_id', s.location_id,
                  'location_name', l.name,
                  'space_name', sp.name,
                  'quantity', s.quantity
                ))
                FROM stock s
                JOIN locations l ON l.id = s.location_id
                JOIN spaces sp ON sp.id = l.space_id
                WHERE s.item_id = i.id AND s.quantity > 0
                  AND l.space_id IN (SELECT space_id FROM space_members WHERE user_id = $2)),
              '[]'::json) AS stock,
              CASE WHEN i.type = 'plant' THEN
                (SELECT row_to_json(pd) FROM plant_details pd WHERE pd.item_id = i.id)
              END AS plant_details,
              CASE WHEN i.type = 'plant' THEN
                (SELECT row_to_json(pi) FROM plant_info pi WHERE pi.item_id = i.id)
              END AS plant_info
       FROM items i
       WHERE i.id = $1 AND (
         i.user_id = $2
         OR EXISTS (
           SELECT 1 FROM stock st
           JOIN locations l ON l.id = st.location_id
           WHERE st.item_id = i.id AND st.quantity > 0
             AND l.space_id IN (SELECT space_id FROM space_members WHERE user_id = $2)
         )
       )`,
      [req.params.id, req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Lookup by Atlasso ID (public-ish — used by scan page)
app.get('/api/items/by-atlasso-id/:atlassoId', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT i.id, i.atlasso_id, i.name, i.type, i.image_url FROM items i WHERE i.atlasso_id = $1
       AND (i.user_id = $2 OR EXISTS (
         SELECT 1 FROM stock st JOIN locations l ON l.id = st.location_id
         JOIN space_members sm ON sm.space_id = l.space_id AND sm.user_id = $2
         WHERE st.item_id = i.id AND st.quantity > 0
       ))`,
      [req.params.atlassoId.toUpperCase(), req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Bounded process-local retry receipts, not durable across application restarts.
const itemCreateReceipts = new Map();
app.post('/api/items', async (req, res) => {
  const {
    type, name, description, barcode, brand, category,
    serial_number, purchase_price, estimated_value, condition,
    restock_threshold, default_quantity, location_id, quantity,
  } = req.body;

  if (!type || !name?.trim()) return res.status(400).json({ error: 'type and name are required' });

  let receiptKey;
  try {
    const qty = stockQuantity(quantity === undefined ? 1 : quantity);
    const defaultQty = stockQuantity(default_quantity === undefined ? 1 : default_quantity);
    if (qty === null || defaultQty === null) return res.status(400).json({ error: 'quantity must be a positive integer' });
    if (restock_threshold != null && stockQuantity(restock_threshold, 0) === null) return res.status(400).json({ error: 'restock_threshold must be a nonnegative integer' });
    if (location_id) {
      const { rows } = await db.query('SELECT space_id FROM locations WHERE id = $1', [location_id]);
      if (!rows.length || !await userCanAccessSpace(db, req.user.id, rows[0].space_id)) return res.status(403).json({ error: 'Location not accessible' });
    }
    const key = req.headers['idempotency-key'];
    if (key !== undefined) {
      if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) return res.status(400).json({ error: 'Invalid Idempotency-Key' });
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify(req.body, Object.keys(req.body).sort())).digest('hex');
      const now = Date.now();
      for (const [id, entry] of itemCreateReceipts) if (entry.item && now - entry.createdAt >= 86400000) itemCreateReceipts.delete(id);
      const scopedKey = `${req.user.id}:${key}`;
      const existing = itemCreateReceipts.get(scopedKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint || !existing.item) return res.status(409).json({ error: 'Creation request conflicts or is still in progress' });
        return res.status(201).json(existing.item);
      }
      if (itemCreateReceipts.size >= 1000) return res.status(503).json({ error: 'Creation retry capacity exhausted' });
      receiptKey = scopedKey;
      itemCreateReceipts.set(receiptKey, { fingerprint, createdAt: now });
    }
    const item = await db.transaction(async (client) => {
    let atlassoId = null;
    if (type === 'asset' || type === 'plant') {
      atlassoId = await generateAtlassoId(type, client);
    }

    const { rows } = await client.query(`
      INSERT INTO items (
        user_id, atlasso_id, type, name, description, barcode, brand, category,
        serial_number, purchase_price, estimated_value, condition,
        restock_threshold, default_quantity, created_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$1)
      RETURNING *
    `, [
      req.user.id, atlassoId, type, name.trim(), description || null,
      barcode || null, brand || null, category || null,
      serial_number || null, purchase_price || null, estimated_value || null,
      condition || null, restock_threshold ?? null, defaultQty,
    ]);

    const item = rows[0];

    // Auto check-in if location_id provided (verify location is accessible first)
    if (location_id) {
      await client.query(`
        INSERT INTO stock (user_id, item_id, location_id, quantity, last_action, last_action_by)
        VALUES ($1, $2, $3, $4, 'check-in', $1)
        ON CONFLICT (item_id, location_id) DO UPDATE SET
          quantity = stock.quantity + EXCLUDED.quantity,
          last_action = 'check-in',
          last_action_by = $1,
          last_action_at = NOW()
      `, [req.user.id, item.id, location_id, qty]);

      await client.query(`
        INSERT INTO movements (user_id, item_id, action, to_location_id, quantity)
        VALUES ($1, $2, 'check-in', $3, $4)
      `, [req.user.id, item.id, location_id, qty]);
    }
    return item;
    });
    if (receiptKey) itemCreateReceipts.get(receiptKey).item = item;
    res.status(201).json(item);
  } catch (err) {
    if (receiptKey) itemCreateReceipts.delete(receiptKey);
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.put('/api/items/:id', async (req, res) => {
  if (req.body.default_quantity !== undefined && stockQuantity(req.body.default_quantity) === null) return res.status(400).json({ error: 'default_quantity must be a positive integer' });
  if (req.body.restock_threshold != null && stockQuantity(req.body.restock_threshold, 0) === null) return res.status(400).json({ error: 'restock_threshold must be a nonnegative integer' });
  if (req.body.image_url != null && req.body.image_url !== '') {
    const value = req.body.image_url;
    if (typeof value !== 'string' || /[\s"'<>`\\]/.test(value) ||
        !(/^https:\/\/[^/]+(?:\/|$)/i.test(value) || /^\/photos\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.jpg$/.test(value))) {
      return res.status(400).json({ error: 'image_url must be HTTPS or a local photo URL' });
    }
  }
  const fields = [
    'name', 'description', 'barcode', 'brand', 'category', 'image_url',
    'serial_number', 'purchase_price', 'estimated_value', 'condition',
    'restock_threshold', 'default_quantity',
  ];
  const updates = [];
  const params = [];
  let p = 1;

  for (const f of fields) {
    if (req.body[f] !== undefined) {
      updates.push(`${f} = $${p}`);
      params.push(req.body[f]);
      p++;
    }
  }
  if (!updates.length) return res.status(400).json({ error: 'No fields to update' });

  updates.push(`updated_at = NOW()`);
  params.push(req.params.id, req.user.id);

  try {
    const { rows } = await db.query(
      `UPDATE items SET ${updates.join(', ')} WHERE id = $${p} AND user_id = $${p + 1} RETURNING *`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/items/:id', async (req, res) => {
  try {
    const { rowCount } = await db.query(
      'DELETE FROM items WHERE id = $1 AND user_id = $2',
      [req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/stock ───────────────────────────────────────────────────────────────
app.get('/api/stock', async (req, res) => {
  const { item_id, location_id } = req.query;
  try {
    let sql = `
      SELECT s.*, i.name AS item_name, i.atlasso_id, i.type AS item_type, i.image_url AS item_image_url, l.name AS location_name
      FROM stock s
      JOIN items i ON i.id = s.item_id
      JOIN locations l ON l.id = s.location_id
      WHERE s.quantity > 0
        AND s.location_id IN (
          SELECT l.id FROM locations l
          JOIN space_members sm ON sm.space_id = l.space_id AND sm.user_id = $1
        )
    `;
    const params = [req.user.id];
    let p = 2;
    if (item_id) { sql += ` AND s.item_id = $${p}`; params.push(item_id); p++; }
    if (location_id) { sql += ` AND s.location_id = $${p}`; params.push(location_id); p++; }
    sql += ' ORDER BY l.name, i.name';
    const { rows } = await db.query(sql, params);
    res.json(rows);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/stock/check-in', async (req, res) => {
  const { item_id, location_id, quantity, reason } = req.body;
  if (!item_id || !location_id) return res.status(400).json({ error: 'item_id and location_id required' });
  const qty = stockQuantity(quantity);
  if (qty === null) return res.status(400).json({ error: 'quantity must be a positive integer' });
  try {
    if (!await userCanAccessItem(db, req.user.id, item_id)) return res.status(403).json({ error: 'Item not accessible' });
    if (!await userCanAccessSpace(db, req.user.id,
      (await db.query('SELECT space_id FROM locations WHERE id = $1', [location_id])).rows[0]?.space_id
    )) return res.status(403).json({ error: 'Location not accessible' });

    await db.transaction(async (client) => {
      await client.query(`
        INSERT INTO stock (user_id, item_id, location_id, quantity, last_action, last_action_by)
        VALUES ($1, $2, $3, $4, 'check-in', $1)
        ON CONFLICT (item_id, location_id) DO UPDATE SET
          quantity = stock.quantity + EXCLUDED.quantity,
          last_action = 'check-in',
          last_action_by = $1,
          last_action_at = NOW()
      `, [req.user.id, item_id, location_id, qty]);

      await client.query(`
        INSERT INTO movements (user_id, item_id, action, to_location_id, quantity, reason)
        VALUES ($1, $2, 'check-in', $3, $4, $5)
      `, [req.user.id, item_id, location_id, qty, reason || null]);
    });

    const { rows } = await db.query(
      'SELECT quantity FROM stock WHERE item_id = $1 AND location_id = $2',
      [item_id, location_id]
    );
    res.json({ ok: true, quantity: rows[0]?.quantity ?? qty });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/stock/check-out', async (req, res) => {
  const { item_id, location_id, quantity, reason } = req.body;
  if (!item_id || !location_id) return res.status(400).json({ error: 'item_id and location_id required' });
  const qty = stockQuantity(quantity);
  if (qty === null) return res.status(400).json({ error: 'quantity must be a positive integer' });
  try {
    if (!await userCanAccessItem(db, req.user.id, item_id)) return res.status(403).json({ error: 'Item not accessible' });
    if (!await userCanAccessSpace(db, req.user.id,
      (await db.query('SELECT space_id FROM locations WHERE id = $1', [location_id])).rows[0]?.space_id
    )) return res.status(403).json({ error: 'Location not accessible' });

    await db.transaction(async (client) => {
      const { rows: stockRows } = await client.query(`
        UPDATE stock SET quantity = quantity - $1, last_action = 'check-out',
          last_action_by = $4, last_action_at = NOW()
        WHERE item_id = $2 AND location_id = $3 AND quantity >= $1
        RETURNING quantity
      `, [qty, item_id, location_id, req.user.id]);
      if (!stockRows.length) throw Object.assign(new Error('Insufficient stock'), { status: 409 });
      const newQty = stockRows[0].quantity;

      await client.query(`
        INSERT INTO movements (user_id, item_id, action, from_location_id, quantity, reason)
        VALUES ($1, $2, 'check-out', $3, $4, $5)
      `, [req.user.id, item_id, location_id, qty, reason || null]);

      // Auto shopping list if consumable below threshold
      const { rows: itemRows } = await client.query(
        'SELECT restock_threshold, name FROM items WHERE id = $1',
        [item_id]
      );
      const item = itemRows[0];
      if (item?.restock_threshold != null && newQty <= item.restock_threshold) {
        const { rows: existing } = await client.query(
          'SELECT id FROM shopping_list WHERE user_id = $1 AND item_id = $2 AND checked = false',
          [req.user.id, item_id]
        );
        if (!existing.length) {
          await client.query(`
            INSERT INTO shopping_list (user_id, item_id, name, auto_added, added_by)
            VALUES ($1, $2, $3, true, $1)
          `, [req.user.id, item_id, item.name]);
        }
      }
    });

    const { rows } = await db.query(
      'SELECT quantity FROM stock WHERE item_id = $1 AND location_id = $2',
      [item_id, location_id]
    );
    res.json({ ok: true, quantity: rows[0]?.quantity ?? 0 });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/stock/transfer', async (req, res) => {
  const { item_id, from_location_id, to_location_id, quantity } = req.body;
  if (!item_id || !from_location_id || !to_location_id) {
    return res.status(400).json({ error: 'item_id, from_location_id, to_location_id required' });
  }
  const qty = stockQuantity(quantity);
  if (qty === null) return res.status(400).json({ error: 'quantity must be a positive integer' });
  try {
    if (!await userCanAccessItem(db, req.user.id, item_id)) return res.status(403).json({ error: 'Item not accessible' });
    // Verify user has access to both locations
    const { rows: locRows } = await db.query(
      'SELECT id, space_id FROM locations WHERE id = ANY($1)',
      [[from_location_id, to_location_id]]
    );
    for (const loc of locRows) {
      if (!await userCanAccessSpace(db, req.user.id, loc.space_id)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
    }
    if (locRows.length < 2) return res.status(400).json({ error: 'Invalid location' });

    await db.transaction(async (client) => {
      // Deduct from source
      const { rowCount } = await client.query(`
        UPDATE stock SET quantity = quantity - $1, last_action = 'transfer', last_action_by = $4, last_action_at = NOW()
        WHERE item_id = $2 AND location_id = $3 AND quantity >= $1
      `, [qty, item_id, from_location_id, req.user.id]);
      if (rowCount !== 1) throw Object.assign(new Error('Insufficient stock'), { status: 409 });

      // Add to destination
      await client.query(`
        INSERT INTO stock (user_id, item_id, location_id, quantity, last_action, last_action_by)
        VALUES ($1, $2, $3, $4, 'transfer', $1)
        ON CONFLICT (item_id, location_id) DO UPDATE SET
          quantity = stock.quantity + EXCLUDED.quantity,
          last_action = 'transfer',
          last_action_by = $1,
          last_action_at = NOW()
      `, [req.user.id, item_id, to_location_id, qty]);

      await client.query(`
        INSERT INTO movements (user_id, item_id, action, from_location_id, to_location_id, quantity)
        VALUES ($1, $2, 'transfer', $3, $4, $5)
      `, [req.user.id, item_id, from_location_id, to_location_id, qty]);
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/stock/adjust', async (req, res) => {
  const { item_id, location_id, quantity, notes } = req.body;
  if (item_id == null || location_id == null || quantity == null) {
    return res.status(400).json({ error: 'item_id, location_id, quantity required' });
  }
  const qty = stockQuantity(quantity, 0);
  if (qty === null) return res.status(400).json({ error: 'quantity must be a nonnegative integer' });
  try {
    if (!await userCanAccessItem(db, req.user.id, item_id)) return res.status(403).json({ error: 'Item not accessible' });
    const { rows: locRows } = await db.query('SELECT space_id FROM locations WHERE id = $1', [location_id]);
    if (!locRows.length || !await userCanAccessSpace(db, req.user.id, locRows[0].space_id)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await db.transaction(async (client) => {
      await client.query(`
        INSERT INTO stock (user_id, item_id, location_id, quantity, last_action, last_action_by)
        VALUES ($1, $2, $3, $4, 'adjust', $1)
        ON CONFLICT (item_id, location_id) DO UPDATE SET
          quantity = $4,
          last_action = 'adjust',
          last_action_by = $1,
          last_action_at = NOW()
      `, [req.user.id, item_id, location_id, qty]);

      await client.query(`
        INSERT INTO movements (user_id, item_id, action, to_location_id, quantity, notes)
        VALUES ($1, $2, 'adjust', $3, $4, $5)
      `, [req.user.id, item_id, location_id, qty, notes || null]);
    });
    res.json({ ok: true, quantity: qty });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/movements ───────────────────────────────────────────────────────────
app.get('/api/movements', async (req, res) => {
  const { item_id, limit = 50, offset = 0 } = req.query;
  try {
    let sql = `
      SELECT m.id, m.user_id, m.item_id, m.action, m.quantity, m.reason, m.notes, m.created_at,
             fl.id AS from_location_id, tl.id AS to_location_id,
             i.name AS item_name, i.atlasso_id,
             fl.name AS from_location_name,
             tl.name AS to_location_name,
             u.display_name AS actor_name
      FROM movements m
      JOIN items i ON i.id = m.item_id
      LEFT JOIN locations fl ON fl.id = m.from_location_id AND fl.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1)
      LEFT JOIN locations tl ON tl.id = m.to_location_id AND tl.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1)
      LEFT JOIN users u ON u.id = m.user_id
      WHERE (
        m.user_id = $1
        OR EXISTS (
          SELECT 1 FROM locations l
          JOIN space_members sm ON sm.space_id = l.space_id AND sm.user_id = $1
          WHERE l.id = m.from_location_id OR l.id = m.to_location_id
        )
      )
    `;
    const params = [req.user.id];
    let p = 2;
    if (item_id) { sql += ` AND m.item_id = $${p}`; params.push(item_id); p++; }
    sql += ` ORDER BY m.created_at DESC LIMIT $${p} OFFSET $${p + 1}`;
    params.push(limit, offset);
    const { rows } = await db.query(sql, params);
    res.json(rows);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/shopping ────────────────────────────────────────────────────────────
app.get('/api/shopping', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT sl.*, i.id AS item_id, i.atlasso_id, i.barcode, i.image_url
      FROM shopping_list sl
      LEFT JOIN items i ON i.id = sl.item_id AND (i.user_id = $1 OR EXISTS (
        SELECT 1 FROM stock st JOIN locations l ON l.id = st.location_id
        JOIN space_members sm ON sm.space_id = l.space_id AND sm.user_id = $1
        WHERE st.item_id = i.id AND st.quantity > 0
      ))
      WHERE sl.user_id = $1
      ORDER BY sl.checked ASC, sl.created_at DESC
    `, [req.user.id]);
    res.json(rows);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/shopping', async (req, res) => {
  const { item_id, name, quantity_needed } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const qty = stockQuantity(quantity_needed === undefined ? 1 : quantity_needed);
  if (qty === null) return res.status(400).json({ error: 'quantity_needed must be a positive integer' });
  try {
    if (item_id && !await userCanAccessItem(db, req.user.id, item_id)) return res.status(403).json({ error: 'Item not accessible' });
    const { rows } = await db.query(`
      INSERT INTO shopping_list (user_id, item_id, name, quantity_needed, added_by)
      VALUES ($1, $2, $3, $4, $1)
      RETURNING *
    `, [req.user.id, item_id || null, name.trim(), qty]);
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.patch('/api/shopping/:id', async (req, res) => {
  const { checked } = req.body;
  try {
    const { rows } = await db.query(`
      UPDATE shopping_list
      SET checked = $1, checked_at = CASE WHEN $1 THEN NOW() ELSE NULL END
      WHERE id = $2 AND user_id = $3
      RETURNING *
    `, [checked, req.params.id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/shopping/:id', async (req, res) => {
  try {
    await db.query('DELETE FROM shopping_list WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/shopping/checked/all', async (req, res) => {
  try {
    await db.query('DELETE FROM shopping_list WHERE user_id = $1 AND checked = true', [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/barcode local context ───────────────────────────────────────────────
// Auth is applied by the /api middleware. Keep this before the legacy plugin
// endpoint; this path only reads Atlasso tables and cannot trigger external HTTP.
app.get('/api/barcode/:barcode/context', async (req, res) => {
  try {
    res.json(await lookupLocalBarcodeContext(req.params.barcode, { db, userId: req.user.id }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/barcode lookup ──────────────────────────────────────────────────────
// Returns { atlasso: { matched, item }, fields: [{key, value, source}], hasData }
// Atlasso is authoritative; external plugins fill blank fields only.
app.get('/api/barcode/:barcode', async (req, res) => {
  const { barcode } = req.params;
  try {
    const result = await runAllPlugins(barcode, { db, userId: req.user.id });
    // Preserve the established envelope while exposing provenance-aware fields.
    res.json({ ...result, resolution: { version: 1, fields: normalizeLookupResult(result) } });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/scan/ai-read ────────────────────────────────────────────────────────
// AI barcode reading via OpenAI Vision — called from scan page
// Process-local fixed-window admission: at most 5/user and 40/global per minute,
// 1 concurrent/user, 4 globally, and at most 1000 live user records.
const aiAdmission = { users: new Map(), started: Date.now(), count: 0, active: 0 };
function admitAi(userId) {
  const now = Date.now();
  if (now - aiAdmission.started >= 60000) { aiAdmission.started = now; aiAdmission.count = 0; }
  for (const [id, entry] of aiAdmission.users) if (!entry.active && now - entry.started >= 60000) aiAdmission.users.delete(id);
  let entry = aiAdmission.users.get(userId);
  if (!entry) {
    if (aiAdmission.users.size >= 1000) return null;
    entry = { started: now, count: 0, active: 0 };
    aiAdmission.users.set(userId, entry);
  }
  if (entry.count >= 5 || entry.active >= 1 || aiAdmission.count >= 40 || aiAdmission.active >= 4) return null;
  entry.count++; entry.active++; aiAdmission.count++; aiAdmission.active++;
  return () => { entry.active--; aiAdmission.active--; };
}
app.post('/api/scan/ai-read', async (req, res) => {
  if (!OPENAI_API_KEY) return res.status(503).json({ error: 'OpenAI not configured' });
  const { image } = req.body;
  if (typeof image !== 'string' || image.length > 8000000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(image)) return res.status(400).json({ error: 'Valid image data URL required' });
  const release = admitAi(req.user.id);
  if (!release) return res.status(429).json({ error: 'AI request budget exceeded; retry later' });
  try {
    const result = await requestOpenAIJson(JSON.stringify({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'Extract any barcode or QR code from this image. Return JSON: {"barcode":"...","format":"EAN_13|CODE_128|QR_CODE|..."} or {"barcode":null} if none found. Only return JSON.' },
        { type: 'image_url', image_url: { url: image, detail: 'low' } },
      ] }],
      max_tokens: 100,
      response_format: { type: 'json_object' },
    }), { apiKey: OPENAI_API_KEY, timeoutMs: 15000 });
    const content = result.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('Empty provider response');
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid provider response');
    res.json(parsed);
  } catch (err) {
    res.status(err.code === 'TIMEOUT' ? 504 : 502).json({ error: 'AI provider request failed' });
  } finally { release(); }
});

// ─── /api/enrich ─────────────────────────────────────────────────────────────
// Stage a photo for enrichment (pre-item-creation)
app.post('/api/enrich/stage-photo', upload.single('photo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No photo' });
  const stageId = crypto.randomBytes(8).toString('hex');
  try {
    const filename = `${stageId}.jpg`;
    const filePath = stagedPhotoPath(stageId);
    stagedPhotoOwners.set(stageId, { userId: req.user.id, createdAt: Date.now() });
    await sharp(req.file.buffer).rotate().resize(1200, 1200, { fit: 'inside' }).jpeg({ quality: 85 }).toFile(filePath);
    // A completed server upload can outlive an aborted client request.
    if (req.aborted || res.destroyed) {
      deleteStagedPhoto(stageId);
      return;
    }
    res.json({ stage_id: stageId, filename });
  } catch (err) {
    deleteStagedPhoto(stageId);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Remove an unused staged photo. Stage ownership is checked before touching disk.
app.delete('/api/enrich/staged/:stageId', (req, res) => {
  const stageId = req.params.stageId;
  if (!STAGE_ID_RE.test(stageId)) return res.status(400).json({ error: 'Invalid staged photo' });
  if (!ownsStagedPhoto(stageId, req.user.id)) return res.status(404).json({ error: 'Staged photo not found' });
  if (stagedPhotoOwners.get(stageId)?.busy) return res.status(409).json({ error: 'Staged photo is being attached' });
  try {
    deleteStagedPhoto(stageId);
    return res.json({ removed: true });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

// Enrich from barcode + optional staged photos → product data
app.post('/api/enrich/analyze', async (req, res) => {
  const { barcode, stage_ids = [] } = req.body;
  let release;
  try {
    // Stage reads are local and complete before the two external branches begin.
    const images = [];
    for (const id of Array.isArray(stage_ids) ? stage_ids.slice(0, 3) : []) {
      // Stage IDs are server-generated hex values; reject path-like user input.
      if (!STAGE_ID_RE.test(id)) continue;
      if (!ownsStagedPhoto(id, req.user.id)) continue;
      const filePath = stagedPhotoPath(id);
      if (fs.existsSync(filePath)) {
        const b64 = fs.readFileSync(filePath).toString('base64');
        images.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}`, detail: 'high' } });
      }
    }

    if (images.length && !OPENAI_API_KEY) return res.status(503).json({ error: 'OpenAI not configured' });
    if (images.length) {
      release = admitAi(req.user.id);
      if (!release) return res.status(429).json({ error: 'AI request budget exceeded; retry later' });
    }

    const resolution = await resolveItem({
      barcode,
      images,
      // resolveItem starts these adapters before awaiting either one.
      lookup: barcode ? async ({ barcode: code, signal }) => smartLookup(code, { signal }) : undefined,
      classify: images.length ? async ({ images: stagedImages, signal }) => {
        const prompt = `Analyze ${stagedImages.length > 1 ? 'these product photos' : 'this product photo'} and extract:
- Product name
- Brand
- Category (e.g. "Electronics", "Food & Drink", "Tools", "Clothing")
- Condition (new/like-new/good/fair/poor) if visible
- Description (1-2 sentences)
- Any visible serial number or model number
Return JSON: {"name":"...","brand":"...","category":"...","condition":"...","description":"...","serial_number":"..."}`;
        const response = await requestOpenAIJson(JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, ...stagedImages] }],
          max_tokens: 300,
          response_format: { type: 'json_object' },
        }), { apiKey: OPENAI_API_KEY, signal });
        const content = response.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) return null;
        try { return JSON.parse(content); }
        catch { return { malformed: true }; }
      } : undefined,
    });

    // Legacy keys remain intact; resolution is additive and provenance-aware.
    const productData = resolution.branches.lookup.value || null;
    const aiEnrichment = resolution.branches.classifier.status === 'ok'
      ? resolution.branches.classifier.value
      : null;
    res.json({ product: productData, ai_enrichment: aiEnrichment, resolution });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  } finally { if (release) release(); }
});

// Attach staged photos to an existing item (called after item creation on enrich page)
app.post('/api/items/:id/attach-staged', async (req, res) => {
  const { stage_ids = [] } = req.body;
  if (!Array.isArray(stage_ids) || stage_ids.length > 3 || new Set(stage_ids).size !== stage_ids.length) return res.status(400).json({ error: 'Provide up to three distinct stage IDs', attached: 0, attached_ids: [], rejected_ids: [] });
  if (!stage_ids.length) return res.json({ attached: 0, attached_ids: [], accepted_ids: [], rejected_ids: [], photos: [] });
  const copied = [], claimed = [];
  let committed = false;
  try {
    const { rows: items } = await db.query('SELECT id FROM items WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (!items.length) return res.status(404).json({ error: 'Item not found' });
    const rejected = stage_ids.filter(id => {
      const entry = stagedPhotoOwners.get(id);
      return !STAGE_ID_RE.test(id) || !entry || entry.userId !== req.user.id || entry.busy ||
        Date.now() - entry.createdAt >= STAGING_TTL_MS || (entry.itemId && entry.itemId !== req.params.id) ||
        (!entry.photo && !fs.existsSync(stagedPhotoPath(id)));
    });
    if (rejected.length) return res.status(409).json({ error: 'Staged photos unavailable, expired or bound to another item', attached: 0, attached_ids: [], accepted_ids: [], rejected_ids: rejected });
    for (const id of stage_ids) {
      const entry = stagedPhotoOwners.get(id);
      entry.itemId = req.params.id; entry.busy = true; claimed.push(entry);
    }
    const dir = ensurePhotoDir(req.user.id, req.params.id);
    const saved = await db.transaction(async client => {
      // Serialize sort assignment and publication with other item-photo writers.
      await client.query('SELECT id FROM items WHERE id = $1 AND user_id = $2 FOR UPDATE', [req.params.id, req.user.id]);
      const photos = [];
      for (const id of stage_ids) {
        const entry = stagedPhotoOwners.get(id);
        if (entry.photo) { photos.push(entry.photo); continue; }
        const filename = `${crypto.randomBytes(8).toString('hex')}.jpg`;
        const dest = path.join(dir, filename);
        copied.push(dest);
        fs.copyFileSync(stagedPhotoPath(id), dest);
        const { rows: order } = await client.query('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM item_photos WHERE item_id = $1', [req.params.id]);
        const { rows } = await client.query('INSERT INTO item_photos (user_id, item_id, filename, sort_order) VALUES ($1, $2, $3, $4) RETURNING *', [req.user.id, req.params.id, `/photos/${req.user.id}/${req.params.id}/${filename}`, order[0].next_order]);
        photos.push(rows[0]);
      }
      return photos;
    });
    committed = true;
    stage_ids.forEach((id, index) => { stagedPhotoOwners.get(id).photo = saved[index]; });
    // Retain ownership+item-bound receipts until expiry for response-loss retries.
    for (const id of stage_ids) fs.rmSync(stagedPhotoPath(id), { force: true });
    res.json({ attached: saved.length, photos: saved, attached_ids: stage_ids, accepted_ids: stage_ids, rejected_ids: [] });
  } catch (err) {
    if (!committed) for (const dest of copied) fs.rmSync(dest, { force: true });
    res.status(err.status || 500).json({ error: err.message, attached: 0, attached_ids: [], accepted_ids: [], rejected_ids: stage_ids });
  } finally { for (const entry of claimed) entry.busy = false; }
});

// ─── /api/photos ─────────────────────────────────────────────────────────────
app.post('/api/items/:id/photos', upload.array('photos', 10), async (req, res) => {
  if (!req.files?.length) return res.status(400).json({ error: 'No photos' });
  const written = [];
  let committed = false;
  try {
    // Verify item ownership
    const { rows: items } = await db.query(
      'SELECT id FROM items WHERE id = $1 AND user_id = $2',
      [req.params.id, req.user.id]
    );
    if (!items.length) return res.status(404).json({ error: 'Item not found' });

    const dir = ensurePhotoDir(req.user.id, req.params.id);
    const saved = await db.transaction(async client => {
    await client.query('SELECT id FROM items WHERE id = $1 AND user_id = $2 FOR UPDATE', [req.params.id, req.user.id]);
    const saved = [];

    for (const file of req.files) {
      const filename = `${crypto.randomBytes(8).toString('hex')}.jpg`;
      const filePath = path.join(dir, filename);
      written.push(filePath);
      await sharp(file.buffer).rotate().resize(1200, 1200, { fit: 'inside' }).jpeg({ quality: 85 }).toFile(filePath);

      const { rows: countRows } = await client.query(
        'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM item_photos WHERE item_id = $1',
        [req.params.id]
      );
      const sortOrder = countRows[0].next_order;

      const { rows } = await client.query(`
        INSERT INTO item_photos (user_id, item_id, filename, sort_order)
        VALUES ($1, $2, $3, $4)
        RETURNING *
      `, [req.user.id, req.params.id, `/photos/${req.user.id}/${req.params.id}/${filename}`, sortOrder]);
      saved.push(rows[0]);
    }

    // Set image_url on item if not already set
    await client.query(`
      UPDATE items SET image_url = $1, updated_at = NOW()
      WHERE id = $2 AND user_id = $3 AND image_url IS NULL
    `, [saved[0].filename, req.params.id, req.user.id]);
    return saved;
    });
    committed = true;
    res.status(201).json(saved);
  } catch (err) {
    if (!committed) for (const file of written) fs.rmSync(file, { force: true });
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/items/:itemId/photos/:photoId', async (req, res) => {
  let original, tombstone, committed = false;
  try {
    await db.transaction(async client => {
      const { rows } = await client.query(
        'SELECT filename FROM item_photos WHERE id = $1 AND user_id = $2 AND item_id = $3 FOR UPDATE',
        [req.params.photoId, req.user.id, req.params.itemId]
      );
      if (!rows.length) throw Object.assign(new Error('Not found'), { status: 404 });
      const prefix = `/photos/${req.user.id}/${req.params.itemId}/`;
      const filename = rows[0].filename;
      if (!filename.startsWith(prefix) || !/^[a-zA-Z0-9_-]+\.jpg$/.test(filename.slice(prefix.length))) throw new Error('Invalid photo reference');
      original = path.join(PHOTOS_DIR, req.user.id, req.params.itemId, filename.slice(prefix.length));
      tombstone = `${original}.deleted-${crypto.randomBytes(8).toString('hex')}`;
      if (fs.existsSync(original)) fs.renameSync(original, tombstone);
      await client.query('UPDATE items SET image_url = NULL, updated_at = NOW() WHERE id = $1 AND image_url = $2', [req.params.itemId, filename]);
      await client.query('DELETE FROM item_photos WHERE id = $1 AND user_id = $2 AND item_id = $3', [req.params.photoId, req.user.id, req.params.itemId]);
    });
    committed = true;
    // A cleanup failure leaves only an unservable tombstone, never a public image.
    if (tombstone) fs.rmSync(tombstone, { force: true });
    res.json({ ok: true });
  } catch (err) {
    if (!committed && tombstone && fs.existsSync(tombstone)) fs.renameSync(tombstone, original);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/labels ─────────────────────────────────────────────────────────────
// Generate Code128 barcode label image (PNG) — no auth required
app.get('/api/labels/:atlassoId', async (req, res) => {
  try {
    const { atlassoId } = req.params;
    const { text, size = 'small' } = req.query;

    const W = size === 'large' ? 384 : 240;
    const H = size === 'large' ? 96  : 64;

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, W, H);

    JsBarcode(canvas, atlassoId, {
      format: 'CODE128',
      width: size === 'large' ? 2 : 1.5,
      height: size === 'large' ? 60 : 40,
      displayValue: true,
      font: 'monospace',
      fontSize: size === 'large' ? 12 : 9,
      textMargin: 2,
      margin: 8,
    });

    if (text) {
      ctx.font = `bold ${size === 'large' ? 10 : 8}px sans-serif`;
      ctx.fillStyle = '#000000';
      ctx.textAlign = 'center';
      ctx.fillText(text.slice(0, 30), W / 2, H - 4);
    }

    res.setHeader('Content-Type', 'image/png');
    canvas.createPNGStream().pipe(res);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/niimbridge proxy ────────────────────────────────────────────────────
app.get('/api/niimbridge/status', async (_req, res) => {
  try {
    const result = await new Promise((resolve) => {
      const r = require('http').get('http://localhost:9100/status', { timeout: 1500 }, (resp) => {
        let body = '';
        resp.on('data', c => body += c);
        resp.on('end', () => { try { resolve({ ok: true, data: JSON.parse(body) }); } catch { resolve({ ok: false }); } });
      });
      r.on('error', () => resolve({ ok: false }));
      r.on('timeout', () => { r.destroy(); resolve({ ok: false }); });
    });
    res.json(result);
  } catch {
    res.json({ ok: false });
  }
});

app.post('/api/niimbridge/print', express.json(), async (req, res) => {
  // Forward print job to local NiimBridge
  const payload = JSON.stringify(req.body);
  try {
    const result = await new Promise((resolve, reject) => {
      const opts = {
        hostname: 'localhost',
        port: 9100,
        path: '/print',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      };
      const r = require('http').request(opts, (resp) => {
        let body = '';
        resp.on('data', c => body += c);
        resp.on('end', () => resolve(body));
      });
      r.on('error', reject);
      r.write(payload);
      r.end();
    });
    res.json(JSON.parse(result));
  } catch (err) {
    res.status(503).json({ error: 'NiimBridge not available', detail: err.message });
  }
});

// ─── /api/dashboard ───────────────────────────────────────────────────────────
app.get('/api/dashboard', async (req, res) => {
  try {
    const uid = req.user.id;
    const [items, locations, restock, pending, activity] = await Promise.all([
      db.query(`
        SELECT COUNT(DISTINCT i.id) FROM items i
        WHERE i.user_id = $1
           OR EXISTS (SELECT 1 FROM stock st JOIN locations l ON l.id = st.location_id
                      WHERE st.item_id = i.id AND st.quantity > 0 AND l.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1))
      `, [uid]),
      db.query('SELECT COUNT(*) FROM locations l WHERE l.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1)', [uid]),
      db.query(`
        SELECT COUNT(DISTINCT i.id) FROM items i
        JOIN stock s ON s.item_id = i.id
        JOIN locations sl ON sl.id = s.location_id
        WHERE i.restock_threshold IS NOT NULL AND s.quantity <= i.restock_threshold
          AND sl.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1)
          AND (i.user_id = $1 OR EXISTS (
            SELECT 1 FROM stock st JOIN locations l ON l.id = st.location_id
            JOIN space_members sm ON sm.space_id = l.space_id AND sm.user_id = $1
            WHERE st.item_id = i.id AND st.quantity > 0
          ))
      `, [uid]),
      db.query('SELECT COUNT(*) FROM pending_scans WHERE user_id = $1 AND resolved = false', [uid]),
      db.query(`
        SELECT m.id, m.user_id, m.item_id, m.action, m.quantity, m.reason, m.notes, m.created_at,
               fl.id AS from_location_id, tl.id AS to_location_id,
               i.name AS item_name, i.atlasso_id,
               fl.name AS from_location_name, tl.name AS to_location_name
        FROM movements m
        JOIN items i ON i.id = m.item_id
        LEFT JOIN locations fl ON fl.id = m.from_location_id AND fl.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1)
        LEFT JOIN locations tl ON tl.id = m.to_location_id AND tl.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1)
        WHERE m.user_id = $1
           OR EXISTS (
             SELECT 1 FROM locations l
             JOIN space_members sm ON sm.space_id = l.space_id AND sm.user_id = $1
             WHERE l.id = m.from_location_id OR l.id = m.to_location_id
           )
        ORDER BY m.created_at DESC LIMIT 10
      `, [uid]),
    ]);

    res.json({
      stats: {
        items: parseInt(items.rows[0].count, 10),
        locations: parseInt(locations.rows[0].count, 10),
        restock: parseInt(restock.rows[0].count, 10),
        pending: parseInt(pending.rows[0].count, 10),
      },
      recent_activity: activity.rows,
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/pending ─────────────────────────────────────────────────────────────
app.post('/api/pending', async (req, res) => {
  const { barcode, barcode_format, location_id } = req.body;
  if (!barcode) return res.status(400).json({ error: 'barcode is required' });
  try {
    if (location_id) {
      const { rows } = await db.query('SELECT id FROM locations WHERE id = $1 AND space_id IN (SELECT space_id FROM space_members WHERE user_id = $2)', [location_id, req.user.id]);
      if (!rows.length) return res.status(403).json({ error: 'Location not accessible' });
    }
    const { rows } = await db.query(`
      INSERT INTO pending_scans (user_id, barcode, barcode_format, location_id)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT DO NOTHING
      RETURNING *
    `, [req.user.id, barcode.trim(), barcode_format || null, location_id || null]);
    res.status(201).json(rows[0] || { ok: true });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

app.get('/api/pending', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT ps.*, l.id AS location_id, l.name AS location_name
      FROM pending_scans ps
      LEFT JOIN locations l ON l.id = ps.location_id AND l.space_id IN (SELECT space_id FROM space_members WHERE user_id = $1)
      WHERE ps.user_id = $1 AND ps.resolved = false
      ORDER BY ps.created_at DESC
    `, [req.user.id]);
    res.json(rows);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.patch('/api/pending/:id', async (req, res) => {
  const { resolved, resolved_item_id } = req.body;
  try {
    if (resolved_item_id && !await userCanAccessItem(db, req.user.id, resolved_item_id)) return res.status(403).json({ error: 'Item not accessible' });
    const { rows } = await db.query(`
      UPDATE pending_scans SET resolved = $1, resolved_item_id = $2
      WHERE id = $3 AND user_id = $4
      RETURNING *
    `, [resolved, resolved_item_id || null, req.params.id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── /api/preferences ─────────────────────────────────────────────────────────
app.post('/api/preferences', async (req, res) => {
  const { item_id, location_id, last_action } = req.body;
  if (!item_id || !location_id || !last_action) {
    return res.status(400).json({ error: 'item_id, location_id, last_action required' });
  }
  try {
    await db.query(`
      INSERT INTO user_preferences (user_id, item_id, location_id, last_action)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (user_id, item_id, location_id) DO UPDATE SET
        last_action = EXCLUDED.last_action,
        updated_at = NOW()
    `, [req.user.id, item_id, location_id, last_action]);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get('/api/preferences/:itemId/:locationId', async (req, res) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM user_preferences WHERE user_id = $1 AND item_id = $2 AND location_id = $3',
      [req.user.id, req.params.itemId, req.params.locationId]
    );
    res.json(rows[0] || null);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── Plant module ─────────────────────────────────────────────────────────────

// GET /api/items/:id/plant-info
app.get('/api/items/:id/plant-info', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT pi.* FROM plant_info pi
       JOIN items i ON i.id = pi.item_id
       WHERE pi.item_id = $1 AND i.user_id = $2 AND i.type = 'plant'`,
      [req.params.id, req.user.id]
    );
    res.json(rows[0] || null);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// PUT /api/items/:id/plant-info  (upsert)
app.put('/api/items/:id/plant-info', async (req, res) => {
  try {
    const { rows: itemRows } = await db.query(
      `SELECT id FROM items WHERE id = $1 AND user_id = $2 AND type = 'plant'`,
      [req.params.id, req.user.id]
    );
    if (!itemRows.length) return res.status(404).json({ error: 'Plant item not found' });

    const { climate_requirements, seasonal_behaviour, scent, colour, visual_characteristics, care_notes } = req.body;
    const { rows } = await db.query(
      `INSERT INTO plant_info (user_id, item_id, climate_requirements, seasonal_behaviour, scent, colour, visual_characteristics, care_notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (item_id) DO UPDATE SET
         climate_requirements   = EXCLUDED.climate_requirements,
         seasonal_behaviour     = EXCLUDED.seasonal_behaviour,
         scent                  = EXCLUDED.scent,
         colour                 = EXCLUDED.colour,
         visual_characteristics = EXCLUDED.visual_characteristics,
         care_notes             = EXCLUDED.care_notes,
         updated_at             = NOW()
       RETURNING *`,
      [req.user.id, req.params.id, climate_requirements || null, seasonal_behaviour || null,
       scent || null, colour || null, visual_characteristics || null, care_notes || null]
    );
    res.json(rows[0]);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// GET /api/items/:id/plant-dates
app.get('/api/items/:id/plant-dates', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT pd.* FROM plant_dates pd
       JOIN items i ON i.id = pd.item_id
       WHERE pd.item_id = $1 AND i.user_id = $2
       ORDER BY pd.date DESC`,
      [req.params.id, req.user.id]
    );
    res.json(rows);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// POST /api/items/:id/plant-dates
app.post('/api/items/:id/plant-dates', async (req, res) => {
  try {
    const { rows: itemRows } = await db.query(
      `SELECT id FROM items WHERE id = $1 AND user_id = $2 AND type = 'plant'`,
      [req.params.id, req.user.id]
    );
    if (!itemRows.length) return res.status(404).json({ error: 'Plant item not found' });

    const { date_type, date, notes } = req.body;
    if (!date_type || !date) return res.status(400).json({ error: 'date_type and date are required' });

    const { rows } = await db.query(
      `INSERT INTO plant_dates (user_id, item_id, date_type, date, notes)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [req.user.id, req.params.id, date_type.trim(), date, notes || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// DELETE /api/items/:id/plant-dates/:dateId
app.delete('/api/items/:id/plant-dates/:dateId', async (req, res) => {
  try {
    const { rowCount } = await db.query(
      `DELETE FROM plant_dates WHERE id = $1 AND item_id = $2 AND user_id = $3`,
      [req.params.dateId, req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// GET /api/items/:id/plant-details
app.get('/api/items/:id/plant-details', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT pd.* FROM plant_details pd
       JOIN items i ON i.id = pd.item_id
       WHERE pd.item_id = $1 AND i.user_id = $2`,
      [req.params.id, req.user.id]
    );
    res.json(rows[0] || null);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// PUT /api/items/:id/plant-details  (upsert)
app.put('/api/items/:id/plant-details', async (req, res) => {
  try {
    const { rows: itemRows } = await db.query(
      `SELECT id FROM items WHERE id = $1 AND user_id = $2 AND type = 'plant'`,
      [req.params.id, req.user.id]
    );
    if (!itemRows.length) return res.status(404).json({ error: 'Plant item not found' });

    const { species, genus, origin, environment, growing_medium, plant_type, generation_number, acquired_date } = req.body;
    const { rows } = await db.query(
      `INSERT INTO plant_details (user_id, item_id, species, genus, origin, environment, growing_medium, plant_type, generation_number, acquired_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (item_id) DO UPDATE SET
         species           = EXCLUDED.species,
         genus             = EXCLUDED.genus,
         origin            = EXCLUDED.origin,
         environment       = EXCLUDED.environment,
         growing_medium    = EXCLUDED.growing_medium,
         plant_type        = EXCLUDED.plant_type,
         generation_number = EXCLUDED.generation_number,
         acquired_date     = EXCLUDED.acquired_date,
         updated_at        = NOW()
       RETURNING *`,
      [req.user.id, req.params.id, species || null, genus || null, origin || null,
       environment || null, growing_medium || null, plant_type || null,
       generation_number != null ? parseInt(generation_number, 10) : 0,
       acquired_date || null]
    );
    res.json(rows[0]);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// GET /api/items/:id/feedings
app.get('/api/items/:id/feedings', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT fl.id, fl.user_id, fl.item_id, nt.id AS nutrient_type_id,
              fl.fed_date, fl.quantity, fl.notes, fl.photo_filename, fl.created_at,
              nt.name AS nutrient_name, nt.category AS nutrient_category
       FROM feeding_log fl
       JOIN items i ON i.id = fl.item_id
       LEFT JOIN nutrient_types nt ON nt.id = fl.nutrient_type_id AND nt.user_id = $2
       WHERE fl.item_id = $1 AND i.user_id = $2
       ORDER BY fl.fed_date DESC, fl.created_at DESC`,
      [req.params.id, req.user.id]
    );
    res.json(rows);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// POST /api/items/:id/feedings
app.post('/api/items/:id/feedings', async (req, res) => {
  try {
    const { rows: itemRows } = await db.query(
      `SELECT id FROM items WHERE id = $1 AND user_id = $2 AND type = 'plant'`,
      [req.params.id, req.user.id]
    );
    if (!itemRows.length) return res.status(404).json({ error: 'Plant item not found' });

    const { nutrient_type_id, fed_date, quantity, notes } = req.body;
    if (!fed_date) return res.status(400).json({ error: 'fed_date is required' });
    if (nutrient_type_id) {
      const { rows } = await db.query('SELECT id FROM nutrient_types WHERE id = $1 AND user_id = $2', [nutrient_type_id, req.user.id]);
      if (!rows.length) return res.status(403).json({ error: 'Nutrient not accessible' });
    }

    const { rows } = await db.query(
      `INSERT INTO feeding_log (user_id, item_id, nutrient_type_id, fed_date, quantity, notes)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [req.user.id, req.params.id, nutrient_type_id || null, fed_date,
       quantity || null, notes || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// PUT /api/feedings/:id
app.put('/api/feedings/:id', async (req, res) => {
  try {
    const { fed_date, quantity, notes } = req.body;
    const { rows, rowCount } = await db.query(
      `UPDATE feeding_log SET fed_date = COALESCE($1, fed_date), quantity = $2, notes = $3
       WHERE id = $4 AND user_id = $5 RETURNING *`,
      [fed_date || null, quantity || null, notes || null, req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// DELETE /api/feedings/:id
app.delete('/api/feedings/:id', async (req, res) => {
  try {
    const { rowCount } = await db.query(
      `DELETE FROM feeding_log WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// GET /api/nutrients
app.get('/api/nutrients', async (req, res) => {
  try {
    const { category } = req.query;
    const { rows } = await db.query(
      `SELECT nt.id, nt.user_id, nt.name, nt.category, nt.description, nt.created_at,
              i.id AS item_id, i.name AS item_name FROM nutrient_types nt
       LEFT JOIN items i ON i.id = nt.item_id AND ${itemEntitlementSql('i', '$1')}
       WHERE nt.user_id = $1 ${category ? 'AND nt.category = $2' : ''}
       ORDER BY nt.name`,
      category ? [req.user.id, category] : [req.user.id]
    );
    res.json(rows);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// POST /api/nutrients
app.post('/api/nutrients', async (req, res) => {
  try {
    const { name, category, description, item_id } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Name is required' });
    if (item_id && !await userCanAccessItem(db, req.user.id, item_id)) return res.status(403).json({ error: 'Item not accessible' });
    const { rows } = await db.query(
      `INSERT INTO nutrient_types (user_id, name, category, description, item_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [req.user.id, name.trim(), category || null, description || null, item_id || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// PUT /api/nutrients/:id
app.put('/api/nutrients/:id', async (req, res) => {
  try {
    const { name, category, description, item_id } = req.body;
    if (item_id && !await userCanAccessItem(db, req.user.id, item_id)) return res.status(403).json({ error: 'Item not accessible' });
    const { rows, rowCount } = await db.query(
      `UPDATE nutrient_types SET
         name        = COALESCE($1, name),
         category    = $2,
         description = $3,
         item_id     = $4
       WHERE id = $5 AND user_id = $6 RETURNING *`,
      [name?.trim() || null, category || null, description || null, item_id || null,
       req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// DELETE /api/nutrients/:id
app.delete('/api/nutrients/:id', async (req, res) => {
  try {
    const { rowCount } = await db.query(
      `DELETE FROM nutrient_types WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// GET /api/items/:id/parents
app.get('/api/items/:id/parents', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT pp.id, pp.user_id, pp.item_id, pp.parent_role, pp.parent_name, pp.parent_species, pp.created_at,
              i.id AS parent_item_id, i.name AS parent_item_name, i.atlasso_id AS parent_atlasso_id
       FROM plant_parents pp
       JOIN items it ON it.id = pp.item_id
       LEFT JOIN items i ON i.id = pp.parent_item_id AND ${itemEntitlementSql('i', '$2')}
       WHERE pp.item_id = $1 AND it.user_id = $2
       ORDER BY pp.created_at`,
      [req.params.id, req.user.id]
    );
    res.json(rows);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// POST /api/items/:id/parents
app.post('/api/items/:id/parents', async (req, res) => {
  try {
    const { rows: itemRows } = await db.query(
      `SELECT id FROM items WHERE id = $1 AND user_id = $2 AND type = 'plant'`,
      [req.params.id, req.user.id]
    );
    if (!itemRows.length) return res.status(404).json({ error: 'Plant item not found' });

    const { parent_role, parent_item_id, parent_name, parent_species } = req.body;
    if (!parent_role) return res.status(400).json({ error: 'parent_role is required' });
    if (parent_item_id && !await userCanAccessItem(db, req.user.id, parent_item_id)) return res.status(403).json({ error: 'Parent item not accessible' });

    const { rows } = await db.query(
      `INSERT INTO plant_parents (user_id, item_id, parent_role, parent_item_id, parent_name, parent_species)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [req.user.id, req.params.id, parent_role, parent_item_id || null,
       parent_name || null, parent_species || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// DELETE /api/items/:id/parents/:parentId
app.delete('/api/items/:id/parents/:parentId', async (req, res) => {
  try {
    const { rowCount } = await db.query(
      `DELETE FROM plant_parents WHERE id = $1 AND item_id = $2 AND user_id = $3`,
      [req.params.parentId, req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// GET /api/items/:id/pollination  (events where this plant was involved)
app.get('/api/items/:id/pollination', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT pe.id, pe.user_id, pe.open_pollination, pe.pollen_source_description,
              pe.pollination_date, pe.notes, pe.created_at,
              p.id AS pollinator_item_id, r.id AS receiver_item_id, o.id AS offspring_item_id,
              p.name  AS pollinator_name,  p.atlasso_id  AS pollinator_atlasso_id,
              r.name  AS receiver_name,    r.atlasso_id  AS receiver_atlasso_id,
              o.name  AS offspring_name,   o.atlasso_id  AS offspring_atlasso_id
       FROM pollination_events pe
       LEFT JOIN items p ON p.id = pe.pollinator_item_id AND ${itemEntitlementSql('p', '$1')}
       LEFT JOIN items r ON r.id = pe.receiver_item_id AND ${itemEntitlementSql('r', '$1')}
       LEFT JOIN items o ON o.id = pe.offspring_item_id AND ${itemEntitlementSql('o', '$1')}
       WHERE pe.user_id = $1
         AND (p.id = $2 OR r.id = $2 OR o.id = $2)
       ORDER BY pe.pollination_date DESC NULLS LAST, pe.created_at DESC`,
      [req.user.id, req.params.id]
    );
    res.json(rows);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// POST /api/items/:id/pollination
app.post('/api/items/:id/pollination', async (req, res) => {
  try {
    const { rows: itemRows } = await db.query(
      `SELECT id FROM items WHERE id = $1 AND user_id = $2 AND type = 'plant'`,
      [req.params.id, req.user.id]
    );
    if (!itemRows.length) return res.status(404).json({ error: 'Plant item not found' });

    const { pollinator_item_id, receiver_item_id, offspring_item_id, open_pollination,
            pollen_source_description, pollination_date, notes } = req.body;
    for (const itemId of [pollinator_item_id, receiver_item_id, offspring_item_id]) {
      if (itemId && !await userCanAccessItem(db, req.user.id, itemId)) return res.status(403).json({ error: 'Participant item not accessible' });
    }

    const { rows } = await db.query(
      `INSERT INTO pollination_events
         (user_id, pollinator_item_id, receiver_item_id, offspring_item_id,
          open_pollination, pollen_source_description, pollination_date, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.user.id, pollinator_item_id || null, receiver_item_id || null,
       offspring_item_id || null, !!open_pollination,
       pollen_source_description || null, pollination_date || null, notes || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// ─── Catch-all: serve index.html for SPA-like navigation ─────────────────────
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/auth/')) return next();
  if (path.extname(req.path)) return res.status(404).end();
  const indexPath = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(indexPath)) {
    return auth(req, res, () => {
      res.type('html');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(renderPageHtml(fs.readFileSync(indexPath, 'utf8'), getIngressContext(req).basePath));
    });
  } else {
    next();
  }
});

// ─── /auth/setup — WorkOS configuration status page ──────────────────────────
app.get('/auth/setup', (req, res) => {
  if (runtime.config.haEnabled || getIngressContext(req).isIngress) return res.status(404).end();
  const clientId     = process.env.WORKOS_CLIENT_ID  || '(not set)';
  const redirectUri  = process.env.WORKOS_REDIRECT_URI || `http://localhost:${PORT}/auth/callback`;
  const hasApiKey    = !!process.env.WORKOS_API_KEY;
  const dbUrl        = process.env.DATABASE_URL ? process.env.DATABASE_URL.replace(/:([^:@]+)@/, ':***@') : '(not set)';
  const dashboardUrl = 'https://dashboard.workos.com';

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Atlasso — Setup Status</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0a0a0f; color: #e2e8f0; padding: 32px 16px; max-width: 640px; margin: 0 auto; }
    h1 { color: #a855f7; font-size: 1.5rem; }
    h2 { font-size: 1rem; color: #94a3b8; margin-top: 28px; }
    .card { background: #141420; border: 1px solid #2a2a3e; border-radius: 10px; padding: 16px 20px; margin: 12px 0; }
    .ok   { color: #34d399; } .warn { color: #fbbf24; } .err  { color: #f87171; }
    code { background: #1e1e2e; padding: 2px 8px; border-radius: 4px; font-size: 0.9em; color: #c084fc; }
    .step { margin: 8px 0; padding-left: 20px; font-size: 0.9rem; color: #94a3b8; }
    .step strong { color: #e2e8f0; }
    a { color: #a855f7; }
  </style>
</head>
<body>
  <h1>Atlasso — Setup Status</h1>

  <h2>WorkOS</h2>
  <div class="card">
    <div class="${hasApiKey ? 'ok' : 'err'}">
      ${hasApiKey ? '✓' : '✗'} API Key: ${hasApiKey ? 'configured' : 'MISSING — set WORKOS_API_KEY in .env'}
    </div>
    <div class="${clientId !== '(not set)' ? 'ok' : 'err'}" style="margin-top:8px">
      ${clientId !== '(not set)' ? '✓' : '✗'} Client ID: <code>${clientId}</code>
    </div>
    <div style="margin-top:8px; color:#94a3b8">
      Redirect URI being sent to WorkOS: <code>${redirectUri}</code>
    </div>
  </div>

  <h2>⚠ Action Required — API Key &amp; Client ID Must Match</h2>
  <div class="card" style="border-color: rgba(168,85,247,0.5); border-left: 3px solid #a855f7">
    <p class="warn" style="margin:0 0 12px">
      <strong style="color:#e2e8f0">The most common cause of <code>invalid_client</code> errors</strong>:
      your API key and Client ID must come from the <em>same</em> WorkOS environment.
    </p>
    <div class="step">1. Open <a href="${dashboardUrl}" target="_blank">${dashboardUrl}</a> — check the environment name in the top-left (e.g. "Staging")</div>
    <div class="step">2. Go to <strong>API Keys</strong> → copy the key for that environment → set as <code>WORKOS_API_KEY</code></div>
    <div class="step">3. Go to <strong>Configuration</strong> → copy the Client ID → set as <code>WORKOS_CLIENT_ID</code></div>
    <div class="step">4. Both values in <code>src/atlasso/.env</code> must be from the same environment row</div>
  </div>

  <h2>⚠ Register Redirect URI</h2>
  <div class="card" style="border-color: rgba(251,191,36,0.4)">
    <p class="warn" style="margin:0 0 12px">
      WorkOS will reject login until this redirect URI is registered in the dashboard.
    </p>
    <div class="step">1. Open: <a href="${dashboardUrl}" target="_blank">${dashboardUrl}</a></div>
    <div class="step">2. Go to <strong>Redirects</strong> in the left sidebar (or search "Redirects")</div>
    <div class="step">3. Click <strong>Add Redirect URI</strong></div>
    <div class="step">4. Enter exactly: <code>${redirectUri}</code></div>
    <div class="step">5. Save, then try <a href="/auth/login">logging in</a></div>
  </div>

  <h2>Microsoft 365 / Work Account Support</h2>
  <div class="card">
    <p style="margin:0 0 10px;color:#94a3b8;font-size:0.9rem">
      WorkOS's default Microsoft OAuth only allows <strong style="color:#e2e8f0">personal</strong> Microsoft accounts.
      To sign in with a Microsoft 365 / Entra ID work account, you need one of:
    </p>
    <p style="margin:10px 0 6px;font-weight:600;color:#e2e8f0">Option A — Google (recommended, no extra setup)</p>
    <div class="step">Use <strong>Continue with Google</strong> on the login page. Google OAuth accepts both personal Gmail and Google Workspace work accounts.</div>
    <p style="margin:16px 0 6px;font-weight:600;color:#e2e8f0">Option B — Microsoft Entra ID SSO connection</p>
    <div class="step">1. Open <a href="${dashboardUrl}" target="_blank">${dashboardUrl}</a> → <strong>Authentication</strong> → <strong>SSO</strong></div>
    <div class="step">2. Click <strong>Create SSO Connection</strong> → choose <strong>Microsoft Entra ID (Azure AD)</strong></div>
    <div class="step">3. Follow the WorkOS wizard to register an app in your Azure tenant</div>
    <div class="step">4. Once configured, the <em>Continue with email</em> option (AuthKit) will show the work account login</div>
    <p style="margin:16px 0 6px;font-weight:600;color:#e2e8f0">Option C — Allow all Microsoft accounts in OAuth settings</p>
    <div class="step">1. Dashboard → <strong>Authentication</strong> → <strong>OAuth Providers</strong> → <strong>Microsoft</strong></div>
    <div class="step">2. Change account types to <strong>All Microsoft accounts</strong> (personal + work/school)</div>
    <div class="step">3. Save — Microsoft OAuth will now accept work accounts without SSO setup</div>
  </div>

  <h2>Database</h2>
  <div class="card">
    <div style="color:#94a3b8">URL: <code>${dbUrl}</code></div>
  </div>

  <p style="margin-top:32px; font-size:0.8rem; color:#4a4a6a">
    This page is at <code>/auth/setup</code> — bookmark it for config troubleshooting.
    &nbsp;·&nbsp; <a href="/auth/login">Go to login</a>
  </p>
</body>
</html>`);
});

// ─── Startup ──────────────────────────────────────────────────────────────────
async function start() {
  if (runtime.config.haEnabled) {
    await prepareHaSchema(db, { connection: runtime.connection, migrationsDir: path.join(__dirname, 'migrations') });
  }
  await db.bootstrap();

  const servers = [];
  const direct = app.listen(PORT, HOST, () => {
    // Discover LAN IPs for mobile access
    const os = require('os');
    const nets = os.networkInterfaces();
    const lanIps = [];
    for (const iface of Object.values(nets)) {
      for (const addr of iface) {
        if (addr.family === 'IPv4' && !addr.internal) lanIps.push(addr.address);
      }
    }

    const localhostUri = process.env.WORKOS_REDIRECT_URI || `http://localhost:${PORT}/auth/callback`;

    console.log('');
    console.log('  ┌─────────────────────────────────────────────────────┐');
    console.log('  │  Atlasso running                                    │');
    console.log('  │  Local  → http://localhost:' + PORT + '                   │');
    if (lanIps.length) {
      for (const ip of lanIps) {
        const url = `http://${ip}:${PORT}`;
        console.log('  │  Mobile → ' + url.padEnd(41) + '│');
      }
    }
    console.log('  ├─────────────────────────────────────────────────────┤');
    console.log('  │  WorkOS redirect URIs — add ALL to dashboard:       │');
    console.log('  │  ' + localhostUri.padEnd(51) + '│');
    for (const ip of lanIps) {
      const uri = `http://${ip}:${PORT}/auth/callback`;
      console.log('  │  ' + uri.padEnd(51) + '│');
    }
    console.log('  │  Setup guide → http://localhost:' + PORT + '/auth/setup     │');
    console.log('  └─────────────────────────────────────────────────────┘');
    console.log('');
  });
  servers.push(direct);
  if (runtime.ingressPort !== null) servers.push(createIngressListener(app).listen(runtime.ingressPort, HOST));
  let closing;
  function shutdown() {
    if (!closing) closing = (async () => {
      const deadline = setTimeout(() => process.exit(1), 8000);
      deadline.unref();
      try {
        await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
        await db.pool.end();
      } finally { clearTimeout(deadline); }
    })();
    return closing;
  }
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    shutdown().catch(() => { console.error('Shutdown failed'); process.exitCode = 1; });
  });
  return { shutdown };
}

start().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
}
