//go:build windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const localHost = "local"

var (
	noConPTY     = fail("当前 Windows 不支持本机终端，请使用 Windows 10 1809 或更高版本。")
	startFailure = fail("无法启动本机终端，请检查系统组件和当前账户权限。")
)

// Resolve ConPTY exports before entering x/sys's lazy wrappers on older systems.
var conPTYAvailable = sync.OnceValue(func() bool {
	kernel := windows.NewLazySystemDLL("kernel32.dll")
	for _, name := range []string{"CreatePseudoConsole", "ResizePseudoConsole", "ClosePseudoConsole"} {
		if kernel.NewProc(name).Find() != nil {
			return false
		}
	}
	return true
})

// The only initialization is session-local history protection. Never load
// a module by name just to configure it, run a user profile, inspect history
// files, or include client input in this command. The console still works
// without PSReadLine when the installed version lacks this option.
const powerShellPrivacy = "if (Microsoft.PowerShell.Core\\Get-Module -Name PSReadLine) {" +
	"try { PSReadLine\\Set-PSReadLineOption -HistorySaveStyle SaveNothing -ErrorAction Stop }" +
	"catch { try { Microsoft.PowerShell.Core\\Remove-Module -Name PSReadLine -Force -ErrorAction Stop } catch { exit 1 } }" +
	"}"

func localShellCommand(kind string) ([]string, error) {
	system, err := windows.GetSystemDirectory()
	if err != nil || !filepath.IsAbs(system) {
		return nil, startFailure
	}
	switch kind {
	case "cmd":
		return []string{filepath.Join(system, "cmd.exe"), "/D"}, nil
	case "powershell":
		return []string{filepath.Join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
			"-NoLogo", "-NoProfile", "-NoExit", "-Command", powerShellPrivacy}, nil
	}
	return nil, invalid
}

type localTerminal struct {
	console, process, job windows.Handle
	input, output         *os.File
	stop, done            chan struct{}
	requestStop           func()
}

func newLocalTerminal() *localTerminal {
	t := &localTerminal{stop: make(chan struct{}), done: make(chan struct{})}
	t.requestStop = sync.OnceFunc(func() { close(t.stop) })
	return t
}

func (t *localTerminal) stopping() bool {
	select {
	case <-t.stop:
		return true
	default:
		return false
	}
}

func dimensions(cols, rows int) windows.Coord {
	return windows.Coord{X: int16(cols), Y: int16(rows)}
}

// UserHomeDir is environment-derived on Windows. Accept only a rooted
// drive-letter path, before any Win32 operation could follow a UNC/device
// prefix (including forward- or mixed-slash variants).
func terminalHome(home string) (string, bool) {
	home = filepath.FromSlash(home)
	volume := filepath.VolumeName(home)
	if len(volume) != 2 || volume[1] != ':' ||
		!(volume[0] >= 'a' && volume[0] <= 'z' || volume[0] >= 'A' && volume[0] <= 'Z') ||
		!filepath.IsAbs(home) || strings.ContainsAny(home[2:], ":\x00") {
		return "", false
	}
	return filepath.Clean(home), true
}

// Called with the session locked. No request can supply a path, arguments,
// environment, startup input or inherited handles to the child.
func (t *localTerminal) start(kind string, cols, rows int) error {
	if t.stopping() {
		return closed
	}
	if !conPTYAvailable() {
		return noConPTY
	}
	args, err := localShellCommand(kind)
	if err != nil {
		return err
	}
	rawHome, err := os.UserHomeDir()
	home, ok := terminalHome(rawHome)
	if err != nil || !ok {
		return fail("无法使用本机用户目录，请检查当前账户。")
	}
	dir, err := windows.UTF16PtrFromString(home)
	if err != nil {
		return startFailure
	}
	app, err := windows.UTF16PtrFromString(args[0])
	if err != nil {
		return startFailure
	}
	cmd, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(args))
	if err != nil {
		return startFailure
	}
	// Keep both ConPTY-facing ends synchronous and non-inheritable. Close
	// them as soon as the shell has attached, otherwise EOF is never seen.
	var inputR, inputW, outputR, outputW windows.Handle
	if windows.CreatePipe(&inputR, &inputW, nil, 0) != nil {
		return startFailure
	}
	defer windows.CloseHandle(inputR)
	t.input = os.NewFile(uintptr(inputW), "terminal-input")
	defer func() {
		if t.process != 0 {
			return
		}
		t.input.Close()
		if t.output != nil {
			t.output.Close()
		}
		if t.job != 0 {
			windows.CloseHandle(t.job)
		}
		if t.console != 0 {
			windows.ClosePseudoConsole(t.console)
		}
	}()
	if windows.CreatePipe(&outputR, &outputW, nil, 0) != nil {
		return startFailure
	}
	defer windows.CloseHandle(outputW)
	t.output = os.NewFile(uintptr(outputR), "terminal-output")
	if windows.CreatePseudoConsole(dimensions(cols, rows), inputR, outputW, 0, &t.console) != nil {
		return startFailure
	}

	// Assign a new, unnamed job atomically at process creation. There is no
	// interval in which a crash leaves a child running outside its own job.
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return startFailure
	}
	t.job = job
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return startFailure
	}
	attributes, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return startFailure
	}
	defer attributes.Delete()
	const jobList = 0x0002000d // PROC_THREAD_ATTRIBUTE_JOB_LIST (Windows SDK)
	if err = attributes.Update(jobList, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return startFailure
	}
	// This attribute takes the opaque HPCON value itself, not &HPCON.
	update := windows.NewLazySystemDLL("kernel32.dll").NewProc("UpdateProcThreadAttribute")
	attached, _, _ := update.Call(uintptr(unsafe.Pointer(attributes.List())), 0,
		windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, uintptr(t.console), unsafe.Sizeof(t.console), 0, 0)
	if attached == 0 {
		return startFailure
	}
	start := windows.StartupInfoEx{ProcThreadAttributeList: attributes.List()}
	start.Cb = uint32(unsafe.Sizeof(start))
	// The bridge uses redirected standard handles for its JSON protocol.
	// Explicit null handles force console startup to use ConPTY instead of
	// inheriting the bridge pipes on Windows builds affected by terminal#11276.
	start.Flags = windows.STARTF_USESTDHANDLES
	var child windows.ProcessInformation
	if t.stopping() {
		return closed
	}
	if err = windows.CreateProcess(app, cmd, nil, nil, false, windows.EXTENDED_STARTUPINFO_PRESENT,
		nil, dir, &start.StartupInfo, &child); err != nil {
		return startFailure
	}
	t.process = child.Process
	windows.CloseHandle(child.Thread)
	return nil
}

