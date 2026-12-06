#!/bin/sh
# Bosun FreeBSD collection probes: prints canonical JSON sections under @@BOSUN markers.
#
# The normalizer is `canonical`, so this script prints the shapes core stores (see
# docs/plans/os-packages-phase-4.md). Cumulative counters are declared with their unit and core diffs
# them between polls:
#   load      vm.loadavg (1, 5 and 15 minute load average; needs OS API level 2)
#   stat      kern.cp_time and kern.cp_times (per CPU), in ticks (1 tick = 1 ms on FreeBSD); uptime from kern.boottime
#   mem       hw.physmem and vm.stats.vm.* pages; swap used from swapinfo -k
#   netdev    netstat -ibn byte counters
#   diskstats iostat -x -I -d cumulative kilobyte counters
#   df        df -P -k (1024-blocks)
#   ip        ifconfig -a
#   services  service -e
#   system    uname / freebsd-version / sysctl
#
# Run on a real FreeBSD 15.1-RELEASE host (see README.md); the unit tests run it with stubbed commands.

export LC_ALL=C

m() { printf '\n@@BOSUN %s\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g;s/"/\\"/g'
}

for p in "$@"; do
case "$p" in
stat)
  m stat
  ncpu=$(sysctl -n hw.ncpu 2>/dev/null)
  case "$ncpu" in ''|*[!0-9]*) ncpu=1 ;; esac
  ct=$(sysctl -n kern.cp_time 2>/dev/null)
  # kern.cp_times has the same five counters for every CPU, in CPU order (absent on a kernel without it).
  cts=$(sysctl -n kern.cp_times 2>/dev/null)
  # kern.boottime prints `{ sec = 1796555108, usec = 123456 } Sun Dec  6 ...`; uptime is now less that second count.
  boot=$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/^[{ ]*sec = \([0-9][0-9]*\).*/\1/p' | head -n 1)
  now=$(date +%s 2>/dev/null)
  if [ -n "$ct" ]; then
    printf '%s\n' "$ct" | awk -v threads="$ncpu" -v cts="$cts" -v boot="$boot" -v now="$now" '
      {
        total = 0
        for (i = 1; i <= NF; i++) total += $i
        # user nice sys intr idle: idle is the last of the five counters
        idle = $NF
        extra = ""
        n = split(cts, c, " ")
        if (n >= 5 && n % 5 == 0) {
          list = ""
          for (k = 0; k < n / 5; k++) {
            ct = 0
            for (j = 1; j <= 5; j++) ct += c[k * 5 + j]
            list = list (k > 0 ? "," : "") sprintf("{\"id\":%d,\"idle\":%d,\"total\":%d}", k, c[k * 5 + 5], ct)
          }
          extra = extra ",\"cores\":[" list "]"
        }
        if (boot ~ /^[0-9]+$/ && now ~ /^[0-9]+$/ && now + 0 >= boot + 0) extra = extra sprintf(",\"uptimeSeconds\":%d", now - boot)
        printf "{\"unit\":\"ticks\",\"idle\":%d,\"total\":%d,\"threads\":%d%s}\n", idle, total, threads, extra
      }'
  fi
  ;;
mem)
  m mem
  total=$(sysctl -n hw.physmem 2>/dev/null)
  page=$(sysctl -n hw.pagesize 2>/dev/null)
  free=$(sysctl -n vm.stats.vm.v_free_count 2>/dev/null)
  inactive=$(sysctl -n vm.stats.vm.v_inactive_count 2>/dev/null)
  cache=$(sysctl -n vm.stats.vm.v_cache_count 2>/dev/null)
  swaptotal=$(sysctl -n vm.swap_total 2>/dev/null)
  # ZFS: the ARC is memory the filesystem gives back under pressure, so the part above its floor counts as available
  # (without this a ZFS host looks nearly full). Hosts without ZFS have no such sysctl and add nothing.
  arc=$(sysctl -n kstat.zfs.misc.arcstats.size 2>/dev/null)
  arcmin=$(sysctl -n kstat.zfs.misc.arcstats.c_min 2>/dev/null)
  case "$arc" in ''|*[!0-9]*) arc=0 ;; esac
  case "$arcmin" in ''|*[!0-9]*) arcmin=0 ;; esac
  # swapinfo -k prints one row per swap device (and a Total row when there are several): used kilobytes are column 3.
  swapused=$(swapinfo -k 2>/dev/null | awk 'NR > 1 && $1 != "Total" && $3 ~ /^[0-9]+$/ { u += $3 } END { printf "%d", u }')
  case "$page" in ''|*[!0-9]*) page=4096 ;; esac
  case "$free" in ''|*[!0-9]*) free=0 ;; esac
  case "$inactive" in ''|*[!0-9]*) inactive=0 ;; esac
  case "$cache" in ''|*[!0-9]*) cache=0 ;; esac
  case "$swaptotal" in ''|*[!0-9]*) swaptotal=0 ;; esac
  case "$swapused" in ''|*[!0-9]*) swapused=0 ;; esac
  case "$total" in ''|*[!0-9]*) total=0 ;; esac
  if [ "$total" -gt 0 ]; then
    awk -v total="$total" -v arc="$arc" -v arcmin="$arcmin" -v page="$page" -v free="$free" -v inactive="$inactive" -v cache="$cache" -v swaptotal="$swaptotal" -v swapused="$swapused" '
      BEGIN {
        totalMB = int(total / 1048576 + 0.5)
        reclaim = arc - arcmin
        if (reclaim < 0) reclaim = 0
        availableMB = int(((free + inactive + cache) * page + reclaim) / 1048576 + 0.5)
        if (availableMB > totalMB) availableMB = totalMB
        usedMB = totalMB - availableMB
        if (usedMB < 0) usedMB = 0
        cachedMB = int((cache * page) / 1048576 + 0.5)
        swapTotalMB = int(swaptotal / 1048576 + 0.5)
        swapUsedMB = int(swapused / 1024 + 0.5)
        if (swapUsedMB > swapTotalMB) swapUsedMB = swapTotalMB
        printf "{\"totalMB\":%d,\"availableMB\":%d,\"usedMB\":%d,\"cachedMB\":%d,\"swapTotalMB\":%d,\"swapUsedMB\":%d}\n", totalMB, availableMB, usedMB, cachedMB, swapTotalMB, swapUsedMB
      }'
  fi
  ;;
