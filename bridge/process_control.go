package main

import (
	"bufio"
	"context"
	_ "embed"
	"encoding/json"
	"io"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

//go:embed proc_control.py
var controlTask string

// Only compiled code is quoted into the command. Even verified target
// fields travel through the channel's stdin, never through the shell.
var controlCommand = "/usr/bin/python3 -I -B -S -c '" +
	strings.ReplaceAll(readTask+"\n"+controlTask, "'", "'\\''") + "'"

type processApproval struct {
	token, identity string
	pid, gpu        int
	expires         time.Time
}

var processStale = fail("进程或采样身份已变化，请刷新进程后重新核对。")
var processBusy = fail("当前有进程操作正在进行，请稍后再试。")

func (e *engine) processStream(p *peer, run *monitorRun, q request) bool {
	return run != nil && p.id == q.Host && p.monitor.Load() == run && q.Stream == run.id && p == run.peer &&
		!e.exiting.Load() && !p.closing.Load() && p.ctx.Err() == nil && run.ctx.Err() == nil &&
		p.details.Load()
}

func (p *peer) processTarget(q request) *processTarget {
	if q.GPU == nil || q.PID <= 1 || q.Identity == "" || len(q.Identity) > 128 {
		return nil
	}
	p.detailsMu.Lock()
	defer p.detailsMu.Unlock()
	if !p.details.Load() || time.Since(p.latest.time) > 45*time.Second {
		return nil
	}
	target := p.latest.targets[q.Identity]
	if target == nil || target.pid != q.PID || !slices.Contains(target.devices, *q.GPU) || target.user != p.user {
		return nil
	}
	return target
}

func (run *monitorRun) requestProcesses() chan struct{} {
	if run.ctx.Err() != nil {
		return nil
	}
	ready := make(chan struct{})
	select {
	case run.refresh <- ready:
		return ready
	default:
		return nil
	}
}

func (e *engine) processAction(q request) (any, error) {
	p, err := e.get(q.Host)
	if err != nil {
		return nil, err
	}
	run := p.monitor.Load()
	if !e.processStream(p, run, q) {
		return nil, processStale
	}
	if !p.controlMu.TryLock() {
		return nil, processBusy
	}
	if q.Op == "process.refresh" {
		defer p.controlMu.Unlock()
		pending := run.requestProcesses()
		if pending == nil {
			return nil, processBusy
		}
		select {
		case <-pending:
			if !e.processStream(p, run, q) {
				return nil, processStale
			}
			return true, nil
		case <-run.ctx.Done():
			return nil, processStale
		case <-time.After(38 * time.Second):
			return nil, fail("进程列表未能及时刷新，请检查连接。")
		}
	}
	// Only one in-flight exec per peer, even on a host which never
	// acknowledges a channel open. A timeout cannot queue a later signal.
	ctx, cancel := context.WithTimeout(run.ctx, 13*time.Second)
	defer cancel()
	type result struct {
		value any
		err   error
	}
	done := make(chan result, 1)
	var committing atomic.Bool
	go func() {
		var reply result
		defer func() {
			if recover() != nil {
				run.approval = nil
				reply = result{nil, fail("进程身份核验已中断。")}
				if committing.Load() {
					reply = result{obj{"state": "uncertain"}, nil}
				}
			}
			p.controlMu.Unlock()
			done <- reply
		}()
		reply.value, reply.err = e.controlProcess(ctx, p, run, q, &committing)
	}()
	select {
	case res := <-done:
		return res.value, res.err
	case <-ctx.Done():
		if committing.Load() {
			return obj{"state": "uncertain"}, nil
		}
		return nil, fail("进程核验已中断，未提交结束请求。")
	}
}

// The caller owns p.controlMu. Read-only preparation and signal submission
// each re-read the process and GPU set on the original authenticated peer.
func (e *engine) controlProcess(ctx context.Context, p *peer, run *monitorRun, q request, committing *atomic.Bool) (any, error) {
	approval := run.approval
	run.approval = nil
	target := p.processTarget(q)
	commit := q.Op == "process.terminate"
	if target == nil || !e.processStream(p, run, q) ||
		(commit && (approval == nil || approval.token != q.Token || approval.identity != q.Identity ||
			approval.pid != q.PID || approval.gpu != *q.GPU || !time.Now().Before(approval.expires))) {
		return nil, processStale
	}
	valid := func() bool {
		return ctx.Err() == nil && e.processStream(p, run, q) && p.processTarget(q) == target &&
			(!commit || time.Now().Before(approval.expires))
	}
	outcome := p.checkTask(ctx, target, commit, valid, committing)
	if committing.Load() {
		if e.processStream(p, run, q) {
			run.requestProcesses()
		}
		if outcome == "sent" || outcome == "exited" || outcome == "gone" {
			return obj{"state": outcome}, nil
		}
		if outcome != "denied" && outcome != "changed" && outcome != "driver" && outcome != "device" {
			return obj{"state": "uncertain"}, nil
		}
	}
	switch outcome {
	case "verified":
		if commit || !valid() {
			return nil, processStale
		}
		grant := randomID()
		run.approval = &processApproval{grant, q.Identity, q.PID, *q.GPU, time.Now().Add(20 * time.Second)}
		return obj{"token": grant, "pid": target.pid, "gpu": *q.GPU, "name": target.name, "user": target.user,
			"devices": target.devices, "expiresInMs": 20000}, nil
	case "gone":
		if e.processStream(p, run, q) {
			run.requestProcesses()
		}
		if commit {
			return obj{"state": "gone"}, nil
		}
		return nil, fail("进程已退出，正在刷新列表。")
	case "changed", "cancelled":
		return nil, processStale
	case "denied", "protected":
		return nil, fail("该进程受保护，或当前账号无权结束。")
	case "device":
		return nil, fail("无法核实进程与所列显卡的设备对应关系，未发送信号。")
	case "driver":
		return nil, fail("无法复核 GPU 占用，请检查服务器驱动。未发送信号。")
	case "unsupported":
		return nil, fail("服务器不支持安全的进程句柄，未发送信号。")
	default:
		return nil, fail("未完成进程身份核验，请检查系统 Python 和连接。")
	}
}

func (p *peer) checkTask(ctx context.Context, t *processTarget, commit bool, valid func() bool, committing *atomic.Bool) string {
	if !valid() {
		return "cancelled"
	}
	s, err := p.conn.NewSession()
	if err != nil {
		return ""
	}
	closeChannel := sync.OnceFunc(func() { s.Close() })
	defer closeChannel()
	stop := context.AfterFunc(ctx, closeChannel)
	defer stop()
	in, err := s.StdinPipe()
	if err != nil {
		return ""
	}
	out, err := s.StdoutPipe()
	if err != nil {
		return ""
	}
	s.Stderr = io.Discard
	if !valid() || s.Start(controlCommand) != nil {
		return ""
	}
	data := obj{"pid": t.pid, "name": t.name, "user": t.user, "uid": t.uid, "start": t.start, "device": t.device,
		"inode": t.inode, "devices": t.devices, "uuids": t.uuids, "commit": commit}
	if json.NewEncoder(in).Encode(data) != nil {
		return ""
	}
	lines := bufio.NewScanner(io.LimitReader(out, 8192))
	for lines.Scan() {
		line := lines.Text()
		if line == "__SV_CONTROL_READY__" {
			if !commit || committing.Load() || !valid() {
				return "cancelled"
			}
			committing.Store(true)
			if ctx.Err() != nil {
				return "cancelled"
			}
			if _, err := io.WriteString(in, "confirmed\n"); err != nil {
				return ""
			}
			continue
		}
		if code, ok := strings.CutPrefix(line, "__SV_CONTROL__"); ok {
			return code
		}
	}
	return ""
}
