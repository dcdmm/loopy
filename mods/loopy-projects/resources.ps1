# Native Windows only. No connections are opened. PID roots come from Herdr.
param([int[]]$Roots)
$ErrorActionPreference = 'Stop'
$children = @{}
Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object {
    $parent = [int]$_.ParentProcessId
    $children[$parent] += @([int]$_.ProcessId)
}
$seen = @{}
$todo = [Collections.Generic.Stack[int]]::new()
foreach ($root in $Roots) { $todo.Push($root) }
while ($todo.Count) {
    $id = $todo.Pop()
    if ($id -le 1 -or $id -eq $PID -or $seen[$id]) { continue }
    $seen[$id] = $true
    foreach ($child in $children[$id]) { if ($child) { $todo.Push($child) } }
}
if (!$seen.Count) { return }
$set = @(Get-Process -Id @($seen.Keys) -ErrorAction SilentlyContinue)
if (!$set.Count) { return }
$seconds = @{}
foreach ($p in $set) { $seconds[$p.Id] = $p.CPU }
$timer = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Milliseconds 180
$cpu = 0.0
$memory = 0L
foreach ($p in $set) {
    try {
        $p.Refresh()
        if (!$p.HasExited) {
            $cpu += $p.CPU - $seconds[$p.Id]
            $memory += $p.WorkingSet64
        }
    } catch { continue }
}
$cpu = [math]::Round(100 * $cpu / $timer.Elapsed.TotalSeconds / [Environment]::ProcessorCount, 1)
try {
    $ports = @(Get-NetTCPConnection -State Listen |
        Where-Object { $seen[[int]$_.OwningProcess] } |
        Select-Object -ExpandProperty LocalPort | Sort-Object -Unique)
} catch { $ports = $null }
@{ cpu=$cpu; memory=$memory; ports=$ports } | ConvertTo-Json -Compress
