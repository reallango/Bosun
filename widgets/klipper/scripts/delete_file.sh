#!/bin/sh
# Delete one print file from the printer's gcodes folder. Only a name Moonraker itself lists is accepted, and never the
# file that is printing or paused.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"ok":false,"error":"python3 is not installed on this server, so the Klipper widget cannot command the printer. Install python3 (every Klipper host has it) and try again."}'
  exit 1
fi

moonraker_act delete_file
exit $?
