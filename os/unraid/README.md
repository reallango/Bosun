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
