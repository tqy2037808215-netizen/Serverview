//go:build windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const sshDiskLimit = 1 << 20

var (
	sshDiskUnsafe = errors.New("无法安全访问本机 SSH 配置，请检查文件类型、链接和权限。")
	sshDiskLarge  = errors.New("本机 SSH 配置超过 1 MiB，未处理。")
	sshDiskBusy   = errors.New("本机 SSH 配置正被占用，请稍后重试。")
)

// Keep paths, untrusted input and OS error text out of the IPC response.
func sshDiskError(err error) error {
	if status, ok := err.(windows.NTStatus); ok {
		err = status.Errno()
	}
	switch err {
	case windows.ERROR_FILE_NOT_FOUND, windows.ERROR_PATH_NOT_FOUND:
		return os.ErrNotExist
	case windows.ERROR_SHARING_VIOLATION, windows.ERROR_LOCK_VIOLATION:
		return sshDiskBusy
	default:
		return sshDiskUnsafe
	}
}

// Open just one component relative to an already verified directory. A move
// or link swap above the current directory cannot redirect subsequent opens.
func sshOpenChild(parent windows.Handle, name string, directory bool) (windows.Handle, error) {
	part, err := windows.NewNTUnicodeString(name)
	if err != nil || name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\:") {
		return 0, sshDiskUnsafe
	}
	object := windows.OBJECT_ATTRIBUTES{
		RootDirectory: parent, ObjectName: part,
		Attributes: windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE,
	}
	object.Length = uint32(unsafe.Sizeof(object))
	// Opening a component of the SSH path never requests write or delete
	// permission, and FILE_OPEN cannot create a missing file or directory.
	access, share, kind := uint32(windows.FILE_GENERIC_READ), uint32(windows.FILE_SHARE_READ), uint32(windows.FILE_NON_DIRECTORY_FILE)
	if directory {
		access = windows.FILE_READ_ATTRIBUTES | windows.FILE_TRAVERSE
		share |= windows.FILE_SHARE_WRITE
		kind = windows.FILE_DIRECTORY_FILE
	}
	var handle windows.Handle
	err = windows.NtCreateFile(&handle, access|windows.SYNCHRONIZE, &object, &windows.IO_STATUS_BLOCK{}, nil,
		0, share, windows.FILE_OPEN, kind|windows.FILE_SYNCHRONOUS_IO_NONALERT|windows.FILE_OPEN_REPARSE_POINT, 0, 0)
	if err != nil {
		return 0, sshDiskError(err)
	}
	return handle, nil
}

func sshDiskInfo(handle windows.Handle, directory bool) (windows.ByHandleFileInformation, error) {
	var info windows.ByHandleFileInformation
	kind, err := windows.GetFileType(handle)
	if err != nil || kind != windows.FILE_TYPE_DISK || windows.GetFileInformationByHandle(handle, &info) != nil {
		return info, sshDiskUnsafe
	}
	const unsupported = windows.FILE_ATTRIBUTE_REPARSE_POINT | windows.FILE_ATTRIBUTE_DEVICE | windows.FILE_ATTRIBUTE_OFFLINE |
		windows.FILE_ATTRIBUTE_RECALL_ON_OPEN | windows.FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
	if info.FileAttributes&unsupported != 0 || (info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != directory ||
		!directory && info.NumberOfLinks != 1 {
		return info, sshDiskUnsafe
	}
	if !directory && (info.FileSizeHigh != 0 || info.FileSizeLow > sshDiskLimit) {
		return info, sshDiskLarge
	}
	return info, nil
}

// Home comes only from the bridge's user profile. Reject network, device,
// drive-relative and alternate-stream names before any filesystem access.
func sshFolder(home string) (windows.Handle, error) {
	home = filepath.FromSlash(home)
	if len(home) < 4 || !filepath.IsAbs(home) || len(filepath.VolumeName(home)) != 2 ||
		home[1] != ':' || home[2] != '\\' || strings.ContainsRune(home[2:], ':') {
		return 0, sshDiskUnsafe
	}
	parts := strings.Split(strings.TrimRight(home[3:], "\\"), "\\")
	parts = append(parts, ".ssh")
	for _, part := range parts {
		if !filepath.IsLocal(part) || strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
			return 0, sshDiskUnsafe
		}
	}
	root, err := windows.UTF16PtrFromString(home[:3])
	if err != nil {
		return 0, sshDiskUnsafe
	}
	switch windows.GetDriveType(root) {
	case windows.DRIVE_FIXED, windows.DRIVE_REMOVABLE:
	default:
		return 0, sshDiskUnsafe
	}
	const rights = windows.FILE_READ_ATTRIBUTES | windows.FILE_TRAVERSE
	const share = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE
	handle, err := windows.CreateFile(root, rights, share, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return 0, sshDiskError(err)
	}
	if _, err = sshDiskInfo(handle, true); err != nil {
		windows.CloseHandle(handle)
		return 0, err
	}
	for _, part := range parts {
		next, err := sshOpenChild(handle, part, true)
		windows.CloseHandle(handle)
		if err != nil {
			return 0, err
		}
		if _, err = sshDiskInfo(next, true); err != nil {
			windows.CloseHandle(next)
			return 0, err
		}
		handle = next
	}
	return handle, nil
}

func sshReadBytes(handle windows.Handle) ([]byte, error) {
	info, err := sshDiskInfo(handle, false)
	if err != nil {
		return nil, err
	}
	data := make([]byte, info.FileSizeLow)
	for rest := data; len(rest) != 0; {
		var n uint32
		if windows.ReadFile(handle, rest, &n, nil) != nil || n == 0 {
			clear(data)
			return nil, sshDiskUnsafe
		}
		rest = rest[n:]
	}
	return data, nil
}

func readSSHConfig(home string) ([]byte, error) {
	folder, err := sshFolder(home)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(folder)
	file, err := sshOpenChild(folder, "config", false)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(file)
	return sshReadBytes(file)
}
