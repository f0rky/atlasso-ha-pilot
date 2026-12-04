'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAuth } = require('../auth');
function response() { return { headers:{},statusCode:200,setHeader(k,v){this.headers[k]=v;},getHeader(k){return this.headers[k];},status(c){this.statusCode=c;return this;},json(b){this.body=b;return this;},send(b){this.body=b;return this;},redirect(url){this.location=url;return this;} }; }
function cookie(res,name='atlasso_session') { return [].concat(res.getHeader('Set-Cookie')||[]).find(c=>c.startsWith(name+'='))?.split(';')[0]; }
function fixture(extra={}) {
  let time=1000;const calls={list:[],link:[],unlink:[],resolve:[],authorize:[],exchange:[]};
  const user={id:'00000000-0000-4000-8000-000000000001',email:null};
  const rows=[{id:'00000000-0000-4000-8000-000000000002',provider:'home_assistant',created_at:'2026-01-01',issuer:'private',subject:'private',user_id:user.id}];
  const db={async query(){return{rows:[user]};}};
  const identityStore={async listIdentities(...args){calls.list.push(args);return rows;},async linkIdentity(...args){calls.link.push(args);return{user,identity:{id:'00000000-0000-4000-8000-000000000003'}};},async unlinkIdentity(...args){calls.unlink.push(args);return rows[0];},async resolveIdentity(...args){calls.resolve.push(args);return{user,identity:rows[0]};},...extra.identityStore};
  const haProvider={authorizationUrl(input){calls.authorize.push(input);return 'https://ha.example.test/auth?state='+input.state;},async exchangeAndIdentify(input){calls.exchange.push(input);return{subject:'proved-ha',displayName:'Proved HA',expiresIn:1800};},...extra.haProvider};
  const workos={userManagement:{getAuthorizationUrl(input){calls.authorize.push(input);return 'https://workos.example.test/auth?state='+input.state;},async authenticateWithCode(input){calls.exchange.push(input);return{user:{id:'proved-workos',email:'same@example.invalid',firstName:'Proved',emailVerified:true}};},...extra.workos}};
  const auth=createAuth({env:{ATLASSO_EDITION:'selfhosted',HA_URL:'https://ha.example.test',APP_URL:'https://app.example.test',...extra.env},now:()=>time,identityStore,haProvider,getWorkOS:()=>workos,haConnection:{origin:'https://ha.example.test',issuer:'ha:fixture'},maxPending:extra.maxPending});
  function session(provider='home_assistant',maxAgeMs=1800000){const res=response();auth.setSessionCookie(res,user.id,{provider,identityId:rows[0].id,maxAgeMs});return cookie(res);}
  const token=session();
  const request=(body={},sessionCookie=token)=>({method:'POST',originalUrl:'/api/account/link',headers:{origin:'https://app.example.test',cookie:sessionCookie},user,body,query:{},params:{identityId:rows[0].id}});
  return{auth,db,user,rows,calls,token,request,session,advance(ms){time+=ms;},async start(provider='home_assistant',sessionCookie=token){const req=request({provider},sessionCookie),res=response();await (await auth.accountLinkHandler(db))(req,res);return{res,state:calls.authorize.at(-1)?.state,oauth:cookie(res,provider==='workos'?'atlasso_oauth':'atlasso_ha_oauth')};},async callback(attempt,provider='home_assistant',sessionCookie=token){const res=response();const handler=await (provider==='workos'?auth.callbackHandler(db):auth.haCallbackHandler(db));await handler({query:{state:attempt.state,code:'synthetic'},headers:{cookie:[sessionCookie,attempt.oauth].filter(Boolean).join('; ')}},res);return res;}};
}
function ingressRequest(user) {
  let dispatch,req;require('../ha-ingress').createIngressListener(r=>{req=r;},{createServer(fn){dispatch=fn;return{};}});
  dispatch({method:'POST',url:'/',headers:{'x-ingress-path':'/api/hassio_ingress/fixture','x-remote-user-id':'ha_fixture'},socket:{remoteAddress:'172.30.32.2'}},response());req.user=user;return req;
}
test('HA linking requires provider proof and rotates the original session without changing its identity or expiry', async()=>{
  const f=fixture();const attempt=await f.start();assert.equal(attempt.res.statusCode,200);assert.match(attempt.res.body.url,/^https:\/\/ha.example.test/);assert.ok(attempt.oauth);assert.equal(f.calls.link.length,0);
  f.advance(10000);const res=await f.callback(attempt);assert.equal(res.location,'/settings.html');assert.equal(f.calls.resolve.length,0);assert.equal(f.calls.link.length,1);assert.equal(f.calls.link[0][1],f.user.id);assert.equal(f.calls.link[0][2].subject,'proved-ha');
  const rotated=cookie(res);assert.ok(rotated);assert.notEqual(rotated,f.token);
  let identityChecked=false;f.db.query=async(sql,params)=>{assert.equal(params[1],f.rows[0].id);identityChecked=true;return{rows:[f.user]};};
  await f.auth.authMiddleware(f.db)({headers:{cookie:rotated},originalUrl:'/api/items'},response(),()=>{});assert.equal(identityChecked,true);
  const denied=response();await f.auth.authMiddleware(f.db)({headers:{cookie:f.token},originalUrl:'/api/items'},denied,()=>assert.fail('old session retained'));assert.equal(denied.statusCode,401);
  const listed=response();await(await f.auth.accountIdentitiesHandler(f.db))(f.request({},rotated),listed);assert.equal(listed.body.capabilities.authProvider,'home_assistant');
  f.advance(1790000);const expired=response();await(await f.auth.accountIdentitiesHandler(f.db))(f.request({},rotated),expired);assert.equal(expired.statusCode,401);
  const replay=await f.callback(attempt);assert.equal(replay.statusCode,400);assert.equal(f.calls.link.length,1);
});

