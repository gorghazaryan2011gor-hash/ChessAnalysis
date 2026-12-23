#requires -Version 5.1
# Chess Review launcher: starts the local server if it is not running yet and opens the app window.
# Pure ASCII file on purpose (Windows PowerShell 5.1 reads BOM-less scripts as ANSI).

param(
    [switch]$NoBrowser,
    [int]$Port = 0
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerScript = Join-Path $Root 'server.ps1'
$ConfigPath = Join-Path $Root 'config.json'
$RuntimePath = Join-Path $Root 'runtime.json'

function Show-Fatal([string]$msg) {
    try { Write-Host $msg } catch { }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [void][System.Windows.Forms.MessageBox]::Show($msg, 'Chess Review', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error)
    } catch { }
}

function Get-LauncherConfig {
    $cfg = @{ port = 8765; openInAppWindow = $true }
    try {
        if (Test-Path -LiteralPath $ConfigPath) {
            $c = ([IO.File]::ReadAllText($ConfigPath, [Text.Encoding]::UTF8)) | ConvertFrom-Json
            if ($c.port) { $cfg.port = [int]$c.port }
            if ($null -ne $c.openInAppWindow) { $cfg.openInAppWindow = [bool]$c.openInAppWindow }
        }
    } catch { }
    return $cfg
}

function Get-ServerStatus([int]$p) {
    if ($p -lt 1 -or $p -gt 65535) { return $null }
    try {
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:$p/api/status" -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
        if ($r.StatusCode -eq 200) {
            $j = $r.Content | ConvertFrom-Json
            if ($j.app -eq 'chess-review') { return $j }
        }
    } catch { }
    return $null
}

function Test-PortFree([int]$p) {
    $l = $null
    try {
        $l = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $p)
        $l.Start()
        return $true
    } catch {
        return $false
    } finally {
        if ($l) { try { $l.Stop() } catch { } }
    }
}

try {
    $cfg = Get-LauncherConfig
    $base = [int]$cfg.port
    if ($Port -gt 0) { $base = $Port }
    if ($base -lt 1024 -or $base -gt 65000) { $base = 8765 }

    # 1. Is a Chess Review server already running? (the one recorded in runtime.json, or the configured port)
    $usePort = 0
    if (Test-Path -LiteralPath $RuntimePath) {
        try {
            $r = ([IO.File]::ReadAllText($RuntimePath, [Text.Encoding]::UTF8)) | ConvertFrom-Json
            $rp = [int]$r.port
            if ($rp -gt 0 -and (Get-ServerStatus $rp)) { $usePort = $rp }
        } catch { }
    }
    if ($usePort -eq 0 -and (Get-ServerStatus $base)) { $usePort = $base }

    # 2. Not running: pick a free port (starting from the configured one) and start the server hidden.
    if ($usePort -eq 0) {
        $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        for ($i = 0; $i -lt 25; $i++) {
            $p = $base + $i
            if ($p -gt 65000) { break }
            if (-not (Test-PortFree $p)) { continue }
            $argLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $ServerScript + '" -Port ' + $p
            Start-Process -FilePath $psExe -ArgumentList $argLine -WorkingDirectory $Root -WindowStyle Hidden | Out-Null
            $sw = [Diagnostics.Stopwatch]::StartNew()
            while ($sw.Elapsed.TotalSeconds -lt 20) {
                Start-Sleep -Milliseconds 250
                if (Get-ServerStatus $p) { $usePort = $p; break }
            }
            if ($usePort -gt 0) { break }
        }
        if ($usePort -eq 0) {
            throw ("Could not start the local server. Details: " + (Join-Path $Root 'logs\server.log'))
        }
    }

    if ($NoBrowser) { exit 0 }
    $url = "http://127.0.0.1:$usePort/"

    # 3. Open the UI. Prefer a chromeless app window in Chrome, then Edge, then the default browser.
    $opened = $false
    if ($cfg.openInAppWindow) {
        $cands = New-Object System.Collections.Generic.List[string]
        foreach ($baseDir in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
            if ($baseDir) { $cands.Add((Join-Path $baseDir 'Google\Chrome\Application\chrome.exe')) }
        }
        foreach ($baseDir in @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA)) {
            if ($baseDir) { $cands.Add((Join-Path $baseDir 'Microsoft\Edge\Application\msedge.exe')) }
        }
        foreach ($exe in $cands) {
            if (Test-Path -LiteralPath $exe -PathType Leaf) {
                try {
                    Start-Process -FilePath $exe -ArgumentList @("--app=$url", '--window-size=1520,980')
                    $opened = $true
                    break
                } catch { }
            }
        }
    }
    if (-not $opened) { Start-Process $url }
    exit 0
}
catch {
    Show-Fatal ("Chess Review: " + $_.Exception.Message)
    exit 1
}
