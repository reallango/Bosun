# File Manager

Browse and manage a server's files over the SSH connection Bosun already has. Nothing is installed on the host: the
package runs POSIX `sh` scripts with the tools a normal Linux system (and BusyBox on Alpine) already ships.

## What it does

- Browse folders with sizes, modes, owners, hidden files and broken links; switch between a list and a grid.
- Preview text, images and other files; edit text with a save that refuses a file changed since it was opened.
- Upload (streamed to a temporary name, then renamed), download, copy, move, rename, delete and change permissions.
- Create `tar`, `tar.gz` and `zip` archives, and extract `tar`, `tar.gz`, `tar.xz` and `zip` archives, search names below a folder, and measure folder sizes.
- Open a file's contents in a dialog, or open the editor from the file row.

All file knowledge lives here. Core only gained two generic pieces: the `download`/`upload` stream action kinds and
the `files` layout block.

## Permissions

| Permission | Default | What it allows |
| --- | --- | --- |
| `files.view` | operator | Browse folders, see names, sizes and modes, search, measure folders. Listing names is already a disclosure, so this is the one package permission that defaults to operator instead of viewer. |
| `files.read` | operator | Preview, open and download file contents. |
| `files.write` | operator | Upload, edit, create, rename, copy, move, change permissions, create and extract archives. |
| `files.delete` | admin | Delete files and folders. |
| `files.admin` | admin | Change permissions and ownership. |
| `files.elevated` | admin | Use the `service` account for a privileged view. |

## Settings

- `jail`: the folder every path must stay inside. Default `/`.
- `roots`: comma separated places in the sidebar. A place outside the jail is left out.
- `showHidden`, `defaultSort` (`name`, `size`, `modified`, `type`) and `look` (`list`, `grid`).
- `maxEditKb`: the largest file the editor opens; larger files are read-only.

A Cloudflare tunnel caps request bodies at 100 MB on its free plan; an upload through it must stay under that even though Bosun and nginx accept more. There is no chunked upload in v1.

The jail is a guard rail for the browser, not a security boundary. The SSH account can still reach anything its own
permissions allow. Put the account in a container or a restricted user if the host must be protected from it.

## How it talks to the host

Every script is POSIX `sh` with a shared `scripts/lib/common.sh` fragment (the manifest's `include` inserts it after
the shebang). Names are untrusted: listings send a UTF-8 display name plus the exact bytes in `name_b64`, JSON is
escaped by one helper, names are always quoted, `--` comes before names in tools that take options, and nothing is
evaluated. A name that is not valid UTF-8 is marked `invalid` and shown with a short hash.

Downloads and uploads are stream actions, so stdin stays free for upload bytes. The route
`/api/servers/:serverId/widget-streams/:widgetType/:actionId` runs the same authentication, permission, scope,
parameter validation, rate limit and audit path as a normal action; audit records the action and the size, never the
content. An aborted request kills the remote process group. Uploads write to a temporary file in the destination
folder and rename only after the whole body arrived; an overwrite keeps the old mode. Stream actions with a
PowerShell file are refused by spec validation, because Windows has no POSIX stdin/exit contract here.

Every source and destination is checked with `realpath` before it is touched, so a symbolic link cannot walk out of
the jail. Scripts avoid GNU-only flags where BusyBox differs; `od`, `cksum`, `base64`, `stat`, `mktemp`, `find`, `du`,
`tar` and `cp -R` are the only tools used.

## Tests

`test/widgets/files/run.sh` composes the scripts and exercises listing, hostile names (`$(x)`, backticks, `;`, a
leading `-`, spaces, newlines, quotes, unicode, invalid UTF-8), jail escapes, rename, copy, move, delete, upload,
download, write, chmod, archives, search and `du` in a temporary folder. Run it with `sh` and, when installed,
`busybox sh`. The Vitest wrapper is `src/lib/widgets/files-scripts.test.ts`.
