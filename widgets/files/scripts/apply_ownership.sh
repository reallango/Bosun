#!/bin/sh
# File Manager: apply the ownership and permission policy to the items a write just made. Core runs this as the
# service account after a successful write, with values read from the widget's stored settings (never from the
# request) and the destination paths the action itself reported. Parameters: ownershipMode, ownerUser, ownerGroup,
# fileMode, dirMode, wrote_as, write_user, touched (base64 paths, one per line), jail.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail

mode=${BOSUN_PARAM_ownershipMode:-auto}
owner_user=${BOSUN_PARAM_ownerUser:-}
owner_group=${BOSUN_PARAM_ownerGroup:-}
file_mode=${BOSUN_PARAM_fileMode:-}
dir_mode=${BOSUN_PARAM_dirMode:-}
wrote_as=${BOSUN_PARAM_wrote_as:-shell}
write_user=${BOSUN_PARAM_write_user:-}
touched=${BOSUN_PARAM_touched:-}

name_ok() {
  [ -n "$1" ] || return 0
  [ "${#1}" -le 32 ] || return 1
  case "$1" in *[!A-Za-z0-9_.-]*) return 1 ;; esac
  return 0
}

# A group that the host can resolve. getent sees NSS groups; /etc/group is the fallback on BusyBox.
group_exists() {
  if command -v getent >/dev/null 2>&1 && getent group "$1" >/dev/null 2>&1; then return 0; fi
  if [ -r /etc/group ] && grep -q "^$1:" /etc/group 2>/dev/null; then return 0; fi
  return 1
}

# 3 or 4 octal digits, no setuid bit. A file may not carry setgid or sticky either; a folder may.
mode_ok() {
  _m=$1; _kind=$2
  [ -n "$_m" ] || return 0
  case "$_m" in *[!0-7]*) return 1 ;; esac
  case "${#_m}" in 3) return 0 ;; 4) ;; *) return 1 ;; esac
  _first=${_m%???}
  case "$_first" in 4|5|6|7) return 1 ;; esac
  if [ "$_kind" = file ]; then [ "$_first" = 0 ] || return 1; fi
  return 0
}

case "$wrote_as" in shell|service) ;; *) die "wrote_as must be shell or service" ;; esac

skip_result() {
  printf '{"ok":true,"skipped":true,"message":%s}\n' "$(json_str "$1")"
  exit 0
}

case "$mode" in
  off) skip_result "Ownership is off: nothing was changed" ;;
  auto)
    if unraid_host; then
      owner_user=nobody; owner_group=users; file_mode=0666; dir_mode=0777
    else
      skip_result "Automatic ownership is the Unraid preset; this is not an Unraid host, so nothing was changed"
    fi ;;
  custom) ;;
  *) die "ownershipMode must be auto, off or custom" ;;
esac
if [ "$mode" = custom ] && [ -z "$owner_user" ] && [ -z "$owner_group" ] && [ -z "$file_mode" ] && [ -z "$dir_mode" ]; then
  skip_result "Ownership is custom but no owner, group or mode is set: nothing was changed"
fi
name_ok "$owner_user" || die "ownerUser must be 1-32 letters, digits, dot, dash or underscore"
name_ok "$owner_group" || die "ownerGroup must be 1-32 letters, digits, dot, dash or underscore"
mode_ok "$file_mode" file || die "fileMode must be 3 or 4 octal digits without the setuid bit"
mode_ok "$dir_mode" dir || die "dirMode must be 3 or 4 octal digits without the setuid bit (setgid and sticky are allowed on folders)"

# Only root can chown to another account. The File Manager's write account has no sudo by design, so every root
# operation goes through the service account's passwordless sudo. When that is missing, the write still succeeds:
# chmod/chgrp are attempted without sudo (they work when this account owns the item) and the chown is skipped.
sudo_ok=false
if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then sudo_ok=true; fi
as_root() { if [ "$sudo_ok" = true ]; then sudo -n "$@"; else "$@"; fi; }

