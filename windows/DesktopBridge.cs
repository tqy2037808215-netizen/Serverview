using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Serverview {
    // All page content is embedded. The message channel accepts commands only
    // from the main, fixed document. There is no local HTTP or TCP API.
    internal sealed partial class Workbench {
        CancellationTokenSource live;
        Process child;
        BlockingCollection<string> queue;
        int generation;
        volatile int transportGeneration;
        volatile bool transportFailed;
        // A catalog-only helper owns no SSH connection, folder grant or job.
        // A single stateful request pins that process for the rest of its life.
        System.Windows.Forms.Timer catalogIdle;
        int catalogPending;
        bool catalogOnly;
        CatalogChanges catalogChanges;
        bool localSampling;
        int localGeneration;
        volatile int localEpoch;
        Action updateLocal;
        Action<bool> visibilityChanged;
        volatile int visibilityEpoch;
        sealed class LocalOperations {
            public int Stream, Epoch;
            public LocalProcesses Controls;
            public Func<Task<bool>> Refresh;
            public int Busy;
        }
        volatile LocalOperations localOperations;
        readonly JavaScriptSerializer rpc = new JavaScriptSerializer {MaxJsonLength=24*1024*1024,RecursionLimit=14};
        static readonly HashSet<string> Allowed = new HashSet<string> {
            "profiles","profiles.rename","profiles.describe","connect","connect.cancel","trust","monitor","monitor.set","monitor.pause","monitor.details","disconnect","cancel","transfer","book.load","book.save","book.remove",
            "process.refresh","process.prepare","process.terminate",
            "list","read","save","version","mkdir","remove","move","files.retry","pty.open","pty.resize","pty.write","pty.close"
        };
        static string EmbeddedText(string name) {
            using (var stream = typeof(Workbench).Assembly.GetManifestResourceStream(name))
            using (var reader = new StreamReader(stream, Encoding.UTF8))
                return reader.ReadToEnd();
        }

        void StopSource() {
            StopUpdates();
            visibilityChanged=null;
            localOperations=null;
            DetachTray();
            generation++;
            if (live!=null) live.Cancel();
            live=null;
            localSampling=false;
            StopTransport();
        }
        void StopTransport(bool idle=false) {
            if(!idle)catalogChanges=null;
            transportGeneration++;
            if(catalogIdle!=null){catalogIdle.Dispose();catalogIdle=null;}
            if(queue!=null)queue.CompleteAdding();
            queue=null;
            var exited=child;
            child=null;
            if(exited!=null) {
                // Closing stdin requests transfer cancellation and cleanup before disconnect.
                Action release=delegate {
                    try {
                        if(!exited.WaitForExit(2600))exited.Kill();
                    } catch { }
                    exited.Dispose();
                };
                if(idle)Task.Run(release);else release();
            }
        }
        static bool CatalogRequest(string op) {
            return op=="profiles" || op=="profiles.rename" || op=="profiles.describe" || op=="book.load" ||
                op=="book.save" || op=="book.remove";
        }
        // One explicit set of remote transport IDs. An empty array pauses
        // remote sampling. Missing or malformed arrays must never do so.
        static bool ValidMonitorSet(Dictionary<string,object> msg) {
            object value;
            if(msg.Count!=4 || !msg.TryGetValue("op",out value) || !Object.Equals(value,"monitor.set") ||
               !msg.TryGetValue("req",out value) || !(value is int) || (int)value<=0 ||
               !msg.TryGetValue("ticket",out value) || !(value is int || value is long || value is decimal))return false;
            decimal ticket=Convert.ToDecimal(value);
            if(ticket<=0 || ticket>9007199254740991m || decimal.Truncate(ticket)!=ticket)return false;
            if(!msg.TryGetValue("hosts",out value))return false;
            var hosts=value as System.Collections.IList;
            if(hosts==null || hosts.Count>12)return false;
            var seen=new HashSet<string>(StringComparer.Ordinal);
            foreach(object entry in hosts) {
                string id=entry as string;
                if(String.IsNullOrEmpty(id) || id=="local" || id.Length>90 || !seen.Add(id) ||
                   !System.Text.RegularExpressions.Regex.IsMatch(id,@"\A[A-Za-z0-9_-]+\z"))return false;
            }
            // JavaScriptSerializer may decode an integral ticket as decimal.
            // The bridge requires an integer token on the wire.
            msg["ticket"]=(long)ticket;
            return true;
        }
        // Only explicit, typed opens can start a local console. In particular
        // an empty or missing SSH target must never fall back to this machine.
        static bool ValidTerminalRequest(string op, Dictionary<string,object> msg) {
            object value;
            if(!msg.TryGetValue("host",out value) || String.IsNullOrWhiteSpace(value as string))return false;
            bool local=(string)value=="local";
            if(!msg.TryGetValue("session",out value) || String.IsNullOrWhiteSpace(value as string))return false;
            // The envelope has exactly four fields: op, req, host, session.
            if(op=="pty.close")return msg.Count==4;
            if(op=="pty.write")return msg.Count==5 && msg.TryGetValue("data",out value) &&
                value is string && ((string)value).Length<=1024*1024;
            if(op!="pty.open" && op!="pty.resize")return false;
            if(!msg.TryGetValue("cols",out value) || !(value is int) || (int)value<1 || (int)value>1500 ||
               !msg.TryGetValue("rows",out value) || !(value is int) || (int)value<1 || (int)value>800)return false;
            if(!local || op=="pty.resize")return msg.Count==6;
            return msg.Count==7 && msg.TryGetValue("shell",out value) &&
                (Object.Equals(value,"powershell") || Object.Equals(value,"cmd"));
        }
        void ArmCatalogIdle() {
            if(!catalogOnly || catalogPending!=0 || transportFailed || child==null)return;
            if(catalogIdle==null) {
                int epoch=transportGeneration;
                var timer=new System.Windows.Forms.Timer { Interval=6000 };
                catalogIdle=timer;
                timer.Tick+=delegate {
                    if(epoch!=transportGeneration || timer!=catalogIdle)return;
                    timer.Stop();
                    if(catalogOnly && catalogPending==0 && !closing && !transportFailed &&
                        child!=null && !child.HasExited)StopTransport(true);
                };
            }
            catalogIdle.Start();
        }
        // Fixed local inventory only. No request parameter is used as a
        // namespace, host, query or command. The channel checks page life.
        async void ShowLocalHardware(int id,Action<string> emit,Action<int,string> reject) {
            try {
                var inventory=await LocalHardware.GetAsync();
                emit(rpc.Serialize(new {type="reply",req=id,value=inventory}));
            } catch { reject(id,"暂时无法取得本机补充规格。"); }
        }
        void AttachSource(CoreWebView2 core, WebView2 browser) {
            int session=++generation;
            var sessionCancel=new CancellationTokenSource();
            live=sessionCancel;
            var token=sessionCancel.Token;
            bool attached=false;
            Action<string> emit = json => {
                if(IsDisposed||closing||token.IsCancellationRequested||session!=generation||browser!=view)return;
                try {core.PostWebMessageAsJson(json);}catch {}
            };
            Action<int,string> reject = (id,reason) => emit(rpc.Serialize(new {type="reply",req=id,error=reason}));
            string keyPath=null;
            string keyToken=null;
            core.WebMessageReceived += (sender, ev) => {
                if(closing||session!=generation||view!=browser||core.Source!=Home||ev.Source!=Home)return;
                int id=0;
                try {
                    var msg=rpc.Deserialize<Dictionary<string,object>>(ev.WebMessageAsJson);
                    if(msg==null||!msg.ContainsKey("op")||!(msg["op"] is string))return;
                    string op=(string)msg["op"];
                    if(op=="ready") {
                        if(attached)return;
                        attached=true;
                        try {
                            StartTransport(emit,session,token);
                        } catch {
                            transportFailed=true;
                            emit(rpc.Serialize(new {type="fatal",error="未能启动连接组件。"}));
                        }
                        bool tray=AttachTray(emit);
                        // Window visibility affects painting and process confirmations,
                        // never the sampler, its cadence, or its counter baselines.
                        visibilityChanged=background=>{
                            InvalidateTrayActions();
                            if(background){
                                visibilityEpoch++;
                                var current=localOperations;
                                if(current!=null)current.Controls.CancelConfirmation();
                            }
                            emit(rpc.Serialize(new {type="window.visibility",background,visibility=visibilityEpoch}));
                        };
                        emit(rpc.Serialize(new {type="capabilities",hardware=true,book=true,catalogCheck=true,tray,
                            background=!Visible || trayHidden || WindowState==FormWindowState.Minimized,visibility=visibilityEpoch,
                            updates=true,
                            version=typeof(Workbench).Assembly.GetName().Version.ToString(3)}));
                        AttachUpdates(emit);
                        localEpoch=0;
                        localSampling=!msg.ContainsKey("local") || Flag(msg,"local");
                        RunLocal(session,emit,token);
                        return;
                    }
                    if(!attached || !msg.ContainsKey("req") || !(msg["req"] is int))return;
                    id=(int)msg["req"];
                    if(id<=0)return;
                    if(op.StartsWith("update.",StringComparison.Ordinal)) {
                        UpdateCommand(op,id,msg,emit,reject);
                        return;
                    }
                    if(updateTransition && op!="tray.state" && op!="local") {
                        reject(id,"正在准备更新，请稍后重试。");
                        return;
                    }
                    if(op=="tray.state" || op=="tray.hide") {
                        bool accepted=op=="tray.state" ? ApplyTrayState(msg) : HideToTray();
                        if(!accepted)reject(id,"系统托盘暂不可用。");
                        else emit(rpc.Serialize(new {type="reply",req=id,value=true}));
                        return;
                    }
                    if(op=="device.local"){
                        if(msg.Count!=2)reject(id,"设备信息请求无效。");
                        else ShowLocalHardware(id,emit,reject);
                        return;
                    }
                    if(op=="app.info"){
                        var info=new {guide=EmbeddedText("guide.txt"),notices=rpc.DeserializeObject(EmbeddedText("notices.json"))};
                        emit(rpc.Serialize(new {type="reply",req=id,value=info}));
                        return;
                    }
                    if(op=="bridge.restart"){
                        // Only replace a failed process. The local reader, page,
                        // terminal scrollback and unsaved drafts stay alive.
                        if(transportFailed){
                            keyToken=null;
                            keyPath=null;
                            StopTransport();
                            try { StartTransport(emit,session,token); }
                            catch {
                                transportFailed=true;
                                reject(id,"未能重新启动连接组件，请检查程序文件和应用数据目录。");
                                return;
                            }
                        }
                        emit(rpc.Serialize(new {type="reply",req=id,value=true}));
                        return;
                    }
                    if(op=="local"){
                        bool active=Flag(msg,"active");
                        bool restart=active && Flag(msg,"restart");
                        // A rejected request must not change the running reader's
                        // epoch, operation grants or demand. Re-announce a dead
                        // reader if its original end event was missed.
                        if(restart && updateLocal!=null){reject(id,"本机采样仍在运行");return;}
                        if(active && !restart && updateLocal==null){
                            emit(rpc.Serialize(new {type="end",id=localGeneration,status="unavailable"}));
                            reject(id,"本机采样已停止，请重新采样");
                            return;
                        }
                        if(msg.ContainsKey("epoch")&&msg["epoch"] is int){
                            int requestEpoch=(int)msg["epoch"];
                            if(requestEpoch<localEpoch){reject(id,"已忽略过期的本机采样请求");return;}
                            localEpoch=requestEpoch;
                        }
                        localSampling=active;
                        if(restart)RunLocal(session,emit,token);
                        if(updateLocal!=null)updateLocal();
                        emit(rpc.Serialize(new {type="reply",req=id,value=localSampling}));
                        return;
                    }
                    if(transportFailed){reject(id,"连接组件不可用，请先恢复。");return;}
                    if(op=="monitor.set" && !ValidMonitorSet(msg)){
                        reject(id,"刷新主机列表无效，请重新选择。");return;
                    }
                    if(op=="catalog.changed") {
                        bool changed=catalogChanges==null || catalogChanges.Changed;
                        emit(rpc.Serialize(new {type="reply",req=id,value=changed}));
                        return;
                    }
                    // Manual disconnect confirmations expire when hidden.
                    // A late cancelled login still needs its cleanup request.
                    if(op=="disconnect" && msg.ContainsKey("visibility")){
                        if(!Visible || trayHidden || WindowState==FormWindowState.Minimized ||
                           !Object.Equals(msg["visibility"],visibilityEpoch)){
                            reject(id,"窗口状态已变化，请重新确认断开连接。");return;
                        }
                        msg.Remove("visibility");
                    }
                    if(op.StartsWith("pty.",StringComparison.Ordinal)){
                        object target, epoch;
                        if(op=="pty.open" && msg.TryGetValue("host",out target) && Object.Equals(target,"local")){
                            if(!Visible || trayHidden || WindowState==FormWindowState.Minimized ||
                               !msg.TryGetValue("visibility",out epoch) || !Object.Equals(epoch,visibilityEpoch)){
                                reject(id,"窗口状态已变化，请重新选择本机终端。");return;
                            }
                            msg.Remove("visibility");
                        }
                        if(!ValidTerminalRequest(op,msg)){reject(id,"终端请求无效。");return;}
                    }
                    if(op=="process.prepare" || op=="process.terminate" || op=="process.refresh") {
                        object host, visibleAt;
                        if(!Visible || trayHidden || WindowState==FormWindowState.Minimized ||
                            !msg.TryGetValue("visibility",out visibleAt) || !Object.Equals(visibleAt,visibilityEpoch) ||
                            !msg.TryGetValue("host",out host) ||
                            !(host is string) || String.IsNullOrEmpty((string)host)){
                            reject(id,"请在当前主机的实时监控中操作。");return;
                        }
                        msg.Remove("visibility");
                        if((string)host=="local"){
                            LocalProcessAction(op,id,msg,emit,reject,token);
                            return;
                        }
                    }
                    if(op=="pickLocal") {
                        using(var folder=new FolderBrowserDialog {Description="选择允许 Serverview 使用的本机文件夹",ShowNewFolderButton=false}) {
                            if(folder.ShowDialog(this)!=DialogResult.OK){emit(rpc.Serialize(new {type="reply",req=id}));return;}
                            msg=new Dictionary<string,object>{{"op","root"},{"req",id},{"path",folder.SelectedPath}};
                        }
                    } else if(op=="pickKey"){
                        using(var dlg=new OpenFileDialog {Title="选择本机 SSH 私钥", CheckFileExists=true,Multiselect=false,RestoreDirectory=true}) {
                            if(dlg.ShowDialog(this)!=DialogResult.OK){emit(rpc.Serialize(new {type="reply",req=id}));return;}
                            keyToken=Guid.NewGuid().ToString("N");
                            keyPath=dlg.FileName;
                            emit(rpc.Serialize(new {type="reply",req=id,value=new {token=keyToken,name=Path.GetFileName(keyPath)}}));
                            return;
                        }
                    } else if(!Allowed.Contains(op)){
                        reject(id,"不支持此操作。");return;
                    } else {
                        // JSON decoders treat differently cased properties differently.
                        foreach(var item in msg.Keys) {
                            if(item!=item.ToLowerInvariant()||item=="keyfile"){reject(id,"请求参数不受支持。");return;}
                        }
                        if(op=="connect"&&msg.ContainsKey("keytoken")){
                            if(keyToken==null||!object.Equals(msg["keytoken"],keyToken)){reject(id,"请重新选择私钥。");return;}
                            msg["keyfile"]=keyPath;
                        }
                    }
                    // An idle exit is intentional. A failed transport always
                    // requires the existing manual recovery path, never replay.
                    if(session!=generation || token.IsCancellationRequested || closing)return;
                    if(child==null && !transportFailed) {
                        try { StartTransport(emit,session,token); }
                        catch {
                            transportFailed=true;
                            emit(rpc.Serialize(new {type="fatal",error="未能启动连接组件。"}));
                            return;
                        }
                    }
                    if(catalogOnly && op=="profiles") {
                        catalogChanges=null;
                        catalogChanges=CatalogChanges.Start();
                    }
                    string payload=rpc.Serialize(msg);
                    if(queue==null || child==null || child.HasExited || !queue.TryAdd(payload)) {
                        if(op=="profiles")catalogChanges=null;
                        reject(id,"连接组件不可用或正忙，请稍后重试。");return;
                    }
                    if(catalogOnly) {
                        if(catalogIdle!=null)catalogIdle.Stop();
                        if(CatalogRequest(op))catalogPending++;
                        else {catalogOnly=false;catalogChanges=null;}
                    }
                } catch {if(id>0)reject(id,"此请求未能提交。");}
            };
        }
        void StartTransport(Action<string> emit, int session, CancellationToken cancel) {
            int epoch=++transportGeneration;
            transportFailed=false;
            var start=new ProcessStartInfo {
                FileName=Path.Combine(Portable.Folder,"Serverview.Bridge.exe"),
                WorkingDirectory=Portable.Folder,
                UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,
                StandardOutputEncoding=new UTF8Encoding(false),StandardErrorEncoding=new UTF8Encoding(false)
            };
            var transport=new Process { StartInfo=start };
            try { if(!transport.Start())throw new IOException(); }
            catch { transport.Dispose(); throw; }
            child=transport;
            catalogOnly=true;
            catalogPending=0;
            ArmCatalogIdle();
            var messages=new BlockingCollection<string>(80);
            queue=messages;
            Action<string> fail=reason=>{
                if(epoch!=transportGeneration||transportFailed||cancel.IsCancellationRequested)return;
                transportFailed=true;
                messages.CompleteAdding();
                emit(rpc.Serialize(new {type="fatal",error=reason}));
            };
            // Consume diagnostics without logging credentials, filenames or shell output.
            transport.BeginErrorReadLine();
            Task.Run(delegate{
                try {
                    using(var output=new StreamWriter(transport.StandardInput.BaseStream,new UTF8Encoding(false),16384)){
                        output.NewLine="\n";
                        // An iterator retains its Current until the next item.
                        // Don't pin the previous editor save or login in an idle pipe.
                        string line;
                        while(messages.TryTake(out line,Timeout.Infinite)){
                            if(cancel.IsCancellationRequested||epoch!=transportGeneration||transportFailed)break;
                            output.WriteLine(line);line=null;
                            output.Flush();
                        }
                    }
                } catch {
                    if(!cancel.IsCancellationRequested&&!IsDisposed)
                        try{BeginInvoke(new Action(()=>fail("连接组件通信中断。")));}catch{}
                }
            });
            Task.Run(async delegate {
                var inflight=new SemaphoreSlim(16);
                try{
                    string line;
                    while((line=await transport.StandardOutput.ReadLineAsync())!=null){
                        if(cancel.IsCancellationRequested||epoch!=transportGeneration||transportFailed ||
                            line.Length>24*1024*1024){line=null;continue;}
                        // The async read can sleep indefinitely. Only the posted
                        // callback owns this frame, and only until WebView copied it.
                        string value=line;
                        line=null;
                        // Bounded backpressure keeps long-running PTY output off the UI queue.
                        if(!closing&&!IsDisposed&&session==generation) {
                            try{await inflight.WaitAsync(cancel);}catch(OperationCanceledException){continue;}
                            BeginInvoke(new Action(delegate {
                                try{
                                    if(epoch!=transportGeneration || transportFailed)return;
                                    // The five catalog operations return one reply each.
                                    // They never start streams or emit unsolicited events.
                                    if(catalogOnly && catalogPending>0) {
                                        catalogPending--;
                                        ArmCatalogIdle();
                                    }
                                    emit(value);
                                    if(trialStartup) { trialIPC=true; CheckUpdateTrial(); }
                                }finally{value=null;inflight.Release();}
                            }));
                        }
                    }
                } catch {}
                if(cancel.IsCancellationRequested||IsDisposed)return;
                try{BeginInvoke(new Action(()=>fail("连接组件已退出。")));}catch{}
            });
        }
        static int RequiredNumber(Dictionary<string,object> msg,string key) {
            object item;
            if(!msg.TryGetValue(key,out item) || !(item is int) || (int)item<0)
                throw new LocalProcessException("进程请求参数无效。");
            return (int)item;
        }
        static string RequiredIdentity(Dictionary<string,object> msg,string key) {
            object value;
            if(!msg.TryGetValue(key,out value) || !(value is string) || ((string)value).Length!=32)
                throw new LocalProcessException("进程核验信息无效。");
            return (string)value;
        }
        async void LocalProcessAction(string op,int id,Dictionary<string,object> msg,
                                     Action<string> emit,Action<int,string> reject,CancellationToken token) {
            var lease=localOperations;
            if(lease==null || Interlocked.CompareExchange(ref lease.Busy,1,0)!=0) {
                reject(id,"本机采集未就绪，或仍有进程操作正在进行。");return;
            }
            int visibleAt=visibilityEpoch;
            Func<bool> valid=()=>localOperations==lease && lease.Epoch==localEpoch &&
                visibleAt==visibilityEpoch && !token.IsCancellationRequested;
            try {
                if(RequiredNumber(msg,"stream")!=lease.Stream || RequiredNumber(msg,"epoch")!=lease.Epoch || !valid())
                    throw new LocalProcessException("本机采集已变化，请重新核对。");
                object result;
                if(op=="process.refresh"){
                    if(!await lease.Refresh() || !valid())throw new LocalProcessException("本机采集已暂停，请恢复后重试。");
                    result=true;
                }else{
                    var identity=RequiredIdentity(msg,"identity");
                    var pid=RequiredNumber(msg,"pid");
                    var gpu=RequiredNumber(msg,"gpu");
                    if(op=="process.prepare"){
                        result=await Task.Run(()=>lease.Controls.Prepare(identity,pid,gpu,valid));
                        if(!valid())throw new LocalProcessException("本机采集已变化，请重新核对。");
                    }else{
                        var proof=RequiredIdentity(msg,"token");
                        result=await Task.Run(()=>lease.Controls.Terminate(identity,pid,gpu,proof,valid));
                        if(valid()) {
                            // The result belongs to the submitted request, even
                            // if the follow-up observation loses its reader.
                            emit(rpc.Serialize(new {type="reply",req=id,value=result}));
                            try { await lease.Refresh(); } catch { /* A reply was already delivered. */ }
                            return;
                        }
                    }
                }
                emit(rpc.Serialize(new {type="reply",req=id,value=result}));
            }catch(LocalProcessException err){reject(id,err.Message);}
            catch {reject(id,"未能确认进程操作结果，请刷新后核对。");}
            finally {Interlocked.Exchange(ref lease.Busy,0);}
        }
        // This loop and the demand transitions run on the WinForms UI thread.
        // At most one background read can exist. Dropping demand disposes its
        // private reader (including any owned nvidia-smi process) and baselines.
        async void RunLocal(int session,Action<string> emit,CancellationToken token) {
            int stream=++localGeneration;
            var wake=new SemaphoreSlim(0,1);
            var details=new LocalSampler.DetailCache();
            TaskCompletionSource<bool> pending=null, refreshing=null;
            LocalOperations lease=null;
            Action revoke=delegate {
                if(localOperations==lease)localOperations=null;
                lease=null;
                details.Controls.CancelConfirmation();
                if(refreshing!=null){refreshing.TrySetResult(false);refreshing=null;}
                if(pending!=null){pending.TrySetResult(false);pending=null;}
            };
            bool active=false;
            int demandVersion=0;
            LocalSampler source=null;
            Action change=delegate {
                bool next=localSampling && session==generation && !token.IsCancellationRequested;
                if(lease!=null && lease.Epoch!=localEpoch)revoke();
                if(next==active)return;
                active=next;
                demandVersion++;
                if(!active)revoke();
                if(!active && source!=null){source.Dispose();source=null;}
                if(wake.CurrentCount==0)wake.Release();
            };
            updateLocal=change;
            try {
                int seq=0;
                emit(rpc.Serialize(new {type="start",id=stream,kind="local",at=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}));
                change();
                while(!token.IsCancellationRequested && session==generation) {
                    if(!active){await wake.WaitAsync(token);continue;}
                    // Debounce switching rapidly between panes without ever
                    // retaining a Windows reader for an inactive workspace.
                    if(source==null){
                        int version=demandVersion;
                        await Task.Delay(180,token);
                        if(!active || session!=generation || version!=demandVersion)continue;
                        source=new LocalSampler(details);
                    }
                    wake.Wait(0);
                    if(pending!=null){
                        refreshing=pending;pending=null;
                        Interlocked.Exchange(ref details.ProcessTick,0);
                    }
                    var read=source;
                    int epoch=localEpoch;
                    var clock=Stopwatch.StartNew();
                    object sample;
                    try {
                        using(token.Register(read.Dispose)) {
                            sample=await Task.Run(()=>read.Read(),token);
                        }
                    }catch(ObjectDisposedException){
                        if(source!=read || token.IsCancellationRequested)continue;
                        throw;
                    }
                    if(token.IsCancellationRequested || session!=generation)break;
                    if(!active || source!=read || epoch!=localEpoch)continue;
                    if(lease==null||lease.Epoch!=epoch) {
                        lease=new LocalOperations {Stream=stream,Epoch=epoch,Controls=details.Controls,
                            Refresh=delegate {
                                if(!active || token.IsCancellationRequested)return Task.FromResult(false);
                                if(pending==null)pending=new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                                if(wake.CurrentCount==0)wake.Release();
                                return pending.Task;
                            }};
                        localOperations=lease;
                    }
                    emit(rpc.Serialize(new {type="sample",id=stream,epoch,seq=++seq,reading=sample}));
                    if(refreshing!=null){refreshing.TrySetResult(true);refreshing=null;}
                    await wake.WaitAsync(Math.Max(300,5000-(int)clock.ElapsedMilliseconds),token);
                }
            } catch(OperationCanceledException) {}
            catch {if(!token.IsCancellationRequested)emit(rpc.Serialize(new {type="end",id=stream,status="unavailable"}));}
            finally {
                revoke();
                if(updateLocal==change){
                    updateLocal=null;
                }
                if(source!=null)source.Dispose();
                wake.Dispose();
            }
        }
    }
}
