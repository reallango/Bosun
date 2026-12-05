# OS packages — phase 2 notes (package store)

Implements section 2 and 3.3 of `os-packages.md`. Phases 0/1 (adapter, registry, image loader, V40
migration, `GET /api/os-packages`) are unchanged in behaviour; this phase adds the database copy on top.

## Effective packages

`src/lib/os/loader.js` now resolves, per id, the effective package:

- both image built-ins are always present as the fallback;
- a DB row wins when its manifest validates, its `requires.api <= OS_API_LEVEL`, and (for a built-in) its
  version is not older than the image's; otherwise the image copy stays with a `fallbackReason`
  (`needs OS API level N`, `failed validation: …`, `installed version … is older than the image's …`);
- third-party ids exist only while their DB row does.

Runtime processes inject rows through `setInstalledSource(rows)` / `refreshInstalled(queryFn)`.
`src/lib/os/db-source.js` runs the fixed `INSTALLED_SQL` and `startInstalledRefresh` refreshes at start and
every 30 s; a failed query keeps the previous validated set (last known good). `src/lib/os/web-source.ts`
is the web process's adapter over the TS rqlite client and is called after install/remove. `readOsFile`
reads the DB `files` JSON for DB packages and the folder for image copies, with the same path checks and a
content-hash cache. `setInstalledSource`/`clearInstalledSource` clear the adapter cache; `adapter.js`
registers its clearer with the loader rather than a lazy `require` (a second module copy under a test runner
would clear the wrong cache).

`poller.js` and `ws-server.js` start the refresh; the Dockerfile copies `db-source.js` and
`manifest-source-rules.js` next to the existing CJS files.

## Seeding

`src/lib/os/bundled-seed.ts` inserts the image built-ins (`source='bundled'`, `protected=1`), upgrades when
the image is newer, never downgrades, and never touches a non-bundled (admin upload) row. A version needing
an OS API level above the lowest voter is deferred; the image copy stays in force. The pure
`seedDecision` is unit-tested. Runs after migrations (`db/initialize.ts`), after a rollout
(`update/rollout.ts`), and on a leader-only retry timer (`instrumentation.ts`, 1 min then every 5 min).

Cluster reporting is extended additively: `/api/health` reports `os_api_level`, `NodeStatus.osApiLevel`
carries it, and `src/lib/os/cluster-level.ts` reduces the voter nodes to a minimum (unknown = 0 for OS
packages).

## Protections and import

`src/lib/os/package-store.ts` mirrors the widget store:

- `protected=1` cannot be removed (409 `PROTECTED`);
- an upload for a built-in id must be strictly newer than the image version (409 `VERSION_FLOOR`);
- removing a third-party package servers still use is 409 `IN_USE` with the server names, unless
  `?force=1` (those hosts then show the existing “Unknown platform … install its OS package” state);
- every replace/remove writes `os_package_history` (newest N kept).

`POST /api/os-packages/import?review=1` returns the manifest summary, every file with size and SHA-256, the
script files and warnings plus a signed review token; the confirm request must send the same bytes and
token. Import/remove require the new core permission `os_packages.manage` (admin, high risk, global); the
list stays readable by any signed-in user. Source-dependent manifest rules live in
`src/lib/os/manifest-source-rules.js`: a third-party package may only name the `canonical` normalizer
(`collector.normalizer` is only checked when present until phase 4). Import and remove are audited with
`AuditActions.OS_PACKAGE_IMPORT` / `OS_PACKAGE_REMOVE`.

The settings screen `src/app/(dashboard)/settings/os-packages/page.tsx` lists name/id/version/source/family,
the protected badge, the fallback reason and the server count, with review-dialog import and remove. REST/MCP
get read-only list/get tools; no import through MCP.

## Verification

- `npm ci --no-audit --no-fund`
- `npx tsc --noEmit` — clean
- `npm test` — **295 test files passed, 1 skipped; 2911 tests passed, 15 skipped**
