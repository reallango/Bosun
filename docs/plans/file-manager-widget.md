# Plan: File Manager widget package

Status: design (2026-12-10). Nothing implemented yet.

Goal: one widget package, `widgets/files`, that browses and manages the files of a server over Bosun's existing SSH
connection (nothing installed on the host): browse, preview, edit, upload, download, copy/move, rename, delete,
permissions, archives, search and folder sizes. All file knowledge lives in the package. Core changes are allowed only
when they are generic (no file-specific code in core) and useful to other packages.

## Branch and PRs

Work lands on `dev` through PRs from `feat/file-manager`.

1. **PR 1 (this plan): core API level 29 plus the POSIX package.** Everything below except "Later".
2. **PR 2: Windows (PowerShell) backend**, same screens, scripts per platform id (level 26 `files`).
3. **PR 3 (optional): cross-server copy, trash, favourites sync.**

## What exists, and the gap

The declarative runtime already gives us: datasets with parameters, table views with sort/filter/bulk/row details,
screens (page, dialog, side sheet), multi-line text parameters, job actions with progress and cancel, `as: shell` and
`as: service` accounts, per-package permissions, audit log, confirmations, scoped grants, schedules.

It cannot move file bytes. Scripts are composed and fed to the host as text, results are JSON, nginx caps request bodies
at 16 MB, and nothing streams. Navigation (breadcrumbs, selection, drag and drop, clipboard) is also not expressible
with the current layout blocks. So core needs two generic additions.

## Core additions (widget API level 29)

### 1. Stream actions (`kind: "download"` and `kind: "upload"`)

A package declares a script that writes bytes to stdout (download) or reads bytes from stdin (upload). Core connects
the HTTP body to the SSH exec channel with back-pressure; nothing is buffered in memory or on Bosun's disk.

- Route: `GET /api/servers/:serverId/widget-streams/:widgetType/:actionId?<params>` (download) and
  `PUT ...` (upload, body = raw bytes; `multipart/form-data` is refused because parsing it would buffer the file, and the browser uploader uses XHR with a raw body). Same auth, permission check,
  parameter validation, rate limit, confirmation rule and audit entry as an ordinary action; the audit entry records
  the path, size and result, never content.
- Script delivery must leave stdin free for an upload. Today a script is fed on stdin (see `buildScriptInvocation` and
  the Windows note in `ssh/admin-exec.ts`). Implementation chooses a delivery that does not use stdin for stream
  actions on posix (for example the composed script passed as the `sh -c` argument, size-bounded, or a short-lived
  temp file removed by trap) and documents it. Posix only in level 29; a powershell file on a stream action is refused
  by validation until PR 2.
- `Content-Disposition` filename and `Content-Type` come from the script's first stdout line of a small header
  (`name=...`, `type=...`, `size=...`) or from action parameters; the rest is the body. `Range` requests are not
  supported in v1.
- Limits in the spec: `maxBytes` (default 2 GiB, hard cap in settings), `timeoutSec` (idle, not total).
  An aborted browser request closes the channel and the script's remote process group is terminated.
- Upload writes to a temp name in the destination directory and renames on success, so a failed or cancelled upload
  never leaves a half file under the real name. That logic lives in the package script, not in core.
- nginx: a dedicated `location ~ ^/api/servers/[^/]+/widget-streams/` with `client_max_body_size` large (matching the
  setting), `proxy_request_buffering off`, `proxy_buffering off`, long read/send timeouts. Everything else keeps the
  16 MB cap. Check the Cloudflare tunnel body limit and document it (Cloudflare caps free-plan request bodies at
  100 MB; say so in the package README and offer chunked upload only if it is cheap).
- The cluster: a request goes to whichever node the browser reached; SSH is opened from that node (same as the
  terminal). Not leader-only.

### 2. A `files` layout block (generic hierarchical browser)

`{ "type": "files", ... }` bound to a list dataset that takes a path parameter. It is generic: nothing in it says "file"
beyond the item shape (`name`, `kind` = `dir|file|link|other`, optional `size`, `modified`, `mode`, `owner`, `target`).

