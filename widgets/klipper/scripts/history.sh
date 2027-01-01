#!/bin/sh
# The Klipper widget's `history` dataset: the printer's last print jobs, as Moonraker's history component reports them.
# Read-only: one GET request and nothing else.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"available":false,"notice":"python3 is not installed on this server, so the Klipper widget cannot read the printer'"'"'s print history. Install python3 (every Klipper host has it) and reload."}'
  exit 0
fi

moonraker_read history
exit 0
