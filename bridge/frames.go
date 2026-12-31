package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"runtime/debug"
	"strconv"
	"time"
)

const (
	frameChunk = 64 << 10
	maxRequest = 20 << 20
)

// A one-off save must not enlarge the stdin buffer for the lifetime of the
// process. Ordinary lines borrow the fixed reader buffer directly. The caller
// clears the returned bytes before requesting another frame.
type frameReader struct{ in *bufio.Reader }

func newFrameReader(r io.Reader) frameReader {
	return frameReader{bufio.NewReaderSize(r, frameChunk)}
}

func (r frameReader) next() ([]byte, bool) {
	var line []byte
	for {
		block, err := r.in.ReadSlice('\n')
		n := len(line) + len(block)
		// Match Scanner's former limit, including the delimiter. An EOF
		// without a last newline is valid only below that limit.
		overLimit := n > maxRequest || n == maxRequest && err != nil
		if overLimit || err != nil && err != bufio.ErrBufferFull && err != io.EOF {
			clear(block)
			clear(line)
			return nil, false
		}
		if line == nil && err != bufio.ErrBufferFull {
			return block, len(block) != 0
		}
		if cap(line) < n {
			grown := make([]byte, len(line), min(maxRequest, max(n, 2*cap(line))))
			copy(grown, line)
			clear(line)
			line = grown
		}
		line = append(line, block...)
		clear(block)
		if err != bufio.ErrBufferFull {
			return line, true
		}
	}
}

// One lock spans the whole JSON line, including the last byte of a large
// preview. A short or failed pipe write poisons the stream for all producers.
func (e *engine) emit(v any) {
	e.out.Lock()
	defer e.out.Unlock()
	if e.ctx.Err() != nil {
		return
	}
	var err error
	if preview, ok := v.(previewReply); ok {
		err = preview.write(e.ctx, os.Stdout)
	} else {
		err = json.NewEncoder(os.Stdout).Encode(v)
	}
	if err != nil {
		e.cancel()
	}
}

type previewReply struct {
	req  int
	file fileData
}

// json.Encoder buffers complete values before writing. Streaming the single
// large field avoids building (and pooling) a 16 MiB base64 JSON buffer for
// a 12 MiB preview. All untrusted metadata still uses normal JSON escaping.
func (reply previewReply) write(ctx context.Context, dst io.Writer) error {
	fields, err := json.Marshal(reply.file.filePreview)
	if err != nil {
		return err
	}
	w := bufio.NewWriterSize(dst, frameChunk)
	if _, err = w.WriteString(`{"type":"reply","req":` + strconv.Itoa(reply.req) + `,"value":`); err != nil {
		return err
	}
	// Append the data field to the metadata object before closing it.
	if _, err = w.Write(fields[:len(fields)-1]); err != nil {
		return err
	}
	if _, err = w.WriteString(`,"data":"`); err != nil {
		return err
	}
	enc := base64.NewEncoder(base64.StdEncoding, w)
	raw := reply.file.Data
	for len(raw) != 0 {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		n := min(frameChunk, len(raw))
		if _, err = enc.Write(raw[:n]); err != nil {
			return err
		}
		raw = raw[n:]
	}
	if err = enc.Close(); err != nil {
		return err
	}
	if _, err = w.WriteString("\"}}\n"); err != nil {
		return err
	}
	return w.Flush()
}

// A large preview or save can leave several large buffers on an otherwise
// idle bridge. Coalesce bursts, then give those pages back to Windows once.
// Never create a recurring timer or perform a forced GC during PTY traffic.
const releaseDelay = 3 * time.Second

func (e *engine) afterFileCommand(op string, encodedBytes int, result any) {
	switch op {
	case "read":
		file, ok := result.(fileData)
		if !ok || len(file.Data) < 1<<20 {
			return
		}
	case "save":
		if encodedBytes < base64.StdEncoding.EncodedLen(1<<20) {
			return
		}
	default:
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.ctx.Err() != nil || e.exiting.Load() {
		return
	}
	e.releaseAt = time.Now().Add(releaseDelay)
	if e.releaseTimer == nil {
		// Capture only the engine, never a request, payload or reply.
		e.releaseTimer = time.AfterFunc(releaseDelay, e.releaseLargeBuffers)
	}
}

func (e *engine) releaseLargeBuffers() {
	e.mu.Lock()
	if e.releaseTimer == nil {
		e.mu.Unlock()
		return
	}
	if wait := time.Until(e.releaseAt); wait > 0 {
		e.releaseTimer.Reset(wait)
		e.mu.Unlock()
		return
	}
	e.releaseTimer = nil
	idle := e.idleForReleaseLocked()
	e.mu.Unlock()
	if idle {
		debug.FreeOSMemory()
	}
}

func (e *engine) idleForReleaseLocked() bool {
	if e.ctx.Err() != nil || e.exiting.Load() || len(e.commands) != 0 || len(e.jobs) != 0 ||
		len(e.shells) != 0 || len(e.pending) != 0 {
		return false
	}
	for _, p := range e.peers {
		if len(p.querying) != 0 || len(p.opening) != 0 || len(p.browse) != 0 {
			return false
		}
	}
	return true
}
