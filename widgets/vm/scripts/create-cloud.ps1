# Virtual Machines (Windows): creating a VM from a cloud image needs a VHDX cloud image (or a qemu-img conversion) and a
# NoCloud seed ISO. That is the documented follow-up to Stage 3; Hyper-V ISO creation is supported now. Refuse clearly
# instead of half-creating a VM.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
Write-Output 'ERROR: Creating a VM from a cloud image is not available on Hyper-V yet. Create it from an ISO instead; the cloud-image follow-up is documented in docs/plans/vm-widget.md.'
exit 1
