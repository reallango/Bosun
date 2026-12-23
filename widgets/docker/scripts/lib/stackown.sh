#!/bin/sh
# Own mode for compose stacks: a docker.own caller may deploy a single-file stack and start, stop, restart or remove it, but
# only while every object of the project is one it owns. Requires lib/own.sh (the labels and the one ownership reader).
#
# The authority is still the per-object bosun.own.* label. The `bosun.own.stack` label only makes the report easier to read.
# Nothing here runs outside own mode; the full-permission stack paths keep their behaviour.

so_compose() {
  $D compose version >/dev/null 2>&1 || own_fail 'Docker Compose (the docker compose plugin) is not installed on this host, so stacks are not available under docker.own'
}

# Checks on the file the caller supplied. Resolved config output cannot show keys Compose consumes and drops (env_file,
# profiles, extends, include) or host-file-backed configs/secrets, so reject them in the text as well.
so_raw_checks() {
  _sry=${BOSUN_PARAM_yaml-}
  for _srk in env_file build develop provider profiles label_file extends include configs secrets; do
    printf '%s\n' "$_sry" | grep -Eq "(^|[[:space:]{,])[\"']?$_srk[\"']?[[:space:]]*:" || continue
    own_fail "This stack is not allowed under docker.own: the compose file uses $_srk"
  done
  if printf '%s\n' "$_sry" | grep -Eq '(^|[[:space:]{,])![A-Za-z0-9_!/-]*($|[[:space:],}])'; then
    own_fail 'This stack is not allowed under docker.own: YAML tags are not supported'
  fi
  if printf '%s\n' "$_sry" | grep -Eq '(^|[[:space:]{,])["'"'"']?<<["'"'"']?[[:space:]]*:'; then
    own_fail 'This stack is not allowed under docker.own: YAML merge keys are not supported'
  fi
  case "$(printf '%s' "$_sry" | sed 's/\$\$//g')" in
    *'$'*) own_fail 'This stack is not allowed under docker.own: host environment interpolation ($VAR or ${VAR}) is not supported' ;;
  esac
}

# The Docker ids of the project's objects (compose labels every object it creates with the project name).
so_project_ids() { # kind, project
  case "$1" in
    container) $D ps -aq --filter "label=com.docker.compose.project=$2" 2>/dev/null ;;
    network) $D network ls -q --filter "label=com.docker.compose.project=$2" 2>/dev/null ;;
    volume) $D volume ls -q --filter "label=com.docker.compose.project=$2" 2>/dev/null ;;
  esac
}

