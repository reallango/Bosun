#!/bin/sh
# Live test of the docker.own feature against a real Docker daemon. It needs only a local daemon and a POSIX shell.
# Every object is prefixed bosun-owntest- and removed by the trap. It refuses to run unless BOSUN_OWN_LIVE_TEST=1.
set -u
[ "${BOSUN_OWN_LIVE_TEST-}" = 1 ] || { echo 'set BOSUN_OWN_LIVE_TEST=1 to run the live docker.own test' >&2; exit 2; }
S=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd) || exit 1
TMP=$(mktemp -d) || exit 1
P=bosun-owntest
OWN='apikey:owntest'
ID=$(printf '0123456789abcdef0123456789abcdef')
D=docker
$D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || { echo 'Docker is not available' >&2; exit 1; }
cleanup() {
  for c in $($D ps -aq --filter "name=$P-" 2>/dev/null); do $D rm -f "$c" >/dev/null 2>&1; done
  for n in $($D network ls -q --filter "name=$P-" 2>/dev/null); do $D network rm "$n" >/dev/null 2>&1; done
  for v in $($D volume ls -q --filter "name=$P-" 2>/dev/null); do $D volume rm "$v" >/dev/null 2>&1; done
  $D compose -p "$P-stack" down --remove-orphans --volumes >/dev/null 2>&1
  $D image rm -f "$P-image" >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT HUP INT TERM

pass=0; failn=0
ok() { pass=$((pass + 1)); printf 'ok - %s\n' "$1"; }
bad() { failn=$((failn + 1)); printf 'not ok - %s\n' "$1"; [ -n "${out-}" ] && printf '  output: %s\n' "$(printf '%s' "$out" | tail -c 300 | tr '\n' '|')"; }
check() { if "$@"; then ok "$DESC"; else bad "$DESC"; fi; }
contains() { case "$1" in *"$2"*) return 0 ;; esac; return 1; }

compose_script() {
  case "$1" in
    container_create|container_recreate|container_update) cat "$S/lib/registry_login.sh" "$S/lib/unraid.sh" "$S/lib/identity.sh" "$S/lib/identity_audit.sh" "$S/lib/own.sh" ;;
    stack_deploy|stack_action) cat "$S/lib/registry_login.sh" "$S/lib/unraid.sh" "$S/lib/identity.sh" "$S/lib/own.sh" "$S/lib/stackown.sh" ;;
    stack_remove) cat "$S/lib/unraid.sh" "$S/lib/own.sh" "$S/lib/stackown.sh" ;;
    own_scan|own_cleanup) cat "$S/lib/own.sh" ;;
    container_remove|network_create|network_remove|volume_create|volume_remove) cat "$S/lib/unraid.sh" "$S/lib/own.sh" ;;
    *) cat "$S/lib/unraid.sh" "$S/lib/own.sh" ;;
  esac
  cat "$S/$1.sh"
}
run() { # script, env assignments...
  n=$1; shift
  f="$TMP/run-$n.sh"
  compose_script "$n" > "$f"
  env "$@" sh "$f"
}
ownrun() { n=$1; shift; run "$n" BOSUN_PRINCIPAL_ID="$OWN" BOSUN_OWN_PRINCIPAL="$OWN" BOSUN_OWN_INSTANCE=owntest "$@"; }
refuse() { contains "$1" 'That object does not exist, or it is not yours to change'; }

$D image inspect busybox:latest >/dev/null 2>&1 || $D pull busybox:latest >/dev/null 2>&1 || { echo 'busybox:latest is not available' >&2; exit 1; }

settings="name=$P-own
image=busybox:latest
cmd=sleep
cmd=300"
out=$(ownrun container_create BOSUN_PARAM_settings="$settings" BOSUN_PARAM_allow_risky=false)
DESC='own create is stamped'; check contains "$out" 'DONE created'
DESC='owner label is the caller'; check test "$($D inspect --format '{{index .Config.Labels "bosun.own.owner"}}' "$P-own")" = "$OWN"
DESC='id label has the Bosun shape'; check test "$($D inspect --format '{{index .Config.Labels "bosun.own.id"}}' "$P-own")" != ''
out=$(ownrun container_remove BOSUN_PARAM_name="$P-own")
DESC='own remove removes the caller object'; check contains "$out" 'DONE removed'

