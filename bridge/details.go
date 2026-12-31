package main

import (
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Optional metadata for ordinary interactive connections. Neither process
// arguments nor environment variables leave the host.
const baseMetadata = `
pids=''
printf '__SV_METADATA__\n'
printf '__SV_DISKS__\n'
if command -v timeout >/dev/null 2>&1; then
  timeout 4 df -klP 2>/dev/null | awk '($1 ~ /^\/dev\// || $1=="overlay") && ++n<=128 {print}'
fi
printf '__SV_CARDS__\n'
if command -v nvidia-smi >/dev/null 2>&1; then
  if nvidia-smi --query-gpu=index,uuid --format=csv,noheader,nounits; then
    printf '__SV_COMPUTE__\n'
    apps=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,used_gpu_memory,process_name --format=csv,noheader,nounits 2>/dev/null)
    code=$?
    case "$code" in
      2|3|13)
        apps=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,used_gpu_memory --format=csv,noheader,nounits 2>/dev/null)
        code=$?
        ;;
    esac
    if [ "$code" -eq 0 ]; then
      # Only a safe executable basename, never a path or argument list.
      safeApps=$(printf '%s\n' "$apps" | awk -F, '
        NR>1024 {print "__SV_TRUNCATED__"; exit}
        NF==0 {next}
        {
          name=NF==4 ? $4 : ""
          gsub(/^[ \t]+|[ \t]+$/, "", name)
          if (name ~ /^"[^"]+"$/) name=substr(name,2,length(name)-2)
          if (tolower(name) ~ /^(n\/?a|unknown|null|none|notfound)$/) name=""
          if (name ~ /[[:space:]]/ || name ~ /[\\=:]/) name=""
          sub(/^.*\//,"",name)
          if (name !~ /^[a-zA-Z0-9_+][a-zA-Z0-9_+.-]*$/ || length(name)>160) name=""
          gsub(/^ +| +$/, "", $1)
          gsub(/^ +| +$/, "", $2)
          if ($1 !~ /^GPU-[a-fA-F0-9-]+$/ || length($1)<20 || length($1)>68 ||
              $2 !~ /^[1-9][0-9]*$/ || length($2)>9) {print "__SV_INVALID__"; next}
          if ($3 !~ /^ *[0-9]+ *$/) $3=""
          print $1 "," $2 "," $3 "," name
        }')
      printf '%s\n' "$safeApps"
      printf '__SV_OWNERS__\n'
      # Kernel PID_NS_INIT_INO. A container's local PID of the same
      # number can be an unrelated process. Keep driver results only.
      if [ "$(readlink /proc/self/ns/pid 2>/dev/null)" = 'pid:[4026531836]' ]; then
        pids=$(printf '%s\n' "$safeApps" | awk -F, 'NF==4 && !seen[$2]++ {printf "%s%s", sep, $2; sep=","}')
      else
        printf '__SV_PID_NAMESPACE__\n'
      fi
      if [ -n "$pids" ]; then
        owners=$(ps -p "$pids" -o pid= -o euser:64= -o comm= 2>/dev/null)
        if [ -n "$owners" ]; then
          printf '%s\n' "$owners"
        else
          # Minimal systems may lack procps. Read only the short name and
          # owner of a bounded number of numeric PIDs reported by the GPU.
          count=0
          for pid in $(printf '%s' "$pids" | tr ',' ' '); do
            count=$((count+1))
            if [ "$count" -gt 32 ]; then break; fi
            if [ -r "/proc/$pid/comm" ]; then
              IFS= read -r name < "/proc/$pid/comm" 2>/dev/null || name=''
              owner=$(stat -c %U "/proc/$pid" 2>/dev/null) || owner=''
              if [ -z "$owner" ]; then owner='-'; fi
              printf '%s %s %s\n' "$pid" "$owner" "$name"
            fi
          done
        fi
      fi
    elif [ "$code" -eq 4 ]; then
      printf '__SV_DENIED__\n'
    else
      printf '__SV_UNAVAILABLE__\n'
    fi
  elif [ "$?" -eq 4 ]; then
    printf '__SV_COMPUTE__\n__SV_DENIED__\n'
  fi
fi
printf '__SV_DONE__\n'`

type metadata struct {
	time      time.Time
	processes obj
	mounts    []obj
	targets   map[string]*processTarget
}

var gpuUUID = regexp.MustCompile(`^GPU-[a-fA-F0-9-]{16,64}$`)
var dfFields = regexp.MustCompile(`^(?:/dev/\S+|overlay)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(/.*)$`)
var ownerFields = regexp.MustCompile(`^\s*([1-9][0-9]{0,8})\s+(\S+)(?:\s+(.*))?$`)
var driverName = regexp.MustCompile(`^[a-zA-Z0-9_+][a-zA-Z0-9_+.-]{0,159}$`)

// A missing or malformed short name must not discard a valid user.
// Neither field is a host alias, so it has its own validation rules.
func processField(value string, maxLen int) string {
	value = strings.TrimSpace(value)
	if value == "" || value == "?" || value == "-" || value == "UNKNOWN" || value == "[N/A]" ||
		!utf8.ValidString(value) || utf8.RuneCountInString(value) > maxLen ||
		strings.ContainsAny(value, "/\\") ||
		strings.IndexFunc(value, func(r rune) bool {
			return unicode.In(r, unicode.C, unicode.Zl, unicode.Zp, unicode.Other_Default_Ignorable_Code_Point)
		}) >= 0 {
		return ""
	}
	return value
}

func parseMount(line string, at int64) obj {
	m := dfFields.FindStringSubmatch(line)
	if m == nil || len(m[4]) > 1024 || strings.ContainsAny(m[4], "\r\n\x00") {
		return nil
	}
	n := [3]int64{}
	for i := range n {
		num, err := strconv.ParseInt(m[i+1], 10, 64)
		if err != nil || num < 0 {
			return nil
		}
		n[i] = num
	}
	if n[0] == 0 || n[1] > n[0] || n[2] > n[0]-n[1] {
		return nil
	}
	// A paused host may keep the last metadata for a long time. Do not
	// retain the whole SSH response through one short substring.
	return obj{"name": strings.Clone(m[4]), "totalMiB": float64(n[0]) / 1024, "usedMiB": float64(n[1]) / 1024, "availableMiB": float64(n[2]) / 1024, "at": at}
}
func parseMetadata(text string, at int64) metadata {
	process := obj{"at": at, "status": "unavailable", "rows": []obj{}}
	info := metadata{time: time.Now(), processes: process, mounts: []obj{}}
	_, body, has := strings.Cut(text, "__SV_METADATA__\n__SV_DISKS__\n")
	if !has {
		return info
	}
	disks, body, has := strings.Cut(body, "__SV_CARDS__\n")
	if !has {
		return info
	}
	names := map[string]bool{}
	for s := range strings.SplitSeq(disks, "\n") {
		if len(info.mounts) >= 128 {
			break
		}
		if m := parseMount(s, at); m != nil {
			path := m["name"].(string)
			if !names[path] {
				info.mounts = append(info.mounts, m)
				names[path] = true
			}
		}
	}
	cards, body, has := strings.Cut(body, "__SV_COMPUTE__\n")
	if !has {
		return info
	}
	if strings.HasPrefix(body, "__SV_DENIED__\n") {
		process["status"] = "denied"
		return info
	}
	apps, body, has := strings.Cut(body, "__SV_OWNERS__\n")
	if !has {
		return info
	}
	owners, further, has := strings.Cut(body, "__SV_DONE__\n")
	if !has {
		return info
	}
	index := map[string]int{}
	used := map[int]bool{}
	partial := false
	for line := range strings.SplitSeq(strings.TrimSpace(cards), "\n") {
		id, uuid, ok := strings.Cut(line, ",")
		uuid = strings.TrimSpace(uuid)
		n, err := strconv.Atoi(strings.TrimSpace(id))
		if !ok || err != nil || n < 0 || n > 65535 || !gpuUUID.MatchString(uuid) {
			partial = true
			continue
		}
		if _, exists := index[uuid]; exists || used[n] {
			return info
		}
		index[uuid] = n
		used[n] = true
	}
	if len(index) == 0 {
		return info
	}
	people := map[int][2]string{}
	for line := range strings.SplitSeq(owners, "\n") {
		m := ownerFields.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		pid, _ := strconv.Atoi(m[1])
		labels := [2]string{processField(m[2], 64), processField(m[3], 160)}
		if prior, duplicate := people[pid]; duplicate && prior != labels {
			labels = [2]string{}
		}
		people[pid] = labels
	}
	rows := []obj{}
	extras := processExtras(further)
	foreignPIDs := strings.TrimSpace(owners) == "__SV_PID_NAMESPACE__"
	deviceIDs := make(map[int]string, len(index))
	for id, n := range index {
		deviceIDs[n] = strings.Clone(id)
	}
	for line := range strings.SplitSeq(apps, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if len(rows) >= 1024 {
			partial = true
			break
		}
		fields := strings.SplitN(line, ",", 5)
		if len(fields) != 3 && len(fields) != 4 {
			partial = true
			continue
		}
		gpu, found := index[strings.TrimSpace(fields[0])]
		pid, err := strconv.Atoi(strings.TrimSpace(fields[1]))
		if !found || err != nil || pid <= 0 || pid > 999999999 {
			partial = true
			continue
		}
		row := obj{"gpu": gpu, "pid": pid, "user": nil, "name": nil, "usedMiB": nil}
		if mem, err := strconv.ParseUint(strings.TrimSpace(fields[2]), 10, 40); err == nil {
			row["usedMiB"] = mem
		} else {
			partial = true
		}
		v := people[pid]
		if v[0] != "" {
			row["user"] = strings.Clone(v[0])
		}
		if v[1] != "" {
			row["name"] = strings.Clone(v[1])
		} else if len(fields) == 4 {
			name := processField(fields[3], 160)
			if driverName.MatchString(name) {
				row["name"] = strings.Clone(name)
			}
		}
		if foreignPIDs {
			row["reason"] = processReasons["namespace"]
		} else {
			enrichProcess(row, extras[pid])
		}
		if row["user"] == nil || row["name"] == nil {
			partial = true
		}
		rows = append(rows, row)
	}
	process["rows"] = rows
	info.targets = processTargets(rows, extras, deviceIDs)
	if partial {
		process["status"] = "partial"
	} else {
		process["status"] = "ok"
	}
	return info
}
