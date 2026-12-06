# Scan for old OS-specific paths (2026-12-05)

A scan of the core code (`src/`, `poller.js`, `ws-server.js`) and the bundled widgets for logic that still branches on
`linux` / `windows` or runs OS commands outside the OS packages. `src/lib/os/guard.test.ts` already blocks new
comparisons of the platform to Windows; this scan looked for everything the guard does not catch.

## Fixed in this change

| Where | What it did | Now |
| --- | --- | --- |
| `src/lib/network/node-host.ts` | Found the host that runs this Bosun container among servers whose platform id is exactly `linux`. A POSIX OS package with another id (a distro package, FreeBSD with Docker) was never asked. | Asks every server of the POSIX family. |
| `poller.js` | A `TIERS` constant built from the `linux` and `windows` adapters, exported but used by nothing. | Removed. |

## Still there, on purpose

| Where | Why it stays |
| --- | --- |
| `src/lib/collect/linux.js`, `src/lib/collect/windows.js` | The legacy collectors. They run when `os.collection_mode` is `legacy` (the default) and are the baseline that shadow mode compares against. Removed by `os-packages-legacy-removal.md`. |
| `src/lib/ssh/windows-shell-account.js`, `windows-keys.ts`, `service-account.ts`, `key-cleanup.ts`, `admin-exec.ts` and the legacy branch of `src/app/api/servers/provision/route.ts` | The legacy provisioning generators, used while `os.provisioning_mode` is `legacy`. Same removal document. |
| `src/lib/os/provision-linux.ts`, `provision-windows.ts` | The adapters that wrap the legacy generators for the web side; they go with them. |
| `src/lib/servers/deploy-bosun.ts` (`platform !== 'linux'`) | "Set up Bosun on this server" installs Docker and deploys the Bosun container; that is a Linux-only operation by design, not an OS-package concern. |
| `|| 'linux'` defaults (`mcp/core.ts`, `servers/route.ts`, forms, `poller.js`) | The default platform id for a record with none; harmless. |
| `src/lib/diagnostics/report.ts` | Counts `linux` / `windows` hosts for the report next to a per-id count; informational. |
| `src/lib/update/registry.ts` | `linux/amd64` is the container image platform, not a managed host. |
| `src/lib/widgets/runtime/legacy-keys.js` | The `linux` / `windows` aliases of the level 26 keys. They stay forever by design. |

## Widgets

The bundled widgets used the two old booleans (`supports_linux`, `supports_windows`), so no other OS package could ever
get them. They now declare `supports` (see the widget guide): widgets that only read the canonical collector sections use
`family:posix` and `family:powershell`; widgets that run scripts or commands list the ids they ship files for
(`linux`, `windows`; Docker `linux` only). That change is a separate pull request.
