'use strict';
// Bounded test-owned loopback TLS only. No PostgreSQL protocol, providers or private files.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const tls = require('node:tls');
const {spawn, spawnSync} = require('node:child_process');
const root = path.resolve(__dirname,'..');
const fixedCA = '/app/ha-package/pilot-ca.crt';

function bootstrapEnv() {
  const source = `import runpy,json,sys,os
b=runpy.run_path(sys.argv[1])
os.environ['NODE_EXTRA_CA_CERTS']='/caller/untrusted.crt'
os.environ['NODE_TLS_REJECT_UNAUTHORIZED']='0'
os.environ['NODE_OPTIONS']='--require /caller/preload.js'
class P:
 def harden(self): pass
 def setgroups(self,x): pass
 def setresgid(self,*x): pass
 def setresuid(self,*x): pass
 def verify(self): pass
 def execve(self,p,a,e): print(json.dumps(e)); raise b['Refused']()
class F:
 def dup2(self,*a,**kw): pass
 def close(self,*a): pass
 def closerange(self,*a): pass
try: b['launch'](10,P(),F())
except b['Refused']: pass
`;
  const child = spawnSync('python3',['-I','-B','-',path.join(root,'ha-package/bootstrap.py')],{input:source,encoding:'utf8',timeout:10000});
  assert.equal(child.status,0,child.stderr);
  return JSON.parse(child.stdout);
}

test('actual stager output has exactly one config under the Supervisor Python discovery predicate', () => {
  const helper=require('../scripts/stage-ha-package');
  let checked=false;
  require('./ha-stage-package.test').qualifyStage({...helper,stage:options=>{
    const manifest=helper.stage(options);
    if(!checked) {
      // Upstream supervisor/store/data.py StoreData._find_app_configs, with a
      // relative repository root so the operator's hidden scratch ancestors do
      // not model the nonhidden Supervisor clone root incorrectly.
      const result=spawnSync('python3',['-I','-B','-c',String.raw`
from pathlib import Path
import json
path=Path('.')
FILE_SUFFIX_CONFIGURATION=('.json','.yaml','.yml')
apps=[app for app in path.glob('**/config.*') if not [part for part in app.parts if part.startswith('.') or part == 'rootfs'] and app.suffix in FILE_SUFFIX_CONFIGURATION]
print(json.dumps(sorted(str(app) for app in apps)))
`],{cwd:options.output,encoding:'utf8',timeout:5000});
      assert.equal(result.status,0,result.stderr);
      assert.deepEqual(JSON.parse(result.stdout),['atlasso/config.yaml']);
      checked=true;
    }
    return manifest;
  }});
  assert.equal(checked,true);
});

test('public CA identity and actual bootstrap exec environment are fixed before Node imports', () => {
  const cert = fs.readFileSync(path.join(root,'ha-package/pilot-ca.crt'));
  assert.equal(crypto.createHash('sha256').update(cert).digest('hex'),'49638680e73e0dbaa077aed5014fd3c589953291f8de814b4d87be8eb5b53984');
  assert.equal(new crypto.X509Certificate(cert).ca,true);
  assert.doesNotMatch(cert.toString(),/PRIVATE KEY/);
  assert.deepEqual(bootstrapEnv(),{ATLASSO_HA_BOOTSTRAP_FD:'3',NODE_EXTRA_CA_CERTS:fixedCA});
});

// Load actual db/migration source with only the pg constructor/dotenv boundary
// injected. No .env read or SQL call is allowed; extract their real TLS settings.
const clientSource = String.raw`
const fs=require('node:fs'),vm=require('node:vm'),tls=require('node:tls'),assert=require('node:assert/strict');
const [root,kind,port,servername]=process.argv.slice(1);
let config;
class Pool {
 constructor(c) { config=c; }
 on() {}
 connect() { return new Promise(()=>{}); } // migration suspended before any SQL
}
const source=fs.readFileSync(root+(kind==='db'?'/db.js':'/scripts/migrate.js'),'utf8');
vm.runInNewContext(source,{require:n=>{
 if(n==='pg') return {Pool};
 if(n==='dotenv') return {config:()=>({})};
 if(n==='fs'||n==='path') return require('node:'+n);
 throw Error('unreviewed import '+n);
},module:{exports:{}},exports:{},__dirname:root+'/scripts',process,console});
assert.equal(config.ssl.rejectUnauthorized,true);
assert.equal(Object.keys(config.ssl).join(','),'rejectUnauthorized');
const socket=tls.connect({host:'127.0.0.1',port:Number(port),servername,...config.ssl});
socket.setTimeout(3000,()=>socket.destroy(Error('fixture deadline')));
socket.once('secureConnect',()=>{assert.equal(socket.authorized,true); console.log('VERIFIED '+kind);socket.end();});
socket.once('error',e=>{console.log('REJECTED '+e.code);process.exitCode=2;});
`;

