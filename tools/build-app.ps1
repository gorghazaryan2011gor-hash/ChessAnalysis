#requires -Version 5.1
# Builds the native Windows shell ChessReview.exe (WinForms + WebView2, .NET Framework 4.8, csc.exe).
# Pure ASCII file on purpose (Windows PowerShell 5.1 reads BOM-less scripts as ANSI).
param(
    [string]$SdkVersion = '1.0.4402.50',
    [switch]$ForceSdk
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Src = Join-Path $Root 'src\ChessReview.cs'
$Manifest = Join-Path $Root 'src\app.manifest'
$AppConfig = Join-Path $Root 'src\ChessReview.exe.config'
$Icon = Join-Path $Root 'web\favicon.ico'
$OutExe = Join-Path $Root 'ChessReview.exe'
$OutConfig = Join-Path $Root 'ChessReview.exe.config'

foreach ($f in @($Src, $Manifest, $AppConfig, $Icon)) {
    if (-not (Test-Path -LiteralPath $f)) { throw "Missing file: $f" }
}

$Csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $Csc)) { throw "csc.exe not found: $Csc" }

# ---- 1. WebView2 SDK (managed assemblies + native loader) ---------------------
$core = Join-Path $Root 'Microsoft.Web.WebView2.Core.dll'
$winforms = Join-Path $Root 'Microsoft.Web.WebView2.WinForms.dll'
$loader = Join-Path $Root 'WebView2Loader.dll'
$stamp = Join-Path $Root 'webview2-sdk.version'
$needSdk = $ForceSdk -or (-not (Test-Path -LiteralPath $core)) -or (-not (Test-Path -LiteralPath $winforms)) -or (-not (Test-Path -LiteralPath $loader))
if (-not $needSdk -and (Test-Path -LiteralPath $stamp)) {
    $have = ([IO.File]::ReadAllText($stamp)).Trim()
    if ($have -ne $SdkVersion) { $needSdk = $true }
}

if ($needSdk) {
    Write-Host "Downloading Microsoft.Web.WebView2 $SdkVersion ..."
    $tmp = Join-Path $env:TEMP ('chessreview-wv2-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $nupkg = Join-Path $tmp 'sdk.nupkg'
        $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$SdkVersion/microsoft.web.webview2.$SdkVersion.nupkg"
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $url -OutFile $nupkg -UseBasicParsing -TimeoutSec 120
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zipDir = Join-Path $tmp 'x'
        [IO.Compression.ZipFile]::ExtractToDirectory($nupkg, $zipDir)
        Copy-Item -LiteralPath (Join-Path $zipDir 'lib\net462\Microsoft.Web.WebView2.Core.dll') -Destination $core -Force
        Copy-Item -LiteralPath (Join-Path $zipDir 'lib\net462\Microsoft.Web.WebView2.WinForms.dll') -Destination $winforms -Force
        Copy-Item -LiteralPath (Join-Path $zipDir 'runtimes\win-x64\native\WebView2Loader.dll') -Destination $loader -Force
        $licDir = Join-Path $Root 'licenses'
        New-Item -ItemType Directory -Path $licDir -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $zipDir 'LICENSE.txt') -Destination (Join-Path $licDir 'WebView2-LICENSE.txt') -Force
        [IO.File]::WriteAllText($stamp, $SdkVersion, (New-Object Text.UTF8Encoding($false)))
    }
    finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ---- 2. compile ChessReview.exe ---------------------------------------------
$cscArgs = @(
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    '/codepage:65001',
    '/utf8output',
    "/out:$OutExe",
    "/win32icon:$Icon",
    "/win32manifest:$Manifest",
    "/resource:$Icon,ChessReview.favicon.ico",
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    "/r:$core",
    "/r:$winforms",
    $Src
)
$output = & $Csc @cscArgs 2>&1
$code = $LASTEXITCODE
if ($output) { $output | ForEach-Object { Write-Host $_ } }
if ($code -ne 0) { throw "csc.exe failed with exit code $code" }

Copy-Item -LiteralPath $AppConfig -Destination $OutConfig -Force

$exeInfo = Get-Item -LiteralPath $OutExe
$ver = $exeInfo.VersionInfo.FileVersion
Write-Host ("Built: {0} ({1} bytes, version {2})" -f $exeInfo.FullName, $exeInfo.Length, $ver)
Write-Host ("Runtime files: Microsoft.Web.WebView2.Core.dll, Microsoft.Web.WebView2.WinForms.dll, WebView2Loader.dll, ChessReview.exe.config")
exit 0
