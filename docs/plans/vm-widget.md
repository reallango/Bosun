# Plan: VM widget package

Status: in progress (2026-12-01). Scan, list, power and the graphical console (libvirt/VNC + Hyper-V snapshot) are
implemented; install, create/delete and the remaining backends are next.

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
  `include`s: `scripts/lib/libvirt.sh`, `scripts/lib/hyperv.ps1` and `scripts/lib/hyperv_console.ps1`, next to
  `scripts/lib/common.sh` for the helpers every script shares. The console fragment is included only by the display,
  screenshot and input scripts, so a console change does not grow the scan/list/control commands. A backend that comes later adds its own fragment (`lib/proxmox.sh`, `lib/incus.sh`, `lib/vbox.sh`,
  `lib/vbox.ps1`), and the three entry scripts stay dispatchers.
- Every VM row has `backend`, `id` (a UUID/GUID), `name`, `state`, `vcpus`, `memory`, `disk`, `uptime`, and
  `autostart` (`always`, `if-running`, `never` or `null`).
- Row actions pass `backend` (a parameter with a fixed list of values) and `id` (anchored pattern); variant conditions
  can already read action parameters, so dispatch needs no core change.
- Permissions: `vm.view`, `vm.scan`, `vm.control` (start, shutdown, reboot, suspend, resume), `vm.force` (force off,
  reset), `vm.snapshot`, `vm.console`, `vm.install` (Stage 2), `vm.manage` (create and delete, Stage 3).
  Destructive actions ask for confirmation.
- Text console: the existing terminal action type (`virsh console` serial console) under `vm.console`. The graphical
  console uses the same permission: it is as powerful as control of the VM (the console can type and click inside it).

### Stage 1 phases

0. Scan plus the two core additions: the widget shows what was found and why something is not usable.
1. libvirt and Hyper-V: list with state and resources; start, shutdown, reboot, force off, suspend, resume.
2. Follow-ups from phase 1 and hardening of libvirt and Hyper-V: a compact row menu that fits the default widget size,
   `autostart` as `always|if-running|never` (Hyper-V reports the real `AutomaticStartAction`), and a failed action shown
   as a failure toast with its `ERROR:` line. The per-backend fragment layout lands here.
3. Snapshots (list, create, revert, delete), per-VM CPU and memory history, serial console.

Proxmox VE, Incus/LXD and VirtualBox move to **after Stage 3**: the two main backends (libvirt on Linux, Hyper-V on
Windows) are made fully functional through every stage first, and the list of supported solutions stays short. Their
live findings are kept in "Later backends (parked)" so that phase starts from real output.

## Stage 2: install

**Owner decision (2026-12-01): keep the list to two targets.** Bosun installs exactly:

1. **libvirt / KVM on Debian or Ubuntu (apt).**
2. **Hyper-V on Windows Pro, Enterprise, Education or Server.**

Bosun does not offer to install Incus, Proxmox VE, TrueNAS, VirtualBox or any other hypervisor. Windows Home, a Linux
that is not Debian/Ubuntu, and a Linux host without hardware virtualisation get **no install button**; the widget says
plainly why: "Bosun can install libvirt on Debian/Ubuntu and Hyper-V on Windows Pro/Server; this host is X." The earlier
ideas of installing Incus, adding dnf/zypper support or installing VirtualBox on Windows Home are dropped from this
stage.

The offer is computed by the scan from the capability fields it already saves (`kvm`, `cpu_virt`, `nested`, `is_vm`,
the distribution, the Windows edition, `hyperv_capable`, `hyperv_enabled`, `HypervisorPresent`) and stored as
`vm.install` (`offer`, `target`, `reason`, `blocker`, `summary`, `message`, `warning`, `bosun_host`). A blocker shows
the reason and no button:

- Linux: `/dev/kvm` missing, or the CPU has no `vmx`/`svm` flag → "virtualization is off in the BIOS, or this host is a
  VM without nested virtualization".
- Windows Home → Hyper-V is not in the edition and Bosun does not install another hypervisor on it.
- Windows Pro/Server whose firmware/CPU cannot run Hyper-V → the same BIOS/nested-virtualization explanation.

The install is a **widget job** (`job: true`, `timeoutSec: 1800`), not a 60-second command, and needs `vm.install`
(admin). The confirm dialog is built from the scan's `summary`, so it lists exactly what will be installed or changed.
Steps stream as `[step]` lines; a failure prints `ERROR: …` and ends the job failed with that line.

### libvirt (Debian / Ubuntu apt)

Packages: `qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients virtinst ovmf` with
`--no-install-recommends`.

1. Check `/dev/kvm` and the CPU flag; refuse before touching apt if either is missing.
2. Simulate with `apt-get -s install …` and parse it. The scan runs the simulation so the confirm dialog can show what
   will happen; the job runs it again, and once more after `apt-get update`, and shows the warning in its steps. When
   it would upgrade or remove a core package (`systemd`, `udev`, `libc6`, `linux-image*`, `docker*`, `containerd*`, `iptables`/`nftables`/`firewalld`/
   `ufw`), warn with the exact packages and versions, removals first, and what the change can mean: a Docker or
   containerd change restarts running containers, a systemd change re-executes the service manager, a libc6 change can
   require service restarts, a kernel change needs a reboot, a firewall change can interrupt network rules. The warning
   is stronger when the host runs Bosun itself, because its own containers can restart mid-install. It is a warning,
   not a refusal: the owner can still proceed, and the job installs what apt wants.
