using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Serverview {
    // A verified copy of the CURRENT program waits for the parent to exit.
    // It derives its target from the actual parent of the redirected pipe.
    // No command-line path, script, shell association or elevated process.
    internal sealed class UpdateInstaller : IDisposable {
        const string Worker = "--sv-apply-update";
        const string Start = "--sv-update-start";
        const string Restore = "--sv-update-restore";
        const string Failure = "无法启动已验证的更新助手。请退出其他副本后重试，或在发布页手动下载。";
        static string GateName { get { return @"Local\" + SingleInstance.Name + ".Upgrade"; } }
        static string Argument {
            get {
                if (!AppDomain.CurrentDomain.IsDefaultAppDomain()) {
                    var stage=AppDomain.CurrentDomain.GetData("update-startup") as string;
                    return stage=="restored" ? Restore : stage=="new" ? Start : "";
                }
                var args = Environment.GetCommandLineArgs();
                return args.Length == 2 ? args[1] : "";
            }
        }
        internal static bool IsWorker { get { return Argument == Worker; } }
        internal static bool IsStarting { get { return Argument == Start || Argument == Restore; } }
        internal static bool Restoring { get { return Argument == Restore; } }

        [DllImport("kernel32.dll")]
        static extern IntPtr GetStdHandle(int n);
        [DllImport("kernel32.dll",SetLastError=true)]
        static extern bool GetNamedPipeServerProcessId(IntPtr pipe,out uint id);

        static Process Parent() {
            uint sender,receiver;
            if (!GetNamedPipeServerProcessId(GetStdHandle(-10),out sender) ||
                !GetNamedPipeServerProcessId(GetStdHandle(-11),out receiver) || sender!=receiver || sender==0)
                throw new InvalidDataException();
            var p = Process.GetProcessById((int)sender);
            try {
                using (var self = Process.GetCurrentProcess()) {
                    if (p.Id==self.Id || p.SessionId!=self.SessionId || p.HasExited ||
                        p.StartTime>self.StartTime) throw new InvalidDataException();
                }
                return p;
            } catch { p.Dispose(); throw; }
        }
        static string HelperId(string image) {
            if (!String.Equals(Path.GetDirectoryName(image),UpdateFiles.Cache,StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException();
            var match = Regex.Match(Path.GetFileName(image),@"\Asv-update-([0-9a-f]{32})\.exe\z");
            if (!match.Success) throw new InvalidDataException();
            return match.Groups[1].Value;
        }
        // SingleInstance only arbitrates normal workbench processes. Keep other
        // launches from overtaking the install between shutdown and new startup.
        internal static bool CanStart() {
            Mutex gate;
            bool running = Mutex.TryOpenExisting(GateName,out gate);
            if (gate!=null) gate.Dispose();
            if (!IsStarting) return !running;
            if (!running) return false;
            using (var parent = Parent()) HelperId(parent.MainModule.FileName);
            return true;
        }

        static Process Spawn(string executable,string mode) {
            var info = new ProcessStartInfo {
                UseShellExecute=false, CreateNoWindow=true, FileName=executable,
                Arguments=mode, WorkingDirectory=Path.GetDirectoryName(executable),
                RedirectStandardInput=true, RedirectStandardOutput=true
            };
            return Process.Start(info);
        }
        static void Send(Process process,string line) {
            process.StandardInput.WriteLine(line);
            process.StandardInput.Flush();
        }
        static bool WaitLine(Process process,string line,int ms) {
            var read = process.StandardOutput.ReadLineAsync();
            return read.Wait(ms) && read.Result==line;
        }
        static string ReadLine(int ms) {
            var read = Task.Run(delegate { return Console.ReadLine(); });
            if (!read.Wait(ms) || read.Result==null || read.Result.Length>256) throw new InvalidDataException();
            return read.Result;
        }
        static void Respond(string status) {
            Console.Out.WriteLine(status);
            Console.Out.Flush();
        }

        readonly string helper;
        Process worker;
        bool committed;
        UpdateInstaller(string path) { helper=path; }
        internal static UpdateInstaller Prepare(UpdatePackage package) {
            if (package==null) throw new UpdateFailure("请先下载更新。");
            var offer = package.Offer;
            string id = Guid.NewGuid().ToString("N");
            string helper = Path.Combine(UpdateFiles.Cache,"sv-update-"+id+".exe");
            string target = UpdateFiles.Executable;
            string dir = Path.GetDirectoryName(target);
            UpdateFiles.RequireDirectory(dir);
            if (!target.EndsWith(".exe",StringComparison.OrdinalIgnoreCase) ||
                (File.GetAttributes(target)&FileAttributes.ReadOnly)!=0 || dir.Length>195)
                throw new UpdateFailure(UpdateFiles.NotWritable);
            string currentHash=AppDomain.CurrentDomain.GetData("running-digest") as string;
            if (String.IsNullOrEmpty(currentHash)) throw new UpdateFailure(UpdateFiles.NotWritable);
            using (var self = UpdateFiles.Match(target,currentHash)) {
                UpdateFiles.CopyNew(self,helper);
            }
            var install = new UpdateInstaller(helper);
            try {
                using (UpdateFiles.Match(helper,currentHash)) install.worker=Spawn(helper,Worker);
                string source = Path.GetFileName(package.FileName);
                Send(install.worker,String.Join("|",source,offer.Version.ToString(3),offer.Size.ToString(System.Globalization.CultureInfo.InvariantCulture),offer.Digest));
                if (!WaitLine(install.worker,"PREPARED",18000)) throw new UpdateFailure(UpdateFiles.NotWritable);
                return install;
            } catch {
                install.Dispose();
                throw;
            }
        }
        internal void Commit() {
            if (worker==null || worker.HasExited) throw new UpdateFailure(Failure);
            Send(worker,"COMMIT");
            committed = true;
        }
        public void Dispose() {
            var process=worker;
            worker=null;
            if (process==null) {
                if (!committed) UpdateFiles.Discard(helper);
                return;
            }
            if (committed) { process.Dispose(); return; }
            try { process.StandardInput.Close(); } catch {}
            Task.Run(delegate {
                using (process) {
                    try { if (process.WaitForExit(20000)) UpdateFiles.Discard(helper); } catch {}
                }
            });
        }

        // Runs only in the private helper. A failed or abandoned confirmation
        // cannot publish anything, even if the old workbench exits unexpectedly.
        internal static int RunWorker() {
            try {
                string id = HelperId(UpdateFiles.Executable);
                using (var parent = Parent()) {
                    string image=parent.MainModule.FileName;
                    string dir=Path.GetDirectoryName(image);
                    if (!image.EndsWith(".exe",StringComparison.OrdinalIgnoreCase) ||
                        String.Equals(dir,UpdateFiles.Cache,StringComparison.OrdinalIgnoreCase)) return 2;
                    string original;
                    using (var self=UpdateFiles.OpenRead(UpdateFiles.Executable)) original=UpdateFiles.Digest(self);
                    using (UpdateFiles.Match(image,original)) {}
                    var fields=ReadLine(15000).Split('|');
                    if (fields.Length!=4 || !Regex.IsMatch(fields[0],@"\Asv-load-[0-9a-f]{32}\.part\z") ||
                        !Regex.IsMatch(fields[3],@"\A[0-9a-fA-F]{64}\z")) return 2;
                    var offer=new UpdateOffer { Version=new Version(fields[1]),
                        Size=Int64.Parse(fields[2],System.Globalization.CultureInfo.InvariantCulture), Digest=fields[3] };
                    string source=Path.Combine(UpdateFiles.Cache,fields[0]);
                    bool created;
                    using (var gate=new Mutex(true,GateName,out created)) {
                        if (!created) return 2;
                        try {
                            using (UpdateFiles.HoldDirectory(dir)) {
                                return ChangeVersion(parent,image,id,source,offer,original);
                            }
                        } finally { gate.ReleaseMutex(); }
                    }
                }
            } catch { return 2; }
        }

        static int ChangeVersion(Process parent,string image,string id,string source,UpdateOffer offer,string original) {
            string prefix=Path.Combine(Path.GetDirectoryName(image),".serverview-"+id);
            string candidate=prefix+".next", backup=prefix+".bak";
            if (File.Exists(backup) || Directory.Exists(backup)) return 2;
            using (var data=UpdateFiles.Verified(source,offer)) UpdateFiles.CopyNew(data,candidate);
            bool takeover=false;
            try {
                using (UpdateFiles.Verified(candidate,offer)) {
                    Respond("PREPARED");
                    if (ReadLine(30000)!="COMMIT") return 2;
                }
                if (!parent.WaitForExit(45000)) return 2;
                takeover=true;
                ReplaceChecked(candidate,offer.Digest,image,original,backup);
                var result=LaunchAndWait(image,offer.Digest,Start);
                if (result==Startup.Started) {
                    DiscardIfUnchanged(backup,original);
                    return 0;
                }
                if (result==Startup.Unconfirmed) {
                    ReportRecovery(backup);
                    return 3;
                }
            } catch {
                if (!takeover) return 2;
            } finally { DiscardIfUnchanged(candidate,offer.Digest); }

            // Respect unrelated changes even on a failed Windows ReplaceFile.
            // Only our exact candidate can ever be replaced during rollback.
            try {
                if (!File.Exists(image)) {
                    using (UpdateFiles.Match(backup,original,true)) File.Move(backup,image);
                } else if (!Matches(image,original)) {
                    ReplaceChecked(backup,original,image,offer.Digest,null);
                }
                if (LaunchAndWait(image,original,Restore)==Startup.Started) {
                    DiscardIfUnchanged(backup,original);
                    return 1;
                }
            } catch {}
            ReportRecovery(backup);
            return 3;
        }

        static bool Matches(string file,string hash) {
            try { using (UpdateFiles.Match(file,hash)) return true; } catch { return false; }
        }
        static void DiscardIfUnchanged(string path,string hash) {
            if (Matches(path,hash)) UpdateFiles.Discard(path);
        }
        static void ReplaceChecked(string from,string sourceHash,string to,string targetHash,string backup) {
            for (int retry=0;;retry++) {
                try {
                    if (backup!=null && (File.Exists(backup) || Directory.Exists(backup))) throw new InvalidDataException();
                    // ReplaceFileW opens the replacement with exclusive access. Keep the
                    // destination protected, but release the checked source just before
                    // the call. LaunchAndWait pins and verifies the installed bytes again.
                    using (UpdateFiles.Match(to,targetHash,true)) {
                        using (UpdateFiles.Match(from,sourceHash)) {}
                        File.Replace(from,to,backup,false);
                    }
                    return;
                } catch (IOException) {
                    if (retry>=12 || !File.Exists(from) || !File.Exists(to)) throw;
                    Thread.Sleep(180);
                }
            }
        }
        static void ReportRecovery(string backup) {
            var text="未能确认更新完成。请先检查程序是否正在运行。";
            if (File.Exists(backup)) text+="\n旧版备份已保留在\n"+UpdateFiles.DisplayPath(backup);
            text+="\n如无法启动，请从项目的 GitHub 发布页重新下载。";
            MessageBox.Show(text,"Serverview 更新恢复",MessageBoxButtons.OK,MessageBoxIcon.Warning);
        }

        enum Startup { Started, Failed, Unconfirmed }
        static Startup LaunchAndWait(string target,string hash,string mode) {
            Process next;
            using (UpdateFiles.Match(target,hash)) next=Spawn(target,mode);
            using (next) {
                try {
                    if (WaitLine(next,"READY",55000)) {
                        Send(next,"RUN");
                        if (WaitLine(next,"RUNNING",8000)) return Startup.Started;
                    }
                } catch {}
                // Never terminate an unconfirmed process or replace a live file.
                try { next.StandardInput.Close(); } catch {}
                return next.WaitForExit(12000) ? Startup.Failed : Startup.Unconfirmed;
            }
        }
        // Runs only after the new page, window and native transport are ready.
        internal static bool ConfirmStartup() {
            try {
                Respond("READY");
                if (ReadLine(12000)!="RUN") return false;
                ReleaseHelperOnExit();
                return true;
            } catch { return false; }
        }
        // Only the final UI-thread readiness check can release the old backup.
        internal static void CommitStartup() { Respond("RUNNING"); }
        static void ReleaseHelperOnExit() {
            try {
                var parent=Parent();
                string path, digest;
                try {
                    path=parent.MainModule.FileName;
                    HelperId(path);
                    using (var stream=UpdateFiles.OpenRead(path)) digest=UpdateFiles.Digest(stream);
                } catch { parent.Dispose(); return; }
                Task.Run(delegate {
                    using (parent) {
                        try { if (parent.WaitForExit(15000)) DiscardIfUnchanged(path,digest); }
                        catch { /* A later cache sweep can retry. */ }
                    }
                });
            } catch { /* Never abort an upgrade for cache maintenance. */ }
        }
    }
}
