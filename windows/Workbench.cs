using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Serverview")]
[assembly: AssemblyProduct("Serverview · GPU 训练工作台")]
[assembly: AssemblyDescription("GPU 训练工作台")]
[assembly: AssemblyVersion("0.6.1.0")]

namespace Serverview {
    internal sealed partial class Workbench : Form {
        // The page and its assets are embedded. Only the fixed main document
        // receives application messages. No listening HTTP server is required.
        const string Home = "https://serverview.invalid/";
        WebView2 view;
        bool closing, loaded, confirming;
        readonly string profile;

        internal static int RunDesktop() {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try {
                using (var window = new Workbench()) {
                    bool ready = false;
                    window.Shown += delegate { ready = true; };
                    using (var receiver = new SingleInstance.Listener(SingleInstance.Name,
                        delegate { return ready && window.ActivateExisting(); })) {
                        Application.Run(window);
                    }
                }
                return Environment.ExitCode;
            } catch (Exception) {
                if (UpdateInstaller.IsStarting) return 2;
                MessageBox.Show("应用无法启动。请检查 WebView2 运行时和应用数据目录权限后重试。", "Serverview", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 1;
            }
        }

        Workbench() {
            Text = "Serverview · GPU 训练工作台";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = Color.FromArgb(245, 247, 250);
            AutoScaleMode = AutoScaleMode.Dpi;
            StartPosition = FormStartPosition.CenterScreen;
            var area = Screen.PrimaryScreen.WorkingArea;
            float scale;
            using (var g = CreateGraphics()) scale = g.DpiX / 96f;
            MinimumSize = new Size((int)(350 * scale), (int)(360 * scale));
            Size = new Size(Math.Min((int)(1440 * scale), (int)(area.Width * 0.94)),
                            Math.Min((int)(950 * scale), (int)(area.Height * 0.93)));
            // Reuse the desktop profile so theme and density survive upgrades.
            profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Serverview", "Desktop");
            Shown += async delegate {
                var screen = Screen.FromControl(this).WorkingArea;
                if (!screen.Contains(Bounds)) {
                    Width = Math.Min(Width,screen.Width);
                    Height = Math.Min(Height,screen.Height);
                    Location = new Point(screen.X + (screen.Width-Width)/2, screen.Y + (screen.Height-Height)/2);
                }
                StartUpdateTrial();
                await Initialize();
            };
            FormClosing += CheckExit;
            SetupTray();
            FormClosed += delegate { RemoveTray(); StopSource(); };
        }

        void RemoveViews() {
            StopSource();
            loaded = false;
            view = null;
            while (Controls.Count != 0) Controls[0].Dispose();
        }

        async Task Initialize() {
            RemoveViews();
            var browser = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = false };
            view = browser;
            Controls.Add(browser);
            try {
                var options = new CoreWebView2EnvironmentOptions();
                options.AdditionalBrowserArguments = "--disable-background-networking --disable-sync --disable-gpu --disable-gpu-compositing --disable-gpu-rasterization --disable-accelerated-2d-canvas --disable-accelerated-video-decode --disable-webgl";
                var environment = await CoreWebView2Environment.CreateAsync(null, profile, options);
                if (closing || view != browser) return;
                await browser.EnsureCoreWebView2Async(environment);
                if (closing || view != browser) return;
                var core = browser.CoreWebView2;
                bool? background=null;
                EventHandler reduce = delegate {
                    if(view!=browser||closing)return;
                    bool minimized=!Visible || WindowState==FormWindowState.Minimized;
                    if(background==minimized)return;
                    background=minimized;
                    if(visibilityChanged!=null)visibilityChanged(minimized);
                    try{core.MemoryUsageTargetLevel = minimized
                        ? CoreWebView2MemoryUsageTargetLevel.Low : CoreWebView2MemoryUsageTargetLevel.Normal;}catch{}
                };
                Resize += reduce;
                VisibleChanged += reduce;
                reduce(this,EventArgs.Empty);
                browser.Disposed += delegate { Resize -= reduce; VisibleChanged -= reduce; };
                var settings = core.Settings;
                settings.AreDevToolsEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;
                settings.AreDefaultContextMenusEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.AreHostObjectsAllowed = false;
                settings.IsWebMessageEnabled = true;
                AttachSource(core, browser);
                settings.IsPasswordAutosaveEnabled = false;
                settings.IsGeneralAutofillEnabled = false;
                settings.IsSwipeNavigationEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsBuiltInErrorPageEnabled = false;
                core.NavigationStarting += (sender, e) => { e.Cancel = e.Uri != Home || loaded; };
                core.NewWindowRequested += (sender, e) => { e.Handled = true; };
                core.DownloadStarting += (sender, e) => { e.Cancel = true; };
                core.PermissionRequested += (sender, e) => {
                    e.SavesInProfile = false;
                    if (e.Uri == Home && e.IsUserInitiated && e.PermissionKind == CoreWebView2PermissionKind.ClipboardRead)
                        e.State = CoreWebView2PermissionState.Allow;
                    else if (e.Uri == Home && e.PermissionKind == CoreWebView2PermissionKind.FileReadWrite)
                        e.State = CoreWebView2PermissionState.Default;
                    else e.State = CoreWebView2PermissionState.Deny;
                };
                core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
                core.WebResourceRequested += (sender, e) => {
                    if (e.Request.Uri == Home && e.Request.Method == "GET" &&
                        e.ResourceContext == CoreWebView2WebResourceContext.Document) {
                        // The resource stream references the executable directly. WebView2
                        // owns its lifetime until it has finished reading the response.
                        var page=Assembly.GetExecutingAssembly().GetManifestResourceStream("workspace.html");
                        e.Response = environment.CreateWebResourceResponse(page, 200, "OK",
                            "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: frame-ancestors 'none'\r\nReferrer-Policy: no-referrer\r\n");
                    } else {
                        e.Response = environment.CreateWebResourceResponse(null, 403, "Blocked", "Cache-Control: no-store\r\n");
                    }
                };
                core.ProcessFailed += (sender, e) => {
                    if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                        e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) {
                        Recover(browser, "页面进程已停止。重新打开将回到初始状态。");
                    }
                };
                core.NavigationCompleted += (sender, e) => {
                    if (view != browser || closing || loaded) return;
                    if (!e.IsSuccess) {
                        Recover(browser, "工作台页面未能加载，请重新打开。");
                        return;
                    }
                    loaded = true;
                    CheckUpdateTrial();
                    browser.Focus();
                };
                core.Navigate(Home);
            } catch (WebView2RuntimeNotFoundException) {
                Recover(browser, "未检测到 Microsoft Edge WebView2 运行时。请安装或修复后重新打开。");
            } catch (Exception) {
                Recover(browser, "无法启动工作台。请检查 WebView2 运行时与本机应用数据目录的权限。");
            }
        }

