//go:build windows

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const sshNamesFile = "ssh-names.dpapi"

var (
	unreadableLabels = fail("无法读取本机保存的 SSH 显示名称，原记录已保留。请检查当前 Windows 账号。")
	configAccess     = fail("无法读取本机 SSH 配置，请检查配置文件及访问权限。")
)

type aliasRow struct {
	Alias string `json:"alias"`
	Name  string `json:"name"`
	Ref   string `json:"ref"`
}

type sshCatalog struct {
	Revision string     `json:"revision"`
	Entries  []aliasRow `json:"entries"`
	Error    string     `json:"error,omitempty"`
}

// Serverview owns only display names. Existing aliases and their opaque
// endpoint identifiers form the lookup key and stay outside the edit.
type aliasNames struct {
	Version int               `json:"version"`
	Names   map[string]string `json:"names"`
}

func labelKey(p identity) string {
	return p.alias + "/" + sshReference(p)
}

func validLabelKey(key string) bool {
	a, ref, ok := strings.Cut(key, "/")
	return ok && aliasName.MatchString(a) && len(ref) == 43 && tokenID.MatchString(ref)
}

func validDisplayName(name string) bool {
	return name == strings.TrimSpace(name) && cleanLabel(name)
}

func readAliasNames(dir string, profiles map[string]identity) (aliasNames, error) {
	state := aliasNames{Version: 1, Names: map[string]string{}}
	if dir == "" {
		return state, nil
	}
	f, err := os.Open(filepath.Join(dir, sshNamesFile))
	if errors.Is(err, os.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return state, unreadableLabels
	}
	defer f.Close()
	sealed, err := io.ReadAll(io.LimitReader(f, bookLimit+1))
	if err != nil {
		return state, unreadableLabels
	}
	data, err := protectBook(sealed, false)
	if err != nil {
		return state, unreadableLabels
	}
	defer clear(data)
	// Older releases could be closed part-way through a Host rename. Use
	// the observed config to recover the right label, entirely in memory.
	// No pending action is ever written or replayed.
	var stored struct {
		aliasNames
		Pending *struct{ Old, New, Label string } `json:"pending"`
	}
	if json.Unmarshal(data, &stored) != nil || stored.Version != 1 || stored.Names == nil {
		return state, unreadableLabels
	}
	for key, name := range stored.Names {
		if !validLabelKey(key) || !validDisplayName(name) {
			return state, unreadableLabels
		}
	}
	if move := stored.Pending; move != nil {
		if !validLabelKey(move.Old) || !validLabelKey(move.New) || move.Old == move.New ||
			(move.Label != "" && !validDisplayName(move.Label)) {
			return state, unreadableLabels
		}
		has := func(key string) bool {
			alias, _, _ := strings.Cut(key, "/")
			p, ok := profiles[strings.ToLower(alias)]
			return ok && labelKey(p) == key
		}
		if !has(move.Old) && has(move.New) {
			delete(stored.Names, move.Old)
			stored.put(move.New, move.Label)
		}
	}
	return stored.aliasNames, nil
}

func (s *aliasNames) put(key, name string) {
	if name == "" {
		delete(s.Names, key)
	} else {
		s.Names[key] = name
	}
}

func makeCatalog(raw []byte, profiles map[string]identity, names aliasNames) sshCatalog {
	result := sshCatalog{Entries: []aliasRow{}}
	for _, p := range profiles {
		if p.key == "" {
			continue
		}
		name := names.Names[labelKey(p)]
		if name == "" {
			name = p.alias
		}
		result.Entries = append(result.Entries, aliasRow{p.alias, name, sshReference(p)})
	}
	sort.Slice(result.Entries, func(i, j int) bool { return result.Entries[i].Alias < result.Entries[j].Alias })
	h := sha256.New()
	h.Write(raw)
	h.Write([]byte{0})
	_ = json.NewEncoder(h).Encode(result.Entries)
	result.Revision = base64.RawURLEncoding.EncodeToString(h.Sum(nil))
	return result
}

func (e *engine) aliasCatalog() sshCatalog {
	empty := sshCatalog{Entries: []aliasRow{}}
	if e.sshHome == "" {
		empty.Error = configAccess.Error()
		return empty
	}
	raw, err := readSSHConfig(e.sshHome)
	if errors.Is(err, os.ErrNotExist) {
		return empty
	}
	if err != nil {
		empty.Error = configAccess.Error()
		return empty
	}
	defer clear(raw)
	profiles := readProfiles(bytes.NewReader(raw), e.sshHome)
	names, err := readAliasNames(e.profileDir, profiles)
	result := makeCatalog(raw, profiles, names)
	if err != nil {
		result.Error = err.Error()
		result.Revision = ""
	}
	return result
}

