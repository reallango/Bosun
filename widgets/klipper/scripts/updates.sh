#!/bin/sh
# The Klipper widget's `updates` dataset: what is out of date on the printer (Klipper, Moonraker, Mainsail, Fluidd and
# every other add-on Moonraker reports), the boards' firmware, the config backups this package wrote and the state of
# the update manager. Read-only: it reads Moonraker's update status and nothing is refreshed by itself.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"available":false,"notice":"python3 is not installed on this server, so the Klipper widget cannot read the printer'"'"'s updates. Install python3 (every Klipper host has it) and reload."}'
  exit 0
fi

moonraker_updates
exit 0
