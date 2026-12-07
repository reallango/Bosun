# Research: Docker-style container support on FreeBSD

Status: **research only; decision (2026-12-06): no Docker support for FreeBSD for now.** This file records what was
found and tested so the work can be picked up later without redoing the research. Nothing here is implemented.

Written against `dev` after the FreeBSD OS package work (#190 to #197). The tests ran on FreeBSD 15.1-RELEASE-p8 (a
QEMU/KVM VM with 2 CPUs, 2 GB of RAM, ZFS root) with Podman 5.8.10, ocijail 0.6.1, docker-cli 29.7.2 and docker-compose
5.5.0 from the FreeBSD package repository. Web sources are listed at the end; where a source is a blog or a
model-extracted summary it is marked as such.

## 1. Summary

- FreeBSD has **no native Docker Engine**. The practical way to run containers is **Podman** with **ocijail**, which runs
  each container as a FreeBSD jail. It is in the package repository, documented in the FreeBSD Handbook (FreeBSD 14.3 or
  later, amd64 and arm64), and still described as experimental by its own package message.
- Podman exposes a Docker-compatible API socket. With the **real Docker CLI and Docker Compose** pointed at that socket,
  almost all of the existing Docker widget scripts ran **unchanged** on FreeBSD (section 4).
- The large risk is not the plumbing, it is the **images**: FreeBSD-native images work, but Linux images (what most
  compose files use) run through the Linux emulation layer and some of them fail (section 5).
- If it is ever built, the recommended option is Podman + the real Docker CLI on Podman's socket, about 2 to 3 weeks of
  work in three phases, shipped as experimental (section 7).

## 2. The options

| Option | Verdict | Notes |
|---|---|---|
| **Podman + ocijail** (`podman-suite`) | Best fit | In pkg, in the Handbook. Containers are jails. Rootful only. Experimental. |
| **Docker CLI + Compose on Podman's socket** | Best way to drive Podman | `sysutils/docker-cli` (client only) and `docker-compose` are in pkg. Podman's `podman_service` rc script provides `/var/run/podman/podman.sock`. |
| **Docker Engine (`dockerd`)** | Not available | The old `sysutils/docker-freebsd` port was deleted in January 2020. `docker-cli` is a client only; its pkg message points to `docker-machine`, which needs a Linux VM. |
| **`dockerbox`** (`sysutils/dockerbox` 0.2.6, added June 2026) | Skip | Runs a Linux guest (bhyve; it depends on `grub2-bhyve` and `e2fsprogs`) with a real Docker daemon and gives the host the Docker CLI. That is a VM, not a container; amd64 only. Not tested (needs nested bhyve). |
| **containerd + runj** (`containerd`, `runj` 0.2.0 in pkg) | Skip | runj's own README calls it an experimental proof of concept that has not been evaluated for security. It gives `ctr` and containerd, not a Docker API, and no compose. |
| **Plain jails and jail managers** (`jail.conf`, bastille 1.4.4, pot 0.16.2, iocage) | Skip | A jail has no images, registry, container logs or compose. Mapping our widget onto jails would be a rewrite, not a port. Community sources say iocage development has slowed; the FreeBSD wiki lists pot's latest release as July 2024. |

Podman containers show up in `jls` as plain jails named by container id (`jls -n` lists them), so jails and Podman are not
exclusive: Podman is the image and lifecycle layer on top of the same kernel feature.

## 3. What it takes to install and run (Podman)

Verified on the test VM unless marked as from the Handbook.

1. `pkg install podman-suite docker-cli docker-compose` (about 1 GB on disk). Handbook (model-extracted summary): the
   documented line is `pkg install -r FreeBSD -y podman-suite emulators/qemu-user-static`; only `podman-suite` is
   required, `qemu-user-static` is for other architectures.
2. **Storage:** `zfs create -o mountpoint=/var/db/containers zroot/containers`. Without ZFS the Handbook says to change the
   storage driver from `zfs` to `vfs` in `/usr/local/etc/containers/storage.conf` (not tested).
3. **fdescfs:** `mount -t fdescfs fdesc /dev/fd` (persist it in `/etc/fstab`).
4. **pf:** the default bridge network needs the `pf` module and NAT/redirect rules. The shipped
   `/usr/local/etc/containers/pf.conf.sample` (set the egress interface) has only `nat`, `rdr-anchor` and `nat-anchor`
   lines and no blocking rule, so loading it does not cut SSH. Without pf, a container on the default network fails with
   `The pf kernel module must be loaded to support ipMasq networks`. `--network host` works without pf.
5. **Services:** `sysrc podman_service_enable=YES podman_service_flags='--time 0'` for the API socket, and
   `sysrc podman_enable=YES` so containers come back after a reboot (see the restart gap in section 5).
