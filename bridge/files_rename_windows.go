//go:build windows

package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"os"
	"path"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const localProofPrefix = "win-"

func appendCreationTime(dst []byte, info os.FileInfo) []byte {
	if native, ok := info.Sys().(*syscall.Win32FileAttributeData); ok {
		dst = binary.LittleEndian.AppendUint32(dst, native.CreationTime.HighDateTime)
		dst = binary.LittleEndian.AppendUint32(dst, native.CreationTime.LowDateTime)
	}
	return dst
}

// An NTFS replacement can inherit a previous file's creation timestamp.
// Pin the ID and ChangeTime when approving a directory or large local file.
// Only the digest leaves the bridge, and no handle survives the request.
func (v *volume) localFileProof(key string, expected os.FileInfo) (string, error) {
	file, err := v.pinRenameEntry(key, renameIdentity)
	if err != nil {
		return "", mapIO(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !os.SameFile(expected, info) || (!info.Mode().IsRegular() && !info.IsDir()) ||
		v.item(key, info).Revision != v.item(key, expected).Revision {
		return "", changed
	}
	handle := windows.Handle(file.Fd())
	var id windows.ByHandleFileInformation
	var basic struct { // FILE_BASIC_INFO
		Created, Accessed, Written, Changed int64
		Attributes                          uint32
	}
	if windows.GetFileInformationByHandle(handle, &id) != nil ||
		windows.GetFileInformationByHandleEx(handle, windows.FileBasicInfo, (*byte)(unsafe.Pointer(&basic)), uint32(unsafe.Sizeof(basic))) != nil {
		return "", fail("无法核对本机文件身份，请刷新后重试")
	}
	var data [20]byte
	binary.LittleEndian.PutUint32(data[0:4], id.VolumeSerialNumber)
	binary.LittleEndian.PutUint32(data[4:8], id.FileIndexHigh)
	binary.LittleEndian.PutUint32(data[8:12], id.FileIndexLow)
	binary.LittleEndian.PutUint64(data[12:20], uint64(basic.Changed))
	hash := sha256.Sum256(data[:])
	return localProofPrefix + hex.EncodeToString(hash[:16]), nil
}

func localFileError(err error) error {
	switch {
	case errors.Is(err, windows.ERROR_DISK_FULL), errors.Is(err, windows.ERROR_HANDLE_DISK_FULL),
		errors.Is(err, windows.ERROR_DISK_QUOTA_EXCEEDED):
		return fail("本机磁盘空间或配额不足，未提交目标")
	case errors.Is(err, windows.ERROR_DIR_NOT_EMPTY):
		return fail("目录非空，未删除")
	case errors.Is(err, windows.ERROR_SHARING_VIOLATION), errors.Is(err, windows.ERROR_LOCK_VIOLATION):
		return fail("文件或目录正被占用，请关闭相关程序后重试")
	case errors.Is(err, windows.ERROR_NOT_SAME_DEVICE):
		return fail("只能在同一磁盘卷内移动，原文件已保留")
	}
	return nil
}

func renameError(err error) error {
	if status, ok := err.(windows.NTStatus); ok {
		return status.Errno()
	}
	return err
}

type renameAccess uint8

const (
	renameSource renameAccess = iota
	renameDestinationDir
	renameStage
	renameIdentity
)

// Resolve relative to the original os.Root grant, never its display path.
// OBJ_DONT_REPARSE protects intermediate components. Check the final entry
// through the pinned handle as FILE_OPEN_REPARSE_POINT opens a link itself.
func (v *volume) pinRenameEntry(key string, mode renameAccess) (*os.File, error) {
	root, err := v.root.Open(".")
	if err != nil || key == "/" && mode == renameDestinationDir {
		return root, err
	}
	defer root.Close()
	if !strings.HasPrefix(key, "/") || key == "/" || path.Clean(key) != key || strings.ContainsAny(key, "\\:") {
		return nil, invalid
	}
	name, err := windows.NewNTUnicodeString(v.native(key))
	if err != nil {
		return nil, invalid
	}
	object := windows.OBJECT_ATTRIBUTES{
		RootDirectory: windows.Handle(root.Fd()), ObjectName: name,
		Attributes: windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE,
	}
	object.Length = uint32(unsafe.Sizeof(object))
	access := uint32(windows.DELETE | windows.FILE_READ_ATTRIBUTES | windows.SYNCHRONIZE)
	options := uint32(windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT)
	share := uint32(windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE)
	disposition := uint32(windows.FILE_OPEN)
	switch mode {
	case renameIdentity:
		access = windows.FILE_READ_ATTRIBUTES | windows.SYNCHRONIZE
		share |= windows.FILE_SHARE_DELETE
	case renameDestinationDir:
		access = windows.FILE_TRAVERSE | windows.FILE_READ_ATTRIBUTES | windows.SYNCHRONIZE
		options |= windows.FILE_DIRECTORY_FILE
	case renameStage:
		if !temporaryName.MatchString(path.Base(key)) {
			return nil, invalid
		}
		// The creator keeps the only write/delete handle through verification,
		// commit or discard. No other process can swap or lock the sibling.
		access |= windows.FILE_GENERIC_WRITE
		share = 0
		disposition = windows.FILE_CREATE
		options |= windows.FILE_NON_DIRECTORY_FILE
	}
	var handle windows.Handle
	err = windows.NtCreateFile(&handle, access, &object, &windows.IO_STATUS_BLOCK{}, nil, 0,
		share, disposition, options, 0, 0)
	if err != nil {
		return nil, renameError(err)
	}
	if mode != renameStage {
		var info windows.ByHandleFileInformation
		if windows.GetFileInformationByHandle(handle, &info) != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			windows.CloseHandle(handle)
			return nil, changed
		}
	}
	return os.NewFile(uintptr(handle), key), nil
}

// Delete only the object held by the validated handle. Name-based cleanup
// could delete somebody else's file if a directory changed while streaming.
func unlinkLocalHandle(file *os.File) error {
	remove := byte(1)
	return renameError(windows.NtSetInformationFile(windows.Handle(file.Fd()), &windows.IO_STATUS_BLOCK{},
		&remove, 1, windows.FileDispositionInformation))
}

func (v *volume) pinLocalSource(from string, original os.FileInfo) (*os.File, error) {
	if original == nil {
		return nil, invalid
	}
	source, err := v.pinRenameEntry(from, renameSource)
	if err != nil {
		return nil, err
	}
	opened, err := source.Stat()
	if err != nil || !os.SameFile(original, opened) || v.item(from, opened).Revision != v.item(from, original).Revision {
		source.Close()
		return nil, changed
	}
	return source, nil
}

func (v *volume) renameLocal(from, to string, replace bool, original os.FileInfo) error {
	source, err := v.pinLocalSource(from, original)
	if err != nil {
		return err
	}
	defer source.Close()
	return v.publishLocal(source, to, replace)
}

// FILE_RENAME_INFORMATION takes a UTF-16 leaf relative to a directory handle.
// ReplaceIfExists stays zero for every move and every create-only publish.
// No copy, hard link, deletion or second attempt on failure.
func (v *volume) publishLocal(source *os.File, to string, replace bool) error {
	if !validPart(path.Base(to), true) || !strings.HasPrefix(to, "/") || path.Clean(to) != to {
		return invalid
	}
	parent, err := v.pinRenameEntry(path.Dir(to), renameDestinationDir)
	if err != nil {
		return err
	}
	defer parent.Close()
	var rename struct {
		ReplaceIfExists uint32
		RootDirectory   windows.Handle
		FileNameLength  uint32
		FileName        [256]uint16
	}
	leaf, err := windows.UTF16FromString(path.Base(to))
	if err != nil || len(leaf) > len(rename.FileName) {
		return invalid
	}
	if replace {
		rename.ReplaceIfExists = 1
	}
	rename.RootDirectory = windows.Handle(parent.Fd())
	rename.FileNameLength = uint32(2 * (len(leaf) - 1))
	copy(rename.FileName[:], leaf)
	if v.stopping() {
		return cancelled
	}
	return renameError(windows.NtSetInformationFile(windows.Handle(source.Fd()), &windows.IO_STATUS_BLOCK{},
		(*byte)(unsafe.Pointer(&rename)), uint32(unsafe.Sizeof(rename)), windows.FileRenameInformation))
}
