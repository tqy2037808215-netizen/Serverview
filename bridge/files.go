package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/pkg/sftp"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

const maxText = 2 << 20
const maxRaster = 12 << 20
const maxTensorHeader = 1 << 20

// This list is shared by preview and save. Small files are still read in
// full for version checks, regardless of whether they can be edited.
func binaryFile(ext string) bool {
	switch ext {
	case ".safetensors", ".gguf", ".bin", ".pt", ".pth", ".ckpt", ".onnx", ".npy", ".npz", ".parquet",
		".pkl", ".pickle", ".torch", ".db", ".sqlite", ".7z", ".tar", ".tgz", ".zip", ".gz", ".bz2", ".rar",
		".xz", ".exe", ".dll", ".dylib", ".so", ".pdf", ".mp3", ".mp4", ".mkv", ".wav", ".doc", ".docx",
		".xls", ".xlsx", ".ppt", ".pptx", ".ttf", ".otf", ".woff", ".woff2", ".png", ".gif", ".jpg", ".jpeg", ".webp":
		return true
	}
	return false
}

type volume struct {
	id, home string // selected local directory or original SFTP login directory
	owner    *peer
	exiting  *atomic.Bool
	scope    string
	claims   *directoryClaims
	root     *os.Root
	client   *sftp.Client
}
type fileStream interface {
	io.Reader
	stageWriter
	io.Closer
	Stat() (os.FileInfo, error)
	Chmod(os.FileMode) error
}
type stageWriter interface {
	io.Writer
	Sync() error
}
type fileItem struct {
	Name     string `json:"name"`
	Kind     string `json:"kind"`
	Bytes    int64  `json:"bytes"`
	Mtime    int64  `json:"mtime"`
	Revision string `json:"revision"`
}
type fileData struct {
	filePreview
	// Keep bytes in their original form until the reply is written. Revision
	// checks, saves and transfer guards never need a base64 representation.
	Data []byte `json:"data"`
}
type filePreview struct {
	fileItem
	Path    string `json:"path"`
	Partial bool   `json:"partial"`
}

var temporaryName = regexp.MustCompile(`^\.serverview-[a-zA-Z0-9_-]{24}\.part$`)
var reserved = regexp.MustCompile(`(?i)^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *([.]|$)`)

