# Virtual Machines

Finds the VM software on a Linux or Windows host, says plainly whether Bosun can use it as the account it logs in
with, lists the virtual machines of the backends it can use, and controls their power. libvirt / KVM on Linux and
Hyper-V on Windows are managed today; the other backends are detected and reported.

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
has no passwordless sudo". A command that is only an installer stub (Ubuntu's `/usr/sbin/lxc`, which installs the LXD
snap the first time it runs) is never executed. On Windows, WSL is reported as absent unless the account has a
distribution registered: the scan reads `HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss` and never runs
`wsl --install` or `wsl --update`.

The scan also records the host's capabilities for later stages: on Linux the OS, KVM (`/dev/kvm`), the CPU's
virtualisation flag, whether the host is itself a VM and the package manager; on Windows the edition, whether Hyper-V is
capable and enabled, and whether virtualisation is enabled in the firmware.

## Using it

The widget starts with **Scan**. The scan runs as a job, writes its result into the widget's settings
(`stores: "config"`), and the widget then shows every backend with its state, version, VM count and note. Once a scan
exists the button reads **Rescan**; the scan section stays reachable (collapsed) with the reasons and that button.

When the scan finds at least one usable backend, a periodic list asks only those backends (with the ids the scan found)
and returns one row per VM. It is a `data` source with `when: { "field": "config.vm.usable_count", "gt": 0 }`, so on a
host where the scan found nothing, the poller runs nothing at all. If a usable backend stops answering, the widget says
so and points at **Rescan**; it never rescans on its own.

The scan also records how libvirt is reached (`vm.access`, empty or `sudo`) and passes it to every later script, so the
list and the actions use the same elevation as the scan. Nothing ever prompts for a password.

### The list

One table with every VM of the usable backends: `backend`, `id` (the libvirt domain UUID or the Hyper-V VMId), `name`,
`state` (running, shut off, paused, saved or other), `vcpus`, `memory_mb`, `disk_gb` (the sum of the disk capacities,
best effort), `uptime` (seconds, only while running), `autostart`, `os` (best effort: libvirt's `libosinfo` metadata,
the Hyper-V guest OS when the integration service reports it) and `access`.

libvirt is listed with one `virsh domstats --raw --state --vcpu --balloon --block` call for all domains, then one
`dominfo` per domain for autostart and one `dumpxml` for the OS; Hyper-V with one `Get-VM` call, `Get-VMHardDiskDrive`
and `Get-VHD` for the disks, and `Uptime.TotalSeconds` for the uptime. Both finish well inside the 60-second command
limit.

There are two looks: **Table** (the full list, with a "running / total" line per backend) and **Dashboard** (counts
plus the running VMs).

### Power actions

| Action | Permission | Runs | Offered when |
| --- | --- | --- | --- |
| Start | `vm.control` | `virsh start` / `Start-VM` | shut off, saved, other |
| Shut down | `vm.control` | `virsh shutdown` / `Stop-VM` | running (confirmation) |
| Reboot | `vm.control` | `virsh reboot` / `Restart-VM -Force` | running (confirmation) |
| Suspend | `vm.control` | `virsh suspend` / `Suspend-VM` | running |
| Resume | `vm.control` | `virsh resume` / `Resume-VM` | paused |
| Force off | `vm.force` | `virsh destroy` / `Stop-VM -TurnOff` | not shut off (confirmation) |
| Reset | `vm.force` | `virsh reset` / `Restart-VM -Force` | running (confirmation) |

Every action passes the row's `backend` (a fixed list of `libvirt` and `hyperv`), its `id` (a UUID/GUID only, so a name
can never reach a command line) and `access`, declares `target: { "kind": "vm", "param": "id" }`, is audited like any
other action, and refreshes the list when it succeeds.

A graceful shutdown takes as long as the guest needs, so the action returns as soon as the request is made and the list
is refreshed; the VM stays "running" until the guest has stopped.

## Permissions

- `vm.view` (viewer): see the widget, the backends a scan found and the VMs it lists.
- `vm.scan` (operator): run the scan.
- `vm.control` (operator): start, shut down, reboot, suspend and resume.
- `vm.force` (admin): force a VM off and reset it, which can lose unsaved data inside the guest.

## Files

- `scripts/detect.sh` / `scripts/detect.ps1`: the scan. One JSON object, printed once.
- `scripts/vms.sh` / `scripts/vms.ps1`: the list of the usable backend ids given as `backends=a,b`, with `access` for
  libvirt. One JSON object with `vms`, `running_vms`, the per-backend status and the missing ones.
- `scripts/control.sh` / `scripts/control.ps1`: one power action (`backend`, `id`, `op`, `access`). Prints `DONE …` or
  `ERROR: …`.

The PowerShell scripts are kept short on purpose: Bosun sends a short script as a plain `-EncodedCommand`, but a longer
one as gzip + base64 + `iex`, which Microsoft Defender on hosts with old definitions flags
(`Behavior:Win32/PShellCobStager.A`). A test asserts that every `.ps1` in this package stays under that limit.
