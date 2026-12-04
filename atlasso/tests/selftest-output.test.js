'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');

for (const failure of [false,true]) {
  test(`actual selftest CLI drains stdout and stderr before ${failure ? 'failure' : 'success'} exit`, async () => {
    const pending = []; const exits = []; const completed = [];
    const stdout = {write(value, callback) { pending.push({stream:'stdout',callback}); return false; }};
    const stderr = {write(value, callback) { pending.push({stream:'stderr',callback}); return false; }};
    const processFixture = {argv:['node','server.js','--selftest'],stdout,stderr,exit:code => exits.push(code)};
    vm.runInNewContext(source,{
      process:processFixture,
      require(name) {
        assert.equal(name,'./selftest','normal app and environment must not be imported');
        return {run:async () => { stdout.write('owning tests and final totals'); if (failure) throw Error('fixture failure'); }};
      },
      console:{error:(...args) => stderr.write(args.join(' '))},
    },{filename:'server.js',timeout:1000});
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(exits,[],'a successful child result must not truncate queued output');
    while (pending.length) {
      const item = pending.shift(); completed.push(item.stream);
      if (item.callback) item.callback();
      if (pending.length) assert.deepEqual(exits,[],'exit only after both stream drains');
    }
    assert.deepEqual(exits,[failure ? 1 : 0]);
    assert.ok(completed.includes('stdout') && completed.includes('stderr'));
  });
}
