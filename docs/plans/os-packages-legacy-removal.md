# OS packages: legacy removal checklist

**Do not execute this checklist as part of phase 7.** It is the plan for the later cleanup, after the gate below is
met. Phase 7 deliberately keeps every legacy path: the collectors and provisioning generators are the oracle for the
package path, and `os.collection_mode` / `os.provisioning_mode` still default to `legacy`. Deleting them before the
gate would remove the only comparison and the only fallback.

The package path is already complete for Linux and Windows; the legacy path exists so a package mistake can be
detected (shadow) and so an operator can switch back (`legacy`) without a release.

## The gate

All three must be true before any step below is executed.

### 1. Shadow mode is clean for at least 7 days

Turn on shadow for at least one Linux and one Windows host:

```bash
curl -X PUT https://<bosun>/api/os-packages/collection-mode \
  -H 'Content-Type: application/json' --cookie '<admin session cookie>' \
  -d '{"mode":"shadow"}'
```

Check every day, for each host:

```bash
# The poller's status JSON (the server page shows the same numbers).
curl -s --cookie '<session>' https://<bosun>/api/servers/<server-id>/health \
  | jq '.poller | {shadowPolls, shadowDiffs, lastShadowDiff, lastShadowError}'
```

Pass when `shadowPolls` grows every day, `shadowDiffs` is `0`, `lastShadowDiff` is `null` (or every difference has a
written explanation), and `lastShadowError` is absent. The server page prints `shadow: N polls, M differences` from
the same fields.

Check the poller log for the two lines that mean a real difference or a broken package path:

```bash
journalctl -u bosun-poller --since '7 days ago' | grep -E 'shadow collection (differs|failed)'
# Container install:
docker logs <poller-container> 2>&1 | grep -E 'shadow collection (differs|failed)'
```

Pass when neither line appears, or when every `differs` line is listed and explained in the sign-off. A
`shadow collection failed` line is always a failure, not a tolerance.

The tolerance table (what counts as a difference) is in `docs/plans/os-packages-phase-4.md`, section 4. Do not widen
a tolerance to make the gate pass; fix the package script or explain the host.

### 2. Package-mode provisioning is live-tested

Follow `docs/plans/os-packages-phase-5.md` on a throwaway Linux host and a throwaway Windows host:

- fresh provisioning, re-provision with replace keys, key prune/remove;
- a failed shell verification (pre-create the shell account in an admin group);
- a failed key test and a missing Docker group (Linux) / profile fallback (Windows);
- the rollback section.

Pass when the step list and the host state match that document, and the audit entry `server.provision` contains the
same steps. The automated tests use a fake `sshExec`; they are not this gate.

### 3. Both flags are `package` on production for a week

```bash
curl -X PUT https://<bosun>/api/os-packages/collection-mode \
  -H 'Content-Type: application/json' --cookie '<admin session cookie>' -d '{"mode":"package"}'
curl -X PUT https://<bosun>/api/os-packages/provisioning-mode \
  -H 'Content-Type: application/json' --cookie '<admin session cookie>' -d '{"mode":"package"}'
```

Check daily for seven days:

```sql
SELECT key, value, updated_at FROM app_config
WHERE key IN ('os.collection_mode', 'os.provisioning_mode');
```

Both must stay `package`. Check the audit trail for the switch and for no rollback:

```sql
SELECT created_at, action, details FROM audit_log
WHERE action = 'config.update' AND details LIKE 'os.%_mode:%'
ORDER BY created_at DESC LIMIT 20;
```

Pass when no host has a `fallbackReason` that says a package failed, no server shows the unknown-platform state for a
reason other than a deliberate removal, and the poller has no `shadow` or `legacy` warnings. The flags being
`package` for a week is what proves the package path is the one actually serving production, not just the tests.

## Live verification so far (2026-12-05, throwaway hosts on AI-NUC)

Images built from `plan/os-packages` (`sha-be1c4cc`, then `sha-697b70b`) on the throwaway test Bosun and on a second,
isolated single-node instance (`test-os-packages`, port 9992). Hosts: an Ubuntu container (`test-bosun-host2`) and a
Windows Server VM (`test-vmhost-win`). This covers parts of gates 1 and 2 only; the 7-day and production-week parts of
the gate are **not** met.

- **Upgrade path:** migration 40 applied to an existing database with data; both built-ins were seeded at 1.1.0; a mixed
  cluster (new node, old nodes) deferred the packages with `needs OS API 1, cluster minimum is 0` until every node was
  upgraded.
