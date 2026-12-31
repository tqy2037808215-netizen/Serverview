package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

type shell struct {
	mu         sync.Mutex
	owner      *peer
	local      *localTerminal
	session    *ssh.Session
	input      io.WriteCloser
	failed     bool
	remoteDone chan struct{}
	stopRemote func()
}
type terminalOutput struct {
	engine        *engine
	host, session string
}

type outputFrame struct {
	Type    string `json:"type"`
	Host    string `json:"host"`
	Session string `json:"session"`
	Data    []byte `json:"data"`
}

func (out terminalOutput) Write(data []byte) (int, error) {
	if out.engine.ctx.Err() != nil {
		return 0, io.ErrClosedPipe
	}
	if len(data) > 0 {
		// Encoding is synchronous. The SSH pump can immediately reuse its
		// byte slice when Write returns, with no extra base64 string copy.
		out.engine.emit(outputFrame{"output", out.host, out.session, data})
	}
	return len(data), nil
}
func validDimension(cols, rows int) bool { return cols > 0 && cols <= 1500 && rows > 0 && rows <= 800 }

// An open packet cannot carry input, a command, working directory or arguments.
// Inspect field presence, including an empty or null shell on a remote request.
func validPTYOpenFields(raw []byte, host string) bool {
	var fields map[string]json.RawMessage
	if len(raw) > 1024 || json.Unmarshal(raw, &fields) != nil {
		return false
	}
	for key := range fields {
		switch key {
		case "op", "req", "host", "session", "rows", "cols", "shell":
		default:
			return false
		}
	}
	_, hasShell := fields["shell"]
	return (host == localHost) == hasShell
}

