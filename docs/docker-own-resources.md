# Docker resources that a caller owns

`docker.own` lets an API key or user create and manage **only the Docker objects it created itself**.
It is a separate permission from `docker.manage`, `docker.delete`, `docker.containers.control` and
`docker.privileged`; holding it never implies any of them, and it is never implied by them.

The design centres on **standalone containers**, because most Unraid containers are standalone. A
conservative stack subset is also available; see [Limits](#limits).

## The label is the only source of truth

Every container, network and volume that Bosun creates stamps three labels, whoever the caller is
(admins included):

| Label | Value |
| --- | --- |
| `bosun.own.id` | 32 random hex characters, unique per object |
| `bosun.own.owner` | the principal id in the same format as `created_by` (the user id, or `apikey:<id>` for an API key; never the display name) |
| `bosun.own.instance` | the request's `instance_id`, when one was given |

Bosun re-reads those labels from the object itself before it acts. The `owned_objects` table, the
ownership report and any re-attach suggestion are **reporting, history and cleanup only**: they are never
consulted for an authorization decision, and a suggestion never grants access.

A host script in own mode refuses with the same message and status when the object is missing, unlabelled,
or labelled for another principal, so it does not reveal whether an object exists. A labelled object whose
owner label differs from Bosun's record is reported as `tampered`, and a second live object with the same
label id as a live one is reported as `conflict`; neither changes the original.

Each of the three labels is read on its own (never by parsing line-oriented `docker inspect` output), and
each value is validated strictly: the id is 32 lowercase hex characters, the owner is a bare user id or
`user:`/`apikey:` plus at most 128 characters of `[A-Za-z0-9_.-]`, and the instance matches the core
instance pattern. A bosun.own.* label that is invalid, incomplete, contains a control character (newline,
CR, tab) or has an unexpected key marks the object **tampered**: own mode refuses it with the same message
as an unowned object, and the report shows it as `tampered`. That closes a newline-injection forgery where
a label value such as `zzz\nbosun.own.owner=apikey:<id>` used to add a second line to the inspect output.

The `bosun.own.` prefix is reserved. A container create, edit, recreate or stack YAML that supplies a label
with that prefix is rejected for every principal. Bosun adds its own labels after the user's, because Docker
keeps the last duplicate label. On a recreate, the edit form does not echo `bosun.own.*` back, and the
recreate script copies the old object's values, so id, owner and instance never change. An **image** that
carries any `bosun.own.*` label is refused for every principal (own mode or full permission) by container
create, recreate and update, restore and stack deploy, because Docker merges the image's labels into the
container and the container would look owned. The scan treats a label whose value is exactly the image's as
the image's label, not the container's, so such a container is never reported as owned.

Unraid's own recreate is safe: `lib/unraid.sh` writes every `bosun.*` label into the dockerMan template as a
hidden `Type="Label"` row, so Unraid puts them back when it recreates the container. An edit in Unraid's own
web form and the Docker tab's Update button (`update_container`) also keep the three `bosun.own.*` labels: the
generated `docker run` includes them and the template keeps the three `Type="Label"` rows. The Bosun marker
comment can disappear without affecting ownership.

### Replacing the Unraid template drops ownership

If something replaces `templates-user/my-<name>.xml` with a template that has no `bosun.own.*` Label rows - a
Community Apps reinstall, a hand-edited template, or deleting those rows - the next Add Container apply
recreates the container **without** the labels. `own_scan` then reports the container as `unowned`, its
previous `owned_objects` row goes missing and becomes `deleted` after three scans, and the former owner is
refused with "That object does not exist, or it is not yours to change". This is fail-closed and correct.

The way back, while the scan's re-attach suggestion is still shown, is the Ownership tab's **Confirm
re-attach** (an admin with `docker.manage`). Once the suggestion is gone, an admin must re-create the
container to attach a new label set. To prevent the loss, keep the three hidden `bosun.own.id`,
`bosun.own.owner` and `bosun.own.instance` Label rows in the template when replacing or editing it.

## What own mode may do

| Action | Own mode |
| --- | --- |
| create / new container (non-privileged) | yes |
| recreate, container update | yes |
| start, stop, restart, remove | yes |
| volume create / remove | yes |
| network create / remove | yes |
| image pull | yes (images are shared; there is no image remove or prune) |
| logs, shell, lists | unchanged (`docker.logs`, `docker.view`, `docker.exec`) |
| own cleanup of one instance | yes: only the caller's own, non-risky objects (a `docker.delete` holder removes all) |
| `*_privileged` variants, prune | no: they keep their own permissions |
| stack deploy / start / stop / restart / remove | yes, for a stack that is entirely the caller's |

Own mode refuses **risky** objects, on act and on create: privileged, `NetworkMode` host or `container:*`,
Pid/Ipc/Userns host or `container:*`, any bind mount (own mode creates named volumes only), a `docker.sock`
mount, `CapAdd`, `Devices`, an unconfined `SecurityOpt`, `--volumes-from` or `--link`.

A named volume or network referenced by a create or recreate must be owned by the caller (or be `bridge` /
`none` for a network). A volume that does not exist yet is created by Bosun **with the labels**; Bosun never
lets `-v name:/path` create an unlabelled volume. Without that guard one caller could mount another
caller's volume and read its data.

## The ownership report

The Docker widget's **Manage → Ownership** tab (and the `own_report` dataset over REST/MCP) shows every
container, network and volume Bosun has seen on a server: `active`, `unowned`, `missing`, `deleted`, `gone`,
`conflict` or `tampered`, with owner, instance, image and stack filters. Unlabelled objects (including
Bosun's own and other infrastructure containers) appear as `unowned`; hide them with the status filter.

The poller (leader only) runs `own_scan.sh` every five minutes as the privileged **service** account (the
same account as the other Docker scripts; a non-admin shell account has no Docker access on a split-user
host). It is read-only, needs one SSH round trip, and returns only the `bosun.own.*` labels, the compose
project label, the image and the privileged/risky flags. It reads networks and volumes with
`docker network inspect` and `docker volume inspect` (those subcommands have no `--type` flag; only the
top-level `docker inspect` does) and reads every label individually. If any inspect fails it prints the
error to stderr and exits non-zero instead of dropping the object, so the poller records the scan error and
leaves the existing rows in place. `own_cleanup` also runs as the service account. Core reconciles the
result by label id, so a rename or a recreate (including Unraid's) follows the object without depending on
its name. A row not seen for three scans becomes `deleted`; history is pruned after 90 days.

### Re-attach suggestions (admin action required)

Docker cannot add a label to an existing object, so a container that lost its labels (for example one
recreated by another tool) can only be re-attached by recreating it. When exactly one missing row matches
exactly one live unowned container with the same name, image and stack, and neither is privileged or risky,
the report stores a suggestion. **A suggestion is only a hint and never changes an authorization decision.**

An admin with `docker.manage` confirms it from the Ownership tab's **Confirm re-attach** button (or the
`own_restore` action). That opens the container's edit screen; saving recreates the container through
`container_recreate` with the row's exact `bosun.own.id`, `bosun.own.owner` and `bosun.own.instance` labels.
The script re-checks that the candidate is still unowned, non-risky, and has the same name, image and stack
before it touches anything. **Dismiss** clears the suggestion without touching the container.

On Unraid, when the candidate's template is Unraid's own, Bosun does not edit that template. It recreates
the running container with the labels and prints the three `Type="Label"` rows to add to `my-<name>.xml` by
hand, so Unraid's next recreate keeps them.

## The orphan sweep (opt-in)

A widget setting `orphan_policy` (`off`, `report` or `remove`, default `off`) and `grace_hours` (default 24)
covers objects whose owner principal no longer exists: a deleted API key or user. It never selects a
privileged or risky object, and only rows past the grace period. `report` marks them in the report;
`remove` removes them through the package's declared `ownership.remove` script (`own_remove.sh`),
containers first, then networks, then volumes, re-checking the labels on the host. Every removal is
audited with `deleted_own` and `orphan` details and logged once as
`[Poller] <server>: orphan sweep removed <kind> <name>`. The poller also logs the candidate count, and
warns once per scan when there are no candidates or when remove mode has no remove script. A failed
removal (including a thrown error) writes an `orphan: removal failed: ...` note and a warning, so a
sweep never fails silently.

## Cleaning up one instance

`own_cleanup` (`POST /api/servers/:id/widget-actions/docker_containers/own_cleanup` with
`{ "params": { "instance": "...", "dry_run": true } }`) removes every object Bosun labelled with that
instance id: containers first, then networks, then volumes that are no longer in use. A caller with
`docker.delete` removes all of them; a caller in own mode removes only the objects it owns, and never a
risky container. `dry_run` reports what would go without changing anything.

## Limits

- **No host bind mounts** in own mode. Use a named volume.
- **Stacks are limited.** A `docker.own` caller can deploy a single compose file supplied as text and
  start, stop, restart or remove a stack that is entirely its own; git sources, updates, image retags,
  backups, detach and every privileged variant stay full-permission only. Own mode validates the
  **resolved** configuration (`docker compose config --format json`, so anchors, interpolation and
  `extends` are expanded) against an allow-list: no privileged mode, host or shared namespaces,
  `cap_add`, devices, weakening security options, `volumes_from`, links, bind mounts or the Docker
  socket, `build`, `env_file`, `include`, `extends` with a file, `configs`/`secrets` from host files,
  profiles, `tmpfs`, unsafe `sysctls` or host-affecting `deploy` keys; unknown top-level or service keys
  are refused rather than ignored. Compose consumes and drops some keys before the resolved output, and
  it reads a `.env` file or the host environment while starting a stack, so own mode also scans the raw
  YAML and refuses `env_file`, `label_file`, `include`, `extends`, `build`, `develop`, `provider`,
  `configs`, `secrets`, YAML tags, merge keys and any `$` that is not the `$$` escape, and it never
  writes a `.env` file from user input. Every service must use an image without `bosun.own.*` labels. Named
  volumes and networks may be project-created (Bosun labels them) or external only when the caller
  already owns them. A stack name that is an existing project not owned by the caller is refused with
  the same message as any other unowned object. Hosts without the compose plugin get a clear error.
  The authority remains the per-object labels: a start, stop, restart or remove proceeds only when
  every container, network and volume of the project is validly labelled for the caller, and a mixed
  or foreign project is refused. `stack_remove` removes only that project and passes `--volumes` only
  when the caller asks and the volumes are its own. The `stacks` and `stack_get` data reads keep their
  existing `docker.view`/`docker.manage` permissions; this release does not add an own-mode data read.
- **The ownership scan needs the Docker widget on the server.** The poller finds packages through the
  server's widget rows, so a server without a Docker widget has no ownership report, no re-attach
  suggestions and no orphan sweep. `own_cleanup` still works there: it reads the labels directly.
- **Images are shared.** Own mode can pull an image but not remove or prune one.
- **Privileged is separate.** `docker.own` never implies `docker.privileged`, and a privileged or risky
  object is refused even when the caller owns it.

## Live test

`widgets/docker/scripts/tests/own-live.sh` runs the real host scripts against a local Docker daemon. It needs
only `sh` and Docker (it pulls `busybox:latest` for the containers), uses throwaway `bosun-owntest-*` names,
always cleans up with a trap, and refuses to run without `BOSUN_OWN_LIVE_TEST=1`. It covers the stamps, the
identical refusals for other owners, unlabelled and missing objects, reserved labels, risky creates, a
newline-forged label, an image baked with a `bosun.own.*` label (own and full mode), a lookalike planted after
deletion, the scan's `tampered` row, cleanup dry and real runs, and a stack deploy/stop/start/remove with a
foreign-object refusal (the stack part is skipped when the compose plugin is absent).

```sh
BOSUN_OWN_LIVE_TEST=1 sh widgets/docker/scripts/tests/own-live.sh
```

The opt-in wrapper `src/lib/widgets/docker-own-live.test.ts` runs the same script with `npx vitest run
src/lib/widgets/docker-own-live.test.ts` when `BOSUN_OWN_LIVE_TEST=1`; CI has no Docker daemon, so it skips.
