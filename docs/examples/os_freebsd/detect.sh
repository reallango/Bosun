#!/bin/sh
# Bosun FreeBSD detection: prints canonical key=value lines.
#
# Detection uses the FreeBSD sources the OS actually provides:
#   - /etc/os-release (ID=freebsd) when it is present and names FreeBSD;
#   - otherwise `freebsd-version -u`;
#   - uname -r / uname -m for the kernel and architecture;
#   - `sysctl -n hw.model hw.ncpu hw.physmem` for the CPU model, CPU count and RAM.
#
# A plain POSIX host without freebsd-version falls back to the generic /etc/os-release keys, so the
# script still produces the canonical lines (the package simply should not be installed there).
#
# NOT verified on a real FreeBSD host. The tests run this file with stubbed commands; see README.md.
set -f

trim() {
  printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

os_type='freebsd'
os_version=''
os_codename=''

os_release_is_freebsd='no'
if [ -r /etc/os-release ] && grep -qi '^ID="\{0,1\}freebsd"\{0,1\}$' /etc/os-release 2>/dev/null; then
  os_release_is_freebsd='yes'
fi

if [ "$os_release_is_freebsd" = 'yes' ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      *=*) ;;
      *) continue ;;
    esac
    key=$(trim "${line%%=*}")
    value=$(trim "${line#*=}" | tr -d '"')
    case "$key" in
      ID) os_type=$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]') ;;
      VERSION_ID) os_version="$value" ;;
      VERSION_CODENAME) os_codename="$value" ;;
    esac
  done < /etc/os-release
elif command -v freebsd-version >/dev/null 2>&1; then
  os_type='freebsd'
  os_version=$(freebsd-version -u 2>/dev/null | head -n 1)
else
  # Not FreeBSD: read the generic keys so the canonical lines are still produced.
  os_type='generic'
  if [ -r /etc/os-release ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        *=*) ;;
        *) continue ;;
      esac
      key=$(trim "${line%%=*}")
      value=$(trim "${line#*=}" | tr -d '"')
      case "$key" in
        ID) os_type=$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]') ;;
        VERSION_ID) os_version="$value" ;;
        VERSION_CODENAME) os_codename="$value" ;;
      esac
    done < /etc/os-release
  fi
fi

kernel_version=$(uname -r 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')

sysctl_out=$(sysctl -n hw.model hw.ncpu hw.physmem 2>/dev/null)
cpu_model=$(printf '%s\n' "$sysctl_out" | sed -n '1p')
cpu_cores=$(printf '%s\n' "$sysctl_out" | sed -n '2p')
physmem=$(printf '%s\n' "$sysctl_out" | sed -n '3p')
cpu_model=$(trim "$cpu_model")
[ -n "$cpu_model" ] || cpu_model='Unknown'
case "$cpu_cores" in ''|*[!0-9]*) cpu_cores=1 ;; esac
case "$physmem" in ''|*[!0-9]*) physmem=0 ;; esac
total_ram_mb=$(( (physmem + 524288) / 1048576 ))

printf 'os_type=%s\n' "$os_type"
printf 'os_version=%s\n' "$os_version"
printf 'os_codename=%s\n' "$os_codename"
printf 'kernel_version=%s\n' "$kernel_version"
printf 'cpu_model=%s\n' "$cpu_model"
printf 'cpu_cores=%s\n' "$cpu_cores"
printf 'total_ram_mb=%s\n' "$total_ram_mb"
