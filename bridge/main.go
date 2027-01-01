package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"
)

type obj map[string]any
type request struct {
	Profile                                                               hostProfile
	LocalID                                                               string
	registered                                                            func()
	boundRoot                                                             *volume
	boundShell                                                            *shell
	Req                                                                   int
	Ticket                                                                int64
	Hosts                                                                 []string `json:"-"`
	Stream                                                                int64
	PID                                                                   int
	GPU                                                                   *int
	Identity                                                              string
	Op, Host, Path, Side, To, Revision, Data, Job, From, Replace, Session string
	Name, User, Address, Alias, Password, Pin, KeyFile, Token, Ref        string
	Shell                                                                 string
	Cols, Rows, Port                                                      int
	Trust, Details, Test, Active, Absolute                                bool
}
type engine struct {
	exiting            atomic.Bool
	bookWrites         atomic.Int32
	monitors           monitorGroup
	claims             directoryClaims
	profileDir         string
	sshHome            string
	ctx                context.Context
	cancel             context.CancelFunc
	mu, out, mutations sync.Mutex
	releaseTimer       *time.Timer
	releaseAt          time.Time
	peers              map[string]*peer
	shells             map[string]*shell
	localSessions      map[string]bool
	trust              map[string]chan bool
	pending            map[string]context.CancelFunc
	jobs               map[string]context.CancelFunc
	slots              chan struct{}
	commands           chan struct{}
	local              *volume
}

