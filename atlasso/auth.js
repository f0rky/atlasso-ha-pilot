// WorkOS OAuth2 authentication middleware for Atlasso
// Flow: unauthenticated → /auth/login → WorkOS → /auth/callback → session cookie

const { WorkOS } = require('@workos-inc/node');
const crypto = require('crypto');
const { readAuthConfig } = require('./ha-config');
const { getIngressContext } = require('./ha-ingress');

function createAuth(options = {}) {
const env = options.env || process.env;
const now = options.now || Date.now;
const config = readAuthConfig(env);
const pending = new Map();
const haDirectEnabled = config.haDirectEnabled ?? (config.haEnabled && env.ATLASSO_HA_DIRECT_ENABLED !== 'false');
const appUrl = env.APP_URL ? new URL(env.APP_URL) : (config.haEnabled && !haDirectEnabled ? null : new URL('http://localhost:3007'));
const insecurePreview = env.AUTH_COOKIE_SECURE === 'false';
if (insecurePreview && !(appUrl?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(appUrl.hostname))) {
  throw new Error('Insecure cookies require an explicit HTTP loopback APP_URL');
}
const cookieSecurity = insecurePreview ? '' : '; Secure';
function storeBounded(store, key, value, limit) {
  for (const [id, record] of store) if (record.expiresAt <= now()) store.delete(id);
  while (store.size >= limit) store.delete(store.keys().next().value);
  store.set(key, value);
}
const nonce = () => crypto.randomBytes(32).toString('base64url');
function readCookie(header, name) {
  if (typeof header !== 'string') return null;
  const parts = header.split(';').map(c => c.trim()).filter(c => c.startsWith(name + '='));
  if (parts.length !== 1) return null;
  try { return decodeURIComponent(parts[0].slice(name.length + 1)); } catch { return null; }
}
function appendCookie(res, value) {
  res.setHeader('Set-Cookie', [res.getHeader('Set-Cookie') || [], value + cookieSecurity].flat());
}
const SESSION_SECRET = env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const COOKIE_NAME = config.cookiePrefix + '_session';
const WORKOS_COOKIE = config.cookiePrefix + '_oauth';
const HA_COOKIE = config.cookiePrefix + '_ha_oauth';
const APP_URL = appUrl?.href;

// Lazy-initialise WorkOS client so the module can be required without keys (tests, dev)
let _workos = null;
function getWorkOS() {
  if (options.getWorkOS) return options.getWorkOS();
  if (!_workos) {
    const apiKey = env.WORKOS_API_KEY;
    if (!apiKey) throw new Error('WORKOS_API_KEY environment variable is required');
    _workos = new WorkOS(apiKey);
  }
  return _workos;
}

// ─── Session cookie helpers ──────────────────────────────────────────────────

/**
 * Resolve an opaque session cookie to a live server-held user ID, or null.
 */
const sessions = new Map();
function parseSessionCookie(cookieHeader) {
  const token = readCookie(cookieHeader, COOKIE_NAME);
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= now()) { sessions.delete(token); return null; }
  return session.userId;
}

/** Issue an opaque process-local session; user identity never comes from cookie bytes. */
function setSessionCookie(res, userId, identity = {}) {
  const maxAgeMs = identity.maxAgeMs ?? 604800000;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1000 || maxAgeMs > 604800000) throw new Error('Invalid session lifetime');
  const token = nonce();
  storeBounded(sessions, token, { userId, createdAt: now(), expiresAt: now() + maxAgeMs, identityId: identity.identityId || null, provider: identity.provider || 'workos', verifiedEmail: identity.emailVerified === true && typeof identity.email === 'string' ? identity.email.toLowerCase() : null }, options.maxSessions || 10000);
  appendCookie(res, `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}`);
  return token;
}

/**
 * Clear session cookie.
 */
