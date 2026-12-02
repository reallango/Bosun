# Virtual Machines (Linux): reading `apt-get -s install` and warning about core package changes. Included by detect.sh
# (the scan builds the confirm warning) and install.sh (the job shows it again before it changes anything). The
# simulation is parsed, never trusted: an install that would upgrade or remove systemd, udev, libc6, the kernel, Docker,
# containerd or a firewall is reported with the exact packages and versions, and what that can mean. It is a warning,
# not a refusal: the owner can still proceed. The one exception is Bosun's own host, where the warning is stronger
# because installing can restart Bosun's containers mid-run.

# The packages the install asks for. Shared by the scan (its warning) and install.sh.
VM_INSTALL_PACKAGES='qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients virtinst ovmf swtpm genisoimage'

# The lines of a simulation that matter: `UPGRADE <pkg> <old> <new>`, `NEW <pkg> <new>` and `REMOVE <pkg> <version>`.
apt_sim_changes() {
  sed -n \
    -e 's/^Inst \([^ ]*\) \[\([^]]*\)\] (\([^ )]*\).*/UPGRADE \1 \2 \3/p' \
    -e 's/^Inst \([^ ]*\) (\([^ )]*\).*/NEW \1 \2/p' \
    -e 's/^Remv \([^ ]*\) \[\([^]]*\)\].*/REMOVE \1 \2/p' \
    -e 's/^Remv \([^ ]*\).*/REMOVE \1/p'
}

# A package family the warning watches.
apt_core_pkg() {
  case "${1%%:*}" in
    systemd|systemd-*|libsystemd0|libpam-systemd|udev|libudev1) return 0 ;;
    libc6|libc-bin|libc6-dev) return 0 ;;
    linux-image-*|linux-headers-*|linux-modules-*|linux-firmware) return 0 ;;
    docker*|containerd*) return 0 ;;
    iptables|nftables|firewalld|ufw) return 0 ;;
  esac
  return 1
}

# The core changes among the parsed lines, one per line: `UPGRADE pkg old new` or `REMOVE pkg version`.
apt_core_changes() {
  while read -r _kind _pkg _old _new; do
    case "$_kind" in
      UPGRADE|REMOVE) apt_core_pkg "$_pkg" && printf '%s %s %s %s\n' "$_kind" "$_pkg" "$_old" "$_new" ;;
    esac
  done
}

# A plain-language warning for the core changes in one simulation on stdin. Empty when only the requested packages
# change. Removals come first, then upgrades, then what those changes can mean. It never refuses: the owner can proceed.
apt_warning_text() {
  _core=$(apt_sim_changes | apt_core_changes)
  [ -z "$_core" ] && return 0
  _removals=$(printf '%s\n' "$_core" | awk '$1 == "REMOVE" { printf "%s%s %s", (n++ ? ", " : ""), $2, $3 }')
  _upgrades=$(printf '%s\n' "$_core" | awk '$1 == "UPGRADE" { printf "%s%s %s -> %s", (n++ ? ", " : ""), $2, $3, $4 }')
  printf 'WARNING: the apt install would change core packages'
  [ -n "$_removals" ] && printf '. It would REMOVE: %s' "$_removals"
  [ -n "$_upgrades" ] && printf '. It would upgrade: %s' "$_upgrades"
  printf '.'
  _meaning=''
  case "$_core" in
    *' docker'*|*' containerd'*) _meaning="$_meaning Docker or containerd changes restart running containers, so containers (including any Bosun runs) stop and come back." ;;
  esac
  case "$_core" in
    *' systemd'*|*' udev'*) _meaning="$_meaning A systemd change re-executes the service manager and restarts its units." ;;
  esac
  case "$_core" in
    *' libc6 '*|*' libc6:'*|*' libc6-dev '*|*' libc6-dev:'*|*' libc-bin '*|*' libc-bin:'*) _meaning="$_meaning A libc6 change can require services to restart." ;;
  esac
  case "$_core" in
    *' linux-image-'*|*' linux-headers-'*|*' linux-modules-'*|*' linux-firmware '*) _meaning="$_meaning A kernel change only takes effect after a reboot." ;;
  esac
  case "$_core" in
    *' iptables '*|*' iptables:'*|*' nftables '*|*' nftables:'*|*' firewalld '*|*' firewalld:'*|*' ufw '*|*' ufw:'*) _meaning="$_meaning A firewall change can briefly interrupt network rules." ;;
  esac
  [ -n "$_meaning" ] && printf ' What this can mean:%s' "$_meaning"
}

# Run the simulation on this host and return its warning. A failure to simulate is itself worth saying: the install
# still goes ahead and apt shows what it changes. No sudo: `apt-get -s` only reads the package lists.
apt_install_warning() {
  _sim=$(mktemp) || { printf 'Bosun could not simulate the apt install; the install will show what changes before it runs.'; return 0; }
  if LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get -s install --no-install-recommends $VM_INSTALL_PACKAGES > "$_sim" 2>&1; then
    apt_warning_text < "$_sim"
  else
    printf 'Bosun could not simulate the apt install; the install will show what changes before it runs.'
  fi
  rm -f "$_sim"
}

# Is this host running Bosun itself? Docker or podman lists the image and name; a local `bosun` image or a container
# called `bosun` (or `bosun-*`, as compose names it) is enough. No answer (no engine, no access) means "not known".
apt_bosun_host() {
  _engine=''
  if have docker; then
    if run docker ps >/dev/null 2>&1; then _engine=docker
    elif have sudo && run sudo -n docker ps >/dev/null 2>&1; then _engine='sudo -n docker'
    fi
  fi
  if [ -z "$_engine" ] && have podman; then
    if run podman ps >/dev/null 2>&1; then _engine=podman
    elif have sudo && run sudo -n podman ps >/dev/null 2>&1; then _engine='sudo -n podman'
    fi
  fi
  [ -n "$_engine" ] || return 1
  _list=$(run $_engine ps -a --format '{{.Image}} {{.Names}}' 2>/dev/null)
  case "$_list" in
    bosun:*|*/bosun:*|*/bosun@*|*' bosun '*|*' bosun-'*) return 0 ;;
  esac
  return 1
}

# apt-get with the dpkg lock waited for: another package manager may be running when the job starts. Writes apt's own
# last words to stderr and returns non-zero on a real failure.
apt_run() {
  _tries=0
  while :; do
    _out=$($S env LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get -y -q \
      -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@" 2>&1 >/dev/null)
    _rc=$?
    [ "$_rc" -eq 0 ] && return 0
    case "$_out" in
      *'Could not get lock'*|*'Unable to acquire the dpkg frontend lock'*|*'dpkg frontend lock'*)
        _tries=$((_tries + 1))
        if [ "$_tries" -ge 30 ]; then printf '%s\n' "$_out" >&2; return 1; fi
        printf '[step] Another package manager is running; waiting for the dpkg lock\n'
        sleep 4 ;;
      *) printf '%s\n' "$_out" >&2; return 1 ;;
    esac
  done
}