# The write may have landed in a folder another account owns (mode 750), which this account cannot enter. The write
# itself ran as root, so inspect through the same sudo as chown/chmod; without sudo keep the current unprivileged
# behaviour. Every path check in the common helpers goes through these names.
if [ "$sudo_ok" = true ]; then
  file_dev() { if [ "$STAT_FMT" = c ]; then sudo -n stat -c '%d' -- "$1" 2>/dev/null; else sudo -n stat -f '%d' -- "$1" 2>/dev/null; fi; }
  file_owner() { if [ "$STAT_FMT" = c ]; then sudo -n stat -c '%U' -- "$1" 2>/dev/null; else sudo -n stat -f '%Su' -- "$1" 2>/dev/null; fi; }
  file_nlink() { if [ "$STAT_FMT" = c ]; then sudo -n stat -c '%h' -- "$1" 2>/dev/null; else sudo -n stat -f '%l' -- "$1" 2>/dev/null; fi; }
  path_exists() { sudo -n sh -c '[ -e "$1" ]' sh "$1"; }
  path_is_link() { sudo -n sh -c '[ -L "$1" ]' sh "$1"; }
  path_is_dir() { sudo -n sh -c '[ -d "$1" ]' sh "$1"; }
fi

# An item inside a folder this account cannot enter is invisible, not absent. Count it as unseen so the result says
# why the policy was skipped; with sudo the checks above already look through the folder.
inspect_blocked() {
  [ "$sudo_ok" = true ] && return 1
  _ibp=$(dirname -- "$1")
  [ ! -x "$_ibp" ]
}

chown_spec=
if [ -n "$owner_user" ] && [ -n "$owner_group" ]; then chown_spec="$owner_user:$owner_group"
elif [ -n "$owner_user" ]; then chown_spec="$owner_user"
elif [ -n "$owner_group" ]; then chown_spec=":$owner_group"
fi
chown_reason=
# Resolve a custom owner and group before touching any item, so a typo fails once with a plain message instead of once
# per file.
if [ "$mode" = custom ] && [ -n "$owner_user" ] && command -v id >/dev/null 2>&1 && ! id -u "$owner_user" >/dev/null 2>&1; then
  chown_reason="the user \"$owner_user\" does not exist on this host"
elif [ "$mode" = custom ] && [ -n "$owner_group" ] && ! group_exists "$owner_group"; then
  chown_reason="the group \"$owner_group\" does not exist on this host"
elif [ -n "$chown_spec" ] && [ "$sudo_ok" != true ]; then
  chown_reason="passwordless sudo is not available to the service account"
fi

files=0
dirs=0
changed=0
skipped=0
unseen=0
chown_skipped=0
failed=0
chowned=0
chown_failed=0
chmod_failed=0
fail_reason=

