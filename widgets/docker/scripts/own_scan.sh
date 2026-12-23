#!/bin/sh
# Docker (Linux): list every container, network and volume with only Bosun's own labels and the compose project label,
# plus the image and the privileged/risky flags, as one JSON object `{ "objects": [ ... ] }`. Read-only: it changes
# nothing and it is not an authorization check (a host script re-reads the label itself before it acts).
#
# The labels are read one at a time and validated by lib/own.sh: a label value that contains a newline, CR, tab or any
# control character, an incomplete set or an unexpected bosun.own.* key marks the object `tampered` (never owned).
#
# The poller (leader only) runs this on the widget's interval and feeds the result to the pure reconcile function. A
# container without a bosun.own.id label is reported too, as unowned, so the report can show what Bosun did not create.
set -u
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || fail 'Docker is not available to this account'

# A field separator that is not IFS whitespace, so empty middle/trailing fields survive `read`.
SEP=$(printf '\037')
tmp="${TMPDIR:-/tmp}"
cleanup_tmp() { rm -f "$tmp"/bosun-own-*.$$; }
trap cleanup_tmp EXIT HUP INT TERM

js() { printf '"%s"' "$(printf '%s' "$1" | LC_ALL=C tr -d '\000-\037\177' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"; }
jb() { case "$1" in true|1) printf true ;; *) printf false ;; esac; }
# Risky: privileged, a host/container: namespace, a bind mount (the Docker socket is one), capabilities, devices,
# security options that weaken isolation, --volumes-from or --link.
risky_of() { # privileged net pid ipc userns cap dev vfrom links bind sec
  [ "$1" = true ] && { printf true; return; }
  case "$2$3$4$5" in *host*|*container:*) printf true; return ;; esac
  [ "$6" = 1 ] && { printf true; return; }
  [ "$7" = 1 ] && { printf true; return; }
  [ "$8" = 1 ] && { printf true; return; }
  [ "$9" = 1 ] && { printf true; return; }
  case "${10}" in *B*) printf true; return ;; esac
  case "${11}" in *unconfined*|*label=disable*|*label:disable*) printf true; return ;; esac
  printf false
}

ids="$tmp/bosun-own-container-ids.$$"
$D ps -a --format '{{.ID}}' > "$ids" 2>/dev/null || fail 'docker ps failed'
while IFS= read -r id; do
  [ -n "$id" ] || continue
  fmt='{{.Id}}{{"\u001f"}}{{.Name}}{{"\u001f"}}{{.Config.Image}}{{"\u001f"}}{{.Image}}{{"\u001f"}}{{.HostConfig.Privileged}}{{"\u001f"}}{{.HostConfig.NetworkMode}}{{"\u001f"}}{{.HostConfig.PidMode}}{{"\u001f"}}{{.HostConfig.IpcMode}}{{"\u001f"}}{{.HostConfig.UsernsMode}}{{"\u001f"}}{{if .HostConfig.CapAdd}}1{{else}}0{{end}}{{"\u001f"}}{{if .HostConfig.Devices}}1{{else}}0{{end}}{{"\u001f"}}{{if .HostConfig.VolumesFrom}}1{{else}}0{{end}}{{"\u001f"}}{{if .HostConfig.Links}}1{{else}}0{{end}}{{"\u001f"}}{{if .Mounts}}{{range .Mounts}}{{if eq .Type "bind"}}B{{end}}{{end}}{{end}}{{"\u001f"}}{{range .HostConfig.SecurityOpt}}{{.}};{{end}}{{"\u001f"}}{{with index .Config.Labels "com.docker.compose.project"}}{{.}}{{end}}'
  line=$($D inspect --type container --format "$fmt" "$id" 2>/dev/null) || fail "docker inspect failed for container $id"
  IFS="$SEP" read -r cid cname cimage cimgid cpriv cnet cpid cipc cuser ccap cdev cvfrom clinks cbind csec cstack <<EOS
$line
EOS
  cname=${cname#/}
  clid=''; cowner=''; cinst=''; ctamper=0
  own_inspect_own container "$cid" || fail "docker label inspect failed for container $cid"
  case "${_gstate-}" in
    owned) clid=$_gid; cowner=$_gowner; cinst=$_ginst; [ -n "$cstack" ] || cstack=$_gstack ;;
    tampered) ctamper=1 ;;
  esac
  # Docker merges the image's labels into Config.Labels. A bosun.own.* label that is also on the image is the image's
  # label, not this container's: the object counts as unlabelled (and the report notes why). own_inspect_own already
  # drops those values; the flag below only says that the image itself carries such a label.
  cimgown=0
  if [ -n "$cimgid" ]; then
    _il=$(own_image_own_keys "$cimgid" 2>/dev/null) || _il=''
    [ -z "$_il" ] || cimgown=1
  fi
  r=$(risky_of "$cpriv" "$cnet" "$cpid" "$cipc" "$cuser" "$ccap" "$cdev" "$cvfrom" "$clinks" "$cbind" "$csec")
  printf 'C\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\n' "$cid" "$cname" "$cimage" "$cpriv" "$r" "$clid" "$cowner" "$cinst" "$cstack" "$cimgown" "$ctamper"
