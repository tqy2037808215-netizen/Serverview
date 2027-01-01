package main

import (
	_ "embed"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

//go:embed mounts.py
var mountProbe string

// One bounded operation in the existing optional metadata request. The
// minimal-system fallback never supplies a path to the shell or df. It
// only runs after checking the table for automounts, FUSE and network
// mounts. Its incomplete coverage is always disclosed.
var mountQuery = `
if ! command -v timeout >/dev/null 2>&1; then
  printf '__SV_MOUNTS__ unavailable\n'
elif [ -x /usr/bin/python3 ]; then
  timeout 4 /usr/bin/python3 -I -B -S - 2>/dev/null <<'__SV_MOUNT_SCAN__' || printf '\n__SV_MOUNTS__ unavailable\n'
` + mountProbe + "\n" + `__SV_MOUNT_SCAN__
elif [ ! -r /proc/self/mountinfo ]; then
  if [ -e /proc/self/mountinfo ]; then
    printf '__SV_MOUNTS__ denied\n'
  else
    printf '__SV_MOUNTS__ unavailable\n'
  fi
else
  awk '
    function group(dev) {
      while (dev in parent) dev=parent[dev]
      return dev
    }
    (limit+=length()) > 2097152 || NR>8192 {unsafe=1;exit}
    {
      for(i=7;i<=NF && $i!="-";i++) {}
      fs=$(i+1)
      # Exempt just the active binfmt_misc automount. A bare trigger,
      # another parent or another autofs anywhere still prevents df.
      if ($5=="/proc/sys/fs/binfmt_misc" && fs=="autofs") {
        if (trigger) {unsafe=1;exit}
        trigger=$1
        next
      }
      if ($5=="/proc/sys/fs/binfmt_misc" && fs=="binfmt_misc" && $2==trigger) covered=1
      if (fs ~ /^(tmpfs|devtmpfs|ramfs|rootfs|sysfs|proc|devpts|cgroup2?|securityfs|tracefs|debugfs|configfs|pstore|mqueue|hugetlbfs|squashfs|iso9660|bpf|fusectl|nsfs|binfmt_misc)$/) next
      if (fs !~ /^(overlay|ext[234]|xfs|btrfs|bcachefs|f2fs|vfat|msdos|exfat|ntfs3?|jfs|reiserfs|nilfs2|hfs|hfsplus)$/) {unsafe=1;exit}
      if ($6 !~ /(^|,)rw(,|$)/ || $(i+2) ~ /^\/dev\/(z?ram|loop)/ || length($5)>1024) next
      if (fs=="overlay" && $5!="/") next
      if (fs=="btrfs" && $(i+2) ~ /^\/dev\//) {
        src=$(i+2)
        if (!(src in sources)) sources[src]=$3
        base=group(sources[src]);other=group($3)
        if (base!=other) parent[other]=base
      }
      path=$5; gsub(/\\040/, " ",path)
      if (path !~ /\\/) {paths[path]=$3;n++}
    }
    END {
      if (unsafe || !n || (trigger && !covered)) {print "__SV_MOUNTS__ unavailable";exit}
      for (precise=1;precise>=0;precise--) {
        unsupported=0
        cmd=precise ? "timeout 4 df -B1 -lP 2>&1" : "timeout 4 df -klP 2>&1"
        while ((cmd | getline) > 0) {
          if ($0 ~ /^df: (invalid|unrecognized|unknown|illegal|unsupported) option/) unsupported=1
          if ($0 ~ /Permission denied|Operation not permitted/) denied=1
          path=$0
          if (sub(/^[^ \t]+[ \t]+[0-9]+[ \t]+[0-9]+[ \t]+[0-9]+[ \t]+[0-9]+%[ \t]+/, "", path) && (path in paths) && ++count<=128) {
            key=group(paths[path])
            if (!(key in ids)) ids[key]=++volumes
            if (precise) print "@" ids[key],$2,$3,$4,path
            else print "/dev/" ids[key],$2,$3,$4,$5,path
          }
        }
        close(cmd)
        if (count || !unsupported) break
      }
      print "__SV_MOUNTS__", (count ? "partial" : denied ? "denied" : "unavailable")
    }' /proc/self/mountinfo 2>/dev/null
fi
`

var statFields = regexp.MustCompile(`^(@(?:0|[1-9][0-9]{0,2})) ([0-9]+) ([0-9]+) ([0-9]+) (/.*)$`)
var dfFields = regexp.MustCompile(`^(/dev/[a-zA-Z0-9_+./:-]+|overlay)\s+([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+[0-9]+%\s+(/.*)$`)
var nonDiskSource = regexp.MustCompile(`^/dev/(z?ram|loop)[0-9]`)

func parseMounts(block string, at int64) ([]obj, string) {
	type volume struct {
		id      string
		amounts [3]float64
	}
	rows := []obj{}
	volumes := map[string]volume{}
	paths := map[string]int{}
	status := ""
	partial := false
	for line := range strings.SplitSeq(block, "\n") {
		if line == "" {
			continue
		}
		if status != "" || len(line) > 2048 {
			partial = true
			continue
		}
		if state, ok := strings.CutPrefix(line, "__SV_MOUNTS__ "); ok {
			switch state {
			case "ok", "partial", "denied", "unavailable":
				status = strings.Clone(state)
			default:
				partial = true
			}
			continue
		}
		if len(rows) >= 128 {
			partial = true
			continue
		}
		unit := 1024.0 * 1024.0
		m := statFields.FindStringSubmatch(line)
		if m == nil {
			unit = 1024
			m = dfFields.FindStringSubmatch(line)
		}
		if m == nil || nonDiskSource.MatchString(m[1]) || len(m[5]) > 1024 || !utf8.ValidString(m[5]) ||
			strings.IndexFunc(m[5], func(c rune) bool {
				return unicode.In(c, unicode.C, unicode.Zl, unicode.Zp, unicode.Other_Default_Ignorable_Code_Point)
			}) >= 0 {
			partial = true
			continue
		}
		total, e1 := strconv.ParseUint(m[2], 10, 64)
		used, e2 := strconv.ParseUint(m[3], 10, 64)
		available, e3 := strconv.ParseUint(m[4], 10, 64)
		if e1 != nil || e2 != nil || e3 != nil || total == 0 || used > total || available > total || (unit == 1024 && total > math.MaxUint64/1024) {
			partial = true
			continue
		}
		if available > total-used {
			// Old df -k can round used and free up independently on a
			// 512-byte filesystem. Never advertise that extra KiB.
			partial = true
			if unit != 1024 || available-(total-used) != 1 {
				continue
			}
			available = total - used
		}
		amounts := [3]float64{float64(total) / unit, float64(used) / unit, float64(available) / unit}
		v, seen := volumes[m[1]]
		if index, duplicate := paths[m[5]]; duplicate {
			// A remount during discovery cannot leave the first claim in
			// the total. Keep only exact repeats and unambiguous aliases.
			if index >= 0 && (!seen || rows[index]["volumeId"] != v.id || v.amounts != amounts) {
				rows[index] = nil
				paths[m[5]] = -1
			}
			partial = true
			continue
		}
		if !seen {
			v = volume{"v" + strconv.Itoa(len(volumes)), amounts}
			volumes[m[1]] = v
		} else if v.amounts != amounts {
			partial = true
		}
		paths[m[5]] = len(rows)
		// Don't pin the raw SSH payload (or its device names) via a tiny substring.
		rows = append(rows, obj{"name": strings.Clone(m[5]), "volumeId": v.id, "at": at,
			"totalMiB": amounts[0], "usedMiB": amounts[1], "availableMiB": amounts[2]})
	}
	rows = slices.DeleteFunc(rows, func(row obj) bool { return row == nil })
	if len(rows) == 0 {
		if status == "denied" {
			return rows, "denied"
		}
		return rows, "unavailable"
	}
	if partial || status != "ok" {
		return rows, "partial"
	}
	return rows, "ok"
}
