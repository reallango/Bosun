# Virtual Machines (Windows): which VM software this host has and the host capabilities later stages need (edition,
# Hyper-V capability, virtualisation). Read-only, one JSON object. The Hyper-V and scan fragments (hyperv.ps1, scan.ps1)
# are included above this comment by the package.
$ErrorActionPreference='SilentlyContinue'
(ScanHost) | ConvertTo-Json -Depth 8 -Compress
