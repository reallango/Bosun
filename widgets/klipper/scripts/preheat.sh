#!/bin/sh
# Preheat the first nozzle and the bed from one of the widget's own presets (PLA, PETG, ABS, TPU), each checked against
# the printer's own max_temp for that heater.

if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"ok":false,"error":"python3 is not installed on this server, so the Klipper widget cannot command the printer. Install python3 (every Klipper host has it) and try again."}'
  exit 1
fi

moonraker_act preheat
exit $?
