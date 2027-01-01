using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Serverview {
    internal sealed partial class Workbench {
        // UI-thread state. A fresh page owns a new epoch, and late work can
        // neither resurrect an offer nor send a command into a later page.
        Action<string> publishUpdate;
        CancellationTokenSource updateOperation, updateOpening;
        UpdateOffer updateOffer;
        UpdatePackage updatePackage;
        int updateRevision, updateEpoch;
        long updateBytes, updateChecked;
        string updatePhase;
        bool updateAuthorizing, updateApplying, updateTransition;
        bool trialStartup, trialChecking, trialIPC;
        DateTime automaticAfter;

        void AttachUpdates(Action<string> emit) {
            publishUpdate=emit;
            updateRevision=0;
            updateChecked=updateBytes=0;
            if (UpdateInstaller.Restoring)
                UpdateState("error","新版本未正常启动，已恢复原版本。请稍后重试或从发布页手动下载。");
            else UpdateState("idle","");
            Task.Run((Action)UpdateFiles.Prune);
        }
        void StopUpdates() {
            updateEpoch++;
            if (updateOpening!=null) { updateOpening.Cancel(); updateOpening=null; }
            publishUpdate=null;
            updateAuthorizing=updateApplying=updateTransition=false;
            var task=updateOperation;
            updateOperation=null;
            if (task!=null) task.Cancel();
            updateOffer=null;
            if (updatePackage!=null) updatePackage.Dispose();
            updatePackage=null;
        }
        void UpdateState(string phase,string message,bool needsAccess=false) {
            if (publishUpdate==null || closing || IsDisposed) return;
            updatePhase=phase;
            var candidate=updateOffer;
            var state=new {
                revision=++updateRevision, phase, message=message??"",
                access=UpdateAccess.Saved, needsAccess, checkedAt=updateChecked,
                version=candidate==null?"":candidate.Version.ToString(3),
                notes=candidate==null?"":candidate.Notes??"",
                bytes=updateBytes, total=candidate==null?0L:candidate.Size
            };
            publishUpdate(rpc.Serialize(new {type="update",state}));
        }
        bool UpdateVisible() {
            return !closing && !IsDisposed && loaded && !trialStartup && Visible && !trayHidden &&
                WindowState!=FormWindowState.Minimized && publishUpdate!=null && view!=null;
        }
        void UpdateCommand(string op,int req,Dictionary<string,object> message,Action<string> emit,
                           Action<int,string> reject) {
            object revision,manual;
            bool discard=op=="update.discard";
            bool needsRevision=op=="update.download" || op=="update.install" || discard;
            bool check=op=="update.check";
            bool cancel=op=="update.cancel";
            bool open=op=="update.open";
            bool access=op=="update.access";
            if (!(needsRevision || check || cancel || open || access) ||
                message.Count!=(needsRevision || check ? 3:2) ||
                (needsRevision && (!message.TryGetValue("revision",out revision) ||
                                   !(revision is int) || (int)revision!=updateRevision)) ||
                (check && (!message.TryGetValue("manual",out manual) || !(manual is bool)))) {
                reject(req,"更新状态已变化，请重新检查。");
                return;
            }
            if (cancel) {
                if (updateOperation!=null) updateOperation.Cancel();
                emit(rpc.Serialize(new {type="reply",req,value=true}));
                return;
            }
            if (!UpdateVisible() || updateApplying || updateAuthorizing || updateOpening!=null || confirming ||
                (updateOperation!=null && !open)) {
                reject(req,"更新操作暂不可用，请稍后重试。");
                return;
            }
            if (open) {
                OpenReleasePage(req,emit,reject);
                return;
            }
            bool install=op=="update.install";
            if (install || discard ? updatePackage==null || updatePhase!="ready" :
                updatePackage!=null || (needsRevision && updateOffer==null)) {
                reject(req,"更新状态已变化，请重新检查。");
                return;
            }
            emit(rpc.Serialize(new {type="reply",req,value=true}));
            if (discard) {
                updatePackage.Dispose();
                updatePackage=null;
                updateBytes=0;
                UpdateState("available","已移除下载的更新包。");
            } else if (install) ApplyUpdate();
            else if (access) ManageUpdateAccess();
            else if (check) {
                if (!(bool)message["manual"] && automaticAfter>DateTime.UtcNow) return;
                RunUpdate(false);
            } else RunUpdate(true);
        }

        async void OpenReleasePage(int req,Action<string> emit,Action<int,string> reject) {
            int epoch=updateEpoch,visibility=visibilityEpoch;
            if(updateOpening!=null) {
                reject(req,"正在核对发行页，请稍候。");
                return;
            }
            var opening=new CancellationTokenSource();
            updateOpening=opening;
            var cancel=opening.Token;
            try {
                confirming=true;
                DialogResult consent;
                try {
                    consent=MessageBox.Show(this,"将在浏览器中打开 GitHub 发行页。网页和地址栏会显示仓库所有者的账号。继续吗？",
                        "打开发行页",MessageBoxButtons.YesNo,MessageBoxIcon.Information,MessageBoxDefaultButton.Button2);
                } finally { confirming=false; }
                if (consent==DialogResult.Yes && UpdateVisible() && visibility==visibilityEpoch && epoch==updateEpoch) {
                    var url=await Task.Run(()=>UpdateTransport.ReleasePage(UpdateAccess.Read(),cancel));
                    if (UpdateVisible() && visibility==visibilityEpoch && epoch==updateEpoch && !cancel.IsCancellationRequested) {
                        using (Process.Start(new ProcessStartInfo(url) {UseShellExecute=true})) {}
                    }
                }
                if (epoch==updateEpoch) emit(rpc.Serialize(new {type="reply",req,value=true}));
            } catch (Exception) {
                if (epoch==updateEpoch) reject(req,"无法打开发行页，请检查网络或仓库访问权限。");
            } finally {
                if (updateOpening==opening) updateOpening=null;
                opening.Dispose();
            }
        }

        void ManageUpdateAccess() {
            int epoch=updateEpoch;
            updateAuthorizing=true;
            confirming=true;
            BeginInvoke(new Action(delegate {
                try {
                    if (!UpdateVisible() || epoch!=updateEpoch) return;
                    if (UpdateAccess.Edit(this,trayDark) && epoch==updateEpoch && UpdateVisible()) RunUpdate(false);
                } catch {
                    if (epoch==updateEpoch) UpdateState("error","未能打开本机授权设置，请稍后重试。",true);
                } finally {
                    confirming=false;
                    if (epoch==updateEpoch) updateAuthorizing=false;
                }
            }));
        }
        async void RunUpdate(bool download) {
            int epoch=updateEpoch;
            var controller=new CancellationTokenSource();
            var token=controller.Token;
            updateOperation=controller;
            var prior=updateOffer;
            if (!download) {
                automaticAfter=DateTime.UtcNow.AddHours(24);
                updateChecked=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                updateOffer=null;
            }
            updateBytes=0;
            UpdateState(download?"downloading":"checking","");
            UpdatePackage received=null;
            try {
                if (download) {
                    var interval=Stopwatch.StartNew();
                    Action<long> progress=n=>{
                        if (token.IsCancellationRequested || n<0 || n>prior.Size ||
                            (n!=prior.Size && interval.ElapsedMilliseconds<150)) return;
                        interval.Restart();
                        try {
                            BeginInvoke(new Action(delegate {
                                if (epoch!=updateEpoch || updateOperation!=controller || token.IsCancellationRequested ||
                                    n<=updateBytes || updatePhase!="downloading") return;
                                updateBytes=n;
                                UpdateState("downloading","");
                            }));
                        } catch (InvalidOperationException) {}
                    };
                    received=await Task.Run(()=>UpdatePackage.Fetch(prior,UpdateAccess.Read(),progress,token));
                    token.ThrowIfCancellationRequested();
                    if (epoch!=updateEpoch) return;
                    updatePackage=received;
                    received=null;
                    updateBytes=prior.Size;
                    UpdateState("ready","已核对文件摘要、发布者签名和版本。");
                } else {
                    var result=await Task.Run(()=>UpdateTransport.Check(UpdateFiles.Current,UpdateAccess.Read(),token));
                    token.ThrowIfCancellationRequested();
                    if (epoch!=updateEpoch) return;
                    if (result.Version>UpdateFiles.Current) {
                        updateOffer=result;
                        UpdateState("available","");
                    } else UpdateState("current",result.Version<UpdateFiles.Current ?
                        "当前版本高于 GitHub 上的最新正式版，不会降级。":"");
                }
            } catch (Exception ex) {
                if (epoch!=updateEpoch) return;
                updateBytes=0;
                if (token.IsCancellationRequested) {
                    updateOffer=prior;
                    UpdateState(prior==null?"idle":"available",download?"下载已取消。":"已取消检查。");
                } else {
                    var error=ex as UpdateFailure;
                    bool access=error!=null && error.NeedsAccess;
                    if (access) updateOffer=null;
                    string note=error!=null?error.Message:download?
                        "无法保存或验证更新，请检查本机空间和目录权限。":"未能检查更新，请稍后再试。";
                    UpdateState("error",note,access);
                }
            } finally {
                if (received!=null) received.Dispose();
                if (updateOperation==controller) updateOperation=null;
                controller.Dispose();
            }
        }

        const string BusyUpdate="还有活动任务或未保存的内容，请处理后重试。";
        async Task<bool> CanInstall(int epoch,int visibleAt) {
            if (epoch!=updateEpoch || !UpdateVisible() || visibilityEpoch!=visibleAt ||
                updatePackage==null || !updateApplying) return false;
            const string script=@"!document.hidden &&
                document.querySelectorAll('dialog[open]').length===1 &&
                !!document.querySelector('dialog.desktop-settings[open] [data-update-install]') &&
                !!document.querySelector('.desk[data-update-busy=false][data-dirty=false][data-terminal-history=false][data-transferring=false]') &&
                !document.querySelector('[data-transferring=true],[data-dirty=true],[data-terminal-history=true]')";
            var probe=view.CoreWebView2.ExecuteScriptAsync(script);
            return await Task.WhenAny(probe,Task.Delay(2200))==probe && await probe=="true" &&
                   epoch==updateEpoch && visibilityEpoch==visibleAt && UpdateVisible() && updateApplying;
        }
        async void ApplyUpdate() {
            int epoch=updateEpoch, visibleAt=visibilityEpoch;
            var package=updatePackage;
            updateApplying=confirming=true;
            string message="更新包已保留，可稍后重启。";
            UpdateState("installing","正在核对当前任务…");
            try {
                if (!await CanInstall(epoch,visibleAt)) { message=BusyUpdate; return; }
                string prompt="重启并更新到 Serverview "+package.Offer.Version.ToString(3)+"？\n\n"+
                    "将替换当前程序并重新启动。监控连接会断开，主机资料和设置会保留。\n\n"+UpdateFiles.DisplayPath(UpdateFiles.Executable);
                if (MessageBox.Show(this,prompt,"确认更新",MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)!=DialogResult.Yes) return;
                if (!await CanInstall(epoch,visibleAt)) { message=BusyUpdate; return; }
                view.Enabled=false;
                updateTransition=true;
                UpdateState("installing","正在准备重启…");
                using (var installer=await Task.Run(()=>UpdateInstaller.Prepare(package))) {
                    if (!await CanInstall(epoch,visibleAt)) { message=BusyUpdate; return; }
                    installer.Commit();
                    closing=true;
                    Close();
                }
            } catch (UpdateFailure error) { message=error.Message; }
            catch { message=UpdateFiles.NotWritable; }
            finally {
                confirming=false;
                if (epoch==updateEpoch && !IsDisposed && !closing) {
                    updateApplying=updateTransition=false;
                    if (view!=null) view.Enabled=true;
                    UpdateState("ready",message);
                }
            }
        }

        // The worker waits for this particular process, not just an arbitrary
        // successful launch. Require both the page and a native bridge reply.
        async void StartUpdateTrial() {
            if (!UpdateInstaller.IsStarting) return;
            trialStartup=true;
            Enabled=false;
            await Task.Delay(45000);
            if (trialStartup) FailUpdateTrial();
        }
        void FailUpdateTrial() {
            if (closing || IsDisposed || !trialStartup) return;
            closing=true;
            Environment.ExitCode=2;
            Close();
        }
        async void CheckUpdateTrial() {
            if (!trialStartup || trialChecking || !loaded || !trialIPC || closing) return;
            trialChecking=true;
            try {
                string ok=await view.CoreWebView2.ExecuteScriptAsync("!!document.querySelector('.desk[data-update-busy]')");
                if (closing || IsDisposed || ok!="true" || transportFailed || child==null || child.HasExited ||
                    !await Task.Run((Func<bool>)UpdateInstaller.ConfirmStartup)) {
                    FailUpdateTrial();
                    return;
                }
                if (!trialStartup || closing || IsDisposed || !loaded || transportFailed || child==null || child.HasExited) {
                    FailUpdateTrial();
                    return;
                }
                Enabled=true;
                view.Focus();
                UpdateInstaller.CommitStartup();
                trialStartup=false;
            } catch { FailUpdateTrial(); }
        }
    }
}