3. Do not pin `systemd-container` and do not refuse on core changes; apt installs what it wants. If the simulation
   cannot run, say so and continue.
4. Never run `apt upgrade` / `full-upgrade`. Set `DEBIAN_FRONTEND=noninteractive`, run `apt-get update`, then install.
   Wait for the dpkg lock (30 × 4 s) and fail with a clear message if it never clears.
5. Add the SSH account to the `libvirt` and `kvm` groups (when the groups exist). Enable and start `libvirtd`, or start
   the modular `virtqemud.socket` when that is the unit the host has.
6. Leave libvirt's `default` NAT network inactive and not autostarted: it adds firewall rules next to Docker's. The
   result says how to enable it later (`virsh net-start default`, `virsh net-autostart default`).
7. Group membership applies only to a new SSH session. Verify with the same elevation as the scan (`sudo -n` when not
   root), print the new scan, and say whether the account can use libvirt now or must reconnect and **Rescan**.

### Hyper-V (Windows)

Use `Install-WindowsFeature Hyper-V -IncludeManagementTools` on Server and
`Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart` on the client editions.
The edition comes from the scan's `Win32_OperatingSystem` caption.

A feature install can outlive the SSH session because OpenSSH kills its children. Write a small PowerShell installer and
run it as a SYSTEM scheduled task (`BosunVMInstall`), then poll its state and
`%ProgramData%\Bosun\vm-install-result.json`. A later install follows the same task if it is still running. Do not
introduce the stdin transport from `feature/windows-stdin-transport`; the existing compressed bootstrap stays.

Hyper-V always needs a restart. The job ends with **Restart required**, sets `vm.restart_required`, and the widget offers
the existing `power` restart action (API level 19) with its own confirm. Bosun never restarts automatically. After the
reboot, **Rescan** must find `vmms` running and `Get-VM` answering. `HypervisorPresent` still wins over
`VirtualizationFirmwareEnabled` in the scan, which is what makes that detection work under a hypervisor.

### Idempotency and tests

Running install on a host that already has the solution reports that and changes nothing (no apt call, no scheduled
task). The tests are fixture-based in `src/lib/widgets/vm-package.test.ts`: the apt simulation parser (clean, systemd
warning, kernel/Docker warning with removals first, Bosun-host detection), the offer/no-offer decisions for each
capability combination, Server vs client Hyper-V command
choice, the restart-required path, idempotency and permissions. Shell tests stub `apt-get`, `virsh`, `systemctl`,
`id`, `sudo`, `usermod` and `getent`; PowerShell tests stub the Windows cmdlets. The real install was **not** run on
AI-Laptop or Game-Bed in this stage: it must only be run on throwaway machines or nested-virtualization VMs, never on a
production host.

## Stage 3: create and delete (package 0.7.0, widget API level 23)

