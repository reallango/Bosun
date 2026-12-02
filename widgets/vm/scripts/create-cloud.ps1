# Virtual Machines (Windows): creating a VM from a cloud image needs a VHDX cloud image (or a qemu-img conversion) and a
# NoCloud seed ISO. That is the documented follow-up to Stage 3; Hyper-V ISO creation is supported now. Refuse clearly
# instead of half-creating a VM.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$name = $env:BOSUN_PARAM_name
$vcpus = $env:BOSUN_PARAM_vcpus
$memory = $env:BOSUN_PARAM_memory
$disk = $env:BOSUN_PARAM_disk
$image = $env:BOSUN_PARAM_image
$username = $env:BOSUN_PARAM_username
$ssh_key = $env:BOSUN_PARAM_ssh_key
$password_hash = $env:BOSUN_PARAM_password_hash
$network = $env:BOSUN_PARAM_network
$access = $env:BOSUN_PARAM_access
Write-Output 'ERROR: Creating a VM from a cloud image is not available on Hyper-V yet. Create it from an ISO instead; the cloud-image follow-up is documented in docs/plans/vm-widget.md.'
exit 1