func (e *engine) selectRoot(root string) (any, error) {
	if e.exiting.Load() {
		return nil, closed
	}
	if !filepath.IsAbs(root) || filepath.VolumeName(root) == "" || strings.HasPrefix(filepath.VolumeName(root), "\\\\") {
		return nil, fail("请选择本机磁盘上的文件夹")
	}
	next, err := os.OpenRoot(root)
	if err != nil {
		return nil, fail("没有权限打开此目录")
	}
	e.mutations.Lock()
	defer e.mutations.Unlock()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.exiting.Load() {
		next.Close()
		return nil, closed
	}
	if e.local != nil && filepath.Clean(root) == filepath.Clean(e.local.home) {
		original, err1 := e.local.root.Stat(".")
		selected, err2 := next.Stat(".")
		if err1 == nil && err2 == nil && os.SameFile(original, selected) {
			next.Close()
			return e.local.home, nil
		}
	}
	if len(e.jobs) > 0 {
		next.Close()
		return nil, fail("请先完成或取消传输，再切换本机目录")
	}
	if e.local != nil {
		e.local.root.Close()
	}
	e.local = &volume{id: randomID(), home: root, root: next, scope: "local", claims: &e.claims, exiting: &e.exiting}
	return root, nil
}
func (p *peer) channelVolume(client *sftp.Client) *volume {
	return &volume{id: p.id, home: p.home, client: client, claims: p.claims, scope: "ssh|" + p.fingerprint, owner: p}
}
func (v *volume) stopping() bool {
	return v.exiting != nil && v.exiting.Load() || v.owner != nil && (v.owner.closing.Load() || v.owner.ctx.Err() != nil)
}
func (e *engine) localVolume(bound *volume) (*volume, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if bound == nil || e.local != bound {
		return nil, changed
	}
	return bound, nil
}
func validPart(name string, local bool) bool {
	if strings.TrimSpace(name) == "" || name == ".." || name == "." || strings.ContainsAny(name, "/\\") || !utf8.ValidString(name) || len(name) > 4*255 {
		return false
	}
	// UTF-16 never has more code units than UTF-8 has bytes. Most names
	// need neither a conversion nor an allocation to check the limit.
	if len(name) > 255 && (!local || utf16Length(name) > 255) {
		return false
	}
	for _, r := range name {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) {
			return false
		}
	}
	if local && (strings.ContainsAny(name, ":?*\"<>|") || strings.HasSuffix(name, ".") || strings.HasSuffix(name, " ") || reserved.MatchString(name)) {
		return false
	}
	return !temporaryName.MatchString(name)
}
func utf16Length(s string) int {
	units := 0
	for _, r := range s {
		units += utf16.RuneLen(r)
	}
	return units
}
func (v *volume) native(key string) string {
	if v.root != nil {
		if key == "/" {
			return "."
		}
		return filepath.FromSlash(strings.TrimPrefix(key, "/"))
	}
	return path.Clean(key)
}
func (v *volume) stat(key string) (os.FileInfo, error) {
	if v.root != nil {
		return v.root.Lstat(v.native(key))
	}
	return v.client.Lstat(v.native(key))
}
func (v *volume) validate(key string, allowRoot bool) error {
	if len(key) > 4*32766 || !strings.HasPrefix(key, "/") || path.Clean(key) != key ||
		v.root == nil && len(key) > 4095 ||
		v.root != nil && len(v.home)+len(key) > 32766 && utf16Length(v.home)+utf16Length(key) > 32766 {
		return invalid
	}
	if key == "/" {
		if allowRoot {
			return nil
		}
		return invalid
	}
	components := strings.Split(key[1:], "/")
	current := ""
	for i, name := range components {
		if !validPart(name, v.root != nil) {
			return fail("此名称或路径不受支持")
		}
		current += "/" + name
		if i == len(components)-1 {
			break
		}
		fi, err := v.stat(current)
		if err != nil || !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
			return fail("父目录已变化或包含链接，请重新打开目录")
		}
	}
	return nil
}
func (v *volume) item(key string, fi fs.FileInfo) fileItem {
	kind := "file"
	if fi.Mode()&os.ModeSymlink != 0 {
		kind = "link"
	} else if fi.IsDir() {
		kind = "dir"
	} else if !fi.Mode().IsRegular() {
		kind = "link"
	}
	// Directory enumeration already includes Windows creation times. Mix
	// them in without opening each of up to 20,000 entries for a file ID.
	var storage [256]byte
	input := append(storage[:0], v.id...)
	input = append(input, ':')
	input = append(input, key...)
	input = strconv.AppendUint(append(input, ':'), uint64(fi.Mode()), 10)
	input = strconv.AppendInt(append(input, ':'), fi.Size(), 10)
	input = strconv.AppendInt(append(input, ':'), fi.ModTime().UnixNano(), 10)
	if v.root != nil {
		input = appendCreationTime(input, fi)
	}
	hash := sha256.Sum256(input)
	return fileItem{Name: fi.Name(), Kind: kind, Bytes: fi.Size(), Mtime: fi.ModTime().UnixMilli(), Revision: hex.EncodeToString(hash[:16])}
}
func mapIO(err error) error {
	if err == nil {
		return nil
	}
	if err == cancelled || err == changed || err == invalid {
		return err
	}
	if reason := localFileError(err); reason != nil {
		return reason
	}
	if os.IsNotExist(err) || errors.Is(err, fs.ErrNotExist) {
		return fail("项目不存在或已移动，请刷新")
	}
	if os.IsExist(err) || errors.Is(err, fs.ErrExist) {
		return fail("目标已存在，请检查路径")
	}
	if errors.Is(err, os.ErrPermission) || os.IsPermission(err) {
		return fail("没有操作此项目的权限")
	}
	if errors.Is(err, io.EOF) || errors.Is(err, os.ErrClosed) {
		return closed
	}
	return fail("文件操作未完成，请检查连接、权限和可用空间")
}
func (v *volume) list(key string) (any, error) {
	if err := v.validate(key, true); err != nil {
		return nil, err
	}
	fi, err := v.stat(key)
	if err != nil {
		return nil, mapIO(err)
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return nil, fail("只能打开普通目录")
	}
	out := []fileItem{}
	skipped := 0
	add := func(fi fs.FileInfo) error {
		if !validPart(fi.Name(), v.root != nil) {
			if !temporaryName.MatchString(fi.Name()) {
				skipped++
			}
			return nil
		}
		if len(out) >= 20000 {
			return fail("此目录超过 20,000 项，请直接输入更具体的子目录路径")
		}
		out = append(out, v.item(path.Join(key, fi.Name()), fi))
		return nil
	}
	if v.root != nil {
		dir, err := v.root.Open(v.native(key))
		if err != nil {
			return nil, mapIO(err)
		}
		defer dir.Close()
		for {
			entries, err := dir.Readdir(512)
			for _, f := range entries {
				if err := add(f); err != nil {
					return nil, err
				}
			}
			if err == io.EOF {
				break
			}
			if err != nil {
				return nil, mapIO(err)
			}
		}
	} else {
		entries, err := v.client.ReadDir(v.native(key))
		if err != nil {
			return nil, mapIO(err)
		}
		for _, f := range entries {
			if err := add(f); err != nil {
				return nil, err
			}
		}
	}
	directory := obj{"path": key, "entries": out, "skipped": skipped}
	if v.root != nil {
		directory["rootId"] = v.id
	}
	return directory, nil
}
func (v *volume) open(key string, create bool) (fileStream, error) {
	if v.root != nil {
		if create {
			return v.pinRenameEntry(key, renameStage)
		}
		return v.root.Open(v.native(key))
	}
	flags := os.O_RDONLY
	if create {
		flags = os.O_WRONLY | os.O_CREATE | os.O_EXCL
	}
	return v.client.OpenFile(v.native(key), flags)
}

