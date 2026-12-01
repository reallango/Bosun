#!/bin/sh
# Docker (Linux): the summary numbers of the dashboard widget, as `dotted.key=value` lines (a state probe).
# The Docker version, the number of compose stacks, how many containers run and how many are healthy, containers in an
# error state and their average uptime. The host also prints the image references and RepoDigests it knows locally;
# Bosun asks the registry itself and fills the docker.updates* fields. Nothing is pulled or restarted here.
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then echo 'docker.available=false'; exit 0; fi
echo 'docker.available=true'

version=$($D version --format '{{.Server.Version}}' 2>/dev/null | head -n 1 | tr -d '\r')
[ -n "$version" ] && printf 'docker.version=%s\n' "$version"

# One line per container: state, status, compose project. `docker ps` prints the health and the exit code inside Status
# ("Up 3 hours (healthy)", "Exited (1) 2 days ago", "Restarting (1) ...").
$D ps -a --no-trunc --format '{{.ID}}|{{.State}}|{{.Status}}|{{.Label "com.docker.compose.project"}}' 2>/dev/null | tr -d '\r' | awk -F '|' '
  function health(s) { if (s ~ /\(healthy\)/) return "healthy"; if (s ~ /\(unhealthy\)/) return "unhealthy"; if (s ~ /\(health: starting\)/) return "starting"; return "" }
  function exit_code(s) { if (match(s, /\([0-9]+\)/)) return substr(s, RSTART + 1, RLENGTH - 2) + 0; return 0 }
  $1 == "" { next }
  {
    total++
    if ($2 == "running") running++
    h = health($3)
    if (h != "") { health_total++; if (h == "healthy") healthy++ }
    e = ($2 == "restarting" || $2 == "dead") ? 1 : (($2 == "exited" && exit_code($3) != 0) ? 1 : 0)
    if (h == "unhealthy") e = 1
    if (e) errors++
    if ($4 != "") stacks[$4] = 1
  }
  END {
    stopped = total - running
    n = 0; for (s in stacks) n++
    printf "docker.total=%d\n", total
    printf "docker.running=%d\n", running
    printf "docker.stopped=%d\n", stopped
    printf "docker.stacks=%d\n", n
    printf "docker.split=%d running · %d stopped\n", running, stopped
    printf "docker.errors=%d\n", errors
    printf "docker.health_total=%d\n", health_total
    printf "docker.healthy=%d\n", healthy
    if (total > 0) {
      printf "docker.running_pct=%d\n", (running * 100 / total) + 0.5
      printf "docker.stopped_pct=%d\n", (stopped * 100 / total) + 0.5
    }
    if (health_total > 0) printf "docker.healthy_pct=%d\n", (healthy * 100 / health_total) + 0.5
  }'

# The average uptime of the running containers, in seconds (the time since each one started).
# Docker prints RFC3339Nano (2026-11-28T04:12:33.123456789Z); busybox date has no -d for that, so strip the
# fraction and Z, try busybox -D, then GNU -d.
epoch() {
  s=${1%%.*}; s=${s%Z}
  date -u -D '%Y-%m-%dT%H:%M:%S' -d "$s" +%s 2>/dev/null ||
    date -u -d "${s}Z" +%s 2>/dev/null
}
now=$(date +%s 2>/dev/null)
if [ -n "$now" ]; then
  sum=0; n=0
  for id in $($D ps -q 2>/dev/null); do
    started=$($D inspect --format '{{.State.StartedAt}}' "$id" 2>/dev/null | tr -d '\r')
    [ -n "$started" ] || continue
    t=$(epoch "$started")
    [ -n "$t" ] || continue
    [ "$t" -le "$now" ] || continue
    sum=$((sum + now - t)); n=$((n + 1))
  done
  [ "$n" -gt 0 ] && printf 'docker.avg_uptime=%d\n' $((sum / n))
fi

# What this host knows locally about the images its containers run. Bosun asks the registry itself over HTTPS and fills
# docker.updates, docker.updates_checked, docker.updates_unknown, docker.updates_needs_login, docker.updates_rate_limited,
# docker.updates_rate_limited_at and docker.updates_skipped from this list. Nothing is pulled; no token is read here.
tmp=$(mktemp -d 2>/dev/null) || exit 0
trap 'rm -rf "$tmp"' EXIT
local_image_rows "$tmp"
exit 0
