#requires -Version 5.1
# Chess Review local server: serves the web UI and bridges requests to a Stockfish UCI engine.
# Pure ASCII file on purpose (Windows PowerShell 5.1 reads BOM-less scripts as ANSI).

param(
    [int]$Port = 0,
    [switch]$Foreground
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$WebRoot = Join-Path $Root 'web'
$ConfigPath = Join-Path $Root 'config.json'
$LogDir = Join-Path $Root 'logs'
$RuntimePath = Join-Path $Root 'runtime.json'
if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$LogFile = Join-Path $LogDir 'server.log'
$script:Quiet = $true

function Write-Log([string]$msg) {
    try {
        $line = "[{0}] {1}`r`n" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
        [IO.File]::AppendAllText($LogFile, $line, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
    if ($Foreground) { Write-Host ("[log] " + $msg) }
}

# ---------------------------------------------------------------- config

$script:Config = [ordered]@{
    port            = 8765
    enginePath      = ''
    threads         = 4
    hash            = 256
    openInAppWindow = $true
}

if (Test-Path $ConfigPath) {
    try {
        $raw = [IO.File]::ReadAllText($ConfigPath, [Text.Encoding]::UTF8)
        $c = $raw | ConvertFrom-Json
        foreach ($k in @('port', 'enginePath', 'threads', 'hash', 'openInAppWindow')) {
            $v = $c.$k
            if ($null -ne $v) { $script:Config[$k] = $v }
        }
    } catch {
        Write-Log "Config read error: $($_.Exception.Message)"
    }
}

if ($Port -le 0) { $Port = [int]$script:Config.port }
if ($Port -lt 1 -or $Port -gt 65000) { $Port = 8765 }

# ---------------------------------------------------------------- engine discovery / UCI

function Find-Engine {
    $candidates = New-Object System.Collections.Generic.List[string]
    $cfgPath = [string]$script:Config.enginePath
    if ($cfgPath -and (Test-Path -LiteralPath $cfgPath -PathType Leaf)) { $candidates.Add((Resolve-Path -LiteralPath $cfgPath).Path) }

    $dirs = @(
        (Join-Path $Root 'engine'),
        (Join-Path $env:USERPROFILE 'Downloads'),
        'C:\stockfish',
        (Join-Path $env:LOCALAPPDATA 'Programs\stockfish'),
        (Join-Path $env:ProgramFiles 'stockfish')
    )
    foreach ($d in $dirs) {
        if (-not (Test-Path -LiteralPath $d)) { continue }
        try {
            $found = Get-ChildItem -LiteralPath $d -Recurse -Depth 5 -Filter 'stockfish*.exe' -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Length -gt 500KB } | Sort-Object Length -Descending
            foreach ($f in $found) { $candidates.Add($f.FullName) }
        } catch { }
    }
    foreach ($cmdName in @('stockfish', 'stockfish.exe')) {
        $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) { $candidates.Add($cmd.Source) }
    }
    foreach ($c in $candidates) { if (Test-Path -LiteralPath $c -PathType Leaf) { return $c } }
    return $null
}

$script:Engine = $null

function Send-Uci([string]$cmd) {
    $eng = $script:Engine
    if (-not $eng) { throw 'Engine is not running' }
    $eng.In.WriteLine($cmd)
    $eng.In.Flush()
}

function Stop-Engine {
    if ($script:Engine) {
        try {
            if (-not $script:Engine.Proc.HasExited) {
                try { Send-Uci 'quit' } catch { }
                if (-not $script:Engine.Proc.WaitForExit(1500)) { $script:Engine.Proc.Kill() }
            }
        } catch { }
        try { $script:Engine.Proc.Dispose() } catch { }
        $script:Engine = $null
    }
}

function Set-EngineResource([int]$Threads, [int]$HashSize) {
    $eng = $script:Engine
    $changed = $false
    if ($eng.Threads -ne $Threads) { Send-Uci "setoption name Threads value $Threads"; $eng.Threads = $Threads; $changed = $true }
    if ($eng.Hash -ne $HashSize) { Send-Uci "setoption name Hash value $HashSize"; $eng.Hash = $HashSize; $changed = $true }
    if ($changed) {
        Send-Uci 'isready'
        while ($true) {
            $l = $eng.Out.ReadLine()
            if ($null -eq $l) { throw 'Engine terminated while applying options' }
            if ($l.Trim() -eq 'readyok') { break }
        }
    }
}

function Ensure-Engine {
    if ($script:Engine -and -not $script:Engine.Proc.HasExited) { return }
    Stop-Engine
    $exe = Find-Engine
    if (-not $exe) { throw 'Stockfish executable not found' }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.WorkingDirectory = Split-Path -Parent $exe
    $psi.Arguments = ''
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $errTask = $proc.StandardError.ReadToEndAsync()

    $eng = @{
        Proc     = $proc
        In       = $proc.StandardInput
        Out      = $proc.StandardOutput
        ErrTask  = $errTask
        Path     = $exe
        Name     = 'Stockfish'
        Threads  = 0
        Hash     = 0
        MultiPV  = 0
    }
    $script:Engine = $eng

    Send-Uci 'uci'
    $name = 'Stockfish'
    while ($true) {
        $line = $eng.Out.ReadLine()
        if ($null -eq $line) {
            $errText = ''
            try { if ($errTask.Wait(500)) { $errText = $errTask.Result } } catch { }
            throw "Engine closed output during UCI handshake. $errText"
        }
        if ($line -match '^id name (.+)$') { $name = $Matches[1].Trim() }
        if ($line.Trim() -eq 'uciok') { break }
    }
    $eng.Name = $name
    Write-Log "Engine started: $name ($exe)"

    $t = [Math]::Max(1, [Math]::Min(64, [int]$script:Config.threads))
    $h = [Math]::Max(16, [Math]::Min(4096, [int]$script:Config.hash))
    Set-EngineResource -Threads $t -HashSize $h
}

function Invoke-Go {
    param(
        [string]$Fen,
        [int]$Depth,
        [int]$Movetime,
        [int]$MultiPv,
        [string]$SearchMoves = ''
    )
    $eng = $script:Engine
    if ($eng.MultiPV -ne $MultiPv) {
        Send-Uci "setoption name MultiPV value $MultiPv"
        $eng.MultiPV = $MultiPv
    }
    Send-Uci "position fen $Fen"
    $go = "go depth $Depth movetime $Movetime"
    if ($SearchMoves) { $go += " searchmoves $SearchMoves" }
    Send-Uci $go

    $lines = @{}
    $best = $null
    $mateTerminal = $false
    while ($true) {
        $line = $eng.Out.ReadLine()
        if ($null -eq $line) { throw 'Engine terminated unexpectedly' }
        if ($line.StartsWith('bestmove')) {
            $parts = $line -split '\s+'
            if ($parts.Count -ge 2) { $best = $parts[1] }
            break
        }
        if (-not $line.StartsWith('info ')) { continue }
        if ($line -notmatch ' pv ') { continue }
        if ($line -notmatch ' score ') { continue }
        if ($line -match ' (upperbound|lowerbound)') { continue }

        $depthCur = 0
        if ($line -match ' depth (\d+) ') { $depthCur = [int]$Matches[1] }
        $mp = 1
        if ($line -match ' multipv (\d+) ') { $mp = [int]$Matches[1] }
        $scoreType = 'cp'
        $scoreVal = 0
        if ($line -match ' score (cp|mate) (-?\d+)') {
            $scoreType = $Matches[1]
            $scoreVal = [int]$Matches[2]
        } else { continue }
        $nodes = [long]0
        if ($line -match ' nodes (\d+) ') { $nodes = [long]$Matches[1] }
        $nps = [long]0
        if ($line -match ' nps (\d+) ') { $nps = [long]$Matches[1] }
        $timeMs = 0
        if ($line -match ' time (\d+) ') { $timeMs = [int]$Matches[1] }
        $pvStr = $line.Substring($line.IndexOf(' pv ') + 4).Trim()
        $pv = @($pvStr -split '\s+')

        $entry = [ordered]@{
            multipv = $mp
            depth   = $depthCur
            score   = [ordered]@{ type = $scoreType; value = $scoreVal }
            nodes   = $nodes
            nps     = $nps
            time    = $timeMs
            pv      = $pv
        }
        $lines[$mp] = $entry
        if ($scoreType -eq 'mate' -and $scoreVal -eq 0 -and $depthCur -le 1) { $mateTerminal = $true }
    }

    $sorted = @()
    foreach ($k in ($lines.Keys | Sort-Object)) { $sorted += $lines[$k] }

    return [ordered]@{
        lines    = $sorted
        bestmove = $best
        terminal = $mateTerminal
    }
}

function Clamp-Int($value, [int]$min, [int]$max, [int]$default) {
    try {
        if ($null -eq $value) { return $default }
        $v = [int]$value
        if ($v -lt $min) { return $min }
        if ($v -gt $max) { return $max }
        return $v
    } catch { return $default }
}

function Test-SafeFen([string]$fen) {
    if (-not $fen) { return $false }
    if ($fen -match '[^rnbqkpRNBQKP1-8/\- wKQkqabcdefgh0-9]') { return $false }
    $parts = $fen.Trim() -split '\s+'
    if ($parts.Count -lt 2) { return $false }
    if ($parts[1] -notin @('w', 'b')) { return $false }
    return $true
}

# ---------------------------------------------------------------- HTTP helpers

function Send-Bytes($stream, [string]$status, [string]$contentType, [byte[]]$body, [string]$cache = 'no-store') {
    $head = "HTTP/1.1 $status`r`nContent-Type: $contentType`r`nContent-Length: $($body.Length)`r`nCache-Control: $cache`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n"
    $hb = [Text.Encoding]::ASCII.GetBytes($head)
    $stream.Write($hb, 0, $hb.Length)
    if ($body.Length -gt 0) { $stream.Write($body, 0, $body.Length) }
    $stream.Flush()
}

function Send-Json($stream, $obj, [string]$status = '200 OK') {
    $json = ConvertTo-Json -InputObject $obj -Depth 12 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    Send-Bytes $stream $status 'application/json; charset=utf-8' $bytes
}

function Send-StreamHeaders($stream, [string]$contentType) {
    $head = "HTTP/1.1 200 OK`r`nContent-Type: $contentType`r`nCache-Control: no-store, no-cache`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n"
    $hb = [Text.Encoding]::ASCII.GetBytes($head)
    $stream.Write($hb, 0, $hb.Length)
    $stream.Flush()
}

function Write-StreamLine($stream, $obj) {
    $json = ConvertTo-Json -InputObject $obj -Depth 12 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json + "`n")
    try {
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
    } catch {
        throw 'client-gone'
    }
}

