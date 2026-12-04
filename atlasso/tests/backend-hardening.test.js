'use strict';
// Actual server source, fixture-only import boundaries; no listener, DB, disk writes or providers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

function fixture(options = {}) {
  const routes = [], uses = [], queries = [], files = new Map(), effects = [], pageHandlers = [];
  let runtimeOptions;
  const listener = kind => ({once(){return this;},on(){return this;},close(fn){effects.push('close:'+kind);fn?.();},listen(_port,_host,fn){effects.push('listen:'+kind);queueMicrotask(()=>fn?.());return this;}});
  const app = { use(...args) { uses.push(args); },listen(port,host,fn){return listener('direct').listen(port,host,fn);} };
  for (const method of ['get','post','put','patch','delete']) app[method] = (url, ...handlers) => routes.push({method,url,handlers});
  const noop = (_req,_res,next) => next();
  const express = () => app;
  express.json = () => noop;
  express.static = () => noop;
  const query = async (sql, params) => {
    options.observe?.('query');
    queries.push({sql,params});
    return options.query ? options.query(sql,params) : { rows: [], rowCount: 0 };
  };
  const db = { query, bootstrap:async()=>{effects.push('bootstrap');}, pool: {query,end:async()=>{}}, transaction: async fn => { effects.push('begin'); try { const v = await fn({query}); effects.push('commit'); return v; } catch(e) { effects.push('rollback'); throw e; } } };
  const fakeFs = {
    mkdirSync() { options.observe?.('mkdir'); }, readdirSync() { return []; }, existsSync(p) { return files.has(p); },
    readFileSync(p) { if (!files.has(p)) throw Object.assign(new Error('missing fixture'),{code:'ENOENT'}); return files.get(p); },
    statSync() { return {mtimeMs:Date.now()}; },
    rmSync(p) { effects.push(['rm',p]); files.delete(p); }, unlinkSync(p) { effects.push(['unlink',p]); files.delete(p); },
    renameSync(a,b) { effects.push(['rename',a,b]); files.set(b,files.get(a)); files.delete(a); },
    copyFileSync(a,b) { effects.push(['copy',a,b]); files.set(b,files.get(a)); },
  };
  const sharp = () => { const chain = {}; for (const m of ['rotate','resize','composite','jpeg']) chain[m] = () => chain; chain.toFile = async p => { effects.push(['sharp',p]); files.set(p,Buffer.from('image')); }; return chain; };
  const auth = (req,res,next) => req.user ? next() : res.status(401).json({error:'Authentication required'});
  const modules = {
    dotenv:{config(){}}, express, path, fs:fakeFs, multer:Object.assign(() => ({single:()=>noop,array:()=>noop}),{memoryStorage(){}}), sharp,
    canvas:{}, jsbarcode:{}, qrcode:{}, os:{networkInterfaces:()=>({}),homedir(){options.observe?.('home-secret-probe');return '/fixture/home';}}, crypto:require('node:crypto'), https:{request(){throw new Error('NETWORK FORBIDDEN');}}, 'cookie-parser':()=>noop,
    './db':db, './auth':{authMiddleware:()=>auth},
    './ha-runtime':{createRuntime(args) {runtimeOptions=args; return {config:options.runtimeConfig || {haEnabled:false,workosEnabled:true},connection:{issuer:'home-assistant:fixture'},ingressPort:options.ingressPort ?? null,auth:{authMiddleware:()=>auth,
      accountIdentitiesHandler:()=>async(_req,res)=>res.json({handler:'identities'}),
      accountLinkHandler:()=>async(_req,res)=>res.json({handler:'link'}),
      accountUnlinkHandler:()=>async(_req,res)=>res.json({handler:'unlink'})},url:(_req,url)=>url};}},
    './ha-schema':{async prepareHaSchema(){effects.push('prepareHaSchema');if(options.schemaFailure)throw new Error('fixture admission denied');}},
    './ha-ingress':{...require('../ha-ingress'),createIngressListener(){return listener('ingress');}},
    './html-pages':{...require('../html-pages'),createPageMiddleware(args){const handler=require('../html-pages').createPageMiddleware(args);pageHandlers.push(handler);return handler;}},
    './atlasso-id':{generateAtlassoId:async()=> 'A-TEST'},
    './openfoodfacts':{}, './lookup-plugins':{}, './resolution-core':{resolveItem:options.resolveItem, requestOpenAIJson:options.provider || (async()=>({choices:[{message:{content:'{"barcode":"123"}'}}]}))},
  };
  const source = options.serverSource ?? fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');
  const context = vm.createContext({require(name){if (!(name in modules)) throw new Error(`UNAPPROVED IMPORT ${name}`);return modules[name];}, __dirname:path.join(__dirname,'..'), Buffer, URL, AbortController, console:{log(){},error(){}}, process:{argv:[],once(){},exit(){throw new Error('fixture unexpected exit');},env:{OPENAI_API_KEY:'fixture-only', ...options.env}}, setInterval:()=>({unref(){}}), setTimeout,clearTimeout});
  const withoutStartup = source.replace(/start\(\)\.catch\(\(err\) => \{[\s\S]*?\n\}\);\s*\}/,'globalThis.fixtureStart = start;\n}');
  assert.notEqual(withoutStartup,source,'fixture must remove exactly the application startup call');
  const safeSource = withoutStartup.replace('fs.mkdirSync(STAGING_DIR, { recursive: true });', 'fs.mkdirSync(STAGING_DIR, { recursive: true });\nglobalThis.fixtureStorage = { data: DATA_DIR, photos: PHOTOS_DIR, staging: STAGING_DIR };');
  assert.notEqual(safeSource,withoutStartup,'fixture must capture the actual storage expressions');
  vm.runInContext(safeSource,context,{filename:'server.js'});
  async function request(method,url,body={},extra={}) {
    const route = routes.find(r => r.method===method && r.url===url);
    assert.ok(route,`route registered: ${method} ${url}`);
    const req = {method:method.toUpperCase(),body,params:{},query:{},headers:{},user:{id:'user-a'},path:url, ...extra};
    const responseHeaders={};
    const res = {statusCode:200,status(n){this.statusCode=n;return this;},type(){return this;},send(data){this.body=data;this.done=true;return this;},json(data){this.body=data;this.done=true;return this;},end(){this.done=true;return this;},setHeader(k,v){responseHeaders[k]=v;},headers:responseHeaders,sendFile(p){this.file=p;this.done=true;return this;}};
    async function run(handlers) { for(const fn of handlers) { let next=false; await fn(req,res,()=>{next=true;}); if (!next || res.done) break; } }
    for (const u of uses) { if (u[0]==='/api' && url.startsWith('/api/')) {req.path=url.slice(4);await run(u.slice(1));req.path=url;if(res.done)return res;} }
    await run(route.handlers);
    return res;
  }
  return {request,queries,effects,files,context,uses,routes,pageHandlers,get runtimeOptions(){return runtimeOptions;}};
}

