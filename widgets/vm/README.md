# Virtual Machines

Finds the VM software on a Linux or Windows host, says plainly whether Bosun can use it as the account it logs in
with, lists the virtual machines of the backends it can use, controls their power, creates VMs from an ISO or a cloud image,
takes and restores snapshots, deletes them, opens a graphical console (libvirt/VNC and Hyper-V snapshot), and gathers
all of it on a Manage page. **libvirt / KVM on Linux and Hyper-V on Windows are supported**; the other VM software a
host runs is detected and reported with the reason, but not listed or controlled yet.

## What it looks for

| Backend | How it is found | Supported |
| --- | --- | --- |
| libvirt / KVM | `virsh`, `libvirtd` or `virtqemud` | yes: usable when `virsh -c qemu:///system list --all` answers, directly or with `sudo -n` |
| Hyper-V | `Get-VM`, the `vmms` service | yes: usable when `Get-VM` answers for this account |
| Proxmox VE | `qm`, `pvesh`, `pveversion` or `/etc/pve` | detected only |
| Incus | `incus` | detected only |
| LXD | `lxc` | detected only |
| VirtualBox | `VBoxManage` (Linux), `VBoxManage.exe` (Windows) | detected only |
| VMware | `vmrun` | detected only |
| Xen | `xl` or `xe` | detected only |
| TrueNAS | `midclt` | detected only |
| WSL (Windows) | a registered distribution in the registry | detected only |
| Unmanaged QEMU | stand-alone `qemu-system-*` processes | never: Bosun did not start them and cannot control them |

A backend that is only detected is reported as `installed: true`, `usable: false` and the note "… was detected, not
supported yet". A detected backend is never asked to list or change anything, so no poll and no action ever runs on it.
The other VM software a host runs (Proxmox VE, Incus/LXD, VirtualBox, VMware, Xen, TrueNAS, WSL) is parked for a later
stage; the live captures taken from those hosts are kept in `src/lib/widgets/__fixtures__/vm/` for that phase.

On a Proxmox host libvirt is reported as managed by Proxmox; on TrueNAS libvirt and Incus/LXD are reported as managed by
TrueNAS. Those entries are not usable either, because the host's own tool owns its VMs.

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

When the scan finds a usable backend, a periodic list asks only those backends (with the ids the scan found) and
returns one row per VM. It is a `data` source with `when: { "field": "config.vm.usable_count", "gt": 0 }`, so on a host
where the scan found nothing, the poller runs nothing at all. If a usable backend stops answering, the widget says so
and points at **Rescan**; it never rescans on its own. On Windows the periodic list first checks `vmms` and `Get-VM`:
a missing or stopped service, or a failing `Get-VM`, reports Hyper-V as not answering, so the same notice replaces the
last VM list instead of leaving it on screen as if it were live.

The scan also records how the VM tools are reached (`vm.access`, empty or `sudo`) and passes it to every later script, so
the list and the actions use the same elevation as the scan. A scan saved by an older version of the package has no
`access`; the list then falls back to `sudo -n` when plain `virsh` does not answer. Nothing ever prompts for a password.

### Install a VM solution

When the saved scan found no usable backend, the widget offers to install one. The list is deliberately short:

| Host | What Bosun installs | How |
| --- | --- | --- |
| Debian / Ubuntu with `/dev/kvm` and `vmx`/`svm` | libvirt / KVM | `apt-get install --no-install-recommends qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients virtinst ovmf swtpm genisoimage` |
| Windows Server | Hyper-V | `Install-WindowsFeature Hyper-V -IncludeManagementTools` |
| Windows Pro / Enterprise / Education | Hyper-V | `Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart` |

Bosun does not offer to install Incus, Proxmox VE, TrueNAS, VirtualBox or any other hypervisor. Windows Home, a Linux
that is not Debian/Ubuntu, and a Linux host without hardware virtualisation get no install button: the widget explains
that Bosun can install libvirt on Debian/Ubuntu and Hyper-V on Windows Pro/Server, names the host it found, and stops.

The offer is computed by the scan from the capability fields it already stores (`kvm`, `cpu_virt`, `nested`, `is_vm`,
the distribution, the Windows edition, `hyperv_capable`, `hyperv_enabled` and `HypervisorPresent`) and saved as
`vm.install` with `offer`, `target`, `reason`, `blocker`, `summary`, `message`, `warning` and `bosun_host`. A blocker
shows the reason and no button, for example "virtualization is off in the BIOS, or this host is a VM without nested
virtualization", Windows Home, or a PC whose firmware cannot run Hyper-V. The confirm dialog lists exactly what the
summary says will be installed or changed, plus the apt warning when the simulation would touch a core package.

The install is a **widget job** (not a 60-second command), needs `vm.install`, and streams a `[step]` line for each
change. A failure ends the job as failed with its `ERROR:` line. The install script scans the host again at the end and
prints the new scan, so the widget updates in the same job.

**libvirt (Debian / Ubuntu apt).** The scan runs `apt-get -s install …` (a simulation, nothing is changed) and parses
it, so the confirm dialog can show what will happen. The install job runs the same simulation again, and once more
after `apt-get update` so the warning reflects the refreshed package lists, and shows the warning in its steps. When the simulation would upgrade or remove a core package (`systemd`, `udev`, `libc6`,
`linux-image*`, `docker*`, `containerd*`, `iptables`/`nftables`/`firewalld`/`ufw`), the warning names each package and
version, lists removals first, and says what the change can mean:

