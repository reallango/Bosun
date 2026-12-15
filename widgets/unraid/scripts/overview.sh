#!/bin/sh
# The Unraid widget's data: array state, disks, parity, shares and the UPS, read from Unraid's RAM state files and
# the flash parity log. Read-only: it never wakes a disk, never runs smartctl and never writes.

if [ ! -f "$UNRAID_STATE_DIR/var.ini" ] && [ ! -f "$UNRAID_STATE_DIR/disks.ini" ]; then
  printf '{"available":false,"notice":"Unraid state files were not found on this server."}\n'
  exit 0
fi

mdstate=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdState)
fsstate=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" fsState)
version=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" version)
name=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" NAME)
startmode=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" startMode)
safemode=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" safeMode)
configvalid=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" configValid)
sbclean=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" sbClean)
sbsynced=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" sbSynced)
sbsyncerrs=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" sbSyncErrs)
mdnumdisks=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdNumDisks)
mdnumdisabled=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdNumDisabled)
mdnuminvalid=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdNumInvalid)
mdnummissing=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdNumMissing)
sharecountraw=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" shareCount)
moveractive=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" shareMoverActive)
mdresync=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdResync)
mdresyncsize=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdResyncSize)
mdresyncpos=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdResyncPos)
mdresyncdt=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdResyncDt)
mdresyncdb=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdResyncDb)
mdresyncaction=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdResyncAction)
mdresynccorr=$(unraid_ini_get "$UNRAID_STATE_DIR/var.ini" mdResyncCorr)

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
hasparityjson=$(unraid_truthy "$hasparity")
paritystatus=none
parityvalid=null
if [ "$hasparity" = yes ]; then
  case "$sbclean" in
    yes) paritystatus=valid; parityvalid=true ;;
    no) paritystatus=invalid; parityvalid=false ;;
    *) paritystatus=unknown; parityvalid=null ;;
  esac
fi

resyncrunning=false
case "$mdresync" in
  ''|0) ;;
  *) resyncrunning=true ;;
esac

progress=null
speed=null
eta=null
if [ "$resyncrunning" = true ]; then
  progress=$(awk -v pos="$mdresyncpos" -v size="$mdresyncsize" 'BEGIN {
    if (pos ~ /^[0-9]+$/ && size ~ /^[0-9]+$/ && size + 0 > 0) printf "%.1f", pos * 100 / size
    else printf "null"
  }')
  speed=$(awk -v db="$mdresyncdb" -v dt="$mdresyncdt" 'BEGIN {
    if (db ~ /^[0-9]+$/ && dt ~ /^[0-9]+$/ && dt + 0 > 0) printf "%.0f", db * 1000 / dt * 1024
    else printf "null"
  }')
  eta=$(awk -v pos="$mdresyncpos" -v size="$mdresyncsize" -v db="$mdresyncdb" -v dt="$mdresyncdt" 'BEGIN {
    if (pos ~ /^[0-9]+$/ && size ~ /^[0-9]+$/ && db ~ /^[0-9]+$/ && dt ~ /^[0-9]+$/ && db + 0 > 0 && size + 0 >= pos + 0)
      printf "%.0f", (size - pos) * dt / db
    else printf "null"
  }')
fi

case "$mdresyncaction" in
  check) resyncactionlabel="Checking parity" ;;
  recon) resyncactionlabel="Rebuilding parity" ;;
  clear) resyncactionlabel="Clearing" ;;
  '') resyncactionlabel="" ;;
  *) resyncactionlabel="$mdresyncaction" ;;
esac

correcting=false
[ "$mdresynccorr" = "1" ] && correcting=true

case "$sharecountraw" in
  ''|*[!0-9]*) sharecount=0 ;;
  *) sharecount=$sharecountraw ;;
esac

totals=$(unraid_disks_totals)
datadisks=$(printf '%s\n' "$totals" | sed -n '1p')
presentdisks=$(printf '%s\n' "$totals" | sed -n '2p')
diskerrors=$(printf '%s\n' "$totals" | sed -n '3p')

case "$sbsyncerrs" in
  ''|*[!0-9]*) syncerrors=0 ;;
  *) syncerrors=$sbsyncerrs ;;
esac
totalerrors=$(awk -v a="$syncerrors" -v b="$diskerrors" 'BEGIN { printf "%d", a + b }')

disks=$(unraid_disks_json)
if [ "$started" = true ]; then
  shares=$(unraid_shares_json)
else
  shares='[]'
fi
history=$(unraid_parity_history_json)
ups=$(unraid_ups_json)
upservice=$(unraid_ups_service)

summaryparity=$paritystatus
[ "$resyncrunning" = true ] && summaryparity=checking

printf '{"available":true,"notice":%s,"state":%s,"stateLabel":%s,"started":%s,"version":%s,"name":%s,"startMode":%s,"safeMode":%s,"configValid":%s,"array":{"mdNumDisks":%s,"mdNumDisabled":%s,"mdNumInvalid":%s,"mdNumMissing":%s,"dataDisks":%s,"presentDisks":%s,"shareCount":%s,"moverActive":%s,"sbClean":%s,"sbSynced":%s,"sbSyncErrs":%s},"parity":{"present":%s,"status":%s,"valid":%s,"running":%s,"action":%s,"actionLabel":%s,"progressPercent":%s,"speedBytesPerSec":%s,"etaSec":%s,"correcting":%s,"syncErrors":%s,"sbSynced":%s,"history":%s},"disks":%s,"shares":%s,"ups":%s,"summary":{"state":%s,"started":%s,"disks":%s,"parity":%s,"errors":%s,"shares":%s,"ups":%s}}\n' \
  "$(unraid_json_str "$notice")" \
  "$(unraid_json_str "$mdstate")" \
  "$(unraid_json_str "$statelabel")" \
  "$started" \
  "$(unraid_json_str "$version")" \
  "$(unraid_json_str "$name")" \
  "$(unraid_json_str "$startmode")" \
  "$(unraid_json_str "$safemode")" \
  "$(unraid_truthy "$configvalid")" \
  "$(unraid_number "$mdnumdisks")" \
  "$(unraid_number "$mdnumdisabled")" \
  "$(unraid_number "$mdnuminvalid")" \
  "$(unraid_number "$mdnummissing")" \
  "$datadisks" \
  "$presentdisks" \
  "$sharecount" \
  "$(unraid_truthy "$moveractive")" \
  "$(unraid_truthy "$sbclean")" \
  "$(unraid_number "$sbsynced")" \
  "$(unraid_number "$sbsyncerrs")" \
  "$hasparityjson" \
  "$(unraid_json_str "$paritystatus")" \
  "$parityvalid" \
  "$resyncrunning" \
  "$(unraid_json_str "$mdresyncaction")" \
  "$(unraid_json_str "$resyncactionlabel")" \
  "$progress" \
  "$speed" \
  "$eta" \
  "$correcting" \
  "$(unraid_number "$sbsyncerrs")" \
  "$(unraid_number "$sbsynced")" \
  "$history" \
  "$disks" \
  "$shares" \
  "$ups" \
  "$(unraid_json_str "$statelabel")" \
  "$started" \
  "$datadisks" \
  "$(unraid_json_str "$summaryparity")" \
  "$totalerrors" \
  "$sharecount" \
  "$(unraid_json_str "$upservice")"
