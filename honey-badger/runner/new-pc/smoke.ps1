# Smoke test for the guard with the new PC's settings, safe on any Windows PC: a throwaway folder, a "game" that is a ping
# this script starts, no Ollama call, no firewall change and no power limit. Exits 1 on the first thing that's wrong.
$run = Split-Path $PSScriptRoot
$t = Join-Path $env:TEMP "guard-smoke-$PID"
New-Item -ItemType Directory -Force "$t\state" | Out-Null
New-Item -ItemType File -Force "$t\flag" | Out-Null
$bad = @()

foreach ($f in Get-ChildItem $run -Recurse -Filter *.ps1) {
    $errs = $null; [void][Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$null, [ref]$errs)
    if ($errs) { $bad += "parse $($f.Name): $($errs[0].Message)" }
}

# A game is never closed on time alone: the close must also ask whether a model is wanted.
if ((Get-Content "$run\game-guard.ps1" -Raw) -notmatch '-ge \$closeAfterSec -and \(Test-CardWanted\)') { $bad += 'the guard would close a game on time alone' }

$pat = (Get-Content "$PSScriptRoot\games.json" -Raw | ConvertFrom-Json).gamePathPattern
$yes = 'D:\SteamLibrary\steamapps\common\Siege\Siege.exe', 'C:\Program Files\Epic Games\Fortnite\f.exe', 'C:\XboxGames\Forza\f.exe', 'C:\Riot Games\VALORANT\v.exe'
$no = 'D:\SteamLibrary\steamapps\common\wallpaper_engine\wallpaper64.exe', 'D:\SteamLibrary\steamapps\common\CrosshairX\x.exe',
      'C:\Program Files (x86)\Epic Games\Launcher\Portal\l.exe', 'C:\Riot Games\Riot Client\r.exe', 'C:\Program Files\Rockstar Games\Launcher\l.exe',
      'C:\Program Files (x86)\Steam\steam.exe', 'C:\Windows\explorer.exe'
$yes | Where-Object { $_ -notmatch $pat } | ForEach-Object { $bad += "not seen as a game: $_" }
$no  | Where-Object { $_ -match $pat }    | ForEach-Object { $bad += "wrongly seen as a game: $_" }

$s = Get-Content "$PSScriptRoot\guard-settings.json" -Raw | ConvertFrom-Json
$s.games = @('PING'); $s.enabled_flag = "$t\flag"; $s.allow_models_flag = "$t\flag"; $s.log = "$t\guard-log.txt"; $s.state_dir = "$t\state"
$s.library = "$run\game-guard-lib.ps1"; $s.monitor_config = "$PSScriptRoot\games.json"; $s.ollama = 'http://127.0.0.1:1'; $s.ollama_task = "guard-smoke-no-such-task"
$s | ConvertTo-Json | Set-Content "$t\settings.json"
function State { try { Get-Content "$t\state\guard-state.json" -Raw -EA Stop | ConvertFrom-Json } catch { $null } }

$guard = $null; $game = $null
try {
    $guard = Start-Process powershell.exe -PassThru -WindowStyle Hidden -RedirectStandardError "$t\err.txt" -RedirectStandardOutput "$t\out.txt" `
        -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$run\game-guard.ps1`" -Settings `"$t\settings.json`""
    Start-Sleep 15; $a = State
    if (-not $a -or $a.game) { $bad += "with no game, state was: $($a | ConvertTo-Json -Compress)" }
    $game = Start-Process ping.exe -PassThru -WindowStyle Hidden -ArgumentList '-n 90 127.0.0.1'
    Start-Sleep 18; $b = State
    if (-not $b -or $b.game -ne 'PING' -or -not $b.gaming) { $bad += "with the game on, state was: $($b | ConvertTo-Json -Compress)" }
    Stop-Process -Id $game.Id -Force; Start-Sleep 15; $c = State
    if (-not $c -or $c.game) { $bad += "after the game, state was: $($c | ConvertTo-Json -Compress)" }
    if ($guard.HasExited) { $bad += "the guard stopped: $(Get-Content "$t\err.txt" -Raw)" }
} finally {
    if ($game -and -not $game.HasExited) { Stop-Process -Id $game.Id -Force -EA 0 }
    if ($guard -and -not $guard.HasExited) { Stop-Process -Id $guard.Id -Force -EA 0 }
}
'--- guard log'; Get-Content "$t\guard-log.txt" -EA 0
if ((Get-Content "$t\guard-log.txt" -Raw -EA 0) -match 'Ollama started \(embedder only\)|runner') { $bad += 'the log shows an embedder start or a runner check' }
Remove-Item $t -Recurse -Force -EA 0
if ($bad) { '--- FAILED'; $bad; exit 1 }
'--- PASS: parses, game paths, no game / game / after, on a settings file with no runner_port'