- a Docker or containerd change restarts running containers, including any Bosun runs;
- a systemd change re-executes the service manager and restarts its units;
- a libc6 change can require services to restart;
- a kernel change only takes effect after a reboot;
- a firewall change can briefly interrupt network rules.

The warning is stronger when the host runs Bosun itself, because the install can restart Bosun and the page can drop
out until it is back. It is a warning, not a refusal: the owner can still proceed, and the job installs what apt wants.
There is no automatic `systemd-container` pin and no refusal on core changes. The simulation is only to show what will
happen; if it cannot run, the job says so and continues.

It never runs `apt upgrade` or `apt full-upgrade`, sets `DEBIAN_FRONTEND=noninteractive`, runs `apt-get update` first,
and waits for the dpkg lock (30 × 4 s) with a clear error if it never clears. After the packages it adds the SSH
account to the `libvirt` and `kvm` groups (when the groups exist), enables and starts `libvirtd` (or starts the modular
`virtqemud.socket` when that is the unit the host has), and leaves libvirt's `default` NAT network inactive and not
autostarted: it adds firewall rules next to Docker's. The result says how to enable it later
(`virsh net-start default` and `virsh net-autostart default`).

Group membership only applies to a new SSH session. The install verifies the result with the same elevation as the scan
(`sudo -n` when the account is not root) and says plainly whether the account can use libvirt now or must reconnect and
press **Rescan**.

**Hyper-V (Windows).** The script chooses the Server role command or the client optional-feature command from the
edition the scan found. A feature install can outlive the SSH session (OpenSSH kills its children), so the script writes
a small PowerShell installer and runs it as a SYSTEM scheduled task named `BosunVMInstall`, then polls its state and its
`%ProgramData%\Bosun\vm-install-result.json` log. A later install follows the same task if it is still running.

Hyper-V always needs a restart. The job ends with **Restart required**, sets `vm.restart_required`, and the widget offers
the existing host `power` restart action with its own confirmation. Bosun never restarts automatically. After the
reboot, **Rescan** must find `vmms` running and `Get-VM` answering; the scan's `HypervisorPresent` handling is what makes
that detection work on a PC whose firmware flag reads false under a hypervisor.

Running install again on a host that already has the solution is safe: both scripts report that it is already installed
and change nothing.

After a successful install, or while `vm.restart_required` is true, the install section and its button are hidden: the
card shows the result note and, on Windows, the restart notice with **Restart now** and **Rescan**. The result note has
a Dismiss button and is also cleared by the next Rescan, which stores a fresh scan with no install result.

### The list

One row per VM: `backend`, `id` (a UUID/GUID, see below), `name`, `state` (running, paused, shut off, saved or other),
`vcpus`, `memory_mb`, `disk_gb` (best effort, `null` when the backend does not say), `uptime` (seconds, only while
running), `uptime_text`, `detail_text` (the one line the row shows), `autostart` (`always`, `if-running`, `never` or
`null`), `os` (best effort), `kind`, `access`, `dynamic_memory` (Hyper-V's flag, `null` on libvirt), `nics` (the
adapters: `id`, `name`, `mac`, `network` and a display `label`), `nics_text` (one line for the table),
`snapshot_count` and `current_snapshot`. The NIC list is read with `virsh domiflist` on libvirt and
`Get-VMNetworkAdapter` on Hyper-V. The snapshot fields cost one `virsh snapshot-list --name` per libvirt VM (and one
`virsh snapshot-current --name` only when there is a snapshot) or one `Get-VMSnapshot` per Hyper-V VM; they are inside
the same 35-second budget as the other per-domain calls, and stay `null`/empty when that budget is spent.

The row is a list entry with a compact action menu, not one column per action: `row.inline` shows one button at the
smallest widget size, two at the default and medium sizes and four when the widget is large, and the remaining actions
sit in the "more" menu. The package's default size (8×7) never cuts an action off.

| Backend | How it is listed |
| --- | --- |
| libvirt / KVM | one `virsh domstats --raw --state --vcpu --balloon --block` for all domains, then one `dominfo` per domain for autostart, one `dumpxml` for the OS and one `domiflist` for the adapters; uptime from the `qemu-system-*` process start time |
| Hyper-V | one `Get-VM`, `Get-VMHardDiskDrive` and `Get-VHD` for the disks, and `Uptime.TotalSeconds` for the uptime |

Per-backend notes:

- **libvirt** is reached as this account directly or through `sudo -n`, and a domain is always named by its UUID. A
  domain with a managed save is shown as `saved`. `dumpxml --inactive` is only used for the guest OS (from libosinfo
  metadata); the per-domain calls stay inside a 35-second budget so a large host is never killed at the command limit.
- **Hyper-V** needs an Administrator or the "Hyper-V Administrators" group. `AutomaticStartAction` is reported as it is:
  `Start` is `always` (older documentation writes `Always`, which is accepted too), `StartIfRunning` is `if-running`
  and `Nothing` is `never`. A graceful shutdown or reboot needs the guest's shutdown integration service: without it the
  action is refused rather than cutting the VM's power.
- **Unmanaged QEMU** counts only the QEMU processes no manager owns. A QEMU that libvirt started (its command line has
  `-name guest=`), one that Incus or LXD started (its command line points at `/var/lib/incus`, `/run/incus`,
  `/var/lib/lxd` or `/var/snap/lxd`), and one whose parent is `incusd`, `lxd`, `forkexec`, `forkuevent`, `libvirtd` or
  `virtqemud` are all excluded: an Incus VM belongs to the Incus entry the scan reports (detected only for now), not
  to the stand-alone QEMU list.