async function nodeTLS(env, kind, port, servername) {
  return new Promise((resolve,reject) => {
    // Only this fixture translates the immutable container path into its private
    // temporary root. The production certificate/private key is never used here.
    const child=spawn(process.execPath,['-e',clientSource,root,kind,String(port),servername],{env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',b=>stdout+=b); child.stderr.on('data',b=>stderr+=b);
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('Node TLS fixture timeout'));},7000);
    child.on('error',reject);
    child.on('close',status=>{clearTimeout(timer);resolve({status,stdout,stderr});});
  });
}

test('Node startup trust verifies actual db and migration TLS policy; rejects untrusted CA and wrong SAN', {timeout:30000}, async () => {
  const fixture=fs.mkdtempSync(path.join(os.tmpdir(),'ha-envelope-tls-'));
  const openssl = args => {
    const r=spawnSync('openssl',args,{cwd:fixture,encoding:'utf8',timeout:10000,env:{PATH:'/usr/bin:/bin'}});
    assert.equal(r.status,0,r.stderr);
  };
  let server;
  try {
    openssl(['req','-x509','-newkey','rsa:2048','-nodes','-keyout','ca.key','-out','ca.crt','-days','1','-subj','/CN=Disposable test CA','-addext','basicConstraints=critical,CA:TRUE']);
    openssl(['req','-newkey','rsa:2048','-nodes','-keyout','server.key','-out','server.csr','-subj','/CN=db.fixture.test']);
    fs.writeFileSync(path.join(fixture,'extensions'),'subjectAltName=DNS:db.fixture.test\nextendedKeyUsage=serverAuth\n');
    openssl(['x509','-req','-in','server.csr','-CA','ca.crt','-CAkey','ca.key','-CAcreateserial','-out','server.crt','-days','1','-extfile','extensions']);
    server=tls.createServer({key:fs.readFileSync(path.join(fixture,'server.key')),cert:fs.readFileSync(path.join(fixture,'server.crt'))},socket=>socket.end());
    server.on('tlsClientError',()=>{});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const port=server.address().port;
    const admitted=bootstrapEnv();
    assert.equal(admitted.NODE_EXTRA_CA_CERTS,fixedCA);
    const env={...admitted,NODE_EXTRA_CA_CERTS:path.join(fixture,'ca.crt'),DATABASE_URL:'postgresql://synthetic@db.fixture.test/pilot',DATABASE_SSL:'true'};
    for(const kind of ['db','migration']) {
      const good=await nodeTLS(env,kind,port,'db.fixture.test');
      assert.equal(good.status,0,good.stdout+good.stderr); assert.match(good.stdout,/VERIFIED/);
      const untrusted=await nodeTLS({...env,NODE_EXTRA_CA_CERTS:path.join(root,'ha-package/pilot-ca.crt')},kind,port,'db.fixture.test');
      assert.equal(untrusted.status,2,untrusted.stdout+untrusted.stderr);
      assert.match(untrusted.stdout,/REJECTED (UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)/);
      const wrongSAN=await nodeTLS(env,kind,port,'wrong.fixture.test');
      assert.equal(wrongSAN.status,2,wrongSAN.stdout+wrongSAN.stderr);
      assert.match(wrongSAN.stdout,/REJECTED ERR_TLS_CERT_ALTNAME_INVALID/);
    }
  } finally {
    if(server) { server.closeAllConnections?.(); await new Promise(resolve=>server.close(resolve)); }
    fs.rmSync(fixture,{recursive:true,force:true});
  }
});
