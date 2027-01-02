# Creating a widget

Written against widget API level **35**
(`WIDGET_API_LEVEL` in `src/lib/widgets/api-level.ts`). Everything below was checked against the code, not against the
old docs. Items marked "not verified live" were checked in the validator and unit tests only, not on a running Bosun.

A Bosun widget is a **package**: a folder with a `manifest.json` and the scripts it runs. There is no SDK and no
build step. The manifest declares the widget's settings, permissions, host scripts, data source, actions, screens
and look. Bosun renders it with its generic runtime. Bosun's own code contains nothing about any particular widget
(a test enforces this, see "Rules Bosun keeps"). The bundled widgets in `widgets/` (Docker, Ollama, VM, ...) are
ordinary packages built the same way.
To add support for a new operating system rather than a widget, see [Creating an OS package](create-an-os-package.md).

Contents: 1 Quick start, 2 Package layout, 3 Tutorial, 4 Manifest reference, 5 Scripts, 6 Spec reference,
7 Permissions, 8 Sizing, 9 API levels, 10 Packaging, install and repositories, 11 Versioning and compatibility,
12 MCP and REST exposure, 13 Testing, 14 Checklist, 15 Pitfalls.

---

## 1. Quick start

A complete working example is in `docs/examples/load_probe/`.
It shows the host's load per core on Linux and Windows, flags it above a threshold you set, and has a "Check now"
action. Its manifest passes `validateManifest`, `validateFiles` and `validateScriptFiles` from the real code, the
Linux script was run through Bosun's own `buildScriptInvocation`, and the zip round-trips through Bosun's zip reader.
The Windows script was not run.

To try it: Settings → Widgets → zip the `load_probe` folder and import it, review and confirm, then add "Load Probe" to a
dashboard.

## 2. Package layout

```
load_probe/                 folder name == package id
  manifest.json             required
  scripts/probe.sh          Linux script (POSIX sh)
  scripts/probe.ps1         Windows script (PowerShell)
  scripts/lib/common.sh     optional fragment, prepended with "include" (level 19)
```

- Package id: `^[a-z][a-z0-9_]{1,39}$` (2-40 characters), and it must equal the folder name in a repository.
  Folders starting with `_` are ignored (templates). A widget type is `^[a-z][a-z0-9_]{0,63}$`.
- Extra files must be UTF-8 text with names `A-Za-z0-9._-` and `/` (no leading dot or dash segment, no `..`), at most
  120 characters. Limits: **100 files**, **2 MB per file**, **8 MB total**; a zip upload is at most **8 MB** and 120 entries.
  A package fetched from GitHub is read at most two folder levels deep. Zip import has no depth limit, so keep it at two
  anyway.
