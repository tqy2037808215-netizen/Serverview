package main

import (
	"context"
	"io"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// One authenticated transport can carry terminals, metadata and transfers.
// Each transfer owns a separate subsystem. A slow subsystem is never grounds
// for disconnecting an unrelated terminal or cancelling another transfer.
type fileChannel struct {
	fs      *sftp.Client
	channel ssh.Channel
	reader  *io.PipeReader
	once    sync.Once
	ended   atomic.Bool
}

// ssh.Client.NewSession has no context parameter. Keep a bounded slot until
// the server actually replies, including when an individual caller gives up.
func (p *peer) newSession(ctx context.Context) (*ssh.Session, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case p.opening <- struct{}{}:
	}
	type result struct {
		s   *ssh.Session
		err error
	}
	ready := make(chan result)
	go func() {
		defer func() { <-p.opening }()
		if ctx.Err() != nil {
			return
		}
		s, err := p.conn.NewSession()
		select {
		case ready <- result{s, err}:
		case <-ctx.Done():
			if s != nil {
				s.Close()
			}
		}
	}()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case r := <-ready:
		if r.err != nil {
			return nil, closed
		}
		if ctx.Err() != nil {
			go r.s.Close()
			return nil, ctx.Err()
		}
		return r.s, nil
	}
}

func (link *fileChannel) abort() {
	link.ended.Store(true)
	link.once.Do(func() {
		link.reader.CloseWithError(io.ErrClosedPipe)
		go link.channel.Close()
	})
}
func (p *peer) fileChannel(ctx context.Context) (*fileChannel, error) {
	select {
	case <-ctx.Done():
		return nil, cancelled
	case p.opening <- struct{}{}:
	}
	type result struct {
		link *fileChannel
		err  error
	}
	ready := make(chan result)
	go func() {
		defer func() { <-p.opening }()
		if ctx.Err() != nil {
			return
		}
		link, err := p.newFileChannel(ctx)
		select {
		case ready <- result{link, err}:
		case <-ctx.Done():
			if link != nil {
				link.abort()
			}
		}
	}()
	select {
	case next := <-ready:
		return next.link, next.err
	case <-ctx.Done():
		return nil, cancelled
	}
}
func (p *peer) newFileChannel(ctx context.Context) (*fileChannel, error) {
	ch, incoming, err := p.conn.OpenChannel("session", nil)
	if err != nil {
		return nil, fail("服务器未能分配 SFTP 通道，请稍后重试")
	}
	go ssh.DiscardRequests(incoming)
	go io.Copy(io.Discard, ch.Stderr())
	input, output := io.Pipe()
	link := &fileChannel{reader: input, channel: ch}
	release := context.AfterFunc(ctx, link.abort)
	defer release()
	if ctx.Err() != nil {
		link.abort()
		return nil, cancelled
	}
	ok, err := ch.SendRequest("subsystem", true, ssh.Marshal(struct{ Name string }{"sftp"}))
	if err != nil || !ok {
		link.abort()
		return nil, fail("服务器未提供 SFTP 服务")
	}
	go func() {
		_, err := io.Copy(output, ch)
		link.ended.Store(true)
		output.CloseWithError(err)
	}()
	link.fs, err = sftp.NewClientPipe(input, ch, sftp.MaxPacket(32768))
	if err != nil {
		link.abort()
		return nil, fail("无法打开 SFTP 通道")
	}
	return link, nil
}

// Resolve the account's SFTP login directory once. Authentication alone
// doesn't imply an SFTP subsystem is installed.
func (p *peer) initializeFiles() (obj, error) {
	ctx, cancel := context.WithTimeout(p.ctx, 12*time.Second)
	defer cancel()
	select {
	case p.browse <- struct{}{}:
	case <-ctx.Done():
		return nil, cancelled
	}
	defer func() { <-p.browse }()
	if p.closing.Load() || ctx.Err() != nil {
		return nil, closed
	}
	if p.filesReady.Load() {
		return obj{"home": p.home, "fileRoot": "/"}, nil
	}
	link, err := p.fileChannel(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil, fail("打开 SFTP 超时，请重试")
		}
		return nil, err
	}
	release := context.AfterFunc(ctx, link.abort)
	home, err := link.fs.Getwd()
	if !release() || err != nil || ctx.Err() != nil || p.closing.Load() || !path.IsAbs(home) || path.Clean(home) != home ||
		strings.ContainsAny(home, "\x00\r\n") {
		link.abort()
		return nil, fail("无法读取此账号的 SFTP 起始目录，请重试或检查服务器设置")
	}
	p.home = home
	p.data = link
	p.filesReady.Store(true)
	return obj{"home": home, "fileRoot": "/"}, nil
}

// The metadata channel is kept warm. A timeout discards just that channel.
// The waiting period counts against the operation budget so abandoned requests
// cannot start a mutation after the client has reported a timeout.
func (p *peer) borrow(ctx context.Context) (*volume, func(), error) {
	if p.browse == nil || !p.filesReady.Load() {
		return nil, nil, denied
	}
	select {
	case <-ctx.Done():
		return nil, nil, cancelled
	case <-p.ctx.Done():
		return nil, nil, closed
	case p.browse <- struct{}{}:
	}
	if ctx.Err() != nil || p.ctx.Err() != nil || p.closing.Load() {
		<-p.browse
		return nil, nil, cancelled
	}
	if p.data != nil && p.data.ended.Load() {
		p.data.abort()
		p.data = nil
	}
	if p.data == nil {
		link, err := p.fileChannel(ctx)
		if err != nil {
			<-p.browse
			return nil, nil, err
		}
		p.data = link
	}
	if ctx.Err() != nil || p.ctx.Err() != nil || p.closing.Load() {
		<-p.browse
		return nil, nil, cancelled
	}
	link := p.data
	stop := context.AfterFunc(ctx, link.abort)
	return p.channelVolume(link.fs), func() {
		if !stop() || ctx.Err() != nil || link.ended.Load() {
			link.abort()
			p.data = nil
		}
		<-p.browse
	}, nil
}

// Only a failed transport-level liveness check closes the entire connection.
func (p *peer) keepAlive() {
	tick := time.NewTicker(20 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-p.ctx.Done():
			return
		case <-tick.C:
			timer := time.AfterFunc(12*time.Second, p.dropTransport)
			_, _, err := p.conn.SendRequest("keepalive@openssh.com", true, nil)
			timer.Stop()
			if err != nil {
				p.dropTransport()
				return
			}
		}
	}
}