// The preview and its revision must cover exactly the same bytes, including
// the eight-byte length read while validating a tensor header.
func previewExtent(reader io.Reader, key string, size int64) (io.Reader, int64, error) {
	if size < 0 {
		return nil, 0, changed
	}
	n := size
	if size > maxText {
		ext := strings.ToLower(path.Ext(key))
		switch ext {
		case ".jpg", ".jpeg", ".png", ".gif", ".webp":
			if size > maxRaster {
				n = 0
			}
		case ".safetensors":
			var prefix [8]byte
			if _, err := io.ReadFull(reader, prefix[:]); err != nil {
				return nil, 0, changed
			}
			length := binary.LittleEndian.Uint64(prefix[:])
			if length < 2 || length > maxTensorHeader || length > uint64(size-8) {
				return bytes.NewReader(prefix[:]), 8, nil
			}
			n = int64(length) + 8
			reader = io.MultiReader(bytes.NewReader(prefix[:]), reader)
		default:
			n = 96 * 1024
			if binaryFile(ext) {
				n = 0
			}
		}
	}
	return reader, n, nil
}

func previewBytes(reader io.Reader, key string, size int64) ([]byte, error) {
	reader, n, err := previewExtent(reader, key, size)
	if err != nil {
		return nil, err
	}
	data := make([]byte, int(n))
	if _, err := io.ReadFull(reader, data); err != nil {
		if err == io.ErrUnexpectedEOF || err == io.EOF {
			return nil, changed
		}
		return nil, mapIO(err)
	}
	return data, nil
}

