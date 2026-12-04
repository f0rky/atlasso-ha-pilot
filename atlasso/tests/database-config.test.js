'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function readPoolOptions(filename, env) {
  let options;
  const fakeRequire = (name) => {
    if (name === 'pg') return { Pool: class { constructor(config) { options = config; } on() {} } };
    if (name === 'dotenv') return { config() {} };
    if (name === 'path' || name === 'fs') return require(name);
    throw new Error(`Unexpected database configuration import: ${name}`);
  };
  let source = fs.readFileSync(path.join(__dirname, '..', filename), 'utf8');
  // Inspect the migration runner's actual Pool construction, without invoking its lifecycle.
  if (filename === 'scripts/migrate.js') source = source.slice(0, source.indexOf('async function migrate()'));
  vm.runInNewContext(source, { require: fakeRequire, process: { env }, module: { exports: {} }, __dirname: path.dirname(path.join(__dirname, '..', filename)), console });
  assert.ok(options, `${filename} must construct a pool`);
  return options;
}

function run() {
  for (const filename of ['db.js', 'scripts/migrate.js']) {
    const secure = readPoolOptions(filename, { DATABASE_URL: 'postgresql://fixture@db.invalid/test' });
    assert.equal(secure.ssl.rejectUnauthorized, true, `${filename} must validate remote database certificates by default`);
    const local = readPoolOptions(filename, { DATABASE_URL: 'postgresql://fixture@127.0.0.1:55437/test', DATABASE_SSL: 'false' });
    assert.equal(local.ssl, false, `${filename} must retain explicit local plaintext configuration`);
  }
  console.log('database-config tests PASS');
}

if (require.main === module) run();
module.exports = { run };