done < "$ids" > "$tmp/bosun-own-containers.$$"
rm -f "$ids"

ids="$tmp/bosun-own-network-ids.$$"
$D network ls --format '{{.ID}}' > "$ids" 2>/dev/null || fail 'docker network ls failed'
while IFS= read -r id; do
  [ -n "$id" ] || continue
  fmt='{{.Id}}{{"\u001f"}}{{.Name}}{{"\u001f"}}{{with index .Labels "com.docker.compose.project"}}{{.}}{{end}}'
  line=$($D network inspect --format "$fmt" "$id" 2>/dev/null) || fail "docker network inspect failed for network $id"
  IFS="$SEP" read -r nid nname nstack <<EOS
$line
EOS
  nlid=''; nowner=''; ninst=''; ntamper=0
  own_inspect_own network "$id" || fail "docker label inspect failed for network $id"
  case "${_gstate-}" in
    owned) nlid=$_gid; nowner=$_gowner; ninst=$_ginst; [ -n "$nstack" ] || nstack=$_gstack ;;
    tampered) ntamper=1 ;;
  esac
  printf 'N\037%s\037%s\037%s\037%s\037%s\037%s\037%s\n' "$nid" "$nname" "$nlid" "$nowner" "$ninst" "$nstack" "$ntamper"
done < "$ids" > "$tmp/bosun-own-networks.$$"
rm -f "$ids"

ids="$tmp/bosun-own-volume-names.$$"
$D volume ls --format '{{.Name}}' > "$ids" 2>/dev/null || fail 'docker volume ls failed'
while IFS= read -r name; do
  [ -n "$name" ] || continue
  fmt='{{.Name}}{{"\u001f"}}{{with index .Labels "com.docker.compose.project"}}{{.}}{{end}}'
  line=$($D volume inspect --format "$fmt" "$name" 2>/dev/null) || fail "docker volume inspect failed for volume $name"
  IFS="$SEP" read -r vname vstack <<EOS
$line
EOS
  vlid=''; vowner=''; vinst=''; vtamper=0
  own_inspect_own volume "$name" || fail "docker label inspect failed for volume $name"
  case "${_gstate-}" in
    owned) vlid=$_gid; vowner=$_gowner; vinst=$_ginst; [ -n "$vstack" ] || vstack=$_gstack ;;
    tampered) vtamper=1 ;;
  esac
  printf 'V\037%s\037%s\037%s\037%s\037%s\037%s\n' "$vname" "$vlid" "$vowner" "$vinst" "$vstack" "$vtamper"
done < "$ids" > "$tmp/bosun-own-volumes.$$"
rm -f "$ids"

first=1
out=''
emit() {
  if [ "$first" -eq 1 ]; then first=0; else out="$out,"; fi
  out="$out$1"
}
for f in containers networks volumes; do
  p="$tmp/bosun-own-$f.$$"
  while IFS="$SEP" read -r kind a b c d e g h i j k l; do
    case "$kind" in
      C) emit "{\"kind\":\"container\",\"docker_id\":$(js "$a"),\"name\":$(js "$b"),\"image\":$(js "$c"),\"privileged\":$(jb "$d"),\"risky\":$(jb "$e"),\"label_id\":$(js "$g"),\"owner\":$(js "$h"),\"instance\":$(js "$i"),\"stack\":$(js "$j"),\"image_labels\":$(jb "$k"),\"tampered\":$(jb "$l")}" ;;
      N) emit "{\"kind\":\"network\",\"docker_id\":$(js "$a"),\"name\":$(js "$b"),\"image\":\"\",\"privileged\":false,\"risky\":false,\"label_id\":$(js "$c"),\"owner\":$(js "$d"),\"instance\":$(js "$e"),\"stack\":$(js "$g"),\"tampered\":$(jb "$h")}" ;;
      V) emit "{\"kind\":\"volume\",\"docker_id\":$(js "$a"),\"name\":$(js "$a"),\"image\":\"\",\"privileged\":false,\"risky\":false,\"label_id\":$(js "$b"),\"owner\":$(js "$c"),\"instance\":$(js "$d"),\"stack\":$(js "$e"),\"tampered\":$(jb "$g")}" ;;
    esac
  done < "$p"
  rm -f "$p"
done
printf '{"objects":[%s]}\n' "$out"