test('WorkOS linking uses AuthKit proof without provisioning, email merging, invite acceptance or provider promotion',async()=>{
  const f=fixture({env:{ATLASSO_AUTH_PROVIDERS:'home_assistant,workos',WORKOS_CLIENT_ID:'fixture',WORKOS_API_KEY:'synthetic'}});
  const attempt=await f.start('workos');assert.equal(f.calls.authorize[0].provider,'authkit');
  const res=await f.callback(attempt,'workos');assert.equal(res.location,'/settings.html');assert.equal(f.calls.resolve.length,0);assert.equal(f.calls.link.length,1);assert.equal(f.calls.link[0][2].provider,'workos');assert.equal(f.calls.link[0][2].subject,'proved-workos');
  const listed=response();await(await f.auth.accountIdentitiesHandler(f.db))(f.request({},cookie(res)),listed);assert.equal(listed.body.capabilities.authProvider,'home_assistant');
  f.user.email='same@example.invalid';
  const req={headers:{cookie:cookie(res)},originalUrl:'/api/items'};let admitted=0;
  await f.auth.authMiddleware(f.db)(req,response(),()=>admitted++);
  assert.equal(admitted,1);assert.equal(req.user.email,null);assert.equal(req.user.email_verified,false);
});

test('delayed HA linking preserves initiating lifetime and age rather than applying newly proved provider TTL',async()=>{
  let f;
  f=fixture({haProvider:{async exchangeAndIdentify(){f.advance(1500);return {subject:'proved-ha',displayName:'Proved HA',expiresIn:1};}},identityStore:{async linkIdentity(){f.advance(500);}}});
  f.advance(299000);const attempt=await f.start();const res=await f.callback(attempt);
  assert.equal(res.location,'/settings.html');
  assert.match([].concat(res.getHeader('Set-Cookie')).find(c=>c.startsWith('atlasso_session=')),/Max-Age=1499;/);
  const rotated=cookie(res);const req={headers:{cookie:rotated},originalUrl:'/api/items'};let admitted=0;
  await f.auth.authMiddleware(f.db)(req,response(),()=>admitted++);assert.equal(admitted,1);assert.equal(req.authProvider,'home_assistant');assert.equal(req.user.email,null);assert.equal(req.user.email_verified,false);
  assert.equal((await f.start('home_assistant',rotated)).res.statusCode,401);
  f.advance(1499000);const expired=response();await f.auth.authMiddleware(f.db)(req,expired,()=>admitted++);assert.equal(admitted,1);assert.equal(expired.statusCode,401);
});