6. **Access:** the socket is `root:operator`, mode 0770. Adding the Bosun service account to `operator` lets `docker`
   work without sudo, the same role as the `docker` group on Linux. Containers can only run as root (jails require it),
   so a sudo or doas fallback is needed on hosts where the account is not in `operator`.
7. **Linux images (optional):** `sysrc linux_enable=YES; service linux start`, then `podman run --os=linux ...`.
8. **FreeBSD images:** `ghcr.io/freebsd/freebsd-<variant>:<version>` and `docker.io/freebsd/...`; five variants (static,
   dynamic, runtime, notoolchain, toolchain), amd64 and aarch64. The tag is `15.1`, not `15.1-RELEASE` (the latter gives
   `manifest unknown`, per a community write-up).

## 4. How our Docker widget maps onto it

The Docker widget is 42 shell scripts around the `docker` CLI (about 7000 lines with the shared libraries). It does not use
the OS-package collector: its numbers come from widget state probes (`summary.sh`), datasets and actions, run over SSH.
That is why a CLI-compatible runtime is a good fit.

Tested by running the **real scripts from the repository** over SSH on the VM, once through a `docker` to `podman` shim and
once with the real Docker CLI and `DOCKER_HOST=unix:///var/run/podman/podman.sock`:

| Script / action | Shim (`podman` as `docker`) | Real Docker CLI on Podman's socket |
|---|---|---|
| `ps` (the exact `--format` string with `.Label`), `logs`, `control` (start, stop) | works unchanged | works unchanged |
| `summary` (counts, version, uptime, image digests for update checks) | works | works |
| `images`, `volumes`, `volume_create`, `stacks`, `stack_get`, `host_detect` | works | works |
| `stack_deploy` (editor source; compose config risk check, store, up) | works | works |
| `stack_action` stop, start, restart, update, down | works | works |
| `networks`, `system` | **fails** (`.Id` is not a field of Podman's network inspect; `system` reports zero containers and images) | works |
| `inspect` (feeds Edit, Recreate, container update) | **fails** (`index $c "User"` needs Docker's JSON map) | works |
| `shell_check` (API-key container terminal) | refuses | **refuses**: Podman reports the host PID and UTS namespace for jails, so the safety check fails closed |
| `docker exec -it` over an SSH pty (the Shell look) | works | works |

Compose: `podman compose` finds the Docker Compose plugin and runs it against Podman's socket; compose labels
(`com.docker.compose.project` / `.service`) are the same, so stack grouping works. `docker compose` with the real CLI also
works.

**Not tested:** `container_create`, `container_recreate`, `container_update`, `container_remove`, `image_pull`,
`image_remove`, `image_prune`, `network_*`, `volume_remove` and `volume_prune`, `backup_run` and `backup_restore`,
`reachability_check`, `export_*`, `convert`, `exposed_ports`, `git_*` (needs `git` installed), the registry update check
end to end (the host side, `local_digest` in `summary.sh`, did print digests), and the `docker_install` helper.

## 5. Gaps

1. **Linux images are unreliable** (the largest gap). Through the Linuxulator: Alpine and a Python HTTP server ran
   (`python:3-alpine`, `python -m http.server`, answered on its container IP). `nginx:alpine` started but its worker
   processes died with exit code 2 after dropping privileges; `redis:7-alpine` failed with `setpriv: activate
   capabilities: Operation not permitted`. Most compose files use Linux images, and anything that drops privileges or
   uses capabilities may fail. The Handbook also warns that Linux containers needing systemd or PID 1 behaviour may not
   work.
2. **Experimental status.** The Podman port's own message says to use it for evaluation and testing only. OCI runtime spec
   1.3 (November 2025) lists FreeBSD, and ocijail 0.6.0+ reads the `freebsd` object and `org.freebsd.jail.*` annotations,
   but Podman does not yet emit that JSON from CLI flags (for example no `--allow-mlock`); a January 2026 report had a
   .NET (Jellyfin) container failing on `mlock` with ocijail 0.4.0. Sources differ on versions; the pkg on the test VM
   was 0.6.1.
3. **Resource limits and privileges are accepted but not enforced.** `--memory`, `--cpus`, `--cap-add`, `--privileged`
   and `--device` all started without error, but `kern.racct.enable` was 0 (so no `rctl` limits), and jails have their own
   privilege model. The widget's risk checks (privileged, devices, capabilities) would describe options that do nothing.
4. **Restart policy.** `service podman start` restarts only containers whose policy is `always` (the rc script filters
   `restart-policy=always`). Containers with `unless-stopped`, the usual choice in compose files, do not come back after a
   reboot. After a test reboot nothing was running until `podman_enable=YES` was set and the service started.
5. **Published ports from the host itself.** `-p 8081:8080` was reachable on the container's own IP; connecting to the
   published port through the host's own address did not work. The Handbook documents this (port mappings only apply to
   network traffic, not to the host's localhost). Connections from other machines were not tested end to end.
6. **Networking is ephemeral and needs host setup:** bridges and epairs are created per container, pf must be set up by
   the administrator, and cloud hosts may need `set reassemble yes no-df` (Handbook).
7. **Script portability.** Few GNU-isms: `exposed_ports.sh` uses `ss` (FreeBSD has `sockstat`), `volumes.sh` uses
   `date -d`; `readlink -f`, `timeout` and `df` are present on FreeBSD and worked. `doas`-only hosts need a `doas -n`
   fallback (the scripts try `sudo -n`).
8. **No install helper.** `host_install.sh` is Debian and Ubuntu only (apt, systemctl). A FreeBSD one would change pf,
   `/etc/fstab`, `rc.conf` and the ZFS layout, which is more than an install step.
9. **Platform wiring.** The widget manifest says `supports: ["linux"]` and keys each script's `files` by platform id, so every
   script needs a `freebsd` entry (the same shape as the Custom Command and OS Update Check ports, #193 and #194).
10. **Architectures and releases.** Tested on 15.1 amd64 only. The Handbook says 14.3 or later, amd64 and arm64.

## 6. Open question: native images only?

Should a first release promise only FreeBSD-native images (and say plainly that Linux images are best effort)? That keeps
the scope honest and avoids "run any Docker image". The cost is that most existing compose files will not work on a
FreeBSD host. **Decision needed before any build.** The recommendation below assumes native images only, with the
Linuxulator documented as best effort and a clear warning in the UI.

## 7. Recommendation, phases and size

**If built: Podman + the real Docker CLI on Podman's socket, experimental.** Roughly **2 to 3 weeks** in total.

- **Phase 1, read and control (about 1 week):** `freebsd` platform entries for the Docker widget scripts and
  `supports: ["freebsd"]`; Docker detection that finds the CLI and the Podman socket (`DOCKER_HOST`, `operator` group, then
  sudo or doas); the `exposed_ports` and `volumes` fixes; a `shell_check` variant that understands jails; tests that run
  the FreeBSD scripts with stubbed commands; a live check on a FreeBSD VM. The system probe should say what is missing
  (no Podman, no socket, pf not loaded, not in `operator`).
- **Phase 2, compose and updates (about 1 week):** compose deploy and stack actions, container create and recreate,
  image pull and update, the restart-policy caveat (a visible note or a reboot check), jail networking notes, and the
  untested scripts listed in section 4.
- **Phase 3, optional:** a managed install helper (only if the administrator agrees to pf and fstab changes), Linuxulator
  guidance, `rctl` enforcement for limits, backups.

Not recommended: `dockerbox` (a Linux VM), runj with containerd, and jail managers.

## 8. How to pick this up again

1. Install on a throwaway FreeBSD 15.1 or 14.x VM: `pkg install podman-suite docker-cli docker-compose`; do the setup in
   section 3; `sysrc podman_service_enable=YES podman_service_flags='--time 0'`.
2. Add the test account to `operator` and run the widget scripts with
   `DOCKER_HOST=unix:///var/run/podman/podman.sock` (each script sets its own `docker` command, so the variable or a
   wrapper on `PATH` has to reach it, including through sudo `env_keep`).
3. Work through the untested list in section 4 first; those decide whether Phase 2 is the estimated week.

## Sources

- FreeBSD Handbook, [OCI Containers](https://docs.freebsd.org/en/books/handbook/containers/) (chapter content was read through a model-extracted summary; "experimental" is not stated there, the pkg message states it).
- FreshPorts: [sysutils/podman](https://www.freshports.org/sysutils/podman/), [sysutils/dockerbox](https://www.freshports.org/sysutils/dockerbox/), [sysutils/docker-cli](https://freshports.org/sysutils/docker-cli/).
- daemonless.io, [OCI v1.3.0 FreeBSD support: compliance and roadmap](https://daemonless.io/guides/oci-compliance/) (a third-party project).
- [runj](https://github.com/samuelkarp/runj), experimental OCI runtime for FreeBSD jails.
- [FreeBSD, podman and dotnet (mlock)](https://github.com/podman-container-tools/podman/discussions/27887) (a user report).
- FreeBSD wiki, [Docker on FreeBSD](https://wiki.freebsd.org/Docker) (the page may be stale; the old port is listed as deleted in January 2020). The wiki's Containers page could not be fetched (an anti-bot check).
- Community write-ups on [Podman and ocijail](https://antenore.simbiosi.org/freebsd-first-oci-container/) and jail managers (opinion, not primary sources).
