# Virtual Machines

Finds the VM software on a Linux or Windows host and says, plainly, whether Bosun can use it as the account it logs in
with. This is the first stage of the VM widget: it scans and reports. It does not start, stop or create VMs yet.

## What it looks for

| Backend | How it is found | Usable when |
| --- | --- | --- |
| libvirt / KVM | `virsh`, `libvirtd` or `virtqemud` | `virsh -c qemu:///system list --all` answers, directly or with `sudo -n` |
| Proxmox VE | `qm`, `pveversion` or `/etc/pve` | `qm list` answers, directly or with `sudo -n` |
| Incus | `incus` | `incus list --format json` answers |
| LXD | `lxc` | `lxc list --format json` answers |
| VirtualBox | `VBoxManage` | `VBoxManage list vms` answers for this account |
| VMware | `vmrun` | `vmrun list` answers |
| Xen | `xl` or `xe` | `xl list` answers |
| TrueNAS | `midclt` | `midclt call vm.query` answers |
| Unmanaged QEMU | `qemu-system-*` processes | never: Bosun did not start them and cannot control them |

On a Proxmox host libvirt is reported as managed by Proxmox; on TrueNAS libvirt and Incus/LXD are reported as managed by
TrueNAS. Those entries are not usable, because the host's own tool owns its VMs.

Every probe is read-only, has a short timeout and never prompts: rights are raised with `sudo -n` only. A backend that is
installed but out of reach says why, for example "libvirt is installed but this account is not in the libvirt group and
has no passwordless sudo".

The scan also records the host's capabilities for later stages: on Linux the OS, KVM (`/dev/kvm`), the CPU's
virtualisation flag, whether the host is itself a VM and the package manager; on Windows the edition, whether Hyper-V is
capable and enabled, and whether virtualisation is enabled in the firmware.

## Using it

The widget starts with **Scan**. The scan runs as a job, writes its result into the widget's settings
(`stores: "config"`), and the widget then shows every backend with its state, version, VM count and note. **Rescan** runs
the same action again.

When the scan finds at least one usable backend, a periodic status check asks only those backends again (with the ids the
scan found) and reports their VM count. It is a `data` source with `when: { "field": "config.vm.usable_count", "gt": 0 }`,
so on a host where the scan found nothing, the poller runs nothing at all. If a usable backend stops answering, the
widget says so and points at **Rescan**; it never rescans on its own.

## Permissions

- `vm.view` (viewer): see the widget and the backends a scan found.
- `vm.scan` (operator): run the scan.

## Files

- `scripts/detect.sh` / `scripts/detect.ps1`: the scan. One JSON object, printed once.
- `scripts/status.sh` / `scripts/status.ps1`: the periodic status of the usable backend ids given as `backends=a,b`.
