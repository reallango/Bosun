#!/bin/sh
# The `update_component` action: update exactly one component Moonraker reports, after the checks and a verified config
# backup. Never rolls back by itself.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' 'ERROR: python3 is not installed on this server, so the Klipper widget cannot update the printer. Install python3 (every Klipper host has it) and try again.'
  exit 1
fi

moonraker_update_act update_component
exit $?
