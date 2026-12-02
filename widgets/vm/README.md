# Virtual Machines

Finds the VM software on a Linux or Windows host, says plainly whether Bosun can use it as the account it logs in
with, lists the virtual machines of the backends it can use, controls their power, and opens a graphical console
(libvirt/VNC and Hyper-V snapshot). **libvirt / KVM on Linux and
Hyper-V on Windows are supported**; the other VM software a host runs is detected and reported with the reason, but not
listed or controlled yet.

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
and points at **Rescan**; it never rescans on its own.

The scan also records how the VM tools are reached (`vm.access`, empty or `sudo`) and passes it to every later script, so
the list and the actions use the same elevation as the scan. A scan saved by an older version of the package has no
`access`; the list then falls back to `sudo -n` when plain `virsh` does not answer. Nothing ever prompts for a password.

### The list

One row per VM: `backend`, `id` (a UUID/GUID, see below), `name`, `state` (running, paused, shut off, saved or other),
`vcpus`, `memory_mb`, `disk_gb` (best effort, `null` when the backend does not say), `uptime` (seconds, only while
running), `uptime_text`, `detail_text` (the one line the row shows), `autostart` (`always`, `if-running`, `never` or
`null`), `os` (best effort), `kind` and `access`.

The row is a list entry with a compact action menu, not one column per action: `row.inline` shows one button at the
smallest widget size, two at the default and medium sizes and four when the widget is large, and the remaining actions
sit in the "more" menu. The package's default size (8×7) never cuts an action off.

| Backend | How it is listed |
| --- | --- |
| libvirt / KVM | one `virsh domstats --raw --state --vcpu --balloon --block` for all domains, then one `dominfo` per domain for autostart and one `dumpxml` for the OS; uptime from the `qemu-system-*` process start time |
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
uses `Msvm_SyntheticMouse` (`SetAbsolutePosition`, `ClickButton`, `SetScrollPosition`) and
needs the guest's Hyper-V integration services: without them the console says "mouse input needs Hyper-V integration
services in the guest" instead of silently doing nothing. The first thumbnail request can return 32775 while the guest's
video device is still starting; the script and core retry briefly before reporting that.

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

## Permissions

- `vm.view` (viewer): see the widget, the backends a scan found and the VMs it lists.
- `vm.scan` (operator): run the scan.
- `vm.control` (operator): start, shut down, reboot, suspend and resume.
- `vm.force` (admin): force a VM off and reset it, which can lose unsaved data inside the guest.
- `vm.console` (operator, high risk): open a VM's graphical console and, through MCP, click and type inside the guest. It is
  as powerful as control of the VM. Sessions are bound to the user, expire, close with the tab, and are audited.

## Files

The scripts share `scripts/lib/common.sh` (number and text helpers, state normalisation, the row builder) and one
fragment per supported backend, inserted at the top of each script by the manifest's `include`:

- `scripts/lib/libvirt.sh`
- `scripts/lib/hyperv.ps1`
- `scripts/lib/hyperv_console.ps1` (only the Hyper-V console helpers; included by `display.ps1`,
  `console-screenshot.ps1` and `console-input.ps1`, not by the scan/list/control scripts)

- `scripts/detect.sh` / `scripts/detect.ps1`: the scan. One JSON object, printed once.
- `scripts/display.sh` / `scripts/display.ps1`: the console endpoint. Linux prints the libvirt VNC endpoint; Windows
  prints `protocol=snapshot` for the Hyper-V provider.
- `scripts/console-screenshot.ps1`: one Hyper-V frame as RGB565 (base64) for the snapshot console.
- `scripts/console-input.ps1`: one Hyper-V pointer event or VK `keyseq` batch for the snapshot console.
- `scripts/vms.sh` / `scripts/vms.ps1`: the list of the usable backend ids given as `backends=a,b` and `access`. One JSON
  object with `vms`, `running_vms`, the per-backend status and the missing ones.
- `scripts/control.sh` / `scripts/control.ps1`: one power action (`backend`, `id`, `op`, `access`). Prints `DONE …` or
  `ERROR: …` and exits non-zero.
- `scripts/display.sh` / `scripts/display.ps1`: the console endpoint of one VM (`id`, `access`). Prints `protocol=…`
  lines or `ERROR: …`. The PowerShell version is a stub until the Hyper-V provider lands.
- `scripts/enable-console.sh` / `scripts/enable-console.ps1`: add a local VNC console to a domain that has none
  (`id`, `access`). Prints `DONE …` or `ERROR: …`; the PowerShell version is a stub until the Hyper-V provider lands.

The package has no settings of its own, and every script parameter has a default except `backends` (which a scan always
fills), so a widget saved by 0.2.0 keeps working without a rescan.

Bosun sends a short PowerShell script as a plain `-EncodedCommand`, but a longer one as gzip + base64 + `iex`, which
Microsoft Defender on hosts with old definitions flags (`Behavior:Win32/PShellCobStager.A`). The three Windows scripts
grew past the plain limit, so they use the compressed form; a test asserts that each still fits core's command-line
limit. Sending Windows scripts on stdin (no command-line limit at all) is a core follow-up; it is not VM-specific.

Core switches every Windows script to UTF-8 output before it runs (`[Console]::OutputEncoding` and `$OutputEncoding`), so
the ` · ` separator in a row and a VM name with an accent reach Bosun as they are instead of as `?`. That is generic,
not part of this package.
