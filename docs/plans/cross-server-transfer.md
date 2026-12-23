# Cross-server File Manager transfers

Status: engine, API, tests, the POSIX File Manager scripts and the Windows `tree`, `hash` and `delete_verified` scripts
are in place; the Windows scripts have not run on a live Windows host yet, and the UI is a follow-up task.

Bosun copies and moves files and folders between two managed servers. The bytes flow

```
host A --SSH--> Bosun --SSH--> host B
```

and never through the browser. The browser sends one small JSON command and then polls a short status
document. A Cloudflare tunnel's request-body limit therefore never applies to file data.

Relaying through Bosun is deliberate. There is no host-to-host copy, no third connection between the
hosts, and no temporary archive in the browser.

## Safety rules

These are not best-effort; each one is covered by `src/lib/transfer/engine.test.ts`.

1. **COPY never changes the source.** The source is opened read-only and is hashed again after the copy.
2. **MOVE deletes only after the whole copy is verified by content.** For each file three SHA-256 values
   must agree:
   - the hash of the bytes as they passed through the relay,
   - the hash of the destination file re-read from disk after its upload script renamed it into place,
   - the hash of the source re-read from disk after the copy.
   The sizes must match too, and the source's `modified` time and size must be the same before and after
   the copy. A mismatch, error, cancel, lost connection, skipped item, link or special file, permission
   problem, or a file that changed keeps that file's source. A folder's source folder is removed only
   when every item inside it was verified and deleted.
3. **Deletion is narrow.** The delete step names each verified file by its exact path and calls the
   adapter's `deleteVerified`, which re-reads the file immediately before deleting: size, modified time
   and the SHA-256 of the current content must all match the verified values. A file without the verified
   hash is refused (`no content hash`); a changed file is skipped (`changed since the copy`). It then
   removes only empty directories that were in the manifest. There is no recursive delete. New, skipped or
   unverified items stay. This is one extra full read of every source file on a move, in addition to the
   relay and the post-copy verification read; it is deliberate, because size and modified time alone cannot
   prove the content is still the same.
4. **The destination is staged.** A folder is built in `.bosun-transfer-<jobId>` inside the destination
   folder and renamed to its final name only after every file verified. A failed or cancelled transfer
   removes its own staging data. An existing destination is never overwritten except under the
   `overwrite` policy, and then through the upload script's temp-file-then-rename.
   The staging folder is recorded on the job (`result.leftovers: [{serverId, path, reason}]`) the moment
   the engine creates it, and again whenever its cleanup fails, so a job that dies before it can write its
   final result still names the folder. Nothing removes a leftover automatically: it holds unverified
   bytes and a person decides. The result card shows
   `A partial copy was left at <path> on <server>; it is safe to delete`.
5. **Cancel stops both stream sessions, cleans staging, and leaves the source untouched.** Once the
   source deletion has started, cancellation is refused (`TOO_LATE`): stopping a verified delete
   half-way would be worse than finishing it.
6. **Two permission checks and two audits.** The API checks `files.read` on the source, `files.write` on
   the destination, and `files.delete` on the source for a move. The runner writes `transfer.start`,
   `transfer.complete`, `transfer.cancel` and `transfer.delete_source` audit entries to both servers. The
   details contain counts, bytes, the verification result and what was deleted; never file contents.
7. **A refusal is never an empty tree.** A dataset script that refuses its work (a path outside the jail, a
   permission failure, a missing path) exits non-zero and prints `{"error":"..."}`; the runtime answers HTTP 200 with
   that payload as `data`. The adapter treats any dataset payload with a string `error` as a failure and fails the job
   with the script's message. Only `does not exist` and `not a folder` count as "the item is absent" in `stat`, because
   the engine asks about names that do not exist yet; a refusal there is a failure too. An empty folder is still a
   legal transfer, so emptiness is never refused - it is just never invented from an error.
