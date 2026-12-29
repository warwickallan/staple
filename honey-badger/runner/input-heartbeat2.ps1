# Input heartbeat v2: writes input2-<user>.txt beside v1 and logs both once a minute. The guard reads v2 when it is fresh.
# Why: v1 uses GetLastInputInfo, which counts injected input, so a pad on USB with a launcher running can read 0 s for hours
# with nobody there. v2 counts only:
#   - physical keyboard and mouse events (low-level hooks; events flagged INJECTED, e.g. from Steam Input, are ignored)
#   - a game pad button or trigger press, or a stick pushed past the dead zone (XInput pads 0-3)
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Threading;
public static class PhysIdle {
    static long last = DateTime.UtcNow.Ticks;
    public static string Why = "start";
    delegate IntPtr HookProc(int n, IntPtr w, IntPtr l);
    static HookProc kb = KbProc, ms = MsProc;
    [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc p, IntPtr h, uint t);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int n, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint a, uint b);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr h; public uint m; public IntPtr w; public IntPtr l; public uint t; public int x; public int y; }
    [StructLayout(LayoutKind.Sequential)] public struct XState { public uint Packet; public ushort Buttons; public byte LT; public byte RT; public short LX; public short LY; public short RX; public short RY; }
    [DllImport("xinput1_4.dll")] static extern uint XInputGetState(uint i, out XState s);
    static void Mark(string why) { Interlocked.Exchange(ref last, DateTime.UtcNow.Ticks); Why = why; }
    static IntPtr KbProc(int n, IntPtr w, IntPtr l) { if (n >= 0 && (Marshal.ReadInt32(l, 8) & 0x10) == 0) Mark("keyboard"); return CallNextHookEx(IntPtr.Zero, n, w, l); }
    static IntPtr MsProc(int n, IntPtr w, IntPtr l) { if (n >= 0 && (Marshal.ReadInt32(l, 12) & 3) == 0) Mark("mouse"); return CallNextHookEx(IntPtr.Zero, n, w, l); }
    public static bool Hooked;
    public static void Start() {
        var t = new Thread(() => {
            IntPtr mod = GetModuleHandle(null);
            Hooked = SetWindowsHookEx(13, kb, mod, 0) != IntPtr.Zero & SetWindowsHookEx(14, ms, mod, 0) != IntPtr.Zero;
            MSG m; while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { }
        });
        t.IsBackground = true; t.Start();
    }
    const int Dead = 8000; const byte TrigDead = 40;
    static bool Pushed(short v) { return v > Dead || v < -Dead; }
    public static void PollPads() {
        for (uint i = 0; i < 4; i++) {
            XState s; if (XInputGetState(i, out s) != 0) continue;
            if (s.Buttons != 0 || s.LT > TrigDead || s.RT > TrigDead || Pushed(s.LX) || Pushed(s.LY) || Pushed(s.RX) || Pushed(s.RY)) Mark("pad" + i);
        }
    }
    public static int Seconds() { return (int)((DateTime.UtcNow.Ticks - Interlocked.Read(ref last)) / TimeSpan.TicksPerSecond); }
}
'@
[PhysIdle]::Start()
$f   = "C:\AI\state\input2-$env:USERNAME.txt"
$old = "C:\AI\state\input-$env:USERNAME.txt"
$log = "C:\AI\logs\input2-shadow-$env:USERNAME.txt"
$n = 0
while ($true) {
    for ($k = 0; $k -lt 10; $k++) { try { [PhysIdle]::PollPads() } catch {}; Start-Sleep -Milliseconds 500 }
    try { [IO.File]::WriteAllText($f, "$([PhysIdle]::Seconds())") } catch {}
    if (($n++ % 12) -eq 0) {   # once a minute: v1 vs v2 side by side
        $v1 = try { (Get-Content $old -TotalCount 1 -EA Stop) } catch { '?' }
        try { [IO.File]::AppendAllText($log, "$(Get-Date -f s)  v1=$v1 s  v2=$([PhysIdle]::Seconds()) s  last=$([PhysIdle]::Why)  hooks=$([PhysIdle]::Hooked)`r`n") } catch {}
    }
}
