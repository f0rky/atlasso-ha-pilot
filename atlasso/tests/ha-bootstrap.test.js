'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bootstrap = path.join(__dirname, '../ha-package/bootstrap.py');
function python(source) {
  return spawnSync('python3', ['-I', '-B', '-', bootstrap], { input: source, encoding: 'utf8', timeout: 10000 });
}
test('shared preparation preserves root options, passes readonly FD3 and drops privilege before fixed exec', () => {
  const result = python(`import runpy,sys\nb=runpy.run_path(sys.argv[1])\nb['selftest']()\nassert callable(b['launch'])\nassert callable(b['validate_options'])\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SELFTEST PASS HA bootstrap/);
  assert.match(result.stdout, /modeled ownership/);
});
test('production bootstrap selftest dispatch is hermetic', () => {
  const result = spawnSync('python3', ['-I', '-B', bootstrap, '--selftest'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /real temporary filesystem/);
});
test('invalid bootstrap arguments refuse without filesystem preparation', () => {
  const result = spawnSync('python3', ['-I', '-B', bootstrap, '--unknown'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'HA bootstrap refused');
});

test('handoff closes unrelated descriptors before fixed exec', () => {
  const result = python(String.raw`
import runpy,sys
b=runpy.run_path(sys.argv[1]); events=[]
class P:
    def harden(self): events.append('harden')
    def setgroups(self,x): assert x==[]; events.append('groups')
    def setresgid(self,*x): assert x==(1000,1000,1000); events.append('gid')
    def setresuid(self,*x): assert x==(1000,1000,1000); events.append('uid')
    def verify(self): events.append('verify')
    def execve(self,path,argv,env):
        assert events==['harden','groups','gid','uid','verify','dup','close','range']
        assert path=='/usr/local/bin/node' and argv==[path,'/app/ha-package/launcher.js']
        assert env=={'ATLASSO_HA_BOOTSTRAP_FD':'3','NODE_EXTRA_CA_CERTS':'/app/ha-package/pilot-ca.crt'}
        events.append('exec')
class F:
    def dup2(self,fd,target,inheritable): assert (fd,target,inheritable)==(10,3,True); events.append('dup')
    def close(self,fd): events.append('close')
    def closerange(self,low,high): assert low==4 and high==2147483647; events.append('range')
try: b['launch'](10,P(),F())
except b['Refused']: pass
assert 'exec' in events
`);
  assert.equal(result.status, 0, result.stderr);
});

test('metadata admission rejects ownership, type, size and per-entry races without options writes', () => {
  const result = python(String.raw`
import runpy,sys,os,stat
from types import SimpleNamespace
b=runpy.run_path(sys.argv[1])
class Model:
    def __init__(self):
        self.nodes={'/fixture':[stat.S_IFDIR|0o755,0,0,2,0,1], 'options.json':[stat.S_IFREG|0o600,0,0,1,2,2], 'atlasso':[stat.S_IFDIR|0o700,1000,1000,2,0,3]}
        self.fds={}; self.closed=[]; self.next=10; self.race=None
    def info(self,key):
        mode,uid,gid,nlink,size,ino=self.nodes[key]
        return SimpleNamespace(st_mode=mode,st_uid=uid,st_gid=gid,st_nlink=nlink,st_size=size,st_ino=ino,st_dev=1,st_mtime_ns=1,st_ctime_ns=1)
    def lstat(self,key,*,dir_fd=None):
        if key!='/fixture': assert self.fds[dir_fd]=='/fixture'
        return self.info(key)
    def open(self,key,flags,*,dir_fd=None):
        assert flags & os.O_NOFOLLOW and flags & os.O_CLOEXEC
        if key=='options.json': assert flags & os.O_NONBLOCK and flags & 3 == os.O_RDONLY
        else: assert flags & os.O_DIRECTORY
        if key=='atlasso': assert flags & os.O_PATH, 'existing Node-private directory needs metadata-only O_PATH without DAC override'
        if key!='/fixture': assert self.fds[dir_fd]=='/fixture'
        self.next+=1; self.fds[self.next]=key; return self.next
    def fstat(self,fd):
        key=self.fds[fd]; value=self.info(key)
        if key==self.race: value.st_ino+=1
        return value
    def close(self,fd): self.closed.append(fd)
    def fchown(self,*a): raise AssertionError('existing inode changed')
    def fchmod(self,*a): raise AssertionError('mode changed')
for key, index, values in [
    ('/fixture',0,[stat.S_IFLNK|0o755,stat.S_IFDIR|0o777,stat.S_IFDIR|0o775]),
    ('/fixture',1,[1000]),('/fixture',2,[1000]),
    ('options.json',0,[stat.S_IFIFO|0o600,stat.S_IFLNK|0o600,stat.S_IFREG|0o644]),
    ('options.json',1,[1000]),('options.json',2,[1000]),('options.json',3,[0,2]),('options.json',4,[0,16385]),
    ('atlasso',0,[stat.S_IFLNK|0o700,stat.S_IFDIR|0o755]),('atlasso',1,[0]),('atlasso',2,[0])]:
    for value in values:
        m=Model(); m.nodes[key][index]=value
        try: b['prepare']('/fixture',m)
        except b['Refused']: pass
        else: raise AssertionError((key,index))
        assert set(m.closed)==set(m.fds)
for key in ['/fixture','options.json','atlasso']:
    m=Model(); m.race=key
    try: b['prepare']('/fixture',m)
    except b['Refused']: pass
    else: raise AssertionError('race admitted')
    assert set(m.closed)==set(m.fds)
m=Model(); fd=b['prepare']('/fixture',m)
assert m.fds[fd]=='options.json' and fd not in m.closed
assert len(m.closed)==2
`);
  assert.equal(result.status, 0, result.stderr);
});

