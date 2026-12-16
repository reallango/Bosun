# Creating an OS package

Written against OS API level **4** (`OS_API_LEVEL` in `src/lib/os/api-level.js`). A Bosun OS package is a folder with
an `os.json` and the scripts it runs. Adding a supported operating system is importing that folder, not changing
Bosun's code. Linux, Windows and FreeBSD are ordinary packages in `os/linux/`, `os/windows/` and `os/freebsd/`; the FreeBSD one
(written as a third-party package first) uses exactly the interface a package you write gets.

> **Honest status.** The FreeBSD package was run on a real FreeBSD 15.1 host (a throwaway VM); see `os/freebsd/README.md`
> for what was and was not verified. Its manifest, scripts and provisioning steps are also exercised by automated tests
> with **stubbed commands** and a fake `sshExec`. The Linux and Windows packages are the ones that have run in production; their
> provisioning scripts have been rendered and compared with the legacy generators, but package-mode provisioning has
> not yet been live-tested on a throwaway host (see `docs/plans/os-packages-phase-5.md`). Run the manual procedure in
> the example's README on a throwaway VM before relying on a new package.

Contents: 1 Quick start, 2 Layout and limits, 3 `os.json` reference, 4 Script contracts, 5 Transport families,
6 Security and review, 7 Import, export, remove and rollback, 8 API level and clusters, 9 Shadow and provisioning
flags, 10 Testing a package, 11 Honest status, 12 Checklist and pitfalls.

---

## 1. Quick start

A complete working example is in `os/freebsd/` (bundled in the image; to try it as an upload, change its `id` and `name` first). It is a real folder an administrator can zip and import:

```bash
cd os
zip -r freebsd.zip freebsd
```

1. Open **Settings → OS packages → Import**, choose the zip, read the review (every file and its SHA-256, every script,
   the warnings) and confirm.
2. Add a host with **Platform: FreeBSD**. The platform list comes from the installed packages.
3. Provision it, or add it with an existing key. Collection, power, Wake-on-LAN and the terminal now come from the
   package.

The example is deliberately small and POSIX-only: `family: posix`, normalizer `canonical`, `pw(8)` for accounts and
`/usr/local/etc/sudoers.d` for sudo. Copy it, change the commands for your OS, and test the scripts before importing.

## 2. Layout and limits

```
myos/                       folder name == manifest id
  os.json                   required
  detect.sh                 detection script (any name; `detect.script` names it)
  collect/probes.sh         collection script (any name; `collector.probes` names it)
  provision/*.sh            provisioning scripts (must be under provision/)
```

- The id must match `^[a-z][a-z0-9_]{1,39}$` (2–40 characters) and must equal the folder name in an image or
  repository. Folders starting with `_` are ignored (templates).
- File names: `A-Za-z0-9` first character, then `A-Za-z0-9._-`, with `/` between segments; no `.` or `..` segment, no
  absolute path, at most 120 characters. Files are UTF-8 text; binary files are refused.
- Limits: **100 files**, **2 MB per file**, **8 MB total** besides `os.json`; a zip upload is at most **8 MB** and
  120 entries. The zip may put `os.json` at the root or inside one top-level folder.
- A provisioning script must be under `provision/`; the validator enforces that.
- There is no JavaScript in a package. The only executable code is the scripts Bosun sends to the host.

## 3. `os.json` reference

The manifest is validated by `validateOsManifest` in `src/lib/os/loader.js` plus the section validators
`manifest-collector.js`, `manifest-detect-power.js` and `manifest-provisioning.js`. The first problem is returned as a
string; an import shows it before anything is written.

### 3.1 Identity and transport

```json
{
  "schema": 1,
  "id": "freebsd",
  "name": "FreeBSD",
  "version": "1.0.0",
  "requires": { "api": 1 },
  "family": "posix",
  "label": "FreeBSD",
  "icon": "terminal",
  "adminUser": "root",
  "adminHint": "root, or a user with sudo or doas",
  "adminKeyNote": "",
  "provisionNote": "FreeBSD hosts are provisioned over SSH with pw(8).",
  "transportNote": "FreeBSD hosts use SSH."
}
```

| Field | Rule |
| --- | --- |
| `schema` | Must be `1`. |
| `id` | `^[a-z][a-z0-9_]{1,39}$`; equal to the folder name. |
| `name` | Non-empty display name. |
| `version` | `x.y.z`. Raise it when you change the package. |
| `requires.api` | Positive integer. See section 8. |
| `family` | `posix` or `powershell`. This chooses the transport and the quoting dialect; it cannot be changed by a script. |
| `label` | Platform-picker label (non-empty). |
| `icon` | Icon name (non-empty); the UI falls back to a generic icon. |
| `adminUser` | Default admin account name (non-empty), e.g. `root` or `Administrator`. |
| `adminHint` | Non-empty help text for the admin account. |
| `adminKeyNote` | A string; may be empty. Shown near the admin key field. |
| `provisionNote` | Non-empty text shown on the provisioning form. |
| `transportNote` | Non-empty text shown on the server form. |

