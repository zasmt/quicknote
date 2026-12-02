# 在被测应用的主窗口里做一次**真实的鼠标点击**(系统级输入,不是 CDP 模拟),用来复现"点不进编辑区"这类问题。
#
# 安全:点击前先用 WindowFromPoint 确认那个屏幕坐标上最顶层的窗口属于 -ProcessId 指定的进程,
# 不是就直接放弃、不点。所以它不可能点到用户的其他程序。
# 坐标 -X / -Y 是相对主窗口左上角(外框)的像素。会移动一下鼠标指针。
#
# 用法: powershell -File click-window.ps1 -ProcessId 1234 -X 300 -Y 400
param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [Parameter(Mandatory = $true)][int]$X,
    [Parameter(Mandatory = $true)][int]$Y
)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class QnClick {
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }

    public static string Click(uint pid, int relX, int relY) {
        IntPtr main = IntPtr.Zero;
        RECT rect = new RECT();
        EnumWindows(delegate (IntPtr h, IntPtr l) {
            uint p; GetWindowThreadProcessId(h, out p);
            if (p != pid) return true;
            var sb = new StringBuilder(64); GetWindowText(h, sb, 64);
            if (sb.ToString() != "速记") return true;   // "速记"
            main = h; GetWindowRect(h, out rect); return false;
        }, IntPtr.Zero);
        if (main == IntPtr.Zero) return "ABORT: 没找到主窗口";

        int sx = rect.L + relX, sy = rect.T + relY;
        POINT pt; pt.X = sx; pt.Y = sy;
        IntPtr hit = WindowFromPoint(pt);
        IntPtr root = hit == IntPtr.Zero ? IntPtr.Zero : GetAncestor(hit, 2);   // GA_ROOT
        uint hitPid = 0;
        if (root != IntPtr.Zero) GetWindowThreadProcessId(root, out hitPid);
        if (hitPid != pid) return "ABORT: 点 (" + sx + "," + sy + ") 上最顶层的不是本应用的窗口(被别的窗口挡住了),没有点击";

        SetCursorPos(sx, sy);
        System.Threading.Thread.Sleep(60);
        mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);   // LEFTDOWN
        System.Threading.Thread.Sleep(40);
        mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);   // LEFTUP
        return "OK: 已点击屏幕 (" + sx + "," + sy + ")";
    }
}
"@

[QnClick]::Click([uint32]$ProcessId, $X, $Y)
