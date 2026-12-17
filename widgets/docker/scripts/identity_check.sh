#!/bin/sh
# Docker (Linux), dataset: how an image handles file ownership, for the File identity section of the container forms.
# Parameter: image.
# Output: {"local":bool,"image":"...","user":"<Config.User or empty>","runsAsRoot":bool,
#          "honorsPuid":"yes"|"likely"|"no"|"unknown","vendor":"...","reasons":["..."],
#          "suggestedMode":"env"|"user"|"groups"|"unknown"}
# The image may not be on this host: then "local" is false and the form says to pull it to check.
# The heuristics are documented in lib/identity.sh (ident_compat): a LinuxServer vendor/build label or PUID/PGID in the image's
# environment means it reads PUID/PGID (env mode); a non-empty Config.User that is not root means it already runs as that user
# (user mode); otherwise it starts as root and does not read PUID/PGID, so only group access can be arranged (groups mode).
fail() { echo "$*" >&2; exit 1; }
image=$BOSUN_PARAM_image
case "$image" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9._/:@-]*) fail 'invalid image reference' ;; esac
[ "${#image}" -le 255 ] || fail 'invalid image reference'
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then echo 'Docker is not available to this account (not installed, not running, or no access)' >&2; exit 3; fi
ident_compat "$image"
# A JSON string from the text in $1 (control characters are dropped, \ and " escaped).
jstr() {
  V=$1 awk 'BEGIN { s = ENVIRON["V"]; o = ""; n = length(s); for (i = 1; i <= n; i++) { c = substr(s, i, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c < " " || c == "\177") o = o ""; else o = o c } printf "\"%s\"", o }'
}
reasons=''
while IFS= read -r _r; do
  [ -z "$_r" ] || reasons="${reasons:+$reasons,}$(jstr "$_r")"
done <<EOF
$IC_REASONS
EOF
printf '{"local":%s,"image":%s,"user":%s,"runsAsRoot":%s,"honorsPuid":"%s","vendor":%s,"reasons":[%s],"suggestedMode":"%s"}\n' \
  "$IC_LOCAL" "$(jstr "$image")" "$(jstr "$IC_USER")" "$IC_ROOT" "$IC_PUID" "$(jstr "$IC_VENDOR")" "$reasons" "$IC_MODE"
