# Unraid — bundled OS package

This folder is the OS package for Unraid, shipped in the image next to `os/linux`, `os/freebsd` and `os/windows`.
Unraid runs Linux, so the package **extends** the Linux package instead of copying it:

```json
{ "id": "unraid", "extends": "linux", "requires": { "api": 5 } }
```

Everything that varies by OS comes from `os/linux`: the collector probe file and tiers, the `linux-proc` normalizer,
the terminal, power, Wake-on-LAN, detection and the shell-verification timeout. The package adds its own identity
(`Unraid`, label, icon), the privileged-account rule below, and the files that have to differ on Unraid. Widget
packages keep working unchanged: a widget that ships `files.linux` (or `commands.linux`, `include.linux`) runs on an
Unraid host through the platform chain `unraid -> linux`.

A file inside the package is read from the child folder first, then from the parent, so the scripts here replace the
Linux one of the same name and everything else is still Linux's. `provisioning` is the one section that **merges step
by step** with the parent: this package names `serviceAccount` and keeps Linux's `connectTest`, `serviceKeyTest`,
`shellAccount`, `shellVerify`, `keyPrune` and `keyRemove` unchanged.

OS API level 4 introduced `extends`; level 5 introduced `serviceAccount.adminAccount` and the step-by-step merge of
`provisioning`. An older Bosun refuses this package with "needs OS API level 5" instead of misreading it.

## Identity

The canonical `os_type` is decided when a host is scanned, by one rule in the Linux detection and probe scripts:

- a non-empty `/etc/unraid-version` means `unraid` (it wins over `/etc/os-release`);
- otherwise the `ID` from `/etc/os-release`, lowercased, with `pop` and `linuxmint` mapped to `ubuntu` and
  `raspbian` to `debian`; an empty id means `generic`.

Unraid 7 reports `ID="unraid-os"` in `/etc/os-release`, so the `unraid-version` check is what identifies it. The
Detect OS button and the poller's `system` section report the same value; the poller moves a host still on the
default `linux` platform to `unraid` on its next poll.

## Provisioning: there is no separate service account

On every other OS Bosun creates a service account (`bosun-svc`) and logs in as it with its own key. Unraid allows
only `root` to log in over SSH (`AllowUsers root` in `/etc/ssh/sshd_config`), so the package says:

```json
"serviceAccount": { "adminAccount": true, ... }
```

Core reads that flag and:

- runs every privileged step as the admin login itself (`{{privilegedAccount}}` is the admin user, here `root`), with
  no sudo (`as: root` is a direct root login on Unraid);
- records `servers.ssh_user = root` and labels the key `<host>-root`;
- still creates the non-admin shell account (`shell_account`) with its own key, because every read script of the File
  Manager, the Custom Commands and the API terminals runs as that account.

Because the legacy path (hard-coded generators in `src/lib/ssh/shell-account.js`) cannot express that, the flag also
forces the **package** provisioning path for Unraid whatever `os.provisioning_mode` says. Every other platform keeps
following the stored mode.

`provision/service-admin-login.sh` checks that the admin login really is root and stops the run with
`ADMIN_ACCOUNT_NOT_ROOT` otherwise; `provision/service-install-key.sh` installs the key for that login.

## Why the Linux shell-account script is not enough

`provision/shell-account.sh` here replaces `os/linux/provision/shell-account.sh`. On Unraid the Linux one produces an
account that cannot log in and does not survive a reboot:

1. **Unraid runs from RAM.** `/etc/passwd`, `/etc/shadow`, `/etc/sudoers.d`, `/etc/ssh/sshd_config` and every home
   under `/home` are rebuilt at boot. Only `/boot` (the USB flash, mounted vfat with `fmask=0177 dmask=0077`) and
   `/boot/config` persist. vfat has no modes, no owner and no symlinks.
2. **sshd is locked down.** `AllowUsers root`, and the file does not `Include sshd_config.d`, so a new account cannot
   log in until it is added to `AllowUsers` and sshd is reloaded.
