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
| Linux, alternative | Incus | official packages or Zabbly repository. On Ubuntu 24.04 the archive's `incus` also needs `ovmf` and `qemu-system-modules-spice` before a VM will start ("QEMU failed to run feature checks" / "There is no option group 'spice'"); install them with the same simulation step | same |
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

## Test bed (built 2026-12-01) and lessons for later stages

### What exists

| Name | Runs on | How | Address for test-bosun | test-bosun server |
|---|---|---|---|---|
| `test-vmhost-linux` | AI-Laptop (libvirt/KVM) | Ubuntu 24.04 cloud image, cloud-init, 4 vCPU / 8 GB / 60 GB qcow2 overlay, `--cpu host-passthrough` (nested KVM) | 192.168.1.92:22 (macvtap on `enp7s0f1`, DHCP from the LAN) | `test-vmhost-linux` |
| `test-vmhost-win` | Game-Bed (Hyper-V) | Windows Server 2025 Datacenter evaluation VHDX (differencing disk), Gen 2, 4 vCPU / 8 GB static, `ExposeVirtualizationExtensions`, MAC spoofing on | 192.168.1.171:2222 (portproxy to 172.30.0.10:22 on internal switch `bosuntest` + NetNat `bosun-test-nat` 172.30.0.0/24) | `test-vmhost-win` |

Neither guest has a hypervisor installed yet: they are the clean targets for Stage 2 (install). Base images are kept for
re-creating them: `/var/lib/libvirt/images/base/noble-server-cloudimg-amd64.img` (checksum verified) and
`C:\VMs\base\ws2025-eval.vhdx`. Login secrets were generated randomly and never printed; they live only in the
operator's session files and in test-bosun.

### Linux (libvirt) lessons
- Ubuntu 24.04: `apt-get install --no-install-recommends qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients virtinst cloud-image-utils ovmf`.
  It pulled a **systemd/udev upgrade** through `systemd-container` (newer point release in noble-updates). Pinning
  `systemd-container=<installed systemd version>` avoided upgrading systemd. Stage 2 must simulate (`apt-get -s`) and
  refuse or warn when core packages (systemd, kernel, docker, containerd, firewall tools) would change, and say why.
- libvirt's `default` NAT network is created by the package; it was not active here, and autostart was disabled
  (`virsh net-autostart default --disable`). It adds its own firewall rules next to Docker's; Stage 2 should leave it off
  unless the user wants NAT guests.
- `/dev/kvm` and `kvm_intel nested=Y` were present by default (i7, Ubuntu 24.04).
- **macvtap** (`--network type=direct,source=<nic>,source_mode=bridge`) gives a guest a LAN address without touching the
  host's network config, but **the host itself cannot reach the guest** (and neither can containers on it). Fine for
  Bosun on another machine; the widget should explain this when it offers macvtap.
- Without host reachability, the guest IP comes from **qemu-guest-agent**: `virsh domifaddr <vm> --source agent`
  (virt-install adds the agent channel; cloud-init installs the agent). `--source lease`/`arp` do not work for macvtap.
- Headless creation: `qemu-img create -f qcow2 -F qcow2 -b <base> <disk> <size>` +
  `virt-install --import --osinfo ubuntu24.04 --graphics none --noautoconsole --cloud-init user-data=<file>`; a
  `passwd:` SHA-512 hash in user-data keeps the plain password out of commands and logs. Boot to SSH: about 1 minute.

### Windows (Hyper-V) lessons
- Windows 11 Pro: `Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart` returns
  `RestartNeeded=True`; after one restart `vmms` runs and a `Default Switch` exists.
- **Detection gotcha:** with a hypervisor already running (VBS/WSL/Hyper-V), `Win32_Processor.VirtualizationFirmwareEnabled`
  and `SecondLevelAddressTranslationExtensions` read **False**. Use `Win32_ComputerSystem.HypervisorPresent` and the
  feature state instead, or the scan will wrongly say "virtualization disabled in firmware".
