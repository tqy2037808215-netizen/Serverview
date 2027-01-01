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
        static readonly byte[] purpose=Encoding.UTF8.GetBytes("Serverview/updates/v2/"+UpdateTransport.RepositoryApi);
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
            var temp=Path.Combine(Path.GetDirectoryName(path),Path.GetRandomFileName()+".tmp");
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
        static Button ActionButton(string caption, Color bg, Color fg, Color border, int index) {
            var button=new Button { Text=caption, TabIndex=index, FlatStyle=FlatStyle.Flat, BackColor=bg,
                ForeColor=fg, UseVisualStyleBackColor=false, Cursor=Cursors.Hand, UseMnemonic=false };
            button.FlatAppearance.BorderColor=border;
            return button;
        }
        // Keep the secret in a native, masked edit control. Only the result
        // of the dialog, never the text, goes back to the web UI.
        internal static bool Edit(Form owner,bool dark) {
            using (var form=CreateDialog(dark,Saved,Write,owner.DeviceDpi,Screen.FromControl(owner).WorkingArea.Size)) {
                return form.ShowDialog(owner)==DialogResult.OK;
            }
        }
        internal static Form CreateDialog(bool dark,bool saved,Action<string> save,int dpi,Size area) {
            bool contrast=SystemInformation.HighContrast;
            var bg=contrast?SystemColors.Window:dark?Color.FromArgb(23,34,50):Color.White;
            var fg=contrast?SystemColors.WindowText:dark?Color.FromArgb(238,243,250):Color.FromArgb(20,34,56);
            var border=contrast?SystemColors.WindowText:dark?Color.FromArgb(67,84,104):Color.FromArgb(211,220,233);
            var muted=contrast?fg:dark?Color.FromArgb(185,201,224):Color.FromArgb(81,99,123);
            var blue=contrast?SystemColors.Highlight:Color.FromArgb(49,95,236);
            var danger=contrast?fg:dark?Color.LightSalmon:Color.Firebrick;
            var inputBg=contrast?bg:dark?Color.FromArgb(15,24,38):Color.White;
            Func<int,int> px=n=>Math.Max(1,(int)Math.Round(n*Math.Max(96,dpi)/96.0));
            var font=new Font("Microsoft YaHei UI",px(13),FontStyle.Regular,GraphicsUnit.Pixel);
            var titleFont=new Font("Microsoft YaHei UI",px(16),FontStyle.Bold,GraphicsUnit.Pixel);
            var form=new Form {
                Text="Serverview 更新授权",FormBorderStyle=FormBorderStyle.FixedDialog,BackColor=bg,ForeColor=fg,
                Font=font,AutoScaleMode=AutoScaleMode.None,MinimizeBox=false,MaximizeBox=false,
                ShowInTaskbar=false,ShowIcon=false,StartPosition=FormStartPosition.CenterParent
            };
            form.Disposed+=delegate { titleFont.Dispose(); font.Dispose(); };
            int width=Math.Min(px(440),Math.Max(px(200),area.Width-px(36)));
            int height=Math.Max(px(108),area.Height-px(80));
            var body=new Panel {Dock=DockStyle.Fill,AutoScroll=true,TabStop=false,Margin=Padding.Empty};
            form.Controls.Add(body);
            int pad=px(20),gap=px(9);
            var title=new Label { Text="GitHub 访问令牌",AutoSize=false,Font=titleFont,ForeColor=fg };
            var intro=new Label { Text="公开仓库无需授权。访问私有发行版时，请使用精细访问令牌，仅授予发布仓库的 Contents 读取权限。",
                AutoSize=false,ForeColor=muted };
            var frame=new Panel { BackColor=border, TabStop=false, TabIndex=0 };
            var field=new Panel { BackColor=inputBg, Dock=DockStyle.Fill, TabStop=false };
            frame.Padding=new Padding(px(1));
            frame.Controls.Add(field);
            var input=new TextBox { UseSystemPasswordChar=true, MaxLength=512, TabIndex=0, BackColor=inputBg,
                ForeColor=fg, BorderStyle=BorderStyle.None,AccessibleName="GitHub 精细访问令牌",ImeMode=ImeMode.Disable };
            field.Controls.Add(input);
            var hint=new Label {AutoSize=false,ForeColor=muted,UseMnemonic=false,
                Text=saved?"本机已保存授权。输入新令牌可替换。":"令牌由当前 Windows 账号加密保存，仅发送至 GitHub。"};
            var line=new Panel {BackColor=border,TabStop=false};
            var ok=ActionButton("保存并检查",blue,contrast?SystemColors.HighlightText:Color.White,blue,1);
            var cancel=ActionButton("取消",bg,fg,border,2);
            var remove=ActionButton("移除授权",bg,danger,bg,3);
            remove.Visible=saved;
            cancel.DialogResult=DialogResult.Cancel;
            body.Controls.AddRange(new Control[]{title,intro,frame,hint,line,ok,cancel,remove});
            Func<Control,int,int> measure=(control,w)=>TextRenderer.MeasureText(control.Text,control.Font,
                new Size(w,Int32.MaxValue),TextFormatFlags.WordBreak|TextFormatFlags.NoPrefix).Height+px(3);
            Action<int> arrange=available=>{
                int w=available-2*pad;
                int y=pad;
                title.SetBounds(pad,y,w,measure(title,w)); y=title.Bottom+px(6);
                intro.SetBounds(pad,y,w,measure(intro,w)); y=intro.Bottom+px(15);
                int fieldHeight=Math.Max(px(38),input.PreferredHeight+px(14));
                frame.SetBounds(pad,y,w,fieldHeight);
                input.SetBounds(px(10),(fieldHeight-input.PreferredHeight)/2-px(1),w-px(22),input.PreferredHeight);
                y=frame.Bottom+px(7);
                hint.SetBounds(pad,y,w,measure(hint,w)); y=hint.Bottom+px(14);
                line.SetBounds(0,y,available,1); y+=px(13);
                int h=px(34),okWidth=Math.Min(w,px(108)),cancelWidth=Math.Min(w,px(70));
                int removeWidth=Math.Min(w,px(80));
                bool stacked=w<okWidth+gap+cancelWidth;
                bool split=stacked || w<okWidth+cancelWidth+removeWidth+2*gap;
                if(saved&&!split)remove.SetBounds(pad,y,removeWidth,h);
                if(stacked) {
                    ok.SetBounds(pad,y,w,h);
                    cancel.SetBounds(pad,y+h+gap,w,h);
                } else {
                    ok.SetBounds(pad+w-okWidth,y,okWidth,h);
                    cancel.SetBounds(ok.Left-gap-cancelWidth,y,cancelWidth,h);
                }
                if(saved&&split)remove.SetBounds(pad,cancel.Bottom+gap,w,h);
                int bottom=saved&&split?remove.Bottom:cancel.Bottom;
                body.AutoScrollMinSize=new Size(0,bottom+px(14));
                form.ClientSize=new Size(width,Math.Min(height,body.AutoScrollMinSize.Height));
            };
            body.SuspendLayout();
            arrange(width);
            if(body.AutoScrollMinSize.Height>height)arrange(width-Math.Max(SystemInformation.VerticalScrollBarWidth,px(18)));
            body.ResumeLayout(true);
            form.CancelButton=cancel;
            form.AcceptButton=ok;
            input.Enter+=delegate {frame.BackColor=blue;};
            input.Leave+=delegate {frame.BackColor=border;};
            field.Click+=delegate {input.Focus();};
            Action<string> error=message=>{
                hint.ForeColor=danger;
                hint.Text=message;
                input.Focus();
                body.ScrollControlIntoView(hint);
            };
            Action<string> commit=value=>{
                try {
                    save(value);
                    input.Clear();
                    form.DialogResult=DialogResult.OK;
                } catch { error("保存失败，请检查应用数据目录权限。"); }
            };
            ok.Click+=delegate {
                string text=input.Text.Trim();
                if(!Valid(text)) { error("请输入有效的 GitHub 精细访问令牌。"); return; }
                commit(text);
            };
            remove.Click+=delegate { if(saved)commit(null); };
            form.Shown+=delegate {input.Focus();};
            form.FormClosed+=delegate {input.Clear();};
            return form;
        }
    }
}
