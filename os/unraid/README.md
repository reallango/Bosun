# Unraid — bundled OS package

This folder is the OS package for Unraid, shipped in the image next to `os/linux`, `os/freebsd` and `os/windows`.
Unraid runs Linux, so the package **extends** the Linux package instead of copying it:

```json
{ "id": "unraid", "extends": "linux", "requires": { "api": 5 } }
```

Everything that varies by OS comes from `os/linux`: the collector probe file and tiers, the `linux-proc` normalizer,
the terminal, power, Wake-on-LAN, detection and the shell-verification timeout. The package adds its own identity
(`Unraid`, label, icon), the provisioning model below, and the files that have to differ on Unraid. Widget packages
keep working unchanged: a widget that ships `files.linux` (or `commands.linux`, `include.linux`) runs on an Unraid host
through the platform chain `unraid -> linux`.

A file inside the package is read from the child folder first, then from the parent, so the scripts here replace the
Linux one of the same name and everything else is still Linux's. `provisioning` is the one section that **merges step
by step** with the parent: this package names `serviceAccount` and keeps Linux's `connectTest`, `serviceKeyTest`,
`shellAccount`, `shellVerify`, `keyPrune` and `keyRemove` unchanged. A file referenced from the parent's `provisioning`
is resolved the same way: `provision/shell-account.sh` and `provision/service-install-key.sh` come from this folder,
`provision/service-create.sh` and the other steps from `os/linux`.

OS API level 4 introduced `extends`; level 5 introduced `provisioning.mode` and the step-by-step merge of
`provisioning`. An older Bosun refuses this package with "needs OS API level 5" instead of misreading it.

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

## Provisioning: the same non-root accounts as everywhere else

Bosun does **not** use root on an Unraid host. It creates the same two accounts it creates on Linux:

| Account | What it is for | What it may do |
| --- | --- | --- |
| `bosun-svc` (`{{serviceAccount}}`) | every privileged action: collect, run commands, widgets | sudo, member of the admin group (`wheel`) and of `docker` |
| `bosun-user` (`{{shellAccount}}`) | every read script of the File Manager, the Custom Commands and the API terminals | no sudo, no admin group, no docker socket, no password; its login is verified after provisioning |

`root` stays the **administrator login**: it is what you type in Add Server, it is used once to create the two
accounts and to install their keys, and no key of Bosun's is left in `/root/.ssh/authorized_keys`. `sudo` exists on
Unraid 7.4.1, so the privileged steps run as `bosun-svc` with `sudo -n`, exactly like on Linux.

What is different is where the accounts have to live, and the package says so with:

```json
"provisioning": { "mode": "package", ... }
```

Core reads that and always takes the **package** provisioning path for Unraid, whatever `os.provisioning_mode` says,
because the legacy generators (`src/lib/ssh/shell-account.js`) cannot write an account that survives a reboot. Every
other platform keeps following the stored mode. The Unraid `serviceAccount` steps are the Linux ones (`admin-group`,
`account-check`, `create`, `unlock`, `docker-group`, `sudoers`, `install-key`) with this package's own file for two of
them:

- `provision/service-sudoers.sh` - the same rule and the same `sudo -n` check as Linux, plus a copy of the rule on the
  flash (only after `visudo` accepts it) so the boot restore can reinstall it;
- `provision/service-install-key.sh` - the key, the record on the flash, the `AllowUsers` entry, the boot hook, and
  the retirement of the earlier root key.

A host Bosun used to reach as root is migrated on the next Provision: `servers.ssh_user` becomes `bosun-svc`, `root` is
never reported as an old service account to delete, and the key Bosun installed for root is retired from
`/root/.ssh/authorized_keys` (on the flash, `/boot/config/ssh/root/authorized_keys`). Bosun matches that key by the
comment it generated for this host and the root account, `<host>-root`, exactly: every other key - another host's
`<other>-root`, an administrator's `admin-key`, anything without that exact comment - is left untouched, and a copy of
the file is kept as `authorized_keys.bosun-bak` before it is rewritten. This does not depend on Bosun's database (the
old key row is usually already gone) and it happens with `replace_keys` on or off, because a root key is not an
"earlier key of the service account". It waits until sshd accepts `bosun-svc` (see the safeguards below): while the
`AllowUsers` edit is not in effect, that root key is the way back in.