- **Shadow collection** (about 15 polls Linux, 7 Windows, minutes not days). It found three real problems that are fixed
  on `plan/os-packages`: the package path's first poll missed the slow tier (`cpu.model` `Unknown`, `coreCount` 1) because
  it only ran the probes the legacy schedule had due (#168); that fix then reported 669 `missing vs ...` diffs on a
  reconnect, because the legacy snapshot of that poll lacks the tiers that were not due (#169); and tolerances were
  missing for load averages, disk throughput and disk usage. After the fixes: Windows 0 differences; Linux only
  `cpu.temp` (47 vs 57 once, 2 of 15 polls). Linux uses the unchanged legacy parsers on the same probe output, so that is
  sensor jitter between two reads about a second apart (laptop thermal zones swing 6 to 10 degrees), not a different
  sensor choice. Expect an occasional `cpu.temp` line over 7 days; treat it as explained.
  - **Measured later (2026-12-06, i5-7260U host):** 40 reads of `x86_pkg_temp` ranged 41 to 53 C (mean 43), and two reads
    150 ms apart differed by up to 8 C. The same probe lists `pch_skylake` (chipset, steady at 43-44 C), an `iwlwifi`
    zone with no data, and the `coretemp` hwmon chip, which is the same package sensor as `x86_pkg_temp`. Both paths run the
    same parser and prefer `x86_pkg_temp`, so the package path already reports the real CPU temperature. Shadow mode now
    compares `temperatureSource` exactly (it would show a different zone being picked) and allows 20 C on the value, which
    still catches a unit error. With that, a `cpu.temp` line is no longer expected; a remaining one is worth a look.
    Checked live on the test stack: 0 temperature differences in 57 polls on each Linux host. The differences that did
    remain were memory (used 5618 vs 5509, free 290 vs 415 on the Linux hosts; 2049 vs 1967 on the Windows VM, 12 diffs
    in 29 polls), the same sampling effect on a busy host; the memory tolerance is now 256 MB, which still catches a
    free-against-available or kB-against-MB mistake.
  - **Windows test VM handshake timeouts (2026-12-06):** `Timed out while waiting for handshake` on `os-win-vm` is the VM
    being power-cycled from its Hyper-V host (System log: event 1074, "Other (Planned)", shutdown type `shutdown` or
    `restart` through the Hyper-V integration services, on 2026-12-01, 12-04 (four times) and 12-06 02:53 UTC), not a
    network fault: the VM sits behind a NAT that still accepts the TCP connection while the guest is down or booting, so the
    SSH client sees a silent peer, not a refused connection. Outside those windows the handshake takes about 0.13 s (15 of
    15 tries), sshd logged no errors in 14 days, and the VM's NIC is a normal 172.30.0.x NAT address with a gateway. The VM
    also runs nested Hyper-V guests (`test-hv-a`, `test-hv-b` at full CPU), which keeps its 4 vCPUs near 44% busy and
    slows its boot. The poller backs off 30 s, 60 s, 120 s, 240 s up to 5 minutes, so a host that was down for 4 minutes is
    noticed again a little later than it came back.
- **Provisioning in package mode:** fresh Linux and fresh Windows (new service and shell accounts, with the host-side
  checks of the procedure), re-provision with replace keys on both (the prune removed only this install's key, left a
  `.bosun-bak`, and kept other installs' keys), wrong admin password (HTTP 400, nothing changed), and a shell account
  that was already in `sudo` (stripped and verified). Package-mode **collection** was also run on both hosts for a few
  minutes with no errors.
- **Second run, on a self-contained stack** (`test-bosun-os`: its own Bosun node, two Ubuntu host containers without Docker, and
  the Windows VM; image `sha-f50d89c`). UI checked with Playwright: the OS packages screen, a FreeBSD zip import with its
  SHA-256 review, and the Add Server platform list built from the packages (FreeBSD, Linux, Windows). Provisioning in
  package mode on an unmanaged record (added with the admin's own key; it gets a proper `bosun-svc`), the no-Docker warning
  path, and replace-keys re-provision on all three hosts. Shadow mode found one more difference, a **legacy** bug that
  also exists on `dev`: `HostAgent.update()` dropped the cached state on a connection change but kept the tier schedule, so
  after a re-provision the slow tier (`system`, `services`) did not run for 5 min (Linux) or 15 min (Windows) and the host
  showed CPU model `Unknown` and 1 core. Fixed in #177 (`tierLast` reset). After the fix: 0 differences on the Windows VM,
  0 on both Linux hosts at baseline, and only the `cpu.temp` jitter after the reconnect.
- **Not covered:** a failed shell verification, key-test failure, Windows prune safety failure, `sshd -t` rejection,
  Windows Server profile fallback, a host without Docker, FreeBSD on a real host, and anything over days.

## What is legacy, what replaces it, and when it goes

The order is the removal order. Steps 1–3 are code; step 4 is the flags and their surface; step 5 is tests and the
guard; step 6 is the image and docs.

### Step 1: shadow comparison

| Legacy path | File(s) | Replaced by |
| --- | --- | --- |
| `compareSnapshots`, `ShadowLogLimiter`, the tolerance table | `src/lib/os/shadow.js`, `src/lib/os/shadow.test.ts` | Nothing; shadow was only a cutover aid. |
| `runShadow`, `shadowState`, `shadowPolls`, `shadowDiffs`, `lastShadowDiff`, `lastShadowError` | `poller.js` (the `runShadow` method, the `shadow` branch in `collect`, the status fields) | The package path is the only path. |
| `shadow` as a valid mode, its description and the card option | `src/lib/os/collection-mode.js`, `src/components/settings/CollectionModeCard.tsx`, `src/app/api/os-packages/collection-mode/route.ts`, `src/lib/mcp/rest-tools.ts` (`collection_mode_*`) | `package` only (or `legacy`/`package` until step 4). |
| The server-page shadow line | `src/app/(dashboard)/settings/servers/[serverId]/page.tsx` | Removed with the status fields. |

Remove shadow only after gate 1. Keep the `legacy` fallback until gate 3; shadow is not a fallback.

### Step 2: legacy collection

| Legacy path | File(s) | Replaced by |
| --- | --- | --- |
| Linux probe string `SCRIPT`, `PROBES`, `buildCommand`, `splitSections`, `buildSnapshot` and every parser (`parseStat`, `parseMeminfo`, `parseLoad`, `parseTemp`, `parseTempInfo`, `parseNetdev`, `parseDiskstats`, `deviceForMount`, `parseGpu`, `parseDf`, `parseIp`, `parseIpProbe`, `parseServices`, `parseSystem`) | `src/lib/collect/linux.js` | `os/linux/collect/probes.sh` + the `canonical` normalizer. |
| Windows probe string `SCRIPT`, `PROBES`, `buildCommand` (collection), `splitSections`, `buildSnapshot`, `_parsers.parseWinTemp` | `src/lib/collect/windows.js` | `os/windows/collect/probes.ps1` + `canonical`. **Keep** the transport exports: `UTF8_OUTPUT`, `PS_STDIN_COMMAND`, `PS_STDIN_INNER`, `SHELL_PROBE`, `parseShellProbe`, `commandForShell`, `isWrongShellResult`, `execScript`, `cleanPowerShellOutput`. |
| `collector.legacy` in the adapter, the `linux` / `windows` requires and the `usePackage` branch | `src/lib/os/adapter.js` | `collector.buildInvocation` + `splitSections` / `buildSnapshot` from the named normalizer. |
| `linux-proc` / `windows-cim` normalizers | `src/lib/os/normalizers/linux-proc.js`, `src/lib/os/normalizers/windows-cim.js` | **Not removed by this checklist.** They are the documented core exception (plan section 2.4) and are still used by the built-in packages. A later, separate change can convert `os/linux` and `os/windows` to canonical output and delete them; until then they stay. |
| The legacy tier export | `poller.js` `TIERS` | `adapter.collector.tiers` directly (already the source; remove the compatibility export). |

The package probe files are the oracle in `src/lib/os/probes.test.ts`; delete that test with the constants. Keep
`src/lib/os/normalizers.test.ts` and the canonical tests; they test the path that remains.

### Step 3: legacy provisioning

| Legacy path | File(s) | Replaced by |
| --- | --- | --- |
| `legacyProvision` and the Linux/Windows `setup*` functions it calls | `src/app/api/servers/provision/route.ts` | `provisionFromPackages` in `src/lib/os/provision-run.ts` (the package route branch). |
| `legacyProvisionKeys` | `src/app/api/servers/provision/keys/route.ts` | `provisionKeysFromPackages` / the package branch in the same file. |
| The Linux half: `setupServiceAccount`, `createShellAccount`, `shellVerifyCommand`, `pruneKeys`, `removeKeys` and their scripts | `src/lib/os/provision-linux.ts` | `os/linux/provision/*.sh` rendered by `provision-run.ts`. |
| The Windows half: `setupServiceAccount`, `createShellAccount`, `shellVerifyCommand`, `pruneKeys`, `removeKeys` and their scripts | `src/lib/os/provision-windows.ts` | `os/windows/provision/*.ps1` rendered by `provision-run.ts`. |
| `sudoersScript`, `unlockScript` | `src/lib/ssh/provision-scripts.ts` | `os/linux/provision/service-sudoers.sh`, `service-unlock.sh`. |
| `shellAccountScript` | `src/lib/ssh/shell-account.js` | `os/linux/provision/shell-account.sh`. **Keep** `parseShellVerification`, `SHELL_VERIFY_COMMAND`, `ADMIN_LIKE_GROUPS`, `SHELL_ACCOUNT_RE`, `DEFAULT_SHELL_ACCOUNT`: core parses the verdict and validates the account name; the package cannot skip that. |
| `windowsShellAccountScript` | `src/lib/ssh/windows-shell-account.js` | `os/windows/provision/shell-account.ps1`. **Keep** `parseWindowsShellVerification`, `WINDOWS_SHELL_VERIFY_COMMAND`, the SID/name lists and `allowExclusionCheckScript`. |
| `linuxPruneScript`, `linuxRemoveScript`, `windowsRemoveScript` | `src/lib/ssh/key-cleanup.ts` | `os/*/provision/key-prune.*`, `key-remove.*`. **Keep** `keyBody`, `KEY_BODY_RE`, `fingerprintOfBody`, `parseCandidates`, `KeyCandidate`: the renderer and the package orchestrator use them. |
| `pruneWindowsKeysScript` | `src/lib/ssh/windows-keys.ts` | `os/windows/provision/key-prune.ps1`. |
| `parseProvisionKeysInput` | `src/lib/ssh/provision-keys-input.ts` | **Keep**: shared by the package route and the key-cleanup route. |
| The legacy branch and `legacy` default | `src/app/api/servers/provision/route.ts`, `src/app/api/servers/provision/keys/route.ts`, `src/lib/os/provisioning-mode.ts` | The package path; the flag is removed in step 4. |

The byte-for-byte oracle is `src/lib/os/provision-oracle.test.ts`; delete it with the generators. Keep
`src/lib/os/provision-render.test.ts`, `provision-run.test.ts` and `provision-unsupported.test.ts`: they test the
remaining path. Keep the parsers' tests; they cover core safety code.

### Step 4: the flags, routes, cards and MCP tools

| Legacy path | File(s) | Replaced by |
| --- | --- | --- |
| `os.collection_mode` (`legacy`, `shadow` or `package`), its parser, route, card, MCP tools | `src/lib/os/collection-mode.js`, `src/app/api/os-packages/collection-mode/route.ts`, `src/components/settings/CollectionModeCard.tsx`, `src/lib/mcp/rest-tools.ts`, `src/lib/mcp/rest-routes.ts` | Collection always uses the package. Delete the key from `app_config` or leave it ignored; a one-line migration can drop it. |
| `os.provisioning_mode` (`legacy` or `package`), its parser, route, card, MCP tools | `src/lib/os/provisioning-mode.ts`, `src/app/api/os-packages/provisioning-mode/route.ts`, `src/components/settings/ProvisioningModeCard.tsx`, `src/lib/mcp/rest-tools.ts`, `src/lib/mcp/rest-routes.ts` | Provisioning always uses the package. |
| The `legacy` fallback and the "set the flag back to legacy" text | The two routes, the settings pages, the error messages in `provision-run.ts` | Remove the text; a package without provisioning reports `PROVISIONING_UNSUPPORTED` as it does now. |

Only remove the flags after gate 3. The flags are the rollback path; removing them before the week is over removes the
only way back without a release.

### Step 5: oracle tests and the guard exemptions

| Legacy test / exemption | File(s) | Action |
| --- | --- | --- |
| Probe files equal the legacy `SCRIPT` constants; package invocation equals the legacy invocation | `src/lib/os/probes.test.ts` | Delete with the constants. |
| Every package script equals the legacy generator | `src/lib/os/provision-oracle.test.ts` | Delete with the generators. |
| The adapter equals the old tier list, power, exec, quoting, terminal and shell verify | `src/lib/os/parity.test.ts` | Delete the legacy side; keep the package assertions. |
| Detection equals the old TypeScript logic | `src/lib/os/detect-scripts.test.ts` | Keep the package fixtures; remove the ported oracle if it only exists for the comparison. |
| Power and WoL tables copied from the old code | `src/lib/os/power.test.ts`, `src/lib/os/wol.test.ts` | Keep as package behaviour tests; remove only the "old string" comments. |
| Shadow comparison | `src/lib/os/shadow.test.ts`, the shadow cases in `src/lib/os/collection-mode.test.ts` | Delete with step 1. |
| Legacy collector parsers | `src/lib/collect/*.test.ts` (Linux/Windows parser tests) | Delete with the collectors; keep the transport tests (`windows-transport.test.ts`, `windows-output.test.ts`). |
| Legacy provisioning scripts | `src/lib/ssh/provision-scripts.test.ts`, `key-cleanup.test.ts` (generator cases), `windows-keys.test.ts` | Delete the generator cases; keep the parser/helper cases. |
| Guard exemptions for legacy provisioning | `src/lib/os/guard.test.ts` `EXEMPT`: `src/lib/ssh/provision-scripts.ts`, `src/lib/ssh/key-cleanup.ts` | Remove once those files hold only shared helpers (or move the helpers and drop the exemption). |
| Guard `COMMAND_ALLOW` entry for the legacy route | `src/lib/os/guard.test.ts` | Remove when `legacyProvision` is gone. |
| Guard `ALLOW` list | `src/lib/os/guard.test.ts` | It is empty today; keep it empty and keep the new command-knowledge test. |

Do not delete `src/lib/os/guard.test.ts` or `src/lib/os/dockerfile-closure.test.ts`; they are the rails that keep the
next OS-specific change from leaking into core.

### Step 6: image and docs

- Update the runtime `Dockerfile` copy list: remove the `src/lib/collect/linux.js` and collection-only `windows.js`
  copies if the files are gone; keep the transport copies. `src/lib/os/dockerfile-closure.test.ts` computes the
  closure, so it will fail until the list is right.
- Update `docs/create-an-os-package.md`, `docs/create-your-own-widget.md` and `widgets/README.md` to say the package
  path is the only path and to remove the `legacy`/`shadow` flag instructions.
- Update `docs/plans/os-packages.md` (this checklist is executed) and remove the phase notes' references to the
  legacy fallback.
- Remove the `os.collection_mode` / `os.provisioning_mode` rows from `app_config` if the routes no longer read them;
  leave a note in the release notes.

## What stays in core forever

The two **transport families** are not legacy and are not removed:

- `posix` — `src/lib/collect/ssh.js`, `src/lib/ssh/platform.ts`, `src/lib/ssh/connection-pool.ts`,
  `src/lib/ssh/admin-exec.ts`, the quoting helpers in `src/lib/widgets/runtime/script-run.js`, the shell-account
  parsers.
- `powershell` — `src/lib/collect/windows.js` (`execScript`, `UTF8_OUTPUT`, `PS_STDIN_COMMAND`, `PS_STDIN_INNER`,
  `SHELL_PROBE`, `parseShellProbe`, `commandForShell`, `isWrongShellResult`, `cleanPowerShellOutput`),
  `src/lib/ssh/windows-*` transport helpers.

Why they stay:

- Every package script needs the transport to run; it is the bootstrap layer. A package cannot define it.
- The Windows transport is a set of hard-won workarounds: `cmd.exe`'s 8191-character command line, Defender killing
  encoded-and-compressed stagers, PowerShell 5.1 hanging on direct stdin reads, and a `DefaultShell` that can change
  mid-connection. A mistake here breaks every host at once and is security-sensitive.
- A transport change is a Bosun release, not a package import. That is the documented v1 boundary (plan section 3.2).

The **normalizers** `linux-proc` and `windows-cim` also stay for now. They are the documented core exception for the
bundled first-party packages; only a bundled package may name them, and the built-in probe scripts still emit their
legacy shapes. Converting those two packages to `canonical` is a separate change with its own shadow run, not part of
this checklist.

The **package store, loader, registry, API level, bundled seed, protected built-ins, import review and guard tests**
stay. They are the package path, not the legacy path.

## Sign-off template

```
Date:
Build/commit:
Linux host(s):            shadowPolls=… shadowDiffs=… lastShadowError=…
Windows host(s):          shadowPolls=… shadowDiffs=… lastShadowError=…
Shadow window:            … (≥ 7 days, no unexplained `shadow collection differs` lines)
Provisioning live test:   Linux <host> pass/fail; Windows <host> pass/fail (phase-5 procedure)
Flags:                    os.collection_mode=package since …; os.provisioning_mode=package since … (≥ 7 days)
Audit check:              SELECT … returned package/package, no rollback
Exceptions:               (each difference, why it is explained, and the package fix or host note)
Approved by:
```

If any check fails, fix the package or the host and restart the window. Do not delete the legacy code to make the
warning go away.