- `New-VMSwitch -SwitchType Internal` failed once with 0x800700B7 ("file already exists") and succeeded with another
  name. Retry with a new name, and never leave a half-created NetNat (only **one NetNat per host** is allowed).
- **WinNAT static mappings did not forward LAN traffic** on Windows 11; `netsh interface portproxy add v4tov4` (needs the
  `iphlpsvc` service) works. An External switch would avoid NAT but rebinds the host NIC (brief outage, risky on USB NICs).
- Windows Server 2025 eval VHDX: `go.microsoft.com/fwlink/p/?linkid=2293215` (11.7 GB, ~13 MB/s here). A
  **differencing disk** (`New-VHD -Differencing -ParentPath`) creates the VM disk instantly.
- Headless first boot: mount the VHDX, write `Windows\Panther\unattend.xml` (computer name, skip OOBE,
  AdministratorPassword) and `Windows\Setup\Scripts\SetupComplete.cmd` (static IP, enable `sshd` — preinstalled on
  Server 2025 — firewall rule, then delete the unattend file). First boot to SSH: about 3 minutes.
- The Administrator password was generated on the host and returned only RSA-OAEP encrypted to the operator, so it never
  appeared in a command, an output or Bosun's audit log (which keeps the first 500 characters of each command).
- **Microsoft Defender in the eval image (definitions from 2023-12) flagged Bosun's long-script bootstrap**
  (gzip + base64 + `iex`) as `Behavior:Win32/PShellCobStager.A` and killed it: the poller saw "no output from collector
  (exit 0)" and Windows provisioning could not create the non-admin shell account. `Update-MpSignature` fixed the
  collector. Stage 2/3 must update Defender signatures right after creating a Windows guest, and Bosun core should stop
  sending long scripts through `iex` of a compressed blob (send them as a file or on stdin instead).

### Bosun / operations lessons
- The server command API stops a command after **60 seconds**, whatever timeout the caller asks for. Long work
  (downloads, installs, image copies) must run detached: `nohup` on Linux, a **scheduled task** on Windows (OpenSSH for
  Windows kills child processes when the session ends, so `Start-Process` from a command is not enough).
- On Windows, a file's length reported by `Get-ChildItem` lags while another process writes it; open it with
  `[IO.File]::Open(..., 'ReadWrite')` to read the real length for progress.
- On AI-Laptop (which also runs Claude Box) nothing restarted Docker: the same 9 containers ran before and after.

## Progress log

### Stage 1 phase 0 (PR #127, merged into `feature/vm` 2026-12-01)
Core: widget API level 20 (`when` on data/state collectors, evaluated on the widget's settings; `stores: "config"` with
`configMap` on script actions). Package `widgets/vm` 0.1.0: Scan/Rescan, scan result saved into the widget settings,
periodic status only when the scan found a usable backend.

Tested live on test-bosun (image `sha-90a175d` plus the package re-imported from `19ded5f`):
- New widget: "Not scanned yet" + Scan; the data API reports `notCollected: true` and nothing is polled.
- test-vmhost-linux (no hypervisor): scan saves 9 backends, all absent, host `kvm/cpu_virt/nested/is_vm` true; still not polled.
- test-vmhost-win (no Hyper-V): edition Server, `hyperv_capable` true, `hyperv_enabled` false; still not polled.
- After installing libvirt **inside** test-vmhost-linux and defining two nested VMs (one running): scan reports libvirt
  usable (10.0.0, 2 VMs); the status collector started on its own 4 s later.
- Stopping libvirt in the guest: the next status says "libvirt no longer answers for this account; Rescan to look again".

Bugs found and fixed during testing:
- **The scan started an LXD snap install** on Ubuntu: `/usr/sbin/lxc` is the `lxd-installer` stub, and running
  `lxc list` asks `/run/lxd-installer.socket` to install the snap. Scripts that point at an installer or a missing
  `/snap/bin` binary are now never executed (test with a stub that leaves a marker file). The install was aborted.