# True when an exception chain was caused by the client closing its socket mid-transfer.
function Test-ClientGoneError($err) {
    $e = $err
    for ($i = 0; $i -lt 8 -and $e; $i++) {
        if ($e -is [System.Net.Sockets.SocketException]) { return $true }
        if ($e -is [System.IO.IOException]) { return $true }
        $e = $e.InnerException
    }
    return $false
}

function Test-ClientGone($client) {
    try {
        $sock = $client.Client
        if (-not $sock.Connected) { return $true }
        if ($sock.Poll(0, [System.Net.Sockets.SelectMode]::SelectRead) -and $sock.Available -eq 0) { return $true }
        return $false
    } catch { return $true }
}

function Read-Request($stream) {
    $buf = New-Object byte[] 8192
    $data = New-Object System.Collections.Generic.List[byte]
    $headerEnd = -1
    while ($headerEnd -lt 0) {
        $n = 0
        try { $n = $stream.Read($buf, 0, $buf.Length) } catch { return $null }
        if ($n -le 0) { return $null }
        for ($k = 0; $k -lt $n; $k++) { $data.Add($buf[$k]) }
        $cnt = $data.Count
        if ($cnt -ge 4) {
            $from = [Math]::Max(0, $cnt - $n - 3)
            for ($i = $from; $i -le $cnt - 4; $i++) {
                if ($data[$i] -eq 13 -and $data[$i + 1] -eq 10 -and $data[$i + 2] -eq 13 -and $data[$i + 3] -eq 10) { $headerEnd = $i; break }
            }
        }
        if ($data.Count -gt 131072) { return $null }
    }
    $all = $data.ToArray()
    $headerText = [Text.Encoding]::ASCII.GetString($all, 0, $headerEnd)
    $hLines = $headerText -split "`r`n"
    $reqLine = $hLines[0] -split ' '
    if ($reqLine.Count -lt 2) { return $null }
    $method = $reqLine[0].ToUpperInvariant()
    $target = $reqLine[1]
    $headers = @{}
    for ($i = 1; $i -lt $hLines.Count; $i++) {
        $idx = $hLines[$i].IndexOf(':')
        if ($idx -gt 0) {
            $name = $hLines[$i].Substring(0, $idx).Trim().ToLowerInvariant()
            $val = $hLines[$i].Substring($idx + 1).Trim()
            $headers[$name] = $val
        }
    }
    $contentLength = 0
    if ($headers.ContainsKey('content-length')) {
        try { $contentLength = [int]$headers['content-length'] } catch { $contentLength = 0 }
    }
    if ($contentLength -lt 0) { $contentLength = 0 }
    if ($contentLength -gt 4194304) { return $null }
    $bodyStart = $headerEnd + 4
    while (($data.Count - $bodyStart) -lt $contentLength) {
        $need = $contentLength - ($data.Count - $bodyStart)
        $n = 0
        try { $n = $stream.Read($buf, 0, [Math]::Min($buf.Length, $need)) } catch { break }
        if ($n -le 0) { break }
        for ($k = 0; $k -lt $n; $k++) { $data.Add($buf[$k]) }
    }
    $bodyCount = [Math]::Min($contentLength, $data.Count - $bodyStart)
    $bodyBytes = New-Object byte[] $bodyCount
    if ($bodyCount -gt 0) { $data.CopyTo($bodyStart, $bodyBytes, 0, $bodyCount) }
    $bodyText = [Text.Encoding]::UTF8.GetString($bodyBytes)

    return @{ Method = $method; Target = $target; Headers = $headers; Body = $bodyText }
}

