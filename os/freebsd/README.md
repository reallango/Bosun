# FreeBSD — bundled OS package

This folder is the OS package for FreeBSD, shipped in the image next to `os/linux` and `os/windows`. It is also the
worked example for [Creating an OS package](../../docs/create-an-os-package.md): it was written as a third-party package
first, and uses exactly the interface any package you write gets.

**Supported on FreeBSD:** collection (CPU incl. per core, load, memory, swap, uptime, disks with the filesystem type and ZFS pools with their datasets, network, services, system),
power and Wake-on-LAN, provisioning (root, sudo or doas admin), Custom Command and OS Update Check (`pkg`; widgets 1.3.0 / 1.6.0).
**Not supported on FreeBSD:** Docker, Ollama and VM widgets; base-system updates in OS Update Check (`freebsd-update`, pkgbase).

> **Verified on a real FreeBSD 15.1-RELEASE host (2026-12-06)**, a QEMU/KVM VM (the official `BASIC-CLOUDINIT`
> image) added to a throwaway Bosun. Running it there found four script bugs that the stubbed-command tests could
> not (a wrong `pw(8)` option, a wrong `pw usershow` field, an unlock step that failed on an unlocked account, and
> `service onestatus` reporting root daemons as stopped to an unprivileged poller); they are fixed in 1.0.4 and
> pinned by `src/lib/os/freebsd-live-findings.test.ts`. Version 1.0.5 (merged here into 1.3.0) adds per-CPU usage (`kern.cp_times`), uptime
> (`kern.boottime`) and swap in use (`swapinfo -k`), checked on the same host (swap in use was 0 there, so a non-zero
> value was only tested with stubbed output). Also checked on that host through Bosun: Restart and Shutdown from the UI
> (the guest rebooted and powered off), the `BOSUN_NOSUDO` answer for a user with neither sudo nor doas, the `doas`
> branch (a user with doas but no sudo ran the command as root), and Wake-on-LAN from this host (Bosun installed
> `wakeonlan` with `pkg`, and a magic packet left the NIC: UDP broadcast, port 9, six 0xFF bytes then the MAC 16 times).
> **Still not verified:** other FreeBSD releases and architectures, a host with Docker installed (the Docker group
> step), ZFS-only layouts, and a powered-off machine actually waking. Provisioning raises privileges through
> a package-declared list of methods (sudo, doas; OS API level 3), checked live with a doas-only admin.

## What it exercises

| `os.json` section | How this package uses it |
| --- | --- |
| identity, `family`, `label`, `icon`, admin hints | `family: posix`, POSIX-over-SSH transport |
| `terminal` | a login shell with the usual green banner |
| `collector` | `collect/probes.sh`, normalizer `canonical`, three tiers |
| `detect` | `detect.sh`, canonical `key=value` lines |
| `power` | `shutdown -p now` / `shutdown -r now`, detached, `sudo` or `doas`, `BOSUN_NOSUDO` |
| `wol` | a `pkg install -y wakeonlan` plan, with a manual default plan |
| `provisioning` | every step: service account, shell account, key test, shell verify, key prune and remove |

Only the `canonical` normalizer is used, as an imported package must: no first-party parser (`linux-proc`,
`windows-cim`) and no JavaScript.

## Files

```
freebsd/
  os.json                    manifest
  detect.sh                  canonical key=value detection
  collect/probes.sh          canonical JSON sections
  provision/*.sh             provisioning scripts
```

The FreeBSD specifics are:

- `pw useradd` / `pw usermod` / `pw userdel` instead of `useradd` / `usermod` / `userdel`;
- `/usr/local/etc/sudoers.d` instead of `/etc/sudoers.d`;
- `/etc/ssh/sshd_config` (with an `sshd_config.d` drop-in when the file includes it) for the shell-account
  `Match User` restrictions, and `service sshd reload`;
