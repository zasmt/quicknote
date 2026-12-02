# 移动 / 缩放指定进程的主窗口(标题"速记")。只作用于传入的进程 ID,供窗口位置记忆的端到端测试用。
# 用法: powershell -File move-window.ps1 -ProcessId 1234 -X 120 -Y 90 -Width 900 -Height 640
param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [Parameter(Mandatory = $true)][int]$X,
    [Parameter(Mandatory = $true)][int]$Y,
    [Parameter(Mandatory = $true)][int]$Width,
    [Parameter(Mandatory = $true)][int]$Height
)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class QnMove {
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hgt, bool repaint);

    public static bool Move(uint pid, int x, int y, int w, int h) {
        bool moved = false;
        EnumWindows(delegate (IntPtr hwnd, IntPtr l) {
            uint p; GetWindowThreadProcessId(hwnd, out p);
            if (p != pid) return true;
            var sb = new StringBuilder(256); GetWindowText(hwnd, sb, 256);
            if (sb.ToString() != "速记") return true;   // "速记"
            moved = MoveWindow(hwnd, x, y, w, h, true);
            return false;
        }, IntPtr.Zero);
        return moved;
    }
}
"@

if (-not [QnMove]::Move([uint32]$ProcessId, $X, $Y, $Width, $Height)) { Write-Error "没找到进程 $ProcessId 的主窗口"; exit 1 }
