package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

type identity struct {
	alias, host, user, key string
	port                   int
}

var aliasName = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$")
var login = regexp.MustCompile("^[a-zA-Z_][a-zA-Z0-9_.-]{0,62}$")
var hostname = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$")
var profileError = fail("SSH 配置不完整，或包含当前不支持的跳转、代理或动态指令")

// Keep the direct-login, saved-host and literal SSH alias paths consistent.
// A malformed numeric address must not fall through to DNS resolution.
func loginAddress(raw string) string {
	if strings.HasPrefix(raw, "[") && strings.HasSuffix(raw, "]") {
		if !strings.Contains(raw, ":") {
			return ""
		}
		raw = raw[1 : len(raw)-1]
	}
	if net.ParseIP(raw) != nil {
		return raw
	}
	if !hostname.MatchString(raw) || strings.Trim(raw, "0123456789.") == "" {
		return ""
	}
	for _, part := range strings.Split(strings.TrimSuffix(raw, "."), ".") {
		if len(part) == 0 || len(part) > 63 || part[0] == '-' || part[len(part)-1] == '-' {
			return ""
		}
	}
	return raw
}

func profilesAt(home string) map[string]identity {
	if home == "" {
		return nil
	}
	raw, err := readSSHConfig(home)
	if err != nil {
		return nil
	}
	defer clear(raw)
	return readProfiles(bytes.NewReader(raw), home)
}

// Support literal, self-contained host stanzas only. Never execute, source or
// interpolate shell commands while reading a local OpenSSH configuration.
func readProfiles(input io.Reader, home string) map[string]identity {
	result := map[string]identity{}
	var current identity
	valid := false
	disabled := map[string]bool{}
	literals := map[string]bool{}
	seen := map[string]bool{}
	scope := "*"
	var patterns []string
	store := func() {
		key := strings.ToLower(current.alias)
		if !valid || disabled[key] || current.host == "" || current.port <= 0 || current.port > 65535 || !login.MatchString(current.user) {
			return
		}
		if _, exists := result[key]; exists {
			delete(result, key)
			disabled[key] = true
			return
		}
		result[key] = current
	}
	lines := bufio.NewScanner(input)
	for lines.Scan() {
		text := strings.TrimSpace(strings.TrimPrefix(lines.Text(), "\ufeff"))
		if text == "" || text[0] == '#' {
			continue
		}
		split := strings.IndexAny(text, " \t=")
		if split < 0 {
			continue
		}
		name := strings.ToLower(text[:split])
		val := strings.TrimSpace(strings.TrimLeft(text[split:], " \t="))
		val = withoutSSHComment(val)
		val = strings.Trim(val, "\"")
		if name == "host" {
			store()
			alias := strings.ToLower(val)
			scope = alias
			seen = map[string]bool{}
			valid = aliasName.MatchString(val)
			if valid && literals[alias] {
				disabled[alias] = true
				delete(result, alias)
				valid = false
			}
			if valid {
				literals[alias] = true
			}
			current = identity{alias: val, port: 22}
			continue
		}
		// We cannot reproduce ordering across external files or conditional
		// blocks safely, and deliberately never run a Match command.
		if name == "include" || name == "match" {
			return nil
		}
		sensitive := false
		switch name {
		case "hostname", "port", "user", "identityfile", "proxyjump", "proxycommand", "hostkeyalias", "localcommand", "remotecommand", "userknownhostsfile", "knownhostscommand", "certificatefile", "canonicalizehostname", "identityagent", "bindaddress", "bindinterface", "revokedhostkeys", "controlpath", "controlmaster":
			sensitive = true
		}
		if sensitive && !aliasName.MatchString(scope) {
			patterns = append(patterns, strings.Fields(scope)...)
		}
		if !valid {
			continue
		}
		if sensitive && seen[name] {
			valid = false
			continue
		}
		seen[name] = true
		switch name {
		case "hostname":
			current.host = loginAddress(val)
		case "user":
			current.user = val
		case "port":
			current.port, _ = strconv.Atoi(val)
		case "identityfile":
			if current.key != "" {
				valid = false
				continue
			}
			val = strings.ReplaceAll(val, "%d", home)
			if strings.HasPrefix(val, "~/") || strings.HasPrefix(val, "~\\") {
				val = filepath.Join(home, val[2:])
			}
			if !filepath.IsAbs(val) || strings.HasPrefix(val, "\\\\") || strings.HasPrefix(val, "//") {
				valid = false
				continue
			}
			current.key = filepath.Clean(val)
		default:
			if sensitive {
				valid = false
			}
		}
	}
	if lines.Err() != nil {
		return nil
	}
	store()
	for key := range result {
		for _, pattern := range patterns {
			if strings.HasPrefix(pattern, "!") {
				continue
			}
			if match, err := path.Match(pattern, key); match || err != nil {
				delete(result, key)
				break
			}
		}
	}
	return result
}

