# Bosun

Self-hosted, widget-based monitoring and light management for a handful of
Linux and Windows hosts: CPU/memory/disk/network/GPU, Docker containers, Ollama
models, services, OS updates, an in-browser SSH terminal and metric history.
Hosts are reached over plain SSH; nothing is installed on them.

## Releases

The release version lives in `package.json` and follows `0.MINOR.PATCH` while Bosun is
pre-1.0. Dev builds keep updating by commit; a dev → main pull request bumps the version and
becomes a tagged GitHub Release. See [docs/releasing.md](docs/releasing.md).

## Architecture

One container, supervised by s6-overlay:

| Process | Role |
| --- | --- |
| `rqlited` | Database (SQLite replicated with Raft; one node is fine). |
| `poller.js` | The only process that collects monitoring data. One persistent SSH connection per host, one batched command per poll. Writes snapshots and metrics. |
| `next start` | Web UI and API. Reads what the poller stored; opens SSH only for user actions (container control, model pull/delete, custom commands). |
| `ws-server.js` | WebSocket bridge for the interactive terminal (host shells and `docker exec`) and the API-key-only API terminal. |
| `nginx` | Serves everything on port 3042 (`/ws/` to ws-server, the rest to Next). |

### Polling and impact on monitored hosts

The poller is built to be unnoticeable on the hosts it watches:

- **One connection per host**, kept open with SSH keepalives and reused for every
  poll. Commands are multiplexed as channels over it; there are no per-poll logins.
- **One exec per poll.** A read-only POSIX `sh` script is sent on stdin and prints
  every probe under a marker. It runs at `nice 19` and `ionice` idle.
  Windows hosts get a single PowerShell run at BelowNormal priority, its script sent on
  stdin the same way.
- **Tiered probes.** `/proc` counters, load, temperature and `nvidia-smi` every poll
  (default 15 s, 30 s on Windows). Disks, IPs, `docker ps` and the local Ollama API
  every minute. systemd services and OS facts every 5 minutes. Package updates
  (`apt-get -s upgrade`, a simulation) every 6 hours.
- **No sleeping on the host.** CPU % and network throughput are computed from counter
  deltas between polls.
- **Backoff.** Failures back off exponentially up to 5 minutes and drop the connection.
  A host is marked offline after two consecutive failures and its last error is shown.
- **Host keys** are pinned on first use. A changed key is refused until you clear the
  stored fingerprint (Edit server → reset host key).
- In a cluster, only the database leader polls (see *Clustering*).

Widgets read the latest snapshot from the database, so opening dashboards costs the
hosts nothing. "Refresh" on a widget asks the poller for an immediate full poll.

### Data and statistics

| Table | Contents |
| --- | --- |
| `host_snapshots` | Latest JSON per host and section (`cpu_memory`, `disks`, `network`, `gpus`, `docker`, `ollama`, `services`, `system`, `updates`). |
| `metric_samples` | Raw numeric samples (CPU %, memory, swap, network in/out, root and fullest disk, load, CPU temperature, running containers, loaded models, per-GPU utilisation/VRAM/temperature/power). Kept 48 h by default. |
| `metric_rollups` | 5-minute (30 days) and 1-hour (400 days) avg/min/max, updated incrementally with every sample, so there is no separate downsampling job. |

Retention is configurable under Settings → Database. The **Statistics** page compares a
metric across hosts; its server names open a per-host page with every recorded metric.
Choose a preset range or a custom start and end, or drag across a chart to zoom. The
**Metrics History** widget charts a host's metrics; its settings choose the metrics and
the window it opens with. Queries pick raw samples, 5-minute or 1-hour rollups depending
on the range and return at most ~400 points.

### Schema management

The schema is versioned (`schema_migrations`); the web app creates or upgrades it at
startup, each migration in one atomic transaction. Settings → Database shows a health
report: readiness, a write round-trip, schema version, tables, seeded config,
`PRAGMA quick_check`, and whether every polled host reported recently.

Databases created before the 2.0 schema are **not migrated**. Start with an empty
volume, or set `BOSUN_DB_RESET=1` once to drop the legacy tables. This only ever
applies to a legacy schema, so leaving the variable set is harmless.

## Running

```bash
cp .env.example .env    # optional: set MASTER_KEY and AUTH_SECRET (openssl rand -base64 48)
docker compose up -d --build
```

Open `http://<host>:3042`. The first visit runs setup: create the admin account, or
join an existing cluster with a join code (see *Clustering*).

| Variable | Purpose |
| --- | --- |
| `MASTER_KEY` | Encrypts stored SSH private keys, SMTP password and MFA seeds. If unset, Bosun generates one into `<data volume>/bosun/secrets.json`. Changing it makes stored secrets unreadable, so back up the data volume (or set it explicitly). A value set here is also saved to that file, so recreating the container without it keeps the same key. Bosun never generates new secrets for a node that already has a database: if the file is lost, copy it back from another cluster node. A backup restored on another host also needs the same `MASTER_KEY` to read the encrypted values it contains. |
| `AUTH_SECRET` | Signs login and terminal tokens. Generated like `MASTER_KEY` if unset. |
| `COOKIE_SECURE` | `true` when served over HTTPS (e.g. behind Cloudflare). |
| `OIDC_DISABLE` | `1` forces single sign-on off at startup, even if it is configured. The OIDC routes answer 404 and the normal login page appears. Use it to recover from a bad provider or settings. |
| `OIDC_ALLOW_HTTP_ISSUER` | `1` allows a plain-http OIDC issuer (localhost is always allowed). **Tests only**; never set it in production. |
| `TRUSTED_PROXIES` | Comma-separated addresses, CIDRs or host names of reverse proxies in front of Bosun (a cloudflared container, nginx, Traefik), e.g. `cloudflared` or `172.18.0.0/16`. A name (such as a container on the same Docker network) is looked up when Bosun starts and every minute, so it follows the container to a new address; the container log shows what it resolved to (`[trusted-proxies] cloudflared -> 172.18.0.5`). Only requests from these addresses may name the client in `X-Forwarded-For`; everyone else is identified by the address that connected. Login rate limits and audit entries use this address. Unset: no proxy is trusted. |
| `APP_URL` | Public address of Bosun (e.g. `https://bosun.example.com`). Emailed links (password reset) use *App URL* from Settings → General, else this; without either, no reset link is sent. |
| `NODE_NAME`, `RQLITE_ADV_HOST`, `RQLITE_JOIN`, `RQLITE_BOOTSTRAP_EXPECT` | Clustering (see *Clustering*). |
| `RQLITE_FORCE_SINGLE` | `1` = disaster recovery: make this node a single-node cluster (see *Clustering*). |
| `BOSUN_PORT` | Published port (default 3042). |
| `BOSUN_DB_RESET` | `1` drops a legacy (pre-2.0) schema once. |

All services except nginx run as the unprivileged `node` user inside the container.

Only port 3042 (nginx) is meant to be reached: the web app (3000) and the terminal server (3002) listen on the container's loopback only. A reverse proxy or tunnel must point at port 3042, not 3000 or 3002 (from 3000/3002 it would no longer connect). Behind one, add its address to `TRUSTED_PROXIES` so each visitor keeps their own login rate limit; otherwise every visitor coming through it shares one.

### Adding hosts

1. Settings → SSH Keys → generate a key and add its public key to the host account's
   `~/.ssh/authorized_keys` (or use *Provision* with a one-time password).
2. Settings → Servers → Add. The poller connects within a couple of seconds, detects
   the OS, CPU, RAM and capabilities (GPU, Docker, Ollama) and starts recording.

Requirements on Linux hosts: `sh`, `/proc`. Optional: `ip` (addresses), `nvidia-smi`,
`docker` (the SSH user in the `docker` group, or passwordless `sudo docker`),
`curl` (Ollama), `systemctl`. For installing OS updates, restarting and shutting
down the host, the SSH user needs passwordless `sudo`.

