# Creates an Access .mdb (Jet 4 / Access 2000 format) from a JSON description. Development tool only.
# MUST run in 32-bit PowerShell (Jet 4.0 is 32-bit only):
#   %SystemRoot%\SysWOW64\WindowsPowerShell\v1.0\powershell.exe -File make-mdb.ps1 -Spec spec.json -Out file.mdb
# Spec: { "tables": [ { "name": "T", "columns": [ { "name": "A", "type": "LONG|TEXT(50)|DATETIME|MEMO|LONGBINARY|BIT" } ], "rows": [[...]] } ] }
# Dates in rows are "yyyy-MM-dd HH:mm:ss" strings; null is NULL.
param([Parameter(Mandatory)][string]$Spec, [Parameter(Mandatory)][string]$Out, [string]$Password = '')
$ErrorActionPreference = 'Stop'
if ([Environment]::Is64BitProcess) { throw 'Run this in 32-bit PowerShell (SysWOW64): Jet 4.0 is 32-bit only.' }
if (Test-Path $Out) { Remove-Item $Out }
$def = Get-Content $Spec -Raw -Encoding UTF8 | ConvertFrom-Json
$cs = "Provider=Microsoft.Jet.OLEDB.4.0;Data Source=$Out"
if ($Password) { $cs += ";Jet OLEDB:Database Password=$Password" }
$cat = New-Object -ComObject ADOX.Catalog
$cat.Create($cs) | Out-Null
[void][Runtime.InteropServices.Marshal]::ReleaseComObject($cat)
$cn = New-Object -ComObject ADODB.Connection
$cn.Open($cs)

function Lit($v, $type) {
  if ($null -eq $v) { return 'NULL' }
  if ($type -eq 'DATETIME') { return "#$v#" }
  if ($type -eq 'LONG' -or $type -eq 'BIT') { return [string]$v }
  return "'" + ([string]$v).Replace("'", "''") + "'"
}

foreach ($t in $def.tables) {
  $cols = ($t.columns | ForEach-Object { "[$($_.name)] $($_.type)" }) -join ', '
  [void]$cn.Execute("CREATE TABLE [$($t.name)] ($cols)")
  $names = ($t.columns | ForEach-Object { "[$($_.name)]" }) -join ', '
  $types = @($t.columns | ForEach-Object { ($_.type -split '\(')[0] })
  $binaryCols = @()
  for ($i = 0; $i -lt $types.Count; $i++) { if ($types[$i] -eq 'LONGBINARY') { $binaryCols += $i } }
  $cn.BeginTrans() | Out-Null
  foreach ($r in $t.rows) {
    if ($binaryCols.Count -gt 0) {
      # binary columns go through a recordset (no literal syntax for binary in Jet SQL)
      $rs = New-Object -ComObject ADODB.Recordset
      $rs.Open("SELECT * FROM [$($t.name)] WHERE 1=0", $cn, 1, 3)
      $rs.AddNew()
      for ($i = 0; $i -lt $types.Count; $i++) {
        $v = $r[$i]
        if ($null -eq $v) { continue }
        if ($types[$i] -eq 'LONGBINARY') { $rs.Fields.Item($i).AppendChunk([Convert]::FromBase64String($v)) }
        elseif ($types[$i] -eq 'DATETIME') { $rs.Fields.Item($i).Value = [datetime]::ParseExact($v, 'yyyy-MM-dd HH:mm:ss', $null) }
        else { $rs.Fields.Item($i).Value = $v }
      }
      $rs.Update(); $rs.Close()
    } else {
      $vals = for ($i = 0; $i -lt $types.Count; $i++) { Lit $r[$i] $types[$i] }
      [void]$cn.Execute("INSERT INTO [$($t.name)] ($names) VALUES ($($vals -join ', '))")
    }
  }
  $cn.CommitTrans() | Out-Null
  Write-Host "$($t.name): $($t.rows.Count) rows"
}
$cn.Close()
[void][Runtime.InteropServices.Marshal]::ReleaseComObject($cn)
