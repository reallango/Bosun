#!/bin/sh
# Own resources: the labels Bosun writes on every object it creates, and the guard that keeps a caller which holds only
# the own permission (`docker.own`) to the objects it created itself.
#
# The label is the only source of truth. This fragment never reads Bosun's database, so a stale or edited row can never
# authorize anything. Core passes the caller's id in BOSUN_PRINCIPAL_ID (label stamping, every principal) and, when the
# action runs in own mode, the same id in BOSUN_OWN_PRINCIPAL (enforcement). Both come from the authenticated caller,
# never from a request parameter. A client cannot send them: they are not spec parameters.
#
# Included by the scripts that create or change containers, networks and volumes. It defines functions only; nothing runs
# at include time.

own_prefix='bosun.own.'
own_nl='
'

own_mode() { [ -n "${BOSUN_OWN_PRINCIPAL-}" ]; }

# "Not found" and "not yours" must be the same answer: own mode must never reveal that an object exists.
own_fail() { printf 'ERROR: %s\n' "$*"; exit 0; }
own_refuse() { own_fail 'That object does not exist, or it is not yours to change'; }
own_risky_refuse() { own_fail 'Own mode does not act on privileged or risky objects'; }

# The identity values become label values (and command-line words), so they must be safe. The id is a user id or an
# API key id such as `apikey:<uuid>`; the instance label follows the core instance_id pattern.
own_identity_ok() {
  case "${BOSUN_PRINCIPAL_ID-}" in ''|*[!A-Za-z0-9_.:@-]*) return 1 ;; esac
  case "${BOSUN_OWN_INSTANCE-}" in '') return 0 ;; *[!a-z0-9._-]*) return 1 ;; esac
  return 0
}

# A random 32 hex character id, unique per object.
own_new_id() {
  _oid=$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n\r')
  case "$_oid" in *[!0-9a-f]*|'') _oid=$(printf '%s-%s-%s' "$(date +%s 2>/dev/null)" "$$" "${BOSUN_PRINCIPAL_ID-}" | cksum | tr -dc '0-9') ;; esac
  case "$_oid" in *[!0-9a-f]*|'') _oid=00000000000000000000000000000000 ;; esac
  printf '%s' "$_oid" | cut -c1-32
}

# Sets OWN_ARGS to the --label arguments for a new object (space separated; the values above contain no spaces, quotes or
# glob characters, so the caller's `set -- "$@" $OWN_ARGS` is safe). Returns 1 when the caller identity is missing or
# malformed: a create then runs unlabeled, which own mode never accepts, but a direct script run (a test) still works.
own_stamp_args() {
  OWN_ARGS=''; OWN_ID=''
  own_identity_ok || return 1
  OWN_ID=$(own_new_id)
  OWN_ARGS="--label=bosun.own.id=$OWN_ID"
  [ -z "${BOSUN_PRINCIPAL_ID-}" ] || OWN_ARGS="$OWN_ARGS --label=bosun.own.owner=$BOSUN_PRINCIPAL_ID"
  [ -z "${BOSUN_OWN_INSTANCE-}" ] || OWN_ARGS="$OWN_ARGS --label=bosun.own.instance=$BOSUN_OWN_INSTANCE"
  return 0
}

# The bosun.own.* labels the image itself carries. Docker merges image labels into Config.Labels, so such a label must
# never make a container look owned: a container whose only ownership label comes from its image counts as unlabelled.
own_image_own_labels() { # image ref or id
  [ -n "$1" ] || return 1
  _iol=$($D image inspect --format '{{range $k,$v := .Config.Labels}}{{$k}}={{$v}}
{{end}}' "$1" 2>/dev/null) || return 1
  while IFS= read -r _ioline; do
    case "$_ioline" in bosun.own.*) printf '%s\n' "$_ioline" ;; esac
  done <<EOS
$_iol
EOS
}

own_container_image_own_labels() { # container name
  _oimg=$($D inspect --type container --format '{{.Image}}' "$1" 2>/dev/null) || return 1
  own_image_own_labels "$_oimg"
}

# The labels of a restore: the admin action `own_restore` passes the row's id/owner/instance, which core took from
# `owned_objects`; this validates their shape and never accepts a caller-supplied label set.
own_restore_args() {
  OWN_ARGS=''; OWN_ID=''
  _rid=${BOSUN_PARAM_restore_id-}; _rowner=${BOSUN_PARAM_restore_owner-}; _rinst=${BOSUN_PARAM_restore_instance-}
  case "$_rid" in ''|*[!0-9a-f]*) return 1 ;; esac
  [ "${#_rid}" -eq 32 ] || return 1
  case "$_rowner" in ''|*[!A-Za-z0-9_.:@-]*) return 1 ;; esac
  case "$_rinst" in '') ;; *[!a-z0-9._-]*) return 1 ;; esac
  OWN_ID=$_rid
  OWN_ARGS="--label=bosun.own.id=$_rid --label=bosun.own.owner=$_rowner"
  [ -z "$_rinst" ] || OWN_ARGS="$OWN_ARGS --label=bosun.own.instance=$_rinst"
  return 0
}

