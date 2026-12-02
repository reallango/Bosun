# Virtual Machines (Windows): cloud images are a documented follow-up on Hyper-V (see docs/plans/vm-widget.md). The
# Linux libvirt host caches and uses them; Windows creates from an ISO for now.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$image = $env:BOSUN_PARAM_image
Write-Output 'ERROR: Cloud images are not cached on Hyper-V yet. Create a VM from an ISO instead; the cloud-image follow-up is documented in docs/plans/vm-widget.md.'
exit 1
