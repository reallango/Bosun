#!/bin/sh
# The Klipper widget's busy check, asked by Bosun before a restart or a disruptive action: would stopping this host now
# destroy work in progress on the printer? Read-only: every request is a GET of a fixed path below the configured
# address, and a printer on another machine is answered without a single request. One JSON line is printed:
# {"busy":true|false|null,"label":"...","reason":"..."} — `null` means "cannot tell", which Bosun treats as busy.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"busy":null,"label":"Klipper printer","reason":"python3 is not installed on this server, so the Klipper busy check cannot run."}'
  exit 0
fi

moonraker_read guard
exit 0
