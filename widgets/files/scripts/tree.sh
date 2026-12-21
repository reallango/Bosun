#!/bin/sh
# File Manager: a whole tree as a JSON manifest for a cross-server transfer. Parameters: path, jail.
# A folder's manifest lists everything below it (the root itself is not an entry); a single file, a link or a special
# item is one entry at rel ''. Names travel as rel_b64 so a newline or a byte that is not valid UTF-8 survives.
# Links are reported, never followed. A folder the account cannot read is an entry with unreadable:true, so the engine
# refuses the whole transfer instead of copying an incomplete tree. The listing stops at 200000 entries or the output
# budget (8 MiB for the tree dataset); either one sets truncated:true, which the engine also refuses.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-/}
check_item "$path" || die "$ERR"
root=$CHECKED
root_kind=other
if [ "$ITEM_LINK" = true ]; then
  root_kind=link
elif [ -d "$root" ]; then
  root_kind=dir
elif [ -f "$root" ]; then
  root_kind=file
fi
root_mtime=$(file_mtime "$root")
case "$root_mtime" in ''|*[!0-9]*) root_mtime=0 ;; esac
root_size=$(file_size "$root")
case "$root_size" in ''|*[!0-9]*) root_size=0 ;; esac

manifest_root() {
  printf '{"root":%s,"root_b64":"%s"' "$(json_str "$(printf '%s' "$root" | utf8_sanitize)")" "$(b64 "$root")"
}

# A file, a link or a special item is the whole manifest: exactly one entry, rel ''.
if [ "$root_kind" != dir ]; then
  manifest_kind=dir
  entry_size=0
  if [ "$root_kind" = file ]; then manifest_kind=file; entry_size=$root_size; fi
  manifest_root
  printf ',"kind":"%s","entries":[' "$manifest_kind"
  printf '{"rel_b64":"","kind":"%s","size":%s,"modified":%s}' "$root_kind" "$entry_size" "$root_mtime"
  if [ "$root_kind" = file ]; then files=1; bytes=$entry_size; else files=0; bytes=0; fi
  printf '],"files":%s,"bytes":%s}\n' "$files" "$bytes"
  exit 0
fi

tree_can_list() {
  if is_elevated; then priv_sh '[ -r "$1" ] && [ -x "$1" ]' "$1"; else [ -r "$1" ] && [ -x "$1" ]; fi
}

# The root itself cannot be read: say so as one entry, which the engine treats as a failed pre-flight.
if ! tree_can_list "$root"; then
  manifest_root
  printf ',"kind":"dir","entries":[{"rel_b64":"","kind":"dir","size":0,"modified":%s,"unreadable":true}],"files":0,"bytes":0}\n' "$root_mtime"
  exit 0
fi

TREE_SEP=$(printf '\036')
TREE_REC=$(printf '\037')
TREE_SOH=$(printf '\001')
if [ "$STAT_FMT" = c ]; then
  TREE_FMT="${TREE_SOH}%n${TREE_SEP}%s${TREE_SEP}%Y${TREE_SEP}%F${TREE_REC}"
else
  TREE_FMT="${TREE_SOH}%N${TREE_SEP}%z${TREE_SEP}%m${TREE_SEP}%HT${TREE_REC}"
fi
export TREE_FMT STAT_FMT

stats=$(mktemp) || die "cannot write a temporary file"
unreadable=$(mktemp) || die "cannot write a temporary file"
items=$(mktemp) || die "cannot write a temporary file"
meta=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$stats" "$unreadable" "$items" "$meta"' 0
trap 'exit 143' 1 2 15

# One stat pass over the tree. find does not follow links; stat reports a link as a link.
if [ "$STAT_FMT" = c ]; then
  if is_elevated; then
    priv find "$root" -mindepth 1 -exec stat -c "$TREE_FMT" -- {} + > "$stats" 2>/dev/null
  else
    find "$root" -mindepth 1 -exec stat -c "$TREE_FMT" -- {} + > "$stats" 2>/dev/null
  fi
else
  if is_elevated; then
    priv find "$root" -mindepth 1 -exec stat -f "$TREE_FMT" {} + > "$stats" 2>/dev/null
  else
    find "$root" -mindepth 1 -exec stat -f "$TREE_FMT" {} + > "$stats" 2>/dev/null
  fi
fi

# A folder the account cannot enter is invisible to find; record it so the manifest never looks complete when it is not.
if is_elevated; then
  priv find "$root" -mindepth 1 -type d -exec sh -c '
    for d; do
      if [ ! -r "$d" ] || [ ! -x "$d" ]; then
        if [ "$STAT_FMT" = c ]; then stat -c "$TREE_FMT" -- "$d"; else stat -f "$TREE_FMT" "$d"; fi
      fi
    done
  ' sh {} + > "$unreadable" 2>/dev/null
