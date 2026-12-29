# Puts the game guard on a PC that has none. Run once, as administrator, from a folder holding these files (or from the
# repo). Ollama isn't installed here: until C:\AI\ollama.enabled exists the guard never starts it.
$ErrorActionPreference = 'Stop'
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this as administrator.' }
$src = if (Test-Path (Join-Path $PSScriptRoot 'game-guard.ps1')) { $PSScriptRoot } else { Split-Path $PSScriptRoot }
# input-heartbeat2.ps1 hooks keyboard and mouse. With it the guard CLOSES a game left untouched for an hour once a model is
# asked for, never on time alone, and unsaved progress in that game is lost. The owner of this PC asked for that. It records
# only how long since the last input, never what was typed.
$files = @('game-guard.ps1', 'game-guard-lib.ps1', 'input-heartbeat.ps1', 'input-heartbeat2.ps1' | ForEach-Object { Join-Path $src $_ }) +
         @('guard-settings.json', 'games.json' | ForEach-Object { Join-Path $PSScriptRoot $_ })
$files | ForEach-Object { if (-not (Test-Path $_)) { throw "Missing: $_" } }

New-Item -ItemType Directory -Force C:\AI, C:\AI\state, C:\AI\logs | Out-Null
# The guard runs as SYSTEM, so only an administrator may change its folder. The heartbeats write to state and logs.
icacls C:\AI /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
if ($LASTEXITCODE) { throw 'Could not protect C:\AI.' }
icacls C:\AI\state /grant:r '*S-1-5-32-545:(OI)(CI)M' | Out-Null
icacls C:\AI\logs /grant:r '*S-1-5-32-545:(OI)(CI)M' | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
foreach ($f in $files) {
    $to = Join-Path 'C:\AI' (Split-Path $f -Leaf)
    if (Test-Path $to) { Copy-Item $to "$to.bak-$stamp" }
    Copy-Item $f $to -Force
}

$ps = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File'
$keep = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -Force -TaskName 'Game Guard' -Settings $keep -Trigger (New-ScheduledTaskTrigger -AtStartup) `
    -Action (New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "$ps C:\AI\game-guard.ps1") `
    -Principal (New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest) | Out-Null
$users = New-ScheduledTaskPrincipal -GroupId 'S-1-5-32-545' -RunLevel Limited
# One copy per signed-in user: with IgnoreNew only the first to sign in got a heartbeat.
$each = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -MultipleInstances Parallel -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
foreach ($h in @{ Task = 'Input Heartbeat'; Script = 'input-heartbeat.ps1' }, @{ Task = 'Input Heartbeat v2'; Script = 'input-heartbeat2.ps1' }) {
    Register-ScheduledTask -Force -TaskName $h.Task -Settings $each -Trigger (New-ScheduledTaskTrigger -AtLogOn) -Principal $users `
        -Action (New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe $ps C:\AI\$($h.Script)") | Out-Null
}
'Input Heartbeat', 'Input Heartbeat v2', 'Game Guard' | ForEach-Object { Stop-ScheduledTask -TaskName $_ -ErrorAction SilentlyContinue; Start-ScheduledTask -TaskName $_ }

# The proof: a fresh state file and a heartbeat for whoever is signed in.
Start-Sleep 75
Get-Content C:\AI\state\guard-state.json
Get-ChildItem C:\AI\state\input*.txt | ForEach-Object { "$($_.Name) written $([int]((Get-Date) - $_.LastWriteTime).TotalSeconds) s ago" }
if (Test-Path C:\AI\state\guard-alert.txt) { Get-Content C:\AI\state\guard-alert.txt }
Get-Content C:\AI\guard-log.txt -Tail 8