$D create --name "$P-unlabelled" busybox:latest true >/dev/null
out=$(ownrun container_remove BOSUN_PARAM_name="$P-unlabelled")
DESC='unlabelled object is refused'; check refuse "$out"
$D create --name "$P-other" --label "bosun.own.id=$ID" --label bosun.own.owner=user:other --label bosun.own.instance=owntest busybox:latest true >/dev/null
out=$(ownrun container_remove BOSUN_PARAM_name="$P-other")
DESC='another owner is refused'; check refuse "$out"
out=$(ownrun container_remove BOSUN_PARAM_name="$P-missing")
DESC='a missing object is refused'; check refuse "$out"

for risky in 'privileged=true' 'network=host' 'volume=/etc:/x' 'volume=/var/run/docker.sock:/s' 'cap_add=SYS_ADMIN'; do
  out=$(ownrun container_create BOSUN_PARAM_settings="name=$P-risky
image=busybox:latest
$risky" BOSUN_PARAM_allow_risky=false)
  case "$risky" in
    volume=*)
      DESC="risky create is refused ($risky)"
      case "$out" in *'Own mode does not act on privileged or risky objects'*|*'own mode creates named volumes only (no host bind mounts)'*) ok "$DESC" ;; *) bad "$DESC" ;; esac ;;
    *)
      DESC="risky create is refused ($risky)"; check contains "$out" 'Own mode does not act on privileged or risky objects' ;;
  esac
done

nl=$(printf '\n')
$D create --name "$P-forged" --label "bosun.own.id=$ID" --label "bosun.own.owner=zzz${nl}bosun.own.owner=$OWN" --label bosun.own.instance=owntest busybox:latest true >/dev/null
out=$(ownrun container_remove BOSUN_PARAM_name="$P-forged")
DESC='newline-forged owner is refused'; check refuse "$out"

