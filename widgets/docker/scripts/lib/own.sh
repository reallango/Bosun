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
own_sep=$(printf '\037')
own_cr=$(printf '\r')
own_tab=$(printf '\t')

own_mode() { [ -n "${BOSUN_OWN_PRINCIPAL-}" ]; }

# "Not found" and "not yours" must be the same answer: own mode must never reveal that an object exists. A tampered
# object (an invalid, control-character or unexpected bosun.own.* label) gets the same answer as an unowned one.
own_fail() { printf 'ERROR: %s\n' "$*"; exit 0; }
own_refuse() { own_fail 'That object does not exist, or it is not yours to change'; }
own_risky_refuse() { own_fail 'Own mode does not act on privileged or risky objects'; }

# A label value is written to the object (and into command-line words), so a raw newline, CR, tab or any other control
# character is never acceptable: docker inspect would print it across lines and a line-oriented reader could be forged.
own_clean() {
  case "$1" in *"$own_nl"*|*"$own_cr"*|*"$own_tab"*) return 1 ;; esac
  printf '%s' "$1" | LC_ALL=C grep -q '[[:cntrl:]]' && return 1
  return 0
}

# The label values have exactly the shape Bosun writes: a 32 hex id, a principal id (`user:<id>`, `apikey:<id>` or a bare
# user id such as a UUID) and an instance id (the core instance_id pattern).
own_valid_id() {
  [ "${#1}" -eq 32 ] || return 1
  case "$1" in *[!0-9a-f]*) return 1 ;; esac
  return 0
}
own_valid_owner() {
  own_clean "$1" || return 1
  case "$1" in
    apikey:*|user:*)
      _ov=${1#*:}
      [ "${#_ov}" -ge 1 ] && [ "${#_ov}" -le 128 ] || return 1
      case "$_ov" in *[!A-Za-z0-9_.-]*) return 1 ;; esac ;;
    *)
      [ "${#1}" -ge 1 ] && [ "${#1}" -le 128 ] || return 1
      case "$1" in *[!A-Za-z0-9_.-]*) return 1 ;; esac ;;
  esac
  return 0
}
own_valid_instance() {
  own_clean "$1" || return 1
  [ "${#1}" -ge 1 ] && [ "${#1}" -le 64 ] || return 1
  case "$1" in [!a-z0-9]*|*[!a-z0-9._-]*) return 1 ;; esac
  return 0
}
# The stack label only helps the report; it is never an authorization input. It uses the compose project-name shape.
own_valid_stack() {
  own_clean "$1" || return 1
  [ "${#1}" -ge 1 ] && [ "${#1}" -le 63 ] || return 1
  case "$1" in [!a-z0-9]*|*[!a-z0-9_-]*) return 1 ;; esac
  return 0
}

# The identity values become label values (and command-line words), so they must be safe and strictly shaped.
own_identity_ok() {
  own_valid_owner "${BOSUN_PRINCIPAL_ID-}" || return 1
  [ -z "${BOSUN_OWN_INSTANCE-}" ] || own_valid_instance "$BOSUN_OWN_INSTANCE"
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
  OWN_ARGS="$OWN_ARGS --label=bosun.own.owner=$BOSUN_PRINCIPAL_ID"
  [ -z "${BOSUN_OWN_INSTANCE-}" ] || OWN_ARGS="$OWN_ARGS --label=bosun.own.instance=$BOSUN_OWN_INSTANCE"
  return 0
}

# The label keys of one object, one per line. Docker's label keys cannot contain a newline, so this list is safe to read
# line by line; an unexpected bosun.own.* key in it marks the object as tampered.
own_label_keys() { # kind, name
  case "$1" in
    container) _okfmt='{{range $k,$v := .Config.Labels}}{{$k}}{{"\n"}}{{end}}' ;;
    network|volume) _okfmt='{{range $k,$v := .Labels}}{{$k}}{{"\n"}}{{end}}' ;;
    *) return 2 ;;
  esac
  $D inspect --type "$1" --format "$_okfmt" "$2" 2>/dev/null
}

# The optional stack label of one object. It is read on its own for the same reason as the ownership values.
own_label_stack() { # kind, name
  case "$1" in
    container) _osfmt='{{index .Config.Labels "bosun.own.stack"}}' ;;
    network|volume) _osfmt='{{index .Labels "bosun.own.stack"}}' ;;
    *) return 2 ;;
  esac
  $D inspect --type "$1" --format "$_osfmt" "$2" 2>/dev/null
}

