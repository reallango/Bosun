#!/bin/sh
# Virtual Machines (Linux): keep a host-network change that is waiting for its rollback timer. The risky host actions
# start a detached rollback and then return; this action runs as their follow-up over a NEW SSH connection (the page's
# "Keep the change" button also calls it). Running at all proves the new connection works; it still checks the default
# route and the SSH address before writing the marker. With nothing pending it is a no-op success.
# The fragments (common.sh, net_common.sh) are included above this comment by the package.
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
S=''
[ "$(id -u 2>/dev/null)" != 0 ] && have sudo && sudo -n true 2>/dev/null && S='sudo -n'
state_dir=${NC_STATE_DIR}
# The state directory is root-owned (it is created with sudo), so a non-root SSH user must read the pending file
# through sudo as well; a plain test/cat would always report "nothing pending" while the timer keeps running.
if ! $S test -f "$state_dir/pending" 2>/dev/null && [ ! -f "$state_dir/pending" ]; then
  printf 'DONE No network change is waiting for confirmation; nothing changed.\n'
  exit 0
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
token=${BOSUN_PARAM_token:-}
if [ -n "$token" ]; then
  case "$token" in *[!A-Za-z0-9._-]*) printf 'ERROR: the token is not valid.\n'; exit 1 ;; esac
  [ "$token" = "$pending_token" ] || { printf 'ERROR: the pending change is %s, not %s; not confirming.\n' "$pending_token" "$token"; exit 1; }
else
  token=$pending_token
fi
case "$token" in ''|*[!A-Za-z0-9._-]*) rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true; printf 'DONE No usable pending change was found; nothing changed.\n'; exit 0 ;; esac
rest=${line#*|}; desc=${rest%%|*}
( umask 077; : > "$state_dir/confirmed-$token" ) 2>/dev/null || $S sh -c ": > '$state_dir/confirmed-$token'" 2>/dev/null || true
rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true
if have systemctl; then $S systemctl stop "bosun-net-$token" >/dev/null 2>&1 || systemctl stop "bosun-net-$token" >/dev/null 2>&1 || true; fi
printf 'DONE Kept the pending network change (%s).\n' "$(printf '%s' "$desc" | cut -c1-120)"
exit 0