**Owner decision (2026-12-02): ISO first.** The main path is a Windows 11 install driven through the existing graphical
console; a headless cloud-image path follows for the guests that do not need one. Only libvirt/KVM and Hyper-V are
implemented; Proxmox VE, Incus/LXD and VirtualBox stay detect-only (the scan stores a `creatable` flag, and the create
buttons and the Delete row action are gated on it or on the row's backend).

### Create from an ISO (both backends)

The form asks for a name, vCPUs, static memory (MiB), a thin disk (GB, default 128), an ISO, an OS type (Windows 11,
Windows other, Linux, other), a network (from what the host reports, or none) and whether to start it. The ISO list is a
scan of the configured folders: `/var/lib/libvirt/images` and `/var/lib/libvirt/images/iso` on libvirt, `C:\ISOs` and
the Hyper-V default VHD folder on Windows. A free-text absolute `.iso` path is validated on the host. The form also
offers *Download an ISO*: an https URL with a required SHA-256 (or exact size), run as a job that writes progress and
verifies the file before moving it into the first folder.

**Hyper-V.** Generation 2; a dynamic VHDX in `<VirtualMachinePath>\<name>\`; static memory;
`AutomaticCheckpointsEnabled $false`; Secure Boot with `MicrosoftWindows` for Windows and
`MicrosoftUEFICertificateAuthority` for Linux; a vTPM for Windows 11 (`Set-VMKeyProtector -NewLocalKeyProtector` and
`Enable-VMTPM`); the DVD first in the boot order. This exact recipe boots Windows 11 Setup. The script is small enough
for the Windows command limit, and the VHDX is created by `New-VM` (no long copy).

**libvirt.** `virt-install` with `--cdrom`, a qcow2 disk in the default pool, `--osinfo` matching the OS type
(`detect=on,require=off`), UEFI (`--boot uefi`), VNC on `127.0.0.1`, a USB tablet and a video device, so the Console works
immediately. Windows 11 adds `--tpm backend.type=emulator,model=tpm-crb` (swtpm; if `swtpm` is missing the script says so
and the widget offers the Stage 2 apt helper as *Install swtpm*) and secure boot firmware
(`firmware.feature0.name=secure-boot`). The domain is defined from `virt-install --print-xml` and started only when
asked; the libvirt `default` NAT network is attached only when the owner picks it.

The row offers **Console** as soon as the VM exists. The Windows install is driven through that console.

### Create from a cloud image (headless)

Ubuntu 24.04 and Debian 12 come from their official cloud image URLs, checked against the SHA-256 in the project's
`SHA256SUMS` and cached per host in `<default pool>/bosun-cloud/`. The form adds a user name, an SSH public key and/or a
password. **The password is hashed in core** with SHA-512 crypt and only the `$6$...` hash is written to cloud-init's
`passwd:`; the plain password never reaches a command line, the job log or the script. This is widget API level 23's
`hash: "sha512-crypt"` script parameter.

**libvirt.** `qemu-img create -f qcow2 -F qcow2 -b <base>` then `virt-install --import --cloud-init user-data=...` with
`--graphics none`, `--boot uefi`, qemu-guest-agent in the user-data, and the chosen network. The base image is never
modified.

**Hyper-V** cloud images are a documented follow-up, not part of this PR. They need a VHDX cloud image (the Azure VHD
images, or a conversion) and a NoCloud seed ISO; the Windows create-cloud script refuses clearly and points at the ISO
path. Hyper-V ISO creation is complete.

### Delete

Per-VM row action, permission `vm.manage` (new, admin, risk high, scope server). The dialog requires typing the VM name;
*Also delete its disks* is off by default, and a running/paused/saved VM is refused unless *Force off first* is ticked.

- **libvirt**: `virsh destroy` when forced, then `virsh undefine --nvram --managed-save [--tpm]`. Disks are removed only
  when asked, only regular files inside the VM's own folder (<default pool>/<name>); every other disk is kept and
  named in the result with the reason (outside the folder, not a regular file, not readable, or not removable).
- **Hyper-V**: `Stop-VM -TurnOff` when forced, then `Remove-VM -Force`. VHDX files are removed only when asked, only
  inside `<VirtualMachinePath>\<name>\`, and never when another VM uses them or they are differencing disks; kept disks
  are named in the result, and an empty VM folder is removed.

### Networks and storage listing

The forms read what the host reports: libvirt pools and networks (`virsh pool-list`/`net-list --all`) plus host bridges,
Hyper-V switches (`Get-VMSwitch`) and the default VM/VHD paths (`Get-VMHost`). The dataset is read-only, short-timeout,
and needs `vm.view`.

### Limitations

- **Hyper-V parameter channel.** A Windows package script has no stdin channel today, so all parameters travel in the
  PowerShell command text, visible to local administrators in the process list and in process-creation audit logs when
  enabled. This includes the cloud-init password hash and console key sequences. libvirt sends `text` parameters on
  stdin. PR #132's Windows stdin transport is the fix.
- **`create_cloud.password` is a plain tool argument.** An AI caller puts the password in its conversation. The
  follow-up is a `secret:<name>` handle resolved by `resolveSecretRef` (PR #144) as an approved sink whose output is
  only the hash.

### Graphical console (merged)

Widget API levels 21 and 22 added the `display` action, the console page, the ws-server bridge and the `display_*` MCP
tools. libvirt uses VNC (`virsh domdisplay` gives the display number; `dumpxml` gives the port); Hyper-V uses the
snapshot provider (`display.ps1`, `console-screenshot.ps1`, `console-input.ps1`). The create-ISO path relies on it for
Windows. Details and the live findings stay in the test-bed section below.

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
  `systemd-container=<installed systemd version>` avoided upgrading systemd, but the owner later decided not to pin:
  Stage 2 simulates (`apt-get -s`) and warns with the exact packages and versions when core packages (systemd, kernel,
  docker, containerd, firewall tools) would change, says what that can mean, and lets the owner proceed.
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
- **Hyper-V graphical console findings (live, Windows Server 2025, Gen1 VM, 2026-12-01; now used by the snapshot
  provider):**
  - `Msvm_Keyboard` has `TypeText`, `TypeKey`, `TypeScancodes`, `TypeCtrlAltDel`, and `PressKey`/`ReleaseKey`.
  - `Msvm_SyntheticMouse` has `SetAbsolutePosition`, `ClickButton`, `SetButtonState`, `SetScrollPosition`;
    `Msvm_PS2Mouse` only has relative movement.
  - `Msvm_VirtualSystemManagementService.GetVirtualSystemThumbnailImage` (800x600) returned **32775 (invalid state)** on a
    first try against the Realized settings data while the guest was booting at 640x400. The provider now asks for the
    VM's `Msvm_VideoHead` resolution (1024x768 fallback), tries the Realized setting data first (the method's documented `TargetSystem`), then the VM/summary as fallbacks, and
    retries 32775/4096 five times with 500 ms sleeps; core retries the script up to three times as well.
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

### Stage 1 phase 2 (follow-ups and libvirt/Hyper-V hardening; `widgets/vm` 0.3.0)
Branch `oh/vm-phase2`, PR #133 into `feature/vm`. Package 0.3.0, widget API level unchanged (20), no DB migration.

What was built:
- One fragment per supported backend, inserted at the top of each script by the manifest's `include`:
  `scripts/lib/common.sh` (number and text helpers, state normalisation, `add_row`/`add_status`) plus `libvirt.sh`, and
  `hyperv.ps1` on Windows. `detect`/`vms`/`control` on both platforms are thin dispatchers on `backend`. The libvirt
  and Hyper-V code was moved, not rewritten: the phase-1 behaviour and its tests are unchanged.
- Follow-ups from phase 1:
  - the per-action table columns became a compact **list** with a row menu (`row.inline`: one button at `xs`, two at
    `sm`/`md`, four at `lg`, the rest in the "more" menu), so the default 8×7 size never cuts an action off;
  - `autostart` is `always|if-running|never` (`null` when the backend does not say), Hyper-V reporting the real
    `AutomaticStartAction`, and the view shows it as text instead of a yes/no badge;
  - a failed script action is reported by its own `ERROR:` line instead of a `DONE` line (`actionResultMessage` in
    `src/lib/widgets/runtime/run-action.ts`, generic), and the toast styles any notice carrying `ERROR:` as a failure.
- Scope: libvirt and Hyper-V only. The manifest's `backend` parameter is `libvirt|hyperv`, the id pattern is a single
  anchored UUID/GUID, and the `show_containers` setting is gone (no settings at all in 0.3.0). A widget saved by 0.2.0
  upgrades without a rescan; a test covers it.
- Detection for the other solutions stays as it was, but is now report-only: `installed: true`, `usable: false`, note
  "… was detected, not supported yet". Nothing polls a detected-only backend and no command of it is ever run — the
  Ubuntu LXD installer stub is still detected by its shebang and never executed.

Tests: `src/lib/widgets/vm-package.test.ts` (46 tests) covers the manifest (validation, version, 0.2.0 → 0.3.0 upgrade,
permission and `when`/confirm of every action, UUID-only ids, the compact rows, autostart as text, the script-size
guard, the `include` lists), libvirt detection and listing (fixture based, stub binaries on `PATH`), every libvirt
control command, the id refusals, the detection of the parked backends with proof that none of them is executed, and the
Hyper-V scripts under `pwsh` when it is installed. `run-action.test.ts` and `screen-page.test.ts` cover the toast fix.
`tsc --noEmit`, `vitest run` and eslint are green.

Tested live (2026-12-02, image sha-4da33c9): a Windows Server 2025 Hyper-V host and the Ubuntu 24.04 libvirt host. Scan,
list, start, suspend/resume, force off with its confirmation and the graceful-shutdown refusal all worked. Three bugs
came out of it and are fixed on the same branch:

- **Hyper-V autostart was always "never".** `AutomaticStartAction` is `Nothing`, `StartIfRunning` or `Start`; the
  fragment matched `^Always$`, which the enum never contains. `Start` (and the older `Always`) now map to `always`.
- **Non-ASCII output was mangled** ("Hyper-V ? 1 vCPU ? 128 MiB" instead of " · "). PowerShell writes stdout in the
  console code page and Bosun decodes UTF-8. Core now sets `[Console]::OutputEncoding` (and `$OutputEncoding`) to UTF-8
  without a BOM at the top of every Windows script (`UTF8_OUTPUT` in `src/lib/collect/windows.js`), guarded so a host
  whose stdout has no console handle keeps working. Generic, not VM-specific; a test round-trips `·` and `é`.
- **An Incus VM was reported as "Unmanaged QEMU".** The detection only excluded libvirt (`-name guest=`). It now also
  excludes QEMU processes whose command line points at `/var/lib/incus`, `/run/incus`, `/var/lib/lxd` or
  `/var/snap/lxd`, and those started by `incusd`, `lxd`, `forkexec`, `forkuevent`, `libvirtd` or `virtqemud` (parent),
  so only a stand-alone QEMU is reported. A `ps` capture is the fixture (`__fixtures__/vm/ps-qemu.txt`).

The live Incus 6.0.0 and VirtualBox 7.2.22 captures from 2026-12-01 stay as fixtures for the later phase (see below).

Open follow-ups:
- Core: send Windows scripts on stdin. The fragments push every `.ps1` over the plain `-EncodedCommand` limit, so they
  travel in the gzip + `iex` bootstrap that old Defender definitions flag; the test now builds the exact core command
  (`buildScriptInvocation('windows', composed, params, { jobId })` then `execScript`) and asserts at least 400 characters
  of headroom under `MAX_COMMAND_CHARS` (8000), not a bare-script estimate.
- libvirt/Hyper-V hardening that still needs real hosts: a graceful Hyper-V shutdown without the guest's shutdown
  integration service (refused today), libvirt `sudo -n` on a host whose account is outside the `libvirt` group, and a
  large host (the 35 s budget for per-domain calls).
- Confirm the UTF-8 output switch on a host whose SSH session has no console handle: the setter is guarded, so such a
  host falls back to the old code page instead of failing, and would need `chcp 65001` or the stdin transport.

### Stage 3 graphical console, libvirt/VNC (`widgets/vm` 0.5.0, widget API level 21; branch `oh/vm-console`)
- New generic remote-display subsystem in core (`src/lib/display/`): RFB 3.8 client (security None/VNC auth, Raw +
  CopyRect + DesktopSize, PNG via `pngjs`), keysym mapping, encrypted display sessions (V34 `display_sessions`, V35
  `used_at`), per-(principal, server, VM) connection cache, the `display_*` MCP tools, and the `/ws/display` byte bridge in
  ws-server. noVNC (`@novnc/novnc`, MPL-2.0) is bundled and served by Bosun; the page derives its WebSocket from
  `location` (wss under https, base path kept), so there is no new port and no CDN.
- `display` action kind (level 21): a package script prints the endpoint; core creates a user-bound, short-lived session
  and returns `/display/<sessionId>`. VM package: `display.sh` / `enable-console.sh` plus PowerShell stubs for Hyper-V,
  and the `console` / `enable_console` row actions. `enable_console` adds
  `<graphics type='vnc' listen='127.0.0.1' autoport='yes'/>`, a video device and a USB tablet; it is effective only
  after a full power off/start. A non-local VNC listen is reported as a warning on the console page.
- Audit: `display.open`/`display.close`/`display.reconnect`; MCP input actions log the action and coordinates; typed
  text logs only its length. Each MCP call re-checks `vm.console` and the session owner/expiry.
- Sessions are single-use: the bridge claims `used_at` atomically, so a second WebSocket for the same id is refused;
  the page's Reconnect asks `POST /api/display/<id>/reconnect` for a fresh session (ownership and permission checked).
- Live fix (2026-12-01, Ubuntu 24.04): `domdisplay` printed `vnc://127.0.0.1:0` (display 0, not port 5900). The script
  now reads the live XML `port` and ignores `port='-1'`, with 5900 + display as the fallback; `--security-info` is used
  for the password and the script continues without one when that is not permitted.
- Live fix: `display_type` dropped upper case. QEMU's VNC lock-key sync compares the keysym's case with Shift and
  presses Caps Lock when a lower-case keysym arrives with Shift down. A-Z now send their upper-case keysym with Shift
  held (and a Shift+letter combo does the same). Tests cover `Hello` and a mixed string through the fake RFB server.
- Tested: RFB against an in-process fake server (handshake, VNC auth, Raw/CopyRect/DesktopSize, pointer/key events),
  keysym mapping, session expiry/ownership/single-use, URL building, endpoint parsing, the real
  `display.sh`/`enable-console.sh` with a fake `virsh`, the XML edit on fixtures, and the MCP permission/audit rules.
  Not tested live against a real VM (no KVM host in this environment), and the browser page was not opened in a real
  browser here.

### Stage 3b graphical console, Hyper-V snapshot (`widgets/vm` 0.6.0, widget API level 22; branch `oh/vm-console-hyperv`)
- A second display provider for Hyper-V, which has no VNC: the package's `display.ps1` reports `protocol=snapshot`, and
  `console-screenshot.ps1` / `console-input.ps1` supply one RGB565 frame and one pointer/key event. Core decodes RGB565
  to PNG, polls the frame on the page, maps the browser's clicks/scrolls back to the guest's native resolution and
  maps printable text to VK `keyseq` events (only non-printing keys/modifiers are raw VK events; TypeText is not used
  because it corrupts lower-case text). The same six `display_*` MCP tools route by endpoint type.
- The `display` action may name `screenshot` and `input` scripts (level 22) without a fixed `type`; the endpoint's own
  `protocol` selects VNC or snapshot, so the VM package's one Console action serves libvirt on Linux and Hyper-V on
  Windows. A snapshot session stores the script ids in V36 `display_sessions.config` and lives for the idle timeout
  (extended by each frame) rather than the VNC connect window; the page closes it on `pagehide`.
- `enable_console` on Windows says Hyper-V always has a snapshot console, so there is nothing to enable. Paused VMs show
  the last frame but refuse input until resumed.
- Audit: raw VK events are counted per session and written as one `display.input` row ("keyboard: N keys") on close or
  once a minute, never with codes. A single printable `display_key` is logged as "key 1 character"; named combinations
  keep their names. `display_type` remains length-only. Browser input and MCP input share the same rule.
- Input ordering: the page has one outbox, merges consecutive printable batches while a request is in flight, and sends
  the next `keyseq` only when the previous request finishes; the snapshot input route also serialises each session.
  A fast typist cannot get key-up before key-down. `display_type` and single-printable `display_key` use the same VK
  `keyseq` path, chunked to keep each script command under the 400-character headroom.
- Live fixes (Server 2025, Gen1 Debian 12): `GetVirtualSystemThumbnailImage` returns a 4-byte big-endian total-length
  header (strip with `[Array]::Copy`), the synthetic video head (`EnabledState=2`) is preferred over the legacy S3 head,
  and the WMI parameter names are the exact `AsciiText`/`KeyCode`/`HorizontalPosition`/`VerticalPosition`/
  `ScrollPositionDelta`/`ButtonIndex` cases. `keyseq` parses `@((ConvertFrom-Json $events) | ForEach-Object { $_ })`,
  because Windows PowerShell 5.1 otherwise treats the array as one object. `capslock`, `numlock` and `scrolllock` are
  named keys. Scroll deltas are multiplied by `WHEEL_DELTA` (120) because `SetScrollPosition` takes wheel units, not
  notches; the API still accepts and caps `dy` in notches.
- Live follow-ups (Windows 11 Pro host `Game-Bed`, Gen2 VM booting the Windows 11 Setup ISO): the UEFI Boot Summary
  screen has no VMBus mouse yet, so `SetAbsolutePosition` returns 32768 (and a restarting VM returns 32775); both now
  say the mouse is not available and to use the keyboard. Keyboard methods retry 32775 three times at 300 ms, then say
  the VM is restarting. `TypeCtrlAltDel`'s CIM "Generic failure" on the firmware screen is reported as sent because the
  reset still happens. `display_screenshot max_width=640` and scaled `display_click`, clicks, scroll and keys were
  confirmed live.
- Live follow-up 2: MCP `display_key` and `SnapshotDriver.key` route `ctrl+alt+delete`/`ctrl+alt+del` to
  `driver.ctrlAltDel()` (`TypeCtrlAltDel`), and `PressKey`/`ReleaseKey` retry the firmware's CIM "Generic failure" like
  32775 before reporting the restart message. `TypeCtrlAltDel` keeps its own Generic-failure success path.
- Core regression fix from #138: `validateWidgetSpec` no longer stores an inferred `display.type = snapshot` when a
  display action names screenshot/input scripts. Without an explicit `display.type`, `endpointForDisplay` lets the
  script's `protocol` choose, so the VM package's one Console action accepts VNC on libvirt and snapshot on Hyper-V.
  `run-action.ts` and `provider.ts` share that endpoint selection. Tested with a VNC endpoint and a snapshot endpoint
  for an action with screenshot/input and no type.
- The package now declares the `vms` MCP dataset (`vm.view`, same `vms` script and row shape as the widget list). Its
  `backends` argument is the scan's `usable_csv`; dataset scripts cannot read stored widget settings, so MCP callers pass
  it after `vm__scan`. A stored `scan` dataset does not fit the dataset runtime (parameters only) and would collide with
  the `vm__scan` action, so it is not added.
- The Hyper-V console helpers live in their own `scripts/lib/hyperv_console.ps1`, included only by `display.ps1`,
  `console-screenshot.ps1` and `console-input.ps1`; `hyperv.ps1` stays the scan/list/control fragment. This keeps the
  console code out of commands that do not use it and keeps a clean merge with the Stage 2 `hyperv_detect.ps1` split.
  Measured as core sends them (job pid line + `execScript`, 8000-character limit): `install` 6356, `console-input` 5160,
  `console-screenshot` 5072, `display` 5040, `detect` 4276, `vms` 3812, `control` 3488, `enable-console` 1786; the
  smallest headroom is 1644 characters (test asserts >= 400, and a full keyseq chunk gets its own headroom check).
- Tested: RGB565 parsing/PNG scaling (including the Server 2025 length header), the snapshot driver's script calls,
  keysym -> Windows VK mapping and text-to-VK sequences, snapshot session endpoint/config, MCP routing by session
  endpoint, raw-key audit aggregation (no codes or printable characters), per-session input ordering through a fake
  driver with random delays, keyseq command headroom, the VM manifest/scripts, type-check and the full vitest suite.
  Live-tested on Server 2025 with a Gen1 Debian 12 guest: screenshot/MCP, the Console page, named key combos, clicks and
  scrolls worked; lower-case typing and key order were broken and are fixed here. The fixed branch was not re-run against
  that host in this environment, and browser batching was not exercised in a real browser here.

## Later backends (parked)

These come after Stage 3. Nothing in the package lists or controls them today; the scan only reports them. The live
captures are checked in under `src/lib/widgets/__fixtures__/vm/` (`incus-list.json`, `vbox-windows.txt`, with a README
that says they are parked) so that phase starts from real output.

### Incus / LXD (captured live 2026-12-01, Ubuntu 24.04, Incus 6.0.0)

- `sudo -n incus list --format json` works when the SSH account is in `sudo` but not in `incus-admin`; the socket is
  root-only otherwise. Instances are unique per project, so only the default project is listed.
- `type` is `virtual-machine` or `container`; `status` is capitalised (`Running`, `Stopped`, `Frozen`).
- CPU and memory limits come from `expanded_config` (`limits.cpu` may be `2`, `0-3` or `1,3`; `limits.memory` may be
  `1GiB`), not from `config`: a profile can set them. A container without `limits.memory` must not show the host's
  `state.memory.total`; a VM does report its own guest RAM there.
- `boot.autostart` is absent by default (Incus then autostarts the instance, so "not set" is not "never").
- `last_used_at` is the only uptime source, and it is `1970-01-01T00:00:00Z` for an instance that never started.
- Power: `incus start|stop|restart|pause|resume <name>`, `stop --force` and `restart --force` for the force actions.
- Ubuntu's `/usr/sbin/lxc` is an installer stub (lxd-installer) that installs the snap when run: it must never be
  executed, and `incus` wins over `lxc` when both exist.

### Incus VMs on Ubuntu (Stage 2)

Installing Incus from the Ubuntu 24.04 archive is not enough for VMs: `ovmf` and `qemu-system-modules-spice` are needed
before a VM will start ("QEMU failed to run feature checks" / "There is no option group 'spice'"). The Stage 2 install
step must install them with the same simulation.

### VirtualBox (captured live 2026-12-01, Windows Server 2025, 7.2.22r175245)

- `VBoxManage` only sees the VMs of the account that runs it: Bosun lists and controls the SSH user's VMs and nobody
  else's, which the scan note and the README must say.
- `list vms` prints `"name" {uuid}` and `list runningvms` the running subset; `showvminfo <uuid> --machinereadable` has
  `VMState` (`running`, `paused`, `poweroff`, `saved`, `aborted`), `cpus`, `memory`, `VMStateChangeTime`,
  `autostart-enabled` and the disk keys (`SATA-0-0`, `IDE-0-0`, ...). The capture contains lines that are not `key=value`
  (`VRDEClients==0`, a leading-space line, an unquoted value), so the parser must not lose the VM over one bad line.
- Disk size needs one `showhdinfo <path>` per attached disk (`Capacity: ... MBytes`).
- A saved VM is shut off from the host's point of view but keeps its memory image: Start continues where it stopped.
- Power: `startvm <uuid> --type headless`, `controlvm <uuid> acpipowerbutton|pause|resume|poweroff|reset`. VirtualBox has
  no graceful reboot, so Reboot is refused with a pointer at Reset.
- On Windows the silent installer does not add `VBoxManage.exe` to `PATH`: look in `%VBOX_MSI_INSTALL_PATH%` and under
  `%ProgramFiles%\Oracle\VirtualBox`. A VM started from an SSH session may be killed when the session ends; a
  one-shot scheduled task (`Register-ScheduledTask` + `Start-ScheduledTask`, then unregister) is the way to start it
  detached, and must be tested on a real host. Linux `startvm --type headless` already detaches.

### Stage 2 (install; `widgets/vm` 0.4.0, 2026-12-01)

Only two targets, per the owner decision: libvirt/KVM on Debian/Ubuntu (apt) and Hyper-V on Windows
Pro/Enterprise/Education/Server. Everything else explains why there is no offer.

- The scan now computes and saves `vm.install` (`offer`, `target`, `reason`, `blocker`, `summary`, `message`, `warning`,
  `bosun_host`); the install action is a job (`vm.install`, admin) and only appears when the scan found nothing usable
  and the host fits.
- Linux: capability gate, `apt-get -s` parser and warning before and after `apt-get update` (core changes named with
  versions, removals first, what they can mean, stronger on Bosun's own host), no pin and no refusal, dpkg-lock wait, `--no-install-recommends`, group add,
  `libvirtd`/`virtqemud` start, NAT left off, post-install scan and an honest "reconnect/Rescan" message when the group
  is not in this SSH session yet.
- Windows: Server vs client command, SYSTEM scheduled task + result log so the install survives the SSH session,
  restart-required outcome, and the existing `power` restart action with its own confirm. `install.ps1` includes
  `hyperv_detect.ps1` + `scan.ps1` (detection and install helpers); `hyperv.ps1` keeps list and power for `vms.ps1` and
  `control.ps1`. It uses the existing compressed bootstrap and does not add the stdin transport.
- Tests: 81 in `src/lib/widgets/vm-package.test.ts` (apt parser and warning, offer decisions, command choice, restart,
  idempotency, permissions, view conditions, script size/parse). The shell tests set `BOSUN_TEST_ROOT` to a fake Debian
  root (with `/dev/kvm`, a `vmx` CPU flag and systemd) and stub the host tools on `PATH`, so they pass on the Alpine
  image build as well as on Debian. `npx tsc --noEmit` and the full vitest suite pass. No real host install was run in
  this stage.

Live Stage 2 test (2026-12-02, package 0.4.0): libvirt on Ubuntu 24.04 (the core-package warning was shown) and Hyper-V
on Windows Server 2025 (install -> Restart now -> Rescan -> 1 usable backend). Follow-ups fixed here:
- `install.ps1` was 8088 characters after compression and failed the live Windows command line. `hyperv.ps1` was split
  into `hyperv_detect.ps1` (detection/install helpers) and `hyperv.ps1` (list/power), and the size test now measures
  the command as core sends it with 400 characters of headroom.
- The install section is hidden once the install succeeded or a restart is pending; the card keeps the result note
  (dismissable, and a Rescan clears it) and the Windows restart notice with Restart now + Rescan.
- The Windows periodic list checks `vmms` and `Get-VM`, so a host that lost Hyper-V reports the backend as not
  answering instead of showing the last VM list.

### Stage 3 (create and delete; `widgets/vm` 0.7.0, widget API level 23, 2026-12-02)

ISO first, per the owner: the Windows 11 install through the console is the main path, and the headless cloud-image path
follows for guests that do not need one.

- New **`vm.manage`** permission (admin, high risk, server scope) gates create and delete. Widget API level 23 adds
  `hash: "sha512-crypt"` on a `text`/`string` script parameter: the password is hashed in core and only the `$6$...` value
  reaches cloud-init's `passwd:`.
- **Create from ISO** (both backends): name, vCPUs, static memory, thin disk (default 128 GB), ISO from the scanned
  folders or a validated absolute path, OS type, network from the host (or none), start after create (default yes).
  libvirt: `virt-install --cdrom` with `--osinfo` (`detect=on,require=off`), `--boot uefi`, VNC on 127.0.0.1, USB tablet
  and video, swtpm + secure boot for Windows 11. Hyper-V: Generation 2, Secure Boot templates, vTPM/key protector for
  Windows 11, static memory, checkpoints off, DVD first, VHDX in `<VirtualMachinePath>\<name>\`. The row offers Console
  immediately.
- **Create from a cloud image** (libvirt): Ubuntu 24.04 / Debian 12, SHA-256 checked against `SHA256SUMS`, cached in
  `<default pool>/bosun-cloud/`; qcow2 overlay + `virt-install --import --cloud-init`, qemu-guest-agent. Hyper-V cloud
  images are the documented follow-up (VHDX image + NoCloud seed ISO); Windows ISO creation is complete.
- **Downloads**: ISO by https URL with a required SHA-256 or exact size, and the cloud-image cache; both detached
  (SYSTEM scheduled task on Windows, `nohup` on Linux), with progress and verification before the file is moved into
  place.
- **Delete**: typed-name dialog, force-off option, keep/delete disks (default keep). libvirt `undefine --nvram
  --managed-save [--tpm]`; Hyper-V `Remove-VM -Force`. Only regular files inside the VM's own folder are removed; a
  shared or differencing disk, or one outside the folder, is kept and named.
- **Inventory**: libvirt pools/networks/bridges and Hyper-V switches/default paths feed the forms.
- Tests: parameter validation, the SHA-512 crypt vectors, the `password` -> `password_hash` mapping, the Windows command
  size test for every new `.ps1`, and the fake-root shell tests for create (libvirt), cloud-init (hash only, no
  password), delete (running refusal, typed-name refusal, forced destroy, disk inside/outside the folder) and the ISO
  download checksum. `tsc --noEmit` and the full vitest suite pass.
- **Not tested live in this PR**: no create or delete ran on a real host. The Hyper-V recipe (Gen 2, Secure Boot, vTPM,
  DVD first) was verified earlier by hand and is covered by static/stub tests here; the libvirt `virt-install` command
  and cloud-init seed are covered by stubs. Real hosts for the next pass: Hyper-V on Windows Server 2025 and Windows 11
  Pro, libvirt on Ubuntu 24.04.

### Stage 3c revert cleanup (`widgets/vm` 0.13.1-0.13.4, 2026-12-17)

- External memory snapshots on libvirt 12.2 (Unraid 7.4.1, UEFI/pflash) leave `<disk>.<epoch>` and `<iso>.<epoch>`
  overlays behind on a revert, and a revert to an older snapshot discards the overlay of the state it leaves. The
  earlier attempt (PR #240) deleted by name and deleted `vdisk1.s1.qcow2`, `vdisk1.s1.s2.qcow2` and
  `vdisk1.s1.2.qcow2`, so the VM no longer started. This stage replaces it with a referenced-set and orphan rule
  (`scripts/lib/vmfiles.sh`), a trash-then-check-then-delete order, a repair of the snapshot XML libvirt rewrites,
  the same referenced set for `delete_vm`, and the experimental `media=eject` trial. Nothing is renamed and no hard
  link is made or broken.
- Tests replay the real capture under `test/fixtures/libvirt-12.2-revert/` (the hard-link and inode layout is
  rebuilt) and run the whole sequence against a stateful fake libvirt/qemu-img: create, start, s1, revert as-taken,
  s2, revert running, revert off, delete. Every step checks that the referenced files exist, the definition is
  startable, both snapshots resolve, and only truly orphaned files are gone; the failure paths (invariant, redefine,
  missing qemu-img, another domain, a hard link with a referenced twin) are covered too.
- The `media=eject` trial is gated by `confirm_eject` (yes/no, default no) on both `snapshot_create` and
  `snapshot_revert`. With a disc attached, an unconfirmed eject changes nothing and returns the warning (EJECT THE
  CD-ROM, LOSE THE DISC, best-effort, "Run again with confirm_eject=yes"); with nothing attached it proceeds and
  says nothing was ejected; `media=keep` ignores the flag and never ejects. The manifest shows the warning next to
  `media` and in both actions' confirmations (the confirm text is static, so it is worded for the eject case).
- Live-test follow-ups (0.13.2-0.13.4): `virsh domname` takes only a domain id or UUID, never a name, so
  `vmf_other_refs` now compares the `list --all --name` output with the VM's own name directly; the VM being deleted
  is no longer counted as "another virtual machine" (which kept every file). The fake virsh rejects a name for
  `domname`, and a two-VM delete test plus a real-fixture delete replay cover it. The eject note is carried in
  `VMF_MEDIA_NOTE` instead of a command substitution, so the revert/create result always names the ejected disc and
  its put-back (the live run lost the note on BusyBox ash). BUG 3: the post-revert referenced set protects every
  path a snapshot XML names (a `<disks>` entry is `soft` only for the invariant's "need not exist" check, never for
  "may be deleted"), the soft files that existed are checked again after the trash move and the whole batch is
  restored if one is missing, and the result says "Kept N overlay files that a snapshot still names." The fake
  rewrites the reverted snapshot's `<disks>` to the live overlay like libvirt 12.2; the test keeps the s2-named pair,
  removes an older unreferenced pair and finds nothing missing. The live overlay libvirt discards on a revert is
  already gone before the cleanup runs (fixture step 05); the cleanup does not delete it.
- Live-test follow-ups (0.13.3): BUG 4, every write/read/rm of `.bosun-media-eject` and of the trash manifest goes
  through `sudo -n` (a bare redirect fails in the root-owned VM folder); the media state test runs against a root-owned
  0755 folder with sudo per command. BUG 5, `vmf_media_sources` resolves each drive to the base media (the bottom of
  its backing chain), so a cdrom overlay is recognised and deleted with the VM while the shared ISO stays; the
  fixture's step 06 delete keeps only the shared ISO. BUG 3, before a revert the live overlay pair the current
  snapshot names is preserved with a hard link (never a rename) and put back before the cleanup when the post-revert
  metadata still names it; the fixture-style replay reverts s2 off, starts, reverts s1 and asserts s2's pair exists,
  the older pair is gone, the invariant passes and the "Kept N" count equals the existing named overlays.
- Live-test follow-ups (0.13.4): BUG 5, the media list now covers the live and inactive drives and every snapshot's
  embedded domain and resolves each to the base media through the backing chain; `vmf_media_overlay` accepts a cdrom
  overlay whose chain ends in that base, so delete removes the `<iso>.<epoch>` files even when the live source is
  already an overlay (fixture replay with the live cdrom on the s2 overlay keeps only the shared ISO). BUG 6, the
  eject trial after a revert finds the drive on a fresh overlay, tries `--insert` (which fails on the non-empty tray),
  then `change-media --update --force --live --config`; the result names the failed insert command and error and the
  update, or the file the drive now holds; the fake models the non-empty tray and the forced update.
- **Not tested live in this PR**: the sequence still has to run on a real Unraid libvirt 12.2 host. A running VM
  keeps one cdrom overlay until power-off, overlay names keep libvirt's timestamps, and the eject trial is
  experimental.
