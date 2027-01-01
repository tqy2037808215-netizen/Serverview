using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;

namespace Serverview {
    internal sealed class UpdateOffer {
        internal Version Version;
        internal long AssetId, Size;
        internal string Digest, Notes;
    }

    // Only these messages may cross the native boundary. In particular,
    // an HTTP exception can contain a signed URL, headers or proxy details.
    internal sealed class UpdateFailure : Exception {
        internal readonly bool NeedsAccess;
        internal UpdateFailure(string message, bool needsAccess = false) : base(message) {
            NeedsAccess = needsAccess;
        }
    }

    internal static class UpdateTransport {
        // Use GitHub's stable repository identity. Account handles are not
        // configuration, credential keys, diagnostics or UI strings.
        internal const long RepositoryId = 1518188913L;
        internal static readonly string RepositoryApi = "https://api.github.com/repositories/" +
            RepositoryId.ToString(CultureInfo.InvariantCulture);
        static readonly string Api = RepositoryApi + "/releases/";
        const int MaxDocument = 512 * 1024, MaxFile = 128 * 1024 * 1024;
        const string TimeoutMessage = "连接 GitHub 或读取更新超时，请检查网络后重试。";

        internal static UpdateOffer Check(Version current, string credential, CancellationToken cancel) {
            return Run(credential, cancel, 30, delegate(HttpClient client, CancellationToken token) {
                using (var response = Open(client, 0, credential, token))
                using (var json = new MemoryStream()) {
                    Copy(response, json, null, null, token);
                    return Parse(json.ToArray(), current);
                }
            });
        }

        internal static void Download(UpdateOffer offer, string credential, Stream destination, Action<long> progress,
                                      CancellationToken cancel) {
            cancel.ThrowIfCancellationRequested();
            if (offer == null || offer.AssetId <= 0 || offer.Size <= 0 || offer.Size > MaxFile ||
                !Regex.IsMatch(offer.Digest ?? "", @"\A[0-9a-fA-F]{64}\z"))
                throw new UpdateFailure("更新信息不完整，请重新检查版本。");
            Run(credential, cancel, 300, delegate(HttpClient client, CancellationToken token) {
                using (var response = Open(client, offer.AssetId, credential, token))
                    Copy(response, destination, offer, progress, token);
                return true;
            });
        }

        // Resolve a browser destination only after an explicit request. The
        // server controls no scheme, host, path suffix or shell arguments.
        internal static string ReleasePage(string credential,CancellationToken cancel) {
            return Run(credential,cancel,12,delegate(HttpClient client,CancellationToken token) {
                using (var response = Request(client,new Uri(RepositoryApi),false,credential,token))
                using (var json = new MemoryStream()) {
                    Copy(response,json,null,null,token);
                    return BrowserAddress(json.ToArray());
                }
            });
        }

        static string BrowserAddress(byte[] bytes) {
            try {
                var repo=Document<Project>(bytes);
                string owner=repo.owner==null?null:repo.owner.login as string;
                if (Integer(repo.id)!=RepositoryId ||
                    !String.Equals(repo.name as string,"Serverview",StringComparison.OrdinalIgnoreCase) ||
                    !Account(owner)) throw new SerializationException();
                return "https://github.com/"+owner+"/Serverview/releases";
            } catch { throw new UpdateFailure("无法确认项目的 GitHub 发行页，已取消打开。"); }
        }
        static bool Account(string value) {
            return !String.IsNullOrEmpty(value) && value.Length<=39 &&
                Regex.IsMatch(value,@"\A[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\z") && !value.Contains("--");
        }

        static HttpClientHandler Handler() {
            return new HttpClientHandler {
                SslProtocols = SslProtocols.Tls12, AllowAutoRedirect = false, UseCookies = false,
                UseDefaultCredentials = false, Credentials = null, DefaultProxyCredentials = null,
                AutomaticDecompression = DecompressionMethods.None, MaxResponseHeadersLength = 32
            };
        }

