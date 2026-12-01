# Plan: VM widget package

Status: planning (2026-12-01). No VMs are in use yet; test VMs will be added for development.

Goal: one widget package, `widgets/vm`, that finds the VM software on a Linux or Windows server, monitors its VMs,
controls their power, installs a VM solution where none exists, and creates and deletes VMs. All VM knowledge lives in
the package. Core changes are allowed only when they are generic (no VM-specific code in core) and useful to other
packages too.

## Branch

All VM work happens on the long-lived branch `feature/vm`, created from `dev`. OpenHands PRs target `feature/vm`, never
`dev` or `main`. It is merged into `dev` as a whole (or per stage) when it is ready, the same way `integration/api-19`
was.

## Stages

1. **Scan, monitor and power control.** A Scan button finds what is installed. Only servers where something was found
   are then checked periodically. VM list, state and resources; start, shutdown, reboot, force off, suspend and resume.
2. **Install.** When the scan finds nothing usable, offer to install the most relevant option for that server.
3. **Create and delete VMs.** Headless creation from cloud images first; a graphical console for ISO installs and
   desktop guests.

## VM solutions

### Linux

| Solution | Typical place | Control | JSON | Notes |
|---|---|---|---|---|
| libvirt / KVM | Ubuntu, Debian, Fedora, Unraid | `virsh -c qemu:///system` | partly (`domstats`, `dominfo` need parsing) | Most common. Needs the `libvirt` group or `sudo -n`. Also covers libvirt-managed Xen. |
| Proxmox VE | dedicated hosts | `qm`, `pvesh get ... --output-format json` | yes | Not libvirt. In a Proxmox cluster each node lists only its own VMs (otherwise one VM shows under several Bosun servers). `pct` LXC containers are a possible extra. |
| Incus / LXD | homelabs, Ubuntu | `incus list --format json` (or `lxc`) | yes | VMs and system containers; show `type=virtual-machine`, containers optional. |
| VirtualBox | desktops, small servers | `VBoxManage` | no | VMs belong to a user account: Bosun sees only the SSH account's VMs. |
| VMware Workstation | desktops | `vmrun` | no | Low priority. |
| XCP-ng / Xen | dedicated hosts | `xe`, `xl` | no | Rare; detect and report only at first. |
| TrueNAS SCALE | NAS | `midclt call vm.query` | yes | Uses libvirt (older) or Incus (24.10+) underneath, but its middleware owns them; changes behind its back are undone. Use `midclt` or stay read-only. |
| Bare QEMU processes | hand-run VMs | none | - | Listed as "unmanaged", read-only. |

### Windows

| Solution | Control | Notes |
|---|---|---|
| Hyper-V | PowerShell `Get-VM`, `Start-VM`, `Stop-VM`, `Checkpoint-VM`, `ConvertTo-Json` | Main option. The SSH account must be an Administrator or in "Hyper-V Administrators". Needs Windows Pro, Enterprise, Education or Server. |
| VirtualBox | `VBoxManage.exe` | Per-user. Risk: a VM started from an SSH session may be killed when the session ends; may need launching through a scheduled task. Must be tested. |
| VMware Workstation | `vmrun.exe` | Same session concerns. Low priority. |
| WSL2 | `wsl -l -v` | Per-user VMs; maybe a later "WSL distributions" view, not core to this package. |

macOS hosts are out of scope (Bosun manages Linux and Windows).

## Stage 1: scan, monitor, power

### Scan instead of polling for features

- The poller already runs a package's collectors only on servers that have one of its widgets, so servers without a VM
  widget are never touched.
- A newly added VM widget does **nothing** until someone presses **Scan**. It shows "Not scanned yet" and the button.
- **Scan** (`scan` action, `detect.sh` / `detect.ps1`) probes every backend once and reports, per backend:
  `installed`, `running`, `usable` (this account can manage it, for example a read-only `virsh list` works directly or
  through `sudo -n`, or the account is a Hyper-V administrator), `version`, `vm_count`, and a plain `note` when it is not
  usable ("libvirt is installed but tadmin is not in the libvirt group").
  It also reports the host's capability for Stage 2: `/dev/kvm` and CPU virtualization flags, distribution, Windows
  edition and whether Hyper-V can be enabled.
- The scan result is saved in the widget's settings (`config.vm.backends`, `config.vm.scanned_at`, and the capability
  fields).
- The periodic **status** collector runs only when the saved scan found at least one usable backend, and only for those
  backends (they are passed to the script as arguments). Nothing found: no periodic checks at all.
- **Rescan** stays available at any time (after installing something, adding an account to a group, and so on). If a
  status check finds a backend has disappeared, the widget says so and offers Rescan; it does not scan by itself.

Precedence: on a Proxmox host show Proxmox, not libvirt; on TrueNAS use the TrueNAS backend only; otherwise every usable
backend is listed and each VM row carries its backend.

### Generic core additions this needs (one API level)

