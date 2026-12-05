# FreeBSD — sample third-party OS package

This folder is a complete OS package for FreeBSD. It is the worked example for
[Creating an OS package](../../create-an-os-package.md) and the proof that a new OS is a package, not a change to
Bosun.

> **NOT verified on a real FreeBSD host.** No FreeBSD machine was available while this example was written. Every
> script is exercised by the automated tests with **stubbed commands** (a temporary `PATH` with fake `uname`,
> `sysctl`, `df`, `netstat`, `ifconfig`, `service` and `freebsd-version`). The provisioning scripts are rendered and
> driven through the package orchestrator against a fake `sshExec`; they have never run against `pw(8)`, `visudo`,
> `sshd` or a real `authorized_keys` on FreeBSD. Treat this as a starting point, not a supported package. Run the
> manual procedure below on a throwaway VM before relying on it.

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
os_freebsd/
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
  `df -P -k` and `service -e`.

## Install it

1. Zip the folder so `os.json` is at the top of the zip (or inside one top-level folder):

   ```bash
   cd docs/examples && zip -r os_freebsd.zip os_freebsd
   ```

2. In Bosun, open **Settings → OS packages → Import**, choose the zip, review every file and its SHA-256, and
   confirm.
3. Add a FreeBSD host with **Platform: FreeBSD**.

## Manual test on a real FreeBSD host

Use a throwaway FreeBSD VM (the VM widget can create one) with OpenSSH enabled and a root or sudo/doas account.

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
