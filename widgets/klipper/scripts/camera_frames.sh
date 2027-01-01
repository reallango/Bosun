#!/bin/sh
# The printer's camera as a frame stream (widget API level 36): one picture every BOSUN_PARAM_interval_ms, BOSUN_PARAM_count
# of them (0 = until Bosun stops the process). Read-only: it asks Moonraker which webcam it has and then reads pictures
# from the printer's own web server. One python3 process writes every frame; nothing is written on the printer.

if ! command -v python3 >/dev/null 2>&1; then
  echo 'The Klipper widget needs python3 on the printer to show its camera.' >&2
  exit 1
fi

moonraker_camera