*Provision* sets that up for the service account it creates: it writes a
`/etc/sudoers.d/bosun-<account>` rule (`NOPASSWD:ALL`), checked with `visudo` before it is
installed, and adds the account to the `sudo` (Debian/Ubuntu) or `wheel` (RHEL-family)
group. Running Provision again on an existing account adds the rule too. If you add a
host with your own key and account instead, grant it passwordless sudo yourself.
Windows hosts have no sudo; the service account is an administrator.

**Docker.** The service account is added to the `docker` group only if the group exists. On a
host without Docker, Provision shows a warning instead; run it again after installing Docker
and the account is added then.

**Moving a host from another Bosun.** Each Provision run generates a new key. With *Replace
earlier Bosun keys on this host* ticked (the default), Bosun first adds and tests the new
key, then removes earlier Bosun keys. Nothing is removed if the new key cannot be verified.
The old Bosun install loses access to that host, so tick this when migrating and untick it
to run two installs side by side. If the host is already added to this Bosun, Provision
points it at the new key instead of creating a duplicate.

- **Linux:** removes the lines in the service account's `authorized_keys` whose comment ends
  in `-<account>`, which is how Bosun labels the keys it generates. Other keys on the account
  are left alone.
- **Windows:** every administrator shares one `C:\ProgramData\ssh\administrators_authorized_keys`,
  so this is stricter: only lines whose comment is *exactly* `<host>-<account>` are removed,
  where `<host>` is the hostname you typed. Keys that merely end in `-<account>` (an old Bosun
  that used a different host name, or another Bosun account) are kept and reported as a
  warning. The file is backed up as `administrators_authorized_keys.bosun-bak` first, edited
  in place (permissions untouched), re-read afterwards, and restored from the backup if the
  new key is not in it.

### Windows hosts

Bosun runs PowerShell over the host's OpenSSH server, the same way
`Enter-PSSession -HostName <host> -SSHTransport` does.

1. Enable OpenSSH Server (Windows 10 1809+ / Server 2019+):

   ```powershell
   Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
   Start-Service sshd
   Set-Service -Name sshd -StartupType Automatic
   ```

2. Authorize the Bosun public key. For an administrator account it must go in
   `C:\ProgramData\ssh\administrators_authorized_keys`, with these ACLs:

   ```powershell
   icacls.exe "C:\ProgramData\ssh\administrators_authorized_keys" /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F"
   ```

3. Add the server with **Platform: Windows**. CPU, memory, disks, network, services,
   `nvidia-smi` GPUs, Docker Desktop (`docker.exe`) and Ollama (`curl.exe` against
   `localhost:11434`) are collected. The terminal opens PowerShell.

A Windows poll starts a PowerShell process. The fast tier takes well under a second
of CPU, but it is costlier than the Linux script, so Windows hosts poll every 30 s by default.

**OS updates.** The *OS Update Check* widget works on Windows hosts.

- *Checking* uses the Windows Update Agent API (software updates; drivers are not listed),
  every 6 hours and on demand from the widget's **Check for updates**. A scan takes 15 s to
  several minutes, so it runs as its own background command and can never delay a poll or
  make the host look offline. If the scan fails, the widget says so and shows the reason
  instead of "System up to date". Updates Microsoft rates, or files under *Security Updates*,
  count as security updates.
