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