- Breadcrumbs with click-to-navigate and an editable path box; up button; back/forward; the current path in the URL
  (`?path=`) on a page screen so a reload or a shared link opens the same folder.
- Sort (name, size, modified, type; folders first option), filter box, hidden-files toggle, list and grid (icon) looks.
- Selection: click, shift/ctrl-click, select all, checkboxes on touch; the selection feeds `bulk` actions.
- Row and toolbar actions by id from the widget's `actions` (open, preview, edit, download, rename, copy, move, delete,
  ...), keyboard: Enter, Backspace, F2 rename, Delete, Ctrl+C/X/V (an in-memory clipboard of paths per server and
  widget, shown as a chip with a clear button).
- Drag and drop: files from the desktop onto the pane uploads them (queue with per-file progress, cancel, retry,
  overwrite/skip/rename choice); dragging rows onto a folder row or breadcrumb moves them (confirm on overwrite).
- Context menu on right-click / long-press.
- Responds to widget size classes (level 25 rules): xs shows a one-column list; the sidebar of roots hides below `md`.
- Accessible: it is a `treegrid`/`grid` with roving tabindex, announced selection count, focus kept after actions.
- Before building a block, the implementer confirms that table + `open` + `state` really cannot do this; the plan
  assumes they cannot (no path state, no drag and drop, no clipboard).

New spec keys are listed in `widgets/README.md` under level 29 and `WIDGET_API_LEVEL` becomes 29. Packages that do not
use them are unaffected; a package that does sets `requires.api` to 29.

## Package: `widgets/files`

Widget type `files`, icon `folder`, default size 12 x 8, min sizes `[{w:6,h:5},{w:4,h:8}]`, looks: `Manager` (full
browser) and `Roots` (a compact list of bookmarks and disk usage that opens the Manager page). Also a Manage page
(`kind: "page"`) opened from the server screen, like the Docker Manage page.

### Widget settings (`config_schema`)

