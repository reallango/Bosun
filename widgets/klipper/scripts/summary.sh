#!/bin/sh
# The Klipper widget's `summary` dataset: the same reading as scripts/status.sh, cut down to the state and the numbers
# an MCP caller or a small tile asks for. Read-only, like the data script, and it sends the same few GET requests.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"available":false,"notice":"python3 is not installed on this server, so the Klipper widget cannot read Moonraker. Install python3 (every Klipper host has it) and refresh."}'
  exit 0
fi

moonraker_read summary
exit 0
