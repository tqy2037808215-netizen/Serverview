using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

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
            internal string model;
            internal double? speedMbps;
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
            public ulong tx, rx;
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
            // A single speed label is meaningful only for symmetric links.
            if(row.tx==row.rx && row.tx>0 && row.tx<=Int64.MaxValue)reading.speedMbps=row.tx/1000000.0;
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
                        if(item.description!=IntPtr.Zero)reading.model=Marshal.PtrToStringUni(item.description);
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
                if (network) rows.Add(new { name = DeviceSummary.LinkName(after.name,rows.Count+1), rxBps = a, txBps = b });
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
            internal DriveSnapshot Drives;
            internal long DriveTick,DriveAt;
            internal bool NeedsDrives(long tick,long at) {
                return Drives==null || tick<DriveTick || tick-DriveTick>=30*Stopwatch.Frequency ||
                    at<DriveAt || at-DriveAt>=30000;
            }
            internal long ProcessTick;
        }
        readonly DetailCache details;
        public LocalSampler() : this(new DetailCache()) { }
        internal LocalSampler(DetailCache cache) { details=cache; }
        static long Now() {return (DateTime.UtcNow.Ticks-621355968000000000L)/TimeSpan.TicksPerMillisecond;}
        // Static hardware metadata is initialized by the first local sample,
        // off the UI thread. Reading the OS cache needs no WMI or device handles.
        internal static class DeviceSummary {
            [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
            [DllImport("kernel32.dll",ExactSpelling=true)]
            static extern bool IsWow64Process2(IntPtr process,out ushort processType,out ushort nativeType);
            [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
            [DllImport("kernel32.dll",ExactSpelling=true,SetLastError=true)]
            static extern bool GetLogicalProcessorInformationEx(int relation,[Out] byte[] buffer,ref int bytes);
            [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
            [DllImport("kernel32.dll",ExactSpelling=true)]
            static extern bool GetPhysicallyInstalledSystemMemory(out ulong kib);

            internal static readonly Lazy<IDictionary<string,object>> Cached=
                new Lazy<IDictionary<string,object>>(Read);

            static void Optional(Action probe) {
                // No single unavailable or unsupported field invalidates a sample.
                try { probe(); } catch(Exception) {}
            }
            static object Field(RegistryKey key,string name) {
                return key.GetValue(name,null,RegistryValueOptions.DoNotExpandEnvironmentNames);
            }
            internal static string Model(string value) {
                if(String.IsNullOrWhiteSpace(value) || value.Length>256)return null;
                string label=String.Join(" ",value.Split(new[]{' '},StringSplitOptions.RemoveEmptyEntries));
                if(!DisplayName(label) || Regex.IsMatch(label,
                    @"\b(?:(?:[0-9a-f]{2}-){5}[0-9a-f]{2}|(?:[0-9a-f]{4}\.){2}[0-9a-f]{4}|(?:enx|wlx)?[0-9a-f]{12})\b|"+
                    @"[\\:<>]|(?:\S@\S)|\b(?:serial|s/?n|uuid|guid)\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|"+
                    @"\b[0-9a-f]{16,}\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b",
                    RegexOptions.IgnoreCase|RegexOptions.CultureInvariant))return null;
                switch(label.TrimEnd('.').ToLowerInvariant()) {
                    case "default string": case "not applicable": case "none": case "oem":
                    case "system product name": case "system manufacturer": case "base board product name":
                    case "base board manufacturer": case "to be filled by o.e.m": case "to be filled by oem":
                    case "disk drive": case "generic": return null;
                }
                return label;
            }
            internal static string Product(string name,int build,string release) {
                name=Model(name);
                if(name==null || !name.StartsWith("Windows ",StringComparison.OrdinalIgnoreCase))return null;
                // CurrentVersion can retain the Windows 10 name after upgrading to 11.
                if(build>=22000 && (name=="Windows 10" || name.StartsWith("Windows 10 ",StringComparison.Ordinal)))
                    name="Windows 11"+name.Substring(10);
                return release!=null && Regex.IsMatch(release,@"\A[0-9]{2}(?:H[12]|[0-9]{2})\z") ?
                    name+" "+release : name;
            }
            static void SystemVersion(Dictionary<string,object> data) {
                using(var key=Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion")) {
                    if(key==null)return;
                    int build;
                    Int32.TryParse(Field(key,"CurrentBuildNumber") as string,NumberStyles.None,
                        CultureInfo.InvariantCulture,out build);
                    string os=Product(Field(key,"ProductName") as string,build,Field(key,"DisplayVersion") as string);
                    if(os!=null)data["os"]=os;
                    int? major=Field(key,"CurrentMajorVersionNumber") as int?;
                    int? minor=Field(key,"CurrentMinorVersionNumber") as int?;
                    int? revision=Field(key,"UBR") as int?;
                    if(major>0 && minor>=0 && build>0)
                        data["kernel"]=String.Format(CultureInfo.InvariantCulture,"{0}.{1}.{2}",major,minor,build)+
                            (revision>=0 ? "."+revision.Value.ToString(CultureInfo.InvariantCulture) : "");
                }
            }
            internal static bool CountTopology(byte[] buffer,int size,out int cores,out int packages) {
                cores=packages=0;
                if(size<8 || size>buffer.Length)return false;
                for(int offset=0;offset<size;) {
                    if(size-offset<8)return false;
                    int relation=BitConverter.ToInt32(buffer,offset);
                    int step=BitConverter.ToInt32(buffer,offset+4);
                    if(step<8 || step>size-offset)return false;
                    if(relation==0)cores++; // RelationProcessorCore
                    if(relation==3)packages++; // RelationProcessorPackage
                    offset+=step;
                }
                return cores>0 && packages<=cores;
            }
            static void Processor(Dictionary<string,object> data) {
                uint threads=GetActiveProcessorCount(0xffff); // all processor groups
                if(threads>0)data["threads"]=threads;
                const int all=0xffff;
                int bytes=0,cores,packages;
                if(GetLogicalProcessorInformationEx(all,null,ref bytes) || Marshal.GetLastWin32Error()!=122 ||
                    bytes<8 || bytes>4194304)return;
                var buffer=new byte[bytes];
                if(!GetLogicalProcessorInformationEx(all,buffer,ref bytes) ||
                    !CountTopology(buffer,bytes,out cores,out packages) || (threads>0 && cores>threads))return;
                data["physicalCores"]=cores;
                if(packages>0)data["sockets"]=packages;
            }
            internal static int DiskNumber(string name) {
                if(name==null || name.Length>48)return -1;
                var match=Regex.Match(name,@"\A(?:PhysicalDrive|(?:\\Device\\)?Harddisk)([0-9]{1,5})\z",
                    RegexOptions.IgnoreCase|RegexOptions.CultureInvariant);
                return match.Success ? Int32.Parse(match.Groups[1].Value,CultureInfo.InvariantCulture) : -1;
            }
            static readonly string[] ScsiSteps={"Scsi Port ","Scsi Bus ","Target Id ","Logical Unit Id "};
            static void CachedModels(RegistryKey key,int depth,SortedDictionary<int,string> models,ref int budget) {
                if(key==null || --budget<0)return;
                if(depth==ScsiSteps.Length) {
                    if(!String.Equals(Field(key,"DeviceType") as string,"DiskPeripheral",StringComparison.OrdinalIgnoreCase))return;
                    int index=DiskNumber(Field(key,"DeviceName") as string);
                    if(index<0)return;
                    string model=Model(Field(key,"Identifier") as string);
                    if(model==null)return;
                    string previous;
                    models[index]=models.TryGetValue(index,out previous) && previous!=model ? null : model;
                    return;
                }
                if(key.SubKeyCount>512)return;
                string prefix=ScsiSteps[depth];
                foreach(string name in key.GetSubKeyNames()) {
                    if(budget<=0 || models.Count>=64)break;
                    int id;
                    if(!name.StartsWith(prefix,StringComparison.OrdinalIgnoreCase) || !Int32.TryParse(
                        name.Substring(prefix.Length),NumberStyles.None,CultureInfo.InvariantCulture,out id))continue;
                    using(var child=key.OpenSubKey(name)) CachedModels(child,depth+1,models,ref budget);
                }
            }
            internal static IDictionary<string,object> WithLinks(CounterSet interfaces) {
                // Use the matching network sample so neither disconnects nor
                // changes of negotiated speed leave stale entries in the card.
                var hardware=Cached.Value;
                if(interfaces==null || interfaces.Count==0)return hardware;
                var links=NetworkLinks(interfaces);
                if(links.Length==0)return hardware;
                var result=new Dictionary<string,object>(hardware);
                result["links"]=links;
                return result;
            }
            internal static string LinkName(string value,int position) {
                return Model(value)??"网络接口 "+position.ToString(CultureInfo.InvariantCulture);
            }
            internal static object[] NetworkLinks(CounterSet interfaces) {
                var links=new List<object>();
                foreach(var entry in interfaces.Values) {
                    string name=LinkName(entry.name,links.Count+1);
                    string model=Model(entry.model);
                    links.Add(new {name,model=model==name ? null : model,speedMbps=entry.speedMbps});
                    if(links.Count>=64)break;
                }
                return links.ToArray();
            }
            static IDictionary<string,object> Read() {
                var data=new Dictionary<string,object>();
                Optional(()=>SystemVersion(data));
                Optional(()=>{
                    ushort process,native;
                    if(!IsWow64Process2(new IntPtr(-1),out process,out native))return;
                    switch(native) {
                        case 0x8664: data["arch"]="x64"; break;
                        case 0xaa64: data["arch"]="ARM64"; break;
                        case 0x014c: data["arch"]="x86"; break;
                    }
                });
                Optional(()=>Processor(data));
                Optional(()=>{
                    ulong kib;
                    if(GetPhysicallyInstalledSystemMemory(out kib) && kib>0)data["installedMiB"]=kib/1024.0;
                });
                Optional(()=>{
                    using(var key=Registry.LocalMachine.OpenSubKey(@"HARDWARE\DESCRIPTION\System\CentralProcessor\0")) {
                        string cpu=key==null ? null : Model(Field(key,"ProcessorNameString") as string);
                        if(cpu!=null)data["cpu"]=cpu;
                    }
                });
                Optional(()=>{
                    using(var key=Registry.LocalMachine.OpenSubKey(@"HARDWARE\DESCRIPTION\System\BIOS")) {
                        if(key==null)return;
                        string product=Model(Field(key,"BaseBoardProduct") as string);
                        if(product==null)return;
                        string vendor=Model(Field(key,"BaseBoardManufacturer") as string);
                        data["board"]=vendor==null || product.StartsWith(vendor,StringComparison.OrdinalIgnoreCase) ?
                            product : vendor+" "+product;
                    }
                });
                Optional(()=>{
                    // This volatile map is populated by Windows. Never open physical
                    // drives, read serial numbers or infer disk size from partitions.
                    var models=new SortedDictionary<int,string>();
                    int budget=512;
                    using(var key=Registry.LocalMachine.OpenSubKey(@"HARDWARE\DEVICEMAP\Scsi"))
                        CachedModels(key,0,models,ref budget);
                    var storage=new List<object>();
                    foreach(var disk in models)if(disk.Value!=null)
                        storage.Add(new {name="磁盘 "+disk.Key.ToString(CultureInfo.InvariantCulture),model=disk.Value});
                    if(storage.Count>0)data["storage"]=storage.ToArray();
                });
                return new System.Collections.ObjectModel.ReadOnlyDictionary<string,object>(data);
            }
        }

        // Expose display paths and per-snapshot IDs, never volume GUIDs.
        // Group drive letters, mounted folders and local SUBST aliases first,
        // then take exactly one space reading per distinct volume.
        [StructLayout(LayoutKind.Sequential)]
        internal struct DiskSpace {
            internal ulong total, free, poolUnavailable, callerTotal, callerFree, callerPoolUnavailable;
            internal ulong used, reserved, storageReserve, committed, poolAvailable;
            internal uint sectors, sectorBytes;

            internal bool Valid {
                get {
                    ulong unit=(ulong)sectors*sectorBytes;
                    return unit>0 && total>0 && total<=UInt64.MaxValue/unit &&
                        used<=total && free<=total-used && callerTotal<=total && callerFree<=free && callerFree<=callerTotal;
                }
            }
            // GetDiskFreeSpaceEx returns an account quota for the total, but
            // its last output is volume-wide. Never subtract across scopes.
            internal static DiskSpace ForAccount(ulong total,ulong available) {
                return new DiskSpace { total=total, callerTotal=total, free=available, callerFree=available,
                    used=available<=total ? total-available : 0, sectors=1, sectorBytes=1 };
            }
        }

        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
        static extern int GetDiskSpaceInformationW(string root,out DiskSpace info);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
        static extern bool GetDiskFreeSpaceExW(string root,out ulong available,out ulong total,IntPtr unused);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
        static extern IntPtr FindFirstVolumeW(StringBuilder name,int size);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
        static extern bool FindNextVolumeW(IntPtr handle,StringBuilder name,int size);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",ExactSpelling=true)]
        static extern bool FindVolumeClose(IntPtr handle);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
        static extern bool GetVolumePathNamesForVolumeNameW(string name,[Out] char[] paths,int size,out uint length);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
        static extern FileAttributes GetFileAttributesW(string path);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
        static extern bool GetVolumeInformationW(string volume,IntPtr name,int size,IntPtr serial,
            IntPtr maxComponent,out uint flags,IntPtr fileSystem,int capacity);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
        static extern DriveType GetDriveTypeW(string root);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
        static extern int QueryDosDeviceW(string name,[Out] char[] targets,int size);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll")]
        static extern uint GetThreadErrorMode();
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll")]
        static extern bool SetThreadErrorMode(uint mode,out uint previous);

        static DiskSpace ReadSpace(string volume) {
            // Windows 10 1809+ separates physical allocation, storage reserve
            // and caller-accessible units in one snapshot. Query the stable
            // volume root so remapping a letter cannot combine two disks.
            try {
                DiskSpace space;
                int hr=GetDiskSpaceInformationW(volume,out space);
                if(hr==0)return space;
                int code=hr & 0xffff;
                if(code!=1 && code!=50 && code!=87 && code!=120 && hr!=unchecked((int)0x80004001))
                    throw new Win32Exception(code);
            } catch(EntryPointNotFoundException) {}
            ulong available,total;
            if(!GetDiskFreeSpaceExW(volume,out available,out total,IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return DiskSpace.ForAccount(total,available);
        }

        internal sealed class DriveSnapshot {
            internal static readonly DriveSnapshot Missing=new DriveSnapshot(new object[0],"unavailable");
            internal readonly object[] Items;
            internal readonly string Status;
            internal DriveSnapshot(object[] items,string status) { Items=items; Status=status; }
        }
        // A slow or hot-unplugged local device must not hold up all other
        // monitoring. Bound the wait and allow only one pending OS query.
        // A late result is dropped, never retimestamped as a new reading.
        internal sealed class DriveProbe {
            readonly Func<long,DriveSnapshot> read;
            int querying;
            internal DriveProbe(Func<long,DriveSnapshot> read) { this.read=read; }
            internal DriveSnapshot Take(long at,int waitMs) {
                if(Interlocked.CompareExchange(ref querying,1,0)!=0)return DriveSnapshot.Missing;
                Task<DriveSnapshot> pending;
                try {
                    pending=Task.Run(()=>{
                        try { return read(at); }
                        catch(Exception) { return DriveSnapshot.Missing; }
                        finally { Interlocked.Exchange(ref querying,0); }
                    });
                } catch(Exception) {
                    Interlocked.Exchange(ref querying,0);
                    return DriveSnapshot.Missing;
                }
                return pending.Wait(waitMs)?pending.Result:DriveSnapshot.Missing;
            }
        }
        static readonly DriveProbe drivesProbe=new DriveProbe(LocalDrives);
        internal sealed class DriveIndex {
            const int MaxPaths=128;
            readonly SortedDictionary<string,string> paths=new SortedDictionary<string,string>(StringComparer.OrdinalIgnoreCase);
            bool failed, denied;
            internal void Fault(int code) {
                if(code==5||code==1314) denied=true;
                else failed=true;
            }
            static bool ValidMount(string path) {
                return path!=null && path.Length<=1024 && !path.Contains(@"\..\") && !path.Contains(@"\.\") &&
                    Regex.IsMatch(path,@"\A[a-zA-Z]:\\(?:[^<>:""/\\|?*\p{Cc}\p{Cf}]+\\)*\z");
            }
            internal void AddAlias(string root,string target,Func<string,FileAttributes> attributes) {
                // SUBST is not registered with mount manager. Resolve only
                // known local roots, without following links to remote targets.
                string volume;
                if(target.Length<7 || !target.StartsWith(@"\??\",StringComparison.Ordinal) ||
                    !paths.TryGetValue(target.Substring(4,3),out volume) || volume==null)return;
                string path=target.Substring(4);
                if(!path.EndsWith(@"\",StringComparison.Ordinal))path+=@"\";
                if(!ValidMount(path)) { failed=true; return; }
                int depth=0;
                for(int end=3;end<path.Length;end++) {
                    if(path[end]!='\\')continue;
                    if(++depth>64) { failed=true; return; }
                    string nested;
                    if(paths.TryGetValue(path.Substring(0,end+1),out nested)) {
                        if(nested==null)return;
                        volume=nested; continue;
                    }
                    FileAttributes flags;
                    try {flags=attributes(path.Substring(0,end));}
                    catch(Win32Exception ex) { Fault(ex.NativeErrorCode); return; }
                    if((flags & (FileAttributes.Directory|FileAttributes.ReparsePoint|FileAttributes.Offline))
                        !=FileAttributes.Directory) { failed=true; return; }
                }
                Add(root,volume);
            }
            static FileAttributes FolderAttributes(string path) {
                FileAttributes flags=GetFileAttributesW(@"\\?\"+path);
                if(flags==(FileAttributes)(-1))throw new Win32Exception(Marshal.GetLastWin32Error());
                return flags;
            }
            internal void Add(string path,string volume) {
                if(!ValidMount(path) || String.IsNullOrEmpty(volume)) { failed=true; return; }
                string prior;
                if(paths.TryGetValue(path,out prior)) {
                    if(!String.Equals(prior,volume,StringComparison.OrdinalIgnoreCase)) {
                        // A mount moved mid-enumeration. Suppress both claims.
                        paths[path]=null;
                        failed=true;
                    }
                } else if(paths.Count<MaxPaths) paths.Add(path,volume);
                else failed=true;
            }
            internal static bool Writable(uint flags) { return (flags & 0x00080000)==0; } // FILE_READ_ONLY_VOLUME
            void AddVolume(string volume,ref char[] buffer) {
                uint size;
                if(!GetVolumePathNamesForVolumeNameW(volume,buffer,buffer.Length,out size)) {
                    int code=Marshal.GetLastWin32Error();
                    if(code!=234 || size<=buffer.Length || size>32768) { Fault(code); return; }
                    buffer=new char[size];
                    if(!GetVolumePathNamesForVolumeNameW(volume,buffer,buffer.Length,out size)) {
                        Fault(Marshal.GetLastWin32Error()); return;
                    }
                }
                if(size>buffer.Length) { failed=true; return; }
                if(size<=1 || buffer[0]=='\0') return; // hidden and unmounted partitions
                DriveType type=GetDriveTypeW(volume);
                if(type==DriveType.Unknown || type==DriveType.NoRootDirectory)failed=true;
                if(type!=DriveType.Fixed)return;
                // Request only the capability flags, never labels or serials.
                uint flags;
                if(!GetVolumeInformationW(volume,IntPtr.Zero,0,IntPtr.Zero,IntPtr.Zero,out flags,IntPtr.Zero,0)) {
                    Fault(Marshal.GetLastWin32Error()); return;
                }
                if(!Writable(flags))return;
                int start=0;
                for(int i=0;i<size;i++) if(buffer[i]=='\0') {
                    if(i==start)break;
                    Add(new string(buffer,start,i-start),volume);
                    start=i+1;
                }
            }
            internal void Enumerate() {
                var name=new StringBuilder(64);
                IntPtr handle=FindFirstVolumeW(name,name.Capacity);
                if(handle==new IntPtr(-1)) { Fault(Marshal.GetLastWin32Error()); return; }
                try {
                    char[] buffer=new char[512];
                    int count=0;
                    do {
                        if(++count>512) { failed=true; return; }
                        AddVolume(name.ToString(),ref buffer);
                    } while(FindNextVolumeW(handle,name,name.Capacity));
                    int result=Marshal.GetLastWin32Error();
                    if(result!=18)Fault(result); // ERROR_NO_MORE_FILES
                } finally { FindVolumeClose(handle); }

                char[] target=null;
                foreach(string root in Environment.GetLogicalDrives()) {
                    if(paths.ContainsKey(root))continue;
                    if(target==null)target=new char[32768];
                    int n=QueryDosDeviceW(root.Substring(0,2),target,target.Length);
                    if(n<=0) { Fault(Marshal.GetLastWin32Error()); continue; }
                    int end=Array.IndexOf(target,'\0',0,n);
                    if(end>=7)AddAlias(root,new string(target,0,end),FolderAttributes);
                }
            }
            internal DriveSnapshot Sample(long at,Func<string,DiskSpace> read) {
                var volumes=new Dictionary<string,int>(StringComparer.OrdinalIgnoreCase);
                var readings=new List<DiskSpace>();
                var rows=new List<object>();
                foreach(var pair in paths) {
                    if(pair.Value==null)continue;
                    int id;
                    if(!volumes.TryGetValue(pair.Value,out id)) {
                        id=readings.Count;
                        volumes.Add(pair.Value,id);
                        DiskSpace next=new DiskSpace();
                        try {
                            next=read(pair.Value);
                            if(!next.Valid)failed=true;
                        } catch(Win32Exception ex) { Fault(ex.NativeErrorCode); }
                        readings.Add(next);
                    }
                    var data=readings[id];
                    if(!data.Valid)continue;
                    double unit=(double)data.sectors*data.sectorBytes/MiB;
                    rows.Add(new {name=pair.Key,volumeId="v"+id.ToString(CultureInfo.InvariantCulture),
                        totalMiB=data.total*unit,usedMiB=data.used*unit,availableMiB=data.callerFree*unit,at});
                }
                string status=rows.Count==0 ? denied ? "denied" : "unavailable" :
                    failed || denied ? "partial" : "ok";
                return new DriveSnapshot(rows.ToArray(),status);
            }
        }
        internal static DriveSnapshot LocalDrives(long at) {
            // A device removed during this read must not open a Windows prompt.
            uint old;
            bool set=SetThreadErrorMode(GetThreadErrorMode()|1,out old);
            try {
                var index=new DriveIndex();
                index.Enumerate();
                return index.Sample(at,ReadSpace);
            } finally {
                if(set) { uint ignored; SetThreadErrorMode(old,out ignored); }
            }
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
                long driveAt=Now();
                if(details.NeedsDrives(currentTick,driveAt)) {
                    var drives=drivesProbe.Take(driveAt,180);
                    if (disposed) throw new ObjectDisposedException("LocalSampler");
                    details.Drives=drives;
                    details.DriveTick=currentTick;
                    details.DriveAt=driveAt;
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
                    device=DeviceSummary.WithLinks(nic), mounts=lastDrives.Items,
                    mountStatus=lastDrives.Status, processes=lastProcesses,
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
