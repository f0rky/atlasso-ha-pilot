'use strict';

// Application module only. The parent launcher owns private options-file I/O.
function optionsToEnv(options) {
  const invalid = () => { throw new Error('Invalid HA app options'); };
  const workosKeys = ['workos_api_key', 'workos_client_id', 'workos_redirect_uri'];
  const allowed = ['ha_url', 'app_url', 'database_url', 'database_ssl', 'database_dedicated', ...workosKeys];
  if (!options || Object.getPrototypeOf(options) !== Object.prototype || Object.keys(options).some(key => !allowed.includes(key))) invalid();
  const text = (value, max) => {
    if (typeof value !== 'string' || !value.length || value.length > max || /[\\\x00-\x20\x7f]/.test(value)) invalid();
    return value;
  };
  const origin = value => {
    text(value, 2048);
    let url;
    try { url = new URL(value); } catch { invalid(); }
    if (!/^https:\/\/[^/?#]+\/?$/.test(value) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) invalid();
  };
  origin(options.ha_url);
  const directEnabled = options.app_url !== undefined && options.app_url !== '';
  if (directEnabled) origin(options.app_url);
  text(options.database_url, 4096);
  let database;
  try { database = new URL(options.database_url); } catch { invalid(); }
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || !database.hostname || !database.username || !database.password || database.port === '5433' || !/^\/[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(database.pathname) || ['/postgres', '/template0', '/template1'].includes(database.pathname) || database.search || database.hash) invalid();
  if (typeof options.database_ssl !== 'boolean' || options.database_dedicated !== true) invalid();
  const workosEnv = {};
  if (workosKeys.some(key => options[key] !== undefined && options[key] !== '')) {
    if (!directEnabled) invalid();
    for (const key of workosKeys) text(options[key], key === 'workos_redirect_uri' ? 2048 : 512);
    if (options.workos_redirect_uri !== new URL('/auth/callback', options.app_url).href) invalid();
    workosEnv.WORKOS_API_KEY = options.workos_api_key;
    workosEnv.WORKOS_CLIENT_ID = options.workos_client_id;
    workosEnv.WORKOS_REDIRECT_URI = options.workos_redirect_uri;
  }
  return {
    ...workosEnv,
    NODE_ENV: 'production', HOST: '0.0.0.0', PORT: '3007', HA_INGRESS_PORT: '8099',
    ATLASSO_EDITION: 'selfhosted', ATLASSO_AUTH_PROVIDERS: workosEnv.WORKOS_API_KEY ? 'home_assistant,workos' : 'home_assistant',
    ATLASSO_AUTH_COOKIE_PREFIX: 'atlasso_ha_pilot', ATLASSO_DATA_DIR: '/data/atlasso',
    ATLASSO_HA_DATABASE_MODE: 'fresh-pilot',
    ATLASSO_HA_DIRECT_ENABLED: String(directEnabled),
    HA_URL: options.ha_url, ...(directEnabled ? { APP_URL: options.app_url } : {}),
    DATABASE_URL: options.database_url, DATABASE_SSL: String(options.database_ssl),
  };
}
module.exports = { optionsToEnv };