apply_one() {
  _p=$1
  _dev=$2
  if path_is_link "$_p"; then skipped=$((skipped + 1)); return 0; fi
  if [ -z "$_dev" ] || ! path_exists "$_p"; then
    skipped=$((skipped + 1))
    inspect_blocked "$_p" && unseen=$((unseen + 1))
    return 0
  fi
  [ "$(file_dev "$_p")" = "$_dev" ] || { skipped=$((skipped + 1)); return 0; }
  # A shell-mode write only owns what that shell account just made. A root-owned (or another account's) item is never
  # re-owned or re-moded through this path.
  if [ "$wrote_as" = shell ]; then
    if [ -z "$write_user" ] || [ "$(file_owner "$_p")" != "$write_user" ]; then
      skipped=$((skipped + 1)); return 0
    fi
  fi
  if path_is_dir "$_p"; then
    # Recurse first: a tightened folder mode must not stop the walk. With sudo the listing runs as root as well,
    # because the service account cannot enter a folder another account owns.
    if [ "$sudo_ok" = true ]; then
      _kids=$(sudo -n find "$_p" -mindepth 1 -maxdepth 1 -exec sh -c '
        for p do
          if command -v base64 >/dev/null 2>&1; then
            printf "%s" "$p" | base64 | tr -d "\n"
          else
            printf "%s" "$p" | openssl base64 -A
          fi
          printf "\n"
        done
      ' sh {} + 2>/dev/null)
    else
      _kids=
      for _child in "$_p"/* "$_p"/.[!.]* "$_p"/..?*; do
        if path_exists "$_child" || path_is_link "$_child"; then
          _kids="$_kids$(b64 "$_child")
"
        fi
      done
      # Without sudo a folder this account cannot list hides its children; say so instead of reporting success.
      if [ ! -r "$_p" ] || [ ! -x "$_p" ]; then unseen=$((unseen + 1)); fi
    fi
    while IFS= read -r _enc; do
      [ -n "$_enc" ] || continue
      printf '%s' "$_enc" | unb64 > "$tmpdir/child" 2>/dev/null || { skipped=$((skipped + 1)); continue; }
      _bytes=$(wc -c < "$tmpdir/child" | tr -d ' ')
      _child=$(cat "$tmpdir/child")
      # Command substitution drops trailing newlines; skip a name that ends in one rather than touch a shorter path.
      if [ "$(printf '%s' "$_child" | wc -c | tr -d ' ')" != "$_bytes" ]; then skipped=$((skipped + 1)); continue; fi
      apply_one "$_child" "$_dev"
    done <<EOF
$_kids
EOF
    _p=$1
    _kind=dir
    dirs=$((dirs + 1))
  else
    _kind=file
    files=$((files + 1))
  fi
  _did=0
  if [ -n "$chown_spec" ] && [ -z "$chown_reason" ]; then
    _nl=$(file_nlink "$_p")
    case "$_nl" in ''|*[!0-9]*) _nl=1 ;; esac
    if [ "$_kind" = file ] && [ "$_nl" -gt 1 ]; then
      # A hard link has one inode: changing its owner would change the other names too.
      chown_skipped=$((chown_skipped + 1))
    else
      if _err=$(as_root chown -h -- "$chown_spec" "$_p" 2>&1); then
        _did=1; chowned=$((chowned + 1))
      else
        failed=$((failed + 1)); chown_failed=$((chown_failed + 1))
        case "$_err" in
          *"invalid user"*|*"unknown user"*) fail_reason="the user \"$owner_user\" does not exist on this host" ;;
          *"invalid group"*|*"unknown group"*) fail_reason="the group \"$owner_group\" does not exist on this host" ;;
          *) [ -n "$fail_reason" ] || fail_reason="chown failed" ;;
        esac
      fi
    fi
  fi
  _mode=$file_mode
  [ "$_kind" = dir ] && _mode=$dir_mode
  if [ -n "$_mode" ]; then
    if as_root chmod -- "$_mode" "$_p" 2>/dev/null; then
      _did=1
    else
      failed=$((failed + 1)); chmod_failed=$((chmod_failed + 1))
      [ -n "$fail_reason" ] || fail_reason="chmod failed"
    fi
  fi
  [ "$_did" = 1 ] && changed=$((changed + 1))
  return 0
}

tmpdir=$(mktemp -d) || die "cannot write a temporary file"
trap 'rm -rf "$tmpdir"' 0 1 2 15
seen=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  seen=$((seen + 1))
  [ "$seen" -le 4096 ] || break
  if ! printf '%s' "$line" | unb64 > "$tmpdir/path" 2>/dev/null; then
    skipped=$((skipped + 1)); continue
  fi
  # A NUL cannot be part of a file name; refuse it before it can truncate the shell variable.
  if od -An -v -tx1 "$tmpdir/path" 2>/dev/null | grep -qw 00; then
    skipped=$((skipped + 1)); continue
  fi
  bytes=$(wc -c < "$tmpdir/path" | tr -d ' ')
  raw=$(cat "$tmpdir/path")
  # Command substitution drops trailing newlines; a name that ends in one cannot be handled safely here.
  if [ "$(printf '%s' "$raw" | wc -c | tr -d ' ')" != "$bytes" ]; then
    skipped=$((skipped + 1)); continue
  fi
  case "$raw" in /*) ;; *) skipped=$((skipped + 1)); continue ;; esac
  check_item "$raw" || { skipped=$((skipped + 1)); inspect_blocked "$raw" && unseen=$((unseen + 1)); continue; }
  p=$CHECKED
  if [ "$p" = / ] || [ "$p" = "$jail" ] || ! jail_ok "$p"; then skipped=$((skipped + 1)); continue; fi
  refuse_boot_view "$p" || { skipped=$((skipped + 1)); continue; }
  refuse_destructive "$p" || { skipped=$((skipped + 1)); continue; }
  apply_one "$p" "$(file_dev "$p")"
done <<EOF
$touched
EOF

msg=
[ "$changed" -gt 0 ] && msg="$changed item(s) changed"
if [ -n "$chown_spec" ] && [ "$changed" -gt 0 ] && [ -z "$chown_reason" ] && [ "$chown_failed" -eq 0 ]; then
  msg="Ownership set to $chown_spec"
fi
if [ -n "$file_mode" ] || [ -n "$dir_mode" ]; then
  _modes="files ${file_mode:-(kept)}, folders ${dir_mode:-(kept)}"
  if [ "$changed" -gt 0 ] && [ -z "$msg" ]; then msg="Permissions set to $_modes"
  elif [ "$changed" -gt 0 ]; then msg="$msg; permissions $_modes"
  fi
fi
[ -n "$msg" ] || msg="Ownership not changed"

warning=
if [ -n "$chown_reason" ] && [ -n "$chown_spec" ]; then
  warning="Ownership was not applied: $chown_reason"
  [ "$changed" -gt 0 ] && warning="$warning (the permissions this account could change were applied)"
  [ "$chmod_failed" -gt 0 ] && warning="$warning; permissions were not applied: chmod failed"
elif [ "$chown_failed" -gt 0 ] && [ "$chowned" -eq 0 ]; then
  warning="Ownership was not applied: ${fail_reason:-chown failed}"
  [ "$chmod_failed" -gt 0 ] && warning="$warning; permissions were not applied: chmod failed"
elif [ "$chown_failed" -gt 0 ]; then
  warning="Ownership was applied to $chowned item(s), but $failed change(s) failed: ${fail_reason:-unknown reason}"
  [ "$chmod_failed" -gt 0 ] && warning="$warning; permissions were not applied: chmod failed"
elif [ "$chmod_failed" -gt 0 ]; then
  warning="Permissions were not applied: chmod failed"
fi
if [ "$changed" -eq 0 ] && [ "$unseen" -gt 0 ]; then
  msg="Ownership not changed: $unseen item(s) could not be inspected"
  [ "$sudo_ok" != true ] && msg="$msg (the service account cannot enter the folder and passwordless sudo is not available)"
elif [ -z "$warning" ] && [ "$changed" -eq 0 ] && [ "$skipped" -gt 0 ] && [ "$wrote_as" = shell ]; then
  msg="Ownership not changed: no item was owned by the account that wrote it"
fi

printf '{"ok":true,"applied":%s,"owner":%s,"group":%s,"file_mode":%s,"dir_mode":%s,"files":%s,"dirs":%s,"changed":%s,"skipped":%s,"chown_skipped":%s,"failed":%s,"message":%s%s}\n' \
  "$([ "$changed" -gt 0 ] && printf true || printf false)" \
  "$(json_str "$owner_user")" "$(json_str "$owner_group")" "$(json_str "$file_mode")" "$(json_str "$dir_mode")" \
  "$files" "$dirs" "$changed" "$skipped" "$chown_skipped" "$failed" "$(json_str "$msg")" \
  "$([ -n "$warning" ] && printf ',"warning":%s' "$(json_str "$warning")")"
