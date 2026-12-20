#!/bin/sh
# File Manager: the details of one item on the Unraid flash drive, read-only through the service account. Parameters:
# path, jail. Sensitive files are refused before any detail is read.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
boot_setup
trap 'rm -f "$BOOT_BLOCKED_INODES"' 0 1 2 15
path=${BOSUN_PARAM_path:-}
boot_check_path "$path" || die "$ERR"
f=$BOOT_PATH
kind=other
case "$(boot_stat '%F' "$f")" in
  directory) kind=dir ;;
  "regular file"|"regular empty file") kind=file ;;
  "symbolic link") kind=link ;;
esac
size=0
[ "$kind" = file ] && size=$(boot_stat '%s' "$f")
mtime=$(boot_stat '%Y' "$f"); mtime=${mtime:-0}
printf '{"path":%s,"name":%s,"kind":%s,"size":%s,"modified":%s,"mode":%s,"owner":%s,"group":%s,"boot":true,"read_only":true}\n' \
  "$(json_str "$f")" "$(json_str "${f##*/}")" "$(json_str "$kind")" "${size:-0}" \
  "$mtime" "$(json_str "$(boot_stat '%a' "$f")")" \
  "$(json_str "$(boot_stat '%U' "$f")")" "$(json_str "$(boot_stat '%G' "$f")")"
trap - 0 1 2 15