8. **A move never deletes the allowed folder itself.** A move whose source is the jail root is refused before
   anything is read (`the source is the allowed folder itself`): the copy would succeed, the verified delete would
   remove every file under the jail, and the job would report a clean move of a folder that is still there. A copy of
   the jail root is allowed, because a copy deletes nothing.
9. **The result says what happened.** `verified`, `copied`, `moved`, `skipped[]`, `failed[]`,
   `sourceKept`, `reason`, plus `deleted[]`, `verifiedRels[]`, `deleteSkipped[]`, `deleteFailed[]` and
   `warnings[]`. A move that did not auto-delete its source can be finished later with the explicit
   delete-source endpoint.

## Port contract

`src/lib/transfer/types.ts` defines `TransferPort`. One port is one server on one platform. The engine
never imports SSH, the File Manager or the database; tests use in-memory fakes.

| Method | Contract |
| --- | --- |
| `tree(path, jail?)` | Manifest `{root, kind:'file'\|'dir', entries:[{rel, kind:'file'\|'dir'\|'link'\|'other', size, modified, unreadable?}], files, bytes, truncated}`. `rel` is always `/`-separated and relative to the root. A folder's entries do not include the root itself; a single file, a link or a special root is one entry at `rel:''`. Links are reported, never followed. A folder the host cannot read is an entry with `unreadable:true`, and the engine refuses the transfer. |
| `openDownload(path, jail?)` | Stream session with the file's bytes, the header size (or `null`), and `abort()`/`done`. Uses the File Manager `download` stream action. |
| `openUpload(dir, name, declaredSize, conflict, jail?)` | Stream session using the `upload` stream action. The script writes a temp file and renames it; `declaredSize` is the `expected_bytes`/Content-Length value (required on Windows). |
| `hash(path, jail?)` | `{size, sha256, modified}` re-read from that host's disk. |
| `mkdir`, `rename`, `stat`, `list` | One directory, one rename inside a parent, one stat (`null` when absent), one readable listing. `stat` lists the parent; when that listing is truncated and the name is not in it, it asks about the exact path through the `hash` dataset instead (success = file, "is a folder" = dir, "symbolic link" = link, a definite "does not exist" = `null`, any other error throws). `list` throws when the directory cannot be read and is used as the positive control for a marker lookup that answered "absent". |
| `freeSpace(dir, jail?)` | Free bytes on the destination filesystem. |
| `deleteVerified(base, files[{rel,size,modified,sha256}], dirs[rel], jail?)` | Deletes only the named files after re-reading size, modified time and SHA-256; a missing or different hash is skipped, never deleted on size and time alone. Then removes named empty directories. `''` names `base` itself. Returns `{deleted[], skipped[{rel,reason}], failed[{rel,reason}]}`. Never recursive. |
| `setMtime?` | Optional. When absent or failing, the result records `mtimeNotPreserved`. |
| `join`, `baseName`, `dirName` | Native path helpers. `rel` stays `/`-separated in the engine and is mapped to the host separator by the adapter. |

The real adapter is `src/lib/transfer/adapter.ts`. It prefers datasets named `tree` and `hash`, and
actions named `mkdir`, `rename`, `delete_verified` and optionally `set_mtime`, falling back between
dataset and action for the read-only ones. It uses the existing `download` and `upload` stream actions
through `prepareStreamAction` and `openStreamSession`, the same code paths and permission checks as the
HTTP stream routes. The new `tree`, `hash`, `delete_verified` and `set_mtime` scripts are provided by
the follow-up File Manager task.

### Script contract for the follow-up task

- `tree` (dataset or action): params `path`, `jail`; prints the manifest above. Names are base64 in `rel_b64` (and
  the root path in `root_b64`) so a newline or a non-UTF-8 byte cannot break the JSON; the adapter decodes them. A
  folder's entries do not include the root itself; a single file, a link or a special root is one entry at `rel:''`.
  `truncated` is true when the listing was cut short. The File Manager script caps a tree at 200000 entries and the
  dataset's 8 MiB output budget; a larger tree is refused, never copied in part. Links use `kind:'link'` and are
  never followed. A folder that cannot be read is an entry with `unreadable:true`, and the engine refuses the
  transfer instead of copying an incomplete tree.
