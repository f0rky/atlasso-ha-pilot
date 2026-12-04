'use strict';

const controls = /[\u0000-\u0020\u007f-\u009f]/u;
function text(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !controls.test(value);
}
function webUrl(value, message) {
  try {
    if (!text(value, 2048)) throw new Error();
    const u = new URL(value);
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || value.includes('#')) throw new Error();
    return u;
  } catch { throw new Error(message); }
}
function createHAProvider({ baseUrl, fetch = globalThis.fetch, WebSocket = globalThis.WebSocket, timeoutMs = 15000, allowInsecureLoopback = false, onWarning } = {}) {
  const u = webUrl(baseUrl, 'Invalid HA configuration');
  if (!/^https?:\/\/[^/?#\\]+\/?$/i.test(baseUrl) || u.pathname !== '/' || baseUrl.includes('?') || (u.protocol !== 'https:' && !(allowInsecureLoopback === true && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))) throw new Error('Invalid HA configuration');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000 || typeof fetch !== 'function' || typeof WebSocket !== 'function' || (onWarning !== undefined && typeof onWarning !== 'function')) throw new Error('Invalid HA configuration');
  const origin = u.origin;
  // Race only with the same abort signal passed to the real transport.
  function bounded(operation, signal) {
    if (signal.aborted) return Promise.reject(new Error());
    return new Promise((resolve, reject) => {
      const abort = () => { cleanup(); reject(new Error()); };
      const cleanup = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, {once:true});
      Promise.resolve().then(() => { if (signal.aborted) throw new Error(); return operation(); }).then(value => { cleanup(); resolve(value); }, () => { cleanup(); reject(new Error()); });
    });
  }
  async function post(path, fields, signal) {
    const response = await bounded(() => fetch(origin + path, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString(), signal }), signal);
    let reader;
    try {
      if (response.status !== 200 || response.redirected || (response.url && response.url !== origin + path)) throw new Error();
      const limit = path === '/auth/token' ? 32768 : 1024;
      const length = response.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) throw new Error();
      if (path === '/auth/token' && !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error();
      reader = response.body?.getReader();
      let size = 0;
      const chunks = [];
      if (reader) {
        while (true) {
          const part = await bounded(() => reader.read(), signal);
          if (part.done) break;
          size += part.value.byteLength;
          if (size > limit) throw new Error();
          chunks.push(Buffer.from(part.value));
        }
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      if (reader) { void reader.cancel().catch(() => {}); } else { void response.body?.cancel().catch(() => {}); }
    }
  }
  function identify(accessToken, signal) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/api/websocket');
      let phase = 'required', done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        ws.removeEventListener('message', message);
        ws.removeEventListener('error', fail);
        ws.removeEventListener('close', fail);
        signal.removeEventListener('abort', fail);
        try { ws.close(); } catch { /* Already closed. */ }
        if (error) reject(new Error()); else resolve(value);
      };
      const fail = () => finish(true);
      const message = event => {
        try {
          if (done || signal.aborted) return;
          if (typeof event.data !== 'string' || Buffer.byteLength(event.data) > 32768) throw new Error();
          const m = JSON.parse(event.data);
          if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error();
          if (phase === 'required' && m.type === 'auth_required' && text(m.ha_version, 64) && m.id === undefined) {
            phase = 'ok'; ws.send(JSON.stringify({type:'auth',access_token:accessToken}));
          } else if (phase === 'ok' && m.type === 'auth_ok' && text(m.ha_version, 64) && m.id === undefined) {
            phase = 'user'; ws.send(JSON.stringify({id:1,type:'auth/current_user'}));
          } else if (phase === 'user' && m.type === 'result' && m.id === 1 && m.success === true) {
            const r = m.result;
            if (!r || !text(r.id, 256) || typeof r.is_owner !== 'boolean' || typeof r.is_admin !== 'boolean' || !Array.isArray(r.credentials) || !Array.isArray(r.mfa_modules) || (r.name !== null && (typeof r.name !== 'string' || r.name.length > 256 || /[\u0000-\u001f\u007f-\u009f]/u.test(r.name)))) throw new Error();
            if (!r.credentials.every(c => c && text(c.auth_provider_type, 128) && (c.auth_provider_id === null || text(c.auth_provider_id, 128))) || !r.mfa_modules.every(mfa => mfa && text(mfa.id, 128) && typeof mfa.name === 'string' && mfa.name.length <= 256 && typeof mfa.enabled === 'boolean')) throw new Error();
            finish(false, {id:r.id,name:r.name?.trim() || 'Home Assistant user'});
          } else fail();
        } catch { fail(); }
      };
      ws.addEventListener('message', message);
      ws.addEventListener('error', fail);
      ws.addEventListener('close', fail);
      signal.addEventListener('abort', fail, {once:true});
      if (signal.aborted) fail();
    });
  }
  return {
    async exchangeAndIdentify({ code, clientId, codeVerifier } = {}) {
      webUrl(clientId, 'Invalid HA request');
      if (!text(code, 1024) || typeof codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) throw new Error('Invalid HA request');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const body = await post('/auth/token', { grant_type: 'authorization_code', code, client_id: clientId, code_verifier: codeVerifier }, controller.signal);
        const token = JSON.parse(body);
        if (!token || !text(token.access_token, 8192) || !text(token.refresh_token, 8192) || token.token_type !== 'Bearer' || !Number.isSafeInteger(token.expires_in) || token.expires_in < 1) throw new Error();
        let identity, refreshRevoked = false;
        try {
          identity = await identify(token.access_token, controller.signal);
        } finally {
          // Every validated grant gets one cleanup attempt, even after proof timeout.
          clearTimeout(timer);
          controller.abort();
          const cleanupController = new AbortController();
          const cleanupTimer = setTimeout(() => cleanupController.abort(), timeoutMs);
          try {
            const revokeBody = await post('/auth/revoke', { token: token.refresh_token }, cleanupController.signal);
            refreshRevoked = revokeBody === '';
            if (!refreshRevoked) throw new Error();
          } catch {
            try { onWarning?.('HA refresh-token revocation unconfirmed'); } catch { /* A warning sink must not change authentication. */ }
          } finally {
            clearTimeout(cleanupTimer);
            cleanupController.abort();
          }
        }
        return { subject: identity.id, displayName: identity.name || 'Home Assistant user', expiresIn: token.expires_in, refreshRevoked };
      } catch { throw new Error('HA authentication failed'); }
      finally { clearTimeout(timer); controller.abort(); }
    },
    authorizationUrl({ clientId, redirectUri, state, codeChallenge }) {
      webUrl(clientId, 'Invalid HA request');
      webUrl(redirectUri, 'Invalid HA request');
      if (!text(state, 512) || typeof codeChallenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) throw new Error('Invalid HA request');
      const url = new URL('/auth/authorize', origin);
      url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state, response_type: 'code', code_challenge: codeChallenge, code_challenge_method: 'S256' });
      return url.href;
    },
  };
}
module.exports = { createHAProvider };
