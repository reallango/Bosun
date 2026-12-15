#!/bin/sh
# File Manager: which optional archive tools this host has, plus the Unraid host and array state when this is Unraid.
# Cheap `command -v` checks only; the dataset caches the answer. A non-Unraid host prints exactly what it printed
# before, with no extra keys.
have() {
  command -v "$1" >/dev/null 2>&1 && printf true || printf false
}
if unraid_host; then
  printf '{"ok":true,"zip":%s,"tar":%s,"gzip":%s,"unzip":%s,"unraid":true,"unraid_array":%s}\n' \
    "$(have zip)" "$(have tar)" "$(have gzip)" "$(have unzip)" "$(json_str "$(unraid_array_state)")"
else
  printf '{"ok":true,"zip":%s,"tar":%s,"gzip":%s,"unzip":%s}\n' "$(have zip)" "$(have tar)" "$(have gzip)" "$(have unzip)"
fi
