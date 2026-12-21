# Cross-server File Manager transfers

Status: engine, API and tests are in place; the File Manager scripts and UI are a follow-up task.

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
   adapter's `deleteVerified`, which re-checks size and modified time immediately before deleting and
   refuses if they changed. It then removes only empty directories that were in the manifest. There is
   no recursive delete. New, skipped or unverified items stay.
4. **The destination is staged.** A folder is built in `.bosun-transfer-<jobId>` inside the destination
   folder and renamed to its final name only after every file verified. A failed or cancelled transfer
   removes its own staging data. An existing destination is never overwritten except under the
   `overwrite` policy, and then through the upload script's temp-file-then-rename.
5. **Cancel stops both stream sessions, cleans staging, and leaves the source untouched.** Once the
   source deletion has started, cancellation is refused (`TOO_LATE`): stopping a verified delete
   half-way would be worse than finishing it.
6. **Two permission checks and two audits.** The API checks `files.read` on the source, `files.write` on
   the destination, and `files.delete` on the source for a move. The runner writes `transfer.start`,
   `transfer.complete`, `transfer.cancel` and `transfer.delete_source` audit entries to both servers. The
   details contain counts, bytes, the verification result and what was deleted; never file contents.
7. **The result says what happened.** `verified`, `copied`, `moved`, `skipped[]`, `failed[]`,
   `sourceKept`, `reason`, plus `deleted[]`, `verifiedRels[]`, `deleteSkipped[]`, `deleteFailed[]` and
   `warnings[]`. A move that did not auto-delete its source can be finished later with the explicit
   delete-source endpoint.

## Port contract

`src/lib/transfer/types.ts` defines `TransferPort`. One port is one server on one platform. The engine
never imports SSH, the File Manager or the database; tests use in-memory fakes.

| Method | Contract |
| --- | --- |
| `tree(path, jail?)` | Manifest `{root, kind:'file'\|'dir', entries:[{rel, kind:'file'\|'dir'\|'link'\|'other', size, modified}], files, bytes, truncated}`. `rel` is always `/`-separated and relative to the root. Links are reported, never followed. |
| `openDownload(path, jail?)` | Stream session with the file's bytes, the header size (or `null`), and `abort()`/`done`. Uses the File Manager `download` stream action. |
| `openUpload(dir, name, declaredSize, conflict, jail?)` | Stream session using the `upload` stream action. The script writes a temp file and renames it; `declaredSize` is the `expected_bytes`/Content-Length value (required on Windows). |
| `hash(path, jail?)` | `{size, sha256, modified}` re-read from that host's disk. |
| `mkdir`, `rename`, `stat` | One directory, one rename inside a parent, one stat (`null` when absent). |
| `freeSpace(dir, jail?)` | Free bytes on the destination filesystem. |
| `deleteVerified(base, files[{rel,size,modified}], dirs[rel], jail?)` | Deletes only the named files after re-checking size and modified time, then removes named empty directories. `''` names `base` itself. Returns `{deleted[], skipped[{rel,reason}], failed[{rel,reason}]}`. Never recursive. |
| `setMtime?` | Optional. When absent or failing, the result records `mtimeNotPreserved`. |
| `join`, `baseName`, `dirName` | Native path helpers. `rel` stays `/`-separated in the engine and is mapped to the host separator by the adapter. |

The real adapter is `src/lib/transfer/adapter.ts`. It prefers datasets named `tree` and `hash`, and
actions named `mkdir`, `rename`, `delete_verified` and optionally `set_mtime`, falling back between
dataset and action for the read-only ones. It uses the existing `download` and `upload` stream actions
through `prepareStreamAction` and `openStreamSession`, the same code paths and permission checks as the
HTTP stream routes. The new `tree`, `hash`, `delete_verified` and `set_mtime` scripts are provided by
the follow-up File Manager task.

### Script contract for the follow-up task

- `tree` (dataset or action): params `path`, `jail`; prints the manifest above. `truncated` must be true
  when the listing was cut short. Links use `kind:'link'` and are never followed. A link or special file
  as the root itself must be reported as an entry with `rel:''` and its kind, so the engine refuses it.
- `hash` (dataset or action): params `path`, `jail`; prints `{size, sha256, modified}` after reading the
  file from disk.
- `delete_verified` (action or dataset): params `base`, `files` (JSON array of `{rel,size,modified}`),
  `dirs` (JSON array of rel values, `''` = base), `jail`; re-checks each file's size and modified time
  immediately before deleting, deletes only exact paths, removes only now-empty named directories, and
  prints `{deleted[], skipped[{rel,reason}], failed[{rel,reason}]}`.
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

The explicit manual delete for a finished copy, an un-deleted move, or a cancelled transfer (which keeps
any verified files it had already copied).

```json
{"confirm": true, "scope": "verified"}
```

- `verified`: only files whose three hashes agreed (recorded in `result.verifiedRels`). Empty manifest
  directories may be removed; unverified files keep their folder.
- `all`: allowed only for a `failed` job whose copy failed verification. Requires
  `{"confirm": true, "scope": "all", "acknowledge": "unverified"}`. It still deletes only manifest items
  one by one through `deleteVerified`, never recursively. It is audited on both servers with a loud
  warning flag.

Both scopes need `files.delete` on the source. The response is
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
node was running as `failed` with `Interrupted: Bosun restarted ...; the source was not changed`. A
transfer whose node stopped updating for ten minutes is marked `failed: lost contact` the next time the
list is read.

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

Paths are native on each side. The manifest's `rel` is `/`-separated; the adapter maps it to the host
separator. Linux mode and owner are not carried to Windows. A Linux destination gets whatever ownership
policy the File Manager upload action uses. Modified time is preserved when the destination provides
`setMtime`; otherwise `result.mtimeNotPreserved` lists the files and
`result.mtimeNotPreservedCount` counts them.

## Tests

- `src/lib/transfer/engine.test.ts` — every safety rule, copy/move, folder staging, links, name
  pre-flight, case collisions, limits, mtime, and cancel at each stage.
- `src/lib/transfer/relay.test.ts` — real Node streams: backpressure, a 2 GiB counting stream, abort
  propagation to both sessions, short streams, sink errors, and the in-flight SHA-256.
- `src/lib/transfer/store.test.ts` — node-restart recovery, concurrency counts, cross-node cancel, stale
  expiry.
- `src/lib/transfer/runner.test.ts` — both-server audits (no contents), delete-source scopes, too-late
  cancel, interrupted recovery.
- `src/app/api/transfers/route.test.ts` — permission denials on both sides, same server, limits,
  validation, ownership, cancel and delete-source confirmation.

## What was not verified

Nothing ran against real hosts. The tests use in-memory ports and real Node streams only. In
particular, these need the follow-up File Manager scripts and a real Linux/Windows pair:

- the exact JSON printed by `tree`, `hash`, `delete_verified` and `set_mtime`,
- the upload script's `expected_bytes` behaviour and final `path` field on each platform,
- Windows path length, reserved-name and case-insensitivity behaviour in the real Win32 layer,
- SSH channel teardown timing when a transfer is cancelled mid-file,
- actual free-space reporting on each File Manager platform,
- modified-time preservation on Windows and Linux.
