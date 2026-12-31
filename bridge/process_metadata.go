package main

import (
	_ "embed"
	"encoding/json"
	"sort"
	"strings"
)

// The normal sampler contains no signal operation. It only consults PIDs
// returned by the GPU driver, with the original ps fallback on small hosts.
//
//go:embed proc_read.py
var readTask string

//go:embed proc_scan.py
var scanTasks string

var extendedQuery = baseMetadata + `
if [ -n "$pids" ] && [ -x /usr/bin/python3 ]; then
  /usr/bin/python3 -I -B -S - "$pids" 2>/dev/null <<'__SV_READ_PIDS__' || :
` + readTask + "\n" + scanTasks + `
__SV_READ_PIDS__
fi
`

type processInfo struct {
	PID                               int
	Name, User, State, Reason         string
	UID, ParentPID, Threads           *int
	MemoryMiB, ElapsedSec, CPUSeconds *float64
	Start, Device, Inode              uint64
}

type processTarget struct {
	pid                  int
	name, user           string
	uid                  int
	start, device, inode uint64
	devices              []int
	uuids                []string
}

func processExtras(raw string) map[int]*processInfo {
	_, section, ok := strings.Cut(raw, "__SV_PROCESS_INFO__\n")
	if !ok {
		return nil
	}
	section, _, ok = strings.Cut(section, "__SV_PROCESS_END__\n")
	if !ok {
		return nil
	}
	result := map[int]*processInfo{}
	for line := range strings.SplitSeq(strings.TrimSpace(section), "\n") {
		if len(result) >= 1024 || len(line) > 4096 {
			break
		}
		var info processInfo
		if json.Unmarshal([]byte(line), &info) != nil || info.PID <= 0 || info.PID > 999999999 {
			continue
		}
		if _, duplicate := result[info.PID]; duplicate {
			result[info.PID] = nil
		} else {
			result[info.PID] = &info
		}
	}
	return result
}

var processStates = map[string]string{
	"R": "运行中", "S": "休眠", "D": "等待 I/O", "T": "已暂停", "t": "调试暂停",
	"Z": "僵尸", "X": "已退出", "x": "已退出", "I": "空闲", "P": "暂停中",
}
var processReasons = map[string]string{
	"namespace": "无法确认当前环境与驱动的 PID 一致，仅显示驱动返回的信息。请在宿主机上查看。",
	"access":    "当前账号无权读取完整的进程身份。",
	"missing":   "登录环境中查不到这个 PID，可能已退出，或驱动和当前容器的 PID 不一致。",
	"gone":      "该进程已经结束。",
	"owner":     "该进程属于其他账号，不能结束。",
	"protected": "不能结束系统、特权或受保护的进程。",
	"pidfd":     "此服务器不支持安全的进程句柄，不能结束。",
	"changed":   "进程身份发生变化，请重新采样。",
}

func enrichProcess(row obj, info *processInfo) {
	if info == nil {
		row["reason"] = "没有取得进程身份，请检查 /proc 访问权限和系统 Python 3。"
		return
	}
	if state := processStates[info.State]; state != "" {
		row["state"] = state
	}
	if n := info.ParentPID; n != nil && *n >= 0 && *n <= 999999999 {
		row["parentPid"] = *n
	}
	if n := info.Threads; n != nil && *n > 0 && *n < 1<<28 {
		row["threads"] = *n
	}
	if n := info.UID; n != nil && *n >= 0 && *n < 1<<32 {
		row["uid"] = *n
	}
	for key, value := range map[string]*float64{"memoryMiB": info.MemoryMiB, "elapsedSec": info.ElapsedSec, "cpuSeconds": info.CPUSeconds} {
		if value != nil && *value >= 0 && *value < 1<<53 {
			row[key] = *value
		}
	}
	user, name := processField(info.User, 64), processField(info.Name, 160)
	if user != "" {
		row["user"] = user
	}
	if name != "" {
		row["name"] = name
	}
	why := processReasons[info.Reason]
	if why == "" && (info.PID <= 1 || info.Reason != "" || name == "" || user == "" || info.Start == 0 || info.Inode == 0 ||
		info.UID == nil || *info.UID <= 0 || *info.UID >= 1<<32 || row["state"] == nil ||
		info.State == "Z" || info.State == "X" || info.State == "x") {
		why = "未能核实完整的进程身份，不能结束。"
	}
	if why != "" {
		row["reason"] = why
	}
}

func processTargets(rows []obj, extras map[int]*processInfo, uuids map[int]string) map[string]*processTarget {
	// Keep OS identity and UUIDs in this connection's memory, outside the
	// web page. Repeated records on one GPU are not an unambiguous target.
	byPID := map[int][]obj{}
	for _, row := range rows {
		pid := row["pid"].(int)
		byPID[pid] = append(byPID[pid], row)
	}
	targets := map[string]*processTarget{}
	for pid, group := range byPID {
		info := extras[pid]
		if info == nil || group[0]["reason"] != nil {
			continue
		}
		target := &processTarget{pid: pid, name: group[0]["name"].(string), user: group[0]["user"].(string),
			uid: *info.UID, start: info.Start, device: info.Device, inode: info.Inode}
		valid := true
		seen := map[int]bool{}
		for _, row := range group {
			gpu := row["gpu"].(int)
			if seen[gpu] || uuids[gpu] == "" || row["reason"] != nil || row["name"] != target.name || row["user"] != target.user {
				valid = false
				break
			}
			seen[gpu] = true
			target.devices = append(target.devices, gpu)
		}
		if !valid {
			for _, row := range group {
				row["reason"] = "同一进程的显卡记录存在冲突，不能结束。"
			}
			continue
		}
		sort.Ints(target.devices)
		for _, gpu := range target.devices {
			target.uuids = append(target.uuids, uuids[gpu])
		}
		identity := randomID()
		targets[identity] = target
		for _, row := range group {
			row["identity"] = identity
		}
	}
	return targets
}
