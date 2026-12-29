# The game guard: no local model uses the card while a game is being played, and guard-state.json says whether one is.
# Runs as SYSTEM at boot. Every path, address and game name is in the settings file: guard-settings.json beside this script,
# or -Settings <file>. See guard-settings.example.json.
# The ready model's rule isn't here: it is card.mjs, in the Ollama gate, which reads guard-state.json (GH-457).
param([string]$Settings)
if (-not $Settings) { $Settings = Join-Path $PSScriptRoot 'guard-settings.json' }
try { $set = Get-Content $Settings -Raw -EA Stop | ConvertFrom-Json } catch { Write-Error "The guard can't start: $Settings can't be read: $($_.Exception.Message)"; exit 1 }
$missing = @('games', 'enabled_flag', 'log', 'state_dir', 'library', 'ollama', 'ollama_port', 'ollama_task' | Where-Object { -not $set.$_ })
if ($missing) { Write-Error "The guard can't start: $Settings has no $($missing -join ', ')"; exit 1 }
$games   = @($set.games)
$flag    = $set.enabled_flag   # Ollama only runs when this file exists
$log     = $set.log
$grace   = 120   # seconds with no game before Ollama may restart
$lastGame = [datetime]::MinValue
# A game left open with nobody at the keyboard shares the card:
#   idle   - no input and no game GPU work for 20 min  -> small models only
#   asleep - no input for 60 min                       -> all models
# Any input, or any value the guard can't read, counts as "active".
$closeAfterSec = 3600   # untouched this long AND a model asked for: the game is closed
$idleSec    = 1200
$asleepSec  = 3600
$asleepFrom = 0; $asleepTo = 24   # hours, local time
$idleModels = @($set.idle_models)
$stateDir   = $set.state_dir       # also holds the input heartbeats, one per user
$mode = ''; $activeAt = Get-Date; $wasGame = $false; $gpuHot = 0

