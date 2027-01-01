#!/bin/sh
# The Klipper widget's data: the state of a Klipper 3D printer, read through Moonraker's HTTP API. Read-only: every
# request is a GET of a fixed path below the configured address. Nothing is written, no G-code is sent and no service or
# file on this host is touched. python3 (standard library only) does the reading; this wrapper only checks it is there.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"available":false,"notice":"python3 is not installed on this server, so the Klipper widget cannot read Moonraker. Install python3 (every Klipper host has it) and refresh."}'
  exit 0
fi

moonraker_read status
exit 0
