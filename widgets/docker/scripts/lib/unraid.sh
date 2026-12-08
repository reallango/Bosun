# Unraid support, included by the container scripts (spec scripts.<id>.include). Does nothing on a host that is not Unraid.
#
# Unraid's own Docker tab lists every container, but it only offers autostart and update status to containers labelled
# net.unraid.docker.managed=dockerman, only turns the name into an edit link when a template exists as
# /boot/config/plugins/dockerMan/templates-user/my-<name>.xml, and keeps showing "update ready" after a container was updated
# from outside until its update-status file is told. These functions do those three things for containers made here.
# Hooks for tests: BOSUN_UNRAID_VERSION_FILE, BOSUN_UNRAID_TEMPLATES, BOSUN_UNRAID_DOCKERMAN.
UNRAID_VERSION_FILE=${BOSUN_UNRAID_VERSION_FILE:-/etc/unraid-version}
UNRAID_TEMPLATES=${BOSUN_UNRAID_TEMPLATES:-/boot/config/plugins/dockerMan/templates-user}
UNRAID_DOCKERMAN=${BOSUN_UNRAID_DOCKERMAN:-/usr/local/emhttp/plugins/dynamix.docker.manager}
UNRAID_MARK='bosun-managed template'
UNRAID_AUTOSTART=${BOSUN_UNRAID_AUTOSTART:-/var/lib/docker/unraid-autostart}

is_unraid() { [ -r "$UNRAID_VERSION_FILE" ] && [ -d "$(dirname "$UNRAID_TEMPLATES")" ]; }

