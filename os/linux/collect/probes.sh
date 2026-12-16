
export LC_ALL=C
ROOT=$BOSUN_FS_ROOT
os_type_value() {
  unraid=''
  if [ -r "$ROOT/etc/unraid-version" ]; then unraid=$(cat "$ROOT/etc/unraid-version" 2>/dev/null); fi
  if [ -n "$(printf '%s' "$unraid" | tr -d '[:space:]')" ]; then printf 'unraid'; return; fi
  id=''
  if [ -r "$ROOT/etc/os-release" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in *=*) ;; *) continue ;; esac
      key=$(printf '%s\n' "$line" | sed 's/=.*//' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
      [ "$key" = "ID" ] || continue
      value=$(printf '%s\n' "$line" | sed 's/^[^=]*=//')
      value=$(printf '%s' "$value" | tr -d '"')
      id=$(printf '%s' "$value" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    done < "$ROOT/etc/os-release"
  fi
  id=$(printf '%s' "$id" | tr '[:upper:]' '[:lower:]')
  case "$id" in
    ubuntu|pop|linuxmint) printf 'ubuntu' ;;
    debian|raspbian) printf 'debian' ;;
    '') printf 'generic' ;;
    *) printf '%s' "$id" ;;
  esac
}
unraid_array_value() {
  f=''
  for c in "$ROOT/usr/local/emhttp/state/var.ini" "$ROOT/var/local/emhttp/var.ini"; do
    if [ -r "$c" ]; then f="$c"; break; fi
  done
  if [ -z "$f" ]; then printf 'unknown'; return; fi
  md=''; fs=''
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      mdState=*) md=$(printf '%s' "$line" | sed 's/^mdState=//') ;;
      fsState=*) fs=$(printf '%s' "$line" | sed 's/^fsState=//') ;;
    esac
  done < "$f"
  md=$(printf '%s' "$md" | tr -d '"' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
  fs=$(printf '%s' "$fs" | tr -d '"' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
  if [ "$md" = "STARTED" ] && [ "$fs" = "Started" ]; then printf 'started'
  elif [ "$md" = "STARTED" ]; then printf 'stopped'
  elif [ -n "$md" ]; then printf 'stopped'
  elif [ "$fs" = "Stopped" ]; then printf 'stopped'
  else printf 'unknown'; fi
}
m() { printf '\n@@BOSUN %s\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }
for p in "$@"; do
case "$p" in
stat) m stat; head -n 1 /proc/stat; grep '^cpu[0-9]' /proc/stat ;;
mem) m mem; cat /proc/meminfo ;;
load) m load; cat /proc/loadavg; cat /proc/uptime ;;
temp) m temp
  for z in /sys/class/thermal/thermal_zone*; do
    [ -r "$z/temp" ] || continue
    printf '%s %s\n' "$(cat "$z/type" 2>/dev/null)" "$(cat "$z/temp" 2>/dev/null)"
  done
  for h in /sys/class/hwmon/hwmon*; do
    n=$(cat "$h/name" 2>/dev/null)
    case "$n" in coretemp|k10temp|zenpower|cpu_thermal) [ -r "$h/temp1_input" ] && printf '%s %s\n' "$n" "$(cat "$h/temp1_input")" ;; esac
  done ;;
netdev) m netdev; cat /proc/net/dev ;;
diskstats) m diskstats; cat /proc/diskstats ;;
gpu) m gpu
  if have nvidia-smi; then
    nvidia-smi --query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw,power.limit,fan.speed --format=csv,noheader,nounits 2>&1 | head -n 16
  else echo NONE; fi ;;
df) m df; df -P -T -k 2>/dev/null | tail -n +2 ;;
ip) m ip
  echo "SSHCONN $SSH_CONNECTION"
  printf "PHYS"; for d in /sys/class/net/*; do [ -e "$d/device" ] && printf " %s" "$(basename "$d")"; done; echo
  printf "WIFI"; for d in /sys/class/net/*; do [ -e "$d/wireless" ] && printf " %s" "$(basename "$d")"; done; echo
  if have ip; then
    echo "DEFAULT $(ip route show default 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n 1)"
    ip -j addr show 2>/dev/null || echo NOJSON
  else
    echo "DEFAULT $(awk '$2=="00000000" {print $1; exit}' /proc/net/route 2>/dev/null)"
    echo NONE
  fi ;;
services) m services
  if have systemctl; then systemctl list-units --type=service --all --no-pager --plain --no-legend 2>/dev/null | head -n 400
  else echo NONE; fi ;;
system) m system
  if [ -r "$ROOT/etc/os-release" ]; then cat "$ROOT/etc/os-release"; fi
  ostype=$(os_type_value)
  echo "@@OSTYPE $ostype"
  echo "@@KERNEL $(uname -r)"; echo "@@ARCH $(uname -m)"; echo "@@HOST $(hostname 2>/dev/null || cat "$ROOT/etc/hostname")"
  echo "@@CPUS $(grep -c ^processor "$ROOT/proc/cpuinfo")"; echo "@@MODEL $(grep -m1 'model name' "$ROOT/proc/cpuinfo" | cut -d: -f2-)"
  echo "@@CORES $(grep -m1 'cpu cores' "$ROOT/proc/cpuinfo" | cut -d: -f2-)"
  if [ "$ostype" = "unraid" ]; then echo "@@UNRAID_ARRAY $(unraid_array_value)"; fi ;;
esac
done
m end