function Log($m) {
    # Shared-mode append: another reader keeps this file open, which made Add-Content fail silently.
    try {
        $fs = [IO.File]::Open($log, 'Append', 'Write', 'ReadWrite,Delete')
        $b = [Text.Encoding]::UTF8.GetBytes("$(Get-Date -f 'yyyy-MM-dd HH:mm:ss')  $m`r`n"); $fs.Write($b, 0, $b.Length); $fs.Close()
    } catch {}
}
if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) { Move-Item $log "$log.old" -Force -EA 0 }
# A second, processor-only Ollama whose process number is in cpu_ollama_pid_file is never counted or stopped.
function CpuOllamaPids { try { $r = [int](Get-Content $set.cpu_ollama_pid_file -EA Stop); @($r) + @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$r" -EA 0 | ForEach-Object { [int]$_.ProcessId }) } catch { @() } }
function OllamaUp { $x = CpuOllamaPids; [bool](Get-Process ollama -EA 0 | Where-Object { $x -notcontains $_.Id }) }
function Stop-Ollama {
    Stop-ScheduledTask -TaskName $set.ollama_task -EA 0
    $x = CpuOllamaPids
    Get-Process 'ollama', 'ollama app', 'llama-server', 'ollama_llama_server' -EA 0 | Where-Object { $x -notcontains $_.Id } | Stop-Process -Force -EA 0
}

# Graphics card power: 250 W only while a model is loaded and no game is running, otherwise 350 W. Set again every loop,
# because something else resets it at each sign-in. Another card sets its own gpu_watts_model and gpu_watts_idle in the
# settings; 0 in either leaves the card's own limit alone.
$wModel = if ($null -ne $set.gpu_watts_model) { [int]$set.gpu_watts_model } else { 250 }
$wIdle  = if ($null -ne $set.gpu_watts_idle)  { [int]$set.gpu_watts_idle }  else { 350 }
# Warwick, 29 Dec 2026: never close a game on time alone. Only when it has been untouched for an hour AND a model has been
# asked for. Models are unloaded while a game is active or idle, so one loaded after an hour means a real request.
function Test-CardWanted {
    try { @((Invoke-RestMethod "$($set.ollama)/api/ps" -TimeoutSec 3).models | Where-Object { $_ }).Count -gt 0 } catch { $false }
}

function Set-GpuLimit {
    param([bool]$gameUp)
    if (-not $wModel -or -not $wIdle) { return }
    $loaded = $false
    if (-not $gameUp -and (OllamaUp)) {
        try { $loaded = @((Invoke-RestMethod "$($set.ollama)/api/ps" -TimeoutSec 3).models).Count -gt 0 } catch {}
    }
    $want = if ($loaded) { $wModel } else { $wIdle }
    $now  = [int][double]((nvidia-smi --query-gpu=power.limit --format=csv,noheader,nounits) -as [string]).Trim()
    if ($now -ne $want) { nvidia-smi -pl $want | Out-Null; Log "GPU limit $now -> $want W ($(if ($loaded) {'model loaded'} elseif ($gameUp) {'game running'} else {'no model loaded'}))" }
}

Log 'guard started'
# Wider detection, from the monitor's own settings: its named games, plus any process in a user session whose path is under a
# game library, minus launchers and anti-cheat. Session > 0 leaves out services that live in a game library.
$cfgPath = $set.monitor_config; $cfg = $null; $cfgAt = [datetime]::MinValue
# Signed-in sessions and ended processes: after a sign-out, anti-cheat can hold dead game entries in the old
# session. A game counts only if somebody is signed in to its session and it hasn't really ended (rule: Select-LiveGames).
Add-Type -TypeDefinition @"
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class GuardWin {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Info { public int Id; public string Station; public int State; }
  [DllImport("wtsapi32.dll", SetLastError=true)] static extern bool WTSEnumerateSessionsW(IntPtr h, int r, int v, out IntPtr p, out int n);
  [DllImport("wtsapi32.dll", SetLastError=true)] static extern bool WTSQuerySessionInformationW(IntPtr h, int s, int c, out IntPtr p, out int n);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint a, bool i, int id);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint c);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static int[] SignedIn() {
    IntPtr p; int n; if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out p, out n)) throw new System.ComponentModel.Win32Exception();
    var l = new List<int>(); int z = Marshal.SizeOf(typeof(Info));
    for (int i = 0; i < n; i++) {
      var x = (Info)Marshal.PtrToStructure(new IntPtr(p.ToInt64() + i * z), typeof(Info));
      IntPtr u; int k; if (!WTSQuerySessionInformationW(IntPtr.Zero, x.Id, 5, out u, out k)) { l.Add(x.Id); continue; }  // unknown: count it
      if (!string.IsNullOrEmpty(Marshal.PtrToStringUni(u))) l.Add(x.Id);
      WTSFreeMemory(u);
    }
    WTSFreeMemory(p); return l.ToArray();
  }
  public static bool Ended(int id) {   // can't be opened or read: still running
    IntPtr h = OpenProcess(0x1000, false, id); if (h == IntPtr.Zero) return false;
    uint c; bool ok = GetExitCodeProcess(h, out c); CloseHandle(h); return ok && c != 259;
  }
}
"@
function Get-SignedInSessions { try { , @([GuardWin]::SignedIn()) } catch { $null } }   # $null = unknown: count every session
function Get-Game {
    if (((Get-Date) - $script:cfgAt).TotalSeconds -gt 60) {
        try { $script:cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json } catch {}
        $script:cfgAt = Get-Date
    }
    $names = @($games) + @($script:cfg.games) | Where-Object { $_ } | Select-Object -Unique
    $in = Get-SignedInSessions; $ended = { param($id) [GuardWin]::Ended($id) }
    $hit = @(Select-LiveGames (Get-Process $names -EA 0) $in $ended)
    if (-not $hit -and $script:cfg.gamePathPattern) {
        $hit = @(Select-LiveGames (Get-Process -EA 0 | Where-Object { $_.SessionId -gt 0 -and $_.Path -and $_.Path -match $script:cfg.gamePathPattern -and @($script:cfg.notGames) -notcontains $_.Name }) $in $ended)
    }
    $hit   # every matching game process (a game and its anti-cheat wrapper are separate processes)
}

