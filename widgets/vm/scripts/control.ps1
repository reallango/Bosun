# Virtual Machines (Windows): one power action on one Hyper-V VM, named by its VMId GUID (never by name).
# Parameters: backend=hyperv, id=<guid>, op=<start|shutdown|reboot|suspend|resume|destroy|reset>.
# Prints `DONE <text>` on success and `ERROR: <text>` (exit 1) on failure; a graceful shutdown returns at once.
if ($env:BOSUN_PARAM_id -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') {
  Write-Output 'ERROR: invalid VM id'; exit 2
}
if ($env:BOSUN_PARAM_backend -ne 'hyperv') { Write-Output 'ERROR: unsupported backend'; exit 2 }
$op = $env:BOSUN_PARAM_op
$vm = [guid]$env:BOSUN_PARAM_id
$done = @{
  start = 'Start requested.'; shutdown = 'Shutdown requested. The guest may take a moment to stop.'
  reboot = 'Reboot requested.'; suspend = 'Suspend requested.'; resume = 'Resume requested.'
  destroy = 'The VM was forced off.'; reset = 'Reset requested.'
}
if (-not $done.ContainsKey($op)) { Write-Output 'ERROR: unknown operation'; exit 2 }
$ErrorActionPreference = 'Stop'
try {
  # Only Get-VM takes -Id; the power cmdlets take the VM object (or a name, which is never used here).
  $v = Get-VM -Id $vm
  if ($op -in @('shutdown', 'reboot')) {
    # A graceful shutdown or reboot needs the guest's shutdown integration service (matched by its id: names are
    # localised). Without it Stop-VM would cut the power, so refuse instead of silently forcing the VM off.
    $ic = Get-VMIntegrationService -VM $v | Where-Object { $_.Id -like '*9F8233AC-BE49-4C79-8EE3-E7E1985B2077*' }
    if (-not $ic -or -not $ic.Enabled -or $ic.PrimaryStatusDescription -ne 'OK') {
      Write-Output 'ERROR: The guest does not answer graceful shutdown requests (Hyper-V integration services are not running in it). Use Force off instead.'
      exit 1
    }
  }
  switch ($op) {
    'start' { Start-VM -VM $v }
    'shutdown' { Stop-VM -VM $v -Force }
    'reboot' { Restart-VM -VM $v -Type Reboot -Force }
    'suspend' { Suspend-VM -VM $v }
    'resume' { Resume-VM -VM $v }
    'destroy' { Stop-VM -VM $v -TurnOff -Force }
    'reset' { Restart-VM -VM $v -Force }
  }
  Write-Output ('DONE ' + $done[$op])
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
