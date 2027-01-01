#!/bin/sh
# OS Update Check (Linux): refreshes the package list, installs the pending updates with sudo and says why anything
# failed, with the output of the package manager in the job log.
# Needs passwordless sudo for the account Bosun connects with (the service account has it).
have() { command -v "$1" >/dev/null 2>&1; }

MAXLOG=200    # package output lines shown per step, so the job log stays bounded
KEEP=40       # the last lines of a step, kept for the reason it failed
LOCKWAIT=${BOSUN_UPDATES_LOCK_WAIT:-120}  # seconds to wait for another package manager (apt: DPkg::Lock::Timeout)
RETRY=${BOSUN_UPDATES_RETRY_SEC:-5}       # how often a held package-list lock is retried
case $LOCKWAIT in ''|0*|*[!0-9]*) LOCKWAIT=120 ;; esac
case $RETRY in ''|0*|*[!0-9]*) RETRY=5 ;; esac

nows() { n=$(date +%s 2>/dev/null); case $n in ''|*[!0-9]*) echo 0 ;; *) echo "$n" ;; esac; }

# The script runs with passwordless sudo, so its temporary folder must be private and unpredictable: there is no fallback
# name another local user could prepare, and nothing from that folder is ever sourced or evaluated.
umask 077
work=$(mktemp -d 2>/dev/null)
[ -n "$work" ] && [ -d "$work" ] && [ -w "$work" ] || { echo "ERROR: Cannot write to a temporary folder"; exit 0; }
trap 'rm -rf "$work"' EXIT

# What apt prints when it could not download every index: an apt without APT::Update::Error-Mode exits 0 after this.
REFRESH_BAD='Some index files failed to download|^[EW]: Failed to (fetch|download)'
# The sudo lines that mean sudo itself could not run the command (its hostname warning is not one of them).
SUDO_NO='a password is required|a terminal is required|is not in the sudoers file|may not run sudo|sudo: (command )?not found'
# The line worth showing when the package list could not be refreshed.
REFRESH_WHY="^[EW]: |^Err: |Could not get lock|Unable to lock|$SUDO_NO"

# A line of package output must never be read as one of this job's protocol lines, so a line that looks like one gets one
# space in front.
guard() { awk '{ if ($0 ~ /^(ERROR:|DONE|PROGRESS|\[[Ss][Tt][Ee][Pp]\])/) print " " $0; else print $0 }'; }

# Runs one command and shows what it prints as plain log lines: control characters are removed, the credentials a
# repository URL can carry (user:pass@, a token in the query string) are masked, at most MAXLOG lines are shown and the
# last KEEP lines are kept for the reason of a failure. Leaves the exit code in `rc`, the lock messages in `locks` and the
# warnings of an incomplete refresh in `warns`.
run_step() {
  rc=1; locks=0; warns=0; shown=0; kept=0
  : > "$work/status"
  { "$@"; rc=$?; echo; echo "BOSUN_EXIT:$rc"; } 2>&1 | awk -v total="$total" -v badpat="$REFRESH_BAD" \
    -v statusfile="$work/status" -v tailfile="$work/tail" -v max="$MAXLOG" -v keep="$KEEP" '
    BEGIN { rc = 1; n = 0; locks = 0; warns = 0; shown = 0; kept = 0 }
    {
      line = $0
      gsub(/[[:cntrl:]]/, "", line)
      if (line == "") next
      if (line ~ /^BOSUN_EXIT:[0-9]+$/) { rc = substr(line, 12) + 0; next }
      gsub(/:\/\/[^\/@[:space:]]*@/, "://***@", line)
      gsub(/[?&][^[:space:]]*/, "?***", line)
      if (line ~ /Could not get lock|Unable to lock|is another process using it/) locks++
      if (line ~ badpat) warns++
      if (total > 0 && line ~ /^Setting up /) { n++; printf "PROGRESS %d/%d\n", n, total }
      if (shown < max) {
        if (line ~ /^(ERROR:|DONE|PROGRESS|\[[Ss][Tt][Ee][Pp]\])/) printf " %s\n", line
        else printf "%s\n", line
        shown++
      }
      ring[kept % keep] = line
      kept++
    }
    END {
      start = kept > keep ? kept - keep : 0
      for (i = start; i < kept; i++) print ring[i % keep] > tailfile
      printf "%d %d %d %d %d\n", rc, locks, warns, shown, kept > statusfile
    }'
  # The numbers only, each checked to be digits: a file another user could have prepared is never sourced or evaluated.
  rc=1; locks=0; warns=0; shown=0; kept=0
  [ -s "$work/status" ] && read -r rc locks warns shown kept < "$work/status"
  case $rc in ''|*[!0-9]*) rc=1 ;; esac
  case $locks in ''|*[!0-9]*) locks=0 ;; esac
  case $warns in ''|*[!0-9]*) warns=0 ;; esac
  case $shown in ''|*[!0-9]*) shown=0 ;; esac
  case $kept in ''|*[!0-9]*) kept=0 ;; esac
  # The command printed more than the log shows: its last lines are the ones that explain a failure.
  if [ "$kept" -gt "$shown" ]; then
    echo "... the rest was left out; its last $KEEP lines:"
    guard < "$work/tail"
  fi
}

