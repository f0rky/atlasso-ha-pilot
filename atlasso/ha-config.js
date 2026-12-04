'use strict';

// Pure deployment policy; never reads credentials, files, HA or database state.
function readAuthConfig(env = {}) {
  const invalid = () => { throw new Error('Invalid Atlasso auth configuration'); };
  const edition = env.ATLASSO_EDITION ?? 'hosted';
  if (!['hosted', 'selfhosted'].includes(edition)) invalid();
  const raw = env.ATLASSO_AUTH_PROVIDERS ?? (edition === 'hosted' ? 'workos' : 'home_assistant');
  if (typeof raw !== 'string') invalid();
  const providers = raw.split(',').map(value => value.trim());
  if (!providers.length || new Set(providers).size !== providers.length || providers.some(value => !['workos', 'home_assistant'].includes(value))) invalid();
  const haEnabled = providers.includes('home_assistant');
  if (edition === 'hosted' && (haEnabled || !providers.includes('workos'))) invalid();
  let haOrigin = null;
  let allowInsecureHaLoopback = false;
  if (haEnabled) {
    const value = env.HA_URL;
    if (typeof value !== 'string' || value.length > 2048 || value.trim() !== value || /[\\\\\x00-\x20\x7f]/.test(value) || !/^https?:\/\/[^/?#]+\/?$/.test(value)) invalid();
    let url;
    try { url = new URL(value); } catch { invalid(); }
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) invalid();
    if (env.HA_ALLOW_HTTP_LOOPBACK !== undefined && !['false', 'true'].includes(env.HA_ALLOW_HTTP_LOOPBACK)) invalid();
    allowInsecureHaLoopback = env.HA_ALLOW_HTTP_LOOPBACK === 'true';
    if (allowInsecureHaLoopback && env.NODE_ENV !== 'test') invalid();
    if (url.protocol !== 'https:' && !(allowInsecureHaLoopback && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) invalid();
    haOrigin = url.origin;
  }
  const cookiePrefix = env.ATLASSO_AUTH_COOKIE_PREFIX ?? 'atlasso';
  if (typeof cookiePrefix !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(cookiePrefix)) invalid();
  const direct = env.ATLASSO_HA_DIRECT_ENABLED ?? 'true';
  if (!['true', 'false'].includes(direct)) invalid();
  const haDirectEnabled = haEnabled && direct === 'true';
  return Object.freeze({ edition, workosEnabled: providers.includes('workos'), haEnabled, haDirectEnabled, haOrigin, allowInsecureHaLoopback, cookiePrefix });
}
module.exports = { readAuthConfig };