// Description is a local-only lookup. The form supplies the exact catalog
// entry; no path, authentication input or connection token belongs here.
func descriptionFields(raw []byte) bool {
	if len(raw) > 1024 {
		return false
	}
	// The request has already passed JSON decoding. Reject duplicate keys
	// as well as unexpected fields, even when their values are null.
	fields := map[string]bool{"op": true, "req": true, "alias": true, "ref": true}
	reader := json.NewDecoder(bytes.NewReader(raw))
	if token, err := reader.Token(); err != nil || token != json.Delim('{') {
		return false
	}
	for reader.More() {
		key, err := reader.Token()
		name, ok := key.(string)
		if err != nil || !ok || !fields[name] {
			return false
		}
		if value, err := reader.Token(); err != nil || value == nil {
			return false
		}
		delete(fields, name)
	}
	last, err := reader.Token()
	return err == nil && last == json.Delim('}') && len(fields) == 0
}

func (e *engine) describeProfile(q request) (any, error) {
	if e.sshHome == "" {
		return nil, denied
	}
	if q.Password != "" || q.KeyFile != "" || q.Path != "" || q.Token != "" || q.Pin != "" ||
		!aliasName.MatchString(q.Alias) || len(q.Ref) != 43 || !tokenID.MatchString(q.Ref) {
		return nil, invalid
	}
	profile, ok := profilesAt(e.sshHome)[strings.ToLower(q.Alias)]
	if !ok || profile.key == "" || profile.alias != q.Alias || sshReference(profile) != q.Ref {
		return nil, staleAlias
	}
	// Never return an identity or open its IdentityFile. Only three editable
	// values from the checked literal stanza leave this process.
	return obj{"address": profile.host, "user": profile.user, "port": profile.port}, nil
}

func (e *engine) renameDisplayName(q request) (any, error) {
	if e.sshHome == "" || e.profileDir == "" {
		return nil, denied
	}
	// Only the local display name may change, never the SSH alias.
	if q.To != "" || !aliasName.MatchString(q.Alias) || q.Revision == "" {
		return nil, invalid
	}
	if q.Name != q.Alias && !validDisplayName(q.Name) {
		return nil, invalid
	}
	return e.withBookWriter(func(book hostBook) (any, error) {
		return e.commitDisplayName(q, book)
	})
}

func (e *engine) commitDisplayName(q request, book hostBook) (sshCatalog, error) {
	var empty sshCatalog
	raw, err := readSSHConfig(e.sshHome)
	if err != nil {
		return empty, staleAlias
	}
	defer clear(raw)
	profiles := readProfiles(bytes.NewReader(raw), e.sshHome)
	names, err := readAliasNames(e.profileDir, profiles)
	if err != nil {
		return empty, err
	}
	current := makeCatalog(raw, profiles, names)
	source, ok := profiles[strings.ToLower(q.Alias)]
	if !ok || source.key == "" || source.alias != q.Alias || q.Revision != current.Revision {
		return empty, staleAlias
	}
	collides := func(value string) bool {
		return strings.EqualFold(value, q.Name)
	}
	sourceRef := sshReference(source)
	for _, h := range book.Hosts {
		if collides(h.Name) && !h.overrides(source.alias, sourceRef) {
			return empty, duplicateAlias
		}
	}
	for _, other := range current.Entries {
		if other.Alias != q.Alias && (collides(other.Alias) || collides(other.Name)) {
			return empty, duplicateAlias
		}
	}
	for _, other := range profiles {
		if other.alias != source.alias && collides(other.alias) {
			return empty, duplicateAlias
		}
	}
	// A connection may have been retargeted by an external SSH editor
	// while the form was open. Bind the label to the exact endpoint.
	latest, err := readSSHConfig(e.sshHome)
	defer clear(latest)
	if err != nil || !bytes.Equal(raw, latest) {
		return empty, staleAlias
	}
	label := q.Name
	if label == source.alias {
		label = ""
	}
	names.put(labelKey(source), label)
	if e.exiting.Load() || e.ctx.Err() != nil {
		return empty, closed
	}
	if err := writeProtected(e.profileDir, sshNamesFile, names); err != nil {
		return empty, err
	}
	return makeCatalog(raw, profiles, names), nil
}
