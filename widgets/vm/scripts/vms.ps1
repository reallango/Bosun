# Virtual Machines (Windows): the Hyper-V VMs of the usable backends the scan found. Read-only, one JSON object.
$ErrorActionPreference='SilentlyContinue'
$ids=$env:BOSUN_PARAM_backends
if(-not $ids -and $env:BOSUN_PARAMS){try{$ids=($env:BOSUN_PARAMS|ConvertFrom-Json).backends}catch{$ids=''}}
$vms=@();$run=@();$back=@();$miss=@()
$total=0;$nr=0
function Name($id){if($id -eq 'hyperv'){'Hyper-V'}else{$id}}
function Fail($id,$note,$skipMiss){
$script:back+=[ordered]@{id=$id;name=(Name $id);ok=$false;vm_count=0;note=$note}
if(-not $skipMiss){$script:miss+=$id}}
function Row($v){
$s=switch -Regex ([string]$v.State){'^Running$'{'running'}'^Off$'{'shut off'}'^Saved'{'saved'}'^Paused'{'paused'}default{'other'}}
$b=0
foreach($d in @(Get-VMHardDiskDrive -VM $v)){try{$b+=(Get-VHD -Path $d.Path).Size}catch{}}
$os='';$k=@($v.KVPItems|Where-Object{$_.Name -eq 'OSName'})
if($k.Count){$os=[string]$k[0].Data}
$m=if($v.MemoryAssigned -gt 0){$v.MemoryAssigned}else{$v.MemoryStartup}
$up=if($s -eq 'running'){[int]$v.Uptime.TotalSeconds}else{$null}
$gb=if($b -gt 0){[math]::Round($b/1GB,1)}else{0}
[ordered]@{backend='hyperv';backend_name='Hyper-V';id=[string]$v.Id;name=[string]$v.Name;state=$s;vcpus=[int]$v.ProcessorCount;memory_mb=[int]($m/1MB);disk_gb=$gb;uptime=$up;autostart=[bool]($v.AutomaticStartAction -ne 'Nothing');os=$os;access=''}
}
foreach($id in ($ids -split ',')){
$id=$id -replace '[^a-z0-9_]',''
if($id -ne 'hyperv'){Fail $id "$id is not managed by this widget yet" $true;continue}
if(-not (Get-Command Get-VM -ErrorAction SilentlyContinue)){Fail $id 'Hyper-V is no longer installed; Rescan to look again';continue}
try{$list=@(Get-VM -ErrorAction Stop)}catch{Fail $id 'Hyper-V no longer answers for this account; Rescan to look again';continue}
foreach($v in $list){$r=Row $v;$vms+=$r;$total+=1;if($r.state -eq 'running'){$nr+=1;$run+=$r}}
$back+=[ordered]@{id=$id;name='Hyper-V';ok=$true;vm_count=$total;note=''}
}
$sum=if($ids -match 'hyperv'){if($miss.Count){'Hyper-V not answering'}else{"Hyper-V $nr/$total running"}}else{''}
@{checked_at=(Get-Date).ToUniversalTime().ToString('s')+'Z';vms=@($vms);running_vms=@($run);running=$nr;total=$total;summary_text=$sum;backends=@($back);missing=@($miss);missing_text=(($miss|ForEach-Object{'Hyper-V'}) -join ', ')}|ConvertTo-Json -Depth 5 -Compress