# A new container on Unraid: add the dockerman label (unless the settings name a manager) and a WebUI label made from the first
# TCP port (unless the settings have one, or the port is one that is not a web page). An icon cannot be guessed; it is kept when
# the settings carry the net.unraid.docker.icon label. Call before the settings are parsed.
unraid_adjust_settings() {
  is_unraid || return 0
  _s=$BOSUN_PARAM_settings; _add=''
  printf '%s\n' "$_s" | grep -q '^label=net\.unraid\.docker\.managed=' || _add="${_add}label=net.unraid.docker.managed=dockerman
"
  # The neutral labels an app source (Community Apps, GitHub) leaves in the settings become Unraid's own, so the Docker tab shows the
  # app's WebUI link and icon. The neutral labels stay (harmless; they are how the same app reads on a host that is not Unraid).
  _gotw=''
  _w=$(printf '%s\n' "$_s" | sed -n 's/^label=bosun\.webui=//p' | head -n 1 | tr -d '\r')
  if [ -n "$_w" ] && ! printf '%s\n' "$_s" | grep -q '^label=net\.unraid\.docker\.webui='; then
    _add="${_add}label=net.unraid.docker.webui=${_w}
"
    _gotw=1
  fi
  _i=$(printf '%s\n' "$_s" | sed -n 's/^label=bosun\.icon=//p' | head -n 1 | tr -d '\r')
  if [ -n "$_i" ] && ! printf '%s\n' "$_s" | grep -q '^label=net\.unraid\.docker\.icon='; then
    _add="${_add}label=net.unraid.docker.icon=${_i}
"
  fi
  if [ -z "$_gotw" ] && ! printf '%s\n' "$_s" | grep -q '^label=net\.unraid\.docker\.webui='; then
    _p=$(printf '%s\n' "$_s" | sed -n 's/^port=//p' | head -n 1 | tr -d '\r')
    if [ -n "$_p" ]; then
      case "$_p" in */*) _proto=${_p##*/}; _p=${_p%/*} ;; *) _proto=tcp ;; esac
      _cp=${_p##*:}
      case "$_proto$_cp" in
        tcp*[!0-9]*|tcp) ;;
        tcp22|tcp25|tcp53|tcp110|tcp143|tcp389|tcp445|tcp465|tcp587|tcp993|tcp995|tcp1433|tcp1883|tcp3306|tcp5432|tcp5672|tcp6379|tcp8883|tcp9092|tcp11211|tcp27017) ;;
        tcp*) _add="${_add}label=net.unraid.docker.webui=http://[IP]:[PORT:${_cp}]/
" ;;
      esac
    fi
  fi
  [ -z "$_add" ] || BOSUN_PARAM_settings="${_s}
${_add}"
}

unraid_xml_esc() { printf '%s' "$1" | tr -d '\000-\010\013\014\016-\037' | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'; }

# Write the template of the container $1 (its ports, paths, variables and labels, read back from Docker, so it is true to what runs)
# unless a template this code did not write is already there (Unraid's own edits are never overwritten).
unraid_write_template() {
  is_unraid || return 0
  _n=$1; _file="$UNRAID_TEMPLATES/my-$_n.xml"
  case "$_n" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) return 0 ;; esac
  if [ -f "$_file" ] && ! grep -q "$UNRAID_MARK" "$_file" 2>/dev/null; then
    echo "[step] Left the existing Unraid template of $_n as it is"; return 0
  fi
  _t=$(mktemp -d) || return 0
  $D inspect --type container --format '{{.Config.Image}}
{{.HostConfig.NetworkMode}}
{{.HostConfig.Privileged}}
{{.Image}}' "$_n" > "$_t/head" 2>/dev/null || { rm -rf "$_t"; return 0; }
  _repo=$(sed -n 1p "$_t/head"); _net=$(sed -n 2p "$_t/head"); _priv=$(sed -n 3p "$_t/head"); _iid=$(sed -n 4p "$_t/head")
  $D inspect --type container --format '{{range $p,$b := .HostConfig.PortBindings}}{{range $b}}P|{{$p}}|{{.HostPort}}
{{end}}{{end}}{{range .Mounts}}{{if eq .Type "bind"}}M|{{.Destination}}|{{if .RW}}rw{{else}}ro{{end}}|{{.Source}}
{{end}}{{end}}{{range .Config.Env}}E|{{.}}
{{end}}{{range $k,$v := .Config.Labels}}L|{{$k}}|{{$v}}
{{end}}' "$_n" > "$_t/all" 2>/dev/null
  # what the image itself brings (its own variables and labels) is not part of the template
  $D image inspect --format '{{range .Config.Env}}E|{{.}}
{{end}}{{range $k,$v := .Config.Labels}}L|{{$k}}|{{$v}}
{{end}}' "$_iid" > "$_t/img" 2>/dev/null
  grep -vxFf "$_t/img" "$_t/all" > "$_t/own" 2>/dev/null || cp "$_t/all" "$_t/own"
  _webui=$(sed -n 's/^L|net\.unraid\.docker\.webui|//p' "$_t/all" | head -n 1)
  _icon=$(sed -n 's/^L|net\.unraid\.docker\.icon|//p' "$_t/all" | head -n 1)
  {
    echo '<?xml version="1.0"?>'
    echo "<!-- $UNRAID_MARK: written by Bosun, replaced when Bosun changes this container; Unraid's own edits take it over -->"
    echo '<Container version="2">'
    echo "  <Name>$(unraid_xml_esc "$_n")</Name>"
    echo "  <Repository>$(unraid_xml_esc "$_repo")</Repository>"
    echo '  <Registry/>'
    echo "  <Network>$(unraid_xml_esc "$_net")</Network>"
    echo '  <MyIP/>'
    echo '  <Shell>sh</Shell>'
    echo "  <Privileged>$(unraid_xml_esc "$_priv")</Privileged>"
    echo '  <Support/>'
    echo '  <Overview>Created with Bosun.</Overview>'
    echo '  <Category/>'
    echo "  <WebUI>$(unraid_xml_esc "$_webui")</WebUI>"
    echo '  <TemplateURL/>'
    echo "  <Icon>$(unraid_xml_esc "$_icon")</Icon>"
    echo '  <ExtraParams/>'
    echo '  <PostArgs/>'
    echo '  <CPUset/>'
    echo "  <DateInstalled>$(date +%s)</DateInstalled>"
    echo '  <DonateText/>'
    echo '  <DonateLink/>'
    echo '  <Requires/>'
    while IFS= read -r _l; do
      case "$_l" in
        P\|*) _r=${_l#P|}; _cport=${_r%%|*}; _hport=${_r#*|}; _pt=${_cport%%/*}; _pr=${_cport##*/}
          echo "  <Config Name=\"Port $(unraid_xml_esc "$_pt")\" Target=\"$(unraid_xml_esc "$_pt")\" Default=\"\" Mode=\"$(unraid_xml_esc "$_pr")\" Description=\"\" Type=\"Port\" Display=\"always\" Required=\"false\" Mask=\"false\">$(unraid_xml_esc "$_hport")</Config>" ;;
        M\|*) _r=${_l#M|}; _dst=${_r%%|*}; _r=${_r#*|}; _mode=${_r%%|*}; _src=${_r#*|}
          echo "  <Config Name=\"Path $(unraid_xml_esc "$_dst")\" Target=\"$(unraid_xml_esc "$_dst")\" Default=\"\" Mode=\"$(unraid_xml_esc "$_mode")\" Description=\"\" Type=\"Path\" Display=\"always\" Required=\"false\" Mask=\"false\">$(unraid_xml_esc "$_src")</Config>" ;;
        E\|*) _r=${_l#E|}; _k=${_r%%=*}; _v=${_r#*=}
          echo "  <Config Name=\"$(unraid_xml_esc "$_k")\" Target=\"$(unraid_xml_esc "$_k")\" Default=\"\" Mode=\"\" Description=\"\" Type=\"Variable\" Display=\"always\" Required=\"false\" Mask=\"false\">$(unraid_xml_esc "$_v")</Config>" ;;
        L\|net.unraid.*) ;;
        L\|*) _r=${_l#L|}; _k=${_r%%|*}; _v=${_r#*|}
          echo "  <Config Name=\"$(unraid_xml_esc "$_k")\" Target=\"$(unraid_xml_esc "$_k")\" Default=\"\" Mode=\"\" Description=\"\" Type=\"Label\" Display=\"always\" Required=\"false\" Mask=\"false\">$(unraid_xml_esc "$_v")</Config>" ;;
      esac
    done < "$_t/own"
    echo '</Container>'
  } > "$_t/xml"
  mkdir -p "$UNRAID_TEMPLATES" 2>/dev/null
  if cp "$_t/xml" "$_file.tmp" 2>/dev/null && mv "$_file.tmp" "$_file" 2>/dev/null; then
    echo "[step] Wrote the Unraid template my-$_n.xml"
  else
    rm -f "$_file.tmp"; echo "[step] Could not write the Unraid template of $_n"
  fi
  rm -rf "$_t"
}

