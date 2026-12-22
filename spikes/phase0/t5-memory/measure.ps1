# Sum memory of every TIMS part. Private bytes = memory that part alone holds (the honest number).
$spikePg = Get-CimInstance Win32_Process -Filter "Name='postgres.exe'" | Where-Object { $_.CommandLine -like '*TIMS*' -or $_.ExecutablePath -like '*TIMS*' }
$nodes   = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'api\.mjs|agent-heartbeat' }
$elec    = Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.ExecutablePath -like '*phase0*' }
function Sum($procs, $label) {
  $ps = $procs | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
  [pscustomobject]@{ Part=$label; Processes=@($ps).Count;
    WorkingSetMB=[math]::Round(($ps | Measure-Object WorkingSet64 -Sum).Sum/1MB);
    PrivateMB=[math]::Round(($ps | Measure-Object PrivateMemorySize64 -Sum).Sum/1MB) }
}
$rows = @(
  Sum $spikePg 'PostgreSQL 19'
  Sum ($nodes | Where-Object CommandLine -match 'api\.mjs') 'API (Nest+Fastify)'
  Sum ($nodes | Where-Object CommandLine -match 'agent-heartbeat') 'Agent (Node)'
  Sum $elec 'Electron window'
)
$rows | Format-Table -AutoSize
"TOTAL working set: {0} MB   private: {1} MB   (target: under 600 MB)" -f ($rows | Measure-Object WorkingSetMB -Sum).Sum, ($rows | Measure-Object PrivateMB -Sum).Sum
