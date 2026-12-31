using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Serverview {
    // One instance per local monitoring session. No files, logs, credentials,
    // remote counters or network requests. Only two adjacent observations are
    // needed for rates; initial samples and interrupted intervals stay null.
    internal sealed class LocalSampler : IDisposable {
        const double MiB = 1048576.0;
        const int GpuTimeoutMs = 2500;
        // Same discontinuity threshold as feedReducer (5 seconds x 1.8).
        const double MaxGapSeconds = 9.0;
        const string GpuFieldsQuery = "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit";
        const string NvidiaFormat = " --format=csv,noheader,nounits";
        const string UnsupportedQuery = "驱动不支持所需的 GPU 查询";
        readonly object gate = new object();
        volatile bool disposed;
        int reading;
        Process gpuProcess;
        CpuTimes? previousCpu;
        CpuTimes[] previousCores;
        uint previousProcessorCount;
        long previousCpuTick;
        CounterSet previousNetwork, previousDisks;

        [StructLayout(LayoutKind.Sequential)]
        struct MemoryStatus {
            public uint length, load;
            public ulong totalPhysical, availablePhysical, totalPage, availablePage;
            public ulong totalVirtual, availableVirtual, extendedVirtual;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct CpuTimes {
            public long idle, kernel, user, dpc, interrupt;
            public uint interrupts;
        }

        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll")]
        static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll")]
        static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll")]
        static extern uint GetActiveProcessorCount(ushort group);

        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("ntdll.dll")]
        static extern int NtQuerySystemInformation(int information, [Out] CpuTimes[] data, int length, out int written);

        [StructLayout(LayoutKind.Sequential)]
        struct RawCounter {
            public uint status, timeLow, timeHigh;
            public long value, baseValue;
            public uint multi;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct RawItem {
            public IntPtr name;
            public RawCounter counter;
        }

        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("pdh.dll", ExactSpelling = true)]
        static extern uint PdhOpenQueryW(IntPtr source, IntPtr data, out IntPtr query);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("pdh.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        static extern uint PdhAddEnglishCounterW(IntPtr query, string path, IntPtr data, out IntPtr counter);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("pdh.dll", ExactSpelling = true)]
        static extern uint PdhCollectQueryData(IntPtr query);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("pdh.dll", ExactSpelling = true)]
        static extern uint PdhGetRawCounterArrayW(IntPtr counter, ref uint bytes, out uint count, IntPtr buffer);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("pdh.dll", ExactSpelling = true)]
        static extern uint PdhCloseQuery(IntPtr query);

        internal static double? CpuPercent(CpuTimes? before, CpuTimes? after) {
            if (!before.HasValue || !after.HasValue) return null;
            CpuTimes old = before.Value, current = after.Value;
            if (old.idle > current.idle || old.kernel > current.kernel || old.user > current.user) return null;
            // Windows kernel time already includes idle time.
            double total = (current.kernel - old.kernel) + (double)(current.user - old.user);
            double idle = current.idle - old.idle;
            if (total <= 0 || idle > total) return null;
            return 100.0 * (total - idle) / total;
        }

        static CpuTimes[] ReadCores(uint count) {
            if (count < 1 || count > 4096) return null;
            var cores = new CpuTimes[count];
            int size = Marshal.SizeOf(typeof(CpuTimes)) * cores.Length;
            int written;
            // SystemProcessorPerformanceInformation. Never enumerate processes.
            if (NtQuerySystemInformation(8, cores, size, out written) != 0 || written != size) return null;
            return cores;
        }

        double? ReadCpu(out double?[] cores) {
            CpuTimes total = new CpuTimes();
            bool valid = GetSystemTimes(out total.idle, out total.kernel, out total.user);
            uint count = GetActiveProcessorCount(0xffff);
            CpuTimes[] current = null;
            try { current = ReadCores(count); }
            catch (EntryPointNotFoundException) { }
            if (count > 64) {
                // GetSystemTimes only covers the caller's primary group here.
                // A partial group must not be presented as the whole machine.
                valid = current != null;
                if (valid) {
                    total = new CpuTimes();
                    foreach (var cpu in current) {
                        total.kernel += cpu.kernel;
                        total.user += cpu.user;
                        total.idle += cpu.idle;
                    }
                }
            }
            long tick = Stopwatch.GetTimestamp();
            bool continuous = count == previousProcessorCount && Span(previousCpuTick, tick) > 0;
            cores = new double?[current == null ? 0 : current.Length];
            if (continuous && previousCores != null && previousCores.Length == cores.Length) {
                for (int i = 0; i < cores.Length; i++) cores[i] = CpuPercent(previousCores[i], current[i]);
            }
            CpuTimes? sample = valid ? (CpuTimes?)total : null;
            double? result = continuous ? CpuPercent(previousCpu, sample) : null;
            previousCpuTick = tick;
            previousProcessorCount = count;
            previousCpu = sample;
            previousCores = current;
            return result;
        }

        internal sealed class Counters {
            internal string name;
            internal long? incoming, outgoing;
        }

        internal sealed class CounterSet : SortedDictionary<string, Counters> {
            internal long tick;
            internal CounterSet() : base(StringComparer.Ordinal) {}
        }

        // IP_ADAPTER_ADDRESSES_LH prefix. Request just the IP-bound interfaces,
        // without enumerating addresses, routes or DNS entries on every poll.
        // GetIfTable2 alone also includes lower-layer filters and miniports.
        [StructLayout(LayoutKind.Sequential)]
        struct Adapter {
            public uint length, index;
            public IntPtr next, id, unicast, anycast, multicast, dns, suffix, description, name;
            public ulong physicalAddress;
            public uint physicalLength, flags, mtu;
            public NetworkInterfaceType type;
            public OperationalStatus status;
            public uint ipv6Index;
        }

        // MIB_IF_ROW2 from netioapi.h. Keep fixed WCHAR/byte arrays inline
        // without marshalling the unused descriptions or device addresses.
        [StructLayout(LayoutKind.Sequential, Size=514)]
        struct InterfaceName { public ushort first; }
        [StructLayout(LayoutKind.Sequential, Size=32)]
        struct PhysicalAddress { public byte first; }
        [StructLayout(LayoutKind.Sequential)]
        internal struct InterfaceRow {
            public ulong luid;
            public uint index;
            public Guid id;
            InterfaceName alias, description;
            uint physicalLength;
            PhysicalAddress physical, permanent;
            uint mtu;
            public NetworkInterfaceType type;
            uint tunnel, medium, physicalMedium, access, direction;
            byte flags;
            public OperationalStatus status;
            uint admin, media;
            Guid network;
            uint connection;
            ulong tx, rx;
            public ulong incoming;
            ulong inUcast, inOther, inDiscards, inErrors, inUnknown, inUniBytes, inMultiBytes, inBroadcast;
            public ulong outgoing;
            ulong outUcast, outOther, outDiscards, outErrors, outUniBytes, outMultiBytes, outBroadcast, outQueue;
        }
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("iphlpapi.dll",ExactSpelling=true)]
        static extern uint GetAdaptersAddresses(uint family,uint flags,IntPtr reserved,IntPtr data,ref uint size);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("iphlpapi.dll",ExactSpelling=true)]
        static extern uint GetIfEntry2(ref InterfaceRow row);

        static bool MonitorAdapter(OperationalStatus status,NetworkInterfaceType type) {
            return status==OperationalStatus.Up && type!=NetworkInterfaceType.Loopback && type!=NetworkInterfaceType.Tunnel;
        }
        internal static void ApplyOctets(Counters reading,Guid id,InterfaceRow row) {
            // An index may already have been reused between the two system calls.
            if(id==Guid.Empty || id!=row.id || !MonitorAdapter(row.status,row.type))return;
            if(row.incoming<=Int64.MaxValue)reading.incoming=(long)row.incoming;
            if(row.outgoing<=Int64.MaxValue)reading.outgoing=(long)row.outgoing;
        }
        internal static CounterSet NetworkCounters() {
            const uint skipAddresses=1|2|4|8, overflow=111, noData=232;
            if(Marshal.SizeOf(typeof(InterfaceRow))!=1352)return null;
            uint size=16384;
            int prefix=Marshal.SizeOf(typeof(Adapter));
            for(int attempt=0;attempt<3 && size>=prefix && size<=4*1024*1024;attempt++) {
                var buffer=Marshal.AllocHGlobal((int)size);
                try {
                    var code=GetAdaptersAddresses(0,skipAddresses,IntPtr.Zero,buffer,ref size);
                    if(code==overflow)continue;
                    if(code==noData)return new CounterSet {tick=Stopwatch.GetTimestamp()};
                    if(code!=0)return null;
                    var result=new CounterSet();
                    for(var ptr=buffer;ptr!=IntPtr.Zero;) {
                        if(Marshal.ReadInt32(ptr)<prefix)return null;
                        var item=(Adapter)Marshal.PtrToStructure(ptr,typeof(Adapter));
                        ptr=item.next;
                        if(!MonitorAdapter(item.status,item.type))continue;
                        string key=Marshal.PtrToStringAnsi(item.id);
                        Guid id;
                        if(!Guid.TryParse(key,out id)||item.name==IntPtr.Zero)return null;
                        var reading=new Counters {name=Marshal.PtrToStringUni(item.name)};
                        result[key]=reading;
                        var row=new InterfaceRow {index=item.index!=0?item.index:item.ipv6Index};
                        if(row.index!=0 && GetIfEntry2(ref row)==0)ApplyOctets(reading,id,row);
                    }
                    result.tick=Stopwatch.GetTimestamp();
                    return result;
                } finally { Marshal.FreeHGlobal(buffer); }
            }
            return null;
        }
        static CounterSet ReadNetwork() {
            try {
                var current=NetworkCounters();
                if(current!=null)return current;
            } catch(DllNotFoundException){} catch(EntryPointNotFoundException){}
            return ManagedNetwork();
        }
        internal static CounterSet ManagedNetwork() {
            var result = new CounterSet();
            foreach (var nic in NetworkInterface.GetAllNetworkInterfaces()) {
                if (!MonitorAdapter(nic.OperationalStatus,nic.NetworkInterfaceType)) continue;
                var reading = new Counters { name = nic.Name };
                // Use the ID only inside this sampler, not in the message.
                result[nic.Id] = reading;
                try {
                    var stats = nic.GetIPStatistics();
                    reading.incoming = stats.BytesReceived;
                    reading.outgoing = stats.BytesSent;
                } catch (NetworkInformationException) { }
            }
            result.tick = Stopwatch.GetTimestamp();
            return result;
        }

        static void ReadDiskCounter(IntPtr handle, CounterSet result, bool read) {
            uint bytes = 0, count;
            const uint MoreData = 0x800007d2;
            if (PdhGetRawCounterArrayW(handle, ref bytes, out count, IntPtr.Zero) != MoreData ||
                bytes == 0 || bytes > 4 * 1024 * 1024) return;
            IntPtr buffer = Marshal.AllocHGlobal((int)bytes);
            try {
                if (PdhGetRawCounterArrayW(handle, ref bytes, out count, buffer) != 0) return;
                int size = Marshal.SizeOf(typeof(RawItem));
                if (count > bytes / size) return;
                for (int i = 0; i < count; i++) {
                    var entry = (RawItem)Marshal.PtrToStructure(IntPtr.Add(buffer, i * size), typeof(RawItem));
                    string name = Marshal.PtrToStringUni(entry.name);
                    if (String.IsNullOrEmpty(name) || name.Equals("_Total", StringComparison.OrdinalIgnoreCase)) continue;
                    Counters counters;
                    if (!result.TryGetValue(name, out counters)) result[name] = counters = new Counters { name = name };
                    if (entry.counter.status > 1 || entry.counter.value < 0) continue;
                    if (read) counters.incoming = entry.counter.value;
                    else counters.outgoing = entry.counter.value;
                }
            } finally { Marshal.FreeHGlobal(buffer); }
        }

        static CounterSet ReadDisks() {
            IntPtr query, read, write;
            if (PdhOpenQueryW(IntPtr.Zero, IntPtr.Zero, out query) != 0) return null;
            try {
                // Language-neutral counter names. Raw PERF_COUNTER_BULK_COUNT
                // values are cumulative bytes despite the "/sec" display name.
                bool r = PdhAddEnglishCounterW(query, @"\PhysicalDisk(*)\Disk Read Bytes/sec", IntPtr.Zero, out read) == 0;
                bool w = PdhAddEnglishCounterW(query, @"\PhysicalDisk(*)\Disk Write Bytes/sec", IntPtr.Zero, out write) == 0;
                if ((!r && !w) || PdhCollectQueryData(query) != 0) return null;
                var result = new CounterSet { tick = Stopwatch.GetTimestamp() };
                if (r) ReadDiskCounter(read, result, true);
                if (w) ReadDiskCounter(write, result, false);
                return result;
            } finally { PdhCloseQuery(query); }
        }

        static double Span(long before, long after) {
            if (before <= 0 || after <= before) return 0;
            double seconds = (after - before) / (double)Stopwatch.Frequency;
            return seconds > MaxGapSeconds ? 0 : seconds;
        }

        internal static double? Rate(long? old, long? value, double seconds) {
            if (!old.HasValue || !value.HasValue || old.Value < 0 || value.Value < old.Value ||
                seconds <= 0 || Double.IsNaN(seconds) || Double.IsInfinity(seconds)) return null;
            return (value.Value - old.Value) / seconds;
        }

        internal static object[] Rates(CounterSet old, CounterSet current, bool network, out double? incoming, out double? outgoing) {
            incoming = outgoing = null;
            if (current == null || current.Count == 0) return new object[0];
            double seconds = old == null ? 0 : Span(old.tick, current.tick);
            var rows = new List<object>();
            if (seconds > 0 && old.Count == current.Count) incoming = outgoing = 0;
            foreach (var pair in current) {
                Counters before;
                if (old == null || !old.TryGetValue(pair.Key, out before)) before = new Counters();
                var after = pair.Value;
                var a = Rate(before.incoming, after.incoming, seconds);
                var b = Rate(before.outgoing, after.outgoing, seconds);
                incoming += a;
                outgoing += b;
                if (network) rows.Add(new { name = after.name, rxBps = a, txBps = b });
                else rows.Add(new { name = after.name, readBps = a, writeBps = b });
            }
            return rows.ToArray();
        }

        internal static double? Number(string token, double maximum) {
            double n;
            return Double.TryParse(token.Trim(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out n) &&
                n >= 0 && n <= Math.Min(9007199254740991d,maximum) ? (double?)n : null;
        }

        // Match the Linux decoder: exact field count, optional CSV
        // quoting, doubled quotes in labels, no repair by right alignment.
        internal static string[] GpuFields(string line, int count) {
            if (line.Length>4096) return null;
            var fields=new string[count];
            int i=0;
            for (int n=0; n<fields.Length; n++) {
                while (i<line.Length && (line[i]==' ' || line[i]=='\t')) i++;
                if (i<line.Length && line[i]=='"') {
                    i++;
                    var field=new StringBuilder();
                    while (i<line.Length) {
                        if (line[i]=='"') {
                            if (i+1==line.Length || line[i+1]!='"') break;
                            i++;
                        }
                        field.Append(line[i++]);
                    }
                    if (i==line.Length) return null;
                    i++;
                    while (i<line.Length && (line[i]==' ' || line[i]=='\t')) i++;
                    fields[n]=field.ToString().Trim();
                } else {
                    int first=i;
                    while (i<line.Length && line[i]!=',') {
                        if (line[i]=='"') return null;
                        i++;
                    }
                    fields[n]=line.Substring(first,i-first).Trim();
                }
                if (n+1==fields.Length) return i==line.Length ? fields : null;
                if (i==line.Length || line[i++]!=',') return null;
            }
            return null;
        }

        internal static bool DisplayName(string label) {
            if (label.Length==0 || label.Length>160) return false;
            switch (label.Trim('[',']').ToLowerInvariant()) {
                case "na": case "n/a": case "not supported": case "unknown": case "not available": return false;
            }
            foreach (char c in label) {
                switch (Char.GetUnicodeCategory(c)) {
                    case UnicodeCategory.Control:
                    case UnicodeCategory.Format:
                    case UnicodeCategory.Surrogate:
                    case UnicodeCategory.LineSeparator:
                    case UnicodeCategory.ParagraphSeparator: return false;
                }
            }
            return true;
        }

        internal static object[] ParseGpu(string output, out string issue) {
            string ignored;
            return ParseGpu(output,false,out issue,out ignored);
        }
        internal static object[] ParseGpu(string output,bool withCards,out string issue,out string cards) {
            var rows = new SortedDictionary<int, object>();
            var indexes = new HashSet<int>();
            var inventory = withCards ? new StringBuilder() : null;
            var ids = withCards ? new HashSet<Guid>() : null;
            bool malformed = false, denied = false;
            using (var reader = new StringReader(output)) {
                for (string line = reader.ReadLine(); line != null; line = reader.ReadLine()) {
                    if (String.IsNullOrWhiteSpace(line)) continue;
                    if (line.IndexOf("permission", StringComparison.OrdinalIgnoreCase) >= 0) denied = true;
                    string[] fields = GpuFields(line,withCards ? 9 : 8);
                    int index;
                    if (fields==null || fields[0].Length>5 || !Int32.TryParse(fields[0], NumberStyles.None,
                            CultureInfo.InvariantCulture, out index) || index > 65535) {
                        malformed = true;
                        continue;
                    }
                    if(!indexes.Add(index)) {
                        rows.Remove(index);
                        malformed=true;
                        continue;
                    }
                    if(inventory!=null) {
                        Guid uuid;
                        if(!fields[8].StartsWith("GPU-",StringComparison.Ordinal) ||
                            !Guid.TryParseExact(fields[8].Substring(4),"D",out uuid) ||
                            uuid==Guid.Empty || !ids.Add(uuid))inventory=null;
                        else inventory.Append(fields[0]).Append(',').Append(fields[8]).AppendLine();
                    }
                    string name = DisplayName(fields[1]) ? fields[1] : "GPU "+index;
                    var used = Number(fields[3], Double.MaxValue);
                    var total = Number(fields[4], Double.MaxValue);
                    var limit = Number(fields[7], Double.MaxValue);
                    if (total < 1) total = null;
                    if (used > total) used = null;
                    rows.Add(index, new {
                        index, name,
                        util = Number(fields[2], 100),
                        usedMiB = used, totalMiB = total,
                        temp = Number(fields[5], 255),
                        power = Number(fields[6], Double.MaxValue),
                        limit = limit>0 ? limit : null
                    });
                }
            }
            // Reuse an unambiguous mapping for the process snapshot only.
            // A process action still re-queries its GPU membership separately.
            cards=inventory!=null && !malformed && rows.Count!=0 ? inventory.ToString() : null;
            issue = denied ? "无权限读取部分 GPU 指标" : malformed ? "部分 GPU 数据格式异常" :
                rows.Count == 0 ? "未检测到 NVIDIA GPU" : null;
            return new List<object>(rows.Values).ToArray();
        }

        static void Stop(Process process) {
            if (process == null) return;
            try { if (!process.HasExited) process.Kill(); }
            catch (InvalidOperationException) { }
            catch (Win32Exception) { }
        }

        // Drain both pipes to avoid blocking the child. Retain only a bounded
        // GPU table and discard diagnostics, even on driver failure or timeout.
        static async Task<string> Drain(StreamReader stream, bool capture) {
            const int MaxCharacters = 65536;
            var text = capture ? new StringBuilder() : null;
            var buffer = new char[1024];
            try {
                int count;
                while ((count = await stream.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0) {
                    if (text != null && text.Length + count > MaxCharacters) text = null;
                    if (text != null) text.Append(buffer, 0, count);
                }
            } catch (IOException) { return null; }
            catch (ObjectDisposedException) { return null; }
            return text == null ? null : text.ToString();
        }

        string ReadNvidia(string args,out string issue) {
            var start = new ProcessStartInfo {
                FileName = Path.Combine(Environment.SystemDirectory, "nvidia-smi.exe"),
                WorkingDirectory = Environment.SystemDirectory,
                Arguments = args,
                UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true, RedirectStandardError = true
            };
            issue = null;
            var timeout = Stopwatch.StartNew();
            using (var process = new Process { StartInfo = start }) {
                StreamReader output = null, diagnostic = null;
                try {
                    lock (gate) {
                        if (disposed) throw new ObjectDisposedException("LocalSampler");
                        if (!process.Start()) { issue = "GPU 采集器无法启动"; return null; }
                        gpuProcess = process;
                        output = process.StandardOutput;
                        diagnostic = process.StandardError;
                        if (disposed) throw new ObjectDisposedException("LocalSampler");
                    }
                    var stdout = Drain(output, true);
                    var stderr = Drain(diagnostic, false);
                    if (!process.WaitForExit(Math.Max(0, GpuTimeoutMs - (int)timeout.ElapsedMilliseconds)) ||
                        !Task.WaitAll(new Task[] { stdout, stderr }, Math.Max(0, GpuTimeoutMs - (int)timeout.ElapsedMilliseconds))) {
                        issue = "GPU 采集超时";
                        return null;
                    }
                    if (process.ExitCode != 0) {
                        switch (process.ExitCode) {
                            case 2: case 3: case 13: issue = UnsupportedQuery; break;
                            case 4: issue = "无权限读取 GPU"; break;
                            case 6: issue = "未检测到 NVIDIA GPU"; break;
                            case 9: issue = "NVIDIA 驱动未加载"; break;
                            default: issue = "NVIDIA 驱动未响应或不可用"; break;
                        }
                        return null;
                    }
                    if (stdout.Result == null) { issue = "GPU 数据不完整"; return null; }
                    return stdout.Result;
                } catch (Win32Exception ex) {
                    issue = ex.NativeErrorCode == 2 ? "系统目录未找到 nvidia-smi" :
                        ex.NativeErrorCode == 5 ? "无权限读取 GPU" : "GPU 采集器无法启动";
                    return null;
                } finally {
                    lock (gate) {
                        Stop(process);
                        gpuProcess = null;
                    }
                    // Framework Process.Close releases its process handle but
                    // leaves redirected streams to the caller.
                    if (output != null) output.Dispose();
                    if (diagnostic != null) diagnostic.Dispose();
                }
            }
        }

        object[] ReadGpu(bool withCards,out string issue,out string cards) {
            cards=null;
            if(withCards) {
                var combined=ReadNvidia(GpuFieldsQuery+",uuid"+NvidiaFormat,out issue);
                if(combined!=null) {
                    var rows=ParseGpu(combined,true,out issue,out cards);
                    // Some older drivers omit an unsupported column.
                    if(rows.Length>0 || String.IsNullOrWhiteSpace(combined))return rows;
                } else if(issue!=UnsupportedQuery)return new object[0];
            }
            var result=ReadNvidia(GpuFieldsQuery+NvidiaFormat,out issue);
            return result==null ? new object[0] : ParseGpu(result,out issue);
        }
        // Shared only between successive readers of one Windows workspace.
        // A pause invalidates delta counters, but should not start more
        // driver queries each time the user briefly looks at another pane.
        internal sealed class DetailCache {
            public readonly LocalProcesses Controls = new LocalProcesses();
            internal object Processes;
            internal object[] Drives;
            internal long DriveTick;
            internal long ProcessTick;
        }
        readonly DetailCache details;
        public LocalSampler() : this(new DetailCache()) { }
        internal LocalSampler(DetailCache cache) { details=cache; }
        static long Now() {return (DateTime.UtcNow.Ticks-621355968000000000L)/TimeSpan.TicksPerMillisecond;}
        static object[] LocalDrives(long at) {
            var volumes=new List<object>();
            foreach(var drive in DriveInfo.GetDrives()) {
                try {
                    if (drive.DriveType!=DriveType.Fixed||!drive.IsReady)continue;
                    long total=drive.TotalSize, free=drive.TotalFreeSpace, available=drive.AvailableFreeSpace;
                    if(total<=0||free<0||free>total||available<0||available>free)continue;
                    volumes.Add(new {name=drive.Name, totalMiB=total/MiB, usedMiB=(total-free)/MiB, availableMiB=available/MiB,at});
                } catch(IOException){} catch(UnauthorizedAccessException){}
            }
            return volumes.ToArray();
        }
        static object Unavailable(long at,string issue) {
            return new {at,status=issue!=null&&issue.Contains("权限")?"denied":"unavailable",rows=new object[0]};
        }
        internal string ComputeCards(out string issue) {
            return ReadNvidia("--query-gpu=index,uuid --format=csv,noheader,nounits",out issue);
        }
        internal string ComputeTasks(bool names,out string issue) {
            return ReadNvidia("--query-compute-apps=gpu_uuid,pid,used_gpu_memory"+
                (names?",process_name":"")+" --format=csv,noheader,nounits",out issue);
        }
        object ReadCompute(long at,string cards) {
            string issue;
            if(cards==null) {
                cards=ComputeCards(out issue);
                if(cards==null)return Unavailable(at,issue);
            }
            bool names=true;
            string tasks=ComputeTasks(names,out issue);
            if(tasks==null && issue==UnsupportedQuery) {
                names=false;
                tasks=ComputeTasks(names,out issue);
            }
            return tasks==null?Unavailable(at,issue):details.Controls.Snapshot(at,cards,tasks,names,()=>disposed);
        }
        public object Read() {
            if (Interlocked.CompareExchange(ref reading, 1, 0) != 0) throw new InvalidOperationException("采集仍在进行");
            try {
                if (disposed) throw new ObjectDisposedException("LocalSampler");
                string issue,cards=null;
                long lastDetail=Interlocked.Read(ref details.ProcessTick);
                bool withCards=lastDetail==0 || Stopwatch.GetTimestamp()-lastDetail>=30*Stopwatch.Frequency;
                object[] gpus;
                try { gpus = ReadGpu(withCards,out issue,out cards); }
                catch (Exception) { gpus = new object[0]; issue = "无法读取 GPU 数据"; }
                if (disposed) throw new ObjectDisposedException("LocalSampler");
                long currentTick=Stopwatch.GetTimestamp();
                if(details.DriveTick==0||(currentTick-details.DriveTick)/(double)Stopwatch.Frequency>=30) {
                    long taken=Now();
                    object[] drives;
                    try {drives=LocalDrives(taken);} catch {drives=new object[0];}
                    if (disposed) throw new ObjectDisposedException("LocalSampler");
                    details.Drives=drives;
                    details.DriveTick=currentTick;
                }
                long processTick=Interlocked.Read(ref details.ProcessTick);
                if(gpus.Length==0) {
                    details.Controls.Invalidate();
                    details.Processes=null;
                    Interlocked.Exchange(ref details.ProcessTick,0);
                } else if(processTick==0||(currentTick-processTick)/(double)Stopwatch.Frequency>=30) {
                    // An explicit refresh requested while a read is in flight
                    // must survive this read. Never retain a stale action grant.
                    details.Controls.Invalidate();
                    Interlocked.Exchange(ref details.ProcessTick,currentTick);
                    long taken=Now();
                    object processes;
                    try {processes=ReadCompute(taken,cards);} catch {processes=Unavailable(taken,null);}
                    if (disposed) {
                        details.Controls.Invalidate();
                        Interlocked.Exchange(ref details.ProcessTick,0);
                        throw new ObjectDisposedException("LocalSampler");
                    }
                    details.Processes=processes;
                }
                var lastDrives=details.Drives;
                var lastProcesses=gpus.Length>0?details.Processes:null;
                if (disposed) throw new ObjectDisposedException("LocalSampler");
                double? cpu = null, used = null, total = null;
                double?[] cores = new double?[0];
                try { cpu = ReadCpu(out cores); }
                catch (Exception) { previousCpu = null; previousCores = null; }
                var memory = new MemoryStatus { length = (uint)Marshal.SizeOf(typeof(MemoryStatus)) };
                if (GlobalMemoryStatusEx(ref memory) && memory.totalPhysical > 0 && memory.availablePhysical <= memory.totalPhysical) {
                    total = memory.totalPhysical / MiB;
                    used = (memory.totalPhysical - memory.availablePhysical) / MiB;
                }
                CounterSet nic = null, disk = null;
                try { nic = ReadNetwork(); } catch (Exception) { }
                if (disposed) throw new ObjectDisposedException("LocalSampler");
                try { disk = ReadDisks(); } catch (Exception) { }
                if (disposed) throw new ObjectDisposedException("LocalSampler");
                double? rx, tx, read, write;
                var interfaces = Rates(previousNetwork, nic, true, out rx, out tx);
                var disks = Rates(previousDisks, disk, false, out read, out write);
                previousNetwork = nic;
                previousDisks = disk;
                return new {
                    at = (DateTime.UtcNow.Ticks - 621355968000000000L) / TimeSpan.TicksPerMillisecond,
                    gpus, gpuIssue = issue, cpu, memUsedMiB = used, memTotalMiB = total,
                    mounts=lastDrives, processes=lastProcesses,
                    readBps = read, writeBps = write, rxBps = rx, txBps = tx, cores, interfaces, disks
                };
            } finally {
                lock (gate) {
                    if (disposed) ClearHistory();
                    Interlocked.Exchange(ref reading, 0);
                }
            }
        }

        internal void ClearHistory() {
            previousCpu = null;
            previousCores = null;
            previousCpuTick = 0;
            previousProcessorCount = 0;
            previousNetwork = previousDisks = null;
        }

        public void Dispose() {
            // Mark cancellation immediately. If Start is blocked in Windows
            // the owner observes disposed before releasing the gate and its
            // finally block terminates the newly registered helper. Waiting
            // on that gate would otherwise block the window message loop.
            disposed = true;
            details.Controls.CancelConfirmation();
            if (!Monitor.TryEnter(gate)) {
                ThreadPool.QueueUserWorkItem(delegate {
                    lock(gate) {
                        Stop(gpuProcess);
                        if(Volatile.Read(ref reading)==0) ClearHistory();
                    }
                });
                return;
            }
            try {
                Stop(gpuProcess);
                if (Volatile.Read(ref reading) == 0) ClearHistory();
            } finally {Monitor.Exit(gate);}
        }
    }
}