        void Recover(WebView2 browser, string reason) {
            if (trialStartup && view==browser) { FailUpdateTrial(); return; }
            if (closing || IsDisposed || view != browser) return;
            BeginInvoke(new Action(delegate {
                if (closing || view != browser) return;
                RemoveViews();
                var box = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 3, Padding = new Padding(28) };
                box.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
                box.RowStyles.Add(new RowStyle(SizeType.AutoSize));
                box.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
                box.Controls.Add(new Label { Text = reason, ForeColor = Color.FromArgb(24,35,54),
                    Dock = DockStyle.Fill, Font = new Font("Microsoft YaHei UI", 11),
                    TextAlign = ContentAlignment.BottomCenter, Padding = new Padding(0,0,0,20) }, 0, 0);
                var retry = new Button { Anchor = AnchorStyles.None, Text = "重新打开", Size = new Size(120,38),
                    BackColor = Color.FromArgb(49,95,236), ForeColor = Color.White, FlatStyle = FlatStyle.Flat };
                retry.Click += async delegate { await Initialize(); };
                box.Controls.Add(retry, 0, 1);
                Controls.Add(box);
                retry.Focus();
            }));
        }

        bool ConfirmExit(bool unknown) {
            string message = unknown
                ? "暂时无法确认会话和文件状态。退出可能会丢失未保存的更改或中断传输。确定退出吗？"
                : "退出会断开连接、中断传输，并清除终端回看和未保存内容。本机终端及其子进程也会结束。确定退出吗？";
            return MessageBox.Show(this, message, "退出 Serverview", MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
        }

        async void CheckExit(object sender, FormClosingEventArgs e) {
            if (closing || !loaded || e.CloseReason != CloseReason.UserClosing) {
                closing = true;
                return;
            }
            e.Cancel = true;
            if (confirming) return;
            if(trayClose && !trayClosing && HideToTray())return;
            confirming = true;
            string busy = null;
            try {
                // Request one status bit only. Terminal drafts never leave the page.
                var probe = view.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-transferring=true],[data-dirty=true],[data-connected=true],[data-terminal-history=true]') !== null");
                var finished = await Task.WhenAny(probe, Task.Delay(1200));
                if (finished == probe) busy = await probe;
            } catch { /* Unknown state still needs a user decision. */ }
            if (IsDisposed || closing) return;
            bool confirmed = busy == "false" || ConfirmExit(busy != "true");
            confirming = false;
            if (!confirmed || IsDisposed || closing) return;
            closing = true;
            BeginInvoke(new Action(Close));
        }
    }
}
