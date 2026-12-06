# Plan: OS packages (pluggable operating systems)

Status: **phases 0 to 6 merged on this branch; phase 7 in review.** Written against `dev` at v0.2.2 (`aefd55b`).
The counts and file references in the phase descriptions come from reading and grepping that commit; each phase's own
notes file records what it changed and how it was verified.

Goal: adding support for another operating system means importing an **OS package** (details plus scripts), not changing
Bosun's code. **Linux and Windows are converted to the same format**, so they are upgraded the same way and the
interface third parties get is the one the built-ins already use.

## 1. Where OS-specific logic lives today

`servers.platform` is `'linux' | 'windows'`, enforced by a `CHECK` constraint on the `servers` table
(`src/lib/db/migrations/index.ts:88`) and re-narrowed in about 30 non-test files. `os_type` is separate: the detected
variant (ubuntu, debian, unraid, windows), used for display and the Wake-on-LAN install plan.

| Concern | Where | How it branches |
|---|---|---|
| Transport (how a command reaches a host) | `collect/windows.js` (`execScript`, stdin launcher, `SHELL_PROBE`, `commandForShell`, `cleanPowerShellOutput`), `collect/ssh.js` (per-connection DefaultShell cache, launcher retry), `ssh/platform.ts`, `ssh/connection-pool.ts` (`runOnServerId`), `ssh/shell-target.ts` | Linux runs the command verbatim; Windows wraps it in a PowerShell launcher that reads the script from stdin and adapts to the host's DefaultShell. |
| Quoting and parameter passing | `widgets/runtime/command.ts`, `script-run.js` (`quoteSh` / `quotePs`, env vars vs a PowerShell preamble), `spec.ts` (`placeholderPlacementProblem`), `exec/run-command.ts` (`withRemoteTimeout`) | Two quoting dialects. |
| Metrics collection | `collect/linux.js`, `collect/windows.js`, selected in `poller.js` (`TIERS.linux/windows`, `lib = windows : linux`, `buildCommand`) | Each has a probe script plus parsers and a `buildSnapshot` that normalises to one shape. Windows reads raw perf counters and diffs them between polls. |
| OS detection | `ssh/detect.ts` | `/etc/os-release`, `lscpu`, `/proc/meminfo` vs a CIM query. |
| Provisioning | `api/servers/provision/route.ts` (`setupLinux`, `setupWindows`, `setupShellAccount`), `provision/keys/route.ts`, `ssh/provision-scripts.ts`, `ssh/windows-shell-account.js`, `ssh/shell-account.js`, `ssh/windows-keys.ts`, `ssh/key-cleanup.ts` | sudoers drop-in and `visudo` vs local account, OpenSSH Users group and registry changes; retry counts and delays differ. |
| Terminal | `ws-server.js`, `terminal/api-terminal-session.js`, `terminal/mcp-sessions.ts` | PTY and login-banner handling; Windows gets an interactive PowerShell. |
| Power and Wake-on-LAN | `ssh/power.ts`, `servers/power.ts`, `network/host-wol.ts`, `api/servers/[id]/wake/route.ts` | Different commands and install plans. |
| Widget packages | `spec-v2.ts` (hard-coded `['linux','.sh'],['windows','.ps1']`), `spec.ts` (`windowsCommand`), `package-manifest.ts` (`supports_linux/windows`), `execute.ts`, `package-state.js`, `packages.js`, `script-compose.js` (`include.linux/windows`) | Per-platform script files and commands; "not available on Windows hosts" errors. |
| UI and misc | `ServerForm.tsx`, `settings/servers/new/page.tsx` (hard-coded `<select>`), `diagnostics/report.ts` (`windows = total - linux`), `mcp/core.ts` | Platform dropdown and counts. |

Widget packages are already close to pluggable (per-OS scripts, validation, zip and GitHub import, API levels, bundled
seeding, history and rollback). The hard-coding is in core: transport, collection, detection, provisioning, terminal and
power.

## 2. Design

### 2.1 Two layers

1. **Transport family**, built into core: `posix` (today's Linux path) and `powershell` (today's Windows path). A package
   names its family. Custom transports are out of scope for v1.
2. **OS package**, imported and shaped like a widget package. Everything else OS-specific lives here.

