#!/bin/sh
# The `check_updates` action: ask Moonraker to look for updates (for one component or for all of them) and report what
# it found. Refused during a print and while Moonraker is updating: a refresh is CPU heavy and Moonraker answers 503.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' 'ERROR: python3 is not installed on this server, so the Klipper widget cannot check for updates. Install python3 (every Klipper host has it) and try again.'
  exit 1
fi

moonraker_update_act check_updates
exit $?
