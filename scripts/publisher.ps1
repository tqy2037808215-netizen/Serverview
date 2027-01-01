#Requires -Version 7.4
# Optional publisher tooling. Ordinary users and source builds never need a private key.
[CmdletBinding(DefaultParameterSetName = 'Sign')]
param(
    [Parameter(Mandatory,ParameterSetName='Initialize')][switch]$Initialize,
    [Parameter(Mandatory,ParameterSetName='Sign')][string]$InputFile,
    [Parameter(Mandatory,ParameterSetName='Sign')][string]$OutputFile,
    [Parameter(Mandatory,ParameterSetName='Backup')][string]$Backup,
    [Parameter(Mandatory,ParameterSetName='Restore')][string]$Restore
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw '发布工具需在 Windows 中运行。' }
$root = Split-Path -Parent $PSScriptRoot
$publicPath = Join-Path $root 'windows\UpdateKey.cs'
$magic = [Text.Encoding]::ASCII.GetBytes('Serverview:Release:RSA3072-SHA256:v1')
$sha = [Security.Cryptography.HashAlgorithmName]::SHA256
$padding = [Security.Cryptography.RSASignaturePadding]::Pkcs1
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$target = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
if (!$target -or $target.StartsWith('\\')) { throw '找不到本地应用数据目录。' }
foreach ($part in 'Serverview','Publisher') {
    $target = Join-Path $target $part
    [void][IO.Directory]::CreateDirectory($target)
    if (([IO.File]::GetAttributes($target) -band [IO.FileAttributes]::ReparsePoint)) { throw '发布密钥目录不能是链接。' }
}
function Write-NewFile([string]$Path,[byte[]]$Content) {
    $out = [IO.File]::Open($Path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $out.Write($Content, 0, $Content.Length); $out.Flush($true) } finally { $out.Dispose() }
}
function Read-BackupPassword {
    $secret = Read-Host -AsSecureString '输入用于迁移的独立长口令（至少 16 个字符）'
    try {
        if ($secret.Length -lt 16) { throw '口令过短。' }
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($secret)
        try {
            $buffer = [byte[]]::new($secret.Length * 2)
            [Runtime.InteropServices.Marshal]::Copy($ptr,$buffer,0,$buffer.Length)
            return ,$buffer
        } finally { [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($ptr) }
    } finally { $secret.Dispose() }
}
$rsa = [Security.Cryptography.RSA]::Create()
$plain = $null
$pass = $null
$repeat = $null
try {
    if ($Initialize) {
        if (Test-Path -LiteralPath $publicPath) { throw '已存在信任公钥，拒绝覆盖。' }
        $rsa.KeySize = 3072
        $modulus = [Convert]::ToBase64String($rsa.ExportParameters($false).Modulus)
    } else {
        $keyText = [IO.File]::ReadAllText($publicPath)
        if ($keyText -cnotmatch 'const string Modulus = "([A-Za-z0-9+/]{512})"') { throw '公钥文件不完整。' }
        $modulus = $Matches[1]
    }
    $id = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Convert]::FromBase64String($modulus)))
    $key = Join-Path $target "$id.dpapi"
    $read = 0
    if ($PSCmdlet.ParameterSetName -eq 'Restore') {
        $pass = Read-BackupPassword
        $backupBytes = [IO.File]::ReadAllBytes((Get-Item -LiteralPath $Restore).FullName)
        $rsa.ImportEncryptedPkcs8PrivateKey([byte[]]$pass,$backupBytes,[ref]$read)
        if ($read -ne $backupBytes.Length) { throw '备份文件长度无效。' }
    } elseif (!$Initialize) {
        if (![IO.File]::Exists($key)) { throw '当前 Windows 用户没有对应的发布私钥。请在原发布电脑上签名或从加密备份恢复。' }
        $plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($key),$magic,$scope)
        $rsa.ImportPkcs8PrivateKey([byte[]]$plain,[ref]$read)
        if ($read -ne $plain.Length) { throw '本地密钥长度无效。' }
    }
    if ($rsa.KeySize -ne 3072 -or [Convert]::ToBase64String($rsa.ExportParameters($false).Modulus) -cne $modulus -or
        [Convert]::ToBase64String($rsa.ExportParameters($false).Exponent) -cne 'AQAB') { throw '密钥与当前客户端的公钥不符。' }
    if ($Initialize -or $PSCmdlet.ParameterSetName -eq 'Restore') {
        $plain = $rsa.ExportPkcs8PrivateKey()
        Write-NewFile $key ([Security.Cryptography.ProtectedData]::Protect($plain,$magic,$scope))
        if ($Initialize) {
            $source = @"
// Only the public verification key belongs in the distribution.
namespace Serverview {
    internal static class UpdateKey {
        internal const string Modulus = "$modulus";
    }
}
"@
            Write-NewFile $publicPath ([Text.Encoding]::UTF8.GetBytes($source.Replace([string][char]13,'') + [char]10))
        }
        Write-Output "已保存受当前 Windows 账号保护的发布密钥。公钥指纹 $id"
    } elseif ($PSCmdlet.ParameterSetName -eq 'Backup') {
        $path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Backup)
        if ($path.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase) -or !($path.EndsWith('.svkey'))) {
            throw '请在项目外指定 .svkey 备份文件。勿提交到版本库。'
        }
        $pass = Read-BackupPassword
        $repeat = Read-BackupPassword
        if (![Security.Cryptography.CryptographicOperations]::FixedTimeEquals([byte[]]$pass,[byte[]]$repeat)) { throw '两次口令不一致。' }
        $pbe = [Security.Cryptography.PbeParameters]::new([Security.Cryptography.PbeEncryptionAlgorithm]::Aes256Cbc,$sha,600000)
        $protected = $rsa.ExportEncryptedPkcs8PrivateKey([byte[]]$pass,$pbe)
        Write-NewFile $path $protected
        Write-Output '已导出加密备份，请与口令分开妥善保管。'
    } else {
        $file = Get-Item -LiteralPath $InputFile
        $path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputFile)
        if ($file.LinkType -or $file.Length -gt 128MB -or $file.VersionInfo.ProductName -ne 'Serverview · GPU 训练工作台' -or
            [IO.Path]::GetExtension($path) -ine '.exe') { throw '需要有效的 Serverview EXE。' }
        $body = [IO.File]::ReadAllBytes($file.FullName)
        $binary = [Text.Encoding]::Latin1.GetString($body)
        if (!$binary.Contains([Text.Encoding]::Latin1.GetString([Text.Encoding]::Unicode.GetBytes($modulus)))) {
            throw '程序未使用对应的更新公钥。'
        }
        $trailer = $body.Length - $magic.Length - 384
        if ($trailer -gt 0 -and $binary.Substring($trailer,$magic.Length) -ceq [Text.Encoding]::ASCII.GetString($magic)) {
            throw '请使用尚未添加更新签名的原始构建产物。'
        }
        $content = [byte[]]::new($body.Length + $magic.Length)
        $body.CopyTo($content,0)
        $magic.CopyTo($content,$body.Length)
        $signature = $rsa.SignData($content,$sha,$padding)
        if (!$rsa.VerifyData($content,$signature,$sha,$padding) -or $signature.Length -ne 384) { throw '签名自检未通过。' }
        $signed = [byte[]]::new($content.Length + $signature.Length)
        $content.CopyTo($signed,0)
        $signature.CopyTo($signed,$content.Length)
        Write-NewFile $path $signed
        Write-Output "已写入单文件更新签名  $path"
        Write-Output "SHA-256  $((Get-FileHash -LiteralPath $path).Hash)"
    }
} finally {
    $rsa.Dispose()
    foreach ($data in @($plain,$pass,$repeat)) { if ($data) { [Array]::Clear($data,0,$data.Length) } }
}