test('account identity routes use the authenticated API gate and actual auth handler factories', async () => {
  const f=fixture();
  for(const [method,url,handler] of [['get','/api/account/identities','identities'],['post','/api/account/link','link'],['post','/api/account/identities/:identityId/unlink','unlink']]) {
    const denied=await f.request(method,url,{}, {user:null});
    assert.equal(denied.statusCode,401);
    const allowed=await f.request(method,url);
    assert.equal(allowed.body.handler,handler);
  }
});
test('HA edition does not probe personal OpenAI secret files or expose WorkOS setup', async () => {
  const events=[];
  const f=fixture({env:{ATLASSO_EDITION:'selfhosted',OPENAI_API_KEY:''},runtimeConfig:{haEnabled:true,workosEnabled:false},observe:event=>events.push(event)});
  assert.ok(!events.includes('home-secret-probe'));
  const setup=await f.request('get','/auth/setup');
  assert.equal(setup.statusCode,404);
});
test('fallback never returns HTML for missing worker/assets and renders authenticated navigation with bootstrap', async () => {
  const f=fixture();
  f.files.set(path.join(__dirname,'..','public','index.html'), '<html><head></head><body>Fixture shell</body></html>');
  const missing=await f.request('get','*',{}, {path:'/missing-worker.js'});
  assert.equal(missing.statusCode,404);
  const denied=await f.request('get','*',{}, {path:'/navigation',user:null});
  assert.equal(denied.statusCode,401);
  const shell=await f.request('get','*',{}, {path:'/navigation'});
  assert.match(shell.body, /window.ATLASSO_BASE_PATH/);
});
test('actual startup exposes idempotent bounded shutdown for both listeners and pool', async () => {
  const f=fixture({runtimeConfig:{haEnabled:true,workosEnabled:false},ingressPort:8099});
  const started=await f.context.fixtureStart();
  assert.ok(started && typeof started.shutdown==='function', 'startup must own both listeners for shutdown');
  await Promise.all([started.shutdown(), started.shutdown()]);
  assert.deepEqual(f.effects.filter(e=>e.startsWith('close:')), ['close:direct','close:ingress']);
});
test('actual HA startup admits its schema before bootstrap or either listener', async () => {
  const f=fixture({runtimeConfig:{haEnabled:true,workosEnabled:false},ingressPort:8099});
  await f.context.fixtureStart();
  assert.deepEqual(f.effects,['prepareHaSchema','bootstrap','listen:direct','listen:ingress']);
  const rejected=fixture({runtimeConfig:{haEnabled:true},ingressPort:8099,schemaFailure:true});
  await assert.rejects(rejected.context.fixtureStart(), /fixture admission denied/);
  assert.deepEqual(rejected.effects,['prepareHaSchema']);
});
test('server entry wires the HA runtime and explicit renderer before static delivery', () => {
  const f = fixture();
  assert.ok(f.runtimeOptions, 'actual entry must construct deployment runtime');
  assert.equal(f.runtimeOptions.dataDir, path.join(__dirname, '..', 'data'));
  assert.equal(f.pageHandlers.length, 1);
  assert.ok(f.uses.some(args => args.includes(f.pageHandlers[0])));
  const response = {type(){},setHeader(){},send(html){this.html=html;}};
  f.pageHandlers[0]({method:'GET',path:'/scan.html'},response,err=>{if(err)throw err;});
  assert.ok(response.html.indexOf('window.ATLASSO_BASE_PATH') < response.html.indexOf('src="capture-core.js"'));
  assert.ok(f.routes.some(route=>route.url==='/auth/ha/callback'));
});
test('fixture rejects an unrecognised startup call before VM evaluation', () => {
  const original = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const changed = original.replace('start().catch((err) => {', 'changedStartup().catch((err) => {');
  assert.notEqual(changed, original);
  assert.throws(() => fixture({ serverSource: changed }), /fixture must remove exactly the application startup call/);
});

