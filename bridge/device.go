package main

import (
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Once per monitored connection, in the first stats exec. Do not source
// os-release or request host names, firmware identifiers, disk serials,
// elevated privileges or an additional NVIDIA driver invocation. sysfs size
// is the kernel's cached count of 512-byte sectors, not a drive command.
const deviceQuery = `
printf '__SV_DEVICE__\n'
if command -v timeout >/dev/null 2>&1; then
  timeout 2 /bin/sh -s 2>/dev/null <<'__SV_DEVICE_SCAN__' || :
os=/etc/os-release
[ -r "$os" ] || os=/usr/lib/os-release
awk '/^PRETTY_NAME=/ {sub(/^PRETTY_NAME=/, ""); print "os",substr($0,1,192);exit}' "$os"
printf 'kernel %s\narch %s\n' "$(uname -r)" "$(uname -m)"
if IFS= read -r board < /sys/class/dmi/id/board_name; then printf 'board %.128s\n' "$board"; fi
if IFS= read -r driver < /sys/module/nvidia/version; then printf 'gpuDriver %.64s\n' "$driver"; fi
awk '
  BEGIN { RS=""; FS="\n" }
  {
    pid=socket=core=""
    for(i=1;i<=NF;i++) {
      sep=index($i,":")
      if (!sep) continue
      k=substr($i,1,sep-1); sub(/[ \t]+$/, "",k)
      v=substr($i,sep+1); sub(/^[ \t]+/, "",v); sub(/[ \t]+$/, "",v)
      if (k=="model name" && !model) model=substr(v,1,160)
      if (k=="Hardware" && !hardware) hardware=substr(v,1,160)
      if (v !~ /^[0-9]+$/) continue
      if (k=="processor") pid=v
      if (k=="physical id") socket=v
      if (k=="core id") core=v
    }
    if (pid=="" || seen[pid]++) next
    threads++
    if (socket=="") next
    haveSocket++
    if (!sockets[socket]++) nSockets++
    if (core=="") next
    haveCore++
    if (!cores[socket,core]++) nCores++
  }
  END {
    if (model || hardware) print "cpu",model ? model : hardware
    if (threads) print "threads",threads
    if (threads && haveSocket==threads) print "sockets",nSockets
    if (threads && haveCore==threads) print "physicalCores",nCores
  }
' /proc/cpuinfo
n=0
for dir in /sys/block/*; do
  name="${dir##*/}"
  case "$name" in sd[a-z]*|hd[a-z]*|vd[a-z]*|xvd[a-z]*|nvme[0-9]*n[0-9]*|mmcblk[0-9]*) ;; *) continue ;; esac
  [ "$n" -lt 64 ] || break
  n=$((n+1))
  IFS= read -r size < "$dir/size" || continue
  IFS= read -r model < "$dir/device/model" || model=''
  printf 'storage %s %s %.128s\n' "$name" "$size" "$model"
done
n=0
for dir in /sys/class/net/*; do
  [ -d "$dir/device" ] || continue
  name="${dir##*/}"
  case "$name" in enx*|wlx*|*[!a-zA-Z0-9_-]*) continue ;; esac
  [ "$n" -lt 32 ] || break
  n=$((n+1))
  IFS= read -r state < "$dir/operstate" && [ "$state" = up ] || continue
  IFS= read -r power < "$dir/device/power/runtime_status" && [ "$power" = active ] || continue
  IFS= read -r speed < "$dir/speed" || continue
  case "$speed" in ''|*[!0-9]*|0|65535|4294967295) continue ;; esac
  printf 'link %s %s\n' "$name" "$speed"
done
__SV_DEVICE_SCAN__
fi
printf '__SV_DEVICE_END__\n'`

var blockName = regexp.MustCompile(`^((sd|hd|vd|xvd)[a-z]{1,4}|nvme[0-9]+n[0-9]+|mmcblk[0-9]+)$`)
var linkName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,15}$`)
var macInName = regexp.MustCompile(`(?i)[0-9a-f]{12}`)
var versionName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$`)
var driverVersion = regexp.MustCompile(`^[0-9]+(\.[0-9]+){1,4}$`)
var uniqueDeviceText = regexp.MustCompile(`(?i)(\b[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}\b|` +
	`\b([0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b|\b([0-9a-f]{4}\.){2}[0-9a-f]{4}\b|\b(enx|wlx)?[0-9a-f]{12,}\b|` +
	`\b(\d{1,3}\.){3}\d{1,3}\b|\S@\S|` +
	`\b(serial( number)?|s/?n|uuid|guid|password|token)\b)`)