- `kern.cp_time` counters (ticks), `vm.stats.vm.*` page counts, `netstat -ibn` byte counters, `ifconfig -a`,
  `df -T -P -k` (ZFS datasets are grouped under their pool with `zfs list -d 0`) and `service -e`.

## Install it

1. Zip the folder so `os.json` is at the top of the zip (or inside one top-level folder):

   ```bash
   cd os && zip -r freebsd.zip freebsd
   ```

2. In Bosun, open **Settings → OS packages → Import**, choose the zip, review every file and its SHA-256, and
   confirm.
3. Add a FreeBSD host with **Platform: FreeBSD**.

## Manual test on a real FreeBSD host

Use a throwaway FreeBSD VM (the VM widget can create one) with OpenSSH enabled and a root or sudo/doas account. A doas admin needs `permit nopass <admin>` in `/usr/local/etc/doas.conf`: doas cannot be given a password by Bosun, so a rule that asks for one is refused with `NO_ELEVATION` and a message saying so.

1. **Detection.** Run `sh detect.sh` as root. Expect `os_type=freebsd`, the `freebsd-version` value in
   `os_version`, the kernel from `uname -r`, the model from `hw.model`, the CPU count from `hw.ncpu` and the RAM
   from `hw.physmem`.
2. **Collection.** Run `sh collect/probes.sh stat mem temp netdev diskstats df ip services system`. Each
   `@@BOSUN <name>` body must be one JSON document. Compare with `sysctl kern.cp_time`, `vmstat -H`,
   `netstat -ibn`, `df -k`, `ifconfig -a` and `service -e`.
3. **Power.** In Bosun, open the host menu and choose Restart. The host should reboot after a two-second delay.
   Repeat with Shutdown. If the SSH user needs a password for sudo/doas, the API must report `BOSUN_NOSUDO` rather
   than hanging.
4. **Provisioning (fresh).** Delete the test server record, add the host with **Provision**, an admin account and
   the default service/shell account names. The steps must include `Created service account`, `Enabled
   passwordless sudo`, `Public key installed`, `Key-based connection OK`, `Created the non-admin shell account`
   and either `Blocked port, agent, X11 and tunnel forwarding` or the sshd warning. Verify:
   - `pw usershow bosun-svc` exists; `sudo -n -u bosun-svc true` succeeds;
   - `/home/bosun-svc/.ssh/authorized_keys` holds exactly one Bosun key, mode 600;
   - `/usr/local/etc/sudoers.d/zz-bosun-bosun-svc` is mode 440 and `visudo -cf` accepts it;
   - `pw usershow bosun-user` exists, is not in `wheel`, has no password, and logs in with its key;
   - `sshd -t` accepts the new `Match User` block and forwarding is refused for `bosun-user`.
5. **Re-provision.** Run Provision again with **Replace earlier Bosun keys**. The prune step must report the
   removed key, keep a `.bosun-bak` copy, and the new key must still log in.
6. **Rollback.** Remove the accounts and files:
   `pw userdel bosun-svc`, `pw userdel bosun-user`, remove
   `/usr/local/etc/sudoers.d/zz-bosun-bosun-svc` and the Bosun `Match User` block (or the
   `/etc/ssh/sshd_config.d/60-bosun-shell-bosun-user.conf` drop-in), then `service sshd reload`.

## What the tests cover

`src/lib/os/freebsd-scripts.test.ts` runs `detect.sh` and `collect/probes.sh` against stubbed commands and checks
the parsed detection and the canonical snapshot over two polls. `src/lib/os/freebsd-import.test.ts` validates the
manifest as an upload, imports it through the real import route with a fake store, builds its adapter, and checks
the poller's unknown-platform handling. `src/lib/os/freebsd-widget.test.ts` runs a widget script keyed by
`files.freebsd`. `src/lib/os/freebsd-provision.test.ts` renders every provisioning script and drives the
orchestrator against a fake `sshExec`. See those files for the exact assertions.
