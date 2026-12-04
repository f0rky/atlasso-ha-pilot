'use strict';
const assert = require('node:assert/strict');

const options = () => ({ ha_url: 'https://ha.example.test', database_url: 'postgresql://pilot:synthetic@db.example.test/pilot', database_ssl: true, database_dedicated: true });

function qualifyLauncher(launcher) {
  const env = { PATH: '/fixture/bin', WORKOS_API_KEY: 'inherited', APP_URL: 'https://old.test', OPENAI_API_KEY: 'inherited', HA_ALLOW_HTTP_LOOPBACK: 'true', ATLASSO_AUTH_PROVIDERS: 'workos', PGHOST: 'old', SESSION_SECRET: 'old' };
  let reads = 0; let starts = 0;
  const result = launcher.run({ readOptions: () => { reads++; return JSON.stringify(options()); }, env, start: () => { starts++; assert.equal(env.ATLASSO_AUTH_PROVIDERS, 'home_assistant'); assert.equal(env.DATABASE_URL, options().database_url); return 'started'; } });
  assert.equal(result, 'started'); assert.equal(reads, 1); assert.equal(starts, 1);
  for (const key of ['WORKOS_API_KEY', 'APP_URL', 'OPENAI_API_KEY', 'HA_ALLOW_HTTP_LOOPBACK', 'PGHOST', 'SESSION_SECRET']) assert.equal(env[key], undefined, key);
  assert.equal(env.PATH, '/fixture/bin');
  for (const raw of ['{', '{}', JSON.stringify({...options(), database_dedicated:false})]) {
    const before = { APP_URL: 'unchanged' }; let calls = 0;
    assert.throws(() => launcher.run({ readOptions: () => raw, env: before, start: () => calls++ }), /^Error: Invalid HA app options$/);
    assert.equal(calls, 0); assert.deepEqual(before, {APP_URL:'unchanged'});
  }
  let calls = 0;
  assert.throws(() => launcher.run({ readOptions: () => { throw Error('private path detail'); }, env: {}, start: () => calls++ }), /^Error: Unable to read HA app options$/);
  assert.equal(calls, 0);
}

function qualifyLauncherCLI() {
  const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
  const file = path.join(__dirname,'../ha-package/launcher.js');
  const source = fs.readFileSync(file,'utf8'); const main = {exports:{}}; const output = [];
  const restrictedRequire = name => {
    if (name === './options') return require('../ha-package/options');
    if (name === 'node:assert/strict') return assert;
    throw new Error(`launcher selftest attempted unexpected import: ${name}`);
  };
  restrictedRequire.main = main;
  const processFixture = {argv:['node',file,'--selftest'],env:{PRIVATE_SENTINEL:'not used'},exitCode:0};
  vm.runInNewContext(source,{require:restrictedRequire,module:main,exports:main.exports,process:processFixture,Buffer,JSON,console:{log:line => output.push(line),error:line => output.push(line)}},{filename:file,timeout:1000});
  assert.equal(processFixture.exitCode,0,'launcher selftest must branch before /data and require only its runtime adapter');
  assert.ok(output.some(line => line.startsWith('SELFTEST PASS HA launcher')));
}

