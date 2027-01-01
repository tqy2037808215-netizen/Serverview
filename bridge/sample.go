package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"time"
)

const query = `LC_ALL=C; export LC_ALL
sv_counters() {
  if [ -e "$1" ] && [ ! -r "$1" ]; then
    printf '__SV_NO_ACCESS__\n'
  else
    cat "$1"
  fi
}
printf '__SV_BEGIN__\n'
nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits || case $? in 4) printf '__SV_GPU_DENIED__\n';; 127) printf '__SV_GPU_MISSING__\n';; *) printf '__SV_GPU_FAILED__\n';; esac
printf '\n__SV_STAT__\n'
sv_counters /proc/stat
printf '\n__SV_MEMORY__\n'
sv_counters /proc/meminfo
printf '\n__SV_DISK__\n'
sv_counters /proc/diskstats
printf '\n__SV_NET__\n'
sv_counters /proc/net/dev
printf '\n__SV_END__\n'`

// Timestamp the base counters when their final marker arrives. The optional
// capacity, driver and owner queries may finish several seconds after /proc/net/dev.
// Both ends of a rate interval must be measured at the same point in the query.
type limited struct {
	buf                    bytes.Buffer
	baseAt, diskAt, appsAt int64
}

func (l *limited) Write(p []byte) (int, error) {
	at := time.Now().UnixMilli()
	before := l.buf.Len()
	if before+len(p) > 2<<20 {
		return 0, errors.New("limit")
	}
	n, err := l.buf.Write(p)
	remember := func(field *int64, marker string) {
		if *field != 0 {
			return
		}
		// The SSH transport can split a marker at any byte.
		from := max(0, before-len(marker)+1)
		if bytes.Contains(l.buf.Bytes()[from:], []byte(marker)) {
			*field = at
		}
	}
	remember(&l.baseAt, "\n__SV_END__\n")
	remember(&l.diskAt, "\n__SV_CARDS__\n")
	remember(&l.appsAt, "\n__SV_OWNERS__\n")
	return n, err
}
func parseRaw(src string, at int64) (obj, error) {
	markers := []string{"__SV_BEGIN__", "__SV_STAT__", "__SV_MEMORY__", "__SV_DISK__", "__SV_NET__", "__SV_END__"}
	names := []string{"gpu", "stat", "meminfo", "diskstats", "net"}
	frame := obj{"at": at}
	part := -1
	var data strings.Builder
	for line := range strings.SplitSeq(src, "\n") {
		line = strings.TrimSuffix(line, "\r")
		if line == markers[part+1] {
			if part >= 0 {
				frame[names[part]] = data.String()
				data.Reset()
			}
			part++
			if part == len(names) {
				return frame, nil
			}
			continue
		}
		if part < 0 || len(line) == 0 {
			continue
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if part > 0 && trimmed == "__SV_NO_ACCESS__" {
			data.WriteString("__SV_NO_ACCESS__\n")
			continue
		}
		switch part {
		case 0:
			// Preserve quoted numeric indices for the CSV decoder.
			index := strings.TrimPrefix(trimmed, "\"")
			if (index == "" || index[0] < '0' || index[0] > '9') && !strings.HasPrefix(trimmed, "__SV_GPU_") {
				continue
			}
		case 1:
			if !strings.HasPrefix(line, "cpu") && !strings.HasPrefix(line, "btime ") {
				continue
			}
		case 2:
			if !strings.HasPrefix(line, "MemTotal:") && !strings.HasPrefix(line, "MemAvailable:") {
				continue
			}
		case 3:
			if !(trimmed[0] >= '0' && trimmed[0] <= '9') {
				continue
			}
		case 4:
			if !strings.Contains(line, ":") {
				continue
			}
		}
		data.WriteString(line)
		data.WriteByte('\n')
	}
	return nil, fail("采样不完整")
}

func (p *peer) setDetails(active bool) {
	p.detailsMu.Lock()
	defer p.detailsMu.Unlock()
	if p.details.Swap(active) != active {
		p.detailsGeneration++
		// Paused hosts may not receive another poll for a long time.
		p.latest = metadata{}
	}
}

// Opening a channel and waiting for an SSH exec response are both blocking.
// One independent slot per peer bounds silent queries without draining the
// capacity for SFTP or PTY, even if a server never acknowledges channel close.
func (p *peer) readStatsContext(parent context.Context) (obj, error) {
	ctx, cancel := context.WithTimeout(parent, 18*time.Second)
	defer cancel()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case p.querying <- struct{}{}:
	}
	type result struct {
		frame obj
		err   error
	}
	done := make(chan result, 1)
	go func() {
		frame, err := p.collectStats(ctx)
		<-p.querying
		done <- result{frame, err}
	}()
	select {
	case completed := <-done:
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return completed.frame, completed.err
	case <-ctx.Done():
		// Usually the exec channel closes immediately. A lost reply must
		// not block handoff to a healthy host or release this peer's slot.
		select {
		case <-done:
		case <-time.After(150 * time.Millisecond):
		}
		return nil, ctx.Err()
	}
}

