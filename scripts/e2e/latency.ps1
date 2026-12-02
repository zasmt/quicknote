# 度量"启动 → 窗口出现"的耗时(毫秒)。计时器在同一个进程里紧凑轮询,不掺入跨进程调用的开销。
#
#   -Mode cold    启动一个新进程,计时到它自己的"速记"窗口可见。进程保持运行,pid 一并输出,由调用方结束。
#   -Mode second  已有实例在运行(-FirstPid):再启动一个,计时到**已有实例**的窗口可见(二次双击场景)。
#
# 输出一行 JSON: {"ms":123.4,"pid":4567,"secondExited":true}
param(
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][ValidateSet("cold", "second")][string]$Mode,
    [Parameter(Mandatory = $true)][string]$DataDir,
    [int]$FirstPid = 0,
    [int]$TimeoutMs = 15000
)

Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class QnLat {
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);

    static bool VisibleMainWindow(uint pid) {
        bool found = false;
        EnumWindows(delegate (IntPtr h, IntPtr l) {
            uint p; GetWindowThreadProcessId(h, out p);
            if (p != pid || !IsWindowVisible(h)) return true;
            var sb = new StringBuilder(64); GetWindowText(h, sb, 64);
            if (sb.ToString() == "速记") { found = true; return false; }   // "速记"
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static string Run(string exe, string mode, string dataDir, uint firstPid, int timeoutMs) {
        // 必须 UseShellExecute=true:否则子进程会继承本进程的标准输出管道,
        // 应用一直运行,管道一直不关,调用方(Node 的 execFileSync)就会永远等不到 EOF。
        // 这种模式不能给子进程单独设环境变量,所以在本进程里设,由子进程继承。
        Environment.SetEnvironmentVariable("QUICKNOTE_DATA_DIR", dataDir);
        var psi = new ProcessStartInfo(exe);
        psi.UseShellExecute = true;
        var sw = Stopwatch.StartNew();
        var proc = Process.Start(psi);
        uint watch = mode == "cold" ? (uint)proc.Id : firstPid;
        double ms = -1;
        while (sw.ElapsedMilliseconds < timeoutMs) {
            if (VisibleMainWindow(watch)) { ms = sw.Elapsed.TotalMilliseconds; break; }
            System.Threading.Thread.Sleep(2);
        }
        bool exited = mode == "second" ? proc.WaitForExit(5000) : false;
        return String.Format("{{\"ms\":{0:F1},\"pid\":{1},\"secondExited\":{2}}}", ms, proc.Id, exited ? "true" : "false");
    }
}
"@

[QnLat]::Run($Exe, $Mode, $DataDir, [uint32]$FirstPid, $TimeoutMs)