### Ids

An id is always passed to the command quoted and never through an eval. The only shape accepted is a **UUID / GUID**
(`8-4-4-4-12` hex): a libvirt domain's UUID and a Hyper-V VM's GUID. The manifest declares the anchored pattern, and
`control.sh` / `control.ps1` re-check it before running anything.

### Power actions

| Action | Permission | libvirt / KVM | Hyper-V |
| --- | --- | --- | --- |
| Start | `vm.control` | `virsh start <uuid>` | `Start-VM` |
| Shut down | `vm.control` | `virsh shutdown <uuid>` | `Stop-VM -Force` (refused without the guest shutdown service) |
| Reboot | `vm.control` | `virsh reboot <uuid>` | `Restart-VM -Type Reboot -Force` (same refusal) |
| Suspend | `vm.control` | `virsh suspend <uuid>` | `Suspend-VM` |
| Resume | `vm.control` | `virsh resume <uuid>` | `Resume-VM` |
| Force off | `vm.force` | `virsh destroy <uuid>` | `Stop-VM -TurnOff` |
| Reset | `vm.force` | `virsh reset <uuid>` | `Restart-VM -Force` |

Every action passes the row's `backend` (a fixed list: `libvirt`, `hyperv`), its `id` and `access`, declares
`target: { "kind": "vm", "param": "id" }`, is audited like any other action, and refreshes the list when it succeeds.
Force off and reset ask for confirmation. A script that fails prints `ERROR: <why>` and exits non-zero, and the widget
shows that line as a failure toast.

A graceful shutdown takes as long as the guest needs, so the action returns as soon as the request is made and the list
is refreshed; the VM stays "running" until the guest has stopped.

### Create and delete

Both supported backends create from an ISO; libvirt also creates headless VMs from an official cloud image. Create,
delete and the hardware/network dialog need `vm.manage` (admin, high risk). The create buttons and the row's Delete and
Hardware & network actions appear only when the scan found a usable libvirt or Hyper-V backend; Proxmox, Incus and
VirtualBox stay detect-only. Every create, delete and hardware/network change is audited with the VM name and backend,
never with a password or a key.

**New VM from ISO.** The form asks for a name, vCPUs, static memory (MiB), a thin disk (GB, default 128), an ISO, the OS
type (Windows 11, Windows other, Linux, other), a network (from what the host reports, or none), whether to start it, and
whether to press a key for a Gen2 boot DVD. The key-press option is on for Windows and off for Linux by default.
The ISO list comes from the configured folders: `/var/lib/libvirt/images` and `/var/lib/libvirt/images/iso` on libvirt,
`C:\ISOs` and the Hyper-V default VHD folder on Windows. Any absolute `.iso` path on the host can be typed instead.

- **Hyper-V**: Generation 2, a dynamic VHDX in `<VirtualMachinePath>\<name>\`, static memory,
  `AutomaticCheckpointsEnabled $false`, Secure Boot with `MicrosoftWindows` for Windows and
  `MicrosoftUEFICertificateAuthority` for Linux, a vTPM and key protector for Windows 11, the DVD first in the boot order,
  and an optional virtual switch. With no network chosen, the adapter `New-VM` creates is removed. This exact recipe
  boots Windows 11 Setup. If `Start-VM` fails (for example, not enough memory), the VM is kept and the error names
  Hyper-V's reason instead of deleting it.
- **libvirt**: `virt-install --connect qemu:///system` with `--cdrom`, `--print-xml 1`, a qcow2 disk in the default
  pool, `--osinfo` matching the OS type (`detect=on,require=off`), UEFI (`--boot uefi`), VNC on `127.0.0.1`, a USB
  tablet and a video device, so the existing Console works immediately. Windows 11 adds a TPM
  (`--tpm backend.type=emulator,model=tpm-crb`, swtpm) and secure boot firmware. The libvirt `default` NAT network is
  attached only when the owner picks it. File work in the root-owned pool (`mkdir`, `qemu-img`, the user-data file and
  cleanup) uses `sudo -n` whenever the account is not root and passwordless sudo works, even when virsh is reached
  directly through the libvirt group.
- The row offers **Console** as soon as the VM exists, which is how a Windows install is driven.

**New VM from a cloud image (libvirt).** Ubuntu 24.04 and Debian 12 are downloaded from their official URLs, checked
against the project's sums file (SHA-256 for Ubuntu, SHA-512 for Debian), and cached per host in
`<default pool>/bosun-cloud/`. The form adds a
user name, an SSH public key and/or a password. The password is hashed in core with SHA-512 crypt (widget API level 23's
`hash` parameter) and only the `$6$...` hash reaches cloud-init's `passwd:`; the plain password never reaches the host, a
command line or a job log. The script creates a qcow2 overlay (`qemu-img create -F qcow2 -b <base>`) and runs
`virt-install --import --cloud-init user-data=...`, with qemu-guest-agent for the guest IP. Hyper-V cloud images are the
documented follow-up: they need a VHDX cloud image (or a qemu-img conversion) and a NoCloud seed ISO, so Windows creates
from an ISO for now and the form says so.

**Downloads.** *Download an ISO* takes an https URL, a file name and a required SHA-256 or exact size, and runs as a
detached job (a SYSTEM scheduled task on Windows, `nohup` on Linux) that verifies the file before moving it into place.
*Fetch a cloud image* caches Ubuntu 24.04 or Debian 12 the same way. Both survive the 60-second command limit and report
progress; the ISO list shows the file when its check passes.

