# Beast-HoneyBadger-Runner supervisor (2026-10-06). Task Scheduler's "restart on failure" only covers a task
# that fails to START, not a runner that dies later, so restarts live here:
#  - every start/exit is logged with a timestamp + exit code to C:\HB\runner.log
#  - after an exit: wait 60 s and restart; give up after 3 consecutive quick failures (run < 5 min)
#  - a deliberate stop is honoured: if C:\HB\STOP exists (POST /kill or manual), no restart
$log = 'C:\HB\runner.log'
# The task's own settings come first: HB_BIND_IP (the address to listen on) and HB_SENTINELS (live files to watch).
$py  = if ($env:HB_PYTHON) { $env:HB_PYTHON } else { 'python' }
$app = Join-Path $PSScriptRoot 'hb_runner.py'
function Log($m) { Add-Content -Path $log -Value ("{0} supervisor: {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) }
$quickFails = 0
while ($true) {
    Log 'starting hb_runner.py'
    $t0 = Get-Date
    $p = Start-Process -FilePath $py -ArgumentList ('"{0}"' -f $app) -NoNewWindow -PassThru `
         -RedirectStandardOutput 'C:\HB\runner-stdout.log' -RedirectStandardError 'C:\HB\runner-stderr.log'
    $null = $p.Handle          # cache the handle now, or ExitCode comes back empty after exit (PowerShell quirk)
    $p.WaitForExit()
    $ran = [int]((Get-Date) - $t0).TotalSeconds
    Log "hb_runner.py exited with code $($p.ExitCode) after $ran s"
    if (Test-Path 'C:\HB\STOP') { Log 'STOP file present: not restarting'; exit $p.ExitCode }
    if ($ran -lt 300) { $quickFails++ } else { $quickFails = 0 }
    if ($quickFails -ge 3) { Log '3 consecutive quick failures: giving up (task left stopped)'; exit 1 }
    Log "restarting in 60 s (quick failures: $quickFails/3)"
    Start-Sleep 60
}
