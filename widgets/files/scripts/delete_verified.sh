#!/bin/sh
# File Manager: delete only the files a transfer verified, then remove the empty folders it names. Parameters: base,
# files, dirs, jail. `files` is one `rel<TAB>size<TAB>modified<TAB>sha256` line per file; `dirs` is one rel per line.
# A rel is base64 of the exact bytes, or `-` for rel ''. Each file is re-checked immediately before it is deleted: a
# link, a folder, a special file, or an item whose size, modified time or SHA-256 changed is refused or skipped. A
# file without a valid content hash is skipped, never deleted on size and time alone. Then each folder is removed
# with rmdir only, deepest first, and only when it is empty and not the jail root, the home folder or a mount point.
# There is no rm -r here. A path that is already gone is skipped, never an error; one bad item never stops the
# others.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
base=${BOSUN_PARAM_base:-}
[ -n "$base" ] || die "a base path is required"
base_missing=false
if ! check_item "$base"; then
  case "$ERR" in
    *"does not exist"*) base_missing=true ;;
    *) die "$ERR" ;;
  esac
fi
if [ "$base_missing" = false ]; then
  [ "$ITEM_LINK" = true ] && die "the transfer root is a symbolic link"
  base_real=$(real_path "$CHECKED")
  [ -n "$base_real" ] || die "the transfer root cannot be resolved"
  jail_ok "$base_real" || die "the transfer root is outside the allowed folder"
fi

deleted=
skipped=
failed=
add_deleted() {
  [ -n "$deleted" ] && deleted="$deleted,"
  deleted="$deleted\"$(b64 "$1")\""
}
add_skipped() {
  [ -n "$skipped" ] && skipped="$skipped,"
  skipped="$skipped{\"rel_b64\":\"$(b64 "$1")\",\"reason\":$(json_str "$2")}"
}
add_failed() {
  [ -n "$failed" ] && failed="$failed,"
  failed="$failed{\"rel_b64\":\"$(b64 "$1")\",\"reason\":$(json_str "$2")}"
}
# The input was already a rel_b64 field: pass it through, so the adapter decodes the same name the caller sent.
add_failed_raw() {
  [ -n "$failed" ] && failed="$failed,"
  failed="$failed{\"rel_b64\":\"$1\",\"reason\":$(json_str "$2")}"
}

within_base() {
  [ "$1" = "$base_real" ] && return 0
  if [ "$base_real" = / ]; then case "$1" in /*) return 0 ;; esac; return 1; fi
  case "$1" in "$base_real"/*) return 0 ;; esac
  return 1
}

# A rel is a '/'-separated path below base. '' means base itself. Absolute paths and any '.' or '..' component are
# refused, so a hostile manifest cannot walk out of base.
valid_rel() {
  _vr=$1
  [ -z "$_vr" ] && return 0
  case "$_vr" in /*) return 1 ;; esac
  _vr_rest=$_vr
  while :; do
    _vr_part=${_vr_rest%%/*}
    case "$_vr_part" in ''|.|..) return 1 ;; esac
    case "$_vr_rest" in */*) _vr_rest=${_vr_rest#*/} ;; *) break ;; esac
  done
  return 0
}

# Decode a rel field into REL. `-` is the base folder itself; anything else is base64 of the exact bytes.
rel_of() {
  case "$1" in
    -) REL='' ;;
    *) REL=$(printf '%s' "$1" | unb64 2>/dev/null) || return 1 ;;
  esac
  valid_rel "$REL"
}

item_path() {
  if [ -z "$REL" ]; then printf '%s' "$base_real"; else printf '%s' "$base_real/$REL"; fi
}

missing_item() {
  case "$ERR" in
    *"does not exist"*) add_skipped "$REL" "already gone"; return 0 ;;
  esac
  return 1
}

