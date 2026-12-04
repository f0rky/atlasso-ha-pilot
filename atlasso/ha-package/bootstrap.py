#!/usr/bin/python3
"""HA-only bounded root setup and read-only descriptor handoff. No app imports."""
import os
import stat
import sys
from typing import Any


class Refused(Exception):
    """Sanitized admission failure."""


def require(condition):
    if not condition:
        raise Refused("HA bootstrap metadata refused")


def identity(value):
    return (value.st_dev, value.st_ino, value.st_mode, value.st_uid,
            value.st_gid, value.st_nlink, value.st_size, value.st_mtime_ns,
            value.st_ctime_ns)


def validate_directory(value, uid, gid, mode):
    require(stat.S_ISDIR(value.st_mode) and value.st_uid == uid
            and value.st_gid == gid and stat.S_IMODE(value.st_mode) == mode)


def validate_options(value):
    require(stat.S_ISREG(value.st_mode) and value.st_nlink == 1
            and value.st_uid == 0 and value.st_gid == 0
            and stat.S_IMODE(value.st_mode) == 0o600
            and 0 < value.st_size <= 16384)


def open_data(base="/data", ops: Any = os):
    before = ops.lstat(base)
    validate_directory(before, 0, 0, 0o755)
    fd = ops.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        require(identity(before) == identity(ops.fstat(fd)))
        return fd
    except BaseException:
        ops.close(fd)
        raise


def prepare(base="/data", ops: Any = os):
    """Return validated readonly options FD; never change Supervisor metadata."""
    data_fd = open_data(base, ops)
    options_fd = None
    try:
        before = ops.lstat("options.json", dir_fd=data_fd)
        validate_options(before)
        options_fd = ops.open("options.json", os.O_RDONLY | os.O_NOFOLLOW
                              | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=data_fd)
        require(identity(before) == identity(ops.fstat(options_fd)))
        try:
            app_before = ops.lstat("atlasso", dir_fd=data_fd)
            created = False
            validate_directory(app_before, 1000, 1000, 0o700)
        except FileNotFoundError:
            ops.mkdir("atlasso", 0o700, dir_fd=data_fd)
            created = True
            app_before = ops.lstat("atlasso", dir_fd=data_fd)
            validate_directory(app_before, 0, 0, 0o700)
        # Existing Node-private directories need only metadata inspection. O_PATH
        # avoids requiring DAC_OVERRIDE while retaining no-follow inode checks.
        access = os.O_RDONLY if created else os.O_PATH
        app_fd = ops.open("atlasso", access | os.O_DIRECTORY | os.O_NOFOLLOW
                          | os.O_CLOEXEC, dir_fd=data_fd)
        try:
            require(identity(app_before) == identity(ops.fstat(app_fd)))
            if created:
                # Only this newly created empty inode may receive an ownership change.
                ops.fchown(app_fd, 1000, 1000)
            validate_directory(ops.fstat(app_fd), 1000, 1000, 0o700)
            require(identity(ops.fstat(app_fd)) == identity(ops.lstat("atlasso", dir_fd=data_fd)))
        finally:
            ops.close(app_fd)
        # Parent timestamps may change for mkdir, but owner/mode/inode may not.
        current = ops.fstat(data_fd)
        validate_directory(current, 0, 0, 0o755)
        require(identity(current) == identity(ops.lstat(base)))
        require(identity(before) == identity(ops.fstat(options_fd)))
        require(identity(before) == identity(ops.lstat("options.json", dir_fd=data_fd)))
        return options_fd
    except BaseException:
        if options_fd is not None:
            ops.close(options_fd)
        raise
    finally:
        ops.close(data_fd)


class Privileges:
    """Linux privilege operations, isolated from fixture selftests."""
    def __getattr__(self, name):
        return getattr(os, name)

    def harden(self):
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        require(libc.prctl(8, 0, 0, 0, 0) == 0)  # PR_SET_KEEPCAPS off
        require(libc.prctl(38, 1, 0, 0, 0) == 0)  # PR_SET_NO_NEW_PRIVS

    def verify(self):
        import ctypes
        class Header(ctypes.Structure):
            _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]
        class Data(ctypes.Structure):
            _fields_ = [("effective", ctypes.c_uint32), ("permitted", ctypes.c_uint32),
                        ("inheritable", ctypes.c_uint32)]
        data = (Data * 2)()
        libc = ctypes.CDLL(None, use_errno=True)
        require(libc.capget(ctypes.byref(Header(0x20080522, 0)), data) == 0)
        require(all(not (d.effective or d.permitted or d.inheritable) for d in data))
        require(os.getresuid() == (1000, 1000, 1000)
                and os.getresgid() == (1000, 1000, 1000) and os.getgroups() == [])


def launch(fd, privileges=None, ops: Any = os):
    p = privileges if privileges is not None else Privileges()
    try:
        p.harden()
        p.setgroups([])
        p.setresgid(1000, 1000, 1000)
        p.setresuid(1000, 1000, 1000)
        p.verify()
        ops.dup2(fd, 3, inheritable=True)
        if fd != 3:
            ops.close(fd)
        ops.closerange(4, 2147483647)  # Retain stdio and exact FD3 only.
        # No inherited Node preload/config selectors survive to Node startup.
        p.execve('/usr/local/bin/node', ['/usr/local/bin/node', '/app/ha-package/launcher.js'],
                 {'ATLASSO_HA_BOOTSTRAP_FD': '3',
                  'NODE_EXTRA_CA_CERTS': '/app/ha-package/pilot-ca.crt'})
        raise Refused("HA bootstrap exec returned")
    finally:
        # exec success does not return. Failure is terminal, never fallback to root app.
        try:
            ops.close(3)
        except OSError:
            pass