# Seconds since the game owner's last keyboard or mouse input; -1 when unknown (treated as active). Rules: the library file.
. $set.library
function Get-IdleSeconds($procs) {
    try { $owner = ((Get-Process -Id $procs[0].Id -IncludeUserName -EA Stop).UserName -split '\\')[-1] } catch { return -1 }
    Get-OwnerIdleSeconds -Owner $owner -Dir $stateDir
}
# The game's own 3D-engine use (per-process GPU counters), so Ollama's work never masks the game's; 100 when unreadable.
function Get-Game3D($procs) {
    try {
        $ids = @($procs.Id)
        $s = (Get-Counter '\GPU Engine(*engtype_3D)\Utilization Percentage' -EA Stop).CounterSamples |
            Where-Object { $_.InstanceName -match '^pid_(\d+)_' -and $ids -contains [int]$Matches[1] }
        [double](($s | Measure-Object CookedValue -Sum).Sum)
    } catch { 100 }
}
# While a game is active, Ollama stays up for the small search model only, and only at a small working space. Anything else is
# unloaded each loop, unless the allow_models_flag file is there.
$gameModels = @($set.game_models); $gameEmbedMaxVram = 2.5GB
function Test-ModelsAllowed { [bool]$set.allow_models_flag -and (Test-Path $set.allow_models_flag) }
function Limit-GameModels {
    if (Test-ModelsAllowed) { return }
    try { $ps = @((Invoke-RestMethod "$($set.ollama)/api/ps" -TimeoutSec 3).models) } catch { return }
    foreach ($m in $ps) {
        if ($m -and ($gameModels -notcontains $m.name -or [int64]$m.size_vram -gt $gameEmbedMaxVram)) {
            try { Invoke-RestMethod "$($set.ollama)/api/generate" -Method Post -TimeoutSec 15 -Body (@{ model = $m.name; keep_alive = 0 } | ConvertTo-Json) | Out-Null } catch {}
            Log "game running: unloaded '$($m.name)' ($([int]([int64]$m.size_vram/1MB)) MB VRAM; embedder only during games)"
        }
    }
}
# In "idle" mode unload anything that isn't a small model (a big one would squeeze the game's VRAM).
function Limit-IdleModels {
    if (Test-ModelsAllowed) { return }
    try { $ps = @((Invoke-RestMethod "$($set.ollama)/api/ps" -TimeoutSec 3).models) } catch { return }
    foreach ($m in $ps) {
        if ($m -and $idleModels -notcontains $m.name) {
            try { Invoke-RestMethod "$($set.ollama)/api/generate" -Method Post -TimeoutSec 15 -Body (@{ model = $m.name; keep_alive = 0 } | ConvertTo-Json) | Out-Null } catch {}
            Log "idle game: unloaded '$($m.name)' (only small models while the game might be picked up)"
        }
    }
}
# While a game is active, other machines can't reach Ollama (a firewall block). Callers on this computer still can.
$fwRule = 'Beast Ollama: block remote during game'
$remoteBlocked = [bool](Get-NetFirewallRule -DisplayName $fwRule -EA 0)
function Set-RemoteOllama([bool]$block) {
    if ($block -and (Test-ModelsAllowed)) { $block = $false }
    if ($block -eq $script:remoteBlocked) { return }
    try {
        if ($block) {
            New-NetFirewallRule -DisplayName $fwRule -Direction Inbound -Protocol TCP -LocalPort $set.ollama_port -Action Block -Profile Any -EA Stop | Out-Null
            Log 'game running: remote access to Ollama BLOCKED (local embedder unaffected)'
        } else {
            Get-NetFirewallRule -DisplayName $fwRule -EA 0 | Remove-NetFirewallRule -EA Stop
            Log 'remote access to Ollama restored'
        }
        $script:remoteBlocked = $block
    } catch { Log "WARNING remote-block change failed: $($_.Exception.Message)" }
}

