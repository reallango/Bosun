#!/bin/sh
# Docker (Linux): checks one URL from the host and reports the state of the container a reachability gate watches.
# The URL host may name a container (or an alias/DNS name) on a Docker network; it is then resolved to that
# container's IP on the chosen network(s), keeping the original Host header and port. The response body is never
# printed. When the check cannot run at all (Docker down, no curl/wget/python3, unreadable URL) the script prints
# ERROR and exits non-zero, which the engine treats as an unknown result.
container="$BOSUN_PARAM_container"
url="$BOSUN_PARAM_url"
network="$BOSUN_PARAM_network"
[ "$network" = "*" ] && network=""
timeout="${BOSUN_PARAM_timeout_s:-5}"
accept="${BOSUN_PARAM_accept:-200-399}"

case "$container" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) echo 'ERROR: invalid container name'; exit 1 ;; esac
case "$timeout" in ''|*[!0-9]*) echo 'ERROR: timeout_s must be a whole number of seconds'; exit 1 ;; esac
[ "$timeout" -ge 1 ] && [ "$timeout" -le 120 ] || { echo 'ERROR: timeout_s must be from 1 to 120'; exit 1; }

D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || { echo 'ERROR: Docker is not available to this account'; exit 3; }

esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\001-\037'; }
now_ms() {
  _n=$(date +%s%N 2>/dev/null)
  case "$_n" in ''|*[!0-9]*) echo $(( $(date +%s) * 1000 )) ;; *) echo $(( _n / 1000000 )) ;; esac
}
print_row() {
  # $1 ok (true/false), $2 status (number or empty), $3 error, $4 ms, $5 resolved_via
  if [ -n "$2" ]; then st="$2"; else st=null; fi
  if [ -n "$3" ]; then er="\"$(esc "$3")\""; else er=null; fi
  printf '{"container_state":"%s","ok":%s,"status":%s,"error":%s,"ms":%s,"resolved_via":"%s"}\n' \
    "$(esc "$state")" "$1" "$st" "$er" "$4" "$(esc "$5")"
}

state=$($D inspect --type container --format '{{.State.Status}}' "$container" 2>/dev/null) || state=''
case "$state" in ''|'<no value>') state=missing ;; esac
if [ "$state" = missing ]; then
  print_row false '' "container $container was not found" 0 ''
  exit 0
fi

case "$url" in
  http://*) scheme=http; rest=${url#http://} ;;
  https://*) scheme=https; rest=${url#https://} ;;
  *) echo 'ERROR: the URL must start with http:// or https://'; exit 1 ;;