# The three ownership label values of one object, separated by a control character that no valid value may contain. Each
# label is read on its own, so a value that contains a newline or `key=value` text stays one value instead of becoming a
# second line.
own_label_values() { # kind, name
  case "$1" in
    container) _ovfmt='{{index .Config.Labels "bosun.own.id"}}{{"\u001f"}}{{index .Config.Labels "bosun.own.owner"}}{{"\u001f"}}{{index .Config.Labels "bosun.own.instance"}}' ;;
    network|volume) _ovfmt='{{index .Labels "bosun.own.id"}}{{"\u001f"}}{{index .Labels "bosun.own.owner"}}{{"\u001f"}}{{index .Labels "bosun.own.instance"}}' ;;
    *) return 2 ;;
  esac
  $D inspect --type "$1" --format "$_ovfmt" "$2" 2>/dev/null
}

# The bosun.own.* keys an image carries. Docker merges image labels into a container's Config.Labels, so such a label can
# never make a container look owned, and an image that carries one is refused for every principal.
own_image_own_keys() { # image ref or id
  [ -n "$1" ] || return 1
  _ik=$($D image inspect --format '{{range $k,$v := .Config.Labels}}{{$k}}{{"\n"}}{{end}}' "$1" 2>/dev/null) || return 1
  while IFS= read -r _ikk; do
    case "$_ikk" in bosun.own.*) printf '%s\n' "$_ikk" ;; esac
  done <<EOS
$_ik
EOS
}

# The optional stack label an image carries.
own_image_stack() { # image ref or id
  [ -n "$1" ] || return 1
  $D image inspect --format '{{index .Config.Labels "bosun.own.stack"}}' "$1" 2>/dev/null
}

# The three ownership label values an image carries, in the same shape as own_label_values.
own_image_values() { # image ref or id
  [ -n "$1" ] || return 1
  $D image inspect --format '{{index .Config.Labels "bosun.own.id"}}{{"\u001f"}}{{index .Config.Labels "bosun.own.owner"}}{{"\u001f"}}{{index .Config.Labels "bosun.own.instance"}}' "$1" 2>/dev/null
}

# Split three values joined by own_sep into _s1/_s2/_s3. Unlike `read`, this keeps a newline inside a value, so a forged
# label cannot hide from the validation below by ending the line early.
own_split3() {
  _oldifs=$IFS
  case $- in *f*) _wasf=1 ;; *) _wasf=0 ;; esac
  IFS=$own_sep
  set -f
  # shellcheck disable=SC2086
  set -- $1
  IFS=$_oldifs
  [ "$_wasf" = 1 ] || set +f
  _s1=${1-}; _s2=${2-}; _s3=${3-}
}

# Classify one object. Sets _gid/_gowner/_ginst (only when the labels are valid) and _gstate:
#   owned      the id and owner labels are present and well shaped (instance may be absent)
#   unlabelled no bosun.own.* label, or only labels that the image itself carries
#   tampered   any bosun.own.* label that is invalid, has a control character, is incomplete or has an unexpected key
# Returns 1 when the object does not exist. This is the one reader: every guard, the scan and the label copy use it.
own_inspect_own() { # kind, name
  _gid=''; _gowner=''; _ginst=''; _gstack=''; _gstate=unlabelled
  _gk=$(own_label_keys "$1" "$2") || return 1
  _gidp=0; _gowp=0; _ginp=0; _gstackp=0; _gextra=0; _gp=0
  while IFS= read -r _gkey; do
    case "$_gkey" in
      bosun.own.id) _gidp=1; _gp=1 ;;
      bosun.own.owner) _gowp=1; _gp=1 ;;
      bosun.own.instance) _ginp=1; _gp=1 ;;
      bosun.own.stack) _gstackp=1; _gp=1 ;;
      bosun.own.*) _gextra=1; _gp=1 ;;
    esac
  done <<EOS
