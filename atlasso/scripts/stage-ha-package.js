'use strict';
// Offline local-package materializer. No build, registry, HA, database or child process operations.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const PROFILE = '/home/bretthealy/.hermes/profiles/atlasso';
const OUTPUT_BASE = `${PROFILE}/cache/scratch/evidence`;
const NODE_BASE = 'docker.io/library/node:22.23.4-bookworm-slim@sha256:aaa4b5baf1ecff3b283486bb1f90405cdda225a3e6f79660d2c559fa510a7292';
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
// Explicit reviewed paths, not directory traversal or git-untracked discovery.
// Newly added files require a review of this list; directory COPY is never a wildcard admission.
const ROOT_FILES = `package.json package-lock.json server.js auth.js db.js atlasso-id.js lookup-plugins.js openfoodfacts.js product-cache.js resolution-core.js ha-runtime.js ha-schema.js ha-config.js ha-connection.js ha-ingress.js ha-provider.js identity-store.js html-pages.js selftest.js auth-hardening.test.js Dockerfile .dockerignore`.split(' ');
const PUBLIC_FILES = `app.js capture-core.js draft-state.js enrich.html favicon.png icon-192.png icon-512.png index.html invite.html item.html items.html location.html locations.html manifest.json niimprint.js nutrients.html onboarding.html pending.html scan.html scanning-worker.js settings.html shopping.html style.css sw.js account-identities.js app-url.js vendor/html5-qrcode.min.js vendor/leaflet.min.css vendor/leaflet.min.js vendor/niimbluelib.min.js vendor/quagga2.min.js`.split(' ').map(f => `public/${f}`);
const MIGRATION_FILES = `001_initial.sql 002_spaces_geo.sql 003_plant_module.sql 004_space_sharing.sql 005_auth_identities.sql`.split(' ').map(f => `migrations/${f}`);
const TEST_FILES = `backend-hardening.test.js barcode-context.test.js barcode-hardening-contract.test.js capture-core.test.js container-foundation.test.js database-config.test.js dependency-hardening.test.js draft-state.test.js frontend-hardening.test.js product-cache.test.js resolution-core.test.js scanner-flow-contract.test.js ha-account-ui.test.js ha-auth.test.js ha-config.test.js ha-connection.test.js ha-html-pages.test.js ha-ingress.test.js ha-linking.test.js ha-package.test.js ha-prefix-frontend.test.js ha-provider.test.js ha-runtime.test.js ha-schema.test.js identity-store.test.js ha-stage-package.test.js ha-bootstrap.test.js ha-release-envelope.test.js selftest-output.test.js fixtures/barcodes/README.md fixtures/barcodes/ean13_clean_5901234123457.png fixtures/barcodes/ean13_low_contrast_4006381333931.png fixtures/barcodes/invalid_non_barcode_noise.png fixtures/barcodes/manifest.json`.split(' ').map(f => `tests/${f}`);
const SCRIPT_FILES = `audit-integration.js generate_barcode_fixtures.py import-stash.js migrate.js stage-ha-package.js`.split(' ').map(f => `scripts/${f}`);
const HA_FILES = ['ha-package/options.js', 'ha-package/launcher.js', 'ha-package/bootstrap.py', 'ha-package/pilot-ca.crt'];
const REVIEWED_FILES = Object.freeze([...ROOT_FILES, ...PUBLIC_FILES, ...MIGRATION_FILES, ...TEST_FILES, ...SCRIPT_FILES, ...HA_FILES]);
const META_FILES = ['ha-package/staging.json', 'ha-package/repository.yaml', 'ha-package/atlasso/config.yaml', 'ha-package/atlasso/build.yaml'];
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;