3. **A home on `/boot` is unusable** (vfat, `StrictModes`). The home goes in RAM, the source of truth on `/boot`.
4. `/root/.ssh` is a symlink into `/boot/config/ssh/root`, which is why root's keys persist; the key must be written
   **through** the symlink, never by replacing it.

## What provisioning writes, and where

RAM (lost at reboot, rebuilt from `/boot` by the boot hook):

| Path | What |
| --- | --- |
| `/etc/passwd`, `/etc/shadow` | the account, uid picked from 1001 up and recorded, shell `/bin/bash`, password `*` (locked) |
| `/home/<user>` | home, mode 700, owner `<user>` |
| `/home/<user>/.ssh/authorized_keys` | the shell account's key, mode 600 |
| `/etc/ssh/sshd_config` | the user added to the `AllowUsers` line and a `Match User <user>` block at the end |
| `/etc/group` | membership in `users` (gid 100, the shares group); admin-like groups removed |

Flash (`/boot/config`, survives every boot):

| Path | What |
| --- | --- |
| `/boot/config/bosun/shell-account/<user>.conf` | `user=`, `uid=`, `group=`, `shell=` |
| `/boot/config/bosun/shell-account/<user>.authorized_keys` | the key(s) to reinstall |
| `/boot/config/bosun/restore-accounts.sh` | rebuilds every recorded account, run from the `go` file |
| `/boot/config/bosun/go.orig` | one-time copy of the original `go` file (never overwritten) |
| `/boot/config/go` | a block between `# BOSUN-ACCOUNTS-BEGIN` and `# BOSUN-ACCOUNTS-END` that calls the restore script |
| `/boot/config/ssh/root/authorized_keys` | root's keys (through the existing `/root/.ssh` symlink) |
| `/var/log/bosun-accounts.log` | what the restore script did at boot (RAM, for diagnosis) |

The account itself is **not** in any admin group: no `sudo`, `wheel`, `admin`, `docker`, `lxd`, `libvirt`, `disk`,
`root` or `shadow`. `src/lib/ssh/shell-account.js` lists the groups that count as admin, and `shellVerify` logs in as
the account after provisioning to prove it (uid not 0, no sudo, no docker socket).

## The boot flow

```
rc.M starts sshd  ->  rc.local runs /boot/config/go
                      ... your lines ...
                      # BOSUN-ACCOUNTS-BEGIN
                      if [ -f /boot/config/bosun/restore-accounts.sh ]; then /bin/sh ... >/dev/null 2>&1; fi
                      # BOSUN-ACCOUNTS-END
                      /usr/local/sbin/emhttp &
```

`go` is a bash script run by `rc.local` **after** `rc.M` started sshd, which is why the block goes before the final
`/usr/local/sbin/emhttp` line (or at the end when there is no such line). The restore script recreates every account
recorded under `/boot/config/bosun/shell-account` and reloads sshd at the end, so the account works before you can
open a session. It is safe to run twice, it logs to `/var/log/bosun-accounts.log`, and it never fails the boot: every
step is guarded, and a missing file is logged and skipped.

A manual setup that already lives in `go` (for example a `# BOSUN-BEGIN` / `# BOSUN-END` block from an older
hand-written script) is left alone: only the marked `BOSUN-ACCOUNTS` block is ours, and the file's other lines, its
order and its mode are preserved.

## The root-lockout safeguards

Editing `sshd_config` can lock everyone out, so the script is paranoid:

- the edit is made on a temporary copy, `sshd -t -f <copy>` validates it, and only then is it installed;
- if validation fails, the original file is restored byte for byte and the script prints `BOSUN_SSHD_UNCHANGED` (the
  run continues; the account is still created and persisted, so the next boot retries the sshd edit);
- `root` is never removed from `AllowUsers` and the line is never duplicated; if there is no `AllowUsers` line at all,
  one is **not** added (an Unraid host without it does not restrict logins, and adding it could exclude other
  accounts);
- the `Match User <user>` block is appended at the very end, after any existing `Match Group root` block, because
  `Match` blocks must be last; the begin/end comment markers make it idempotent and removable;
