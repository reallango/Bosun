#!/bin/sh
# Docker (Linux), dataset: the example paths of a container's last file identity check. They expose the layout of
# the host, so this dataset needs docker.manage (identity_last has the counts and times for docker.view).
# Parameter: name.
fail() { echo "ERROR: $*"; exit 0; }
name=$BOSUN_PARAM_name
case "$name" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) fail 'invalid container name' ;; esac
[ "${#name}" -le 128 ] || fail 'invalid container name'
[ -n "${HOME:-}" ] || fail 'HOME is not set'
state="$HOME/.bosun/identity"
# Prefer the full result (it looks at old files too), then the quick one, then a result written before the split.
extract() {
  [ -f "$1" ] || return 1
  awk '
  {
    s = $0
    i = index(s, "\"examples\":[")
    if (i == 0) { print "[]"; exit }
    start = i + length("\"examples\":")
    depth = 0; instr = 0; esc = 0
    for (j = start; j <= length(s); j++) {
      c = substr(s, j, 1)
      if (instr) { if (esc) esc = 0; else if (c == "\\") esc = 1; else if (c == "\"") instr = 0; continue }
      if (c == "\"") { instr = 1; continue }
      if (c == "[") depth++
      else if (c == "]") { depth--; if (depth == 0) { print substr(s, start, j - start + 1); exit } }
    }
    print "[]"
  }
' "$1" 2>/dev/null
}
examples='[]'
for f in "$state/$name.last.full.json" "$state/$name.last.quick.json" "$state/$name.last.json"; do
  [ -f "$f" ] || continue
  ex=$(extract "$f")
  case "$ex" in \[*\]) ;; *) continue ;; esac
  case "$ex" in '[]') continue ;; esac
  examples=$ex
  break
done
printf '{"container":"%s","examples":%s}\n' "$name" "$examples"
