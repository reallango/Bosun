# Virtual Machines (Windows): rename a Hyper-V switch or change AllowManagementOS or its management VLAN. An External
# switch that carries the host network needs i_understand and is guarded by a detached scheduled task that restores the
# old name, AllowManagementOS and management VLAN unless a new connection confirms it (net_confirm).
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$op = $env:BOSUN_PARAM_op
$name = $env:BOSUN_PARAM_name
$type = $env:BOSUN_PARAM_type
$nic = $env:BOSUN_PARAM_nic
$allow_mgmt = $env:BOSUN_PARAM_allow_mgmt
$mgmt_vlan = $env:BOSUN_PARAM_mgmt_vlan
$new_name = $env:BOSUN_PARAM_new_name
$prefix = $env:BOSUN_PARAM_prefix
$force = $env:BOSUN_PARAM_force
$i_understand = $env:BOSUN_PARAM_i_understand
$confirm_sec = $env:BOSUN_PARAM_confirm_sec
$access = $env:BOSUN_PARAM_access
if (-not $confirm_sec) { $confirm_sec = '90' }
if ($confirm_sec -notmatch '^[0-9]{1,3}$' -or [int]$confirm_sec -lt 15 -or [int]$confirm_sec -gt 600) { Write-Output 'ERROR: confirm_sec must be between 15 and 600 seconds'; exit 1 }
$secs = [int]$confirm_sec
try {
  switch ($op) {
    'switch_edit' {
      if (-not (NwValidName $name)) { throw 'invalid switch name' }
      if ($mgmt_vlan -and -not (NwValidVlan $mgmt_vlan)) { throw 'the management VLAN must be 1-4094' }
      if ($new_name -and -not (NwValidName $new_name)) { throw 'invalid new switch name' }
      if ($new_name -and $new_name -ne $name -and (Get-VMSwitch -Name $new_name -ErrorAction SilentlyContinue)) {
        throw ('a switch named ' + $new_name + ' already exists')
      }
      $sw = Get-VMSwitch -Name $name -ErrorAction SilentlyContinue
      if (-not $sw) { throw ('the switch ' + $name + ' was not found') }
      if ([string]$sw.SwitchType -eq 'External' -and [bool]$sw.AllowManagementOS -and $allow_mgmt -eq 'false') {
        throw 'disabling AllowManagementOS on an External switch can cut the host off; do it from Hyper-V Manager'
      }
      # Capture the management vNIC before a rename: Hyper-V keeps its old vEthernet name after the switch is renamed.
      $mgmt = $null
      if ($mgmt_vlan -or ($new_name -and $new_name -ne $name)) { $mgmt = NwMgmtAdapter $name }
      $boundNic = ''
      if ([string]$sw.SwitchType -eq 'External') {
        if ($sw.NetAdapterInterfaceGuid) { $ba = Get-NetAdapter -InterfaceGuid $sw.NetAdapterInterfaceGuid -ErrorAction SilentlyContinue; if ($ba) { $boundNic = [string]$ba.Name } }
        if (-not $boundNic) { $boundNic = [string]$sw.NetAdapterInterfaceDescription }
      }
      $risky = ([string]$sw.SwitchType -eq 'External' -and ([bool]$sw.AllowManagementOS -or (NwIsSshNic $boundNic)))
      $token = ''
      if ($risky) {
        if ($i_understand -ne 'true') { throw 'this External switch carries the host network or Bosun SSH; tick i_understand to change it, and it is rolled back unless confirmed' }
        $oldAllow = [bool]$sw.AllowManagementOS
        $oldVlanMode = ''; $oldVlanId = 0; $oldAllowed = ''; $oldNative = 0; $oldMgmtName = ''
        if ($mgmt) {
          $oldMgmtName = [string]$mgmt.Name
          try {
            $ov = Get-VMNetworkAdapterVlan -VMNetworkAdapter $mgmt -ErrorAction Stop
            $oldVlanMode = [string]$ov.OperationMode
            if ($oldVlanMode -eq 'Access') { $oldVlanId = [int]$ov.AccessVlanId }
            elseif ($oldVlanMode -eq 'Trunk') { $oldAllowed = [string]$ov.AllowedVlanIdListString; $oldNative = [int]$ov.NativeVlanId }
          } catch { }
        }
        $target = $name
        if ($new_name -and $new_name -ne $name) { $target = $new_name }
        $restore = @()
        if ($mgmt_vlan -and $mgmt) {
          $lookup = 'Get-VMNetworkAdapter -ManagementOS -ErrorAction SilentlyContinue | Where-Object { $_.SwitchName -eq ''' + $target + ''' } | Select-Object -First 1'
          if ($oldVlanMode -eq 'Access') {
            $restore += ('$m = ' + $lookup + '; if ($m) { Set-VMNetworkAdapterVlan -VMNetworkAdapter $m -Access -VlanId ' + $oldVlanId + ' | Out-Null }')
          } elseif ($oldVlanMode -eq 'Trunk') {
            $restore += ('$m = ' + $lookup + '; if ($m) { Set-VMNetworkAdapterVlan -VMNetworkAdapter $m -Trunk -AllowedVlanIdList ''' + $oldAllowed + '''' + $(if ($oldNative -gt 0) { ' -NativeVlanId ' + $oldNative } else { '' }) + ' | Out-Null }')
          } else {
            $restore += ('$m = ' + $lookup + '; if ($m) { Set-VMNetworkAdapterVlan -VMNetworkAdapter $m -Untagged | Out-Null }')
          }
        }
        if ($new_name -and $new_name -ne $name -and $oldMgmtName) {
          $restore += ("Rename-VMNetworkAdapter -ManagementOS -Name 'vEthernet (" + $new_name + ")' -NewName '" + $oldMgmtName + "' -ErrorAction SilentlyContinue")
        }
        if ($allow_mgmt -eq 'true' -or $allow_mgmt -eq 'false') {
          $restore += ("Set-VMSwitch -Name '" + $target + "' -AllowManagementOS `$" + $(if ($oldAllow) { 'true' } else { 'false' }) + ' -ErrorAction SilentlyContinue')
        }
        if ($new_name -and $new_name -ne $name) { $restore += ("Rename-VMSwitch -Name '" + $new_name + "' -NewName '" + $name + "' -ErrorAction SilentlyContinue") }
        $token = NwArmRollback ('switch_edit ' + $name) $restore $secs
        Write-Output ('PENDING ' + $token + ' ' + $secs)
      }
      if ($allow_mgmt -eq 'true' -or $allow_mgmt -eq 'false') { Set-VMSwitch -Name $name -AllowManagementOS ($allow_mgmt -eq 'true') | Out-Null }
      $target = $name
      if ($new_name -and $new_name -ne $name) {
        Rename-VMSwitch -Name $name -NewName $new_name | Out-Null
        $target = $new_name
        if ($mgmt) {
          $newMgmtName = 'vEthernet (' + $new_name + ')'
          if ($mgmt.Name -ne $newMgmtName) {
            Rename-VMNetworkAdapter -ManagementOS -Name $mgmt.Name -NewName $newMgmtName -ErrorAction Stop | Out-Null
          }
          $mgmt = NwMgmtAdapter $new_name
        }
      }
      if ($mgmt_vlan) {
        if (-not $mgmt) { $mgmt = NwMgmtAdapter $target }
        if (-not $mgmt) { throw ('the switch ' + $target + ' has no management-OS adapter to set a VLAN on') }
        Set-VMNetworkAdapterVlan -VMNetworkAdapter $mgmt -Access -VlanId ([int]$mgmt_vlan) | Out-Null
      }
      if ($risky) {
        Write-Output ('DONE The switch ' + $name + $(if ($new_name -and $new_name -ne $name) { ' was renamed to ' + $new_name } else { ' was updated' }) + '; it is kept only after a new SSH connection confirms it (net_confirm) within ' + $secs + 's.')
      } else {
        Write-Output ('DONE The switch ' + $name + $(if ($new_name -and $new_name -ne $name) { ' was renamed to ' + $new_name } else { ' was updated' }) + '.')
      }
    }
  }
} catch {
  Write-Output ('ERROR: ' + (([string]$_.Exception.Message) -replace '[\r\n]+', ' '))
  exit 1
}
