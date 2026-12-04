'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const auth = require('./auth');
function response() {
  return { headers: {}, statusCode: 200, setHeader(k,v) { this.headers[k] = v; },
    getHeader(k) { return this.headers[k]; }, status(n) { this.statusCode=n; return this; },
    send(v) { this.body=v; return this; }, json(v) { this.body=v; return this; },
    redirect(v) { this.location=v; return this; } };
}
const request = (query={}, cookie='') => ({ query, headers: { cookie }, originalUrl:'/api/items' });
function fixture(options={}) {
  let time=1000; const exchanges=[]; const authorizations=[];
  const profile={id:'workos_fixture',email:'fixture@example.invalid',emailVerified:true};
  const db={ async query(sql) {
    if (sql.includes('space_invitations')) return { rows:[] };
    return {rows:[{id:'local_fixture',email:profile.email}]};
  }};
  const provider={userManagement:{ getAuthorizationUrl(o) { authorizations.push(o); return 'https://provider.invalid/login'; },
    async authenticateWithCode(o) { exchanges.push(o); return {user:profile}; } }};
  const instance=auth.createAuth({ env:{WORKOS_CLIENT_ID:'client_fixture',WORKOS_API_KEY:'fake', APP_URL:'https://app.invalid'},
    getWorkOS:()=>provider, now:()=>time, ...options });
  return {instance,db,profile,exchanges,authorizations,advance(n){time+=n;}, async login(returnTo='/items') {
    const res=response(); await instance.loginHandler(request({provider:'authkit',returnTo}),res);
    const cookies=[res.getHeader('Set-Cookie')].flat();
    return {state:authorizations.at(-1).state,cookie:cookies.map(c=>c.split(';')[0]).join('; '),res};
  }};
}
test('browser-bound state denies foreign browser, then succeeds with PKCE and cannot replay', async () => {
  const f=fixture(); const login=await f.login(); const handler=await f.instance.callbackHandler(f.db);
  const bad=response(); await handler(request({code:'fake',state:login.state}),bad);
  assert.equal(bad.statusCode,400); assert.equal(f.exchanges.length,0);
  const good=response(); await handler(request({code:'fake',state:login.state},login.cookie),good);
  assert.equal(good.location,'/items'); assert.equal(f.exchanges.length,1);
  assert.equal(f.authorizations[0].codeChallengeMethod,'S256');
  assert.equal(require('node:crypto').createHash('sha256').update(f.exchanges[0].codeVerifier).digest('base64url'),f.authorizations[0].codeChallenge);
  const replay=response(); await handler(request({code:'fake',state:login.state},login.cookie),replay);
  assert.equal(replay.statusCode,400); assert.equal(f.exchanges.length,1);
});
test('sessions expire on the server at the hard deadline', async () => {
  const f=fixture(); const res=response(); f.instance.setSessionCookie(res,'local_fixture');
  const cookie=[res.getHeader('Set-Cookie')].flat().map(c=>c.split(';')[0]).join('; ');
  let admitted=0; const middleware=f.instance.authMiddleware(f.db);
  await middleware(request({},cookie),response(),()=>admitted++); assert.equal(admitted,1);
  f.advance(604800000);
  const denied=response(); await middleware(request({},cookie),denied,()=>admitted++);
  assert.equal(denied.statusCode,401); assert.equal(admitted,1);
});
test('logout revokes retained cookie server-side', async () => {
  const f=fixture(); const res=response(); f.instance.setSessionCookie(res,'local_fixture');
  const cookie=res.getHeader('Set-Cookie')[0].split(';')[0];
  f.instance.logoutHandler(request({},cookie),response());
  let admitted=0;
  const denied=response(); await f.instance.authMiddleware(f.db)(request({},cookie),denied,()=>admitted++);
  assert.equal(admitted,0); assert.equal(denied.statusCode,401);
});
test('session and OAuth cookies are Secure by default; HTTP preview is explicit loopback only', async () => {
  const f=fixture(); const login=await f.login();
  assert.match(login.res.getHeader('Set-Cookie').join(';'),/; Secure/);
  const res=response(); f.instance.setSessionCookie(res,'local_fixture');
  assert.match(res.getHeader('Set-Cookie').join(';'),/; Secure/);
  f.instance.clearSessionCookie(res); assert.match(res.getHeader('Set-Cookie').join(';'),/; Secure/);
  const preview=fixture({env:{APP_URL:'http://localhost:3008',AUTH_COOKIE_SECURE:'false',WORKOS_CLIENT_ID:'fake'}});
  const local=response(); preview.instance.setSessionCookie(local,'local_fixture');
  assert.doesNotMatch(local.getHeader('Set-Cookie').join(';'),/; Secure/);
  assert.throws(()=>fixture({env:{APP_URL:'https://app.invalid',AUTH_COOKIE_SECURE:'false'}}),/loopback/i);
});
test('verified provider email is transient session identity and unverified users never autoaccept', async () => {
  for (const verified of [true,false,undefined]) {
    const f=fixture(); f.profile.emailVerified=verified;
    let invitationReads=0; const query=f.db.query;
    f.db.query=async (sql,...args)=> {if(sql.includes('space_invitations')) invitationReads++; return query(sql,...args);};
    const login=await f.login(); const res=response();
    await (await f.instance.callbackHandler(f.db))(request({state:login.state,code:'fake'},login.cookie),res);
    const cookie=res.getHeader('Set-Cookie').find(c=>c.startsWith('atlasso_session=')).split(';')[0];
    const req=request({},cookie); let admitted=0;
    await f.instance.authMiddleware(f.db)(req,response(),()=>admitted++);
    assert.equal(admitted,1); assert.equal(req.user.email_verified,verified===true);
    assert.equal(invitationReads,verified===true?1:0);
    // An email changed in local storage must not inherit an old verification claim.
    f.db.query=async()=>({rows:[{id:'local_fixture',email:'changed@example.invalid'}]});
    const changed=request({},cookie); await f.instance.authMiddleware(f.db)(changed,response(),()=>{});
    assert.equal(changed.user.email_verified,false);
  }
});
test('returnTo rejects cross-origin, ambiguous, malformed and non-string paths', async () => {
  for (const path of ['//evil.invalid','/\\evil.invalid','https://evil.invalid','/%2f%2fevil.invalid','/%ZZ','/a%0d%0aLocation:evil', ['/items']]) {
    const f=fixture(); const login=await f.login(path); const res=response();
    await (await f.instance.callbackHandler(f.db))(request({state:login.state,code:'fake'},login.cookie),res);
    assert.equal(res.location,'/',String(path));
  }
});
for (const path of ['/a/..//evil.invalid/path', '/%2e//evil.invalid/path', '/.//evil.invalid/path']) {
  test(`callback rejects returnTo normalized into a network-path redirect: ${path}`, async () => {
    const f=fixture(); const login=await f.login(path); const res=response();
    await (await f.instance.callbackHandler(f.db))(request({state:login.state,code:'fake'},login.cookie),res);
    assert.equal(f.exchanges.length,1, 'exercise a legitimate authenticated callback');
    assert.equal(res.location,'/');
  });
}
test('provider failure never reflects attacker markup or private error details', async () => {
  let state; const g=fixture({getWorkOS:()=>({userManagement:{getAuthorizationUrl(o){state=o.state; return 'https://provider.invalid';},
    async authenticateWithCode(){throw new Error('<img src=x onerror=alert(1)>SECRET_FIXTURE');}}})});
  const res=response(); await g.instance.loginHandler(request({provider:'authkit'}),res);
  const callback=response(); await (await g.instance.callbackHandler(g.db))(request({state,code:'fake'},res.getHeader('Set-Cookie')[0].split(';')[0]),callback);
  assert.equal(callback.statusCode,500); assert.doesNotMatch(callback.body,/<img|SECRET_FIXTURE/);
});
test('session capacity evicts oldest while retaining the newest record', async () => {
  const f=fixture({maxSessions:2}); const cookies=[];
  for(let i=0;i<3;i++){const res=response(); f.instance.setSessionCookie(res,'local_fixture'); cookies.push(res.getHeader('Set-Cookie')[0].split(';')[0]);}
  const denied=response(); let admitted=0;
  await f.instance.authMiddleware(f.db)(request({},cookies[0]),denied,()=>admitted++);
  assert.equal(admitted,0); assert.equal(denied.statusCode,401);
  await f.instance.authMiddleware(f.db)(request({},cookies[2]),response(),()=>admitted++);
  assert.equal(admitted,1);
});
test('OAuth pending capacity evicts oldest before exchange', async () => {
  const f=fixture({maxPending:2}); const old=await f.login(); await f.login(); await f.login();
  const denied=response(); await (await f.instance.callbackHandler(f.db))(request({state:old.state,code:'fake'},old.cookie),denied);
  assert.equal(denied.statusCode,400); assert.equal(f.exchanges.length,0);
});
test('revocation or expiry during DB lookup cannot admit an in-flight request', async () => {
  for(const action of ['revoke','expire']) {
    const f=fixture(); const res=response(); f.instance.setSessionCookie(res,'local_fixture');
    const cookie=res.getHeader('Set-Cookie')[0].split(';')[0]; let release;
    f.db.query=()=>new Promise(resolve=>{release=resolve;}); let admitted=0; const out=response();
    const pending=f.instance.authMiddleware(f.db)(request({},cookie),out,()=>admitted++);
    if(action==='revoke') f.instance.logoutHandler(request({},cookie),response()); else f.advance(604800000);
    release({rows:[{id:'local_fixture',email:'fixture@example.invalid'}]}); await pending;
    assert.equal(admitted,0); assert.equal(out.statusCode,401);
  }
});
test('callback rejects non-scalar code before exchange', async () => {
  const f=fixture(); const login=await f.login(); const out=response();
  await (await f.instance.callbackHandler(f.db))(request({state:login.state,code:['fake']},login.cookie),out);
  assert.equal(out.statusCode,400); assert.equal(f.exchanges.length,0);
});
test('anonymous, forged, legacy-signed, malformed and duplicate cookies deny without DB work', async () => {
  const f=fixture(); let calls=0; f.db.query=async()=>{calls++;return {rows:[]};};
  for(const cookie of ['', 'atlasso_session=local_fixture','atlasso_session=%ZZ','atlasso_session=s%3Aforged.signature','atlasso_session=a; atlasso_session=b']) {
    const out=response(); let admitted=0;
    await f.instance.authMiddleware(f.db)(request({},cookie),out,()=>admitted++);
    assert.equal(admitted,0); assert.equal(out.statusCode,401);
  }
  assert.equal(calls,0);
});
test('OAuth hard expiry and malformed browser cookie deny before exchange', async () => {
  for(const mode of ['expired','malformed','duplicate']) {
    const f=fixture(); const login=await f.login(); let cookie=login.cookie;
    if(mode==='expired') f.advance(300000);
    if(mode==='malformed') cookie='atlasso_oauth=%ZZ';
    if(mode==='duplicate') cookie+='; '+cookie;
    const out=response(); await (await f.instance.callbackHandler(f.db))(request({state:login.state,code:'fake'},cookie),out);
    assert.equal(out.statusCode,400); assert.equal(f.exchanges.length,0);
  }
});
test('installed WorkOS SDK serializes the PKCE S256 authorization contract without network', () => {
  const {WorkOS}=require('@workos-inc/node'); const sdk=new WorkOS('sk_test_fixture');
  const url=new URL(sdk.userManagement.getAuthorizationUrl({clientId:'client_fixture',redirectUri:'https://app.invalid/auth/callback',provider:'authkit',state:'state_fixture',codeChallenge:'challenge_fixture',codeChallengeMethod:'S256'}));
  assert.equal(url.searchParams.get('state'),'state_fixture');
  assert.equal(url.searchParams.get('code_challenge'),'challenge_fixture');
  assert.equal(url.searchParams.get('code_challenge_method'),'S256');
});
test('verified autoaccept binds the invitation update to the verified email', async () => {
  const f=fixture(); const updates=[]; let memberships=0;
  const query=f.db.query; f.db.query=async(sql,...args)=> sql.includes('SELECT token FROM space_invitations')?{rows:[{token:'invite_fixture'}]}:query(sql,...args);
  f.db.transaction=async run=>run({async query(sql,params){
    if(sql.includes('UPDATE space_invitations')){ updates.push({sql,params}); return {rows:[{space_id:'space_fixture'}]}; }
    if(sql.includes('INSERT INTO space_members')) memberships++;
    return {rows:[]};
  }});
  const login=await f.login(); const out=response();
  await (await f.instance.callbackHandler(f.db))(request({state:login.state,code:'fake'},login.cookie),out);
  assert.equal(out.location,'/items'); assert.equal(updates.length,1); assert.equal(memberships,1);
  assert.match(updates[0].sql,/lower\(invitee_email\) = lower\(\$3\)/);
  assert.equal(updates[0].params[2],f.profile.email);
});
test('concurrent callbacks exchange a state only once', async () => {
  const f=fixture(); const login=await f.login(); const handler=await f.instance.callbackHandler(f.db);
  const a=response(),b=response();
  await Promise.all([handler(request({state:login.state,code:'fake'},login.cookie),a),handler(request({state:login.state,code:'fake'},login.cookie),b)]);
  assert.equal(f.exchanges.length,1); assert.equal(a.location,'/items'); assert.equal(b.statusCode,400);
});
test('default callback denies unsolicited code before provider or DB work', async () => {
  const handler = await auth.callbackHandler({ query() { assert.fail('DB reached'); } });
  const res=response(); await handler(request({code:'unsolicited'}),res);
  assert.equal(res.statusCode,400);
});
