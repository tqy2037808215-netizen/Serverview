using System;
using System.Drawing;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace Serverview {
    // The credential is never exposed to WebView2, the SSH bridge, command
    // arguments or a release redirect. A different repo has a different vault.
    internal static class UpdateAccess {
        static readonly byte[] purpose=Encoding.UTF8.GetBytes("Serverview/updates/v1/"+UpdateTransport.ReleasesUrl);
        static string Location {
            get {
                using (var sha=SHA256.Create()) {
                    var id=BitConverter.ToString(sha.ComputeHash(purpose)).Replace("-","").Substring(0,24);
                    return Path.Combine(UpdateFiles.Cache,"read-"+id+".dpapi");
                }
            }
        }
        internal static bool Saved {
            get { try { return File.Exists(Location); } catch { return false; } }
        }
        static bool Valid(string value) {
            return Regex.IsMatch(value??"", @"\Agithub_pat_[A-Za-z0-9_]{24,256}\z");
        }
        internal static string Read() {
            byte[] plain=null;
            try {
                string path=Location;
                if (!File.Exists(path)) return "";
                using (var input=UpdateFiles.OpenRead(path)) {
                    if (input.Length<1 || input.Length>4096) throw new InvalidDataException();
                    byte[] data=new byte[(int)input.Length];
                    if (input.Read(data,0,data.Length)!=data.Length) throw new InvalidDataException();
                    plain=ProtectedData.Unprotect(data,purpose,DataProtectionScope.CurrentUser);
                    string value=Encoding.ASCII.GetString(plain);
                    if (!Valid(value)) throw new InvalidDataException();
                    return value;
                }
            } catch {
                throw new UpdateFailure("无法读取本机的更新授权，请重新设置或移除授权。",true);
            } finally { if (plain!=null) Array.Clear(plain,0,plain.Length); }
        }
        static void Write(string value) {
            string path=Location;
            if (File.Exists(path)) using (UpdateFiles.OpenRead(path)) {}
            if (value==null) { File.Delete(path); return; }
            if (!Valid(value)) throw new InvalidDataException();
            var temp=path+"."+Guid.NewGuid().ToString("N")+".tmp";
            byte[] plain=Encoding.ASCII.GetBytes(value);
            bool own=false;
            try {
                var data=ProtectedData.Protect(plain,purpose,DataProtectionScope.CurrentUser);
                using (var f=File.Open(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
                    own=true;
                    f.Write(data,0,data.Length);
                    f.Flush(true);
                }
                if (File.Exists(path)) File.Replace(temp,path,null);
                else File.Move(temp,path);
                own=false;
            } finally {
                Array.Clear(plain,0,plain.Length);
                if (own) UpdateFiles.Discard(temp);
            }
        }
        static Button ActionButton(string caption,Color bg,Color fg,Color border) {
            var button=new Button { Text=caption,AutoSize=true,AutoSizeMode=AutoSizeMode.GrowAndShrink,
                Padding=new Padding(11,4,11,4),Margin=new Padding(4,4,0,0),FlatStyle=FlatStyle.Flat,
                BackColor=bg,ForeColor=fg,UseVisualStyleBackColor=false,Cursor=Cursors.Hand };
            button.FlatAppearance.BorderColor=border;
            return button;
        }
        internal static bool Edit(Form owner,bool dark) {
            bool saved=Saved;
            var bg=dark ? Color.FromArgb(23,34,50) : Color.White;
            var fg=dark ? Color.FromArgb(238,243,250) : Color.FromArgb(20,34,56);
            var border=dark ? Color.FromArgb(62,78,100) : Color.FromArgb(208,218,232);
            var muted=dark ? Color.FromArgb(181,198,221) : Color.FromArgb(77,97,123);
            var blue=Color.FromArgb(47,87,224);
            using (var font=new Font("Microsoft YaHei UI",9.5f))
            using (var dialog=new Form {
                Text="GitHub 更新授权", FormBorderStyle=FormBorderStyle.FixedDialog, BackColor=bg, ForeColor=fg,
                Font=font, MinimizeBox=false,MaximizeBox=false,ShowInTaskbar=false,ShowIcon=false,
                AutoScaleMode=AutoScaleMode.Font,StartPosition=FormStartPosition.CenterParent,
                AutoSize=true,AutoSizeMode=AutoSizeMode.GrowAndShrink,Padding=new Padding(17,14,17,16)
            }) {
                float scale;
                using (var g=owner.CreateGraphics()) scale=g.DpiX/96f;
                int width=Math.Max(240, Math.Min((int)(452*scale), Screen.FromControl(owner).WorkingArea.Width-100));
                var layout=new TableLayoutPanel { Dock=DockStyle.Fill,AutoSize=true,ColumnCount=1,RowCount=6,
                    AutoSizeMode=AutoSizeMode.GrowAndShrink, Margin=Padding.Empty };
                layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute,width));
                Func<string,Color,Label> label=(s,c)=>new Label { Text=s,AutoSize=true,ForeColor=c,
                    MaximumSize=new Size(width-8,0),Margin=new Padding(2,2,2,8),UseMnemonic=false };
                layout.Controls.Add(label("仅用于 "+UpdateTransport.ReleasesUrl.Substring("https://github.com/".Length).Replace("/releases",""),fg));
                layout.Controls.Add(label("公开仓库无需授权。私有仓库请使用 GitHub 精细访问令牌，仅授予此仓库的 Contents 读取权限。令牌经当前 Windows 账号加密保存，只发送给 GitHub API。",muted));
                var input=new TextBox { UseSystemPasswordChar=true, MaxLength=270, Dock=DockStyle.Fill, TabIndex=0,
                    BackColor=dark?Color.FromArgb(15,24,38):Color.White,ForeColor=fg,BorderStyle=BorderStyle.FixedSingle,
                    AccessibleName="GitHub 精细访问令牌",ImeMode=ImeMode.Disable };
                layout.Controls.Add(input);
                var hint=label(saved ? "已保存授权，输入新令牌可替换。" : "令牌以 github_pat_ 开头，请勿填写账号密码。", muted);
                layout.Controls.Add(hint);
                var bar=new FlowLayoutPanel { Dock=DockStyle.Fill,AutoSize=true,FlowDirection=FlowDirection.RightToLeft,
                    WrapContents=true, Margin=Padding.Empty };
                var ok=ActionButton("保存并检查",blue,Color.White,blue);
                var cancel=ActionButton("取消",bg,fg,border);
                cancel.DialogResult=DialogResult.Cancel;
                bar.Controls.Add(ok);
                bar.Controls.Add(cancel);
                Action<string> commit=value=>{
                    try {
                        Write(value);
                        input.Clear();
                        dialog.DialogResult=DialogResult.OK;
                    } catch {
                        hint.ForeColor=dark?Color.LightSalmon:Color.Firebrick;
                        hint.Text="无法更新授权，请检查本机应用数据目录权限。";
                    }
                };
                ok.Click+=delegate {
                    string text=input.Text.Trim();
                    if (!Valid(text)) {
                        hint.Text="请输入有效的 GitHub 精细访问令牌。";
                        hint.ForeColor=dark?Color.LightSalmon:Color.Firebrick;
                        input.Focus();
                        return;
                    }
                    commit(text);
                };
                if (saved) {
                    var remove=ActionButton("移除本机授权",bg,dark?Color.LightSalmon:Color.Firebrick,bg);
                    remove.Click+=delegate { commit(null); };
                    bar.Controls.Add(remove);
                }
                layout.Controls.Add(bar);
                dialog.Controls.Add(layout);
                dialog.CancelButton=cancel;
                dialog.AcceptButton=ok;
                dialog.Shown+=delegate { input.Focus(); };
                try { return dialog.ShowDialog(owner)==DialogResult.OK; }
                finally { input.Clear(); }
            }
        }
    }
}
