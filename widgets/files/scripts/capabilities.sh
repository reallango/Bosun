#!/bin/sh
# File Manager: which optional archive tools this host has. Cheap `command -v` checks only; the dataset caches the answer.
have() {
  command -v "$1" >/dev/null 2>&1 && printf true || printf false
}
printf '{"ok":true,"zip":%s,"tar":%s,"gzip":%s,"unzip":%s}\n' "$(have zip)" "$(have tar)" "$(have gzip)" "$(have unzip)"
