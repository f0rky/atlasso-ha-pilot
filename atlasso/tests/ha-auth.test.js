'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAuth } = require('../auth');
function response() { return { headers: {}, statusCode: 200, setHeader(k,v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; }, status(code) { this.statusCode=code; return this; }, json(body) { this.body=body; return this; }, send(body) { this.body=body; return this; }, redirect(target) { this.location=target; return this; } }; }
function cookie(res, name) { return [].concat(res.getHeader('Set-Cookie') || []).find(value => value.startsWith(name + '='))?.split(';')[0]; }
function fixture(options={}) {
  let time=1000; const authorize=[], exchanges=[], identities=[];
  const user={id:'ha_local_fixture',display_name:'Fixture Person',email:null};
  const db={async query(){return {rows:[user]};}};
  const haProvider={authorizationUrl(input){authorize.push(input);return 'https://ha.example.test/auth/authorize?state='+input.state;},async exchangeAndIdentify(input){exchanges.push(input);return {subject:'ha_subject_fixture',displayName:user.display_name,expiresIn:1800,refreshRevoked:true};}};
  const identityStore={async resolveIdentity(_db,input){identities.push(input);return {user,identity:{id:'ha_identity_fixture'}};}};
  const instance=createAuth({now:()=>time,haConnection:{origin:'https://ha.example.test',issuer:'home-assistant:fixture-connection'},haProvider,identityStore,...options,env:{ATLASSO_EDITION:'selfhosted',HA_URL:'https://ha.example.test',APP_URL:'https://app.example.test',...options.env}});
  return {instance,db,authorize,exchanges,identities,advance(ms){time+=ms;},async login(){const res=response();await instance.haLoginHandler({query:{returnTo:'/items.html?type=plant'},headers:{}},res);return {res,state:authorize.at(-1).state,cookie:cookie(res,'atlasso_ha_oauth')};}};
}

test('HA OAuth is browser-bound and one-shot, then issues a short local session for the durable identity', async () => {
  const f=fixture(); const attempt=await f.login();
  assert.equal(f.authorize[0].clientId,'https://app.example.test/');
  assert.equal(f.authorize[0].redirectUri,'https://app.example.test/auth/ha/callback');
  assert.equal(f.authorize[0].codeChallenge.length,43);
  const handler=await f.instance.haCallbackHandler(f.db);
  const denied=response();await handler({query:{state:attempt.state,code:'synthetic'},headers:{}},denied);assert.equal(denied.statusCode,400);assert.equal(f.exchanges.length,0);
  const res=response();await handler({query:{state:attempt.state,code:'synthetic'},headers:{cookie:attempt.cookie}},res);
  assert.equal(res.location,'/items.html?type=plant');assert.equal(f.exchanges.length,1);assert.equal(f.identities[0].provider,'home_assistant');assert.equal(f.identities[0].issuer,'home-assistant:fixture-connection');assert.equal(f.identities[0].subject,'ha_subject_fixture');
  const session=cookie(res,'atlasso_session');assert.ok(session);assert.ok(!session.includes('ha_subject_fixture'));
  const request={headers:{cookie:session},originalUrl:'/api/items'};let admitted=0;await f.instance.authMiddleware(f.db)(request,response(),()=>admitted++);assert.equal(admitted,1);assert.equal(request.user.email_verified,false);assert.equal(request.authProvider,'home_assistant');
  const replay=response();await handler({query:{state:attempt.state,code:'synthetic'},headers:{cookie:attempt.cookie}},replay);assert.equal(replay.statusCode,400);assert.equal(f.exchanges.length,1);
  f.advance(1800000);const expired=response();await f.instance.authMiddleware(f.db)(request,expired,()=>admitted++);assert.equal(expired.statusCode,401);assert.equal(admitted,1);
});