func (v *volume) read(key, expected string) (fileData, error) {
	return v.inspect(key, expected, true)
}
func (v *volume) version(key, expected string) (fileItem, error) {
	out, err := v.inspect(key, expected, false)
	return out.fileItem, err
}
func (v *volume) inspect(key, expected string, includeBody bool) (fileData, error) {
	var out fileData
	if err := v.validate(key, false); err != nil {
		return out, err
	}
	info, err := v.stat(key)
	if err != nil {
		return out, mapIO(err)
	}
	out.fileItem = v.item(key, info)
	directoryProof := v.root != nil && !includeBody && out.Kind == "dir"
	if out.Kind != "file" && !directoryProof {
		return out, fail("链接或特殊文件不能打开")
	}
	before := out.Revision
	base, proof, checkDigest := strings.Cut(expected, "~")
	if expected != "" && base != before {
		return out, changed
	}
	// Neither a directory nor the zero-byte preview of a large checkpoint
	// can identify an entry by content. Pin the Windows ID and ChangeTime
	// on demand, without reading the file or traversing directory children.
	if directoryProof || v.root != nil && info.Size() > maxText && (!includeBody && !checkDigest || strings.HasPrefix(proof, localProofPrefix)) {
		identity, err := v.localFileProof(key, info)
		if err != nil {
			return out, err
		}
		if checkDigest && proof != identity {
			return out, changed
		}
		if !includeBody {
			out.Revision += "~" + identity
			return out, nil
		}
		checkDigest = false
	}
	f, err := v.open(key, false)
	if err != nil {
		return out, mapIO(err)
	}
	defer f.Close()
	if v.root != nil {
		opened, err := f.Stat()
		if err != nil || !os.SameFile(info, opened) || !opened.Mode().IsRegular() {
			return out, changed
		}
	}
	var data []byte
	var digest [sha256.Size]byte
	// A local version check needs only a bounded hash buffer. For SFTP keep
	// large Read calls, which the client pipelines across many packets.
	if !includeBody && v.root != nil && info.Size() >= frameChunk {
		reader, n, err := previewExtent(f, key, info.Size())
		if err != nil {
			return out, err
		}
		h := sha256.New()
		if _, err = io.CopyN(h, reader, n); err != nil {
			if err == io.ErrUnexpectedEOF || err == io.EOF {
				return out, changed
			}
			return out, mapIO(err)
		}
		h.Sum(digest[:0])
	} else {
		data, err = previewBytes(f, key, info.Size())
		if err != nil {
			return out, err
		}
		digest = sha256.Sum256(data)
	}
	after, err := v.stat(key)
	if err != nil || v.item(key, after).Revision != before || v.root != nil && !os.SameFile(info, after) {
		return out, changed
	}
	out.Revision += "~" + hex.EncodeToString(digest[:])
	if checkDigest && expected != out.Revision {
		return fileData{}, changed
	}
	if includeBody {
		out.Data = data
		out.Partial = int64(len(data)) < info.Size()
		out.Path = key
	}
	return out, nil
}
func (v *volume) verify(key, revision string) (os.FileInfo, error) {
	if err := v.validate(key, false); err != nil {
		return nil, err
	}
	info, err := v.stat(key)
	if revision == "" {
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, mapIO(err)
		}
		return nil, changed
	}
	if err != nil {
		return nil, changed
	}
	entry := v.item(key, info)
	if entry.Kind == "link" {
		return nil, fail("链接及特殊设备不可操作")
	}
	base, _, checkDigest := strings.Cut(revision, "~")
	if entry.Revision != base {
		return nil, changed
	}
	if checkDigest {
		if _, err := v.version(key, revision); err != nil {
			return nil, err
		}
	}
	return info, nil
}

// Local deletion uses an identity-checked handle, never a path.
func (v *volume) removeRemote(key string, dir bool) error {
	if dir {
		return v.client.RemoveDirectory(v.native(key))
	}
	return v.client.Remove(v.native(key))
}
func (v *volume) rename(from, to string, replace bool, original os.FileInfo) error {
	if v.stopping() {
		return cancelled
	}
	if v.root != nil {
		return v.renameLocal(from, to, replace, original)
	}
	if replace {
		return v.client.PosixRename(v.native(from), v.native(to))
	}
	return v.client.Rename(v.native(from), v.native(to))
}
func (v *volume) mkdir(key string) error {
	release, err := v.claim(key)
	if err != nil {
		return err
	}
	defer release()
	if _, err := v.verify(key, ""); err != nil {
		return err
	}
	if v.stopping() {
		return cancelled
	}
	if v.root != nil {
		return mapIO(v.root.Mkdir(v.native(key), 0700))
	}
	return mapIO(v.client.Mkdir(v.native(key)))
}

