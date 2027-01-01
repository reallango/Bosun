#!/bin/sh
# Set one heater's target, or turn every heater off (an empty heater and a target of 0). The only G-code this package
# sends is the SET_HEATER_TEMPERATURE line it builds itself from a heater in the printer's own object list and a number
# it checked against that heater's max_temp.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"ok":false,"error":"python3 is not installed on this server, so the Klipper widget cannot command the printer. Install python3 (every Klipper host has it) and try again."}'
  exit 1
fi

moonraker_act temperature
exit $?