test('HA login lifetime includes provider identification/revocation and identity storage delay', async () => {
  let time=1000;
  const user={id:'durable-ha',email:null};
  const f=fixture({now:()=>time,
    haProvider:{authorizationUrl:input=>'https://ha.example.test/auth?state='+input.state,async exchangeAndIdentify(){time+=7000;return {subject:'proved',expiresIn:3600};}},
    identityStore:{async resolveIdentity(){time+=5000;return {user,identity:{id:'linked-ha'}};}}});
  const start=response();f.instance.haLoginHandler({query:{},headers:{}},start);
  const state=new URL(start.location).searchParams.get('state');
  const res=response();await(await f.instance.haCallbackHandler(f.db))({query:{state,code:'synthetic'},headers:{cookie:cookie(start,'atlasso_ha_oauth')}},res);
  assert.equal(res.location,'/');
  assert.match([].concat(res.getHeader('Set-Cookie')).find(c=>c.startsWith('atlasso_session=')),/Max-Age=1788;/);
  time=1801000;
  const denied=response();let admitted=0;await f.instance.authMiddleware(f.db)({headers:{cookie:cookie(res,'atlasso_session')},originalUrl:'/api/items'},denied,()=>admitted++);
  assert.equal(admitted,0);assert.equal(denied.statusCode,401);
});

for (const delay of [1001,2000]) test(`HA short lifetime refuses a cookie with less than one second remaining after ${delay}ms storage`, async () => {
  let time=1000;
  const f=fixture({now:()=>time,
    haProvider:{authorizationUrl:input=>'https://ha.example.test/auth?state='+input.state,async exchangeAndIdentify(){return {subject:'proved',expiresIn:2};}},
    identityStore:{async resolveIdentity(){time+=delay;return {user:{id:'durable-ha'},identity:{id:'linked-ha'}};}}});
  const start=response();f.instance.haLoginHandler({query:{},headers:{}},start);
  const res=response();await(await f.instance.haCallbackHandler(f.db))({query:{state:new URL(start.location).searchParams.get('state'),code:'synthetic'},headers:{cookie:cookie(start,'atlasso_ha_oauth')}},res);
  assert.equal(res.statusCode,500);assert.equal(cookie(res,'atlasso_session'),undefined);assert.equal(res.location,undefined);
});

test('HA hard deadline cannot drift during synchronous session issuance', async () => {
  let time=1000,exchangeStart;
  const f=fixture({now:()=>time++,haProvider:{authorizationUrl:input=>'https://ha.example.test/auth?state='+input.state,async exchangeAndIdentify(){exchangeStart=time-1;return {subject:'proved',expiresIn:2};}}});
  const start=response();f.instance.haLoginHandler({query:{},headers:{}},start);
  const res=response();await(await f.instance.haCallbackHandler(f.db))({query:{state:new URL(start.location).searchParams.get('state'),code:'synthetic'},headers:{cookie:cookie(start,'atlasso_ha_oauth')}},res);
  assert.equal(res.location,'/');assert.ok(cookie(res,'atlasso_session'));
  time=exchangeStart+2000;
  const denied=response();let admitted=0;await f.instance.authMiddleware(f.db)({headers:{cookie:cookie(res,'atlasso_session')},originalUrl:'/api/items'},denied,()=>admitted++);
  assert.equal(admitted,0,'issuance extended hard deadline');assert.equal(denied.statusCode,401);
});

test('HA-only mode refuses WorkOS dispatch and hosted mode refuses HA login', async () => {
  const f=fixture();const denied=response();await f.instance.loginHandler({query:{provider:'authkit'},headers:{}},denied);assert.equal(denied.statusCode,404);
  const hosted=createAuth({env:{APP_URL:'https://app.example.test'}});const res=response();await hosted.haLoginHandler({query:{},headers:{}},res);assert.equal(res.statusCode,404);
});

test('login choices expose HA in HA-only mode and optional WorkOS only when enabled', () => {
  const only=fixture();const res=response();only.instance.loginHandler({query:{returnTo:'/settings.html'},headers:{}},res);
  assert.equal(res.statusCode,200);assert.match(res.body,/provider=home_assistant/);assert.match(res.body,/Home Assistant/);assert.doesNotMatch(res.body,/provider=(GoogleOAuth|authkit)/);
  const hybrid=fixture({env:{ATLASSO_AUTH_PROVIDERS:'home_assistant,workos',WORKOS_CLIENT_ID:'fixture'}});const both=response();hybrid.instance.loginHandler({query:{},headers:{}},both);
  assert.match(both.body,/provider=home_assistant/);assert.match(both.body,/provider=authkit/);
  const hosted=createAuth({env:{APP_URL:'https://app.example.test',WORKOS_CLIENT_ID:'fixture'}});const legacy=response();hosted.loginHandler({query:{},headers:{}},legacy);
  assert.match(legacy.body,/provider=GoogleOAuth/);assert.match(legacy.body,/provider=authkit/);assert.doesNotMatch(legacy.body,/provider=home_assistant/);
});

