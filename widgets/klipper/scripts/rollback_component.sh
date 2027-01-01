#!/bin/sh
# The `rollback_component` action: roll exactly one component back to the version Moonraker reports before it, after the
# checks and a verified config backup. This is the way back from an update that left Klipper in error or shutdown.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' 'ERROR: python3 is not installed on this server, so the Klipper widget cannot roll the printer back. Install python3 (every Klipper host has it) and try again.'
  exit 1
fi

moonraker_update_act rollback_component
exit $?