function Get-Mime([string]$path) {
    switch ([IO.Path]::GetExtension($path).ToLowerInvariant()) {
        '.html' { return 'text/html; charset=utf-8' }
        '.js'   { return 'text/javascript; charset=utf-8' }
        '.mjs'  { return 'text/javascript; charset=utf-8' }
        '.css'  { return 'text/css; charset=utf-8' }
        '.json' { return 'application/json; charset=utf-8' }
        '.svg'  { return 'image/svg+xml' }
        '.png'  { return 'image/png' }
        '.ico'  { return 'image/x-icon' }
        '.woff2' { return 'font/woff2' }
        '.txt'  { return 'text/plain; charset=utf-8' }
        default { return 'application/octet-stream' }
    }
}

# ---------------------------------------------------------------- API handlers

function Get-StatusObject {
    $exe = $null
    $name = $null
    $engineError = $null
    try {
        Ensure-Engine
        $exe = $script:Engine.Path
        $name = $script:Engine.Name
    } catch {
        $engineError = $_.Exception.Message
        $exe = Find-Engine
    }
    return [ordered]@{
        ok          = $true
        app         = 'chess-review'
        version     = '1.0.0'
        engineFound = [bool]$exe
        engineError = $engineError
        engine      = [ordered]@{ name = $name; path = $exe }
        settings    = [ordered]@{
            threads = [int]$script:Config.threads
            hash    = [int]$script:Config.hash
        }
        port        = $Port
    }
}