function ingressRequest(subject='ha_subject_fixture') {
  let handler, request;
  require('../ha-ingress').createIngressListener(req=>{request=req;},{createServer:callback=>{handler=callback;return{};}});
  handler({method:'GET',url:'/',originalUrl:'/api/items',headers:{'x-ingress-path':'/api/hassio_ingress/TOKEN','x-remote-user-id':subject,'x-remote-user-display-name':'Fixture Person','x-remote-user-groups':'system-admin'},socket:{remoteAddress:'172.30.32.2'}},response());
  return request;
}
test('trusted ingress provisions the durable HA account but never turns HA admin into app owner', async () => {
  const f=fixture();const req=ingressRequest();let admitted=0;
  await f.instance.authMiddleware(f.db)(req,response(),()=>admitted++);
  assert.equal(admitted,1);assert.equal(req.user.id,'ha_local_fixture');assert.equal(req.user.email_verified,false);assert.equal(req.user.role,undefined);
  assert.equal(f.identities[0].provider,'home_assistant');assert.equal(f.identities[0].subject,'ha_subject_fixture');
  // Build another genuine admitted request without identity; headers cannot create a default owner.
  let raw,missing;require('../ha-ingress').createIngressListener(r=>{missing=r;},{createServer:callback=>{raw=callback;return{};}});
  raw({method:'GET',url:'/',originalUrl:'/api/items',headers:{'x-ingress-path':'/api/hassio_ingress/TOKEN'},socket:{remoteAddress:'172.30.32.2'}},response());
  const noIdentity=response();await f.instance.authMiddleware(f.db)(missing,noIdentity,()=>admitted++);assert.equal(noIdentity.statusCode,401);assert.equal(admitted,1);
});
test('public identity headers and even admitted HA transport cannot bypass hosted policy', async () => {
  let queries=0;const db={async query(){queries++;return{rows:[]};}};const f=fixture();const spoof={originalUrl:'/api/items',headers:{'x-remote-user-id':'ha_subject_fixture','x-ingress-path':'/api/hassio_ingress/TOKEN'},socket:{remoteAddress:'172.30.32.2'}};
  const denied=response();await f.instance.authMiddleware(db)(spoof,denied,()=>assert.fail('public header admitted'));assert.equal(denied.statusCode,401);assert.equal(queries,0);
  const hosted=createAuth({env:{APP_URL:'https://app.example.test'}});const responseHosted=response();await hosted.authMiddleware(db)(ingressRequest(),responseHosted,()=>assert.fail('hosted accepted HA'));assert.equal(responseHosted.statusCode,401);assert.equal(queries,0);
});

test('HA sessions stop authorizing when their linked identity is removed', async () => {
  const f=fixture();const attempt=await f.login();const res=response();await (await f.instance.haCallbackHandler(f.db))({query:{state:attempt.state,code:'synthetic'},headers:{cookie:attempt.cookie}},res);
  const session=cookie(res,'atlasso_session');let queriedIdentity=false;
  f.db.query=async sql=>{if(sql.includes('auth_identities')){queriedIdentity=true;return {rows:[]};}return{rows:[{id:'ha_local_fixture',email:null}]};};
  let admitted=0;const denied=response();await f.instance.authMiddleware(f.db)({originalUrl:'/api/items',headers:{cookie:session}},denied,()=>admitted++);
  assert.equal(admitted,0);assert.equal(denied.statusCode,401);assert.equal(queriedIdentity,true);
});
test('disabled WorkOS callback never consumes HA pending state', async () => {
  const f=fixture();const attempt=await f.login();const denied=response();await (await f.instance.callbackHandler(f.db))({query:{state:attempt.state,code:'synthetic'},headers:{cookie:attempt.cookie.replace('atlasso_ha_oauth=','atlasso_oauth=')}},denied);assert.equal(denied.statusCode,404);assert.equal(f.exchanges.length,0);
  const valid=response();await (await f.instance.haCallbackHandler(f.db))({query:{state:attempt.state,code:'synthetic'},headers:{cookie:attempt.cookie}},valid);assert.equal(valid.location,'/items.html?type=plant');
});

