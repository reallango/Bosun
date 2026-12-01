$ErrorActionPreference='SilentlyContinue'
$B=@();$Uids=@()
function Add($i,$n,$ins,$use,$v,$c,$note){
$s=if($ins){if($use){'usable'}else{'installed'}}else{'absent'}
$script:B+=@{id=$i;name=$n;installed=[bool]$ins;running=[bool]$use;usable=[bool]$use;version=[string]$v;vm_count=[int]$c;note=$note;state=$s}
if($use){$script:Uids+=$i}}
function Find($n,$p){foreach($x in $p){if(Test-Path $x){return $x}};$g=Get-Command $n;if($g){return $g.Source}}
$pf=$env:ProgramFiles;$p86=${env:ProgramFiles(x86)}
$cap=[string](Get-CimInstance Win32_OperatingSystem).Caption
$ed=if($cap -match 'Server'){'Server'}elseif($cap -match 'Enterprise|Education'){'Enterprise'}elseif($cap -match 'Home'){'Home'}else{'Pro'}
$en=[bool](Get-Service vmms)
$gv=Get-Command Get-VM
$u=$false;$c=0;$note=''
if($gv){try{$l=@(Get-VM -ErrorAction Stop);$u=$true;$c=$l.Count}catch{$note='Hyper-V is installed but not reachable'}}
elseif($en){$note='Hyper-V is enabled but Get-VM is missing'}
else{$note='Hyper-V is not installed'}
$ver=if($en){[string](Get-Item "$env:SystemRoot\System32\vmms.exe").VersionInfo.ProductVersion}else{''}
Add 'hyperv' 'Hyper-V' ([bool]($en -or $gv)) $u $ver $c $note
# The other backends are only detected until a later phase manages them.
foreach($o in @(
@('virtualbox','VirtualBox','VBoxManage.exe',@("$pf\Oracle\VirtualBox\VBoxManage.exe","$p86\Oracle\VirtualBox\VBoxManage.exe")),
@('vmware','VMware (vmrun)','vmrun.exe',@("$pf\VMware\VMware Workstation\vmrun.exe","$pf\VMware\VMware Player\vmrun.exe","$p86\VMware\VMware Workstation\vmrun.exe")))){
$x=Find $o[2] $o[3]
Add $o[0] $o[1] ([bool]$x) $false '' 0 $(if($x){"$($o[1]) is installed; not managed"}else{"$($o[1]) is not installed"})}
# wsl.exe is a stub on Server 2025 and running it can install: read the registry only.
$d=@(Get-ChildItem HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss|?{$_.GetValue('DistributionName')})
Add 'wsl' 'WSL' ([bool]$d.Count) $false '' $d.Count $(if($d.Count){'WSL is not managed yet'}else{'WSL has no distribution for this account'})
$hp=[bool](Get-CimInstance Win32_ComputerSystem).HypervisorPresent
$fv=if($hp){$true}else{[bool](Get-CimInstance Win32_Processor).VirtualizationFirmwareEnabled}
@{scanned_at=(Get-Date).ToUniversalTime().ToString('s')+'Z';backends=@($B);usable=@($Uids);usable_count=$Uids.Count;usable_csv=($Uids -join ',');access='';host=@{os=$cap;edition=$ed;hyperv_capable=(($ed -in @('Pro','Enterprise','Server')) -and $fv);hyperv_enabled=$en;virtualization_firmware_enabled=$fv;hypervisor_present=$hp}}|ConvertTo-Json -Depth 8 -Compress