- `hash` (dataset or action): params `path`, `jail`; prints `{size, sha256, modified}` after reading the file from
  disk. A link, a folder or a special file is refused; the hash streams, so a large file is never loaded into memory.
- `delete_verified` (action): params `base`, `files`, `dirs`, `jail`. `files` is one
  `<rel_b64><TAB><size><TAB><modified><TAB><sha256>` line per file and `dirs` is one `<rel_b64>` line per folder,
  deepest first; `-` means `rel:''` (the base itself). The adapter splits a big move into several calls because a
  text parameter holds 65536 characters and 2000 lines. The script re-reads each file immediately before the
  unlink: size and modified time must still match, and the SHA-256 of the current content must equal the fourth
  field. A missing or malformed hash is skipped `no content hash`; a changed file is skipped
  `changed since the copy`. The hash streams through `sha256sum`/`shasum`/`openssl`, so a large file is never
  loaded into memory. Each file is hashed and, only if it matches, unlinked before the next file starts, so there
  is no batch-hash-then-delete-later gap. The script deletes only exact paths, removes only now-empty named
  directories (never `rm -r`), and prints `{deleted:[rel_b64...], skipped:[{rel_b64,reason}],
  failed:[{rel_b64,reason}]}`. The adapter decodes the names. This is the extra full source read on a move: the
  relay reads the file, the post-copy verification reads it again, and this final check reads it once more.
- `set_mtime` (optional action): params `path`, `modified` (epoch seconds), `jail`.

## API

All requests are small JSON. `POST /api/transfers` returns `202 {data:{id}}` immediately; the job runs in
the background so a Cloudflare request timeout cannot cut it.

### `POST /api/transfers`

```json
{
  "from": {"serverId": "s1", "path": "/srv/data", "jail": "/srv"},
  "to":   {"serverId": "s2", "dir": "C:\\Backups", "jail": "C:\\"},
  "mode": "copy",
  "conflict": "skip",
  "preserveMtime": true
}
```

- `mode`: `copy` or `move`.
- `conflict`: `skip` (default), `overwrite`, or `rename`. `rename` applies only to an existing destination
  name; it never hides an invalid name.
- Same-server requests are rejected with `SAME_SERVER`; use the File Manager's own copy/move actions.
- Permission failures are `403`. The concurrency limit is `429 TRANSFER_LIMIT`.

### `GET /api/transfers/:id`

Returns `{data:{transfer}}` with `status` (`queued`, `running`, `verifying`, `deleting`, `done`,
`failed`, `cancelled`), `phase`, `progress:{filesDone, filesTotal, bytesDone, bytesTotal, current}`,
`message`, `result`, `cancelRequested`, and `deleteSourceAvailable`. Only the owner or an admin may read
it.

### `GET /api/transfers`

Recent jobs. A non-admin sees only their own. An admin may pass `userId=<id>` or `userId=all`; `limit`
(default 50, max 200) and `status` filter the list.

### `POST /api/transfers/:id/cancel`

Stops both stream sessions and cleans staging. Returns `409 NOT_RUNNING` when the job is not active and
`409 TOO_LATE` once the source deletion has started.

### `POST /api/transfers/:id/delete-source`

The explicit manual delete for a finished copy or an un-deleted move.

```json
{"confirm": true, "scope": "verified"}
```

- Only `verified` is accepted. A job whose `result.verified` is not true is refused with `409 COPY_NOT_VERIFIED`:
  its staged copies may have been discarded (a cancel, a failed file, a lost worker or a failed rename), so no
  source file of it is known to exist at the destination. This also protects records stored before the engine
  cleared `verifiedRels` when it discarded a staging folder.