function qualifyStage(helper) {
  const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
  const scratch = require('node:os').tmpdir();
  const fixture = fs.mkdtempSync(path.join(scratch, 'ha-stage-selftest-'));
  try {
    const root = path.join(fixture, 'source'); const base = path.join(fixture, 'outputs');
    fs.mkdirSync(root); fs.mkdirSync(base);
    const put = (name, data) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file, data); };
    // Canonical metadata/recipe bytes, synthetic application payload only.
    assert.ok(helper.REVIEWED_FILES.includes('ha-package/bootstrap.py'),'bootstrap must be an exact reviewed source');
    assert.ok(helper.REVIEWED_FILES.includes('tests/ha-bootstrap.test.js'),'bootstrap owning qualification test must be included');
    for (const name of helper.REVIEWED_FILES) put(name, `synthetic ${name}\n`);
    put('package.json', JSON.stringify({name:'synthetic-ha-fixture',version:'0.0.0',type:'commonjs'}));
    for (const name of ['Dockerfile', '.dockerignore', 'ha-package/staging.json', 'ha-package/repository.yaml', 'ha-package/atlasso/config.yaml', 'ha-package/atlasso/build.yaml', 'ha-package/options.js', 'ha-package/launcher.js']) put(name, fs.readFileSync(path.join(__dirname, '..', name)));
    // Synthetic recipe models the parent's required runtime integration; never edit the real recipe here.
    let fixtureRecipe = fs.readFileSync(path.join(root,'Dockerfile'),'utf8');
    if (!fixtureRecipe.includes('ha-package/launcher.js')) fixtureRecipe = fixtureRecipe.replace('USER node','COPY --chown=node:node ha-package/options.js ha-package/launcher.js ha-package/bootstrap.py ./ha-package/\nUSER node');
    if (!fixtureRecipe.includes('COPY --chown=node:node ha-package/atlasso ')) fixtureRecipe = fixtureRecipe.replace('COPY --chown=node:node scripts ./scripts','COPY --chown=node:node scripts ./scripts\nCOPY --chown=node:node ha-package/atlasso ./ha-package/atlasso\nCOPY --chown=node:node ha-package/staging.json ha-package/repository.yaml ./ha-package/');
    put('Dockerfile',fixtureRecipe);
    for (const name of ['.env', 'data', 'node_modules']) fs.symlinkSync('/nonexistent/private-fixture', path.join(root, name));
    put('public/private-unreviewed.txt', 'DO NOT COPY'); put('untracked-arbitrary.js', 'DO NOT COPY');
    put('ha-package/atlasso/private-unreviewed.json','DO NOT COPY');
    const a = path.join(base,'a'); const b = path.join(base,'b');
    const first = helper.stage({root, output:a, permittedBase:base});
    const second = helper.stage({root, output:b, permittedBase:base});
    // Supervisor StoreData._find_app_configs: **/config.*, ignore any dot/rootfs
    // path component; suffix must be .json/.yaml/.yml. Do not stop at the first app.
    const discovered = [];
    const walk = dir => { for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const file = path.join(dir,entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/^config\.(json|yaml|yml)$/.test(entry.name) && !path.relative(a,file).split(path.sep).some(part => part.startsWith('.') || part === 'rootfs')) discovered.push(path.relative(a,file));
    }};
    walk(a);
    assert.deepEqual(discovered,['atlasso/config.yaml'],'exactly one recursively discoverable HA app config');
    assert.deepEqual(first,second, 'manifest must be independent of absolute paths and timestamps');
    assert.deepEqual(first.recipe.transformations, [
      'materialize reviewed global NODE_BASE default',
      'select HA-only root bootstrap; drop privilege before Node application',
      'hide qualification template from recursive HA discovery; preserve image destination',
    ], 'manifest must disclose the staged root-bootstrap selection, not just a CMD change');
    const manifest = JSON.parse(fs.readFileSync(path.join(a,'manifest.json'),'utf8'));
    assert.deepEqual(manifest,first);
    for (const record of manifest.files) {
      const bytes = fs.readFileSync(path.join(a,record.path));
      assert.equal(bytes.length,record.size); assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), record.sha256);
    }
    assert.equal(fs.existsSync(path.join(a,'atlasso/.env')),false);
    assert.equal(fs.existsSync(path.join(a,'atlasso/data')),false);
    assert.equal(fs.existsSync(path.join(a,'atlasso/node_modules')),false);
    assert.equal(fs.existsSync(path.join(a,'atlasso/public/private-unreviewed.txt')),false);
    assert.equal(fs.existsSync(path.join(a,'atlasso/untracked-arbitrary.js')),false);
    assert.equal(fs.existsSync(path.join(a,'atlasso/ha-package/atlasso/private-unreviewed.json')),false);
    for (const name of ['ha-package/atlasso/config.yaml','ha-package/atlasso/build.yaml','ha-package/staging.json','ha-package/repository.yaml']) {
      assert.ok(manifest.sources.some(record => record.path === name), `metadata source ${name}`);
      assert.deepEqual(fs.readFileSync(path.join(a,'atlasso',name.replace(/^ha-package\/atlasso\//,'ha-package/.qualification/atlasso/'))),fs.readFileSync(path.join(root,name)));
    }
    const recipe = fs.readFileSync(path.join(a,'atlasso/Dockerfile'),'utf8');
    const original = fs.readFileSync(path.join(root,'Dockerfile'),'utf8');
    const pin = JSON.parse(fs.readFileSync(path.join(root,'ha-package/atlasso/build.yaml'),'utf8')).args.NODE_BASE;
    const suffix = '\nUSER root\nCMD ["python3", "ha-package/bootstrap.py"]\n';
    const bareOriginal = original.endsWith(suffix) ? original.slice(0,-suffix.length) : original;
    assert.equal(recipe, bareOriginal.replace(/^ARG NODE_BASE\s*$/m, `ARG NODE_BASE=${pin}`).replace('COPY --chown=node:node ha-package/atlasso ./ha-package/atlasso','COPY --chown=node:node ha-package/.qualification/atlasso ./ha-package/atlasso') + suffix);
    assert.ok(recipe.endsWith('FROM runtime AS app\n'+suffix),'HA-only final stage runs the bounded bootstrap');
    assert.ok(!recipe.split('FROM runtime AS app')[1].includes('"node"'),'no root app server CMD');
    const runtime = original.split('FROM ${NODE_BASE} AS runtime')[1].split('FROM runtime AS qualification')[0];
    assert.deepEqual([...runtime.matchAll(/^CMD (.+)$/gm)].map(match => match[1]),['["node", "server.js"]']);
    assert.equal(fs.readFileSync(path.join(root,'Dockerfile'),'utf8'), original,'source recipe is never rewritten');
    for (const name of ['ha-package/bootstrap.py','tests/ha-bootstrap.test.js']) {
      assert.ok(manifest.sources.some(record => record.path === name));
      assert.equal(fs.readFileSync(path.join(a,'atlasso',name),'utf8'),`synthetic ${name}\n`);
    }
    assert.ok(recipe.indexOf('ARG NODE_BASE=') < recipe.indexOf('FROM '));
    put('Dockerfile',recipe);
    helper.stage({root,output:path.join(base,'restaged'),permittedBase:base});
    assert.equal(fs.readFileSync(path.join(base,'restaged/atlasso/Dockerfile'),'utf8'),recipe,'exact reviewed staged recipe is idempotent');
    put('Dockerfile',original.replace(/^ARG NODE_BASE(?:=[^\r\n]*)?$/m,`ARG NODE_BASE=${pin}`));
    helper.stage({root,output:path.join(base,'pinned'),permittedBase:base});
    assert.equal(fs.readFileSync(path.join(base,'pinned/atlasso/Dockerfile'),'utf8'),recipe);
    const rejectedRecipe = path.join(base,'rejected-recipe');
    for (const bad of ['node:latest',pin.replace(/.$/,'0')]) {
      put('Dockerfile',original.replace(/^ARG NODE_BASE(?:=[^\r\n]*)?$/m,`ARG NODE_BASE=${bad}`));
      assert.throws(() => helper.stage({root,output:rejectedRecipe,permittedBase:base}), /reviewed global NODE_BASE/);
    }
    for (const badSuffix of [
      '\nUSER root\nCMD ["node", "server.js"]\n',
      suffix + suffix,
      '\nUSER root\n',
      '\nUSER node\nCMD ["python3", "ha-package/bootstrap.py"]\n',
    ]) {
      put('Dockerfile',bareOriginal + badSuffix);
      assert.throws(() => helper.stage({root,output:rejectedRecipe,permittedBase:base}), /unreviewed root recipe structure/);
    }
    for (const mapping of ['ha-package/atlasso ./wrong', 'ha-package/atlasso/private-unreviewed.json ./ha-package/', 'ha-package ./ha-package/', 'ha-package/staging.json ./ha-package/', 'ha-package/atlasso ./ha-package/']) {
      put('Dockerfile',original.replace('FROM runtime AS app',`COPY --chown=node:node ${mapping}\nFROM runtime AS app`));
      assert.throws(() => helper.stage({root,output:rejectedRecipe,permittedBase:base}), /unreviewed COPY/);
    }
    put('Dockerfile',original);
    const originalConfig = fs.readFileSync(path.join(root,'ha-package/atlasso/config.yaml'),'utf8');
    for (const delta of [
      {supervisor_api:true}, {homeassistant_api:true}, {docker_api:true},
      {privileged:['SYS_ADMIN']}, {host_pid:true}, {map:['config:rw']},
      {devices:['/dev/example']}, {startup:'services'}, {slug:'another_app'},
    ]) {
      put('ha-package/atlasso/config.yaml',JSON.stringify({...JSON.parse(originalConfig),...delta}));
      assert.throws(() => helper.stage({root,output:rejectedRecipe,permittedBase:base}), /unreviewed HA metadata/);
      assert.equal(fs.existsSync(rejectedRecipe),false,'privilege changes must fail before staging');
    }
    put('ha-package/atlasso/config.yaml',originalConfig);
    qualifyLauncher(require(path.join(a,'atlasso/ha-package/launcher.js')));
    qualifyLauncherCLI();
    assert.equal(helper.verifyPackage(a,manifest),true);
    const damaged = manifest.files[0];
    fs.appendFileSync(path.join(a,damaged.path),'tampered');
    assert.throws(() => helper.verifyPackage(a,manifest), /staged verification failed/);
    assert.throws(() => helper.stage({root,output:a,permittedBase:base}), /fresh output/);
    fs.mkdirSync(path.join(base,'empty'));
    assert.throws(() => helper.stage({root,output:path.join(base,'empty'),permittedBase:base}), /fresh output/);
    assert.throws(() => helper.stage({root,output:'relative',permittedBase:base}), /absolute output/);
    assert.throws(() => helper.stage({root,output:path.join(fixture,'escape'),permittedBase:base}), /output boundary/);
    fs.symlinkSync(base,path.join(fixture,'alias'));
    assert.throws(() => helper.stage({root,output:path.join(fixture,'alias','bad'),permittedBase:path.join(fixture,'alias')}), /symlink/);
    fs.unlinkSync(path.join(root,'server.js')); fs.symlinkSync('/nonexistent/private-fixture',path.join(root,'server.js'));
    const rejected = path.join(base,'rejected');
    assert.throws(() => helper.stage({root,output:rejected,permittedBase:base}), /source.*regular/);
    assert.equal(fs.existsSync(rejected),false, 'validate complete input before first output write');
    put('server-new.js','unreviewed');
    fs.unlinkSync(path.join(root,'server.js')); put('server.js','synthetic server');
    put('Dockerfile',original.replace('FROM runtime AS app','COPY server-new.js ./\nFROM runtime AS app'));
    assert.throws(() => helper.stage({root,output:rejected,permittedBase:base}), /unreviewed COPY/);
    put('Dockerfile',original.replace(/^COPY .*ha-package\/launcher\.js.*\n/m,''));
    assert.throws(() => helper.stage({root,output:rejected,permittedBase:base}), /HA runtime COPY/);
    put('Dockerfile',original.replace(/^COPY .*ha-package\/pilot-ca\.crt.*\n/m,''));
    assert.throws(() => helper.stage({root,output:rejected,permittedBase:base}), /HA CA startup integration/);
    put('Dockerfile',original.replace('NODE_EXTRA_CA_CERTS=/app/ha-package/pilot-ca.crt','NODE_EXTRA_CA_CERTS=/caller/ca.crt'));
    assert.throws(() => helper.stage({root,output:rejected,permittedBase:base}), /HA CA startup integration/);
    put('Dockerfile',original); put('ha-package/atlasso/build.yaml',JSON.stringify({args:{NODE_BASE:'node:latest'}}));
    assert.throws(() => helper.stage({root,output:rejected,permittedBase:base}), /reviewed Node base/);
    put('ha-package/atlasso/build.yaml',JSON.stringify({args:{NODE_BASE:pin}}));
    const large = fs.openSync(path.join(root,'server.js'),'w'); fs.ftruncateSync(large,helper.MAX_FILE_BYTES+1); fs.closeSync(large);
    assert.throws(() => helper.stage({root,output:rejected,permittedBase:base}), /source size/);
    return { files:manifest.files.length, deterministic:true, fixtureOnly:true };
  } finally { fs.rmSync(fixture,{recursive:true,force:true}); }
}

module.exports = { qualifyLauncher, qualifyStage };
if (require.main === module) {
  const test = require('node:test');
  test('stager actually stages deterministic fixture packages and rejects unsafe inputs', () => {
    const fs = require('node:fs'); const path = require('node:path');
    const file = path.join(__dirname, '../scripts/stage-ha-package.js');
    assert.ok(fs.existsSync(file), 'HA staging helper implementation must exist');
    qualifyStage(require(file));
  });
  test('staging fixtures use the configured temporary root', () => {
    const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os');
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-stage-temp-root-'));
    const oldTemp = process.env.TMPDIR; const original = fs.mkdtempSync;
    process.env.TMPDIR = parent;
    let observed = 0;
    fs.mkdtempSync = function(prefix, ...args) {
      observed++;
      assert.equal(path.dirname(prefix), parent, 'fixtures must honor TMPDIR, including in qualification images');
      return original.call(fs, prefix, ...args);
    };
    try {
      qualifyStage(require('../scripts/stage-ha-package'));
      assert.ok(observed > 0);
    } finally {
      fs.mkdtempSync = original;
      if (oldTemp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTemp;
      fs.rmSync(parent, {recursive:true,force:true});
    }
  });
  test('launcher owns validated options and removes inherited sensitive fallback configuration', () => {
    const fs = require('node:fs'); const path = require('node:path');
    const file = path.join(__dirname, '../ha-package/launcher.js');
    assert.ok(fs.existsSync(file), 'HA launcher implementation must exist');
    qualifyLauncher(require(file));
    qualifyLauncherCLI();
  });
}