else
  find "$root" -mindepth 1 -type d -exec sh -c '
    for d; do
      if [ ! -r "$d" ] || [ ! -x "$d" ]; then
        if [ "$STAT_FMT" = c ]; then stat -c "$TREE_FMT" -- "$d"; else stat -f "$TREE_FMT" "$d"; fi
      fi
    done
  ' sh {} + > "$unreadable" 2>/dev/null
fi

budget=$(output_budget)
TREE_AWK=$(cat <<'BOSUN_TREE_AWK'
BEGIN {
  RS = rec
  for (i = 1; i < 256; i++) ord[sprintf("%c", i)] = i
  b64chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  if (unreadable_file != "") {
    while ((getline line < unreadable_file) > 0) {
      if (substr(line, 1, 1) == "\n") line = substr(line, 2)
      if (substr(line, 1, 1) != soh) continue
      line = substr(line, 2)
      split(line, uf, sep)
      if (uf[1] != "") unread[uf[1]] = 1
    }
    close(unreadable_file)
  }
}
function b64(s,   n,i,a,b,c,out) {
  n = length(s); out = ""
  for (i = 1; i <= n; i += 3) {
    a = ord[substr(s, i, 1)]
    b = (i + 1 <= n) ? ord[substr(s, i + 1, 1)] : 0
    c = (i + 2 <= n) ? ord[substr(s, i + 2, 1)] : 0
    out = out substr(b64chars, int(a / 4) + 1, 1) substr(b64chars, (a % 4) * 16 + int(b / 16) + 1, 1)
    out = out ((i + 1 <= n) ? substr(b64chars, (b % 16) * 4 + int(c / 64) + 1, 1) : "=")
    out = out ((i + 2 <= n) ? substr(b64chars, c % 64 + 1, 1) : "=")
  }
  return out
}
{
  rec = $0
  if (substr(rec, 1, 1) == "\n") rec = substr(rec, 2)
  if (rec == "") next
  if (substr(rec, 1, 1) != soh) { bad = 1; exit 3 }
  rec = substr(rec, 2)
  nf = split(rec, f, sep)
  if (nf != 4) { bad = 1; exit 3 }
  full = f[1]
  if (full == root) rel = ""
  else if (index(full, root "/") == 1) rel = substr(full, length(root) + 2)
  else { bad = 1; exit 3 }
  ft = tolower(f[4]); kind = "other"
  if (ft == "regular file" || ft == "regular empty file") kind = "file"
  else if (ft == "directory") kind = "dir"
  else if (ft == "symbolic link" || ft == "link") kind = "link"
  size = (kind == "file") ? (f[2] + 0) : 0
  mtime = f[3] + 0
  if (limit > 0 && emitted >= limit) { truncated = 1; exit 42 }
  flag = (kind == "dir" && (full in unread)) ? ",\"unreadable\":true" : ""
  row = sprintf("{\"rel_b64\":\"%s\",\"kind\":\"%s\",\"size\":%s,\"modified\":%s%s}", b64(rel), kind, size, mtime, flag)
  if (max_bytes > 0 && bytes + length(row) + (emitted ? 1 : 0) > max_bytes) { truncated = 1; exit 42 }
  if (emitted++) printf ","
  printf "%s", row
  bytes += length(row) + (emitted > 1 ? 1 : 0)
  if (kind == "file") { files += 1; total += size }
}
END {
  printf "%d %d %d\n", files + 0, total + 0, truncated + 0 > meta
  if (bad) exit 3
}
BOSUN_TREE_AWK
)
LC_ALL=C awk -v rec="$TREE_REC" -v sep="$TREE_SEP" -v soh="$TREE_SOH" -v root="$root" \
  -v unreadable_file="$unreadable" -v max_bytes="$budget" -v limit=200000 -v meta="$meta" \
  "$TREE_AWK" < "$stats" > "$items"
rc=$?
if [ "$rc" = 3 ]; then die "a file name contains a character the manifest cannot represent"; fi
if [ "$rc" != 0 ] && [ "$rc" != 42 ]; then die "cannot build the tree manifest"; fi
files=0; bytes=0; truncated=false
read -r files bytes truncated < "$meta" 2>/dev/null || true
case "$files" in ''|*[!0-9]*) files=0 ;; esac
case "$bytes" in ''|*[!0-9]*) bytes=0 ;; esac
[ "$rc" = 42 ] && truncated=1

manifest_root
printf ',"kind":"dir","entries":['
cat "$items"
printf '],"files":%s,"bytes":%s' "$files" "$bytes"
[ "$truncated" = 1 ] && printf ',"truncated":true'
printf '}\n'
rm -f "$stats" "$unreadable" "$items" "$meta"
trap - 0 1 2 15
