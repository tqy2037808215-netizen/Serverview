"""Read metadata for numeric GPU PIDs only. Run from stdin without installing files."""
import json
import os
import pwd
import signal
import sys

_clock = os.sysconf('SC_CLK_TCK')
_page = os.sysconf('SC_PAGE_SIZE')
_names = {}
# PID_NS_INIT_INO in Linux uapi/linux/nsfs.h. In an unrecognized namespace
# a GPU PID is not evidence of the identity of any local /proc entry.
_host_pids = (os.stat('/proc/self/ns/pid').st_ino == 0xEFFFFFFC and
              int(os.readlink('/proc/self')) == os.getpid())


def read_task(pid):
    result = {'pid': pid}
    if not _host_pids:
        return {'pid': pid, 'reason': 'namespace'}
    base = '/proc/%d/' % pid
    try:
        with open(base + 'stat', 'rb') as source:
            raw = source.read(16384)
        end = raw.rindex(b') ')
        fields = raw[end+2:].split()
        name = raw[raw.index(b'(')+1:end].decode('utf-8', 'strict')
        if not name.isprintable() or '/' in name or '\\' in name:
            name = ''
        state = fields[0].decode('ascii')
        start = int(fields[19])
        result.update(name=name, state=state, parentPid=int(fields[1]),
                      cpuSeconds=(int(fields[11])+int(fields[12])) / _clock,
                      threads=int(fields[17]), start=start)
        with open('/proc/uptime', 'rb') as clock:
            result['elapsedSec'] = max(0, int(float(clock.read(128).split()[0]) - start / _clock))
        with open(base + 'status', 'rb') as source:
            lines = dict(s.split(b':', 1) for s in source.read(65536).splitlines() if b':' in s)
        if b'VmRSS' in lines:
            result['memoryMiB'] = int(lines[b'VmRSS'].split()[0]) / 1024
        elif int(fields[21]) >= 0:
            result['memoryMiB'] = int(fields[21])*_page / 1048576
        uids = list(map(int, lines[b'Uid'].split()))
        uid = uids[1]
        result['uid'] = uid
        if uid not in _names:
            try:
                _names[uid] = pwd.getpwuid(uid).pw_name
            except (KeyError, OSError):
                _names[uid] = ''
        result['user'] = _names[uid]
        if uid != os.geteuid() or uid != os.getuid():
            result['reason'] = 'owner'
        elif state in ('Z', 'X', 'x'):
            result['reason'] = 'gone'
        elif (pid <= 1 or uid == 0 or len(uids) != 4 or len(set(uids)) != 1 or
              int(lines[b'NSpid'].split()[0]) != pid or 1 in map(int, lines[b'NSpid'].split()) or
              int(lines[b'CapEff'], 16) or int(lines[b'CapPrm'], 16) or
              name in ('init','systemd','sshd','sshd-session','nvidia-persiste','nvidia-persistenced','nvidia-cuda-mps')):
            result['reason'] = 'protected'
        elif not (hasattr(os, 'pidfd_open') and hasattr(signal, 'pidfd_send_signal')):
            result['reason'] = 'pidfd'
        else:
            # Only compare numeric file identity. No path, argument, environment,
            # command line or contents of a user's files are retrieved.
            exe = os.stat(base + 'exe')
            result['device'] = exe.st_dev
            result['inode'] = exe.st_ino
            with open(base + 'stat', 'rb') as source:
                other = source.read(16384).rsplit(b') ', 1)[-1].split()
            if int(other[19]) != start:
                result['reason'] = 'changed'
    except (FileNotFoundError, ProcessLookupError):
        result['reason'] = 'missing'
    except PermissionError:
        result['reason'] = 'access'
    except (OSError, ValueError, IndexError, KeyError, UnicodeError):
        result['reason'] = 'unknown'
    return result