1. **A condition on collectors.** `when` on a data source and on a state probe, evaluated against the widget's settings,
   for example `{ "field": "config.vm.usable_count", "gt": 0 }`. When false, the poller does not run it and the widget
   shows the package's empty state. Evaluated in the poller per widget instance (instances already have their own
   arguments).
2. **An action that saves into the widget's settings.** `"stores": "config"` with an explicit map from the script's
   JSON output to settings keys, for example `{ "vm.backends": "backends", "vm.scanned_at": "scanned_at" }`. Only the
   listed keys are written, on the widget instance the action ran from, with the same validation and audit entry as a
   settings change.

Both are useful beyond VMs (for example Docker or Ollama could stop polling a host where they are not installed).

### Package layout

- One script per job, with a dispatcher on the `backend` parameter, and one fragment per backend through script
  `include`s: `scripts/lib/libvirt.sh`, `scripts/lib/proxmox.sh`, `scripts/lib/incus.sh`, `scripts/lib/vbox.sh`,
  `scripts/lib/hyperv.ps1`, `scripts/lib/vbox.ps1`.
- Every VM row has `backend`, `id` (UUID or backend id), `name`, `state`, `vcpus`, `memory`, `disk`, `uptime`, and
  `autostart`.
- Row actions pass `backend` (a parameter with a fixed list of values) and `id` (anchored pattern); variant conditions
  can already read action parameters, so dispatch needs no core change.
- Permissions: `vm.view`, `vm.scan`, `vm.control` (start, shutdown, reboot, suspend, resume), `vm.force` (force off,
  reset), `vm.snapshot`, `vm.console`, `vm.install` (Stage 2), `vm.manage` (create and delete, Stage 3).
  Destructive actions ask for confirmation.
- Text console: the existing terminal action type (`virsh console` serial console) under `vm.console`.

### Stage 1 phases

0. Scan plus the two core additions: the widget shows what was found and why something is not usable.
1. libvirt and Hyper-V: list with state and resources; start, shutdown, reboot, force off, suspend, resume.
2. Proxmox, Incus and VirtualBox: list and power.
3. Snapshots (list, create, revert, delete), per-VM CPU and memory history, serial console.

## Stage 2: install

Offered only when the scan found nothing usable, using the capability fields the scan saved. The widget recommends one
option and explains why.

| Host | Recommended | How | Blockers the scan reports |
|---|---|---|---|
| Debian / Ubuntu with `/dev/kvm` | libvirt / KVM | `apt install qemu-kvm libvirt-daemon-system virtinst`, add the SSH account to `libvirt`, enable the service (same pattern as Docker's host install) | No `/dev/kvm` or no `vmx`/`svm` flag: virtualization is off in the BIOS or the host is itself a VM without nested virtualization |
| Other Linux | libvirt / KVM where the package manager is supported; otherwise explain | dnf / zypper later | same |
| Linux, alternative | Incus | official packages or Zabbly repository | same |
| Windows Pro / Enterprise / Server | Hyper-V | `Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All` (Server: `Install-WindowsFeature Hyper-V`) | Needs a restart: the widget offers the `power` restart action (API level 19) |
| Windows Home | VirtualBox | silent installer | Per-user VMs and the session caveat above |

Proxmox, TrueNAS and XCP-ng are operating systems, not installable on an existing server; they are only detected.
After an install the widget runs Scan again automatically.

## Stage 3: create and delete

- **Headless first (no graphical console needed):** create from a cloud image with cloud-init (name, vCPUs, memory, disk
  size, network, SSH key or password). libvirt: `virt-install --import` with a cloud-init seed; Hyper-V: VHDX cloud image
  plus a cloud-init or unattend seed; Proxmox: `qm create` plus cloud-init; Incus: `incus launch --vm`.
- **Image library:** download and cache cloud images per host (Ubuntu, Debian, Fedora), with checksums.
- **Delete:** confirmation that names the VM; option to keep or delete its disks; refuse while running unless forced.
- **Storage and networks:** choose from what the backend reports (libvirt pools and networks, Hyper-V switches,
  Proxmox storages and bridges).
- **Graphical console (core feature, generic):**
  - libvirt and Proxmox expose VNC or SPICE; the browser side is noVNC, tunnelled through Bosun's ws-server over the
    existing SSH connection (no new open ports).
  - Hyper-V has no VNC; its console is RDP (VMConnect enhanced session). A browser console would need an RDP-to-web
    gateway, which is much more work, so Hyper-V likely relies on cloud-init and RDP to the guest at first.
  - The core part would be a generic "remote display" terminal-like action, so any package can offer one.
- ISO installs (and Windows guests) wait for the graphical console.

## Testing

- test-bosun hosts are containers without KVM or Hyper-V: they cover Scan, "not usable" notes and the empty states.
- Real control needs real hosts: **AI-Laptop** for Linux (libvirt / KVM) and **Game-Bed** for Windows (Hyper-V).
  Test VMs are named `test-*` and safe to destroy.
- Stage 2 installs are tested on throwaway machines or VMs with nested virtualization, never on a production host.
