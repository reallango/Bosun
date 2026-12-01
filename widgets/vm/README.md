# Virtual Machines

Finds the VM software on a Linux or Windows host, says plainly whether Bosun can use it as the account it logs in
with, lists the virtual machines of the backends it can use, and controls their power. libvirt / KVM, Proxmox VE,
Incus / LXD and VirtualBox on Linux, and Hyper-V and VirtualBox on Windows, are managed; the other backends are
detected and reported.

## What it looks for

| Backend | How it is found | Usable when |
| --- | --- | --- |
| libvirt / KVM | `virsh`, `libvirtd` or `virtqemud` | `virsh -c qemu:///system list --all` answers, directly or with `sudo -n` |
| Proxmox VE | `qm`, `pvesh`, `pveversion` or `/etc/pve` | `qm list` answers, directly or with `sudo -n` (the tools need root) |
| Incus | `incus` | `incus list --format json` answers, directly (the `incus-admin` group) or with `sudo -n` |
| LXD | `lxc` | `lxc list --format json` answers, directly or with `sudo -n` |
| VirtualBox | `VBoxManage` (`/usr/bin/VBoxManage` if not on `PATH`) | `VBoxManage list vms` answers for this account |
| VMware | `vmrun` | `vmrun list` answers |
| Xen | `xl` or `xe` | `xl list` answers |
| TrueNAS | `midclt` | `midclt call vm.query` answers |
| Unmanaged QEMU | `qemu-system-*` processes | never: Bosun did not start them and cannot control them |

On a Proxmox host libvirt is reported as managed by Proxmox; on TrueNAS libvirt and Incus/LXD are reported as managed by
TrueNAS. Those entries are not usable, because the host's own tool owns its VMs.

Every probe is read-only, has a short timeout and never prompts: rights are raised with `sudo -n` only. A backend that is
installed but out of reach says why, for example "libvirt is installed but this account is not in the libvirt group and
has no passwordless sudo" or "Incus is installed but this account cannot list its instances (no socket access and no
passwordless sudo; the incus-admin group gives direct access)". A command that is only an installer stub (Ubuntu's
`/usr/sbin/lxc`, which installs the LXD snap the first time it runs) is never executed, and the real `incus` next to it
is picked. On Windows, WSL is reported as absent unless the account has a distribution registered: the scan reads
`HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss` and never runs `wsl --install` or `wsl --update`.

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

The scan also records how the VM tools are reached (`vm.access`, empty or `sudo`) and passes it to every later script, so
the list and the actions use the same elevation as the scan. A scan saved by an older version of the package has no
`access`; the scripts then fall back to `sudo -n` for a backend that does not answer directly. Nothing ever prompts for
a password.

### The list

One row per VM of the usable backends: `backend`, `id` (see below), `name`, `state` (running, paused, shut off, saved or
other), `vcpus`, `memory_mb`, `disk_gb` (best effort, `null` when the backend does not say), `uptime` (seconds, only
while running), `uptime_text`, `detail_text` (the one line the row shows), `autostart` (`always`, `if-running`, `never`
or `null`), `os` (best effort), `kind` (`vm` or `container`) and `access`.

The row has one compact action menu: the first one or two applicable actions as buttons (Start or Shut down, then
Reboot) and a "more" menu with the rest, at every widget size, so the default size never cuts the actions off.

| Backend | How it is listed |
| --- | --- |
| libvirt / KVM | one `virsh domstats --raw --state --vcpu --balloon --block` for all domains, then one `dominfo` per domain for autostart and one `dumpxml` for the OS |
| Proxmox VE | `pvesh get /nodes/<node>/qemu --output-format json` — **this node's VMs only**, because in a cluster every node would otherwise list every VM — then one `.../qemu/<vmid>/config` per VM for `onboot` and the guest type; `qm list` when `pvesh` is missing |
| Incus / LXD | one `incus list --format json` (the default project), with the CPU and memory limits from `expanded_config` |
| VirtualBox | `VBoxManage list vms`, `list runningvms`, one `showvminfo <uuid> --machinereadable` per VM, and `showhdinfo` per attached disk |
| Hyper-V | one `Get-VM`, `Get-VMHardDiskDrive` and `Get-VHD` for the disks, and `Uptime.TotalSeconds` for the uptime |

Per-backend notes:

- **Proxmox VE** shows QEMU VMs only (LXC containers are out of scope for now). A paused VM is `status: running` with
  `qmpstatus: paused` and is shown as paused. `onboot` is one extra call per VM; after 35 seconds the rest of the list is
  reported without it instead of letting the command be killed. `ostype` is shown as the OS (`l26`, `win11`, ...).
- **Incus / LXD** shows virtual machines and, with **Show containers** on, system containers too (`kind: container`).
  Containers without a `limits.memory` show no memory at all rather than the host's total, and a CPU limit can be a
  number, a range (`0-3`) or a list (`1,3`). `boot.autostart` is read from the expanded config, so a profile can set it.
  Uptime is `null` unless the instance is running, and then only approximate (from `last_used_at`, never from the 1970
  timestamp of an instance that never started). Instances of the default project only.