| Key | Meaning |
|---|---|
| `roots` | Bookmarked start folders (default: the account's home, `/`, and the mount points from the `disks` snapshot). |
| `jail` | Optional base directory. When set, nothing outside it can be listed, read or written (enforced in every script by resolving the real path, so `..` and symlinks cannot escape). |
| `account` | `shell` (default) or `service`. `service` shows an "Elevated" banner and requires `files.elevated`. |
| `showHidden`, `defaultSort`, `look` | UI defaults. |
| `maxEditKb` | Largest file the editor opens (default 512). |
| `maxUploadMb` | Largest upload (default 2048, bounded by the core setting). |

### Features

- **Browse:** list a directory (bounded to 5000 entries per call with `truncated`), stat, symlink target and whether it
  is broken, owner/group/mode, hidden flag, mount point marker, free space of the filesystem in the footer.
- **Preview** (side sheet): text (first 256 KB, syntax-neutral monospace, line numbers), images (served through the
  download stream with the right type, size-capped), PDF through a sandboxed inline stream, archives (listing), binary (hex head of
  4 KB). Never executes anything.
- **Edit** text files up to `maxEditKb`: read with the file's mtime and SHA-256, save with the expected hash; if the
  file changed meanwhile, the save is refused and the person chooses reload, overwrite or save a copy. Keeps mode and
  owner, preserves the line ending style and a trailing newline, writes through a temp file and rename (same
  filesystem), and refuses non-UTF-8 files unless the person opens them as "binary, read only".
- **Create** folder, empty file, symlink.
- **Rename, move, copy** (files and trees; `cp -a` semantics, no cross-filesystem surprises: a move across filesystems
  is copy then delete and says so). Conflicts: ask overwrite / skip / keep both. Long operations are job actions with
  progress and cancel.
- **Delete** with a confirmation that lists what will go (counts and total size). Destructive, never recursive on `/`
  or the jail root, refuses mount points. Trash is "Later".
- **Upload** (button, drag and drop, paste) and **download** (file; folder or multi-selection streamed as `tar.gz`, or
  `zip` when `zip` exists on the host). Archive streaming never builds a temp file on the host.
- **Permissions and ownership:** chmod (octal and rwx checkboxes, recursive option) and chown/chgrp. Needs `files.admin`;
  on `shell` account only for files the account owns.
- **Archives:** create (tar.gz, zip) and extract (tar, tar.gz, tar.xz, zip) in place, with path-traversal and symlink
  checks on extract (`tar --no-same-owner`, refuse absolute and `..` members), as jobs.
- **Search:** by name (glob or substring), type, size and modified-since, in the current tree, bounded (depth, 5000
  hits, timeout), as a job with a cancel button; results use the same browser with a "Reveal in folder" action.
- **Folder size:** `du` on demand per folder, as a job, shown in the details sheet and cached for the session.
- **Details sheet:** stat, permissions, owner, symlink target, MIME guess (`file -b --mime-type` when present),
  SHA-256 on demand, "Copy path", "Open in terminal here" (reuses the SSH terminal action, `files.terminal`).
- **Bookmarks** per widget instance; recent folders per user in the browser.

### Permissions

| Id | Level | Grants |
|---|---|---|
| `files.view` | viewer | See the widget, list folders, stat, folder sizes |
| `files.read` | operator | Preview, download, search content-free metadata, read files |
| `files.write` | operator | Upload, edit, create, rename, copy, move, extract, archive |
| `files.delete` | admin | Delete |
| `files.admin` | admin | chmod, chown |
| `files.elevated` | admin | Use the `service` account (sudo/root view of the host) |

Viewer level on `files.view` means listing names is visible to everyone who can see the server, which is a data
exposure on its own: the default level for `files.view` is `operator`, not `viewer` (this is the one exception to the
"every bundled widget is viewer" rule, and the README says why). The package is not in `bundled.json`: an admin
installs it from Settings → Widgets.

Every permission is scoped per server (`scope: "server"`), so a grant can allow one host only.

### Safety rules (all enforced in scripts and covered by tests)

- Paths are absolute after resolution; the script resolves with `realpath`/`readlink -f` and checks the `jail` prefix on
  the resolved path, for the source and for the destination. A copy or move that would put a folder inside itself is
  refused.
- File names are untrusted: NUL-delimited output (`find -print0`), JSON-encoded by one shared helper
  (`scripts/lib/json.sh`) that handles quotes, control characters, newlines, and invalid UTF-8 (reported with a
  `name_b64` field and a placeholder display name). Never `eval`, never build commands from names; always `--`
  before names and `./` prefix for relative ones.
- A parameter pattern admits any path without NUL; Bosun quotes it as one word. The pattern, the length cap
  (4096) and the quoting are tested with hostile names (`$(x)`, backticks, `;`, leading `-`, spaces, newlines, quotes,
  unicode).
- Elevated mode shows a persistent banner, asks for confirmation on every write and delete, and every action is
  audited with the account used.
- Sensitive locations are not blocked (an admin may legitimately edit `/etc`), but `service` mode editing of
  `/etc/shadow`, `/etc/sudoers*` and `~/.ssh/*` (authorized_keys, private keys) asks a second confirmation.
- No file content in the audit log, job logs, notifications or MCP tool results beyond what the person asked to see.
- Output redaction of known secret patterns is kept for job logs (as for every script), but previews and downloads
  are the file's real bytes: that is why `files.read` is its own permission.

### MCP and API

Every action and dataset is already an API endpoint and an MCP tool. Stream actions are API only (no MCP tool in v1:
an agent should not stream gigabytes through a tool result); for MCP, a bounded `read_text` (256 KB) and `write_text`
(256 KB, with the expected hash) pair of ordinary actions are exposed so Claude can inspect and edit config files
when granted `files.read` / `files.write`. Their results are truncated and marked as such.

## Package layout

```
widgets/files/
  manifest.json              permissions, widget, spec (version 2), settings, screens, schedules: none
  README.md                  what it does, limits, the Cloudflare/nginx upload note, permission table
  scripts/
    list.sh stat.sh read-text.sh write-text.sh mkdir.sh touch.sh symlink.sh rename.sh copy.sh move.sh delete.sh
    chmod.sh chown.sh archive.sh extract.sh search.sh du.sh hash.sh roots.sh
    download.sh download-archive.sh upload.sh      (stream actions)
    lib/common.sh lib/json.sh lib/jail.sh lib/progress.sh
```

One script per job, with `lib/` fragments shared through script `include`s (level 19). Scripts are POSIX `sh` and work
on Linux, BusyBox/Alpine (no GNU-only flags without a fallback), and are checked with `shellcheck` and `sh -n` in the
tests. Windows files are added in PR 2 with `files: { "windows": ... }`; until then the widget declares
`supports: ["family:posix"]`.

## Tests

- Core (vitest): stream route auth, permission and scope checks, validation (stream kind needs posix file, `maxBytes`),
  back-pressure and abort kill the remote process, nginx conf contains the stream location, `WIDGET_API_LEVEL` 29,
  OpenAPI lists the stream routes, manifest validator accepts the new keys and rejects bad ones, level gate refuses
  the package on a Bosun with level 28.
- Package scripts: a shell test harness under `test/widgets/files/` runs each script in a temp tree (in CI, `sh`
  and `busybox sh`) for: listing hostile names, jail escape via `..` and via symlink, copy into itself, move across a
  mount (skipped when unavailable), upload atomic rename and cancel cleanup, edit conflict detection, extract
  traversal refusal, chmod recursion, du/search bounds.
- UI: component tests for the `files` block reducer (selection, clipboard, navigation, drag target resolution);
  Playwright pass against the test instance (below), reported with screenshots.
- Test instance: the throwaway test Bosun, `host1`/`host2` (Ubuntu) for the shell account and `host3` (Alpine
  dind, BusyBox) for the no-GNU case; the package is imported by zip (`/api/widget-packages/import?replace=1`) because
  test Bosun reads packages from GitHub `dev`.

## Decisions to confirm

1. **One PR for core + package** (recommended) versus core alone first. The core piece has no user and would be dead
   code; one PR keeps it honest, at the price of a big review. The diff is organised in commits: core stream,
   `files` block, package, docs.
2. **POSIX first, Windows in PR 2** (recommended).
3. **`files.view` defaults to operator**, not viewer, and the package is not bundled.
4. **No trash in v1.** Delete is permanent and confirmed.
5. **Upload size**: default cap 2 GiB; Cloudflare's 100 MB request limit applies to anyone reaching Bosun through
   the tunnel and is documented rather than worked around.

## Implementation notes (v1 as built)

- **Upload transport.** The browser uploader sends the file as the raw `PUT` body. `multipart/form-data` is refused
  with 415 because parsing it would buffer the whole file; there is no multipart path in v1.
- **Stream preview.** `download` and `download_archive` stay attachments. A separate `preview_stream` download action
  sets `stream.disposition: "inline"` and a sandboxing CSP, so images/PDFs render in the side sheet while HTML is
  still served as `text/plain`.
- **Elevated account.** Choosing `service` in settings switches the block to `*_service` action variants (same
  scripts, `as: "service"`) and asks for confirmation before each change. It needs `files.elevated`; the UI banner is
  persistent, and sensitive paths get a second confirmation.
- **Scripts.** The package ships the scripts listed in `widgets/files/scripts/` (list, roots, read, search, du,
  info, write, mkdir, touch, rename, copy, move, delete, chmod, chown, chgrp, archive_list, archive_create,
  archive_extract, download, download_archive, upload). `lib/common.sh` is inserted through `include`; scripts on
  disk do not duplicate it. FreeBSD is declared as a POSIX target alongside Linux; Windows/PowerShell remains out of
  scope.
- **Not in v1.** The separate Roots look and Manage page described above, multipart upload, trash, cross-server copy,
  content search and Windows. Bookmarks and recent folders are in the sidebar; the generic block supplies the rest.
- **Tests actually run.** `npm ci`, `npx tsc --noEmit`, `npm run lint`, full `npx vitest run`, the shell harness under
  `sh` and `busybox sh`, and `shellcheck`/`sh -n` on the package scripts. The live browser/SSH pass is left to the
  test instance.

## Later

Cross-server copy (stream out of one SSH channel into another), trash, share links with expiry, file-change watching
(inotify) for auto-refresh, content search, compare and diff, remote mounts view, Windows.
