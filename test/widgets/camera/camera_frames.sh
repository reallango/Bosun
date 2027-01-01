#!/bin/sh
# A throwaway camera package script for the tests (level 36). It is NOT a bundled widget: it exists only so the camera
# rules are exercised by real bytes on stdout, under sh and BusyBox sh.
#
#   BOSUN_PARAM_interval_ms  wait between frames (0 = as fast as possible)
#   BOSUN_PARAM_count        how many frames (0 = until stopped)
#   BOSUN_PARAM_mode         ok | split | short | long | huge | text | hang | die | flood
#
# It prints the frame protocol: `BOSUN-FRAME <bytes> <type>\n` followed by exactly that many bytes of a real picture.
# The modes are the ways a camera script can go wrong.

INTERVAL=${BOSUN_PARAM_interval_ms:-500}
COUNT=${BOSUN_PARAM_count:-1}
MODE=${BOSUN_PARAM_mode:-ok}
B64='/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q=='
TMP=$(mktemp) || exit 1
trap 'rm -f "$TMP"' EXIT INT TERM
printf '%s' "$B64" | base64 -d > "$TMP" || exit 1
SIZE=$(wc -c < "$TMP" | tr -d ' ')

# A frame written in two pieces, so the reader has to join a header split across chunks.
split_frame() {
  printf 'BOSUN-FRAME %s image/jpeg\n' "$SIZE"
  dd if="$TMP" bs=1 count=64 2>/dev/null
  sleep 0.2
  dd if="$TMP" bs=1 skip=64 2>/dev/null
}

frame() {
  case "$MODE" in
    split) split_frame ;;
    short)
      printf 'BOSUN-FRAME %s image/jpeg\n' "$((SIZE + 40))"
      cat "$TMP"
      ;;
    long)
      printf 'BOSUN-FRAME %s image/jpeg\n' "$((SIZE - 20))"
      cat "$TMP"
      ;;
    text)
      printf 'BOSUN-FRAME 5 image/jpeg\nhello'
      ;;
    huge)
      printf 'BOSUN-FRAME 4000000 image/jpeg\n'
      dd if=/dev/zero bs=1024 count=3907 2>/dev/null
      ;;
    *)
      printf 'BOSUN-FRAME %s image/jpeg\n' "$SIZE"
      cat "$TMP"
      ;;
  esac
}

case "$MODE" in
  hang)
    printf 'BOSUN-FRAME %s image/jpeg\n' "$SIZE"
    # Half a picture, then nothing: the reader must be able to stop the process.
    dd if="$TMP" bs=1 count=20 2>/dev/null
    while :; do sleep 1; done
    ;;
  die)
    printf 'BOSUN-FRAME %s image/jpeg\n' "$SIZE"
    dd if="$TMP" bs=1 count=30 2>/dev/null
    echo 'ERROR: the camera stopped' >&2
    exit 3
    ;;
  flood)
    while :; do frame; done
    ;;
esac

i=0
while :; do
  frame
  i=$((i + 1))
  if [ "$COUNT" != "0" ] && [ "$i" -ge "$COUNT" ]; then break; fi
  if [ "$INTERVAL" = "0" ]; then continue; fi
  sleep "$(awk -v ms="$INTERVAL" 'BEGIN { printf "%.3f", ms / 1000 }')"
done
