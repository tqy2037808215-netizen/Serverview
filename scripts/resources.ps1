# Invoked after the private bridge has been built. Enumerate exact inputs,
# never a directory which can also contain reports, user files or old builds.
function New-ServerviewResources {
    param([string]$Workspace,[string]$Folder,[string]$GoSdk,[string[]]$Modules)
    $runtime = Join-Path $Folder 'runtime.zip'
    $members = @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll','Serverview.Bridge.exe')
    $digests = [Collections.Generic.List[string]]::new()
    $stream = [IO.File]::Create($runtime)
    try {
        $zip = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create, $true)
        try {
            foreach ($name in $members) {
                $file = Join-Path $Folder $name
                $entry = $zip.CreateEntry($name,[IO.Compression.CompressionLevel]::Optimal)
                $entry.LastWriteTime = [DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
                $inputStream = [IO.File]::OpenRead($file)
                try {
                    # Hash the same locked bytes that go into the archive.
                    $sha = (Get-FileHash -InputStream $inputStream -Algorithm SHA256).Hash
                    $inputStream.Position = 0
                    $digests.Add('case "'+$name+'": return "'+$sha+'";')
                    $outputStream = $entry.Open()
                    try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose() }
                } finally { $inputStream.Dispose() }
            }
        } finally { $zip.Dispose() }
    } finally { $stream.Dispose() }
    $digest = (Get-FileHash -LiteralPath $runtime).Hash
    $hashSource = Join-Path $Folder 'RuntimeHash.g.cs'
    [IO.File]::WriteAllText($hashSource, @"
namespace Serverview {
    internal static partial class Portable {
        const string RuntimeHash = "$digest";
        internal static string ComponentHash(string name) {
            switch (name) {
                $($digests -join [Environment]::NewLine)
                default: throw new System.IO.InvalidDataException();
            }
        }
    }
}
"@)

    $licenses = [ordered]@{
        'Serverview · MIT' = Join-Path $Workspace 'LICENSE'
        'Microsoft WebView2' = Join-Path $Folder 'LICENSE.txt'
        'WebView2 NOTICE' = Join-Path $Folder 'NOTICE.txt'
        'Go' = Join-Path $GoSdk 'LICENSE'
    }
    foreach ($module in @('react','react-dom','scheduler','lucide-react','@xterm/xterm','@xterm/addon-search','@xterm/addon-fit')) {
        $licenses[$module] = Join-Path $Workspace "node_modules/$module/LICENSE"
    }
    foreach ($info in $Modules) {
        $pair = $info.Split('|')
        $lic = Get-ChildItem -LiteralPath $pair[1] -Filter 'LICENSE*' -File | Sort-Object Name | Select-Object -First 1
        if (!$lic) { throw "Missing dependency license for $($pair[0])" }
        $licenses[$pair[0]] = $lic.FullName
    }
    if ($licenses.Count -lt 15) { throw 'Incomplete third-party notice inventory' }
    $sections = foreach ($pair in $licenses.GetEnumerator()) {
        $content = [IO.File]::ReadAllText($pair.Value)
        if ([string]::IsNullOrWhiteSpace($content)) { throw 'Empty license' }
        [ordered]@{name=$pair.Key;text=$content}
    }
    $noticeFile = Join-Path $Folder 'notices.json'
    [IO.File]::WriteAllText($noticeFile,($sections | ConvertTo-Json -AsArray -Compress -Depth 3))
    return @(
        '/reference:System.IO.Compression.dll', '/debug-',
        "/resource:$runtime,runtime.zip", "/resource:$noticeFile,notices.json",
        "/resource:$Workspace\windows\DESKTOP.txt,guide.txt", $hashSource, "$Workspace\windows\Portable.cs"
    )
}
