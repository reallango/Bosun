# OS packages phase 4 — collection probes, normalizers, shadow mode

Status: implemented on `os-packages/phase-4-collection` (PR base `plan/os-packages`). Phases 2, 3, 5 and 6 are being
implemented in parallel, so this file records only what phase 4 changed.

## 1. Probe files

The probe scripts moved out of the legacy modules, byte for byte:

| Package | File | Legacy oracle |
| --- | --- | --- |
| `os/linux` | `collect/probes.sh` | `SCRIPT` in `src/lib/collect/linux.js` |
| `os/windows` | `collect/probes.ps1` | `SCRIPT` in `src/lib/collect/windows.js` |

`windows.js` still prepends `UTF8_OUTPUT` and the `$Probes` assignment when it builds the command; the package path
does the same (`adapter.js` `powershellCollectorScript`). The legacy modules stay the oracle until phase 7:
`src/lib/os/probes.test.ts` asserts each probe file equals the legacy constant exactly, and that the package
`buildInvocation` equals the legacy `buildInvocation` for every tier probe list (including a probe name that must be
dropped).

`os.json` gained two `collector` keys:

```json
"collector": {
  "probes": "collect/probes.sh",
  "normalizer": "linux-proc",
  "tiers": [ ... ]
}
```

`collector.probes` is a package-relative path and is read only through `readOsFile(id, relPath)`, so phase 2's
database-backed packages work without a code change. The probe file is read once per adapter.

## 2. Normalizers

`src/lib/os/normalizers/` is CommonJS with a registry:

```js
const { getNormalizer } = require('./normalizers');
const { splitSections, buildSnapshot } = getNormalizer(name);
```

| Name | Behaviour |
| --- | --- |
| `linux-proc` | Delegates to `src/lib/collect/linux.js` (`splitSections`, `buildSnapshot`) unchanged. |
| `windows-cim` | Delegates to `src/lib/collect/windows.js` unchanged. |
| `canonical` | Reads canonical JSON section bodies and builds the snapshot itself. |

An unknown name throws `UnknownNormalizerError`. Only a bundled first-party package may name `linux-proc` or
`windows-cim`; a package imported from a file or repository must use `canonical` (plan section 2.4).

`validateCollectorSection(manifest, ctx)` in `src/lib/os/manifest-collector.js` enforces:

- `collector.tiers` is a non-empty list; each tier has a unique `name`, a string `probes` list and a finite,
  non-negative `periodMs`.
- `collector.probes` is a safe relative file name (no absolute path, no `..`, the same character set as other package
  files).
- `collector.normalizer` is one of `canonical`, `linux-proc`, `windows-cim`.
- `linux-proc` / `windows-cim` are rejected when `ctx.source` is present and is not `bundled` or `image`. A missing
  `ctx` counts as bundled, so the phase-1 loader keeps working; phase 2 passes `{ source }`.

`loader.js` `validateOsManifest(raw, ctx)` calls it once after the existing tier checks.

## 3. Canonical section schema

The probe script prints one section per marker, exactly like the legacy scripts:

```text
@@BOSUN <name>
<one JSON document>
@@BOSUN end
```

The body is already in the shapes core stores. `@@BOSUN end` is optional. A section larger than 2 MiB is dropped with
a note. Unknown section names are ignored.

### `stat` — cumulative CPU counters

```json
{
  "unit": "ticks",
  "idle": 123456,
  "total": 456789,
  "threads": 8,
  "uptimeSeconds": 3600,
  "cores": [{ "id": "0", "idle": 1234, "total": 4567 }]
}
```

- `idle` and `total` are cumulative and monotonically increasing. `total` is the sum of all CPU time, `idle` the
  idle part. CPU usage is `(Δtotal − Δidle) / Δtotal × 100` between polls.
- `unit` declares the counter scale: `ticks` (1 tick = 1 ms), `ms`, `us`, `ns` or `100ns`. Core only needs the ratio,
  but the scale is declared so a future generic differ can convert absolute counters. `ticks` is the canonical name
  for a millisecond counter.
- `cores` is optional; each core is diffed the same way. `threads` is a count, not a counter.
- `uptimeSeconds` is a gauge.

### `mem` — memory gauges, in MB

```json
{ "totalMB": 16384, "availableMB": 8192, "usedMB": 8192,
  "swapTotalMB": 2048, "swapUsedMB": 1024, "cachedMB": 4000 }
```