test('persistent storage uses an explicit absolute root for all media directories', () => {
  const events = [];
  const f = fixture({ env: { ATLASSO_DATA_DIR: '/fixture/ha-persistent/../ha-data' }, observe: event => events.push(event) });
  assert.equal(f.context.fixtureStorage.data, '/fixture/ha-data');
  assert.equal(f.context.fixtureStorage.photos, '/fixture/ha-data/photos');
  assert.equal(f.context.fixtureStorage.staging, '/fixture/ha-data/staging');
  assert.equal(f.queries.length, 0);
  assert.ok(events.includes('mkdir'), 'positive fixture must reach observed staging initialization');
});

test('persistent storage preserves the existing default without an override', () => {
  const f = fixture();
  const base = path.join(__dirname, '..', 'data');
  assert.equal(f.context.fixtureStorage.data, base);
  assert.equal(f.context.fixtureStorage.photos, path.join(base, 'photos'));
  assert.equal(f.context.fixtureStorage.staging, path.join(base, 'staging'));
});

test('persistent storage rejects empty or relative overrides', () => {
  for (const value of ['', '   ', 'relative/data', '../data']) {
    const events = [];
    assert.throws(() => fixture({ env: { ATLASSO_DATA_DIR: value }, observe: event => events.push(event) }), /ATLASSO_DATA_DIR must be an absolute path/, JSON.stringify(value));
    assert.deepEqual(events, [], 'invalid storage must not create directories or query storage');
  }
});

test('A5 malformed quantities fail before storage for every stock action',async()=>{
  for(const action of ['check-in','check-out','transfer','adjust']) for(const quantity of [-1,0,'2x',1.5,NaN,Infinity,2147483648,'',null,true]) {
    if(action==='adjust' && quantity===0) continue;
    const f=fixture({query:allowedQuery});
    const r=await f.request('post',`/api/stock/${action}`,{item_id:'item-a',location_id:'loc-a',from_location_id:'loc-a',to_location_id:'loc-b',quantity});
    assert.equal(r.statusCode,400,`${action} ${String(quantity)}`);
    assert.equal(f.queries.length,0);
  }
});

test('A5 insufficient deductions never credit destination or write movement',async()=>{
  for(const action of ['check-out','transfer']) {
    const f=fixture({query:async(sql,p)=>{
      if(/SELECT i.id FROM items/.test(sql)) return {rows:[{id:'item-a'}],rowCount:1};
      if(/SELECT id, space_id FROM locations/.test(sql)) return {rows:[{id:'a',space_id:'s'},{id:'b',space_id:'s'}],rowCount:2};
      return allowedQuery(sql,p);
    }});
    const r=await f.request('post',`/api/stock/${action}`,{item_id:'item-a',location_id:'a',from_location_id:'a',to_location_id:'b',quantity:4});
    assert.equal(r.statusCode,409,action);
    assert.equal(f.queries.some(q=>/INSERT INTO stock|INSERT INTO movements/.test(q.sql)),false);
    const deduction=f.queries.find(q=>/UPDATE stock SET quantity = quantity -/.test(q.sql));
    assert.ok(deduction);
    assert.match(deduction.sql,/quantity >= \$1/);
    assert.ok(f.effects.includes('rollback'));
  }
});

test('A6 foreign location icon is denied before image processing',async()=>{
  const f=fixture();
  const r=await f.request('post','/api/locations/:id/icon',{}, {params:{id:'foreign'},file:{buffer:Buffer.from('fixture')}});
  assert.equal(r.statusCode,404);
  assert.equal(f.effects.some(e=>Array.isArray(e)&&e[0]==='sharp'),false);
});

test('A2 item projections scope totals, details and space filter independently',async()=>{
  const f=fixture();
  await f.request('get','/api/items');
  assert.match(f.queries[0].sql,/LEFT JOIN stock s ON s.item_id = i.id AND s.location_id IN/);
  const d=fixture();
  await d.request('get','/api/items/:id',{}, {params:{id:'item'}});
  assert.match(d.queries[0].sql,/WHERE s.item_id = i.id AND s.quantity > 0\s+AND l.space_id IN/);
  const p=fixture();
  const r=await p.request('get','/api/items',{}, {query:{space_id:'private'}});
  assert.equal(r.statusCode,403);
  assert.equal(p.queries.some(q=>/SELECT i\.\*/.test(q.sql)),false);
});

test('private lookup, AI and print require authentication before dispatch',async()=>{
  for(const [method,url] of [['post','/api/scan/ai-read'],['get','/api/items/by-atlasso-id/:atlassoId'],['post','/api/niimbridge/print']]) {
    const f=fixture();
    const r=await f.request(method,url,{image:'data:image/jpeg;base64,AA=='},{user:null,params:{atlassoId:'A-TEST'}});
    assert.equal(r.statusCode,401,url);
    assert.equal(f.queries.length,0);
  }
});

test('A4 AI uses bounded provider helper, maps failures and releases concurrency',async()=>{
  let calls=0, release;
  const f=fixture({provider:async(_payload,options)=>{calls++;assert.equal(options.timeoutMs,15000);await new Promise(r=>{release=r;});throw Object.assign(new Error('fixture timeout'),{code:'TIMEOUT'});}});
  const first=f.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='});
  await new Promise(r=>setImmediate(r));
  assert.equal(calls,1);
  const denied=await f.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='});
  assert.equal(denied.statusCode,429);
  release();
  assert.equal((await first).statusCode,504);
});

