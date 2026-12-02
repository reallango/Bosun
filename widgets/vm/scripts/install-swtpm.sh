#!/bin/sh
# Virtual Machines (Linux): install swtpm, the software TPM Windows 11 needs. It uses the same apt helper as the Stage 2
# install (waits for the dpkg lock, never runs apt upgrade). Only Debian and Ubuntu are supported.
# The fragments (common.sh, apt_install.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
if have swtpm; then printf 'DONE swtpm is already installed.\n'; exit 0; fi
[ -r "${VM_ROOT}/etc/os-release" ] || fail 'cannot tell which Linux this is (no /etc/os-release)'
# shellcheck disable=SC1091
. "${VM_ROOT}/etc/os-release"
case " ${ID:-} " in
  ' ubuntu '|' debian '|' raspbian ') ;;
  *) case " ${ID_LIKE:-} " in *' ubuntu '*|*' debian '*) ;; *) fail "installing swtpm is supported on Debian and Ubuntu so far; this is ${PRETTY_NAME:-${ID:-this Linux}}" ;; esac ;;
esac
have apt-get && have dpkg || fail 'apt-get and dpkg are needed'
S=''
if [ "$(id -u 2>/dev/null)" != 0 ]; then
  have sudo && sudo -n true 2>/dev/null || fail 'installing swtpm needs passwordless sudo for this account'
  S='sudo -n'
fi
printf '[step] Refreshing the package lists\n'
apt_run update || printf '[step] apt update failed; using the existing lists\n'
printf '[step] Installing swtpm\n'
apt_run install --no-install-recommends swtpm || fail 'apt could not install swtpm'
have swtpm || fail 'swtpm was installed but is not on PATH'
printf 'DONE swtpm is installed; create the Windows 11 VM again.\n'
