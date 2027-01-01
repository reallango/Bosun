# Klipper printer

A Klipper 3D printer through [Moonraker](https://moonraker.readthedocs.io)'s HTTP API. It shows what the printer is
doing — printing, paused, idle, done, stopped — with the progress, the file, the time left, the layer, every temperature
and the filament sensors, and it lists the print files and the last twenty prints. It works for a printer on the same
machine and for one on another machine.

It also **controls** the printer — start, pause, resume, cancel, an emergency stop, a firmware restart, temperatures and
preheating, deleting a print file — but only once someone with the `klipper.admin` permission sets the widget to
"Allow control". Out of the box it reads and cannot change anything (see [Status only](#status-only-the-server-says-no)).

```jsonc
"requires": { "api": 35 }
```

## Read-only by default, control only when it is allowed

The package has two halves, and they are two programs:

- the **reader** (`scripts/lib/moonraker.sh` + the `status`, `summary`, `files`, `history` and `guard` scripts) sends
  GET requests and shapes what it reads. It cannot change anything: there is no other method in it at all.
- the **control** program (`scripts/lib/moonraker-control.sh`) is included only by the five scripts that act
  (`start`, `command`, `temperature`, `preheat`, `delete_file`). It reads the printer first, refuses when the state does
  not fit, sends one fixed Moonraker request, and then polls until the printer reports the new state.

Every action is off until someone with the permission turns it on for the widget: the setting `control` is `status`
("Status only", the default) and only the exact value `control` allows anything.

- **No free G-code, ever.** There is no `printer/gcode/script` call built from caller text. The only G-code line the
  package ever sends is `SET_HEATER_TEMPERATURE HEATER=<a heater this printer lists> TARGET=<a number>` and the script
  builds it itself from a heater name read from the printer's own object list and a number it has parsed and checked
  against that heater's `max_temp`. No request carries a newline, a semicolon, a quote or a macro name from a caller: the
  file name must be exactly one Moonraker lists, the heater exactly one Klipper reports, the preset one of four.
- **The printer's address comes from the widget's settings only**, as data (`BOSUN_PARAM_moonraker_url`, mapped by each
  action's `args` from `config.moonraker_url`). No action has an address parameter, so a REST or MCP caller cannot point
  an action at another printer: a `moonraker_url` it sends is overwritten by the widget's own.
- The data script, the datasets, the busy check and every action run as the **shell** account, never as the service
  account and never with sudo. Nothing here needs a secret, a credential or an install-time confirmation.
- Redirects are refused, proxy variables are ignored, each answer is capped at 1 MB and the scripts print only the
  fields they shaped themselves: no raw answer, no configuration content, no URL with credentials and — in the datasets
  too — no printer address.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| `moonraker_url` | `http://127.0.0.1:7125` | **Needs `klipper.admin`** (`requires_permission`): pointing a widget at another printer is the same decision as allowing control of it. The printer's Moonraker address. The pattern is strict: `http` or `https`, a host name or an IPv4 address, an optional port, and **nothing else** — no path, no trailing slash, no user or password. `http://192.168.1.50:7125` is a printer on another machine. |
| `title` | empty | An optional name for this printer, shown in the widget and used as the label of its busy check ("Voron 2.4 is busy: …"). Without it the check is called "Klipper printer". |
| `control` | `status` | **`status` = "Status only"** (the default) or **`control` = "Allow control"**. Nothing changes the printer unless this is exactly `control`; see [Status only](#status-only-the-server-says-no). Changing it needs the `klipper.admin` permission (`requires_permission` on the setting, so Bosun asks before it saves). |
| `pla_nozzle`, `pla_bed` | 200, 60 | The PLA preset of `preheat` (°C). **Needs `klipper.admin`**: a preset decides how hot `preheat` takes a printer, so a viewer must not edit it. |
| `petg_nozzle`, `petg_bed` | 235, 80 | The PETG preset (`klipper.admin`). |
| `abs_nozzle`, `abs_bed` | 245, 100 | The ABS preset (`klipper.admin`). |
| `tpu_nozzle`, `tpu_bed` | 220, 50 | The TPU preset (`klipper.admin`). |

A preset is only ever a number: the script refuses a widget whose preset is not a number, and refuses a target above
that heater's own `max_temp` (read from Klipper's `configfile`), so a typo cannot melt a hotend.

A Moonraker that wants a login cannot be read: the widget sends no credentials, so allow unauthenticated access to these
read-only endpoints in Moonraker's `[authorization] trusted_clients` (or turn the forced login off). The widget says so
plainly instead of showing an empty tile.

## Actions

Every action is a permission, a label, a description an agent can read over MCP, a confirmation, and a script that
checks the printer immediately before it acts. **Every one of them is refused while `control` is not `control`.**

| Action | Permission (default: admin) | It sends | It refuses when |
| --- | --- | --- | --- |
| `start` (`file`) | `klipper.start` | `POST /printer/print/start?filename=<a file Moonraker lists>` | the file is not exactly one the printer lists; Klipper is not ready; the printer is printing or paused; a macro is running; an enabled filament sensor reports no filament; the state is unknown. A failed print (`error`) is over, so a new one may start from it |
| `pause` | `klipper.pause` | `POST /printer/print/pause` | nothing is printing (including "already paused", "a macro is running", "Klipper is not ready"). While Klipper waits on a heater it carries the pause out when that step ends, and the answer says so instead of claiming it paused |
| `resume` | `klipper.pause` | `POST /printer/print/resume` | the print is not paused |
| `cancel` | `klipper.cancel` | `POST /printer/print/cancel` | nothing is printing or paused; it is queued behind a heater step the same way `pause` is |
| `emergency_stop` | `klipper.estop` (implied by start, pause, cancel and temperature) | `POST /printer/emergency_stop` | nothing — it is the button a person presses when everything else is wrong. Klipper is then in shutdown and needs `firmware_restart` before it prints again |
| `firmware_restart` | `klipper.update` | `POST /printer/firmware_restart` | the printer is printing, paused, running a macro, or Klipper is starting (`disruptive: true`, so Bosun's busy guard is asked first) |
| `set_temperature` (`heater`, `target`) | `klipper.temperature` | `printer/gcode/script` with `SET_HEATER_TEMPERATURE HEATER=… TARGET=…` | the heater is not one this printer reports; the target is not a number or is above that heater's `max_temp`; the target is below the current target (or 0) while printing or paused; the print is heating up (a heater more than 3 °C below its target), because Klipper would run the change at a random later moment |
| `preheat` (`preset`) | `klipper.temperature` | two of those lines: the first nozzle and the bed | the preset is not PLA, PETG, ABS or TPU; the widget's own preset is not a number; a target is above `max_temp`; the print is heating up |
| `heaters_off` | `klipper.temperature` | one line per heater, `TARGET=0` | a print is running or paused: a cold nozzle ends it |
| `delete_file` (`file`) | `klipper.files` | `DELETE /server/files/gcodes/<the file>` | the name is not exactly one the printer lists; it is the file that is printing or paused |
| `check_updates` (`name`, optional) | `klipper.update` | `POST /machine/update/refresh` with `{"name"}` for one component, `{}` for all | the printer prints or pauses; Moonraker is already updating; the name is not one Moonraker reports (`system` included). Not a print and not an update, so a 503 is quoted |
| `update_component` (`name`, `accept_firmware_risk`) | `klipper.update` | one `POST /machine/update/upgrade` with `{"name"}` | the printer is not idle with the heaters off; Moonraker is busy; the component is invalid, dirty, corrupt, has warnings or is not behind; Klipper would cross a release and the risk was not accepted; less than 500 MB is free; the config backup is not verified |
| `update_firmware_risk` (`name`) | `klipper.update` | the same call with `accept_firmware_risk` true | everything above except the release jump: this is the only way past it |
| `rollback_component` (`name`) | `klipper.update` | one `POST /machine/update/rollback` with `{"name"}` | Moonraker reports no earlier version, or the earlier one is the installed one; a print or a pause runs; a heater is on; Moonraker is busy; less than 500 MB is free; the backup is not verified. Klipper in error or shutdown is allowed: that is when a rollback is needed |
| `files_open`, `control_open`, `updates_open` | `klipper.view` | nothing (they open a page) | — |

Two actions are **not here**, and the reason is the same for both: a `download` or an `upload` action streams bytes
through a script, and the spec gives a stream action no `variants`, so its `moonraker_url` parameter would have to come
from the caller — exactly what this package must not allow. Bosun moves no print file; Mainsail, Fluidd or KlipperScreen
do.

### What an action does, in order

1. **Refuse early on the setting.** `control` must be exactly `control`; an empty or unreadable setting, or a missing
   address, refuses before the first request goes out. This is the server's own check, not a hidden button: a REST call,
   an MCP tool call and a call with no widget id all end here.
2. **Read the printer.** `/server/info`, `/printer/info`, `/printer/objects/list` and one `/printer/objects/query` — the
   same reads as the widget, plus `configfile` when a heater's `max_temp` is needed. Not ready, starting, disconnected, a
   print state it cannot read: refuse with a plain sentence and send nothing.
3. **Send one fixed request** — the table above. Only the five scripts that act can do this.
4. **Poll until the printer reports it**, every 0.8 s for up to 20 s, and answer with what really happened:
   `{"ok": true, "confirmed": true, "message": "Paused benchy.gcode."}`. A timeout after sending is
   `"sent, but not confirmed"` — **never** "done" — and the request is not sent again.

A refused write keeps Moonraker's own sentence ("Cannot pause. The printer is not printing"). Nothing is retried, so a
lost answer cannot pause a print twice, and a `400`/`404`/`503` is reported as the printer's own refusal.

### Status only: the server says no

`control` is one setting per widget, and it is enforced in the script, not only by hiding a button:

- every action's `args` map `control` from `config.control`, and the script refuses anything but the exact value
  `control`. `Status`, `status`, an empty value, a value with a trailing space, `1` and `allow` all refuse.
- a widget with no stored settings (a REST call without a widget id, an MCP tool call for a printer that was deleted) has
  no `control` at all, so it refuses too. **It fails closed**: unknown settings are never read as permission.
- "Status only" hides the buttons as well — the row under the tiles, the row actions of the Files page and the
  temperature and preheat controls — but the hiding is cosmetic: the refusal happens on the server whether the button was
  drawn or not. A table row's action is tested against the row alone (`rowButtons` in `DeclarativeWidget` never sees the
  screen's context), so the Files page draws **two** tables: the one with Print and Delete while control is allowed, and
  the same table without them when it is not. The gate is the table block, which the real evaluation does read with the
  screen's context.
- An action's `when` is the browser's rule only: Bosun applies it while it draws the button (`actionApplies`) and
  does **not** test it when it runs the action, so a REST call or an MCP tool can ask for `pause` on an idle printer. The
  script reads the printer and refuses; nothing in this package treats a drawn button as a permission.
- **One thing a package cannot see.** "Status only" is a setting of *one widget*. If the same printer is on two
  widgets of one dashboard, each keeps its own setting, and a package script cannot look at the other widget's settings
  (a host script runs with the parameters of the widget that ran it and no other). Two widgets for one printer therefore
  need the setting twice; the value that counts is always the one of the widget (or of the MCP call) that acts, and it is
  never taken from the caller.
- Turning it on needs `klipper.admin`, and so do the address (`moonraker_url`) and the eight preset temperatures:
  pointing a widget at another printer, or changing what "preheat" heats to, is the same kind of decision as allowing
  control. `klipper.start`, `klipper.pause`, `klipper.cancel`, `klipper.temperature`, `klipper.files`, `klipper.update`
  and `klipper.estop` are admin permissions too, so an administrator grants each of them to a person or an API key. The
  emergency stop is implied by start, pause, cancel and temperature: whoever can move the printer can stop it.

## Updates: Klipper and its add-ons

The widget shows which parts of the printer's own software are out of date and updates **one** of them at a time. It
reads Moonraker's update manager (`GET /machine/update/status`, never with `refresh`), so what it offers is exactly what
that printer reports: Klipper, Moonraker, Mainsail, Fluidd and every other add-on registered there. **Operating system
packages are not updated here** — Moonraker's own `system` component is only counted, and Bosun's updates widget on the
server installs those under its own busy check.

A check is the one thing that costs the printer CPU, so nothing refreshes by itself: the dataset is a read, and
`POST /machine/update/refresh` runs only when a person presses **Check for updates**.

Each row carries the installed version, the version available, how many commits it is behind, a state, the version a
rollback would go to, and a note. The state is one of **Up to date**, **Update available**, **Cannot update: <why>**,
**Installed differs from running** or **Updating now**. The last one is the half-done state below; the second-to-last is
its consequence, and it is shown even when it was caused outside Bosun (an update from Mainsail, a service that was
never restarted).

### An update, in order

1. **The setting first.** `control` must be exactly `control`; the same gate as every other action.
2. **Moonraker's own status** for that component: it must be behind, valid, not dirty, not corrupt and free of
   warnings, and Moonraker must not be busy. `system` is refused with its own sentence, and a name that Moonraker does
   not report is refused before anything is sent — the parameter pattern and the component list are two separate checks.
3. **The printer**: no print, no pause, no macro, heaters off, Klipper ready (a rollback may be in error or shutdown),
   and at least 500 MB free on the printer's data disk. The free space is read from the config folder's `disk_usage`.
4. **A config backup**, before anything else happens: the config root is listed, `config/bosun-backups` is created if it
   is missing, and the zip is written with `POST /server/files/zip` to `config/bosun-backups/<UTC time>.zip` — every
   file and folder of the config root **except the backup folder itself**, so the older zips never end up inside the new
   one. Then the folder is listed again: the zip has to be there with a size above zero. **No verified backup, no
   update.** The newest five zips this package wrote stay; older ones are deleted by name, one at a time, and only a
   name that matches `^\d{8}T\d{6}Z\.zip$` in exactly that folder is ever deleted.
5. **The state once more, right before the send** — a print can start while the backup runs — and then exactly one
   `POST /machine/update/upgrade` with `{"name": "<the component>"}`. The name is always sent: omitting it upgrades
   everything, so this package never builds that body. On Moonraker older than API 1.5.0 there is no `upgrade`
   endpoint; Klipper and Moonraker go through their deprecated endpoints, a client through
   `/machine/update/client?name=`, and a name with no endpoint is refused plainly.
6. **Follow it**: poll `status` until `busy` is false (15 minutes), then `/server/info` and `/printer/info` until Klipper
   is `ready` again (2 minutes). Right after an update Klipper can be `startup` for ten to twenty seconds, or the
   connection can be missing while Moonraker restarts itself; both are waited out, not reported.
7. **Say what the printer says.** The old and the new version, and the backup that was written.

Moonraker blocks its answer until the update is done, which is seconds here and minutes on a slow board. A closed
connection or a timeout after the send is **not** an error and **not** a reason to send again: the program reads the
version, `busy` and `/server/info`, and decides from those. A 5xx keeps Moonraker's own sentence, and one case needs it:
see below.

### The half-done update: new files, old process

Moonraker may update the files and then fail to restart the services — without a PolicyKit rule it answers **HTTP
500** (`Interactive authentication required`) although the files *are* installed. The old Klipper process keeps running,
so `/printer/info` still reports the old `software_version`, and the update status shows the new version as valid.

For Klipper, success therefore means all of this: the status version changed, **the running `software_version` matches
it**, `state` is `ready`, and the process is new (`process_id` changed; when either id cannot be read, the check is
skipped rather than guessed). Otherwise the answer is exactly:

> The new files are installed, but the old Klipper is still running: Moonraker is not allowed to restart services.
> Restart the Klipper service, or roll back.

Versions are compared tolerantly: `v0.13.0-0` in the status against `v0.13.0-0-g61c0c8d2e` from the running process are
the same version, and a mismatch is never claimed when one of them cannot be read.

### When Klipper is not ready afterwards

If Klipper is not `ready` a moment later, the answer quotes Klipper's own `state_message` in one line, recognises a
board firmware mismatch (`protocol error`, `Unable to connect`, `Command format mismatch`, `MCU ... must be updated`),
says which boards run which `mcu_version`, and says that a rollback is available. **Bosun never rolls back by itself.**
The board versions are also on the page, and a release jump is warned about before it happens:

### Crossing a release

An update of Klipper whose first two version numbers differ (or whose version cannot be read) can need new firmware on
the printer's boards, and flashing a board is manual — Klipper v0.14 has run on boards still on v0.13 firmware, so a jump
does not always need it, and this package does not claim that it does. It refuses, names the boards and their
`mcu_version`, and the way through is the one form on the page ("Update and accept the firmware risk", the action
`update_firmware_risk`), which sets `accept_firmware_risk`. Every other check and the backup still apply.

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

The default size is **6×5**, the largest 12×8, and each look has its own floor:

| Look | What it shows | Minimum |
| --- | --- | --- |
| **Print** (default) | one tile while the widget is short — the state as its label, the percentage as its value with the progress bar, the time left under it when there is room — and one tile per number from `md` tall: state, progress, time left, then the nozzle and the bed with their targets, and the layer (from `sm` wide and `lg` tall). A bottom line under it all, led by the file name: the time left, the nozzle, the bed, the layer, the elapsed time, the fan and the Klipper version follow in that order of importance | 4×3 |
| **Temperatures** | every heater with its target in one table — the nozzles first, then the bed, then `heater_generic` and `temperature_fan`; then every read-only sensor (`temperature_sensor`, `temperature_host`) and the filament sensors with detected/enabled, each of those two only when it has rows and only from `md` tall, so the heaters always have the room | 4×3 |
| **Compact** | one tile: the state as its label, the percentage as its value with the progress bar, the time left under it when there is room — an idle printer shows its state as the value instead | 3×2 |

### Why those floors, and why nothing is cut

A value is never clipped: a look shows **fewer** tiles at a small size rather than narrower ones. The numbers come from
the dashboard's own rules, measured on the reference grid (a 1200 px container):

- the frame's title strip (36 px) and its padding (24 px) come off a widget before anything is drawn, so a 5-row widget
  has 238 px of body, a 3-row one 114 px and a 2-row one 52 px; a tile needs about 50 px for its label and its value;
- the longest state label ("Cancelled") needs a tile of about 114 px at the smallest text, which is 3 columns;
- one tile alone therefore fits 3×2, one tile plus the bottom line 4×3, and so does a heater table with its header and
  up to three heaters. The default, 6×5, has room for one tile per number.

Sizes are the manifest's steps (12 columns); the dashboard stores half steps.

**The row of buttons** on the Print look sits under the tiles and shows only what fits the printer, the setting and the
person: **Pause** while printing, **Resume** while paused, **Cancel** while printing or paused, and **Print a file** on an
idle printer that has finished or was cancelled. Every button is an ordinary action, so the permission and the `control`
setting decide whether it is drawn, and the script refuses it either way if it is not allowed. The row is hidden below
`md` tall — at the Print look's floor of 4×3 the widget keeps the tiles and the menu, which is the same screen the row
opens (Files on one entry, Control and history on the other). That is deliberate: a row of three buttons in 114 px of
body would clip its own text, and the menu is never hidden. The emergency stop is not in the row (a stray click must not
be needed) but on the Control page, as a red notice with its own button, which the menu opens in one click.

**Emergency stop placement.** It is always drawn on the Control page while control is allowed, whatever the printer is
doing — including while Klipper is in shutdown, when the firmware restart is the useful button next to it. It is a notice
of its own rather than a section, so it is on the page without anybody opening anything, and it carries its warning and
its button on the same line.

The bottom line **drops its last pairs as the widget narrows** rather than cutting one, so the first pair — the file name,
truncated with an ellipsis — is always there, and the whole line is in its hover title. That is why the file name stays
during a print instead of disappearing when the tiles grow, which it did while it was a tile's sub-line (a tile under
160 px tall drops its sub-line).

An idle printer is calm: no 0 % bar, no empty layer tile, no empty bottom line — a cold idle printer is one state tile
(plus its temperatures on the bottom line, if it has them). Percentages have no decimals in a tile ("75 %", never
"0.2 %"). The layer is "12 / 120", so the total is never lost. A target of 0 reads "off", not "0 °C".

A "no filament" notice is one line — "No filament detected." while printing, "No filament detected. Load filament, then
resume." while paused (nothing is paused during a print, so it is not told to resume) — and it is never shown on Compact,
where it would push the state out of the only tile, nor on Temperatures, which lists the sensor itself.

## The data it shapes

One JSON object. Nothing here is a raw Moonraker answer.

| Field | Meaning |
| --- | --- |
| `available`, `notice` | whether the printer could be read at all, and a plain sentence when it could not (or when Klipper is not connected/stopped) |
| `state`, `stateLabel`, `tone` | `standby` \| `printing` \| `paused` \| `complete` \| `cancelled` \| `error` (plus `startup`, `disconnected` and `unknown`), a readable label and `success`/`warning`/`danger`/`""` |
| `klipperState` | Klipper's own `webhooks.state`: `ready` \| `startup` \| `shutdown` \| `error` \| `disconnected` |
| `message` | Klipper's own error text, trimmed; empty when there is nothing wrong |
| `filename` | the print file, when one is set |
| `progressPct`, `elapsedSec`, `remainingSec`, `remainingLabel` | the percentage (printing, paused or done), the time printed, and what is left: the slicer's `estimated_time` minus `print_duration` when that is sensible, else from the progress — and `null` (left out) early in a print instead of a wild number. `remainingLabel` is the same time as words ("2 h 10 min"), for the places a view cannot format a number |
| `layer`, `layers` | Klipper's `print_stats.info` numbers when it reports them; `layers` falls back to the slicer's `layer_count`. The current layer is not guessed from the Z position, so it is left out when Klipper does not know it |
| `extruders[]`, `nozzle` | `{name, label, temp, target, targetLabel}` for `extruder`, `extruder1`, ...; `nozzle` is the first of them. `targetLabel` is the target as a person reads it — `"200 °C"`, or `"off"` when the target is 0, so a cold heater never reads "0 °C" |
| `bed`, `heaters[]` | `bed` alone, and every heater in one list with the nozzles first: `{name, label, temp, target, targetLabel}` |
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
`progressPct`, `elapsedSec`, `remainingSec`, `remainingLabel`, `layer`, `layers`, `nozzle`, `bed`, `heaters`, `flags`,
`klipperVersion`, `moonrakerVersion`. Its `args` read the Moonraker address from the widget's own settings, so an MCP caller gets the same
answer as the screen without repeating the address. Over MCP it is the read-only tool `klipper__summary`.

## The `files` and `history` datasets

Both are read-only, both take their address from the widget's settings, and both are MCP tools
(`klipper__files`, `klipper__history`) as well as what the two pages load.

`files` walks the `gcodes` folders with `/server/files/directory?path=gcodes&extended=true`, **one request per folder
and never one per file**, and prints `available`, `notice`, `count`, `shown`, `truncated` (1 when there are more than
2000 files), `diskFreeBytes`, `diskUsedPct` and one row per file: `path` (the folder included), `name`, `printable`,
`sizeBytes`, `modified` (an ISO date, so the table can write "3h ago") and `modifiedMs`, `estimatedSec` and
`estimatedLabel` ("2h 10m"), `filamentG` and `filamentLabel` ("42.5 g"), `slicer`, `layerHeight` and `layerLabel`
("0.2 mm"), `lastPrinted` and `lastPrintedMs`. The walk reads at most 60 folders and 5 levels deep, skips hidden ones
(`.thumbs`, `.git`), and when there are more folders than that it names the rest from one `/server/files/list?root=gcodes`
without their metadata, saying so in `notice`. The disk figures come with the first folder's answer
(`disk_usage`), so no extra request is needed.

A name that is not a plain relative path under `gcodes` (a leading `/`, a `..` segment, a hidden segment, a control
character) is dropped, never shown, so a malicious entry cannot look like a file somewhere else. The answer is cut to fit
the dataset's output budget by dropping the last rows (and saying so), so it can never be truncated mid-JSON. It carries
**no printer address**: no download link is built, because a download needs the address on the client, and this package
does not hand it out.

The plain `/server/files/list` is **not** used for metadata: a real Moonraker ignores `extended` there and answers only
`path`, `size`, `modified` and `permissions`, and `/server/files/directory` names a file `filename` **without** its folder
and puts the folders in `dirs`. Reading it as `path` silently lost every file, which is why the fake Moonraker now
answers the way a real one does.

`history` reads `/server/history/list?limit=20` and prints `available`, `notice`, `count` and `jobs[]` with `file`,
`status`, `statusLabel`, `durationSec` and `durationLabel`, `started` and `startedMs`, `filamentLabel`. When Moonraker's
`history` component is off the answer says so in one sentence instead of failing.

## The two pages

**Files** (menu → "Print files", or the "Print a file" button) is a page: the count, the free space and the used
percentage at the top, then a table of up to 2000 files with **Name, Size, Changed, Print time, Filament, Slicer, Layer,
Last printed** — newest first, every column sortable, filterable over the name and the slicer, with the row actions
**Print this file** and **Delete** (Delete in bulk too, when the spec allows it). Columns drop as the page narrows (from
`sm` for Changed, `md` for the print time and the filament, `lg` for the slicer, the layer and the last printed); nothing
is clipped. A subfolder is a path in the name ("parts/bracket.gcode"). Deleting asks for the name; the file that is
printing or paused is refused by the script.

**Updates** (menu → "Updates") is a page: the count of components that can be updated, how many there are, when the
status was last read, the boards and their firmware, then a table with **Name, Installed, Available, Behind, State,
Firmware, Roll back to, Note** and the row actions **Update** and **Roll back**, the "Check for updates" button, the form
that accepts a firmware risk, and the config backups this package wrote. A warning block appears when Klipper would cross
a release, and another when the printer is printing or Moonraker is already updating. The job's progress and its last
result are the screen's own progress bar. While the widget is "Status only" the page still shows the table — the same
table without the row buttons, because a row action's `when` is evaluated against the row alone (`canUpdate`,
`canRollback`) and the table block carries the `config.control` condition. Nothing is refreshed by itself.

**Control** (menu → "Control and history") is a page: the tiles (state, progress with its bar, time left, layer, both
temperatures with their target), the heater table, the print buttons (Pause/Resume, Cancel, Print a file), the
**emergency stop as a red notice with its own button** — not a section somebody has to open first — a form that sets one
heater's target, a form with the four presets and "all heaters off", the firmware restart, and the last twenty prints with
their result as a badge and their duration. While the widget is "Status only" the page says so in one sentence at the top
and draws none of the controls — only the temperatures and the history, which change nothing.

## Files

| File | What it is |
| --- | --- |
| `scripts/status.sh` | the data script: checks for `python3`, runs the reader in `status` mode |
| `scripts/summary.sh` | the dataset script: the same reader in `summary` mode |
| `scripts/guard.sh` | the busy check: the same reader in `guard` mode, one JSON line |
| `scripts/files.sh` | the dataset behind the Files page: the reader in `files` mode |
| `scripts/history.sh` | the dataset behind the Control page: the reader in `history` mode |
| `scripts/start.sh` | the `start` action: `/printer/print/start` with a listed file |
| `scripts/command.sh` | `pause`, `resume`, `cancel`, `emergency_stop` and `firmware_restart`: one fixed endpoint each |
| `scripts/temperature.sh` | `set_temperature` and `heaters_off` |
| `scripts/preheat.sh` | `preheat`: the first nozzle and the bed, from the widget's own presets |
| `scripts/delete_file.sh` | the `delete_file` action |
| `scripts/updates.sh` | the dataset behind the Updates page: the update program in `updates` mode |
| `scripts/check_updates.sh` | the `check_updates` action: one refresh, then what Moonraker found |
| `scripts/update_component.sh` | the `update_component` and `update_firmware_risk` actions: checks, backup, one send |
| `scripts/rollback_component.sh` | the `rollback_component` action: the same path back to the earlier version |
| `scripts/lib/moonraker.sh` | the reader itself, a Python program (standard library only) in a heredoc, prepended to the scripts by `include` |
| `scripts/lib/moonraker-control.sh` | the gate and the writes: the same reader, then one validated request, then the poll |
| `scripts/lib/moonraker-update.sh` | the update manager: the status, the boards, the config backup, one send, the follow-up, and the dataset |

The reader is one program in one place so the data script, the datasets and the actions cannot drift apart: the control
program is prepended *after* the reader and reuses its parsing, its caps and its sentences. Neither needs a file on the
host: they travel with the script text.

## What was not tested

- **No real update was run.** Every update path has been exercised against the fake printer in
  `src/lib/widgets/klipper-updates.test.ts` — a blocking upgrade, a closed connection while Moonraker restarts, `busy`,
  a 503 during a print, a failed update, Klipper not ready afterwards, a board firmware mismatch and the half-done case
  where the 500 comes back and the old process keeps running — but **no component has been updated on a real printer**,
  and no real Klipper has been left half done by this widget. `Live test: pending (not started)`.
- **The service restart was never seen.** The half-done detection is built from one real observation (Klipper v0.13 to
  v0.14 on a printer whose Moonraker has no PolicyKit rule); a printer where Moonraker *may* restart the services is
  covered only by the fake's "update and restart" path.
- **The backups are never restored here.** The zip is checked for existence and size on the printer; nobody has
  unpacked one and rolled a printer back with it. `config/bosun-backups` is created when it is missing, but a Moonraker
  that refuses the folder (permissions on `config/`) was not tried on real hardware.
- **The 15 + 2 minute waits** are tested with the same program at a shortened budget (`BOSUN_KLIPPER_*` environment
  variables, which Bosun never sets); a slow board that takes four minutes to update was not part of the tests.
- **The free-space threshold** (500 MB) is read from the config folder's own `disk_usage`; a printer that reports no
  disk usage at all refuses, and that path is tested, but a full disk was never produced for real.
- **No live printer.** The control program has been run against the fake Moonraker in
  `src/lib/widgets/klipper-package.test.ts` for every action, every state and every refusal, and the reader against two
  real printers (Klipper v0.13, Moonraker v0.10) before this version; **no action has been sent to a real printer**.
  `Live test: pending (not started)`.
- **Not installed through Bosun's package store.** The install path, the permission prompts and the MCP tools are
  covered by the spec validators and by running the scripts, not by an installation on a live Bosun.
- **Not seen in a browser.** The two pages and the button row are checked against the real spec validator, the real
  condition code and the real layout rules (`toGridSize`, `fitsBox`, `actionApplies`), including the floor of each look;
  nobody has looked at them on a dashboard yet. In particular the editor forms on the Control page (a number field and
  a select) have not been typed into.
- **Uploading and downloading are not part of the widget.** An `upload` or a `download` action is a stream, and a
  stream action has no `variants` in the spec, so its address would have to come from the caller — exactly what this
  package refuses. Upload a file with Mainsail, Fluidd or KlipperScreen. Deleting several files **is** there (`bulk` on
  the Files table): Bosun sends one `delete_file` run per selected file, each checked against the printer's own list, so a
  name that is not listed refuses on its own and the others still go.
- **Subfolders on a real printer.** The folder walk is tested against the fake Moonraker (which now answers the way a
  real one does: `filename`, `dirs`, `disk_usage`) with nested folders, hidden folders, a folder 6 levels down and 61
  folders. No real printer with a deep tree was read, so the 60-folder and 5-level limits are untested in practice, and so
  is the fallback that names the folders the walk did not reach.
- **A pause during a heat-up.** The fake printer hangs the write and never changes state, which is what Klipper looks
  like while it waits on `M109`/`M190`; a real printer that finishes the step in the middle of Bosun's short poll was not
  seen. The 3-second write timeout and the 6-second poll after it are the same numbers the live test would have to
  confirm.
- **A real Moonraker's exact answers** for the writes: the fake answers in Moonraker's shape (`{"result": ...}`, `400`
  for a refused action, `503` while Klipper is not connected, `404` for a missing file) and the errors were checked
  against Moonraker's own API documentation, not observed. A Moonraker with `[authorization]` enabled answers `401` to
  every one of these calls; that is reported as the printer's own sentence, untested end to end.
- **`max_temp` and the heater names** come from whatever the printer's `configfile` reports; printers with only a bed, or
  with several `heater_generic` heaters, are covered by the tests with made-up objects, not by real hardware.
- **The poll's 20 s window** is tested with a printer that reaches the state at once and with one that never does; a
  printer that takes 15 s to pause was not part of the tests. Nothing is re-sent, which the tests do check.
- **One printer family only**: the two printers above, plus the fake. Moonraker versions older than v0.10 and a Klipper
  in `startup` for a long time are unverified.
- `https` with a self-signed certificate: the reader uses the system certificate store and refuses an unknown one. A host
  without `python3` (the wrapper's message) and Windows (the widget is Linux-only) are untested too.