# Self-check, every 60 s. Logs a WARNING when the problem list changes (and hourly while it lasts), and keeps guard-alert.txt.
#  1. Every signed-in user must have a fresh input heartbeat, or idle and asleep modes silently can't work.
#  2. The Honey Badger runner must answer /health, where the settings name a runner_port. Alerts after 2 misses in a row.
$alertFile = Join-Path $stateDir 'guard-alert.txt'; $hbAt = [datetime]::MinValue; $hbLast = ''; $hbLoggedAt = [datetime]::MinValue
$runnerMiss = 0; $runnerDownSince = $null; $heldSince = $null; $heldProc = ''; $heldIdle = -1
function Test-Runner {
    try {
        $addr = (Get-NetTCPConnection -LocalPort $set.runner_port -State Listen -EA Stop | Select-Object -First 1).LocalAddress
        if ($addr -in '0.0.0.0', '::') { $addr = '127.0.0.1' } elseif ($addr -match ':') { $addr = "[$addr]" }
        (Invoke-RestMethod "http://${addr}:$($set.runner_port)/health" -TimeoutSec 5).ok -eq $true
    } catch { $false }
}
function Test-Heartbeats {
    if (((Get-Date) - $script:hbAt).TotalSeconds -lt 60) { return }
    $script:hbAt = Get-Date
    $users = @(Get-Process explorer -IncludeUserName -EA 0 | Where-Object { $_.SessionId -gt 0 -and $_.UserName } |
        ForEach-Object { ($_.UserName -split '\\')[-1] } | Select-Object -Unique)
    $bad = @(foreach ($u in $users) {
        $f = Join-Path $stateDir "input-$u.txt"
        if (-not (Test-Path $f)) { "input heartbeat missing for $u (no file) - idle/asleep modes can't work; check the input heartbeat task" }
        elseif (((Get-Date) - (Get-Item $f).LastWriteTime).TotalSeconds -gt 60) { "input heartbeat stale for $u - idle/asleep modes can't work; check the input heartbeat task" }
    })
    if (-not $set.runner_port -or (Test-Runner)) { $script:runnerMiss = 0; $script:runnerDownSince = $null }
    else { $script:runnerMiss++; if (-not $script:runnerDownSince) { $script:runnerDownSince = Get-Date } }
    if ($script:runnerMiss -ge 2) { $bad += "Honey Badger runner not answering /health since $($script:runnerDownSince.ToString('HH:mm'))" }
    # 3. Ollama held off by a game for 4 h or more with no keyboard or mouse input in that time.
    if ($script:heldSince -and ((Get-Date) - $script:heldSince).TotalHours -ge 4 -and $script:heldIdle -ge 4 * 3600) {
        $bad += "Ollama held off since $($script:heldSince.ToString('ddd HH:mm')) by '$($script:heldProc)' with no keyboard/mouse input for 4 h+ - game left open? idle/asleep modes should have released it"
    }
    $msg = ($bad | Sort-Object) -join '; '
    if ($msg) {
        if ($msg -ne $script:hbLast -or ((Get-Date) - $script:hbLoggedAt).TotalMinutes -ge 60) {
            Log "WARNING self-check: $msg"
            $script:hbLoggedAt = Get-Date
        }
        try { [IO.File]::WriteAllText($alertFile, "$(Get-Date -f s)  $msg") } catch {}
    } else {
        if ($script:hbLast) { Log "self-check OK again (heartbeats: $($users -join ', ')$(if ($set.runner_port) { '; runner healthy' }))" }
        if (Test-Path $alertFile) { [IO.File]::Delete($alertFile) }
    }
    $script:hbLast = $msg
}


# The one source of truth for "is a game on": the gate, the ready model's rule and the runner read this file. gaming = a game is
# there, in any mode but 'asleep'; remote_block = the firewall rule's actual state; game_started = when its first process began.
function Publish-State($g, $mode) {
    try {
        $began = $null; if ($g) { try { $began = ($g | ForEach-Object { $_.StartTime } | Sort-Object | Select-Object -First 1).ToUniversalTime().ToString('o') } catch {} }
        $st = [ordered]@{ at = (Get-Date -Format s); game = $(if ($g) { $g[0].Name } else { $null }); mode = $mode;
                          gaming = ([bool]$g -and $mode -ne 'asleep'); remote_block = $script:remoteBlocked; game_started = $began }
        $sf = Join-Path $stateDir 'guard-state.json'; $json = $st | ConvertTo-Json -Compress; try { [IO.File]::WriteAllText("$sf.tmp", $json); [IO.File]::Replace("$sf.tmp", $sf, [NullString]::Value) } catch { [IO.File]::WriteAllText($sf, $json) }   # swap in one step: a reader never sees half a file
    } catch {}
}