**Delete.** The row's **Delete** opens a dialog that requires typing the VM name. It refuses a running, paused or saved
VM unless *Force off first* is ticked. *Also delete its disks* is off by default. libvirt runs `virsh destroy` when
forced, then `virsh undefine --nvram --managed-save [--tpm]`; disks are removed only when asked, only regular files
inside the VM's own folder (<default pool>/<name>), and every other disk is kept and named in the result. Hyper-V
runs `Stop-VM -TurnOff` when forced, then `Remove-VM -Force`; it removes only VHDX files inside
`<VirtualMachinePath>\<name>\` that no other VM uses and that are not differencing disks, then removes the folder when it
is empty. libvirt reports each kept disk's reason: outside the VM folder, not a regular file, not readable, or not
removable.

**Storage and networks.** The forms read the host: libvirt pools and networks (`virsh pool-list`/`net-list --all`) plus
host bridges, Hyper-V switches (`Get-VMSwitch`) and the default VM/VHD paths (`Get-VMHost`). The list is read-only and
has a short timeout.

### Hardware and network of an existing VM

The row's **Hardware & network…** action opens a dialog with the current vCPUs, memory and adapters prefilled. It needs
`vm.manage` (admin, high risk). On Hyper-V, CPU, memory and dynamic-memory changes need the VM powered off; on libvirt
they are written to the configuration and take effect at the next boot. Network changes can be made while it runs,
except that Hyper-V generation 1 VMs can only connect or disconnect an existing adapter while running. Every value is
validated before anything changes, and the action prints one short summary line. The same operation is available to MCP
callers as `vm__settings`.

- **libvirt**: `virsh setvcpus --config --maximum` then `--config`, and `setmaxmem`/`setmem --config`; these apply at
  the next boot, and the result says so when the domain is running. **Add** uses `attach-interface --type network` or
  `--type bridge` with `--model virtio`; **remove** uses `detach-interface`; both add `--live` when the domain is
  running. **Connect** changes the adapter's source with `update-device` when the chosen network differs from its
  current one, preserving its MAC and model; otherwise it sets the link up. **Disconnect** sets the link down. On a
  running domain `domif-setlink` is called once live and once with `--config` (it has no `--live` option); on a shut-off
  domain only `--config` is used.
- **Hyper-V**: `Set-VMProcessor` and `Set-VMMemory` change CPUs and startup memory; dynamic memory is changed with
  `Set-VMMemory -DynamicMemory`. CPU, memory and dynamic memory are refused unless the VM is `Off`. **Add**, **connect**,
  **disconnect** and **remove** use `Add-VMNetworkAdapter`, `Connect-VMNetworkAdapter`,
  `Disconnect-VMNetworkAdapter` and `Remove-VMNetworkAdapter`; add/remove need an `Off` generation 1 VM, while connect
  and disconnect may run. A missing switch is reported with the switches the host does offer.

Adapters are identified by their Hyper-V name or their libvirt MAC address. The network choice comes from the same
inventory the create forms use, so a Hyper-V switch and a libvirt network or bridge are never mixed up.

### Snapshots

Listing snapshots needs `vm.view`. Taking, reverting, renaming and deleting one needs `vm.snapshot` (operator, high
risk, server scope): a revert throws away the VM's current state, which is what the confirmation says. The row's
**Snapshots** action opens a per-VM dialog; the Manage page has a Snapshots tab with every snapshot on the host. The
list is newest first and marks the current snapshot. **Take snapshot**, **Revert to this**, **Delete**, **Delete with
children** and **Rename…** are row actions, so a revert is one click plus its confirmation. The same operations are
MCP tools (`vm__snapshot_create`, `vm__snapshot_revert`, `vm__snapshot_delete`, `vm__snapshot_rename` and
`vm__checkpoint_settings`) and the read-only dataset is `vm__snapshots`.

**Creating.** The name defaults to `bosun-YYYYMMDD-HHMMSS`; the optional description and the memory flag are stored.
Memory defaults to on for a running or paused VM and is ignored for a stopped one. `keep_last` (1-50, empty keeps all)
removes the oldest snapshots **Bosun created for this VM** after the new one exists. Bosun marks its own snapshots with
a `bosun: ` description prefix on libvirt and a per-VM id list under `%ProgramData%\Bosun\vm-snapshots\` on Hyper-V; a
snapshot without the mark is never deleted automatically. The marker is written even when the description is empty.
Retention never removes the new or current snapshot, and `keep_last=N` counts the new snapshot: Hyper-V removes
older checkpoints until N Bosun checkpoints remain in total, and libvirt stops at N Bosun snapshots. It may remove a
parent and keep its children: libvirt reparents the children of an internal snapshot (and of an external snapshot with
one child), and Hyper-V merges a parent into its child when `Remove-VMSnapshot` is called without
`-IncludeAllChildSnapshots`.

**libvirt.** Every VM this package creates is UEFI with pflash firmware and qcow2 disks. A UEFI/pflash VM, or a VM
that already has an external snapshot, **always** uses the external form, including while it is off: libvirt does not
support mixing internal and external snapshots on one VM, and a VM that already has internal snapshots gets a clear
refusal instead of an external snapshot that would mix the two. Otherwise Bosun first tries an internal snapshot
(`virsh snapshot-create-as`, with `--disk-only` and `--diskspec …snapshot=internal` when memory is not wanted) and
falls back to an **external** one when libvirt refuses it: one overlay next to each disk
(`<disk>.<name>.qcow2`), with `--disk-only --atomic` when memory is not wanted or
`--memspec file=<disk>.<name>.mem,snapshot=external` when it is. A raw disk cannot hold an internal snapshot, so it
always gets the external form and the result says so.
The result line names the form that was used. External snapshots need libvirt 9.9 to revert and 9.0 to delete; Bosun
reads `virsh --version` first and refuses with the version it found instead of failing obscurely. A disk-only external
snapshot of a running VM is stored by libvirt as `disk-snapshot`, which libvirt cannot revert; Bosun refuses that
combination before creating it, marks existing rows as not revertible with the reason, and `snapshot_revert` refuses
them with the same explanation.

Deleting an external snapshot is the part libvirt 10.0 does not make safe by itself: `snapshot-delete` blockcommits
the snapshot into its parent, and a snapshot that is current, or is a parent of the current snapshot, can take a file
the active disk or a later snapshot still needs. Bosun therefore refuses an external delete unless it is a
**non-current leaf**, or a **non-current parent with exactly one child that is not an ancestor of the current
snapshot**. It refuses the current external snapshot outright, even when it is a leaf, and refuses any snapshot whose
overlay is the active disk or a backing file of a remaining snapshot. The `<disks>` overlay a snapshot records is
the changes made *after* it, and libvirt may discard that file when the VM is reverted away, so a missing overlay is
not a failure. Before deleting, Bosun computes the expected files, deletes, and then verifies the active disk and each
remaining snapshot's saved `<domain>` disk source with `qemu-img info --backing-chain -U`; if the chain cannot be
resolved it refuses and reports why. Paths are compared whole, not by prefix, because overlay names nest. `qemu-img`
is therefore required for external deletion, and the check is repeated for `children`/tree deletion before the first
delete.
Without `children`, an internal snapshot is deleted and its later snapshots are kept: libvirt reparents them, and an
external snapshot with more than one child is refused with that reason. With `children` every descendant is removed
deepest first (never `--children`, which external snapshots reject), so a chain is never left half-merged. Retention
uses the same safety check and skips a snapshot it cannot delete safely, with a note in the create result.

Renaming uses `snapshot-dumpxml` plus `snapshot-create --redefine` (what `snapshot-edit --rename` does), then removes
the old metadata with `snapshot-delete --metadata` and redefines each direct child with its parent name. The parent
parser accepts the multi-line `<parent><name>…</name></parent>` form real virsh writes, not only the compact one, so a
child is not left pointing at the old name. Revert passes `--force`, optionally `--running` or `--paused`, and for
`off` destroys the domain after the revert; if libvirt reports an NVRAM mismatch the revert is retried once with
`--reset-nvram`. A failed command prints libvirt's own error text.

**Hyper-V.** Checkpoints use `Checkpoint-VM`, `Get-VMSnapshot`, `Restore-VMSnapshot`, `Remove-VMSnapshot`
(`-IncludeAllChildSnapshots` when children are chosen) and `Rename-VMSnapshot`. Deleting a checkpoint without
`children` keeps the later checkpoints: Hyper-V merges the checkpoint into its child. A **Standard** checkpoint includes
memory; **Production** and **ProductionOnly** do not, and the row's `has_memory` reflects that. The description is
written to the checkpoint's Notes where the host allows it (the CIM `Msvm_VirtualSystemSettingData`), with the same
`bosun: ` marker, and read back with the marker removed. A Standard checkpoint of a VM that was Off has no memory
state, so `has_memory` also checks the checkpoint's state. A VM whose checkpoint type is `Disabled` is reported in the
list and the create action refuses with that reason. **Checkpoint settings** (shown only for Hyper-V rows, using the
hidden `backend` field) changes the checkpoint type and automatic checkpoints with `Set-VM`; the page also notices a
`Disabled` VM. `state` comes from the checkpoint's `State` when the host provides it, otherwise it is empty; `kind` is
the checkpoint type.

**Dataset.** `snapshots` is on demand, not polled: the per-VM dialog and the Manage page load it. Its arguments are
`backend`, `id` (one VM; empty lists every VM of the usable backends), `backends` and `access`. Rows carry `backend`,
`access`, `vm_id`, `vm_name`, `vm_state`, `name`, `id`, `description`, `created_at` (RFC 3339), `parent`,
`is_current`, `has_memory`, `state` (running/paused/off/disk only (running)/unknown at snapshot time), `kind`
(internal/external or the Hyper-V checkpoint type), `size_gb` when the external file is readable, `created_by_bosun`,
`revertible`/`revert_text` (false for a libvirt `disk-snapshot` row), and the display helpers `current_text`,
`memory_text`, `created_by_text`. The list is read with one `snapshot-list --name` per VM plus one
`snapshot-info`/`snapshot-dumpxml` per snapshot (the parent comes from `snapshot-dumpxml`, because real virsh rejects
`--name` together with `--tree`); it is not part of the periodic `vms` poll.

### Manage page

The package's menu has **Manage**, a `page` screen titled "Virtual machines on {server.name}". It is additive: the
existing list, dashboard look and dialogs keep working. It loads `vms`, `inventory` and `snapshots` once, shows a job
progress line, and has six tabs:

- **Overview**: running/total VMs, usable backends, snapshots and ISOs; the scan time, access and host; notices for a
  host that was never scanned, a scan that found no usable backend, a pending Hyper-V restart, a snapshot-list note,
  VMs without a console, Hyper-V VMs with checkpoints disabled, and a host scanned by an older package that cannot
  say whether creating VMs is possible; buttons for **New VM from ISO**, **New VM from cloud image**, **Download an
  ISO**, **Fetch a cloud image**, **Scan** and **Rescan**, plus the install offer.
- **Virtual machines**: the full table (state, CPUs, memory, disk, uptime, NICs, snapshot count, current snapshot)
  with every per-VM action: power, force, console, Hardware & network, Snapshots and Delete.
- **Snapshots**: every snapshot of the usable backends, grouped by VM in one table, with the same Revert, Delete,
  Delete with children and Rename actions. Taking a snapshot stays in the per-VM dialog, which has the create form.
- **Images**: the ISOs and cached cloud images from `inventory`, with the download/fetch buttons. Deleting an ISO file
  is deliberately not offered; remove it on the host.
- **Networks** (tab id `networks`): read-only, exactly what `inventory` already reports (libvirt networks, host bridges,
  Hyper-V switches). Full host network management is a separate task and will extend this tab.
- **Backend**: the scan result table, install offer, restart notice, Scan/Rescan and access mode.

### Limitations

- **External libvirt snapshots need recent libvirt.** Revert needs 9.9 and delete needs 9.0; older hosts get a clear
  message and can still take internal snapshots where libvirt allows them. Raw disks always need the external form.
- **A disk-only external snapshot of a running VM cannot be reverted.** libvirt stores it as `disk-snapshot` and
  refuses to revert that state; Bosun refuses to create it and marks existing rows as not revertible. Take the
  snapshot with memory, or shut the VM down first.
- **Snapshot retention leaves a parent's children in place.** An external snapshot with more than one child, or a
  mixed internal/external chain, cannot be pruned alone; Bosun reports that instead of deleting the children.
- **Hyper-V descriptions are best effort.** Hyper-V has no `Set-VMSnapshot`; the Notes update uses the CIM setting
  object and is ignored when the host refuses it. The marker list still identifies Bosun's checkpoints for retention.
- **Hyper-V parameters are on the command line.** Windows has no stdin channel for a package script today, so every
  parameter travels in the PowerShell command text, which a local administrator can see in the process list and in
  process-creation audit logs when those are enabled. That includes the cloud-init password *hash* and console key
  sequences. libvirt sends `text` parameters on stdin instead. A Windows stdin transport (PR #132) would close this gap.
- **`create_cloud.password` is still a plain tool argument.** An AI that calls the action therefore puts the password
  in its conversation. The follow-up is to accept a `secret:<name>` handle and resolve it with `resolveSecretRef`
  (PR #144) as an approved sink whose output is only the SHA-512 crypt hash.

### Graphical console

A running (or paused) VM shows **Console** when its backend offers a display. The button opens
`/display/<sessionId>` in a new tab. The page is served by Bosun and uses only Bosun's own API, so it works behind a
reverse proxy (the URL keeps the base path; the VNC WebSocket uses `wss` under https). Each session is short-lived,
bound to the person who opened it, and audit-logged; Reconnect asks for a fresh session.

**libvirt / VNC.** The page bundles noVNC (MPL-2.0) with a scale-to-fit screen, fullscreen, Ctrl+Alt+Del, "paste text",
connection status and Reconnect. Its WebSocket goes to Bosun's ws-server, which bridges it to
`127.0.0.1:<vnc port>` on the VM host over the SSH connection Bosun already has: no new port and no CDN. A VNC session
is single-use: the bridge claims it, so a second WebSocket for the same id is refused.

Many libvirt domains have no VNC display. The row then shows **Enable console** (`vm.control`, with a confirmation):
it adds `<graphics type='vnc' listen='127.0.0.1' autoport='yes'/>`, a video device if missing, and a USB tablet (an
absolute pointer, so clicks land on the right spot) to the persistent definition. The change takes effect after the next
full power off and start, **not** after a reboot. The VM package only prints the endpoint
(`virsh domdisplay --type vnc <uuid>` gives the display number; the live `dumpxml` `port` is the TCP port, with 5900 +
the display number as the fallback; `--security-info` supplies a VNC password when permitted).

If VNC listens on a non-local address, the console still connects through `127.0.0.1` and the page shows a warning:
the console is reachable from the network.

**Hyper-V (snapshot).** Hyper-V has no VNC, so there is no Enable console step. `display.ps1` prints
`protocol=snapshot`, `provider=hyperv` and the VM name; core polls `console-screenshot.ps1` (a `GetVirtualSystemThumbnailImage`
frame at the VM's native resolution, capped at 1280 wide and ~1.5 MP so it fits the script output limit) and sends input through `console-input.ps1`. The browser page
shows the frame as an image (about 1-2 frames per second, adaptive and paused when the tab is hidden), maps clicks and
scrolls to guest coordinates, has a text box + **Send text**, a **Keyboard capture** mode that batches printable
characters into ordered VK `keyseq` calls (and sends non-printing keys/modifiers as VK down/up), and the same toolbar
(Ctrl+Alt+Del, Paste text, Fullscreen, Reconnect). `display_type`, **Send text** and **Paste text** map US-layout
characters to VK events with Shift around upper case and shifted symbols; TypeText is not used because it corrupts
lower-case text. A paused VM shows
its frozen frame; input is refused until it is resumed.

Keyboard input uses `Msvm_Keyboard` (`PressKey`/`ReleaseKey`/`TypeKey` for VK codes, `TypeCtrlAltDel`). Mouse input
uses `Msvm_SyntheticMouse` (`SetAbsolutePosition`, `ClickButton`, `SetScrollPosition`; scroll deltas are Windows wheel
units, 120 per notch). Before the guest OS loads Hyper-V's mouse driver (for example on the UEFI Boot Summary screen)
the mouse methods return 32768/32775; the console then says the mouse is not available yet and to use the keyboard
(Enter, Tab) for now. A key that returns 32775 (or the firmware's CIM "Generic failure") while the VM is restarting
is retried three times 300 ms apart, then reported as "The VM is restarting; try again in a moment." The MCP
`display_key` tool and the snapshot driver route `ctrl+alt+delete`/`ctrl+alt+del` to `TypeCtrlAltDel`; its CIM
"Generic failure" on the firmware screen is reported as "Ctrl+Alt+Del sent; the firmware may restart the VM." because
the reset is still sent.
The first thumbnail request can return 32775 while the guest's video device is still starting; the script and core
retry briefly before reporting that.

The display action kind, the session, the page, the bridge, the RFB client, the snapshot frame decoder and the six MCP
tools (`display_screenshot`, `display_click`, `display_move`, `display_scroll`, `display_type`, `display_key`) are core
(widget API level 22). Another package can offer a VNC display (level 21) or a snapshot provider (level 22) the same
way. For MCP, the same tools work for either provider; `display_screenshot` returns a PNG, coordinates are in that
image, and `display_type` sends text through the provider (VNC sends keysyms; Hyper-V maps the text to ordered VK
`keyseq` events).

The same display is available to an AI through the core MCP tools `display_screenshot`, `display_click`, `display_move`,
`display_scroll`, `display_type` and `display_key` (they take the display session id, or `server_id` + `vm_id`). Each
tool says to take a screenshot first and another after the action. Input actions are audited with their coordinates;
typed text is audited by its length only, never its content. Raw keyboard capture never writes key codes: key-downs are
counted per session and one `display.input` row ("keyboard: N keys") is written on close/expiry or once a minute. A
single printable `display_key` is logged as "key 1 character"; named combinations keep their names.

### MCP datasets

The package exposes two read-only MCP datasets. `vm__vms` (`vm.view`) runs the same `vms` script and returns the same
row shape as the widget list; its `backends` argument is the scan's `usable_csv` (for example `hyperv` or `libvirt`) and
`access` is optional. `vm__snapshots` (`vm.view`) runs the `snapshots` script for one VM (`backend`, `id`) or for the
usable backends (`backends`); it is on demand, never polled. Datasets cannot read stored widget settings, so the MCP
caller passes the scan result explicitly after `vm__scan`; the tool is not a hidden second scanner. A stored `scan`
dataset is not possible with the current dataset runtime: a dataset script only receives its declared parameters, so it
would either rerun `detect` (a scan, not the stored result) or collide with the existing `vm__scan` action.

Every action is also a tool named `vm__<action>`. The snapshot tools are `vm__snapshot_create`, `vm__snapshot_revert`,
`vm__snapshot_delete`, `vm__snapshot_rename` and `vm__checkpoint_settings`; each takes `backend` and `id` (the VM), and
the script parameters documented above. A tool call is audited like the button, and a revert or delete still needs its
confirmation flag when the MCP caller asks for one.

## Permissions

- `vm.view` (viewer): see the widget, the backends a scan found and the VMs it lists.
- `vm.scan` (operator): run the scan.
- `vm.control` (operator): start, shut down, reboot, suspend and resume.
- `vm.force` (admin): force a VM off and reset it, which can lose unsaved data inside the guest.
- `vm.snapshot` (operator, high risk): take, revert, rename and delete VM snapshots. A revert discards the VM's current
  state. Listing snapshots only needs `vm.view`.
- `vm.install` (admin): install libvirt/KVM on Debian/Ubuntu or Hyper-V on Windows Pro/Server. It runs as root or
  SYSTEM and changes the host.
- `vm.console` (operator, high risk): open a VM's graphical console and, through MCP, click and type inside the guest. It is
  as powerful as control of the VM. Sessions are bound to the user, expire, close with the tab, and are audited.
- `vm.manage` (admin, high risk): create a VM from an ISO or a cloud image, and delete a VM and (when asked) its disks.

## Tests

The shell tests in `src/lib/widgets/vm-package.test.ts` set `BOSUN_TEST_ROOT` to a temporary root with a Debian
`/etc/os-release`, `/dev/kvm`, a `vmx` flag in `/proc/cpuinfo` and `/run/systemd/system`, and stub the host tools on
`PATH` (`apt-get`, `dpkg`, `virsh`, `systemctl`, `id`, `getent`, `usermod`, `sudo`, `ps`, `systemd-detect-virt`,
`docker`, `podman`). The scripts never read the machine running the tests, so the same suite passes on the Alpine image
build. The snapshot tests use a stateful `virsh` stub whose snapshot list, info and dumpxml reflect deletes, so the
retention, deepest-first delete and rename tests exercise the real control flow; the Hyper-V checkpoint scripts are
checked for the cmdlets and rules they must contain (no PowerShell host is needed).

## Files

The scripts share `scripts/lib/common.sh` (number and text helpers, state normalisation, the row builder), one fragment
per supported backend, and the scan/install fragments, inserted at the top of each script by the manifest's `include`:

- `scripts/lib/libvirt.sh`, `scripts/lib/libvirt_manage.sh` (create/delete/inventory helpers)
- `scripts/lib/snapshot.sh`: the libvirt snapshot helpers (tree, internal/external create, version checks, delete,
  rename/redefine, retention), included by `snapshots.sh` and the `snapshot-*.sh` scripts
- `scripts/lib/hyperv.ps1`, `scripts/lib/hyperv_detect.ps1`, `scripts/lib/hyperv_snapshots.ps1` (the Hyper-V checkpoint
  helpers and the Bosun marker list)
- `scripts/lib/scan.sh` / `scripts/lib/scan.ps1`: the scan itself and the install offer, shared by detect and install
- `scripts/lib/apt_install.sh`: the apt simulation parser and warning, Bosun-host check, lock wait and non-interactive runner
- `scripts/lib/hyperv_console.ps1` (only the Hyper-V console helpers; included by `display.ps1`,
  `console-screenshot.ps1` and `console-input.ps1`, not by the scan/list/control scripts)
- `scripts/lib/download.sh`: the detached download worker and its progress follower, shared by `download-iso.sh` and
  `fetch-image.sh`

- `scripts/detect.sh` / `scripts/detect.ps1`: the scan. One JSON object, printed once.
- `scripts/display.sh` / `scripts/display.ps1`: the console endpoint. Linux prints the libvirt VNC endpoint; Windows
  prints `protocol=snapshot` for the Hyper-V provider.
- `scripts/console-screenshot.ps1`: one Hyper-V frame as RGB565 (base64) for the snapshot console.
- `scripts/inventory.sh` / `inventory.ps1`: the ISO folders, networks, pools and switches the create forms read.
- `scripts/create-iso.sh` / `create-iso.ps1`, `scripts/create-cloud.sh` / `create-cloud.ps1`: create.
- `scripts/delete-vm.sh` / `delete-vm.ps1`: delete, with the typed-name and disk-safety rules.
- `scripts/download-iso.sh` / `download-iso.ps1`, `scripts/fetch-image.sh` / `fetch-image.ps1`: checksum-checked
  downloads; `scripts/install-swtpm.sh` installs the Windows 11 TPM on libvirt.
- `scripts/console-input.ps1`: one Hyper-V pointer event or VK `keyseq` batch for the snapshot console.
- `scripts/vms.sh` / `scripts/vms.ps1`: the list of the usable backend ids given as `backends=a,b` and `access`. One JSON
  object with `vms`, `running_vms`, the per-backend status and the missing ones.
- `scripts/snapshots.sh` / `scripts/snapshots.ps1`: the snapshot list for one VM (`backend`, `id`) or the usable
  backends. One JSON object with `vm`, `vms`, `rows` and `note`.
- `scripts/snapshot-create.sh` / `snapshot-create.ps1`, `snapshot-revert.sh` / `snapshot-revert.ps1`,
  `snapshot-delete.sh` / `snapshot-delete.ps1`, `snapshot-rename.sh` / `snapshot-rename.ps1` and
  `checkpoint-settings.sh` / `checkpoint-settings.ps1`: one snapshot operation, with the same `DONE …` / `ERROR: …`
  convention as the power actions. `checkpoint-settings.sh` is only the "Hyper-V only" message; the action is hidden for
  libvirt.
- `scripts/control.sh` / `scripts/control.ps1`: one power action (`backend`, `id`, `op`, `access`). Prints `DONE …` or
  `ERROR: …` and exits non-zero.
- `scripts/install.sh` / `scripts/install.ps1`: the Stage 2 install job. Prints `[step]` lines, the new scan JSON and
  `DONE …`, or `ERROR: …` and exits non-zero.
- `scripts/display.sh` / `scripts/display.ps1`: the console endpoint of one VM (`id`, `access`). Prints `protocol=…`
  lines or `ERROR: …`. The PowerShell version is a stub until the Hyper-V provider lands.
- `scripts/enable-console.sh` / `scripts/enable-console.ps1`: add a local VNC console to a domain that has none
  (`id`, `access`). Prints `DONE …` or `ERROR: …`; the PowerShell version is a stub until the Hyper-V provider lands.

The package has no settings of its own, and every script parameter has a default, so a widget saved by 0.2.0 keeps
working without a rescan.

Bosun sends a short PowerShell script as a plain `-EncodedCommand`, but a longer one as gzip + base64 + `iex`, which
Microsoft Defender on hosts with old definitions flags (`Behavior:Win32/PShellCobStager.A`). The four Windows scripts
grew past the plain limit, so they use the compressed form. A test builds each command exactly as core sends it
(parameters, job id and core's UTF-8 preamble included) and asserts that it fits core's command-line limit with 400
characters to spare. The Hyper-V helpers are split so each script carries only what it calls: `hyperv_detect.ps1`
(detection and install helpers, for `detect.ps1` and `install.ps1`) and `hyperv.ps1` (list and power, for `vms.ps1` and
`control.ps1`). `install.ps1` is still the largest; it adds no new transport and does
not use the stdin transport from `feature/windows-stdin-transport`. Sending Windows scripts on stdin (no command-line limit at all) is a core follow-up; it is not VM-specific.

Core switches every Windows script to UTF-8 output before it runs (`[Console]::OutputEncoding` and `$OutputEncoding`), so
the ` · ` separator in a row and a VM name with an accent reach Bosun as they are instead of as `?`. That is generic,
not part of this package.