function noSymlinkComponents(filename) {
  const absolute = path.resolve(filename);
  let current = path.parse(absolute).root;
  for (const component of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error('symlink component refused');
  }
}
function validateOutput(output, permittedBase) {
  if (typeof output !== 'string' || !path.isAbsolute(output) || output !== path.resolve(output)) throw new Error('absolute output required');
  const base = path.resolve(permittedBase);
  if (!output.startsWith(`${base}${path.sep}`)) throw new Error('output boundary refused');
  noSymlinkComponents(base);
  noSymlinkComponents(path.dirname(output));
  try { fs.lstatSync(output); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error('fresh output required (must not exist, even if empty)');
}
function readSource(root, relative) {
  const file = path.join(root, relative);
  noSymlinkComponents(path.dirname(file));
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('source must be a regular unlinked file');
  if (stat.size > MAX_FILE_BYTES) throw new Error('source size limit exceeded');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size || !opened.isFile()) throw new Error('source changed during admission');
    const data = fs.readFileSync(fd);
    if (data.length !== stat.size) throw new Error('source changed during admission');
    return data;
  } finally { fs.closeSync(fd); }
}
function validateNodeBase(recipe, reviewedBase) {
  if (reviewedBase !== NODE_BASE) throw new Error('reviewed Node base required');
  const declarations = [...recipe.matchAll(/^ARG[ \t]+NODE_BASE(?:=([^\r\n]*))?[ \t]*$/gm)];
  if (declarations.length !== 1 || declarations[0].index > recipe.indexOf('FROM ') || recipe.indexOf('FROM ') < 0 || (declarations[0][1] !== undefined && declarations[0][1] !== reviewedBase)) throw new Error('reviewed global NODE_BASE required');
  return true;
}
function copyClosure(recipe) {
  const selected = new Set();
  const directories = {public:PUBLIC_FILES, migrations:MIGRATION_FILES, tests:TEST_FILES, scripts:SCRIPT_FILES};
  for (const line of recipe.split(/\r?\n/)) {
    if (!/^COPY\s/.test(line)) continue;
    if (line === 'COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules') continue;
    const words = line.split(/\s+/).slice(1).filter(word => !word.startsWith('--chown='));
    const destination = words.pop();
    // Admit only these metadata mappings. Never traverse a newly named HA directory.
    if (words.some(word => META_FILES.includes(word) || ['ha-package/atlasso', 'ha-package/.qualification/atlasso'].includes(word))) {
      const template = words.length === 1 && ['ha-package/atlasso', 'ha-package/.qualification/atlasso'].includes(words[0]) && destination === './ha-package/atlasso';
      const descriptors = words.length === 2 && words[0] === 'ha-package/staging.json' && words[1] === 'ha-package/repository.yaml' && destination === './ha-package/';
      if (!template && !descriptors) throw new Error('unreviewed COPY metadata mapping');
      for (const entry of template ? META_FILES.filter(file => file.startsWith('ha-package/atlasso/')) : words) selected.add(entry);
      continue;
    }
    if (!['./', './public', './migrations', './tests', './scripts', './ha-package', './ha-package/'].includes(destination)) throw new Error('unreviewed COPY destination');
    for (const word of words) {
      const entries = directories[word] || (ROOT_FILES.includes(word) || HA_FILES.includes(word) ? [word] : null);
      if (!entries) throw new Error('unreviewed COPY source');
      for (const entry of entries) selected.add(entry);
    }
  }
  for (const entry of ROOT_FILES.filter(f => !['Dockerfile', '.dockerignore'].includes(f))) {
    if (!selected.has(entry)) throw new Error('reviewed COPY closure incomplete');
  }
  // Merely placing launcher bytes in context does not put them in the runtime image.
  const runtime = recipe.split('FROM ${NODE_BASE} AS runtime')[1]?.split('FROM runtime AS qualification')[0];
  if (!runtime || !/^COPY --chown=node:node ha-package\/options\.js ha-package\/launcher\.js ha-package\/bootstrap\.py \.\/ha-package\/?\s*$/m.test(runtime)) throw new Error('HA runtime COPY integration required');
  if (!/^COPY --chown=node:node ha-package\/pilot-ca\.crt \.\/ha-package\/$/m.test(runtime) || !/^    NODE_EXTRA_CA_CERTS=\/app\/ha-package\/pilot-ca\.crt$/m.test(runtime)) throw new Error('HA CA startup integration required');
  for (const entry of HA_FILES) selected.add(entry);
  for (const entry of META_FILES) selected.add(entry);
  selected.add('Dockerfile'); selected.add('.dockerignore');
  return [...selected].sort();
}
function verifyPackage(output, manifest) {
  for (const record of manifest.files) {
    if (typeof record.path !== 'string' || record.path.startsWith('/') || record.path.split('/').some(p => p === '..' || p === '.' || p === '')) throw new Error('staged verification failed');
    const bytes = readSource(output,record.path);
    if (bytes.length !== record.size || hash(bytes) !== record.sha256) throw new Error('staged verification failed');
  }
  return true;
}
function stage({root = path.resolve(__dirname, '..'), output, permittedBase = OUTPUT_BASE}) {
  validateOutput(output, permittedBase);
  noSymlinkComponents(root);
  const recipeBytes = readSource(root, 'Dockerfile');
  const recipe = recipeBytes.toString('utf8');
  const metaBytes = Object.fromEntries(META_FILES.map(f => [f, readSource(root, f)]));
  const spec = JSON.parse(metaBytes['ha-package/staging.json']);
  if (spec.sourceDockerfile !== 'Dockerfile' || spec.sourceDockerignore !== '.dockerignore' || spec.templateDirectory !== 'ha-package/atlasso' || spec.optionsAdapter !== 'ha-package/options.js' || spec.nodeBaseSource !== 'ha-package/atlasso/build.yaml:args.NODE_BASE' || spec.materializeNodeBaseDefault !== true || spec.target !== 'app' || spec.platform !== 'linux/amd64' || spec.publication !== 'unapproved' || spec.database !== 'external-dedicated-fresh-pilot') throw new Error('unreviewed staging contract');
  const build = JSON.parse(metaBytes['ha-package/atlasso/build.yaml']);
  if (build.args?.NODE_BASE !== NODE_BASE) throw new Error('reviewed Node base required');
  validateNodeBase(recipe, build.args.NODE_BASE);
  const haSuffix = '\nUSER root\nCMD ["python3", "ha-package/bootstrap.py"]\n';
  const bareRecipe = recipe.endsWith(haSuffix) ? recipe.slice(0, -haSuffix.length) : recipe;
  if (!/FROM runtime AS app\s*$/.test(bareRecipe)) throw new Error('unreviewed root recipe structure');
  const config = JSON.parse(metaBytes['ha-package/atlasso/config.yaml']);
  const metadataKeys = new Set('name version slug description arch startup boot init ingress ingress_port panel_title panel_icon ports ports_description host_network supervisor_api homeassistant_api full_access docker_api options schema'.split(' '));
  if (!config || Array.isArray(config) || Object.keys(config).some(key => !metadataKeys.has(key)) || config.slug !== 'atlasso_ha_pilot' || config.startup !== 'application' || config.supervisor_api !== false || config.homeassistant_api !== false || config.docker_api !== false || JSON.stringify(config.arch) !== '["amd64"]' || config.boot !== 'manual' || config.init !== true || config.ingress !== true || config.ingress_port !== 8099 || JSON.stringify(config.ports) !== '{"3007/tcp":null}' || config.image !== undefined || config.host_network !== false || config.full_access !== false) throw new Error('unreviewed HA metadata');
  const closure = copyClosure(recipe);
  const sources = new Map(closure.map(f => [f, metaBytes[f] || (f === 'Dockerfile' ? recipeBytes : readSource(root, f))]));
  let total = 0;
  for (const bytes of sources.values()) total += bytes.length;
  if (sources.size > 256 || total > MAX_TOTAL_BYTES) throw new Error('source total limit exceeded');
  const payload = new Map();
  payload.set('repository.yaml', Buffer.from(json(JSON.parse(metaBytes['ha-package/repository.yaml']))));
  payload.set('atlasso/config.yaml', Buffer.from(json(config)));
  payload.set('atlasso/build.yaml', Buffer.from(json(build)));
  for (const [name, bytes] of sources) payload.set(`atlasso/${name.replace(/^ha-package\/atlasso\//, 'ha-package/.qualification/atlasso/')}`, bytes);
  payload.set('atlasso/Dockerfile', Buffer.from(bareRecipe.replace(/^ARG NODE_BASE\s*$/m, `ARG NODE_BASE=${NODE_BASE}`).replace('COPY --chown=node:node ha-package/atlasso ./ha-package/atlasso', 'COPY --chown=node:node ha-package/.qualification/atlasso ./ha-package/atlasso') + haSuffix));
  const manifest = {
    format:1, target:'app', platform:'linux/amd64', publication:'unapproved',
    recipe:{source:'Dockerfile', sha256:hash(recipeBytes), transformations:['materialize reviewed global NODE_BASE default', 'select HA-only root bootstrap; drop privilege before Node application', 'hide qualification template from recursive HA discovery; preserve image destination']},
    sources:[...sources].map(([name,bytes]) => ({path:name,size:bytes.length,sha256:hash(bytes)})).sort((a,b) => a.path < b.path ? -1 : 1),
    files:[...payload].map(([name,bytes]) => ({path:name,size:bytes.length,sha256:hash(bytes)})).sort((a,b) => a.path < b.path ? -1 : 1),
  };
  // Admit everything before the exclusive mkdir. This is a local trusted-workspace
  // contract, not protection against another process renaming ancestor directories.
  validateOutput(output, permittedBase);
  fs.mkdirSync(output, {mode:0o700});
  try {
    for (const [name,bytes] of [...payload].sort(([a],[b]) => a < b ? -1 : 1)) {
      const destination = path.join(output,name);
      fs.mkdirSync(path.dirname(destination), {recursive:true,mode:0o700});
      fs.writeFileSync(destination,bytes,{flag:'wx',mode:0o600});
    }
    fs.writeFileSync(path.join(output,'manifest.json'),json(manifest),{flag:'wx',mode:0o600});
    verifyPackage(output,manifest);
    return manifest;
  } catch (error) {
    // Preserve partial evidence; never recursively delete a caller's output tree.
    throw new Error('staging failed; preserve incomplete fresh output', {cause:error});
  }
}