# Delete the template of a container this code made (one Unraid took over is kept).
unraid_remove_template() {
  is_unraid || return 0
  _file="$UNRAID_TEMPLATES/my-$1.xml"
  case "$1" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) return 0 ;; esac
  if [ -f "$_file" ] && grep -q "$UNRAID_MARK" "$_file" 2>/dev/null; then rm -f "$_file"; fi
}

# An image reference the way Docker and Unraid compare it: no docker.io/ or library/ prefix, and an explicit tag.
unraid_norm_ref() {
  _x=${1#docker.io/}; _x=${_x#library/}
  case "${_x##*/}" in *:*) ;; *) _x="$_x:latest" ;; esac
  printf '%s' "$_x"
}

# Names of the containers (other than $3 and any <name>-bosun-old) that use the image reference $1 but run an image other than
# the id $2: the ones that still need that tag's update. Prints the names separated by spaces, nothing when there are none.
unraid_older_users() {
  _want=$(unraid_norm_ref "$1")
  $D ps -aq 2>/dev/null | while read -r _id; do
    $D inspect --type container --format '{{.Name}} {{.Config.Image}} {{.Image}}' "$_id" 2>/dev/null
  done | while read -r _n _img _iid; do
    _n=${_n#/}
    case "$_n" in "$3"|*-bosun-old) continue ;; esac
    [ "$(unraid_norm_ref "$_img")" = "$_want" ] && [ "$_iid" != "$2" ] && printf '%s ' "$_n"
  done
}