// A writable directory alone must not allow replacing a file which the
// current account cannot open for writing. Never create or truncate here.
func (v *volume) checkWritable(key string, original os.FileInfo) error {
	if original.Mode().Perm()&0222 == 0 {
		return fail("目标文件为只读，未覆盖")
	}
	var f fileStream
	var err error
	if v.root != nil {
		f, err = v.root.OpenFile(v.native(key), os.O_WRONLY, 0)
	} else {
		f, err = v.client.OpenFile(v.native(key), os.O_WRONLY)
	}
	if err != nil {
		return fail("目标文件不可写或被占用，未覆盖")
	}
	stat, err := f.Stat()
	closeErr := f.Close()
	if err != nil || closeErr != nil || !stat.Mode().IsRegular() || v.item(key, stat).Revision != v.item(key, original).Revision ||
		v.root != nil && !os.SameFile(original, stat) {
		return changed
	}
	return nil
}

// List metadata alone never authorizes a local mutation. On remote SFTP
// directories and large files have only a metadata revision.
func (v *volume) approvedItem(info os.FileInfo, revision string) bool {
	_, proof, detailed := strings.Cut(revision, "~")
	if !info.IsDir() && info.Size() <= maxText {
		return detailed
	}
	return v.root == nil || strings.HasPrefix(proof, localProofPrefix)
}

// Writes stream to an exclusively-created sibling. Publish only after all
// bytes, source and destination revisions have been checked again.
func (v *volume) stage(ctx context.Context, key, revision string, src io.Reader, size int64, progress func(int64), guard func() error) (result error) {
	if ctx.Err() != nil || v.stopping() {
		return cancelled
	}
	release, err := v.claim(key)
	if err != nil {
		return err
	}
	defer release()
	existing, err := v.verify(key, revision)
	if err != nil {
		return err
	}
	if existing != nil && !existing.Mode().IsRegular() {
		return fail("不能覆盖目录或特殊文件")
	}
	if existing != nil && !v.approvedItem(existing, revision) {
		return changed
	}
	if existing != nil {
		if err := v.checkWritable(key, existing); err != nil {
			return err
		}
	}
	if ctx.Err() != nil || v.stopping() {
		return cancelled
	}
	temp := path.Join(path.Dir(key), ".serverview-"+randomID()+".part")
	f, err := v.open(temp, true)
	if err != nil {
		return mapIO(err)
	}
	published, closedFile := false, false
	local, _ := f.(*os.File)
	defer func() {
		if local != nil && !published && unlinkLocalHandle(local) != nil {
			result = fail("未提交目标，无法清理本机临时文件，请检查权限")
		}
		if !closedFile {
			f.Close()
		}
		if local == nil && !published {
			v.removeRemote(temp, false)
		}
	}()
	mode := os.FileMode(0600)
	if existing != nil {
		mode = existing.Mode().Perm()
	}
	if v.client != nil {
		if err = f.Chmod(0600); err != nil {
			return mapIO(err)
		}
	}
	if err := v.streamStage(ctx, f, src, size, progress); err != nil {
		return err
	}
	var fi os.FileInfo
	if local != nil {
		fi, err = local.Stat()
	} else {
		err = f.Close()
		closedFile = true
		if err != nil {
			return mapIO(err)
		}
		fi, err = v.stat(temp)
	}
	if err != nil || !fi.Mode().IsRegular() || fi.Size() != size {
		return fail("临时文件大小校验失败")
	}
	if ctx.Err() != nil || v.stopping() {
		return cancelled
	}
	if guard != nil {
		if err = guard(); err != nil {
			return err
		}
	}
	verified, err := v.verify(key, revision)
	if err != nil {
		return err
	}
	if local != nil && existing != nil && !os.SameFile(existing, verified) {
		return changed
	}
	if v.client != nil && mode != 0600 {
		if err = v.client.Chmod(v.native(temp), mode); err != nil {
			return mapIO(err)
		}
	}
	if ctx.Err() != nil || v.stopping() {
		return cancelled
	}
	if local != nil {
		err = v.publishLocal(local, key, existing != nil)
	} else {
		err = v.rename(temp, key, existing != nil, fi)
	}
	if err != nil {
		return mapIO(err)
	}
	published = true
	return nil
}

