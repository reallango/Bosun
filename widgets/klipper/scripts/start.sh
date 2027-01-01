#!/bin/sh
# Start the print file named in BOSUN_PARAM_file, after checking on the printer that the file exists and that it may be
# started. The printer comes from the widget's own settings, never from the caller, and the only request that changes
# anything is Moonraker's fixed "print start" endpoint with a name the printer itself listed.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"ok":false,"error":"python3 is not installed on this server, so the Klipper widget cannot command the printer. Install python3 (every Klipper host has it) and try again."}'
  exit 1
fi

moonraker_act start
exit $?
