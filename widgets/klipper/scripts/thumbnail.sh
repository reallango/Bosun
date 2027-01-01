#!/bin/sh
# The slicer's own picture of one print file, as PNG or JPEG. Read-only: Moonraker's metadata names the picture, and only
# a path that stays under the printer's gcodes folder is read.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"error":"python3 is not installed on this server, so the Klipper widget cannot show a picture. Install python3 (every Klipper host has it) and try again."}'
  exit 1
fi

moonraker_thumbnail
exit $?