- **VirtualBox** lists the VMs of the account Bosun logs in as, because VBoxManage only sees that account's VMs; nobody
  else's are listed and nobody else's can be controlled. A saved VM shows as `saved` (Start continues where it stopped).
  On Windows the silent installer does not put `VBoxManage.exe` on `PATH`: the package looks in `%VBOX_MSI_INSTALL_PATH%`
  and under `%ProgramFiles%\Oracle\VirtualBox`. `autostart-enabled` is reported as `always`/`never`, but on Windows it
  only takes effect when the `VBoxAutostartSvc` service is configured. VirtualBox has no graceful reboot: the Reboot
  action is refused with "a graceful reboot is not supported by VirtualBox, use Reset". `startvm --type headless` was
  checked once to keep the VM running after the SSH command ended (Linux and Windows); a full SSH disconnect has not
  been re-tested.
- **Hyper-V** needs an Administrator or the "Hyper-V Administrators" group. `AutomaticStartAction` is reported as it is:
  `Always` is `always`, `StartIfRunning` is `if-running`, `Nothing` is `never`.

### Ids

An id is always passed to the command quoted and never through an eval, and each backend accepts only its own shape:

| Backend | Id | Shape |
| --- | --- | --- |
| libvirt, Hyper-V, VirtualBox | UUID / GUID | `8-4-4-4-12` hex |
| Proxmox VE | VMID | `100`–`999999999` |
| Incus, LXD | instance name | a letter, then letters, digits and `-` (up to 63 characters) |

The manifest declares one anchored pattern that accepts all three shapes, and `control.sh` / `control.ps1` re-check the
shape for the backend before running anything.

### Power actions

| Action | Permission | libvirt | Proxmox | Incus / LXD | VirtualBox | Hyper-V |
| --- | --- | --- | --- | --- | --- | --- |
| Start | `vm.control` | `virsh start` | `qm start` | `incus start` | `startvm <uuid> --type headless` | `Start-VM` |
| Shut down | `vm.control` | `virsh shutdown` | `qm shutdown --timeout 60` | `incus stop` | `controlvm acpipowerbutton` | `Stop-VM -Force` |
| Reboot | `vm.control` | `virsh reboot` | `qm reboot` | `incus restart` | refused | `Restart-VM -Type Reboot -Force` |
| Suspend | `vm.control` | `virsh suspend` | `qm suspend` | `incus pause` | `controlvm pause` | `Suspend-VM` |
| Resume | `vm.control` | `virsh resume` | `qm resume` | `incus resume` | `controlvm resume` | `Resume-VM` |
| Force off | `vm.force` | `virsh destroy` | `qm stop` | `incus stop --force` | `controlvm poweroff` | `Stop-VM -TurnOff` |
| Reset | `vm.force` | `virsh reset` | `qm reset` | `incus restart --force` | `controlvm reset` | `Restart-VM -Force` |

Every action passes the row's `backend` (a fixed list), its `id` and `access`, declares
`target: { "kind": "vm", "param": "id" }`, is audited like any other action, and refreshes the list when it succeeds.
A script that fails prints `ERROR: <why>` and exits non-zero, and the widget shows that line as a failure toast.

A graceful shutdown takes as long as the guest needs, so the action returns as soon as the request is made and the list
is refreshed; the VM stays "running" until the guest has stopped.

## Permissions

- `vm.view` (viewer): see the widget, the backends a scan found and the VMs it lists.
- `vm.scan` (operator): run the scan.
- `vm.control` (operator): start, shut down, reboot, suspend and resume.
- `vm.force` (admin): force a VM off and reset it, which can lose unsaved data inside the guest.

## Files

The Linux scripts share `scripts/lib/common.sh` (JSON and number helpers, state and autostart normalisation) and one
fragment per backend, inserted at the top of each script by the manifest's `include`:

- `scripts/lib/libvirt.sh`, `scripts/lib/proxmox.sh`, `scripts/lib/incus.sh`, `scripts/lib/vbox.sh`
- `scripts/lib/hyperv.ps1`, `scripts/lib/vbox.ps1`

- `scripts/detect.sh` / `scripts/detect.ps1`: the scan. One JSON object, printed once.
- `scripts/vms.sh` / `scripts/vms.ps1`: the list of the usable backend ids given as `backends=a,b`, with `access` and
  `show_containers`. One JSON object with `vms`, `running_vms`, the per-backend status and the missing ones.
- `scripts/control.sh` / `scripts/control.ps1`: one power action (`backend`, `id`, `op`, `access`). Prints `DONE …` or
  `ERROR: …` and exits non-zero.

`show_containers` (a widget setting, off by default) is the only new setting; every other parameter has a default, so a
widget saved by 0.2.0 keeps working without a rescan.

Bosun sends a short PowerShell script as a plain `-EncodedCommand`, but a longer one as gzip + base64 + `iex`, which
Microsoft Defender on hosts with old definitions flags (`Behavior:Win32/PShellCobStager.A`). The three Windows scripts
grew past the plain limit when the two backend fragments were added, so they use the compressed form; a test asserts
that each still fits `cmd.exe`'s 8191-character command line. Sending Windows scripts on stdin (no command-line limit at
all) is a core follow-up; it is not VM-specific.