// Complete every write and the durability check before the caller can
// publish the temporary file. No paths or handle ownership cross this API.
func (v *volume) streamStage(ctx context.Context, f stageWriter, src io.Reader, size int64, progress func(int64)) error {
	buf := make([]byte, 64*1024)
	var written int64
	for written < size {
		if ctx.Err() != nil || v.stopping() {
			return cancelled
		}
		n, readErr := src.Read(buf[:min(int64(len(buf)), size-written)])
		if n > 0 {
			if ctx.Err() != nil || v.stopping() {
				return cancelled
			}
			sent, werr := f.Write(buf[:n])
			if werr != nil || sent != n {
				if reason := localFileError(werr); reason != nil {
					return reason
				}
				return fail("写入中断，未提交目标")
			}
			written += int64(sent)
			if progress != nil {
				progress(written)
			}
		}
		if readErr != nil && readErr != io.EOF {
			return mapIO(readErr)
		}
		if n == 0 || readErr == io.EOF {
			break
		}
	}
	if written != size {
		return fail("读取字节数不符，未提交目标")
	}
	if ctx.Err() != nil || v.stopping() {
		return cancelled
	}
	durable := v.root != nil
	if v.client != nil {
		_, durable = v.client.HasExtension("fsync@openssh.com")
	}
	if durable {
		return mapIO(f.Sync())
	}
	return nil
}

