# Virtual Machines (Windows): the periodic status of the backends the scan found usable. It takes the usable ids as a
# parameter (`backends=hyperv,virtualbox`) and only asks those again; nothing runs on a host where the scan found nothing.
# Read-only. One JSON object: {"checked_at":ISO,"backends":[{...}],"missing":[ids],"missing_text":"a, b"}
$ErrorActionPreference = 'SilentlyContinue'

function Name-Of($id) {
  switch ($id) {
    'hyperv' { return 'Hyper-V' }
    'virtualbox' { return 'VirtualBox' }
    'vmware' { return 'VMware (vmrun)' }
    'wsl' { return 'WSL' }
    default { return $id }
  }
}

$ids = $env:BOSUN_PARAM_backends
if (-not $ids -and $env:BOSUN_PARAMS) {
  try { $ids = ($env:BOSUN_PARAMS | ConvertFrom-Json).backends } catch { $ids = '' }
}

$backends = New-Object System.Collections.ArrayList
$missing = New-Object System.Collections.ArrayList
$missingText = New-Object System.Collections.ArrayList

function Add-Status($id, $ok, $vmCount, $note) {
  [void]$backends.Add([ordered]@{ id = $id; name = (Name-Of $id); ok = [bool]$ok; vm_count = [int]$vmCount; note = [string]$note })
  if (-not $ok) { [void]$missing.Add($id); [void]$missingText.Add((Name-Of $id)) }
}

foreach ($id in ($ids -split ',')) {
  $id = ($id -replace '[^a-z0-9_]', '')
  if (-not $id) { continue }
  switch ($id) {
    'hyperv' {
      $getVm = Get-Command Get-VM -ErrorAction SilentlyContinue
      if (-not $getVm) { Add-Status $id $false 0 'Hyper-V is no longer installed; Rescan to look again'; break }
      try { $vms = @(Get-VM -ErrorAction Stop); Add-Status $id $true $vms.Count '' }
      catch { Add-Status $id $false 0 'Hyper-V no longer answers for this account; Rescan to look again' }
    }
    'virtualbox' {
      $vbox = $null
      foreach ($p in @(
        (Join-Path ${env:ProgramFiles} 'Oracle\VirtualBox\VBoxManage.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Oracle\VirtualBox\VBoxManage.exe')
      )) { if ($p -and (Test-Path $p)) { $vbox = $p; break } }
      if (-not $vbox) { $c = Get-Command VBoxManage.exe -ErrorAction SilentlyContinue; if ($c) { $vbox = $c.Source } }
      if (-not $vbox) { Add-Status $id $false 0 'VirtualBox is no longer installed; Rescan to look again'; break }
      $vms = @(& $vbox list vms 2>$null | Where-Object { $_.Trim() })
      if ($LASTEXITCODE -eq 0) { Add-Status $id $true $vms.Count '' }
      else { Add-Status $id $false 0 'VirtualBox no longer answers for this account; Rescan to look again' }
    }
    'vmware' {
      $vmrun = $null
      foreach ($p in @(
        (Join-Path ${env:ProgramFiles} 'VMware\VMware Workstation\vmrun.exe'),
        (Join-Path ${env:ProgramFiles} 'VMware\VMware Player\vmrun.exe')
      )) { if ($p -and (Test-Path $p)) { $vmrun = $p; break } }
      if (-not $vmrun) { $c = Get-Command vmrun.exe -ErrorAction SilentlyContinue; if ($c) { $vmrun = $c.Source } }
      if (-not $vmrun) { Add-Status $id $false 0 'VMware (vmrun) is no longer installed; Rescan to look again'; break }
      $lines = @(& $vmrun list 2>$null)
      if ($LASTEXITCODE -eq 0) { Add-Status $id $true @($lines | Select-Object -Skip 1 | Where-Object { $_.Trim() }).Count '' }
      else { Add-Status $id $false 0 'vmrun no longer answers for this account; Rescan to look again' }
    }
    'wsl' {
      $wsl = Get-Command wsl.exe -ErrorAction SilentlyContinue
      if (-not $wsl) { Add-Status $id $false 0 'WSL is no longer installed; Rescan to look again'; break }
      $distros = @(& wsl.exe -l -q 2>$null | Where-Object { $_.Trim() -and $_.Trim() -notmatch 'Windows Subsystem' })
      if ($LASTEXITCODE -eq 0) { Add-Status $id $true $distros.Count '' }
      else { Add-Status $id $false 0 'WSL no longer answers for this account; Rescan to look again' }
    }
  }
}

[ordered]@{
  checked_at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  backends = @($backends)
  missing = @($missing)
  missing_text = ($missingText -join ', ')
} | ConvertTo-Json -Depth 6 -Compress