function clearSessionCookie(res) {
  appendCookie(res, `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

// HA exchanges use only the configured connection and user proof, never an app token.
let haProvider;
function getHAConnection() {
  const connection = options.haConnection;
  if (!connection || connection.origin !== config.haOrigin || typeof connection.issuer !== 'string' || !connection.issuer) throw new Error('HA connection is not initialized');
  return connection;
}
function getHAProvider() {
  if (!haProvider) haProvider = options.haProvider || require('./ha-provider').createHAProvider({ baseUrl: config.haOrigin, allowInsecureLoopback: config.allowInsecureHaLoopback });
  return haProvider;
}
function getIdentityStore() { return options.identityStore || require('./identity-store'); }
function haLoginHandler(req, res) {
  if (!haDirectEnabled || getIngressContext(req).isIngress) return res.status(404).send('Direct Home Assistant login is not enabled here');
  try {
    const connection = getHAConnection();
    const state = nonce(), browser = nonce(), codeVerifier = nonce();
    storeBounded(pending, state, { kind: 'home_assistant', action: 'login', browser, codeVerifier, returnTo: safeReturnTo(req.query.returnTo), origin: connection.origin, issuer: connection.issuer, expiresAt: now() + 300000 }, options.maxPending || 1000);
    const url = getHAProvider().authorizationUrl({ clientId: APP_URL, redirectUri: new URL('/auth/ha/callback', appUrl).href, state, codeChallenge: crypto.createHash('sha256').update(codeVerifier).digest('base64url') });
    appendCookie(res, `${HA_COOKIE}=${browser}; Path=/; HttpOnly; SameSite=Lax; Max-Age=300`);
    res.redirect(url);
  } catch { res.status(503).send('Home Assistant login is not available'); }
}
async function haCallbackHandler(db) {
  return async (req, res) => {
    if (!haDirectEnabled || getIngressContext(req).isIngress) return res.status(404).send('Direct Home Assistant login is not enabled here');
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const attempt = pending.get(state);
    if (!attempt || attempt.kind !== 'home_assistant' || attempt.expiresAt <= now() || readCookie(req.headers.cookie, HA_COOKIE) !== attempt.browser) return res.status(400).send('Invalid login state');
    pending.delete(state);
    appendCookie(res, `${HA_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    if (req.query.error) return res.status(400).send('Authentication cancelled — please try again');
    if (typeof req.query.code !== 'string' || !req.query.code || req.query.code.length > 4096) return res.status(400).send('Missing authorization code');
    try {
      const connection = getHAConnection();
      if (connection.origin !== attempt.origin || connection.issuer !== attempt.issuer) return res.status(400).send('Login connection changed');
      if (attempt.action === 'link') checkLinkSession(req, attempt);
      const exchangeStart = now();
      const profile = await getHAProvider().exchangeAndIdentify({ code: req.query.code, clientId: APP_URL, codeVerifier: attempt.codeVerifier });
      if (attempt.action === 'link') {
        checkLinkSession(req, attempt);
        if (!Number.isSafeInteger(profile.expiresIn) || profile.expiresIn < 1) throw new Error('Invalid provider lifetime');
        return await completeLink(db, req, res, attempt, { provider: 'home_assistant', issuer: connection.issuer, subject: profile.subject, profile: { displayName: profile.displayName, email: null, pictureUrl: null } });
      }
      if (!Number.isSafeInteger(profile.expiresIn) || profile.expiresIn < 1) throw new Error('Invalid provider lifetime');
      const expiresAt = exchangeStart + Math.min(profile.expiresIn, 1800) * 1000;
      const resolved = await getIdentityStore().resolveIdentity(db, { provider: 'home_assistant', issuer: connection.issuer, subject: profile.subject, profile: { displayName: profile.displayName, email: null, pictureUrl: null } });
      const remaining = expiresAt - now();
      if (remaining < 1000) throw new Error('Provider lifetime expired');
      const token = setSessionCookie(res, resolved.user.id, { provider: 'home_assistant', identityId: resolved.identity.id, maxAgeMs: remaining });
      // Retain the absolute deadline even if synchronous cookie issuance advances the clock.
      sessions.get(token).expiresAt = expiresAt;
      res.redirect(attempt.returnTo);
    } catch { res.status(500).send('Authentication failed — please try again'); }
  };
}

// ─── User upsert (called from callback) ─────────────────────────────────────

/**
 * Upsert a WorkOS user profile into the local users table.
 * Returns the local user row.
 */
async function upsertUser(db, workosProfile) {
  const { id: workosUserId, email, firstName, lastName, profilePictureUrl } = workosProfile;
  const displayName = [firstName, lastName].filter(Boolean).join(' ') || email;

  const result = await db.query(`
    INSERT INTO users (workos_user_id, email, display_name, profile_pic_url, last_seen_at)
    VALUES ($1, $2, $3, $4, NOW())
    ON CONFLICT (workos_user_id) DO UPDATE SET
      email = EXCLUDED.email,
      display_name = EXCLUDED.display_name,
      profile_pic_url = EXCLUDED.profile_pic_url,
      last_seen_at = NOW()
    RETURNING *
  `, [workosUserId, email, displayName, profilePictureUrl || null]);

  return result.rows[0];
}

// ─── Express route handlers ──────────────────────────────────────────────────

/**
 * GET /auth/login[?provider=GoogleOAuth|MicrosoftOAuth|authkit][&returnTo=...]
 *
 * Without a `provider` param: serves the login choice page.
 * With `provider`:            redirects directly to that WorkOS/OAuth provider.
 *
 * Supported providers:
 *   authkit      – WorkOS AuthKit hosted UI (email/password/magic-link + social)
 *   GoogleOAuth  – Direct Google sign-in (works for Gmail AND Google Workspace)
 *
 * Microsoft 365 / Entra ID note:
 *   WorkOS's default Microsoft OAuth is personal-accounts only. To support work
 *   accounts add a Microsoft Entra ID SSO connection in the WorkOS dashboard, then
 *   pass its connection ID as `connection=conn_…` instead of `provider=MicrosoftOAuth`.
 */
function safeReturnTo(value) {
  if (typeof value !== 'string' || value.length > 2048) return '/';
  try {
    const decoded = decodeURIComponent(value);
    if (!value.startsWith('/') || value.startsWith('//') || decoded.startsWith('//') || /[\\\x00-\x20\x7f]/.test(decoded)) return '/';
    const url = new URL(value, appUrl);
    // Dot-segment normalization can turn an initially local path into a network-path redirect.
    if (url.pathname.startsWith('//')) return '/';
    return url.origin === appUrl.origin ? url.pathname + url.search + url.hash : '/';
  } catch { return '/'; }
}
function loginHandler(req, res) {
  const ingress = getIngressContext(req);
  if (ingress.isIngress) return res.redirect(ingress.basePath + '/');
  if (req.query.provider === 'home_assistant') return haLoginHandler(req, res);
  if (!req.query.provider && config.haEnabled) return res.send(buildLoginPage(safeReturnTo(req.query.returnTo)));
  if (!config.workosEnabled) return res.status(404).send('WorkOS login is not enabled');
  const clientId = env.WORKOS_CLIENT_ID;
  if (!clientId) {
    return res.status(500).send('WORKOS_CLIENT_ID not configured');
  }

  const returnTo = safeReturnTo(req.query.returnTo);
  const provider = req.query.provider;

  // No provider chosen → serve the login choice page
  if (!provider) {
    return res.send(buildLoginPage(returnTo));
  }

  const state = nonce();
  const browser = nonce();
  const codeVerifier = nonce();
  storeBounded(pending, state, { kind: 'workos', action: 'login', browser, codeVerifier, returnTo, expiresAt: now() + 300000 }, options.maxPending || 1000);
  appendCookie(res, `${WORKOS_COOKIE}=${browser}; Path=/; HttpOnly; SameSite=Lax; Max-Age=300`);
  const authorizationUrl = getWorkOS().userManagement.getAuthorizationUrl({
    clientId, redirectUri: env.WORKOS_REDIRECT_URI || new URL('/auth/callback', env.APP_URL || APP_URL).href,
    provider, state, codeChallenge: crypto.createHash('sha256').update(codeVerifier).digest('base64url'),
    codeChallengeMethod: 'S256',
  });
  res.redirect(authorizationUrl);
}

/**
 * Build the HTML login choice page.
 * Served directly from /auth/login so it bypasses the static-file auth gate.
 */
function buildLoginPage(returnTo) {
  const enc = encodeURIComponent(returnTo);
  return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign in — Atlasso</title>
  <link rel="stylesheet" href="/style.css">
  <style>
    body { display: flex; align-items: center; justify-content: center; min-height: 100vh; background: var(--bg-primary); }
    .login-card {
      width: 100%; max-width: 360px; padding: 40px 32px;
      background: var(--bg-card); border: 1px solid var(--border);
      border-radius: var(--radius-lg); box-shadow: var(--shadow-lg);
      text-align: center;
    }
    .login-logo { font-size: 2rem; font-weight: 800; color: var(--accent); letter-spacing: -0.03em; margin-bottom: 8px; }
    .login-sub  { font-size: 0.875rem; color: var(--text-muted); margin-bottom: 32px; }
    .login-btn  {
      display: flex; align-items: center; justify-content: center; gap: 10px;
      width: 100%; padding: 12px 16px; border-radius: var(--radius-md);
      font-size: 0.9375rem; font-weight: 600; text-decoration: none;
      border: 1px solid var(--border); background: var(--bg-secondary);
      color: var(--text-primary); margin-bottom: 10px;
      transition: border-color 0.15s, background 0.15s;
      cursor: pointer;
    }
    .login-btn:hover { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, var(--bg-secondary)); }
    .login-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .login-btn.primary:hover { filter: brightness(1.1); }
    .login-divider { font-size: 0.75rem; color: var(--text-muted); margin: 16px 0 14px; }
    .login-note { font-size: 0.75rem; color: var(--text-muted); margin-top: 24px; line-height: 1.5; }
    .login-note a { color: var(--accent); text-decoration: none; }
  </style>
  <script>
    (function() {
      const t = localStorage.getItem('atlasso-theme') || 'dark';
      document.documentElement.setAttribute('data-theme', t);
    })();
  </script>
</head>
<body>
  <div class="login-card">
    <div class="login-logo">Atlasso</div>
    <p class="login-sub">Inventory &amp; stock tracking</p>

    ${config.haEnabled && !haDirectEnabled ? '<p class="login-note">Direct Home Assistant sign-in is disabled. Open Atlasso from Home Assistant.</p>' : ''}
    ${haDirectEnabled ? `<a class="login-btn primary" href="/auth/login?provider=home_assistant&returnTo=${enc}">Continue with Home Assistant</a>` : ''}
    ${config.workosEnabled ? `<a class="login-btn primary" href="/auth/login?provider=GoogleOAuth&returnTo=${enc}">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
        <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
        <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
        <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z" fill="#FBBC05"/>
        <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
      </svg>
      Continue with Google
    </a>

    <div class="login-divider">or</div>

    <a class="login-btn" href="/auth/login?provider=authkit&returnTo=${enc}">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>
      Continue with email
    </a>

    <p class="login-note">
      Using a <strong>Microsoft 365 / Entra ID</strong> work account?
      An additional one-time setup is needed —
      <a href="/auth/setup">see setup guide</a>.
    </p>` : ''}
  </div>
</body>
</html>`;
}

/**
 * GET /auth/callback?code=...
 * Exchanges WorkOS code for user profile, upserts user, sets session cookie.
 */
async function callbackHandler(db) {
  return async (req, res) => {
    if (!config.workosEnabled || getIngressContext(req).isIngress) return res.status(404).send('Direct WorkOS login is not enabled here');
    const { code, error } = req.query;
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const attempt = pending.get(state);
    if (!attempt || attempt.kind !== 'workos' || attempt.expiresAt <= now() || readCookie(req.headers.cookie, WORKOS_COOKIE) !== attempt.browser) {
      return res.status(400).send('Invalid login state');
    }
    pending.delete(state); // consume synchronously, before any exchange or asynchronous work
    appendCookie(res, `${WORKOS_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);

    if (error) {
      return res.status(400).send('Authentication cancelled — please try again');
    }

    if (typeof code !== 'string' || !code || code.length > 4096) {
      return res.status(400).send('Missing authorization code');
    }

    try {
      if (attempt.action === 'link') checkLinkSession(req, attempt);
      const clientId     = env.WORKOS_CLIENT_ID;
      const clientSecret = env.WORKOS_API_KEY;
      const { user: workosProfile } = await getWorkOS().userManagement.authenticateWithCode({
        clientId,
        clientSecret,
        code,
        codeVerifier: attempt.codeVerifier,
      });

      if (attempt.action === 'link') {
        checkLinkSession(req, attempt);
        return await completeLink(db, req, res, attempt, { provider: 'workos', issuer: 'workos', subject: workosProfile.id, profile: { displayName: [workosProfile.firstName, workosProfile.lastName].filter(Boolean).join(' ') || workosProfile.email || 'Atlasso user', email: workosProfile.email || null, pictureUrl: workosProfile.profilePictureUrl || null } });
      }
      const resolved = config.haEnabled
        ? await getIdentityStore().resolveIdentity(db, { provider: 'workos', issuer: 'workos', subject: workosProfile.id, profile: { displayName: [workosProfile.firstName, workosProfile.lastName].filter(Boolean).join(' ') || workosProfile.email || 'Atlasso user', email: workosProfile.email || null, pictureUrl: workosProfile.profilePictureUrl || null } })
        : { user: await upsertUser(db, workosProfile), identity: null };
      const user = resolved.user;
      setSessionCookie(res, user.id, { ...workosProfile, provider: 'workos', identityId: resolved.identity?.id });

      // Auto-accept any pending space invitations for this email.
      // This lets invitees accept just by logging in — no need to visit the
      // invite link (useful when Atlasso is tailnet-only and the invitee
      // cannot reach the link directly).
      if (workosProfile.emailVerified === true && typeof workosProfile.email === 'string') try {
        const { rows: pendingInvites } = await db.query(`
          SELECT token FROM space_invitations
          WHERE lower(invitee_email) = lower($1) AND accepted_at IS NULL AND expires_at > NOW()
        `, [workosProfile.email]);

        for (const invite of pendingInvites) {
          await db.transaction(async (client) => {
            const { rows } = await client.query(`
              UPDATE space_invitations
              SET accepted_at = NOW(), accepted_by = $1
              WHERE token = $2 AND lower(invitee_email) = lower($3) AND accepted_at IS NULL AND expires_at > NOW()
              RETURNING space_id
            `, [user.id, invite.token, workosProfile.email]);
            if (!rows.length) return; // already accepted by another concurrent login
            await client.query(`
              INSERT INTO space_members (space_id, user_id, role)
              VALUES ($1, $2, 'member')
              ON CONFLICT (space_id, user_id) DO NOTHING
            `, [rows[0].space_id, user.id]);
          });
        }
      } catch (inviteErr) {
        // Non-fatal — log and continue; user still gets their session
        console.error('Auto-accept invites error:', inviteErr);
      }

      res.redirect(attempt.returnTo);
    } catch (err) {
      // Never reflect provider-controlled details, credentials, or HTML in errors.
      res.status(500).send('Authentication failed — please try again');
    }
  };
}

