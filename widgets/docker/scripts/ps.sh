#!/bin/sh
# Docker (Linux): the containers of the host, one JSON object per line. The account Bosun connects
# with is in the docker group or can use sudo for docker; if neither works the widget says that Docker is not available.
# Only the fields the list shows are printed. Everyone with "See containers" gets this data (API keys too), so
# never add the start command, the labels, mounts or anything else that can carry secrets: those stay behind
# "Create and change containers" (the inspect script).
# `docker ps` prints a bare image id when the tag the container was created from now points at another image.
# Read the configured reference (`.Config.Image`) for those containers, so the Image column and the update join
# keep working; `ImageId` carries the actual image id they run.
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then echo 'Docker is not available to this account (not installed, not running, or no access)' >&2; exit 3; fi
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
$D ps -a --no-trunc --format '{"ID":{{json .ID}},"Names":{{json .Names}},"Image":{{json .Image}},"State":{{json .State}},"Status":{{json .Status}},"Ports":{{json .Ports}},"CreatedAt":{{json .CreatedAt}},"RunningFor":{{json .RunningFor}},"ComposeProject":{{json (.Label "com.docker.compose.project")}},"ComposeService":{{json (.Label "com.docker.compose.service")}}}' > "$tmp/rows"

# The ids of the rows whose image is a bare id (a 64-character id, or its short form).
awk '
  function idonly(v) { return v ~ /^sha256:[0-9a-fA-F]+$/ || (v ~ /^[0-9a-fA-F]+$/ && length(v) >= 12) }
  {
    id = ""; img = ""
    if (match($0, /"ID":"[^"]*"/)) { id = substr($0, RSTART, RLENGTH); sub(/^"ID":"/, "", id); sub(/"$/, "", id) }
    if (match($0, /"Image":"[^"]*"/)) { img = substr($0, RSTART, RLENGTH); sub(/^"Image":"/, "", img); sub(/"$/, "", img) }
    if (id != "" && img != "" && idonly(img)) print id
  }
' "$tmp/rows" | sort -u > "$tmp/bare"

if [ ! -s "$tmp/bare" ]; then cat "$tmp/rows"; exit 0; fi

set -f; set -- $(cat "$tmp/bare"); set +f
$D inspect --type container --format '{{.Id}}|{{.Config.Image}}|{{.Image}}' "$@" > "$tmp/facts" 2>/dev/null

awk -F '|' -v factsF="$tmp/facts" '
  function esc(s,   o, n, k, c) {
    o = ""; n = length(s)
    for (k = 1; k <= n; k++) { c = substr(s, k, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c < " " || c == "\177") o = o ""; else o = o c }
    return o
  }
  BEGIN {
    while ((getline l < factsF) > 0) { split(l, a, FS); cfg[a[1]] = a[2]; iid[a[1]] = a[3] }
  }
  {
    line = $0; id = ""
    if (match(line, /"ID":"[^"]*"/)) { id = substr(line, RSTART, RLENGTH); sub(/^"ID":"/, "", id); sub(/"$/, "", id) }
    if (id in cfg && cfg[id] != "" && match(line, /"Image":"[^"]*"/)) {
      line = substr(line, 1, RSTART - 1) "\"Image\":\"" esc(cfg[id]) "\"" substr(line, RSTART + RLENGTH)
      if (iid[id] != "") line = substr(line, 1, length(line) - 1) ",\"ImageId\":\"" esc(iid[id]) "\"}"
    }
    print line
  }
' "$tmp/rows"
