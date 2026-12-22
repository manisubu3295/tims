# Phase 0, test 1: private PostgreSQL beside an existing one.
# Actions:
#   init       - initdb with a random password into the data folder (no admin needed)
#   start/stop - run as a user process via pg_ctl (no admin needed)
#   register   - register as Windows service (ADMIN)
#   unregister - remove the service (ADMIN)
#   status     - show service / process / port state
param(
  [Parameter(Mandatory)][ValidateSet('init','start','stop','register','unregister','status')][string]$Action,
  [string]$BinDir   = "$PSScriptRoot\..\.work\pg19\pgsql\bin",
  [string]$DataRoot = "C:\ProgramData\TIMS-Spike",
  [int]$Port        = 55432,
  [string]$Service  = "TIMS-Spike-PG"
)
$ErrorActionPreference = 'Stop'
$BinDir  = (Resolve-Path $BinDir).Path
$PgData  = Join-Path $DataRoot 'pgdata'
$Secrets = Join-Path $DataRoot 'secrets'
$LogFile = Join-Path $DataRoot 'pg.log'

function New-RandomPassword([int]$len = 32) {
  $bytes = New-Object byte[] $len
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  # URL-safe base64, no quotes or spaces
  ([Convert]::ToBase64String($bytes)).Replace('+','-').Replace('/','_').TrimEnd('=')
}

switch ($Action) {
  'init' {
    if (Test-Path (Join-Path $PgData 'PG_VERSION')) { throw "Data folder already initialised: $PgData" }
    New-Item -ItemType Directory -Force $PgData, $Secrets | Out-Null
    $pw = New-RandomPassword
    $pwFile = Join-Path $Secrets 'pg.pw'
    # Spike only: plain file restricted to current user. Product uses Windows DPAPI.
    Set-Content -Path $pwFile -Value $pw -NoNewline -Encoding ascii
    icacls $Secrets /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null
    & "$BinDir\initdb.exe" -D $PgData -U tims_admin --pwfile=$pwFile --auth=scram-sha-256 --encoding=UTF8 --locale=C -k | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "initdb failed ($LASTEXITCODE)" }
    # localhost only, private port, safe crash settings, small memory footprint
    $conf = @"

# --- TIMS spike overrides ---
listen_addresses = 'localhost'
port = $Port
fsync = on
synchronous_commit = on
full_page_writes = on
shared_buffers = 128MB
max_connections = 30
logging_collector = off
"@
    Add-Content -Path (Join-Path $PgData 'postgresql.conf') -Value $conf -Encoding ascii
    # pg_hba: only loopback, scram
    @"
local   all all                scram-sha-256
host    all all 127.0.0.1/32   scram-sha-256
host    all all ::1/128        scram-sha-256
"@ | Set-Content -Path (Join-Path $PgData 'pg_hba.conf') -Encoding ascii
    Write-Host "Initialised $PgData on port $Port. Password stored in $pwFile"
  }
  'start' {
    # Start detached: the server must not inherit this shell's stdout, or the caller hangs.
    $psi = New-Object Diagnostics.ProcessStartInfo "$BinDir\pg_ctl.exe"
    $psi.Arguments = "-D `"$PgData`" -l `"$LogFile`" -w start"
    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $p = [Diagnostics.Process]::Start($psi); $p.WaitForExit(60000) | Out-Null
    & "$BinDir\pg_ctl.exe" -D $PgData status | Out-Host
  }
  'stop'  { & "$BinDir\pg_ctl.exe" -D $PgData -m fast -w stop | Out-Host }
  'register' {
    # Runs as NetworkService; grant it access to data folder first.
    icacls $PgData /grant "NT AUTHORITY\NetworkService:(OI)(CI)M" | Out-Null
    & "$BinDir\pg_ctl.exe" register -N $Service -D $PgData -S auto -U "NT AUTHORITY\NetworkService" -w | Out-Host
    sc.exe failure $Service reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Host
    sc.exe description $Service "TIMS spike: private PostgreSQL (localhost:$Port)" | Out-Host
    Start-Service $Service
    Get-Service $Service | Format-Table Name,Status,StartType
  }
  'unregister' {
    if (Get-Service $Service -ErrorAction SilentlyContinue) { Stop-Service $Service -Force; & "$BinDir\pg_ctl.exe" unregister -N $Service | Out-Host }
  }
  'status' {
    Get-Service postgres*, $Service -ErrorAction SilentlyContinue | Format-Table Name,Status,StartType -AutoSize
    Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -in 5432,$Port |
      Format-Table LocalAddress,LocalPort,OwningProcess -AutoSize
    & "$BinDir\pg_ctl.exe" -D $PgData status | Out-Host
  }
}
