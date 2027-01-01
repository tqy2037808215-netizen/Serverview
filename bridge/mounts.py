"""Read a bounded snapshot of writable local filesystems in this mount namespace."""
import os
import sys

# Do not open unrecognized mounts. Even a stat of an automount, FUSE or
# remote filesystem may trigger work on another machine.
_disks = set(b'ext2 ext3 ext4 xfs btrfs bcachefs f2fs vfat msdos exfat ntfs ntfs3 jfs reiserfs nilfs2 hfs hfsplus'.split())
_virtual = set(b'tmpfs devtmpfs ramfs rootfs sysfs proc devpts cgroup cgroup2 securityfs tracefs debugfs configfs pstore mqueue hugetlbfs'.split())
# An already active binfmt_misc, for example, sits on top of an autofs
# trigger on Ubuntu. Neither layer contributes disk space. Keep such
# stacks separate from _virtual: traversal through them is still forbidden.
_pseudo = _virtual | set(b'autofs binfmt_misc nsfs bpf fusectl stacked-pseudo'.split())


def table(source):
    raw = source.read(2 * 1024 * 1024 + 1)
    if len(raw) > 2 * 1024 * 1024 or raw.count(b'\n') > 8192:
        raise ValueError()
    entries = {}
    for line in raw.split(b'\n'):
        if not line:
            continue
        left, right = line.split(b' - ', 1)
        fields = left.split(b' ')
        kind, device, options = right.split(b' ', 2)
        if len(fields) < 6:
            raise ValueError()
        path = (fields[4].replace(b'\\040', b' ').replace(b'\\011', b'\t')
                .replace(b'\\012', b'\n').replace(b'\\134', b'\\'))
        if not path.startswith(b'/') or b':' not in fields[2]:
            raise ValueError()
        flags = fields[5].split(b',')
        if b'ro' in options.split(b','):
            flags = [b'ro']
        # Stacked mounts at the same point are ambiguous. Don't probe through
        # a hidden device or expose any part of the superblock option list.
        if path not in entries:
            entries[path] = fields[2], kind, device, flags
        elif entries[path] and entries[path][1] in _pseudo and kind in _pseudo:
            entries[path] = b'', b'stacked-pseudo', b'', ()
        else:
            entries[path] = None
    return entries


def probe(path, dev):
    # O_PATH does not require read permission on the mounted directory.
    # Check its kernel device identity before reading a single statvfs tuple.
    fd = os.open(path, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        actual = os.fstat(fd).st_dev
        if b'%d:%d' % (os.major(actual), os.minor(actual)) != dev:
            raise ValueError()
        return os.fstatvfs(fd)
    finally:
        os.close(fd)


def snapshot(entries):
    readings, parents, sources = [], {}, {}

    def group(dev):
        while dev in parents:
            dev = parents[dev]
        return dev

    partial = denied = False
    attempts = 0
    # A host can have hundreds of container layers. Read its own mounts
    # first so those layers never consume the budget ahead of a data disk.
    def priority(path):
        return (bool(entries[path] and entries[path][1] == b'overlay' and path != b'/'), path)

    for path in sorted(entries, key=priority):
        item = entries[path]
        if not item:
            partial = True
            continue
        dev, kind, device, flags = item
        if b'rw' not in flags:
            continue
        if kind != b'overlay' and kind not in _disks:
            # Never treat remote shares, pseudo volumes or RAM-backed disks
            # as local capacity. Do flag potentially omitted local stores.
            if kind == b'zfs' or (device.startswith(b'/dev/') and kind not in _virtual):
                partial = True
            continue
        if device.startswith((b'/dev/ram', b'/dev/zram', b'/dev/loop')):
            continue
        if len(path) > 1024 or any(c < 32 or c == 127 for c in path):
            partial = True
            continue
        # A local bind inside an unsafe tree would still traverse that tree.
        parent = path
        while parent != b'/':
            parent = parent.rpartition(b'/')[0] or b'/'
            above = entries.get(parent)
            if parent in entries and (not above or (above[1] not in _disks and
                                                    above[1] not in _virtual and above[1] != b'overlay')):
                partial = True
                break
        else:
            if attempts >= 128:
                partial = True
                break
            attempts += 1
            try:
                st = probe(path, dev)
                if st.f_flag & os.ST_RDONLY:
                    continue
                unit = st.f_frsize or st.f_bsize
                if unit <= 0 or not 0 <= st.f_bavail <= st.f_bfree <= st.f_blocks or not st.f_blocks:
                    raise ValueError()
                size = st.f_blocks * unit
                used = (st.f_blocks - st.f_bfree) * unit
                available = st.f_bavail * unit
            except NotADirectoryError:
                continue  # single-file binds, e.g. container /etc/hosts
            except PermissionError:
                denied = True
                continue
            except (ValueError, OSError, OverflowError):
                partial = True
                continue
            # Btrfs subvolumes may have distinct virtual device numbers,
            # and /dev/root can alias a block device. Resolve *all* links
            # before assigning IDs so enumeration order cannot split a pool.
            if kind == b'btrfs' and device.startswith(b'/dev/'):
                base = group(sources.setdefault(device, dev))
                other = group(dev)
                if base != other:
                    parents[other] = base
            readings.append((path, dev, kind == b'overlay', getattr(st, 'f_fsid', 0),
                             size, used, available))

    direct, volumes, rows = {}, {}, []
    for _, dev, overlay, fsid, *_ in readings:
        if fsid and not overlay:
            direct.setdefault(fsid, set()).add(group(dev))
    root_overlay, root_fsid = None, 0
    for path, dev, overlay, fsid, size, used, available in readings:
        key = group(dev)
        if overlay:
            matches = direct.get(fsid, ())
            if len(matches) == 1:
                key = next(iter(matches))
            elif path == b'/':
                root_overlay, root_fsid = key, fsid
            elif key == root_overlay or (fsid and fsid == root_fsid):
                key = root_overlay
            else:
                # A private overlay fsid need not represent another disk.
                # Never count unverified container layers as extra capacity.
                partial = True
                continue
        record = volumes.setdefault(key, (len(volumes), size, used, available))
        if record[1] != size:
            partial = True
        rows.append((record, path))
    if root_overlay is not None and len(volumes) > 1:
        partial = True  # root backing store can be hidden in a container
    if not rows:
        return rows, 'denied' if denied else 'unavailable'
    return rows, 'partial' if denied or partial else 'ok'


if __name__ == '__main__':
    try:
        with open('/proc/self/mountinfo', 'rb') as source:
            rows, status = snapshot(table(source))
        for values, path in rows:
            sys.stdout.buffer.write((b'@%d %d %d %d ' % values) + path + b'\n')
    except PermissionError:
        status = 'denied'
    except (AttributeError, OSError, ValueError, OverflowError):
        status = 'unavailable'
    sys.stdout.buffer.write(b'__SV_MOUNTS__ ' + status.encode('ascii') + b'\n')