## Why the Linux scripts are not enough

`provision/shell-account.sh` and `provision/service-install-key.sh` here replace the Linux ones. On Unraid the Linux
scripts produce accounts that cannot log in and do not survive a reboot:

1. **Unraid runs from RAM.** `/etc/passwd`, `/etc/shadow`, `/etc/sudoers.d`, `/etc/ssh/sshd_config` and every home
   under `/home` are rebuilt at boot. Only `/boot` (the USB flash, mounted vfat with `fmask=0177 dmask=0077`) and
   `/boot/config` persist. vfat has no modes, no owner and no symlinks.
2. **sshd is locked down.** `AllowUsers root`, and the file does not `Include sshd_config.d`, so a new account cannot
   log in until it is added to `AllowUsers` and sshd is reloaded.
3. **A home on `/boot` is unusable** (vfat, `StrictModes`). The home goes in RAM, the source of truth on `/boot`.
4. `/root/.ssh` is a symlink into `/boot/config/ssh/root`, which is why root's keys persist. Nothing here writes to it:
   the accounts have their own homes, and an old `<host>-root` key is retired through the symlink.

## What provisioning writes, and where

RAM (lost at reboot, rebuilt from `/boot` by the boot hook):

| Path | What |
| --- | --- |
| `/etc/passwd`, `/etc/shadow` | both accounts, uid picked from 1001 up (1000 when free) and recorded, shell `/bin/bash` (or `/bin/sh`), password `*` (locked) |
| `/home/<user>` | home, mode 755, owner `<user>`. Never on `/boot`: vfat cannot hold a home (`StrictModes`) |
| `/home/<user>/.ssh/authorized_keys` | the account's key, mode 600 |
| `/etc/ssh/sshd_config` | both accounts added to the `AllowUsers` line; a `Match User <shellAccount>` block at the end |
| `/etc/group` | `bosun-svc`: the admin group (`wheel`) and `docker`; `bosun-user`: `users` only, admin-like groups removed |
| `/etc/sudoers.d/zz-bosun-bosun-svc` | `bosun-svc ALL=(ALL) NOPASSWD:ALL`, mode 440 |

Flash (`/boot/config`, survives every boot):

| Path | What |
| --- | --- |
| `/boot/config/bosun/service-account/<user>.conf` | `kind=service`, `user=`, `uid=`, `group=`, `shell=`, `groups=` |
| `/boot/config/bosun/service-account/<user>.authorized_keys` | the key to reinstall |
| `/boot/config/bosun/service-account/<user>.sudoers` | the sudo rule, saved only after `visudo` accepts it |
| `/boot/config/bosun/shell-account/<user>.conf` | `user=`, `uid=`, `group=`, `shell=` (no `kind`, no `groups`) |
| `/boot/config/bosun/shell-account/<user>.authorized_keys` | the key to reinstall |
| `/boot/config/bosun/restore-accounts.sh` | rebuilds every recorded account, run from the `go` file |
| `/boot/config/bosun/go.orig` | one-time copy of the original `go` file (never overwritten) |
| `/boot/config/go` | a block between `# BOSUN-ACCOUNTS-BEGIN` and `# BOSUN-ACCOUNTS-END` that calls the restore script |
| `/var/log/bosun-accounts.log` | what the restore script did at boot (RAM, for diagnosis) |

The shell account is **not** in any admin group: no `sudo`, `wheel`, `admin`, `docker`, `lxd`, `libvirt`, `disk`,
`root` or `shadow`. `src/lib/ssh/shell-account.js` lists the groups that count as admin, and `shellVerify` logs in as
the account after provisioning to prove it (uid not 0, no sudo, no docker socket). The service account is the
opposite by design: it needs sudo and the docker socket, and it is never used for an unprivileged read.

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
recorded under `/boot/config/bosun/service-account` and `/boot/config/bosun/shell-account` - the service account
first, then the shell account, the same order provisioning uses - reinstalls the sudo rule when `visudo` accepts it,
and reloads sshd at the end, so the accounts work before you can open a session. It is safe to run twice, it logs to
`/var/log/bosun-accounts.log`, and it never fails the boot: every step is guarded, and a missing file is logged and
skipped.

