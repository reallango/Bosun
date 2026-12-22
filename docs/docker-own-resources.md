# Docker resources that a caller owns

`docker.own` lets an API key or user create and manage **only the Docker objects it created itself**.
It is a separate permission from `docker.manage`, `docker.delete`, `docker.containers.control` and
`docker.privileged`; holding it never implies any of them, and it is never implied by them.

The design centres on **standalone containers**, because most Unraid containers are standalone. Stacks are
not offered under `docker.own` in this release (see [Limits](#limits)).

## The label is the only source of truth

Every container, network and volume that Bosun creates stamps three labels, whoever the caller is
(admins included):

| Label | Value |
| --- | --- |
| `bosun.own.id` | 32 random hex characters, unique per object |
| `bosun.own.owner` | the principal id in the same format as `created_by` (`user:<id>` or `apikey:<id>`) |
| `bosun.own.instance` | the request's `instance_id`, when one was given |

Bosun re-reads those labels from the object itself before it acts. The `owned_objects` table, the
ownership report and any re-attach suggestion are **reporting, history and cleanup only**: they are never
consulted for an authorization decision, and a suggestion never grants access.

A host script in own mode refuses with the same message and status when the object is missing, unlabelled,
or labelled for another principal, so it does not reveal whether an object exists. A labelled object whose
owner label differs from Bosun's record is reported as `tampered`, and a second live object with the same
label id as a live one is reported as `conflict`; neither changes the original.

The `bosun.own.` prefix is reserved. A container create, edit, recreate or stack YAML that supplies a label
with that prefix is rejected for every principal. Bosun adds its own labels after the user's, because Docker
keeps the last duplicate label. On a recreate, the edit form does not echo `bosun.own.*` back, and the
recreate script copies the old object's values, so id, owner and instance never change.

Unraid's own recreate is safe: `lib/unraid.sh` writes every `bosun.*` label into the dockerMan template as a
hidden `Type="Label"` row, so Unraid puts them back when it recreates the container.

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
| stack deploy / start / stop / restart / remove | no in this release (full permission only) |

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

The poller (leader only) runs `own_scan.sh` every five minutes. It is read-only, needs one SSH round trip,
and returns only the `bosun.own.*` labels, the compose project label, the image and the privileged/risky
flags. Core reconciles the result by label id, so a rename or a recreate (including Unraid's) follows the
object without depending on its name. A row not seen for three scans becomes `deleted`; history is pruned
after 90 days.

### Re-attach suggestions (admin action required)

Docker cannot add a label to an existing object, so a container that lost its labels (for example one
recreated by another tool) can only be re-attached by recreating it. When exactly one missing row matches
exactly one live unowned container with the same name, image and stack, and neither is privileged or risky,
the report stores a suggestion. **A suggestion is only a hint.** To confirm it:

1. Open the container in **Manage → Containers** and choose **Recreate**.
2. Add the three label rows to its settings before saving:
   `label=bosun.own.id=<the row's id>`, `label=bosun.own.owner=<the row's owner>`,
   `label=bosun.own.instance=<the row's instance, or leave it out>`.
3. On Unraid, if the container's template is Unraid's own, do not edit the template: add the same three
   `Type="Label"` rows by hand to `my-<name>.xml` so Unraid's next recreate keeps them.

This release does not ship an automatic re-attach confirm. It also does not ship an orphan sweep based on
deleted owners; the report is the source of truth for an admin who wants to clean up.

## Cleaning up one instance

`own_cleanup` (`POST /api/servers/:id/widget-actions/docker_containers/own_cleanup` with
`{ "params": { "instance": "...", "dry_run": true } }`) removes every object Bosun labelled with that
instance id: containers first, then networks, then volumes that are no longer in use. A caller with
`docker.delete` removes all of them; a caller in own mode removes only the objects it owns, and never a
risky container. `dry_run` reports what would go without changing anything.

## Limits

- **No host bind mounts** in own mode. Use a named volume.
- **Stacks are full-permission only.** Validating a whole compose file (every service, every reference)
  under own mode was not built here, so own mode does not offer stack actions.
- **Images are shared.** Own mode can pull an image but not remove or prune one.
- **Privileged is separate.** `docker.own` never implies `docker.privileged`, and a privileged or risky
  object is refused even when the caller owns it.
