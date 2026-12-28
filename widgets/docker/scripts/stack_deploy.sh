#!/bin/sh
# Docker (Linux): deploys a compose stack (`docker compose -p <name> up -d --remove-orphans`) and stores its files under
# $HOME/bosun-stacks/<name>/ (compose.yaml, .env, bosun.meta, and repo/ for the git source).
# Parameters: name, source (editor|git), yaml (text, editor), env (text, .env lines, may be empty), repo, branch, file
# (git; "-" or empty = not given), pull (true/false: pull the images before starting), start (now|later: later stores the stack and
# starts it from a background job on the host a few seconds after this session ends, for a stack that contains the asking Bosun).
# Nothing is stored or started before the compose file has been read by `docker compose config` and checked for risky
# options (privileged, host namespaces and network, extra capabilities, devices, security options, sysctls, host-path or socket
# mounts); those need allow_risky=true, which the caller only passes with the elevated permission. For the git source a
# refused or invalid update is rolled back (the previous commit is restored). stack_action only ever runs checked files.
# Git over https only. Credentials (see "git credentials") go to the repository's own host only, as a Basic Authorization header
# through the environment of git (never on a command line, in a URL, in a file or in the output).
# Override (text, may be empty): lines `svc.<service>.<key>=<value>` with the key container_name (one) or port, volume, network
# (repeatable; each list REPLACES the list of the compose file for that service; a line with an empty value replaces it by nothing).
# They are written as compose.override.yaml (`!override` tags: Docker Compose 2.24 or newer) next to the stored compose file, passed
# as a second -f file, and the risky check below reads the MERGED configuration. The lines themselves are stored as bosun.override
# (stack_get returns them as "override"). No lines: no override file, and an old one is removed.
# A `network` line that names a network the compose file does not declare adds it to the override as an external network
# (`networks: <name>: external: true`), so it must already exist on the host (for example a shared `ainet`).
# Identity (text, may be empty): lines `identity.<key>=<value>` are merged into the same compose.override.yaml as plain
# environment, group_add, labels and (for identity.user) user entries for every service.
# Progress: PROGRESS n/5 lines and plain `[step] text` lines that say what happens.
fail() { printf 'ERROR: %s\n' "$*"; exit 0; }
# >>> git credentials (the same text in stack_deploy.sh, stack_action.sh, git_branches.sh, git_files.sh and git_services.sh; a test compares them)
# Bosun resolves the Git credential entry for this repository before the script runs: the entry of the host with the longest
# matching owner/repository scope, limited to the servers it is allowed on. Only that entry's fields arrive, as
# BOSUN_CRED_GIT_HOST, _SCOPE, _USERNAME and _TOKEN. They are taken out of the environment at once, so git, docker and compose
# never inherit them. git_auth <https url> sets AUTH to the Basic Authorization header for exactly that repository's host, or ''
# when the entry is for another host; it reaches git only through gitrun's environment.
GIT_HOST=${BOSUN_CRED_GIT_HOST-}; GIT_USER=${BOSUN_CRED_GIT_USERNAME-}; GIT_TOKEN=${BOSUN_CRED_GIT_TOKEN-}
# Bosun picks the entry with a case-insensitive host, so the comparison below must be case-insensitive too.
GIT_HOST=$(printf '%s' "$GIT_HOST" | tr 'A-Z' 'a-z')
unset BOSUN_CRED_GIT_HOST BOSUN_CRED_GIT_SCOPE BOSUN_CRED_GIT_USERNAME BOSUN_CRED_GIT_TOKEN
git_auth() {
  AUTH=''
  gh=${1#https://}; gh=${gh%%/*}; gh=$(printf '%s' "$gh" | tr 'A-Z' 'a-z')
  cred=$GIT_TOKEN
  [ -z "$cred" ] || [ -z "$GIT_HOST" ] || [ "$GIT_HOST" = "$gh" ] || cred=''
  [ -n "$cred" ] || return 0
  case "$cred" in *[!A-Za-z0-9_.~+/=:@-]*) cred=''; fail 'a Git credential has unexpected characters' ;; esac
  case "$cred" in
    *:*) pair=$cred ;;
    *) u=$GIT_USER; if [ -z "$u" ]; then case "$gh" in github.com) u=x-access-token ;; bitbucket.org) u=x-token-auth ;; *gitlab*) u=oauth2 ;; *) u=git ;; esac; fi; pair="$u:$cred" ;;
  esac
  if command -v base64 >/dev/null 2>&1; then b64=$(printf '%s' "$pair" | base64 | tr -d '\n')
  elif command -v openssl >/dev/null 2>&1; then b64=$(printf '%s' "$pair" | openssl base64 -A)
  else fail 'neither base64 nor openssl is available to prepare the Git credential'; fi
  AUTH="Authorization: Basic $b64"
  cred=''; pair=''; b64=''
}
# <<< git credentials
name=$BOSUN_PARAM_name; source=$BOSUN_PARAM_source
repo=$BOSUN_PARAM_repo; branch=$BOSUN_PARAM_branch; file=$BOSUN_PARAM_file
credential=${BOSUN_PARAM_credential:-auto}
[ "$repo" != - ] || repo=; [ "$branch" != - ] || branch=; [ "$file" != - ] || file=
case "$name" in ''|[!a-z0-9]*|*[!a-z0-9_-]*) fail 'invalid stack name (lower-case letters, digits, - and _; at most 63 characters)' ;; esac
[ "${#name}" -le 63 ] || fail 'invalid stack name (at most 63 characters)'
case "$source" in editor|git) ;; *) fail 'the source must be editor or git' ;; esac
case "$HOME" in /*) ;; *) fail 'HOME is not set' ;; esac
if own_mode; then
  [ "$source" = editor ] || own_fail 'Only a compose file supplied as text is available under docker.own; use docker.manage for git sources'
  [ -z "${BOSUN_PARAM_override-}" ] || own_fail 'The override lines are not available under docker.own'
  [ -z "${BOSUN_PARAM_identity-}" ] || own_fail 'The identity lines are not available under docker.own'
  case "${BOSUN_PARAM_env-}" in *[![:space:]]*) own_fail 'A .env file is not available under docker.own; set environment values in the compose file' ;; esac
  so_raw_checks
fi

if [ "$source" = editor ]; then
  case "$BOSUN_PARAM_yaml" in *[![:space:]]*) ;; *) fail 'the compose file is empty' ;; esac
  # The bosun.own.* labels are Bosun's; a compose service label with that prefix could impersonate another caller.
  case "$BOSUN_PARAM_yaml" in *bosun.own.*) fail 'the bosun.own.* label prefix is reserved for Bosun' ;; esac
  case "${BOSUN_PARAM_override-}" in *bosun.own.*) fail 'the bosun.own.* label prefix is reserved for Bosun' ;; esac
else
  case "$repo" in https://*) ;; *) fail 'repo: use an https:// address' ;; esac
  rr=${repo#https://}
  case "$rr" in */*) ;; *) fail 'repo: use https://host/owner/name' ;; esac
  rhost=${rr%%/*}; rpath=${rr#*/}
  case "$rhost" in *@*) fail 'repo: invalid host' ;; esac
