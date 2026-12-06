#!/bin/sh
# Bosun Linux OS detection: prints canonical key=value lines.
#
# BOSUN_FS_ROOT is a test hook. When set, /etc and /proc are read under that
# directory and lscpu is looked up at $BOSUN_FS_ROOT/usr/bin/lscpu. Empty (the
# default) means the real root. It has no effect in production.
set -f

ROOT="${BOSUN_FS_ROOT:-}"

trim() {
  printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

os_release_value() {
  want="$1"
  val=''
  if [ ! -r "${ROOT}/etc/os-release" ]; then
    printf '%s' "$val"
    return
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      *=*) ;;
      *) continue ;;
    esac
    key=$(trim "${line%%=*}")
    [ "$key" = "$want" ] || continue
    value=${line#*=}
    value=$(printf '%s' "$value" | tr -d '"')
    val=$(trim "$value")
  done < "${ROOT}/etc/os-release"
  printf '%s' "$val"
}

os_type='generic'
os_version=''
os_codename=''

unraid_raw=''
if [ -r "${ROOT}/etc/unraid-version" ]; then
  unraid_raw=$(cat "${ROOT}/etc/unraid-version" 2>/dev/null)
fi

if [ -n "$(printf '%s' "$unraid_raw" | tr -d '[:space:]')" ]; then
  os_type='unraid'
  v=${unraid_raw#*version=}
  case "$v" in
    \"*) v=${v#\"} ;;
  esac
  case "$v" in
    *\"*) v=${v%%\"*} ;;
  esac
  os_version=$(printf '%s\n' "$v" | head -n 1)
else
  id=$(os_release_value ID)
  id=$(printf '%s' "$id" | tr '[:upper:]' '[:lower:]')
  case "$id" in
    ubuntu|pop|linuxmint) os_type='ubuntu' ;;
    debian|raspbian) os_type='debian' ;;
    '') os_type='generic' ;;
    *) os_type="$id" ;;
  esac
  os_version=$(os_release_value VERSION_ID)
  os_codename=$(os_release_value VERSION_CODENAME)
fi

kernel_version=$(uname -r | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')

if [ -z "$ROOT" ]; then
  cpu_out=$(lscpu 2>/dev/null) || cpu_out=$(cat /proc/cpuinfo 2>/dev/null | head -20)
elif [ -x "${ROOT}/usr/bin/lscpu" ]; then
  cpu_out=$("${ROOT}/usr/bin/lscpu" 2>/dev/null) || cpu_out=$(cat "${ROOT}/proc/cpuinfo" 2>/dev/null | head -20)
else
  cpu_out=$(cat "${ROOT}/proc/cpuinfo" 2>/dev/null | head -20)
fi

cpu_model='Unknown'
cpu_cores=1
old_ifs=$IFS
IFS='
'
for line in $cpu_out; do
  case "$line" in
    'Model name:'*)
      value=$(trim "${line#*:}")
      value=${value%%:*}
      [ -n "$value" ] && cpu_model=$value
      ;;
    'CPU(s):'*)
      value=$(trim "${line#*:}")
      value=${value%%:*}
      [ -n "$value" ] || value='1'
      cpu_cores=$value
      ;;
  esac
done
IFS=$old_ifs

total_ram_mb=0
if [ -r "${ROOT}/proc/meminfo" ]; then
  mem_total=$(sed -n 's/.*MemTotal:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "${ROOT}/proc/meminfo" | head -n 1)
  if [ -n "$mem_total" ]; then
    # parseInt(…, 10) in the old code; shell arithmetic would read a leading zero as octal.
    mem_total=$(printf '%s' "$mem_total" | sed 's/^0*//')
    [ -n "$mem_total" ] || mem_total=0
    total_ram_mb=$(( (mem_total + 512) / 1024 ))
  fi
fi

printf 'os_type=%s\n' "$os_type"
printf 'os_version=%s\n' "$os_version"
printf 'os_codename=%s\n' "$os_codename"
printf 'kernel_version=%s\n' "$kernel_version"
printf 'cpu_model=%s\n' "$cpu_model"
printf 'cpu_cores=%s\n' "$cpu_cores"
printf 'total_ram_mb=%s\n' "$total_ram_mb"
