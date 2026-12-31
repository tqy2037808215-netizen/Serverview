using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Serverview {
    // A focus-refresh hint only. No credentials or file contents are read
    // here. Every login still resolves the target and verifies its host key.
    // Keep no open handles: a directory notification alone can miss a write
    // via another hard link and can interfere with renaming parent folders.
    internal sealed class CatalogChanges {
        [StructLayout(LayoutKind.Sequential)]
        struct FileInfo {
            public uint attributes, createLow, createHigh, accessLow, accessHigh, writeLow, writeHigh;
            public uint volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct BasicInfo {
            public long created, accessed, written, changed;
            public uint attributes;
        }
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
        static extern SafeFileHandle CreateFileW(string name,uint access,FileShare sharing,IntPtr security,
            FileMode mode,uint flags,IntPtr template);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",ExactSpelling=true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle,out FileInfo info);
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("kernel32.dll",ExactSpelling=true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle handle,int kind,out BasicInfo info,int size);

        struct Stamp {
            public uint volume, high, low, sizeHigh, sizeLow;
            public long created, written, changed;
        }
        static bool Exists(string path,bool directory) {
            try {
                var flags=File.GetAttributes(path);
                if((flags&FileAttributes.ReparsePoint)!=0 || ((flags&FileAttributes.Directory)!=0)!=directory)
                    throw new IOException();
                return true;
            }catch(FileNotFoundException){return false;}
             catch(DirectoryNotFoundException){return false;}
        }
        static string Parent(string variable,params string[] parts) {
            string folder=Environment.GetEnvironmentVariable(variable);
            if(String.IsNullOrEmpty(folder)||folder.Length<3 || folder[1]!=':' || (folder[2]!='\\' && folder[2]!='/'))
                throw new IOException();
            folder=Path.GetFullPath(folder);
            string dir=Path.GetPathRoot(folder);
            var drive=new DriveInfo(dir);
            if(drive.DriveType!=DriveType.Fixed || drive.DriveFormat!="NTFS")throw new IOException();
            // Check from the volume down. A redirected parent above Local
            // or the user directory could lead to another volume entirely.
            foreach(string segment in folder.Substring(dir.Length).Split(Path.DirectorySeparatorChar)) {
                if(segment.Length==0)continue;
                dir=Path.Combine(dir,segment);
                if(!Exists(dir,true))throw new IOException();
            }
            foreach(string part in parts) {
                dir=Path.Combine(dir,part);
                if(!Exists(dir,true))return null;
            }
            return dir;
        }
        static Stamp Read(string parent,string file) {
            if(parent==null)return new Stamp();
            string path=Path.Combine(parent,file);
            if(!Exists(path,false))return new Stamp();
            const uint attributesOnly=0x80,openReparsePoint=0x00200000;
            using(var handle=CreateFileW(path,attributesOnly,FileShare.ReadWrite|FileShare.Delete,
                IntPtr.Zero,FileMode.Open,openReparsePoint,IntPtr.Zero)) {
                FileInfo info;
                BasicInfo basic;
                if(handle.IsInvalid || !GetFileInformationByHandle(handle,out info) || info.links!=1 ||
                    !GetFileInformationByHandleEx(handle,0,out basic,Marshal.SizeOf(typeof(BasicInfo))) ||
                    basic.changed<=0 || ((FileAttributes)basic.attributes & (FileAttributes.ReparsePoint|FileAttributes.Directory))!=0)
                    throw new IOException();
                // A fast editor can overwrite equal-length content and restore
                // LastWriteTime within the same Windows clock tick. Do not
                // cache a still-fresh (or future) stamp or sleep on the UI.
                if(basic.changed>=DateTime.UtcNow.ToFileTimeUtc()-32*TimeSpan.TicksPerMillisecond)
                    throw new IOException();
                return new Stamp {volume=info.volume,high=info.indexHigh,low=info.indexLow,
                    sizeHigh=info.sizeHigh,sizeLow=info.sizeLow,created=basic.created,written=basic.written,changed=basic.changed};
            }
        }
        readonly Stamp config,book,labels;
        CatalogChanges() {
            var ssh=Parent("USERPROFILE",".ssh");
            var hosts=Parent("LOCALAPPDATA","Serverview","Hosts");
            config=Read(ssh,"config");
            book=Read(hosts,"connections.dpapi");
            labels=Read(hosts,"ssh-names.dpapi");
        }
        internal static CatalogChanges Start() {
            try { return new CatalogChanges(); }
            catch { return null; } // Unsupported or uncertain: reload normally.
        }
        internal bool Changed {
            get {
                var next=Start();
                return next==null || !config.Equals(next.config) || !book.Equals(next.book) || !labels.Equals(next.labels);
            }
        }
    }
}