# The project must be entirely the caller's: at least one container (unless `optional` is 1), and every container, network
# and volume carries a valid label owned by the caller and is not tampered or risky. Mixed, foreign, unlabelled, tampered
# and missing projects all get the same refusal.
so_project_guard() { # project, optional-containers
  own_mode || return 0
  own_identity_ok || own_refuse
  so_compose
  _spn=0
  for _spid in $(so_project_ids container "$1"); do
    _spn=$((_spn + 1))
    own_inspect_own container "$_spid" || own_refuse
    [ "$_gstate" = owned ] || own_refuse
    [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || own_refuse
    [ -z "${BOSUN_OWN_INSTANCE-}" ] || [ "$_ginst" = "$BOSUN_OWN_INSTANCE" ] || own_refuse
    own_container_risky "$_spid"
    case "$?" in 0) own_risky_refuse ;; 2) own_refuse ;; esac
  done
  [ "${2:-0}" = 1 ] || [ "$_spn" -gt 0 ] || own_refuse
  for _spid in $(so_project_ids network "$1"); do
    own_inspect_own network "$_spid" || own_refuse
    [ "$_gstate" = owned ] && [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || own_refuse
    [ -z "${BOSUN_OWN_INSTANCE-}" ] || [ "$_ginst" = "$BOSUN_OWN_INSTANCE" ] || own_refuse
  done
  for _spid in $(so_project_ids volume "$1"); do
    own_inspect_own volume "$_spid" || own_refuse
    [ "$_gstate" = owned ] && [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || own_refuse
    [ -z "${BOSUN_OWN_INSTANCE-}" ] || [ "$_ginst" = "$BOSUN_OWN_INSTANCE" ] || own_refuse
  done
  return 0
}

# Validate the RESOLVED compose configuration (`docker compose config --format json`) against the own-mode allow-list. The
# awk program prints one token per line; the shell turns each token into a refusal. Unknown keys are refused, not ignored.
so_config_checks() { # project, config json
  SO_EXTNETS=''; SO_EXTVOLS=''; SO_NETKEYS=''; SO_VOLKEYS=''
  _so_out=$(printf '%s\n' "$2" | awk '
    function key(l,   k) { k = l; sub(/^ *"/, "", k); sub(/".*/, "", k); return k }
    function val(l,   s) { s = l; sub(/^[^:]*: */, "", s); sub(/,$/, "", s); if (s ~ /^".*"$/) s = substr(s, 2, length(s) - 2); return s }
    function item(l,   s) { s = l; sub(/^ */, "", s); sub(/,$/, "", s); if (s ~ /^".*"$/) s = substr(s, 2, length(s) - 2); return s }
    BEGIN {
      split("image container_name command entrypoint environment hostname labels ports volumes networks restart stop_grace_period stop_signal healthcheck depends_on logging ulimits user group_add working_dir tty stdin_open init read_only shm_size mem_limit cpus cpu_shares deploy dns dns_search extra_hosts sysctls", a, " ")
      for (i in a) svcok[a[i]] = 1
      split("replicas resources update_config rollback_config restart_policy labels", d, " ")
      for (i in d) depok[d[i]] = 1
      split("net.core.somaxconn net.ipv4.ip_local_port_range net.ipv4.tcp_fin_timeout net.ipv4.tcp_keepalive_time net.ipv4.tcp_tw_reuse", y, " ")
      for (i in y) sysok[y[i]] = 1
      sec = ""; svc = ""; skey = ""; dep = ""; obj = ""
    }
    {
      line = $0; match(line, /^ */); ind = RLENGTH
      if (ind == 2 && line ~ /^  "/) {
        sec = key(line); svc = ""; skey = ""; dep = ""; obj = ""
        if (sec != "name" && sec != "services" && sec != "networks" && sec != "volumes") print "VIOLATION unknown top-level key " sec
        next
      }
      if (sec == "services") {
        if (ind == 4 && line ~ /^    "/) { svc = key(line); skey = ""; dep = ""; next }
        if (ind == 6 && line ~ /^      "/) {
          skey = key(line); dep = ""
          if (!(skey in svcok)) print "VIOLATION service " svc ": key " skey " is not allowed under docker.own"
          if (skey == "image") print "IMG " val(line)
          else if (skey == "container_name") print "CNAME " val(line)
          next
        }
        if (skey == "image" && ind == 8) print "IMG " val(line)
        else if (skey == "container_name" && ind == 8) print "CNAME " val(line)
        else if (skey == "labels" && ind == 8 && line ~ /^        "/) { k = key(line); if (k ~ /^bosun\.own\./) print "VIOLATION service " svc ": label " k " is reserved for Bosun" }
        else if (skey == "networks" && ind == 8 && line ~ /^        "/) print "NETREF " svc " " key(line)
        else if (skey == "volumes" && ind == 8 && line ~ /^        "/) {
          s = item(line); sub(/:.*/, "", s)
          if (s != "" && s !~ /^[A-Za-z0-9][A-Za-z0-9_.-]*$/) print "VIOLATION service " svc ": host path " s
          if (s ~ /docker\.sock/) print "VIOLATION service " svc ": the Docker socket"
        }
        else if (skey == "volumes" && ind == 10) {
          if (key(line) == "type" && val(line) == "bind") print "VIOLATION service " svc ": bind mount"
          if (key(line) == "source") { s = val(line); if (s != "" && s !~ /^[A-Za-z0-9][A-Za-z0-9_.-]*$/) print "VIOLATION service " svc ": host path " s; if (s ~ /docker\.sock/) print "VIOLATION service " svc ": the Docker socket" }
        }
        else if (skey == "sysctls" && ind == 8 && line ~ /^        "/) { k = key(line); if (!(k in sysok)) print "VIOLATION service " svc ": sysctl " k }
        else if (skey == "deploy" && ind == 8 && line ~ /^        "/) {
          dep = key(line)
          if (!(dep in depok)) print "VIOLATION service " svc ": deploy." dep " is not allowed under docker.own"
        }
        else if (skey == "deploy" && dep == "labels" && ind == 10 && line ~ /^          "/) { k = key(line); if (k ~ /^bosun\.own\./) print "VIOLATION service " svc ": deploy label " k " is reserved" }
        next
      }
      if (sec == "networks" || sec == "volumes") {
        if (ind == 4 && line ~ /^    "/) {
          obj = key(line)
          print (sec == "networks" ? "NETKEY " : "VOLKEY ") obj
          next
        }
        if (ind == 6 && line ~ /^      "/) {
          k = key(line)
          if (k != "name" && k != "external" && k != "driver" && k != "labels" && k != "internal" && k != "attachable" && k != "enable_ipv4" && k != "enable_ipv6" && k != "ipam") print "VIOLATION " sec " " obj ": key " k " is not allowed under docker.own"
          if (k == "external" && val(line) == "true") print (sec == "networks" ? "EXTNET " : "EXTVOL ") obj
          if (k == "name") print (sec == "networks" ? "NETRES " : "VOLRES ") obj " " val(line)
        }
        if (ind == 8 && line ~ /^        "/) {
          k = key(line)
          if (k ~ /^bosun\.own\./) print "VIOLATION " sec " " obj ": label " k " is reserved for Bosun"
        }
        next
      }
    }')
  while IFS= read -r _sol; do
    case "$_sol" in
      'VIOLATION '*) own_fail "This stack is not allowed under docker.own: ${_sol#VIOLATION }" ;;
      'IMG '*) _so_img=${_sol#IMG }; [ -z "$_so_img" ] || so_image_check "$_so_img" ;;
      'CNAME '*) _so_cn=${_sol#CNAME }; so_container_name_check "$_so_cn" ;;
      'NETREF '*) _so_svc=${_sol#NETREF }; _so_net=${_so_svc#* }; _so_svc=${_so_svc%% *}; so_network_ref_check "$_so_svc" "$_so_net" ;;
      'EXTNET '*) _so_n=${_sol#EXTNET }; so_external_network_check "$_so_n"; SO_EXTNETS="$SO_EXTNETS $_so_n" ;;
      'EXTVOL '*) _so_v=${_sol#EXTVOL }; so_external_volume_check "$_so_v"; SO_EXTVOLS="$SO_EXTVOLS $_so_v" ;;
      'NETKEY '*) SO_NETKEYS="$SO_NETKEYS ${_sol#NETKEY }" ;;
      'VOLKEY '*) SO_VOLKEYS="$SO_VOLKEYS ${_sol#VOLKEY }" ;;
      'NETRES '*) _so_r=${_sol#NETRES }; _so_k=${_so_r%% *}; so_resolved_check network "$_so_k" "${_so_r#* }" ;;
      'VOLRES '*) _so_r=${_sol#VOLRES }; _so_k=${_so_r%% *}; so_resolved_check volume "$_so_k" "${_so_r#* }" ;;
    esac
  done <<EOS
$_so_out
EOS
  return 0
}

# A service's image must not carry bosun.own.* labels (item 3); pull it first when it is not here yet, so a tag that only
# exists remotely is checked before compose uses it.
so_image_check() {
  if ! $D image inspect --format '{{.Id}}' "$1" >/dev/null 2>&1; then
    $D pull "$1" >/dev/null 2>&1 || own_fail "the image $1 is not available and could not be pulled"
  fi
  own_refuse_image_labels "$1"
}

# A container_name the caller would collide with: an existing container must be one the caller owns.
so_container_name_check() {
  own_inspect_own container "$1" || return 0
  [ "$_gstate" = owned ] && [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || own_refuse
}

# A network a service attaches to. A project-created network does not exist yet; an existing one must be the caller's.
so_network_ref_check() {
  $D network inspect "$2" >/dev/null 2>&1 || return 0
  own_inspect_own network "$2" || own_refuse
  [ "$_gstate" = owned ] && [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || own_refuse
}

# A declared network or volume whose resolved name already exists: compose may reuse it, so it must be the caller's.
so_resolved_check() { # kind, key, resolved name
  [ -n "$3" ] || return 0
  case "$1" in
    network) $D network inspect "$3" >/dev/null 2>&1 || return 0 ;;
    volume) $D volume inspect "$3" >/dev/null 2>&1 || return 0 ;;
    *) return 0 ;;
  esac
  own_inspect_own "$1" "$3" || own_refuse
  [ "$_gstate" = owned ] && [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || own_refuse
}

so_external_network_check() {
  $D network inspect "$1" >/dev/null 2>&1 || own_fail "the external network $1 does not exist"
  own_inspect_own network "$1" || own_refuse
  [ "$_gstate" = owned ] && [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || own_refuse
}

so_external_volume_check() {
  $D volume inspect "$1" >/dev/null 2>&1 || own_fail "the external volume $1 does not exist"
  own_inspect_own volume "$1" || own_refuse
  [ "$_gstate" = owned ] && [ "$_gowner" = "$BOSUN_OWN_PRINCIPAL" ] || own_refuse
}

# The override file that stamps every service and every project-created network and volume. It is merged after the user's
# file, so a user label can never replace Bosun's. External networks and volumes cannot be labelled and are left alone.
so_write_labels() { # project, target file
  _slsvc=$(OF=''; LF=''; dc config --services 2>/dev/null | tr -d '\r')
  [ -n "$_slsvc" ] || own_fail 'the ownership labels could not be read from the compose file'
  _sl=$(mktemp) || own_fail 'cannot create a temporary file'
  {
    echo 'services:'
    for _s in $_slsvc; do
      echo "  \"$_s\":"
      echo '    labels:'
      echo "      bosun.own.id: \"$(own_new_id)\""
      echo "      bosun.own.owner: \"$BOSUN_PRINCIPAL_ID\""
      echo "      bosun.own.stack: \"$1\""
      [ -z "${BOSUN_OWN_INSTANCE-}" ] || echo "      bosun.own.instance: \"$BOSUN_OWN_INSTANCE\""
    done
    _n=0
    for _k in $SO_NETKEYS; do
      case " $SO_EXTNETS " in *" $_k "*) continue ;; esac
      _n=$((_n + 1))
      [ "$_n" -gt 1 ] || echo 'networks:'
      echo "  \"$_k\":"
      echo '    labels:'
      echo "      bosun.own.id: \"$(own_new_id)\""
      echo "      bosun.own.owner: \"$BOSUN_PRINCIPAL_ID\""
      echo "      bosun.own.stack: \"$1\""
      [ -z "${BOSUN_OWN_INSTANCE-}" ] || echo "      bosun.own.instance: \"$BOSUN_OWN_INSTANCE\""
    done
    _n=0
    for _k in $SO_VOLKEYS; do
      case " $SO_EXTVOLS " in *" $_k "*) continue ;; esac
      _n=$((_n + 1))
      [ "$_n" -gt 1 ] || echo 'volumes:'
      echo "  \"$_k\":"
      echo '    labels:'
      echo "      bosun.own.id: \"$(own_new_id)\""
      echo "      bosun.own.owner: \"$BOSUN_PRINCIPAL_ID\""
      echo "      bosun.own.stack: \"$1\""
      [ -z "${BOSUN_OWN_INSTANCE-}" ] || echo "      bosun.own.instance: \"$BOSUN_OWN_INSTANCE\""
    done
  } > "$_sl"
  ufl_write "$2" < "$_sl" || { rm -f "$_sl"; own_fail 'cannot write the ownership label file'; }
  rm -f "$_sl"
}

# Prepare the per-deploy state: the validator filled SO_EXTNETS/SO_EXTVOLS/SO_NETKEYS/SO_VOLKEYS; write the label override.
so_deploy_prepare() { # project, config json (already validated), label file
  so_write_labels "$1" "$3"
}
