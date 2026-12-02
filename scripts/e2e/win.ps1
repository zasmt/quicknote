# 查询某个进程的顶层窗口状态(是否可见、是否最小化、是否前台、位置),以 JSON 输出。
# 只读,不改变任何窗口。用法: powershell -File win.ps1 -ProcessId 1234
param([Parameter(Mandatory = $true)][int]$ProcessId)

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class QnWin {
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }

    public static List<string> Query(uint pid) {
        var rows = new List<string>();
        IntPtr fg = GetForegroundWindow();
        EnumWindows(delegate (IntPtr h, IntPtr l) {
            uint p; GetWindowThreadProcessId(h, out p);
            if (p != pid) return true;
            var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
            if (sb.Length == 0) return true;
            RECT r; GetWindowRect(h, out r);
            string title = sb.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"");
            rows.Add(String.Format(
                "{{\"title\":\"{0}\",\"visible\":{1},\"iconic\":{2},\"foreground\":{3},\"left\":{4},\"top\":{5},\"width\":{6},\"height\":{7}}}",
                title, IsWindowVisible(h) ? "true" : "false", IsIconic(h) ? "true" : "false", h == fg ? "true" : "false",
                r.L, r.T, r.R - r.L, r.B - r.T));
            return true;
        }, IntPtr.Zero);
        return rows;
    }
}
"@

"[" + ([string]::Join(",", [QnWin]::Query([uint32]$ProcessId))) + "]"