The three notes are the only place a package can explain itself in the UI. They are plain text, not templates.

### 3.2 Terminal and shell verification

```json
"terminal": {
  "mode": "login-shell",
  "banner": "\r\n\u001b[32mConnected to server via SSH\u001b[0m\r\n\r\n",
  "clearLoginBanner": true
},
"shellVerifyTimeoutMs": 15000
```

- `terminal.mode` is `login-shell` or `exec`.
- `login-shell` opens the host's interactive shell. `exec` requires `terminal.command`, a command core runs in a PTY.
- `terminal.banner` is a string sent before the shell. `clearLoginBanner` (required boolean) clears the host's own
  login banner when the transport supports it.
- `shellVerifyTimeoutMs` is a positive number. It bounds the "log in as the shell account and prove it is not an
  admin" check. The package's `provisioning.shellVerify` also has `timeoutMs`, `attempts` and `delayMs`; the top-level
  value is the overall UI budget.

### 3.3 Detection

```json
"detect": { "script": "detect.sh", "format": "key-value" }
```

`detect.script` is a package file name. `format`, when present, must be `key-value`. The script prints canonical
`key=value` lines; `parseDetectOutput` reads them. See section 4.1.

### 3.4 Collector

```json
"collector": {
  "probes": "collect/probes.sh",
  "normalizer": "canonical",
  "tiers": [
    { "name": "fast", "probes": ["stat", "mem", "temp", "netdev", "diskstats"], "periodMs": 0 },
    { "name": "medium", "probes": ["df", "ip"], "periodMs": 60000 },
    { "name": "slow", "probes": ["services", "system"], "periodMs": 300000 }
  ]
}
```

- `probes` is a safe package-relative file name, read through `readOsFile` (so a database copy works).
- `normalizer` is `canonical` for every imported package. `linux-proc` and `windows-cim` are bundled-only (section 6).
- `tiers` is a non-empty list. Each tier has a unique `name`, a non-empty list of probe names and a finite,
  non-negative `periodMs`. A `periodMs` of `0` means every poll; the other tiers run on their period.
- Probe names are free-form strings. The poller asks for the union of the tiers that are due and passes those names to
  the script. The script decides what to print; unknown sections are ignored.
- The probe script is read once per adapter and cached by content hash.

### 3.5 Power

```json
"power": {
  "shutdown": "…",
  "restart": "…",
  "noSudoMarker": "BOSUN_NOSUDO"
}
```

`shutdown` and `restart` are non-empty shell/PowerShell command strings, run through the family's transport.
`noSudoMarker` is an optional string: if the command prints it, the API reports "no passwordless sudo" instead of a
generic failure. Linux and FreeBSD use `BOSUN_NOSUDO`; Windows does not need it. The command should detach the actual
shutdown (Linux uses `nohup … &` and prints `BOSUN_SCHEDULED`) so the SSH connection is not killed before the response.

### 3.6 Wake-on-LAN

```json
"wol": {
  "check": "command -v wakeonlan >/dev/null 2>&1 && echo INSTALLED || echo MISSING",
  "installPlans": [
    { "match": { "osTypes": ["freebsd"] }, "label": "pkg", "command": "pkg install -y wakeonlan", "canInstall": true },
    { "match": { "default": true }, "label": "manual", "command": null, "canInstall": false, "note": "Install wakeonlan with pkg install -y wakeonlan, then retry." }
  ],
  "install": { "rootCheck": "id -u", "sudoPrefix": "sudo -n " }
}
```

- `check` is a non-empty command that prints `INSTALLED` or `MISSING`.
- `installPlans` is a non-empty ordered list. Each entry has either `match.osTypes` (a non-empty list of lowercased
  substrings of the detected `os_type`) or `match.default: true`, never both. Exactly one plan is the default and it
  must be last.
- `canInstall: true` needs a non-empty `command`; `canInstall: false` needs `command: null` (the manual-install note).
- `wol.install`, when present, holds `rootCheck` and an optional `sudoPrefix` for the POSIX install path. Without it the
  install command runs as the SSH user.

### 3.7 Provisioning

**Becoming root (`provisioning.elevation`, OS API level 3).** When the admin is not `root`, every action with
`"as": "root"` is wrapped so it runs as root. Without an `elevation` list that is `sudo -S -p ''` with the admin
password on stdin, exactly as before. A package can list up to five methods, tried in order against the admin account:

```json
"elevation": { "methods": [
  { "id": "sudo", "check": "sudo -S -p '' true", "command": "sudo -S -p '' {{run}}", "stdin": "password" },
  { "id": "doas", "check": "doas -n true",   "command": "doas -n {{run}}",         "stdin": "none" }
] }
```