test('A9 foreign shopping and pending references are rejected before mutation',async()=>{
  for(const [method,url,body] of [
    ['post','/api/shopping',{name:'fixture',item_id:'foreign'}],
    ['post','/api/pending',{barcode:'123',location_id:'foreign'}],
    ['patch','/api/pending/:id',{resolved:true,resolved_item_id:'foreign'}],
  ]) {
    const f=fixture();
    const r=await f.request(method,url,body,{params:{id:'pending'}});
    assert.equal(r.statusCode,403,url);
    assert.equal(f.queries.some(q=>/INSERT INTO|UPDATE pending/.test(q.sql)),false);
  }
});

test('A9 reads recheck referenced object entitlement after membership loss',async()=>{
  const f=fixture();await f.request('get','/api/shopping');
  assert.match(f.queries[0].sql,/LEFT JOIN items i ON i.id = sl.item_id AND/);
  assert.match(f.queries[0].sql,/sm.user_id = \$1/);
  const p=fixture();await p.request('get','/api/pending');
  assert.match(p.queries[0].sql,/LEFT JOIN locations l ON l.id = ps.location_id AND l.space_id IN/);
  const b=fixture();await b.request('get','/api/items/by-atlasso-id/:atlassoId',{}, {params:{atlassoId:'A-TEST'}});
  assert.match(b.queries[0].sql,/user_id = \$2/);
});

test('A12 item creation validates location before writes and rolls back initial stock failure',async()=>{
  const denied=fixture({query:async sql=> /INSERT INTO items/.test(sql)?{rows:[{id:'item-a'}]}:{rows:[]}});
  const r=await denied.request('post','/api/items',{type:'consumable',name:'fixture',location_id:'foreign',quantity:1});
  assert.equal(r.statusCode,403);
  assert.equal(denied.queries.some(q=>/INSERT INTO items/.test(q.sql)),false);
  const f=fixture({query:async(sql,p)=>{
    if(/INSERT INTO items/.test(sql)) return {rows:[{id:'item-a'}]};
    if(/INSERT INTO stock/.test(sql)) throw new Error('fixture stock failure');
    return allowedQuery(sql,p);
  }});
  assert.equal((await f.request('post','/api/items',{type:'consumable',name:'fixture',location_id:'loc-a',quantity:1})).statusCode,500);
  assert.ok(f.effects.includes('rollback'));
  assert.equal(f.effects.includes('commit'),false);
});

test('A12 same idempotency key reuses item and rejects changed payload',async()=>{
  const f=fixture({query:async sql=> /INSERT INTO items/.test(sql)?{rows:[{id:'created'}]}:{rows:[]}});
  const headers={'idempotency-key':'fixture-create-1'};
  const body={type:'consumable',name:'fixture'};
  assert.equal((await f.request('post','/api/items',body,{headers})).statusCode,201);
  assert.equal((await f.request('post','/api/items',body,{headers})).body.id,'created');
  assert.equal(f.queries.filter(q=>/INSERT INTO items/.test(q.sql)).length,1);
  assert.equal((await f.request('post','/api/items',{...body,name:'changed'},{headers})).statusCode,409);
});

test('private photos require session, current item access and registered filename',async()=>{
  const anon=fixture();
  assert.equal((await anon.request('get','/photos/:ownerId/:itemId/:filename',{}, {user:null,params:{ownerId:'owner',itemId:'item',filename:'abc.jpg'}})).statusCode,401);
  const foreign=fixture();
  assert.equal((await foreign.request('get','/photos/:ownerId/:itemId/:filename',{}, {params:{ownerId:'owner',itemId:'item',filename:'abc.jpg'}})).statusCode,404);
});

test('A10 photo deletion binds item, deletes actual storage root and revokes hero',async()=>{
  const url='/photos/user-a/item-a/abc.jpg';
  const f=fixture({query:async sql=> /SELECT filename/.test(sql)?{rows:[{filename:url}]}:{rows:[],rowCount:1}});
  const actual=path.join(__dirname,'..','data','photos','user-a','item-a','abc.jpg');f.files.set(actual,Buffer.from('image'));
  const r=await f.request('delete','/api/items/:itemId/photos/:photoId',{}, {params:{itemId:'item-a',photoId:'photo-a'}});
  assert.equal(r.statusCode,200);
  assert.equal(f.files.has(actual),false);
  assert.match(f.queries.find(q=>/SELECT filename/.test(q.sql)).sql,/item_id = \$3/);
  assert.ok(f.queries.some(q=>/UPDATE items SET image_url = NULL/.test(q.sql)));
  assert.ok(f.effects.includes('commit'));
});

test('A11 missing or malformed stages never report partial success',async()=>{
  const f=fixture({query:async()=>({rows:[{id:'item'}]})});
  const r=await f.request('post','/api/items/:id/attach-staged',{stage_ids:['aaaaaaaaaaaaaaaa']},{params:{id:'item'}});
  assert.equal(r.statusCode,409);
  assert.deepEqual(Array.from(r.body.rejected_ids),['aaaaaaaaaaaaaaaa']);
  assert.equal(r.body.attached,0);
  assert.equal(f.effects.some(e=>Array.isArray(e)&&e[0]==='rename'),false);
});

