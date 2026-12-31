"""One GPU task, one pidfd, one explicit approval. No files are installed."""
import select
import stat
import subprocess


def device_numbers(uuids):
    # Driver indices are not device minors. Resolve via the kernel module
    # and compare character devices, never the file paths of the task.
    nodes = {}
    with os.scandir('/proc/driver/nvidia/gpus') as devices:
        for entry in devices:
            with open(entry.path + '/information', 'rb') as source:
                fields = {}
                for line in source.read(16384).splitlines():
                    key, _, value = line.partition(b':')
                    if key in (b'GPU UUID', b'Device Minor'):
                        fields[key] = value.strip().decode('ascii')
            uuid = fields.get(b'GPU UUID')
            if uuid not in uuids:
                continue
            minor = int(fields[b'Device Minor'])
            node = os.stat('/dev/nvidia%d' % minor)
            if (uuid in nodes or not stat.S_ISCHR(node.st_mode) or
                    os.minor(node.st_rdev) != minor or os.major(node.st_rdev) != 195):
                return set()
            nodes[uuid] = node.st_rdev
    return set(nodes.values())


def verify_devices(target):
    # In a container the PID reported by the driver may belong to another
    # namespace. An unrelated process with that PID must never be signalled.
    driver = next((path for path in ('/usr/bin/nvidia-smi', '/usr/local/nvidia/bin/nvidia-smi')
                   if os.access(path, os.X_OK)), None)
    if not driver:
        return 'driver'
    def query(option):
        data = subprocess.run([driver, option, '--format=csv,noheader,nounits'],
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, check=True, timeout=3).stdout
        if len(data) > 2**20:
            raise ValueError()
        out = []
        for line in data.decode('ascii').splitlines():
            if line.strip():
                a, b = line.split(',')
                out.append((a.strip(), b.strip()))
        return out

    cards = query('--query-gpu=index,uuid')
    lookup = {uuid: int(index) for index, uuid in cards}
    if len(lookup) != len(cards) or len(set(lookup.values())) != len(lookup):
        return 'changed'
    apps = query('--query-compute-apps=gpu_uuid,pid')
    actual = sorted((lookup[uuid], uuid) for uuid, pid in apps if int(pid) == target['pid'])
    expected = list(zip(target['devices'], target['uuids']))
    if not actual or actual != expected:
        return 'changed'
    # Check only device numbers, without reading file names or the contents
    # of any open descriptor. Bound the scan for very large processes.
    try:
        pending = device_numbers(target['uuids'])
    except (OSError, KeyError, ValueError):
        return 'device'
    if not pending or len(pending) != len(expected):
        return 'device'
    with os.scandir('/proc/%d/fd' % target['pid']) as handles:
        for index, entry in enumerate(handles):
            if index >= 4096:
                break
            try:
                value = entry.stat()
            except FileNotFoundError:
                continue
            if stat.S_ISCHR(value.st_mode):
                pending.discard(value.st_rdev)
                if not pending:
                    return None
    return 'device'


def control():
    target = json.loads(sys.stdin.buffer.readline(32768))
    pid = target['pid']
    if not _host_pids or type(pid) is not int or pid <= 1 or pid == os.getpid():
        return 'protected'
    if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
        return 'unsupported'
    fd = os.pidfd_open(pid, 0)
    try:
        poll = select.poll()
        poll.register(fd, select.POLLIN)
        def validate():
            if poll.poll(0):
                return 'gone'
            current = read_task(pid)
            if current.get('reason') or any(current.get(k) != target[k] for k in
                    ('pid', 'name', 'user', 'uid', 'start', 'device', 'inode')):
                return 'changed'
            return None
        error = validate() or verify_devices(target) or validate()
        if error:
            return error
        # A read-only preflight ends at this point. Only the separately
        # requested, newly verified operation can reach the commit barrier.
        if not target['commit']:
            return 'verified'
        print('__SV_CONTROL_READY__', flush=True)
        if not select.select([sys.stdin], [], [], 4)[0] or sys.stdin.buffer.readline(16) != b'confirmed\n':
            return 'cancelled'
        error = validate() or verify_devices(target) or validate()
        if error:
            return error
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        return 'exited' if poll.poll(900) else 'sent'
    finally:
        os.close(fd)


try:
    outcome = control()
except ProcessLookupError:
    outcome = 'gone'
except PermissionError:
    outcome = 'denied'
except (subprocess.SubprocessError, FileNotFoundError):
    outcome = 'driver'
except (ValueError, OSError, KeyError, TypeError):
    outcome = 'unavailable'
print('__SV_CONTROL__' + outcome, flush=True)
