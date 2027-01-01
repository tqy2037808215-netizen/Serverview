//go:build windows

package main

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Explicit allow-list. Credentials and key paths are not fields on this type,
// so neither is serialized even if a caller includes extra properties.
type hostProfile struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Address     string `json:"address"`
	User        string `json:"user"`
	Port        int    `json:"port"`
	KeyMode     bool   `json:"keyMode"`
	Fingerprint string `json:"fingerprint,omitempty"`
	SourceAlias string `json:"sourceAlias,omitempty"`
	SourceRef   string `json:"sourceRef,omitempty"`
}
type hostBook struct {
	Revision string        `json:"revision"`
	Hosts    []hostProfile `json:"hosts"`
}

var fingerprintText = regexp.MustCompile(`^SHA256:[A-Za-z0-9+/]{43}$`)

const bookName = "connections.dpapi"
const bookLimit = 512 * 1024

var protectedBook = fail("无法解密当前用户的主机配置。已保留原文件。")
var staleBook = fail("另一窗口已修改主机，请刷新列表后再操作")
var duplicateSource = fail("这个 SSH 别名已有独立配置，请刷新列表后编辑。")
var bookFailure = fail("无法读写加密主机列表，请检查本机配置目录")

// The source is a reference to a specific catalog entry, not a fallback
// login. Changes in the SSH file must never retarget an existing profile.
func (h hostProfile) overrides(alias, ref string) bool {
	return h.SourceAlias != "" && h.SourceAlias == alias && h.SourceRef == ref
}

func (h hostProfile) valid() bool {
	validSource := h.SourceAlias == "" && h.SourceRef == "" ||
		aliasName.MatchString(h.SourceAlias) && len(h.SourceRef) == 43 && tokenID.MatchString(h.SourceRef)
	return validSource && tokenID.MatchString(h.ID) && cleanLabel(h.Name) && h.Name == strings.TrimSpace(h.Name) &&
		(hostname.MatchString(h.Address) || net.ParseIP(h.Address) != nil) && login.MatchString(h.User) && h.Port >= 1 && h.Port <= 65535 &&
		(h.Fingerprint == "" || fingerprintText.MatchString(h.Fingerprint))
}
func protectBook(data []byte, lock bool) ([]byte, error) {
	if len(data) == 0 || len(data) > bookLimit {
		return nil, protectedBook
	}
	source := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var dest windows.DataBlob
	var err error
	if lock {
		err = windows.CryptProtectData(&source, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &dest)
	} else {
		err = windows.CryptUnprotectData(&source, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &dest)
	}
	if err != nil {
		return nil, protectedBook
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(dest.Data)))
	buf := unsafe.Slice(dest.Data, dest.Size)
	defer clear(buf)
	return append([]byte(nil), buf...), nil
}
func readBook(dir string) (hostBook, error) {
	entry := hostBook{Revision: "new", Hosts: []hostProfile{}}
	input, err := os.Open(filepath.Join(dir, bookName))
	if errors.Is(err, os.ErrNotExist) {
		return entry, nil
	}
	if err != nil {
		return entry, bookFailure
	}
	defer input.Close()
	raw, err := io.ReadAll(io.LimitReader(input, bookLimit+1))
	if err != nil {
		return entry, bookFailure
	}
	plain, err := protectBook(raw, false)
	if err != nil {
		return entry, protectedBook
	}
	defer clear(plain)
	if json.Unmarshal(plain, &entry) != nil || !tokenID.MatchString(entry.Revision) || entry.Revision == "new" || entry.Hosts == nil || len(entry.Hosts) > 100 {
		return hostBook{}, protectedBook
	}
	sources := make(map[[2]string]bool)
	for _, host := range entry.Hosts {
		source := [2]string{host.SourceAlias, host.SourceRef}
		if !host.valid() || sources[source] {
			return hostBook{}, protectedBook
		}
		if host.SourceAlias != "" {
			sources[source] = true
		}
	}
	return entry, nil
}

// Both the manual host book and the SSH display labels use current-user
// DPAPI and the same window-to-window writer lock. Neither stores a key.
func writeProtected(dir, fileName string, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return bookFailure
	}
	defer clear(raw)
	sealed, err := protectBook(raw, true)
	if err != nil {
		return bookFailure
	}
	if len(sealed) > bookLimit {
		return fail("加密后的主机配置超过容量限制，原记录已保留。")
	}
	tmp, err := os.CreateTemp(dir, ".connections-*.tmp")
	if err != nil {
		return bookFailure
	}
	defer os.Remove(tmp.Name())
	if n, writeErr := tmp.Write(sealed); writeErr != nil || n != len(sealed) {
		err = bookFailure
	} else {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err != nil || closeErr != nil {
		return bookFailure
	}
	if os.Rename(tmp.Name(), filepath.Join(dir, fileName)) != nil {
		return bookFailure
	}
	return nil
}
func (e *engine) book(q request) (any, error) {
	if e.profileDir == "" {
		return nil, denied
	}
	if q.Op == "book.load" {
		return readBook(e.profileDir)
	}
	if q.Op != "book.save" && q.Op != "book.remove" {
		return nil, invalid
	}
	return e.withBookWriter(func(b hostBook) (any, error) {
		return e.updateBook(q, b)
	})
}