mkdir -p "$TMP/img"
printf 'FROM scratch\nLABEL bosun.own.id="%s"\n' "$ID" > "$TMP/img/Dockerfile"
$D build -q -t "$P-image" "$TMP/img" >/dev/null 2>&1 || bad 'build the image-baked-label image'
out=$(ownrun container_create BOSUN_PARAM_settings="name=$P-baked
image=$P-image" BOSUN_PARAM_allow_risky=false)
DESC='image-baked label is refused in own mode'; check contains "$out" 'carries bosun.own.* labels'
out=$(run container_create BOSUN_PRINCIPAL_ID=user:1 BOSUN_PARAM_settings="name=$P-baked
image=$P-image" BOSUN_PARAM_allow_risky=false)
DESC='image-baked label is refused in full mode'; check contains "$out" 'carries bosun.own.* labels'

settings="name=$P-lookalike
image=busybox:latest
cmd=sleep
cmd=300"
ownrun container_create BOSUN_PARAM_settings="$settings" BOSUN_PARAM_allow_risky=false >/dev/null
lid=$($D inspect --format '{{index .Config.Labels "bosun.own.id"}}' "$P-lookalike")
ownrun container_remove BOSUN_PARAM_name="$P-lookalike" >/dev/null
$D create --name "$P-lookalike2" --label "bosun.own.id=$lid" --label bosun.own.owner=user:other --label bosun.own.instance=owntest busybox:latest true >/dev/null
out=$(ownrun container_remove BOSUN_PARAM_name="$P-lookalike2")
DESC='a lookalike planted after deletion is not controllable'; check refuse "$out"

settings="name=$P-scan
image=busybox:latest
cmd=sleep
cmd=300"
ownrun container_create BOSUN_PARAM_settings="$settings" BOSUN_PARAM_allow_risky=false >/dev/null
out=$(ownrun network_create BOSUN_PARAM_name="$P-net" BOSUN_PARAM_driver=bridge BOSUN_PARAM_subnet=- BOSUN_PARAM_gateway=-)
DESC='own network create is stamped'; check contains "$out" 'DONE created network'
out=$(ownrun volume_create BOSUN_PARAM_name="$P-vol" BOSUN_PARAM_driver=local)
DESC='own volume create is stamped'; check contains "$out" 'DONE created volume'
$D network create "$P-net-unowned" >/dev/null
$D volume create "$P-vol-unowned" >/dev/null
out=$(ownrun own_scan)
DESC='scan prints one JSON document with no [step] lines'; check test "$(printf '%s' "$out" | grep -c '^\[step\]')" = 0
DESC='scan output starts with JSON'; case "$out" in '{'*) ok "$DESC" ;; *) bad "$DESC" ;; esac
DESC='scan output has no <no value>'; case "$out" in *'<no value>'*) bad "$DESC" ;; *) ok "$DESC" ;; esac
DESC='scan reports the owned object'; check contains "$out" "$P-scan"
DESC='scan reports the owner label'; check contains "$out" "\"owner\":\"$OWN\""
DESC='scan reports the forged object as tampered'; check contains "$out" '"tampered":true'
netlid=$($D network inspect --format '{{index .Labels "bosun.own.id"}}' "$P-net")
vollid=$($D volume inspect --format '{{index .Labels "bosun.own.id"}}' "$P-vol")
scan_obj() { printf '%s' "$out" | tr '}' '\n' | grep -F "\"name\":\"$1\""; }
obj=$(scan_obj "$P-net")
DESC='scan reports the owned network'; check test -n "$obj"
DESC='scan reports the network owner'; check contains "$obj" "\"owner\":\"$OWN\""
DESC='scan reports the network label id'; check contains "$obj" "\"label_id\":\"$netlid\""
obj=$(scan_obj "$P-vol")
DESC='scan reports the owned volume'; check test -n "$obj"
DESC='scan reports the volume owner'; check contains "$obj" "\"owner\":\"$OWN\""
DESC='scan reports the volume label id'; check contains "$obj" "\"label_id\":\"$vollid\""
obj=$(scan_obj "$P-net-unowned")
DESC='scan reports an unlabelled network as unowned'; check contains "$obj" '"owner":""'
obj=$(scan_obj "$P-vol-unowned")
DESC='scan reports an unlabelled volume as unowned'; check contains "$obj" '"owner":""'
obj=$(scan_obj bridge)
DESC='scan includes docker network ls built-ins like bridge'; check test -n "$obj"
out=$(ownrun own_remove BOSUN_PARAM_kind=network BOSUN_PARAM_name="$P-net" BOSUN_PARAM_owner="$OWN" BOSUN_PARAM_id="$netlid")
DESC='own_remove removes a labelled network owned by the caller'; check contains "$out" '"kind":"network"'
out=$(ownrun own_remove BOSUN_PARAM_kind=volume BOSUN_PARAM_name="$P-vol" BOSUN_PARAM_owner="$OWN" BOSUN_PARAM_id="$vollid")
DESC='own_remove removes a labelled volume owned by the caller'; check contains "$out" '"kind":"volume"'