`check` is a one-line `sh` test run once as the admin, and the first method whose check succeeds is used for the whole run. A method with `"stdin": "password"` has the admin password fed to its check on stdin (never on the command line), so the check proves the method works for this admin, not merely that the tool is installed.
`command` is one line containing `{{run}}` exactly once (Bosun puts the script there); `stdin` is `password` (the admin
password followed by a newline) or `none`. If no check succeeds the run stops with `NO_ELEVATION` before any
change. A method with `stdin: none` (doas, which reads its password from a terminal) only works when the admin's rule needs no password, so the error for such a package tells the admin to use a passwordless rule (for doas, `permit nopass <admin>`). Root admins never elevate. The package must say `"requires": { "api": 3 }`. Use `"as": "root"` rather than
writing `sudo` inside a script; the admin password is then never rendered into script text.

`provisioning` is the phase-5 contract. Core owns the order of the seven steps, the key rows, the database, the audit
entry and the rollback. The package owns the scripts, the sub-step order inside `serviceAccount`, the timeouts, the
retries and the messages.

```json
"provisioning": {
  "api": 1,
  "connectTest":     { "file": "provision/connect-test.sh", "timeoutMs": 120000 },
  "keysConnectTest": { "file": "provision/keys-connect-test.sh", "timeoutMs": 120000 },
  "serviceKeyTest":  { "file": "provision/service-key-test.sh", "timeoutMs": 30000 },
  "serviceAccount":  { "removeAccountHint": "…", "actions": [ … ] },
  "shellAccount":    { … },
  "shellVerify":     { … },
  "keyPrune":        { … },
  "keyRemove":       { … }
}
```

The seven step keys are `connectTest`, `serviceKeyTest`, `serviceAccount`, `shellAccount`, `shellVerify`, `keyPrune`
and `keyRemove`; core runs them in that order. `keysConnectTest` is an optional extra connection test used before key
operations. `api` must be `1`.

A **command spec** (`connectTest`, `serviceKeyTest`, an action, `shellAccount`, `shellVerify`, `keyPrune`,
`keyRemove`) has exactly one of:

- `file`: a script under `provision/`;
- `command`: an inline command string.

Both forms are templates (section 4.5). `timeoutMs` is positive and at most 600000. `as` is `none` (the SSH user) or
`root` (the admin password goes to `sudo -S` on stdin, never on the command line). `shellAccount` additionally has
`catchDropped` (a boolean: a connection drop after the success marker still counts as success).

`serviceAccount.actions` is an ordered list. Each action has an `id` (unique within the list), a command spec, an
optional `when`, an optional `capture`, an optional `derive`, optional `outcomes` and optional `onSuccess`. The core
example uses `admin-group`, `account-check`, `create`, `unlock`, `docker-group`, `sudoers` and `install-key`.

`provisioning.mode` (optional, only the value `"package"`, OS API level 5) says the legacy generators cannot
provision this platform at all, so the package path is always used, whatever `os.provisioning_mode` says. Unraid is
the example (`os/unraid/os.json`): it runs from RAM, so its accounts have to be recorded on the flash and rebuilt at
every boot by a script the package installs in `/boot/config/go`, which the legacy generators cannot express. The
account model itself does not change: the service account and the non-admin shell account are the same as on Linux.

- `when` conditions: `from` (a previous action id), `exitCode`, `exitCodeNot`, `stdoutIncludes`,
  `stdoutNotIncludes`, `stdoutMatches`, `stderrIncludes`, `connectionLost`, `removedAtLeast`, `lookalikeAtLeast`,
  `leftoverAtLeast`, `adminIsRoot`, `replaceKeys`.
- `capture` is `{ name, regex }`. The name must be one of the known placeholder names and the regex must compile; the
  first capture becomes available to later templates (for example `adminGroup`, then a derived `groupFlag`).
- `derive` maps a known placeholder name to a template, so a captured value can be turned into a command fragment.
- `outcomes` is an ordered list of `{ when?, level, text?, code?, set? }`. The first matching outcome wins. `level` is
  `step` (a normal step line), `warning` (a warning line, the run continues), `fatal` (stop with `code`) or `silent`
  (no line). `set.keysRemoved` records that the prune/remove step ran. `text` is a text template; the admin password is
  refused in a message.
- `onSuccess` outcomes run after a successful command (used by `keyPrune` to warn about lookalike keys).

`shellAccount` has `success` (`exitCode` and/or `stdoutIncludes`), `failureText`, `successText`, optional
`diagnostics` (regex/includes → step/warning), and `restriction.outcomes` (the sshd restriction result).

`shellVerify` has `attempts`, `delayMs`, `parser` (`posix` or `powershell`), `loginFailureText` and `problemsText`.
Core parses the fixed verdict format; a package cannot skip the check or change what counts as an admin group.