function Handle-Review($client, $stream, $req) {
    Send-StreamHeaders $stream 'application/x-ndjson; charset=utf-8'
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        Ensure-Engine
        $threads = Clamp-Int $req.threads 1 64 ([int]$script:Config.threads)
        $hashSize = Clamp-Int $req.hash 16 4096 ([int]$script:Config.hash)
        $depth = Clamp-Int $req.depth 4 40 18
        $movetime = Clamp-Int $req.movetime 50 30000 700
        $multipv = Clamp-Int $req.multipv 1 5 2
        $hard = Clamp-Int $req.hardSeconds 10 3600 900
        Set-EngineResource -Threads $threads -HashSize $hashSize

        $positions = @($req.positions)
        $total = $positions.Count
        if ($total -eq 0) { Write-StreamLine $stream ([ordered]@{ type = 'error'; message = 'No positions to analyze' }); return }
        Write-StreamLine $stream ([ordered]@{ type = 'engine'; name = $script:Engine.Name })
        $aborted = $false
        for ($i = 0; $i -lt $total; $i++) {
            if ($sw.Elapsed.TotalSeconds -gt $hard) { Write-StreamLine $stream ([ordered]@{ type = 'done'; count = $i; total = $total; aborted = $true; reason = 'time-limit' }); return }
            if (Test-ClientGone $client) { $aborted = $true; break }
            $fen = [string]$positions[$i]
            if (-not (Test-SafeFen $fen)) {
                Write-StreamLine $stream ([ordered]@{ type = 'pos'; index = $i; error = 'bad-fen'; lines = @(); bestmove = $null })
                continue
            }
            $res = Invoke-Go -Fen $fen.Trim() -Depth $depth -Movetime $movetime -MultiPv $multipv
            $msg = [ordered]@{
                type     = 'pos'
                index    = $i
                lines    = @($res.lines)
                bestmove = $res.bestmove
            }
            Write-StreamLine $stream $msg
            if (Test-ClientGone $client) { $aborted = $true; break }
        }
        $done = [ordered]@{ type = 'done'; count = $total; total = $total; aborted = $aborted; elapsed = [Math]::Round($sw.Elapsed.TotalSeconds, 2) }
        Write-StreamLine $stream $done
    } catch {
        $em = $_.Exception.Message
        if ($em -eq 'client-gone') {
            # The browser aborted the review (Stop button, closed tab): keep the engine running.
            Write-Log 'Review client disconnected'
        } else {
            Write-Log "Review error: $em"
            try { Write-StreamLine $stream ([ordered]@{ type = 'error'; message = $em }) } catch { }
            Stop-Engine
        }
    }
}