/**
 * GET /auth/logout
 * Clears session and redirects to login.
 */
function logoutHandler(req, res) {
  if (getIngressContext(req).isIngress) return res.send('Home Assistant manages this session. Close this panel or sign out in Home Assistant; Atlasso has not signed you out of Home Assistant.');
  sessions.delete(readCookie(req.headers.cookie, COOKIE_NAME));
  clearSessionCookie(res);
  res.redirect('/auth/login');
}

// ─── Middleware ──────────────────────────────────────────────────────────────

/**
 * Express middleware — attaches req.user or redirects to /auth/login (HTML requests)
 * or returns 401 (API requests).
 */
function authMiddleware(db) {
  return async (req, res, next) => {
    const ingress = getIngressContext(req);
    if (ingress.isIngress) {
      if (!config.haEnabled || !ingress.subject) return res.status(401).json({ error: 'Home Assistant identity unavailable' });
      try {
        const connection = getHAConnection();
        const resolved = await getIdentityStore().resolveIdentity(db, { provider: 'home_assistant', issuer: connection.issuer, subject: ingress.subject, profile: { displayName: ingress.displayName, email: null, pictureUrl: null } });
        req.user = { ...resolved.user, email: null, email_verified: false };
        req.authProvider = 'home_assistant_ingress';
        return next();
      } catch { return res.status(503).json({ error: 'Home Assistant identity unavailable' }); }
    }
    const userId = parseSessionCookie(req.headers.cookie);
    const session = sessions.get(readCookie(req.headers.cookie, COOKIE_NAME));

    if (userId && (!config.haEnabled || session?.identityId)) {
      try {
        const result = config.haEnabled
          ? await db.query('UPDATE users SET last_seen_at = NOW() WHERE id = $1 AND EXISTS (SELECT 1 FROM auth_identities ai WHERE ai.id = $2 AND ai.user_id = users.id) RETURNING *', [userId, session.identityId])
          : await db.query('UPDATE users SET last_seen_at = NOW() WHERE id = $1 RETURNING *', [userId]);
        if (result.rows.length > 0 && parseSessionCookie(req.headers.cookie) === userId) {
          const user = result.rows[0];
          const session = sessions.get(readCookie(req.headers.cookie, COOKIE_NAME));
          req.authProvider = session.provider;
          // Hybrid identity attribution is a session proof, never an account-email merge.
          const verifiedEmail = session.provider === 'workos' ? session.verifiedEmail : null;
          req.user = config.haEnabled
            ? { ...user, email: verifiedEmail, email_verified: Boolean(verifiedEmail) }
            : { ...user, email_verified: Boolean(session?.verifiedEmail && typeof user.email === 'string' && session.verifiedEmail === user.email.toLowerCase()) };
          return next();
        }
      } catch (err) {
        console.error('Auth DB error:', err);
      }
    }

    // Not authenticated
    if (req.originalUrl.startsWith('/api/')) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const returnTo = encodeURIComponent(req.originalUrl);
    res.redirect(`/auth/login?returnTo=${returnTo}`);
  };
}

