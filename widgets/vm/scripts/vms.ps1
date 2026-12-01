# Virtual Machines (Windows): the VMs of the usable backends the scan found, with their state and resources. Read-only,
# one JSON object. The backend fragments (hyperv.ps1, vbox.ps1) are included above this comment by the package.
$ErrorActionPreference='SilentlyContinue'
$ids=$env:BOSUN_PARAM_backends
if(-not $ids -and $env:BOSUN_PARAMS){try{$ids=($env:BOSUN_PARAMS|ConvertFrom-Json).backends}catch{$ids=''}}
$vms=@();$run=@();$back=@();$miss=@();$sum=@()
$total=0;$nr=0
function Name($id){switch($id){'hyperv'{'Hyper-V'}'virtualbox'{'VirtualBox'}default{$id}}}
function Fail($id,$note,$skipMiss){
$script:back+=[ordered]@{id=$id;name=(Name $id);ok=$false;vm_count=0;note=$note}
$script:sum+="$(Name $id) not answering"
if(-not $skipMiss){$script:miss+=$id}}
function FmtUp($s){
if($null -eq $s){return ''}
if($s -ge 86400){'{0} d {1} h' -f [int]($s/86400),[int]($s%86400/3600)}
elseif($s -ge 3600){'{0} h {1} min' -f [int]($s/3600),[int]($s%3600/60)}
elseif($s -ge 60){'{0} min' -f [int]($s/60)}
else{"$s s"}}
foreach($id in ($ids -split ',')){
$id=$id -replace '[^a-z0-9_]',''
if(-not $id){continue}
switch($id){
'hyperv'{HVList $id}
'virtualbox'{VBoxList $id}
default{Fail $id "$id is not managed by this widget yet" $true}
}}
@{checked_at=(Get-Date).ToUniversalTime().ToString('s')+'Z';vms=@($vms);running_vms=@($run);running=$nr;total=$total;summary_text=($sum -join '; ');backends=@($back);missing=@($miss);missing_text=(($miss|ForEach-Object{Name $_}) -join ', ')}|ConvertTo-Json -Depth 5 -Compress