rport=''; case "$rhost" in *:*) rport=${rhost##*:}; rhost=${rhost%:*}; case "$rport" in ''|*[!0-9]*) fail 'repo: invalid port' ;; esac ;; esac
case "$rhost" in ''|-*|.*|*[!A-Za-z0-9.-]*|*..*) fail 'repo: invalid host' ;; esac
  case "$rpath" in ''|/*|*..*|*[!A-Za-z0-9._/-]*) fail 'repo: invalid path' ;; esac
  [ "${#repo}" -le 300 ] || fail 'repo: too long'
  case "$branch" in ''|-*|*..*|*[!A-Za-z0-9._/-]*) fail 'branch: use letters, digits and . _ / - only' ;; esac
  [ "${#branch}" -le 100 ] || fail 'branch: too long'
  case "$file" in ''|-*|/*|*..*|*[!A-Za-z0-9._/-]*) fail 'file: a relative path inside the repository (letters, digits and . _ / - only)' ;; esac
  [ "${#file}" -le 200 ] || fail 'file: too long'
  git_auth "$repo"
fi

# Stack folders. On Unraid $HOME is RAM, so they live on the flash in Compose Manager's projects folder (small files only).
# Only root can read and write the flash: there every file command of the folder goes through ufl, and compose runs as root
# too, because the client has to read the compose file.
SDIR=$HOME/bosun-stacks
if [ -r "$UNRAID_VERSION_FILE" ] && uprv test -d "$UNRAID_BOOT/config/plugins" 2>/dev/null; then
  SDIR=$UNRAID_BOOT/config/plugins/compose.manager/projects; UNRAID_FLASH=1
fi
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || { echo 'ERROR: Docker is not available to this account'; exit 0; }
$D compose version >/dev/null 2>&1 || fail 'Docker Compose (the docker compose plugin) is not installed on this host'
[ "$UNRAID_FLASH" != 1 ] || D='sudo -n docker'

# ---- the override lines become a compose.override.yaml text (validated before anything is stored) ----
OVR=${BOSUN_PARAM_override-}; OVRYAML=''
IDT=${BOSUN_PARAM_identity-}
case "$IDT" in *[![:space:]]*) OVR=$(printf '%s\n%s' "$OVR" "$IDT") ;; esac
case "$OVR" in *[![:space:]]*)
  ovrp=$(mktemp) || fail 'cannot create a temporary file'
  cat > "$ovrp" <<'BOSUN_AWK_END'
function bad(m) { print "ERR " m; failed = 1; exit }
function rng(s) { return s ~ /^[0-9]+(-[0-9]+)?$/ }
function isip4(s) { return s ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ }
function validname(s) { return s ~ /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/ && length(s) <= 128 }
function chkport(p,   a, n, rest) {
  sub(/\/(tcp|udp|sctp)$/, "", p)
  if (p ~ /^\[/) {
    if (p !~ /^\[[0-9a-fA-F:]+\]:/) return 0
    rest = substr(p, index(p, "]:") + 2); n = split(rest, a, ":")
    return n == 2 && (a[1] == "" || rng(a[1])) && rng(a[2])
  }
  n = split(p, a, ":")
  if (n == 1) return rng(a[1])
  if (n == 2) return rng(a[1]) && rng(a[2])
  if (n == 3) return isip4(a[1]) && (a[2] == "" || rng(a[2])) && rng(a[3])
  return 0
}
function lst(s, key, yk,   n, j, r) {
  if (!((s, key) in has)) return ""
  n = cnt[s, key] + 0
  if (n == 0) return "    " yk ": !override []\n"
  r = "    " yk ": !override\n"
  for (j = 1; j <= n; j++) r = r "      - \"" item[s, key, j] "\"\n"
  return r
}
{
  sub(/\r$/, ""); lineno++
  if (lineno > 200) bad("the override has too many lines (at most 200)")
  if ($0 ~ /^[ \t]*$/ || $0 ~ /^#/) next
  if (length($0) > 1000) bad("override line " lineno " is longer than 1000 characters")
  p = index($0, "=")
  if (p == 0) bad("override line " lineno " has no '='")
  k = substr($0, 1, p - 1); v = substr($0, p + 1)
  if (k ~ /^identity\./) next
  if (k !~ /^svc\.[A-Za-z0-9][A-Za-z0-9_.-]*\.(container_name|port|volume|network)$/) bad("override line " lineno ": use svc.<service>.<container_name|port|volume|network>=value")
  key = k; sub(/^.*\./, "", key); svc = k; sub(/^svc\./, "", svc); sub(/\.[^.]*$/, "", svc)
  if (v ~ /[^ -~]/ || v ~ /["\\$]/) bad("override line " lineno ": the value has characters that are not allowed (quotes, backslash, $, control characters)")
  if (!(svc in seen)) { seen[svc] = 1; order[++ns] = svc }
  if (key == "container_name") {
    if (v == "") next
    if (!validname(v)) bad("override line " lineno ": container_name: use letters, digits, _ . - only")
    if ((svc SUBSEP "cn") in set) bad("override: container_name is given twice for " svc)
    set[svc SUBSEP "cn"] = v; next
  }
  has[svc, key] = 1
  if (v == "") next
  if (key == "port") { if (!chkport(v)) bad("override line " lineno ": port: use [hostip:]hostport:containerport[/tcp|udp]") }
  else if (key == "volume") {
    n = split(v, a, ":")
    if (n < 2 || n > 3) bad("override line " lineno ": volume: use source:target[:ro]")
    if (a[2] !~ /^\//) bad("override line " lineno ": volume: the target must be an absolute path")
    if (n == 3 && a[3] != "ro" && a[3] != "rw") bad("override line " lineno ": volume: the mode can only be ro or rw")
    if (a[1] ~ /^\//) { }
    else if (a[1] ~ /^\.\//) { if (a[1] ~ /(^|\/)\.\.(\/|$)/) bad("override line " lineno ": volume: .. is not allowed in a relative path") }
    else if (!validname(a[1])) bad("override line " lineno ": volume: the source must be a volume name, an absolute path or a path starting with ./")
  }
  else if (!validname(v)) bad("override line " lineno ": network: invalid network name")
  cnt[svc, key]++; item[svc, key, cnt[svc, key]] = v
}
END {
  if (failed) exit
  out = ""
  for (i = 1; i <= ns; i++) {
    s = order[i]; body = ""
    if ((s SUBSEP "cn") in set) body = body "    container_name: \"" set[s SUBSEP "cn"] "\"\n"
    body = body lst(s, "port", "ports") lst(s, "volume", "volumes") lst(s, "network", "networks")
    if (body != "") out = out "  \"" s "\":\n" body
  }
  if (out != "") printf "%s", out
}
BOSUN_AWK_END
  OVRYAML=$(printf '%s\n' "$OVR" | awk -f "$ovrp"); rm -f "$ovrp"
  case "$OVRYAML" in 'ERR '*) fail "${OVRYAML#ERR }" ;; esac
  # One `services:` document with one block per service: the svc.* blocks and the identity blocks are merged by service name.
  merge_services() { # $1, $2: service blocks (`  "name":` followed by its body); prints one `services:` document
    printf '%s\n%s\n' "$1" "$2" | awk '
      function flush() {
        if (svc == "") return
        if (!(svc in seen)) { seen[svc] = 1; order[++n] = svc }
        body[svc] = body[svc] text
        svc = ""; text = ""
      }
      /^services:$/ { next }
      /^  "[A-Za-z0-9][A-Za-z0-9_.-]*":$/ {
        flush(); svc = $0; sub(/^  "/, "", svc); sub(/":$/, "", svc); next
      }
      { if (svc != "") text = text $0 "\n"; else if ($0 !~ /^[ \t]*$/) other = other $0 "\n" }
      END {
        flush()
        if (n == 0 && other == "") exit
        print "services:"
        for (i = 1; i <= n; i++) { print "  \"" order[i] "\":"; printf "%s", body[order[i]] }
        if (other != "") printf "%s", other
      }'
  }
  idp=$(mktemp) || fail 'cannot create a temporary file'
  cat > "$idp" <<'BOSUN_ID_AWK_END'
function bad(m) { print "ERR " m; failed = 1; exit }
function isnum(s) { return s ~ /^[0-9]+$/ }
function isid(s) { return isnum(s) && length(s) <= 5 && s + 0 >= 1 && s + 0 <= 65535 }
function isgid(s) { return isnum(s) && length(s) <= 5 && s + 0 <= 65535 }
function isumask(s) { return s ~ /^[0-7][0-7][0-7]([0-7])?$/ }
function validname(s) { return s ~ /^[A-Za-z0-9][A-Za-z0-9_.-]*$/ && length(s) <= 128 }
{
  sub(/\r$/, ""); lineno++
  if ($0 ~ /^[ \t]*$/ || $0 ~ /^#/) next
  p = index($0, "="); if (p == 0) next
  k = substr($0, 1, p - 1); v = substr($0, p + 1)
  if (k !~ /^identity\./) next
  if (k !~ /^identity\.(preset|uid|gid|umask|groups|mode|user)$/) bad("override line " lineno ": use identity.preset, identity.uid, identity.gid, identity.umask, identity.groups, identity.mode or identity.user")
  if (v ~ /[^ -~]/ || v ~ /["\\$]/) bad("override line " lineno ": the value has characters that are not allowed (quotes, backslash, $, control characters)")
  if (k in seen) bad("override line " lineno ": " k " is given twice")
  seen[k] = 1; val[k] = v; n++
}
END {
  if (failed) exit
  if (n == 0) exit
  if (!("identity.preset" in val) || val["identity.preset"] == "") bad("identity.preset: choose unraid, unraid-open or custom")
  pv = val["identity.preset"]
  if (pv != "none" && pv != "unraid" && pv != "unraid-open" && pv != "custom") bad("identity.preset: use unraid, unraid-open or custom")
  if (pv == "none") exit
  if (pv == "unraid" || pv == "unraid-open") {
    if (("identity.uid" in val) && val["identity.uid"] != "") bad("identity.uid: only the custom preset uses the fields")
    if (("identity.gid" in val) && val["identity.gid"] != "") bad("identity.gid: only the custom preset uses the fields")
    if (("identity.umask" in val) && val["identity.umask"] != "") bad("identity.umask: only the custom preset uses the fields")
    if (pv == "unraid") { val["identity.uid"] = "99"; val["identity.gid"] = "100"; val["identity.umask"] = "002" }
    else { val["identity.uid"] = "99"; val["identity.gid"] = "100"; val["identity.umask"] = "000" }
  }
  if (("identity.uid" in val) && val["identity.uid"] != "") {
    if (val["identity.uid"] ~ /^0+$/) bad("root cannot be a file identity; use the container's own settings if you really need root")
    if (!isid(val["identity.uid"])) bad("identity.uid: use a number from 1 to 65535")
  }
  if (("identity.gid" in val) && val["identity.gid"] != "") {
    if (val["identity.gid"] ~ /^0+$/) bad("root cannot be a file identity; use the container's own settings if you really need root")
    if (!isid(val["identity.gid"])) bad("identity.gid: use a number from 1 to 65535")
  }
  if (("identity.umask" in val) && val["identity.umask"] != "" && !isumask(val["identity.umask"])) bad("identity.umask: use 3 or 4 octal digits, such as 002")
  if (("identity.groups" in val) && val["identity.groups"] != "") {
    ng = split(val["identity.groups"], ga, ",")
    for (i = 1; i <= ng; i++) if (ga[i] == "" || !isgid(ga[i])) bad("identity.groups: use comma-separated numeric group ids (0 to 65535)")
  }
  mode = (("identity.mode" in val) && val["identity.mode"] != "") ? val["identity.mode"] : "env"
  if (mode != "env" && mode != "user" && mode != "env+user" && mode != "groups") bad("identity.mode: use env, user, env+user or groups")
  val["identity.mode"] = mode
  if (mode == "env" || mode == "user" || mode == "env+user") {
    if (!(("identity.uid" in val) && val["identity.uid"] != "")) bad("identity.uid: give the user id of the file identity (or use the groups mode)")
    if (!(("identity.gid" in val) && val["identity.gid"] != "")) bad("identity.gid: give the group id of the file identity (or use the groups mode)")
  }
  if (mode == "groups" && !(("identity.gid" in val) && val["identity.gid"] != "") && !(("identity.groups" in val) && val["identity.groups"] != "")) bad("identity.groups: the groups mode needs identity.gid or identity.groups")
  if (("identity.user" in val) && val["identity.user"] != "") {
    nu = split(val["identity.user"], ua, ",")
    for (i = 1; i <= nu; i++) if (ua[i] == "" || !validname(ua[i])) bad("identity.user: use comma-separated service names")
  }
  if ((mode == "user" || mode == "env+user") && (!(("identity.user" in val)) || val["identity.user"] == "")) bad("name the services that should run as that user (identity.user=svc1,svc2): forcing it on every service would break images that need root")
  split("identity.preset identity.uid identity.gid identity.umask identity.groups identity.mode identity.user", ko, " ")
  for (i = 1; i <= 7; i++) if (ko[i] in val) print "IDENT " ko[i] "=" val[ko[i]]
}
BOSUN_ID_AWK_END
  IDOUT=$(printf '%s\n' "$OVR" | awk -f "$idp"); rm -f "$idp"
  case "$IDOUT" in 'ERR '*) fail "${IDOUT#ERR }" ;; esac
  ID_PRESET=''; ID_UID=''; ID_GID=''; ID_UMASK=''; ID_GROUPS=''; ID_MODE=''; ID_USER=''
  while IFS= read -r _idl; do
    case "$_idl" in 'IDENT '*) _idkv=${_idl#IDENT }; _idv=${_idkv#*=}; _idk=${_idkv%%=*}
      case "$_idk" in
        identity.preset) ID_PRESET=$_idv ;;
        identity.uid) ID_UID=$_idv ;;
        identity.gid) ID_GID=$_idv ;;
        identity.umask) ID_UMASK=$_idv ;;
        identity.groups) ID_GROUPS=$_idv ;;
        identity.mode) ID_MODE=$_idv ;;
        identity.user) ID_USER=$_idv ;;
      esac ;;
    esac
  done <<EOF
$IDOUT
EOF
  if [ -n "$OVRYAML" ]; then
    # `!override` needs Docker Compose 2.24
    cv=$($D compose version --short 2>/dev/null | tail -n 1); cv=${cv#v}; cmaj=${cv%%.*}; crest=${cv#*.}; cmin=${crest%%.*}
    case "$cmaj$cmin" in ''|*[!0-9]*) ;; *)
      if [ "$cmaj" -lt 2 ] || { [ "$cmaj" -eq 2 ] && [ "$cmin" -lt 24 ]; }; then
        fail "Overriding ports, volumes, networks or the container name needs Docker Compose 2.24 or newer (this host has $cv)"
      fi ;;
    esac
  fi ;;
esac

errf=$(mktemp) || fail 'cannot create a temporary file'
# >>> stack lock (the same text in stack_deploy.sh, stack_action.sh and stack_remove.sh; a test compares them)
# One operation per stack at a time: deploy, update, remove and the compose operations all take this lock, so two of them
# never work on the same stack folder at once. A lock left by a process that is gone (a cancelled job) is taken over.
LOCK="$HOME/bosun-stacks/.lock-$name"
mkdir -p "$HOME/bosun-stacks" 2>"$errf"
# A folder that cannot be written to (left root-owned by an earlier run, a read-only or full filesystem) is not a lock
# conflict, so say what is actually wrong instead of "another operation is running".
if [ ! -d "$HOME/bosun-stacks" ] || [ ! -w "$HOME/bosun-stacks" ]; then
  _owner=$(stat -c %U "$HOME/bosun-stacks" 2>/dev/null) || _owner=$(ls -ld "$HOME/bosun-stacks" 2>/dev/null | awk '{print $3}')
  fail "cannot use the stack folder $HOME/bosun-stacks: it is not writable by $(id -un) (owner: ${_owner:-unknown}); fix its ownership or permissions, or remove it if nothing in it is needed"
fi
take_lock() { mkdir "$LOCK" 2>"$errf" && echo $$ > "$LOCK/pid"; }
lock_create_failed() {
  _why=$(tr -d '\r' < "$errf" 2>/dev/null | sed '/^$/d' | head -n 1)
  fail "cannot create the lock for stack $name in $HOME/bosun-stacks${_why:+: $_why}"
}
if ! take_lock; then
  lp=$(cat "$LOCK/pid" 2>/dev/null); case "$lp" in ''|*[!0-9]*) lp='' ;; esac
  busy="another operation is running on the stack $name; try again when it has finished"
  if [ -n "$lp" ] && kill -0 "$lp" 2>/dev/null; then fail "$busy"; fi
  # no pid yet: another run may have just taken it, so only a lock older than a minute counts as left over
  if [ -z "$lp" ] && [ -n "$(find "$LOCK" -maxdepth 0 -mmin -1 2>/dev/null)" ]; then fail "$busy"; fi
  [ -e "$LOCK" ] || lock_create_failed
  rm -rf "$LOCK"; take_lock || { [ -e "$LOCK" ] || lock_create_failed; fail "$busy"; }
fi
trap 'rm -f "$errf"; rm -rf "$LOCK"' EXIT
# <<< stack lock

lastline() { tr -d '\r' < "$errf" | sed '/^$/d' | tail -n 3 | tr '\n' ' ' | cut -c1-400; }

umask 077
nl='
'
DIR="$SDIR/$name"
NEWDIR=0; ufl test -d "$DIR" || NEWDIR=1
ufl mkdir -p "$DIR" || fail 'cannot create the stack folder'
GITFRESH=0; GITPREV=''
undo() { # a failed or refused deployment leaves the stack as it was
  ufl rm -f "$DIR/compose.yaml.new" "$DIR/.env.new" "$DIR/compose.override.yaml.new" "$DIR/bosun.own.yaml.new" "$DIR/bosun.override.new"
  if [ "$NEWDIR" -eq 1 ]; then ufl rm -rf "$DIR"
  elif [ "$source" = git ]; then
    if [ "$GITFRESH" -eq 1 ]; then ufl rm -rf "$DIR/repo"
    elif [ -n "$GITPREV" ]; then ugit -C "$DIR/repo" reset --hard "$GITPREV" >/dev/null 2>&1; fi
  fi
}
die() { undo; fail "$*"; }

gitrun() { ugit "$@"; } # the token reaches git only through its environment (see ugit)
dc() { # the compose file, the override file and the ownership label file when they exist, and the .env file
  _df="-f $CF"
  [ -z "$OF" ] || _df="$_df -f $OF"
  [ -z "$LF" ] || _df="$_df -f $LF"
  [ -z "$EF" ] || _df="$_df --env-file $EF"
  # shellcheck disable=SC2086
  $D compose -p "$name" --project-directory "$PD" $_df "$@"
}

echo 'PROGRESS 1/5'
EF=''; OF=''; LF=''
if [ "$source" = editor ]; then
  echo '[step] Reading the compose file'
  _y=$BOSUN_PARAM_yaml; case "$_y" in *"$nl") ;; *) _y="$_y$nl" ;; esac
  printf '%s' "$_y" | ufl_write "$DIR/compose.yaml.new" || die 'cannot write the compose file'
  CF="$DIR/compose.yaml.new"; PD=$DIR
else
  command -v git >/dev/null 2>&1 || die 'git is not installed on this host'
  if ufl test -d "$DIR/repo/.git" 2>/dev/null && [ "$(gitrun -C "$DIR/repo" config --get remote.origin.url 2>/dev/null)" = "$repo" ]; then
    echo "[step] Fetching $branch from $repo"
    GITPREV=$(gitrun -C "$DIR/repo" rev-parse HEAD 2>/dev/null)
    gitrun -C "$DIR/repo" fetch --depth 1 origin "$branch" >/dev/null 2>"$errf" || die "git fetch failed: $(lastline)"
    gitrun -C "$DIR/repo" reset --hard FETCH_HEAD >/dev/null 2>"$errf" || die "git checkout failed: $(lastline)"
  else
    echo "[step] Cloning $repo ($branch)"
    ufl rm -rf "$DIR/repo"; GITFRESH=1
    gitrun clone --depth 1 --single-branch --branch "$branch" -- "$repo" "$DIR/repo" >/dev/null 2>"$errf" || die "git clone failed: $(lastline)"
  fi
  CF="$DIR/repo/$file"
  # the compose file must be a regular file inside the checkout (not a link out of it)
  if ufl test -L "$CF" || ! ufl test -f "$CF"; then die "the file $file was not found in the repository"; fi
  real=$(ufl_sh 'cd "$1" 2>/dev/null && pwd -P' "$(dirname "$CF")"); root=$(ufl_sh 'cd "$1" 2>/dev/null && pwd -P' "$DIR/repo")
  case "$real/" in "$root"/*) ;; *) die "the file $file is outside the repository" ;; esac
  PD=$(dirname "$CF")
fi
case "$BOSUN_PARAM_env" in *[![:space:]]*)
  _e=$BOSUN_PARAM_env; case "$_e" in *"$nl") ;; *) _e="$_e$nl" ;; esac
  printf '%s' "$_e" | ufl_write "$DIR/.env.new" || die 'cannot write the .env file'
  EF="$DIR/.env.new" ;;
esac
# ---- the stack's file identity ----
# Every service of the stack gets plain-merge entries (no !override), so the compose file's own environment, labels and
# group_add are kept and merged. Only the services named by identity.user get `user:`.
IDYAML=''
if [ -n "$ID_PRESET" ] && [ "$ID_PRESET" != none ]; then
  echo '[step] Reading the services for the file identity'
  if ufl cat "$CF" 2>/dev/null | grep -q 'bosun\.own\.'; then fail 'the bosun.own.* label prefix is reserved for Bosun'; fi
  idsvcs=$( OF=''; dc config --services 2>"$errf" | tr -d '\r' | tr '\n' ' ')
  case "$idsvcs" in *[![:space:]]*) ;; *) die 'the compose file has no services for the file identity' ;; esac
  _iuser=''
  if [ -n "$ID_USER" ]; then
    _iur=$ID_USER
    while :; do
      case "$_iur" in *,*) _iu=${_iur%%,*}; _iur=${_iur#*,} ;; *) _iu=$_iur; _iur='' ;; esac
      [ -n "$_iu" ] || die 'identity.user: use comma-separated service names'
      case " $idsvcs " in *" $_iu "*) ;; *) die "identity.user: the service $_iu is not in the compose file" ;; esac
      _iuser="${_iuser:+$_iuser,}$_iu"
      [ -n "$_iur" ] || break
    done
  fi
  ID_USER=$_iuser
  _iusers=$(printf '%s' "$ID_USER" | tr ',' ' ')
  # What the compose file itself sets that the identity replaces, for the deploy message.
  _base=$( OF=''; dc config --format json 2>/dev/null)
  _ovrmsg=''
  if [ -n "$_base" ]; then
    while read -r _os _ok _ov; do
      [ -n "$_os" ] || continue
      case "$ID_MODE" in env|env+user) ;; *) continue ;; esac
      case " PUID PGID UMASK " in *" $_ok "*) ;; *) continue ;; esac
      [ "$_ok" != UMASK ] || [ -n "$ID_UMASK" ] || continue
      _ovrmsg="${_ovrmsg:+$_ovrmsg, }$_os ($_ok)"
    done <<EOF
$(printf '%s\n' "$_base" | awk '
  function ikey(l,   k) { k = l; sub(/^ *"/, "", k); sub(/".*/, "", k); return k }
  function ival(l,   s) { s = l; sub(/^[^:]*: */, "", s); sub(/,$/, "", s); if (s ~ /^".*"$/) s = substr(s, 2, length(s) - 2); return s }
  BEGIN { sec = ""; svc = ""; inenv = 0 }
  {
    line = $0; match(line, /^ */); ind = RLENGTH
    if (ind == 2 && line ~ /^  "/) { sec = ikey(line); inenv = 0; next }
    if (sec != "services") next
    if (ind == 4) { svc = ikey(line); inenv = 0; next }
    if (ind == 6) { k = ikey(line); inenv = (k == "environment" && line ~ /\{$/); next }
    if (inenv && ind == 8) print svc " " ikey(line) " " ival(line)
  }')
EOF
  fi
  [ -z "$_ovrmsg" ] || echo "[step] Overridden by the stack's file identity: $_ovrmsg"
  _iy=''
  for _is in $idsvcs; do
    case "$_is" in ''|[!A-Za-z0-9]*|*[!A-Za-z0-9_.-]*) die "the compose file names an invalid service: $_is" ;; esac
    _iy="$_iy  \"$_is\":
"
    case "$ID_MODE" in
      env|env+user)
        _iy="$_iy    environment:
      PUID: \"$ID_UID\"
      PGID: \"$ID_GID\"
