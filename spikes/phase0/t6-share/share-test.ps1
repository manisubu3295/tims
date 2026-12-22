# Phase 0, test 6. RUN FROM AN ADMIN POWERSHELL on the TIMS PC.
# Example: .\share-test.ps1 -Unc '\\OFFICEPC\eSSL' -User 'OFFICEPC\hr' -Pattern '^eTimeTrackLite_.*\.mdb$'
# Runs read-share.mjs once as a Windows service (NetworkService), not as you, then prints the result.
param([Parameter(Mandatory)][string]$Unc, [Parameter(Mandatory)][string]$User, [string]$Pattern = '^eTimeTrackLite.*\.mdb$')
$ErrorActionPreference = 'Stop'
$spike = (Resolve-Path "$PSScriptRoot\..").Path
$root = 'C:\ProgramData\TIMS-Spike'; $dir = "$spike\.work\share-svc"; $id = 'TIMS-Spike-ShareTest'
$pw = Read-Host "Password for $User" -AsSecureString
$plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($pw))
New-Item -ItemType Directory -Force $dir, "$root\secrets" | Out-Null
$cred = "$root\secrets\share.cred"
Set-Content $cred "$User`r`n$plain" -Encoding ascii -NoNewline
icacls $cred /inheritance:r /grant:r "NT AUTHORITY\NetworkService:R" "BUILTIN\Administrators:F" | Out-Null
Copy-Item "$spike\.work\WinSW-x64.exe" "$dir\$id.exe" -Force
$node = (Get-Command node).Source
@"
<service><id>$id</id><name>$id</name><description>TIMS Phase 0 share test (one shot)</description>
<executable>$node</executable><arguments>"$spike\t6-share\read-share.mjs" "$Unc" "$Pattern" "$cred"</arguments>
<workingdirectory>$spike</workingdirectory>
<serviceaccount><username>NT AUTHORITY\NetworkService</username></serviceaccount>
<onfailure action="none"/></service>
"@ | Set-Content "$dir\$id.xml" -Encoding utf8
& "$dir\$id.exe" install | Out-Null
try { Start-Service $id -ErrorAction SilentlyContinue } catch {}
Start-Sleep 30
& "$dir\$id.exe" stop 2>$null | Out-Null; & "$dir\$id.exe" uninstall | Out-Null
Remove-Item $cred -Force
Write-Host "Result (also in $root\share-test.jsonl):"; Get-Content "$root\share-test.jsonl" -Tail 1
