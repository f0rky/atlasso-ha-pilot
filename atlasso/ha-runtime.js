'use strict';
const {readAuthConfig} = require('./ha-config');
const {getIngressContext} = require('./ha-ingress');
function createRuntime({env = process.env, dataDir, authFactory, connectionLoader}) {
  const config = readAuthConfig(env);
  let ingressPort = null;
  if (config.haEnabled) {
    const invalid = () => {throw new Error('Invalid HA runtime configuration');};
    if (env.ATLASSO_HA_DATABASE_MODE !== 'fresh-pilot') invalid();
    if (config.haDirectEnabled || config.workosEnabled) {
      if (typeof env.APP_URL !== 'string' || !/^https?:\/\/[^/?#]+\/?$/.test(env.APP_URL)) invalid();
      let url; try {url = new URL(env.APP_URL);} catch {invalid();}
      const synthetic = env.NODE_ENV === 'test' && env.AUTH_COOKIE_SECURE === 'false' && url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
      if ((url.protocol !== 'https:' && !synthetic) || url.username || url.password) invalid();
    }
    if (env.HA_INGRESS_PORT !== undefined) {
      if (!/^[1-9][0-9]{0,4}$/.test(env.HA_INGRESS_PORT)) invalid();
      ingressPort = Number(env.HA_INGRESS_PORT);
      if (ingressPort > 65535 || ingressPort === Number(env.PORT || 3007)) invalid();
    }
  } else if (env.HA_INGRESS_PORT !== undefined) throw new Error('Invalid HA runtime configuration');
  const connection = config.haEnabled ? (connectionLoader || require('./ha-connection').loadHaConnection)({config, dataDir}) : null;
  const auth = (authFactory || require('./auth').createAuth)({env, haConnection:connection});
  return Object.freeze({config, connection, ingressPort, auth,
    url(req, canonical) {return getIngressContext(req).basePath + canonical;},
  });
}
module.exports = {createRuntime};