$_gk
EOS
  [ "$_gp" = 1 ] || return 0
  _gv=$(own_label_values "$1" "$2") || return 1
  own_split3 "$_gv"
  _gid=$_s1; _gowner=$_s2; _ginst=$_s3
  _gstack=''
  if [ "$_gstackp" = 1 ]; then
    _gst=$(own_label_stack "$1" "$2") || return 1
    own_valid_stack "$_gst" || _gst=''
    _gstack=$_gst
  fi
  # A container's own labels are merged with its image's. A label whose value is exactly the image's is the image's label,
  # not this container's, so it counts as absent (an image-baked label never makes a container look owned).
  if [ "$1" = container ]; then
    _gimg=$($D inspect --type container --format '{{.Image}}' "$2" 2>/dev/null) || _gimg=''
    if [ -n "$_gimg" ]; then
      _giv=$(own_image_values "$_gimg" 2>/dev/null) || _giv=''
      if [ -n "$_giv" ]; then
        own_split3 "$_giv"
        _gii=$_s1; _gio=$_s2; _gin2=$_s3
        if [ "$_gidp" = 1 ] && [ -n "$_gii" ] && [ "$_gid" = "$_gii" ]; then _gidp=0; _gid=''; fi
        if [ "$_gowp" = 1 ] && [ -n "$_gio" ] && [ "$_gowner" = "$_gio" ]; then _gowp=0; _gowner=''; fi
        if [ "$_ginp" = 1 ] && [ -n "$_gin2" ] && [ "$_ginst" = "$_gin2" ]; then _ginp=0; _ginst=''; fi
        if [ "$_gstackp" = 1 ] && [ -n "$_gstack" ]; then
          _gis=$(own_image_stack "$_gimg" 2>/dev/null) || _gis=''
          [ -z "$_gis" ] || [ "$_gstack" != "$_gis" ] || { _gstackp=0; _gstack=''; }
        fi
      fi
    fi
    if [ "$_gidp" = 0 ] && [ "$_gowp" = 0 ] && [ "$_ginp" = 0 ]; then
      _gstate=unlabelled
      return 0
    fi
  fi
  _gstate=tampered
  [ "$_gextra" = 0 ] || return 0
  [ "$_gidp" = 1 ] && [ "$_gowp" = 1 ] || return 0
  own_valid_id "$_gid" || return 0
  own_valid_owner "$_gowner" || return 0
  if [ "$_ginp" = 1 ]; then own_valid_instance "$_ginst" || return 0; fi
  if [ "$_gstackp" = 1 ]; then own_valid_stack "$_gstack" || return 0; fi
  _gstate=owned
  return 0
}

# The validated bosun.own.* labels of one object, one `key=value` per line. Status 1 unless the labels are valid (a
# missing, unlabelled or tampered object yields nothing, so a caller can never write a bad value back).
own_labels() { # kind, name
  own_inspect_own "$1" "$2" || return 1
  [ "$_gstate" = owned ] || return 1
  printf 'bosun.own.id=%s\nbosun.own.owner=%s\n' "$_gid" "$_gowner"
  [ -z "$_ginst" ] || printf 'bosun.own.instance=%s\n' "$_ginst"
  [ -z "$_gstack" ] || printf 'bosun.own.stack=%s\n' "$_gstack"
  return 0
}

# The three labels of one object into _gid/_gowner/_ginst. Status 1 when it does not exist or has no valid label set.
own_fields() { # kind, name
  _gid=''; _gowner=''; _ginst=''; _gstack=''
  own_inspect_own "$1" "$2" || return 1
  [ "$_gstate" = owned ] || return 1
  return 0
}

# Whether the object is this caller's own: a valid label set, this owner, and (when the caller has an instance scope) this
# instance. Returns 0/1 without printing or exiting, so a cleanup can skip what is not the caller's.
own_matches() { # kind, name
  own_mode || return 0
  own_identity_ok || return 1
  own_fields "$1" "$2" || return 1
  [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || return 1
  if [ -n "${BOSUN_OWN_INSTANCE-}" ]; then
    [ "$_ginst" = "$BOSUN_OWN_INSTANCE" ] || return 1
  fi
  return 0
}

# Never create from an image that carries ownership labels: the container would inherit them and look owned (or leak an
# instance label when the caller stamps none). Refused for EVERY principal, whatever the mode.
own_refuse_image_labels() { # image ref or id
  _rik=$(own_image_own_keys "$1" 2>/dev/null) || return 0
  [ -z "$_rik" ] || own_fail "The image $1 carries bosun.own.* labels, which are reserved for Bosun: rebuild the image without them"
  return 0
}

# The labels of a restore: the admin action `own_restore` passes the row's id/owner/instance, which core took from
# `owned_objects`; this validates their shape and never accepts a caller-supplied label set.
own_restore_args() {
  OWN_ARGS=''; OWN_ID=''
  _rid=${BOSUN_PARAM_restore_id-}; _rowner=${BOSUN_PARAM_restore_owner-}; _rinst=${BOSUN_PARAM_restore_instance-}
  own_valid_id "$_rid" || return 1
  own_valid_owner "$_rowner" || return 1
  [ -z "$_rinst" ] || own_valid_instance "$_rinst" || return 1
  OWN_ID=$_rid
  OWN_ARGS="--label=bosun.own.id=$_rid --label=bosun.own.owner=$_rowner"
  [ -z "$_rinst" ] || OWN_ARGS="$OWN_ARGS --label=bosun.own.instance=$_rinst"
  return 0
}

# In own mode: the object must carry a valid label set owned by this caller, and (when the caller has an instance scope)
# its instance must match. A missing label, another owner, an invalid or tampered label and a missing object all get the
# same refusal. Does nothing in full-permission mode.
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