func (v *volume) save(ctx context.Context, key, revision string, data []byte) (fileItem, error) {
	if len(data) > maxText {
		return fileItem{}, fail("文本编辑最大 2 MiB")
	}
	if !strings.Contains(revision, "~") {
		return fileItem{}, fail("请先重新打开文件再保存")
	}
	if !editable(key, data) {
		return fileItem{}, fail("仅可保存支持编码的完整文本文件")
	}
	current, err := v.read(key, revision)
	if err != nil {
		return fileItem{}, err
	}
	if current.Partial || current.Bytes > maxText || !editable(key, current.Data) {
		return fileItem{}, fail("部分预览或非文本文件不允许编辑")
	}
	if err := v.stage(ctx, key, revision, bytes.NewReader(data), int64(len(data)), nil, nil); err != nil {
		return fileItem{}, err
	}
	saved, err := v.read(key, "")
	if err != nil {
		return fileItem{}, err
	}
	if saved.Partial || !bytes.Equal(saved.Data, data) {
		return fileItem{}, fail("写入后校验失败，请确认磁盘内容")
	}
	return saved.fileItem, nil
}
func editable(key string, data []byte) bool {
	if binaryFile(strings.ToLower(path.Ext(key))) {
		return false
	}
	bad := func(n uint16) bool { return n <= 7 || n >= 14 && n <= 26 || n >= 28 && n <= 31 }
	if len(data) >= 2 && (data[0] == 0xff && data[1] == 0xfe || data[0] == 0xfe && data[1] == 0xff) {
		if len(data)%2 != 0 {
			return false
		}
		var order binary.ByteOrder = binary.LittleEndian
		if data[0] == 0xfe {
			order = binary.BigEndian
		}
		high := false
		for i := 2; i < len(data); i += 2 {
			r := order.Uint16(data[i:])
			if bad(r) || high != (r >= 0xdc00 && r <= 0xdfff) {
				return false
			}
			high = r >= 0xd800 && r <= 0xdbff
		}
		return !high
	}
	if !utf8.Valid(data) {
		return false
	}
	for _, b := range data {
		if bad(uint16(b)) {
			return false
		}
	}
	return true
}
func (e *engine) files(q request) (any, error) {
	if e.exiting.Load() {
		return nil, closed
	}
	ctx, cancel := context.WithTimeout(e.ctx, 35*time.Second)
	defer cancel()
	var remote *peer
	var err error
	if q.Side == "remote" {
		remote, err = e.get(q.Host)
		if err != nil {
			return nil, err
		}
		if !remote.filesReady.Load() {
			return nil, denied
		}
	}
	if q.Op != "read" && q.Op != "list" && q.Op != "version" {
		lock := &e.mutations
		if remote != nil {
			lock = &remote.changes
		}
		lock.Lock()
		defer lock.Unlock()
		if e.exiting.Load() {
			return nil, closed
		}
	}
	if ctx.Err() != nil {
		return nil, cancelled
	}
	var v *volume
	if remote != nil {
		if remote.closing.Load() || remote.ctx.Err() != nil {
			return nil, closed
		}
		var giveBack func()
		v, giveBack, err = remote.borrow(ctx)
		if err == nil {
			defer giveBack()
		}
	} else if q.Side == "local" {
		v, err = e.localVolume(q.boundRoot)
	} else {
		return nil, invalid
	}
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil || v.stopping() {
		return nil, cancelled
	}
	switch q.Op {
	case "list":
		return v.list(q.Path)
	case "read":
		return v.read(q.Path, q.Revision)
	case "version":
		return v.version(q.Path, q.Revision)
	case "mkdir":
		return nil, v.mkdir(q.Path)
	case "save":
		if q.Revision == "" {
			return nil, changed
		}
		data, err := base64.StdEncoding.DecodeString(q.Data)
		defer clear(data)
		if err != nil {
			return nil, invalid
		}
		return v.save(ctx, q.Path, q.Revision, data)
	case "move", "remove":
		protected := func(key string) bool {
			return v.root == nil && (key == v.home || strings.HasPrefix(v.home, key+"/"))
		}
		if protected(q.Path) || q.Op == "move" && protected(q.To) {
			return nil, fail("无法移动或删除登录目录及其上级目录")
		}
		if q.Revision == "" {
			return nil, changed
		}
		affected := []string{q.Path}
		if q.Op == "move" {
			affected = append(affected, q.To)
		}
		release, err := v.claim(affected...)
		if err != nil {
			return nil, err
		}
		defer release()
		fi, err := v.verify(q.Path, q.Revision)
		if err != nil {
			return nil, err
		}
		if !v.approvedItem(fi, q.Revision) {
			return nil, changed
		}
		if q.Op == "remove" {
			if ctx.Err() != nil || v.stopping() {
				return nil, cancelled
			}
			if v.root != nil {
				source, err := v.pinLocalSource(q.Path, fi)
				if err != nil {
					return nil, mapIO(err)
				}
				defer source.Close()
				if ctx.Err() != nil || v.stopping() {
					return nil, cancelled
				}
				return nil, mapIO(unlinkLocalHandle(source))
			}
			return nil, mapIO(v.removeRemote(q.Path, fi.IsDir()))
		}
		if fi.IsDir() && strings.HasPrefix(q.To, q.Path+"/") {
			return nil, invalid
		}
		if _, err = v.verify(q.To, ""); err != nil {
			return nil, err
		}
		if ctx.Err() != nil || v.stopping() {
			return nil, cancelled
		}
		return nil, mapIO(v.rename(q.Path, q.To, false, fi))
	}
	return nil, invalid
}

// A file can be changed during a transfer and restored before the final
// pathname check. For content-pinned files also check the bytes actually
// copied into the staging file. Large files keep their streaming path.
func checkedTransferSource(src io.Reader, size int64, revision string) (io.Reader, func() error) {
	if size > maxText {
		return src, nil
	}
	_, expected, _ := strings.Cut(revision, "~")
	digest := sha256.New()
	return io.TeeReader(src, digest), func() error {
		if fmt.Sprintf("%x", digest.Sum(nil)) != expected {
			return changed
		}
		return nil
	}
}

