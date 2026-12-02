# Virtual Machines (Windows): press a key through the Hyper-V keyboard device after a Gen2 VM starts. A Gen2 VM with a
# DVD first in its boot order shows "Press any key to boot from CD or DVD" for a few seconds; sending a space every
# 500 ms for 10 s keeps that window open until someone opens the Console. Included by create-iso.ps1 only.
function HVBootKey($vmName) {
  try {
    $cs = Get-CimInstance -Namespace 'root/virtualization/v2' -ClassName 'Msvm_ComputerSystem' -Filter ("ElementName='" + ([string]$vmName).Replace("'", "''") + "'") -ErrorAction Stop
    if (-not $cs) { return }
    $kb = Get-CimAssociatedInstance -InputObject $cs -ResultClassName 'Msvm_Keyboard' -ErrorAction Stop | Select-Object -First 1
    if (-not $kb) { return }
    for ($i = 0; $i -lt 20; $i++) {
      try {
        $null = Invoke-CimMethod -InputObject $kb -MethodName 'PressKey' -Arguments @{ keyCode = [uint16]32 } -ErrorAction Stop
        $null = Invoke-CimMethod -InputObject $kb -MethodName 'ReleaseKey' -Arguments @{ keyCode = [uint16]32 } -ErrorAction Stop
      } catch {}
      Start-Sleep -Milliseconds 500
    }
  } catch {}
}
