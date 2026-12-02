#!/bin/sh
# Virtual Machines (Linux): cache an official Ubuntu 24.04 or Debian 12 cloud image for create-cloud.sh. The image is
# downloaded from the project's own URL, checked against the checksum in its sums file (SHA-256 for Ubuntu, SHA-512 for
# Debian), and stored per host in <default pool>/bosun-cloud/<image>.qcow2. It runs as a detached worker so a long
# download survives the SSH session.
# The fragments (common.sh, libvirt_manage.sh, download.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
image=${BOSUN_PARAM_image:-}
case "$image" in
  ubuntu-24.04)
    base_url='https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img'
    sums_url='https://cloud-images.ubuntu.com/noble/current/SHA256SUMS'
    algo=sha256; sums_label='SHA-256'; sums_len=64 ;;
  debian-12)
    base_url='https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2'
    sums_url='https://cloud.debian.org/images/cloud/bookworm/latest/SHA512SUMS'
    algo=sha512; sums_label='SHA-512'; sums_len=128 ;;
  *) fail 'unknown cloud image' ;;
esac
dir=$(lv_cloud_dir)
dest="$dir/$image.qcow2"
if [ -f "$dest" ]; then
  printf 'DONE The %s cloud image is already cached at %s.\n' "$image" "$dest"
  exit 0
fi
lv_sudo
if [ ! -d "$dir" ]; then
  [ -n "$S" ] || fail "cannot create $dir (passwordless sudo is needed)"
  $S mkdir -p "$dir" || fail "cannot create $dir"
fi
sums=$(mktemp 2>/dev/null) || fail 'cannot create a temporary file'
if have curl; then
  curl -L --fail --silent --show-error -o "$sums" "$sums_url" 2>/dev/null || { rm -f "$sums"; fail "cannot read $sums_url"; }
elif have wget; then
  wget -q -O "$sums" "$sums_url" 2>/dev/null || { rm -f "$sums"; fail "cannot read $sums_url"; }
else
  rm -f "$sums"; fail 'neither curl nor wget is installed on this host'
fi
base=$(basename "$base_url")
sha=$(awk -v n="$base" '$2 == n || $2 == "*" n { print $1; exit }' "$sums")
rm -f "$sums"
case "$sha" in ''|*[!0-9a-fA-F]*) fail "no $sums_label for $base in the project's sums file";; esac
[ ${#sha} -eq "$sums_len" ] || fail "no $sums_label for $base in the project's sums file"
start_download "$base_url" "$sha" "" "$dest" "$algo" || exit 1
follow_download 0
if [ "$DL_DONE" = 0 ]; then
  printf 'DONE The %s cloud image was cached at %s.\n' "$image" "$dest"
elif [ "$DL_DONE" = 2 ]; then
  _why=$(sed -n '1p' "$DL_ERR" 2>/dev/null | cut -c1-300)
  printf 'ERROR: %s\n' "${_why:-the download failed}"
  exit 1
else
  printf 'DONE The image download is still running in the background; it will be usable when its check passes.\n'
fi
