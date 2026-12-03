# Virtual Machines (Windows): create, delete and edit a Hyper-V virtual switch, and create or delete a NAT network
# (an Internal switch + an IP on its vEthernet + New-NetNat). A new External switch with AllowManagementOS takes over the
# host's NIC, so it needs i_understand=true and is guarded by a detached scheduled task that removes it unless the change
# is confirmed (the job confirms once it sees the host still answers; net_confirm can confirm explicitly).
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
    'switch_create' {
      if (-not (NwValidName $name)) { throw 'invalid switch name' }
      if ($type -notin @('External', 'Internal', 'Private')) { throw 'the switch type must be External, Internal or Private' }
      if (Get-VMSwitch -Name $name -ErrorAction SilentlyContinue) { Write-Output ('DONE The switch ' + $name + ' already exists; nothing changed.'); exit 0 }
      $am = ($allow_mgmt -eq 'true')
      if ($type -eq 'External') {
        if (-not $nic) { throw 'choose the network adapter to bind the External switch to' }
        if (-not (Get-NetAdapter -Name $nic -ErrorAction SilentlyContinue)) { throw ('the network adapter ' + $nic + ' was not found') }
      }
      $risky = ($type -eq 'External' -and $am)
      if ($risky) {
        if ($i_understand -ne 'true') { throw 'an External switch with AllowManagementOS takes over the host NIC; tick i_understand to create it' }
        $token = NwArmRollback ('switch_create ' + $name) @(("Remove-VMSwitch -Name '" + $name + "' -Force -ErrorAction SilentlyContinue")) $secs
      }
      try {
        if ($type -eq 'External') { New-VMSwitch -Name $name -NetAdapterName $nic -AllowManagementOS $am | Out-Null }
        else { New-VMSwitch -Name $name -SwitchType $type | Out-Null }
        if ($mgmt_vlan -and (NwValidVlan $mgmt_vlan)) {
          $mgmt = NwMgmtAdapter $name
          if ($mgmt) { Set-VMNetworkAdapterVlan -VMNetworkAdapter $mgmt -Access -VlanId ([int]$mgmt_vlan) | Out-Null }
        }
      } catch {
        if ($risky) { NwConfirm $token }
        throw
      }
      if ($risky) {
        if (NwProbe) { NwConfirm $token; Write-Output ('DONE The External switch ' + $name + ' was created and kept.') }
        else {
          Remove-VMSwitch -Name $name -Force -ErrorAction SilentlyContinue
          throw 'the new switch cut the host off; it was removed'
        }
      } else {
        Write-Output ('DONE The ' + $type + ' switch ' + $name + ' was created.')
      }
    }
    'switch_delete' {
      if (-not (NwValidName $name)) { throw 'invalid switch name' }
      if (-not (Get-VMSwitch -Name $name -ErrorAction SilentlyContinue)) { Write-Output ('DONE The switch ' + $name + ' does not exist; nothing changed.'); exit 0 }
      $used = @(Get-VMNetworkAdapter -SwitchName $name -ErrorAction SilentlyContinue | Where-Object { -not $_.IsManagementOs }).Count
      if ($used -gt 0 -and $force -ne 'true') { throw ((string)$used + ' VM adapter(s) use the switch ' + $name + '; disconnect them first, or pass force') }
      Remove-VMSwitch -Name $name -Force | Out-Null
      Write-Output ('DONE The switch ' + $name + ' was deleted.')
    }
    'switch_edit' {
      if (-not (NwValidName $name)) { throw 'invalid switch name' }
      $sw = Get-VMSwitch -Name $name -ErrorAction SilentlyContinue
      if (-not $sw) { throw ('the switch ' + $name + ' was not found') }
      if ($allow_mgmt -eq 'true' -or $allow_mgmt -eq 'false') { Set-VMSwitch -Name $name -AllowManagementOS ($allow_mgmt -eq 'true') | Out-Null }
      if ($mgmt_vlan -and (NwValidVlan $mgmt_vlan)) { $mgmt = NwMgmtAdapter $name; if ($mgmt) { Set-VMNetworkAdapterVlan -VMNetworkAdapter $mgmt -Access -VlanId ([int]$mgmt_vlan) | Out-Null } }
      if ($new_name) {
        if (-not (NwValidName $new_name)) { throw 'invalid new switch name' }
        if (Get-VMSwitch -Name $new_name -ErrorAction SilentlyContinue) { throw ('a switch named ' + $new_name + ' already exists') }
        Rename-VMSwitch -Name $name -NewName $new_name | Out-Null
      }
      Write-Output ('DONE The switch ' + $name + ' was updated.')
    }
    'nat_create' {
      if (-not (NwValidName $name)) { throw 'invalid NAT name' }
      if (-not (NwValidPrefix $prefix)) { throw 'give an IPv4 prefix such as 192.168.100.0/24' }
      if (Get-NetNat -Name $name -ErrorAction SilentlyContinue) { Write-Output ('DONE The NAT network ' + $name + ' already exists; nothing changed.'); exit 0 }
      if (-not (Get-VMSwitch -Name $name -ErrorAction SilentlyContinue)) { New-VMSwitch -Name $name -SwitchType Internal | Out-Null }
      $parts = $prefix.Split('/'); $len = [int]$parts[1]; $o = $parts[0].Split('.')
      $ip = ([int64]$o[0] * 16777216) + ([int64]$o[1] * 65536) + ([int64]$o[2] * 256) + [int64]$o[3]
      $block = [math]::Pow(2, 32 - $len); $base = [int64]([math]::Floor($ip / $block) * $block); $gw = $base + 1
      $g = ('{0}.{1}.{2}.{3}' -f [int]([math]::Floor($gw / 16777216) % 256), [int]([math]::Floor($gw / 65536) % 256), [int]([math]::Floor($gw / 256) % 256), [int]($gw % 256))
      New-NetIPAddress -IPAddress $g -PrefixLength $len -InterfaceAlias ('vEthernet (' + $name + ')') | Out-Null
      New-NetNat -Name $name -InternalIPInterfaceAddressPrefix $prefix | Out-Null
      Write-Output ('DONE The NAT network ' + $name + ' was created on ' + $prefix + ' (gateway ' + $g + ').')
    }
    'nat_delete' {
      if (-not (NwValidName $name)) { throw 'invalid NAT name' }
      if (-not (Get-NetNat -Name $name -ErrorAction SilentlyContinue)) { Write-Output ('DONE The NAT network ' + $name + ' does not exist; nothing changed.'); exit 0 }
      Remove-NetNat -Name $name -Confirm:$false | Out-Null
      Write-Output ('DONE The NAT network ' + $name + ' was deleted; its Internal switch is left in place.')
    }
    default { throw 'unknown switch operation' }
  }
} catch {
  Write-Output ('ERROR: ' + (([string]$_.Exception.Message) -replace '[\r\n]+', ' '))
  exit 1
}