func (e *engine) openPTY(q request) error {
	if q.Host == "" || !tokenID.MatchString(q.Session) || !validDimension(q.Cols, q.Rows) ||
		q.Path != "" || q.Data != "" || q.To != "" || q.Name != "" {
		return invalid
	}
	var p *peer
	var err error
	if q.Host == localHost {
		if (q.Shell != "powershell" && q.Shell != "cmd") || len(q.Session) < 16 {
			return invalid
		}
	} else {
		if q.Shell != "" {
			return invalid
		}
		p, err = e.get(q.Host)
		if err != nil {
			return err
		}
	}
	e.mu.Lock()
	if e.exiting.Load() || e.ctx.Err() != nil {
		e.mu.Unlock()
		return closed
	}
	var used map[string]bool
	if p != nil {
		used = p.usedPTY
	} else {
		if e.localSessions == nil {
			e.localSessions = make(map[string]bool)
		}
		used = e.localSessions
	}
	if e.shells[q.Session] != nil || len(e.shells) >= 16 || used[q.Session] || len(used) >= 8192 {
		e.mu.Unlock()
		return fail("终端数量已达上限或会话标识重复")
	}
	s := &shell{owner: p}
	if p == nil {
		s.local = newLocalTerminal()
	}
	used[q.Session] = true
	s.mu.Lock()
	e.shells[q.Session] = s
	e.mu.Unlock()
	q.registered()
	defer s.mu.Unlock()
	failed := true
	defer func() {
		if failed {
			s.failed = true
			e.mu.Lock()
			delete(e.shells, q.Session)
			e.mu.Unlock()
			if s.session != nil {
				s.session.Close()
			}
			if s.local != nil {
				close(s.local.done)
			}
		}
	}()
	if s.local != nil {
		if err := s.local.start(q.Shell, q.Cols, q.Rows); err != nil {
			return err
		}
		failed = false
		go e.watchLocalPTY(s, q.Session)
		return nil
	}
	opening := time.Now()
	ctx, cancel := context.WithTimeout(p.ctx, 30*time.Second)
	defer cancel()
	s.session, err = p.newSession(ctx)
	if err != nil {
		if err == context.DeadlineExceeded {
			return fail("终端通道打开超时，未发送输入")
		}
		return closed
	}
	if time.Since(opening) > 30*time.Second || p.closing.Load() {
		return closed
	}
	timeout := time.AfterFunc(time.Until(opening.Add(35*time.Second)), func() { s.session.Close() })
	defer timeout.Stop()
	s.input, err = s.session.StdinPipe()
	if err != nil {
		return fail("无法建立输入流")
	}
	dest := terminalOutput{e, p.id, q.Session}
	s.session.Stdout = dest
	s.session.Stderr = dest
	modes := ssh.TerminalModes{ssh.ECHO: 1, ssh.TTY_OP_ISPEED: 38400, ssh.TTY_OP_OSPEED: 38400}
	if s.session.RequestPty("xterm-256color", q.Rows, q.Cols, modes) != nil {
		return fail("服务器未允许分配 PTY")
	}
	if p.closing.Load() || p.ctx.Err() != nil {
		return closed
	}
	if s.session.Shell() != nil {
		return fail("终端启动失败")
	}
	// Session.Close only sends SSH_MSG_CHANNEL_CLOSE. Wait also observes
	// channel shutdown and drains stdout/stderr. Share that one confirmation
	// with retries instead of treating an earlier close request as success.
	s.remoteDone = make(chan struct{})
	s.stopRemote = sync.OnceFunc(func() { go s.session.Close() })
	failed = false
	go func() {
		err := s.session.Wait()
		e.mu.Lock()
		if e.shells[q.Session] == s {
			delete(e.shells, q.Session)
		}
		e.mu.Unlock()
		close(s.remoteDone)
		message := ""
		if err != nil {
			message = "会话已结束。重连不会重发此前的输入。"
		}
		e.emit(obj{"type": "closed", "host": p.id, "session": q.Session, "error": message})
	}()
	return nil
}
func (e *engine) controlPTY(q request) error {
	if q.Host == "" || q.Shell != "" || !tokenID.MatchString(q.Session) {
		return invalid
	}
	e.mu.Lock()
	s := e.shells[q.Session]
	e.mu.Unlock()
	if s != nil && s.local != nil {
		return e.controlLocalPTY(s, q)
	}
	// The peer and the UI can observe EOF in either order. Releasing an
	// already-ended session is idempotent, but never acts on a replacement.
	if q.Op == "pty.close" && s == nil {
		return nil
	}
	if s == nil || s != q.boundShell || s.owner.id != q.Host ||
		q.Op != "pty.close" && (s.owner.ctx.Err() != nil || s.owner.closing.Load()) {
		return closed
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return e.applyPTY(s, q)
}

// The connection or channel may have ended while this operation waited on
// a preceding write or resize. Revalidate after acquiring the session lock.
func (e *engine) applyPTY(s *shell, q request) error {
	e.mu.Lock()
	current := e.shells[q.Session] == s && e.peers[q.Host] == s.owner
	e.mu.Unlock()
	if q.Op == "pty.close" && s.remoteDone != nil {
		return s.closeRemotePTY(2 * time.Second)
	}
	if !current || s.owner.closing.Load() || s.owner.ctx.Err() != nil || s.session == nil || s.failed {
		if q.Op == "pty.close" {
			return nil
		}
		return closed
	}
	timeout := time.AfterFunc(35*time.Second, s.stopRemote)
	defer timeout.Stop()
	switch q.Op {
	case "pty.write":
		if err := writeTerminal(s.input, q.Data); err != nil {
			if err != inputLost {
				return err
			}
			s.failed = true
			s.stopRemote()
			return err
		}
	case "pty.resize":
		if !validDimension(q.Cols, q.Rows) {
			return invalid
		}
		if err := s.session.WindowChange(q.Rows, q.Cols); err != nil {
			return closed
		}
	}
	return nil
}

// Called under s.mu. A timed out close keeps input disabled. Subsequent
// attempts wait on the same terminal, including after a failed write.
func (s *shell) closeRemotePTY(wait time.Duration) error {
	s.failed = true
	s.stopRemote()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-s.remoteDone:
		return nil
	case <-timer.C:
		return fail("关闭请求已发出，服务器尚未确认")
	}
}

var inputLost = fail("输入未完整送达，未自动重试")

func writeTerminal(input io.Writer, data string) error {
	if len(data) > 1<<20 {
		return fail("终端输入过长，请分段粘贴")
	}
	raw, err := base64.StdEncoding.DecodeString(data)
	defer clear(raw)
	if err != nil {
		return invalid
	}
	if len(raw) == 0 {
		return nil
	}
	if n, err := input.Write(raw); err != nil || n != len(raw) {
		return inputLost
	}
	return nil
}