- Windows: `VirtualizationFirmwareEnabled` reads False while a hypervisor runs; `HypervisorPresent` now wins.
- `src/lib/collect/image-files.test.ts` failed `tsc --noEmit` (`matchAll` iteration); fixed here and on `dev` (#128).

Open follow-ups:
- `wsl.exe` on Windows Server 2025 is an inbox stub; the scan calls WSL "installed but not set up". Report it as absent
  when no distribution is registered, and make sure the probe can never trigger an install.
- The button reads "Scan" after a scan; the plan says "Rescan".
- **Possible bug (low priority):** a server page sometimes showed only the loading spinner for about 30 s on first
  navigation (seen three times with the level-20 build, not reproducible on demand; reloading fixed it). If it is seen
  again, spend a little time finding the cause (which request or render step waits); otherwise chase it down later.
- Bosun core on Windows: the gzip+`iex` long-script bootstrap is flagged by Defender (`PShellCobStager.A`) on hosts with
  old definitions. Being fixed on `dev` (OpenHands task, branch `oh/windows-script-transport`: send scripts on stdin).
- Windows provisioning reported "could not create the non-admin shell account bosun-user (exit 0)" on the new VM; most
  likely the same Defender block (it ran before the definitions update). Re-provision to confirm.

Snapshots for Stage 2 (start from a host with no hypervisor):
- `test-vmhost-linux`: libvirt snapshot `clean` (taken before libvirt was installed in the guest; revert with
  `virsh snapshot-revert test-vmhost-linux clean` on AI-Laptop).
- `test-vmhost-win`: Hyper-V checkpoint `clean (...)` (Server 2025, sshd, Defender updated, no Hyper-V).

### Stage 1 phase 1 (libvirt and Hyper-V list and power; `widgets/vm` 0.2.0)
No core change: the phase 0 additions cover it (`stores: "config"` writes `vm.access` too, and the data collector takes
its `when`, its backend ids and the elevation as arguments).

- **List** (`scripts/vms.sh` / `scripts/vms.ps1`, data source `vms`): one row per VM of the usable backends with
  `backend`, `id`, `name`, `state`, `vcpus`, `memory_mb`, `disk_gb`, `uptime`, `autostart`, `os` and `access`, plus
  `running_vms`, `running`/`total`, a `summary_text` line and the per-backend status. libvirt: one
  `virsh domstats --raw --state --vcpu --balloon --block` call for every domain, then `dominfo` (autostart) and
  `dumpxml` (libosinfo) per domain; Hyper-V: one `Get-VM` call, `Get-VMHardDiskDrive` + `Get-VHD` for the disks and
  `Uptime.TotalSeconds`. The old `status` collector is gone (the list carries its per-backend status and `missing`), and
  the "no longer answers; Rescan" notice is unchanged.
- **Elevation**: the scan records `access` (`""` or `sudo`) next to `usable_csv`, and the list and every action take it
  as a parameter, so libvirt is reached the same way the scan reached it. `sudo -n` only; nothing prompts.
- **Power**: seven row actions (`start`, `shutdown`, `reboot`, `suspend`, `resume` = `vm.control`; `destroy` = force
  off, `reset` = `vm.force`). Each passes `backend` (fixed list), `id` (UUID/GUID pattern only) and `access`, has a
  `when` on the row state, confirms shutdown/reboot/force off/reset by name, refreshes the list, and declares
  `target: { "kind": "vm", "param": "id" }` so it is a row action and can later be limited per VM.
- **Layout**: Table look (Name, Backend, State badge, vCPU, Memory, Disk, Uptime, Autostart + row actions) and Dashboard
  look (counts + running VMs). The scan result, its reasons and the button stay reachable in a collapsed "Scan" section;
  the button reads **Rescan** once `vm.scanned_at` exists (a second action `rescan` sharing the scan script).
- **Follow-ups from phase 0 fixed here**: WSL is absent unless `HKCU\...\Lxss` lists a distribution (the probe never
  runs `wsl --install`/`--update`), and the scan's `usable` on Windows is narrowed to Hyper-V for this stage, so the
  list never runs against a backend it cannot manage. On Linux an unimplemented backend is listed in the "Scan" section
  as "not managed by this widget yet" instead of being called missing.
- **PowerShell length**: `detect.ps1`, `vms.ps1` and `control.ps1` are all under the plain `-EncodedCommand` limit
  (7 000 characters, `src/lib/collect/windows.js`), so core never falls back to the gzip + `iex` bootstrap on these
  scripts. A test computes the same limit from `windows.js` and asserts it for every `.ps1` in the package.
- **Tests** (`src/lib/widgets/vm-package.test.ts`, 30): manifest (permissions, confirmations, `when`, UUID-only ids,
  the settings map, the length limit), `detect.sh` (no tools, Proxmox precedence, sudo fallback, installer stub), `vms.sh`
  (running / shut off / paused / no disk fixtures, sudo, missing backend, unimplemented backend, nothing to do),
  `control.sh` (every op, sudo, non-UUID rejection, unknown op/backend, failure text) and the PowerShell scripts (parse;
  `vms.ps1` against stubbed `Get-VM`; `detect.ps1` with Hyper-V and WSL stubs).

### Stage 1 phase 1 (PR #129, merged into `feature/vm` 2026-12-01)
Package `widgets/vm` 0.2.0: VM list for libvirt and Hyper-V (name, backend, state, vCPU, memory, disk, uptime,
autostart, OS), row power actions (`vm.control`: start, shutdown, reboot, suspend, resume; `vm.force`: force off, reset)
addressed by UUID/GUID only, with confirmations. "Rescan" label after a scan; WSL stub reported as absent.

Tested live (package re-imported on test-bosun, image `sha-90a175d`):
- libvirt (inside test-vmhost-linux): list shows test-nested-a running / test-nested-b shut off with real UUIDs, uptime
  from the qemu process; start, suspend, resume and force off all change the real state; a malformed id is refused by
  Bosun before any script runs (400 INVALID_PARAMS).
- Hyper-V (inside test-vmhost-win): list shows both nested VMs; start, suspend, resume, force off work; graceful
  shutdown of a VM without integration services is refused with "Use Force off instead" instead of cutting power.

Bugs found live and fixed before merging (all were invisible to the unit tests):
- The test helper wrote stubs **through symlinks to real tools** (`ps`), i.e. into `/usr/bin` when run as root.
- `domstats --raw` fixtures were invented (`domain.uuid/name/state` keys libvirt never prints): the live list was empty.
  The parser now reads the `Domain: 'name'` header, `state.state`, `balloon.*`, and maps UUIDs from one
  `virsh list --all --uuid --name`; fixtures are real captured output.
- Hyper-V power cmdlets have no `-Id` (only `Get-VM`): every action failed. Now `Get-VM -Id` then `-VM $v`.
- `Stop-VM -Force` would hard-stop a guest without integration services; shutdown/reboot now check the shutdown
  integration service (id `9F8233AC-BE49-4C79-8EE3-E7E1985B2077`, names are localised).
- Upgrade from 0.1.0: the list needed `config.vm.access`, which old scans lack, so the widget showed only an error and
  hid Rescan. `access` defaults to `direct` and vms.sh falls back to `sudo -n` like the scan.
- Layout view paths used `data.vms`; view paths read the widget data already (the `data.` prefix is for conditions),
  so the table waited forever. **This is the likely cause of the slow server page loads**: after the fix the page with
  the VM widget renders in ~0.5 s. Watch whether it recurs.

Lessons for the next phases:
- Capture real command output from the test bed before writing parsers and fixtures; review fixtures against it.
- Windows cmdlet signatures cannot be checked without pwsh in CI: test every PowerShell path live on test-vmhost-win.
- On Ubuntu, installing `libvirt-daemon-system` adds existing `sudo` members (here `bosun-svc`) to the `libvirt` group,
  so direct `virsh -c qemu:///system` works without sudo.

### Stage 1 phase 2 (Proxmox, Incus/LXD and VirtualBox; `widgets/vm` 0.3.0)
Branch `oh/vm-phase2`, PR into `feature/vm`. Package 0.3.0, widget API level unchanged (20), no DB migration.

What was built:
- One fragment per backend, inserted at the top of each script by the manifest's `include`: `scripts/lib/common.sh`
  (JSON helpers, sizes, state and autostart normalisation, `add_row`/`add_status`, `sudo -n` elevation with a fallback
  for a scan saved by an older version), `libvirt.sh`, `proxmox.sh`, `incus.sh`, `vbox.sh`, and on Windows
  `hyperv.ps1` + `vbox.ps1`. `detect`/`vms`/`control` on both platforms are thin dispatchers now.
- Proxmox VE: `pvesh get /nodes/<node>/qemu` (this node only, `qm list` fallback), paused from `qmpstatus`, `onboot`
  and `ostype` from the per-VM config inside a 35 s budget, `qm start|shutdown --timeout 60|reboot|suspend|resume|
  stop|reset`. LXC (`pct`) is out of scope.
- Incus / LXD: `incus list --format json` (default project), VMs by default and containers with the new
  `show_containers` setting, limits from `expanded_config` (a CPU range or list counts its CPUs, a container without
  `limits.memory` shows no memory instead of the host's), `boot.autostart` from the expanded config, uptime from
  `last_used_at` only while running and never from 1970, `incus start|stop|restart|pause|resume` with `--force` for
  the force actions. `incus` wins over `lxc`, and the installer stub is still never executed.
- VirtualBox: `list vms` + `list runningvms` + `showvminfo --machinereadable` + `showhdinfo` per disk, states
  running/paused/saved/shut off/other, `autostart-enabled` as always/never, uptime from `VMStateChangeTime`; power
  through `startvm --type headless` and `controlvm acpipowerbutton|pause|resume|poweroff|reset`; a graceful reboot is
  refused (use Reset). On Windows the binary is looked up in `%VBOX_MSI_INSTALL_PATH%` and Program Files. VMs belong to
  the SSH user, which the scan note and the README say.
- Phase-1 follow-ups: the table became a compact **list** with a row menu (one or two buttons plus a "more" menu at every
  size) so the default widget size fits; `autostart` is now `always|if-running|never` (Hyper-V reports the real
  `AutomaticStartAction`) and is shown as text; a failed script action now reports its own `ERROR:` line instead of a
  `DONE` line (`actionResultMessage` in `run-action.ts`, generic) and the toast styles any notice carrying `ERROR:` as a
  failure.
- Tests: the Incus fixture is a real `sudo -n incus list --format json` capture and the VirtualBox fixtures are a real
  `VBoxManage` capture from Windows Server 2025 (7.2.22), both marked captured live 2026-12-01; Proxmox fixtures are
  marked as from docs. Detection, listing, every control command per backend, id refusals and the VirtualBox reboot
  refusal are covered with stub binaries on `PATH`.

Tested live (2026-12-01): Incus 6.0.0 on Ubuntu 24.04 (list only, through `sudo -n`; the SSH account is in `sudo` and
`libvirt` but not `incus-admin`) and VirtualBox 7.2.22 on Windows Server 2025 (`list vms`, `showvminfo`, and
`startvm --type headless` staying up after the SSH command ended).

Not tested live: Proxmox VE at all (no host), Incus/LXD power actions, LXD (only Incus was present), VirtualBox power
actions and disks on either platform, the Windows VirtualBox scan through the package (the binary lookup is covered by
unit tests only), and a full SSH disconnect after a Windows `startvm`.

Open follow-ups:
- Core: send Windows scripts on stdin. The two Windows fragments push every `.ps1` over the plain `-EncodedCommand`
  limit, so they use the gzip + `iex` bootstrap that old Defender definitions flag; the test now asserts the cmd.exe
  line limit instead of the plain one.
- Proxmox LXC containers, snapshots and per-VM history are Stage 1 phase 3.
