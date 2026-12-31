using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace Serverview {
    // Register against this form's HWND so re-created handles can reattach.
    internal sealed partial class Workbench {
        const int TrayMessage = 0x8000 + 193;
        const uint TrayIcon = 1;
        const uint AddIcon = 0, ChangeIcon = 1, DeleteIcon = 2, SetIconVersion = 4;
        const uint MessageIconTip = 1 | 2 | 4 | 0x80;
        const int ContextCommand = 0x007B, SelectCommand = 0x0400, KeyboardSelect = 0x0401;
        static readonly int TaskbarCreated = RegisterWindowMessage("TaskbarCreated");
        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
        struct IconData {
            public uint size;
            public IntPtr window;
            public uint id, flags, callback;
            public IntPtr icon;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string tip;
            public uint state, mask;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string info;
            public uint version;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string title;
            public uint infoFlags;
            public Guid guid;
            public IntPtr balloon;
        }
        [DllImport("shell32.dll", EntryPoint="Shell_NotifyIconW", CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern bool Notify(uint action, ref IconData data);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        static extern int RegisterWindowMessage(string name);
        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")]
        static extern bool IsWindowEnabled(IntPtr hwnd);
        [DllImport("user32.dll")]
        static extern IntPtr GetLastActivePopup(IntPtr owner);
        [DllImport("user32.dll")]
        static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);

        bool trayRegistered, trayModern, trayHidden, trayClosing, trayMinimize, trayClose, trayDark;
        int trayRevision, trayActionEpoch;
        bool trayMultiRefresh, trayGroupPaused;
        string trayRefresh="none", traySummary="";
        Action<string> trayEmit;
        FormWindowState restoreState=FormWindowState.Normal;
        ContextMenuStrip trayMenu;

        void SetupTray() {
            Resize += delegate {
                if(closing || trayHidden || !Visible)return;
                if(WindowState!=FormWindowState.Minimized) {
                    restoreState=WindowState;
                    return;
                }
                if(trayMinimize && trayRegistered && !confirming && loaded)
                    BeginInvoke(new Action(delegate {
                        if(WindowState==FormWindowState.Minimized && trayMinimize && !closing) HideToTray();
                    }));
            };
            HandleDestroyed += delegate { RemoveTray(); };
            HandleCreated += delegate {
                if(!closing && trayEmit!=null) RestoreTrayIcon();
            };
        }
        bool PublishIcon() {
            if(!IsHandleCreated || closing || IsDisposed || Icon==null) return false;
            var data=new IconData {
                size=(uint)Marshal.SizeOf(typeof(IconData)),window=Handle,id=TrayIcon,
                callback=TrayMessage,flags=MessageIconTip,icon=Icon.Handle,
                tip=String.IsNullOrEmpty(traySummary) ? "Serverview" : "Serverview\n"+traySummary
            };
            // Check the shell's acknowledgement before ever hiding a window.
            if(trayRegistered && Notify(ChangeIcon,ref data))return true;
            trayRegistered=Notify(AddIcon,ref data);
            if(trayRegistered){
                data.version=4;
                trayModern=Notify(SetIconVersion,ref data);
            }
            return trayRegistered;
        }
        void CloseTrayMenu() {
            if(trayMenu!=null) { trayMenu.Close(); trayMenu.Dispose(); trayMenu=null; }
        }
        // Native callbacks can run before the WebView receives a visibility
        // or registration change. A user must reopen that menu to act again.
        void InvalidateTrayActions() {
            trayActionEpoch++;
            if(trayMenu!=null && trayMenu.Visible)trayMenu.Close();
        }
        void RemoveTray() {
            CloseTrayMenu();
            if(trayRegistered && IsHandleCreated){
                var data=new IconData {size=(uint)Marshal.SizeOf(typeof(IconData)),window=Handle,id=TrayIcon};
                Notify(DeleteIcon,ref data);
            }
            trayRegistered=false;
        }
        void TrayAvailability(bool available) {
            InvalidateTrayActions();
            if(!available) {
                CloseTrayMenu();
                trayMinimize=trayClose=false;
                if(trayHidden)ShowFromTray(false);
            }
            if(trayEmit!=null)trayEmit(rpc.Serialize(new {type="trayAvailability",available}));
        }
        void RestoreTrayIcon() {
            if(closing || IsDisposed || trayEmit==null)return;
            TrayAvailability(PublishIcon());
        }
        bool AttachTray(Action<string> emit) {
            InvalidateTrayActions();
            trayRevision=0;
            trayEmit=emit;
            trayRefresh="none";
            trayMultiRefresh=trayGroupPaused=false;
            traySummary="";
            return PublishIcon();
        }
        void DetachTray() {
            InvalidateTrayActions();
            CloseTrayMenu();
            trayEmit=null;
            trayRevision=0;
            trayMinimize=trayClose=false;
            trayRefresh="none";
            trayMultiRefresh=trayGroupPaused=false;
            traySummary="";
            if(!closing && trayHidden) ShowFromTray(false);
            if(!closing && trayRegistered) PublishIcon();
        }
        static int TrayCount(Dictionary<string,object> data,string field) {
            object raw;
            return data.TryGetValue(field,out raw) && raw is int ? Math.Min(99999,Math.Max(0,(int)raw)) : 0;
        }
        static bool Flag(Dictionary<string,object> data,string key) {
            object value;
            return data.TryGetValue(key,out value) && Object.Equals(true,value);
        }
        bool ApplyTrayState(Dictionary<string,object> data) {
            if(!UpdateTrayState(data))return false;
            if(!PublishIcon()){TrayAvailability(false);return false;}
            return true;
        }
        // Validate the complete snapshot before replacing the menu. A stale
        // update must not change its scope, preferences or displayed counts.
        bool UpdateTrayState(Dictionary<string,object> data) {
            object number, status;
            if(!data.TryGetValue("revision",out number) || !(number is int) || (int)number<=trayRevision ||
               !data.TryGetValue("refresh",out status) || !(status is string))return false;
            string state=(string)status;
            if(state!="active" && state!="paused" && state!="busy" && state!="none")return false;
            object mode, paused;
            bool multi=data.TryGetValue("multiRefresh",out mode);
            bool hasGroup=data.TryGetValue("groupPaused",out paused);
            if(multi!=hasGroup || multi && (!Object.Equals(mode,true) || !(paused is bool) ||
               (bool)paused && state!="paused"))return false;
            InvalidateTrayActions();
            trayRevision=(int)number;
            trayRefresh=state;
            trayMultiRefresh=multi;
            trayGroupPaused=multi && (bool)paused;
            trayClose=Flag(data,"trayOnClose");
            trayMinimize=Flag(data,"trayOnMinimize");
            trayDark=Flag(data,"dark");
            bool activity=Flag(data,"trayActivity");
            traySummary=activity ? String.Format("连接 {0}  ·  终端 {1}  ·  传输 {2}",
                TrayCount(data,"connections"),TrayCount(data,"sessions"),TrayCount(data,"transfers")) : "";
            return true;
        }
        bool HideToTray() {
            if(closing || confirming || !loaded || trayEmit==null || !IsHandleCreated || !IsWindowEnabled(Handle))return false;
            if(!PublishIcon()){TrayAvailability(false);return false;}
            if(trayHidden)return true;
            if(WindowState!=FormWindowState.Minimized)restoreState=WindowState;
            trayHidden=true;
            Hide();
            return true;
        }
        void ShowFromTray(bool foreground) {
            if(closing || IsDisposed || !IsHandleCreated)return;
            bool restore=trayHidden || WindowState==FormWindowState.Minimized;
            trayHidden=false;
            if(restore)WindowState=restoreState;
            if(!Visible)Show();
            // A monitor may have been disconnected while the window was hidden.
            if(WindowState==FormWindowState.Normal) {
                var area=Screen.FromRectangle(Bounds).WorkingArea;
                var visible=Rectangle.Intersect(Bounds,area);
                if(visible.Width<100 || visible.Height<60 || Top<area.Top || Top>area.Bottom-40)
                    Location=new Point(area.Left+Math.Max(0,(area.Width-Width)/2),area.Top+Math.Max(0,(area.Height-Height)/2));
            }
            if(foreground && IsWindowEnabled(Handle)) {
                SetForegroundWindow(Handle);
                Activate();
                if(view!=null && !view.IsDisposed)view.Focus();
            }
        }
        bool ActivateExisting() {
            if (closing || IsDisposed || Disposing || !IsHandleCreated) return false;
            // The asynchronous exit check can still close an idle workbench.
            // Wait for that outcome or bring its confirmation to the front.
            if (confirming && IsWindowEnabled(Handle)) return false;
            if (trayMenu != null && trayMenu.Visible) trayMenu.Close();
            ShowFromTray(true);
            if (!IsWindowEnabled(Handle)) {
                var dialog = GetLastActivePopup(Handle);
                if (dialog != IntPtr.Zero && dialog != Handle && IsWindowEnabled(dialog))
                    SetForegroundWindow(dialog);
            }
            return true;
        }
        void SendTrayAction(string action, int revision, int epoch) {
            if(closing || confirming || trayEmit==null || !loaded || !IsWindowEnabled(Handle))return;
            if(action=="settings") {
                ShowFromTray(true);
                revision=trayRevision;
            }
            else if(!trayRegistered || epoch!=trayActionEpoch || revision!=trayRevision ||
                    !(action=="pause" && trayRefresh=="active" || action=="resume" && trayRefresh=="paused"))return;
            trayEmit(rpc.Serialize(new {type="tray",action,revision}));
        }
        void ExitFromTray() {
            if(closing || confirming || !IsHandleCreated || !IsWindowEnabled(Handle))return;
            ShowFromTray(true);
            // Bypass only the hide preference. CheckExit still probes drafts,
            // sessions and transfers and defaults to cancelling on uncertainty.
            trayClosing=true;
            try { Close(); } finally { trayClosing=false; }
        }

        enum TrayGlyph { Open, Hide, Pause, Play, Settings, Exit, Unavailable }
        sealed class TrayRenderer : ToolStripProfessionalRenderer {
            readonly Color accent,border;
            public TrayRenderer(bool dark) {
                RoundedEdges=false;
                accent=dark?Color.FromArgb(42,64,99):Color.FromArgb(231,239,255);
                border=dark?Color.FromArgb(54,68,88):Color.FromArgb(219,227,239);
            }
            protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e) {
                using(var brush=new SolidBrush(e.ToolStrip.BackColor))e.Graphics.FillRectangle(brush,e.AffectedBounds);
            }
            protected override void OnRenderImageMargin(ToolStripRenderEventArgs e) {}
            protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e) {
                if(!e.Item.Selected || !e.Item.Enabled)return;
                using(var brush=new SolidBrush(accent))e.Graphics.FillRectangle(brush,3,1,e.Item.Width-6,e.Item.Height-2);
            }
            protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e) {
                if(e.Item.Tag is TrayGlyph){
                    var g=e.Graphics;
                    var saved=g.Save();
                    try {
                        float side=Math.Min(e.Item.Height-8,15*g.DpiX/96f);
                        g.SmoothingMode=SmoothingMode.AntiAlias;
                        g.TranslateTransform(Math.Max(4,(e.TextRectangle.Left-side)/2),
                            e.TextRectangle.Top+(e.TextRectangle.Height-side)/2);
                        g.ScaleTransform(side/20,side/20);
                        using(var p=new Pen(e.Item.Enabled?e.Item.ForeColor:SystemColors.GrayText,1.6f)){
                            p.StartCap=p.EndCap=LineCap.Round;
                            p.LineJoin=LineJoin.Round;
                            switch((TrayGlyph)e.Item.Tag){
                                case TrayGlyph.Open:
                                    g.DrawRectangle(p,2,3,16,14);g.DrawLine(p,2,7,18,7);break;
                                case TrayGlyph.Hide:
                                    g.DrawRectangle(p,2,3,16,14);g.DrawLine(p,2,13,18,13);
                                    g.DrawLines(p,new[]{new Point(7,7),new Point(10,10),new Point(13,7)});break;
                                case TrayGlyph.Pause:
                                    g.DrawRectangle(p,4,4,4,12);g.DrawRectangle(p,12,4,4,12);break;
                                case TrayGlyph.Play:
                                    g.DrawPolygon(p,new[]{new Point(5,3),new Point(16,10),new Point(5,17)});break;
                                case TrayGlyph.Settings:
                                    g.DrawEllipse(p,5,4,4,4);g.DrawLine(p,2,6,5,6);g.DrawLine(p,9,6,18,6);
                                    g.DrawEllipse(p,11,12,4,4);g.DrawLine(p,2,14,11,14);g.DrawLine(p,15,14,18,14);break;
                                case TrayGlyph.Exit:
                                    g.DrawLine(p,10,2,10,10);g.DrawArc(p,3,3,14,14,-50,280);break;
                                default:
                                    g.DrawLine(p,4,10,16,10);break;
                            }
                        }
                    } finally {g.Restore(saved);}
                }
                base.OnRenderItemText(e);
            }
            protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e) {
                using(var pen=new Pen(border)) e.Graphics.DrawLine(pen,9,e.Item.Height/2,e.Item.Width-9,e.Item.Height/2);
            }
            protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e) {
                using(var pen=new Pen(border))e.Graphics.DrawRectangle(pen,0,0,e.ToolStrip.Width-1,e.ToolStrip.Height-1);
            }
        }
        static void AddCommand(ContextMenuStrip menu,TrayGlyph glyph,string label,Action run) {
            var item=new ToolStripMenuItem(label) { Tag=glyph, Enabled=run!=null, Padding=new Padding(5,6,10,6) };
            if(run!=null)item.Click += delegate {run();};
            menu.Items.Add(item);
        }
        ContextMenuStrip BuildTrayMenu() {
            var menu=new ContextMenuStrip {ShowImageMargin=!SystemInformation.HighContrast,ShowCheckMargin=false,Padding=new Padding(1,4,1,4)};
            if(!SystemInformation.HighContrast){
                menu.Renderer=new TrayRenderer(trayDark);
                menu.BackColor=trayDark?Color.FromArgb(25,35,51):Color.White;
                menu.ForeColor=trayDark?Color.FromArgb(233,240,251):Color.FromArgb(22,39,65);
            }
            int revision=trayRevision, epoch=trayActionEpoch;
            if(traySummary.Length!=0) {
                var summary=new ToolStripLabel(traySummary){Padding=new Padding(8,4,8,4)};
                if(!SystemInformation.HighContrast)summary.ForeColor=trayDark?Color.FromArgb(172,191,218):Color.FromArgb(81,101,131);
                menu.Items.Add(summary);
                menu.Items.Add(new ToolStripSeparator());
            }
            AddCommand(menu,TrayGlyph.Open,"打开工作台",delegate {ShowFromTray(true);});
            if(Visible && WindowState!=FormWindowState.Minimized && loaded)
                AddCommand(menu,TrayGlyph.Hide,"收起到托盘",delegate { HideToTray(); });
            if(trayRefresh=="active") {
                string pause=trayMultiRefresh?"暂停全部远程刷新":"暂停远程刷新";
                AddCommand(menu,TrayGlyph.Pause,pause,delegate {SendTrayAction("pause",revision,epoch);});
            } else if(trayRefresh=="paused") {
                string resume=!trayMultiRefresh?"恢复远程刷新":trayGroupPaused?"恢复上次批量暂停的远程刷新":"刷新全部在线远程主机";
                AddCommand(menu,TrayGlyph.Play,resume,delegate {SendTrayAction("resume",revision,epoch);});
            } else {
                string busy=trayMultiRefresh?"远程刷新状态待确认":"正在切换远程刷新…";
                AddCommand(menu,TrayGlyph.Unavailable,trayRefresh=="busy"?busy:"暂无远程刷新",null);
            }
            if(loaded && trayEmit!=null)AddCommand(menu,TrayGlyph.Settings,"设置…",delegate {SendTrayAction("settings",revision,epoch);});
            menu.Items.Add(new ToolStripSeparator());
            AddCommand(menu,TrayGlyph.Exit,"退出 Serverview",ExitFromTray);
            return menu;
        }
        void ShowTrayMenu(Point position) {
            if(closing || confirming || !IsWindowEnabled(Handle))return;
            CloseTrayMenu();
            var menu=BuildTrayMenu();
            trayMenu=menu;
            menu.Closed+=delegate {
                if(!IsDisposed && IsHandleCreated)PostMessage(Handle,0,IntPtr.Zero,IntPtr.Zero);
            };
            if(position.X==-1 && position.Y==-1)position=Cursor.Position;
            var area=Screen.FromPoint(position).WorkingArea;
            var size=menu.GetPreferredSize(Size.Empty);
            int left=Math.Max(area.Left,Math.Min(position.X,area.Right-size.Width));
            int top=position.Y+size.Height<area.Bottom?position.Y:Math.Max(area.Top,position.Y-size.Height);
            SetForegroundWindow(Handle);
            menu.Show(new Point(left,top));
            if(menu.Visible)SetForegroundWindow(menu.Handle);
        }
        protected override void WndProc(ref Message m) {
            if(m.Msg==TrayMessage && trayRegistered && !closing) {
                int code=(int)(m.LParam.ToInt64() & 0xffff);
                if(trayModern ? (code==SelectCommand || code==KeyboardSelect) : code==0x202)
                    ShowFromTray(true);
                else if(trayModern ? code==ContextCommand : code==0x205) {
                    long xy=m.WParam.ToInt64();
                    ShowTrayMenu(trayModern ? new Point((short)xy,(short)(xy>>16)) : Cursor.Position);
                }
                return;
            }
            if(TaskbarCreated!=0 && m.Msg==TaskbarCreated && !closing && trayEmit!=null)
                BeginInvoke(new Action(RestoreTrayIcon));
            base.WndProc(ref m);
        }
    }
}