A manual setup that already lives in `go` (for example a `# BOSUN-BEGIN` / `# BOSUN-END` block from an older
hand-written script) is left alone: only the marked `BOSUN-ACCOUNTS` block is ours, and the file's other lines, its
order and its mode are preserved.

## The uid of the account

`service-create.sh` does not pass `-u`, so `useradd` takes the next free uid from `/etc/login.defs` (1000 on Unraid)
and skips every uid already in `/etc/passwd`; it is never reused. The account's uid is then recorded in its `.conf` on
the flash and the boot restore recreates the account with that same uid, so file ownership survives a reboot. The
non-admin shell account picks the first free uid from 1001 the same way.

## The root-lockout safeguards

Editing `sshd_config` can lock everyone out, so the scripts are paranoid:

- the edit is made on a temporary copy, `sshd -t -f <copy>` validates it, and only then is it installed;
- if validation fails, the original file is restored byte for byte and the script prints `BOSUN_SSHD_UNCHANGED` (the
  run continues; the account is still created and persisted, so the next boot retries the sshd edit);
- `root` is never removed from `AllowUsers` and the line is never duplicated; if there is no `AllowUsers` line at all,
  one is **not** added (an Unraid host without it does not restrict logins, and adding it could exclude other
  accounts);
- the `Match User <shellAccount>` block is appended at the very end, after any existing `Match Group root` block,
  because `Match` blocks must be last; the begin/end comment markers make it idempotent and removable. The service
  account gets **no** `Match` block: Bosun opens direct-tcpip channels with that key (the VM console), which
  `AllowTcpForwarding no` would break. Its key is only ever used by Bosun;
- sshd is reloaded with `/etc/rc.d/rc.sshd reload`, then `kill -HUP $(cat /var/run/sshd.pid)`, and only if both are
  missing is the reload skipped (the edit is already on disk and a reboot applies it);
- the account is created **before** the sshd edit and the boot hook is installed **before** the account is recreated,
  so a failure never leaves a half-recorded account;
- the earlier root key is retired **after** `sshd -t` accepted the `AllowUsers` edit for `bosun-svc`. While that edit is
  not in effect (`BOSUN_SSHD_UNCHANGED`) the key stays and the step prints `BOSUN_ROOT_KEYS_DEFERRED`, because it is
  the way back in; the next Provision removes it once sshd accepts the account.

## Removing an account

Neither removal is wired into `os.json`, and it cannot be: no OS package has a provisioning step that deletes an
account (the manifest only has `removeAccountHint`, a text shown when an old account is replaced; `keyPrune` and
`keyRemove` only retire keys). Deleting the RAM account alone is not enough on Unraid either: the boot restore would
recreate it from the flash at the next reboot. So the package ships two scripts to run by hand as root:

```sh
sh os/unraid/provision/service-account-remove.sh bosun-svc
sh os/unraid/provision/shell-account-remove.sh bosun-user
```

`service-account-remove.sh` handles either kind: it removes the `AllowUsers` entry and the `Match` block (shell
account), the account and its home, the record, key and sudo-rule files under `/boot/config/bosun`, the rule in
`/etc/sudoers.d`, and - when nothing else is recorded - the `BOSUN-ACCOUNTS` block and the restore script. `go.orig`
is kept, `sshd_config` is validated with `sshd -t` and rolled back if the edit fails. It prints
`BOSUN_ACCOUNT_REMOVED` or `BOSUN_ACCOUNT_ABSENT`; exit code 20 is an unsafe name, 21 something could not be removed.

To do it entirely by hand for the service account:

```sh
userdel -r bosun-svc
rm -f /etc/sudoers.d/zz-bosun-bosun-svc
rm -f /boot/config/bosun/service-account/bosun-svc.conf
rm -f /boot/config/bosun/service-account/bosun-svc.authorized_keys
rm -f /boot/config/bosun/service-account/bosun-svc.sudoers
# remove "bosun-svc" from the AllowUsers line of /etc/ssh/sshd_config
sshd -t && /etc/rc.d/rc.sshd reload
# when no other account is recorded: remove the "# BOSUN-ACCOUNTS-BEGIN" ... "# BOSUN-ACCOUNTS-END" block from
# /boot/config/go (or restore go.orig) and delete /boot/config/bosun/restore-accounts.sh
```

## Files

