# Unraid — bundled OS package

This folder is the OS package for Unraid, shipped in the image next to `os/linux`, `os/freebsd` and `os/windows`.
Unraid runs Linux, so the package **extends** the Linux package instead of copying it:

```json
{ "id": "unraid", "extends": "linux", "requires": { "api": 4 } }
```

Everything that varies by OS comes from `os/linux`: the collector probe file and tiers, the `linux-proc` normalizer,
the terminal, power, Wake-on-LAN, provisioning, detection and the shell-verification timeout. The package adds only
its own identity (`Unraid`, label, icon), so widget packages keep working unchanged: a widget that ships
`files.linux` (or `commands.linux`, `include.linux`) runs on an Unraid host through the platform chain
`unraid -> linux`.

OS API level 4 introduced `extends`. An older Bosun refuses this package with the existing "needs OS API level 4"
message instead of misreading it.

## Identity

The canonical `os_type` is decided when a host is scanned, by one rule in the Linux detection and probe scripts:

- a non-empty `/etc/unraid-version` means `unraid` (it wins over `/etc/os-release`);
- otherwise the `ID` from `/etc/os-release`, lowercased, with `pop` and `linuxmint` mapped to `ubuntu` and
  `raspbian` to `debian`; an empty id means `generic`.

Unraid 7 reports `ID="unraid-os"` in `/etc/os-release`, so the `unraid-version` check is what identifies it. The
Detect OS button and the poller's `system` section report the same value; the poller moves a host still on the
default `linux` platform to `unraid` on its next poll.

## Array state and user shares

Two fields exist only on an Unraid host (plain Linux output is unchanged):

- `sections.system.unraid_array` is `started`, `stopped` or `unknown`. The shared `system` probe reads it from
  `/usr/local/emhttp/state/var.ini` (falling back to `/var/local/emhttp/var.ini`): `mdState="STARTED"` with
  `fsState="Started"` means `started`; `mdState="STOPPED"`/`fsState="Stopped"` or any other `mdState` means
  `stopped`; a missing or unreadable file means `unknown`. The Disk Usage widget shows a notice while it is
  `stopped`, because the array disks and `/mnt/user*` are not mounted then.
- A `disks[]` row whose `fsType` is `fuse.shfs` (`/mnt/user` and `/mnt/user0`, the merged user-share view) is the
  same data as the `/mnt/diskN` array disks. It is kept as `informational: true` with `role: "User shares (merged
  view)"`, sorted last, and left out of `disk.root_used_pct`, `disk.max_used_pct`, thresholds and alerts. The
  Disk Usage widget shows it in a muted "User shares (merged view)" section (and labels it in the table) instead of
  counting it twice. `df` lists both mounts for one `shfs` filesystem, so `parseDf` keeps a single row.

## Files

```
unraid/
  os.json                    manifest (identity only; everything else is inherited)
  README.md                  this file
```

There are no scripts of its own yet. A later change can override just `provision/*` or a probe file by placing it
in this folder: a package file is read from the child first, then from the parent.

## Install it

The package is bundled, so a fresh Bosun seeds it into `os_packages` automatically. A server is moved to it by
detection; nothing else changes for the host, because every inherited section is the Linux one.