def selftest():
    # Branch before /data, real privilege operations, or app/server imports.
    import tempfile
    from types import SimpleNamespace

    class FixtureOS:
        """Real synthetic filesystem with modeled ownership, not privilege proof."""
        def __init__(self, base):
            self.base = base
            self.owners = {}
            self.writes = []
        def __getattr__(self, name):
            return getattr(os, name)
        def metadata(self, value):
            uid, gid = self.owners.get(value.st_ino, (0, 0))
            fields = ['st_mode', 'st_nlink', 'st_size', 'st_dev', 'st_ino', 'st_mtime_ns', 'st_ctime_ns']
            return SimpleNamespace(**{k: getattr(value, k) for k in fields}, st_uid=uid, st_gid=gid)
        def lstat(self, *a, **kw):
            return self.metadata(os.lstat(*a, **kw))
        def fstat(self, fd):
            return self.metadata(os.fstat(fd))
        def fchown(self, fd, uid, gid):
            value = os.fstat(fd)
            require(stat.S_ISDIR(value.st_mode))
            self.owners[value.st_ino] = (uid, gid)
            self.writes.append(value.st_ino)

    def refused(fn):
        try:
            fn()
        except (Refused, OSError):
            return
        raise AssertionError('unsafe fixture admitted')

    with tempfile.TemporaryDirectory(prefix='ha-bootstrap-') as base:
        os.chmod(base, 0o755)
        options = os.path.join(base, 'options.json')
        with open(options, 'w') as out:
            out.write('{}')
        os.chmod(options, 0o600)
        ops = FixtureOS(base)
        original = os.lstat(options)
        fd = prepare(base, ops)
        assert os.read(fd, 3) == b'{}'
        os.close(fd)
        assert identity(original) == identity(os.lstat(options))
        assert len(ops.writes) == 1
        fd = prepare(base, ops)
        os.close(fd)
        assert len(ops.writes) == 1  # restart never repairs existing contents
        for mode in [0o777, 0o775, 0o700]:
            os.chmod(base, mode)
            refused(lambda: prepare(base, ops))
        os.chmod(base, 0o755)
        for mode in [0o644, 0o660]:
            os.chmod(options, mode)
            refused(lambda: prepare(base, ops))
        os.chmod(options, 0o600)
        os.link(options, options + '.link')
        refused(lambda: prepare(base, ops))
        os.unlink(options + '.link')
        os.unlink(options)
        os.symlink('missing', options)
        refused(lambda: prepare(base, ops))
        os.unlink(options)
        os.mkfifo(options, 0o600)
        refused(lambda: prepare(base, ops))
        os.unlink(options)
        with open(options, 'w') as out:
            out.write('x' * 16385)
        os.chmod(options, 0o600)
        refused(lambda: prepare(base, ops))
        with open(options, 'w') as out:
            out.write('{}')
        os.chmod(os.path.join(base, 'atlasso'), 0o755)
        refused(lambda: prepare(base, ops))
        os.chmod(os.path.join(base, 'atlasso'), 0o700)
        class RacingOS(FixtureOS):
            def fstat(self, fd):
                value = super().fstat(fd)
                value.st_ino += 1
                return value
        refused(lambda: prepare(base, RacingOS(base)))

    class ModelPrivileges:
        def __init__(self):
            self.events = []
        def harden(self): self.events.append('harden')
        def setgroups(self, value):
            assert value == []; self.events.append('groups')
        def setresgid(self, *value):
            assert value == (1000, 1000, 1000); self.events.append('gid')
        def setresuid(self, *value):
            assert value == (1000, 1000, 1000); self.events.append('uid')
        def verify(self): self.events.append('verify')
        def execve(self, executable, argv, env):
            assert executable == '/usr/local/bin/node'
            assert argv == [executable, '/app/ha-package/launcher.js']
            assert env == {'ATLASSO_HA_BOOTSTRAP_FD': '3',
                           'NODE_EXTRA_CA_CERTS': '/app/ha-package/pilot-ca.crt'}
            self.events.append('exec')
    class FDModel:
        def closerange(self, low, high):
            assert (low, high) == (4, 2147483647)
        def dup2(self, fd, target, inheritable):
            assert (fd, target, inheritable) == (10, 3, True)
        def close(self, fd): pass
    p = ModelPrivileges()
    refused(lambda: launch(10, p, FDModel()))
    assert p.events == ['harden', 'groups', 'gid', 'uid', 'verify', 'exec']
    class Denied(ModelPrivileges):
        def verify(self): raise Refused()
    p = Denied()
    refused(lambda: launch(10, p, FDModel()))
    assert 'exec' not in p.events
    print('SELFTEST PASS HA bootstrap (modeled ownership/privilege/exec; real temporary filesystem; no real privilege qualification)')


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['--selftest']:
            selftest()
        else:
            require(sys.argv[1:] == [] and os.geteuid() == 0)
            os.umask(0o077)
            launch(prepare())
    except Exception:
        print('SELFTEST FAIL HA bootstrap' if sys.argv[1:] == ['--selftest']
              else 'HA bootstrap refused', file=sys.stderr)
        sys.exit(1)
