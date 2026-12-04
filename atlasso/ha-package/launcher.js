'use strict';

// HA owns the options-file boundary; the ordinary root image still runs server.js.
// Never import server (or read /data) until after the --selftest branch.
function readOptions(env = process.env, io = require('node:fs')) {
  let fd;
  try {
    if (Object.hasOwn(env, 'ATLASSO_HA_BOOTSTRAP_FD')) {
      if (env.ATLASSO_HA_BOOTSTRAP_FD !== '3') throw new Error();
      fd = 3;
      // Node has no fcntl API. Linux proc exposes the inherited open-file flags;
      // this reads kernel metadata only, never reopens the root-owned options.
      const info = io.readFileSync('/proc/self/fdinfo/3', 'utf8');
      const flags = /^flags:\s+([0-7]+)$/m.exec(info);
      if (!flags || (parseInt(flags[1], 8) & 3) !== 0) throw new Error();
    } else {
      fd = io.openSync('/data/options.json', io.constants.O_RDONLY | io.constants.O_NOFOLLOW | io.constants.O_NONBLOCK);
    }
    const before = io.fstatSync(fd);
    if (!before.isFile() || before.uid !== 0 || before.gid !== 0 || before.nlink !== 1 ||
        (before.mode & 0o7777) !== 0o600 || before.size < 1 || before.size > 16384) throw new Error();
    const buffer = Buffer.alloc(16385);
    let length = 0;
    while (length < buffer.length) {
      const count = io.readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    const after = io.fstatSync(fd);
    if (length !== before.size || length > 16384 ||
        ['dev','ino','mode','uid','gid','nlink','size','mtimeMs','ctimeMs'].some(key => before[key] !== after[key])) throw new Error();
    return new (require('node:util').TextDecoder)('utf-8', {fatal:true}).decode(buffer.subarray(0,length));
  } catch {
    throw new Error('Unable to read HA app options');
  } finally {
    if (fd !== undefined) { try { io.closeSync(fd); } catch { /* terminal read result, no secret diagnostics */ } }
  }
}

function run({ env = process.env, readOptions: read = () => readOptions(env), start = () => require('../server') } = {}) {
  let raw;
  try { raw = read(); } catch { throw new Error('Unable to read HA app options'); }
  let mapped;
  try {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 16384) throw new Error();
    mapped = require('./options').optionsToEnv(JSON.parse(raw));
  } catch { throw new Error('Invalid HA app options'); }
  // Do not let supervisor/inherited shell configuration select another auth,
  // database, provider, data directory, or development-only bypass policy.
  for (const key of Object.keys(env)) {
    if (/^(ATLASSO_|HA_|WORKOS_|DATABASE_|PG|OPENAI_|SERP_|SUPERVISOR_)/.test(key) || ['APP_URL', 'SESSION_SECRET', 'HOST', 'PORT', 'NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'DOTENV_CONFIG_PATH'].includes(key)) delete env[key];
  }
  Object.assign(env, mapped);
  return start();
}

function selftest() {
  const assert = require('node:assert/strict');
  const options = JSON.parse('{"ha_url":"https://ha.example.test","database_url":"postgresql://pilot:synthetic@db.example.test/pilot","database_ssl":true,"database_dedicated":true}');
  const env = {WORKOS_API_KEY:'inherited',APP_URL:'https://old.test',OPENAI_API_KEY:'inherited',PGHOST:'old'};
  let reads = 0; let starts = 0;
  assert.equal(run({readOptions:() => { reads++; return JSON.stringify(options); },env,start:() => { starts++; return 'started'; }}),'started');
  assert.equal(reads,1); assert.equal(starts,1);
  assert.equal(env.ATLASSO_AUTH_PROVIDERS,'home_assistant');
  assert.equal(env.DATABASE_URL,options.database_url);
  for (const key of ['WORKOS_API_KEY','APP_URL','OPENAI_API_KEY','PGHOST']) assert.equal(env[key],undefined);
  for (const raw of ['{','{}',JSON.stringify({...options,database_dedicated:false})]) {
    assert.throws(() => run({readOptions:() => raw,env:{},start:() => { starts++; }}), /Invalid HA app options/);
  }
  assert.equal(starts,1);
  console.log('SELFTEST PASS HA launcher (synthetic options, injected read/start; no /data or server)');
}
module.exports = { run, selftest, readOptions };
if (require.main === module) {
  if (process.argv.length === 3 && process.argv[2] === '--selftest') {
    try { selftest(); } catch { console.error('SELFTEST FAIL HA launcher'); process.exitCode = 1; }
  } else if (process.argv.length === 2) {
    try { run(); } catch { console.error('HA app launch refused (options or startup failure)'); process.exitCode = 1; }
  } else {
    console.error('Usage: node ha-package/launcher.js [--selftest]'); process.exitCode = 1;
  }
}
