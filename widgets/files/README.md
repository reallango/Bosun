# File Manager

Browse and manage a server's files over the SSH connection Bosun already has. Nothing is installed on the host: on
Linux and FreeBSD the package runs POSIX `sh` scripts with the tools a normal Linux system (and BusyBox on Alpine)
already ships; on Windows it runs Windows PowerShell 5.1 scripts (see [Windows](#windows)).

## What it does

- Browse folders with sizes, modes, owners, hidden files and broken links; switch between a list and a grid.
- Preview text, images and PDFs in a side sheet (a sandboxed inline stream); archives show their member list; binary files show a hex head. Edit text with a save that refuses a file changed since it was opened.
- Upload (streamed to a temporary name, then renamed; a name conflict exits 17, which core maps to HTTP 409 and the sheet offers overwrite/skip/keep both), download a file or stream a `tar.gz`/`zip` of a folder or selection, copy, move, rename, delete, and change mode/owner/group (recursively when asked).
- Delete is non-recursive by default: an empty folder is removed, a non-empty one fails with `Folder "name" is not empty. Delete it with its contents to remove it.`. A multi-path delete continues past missing names and reports how many were deleted and how many were not found; copy and move with `conflict=skip` succeed with "Nothing to copy/move" when every name already exists.
- Create `tar`, `tar.gz` and `zip` archives, extract `tar`, `tar.gz`, `tar.xz` and `zip` archives, search with kind/size/mtime filters, and measure folder sizes as cancellable jobs. The archive dialog disables a format this host cannot write and defaults to `tar.gz`; the `capabilities` dataset reports `zip`, `tar`, `gzip` and `unzip` with cheap `command -v` checks (cached for the view).
- Open a terminal at the selected folder (`files.terminal`), copy a path, and inspect a file's details and SHA-256.
- Bookmark folders in settings and revisit recent folders from the sidebar. Choose the `service` account for an elevated view: it shows a persistent banner and asks for confirmation before every change.

All file knowledge lives here. Core only gained two generic pieces: the `download`/`upload` stream action kinds and
the `files` layout block.

Windows hosts get the same browser and editor, with upload, edit, create, rename, copy, move, delete and archives, plus a
read-only Security panel for NTFS permissions. The terminal and the Unraid flash drive stay unavailable there (see
[Windows](#windows)).

## Permissions

| Permission | Default | What it allows |
| --- | --- | --- |
| `files.view` | operator | Browse folders, see names, sizes and modes, search, measure folders. Listing names is already a disclosure, so this is the one package permission that defaults to operator instead of viewer. |
| `files.read` | operator | Preview, open and download file contents. |
| `files.write` | operator | Upload, edit, create, rename, copy, move, change permissions, create and extract archives. |
| `files.delete` | admin | Delete files and folders. |
| `files.admin` | admin | Change permissions and ownership. |
| `files.elevated` | admin | Use the `service` account for a privileged view. |
| `files.boot` | explicit | Read the Unraid flash drive (`/boot`) through the service account. No access level holds it, not even Full access: it needs a permission group grant or an approved access request, and `files.view`/`files.read` still apply. |

## Settings

- `jail`: the folder every path must stay inside. Default `/`.
- `roots`: comma separated places in the sidebar. A place outside the jail is left out.
- `showHidden`, `defaultSort` (`name`, `size`, `modified`, `type`), `look` (`list`, `grid`) and `bookmarks` (comma separated folders).
- `maxEditKb`: the largest file the editor opens; larger files are read-only.
- `account`: `shell` (default) or `service`. The service view requires `files.elevated`; it runs the package's `*_service` action variants and confirms sensitive paths twice.
- `bootAccess`: `false` (default). Also allow reading the Unraid flash drive for users who hold `files.boot`; the setting and the permission are both required.

### Ownership after a change

| Setting | Default | What it does |
| --- | --- | --- |
| `ownershipMode` | `auto` | `auto` applies the Unraid preset on Unraid hosts and changes nothing on other hosts. `off` never touches ownership. `custom` uses the four fields below on every host. |
| `ownerUser` | empty | Owner for `custom`; empty keeps the current owner. The Unraid preset is `nobody`. |
| `ownerGroup` | empty | Group for `custom`; empty keeps the current group. The Unraid preset is `users`. |
| `fileMode` | empty | Mode for files in `custom`; empty keeps the mode. The Unraid preset is `0666`. |
| `dirMode` | empty | Mode for folders in `custom`; empty keeps the mode. The Unraid preset is `0777`. |

The policy is applied automatically after every successful write the File Manager makes: upload, write/edit, mkdir,
touch, copy, move, rename, create archive and extract archive, including the `*_service` variants. It is not applied
to delete, and not to the explicit chmod/chown/chgrp actions: a manual override wins. A copied, moved or extracted
folder gets the policy on the whole new tree under it. A file gets `fileMode` and a folder gets `dirMode`.

The Unraid preset is `nobody:users`, files `0666`, folders `0777`. That is Unraid's own default for array shares, so
SMB users and Docker containers (which write as `nobody:users`) can keep writing into the items the File Manager made.
`0666` and `0777` are world-writable. That is deliberate on Unraid, and the settings say so; an administrator who wants
a tighter policy can choose `custom` with, for example, `0664` and `0775`.

On a Linux or FreeBSD host, choose `custom` and fill the owner, group and modes. `auto` changes nothing there, because
the preset belongs to Unraid. The service account needs passwordless sudo for `chown`/`chmod` to another account; the
File Manager's shell account cannot do that itself and does not use sudo. If sudo is missing, the write still succeeds,
the permissions the service account can change are applied, and the result carries a warning.

Existing widgets created before this version do not have these keys stored. They read as `auto`: on Unraid they get
the preset, elsewhere nothing changes. A key that was stored (for example `roots` in an older widget) keeps its stored
value; only absent keys take the new default.

### Security rules of the apply step

- It runs as the service account through `sudo -n`, never as the shell account and never from a browser parameter. Core
  reads `ownershipMode`, the owner, the group and the modes from the widget's stored settings; the request cannot
  override them.
- It only re-owns items that are currently owned by the account that performed the write when the write ran in shell
  mode. A root-owned file is never re-owned through this path. In elevated (`service`) mode it applies to the items the
  action itself created, moved or extracted.
- Every path comes from the action's own `touched` result array, not from user input again, and is re-validated with the
  same jail and blocked-name helpers as the other scripts. The jail is the widget's stored `jail` setting, not a request
  parameter, so an API or MCP client cannot widen it. The step never leaves the jail and never touches `/boot`.
- It uses `lstat`-style checks: a symlink is refused, a file with more than one hard link is skipped for `chown`, and a
  child on another device is skipped. `find -P`/`-xdev` style POSIX options are not needed because the walk is a plain
  `sh` loop; `chown -h` never follows a link and `chmod` is skipped for links.
- Owner and group names must match `^[A-Za-z0-9_.-]{1,32}$`; modes must be 3 or 4 octal digits. The setuid bit
  (`4xxx`, `5xxx`, `6xxx`, `7xxx`) is refused. Setgid and sticky are allowed on folders only.
- The audit entry records the counts, owner, group and modes, never file contents.
- A custom owner and group are looked up on the host before any item is touched, so a typo is reported once instead
  of once per file. If sudo, the user or the group is missing, the write still succeeds, the permissions the account
  can change are still applied, and the result carries a clear warning such as
  `Created file g.txt. Ownership was not applied: the user "ghostuser" does not exist on this host.`

Each uploaded file is limited to 2 GiB (the upload actions' `maxBytes`); the File Manager skips a larger file before sending it and says so, and nginx and the server refuse one that gets that far. A Cloudflare tunnel caps request bodies at 100 MB on its free plan; an upload through it must stay under that even though Bosun and nginx accept more. There is no chunked upload in v1.

The jail is a guard rail for the browser, not a security boundary. The SSH account can still reach anything its own
permissions allow. Put the account in a container or a restricted user if the host must be protected from it.

The `service` view runs the `*_service` scripts as the service account. For an operation that needs root, those
scripts use `sudo -n` (never an interactive prompt); the host's sudoers file must allow the service account to run the
specific commands. A service run that cannot elevate fails with the script's message instead of hanging.

The browser reads the `capabilities` dataset once for the archive dialog. A listing is capped so its JSON always fits one dataset result. The script keeps the first 6000 entries and marks
`truncated: true` (with the real `total`) rather than cutting a row in half; narrow the folder with the filter or
search. Search stops at its `limit` (default 200, at most 5000) for the same reason. If a package sets a larger
dataset `maxOutputKb`, core passes the byte cap in `BOSUN_MAX_OUTPUT_BYTES`.

### Windows

Windows hosts get the browser, the editor and the write actions: browse, preview, read, search, folder sizes,
download, upload, save, create folder/file, rename, copy, move and delete. Windows PowerShell 5.1 is the minimum
(Windows 10 and Windows Server 2016 or later), with .NET Framework 4.x APIs only. `scripts/lib/common.ps1` is the
shared fragment; every script is plain PowerShell 5.1 (no `&&`, no ternary, no `-AsArray`, no `ForEach-Object
-Parallel`, no `File.Move(src, dst, overwrite)` from .NET Core) and writes JSON with its own writer, never
`ConvertTo-Json`, which turns a one-element array into an object.

| Area | Windows |
| --- | --- |
| `capabilities`, `info`, `roots`, `list`, `read`, `search`, `du` | yes |
| `download`, `preview_stream`, `upload` (stream actions) | yes |
| `preview`, `edit` screens | the screen opens, shows the file and saves |
| write, mkdir, touch, rename, copy, move, delete (and their `*_service` variants) | yes |
| archives (`archive_create`, `archive_extract`, `archive_list`, `download_archive`) | yes: zip through `System.IO.Compression`, tar and tar.gz through `tar.exe` |
| `acl` (a read-only Security panel in Details) | yes: owner, primary group, inheritance and every ACE |
| `chmod`, `chown`, `chgrp` | never: NTFS permissions are changed in Windows, not by this widget |
| `terminal` | no: the Windows transport has no command terminal |
| the Unraid flash drive (`list_boot`, `read_boot`, `download_boot`, `preview_boot`) | no |

A script with no Windows file is refused on a Windows host with `This script is not available on Windows hosts` before
anything runs. The apply-ownership post step has a Windows file that does nothing and answers `skipped`: core only hands
a post step paths that start with `/`, so a Windows write's `C:\` paths never reach it, and NTFS permissions are
managed in Windows rather than by the POSIX `nobody:users` policy. `capabilities` reports `pathStyle: "windows"`,
`family: "powershell"`, `acl: true`, `linkCreate: false`, `chmod: false`, `chown: false`, `terminal: false`, and
`zip`/`unzip`/`tar`/`gzip` when the host has them.

Paths are real Windows paths: `C:\Users\me`, `C:/Users/me`, `\\server\share\x`, and `\\?\C:\x` for a path past
260 characters. A device path (`\\.\`), an alternate data stream (`file:stream`), a drive-relative path (`C:x`) and a
component that ends with a dot or a space are refused. Every path is resolved through `GetFinalPathNameByHandle`
before the jail check, so a junction in the middle of it is followed to its real target; the comparison is
case-insensitive with a separator boundary, so `C:\Users2` is not inside `C:\Users`. The jail (`jail`, default
`C:\`) is a guard rail for the browser, not a security boundary: the account's own NTFS permissions decide what it
can reach. The unchanged POSIX default `/` means `C:\`, so a widget created before Windows support keeps working.

The default `roots` setting (the POSIX default string) lists the ready fixed, removable and network drives that are
inside the jail. When the jail is a folder on a drive (`C:\Users`) no drive root is inside it, so the jail itself is
the one place shown. A custom list (`C:\,D:\srv`, comma or newline separated) is filtered the same way, and a place
that does not exist is left out instead of failing the sidebar.

A name a write creates must be a valid Windows name: no `<>:"|?*`, no `/` or `\`, no control character, no trailing
dot or space, at most 255 characters, and not a reserved device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`,
`LPT1`-`LPT9`, with or without an extension). The scripts use `-LiteralPath` and the `\\?\` form internally, so a
name with `[ ] * ?`, `$`, quotes, spaces or Unicode is an ordinary name, and a path past 260 characters works or
reports `the path is too long for this host`.

A junction or symbolic link is shown with `kind: "link"` and `link: "symlink" | "junction" | "mount" | "reparse"`,
its resolved `target`, `outside: true` when the target leaves the jail or sits on another volume, and `broken: true`
when it is gone. A link that resolves inside the jail is browsed and read through; one that is outside or broken is
never followed, and a request for it fails with `link target is outside the allowed folder` or `link is broken`. The
widget never creates a link, and a write may not go *through* a link as its final component (`refusing to write
through a link`); a junction in a parent component is fine when the resolved path stays inside the jail.

A parent the account may not open is not fatal for an item it may reach. An SSH login is a network logon, so
`C:\Users\Public` (INTERACTIVE, SERVICE and BATCH only) can be refused while a folder below it with Modify rights still
opens. When resolving the parent fails with exactly `permission denied`, the script resolves the item itself and accepts
it only when the item exists, is not a link, its own resolved path is inside the jail and its leaf is the name asked
for; the item's own path resolves every link in it, so the jail check is as strong as the parent's. Every other case
keeps the refusal it has today, so a new name under such a parent is still refused, and an 8.3 short name, which
cannot be confirmed without the parent, is refused on this path.

The write scripts mirror the POSIX ones. `write` (the editor's Save) requires `expected_sha256` when the file exists
and refuses a file that changed since it was opened, writes the text to a temporary `.bosun-write.<6 random>` file in
the same folder and promotes it with `File.Replace` (a new file uses `File.Move`), so a failure never leaves a
half-written target. It keeps the file's encoding (`encoding`: `utf8`, `utf8-bom`, `utf16le`, `utf16be`; a new file
defaults to `utf8`) and the newline style (`newlines`: `keep` writes exactly what was sent, `crlf` and `lf` rewrite
it, `mixed` from a read result means keep), and returns `{ok, path, size, modified, sha256, encoding, touched,
message}`. The text travels as a text parameter, which the Windows script transport inlines into one environment
variable capped at 32,767 characters, so a save is limited to 16,000 characters with a clear message; set the largest
editable file to 16 KB or less on a Windows host, or edit the file on the host itself.

`upload` reads the body from `$in` (the Win32 handle FileStream from the bootstrap, never
`[Console]::OpenStandardInput`), writes it to `.bosun-upload.<6 random>` with an incremental SHA-256, and compares the
byte count to the declared `Content-Length`: a short body deletes the temporary file, prints `{"error":"short upload:
got N of M bytes"}` and exits 3, because an aborted client looks like a normal end of input. `conflict` is `fail`,
`skip`, `rename`/`keepboth` or `overwrite`; a conflict exits 17, which core maps to HTTP 409, and `overwrite` promotes
through `File.Replace`. Buffers are 1 MB, so a 2 GB file does not grow memory. `mkdir`, `touch`, `rename`, `copy`,
`move` and `delete` take the POSIX parameters and result shapes: `copy`/`move`/`delete` accept a newline-separated
`paths` list, report `count`, `touched` and a per-item `results` list, and `ok` is false when any item failed; one
failure never stops the others.

Links are never followed when recursing. A copy of a folder that contains a link does not copy the link and reports it
as `skipped: [{path, reason: "link (not copied)"}]`; a delete of a link removes only the link (a directory junction
or symbolic link is deleted with `Directory.Delete`, never its target's contents), and a recursive delete removes the
links inside a folder as links and never descends into them. A move of a link moves the link. A move within one
volume is a rename; across volumes a file is copied to a temporary file, verified by size (and by SHA-256 up to 64
MiB), promoted and only then is the source deleted, and a folder is copied tree by tree and then deleted item by item,
so a failure leaves the source in place.

The destructive guards refuse a drive root, the jail root, an ancestor of the jail, the account's profile root,
`C:\Windows`, `C:\Program Files` and `C:\Program Files (x86)`, `C:\ProgramData` and a volume mount point. A read-only
file is refused with `"name" is read-only; choose force_readonly to replace/delete it` unless the new
`force_readonly` parameter is set; a file held open by another process reports `file is in use by another process`
with no partial effect. Hidden and System attributes and the LastWriteTime survive a copy or a replace. A stale
`.bosun-*` temporary file older than a day, or one whose job is gone, is removed by the next listing, write or upload
in that folder, because a cancel can kill the script before its own cleanup runs.

A listing item carries `name`, `name_b64` (the UTF-8 bytes of the name, base64), `kind`, `size`, `modified` (epoch
seconds) and empty `mode`/`owner`/`group`, plus `hidden`, `system`, `readonly`, `invalid` (a name whose UTF-16 cannot be
encoded as UTF-8) and, for a link, `link`/`target`/`outside`/`broken`. A search result adds its full `path`. `list`
also returns `free` and `fs_total` from `DriveInfo`. A listing is capped at 6000 entries and by the same
`BOSUN_MAX_OUTPUT_BYTES` budget as the POSIX scripts, with `truncated: true` and the real `total`.

`read` follows the POSIX contract and adds `encoding` (`utf8`, `utf8-bom`, `utf16le`, `utf16be`, `other`) and the
newline style (`crlf`, `lf`, `mixed`), which the editor sends back to `write` so a save round-trips the file. The
style is reported twice, as `newlines` and as `newline`, until the editor reads only one of the two names. It hashes
the whole file with SHA-256 for the stale-hash check the save needs, and writes nothing. A file with a NUL byte or
invalid UTF-8 is reported as `binary` with no content, like the POSIX script.

`search` mirrors the POSIX script. It walks the whole tree below the folder to depth 8 (the depth parameter is not
declared, so core never sends one) and matches names case-insensitively. The kind, size and modified filters decide
what is reported, not what is walked, so a hit three folders down is found below folders whose own names do not match.
A junction or symbolic link is reported as a link and never descended into, so a link can neither leave the jail nor
loop back; a folder it cannot read is skipped instead of failing the search; the limit, the 6000-entry cap and the
stdout budget are the listing's.

Every helper a script calls lives in `scripts/lib/common.ps1` or in that script, because the package composes the
fragment with one script file at a time: a helper defined in another script is not in scope. A unit test parses each
script and fails on a helper that is not defined in the fragment, and `test/widgets/files/windows.tests.ps1` repeats
the check with the PowerShell parser when `pwsh` is installed.

Both accounts work: the scripts run as `shell` (the standard-user `bosun-user`, whose NTFS rights decide what it can
change) and as `service` (the administrator account, no sudo needed because the Windows transport is the SSH session
itself), and every write action has a `*_service` variant that core runs as the service account.

A download or preview runs through the level-33 Windows stream bootstrap: the script receives `$in`/`$out` (FileStreams
over the Win32 standard handles), writes the one-line JSON header (`name`, `type`, `size`) first, calls
`Set-BosunBodyStarted` before the first body byte, and on a failure before that writes one `{"error":"..."}` line. It
never touches `[Console]::OpenStandardInput/Output`, which stalls after about 0.5 MB over an SSH pipe, and opens the
file with `FileShare.ReadWrite` so a file another process holds open can still be read when it allows it.

Archives use two engines. `.zip` is read and written through `System.IO.Compression` (the `ZipArchive` type from .NET
Framework 4.5), so it needs no external program. `.tar` and `.tar.gz` go through `tar.exe` (bsdtar), which ships with
Windows 10 1803 and Windows Server 2019; `capabilities` reports `tar`/`gzip` only when that program is present and the
archive actions refuse a tar request with a clear message when it is not. Every member name is validated before
anything is written: absolute paths, drive letters, `..`, an alternate-data-stream colon, a reserved device name, a
name Windows cannot create, a trailing dot or space, and a control character are refused. The extract also enforces the
package caps (2000 entries, 2 GiB total, and a 1000:1 compression-ratio guard past 64 MiB), extracts
into a temporary sibling folder and only then merges it into place, and skips a link member with a reason instead of
creating it. `archive_create` and `download_archive` never follow a link: the link is skipped and reported. A tar is
built with a null-separated `-T` list, so spaces in names are safe. `.tar.xz` and `.txz` are not read on Windows: the
Extract entry is disabled with a note, and a direct request is refused with a clear message.

`acl` is read-only. It resolves the path inside the jail (following a link only when its target stays inside), calls
`Get-Acl -LiteralPath`, and reports the owner, primary group, inheritance and every ACE as `{ principal, type, rights,
mask, inherited, appliesTo }`. `rights` is the widest standard flag the mask contains (`FullControl`, `Modify`,
`ReadAndExecute`, `Read`, `Write`, or `Special`) and `mask` keeps the raw number. An ACL that cannot be read is one
`{ error }` line. The File Manager shows it in a Security panel in Details; on Windows the chmod/chown fields are
hidden, and nothing in this widget edits an ACL.

## Reading the Unraid flash drive

On Unraid the flash drive is mounted at `/boot` as vfat with `fmask=0177 dmask=0077`: the `bosun-user` shell account
cannot read it. An administrator may let a specific person read it, read-only, through the `bosun-svc` service account
(`sudo -n`, passwordless on Unraid; no root SSH and no new account). Because `/boot` is `drwx------ root:root` on
vfat, every path probe runs through `sudo -n` as well: `realpath`/`readlink -f`, `stat`, `find`, reads, hashes and
MIME detection. The `bosun-svc` account itself cannot traverse `/boot`. All of the following must be true: the host is
Unraid (`/etc/unraid-version` exists), the widget setting `bootAccess` is on, the person holds `files.boot`, and they
hold the ordinary `files.view`/`files.read` permission of the operation. The only operations are `list_boot`,
`info_boot`, `read_boot` (preview/read) and `download_boot`; there is no search, measure, archive, edit, write, rename,
copy, move, chmod, upload or delete on `/boot`. The ordinary browser, including the elevated `service` view, refuses
every path under `/boot`; only these four read-only scripts may reach it. This is deliberate: reads on `/boot` are
limited to the four boot scripts, and writes to `/boot` (mkdir, touch, write, edit, rename, copy, move, chmod, chown,
chgrp, archive, upload, delete) are refused in shell and service mode alike. Existing service-mode edits to `go` or
`syslinux` therefore no longer work; use another tool for those.

While browsing `/boot` the view shows a persistent banner: reading as the administrator, read-only, access is logged,
sensitive files are blocked. The Flash (/boot) place is only shown when the permission and the setting are both on, and
the server checks both again: a request for a boot dataset or action without `files.boot` returns 403. Every boot read
and every refusal (blocked file, outside `/boot`, not an Unraid host, missing permission) is written to the audit log
with the user, server, action and path, never the file content.

### Threat model and block list

The access is read-only but the flash drive holds the keys to the host. These are blocked (the name may still appear in
a listing, marked `blocked`, with no content and no download):

- account files: `config/shadow`, `config/passwd`, `config/smbpasswd`, `config/group`;
- SSH: the whole `config/ssh/` tree (host and user private keys);
- container templates: `config/plugins/dockerMan/templates-user/` (environment variables with database passwords and
  API keys);
- compose projects: the whole `config/plugins/compose.manager/` tree (compose files and `.env` files, including the
  stacks Bosun stores there);
- licence keys: `config/*.key` (`Pro.key`, `Plus.key`, `Basic.key`, `Trial.key`, `Starter.key`, `Unleashed.key`,
  `Lifetime.key`);
- `config/secrets.tdb` and any `*.tdb`;
- WireGuard (`config/wireguard/`), TLS (`config/ssl/`) and any `*.pem`, `*.key`, `*.crt`, `*.p12`, `*.pfx` under `/boot`;
- Unraid Connect and API tokens (`config/plugins/dynamix.my.servers/**`, any `myservers.cfg`);
- `config/rclone/rclone.conf`;
- `.env` and any `*.env` file;
- any name containing `password`, `passwd`, `secret`, `token`, `credential`, `apikey`, `api_key` or `private`
  (case-insensitive), and `id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa` style names.

This list is best effort. A flash drive can hold secrets under arbitrary names that no name-based list can know about;
that is why `files.boot` is explicit-only, why every access is audited, and why the view is read-only. `*.cfg` is not
blanket-blocked: ordinary files such as `config/go`, `config/disk.cfg`, `config/docker.cfg`, `config/network.cfg`,
`config/ident.cfg`, `config/smb-extra.conf`, `config/modprobe.d/*`, `config/pools/*.cfg`, `syslinux/*`, `changes.txt`
and `plugins/*.plg` stay readable.

The list lives in one array in `scripts/lib/common.sh` and is unit tested. vfat is case-insensitive and resolves 8.3
short-name aliases (`SSH_HO~1` for `ssh_host_ed25519_key`, `SHADOW` for `shadow`), so a name check alone is bypassable.
Each blocked path that exists is resolved to its device and inode (`stat -c '%d:%i'`); a requested file is refused when
its own inode, or the inode of any directory above it, matches a blocked file or directory. Trailing dots and spaces
and repeated `/` are normalised, `..` is refused, and a symlink is resolved before the check (a link out of `/boot` or
to a blocked file is refused). Preview is capped like the ordinary preview.

## On Unraid

Unraid runs from RAM and keeps only the flash drive (`/boot`, FAT32) across a reboot. The default `roots` become
`/mnt/user`, the array disks `/mnt/disk1..N`, the mounted pools under `/mnt` (for example `/mnt/cache`), then
`/home`, `/var/log` and `/tmp`; a customised `roots` is used unchanged. The view warns when the array is stopped,
when a folder is on an individual array disk (listing it spins the disk up) and on `/boot` (permissions cannot be
changed, files over 4 GB do not fit, and editing its config can stop the server from booting). Reading `/boot` needs
the administrator account, so the shell account gets "permission denied". A copy or move that mixes `/mnt/user` and
`/mnt/diskN` is refused, because Unraid can lose data when one file is reached through both views.

## How it talks to the host

On Linux and FreeBSD every script is POSIX `sh` with a shared `scripts/lib/common.sh` fragment (the manifest's
`include` inserts it after the shebang). Names are untrusted: listings send a UTF-8 display name plus the exact bytes in `name_b64`, JSON is
escaped by one helper, names are always quoted, `--` comes before names in tools that take options, and nothing is
evaluated. A name that is not valid UTF-8 is marked `invalid` and shown with a short hash.

Downloads and uploads are stream actions, so stdin stays free for upload bytes. The route
`/api/servers/:serverId/widget-streams/:widgetType/:actionId` runs the same authentication, permission, scope,
parameter validation, rate limit and audit path as a normal action; audit records the action and the size, never the
content. An aborted request kills the remote process group. Uploads use a raw request body and write to a temporary
file in the destination folder, renaming only after the whole body arrived; an overwrite keeps the old mode. A
`multipart/form-data` upload is refused with 415 rather than buffered. Preview uses a separate inline stream with a
sandboxing CSP; ordinary downloads are attachments, and HTML is served as `text/plain`. On Windows a
download, preview or upload runs through the level-33 PowerShell stream bootstrap described above.

Every source and destination is checked with `realpath` before it is touched, so a symbolic link cannot walk out of
the jail. Destructive operations keep the final component (a symlink is deleted/renamed/moved as a link, never its
target); reads and extraction follow a link only after the resolved target passes the jail check. Scripts avoid
GNU-only flags where BusyBox differs; `od`, `cksum`, `sha256sum`/`shasum`, `base64`, `stat`, `mktemp`, `find`, `du`,
`tar` and `cp -R` are the tools used. Listing and search take one `stat` pass over the folder and parse the records in
one `awk` pass (a 3000-entry folder lists in well under a second); if a name contains the record separators, or a host
cannot answer the batch format, the old per-item path runs instead. Single-item copy, move and delete also accept a
`path` parameter, so a name with a newline works even though the multi-select `paths` list is newline-separated.

## Tests

`test/widgets/files/run.sh` composes the scripts and exercises listing, hostile names (`$(x)`, backticks, `;`, a
leading `-`, spaces, newlines, quotes, unicode, invalid UTF-8), jail escapes, rename, copy, move, delete, upload
(including a cut stream that must leave no destination or temp file), download, download-archive, write (trailing
newline/CRLF, stale hash, create-only), chmod/chown/chgrp, mkdir/touch/info, archives, search filters and `du` in a
temporary folder. It also fakes an Unraid host and exercises the boot listing and read: blocked names, case variants,
8.3 short-name aliases (hard links share an inode in the sandbox), a blocked directory component, `..`, a symlink out
of `/boot`, a missing `/etc/unraid-version`, and normal files that must stay readable. Run it with `sh` and, when installed, `busybox sh`. The Vitest wrapper is
`src/lib/widgets/files-scripts.test.ts`.

The Windows scripts are not covered by that harness. `src/lib/widgets/files-windows.test.ts` checks the manifest (the
read and write sets, the per-platform path and name patterns, the composed PowerShell) and the JSON fixtures in
`test/widgets/files/windows/`; `test/widgets/files/windows.tests.ps1` parses every `.ps1` and runs the pure helpers
(path normalization where the host uses Windows path rules, the jail check, the JSON escaper, the byte budget, the name
rules and the destructive guards) and is skipped when `pwsh` is not installed. Nothing in this package has run against
a real Windows host in CI: the first live run is a Windows VM with `pwsh` for the parse check and Windows PowerShell
5.1 for the scripts, including junction and symbolic-link traps, a 2 GB upload, an aborted upload, locked files,
read-only files and hostile names.