test('unlink uses route ID and authenticated user, revokes every local session and requires reauthentication',async()=>{
  const f=fixture(),other=f.session('workos');const req=f.request();req.body={userId:'attacker',identityId:'attacker'};
  const res=response();await(await f.auth.accountUnlinkHandler(f.db))(req,res);
  assert.deepEqual(f.calls.unlink[0],[f.db,f.user.id,f.rows[0].id]);assert.deepEqual(res.body,{reauthenticate:true});assert.equal(cookie(res),'atlasso_session=');
  for(const token of [f.token,other]){const denied=response();await(await f.auth.accountIdentitiesHandler(f.db))(f.request({},token),denied);assert.equal(denied.statusCode,401);}
  assert.equal(f.calls.exchange.length,0);
});

test('link rotation does not refresh the recent-authentication window',async()=>{
  const f=fixture();f.advance(299000);const attempt=await f.start();f.advance(2000);const res=await f.callback(attempt);assert.equal(res.location,'/settings.html');
  const denied=await f.start('home_assistant',cookie(res));assert.equal(denied.res.statusCode,401);
});

test('direct-disabled login explains HA-managed access and never starts direct HA or account links',async()=>{
  const f=fixture({env:{ATLASSO_HA_DIRECT_ENABLED:'false'}}),page=response();f.auth.loginHandler({query:{},headers:{}},page);
  assert.match(page.body,/Home Assistant/);assert.match(page.body,/disabled/i);assert.doesNotMatch(page.body,/provider=home_assistant/);
  const login=response();f.auth.haLoginHandler({query:{},headers:{}},login);assert.equal(login.statusCode,404);
  const attempt=await f.start();assert.equal(attempt.res.statusCode,403);assert.equal(f.calls.authorize.length,0);
  const listed=response();await(await f.auth.accountIdentitiesHandler(f.db))(f.request(),listed);assert.equal(listed.body.capabilities.canLink,false);
});

test('ingress logout explains its scope without redirecting back into automatic HA login',()=>{
  const f=fixture(),res=response();f.auth.logoutHandler(ingressRequest(f.user),res);assert.equal(res.location,undefined);assert.match(res.body,/Home Assistant/);assert.equal(res.statusCode,200);assert.equal(f.calls.exchange.length,0);
});

function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};}

test('mutations reject absent/forged users, wrong origins, stale sessions, ingress and browser identity payloads',async()=>{
  for(const action of ['accountLinkHandler','accountUnlinkHandler']){
    const f=fixture(),handler=await f.auth[action](f.db);
    const cases=[req=>delete req.user,req=>req.user={id:'forged'},req=>delete req.headers.origin,req=>req.headers.origin='https://app.example.test/',req=>req.headers.origin='https://evil.example.test',req=>req.headers.cookie='atlasso_session=forged',req=>req.method='GET'];
    for(const change of cases){const req=f.request({provider:'home_assistant'});change(req);const res=response();await handler(req,res);assert.ok(res.statusCode>=400);}
    const ingress=response();await handler(ingressRequest(f.user),ingress);assert.equal(ingress.statusCode,403);
    f.advance(300001);const stale=response();await handler(f.request({provider:'home_assistant'}),stale);assert.equal(stale.statusCode,401);assert.equal(f.calls.link.length+f.calls.unlink.length+f.calls.authorize.length,0);
  }
  const f=fixture();for(const body of [{provider:'workos'},{provider:'other'},{provider:'home_assistant',subject:'attacker'},null]){const res=response();await(await f.auth.accountLinkHandler(f.db))(f.request(body),res);assert.equal(res.statusCode,400);}assert.equal(f.calls.authorize.length,0);
});

