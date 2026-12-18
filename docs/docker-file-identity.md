# File identity for Docker containers and stacks

## The problem

On a Docker host several containers and your own account often need to read and write the same files: application data,
downloads, media, a shared folder. The ownership and permissions rarely line up. Many images cannot choose which user or
which umask they write files with, so a file written by a container may belong to `root` or to a user that does not exist on
the host, and your account cannot change it without `sudo`.

The Docker widget has a **File identity** setting for a container and for a stack. It tells the container which user and
group new files should belong to, and which umask to use.

## What it does, and what it does not

It applies to files written **from now on**. It never changes a file that already exists: no `chown`, no `chmod`, no
recursive permission change. If a folder already holds files with the wrong owner, fixing them is a separate job you do
yourself.

It also cannot make every image obey. An image that starts as `root` and never reads `PUID`/`PGID` will keep writing as
`root`; for those images only group access can be arranged. The compatibility note printed after you create or save the container says what the
image is likely to do.

## The four modes

| Mode | What it does | When to use it |
| --- | --- | --- |
| `env` (default) | Adds `PUID`, `PGID` and, when a umask is set, `UMASK` to the container's environment. | LinuxServer-style images (`linuxserver/...`), which read these variables and drop to that user themselves. |
| `user` | Runs the container with `--user=<uid>:<gid>`. | Images that work as a non-root user and do not need to start as root. |
| `env+user` | Does both. | Images that read `PUID`/`PGID` but also work when Docker starts them as that user. |
| `groups` | Adds only the groups (`--group-add`), not a user. | Images that must start as root. The container keeps running as root, but it can read and write files that belong to the added groups. |

In `env`, `user` and `env+user` modes the extra groups are added as well. The identity also writes these labels on the
container, so an edit can rebuild the same setting instead of showing the derived environment variables as if you had typed
them:

- `bosun.identity.uid`, `bosun.identity.gid`
- `bosun.identity.umask` (absent when there is none)
- `bosun.identity.groups` (absent when there are none)
- `bosun.identity.mode` (`env`, `user`, `env+user` or `groups`)
- `bosun.identity.preset` (`unraid`, `unraid-open` or `custom`)

## Presets

- **Unraid: nobody:users (99:100), group-writable (umask 002)** — the usual choice on Unraid. Files are written as
  `nobody:users` and the group can write them, which matches Unraid's shared folders.
- **Unraid: nobody:users, open like a public share (umask 000)** — the same user and group, but everyone can read and write
  the new files. Use it only for a share that is meant to be open.
- **Custom** — type the uid, gid and umask yourself. The uid and gid must be 1-65535; `0` (root) is refused, because a file
  identity of root is the problem, not the fix.

The umask is 3 or 4 octal digits, for example `002` (the group can write) or `022` (only the owner can write).

## How it appears on Unraid

On an Unraid host the widget also writes its dockerMan template. The `PUID`, `PGID` and `UMASK` variables and the
`bosun.identity.*` labels appear on Unraid's own Docker edit page like any other variable or label, so you can see what the
container was created with.

## Images that must start as root