# After the image behind $1 was pulled from outside Unraid: tell Unraid its digest, or its Docker tab keeps saying "update ready".
# Unraid keeps that status per image tag, not per container, so it is only told when no other container still runs an older image
# of the same tag (the one being updated is $2); otherwise the tag keeps saying "update ready", which is true for that container.
unraid_set_update_status() {
  is_unraid || return 0
  _inc="$UNRAID_DOCKERMAN/include/DockerClient.php"
  [ -r "$_inc" ] && command -v php >/dev/null 2>&1 || return 0
  _dg=$($D image inspect --format '{{range .RepoDigests}}{{.}}
{{end}}' "$1" 2>/dev/null | sed -n '/@sha256:/{p;q;}')
  _dg=${_dg#*@}
  case "$_dg" in sha256:*) ;; *) return 0 ;; esac
  _cur=$($D image inspect --format '{{.Id}}' "$1" 2>/dev/null)
  _old=$(unraid_older_users "$1" "$_cur" "$2")
  if [ -n "$_old" ]; then
    echo "[step] Left Unraid's update status for $1 as it is: ${_old% } still run an older image"
    return 0
  fi
  php -r '$docroot = dirname(dirname(dirname(dirname($argv[1])))); $_SERVER["DOCUMENT_ROOT"] = $docroot; require_once $argv[1]; (new DockerUpdate())->setUpdateStatus($argv[2], $argv[3]);' "$_inc" "$1" "$_dg" >/dev/null 2>&1 || return 0
  echo "[step] Told Unraid that $1 is up to date"
}

# Is container $1 on Unraid's autostart list? (An edit form should then show it as kept running, whatever Docker's own policy says.)
unraid_autostart_listed() {
  is_unraid || return 1
  [ -f "$UNRAID_AUTOSTART" ] && awk -v n="$1" '$1==n{f=1} END{exit !f}' "$UNRAID_AUTOSTART"
}

# Environment variables Unraid puts into every container it creates or updates itself. They are Unraid's, not the user's: an edit
# shows them as read-only and a recreate carries them over instead of saving them as settings.
unraid_injected_env() {
  case "$1" in TZ|HOST_OS|HOST_HOSTNAME|HOST_CONTAINERNAME) return 0 ;; *) return 1 ;; esac
}

# Unraid starts containers after a boot from its own autostart list (one "name [wait seconds]" per line), not from the Docker restart
# policy: it stops every container at shutdown, which `unless-stopped` honours. So a container made here with a restart policy that
# means "keep it running" (always, unless-stopped) is added to that list, and one with any other policy (no, on-failure) is taken off
# it. $1 = container name, $2 = the policy (default: read from the container). An entry Unraid already has keeps its wait time.
unraid_sync_autostart() {
  is_unraid || return 0
  _n=$1
  case "$_n" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) return 0 ;; esac
  [ -d "$(dirname "$UNRAID_AUTOSTART")" ] || return 0
  _pol=${2:-$($D inspect --type container --format '{{.HostConfig.RestartPolicy.Name}}' "$_n" 2>/dev/null)}
  _has=0; [ -f "$UNRAID_AUTOSTART" ] && awk -v n="$_n" '$1==n{f=1} END{exit !f}' "$UNRAID_AUTOSTART" && _has=1
  case "$_pol" in
    always|unless-stopped)
      [ "$_has" -eq 1 ] && return 0
      { [ -f "$UNRAID_AUTOSTART" ] && cat "$UNRAID_AUTOSTART"; printf '%s\n' "$_n"; } > "$UNRAID_AUTOSTART.tmp" 2>/dev/null \
        && mv "$UNRAID_AUTOSTART.tmp" "$UNRAID_AUTOSTART" 2>/dev/null && echo "[step] Added $_n to Unraid's autostart list" \
        || { rm -f "$UNRAID_AUTOSTART.tmp"; echo "[step] Could not update Unraid's autostart list"; } ;;
    *) unraid_forget_autostart "$_n" ;;
  esac
}

# Take a container off Unraid's autostart list (it was removed, renamed, or no longer asks to be kept running).
unraid_forget_autostart() {
  is_unraid || return 0
  case "$1" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) return 0 ;; esac
  [ -f "$UNRAID_AUTOSTART" ] || return 0
  awk -v n="$1" '$1==n{f=1} END{exit !f}' "$UNRAID_AUTOSTART" || return 0
  if awk -v n="$1" '$1!=n' "$UNRAID_AUTOSTART" > "$UNRAID_AUTOSTART.tmp" 2>/dev/null && mv "$UNRAID_AUTOSTART.tmp" "$UNRAID_AUTOSTART" 2>/dev/null; then
    echo "[step] Removed $1 from Unraid's autostart list"
  else rm -f "$UNRAID_AUTOSTART.tmp"; fi
}