esac
authority=${rest%%/*}
pathpart=${rest#"$authority"}
[ -n "$pathpart" ] || pathpart=/
authority=${authority##*@}
case "$authority" in ''|*' '*) echo 'ERROR: the URL has no usable host'; exit 1 ;; esac
case "$authority" in
  \[*\]:*) host=${authority%%\]:*}; host=${host#\[}; port=${authority##*\]:} ;;
  \[*\]) host=${authority#\[}; host=${host%\]}; [ "$scheme" = https ] && port=443 || port=80 ;;
  *:*) host=${authority%%:*}; port=${authority##*:} ;;
  *) host=$authority; [ "$scheme" = https ] && port=443 || port=80 ;;
esac
case "$port" in ''|*[!0-9]*) echo 'ERROR: the URL has an invalid port'; exit 1 ;; esac

# The networks the gate watches: the configured one, else every network the container is attached to (readable
# even while the container is stopped).
nets=''
if [ -n "$network" ]; then
  nets="$network"
else
  nets=$($D inspect --type container --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}
{{end}}' "$container" 2>/dev/null)
fi

resolved_ip=''
resolved_net=''
resolve_on_network() {
  _net=$1
  [ -n "$_net" ] || return 1
  case "$host" in *[!A-Za-z0-9_.-]*) return 1 ;; esac
  _ip=$($D network inspect "$_net" --format "{{range \$id, \$c := .Containers}}{{if eq \$c.Name \"$host\"}}{{\$c.IPv4Address}}{{end}}{{end}}" 2>/dev/null)
  if [ -n "$_ip" ]; then
    resolved_ip=${_ip%%/*}; resolved_net=$_net; return 0
  fi
  # The URL may name an alias of another container on that network.
  for _cname in $($D network inspect "$_net" --format '{{range $id, $c := .Containers}}{{$c.Name}}
{{end}}' 2>/dev/null); do
    _aliases=$($D inspect --type container --format "{{range \$k, \$v := .NetworkSettings.Networks}}{{if eq \$k \"$_net\"}}{{range \$v.Aliases}}{{.}} {{end}}{{end}}{{end}}" "$_cname" 2>/dev/null)
    case " $_aliases " in
      *" $host "*)
        _ip=$($D network inspect "$_net" --format "{{range \$id, \$c := .Containers}}{{if eq \$c.Name \"$_cname\"}}{{\$c.IPv4Address}}{{end}}{{end}}" 2>/dev/null)
        if [ -n "$_ip" ]; then resolved_ip=${_ip%%/*}; resolved_net=$_net; return 0; fi ;;
    esac
  done
  return 1
}
case "$host" in
  *[!0-9.]*) for _n in $nets; do resolve_on_network "$_n" && break; done ;;
esac

if [ -n "$resolved_ip" ]; then
  resolved_via="$resolved_ip ($resolved_net)"
  target_url="$scheme://$resolved_ip:$port$pathpart"
else
  resolved_via="$host (not resolved)"
  target_url="$url"
fi

start=$(now_ms)
status=''
error=''
if command -v curl >/dev/null 2>&1; then
  errf=$(mktemp 2>/dev/null || printf '/tmp/bosun-reach-%s' "$$")
  if [ -n "$resolved_ip" ]; then
    status=$(curl -sS -o /dev/null -w '%{http_code}' --max-time "$timeout" --resolve "$host:$port:$resolved_ip" "$url" 2>"$errf")
  else
    status=$(curl -sS -o /dev/null -w '%{http_code}' --max-time "$timeout" "$url" 2>"$errf")
  fi
  rc=$?
  if [ "$rc" -ne 0 ] || [ "$status" = 000 ]; then
    error=$(tail -n 1 "$errf" 2>/dev/null)
    [ -n "$error" ] || error="curl could not reach the URL (exit $rc)"
    status=''
  fi
  rm -f "$errf"
elif command -v wget >/dev/null 2>&1; then
  if [ "$scheme" = https ] && [ -n "$resolved_ip" ]; then
    out=$(wget -S -q -O /dev/null --timeout="$timeout" --no-check-certificate --header="Host: $authority" "$target_url" 2>&1)
  else
    out=$(wget -S -q -O /dev/null --timeout="$timeout" --header="Host: $authority" "$target_url" 2>&1)
  fi
  rc=$?
  status=$(printf '%s\n' "$out" | sed -n 's/.*HTTP\/[0-9.]* \([0-9][0-9][0-9]\).*/\1/p' | tail -n 1)
  if [ -z "$status" ] || [ "$rc" -ne 0 ]; then
    error=$(printf '%s\n' "$out" | tail -n 1)
    [ -n "$error" ] || error="wget could not reach the URL (exit $rc)"
    status=''
  fi
elif command -v python3 >/dev/null 2>&1; then
  out=$(python3 - "$target_url" "$authority" "$timeout" "$([ "$scheme" = https ] && [ -n "$resolved_ip" ] && echo insecure || echo secure)" <<'PY' 2>&1
import ssl, sys, urllib.error, urllib.request
url, host, timeout, mode = sys.argv[1:5]
headers = {'Host': host, 'User-Agent': 'bosun-reachability'}
ctx = ssl._create_unverified_context() if mode == 'insecure' else None
try:
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=float(timeout), context=ctx) as r:
        print('OK', r.status)
except urllib.error.HTTPError as e:
    print('OK', e.code)
except Exception as e:  # noqa: BLE001 - the message is what the gate records
    print('ERR', str(e).splitlines()[0][:200] if str(e) else e.__class__.__name__)
PY
)
  case "$out" in
    OK\ *) status=${out#OK } ;;
    ERR\ *) error=${out#ERR } ;;
    *) error=$(printf '%s\n' "$out" | tail -n 1); [ -n "$error" ] || error='python3 could not run the check' ;;
  esac
else
  echo 'ERROR: no curl, wget or python3 is available on the host to check the URL' >&2
  exit 4
fi
end=$(now_ms)
ms=$(( end - start ))

accepts() {
  _s=$1
  case "$_s" in ''|*[!0-9]*) return 1 ;; esac
  for _r in $(printf '%s' "$accept" | tr ',' ' '); do
    case "$_r" in
      *-*) _lo=${_r%-*}; _hi=${_r#*-} ;;
      *) _lo=$_r; _hi=$_r ;;
    esac
    case "$_lo$_hi" in ''|*[!0-9]*) continue ;; esac
    [ ${#_lo} -eq 3 ] && [ ${#_hi} -eq 3 ] || continue
    if [ "$_s" -ge "$_lo" ] && [ "$_s" -le "$_hi" ]; then return 0; fi
  done
  return 1
}
if [ -n "$status" ] && accepts "$status"; then
  print_row true "$status" '' "$ms" "$resolved_via"
else
  [ -n "$error" ] || error="the URL answered with status $status"
  print_row false "$status" "$error" "$ms" "$resolved_via"
fi
