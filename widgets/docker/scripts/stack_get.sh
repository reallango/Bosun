#!/bin/sh
# Docker (Linux), dataset: the stored files of a stack as one JSON object, every field a string:
#   {"name","source" ("editor"|"git"|"external"),"repo","branch","file","yaml","env","override","identity","overrides"}
# "override" is the text of the override lines stack_deploy stored (svc.<service>.<key>=value and identity.<key>=value,
# bosun.override), "" when there are none. "identity" is only its identity.* lines and "overrides" only the others, so the
# Stack form can prefill its identity inputs without rewriting unknown lines.
# A Bosun-managed stack lives in $HOME/bosun-stacks/<name>/ (compose.yaml, .env, bosun.override, compose.override.yaml, bosun.meta,
# and repo/ for the git source).
# A stack Bosun did not create (external) is only known to docker compose: its yaml is read from the project's first config file
# when that file is readable, else it is empty. Parameter: name.
fail() { echo "$*" >&2; exit 1; }
name=$BOSUN_PARAM_name
case "$name" in ''|[!a-z0-9]*|*[!a-z0-9_-]*) fail 'invalid stack name' ;; esac
[ "${#name}" -le 63 ] || fail 'invalid stack name'
case "$HOME" in /*) ;; *) fail 'HOME is not set' ;; esac
# This dataset prints JSON on stdout: the skipped-Unraid line of the lib stays off it (UNRAID_QUIET).
UNRAID_QUIET=1
# Stack folders. On Unraid $HOME is RAM, so they live on the flash in Compose Manager's projects folder (small files only).
# Only root can read the flash: there every read of the folder goes through ufl.
SDIR=$HOME/bosun-stacks
if [ -r "$UNRAID_VERSION_FILE" ] && uprv test -d "$UNRAID_BOOT/config/plugins" 2>/dev/null; then
  SDIR=$UNRAID_BOOT/config/plugins/compose.manager/projects; UNRAID_FLASH=1
fi
DIR="$SDIR/$name"
# JSON-string helpers: control characters are dropped, \ and " escaped, newlines kept as \n (the text always ends with one).
jstr() { V=$1 awk 'BEGIN { s = ENVIRON["V"]; o = ""; n = length(s); for (i = 1; i <= n; i++) { c = substr(s, i, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c < " " || c == "\177") o = o ""; else o = o c } printf "\"%s\"", o }'; }
jfile() { # $1 = file, at most 1 MB of text
  ufl cat "$1" 2>/dev/null | head -c 1048576 | awk 'function esc(s,   o, i, c, n) { o = ""; n = length(s); for (i = 1; i <= n; i++) { c = substr(s, i, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c == "\t") o = o "\\t"; else if (c == "\r") o = o "\\r"; else if (c < " " || c == "\177") o = o ""; else o = o c } return o }
    BEGIN { printf "\"" } { printf "%s", esc($0) "\\n" } END { printf "\"" }'
}
jtext() { # the text on stdin as a JSON string, newlines kept as \\n
  awk 'function esc(s,   o, i, c, n) { o = ""; n = length(s); for (i = 1; i <= n; i++) { c = substr(s, i, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c == "\t") o = o "\\t"; else if (c == "\r") o = o "\\r"; else if (c < " " || c == "\177") o = o ""; else o = o c } return o }
    BEGIN { printf "\"" } { printf "%s", esc($0) "\\n" } END { printf "\"" }'
}
meta_get() { ufl cat "$DIR/bosun.meta" 2>/dev/null | while IFS= read -r l; do case "$l" in "$1="*) printf '%s' "${l#*=}"; return 0 ;; esac; done; }

if ufl test -d "$DIR" 2>/dev/null; then
  source=$(meta_get source); case "$source" in git) ;; *) source=editor ;; esac
  repo=$(meta_get repo); branch=$(meta_get branch); file=$(meta_get file)
  if [ "$source" = git ]; then
    case "$file" in ''|/*|*..*|*[!A-Za-z0-9._/-]*) yamlf='' ;; *) yamlf="$DIR/repo/$file" ;; esac
    # a link inside the repository must not lead the reader somewhere else
    if [ -n "$yamlf" ] && { ufl test -L "$yamlf" || ! ufl test -f "$yamlf"; }; then yamlf=''; fi
  else yamlf="$DIR/compose.yaml"; fi
  ovr_identity=''; ovr_rest=''
  # read through ufl like every other file of the stack folder: on Unraid only root can read the flash
  ovr_all=$(ufl cat "$DIR/bosun.override" 2>/dev/null)
  if [ -n "$ovr_all" ]; then
    ovr_identity=$(printf '%s\n' "$ovr_all" | sed -n '/^identity\./p')
    ovr_rest=$(printf '%s\n' "$ovr_all" | sed -n '/^identity\./!p')
  fi
  printf '{"name":%s,"source":%s,"repo":%s,"branch":%s,"file":%s,"yaml":%s,"env":%s,"override":%s,"identity":%s,"overrides":%s}\n' \
    "$(jstr "$name")" "$(jstr "$source")" "$(jstr "$repo")" "$(jstr "$branch")" "$(jstr "$file")" "$(jfile "$yamlf")" "$(jfile "$DIR/.env")" "$(jfile "$DIR/bosun.override")" \
    "$(printf '%s' "$ovr_identity" | jtext)" "$(printf '%s' "$ovr_rest" | jtext)"
  exit 0
fi

# external: only docker compose knows it
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then echo 'Docker is not available to this account (not installed, not running, or no access)' >&2; exit 3; fi
cfg=$($D compose ls -a --format json 2>/dev/null | sed 's/},{/}\n{/g' | grep "\"Name\":\"$name\"" | head -n 1 | sed -n 's/.*"ConfigFiles":"\([^"]*\)".*/\1/p')
found=$($D ps -a --filter "label=com.docker.compose.project=$name" -q 2>/dev/null | head -n 1)
[ -n "$cfg" ] || [ -n "$found" ] || fail "stack $name not found"
first=${cfg%%,*}
case "$first" in /*) ;; *) first='' ;; esac
printf '{"name":%s,"source":"external","repo":"","branch":"","file":"","yaml":%s,"env":"","override":"","identity":"","overrides":""}\n' "$(jstr "$name")" "$(jfile "$first")"
