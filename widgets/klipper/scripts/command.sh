#!/bin/sh
# Pause, resume or cancel the print, stop the printer or restart its firmware. $BOSUN_PARAM_command is one of the fixed
# commands this package declares; the endpoint is chosen from it and nothing else is ever sent.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"ok":false,"error":"python3 is not installed on this server, so the Klipper widget cannot command the printer. Install python3 (every Klipper host has it) and try again."}'
  exit 1
fi

moonraker_act command
exit $?