process_file() {
  _pf_rel=$1
  _pf_size=$2
  _pf_modified=$3
  _pf_sha=${4:-}
  case "$_pf_size" in ''|*[!0-9]*) add_failed "$_pf_rel" "invalid manifest entry"; return ;; esac
  case "$_pf_modified" in ''|*[!0-9]*) add_failed "$_pf_rel" "invalid manifest entry"; return ;; esac
  if ! rel_of "$_pf_rel"; then add_failed_raw "$_pf_rel" "invalid relative path"; return; fi
  if [ "$base_missing" = true ]; then add_skipped "$REL" "already gone"; return; fi
  _pf_path=$(item_path)
  if ! check_item "$_pf_path"; then
    missing_item || add_failed "$REL" "$ERR"
    return
  fi
  _pf_item=$CHECKED
  if [ "$ITEM_LINK" = true ]; then add_failed "$REL" "it is now a symbolic link"; return; fi
  if [ -d "$_pf_item" ]; then add_failed "$REL" "it is now a folder"; return; fi
  if [ ! -f "$_pf_item" ]; then add_failed "$REL" "it is now a special file"; return; fi
  if ! within_base "$_pf_item"; then add_failed "$REL" "it is outside the transfer root"; return; fi
  _pf_sha=$(printf '%s' "$_pf_sha" | tr 'A-F' 'a-f')
  case "$_pf_sha" in ''|*[!0-9a-f]*) add_skipped "$REL" "no content hash"; return ;; esac
  [ "${#_pf_sha}" -eq 64 ] || { add_skipped "$REL" "no content hash"; return; }
  _pf_cur_size=$(file_size "$_pf_item")
  case "$_pf_cur_size" in ''|*[!0-9]*) add_failed "$REL" "cannot read the item"; return ;; esac
  _pf_cur_modified=$(file_mtime "$_pf_item")
  case "$_pf_cur_modified" in ''|*[!0-9]*) add_failed "$REL" "cannot read the item"; return ;; esac
  if [ "$_pf_cur_size" != "$_pf_size" ] || [ "$_pf_cur_modified" != "$_pf_modified" ]; then
    add_skipped "$REL" "changed since the copy"
    return
  fi
  # Re-read the content right before the unlink. The hash streams through sha256sum/shasum/openssl, so a large file
  # is never loaded into memory. A file that changes between this read and the unlink is still a narrow race; the
  # hash is the last read before the delete, and a missing or different hash is always kept.
  _pf_hash=$(hash_file "$_pf_item")
  _pf_hash=$(printf '%s' "$_pf_hash" | tr 'A-F' 'a-f')
  case "$_pf_hash" in ''|*[!0-9a-f]*) add_skipped "$REL" "changed since the copy"; return ;; esac
  [ "${#_pf_hash}" -eq 64 ] || { add_skipped "$REL" "changed since the copy"; return; }
  if [ "$_pf_hash" != "$_pf_sha" ]; then add_skipped "$REL" "changed since the copy"; return; fi
  if priv rm -f -- "$_pf_item"; then add_deleted "$REL"; else add_failed "$REL" "cannot delete the item"; fi
}

process_dir() {
  _pd_rel=$1
  if ! rel_of "$_pd_rel"; then add_failed_raw "$_pd_rel" "invalid relative path"; return; fi
  if [ "$base_missing" = true ]; then add_skipped "$REL" "already gone"; return; fi
  _pd_path=$(item_path)
  if ! check_item "$_pd_path"; then
    missing_item || add_failed "$REL" "$ERR"
    return
  fi
  _pd_item=$CHECKED
  if [ "$ITEM_LINK" = true ]; then add_failed "$REL" "it is now a symbolic link"; return; fi
  if [ ! -d "$_pd_item" ]; then add_failed "$REL" "it is no longer a folder"; return; fi
  if ! within_base "$_pd_item"; then add_failed "$REL" "it is outside the transfer root"; return; fi
  if ! refuse_destructive "$_pd_item"; then add_skipped "$REL" "$ERR"; return; fi
  _pd_err=$(priv rmdir -- "$_pd_item" 2>&1)
  _pd_rc=$?
  if [ "$_pd_rc" -eq 0 ]; then add_deleted "$REL"; return; fi
  case "$_pd_err" in
    *"not empty"*|*"Directory not empty"*) add_skipped "$REL" "not empty" ;;
    *"No such file or directory"*|*"not found"*) add_skipped "$REL" "already gone" ;;
    *) add_failed "$REL" "cannot remove the folder${_pd_err:+: $_pd_err}" ;;
  esac
}

tab=$(printf '\t')
files=${BOSUN_PARAM_files:-}
if [ -n "$files" ]; then
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    rel_b64=${line%%"$tab"*}
    rest=${line#*"$tab"}
    if [ "$rest" = "$line" ]; then add_failed "$line" "invalid manifest entry"; continue; fi
    want_size=${rest%%"$tab"*}
    after_size=${rest#*"$tab"}
    if [ "$after_size" = "$rest" ]; then add_failed "$line" "invalid manifest entry"; continue; fi
    want_modified=${after_size%%"$tab"*}
    after_modified=${after_size#*"$tab"}
    if [ "$after_modified" = "$after_size" ]; then want_sha=; else want_sha=$after_modified; fi
    process_file "$rel_b64" "$want_size" "$want_modified" "$want_sha"
  done <<EOF
$files
EOF
fi

dirs=${BOSUN_PARAM_dirs:-}
if [ -n "$dirs" ]; then
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    process_dir "$line"
  done <<EOF
$dirs
EOF
fi

printf '{"ok":true,"deleted":[%s],"skipped":[%s],"failed":[%s]}\n' "$deleted" "$skipped" "$failed"