test('A11 attach DB failure retains owned stage and retry binds same item without duplicate',async()=>{
  let fail=true;
  const f=fixture({query:async(sql,p)=>{
    if(/SELECT id FROM items/.test(sql)) return {rows:[{id:p[0]}]};
    if(/SELECT COALESCE/.test(sql)) return {rows:[{next_order:0}]};
    if(/INSERT INTO item_photos/.test(sql)) {if(fail)throw new Error('fixture DB failure');return {rows:[{id:'photo-a',filename:p[2]}]};}
    return {rows:[],rowCount:1};
  }});
  const stage=await f.request('post','/api/enrich/stage-photo',{}, {file:{buffer:Buffer.from('fixture')}});
  const id=stage.body.stage_id;
  const stagedPath=path.join(__dirname,'..','data','staging',`${id}.jpg`);
  assert.equal((await f.request('post','/api/items/:id/attach-staged',{stage_ids:[id]},{params:{id:'item-a'}})).statusCode,500);
  assert.equal(f.files.has(stagedPath),true);
  assert.equal(f.files.size,1);
  assert.ok(f.effects.includes('rollback'));
  fail=false;
  const success=await f.request('post','/api/items/:id/attach-staged',{stage_ids:[id]},{params:{id:'item-a'}});
  assert.equal(success.statusCode,200);
  assert.deepEqual(Array.from(success.body.attached_ids),[id]);
  const count=f.queries.filter(q=>/INSERT INTO item_photos/.test(q.sql)).length;
  assert.equal((await f.request('post','/api/items/:id/attach-staged',{stage_ids:[id]},{params:{id:'item-a'}})).statusCode,200);
  assert.equal(f.queries.filter(q=>/INSERT INTO item_photos/.test(q.sql)).length,count);
  assert.equal((await f.request('post','/api/items/:id/attach-staged',{stage_ids:[id]},{params:{id:'item-b'}})).statusCode,409);
});

test('A11 ordinary photo upload compensates files on DB insert failure',async()=>{
  const f=fixture({query:async sql=>{
    if(/SELECT id FROM items/.test(sql))return {rows:[{id:'item'}]};
    if(/SELECT COALESCE/.test(sql))return {rows:[{next_order:0}]};
    if(/INSERT INTO item_photos/.test(sql))throw new Error('fixture insert failed');
    return {rows:[]};
  }});
  const r=await f.request('post','/api/items/:id/photos',{}, {params:{id:'item'},files:[{buffer:Buffer.from('fixture')}]});
  assert.equal(r.statusCode,500);
  assert.equal(f.files.size,0);
  assert.ok(f.effects.includes('rollback'));
});

test('email-addressed invites require matching verified identity before consumption',async()=>{
  for(const user of [{id:'u',email:'wrong@example.test',email_verified:true},{id:'u',email:'right@example.test',email_verified:false}]) {
    const f=fixture({query:async sql=> /SELECT invitee_email/.test(sql)?{rows:[{invitee_email:'right@example.test'}]}:{rows:[{space_id:'s'}]}});
    const r=await f.request('post','/api/invites/:token/accept',{}, {user,params:{token:'fixture-token'}});
    assert.equal(r.statusCode,403);
    assert.equal(f.queries.some(q=>/UPDATE space_invitations/.test(q.sql)),false);
  }
});

test('A11 in-flight stage attachment rejects concurrent deletion and cleanup',async()=>{
  let release;
  const f=fixture({query:async(sql,p)=>{
    if(/SELECT id FROM items/.test(sql))return {rows:[{id:'item'}]};
    if(/SELECT COALESCE/.test(sql))return {rows:[{next_order:0}]};
    if(/INSERT INTO item_photos/.test(sql)){await new Promise(r=>{release=r;});return {rows:[{id:'photo',filename:p[2]}]};}
    return {rows:[]};
  }});
  const stage=await f.request('post','/api/enrich/stage-photo',{}, {file:{buffer:Buffer.from('fixture')}});
  const id=stage.body.stage_id;
  const pending=f.request('post','/api/items/:id/attach-staged',{stage_ids:[id]},{params:{id:'item'}});
  await new Promise(r=>setImmediate(r));
  const removal=await f.request('delete','/api/enrich/staged/:stageId',{}, {params:{stageId:id}});
  release();await pending;
  assert.equal(removal.statusCode,409);
});

test('private location icons are membership-authorized and no-store',async()=>{
  const f=fixture();
  assert.equal((await f.request('get','/location-icons/:filename',{}, {params:{filename:'abc.jpg'},user:null})).statusCode,401);
  assert.equal((await f.request('get','/location-icons/:filename',{}, {params:{filename:'abc.jpg'}})).statusCode,404);
});

test('item image URL admission rejects executable and attribute-bearing values',async()=>{
  for(const image_url of ['javascript:alert(1)','https://example.test/a\" onerror=\"x','//evil.test/a','data:text/html,fixture']) {
    const f=fixture();
    const r=await f.request('put','/api/items/:id',{image_url},{params:{id:'item'}});
    assert.equal(r.statusCode,400,image_url);
    assert.equal(f.queries.length,0);
  }
});

test('A2 zero stock does not preserve shared item read entitlement',async()=>{
  for(const url of ['/api/items','/api/items/:id']) {
    const f=fixture();await f.request('get',url,{}, {params:{id:'item'}});
    assert.match(f.queries[0].sql,/WHERE st.item_id = i.id AND st.quantity > 0/);
  }
});