`keyPrune` and `keyRemove` have `outcomes`, optional `onSuccess` and `exceptionText`. Their scripts print
`BOSUN_REMOVED=<n>`; the outcomes match `removedAtLeast` and the text can use `removedCount` and `removedWord`.

### 3.8 Extending another package

An OS package may inherit from one installed package of the same family instead of copying it:

```json
{
  "id": "unraid", "name": "Unraid", "version": "1.0.0", "requires": { "api": 4 },
  "extends": "linux", "family": "posix", "label": "Unraid", "icon": "terminal"
}
```

`extends` is one level only: the parent must not itself extend another package (a chain or a cycle is refused), and it
must be installed or bundled. Every section the child does not define comes from the parent (`collector`, `terminal`,
`provisioning`, `power`, `wol`, `detect`, `shellVerifyTimeoutMs`, and the admin hints); `name`, `label`, `icon` and
`version` stay the child's. `provisioning` merges **step by step**: a child that names `serviceAccount` keeps the
parent's `connectTest`, `serviceKeyTest`, `shellAccount`, `shellVerify`, `keyPrune` and `keyRemove`, so it overrides
one step without copying the rest. Any other section the child defines replaces the parent's. A file path inside the package (a probe file, the detect script, a provisioning script)
is read from the child's folder first, then from the parent's, so a child can override one file without copying the
rest. A child inherits its parent's family, so `adapter.linux` is true for a POSIX child.

Widget packages need no change: a spec that names `files.linux`, `commands.linux` or `include.linux` runs on an
Unraid host through the chain `unraid -> linux`. A child's own `files.unraid` wins when the package ships one; a
widget that lists only `freebsd` is still refused on Unraid. `requires.api` must be at least **4**, the level that
introduced `extends`, so an older Bosun refuses the package instead of misreading it.

The bundled Unraid package is the example: `os/unraid/os.json` is identity only and inherits everything from
`os/linux`.

## 4. Script contracts

### 4.1 Detection (`detect.script`)

Print one `key=value` line per key, in any order:

```text
os_type=freebsd
os_version=14.1-RELEASE
os_codename=
kernel_version=14.1-RELEASE-p5
cpu_model=Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz
cpu_cores=4
total_ram_mb=16384
```

`parseDetectOutput` returns `os_type`, `os_version`, `os_codename`, `kernel_version`, `cpu_model`, `cpu_cores` and
`total_ram_mb`. Missing or malformed values keep the old defaults (`cpu_model 'Unknown'`, `cpu_cores 1`,
`total_ram_mb 0`). `os_type` is the lowercased variant used by the Wake-on-LAN plan match; it does not have to equal
the package id. The script runs over the family's transport (POSIX shell or PowerShell).

### 4.2 Collection (`collector.probes`)

The script receives the due probe names as arguments and prints one section per marker:

```text
@@BOSUN stat
{"unit":"ticks","idle":8000,"total":9650,"threads":4}
@@BOSUN mem
{"totalMB":16384,"availableMB":6641,"usedMB":9743,"cachedMB":781,"swapTotalMB":2048}
@@BOSUN end
```

Each body is one JSON document. `@@BOSUN end` is optional. A section larger than 2 MiB is dropped with a note.
Unknown section names are ignored. The canonical shapes are:

| Section | Body | Units and notes |
| --- | --- | --- |
| `stat` | `{ "unit", "idle", "total", "threads"?, "uptimeSeconds"?, "cores"? }` | `unit` is `ticks`, `ms`, `us`, `ns` or `100ns`. `idle` and `total` are cumulative counters; usage is `(Δtotal − Δidle) / Δtotal × 100`. `ticks` means 1 ms. |
| `mem` | `{ "totalMB", "availableMB", "usedMB"?, "swapTotalMB"?, "swapUsedMB"?, "cachedMB"? }` | MB. `totalMB` and `availableMB` are required; `usedMB` defaults to `totalMB − availableMB`. |
| `netdev` | `{ "unit", "interfaces": [{ "name", "rx", "tx", "virtual"? }] }` | `unit` is `bytes`, `kb`, `mb` or `gb`; counters are cumulative. Loopback (`lo`, `lo0`) is excluded from the headline rate. A counter reset gives rate 0. |
| `diskstats` | `{ "unit", "devices": [{ "name", "read", "write" }] }` | Same counter rules as `netdev`. If your OS reports only rates, emit an empty device list; FreeBSD `iostat -x -I -d` gives cumulative counters (the sample uses it). |
| `df` | `[{ "filesystem", "fsType"?, "sizeMB", "usedMB", "availableMB", "usagePercent"?, "mountPoint" }]` | `mountPoint` is required. `fsType` is stored lower case (`ext4`, `zfs`, `ntfs`) and as an empty string when you leave it out or send a value with spaces or `-`; it applies to `children` too. The root mount and the highest non-virtual mount become the disk metrics. A row may carry `"children": [<same row>]` (one level, up to 500): the Disk Usage widget shows them under the row behind an expander. FreeBSD uses it for ZFS, one row per pool with its datasets as children; a row that holds a child mounted at `/` counts as the root disk. The bundled Linux collector marks Unraid's merged user-share view (`fsType: "fuse.shfs"`) `informational: true` with a `role`, and leaves it out of the disk metrics. |
| `ip` | `{ "serverIp"?, "defaultInterface"?, "interfaces": [{ "name", "state", "mtu", "macAddress", "ipv4", "ipv6", "physical", "wireless", "default" }] }` | Feeds `network`, `network_headline` and the Wake-on-LAN `nics` list. `serverIp` is the address the poller used (from `SSH_CONNECTION` on POSIX). |
| `gpu` | `[{ "index", "name", "vram_total_mb", "vram_used_mb", "utilization_percent", "temperature_c", "power_watts", "power_limit_watts", "fan_percent" }]` | Optional; `index` is required. |
| `services` | `[{ "name", "status", "description"?, "enabled"? }]` | `status` is a string (`running`, `stopped`, …). |
| `system` | `{ "name", "id", "version", "codename", "prettyName", "kernel", "architecture", "hostname", "cpuModel", "cpuThreads", "cpuCores" }` | All keys optional; missing values become empty strings or 0. The bundled Linux collector adds `unraid_array` (`started`/`stopped`/`unknown`) on Unraid only. |
| `temp` | `{ "celsius": 55, "source"?: "…" }` | `celsius` may be `null` when no sensor is readable. |
| `load` | `{ "load1", "load5", "load15" }` | The 1, 5 and 15 minute load average, non-negative numbers (OS API level 2: a package that sends `load` must say `"requires": { "api": 2 }`). Feeds the CPU/Memory widget's load line and the `cpu.load1` metric. A poll without a `load` section (it can sit in another tier) keeps the last value; until the first one the widget shows 0 / 0 / 0. |

The normalizer builds the derived sections core stores (`cpu_memory`, `net_rates`, `network`, `network_headline`,
`nics`, `gpus`, `disk_io`, `disks`, `services`, `system`, `metrics`). A malformed section is dropped with a note in
`snapshot.notes`; collection never throws for bad package output. The full diffing and tolerance table is in
`docs/plans/os-packages-phase-4.md`.

### 4.3 Power (`power.shutdown`, `power.restart`)

A power command must return quickly and schedule the real shutdown after a short delay, or the SSH connection dies
before the API can answer. The Linux package uses a `sudo -n`/`doas` check, `nohup sh -c 'sleep 2; shutdown …' &` and
prints `BOSUN_SCHEDULED`; if neither sudo nor doas works it prints `BOSUN_NOSUDO` and exits non-zero. Mirror that
pattern on your OS. The command is a plain string; there is no placeholder rendering.

### 4.4 Wake-on-LAN (`wol.check`, `wol.installPlans`, `wol.install`)

`check` prints `INSTALLED` or `MISSING`. `installPlans` select a command by `os_type`; the default plan is last. A
manual plan has `canInstall: false` and `command: null`, with a `note` telling the admin what to run. `wol.install`
tells the wake route how to become root for the install (`rootCheck`, `sudoPrefix`). The route runs the plan command
only when `canInstall` is true.

### 4.5 Provisioning scripts

A provisioning script is a template. Placeholders are `{{name}}` or `{{name:filter}}`; blocks are
`{{#name}}…{{/name}}` and `{{^name}}…{{/name}}`.

Placeholder values come only from the accounts, keys and runtime results core already validates. A value inserted
**raw** must be a validated identifier (the renderer checks `account`, `serviceAccount`, `shellAccount`,
`privilegedAccount`, `previousAccount`, `oldFileAccount`, `adminGroup`, `groupFlag`, `accountSuffix`, `keyName`,
`label`, `hostname`, `adminUser`, the counts, `exitCode`, `port`, `adminIsRoot`, `replaceKeys`). Everything else needs
an explicit filter:

| Filter | Effect |
| --- | --- |
| `shq` | POSIX single-quoted word. |
| `psq` | PowerShell single-quoted word. |
| `shqBody` | A value placed inside an existing pair of single quotes; escapes `'` for POSIX. |
| `safe` | Replace everything outside `A-Za-z0-9_-` with `_`. |
| `trim` | Trim whitespace. |
| `keyBody` | The base64 body of an SSH public key. |
| `sh` | A list of key bodies joined with spaces, single-quoted. |
| `ps` | A list of key bodies joined with commas, PowerShell-quoted. |
| a number | `String(value).slice(0, n)`. |