func desktopEngine() *engine {
	ctx, cancel := context.WithCancel(context.Background())
	e := &engine{
		ctx: ctx, cancel: cancel,
		peers:    make(map[string]*peer),
		shells:   make(map[string]*shell),
		trust:    make(map[string]chan bool),
		pending:  make(map[string]context.CancelFunc),
		jobs:     make(map[string]context.CancelFunc),
		slots:    make(chan struct{}, 2),
		commands: make(chan struct{}, 48),
	}
	e.sshHome, _ = os.UserHomeDir()
	if dir := os.Getenv("LOCALAPPDATA"); filepath.IsAbs(dir) && !strings.HasPrefix(dir, `\\`) {
		e.profileDir = filepath.Join(dir, "Serverview", "Hosts")
	}
	return e
}
func randomID() string {
	b := make([]byte, 18)
	if _, err := rand.Read(b); err != nil {
		panic("identity unavailable")
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

var tokenID = regexp.MustCompile("^[a-zA-Z0-9_-]{1,90}$")
var closed = errors.New("连接已断开，请重新连接")
var invalid = errors.New("操作参数无效")
var denied = errors.New("该请求不适用于当前会话")
var changed = errors.New("原文件或路径已变化，请重新加载后操作")
var cancelled = errors.New("操作已取消")

func fail(msg string) error { return errors.New(msg) }

func (e *engine) reply(req int, value any, err error) {
	if req <= 0 {
		return
	}
	if f, ok := value.(fileData); ok && err == nil && len(f.Data) >= frameChunk {
		e.emit(previewReply{req, f})
		return
	}
	answer := obj{"type": "reply", "req": req}
	if err != nil {
		answer["error"] = err.Error()
	} else {
		answer["value"] = value
	}
	e.emit(answer)
}
func (e *engine) shutdown() {
	e.cancel()
	e.mu.Lock()
	terminals := e.stopLocalTerminalsLocked()
	if e.releaseTimer != nil {
		e.releaseTimer.Stop()
		e.releaseTimer = nil
	}
	for _, p := range e.peers {
		p.stop()
	}
	if e.local != nil {
		e.local.root.Close()
	}
	e.mu.Unlock()
	waitLocalTerminals(terminals)
}
func (e *engine) get(id string) (*peer, error) {
	e.mu.Lock()
	p := e.peers[id]
	e.mu.Unlock()
	if e.exiting.Load() || p == nil || p.ctx.Err() != nil || p.closing.Load() {
		return nil, closed
	}
	return p, nil
}
func (e *engine) dispatch(q request) (any, error) {
	if e.exiting.Load() {
		return nil, closed
	}
	switch q.Op {
	case "book.load", "book.save", "book.remove":
		return e.book(q)
	case "profiles":
		return e.aliasCatalog(), nil
	case "profiles.describe":
		return e.describeProfile(q)
	case "profiles.rename":
		return e.renameDisplayName(q)
	case "connect":
		return e.connect(q)
	case "monitor", "monitor.pause", "monitor.set":
		return e.setMonitor(q)
	case "process.prepare", "process.terminate", "process.refresh":
		return e.processAction(q)
	case "monitor.details":
		p, err := e.get(q.Host)
		if err != nil {
			return nil, err
		}
		p.setDetails(q.Active)
		return q.Active, nil
	case "files.retry":
		if !q.Absolute {
			return nil, invalid
		}
		p, err := e.get(q.Host)
		if err != nil {
			return nil, err
		}
		return p.initializeFiles()
	case "root":
		return e.selectRoot(q.Path)
	case "list", "read", "save", "mkdir", "move", "remove", "version":
		return e.files(q)
	case "transfer":
		return nil, e.transfer(q)
	case "pty.open":
		return nil, e.openPTY(q)
	case "pty.close", "pty.resize", "pty.write":
		return nil, e.controlPTY(q)
	}
	return nil, invalid
}
func (e *engine) disconnectTarget(q request) (*peer, error) {
	p, err := e.get(q.Host)
	// Only orphan cleanup supplies a login token. A delayed result must
	// never close a different session even if its reported ID is wrong.
	if err == nil && q.Token != "" && p.loginToken != q.Token {
		return nil, denied
	}
	return p, err
}

// Cancellation and publication share e.mu. A successful handshake may
// already be registered before its reply reaches the renderer.
func (e *engine) cancelLogin(token string) {
	e.mu.Lock()
	for _, p := range e.peers {
		if p.loginToken == token {
			closing := p.closing.CompareAndSwap(false, true)
			e.mu.Unlock()
			if closing {
				go e.finishDisconnect(p)
			}
			return
		}
	}
	if cancel := e.pending[token]; cancel != nil {
		cancel()
	}
	e.mu.Unlock()
}

func (e *engine) finishDisconnect(p *peer) {
	e.drain(p.id, 2600*time.Millisecond)
	p.stop()
}
func (e *engine) drain(host string, budget time.Duration) {
	if host == "" {
		// Mark before looking at writer locks. Work still queued at EOF
		// must never obtain a fresh grant or publish after this point.
		e.exiting.Store(true)
		e.mu.Lock()
		e.stopLocalTerminalsLocked()
		for _, p := range e.peers {
			p.closing.Store(true)
		}
		for _, cancel := range e.pending {
			cancel()
		}
		e.mu.Unlock()
	}
	until := time.Now().Add(budget)
	for {
		n := 0
		if host == "" {
			if e.mutations.TryLock() {
				e.mutations.Unlock()
			} else {
				n++
			}
			n += int(e.bookWrites.Load())
		}
		e.mu.Lock()
		for id, cancel := range e.jobs {
			if host == "" || strings.HasPrefix(id, host+"/") {
				cancel()
				n++
			}
		}
		// A normal text save can also own a private .part file. Give it
		// the same bounded opportunity to clean up as an explicit transfer.
		for _, p := range e.peers {
			if p.closing.Load() && (host == "" || host == p.id) {
				if p.changes.TryLock() {
					p.changes.Unlock()
				} else {
					n++
				}
			}
		}
		e.mu.Unlock()
		if n == 0 || time.Now().After(until) {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
}
func (e *engine) fast(q request) bool {
	switch q.Op {
	case "disconnect":
		p, err := e.disconnectTarget(q)
		if err == nil && p.closing.CompareAndSwap(false, true) {
			// Mark first. No command received after the acknowledgement may
			// enter this account while its active transfers are draining.
			go e.finishDisconnect(p)
		}
		e.reply(q.Req, nil, err)
		return true
	case "trust":
		e.mu.Lock()
		ch := e.trust[q.Token]
		delete(e.trust, q.Token)
		e.mu.Unlock()
		if ch != nil {
			ch <- q.Trust
		}
	case "connect.cancel":
		if !tokenID.MatchString(q.Token) {
			e.reply(q.Req, nil, invalid)
			return true
		}
		e.cancelLogin(q.Token)
		e.reply(q.Req, true, nil)
		return true
	case "cancel":
		e.mu.Lock()
		cancel := e.jobs[q.Host+"/"+q.Job]
		e.mu.Unlock()
		if cancel != nil {
			cancel()
		}
	default:
		return false
	}
	e.reply(q.Req, nil, nil)
	return true
}
func (e *engine) serve() {
	ordered := map[string]chan struct{}{}
	var priorMonitor chan struct{}
	input := newFrameReader(os.Stdin)
	for {
		raw, ok := input.next()
		if !ok {
			return
		}
		if e.ctx.Err() != nil {
			clear(raw)
			return
		}
		var q request
		// Decode tickets separately so malformed requests still receive an
		// ordered rejection without advancing the monitor generation.
		wire := struct {
			*request
			Ticket json.RawMessage
		}{request: &q}
		err := json.Unmarshal(raw, &wire)
		if q.Op == "monitor.set" && err == nil && !readMonitorSet(raw, &q) {
			err = invalid
		}
		if q.Op == "profiles.describe" && (err != nil || !descriptionFields(raw)) {
			clear(raw)
			e.reply(q.Req, nil, invalid)
			continue
		}
		if q.Op == "pty.open" && (err != nil || !validPTYOpenFields(raw, q.Host)) {
			clear(raw)
			e.reply(q.Req, nil, invalid)
			continue
		}
		clear(raw)
		badTicket := wire.Ticket != nil && (json.Unmarshal(wire.Ticket, &q.Ticket) != nil || q.Ticket <= 0)
		if (err != nil || badTicket) && (q.Op == "monitor" || q.Op == "monitor.pause" || q.Op == "monitor.set") {
			q = request{Op: q.Op, Req: q.Req, Ticket: -1}
		} else if err != nil || len(q.Op) > 40 {
			continue
		} else if badTicket {
			e.reply(q.Req, nil, invalid)
			continue
		}
		if e.fast(q) {
			continue
		}
		select {
		case e.commands <- struct{}{}:
			if q.Op == "pty.write" || q.Op == "pty.resize" || q.Op == "pty.close" {
				e.mu.Lock()
				q.boundShell = e.shells[q.Session]
				e.mu.Unlock()
			}
			if q.Side == "local" || q.Op == "transfer" {
				e.mu.Lock()
				q.boundRoot = e.local
				e.mu.Unlock()
				if q.boundRoot == nil {
					<-e.commands
					e.reply(q.Req, nil, fail("请先选择本机目录"))
					continue
				}
				if q.Op == "transfer" && q.From == "remote" && q.LocalID != q.boundRoot.id {
					<-e.commands
					e.reply(q.Req, nil, changed)
					continue
				}
			}
			var ready, prior, finished chan struct{}
			switch q.Op {
			case "transfer", "connect", "pty.open":
				ready = make(chan struct{})
				q.registered = sync.OnceFunc(func() { close(ready) })
			case "monitor", "monitor.pause", "monitor.set", "monitor.details":
				// Keep sampling and privacy controls in wire order without
				// blocking the scanner or unrelated channels.
				prior = priorMonitor
				finished = make(chan struct{})
				priorMonitor = finished
			case "process.prepare", "process.terminate", "process.refresh":
				// A task operation cannot overtake an earlier pause or
				// revocation. A later pause must still interrupt this task.
				prior = priorMonitor
			case "pty.write", "pty.resize":
				for k, done := range ordered {
					select {
					case <-done:
						delete(ordered, k)
					default:
					}
				}
				prior = ordered[q.Session]
				finished = make(chan struct{})
				ordered[q.Session] = finished
			}
			go func(q request, prior, finished chan struct{}) {
				defer func() {
					if q.registered != nil {
						q.registered()
					}
					if finished != nil {
						close(finished)
					}
					if recover() != nil {
						e.reply(q.Req, nil, fail("请求未完成，已安全中止"))
					}
					<-e.commands
				}()
				if prior != nil {
					select {
					case <-prior:
					case <-e.ctx.Done():
						return
					}
				}
				result, err := e.dispatch(q)
				if q.Op == "monitor.set" && err == closed && e.reportMissingMonitors(q) {
					return
				}
				e.reply(q.Req, result, err)
				e.afterFileCommand(q.Op, len(q.Data), result)
			}(q, prior, finished)
			if ready != nil {
				<-ready
			}
		default:
			e.reply(q.Req, nil, fail("请求较多，请稍后重试"))
		}
	}
}

func main() {
	if len(os.Args) != 1 {
		return
	}
	// Limit this helper only. A shell started here must retain the user's
	// environment instead of passing our worker setting to unrelated tools.
	runtime.GOMAXPROCS(4)
	e := desktopEngine()
	defer e.shutdown()
	e.serve()
	// A normal parent shutdown first cancels pending transfers so their own
	// temporary files can be removed before the SSH transport is released.
	e.drain("", 1800*time.Millisecond)
}
func cleanLabel(s string) bool {
	plain := strings.Join(strings.Fields(s), "")
	return plain != "" && plain != "本机" && utf8.RuneCountInString(s) <= 40 &&
		strings.IndexFunc(plain, func(c rune) bool { return !unicode.IsMark(c) }) >= 0 &&
		strings.IndexFunc(s, func(c rune) bool {
			return c == 0x2800 || unicode.In(c, unicode.C, unicode.Zl, unicode.Zp, unicode.Other_Default_Ignorable_Code_Point, unicode.Variation_Selector)
		}) < 0
}
