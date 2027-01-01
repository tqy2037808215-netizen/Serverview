using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

namespace Serverview {
    // The desktop process is the portable executable itself. Its four private
    // components live in a versioned, per-user cache, never next to a download.
    internal sealed class RuntimeFiles : IDisposable {
        readonly List<FileStream> held = new List<FileStream>();
        public readonly string Folder;
        static readonly string[] names = {
            "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
            "WebView2Loader.dll", "Serverview.Bridge.exe"
        };
        static string Digest(Stream file) {
            using (var hash = SHA256.Create())
                return BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "");
        }
        static string DirectoryAt(string parent, string name) {
            var path = Path.Combine(parent, name);
            Directory.CreateDirectory(path);
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Unsafe component directory");
            return path;
        }
        // Keep a read handle on every validated file, including the SSH
        // helper, until the window closes. Multiple instances can share it.
        static FileStream Verified(string path, string digest, long size) {
            try {
                if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                    throw new IOException("Unsafe component path");
                var input = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
                bool valid = false;
                try {
                    valid = input.Length == size && Digest(input) == digest;
                    return valid ? input : null;
                } finally { if (!valid) input.Dispose(); }
            } catch (FileNotFoundException) { return null; }
        }
        static FileStream Install(string path, ZipArchiveEntry entry) {
            if (entry == null || entry.Length < 1 || entry.Length > 32 * 1024 * 1024)
                throw new InvalidDataException("Invalid component size");
            // The executable pins each member as well as the whole bundle.
            // A valid cache needs no decompression, even on a cold launch.
            string digest=Portable.ComponentHash(entry.FullName);
            var trusted = Verified(path, digest, entry.Length);
            if (trusted != null) return trusted;
            // Keep the atomic staging path shorter than the longest DLL name.
            var temp = Path.Combine(Path.GetDirectoryName(path), Path.GetRandomFileName() + ".tmp");
            bool created = false;
            try {
                using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None)) {
                    created = true;
                    using (var data = entry.Open()) data.CopyTo(stream);
                    stream.Flush(true);
                    stream.Position = 0;
                    if (stream.Length != entry.Length || Digest(stream) != digest)
                        throw new InvalidDataException("Component could not be verified before publication");
                }
                try {
                    if (File.Exists(path)) File.Replace(temp, path, null);
                    else File.Move(temp, path);
                    created = false;
                } catch (IOException) {
                    // Another instance may have published and locked the same
                    // component. It still has to pass our independent check.
                    trusted = Verified(path, digest, entry.Length);
                    if (trusted == null) throw;
                    return trusted;
                }
            } finally {
                if (created) File.Delete(temp);
            }
            trusted = Verified(path, digest, entry.Length);
            if (trusted == null) throw new InvalidDataException("Component changed during activation");
            return trusted;
        }
        public RuntimeFiles(string localData, Stream payload, string expectedHash) {
            if (String.IsNullOrWhiteSpace(localData) || !Path.IsPathRooted(localData) ||
                localData.StartsWith(@"\\") || payload == null || Digest(payload) != expectedHash)
                throw new InvalidDataException("Runtime bundle invalid");
            payload.Position = 0;
            var product = DirectoryAt(localData, "Serverview");
            Folder = DirectoryAt(DirectoryAt(product, "Runtime"), expectedHash.Substring(0, 24));
            try {
                // Serialize the check/repair step, never the lifetime of a
                // window. A crashed creator releases the mutex automatically.
                using (var guard = new Mutex(false, @"Local\Serverview.Runtime." + expectedHash)) {
                    bool locked = false;
                    try {
                        try { locked = guard.WaitOne(15000); }
                        catch (AbandonedMutexException) { locked = true; }
                        if (!locked) throw new IOException("Runtime preparation timeout");
                        using (var archive = new ZipArchive(payload, ZipArchiveMode.Read, true)) {
                            if (archive.Entries.Count != names.Length) throw new InvalidDataException();
                            foreach (var name in names)
                                held.Add(Install(Path.Combine(Folder, name), archive.GetEntry(name)));
                        }
                    } finally { if (locked) guard.ReleaseMutex(); }
                }
            } catch {
                Dispose();
                throw;
            }
        }
        public void Dispose() {
            foreach (var stream in held) stream.Dispose();
            held.Clear();
        }
    }

    internal static partial class Portable {
        internal static string Folder { get; private set; }

        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool SetDefaultDllDirectories(uint flags);

        [STAThread]
        static int Main() {
            try {
                if (!AppDomain.CurrentDomain.IsDefaultAppDomain()) {
                    Folder = AppDomain.CurrentDomain.GetData("component-root") as string;
                    if (String.IsNullOrWhiteSpace(Folder) ||
                        !String.Equals(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar), Folder, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("Unexpected application base");
                    return RunWindow();
                }
                // Avoid probing arbitrary DLLs in the launch/working directory.
                if (!SetDefaultDllDirectories(0x800 | 0x400)) throw new InvalidOperationException();
                if (UpdateInstaller.IsWorker) return UpdateInstaller.RunWorker();
                return SingleInstance.Run(SingleInstance.Name, Launch);
            } catch (SingleInstance.UnavailableException) {
                if (UpdateInstaller.IsStarting) return 2;
                MessageBox.Show("Serverview 已在运行或正在启动，暂时无法切换到已有窗口。请稍后重试，或从任务栏、系统托盘打开。", "Serverview", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 1;
            } catch (Exception) {
                if (UpdateInstaller.IsStarting) return 2;
                MessageBox.Show("无法准备运行组件。请确认程序文件完整，当前 Windows 用户的应用数据目录可写，并安装了 .NET Framework 4.8 和 WebView2。", "Serverview", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 1;
            }
        }
        static int Launch() {
            if (!UpdateInstaller.CanStart()) return UpdateInstaller.IsStarting ? 2 : 0;
            string runningDigest=UpdateFiles.RunningDigest();
            // Do not inherit a debugger wait, pipe or IDE browser flags.
            // This changes only our process and leaves machine policy intact.
            foreach (string variable in new[]{"WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER", "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER", "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"})
                Environment.SetEnvironmentVariable(variable, null, EnvironmentVariableTarget.Process);
            string data = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.Create);
            using (var zip = Assembly.GetExecutingAssembly().GetManifestResourceStream("runtime.zip"))
            using (var files = new RuntimeFiles(data, zip, RuntimeHash)) {
                // The CLR probes the application directory before raising
                // AssemblyResolve. Run the UI in a domain whose sole base is
                // the verified cache, even if the EXE is copied over an old
                // installation or launched with an unrelated working folder.
                var setup = new AppDomainSetup {
                    ApplicationBase = files.Folder, DisallowCodeDownload = true,
                    DisallowBindingRedirects = true, ShadowCopyFiles = "false"
                };
                setup.SetConfigurationBytes(System.Text.Encoding.UTF8.GetBytes("<configuration/>"));
                var ui = AppDomain.CreateDomain("Serverview", null, setup);
                ui.SetData("component-root", files.Folder);
                ui.SetData("running-digest",runningDigest);
                if (UpdateInstaller.IsStarting) ui.SetData("update-startup",UpdateInstaller.Restoring ? "restored" : "new");
                return ui.ExecuteAssembly(typeof(Portable).Assembly.Location, new string[0]);
            }
        }
        [MethodImpl(MethodImplOptions.NoInlining)]
        static int RunWindow() {
            foreach (var assembly in new[] {typeof(CoreWebView2Environment).Assembly, typeof(Microsoft.Web.WebView2.WinForms.WebView2).Assembly}) {
                var expected = Path.Combine(Folder, assembly.GetName().Name + ".dll");
                if (!String.Equals(assembly.Location, expected, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Unexpected WebView assembly location");
            }
            CoreWebView2Environment.SetLoaderDllFolderPath(Folder);
            return Workbench.RunDesktop();
        }
    }
}
