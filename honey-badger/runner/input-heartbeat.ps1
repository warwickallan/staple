# Input heartbeat: runs hidden in each signed-in user's session (a scheduled task at sign-in).
# Writes seconds since that user's last keyboard/mouse input so the SYSTEM game guard can tell an idle game from a played one.
# SYSTEM can't read another session's input time, hence this per-user helper. If it stops, the guard treats the game as active.
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class BeastIdle {
    [StructLayout(LayoutKind.Sequential)] struct LII { public uint cb; public uint t; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII p);
    public static uint Seconds() { var l = new LII(); l.cb = (uint)Marshal.SizeOf(l); GetLastInputInfo(ref l); return ((uint)Environment.TickCount - l.t) / 1000; }
}
'@
$f = "C:\AI\state\input-$env:USERNAME.txt"
while ($true) { try { [IO.File]::WriteAllText($f, "$([BeastIdle]::Seconds())") } catch {}; Start-Sleep 5 }