"
        [ -z "$ID_UMASK" ] || _iy="$_iy      UMASK: \"$ID_UMASK\"
"
        ;;
    esac
    _igids=''
    [ "$ID_MODE" = groups ] && [ -n "$ID_GID" ] && _igids=$ID_GID
    [ -z "$ID_GROUPS" ] || _igids="${_igids:+$_igids,}$ID_GROUPS"
    if [ -n "$_igids" ]; then
      _iy="$_iy    group_add:
"
      _igr=$_igids
      while :; do
        case "$_igr" in *,*) _igg=${_igr%%,*}; _igr=${_igr#*,} ;; *) _igg=$_igr; _igr='' ;; esac
        _iy="$_iy      - \"$_igg\"
"
        [ -n "$_igr" ] || break
      done
    fi
    _iy="$_iy    labels:
"
    [ -z "$ID_UID" ] || _iy="$_iy      bosun.identity.uid: \"$ID_UID\"
"
    [ -z "$ID_GID" ] || _iy="$_iy      bosun.identity.gid: \"$ID_GID\"
"
    [ -z "$ID_UMASK" ] || _iy="$_iy      bosun.identity.umask: \"$ID_UMASK\"
"
    [ -z "$ID_GROUPS" ] || _iy="$_iy      bosun.identity.groups: \"$ID_GROUPS\"
"
    _iy="$_iy      bosun.identity.mode: \"$ID_MODE\"
      bosun.identity.preset: \"$ID_PRESET\"
"
    case "$ID_MODE" in
      user|env+user) case " $_iusers " in *" $_is "*) _iy="$_iy    user: \"$ID_UID:$ID_GID\"
