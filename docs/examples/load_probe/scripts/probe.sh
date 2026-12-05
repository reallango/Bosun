#!/bin/sh
# Load Probe (Linux): prints one JSON object. The warning level arrives as the parameter "warn"
# ($BOSUN_PARAM_warn). Parameters are data: they are never part of this script's text.
host=$(hostname)
cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)
read -r l1 l5 _ < /proc/loadavg
awk -v host="$host" -v cores="$cores" -v l1="$l1" -v l5="$l5" -v warn="$BOSUN_PARAM_warn" 'BEGIN {
  per = l1 / cores
  printf "{\"host\":\"%s\",\"cores\":%d,\"load1\":%s,\"load5\":%s,\"perCore\":%.3f,\"overloaded\":%s}\n", host, cores, l1, l5, per, (per > warn ? "true" : "false")
}'
