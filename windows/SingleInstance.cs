using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Windows.Forms;

namespace Serverview {
    // The portable entry point owns the mutex across runtime preparation,
    // the UI AppDomain and teardown. All copies share one user/session key.
    internal static class SingleInstance {
        internal static string Name {
            get {
                using (var user = WindowsIdentity.GetCurrent())
                    return "Serverview.Workbench." + user.User.Value;
            }
        }

        internal sealed class UnavailableException : Exception {}

        internal static int Run(string name, Func<int> start) {
            var elapsed = Stopwatch.StartNew();
            using (var gate = new Mutex(false, @"Local\" + name)) {
                int delay = 0;
                while (true) {
                    bool owns;
                    try { owns = gate.WaitOne(delay); }
                    catch (AbandonedMutexException) { owns = true; }
                    if (owns) {
                        try { return start(); }
                        finally { gate.ReleaseMutex(); }
                    }
                    // A cold start may still be checking the runtime. A closing
                    // window declines the request so this launch takes its place.
                    if (TryActivate(name)) return 0;
                    if (elapsed.ElapsedMilliseconds >= 20000) throw new UnavailableException();
                    delay = 80;
                }
            }
        }

        // Address one message-only window. No broadcast, command line, path,
        // credentials or executable content passes between processes.
        static readonly IntPtr MessageParent = new IntPtr(-3); // HWND_MESSAGE
        const int ActivateMessage = 0x8000 + 194;
        const uint AbortIfHung = 2, ErrorOnExit = 32;

        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string windowClass, string caption);
        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
        [DllImport("user32.dll")]
        static extern bool AllowSetForegroundWindow(uint process);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        static extern IntPtr SendMessageTimeout(IntPtr window, int msg, IntPtr w, IntPtr l,
            uint flags, uint milliseconds, out IntPtr result);

        static bool TryActivate(string name) {
            var receiver = FindWindowEx(MessageParent, IntPtr.Zero, null, name);
            if (receiver == IntPtr.Zero) return false;
            uint pid;
            if (GetWindowThreadProcessId(receiver, out pid) == 0 || pid == 0) return false;
            AllowSetForegroundWindow(pid);
            IntPtr result;
            return SendMessageTimeout(receiver, ActivateMessage, IntPtr.Zero, IntPtr.Zero,
                AbortIfHung | ErrorOnExit, 1500, out result) != IntPtr.Zero && result == new IntPtr(1);
        }

        internal sealed class Listener : NativeWindow, IDisposable {
            readonly Func<bool> activate;
            internal Listener(string name, Func<bool> activate) {
                this.activate = activate;
                CreateHandle(new CreateParams { Parent = MessageParent, Caption = name });
            }
            protected override void WndProc(ref Message m) {
                if (m.Msg == ActivateMessage) {
                    m.Result = activate() ? new IntPtr(1) : IntPtr.Zero;
                    return;
                }
                base.WndProc(ref m);
            }
            public void Dispose() { DestroyHandle(); }
        }
    }
}
