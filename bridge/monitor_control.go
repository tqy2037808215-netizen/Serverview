package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"sync"
)

// A disconnect can take time to drain transfers. Its notification can thus
// follow a rejected set command. Report only the requested transport IDs
// that are already unavailable so healthy members need not wait or restart.
func (e *engine) reportMissingMonitors(q request) bool {
	if q.Req <= 0 || !validMonitorSet(q) || e.exiting.Load() {
		return false
	}
	var missing []string
	for _, id := range q.Hosts {
		if _, err := e.get(id); err == closed {
			missing = append(missing, id)
		}
	}
	if len(missing) == 0 || e.exiting.Load() {
		return false
	}
	e.emit(obj{"type": "reply", "req": q.Req, "error": closed.Error(), "unavailableHosts": missing})
	return true
}

// Control changes are serialized. Polling and process commands use the peer's
// own current run, so they never queue behind a different peer's handoff.
type monitorGroup struct {
	mu     sync.Mutex
	latest int64
	runs   []*monitorRun // in requested order
}

type monitorRun struct {
	peer       *peer
	ticket, id int64
	ctx        context.Context
	cancel     context.CancelCauseFunc
	done       chan struct{}
	refresh    chan chan struct{}
	approval   *processApproval // guarded by peer.controlMu
}

var paused = errors.New("采样已暂停")

// Decode this list only for monitor.set. A missing or null list must never
// turn into the explicit [] all-stop. Reject duplicate fields, including
// escaped spellings, instead of letting a later value replace the first.
func readMonitorSet(raw []byte, q *request) bool {
	if len(raw) > 8<<10 {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if token, err := dec.Token(); err != nil || token != json.Delim('{') {
		return false
	}
	seen := make(map[string]bool, 4)
	for dec.More() {
		token, err := dec.Token()
		key, ok := token.(string)
		if err != nil || !ok || seen[key] {
			return false
		}
		seen[key] = true
		switch key {
		case "op", "req", "ticket":
			var skip json.RawMessage
			if dec.Decode(&skip) != nil {
				return false
			}
		case "hosts":
			if dec.Decode(&q.Hosts) != nil {
				return false
			}
		default:
			return false
		}
	}
	// The Windows transport routes replies by a positive Int32 request ID.
	// Never apply a batch whose outcome cannot be correlated to its caller.
	return seen["op"] && seen["req"] && q.Req > 0 && q.Req <= math.MaxInt32 &&
		seen["ticket"] && q.Hosts != nil
}

func validMonitorSet(q request) bool {
	if q.Ticket <= 0 || q.Host != "" || q.Hosts == nil || len(q.Hosts) > maxPeers {
		return false
	}
	for i, host := range q.Hosts {
		if !tokenID.MatchString(host) || host == localHost || slices.Contains(q.Hosts[:i], host) {
			return false
		}
	}
	return true
}

func (run *monitorRun) state() obj {
	return obj{"host": run.peer.id, "ticket": run.ticket, "id": run.id}
}

// A stale control reports the actual streams, including their original
// tickets. A single-host response keeps its original protocol shape.
func (g *monitorGroup) state(multiple bool) obj {
	streams := make([]obj, 0, len(g.runs))
	for _, run := range g.runs {
		if run.ctx.Err() != nil || run.peer.closing.Load() {
			continue
		}
		if !multiple {
			return run.state()
		}
		streams = append(streams, run.state())
	}
	if multiple {
		return obj{"ticket": g.latest, "streams": streams}
	}
	return obj{"host": "", "ticket": g.latest, "id": int64(0)}
}

// A producer closes done before taking the control mutex. A replacement for
// the same host may already exist by then, so remove by run identity only.
func (g *monitorGroup) retire(run *monitorRun) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if i := slices.Index(g.runs, run); i >= 0 {
		g.runs = slices.Delete(g.runs, i, i+1)
	}
}

// Cancel the entire outgoing set before waiting on any one SSH channel.
// A silent server thus costs one bounded cancellation interval for the batch.
func (e *engine) stopMonitors(runs []*monitorRun) error {
	for _, run := range runs {
		run.cancel(paused)
	}
	for _, run := range runs {
		select {
		case <-run.done:
		case <-e.ctx.Done():
			return closed
		}
	}
	return nil
}

func (e *engine) setMonitor(q request) (obj, error) {
	const maxTicket = 1<<53 - 1
	multiple := q.Op == "monitor.set"
	stop := q.Op == "monitor.pause"
	if q.Ticket <= 0 || q.Ticket > maxTicket || multiple && !validMonitorSet(q) ||
		!multiple && !stop && q.Host == "" {
		return nil, invalid
	}
	g := &e.monitors
	g.mu.Lock()
	defer g.mu.Unlock()
	if e.ctx.Err() != nil || e.exiting.Load() {
		return nil, closed
	}
	if q.Ticket <= g.latest {
		return g.state(multiple), nil
	}
	// A structurally valid request fences older controls even if its target
	// subsequently proves to be disconnected.
	g.latest = q.Ticket
	if stop {
		var outgoing []*monitorRun
		for _, run := range g.runs {
			if q.Host == "" || run.peer.id == q.Host {
				outgoing = append(outgoing, run)
			}
		}
		if err := e.stopMonitors(outgoing); err != nil {
			return nil, err
		}
		return g.state(false), nil
	}

	hosts := q.Hosts
	if !multiple {
		hosts = []string{q.Host}
	}
	targets := make([]*peer, len(hosts))
	for i, id := range hosts {
		p, err := e.get(id)
		if err != nil {
			return nil, err
		}
		targets[i] = p
	}
	var outgoing []*monitorRun
	for _, run := range g.runs {
		if !slices.Contains(targets, run.peer) || run.ctx.Err() != nil {
			outgoing = append(outgoing, run)
		}
	}
	if err := e.stopMonitors(outgoing); err != nil {
		return nil, err
	}
	return e.startMonitors(targets, multiple)
}

// Recheck the full set after any cancellation wait. Never start a subset
// when a connection has gone away or been replaced. Holding e.mu here only
// protects an in-memory identity check and publication, never SSH or output.
func (e *engine) startMonitors(targets []*peer, multiple bool) (obj, error) {
	g := &e.monitors
	runs := make([]*monitorRun, len(targets))
	for i, p := range targets {
		run := p.monitor.Load()
		if run != nil && run.ctx.Err() != nil {
			// A retained host may have failed while other hosts were
			// stopping. Its old end event must precede the new generation.
			select {
			case <-run.done:
				run = nil
			case <-e.ctx.Done():
				return nil, closed
			}
		}
		runs[i] = run
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.ctx.Err() != nil || e.exiting.Load() {
		return nil, closed
	}
	for _, p := range targets {
		if e.peers[p.id] != p || p.closing.Load() || p.ctx.Err() != nil {
			return nil, closed
		}
	}
	streams := make([]obj, len(targets))
	for i, p := range targets {
		run := runs[i]
		if run == nil {
			ctx, cancel := context.WithCancelCause(p.ctx)
			run = &monitorRun{peer: p, ticket: g.latest, id: p.monitorID.Add(1), ctx: ctx, cancel: cancel,
				done: make(chan struct{}), refresh: make(chan chan struct{}, 1)}
			p.monitor.Store(run)
			go e.monitor(p, run)
		}
		runs[i], streams[i] = run, run.state()
	}
	g.runs = runs
	if !multiple {
		return streams[0], nil
	}
	return obj{"ticket": g.latest, "streams": streams}, nil
}