// Account management accepts only server-authenticated users and opaque sessions.
function directSession(req, userId = req.user?.id, fresh = false) {
  if (getIngressContext(req).isIngress || !userId) return null;
  const token = readCookie(req.headers.cookie, COOKIE_NAME);
  if (parseSessionCookie(req.headers.cookie) !== userId) return null;
  const session = sessions.get(token);
  if (!session?.identityId || (fresh && now() - session.createdAt > 300000)) return null;
  return { token, session };
}
function accountMutationSession(req, res) {
  if (!config.haEnabled) { res.status(404).json({ error: 'Account identities unavailable' }); return null; }
  if (!haDirectEnabled || getIngressContext(req).isIngress || req.method !== 'POST' || req.headers.origin !== appUrl.origin) {
    res.status(403).json({ error: 'Direct same-origin account action required' }); return null;
  }
  const current = directSession(req, req.user?.id, true);
  if (!current) { res.status(401).json({ error: 'A recent direct sign-in is required' }); return null; }
  return current;
}
function accountLinkHandler(_db) {
  return async (req, res) => {
    const current = accountMutationSession(req, res);
    if (!current) return;
    const provider = req.body?.provider;
    if (!['home_assistant', 'workos'].includes(provider) || (provider === 'workos' && !config.workosEnabled) || Object.keys(req.body).some(key => key !== 'provider')) return res.status(400).json({ error: 'Invalid linking provider' });
    try {
      const state = nonce(), browser = nonce(), codeVerifier = nonce();
      const connection = provider === 'home_assistant' ? getHAConnection() : null;
      const attempt = { kind: provider, action: 'link', userId: req.user.id, sessionToken: current.token, session: current.session, browser, codeVerifier, expiresAt: now() + 300000, ...(connection ? { origin: connection.origin, issuer: connection.issuer } : {}) };
      const challenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      const url = provider === 'home_assistant'
        ? getHAProvider().authorizationUrl({ clientId: APP_URL, redirectUri: new URL('/auth/ha/callback', appUrl).href, state, codeChallenge: challenge })
        : getWorkOS().userManagement.getAuthorizationUrl({ clientId: env.WORKOS_CLIENT_ID, redirectUri: env.WORKOS_REDIRECT_URI || new URL('/auth/callback', appUrl).href, provider: 'authkit', state, codeChallenge: challenge, codeChallengeMethod: 'S256' });
      storeBounded(pending, state, attempt, options.maxPending || 1000);
      appendCookie(res, `${provider === 'home_assistant' ? HA_COOKIE : WORKOS_COOKIE}=${browser}; Path=/; HttpOnly; SameSite=Lax; Max-Age=300`);
      return res.json({ url });
    } catch { return res.status(503).json({ error: 'Account linking unavailable' }); }
  };
}
function checkLinkSession(req, attempt) {
  const current = directSession(req, attempt.userId);
  if (!current || current.token !== attempt.sessionToken || current.session !== attempt.session || attempt.expiresAt <= now()) throw new Error('Link session changed');
  return current.session;
}
async function completeLink(db, req, res, attempt, identity) {
  checkLinkSession(req, attempt);
  await getIdentityStore().linkIdentity(db, attempt.userId, identity);
  const original = checkLinkSession(req, attempt);
  const remaining = original.expiresAt - now();
  // Do not promote the proved identity or extend the initiating session lifetime.
  if (remaining < 1000) throw new Error('Link session expired');
  sessions.delete(attempt.sessionToken);
  const rotatedToken = setSessionCookie(res, attempt.userId, { provider: original.provider, identityId: original.identityId, email: original.verifiedEmail, emailVerified: Boolean(original.verifiedEmail), maxAgeMs: remaining });
  const rotated = sessions.get(rotatedToken);
  rotated.createdAt = original.createdAt;
  rotated.expiresAt = original.expiresAt;
  return res.redirect('/settings.html');
}

