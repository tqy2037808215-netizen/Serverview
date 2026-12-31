# Serverview

面向模型训练的中文 Windows 工作台。在同一个窗口查看本机和远程 Linux 服务器的 GPU 占用、编辑训练配置，或打开 SSH 终端。

**[下载 Serverview.exe](./Serverview.exe?raw=true)**　·　[使用指南](./windows/DESKTOP.txt)　·　[从源码构建](#从源码构建)　·　[MIT](./LICENSE)

![Serverview 同时刷新六台服务器，显示其中一台的 GPU、计算进程和系统资源](./docs/monitor.png)

*图中使用示例主机和合成读数。实际运行只显示采集到的数据。*

## 直接运行

1. 在 **Windows 10 / 11 x64** 上下载 `Serverview.exe` 并双击。也可以用 **Code → Download ZIP** 下载整个仓库，解压后运行顶层的同名文件。
2. 默认先监控本机。点 **连接主机**，选择本机已有的 SSH 别名，或手动输入主机、账号和端口，用密码或密钥登录。首次连接请通过可信渠道核对主机指纹。
3. 左侧切换主机。**监控** 中可更换主显示，**文件** 中双击预览、编辑或传输，**终端** 中新建会话或分屏。选中本机后，可新建 Windows PowerShell 或命令提示符。

运行只需一个 EXE。电脑需具备 [Microsoft Edge WebView2 运行时](https://developer.microsoft.com/zh-cn/microsoft-edge/webview2/) 和 [.NET Framework 4.8](https://dotnet.microsoft.com/zh-cn/download/dotnet-framework/net48) 或更高的 4.x 版本。本机终端需要支持 ConPTY 的 Windows 10 1809 或更新系统。首次启动会在当前用户的本地应用数据目录准备运行组件。

下载的 **0.5.1** 为未签名的便携版。请从可信来源获取文件，可在下载目录用 PowerShell 核对 SHA-256。

```powershell
Get-FileHash -LiteralPath .\Serverview.exe -Algorithm SHA256
```

`35CC03B70EC1AA5AFD9F533089CE4EBE157625AE6E9D24853907482C6A97B1BD`

## 使用要点

- **SSH 别名**　支持本机 OpenSSH 配置中的直连主机。别名登录需要指定 `IdentityFile`。别名未列出或需要密码登录时，请用“手动输入”。当前不支持 `ProxyJump`、`ProxyCommand`、`Include` 和 `Match` 等配置。
- **监控**　默认每 5 秒采样，图表范围可选最近 1、5、15 分钟或 1 小时。单击曲线只标记当前图表，实时数据继续更新。右键可对照同一时刻，拖选可放大区间。点“返回实时”退出回看。
- **多台主机**　默认仅一台远程主机刷新，本机单独控制。在 **设置 → 监控** 开启“多台服务器同时刷新”后，最多可同时监控 12 台远程主机。切换主机不会改变传输目标。
- **远程环境**　使用已有 SSH 服务，无需部署常驻程序。Linux 系统读数来自 `/proc`，NVIDIA 指标需要可用的 `nvidia-smi`，远程文件功能需要 SFTP。进程详情和控制受远端 Python 3、系统能力与账号权限限制。
- **操作范围**　文件修改、终端命令和结束进程会作用于实际账号。保存或覆盖前核对目标主机和路径。远程断线时，可先把未保存的草稿另存到本机。断开主机会关闭它的终端。
- **迁移与退出**　复制 EXE 即可换电脑，主机资料与偏好留在原 Windows 用户目录。主机列表不保存密码和私钥，重命名不会改写 OpenSSH 配置。重复启动会唤起原窗口，升级前请先从托盘退出旧版。

完整说明可在 **设置 → 外观 → 关于与许可** 离线查看。

## 从源码构建

使用 Windows x64 和 64 位 [PowerShell 7](https://learn.microsoft.com/zh-cn/powershell/scripting/install/installing-powershell-on-windows)（7.2 或更高版本），安装 [Node.js 24](https://nodejs.org/zh-cn/download)（含 npm）和 [Go 1.27.5](https://go.dev/dl/) 或兼容版本。构建使用 .NET Framework 自带的 x64 C# 编译器。确保 `node`、`npm.cmd`、`go.exe` 和 `pwsh.exe` 均在 PATH 中。

在仓库根目录执行以下命令。

```powershell
npm.cmd ci --include=dev --include=optional
npm.cmd run check
npm.cmd run build
.\dist\Serverview.exe
```

第一条命令按锁文件安装前端依赖。检查和构建会下载 Go 模块，构建脚本还会从 NuGet 获取并校验 WebView2 SDK。输出位于 `dist\Serverview.exe`，不会覆盖仓库顶层的发布文件。修改代码后重新执行 `npm.cmd run build`。试运行时请先退出已打开的 Serverview，以免唤起旧窗口。仓库中的 SHA-256 只对应随附的发布文件，重新编译会产生新的时间戳和程序集标识。

| 入口 | 用途 |
| --- | --- |
| [src/session/app.tsx](./src/session/app.tsx) | React 工作台入口、主机切换、文件和终端会话 |
| [src/live](./src/live) 与 [src/monitor](./src/monitor) | Linux 采样解析、历史数据、图表与交互 |
| [src/session/channel.ts](./src/session/channel.ts) 与 [windows/DesktopBridge.cs](./windows/DesktopBridge.cs) | WebView2 与本机程序之间的消息协议 |
| [windows](./windows) | Windows 窗口、托盘、单实例、便携启动和本机采集 |
| [bridge](./bridge) | Go 实现的 SSH、SFTP、远程采集与终端 |
| [scripts/build.ps1](./scripts/build.ps1) | 编译并校验嵌入资源，生成单文件程序 |

`index.html` 是打包入口。文件、终端和采集依赖 Windows 宿主，调试这些功能时请运行构建出的 EXE。首次构建需要访问 npm、Go 模块代理和 NuGet。已备好 SDK 时，可把原始 `microsoft.web.webview2.1.0.4402.50.nupkg` 放入 `.build`，脚本会校验其 SHA-256。

发布新版本时，请同步更新 `package.json`、`windows/Workbench.cs`、`windows/app.manifest` 和 `windows/DESKTOP.txt` 中的版本号。验证后再替换顶层 EXE，并更新本页的 SHA-256。

## 许可

Serverview 自有代码采用 [MIT 许可证](./LICENSE)。第三方组件保留各自许可，完整声明随程序内嵌，可在 **设置 → 外观 → 关于与许可 → 软件许可** 查看。
