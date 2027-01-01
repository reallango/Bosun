# Widget packages

Each folder here is one package that Bosun can offer under **Settings → Widgets** (Available).
Bosun reads this folder from the built-in repository (`reallango/Bosun`) on the selected channel: **Stable** follows
`main` and **Dev** follows `dev`. Settings → Widgets can also add other GitHub repositories, each with its own
package folder and Stable/Dev branches; a package installed from one repository is not silently replaced by a package
with the same id from another one. A public repository needs nothing else. A private one needs an optional access token
(a fine-grained token with read-only Contents access to that repository is enough), stored encrypted and never shown
again; see [Creating your own widget](../docs/create-your-own-widget.md#10-packaging-install-and-repositories).

A widget's platform ids come from the installed OS packages. To add a new operating system, see
[Creating an OS package](../docs/create-an-os-package.md).

A package folder is named after its package id and contains:

- `manifest.json` (required), see `_template/manifest.json`
- optional text files (JSON, Markdown, ...) next to it, up to two folders deep

Rules the manifest is checked against (a package that fails is listed as "skipped"):

- `schema` is `1`; `id` is 2-40 characters of `a-z`, `0-9`, `_`, starts with a letter, and equals the folder name.
- `version` is `major.minor.patch` (for example `0.0.1`). A higher version shows as an upgrade.
- `widgets` lists 1-10 widget types. Their fields are the ones on the Custom Widgets page
  (`display_name`, `description`, `icon`, `category`, `default_size`, `min_size`, `max_size`, `phone_height`,
  `refresh_interval`, `supports`, `supports_linux`, `supports_windows`, `config_schema`). `supports` is the level 26
  platform list: ids (`["linux", "windows"]`) or family selectors (`"family:posix"`, `"family:powershell"`, any OS package of that family, for widgets that only read collector sections); `supports_linux` / `supports_windows` are its old aliases. The bundled widgets all declare `supports` (and so need API 26). An optional
  `spec` object holds the declarative definition interpreted by the widget runtime.
- `permissions` lists the permissions the package adds. Ids must start with `<package id>.`, and a package may
  not imply a built-in high-risk permission. `defaultLevel` is `viewer` (everybody, including Read only), `operator`, `admin` or `explicit` (no access level holds it, not even Full access: only an explicit grant does).
- A package cannot use the id or widget type of a System widget (only the SSH Terminal is one now).
- `requires` (optional) names the widget API level the package needs: `{ "api": 3 }`. See
  [Widget API level](#widget-api-level).
- Folders starting with `_` are ignored (templates).

A package can also be exported from Settings → Widgets as a zip and imported on another Bosun
(`manifest.json` at the top of the zip, or inside one folder).

## Widget API level

Bosun has no semantic version number: an image is a git commit. A package that uses a newer spec key therefore says
which widget API level it needs:

```jsonc
"requires": { "api": 3 }
```

`requires` is optional; a package without it needs level 1. Bosun refuses a package whose level is higher than its
own on install, on upgrade from GitHub, on import from a file, and in the list of available packages, with
"This widget needs a newer Bosun (widget API level N; this Bosun has M). Update Bosun first." A package that needs a
newer Bosun is still listed under Available (so the reason is visible) but cannot be installed or upgraded.
`GET /api/health` reports the level as `widget_api_level`.

Nodes in a cluster share one database, so a package version one node installs is read by every node at once. A
version whose `requires.api` is above the lowest `widget_api_level` among the cluster's voter nodes is therefore not
written yet:

- the bundled seed leaves the installed version in place, logs
  `[widgets] deferred <id> <version>: needs API <n>, cluster minimum is <m>`, and retries when a rolling update
  finishes and every few minutes on the leader;
- an install from GitHub or a zip is refused with a message naming the nodes that are behind (a node that cannot be
  reached, or an old build without the field, counts as behind; a node that left the cluster is not in the voter
  list);
- the "update available" notice is not raised for it.

A node can still end up below an installed package's level, for example one restored from an old backup. Its widgets
then show "This widget needs a newer Bosun on this node (API level N; this node has M). Finish updating the cluster."
instead of "Unknown widget type", and the package's MCP tools are replaced by one tool that returns the same message
until the node is updated.

| Level | What it added |
| --- | --- |
| 1 | The original spec: `data` (snapshot and command sources), `view` (list, table, fields, text), `actions` (command and terminal), `metrics`, data filters, the unavailable notice, fields and gauges, and the formats. |
| 2 | Spec version 2 as it was before the additions below: `scripts` and package secrets, `state`, `lookups`, script actions with variants and jobs, `layout` views and editor blocks, screens, datasets, menu entries, multi-line text parameters, and stack import (`stacks` without its later keys); also `resources` on data and `target` on actions. |
| 3 | `stacks.retag`, `stacks.deployLater` and `stacks.deployPrivilegedLater` (which replaced the earlier `stacks.startLater`), `setup`, and the widget-size keys `hideBelow`, `row.inline` and `row.subtitleHideBelow`. |
| 4 | `bulk` on table views, the `stat` block, and the Manage-page keys of the earlier work: tab `count`, `open: "dialog"` on forms and editors, column `sort`, view `defaultSort`, and view `open` for row details. |
| 5 | `schedules`: the runs a package offers under Settings → Schedules. |
| 6 | Up to 64 actions per widget (40 before). |
| 7 | `looks` (and the "Look" choice Bosun adds to the widget's settings), `trend` on stat tiles and fields, the stat tile keys `bar`, `unit` and `thresholds`, and the `gauges` block. |
| 8 | The bounded sizing keys: `size`, `minItemWidth` and `columns` on `stat` and `gauges`, `thickness` on gauges, `emphasis` and `decimals` on their items, and the widget-level `density`. A `%` value (and the `percent` format) now shows at most one decimal and a whole number from 100 up. |
| 9 | `before` on an action variant: a package script that runs first, and the action does not run when it fails (used to take a backup before an update); and `target.byKind` on actions and datasets (a target whose kind comes from one of its parameters, so one action can act on a container or a stack), with `"byKind"` as a schedule target. |
| 10 | The `meters` block (a compact bar or small ring per row of a data list), `count` and `format` on a stat tile, `format` on a ring gauge, the `rate` value format on fields, tables, tiles and gauges, and dotted data keys (a metric named `cpu.usage` is reached as `{data.metrics.cpu.usage}`). |
| 11 | Per-look sizes (`min_size` and `default_size` on `looks.options`), `when` and `alternatives` on `stat` and `gauges` items and `when` on `meters` rows, the `info` block and the `footer` key on `stat` and `gauges`, `layout` on `meters`, and `count` in conditions. |
| 12 | Package `credentials` (see below): credential kinds with public and secret fields, a per-package screen block, the credential routes and MCP tools, and `BOSUN_CRED_*` environment variables for the scripts that declare a use. |
| 13 | A `gauges` block that draws one ring per row of a data list (`path` with `item` and `empty`), `format` on the `label value` pairs of an `info` block or a block\'s `footer`, and a per-look `min_size`/`default_size` that may exceed the widget\'s default size (up to its `max_size`), so a look such as a per-core grid can ask for the room it needs. |
| 14 | The easier editor: `tabs` on an `editor` block with a `tab` on its fields (grouped sections with a badge of how many fields are set, a picker on a phone, and a jump to the tab of the first problem), `validate` (memory, cpus, port, duration, number, yaml) on a field or a rows column, `default`, `suggest`, `defaultFrom`, `elevated`, `bulk: "env"`, `templates` on a text area, `advanced` and `custom` on a rows column, `conflict` on a rows field (a host port another container publishes), `onlyWhenElevated` on a submit (a plain submit always stays), `elevated` rules that follow a script's own risk classification, and `review` (the command the settings become, or the text of a field) as a last tab. |
| 15 | `reachability` on a widget (`{ "check", "start", "stop", "target": "container" }`): Bosun's cluster leader runs the `check` dataset for each container someone gated and calls `stop` / `start` when its URL stops or starts answering (see the README, "Run a container only while a URL answers"). |
| 16 | A `gates` layout block (`{ "type": "gates" }`, optional `empty`): the container gates of the screen's server and this widget type, with enable, delete, edit, Run as me and the empty hint. It needs the widget's `reachability` block, and opens gates on the Manage page instead of a Bosun settings page. |
| 17 | Alternative minimum footprints: `min_sizes` on a widget or on `looks.options` (`[{ "w": 6, "h": 4 }, { "w": 3, "h": 7 }]`, 1-4 shapes). A size is allowed when it reaches one shape in both dimensions, so a widget can be wide and short or narrow and tall. `min_size` remains shorthand for one shape; `min_size` and `min_sizes` cannot both be set on the same object. Also `layout: "columns"` on a `meters` block: one horizontal line per item in as many 8rem columns as fit, with the row pitch shrinking the font, bar and gap before it scrolls. A package that uses either sets `requires.api` to 17. |
| 18 | A `terminal` layout block: an interactive shell view for one target of a terminal action. `{ "type": "terminal", "action": "shell", "path": "data", "only": { "field": "state", "equals": "running" }, "label": "{name}", "detail": "{image}", "empty": "No running containers" }`. It reuses that action's command, target field and `refPattern` (the server signs and checks it exactly as for the action's own button) and its `terminal.session` prefix; the browser keeps the live shell under `<terminal.session>:<serverId>:<target>` so it survives leaving the page. A package that uses it sets `requires.api` to 18. Also manifest sizes (`min_size`, `min_sizes`, `default_size`) may use half steps such as `3.5`, which an older Bosun rejects; a package that uses them sets `requires.api` to 18. |
| 19 | `join` on a table view: each row of the table also gets the matching row of another list of the context (usually a screen dataset), under a name the columns, `when` conditions, filters, sorts and action parameters can read. `{ "join": { "path": "datasets.updates", "on": { "name": "container" }, "as": "update" } }` matches a container row whose `name` equals the update row's `container` and makes `{update.update}`, `{update.note}` and `{ "field": "update.update_available", "equals": true }` available. A base row without a match keeps its own fields. While the other list is still loading (or has failed) the table shows its base rows, the joined cells show "Checking…" (or "—" on failure), and conditions on the joined fields are false. A joined dataset does not hold back the screen's first paint. A `badge` column can map its text to a tone (`"tones": { "available": "warning", "up to date": "success" }`), and an action can name datasets to drop after it succeeds (`"invalidates": ["updates"]`). This level also adds `include` on a script: package files whose text is prepended to the script before it runs, so a block shared by several scripts lives in one file (see [Included script fragments](#included-script-fragments)). The Docker package uses both: `runtime: "registry"` on a state probe or dataset runs a script that takes no registry parameters (the host lists only what Docker knows locally) and Bosun asks the registry itself; a script action with that runtime runs the "Test login" check inside Bosun. A package that uses any of these sets `requires.api` to 19. Also the `power` action kind: `{ "id": "restart_now", "label": "Restart now", "kind": "power", "power": "restart", "confirm": {...}, "when": {...} }` runs Bosun's built-in server restart through the same permission (`power.restart`), confirmation, rate limit, sudo check and audit log as the server power menu. Its `when` hides the button in a `buttons` block. It takes no command, variants or parameters, and a package cannot set its permission. |
| 20 | `when` on a package `data` source and on a `state` probe: the condition (the same language as an action's `when`) reads `config.` and `server.` and is evaluated per widget instance. When it is false the poller runs nothing on the host and stores an explicit "not collected" result, so the widget shows its empty state instead of waiting; a block can test `{ "field": "collect.notCollected", "equals": true }`. A block's `path` may also read `config.`, `state.`, `server.`, `lookups.` or `collect.` (not just the widget's data). `stores: "config"` on a script action saves fields of its JSON output into the settings of the widget instance it ran from: `"stores": "config", "configMap": { "vm.scanned_at": "scanned_at", "vm.backends": "backends" }` writes only those keys (dotted identifiers), refuses keys an editor declares with `mask: "secret-names"`, and on success drops that widget's cached data and asks the poller to collect again. It needs a `widgetId` (an action run from a widget) and works for `job: true` actions too, on job completion. A package that uses any of these sets `requires.api` to 20. |
| 21 | The `display` action kind: a package script prints a remote display endpoint (`protocol=vnc`, `host=127.0.0.1`, `port=N`, optional `password`, `name`, `warning`). Core creates a short-lived, user-bound session, serves the console page at `/display/<sessionId>`, bridges its WebSocket to the host through Bosun's SSH connection (no new port), and exposes `display_screenshot`, `display_click`, `display_move`, `display_scroll`, `display_type` and `display_key` over MCP. A package that uses it sets `requires.api` to 21. |
| 22 | A display action with `screenshot` and `input` naming package scripts (or `display.type: "snapshot"`): a provider without VNC. Core polls the screenshot script for an RGB565 frame and sends input through the input script, while the same page and the same six MCP tools keep working. The page maps clicks and keys to guest coordinates, and the MCP tools scale coordinates from a downscaled screenshot back to the guest size. A package that uses it sets `requires.api` to 22. |
| 23 | `hash` on a `string` or `text` script parameter: `"hash": "sha512-crypt"` turns the validated value into its `$6$...` SHA-512 crypt hash in core, before the script is invoked, so a password never reaches the host command line, the job log or the script (a package uses it to put a cloud-init `passwd:` hash on the host). An empty value stays empty, and a value that is already a `$6$` hash is not hashed again. A package that uses it sets `requires.api` to 23. |
| 24 | `followUp` on a script action: the name of a synchronous script action with the same permission, run over a new connection after the first succeeds (used for confirm-or-roll-back host network changes; a script prints `PENDING <token> <confirm_sec>` before the risky step). It cannot chain, name itself, target a job, or name an action with another permission. A package that uses it sets `requires.api` to 24. |
| 25 | `hideBelowHeight` (`sm`/`md`/`lg`) on a layout block, a `kv` field, a `stat` tile or a ring of a `gauges` block (a tile or ring also takes `hideBelow` for the width); a layout block also takes `showBelowHeight` (the reverse: shown only while the body is shorter than that class, for a one-line stand-in): hidden while the widget body is shorter than that height class (`xs` under 90 px, `sm` under 150, `md` under 240, `lg` above, measured on the content box like the width classes). Use it to drop the secondary lines of a short tile instead of letting the main content clip. A package that uses it sets `requires.api` to 25. |
| 26 | Platform ids in the spec: `files` on a script (`{ "ubuntu": "scripts/x.sh" }`, the general form of `linux` / `windows`), `commands` on an action or data source (`{ "ubuntu": "..." }`, the general form of `command` / `windowsCommand`), `supports` on a widget entry (`["linux", "windows"]`, the general form of `supports_linux` / `supports_windows`), and `server.family` (`posix` / `powershell`) in a `when`. The old keys stay aliases forever and are normalised into the new form when the spec is parsed. The file extension follows the platform's family: `.sh` for posix, `.ps1` for powershell; an id with no installed OS package may use either at validation time and is checked again when it runs. A platform id with no file is not available there (`PLATFORM_UNSUPPORTED`, "This widget is not available on <name> hosts"), and a Linux file is never used for another id. A package that uses any of these keys, or a platform id other than `linux` / `windows`, sets `requires.api` to 26. |
| 27 | `expand` on a `meters` block (`bar` shape, `rows` layout), on a `gauges` block that names a list (`path` + `item`) and on a `table` view: `"expand": { "path": "children", "item": { "label": "{filesystem}", "sub": "{mountPoint}", "value": "{usagePercent}", "unit": "%" } }`. A row that has a list at `path` (the datasets of a ZFS pool) gets a chevron that shows that list under it, in a scrollable box (one list at a time under the rings of a `gauges` block); a row without one gets no chevron. `item` is a meters row template. A package that uses it sets `requires.api` to 27. |
| 28 | `input: "catalog"` on an editor field, with `catalog` naming a core catalogue (today only `app-sources`): the form shows a search box over that catalogue (`/api/app-sources`, public lists such as Unraid's Community Apps) and picking an entry fills the form from the answer's `fill`, the same shape a button's tool uses. It carries no value of its own and is never sent. A package that uses it sets `requires.api` to 28. |
| 29 | `args` on a dataset: `"args": { "backends": "config.vm.usable_csv", "access": "config.vm.access" }` fills a script parameter the caller left out from the stored settings of the first widget instance of that type on the server, so the MCP tools and the REST dataset route return the same rows as the screens. An explicit argument always wins, a missing setting falls back to the script's default, and a stored value that fails validation is ignored. Only `config.<dotted path>` is read. A package that uses it sets `requires.api` to 29. |
| 30 | `icon` and `link` on a list `row`: `"icon": "{icon}"` is a template that must resolve to an http(s) image URL, drawn as a 20px rounded image before the title (lazy, no referrer, hidden when it fails); `"link": { "url": "{webui}", "label": "Open WebUI" }` adds an external-link button that opens the URL in a new tab. Only http(s) URLs are rendered: `javascript:`, `data:`, userinfo, unresolved placeholders and anything else render nothing. `[IP]` in a link URL becomes the server's configured address and `[PORT:n]` the host port published for container port n, read from the row's `ports` field; an unpublished port leaves the link out. A package that uses either key sets `requires.api` to 30. Also The `download` and `upload` action kinds: a package script's stdout is the response body (download) or the request body is its stdin (upload), served by `/api/servers/<serverId>/widget-streams/<widgetType>/<actionId>` through the same authentication, permission, scope, parameter validation, rate limit and audit path as an action. Audit records the action and the size, never the content. An aborted request kills the remote process group. Also the generic `files` layout block: a hierarchical browser with breadcrumbs, sidebar places (including bookmarks and recent folders), selection, clipboard, drag-and-drop, sorting, hidden files, list/grid looks, a preview/details side sheet (`previewStream`, `archiveList`), an optional `terminal` action, and `args`/`settings`/`elevated` wiring to the package's own datasets and actions; core has no file-specific operations. A stream action may set `stream.disposition: "inline"` and `stream.csp` for a sandboxed image/PDF preview; downloads stay attachments. A string parameter may set `allowControl: true` with an explicit `pattern` for a path that can contain a newline; NUL is still refused. A dataset may set `maxOutputKb` (1-8192; default 256) when it must carry many rows; the script is told the cap in `BOSUN_MAX_OUTPUT_BYTES` so it can stop before the JSON is clipped. A package that uses any of these sets `requires.api` to 30. |
| 31 | The `boot` mapping on a `files` layout block and `defaultLevel: "explicit"` on a package permission. `boot` names the widget setting and the read-only dataset/action variants used for the Unraid flash drive (`{ "setting": "bootAccess", "list": "list_boot", "info": "info_boot", "preview": "preview_boot", "download": "download_boot" }`); the UI offers Flash (/boot) only when the setting is true and the caller holds the permission, and core still checks both on every dataset and action. `explicit` means no access level holds the permission, not even Full access: it needs a permission group grant or an approved access request. A package that uses either sets `requires.api` to 31. |
| 32 | The `post` step on a script or upload action. `{ "script": "...", "as": "service", "settings": ["..."], "when": ... }` runs one more package script after a successful action as the service account, with those widget settings read server-side (never from the request) and the destination paths the action reported in its `touched` result array; a post failure is a warning on a successful action, never a failed write. A package that uses it sets `requires.api` to 32. |
| 33 | Windows stream actions and per-platform parameter patterns. A stream action's script may ship a `.ps1` file (or both `.sh` and `.ps1`); on Windows the script travels on stdin before the body (`$in` / `$out` are handle-backed streams, `$env:BOSUN_STREAM_SIZE` is the declared upload size, and an abort looks like EOF so the script must check the size). A string parameter's `pattern` may be a map keyed by a platform id, `posix` / `powershell` or `default` (looked up by exact id, then family, then `default`). The view context exposes `platform.id` and `platform.family` (`posix` / `powershell`) for `when`. A package that uses any of these sets `requires.api` to 33. |
| 34 | Own mode and the ownership scan. `own` on a script action (`{ "permission": "docker.own" }`) lets a caller who does not hold the action's permission but does hold `own.permission` run it with `BOSUN_OWN_PRINCIPAL` set to their own id, so the package's scripts restrict it to the objects that carry that person's label; `stamp` passes the caller's id and the instance label to a script that does not run in own mode, and `dismiss` clears one row of the ownership suggestion. `ownership` on the widget (`{ "scan": "<script>" }`) is a read-only scan the poller runs so core can report which objects a package owns (see [Ownership](docker-own-resources.md)). A package that uses any of these sets `requires.api` to 34. |
| 35 | The busy guard. `guard` on a widget (`{ "script": "<script>", "args": { "target": "config.target" }, "when": ..., "timeoutSec": 5 }`) names a read-only script that prints one JSON object `{ "busy": true, "reason": "...", "label": "..." }`; `disruptive: true` on a script or command action makes Bosun ask every active guard of the server, in parallel, immediately before the action (or the restart) runs, and refuse with `HOST_BUSY` / `HOST_BUSY_UNKNOWN` while one says the host is busy or cannot tell. The guard script is asked with no caller input: every parameter comes from `args` (a `config.` setting of the widget instance) or its own default. A package that uses either key sets `requires.api` to 35. |
| 36 | The camera. `camera` on a widget (`{ "script": "<script>", "args": { "url": "config.url" }, "permission": "my.camera", "when": ..., "record": { "when": { "field": "data.flags.busy", "equals": 1 }, "everySec": ..., "keepEverySec": ..., "keepDays": ..., "maxMb": ... }, "status": "<dataset>" }`) names one long-running read-only script that Bosun starts once per camera (not once per picture). It writes frames to stdout as `BOSUN-FRAME <byte length> <image/jpeg|image/png|image/webp>` followed by exactly that many bytes, and Bosun supplies `BOSUN_PARAM_interval_ms` and `BOSUN_PARAM_count` (`0` = until stopped), so a text error or a wrong length is dropped instead of reaching a screen. Bosun checks the camera's permission on every request, shows the stream live (one host process per camera on each node, shared by every viewer, stopped ten seconds after the last one leaves, at most two frames a second, eight viewers, fifteen minutes per connection, a slow viewer skips frames), records while `record.when` holds over the widget's stored data, keeps the newest picture plus one every `keepEverySec` for `keepDays` / `maxMb` under its own data volume (never in the database, never on the host, mode 0600, cleaned up by age and size), and offers the pictures to an agent through the read-only MCP tool `<type>__camera_picture` (newest, `fresh`, or the kept picture nearest `at`, with the time, the age and the `status` dataset's answer; a picture older than two minutes is marked as old, one over 1 MB is refused instead of attached, and text inside a picture is untrusted). The `camera` layout block shows it (`mode: "live"` or `"latest"`, `history: true` for the strip of kept pictures) in a widget view and in a screen. Also a small lazy-loaded `image` on a list `row` or a table column, taken from one of the package's `download` actions whose `stream.type` is an image type, with the action's own permission checked. Also `stream.args` on an `upload` or `download` action (`"stream": { "script": "put", "args": { "base_url": "config.base_url" } }`): script parameters filled from the stored settings of the widget named by `widget_id`, which the caller cannot send and without which the request is refused; and `lockedArgs` on a dataset (`"lockedArgs": ["base_url"]`, names of its `args`), which a caller may no longer send. A package that uses any of these sets `requires.api` to 36. |

New spec keys that an older Bosun cannot honour raise the level in `src/lib/widgets/api-level.ts`; keys an older
Bosun can safely ignore (because it renders the widget sensibly without them) do not.

### Included script fragments

A script may list package files that Bosun prepends to its text before the script is sent to a host. Every script on a
platform declares its own list; level 26 keys the list by platform id, and `linux` / `windows` remain the same keys:

```jsonc
"scripts": {
  "backup": {
    "as": "service",
    "files": { "linux": "scripts/backup.sh" },
    "include": { "linux": ["scripts/lib/restic_runner.sh", "scripts/lib/registry_login.sh"] },
    "params": {}
  }
}
```

Rules (validated with the manifest and its files):

- paths are package-relative, never absolute and never contain `.` or `..`;
- a posix-family list holds `.sh` files and a powershell-family list `.ps1` files, and the script must exist on that platform;
- at most 8 files per platform, each listed once;
- every included file must be shipped with the package and must not be empty;
- includes do not nest: an included file may not be a script that has its own `include`.

The files are inserted in the listed order, right after the script's shebang (or after its first comment line when it has
no shebang). The composed text is exactly what is sent over SSH, so secrets and credentials are redacted from its output
as usual. Export, import, the install review and the content hash all include the fragment files.

## Widget specs

A widget's optional `spec` makes it a *declarative* widget: Bosun renders it and runs its actions, with no
code in the package. It has four parts (see `src/lib/widgets/runtime/spec.ts` for the exact rules; a package
whose spec breaks them is rejected):

```jsonc
"spec": {
  "version": 1,
  "data": {                       // where the widget's rows come from
    "source": "command",          // "snapshot" (a poller section) or "command"
    "as": "service",              // command only: "service" (privileged account) or "shell" (non-admin account)
    "command": "docker ps -a --format '{{json .}}'",
    "windowsCommand": "...",      // optional; without it a command-based widget is not available on Windows
    // level 26: "commands": { "linux": "...", "windows": "...", "ubuntu": "..." } (the two old fields are aliases)
    "parse": "jsonlines",         // json | jsonlines | lines | text
    "map": { "name": "Names" },   // add fields: new name <- source field
    "path": "items",              // select a field of the parsed data
    "cacheSec": 10, "timeoutSec": 20,
    "permission": "my_package.view"   // required: who can see the widget and its data
  },
  "view": {
    "type": "list",               // list | table | text
    "summary": [{ "label": "running", "where": { "field": "state", "equals": "running" } }, { "label": "total" }],
    "filter": { "fields": ["name", "image"] },
    "toggles": [{ "key": "stopped", "label": "stopped", "default": true, "hideWhen": { "field": "state", "notEquals": "running" } }],
    "row": { "dot": { "field": "state", "colors": { "running": "green" } }, "title": "{name}", "subtitle": "{image}", "actions": ["restart"] }
  },
  "actions": [{
    "id": "restart", "label": "Restart", "icon": "rotate-cw",
    "permission": "my_package.control",   // required, and must be one the package declares
    "as": "service",
    "command": "docker restart {{name}}", // {{name}}: a declared parameter; Bosun quotes the value, do not add quotes
    "params": { "name": { "type": "string", "pattern": "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$", "from": "name" } },
    "when": { "field": "state", "equals": "running" },
    "confirm": { "title": "Restart {name}?", "destructive": true },
    "result": "toast", "after": "refresh"
  }]
}
```

Rules that keep a package from becoming a way to run arbitrary commands:

- `data.permission` is required, and every action names a permission the package declares, so nothing can be seen or run until an admin grants it. (The one exception is a `power` action: its permission is fixed by Bosun to `power.restart` or `power.shutdown`, so a package cannot weaken it.)
- A widget is hidden from dashboards, the Add Widget picker and the API for anyone who does not hold its data permission for that server (or whose group denies it).
- A command may only use `{{placeholders}}` for parameters the action declares. A string parameter needs an anchored
  `pattern` or a fixed list of `values`; a number needs `min` and `max`. Values are validated, then inserted as one quoted word.
- `as` is explicit on every command. `shell` is the non-admin account (no sudo, no Docker).
- **After a successful action**, `"after": "refresh"` asks the poller to collect the widget's data again. `"invalidates":
  ["updates"]` also drops the cached and stored results of those datasets (which must be datasets of the package), so the
  next refresh runs a slow check again instead of showing its `cacheSec`-old answer. It applies to a finished job too.
- Installing shows the admin every command, the account and the permissions, and asks for confirmation.
- **Terminal actions** (`"terminal": { "ref": "<row field>", "refPattern": "...", "command": "docker exec -it {{ref}} sh", "check": "<script>" }`) add a shell button that opens a terminal running that command on the host. The terminal asks for the person's own login and is only available to Full access users, in addition to the permission the action names. Over the API the same action, `POST /api/servers/:serverId/widget-actions/:widgetType/:actionId` with `{ "ref": "name" }`, returns a single-use token for an API terminal, for API keys holding the action's permission. The optional `check` script decides whether an API key may have the shell (it prints `ERROR: reason` to refuse, and `REF <exact target>` to pin what the shell opens); the Docker package uses it to refuse containers that can reach the host.
- **Power actions** (`"kind": "power", "power": "restart"`, level 19) run Bosun's built-in server restart (or `shutdown`) instead of a package script. They have no command, variants or parameters, and must ask for confirmation. Their permission is fixed to `power.restart`/`power.shutdown`: the server checks it, requires `confirm: true`, rate limits, detects a missing passwordless sudo and writes the same audit entry as the server power menu, so a widget cannot offer a weaker restart path. A `power` action shows the button only to people who hold that permission on the server. After a successful restart Bosun asks the poller to collect the widget's data again, so a stale "restart required" clears once the host answers.
- **Elevated options**: a package may offer a plain action and an action that also allows options that can reach the host. The two are linked by the script switch `allow_risky`: the plain action's variant runs the script with `allow_risky: "literal:false"` (or without it), and the elevated action runs the same script with the same other arguments and `allow_risky: "literal:true"`. When the plain action's script refuses with `needs elevated container options (<reasons>)`, Bosun names the elevated action and its permission in the error, and an access request for the plain action points at it too. This needs no new spec key (so no widget API level change).

Each action is also an API endpoint, `POST /api/servers/:serverId/widget-actions/:widgetType/:actionId`, with
`{ "params": {...}, "confirm": true }`, and the data is at `GET /api/servers/:serverId/widget-data/:widgetType`.
`GET /api/openapi.json` describes all of them for the packages that are installed.

## Packages installed by default

`bundled.json` lists the package ids that every Bosun image installs on start (Docker Containers, Disk Usage,
System Services, Network, OS Info, CPU/Memory, GPU Monitoring, Server Summary, Metrics History,
OS Update Check, Custom Command and Unraid). They are ordinary packages: an admin can remove them (a removed one is not
brought back at the next start, only by installing it again) and upgrade them from GitHub. A newer bundled
version replaces an older one that came from the image or from this repository — both are the same repository, so
the package's secrets are kept; a zip upload or a package from another repository is different code and needs an
explicit replacement. Widget changes are released through this GitHub channel, not through a new image: the image
workflow skips widget-only commits, so the folder here can be newer than the image that installed the package. Every bundled widget has a `<id>.view` data permission at the `viewer` level, so
Read only users keep their dashboards unless a group denies it.

Every one of them, including Ollama Status, OS Update Check, Docker Containers and Custom Command, is built only from
its manifest, scripts and declarative screen; Bosun has no code of its own for any of them. To write your own, see
[docs/create-your-own-widget.md](../docs/create-your-own-widget.md) and the example in `docs/examples/hello_host`.

## More of the spec

```jsonc
"spec": {
  "data": {
    "source": "snapshot", "section": "services",
    "also": ["metrics"],             // read more sections: the data becomes { services: ..., metrics: ... }
    "server": true,                   // ... and add the server's own details as "server"
    "filter": [{ "field": "status", "config": "filter", "all": "all", "default": "running" }],
    "unavailable": { "when": { "field": "available", "equals": false }, "message": "Docker is not available: {error}" }
  },
  "metrics": [                        // statistics tracked as history, with their own retention
    { "name": "cpu.usage", "label": "CPU usage", "unit": "%", "rawHours": 72, "rollup5mDays": 60, "rollup1hDays": 730 },
    { "name": "mypkg.running", "from": { "agg": "count", "where": { "field": "state", "equals": "running" } } }
  ],
  "view": { "type": "fields", "fields": [{ "label": "CPU", "value": "{cpu.usagePercent}", "format": "percent", "bar": "{cpu.usagePercent}" }] }
}
```

- `data.filter` keeps the rows whose `field` equals the widget setting `config` (a key of the widget's `config_schema`).
- `data.unavailable` shows a message instead of rows when the collected data matches (for example Docker is not installed).
- A dataset may fill a script parameter the caller left out from the widget's stored settings: `"args": { "backends": "config.vm.usable_csv" }` (level 29) reads the first widget instance of that type on the server, so the MCP tools and the REST dataset route return the same rows as the screens. An explicit argument wins and an invalid stored value falls back to the parameter's default.
- `data.also` and `data.server` combine several sections and the server row; templates reach them by name (`{system.prettyName}`, `{server.name}`, `{metrics.cpu.usage}`). The `metrics` section holds the latest value of every tracked number.
- In a version 2 `layout` view, the widget's data is under `data` (`{data.system.prettyName}`, `{data.metrics.cpu.usage}`); the server row is also at the top level (`{server.name}`). A data key that itself contains dots, such as a metric named `cpu.usage`, is reached by its full path: the longest key that matches wins, so `{data.metrics.cpu.usage}` reads `metrics["cpu.usage"]`.
- `metrics` lists the statistics the widget tracks. A name the built-in collectors produce (`cpu.usage`, `mem.used_pct`, `net.rx_bps`, `disk.root_used_pct`, `gpu*.util`, ...) only sets how long its history is kept. A name that starts with the package id and has `from` is computed from the widget's data on every collection (`count`, `sum`, `avg`, `min`, `max` or `first`, optionally over the rows matching `where`). `rawHours` (up to 2160), `rollup5mDays` (up to 365) and `rollup1hDays` (up to 3650) override the global retention; when several widgets name one metric the longest wins. Computed metrics are recorded for the servers that have the widget on a dashboard.
- The host snapshot also carries the newer collector fields: `cpu.cores` (`[{ "id": 0, "usagePercent": 42 }]`, snapshot only; `cpu.coreCount` is the count), `disk_io` (`readBps`, `writeBps` and per-device `devices`) with the `disk.read_bps` / `disk.write_bps` metrics, `disks[].fsType` (the filesystem type, lower case on every OS, `""` when unknown: `ext4`, `zfs`, `ntfs`), `disks[].readBps` / `writeBps` on a mount that maps to a device, and `network_headline` (`name`, `ipv4`, `state`, `macAddress`) for the interface with the default route. On Unraid only, `disks[]` rows for the merged user-share view (`fsType: "fuse.shfs"`) carry `informational: true` and a `role` (they are left out of the disk metrics), and `system.unraid_array` is `started`, `stopped` or `unknown`.
- View types: `list`, `table` (columns may use `bar`, `mb`, `duration`, `temp` formats), `fields` (labelled values, optional gauges), `text`, and `chart` (history lines of `chart.metrics`). List rows can carry `fields` too.

### Schedules

A package can offer runs under Settings → Schedules. Bosun knows nothing about Docker or backups: it runs the
dataset or action a widget declares, on the timetable a user picks, with that user's permissions.

```jsonc
"spec": {
  "schedules": [
    {
      "id": "find_findings",
      "label": "Check for updates",
      "description": "Reads the image list and warns about newer tags.",
      "run": { "dataset": "updates" },        // or { "action": "update", "params": { "service": "web" } }
      "target": "server",                      // "server" (default), "stack" or "container"
      "options": { "args": { "all": true }, "keepRuns": 200 },
      "notify": {                              // dataset runs only
        "when": { "field": "available", "equals": true },
        "title": "{count} update(s) on {server}",
        "message": "The schedule {schedule} found {count} update(s) on {server}.",
        "severity": "warning"                  // "info" (default) or "warning"
      }
    }
  ]
}
```

- `id` is the kind's stable name (lowercase letters, digits and underscores); `label` is what the dialog shows.
- `run` names exactly one dataset or one runnable action (`script` or `command`). Action parameters are fixed here or
  come from the target; Bosun never fills in action parameter defaults, so every required parameter must be present.
  A dataset script may rely on its own declared defaults.
- `target` says the schedule is for the whole server, or for one stack/container. A `stack`/`container` kind must run a
  dataset or action that declares the same `target`; the dialog asks which one. `target` defaults to `server`.
- `options.args` are the dataset script's fixed arguments; `options.params` are action parameters (they override the kind's own `run.params`). `options.keepRuns` keeps 10–1000 finished runs (default 200).
- `notify` is for dataset runs only. Bosun counts the rows matching `when` (every row when it is absent) and raises one
  bell notice when the count is above zero, at most once per schedule per day. `{count}`, `{server}` and `{schedule}` are
  available in `title` and `message`.
- Every run re-checks the creator's permission for the server (and stack/container) plus the permission of the dataset or
  action. If a user is removed or disabled, an API key is revoked or expires, or a grant is withdrawn, the schedule pauses
  and one notice explains why. Only the cluster's database leader runs schedules.

### Widget sizes

Bosun measures the room each widget has on the dashboard (its content box, not the screen) and puts it in one of four
size classes: `xs` (under 280 px wide), `sm` (under 420), `md` (under 640) and `lg`. Dialogs and full pages always count
as `lg`. The height has its own four classes (`xs` under 90 px tall, `sm` under 150, `md` under 240, `lg`), used by `hideBelowHeight` on blocks and `kv` fields (level 25). A spec can say what to drop on small widgets; older Bosun versions ignore these keys and show everything.

```jsonc
"view": {
  "type": "list",
  "filter": { "fields": ["name"], "hideBelow": "sm" },          // no filter box on an xs widget
  "toggles": [{ "key": "stopped", "label": "stopped", "hideWhen": {...}, "hideBelow": "sm" }],
  "summary": [{ "label": "total", "hideBelow": "md" }],
  "row": {
    "title": "{name}", "subtitle": "{image}", "subtitleHideBelow": "sm",
    "actions": ["logs", "shell", "restart", "stop"],
    "inline": { "xs": 0, "sm": 2, "md": 4 },                    // buttons per size; the rest go into a ⋯ menu
    "fields": [{ "label": "CPU", "value": "{cpu}", "hideBelow": "md" }]
  }
}
```

- `hideBelow` (`sm`, `md` or `lg`) works on every layout block (version 2), on `fields` items, table `columns`, `summary` entries, `filter` and `toggles`.
- `row.inline` sets how many row actions show as buttons at each size (a size it leaves out takes the nearest smaller one it names). Without it, a row shows 1 button on `xs`, 3 on `sm`, 5 on `md` and all of them on `lg`; the rest are in the row's ⋯ menu, in the order of `actions`.

The widget entry in the manifest can also say how large it may grow and how tall it should be when the dashboard
stacks widgets on a phone:

```jsonc
"widgets": [{
  "type": "my_package_widget",
  "display_name": "My widget",
  "default_size": { "w": 6, "h": 4 },
  "min_size": { "w": 4, "h": 3 },
  "max_size": { "w": 12, "h": 8 },     // optional cap, in base columns and rows
  "phone_height": 6                    // optional rows when stacked on a phone
}]
```

- `min_sizes` (level 17) lists 1-4 shapes instead of one minimum, so a widget can be wide and short or narrow and
  tall: a size is allowed when it reaches one shape in both dimensions. `min_size` and `min_sizes` cannot both be set
  on the same object, and no shape may be redundant (one reaching another in both dimensions). The dashboard uses the
  smallest width and height as its floor and snaps an invalid resize to the nearest allowed shape:

```jsonc
"min_sizes": [{ "w": 6, "h": 4 }, { "w": 3, "h": 7 }]
```

- `max_size` is scaled per breakpoint like `min_size`; the dashboard grid stops a resize at that size. Without it a
  widget may grow to the whole grid.
- `phone_height` replaces the 6-24 fine-row clamp for widgets stacked on phones, so a stat tile can ask for 2 rows and
  a chart for 8. A phone arrangement the person saved still wins. `max_size` still caps the height when both are set.
- Both keys are optional and older packages keep their old behaviour. Older Bosun versions ignore them and use their
  own limits, so a widget that sets them must still look sensible there.

### Tabs, counts and create dialogs

A `tabs` block can show how many rows a tab lists: give the tab a `count` path (a list in the screen's context, such as
`datasets.images`). The chip is left out when the path is missing or does not hold a list. Tabs answer the arrow keys and
Home/End. On a full-page screen (`kind: "page"`) the open tab is kept in the URL as `?tab=<id>`, so a reload or a shared
link opens the same tab; an unknown id opens the first tab. Dialog screens and widgets on dashboards keep it in memory.

A `form` or `editor` block can sit behind a button instead of taking the top of the tab: add `"open": "dialog"` and a
`"label"` for that button (the label is required). Its submit buttons move to the dialog footer, and a successful submit
closes it. Without `open`, the block renders inline exactly as before. `"open"` accepts only `"dialog"`.

A dialog screen (`kind: "dialog"`) shows its `editor` blocks' submit buttons in the dialog's sticky footer, so the fields
can scroll while the buttons stay in reach. On a page screen, or in a widget on a dashboard, the same editor keeps its
buttons inline. The footer appears only when the screen has an editor with a usable submit.

When a tab's `buttons` blocks and dialog forms/editors come directly before a `view`, Bosun puts them on one row above the
view (right-aligned on wide screens) instead of stacking the blocks. Every button of that toolbar has the same height,
padding and font size. At most one is solid: the first dialog-form trigger, or else the first action that is not
destructive. The rest are outlined, and an action whose `confirm.destructive` is true gets the outlined destructive look.
Widget-sized toolbars use the same rule at a smaller size.

```jsonc
"blocks": [
  { "type": "tabs", "tabs": [
    { "id": "images", "label": "Images", "count": "datasets.images", "blocks": [
      { "type": "form", "open": "dialog", "label": "Pull image", "title": "Pull an image", /* fields, submit */ },
      { "type": "buttons", "actions": ["image_prune"] },
      { "type": "view", "path": "datasets.images" /* ... */ }
    ] }
  ] }
]
```

An older Bosun ignores these keys: it shows the tabs without counts and the forms inline, and a page still opens on its
first tab.

### Sortable tables and row details

A table can sort itself, over the rows it already has (nothing is asked of the host). Give a column a `sort` naming a
raw row field: the value the column shows may be formatted, so a "1.2 GB" column sorts by `size_bytes`. Values sort
numerically when both are numbers, otherwise as case-insensitive text (ISO dates order correctly as text). Clicking a
sortable header toggles ascending and descending and shows an arrow; `aria-sort` is set on the header. `defaultSort` names
the column (by title, which must have a `sort`) and the direction the table starts in.

A table or list can open a row's details: `"open": "<screen id>"` opens that screen in a side sheet (from the right on a
desktop, full screen on a phone) with the clicked row as the screen's `context`, exactly as a row action that opens a
screen would pass it. Rows answer Enter as well as a click. Without `open`, rows are not clickable.

```jsonc
"view": {
  "type": "table",
  "defaultSort": { "column": "Size", "dir": "desc" },
  "columns": [
    { "title": "Name", "value": "{name}", "sort": "name" },
    { "title": "Size", "value": "{size}", "sort": "size_bytes" }
  ],
  "open": "image_detail"
}
```

A `badge` column can colour its text by value. `tones` maps the exact text shown to `warning`, `danger` or `success`
(the same tones a stat tile uses); text without an entry keeps the neutral grey badge, and an empty value draws no badge:

```jsonc
{ "title": "Update", "value": "{update.update}", "format": "badge",
  "tones": { "available": "warning", "up to date": "success" } }
```

At the largest size class (a full-page or dialog screen, or a wide widget) a table shows at most two row actions as icons
and puts the rest in a per-row ⋯ menu, destructive actions last and in red. A smaller table keeps showing every action,
as before. An older Bosun ignores these keys and renders the table without sorting or row details.

### Joining another list

A table can read a second list of the context (level 19) and add the matching row of it to each base row. This keeps two
datasets apart when one is slow: the Docker package lists containers from its fast `data` and joins the `updates` dataset,
which asks each registry, so the container list does not wait for that check.

```jsonc
"view": {
  "type": "table",
  "join": { "path": "datasets.updates", "on": { "name": "container" }, "as": "update" },
  "columns": [
    { "title": "Name", "value": "{name}" },
    { "title": "Update", "value": "{update.update}", "format": "badge" },
    { "title": "Note", "value": "{update.note}" }
  ],
  "filter": { "fields": ["name", "image", "update.note"] }
}
```

`on` maps a field of the base row to a field of the other list; every pair must be equal (compared as text). The first
matching row is added under `as`, so columns, `when` conditions, filter fields, `sort` fields and action parameters
(`"from": "update.stack"`) can read it. A base row without a match keeps its own fields, and conditions on the joined
fields are false for it (so an update action stays hidden).

While the joined list is loading, the table still shows its base rows: the cells that read `{as.…}` show "Checking…"
(and "—" when the list failed), and actions whose `when` reads a joined field stay hidden. A joined dataset also does not
hold back a screen's first paint; the rest of the screen shows as soon as the other datasets are there. An older Bosun
ignores `join` and renders the table without the joined fields.

### Bulk actions

A table can run a row action on several selected rows with one confirmation. Name the actions in `bulk`; every id must
also be one of `rowActions` and must be able to aim at a row (it declares a `target`, or takes a parameter `from` a row
field). On a page-size table (a full-page screen, not a widget on a dashboard) Bosun adds a checkbox column, and the
header checkbox selects every visible (filtered and sorted) row.

With rows selected, a bar above the table shows "N selected" and one button per bulk action the person may use on at least
one selected row. The action's permission is checked as for a single click, and its `when` decides which selected rows it
applies to; the others are skipped and counted. Clicking a button opens one confirmation that lists the affected rows
(the first 10, then "and N more") and uses the destructive style when `confirm.destructive` is true. Confirming sends one
request per row, in order, through the same endpoint a single row action uses, so every run is its own permission-checked
and audited request (or job). The dialog shows "3 of 5" progress; afterwards the selection clears, the table reloads, and
a toast reports how many succeeded, failed and were skipped. A bulk confirmation does not ask for `confirm.requireText`:
one row's name cannot confirm several rows. Without `bulk`, a table shows no checkboxes; an older Bosun ignores the key.

```jsonc
"view": {
  "type": "table",
  "columns": [{ "title": "Repository", "value": "{repo}" }, { "title": "Size", "value": "{size}" }],
  "rowActions": ["run_image", "image_remove"],
  "bulk": ["image_remove"]
}
```

### Stat tiles

A `stat` block is a responsive grid of number cards, for an overview tab: a big value, a small label and an optional
sub-line. `value` and `sub` are templates over the screen's context, like the values of a `kv` block.

- `tone` is either a fixed `"warning"`, `"danger"` or `"success"`, or an object mapping those tones to conditions. The
  first tone whose condition holds (in the order written) colours the number.
- `tab` names a tab of the same screen. Clicking the card switches to it; on a page screen it also updates `?tab=`.
  Outside a tab group the card stays static.

Cards use the theme tokens and follow the widget's size class: one column on `xs`, two on `sm`, three on `md` and four on
`lg`. The block also works in a widget on a dashboard. An older Bosun ignores the block, so a screen that uses it keeps
working there without the tiles.

A tile can also carry a thin bar, a unit, a small trend line and thresholds (level 7):

- `bar` is a template that gives a number from 0 to 100, drawn as a thin bar under the number.
- `unit` is appended to the value (`%` and `°C` sit tight, other units take a space). Keep `value` a plain number when
  you use thresholds, or they cannot compare it.
- `trend` is `{ "metric": "cpu.usage", "window": "1h" }`: a small line of that metric's history. `window` is `1h`, `6h`
  or `24h`. A host with no history draws nothing; it is not an error.
- `thresholds` colours the number and the bar: `{ "warning": 75, "danger": 90 }` for "high is bad", or
  `{ "below": { "warning": 20, "danger": 10 } }` for "low is bad". A fixed `tone` or a tone condition wins over it.
- `trend` is also accepted on a `fields` item (a `fields` view or a `kv` block); it draws the line under the value.
- `decimals` (0-3) and `emphasis` (`normal` or `muted`) tune the number and its weight; `size`, `minItemWidth` and
  `columns` tune the block. See [Tuning sizes](#tuning-sizes) (level 8).
- `count` makes the number the size of a list instead of a value: `{ "path": "data.models", "where": { "field": "state", "equals": "running" } }`.
  `path` is a dotted path into the widget's data (default: the data itself) and `where` is optional. A missing list
  counts as zero. Use it for "3 running" when the data is a list of rows rather than a number (level 10).
- `format` writes the value the way a list column does: `bytes`, `rate` (bytes per second), `mb`, `temp`, `duration`,
  `percent`, `ago` or `until` (level 10). A `percent` format honours `decimals`; the others choose their own precision.
  The `bar` and thresholds still read the raw number.
- `when` hides the tile while its condition does not hold, and `alternatives` lists fallback tiles tried in order
  (level 11). The first alternative whose own `when` holds is drawn; with no match the tile is left out. This is how
  "show the errors when there are any, else the average uptime" stays one card:

```jsonc
{ "type": "stat", "items": [
  { "label": "Errors", "value": "{data.errors}", "tone": "danger", "when": { "field": "data.errors", "gt": 0 },
    "alternatives": [{ "label": "Avg uptime", "value": "{data.avgUptime}", "format": "duration" }] }
] }
```

- `footer` adds a muted `label value` line under the block (level 11), for small facts that do not deserve a tile.
  Each pair is `{ "label": "...", "value": "...", "when": { ... } }`; `when` is optional and hides that pair. The line
  truncates and stays pinned to the bottom of the widget. See [Info line](#info-line).
- A condition may compare the length of a list: `{ "count": { "path": "data.mounts", "where": { ... } }, "gt": 1 }`.
  `where` is optional and is itself a condition read against each row; the comparison (`equals`, `gt`, `gte`, `lt`,
  `lte`) is the usual top-level one (level 11):

```jsonc
{ "count": { "path": "data.mounts", "where": { "field": "usedPercent", "gte": 90 } }, "gt": 0 }
```

```jsonc
"blocks": [
  { "type": "stat", "items": [
    { "label": "Running", "value": "{datasets.system.containers.running}", "sub": "of {datasets.system.containers.total}", "tab": "containers" },
    { "label": "Stopped", "value": "{datasets.system.containers.stopped}", "tone": { "warning": { "field": "datasets.system.containers.stopped", "gt": 0 } }, "tab": "containers" },
    { "label": "Images", "value": "{datasets.system.images}", "sub": "{datasets.system.disk.images}", "tab": "images" }
  ] },
  { "type": "kv", "items": [{ "label": "Docker version", "value": "{datasets.system.version}", "format": "text" }] }
]
```

### Looks

A widget can offer named ways to draw its main numbers. Bosun adds a "Look" choice to that widget's settings dialog
automatically and exposes the saved value to conditions as `config.look`, so the spec decides what each look shows:

```jsonc
"spec": {
  "looks": { "default": "tiles", "options": [{ "id": "tiles", "label": "Tiles" }, { "id": "gauges", "label": "Gauges" }] },
  "view": { "type": "layout", "blocks": [
    { "type": "stat", "when": { "field": "config.look", "equals": "tiles" }, "items": [ /* ... */ ] },
    { "type": "gauges", "when": { "field": "config.look", "equals": "gauges" }, "items": [ /* ... */ ] }
  ] }
}
```

- `looks.options` is 1-6 looks; each `id` is lowercase letters, digits and underscores and each `label` is what the
  settings dialog shows. `default` must be one of the ids.
- A look may declare its own grid sizes (level 11): `min_size` (or alternative `min_sizes`, level 17) replaces the
  widget's minimum while that look is selected, and `default_size` is the size the settings dialog suggests for it.
  All sizes are `{ "w": 0.5-48, "h": 0.5-48 }` in half steps; `min_size` and `min_sizes` are mutually exclusive on one object.
  A look minimum may be larger than the widget's `default_size` (level 13), up to the widget's `max_size` when it sets one;
  a look such as a per-core grid needs more room than the widget opens at. When a person switches look, Bosun lowers or raises
  the instance's `grid_min_w`/`grid_min_h` to the look's minimum, and grows the instance if its current size no longer
  fits. Bars can therefore need less room than tiles:

```jsonc
"looks": { "default": "tiles", "options": [
  { "id": "tiles", "label": "Tiles", "min_size": { "w": 4, "h": 3 } },
  { "id": "bars", "label": "Bars", "min_size": { "w": 2, "h": 2 }, "default_size": { "w": 3, "h": 4 } }
] }
```
- The value is stored with the widget's other settings in `widgets.config`. Bosun fills in the default before the
  widget's data is sent, so conditions work even before anyone opens the settings.
- Conditions on `config.look` need the context of a layout block (`when` on a block, or a `kv` field). A version 1
  `fields` view tests conditions against the data, not the settings.
- A widget without `looks` is unchanged and gets no extra setting.

### Ring gauges

A `gauges` block draws circular gauges with the value in the middle. It is a sibling of `stat`, and uses the same
conditions and size classes.

```jsonc
{ "type": "gauges", "items": [
  { "label": "CPU", "value": "{data.cpu.usagePercent}", "max": 100, "unit": "%", "thresholds": { "warning": 75, "danger": 90 }, "sub": "8 cores" },
  { "label": "Memory", "value": "{data.memory.usagePercent}", "max": 100, "unit": "%", "thresholds": { "warning": 75, "danger": 90 } }
] }
```

- `value` is a template; `max` is what a full ring stands for (default 100).
- `unit`, `thresholds`, `sub`, `decimals` and `emphasis` work as they do on a stat tile.
- `format` writes the value as a byte count, a rate, MB, °C or a duration (level 10), while `max` and the thresholds
  still read the raw number.
- `thickness` (`thin`, `normal` or `thick`) sets the ring stroke, on the block or on one item. See
  [Tuning sizes](#tuning-sizes) (level 8).
- Items accept `when` and `alternatives` like stat tiles (level 11). `footer` works on the block too.
- A `gauges` block can draw its rings from a data list instead of listing them (level 13): give `path` (a dotted path
  into the widget's data) and one `item` template, and the block draws one ring per row, in the same balanced
  arrangement as fixed items. The row's fields fill `label`, `value` and `sub`; the item's `when` and `alternatives`
  are read against that row. `empty` is shown when the list has no rows.

```jsonc
{ "type": "gauges", "path": "disks", "empty": "No disk data",
  "item": { "label": "{mountPoint}", "value": "{usagePercent}", "max": 100, "unit": "%",
            "sub": "{filesystem}", "thresholds": { "warning": 80, "danger": 90 } } }
```

- The ring uses theme tokens only and is announced to assistive technology as an image (`role="img"` with the label and
  value as its `aria-label`).

### Meter rows

A `meters` block draws one compact row per item of a data list: a bar, or a small ring, with the label and value on the
same line. It is for a list of similar things where each has its own share (mounts, GPUs, interfaces) and a grid of
large tiles would waste the room.

```jsonc
{ "type": "meters", "path": "mounts", "shape": "bar", "empty": "No mounts",
  "item": { "label": "{mount}", "value": "{used_percent}", "unit": "%", "sub": "{filesystem} · {size}",
            "thresholds": { "warning": 80, "danger": 90 } } }
```

- `path` is a dotted path into the widget's data; the block draws one row per array item. An object is one row and a
  missing list draws the `empty` text.
- `shape` is `bar` (default) or `ring` (a small ring at the left of each row).
- `layout` is `rows` (default), `grid` (level 11) or `columns` (level 17). `grid` packs many small meters into as many
  columns as fit, each a thin vertical bar with its label underneath. `columns` draws one line per item — a narrow,
  right-aligned label, a horizontal bar, then the value — in as many columns as fit, each at least 8rem wide. Rows share
  the height evenly with a 1.1rem floor, so the list scrolls only when even that does not fit. It is what a per-core CPU
  widget needs for many short items (4 to 64 cores stay readable).
- `item.when` hides the rows whose condition does not hold (level 11), so a meter list can show only the cores above a
  threshold, or only the mounts that are in use. `columns` and `item.when` together draw a per-core CPU widget:

```jsonc
{ "type": "meters", "path": "cores", "shape": "bar", "layout": "columns",
  "item": { "label": "{id}", "value": "{usagePercent}", "max": 100,
            "when": { "field": "usagePercent", "gt": 5 } } }
```
- `item` is the row template: `label` and `value` are templates over the row (like a list row's fields), `max` is what
  a full bar or ring stands for (default 100), and `unit`, `sub`, `thresholds`, `decimals` and `emphasis` work as they
  do on a stat tile.
- A `meters` block is a list, so it takes the room the other blocks leave and scrolls; it does not use the filling
  tile grid. `layout: rows` spreads its rows over the height they get, and `columns` does the same for each line in its
  grid; the bar thickness and text scale with the room, and the row pitch shrinks before the list scrolls. In a widget of about three rows it tightens its gaps and
  drops the `sub` line, keeping every row's label and value. When it does fill the body, it scales its bar thickness and
  text modestly with the spare height (container query units with a readable minimum and maximum), like tiles.
- The rows are plain text and theme tokens; the bar is the same one a stat tile uses and the ring is the same
  geometry, at a fixed small size.

### Info line

An `info` block is one muted line of `label value` pairs, for the small facts that should not take a whole tile:
"2 mounts", "3 interfaces · eth0 192.168.1.130", "Uptime 31d 6h". `stat` and `gauges` take the same list as a `footer`
instead (level 11).

```jsonc
{ "type": "info", "items": [
  { "label": "Mounts", "value": "{data.mounts.length}" },
  { "label": "{data.network_headline.name}", "value": "{data.network_headline.ipv4}", "when": { "field": "data.network_headline.ipv4", "exists": true } },
  { "label": "Uptime", "value": "{data.uptime}" }
] }
```

- Each pair needs a `label` and a `value`; both are templates over the screen's context.
- A pair may carry `format` (level 13) to write its value like a field: `bytes`, `rate`, `percent`, `mb`, `temp`,
  `duration`, `ago` or `until`. Without it the template's text is shown as it is.
- Pairs may carry `when`; a pair whose condition does not hold is left out.
- The pairs are separated by " · ", truncate instead of wrapping, and stay pinned to the bottom of the widget body.
- `footer` on a `stat` or `gauges` block takes exactly the same list and sits under that block.

### Filling the widget

Inside a widget on a dashboard, `stat` tiles and `gauges` flow into a grid that rearranges itself for the widget's width
and height: the columns and rows are chosen so every row holds the same number of items (see [Arrangement](#arrangement)).
A `meters` block, and a `view` block that draws a list, table or chart, takes the room the other blocks leave instead (it
scrolls inside it). Each card is a size container: the number in a tile, the value in a ring and the label above them scale
with the card's width and height (container query units), not with the screen, within a sensible minimum and maximum.
The renderer also shortens a number for its own length: it counts the characters of the value and its unit and picks a
size whose text stays inside the card (about 70% of the ring's inner circle). Every tile or gauge in one block takes
the size chosen from that block's longest value, so "8%" and "89.9%" sit at the same size instead of one being huge.
The number never drops below a readable floor (0.9rem in a tile, 0.75rem in a ring). When the number and its unit
cannot both fit at that floor, they are split: the number keeps the first line and the unit follows on a smaller line
under it. A `%` is part of the number and stays attached ("89.9%") unless even the bare number cannot reach the floor.
The decision is made once for the whole block from its widest value, so every tile or gauge in it has the same shape.
A number with a `%` unit (and the `percent` format) shows at most one decimal and a whole number from 100 up, so a full
ring reads "100%", never "100.0%"; this works whether the data arrives as a number or as a numeric string. A sparkline
stretches to the tile's width and its height follows the card. In a dialog, a sheet or a full page the same blocks keep
their normal reading size.

A widget of about three grid rows switches these blocks to a compact layout: the padding and gaps shrink, a tile drops
its sparkline and sub-line (the number and bar stay), a gauge moves its label inside the ring under the value, and a
`text` block is kept to one truncated line. When a compact gauge's value has split its unit, the label moves below the
ring instead, so the ring keeps two lines; the ring's `title` and `aria-label` still name it. The result must fit
without clipping the ring or the footer. Lowering a package's `min_size` (or making its `min_sizes` more permissive)
in an upgrade also lowers the stored minimum of the widgets already on dashboards, so they can be made smaller
without removing and adding them again. An upgrade never raises a stored minimum, and an instance whose selected
look has its own footprints follows that look rather than the widget's.

Bosun applies these rules for every widget (they are not per widget). A spec only chooses the look and what each block
shows; it does not need any layout CSS of its own.

#### Arrangement

The renderer measures the room a `stat` or `gauges` block has and lays its items out in **balanced rows**: every row holds
the same number of items, so the column count always divides the item count and no row is left half empty. Only the
items that actually render are counted, after `when` and `alternatives` have been resolved. The grid follows the widget
while it is resized, and the item cards, labels, values and the footer info line keep their own rules.

The candidates are the divisors of the item count, each with `rows = items / columns`. The renderer keeps the one that
makes each item largest:

- **Gauges** take the candidate with the largest `min(cellWidth, cellHeight)`, because the ring is square: a wide box
  puts rings side by side, a tall narrow box stacks them.
- **Stat tiles** take the candidate with the largest cell area, discounted by how far the cell's aspect is from about
  1.4:1 (a little wider than tall). A tile is never made narrower than its widest value needs at the readable floor
  (see above), so a long value moves a tile to a row of fewer, wider cells.
- A tie goes to the arrangement with fewer rows, which uses the width first.

| Items | Arrangements | In a wide box | In a tall box |
| --- | --- | --- | --- |
| 2 | 2x1 or 1x2 | 2x1 | 1x2 |
| 3 | 3x1 or 1x3 (never 2 + 1) | 3x1 | 1x3 |
| 4 | 4x1, 2x2 or 1x4 | 4x1 | 1x4 |
| 5 | 5x1 or 1x5 | 5x1 | 1x5 |
| 6 | 6x1, 3x2, 2x3 or 1x6 | 6x1 (gauges), 3x2 (tiles) | 1x6 |
| 7 | 7x1 or 1x7 | 7x1 | 1x7 |

The block's own keys still decide first:

- `columns` caps the arrangement inside a widget: it never uses more columns than that, but a tall, narrow widget still stacks the items in fewer columns. In dialogs and pages (outside a widget) it is the fixed count.
- `minItemWidth` is a lower bound: a candidate whose cells would be narrower than it is left out. If every candidate is
  narrower than the bound, the widest one wins, because width is then the binding constraint.
- A compact widget (short height, or `density: "compact"`) uses the smaller gap, and the arrangement follows it.

This is renderer behaviour, not a new key: a spec needs no extra `requires.api` level and no layout CSS of its own.

#### Tuning sizes

A widget author can adjust the sizes without CSS or class names. Every key below is validated like the rest of the
spec: an unknown value fails with a clear message, and each one maps to a fixed, theme-token class in Bosun. The sizes
still scale with the card (container query units) and keep their minimum and maximum, so nothing can overflow. A
package that uses any of these keys must declare `"requires": { "api": 8 }`.

| Key | Where | Values (default first) | What it does |
| --- | --- | --- | --- |
| `size` | `stat`, `gauges` | `"md"` (default), `"sm"`, `"lg"` | Scales the value and the label together. |
| `minItemWidth` | `stat`, `gauges` | `"md"` (default), `"xs"`, `"sm"`, `"lg"` | The smallest width of a tile or gauge cell: the arrangement drops candidates narrower than it, and the fallback grid uses it before the body is measured. |
| `columns` | `stat`, `gauges` | the balanced arrangement (default), or a whole number 1-6 | The most columns the arrangement may use inside a widget (the fixed count in dialogs and pages). |
| `thickness` | `gauges` block or item | `"normal"` (default), `"thin"`, `"thick"` | The width of the ring stroke. An item overrides its block. |
| `emphasis` | `stat` or `gauges` item | `"normal"` (default), `"muted"` | Dims the value of a secondary item. A tone still wins on the number. |
| `decimals` | `stat` or `gauges` item | `%`: 1 (default); other values: as given; 0-3 | The most decimals the value shows; trailing zeros are dropped and a `%` value from 100 up is whole. |
| `density` | the widget's `spec` | `"comfortable"` (default), `"compact"` | Shrinks paddings and gaps. A short widget still switches to compact by itself. |

```jsonc
"spec": {
  "version": 2,
  "density": "compact",
  "data": { "source": "snapshot", "section": "cpu_memory", "permission": "cpu_memory.view" },
  "view": { "type": "layout", "blocks": [
    { "type": "gauges", "size": "lg", "minItemWidth": "lg", "thickness": "thick", "items": [
      { "label": "CPU", "value": "{data.cpu.usagePercent}", "unit": "%", "decimals": 1, "thresholds": { "warning": 75, "danger": 90 } },
      { "label": "Memory", "value": "{data.memory.usagePercent}", "unit": "%", "emphasis": "muted" }
    ] },
    { "type": "stat", "size": "sm", "columns": 2, "items": [
      { "label": "Disk used", "value": "{data.disk.usedGb}", "unit": "GB", "decimals": 1 }
    ] }
  ] }
}
```

## Package credentials

Package secrets (`secrets` in a manifest, Settings -> Widgets) hold one value for the whole cluster. A credential holds
values per server or per repository instead: a Git token for one owner, a backup destination for one Docker host. A
package declares credential kinds in its manifest and manages them on its own screens; Bosun resolves the entry a
script needs and hands it over as environment variables, never as parameters, so it stays out of the audit log and
the parameter lists.

```jsonc
"credentials": [
  {
    "id": "git", "label": "Git access", "permission": "docker.credentials",
    "fields": [
      { "id": "host", "label": "Host", "type": "string", "public": true, "pattern": "^[a-z0-9.-]+$" },
      { "id": "scope", "label": "Owner or repository", "type": "string", "public": true, "optional": true },
      { "id": "username", "label": "Username", "type": "string", "public": true, "optional": true },
      { "id": "token", "type": "secret" }
    ],
    "match": { "url": "host+scope" }, "servers": "optional"
  },
  {
    "id": "backup_destination", "label": "Backup destination", "permission": "docker.backup_config",
    "fields": [
      { "id": "repository", "label": "Repository", "type": "string", "public": true },
      { "id": "password", "type": "secret" },
      { "id": "credentials", "label": "Key or credentials", "type": "secret", "optional": true }
    ],
    "servers": "required", "default_per_server": true
  },
  {
    "id": "registry", "label": "Registry login", "permission": "docker.credentials", "view_permission": "docker.view",
    "fields": [
      { "id": "registry", "label": "Registry", "type": "string", "public": true, "default": "docker.io", "normalize": "registry" },
      { "id": "username", "label": "Username", "type": "string", "public": true },
      { "id": "token", "label": "Password or access token", "type": "secret" }
    ],
    "match": { "image": "registry" }, "servers": "optional"
  }
]
```

Each kind has an `id` (lowercase letters, digits and underscores, unique in the package), a `label`, a `permission`
(this package must declare it) and `fields`. A field is `"type": "string"` (public by default, shown in the UI) or
`"type": "secret"` (never public; it is write-only). A public field may carry a `pattern` and a short `help`; any field
may be `"optional": true`. `servers` is `"optional"` (an empty server list means every server) or `"required"`;
`default_per_server` allows one default entry per server. The first entry created for a server becomes its default when
nothing else is default there yet, and deleting the default promotes the oldest remaining entry that covers the server,
so a server that has a destination always has a default.

A registry kind matches an image reference by its registry host. Docker Hub short names (`busybox`, `library/busybox`,
`user/app`) mean `docker.io`; `index.docker.io`, `registry-1.docker.io` and an `https://` prefix are normalised away. The
most specific entry wins (one limited to the server over a global one). For a pull, a registry login is used only
through a private temporary `DOCKER_CONFIG` for the duration of one script run, so it never becomes the account's own
`~/.docker/config.json`; the image update check and "Test login" never send it to a host at all.

A secret is never returned by a read path: the list routes, the credentials block and the MCP tools return only the
public fields and whether each secret is set, never part of its value. Creating, editing and deleting needs
the kind's `permission` on every server the entry applies to. Viewing the list needs only its `view_permission` (which
defaults to `permission`), per server: the list holds the entries whose servers the caller may both see and view, so an
entry scoped to a server a group hides — or where it takes the view permission away — is not listed. A grant limited to
some stacks or containers counts for viewing (it shows the widget rather than acting on one). Using a credential needs
only the action's own permission.

### Resolution for scripts

An action variant, a dataset or the state probe declares the credentials it needs:

```jsonc
"credentials": [ { "kind": "git", "entry": "credential", "url": "repo" } ]
```

`entry` names the parameter that may pin an entry id (the UI shows a "Credential" select: "Automatic" plus the entries
the caller may see); `url` names the parameter that holds a repository URL, matched against the entries by `host` and
then the longest `scope` (`my-org/my-repo` beats `my-org` beats the whole host); `image` names a parameter that holds an
image reference, matched by registry host. A `default` use (for example a backup destination) takes the entry named by
`entry`, or the server's default; when no entry is marked default and the server has exactly one, that one is used (an
older destination still configures the server). `all: true` hands over every entry that covers the server as one
newline-separated `BOSUN_CRED_<KIND>_LIST` value (the registry login block reads it); it cannot be combined with `entry`,
`url`, `image` or `default`. A URL or image use with no match is left out unless it is `required: true`; a missing required
credential stops the call with a clear message instead of running the script without it.

Only the resolved entry reaches the script, as `BOSUN_CRED_<KIND>_<FIELD>` (uppercase, non-alphanumerics as `_`), plus
`BOSUN_CRED_<KIND>_ID` for the entry id and `BOSUN_CRED_<KIND>_NAME` for its name. Public fields and secrets alike are exported; a script should copy them into
its own variables and `unset` the `BOSUN_CRED_*` ones before it runs anything else. The resolved secrets are also
listed so the runner can keep them out of the logs.

### The credentials block

A package screen shows one kind with a `credentials` block:

```jsonc
{ "type": "credentials", "kind": "git", "title": "Git access", "description": "...",
  "rowAction": { "action": "backup_init", "label": "Initialise" } }
```

It lists the entries with their public fields, server scope, "set" for each secret, last use and the default marker,
and offers add, edit and delete dialogs to the people who may manage them. `"open": "add"` opens the add dialog when the
block first loads (a page that only adds one entry). A select field can take its options from a kind with
`"credentialsKind": "git"`: "Automatic" first, then the entries.

A `notice` block may carry a button and a dismiss button: `"action"` + `"actionLabel"` name an action of the widget,
and `"dismissKey"` remembers a dismissal in the browser per user and server. `"dismissReset"` names a timestamp field
that brings the notice back when it is newer than the dismissal (for example the last Docker Hub 429).

### Registry logins and Docker Hub's limit

Docker Hub limits anonymous registry requests per public IP. A homelab shares one IP, so an image update check can use
the whole allowance and leave nothing for pulls or another machine. A free Docker Hub account's read-only access token
raises the limit.

The image update check runs in two parts. The `image_updates` dataset and the `summary` state probe ask the host only
what Docker knows locally (the reference and its `RepoDigests`); no token and no registry request reaches the host.
Bosun then asks each registry over HTTPS itself, decrypting a matching Registry login in its own process, and compares
the answer with the local digest. For Docker Hub, Bosun reserves at most one third of the last known limit (100 until
Docker Hub reports one) in rqlite, shared by every server and node. Another registry has no cap until it reports
`ratelimit-*` headers; then Bosun uses one third of that reported limit. Every run still stops at the per-run maximum,
and the digest cache lets another host reuse a lookup within the dataset's or state probe's `cacheSec`. When the budget
is spent the row keeps its last digest and says it was not checked. When a registry answers 429 the note says
"rate limited by <registry>", and that registry is left alone for 15 minutes. A rejected login says so instead of
looking up to date. Deleting a Registry login also deletes its budget row, and the budget view hides a row whose login
no longer exists, shows a registry with no reported limit as "no limit reported", and shows a passed window as
"window reset".

The token reaches a host only for a pull a person or a job starts (image pull, stack deploy, container
create/recreate/update, and the other scripts that make the host's Docker daemon pull): those scripts use a private
temporary `DOCKER_CONFIG` for the duration of one run. "Test login" also runs in Bosun: one token exchange and one
manifest HEAD against `library/busybox` on Docker Hub (or a small public image on another registry), reported as a
toast with a clear rejection or rate-limit message. The Credentials section shows the shared budget (requests used,
Bosun's cap, the last limit/remaining headers and the window reset).

### Migrating package secrets

A kind may name legacy package secrets under `migrate`:

```jsonc
"migrate": [
  { "name": "GitHub (migrated)", "fields": { "host": "literal:github.com", "token": "secret:git_token" } },
  { "name": "Git ({host})", "host_list": { "secret": "git_credentials", "hostField": "host", "tokenField": "token", "usernameField": "username" } }
]
```

`fields` maps a field id to `secret:<id>` or `literal:<text>`; `host_list` makes one entry per `host=token` (or
`host=user:token`) item. `default_for_package_servers: true` marks the entry as the default for every server that has a
widget of the package. Bosun runs the migration after every bundled seed (at startup, and again whenever a deferred
upgrade finally installs): it inserts entries with deterministic ids (so a second run is harmless), deletes the legacy
secrets only once they became entries, and logs the package, the names and the ids, never a value. A secret it has to
leave in place (an incomplete destination) is named once in a warning. `server_id` in the routes below accepts the
server's id or its name, so an API or MCP caller can use the name it sees.

### Routes and MCP tools

```
GET    /api/widgets/:type/credentials?kind=<id>&server_id=<id>
POST   /api/widgets/:type/credentials      { kind, name, fields, secrets, servers, isDefault }
PUT    /api/widgets/:type/credentials      { id, kind, ... }
DELETE /api/widgets/:type/credentials?kind=<id>&id=<entry id>
GET    /api/widgets/:type/credentials/servers
GET    /api/widgets/:type/registry-budget?server_id=<id>
```

`secrets` is write-only: leave a field out or send `""` to keep it unchanged, send `null` to clear it. The MCP tools
are `credentials_list`, `credentials_create`, `credentials_update` and `credentials_delete`, with the same bodies.

## Docker Containers: backups and restore

Docker Containers 1.0.29 can back up a container or a Bosun-managed stack with [restic](https://restic.net/), run
as a short-lived `restic/restic` container with the data mounted read-only; nothing is installed on the host. A backup
destination is a backup credential (see [Package credentials](#package-credentials)) managed on Docker -> Manage ->
Backups -> Destinations: a folder on the host (a mounted NAS counts), SFTP (`sftp:user@host:/path`) or an
S3-compatible endpoint (`s3:https://endpoint/bucket/prefix`), with its repository password and, for SFTP or S3, the key
or credentials. A destination belongs to one server (a server may have several, and marks one of them the default),
because each Docker host usually needs its own: a local folder, a NAS mount or a bucket per host. The first destination
of a server is its default (the Destinations table marks it and offers "Make default" on the others).

The destination and its password reach the script only as `BOSUN_CRED_BACKUP_DESTINATION_*` environment variables; the
key and the credentials are written to mode-0600 temporary files, never to a command line, the output or a log. The
backup actions and the schedule take an optional `destination` parameter (the entry id, or `auto` for the server's
default); the backup dialog and the snapshot row menus offer a "Backup destination" select. The Backups tab shows the
destination in use (its name, as in the Destinations table, and its repository path) and the repository size, and each
snapshot lists the destination it is in; restoring a listed snapshot uses that destination. When nothing is configured the scripts stop with "the backup destination and password
are not set (Docker -> Manage -> Backups -> Destinations)". Initialise the
repository once from the Backups tab (the password reminder is shown there) and keep that password somewhere else:
without it the backups cannot be read.

The repository is created as restic format version 2, so it compresses data (`--compression auto`, the default for
version 2). A repository created by an older Bosun can stay version 1; it works, but it stores uncompressed. To
compress it, stop the backups and run `restic migrate upgrade_repo_v2` once against the repository. Bosun does not
migrate it automatically. An image saved with `docker save` is a plain tar, written uncompressed (restic then chunks
and compresses it like any other data), so restic's content-defined chunking can still skip the unchanged parts of a
later image.

A backup can include, per run: the container's named volumes (default on), its bind-mounted host folders ("mapped
drives", default on; sensitive paths such as `/`, `/etc` and `/var/run/docker.sock` are refused), the stored compose
file, `.env` and override of a Bosun-managed stack (default on), and the image itself through `docker save` (default
off; large). Every backup also stores a small metadata file with the container, its stack and service, the image
reference and id, its repo digest, the resolved version, labels, the mounts and where they belong, and the time.
The resolved version is the `org.opencontainers.image.version` label when present; otherwise the backup script asks
the registry for the repository's tags (an anonymous registry v2 `tags/list`, the API the image update check uses
inside Bosun) and looks for a version-looking tag whose digest is this image's digest, recording `repo:<tag>` as
`pinned_ref`; without one it records `repo@sha256:...`, which can still be pulled later.

Each run chooses the consistency (`live`, or `stop` to stop the container or stack first and always start it again,
also on failure) and the retention: `keep_last`, `keep_daily` (default 7), `keep_weekly` (4) and `keep_monthly` (6),
applied with `restic forget --prune` only to that container's or stack's snapshots (tagged `bosun:container=<name>`
or `bosun:stack=<name>`).

Backups are incremental. Restic stores each file once as content-defined chunks and a later snapshot references the
chunks it already has, so every backup after the first stores only the data that changed. The widget also tells restic
which snapshot to use as the parent: it looks up the latest snapshot of the same container or stack
(`restic snapshots --json --latest 1 --tag bosun:container=<name>`) and passes its id as `--parent`. Without that,
restic would pick a parent by host and paths, and since every target uses `--host bosun` and the same `/bosun` paths,
it would often compare against another target's snapshot and read and hash all of this target's unchanged files
again. When there is no earlier snapshot, or the lookup fails, the backup runs without `--parent`.

Restic's summary says how much this run actually added (`data_added`, or `data_added_packed` when present), and the
widget records it as `bosun:added=<bytes>` next to the file counts (`bosun:added_files=new/changed/unchanged`). The
Backups tab shows both the full size of a snapshot and what it added (for example "4.2 GB · added 38 MB"), and the
repository's real size on disk comes from `restic stats --mode raw-data` and is shown next to the destination, so the
space the backups really use is visible. Retention frees space: `restic forget --prune` drops the snapshots that are
older than the keep rules and then removes the data no remaining snapshot needs. Until that runs, deleting a snapshot
alone does not free its data.

The Backups tab of the Manage page shows the destination and the repository size on disk, the snapshots with time,
full size, added size and file counts, what was included and the pinned version; open a snapshot to restore its data
(stopping the container or stack first and starting it after), optionally pin the image to that snapshot's version — a
standalone container is recreated with the pinned image, a Bosun-managed stack is redeployed with an extra
`compose.backup-pin.yaml` override (the stored compose file is not
edited) — or restore into new volumes to inspect the data first, and to delete the snapshot. Container and stack row
menus have **Back up** (one click with the defaults) and **Back up…**, which opens the same inclusion and retention
options in a dialog, prefilled with the row's container or stack. The dialog's submit (`backup_run`), the quick
action and the Backups dataset declare their container or stack target with `target.byKind`, so a grant limited to one
stack or container covers them. The permissions are `docker.backup` ("Back up containers and stacks") and
`docker.restore` ("Restore backups"); both are high and admin by default and can be limited to a stack or container
like the other Docker permissions.

Settings → Schedules offers **Back up a container or stack** with the standard options (volumes, mapped folders,
stack files, live consistency, daily/weekly/monthly retention). It runs as an ordinary job and re-checks
`docker.backup` on the target every time; a failure raises a bell notice, and a success raises one too. The backup
settings are stored with the schedule (`options.params.settings`), so an API caller can override them per schedule.
The package also offers **Back up, then update** for a container and for a stack, and the matching schedules; they
need `docker.backup_update` (which implies `docker.backup` and `docker.manage`) and take a restic backup first,
stopping before the update when the backup fails.

## Managing the Ollama installation

The Ollama Status widget shows how Ollama is installed and, with the `ollama.service` permission (Full access by
default), manages it:

| Host | Detected as | Controls |
| --- | --- | --- |
| Windows | service run by nssm, a plain Windows service, or a standard install | start, stop, restart, startup method (automatic, automatic delayed, manual, disabled), update; standard installs are shown but not managed |
| Linux | Docker container, systemd service, or a standard install | container: start, stop, restart, restart policy (never, always, unless stopped, on failure), update by recreating it with the same ports, volumes, GPU access and policy; systemd: start, stop, restart, enable or disable at boot, update |

When Ollama is not installed the widget offers to install it. On Windows that is a service run by nssm in
`C:\Ollama` (`bin`, `models`, `logs`, `nssm.exe`, the layout of existing installs), reachable from the network (all interfaces, port 11434, with an inbound firewall rule for private and domain networks unless a rule already allows the port) and
started at boot; the Windows archive is checked against the SHA-256 GitHub publishes for the release. On Linux the
default is a Docker container (`ollama/ollama`, models in the `ollama` volume, published on every interface (port 11434), restart
policy "unless stopped", GPU access when the NVIDIA runtime is present); without Docker the widget warns and offers the
official install script on the host instead (needs passwordless sudo). Install and update run as a job the widget
follows. A newer release (from GitHub, checked every six hours) shows as "Update available". Containers started by
Docker Compose are not recreated; update those with Compose.

API: `GET /api/servers/:serverId/ollama/service` (state, latest version, job) and
`POST /api/servers/:serverId/ollama/service` with `{ "action": "start|stop|restart|set_startup|set_restart_policy|install|update", "value", "method", "version", "confirm": true }`.

On Windows the installer needs nssm. It uses a copy that is already there (`C:\Ollama\nssm.exe` or on the PATH);
otherwise it checks that winget works for the service account (its program runs and its package source answers),
repairs it when it does not (registers the App Installer package, installs the winget source package from Microsoft's
CDN, installs winget itself if it is missing), and installs `NSSM.NSSM` with it. Only when winget cannot be made to
work does it download nssm from nssm.cc. The widget's Installation section is collapsed until opened, and shows an
"Update available" badge next to its arrow when a newer release exists.

### Ollama settings

The Installation section also shows the current `OLLAMA_CONTEXT_LENGTH` and `OLLAMA_MAX_LOADED_MODELS` ("Ollama
default" when a setting is not configured) and, with `ollama.service`, changes them. Where the values live depends on
the install: for an nssm service they are in its `AppEnvironmentExtra` (the other variables, such as `OLLAMA_HOST` and
`OLLAMA_MODELS`, are kept), for a plain Windows service in its `Environment` value, for a systemd service in the drop-in
`/etc/systemd/system/ollama.service.d/zz-bosun-settings.conf` (sorted last so it wins over other files), and for a Docker
container in its environment. Applying a setting restarts the service, or recreates the container from the image it
already has (no pull) with the same ports, volumes, GPU access and restart policy; "Reset to default" removes the
variable. Values are whole numbers (context length 512 to 4194304, loaded models 0 to 64) and are checked on the
server; the API action is `{ "action": "set_setting", "name": "OLLAMA_CONTEXT_LENGTH", "value": "16384", "confirm": true }`
(an empty value resets it).

## Docker Containers: manual updates

The Docker Containers package (1.7.2) can install a newer image by hand, one container or all at once, with a
health check and an automatic rollback. On the Manage page, the Containers tab lists every container in one table: its
**Update** column comes from the registry check (the `image_updates` dataset, joined by container name and the image
reference the container was created from, even when Docker reports a bare id after the tag moved), its **Note** column
says why a check could not decide, and the summary above the table counts how many
containers have an update. A row with an update has **Update** and **Back up, then update** actions; the table's
selection offers the same as bulk updates, and rows without an update are skipped and counted. The Stacks tab has
**Update images** for a Bosun-managed stack.

What the update does:

- Pulls the image reference the container (or the stack's services) already runs; the tag is not changed.
- Compares the pulled image id with the one the container runs. If they are the same, nothing is touched.
- Otherwise rebuilds the container with the same settings on the new image (the same reconstruction `export_run` uses:
  command, entrypoint, environment, ports, volumes, labels, restart policy, resources, network, healthcheck and the
  preserved options), renames the old container to `<name>-bosun-old` while it works, and removes it only after the new
  one is healthy. The previous image is kept; the self-update clean-up keeps one, and general image clean-up stays with
  the person.
- Waits up to `health_timeout` seconds (default 180) for every updated container to be running and, where it defines a
  Docker healthcheck, healthy. A container without a healthcheck only has to keep running.
- On a timeout, an unhealthy container or a failed create/start, removes the new container, renames the old one back,
  starts it when it was running, and fails the job with `rolled back: <reason>`.

For a stack, only the services whose image id changed are recreated (`docker compose up -d --no-deps <services>`); the
others are left alone. A stack Bosun did not create has no stored compose file and is refused ("import it first").
Bosun's own container or stack is refused ("use Settings → Updates"), so the self-update path keeps owning that.

Both actions need `docker.manage`, the same permission as editing a container and redeploying a stack; no new
permission is introduced. The row menus also offer **Back up, then update** (and **Back up, then update images** for a
stack): the same update path after a restic backup of the container or stack, and the update does not start when the
backup fails. Those actions need `docker.backup_update`, which implies `docker.backup` and `docker.manage`; they are
off by default because they are a separate choice, not a checkbox on the ordinary update. Settings → Schedules can
apply an image update to a chosen container or stack (**Update a container's image**, **Update a stack's images**) or
the same with a backup first. Each run re-checks `docker.manage` (or `docker.backup_update`) on the target and raises a
bell notice with what was updated, rolled back or failed. Over the API:
`POST /api/servers/:serverId/widget-actions/docker/container_update` with
`{ "params": { "name": "<container>", "stack": "", "service": "", "health_timeout": 180 }, "confirm": true }` (for a
compose service, `stack` and `service` are the service's values), and
`POST /api/servers/:serverId/widget-actions/docker/stack_update_images` with
`{ "params": { "name": "<stack>", "health_timeout": 180 }, "confirm": true }`. For the backup-first actions use
`container_update_backup` and `stack_update_images_backup` with the same parameters plus `settings` (the backup
settings blob).

## Unraid

The Unraid package (1.0.0) is offered on Unraid hosts only (`supports: ["unraid"]`; a plain Linux host is not offered
it) and shows what Bosun's generic collectors cannot see: array state, disks and their status, parity (present, valid, a
running check's progress, speed and ETA, and the last five records of `/boot/config/parity-checks.log`), shares and the
APC UPS. It reads Unraid's RAM state files (`/usr/local/emhttp/state`, or `/var/local/emhttp` on older releases) and the
flash log; it never runs `smartctl`, `du`, `ls` or `find` on an array path, never wakes a spun-down disk and never writes
anything. When the array is stopped every look says so instead of showing empty tables. One `viewer` permission
(`unraid.view`); no actions. See `widgets/unraid/README.md`.