`publicKey`, `publicKeyBody`, `bodies`, `adminPassword`, `stdout`, `stderr`, `error`, `failure`, `capture1..3` and
`problems` are refused raw in a script. The admin password is also refused in any message. The full known-name list is
in `manifest-provisioning.js`; unknown names or filters are validation errors.

Scripts must print the marker the contract expects:

- `connectTest`: any output; a zero exit code is the success.
- `serviceKeyTest`: zero exit code.
- `serviceAccount` actions: the outcome contract (`EXISTS`/`MISSING`, exit codes, `stderrIncludes`, …).
- `shellAccount`: print `BOSUN_SHELL_OK` on success. Optionally print `BOSUN_SSHD_RESTRICTED` (restriction applied) or
  `BOSUN_SSHD_NOINCLUDE`/`BOSUN_SSHD_UNCHANGED` (restriction not applied; the run continues with a warning).
- `shellVerify`: print the fixed verdict lines `WHOAMI`, `UID`, `GROUPS`, `SUDO_OK`/`SUDO_NO`,
  `DOCKER_SOCKET_OK`/`DOCKER_SOCKET_NO` for `parser: posix`, or `WHOAMI`, `ADMIN`, `GROUPS`, `HIGH`,
  `WRITE_WINDIR`, `READ_ADMIN_KEYS` for `parser: powershell`. Core parses this; a package cannot skip it.
- `keyPrune` / `keyRemove`: print `BOSUN_REMOVED=<n>`; `keyPrune` may print `BOSUN_CAND <keytype> <label>` lines for
  the leftover warning.

## 5. Transport families and what a package cannot change

A package names one of two **transport families**, built into core:

- **`posix`**: SSH with a POSIX shell. Commands run verbatim; scripts travel on stdin (`sh -s …`); quoting is
  `quoteSh`. The terminal is a login shell or an `exec` command in a PTY.
- **`powershell`**: SSH with Windows PowerShell. Scripts travel on stdin through the launcher; quoting is `quotePs`;
  the terminal uses the adapter's command or the host's default shell.

The family is a bootstrap layer. A package cannot change how a command reaches the host, how output is cleaned, how a
PTY is opened, how SSH keys are generated or how `sudo -S` works. Those stay in core forever (`src/lib/collect/ssh.js`,
`src/lib/ssh/*`, `src/lib/widgets/runtime/script-run.js`) because every package depends on them and because the Windows
launcher is a set of hard-won workarounds (command-line length, Defender, PowerShell 5.1 stdin, a changing
DefaultShell). A transport fix needs a Bosun release.

A package also cannot add a normalizer, ship JavaScript, change the permission model, or bypass the shell-account
verdict. It can only provide the files and data described here.

## 6. Security and review

- **Admin permission.** Import, remove and rollback require the core permission `os_packages.manage` (admin, high
  risk, global). Listing is readable by any signed-in user; import through MCP is not offered.
- **Review screen.** `POST /api/os-packages/import?review=1` returns the manifest summary, every file with its size and
  SHA-256, the script files and warnings, plus a signed review token. The confirm request must send the same bytes and
  token; a changed zip is refused with `REVIEW_MISMATCH`. The installed package is exactly what was reviewed.
- **Hashes.** The loader computes a SHA-256 over the normalized manifest and every file; `os_packages.content_hash`
  stores the same hash. The bundled seed uses it to refresh an equal-version copy whose content changed.
- **Why only `canonical` for imports.** `linux-proc` and `windows-cim` are the first-party parsers in
  `src/lib/collect/linux.js` / `windows.js`. They are bundled-only: an imported package may not name them, because that
  would run a first-party parser against another OS's output and because the import path must not gain a way to
  execute package JavaScript. An import that names one is refused; the review also warns when a normalizer is not
  `canonical`.
- **Provisioning is root/admin.** The scripts run as root or Administrator. The review shows every script and its hash.
  The admin password goes to `sudo -S` on stdin, never on a command line. Core owns the order of key changes and the
  shell-account safety check, so a package mistake cannot skip the "is this account an admin?" verdict. A package is
  trusted at admin level once imported; the review prevents mistakes, not a hostile admin.
- **No package JavaScript.** The only code is the scripts core sends to the host. Normalizers and transports are core
  code.

## 7. Import, export, remove and rollback

- **Import** (zip): `POST /api/os-packages/import` with `Content-Type: application/zip`. Review first, then confirm
  with the token. A built-in id (`linux`, `windows`) can only be replaced by an upload with a strictly higher version
  than the image's (`VERSION_FLOOR`); an admin upload is never touched by the bundled seed.
- **Repositories**: the same manifest and file rules apply. A package fetched from a repository is read at most two
  folder levels deep; zip import has no depth limit, so keep it at two anyway.
- **Export** writes `os.json` and the files back out. The manifest is the source of truth; files that are not named by
  the manifest are still part of the package.
