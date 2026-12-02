# 汇总某个进程及其所有子孙进程(含 msedgewebview2.exe)的内存占用,输出 JSON。只读。
# 工作集(WorkingSet)按设计文档 11.1 汇总;共享页会在多个进程间重复计入,所以同时给出私有工作集作参考。
#
# 注意 PID 复用:Windows 会把已退出进程的 PID 分给新进程,而旧进程的子进程里仍记着那个"父 PID"。
# 只按 ParentProcessId 找子孙,会把毫不相干的进程(例如用户的 Chrome)算进来。
# 所以加一条约束:子进程的创建时间必须不早于父进程。
param([Parameter(Mandatory = $true)][int]$RootPid)

$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CreationDate
$created = @{}
foreach ($p in $all) { $created[[int]$p.ProcessId] = $p.CreationDate }

$ids = New-Object System.Collections.Generic.HashSet[int]
$null = $ids.Add($RootPid)
do {
    $before = $ids.Count
    foreach ($p in $all) {
        $parent = [int]$p.ParentProcessId
        if ($ids.Contains($parent) -and -not $ids.Contains([int]$p.ProcessId)) {
            if ($p.CreationDate -ge $created[$parent]) { $null = $ids.Add([int]$p.ProcessId) }
        }
    }
} while ($ids.Count -ne $before)

$rows = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $ids.Contains([int]$_.IDProcess) }
$list = @()
foreach ($r in $rows) {
    $list += [pscustomobject]@{
        name         = $r.Name
        pid          = [int]$r.IDProcess
        workingSetMB = [math]::Round($r.WorkingSet / 1MB, 1)
        privateMB    = [math]::Round($r.WorkingSetPrivate / 1MB, 1)
    }
}
[pscustomobject]@{
    count             = $list.Count
    totalWorkingSetMB = [math]::Round(($list | Measure-Object workingSetMB -Sum).Sum, 1)
    totalPrivateMB    = [math]::Round(($list | Measure-Object privateMB -Sum).Sum, 1)
    processes         = $list
} | ConvertTo-Json -Compress -Depth 4
