#!/bin/sh
# A compact Unraid summary for a small tile (and the unraid__summary dataset). Reads the same RAM state files as the
# widget; it never wakes a disk and never writes.

if [ ! -f "$UNRAID_STATE_DIR/var.ini" ] && [ ! -f "$UNRAID_STATE_DIR/disks.ini" ]; then
  printf '{"available":false,"notice":"Unraid state files were not found on this server."}\n'
  exit 0
fi

mdstate=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdState)
fsstate=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" fsState)
sbclean=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" sbClean)
sbsyncerrs=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" sbSyncErrs)
sharecountraw=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" shareCount)
mdresync=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdResync)

started=false
case "$mdstate" in
  STARTED) [ "$fsstate" = "Stopped" ] || started=true ;;
  '') [ "$fsstate" = "Started" ] && started=true ;;
esac

case "$mdstate" in
  STARTED) statelabel="Started" ;;
  STOPPED) statelabel="Stopped" ;;
  NEW_ARRAY) statelabel="New array" ;;
  RECON_DISK) statelabel="Reconstructing" ;;
  '') statelabel="$fsstate" ;;
  *) statelabel="$mdstate" ;;
esac
[ -n "$statelabel" ] || statelabel="Unknown"

notice=""
if [ "$started" != "true" ]; then
  notice="The Unraid array is stopped. Start it in the Unraid web UI; shares and filesystem figures are not available until then."
fi

hasparity=$(unraid_parity_present)
paritystatus=none
if [ "$hasparity" = yes ]; then
  case "$sbclean" in
    yes) paritystatus=valid ;;
    no) paritystatus=invalid ;;
    *) paritystatus=unknown ;;
  esac
fi

resyncrunning=false
case "$mdresync" in
  ''|0) ;;
  *) resyncrunning=true ;;
esac
summaryparity=$paritystatus
[ "$resyncrunning" = true ] && summaryparity=checking

case "$sharecountraw" in
  ''|*[!0-9]*) sharecount=0 ;;
  *) sharecount=$sharecountraw ;;
esac

totals=$(unraid_disks_totals)
datadisks=$(printf '%s\n' "$totals" | sed -n '1p')
diskerrors=$(printf '%s\n' "$totals" | sed -n '3p')
case "$sbsyncerrs" in
  ''|*[!0-9]*) syncerrors=0 ;;
  *) syncerrors=$sbsyncerrs ;;
esac
totalerrors=$(awk -v a="$syncerrors" -v b="$diskerrors" 'BEGIN { printf "%d", a + b }')

upservice=$(unraid_ups_service)

printf '{"available":true,"notice":%s,"state":%s,"stateLabel":%s,"started":%s,"disks":%s,"parity":%s,"errors":%s,"shares":%s,"ups":%s}\n' \
  "$(unraid_json_str "$notice")" \
  "$(unraid_json_str "$mdstate")" \
  "$(unraid_json_str "$statelabel")" \
  "$started" \
  "$datadisks" \
  "$(unraid_json_str "$summaryparity")" \
  "$totalerrors" \
  "$sharecount" \
  "$(unraid_json_str "$upservice")"