test('link callbacks reject changed, absent or logged-out initiating sessions before provider dispatch',async()=>{
  for(const mode of ['absent','changed','other-user','logout']){
    const f=fixture(),attempt=await f.start();let token=f.token;
    if(mode==='absent')token='';if(mode==='changed')token=f.session();
    if(mode==='other-user'){const issued=response();f.auth.setSessionCookie(issued,'other-user',{provider:'home_assistant',identityId:f.rows[0].id});token=cookie(issued);}
    if(mode==='logout')f.auth.logoutHandler({headers:{cookie:token}},response());
    const res=await f.callback(attempt,'home_assistant',token);assert.ok(res.statusCode>=400);assert.equal(cookie(res),undefined);assert.equal(f.calls.exchange.length,0);assert.equal(f.calls.link.length,0);assert.equal(f.calls.resolve.length,0);
  }
});

for(const provider of ['home_assistant','workos']){
  for(const phase of ['exchange','write']) test(`${provider} callback rejects logout while ${phase} is in flight without resurrecting session`,async()=>{
    const gate=deferred(),entered=deferred();let writes=0;
    const overrides={env:{ATLASSO_AUTH_PROVIDERS:'home_assistant,workos',WORKOS_CLIENT_ID:'fixture'}};
    if(phase==='exchange'){
      if(provider==='home_assistant')overrides.haProvider={async exchangeAndIdentify(){entered.resolve();await gate.promise;return{subject:'proved',displayName:'Proved',expiresIn:1800};}};
      else overrides.workos={async authenticateWithCode(){entered.resolve();await gate.promise;return{user:{id:'proved',firstName:'Proved'}};}};
    } else overrides.identityStore={async linkIdentity(){writes++;entered.resolve();await gate.promise;}};
    const f=fixture(overrides),attempt=await f.start(provider),completing=f.callback(attempt,provider);await entered.promise;
    f.auth.logoutHandler({headers:{cookie:f.token}},response());gate.resolve();const res=await completing;
    assert.ok(res.statusCode>=400);assert.equal(cookie(res),undefined);assert.equal(f.calls.resolve.length,0);assert.equal(writes,phase==='write'?1:0);
    if(phase==='exchange')assert.equal(f.calls.link.length,0);
  });
}

test('link state is browser-bound, provider-kind-bound, expires and obeys bounded storage',async()=>{
  const f=fixture({maxPending:1}),first=await f.start(),second=await f.start();assert.equal((await f.callback(first)).statusCode,400);
  const wrongBrowser={...second,oauth:'atlasso_ha_oauth=forged'};assert.equal((await f.callback(wrongBrowser)).statusCode,400);
  assert.equal((await f.callback(second,'workos')).statusCode,404);assert.equal((await f.callback(second)).location,'/settings.html');
  const expired=fixture(),attempt=await expired.start();expired.advance(300001);assert.equal((await expired.callback(attempt)).statusCode,400);assert.equal(expired.calls.link.length,0);
});

test('repository errors are sanitized, final unlink conflicts preserve sessions, and cross-account linking cannot provision',async()=>{
  for(const action of ['accountUnlinkHandler','accountIdentitiesHandler']){
    const f=fixture({identityStore:{async unlinkIdentity(){throw Object.assign(new Error('<secret SQL>'),{status:409});},async listIdentities(){throw new Error('<secret SQL>');}}}),res=response();
    await(await f.auth[action](f.db))(f.request(),res);assert.equal(res.statusCode,action==='accountUnlinkHandler'?409:500);assert.doesNotMatch(JSON.stringify(res.body),/secret|SQL/);assert.equal(cookie(res),undefined);
    let admitted=false;await f.auth.authMiddleware(f.db)({headers:{cookie:f.token},originalUrl:'/api/items'},response(),()=>{admitted=true;});assert.equal(admitted,true);
  }
  const f=fixture({identityStore:{async linkIdentity(){throw Object.assign(new Error('<secret identity owned elsewhere>'),{status:409});}}}),attempt=await f.start(),res=await f.callback(attempt);assert.ok(res.statusCode>=400);assert.equal(f.calls.resolve.length,0);assert.equal(cookie(res),undefined);assert.doesNotMatch(res.body,/secret|owned elsewhere/);
});

