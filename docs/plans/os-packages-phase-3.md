# OS packages — phase 3 notes (detection, power, Wake-on-LAN)

Implements phase 3 of `docs/plans/os-packages.md` on top of phases 0 and 1. The plan file itself is unchanged.

## What moved

| Concern | Before | Now |
|---|---|---|
| Power commands | `powerCommandSh` / `powerCommandPs` in `src/lib/os/adapter.js` | `power: { shutdown, restart, noSudoMarker? }` in `os/<id>/os.json`; the adapter returns the manifest string |
| WoL check commands | `isWolInstalledLinux` / `isWolInstalledWindows` in `src/lib/network/host-wol.ts` | `wol.check` in `os.json`; `isWolInstalled(run, check)` runs it |
| WoL install plans | `wolInstallPlanLinux(osType)` / `wolInstallPlanWindows()` | `wol.installPlans` in `os.json`; `selectWolInstallPlan(wol, osType)` picks one |
| WoL root/sudo handling | `id -u` and `sudo -n` inline in the wake route | `wol.install` in the Linux manifest, used by `getWebAdapter(...).wol.install` |
| Detection | `detectWindows` / `detectLinux` in `src/lib/os/web.ts` | `os/linux/detect.sh` and `os/windows/detect.ps1`; `src/lib/os/detect-output.js` parses the lines |

Terminal settings were already data in `os.json` after phase 0; a grep found no banner or PowerShell-login string left in core.

## Data shapes

`power` is two plain strings. The Linux strings are byte-identical to the old `powerCommandSh` output, including
`BOSUN_NOSUDO` and `BOSUN_SCHEDULED`. `noSudoMarker` is informational; `NO_SUDO_MARKER` stays exported from
`src/lib/ssh/power.ts` and `src/lib/os/registry.js`.

`wol.check` is the command that prints `INSTALLED` or `MISSING`. `wol.installPlans` is an ordered list:

```json
{ "match": { "osTypes": ["unraid", "slackware"] }, "label": "slackpkg", "command": "…", "canInstall": true }
{ "match": { "default": true }, "label": "apt-get", "command": "…", "canInstall": true }
```

`osTypes` entries are lowercased substrings of the detected `os_type`, matching the old `includes()` logic. There is
exactly one `default` entry and it is last. `canInstall: false` requires `command: null` (the Windows manual-install
note). The optional `wol.install` object holds `rootCheck` and `sudoPrefix` for the POSIX install path; without it the
install command runs as the SSH user.

`detect` names a package file and its format:

```json
"detect": { "script": "detect.sh", "format": "key-value" }
```

Both built-ins print canonical `key=value` lines. Windows uses the same format rather than keeping JSON, so one parser
handles both packages; the PowerShell script turns the old CIM query into those lines. The parser is
`parseDetectOutput(text, defaults)` and returns `os_type`, `os_version`, `os_codename`, `kernel_version`, `cpu_model`,
`cpu_cores` and `total_ram_mb`. Missing or malformed output keeps the old defaults (`cpu_model 'Unknown'`, cores `1`,
RAM `0`).

## Detection scripts

`os/linux/detect.sh` reproduces the old TypeScript logic exactly:

- `/etc/unraid-version` wins when it has non-whitespace content; the version comes from the old `version="?…"?` rule.
- Otherwise `/etc/os-release` is parsed line by line (first `=`, quotes removed, trimmed); `ID` maps
  `ubuntu|pop|linuxmint → ubuntu`, `debian|raspbian → debian`, otherwise the lowercased id or `generic`;
  `VERSION_ID` and `VERSION_CODENAME` are read.
- `uname -r`, then `lscpu 2>/dev/null || cat /proc/cpuinfo | head -20`; `Model name:` and `CPU(s):` are read from
  whichever produced the output.
- `/proc/meminfo` `MemTotal` is rounded to MB.

`BOSUN_FS_ROOT` is a test hook only: when set, `/etc` and `/proc` are read under it and `lscpu` is looked up at
`$BOSUN_FS_ROOT/usr/bin/lscpu`. Empty (the default) means the real root; production never sets it.

`os/windows/detect.ps1` is the old `Get-CimInstance` query (`Win32_OperatingSystem` and the first
`Win32_Processor`) printed as the same canonical lines.

## Core cleanup

`src/lib/ssh/detect.ts` now runs the package script through `getWebAdapter(...).detect` and keeps one generic
`servers` UPDATE (`platform=COALESCE(?, platform)` preserves the old behaviour: Windows corrects the platform, Linux
leaves it). `src/lib/network/host-wol.ts` has no package-manager or PowerShell knowledge. The wake route calls
`wol.install`, so `id -u`, `sudo -n` and the inline `command -v wakeonlan` probe are gone.

## Tests

- `src/lib/os/power.test.ts` pins the old `powerCommand` strings and `NO_SUDO_MARKER`.
- `src/lib/os/wol.test.ts` is a table test over every `os_type` the old code distinguished (ubuntu, debian, the
  fedora/rhel family, alpine, arch, unraid, generic, empty, null, Windows) plus the check commands.
- `src/lib/os/detect-scripts.test.ts` runs `os/linux/detect.sh` with `sh` against fixtures (ubuntu, debian, raspbian,
  pop, linuxmint, alpine, fedora, unraid, no lscpu, no os-release, empty) and compares the result with the old
  TypeScript logic ported into the test as the oracle.
- `src/lib/os/detect-output.test.ts` parses the old Windows JSON sample's canonical form and pins the empty/malformed
  defaults.
- `src/lib/os/manifest-detect-power.test.ts` rejects bad `power`, `wol` and `detect` shapes and accepts both built-ins.

Results on this branch: `npm ci --no-audit --no-fund`, `npx tsc --noEmit` clean, `npm test` 2964 passed / 15 skipped
(295 test files passed, 1 skipped).