`totalMB` and `availableMB` are required; `usedMB` defaults to `totalMB − availableMB`. The legacy memory shape
(`totalMB`, `usedMB`, `availableMB`, `usagePercent`, `swap*`, `cachedMB`) is built from these.

### `netdev` — cumulative interface byte counters

```json
{ "unit": "bytes",
  "interfaces": [
    { "name": "eth0", "rx": 1000, "tx": 2000 },
    { "name": "lo", "rx": 10, "tx": 10, "virtual": true }
  ] }
```

`unit` may be `bytes`, `kb`, `mb` or `gb`; rates are converted to bytes per second (`Δrx × scale / Δseconds`).
Loopback (`lo`, `lo0`) is excluded from the headline rate. A counter that goes down is treated as a reset: that
interface gets rate 0, never a negative value. If the unit changes between polls, the pair is skipped.

### `diskstats` — cumulative disk byte counters

```json
{ "unit": "bytes", "devices": [{ "name": "sda", "read": 1000, "write": 2000 }] }
```

Same rules as `netdev`; loop and virtual devices should be filtered by the probe.

### `df` — filesystem gauges

```json
[{ "filesystem": "/dev/sda2", "fsType": "ext4", "sizeMB": 102400, "usedMB": 51200,
   "availableMB": 51200, "usagePercent": 50, "mountPoint": "/" }]
```

`mountPoint` is required; `usagePercent` defaults to `usedMB / sizeMB × 100`. The root mount and the highest
non-virtual mount become `metrics.disk.root_used_pct` / `metrics.disk.max_used_pct`. The bundled Linux collector
marks Unraid's `fuse.shfs` merged user-share rows `informational: true` with a `role` and leaves them out of those
metrics.

### `ip` — addresses and links

```json
{ "serverIp": "10.0.0.5", "defaultInterface": "eth0",
  "interfaces": [
    { "name": "eth0", "state": "UP", "mtu": 1500, "macAddress": "aa:bb:cc:dd:ee:ff",
      "ipv4": ["192.168.1.10"], "ipv6": [], "physical": true, "wireless": false, "default": true }
  ] }
```

`serverIp` is the address the poller used to reach the host (the legacy `SSHCONN` line). `interfaces` becomes the
`network` section, `network_headline` and the `nics` list (Wake-on-LAN autofill reads `nics`).

### `gpu` — optional GPU gauges

```json
[{ "index": 0, "name": "GPU", "vram_total_mb": 12288, "vram_used_mb": 1024,
   "utilization_percent": 37, "temperature_c": 51, "power_watts": 25.3,
   "power_limit_watts": 170, "fan_percent": 30 }]
```

`index` is required; the metric keys are `gpu<index>.util`, `.vram_mb`, `.vram_pct`, `.temp`, `.power_w`.

### `services` — systemd/Windows services

```json
[{ "name": "ssh", "status": "running", "description": "OpenSSH", "enabled": true }]
```

`name` and `status` are required. `status` is compared as a string (`running`, `stopped`, …).

### `system` — OS identity

```json
{ "name": "Linux", "id": "ubuntu", "version": "22.04", "codename": "jammy",
  "prettyName": "Ubuntu 22.04", "kernel": "5.15", "architecture": "x86_64",
  "hostname": "h", "cpuModel": "CPU", "cpuThreads": 2, "cpuCores": 2 }
```

All keys optional; missing values become empty strings / 0. `cpuThreads`/`cpuCores` fall back to the `stat` values.
The bundled Linux collector also sets `unraid_array` (`started`/`stopped`/`unknown`) on Unraid only.

### `temp` — CPU temperature

```json
{ "celsius": 55, "source": "x86_pkg_temp" }
```

`celsius` may be `null` when the probe could not read a sensor. It feeds `metrics.cpu.temp` and
`sections.cpu_memory.cpu.temperature`.

`buildSnapshot` also produces the derived sections core already stores: `cpu_memory`, `net_rates`, `network`,
`network_headline`, `nics`, `gpus`, `disk_io`, `disks`, `services`, `system`, `metrics`. A malformed section is
dropped with a note in `snapshot.notes`; `buildSnapshot` never throws for bad package output.

## 4. Adapter and poller

`adapter.collector` now exposes:

- `tiers`, `normalizer`, `probes` from the manifest;
- `buildInvocation(probes)` for the package path;
- `splitSections` / `buildSnapshot` from the named normalizer;
- `legacy` (`buildInvocation`, `splitSections`, `buildSnapshot`) for the bundled first-party packages, or `null`.

