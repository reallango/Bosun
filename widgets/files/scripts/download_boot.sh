#!/bin/sh
# File Manager: stream one file from the Unraid flash drive to the browser, read-only through the service account. The
# first line is a JSON header (name, size, type); the rest is the exact bytes. Parameters: path, jail. Sensitive files
# are refused before any content is read.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
boot_setup
trap 'rm -f "$BOOT_BLOCKED_INODES"' 0 1 2 15
path=${BOSUN_PARAM_path:-}
boot_check_path "$path" || die "$ERR"
f=$BOOT_PATH
boot_is_file "$f" || die "not a file"
name=$(printf '%s' "${f##*/}" | utf8_sanitize)
size=$(boot_stat '%s' "$f")
printf '{"name":%s,"size":%s,"type":%s}\n' "$(json_str "$name")" "${size:-0}" "$(json_str "$(mime_type "$f" root)")"
priv cat -- "$f"
trap - 0 1 2 15
