# OS packages, phase 6: widget spec generalisation

Phase 6 removes the last platform-specific branches from the widget spec, manifest and runtime. A widget package can
name any installed OS package id, while every existing package keeps its old keys, behaviour and exported bytes.

## What changed

### Spec language

- `spec.scripts.<id>.files: { "<platformId>": "scripts/x.sh" }` is the general script-file map. The old `linux` /
  `windows` fields remain aliases and are normalised into `files.linux` / `files.windows` when the spec is parsed.
  The parsed script keeps both forms so older consumers (`scriptFileFor`, export, review) keep working. Giving the
  same platform twice with different values is an error.
- The script extension follows the adapter family: `.sh` for `posix`, `.ps1` for `powershell`. An id with no
  installed OS package may use either at validation time; it is checked again when the script runs.
- `include` is keyed by platform id. `linux` / `windows` are the same keys as before (they are platform ids), so the
  old form needs no rewriting. `MAX_INCLUDES` stays 8 per platform.
- `spec.actions[].commands` and a command data source's `commands` are the general command maps. `command` is an
  alias of `commands.linux` and `windowsCommand` of `commands.windows`; both old fields stay on the parsed object.
  `commandFor(holder, platformId)` is the single lookup used by the runtime and the poller.
- `placeholderPlacementProblem` chooses the quoting dialect from the platform's family (posix or powershell), not from
  the literal string `windows`. An unknown id gets posix rules and is checked again at use.
- Widget entries accept `supports: ["linux", "windows", ...]`. `supports_linux` / `supports_windows` stay accepted and
  derive `supports` when it is absent.

### Runtime

- `execute.ts` resolves the script file from `files` for the server's platform id and refuses a missing id with the
  existing `PLATFORM_UNSUPPORTED` error. A `linux` file is never used for another id.
- `script-run.js` `buildScriptInvocation` and `buildCancelInvocation` pick quoting and parameter transport from the
  adapter family: posix = `sh` stdin runner + environment variables, powershell = preamble. The quoting helpers stay
  in `script-run.js`; the adapter re-exports them, so there is one implementation.
- `collect/package-state.js` and `collect/packages.js` use `findAdapter` / `listAdapters` and the platform-id
  `commandFor` lookup. Non-built-in ids now run when they have a file; an id without one gets the clean refusal.
- Secrets and credentials keep their rule: a script with a powershell-family file cannot use them.

### Manifest storage (least invasive)

The database schema is unchanged. The two `custom_widgets` columns `supports_linux` / `supports_windows` are still
written exactly as before for those ids. A package with any other platform id keeps the full list in its stored
manifest (`widget_packages.manifest`), which `manifestToJson` writes as `supports`; the loader joins that manifest and
reads the list from it (`supportsOfRow`). No new JSON column was added because none existed and the manifest is already
the package's source of truth. Exporting an old package drops `files` / `commands` again, so its manifest is the same
as before.

### UI and API

- `WidgetTypeSettings` lists the installed OS packages (`GET /api/os-packages`) with their labels. Linux and Windows
  keep their old checkboxes and wording; a non-built-in id is shown but read-only ("Set by the widget package").
- `GET /api/widget-definitions` and `GET /api/widget-definitions/[type]` include the derived `supports` list. The PATCH
  route still edits only the two built-in columns and refuses other ids with a clear message.

### API level

`WIDGET_API_LEVEL` is 25, mirrored in the Dockerfile `ARG` and the image workflow. A package that uses `files`,
`commands`, `supports` or a platform id other than `linux` / `windows` must declare `requires.api >= 25`; the old
aliases alone keep the old level.

### Guard rail

The phase-6 entries were removed from `src/lib/os/guard.test.ts` (`ALLOW` is now empty). The only source file exempted
is `src/lib/widgets/runtime/legacy-keys.js` / `.d.ts`, the one compatibility module that still spells the old key names
and normalises them to platform ids.

## Tests

- `src/lib/widgets/bundled-specs.test.ts` pins the parsed spec of every bundled package before level 25 (fixture
  `src/lib/widgets/__fixtures__/bundled-specs.json`) and compares it after parsing, ignoring only the derived `files`
  and `commands` fields that phase 6 adds.
- `src/lib/widgets/runtime/platform-spec.test.ts` covers: files/alias equivalence, duplicate platform rejection,
  unknown-id extension rules, `scriptFileFor` not falling back from Linux, commands/alias equivalence,
  `supports` derivation and level gating, `server.family` conditions, family quoting with hostile values, and the
  posix/powershell script transports plus `PLATFORM_UNSUPPORTED` for a missing file.
- Existing tests were updated only where they pinned level 24 or expected a Linux/Windows-specific shape.

Final checks: `npm ci --no-audit --no-fund`, `npx tsc --noEmit`, `npm test` — 292 test files passed, 1 skipped;
2904 tests passed, 15 skipped.