" ;; esac ;;
    esac
  done
  IDYAML=$_iy
fi
if [ -n "$OVRYAML" ] || [ -n "$IDYAML" ]; then
  OVRYAML=$(merge_services "$OVRYAML" "$IDYAML")
fi
if [ -n "$OVRYAML" ]; then
  # A network named by an override that the compose file does not declare is attached as an external network
  # (it must already exist on the host, for example a shared `ainet`). Networks the file declares are left alone.
  declared=$( OF=''; dc config --networks 2>/dev/null | tr -d '\r')
  extra=''
  for n in $(printf '%s\n' "$OVR" | tr -d '\r' | sed -n 's/^svc\.[A-Za-z0-9][A-Za-z0-9_.-]*\.network=\(.\{1,\}\)$/\1/p' | sort -u); do
    printf '%s\n' "$declared" | grep -qxF -- "$n" || extra="$extra  \"$n\":
    external: true
"
  done
  if [ -n "$extra" ]; then
    # Blank line between the services and networks blocks ($OVRYAML comes from a command substitution, which drops it).
    OVRYAML="$OVRYAML

networks:
$extra"
  fi
  printf '%s\n' "$OVRYAML" | ufl_write "$DIR/compose.override.yaml.new" || die 'cannot write the override file'
  OF="$DIR/compose.override.yaml.new"