func (p *peer) collectStats(ctx context.Context) (obj, error) {
	if ctx.Err() != nil || p.closing.Load() {
		return nil, closed
	}
	s, err := p.conn.NewSession()
	if err != nil {
		return nil, closed
	}
	closeChannel := sync.OnceFunc(func() { s.Close() })
	defer closeChannel()
	stop := context.AfterFunc(ctx, closeChannel)
	defer stop()
	var data limited
	s.Stdout = &data
	s.Stderr = io.Discard
	p.detailsMu.Lock()
	generation := p.detailsGeneration
	enabled := p.details.Load()
	now := time.Now()
	collect := enabled && (now.Sub(p.latest.time) >= 30*time.Second || now.UnixMilli() < p.latest.time.UnixMilli())
	p.detailsMu.Unlock()
	command := query
	if collect {
		command += "\n" + extendedQuery
	}
	if p.device == nil {
		command += "\n" + deviceQuery
	}
	started := time.Now()
	if ctx.Err() != nil || p.closing.Load() || s.Run(command) != nil || ctx.Err() != nil {
		return nil, closed
	}
	raw := data.buf.String()
	if data.baseAt == 0 {
		data.baseAt = time.Now().UnixMilli()
	}
	frame, err := parseRaw(raw, data.baseAt)
	if err != nil {
		return frame, err
	}
	if p.device == nil {
		p.device = parseDevice(raw)
	}
	if len(p.device) != 0 {
		frame["device"] = p.device
	}
	if !enabled {
		return frame, nil
	}
	p.detailsMu.Lock()
	defer p.detailsMu.Unlock()
	if ctx.Err() == nil && p.details.Load() && generation == p.detailsGeneration {
		if collect {
			if data.appsAt == 0 {
				data.appsAt = time.Now().UnixMilli()
			}
			p.latest = parseMetadata(raw, data.appsAt)
			if data.diskAt != 0 {
				for _, mount := range p.latest.mounts {
					mount["at"] = data.diskAt
				}
			}
			p.latest.time = started
		}
		frame["mounts"] = p.latest.mounts
		frame["mountStatus"] = p.latest.mountStatus
		frame["processes"] = p.latest.processes
	}
	return frame, err
}

func (e *engine) monitor(p *peer, run *monitorRun) {
	const period = 5000
	send := func(payload obj) {
		payload["id"] = run.id
		e.emit(obj{"type": "monitor", "host": p.id, "event": payload, "ticket": run.ticket})
	}
	send(obj{"type": "start", "kind": "ssh", "at": time.Now().UnixMilli(), "period": period})
	state := "stopped"
	defer func() {
		run.cancel(nil)
		if errors.Is(context.Cause(run.ctx), paused) {
			state = "paused"
		}
		send(obj{"type": "end", "status": state})
		p.monitor.CompareAndSwap(run, nil)
		close(run.done)
		e.monitors.retire(run)
	}()
	var request chan struct{}
	for i := 1; ; i++ {
		if run.ctx.Err() != nil || p.closing.Load() {
			return
		}
		if request != nil {
			p.detailsMu.Lock()
			p.latest.time = time.Time{}
			p.detailsMu.Unlock()
		}
		began := time.Now()
		stats, err := p.readStatsContext(run.ctx)
		if err != nil {
			state = "lost"
			if p.ctx.Err() == nil {
				state = "interrupted"
			}
			if errors.Is(err, context.DeadlineExceeded) {
				state = "timeout"
			}
			return
		}
		if run.ctx.Err() != nil || p.closing.Load() {
			return
		}
		send(obj{"type": "sample", "seq": i, "reading": stats})
		if request != nil {
			close(request)
			request = nil
		}
		// No overlapping samples or bursts of catch-up queries.
		pause := max(500*time.Millisecond, period*time.Millisecond-time.Since(began))
		select {
		case <-time.After(pause):
		case request = <-run.refresh:
			// A user-initiated process refresh uses the existing producer.
			// Never launch overlapping queries or an extra periodic sampler.
			if gap := 1500*time.Millisecond - time.Since(began); gap > 0 {
				select {
				case <-time.After(gap):
				case <-run.ctx.Done():
					return
				}
			}
		case <-run.ctx.Done():
			return
		}
	}
}
