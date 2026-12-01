#!/bin/sh
# Docker (Linux): the outcome of the last `detach_up` of one stack (see stack_action.sh), as JSON:
# {"ok":true|false|null,"status":<HTTP status>,"reason":"...","up":true|false,"upReason":"..."}.
# The file is written by the background waiter and is readable only by the account that wrote it.
fail() { printf 'ERROR: %s\n' "$*"; exit 0; }
name=$BOSUN_PARAM_name
case "$name" in ''|[!a-z0-9]*|*[!a-z0-9_-]*) fail 'invalid stack name' ;; esac
[ "${#name}" -le 63 ] || fail 'invalid stack name'
case "$HOME" in /*) ;; *) fail 'HOME is not set' ;; esac
rf="$HOME/bosun-stacks/.detach-$name.result"
if [ -f "$rf" ]; then
  sz=$(wc -c < "$rf" 2>/dev/null | tr -d ' ')
  case "$sz" in ''|*[!0-9]*) sz=0 ;; esac
  if [ "$sz" -le 2000 ]; then cat "$rf"; exit 0; fi
fi
printf '{"ok":null}\n'