- **Remove**: `DELETE /api/os-packages/{id}`. A protected built-in cannot be removed (`PROTECTED`). A third-party
  package that servers still use is refused with `IN_USE` and the server names unless `?force=1`; a forced removal
  leaves those hosts showing `Unknown platform "<id>": install its OS package` until the package is imported again.
  The poller records `is_online = 0` and `last_error` and retries on the next server reload, so a re-import heals the
  host without a restart.
- **Rollback**: `os_package_history` keeps the replaced versions. The settings screen and the API expose the history;
  rolling back writes the old manifest and files as a new install. A built-in still cannot go below the image's
  version.
- **Audit**: import and remove write `os_package.import` / `os_package.remove` with the id and version. Rollback uses
  the same path as an install.

## 8. API level and clusters

`requires.api` is the OS package API level, separate from the widget API level. This Bosun is level **5**
(`OS_API_LEVEL` in `src/lib/os/api-level.js`). Level 1 is the original format; level 2 adds the canonical `load`
section; level 3 adds `provisioning.elevation`; level 4 adds `extends`; level 5 adds `provisioning.mode` and the
step-by-step merge of `provisioning` between a child and its parent. A package that needs a higher level is refused at import with a clear
"update Bosun first" message. The image's built-ins are validated against the same level.

On a cluster, the seed and install compare the package's `requires.api` with the **lowest voter's** reported OS API
level (`/api/health` → `os_api_level`, reduced by `src/lib/os/cluster-level.ts`; unknown counts as 0). A version that
needs a level above the minimum is **deferred**: it is not written, and the image copy stays in force. The deferred
upgrade is retried when a rollout finishes and by the leader's five-minute timer, so a rolling update catches up once
every node runs the new build. A node that cannot run a stored package falls back to its own image copy and reports a
`fallbackReason`; the poller keeps the last known good set if a refresh fails.

## 9. Shadow and provisioning flags

Two settings control the migration from the legacy code paths. Both default to `legacy`; neither changes a Linux or
Windows host's commands until an admin switches it.

- **`os.collection_mode`** (`legacy` | `shadow` | `package`), `GET`/`PUT /api/os-packages/collection-mode`, admin only,
  Settings → System → Metric collection. `legacy` uses the old collector exactly; `package` uses the package probe
  file and normalizer; `shadow` writes the legacy result and runs the package path on the same poll with its own state,
  logging differences with the tolerance table in phase 4. A third-party package with no legacy path always uses the
  package path. Shadow doubles the SSH commands per poll.
- **`os.provisioning_mode`** (`legacy` | `package`), `GET`/`PUT /api/os-packages/provisioning-mode`, admin only,
  Settings → Provisioning. `legacy` runs the old route; `package` runs `src/lib/os/provision-run.ts` from the
  package's `provisioning` section. The flag is read per request, so switching does not need a restart.

Switch safely: run `shadow` on a test host for at least a week and compare the logged differences; run package-mode
provisioning on a throwaway Linux and Windows host using the phase-5 procedure; then switch the flags on production
and keep the legacy code as the fallback until the removal gate in `docs/plans/os-packages-legacy-removal.md` is met.
Do not flip a default as part of a package import.

## 10. Testing a package

### 10.1 Stub the host commands

The FreeBSD tests run `detect.sh` and `collect/probes.sh` with the real `sh` but a temporary `PATH` containing small
stub executables (`uname`, `sysctl`, `df`, `netstat`, `ifconfig`, `service`, `freebsd-version`) that print realistic
FreeBSD output from fixture files. The script runs unchanged; only the host is faked. Copy that pattern:

1. Make a temp `bin/` and `fixtures/` folder.
2. Write each stub as a `#!/bin/sh` script that `cat`s its fixture (and exits with the status you want).
3. Run `sh detect.sh` and `sh collect/probes.sh …` with `PATH="<temp>/bin:$PATH"` and any fixture path in an
   environment variable.
4. Feed the output through `parseDetectOutput` and the `canonical` normalizer's `splitSections` / `buildSnapshot`.
   Run two polls with changed fixtures to check rates, CPU usage and disk usage.
5. Assert `snapshot.notes` is empty and the sections have the shapes core stores.

The exact test is `src/lib/os/freebsd-scripts.test.ts`; its stubs are the best starting point for your OS.

### 10.2 Test the manifest and import

- `validateOsManifest(raw, { source: 'upload', readFile })` must pass before you zip. `readFile` should return each
  script the manifest names, so a missing script is caught.
- The import route test (`src/lib/os/freebsd-import.test.ts`) posts the zip to `POST /api/os-packages/import?review=1`,
  checks the review's hashes and scripts, confirms with the token, then loads the installed row with
  `setInstalledSource` and exercises `getAdapter('freebsd')` (exec, quoting, power, WoL plan, terminal, collector
  invocation). Use it as a template.