```
unraid/
  os.json                          manifest (identity, provisioning.mode, the rest inherited)
  README.md                        this file
  provision/
      shell-account.sh               the non-admin shell account: RAM account, /boot record, sshd, boot hook
      shell-account-remove.sh        manual removal of the shell account (not wired into os.json)
      service-create.sh              the Linux step, with bash only when the host has it
      service-sudoers.sh             the sudo rule + its copy on the flash (visudo first)
      service-install-key.sh         the key, the /boot record, AllowUsers, the boot hook and the restore script
      service-account-remove.sh      manual removal of either account (not wired into os.json)
      key-prune.sh                   list/prune keys (getent, so root's /root symlink works too)
      key-remove.sh                  remove chosen keys (getent, so root's /root symlink works too)
```

`key-prune.sh` and `key-remove.sh` resolve the home with `getent passwd` instead of assuming `/home/<account>`, so the
migration step can retire an old key from root's home (`/root`, a symlink into `/boot`) as well as from
`/home/bosun-svc`.

`service-create.sh` is the Linux step with one change: the account's shell is `/bin/bash` when the host has it and
`/bin/sh` otherwise, the same rule `shell-account.sh` uses. Unraid always has bash, so this only matters on a host
without it - and it keeps the sandbox tests independent of the machine that runs them.

`shell-account.sh` keeps the contract of the Linux script: the same template values (`{{shellAccount}}`,
`{{privilegedAccount}}`, `{{publicKey}}`, `replaceKeys`), `BOSUN_SHELL_OK` on success and the same
`BOSUN_SSHD_RESTRICTED` / `BOSUN_SSHD_UNCHANGED` / `BOSUN_SSHD_NOINCLUDE` tokens, so the `shellAccount` step in
`os.json` (inherited from Linux) maps the result without a change. New exit codes: `15` a file under
`/boot/config/bosun` could not be written, `16` the boot hook could not be installed, `20` the account name is unsafe.

`service-install-key.sh` keeps the Linux contract too (`BOSUN_KEY_INSTALLED`, exit codes 11-14 for the account steps)
and adds `BOSUN_UNRAID_PERSISTED`, `BOSUN_UNRAID_NO_HOOK`, `BOSUN_SSHD_ADDED` and `BOSUN_SSHD_UNCHANGED`, which the
`install-key` outcomes in `os.json` map to a step or a warning. `service-sudoers.sh` adds
`BOSUN_SUDOERS_PERSISTED` / `BOSUN_SUDOERS_NOT_PERSISTED`. The two scripts write the same
`/boot/config/bosun/restore-accounts.sh`: the service step writes it with a branch for both kinds, the shell step
reuses it when it is already there and only writes the shell-only copy when it is not.

## Tests

`src/lib/os/unraid-shell-account.test.ts` and `src/lib/os/unraid-service-account.test.ts` run the real scripts with
`sh` against a sandbox (`src/lib/os/unraid-account-sandbox.ts`): `/etc` and `/boot` are ordinary folders under
`BOSUN_ROOT`, and `useradd`, `usermod`, `gpasswd`, `userdel`, `getent`, `id`, `chown`, `visudo`, `sudo`, `sshd` and
the sshd reload command are shell stubs on `PATH`. They cover a fresh host, a second run, key replacement, a `go` file
with a manual block and one without `emhttp`, a failing `sshd -t` (full rollback), a simulated reboot (empty
`/etc/passwd`) rebuilt by the restore script, an existing account, an existing admin group, a `visudo` that rejects
the rule, a missing `docker` group, both accounts on one `AllowUsers` line, and the removal scripts. The shell script
is run with both `sh` and `bash` (Unraid's `/bin/sh` is bash; the image that builds Bosun ships BusyBox `sh` only, so
the bash run is skipped there). `BOSUN_ROOT`, `BOSUN_SSHD_RELOAD` and `BOSUN_ACCOUNT_SHELL` exist for those tests
only; on a host the scripts use the real paths and pick `/bin/bash` when it exists, `/bin/sh` otherwise.

**Not yet run on a real Unraid host.** Everything above was verified against the sandbox and against the files read
from a live 7.4.1 host (the sshd configuration, the `go` file, the `/root/.ssh` symlink, `useradd`, `sudo`, `visudo`);
the first real run must be on a throwaway Unraid VM.