# The last kept line matching a pattern (and not the one the second pattern names), without its indentation and capped.
last() {
  if [ -n "${2:-}" ]; then selected=$(grep -E "$1" "$work/tail" 2>/dev/null | grep -Ev "$2")
  else selected=$(grep -E "$1" "$work/tail" 2>/dev/null); fi
  printf '%s\n' "$selected" | tail -n 1 | sed -e 's/^[[:space:]]*//' | head -c 160
}

# Prints one line of package output the way the log shows it.
say() { printf '%s\n' "$1" | guard; }

# The plain reason a step failed, from what the package manager said.
reason() {
  # sudo also warns about harmless things ("unable to resolve host NAME: Temporary failure in name resolution"), so only a
  # line that means sudo could not run the command counts here.
  if grep -Eq "$SUDO_NO" "$work/tail" 2>/dev/null; then
    echo "Passwordless sudo is required for the SSH user"; return 0
  fi
  # A sudo line is never the reason of a download failure either: its hostname warning mentions a name resolution.
  r=$(last 'Cannot initiate|Could not resolve|Temporary failure resolving|Failed to fetch|Failed to download|404[[:space:]]+Not Found|Hash Sum mismatch|Connection failed|Connection timed out|Timeout was reached' '^sudo: ')
  if [ -n "$r" ]; then echo "A package download failed: $r"; return 0; fi
  r=$(last 'Could not get lock|Unable to lock|Waiting for cache lock|is another process using it')
  if [ -n "$r" ]; then echo "Another package manager is running (the package lock is held): $r"; return 0; fi
  r=$(last 'No space left on device|not enough free space|Not enough free disk space|insufficient disk space')
  if [ -n "$r" ]; then echo "Not enough disk space: $r"; return 0; fi
  if grep -Eq 'dpkg was interrupted' "$work/tail" 2>/dev/null; then
    echo "dpkg was interrupted; run sudo dpkg --configure -a first, then install again"; return 0
  fi
  r=$(last 'subprocess returned error exit status|script subprocess')
  if [ -n "$r" ]; then
    pkg=$(grep -E 'dpkg: error processing package |^Setting up ' "$work/tail" 2>/dev/null | tail -n 1 \
      | sed -e 's/.*dpkg: error processing package //' -e 's/^Setting up //' -e 's/[ ,:].*//')
    if [ -n "$pkg" ]; then echo "The install script of package $pkg failed: $r"; else echo "A package's own install script failed: $r"; fi
    return 0
  fi
  r=$(last '^(E|Err): |dpkg: error')
  if [ -n "$r" ]; then echo "Update failed (exit $1): $r"; return 0; fi
  echo "Update failed (exit $1)"
}

mgr=
if have apt-get; then mgr=apt
elif have dnf; then mgr=dnf
elif have yum; then mgr=yum
else echo "ERROR: No supported package manager was found (apt, dnf or yum)"; exit 0
fi

