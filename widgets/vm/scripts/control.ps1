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
  switch ($op) {
    'start' { Start-VM -Id $vm }
    'shutdown' { Stop-VM -Id $vm }
    'reboot' { Restart-VM -Id $vm }
    'suspend' { Suspend-VM -Id $vm }
    'resume' { Resume-VM -Id $vm }
    'destroy' { Stop-VM -Id $vm -TurnOff -Force }
    'reset' { Restart-VM -Id $vm -Force }
  }
  Write-Output ('DONE ' + $done[$op])
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
