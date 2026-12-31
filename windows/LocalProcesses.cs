using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Serverview {
    // Only these short, fixed messages may leave the native process.
    internal sealed class LocalProcessException : Exception {
        internal LocalProcessException(string message) : base(message) {}
    }

    // A workspace owns one registry. Neither the image path nor the Windows
    // identifiers on the private side of this boundary are serialized.
    internal sealed class LocalProcesses {
        const string Changed = "进程或所用 GPU 已变化，请刷新后重新确认。";
        const string Unknown = "无法核实 Windows 进程身份。";
        const string Unavailable = "无法重新核对 GPU 计算进程，请刷新后重试。";
        const int ConfirmationMs = 20000;
        const int MaxRows = 1024;
        readonly object gate = new object();
        Dictionary<int, Grant> latest = new Dictionary<int, Grant>();
        Confirmation pending;
        long generation;
        int operation;

        internal sealed class Entry {
            internal int Gpu, Pid;
            internal string Name;
            internal double? Memory;
        }
        internal sealed class Listing {
            internal readonly List<Entry> Rows = new List<Entry>();
            internal readonly Dictionary<int, SortedDictionary<int,string>> Devices =
                new Dictionary<int, SortedDictionary<int,string>>();
            internal bool Incomplete, Ambiguous;
        }
        static bool Positive(string text, out int value) {
            return Int32.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out value) && value > 0;
        }
        internal static string ShortName(string image) {
            if (String.IsNullOrWhiteSpace(image)) return null;
            if (image.StartsWith("[",StringComparison.Ordinal) ||
                String.Equals(image,"N/A",StringComparison.OrdinalIgnoreCase)) return null;
            // The driver should send a single image, never a command line.
            // Check BEFORE removing directories: an argument can itself
            // contain a path or end in .exe. Do not expose that argument.
            for (int i=0; i<image.Length; i++) {
                char ch=image[i];
                if (Char.IsControl(ch) || ch=='"' || ch=='=' || ch=='|' || ch==';') return null;
                if (!Char.IsWhiteSpace(ch)) continue;
                if (i>=4 && String.Compare(image,i-4,".exe",0,4,StringComparison.OrdinalIgnoreCase)==0)
                    return null;
                if (i+1<image.Length && (image[i+1]=='-' || image[i+1]=='/' || image[i+1]=='\\')) return null;
                if (i+2<image.Length && image[i+2]==':') return null;
            }
            int cut = Math.Max(image.LastIndexOf('\\'), image.LastIndexOf('/'));
            string name = image.Substring(cut + 1).Trim();
            if (!LocalSampler.DisplayName(name) || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                name == "." || name == ".." || name.IndexOf('\uFFFD') >= 0 ||
                name.StartsWith("[", StringComparison.Ordinal) ||
                name.Contains(" ") && !name.EndsWith(".exe",StringComparison.OrdinalIgnoreCase)) return null;
            return name;
        }
        internal static Listing Parse(string cards, string tasks, bool names) {
            if (cards == null || tasks == null) return null;
            var map = new Dictionary<string,int>(StringComparer.OrdinalIgnoreCase);
            var indices = new HashSet<int>();
            var result = new Listing();
            using (var input = new StringReader(cards)) {
                string line;
                while ((line = input.ReadLine()) != null) {
                    if (String.IsNullOrWhiteSpace(line)) continue;
                    string[] fields = LocalSampler.GpuFields(line, 2);
                    int gpu;
                    if (fields == null || !Int32.TryParse(fields[0],NumberStyles.None,CultureInfo.InvariantCulture,out gpu) ||
                        gpu < 0 || gpu > 65535 || !indices.Add(gpu) || map.ContainsKey(fields[1]) ||
                        !fields[1].StartsWith("GPU-",StringComparison.Ordinal) || fields[1].Length > 100) return null;
                    Guid uuid;
                    // Short or opaque IDs can still describe display data. They
                    // are insufficient to prove a card identity for a write.
                    if (!Guid.TryParseExact(fields[1].Substring(4),"D",out uuid) || uuid == Guid.Empty)
                        result.Ambiguous = true;
                    map.Add(fields[1],gpu);
                }
            }
            if (map.Count == 0) return null;
            using (var input = new StringReader(tasks)) {
                string line;
                while ((line = input.ReadLine()) != null) {
                    if (String.IsNullOrWhiteSpace(line)) continue;
                    if (result.Rows.Count >= MaxRows) { result.Incomplete = true; break; }
                    string[] fields = LocalSampler.GpuFields(line, names ? 4 : 3);
                    int gpu, pid;
                    if (fields == null || !map.TryGetValue(fields[0],out gpu) || !Positive(fields[1],out pid)) {
                        result.Incomplete = true;
                        continue;
                    }
                    SortedDictionary<int,string> devices;
                    if (!result.Devices.TryGetValue(pid,out devices))
                        result.Devices.Add(pid, devices = new SortedDictionary<int,string>());
                    if (devices.ContainsKey(gpu)) { result.Incomplete = true; continue; }
                    devices.Add(gpu,fields[0]);
                    result.Rows.Add(new Entry { Gpu=gpu, Pid=pid, Memory=LocalSampler.Number(fields[2],Double.MaxValue),
                        Name=names ? ShortName(fields[3]) : null });
                }
            }
            return result;
        }

        internal sealed class Account {
            internal string Sid;
            internal long Logon;
            internal int Session;
            internal bool Interactive, Standard;
        }
        internal sealed class Facts {
            internal int Pid;
            internal int? Parent;
            internal long Created;
            internal string Image, User, Reason, State;
            internal double? Memory, Cpu, Elapsed;
            internal bool Critical, Protected, Client, Verified;
            internal readonly Account Owner = new Account();
            internal bool Same(Facts next) {
                return next != null && Reason == null && next.Reason == null && Verified && next.Verified &&
                    Pid == next.Pid && Created == next.Created && Parent == next.Parent && User == next.User &&
                    !next.Critical && !next.Protected && !next.Client && next.Owner.Standard && next.Owner.Interactive &&
                    String.Equals(Image,next.Image,StringComparison.Ordinal) &&
                    Owner.Sid == next.Owner.Sid && Owner.Session == next.Owner.Session && Owner.Logon == next.Owner.Logon;
            }
        }
        internal sealed class Grant {
            internal readonly Facts Process;
            internal readonly SortedDictionary<int,string> Devices;
            internal readonly string Identity = Guid.NewGuid().ToString("N");
            readonly long observed = Stopwatch.GetTimestamp();
            internal Grant(Facts process, SortedDictionary<int,string> devices) {
                Process = process;
                Devices = devices;
            }
            internal bool Matches(string key, int pid, int gpu) {
                long age = Stopwatch.GetTimestamp() - observed;
                return age >= 0 && age < 45 * Stopwatch.Frequency && Identity == key &&
                    Process.Pid == pid && Devices.ContainsKey(gpu);
            }
            internal bool SameDevices(Listing next) {
                SortedDictionary<int,string> devices;
                if (next == null || next.Incomplete || next.Ambiguous ||
                    !next.Devices.TryGetValue(Process.Pid,out devices) || devices.Count != Devices.Count) return false;
                foreach (var pair in Devices) {
                    string uuid;
                    if (!devices.TryGetValue(pair.Key,out uuid) ||
                        !String.Equals(uuid,pair.Value,StringComparison.OrdinalIgnoreCase)) return false;
                }
                return true;
            }
        }
        internal sealed class Confirmation {
            internal readonly string Token = Guid.NewGuid().ToString("N");
            internal readonly Grant Target;
            internal readonly int Gpu;
            readonly long issued = Stopwatch.GetTimestamp();
            int consumed;
            internal Confirmation(Grant target, int gpu) { Target=target; Gpu=gpu; }
            internal bool Fresh(long now) {
                return now >= issued && now - issued < Stopwatch.Frequency * (ConfirmationMs/1000);
            }
            internal bool Take(Grant target,int gpu,string token) {
                return Token == token && Interlocked.Exchange(ref consumed,1) == 0 &&
                    Target == target && Gpu == gpu && Fresh(Stopwatch.GetTimestamp());
            }
        }

        internal void Invalidate() {
            lock (gate) { generation++; latest.Clear(); pending=null; }
        }
        internal void CancelConfirmation() { lock (gate) { generation++; pending=null; } }
        static void RequireValid(Func<bool> valid) {
            if (valid == null || !valid()) throw new LocalProcessException("本机监控已变化，请重新确认。");
        }
        Grant Current(string identity,int pid,int gpu) {
            Grant grant;
            if (identity == null || identity.Length != 32 || !latest.TryGetValue(pid,out grant) ||
                !grant.Matches(identity,pid,gpu)) throw new LocalProcessException(Changed);
            return grant;
        }
        internal object Snapshot(long at,string cards,string tasks,bool names,Func<bool> cancelled) {
            if (cancelled()) throw new ObjectDisposedException("LocalSampler");
            var listing = Parse(cards,tasks,names);
            var records = new List<object>();
            var grants = new Dictionary<int,Grant>();
            if (listing == null) {
                Invalidate();
                return new { at, status="unavailable", rows=records.ToArray() };
            }
            bool partial = listing.Incomplete;
            var resolved = new Dictionary<int,Facts>();
            Native.Current current = null;
            if (listing.Rows.Count != 0) {
                try { current=Native.Caller(); }
                catch (Exception) { /* Keep display data, with no permission to act. */ }
            }
            foreach (var item in listing.Rows) {
                if (cancelled()) throw new ObjectDisposedException("LocalSampler");
                Facts facts;
                if (!resolved.TryGetValue(item.Pid,out facts)) {
                    try { facts = Native.Describe(item.Pid,at,current); }
                    catch (Exception) { facts=new Facts { Reason=Unknown, State="不可用" }; }
                    resolved.Add(item.Pid,facts);
                    if (facts.Verified && facts.Reason == null && !listing.Incomplete && !listing.Ambiguous)
                        grants.Add(item.Pid,new Grant(facts,listing.Devices[item.Pid]));
                }
                string name = ShortName(facts.Image) ?? item.Name;
                if (name == null || facts.User == null || !item.Memory.HasValue) partial=true;
                Grant grant;
                bool allowed = grants.TryGetValue(item.Pid,out grant);
                records.Add(new {
                    gpu=item.Gpu, pid=item.Pid, usedMiB=item.Memory, name, user=facts.User,
                    identity=allowed ? grant.Identity : null,
                    reason=allowed ? null : facts.Reason ?? "GPU 清单无法完整核对。",
                    state=facts.State, parentPid=facts.Parent, memoryMiB=facts.Memory,
                    elapsedSec=facts.Elapsed, cpuSeconds=facts.Cpu
                });
            }
            lock (gate) {
                if (cancelled()) throw new ObjectDisposedException("LocalSampler");
                generation++;
                latest=grants;
                pending=null;
            }
            return new { at, status=partial ? "partial" : "ok", rows=records.ToArray() };
        }

        // Recheck driver membership on a separate, short-lived sampler. Its
        // cancellation and its tracked child never touch the UI's reader.
        static void VerifyDevices(Grant target,Func<bool> valid) {
            using (var probe = new LocalSampler()) {
                string issue;
                RequireValid(valid);
                string cards = probe.ComputeCards(out issue);
                if (cards == null) throw new LocalProcessException(Unavailable);
                RequireValid(valid);
                string tasks = probe.ComputeTasks(false,out issue);
                var listing = Parse(cards,tasks,false);
                if (listing == null || listing.Incomplete || listing.Ambiguous)
                    throw new LocalProcessException(Unavailable);
                if (!target.SameDevices(listing)) throw new LocalProcessException(Changed);
            }
        }
        public object Prepare(string identity,int pid,int gpu,Func<bool> valid) {
            return Review(identity,pid,gpu,null,false,valid);
        }
        public object Terminate(string identity,int pid,int gpu,string token,Func<bool> valid) {
            return Review(identity,pid,gpu,token,true,valid);
        }
        object Review(string identity,int pid,int gpu,string token,bool commit,Func<bool> valid) {
            if (Interlocked.CompareExchange(ref operation,1,0) != 0)
                throw new LocalProcessException("正在核对进程，请稍后重试。");
            bool requested=false;
            try {
                Grant target;
                Confirmation confirmation;
                long request;
                RequireValid(valid);
                lock (gate) {
                    request=generation;
                    target=Current(identity,pid,gpu);
                    confirmation=pending;
                    if (commit && (confirmation == null || !confirmation.Take(target,gpu,token)))
                        throw new LocalProcessException("确认已失效，请重新选择进程。");
                    pending=null;
                }
                RequireValid(valid);
                using (var handle=Native.Open(pid,commit)) {
                    if (handle.IsInvalid) {
                        if (Marshal.GetLastWin32Error()==87) return Gone(commit);
                        throw new LocalProcessException("没有权限访问或结束该进程。");
                    }
                    // The same kernel handle spans BOTH identity checks, the
                    // compute query, the final operation and acknowledgement.
                    var caller=Native.Caller();
                    if (Native.Exited(handle)) return Gone(commit);
                    if (!target.Process.Same(Native.Inspect(handle,pid,caller)))
                        throw new LocalProcessException(Changed);
                    VerifyDevices(target,valid);
                    if (Native.Exited(handle)) return Gone(commit);
                    if (!target.Process.Same(Native.Inspect(handle,pid,caller)))
                        throw new LocalProcessException(Changed);
                    lock (gate) {
                        if (request!=generation || Current(identity,pid,gpu) != target) throw new LocalProcessException(Changed);
                        RequireValid(valid);
                        if (!commit) {
                            pending=new Confirmation(target,gpu);
                            return new { token=pending.Token,pid,gpu,user=target.Process.User,
                                name=ShortName(target.Process.Image),devices=new List<int>(target.Devices.Keys).ToArray(),
                                expiresInMs=ConfirmationMs };
                        }
                        if (!confirmation.Fresh(Stopwatch.GetTimestamp())) throw new LocalProcessException("确认已超时，请重新选择进程。");
                        if (Native.Exited(handle)) return Gone(true);
                        requested=true;
                        if (!Native.RequestExit(handle)) {
                            requested=false;
                            if (Native.Exited(handle)) return Gone(true);
                            throw new LocalProcessException("Windows 未允许结束该进程。");
                        }
                        latest.Remove(pid);
                    }
                    return new { state=Native.Acknowledge(handle) };
                }
            } catch (LocalProcessException) { throw; }
            catch (Exception) {
                if (requested) return new { state="uncertain" };
                throw new LocalProcessException(Unknown);
            } finally { Interlocked.Exchange(ref operation,0); }
        }
        static object Gone(bool commit) {
            if (!commit) throw new LocalProcessException("该进程已退出，请刷新。");
            return new { state="gone" };
        }

        internal static string Blocked(Facts item,Account current,string windows) {
            if (item.Pid <= 4 || item.Critical || item.Protected) return "系统或受保护进程。";
            if (item.Owner.Sid=="S-1-5-18" || item.Owner.Sid=="S-1-5-19" || item.Owner.Sid=="S-1-5-20")
                return "不允许操作系统服务。";
            if (item.Client) return "工作台或其子进程。";
            if (current == null || current.Session <= 0 || current.Logon == 0 || String.IsNullOrEmpty(current.Sid) ||
                !item.Verified || item.Created <= 0 || !item.Parent.HasValue || item.Parent.Value <= 0) return Unknown;
            if (item.Owner.Sid != current.Sid) return "仅可操作当前 Windows 用户的进程。";
            if (item.Owner.Session != current.Session || item.Owner.Logon != current.Logon)
                return "进程属于其他登录会话。";
            if (!item.Owner.Interactive || !current.Interactive) return "不允许操作后台服务。";
            if (!item.Owner.Standard) return "不允许操作提权或特殊权限进程。";
            if (String.IsNullOrWhiteSpace(item.User) || !LocalSampler.DisplayName(item.User)) return Unknown;
            string image=item.Image, name=ShortName(image);
            if (name == null || String.IsNullOrEmpty(windows) || image.Length<4 || image[1]!=':' || image[2]!='\\' ||
                image.IndexOf(':',2)>=0 || !String.Equals(Path.GetFullPath(image),image,StringComparison.Ordinal) ||
                !name.EndsWith(".exe",StringComparison.OrdinalIgnoreCase)) return Unknown;
            if (image.StartsWith(windows.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase) ||
                image.IndexOf(@"\WindowsApps\",StringComparison.OrdinalIgnoreCase)>=0 ||
                name.StartsWith("Serverview",StringComparison.OrdinalIgnoreCase)) return "系统或工作台进程。";
            switch (name.ToLowerInvariant()) {
                case "msedgewebview2.exe": case "nvidia-smi.exe": case "nvcontainer.exe":
                case "winlogon.exe": case "csrss.exe": case "system.exe": case "services.exe":
                case "explorer.exe": case "wininit.exe": case "smss.exe": case "lsass.exe":
                case "dwm.exe": case "svchost.exe": case "taskhostw.exe": case "conhost.exe":
                    return "系统或工作台进程。";
            }
            return null;
        }

        // Obtain metadata only for reported compute PIDs. For a newer task
        // the parent chain is checked by PID and birth time without reading
        // any ancestor's command line, token, image or environment.
        static class Native {
            const uint Query = 0x1000, Synchronize = 0x100000, EndProcess = 1;
            const uint WaitSignalled = 0, WaitTimeout = 258;
            const long Epoch = 116444736000000000L;
            internal sealed class Handle : SafeHandleZeroOrMinusOneIsInvalid {
                public Handle() : base(true) {}
                protected override bool ReleaseHandle() { return CloseHandle(handle); }
            }
            [StructLayout(LayoutKind.Sequential)]
            struct BasicInfo {
                public int Status;
                public IntPtr Peb, Affinity;
                public int Priority;
                public IntPtr Pid, Parent;
            }
            [StructLayout(LayoutKind.Sequential)]
            struct MemoryInfo {
                public uint Size, Faults;
                public UIntPtr PeakWorkingSet, WorkingSet, PeakPaged, Paged, PeakNonPaged, NonPaged, Pagefile, PeakPagefile;
            }
            internal sealed class Current {
                internal int Pid;
                internal long Created;
                internal string Name, Windows;
                internal readonly Account Owner=new Account();
            }

            [DllImport("kernel32.dll",SetLastError=true)]
            static extern Handle OpenProcess(uint access,bool inherit,int pid);
            [DllImport("kernel32.dll")]
            static extern bool CloseHandle(IntPtr value);
            [DllImport("kernel32.dll")]
            static extern int GetCurrentProcessId();
            [DllImport("kernel32.dll")]
            static extern bool GetProcessTimes(Handle process,out long start,out long exit,out long kernel,out long user);
            [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
            static extern bool QueryFullProcessImageName(Handle process,uint flags,StringBuilder image,ref int size);
            [DllImport("kernel32.dll")]
            static extern bool K32GetProcessMemoryInfo(Handle process,ref MemoryInfo data,uint length);
            [DllImport("kernel32.dll")]
            static extern bool IsProcessCritical(Handle process,out bool critical);
            [DllImport("kernel32.dll")]
            static extern bool GetProcessInformation(Handle process,int kind,out uint value,int size);
            [DllImport("ntdll.dll")]
            static extern int NtQueryInformationProcess(Handle process,int kind,out BasicInfo info,int size,out int written);
            [DllImport("advapi32.dll")]
            static extern bool OpenProcessToken(Handle process,uint rights,out IntPtr token);
            [DllImport("advapi32.dll")]
            static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr data,int length,out int written);
            [DllImport("kernel32.dll")]
            static extern uint WaitForSingleObject(Handle process,uint timeout);
            [DllImport("kernel32.dll")]
            static extern bool TerminateProcess(Handle process,uint code);

            internal static Handle Open(int pid,bool commit) {
                return OpenProcess(Query | Synchronize | (commit ? EndProcess : 0),false,pid);
            }
            internal static bool Exited(Handle handle) {
                switch (WaitForSingleObject(handle,0)) {
                    case WaitSignalled: return true;
                    case WaitTimeout: return false;
                    default: throw new LocalProcessException(Unknown);
                }
            }
            internal static bool RequestExit(Handle handle) { return TerminateProcess(handle,1); }
            internal static string Acknowledge(Handle handle) {
                switch (WaitForSingleObject(handle,800)) {
                    case WaitSignalled: return "exited";
                    case WaitTimeout: return "sent";
                    default: return "uncertain";
                }
            }
            static int? Parent(Handle handle,int expected) {
                BasicInfo info;
                int size=Marshal.SizeOf(typeof(BasicInfo)), written;
                if (NtQueryInformationProcess(handle,0,out info,size,out written)!=0 || written<size ||
                    info.Pid.ToInt64()!=expected || info.Parent.ToInt64()<=0 || info.Parent.ToInt64()>Int32.MaxValue)
                    return null;
                return info.Parent.ToInt32();
            }
            static bool? Independent(Facts item,Current client) {
                if (item.Pid==client.Pid) return false;
                if (!item.Parent.HasValue || client.Created<=0) return null;
                long created=item.Created;
                int parent=item.Parent.Value;
                for (int depth=0; depth<32; depth++) {
                    if (parent==client.Pid) return false;
                    if (created<client.Created) return true;
                    using (var handle=OpenProcess(Query,false,parent)) {
                        long prior,exit,kernel,user;
                        if (handle.IsInvalid || !GetProcessTimes(handle,out prior,out exit,out kernel,out user) ||
                            prior<=0 || prior>=created) return null;
                        if (prior<client.Created) return true;
                        int? next=Parent(handle,parent);
                        if (!next.HasValue) return null;
                        created=prior;
                        parent=next.Value;
                    }
                }
                return null;
            }
            static bool ReadAccount(Handle process,Account owner) {
                IntPtr token;
                if (!OpenProcessToken(process,8,out token)) return false; // TOKEN_QUERY only
                try {
                    using (var identity=new WindowsIdentity(token)) {
                        // Reading SID values avoids account translation and domain lookups.
                        if (identity.User==null) return false;
                        owner.Sid=identity.User.Value;
                        bool interactive=false, service=false;
                        foreach (var group in identity.Groups) {
                            if (group.Value=="S-1-5-4" || group.Value=="S-1-5-14") interactive=true;
                            if (group.Value=="S-1-5-6" || group.Value.StartsWith("S-1-5-80-",StringComparison.Ordinal)) service=true;
                        }
                        owner.Interactive=interactive && !service;
                    }
                    const int Statistics=10,SessionId=12,Elevation=20,IntegrityLevel=25,UiAccess=26;
                    const int size=256;
                    int count;
                    IntPtr info=Marshal.AllocHGlobal(size);
                    try {
                        if (!GetTokenInformation(token,Statistics,info,size,out count) || count<16) return false;
                        owner.Logon=Marshal.ReadInt64(info,8); // TOKEN_STATISTICS.AuthenticationId
                        // These token classes return one DWORD. Passing the whole
                        // scratch buffer can cause ERROR_BAD_LENGTH for TokenElevation.
                        if (!GetTokenInformation(token,SessionId,info,sizeof(int),out count) || count!=4) return false;
                        owner.Session=Marshal.ReadInt32(info);
                        if (!GetTokenInformation(token,Elevation,info,sizeof(int),out count) || count!=4) return false;
                        bool elevated=Marshal.ReadInt32(info)!=0;
                        if (!GetTokenInformation(token,UiAccess,info,sizeof(int),out count) || count!=4) return false;
                        bool ui=Marshal.ReadInt32(info)!=0;
                        if (!GetTokenInformation(token,IntegrityLevel,info,size,out count) || count<IntPtr.Size) return false;
                        string level=new SecurityIdentifier(Marshal.ReadIntPtr(info)).Value;
                        owner.Standard=!elevated && !ui && level=="S-1-16-8192"; // ordinary medium integrity
                    } finally { Marshal.FreeHGlobal(info); }
                    return true;
                } finally { CloseHandle(token); }
            }
            internal static Current Caller() {
                var current=new Current { Pid=GetCurrentProcessId(), Name=Environment.UserName,
                    Windows=Path.GetDirectoryName(Environment.SystemDirectory) };
                using (var handle=OpenProcess(Query,false,current.Pid)) {
                    long exit,kernel,user;
                    if (handle.IsInvalid || !GetProcessTimes(handle,out current.Created,out exit,out kernel,out user) ||
                        !ReadAccount(handle,current.Owner)) return null;
                }
                return current;
            }
            static string Image(Handle handle) {
                int size=1024;
                var path=new StringBuilder(size);
                if (!QueryFullProcessImageName(handle,0,path,ref size)) {
                    if (Marshal.GetLastWin32Error()!=122) return null;
                    size=32768;
                    path=new StringBuilder(size);
                    if (!QueryFullProcessImageName(handle,0,path,ref size)) return null;
                }
                return path.ToString();
            }
            internal static Facts Inspect(Handle handle,int pid,Current caller) {
                var item=new Facts { Pid=pid, Reason=Unknown, State="运行中" };
                try {
                    long exit,kernel,user;
                    if (!GetProcessTimes(handle,out item.Created,out exit,out kernel,out user) || item.Created<=0) return item;
                    if (exit!=0) { item.State="已退出"; item.Reason="进程已退出。"; return item; }
                    item.Elapsed=Math.Max(0,(DateTime.UtcNow.ToFileTimeUtc()-item.Created)/(double)TimeSpan.TicksPerSecond);
                    item.Cpu=kernel/(double)TimeSpan.TicksPerSecond+user/(double)TimeSpan.TicksPerSecond;
                    item.Image=Image(handle);
                    item.Parent=Parent(handle,pid);
                    var memory=new MemoryInfo {Size=(uint)Marshal.SizeOf(typeof(MemoryInfo))};
                    if (K32GetProcessMemoryInfo(handle,ref memory,memory.Size))
                        item.Memory=memory.WorkingSet.ToUInt64()/1048576.0;
                    bool account=ReadAccount(handle,item.Owner);
                    if (caller!=null && item.Owner.Sid!=null && item.Owner.Sid==caller.Owner.Sid)
                        item.User=caller.Name;
                    else if (item.Owner.Sid=="S-1-5-18") item.User="SYSTEM";
                    else if (item.Owner.Sid=="S-1-5-19") item.User="LOCAL SERVICE";
                    else if (item.Owner.Sid=="S-1-5-20") item.User="NETWORK SERVICE";
                    if (!account || caller==null || !IsProcessCritical(handle,out item.Critical)) return item;
                    uint protection;
                    if (!GetProcessInformation(handle,7,out protection,4)) return item; // ProcessProtectionLevelInfo
                    item.Protected=protection!=0xfffffffe; // PROTECTION_LEVEL_NONE
                    bool? independent=Independent(item,caller);
                    if (!independent.HasValue) return item;
                    item.Client=!independent.Value;
                    item.Verified=true;
                    item.Reason=Blocked(item,caller.Owner,caller.Windows);
                } catch (Exception) {
                    item.Verified=false;
                    item.Reason=Unknown;
                }
                return item;
            }
            internal static Facts Describe(int pid,long at,Current current) {
                using (var handle=Open(pid,false)) {
                    if (handle.IsInvalid) {
                        bool gone=Marshal.GetLastWin32Error()==87;
                        return new Facts { Pid=pid, State=gone?"已退出":"无权限",
                            Reason=gone?"进程已退出。":"无法读取此进程的身份。" };
                    }
                    if (Exited(handle)) return new Facts { Pid=pid, State="已退出", Reason="进程已退出。" };
                    var item=Inspect(handle,pid,current);
                    // A newly reused PID must never even borrow the old label.
                    if (item.Created>0 && (item.Created-Epoch)/TimeSpan.TicksPerMillisecond >= at)
                        return new Facts { Pid=pid, State="已变化", Reason=Changed };
                    if (Exited(handle)) { item.State="已退出"; item.Reason="进程已退出。"; }
                    return item;
                }
            }
        }
    }
}