- `verified`: only files whose three hashes agreed (recorded in `result.verifiedRels` and
  `result.verifiedHashes`). The destination is read once with a `tree` call on `result.destinationRoot`; a file is
  named only when its kind is `file`, its size matches, and either its modified time matches the manifest or its
  content hash matches the recorded hash. A file whose copy is missing, is not a regular file, has a different size,
  content or hash, or could not be checked is skipped, never deleted. A truncated or unreadable tree covers only the
  entries it returned; files it does not cover are skipped. An expected destination directory that is now a link,
  a file, unreadable or missing skips its files. Empty manifest directories may be removed; unverified files keep
  their folder. The manual delete passes the recorded hash, so the script re-checks the content once more before each
  unlink.
- Two server entries can reach one storage. Before any source item is named (the manual delete and the automatic
  move delete), a uniquely named marker file is written in the destination directory and looked up by its exact path
  through the source port (the `hash` dataset, never a listing, which a large folder can truncate). A visible marker
  proves both names reach one directory; when the item names are equal too, the source is the copy itself, so it is
  skipped with a "same file" reason and `sourceKept` stays true. For a single file the probe compares its parent
  directories; for a folder it compares the source root with `destinationRoot` once, because the destination tree
  check has proved every accepted destination subfolder is a real directory under that root (and the automatic move
  delete has just created that tree). Probing every subfolder would cost one upload, hash and delete each and take
  hours on a large tree. Every marker is removed. A marker that cannot be written or removed, or a probe error,
  refuses the delete (`409 SAME_STORAGE_UNKNOWN`; a move keeps its source): nothing is deleted without a successful
  probe. This is checked live, so old records are covered too.
- The service-account retry deletes with a stronger account than the one that ran the probe. A marker-absent answer is
  therefore trusted only after listing the probed source directory succeeds; a source folder that is already gone must
  be shown absent from a listable parent, and every other error refuses with `409 SAME_STORAGE_UNKNOWN` and deletes
  nothing. The normal account and the automatic move keep the cheaper probe.
- The old `all` scope, which deleted unverified source items after an acknowledgement, was removed. Sending it
  is refused with `400 SCOPE_ALL_REFUSED`.

The verified scope needs `files.delete` on the source. The response is
`{deleted[], skipped[], failed[], sourceKept}`.

## Database

Migration 42 (`cross_server_transfers`) adds `transfers` and three indexes:

- identity and request: `id`, `owner_user_id`, `from_server_id`, `from_path`, `from_jail`,
  `to_server_id`, `to_dir`, `to_jail`, `mode`, `conflict`, `preserve_mtime`
- job state: `status`, `phase`, `node`, `files_total`, `files_done`, `bytes_total`, `bytes_done`,
  `current_item`, `message`, `cancel_requested`, `created_at`, `updated_at`, `finished_at`
- snapshots: `manifest` and `result` (JSON), so a later explicit delete works from the same snapshot the
  copy verified.

At startup `src/instrumentation.ts` calls `recoverInterruptedTransfers()`. It marks every transfer this
node was running as `failed` with `Interrupted: Bosun restarted ...; the source was not changed`, keeps the
`leftovers` already stored in the result, and adds the leftover sentence to the result's warnings. A
transfer whose node stopped updating for ten minutes is marked `failed: lost contact` the next time the
list is read, with the same leftover handling.

## Limits and defaults

Seeded in `app_config` and editable under Settings:

| Key | Default | Meaning |
| --- | --- | --- |
| `transfer.max_bytes` | 214748364800 (200 GiB) | Largest whole transfer |
| `transfer.max_files` | 200000 | Most files in one transfer |
| `transfer.max_file_bytes` | 2147483648 (2 GiB) | Largest single file (the upload action caps it at 2 GiB) |
| `transfer.max_concurrent` | 3 | Running transfers per source or destination server |
| `transfer.streams` | 2 | Concurrent file streams inside one transfer |
| `transfer.windows_max_path` | 260 | Longest destination path on Windows |
| `transfer.posix_max_path` | 4096 | Longest destination path on POSIX |

