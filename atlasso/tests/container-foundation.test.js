'use strict';
// Static packaging contracts only. Does not invoke Docker, app startup, DB or providers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');

test('container context explicitly excludes private and mutable inputs', () => {
  const filename = path.join(root, '.dockerignore');
  assert.ok(fs.existsSync(filename), 'private container context rules must exist');
  const rules = fs.readFileSync(filename, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  for (const required of ['.git', '.env', '.env.*', '**/.env', '**/.env.*', 'node_modules', 'data', 'logs', '*.log', 'state', 'reports', '.hermes']) assert.ok(rules.includes(required), required);
  assert.ok(rules.every(rule => !rule.startsWith('!')), 'do not re-include private inputs');
});

test('container recipe uses explicit runtime inputs and bounded native dependency installation', () => {
  const filename = path.join(root, 'Dockerfile');
  assert.ok(fs.existsSync(filename), 'container recipe must exist');
  const source = fs.readFileSync(filename, 'utf8');
  const build = JSON.parse(fs.readFileSync(path.join(root, 'ha-package/atlasso/build.yaml'), 'utf8'));
  require('../scripts/stage-ha-package').validateNodeBase(source, build.args.NODE_BASE);
  assert.match(source, /FROM \$\{NODE_BASE\} AS dependencies/);
  assert.match(source, /npm ci --omit=dev --ignore-scripts --no-audit --no-fund/);
  assert.match(source, /npm_config_build_from_source=true npm_config_nodedir=\/usr\/local npm rebuild canvas/);
  assert.doesNotMatch(source, /COPY\s+\.\s+\./);
  assert.match(source, /COPY --chown=node:node server\.js auth\.js db\.js/);
  assert.match(source, /ATLASSO_DATA_DIR=\/data/);
  assert.match(source, /USER node/);
  assert.match(source, /CMD \["node", "server\.js"\]/);
  assert.match(source, /FROM runtime AS app/);
});

test('runtime ships the bounded HA bootstrap without making the ordinary server root', () => {
  const source = fs.readFileSync(path.join(root,'Dockerfile'),'utf8');
  const runtime = source.split('FROM ${NODE_BASE} AS runtime')[1]?.split('FROM runtime AS qualification')[0];
  assert.ok(runtime);
  assert.match(runtime,/apt-get install -y --no-install-recommends[\s\S]*?\bpython3\b/);
  assert.match(runtime,/apt-get install -y --no-install-recommends[\s\S]*?\butil-linux\b/);
  assert.match(runtime,/^COPY --chown=node:node ha-package\/options\.js ha-package\/launcher\.js ha-package\/bootstrap\.py \.\/ha-package\/$/m);
  assert.match(runtime,/^COPY --chown=node:node ha-package\/pilot-ca\.crt \.\/ha-package\/$/m);
  assert.match(runtime,/NODE_EXTRA_CA_CERTS=\/app\/ha-package\/pilot-ca\.crt/);
  assert.deepEqual([...runtime.matchAll(/^USER (.+)$/gm)].map(match => match[1]),['node']);
  assert.deepEqual([...runtime.matchAll(/^CMD (.+)$/gm)].map(match => match[1]),['["node", "server.js"]']);
  const qualification = source.split('FROM runtime AS qualification')[1]?.split('FROM runtime AS app')[0];
  assert.match(qualification,/USER node\s+CMD \["node", "server\.js", "--selftest"\]/);
  const final = source.split('FROM runtime AS app')[1].trim();
  assert.ok(final === '' || final === 'USER root\nCMD ["python3", "ha-package/bootstrap.py"]','only HA staging can select bounded root bootstrap, never a root Node server');
});

test('Node base admits only bare or exactly reviewed global digest defaults', () => {
  const {validateNodeBase} = require('../scripts/stage-ha-package');
  const pin = JSON.parse(fs.readFileSync(path.join(root,'ha-package/atlasso/build.yaml'),'utf8')).args.NODE_BASE;
  const tail = '\nFROM ${NODE_BASE} AS dependencies\n';
  assert.equal(validateNodeBase('ARG NODE_BASE'+tail,pin),true);
  assert.equal(validateNodeBase('ARG NODE_BASE='+pin+tail,pin),true);
  for (const value of ['node:latest',pin.replace(/.$/,'0'),'"'+pin+'"','']) {
    assert.throws(() => validateNodeBase('ARG NODE_BASE='+value+tail,pin), /reviewed global NODE_BASE/);
  }
  assert.throws(() => validateNodeBase('FROM node:latest\nARG NODE_BASE='+pin+'\n',pin), /reviewed global NODE_BASE/);
  assert.throws(() => validateNodeBase('ARG NODE_BASE'+tail+'ARG NODE_BASE\n',pin), /reviewed global NODE_BASE/);
  assert.throws(() => validateNodeBase('ARG NODE_BASE=node:latest'+tail,'node:latest'), /reviewed Node base/);
});

test('runtime image includes the actual normal-startup local module closure', () => {
  const recipe=fs.readFileSync(path.join(root,'Dockerfile'),'utf8').split('FROM runtime AS qualification')[0];
  const copied=new Set(recipe.split(/\r?\n/).filter(line=>line.startsWith('COPY ')).flatMap(line=>line.split(/\s+/)));
  const seen=new Set();
  function inspect(filename) {
    if(seen.has(filename) || filename==='selftest.js') return;
    seen.add(filename);
    assert.ok(copied.has(filename), `runtime COPY missing ${filename}`);
    const source=fs.readFileSync(path.join(root,filename),'utf8');
    for(const match of source.matchAll(/require\(['"]\.\/([a-z0-9-]+)['"]\)/g)) inspect(match[1]+'.js');
  }
  inspect('server.js');
  assert.ok(seen.has('ha-runtime.js'));
  assert.ok(seen.has('identity-store.js'));
});
test('container qualification target retains the real root selftest source closure', () => {
  const filename = path.join(root, 'Dockerfile');
  assert.ok(fs.existsSync(filename), 'container recipe must exist');
  const source = fs.readFileSync(filename, 'utf8');
  const qualification = source.split('FROM runtime AS qualification')[1]?.split('FROM runtime AS app')[0];
  assert.ok(qualification, 'separate qualification stage must exist');
  for (const token of ['ha-package/atlasso', 'ha-package/staging.json', 'ha-package/repository.yaml', 'python3', 'selftest.js', 'auth-hardening.test.js', 'tests', 'scripts', 'Dockerfile', '.dockerignore', 'USER node']) assert.ok(qualification.includes(token), token);
  assert.match(qualification, /CMD \["node", "server\.js", "--selftest"\]/);
});