Most candidate OSes (macOS, FreeBSD, OpenWrt, TrueNAS, Synology) are POSIX shells over SSH and need only a package.

### 2.2 Package contents (`os.json` plus files)

- Identity and transport: `id`, `name`, `version`, `requires.api`, family, quoting dialect, label and icon for the
  platform dropdown.
- **Detection:** a script printing canonical key=value lines (os_type, version, codename, kernel, cpu, cores, RAM).
- **Collection:** probe scripts per tier with tier periods. Output uses the canonical section shapes core already stores
  (stat, mem, df, netdev, diskstats, gpu, ip, services, system). Cumulative counters are allowed and core diffs them
  generically. A package names a **normalizer** (2.4).
- **Provisioning:** an ordered list of named steps (service account, shell account, safety verify, key prune and
  remove), each with a script and the exit code or marker that means success. Core owns the order, retries and
  messages that are generic.
- **Terminal:** shell command, banner behaviour, PTY options.
- **Power and Wake-on-LAN:** reboot, shutdown, WoL install plans.

### 2.3 Core changes

- A `PlatformAdapter` interface: `exec`, `quote`, `cleanOutput`, `detect`, `provision`, `terminal`, `power`, `wol`.
- A registry mapping `servers.platform` (a string id) to an adapter. The loader reads OS packages and builds adapters.
- Widget specs gain `files: { <platform>: path }` and `supports: [...]`. `linux`, `windows`, `windowsCommand` and
  `supports_linux/windows` stay as aliases. There is **no implicit fallback** from `linux` to another OS (a Linux script
  will not run on macOS); an explicit `posix` key is opt-in.
- Migration: replace the `CHECK` with a lookup against an `os_packages` table (the `servers` table is rebuilt; SQLite on
  rqlite, mind the foreign keys).
- Storage, history, rollback, repositories and cluster API-level gating copy the widget-package tables and flow
  (`widget_packages`, `widget_package_history`, `bundled-seed`, `package-hold`, `cluster-level`).

### 2.4 Normalizers

Packages ship no JavaScript into the web process or the poller. The parsers and `buildSnapshot` in `linux.js` and
`windows.js` (about 300 lines each, including counter diffing) cannot be expressed as scripts without rewriting them in
shell or PowerShell. So core keeps a small registry of **named normalizers**:

- `canonical`: the script already prints canonical JSON; open to any package.
- `linux-proc` and `windows-cim`: the existing parsers, usable **only by bundled first-party packages**.

These two are a documented core exception, listed in the style of `widgets/core-dependencies.ts`.

### 2.5 Security

- Provisioning scripts run as root or admin on hosts. Importing an OS package needs admin permission and a review screen
  that shows every provisioning script with its hash. Updates are never silent; a repository update shows a diff.
- Admin passwords reach package scripts on stdin or through the existing credential env mechanism, never on a command
  line.
- Core, not the package, decides whether the shell account is safe: it parses a fixed verdict format, and the check
  cannot be skipped. (A package is trusted at admin level once imported; this prevents mistakes, not a hostile admin.)
- No package JavaScript runs in the web process or poller.

## 3. Linux and Windows as packages

### 3.1 What can move

| Piece | Movable? |
|---|---|
| Collection probes (scripts embedded in `linux.js` / `windows.js`) | Yes: they become files. |
| Detection (`ssh/detect.ts`) | Yes: a script printing canonical lines. |
| Power, WoL plans, terminal settings | Yes: small and mostly data. |
| Provisioning scripts | Yes, but `provision/route.ts` (645 lines) interleaves platform quirks with orchestration; it needs the step contract (2.2) first. |
| Parsers and `buildSnapshot` | Partly: via the named normalizers (2.4). |
| **Transport** | **No, not in v1.** |

### 3.2 Why the transport stays in core

- Every package script needs the transport to run, so it is the bootstrap layer.
- The Windows transport is a set of hard-won workarounds: cmd.exe refuses command lines over 8191 characters, so the
  script travels on stdin; an encoded-and-compressed command is the shape of a malware stager and Defender killed it;
  Windows PowerShell 5.1 hangs on direct stdin reads, so the script is read through `$input`; the host's DefaultShell can
  change mid-connection (`collect/ssh.js`).