// Drain on a dedicated goroutine through ClosePseudoConsole, including the
// final bytes after shell exit. Older versions of Windows block on close
// while an output pipe is full. No terminal data is logged or persisted.
func (t *localTerminal) drain(dest terminalOutput, finished chan<- struct{}) {
	defer close(finished)
	defer t.output.Close()
	buf := make([]byte, 32<<10)
	defer clear(buf)
	for {
		n, err := t.output.Read(buf)
		if n > 0 {
			_, _ = dest.Write(buf[:n])
		}
		if err != nil {
			return
		}
	}
}

func (e *engine) watchLocalPTY(s *shell, id string) {
	t := s.local
	drained, exited := make(chan struct{}), make(chan struct{})
	go t.drain(terminalOutput{e, localHost, id}, drained)
	go func() {
		windows.WaitForSingleObject(t.process, windows.INFINITE)
		close(exited)
	}()
	expected := false
	select {
	case <-t.stop:
		expected = true
	case <-e.ctx.Done():
		expected = true
	case <-exited:
	case <-drained:
	}
	t.requestStop()
	// Only the processes started in this terminal belong to this job. Close
	// on a natural exit as well to avoid leaving detached children behind.
	windows.CloseHandle(t.job)
	t.input.Close() // Interrupt a blocked pipe write without waiting for s.mu.
	<-exited
	var code uint32
	message := ""
	if !expected && (windows.GetExitCodeProcess(t.process, &code) != nil || code != 0) {
		message = "本机终端已异常退出。"
	}
	windows.CloseHandle(t.process)
	s.mu.Lock()
	windows.ClosePseudoConsole(t.console)
	s.mu.Unlock()
	<-drained
	e.mu.Lock()
	if e.shells[id] == s {
		delete(e.shells, id)
	}
	e.mu.Unlock()
	close(t.done)
	e.emit(obj{"type": "closed", "host": localHost, "session": id, "error": message})
}

func (e *engine) controlLocalPTY(s *shell, q request) error {
	if q.Host != localHost || s != q.boundShell {
		return closed
	}
	t := s.local
	if q.Op == "pty.close" {
		t.requestStop()
		select {
		case <-t.done:
			return nil
		case <-time.After(2 * time.Second):
			return fail("已请求关闭本机终端，正在等待退出。")
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	e.mu.Lock()
	current := e.shells[q.Session] == s
	e.mu.Unlock()
	if !current || e.exiting.Load() || e.ctx.Err() != nil || t.stopping() || s.failed {
		return closed
	}
	switch q.Op {
	case "pty.write":
		timer := time.AfterFunc(35*time.Second, t.requestStop)
		defer timer.Stop()
		err := writeTerminal(t.input, q.Data)
		if err == inputLost {
			t.requestStop()
		}
		return err
	case "pty.resize":
		if !validDimension(q.Cols, q.Rows) {
			return invalid
		}
		if windows.ResizePseudoConsole(t.console, dimensions(q.Cols, q.Rows)) != nil {
			if t.stopping() {
				return closed
			}
			return fail("本机终端尺寸更新失败。")
		}
		return nil
	}
	return invalid
}

func (e *engine) stopLocalTerminalsLocked() []<-chan struct{} {
	var done []<-chan struct{}
	for _, s := range e.shells {
		if s.local != nil {
			s.local.requestStop()
			done = append(done, s.local.done)
		}
	}
	return done
}

func waitLocalTerminals(done []<-chan struct{}) {
	if len(done) == 0 {
		return
	}
	deadline := time.NewTimer(1200 * time.Millisecond)
	defer deadline.Stop()
	for _, ch := range done {
		select {
		case <-ch:
		case <-deadline.C:
			return
		}
	}
}
