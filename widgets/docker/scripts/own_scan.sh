#!/bin/sh
# Docker (Linux): list every container, network and volume with only Bosun's own labels and the compose project label,
# plus the image and the privileged/risky flags, as one JSON object `{ "objects": [ ... ] }`. Read-only: it changes
# nothing and it is not an authorization check (a host script re-reads the label itself before it acts).
#
# The poller (leader only) runs this on the widget's interval and feeds the result to the pure reconcile function. A
# container without a bosun.own.id label is reported too, as unowned, so the report can show what Bosun did not create.
set -u
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }

D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || fail 'Docker is not available to this account'

# A field separator that is not IFS whitespace, so empty middle/trailing fields survive `read`.
SEP=$(printf '\037')
nl='
'
tmp="${TMPDIR:-/tmp}"

js() { printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\r' | tr '\n\t' '  ')"; }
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

echo '[step] Reading containers'
$D ps -a --format '{{.ID}}' 2>/dev/null | while IFS= read -r id; do
  [ -n "$id" ] || continue
  fmt='{{.Id}}{{"\u001f"}}{{.Name}}{{"\u001f"}}{{.Config.Image}}{{"\u001f"}}{{.HostConfig.Privileged}}{{"\u001f"}}{{.HostConfig.NetworkMode}}{{"\u001f"}}{{.HostConfig.PidMode}}{{"\u001f"}}{{.HostConfig.IpcMode}}{{"\u001f"}}{{.HostConfig.UsernsMode}}{{"\u001f"}}{{if .HostConfig.CapAdd}}1{{else}}0{{end}}{{"\u001f"}}{{if .HostConfig.Devices}}1{{else}}0{{end}}{{"\u001f"}}{{if .HostConfig.VolumesFrom}}1{{else}}0{{end}}{{"\u001f"}}{{if .HostConfig.Links}}1{{else}}0{{end}}{{"\u001f"}}{{if .Mounts}}{{range .Mounts}}{{if eq .Type "bind"}}B{{end}}{{end}}{{end}}{{"\u001f"}}{{range .HostConfig.SecurityOpt}}{{.}};{{end}}{{"\u001f"}}{{index .Config.Labels "bosun.own.id"}}{{"\u001f"}}{{index .Config.Labels "bosun.own.owner"}}{{"\u001f"}}{{index .Config.Labels "bosun.own.instance"}}{{"\u001f"}}{{index .Config.Labels "com.docker.compose.project"}}'
  line=$($D inspect --type container --format "$fmt" "$id" 2>/dev/null) || continue
  IFS="$SEP" read -r cid cname cimage cpriv cnet cpid cipc cuser ccap cdev cvfrom clinks cbind csec clid cowner cinst cstack <<EOS
$line
EOS
  cname=${cname#/}
  # Docker merges the image's labels into Config.Labels. A bosun.own.* label that is also on the image is the image's
  # label, not this container's: the object counts as unlabelled (and the report notes why).
  cimgown=0
  if [ -n "$clid$cowner$cinst" ]; then
    _iid=$($D inspect --type container --format '{{.Image}}' "$cid" 2>/dev/null)
    _il=$($D image inspect --format '{{range $k,$v := .Config.Labels}}{{$k}}={{$v}}
{{end}}' "$_iid" 2>/dev/null)
    for _pair in "bosun.own.id=$clid" "bosun.own.owner=$cowner" "bosun.own.instance=$cinst"; do
      [ -n "${_pair#*=}" ] || continue
      case "$nl$_il$nl" in *"$nl$_pair$nl"*) cimgown=1 ;; esac
    done
    [ "$cimgown" = 0 ] || { clid=''; cowner=''; cinst=''; }
  fi
  r=$(risky_of "$cpriv" "$cnet" "$cpid" "$cipc" "$cuser" "$ccap" "$cdev" "$cvfrom" "$clinks" "$cbind" "$csec")
  printf 'C\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\n' "$cid" "$cname" "$cimage" "$cpriv" "$r" "$clid" "$cowner" "$cinst" "$cstack" "$cimgown"
done > "$tmp/bosun-own-containers.$$"

echo '[step] Reading networks'
$D network ls --format '{{.ID}}' 2>/dev/null | while IFS= read -r id; do
  [ -n "$id" ] || continue
  fmt='{{.Id}}{{"\u001f"}}{{.Name}}{{"\u001f"}}{{index .Labels "bosun.own.id"}}{{"\u001f"}}{{index .Labels "bosun.own.owner"}}{{"\u001f"}}{{index .Labels "bosun.own.instance"}}{{"\u001f"}}{{index .Labels "com.docker.compose.project"}}'
  line=$($D network inspect --type network --format "$fmt" "$id" 2>/dev/null) || continue
  IFS="$SEP" read -r nid nname nlid nowner ninst nstack <<EOS
$line
EOS
  printf 'N\037%s\037%s\037%s\037%s\037%s\037%s\n' "$nid" "$nname" "$nlid" "$nowner" "$ninst" "$nstack"
done > "$tmp/bosun-own-networks.$$"

echo '[step] Reading volumes'
$D volume ls --format '{{.Name}}' 2>/dev/null | while IFS= read -r name; do
  [ -n "$name" ] || continue
  fmt='{{.Name}}{{"\u001f"}}{{index .Labels "bosun.own.id"}}{{"\u001f"}}{{index .Labels "bosun.own.owner"}}{{"\u001f"}}{{index .Labels "bosun.own.instance"}}{{"\u001f"}}{{index .Labels "com.docker.compose.project"}}'
  line=$($D volume inspect --type volume --format "$fmt" "$name" 2>/dev/null) || continue
  IFS="$SEP" read -r vname vlid vowner vinst vstack <<EOS
$line
EOS
  printf 'V\037%s\037%s\037%s\037%s\037%s\n' "$vname" "$vlid" "$vowner" "$vinst" "$vstack"
done > "$tmp/bosun-own-volumes.$$"

first=1
out=''
emit() {
  if [ "$first" -eq 1 ]; then first=0; else out="$out,"; fi
  out="$out$1"
}
for f in containers networks volumes; do
  p="$tmp/bosun-own-$f.$$"
  while IFS="$SEP" read -r kind a b c d e g h i j k; do
    case "$kind" in
      C) emit "{\"kind\":\"container\",\"docker_id\":$(js "$a"),\"name\":$(js "$b"),\"image\":$(js "$c"),\"privileged\":$(jb "$d"),\"risky\":$(jb "$e"),\"label_id\":$(js "$g"),\"owner\":$(js "$h"),\"instance\":$(js "$i"),\"stack\":$(js "$j"),\"image_labels\":$(jb "$k")}" ;;
      N) emit "{\"kind\":\"network\",\"docker_id\":$(js "$a"),\"name\":$(js "$b"),\"image\":\"\",\"privileged\":false,\"risky\":false,\"label_id\":$(js "$c"),\"owner\":$(js "$d"),\"instance\":$(js "$e"),\"stack\":$(js "$g")}" ;;
      V) emit "{\"kind\":\"volume\",\"docker_id\":$(js "$a"),\"name\":$(js "$a"),\"image\":\"\",\"privileged\":false,\"risky\":false,\"label_id\":$(js "$b"),\"owner\":$(js "$c"),\"instance\":$(js "$d"),\"stack\":$(js "$e")}" ;;
    esac
  done < "$p"
  rm -f "$p"
done
printf '{"objects":[%s]}\n' "$out"