test('ingress-only configuration needs no synthetic APP_URL and HA callbacks stay disabled',async()=>{
  const auth=createAuth({env:{ATLASSO_EDITION:'selfhosted',HA_URL:'https://ha.example.test',ATLASSO_HA_DIRECT_ENABLED:'false'}});
  const page=response();auth.loginHandler({query:{returnTo:'/settings.html'},headers:{}},page);assert.equal(page.statusCode,200);assert.match(page.body,/disabled/);
  const callback=response();await(await auth.haCallbackHandler({query(){assert.fail('DB reached');}}))({query:{},headers:{}},callback);assert.equal(callback.statusCode,404);
});

test('callbacks recheck a live same-user session after exchange when request cookie changes or session expires',async()=>{
  for(const mode of ['changed-cookie','expiry']){
    const entered=deferred(),gate=deferred();const f=fixture({haProvider:{async exchangeAndIdentify(){entered.resolve();await gate.promise;return{subject:'proved',displayName:'Proved',expiresIn:1800};}}});
    const token=f.session('home_assistant',2000),attempt=await f.start('home_assistant',token),req={query:{state:attempt.state,code:'synthetic'},headers:{cookie:token+'; '+attempt.oauth}},res=response();
    const completing=(await f.auth.haCallbackHandler(f.db))(req,res);await entered.promise;
    if(mode==='changed-cookie')req.headers.cookie=f.session()+'; '+attempt.oauth;else f.advance(2001);
    gate.resolve();await completing;assert.ok(res.statusCode>=400);assert.equal(f.calls.link.length,0);assert.equal(f.calls.resolve.length,0);assert.equal(cookie(res),undefined);
  }
});

test('hosted account mutations are absent and authenticated list fails closed after logout during read',async()=>{
  const f=fixture(),hosted=createAuth({env:{APP_URL:'https://app.example.test'}});
  for(const action of ['accountLinkHandler','accountUnlinkHandler']){const res=response();await(await hosted[action](f.db))(f.request({provider:'home_assistant'}),res);assert.equal(res.statusCode,404);}
  const entered=deferred(),gate=deferred(),reading=fixture({identityStore:{async listIdentities(){entered.resolve();await gate.promise;return[];}}}),res=response();
  const completing=(await reading.auth.accountIdentitiesHandler(reading.db))(reading.request(),res);await entered.promise;reading.auth.logoutHandler({headers:{cookie:reading.token}},response());gate.resolve();await completing;assert.equal(res.statusCode,401);assert.equal(res.body.identities,undefined);
});

test('account listing exports safe fields and policy, uses authenticated local user only', async()=>{
  const f=fixture(),res=response();await(await f.auth.accountIdentitiesHandler(f.db))(f.request(),res);
  assert.equal(res.statusCode,200);assert.deepEqual(res.body.identities,[{id:f.rows[0].id,provider:'home_assistant',created_at:'2026-01-01'}]);
  assert.deepEqual(res.body.capabilities,{directOnly:true,canLink:true,providers:['home_assistant'],authProvider:'home_assistant'});
  assert.equal(f.calls.list[0][1],f.user.id);
  const ingress=response();await(await f.auth.accountIdentitiesHandler(f.db))(ingressRequest(f.user),ingress);
  assert.equal(ingress.body.capabilities.canLink,false);assert.equal(ingress.body.capabilities.authProvider,'home_assistant_ingress');
  assert.match(ingress.body.message,/Home Assistant/);
  const hosted=createAuth({env:{APP_URL:'https://app.example.test'}}),denied=response();await(await hosted.accountIdentitiesHandler(f.db))(f.request(),denied);assert.equal(denied.statusCode,404);
});