func (e *engine) withBookWriter(save func(hostBook) (any, error)) (any, error) {
	e.bookWrites.Add(1)
	defer e.bookWrites.Add(-1)
	if e.exiting.Load() {
		return nil, closed
	}
	if os.MkdirAll(e.profileDir, 0700) != nil {
		return nil, bookFailure
	}
	// Serialize across desktop windows. A stale editor must never replace
	// changes saved by a second instance.
	lock, err := os.OpenFile(filepath.Join(e.profileDir, ".edit.lock"), os.O_RDWR|os.O_CREATE, 0600)
	if err != nil {
		return nil, bookFailure
	}
	defer lock.Close()
	var lease windows.Overlapped
	handle := windows.Handle(lock.Fd())
	if windows.LockFileEx(handle, windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &lease) != nil {
		return nil, staleBook
	}
	defer windows.UnlockFileEx(handle, 0, 1, 0, &lease)
	b, err := readBook(e.profileDir)
	if err != nil {
		return nil, err
	}
	return save(b)
}

func (e *engine) updateBook(q request, b hostBook) (any, error) {
	if b.Revision != q.Revision {
		return nil, staleBook
	}
	candidate := q.Profile
	at := -1
	for i, v := range b.Hosts {
		if candidate.ID == v.ID {
			at = i
			break
		}
	}
	if q.Op == "book.remove" {
		if at < 0 {
			return nil, staleBook
		}
		b.Hosts = append(b.Hosts[:at], b.Hosts[at+1:]...)
	} else {
		if candidate.ID == "" {
			if len(b.Hosts) >= 100 {
				return nil, fail("最多保存 100 台手动主机")
			}
			candidate.ID = randomID()
			candidate.Fingerprint = ""
		} else if at < 0 {
			return nil, staleBook
		} else if candidate.SourceAlias != b.Hosts[at].SourceAlias || candidate.SourceRef != b.Hosts[at].SourceRef {
			// A manual record cannot be converted into an override, and an
			// existing override cannot be reassigned by editing its fields.
			return nil, staleBook
		}
		candidate.Address = loginAddress(candidate.Address)
		if !candidate.valid() {
			return nil, fail("请检查主机名称、用户名、主机地址与端口")
		}
		creatingOverride := at < 0 && candidate.SourceAlias != ""
		if creatingOverride || e.sshHome != "" && (at < 0 || candidate.Name != b.Hosts[at].Name) {
			// The form's list can lag behind a rename in another window.
			catalog := e.aliasCatalog()
			matched, collision := false, false
			for _, row := range catalog.Entries {
				if candidate.overrides(row.Alias, row.Ref) {
					matched = true
					continue
				}
				if strings.EqualFold(candidate.Name, row.Name) || strings.EqualFold(candidate.Name, row.Alias) {
					collision = true
				}
			}
			if creatingOverride && (!matched || catalog.Error != "") {
				return nil, staleAlias
			}
			if collision {
				return nil, duplicateAlias
			}
		}
		for i, other := range b.Hosts {
			if i != at && candidate.overrides(other.SourceAlias, other.SourceRef) {
				return nil, duplicateSource
			}
			if i != at && strings.EqualFold(candidate.Name, other.Name) {
				return nil, fail("已存在同名配置，请换一个名称")
			}
		}
		if at >= 0 {
			old := b.Hosts[at]
			same := old.Address == candidate.Address && old.User == candidate.User && old.Port == candidate.Port
			// A form may not install a self-supplied fingerprint.
			candidate.Fingerprint = ""
			if same {
				candidate.Fingerprint = old.Fingerprint
			}
		}
		if q.Host != "" {
			live, err := e.get(q.Host)
			if err != nil || live.user != candidate.User || live.addr != candidate.Address || live.port != candidate.Port ||
				!fingerprintText.MatchString(live.fingerprint) {
				return nil, fail("连接身份已变化，未保存指纹")
			}
			if candidate.Fingerprint != "" && candidate.Fingerprint != live.fingerprint {
				return nil, fail("主机指纹不一致，未覆盖原记录")
			}
			candidate.Fingerprint = live.fingerprint
		}
		if at < 0 {
			b.Hosts = append(b.Hosts, candidate)
		} else {
			b.Hosts[at] = candidate
		}
	}
	b.Revision = randomID()
	if e.exiting.Load() {
		return nil, closed
	}
	if err := writeProtected(e.profileDir, bookName, b); err != nil {
		return nil, err
	}
	return b, nil
}