fi
echo 'PROGRESS 2/5'
echo '[step] Checking the compose file'

cfg=$(dc config --format json 2>"$errf") || die "the compose file is not valid: $(lastline)"

# ---- risky options ----
RISKY=''
add_risk() { case "$RISKY" in *"$1"*) ;; *) RISKY="${RISKY:+$RISKY, }$1" ;; esac; }
# >>> risk classification (the same text in container_create.sh, container_recreate.sh, inspect.sh, stack_action.sh and
# stack_deploy.sh; a test compares them)
# Only an added capability outside Docker's default set is elevated, and only a security option that weakens isolation is.
# cap_add: ALL is every capability; cap_drop never is. An option this does not know stays elevated (the safe default).
cap_risky() {
  _cap=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')
  case "$_cap" in CAP_*) _cap=${_cap#CAP_} ;; esac
  case "$_cap" in ALL) return 0 ;; esac
  for _capd in CHOWN DAC_OVERRIDE FSETID FOWNER MKNOD NET_RAW SETGID SETUID SETFCAP SETPCAP NET_BIND_SERVICE SYS_CHROOT KILL AUDIT_WRITE; do
    [ "$_cap" = "$_capd" ] && return 1
  done
  return 0
}
secopt_risky() {
  _so=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  case "$_so" in
    *=*) _sok=${_so%%=*}; _sov=${_so#*=} ;;
    *:*) _sok=${_so%%:*}; _sov=${_so#*:} ;;
    *) _sok=$_so; _sov='' ;;
  esac
  case "$_sok" in
    seccomp) case "$_sov" in ''|default) return 1 ;; esac; return 0 ;;
    apparmor) case "$_sov" in unconfined) return 0 ;; esac; return 1 ;;
    label) case "$_sov" in disable) return 0 ;; esac; return 1 ;;
    systempaths) case "$_sov" in unconfined) return 0 ;; esac; return 1 ;;
    no-new-privileges) case "$_sov" in false|0|no) return 0 ;; esac; return 1 ;;
    *) return 0 ;;
  esac
}
# <<< risk classification
sensitive() {
  P=$1 awk 'BEGIN {
    n = split(ENVIRON["P"], a, "/"); k = 0
    for (i = 1; i <= n; i++) { if (a[i] == "" || a[i] == ".") continue; if (a[i] == "..") { if (k > 0) k--; continue } k++; s[k] = a[i] }
    if (k == 0) exit 0
    p = ""; for (i = 1; i <= k; i++) p = p "/" s[i]
    b = tolower(s[k]); if (b ~ /(docker|containerd|crio|podman)\.sock$/) exit 0
    # The folder itself, anything inside it, or a folder that contains it (mounting /var exposes /var/run/docker.sock).
    n = split("/etc /root /proc /sys /dev /boot /usr /bin /sbin /lib /lib32 /lib64 /libx32 /run /var/run /var/lib/docker /var/lib/containerd /var/lib/kubelet /var/spool/cron", r, " ")
    for (i = 1; i <= n; i++) if (p == r[i] || index(p, r[i] "/") == 1 || index(r[i], p "/") == 1) exit 0
    # Home folders: /home, a whole /home/<user>, or anything hidden in one (.ssh, .bashrc, .config ...).
    if (s[1] == "home" && (k <= 2 || substr(s[3], 1, 1) == ".")) exit 0
    exit 1 }'
}
host_path_risk() {
  if sensitive "$1"; then add_risk "host path $1"; return 0; fi
  hp1=$(readlink -f -- "$1" 2>/dev/null)
  if [ -n "$hp1" ] && [ "$hp1" != "$1" ] && sensitive "$hp1"; then add_risk "host path $1 (is $hp1)"; fi
  return 0
}
# `docker compose config --format json` prints one key per line, indented by two spaces per level: services at level 2, a service at
# level 4, its settings at level 6, list items and map entries at level 8, the fields of a list item at level 10.
found=$(printf '%s\n' "$cfg" | awk '
  function key(l,   k) { k = l; sub(/^ *"/, "", k); sub(/".*/, "", k); return k }
  function val(l,   s) { s = l; sub(/^[^:]*: */, "", s); sub(/,$/, "", s); return s }
  function unq(s) { if (s ~ /^".*"$/) s = substr(s, 2, length(s) - 2); return s }
  function item(l,   s) { s = l; sub(/^ */, "", s); sub(/,$/, "", s); return unq(s) }
  function shared(v) { v = unq(v); return v ~ /^(container|service):/ }
  BEGIN { sec = ""; arr = "" }
  {
    line = $0; match(line, /^ */); ind = RLENGTH
    if (ind == 2 && line ~ /^  "/) { sec = key(line); arr = ""; next }
    if (sec == "volumes" && ind == 8 && key(line) == "device") { v = unq(val(line)); if (v ~ /^\//) print "PATH " v; next }
    if ((sec == "secrets" || sec == "configs") && ind == 6 && key(line) == "file") { v = unq(val(line)); if (v ~ /^\//) print "PATH " v; next }
    if (sec != "services") next
    if (ind == 4) { arr = ""; next }
    if (ind == 6) {
      if (arr != "" && line ~ /^ *(\]|\}),?$/) { arr = ""; next }
      k = key(line); v = val(line); arr = ""
      if (k == "privileged" && v == "true") print "RISK privileged"
      else if (k == "network_mode" && v == "\"host\"") print "RISK host network"
      else if (k == "network_mode" && shared(v)) print "RISK network of " unq(v)
      else if (k == "pid" && v == "\"host\"") print "RISK host PID namespace"
      else if (k == "pid" && shared(v)) print "RISK PID namespace of " unq(v)
      else if (k == "ipc" && v == "\"host\"") print "RISK host IPC namespace"
      else if (k == "ipc" && shared(v)) print "RISK IPC namespace of " unq(v)
      else if (k == "uts" && v == "\"host\"") print "RISK host UTS namespace"
      else if (k == "userns_mode" && v == "\"host\"") print "RISK host user namespace"
      else if (k == "cgroup" && v == "\"host\"") print "RISK host cgroup namespace"
      else if (k == "cgroup_parent") print "RISK cgroup parent " unq(v)
      else if (k == "runtime") print "RISK runtime " unq(v)
      else if ((k == "cap_add" || k == "group_add" || k == "devices" || k == "security_opt" || k == "sysctls" || k == "volumes" || k == "volumes_from" || k == "device_cgroup_rules" || k == "build") && line ~ /[\[{]$/) arr = k
      next
    }
    if (arr == "cap_add" && ind == 8) print "CAP " item(line)
    else if (arr == "group_add" && ind == 8) print "GROUP " item(line)
    else if (arr == "security_opt" && ind == 8) print "SECOPT " item(line)
    else if (arr == "sysctls" && ind == 8) print "RISK sysctl " key(line)
    else if (arr == "volumes_from" && ind == 8) print "RISK volumes of " item(line)
    else if (arr == "device_cgroup_rules" && ind == 8) print "RISK device rule " item(line)
    else if (arr == "build" && ind == 8) {
      if (key(line) == "context") { v = unq(val(line)); if (v ~ /^\//) print "PATH " v }
      else if (key(line) == "network" && unq(val(line)) == "host") print "RISK host network while building"
      else if (key(line) == "privileged" && val(line) == "true") print "RISK privileged build"
      else if (key(line) == "entitlements") print "RISK build entitlements"
    }
    else if (arr == "devices") {
      if (ind == 8 && line ~ /^ *"/) print "RISK device " item(line)
      else if (ind == 10 && key(line) == "source") print "RISK device " unq(val(line))
    }
    else if (arr == "volumes") {
      if (ind == 8 && line ~ /^ *"/) { s = item(line); sub(/:.*/, "", s); if (s ~ /^\//) print "PATH " s }
      else if (ind == 8 && line ~ /^ *\{/) { vt = ""; vs = "" }
      else if (ind == 10 && key(line) == "type") vt = unq(val(line))
      else if (ind == 10 && key(line) == "source") vs = unq(val(line))
      else if (ind == 8 && line ~ /^ *\},?$/) { if (vt == "bind" && vs != "") print "PATH " vs }
    }
  }')
while IFS= read -r l; do
  case "$l" in
    'RISK '*) add_risk "${l#RISK }" ;;
    'CAP '*) capv=${l#CAP }; if cap_risky "$capv"; then add_risk "capability $capv"; fi ;;
    'GROUP '*) grpv=${l#GROUP }; if ident_group_risky "$grpv"; then add_risk "group $grpv"; fi ;;
    'SECOPT '*) secv=${l#SECOPT }; if secopt_risky "$secv"; then add_risk "security option $secv"; fi ;;
    'PATH '*) host_path_risk "${l#PATH }" ;;
  esac
done <<EOF
$found
EOF
if [ -n "$RISKY" ] && [ "$BOSUN_PARAM_allow_risky" != true ]; then
  die "needs elevated container options ($RISKY)"
fi
# ---- ownership labels and own-mode checks ----
if [ -n "${BOSUN_PRINCIPAL_ID-}" ]; then
  own_identity_ok || fail 'the caller identity is missing'
  if own_mode; then
    # A project with that name that already exists must be entirely the caller's; a foreign object gets the standard refusal.
    so_project_guard "$name" 1
    # Validate the RESOLVED configuration (anchors, interpolation and extends resolved) against the own-mode allow-list.
    so_config_checks "$name" "$cfg"
    LF="$DIR/bosun.own.yaml.new"
    so_deploy_prepare "$name" "$cfg" "$LF"
  else
    _lsvc=$(OF=''; LF=''; dc config --services 2>/dev/null | tr -d '\r')
    [ -n "$_lsvc" ] || fail 'the ownership labels could not be read from the compose file'
    LF="$DIR/bosun.own.yaml.new"
    _lbl=$(mktemp) || fail 'cannot create a temporary file'
    {
      echo 'services:'
      for _s in $_lsvc; do
        echo "  \"$_s\":"
        echo '    labels:'
        echo "      bosun.own.id: \"$(own_new_id)\""
        echo "      bosun.own.owner: \"$BOSUN_PRINCIPAL_ID\""
        [ -z "${BOSUN_OWN_INSTANCE-}" ] || echo "      bosun.own.instance: \"$BOSUN_OWN_INSTANCE\""
      done
    } > "$_lbl"
    ufl_write "$LF" < "$_lbl" || { rm -f "$_lbl"; die 'cannot write the ownership label file'; }
    rm -f "$_lbl"
  fi
  # An image that carries bosun.own.* labels is refused for every principal (own mode or full permission). Pull a missing
  # image first, so a tag that only exists remotely is checked before compose uses it.
  for _img in $(OF=''; LF=''; dc config --images 2>/dev/null | tr -d '\r'); do
    [ -z "$_img" ] || so_image_check "$_img"
  done
fi
echo 'PROGRESS 3/5'
echo '[step] Storing the stack files'

# ---- the checked files become the stack ----
if [ "$source" = editor ]; then
  ufl mv -f "$DIR/compose.yaml.new" "$DIR/compose.yaml" || die 'cannot store the compose file'
  CF="$DIR/compose.yaml"
fi
if ufl test -f "$DIR/.env.new" 2>/dev/null; then ufl mv -f "$DIR/.env.new" "$DIR/.env" || die 'cannot store the .env file'; EF="$DIR/.env"
else ufl rm -f "$DIR/.env"; EF=''; fi
if [ -n "$OVRYAML" ]; then
  ufl mv -f "$DIR/compose.override.yaml.new" "$DIR/compose.override.yaml" || die 'cannot store the override file'
  OF="$DIR/compose.override.yaml"
  _o=$OVR; case "$_o" in *"$nl") ;; *) _o="$_o$nl" ;; esac
  printf '%s' "$_o" | ufl_write "$DIR/bosun.override.new" || die 'cannot store the override'
  ufl mv -f "$DIR/bosun.override.new" "$DIR/bosun.override" || die 'cannot store the override'
else ufl rm -f "$DIR/compose.override.yaml" "$DIR/bosun.override"; OF=''; fi
if [ -n "$LF" ]; then
  ufl mv -f "$LF" "$DIR/bosun.own.yaml" || die 'cannot store the ownership label file'
  LF="$DIR/bosun.own.yaml"
else ufl rm -f "$DIR/bosun.own.yaml"; LF=''; fi
_m=$(mktemp) || die 'cannot store the stack record'
{
  printf 'source=%s\n' "$source"
  printf 'repo=%s\n' "$repo"
  printf 'branch=%s\n' "$branch"
  printf 'file=%s\n' "$file"
  printf 'credential=%s\n' "$credential"
  printf 'updated=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'owner=%s\n' "${BOSUN_PRINCIPAL_NAME-${BOSUN_PRINCIPAL_ID-}}"
  printf 'owner_id=%s\n' "${BOSUN_PRINCIPAL_ID-}"
  printf 'instance=%s\n' "${BOSUN_OWN_INSTANCE-}"
} > "$_m"
ufl_write "$DIR/bosun.meta" < "$_m" || { rm -f "$_m"; die 'cannot store the stack record'; }
rm -f "$_m"
NEWDIR=0; GITFRESH=0; GITPREV=''

registry_env
if [ "$BOSUN_PARAM_pull" = true ]; then
  echo '[step] Pulling the images'
  dc pull >/dev/null 2>"$errf" || { msg=$(lastline); fail "pulling the images failed: $msg$(registry_hint "$msg")"; }
fi
echo 'PROGRESS 4/5'
if [ "${BOSUN_PARAM_start-now}" = later ]; then
  # start=later: the stack is (re)started a few seconds after this session ends, by a job on the host that outlives it. Used when
  # the stack contains the Bosun that asked (importing a node's own stack): re-creating it ends that Bosun, so it cannot wait.
  echo "[step] Starting the stack $name in a few seconds, in the background"
  (
    trap '' HUP
    [ -z "${D_ORIG:-}" ] || D=$D_ORIG
    [ -z "$ORIG" ] || { DOCKER_CONFIG=$ORIG; export DOCKER_CONFIG; }
    sleep 3
    dc up -d --remove-orphans
  ) </dev/null >/dev/null 2>&1 &
  echo 'PROGRESS 5/5'
  echo "DONE deployed $name (starting in the background)"
  exit 0
fi
echo "[step] Starting the stack $name"
dc up -d --remove-orphans >/dev/null 2>"$errf" || { msg=$(lastline); fail "docker compose up failed: $msg$(registry_hint "$msg")"; }
echo 'PROGRESS 5/5'
echo "DONE deployed $name"
exit 0