func (e *engine) transfer(q request) (err error) {
	if !tokenID.MatchString(q.Job) || q.Revision == "" || q.From != "local" && q.From != "remote" {
		return invalid
	}
	p, err := e.get(q.Host)
	if err != nil {
		return err
	}
	if !p.filesReady.Load() {
		return denied
	}
	id := q.Host + "/" + q.Job
	ctx, cancel := context.WithCancel(p.ctx)
	defer cancel()
	e.mu.Lock()
	if e.jobs[id] != nil || p.closing.Load() {
		e.mu.Unlock()
		return invalid
	}
	e.jobs[id] = cancel
	e.mu.Unlock()
	q.registered()
	defer func() { e.mu.Lock(); delete(e.jobs, id); e.mu.Unlock() }()
	var total, done int64
	started := time.Now()
	var last time.Time
	send := func(state string, reason string) {
		var speed float64
		if state == "running" {
			speed = float64(done) / max(time.Since(started).Seconds(), 0.001)
		}
		e.emit(obj{"type": "progress", "state": state, "error": reason, "host": p.id, "job": q.Job, "done": done, "total": total, "speed": speed})
	}
	defer func() {
		if recover() != nil {
			err = fail("传输中断，未确认提交")
		}
		if err == nil {
			send("done", "")
		} else if err == cancelled {
			send("cancelled", "")
		} else {
			send("error", err.Error())
		}
	}()
	select {
	case e.slots <- struct{}{}:
		defer func() { <-e.slots }()
	case <-ctx.Done():
		return cancelled
	}
	openCtx, endOpen := context.WithTimeout(ctx, 18*time.Second)
	link, err := p.fileChannel(openCtx)
	endOpen()
	if err != nil {
		if ctx.Err() != nil {
			return cancelled
		}
		return fail("传输通道不可用，请稍后重试")
	}
	defer link.abort()
	if ctx.Err() != nil {
		return cancelled
	}
	stall := time.AfterFunc(35*time.Second, link.abort)
	defer stall.Stop()
	finished := make(chan struct{})
	defer close(finished)
	stopAbort := context.AfterFunc(ctx, func() {
		select {
		case <-finished:
		case <-time.After(1200 * time.Millisecond):
			link.abort()
		}
	})
	defer stopAbort()
	local, err := e.localVolume(q.boundRoot)
	if err != nil {
		return err
	}
	if q.LocalID != "" && q.LocalID != local.id {
		return changed
	}
	from, to := p.channelVolume(link.fs), local
	if q.From == "local" {
		from, to = to, from
	}
	fi, err := from.verify(q.Path, q.Revision)
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() {
		return fail("仅支持传输普通文件")
	}
	total = fi.Size()
	if !from.approvedItem(fi, q.Revision) {
		return changed
	}
	if q.Replace != "" && !strings.Contains(q.Replace, "~") {
		existing, err := to.verify(q.To, q.Replace)
		if err != nil || !to.approvedItem(existing, q.Replace) {
			return changed
		}
	}
	src, err := from.open(q.Path, false)
	if err != nil {
		return mapIO(err)
	}
	defer src.Close()
	opened, err := src.Stat()
	if err != nil || !opened.Mode().IsRegular() || from.item(q.Path, opened).Revision != from.item(q.Path, fi).Revision ||
		from.root != nil && !os.SameFile(fi, opened) {
		return changed
	}
	source, verifyCopied := checkedTransferSource(src, total, q.Revision)
	started = time.Now()
	send("running", "")
	locked := false
	defer func() {
		if locked {
			e.mutations.Unlock()
			p.changes.Unlock()
		}
	}()
	return to.stage(ctx, q.To, q.Replace, source, total, func(n int64) {
		stall.Reset(35 * time.Second)
		done = n
		if time.Since(last) >= 180*time.Millisecond {
			send("running", "")
			last = time.Now()
		}
	}, func() error {
		if verifyCopied != nil {
			if err := verifyCopied(); err != nil {
				return err
			}
		}
		p.changes.Lock()
		e.mutations.Lock()
		locked = true
		if ctx.Err() != nil || p.closing.Load() {
			return cancelled
		}
		_, err := from.verify(q.Path, q.Revision)
		return err
	})
}
