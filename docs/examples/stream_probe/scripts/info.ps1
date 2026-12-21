# The Stream Probe data source: one JSON object with the host name. No parameters.
$hostName = $env:COMPUTERNAME
if (-not $hostName) { $hostName = 'unknown' }
'{"host":"' + $hostName + '"}'