function accountError(res, err) {
  const status = [400, 404, 409].includes(err?.status || err?.statusCode) ? (err.status || err.statusCode) : 500;
  return res.status(status).json({ error: status === 409 ? 'Identity change conflicts with this account' : 'Account identity operation failed' });
}
function accountUnlinkHandler(db) {
  return async (req, res) => {
    const current = accountMutationSession(req, res);
    if (!current) return;
    const userId = req.user.id;
    try {
      await getIdentityStore().unlinkIdentity(db, userId, req.params?.identityId);
      // Revoke even if the initiating request logged out while SQL was in flight.
      for (const [token, session] of sessions) if (session.userId === userId) sessions.delete(token);
      for (const [state, attempt] of pending) if (attempt.action === 'link' && attempt.userId === userId) pending.delete(state);
      clearSessionCookie(res);
      appendCookie(res, `${HA_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      appendCookie(res, `${WORKOS_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      return res.json({ reauthenticate: true });
    } catch (err) { return accountError(res, err); }
  };
}
function accountIdentitiesHandler(db) {
  return async (req, res) => {
    if (!config.haEnabled) return res.status(404).json({ error: 'Account identities unavailable' });
    const ingress = getIngressContext(req).isIngress;
    const initial = ingress ? null : directSession(req);
    if (!req.user?.id || (!ingress && !initial)) return res.status(401).json({ error: 'Unauthorized' });
    const userId = req.user.id;
    try {
      const identities = await getIdentityStore().listIdentities(db, userId);
      if (!ingress && directSession(req, userId)?.session !== initial.session) return res.status(401).json({ error: 'Unauthorized' });
      return res.json({ identities: identities.map(({ id, provider, created_at }) => ({ id, provider, created_at })),
        capabilities: { directOnly: true, canLink: !ingress && haDirectEnabled, providers: ['home_assistant', ...(config.workosEnabled ? ['workos'] : [])], authProvider: ingress ? 'home_assistant_ingress' : initial.session.provider },
        ...(ingress ? { message: 'Home Assistant manages this sign-in. Open Atlasso directly to link or unlink accounts.' } : {}) });
    } catch (err) { return accountError(res, err); }
  };
}

return {
  accountIdentitiesHandler,
  accountLinkHandler,
  accountUnlinkHandler,
  config,
  haLoginHandler,
  haCallbackHandler,
  authMiddleware,
  loginHandler,
  callbackHandler,
  logoutHandler,
  setSessionCookie,
  clearSessionCookie,
  SESSION_SECRET,
};
}
module.exports = { ...createAuth(), createAuth };