- *Installing* needs *Read + actions* access. Windows refuses to download or install updates
  for a remote session, and SSH counts as one, so Bosun runs the install as a one-off
  scheduled task under SYSTEM (`BosunWindowsUpdate`, script and result in
  `%ProgramData%\Bosun`) and follows its progress in the widget. It runs in the background,
  keeps going if you close the dashboard, and the host is **not** restarted automatically:
  the result says when a restart is needed (use **Restart** in the server's power menu).
  The service account must be an administrator, which *Provision* sets up. Each install
  request is audited as `server.updates_install`.

### Wake-on-LAN

Use **Wake** on the servers list, the server's edit page or its dashboard toolbar.

**MAC addresses are detected.** When a server is added (manually or through automatic
setup), its first poll reads the host's physical network interfaces:
- *Primary MAC*: the NIC that carries the address Bosun's SSH connection arrived on.
- *Alternate MAC*: the wired/wireless counterpart, for machines that move between
  Ethernet and Wi-Fi.

Both fields only need editing if detection picked the wrong NIC or the hardware changed.
The edit form shows what the host currently reports, with one-click "use detected" and
"auto-detect" actions. A wake sends packets to the primary and alternate MACs and to
whatever the host last reported.

**Packets are sent from the right host.** A magic packet only reaches a sleeping machine
from the same L2 segment, which a bridged container is not. Under Settings → General →
Wake-on-LAN the default sender is *the host this Bosun node runs on*, over SSH with
`wakeonlan`. Bosun detects that host by finding its own container among the Docker
containers it monitors on each server, so the Docker host must be added as a server. You
can also map it by hand. The mapping is per node (`NODE_NAME`), so in a multi-node setup
every node sends from its own host, which is up whenever that node is. If that host
cannot be reached, the packet is sent from the container instead. You can also choose a
fixed server or the container.

If `wakeonlan` is missing on the sending host, admins are offered to install it (needs
passwordless sudo).

### Run a container only while its dependencies answer

Each Docker host in a cluster can run a `bosun` container and a `cloudflared` container
that reaches it as `http://bosun:3042`. If Bosun stops answering, Cloudflare keeps sending
users to that host and they get a 502. A dependency check closes that gap: Bosun checks
one or more URLs from the Docker host and stops the container after a few failed checks,
then starts it again after a few successful ones. Nothing runs inside the containers and no
container name is special: a check can watch any container and any http/https URL.

On the Docker widget's **Manage → Containers** tab, open a container's ⋮ menu and choose
**Dependency check…**. For the cloudflared example, use
`http://bosun:3042/api/health`, leave the network on its default (every Docker network the
container is attached to), and set **Stop after failures** to 3 and **Start after
successes** to 2. Add more URLs when a container depends on several services. **Mode** says
whether every URL must answer (`all`, the default) or one is enough (`any`). The host
resolves a URL host name that names a container to that container's IP on the chosen Docker
network, so the check works even while the gated container itself is stopped. **Check now**
runs every URL once without changing any state and shows each URL's status, latency and
what the host resolved it to.

A failure is a connection error, a timeout, or a status outside the accepted ranges
(default `200-399`), so a container that is running but hung counts as down. The failure
threshold counts checks, not individual URLs: one failed check after three failures stops
the container even when only one of its URLs is down. If any URL's check cannot run at all
(SSH or Docker did not answer), the result is *unknown* and nothing is changed. The check
never starts a container it did not stop: a container someone stopped by hand stays
stopped, and if someone starts a held container by hand the check releases it. A stop made
by a check survives the `unless-stopped` restart policy, not `always`: after a Docker daemon
or host restart, `always` can bring the held container back, Bosun sees it running, and it
treats that as a manual start that releases the check. Disabling or deleting a check leaves
a container it stopped stopped. Saving a check makes the person (or API key) saving it the
creator, which is the identity its checks run as; **Run as me** in the gate list does the
same and resumes a check that paused because its creator lost access, while a check someone
turned off by hand stays off. Checks are listed on the Dependencies tab
of the Docker widget's Manage page and under **Settings → Dependencies** for every server at
once, and over the REST API at `/api/gates` and
`/api/servers/{serverId}/gates/{kind}/{name}` (also exposed as MCP tools). They need
*Docker: manage* on the container's server.

The dependency check engine is generic and lives in core. A widget package declares an optional
`reachability` block in its manifest: a read-only check dataset, existing `start` and `stop`
actions, the resource kind they target, the check's state field and where the UI lists the
checks. Core never names a container or Docker; a package can be copied into, for example, a
VM package with `"target": "vm"` and its own check script and permissions without a Bosun
code change.

### Shutdown and restart

The power button on a server's dashboard toolbar opens a menu with **Wake**, **Restart** and
**Shut down**; the last two ask for confirmation and are audited (`server.power`). They need
*Read + actions* access. On Linux the SSH user needs passwordless sudo (`sudo -n`, the same
requirement as OS updates and container actions); Bosun reports it clearly when that is missing.
Windows hosts use `shutdown.exe`. The action is scheduled a few seconds out so the SSH command
returns before the host drops the connection. A shut-down server stays off until it is woken
(Wake-on-LAN) or started at the machine.

### Busy guard: do not interrupt work in progress

A host can be in the middle of something a restart or an update would destroy. A widget package can offer a
read-only guard script (widget API level 35, `spec.guard`) and mark the actions that must not run while the host is
busy (`disruptive: true`). Bosun asks every guard that applies to the server, in parallel, immediately before a
restart, a shut down or a disruptive action starts, and refuses when one of them says the host is busy
(`409 HOST_BUSY`, with the package's own reason) or cannot tell (`409 HOST_BUSY_UNKNOWN`: no answer, unreadable
output, a non-zero exit, a timeout or a lost connection). Nothing runs on the host in either case.

A definite "busy" outranks a "cannot tell" answer: when several guards block, the refusal is `409 HOST_BUSY` and
names every one of them with its own reason, so a check that cannot answer never hides a reason a person can act on.
The same widget placed on two dashboards of one server is asked once, and only when its settings differ is the host
asked twice. An enabled widget whose stored check cannot be loaded (an unreadable spec, or one this Bosun version
refuses after a rollback) counts as "cannot tell" and blocks rather than silently disappearing; a disabled widget, or
one that declares no guard, costs nothing.

The check is asked at that moment, never read from a stored snapshot, so it sees what is running now. It runs after
the permission, confirmation, validation and rate limit, so an invalid or unauthorised request costs no check on the
host, and it is the same for every caller: a schedule, an approved access request and an MCP call cannot skip it. A
signed-in person with Full access and the action's own permission can override one refusal from the UI: a separate
"Do it anyway" step that requires typing the server's name. The API honours the same thing with `override_busy: true`
and `override_text` equal to the server's name; an API key that sends it gets `403 OVERRIDE_NOT_ALLOWED`. Every
refusal and every override is audited, and a refused schedule is recorded as skipped with its reason and raises its
usual notice once.

It protects work that is already running: something that starts after the check is not covered, and raw commands are
not covered either (a terminal, `server_command` through MCP, or a shell started by a person). With no guard on a
server, nothing changes: no extra SSH command, and the same latency as before. See
[Creating a widget](docs/create-your-own-widget.md#busy-guard-level-35) for the package side.

### Custom widgets

Some widget types are defined in the database (`custom_widgets`) rather than compiled
in. Ollama Status is the first. Under Settings → Custom Widgets an admin can rename them,
change their default size and refresh interval, restrict them to Linux or Windows, or
disable them, without a rebuild. A new type still needs a data source (a snapshot-section
mapping in `src/lib/widgets/snapshot-data.ts`) and a component
(`src/components/widgets/custom-registry.tsx`). Widgets can also declare settings fields
(`configSchema`), which the widget settings dialog renders and stores in the widget's config.
For example, Custom Command's command and Services' filter work this way.

**OS Update Check** shows the poller's package check: count, security updates, pending
reboot and versions. "Check for updates" makes the poller run the check right away
instead of waiting for the 6-hour schedule. On Unraid it can also install the offered
release through Unraid's own plugin tool, after checking the array, the flash drive and
that the plugin file names the version you confirmed. It writes the release to the USB
flash drive, keeps the previous one in `/boot/previous`, and asks you to restart
afterwards; it never stops the array, restarts the server or rolls back by itself.

Package widgets may offer a camera (widget API level 36; see
[docs/create-your-own-widget.md](docs/create-your-own-widget.md), "Camera"). Bosun shows it
live, records it while the package's own condition holds, keeps the newest picture plus one
every few minutes, and serves the newest one to an AI agent through the MCP tool
`<widget>__camera_picture`. The pictures are files under `<data volume>/bosun/camera` (mode
0600 in a 0700 folder, cleaned up by age and size, oldest first, and not at all below 1 GB or
5% free disk), so they are **not** part of a database export: only the leader node records and
keeps them, and a copy of the data volume carries them.

## Clustering

Bosun can run as several nodes that share one replicated database (rqlite/Raft).
Every node serves the full UI and API; any node can be used.

- **One master.** The nodes elect a database leader. Only the leader's poller
  collects data. The others idle, checking every 3 s whether they have become leader,
  and serve the same data from the shared database. Writes made on any node are
  forwarded to the leader.
- **Failover.** If the leader dies, the remaining nodes elect a new one, normally
  within a few seconds, and its poller takes over. In testing, polling resumed 3 s
  after the leader was killed. A returning node rejoins as a follower and catches up.
- **Use three nodes.** Raft needs a majority of voting nodes to have a leader: 2 of 3,
  3 of 5. A 2-node cluster stops when either node fails, so it is worse than one node.
  With 3 nodes, any one can fail.
- **Only one node left (no majority).** By design there is no automatic failover to
  one node. A node cannot tell "the others are dead" from "I am cut off from them",
  and two halves both carrying on would diverge. Instead the isolated node goes
  **read-only**:
  - it serves the last replicated data, read from its local copy;
  - polling stops;
  - saves and logins answer `503 NO_QUORUM` with an explanation (signed-in users keep
    access, since token refresh is read-only);
  - a red banner explains the state, and `/api/health` reports `degraded`.

  When any other node comes back, a leader is elected and everything resumes
  automatically. Settings → Cluster shows the leader, reachable nodes, quorum and which
  node is polling. An amber banner appears whenever a node is down.
- **Disaster recovery.** Use this only if the other nodes are permanently gone and you
  need this one writable again. Restart it with `RQLITE_FORCE_SINGLE=1`; it rewrites the
  Raft membership to just itself and becomes leader with all its data. Then add fresh
  nodes (empty data volumes) with the usual join settings to get back to three. The
  switch is applied once per data volume, so leaving it set cannot undo the rebuilt
  cluster, but remove it anyway. Settings → Cluster → *Convert to single node* does the
  same from the UI.

### Managing the cluster from the UI

Settings → Cluster (admins) covers the whole lifecycle without editing `.env` files:

1. **Switch to multi-node.** On a single node, *Enable clustering* sets the address
   other nodes use to reach this one (LAN IP or DNS name) and optionally renames the
   node. The database restarts for a few seconds; data is kept.
2. **Add a node.** *Create join code* produces a code valid for 24 hours. Start Bosun
   on the new machine (`docker-compose.cluster.yaml` with ports 4001/4002 published,
   no join settings needed), open its setup page, choose **Join an existing cluster**
   and paste the code with that machine's address and a node name. No admin account is
   created there: the node discards its empty database, joins, and from then on uses
   the cluster's users, servers and settings. The code does not contain the cluster's
   secrets: it holds a one-time token that the new node exchanges (encrypted) at a
   member's Bosun web address for `MASTER_KEY` and `AUTH_SECRET`, so the new node must
   be able to reach a member on port 3042 (or the address you created the code from). A
   code works once and for 24 hours; a used or expired code is worthless. Joining is only
   offered on a node with no users and setup not completed. (A code from an older Bosun,
   `BOSUN-JOIN-1.`, still works for joining such a cluster; it did carry the secrets.)
3. **Remove a node.** The trash icon on a node row removes it from the membership
   (needs a leader). Reset that machine's data volume before reusing it.
4. **Convert to single node.** With a majority available the other nodes are removed
   through Raft; without one (the others are gone) this node's database restarts as a
   one-node cluster with its last data, like `RQLITE_FORCE_SINGLE`.

Settings made here are stored in `<data volume>/bosun/cluster.json` and take
precedence over `NODE_NAME`, `RQLITE_ADV_HOST` and `RQLITE_JOIN`, which remain the
defaults.

**Database authentication.** rqlite's HTTP API (port 4001) only answers requests that
carry Bosun's credentials; without them only `/readyz` responds. The password is
derived from `AUTH_SECRET`, so every node of a cluster gets it with the join code and
nothing has to be configured. The credentials are written to `/run/bosun/rqlite-auth.json`
inside the container on every start (not kept on the data volume). To use the `rqlite`
shell inside the container, read the user and password from that file.

**Node-to-node encryption.** Traffic between nodes on port 4002 (Raft replication and
requests forwarded to the leader) uses mutual TLS: it is encrypted, and only nodes
with a certificate from the cluster's CA can connect. The CA key is also derived from
`AUTH_SECRET`, so this needs no setup either. Each node makes its certificate on every
start in `/run/bosun/tls/`. `BOSUN_NODE_TLS=0` turns it off (not recommended; then every
node must have it off).

Upgrading an existing cluster to a version with database authentication or node-to-node
encryption: update all nodes together. A node that requires credentials or TLS and one
that does not cannot work with each other. The same release moves rqlite from 8.26.7 to
9.4.5 (8.x did not enforce client certificates). The database files are used as they are,
but export a backup first (Settings → Database).

**Firewall.** Keep ports 4001 and 4002 reachable only from the other cluster machines.
Ports that Docker publishes bypass `ufw`, so a `ufw` rule does not limit them. Either
publish them on the LAN address only (for example `192.168.1.161:4002:4002` instead of
`4002:4002`), or filter in the `DOCKER-USER` chain, which Docker checks first:

```bash
# On each node: allow 4001/4002 from the other nodes only (adjust the addresses).
for p in 4001 4002; do
  iptables -I DOCKER-USER -p tcp --dport $p -j DROP
  for ip in 192.168.1.131 192.168.1.171; do
    iptables -I DOCKER-USER -p tcp -s $ip --dport $p -j RETURN
  done
done
```

These rules are lost on reboot unless saved (for example with `iptables-persistent`).

### Setting up a cluster with environment variables

Alternatively, to set up three nodes: run `docker-compose.cluster.yaml` on each machine with an
`.env` like this:

```bash
NODE_NAME=n1                         # n2, n3 on the other machines
RQLITE_ADV_HOST=192.168.1.161        # this machine's LAN address
RQLITE_JOIN=192.168.1.161:4002,192.168.1.131:4002,192.168.1.171:4002
MASTER_KEY=...                       # identical on all nodes
AUTH_SECRET=...                      # identical on all nodes
```

All three start with the same join list and `RQLITE_BOOTSTRAP_EXPECT=3`, and form the
cluster together once all are up. `AUTH_SECRET` must be identical on all nodes, since
the database credentials and the node certificates are derived from it (see *Database
authentication* and *Node-to-node encryption*). Ports 4001 and 4002 must be reachable
between the nodes and should be firewalled from everything else (see *Firewall*).

## Access levels, users and API keys

Every user account and every API key has one of three access levels:

| Level | Role | Can |
| --- | --- | --- |
| Read only | `viewer` | View dashboards, statistics, live widget data, server and cluster status. |
| Read + actions | `operator` | Also run widget actions: container start/stop/restart and logs, Ollama pull/delete, OS update install, Wake-on-LAN, restarting and shutting down servers, forced refreshes, dashboard and widget edits. No shells, terminals or arbitrary commands. |
| Full access | `admin` | Everything: servers, SSH keys, host and container shells, command execution, custom commands, settings, alerts, users and API keys. |

### Permission groups

The level is the base. For finer control, **Settings → Permissions** (admins) manages
*permission groups*: named sets of individual permissions that are added **on top of** a
user's or API key's level. They can only add, never take away, so a level still behaves
exactly as described above when no group is involved.

- **Permissions** are single actions such as `power.restart`, `power.shutdown`,
  `updates.install`, `docker.containers.control`, `ollama.models.delete` or
  `commands.run`. Each system widget declares its own, so for the update widget you can
  allow *check* without *install*, and for Ollama allow *pull* without *delete*. Each one
  shows its risk (low, medium, high) and whether *Read + actions* already includes it.
  Installing a widget will register the permissions it declares, so they appear in the
  editor on their own.
- **Scope.** A grant applies to all servers, to one server, or to a **server group**.
- **Stacks and containers.** A widget package's permission can also be limited, on those
  servers, to some stacks or containers by name (a name ending in `*` matches by prefix, so
  `test-*` covers every stack starting with `test-`). A stack limit covers the stack and its
  containers. Actions that name what they act on (restart a container, deploy or update a stack,
  their logs and shell) are checked against it; lists show only the allowed stacks and containers;
  actions about the whole host (pull an image, prune, create a volume) need the permission for the
  whole server. Example: give an AI agent's API key *Docker: manage* limited to the stack
  `test-ai` on one server, and it can deploy, update and restart that stack and nothing else.
- **Docker: own resources.** `docker.own` lets an agent or API key create containers, networks and
  volumes and manage only the ones it created itself: every object Bosun creates carries `bosun.own.id`,
  `bosun.own.owner` and `bosun.own.instance` labels, and a host script re-reads them before it acts. It
  never touches another caller's or a pre-existing object, refuses privileged and risky objects, and
  never implies `docker.privileged`, `docker.manage` or `docker.delete`, which stay separate. The
  **Manage → Ownership** tab reports every object, including unowned ones, with suggestions to re-attach a
  container that lost its labels (an admin confirms with **Confirm re-attach**, which recreates it with the
  row's labels). An opt-in orphan sweep can report or remove objects whose owner principal no longer exists.
  See [docs/docker-own-resources.md](docs/docker-own-resources.md).
- **Expiry.** Any grant can have an end time; after it, the grant no longer counts (and it is
  deleted a week later).
- **Provisioning and adding servers.** *Provision and add servers* (`servers.provision`) is the one
  action behind `POST /api/servers/provision`, `POST /api/servers/provision/keys` and adding a server
  (`POST /api/servers`). It creates the service and shell accounts and installs Bosun keys on a host
  using its administrator login (a password or a secret handle), adds the server to Bosun, and inspects
  or cleans leftover Bosun keys on a host. It also lets the holder delete only the servers it added
  itself (a server whose `created_by` identifies the caller); it does not allow deleting any other
  server, editing existing servers, or running commands, and it is global: a grant covers every server.
  Full access has it by default.
  That is what a test-lab controller needs: give one automation's API key a permission group that holds
  only this permission (plus the secrets it uses), and it can build a new VM, provision it and add it,
  then delete that server again at teardown, all without Full access. Deleting a server it added also
  needs *See a server* for that server. Re-provisioning an existing `server_id` also needs *See a server*
  for that server, so a group that hides a server cannot provision it either. Grant it only to trusted
  automation: the caller supplies an administrator login for a host of its choosing.
### Importing stacks from Portainer

Stacks that another tool started (for example Portainer) can become Bosun stacks: **Settings → Servers → a server →
Import stacks**. Each is stored under the same project name, so its volumes (data) are kept; Docker Compose re-creates the
containers once from Bosun's copy, so importing is a short restart of the stack.

- **From Portainer** (needs Portainer's address and an API key from *My account → Access tokens*; tick *Accept a
  self-signed certificate* for Portainer's default HTTPS): the exact compose file and variables, or, for a stack Portainer
  deploys from git, the same repository, branch and file (private repositories use the Git credentials of the Docker widget).
- **Rebuilt from the containers** (no Portainer needed): a compose file written from the running containers, with values
  written out literally.
- **Detach from Portainer** is chosen per stack. Portainer cannot forget a stack without stopping it (its delete runs
  `docker compose down`, volumes kept), so Bosun first starts a small waiter on the host that brings the stack straight back
  from Bosun's copy, then deletes it in Portainer: one more short restart. Without detaching, Portainer keeps listing it, and it
  must not be redeployed or deleted there.
- **Detach later:** a stack imported without detaching is listed under *Bosun stacks Portainer still lists* (once Portainer
  is connected for that server), with **Detach from Portainer**: the same waiter, then Portainer's delete.
- Before anything starts, a confirmation says what the chosen options cost (for example: values written into the compose
  file when rebuilt from the containers, no git source to update from, two tools managing a stack that is not detached).
- **A node's own Bosun stack** can be imported (and detached) on that same node, which a single-node install needs
  (Docker widget 1.0.13 or newer). Bosun stores the stack and the widget starts it from a job on the host a few seconds
  later; Bosun restarts (again when it is detached), and the restarted Bosun reports the outcome in the bell about a minute
  after it is back. From another node's Bosun it works as for any other stack, without the restart of the page you use.
  Detaching (or importing) this Bosun's own stack needs a signed-in Full access user: the restarted Bosun finishes the
  detach as that user, so an API key is refused.

Detaching this node's own stack is done by a waiter on the host, not by the Bosun that is about to stop. The waiter asks
Portainer to delete the stack, waits for Portainer's `docker compose down` to finish, then starts the stack again from
Bosun's copy; the restarted Bosun reports the outcome in the bell, with Portainer's own reason when the delete failed. The
Portainer API key reaches that waiter as a secret on its input, never as a parameter or on a command line.

The outcome of each import and detach appears in the bell.

### Setting up a new server (Docker, then Bosun itself)

A fresh Linux install can be taken over from Bosun: add it (Settings → Servers → Add → *Set up automatically* with an
administrator login, which creates Bosun's service account), then open it under Settings → Servers → *Set up this server*.
Adding and provisioning a host needs the *Provision and add servers* permission (Full access by default; a permission
group can give it to a lab controller on its own).

- **Software from widgets.** Each installed widget can offer what it needs on a host. The Docker widget (1.0.14) offers
  **Docker Engine**: it adds Docker's apt repository (the key is only trusted with Docker's published fingerprint), installs
  Docker Engine with the Compose and Buildx plugins, starts it and lets the service account use it. Debian, Ubuntu and
  their derivatives so far. A server does not have to become a Bosun node for this: Docker, Ollama and the rest are
  managed over SSH as before. Needs the permission *Install Docker on a host* (Full access by default).
- **Deploy Bosun** (Full access, needs Docker on the server and port 3042 free):
  - **Join this cluster** (the default; clustering must be enabled here): Bosun deploys itself as the stack `bosun` from
    the published image of the update channel (Settings → Updates), with ports 3042, 4001 and 4002, then creates a
    one-time join code and redeems it on the new node, and waits until it is a reachable member. Users, servers and
    settings come from the cluster.
  - **Standalone**: the same stack with port 3042 only, left at its first-run page to create its own admin account.

  Either way the new Bosun runs from a Bosun stack, so it updates itself (Settings → Updates). Progress shows on the
  card, the outcome in the bell.
### Access requests (for agents and people)

An API key or user that lacks something can ask for it instead of being given broad access up front:

1. **Discover.** `GET /api/access` lists what the caller holds (including stack/container limits and expiries),
   every permission with its risk and whether it can be limited to a stack or container, the servers it can see,
   its own requests, and examples of both kinds of request. Every 403 for a missing permission also includes the
   exact body to send.
2. **Ask.** `POST /api/access-requests` with either
   - `{ "kind": "grant", "permission": "...", "server_id": "...", "resource": { "kind": "stack", "name": "test-ai" }, "duration_hours": 8, "reason": "..." }`
     (leave out `server_id` for all servers, `resource` for the whole server, `duration_hours` for a permanent grant), or
   - `{ "kind": "one_time", "server_id": "...", "widget_type": "...", "action_id": "...", "params": { ... }, "reason": "..." }`:
     one widget action, run once, exactly with these parameters.
3. **Decide.** The request appears in the bell with **Approve** and **Deny** (and under Settings → Access requests).
   Whoever decides must be signed in (never an API key), must not be the requester, must hold the permission there
   themselves, and needs Full access for high-risk permissions.
4. **Result.** An approved grant goes into a permission group "Approved requests: <name>" (with its expiry), which
   can be edited or deleted like any group. An approved one-time action runs at once, as the requester (its task
   and audit entry name them and the approver).
5. **Hearing back.** The requester reads the outcome with `GET /api/access-requests/{id}`: the status, who decided,
   their note and (one-time actions) the action's answer. Adding `?wait=50` holds the call open until the request is
   decided (at most 50 seconds, then it answers `pending`; ask again), so an agent need not poll. People also get the
   decision in their own bell, and so does the person who created an API key when that key's request is decided
   (only they see it).

Requests expire after 24 hours; a requester can have at most 10 pending, and can withdraw one with
`DELETE /api/access-requests/{id}`. Example flow for an agent: ask once to run *Deploy stack* for `test-ai`, then
ask for *Docker: manage* limited to the stack `test-ai` to keep working on it, without ever holding Docker access
for the whole host.
  Server groups are optional named sets of servers (a server can be in several); create
  them on the same page, or skip them and grant per server.
- **Who holds a group.** Assign groups to a user (Settings → Users) or to an API key
  (Settings → API Access). A person's permissions are the union of their level and all
  their groups. Changes apply within about 30 seconds on other cluster nodes, at once on
  the node where you make them.
- **Example.** A *Read only* API key in a group that holds *Restart a server* for one machine
  can read everything and restart just that machine, and nothing else.

The API enforces permissions on its own; the UI only hides controls the user cannot use.
A denied request returns `403` with `{"error": {"code": "FORBIDDEN", "permission": "power.restart", ...}}`
so a client (or an AI agent) can see exactly which permission is missing. `GET /api/auth/me`
lists, for the signed-in user, each permission they hold and the server ids it covers
(`"*"` = every server). Full access holds every permission, including ones added later.
Permission groups are included in backups, as are users, secrets, and widget and OS packages with their configuration (encrypted values need the same `MASTER_KEY` on the host that restores them). Short-lived state — one-time password-reset and MFA codes, live remote-display sessions and job records — is not backed up.

**Users** (Settings → Users, admins): create accounts, change their level, disable
them (signed-in sessions stop within 30 s), or reset their password. The last active
admin cannot be demoted or disabled. Deleting a user revokes the API keys that user
created. Only creating a key records its creator, so a key with no creator is one whose
creator was deleted before keys were revoked. Such keys are refused at sign-in and
revoked automatically at startup and after a restore; they are marked **Creator deleted**
under Settings → API Access. Everyone manages their own profile, password and two-step verification
under **My Account**.

**API keys** (Settings → API Access, admins) let scripts and AI agents use the API
without a browser session, for example to give an assistant read-only or
read-plus-actions access to the servers without SSH access:

```bash
curl -H "Authorization: Bearer bosun_..." http://<host>:3042/api/servers
```

The key is shown once; only its hash is stored. Keys can expire and be revoked, and
are limited to 300 requests per minute. A key never holds more than the person who
created it holds now: demoting them lowers the key, and deleting them revokes the keys
they created. A key marked **Creator deleted** lost its creator before keys were revoked;
it no longer works and is revoked automatically. Keys never reach the web UI, terminals,
user and key management, or cluster management (join codes contain the cluster
secrets), whatever their level. The API Access page lists the endpoints per level.

**API terminals and shell commands** are for API keys only, and need explicit permissions
(Permission groups → Shell and Docker). The web terminal is unchanged: it always asks for
your own login and password and never uses a service account. When a Linux host is added,
Bosun can also create a second, non-admin *shell account* (default `bosun-user`) next to the
privileged service account. It has its own key, a locked password, no sudo and no
`docker`/`sudo`/`wheel`/`admin`/`lxd`/`disk` group, and sshd forbids port, agent and X11
forwarding for it. Bosun logs in as it before enabling it and checks again on every use;
if it is ever found to have admin rights, API access is refused.

- `POST /api/servers/:id/shell/exec` runs one command as that account (*Terminal and commands as the non-admin account*).
- `POST /api/servers/:id/terminal` returns a 60-second, single-use token for the WebSocket
  `/ws/api-terminal?token=…`. `{"target":"host"}` needs the same shell permission;
  `{"target":"container","container":"name"}` needs only *Open a shell in a container*, so
  a container shell can be granted without any host shell. A container shell is one fixed
  `docker exec` and ends with it; containers that could reach the host (privileged, host
  PID/IPC, Docker socket or sensitive host mounts, dangerous capabilities, devices) are refused.
- Neither path can reach the admin account: there is no admin shell, no fallback, and no
  stored admin key or password is ever handed to a session.
- **Windows hosts** get the same non-admin account (`bosun-user`): a standard local user with a random password nobody
  knows, a real profile holding its own key, hidden from the login screen, and no forwarding in `sshd_config`. Bosun logs
  in as it and checks that it is not an administrator, not elevated, cannot write to the Windows folder and cannot read the
  administrators' authorized keys before enabling it, and again on every use. The host target of an API terminal opens
  PowerShell as that account. Container shells are Linux-only.
- **Custom Command widget:** runs its one saved command as that non-admin account (never the service account), repeated at the
  interval set in the widget settings (10-3600 s). There is no box for typing commands; ad-hoc commands are an API feature.
- **Leftover keys:** when a host still has keys that look like an earlier Bosun's but are not labeled for it, Add Server
  lists them and lets you choose which to remove (none are pre-selected). Keys labeled exactly for the host are still replaced
  automatically, and every removal keeps a `.bosun-bak` backup and is undone if the new key would be lost.
- **Re-provision / rotate keys** (Settings → Servers, key button on each row): sets an already-added server up again from its  record, asking for the administrator login each time (never stored). Fresh keys are generated and proven to work, the  non-admin account is created or repaired, and with *Rotate keys* on the host's previous Bosun key is removed by its exact  key (even if labeled differently) and deleted from Bosun, so it can no longer log in. A server added with someone's own  key and login keeps that login untouched and gets a separate `bosun-svc` account. If a key may have leaked, also change the  host's administrator password and review its authorized_keys: only keys Bosun created are replaced.
- Limits are settings (Settings → Database): token lifetime (default 60 s, used once to open the
  WebSocket), maximum session length (60 min), idle timeout (10 min) and open terminals per API key (3).
  Values are clamped to sane ranges, so a bad value cannot switch a limit off.

**Widget packages with a declarative `spec`** (Settings → Widgets) render in Bosun without any code in the package.
Packages can come from the built-in `reallango/Bosun` repository or from other GitHub repositories you add
(owner/name, a folder, and Stable/Dev branches); the list of repositories and the selected channel are under
Settings → Widgets. A private repository takes an optional access token: a fine-grained token with read-only
Contents access to just that repository is enough. It is stored encrypted with the master key, sent only to GitHub
and only for that repository's requests, never returned by an API or shown again, and removed with the repository.
A signed-in user with Full access sets, replaces or removes it; an API key cannot, and the MCP tools never carry it.
Installing a package whose id is already installed from another repository asks for explicit confirmation, because
the replacement runs different code. The spec format is documented in `widgets/README.md`:
a list, table or text view over data from a poller section or a command, plus actions with strictly validated
parameters. Each action names a permission the package declares and is also an API endpoint
(`POST /api/servers/:id/widget-actions/:widgetType/:actionId`); `GET /api/openapi.json` describes every installed
package's data and actions. Installing a package shows every command it can run and the account it runs as, and asks for
confirmation. The spec format is documented in `widgets/README.md`.

### MCP (for AI agents)

Bosun has a built-in [Model Context Protocol](https://modelcontextprotocol.io/) endpoint at `POST /api/mcp`
(Streamable HTTP, JSON-RPC 2.0, stateless). It uses the same API keys, permissions, resource limits, audit log and
job system as the REST API; it adds no privileges. Create a key under **Settings → API access**, then point a client
at the endpoint with `Authorization: Bearer bosun_...`. A signed-in browser session also works, but an API key is
what you want for an agent.

Discovery: `GET /api/mcp` (or `GET /api/mcp/info`) without MCP headers returns the endpoint URL, protocol versions
and ready-to-copy client snippets. Every tool call is checked exactly like its REST counterpart. A refused call is a
structured MCP tool error (`isError: true`) naming the missing permission, the exact `access_request` arguments and
the same `POST /api/access-requests` body the REST 403 returns.

Tools:

- `bosun_overview` orients in one call: Bosun version, cluster nodes and each visible server with CPU, memory, load
  and disk use. `servers_list` and `server_get` add detail.
- **Discovery includes tools you cannot use yet.** Every widget dataset and action of an installed, enabled package
  is listed even when the caller holds no grant for it. Its description then says
  `You do not hold "<label>" (<permission>) yet` and gives the exact `access_request` call to make (a grant, or for
  an action also a one-time run), followed by `access_request_wait`; the same permission state is in the tool's
  `_meta.bosun`. Calling such a tool returns a structured tool error (`isError: true`) naming the permission and the
  exact request, instead of a bare 403. A permission that a group explicitly denies on every visible server stays
  hidden. Tools whose route needs a Full access API key or a signed-in user stay listed too, with a note that an
  access request cannot grant them. The endpoint is stateless, so `tools/list` is rebuilt on every request: a
  grant that is approved or expires needs no reconnect, the next `tools/list` already reflects it.
- **Tool list changes are pushed.** The server advertises `tools.listChanged`. A client that keeps the standalone
  Streamable HTTP stream open (`GET /api/mcp` with `Accept: text/event-stream`; Claude Code does this for a `type:
  http` server) receives `notifications/tools/list_changed` when the catalog changes: a Bosun update, or a widget
  package installed, upgraded, removed, enabled or disabled, on this node or another one. It then lists tools again
  and the new tools (for example `secret_generate`) and new schemas appear without `/mcp reconnect`. Only that
  notification is sent on the stream (no parameters, no data); a comment every 25 s keeps proxies from closing it.
  A client that never opens the stream must reconnect after such a change. Streams are capped at 4 per principal and
  200 per node (extra ones get `429`), and each node only notifies the streams it holds; POSTs remain stateless and
  need no session id.
- **Every REST route an API key may call is also a tool.** The mapping is declared on each tool as a route + method,
  and `src/lib/mcp/parity.test.ts` walks `src/app/api` and fails when a route+method has neither a tool nor an entry
  with a reason in `src/lib/mcp/parity.allow.json` (browser-only auth flows, the WebSocket token, the MCP endpoint
  itself and the proxy catch-all are the only exceptions). Each tool invokes the route handler with the caller's own
  `Authorization`/`Cookie`, so validation, permission checks, rate limits and audit logging cannot drift from REST.
  Covered groups: servers (get/update/delete/test/detect/health/NICs/setup/Bosun/provision/Portainer), power, wake,
  refresh, metrics history, dashboards and layout, widget instances/settings/data/screens, widget definitions and
  runtime, widget jobs (list/get/cancel/origin), widget packages (list/available/install/import/export/settings/
  delete and secrets) and repositories (list/create/import/delete), schedules (update/delete/runs/kinds), notifications (read/delete) and channels, alert rules,
  server groups, SSH keys, permission groups and permissions, users and API keys, audit logs, cluster
  (status/nodes/config/actions), database (health/settings/export/import), SMTP and WOL settings, system update and
  health (including rollout and rollback), and access requests.
- **Destructive or high-risk tools require `confirm: true`** with a short confirmation text, exactly like the
  existing widget action tools. A package secret can be set through `widget_package_secret_set`, but no tool ever
  returns a secret's value (the REST route does not either).
- **Secret handles.** `secret_generate(name, server_id?, use_group?, length?, charset?, max_uses?, notify_on_use?, expires_in_hours?)`
  creates an encrypted secret and returns only `{ handle: "secret:<name>", name, length }`; the value is never in a
  request, response or log. `secret_list` returns names, policy and expiry state. `secret_delete` needs `confirm: true`.
  No MCP tool accepts a value: `POST /api/secrets` may store a value supplied by the caller, but an API key needs
  `secrets.import` for the secret's scope as well as `secrets.use` (a signed-in user needs only `secrets.use`), and
  every imported value is audited as `secret.create` with `imported: true`.
  `secret_generate` (and `POST /api/secrets`) also takes `instance`: a test-lab instance id of 1..64 lower-case letters,
  digits, dot, underscore or dash. It is a label only and never changes who may use the secret. `secret_list` and
  `GET /api/secrets?instance=<id>` list only that label, and `secret_delete_instance` (or
  `DELETE /api/secrets?instance=<id>` with `confirm: true`) deletes every secret of one instance in a single call: the
  usual delete rule applies per secret, the ones the caller may not delete are kept, and the answer is counts only, never
  a name the caller may not see. `instance` is required for the bulk delete, so it never deletes every secret. Secret
  audit entries (`secret.create/generate/use/use_denied/update/delete/expire`) carry `instance_id` in their details, and
  `GET /api/audit-logs?instance_id=<id>` (`instance` still works, and so does the audit page's instance filter) finds
  one instance's entries.
  The principal that created a secret can delete or change it with `secrets.use` for its scope, and `secrets.manage`
  can do either to anyone's. `secret_update` (or `PATCH /api/secrets/{name}`) takes `expires_in_hours` (1..8760) to
  set a new expiry from now, or `null` to remove it; both are audited as `secret.update`. `expires_in_hours` on
  create sets an expiry. An expired secret is refused at once with reason `expired`, but is kept for a 7-day grace
  period and listed with `expired: true` and `purge_at`; after the grace period the next listing removes it and audits
  `secret.expire` (with `grace_days`). Extending or removing the expiry during the grace period restores the secret.
  `secret_share` (or `PATCH /api/secrets/{name}` with `use_group`) shares a server-limited secret with one permission
  group, and `use_group: null` stops sharing; every member of the group may then use it on the same terms as the
  creator, and an API key can share only with a group it belongs to. An agent can call `secret_groups`
  (or `GET /api/secret-groups`) to see the groups it belongs to and the group-shared secrets it can use through them,
  then pass a group name to `secret_generate`'s `use_group` or `secret_share`. Use the handle as `display_type`'s `secret`
  argument (pass exactly one of `text` and `secret`): Bosun resolves it
  server-side and types it, auditing `display.input` as
  `typed secret <name> (<n> characters)`. The tool result never contains the value or its characters, and a driver
  error is reduced to "the secret could not be typed". By default only the creator may use a secret; for every sink
  except `server.login`, an API key must
  pass `server_id`, and a secret a person creates under **Settings → Secrets** is usable by an API key only after
  they tick *Allow AI/API-key use* and pick that server, or share it with a group the key belongs to. Every use is audited (`secret.use`), capped (5/minute,
  30/hour, plus optional `max_uses`) and can notify the creator; refused uses are audited as `secret.use_denied`, and
  repeated refusals raise an admin notification. The approved sinks are typing into a VM console (`display.type`),
  answering a password prompt in an MCP terminal session (`terminal.send`, below), the administrator login of a
  provisioning run (`server.login`, below) and hashing the value into a new VM's login (`vm.cloud_init`). A widget action
  parameter that declares `hash` accepts a handle: Bosun resolves it with `vm.cloud_init`, hashes the value in core and
  gives the script only the hash, so the job record, the log and the audit entry carry the handle and the hash, never the
  password. Every other widget action parameter, a dataset argument and `bosun-sealed:` unsealing refuse a handle
  explicitly; every other tool (commands, schedules, notification channels, webhooks, file writes) sees only the literal
  handle text, never a value.
- **Secrets in provisioning (`server.login`).** `POST /api/servers/provision` and `server_provision` accept
  `admin_password_secret` (a handle `secret:<name>` or a bare name) instead of `admin_password`; exactly one of the
  two is required. Bosun resolves the handle for the host being provisioned, uses the value in memory only for the
  SSH login, and never puts it in the response, job log, audit details or a stored record. The audit entry records
  the secret's name and length only, and every use is a normal `secret.use` with sink `server.login`. Because a host
  that is not a Bosun server yet has no server id, `server.login` has two exceptions: an API key may use a server-less
  secret, and a server-limited secret is accepted for a new host when the caller holds `secrets.use` on that secret's
  server. That is the lab flow: the agent creates `lab/<inst>/admin` on the VM host and shares it with the lab group,
  then the controller provisions the new VM. When re-provisioning an existing server id, the secret's server must
  still be that server, or the secret must be server-less. The provisioning route's own authorization still runs
  first: it needs the *Provision and add servers* permission (`servers.provision`, Full access by default), and the
  creator, group, expiry, `max_uses` and rate-limit rules are unchanged.
- **Instance labels reach the audit log.** A widget action run (`POST /api/servers/{serverId}/widget-actions/{type}/{id}`
  and the matching tool) and `POST /api/servers/provision` (or `server_provision`) take an optional `instance_id`: when
  it is valid, their audit entries carry it in `details`, and `audit_logs_list` with `instance_id` returns exactly those
  entries. It is a label only, it changes no permission, and a malformed one is refused with 400.
- **Secrets in a new VM's login (`vm.cloud_init`).** A VM create action's password parameter (the `hash:
  "sha512-crypt"` one) takes a handle instead of a password: `create_cloud` with `password: "secret:vm/login"` resolves
  the secret for that server and VM name, hashes it in core and gives the script only the hash. A refused secret (wrong
  server, another creator, expired, out of uses, or an older secret whose stored sinks do not include `vm.cloud_init`)
  fails the action. New secrets allow this sink by default, and an API key must still use a secret limited to that
  server.
- **Secrets in terminal sessions (`terminal.send`).** `terminal_send` takes `secret` (a handle) instead of `input`, plus
  optional `submit` (default true, presses Enter). It is off for every secret until a signed-in person with
  `secrets.manage` allows it for 1..24 hours (**Settings → Secrets → terminal icon**, or `PATCH /api/secrets/{name}` with
  `{ grant_sink: "terminal.send", hours }` / `{ revoke_sink: "terminal.send" }`); an API key can never grant it to itself.
  The grant is stored with its expiry, listed as `sink_grants`, and audited as `secret.update`. Bosun types the value only
  while the last line on the terminal screen is a password prompt (sudo, su, ssh, login); anywhere else it refuses and
  does not count a use. The value is registered for masking before it is written and is replaced by `[secret hidden]` in
  everything the session returns (`terminal_send`, `terminal_read`, `terminal_screen`) for the rest of the session; the
  audit entry records only the secret name and length. The secret still has to be limited to the session's server, and
  the normal use rules, caps and rate limits apply. A graphical browser login (for example a web UI in a VM console) is
  covered by `display_type` with `secret`.
- **Threat model.** A handle keeps a value out of the AI's conversation, the client's history and Bosun's logs. It
  does not stop anyone who controls the console from reading back what was typed there (for example by typing it into
  a text editor and taking a screenshot), so only use it for a secret that protects something the AI already
  controls. For `terminal.send` the residual risk is a session that already has a shell: a program the AI starts could fake a
  password prompt and read the value (the masking only catches the literal value, not an encoded copy). The grant is
  therefore short, per secret, and visible in the audit log; do not grant it for a secret that protects more than the
  host the session is on.
- **Host commands.** `server_command(server_id, command, as, timeout)` runs one command and returns stdout, stderr
  and the exit code (truncated). `as: "user"` uses the non-admin shell account (`shell.user`); `as: "service"` uses
  the privileged service account (`exec.service`, PowerShell on Windows). `container_exec(server_id, container,
  command)` runs one `docker exec` and needs the Docker package's container-shell permission.
- **Terminal sessions.** `terminal_open(server_id, as, container?)` returns a `session_id`;
  `terminal_send(session_id, input, wait_ms)`, `terminal_read`, `terminal_screen` (a headless terminal emulator, for
  htop/vim/less) and `terminal_close` follow. Input accepts `{ctrl-c}`, `{tab}`, `{enter}`, `{esc}`, `{up}`,
  `{down}`, `{left}`, `{right}`, `{home}`, `{end}`, `{pageup}`, `{pagedown}`, `{delete}` and `{space}`. A container
  session always runs as the service account and needs the Docker package's container-shell permission. Output is
  returned without ANSI escapes, with a `more` flag when more is waiting. If the PTY asks for a password
  (`password_required`), a person must type it; the agent must not. Sessions belong to the principal that opened
  them, live on the node that opened them (another node answers "Session not found on this node"), close after 15
  idle minutes and are capped at 4 per principal. Opening a session and sending input are audited; typed input is
  recorded only as a length, never its text. `docker_containers__shell` still returns a browser WebSocket token that
  MCP clients cannot use; use `terminal_open` with `container` instead.
- One tool per installed widget dataset (`<widget_type>__<dataset>`, read) and runnable action
  (`<widget_type>__<action>`). They are generated from the same package specs as `GET /api/openapi.json`, so they
  appear and disappear with the widgets you install, and they are listed even when the caller has no grant yet (see
  *Discovery includes tools you cannot use yet*). Destructive actions are annotated and still require
  `confirm: true`.
- `job_wait` long-polls a widget job (up to 120 s) and `job_log` returns its full output.
- `access_whoami` shows what the caller holds; `access_request` asks for a grant, one action run, one command
  (`kind: "command"`) or one terminal session (`kind: "terminal"`). When a caller lacks `shell.user` or
  `exec.service`, `server_command` and a host-shell `terminal_open` create that one-time request themselves and
  return its id rather than only failing; a repeated call for the same command/session reuses the pending request.
  The approver sees the command verbatim, the account and the server, with a warning for the service account.
  Approval runs the command or opens the session exactly once; `access_request_wait` long-polls the decision (up to
  50 s) and then carries the result.

Claude Code:

```bash
claude mcp add --transport http bosun https://bosun.example.com/api/mcp \
  --header "Authorization: Bearer bosun_..."
```

Claude Desktop (through `mcp-remote`, because Desktop speaks stdio):

```json
{
  "mcpServers": {
    "bosun": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://bosun.example.com/api/mcp",
               "--header", "Authorization: Bearer bosun_..."]
    }
  }
}
```

Any MCP client that supports Streamable HTTP can use the URL and header directly. A quick check with `curl`:

```bash
curl -sS -X POST https://bosun.example.com/api/mcp \
  -H "Authorization: Bearer bosun_..." \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

**Behind Cloudflare Access or another proxy.** An MCP client that is refused (or reconnects) fetches
`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` *without* the custom headers,
so a proxy that guards every path answers those probes with a sign-in page and the client fails with
`SDK auth failed: JSON Parse error`. Let the proxy pass `/.well-known/oauth-*` through unauthenticated: Bosun only
answers a `404` JSON saying OAuth is not offered there (this endpoint is keyed, not OAuth). Keep `/api/mcp` behind
the same protection as the rest of Bosun, and have the client send `Authorization: Bearer bosun_...` (and your
Cloudflare Access service-token headers) on it.

**Hiding servers and widgets.** A permission group can *deny* as well as allow. Denying *See a server* for a server
(or a server group) hides it from everyone in that group: it is not listed, its dashboards and widgets are gone and
every API route under it answers 404. Denying a package widget's data permission hides that widget. A deny beats any
allow, from any group or from the access level; Full access is never hidden anything. Every widget except the SSH Terminal is a package that is installed by default and can be
removed or upgraded under Settings → Widgets (see `widgets/README.md`); each tracks its own statistics and
keeps their history for the time its package declares.

**Email (SMTP)**, under Settings → General (admins), enables password reset links,
emailed sign-in codes and email alert actions. Set *App URL* to the address users open
Bosun at: reset links are built from it (or from `APP_URL`), never from the address a request came in on, so without
either no reset link is sent. The SMTP password is stored encrypted.

**Two-step verification** is optional per user: an authenticator app (TOTP) or codes
sent by email, plus ten single-use backup codes. Password reset needs SMTP; without it,
an admin resets the password from Settings → Users.

**Sign-in limits.** Five failed password sign-ins from one address in 15 minutes lock that
address for 30 minutes; ten failures on one account in 15 minutes, from any address, block
that account for up to 15 minutes. A browser that completed a password sign-in before
carries a signed known-device cookie, so it can still sign in while its shared address is
locked by other people, as long as the account bucket has room. The cookie is not
authentication, a password change or reset invalidates it, and the account bucket always
applies, so it never raises the account ceiling; a cookie thief gains only a way past an
address lockout. Someone flooding an account can still delay its owner by up to 15 minutes.
See [docs/login-limits.md](docs/login-limits.md).

**Single sign-on (OIDC)** (Settings → Single sign-on, admins) signs people in with
Cloudflare Access or another OpenID Connect provider. A person must already have a
Bosun account: the first sign-in links it by verified email, then the identity is
locked to the provider's issuer and subject. Roles stay local and Bosun's own
two-step verification is skipped (the provider did it). OIDC-only mode forwards
everyone to the provider, but `/login?local=1` always keeps the local password form,
and `OIDC_DISABLE=1` is the break-glass switch. See
[docs/oidc-login.md](docs/oidc-login.md).

Destructive actions require a confirmation in the UI, which the API enforces with
`confirm: true`. Deleting a model also requires typing its name. These actions are
rate limited (20/min per user) and written to the audit log. Container references and
model names are validated before they reach a shell.

## Development

```bash
npm ci
npm run dev          # Next.js on :3000 (needs rqlite on :4001)
npm run ws           # terminal websocket server on :3002
node poller.js       # collector (needs MASTER_KEY)
npm test             # vitest unit tests
npm run typecheck && npm run lint
```

Shared collector code lives in `src/lib/collect/` as dependency-free CommonJS so
`poller.js`, `ws-server.js` and the Next.js server use the same implementation.

## Self-update

Settings → **Updates** keeps every node on the newest published image of a channel: **Stable** follows `main`, **Dev`
follows `dev`. While a rollout replaces a node, the Updates page and the cluster banner show that node as updating
instead of warning that it is offline; a stale rollout record stops doing that after 15 minutes.

- **Images.** The repository's image workflow (`.github/workflows/image.yml`) builds every push to `main` and `dev` (the
  build runs the tests, lint and the production build) and publishes `ghcr.io/<owner>/bosun:<branch>` and
  `:sha-<commit>`. Pull requests are built but not published. The first time, make the package public on GitHub
  (your profile → Packages → bosun → Package settings → Change visibility), so nodes can pull it without a login.
- **What runs where.** Each image knows its commit and branch (`/api/health` → `version`). The cluster leader checks the
  registry every 6 hours and posts *Bosun update available* in the bell when a node runs something else.
- **Requirements.** Each node's Bosun stack must be a Bosun stack: import it first (*Importing stacks from Portainer*,
  on the same node or from another one), and each node must know its server (it finds it by itself, or set it under
  Settings → Wake-on-LAN). The page lists anything missing.
- **Update all nodes.** The database is backed up into the data volume (`backups/`, the last 3 are kept), then the nodes
  are updated one at a time: on its host the new image is pulled, tagged as the image the Bosun service runs (for
  example `bosun:latest`, so the compose file stays as it is) and that service is re-created. Bosun waits until the node
  answers on the new version and is back in the cluster before the next one; the node you started from goes last and
  reports the result in the bell when it is back. If a node does not come back within 10 minutes the update stops there.
## Upgrading and rolling back

- Back up first: Settings → Database → Export, or copy the `bosun-data` volume.
- The 2.0 schema is a fresh start (see *Schema management*); version 2 (Wake-on-LAN, custom
  widgets) and version 3 (second MAC, per-node WoL sender) upgrade earlier versions in place automatically. To roll back, run the
  previous image against the previous volume or backup. The old image cannot read
  a 2.0 database.