load)
  # vm.loadavg prints `{ 0.52 0.41 0.30 }`: the 1, 5 and 15 minute load average.
  m load
  sysctl -n vm.loadavg 2>/dev/null | awk '
    {
      gsub(/[{}]/, " ")
      if (NF >= 3 && $1 ~ /^[0-9.]+$/ && $2 ~ /^[0-9.]+$/ && $3 ~ /^[0-9.]+$/) {
        printf "{\"load1\":%s,\"load5\":%s,\"load15\":%s}\n", $1, $2, $3
      }
    }'
  ;;
temp)
  m temp
  t=$(sysctl -n dev.cpu.0.temperature 2>/dev/null)
  if [ -n "$t" ]; then
    c=$(printf '%s' "$t" | sed 's/[[:space:]]*C[[:space:]]*$//;s/[[:space:]]*$//')
    case "$c" in
      ''|*[!0-9.]*) printf '{"celsius":null}\n' ;;
      *) printf '{"celsius":%s,"source":"dev.cpu.0"}\n' "$c" ;;
    esac
  else
    printf '{"celsius":null}\n'
  fi
  ;;
netdev)
  m netdev
  netstat -ibn 2>/dev/null | awk '
    BEGIN { printf "{\"unit\":\"bytes\",\"interfaces\":["; sep = "" }
    $3 ~ /^<Link/ {
      name = $1; rx = $8; tx = $11
      virt = (name ~ /^lo/) ? "true" : "false"
      printf "%s{\"name\":\"%s\",\"rx\":%s,\"tx\":%s,\"virtual\":%s}", sep, name, rx, tx, virt
      sep = ","
    }
    END { printf "]}\n" }'
  ;;
diskstats)
  # `iostat -x -I -d` prints cumulative counters (kr/i and kw/i are kilobytes since boot), which is what the
  # canonical section wants. Optical drives, pass-through devices and memory disks are left out.
  m diskstats
  iostat -x -I -d 2>/dev/null | awk '
    BEGIN { printf "{\"unit\":\"bytes\",\"devices\":["; sep = "" }
    NR > 2 && $1 !~ /^(cd|pass|md)[0-9]*$/ && NF >= 5 {
      printf "%s{\"name\":\"%s\",\"read\":%.0f,\"write\":%.0f}", sep, $1, $4 * 1024, $5 * 1024
      sep = ","
    }
    END { printf "]}\n" }'
  ;;
df)
  m df
  df -P -k 2>/dev/null | awk '
    BEGIN { printf "["; sep = "" }
    NR == 1 { next }
    NF >= 6 {
      mount = $6
      for (i = 7; i <= NF; i++) mount = mount " " $i
      capacity = $5
      gsub(/%/, "", capacity)
      printf "%s{\"filesystem\":\"%s\",\"sizeMB\":%d,\"usedMB\":%d,\"availableMB\":%d,\"usagePercent\":%s,\"mountPoint\":\"%s\"}", sep, $1, $2 / 1024, $3 / 1024, $4 / 1024, capacity, mount
      sep = ","
    }
    END { printf "]\n" }'
  ;;
