package main

import (
	"strings"
	"sync"
)

// Prevent moving a parent out from under a staged write. A failed request
// never waits for a channel which may itself be waiting on a commit guard.
type directoryClaims struct {
	mu     sync.Mutex
	active map[string]map[string]bool
}

func (v *volume) claim(keys ...string) (func(), error) {
	c := v.claims
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.active == nil {
		c.active = map[string]map[string]bool{}
	}
	names := c.active[v.scope]
	if names == nil {
		names = make(map[string]bool)
	}
	for i, key := range keys {
		if v.root != nil {
			key = strings.ToLower(key)
		} else {
			// Reserve the canonical SFTP path across connections.
			key = v.native(key)
		}
		for prior := range names {
			if key == prior || strings.HasPrefix(key, prior+"/") || strings.HasPrefix(prior, key+"/") {
				return nil, fail("此路径正在传输或保存，请完成或取消后再操作")
			}
		}
		keys[i] = key
	}
	for _, key := range keys {
		names[key] = true
	}
	c.active[v.scope] = names
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		for _, key := range keys {
			delete(names, key)
		}
		if len(names) == 0 {
			delete(c.active, v.scope)
		}
	}, nil
}