func signerAt(filename, pass string) (ssh.Signer, error) {
	if !filepath.IsAbs(filename) || strings.HasPrefix(filename, "\\\\") || strings.HasPrefix(filename, "//") {
		return nil, fail("请在本机选择私钥，或在 SSH 配置中指定 IdentityFile")
	}
	f, err := os.Open(filename)
	if err != nil {
		return nil, fail("本机私钥文件不可读取")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 256*1024 {
		return nil, fail("请选择有效的 SSH 私钥文件")
	}
	source, err := io.ReadAll(io.LimitReader(f, 256*1024+1))
	if err != nil {
		return nil, fail("私钥读取失败")
	}
	defer clear(source)
	signer, err := ssh.ParsePrivateKey(source)
	var need *ssh.PassphraseMissingError
	if errors.As(err, &need) {
		if pass == "" {
			return nil, fail("该私钥已加密，请输入密钥口令")
		}
		passphrase := []byte(pass)
		defer clear(passphrase)
		signer, err = ssh.ParsePrivateKeyWithPassphrase(source, passphrase)
	}
	if err != nil {
		return nil, fail("私钥格式或密钥口令无效")
	}
	return signer, nil
}

type peer struct {
	claims                                  *directoryClaims
	loginToken                              string
	changes                                 sync.Mutex
	monitor                                 atomic.Pointer[monitorRun]
	monitorID                               atomic.Int64
	querying                                chan struct{}
	id, name, user, addr, home, fingerprint string
	port                                    int
	filesReady                              atomic.Bool
	details                                 atomic.Bool
	detailsMu                               sync.Mutex
	controlMu                               sync.Mutex
	detailsGeneration                       uint64
	latest                                  metadata
	device                                  obj // immutable after first sample, protected by querying
	ctx                                     context.Context
	cancel                                  context.CancelFunc
	conn                                    *ssh.Client
	data                                    *fileChannel
	browse                                  chan struct{}
	opening                                 chan struct{}
	dropTransport                           func()
	usedPTY                                 map[string]bool
	closing                                 atomic.Bool
}

func (p *peer) stop() { p.cancel(); p.conn.Close() }
func (p *peer) describe() obj {
	home := ""
	if p.filesReady.Load() {
		home = p.home
	}
	return obj{"id": p.id, "name": p.name, "user": p.user, "address": p.addr, "port": p.port, "home": home, "connected": true, "fingerprint": p.fingerprint, "details": p.details.Load()}
}

const maxPeers = 12

// The SSH transport can retain its client configuration for rekeying.
// Callbacks keep only this short-lived holder, never the complete request.
type loginCredentials struct {
	mu       sync.Mutex
	password string
	signer   ssh.Signer
}

func (c *loginCredentials) passwordForLogin() (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.password == "" {
		return "", denied
	}
	return c.password, nil
}

func (c *loginCredentials) signersForLogin() ([]ssh.Signer, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.signer == nil {
		return nil, denied
	}
	return []ssh.Signer{c.signer}, nil
}

func (c *loginCredentials) release() {
	c.mu.Lock()
	c.signer = nil
	c.password = ""
	c.mu.Unlock()
}

// A verified SSH transport has one identity for its entire lifetime. A
// different host key during rekey must neither prompt a second time nor
// silently change the identity recorded for existing files and terminals.
type sessionIdentity struct {
	mu          sync.Mutex
	verifyFirst func(string, net.Addr, ssh.PublicKey, string) error
	fingerprint string
	refused     error
}

func (v *sessionIdentity) verify(addr string, remote net.Addr, key ssh.PublicKey) error {
	fingerprint := ssh.FingerprintSHA256(key)
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.refused != nil {
		return v.refused
	}
	if v.fingerprint != "" {
		if fingerprint != v.fingerprint {
			v.refused = fail("连接中主机指纹已变化，已停止该连接")
		}
		return v.refused
	}
	if v.verifyFirst == nil {
		return denied
	}
	v.refused = v.verifyFirst(addr, remote, key, fingerprint)
	v.verifyFirst = nil
	if v.refused == nil {
		v.fingerprint = fingerprint
	}
	return v.refused
}

func (v *sessionIdentity) result() (string, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.fingerprint, v.refused
}

func (e *engine) connect(q request) (any, error) {
	if !tokenID.MatchString(q.Token) {
		return nil, invalid
	}
	e.mu.Lock()
	if e.exiting.Load() {
		e.mu.Unlock()
		return nil, closed
	}
	if e.pending[q.Token] != nil || len(e.peers)+len(e.pending) >= maxPeers {
		e.mu.Unlock()
		return nil, fail("请先关闭空闲连接")
	}
	for _, connected := range e.peers {
		if connected.loginToken == q.Token {
			e.mu.Unlock()
			return nil, invalid
		}
	}
	ctx, cancel := context.WithCancel(e.ctx)
	e.pending[q.Token] = cancel
	e.mu.Unlock()
	q.registered()
	success := false
	defer func() {
		e.mu.Lock()
		delete(e.pending, q.Token)
		e.mu.Unlock()
		if !success {
			cancel()
		}
	}()
	profile := identity{host: loginAddress(q.Address), user: q.User, port: q.Port, key: q.KeyFile}
	if q.Alias != "" {
		var ok bool
		profile, ok = profilesAt(e.sshHome)[strings.ToLower(q.Alias)]
		if !ok {
			return nil, profileError
		}
		if q.Ref != sshReference(profile) || q.Alias != profile.alias {
			return nil, staleAlias
		}
		if profile.key == "" {
			return nil, fail("此别名未指定私钥，请使用手动输入明确选择密码或密钥认证")
		}
	}
	defaultAlias := q.Alias != "" && q.Name == profile.alias && aliasName.MatchString(q.Name)
	if profile.host == "" || !login.MatchString(profile.user) || profile.port < 1 || profile.port > 65535 || (!defaultAlias && !cleanLabel(q.Name)) {
		return nil, invalid
	}
	var methods []ssh.AuthMethod
	auth := &loginCredentials{}
	defer auth.release()
	if profile.key != "" {
		signer, err := signerAt(profile.key, q.Password)
		if err != nil {
			return nil, err
		}
		auth.signer = signer
		methods = []ssh.AuthMethod{ssh.PublicKeysCallback(auth.signersForLogin)}
	} else if q.Password != "" {
		auth.password = q.Password
		methods = []ssh.AuthMethod{ssh.PasswordCallback(auth.passwordForLogin)}
	} else {
		return nil, fail("请提供密码或本机私钥")
	}
	q.Password = ""
	if e.sshHome == "" {
		return nil, fail("本机用户目录不可访问")
	}
	file := filepath.Join(e.sshHome, ".ssh", "known_hosts")
	var known ssh.HostKeyCallback
	if _, err := os.Stat(file); err == nil {
		known, err = knownhosts.New(file)
		if err != nil {
			return nil, fail("本机已知主机记录无法解析，已停止连接")
		}
	} else if !os.IsNotExist(err) {
		return nil, fail("无法读取本机已知主机记录")
	}
	target := net.JoinHostPort(profile.host, strconv.Itoa(profile.port))
	timeout := 12 * time.Second
	dialer := net.Dialer{Timeout: timeout, KeepAlive: 20 * time.Second}
	sock, err := dialer.DialContext(ctx, "tcp", target)
	if err != nil {
		return nil, fail("无法连接主机，请核对地址和端口")
	}
	cancelConn := context.AfterFunc(ctx, func() { sock.Close() })
	defer func() {
		if !success {
			cancelConn()
			sock.Close()
		}
	}()
	cfg := &ssh.ClientConfig{User: profile.user, Auth: methods, Timeout: timeout, ClientVersion: "SSH-2.0-Serverview"}
	verified := &sessionIdentity{}
	verified.verifyFirst = func(addr string, remote net.Addr, key ssh.PublicKey, fingerprint string) error {
		if q.Pin != "" && fingerprint != q.Pin {
			return fail("主机指纹与之前不一致，已停止连接")
		}
		if known != nil {
			mismatch := known(addr, remote, key)
			if mismatch == nil {
				return nil
			}
			var keys *knownhosts.KeyError
			if !errors.As(mismatch, &keys) || len(keys.Want) > 0 {
				return fail("主机指纹不匹配或已被撤销，已停止连接")
			}
		}
		if q.Pin != "" {
			return nil
		}
		ch := make(chan bool, 1)
		e.mu.Lock()
		e.trust[q.Token] = ch
		e.mu.Unlock()
		defer func() { e.mu.Lock(); delete(e.trust, q.Token); e.mu.Unlock() }()
		e.emit(obj{"type": "fingerprint", "token": q.Token, "name": q.Name, "keyType": key.Type(), "fingerprint": fingerprint, "endpoint": profile.user + "@" + target})
		select {
		case accept := <-ch:
			if accept {
				return nil
			}
		case <-ctx.Done():
		case <-time.After(60 * time.Second):
		}
		return fail("未确认主机指纹，未发送凭据")
	}
	cfg.HostKeyCallback = verified.verify
	cfg.HostKeyAlgorithms = []string{ssh.KeyAlgoED25519, ssh.KeyAlgoECDSA256, ssh.KeyAlgoECDSA384, ssh.KeyAlgoECDSA521, ssh.KeyAlgoRSASHA512, ssh.KeyAlgoRSASHA256}
	sock.SetDeadline(time.Now().Add(78 * time.Second))
	handshake, chans, reqs, err := ssh.NewClientConn(sock, target, cfg)
	if err != nil {
		if ctx.Err() != nil {
			return nil, cancelled
		}
		cancel()
		if _, refused := verified.result(); refused != nil {
			return nil, refused
		}
		if strings.Contains(err.Error(), "authenticate") {
			return nil, fail("SSH 认证未通过，未自动重试")
		}
		return nil, fail("SSH 握手失败或超时，没有自动重试")
	}
	fingerprint, refused := verified.result()
	if refused != nil || fingerprint == "" {
		handshake.Close()
		return nil, fail("未能确认主机身份，已停止连接")
	}
	sock.SetDeadline(time.Time{})
	p := &peer{claims: &e.claims, id: randomID(), loginToken: q.Token, name: q.Name, user: profile.user, addr: profile.host, port: profile.port,
		ctx: ctx, cancel: cancel, conn: ssh.NewClient(handshake, chans, reqs), fingerprint: fingerprint,
		browse: make(chan struct{}, 1), querying: make(chan struct{}, 1), opening: make(chan struct{}, 4), dropTransport: func() { sock.Close() }, usedPTY: map[string]bool{}}
	p.details.Store(q.Details)
	// Login is independent of the server's optional SFTP subsystem. Ordinary
	// sessions request it on the first visit to Files, never during a test.
	if ctx.Err() != nil {
		p.stop()
		return nil, cancelled
	}
	if q.Test {
		result := p.describe()
		result["connected"] = false
		delete(result, "id")
		p.stop()
		return result, nil
	}
	e.mu.Lock()
	if e.exiting.Load() || ctx.Err() != nil {
		e.mu.Unlock()
		p.stop()
		return nil, cancelled
	}
	e.peers[p.id] = p
	e.mu.Unlock()
	success = true
	go p.keepAlive()
	go func() {
		p.conn.Wait()
		e.mu.Lock()
		delete(e.peers, p.id)
		e.mu.Unlock()
		intentional := p.ctx.Err() != nil
		p.cancel()
		e.emit(obj{"type": "disconnected", "host": p.id, "intentional": intentional})
	}()
	return p.describe(), nil
}