Pre-flight reads the whole source manifest before any byte moves and refuses the whole request, with the
complete problem list, when:

- the listing was truncated, or the source is a link/special file,
- the file count, total bytes or a single file exceeds a limit,
- the destination folder is missing or is not a folder,
- the destination has less free space than the transfer needs,
- a Windows destination name is reserved (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`,
  including with an extension), ends in a dot or space, or contains `<>:"|?*` or a control character,
- a path is longer than the destination's limit (both the final path and the staging path are checked),
- two manifest names differ only by case on a case-insensitive destination.

Links and special files are listed in `result.skipped[]`, never followed, never copied, and they block
removal of their source folder. A folder move onto an existing folder is refused under `overwrite`
(use `rename` or `skip`); a single file may be overwritten through the upload script's temp+rename.

## Windows and Linux

Paths are native on each side. The manifest's `rel` is `/`-separated on both platforms; the adapter
maps it to the host separator and normalises a destination typed with forward slashes (`C:/Backups`) to
`C:\Backups`, so every path it builds is one native string. Linux mode and owner are not carried to
Windows. A Linux destination gets whatever ownership policy the File Manager upload action uses.
Modified time is preserved when the destination provides `setMtime`; otherwise `result.mtimeNotPreserved`
lists the files and `result.mtimeNotPreservedCount` counts them, and the done message names the count so the
job row cannot claim a clean copy that silently dropped the times.

Both tree scripts list every item exactly once: a folder's row comes from its parent's listing and the walk
never emits it again, so the engine never creates a folder twice. The engine refuses a listing that names one
item twice (folded for a case-insensitive destination) before it writes anything.

On Windows any reparse point - a junction, a symbolic link or a volume mount point - is a link: the tree
reports it as `kind: "link"`, the hash refuses it, and `delete_verified` never deletes through or into one
(a folder in an item's path that is now a link refuses that item). A read-only file is kept and reported
as `skipped: read-only`; the transfer contract has no force flag.

## Tests

- `src/lib/transfer/engine.test.ts` — every safety rule, copy/move, folder staging, links, name
  pre-flight, case collisions, limits, mtime, cancel at each stage, and the staging folder recorded as a
  leftover (as soon as it is created, and when its cleanup fails).
- `src/lib/transfer/relay.test.ts` — real Node streams: backpressure, a 2 GiB counting stream, abort
  propagation to both sessions, short streams, sink errors, and the in-flight SHA-256.
- `src/lib/transfer/store.test.ts` — node-restart recovery (including a recorded staging folder kept and
  named), concurrency counts, cross-node cancel, stale expiry.
- `src/lib/transfer/runner.test.ts` — both-server audits (no contents), delete-source scopes, too-late
  cancel, interrupted recovery.
- `src/app/api/transfers/route.test.ts` — permission denials on both sides, same server, limits,
  validation, ownership, cancel and delete-source confirmation.

## What was not verified

The POSIX scripts run in `src/lib/transfer/adapter-e2e.test.ts` over real files. Nothing ran against a
real Windows host: `test/widgets/files/windows.tests.ps1` covers the pure helpers on any host with pwsh and
runs the shipped scripts end to end only on a host that uses Windows path rules. In particular, these
still need a real Linux/Windows pair:

- the exact JSON printed by `tree`, `hash`, `delete_verified` and `set_mtime` on Windows,
- the upload script's `expected_bytes` behaviour and final `path` field on each platform,
- Windows path length, reserved-name and case-insensitivity behaviour in the real Win32 layer,
- a folder `rename` of the staging folder, and `Directory.Delete` of a folder that is in use,
- SSH channel teardown timing when a transfer is cancelled mid-file,
- actual free-space reporting on each File Manager platform,
- modified-time preservation on Windows and Linux.
