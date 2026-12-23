#requires -Version 5.1
# Chess Review stopper: asks the local server to shut down and cleans up leftovers.
# Pure ASCII file on purpose (Windows PowerShell 5.1 reads BOM-less scripts as ANSI).

param(
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$RuntimePath = Join-Path $Root 'runtime.json'
$ConfigPath = Join-Path $Root 'config.json'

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

function Stop-ProcessTree([int]$procId) {
    if ($procId -le 0) { return }
    try {
        $children = Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $procId) -ErrorAction Stop
        foreach ($c in $children) { Stop-ProcessTree ([int]$c.ProcessId) }
    } catch { }
    try { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue } catch { }
}

$ports = New-Object System.Collections.Generic.List[int]
$runtimePid = 0
if (Test-Path -LiteralPath $RuntimePath) {
    try {
        $r = ([IO.File]::ReadAllText($RuntimePath, [Text.Encoding]::UTF8)) | ConvertFrom-Json
        if ($r.port) { $ports.Add([int]$r.port) }
        if ($r.pid) { $runtimePid = [int]$r.pid }
    } catch { }
}
try {
    $c = ([IO.File]::ReadAllText($ConfigPath, [Text.Encoding]::UTF8)) | ConvertFrom-Json
    if ($c.port) {
        $cp = [int]$c.port
        if (-not $ports.Contains($cp)) { $ports.Add($cp) }
    }
} catch { }

$stopped = $false
foreach ($p in $ports) {
    if (-not (Get-ServerStatus $p)) { continue }
    try {
        [void](Invoke-WebRequest -Uri "http://127.0.0.1:$p/api/shutdown" -Method Post -UseBasicParsing -TimeoutSec 3 -Headers @{ 'X-Chess-Review' = '1' } -ContentType 'application/json' -Body '{}' -ErrorAction Stop)
    } catch { }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.Elapsed.TotalSeconds -lt 6) {
        Start-Sleep -Milliseconds 200
        if (-not (Get-ServerStatus $p)) { $stopped = $true; break }
    }
}

# Graceful shutdown failed (e.g. server is hung): kill the recorded server process and its engine child.
if (-not $stopped -and $runtimePid -gt 0) {
    $proc = Get-Process -Id $runtimePid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -match '^powershell') {
        Stop-ProcessTree $runtimePid
        $stopped = $true
    }
}

try {
    if (Test-Path -LiteralPath $RuntimePath) {
        $still = $false
        if (-not $stopped) {
            try {
                $r = ([IO.File]::ReadAllText($RuntimePath, [Text.Encoding]::UTF8)) | ConvertFrom-Json
                if ($r.port -and (Get-ServerStatus ([int]$r.port))) { $still = $true }
            } catch { }
        }
        if (-not $still) { Remove-Item -LiteralPath $RuntimePath -Force -ErrorAction SilentlyContinue }
    }
} catch { }

if (-not $Quiet) {
    if ($stopped) { Write-Host 'Chess Review server stopped.' } else { Write-Host 'Chess Review server is not running.' }
}
exit 0
