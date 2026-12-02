# Virtual Machines (Windows): the Hyper-V console endpoint. Hyper-V has no VNC: core polls the screenshot script and
# sends input through console-input.ps1. The Hyper-V console fragment (hyperv_console.ps1) is included above this comment.
$ErrorActionPreference = 'Stop'
$id = $env:BOSUN_PARAM_id
try {
  $v = HVConsoleVm $id
  $name = ([string]$v.Name) -replace "[`r`n]", ' '
  Write-Output 'protocol=snapshot'
  Write-Output 'provider=hyperv'
  Write-Output "name=$name"
  if ($v.State -eq 'Paused') { Write-Output 'warning=The VM is paused; the console shows a frozen screen until it is resumed.' }
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