# The labels of one object, one `key=value` per line. Status 1 when it does not exist. For a container, a bosun.own.*
# label whose key and value are also on the image is dropped (it is the image's label, not this container's).
own_labels() { # kind, name
  _ok=$1; _on=$2
  case "$_ok" in
    container) _ofmt='{{range $k,$v := .Config.Labels}}{{$k}}={{$v}}
{{end}}' ;;
    network|volume) _ofmt='{{range $k,$v := .Labels}}{{$k}}={{$v}}
{{end}}' ;;
    *) return 2 ;;
  esac
  _ol=$($D inspect --type "$_ok" --format "$_ofmt" "$_on" 2>/dev/null) || return 1
  case "$_ol" in *bosun.own.*) _has_own=1 ;; *) _has_own=0 ;; esac
  if [ "$_ok" = container ] && [ "$_has_own" = 1 ]; then
    _oil=$(own_container_image_own_labels "$_on" 2>/dev/null) || _oil=''
    if [ -n "$_oil" ]; then
      _okept=''
      while IFS= read -r _oline; do
        case "$_oline" in
          bosun.own.*) case "$own_nl$_oil$own_nl" in *"$own_nl$_oline$own_nl"*) continue ;; esac ;;
        esac
        _okept="$_okept$_oline$own_nl"
      done <<EOS
$_ol
EOS
      printf '%s' "$_okept"
      return 0
    fi
  fi
  printf '%s\n' "$_ol"
}

# The three labels of one object into _gid/_gowner/_ginst. Status 1 when it does not exist or has no id label.
own_fields() { # kind, name
  _gid=''; _gowner=''; _ginst=''
  _gl=$(own_labels "$1" "$2") || return 1
  while IFS= read -r _gline; do
    case "$_gline" in
      bosun.own.id=*) _gid=${_gline#*=} ;;
      bosun.own.owner=*) _gowner=${_gline#*=} ;;
      bosun.own.instance=*) _ginst=${_gline#*=} ;;
    esac
  done <<EOS
$_gl
EOS
  case "$_gid" in ''|*[!0-9a-f]*) return 1 ;; esac
  return 0
}

# Whether the object is this caller's own: an id label, this owner, and (when the caller has an instance scope) this
# instance. Returns 0/1 without printing or exiting, so a cleanup can skip what is not the caller's.
own_matches() { # kind, name
  own_mode || return 0
  own_fields "$1" "$2" || return 1
  [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || return 1
  if [ -n "${BOSUN_OWN_INSTANCE-}" ]; then
    [ "$_ginst" = "$BOSUN_OWN_INSTANCE" ] || return 1
  fi
  return 0
}

# In own mode, never create from an image that carries ownership labels: the container would inherit them and look owned
# (or leak an instance label when the caller stamps none).
own_refuse_image_labels() { # image ref or id
  own_mode || return 0
  _ril=$(own_image_own_labels "$1" 2>/dev/null) || return 0
  [ -z "$_ril" ] || own_fail "The image $1 carries bosun.own.* labels, so Bosun cannot create a container from it: rebuild the image without them"
  return 0
}

# In own mode: the object must carry bosun.own.id, its owner must be this caller, and (when the caller has an instance
# scope) its instance must match. A missing label is a refusal. Does nothing in full-permission mode.
own_guard() { # kind, name
  own_mode || return 0
  own_identity_ok || own_refuse
  own_matches "$1" "$2" || own_refuse
  return 0
}

# A container is risky when it can reach the host: privileged, a host or container: namespace, any bind mount (the Docker
# socket is one), added capabilities, devices, security options that weaken isolation, --volumes-from or --link. Returns 0
# (risky) when any holds, 1 when none does, 2 when the container cannot be inspected.
own_container_risky() { # name
  _rf=$($D inspect --type container --format '{{.HostConfig.Privileged}}|{{.HostConfig.NetworkMode}}|{{.HostConfig.PidMode}}|{{.HostConfig.IpcMode}}|{{.HostConfig.UsernsMode}}|{{if .HostConfig.CapAdd}}1{{else}}0{{end}}|{{if .HostConfig.Devices}}1{{else}}0{{end}}|{{if .HostConfig.VolumesFrom}}1{{else}}0{{end}}|{{if .HostConfig.Links}}1{{else}}0{{end}}|{{if .Mounts}}{{range .Mounts}}{{if eq .Type "bind"}}B{{end}}{{end}}{{end}}|{{range .HostConfig.SecurityOpt}}{{.}};{{end}}' "$1" 2>/dev/null) || return 2
  printf '%s' "$_rf" | {
    IFS='|' read -r _rpriv _rnet _rpid _ripc _ruserns _rcap _rdev _rvfrom _rlinks _rbind _rsec
    [ "$_rpriv" = true ] && exit 0
    case "$_rnet" in host|container:*) exit 0 ;; esac
    case "$_rpid" in host|container:*) exit 0 ;; esac
    case "$_ripc" in host|container:*) exit 0 ;; esac
    case "$_ruserns" in host|container:*) exit 0 ;; esac
    [ "$_rcap" = 1 ] && exit 0
    [ "$_rdev" = 1 ] && exit 0
    [ "$_rvfrom" = 1 ] && exit 0
    [ "$_rlinks" = 1 ] && exit 0
    case "$_rbind" in *B*) exit 0 ;; esac
    case "$_rsec" in *unconfined*|*label=disable*|*label:disable*) exit 0 ;; esac
    exit 1
  }
}

# The full own-mode guard for a container (ownership, then risky objects). Does nothing outside own mode.
own_guard_container() { # name
  own_mode || return 0
  own_guard container "$1"
  own_container_risky "$1"
  case "$?" in 0) own_risky_refuse ;; 2) own_refuse ;; esac
  return 0
}
