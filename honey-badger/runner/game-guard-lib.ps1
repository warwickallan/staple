# Game guard: pure decision helpers, dot-sourced by game-guard.ps1. No side effects.
# Only the game owner's own input counts: another signed-in account's input must not keep an abandoned game "active".
# Input comes from input2-<owner>.txt (physical keys, mouse and pad only, input-heartbeat2.ps1) when fresh, else from
# input-<owner>.txt: a pad on USB with a launcher running injects input that the plain reading counts. Game GPU use
# doesn't count as play, since a game left open can sit at half the card.

# Seconds since the game owner's last keyboard/mouse input; -1 when unknown.
function Get-OwnerIdleSeconds {
    param([string]$Owner, [string]$Dir, [datetime]$Now = (Get-Date), [int]$FreshSec = 30, [switch]$PhysicalOnly)
    if (-not $Owner) { return -1 }
    $names = if ($PhysicalOnly) { @("input2-$Owner.txt") } else { @("input2-$Owner.txt", "input-$Owner.txt") }
    foreach ($name in $names) {   # physical-input reading first; -PhysicalOnly never falls back to v1 (fooled by injected input)
        $f = Join-Path $Dir $name
        if (-not (Test-Path $f)) { continue }
        if (($Now - (Get-Item $f).LastWriteTime).TotalSeconds -gt $FreshSec) { continue }
        try { return [int](Get-Content $f -TotalCount 1 -EA Stop) } catch {}
    }
    -1
}

# The guard's mode for a running game: '' (active play), 'idle' (small models only) or 'asleep' (all models).
# Active play = owner input in the last minute, or input the guard can't read (-1). GpuHot is accepted but no longer used.
function Get-GuardWant {
    param([int]$Idle, [datetime]$ActiveAt, [int]$GpuHot, [bool]$FlagOn, [datetime]$Now = (Get-Date),
          [int]$IdleSec = 1200, [int]$AsleepSec = 3600, [int]$AsleepFrom = 0, [int]$AsleepTo = 24,
          [int]$ActiveInputSec = 60, [int]$GpuHotChecks = 3)
    if ($Idle -lt $ActiveInputSec) { $ActiveAt = $Now }   # -1 (unknown input) still counts as active
    $quiet = ($Now - $ActiveAt).TotalSeconds; $h = $Now.Hour
    $want = if (-not $FlagOn) { '' }
            elseif ($Idle -ge $AsleepSec -and $quiet -ge $AsleepSec -and $h -ge $AsleepFrom -and $h -lt $AsleepTo) { 'asleep' }
            elseif ($Idle -ge $IdleSec -and $quiet -ge $IdleSec) { 'idle' }
            else { '' }
    [pscustomobject]@{ Want = $want; ActiveAt = $ActiveAt; QuietFor = $quiet }
}

# What guard-state.json reports to the HB runner gate (unchanged rule): a game is up and the mode isn't 'asleep'.
function Get-GuardGaming { param([bool]$GameUp, [string]$Mode) $GameUp -and $Mode -ne 'asleep' }

# A game counts only if somebody is signed in to its session and it hasn't ended (23 Dec 2026). $SignedIn $null = unknown,
# so every session counts; an empty list = nobody is signed in, so nothing counts.
function Select-LiveGames { param($Procs, $SignedIn, [scriptblock]$Ended)
  @($Procs | Where-Object { $_ -and ($null -eq $SignedIn -or @($SignedIn) -contains $_.SessionId) -and -not (& $Ended $_.Id) })
}