- A widget package with `files.freebsd` runs through the POSIX runner with environment parameters; a widget with only
  `files.linux` gets `PLATFORM_UNSUPPORTED` on a FreeBSD server. See `src/lib/os/freebsd-widget.test.ts`.

### 10.3 Test provisioning

- Render every script with `renderScript` and a table of valid values; assert no `{{`/`}}` remains and that hostile
  values are rejected or quoted (`src/lib/os/freebsd-provision.test.ts`).
- Drive `runServiceAccountStep`, `runShellAccountStep`, `runKeyPruneStep` and `runKeyRemoveStep` from
  `src/lib/os/provision-run.ts` with a fake `sshExec`/`sshExecWithKey`. Assert the step sequence and messages for a
  success, a failed shell verification and a prune/remove. Use fake timers for the retry loop.
- This proves the contract, not `pw(8)` or `sshd`. The manual procedure in the example's README is the real test.

## 11. Honest status

What the automated tests cover:

- The FreeBSD manifest validates as an upload and imports through the real route with a fake store.
- `detect.sh` and `collect/probes.sh` run with stubbed commands; the detection and the canonical snapshot (including
  two-poll rates) are asserted.
- The FreeBSD adapter is built from the installed row and its exec, quoting, power, WoL plan, terminal and collector
  invocation are exercised.
- Every FreeBSD provisioning script renders with the real renderer; hostile values are rejected or quoted; the
  orchestrator runs the service-account, shell-account, failed-verification, prune and remove paths against a fake
  `sshExec`.
- A widget package's `files.freebsd` runs through the POSIX runner; a Linux-only file is refused on FreeBSD.
- A FreeBSD server shows the "Unknown platform … install its OS package" state after a forced removal and heals when
  the package is imported again.

What is **not** verified:

- Any FreeBSD command on a real host: `pw`, `visudo`, `service sshd reload`, `sshd -t`, `authorized_keys`, `df`,
  `netstat`, `ifconfig`, `sysctl` output, the `kern.cp_time` scale, `iostat` and real `sudo`/`doas` behaviour.
- Real SSH execution of the provisioning scripts, real key login, real sshd restarts and real file ownership/ACLs.
- Package-mode provisioning on a live Linux or Windows host (the phase-5 manual procedure).
- Shadow mode on a real Linux and Windows host over time (the legacy removal gate).
- The FreeBSD `kern.cp_time` unit: the example declares `ticks` (1 ms) and the tests use that; a real host must confirm
  it.

## 12. Checklist and pitfalls

Before importing:

- [ ] Folder name equals `id`; `version` is `x.y.z`; `requires.api` is 1 unless you use a newer key.
- [ ] `family` is right (`posix` for a POSIX shell, `powershell` for Windows).
- [ ] `detect.script`, `collector.probes` and every `provision/*.sh` file exists and is referenced.
- [ ] `collector.normalizer` is `canonical` (imports may not use the first-party normalizers).
- [ ] Every collector tier has a unique name and a period; probe names are the ones your script handles.
- [ ] `power.shutdown`/`restart` detach the shutdown and print the no-sudo marker when root is unavailable.
- [ ] `wol.installPlans` has exactly one default, last; manual plans have `command: null`.
- [ ] `provisioning` has all seven steps; every script prints the marker the contract expects.
- [ ] Placeholders are known names; hostile values use a quoting filter; the admin password never appears in a message.
- [ ] Scripts are UTF-8, under the file/size limits, and pass `validateOsManifest` with `source: 'upload'`.
- [ ] You ran the scripts with stubbed commands and the manual procedure on a throwaway host.

Pitfalls:

- **Linux scripts do not run on another OS.** There is no implicit fallback: a widget with only `files.linux` is
  refused on a FreeBSD server. Add a `files.freebsd` (or `files.posix`) entry and a POSIX script.
- **A counter that goes down is a reset.** Do not print a rate where the schema expects a cumulative counter; emit an
  empty list or convert it to a counter.
- **`@@BOSUN end` is optional, but each body must be one JSON document.** A shell variable or a stray line inside the
  body breaks the section; the normalizer drops it with a note.
- **The shell account must not be an admin.** Core parses `GROUPS` and `SUDO_OK`; a shell account in `wheel`, `sudo`,
  `admin`, `docker` or Administrators is reported and the key row is not stored.
- **The sshd restriction is best-effort.** A host without an `Include` (POSIX) or a rejecting `sshd -t` gets a warning,
  not a failure; the account still has no admin rights.
- **A built-in cannot be removed or downgraded.** An upload for `linux`/`windows` must be strictly newer than the
  image; a forced removal of a third-party package leaves its servers in the unknown-platform state.
- **Do not flip a flag as part of an import.** `os.collection_mode` and `os.provisioning_mode` stay `legacy` until the
  shadow/provisioning gate is met.
