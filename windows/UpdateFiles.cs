using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Serverview {
    // Neither a repository URL nor an installation path comes from the page.
    internal static class UpdateFiles {
        internal const int MaxBytes = 128 * 1024 * 1024;
        internal static string Executable { get { return typeof(UpdateFiles).Assembly.Location; } }
        internal static readonly Version Current = new Version(typeof(UpdateFiles).Assembly.GetName().Version.ToString(3));
        internal const string NotWritable = "无法在程序所在目录安全替换文件。请将 EXE 移到可写的本机文件夹，或在发布页手动下载。";
        internal const string InvalidPackage = "更新包未通过发布者签名或版本校验。原程序未更改，请重新检查版本。";
        const int SignatureLength = 384;
        static readonly byte[] Domain = Encoding.ASCII.GetBytes("Serverview:Release:RSA3072-SHA256:v1");

        [StructLayout(LayoutKind.Sequential)]
        struct FileInfoNative {
            public uint Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
            public uint Volume, High, Low, Links, IndexHigh, IndexLow;
        }
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle h, out FileInfoNative info);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern SafeFileHandle CreateFile(string file, uint access, FileShare share, IntPtr security,
                                               uint disposition, uint flags, IntPtr template);
        // Recovery prompts may be shared in screenshots. Retain location
        // context without publishing the local Windows account directory.
        internal static string DisplayPath(string path) {
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            if (!String.IsNullOrEmpty(home) && path.StartsWith(home.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase))
                return "%USERPROFILE%\\"+path.Substring(home.TrimEnd('\\').Length+1);
            return path;
        }
        internal static string RunningDigest() {
            try { using (var fs=OpenRead(Executable)) return Digest(fs); }
            catch { return ""; } // The workbench can still run from a non-updatable location.
        }
        internal static void RequireDirectory(string path) {
            if (String.IsNullOrEmpty(path) || path.Length < 3 || path[1] != ':' || path[2] != '\\' ||
                !String.Equals(Path.GetFullPath(path),path,StringComparison.OrdinalIgnoreCase))
                throw new UpdateFailure(NotWritable);
            var drive=new DriveInfo(Path.GetPathRoot(path)).DriveType;
            if (drive!=DriveType.Fixed && drive!=DriveType.Removable && drive!=DriveType.Ram)
                throw new UpdateFailure(NotWritable);
            for (var dir = new DirectoryInfo(path); dir != null; dir = dir.Parent) {
                if (!dir.Exists || (dir.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new UpdateFailure(NotWritable);
            }
        }
        internal static SafeFileHandle HoldDirectory(string path) {
            RequireDirectory(path);
            // Do not grant FILE_SHARE_DELETE to a directory being used for a handoff.
            SafeFileHandle handle = CreateFile(path, 0, FileShare.Read | FileShare.Write, IntPtr.Zero,
                                               3, 0x02000000 | 0x00200000, IntPtr.Zero);
            FileInfoNative info;
            if (handle.IsInvalid || !GetFileInformationByHandle(handle,out info) ||
                (info.Attributes & 0x410) != 0x10) {
                handle.Dispose();
                throw new UpdateFailure(NotWritable);
            }
            return handle;
        }
        internal static string Cache {
            get {
                var dir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                RequireDirectory(dir);
                foreach (var name in new[]{"Serverview","Updates"}) {
                    dir = Path.Combine(dir,name);
                    Directory.CreateDirectory(dir);
                    RequireDirectory(dir);
                }
                return dir;
            }
        }
        internal static FileStream OpenRead(string path, bool replacing = false) {
            if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                throw new UpdateFailure(NotWritable);
            var share = FileShare.Read | (replacing ? FileShare.Delete : 0);
            var input = File.Open(path, FileMode.Open, FileAccess.Read, share);
            FileInfoNative info;
            if (!GetFileInformationByHandle(input.SafeFileHandle, out info) || info.Links != 1 ||
                (info.Attributes & 0x410) != 0) {
                input.Dispose();
                throw new UpdateFailure(NotWritable);
            }
            return input;
        }
        internal static void CopyNew(Stream input, string target) {
            bool own = false;
            try {
                using (var output = File.Open(target, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    own = true;
                    input.Position = 0;
                    input.CopyTo(output);
                    output.Flush(true);
                }
            } catch {
                if (own) Discard(target);
                throw;
            }
        }
        internal static void Discard(string file) {
            try {
                if (!String.IsNullOrEmpty(file) && File.Exists(file) &&
                    (File.GetAttributes(file) & FileAttributes.ReparsePoint) == 0) File.Delete(file);
            } catch (IOException) {} catch (UnauthorizedAccessException) {}
        }
        internal static string Digest(Stream file) {
            file.Position = 0;
            using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(file)).Replace("-","");
        }
        internal static FileStream Match(string path, string digest, bool replacing = false) {
            var f = OpenRead(path,replacing);
            try {
                if (f.Length <= 0 || f.Length > MaxBytes || !String.Equals(Digest(f),digest,StringComparison.OrdinalIgnoreCase))
                    throw new UpdateFailure("文件内容已变化，已停止更新。");
                f.Position = 0;
                return f;
            } catch { f.Dispose(); throw; }
        }
        // The signature covers the complete PE and a domain separator. Trust is
        // anchored in this running version, never in metadata fetched alongside an EXE.
        static bool VerifyPublisher(Stream image) {
            long left = image.Length - SignatureLength;
            if (left <= Domain.Length || image.Length > MaxBytes) return false;
            image.Position = left - Domain.Length;
            foreach (var b in Domain) if (image.ReadByte() != b) return false;
            var signature = new byte[SignatureLength];
            if (image.Read(signature,0,signature.Length) != signature.Length) return false;
            image.Position = 0;
            var buf = new byte[64 * 1024];
            using (var sha = SHA256.Create()) {
                while (left > 0) {
                    int n = image.Read(buf,0,(int)Math.Min(left,buf.Length));
                    if (n <= 0) return false;
                    sha.TransformBlock(buf,0,n,buf,0);
                    left -= n;
                }
                sha.TransformFinalBlock(buf,0,0);
                using (var rsa = new RSACryptoServiceProvider(new CspParameters(24) { Flags=CspProviderFlags.CreateEphemeralKey })) {
                    rsa.ImportParameters(new RSAParameters { Modulus=Convert.FromBase64String(UpdateKey.Modulus),
                                                              Exponent=new byte[]{1,0,1} });
                    return rsa.VerifyHash(sha.Hash, CryptoConfig.MapNameToOID("SHA256"), signature);
                }
            }
        }
        internal static FileStream Verified(string path, UpdateOffer offer) {
            var f = Match(path,offer.Digest);
            try {
                if (offer.Version <= Current || offer.Version.Revision != -1 || offer.Size != f.Length || !VerifyPublisher(f))
                    throw new UpdateFailure(InvalidPackage);
                // Only ask Windows for version data after validating all signed bytes.
                var info = FileVersionInfo.GetVersionInfo(path);
                if (info.ProductName != "Serverview · GPU 训练工作台" || info.FileVersion != offer.Version.ToString(3)+".0")
                    throw new UpdateFailure(InvalidPackage);
                f.Position = 0;
                return f;
            } catch { f.Dispose(); throw; }
        }
        internal static void Prune() {
            try {
                string dir = Cache;
                foreach (var name in Directory.EnumerateFiles(dir,"sv-*")) {
                    if (!Regex.IsMatch(Path.GetFileName(name),@"\Asv-(?:load-[a-f0-9]{32}\.part|update-[a-f0-9]{32}\.exe)\z")) continue;
                    if (File.GetLastWriteTimeUtc(name) < DateTime.UtcNow.AddDays(-2)) Discard(name);
                }
            } catch (Exception) { /* Never block startup on a cache sweep. */ }
        }
    }

    internal sealed class UpdatePackage : IDisposable {
        internal readonly UpdateOffer Offer;
        internal readonly string FileName;
        readonly FileStream verified;
        UpdatePackage(string path, UpdateOffer offer) {
            Offer = offer;
            FileName = path;
            verified = UpdateFiles.Verified(path,offer);
        }
        internal static UpdatePackage Fetch(UpdateOffer offer, string credential, Action<long> progress,
                                            CancellationToken cancel) {
            var path = Path.Combine(UpdateFiles.Cache,"sv-load-"+Guid.NewGuid().ToString("N")+".part");
            bool remove = false;
            try {
                using (var data = File.Open(path,FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
                    remove = true;
                    UpdateTransport.Download(offer,credential,data,progress,cancel);
                    cancel.ThrowIfCancellationRequested();
                    data.Flush(true);
                }
                cancel.ThrowIfCancellationRequested();
                var result = new UpdatePackage(path,offer);
                remove = false;
                return result;
            } finally { if (remove) UpdateFiles.Discard(path); }
        }
        public void Dispose() {
            verified.Dispose();
            UpdateFiles.Discard(FileName);
        }
    }
}