ip)
  m ip
  server_ip=$(printf '%s' "${SSH_CONNECTION:-}" | awk '{ print $3 }')
  if [ -n "$server_ip" ]; then sip="\"$server_ip\""; else sip="null"; fi
  ifconfig -a 2>/dev/null | awk -v sip="$sip" '
    BEGIN { printf "{\"serverIp\":%s,\"interfaces\":[", sip; sep = ""; def = 0 }
    /^[A-Za-z0-9_.-]+:/ {
      if (name != "") emit()
      name = $1; sub(/:$/, "", name)
      mtu = 0; mac = ""; state = "UNKNOWN"; n4 = 0; n6 = 0; up = 0
      for (i = 1; i <= NF; i++) if ($i == "mtu") mtu = $(i + 1) + 0
      if ($0 ~ /<UP/) { up = 1; state = "UP" }
      next
    }
    $1 == "ether" { mac = $2 }
    $1 == "inet" { n4++; v4[n4] = $2 }
    $1 == "inet6" { n6++; v6[n6] = $2 }
    function emit(  i, s4, s6, phys, dflt) {
      if (name == "") return
      phys = (name ~ /^lo/) ? "false" : "true"
      dflt = "false"
      if (def == 0 && phys == "true" && up == 1 && n4 > 0) { def = 1; dflt = "true" }
      s4 = ""
      for (i = 1; i <= n4; i++) s4 = s4 (i > 1 ? "," : "") "\"" v4[i] "\""
      s6 = ""
      for (i = 1; i <= n6; i++) s6 = s6 (i > 1 ? "," : "") "\"" v6[i] "\""
      printf "%s{\"name\":\"%s\",\"state\":\"%s\",\"mtu\":%d,\"macAddress\":\"%s\",\"ipv4\":[%s],\"ipv6\":[%s],\"physical\":%s,\"wireless\":false,\"default\":%s}", sep, name, state, mtu, mac, s4, s6, phys, dflt
      sep = ","
    }
    END { if (name != "") emit(); printf "]}\n" }'
  ;;
services)
  m services
  printf '['
  sep=''
  for f in $(service -e 2>/dev/null); do
    n=${f##*/}
    # Bosun polls as an unprivileged account, and rc scripts read root-owned pid files (/var/run/cron.pid is mode 600), so
    # `onestatus` fails with "Permission denied" for a daemon that is running. Fall back to the process table then.
    out=$(service "$n" onestatus 2>&1); rc=$?
    if [ "$rc" -eq 0 ]; then st=running
    elif printf '%s' "$out" | grep -q 'Permission denied' && pgrep -x "$n" >/dev/null 2>&1; then st=running
    else st=stopped; fi
    printf '%s{"name":"%s","status":"%s","description":"","enabled":true}' "$sep" "$n" "$st"
    sep=','
  done
  printf ']\n'
  ;;
system)
  m system
  ver=''
  if [ -r /etc/os-release ] && grep -qi '^ID="\{0,1\}freebsd"\{0,1\}$' /etc/os-release 2>/dev/null; then
    ver=$(sed -n 's/^VERSION_ID="\{0,1\}\([^"]*\)"\{0,1\}[[:space:]]*$/\1/p' /etc/os-release | head -n 1)
  fi
  [ -n "$ver" ] || ver=$(freebsd-version -u 2>/dev/null | head -n 1)
  kernel=$(uname -r 2>/dev/null)
  arch=$(uname -m 2>/dev/null)
  host=$(hostname 2>/dev/null)
  model=$(sysctl -n hw.model 2>/dev/null)
  ncpu=$(sysctl -n hw.ncpu 2>/dev/null)
  case "$ncpu" in ''|*[!0-9]*) ncpu=1 ;; esac
  printf '{"name":"FreeBSD","id":"freebsd","version":"%s","prettyName":"FreeBSD %s","kernel":"%s","architecture":"%s","hostname":"%s","cpuModel":"%s","cpuThreads":%d,"cpuCores":%d}\n' \
    "$(json_escape "$ver")" "$(json_escape "$ver")" "$(json_escape "$kernel")" "$(json_escape "$arch")" \
    "$(json_escape "$host")" "$(json_escape "$model")" "$ncpu" "$ncpu"
  ;;
esac
done
m end