function selftest() {
  // Trusted-code no-egress/child guards: installed before importing the owning suite.
  // They measure attempted transports, not kernel-level confinement.
  const restore = []; let attempts = 0;
  const block = () => { attempts++; throw new Error('selftest external operation denied'); };
  const patch = (object,key) => { const old = object[key]; object[key] = block; restore.push(() => { object[key] = old; }); };
  for (const [module,keys] of Object.entries({http:['request','get'],https:['request','get'],net:['connect','createConnection'],tls:['connect'],dns:['lookup','resolve','resolve4','resolve6'],dgram:['createSocket'],child_process:['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']})) {
    const object = require(`node:${module}`); for (const key of keys) patch(object,key);
  }
  patch(require('node:net').Socket.prototype,'connect');
  patch(require('node:net').Server.prototype,'listen');
  patch(globalThis,'fetch');
  try {
    require('node:assert/strict').throws(() => require('node:net').connect(1,'example.test'), /denied/);
    const guardProbes = attempts; attempts = 0;
    const result = require('../tests/ha-stage-package.test').qualifyStage(module.exports);
    if (attempts !== 0) throw new Error('unexpected external attempt');
    console.log(`SELFTEST PASS HA staging ${JSON.stringify({...result,guardProbes,unexpectedExternalAttempts:attempts})}`);
  } finally { for (const undo of restore.reverse()) undo(); }
}
module.exports = {stage,selftest,verifyPackage,validateNodeBase,REVIEWED_FILES,MAX_FILE_BYTES,OUTPUT_BASE};
if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--selftest') selftest();
    else if (args.length === 3 && args[0] === 'stage' && args[1] === '--output') {
      const result = stage({output:args[2]});
      console.log(JSON.stringify({output:args[2], files:result.files.length, manifestSha256:hash(Buffer.from(json(result)))}));
    } else throw new Error('Usage: node scripts/stage-ha-package.js --selftest | stage --output ABSOLUTE_FRESH_DIRECTORY');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