func deviceText(text string) string {
	if len(text) > 192 || !utf8.ValidString(text) || uniqueDeviceText.MatchString(text) ||
		strings.IndexFunc(text, func(c rune) bool {
			return c != '\t' && unicode.In(c, unicode.C, unicode.Zl, unicode.Zp, unicode.Other_Default_Ignorable_Code_Point)
		}) >= 0 {
		return ""
	}
	text = strings.Join(strings.Fields(text), " ")
	switch strings.ToLower(text) {
	case "-", "?", "default string", "not applicable", "not specified", "to be filled by o.e.m.", "none", "unknown", "n/a":
		return ""
	}
	return strings.Clone(text)
}

// An empty result is cached too. A missing optional tool must not add
// another hardware scan to every 5-second counter query.
func parseDevice(raw string) obj {
	device := obj{}
	const marker = "\n__SV_DEVICE__\n"
	start := strings.LastIndex(raw, marker)
	if start < 0 {
		return device
	}
	body, _, ok := strings.Cut(raw[start+len(marker)-1:], "\n__SV_DEVICE_END__\n")
	if !ok || len(body) > 16384 {
		return device
	}
	seen := map[string]bool{}
	var storage, links []obj
	counts := map[string]int{}
	for line := range strings.SplitSeq(body, "\n") {
		field, value, ok := strings.Cut(line, " ")
		if !ok || len(line) > 256 {
			continue
		}
		switch field {
		case "os", "board", "cpu":
			if field == "os" && len(value) > 1 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
				value = value[1 : len(value)-1]
			}
			if clean := deviceText(value); clean != "" {
				device[strings.Clone(field)] = clean
			}
		case "arch", "kernel", "gpuDriver":
			if (field == "gpuDriver" && driverVersion.MatchString(value)) || (field != "gpuDriver" && versionName.MatchString(value) && !uniqueDeviceText.MatchString(value)) {
				device[strings.Clone(field)] = strings.Clone(value)
			}
		case "threads", "sockets", "physicalCores":
			if n, err := strconv.ParseUint(value, 10, 20); err == nil && n > 0 {
				counts[field] = int(n)
			}
		case "storage":
			name, rest, ok := strings.Cut(value, " ")
			if !ok || !blockName.MatchString(name) || seen["disk/"+name] || len(storage) >= 64 {
				continue
			}
			rawSize, rawModel, _ := strings.Cut(rest, " ")
			sectors, err := strconv.ParseUint(rawSize, 10, 55)
			if err != nil || sectors == 0 {
				continue
			}
			seen["disk/"+name] = true
			disk := obj{"name": strings.Clone(name), "totalMiB": float64(sectors) / 2048}
			if model := deviceText(rawModel); model != "" {
				disk["model"] = model
			}
			storage = append(storage, disk)
		case "link":
			name, speed, ok := strings.Cut(value, " ")
			if !ok || !linkName.MatchString(name) || macInName.MatchString(name) || seen["link/"+name] || len(links) >= 32 {
				continue
			}
			rate, err := strconv.ParseUint(speed, 10, 24)
			if err != nil || rate == 0 || rate == 65535 {
				continue
			}
			seen["link/"+name] = true
			links = append(links, obj{"name": strings.Clone(name), "speedMbps": int(rate)})
		}
	}
	if len(storage) > 0 {
		device["storage"] = storage
	}
	if len(links) > 0 {
		device["links"] = links
	}
	if threads := counts["threads"]; threads > 0 {
		device["threads"] = threads
		if cores := counts["physicalCores"]; cores > 0 && cores <= threads {
			device["physicalCores"] = cores
		}
		if n := counts["sockets"]; n > 0 && n <= threads && (counts["physicalCores"] == 0 || n <= counts["physicalCores"]) {
			device["sockets"] = n
		}
	}
	return device
}
