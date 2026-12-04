#!/bin/sh
# Virtual Machines (Linux): keep a host-network change that is waiting for its rollback timer. The risky host actions
# start a detached rollback and then return; this action runs as their follow-up over a NEW SSH connection (the page's
# "Keep the change" button also calls it). Running at all proves the new connection works; it still checks the default
# route and the SSH address before writing the marker. With nothing pending it reports an error, so a caller that
# retries a dropped action does not mistake an old, absent pending change for a confirmation.
# The fragments (common.sh, net_common.sh) are included above this comment by the package.
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
S=''
[ "$(id -u 2>/dev/null)" != 0 ] && have sudo && sudo -n true 2>/dev/null && S='sudo -n'
state_dir=${NC_STATE_DIR}
# The state directory is root-owned (it is created with sudo), so a non-root SSH user must read the pending file
# through sudo as well; a plain test/cat would always report "nothing pending" while the timer keeps running.
state_exists() { $S test -e "$1" 2>/dev/null || [ -e "$1" ]; }
state_glob_exists() { $S sh -c "ls '$state_dir'/$1 >/dev/null 2>&1" 2>/dev/null || ls "$state_dir"/$1 >/dev/null 2>&1; }
# Confirmed/rolled-back markers and old restore scripts are useful only while a timer may still race with them. Keep a
# day, then remove them; the current token's script is removed as soon as it is confirmed.
nc_prune_state "$state_dir"
token=${BOSUN_PARAM_token:-}
case "$token" in *[!A-Za-z0-9._-]*) printf 'ERROR: the token is not valid.\n'; exit 1 ;; esac
if ! state_exists "$state_dir/pending"; then
  # The rollback removes pending when it fires. Its marker tells the late follow-up what happened instead of claiming
  # the change was kept. A marker is consumed once reported so it cannot confuse a later action.
  if [ -n "$token" ] && state_exists "$state_dir/rolledback-$token"; then
    $S rm -f "$state_dir/rolledback-$token" 2>/dev/null || rm -f "$state_dir/rolledback-$token" 2>/dev/null || true
    printf 'ERROR: the network change was already rolled back; nothing was kept.\n'
    exit 1
  fi
  if [ -z "$token" ] && state_glob_exists 'rolledback-*'; then
    $S rm -f "$state_dir"/rolledback-* 2>/dev/null || rm -f "$state_dir"/rolledback-* 2>/dev/null || true
    printf 'ERROR: a network change was already rolled back; nothing was kept.\n'
    exit 1
  fi
  printf 'ERROR: No network change is waiting for confirmation; nothing changed.\n'
  exit 1
fi
probe_ok() {
  have ip || return 0
  [ -n "$(run_t ip -j route 2>/dev/null | nc_default_route_iface 2>/dev/null)" ] || return 1
  _server=$(printf '%s' "${SSH_CONNECTION:-}" | awk '{ print $3 }')
  if [ -n "$_server" ]; then
    _rows=$(run_t ip -j addr 2>/dev/null | nc_ip_addr_rows 2>/dev/null)
    [ -n "$(nc_ssh_iface "$_server" "$_rows")" ] || return 1
  fi
  return 0
}
if ! probe_ok; then
  printf 'ERROR: the host has no default route or no SSH address; not confirming, so the timer will roll the change back.\n'
  exit 1
fi
line=$($S cat "$state_dir/pending" 2>/dev/null || cat "$state_dir/pending" 2>/dev/null)
pending_token=${line%%|*}
if [ -n "$token" ]; then
  [ "$token" = "$pending_token" ] || { printf 'ERROR: the pending change is %s, not %s; not confirming.\n' "$pending_token" "$token"; exit 1; }
else
  token=$pending_token
fi
case "$token" in ''|*[!A-Za-z0-9._-]*) rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true; printf 'DONE No usable pending change was found; nothing changed.\n'; exit 0 ;; esac
if state_exists "$state_dir/rolledback-$token"; then
  rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true
  $S rm -f "$state_dir/rolledback-$token" 2>/dev/null || rm -f "$state_dir/rolledback-$token" 2>/dev/null || true
  printf 'ERROR: the network change was already rolled back; nothing was kept.\n'
  exit 1
fi
rest=${line#*|}; desc=${rest%%|*}
( umask 077; : > "$state_dir/confirmed-$token" ) 2>/dev/null || $S sh -c ": > '$state_dir/confirmed-$token'" 2>/dev/null || true
# The timer may have fired between the check above and the marker write. Prefer the rollback result in that race.
if state_exists "$state_dir/rolledback-$token"; then
  rm -f "$state_dir/confirmed-$token" 2>/dev/null || $S rm -f "$state_dir/confirmed-$token" 2>/dev/null || true
  rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true
  $S rm -f "$state_dir/rolledback-$token" 2>/dev/null || rm -f "$state_dir/rolledback-$token" 2>/dev/null || true
  $S rm -f "$state_dir/rollback-$token.sh" 2>/dev/null || rm -f "$state_dir/rollback-$token.sh" 2>/dev/null || true
  printf 'ERROR: the network change was already rolled back; nothing was kept.\n'
  exit 1
fi
rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true
# The timer is stopped below; the restore script is no longer needed and would otherwise accumulate for every change.
$S rm -f "$state_dir/rollback-$token.sh" 2>/dev/null || rm -f "$state_dir/rollback-$token.sh" 2>/dev/null || true
# A confirmed delete no longer needs the copy it made for a possible rollback.
case "$desc" in
  bridge_delete\ *)
    _obj=${desc#bridge_delete }
    $S rm -f "$state_dir/backup-bridge-$_obj.yaml" 2>/dev/null || rm -f "$state_dir/backup-bridge-$_obj.yaml" 2>/dev/null || true
    $S rm -rf "$state_dir/dropin-bridge-$_obj" 2>/dev/null || rm -rf "$state_dir/dropin-bridge-$_obj" 2>/dev/null || true
    ;;
  vlan_delete\ *)
    _obj=${desc#vlan_delete }
    $S rm -f "$state_dir/backup-vlan-$_obj.yaml" 2>/dev/null || rm -f "$state_dir/backup-vlan-$_obj.yaml" 2>/dev/null || true
    ;;
esac
if have systemctl; then
  $S systemctl stop "bosun-net-$token.timer" "bosun-net-$token.service" "bosun-net-$token-keep.timer" "bosun-net-$token-keep.service" >/dev/null 2>&1 \
    || systemctl stop "bosun-net-$token.timer" "bosun-net-$token.service" "bosun-net-$token-keep.timer" "bosun-net-$token-keep.service" >/dev/null 2>&1 || true
fi
nc_prune_state "$state_dir"
printf 'DONE Kept the pending network change (%s).\n' "$(printf '%s' "$desc" | cut -c1-120)"
exit 0