- A mistake here breaks every host at once, and it is security-sensitive, so an imported package must not define it.
- It changes rarely (though the launcher has needed several fixes). A transport fix still needs a Bosun release.

Making the launcher a data template is possible later, but is not promised (phase 8).

### 3.3 Problems the conversion creates

1. **Core would depend on packages.** `core-dependencies.ts` states no core feature may depend on a widget, and a
   guard-rails test enforces it. If Linux or Windows were removable, nothing could be added or polled. So built-in OS
   packages are protected: not removable, with a version floor shipped in the image.
2. **Rolling updates.** A newer node could write an OS package an older node cannot run, blanking monitoring mid-update.
   The poller therefore falls back to the copy in its own image whenever the stored package needs a newer API level or
   fails validation, and keeps the last known good version. Install-time deferral reuses the bundled-seed logic.
3. **Lockout risk.** The provisioning route's own comments record that the wrong order of key changes locked a host out.
   Provisioning moves last, behind a parity gate, and is tested on a real Windows host first.

### 3.4 What it buys

Probes, detection, provisioning and power can be fixed without a Bosun release, and the built-in OSes use exactly the
interface a third-party OS gets, so that interface is proven by real use.

## 4. Phases

Each phase lands on `dev` as its own PR. Delegation is one complete OpenHands brief per phase (about 20 sandboxes per
day), with review and testing on AI-NUC as `test-*` stacks or on the throwaway test Bosun.

0. **Adapter interface with packages in structure.** Introduce `PlatformAdapter` and the registry. Add `os/linux/` and
   `os/windows/` folders in the repo with `os.json` and script files, loaded **from the image** by the same loader a
   third-party package will use. At this stage the adapters call the existing legacy code behind the package interface,
   so behaviour does not change; the ~30 `=== 'windows'` branches collapse into the two adapters. The existing Windows
   transport and output tests (`windows-transport.test.ts`, `windows-output.test.ts`) and `platform.test.ts` are the
   safety net.
1. **Data model.** Migration replacing the `CHECK`, `os_packages` and history tables, platform dropdown fed from the
   registry, `diagnostics` counts per platform, `platform` widened to a string in types, MCP and REST.
2. **Package format and import.** `os.json` validation, zip and repository import, API-level gating (separate OS API
   level, sharing the cluster-level code), permission, review screen with script hashes. Bundled seeding with the
   protections in 3.3 (not removable, version floor, image fallback, last-known-good), so Linux and Windows are installed
   and upgraded like bundled widgets.
3. **Detection and the small concerns** (power, Wake-on-LAN, terminal) move into package files and canonical outputs.
4. **Collection.** Probes move to package files; normalizers `linux-proc`, `windows-cim`, `canonical`; tier periods come
   from the package. Cutover is controlled by a flag, `os.packages.builtin_mode` = `legacy | shadow | package`. In
   `shadow` the poller runs both paths and logs differences between the snapshots; run it on the test Bosun hosts first.
   Golden tests feed captured real host output through old and new pipelines and compare.
5. **Provisioning.** The step contract, then Linux, then Windows, behind the same flag. Live-tested on Linux test hosts
   and a Windows host before cutover, including re-provision and key prune.
6. **Widget spec generalisation.** `files` and `supports` keys with the old keys as aliases, `include` per platform,
   `server.platform` conditions unchanged. Update `docs/create-your-own-widget.md` and `widgets/README.md`, and add an
   OS package guide.
7. **Prove it and document it.** A sample third-party package (FreeBSD) with tests that stub the host commands; a
   real-host run is still an open item. Write the legacy removal checklist and its gate, but do not delete the legacy
   code until the gate is met. Extend the guard-rails test so core fails the build when it contains OS-specific logic
   outside the transport families and the listed normalizers, and add the Dockerfile copy-closure test.
8. **Optional:** a data-driven launcher for custom transports. Not committed to.

### Phase notes

Each phase has its own notes file with the exact changes, tests and verification counts. The summaries here are only
for orientation.

