# Klipper printer

The state of a Klipper 3D printer, read through [Moonraker](https://moonraker.readthedocs.io)'s HTTP API. It shows what
the printer is doing — printing, paused, idle, done, stopped — with the progress, the file, the time left, the layer,
every temperature and the filament sensors. It works for a printer on the same machine and for one on another machine.

```jsonc
"requires": { "api": 35 }
```

## It only reads

There are no actions and no settings that run anything. The package has one permission, `klipper.view` (viewer, low),
which covers the widget and its `summary` dataset. There is nothing to grant beyond that, and nothing to confirm at
install: no command, no `service` account, no sudo, no secret and no credential.

The one thing Bosun asks this package is a **busy check** before it restarts the server or runs a disruptive action
([Busy guard](#busy-guard)). It never runs on its own, it sends nothing but the same read-only GETs, and it answers "cannot
tell" — which blocks — whenever it is not sure.

- The data script and the busy check run as the **shell** account (the non-admin one), never as the service account and
  never with sudo.
- Every request is a **GET** of one of six fixed paths below the Moonraker address you configure. No other path, no other
  method, no URL taken from an answer. The busy check uses four of those paths at most, and none at all for a printer on
  another machine.
- **No G-code is ever sent.** There is no `printer/gcode/script`, no `printer/print/start|pause|resume|cancel`, no
  temperature target, no file upload and no service restart anywhere in the package. A print is started and stopped in
  Mainsail, Fluidd or KlipperScreen; this widget only watches.
- The address comes from the widget's settings as data (`BOSUN_PARAM_moonraker_url`), never pasted into the script text,
  and it never reaches the output.
- Redirects are refused, proxy variables (`http_proxy`, `HTTPS_PROXY`, `ALL_PROXY`, ...) are ignored, each answer is
  capped at 1 MB and the script prints only the fields it shaped itself: no raw answer, no configuration content and no
  URL with credentials (the setting does not accept a user or a password at all).

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| `moonraker_url` | `http://127.0.0.1:7125` | The printer's Moonraker address. The pattern is strict: `http` or `https`, a host name or an IPv4 address, an optional port, and **nothing else** — no path, no trailing slash, no user or password. `http://192.168.1.50:7125` is a printer on another machine. |
| `title` | empty | An optional name for this printer, shown in the widget and used as the label of its busy check ("Voron 2.4 is busy: …"). Without it the check is called "Klipper printer". |

A Moonraker that wants a login cannot be read: the widget sends no credentials, so allow unauthenticated access to these
read-only endpoints in Moonraker's `[authorization] trusted_clients` (or turn the forced login off). The widget says so
plainly instead of showing an empty tile.

## What it reads, and how much

At most **six small requests per run**, one `python3` process (standard library only, Python 3.9 or newer — every
Klipper host has it), no loops and no sleeps. It refreshes every 15 seconds and caches for 15.

| # | Path | Why |
| --- | --- | --- |
| 1 | `/server/info` | Is Moonraker there, is Klipper connected, which versions |
| 2 | `/printer/info` | Klipper's own state and its error message (`503` when Klipper is not connected) |
| 3 | `/printer/objects/list` | which objects this printer has, so the query asks for nothing that does not exist |
| 4 | `/printer/objects/query?...` | one query for `webhooks`, `print_stats`, `virtual_sdcard`, `display_status`, `system_stats`, `fan`, every `extruder`/`extruder1..`, `heater_bed`, every `heater_generic *` and `temperature_fan *`, every `temperature_sensor *` and `temperature_host *`, every `filament_switch_sensor *` and `filament_motion_sensor *` |
| 5 | `/server/files/metadata?filename=...` | the slicer's `estimated_time` and `layer_count`, only while a file is printing, paused or done (the name is URL-encoded: spaces, `+`, quotes and unicode are fine) |
| 6 | `/server/files/directory?path=gcodes&extended=false` | the free space and used percentage, in every state where Klipper answers |

The busy check is a separate script and asks at most **four** of these paths: `/server/info`, `/printer/info` only when
the first does not say what Klipper is doing, `/printer/objects/list` and one query. It never asks for a file's metadata
or the disk, because it is about what is happening now.

The disk is read on every run, not only when the printer is idle: a disk fills up over a project of many prints, and a
figure that is only sampled while idle leaves holes in the history. `extended=false` keeps that answer small — no list of
files with their metadata. Requests 5 and 6 are bonuses: when Moonraker refuses one (its file endpoints behind a login,
for instance) or it is slow, the print is still shown, just without the slicer's time left, the layer count or the disk
figures. Each request has a 4 second timeout and the whole run about 10 seconds; a slow printer is left alone until the
next refresh.

`/printer/*` answers `503` while Klipper is not connected even though `/server/info` still works — that is the
"Klipper not connected" case below, not an error.

## The things that can be wrong

| What happened | `available` | What the widget says |
| --- | --- | --- |
| Moonraker does not answer (off, wrong address or port, timeout, refused) | `false` | "Moonraker is not reachable. Check that the printer is on and that Moonraker is running, and that the Moonraker address and port on this widget are right (the default is http://127.0.0.1:7125)." |
| Moonraker answers `401` | `false` | "Moonraker wants a login (HTTP 401). This widget reads without a password: allow unauthenticated access to its read-only endpoints (Moonraker's [authorization] trusted_clients) or turn the forced login off." |
| Moonraker is up, Klipper is not connected | `true` | "Moonraker is running, but Klipper is not connected. Start Klipper on the printer (or check klippy.log) and the widget picks it up on the next refresh." |
| Klipper is in `shutdown` or `error` | `true` | "Klipper stopped with an error. Clear it in Mainsail or Fluidd (FIRMWARE_RESTART) and the widget shows the printer again." plus Klipper's own message |
| The print state could not be read (the object list or query failed, or `print_stats` is missing) | `true` | "The print state could not be read from Klipper, so this widget does not know whether the printer is idle or printing." plus the reason (`HTTP 500`, ...). The state is `unknown`, never `standby` |

A refused redirect, an answer over 1 MB, an answer that is not JSON, a run that takes more than 10 seconds in total and
a print that stopped with an error get their own plain sentence each. The temperatures of a shut-down Klipper are still
read and shown, because Klipper answers the object query in that state.

## Busy guard

Bosun asks this package one read-only question before it restarts the server or runs a disruptive action: **is the
printer busy right now?** The answer is a script (`scripts/guard.sh`, declared as `spec.guard`, level 35) that prints
exactly one JSON line:

```json
{"busy": true, "label": "Voron 2.4", "reason": "printing benchy.gcode, 42%, about 14 min left"}
```

`busy` is `true`, `false` or `null`; `null` means "cannot tell" and blocks in Bosun exactly like `true`. The rules, in
this order:

| The check finds | `busy` | Reason it prints |
| --- | --- | --- |
| the address resolves only to addresses that are **not this host's** (the printer is on another machine) | `false` | "The printer is on another machine (192.168.1.50), so restarting this server does not stop it." — **no request is sent at all** |
| the address does not resolve to an IP address | `null` | "The printer's address does not resolve to an IP address, so Bosun cannot tell whether the printer is this machine." |
| the address is not a bare Moonraker address | `null` | the same sentence the widget shows for a bad setting |
| Moonraker does not answer, wants a login (401), answers an HTTP error, sends more than 1 MB, sends something that is not JSON, or the run takes more than 10 s | `null` | the widget's own sentence for that case |
| `python3` is missing | `null` | "python3 is not installed on this server, so the Klipper busy check cannot run." |
| Klipper is `disconnected` or `startup` | `null` | the widget's "Klipper is not connected" / "Klipper is starting" sentence |
| Klipper is in `shutdown` or `error` | `false` | "Klipper is in shutdown, so no print is running." — the print is already lost |
| `print_stats.state` is `printing` | `true` | "printing benchy.gcode, 42%, about 14 min left" (the file, the percentage and the time left, each only when it is known) |
| `print_stats.state` is `paused` | `true` | "a print is paused: benchy.gcode, 42%" |
| no print, but `idle_timeout.state` is `Printing` | `true` | "the printer is running commands (a calibration, a macro or a manual move)" |
| no print, but an extruder, the bed or a `heater_generic` has a target above 0 | `true` | "a heater is on (Nozzle 200 °C)" — cutting power to a hot nozzle's fan can clog it |
| nothing running and nothing heating, with a known print state (`standby`, `complete`, `cancelled`, `error`) | `false` | "no print is running and no heater is on." |
| `print_stats` is missing, the state is one it does not know, an object the printer listed is missing from the answer, or a heater does not report its target | `null` | "Klipper did not say whether Nozzle is heating, so Bosun cannot tell whether a heater is on." |

**It is never free on missing data.** Everything it cannot read is `null`, which blocks: a printer that was not read is
not the same as an idle printer, and a restart that silently kills a four-hour print is exactly what this check is for.

The check is small: at most four requests, one `python3`, no loops and no sleeps, 4 s per request and a 10 s budget
under a 12 s cap, so it always prints an answer. It also has these honest limits:

- **What it cannot see.** A print started through a raw G-code stream that Klipper does not track in `print_stats`, a
  heater a macro turned on without a target, or anything that begins *after* the check ran. The check is a snapshot taken
  immediately before the action, not a lock.
- **The time left is an estimate.** It does not read the slicer's metadata (that would be a fifth request), so the reason
  says the estimate from the progress — the same one the widget shows — and leaves it out when that cannot be said.
- **"This host" is decided by the address.** A name is this machine's when it resolves to loopback or to an address a
  socket here can bind to. A printer behind NAT that reports a public address, or a host that holds the printer's
  address through a bridge, is not recognised as remote — the check then asks Moonraker, which is harmless.
- **A `null` answer is Bosun's sentence, not this one's.** Bosun refuses with `409 HOST_BUSY_UNKNOWN` and its own words
  ("could not tell whether the host is busy: answered busy: null instead of true or false"); the reason this check
  printed is in the JSON line and in the widget's stderr, not in that refusal in this version.
- **No override from this package.** Bosun's override is a person's decision in Bosun (Full access, the server's name
  typed); nothing here can skip or weaken the check.

## Looks

| Look | What it shows | Minimum |
| --- | --- | --- |
| **Print** (default) | state (with the file name as its sub-line), a progress bar with the percentage, the time left, the layer (or the layer count), the nozzle and the bed with their targets; a bottom line with the elapsed time, the fan, the printer name and the Klipper version | 4×3 or 3×5 |
| **Temperatures** | every heater with its target in one table — the nozzles first, then the bed, then `heater_generic` and `temperature_fan` — every read-only sensor (`temperature_sensor`, `temperature_host`), the filament sensors with detected/enabled | 5×4 or 3×6 |
| **Compact** | the state, the percentage and the time left in the smallest tile | 2×2 |

An idle printer is calm: no 0 % bar, no empty time-left or layer tile, no empty info line — a cold idle printer is one
state tile. Long file names truncate. Tiles that only matter while a print runs (progress, time left, layer) appear when
they have something to say, and the nozzle/bed tiles appear once the widget is at least `md` tall. A "no filament" notice
is only shown while a print is printing or paused (an empty sensor on an idle printer is not an interruption); the
Temperatures look lists the sensor instead.

## The data it shapes

One JSON object. Nothing here is a raw Moonraker answer.

| Field | Meaning |
| --- | --- |
| `available`, `notice` | whether the printer could be read at all, and a plain sentence when it could not (or when Klipper is not connected/stopped) |
| `state`, `stateLabel`, `tone` | `standby` \| `printing` \| `paused` \| `complete` \| `cancelled` \| `error` (plus `startup`, `disconnected` and `unknown`), a readable label and `success`/`warning`/`danger`/`""` |
| `klipperState` | Klipper's own `webhooks.state`: `ready` \| `startup` \| `shutdown` \| `error` \| `disconnected` |
| `message` | Klipper's own error text, trimmed; empty when there is nothing wrong |
| `filename` | the print file, when one is set |
| `progressPct`, `elapsedSec`, `remainingSec` | the percentage (printing, paused or done), the time printed, and what is left: the slicer's `estimated_time` minus `print_duration` when that is sensible, else from the progress — and `null` (left out) early in a print instead of a wild number |
| `layer`, `layers` | Klipper's `print_stats.info` numbers when it reports them; `layers` falls back to the slicer's `layer_count`. The current layer is not guessed from the Z position, so it is left out when Klipper does not know it |
| `extruders[]`, `nozzle` | `{name, label, temp, target}` for `extruder`, `extruder1`, ...; `nozzle` is the first of them |
| `bed`, `heaters[]` | `bed` alone, and every heater in one list with the nozzles first: `{name, label, temp, target}` |
| `sensors[]` | the read-only ones, one entry per sensor name (Klipper lists the same sensor as both `temperature_host X` and `temperature_sensor X`): `{name, label, temp}` |
| `filament[]` | `{name, label, detected, enabled}` |
| `fanPct`, `klipperVersion`, `moonrakerVersion`, `memAvailMb`, `load` | the part fan, both versions, Klipper's free memory and load average |
| `diskFreeBytes`, `diskUsedPct` | the G-code disk, read on every run where Klipper answers |
| `flags` | `ready` as 0/1, `filamentOut` as 0/1 once the objects were read, and `printing`/`paused`/`failed` only when the print state was actually read — what the history metrics read |

A `temperature` that Moonraker reports as `null` is left out rather than written as `0`, so nothing claims a heater is
at 0 °C when it is simply unknown. For the same reason a print state that could not be read is `unknown`, and its
`printing`/`paused`/`failed` flags are left out instead of being written as `0`: an idle printer and an unread one must
not look the same, because another feature may use this to decide whether a restart is safe.

## Metrics and example alerts

The widget records history for these, so the existing alert rules (Settings → Alerts) can use them:

| Metric | Meaning |
| --- | --- |
| `klipper.extruder_temp` | the first extruder's temperature (°C) |
| `klipper.bed_temp` | the bed temperature (°C) |
| `klipper.progress` | the print percentage (printing, paused or done) |
| `klipper.printing` | 1 while printing (left out when the state could not be read) |
| `klipper.paused` | 1 while paused (left out when the state could not be read) |
| `klipper.failed` | 1 while the print state is `error` or Klipper is in `shutdown`/`error` (left out when neither is known) |
| `klipper.ready` | 1 while Klipper is connected and not shut down (0 when it is disconnected, starting or stopped) |
| `klipper.disk_used_pct` | the G-code disk's used percentage |

A metric whose value is not known (Moonraker unreachable, no temperatures yet, no disk figure this run) is **left out**
of the history rather than stored as a fake 0.

Example rules, as `POST /api/alert-rules` takes them:

```jsonc
// The print failed, or Klipper stopped: this is the one that matters.
{ "name": "Klipper print failed", "metric": "klipper.failed", "condition": "gt", "threshold": 0,
  "severity": "critical", "cooldown_sec": 300, "server_id": "<server>" }

// A print has been paused for a while (waiting for filament, a colour change, ...).
{ "name": "Klipper print paused", "metric": "klipper.paused", "condition": "gt", "threshold": 0,
  "severity": "warning", "cooldown_sec": 900, "server_id": "<server>" }

// Klipper is not connected or not ready (Moonraker up, Klipper down; or a shutdown).
{ "name": "Klipper not ready", "metric": "klipper.ready", "condition": "lt", "threshold": 1,
  "severity": "warning", "cooldown_sec": 900, "server_id": "<server>" }
```

## The summary dataset

`summary` (same permission, cached 15 seconds) runs the same reader and prints only the state and the numbers an MCP
caller asks for: `available`, `notice`, `state`, `stateLabel`, `tone`, `klipperState`, `message`, `filename`,
`progressPct`, `elapsedSec`, `remainingSec`, `layer`, `layers`, `nozzle`, `bed`, `flags`, `klipperVersion`,
`moonrakerVersion`. Its `args` read the Moonraker address from the widget's own settings, so an MCP caller gets the same
answer as the screen without repeating the address. Over MCP it is the read-only tool `klipper__summary`.

## Files

| File | What it is |
| --- | --- |
| `scripts/status.sh` | the data script: checks for `python3`, runs the reader in `status` mode |
| `scripts/summary.sh` | the dataset script: the same reader in `summary` mode |
| `scripts/guard.sh` | the busy check: the same reader in `guard` mode, one JSON line |
| `scripts/lib/moonraker.sh` | the reader itself, a Python program (standard library only) in a heredoc, prepended to both scripts by `include` |

The reader is one program in one place so the data script and the dataset cannot drift apart. It needs no file on the
host: it travels with the script text.

## What was not tested

- **Not yet installed in Bosun.** The reader has been run read-only against two real printers (Klipper v0.13, Moonraker
  v0.10) from another machine, but the package has not been installed through Bosun's own package store, so the install
  path, the permission and the dataset over MCP are untested here.
- **Not seen in a browser.** The views are checked against the real spec validator and the real condition/template code,
  not looked at on a dashboard.
- One printer family only: the two printers above, plus the fake Moonraker in the tests (a node HTTP server that answers
  in Moonraker's shape, refuses an object it does not have and wraps every answer in `result`). Klipper objects a
  particular printer does not have beyond the ones the tests cover are unverified, and so are Moonraker versions older
  than v0.10.
- **The busy check has not stopped a real restart.** It has been run against the fake Moonraker for every rule, and
  read-only against two printers, but the package is not installed in Bosun yet, so neither the refusal a person sees nor
  Bosun's override flow has been exercised with it. The override is Bosun's own (Full access, the server's name typed);
  nothing in this package can skip the check.
- **"Another machine" is tested with addresses, not with a second machine.** The remote rule is covered with a TEST-NET
  address (which no host holds) and an unresolvable `.invalid` name; a printer on a real second machine was not part of
  the tests.
- **A Moonraker that is slow but not dead** (each request answering in just under 4 s, so the 10 s budget runs out) is
  covered by the budget code and the timeout test, not by a real printer.
- `https` with a self-signed certificate: the reader uses the system certificate store and will refuse an unknown one.
- A host without `python3` beyond the message the wrapper prints, and Windows (the widget is Linux-only).
