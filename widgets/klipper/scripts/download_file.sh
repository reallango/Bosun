#!/bin/sh
# Download one print file the printer lists, streamed from Moonraker's gcodes folder. Read-only: it sends GET requests
# and nothing else, and a file Moonraker does not list is refused.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"error":"python3 is not installed on this server, so the Klipper widget cannot download. Install python3 (every Klipper host has it) and try again."}'
  exit 1
fi

moonraker_download
exit $?