Some images refuse to start as a non-root user: they need to bind a low port, change ownership of their own folders, or run
a service manager. Do not use the `user` mode for them. Use `groups` and add the gid that owns the shared folder (and, if it
helps, the gid of the folder's group). The container keeps its root user but can read and write the shared files through the
group. The files it creates will still belong to root unless the image itself drops privileges.

## Risky groups

A supplementary group can give a container more access than it should have. The group `0` (root's group) and the groups
`root`, `docker`, `sudo`, `wheel`, `adm` and `disk` are treated like an extra capability: they need the elevated action
(`docker.privileged`) and are listed in the risk warning. An ordinary gid such as `44` or `1000` is not risky.

## Stacks

A stack has the same setting, written as override lines:

```
identity.preset=unraid
identity.mode=env
identity.groups=44
```

For a custom identity add `identity.uid`, `identity.gid` and `identity.umask`. In `user` and `env+user` modes name the
services that should also run as that user, because forcing the user on every service would break images that need root:

```
identity.mode=user
identity.user=web,worker
```

The stack's override adds the environment, the groups and the labels to every service of the compose file, and the `user`
only to the services named in `identity.user`. It is a plain merge, so environment variables, labels and groups the compose
file already sets are kept. If the compose file sets `PUID`, `PGID` or `UMASK` and the identity replaces one, the deploy
message names the service and the variable.

## Checking an image before you choose

The widget checks the image on the host when it creates or saves the container and suggests a mode:

- a LinuxServer vendor label, a LinuxServer build label, or `PUID`/`PGID` already in the image environment: the image reads
  them, so `env` is suggested;
- a non-empty numeric `Config.User` that is not root: the image already runs as that user, so `user` is suggested;
- otherwise the image starts as root and does not read `PUID`/`PGID`: only group access can be arranged, so `groups` is
  suggested.

If the image is not on the host yet, pull it first; the check cannot see it before that.

## Checking what was actually written

The identity is a request. The check answers whether the files these containers wrote really have that owner, group and
mode. It only reports: it never chowns or chmods anything, and it never opens a file. It reads metadata with `find` and
`stat` only.

### What is checked

- Only writable bind mounts and named volumes of the container. Read-only mounts, files (not folders), the Docker socket
  and the host's system paths (`/`, `/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/run`, `/var/lib/docker`) are skipped.
  Symlinks are not followed, and a scan does not cross into another filesystem (`find -xdev`). The result lists the roots
  it scanned.
- Bosun runs as its service account. A folder that account cannot read is not treated as empty: it is listed in
  `unreadable` (at most 25 paths) and is not scanned. Permission errors inside a readable folder are counted as
  `unreadableEntries` (the paths themselves are not kept). Either makes the result `"partial": true`; the panel shows the
  note, and the list badge says "could not check all folders" (or "can't check" when every root was unreadable). A partial
  result does not advance the marker.
- For every entry, the owner uid must equal `bosun.identity.uid` and the group gid `bosun.identity.gid`.
- The mode rule uses the entry's own owner permission bits and the umask: the group bits must equal
  `owner_bits & ~umask_group`, the other bits `owner_bits & ~umask_other`. Files and folders use the same rule. A mode
  issue is **wider** when the entry has a group or other bit the rule does not (for example `0666` where `0664` is
  expected): that is a mismatch. It is **narrower** when the entry only lacks bits the rule would allow (for example a
  `0755` folder where `0775` is expected): that is informational, not a mismatch. A non-folder whose group and other bits
  are both zero (`0600`, `0400`, `0700`) is treated as a deliberately private file and skipped by the mode check entirely.
  Without a umask label the mode is not checked and the result says "no umask set".
- **Only owner, group and wider modes are mismatches.** The headline and the list badge count those entries only
  (`counts.total`). Narrower modes are reported separately as `counts.modeNarrower`; `counts.info` counts entries whose
  only issue is narrower. `counts.mode` remains `modeWider + modeNarrower` for compatibility. In the panel, Owner, Group
  and "Too open (wider)" are the red mismatch rows; "Stricter than expected (info)" is the muted row.

### Quick and full

- **Quick** (the default) checks only entries newer than the last check's marker; with no marker yet, entries modified in
  the last 24 hours. It is bounded and incremental, so it is safe to run after every action.
- **Full** checks every entry under the writable mounts, so it also finds files written before the identity was set. It is
  the expensive one and stays a button you press.

The marker is `$HOME/.bosun/identity/<container>.marker`, in the service account's own state directory (mode 0700), never
inside a shared folder: the check must not write into the folders it inspects. The new marker's timestamp is taken at the
start of a scan (a temporary file, renamed over the old marker only when the scan completed), so a file written during the
scan is not missed next time. A capped or partial scan does not advance the marker.

### Limits

- Quick: 10 seconds and 200,000 entries. Full: 120 seconds and 5,000,000 entries.
- `nice -n 19` and `ionice -c3` are used when the host has them (BusyBox hosts may not).
- Each `find` runs under `timeout` with the time left in the run, so a walk that finds few new files is still stopped at
  the wall limit. When `timeout` is not on the host the check runs without it and says so in the note.
- When a limit stops a scan the result says `"complete": false` and the panel says "stopped at the time limit" (or at the
  entry limit). The marker is not advanced, so the next quick check covers the same files again.
- An unreadable root or entry makes `"partial": true` but leaves `"complete": true` for what was scanned; the marker is
  not advanced for the unreadable part.
- At most 25 example paths are kept, each at most 500 characters, with control characters escaped. Mismatch examples
  come first, then at most 5 informational examples (marked `"info": true`); the total stays at 25. The counts cover the
  entries examined.

### Results and the badge

- A full check writes `$HOME/.bosun/identity/<container>.last.full.json`; a quick check writes
  `<container>.last.quick.json` (both mode 0600, written atomically). A quick check never replaces a full result, so a
  quick check that finds nothing new cannot hide old mismatches. A result from before this split (`<container>.last.json`)
  is read as the quick one when no quick file exists.
- The list badge is deliberately short: `3 mismatches`, `identity OK`, `OK`, `can't check`, `no folders`, `not checked`,
  `check incomplete`, `no new mismatches`, `2 new mismatches` or `2 new since`. The date and the full explanation are in
  the badge's tooltip and in the File identity panel, which shows the full and quick blocks separately with their
  timestamps, counts and notes. A narrow card can put the badge on its own line instead of shrinking the container name.
- `OK` means the newest full check has no mismatches but does have informational (narrower) entries; its tooltip says
  "M items are stricter than the umask would give (informational)". `identity OK` means no mismatches and no such info.
- If a full result exists, the tooltip/panel show its count and time, for example
  `3 mismatches, full check 2026-12-18 06:20`. If a newer quick result has mismatches, `2 new since quick check
  2026-12-18 07:00` is added; a newer quick result with none does not change the full count.
- If only a quick result exists, the badge says `2 new mismatches` or `no new mismatches`; the tooltip/panel explain that
  it only looked at new files and a full check is needed for older ones. It never says "identity OK" for a quick-only
  result.
- "identity OK" means the newest full check is complete, not partial, found no mismatches, and any newer quick check also
  found none.
- Never checked: "not checked yet".

### When it runs

- On demand: "Check new files now" (quick) and "Check everything" (full) on the container's **File identity** tab.
- Automatically, a quick check after a Bosun-initiated **stop, restart, recreate/edit or update** of a container that has
  an identity. It runs in the background with every file descriptor redirected: it never slows, fails or changes the
  result of the action, and its own failure is swallowed.
- Optional schedule: **Settings → Schedules → "File identity check"** runs a quick check for every container. It is off
  until you add an interval. Containers without an identity are skipped (the check says so).
- Bosun cannot see starts and stops done outside Bosun (the Docker CLI, another tool, a host reboot); those do not
  trigger a check.

### Why the default is quick

A quick check is bounded and incremental, so it is safe to run automatically. The full scan is the expensive one and stays
manual.

### Caveats

- A private file such as a secret key can legitimately be `0600` where the rule expects `0664`; Bosun skips the mode
  check for non-folders whose group and other bits are both zero, so this is not reported at all. Other narrower modes
  are informational only, because an app may create its own files stricter than the umask. They only matter if group
  members need to write there; the panel shows them in the muted "Stricter than expected (info)" row.
- Named volumes are not readable by Bosun's non-root service account: their `Mountpoint` lives under
  `/var/lib/docker/volumes`, and `/var/lib/docker` is root-only. The check keeps the volume root and reports it as
  unreadable (badge "can't check", panel explains it) instead of claiming it is clean. Bind mounts are the supported case;
  a bind source whose parent is not traversable is reported the same way. On Unraid Bosun runs as root, so `appdata` and
  the user shares are readable.
- A container with no writable bind or volume mounts is not "identity OK": the result sets `"noFolders": true`, the note
  says "this container has no writable folders to check", and the badge says "no folders to check".
- On Unraid, user shares sit on a FUSE layer (`/mnt/user/...`): some ownership and permissions you see are the share's,
  not the container's. A container that writes through `/mnt/user` may look wrong even when it writes correctly; check the
  disk path (`/mnt/disk...`) when you need certainty.
- Files written before the identity was set show up only in a full check. A quick check starts at the marker, so it cannot
  see them.
- A container that starts as root and ignores `PUID`/`PGID` keeps writing as root; the check reports it. The identity
  cannot make every image obey.

### Future: optional fix on restart (not built)

A later phase could offer to fix mismatched ownership and modes on restart. It is not built, and it would be off by
default: changing files is a destructive action that needs its own confirmation and a dry run.