function Handle-Analyze($stream, $req) {
    try {
        Ensure-Engine
        $threads = Clamp-Int $req.threads 1 64 ([int]$script:Config.threads)
        $hashSize = Clamp-Int $req.hash 16 4096 ([int]$script:Config.hash)
        $depth = Clamp-Int $req.depth 4 40 20
        $movetime = Clamp-Int $req.movetime 50 30000 1200
        $multipv = Clamp-Int $req.multipv 1 5 3
        Set-EngineResource -Threads $threads -HashSize $hashSize
        $fen = [string]$req.fen
        if (-not (Test-SafeFen $fen)) { Send-Json $stream ([ordered]@{ ok = $false; error = 'bad-fen' }); return }
        $search = ''
        if ($req.searchMoves) {
            $sm = [string]$req.searchMoves
            if ($sm -match '^[a-h][1-8][a-h][1-8][qrbn]?$') { $search = $sm }
        }
        $res = Invoke-Go -Fen $fen.Trim() -Depth $depth -Movetime $movetime -MultiPv $multipv -SearchMoves $search
        Send-Json $stream ([ordered]@{
            ok       = $true
            fen      = $fen.Trim()
            lines    = @($res.lines)
            bestmove = $res.bestmove
            engine   = $script:Engine.Name
        })
    } catch {
        $em = $_.Exception.Message
        Write-Log "Analyze error: $em"
        Stop-Engine
        Send-Json $stream ([ordered]@{ ok = $false; error = $em })
    }
}

