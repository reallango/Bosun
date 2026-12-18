# App sources: install a container from a catalogue

The New container form of the Docker package can be filled from an app catalogue. Picking an app only fills the form; the person reviews it and presses Create, and the normal create action validates and runs it. Nothing is installed by the picker itself.

## Sources

| Source | What it lists | Query |
|---|---|---|
| Community Apps | Container templates of Unraid's Community Apps feed (about 4,500 containers). They work on any Docker host. | words (name, image, category, author, overview) |
| GitHub | Compose services and Unraid templates in a public repository: the root and the `templates`, `unraid`, `docker` and `compose` folders. | `owner/repo`, or a github.com link to a repository, folder (`/tree/<branch>/<folder>`) or file (`/blob/<branch>/<file>`), then Enter |

Both are converted to one neutral record (`AppRecord`, `src/lib/app-sources/types.ts`) and then to the same `{fill, errors, notes, risks}` shape as the Docker `convert` action, so the form is filled with exactly the settings a hand-typed container would have. Nothing in the converter knows about Unraid: a catalogue app runs on any Docker host.

## What the picker does with risky options

Some templates ask for more than a plain container: the Docker socket, sensitive host folders, privileged mode, host networking, extra capabilities, devices. The picker:

- leaves optional mounts of the Docker socket and sensitive folders **out** by default and says so in the notes; the "Keep elevated options" tick keeps them;
- lists what remains under "This app asks for elevated options" (creating it needs the elevated permission, as for any container with those settings);
- never creates anything itself.

Template fields that cannot be carried over (a network name of the host the template was written on, flags the settings do not know, compose keys such as `depends_on`, `build`, `healthcheck`) become notes.

A template variable whose `Default` is a pipe list (`true|false`) is Unraid's dropdown: the form is filled with the first option, never with the list itself, and a note names the choices (the `bosun.env.<KEY>.default` label keeps the whole list for Unraid's own edit form). A `--network-alias` is left out with a note when the container's network is the default bridge, `host`, `none` or empty, because Docker only accepts an alias on a user-defined network.

Paths under an Unraid appdata share (`/mnt/user/appdata/<app>`, `/mnt/cache/appdata/<app>`, `/mnt/disk1/appdata/<app>`, `/mnt/<pool>/appdata/<app>`) are moved to `/opt/appdata/<app>` when the target host is not Unraid (`unraid=1` on the get route means it is), including the `bosun.path.*.default` labels, and a note says so. Other `/mnt` paths (`/mnt/user:/srv`, `/mnt/user/media`) are kept as written, with the existing note.

## API

All routes need a signed-in user and hold no secrets (public catalogues). Each is also a read-only MCP tool.

- `GET /api/app-sources` (`app_sources_list`): the sources, with a search placeholder and whether the source searches on Enter.
- `GET /api/app-sources/{source}/apps?q=&category=&limit=&offset=` (`app_sources_search`): matches, the categories of the source, a `stale` flag, and a `hint` when the query is not understood or nothing was found.
- `GET /api/app-sources/{source}/app?id=&name=&unraid=1&include_risky=1` (`app_sources_get`): the record, `fill`, `risks`, `notes`, `errors` and the settings text. Ids contain a slash, so `id` is a query value.

## Caching and limits

- Community Apps: one fixed https URL, fetched by the Bosun node that answers (never from a request), kept on disk in `BOSUN_APP_SOURCES_DIR` (default: the temp folder, a cache that is safe to delete) and in memory. Fresh for 12 hours, then revalidated with the ETag; a failed refresh keeps serving the older copy marked stale. 64 MiB cap, 60 s timeout. About 24 MB raw, 2.5 MB of summaries; the first request takes a couple of seconds.
- GitHub: only `api.github.com` and `raw.githubusercontent.com`; the repository, branch and path are validated; files are limited to 256 KB and 30 files per repository; results are cached for ten minutes. Public repositories only. GitHub allows 60 unauthenticated requests an hour per server address; the picker says so when the limit is hit.
- App icons are not shown (they come from third-party hosts).

## The form field

`input: "catalog"` with `catalog: "app-sources"` (widget API level 28, `widgets/README.md`). It carries no value and is never sent with the form. A package that uses it sets `requires.api` to 28; the Docker package does from 1.11.0.

## Adding a source

Implement `AppSourceProvider` (`src/lib/app-sources/provider.ts`): `search` returns summaries and `get` returns an `AppRecord`. Register it in `registry.ts`. Set `submit: true` when each search costs a request to someone else's server, so the picker searches on Enter. Add a fixture and a test next to `github.test.ts`.

## How it was tested

Unit tests cover the converters, the feed cache (fresh, disk reuse, 304, stale fallback, size and JSON refusal), search, the GitHub provider against a fake GitHub, the routes, and the real `container_create.sh` against every converted fixture. Checked by hand on a level 27 build against a real Unraid 7.4.1 host and a non-Unraid Docker host (a docker-in-docker container): Community Apps search, pick, create (ports, folder, restart policy and `bosun.webui` / `bosun.icon` labels as expected), the elevated tick and risk list, and the GitHub source with a real repository's compose file. The Docker widget reads those labels back (and Unraid's `net.unraid.docker.webui` / `net.unraid.docker.icon`): a container with either pair shows the app icon beside its name and an "Open WebUI" link, in addition to the labels being translated for Unraid's Docker tab when the container is created on an Unraid host.
