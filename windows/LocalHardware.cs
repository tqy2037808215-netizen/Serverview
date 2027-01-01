using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Management;
using System.Threading.Tasks;

namespace Serverview {
    // Requested by the local device dialog only. The sampler never starts WMI.
    internal static class LocalHardware {
        const int TimeoutMs = 2500;
        const int CacheSeconds = 45;
        const double MiB = 1048576.0;
        static readonly object[] Empty = new object[0];
        static readonly Inventory shared = new Inventory(Read, TimeoutMs);

        internal static Task<object> GetAsync() {
            return shared.GetAsync(Stopwatch.GetTimestamp());
        }

        // Only completed, immutable sections are published. A blocked provider
        // can neither mutate a returned result nor cause further work to queue.
        internal sealed class Snapshot {
            internal volatile bool Closed, Partial;
            internal volatile object System = new object();
            internal volatile object[] Storage = Empty, Modules = Empty, Video = Empty;

            internal bool Accept(int index, int limit) {
                if (index >= limit) Partial = true;
                return !Closed && index < limit;
            }

            internal object Finish(bool timedOut) {
                Closed = true;
                return new { system=System, storage=Storage, modules=Modules, video=Video, partial=timedOut || Partial };
            }
        }

        internal sealed class Inventory {
            readonly object gate = new object();
            readonly Action<Snapshot> read;
            readonly int timeout;
            long started;
            Task worker;
            Task<object> result;

            internal Inventory(Action<Snapshot> read, int timeout) {
                this.read = read;
                this.timeout = timeout;
            }

            internal Task<object> GetAsync(long now) {
                lock (gate) {
                    if (result != null && (!result.IsCompleted || !worker.IsCompleted ||
                        now-started < CacheSeconds*Stopwatch.Frequency)) return result;
                    var snapshot = new Snapshot();
                    started = now;
                    worker = Task.Run(() => {
                        try { if (!snapshot.Closed) read(snapshot); }
                        catch (Exception) { snapshot.Partial=true; } // No provider messages in the UI.
                    });
                    result = WaitAsync(snapshot, worker);
                    return result;
                }
            }

            async Task<object> WaitAsync(Snapshot snapshot, Task work) {
                // EnumerationOptions.Timeout bounds MoveNext, but not scope
                // connection or Get(). Keep the worker slot until native return.
                Task completed = await Task.WhenAny(work, Task.Delay(timeout)).ConfigureAwait(false);
                return snapshot.Finish(completed != work);
            }
        }

        static ulong? Unsigned(object value) {
            if (value is ulong) return (ulong)value;
            if (value is uint) return (uint)value;
            if (value is ushort) return (ushort)value;
            if (value is byte) return (byte)value;
            if (value is int && (int)value >= 0) return (uint)(int)value;
            if (value is long && (long)value >= 0) return (ulong)(long)value;
            return null;
        }

        static double? Capacity(object value, uint alignment) {
            ulong bytes = Unsigned(value) ?? 0;
            return bytes > 0 && bytes <= Int64.MaxValue && bytes % alignment == 0 ?
                (double?)(bytes / MiB) : null;
        }

        internal static object Module(object bytes, object type) {
            double? total = Capacity(bytes, 1024);
            if (!total.HasValue) return null;
            string kind = null;
            // SMBIOSMemoryType is the raw Type 17 byte, not CIM MemoryType.
            // DMTF DSP0134 v3.7.1 section 7.18.2, table 77.
            switch (Unsigned(type)) {
                case 0x12: kind="DDR"; break;
                case 0x13: kind="DDR2"; break;
                case 0x14: kind="DDR2 FB-DIMM"; break;
                case 0x18: kind="DDR3"; break;
                case 0x1a: kind="DDR4"; break;
                case 0x1b: kind="LPDDR"; break;
                case 0x1c: kind="LPDDR2"; break;
                case 0x1d: kind="LPDDR3"; break;
                case 0x1e: kind="LPDDR4"; break;
                case 0x22: kind="DDR5"; break;
                case 0x23: kind="LPDDR5"; break;
            }
            return new { totalMiB=total.Value, kind };
        }

