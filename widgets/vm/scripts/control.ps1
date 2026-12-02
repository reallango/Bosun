# Virtual Machines (Windows): one power action on one Hyper-V VM. Parameters: backend=<hyperv>, id=<GUID>, op=<start|
# shutdown|reboot|suspend|resume|destroy|reset>. The id is validated before it reaches a cmdlet and always passed quoted.
# Prints `DONE <text>` on success and `ERROR: <text>` (exit 1) on failure; a graceful shutdown returns at once.
# The Hyper-V fragment (hyperv.ps1) is included above this comment by the package.
$id = $env:BOSUN_PARAM_id
$backend = $env:BOSUN_PARAM_backend
$op = $env:BOSUN_PARAM_op
if ($backend -ne 'hyperv') { Write-Output 'ERROR: unsupported backend'; exit 2 }
# Hyper-V names a VM by its GUID, so anything else is refused before it reaches a cmdlet.
if ($id -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') {
  Write-Output 'ERROR: invalid VM id'; exit 2
}
if ($op -notin @('start', 'shutdown', 'reboot', 'suspend', 'resume', 'destroy', 'reset')) { Write-Output 'ERROR: unknown operation'; exit 2 }
HVControl $op