- sshd is reloaded with `/etc/rc.d/rc.sshd reload`, then `kill -HUP $(cat /var/run/sshd.pid)`, and only if both are
  missing is the reload skipped (the edit is already on disk and a reboot applies it);
- the account is created **before** the sshd edit and the boot hook is installed **before** the account is recreated,
  so a failure never leaves a half-recorded account.

## Removing it by hand

The removal script is not wired into `os.json`: Bosun has no provisioning step that deletes a shell account (clearing
a server's `shell_user` leaves the account on the host). Run it yourself as root, from a checkout of this folder:

```sh
sh os/unraid/provision/shell-account-remove.sh bosun-user
```

It undoes everything: the `AllowUsers` entry, the `Match` block (validated with `sshd -t`, rolled back if it fails),
the account and its home, the two files under `/boot/config/bosun/shell-account`, and - when it was the last recorded
account - the `BOSUN-ACCOUNTS` block and the restore script. `go.orig` is kept. It prints `BOSUN_SHELL_REMOVED` or
`BOSUN_SHELL_ABSENT`.

To do it entirely by hand:

```sh
userdel -r bosun-user
rm -f /boot/config/bosun/shell-account/bosun-user.conf /boot/config/bosun/shell-account/bosun-user.authorized_keys
# remove "bosun-user" from the AllowUsers line and the "# BOSUN-SHELL-BEGIN bosun-user" ... "# BOSUN-SHELL-END bosun-user" block
sshd -t && /etc/rc.d/rc.sshd reload
# remove the "# BOSUN-ACCOUNTS-BEGIN" ... "# BOSUN-ACCOUNTS-END" block from /boot/config/go (or restore go.orig)
```

## Files

```
unraid/
  os.json                          manifest (identity, adminAccount, the rest inherited)
  README.md                        this file
  provision/
    shell-account.sh               the non-admin shell account: RAM account, /boot record, sshd, boot hook
    shell-account-remove.sh        manual removal (not wired into os.json)
    service-admin-login.sh         refuses an admin login that is not root
    service-install-key.sh         root's key, written through the /root/.ssh symlink
    key-prune.sh                   list/prune root's Bosun keys (getent, not /home/root)
    key-remove.sh                  remove chosen root keys (getent, not /home/root)
```

`shell-account.sh` keeps the contract of the Linux script: the same template values (`{{shellAccount}}`,
`{{privilegedAccount}}`, `{{publicKey}}`, `replaceKeys`), `BOSUN_SHELL_OK` on success and the same
`BOSUN_SSHD_RESTRICTED` / `BOSUN_SSHD_UNCHANGED` restriction tokens, so the `shellAccount` step in `os.json`
(inherited from Linux) maps the result without a change. New exit codes: `15` a file under `/boot/config/bosun`
could not be written, `16` the boot hook could not be installed, `20` the account name is unsafe.

## Tests

`src/lib/os/unraid-shell-account.test.ts` runs the real script with `sh` against a sandbox: `/etc` and `/boot` are
ordinary folders under `BOSUN_ROOT`, and `useradd`, `usermod`, `gpasswd`, `getent`, `id`, `chown`, `sshd` and the
sshd reload command are shell stubs on `PATH`. It covers a fresh host, a second run, key replacement, a `go` file
with a manual block and one without `emhttp`, a failing `sshd -t` (full rollback), a simulated reboot (empty
`/etc/passwd`) rebuilt by the restore script, an existing account and an existing admin group. It runs the script
with both `sh` and `bash` (Unraid's `/bin/sh` is bash; the image that builds Bosun ships BusyBox `sh` only, so the
bash run is skipped there). `BOSUN_ROOT`, `BOSUN_SSHD_RELOAD` and `BOSUN_ACCOUNT_SHELL` exist for those tests only; on
a host the script uses the real paths and picks `/bin/bash` when it exists, `/bin/sh` otherwise.

**Not yet run on a real Unraid host.** Everything above was verified against the sandbox and against the files read
from a live 7.4.1 host (the sshd configuration, the `go` file, the `/root/.ssh` symlink); the first real run must be
on a throwaway Unraid VM.
