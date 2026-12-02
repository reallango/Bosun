# Virtual Machines (Windows): one input event for a Hyper-V console. Parameters are the action and its fields; the
# Hyper-V console fragment (hyperv_console.ps1) is included above this comment. Prints `DONE ...` or `ERROR: ...` (exit 1).
$ErrorActionPreference = 'Stop'
$id = $env:BOSUN_PARAM_id
$action = $env:BOSUN_PARAM_action
try {
  $done = HVConsoleInput $id $action $env:BOSUN_PARAM_x $env:BOSUN_PARAM_y $env:BOSUN_PARAM_button `
    $env:BOSUN_PARAM_double $env:BOSUN_PARAM_dy $env:BOSUN_PARAM_text $env:BOSUN_PARAM_keys `
    $env:BOSUN_PARAM_vk $env:BOSUN_PARAM_down $env:BOSUN_PARAM_events
  Write-Output $done
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