settings="name=$P-clean
image=busybox:latest
cmd=sleep
cmd=300"
run container_create BOSUN_PRINCIPAL_ID="$OWN" BOSUN_OWN_PRINCIPAL="$OWN" BOSUN_OWN_INSTANCE=owntestclean BOSUN_PARAM_settings="$settings" BOSUN_PARAM_allow_risky=false >/dev/null
out=$(run own_cleanup BOSUN_PRINCIPAL_ID="$OWN" BOSUN_OWN_PRINCIPAL="$OWN" BOSUN_OWN_INSTANCE=owntestclean BOSUN_PARAM_instance=owntestclean BOSUN_PARAM_dry_run=true)
DESC='cleanup dry run counts without removing'; check contains "$out" 'would remove 1'
DESC='cleanup dry run kept the container'; check test -n "$($D ps -aq --filter name=$P-clean)"
out=$(run own_cleanup BOSUN_PRINCIPAL_ID="$OWN" BOSUN_OWN_PRINCIPAL="$OWN" BOSUN_OWN_INSTANCE=owntestclean BOSUN_PARAM_instance=owntestclean BOSUN_PARAM_dry_run=false)
DESC='cleanup removes the owned container'; check contains "$out" 'removed 1'

run network_create BOSUN_PRINCIPAL_ID="$OWN" BOSUN_OWN_PRINCIPAL="$OWN" BOSUN_OWN_INSTANCE=owntestnet BOSUN_PARAM_name="$P-clean-net" BOSUN_PARAM_driver=bridge BOSUN_PARAM_subnet=- BOSUN_PARAM_gateway=- >/dev/null
run volume_create BOSUN_PRINCIPAL_ID="$OWN" BOSUN_OWN_PRINCIPAL="$OWN" BOSUN_OWN_INSTANCE=owntestnet BOSUN_PARAM_name="$P-clean-vol" BOSUN_PARAM_driver=local >/dev/null
out=$(run own_cleanup BOSUN_PRINCIPAL_ID="$OWN" BOSUN_OWN_PRINCIPAL="$OWN" BOSUN_OWN_INSTANCE=owntestnet BOSUN_PARAM_instance=owntestnet BOSUN_PARAM_dry_run=true)
DESC='cleanup dry run counts the owned network and volume'; check contains "$out" 'would remove 2'
out=$(run own_cleanup BOSUN_PRINCIPAL_ID="$OWN" BOSUN_OWN_PRINCIPAL="$OWN" BOSUN_OWN_INSTANCE=owntestnet BOSUN_PARAM_instance=owntestnet BOSUN_PARAM_dry_run=false)
DESC='cleanup removes the owned network and volume'; check contains "$out" 'removed 2'