while ($true) {
    $g = @(Get-Game)
    # Say so first: the firewall change, the unloads and the self-check below can take many seconds, and the ready model has to go.
    if ($g -and -not $wasGame) { Publish-State $g '' }
    Test-Heartbeats
    if ($g) {
        $lastGame = Get-Date
        $name = $g[0].Name
        $idle = Get-IdleSeconds $g
        # First sight of a game (or a guard restart): count quiet time from the real last input, so restarting the guard
        # doesn't knock an abandoned game back to "active" for another 20-60 min. Unknown input -> start from now.
        if (-not $wasGame) { $activeAt = if ($idle -ge 0) { (Get-Date).AddSeconds(-$idle) } else { Get-Date } }
        $gpu  = Get-Game3D $g
        # Game GPU only counts as play when sustained (>= 30 % for 3 checks in a row, ~20 s). A minimised game blips to
        # 7-14 % and the odd unreadable counter reads 100; single blips kept cancelling idle/asleep.
        if ($gpu -ge 30) { $gpuHot++ } else { $gpuHot = 0 }
        $d = Get-GuardWant -Idle $idle -ActiveAt $activeAt -GpuHot $gpuHot -FlagOn (Test-Path $flag) -IdleSec $idleSec -AsleepSec $asleepSec -AsleepFrom $asleepFrom -AsleepTo $asleepTo
        $activeAt = $d.ActiveAt; $quietFor = $d.QuietFor; $want = $d.Want
        Publish-State $g $want
        # Close an abandoned game.
        # Physical input only (input2): injected pad/Steam input can't keep it open, and no reading (-1) never closes anything.
        $idle2 = -1; try { $own = ((Get-Process -Id $g[0].Id -IncludeUserName -EA Stop).UserName -split '\\')[-1]; $idle2 = Get-OwnerIdleSeconds -Owner $own -Dir $stateDir -PhysicalOnly } catch {}
        if ($idle2 -ge $closeAfterSec -and (Test-CardWanted)) {
            $g | Stop-Process -Force -EA 0
            Log "game '$name' CLOSED: a model was asked for, and no real keyboard/mouse/pad input from $own for $([int]($idle2/60)) min"
        }
        if ($want) {
            if ($want -ne $mode) { Log "game '$name' left open, no input for $([int]($idle/60)) min, game GPU $([int]$gpu) %: '$want' mode ($(if ($want -eq 'asleep') {'all models'} else {'small models only'}))" }
            if (-not (OllamaUp)) { Start-ScheduledTask -TaskName $set.ollama_task }
            if ($want -eq 'idle') { Limit-IdleModels }
            Set-RemoteOllama ($want -ne 'asleep')   # idle also unloads big models, so a remote load would loop there too
        } else {
            if ($mode) { Log "game '$name' active again (input $idle s ago, game GPU $([int]$gpu) %): leaving '$mode' mode" }
            # Only where there is a model to keep up during games, and only while Ollama is switched on at all.
            if (-not (OllamaUp) -and $gameModels -and (Test-Path $flag)) { Start-ScheduledTask -TaskName $set.ollama_task; Log "game '$name' running: Ollama started (embedder only)" }
            Set-RemoteOllama $true
            Limit-GameModels
        }
        $mode = $want
        # Track how long a game has kept Ollama off (for self-check 3).
        if ($want -or -not (Test-Path $flag)) { $heldSince = $null } elseif (-not $heldSince) { $heldSince = Get-Date; $heldProc = $name }
        $heldIdle = $idle
    } else {
        $mode = ''; $heldSince = $null
        Set-RemoteOllama $false
        if ((Test-Path $flag) -and -not (OllamaUp) -and ((Get-Date) - $lastGame).TotalSeconds -ge $grace) {
            Start-ScheduledTask -TaskName $set.ollama_task
            Log 'no game: Ollama started'
        } elseif (-not (Test-Path $flag) -and (OllamaUp)) {
            Stop-Ollama; Log 'ollama.enabled missing: Ollama stopped'
        }
    }
    $wasGame = [bool]$g
    # In idle/asleep mode a model may be loaded beside the game: cap at 250 W as for any loaded model.
    Set-GpuLimit -gameUp ([bool]$g -and -not $mode)
    Publish-State $g $mode
    Start-Sleep 5
}
