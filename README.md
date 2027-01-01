# Serverview

面向模型训练的中文 Windows 客户端。在同一窗口查看本机和远程 Linux 服务器的 GPU 占用、编辑训练配置、使用 SSH 终端。

**[下载 Serverview.exe · v0.6.1](./Serverview.exe?raw=true)**　·　[使用指南](./windows/DESKTOP.txt)　·　[设备信息预览](./docs/device.png)　·　[MIT 许可](./LICENSE)

![Serverview 监控页示例，展示 GPU 趋势、计算进程和磁盘可用空间](./docs/monitor.png)

*截图使用示例数据。*

## 快速开始

1. **运行**　下载后双击 `Serverview.exe`，默认显示本机监控。需要 Windows 10 / 11 x64、[WebView2](https://developer.microsoft.com/zh-cn/microsoft-edge/webview2/) 和 [.NET Framework 4.8](https://dotnet.microsoft.com/zh-cn/download/dotnet-framework/net48)。
2. **连接**　点 **连接主机**，选择 SSH 别名或手动输入地址，用密码或密钥登录。首次连接请核对主机指纹。
3. **查看与操作**　在左侧切换主机。点 **设备信息** 查看硬件规格，展开 **磁盘 I/O** 查看各卷可用空间。在 **文件** 中双击可预览或编辑，在 **终端** 中可新建会话或分屏。

默认只刷新一台远程主机。需要同时监控多台时，在 **设置 → 监控** 开启“多台服务器同时刷新”。NVIDIA 指标依赖 `nvidia-smi`，远程文件管理需要 SFTP。

<details>
<summary>更新与文件校验</summary>

在 **设置 → 软件更新** 检查新版本。使用 0.5.1 或更早版本时，请先保存工作，从托盘退出旧版，再运行新版 EXE。

随附的 v0.6.1 EXE 带有项目更新签名，未使用 Windows Authenticode 证书。在下载目录用 PowerShell 核对 SHA-256。

```powershell
Get-FileHash .\Serverview.exe -Algorithm SHA256
```

`11909E411A1D5703BBFFC2471E112B005CA1E34AAAE70C75142FEAF2CB94F6EF`

</details>

<details>
<summary>从源码构建与发布</summary>

在 Windows x64 上安装 [Node.js 24](https://nodejs.org/zh-cn/download)、[Go 1.27.5](https://go.dev/dl/) 和 [PowerShell 7.2 或更高版本](https://learn.microsoft.com/zh-cn/powershell/scripting/install/installing-powershell-on-windows)。在仓库根目录用 64 位 PowerShell 运行以下命令。

```powershell
npm.cmd ci --include=dev --include=optional
npm.cmd run check
npm.cmd run build
.\dist\Serverview.exe
```

本地构建无需签名。开发入口见 [React 界面](./src/session/app.tsx)、[Windows 客户端](./windows) 和 [SSH 与文件传输](./bridge)。

独立发行时，请在 [UpdateTransport.cs](./windows/UpdateTransport.cs) 配置自己的仓库，用 PowerShell 7.4 或更高版本运行 [发布脚本](./scripts/publisher.ps1)。请勿提交私钥、备份或令牌。将签名后的 `Serverview.exe` 以原名附在最新正式版 Release 中，供客户端更新。

</details>