# 1. The package list. A mirror drops the versions an old list names, so upgrading on a list that was not refreshed
# first ends in "404 Not Found"; a refresh that fails (one broken third-party repository is common) must not stop the
# upgrade, it only means the list may be out of date.
total=0
refresh_ok=1
echo "[step] Refreshing the package list"
case $mgr in
  apt)
    started=$(nows)
    tries=0
    max_tries=$(( LOCKWAIT / RETRY + 2 ))
    while :; do
      # APT::Update::Error-Mode=any makes a failed index download an error (apt 2.1 and later); older apts ignore the
      # option and still exit 0 with warnings only, which the warns counter below turns into a failure too.
      run_step sudo -n env DEBIAN_FRONTEND=noninteractive \
        apt-get -o APT::Update::Error-Mode=any -o "DPkg::Lock::Timeout=$LOCKWAIT" update
      [ "$rc" -eq 0 ] && break
      # DPkg::Lock::Timeout covers the dpkg lock, but not the list lock on every apt version: while that one is held
      # (another apt, or a background unattended-upgrade), the refresh is retried for up to LOCKWAIT seconds.
      [ "$locks" -gt 0 ] || break
      tries=$(( tries + 1 ))
      [ "$tries" -lt "$max_tries" ] || break
      [ $(( $(nows) - started + RETRY )) -le "$LOCKWAIT" ] || break
      echo "Another package manager is using the package list; waiting"
      sleep "$RETRY"
    done
    # No network: an apt without APT::Update::Error-Mode exits 0 after "W: Failed to fetch ... Temporary failure
    # resolving" and "W: Some index files failed to download", so its warnings mean the list was not refreshed.
    [ "$rc" -eq 0 ] && [ "$warns" -eq 0 ] || refresh_ok=0 ;;
  dnf)
    run_step sudo -n dnf -q --refresh makecache
    [ "$rc" -eq 0 ] || refresh_ok=0 ;;
  yum)
    run_step sudo -n yum -q clean expire-cache
    [ "$rc" -eq 0 ] || refresh_ok=0 ;;
esac

if [ "$refresh_ok" = 0 ]; then
  echo "The package list could not be refreshed; the update list below may be out of date"
  r=$(last "$REFRESH_WHY")
  [ -n "$r" ] && say "$r"
fi

# 2. What is pending, counted after the refresh (a list that was just refreshed knows the real versions).
case $mgr in
  apt) total=$(apt-get -s -o Debug::NoLocking=1 upgrade 2>/dev/null | grep -c '^Inst ') ;;
  dnf) total=$(dnf -q check-update 2>/dev/null | awk 'NF >= 3 && $1 ~ /\./ { n++ } END { print n + 0 }') ;;
  yum) total=$(yum -q check-update 2>/dev/null | awk 'NF >= 3 && $1 ~ /\./ { n++ } END { print n + 0 }') ;;
esac
case $total in ''|*[!0-9]*) total=0 ;; esac

if [ "$total" -eq 0 ]; then
  if [ "$refresh_ok" = 1 ]; then
    echo "DONE Already up to date"
  else
    # An empty list after a failed refresh is not "up to date": the server may well have updates.
    r=$(last "$REFRESH_WHY")
    if [ -n "$r" ]; then
      echo "ERROR: The package list could not be refreshed, so an empty list is not up to date: $r"
    else
      echo "ERROR: The package list could not be refreshed, so an empty list is not up to date"
    fi
  fi
  exit 0
fi

# 3. The upgrade itself. Never dist-upgrade, full-upgrade, autoremove or a downgrade, and the host is never restarted.
echo "[step] Installing updates with $mgr"
case $mgr in
  apt) run_step sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confold \
         -o "DPkg::Lock::Timeout=$LOCKWAIT" upgrade ;;
  dnf) run_step sudo -n dnf -y upgrade ;;
  yum) run_step sudo -n yum -y update ;;
esac

if [ "$rc" -eq 0 ]; then
  if [ -f /var/run/reboot-required ]; then echo "DONE Updates installed. The server needs a restart."; else echo "DONE Updates installed"; fi
else
  echo "ERROR: $(reason "$rc")"
fi
exit 0