The poller reads `os.collection_mode` from `app_config` when it reloads servers, at most every 15 s:

| Value | Behaviour |
| --- | --- |
| `legacy` (default) | Today's path, exactly. |
| `package` | Package probe file + named normalizer. A third-party package (no `legacy`) always uses this path. |
| `shadow` | Writes the legacy result as today, then runs the package path on the same poll with its own state. |

An unknown value behaves as `legacy` and is logged once per distinct value.

Shadow mode doubles the SSH commands per poll. A shadow failure never affects the legacy result: `runShadow` catches
every error, records it in `lastShadowError`, and returns the legacy snapshot unchanged.

### Shadow comparison and tolerances

Only `sections` and `metrics` are compared; `state` holds counters and timestamps by design, and `sections.metrics`
duplicates `metrics`. Paths use dots and `[n]` for arrays. A `*` matches one path segment (`gpu*` matches `gpu0`).
`abs` is an absolute difference in the field's unit; `rel` is a fraction of the larger value.

| Path | Rule |
| --- | --- |
| `sections.cpu_memory.uptimeSeconds` | ignore |
| `sections.cpu_memory.cpu.usagePercent` | abs 15 |
| `sections.cpu_memory.cpu.cores[*].usagePercent` | abs 15 |
| `sections.cpu_memory.cpu.temperature` | abs 3 |
| `sections.cpu_memory.cpu.temperatureSource`, `.temperatureStatus` | ignore |
| `sections.cpu_memory.memory.usagePercent` | abs 2 |
| `sections.cpu_memory.memory.{used,available,free,cached}MB` | abs 64 |
| `sections.net_rates.*`, `sections.network[*].{rxBps,txBps,state}` | ignore |
| `sections.disk_io.*`, `sections.disks[*].{readBps,writeBps}` | ignore |
| `sections.services[*].status` | ignore |
| `metrics.cpu.usage` | abs 15 |
| `metrics.cpu.load1` | abs 1 |
| `metrics.cpu.temp` | abs 3 |
| `metrics.mem.used_pct` | abs 2 |
| `metrics.mem.used_mb`, `metrics.swap.used_mb` | abs 64 |
| `metrics.net.{rx,tx}_bps`, `metrics.disk.{read,write}_bps` | rel 0.5, abs 1024 |
| `metrics.disk.{root,max}_used_pct` | abs 1 |
| `metrics.gpu*.util` | abs 15 |
| `metrics.gpu*.vram_mb` | abs 64 |
| `metrics.gpu*.vram_pct` | abs 5 |
| `metrics.gpu*.temp` | abs 3 |
| `metrics.gpu*.power_w` | abs 10 |
| `metrics.sys.uptime_s` | abs 15 |

A volatile path that is missing on one side (a rate on the first poll of one path) is not a difference. A
non-volatile missing field is.

Differences are logged at most 5 lines per host per 10 minutes (`ShadowLogLimiter`). The host status JSON gains
`shadowPolls`, `shadowDiffs`, `lastShadowDiff` (`{ at, count, sample }`) and, on failure, `lastShadowError`, but only
while the mode is `shadow`. The server page shows `shadow: N polls, M differences` from the existing
`GET /api/servers/:id/health` response (its new `poller` field).

## 5. Setting and API

- `GET` / `PUT /api/os-packages/collection-mode`, admin only (`requireAuth` + `requireRole('admin')`, the same check
  as SMTP and Wake-on-LAN settings). PUT validates one of `legacy`, `shadow`, `package`, writes
  `os.collection_mode` and writes a `config.update` audit entry.
- Settings > System shows a small “Metric collection” card. The description says shadow doubles the SSH commands.
- MCP parity: `collection_mode_get` / `collection_mode_update` REST tools cover the two methods.

## 6. Verification

- `npm ci --no-audit --no-fund` succeeded (install scripts blocked by the sandbox, as in earlier phases).
- `npx tsc --noEmit` clean.
- `npm test`: 296 test files passed, 1 skipped; 2917 tests passed, 15 skipped (2932 total).
- `node poller.js`-style smoke test: `node -e "require('./poller.js')"` loads the poller and its exports, and
  `HostAgent` is exercised in `collection-mode.test.ts`. A full `node poller.js` run needs a live rqlite cluster,
  `MASTER_KEY` and reachable SSH hosts, so it was not run here.