test('AI fixed-window user/global budgets and global concurrency are enforced',async()=>{
  let calls=0;
  const f=fixture({provider:async()=>{calls++;return {choices:[{message:{content:'{"barcode":null}'}}]};}});
  for(let u=0;u<8;u++) for(let n=0;n<5;n++) assert.equal((await f.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='},{user:{id:`u-${u}`}})).statusCode,200);
  assert.equal(calls,40);
  assert.equal((await f.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='},{user:{id:'new-user'}})).statusCode,429);
  const user=fixture();
  for(let i=0;i<5;i++)assert.equal((await user.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='})).statusCode,200);
  assert.equal((await user.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='})).statusCode,429);
  const releases=[];
  const concurrent=fixture({provider:async()=>{await new Promise(r=>releases.push(r));return {choices:[{message:{content:'{"barcode":null}'}}]};}});
  const pending=Array.from({length:4},(_,i)=>concurrent.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='},{user:{id:`c-${i}`}}));
  await new Promise(r=>setImmediate(r));
  assert.equal(releases.length,4);
  assert.equal((await concurrent.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='},{user:{id:'fifth'}})).statusCode,429);
  releases.forEach(r=>r());assert.deepEqual((await Promise.all(pending)).map(r=>r.statusCode),[200,200,200,200]);
  const failed=fixture({provider:async()=>{throw Object.assign(new Error('provider fixture'),{statusCode:429});}});
  assert.equal((await failed.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='})).statusCode,502);
});

test('authorized stock mutations, zero adjustment and item creation retain response contracts',async()=>{
  const query=async(sql,p)=>{
    if(/SELECT i.id FROM items/.test(sql))return {rows:[{id:'item'}],rowCount:1};
    if(/SELECT id, space_id FROM locations/.test(sql))return {rows:[{id:'a',space_id:'s'},{id:'b',space_id:'s'}],rowCount:2};
    if(/UPDATE stock/.test(sql))return {rows:[{quantity:2}],rowCount:1};
    if(/INSERT INTO items/.test(sql))return {rows:[{id:'created'}],rowCount:1};
    return allowedQuery(sql,p);
  };
  for(const action of ['check-in','check-out','transfer','adjust']) {
    const f=fixture({query});
    const r=await f.request('post',`/api/stock/${action}`,{item_id:'item',location_id:'a',from_location_id:'a',to_location_id:'b',quantity:action==='adjust'?0:'1'});
    assert.equal(r.statusCode,200,action);assert.equal(r.body.ok,true);assert.ok(f.effects.includes('commit'));
    assert.equal(f.queries.filter(q=>/INSERT INTO movements/.test(q.sql)).length,1);
  }
  const f=fixture({query});
  assert.equal((await f.request('post','/api/items',{type:'consumable',name:'fixture',location_id:'a',quantity:1})).statusCode,201);
  assert.ok(f.effects.includes('commit'));
  assert.equal(f.queries.filter(q=>/INSERT INTO movements/.test(q.sql)).length,1);
});

test('matching verified and untargeted invite acceptance succeeds',async()=>{
  for(const invitee_email of ['MATCH@example.test','']) {
    const f=fixture({query:async sql=>/SELECT invitee_email/.test(sql)?{rows:[{invitee_email}]}:/UPDATE space_invitations/.test(sql)?{rows:[{space_id:'s'}]}:{rows:[{name:'fixture'}]}});
    const r=await f.request('post','/api/invites/:token/accept',{}, {params:{token:'token'},user:{id:'u',email:'match@example.test',email_verified:true}});
    assert.equal(r.statusCode,200);assert.ok(f.effects.includes('commit'));
  }
});

test('quantity-bearing item defaults and shopping requests reject malformed values',async()=>{
  for(const [method,url,body] of [
    ['put','/api/items/:id',{default_quantity:-1}],
    ['put','/api/items/:id',{restock_threshold:-1}],
    ['post','/api/items',{type:'consumable',name:'fixture',restock_threshold:-1}],
    ['post','/api/shopping',{name:'fixture',quantity_needed:'2x'}],
  ]) {const f=fixture();assert.equal((await f.request(method,url,body,{params:{id:'item'}})).statusCode,400);assert.equal(f.queries.length,0);}
});

test('A4 image enrichment shares admission with AI scan instead of bypassing paid budget',async()=>{
  let analyses=0;
  const f=fixture({resolveItem:async()=>{analyses++;return {branches:{lookup:{value:null},classifier:{status:'unknown',value:null}}};}});
  const stage=await f.request('post','/api/enrich/stage-photo',{}, {file:{buffer:Buffer.from('fixture')}});
  for(let n=0;n<5;n++) assert.equal((await f.request('post','/api/enrich/analyze',{stage_ids:[stage.body.stage_id]})).statusCode,200);
  const r=await f.request('post','/api/enrich/analyze',{stage_ids:[stage.body.stage_id]});
  assert.equal(r.statusCode,429);assert.equal(analyses,5);
  assert.equal((await f.request('post','/api/scan/ai-read',{image:'data:image/jpeg;base64,AA=='})).statusCode,429);
});

test('A6 icon database failure compensates newly written icon',async()=>{
  const f=fixture({query:async sql=>{if(/SELECT id FROM locations/.test(sql))return {rows:[{id:'loc'}]};throw new Error('fixture DB failure');}});
  const r=await f.request('post','/api/locations/:id/icon',{}, {params:{id:'loc'},file:{buffer:Buffer.from('fixture')}});
  assert.equal(r.statusCode,500);assert.equal(f.files.size,0);
});

test('authorized media returns private no-store and rejects path-like filenames',async()=>{
  const f=fixture({query:async()=>({rows:[{id:'item'}]})});
  const r=await f.request('get','/photos/:ownerId/:itemId/:filename',{}, {params:{ownerId:'owner',itemId:'item',filename:'abc.jpg'}});
  assert.equal(r.statusCode,200);assert.equal(r.headers['Cache-Control'],'private, no-store');
  assert.equal(r.file,path.join(__dirname,'..','data','photos','owner','item','abc.jpg'));
  assert.equal((await f.request('get','/photos/:ownerId/:itemId/:filename',{}, {params:{ownerId:'owner',itemId:'item',filename:'../private'}})).statusCode,404);
  const i=await f.request('get','/location-icons/:filename',{}, {params:{filename:'abc.jpg'}});
  assert.equal(i.headers['Cache-Control'],'private, no-store');
  assert.equal(i.file,path.join(__dirname,'..','data','location-icons','abc.jpg'));
});

test('photo DB deletion failure restores renamed file for retry',async()=>{
  const url='/photos/user-a/item-a/abc.jpg';
  const f=fixture({query:async sql=>{if(/SELECT filename/.test(sql))return {rows:[{filename:url}]};if(/DELETE FROM item_photos/.test(sql))throw new Error('fixture deletion failed');return {rows:[]};}});
  const actual=path.join(__dirname,'..','data','photos','user-a','item-a','abc.jpg');f.files.set(actual,Buffer.from('fixture'));
  assert.equal((await f.request('delete','/api/items/:itemId/photos/:photoId',{}, {params:{itemId:'item-a',photoId:'photo'}})).statusCode,500);
  assert.equal(f.files.has(actual),true);assert.equal(f.files.size,1);assert.ok(f.effects.includes('rollback'));
});

test('movement failure rolls back item creation transaction',async()=>{
  const f=fixture({query:async(sql,p)=>{
    if(/INSERT INTO items/.test(sql))return {rows:[{id:'created'}]};
    if(/INSERT INTO movements/.test(sql))throw new Error('fixture movement failed');
    return allowedQuery(sql,p);
  }});
  assert.equal((await f.request('post','/api/items',{type:'consumable',name:'fixture',location_id:'a',quantity:1})).statusCode,500);
  assert.ok(f.queries.some(q=>/INSERT INTO stock/.test(q.sql)));assert.ok(f.effects.includes('rollback'));assert.equal(f.effects.includes('commit'),false);
});

const allowedQuery = async sql => {
  if (/SELECT space_id FROM locations/.test(sql)) return {rows:[{space_id:'space-a'}],rowCount:1};
  if (/SELECT 1 FROM space_members/.test(sql)) return {rows:[{}],rowCount:1};
  if (/SELECT quantity/.test(sql)) return {rows:[{quantity:3}],rowCount:1};
  return {rows:[],rowCount:0};
};

test('A1 foreign item cannot gain entitlement through check-in',async()=>{
  const f=fixture({query:allowedQuery});
  const r=await f.request('post','/api/stock/check-in',{item_id:'foreign',location_id:'loc-a',quantity:1});
  assert.equal(r.statusCode,403);
  assert.equal(f.queries.some(q=>/INSERT INTO stock/.test(q.sql)),false);
});

const referenceWrites = [
  ['post','/api/items/:id/parents',{parent_role:'mother',parent_item_id:'ref'}],
  ['post','/api/items/:id/pollination',{pollinator_item_id:'ref'}],
  ['post','/api/items/:id/pollination',{receiver_item_id:'ref'}],
  ['post','/api/items/:id/pollination',{offspring_item_id:'ref'}],
  ['post','/api/nutrients',{name:'feed',item_id:'ref'}],
  ['put','/api/nutrients/:id',{name:'feed',item_id:'ref'}],
  ['post','/api/items/:id/feedings',{fed_date:'2026-12-01',nutrient_type_id:'ref'}],
];
for (const [index,[method,url,body]] of referenceWrites.entries()) {
  test(`foreign reference write ${index} denies inaccessible object before mutation`,async()=>{
    const f=fixture({query:async sql=>/SELECT id FROM items WHERE|INSERT INTO|UPDATE nutrient_types/.test(sql)?{rows:[{id:'owned-plant'}],rowCount:1}:{rows:[],rowCount:0}});
    const r=await f.request(method,url,body,{params:{id:'owned-plant'}});
    assert.equal(r.statusCode,403);
    assert.equal(f.queries.some(q=>/INSERT INTO|UPDATE nutrient_types/.test(q.sql)),false);
  });
  test(`reference write ${index} preserves admitted and absent-reference contracts`,async()=>{
    for(const admitted of [true,false]) {
      const f=fixture({query:async()=>({rows:[{id:'authorized'}],rowCount:1})});
      const payload=admitted?body:Object.fromEntries(Object.entries(body).filter(([key])=>!['item_id','parent_item_id','pollinator_item_id','receiver_item_id','offspring_item_id','nutrient_type_id'].includes(key)));
      const r=await f.request(method,url,payload,{params:{id:'owned-plant'}});
      assert.equal(r.statusCode,method==='put'?200:201);
      if(admitted && !body.nutrient_type_id) {
        const authorization=f.queries.find(q=>/SELECT i.id FROM items/.test(q.sql));
        assert.ok(authorization);
        assert.match(authorization.sql,/i.user_id = \$2 OR EXISTS/);
        assert.match(authorization.sql,/st.quantity > 0/);
      }
    }
  });
}

for(const [url,base,refs] of [
  ['/api/items/:id/parents','pp', [['i','parent_item_id']]],
  ['/api/items/:id/pollination','pe', [['p','pollinator_item_id'],['r','receiver_item_id'],['o','offspring_item_id']]],
  ['/api/nutrients','nt', [['i','item_id']]],
  ['/api/items/:id/feedings','fl', [['nt','nutrient_type_id']]],
]) test(`reference reads independently scope joins and expose only authorized reference IDs: ${url}`,async()=>{
    const f=fixture();
    assert.equal((await f.request('get',url,{}, {params:{id:'owned'}})).statusCode,200);
    const sql=f.queries[0].sql;
    assert.doesNotMatch(sql,new RegExp(`SELECT\\s+${base}\\.\\*`));
    for(const [alias,field] of refs) {
      assert.match(sql,new RegExp(`${alias}\\.id AS ${field}`));
      if(alias==='nt') assert.match(sql,/LEFT JOIN nutrient_types nt ON nt.id = fl.nutrient_type_id AND nt.user_id = \$2/);
      else {
        assert.match(sql,new RegExp(`LEFT JOIN items ${alias} ON [^\\n]+ AND \\(${alias}\\.user_id = \\$[12] OR EXISTS`));
        assert.match(sql,/st.quantity > 0/);
      }
    }
});

for(const url of ['/api/movements','/api/dashboard']) test(`movement endpoints independently redact inaccessible IDs and names: ${url}`,async()=>{
  const f=fixture({query:async()=>({rows:[{count:'0'}]})});
  assert.equal((await f.request('get',url)).statusCode,200);
  const sql=f.queries.find(q=>/FROM movements m/.test(q.sql)).sql;
  const select=sql.slice(0,sql.indexOf('FROM movements m'));
  assert.doesNotMatch(select,/m\.\*|m\.from_location_id|m\.to_location_id/);
  assert.match(select,/fl.id AS from_location_id/);
  assert.match(select,/tl.id AS to_location_id/);
  for(const alias of ['fl','tl']) assert.match(sql,new RegExp(`LEFT JOIN locations ${alias} ON [^\\n]+ AND ${alias}\\.space_id IN \\(SELECT space_id FROM space_members WHERE user_id = \\$1\\)`));
  assert.match(sql,/m.user_id = \$1/,'retains own movement history');
});

test('dashboard item eligibility requires positive shared stock',async()=>{
  const f=fixture({query:async()=>({rows:[{count:'0'}]})});
  assert.equal((await f.request('get','/api/dashboard')).statusCode,200);
  const sql=f.queries.find(q=>/SELECT COUNT\(DISTINCT i.id\).*FROM items i/s.test(q.sql)).sql;
  assert.match(sql,/st\.quantity > 0/);
  assert.match(sql,/i\.user_id = \$1/);
});

test('dashboard restock independently scopes placements and current item entitlement',async()=>{
  const f=fixture({query:async()=>({rows:[{count:'0'}]})});
  assert.equal((await f.request('get','/api/dashboard')).statusCode,200);
  const sql=f.queries.find(q=>/i.restock_threshold IS NOT NULL/.test(q.sql)).sql;
  assert.match(sql,/JOIN locations sl ON sl.id = s.location_id/);
  assert.match(sql,/sl.space_id IN \(SELECT space_id FROM space_members WHERE user_id = \$1\)/);
  assert.match(sql,/st.item_id = i.id AND st.quantity > 0/);
  assert.match(sql,/i.user_id = \$1 OR EXISTS/);
  assert.match(sql,/s.quantity <= i.restock_threshold/,'zero stock remains a valid restock candidate for an entitled item');
});

test('item creation preserves an explicit zero restock threshold',async()=>{
  const f=fixture({query:async(sql)=>/INSERT INTO items/.test(sql)?{rows:[{id:'created'}]}:{rows:[]}});
  const r=await f.request('post','/api/items',{type:'consumable',name:'fixture',restock_threshold:0});
  assert.equal(r.statusCode,201);
  assert.equal(f.queries.find(q=>/INSERT INTO items/.test(q.sql)).params[12],0);
});

test('ordinary location updates cannot manufacture icon media entitlement',async()=>{
  const f=fixture({query:async()=>({rows:[{id:'own'}]})});
  const denied=await f.request('put','/api/locations/:id',{icon_url:'/location-icons/foreign.jpg'},{params:{id:'own'}});
  assert.equal(denied.statusCode,400);
  assert.equal(f.queries.length,0);
  assert.equal((await f.request('put','/api/locations/:id',{name:'renamed'},{params:{id:'own'}})).statusCode,200);
});

test('A1 other stock mutations reject foreign item before writes',async()=>{
  for(const action of ['check-out','adjust','transfer']) {
    const f=fixture({query:allowedQuery});
    const r=await f.request('post',`/api/stock/${action}`,{item_id:'foreign',location_id:'loc-a',from_location_id:'loc-a',to_location_id:'loc-b',quantity:1});
    assert.equal(r.statusCode,403,action);
    assert.equal(f.queries.some(q=>/INSERT INTO stock|UPDATE stock/.test(q.sql)),false);
  }
});
