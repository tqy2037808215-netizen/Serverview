#Requires -Version 7.2
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or ![Environment]::Is64BitProcess) { throw '请在 Windows x64 上使用 64 位 PowerShell 7 构建。' }

$workspace = Split-Path -Parent $PSScriptRoot
$source = Join-Path $workspace 'windows'
$site = Join-Path $workspace '.build\ui\index.html'
$folder = Join-Path $workspace '.build\windows'
$output = Join-Path $workspace 'dist'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $site -PathType Leaf)) { throw '请从仓库根目录执行 npm.cmd run build。' }
if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw '找不到 .NET Framework x64 C# 编译器。' }
if (!(Get-Command -Name go.exe -CommandType Application -ErrorAction SilentlyContinue)) { throw '请安装 Go 并将其加入 PATH。' }
[void][IO.Directory]::CreateDirectory($folder)
[void][IO.Directory]::CreateDirectory($output)

$version = (Get-Content -LiteralPath "$workspace\package.json" -Raw | ConvertFrom-Json).version
$manifest = [xml](Get-Content -LiteralPath "$source\app.manifest" -Raw)
$guide = Get-Content -LiteralPath "$source\DESKTOP.txt" -TotalCount 1
if ($manifest.assembly.assemblyIdentity.version -ne "$version.0" -or !$guide.StartsWith("Serverview $version ")) {
    throw '请统一 package.json、app.manifest 和 DESKTOP.txt 的版本号。'
}

# Use only the needed files from the pinned Microsoft package. Hold the
# verified stream open until the last file has been extracted.
$sdkVersion = '1.0.4402.50'
$pin = 'CE932A5FC2E49A050839434EEC3D31F8FF0B7CB8E2FFCC79CB541B256F4B1F2B'
$archive = Join-Path $workspace ".build\microsoft.web.webview2.$sdkVersion.nupkg"
if (![IO.File]::Exists($archive)) {
    $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdkVersion/microsoft.web.webview2.$sdkVersion.nupkg"
    $download = "$archive.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        Invoke-WebRequest -Uri $url -OutFile $download -TimeoutSec 120
        if ((Get-FileHash -LiteralPath $download).Hash -ne $pin) { throw 'WebView2 SDK 下载校验失败。' }
        [IO.File]::Move($download, $archive)
    } finally {
        if ([IO.File]::Exists($download)) { [IO.File]::Delete($download) }
    }
}

$stream = [IO.File]::OpenRead($archive)
try {
    if ((Get-FileHash -InputStream $stream).Hash -ne $pin) { throw "WebView2 SDK 缓存校验失败，请检查 $archive" }
    $stream.Position = 0
    $sdk = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Read)
    try {
        foreach ($member in @(
            'lib/net462/Microsoft.Web.WebView2.Core.dll',
            'lib/net462/Microsoft.Web.WebView2.WinForms.dll',
            'runtimes/win-x64/native/WebView2Loader.dll',
            'LICENSE.txt', 'NOTICE.txt'
        )) {
            $entry = $sdk.GetEntry($member)
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $folder $entry.Name), $true)
        }
    } finally { $sdk.Dispose() }
} finally { $stream.Dispose() }

$env:GOOS = 'windows'
$env:GOARCH = 'amd64'
$env:CGO_ENABLED = '0'
$env:GOWORK = 'off'
Push-Location -LiteralPath "$workspace\bridge"
try {
    & go.exe build -mod=readonly -trimpath -buildvcs=false '-ldflags=-s -w -buildid=' -o "$folder\Serverview.Bridge.exe" .
    if ($LASTEXITCODE) { throw 'SSH 组件编译失败。' }
    $modules = @(& go.exe list -mod=readonly -deps -f '{{with .Module}}{{if not .Main}}{{.Path}}|{{.Dir}}{{end}}{{end}}' . | Sort-Object -Unique)
    if ($LASTEXITCODE) { throw '无法枚举 Go 依赖。' }
    $goSdk = & go.exe env GOROOT
    if ($LASTEXITCODE) { throw '无法读取 Go SDK 路径。' }
} finally { Pop-Location }

. "$PSScriptRoot\resources.ps1"
$exe = Join-Path $folder 'Serverview.exe'
$arguments = @(
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', "/out:$exe",
    "/win32manifest:$source\app.manifest", "/win32icon:$source\Serverview.ico", "/resource:$site,workspace.html",
    '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Web.Extensions.dll',
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
    "/reference:$folder\Microsoft.Web.WebView2.Core.dll", "/reference:$folder\Microsoft.Web.WebView2.WinForms.dll"
)
$arguments += New-ServerviewResources -Workspace $workspace -Folder $folder -GoSdk $goSdk -Modules $modules
$arguments += @(
    "$source\LocalSampler.cs", "$source\LocalProcesses.cs", '/reference:System.Management.dll',"$source\LocalHardware.cs","$source\DesktopBridge.cs", "$source\CatalogChanges.cs",
    "$source\Tray.cs", "$source\Workbench.cs", "$source\SingleInstance.cs",
    '/reference:System.Net.Http.dll', '/reference:System.Runtime.Serialization.dll', '/reference:System.Security.dll',
    "$source\UpdateTransport.cs", "$source\UpdateFiles.cs", "$source\UpdateKey.cs",
    "$source\UpdateAccess.cs", "$source\UpdateInstaller.cs", "$source\Updates.cs"
)
& $compiler @arguments
if ($LASTEXITCODE) { throw 'Windows 客户端编译失败。' }

# Publish only a complete desktop application. Never overwrite the copy
# distributed in the repository root.
$assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($exe))
if ($assembly.GetName().Version.ToString() -ne "$version.0") { throw '请统一 Workbench.cs 与 package.json 的版本号。' }
$parts = @{
    'workspace.html' = $site
    'runtime.zip' = "$folder\runtime.zip"
    'notices.json' = "$folder\notices.json"
    'guide.txt' = "$source\DESKTOP.txt"
}
if ($assembly.GetManifestResourceNames().Length -ne $parts.Count) { throw '嵌入资源数量异常。' }
foreach ($part in $parts.GetEnumerator()) {
    $embedded = $assembly.GetManifestResourceStream($part.Key)
    try {
        if ((Get-FileHash -InputStream $embedded).Hash -ne (Get-FileHash -LiteralPath $part.Value).Hash) {
            throw "嵌入资源校验失败 $($part.Key)"
        }
    } finally { $embedded.Dispose() }
}
$target = Join-Path $output 'Serverview.exe'
[IO.File]::Move($exe, $target, $true)
Write-Output "Serverview $version  $target"
Write-Output "SHA-256  $((Get-FileHash -LiteralPath $target).Hash)"
