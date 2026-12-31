package main

import (
	"crypto/sha256"
	"encoding/base64"
	"strconv"
	"strings"
)

var (
	staleAlias     = fail("本机 SSH 配置或显示名称已变化，请刷新配置后重新核对。")
	duplicateAlias = fail("该名称或 SSH 别名已用于其他主机，请换一个名称。")
)

// The identity is independent of a label or an OpenSSH alias. It is not
// a substitute for the host key check. It detects configuration drift
// between choosing an alias and initiating a connection.
func sshReference(p identity) string {
	sum := sha256.Sum256([]byte(p.host + "\x00" + p.user + "\x00" + strconv.Itoa(p.port) + "\x00" + p.key))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func withoutSSHComment(s string) string {
	quoted := false
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '"':
			quoted = !quoted
		case '#':
			if !quoted && (i == 0 || s[i-1] == ' ' || s[i-1] == '\t') {
				return strings.TrimRight(s[:i], " \t")
			}
		}
	}
	return strings.TrimRight(s, " \t")
}