test('optional WorkOS in self-hosted hybrid mode uses the same durable identity repository', async () => {
  const workos=[];const profile={id:'workos_subject_fixture',email:'fixture@example.invalid',emailVerified:false,firstName:'Fixture',lastName:'Person'};
  const provider={userManagement:{getAuthorizationUrl(input){workos.push(input);return 'https://workos.example.test/login';},async authenticateWithCode(){return{user:profile};}}};
  const f=fixture({env:{ATLASSO_AUTH_PROVIDERS:'home_assistant,workos',WORKOS_CLIENT_ID:'client_fixture',WORKOS_API_KEY:'synthetic'},getWorkOS:()=>provider});
  const start=response();await f.instance.loginHandler({query:{provider:'authkit'},headers:{}},start);
  const res=response();await (await f.instance.callbackHandler(f.db))({query:{state:workos[0].state,code:'synthetic'},headers:{cookie:cookie(start,'atlasso_oauth')}},res);
  assert.equal(res.statusCode,200);assert.equal(f.identities.length,1);assert.equal(f.identities[0].provider,'workos');assert.equal(f.identities[0].issuer,'workos');assert.equal(f.identities[0].subject,profile.id);
  const req={originalUrl:'/api/items',headers:{cookie:cookie(res,'atlasso_session')}};
  let admitted=0;await f.instance.authMiddleware(f.db)(req,response(),()=>admitted++);assert.equal(admitted,1);assert.equal(req.user.email,null);assert.equal(req.user.email_verified,false);
});

test('existing HA-first linked account uses fresh verified WorkOS email for session attribution and invite discovery without profile writes', async () => {
  const user={id:'00000000-0000-4000-8000-000000000001',email:null,display_name:'Original HA name'};
  const original={...user},queries=[],authorization=[];
  const identity={id:'00000000-0000-4000-8000-000000000002',user_id:user.id,provider:'workos',issuer:'workos',subject:'linked-workos'};
  const db={async transaction(fn){return fn(this);},async query(sql,params){
    queries.push({sql,params});
    if(sql.includes('pg_advisory_xact_lock'))return {rows:[]};
    if(sql.startsWith('SELECT * FROM auth_identities'))return {rows:[identity]};
    if(sql.startsWith('SELECT * FROM users')||sql.startsWith('UPDATE users SET last_seen_at'))return {rows:[user]};
    if(sql.includes('SELECT token FROM space_invitations'))return {rows:[{token:'addressed-fixture'}]};
    if(sql.includes('UPDATE space_invitations'))return {rows:[{space_id:'space-fixture'}]};
    if(sql.includes('INSERT INTO space_members'))return {rows:[]};
    assert.fail('Unexpected SQL: '+sql);
  }};
  const profile={id:identity.subject,email:'Verified@Example.Invalid',emailVerified:true,firstName:'New WorkOS name'};
  const workos={userManagement:{getAuthorizationUrl(input){authorization.push(input);return 'https://workos.example.test/login';},async authenticateWithCode(){return {user:profile};}}};
  const f=fixture({identityStore:require('../identity-store'),getWorkOS:()=>workos,env:{ATLASSO_AUTH_PROVIDERS:'home_assistant,workos',WORKOS_CLIENT_ID:'fixture'}});
  const start=response();f.instance.loginHandler({query:{provider:'authkit'},headers:{}},start);
  const res=response();await(await f.instance.callbackHandler(db))({query:{state:authorization[0].state,code:'synthetic'},headers:{cookie:cookie(start,'atlasso_oauth')}},res);
  assert.equal(res.location,'/');
  const req={headers:{cookie:cookie(res,'atlasso_session')},originalUrl:'/api/items'};let admitted=0;
  await f.instance.authMiddleware(db)(req,response(),()=>admitted++);
  assert.equal(admitted,1);assert.equal(req.user.id,user.id);assert.equal(req.user.email,'verified@example.invalid');assert.equal(req.user.email_verified,true);
  assert.deepEqual(queries.find(q=>q.sql.includes('SELECT token FROM space_invitations')).params,[profile.email]);
  assert.deepEqual(queries.find(q=>q.sql.includes('UPDATE space_invitations')).params,[user.id,'addressed-fixture',profile.email]);
  assert.deepEqual(queries.find(q=>q.sql.includes('INSERT INTO space_members')).params,['space-fixture',user.id]);
  assert.deepEqual(user,original);assert.equal(queries.some(q=>/UPDATE users SET (email|display_name)|INSERT INTO users/.test(q.sql)),false);
});