| Phase | What it landed | Notes |
|---|---|---|
| 0 | Adapter interface, registry, `os/linux` and `os/windows` loaded from the image; behaviour unchanged. | this file, section 4 |
| 1 | `servers.platform` is an open id; V40 migration, unknown-platform state, package-fed pickers and diagnostics. | this file, section 4 |
| 2 | `os.json` validation, zip/repository import with review and hashes, OS API level, bundled seeding, history/rollback. | [phase 2](os-packages-phase-2.md) |
| 3 | Detection, power, Wake-on-LAN and terminal settings moved to package files and canonical output. | [phase 3](os-packages-phase-3.md) |
| 4 | Collection probes in package files, `canonical` normalizer, shadow mode and the comparison tolerances. | [phase 4](os-packages-phase-4.md) |
| 5 | Provisioning step contract in `os.json`, generic `provision-run.ts`, `os.provisioning_mode`. | [phase 5](os-packages-phase-5.md) |
| 6 | Widget `files`/`commands`/`supports` per platform id, old keys as aliases, widget API level 25. | [phase 6](os-packages-phase-6.md) |
| 7 | FreeBSD example package, OS-package guide, guard and Dockerfile-closure tests, legacy removal checklist, built-in version bump and content-hash seeding. | this PR (in review) |

## 5. Risks and open points

- Collection is the hot path (fast tier every poll): package files must be materialised and cached by version hash, as
  widget packages already are. Not measured yet.
- Windows behaviour differs between Server and client editions and PowerShell 5.1 vs 7; parity tests need real hosts.
- A third-party OS whose output cannot reach the canonical shapes loses widgets that read those sections; widgets must
  show "not supported on this OS" via `supports`.
- The `servers` table rebuild must keep foreign keys and be safe on a cluster (one leader writes the migration).
- Decisions confirmed: v1 is POSIX-over-SSH plus PowerShell only; packages may ship provisioning scripts (with the
  review gate); Linux and Windows are bundled and protected.

## 6. Open items before this goes to `dev`

- **Shadow verification on real hosts.** A first short run (2026-12-05, minutes on one Linux and one Windows host) found and
  fixed three problems; see "Live verification so far" in `docs/plans/os-packages-legacy-removal.md`. Run `os.collection_mode=shadow` for at least 7 days on at least one Linux and
  one Windows host and confirm there are no unexplained differences. The exact log and status lines to check are in
  `docs/plans/os-packages-legacy-removal.md`.
- **Live provisioning test.** Done on 2026-12-05 for fresh and re-provision with replace keys on Linux and Windows, a wrong
  password and a pre-existing admin-group shell account (results in the legacy-removal doc); the other failure paths below are
  still untried. Run `os.provisioning_mode=package` on a throwaway Linux host and a throwaway Windows host
  using the procedure in `docs/plans/os-packages-phase-5.md`; include re-provision, key prune/remove and a failed shell
  verification. The automated tests use a fake `sshExec`.
- **Legacy removal.** Execute `docs/plans/os-packages-legacy-removal.md` only after its gate is met: shadow clean for
  7 days on both host types, package provisioning live-tested on throwaway hosts, and both flags on `package` in
  production for a week. Until then the legacy collectors/generators and the `legacy` defaults stay.
- **Built-in version bump and seeding.** `os/linux` and `os/windows` are `1.1.0`; the bundled seed now also refreshes an
  equal-version copy whose content hash differs, and never touches an `upload`. Check the upgrade path on a database
  seeded by an earlier build (the old row is replaced, not left to fall back with a warning).
- **FreeBSD was run on a real host on 2026-12-06** (FreeBSD 15.1-RELEASE, QEMU/KVM VM on AI-NUC, imported into a
  throwaway Bosun). Detection, collection, fresh and replace-keys provisioning, restart from the UI and the section
  widgets all work after four script fixes (sample 1.0.4); see `docs/examples/os_freebsd/README.md` for what is still
  untried. The run also found two core bugs, both fixed: the web process lost an imported third-party package after a
  restart (loader state was per bundle), and no built-in widget could be placed on a new OS (widget `supports` now
  accepts `family:posix` / `family:powershell`).
- **Other things noticed while doing phase 7:** the guard now exempts two container-deployment files that mention
  `sudo -n` (`src/lib/servers/deploy-bosun.ts`, `src/lib/update/self-container.ts`) because they talk to the Bosun
  container's Docker daemon, not a managed host; the legacy provisioning route remains the only OS-command exemption
  with a removal step. `docs/create-an-os-package.md` is linked from `docs/create-your-own-widget.md` and
  `widgets/README.md`.