        internal static bool Disk(SortedDictionary<int,object> disks, object number, object label, object bytes) {
            ulong index = Unsigned(number) ?? UInt64.MaxValue;
            if (index > 65535) return false;
            int id = (int)index;
            // A disk changed during enumeration. Never choose between claims.
            if (disks.ContainsKey(id)) { disks[id] = null; return false; }
            double? size = Capacity(bytes, 512);
            disks[id] = size.HasValue ? new {
                name="磁盘 "+id.ToString(CultureInfo.InvariantCulture),
                model=LocalSampler.DeviceSummary.Model(label as string), totalMiB=size.Value
            } : null;
            return size.HasValue;
        }

        // Windows DriverVer has four decimal components, each below 65535.
        static string DriverVersion(string value) {
            if (value == null || value.Length > 23) return null;
            string[] parts = value.Split('.');
            if (parts.Length != 4) return null;
            bool present = false;
            foreach (string part in parts) {
                ushort n;
                foreach (char c in part) if (c < '0' || c > '9') return null;
                if (part.Length > 5 || !UInt16.TryParse(part, NumberStyles.None,
                    CultureInfo.InvariantCulture, out n) || n == UInt16.MaxValue) return null;
                present |= n != 0;
            }
            return present ? value : null;
        }

        internal static object Controller(object label, object version) {
            string name = LocalSampler.DeviceSummary.Model(label as string);
            return name == null ? null : new { name, driver=DriverVersion(version as string) };
        }

        enum Section { Memory, Video, Storage }

        static void Query(Snapshot snapshot, Section section) {
            if (snapshot.Closed) return;
            const string cim = @"\\.\root\cimv2";
            const string storage = @"\\.\root\Microsoft\Windows\Storage";
            string scope = cim, select;
            switch (section) {
                case Section.Memory: select = "SELECT Capacity,SMBIOSMemoryType FROM Win32_PhysicalMemory"; break;
                case Section.Video: select = "SELECT Name,DriverVersion FROM Win32_VideoController"; break;
                case Section.Storage: scope = storage; select = "SELECT Number,Model,Size FROM MSFT_Disk"; break;
                default: return;
            }
            var values = new List<object>();
            var disks = new SortedDictionary<int,object>();
            var options = new EnumerationOptions {
                ReturnImmediately=true, Rewindable=false, Timeout=TimeSpan.FromMilliseconds(TimeoutMs)
            };
            int count = 0, limit = section == Section.Memory ? 256 : 64;
            try {
                using (var searcher = new ManagementObjectSearcher(scope, select, options))
                using (var rows = searcher.Get())
                using (var iterator = rows.GetEnumerator()) {
                    while (!snapshot.Closed && iterator.MoveNext())
                    using (var row = iterator.Current) {
                        // An extra row distinguishes actual truncation from an exact fit.
                        if (!snapshot.Accept(count++, limit)) break;
                        try {
                            object value = null;
                            switch (section) {
                                case Section.Memory:
                                    value=Module(row["Capacity"],row["SMBIOSMemoryType"]);
                                    if (value == null) snapshot.Partial=true;
                                    break;
                                case Section.Video: value=Controller(row["Name"],row["DriverVersion"]); break;
                                case Section.Storage:
                                    if (!Disk(disks,row["Number"],row["Model"],row["Size"])) snapshot.Partial=true;
                                    break;
                            }
                            if (value != null) values.Add(value);
                        } catch (ManagementException) { snapshot.Partial=true; }
                    }
                }
            } catch (Exception) { snapshot.Partial=true; }
            if (snapshot.Closed) return;
            switch (section) {
                case Section.Memory: snapshot.Modules=values.ToArray(); break;
                case Section.Video: snapshot.Video=values.ToArray(); break;
                case Section.Storage:
                    foreach (object disk in disks.Values) if (disk != null) values.Add(disk);
                    snapshot.Storage=values.ToArray();
                    break;
            }
        }

        static void Read(Snapshot snapshot) {
            try { snapshot.System=LocalSampler.DeviceSummary.Cached.Value; }
            catch (Exception) { snapshot.Partial=true; }
            Query(snapshot, Section.Memory);
            Query(snapshot, Section.Video);
            Query(snapshot, Section.Storage);
        }
    }
}
