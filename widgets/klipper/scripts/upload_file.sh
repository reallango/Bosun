#!/bin/sh
# Put one G-code file on the printer: the request body on stdin is streamed straight into Moonraker's upload. The
# printer comes from the widget's own settings, never from the caller; the name and the folder are checked here, and a
# body that is shorter or longer than announced is aborted so Moonraker keeps no partial file.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"ok":false,"error":"python3 is not installed on this server, so the Klipper widget cannot upload. Install python3 (every Klipper host has it) and try again."}'
  exit 1
fi

moonraker_upload
exit $?