        static T Run<T>(string credential, CancellationToken cancel, int seconds,
                        Func<HttpClient, CancellationToken, T> operation) {
            cancel.ThrowIfCancellationRequested();
            if (!String.IsNullOrEmpty(credential) && !Regex.IsMatch(credential, @"\A[A-Za-z0-9_.~+/-]{1,1024}={0,2}\z"))
                throw new UpdateFailure("GitHub 授权格式有误，请重新设置。", true);
            using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel)) {
                deadline.CancelAfter(TimeSpan.FromSeconds(seconds));
                try {
                    // One short-lived connection group per operation keeps private
                    // requests independent of later checks using other credentials.
                    using (var client = new HttpClient(Handler()) { Timeout = TimeSpan.FromSeconds(20) }) {
                        T result = operation(client, deadline.Token);
                        deadline.Token.ThrowIfCancellationRequested();
                        return result;
                    }
                } catch (Exception ex) {
                    cancel.ThrowIfCancellationRequested();
                    if (deadline.IsCancellationRequested || ex is OperationCanceledException)
                        throw new UpdateFailure(TimeoutMessage);
                    if (ex is UpdateFailure) throw;
                    for (var inner = ex; inner != null; inner = inner.InnerException) {
                        var web = inner as WebException;
                        if (web != null && web.Status == WebExceptionStatus.Timeout)
                            throw new UpdateFailure(TimeoutMessage);
                        if (inner is AuthenticationException || web != null &&
                            (web.Status == WebExceptionStatus.TrustFailure || web.Status == WebExceptionStatus.SecureChannelFailure))
                            throw new UpdateFailure("无法验证 GitHub 的安全连接，请检查系统时间和网络。");
                    }
                    throw new UpdateFailure("无法连接 GitHub 或传输已中断，请检查网络后重试。");
                }
            }
        }

        // Some .NET Framework response streams ignore cancellation after the
        // headers arrive. Bound the wait even in that case. The stream can only
        // be reading into our private buffer, never writing to the user's file.
        static T WaitFor<T>(Task<T> task, CancellationToken token) {
            if (!task.IsCompleted) {
                try {
                    if (Task.WaitAny(new Task[] {task}, 30000, token) < 0) throw new UpdateFailure(TimeoutMessage);
                } catch {
                    task.ContinueWith(t => {
                        if (t.IsFaulted) { t.Exception.Handle(error => true); return; }
                        if (t.IsCanceled) return;
                        var late = t.Result as IDisposable;
                        if (late != null) { try { late.Dispose(); } catch {} }
                    }, TaskScheduler.Default);
                    throw;
                }
            }
            return task.GetAwaiter().GetResult();
        }

        // Never follow URLs from a release body or asset metadata. Only the
        // fixed REST endpoint can issue a temporary GitHub asset redirect.
        static bool DeliveryHost(Uri value) {
            if (value == null || !value.IsAbsoluteUri || value.Scheme != Uri.UriSchemeHttps ||
                value.Port != 443 || value.UserInfo.Length != 0 || value.Fragment.Length != 0 ||
                value.OriginalString.IndexOf('\\') >= 0) return false;
            switch (value.Host) {
                case "release-assets.githubusercontent.com":
                case "objects.githubusercontent.com":
                case "github-releases.githubusercontent.com": return true;
                default: return false;
            }
        }

        static HttpResponseMessage Open(HttpClient client, long assetId, string credential, CancellationToken token) {
            bool binary = assetId != 0;
            Uri target = new Uri(Api + (binary ? "assets/" + assetId.ToString(CultureInfo.InvariantCulture) : "latest"));
            return Request(client,target,binary,credential,token);
        }

        static HttpResponseMessage Request(HttpClient client, Uri target, bool binary, string credential, CancellationToken token) {
            for (int hop = 0; ; hop++) {
                token.ThrowIfCancellationRequested();
                using (var request = new HttpRequestMessage(HttpMethod.Get, target)) {
                    request.Headers.UserAgent.ParseAdd("Serverview-Windows");
                    request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue(binary ? "application/octet-stream" : "application/vnd.github+json"));
                    request.Headers.AcceptEncoding.Add(new StringWithQualityHeaderValue("identity"));
                    request.Headers.CacheControl = new CacheControlHeaderValue { NoCache = true, NoStore = true };
                    request.Headers.ConnectionClose = true;
                    if (hop == 0) {
                        request.Headers.Add("X-GitHub-Api-Version", "2026-03-10");
                        if (!String.IsNullOrEmpty(credential))
                            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
                    }
                    var response = WaitFor(client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token), token);
                    if (response.StatusCode == HttpStatusCode.OK) return response;
                    using (response) {
                        int status = (int)response.StatusCode;
                        if (status >= 300 && status < 400) {
                            if (!binary || hop >= 2 || (status != 302 && status != 307) || !DeliveryHost(response.Headers.Location))
                                throw new UpdateFailure("更新请求发生了不受支持的跳转，已停止。");
                            target = response.Headers.Location;
                            continue;
                        }
                        throw HttpError(response, hop == 0, binary);
                    }
                }
            }
        }

        static UpdateFailure HttpError(HttpResponseMessage response, bool api, bool binary) {
            int status = (int)response.StatusCode;
            IEnumerable<string> remaining;
            if (status == 429 || status == 403 && (response.Headers.Contains("Retry-After") ||
                response.Headers.TryGetValues("X-RateLimit-Remaining", out remaining) && String.Join("", remaining) == "0"))
                return new UpdateFailure("GitHub 暂时限制了请求频率，请稍后再试。");
            if (api && (status == 401 || status == 403))
                return new UpdateFailure("GitHub 授权无效或权限不足，请检查仓库内容的读取权限。", true);
            if (api && status == 404 && !binary)
                return new UpdateFailure("未找到正式发行版。仓库可能尚未发布版本，或需要授权才能访问。", true);
            if (binary && (status == 401 || status == 403 || status == 404 || status == 410))
                return new UpdateFailure("更新附件已变更或暂时无法访问，请重新检查版本。");
            return new UpdateFailure("GitHub 更新服务暂时不可用，请稍后重试。");
        }

        static void Copy(HttpResponseMessage response, Stream output, UpdateOffer asset, Action<long> progress, CancellationToken token) {
            token.ThrowIfCancellationRequested();
            long limit = asset == null ? MaxDocument : asset.Size;
            var content = response.Content;
            if (content == null || content.Headers.ContentRange != null || content.Headers.ContentEncoding.Count != 0 &&
                (content.Headers.ContentEncoding.Count != 1 || !content.Headers.ContentEncoding.Contains("identity")))
                throw new UpdateFailure("更新服务器返回的数据格式不受支持。");
            long? length = content.Headers.ContentLength;
            if (length.HasValue && (length <= 0 || length > limit || asset != null && length != asset.Size))
                throw new UpdateFailure("更新数据大小不符，已停止。请重新检查版本。");
            if (asset == null) {
                string type = content.Headers.ContentType == null ? "" : content.Headers.ContentType.MediaType;
                if (!String.Equals(type, "application/json", StringComparison.OrdinalIgnoreCase) &&
                    !String.Equals(type, "application/vnd.github+json", StringComparison.OrdinalIgnoreCase))
                    throw new UpdateFailure("未收到 GitHub 发行信息，请检查网络后重试。");
            }
            using (var input = WaitFor(content.ReadAsStreamAsync(), token))
            using (var hash = asset == null ? null : SHA256.Create()) {
                var buffer = new byte[65536];
                long count = 0;
                var tick = Stopwatch.StartNew();
                while (true) {
                    token.ThrowIfCancellationRequested();
                    int read = WaitFor(input.ReadAsync(buffer, 0, (int)Math.Min(buffer.Length, limit - count + 1), token), token);
                    token.ThrowIfCancellationRequested();
                    if (read == 0) break;
                    count += read;
                    if (count > limit) throw new UpdateFailure("更新数据超过预期大小，已停止。");
                    try { output.Write(buffer, 0, read); }
                    catch (IOException) { throw new UpdateFailure("无法保存更新，请检查磁盘空间和目录权限。"); }
                    catch (UnauthorizedAccessException) { throw new UpdateFailure("没有权限写入更新文件。"); }
                    if (hash == null) continue;
                    hash.TransformBlock(buffer, 0, read, buffer, 0);
                    if (progress != null && count < limit && tick.ElapsedMilliseconds >= 150) {
                        progress(count);
                        tick.Restart();
                    }
                }
                if (length.HasValue && count != length || asset != null && count != asset.Size)
                    throw new UpdateFailure("下载数据不完整，请重试。");
                if (hash == null) return;
                hash.TransformFinalBlock(new byte[0], 0, 0);
                if (!String.Equals(BitConverter.ToString(hash.Hash).Replace("-", ""), asset.Digest, StringComparison.OrdinalIgnoreCase))
                    throw new UpdateFailure("更新文件的 SHA-256 校验失败，已停止安装。请重新检查版本。");
                token.ThrowIfCancellationRequested();
                if (progress != null) progress(count);
            }
        }

        // Use explicit data contracts so duplicate known fields are rejected.
        // Keep primitive fields as objects until checked, preventing implicit
        // conversion from e.g. strings or fractional numbers to integers.
        [DataContract] sealed class Publisher {
            [DataMember] public object login { get; set; }
        }
        [DataContract] sealed class Project {
            [DataMember(IsRequired=true)] public object id { get; set; }
            [DataMember(IsRequired=true)] public object name { get; set; }
            [DataMember(IsRequired=true)] public Publisher owner { get; set; }
        }
        [DataContract] sealed class Release {
            [DataMember] public object html_url { get; set; }
            [DataMember] public Publisher author { get; set; }
            [DataMember(IsRequired=true)] public object tag_name { get; set; }
            [DataMember(IsRequired=true)] public object prerelease { get; set; }
            [DataMember(IsRequired=true)] public object draft { get; set; }
            [DataMember] public object body { get; set; }
            [DataMember] public Asset[] assets { get; set; }
        }
        [DataContract] sealed class Asset {
            [DataMember(IsRequired=true)] public object name { get; set; }
            [DataMember] public object id { get; set; }
            [DataMember] public object state { get; set; }
            [DataMember] public object size { get; set; }
            [DataMember] public object digest { get; set; }
        }

        static long Integer(object value) {
            return value is int ? (int)value : value is long ? (long)value : 0;
        }

        // A GitHub-generated changelog can include a compare link and
        // author mentions. Strip identifiers before crossing into WebView2.
        static string PlainNotes(Release release) {
            var text = new StringBuilder();
            foreach (char c in (release.body as string) ?? "") {
                if (text.Length >= 8192) break;
                if (c == '\r' || c == '\n' || c == '\t' ||
                    (!Char.IsControl(c) && Char.GetUnicodeCategory(c) != UnicodeCategory.Format)) text.Append(c);
            }
            string notes=text.ToString();
            var flags=RegexOptions.IgnoreCase|RegexOptions.CultureInvariant;
            notes=Regex.Replace(notes,@"(?:https?://|(?:www\.|api\.)?github\.com/)[^\s<>()\]]+","[链接]",flags);
            notes=Regex.Replace(notes,@"(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+","[已隐藏]",flags);
            if(notes.IndexOf('@')>=0) {
                notes=Regex.Replace(notes,@"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+","[邮箱]",flags);
                notes=Regex.Replace(notes,@"@[A-Za-z0-9][A-Za-z0-9_-]*","[账号]",flags);
            }
            var match=Regex.Match(release.html_url as string ?? "",@"\Ahttps://github\.com/([A-Za-z0-9-]{1,39})/",flags);
            foreach(string name in new[]{match.Success?match.Groups[1].Value:null,
                                           release.author==null?null:release.author.login as string}) {
                if(!Account(name))continue;
                notes=Regex.Replace(notes,@"(?<![A-Za-z0-9-])"+Regex.Escape(name)+@"(?![A-Za-z0-9-])","[账号]",flags);
            }
            notes=notes.Trim();
            if (notes.Length>4096) notes=notes.Substring(0,4096);
            if (notes.Length>0 && Char.IsHighSurrogate(notes[notes.Length-1])) notes=notes.Substring(0,notes.Length-1);
            return notes;
        }

        // The Framework JSON reader can synthesize a missing closing brace
        // at EOF, or swallow a second empty object. Require one complete
        // envelope even on a response without a declared Content-Length.
        static bool CompleteDocument(byte[] bytes) {
            if (bytes.Length == 0 || bytes.Length > MaxDocument) return false;
            var end = new char[18];
            bool quoted = false, escaped = false;
            char previous = '\0';
            int depth = 0;
            for (int i = 0; i < bytes.Length; i++) {
                char c = (char)bytes[i];
                if (quoted) {
                    if (c < ' ') return false;
                    if (escaped) escaped = false;
                    else if (c == '\\') escaped = true;
                    else if (c == '"') quoted = false;
                    continue;
                }
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue;
                if (depth == 0 && (previous != '\0' || c != '{')) return false;
                if (c == '0' && (previous == ':' || previous == '[' || previous == ',' || previous == '-') &&
                    i+1 < bytes.Length && bytes[i+1] >= '0' && bytes[i+1] <= '9') return false;
                if (c == '"') quoted = true;
                else if (c == '{' || c == '[') {
                    if (depth == end.Length) return false;
                    end[depth++] = c == '{' ? '}' : ']';
                } else if (c == '}' || c == ']') {
                    if (previous == ',' || end[--depth] != c) return false;
                }
                previous = c;
            }
            return depth == 0 && previous == '}';
        }

        static T Document<T>(byte[] bytes) {
            if (!CompleteDocument(bytes)) throw new SerializationException();
            var encoding=new UTF8Encoding(false,true);
            encoding.GetCharCount(bytes);
            var quota=new XmlDictionaryReaderQuotas { MaxDepth=18,MaxArrayLength=4096,MaxStringContentLength=MaxDocument };
            var contract=new DataContractJsonSerializer(typeof(T),
                new DataContractJsonSerializerSettings { MaxItemsInObjectGraph=8192 });
            using (var reader=JsonReaderWriterFactory.CreateJsonReader(bytes,0,bytes.Length,encoding,quota,null)) {
                var value=(T)contract.ReadObject(reader);
                if (!reader.EOF || value==null) throw new SerializationException();
                return value;
            }
        }

        static UpdateOffer Parse(byte[] bytes, Version current) {
            Release release;
            try {
                release=Document<Release>(bytes);
                if(release.body!=null)new UTF8Encoding(false,true).GetByteCount((string)release.body);
            } catch (Exception) { throw new UpdateFailure("GitHub 发行信息格式异常，请稍后重新检查。"); }
            if (release == null || !Object.Equals(release.prerelease, false) || !Object.Equals(release.draft, false))
                throw new UpdateFailure("未取得正式发行版。预发布版本和草稿不会用于更新。");
            var tag = release.tag_name as string;
            Version version;
            if (tag == null || !Regex.IsMatch(tag, @"\A[vV]?(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}\z") ||
                !Version.TryParse(tag.TrimStart('v','V'), out version) || version.Major >= 65535 || version.Minor >= 65535 || version.Build >= 65535)
                throw new UpdateFailure("发行版的版本号不符合要求，请查看发行页。");
            var offer = new UpdateOffer { Version=version, Notes="", Digest="" };
            if (version <= current) return offer;
            offer.Notes = PlainNotes(release);
            Asset selected = null;
            if (release.assets != null) foreach (var asset in release.assets) {
                if (asset == null || !(asset.name is string)) throw new UpdateFailure("发行版附件信息不完整。");
                if (!String.Equals((string)asset.name, "Serverview.exe", StringComparison.OrdinalIgnoreCase)) continue;
                if (selected != null) throw new UpdateFailure("发行版含有重名附件，无法确定更新文件。");
                selected = asset;
            }
            if (selected == null || !Object.Equals(selected.name, "Serverview.exe") || !Object.Equals(selected.state, "uploaded"))
                throw new UpdateFailure("新版尚未提供可用的 Serverview.exe 附件，请稍后再试。");
            offer.AssetId = Integer(selected.id);
            offer.Size = Integer(selected.size);
            if (offer.AssetId <= 0 || offer.Size <= 0 || offer.Size > MaxFile)
                throw new UpdateFailure("新版附件的编号或大小无效，无法更新。");
            string digest = selected.digest as string;
            if (digest == null || !Regex.IsMatch(digest, @"\Asha256:[0-9a-fA-F]{64}\z"))
                throw new UpdateFailure("新版附件缺少有效的 SHA-256 校验值，请稍后重新检查。");
            offer.Digest = digest.Substring(7).ToUpperInvariant();
            return offer;
        }
    }
}