test('hybrid unverified WorkOS, direct HA and ingress never inherit account email or cross-provider verified snapshots', async () => {
  const user={id:'ha_local_fixture',email:'database@example.invalid'};
  const f=fixture({identityStore:{async resolveIdentity(){return {user,identity:{id:'ha_identity_fixture'}};}},env:{ATLASSO_AUTH_PROVIDERS:'home_assistant,workos',WORKOS_CLIENT_ID:'fixture'}});
  const db={async query(){return {rows:[user]};}};
  for(const identity of [
    {provider:'workos',email:'unverified@example.invalid',emailVerified:false},
    {provider:'home_assistant',email:'verified@example.invalid',emailVerified:true},
    {provider:'workos',email:['database@example.invalid'],emailVerified:true}
  ]){
    const res=response();f.instance.setSessionCookie(res,user.id,{...identity,identityId:'ha_identity_fixture'});
    const req={headers:{cookie:cookie(res,'atlasso_session')},originalUrl:'/api/items'};let admitted=0;
    await f.instance.authMiddleware(db)(req,response(),()=>admitted++);
    assert.equal(admitted,1);assert.equal(req.user.email_verified,false);assert.equal(req.user.email,null);
  }
  const req=ingressRequest();await f.instance.authMiddleware(db)(req,response(),()=>{});
  assert.equal(req.user.email,null);assert.equal(req.user.email_verified,false);
});

test('hybrid invitation discovery requires a scalar provider email and strict verification', async () => {
  for(const profile of [
    {email:'fixture@example.invalid',emailVerified:false},
    {email:'fixture@example.invalid',emailVerified:'true'},
    {email:['fixture@example.invalid'],emailVerified:true},
    {email:null,emailVerified:true}
  ]){
    const authorization=[];
    const f=fixture({env:{ATLASSO_AUTH_PROVIDERS:'home_assistant,workos',WORKOS_CLIENT_ID:'fixture'},getWorkOS:()=>({userManagement:{getAuthorizationUrl(input){authorization.push(input);return 'https://workos.example.test/login';},async authenticateWithCode(){return {user:{id:'linked-workos',firstName:'Fixture',...profile}};}}})});
    const queries=[];f.db.query=async sql=>{queries.push(sql);return {rows:[{id:'ha_local_fixture',email:'fixture@example.invalid'}]};};
    const start=response();f.instance.loginHandler({query:{provider:'authkit'},headers:{}},start);
    const res=response();await(await f.instance.callbackHandler(f.db))({query:{state:authorization[0].state,code:'synthetic'},headers:{cookie:cookie(start,'atlasso_oauth')}},res);
    assert.equal(res.location,'/');assert.equal(queries.some(sql=>sql.includes('space_invitations')),false);
    const req={headers:{cookie:cookie(res,'atlasso_session')},originalUrl:'/api/items'};let admitted=0;
    await f.instance.authMiddleware(f.db)(req,response(),()=>admitted++);
    assert.equal(admitted,1);assert.equal(req.user.email,null);assert.equal(req.user.email_verified,false);
  }
});

test('deployment cookie prefixes isolate pilot session and OAuth cookies from existing Atlasso', async () => {
  const f=fixture({env:{ATLASSO_AUTH_COOKIE_PREFIX:'atlasso_ha_pilot'}});const start=response();await f.instance.haLoginHandler({query:{},headers:{}},start);
  assert.ok(cookie(start,'atlasso_ha_pilot_ha_oauth'));assert.equal(cookie(start,'atlasso_ha_oauth'),undefined);
  const res=response();await (await f.instance.haCallbackHandler(f.db))({query:{state:f.authorize[0].state,code:'synthetic'},headers:{cookie:cookie(start,'atlasso_ha_pilot_ha_oauth')}},res);
  assert.ok(cookie(res,'atlasso_ha_pilot_session'));assert.equal(cookie(res,'atlasso_session'),undefined);
  assert.throws(()=>fixture({env:{ATLASSO_AUTH_COOKIE_PREFIX:'bad; injected=value'}}),/auth configuration/i);
});
