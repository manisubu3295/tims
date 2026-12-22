# Phase 0, test 4 (and service part of test 1). RUN FROM AN ADMIN POWERSHELL.
#   install    - registers TIMS-Spike-PG (PostgreSQL) and TIMS-Spike-Agent (Node) as auto-start services
#   killtest   - kills the agent process 3 times and measures how fast Windows restarts it
#   report     - summarises the heartbeat log (uptime, gaps, restarts, memory trend)
#   uninstall  - removes both services (data folder is kept)
param([Parameter(Mandatory)][ValidateSet('install','killtest','report','uninstall')][string]$Action)
$ErrorActionPreference = 'Stop'
$spike = (Resolve-Path "$PSScriptRoot\..").Path
$work  = Join-Path $spike '.work'
$root  = 'C:\ProgramData\TIMS-Spike'
$svcDir = Join-Path $work 'agent-svc'
$agentSvc = 'TIMS-Spike-Agent'

function Assert-Admin {
  $p = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this from an Administrator PowerShell.' }
}
function Get-AgentPid { (Get-CimInstance Win32_Service -Filter "Name='$agentSvc'").ProcessId }
function Get-NodeChildPid {
  $w = Get-AgentPid
  (Get-CimInstance Win32_Process -Filter "ParentProcessId=$w AND Name='node.exe'" | Select-Object -First 1).ProcessId
}

switch ($Action) {
  'install' {
    Assert-Admin
    # stop the user-mode spike server if it is running, then hand the data folder to the service
    & "$spike\t1-postgres\pg-spike.ps1" -Action stop -ErrorAction SilentlyContinue
    foreach ($d in "$root\pgdata", "$root\secrets", "$root") {
      icacls $d /grant "NT AUTHORITY\NetworkService:(OI)(CI)M" | Out-Null
    }
    & "$spike\t1-postgres\pg-spike.ps1" -Action register
    New-Item -ItemType Directory -Force $svcDir, "$root\agent" | Out-Null
    icacls $spike /grant "NT AUTHORITY\NetworkService:(OI)(CI)RX" | Out-Null
    Copy-Item "$work\WinSW-x64.exe" "$svcDir\$agentSvc.exe" -Force
    $node = (Get-Command node).Source
    (Get-Content "$PSScriptRoot\$agentSvc.xml" -Raw).Replace('{{NODE_EXE}}', $node).Replace('{{SPIKE_DIR}}', $spike) |
      Set-Content "$svcDir\$agentSvc.xml" -Encoding utf8
    & "$svcDir\$agentSvc.exe" install
    Start-Service $agentSvc
    Get-Service TIMS-Spike-* | Format-Table Name,Status,StartType -AutoSize
    Write-Host 'Installed. Leave it running 24 h, reboot once during that time, then run: .\service.ps1 -Action report'
  }
  'killtest' {
    Assert-Admin
    for ($i = 1; $i -le 3; $i++) {
      $old = Get-AgentPid
      $t0 = Get-Date
      Stop-Process -Id $old -Force   # kills the WinSW wrapper and so the service process
      do { Start-Sleep -Milliseconds 500; $new = Get-AgentPid } while ((-not $new -or $new -eq $old) -and ((Get-Date) - $t0).TotalSeconds -lt 90)
      $s = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1)
      if ($new -and $new -ne $old) { Write-Host "kill $i : restarted in $s s (pid $old -> $new) PASS" }
      else { Write-Host "kill $i : NOT restarted within 90 s FAIL" }
      Start-Sleep 15
    }
    # also kill only the node child; WinSW must notice and the service must come back
    $child = Get-NodeChildPid
    if ($child) { Stop-Process -Id $child -Force; Start-Sleep 20; Write-Host "after killing node child: service $((Get-Service $agentSvc).Status), node pid $(Get-NodeChildPid)" }
  }
  'report' { node "$PSScriptRoot\report.mjs" "$root\agent\heartbeat.jsonl" }
  'uninstall' {
    Assert-Admin
    if (Get-Service $agentSvc -ErrorAction SilentlyContinue) { Stop-Service $agentSvc -Force; & "$svcDir\$agentSvc.exe" uninstall }
    & "$spike\t1-postgres\pg-spike.ps1" -Action unregister
  }
}
