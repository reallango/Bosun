#!/bin/sh
# The Klipper widget's `files` dataset: the print files under gcodes with the slicer's metadata, read in one request of
# Moonraker's own listing. Read-only, like the data script: it sends GET requests and nothing else.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"available":false,"notice":"python3 is not installed on this server, so the Klipper widget cannot list the printer'"'"'s files. Install python3 (every Klipper host has it) and reload."}'
  exit 0
fi

moonraker_read files
exit 0