if $D compose version >/dev/null 2>&1; then
  badyaml="services:
  web:
    image: busybox:latest
    build: ."
  out=$(ownrun stack_deploy BOSUN_PARAM_name="$P-stack" BOSUN_PARAM_source=editor BOSUN_PARAM_yaml="$badyaml" BOSUN_PARAM_env='' BOSUN_PARAM_repo=- BOSUN_PARAM_branch=- BOSUN_PARAM_file=- BOSUN_PARAM_pull=false BOSUN_PARAM_allow_risky=false BOSUN_PARAM_override='' BOSUN_PARAM_identity='')
  DESC='own stack rejects build in raw YAML'; check contains "$out" 'the compose file uses build'
  badyaml="services:
  web:
    image: busybox:latest
    env_file: /etc/passwd"
  out=$(ownrun stack_deploy BOSUN_PARAM_name="$P-stack" BOSUN_PARAM_source=editor BOSUN_PARAM_yaml="$badyaml" BOSUN_PARAM_env='' BOSUN_PARAM_repo=- BOSUN_PARAM_branch=- BOSUN_PARAM_file=- BOSUN_PARAM_pull=false BOSUN_PARAM_allow_risky=false BOSUN_PARAM_override='' BOSUN_PARAM_identity='')
  DESC='own stack rejects env_file in raw YAML'; check contains "$out" 'the compose file uses env_file'
  badyaml="services:
  web:
    image: busybox:latest
    environment:
      HOME: \${HOME}"
  out=$(ownrun stack_deploy BOSUN_PARAM_name="$P-stack" BOSUN_PARAM_source=editor BOSUN_PARAM_yaml="$badyaml" BOSUN_PARAM_env='' BOSUN_PARAM_repo=- BOSUN_PARAM_branch=- BOSUN_PARAM_file=- BOSUN_PARAM_pull=false BOSUN_PARAM_allow_risky=false BOSUN_PARAM_override='' BOSUN_PARAM_identity='')
  DESC='own stack rejects host interpolation'; check contains "$out" 'host environment interpolation'
  DESC='a refused own stack left no container'; check test -z "$($D ps -aq --filter "label=com.docker.compose.project=$P-stack" 2>/dev/null)"
  yaml="services:
  web:
    image: busybox:latest
    command: [\"sleep\", \"300\"]"
  out=$(ownrun stack_deploy BOSUN_PARAM_name="$P-stack" BOSUN_PARAM_source=editor BOSUN_PARAM_yaml="$yaml" BOSUN_PARAM_env='' BOSUN_PARAM_repo=- BOSUN_PARAM_branch=- BOSUN_PARAM_file=- BOSUN_PARAM_pull=false BOSUN_PARAM_allow_risky=false BOSUN_PARAM_override='' BOSUN_PARAM_identity='')
  DESC='own stack deploy'; check contains "$out" "DONE deployed $P-stack"
  objs=$($D ps -aq --filter "label=com.docker.compose.project=$P-stack" 2>/dev/null)
  nets=$($D network ls -q --filter "label=com.docker.compose.project=$P-stack" 2>/dev/null)
  out="containers: $objs networks: $nets"
  DESC='own stack objects exist after deploy'; check test -n "$objs"
  DESC='own stack network exists after deploy'; check test -n "$nets"
  for c in $objs; do
    out=$($D inspect --format '{{index .Config.Labels "bosun.own.id"}}|{{index .Config.Labels "bosun.own.owner"}}|{{index .Config.Labels "bosun.own.instance"}}|{{index .Config.Labels "bosun.own.stack"}}' "$c")
    DESC="own stack container has the ownership labels ($c)"; check contains "$out" "$OWN"
    DESC="own stack container has the stack label ($c)"; check contains "$out" "$P-stack"
  done
  for n in $nets; do
    out=$($D inspect --format '{{index .Labels "bosun.own.id"}}|{{index .Labels "bosun.own.owner"}}|{{index .Labels "bosun.own.instance"}}|{{index .Labels "bosun.own.stack"}}' "$n")
    DESC="own stack network has the ownership labels ($n)"; check contains "$out" "$OWN"
    DESC="own stack network has the stack label ($n)"; check contains "$out" "$P-stack"
  done
  out=$(ownrun own_scan)
  for n in $nets; do
    nname=$($D network inspect --format '{{.Name}}' "$n")
    obj=$(scan_obj "$nname")
    DESC="scan reports the compose-project network ($nname)"; check contains "$obj" "\"stack\":\"$P-stack\""
    DESC="scan reports the compose-project network owner ($nname)"; check contains "$obj" "\"owner\":\"$OWN\""
  done
  for op in stop start restart; do
    out=$(ownrun stack_action BOSUN_PARAM_name="$P-stack" BOSUN_PARAM_op="$op")
    DESC="own stack $op"; check contains "$out" "DONE $op: $P-stack"
  done
  $D create --name "$P-stack-foreign" --label "com.docker.compose.project=$P-stack" --label "bosun.own.id=$ID" --label bosun.own.owner=user:other --label bosun.own.instance=owntest busybox:latest true >/dev/null
  out=$(ownrun stack_action BOSUN_PARAM_name="$P-stack" BOSUN_PARAM_op=start)
  DESC='a foreign object in the project is refused'; check refuse "$out"
  $D rm -f "$P-stack-foreign" >/dev/null 2>&1
  out=$(ownrun stack_remove BOSUN_PARAM_name="$P-stack" BOSUN_PARAM_volumes=false)
  DESC='own stack remove'; check contains "$out" "DONE removed stack $P-stack"
else
  printf 'skip - docker compose is not available\n'
fi

printf '%s passed, %s failed\n' "$pass" "$failn"
[ "$failn" = 0 ]