- The `manifest.json` spec text (all widgets' `spec` together per widget) is capped at 192 KB per widget.
- Binary files are refused. A script must be shipped as a package file; there is no way to call a file on the host
  that Bosun did not send.

## 3. Tutorial: build "Load Probe"

### Step 1: the manifest skeleton

```json
{
  "schema": 1,
  "id": "load_probe",
  "name": "Load Probe",
  "version": "1.0.0",
  "description": "...",
  "author": "You",
  "requires": { "api": 11 },
  "permissions": [ ... ],
  "widgets": [ ... ]
}
```

`schema` is always `1`. `version` is `major.minor.patch` (digits only; a higher version shows as an upgrade).
`requires.api` is the widget API level your package needs. Work out the number from section 9 and put it in; Bosun does
not infer it for you (see pitfall 1). Load Probe uses a `stat` block (level 4) with `decimals` (level 8) and an `info` block (level 11),
so it needs 11.

### Step 2: permissions

```json
{ "id": "load_probe.view",  "label": "See Load Probe widgets", "description": "...", "group": "Load Probe",
  "defaultLevel": "viewer",   "risk": "low", "scope": "server" },
{ "id": "load_probe.check", "label": "Run a Load Probe check now", "description": "...", "group": "Load Probe",
  "defaultLevel": "operator", "risk": "low", "scope": "server" }
```

Ids must start with `<package id>.`. Each needs `label` (100), `description` (400), `group` (60), `defaultLevel`
(`viewer` | `operator` | `admin` | `explicit`), `risk` (`low` | `medium` | `high`) and `scope` (`server` | `global`). The data
permission is the one that decides who sees the widget at all: make it `viewer` if Read only users should keep it.

### Step 3: the widget entry and its settings

```json
{
  "type": "load_probe", "display_name": "Load Probe", "description": "...", "icon": "gauge", "category": "system",
  "default_size": { "w": 6, "h": 3 }, "min_size": { "w": 4, "h": 2 }, "max_size": { "w": 12, "h": 6 }, "phone_height": 3,
  "refresh_interval": 30, "supports_linux": true, "supports_windows": true,
  "config_schema": [
    { "key": "warn", "label": "Warn above (load per core)", "type": "number", "default": 1.5, "description": "..." }
  ],
  "spec": { ... }
}
```

`config_schema` entries become the widget's settings dialog. See the reference in section 4.

### Step 4: the script

`scripts/probe.sh` prints one JSON object. The warning level arrives as `$BOSUN_PARAM_warn`; it is data in the
environment and is never part of the script text.

```sh
#!/bin/sh
host=$(hostname)
cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)
read -r l1 l5 _ < /proc/loadavg
awk -v host="$host" -v cores="$cores" -v l1="$l1" -v l5="$l5" -v warn="$BOSUN_PARAM_warn" 'BEGIN {
  per = l1 / cores
  printf "{\"host\":\"%s\",\"cores\":%d,\"load1\":%s,\"load5\":%s,\"perCore\":%.3f,\"overloaded\":%s}\n", host, cores, l1, l5, per, (per > warn ? "true" : "false")
}'
```

`scripts/probe.ps1` does the same with PowerShell and `ConvertTo-Json -Compress`. Windows has no load average, so the
example scales CPU load percentage.

### Step 5: declare the script and its parameters

```json
"scripts": {
  "probe": {
    "as": "shell", "timeoutSec": 15,
    "linux": "scripts/probe.sh", "windows": "scripts/probe.ps1",
    "params": { "warn": { "type": "number", "min": 0.1, "max": 100, "integer": false, "default": 1.5 } }
  }
}
```

Every parameter needs a type and bounds (a string needs an anchored `pattern` or a `values` list, a number needs `min`
and `max`; see the table in section 5). Bosun validates the value before the script starts.

### Step 6: where the data comes from

```json
"data": {
  "source": "command", "as": "shell", "command": "", "script": "probe",
  "args": { "warn": "config.warn" },
  "parse": "json", "cacheSec": 30, "timeoutSec": 15,
  "permission": "load_probe.view"
}
```

`args` must map **every** script parameter that has no default to a `config.<key>` path (the validator enforces
"needs the parameter ... map it to an instance setting"). `permission` is required and must be one of your own.

### Step 7: an action

```json
"actions": [{
  "id": "check_now", "label": "Check now", "icon": "refresh-cw", "permission": "load_probe.check",
  "kind": "script",
  "params": { "warn": { "type": "number", "min": 0.1, "max": 100, "integer": false, "default": 1.5 } },
  "variants": [ { "script": "probe" } ],
  "stores": "data", "result": "toast", "after": "refresh"
}]
```

A `script` action runs the first variant whose `when` holds. `stores: "data"` replaces the widget's stored data with
the script's JSON output (a "check now" action). `after: "refresh"` asks the poller to collect again.

### Step 8: the view

A version 2 `layout` view is a list of blocks. In a layout the widget's data is under `data.`, the widget's saved
settings under `config.`, and the server row at `server.`.

```json
"view": { "type": "layout", "blocks": [
  { "type": "stat", "items": [
      { "label": "Load (1 min)", "value": "{data.load1}", "decimals": 2, "sub": "{data.host}" } ] },
  { "type": "info", "hideBelow": "sm", "items": [
      { "label": "Per core", "value": "{data.perCore}" },
      { "label": "5 min",    "value": "{data.load5}" },
      { "label": "Cores",    "value": "{data.cores}" } ] },
  { "type": "notice", "level": "warning", "text": "...", "when": { "field": "data.overloaded", "equals": true } },
  { "type": "buttons", "hideBelow": "sm", "actions": ["check_now"] }
] }
```

The `info` block (one line of `label value` pairs, level 11) and the button block have `hideBelow: "sm"`, so a tile at the
minimum size shows just the 1-minute load, and the other numbers and the button appear once the tile is wide enough.
Prefer this to raising `min_size`.

### Step 9: validate, zip, import

1. Run the validation test in section 13 (`validate-example.test.ts`) against your folder. It fails with the same error
   text an admin would see.
2. Zip `manifest.json` and `scripts/` (manifest at the top level, or inside exactly one folder).
3. Settings → Widgets → import. Bosun lists every script, the account it runs as and the permissions it adds, and asks
   to confirm. Use "dry run" first from the API if you want only the review (`POST /api/widget-packages/import?dry_run=1`).
4. Grant the new permissions to the groups that should have them, then add the widget to a dashboard.

---

## 4. Manifest reference

### Top level

| Key | Required | Rule |
| --- | --- | --- |
| `schema` | yes | Must be `1`. |
| `id` | yes | `^[a-z][a-z0-9_]{1,39}$`; equals the folder name; cannot be a system package id. |
| `name` | yes | Text, at most 80 characters. |
| `version` | yes | `^\d{1,6}\.\d{1,6}\.\d{1,6}$`. A higher version is an upgrade. |
| `description` | no | At most 500 characters. |
| `author` | no | At most 120 characters. A different author on re-import counts as a different source (stored secrets are cleared). |
| `requires` | no | `{ "api": N }`, `N` a whole number 1 to 1,000,000. Absent means level 1. |
| `permissions` | no | Up to 30. See below. |
| `secrets` | no | Up to 5 `{ id, label, description?, legacy? }`. Id `^[a-z][a-z0-9_]{0,29}$`. Label at most 80, description at most 300. |
| `credentials` | no | Credential kinds (per server or repository values). See `widgets/README.md`, "Package credentials". Level 12. |
| `network` | no | Up to 8 lowercase host names (`api.github.com`). Required for any host used by `lookups`. |
| `widgets` | yes | 1 to 10 widget entries. |

### Permission entry

| Key | Rule |
| --- | --- |
| `id` | `^<package id>\.[a-z][a-z0-9_.]{0,40}$`; unique; must not already exist in Bosun's catalog. |
| `label`, `description`, `group` | Required text (100, 400, 60 characters). |
| `defaultLevel` | `viewer` (everybody, including Read only), `operator`, `admin`, `explicit` (no access level holds it, not even Full access: only a permission group grant or an approved access request does). |
| `risk` | `low`, `medium`, `high`. Shown in the install review and MCP annotations (high marks an action destructive). |
| `scope` | `server` or `global`. |
| `implies` | Optional list of **your own** permission ids. May not imply a built-in permission or one with a higher default level. |

### Widget entry

| Key | Rule |
| --- | --- |
| `type` | `^[a-z][a-z0-9_]{0,63}$`; unique in the package; not the type of a system widget (only the SSH Terminal is one now). |
| `display_name` | Required, at most 80 characters. |
| `description` | At most 300 characters. |
| `icon` | A lucide-style name (letters, digits, dashes). Unknown names fall back to a puzzle piece in the Add Widget picker. |
| `category` | One of `system`, `docker`, `gpu`, `ai`, `network`, `utility`, `advanced`, `custom`. |
| `default_size`, `min_size`, `max_size` | `{ "w": n, "h": n }`, n from 0.5 to 48 in half steps. Left out: 8x6, 4x4, no maximum. `max_size` may not be smaller than the others. |
| `min_sizes` | 1 to 4 alternative minimum shapes (level 17). Cannot be set together with `min_size`. |
| `phone_height` | Whole rows 1 to 48 when stacked on a phone. |
| `refresh_interval` | Seconds, 5 to 3600. |
| `supports` | Level 26: the platform ids the widget runs on, for example `["linux", "windows"]` or `["ubuntu"]`, or a family selector, `"family:posix"` / `"family:powershell"`, which covers every installed OS package of that transport family (including ones added later). Use a selector only for a widget that just reads the canonical collector sections (`data.source: "snapshot"`): it then works on any OS whose package supplies those sections. A widget that runs scripts or commands lists the ids it ships files for, because there is no fallback from one platform's script to another (the one exception is an OS package that extends another, such as `unraid` extending `linux`: the chain is followed, so `files.linux` also runs on Unraid unless the widget ships `files.unraid`). At least one entry. The two old columns `supports_linux` / `supports_windows` remain aliases; when `supports` is absent it is derived from them (both default to true). |
| `supports_linux`, `supports_windows` | Booleans, the old aliases of `supports` for the two built-in platform ids; at least one must be true when `supports` is not given. |
| `config_schema` | Up to 20 settings (below). |
| `spec` | The declarative definition (section 6). Without it the widget has nothing to show. |

`config_schema` entry: `key` `^[a-zA-Z][a-zA-Z0-9_]{0,40}$`, `type` one of `string`, `number`, `boolean`, `select`,
`multiselect`, plus optional `label` (80), `description` (200), `placeholder` (100), `default`, `options` (up to 30
strings), `optionsFrom: "metrics"` and `requires_permission` (a permission your package declares: nobody without it
can save a value for this setting, in the dialog or through the API). Use `requires_permission` for any setting that
changes what runs on a host.

## 5. Scripts

### Declaration (`spec.scripts.<id>`)

| Key | Rule |
| --- | --- |
| id | `^[a-z][a-z0-9_]{0,39}$`; at most 48 scripts per widget. |
| `as` | `shell` (the non-admin account: no sudo, no Docker) or `service` (privileged account). Required. |

> **Windows `shell` scripts run as a standard user.** WMI/CIM (`Get-CimInstance`) and performance counters (`Get-Counter`) are refused to that account, and
> an unreadable value then arrives as `$null`/`0` rather than as an error. Read what a standard user can (`$env:NUMBER_OF_PROCESSORS`, files, `Get-Process` for its own
> processes), or use `as: service` for anything that needs admin rights, and exit non-zero with a message on stderr when a value cannot be read.

> **A Windows script sets its own result.** PowerShell does not pass on the exit code of a failing program, so a
> `.ps1` that ends on a failed cmdlet or program can still look like success to Bosun. End the script with `exit 0` or
> `exit 1` (`exit N` for another code), or set `$ErrorActionPreference = 'Stop'` and catch the error, print it and
> `exit 1`. Bosun does not append an exit-code check to a script: that would turn a harmless ending (a cleanup
> `Remove-Item ... -ErrorAction SilentlyContinue`, a `finally` block) into a failure.

| `timeoutSec` | 1 to 3600, default 60. |
| `files` | Level 26: `{ "<platformId>": "scripts/x.sh" }`, one package file per platform id. A platform with no entry is not available there; the widget is refused with "This widget is not available on <name> hosts". A platform whose OS package extends another also tries the parent's entry (`unraid` then `linux`), so a widget does not need to duplicate Linux files for Unraid. A file must end `.sh` for a posix-family OS package and `.ps1` for a powershell-family one. |
| `linux` / `windows` | The old aliases of `files.linux` / `files.windows`; either form may be used, but not both for the same platform. A widget with only a Linux file is not offered on Windows hosts. |
| `include` | Level 19: `{ "<platformId>": [files] }`, up to 8 fragment files per platform, prepended to the script. `linux` / `windows` are the same keys as before. They do not nest. |
| `params` | Up to 12 parameters. |
| `secrets` | Up to 4 ids from the manifest's `secrets`. **POSIX only**: a script with a powershell-family file cannot use secrets. |

### Parameter types

Parameter names: `^[a-z][a-zA-Z0-9_]{0,29}$`. The names `confirm`, `server_id` and `widget_id` are reserved by the MCP layer.

| Type | Required keys | Optional |
| --- | --- | --- |
| `string` | an anchored `pattern` (starts `^`, ends `$`, at most 200 characters) or a `values` list (1-100) | `maxLength` (1-4096, default 200), `default`, `description`, `from`, `hash`, `allowControl` (level 30; with an explicit `pattern` only) |

Level 33: a string parameter's `pattern` may also be a map from a platform id (`linux`, `windows`, ...), a family
(`posix`, `powershell`) or `default` to an anchored regex, for example
`{"posix": "^/[\\s\\S]*$", "powershell": "^[A-Za-z]:\\\\[\\s\\S]*$", "default": "^[\\s\\S]*$"}`. The runtime looks up
the exact platform id, then the family, then `default`; a map with no matching key refuses the parameter with a clear
message. Spec validation compiles every regex in the map (the same anchored, 200-character rule). Where no host is known
yet (a schedule, a stored setting validated before a server is chosen) only `default` can apply, and a map without one
is refused.
| `number` | `min`, `max` | `integer` (default **true**; set `false` for decimals), `default`, `description`, `from` |
| `boolean` | | `default`, `description`, `from` |
| `text` | | `maxLength` (1-65536, default 8000), `maxLines` (1-2000, default 200), anchored `linePattern`, `default`, `description`, `from`, `hash` |

Control characters are refused by default (a `text` parameter may contain newlines and tabs). A `string` parameter
that is a path may set `allowControl: true` (level 30) together with an explicit `pattern`; newlines and tabs are then
accepted, but NUL never is, because the value reaches the script as an environment variable. `hash: "sha512-crypt"`
(level 23) turns the value into a `$6$` hash in core before the script runs.

### How a script receives input

- Parameters: environment variable `BOSUN_PARAM_<name>` for each, and all of them as one JSON object in `BOSUN_PARAMS`.
  Exception, **Linux `text` parameters**: they are exported at the top of the script text on stdin (they can hold secrets
  and are large), so `BOSUN_PARAM_<name>` is set for the script but the value is **not** in `BOSUN_PARAMS`.
- Secrets (`secrets` on the script): `BOSUN_SECRET_<id>`, Linux only, delivered on stdin, never on a command line.
  Output is scrubbed of their values.
- Credentials (`credentials` on a variant or dataset): `BOSUN_CRED_<KIND>_<FIELD>`, `..._ID`, `..._NAME`, Linux only.
  Copy them into your own variables and `unset` the `BOSUN_CRED_*` ones before running anything else.
- Stdin is closed while the script runs (so a command inside it cannot swallow the script).
- Stream actions (`download` / `upload`, level 30) need stdin for the file. On POSIX the script is delivered as the
  launcher's argument (`sh -c '<launcher>' bosun '<script>'`) instead of on stdin; on Windows (level 33) the script
  travels on stdin before the body and the bootstrap runs it with `$in` / `$out` in scope (see "Windows stream
  scripts" below). A stream action cannot have a `text` parameter. Uploads use a raw request body
  (`application/octet-stream`); `multipart/form-data` is refused with 415 because parsing it would buffer the
  file. A download action may set `stream.disposition: "inline"` and `stream.csp` for a sandboxed image/PDF preview;
  ordinary downloads keep `Content-Disposition: attachment`.
- On Windows an ordinary script is run by `powershell.exe`; the parameters are set by a short preamble made only of
  quoted values.

#### Windows stream scripts (level 33)

A Windows stream script is not run like an ordinary Windows script: stdin carries the file, so the script text cannot
travel there in the same way. Bosun runs a small constant bootstrap with `-EncodedCommand`, sends
`<decimal UTF-8 byte length>\n<script bytes>` on stdin, and the script then reads the upload body from the same stream.
The bootstrap puts two handle-backed streams in scope:

- `$in` and `$out` are `FileStream`s over the Win32 standard handles. **Never** use `[Console]::OpenStandardInput()`
  or `[Console]::OpenStandardOutput()`: on Windows PowerShell 5.1 those stall after about 0.5 MB when stdin is an SSH
  pipe. Read and write through `$in` / `$out` only, with 1 MB buffers.
- `$env:BOSUN_STREAM_SIZE` is the decimal byte count the client declared in `Content-Length`. A Windows upload without
  a `Content-Length` is refused with HTTP 411 before the script runs. A client abort looks exactly like a normal end
  of input to the host, so an upload must compare the bytes it received with `$env:BOSUN_STREAM_SIZE` and refuse to
  promote a short file.
- For a download, call `Set-BosunBodyStarted` (it sets `$script:BosunBodyStarted`) immediately before writing the first body byte. If the script
  throws before that, the bootstrap writes one `{"error":"..."}` line to `$out` and exits 1, so the route can answer
  with a JSON error before any file headers. After the body has started, write nothing to `$out` that is not body.
- Output is UTF-8 without a BOM. Set `$ProgressPreference = 'SilentlyContinue'` (the bootstrap does) and never emit
  CLIXML. Errors use the same protocol as POSIX: `{"error":"..."}` before the body, and for an upload one JSON line
  as the last stdout line.
- Cancel: the preamble writes `$PID` to `%TEMP%\bosun-job-<jobId>.pid`; an abort or idle timeout runs the same
  `taskkill /T /F` cancel as POSIX, and the bootstrap removes the file in a `finally` block.

An example with both transports is in `docs/examples/stream_probe/` (`probe_down`, `probe_up`).

### Output protocol

What a script prints is parsed by one generic protocol:

| Line | Meaning |
| --- | --- |
| `[step] text` | A step started (up to 200 are kept). |
| `PROGRESS 3/10` or `PROGRESS 40%` | Progress. |
| `DONE text` | Finished well. |
| `ERROR: text` | Failed. The last `DONE` or `ERROR:` wins. |
| anything else | Plain output (up to 2000 lines). |

A data script prints a document in the format named by `data.parse` (`json`, `jsonlines`, `lines`, `text`). A
state probe prints `dotted.key=value` lines for the keys declared in `state.fields` (types `string`, `number`,
`boolean`; undeclared keys are ignored). A long script is run as a **job** by setting `"job": true` on the action,
not on the script: its steps and log appear in the notification area and it can be cancelled.

## 6. Spec reference

`spec.version` is `1` or `2`. Version 2 is needed for `scripts`, `state`, `lookups`, `datasets`, `screens`, `menu`,
`stacks`, `setup`, `schedules`, `reachability`, `layout` views and script/screen/power/display actions. Use 2 for any
new package. Exact rules are in `src/lib/widgets/runtime/spec.ts`, `spec-v2.ts`, `spec-screens.ts`.

| Key | What it does | Limits and notes |
| --- | --- | --- |
| `data` | Where rows come from. `source: "snapshot"` (a poller section: `cpu_memory`, `disks`, `disk_io`, `gpus`, `system`, `net_rates`, `network`, `network_headline`, `services`, `metrics`; `also`, `server`) or `"command"` (a script via `script` + `args`, or an inline `command`). | `permission` required. Script data: `cacheSec` 5-86400, `timeoutSec` 1-900, `initialDelaySec` 0-3600, `cacheSecFrom: "config.<key>"`. `parse`: json, jsonlines, lines, text. `when` (level 20) skips collection per widget instance. `resources` limits rows to granted stacks/containers. Datasets may set `maxOutputKb` (level 30; 1-8192) for a large result. |
| `view` | `list`, `table`, `fields`, `chart`, `text` or `layout` (v2). | Layout blocks: `section`, `kv`, `stat`, `gauges`, `meters`, `info`, `text`, `notice`, `buttons`, `form`, `select`, `jobProgress`, `view`, `tabs`, `editor`, `code`, `credentials`, `gates`, `terminal`, `files` (level 30), `camera` (level 36), `columns` and `upload` (level 36). A list `row` may carry `icon` and `link` (level 30; see section 9). |
| `actions` | Up to 64 (40 before level 6). Kinds: `command` (inline), `script` (variants), `terminal`, `screen`, `power`, `display`, `download` and `upload` (level 30). | Needs one of your permissions, except `power` (fixed to `power.restart` / `power.shutdown`). Icons for actions are limited to: play, square, rotate-cw, scroll-text, trash-2, download, upload, power, refresh-cw, terminal-square, pause, info, pencil, plus, copy, settings, external-link, layers. `confirm` (`title`, `text`, `destructive`, `requireText`), `result` toast/text/none, `after` refresh/none, `invalidates`, `followUp` (level 24), `disruptive` (level 35), `target`, `when`. |
| `scripts` | Host scripts (section 5). | 48 max. |
| `state` | A probe script run on a timer; its typed `key=value` output is the widget's `state.` context. | Script must have no parameters; `periodSec` 30-86400, `initialDelaySec` 0-3600, `cacheSec` 0-3600, up to 40 fields. |
| `lookups` | Plain HTTPS GETs of listed hosts, JSON path (and optional one-capture-group `match`). | Up to 8; `https` only, host name only (no IP, port or credentials); `ttlSec` 300-86400; each host must be in the manifest's `network`. |
| `datasets` | Read-only scripts a screen loads when opened, and the MCP tools and REST route load for any caller. | Up to 20; need `script`, `cacheSec` 0-3600, `permission`; optional `target`, `resources`, `credentials`, `args` (level 29: fill a script parameter from the widget's stored settings). |
| `screens` | `dialog` or `page` (`size` md/lg/xl) with `load` (up to 8 datasets) and `blocks`. A page opens at `/widgets/<widget instance id>/<screen id>`. | Up to 16. |
| `menu` | Entries of the widget's three-dot menu that open a screen. | Up to 6; icons plus, settings, layout-grid, list, package, download, terminal, refresh-cw, info. |
| `looks` | Named ways to draw the main numbers; adds a "Look" setting, read as `config.look`. | 1-6 looks; each may carry its own `min_size` / `min_sizes` / `default_size`. |
| `metrics` | Statistics tracked as history; computed ones must start with the package id. | See `widgets/README.md`, "More of the spec". |
| `schedules` | Runs offered under Settings → Schedules. | Level 5. |
| `stacks`, `setup` | Compose stack import and "install software on this server" entries. | Level 2-3. |
| `reachability` | Run a resource only while a URL answers. | Level 15; see `spec-reachability.ts` header (the old docs point at a README section that does not exist). |
| `density` | Widget-level density of stat tiles and gauges. | Level 8. |
| `guard` | A read-only script that says whether the host is busy, asked before a restart and before every `disruptive` action. | Level 35; `{ "script": "<scriptId>", "args": { "<param>": "config.<path>" }, "when": ..., "timeoutSec": 1-20 }`. The script takes no caller input and prints `{ "busy": true, "reason": "...", "label": "..." }`. See "Busy guard". |
| `camera` | The camera of the widget: one long-running script that writes frames, the permission it needs, when Bosun records and what it keeps. | Level 36; `{ "script": "<scriptId>", "args": { "<param>": "config.<path>" }, "permission": "<your own permission>", "when": ..., "record": { "when": ..., "everySec": ..., "keepEverySec": ..., "keepDays": ..., "maxMb": ... }, "status": "<datasetId>" }`. The script takes `BOSUN_PARAM_interval_ms` and `BOSUN_PARAM_count` and prints `BOSUN-FRAME <length> <image type>` before each frame. See "Camera". |

Dataset `args` (level 29): a dataset whose script needs values a scan stored in the widget's settings declares them,
for example `"args": { "backends": "config.vm.usable_csv", "access": "config.vm.access" }`. A caller that leaves
that parameter out gets the value from the stored settings of the first widget instance of that type on the server
(oldest first), so an MCP tool or the REST dataset route returns the same rows as the screen without repeating the
scan arguments. An explicit argument always wins, a missing setting falls back to the script's default, and a stored
value that fails the parameter's own validation is ignored. Use it when a dataset cannot return useful rows without a
scan result and clients other than the screens must get the same data. Only `config.<dotted path>` is read, never
anything outside the widget's own stored settings.

### Busy guard (level 35)

A host can be doing something a restart or an update would destroy. A package that knows how to ask declares a
read-only guard script on the widget:

```json
"guard": { "script": "busy", "args": { "target": "config.target" }, "when": { "field": "config.target", "exists": true }, "timeoutSec": 5 }
```

and marks the actions that must not run while the host is busy:

```json
{ "id": "install", "kind": "script", "job": true, "disruptive": true, ... }
```

The guard script is asked with no caller input: every parameter comes from `args` (a `config.<path>` setting of the
widget instance) or from the parameter's own default, and a parameter with neither is a validation error. It must print
one JSON object on stdout and exit 0:

```json
{ "busy": true, "reason": "The check is 62% done and has about 40 minutes left.", "label": "Parity check" }
```

`busy` may be `true`, `false` or `null`; `reason` is one plain sentence for a person and `label` a short noun. A guard
is active on a server when an enabled widget instance of that type is on one of that server's dashboards and its `when`
holds (the condition reads `config.` and `server.`, like an action's). Several guards are asked in parallel and any of
them saying busy, or not answering clearly, blocks. With no guard on a server nothing is asked and nothing extra is
sent to the host.

A definite "busy" outranks a "cannot tell" answer: the refusal is `409 HOST_BUSY` and names every guard that blocked,
each with its own reason, so an unreadable check never hides a reason a person can act on. The same widget placed on
two dashboards of one server is one question to the host, unless the two placements have different settings. An
enabled widget whose stored check cannot be loaded (its spec is unreadable, or this Bosun version refuses it) counts as
"cannot tell" and blocks, rather than disappearing; a disabled widget type, or one with no guard, costs nothing.

Anything other than a clear `busy: true` / `busy: false` is UNKNOWN and also blocks: `null`, unreadable output, a
non-zero exit, a timeout (default `scripts.<id>.timeoutSec`, capped at `timeoutSec` on the guard, 1-20 s) and a lost
connection. The refusals are `409 HOST_BUSY` (with the reason) and `409 HOST_BUSY_UNKNOWN` (naming the widget that
could not tell and why), and nothing runs on the host. A signed-in person with Full access and the action's own
permission may override one refusal by sending `override_busy: true` with `override_text` equal to the server's name;
an API key, an MCP call, a schedule and an approved access request cannot, and an API key that sends the field gets
`403 OVERRIDE_NOT_ALLOWED`. Every refusal and every override is audited.

The check runs immediately before the command or job starts, so it protects what is already running: work that begins
after the check is not covered. Raw commands are not covered either: a terminal, `server_command` through MCP, or a
shell session started by a person runs without a guard.

### Camera (level 36)

A package may offer a camera that lives on the host or on its network (a webcam, an IP camera, a printer's bed). Bosun
shows it live to a signed-in person, records it during an activity the package defines, keeps some pictures for a few
days, and lets an AI agent fetch the newest one over MCP.

```json
"camera": {
  "script": "camera_frames",
  "args": { "url": "config.base_url", "name": "config.camera_name" },
  "permission": "mywidget.camera",
  "when": { "field": "config.camera", "equals": true },
  "record": {
    "when": { "field": "data.flags.busy", "equals": 1 },
    "everySec": "config.camera_every_sec", "keepEverySec": "config.camera_keep_every_sec",
    "keepDays": "config.camera_keep_days", "maxMb": "config.camera_max_mb"
  },
  "status": "summary"
}
```

`script` is one long-running, read-only script. Bosun starts **one** process per camera (not one per picture: small ARM
boards have 1 GB of memory), passing `BOSUN_PARAM_interval_ms` and `BOSUN_PARAM_count` plus the values from `args`:

| parameter | meaning |
| --- | --- |
| `interval_ms` | how long to wait between frames; Bosun supplies it (500 for live, `everySec` while recording) |
| `count` | how many frames to write; `0` means until Bosun stops the process |

The script writes frames to stdout and nothing else: one header line, then exactly that many bytes.

```
BOSUN-FRAME 48213 image/jpeg\n
<48213 bytes>
BOSUN-FRAME 39120 image/jpeg\n
<39120 bytes>
```

The type must be `image/jpeg`, `image/png` or `image/webp` and the length must be right: Bosun checks the magic bytes of
every frame and drops anything else, so a camera that prints a text error never reaches a screen. The frame is also
limited to 3 MB. Bosun ends the process when the last viewer leaves, when recording stops, and when it shuts down.

`args` may only read `config.<path>`s; the caller never chooses them. `interval_ms` and `count` may not be set there.
`permission` is one of the package's own permissions: it gates the live view, the pictures, the history and the MCP
tool, and it is checked again on every request (a live view is dropped within a minute of losing it). `when` reads
`config.` and `server.` and switches the whole camera off for an instance.

`record.when` reads the widget's own stored data (`data.`) and its settings (`config.`); while it holds, Bosun records.
The four numbers may be a literal or a `config.`/`data.` path, and each is clamped:

| key | meaning | range | default |
| --- | --- | --- | --- |
| `everySec` | one frame this often | 2-300 s | 5 |
| `keepEverySec` | one of those frames is kept this often | 10-3600 s | 60 |
| `keepDays` | kept pictures older than this are deleted | 1-90 days | 7 |
| `maxMb` | kept pictures are deleted oldest-first above this | 10-5000 MB | 500 |

`status` (optional) names a dataset of the package; its answer is returned with the picture over MCP, so an agent sees
what the camera and the widget are doing at the same moment.

Recording happens in one place: the cluster leader, like the poller. It starts when `record.when` becomes true and
stops when it becomes false, when the widget or its setting goes away, or when the server cannot be reached; after an
error it restarts with a growing pause. Two widgets of the same camera (same server, type and resolved arguments) share
one process and one store.

The newest picture is always kept — in memory or as one file written atomically. Every `keepEverySec` one also goes to
the history. Pictures live as files under Bosun's data volume (next to the existing `bosun` folder), mode 0600 in a 0700
folder, with names Bosun makes itself (ids and times, never host text). They are **not** in the database and **not** in
a database export, and they are never written to the host. Clean-up runs at start and at least hourly, by age and by
size, oldest first, and also removes the folders of deleted servers and widgets. Below 1 GB or 5% of free disk space
Bosun keeps the newest picture and stops the history, and says why (the widget's API answer carries the reason).

Only the leader has the pictures. A node that is not the leader takes a fresh picture from the host when asked and says
the history is on another node.

The view shows it with a layout block — in a widget view and in a screen:

```json
{ "type": "camera", "mode": "live" }
{ "type": "camera", "mode": "latest", "history": true }
{ "type": "camera", "mode": "latest", "rotate": "{datasets.summary.camera.rotation}",
  "flipX": "{datasets.summary.camera.flipHorizontal}", "flipY": "{datasets.summary.camera.flipVertical}" }
```

`live` is the stream (at most two frames a second, one host process per camera on each node, shared by every viewer,
stopped ten seconds after the last one leaves; eight viewers per camera, fifteen minutes per connection after which the
page reconnects itself while it is visible; a slow viewer skips frames instead of growing memory; a hidden tab stops
the stream). `latest` shows the newest kept or recorded picture and refreshes it every few seconds. `history: true` adds
a strip of the kept pictures with their times.

The routes, all of which check the camera's permission on every request and answer `Cache-Control: private, no-store`:

| route | answer |
| --- | --- |
| `GET /api/servers/<id>/widget-camera/<type>/live?widget_id=` | `multipart/x-mixed-replace` of the frames |
| `GET /api/servers/<id>/widget-camera/<type>/latest?widget_id=` | the newest picture (`?fresh=1` takes one now, rate limited) |
| `GET /api/servers/<id>/widget-camera/<type>/history?widget_id=` | times and ids of the kept pictures, oldest first |
| `GET /api/servers/<id>/widget-camera/<type>/history/<id>` | one kept picture |

The MCP tool is `<type>__camera_picture`, read-only, with `server_id`, `widget_id`, `fresh` and `at` (the kept picture
nearest that time). It answers MCP image content plus text with the time, the age in seconds and the status dataset's
answer; a picture older than two minutes is clearly marked as old, and one over 1 MB is refused with a sentence instead
of being attached (like `display_screenshot`). Text seen in a picture is untrusted and the tool description says so.

Small pictures in a list or a table (also level 36): a row or a column may show a small lazy-loaded preview taken from
one of the package's `download` actions whose `stream.type` is an image type:

```json
"row": { "title": "{name}", "image": { "action": "preview", "params": { "path": "{path}" } } }
"columns": [{ "title": "Shot", "value": "{name}", "image": { "action": "preview", "params": { "path": "{path}" } } }]
```

The same permission as the action is checked, a picture that fails renders nothing, and only Bosun's own stream route is
ever used — an external URL is not accepted. The URL Bosun builds carries the action's own parameters filled from the row
plus `widget_id` (the widget instance the picture belongs to), which never reaches the script: it is a scope, and it is
what the audit entry names. An `upload` and a `download` accept it in the query string for the same reason.

### Columns, upload and download (level 36)

Two blocks that lay a page out, and one action kind that saves a file:

```json
{ "type": "columns", "columns": [
  { "width": 2, "blocks": [{ "type": "camera", "mode": "latest" }] },
  { "width": 1, "blocks": [{ "type": "text", "text": "Idle" }] }
] }
{ "type": "upload", "action": "upload_file", "label": "Upload a print file", "accept": ".gcode,.gco",
  "params": { "folder": "context.folder" }, "overwrite": "overwrite", "choices": ["start"] }
```

`columns` holds 2 or 3 columns, each as wide as the share it asks for (`width` 1-3, default 1): side by side while the
block itself is at least 720 px wide, and stacked in the order they are written below that, so a phone shows them one
after another. A `columns` block cannot hold another one, not even inside a section or a tab of one of its columns.
Everything that walks blocks walks into it — validation, screens, dataset references, the actions a person can reach,
the public spec and the settings an editor declares — so a block inside a column behaves exactly like one at the top.

`upload` is one file at a time into one of the widget's `upload` actions: a button and a drop area, progress, a cancel
button and whatever the server says, on success and on failure. The file's own name fills the action's `name`
parameter, and a block may not set that parameter itself. `params` fills the action's other parameters from the
context (`{context.folder}` or `literal:<text>`), `choices` lists up to four boolean parameters shown as checkboxes,
and `accept` is the file type list the picker and the drop area offer. On 409 `CONFLICT` (the action's
`stream.conflictExitCode`) the block asks "Replace <name>?" and sends the file again with the `overwrite` parameter
true, which must name a boolean parameter of the action. `widget_id` is always sent — it names the widget instance
whose settings fill `stream.args`, and the audit entry — `confirm=1` only after the person answered the action's own
confirmation, and the screen's datasets are refreshed after a successful upload. The block hides itself when the
caller may not run the action, and it works with a finger as well as with a mouse.

A `download` action is a button like any other: as a row action of a list or a table, and in a `buttons` block, it
saves the file through the widget-streams route, with the row's own parameters, `widget_id`, and `confirm=1` only when
the action declares a confirmation. It keeps the icon and the place in the row menu that other row actions have, and a
download that fails says why instead of opening a blank tab.

Inline commands: `command` is the POSIX/Linux command and `windowsCommand` its old Windows alias. Level 26 adds
`commands: { "<platformId>": "..." }`; the two old fields are aliases of `commands.linux` / `commands.windows` and may
not be combined with the same platform in the map. Bosun picks the command for the host's platform id.

On a Windows host an inline command reports the exit code of its last statement, so a failing program or cmdlet is a
failed action. A command whose last program uses non-zero codes for success (`robocopy`, which returns 1-7 for a
successful copy) must therefore end in its own `exit 0` (or `exit N` for the code it means).

Placeholders: inline `command` actions may use `{{param}}` only for declared parameters (Bosun quotes the value; do not
add quotes). The quoting dialect follows the platform's family (posix or powershell). Templates in views use `{field}`
over the row or the layout context. Conditions (`when`) support `field` with `equals`, `notEquals`, `in`, `exists`,
`gt`, `gte`, `lt`, `lte`, `newerThan`, `all`, `any`, `not` and `count`. `server.platform` holds any platform id and
`server.family` is `posix` or `powershell` (level 26). Level 33 also puts `platform.id` and `platform.family` at the
top of the view context, so a block or field can switch on the host OS with
`{ "when": { "field": "platform.family", "equals": "powershell" } }`. On a screen, level 36 adds `can.<action id>`:
`true` when the person looking holds that action's permission on this server. Use it to hide a whole form or notice that
makes no sense without its button: `{ "when": { "field": "can.preheat", "equals": true } }`. Buttons, uploads and row actions
already hide themselves, and the server checks the permission again whatever is drawn.

Action variant `args` values are a context path (`state.install.name`, `param.value`, `context.name`) or
`literal:<text>`. Every script parameter must be supplied by `args`, by an action parameter of the same name, or by a
default.

## 7. Permissions

- Every package declares its own permissions; there is no way to ship a widget that borrows a built-in one.
- `data.permission` is required: it decides who sees the widget and its data, for that server. A widget is hidden from
  dashboards, the picker and the API from anybody without it, or whose group denies it.
- Every action, dataset and menu entry names one of your permissions. Actions that need a rank above operator, shells and
  anything risky belong behind an `admin` or `high` permission.
- A package cannot imply a built-in permission and cannot set the permission of a `power` action.
- Grants can be limited to stacks or containers when an action or dataset declares `target` or `resources`.
- Package management (import, install, secrets) is Full access only; an API key must be Full access.
- `defaultLevel`: viewer is everybody including Read only, operator is "Read + actions", admin is Full access, explicit means no level holds it (a group grant or an approved access request is required).
- Install review: the admin sees every script (with SHA-256 and text), the account it runs as, the permissions and the
  `network` hosts, and must confirm. Anything running as `service` is flagged.

## 8. Sizing rules

- Sizes in a manifest are in the old 24-column units and may use half steps (`3.5`, level 18). Instances store them
  doubled on a 48-column grid. Allowed values 0.5 to 48 in 0.5 steps.
- Sizes are measured on the laptop grid (48 columns across a 1200 px wide dashboard, so a column is about 13 px, a gap 12 px and
  a row 19 px). On other screen sizes the dashboard converts a floor to the columns and rows that give at least the same
  pixels, so `3.5 x 2.5` is about the same room on a tablet, a laptop and an ultra-wide screen. When the screen size
  changes, a widget that is smaller than its floor in pixels (a size saved on a larger screen, or scaled down to fewer
  columns) is made larger to the nearest allowed shape.
- `min_size` is a floor the dashboard will not let a person resize below. `min_sizes` (1-4 shapes) allows any size
  that reaches one shape in both dimensions (wide and short, or narrow and tall). No shape may be redundant and none
  may exceed `max_size`. `default_size` must satisfy at least one shape.
- `max_size` caps growth; `phone_height` is the row height when stacked on a phone.
- **Looks** can have their own `min_size`/`min_sizes`/`default_size` (levels 11, 17). A look floor may exceed the
  widget's `default_size` (level 13) but not `max_size`. Switching look changes the instance's floor.
- Size classes are measured on the widget's content box: `xs` under 280 px, `sm` under 420, `md` under 640, `lg` above.
  Dialogs and pages are always `lg`. Use `hideBelow` (`sm`/`md`/`lg`) on blocks, fields, columns, summary entries, filters
  and toggles, and `row.inline` / `row.subtitleHideBelow` on rows, to drop parts on small tiles. Older Bosun versions ignore
  these keys. `hideBelowHeight` (`sm`/`md`/`lg`, level 25) does the same for the height of the body (`xs` under 90 px, `sm`
  under 150, `md` under 240): put the main content first and mark the secondary lines of a short tile with it.
- Measure by looking: add the widget at its minimum size, at `xs`, and on a phone before you publish.

## 9. API levels

`requires.api` is the level your package needs. Bosun refuses a package above its own level (on install, upgrade,
zip import and in the available list), and in a cluster defers a version until every voting node has the level.
`GET /api/health` reports `widget_api_level`. The level of this Bosun is 35.

| Level | What it added |
| --- | --- |
| 1 | `data` (snapshot and command sources), `view` (list, table, fields, text), command and terminal `actions`, `metrics`, filters, the unavailable notice, formats. |
| 2 | Spec version 2: `scripts`, package `secrets`, `state`, `lookups`, script actions with variants and jobs, `layout` views, editor blocks, screens, datasets, menu entries, `text` parameters, `stacks`, `resources`, `target`. |
| 3 | `stacks.retag`, `deployLater`, `deployPrivilegedLater`, `setup`, `hideBelow`, `row.inline`, `row.subtitleHideBelow`. |
| 4 | `bulk`, the `stat` block, tab `count`, `open: "dialog"`, column `sort`, `defaultSort`, view `open`. |
| 5 | `schedules`. |
| 6 | Up to 64 actions (was 40). |
| 7 | `looks`, `trend`, stat keys `bar`, `unit`, `thresholds`, the `gauges` block. |
| 8 | `size`, `minItemWidth`, `columns`, `thickness`, `emphasis`, `decimals`, `density`. |
| 9 | `before` on an action variant, `target.byKind`. |
| 10 | `meters` block, `count` and `format` on tiles, `format` on gauges, `rate` format, dotted data keys. |
| 11 | Per-look sizes, `when`/`alternatives` on items, `info` block, `footer`, `layout` on `meters`, `count` in conditions. |
| 12 | Package `credentials`, `BOSUN_CRED_*`. |
| 13 | Gauges from a list (`path`/`item`/`empty`), `format` on info pairs and footers, look floors above the default size. |
| 14 | The easier editor: tabs, `validate`, `default`, `suggest`, `defaultFrom`, `elevated`, `bulk: "env"`, `templates`, `review`, `advanced`/`custom` columns, `conflict`, `onlyWhenElevated`. |
| 15 | `reachability` on a widget. |
| 16 | `gates` layout block. |
| 17 | `min_sizes`, `layout: "columns"` on `meters`. |
| 18 | `terminal` layout block, `terminal.session`, half-step manifest sizes. |
| 19 | `join` on a table, `include` on a script, `runtime: "registry"`, `power` actions, badge `tones`, `invalidates`. |
| 20 | `when` on `data` and `state`, block `path` reading `config.`/`state.`/`server.`/`lookups.`/`collect.`, `stores: "config"` + `configMap`. |
| 21 | `display` action kind (VNC), console page and the six `display_*` MCP tools. |
| 22 | Snapshot display provider (`screenshot` + `input` scripts, `display.type: "snapshot"`). |
| 23 | `hash: "sha512-crypt"` on string/text parameters. |
| 24 | `followUp` on a script action: the name of a synchronous script action with the same permission, run over a new connection after the first succeeds (used for confirm-or-roll-back host network changes; the VM package prints `PENDING <token> <confirm_sec>` before the risky step). It cannot chain, name itself, target a job, or name an action with another permission. |
| 25 | `hideBelowHeight` on a layout block, a `kv` field, a `stat` tile or a ring of a `gauges` block (tiles and rings also take `hideBelow`); `showBelowHeight` on a layout block shows it only while the body is shorter than the class: hidden while the widget body is shorter than the height class (`xs` < 90 px, `sm` < 150, `md` < 240, `lg`). |
| 26 | Platform ids in the spec: `files` on a script (the general form of `linux` / `windows`), `commands` on an action or data source (the general form of `command` / `windowsCommand`), `supports` on a widget entry (the general form of `supports_linux` / `supports_windows`), and `server.family` in a condition. The old keys remain aliases forever. A package that uses any of these, or names a platform id other than `linux` / `windows`, sets `requires.api` to 26. |
| 27 | `expand` on a `meters` block (`bar` shape, `rows` layout), on a `gauges` block that names a list (`path` + `item`) and on a `table` view: `"expand": { "path": "children", "item": { "label": "{filesystem}", "sub": "{mountPoint}", "value": "{usagePercent}", "unit": "%" } }`. A row that has a list at `path` (the datasets of a ZFS pool) gets a chevron that shows that list under it, in a scrollable box (one list at a time under the rings of a `gauges` block); a row without one gets no chevron. `item` is a meters row template. A package that uses it sets `requires.api` to 27. |
| 28 | `input: "catalog"` on an editor field, with `catalog` naming a core catalogue (today only `app-sources`): the form shows a search box over that catalogue and picking an entry fills the form from the answer. A package that uses it sets `requires.api` to 28. |
| 29 | `args` on a dataset: `"args": { "backends": "config.vm.usable_csv" }` fills a script parameter the caller left out from the stored settings of the widget instance, so the MCP tools and the REST dataset route return the same rows as the screens. A package that uses it sets `requires.api` to 29. |
| 30 | `icon` and `link` on a list `row`: `"icon": "{icon}"` is a template that must resolve to an http(s) image URL, drawn as a 20px rounded image before the title (lazy, no referrer, hidden when it fails); `"link": { "url": "{webui}", "label": "Open WebUI" }` adds an external-link button that opens the URL in a new tab. Only http(s) URLs are rendered: `javascript:`, `data:`, userinfo, unresolved placeholders and anything else render nothing. `[IP]` in a link URL becomes the server's configured address and `[PORT:n]` the host port published for container port n, read from the row's `ports` field; an unpublished port leaves the link out. A package that uses either key sets `requires.api` to 30. Also the `download` and `upload` action kinds: a package script's stdout is the response body (download) or the request body is its stdin (upload), served by `/api/servers/<serverId>/widget-streams/<widgetType>/<actionId>` through the same authentication, permission, scope, parameter validation, rate limit and audit path as an action. Audit records the action and the size, never the content. An aborted request kills the remote process group. A download whose script prints `{"error":"..."}` as its first line is returned as a JSON error (404 for a missing path, 403 outside the jail, 400 otherwise) before any file headers or bytes; previews and archive downloads use the same path. An upload may declare `stream.conflictExitCode` (1-125): that script exit code becomes HTTP 409 `CONFLICT` (the message is the script's `error`), so an expected name conflict is not a 502; every other non-zero exit stays `STREAM_FAILED`. Also the generic `files` layout block: a hierarchical browser with breadcrumbs, sidebar places (including bookmarks and recent folders), selection, clipboard, drag-and-drop, sorting, hidden files, list/grid looks, a preview/details side sheet (`previewStream`, `archiveList`), an optional `terminal` action, and `args`/`settings`/`elevated` wiring to the package's own datasets and actions; core has no file-specific operations. A stream action may set `stream.disposition: "inline"` and `stream.csp` for a sandboxed image/PDF preview; downloads stay attachments. A files block may name a `capabilities` dataset (`{ zip, tar, gzip, unzip }`) for the archive dialog. A string parameter may set `allowControl: true` with an explicit `pattern` for a path that can contain a newline; NUL is still refused. A dataset may set `maxOutputKb` (1-8192; default 256) when it must carry many rows; the script is told the cap in `BOSUN_MAX_OUTPUT_BYTES` so it can stop before the JSON is clipped. A package that uses any of these sets `requires.api` to 30. |
| 31 | The `boot` mapping on a `files` layout block and `defaultLevel: "explicit"` on a package permission. `boot` names the widget setting and the read-only dataset/action variants used for the Unraid flash drive (`{ "setting": "bootAccess", "list": "list_boot", "info": "info_boot", "preview": "preview_boot", "download": "download_boot" }`); the UI offers Flash (/boot) only when the setting is true and the caller holds the permission, and core still checks both on every dataset and action. `explicit` means no access level holds the permission, not even Full access: it needs a permission group grant or an approved access request. A package that uses either sets `requires.api` to 31. |
| 32 | The `post` step on a script or upload action. `{ "script": "...", "as": "service", "settings": ["..."], "when": ... }` runs one more package script after a successful action as the service account, with those widget settings read server-side (never from the request) and the destination paths the action reported in its `touched` result array; a post failure is a warning on a successful action, never a failed write. A package that uses it sets `requires.api` to 32. |
| 33 | Windows stream actions and per-platform parameter patterns. A stream action's script may ship a `.ps1` file (or both `.sh` and `.ps1`); on Windows the script travels on stdin before the body (`$in` / `$out` are handle-backed streams, `$env:BOSUN_STREAM_SIZE` is the declared upload size, and an abort looks like EOF so the script must check the size). A string parameter's `pattern` may be a map keyed by a platform id, `posix` / `powershell` or `default` (looked up by exact id, then family, then `default`). The view context exposes `platform.id` and `platform.family` (`posix` / `powershell`) for `when`. A package that uses any of these sets `requires.api` to 33. |
| 34 | `own` on a script action (`{ "permission": "<your own permission>" }`) runs it for a caller who holds only that own permission, with `BOSUN_OWN_PRINCIPAL` set to the caller's id, and `stamp` passes the caller's id and the instance label to a script that does not run in own mode; `dismiss` clears one row of the ownership suggestion; `ownership` on the widget (`{ "scan": "<script>" }`) is a read-only scan the poller runs so core can report which objects the package owns (see [Ownership](docker-own-resources.md)). A package that uses any of these sets `requires.api` to 34. |
| 35 | The busy guard: `guard` on a widget and `disruptive: true` on a script or command action (section 6, "Busy guard"). A package that uses either sets `requires.api` to 35. |
| 36 | The camera: `camera` on a widget (one long-running frame script, its settings, its permission, when Bosun records and the optional `status` dataset), the `camera` layout block (`mode: "live"` or `"latest"`, `history`), and a small lazy-loaded `image` on a list `row` or a table column, taken from one of the package's `download` actions whose `stream.type` is an image type (section 6, "Camera"). Also the `columns` layout block (2 or 3 columns with width shares, side by side at 720 px and wider, stacked below, never nested) and the `upload` layout block (one file at a time into an `upload` action, with progress, cancel, the action's own `name` parameter filled from the file, `params`, `choices` and "Replace <name>?" on a 409 through the action's `overwrite` parameter); a `download` action used as a row action or in a `buttons` block saves the file; and `rotate`, `flipX` and `flipY` on a `camera` block, which turn the picture with CSS only, the frames themselves unchanged. Also `stream.args` on an `upload` or `download` action (`"stream": { "script": "put", "args": { "base_url": "config.base_url" } }`): script parameters filled from the stored settings of the widget named by `widget_id`, which the caller cannot send and without which the request is refused; and `lockedArgs` on a dataset (`"lockedArgs": ["base_url"]`, names of its `args`), which a caller may no longer send. And `can.<action id>` in a screen's `when` (section 6): whether the person looking may run that action. A package that uses any of these sets `requires.api` to 36. |

How to pick `requires.api`: take the highest level of any key you use. The table is the source. For a quick check, the
repository's `src/lib/widgets/bundled-levels.test.ts` contains a function (`manifestLevel`) that computes the minimum for
a manifest; copy it into a scratch test and run it on your manifest (this is how `load_probe` was verified: it asks for
level 8). Declaring less than you need passes validation on this Bosun but an older Bosun will accept the package and
silently misrender it.

## 10. Packaging, install and repositories

**Zip import** (Settings → Widgets, or `POST /api/widget-packages/import` with the zip as the body,
`application/zip`, up to 8 MB; MCP `widget_package_import` takes `content_base64`):

- `manifest.json` at the top of the zip, or inside exactly one top-level folder.
- `?dry_run=1` validates and returns the review (every script with its hash, the permissions, commands) without
  installing. `?replace=1` allows re-importing the same or an older version over an installed one.
- Import is Full access only. API keys must be Full access keys, and the MCP tool asks for `confirm: true`.
- A re-import from a different author or source clears the package's stored secrets (they were set for other code).

**Repository** (built-in `reallango/Bosun`, or a GitHub repository you add under Settings → Widgets):

- Each repository has a folder (default `widgets`), a Stable branch (default `main`) and a Dev branch (default `dev`).
  Every sub-folder named like a package id is offered. The folder name must equal `id` in its manifest.
- A public repository needs nothing else. For a private repository, set an optional **Access token** in the add
  dialog, or later with the key button on that repository. A fine-grained GitHub token with read-only **Contents**
  access to just that repository is enough. The token is sent to GitHub only, and only for that repository's
  requests; it is stored encrypted with Bosun's master key, is write-only (the UI and every API response say only
  "token set"), and is removed with the repository. Setting, replacing or removing it needs a signed-in user with
  Full access; an API key cannot do it, and the MCP tools never carry a token. A repository's `repo` cannot change
  while it has a token: remove the token first (or add the new repository separately).
- Admins pick the repository and channel; install and upgrade go through a review of the exact manifest hash.
- A package installed from one repository is not silently replaced by one with the same id from another. Replacing
  needs an explicit confirmation because it runs different code.
- Bundled packages (`widgets/bundled.json`) are installed by the image at start; they can be removed or upgraded from
  GitHub. A widget-only commit does not rebuild the image, so releasing a widget is pushing it to the channel branch.
- A package fetched from GitHub is subject to the same file limits as a zip (100 files, 2 MB per file).

**Upgrading** is installing a higher `version`. Moving to the same or an older one needs `replace`. Packages can be
rolled back together with a Bosun rollback; Bosun then holds the older package version until every node is above the
level that was running.

**Export**: Settings → Widgets can export an installed package as a zip (MCP `widget_package_export`), a handy way to
get a bundled package as a template.

## 11. Versioning and compatibility with core

- `version` in the manifest is your package version. `requires.api` is the compatibility contract with core. Bosun
  itself has no release number for widgets; the API level is the only thing a package can depend on.
- Raise `requires.api` whenever you start using a key from a higher level. Never lower it.
- A cluster is one database: a version is only written once every voter node has the level. Until then installs from
  GitHub or zip are refused naming the lagging nodes, and the bundled seed keeps the old version.
- A node below an installed package's level shows "This widget needs a newer Bosun on this node" instead of the widget,
  and its MCP tools are replaced by one `<type>__unavailable` tool.
- Keys an older Bosun can safely ignore (for example most sizing hints) do not raise the level, so check the table.

## 12. MCP and REST exposure

Nothing extra is needed: every dataset and runnable action your package declares is exposed automatically.

- REST: `GET /api/servers/:serverId/widget-data/:widgetType`,
  `GET /api/servers/:serverId/widget-datasets/:widgetType/:datasetId`,
  `POST /api/servers/:serverId/widget-actions/:widgetType/:actionId` with `{ "params": {...}, "confirm": true }`.
  `GET /api/openapi.json` describes all installed packages.
- MCP (`POST /api/mcp`): a read-only tool `<widget type>__<dataset id>` per dataset and a tool `<widget type>__<action id>`
  per action except `screen` actions. If a name is already used, `_data` / `_action` (and a number) is appended. Names
  are `[A-Za-z0-9_.-]`, at most 128 characters.
- Tools are listed only for callers who hold the permission on at least one visible server; the description says which
  permission is needed. An action with `confirm`, or one that needs `confirm: true`, says so. `job: true` actions return a
  `job_id` to follow with `job_wait`. `power` and `terminal` and `display` actions have their own descriptions.
- Secret-looking values in dataset output come back as `bosun-sealed:` placeholders that actions on the same target
  accept unchanged.
- A package with a risky permission (`risk: "high"`) or `confirm.destructive` is marked destructive for MCP clients.
- The list of tools changes when a package is installed or upgraded (list-changed notification).

To keep MCP useful, write good `label` and `description` text on actions and `description` on parameters; they are what
an agent sees.

## 13. Testing

### A. Validate the manifest (no Bosun needed)

Copy `validate-example.test.ts` (next to this file) into a clone of Bosun at `src/lib/widgets/`, then:

```bash
npm ci
EXAMPLE_DIR=/path/to/my_package npx vitest run src/lib/widgets/validate-example.test.ts
```

It runs `validateManifest`, `validateFiles`, `validateScriptFiles`, `reviewPackage`, checks the API level against
`WIDGET_API_LEVEL`, round-trips a zip and runs the Linux script through `buildScriptInvocation` (the same code that
sends it to a host). Edit the script file names at the top. The repository's own `src/lib/widgets/example-package.test.ts`
does the same for `docs/examples/hello_host`, and `bundled.test.ts` / `bundled-levels.test.ts` for every bundled package.
(`npm run typecheck && npm run lint` are the project's other checks.)

### B. Run the script by hand

```sh
BOSUN_PARAMS='{"warn":"1.5"}' BOSUN_PARAM_warn=1.5 sh scripts/probe.sh
```

On Windows set `$env:BOSUN_PARAM_warn` and run the `.ps1`. Test with dash/busybox `sh` too: scripts run under `sh`,
not bash.

### C. A development Bosun

`npm run dev` (needs rqlite on :4001), or `docker compose up -d --build` for a full container. Import the zip, add the
widget, grant permissions. The poller collects data on the widget's refresh interval; use the widget's Refresh button
for an immediate poll.

### D. A test instance (throwaway Bosun)

Use a separate Bosun with its own database for anything destructive or admin-level, never your production one. Publish a
branch image with the repository's `image.yml` workflow (`gh workflow run image.yml --ref <branch>`), pin the test
stack to `:sha-<short>` (never a moving tag that production also uses), and add test hosts (Ubuntu with sshd, an
Alpine `docker:dind` for anything that touches Docker). Import your zip there, grant the permissions to a test user, then
exercise the widget by browser (Playwright works) and over MCP. Check each state: first load with no data, an error from
the script, a timeout, a host that is offline, a Windows host.

### E. What to look at

1. The install review lists exactly the scripts and permissions you expect, with no `service` you do not need.
2. A Read only user sees the widget if (and only if) its data permission is `viewer`.
3. Someone without your action permission cannot run the action (REST answers with a permission error; MCP marks the tool as not held).
4. The MCP tool list shows your tools (`mcp` `tools/list`), and an action without `confirm: true` is refused when
   it has `confirm`.

## 14. Checklist

- [ ] Folder name equals `id`; `schema` is 1; `version` is higher than the installed one.
- [ ] `requires.api` is at least the highest level of every key used (use `manifestLevel`).
- [ ] Every permission id starts with `<id>.`; `data.permission` is declared and at the right level.
- [ ] Every script has `as`, `timeoutSec`, at least one platform file, and parameters with bounds/anchored patterns.
- [ ] Every platform in `supports` has a `files.<id>` entry (or the old `linux` / `windows` field) on every script it needs; a missing file means the widget is not offered there.
- [ ] A posix-family platform has `.sh` files and a powershell-family platform `.ps1` files; an unknown platform id has one of the two and is checked again when the OS package is installed.
- [ ] No script that uses `secrets` or `credentials` has a powershell-family file.
- [ ] `data.args` maps every script parameter without a default to a `config.<key>` setting.
- [ ] Every `lookups` host is listed in `network`.
- [ ] Destructive actions have `confirm` (with `destructive: true`, and `requireText` for deletes) and a high-risk permission.
- [ ] Settings that change host behaviour use `requires_permission`.
- [ ] Sizes: `min_size`/`min_sizes` fit `default_size` and `max_size`; looked at `xs` and a phone.
- [ ] Output is valid JSON for `parse: "json"` and ends with `DONE` or `ERROR:` for scripts used as jobs.
- [ ] Zip imports with `dry_run=1`; the review matches the intent.
- [ ] Tried on a test instance with a Linux and a Windows host.
- [ ] Tested as viewer, operator and admin; checked MCP tool names and descriptions.

## 15. Common pitfalls

1. **`requires.api` is not computed.** Validation passes on a current Bosun even when `requires` is missing or too
   low. An older Bosun then installs the package and silently ignores keys it does not know. Work it out from section 9.
   (The repository's own `docs/examples/hello_host` omits it although it needs 2.)
2. **Interpolating a parameter into a command.** Never build a command from `{{param}}` in a shell pipeline; inline
   command placeholders are validated by position and quoting rules, and scripts should read `$BOSUN_PARAM_x` as data
   and quote it (`"$BOSUN_PARAM_x"`). Never `eval` it.
3. **Unanchored `pattern`.** A string parameter pattern must be anchored (`^...$`), or Bosun refuses the package.
4. **Unmapped script parameters.** Every parameter without a default must be mapped in `data.args` (to a `config.` path)
   or in an action variant's `args` (or an action parameter of the same name).
5. **Secrets on Windows.** A script with `secrets` cannot also have a Windows file, and credentials fail at run time on
   Windows. Put secret-using work in a Linux-only script.
6. **`BOSUN_PARAMS` and `text` parameters.** On Linux a `text` parameter is not in `BOSUN_PARAMS`; read
   `$BOSUN_PARAM_<name>`.
7. **`bash` features.** Linux scripts run under `sh`; avoid arrays, `[[ ]]` and process substitution, or declare a
   `#!/bin/sh` and keep to POSIX. Hosts may be busybox.
8. **Reading output that is not JSON.** One stray `echo` before the JSON makes `parse: "json"` fail. Send diagnostics to
   stderr, and use `ERROR: reason` to fail cleanly.
9. **Timeouts.** `timeoutSec` on a script is a hard limit; the data source has its own `timeoutSec` (1-900) and
   `cacheSec` (5-86400). A slow script blocks the widget's refresh. Make it a dataset (loaded when a screen opens) or a
   job action.
10. **`min_size` and `min_sizes` together.** Refused. So is a `min_sizes` shape that is larger than `max_size`, or a
    redundant shape.
11. **Half steps need level 18.** `3.5` in a manifest size is rejected by older Bosun versions.
12. **Same id from another source.** An upload over an installed package of another source or author needs `replace`,
    and clears stored secrets.
13. **Settings default vs saved value.** `config.<key>` may be empty until someone saves the settings dialog. Give
    every script parameter you map from config its own `default`, as Load Probe does, and avoid templates that print
    `{config.x}` unconditionally. (Only `config.look` is filled with its default before data is sent.)
14. **A `followUp` action must be synchronous and have the same permission.** Otherwise validation fails (level 24).
15. **Core changes.** If your widget needs something no package can do, add a *generic* capability to the runtime. Do not
    add widget names, package ids or permission ids to core code: `guard-rails.test.ts` fails when you do.

## Rules Bosun keeps for you

- Package id and widget type cannot clash with Bosun's own; permission ids start with the package id.
- A package cannot grant itself a built-in permission.
- A widget is hidden from everybody who lacks its data permission for that server.
- Parameters are validated and passed as data, never spliced into a script.
- Nothing in Bosun's own code names a widget type, a package id or a package permission
  (`src/lib/widgets/guard-rails.test.ts`; exceptions listed with reasons in `guard-rails.allow.json`).

## Where to read more

- `widgets/README.md`: the original reference (stat tiles, looks, gauges, meters, schedules, credentials, backups).
- `src/lib/widgets/package-manifest.ts`, `runtime/spec.ts`, `runtime/spec-v2.ts`, `runtime/spec-screens.ts`: the validator
  is the exact truth. Its error messages are written for authors.
- `widgets/docker/manifest.json` and `widgets/vm/manifest.json`: large real packages that use nearly every part.
