'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createHAProvider } = require('../ha-provider');
const tokens = { access_token: 'synthetic-access-secret', refresh_token: 'synthetic-refresh-secret', token_type: 'Bearer', expires_in: 1800 };
const user = { id: 'opaque-user-id', name: 'Synthetic Person', is_owner: false, is_admin: false, credentials: [], mfa_modules: [] };
function fixture({ token = tokens, result = user, revokeStatus = 200, script, fetchOverride, timeoutMs = 200 } = {}) {
  const calls = [], sockets = [], warnings = [];
  class Socket extends EventTarget {
    constructor(url) { super(); this.url = url; this.sent = []; this.closed = 0; sockets.push(this); queueMicrotask(() => script ? script(this) : this.message({type:'auth_required',ha_version:'2026.11.3'})); }
    message(value) { this.dispatchEvent(new MessageEvent('message', {data: typeof value === 'string' ? value : JSON.stringify(value)})); }
    send(raw) { const m = JSON.parse(raw); this.sent.push(m); queueMicrotask(() => { if (script) return; if (m.type === 'auth') this.message({type:'auth_ok',ha_version:'2026.11.3'}); else this.message({id:1,type:'result',success:true,result}); }); }
    close() { this.closed++; this.dispatchEvent(new Event('close')); }
  }
  const fetch = async (url, options) => { calls.push({url,options}); if (fetchOverride) return fetchOverride(url, options); return new Response(url.endsWith('/auth/token') ? JSON.stringify(token) : null, {status:url.endsWith('/auth/token') ? 200 : revokeStatus, headers: {'content-type':'application/json'}}); };
  const provider = createHAProvider({baseUrl:'https://ha.example.test',fetch,WebSocket:Socket,timeoutMs,onWarning:w => warnings.push(w)});
  return {provider,calls,sockets,warnings};
}
const exchange = { code:'synthetic-code',clientId:'https://app.example.test/',codeVerifier:'synthetic-atlasso-pkce-verifier-0123456789-ABCDE' };
function assertOneGrantCleanup(f) {
  assert.deepEqual(f.calls.map(c => c.url), ['https://ha.example.test/auth/token','https://ha.example.test/auth/revoke']);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(f.calls[1].options.body)), {token:tokens.refresh_token});
  assert.ok(f.calls[1].options.signal instanceof AbortSignal);
}
test('exchanges once, proves fresh user, revokes once and returns only safe identity', async () => {
  const f = fixture();
  const value = await f.provider.exchangeAndIdentify(exchange);
  assert.deepEqual(value, {subject:user.id,displayName:user.name,expiresIn:1800,refreshRevoked:true});
  assert.deepEqual(f.calls.map(c => c.url), ['https://ha.example.test/auth/token','https://ha.example.test/auth/revoke']);
  for (const {options} of f.calls) { assert.equal(options.method,'POST'); assert.equal(options.redirect,'error'); assert.equal(options.headers['Content-Type'],'application/x-www-form-urlencoded'); assert.ok(options.signal instanceof AbortSignal); }
  assert.deepEqual(Object.fromEntries(new URLSearchParams(f.calls[0].options.body)), {grant_type:'authorization_code',code:exchange.code,client_id:exchange.clientId,code_verifier:exchange.codeVerifier});
  assert.equal(new URLSearchParams(f.calls[1].options.body).get('token'), tokens.refresh_token);
  assert.equal(f.sockets[0].url,'wss://ha.example.test/api/websocket');
  assert.deepEqual(f.sockets[0].sent,[{type:'auth',access_token:tokens.access_token},{id:1,type:'auth/current_user'}]);
  assert.equal(f.sockets[0].closed,1);
  assert.ok(!JSON.stringify(value).includes('secret'));
});
test('failed identification still revokes the validated grant exactly once without exposing secrets', async () => {
  const f = fixture({script:s => s.dispatchEvent(new Event('error'))});
  await assert.rejects(f.provider.exchangeAndIdentify(exchange), e => {
    assert.equal(e.message, 'HA authentication failed');
    assert.equal(e.cause, undefined);
    assert.ok(!String(e.stack).includes('secret'));
    return true;
  });
  assert.deepEqual(f.calls.map(c => c.url), ['https://ha.example.test/auth/token','https://ha.example.test/auth/revoke']);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(f.calls[1].options.body)), {token:tokens.refresh_token});
  assert.equal(f.sockets[0].closed, 1);
  assert.deepEqual(f.warnings, []);
});
test('identification timeout gets a separate bounded cleanup deadline even when revoke ignores abort', async () => {
  const {getEventListeners} = require('node:events');
  let tokenSignal, cleanupSignal, cleanupState;
  const f = fixture({timeoutMs:15,script:()=>{},fetchOverride:async (url,o) => {
    if (url.endsWith('/auth/token')) {
      tokenSignal = o.signal;
      return new Response(JSON.stringify(tokens),{headers:{'content-type':'application/json'}});
    }
    cleanupSignal = o.signal;
    cleanupState = {proofAborted:tokenSignal.aborted,cleanupAborted:cleanupSignal.aborted};
    return new Promise(()=>{});
  }});
  await assert.rejects(f.provider.exchangeAndIdentify(exchange), e => e.message === 'HA authentication failed' && e.cause === undefined && !String(e.stack).includes('secret'));
  assert.deepEqual(cleanupState, {proofAborted:true,cleanupAborted:false});
  assert.notEqual(cleanupSignal, tokenSignal);
  assert.equal(cleanupSignal.aborted, true);
  assertOneGrantCleanup(f);
  assert.deepEqual(f.warnings, ['HA refresh-token revocation unconfirmed']);
  assert.equal(f.sockets[0].closed, 1);
  for (const signal of [tokenSignal,cleanupSignal]) assert.equal(getEventListeners(signal,'abort').length, 0);
});
test('failed identification cleanup bounds and cancels a stalled revoke body', async () => {
  let cancelled = false, cleanupSignal, abortedAtDispatch;
  const f = fixture({timeoutMs:15,script:s=>s.message('bad synthetic-secret'),fetchOverride:async (url,o) => {
    if (url.endsWith('/auth/token')) return new Response(JSON.stringify(tokens),{headers:{'content-type':'application/json'}});
    cleanupSignal = o.signal;
    abortedAtDispatch = cleanupSignal.aborted;
    return new Response(new ReadableStream({cancel(){cancelled=true;}}));
  }});
  await assert.rejects(f.provider.exchangeAndIdentify(exchange), {message:'HA authentication failed'});
  assertOneGrantCleanup(f);
  assert.equal(cancelled, true);
  assert.equal(abortedAtDispatch, false);
  assert.equal(cleanupSignal.aborted, true);
  assert.deepEqual(f.warnings, ['HA refresh-token revocation unconfirmed']);
});
test('socket construction failure still cleans up once and a throwing warning sink cannot mask auth failure', async () => {
  const calls = [], warnings = [];
  const provider = createHAProvider({baseUrl:'https://ha.example.test',
    WebSocket:class {constructor(){throw new Error(tokens.access_token);}},
    fetch:async (url,options) => {
      calls.push({url,options});
      if (url.endsWith('/auth/token')) return new Response(JSON.stringify(tokens),{headers:{'content-type':'application/json'}});
      throw new Error(tokens.refresh_token);
    },
    onWarning:message=>{warnings.push(message);throw new Error(tokens.refresh_token);}
  });
  await assert.rejects(provider.exchangeAndIdentify(exchange), e => e.message === 'HA authentication failed' && e.cause === undefined && !String(e.stack).includes('secret'));
  assertOneGrantCleanup({calls});
  assert.deepEqual(warnings, ['HA refresh-token revocation unconfirmed']);
});
test('rejects malformed token fields before any websocket or revoke', async () => {
  for (const patch of [{access_token:null},{access_token:'x\n'},{access_token:'x'.repeat(8193)},{refresh_token:''},{refresh_token:null},{token_type:'Basic'},{expires_in:0},{expires_in:'1800'},{expires_in:1.2}]) {
    const f = fixture({token:{...tokens,...patch}});
    await assert.rejects(f.provider.exchangeAndIdentify(exchange), {message:'HA authentication failed'});
    assert.equal(f.sockets.length,0); assert.equal(f.calls.length,1);
  }
});
test('validates current-user shape and opaque subject, with non-null name fallback', async () => {
  for (const patch of [{id:''},{id:'x\n'},{id:'x'.repeat(257)},{is_admin:'yes'},{is_owner:null},{credentials:{}},{mfa_modules:null},{name:{raw:'secret'}},{name:'x\u0000'}]) {
    const f = fixture({result:{...user,...patch}});
    await assert.rejects(f.provider.exchangeAndIdentify(exchange),{message:'HA authentication failed'});
    assert.equal(f.sockets[0].closed,1); assertOneGrantCleanup(f);
  }
  for (const name of [null,'','   ']) {
    const f = fixture({result:{...user,name}});
    assert.equal((await f.provider.exchangeAndIdentify(exchange)).displayName,'Home Assistant user');
  }
});
test('token content-type, redirects and body limits fail closed without leaking provider errors', async () => {
  for (const response of [
    () => new Response('synthetic-secret',{status:302,headers:{location:'https://evil.test'}}),
    () => new Response(JSON.stringify(tokens),{headers:{'content-type':'text/plain'}}),
    () => new Response('x'.repeat(32769),{headers:{'content-type':'application/json'}}),
    () => new Response('{not json synthetic-secret',{headers:{'content-type':'application/json'}}),
    () => new Response(JSON.stringify(tokens),{headers:{'content-type':'application/json','content-length':'99999'}}),
    () => ({status:200,redirected:true,body:null,headers:new Headers()})
  ]) {
    const f = fixture({fetchOverride: async () => response()});
    await assert.rejects(f.provider.exchangeAndIdentify(exchange),{message:'HA authentication failed'});
    assert.equal(f.calls.length,1); assert.equal(f.sockets.length,0);
  }
});
test('fetch deadline aborts actual dispatch with no retry even if injected fetch ignores abort', async () => {
  let signal;
  const f = fixture({timeoutMs:15,fetchOverride:async (_u,o) => {signal=o.signal; return new Promise(() => {});}});
  await assert.rejects(f.provider.exchangeAndIdentify(exchange),{message:'HA authentication failed'});
  assert.equal(signal.aborted,true); assert.equal(f.calls.length,1); assert.equal(f.sockets.length,0);
});
test('invalid request fields cause zero dispatch', async () => {
  const f = fixture();
  for (const patch of [{code:''},{code:'x\n'},{code:'x'.repeat(1025)},{codeVerifier:'short'},{clientId:'https://a.test/#x'}]) await assert.rejects(f.provider.exchangeAndIdentify({...exchange,...patch}),/Invalid HA request/);
  assert.equal(f.calls.length,0);
});
test('protocol faults and early close terminate once without additional sends', async () => {
  for (const script of [s=>s.close(), s=>s.dispatchEvent(new Event('error')), s=>s.message('not json synthetic-secret'), s=>s.message({type:'auth_ok'}), s=>s.message({type:'auth_invalid',message:'synthetic-secret'}), s=>s.message({type:'auth_required'}), s=>s.message('x'.repeat(32769)), s=>{s.message({type:'auth_required',ha_version:'x'});s.message({type:'auth_ok',ha_version:'x'});s.message({type:'result',id:2,success:true,result:user});}, s=>{s.message({type:'auth_required',ha_version:'x'});s.message({type:'auth_required',ha_version:'x'});}, s=>{s.message({type:'auth_required',ha_version:'x'});s.message({type:'auth_invalid',message:'inactive synthetic-secret'});}]) {
    const f = fixture({script});
    await assert.rejects(f.provider.exchangeAndIdentify(exchange),{message:'HA authentication failed'});
    assertOneGrantCleanup(f); assert.ok(f.sockets[0].sent.length <= 2);
    assert.ok(f.sockets[0].closed >= 1);
  }
});
test('websocket deadline closes socket and late messages cannot dispatch', async () => {
  const f = fixture({timeoutMs:15,script:()=>{}});
  await assert.rejects(f.provider.exchangeAndIdentify(exchange),{message:'HA authentication failed'});
  const s=f.sockets[0]; assert.equal(s.closed,1);
  s.message({type:'auth_required',ha_version:'x'}); assert.equal(s.sent.length,0); assertOneGrantCleanup(f);
});
test('unconfirmed revoke warns safely once and still returns proven identity', async () => {
  const f = fixture({revokeStatus:500});
  const value=await f.provider.exchangeAndIdentify(exchange);
  assert.equal(value.refreshRevoked,false); assert.deepEqual(f.warnings,['HA refresh-token revocation unconfirmed']);
  assert.equal(f.calls.length,2); assert.equal(f.sockets[0].closed,1);
  assert.ok(!JSON.stringify([value,f.warnings]).includes('secret'));
});
test('streaming bodies are counted independent of content-length and cancelled on timeout', async () => {
  for (const mode of ['oversize','stall']) {
    let cancelled = false, signal;
    const f=fixture({timeoutMs:15,fetchOverride: async (_u,o) => {signal=o.signal; return new Response(new ReadableStream({start(c){if(mode==='oversize'){c.enqueue(new Uint8Array(20000));c.enqueue(new Uint8Array(20000));}},cancel(){cancelled=true;}}),{headers:{'content-type':'application/json','content-length':'1'}});}});
    await assert.rejects(f.provider.exchangeAndIdentify(exchange),{message:'HA authentication failed'});
    assert.equal(cancelled,true); assert.equal(signal.aborted,true); assert.equal(f.calls.length,1);
  }
});
test('revoke deadline aborts its sole request, warns once, and leaks neither token nor cause', async () => {
  let signal;
  const f=fixture({timeoutMs:20,fetchOverride:async (url,o)=>{
    if(url.endsWith('/auth/token')) return new Response(JSON.stringify(tokens),{headers:{'content-type':'application/json'}});
    signal=o.signal; return new Promise(()=>{});
  }});
  const value=await f.provider.exchangeAndIdentify(exchange);
  assert.equal(value.refreshRevoked,false);assert.equal(signal.aborted,true);assert.equal(f.calls.length,2);assert.equal(f.warnings.length,1);
});
test('terminal websocket success removes listeners and ignores duplicated late protocol', async () => {
  const {getEventListeners}=require('node:events');
  const f=fixture();await f.provider.exchangeAndIdentify(exchange);
  const s=f.sockets[0];
  for(const type of ['message','error','close']) assert.equal(getEventListeners(s,type).length,0);
  for(const c of f.calls) assert.equal(getEventListeners(c.options.signal,'abort').length,0);
  s.message({type:'auth_ok',ha_version:'x'});s.message({id:1,type:'result',success:true,result:user});
  assert.equal(s.sent.length,2);assert.equal(f.calls.length,2);assert.equal(s.closed,1);
});
test('user result rejects null, arrays, nested malformed metadata and unsafe names', async () => {
  for (const result of [null,[],{...user,name:'x'.repeat(257)},{...user,credentials:[null]},{...user,mfa_modules:[{id:'totp',name:'TOTP',enabled:'yes'}]}]) {
    const f=fixture({result});await assert.rejects(f.provider.exchangeAndIdentify(exchange),{message:'HA authentication failed'});assertOneGrantCleanup(f);
  }
});
test('configured origin rejects non-root paths even when URL normalization hides them', () => {
  for(const baseUrl of ['https://ha.example.test/x/..','https://ha.example.test/%2e','https://ha.example.test/./']) assert.throws(()=>createHAProvider({baseUrl}),/Invalid HA configuration/);
});
test('non-empty or oversized revoke body is unconfirmed, never retried', async () => {
  for(const body of ['unexpected','x'.repeat(1025)]) {
    const f=fixture({fetchOverride:async url => new Response(url.endsWith('/auth/token')?JSON.stringify(tokens):body,{headers:{'content-type':'application/json'}})});
    assert.equal((await f.provider.exchangeAndIdentify(exchange)).refreshRevoked,false);
    assert.equal(f.calls.length,2);assert.equal(f.warnings.length,1);
  }
});
test('current-user protocol failures are rejected after exactly one auth and user command', async () => {
  for (const reply of [{type:'result',id:1,success:false,error:{message:'synthetic-secret'}},{type:'result',id:'1',success:true,result:user},{type:'event',id:1,result:user},{type:'auth_invalid',message:'User not active synthetic-secret'}]) {
    const f=fixture({script:s=>{s.message({type:'auth_required',ha_version:'x'});s.message({type:'auth_ok',ha_version:'x'});s.message(reply);}});
    await assert.rejects(f.provider.exchangeAndIdentify(exchange),{message:'HA authentication failed'});
    assert.deepEqual(f.sockets[0].sent,[{type:'auth',access_token:tokens.access_token},{type:'auth/current_user',id:1}]);assert.equal(f.sockets[0].closed,1);assertOneGrantCleanup(f);
  }
});
test('network rejection is sanitized without retries or retained error causes', async () => {
  const f=fixture({fetchOverride:async()=>{throw new Error('synthetic-access-secret');}});
  await assert.rejects(f.provider.exchangeAndIdentify(exchange),e=>e.message==='HA authentication failed' && e.cause===undefined && !JSON.stringify(e).includes('secret'));
  assert.equal(f.calls.length,1);assert.equal(f.sockets.length,0);
});
const verifier = 'synthetic-atlasso-pkce-verifier-0123456789-ABCDE';
const challenge = createHash('sha256').update(verifier).digest('base64url');
const params = { clientId: 'https://app.example.test/', redirectUri: 'https://app.example.test/auth/ha/callback', state: 'synthetic-state', codeChallenge: challenge };
test('configuration and authorization inputs fail closed before transport', () => {
  for (const baseUrl of ['http://ha.example.test', 'https://u:p@ha.example.test', 'https://ha.example.test/x', 'https://ha.example.test/?x', 'https://ha.example.test/#x', 'https://ha.example.test/?', 'https://ha.example.test/#']) {
    assert.throws(() => createHAProvider({ baseUrl }), /Invalid HA configuration/);
  }
  assert.doesNotThrow(() => createHAProvider({ baseUrl: 'http://127.0.0.1:8123/', allowInsecureLoopback: true }));
  assert.throws(() => createHAProvider({ baseUrl: 'http://192.168.1.2', allowInsecureLoopback: true }));
  const p = createHAProvider({ baseUrl: 'https://ha.example.test' });
  for (const patch of [{state:''}, {state:'x\n'}, {codeChallenge:'x'}, {codeChallenge:'+'.repeat(43)}, {clientId:'javascript:bad'}, {redirectUri:'/callback'}, {redirectUri:'https://u:p@app.example.test/cb'}, {redirectUri:'https://app.example.test/cb#f'}]) {
    assert.throws(() => p.authorizationUrl({...params,...patch}), /Invalid HA request/);
  }
});
test('authorization uses fixed endpoint, explicit callback and matching S256', () => {
  assert.equal(typeof createHAProvider, 'function');
  const p = createHAProvider({ baseUrl: 'https://ha.example.test/' });
  const u = new URL(p.authorizationUrl(params));
  assert.equal(u.origin + u.pathname, 'https://ha.example.test/auth/authorize');
  assert.deepEqual(Object.fromEntries(u.searchParams), { client_id: params.clientId, redirect_uri: params.redirectUri, state: params.state, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' });
});