function Handle-Client($client) {
    $client.NoDelay = $true
    $stream = $client.GetStream()
    $client.ReceiveTimeout = 10000
    $client.SendTimeout = 30000
    # Browsers often open speculative connections that send nothing for a while.
    # Never let an idle socket block the single-threaded server: wait briefly for the first bytes.
    $waitMs = 0
    while ($client.Available -eq 0) {
        try {
            if ($client.Client.Poll(0, [System.Net.Sockets.SelectMode]::SelectRead) -and $client.Available -eq 0) { return }
        } catch { return }
        if ($waitMs -ge 150) { return }
        Start-Sleep -Milliseconds 5
        $waitMs += 5
    }
    $req = Read-Request $stream
    if ($null -eq $req) { return }
    $method = $req.Method
    $target = $req.Target
    $headers = $req.Headers
    $path = $target.Split('?')[0]

    if ($method -eq 'OPTIONS') {
        Send-Bytes $stream '204 No Content' 'text/plain; charset=utf-8' ([byte[]]@()) 'no-store'
        return
    }

    # Basic DNS-rebinding protection: only accept loopback Host headers.
    $hostHdr = [string]$headers['host']
    if ($hostHdr -and ($hostHdr -notmatch '^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$')) {
        Send-Json $stream ([ordered]@{ ok = $false; error = 'forbidden-host' }) '403 Forbidden'
        return
    }

    if ($path.StartsWith('/api/')) {
        switch ($path) {
            '/api/status' {
                Send-Json $stream (Get-StatusObject)
                return
            }
            '/api/analyze' {
                if ($method -ne 'POST') { Send-Json $stream ([ordered]@{ ok = $false; error = 'method' }) '405 Method Not Allowed'; return }
                if ($headers['x-chess-review'] -ne '1') { Send-Json $stream ([ordered]@{ ok = $false; error = 'forbidden' }) '403 Forbidden'; return }
                $origin = [string]$headers['origin']
                if ($origin -and $origin -ne "http://$hostHdr") { Send-Json $stream ([ordered]@{ ok = $false; error = 'forbidden-origin' }) '403 Forbidden'; return }
                try { $body = $req.Body | ConvertFrom-Json } catch { Send-Json $stream ([ordered]@{ ok = $false; error = 'bad-json' }) '400 Bad Request'; return }
                Handle-Analyze $stream $body
                return
            }
            '/api/review' {
                if ($method -ne 'POST') { Send-Json $stream ([ordered]@{ ok = $false; error = 'method' }) '405 Method Not Allowed'; return }
                if ($headers['x-chess-review'] -ne '1') { Send-Json $stream ([ordered]@{ ok = $false; error = 'forbidden' }) '403 Forbidden'; return }
                $origin = [string]$headers['origin']
                if ($origin -and $origin -ne "http://$hostHdr") { Send-Json $stream ([ordered]@{ ok = $false; error = 'forbidden-origin' }) '403 Forbidden'; return }
                try { $body = $req.Body | ConvertFrom-Json } catch { Send-Json $stream ([ordered]@{ ok = $false; error = 'bad-json' }) '400 Bad Request'; return }
                Handle-Review $client $stream $body
                return
            }
            '/api/shutdown' {
                if ($method -ne 'POST' -or $headers['x-chess-review'] -ne '1') { Send-Json $stream ([ordered]@{ ok = $false; error = 'forbidden' }) '403 Forbidden'; return }
                Send-Json $stream ([ordered]@{ ok = $true; message = 'shutting down' })
                $script:Shutdown = $true
                return
            }
            default {
                Send-Json $stream ([ordered]@{ ok = $false; error = 'not-found' }) '404 Not Found'
                return
            }
        }
    }

    if ($method -ne 'GET' -and $method -ne 'HEAD') {
        Send-Json $stream ([ordered]@{ ok = $false; error = 'method' }) '405 Method Not Allowed'
        return
    }

    if ($path -eq '/favicon.ico') {
        $fav = Join-Path $WebRoot 'favicon.ico'
        if (Test-Path -LiteralPath $fav) {
            Send-Bytes $stream '200 OK' 'image/x-icon' ([IO.File]::ReadAllBytes($fav)) 'public, max-age=86400'
        } else {
            Send-Bytes $stream '204 No Content' 'text/plain' ([byte[]]@())
        }
        return
    }

    # static files
    $decoded = $path
    try { $decoded = [Uri]::UnescapeDataString($path) } catch { }
    if ($decoded -eq '/' -or $decoded -eq '') { $decoded = '/index.html' }
    $rel = $decoded.TrimStart('/').Replace('/', '\')
    $full = [IO.Path]::GetFullPath((Join-Path $WebRoot $rel))
    $webPrefix = [IO.Path]::GetFullPath($WebRoot).TrimEnd('\') + '\'
    if (-not $full.StartsWith($webPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        Send-Json $stream ([ordered]@{ ok = $false; error = 'forbidden' }) '403 Forbidden'
        return
    }
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
        Send-Bytes $stream '404 Not Found' 'text/plain; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes('Not found'))
        return
    }
    $ext = [IO.Path]::GetExtension($full).ToLowerInvariant()
    $cache = 'no-cache'
    if ($ext -eq '.svg' -or $ext -eq '.png' -or $ext -eq '.ico') { $cache = 'public, max-age=86400' }
    if ($rel -match '^data\\openings\.json$') { $cache = 'public, max-age=86400' }
    $bytes = [IO.File]::ReadAllBytes($full)
    if ($method -eq 'HEAD') {
        $head = "HTTP/1.1 200 OK`r`nContent-Type: $(Get-Mime $full)`r`nContent-Length: $($bytes.Length)`r`nCache-Control: $cache`r`nConnection: close`r`n`r`n"
        $hb = [Text.Encoding]::ASCII.GetBytes($head)
        $stream.Write($hb, 0, $hb.Length); $stream.Flush()
        return
    }
    Send-Bytes $stream '200 OK' (Get-Mime $full) $bytes $cache
}

# ---------------------------------------------------------------- main

$started = $false
for ($try = 0; $try -lt 1; $try++) {
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
    try {
        $listener.Start()
        $started = $true
    } catch {
        Write-Log "Cannot bind port $Port : $($_.Exception.Message)"
        Write-Host "Port $Port is busy. Start again to pick another port."
        exit 2
    }
}

$script:Shutdown = $false
Write-Log "Server started on http://127.0.0.1:$Port (pid $PID)"
try {
    $rt = [ordered]@{ port = $Port; pid = $PID; startedAt = (Get-Date).ToString('o') }
    [IO.File]::WriteAllText($RuntimePath, (ConvertTo-Json -InputObject $rt -Compress), (New-Object System.Text.UTF8Encoding($false)))
} catch { }

# start engine eagerly (best effort)
try { Ensure-Engine } catch { Write-Log "Engine not available at startup: $($_.Exception.Message)" }

$lastActivity = Get-Date
while (-not $script:Shutdown) {
    try {
        if ($listener.Pending()) {
            $client = $listener.AcceptTcpClient()
            $lastActivity = Get-Date
            try {
                Handle-Client $client
            } catch {
                if (-not (Test-ClientGoneError $_.Exception)) {
                    Write-Log ("Client error: " + $_.Exception.Message)
                }
            } finally {
                try { $client.Close() } catch { }
            }
        } else {
            Start-Sleep -Milliseconds 12
            if (((Get-Date) - $lastActivity).TotalHours -ge 24) { Write-Log 'Idle timeout, shutting down'; break }
        }
    } catch {
        Write-Log "Loop error: $($_.Exception.Message)"
        Start-Sleep -Milliseconds 200
    }
}

try { $listener.Stop() } catch { }
Stop-Engine
try { Remove-Item -LiteralPath $RuntimePath -Force -ErrorAction SilentlyContinue } catch { }
Write-Log 'Server stopped'
