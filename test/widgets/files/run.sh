#!/bin/sh
# File Manager shell harness. Run with `sh test/widgets/files/run.sh` or, when BusyBox is installed,
# `busybox sh test/widgets/files/run.sh`. It composes every script with its common fragment, then exercises the
# listing, hostile names, jail, rename, copy, move, delete, upload, download, write, chmod, archive, search and du
# against a temporary folder. It never touches a real host path.
set -u
HERE=$(cd -- "$(dirname -- "$0")" && pwd)
PKG=$(cd -- "$HERE/../../../widgets/files" && pwd)
SH=${SH:-sh}
NODE=${NODE:-node}
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/bosun-files-test.XXXXXX") || exit 1
BIN="$ROOT/bin"
OUT="$ROOT/out"
mkdir -p "$BIN" "$OUT" || exit 1
cleanup() { rm -rf "$ROOT"; }
trap cleanup 0 1 2 15

run_sh() {
  # SH is a command prefix: "sh" or "busybox sh".
  # shellcheck disable=SC2086
  $SH "$@"
}
compose() {
  s=$1
  name=${s##*/}
  { head -n 1 "$s"; cat "$PKG/scripts/lib/common.sh"; tail -n +2 "$s"; } > "$BIN/$name" || exit 1
}
for s in "$PKG"/scripts/*.sh; do compose "$s"; done

# Names that would be dangerous if a script built a command line or evaled them.
"$NODE" "$HERE/helpers.js" fixtures "$ROOT" || { echo 'FAIL fixtures'; exit 1; }

fail_now() {
  printf 'FAIL %s\n' "$1" >&2
  for f in "$OUT"/*.err; do
    [ -s "$f" ] || continue
    printf -- '--- %s\n' "$f" >&2
    cat "$f" >&2
  done
  exit 1
}
check() { # label expected-exit actual-exit
  if [ "$2" != "$3" ]; then fail_now "$1: exit $3 (wanted $2)"; fi
}
hash_of() { "$NODE" "$HERE/helpers.js" sha256 "$1"; }
is_busybox() { case "${SH:-sh}" in *busybox*) return 0 ;; *) return 1 ;; esac; }


# optional archive tools: the dataset reports exactly what command -v finds
run_sh "$BIN/capabilities.sh" > "$OUT/capabilities.json" 2> "$OUT/capabilities.err"; check capabilities 0 $?
"$NODE" "$HERE/helpers.js" capabilities "$OUT/capabilities.json" || fail_now 'capabilities'

# list
BOSUN_PARAM_path="$ROOT"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/list.sh" > "$OUT/list.json" 2> "$OUT/list.err"; check list 0 $?
"$NODE" "$HERE/helpers.js" kinds "$OUT/list.json" || fail_now 'special file kinds'
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# a folder the account cannot read says permission denied instead of looking empty (root can read it, so skip there)
if [ "$(id -u)" != 0 ]; then
  mkdir "$ROOT/locked"
  printf 'inside\n' > "$ROOT/locked/inside"
  chmod 000 "$ROOT/locked"
  BOSUN_PARAM_path="$ROOT/locked"; export BOSUN_PARAM_path
  BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
  run_sh "$BIN/list.sh" > "$OUT/list-locked.json" 2> "$OUT/list-locked.err"; check list-locked 1 $?
  grep -q 'permission denied' "$OUT/list-locked.err" || fail_now 'locked list message'
  BOSUN_PARAM_path="$ROOT/locked/inside"; export BOSUN_PARAM_path
  run_sh "$BIN/read.sh" > "$OUT/read-locked.json" 2> "$OUT/read-locked.err"; check read-locked 1 $?
  grep -q 'permission denied' "$OUT/read-locked.err" || fail_now 'locked read message'
  unset BOSUN_PARAM_path BOSUN_PARAM_jail
  chmod 700 "$ROOT/locked"
fi

# a large folder is one stat pass: 3000 entries must not take anywhere near the 20 s dataset timeout
"$NODE" "$HERE/helpers.js" perf-fixtures "$ROOT/perf" 3000 || fail_now 'perf fixtures'
BOSUN_PARAM_path="$ROOT/perf"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
BOSUN_MAX_OUTPUT_BYTES=8388608; export BOSUN_MAX_OUTPUT_BYTES
start=$(date +%s)
run_sh "$BIN/list.sh" > "$OUT/list-perf.json" 2> "$OUT/list-perf.err"; check list-perf 0 $?
end=$(date +%s)
[ $((end - start)) -le 8 ] || fail_now "listing 3000 entries took $((end - start))s (limit 8s)"
"$NODE" "$HERE/helpers.js" count-items "$OUT/list-perf.json" 3000 || fail_now 'perf listing count'
unset BOSUN_PARAM_path BOSUN_PARAM_jail BOSUN_MAX_OUTPUT_BYTES

# the default cap is 256 KiB: 6000 entries must still produce valid JSON, cut at a whole item
"$NODE" "$HERE/helpers.js" perf-fixtures "$ROOT/many" 6000 || fail_now 'many fixtures'
BOSUN_PARAM_path="$ROOT/many"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/list.sh" > "$OUT/list-many.json" 2> "$OUT/list-many.err"; check list-many 0 $?
"$NODE" "$HERE/helpers.js" truncated "$OUT/list-many.json" 6000 || fail_now 'truncated listing'
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# search has the same whole-item cap: 6000 matches at limit 5000 still print valid JSON
BOSUN_PARAM_path="$ROOT/many"; export BOSUN_PARAM_path
BOSUN_PARAM_query=""; export BOSUN_PARAM_query
BOSUN_PARAM_limit=5000; export BOSUN_PARAM_limit
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/search.sh" > "$OUT/search-many.json" 2> "$OUT/search-many.err"; check search-many 0 $?
"$NODE" "$HERE/helpers.js" truncated-no-total "$OUT/search-many.json" 5000 || fail_now 'truncated search'
unset BOSUN_PARAM_path BOSUN_PARAM_query BOSUN_PARAM_limit BOSUN_PARAM_jail

# roots: /etc is outside the jail and must be left out
BOSUN_PARAM_roots="$ROOT,$ROOT/sub,/etc"; export BOSUN_PARAM_roots
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/roots.sh" > "$OUT/roots.json" 2> "$OUT/roots.err"; check roots 0 $?
unset BOSUN_PARAM_roots BOSUN_PARAM_jail

# Unraid: default places, capabilities and the mixed-view refusal, against a fake tree
UROOT="$ROOT/unraid"
mkdir -p "$UROOT/mnt/user" "$UROOT/mnt/disk1" "$UROOT/mnt/disk2" "$UROOT/mnt/disk10" "$UROOT/mnt/cache" "$UROOT/mnt/disks/x" "$UROOT/state"
printf 'mdState="STARTED"\nfsState="Started"\n' > "$UROOT/state/var.ini"
: > "$UROOT/unraid-version"
BOSUN_UNRAID_VERSION_FILE="$UROOT/unraid-version"; export BOSUN_UNRAID_VERSION_FILE
BOSUN_UNRAID_MNT="$UROOT/mnt"; export BOSUN_UNRAID_MNT
BOSUN_UNRAID_STATE_DIR="$UROOT/state"; export BOSUN_UNRAID_STATE_DIR
BOSUN_UNRAID_MOUNTS="$UROOT/mnt/cache"; export BOSUN_UNRAID_MOUNTS

run_sh "$BIN/capabilities.sh" > "$OUT/capabilities-unraid.json" 2> "$OUT/capabilities-unraid.err"; check capabilities-unraid 0 $?
grep -q '"unraid":true' "$OUT/capabilities-unraid.json" || fail_now 'capabilities unraid flag'
grep -q '"unraid_array":"started"' "$OUT/capabilities-unraid.json" || fail_now 'capabilities started'

BOSUN_PARAM_roots='/,/home,/srv,/var/log,/tmp'; export BOSUN_PARAM_roots
BOSUN_PARAM_jail=/; export BOSUN_PARAM_jail
run_sh "$BIN/roots.sh" > "$OUT/roots-unraid.json" 2> "$OUT/roots-unraid.err"; check roots-unraid 0 $?
order=$(grep -o '"name":"[^"]*"' "$OUT/roots-unraid.json" | sed 's/.*"name":"//; s/"$//' | tr '\n' ',')
[ "$order" = 'user,disk1,disk2,disk10,cache,home,log,tmp,' ] || fail_now "unraid roots order: $order"
grep -q 'disks' "$OUT/roots-unraid.json" && fail_now 'unraid roots included /mnt/disks'
unset BOSUN_PARAM_roots BOSUN_PARAM_jail

# a customised roots value is left exactly as it is
BOSUN_PARAM_roots="$UROOT/mnt/disk2,$UROOT/mnt/cache"; export BOSUN_PARAM_roots
BOSUN_PARAM_jail=/; export BOSUN_PARAM_jail
run_sh "$BIN/roots.sh" > "$OUT/roots-unraid-custom.json" 2> "$OUT/roots-unraid-custom.err"; check roots-unraid-custom 0 $?
order=$(grep -o '"name":"[^"]*"' "$OUT/roots-unraid-custom.json" | sed 's/.*"name":"//; s/"$//' | tr '\n' ',')
[ "$order" = 'disk2,cache,' ] || fail_now "custom roots changed: $order"
unset BOSUN_PARAM_roots BOSUN_PARAM_jail

# a stopped array has no /mnt/user and no array disks
rm -rf "$UROOT/mnt/user" "$UROOT/mnt/disk1" "$UROOT/mnt/disk2" "$UROOT/mnt/disk10" "$UROOT/mnt/cache"
printf 'mdState="STOPPED"\nfsState="Stopped"\n' > "$UROOT/state/var.ini"
run_sh "$BIN/capabilities.sh" > "$OUT/capabilities-stopped.json" 2> "$OUT/capabilities-stopped.err"; check capabilities-stopped 0 $?
grep -q '"unraid_array":"stopped"' "$OUT/capabilities-stopped.json" || fail_now 'capabilities stopped'
BOSUN_PARAM_roots='/,/home,/srv,/var/log,/tmp'; export BOSUN_PARAM_roots
BOSUN_PARAM_jail=/; export BOSUN_PARAM_jail
run_sh "$BIN/roots.sh" > "$OUT/roots-unraid-stopped.json" 2> "$OUT/roots-unraid-stopped.err"; check roots-unraid-stopped 0 $?
grep -q '"name":"user"' "$OUT/roots-unraid-stopped.json" && fail_now 'stopped array showed /mnt/user'
grep -q '"name":"disk' "$OUT/roots-unraid-stopped.json" && fail_now 'stopped array showed a disk'
grep -q '"name":"home"' "$OUT/roots-unraid-stopped.json" || fail_now 'stopped array lost /home'
unset BOSUN_PARAM_roots BOSUN_PARAM_jail

# an unreadable state file is unknown
rm -f "$UROOT/state/var.ini"
run_sh "$BIN/capabilities.sh" > "$OUT/capabilities-unknown.json" 2> "$OUT/capabilities-unknown.err"; check capabilities-unknown 0 $?
grep -q '"unraid_array":"unknown"' "$OUT/capabilities-unknown.json" || fail_now 'capabilities unknown'

# mixing /mnt/user and /mnt/diskN is refused on Unraid, in both directions
mkdir -p "$UROOT/mnt/user/share" "$UROOT/mnt/disk1/share"
printf 'mix\n' > "$UROOT/mnt/user/share/mix"
BOSUN_PARAM_paths="$UROOT/mnt/user/share/mix"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$UROOT/mnt/disk1/share"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$UROOT/mnt"; export BOSUN_PARAM_jail
run_sh "$BIN/copy.sh" > "$OUT/copy-mixed.json" 2> "$OUT/copy-mixed.err"; check copy-mixed 1 $?
grep -q 'Do not mix /mnt/user and /mnt/diskN' "$OUT/copy-mixed.err" || fail_now 'copy mixed message'
[ -f "$UROOT/mnt/disk1/share/mix" ] && fail_now 'copy mixed copied anyway'
printf 'mix2\n' > "$UROOT/mnt/disk1/share/mix2"
BOSUN_PARAM_paths="$UROOT/mnt/disk1/share/mix2"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$UROOT/mnt/user/share"; export BOSUN_PARAM_to
run_sh "$BIN/move.sh" > "$OUT/move-mixed.json" 2> "$OUT/move-mixed.err"; check move-mixed 1 $?
grep -q 'Do not mix /mnt/user and /mnt/diskN' "$OUT/move-mixed.err" || fail_now 'move mixed message'
[ -f "$UROOT/mnt/disk1/share/mix2" ] || fail_now 'move mixed removed the source'
mkdir -p "$UROOT/mnt/user/share/sub"
BOSUN_PARAM_paths="$UROOT/mnt/user/share/mix"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$UROOT/mnt/user/share/sub"; export BOSUN_PARAM_to
run_sh "$BIN/copy.sh" > "$OUT/copy-same-view.json" 2> "$OUT/copy-same-view.err"; check copy-same-view 0 $?
[ -f "$UROOT/mnt/user/share/sub/mix" ] || fail_now 'same-view copy did not copy'
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail

# without the Unraid marker the same copy is allowed
unset BOSUN_UNRAID_VERSION_FILE
BOSUN_PARAM_paths="$UROOT/mnt/user/share/mix"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$UROOT/mnt/disk1/share"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$UROOT/mnt"; export BOSUN_PARAM_jail
run_sh "$BIN/copy.sh" > "$OUT/copy-mixed-linux.json" 2> "$OUT/copy-mixed-linux.err"; check copy-mixed-linux 0 $?
[ -f "$UROOT/mnt/disk1/share/mix" ] || fail_now 'non-unraid copy was refused'
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail
unset BOSUN_UNRAID_MNT BOSUN_UNRAID_STATE_DIR BOSUN_UNRAID_MOUNTS

# The Unraid flash drive (/boot): read-only through the service account, only under /boot, only on Unraid, with the
# sensitive names and inodes blocked. A fake sudo stands in for passwordless sudo; the fake tree is owned by the test
# account, so the reads work without root.
BOOT="$ROOT/boot"
mkdir -p "$BOOT/config/ssh" "$BOOT/config/wireguard" "$BOOT/config/ssl" "$BOOT/config/plugins/dynamix.my.servers" "$BOOT/config/plugins/dockerMan/templates-user" "$BOOT/config/plugins/compose.manager/projects/stack" "$BOOT/config/rclone" "$BOOT/config/token" "$BOOT/config/modprobe.d" "$BOOT/syslinux" "$BOOT/plugins"
printf 'go\n' > "$BOOT/config/go"
printf 'root:x:0:0:root:/root:/bin/sh\n' > "$BOOT/config/shadow"
printf 'root:x:0:0:root:/root:/bin/sh\n' > "$BOOT/config/passwd"
printf 'root:0:0:root:/root:/bin/sh\n' > "$BOOT/config/smbpasswd"
printf 'root:x:0:\n' > "$BOOT/config/group"
printf 'PRIVATE HOST KEY\n' > "$BOOT/config/ssh_host_ed25519_key"
printf 'ssh-rsa AAAA\n' > "$BOOT/config/ssh/authorized_keys"
printf 'PRIVATE RSA HOST KEY\n' > "$BOOT/config/ssh/ssh_host_rsa_key"
printf 'LICENCE\n' > "$BOOT/config/Trial.key"
printf 'PRIVATE\n' > "$BOOT/config/id_rsa"
printf '[Interface]\nPrivateKey = x\n' > "$BOOT/config/wireguard/wg0.conf"
printf 'CERT\n' > "$BOOT/config/ssl/server.pem"
printf 'LICENCE\n' > "$BOOT/config/Pro.key"
printf 'TDB\n' > "$BOOT/config/secrets.tdb"
printf 'TOKEN\n' > "$BOOT/config/token.txt"
printf 'TOKEN\n' > "$BOOT/config/token/file.txt"
printf 'PASSWORD\n' > "$BOOT/config/plugins/dockerMan/templates-user/app.xml"
printf 'PASSWORD\n' > "$BOOT/config/plugins/compose.manager/projects/stack/.env"
printf 'PASSWORD\n' > "$BOOT/config/plugins/compose.manager/projects/stack/compose.yaml"
printf 'PASSWORD\n' > "$BOOT/config/stack.env"
printf 'PASSWORD\n' > "$BOOT/config/.env"
printf 'PASSWORD\n' > "$BOOT/config/apikey.txt"
printf 'PASSWORD\n' > "$BOOT/config/api_key.txt"
printf 'PASSWORD\n' > "$BOOT/config/private.txt"
printf 'cfg\n' > "$BOOT/config/disk.cfg"
printf 'cfg\n' > "$BOOT/config/docker.cfg"
printf 'cfg\n' > "$BOOT/config/network.cfg"
printf 'cfg\n' > "$BOOT/config/ident.cfg"
printf 'cfg\n' > "$BOOT/config/foo.cfg"
printf 'cfg\n' > "$BOOT/config/smb-extra.conf"
printf 'cfg\n' > "$BOOT/config/modprobe.d/blacklist.conf"
printf 'cfg\n' > "$BOOT/syslinux/syslinux.cfg"
printf 'changes\n' > "$BOOT/changes.txt"
printf 'plg\n' > "$BOOT/plugins/foo.plg"
printf 'myservers\n' > "$BOOT/config/plugins/dynamix.my.servers/myservers.cfg"
printf 'rclone\n' > "$BOOT/config/rclone/rclone.conf"
# A vfat short-name alias is another name for the same inode: a hard link is the closest a normal filesystem gets.
ln "$BOOT/config/shadow" "$BOOT/config/innocent" || fail_now 'hard link for the inode test'
ln "$BOOT/config/shadow" "$BOOT/config/SHADOW" || fail_now 'hard link for the case test'
ln "$BOOT/config/ssh_host_ed25519_key" "$BOOT/config/SSH_HO~1" || fail_now 'hard link for the short-name test'
ln "$BOOT/config/ssh/ssh_host_rsa_key" "$BOOT/config/ssh/SSH_HO~1" || fail_now 'hard link for the nested short-name test'
ln "$BOOT/config/Trial.key" "$BOOT/config/TRIAL~1" || fail_now 'hard link for the key short-name test'
printf 'outside\n' > "$ROOT/outside"
ln -s "$ROOT/outside" "$BOOT/config/link-out"
ln -s "$BOOT/config/shadow" "$BOOT/config/link-shadow"
dd if=/dev/zero bs=1024 count=2048 2>/dev/null | tr '\0' 'g' > "$BOOT/config/big"

cat > "$BIN/sudo" <<'EOS'
#!/bin/sh
[ "${1:-}" = "-n" ] && shift
# In the unreadable-flash mode the test account owns the fake /boot but cannot traverse it until this wrapper
# restores access for the command, then removes it again.
if [ -n "${BOSUN_TEST_BOOT:-}" ]; then chmod 700 "$BOSUN_TEST_BOOT" 2>/dev/null; fi
"$@"; rc=$?
if [ -n "${BOSUN_TEST_BOOT:-}" ]; then chmod 000 "$BOSUN_TEST_BOOT" 2>/dev/null; fi
exit $rc
EOS
chmod +x "$BIN/sudo"
PATH="$BIN:$PATH"; export PATH
BOSUN_AS=service; export BOSUN_AS
BOSUN_BOOT_DIR="$BOOT"; export BOSUN_BOOT_DIR
BOSUN_UNRAID_VERSION_FILE="$UROOT/unraid-version"; export BOSUN_UNRAID_VERSION_FILE
BOSUN_PARAM_jail=/; export BOSUN_PARAM_jail
BOSUN_PARAM_dir="$BOOT"; BOSUN_PARAM_name=newdir; export BOSUN_PARAM_dir BOSUN_PARAM_name
run_sh "$BIN/mkdir.sh" > "$OUT/boot-service-mkdir.json" 2> "$OUT/boot-service-mkdir.err"; check boot-service-mkdir 1 $?
grep -q 'only available through the read-only flash drive view' "$OUT/boot-service-mkdir.err" || fail_now 'elevated service write reached /boot'
unset BOSUN_PARAM_dir BOSUN_PARAM_name

# The ordinary browser (and its elevated service variant) must not reach /boot at all: only the boot scripts may.
BOSUN_PARAM_path="$BOOT/config"; export BOSUN_PARAM_path
run_sh "$BIN/list.sh" > "$OUT/boot-normal-list.json" 2> "$OUT/boot-normal-list.err"; check boot-normal-list 1 $?
grep -q 'only available through the read-only flash drive view' "$OUT/boot-normal-list.err" || fail_now 'normal list reached /boot'
BOSUN_PARAM_roots="$BOOT,$ROOT"; export BOSUN_PARAM_roots
run_sh "$BIN/roots.sh" > "$OUT/boot-roots.json" 2> "$OUT/boot-roots.err"; check boot-roots 0 $?
grep -q '"name":"boot"' "$OUT/boot-roots.json" && fail_now 'roots leaked /boot'
unset BOSUN_PARAM_roots

BOSUN_PARAM_path="$BOOT"; export BOSUN_PARAM_path
run_sh "$BIN/list_boot.sh" > "$OUT/list-boot-root.json" 2> "$OUT/list-boot-root.err"; check list-boot-root 0 $?
"$NODE" "$HERE/helpers.js" boot-listing "$OUT/list-boot-root.json" "" "config,syslinux,changes.txt,plugins" || fail_now 'boot root listing'
BOSUN_PARAM_path="$BOOT/config"; export BOSUN_PARAM_path
run_sh "$BIN/list_boot.sh" > "$OUT/list-boot-config.json" 2> "$OUT/list-boot-config.err"; check list-boot-config 0 $?
"$NODE" "$HERE/helpers.js" boot-listing "$OUT/list-boot-config.json" \
  "shadow,SHADOW,SSH_HO~1,innocent,id_rsa,Pro.key,secrets.tdb,token.txt,token,ssh_host_ed25519_key,ssh,wireguard,ssl,rclone,stack.env,.env,apikey.txt,api_key.txt,private.txt" \
  "go,disk.cfg,docker.cfg,network.cfg,ident.cfg,foo.cfg,smb-extra.conf,modprobe.d,big" || fail_now 'boot config listing'
BOSUN_PARAM_path="$BOOT/config/plugins"; export BOSUN_PARAM_path
run_sh "$BIN/list_boot.sh" > "$OUT/list-boot-plugins.json" 2> "$OUT/list-boot-plugins.err"; check list-boot-plugins 0 $?
"$NODE" "$HERE/helpers.js" boot-listing "$OUT/list-boot-plugins.json" "dynamix.my.servers,compose.manager" "dockerMan" || fail_now 'boot plugins listing'
BOSUN_PARAM_path="$BOOT/config/plugins/dockerMan"; export BOSUN_PARAM_path
run_sh "$BIN/list_boot.sh" > "$OUT/list-boot-dockerman.json" 2> "$OUT/list-boot-dockerman.err"; check list-boot-dockerman 0 $?
"$NODE" "$HERE/helpers.js" boot-listing "$OUT/list-boot-dockerman.json" "templates-user" "" || fail_now 'boot dockerMan listing'

BOSUN_PARAM_path="$BOOT/config/go"; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/read-boot-go.json" 2> "$OUT/read-boot-go.err"; check read-boot-go 0 $?
"$NODE" "$HERE/helpers.js" boot-read "$OUT/read-boot-go.json" ok || fail_now 'boot read go'
for p in config/foo.cfg config/smb-extra.conf config/modprobe.d/blacklist.conf; do
  BOSUN_PARAM_path="$BOOT/$p"; export BOSUN_PARAM_path
  run_sh "$BIN/read_boot.sh" > "$OUT/read-boot-ok.json" 2> "$OUT/read-boot-ok.err"; check "read $p" 0 $?
done
BOSUN_PARAM_maxKb=1; export BOSUN_PARAM_maxKb
BOSUN_PARAM_path="$BOOT/config/big"; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/read-boot-big.json" 2> "$OUT/read-boot-big.err"; check read-boot-big 0 $?
"$NODE" "$HERE/helpers.js" boot-read "$OUT/read-boot-big.json" truncated || fail_now 'boot read big'
unset BOSUN_PARAM_maxKb

for p in config/shadow config/SHADOW config/SSH_HO~1 config/innocent config/ssh/authorized_keys config/wireguard/wg0.conf \
         config/ssl/server.pem config/Pro.key config/secrets.tdb config/plugins/dynamix.my.servers/myservers.cfg \
         config/rclone/rclone.conf config/token.txt config/token/file.txt config/plugins/dockerMan/templates-user/app.xml config/plugins/compose.manager/projects/stack/.env config/plugins/compose.manager/projects/stack/compose.yaml config/stack.env config/.env config/apikey.txt config/api_key.txt config/private.txt config/id_rsa config/ssh_host_ed25519_key config/link-shadow; do
  BOSUN_PARAM_path="$BOOT/$p"; export BOSUN_PARAM_path
  run_sh "$BIN/read_boot.sh" > "$OUT/boot-blocked.json" 2> "$OUT/boot-blocked.err"; check "read $p" 1 $?
  grep -q 'blocked: sensitive file' "$OUT/boot-blocked.err" || fail_now "read $p did not say blocked"
  grep -Eq 'root:x|PRIVATE|TOKEN|LICENCE' "$OUT/boot-blocked.json" && fail_now "read $p leaked content"
done

for p in "config/shadow. " "config//shadow" "config/ssh./authorized_keys"; do
  BOSUN_PARAM_path="$BOOT/$p"; export BOSUN_PARAM_path
  run_sh "$BIN/read_boot.sh" > "$OUT/boot-norm.json" 2> "$OUT/boot-norm.err"; check "read $p" 1 $?
  grep -q 'blocked: sensitive file' "$OUT/boot-norm.err" || fail_now "normalised $p was not blocked"
done

BOSUN_PARAM_path="$BOOT/config/link-out"; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/boot-link-out.json" 2> "$OUT/boot-link-out.err"; check boot-link-out 1 $?
grep -q 'outside /boot' "$OUT/boot-link-out.err" || fail_now 'symlink out of /boot'
BOSUN_PARAM_path="$ROOT/outside"; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/boot-outside.json" 2> "$OUT/boot-outside.err"; check boot-outside 1 $?
grep -q 'outside /boot' "$OUT/boot-outside.err" || fail_now 'path outside /boot'
BOSUN_PARAM_path="$BOOT/config/../config/go"; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/boot-dotdot.json" 2> "$OUT/boot-dotdot.err"; check boot-dotdot 1 $?
grep -q 'outside /boot' "$OUT/boot-dotdot.err" || fail_now '.. traversal'
BOSUN_PARAM_path="$BOOT/config"; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/boot-dir.json" 2> "$OUT/boot-dir.err"; check boot-dir 1 $?
grep -q 'not a file' "$OUT/boot-dir.err" || fail_now 'read a folder'

BOSUN_PARAM_path="$BOOT/config/go"; export BOSUN_PARAM_path
run_sh "$BIN/info_boot.sh" > "$OUT/info-boot-go.json" 2> "$OUT/info-boot-go.err"; check info-boot-go 0 $?
grep -q '"kind":"file"' "$OUT/info-boot-go.json" || fail_now 'boot info kind'
BOSUN_PARAM_path="$BOOT/config/shadow"; export BOSUN_PARAM_path
run_sh "$BIN/info_boot.sh" > "$OUT/info-boot-shadow.json" 2> "$OUT/info-boot-shadow.err"; check info-boot-shadow 1 $?
grep -q 'blocked: sensitive file' "$OUT/info-boot-shadow.err" || fail_now 'boot info blocked'

BOSUN_PARAM_path="$BOOT/config/go"; export BOSUN_PARAM_path
run_sh "$BIN/download_boot.sh" > "$OUT/download-boot-go.bin" 2> "$OUT/download-boot-go.err"; check download-boot-go 0 $?
head -n 1 "$OUT/download-boot-go.bin" | grep -q '"name":"go"' || fail_now 'boot download header'
[ "$(tail -n +2 "$OUT/download-boot-go.bin")" = "go" ] || fail_now 'boot download content'
BOSUN_PARAM_path="$BOOT/config/shadow"; export BOSUN_PARAM_path
run_sh "$BIN/download_boot.sh" > "$OUT/download-boot-shadow.bin" 2> "$OUT/download-boot-shadow.err"; check download-boot-shadow 1 $?
grep -q 'blocked: sensitive file' "$OUT/download-boot-shadow.err" || fail_now 'boot download blocked'
grep -q 'root:x' "$OUT/download-boot-shadow.bin" && fail_now 'boot download leaked content'

unset BOSUN_UNRAID_VERSION_FILE
BOSUN_PARAM_path="$BOOT"; export BOSUN_PARAM_path
run_sh "$BIN/list_boot.sh" > "$OUT/boot-not-unraid.json" 2> "$OUT/boot-not-unraid.err"; check boot-not-unraid 1 $?
grep -q 'not an Unraid host' "$OUT/boot-not-unraid.err" || fail_now 'not Unraid message'
BOSUN_UNRAID_VERSION_FILE="$UROOT/unraid-version"; export BOSUN_UNRAID_VERSION_FILE

# The same tests with /boot unreadable to the unprivileged account, as on a real Unraid flash drive. The fake sudo
# wrapper restores access only for the command it runs; every probe outside priv must fail.
chmod 000 "$BOOT"
if [ "$(id -u)" = 0 ]; then
  # CI builds the image as root, where mode 000 does not stop the test account. Keep every functional assertion
  # below, but drop privileges for the precondition when setpriv is available.
  printf 'SKIP fake /boot unreadable to the test account: running as root\n'
  if command -v setpriv >/dev/null 2>&1; then
    root_mode=$(stat -c '%a' "$ROOT")
    chmod 755 "$ROOT"
    if setpriv --reuid=65534 --regid=65534 --clear-groups sh -c 'exit 0' 2>/dev/null; then
      if setpriv --reuid=65534 --regid=65534 --clear-groups sh -c '[ -r "$1" ]' sh "$BOOT/config/go" 2>/dev/null; then
        printf 'SKIP fake /boot unreadable check: setpriv still has root capabilities\n'
      else
        printf 'ok fake /boot is unreadable after dropping to nobody\n'
      fi
    else
      printf 'SKIP fake /boot unreadable check: setpriv cannot drop privileges\n'
    fi
    chmod "$root_mode" "$ROOT"
  else
    printf 'SKIP fake /boot unreadable check: setpriv is not installed\n'
  fi
else
  [ -r "$BOOT/config/go" ] && fail_now 'fake /boot is still readable to the test account'
fi
BOSUN_TEST_BOOT="$BOOT"; export BOSUN_TEST_BOOT
BOSUN_PARAM_path="$BOOT"; export BOSUN_PARAM_path
run_sh "$BIN/list_boot.sh" > "$OUT/boot-locked-root.json" 2> "$OUT/boot-locked-root.err"; check boot-locked-root 0 $?
grep -q '"name":"config"' "$OUT/boot-locked-root.json" || fail_now 'locked boot root listing'
BOSUN_PARAM_path="$BOOT/config"; export BOSUN_PARAM_path
run_sh "$BIN/list_boot.sh" > "$OUT/boot-locked-config.json" 2> "$OUT/boot-locked-config.err"; check boot-locked-config 0 $?
grep -q '"name":"go"' "$OUT/boot-locked-config.json" || fail_now 'locked boot config listing'
BOSUN_PARAM_path="$BOOT/config/go"; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/boot-locked-go.json" 2> "$OUT/boot-locked-go.err"; check boot-locked-go 0 $?
"$NODE" "$HERE/helpers.js" boot-read "$OUT/boot-locked-go.json" ok || fail_now 'locked boot read go'
BOSUN_PARAM_path="$BOOT/config/go"; export BOSUN_PARAM_path
run_sh "$BIN/info_boot.sh" > "$OUT/boot-locked-info.json" 2> "$OUT/boot-locked-info.err"; check boot-locked-info 0 $?
grep -q '"kind":"file"' "$OUT/boot-locked-info.json" || fail_now 'locked boot info'
BOSUN_PARAM_path="$BOOT/config/go"; export BOSUN_PARAM_path
run_sh "$BIN/download_boot.sh" > "$OUT/boot-locked-download.bin" 2> "$OUT/boot-locked-download.err"; check boot-locked-download 0 $?
[ "$(tail -n +2 "$OUT/boot-locked-download.bin")" = "go" ] || fail_now 'locked boot download'
for p in config/shadow config/ssh/ssh_host_rsa_key config/Trial.key config/secrets.tdb config/ssl/server.pem config/wireguard/wg0.conf config/SHADOW config/SSH_HO~1 config/ssh/SSH_HO~1 config/TRIAL~1; do
  BOSUN_PARAM_path="$BOOT/$p"; export BOSUN_PARAM_path
  run_sh "$BIN/read_boot.sh" > "$OUT/boot-locked-blocked.json" 2> "$OUT/boot-locked-blocked.err"; check "locked read $p" 1 $?
  grep -q 'blocked: sensitive file' "$OUT/boot-locked-blocked.err" || fail_now "locked read $p did not say blocked"
done
for p in config/missing.key config/ssh/does-not-exist; do
  BOSUN_PARAM_path="$BOOT/$p"; export BOSUN_PARAM_path
  run_sh "$BIN/read_boot.sh" > "$OUT/boot-locked-missing.json" 2> "$OUT/boot-locked-missing.err"; check "locked missing $p" 1 $?
  grep -q 'blocked: sensitive file' "$OUT/boot-locked-missing.err" || fail_now "locked missing $p leaked existence"
done
BOSUN_PARAM_path="$BOOT/config/shadow. "; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/boot-locked-dot.json" 2> "$OUT/boot-locked-dot.err"; check boot-locked-dot 1 $?
grep -q 'blocked: sensitive file' "$OUT/boot-locked-dot.err" || fail_now 'locked trailing dot'
BOSUN_PARAM_path="$BOOT/config/../config/go"; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/boot-locked-dotdot.json" 2> "$OUT/boot-locked-dotdot.err"; check boot-locked-dotdot 1 $?
grep -q 'outside /boot' "$OUT/boot-locked-dotdot.err" || fail_now 'locked .. traversal'
BOSUN_PARAM_path="$BOOT/config/link-out"; export BOSUN_PARAM_path
run_sh "$BIN/read_boot.sh" > "$OUT/boot-locked-link.json" 2> "$OUT/boot-locked-link.err"; check boot-locked-link 1 $?
grep -q 'outside /boot' "$OUT/boot-locked-link.err" || fail_now 'locked symlink out'
unset BOSUN_TEST_BOOT
chmod 700 "$BOOT"
unset BOSUN_PARAM_path BOSUN_PARAM_jail BOSUN_AS BOSUN_BOOT_DIR

# rename a command-substitution name; the marker must never appear
BOSUN_PARAM_path="$ROOT/\$(touch PWNED)"; export BOSUN_PARAM_path
BOSUN_PARAM_to="renamed"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/rename.sh" > "$OUT/rename.json" 2> "$OUT/rename.err"; check rename 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail
[ -e "$ROOT/PWNED" ] && fail_now 'command substitution ran'

# newline name
BOSUN_PARAM_path="$ROOT/new
line"; export BOSUN_PARAM_path
BOSUN_PARAM_to="newline-renamed"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/rename.sh" > "$OUT/rename-newline.json" 2> "$OUT/rename-newline.err"; check rename-newline 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail

# a newline in a single path survives copy and delete through the path parameter
printf 'copy me\n' > "$ROOT/copy
me"
BOSUN_PARAM_path="$ROOT/copy
me"; export BOSUN_PARAM_path
BOSUN_PARAM_to="$ROOT/sub"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/copy.sh" > "$OUT/copy-newline.json" 2> "$OUT/copy-newline.err"; check copy-newline 0 $?
[ -f "$ROOT/sub/copy
me" ] || fail_now 'newline name was not copied'
BOSUN_PARAM_path="$ROOT/copy
me"; export BOSUN_PARAM_path
run_sh "$BIN/delete.sh" > "$OUT/delete-newline.json" 2> "$OUT/delete-newline.err"; check delete-newline 0 $?
[ ! -e "$ROOT/copy
me" ] || fail_now 'newline name was not deleted'
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail


# rename must not overwrite an existing name
printf 'keep\n' > "$ROOT/keep"
BOSUN_PARAM_path="$ROOT/renamed"; export BOSUN_PARAM_path
BOSUN_PARAM_to="keep"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/rename.sh" > "$OUT/rename-exists.json" 2> "$OUT/rename-exists.err"; check rename-exists 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail

# rename with overwrite replaces one regular file (the engine's last step of an overwrite) and keeps its mode
printf 'new\n' > "$ROOT/replace-src"
printf 'old\n' > "$ROOT/replace-dest"
chmod 640 "$ROOT/replace-dest"
BOSUN_PARAM_path="$ROOT/replace-src"; export BOSUN_PARAM_path
BOSUN_PARAM_to="replace-dest"; export BOSUN_PARAM_to
BOSUN_PARAM_overwrite=true; export BOSUN_PARAM_overwrite
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/rename.sh" > "$OUT/rename-overwrite.json" 2> "$OUT/rename-overwrite.err"; check rename-overwrite 0 $?
[ "$(cat "$ROOT/replace-dest")" = new ] || fail_now 'rename overwrite did not replace the content'
[ "$(stat -c '%a' "$ROOT/replace-dest" 2>/dev/null || stat -f '%Lp' "$ROOT/replace-dest")" = 640 ] || fail_now 'rename overwrite did not keep the replaced mode'
[ ! -e "$ROOT/replace-src" ] || fail_now 'rename overwrite left the source name'
mkdir "$ROOT/replace-dir"
BOSUN_PARAM_path="$ROOT/replace-dest"; export BOSUN_PARAM_path
BOSUN_PARAM_to="replace-dir"; export BOSUN_PARAM_to
run_sh "$BIN/rename.sh" > "$OUT/rename-overwrite-dir.json" 2> "$OUT/rename-overwrite-dir.err"; check rename-overwrite-dir 1 $?
grep -q 'only a regular file can be replaced' "$OUT/rename-overwrite-dir.err" || fail_now 'rename overwrite folder message'
ln -s "$ROOT/keep" "$ROOT/replace-link"
BOSUN_PARAM_path="$ROOT/replace-dest"; export BOSUN_PARAM_path
BOSUN_PARAM_to="replace-link"; export BOSUN_PARAM_to
run_sh "$BIN/rename.sh" > "$OUT/rename-overwrite-link.json" 2> "$OUT/rename-overwrite-link.err"; check rename-overwrite-link 1 $?
[ -L "$ROOT/replace-link" ] && [ "$(cat "$ROOT/keep")" = keep ] || fail_now 'rename overwrite replaced a symlink'
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_overwrite BOSUN_PARAM_jail

# a folder cannot be copied into itself
mkdir "$ROOT/self"
BOSUN_PARAM_paths="$ROOT/self"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/self"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/copy.sh" > "$OUT/copy-self.json" 2> "$OUT/copy-self.err"; check copy-self 1 $?
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail

# copy, move and delete refuse an empty selection with a sentence
for act in copy move delete; do
  BOSUN_PARAM_paths=""; export BOSUN_PARAM_paths
  BOSUN_PARAM_to="$ROOT/sub"; export BOSUN_PARAM_to
  BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
  run_sh "$BIN/$act.sh" > "$OUT/empty-$act.json" 2> "$OUT/empty-$act.err"; check "empty-$act" 1 $?
  grep -q 'choose at least one item' "$OUT/empty-$act.err" || fail_now "empty-$act message"
done
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail

# copy and move into sub
BOSUN_PARAM_paths="$ROOT/renamed"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/sub"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/copy.sh" > "$OUT/copy.json" 2> "$OUT/copy.err"; check copy 0 $?
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail

BOSUN_PARAM_paths="$ROOT/space name"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/sub"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/move.sh" > "$OUT/move.json" 2> "$OUT/move.err"; check move 0 $?
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail

# delete two hostile names
BOSUN_PARAM_paths="$ROOT/semi;colon
$ROOT/-leading"; export BOSUN_PARAM_paths
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete.sh" > "$OUT/delete.json" 2> "$OUT/delete.err"; check delete 0 $?
grep -q 'Deleted 2 items' "$OUT/delete.json" || fail_now 'delete message'
unset BOSUN_PARAM_paths BOSUN_PARAM_jail

# delete is non-recursive by default: empty folders go, non-empty folders need recursive
mkdir "$ROOT/delete-empty" "$ROOT/delete-nonempty"
printf 'keep\n' > "$ROOT/delete-nonempty/child"
BOSUN_PARAM_path="$ROOT/delete-empty"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete.sh" > "$OUT/delete-empty.json" 2> "$OUT/delete-empty.err"; check delete-empty 0 $?
[ ! -e "$ROOT/delete-empty" ] || fail_now 'empty folder was not deleted'
BOSUN_PARAM_path="$ROOT/delete-nonempty"; export BOSUN_PARAM_path
run_sh "$BIN/delete.sh" > "$OUT/delete-nonempty.json" 2> "$OUT/delete-nonempty.err"; check delete-nonempty 1 $?
grep -q 'Folder "delete-nonempty" is not empty. Delete it with its contents to remove it.' "$OUT/delete-nonempty.err" || fail_now 'non-empty delete message'
grep -q '^rmdir:' "$OUT/delete-nonempty.err" && fail_now 'non-empty delete leaked raw rmdir detail'
[ -f "$ROOT/delete-nonempty/child" ] || fail_now 'non-recursive delete removed a non-empty folder'
BOSUN_PARAM_recursive=true; export BOSUN_PARAM_recursive
run_sh "$BIN/delete.sh" > "$OUT/delete-recursive.json" 2> "$OUT/delete-recursive.err"; check delete-recursive 0 $?
[ ! -e "$ROOT/delete-nonempty" ] || fail_now 'recursive delete left the folder'
unset BOSUN_PARAM_path BOSUN_PARAM_recursive BOSUN_PARAM_jail

# multi-path delete continues past a missing path and reports it
printf 'gone\n' > "$ROOT/delete-present"
BOSUN_PARAM_paths="$ROOT/delete-present
$ROOT/delete-missing"; export BOSUN_PARAM_paths
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete.sh" > "$OUT/delete-missing.json" 2> "$OUT/delete-missing.err"; check delete-missing 0 $?
grep -q 'Deleted 1 item, 1 not found' "$OUT/delete-missing.json" || fail_now 'multi delete missing message'
[ ! -e "$ROOT/delete-present" ] || fail_now 'multi delete skipped the existing item'
BOSUN_PARAM_paths="$ROOT/delete-missing"; export BOSUN_PARAM_paths
run_sh "$BIN/delete.sh" > "$OUT/delete-all-missing.json" 2> "$OUT/delete-all-missing.err"; check delete-all-missing 1 $?
grep -q 'does not exist' "$OUT/delete-all-missing.err" || fail_now 'all-missing delete message'
unset BOSUN_PARAM_paths BOSUN_PARAM_jail

# copy and move: conflict=skip with every item skipped succeeds with a message
mkdir "$ROOT/skip-copy" "$ROOT/skip-move"
printf 'copy source\n' > "$ROOT/skip-copy/a"
printf 'move source\n' > "$ROOT/skip-move/a"
printf 'existing\n' > "$ROOT/sub/a"
BOSUN_PARAM_paths="$ROOT/skip-copy/a"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/sub"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
BOSUN_PARAM_conflict=skip; export BOSUN_PARAM_conflict
BOSUN_PARAM_overwrite=false; export BOSUN_PARAM_overwrite
run_sh "$BIN/copy.sh" > "$OUT/copy-skip-all.json" 2> "$OUT/copy-skip-all.err"; check copy-skip-all 0 $?
grep -q 'Nothing to copy: every name already exists in the destination' "$OUT/copy-skip-all.json" || fail_now 'copy skip-all message'
grep -q '^DONE Nothing to copy' "$OUT/copy-skip-all.json" || fail_now 'copy skip-all DONE line'
[ -f "$ROOT/skip-copy/a" ] || fail_now 'copy skip-all removed the source'
BOSUN_PARAM_paths="$ROOT/skip-move/a"; export BOSUN_PARAM_paths
run_sh "$BIN/move.sh" > "$OUT/move-skip-all.json" 2> "$OUT/move-skip-all.err"; check move-skip-all 0 $?
grep -q 'Nothing to move: every name already exists in the destination' "$OUT/move-skip-all.json" || fail_now 'move skip-all message'
grep -q '^DONE Nothing to move' "$OUT/move-skip-all.json" || fail_now 'move skip-all DONE line'
[ -f "$ROOT/skip-move/a" ] || fail_now 'move skip-all removed the source'

# skip-some copies/moves the free name and reports one item
mkdir "$ROOT/skip-copy-some" "$ROOT/skip-move-some" "$ROOT/skip-dest" "$ROOT/skip-dest-move"
printf 'a\n' > "$ROOT/skip-copy-some/a"; printf 'b\n' > "$ROOT/skip-copy-some/b"
printf 'a\n' > "$ROOT/skip-move-some/a"; printf 'b\n' > "$ROOT/skip-move-some/b"
printf 'existing\n' > "$ROOT/skip-dest/a"; printf 'existing\n' > "$ROOT/skip-dest-move/a"
BOSUN_PARAM_paths="$ROOT/skip-copy-some/a
$ROOT/skip-copy-some/b"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/skip-dest"; export BOSUN_PARAM_to
run_sh "$BIN/copy.sh" > "$OUT/copy-skip-some.json" 2> "$OUT/copy-skip-some.err"; check copy-skip-some 0 $?
grep -q 'Copied 1 item' "$OUT/copy-skip-some.json" || fail_now 'copy skip-some message'
[ -f "$ROOT/skip-dest/b" ] || fail_now 'copy skip-some did not copy the free name'
BOSUN_PARAM_paths="$ROOT/skip-move-some/a
$ROOT/skip-move-some/b"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/skip-dest-move"; export BOSUN_PARAM_to
run_sh "$BIN/move.sh" > "$OUT/move-skip-some.json" 2> "$OUT/move-skip-some.err"; check move-skip-some 0 $?
grep -q 'Moved 1 item' "$OUT/move-skip-some.json" || fail_now 'move skip-some message'
[ -f "$ROOT/skip-dest-move/b" ] || fail_now 'move skip-some did not move the free name'
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail BOSUN_PARAM_conflict BOSUN_PARAM_overwrite

# A nested x/x destination contains the source. keepboth and skip must still work: only a real overwrite refuses a
# destination that contains the source.
mkdir -p "$ROOT/nested-copy/a/x/x"
printf 'keep\n' > "$ROOT/nested-copy/a/x/x/keep.txt"
BOSUN_PARAM_paths="$ROOT/nested-copy/a/x/x"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/nested-copy/a"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
BOSUN_PARAM_conflict=keepboth; export BOSUN_PARAM_conflict
BOSUN_PARAM_overwrite=false; export BOSUN_PARAM_overwrite
run_sh "$BIN/copy.sh" > "$OUT/copy-nested-keepboth.json" 2> "$OUT/copy-nested-keepboth.err"; check copy-nested-keepboth 0 $?
[ -f "$ROOT/nested-copy/a/x (1)/keep.txt" ] || fail_now 'copy nested keepboth did not choose a free name'
[ -f "$ROOT/nested-copy/a/x/x/keep.txt" ] || fail_now 'copy nested keepboth removed the source'

mkdir -p "$ROOT/nested-move/a/x/x"
printf 'keep\n' > "$ROOT/nested-move/a/x/x/keep.txt"
BOSUN_PARAM_paths="$ROOT/nested-move/a/x/x"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/nested-move/a"; export BOSUN_PARAM_to
run_sh "$BIN/move.sh" > "$OUT/move-nested-keepboth.json" 2> "$OUT/move-nested-keepboth.err"; check move-nested-keepboth 0 $?
[ ! -e "$ROOT/nested-move/a/x/x" ] || fail_now 'move nested keepboth left the source'
[ -f "$ROOT/nested-move/a/x (1)/keep.txt" ] || fail_now 'move nested keepboth did not choose a free name'

mkdir -p "$ROOT/nested-skip-copy/a/x/x"
printf 'keep\n' > "$ROOT/nested-skip-copy/a/x/x/keep.txt"
BOSUN_PARAM_paths="$ROOT/nested-skip-copy/a/x/x"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/nested-skip-copy/a"; export BOSUN_PARAM_to
BOSUN_PARAM_conflict=skip; export BOSUN_PARAM_conflict
run_sh "$BIN/copy.sh" > "$OUT/copy-nested-skip.json" 2> "$OUT/copy-nested-skip.err"; check copy-nested-skip 0 $?
grep -q 'Nothing to copy: every name already exists in the destination' "$OUT/copy-nested-skip.json" || fail_now 'copy nested skip message'
[ -f "$ROOT/nested-skip-copy/a/x/x/keep.txt" ] || fail_now 'copy nested skip removed the source'
[ ! -e "$ROOT/nested-skip-copy/a/x (1)" ] || fail_now 'copy nested skip created a copy'

mkdir -p "$ROOT/nested-skip-move/a/x/x"
printf 'keep\n' > "$ROOT/nested-skip-move/a/x/x/keep.txt"
BOSUN_PARAM_paths="$ROOT/nested-skip-move/a/x/x"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/nested-skip-move/a"; export BOSUN_PARAM_to
run_sh "$BIN/move.sh" > "$OUT/move-nested-skip.json" 2> "$OUT/move-nested-skip.err"; check move-nested-skip 0 $?
grep -q 'Nothing to move: every name already exists in the destination' "$OUT/move-nested-skip.json" || fail_now 'move nested skip message'
[ -f "$ROOT/nested-skip-move/a/x/x/keep.txt" ] || fail_now 'move nested skip removed the source'
[ ! -e "$ROOT/nested-skip-move/a/x (1)" ] || fail_now 'move nested skip moved the source'
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail BOSUN_PARAM_conflict BOSUN_PARAM_overwrite

# A hard link at the destination is only a refusal when that destination is really replaced.
mkdir "$ROOT/hard-copy-a" "$ROOT/hard-copy-b" "$ROOT/hard-move-a" "$ROOT/hard-move-b" "$ROOT/hard-exists-a" "$ROOT/hard-exists-b"
printf 'new\n' > "$ROOT/hard-copy-a/f"
ln "$ROOT/hard-copy-a/f" "$ROOT/hard-copy-b/f" || fail_now 'hard link for copy keepboth'
printf 'new\n' > "$ROOT/hard-move-a/f"
ln "$ROOT/hard-move-a/f" "$ROOT/hard-move-b/f" || fail_now 'hard link for move keepboth'
printf 'new\n' > "$ROOT/hard-exists-a/f"
ln "$ROOT/hard-exists-a/f" "$ROOT/hard-exists-b/f" || fail_now 'hard link for exists'
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
BOSUN_PARAM_conflict=keepboth; export BOSUN_PARAM_conflict
BOSUN_PARAM_overwrite=false; export BOSUN_PARAM_overwrite
BOSUN_PARAM_paths="$ROOT/hard-copy-a/f"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/hard-copy-b"; export BOSUN_PARAM_to
run_sh "$BIN/copy.sh" > "$OUT/copy-hardlink-keepboth.json" 2> "$OUT/copy-hardlink-keepboth.err"; check copy-hardlink-keepboth 0 $?
[ -f "$ROOT/hard-copy-a/f" ] || fail_now 'copy hardlink keepboth removed the source'
[ -f "$ROOT/hard-copy-b/f (1)" ] || fail_now 'copy hardlink keepboth did not choose a free name'
BOSUN_PARAM_paths="$ROOT/hard-move-a/f"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/hard-move-b"; export BOSUN_PARAM_to
run_sh "$BIN/move.sh" > "$OUT/move-hardlink-keepboth.json" 2> "$OUT/move-hardlink-keepboth.err"; check move-hardlink-keepboth 0 $?
[ ! -e "$ROOT/hard-move-a/f" ] || fail_now 'move hardlink keepboth left the source'
[ -f "$ROOT/hard-move-b/f (1)" ] || fail_now 'move hardlink keepboth did not choose a free name'
BOSUN_PARAM_conflict=; export BOSUN_PARAM_conflict
BOSUN_PARAM_paths="$ROOT/hard-exists-a/f"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/hard-exists-b"; export BOSUN_PARAM_to
run_sh "$BIN/copy.sh" > "$OUT/copy-hardlink-exists.json" 2> "$OUT/copy-hardlink-exists.err"; check copy-hardlink-exists 1 $?
grep -q '"error":"exists"' "$OUT/copy-hardlink-exists.json" || fail_now 'copy hardlink exists marker'
[ -f "$ROOT/hard-exists-a/f" ] || fail_now 'copy hardlink exists removed the source'
[ -f "$ROOT/hard-exists-b/f" ] || fail_now 'copy hardlink exists removed the destination'
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail BOSUN_PARAM_conflict BOSUN_PARAM_overwrite

# A failed copy with no old item keeps what was copied. A failed overwrite restores the old item and says so.
{
  head -n 1 "$PKG/scripts/copy.sh"
  cat "$PKG/scripts/lib/common.sh"
  cat <<'FAKE'
priv() {
  case "${1:-}" in
    cp)
      shift 3
      if [ "${BOSUN_TEST_COPY_PARTIAL_TREE:-}" = true ]; then
        command mkdir -p -- "$2" || return 1
        command cp -a -- "$1/one" "$2/one" || return 1
      else
        command cp -a -- "$1" "$2" || return 1
      fi
      return 1
      ;;
    *) "$@" ;;
  esac
}
FAKE
  tail -n +2 "$PKG/scripts/copy.sh"
} > "$BIN/copy-fail.sh" || fail_now 'compose copy-fail'
mkdir "$ROOT/fail-copy-a" "$ROOT/fail-copy-dest" "$ROOT/fail-copy-old-a" "$ROOT/fail-copy-old-b" "$ROOT/fail-tree-a" "$ROOT/fail-tree-dest"
printf 'new\n' > "$ROOT/fail-copy-a/f"
printf 'new\n' > "$ROOT/fail-copy-old-a/f"
printf 'old\n' > "$ROOT/fail-copy-old-b/f"
printf 'one\n' > "$ROOT/fail-tree-a/one"
printf 'two\n' > "$ROOT/fail-tree-a/two"
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
BOSUN_PARAM_conflict=; export BOSUN_PARAM_conflict
BOSUN_PARAM_overwrite=false; export BOSUN_PARAM_overwrite
BOSUN_PARAM_paths="$ROOT/fail-copy-a/f"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/fail-copy-dest"; export BOSUN_PARAM_to
run_sh "$BIN/copy-fail.sh" > "$OUT/copy-fail-kept.json" 2> "$OUT/copy-fail-kept.err"; check copy-fail-kept 1 $?
[ -f "$ROOT/fail-copy-dest/f" ] || fail_now 'a failed copy with no old item discarded the copy'
grep -q 'cannot copy' "$OUT/copy-fail-kept.err" || fail_now 'a failed copy with no old item did not report the error'
BOSUN_PARAM_paths="$ROOT/fail-tree-a"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/fail-tree-dest"; export BOSUN_PARAM_to
BOSUN_TEST_COPY_PARTIAL_TREE=true; export BOSUN_TEST_COPY_PARTIAL_TREE
run_sh "$BIN/copy-fail.sh" > "$OUT/copy-fail-tree.json" 2> "$OUT/copy-fail-tree.err"; check copy-fail-tree 1 $?
[ -f "$ROOT/fail-tree-dest/fail-tree-a/one" ] || fail_now 'a partial tree copy with no old item discarded the copied file'
[ ! -e "$ROOT/fail-tree-dest/fail-tree-a/two" ] || fail_now 'the partial tree copy fixture copied too much'
[ -f "$ROOT/fail-tree-a/two" ] || fail_now 'a partial tree copy removed the source'
unset BOSUN_TEST_COPY_PARTIAL_TREE
BOSUN_PARAM_paths="$ROOT/fail-copy-old-a/f"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/fail-copy-old-b"; export BOSUN_PARAM_to
BOSUN_PARAM_overwrite=true; export BOSUN_PARAM_overwrite
run_sh "$BIN/copy-fail.sh" > "$OUT/copy-fail-restored.json" 2> "$OUT/copy-fail-restored.err"; check copy-fail-restored 1 $?
[ "$(cat "$ROOT/fail-copy-old-b/f")" = old ] || fail_now 'a failed overwrite did not restore the old item'
grep -q 'old item was restored' "$OUT/copy-fail-restored.err" || fail_now 'a failed overwrite did not say the old item was restored'
[ -z "$(ls -A "$ROOT/fail-copy-old-b" | grep '^\.bosun-replace\.')" ] || fail_now 'a failed overwrite left an aside copy'
unset BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_jail BOSUN_PARAM_conflict BOSUN_PARAM_overwrite

# upload, then download the uploaded bytes
printf 'uploaded body\n' > "$OUT/upload.body"
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="uploaded.txt"; export BOSUN_PARAM_name
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/upload.sh" < "$OUT/upload.body" > "$OUT/upload.json" 2> "$OUT/upload.err"; check upload 0 $?
upload_mode=$(stat -c '%a' "$ROOT/uploaded.txt" 2>/dev/null || stat -f '%Lp' "$ROOT/uploaded.txt")
umask_now=$(umask)
expected_mode=$(printf '%03o' $(( 0666 & ~0$umask_now )))
[ "$upload_mode" = "$expected_mode" ] || fail_now "new upload mode $upload_mode, wanted $expected_mode"
# a new file follows the umask, not mktemp's 600
BOSUN_PARAM_name=upload-umask.txt; export BOSUN_PARAM_name
(umask 0027; printf 'umask body\n' | run_sh "$BIN/upload.sh") > "$OUT/upload-umask.json" 2> "$OUT/upload-umask.err"
check upload-umask 0 $?
umask_mode=$(stat -c '%a' "$ROOT/upload-umask.txt" 2>/dev/null || stat -f '%Lp' "$ROOT/upload-umask.txt")
[ "$umask_mode" = 640 ] || fail_now "upload under umask 0027 got mode $umask_mode, wanted 640"
# an overwritten file keeps its old mode
BOSUN_PARAM_name=uploaded.txt; export BOSUN_PARAM_name
chmod 640 "$ROOT/uploaded.txt"
BOSUN_PARAM_overwrite=true; export BOSUN_PARAM_overwrite
run_sh "$BIN/upload.sh" < "$OUT/upload.body" > "$OUT/upload-overwrite.json" 2> "$OUT/upload-overwrite.err"; check upload-overwrite 0 $?
overwrite_mode=$(stat -c '%a' "$ROOT/uploaded.txt" 2>/dev/null || stat -f '%Lp' "$ROOT/uploaded.txt")
[ "$overwrite_mode" = 640 ] || fail_now "overwrite changed the mode to $overwrite_mode"
BOSUN_PARAM_name=uploaded.txt; export BOSUN_PARAM_name
BOSUN_PARAM_overwrite=false; export BOSUN_PARAM_overwrite
run_sh "$BIN/upload.sh" < "$OUT/upload.body" > "$OUT/upload-conflict.json" 2> "$OUT/upload-conflict.err"; check upload-conflict 17 $?
grep -q '"error":"exists"' "$OUT/upload-conflict.json" || fail_now 'upload conflict did not print the exists marker'
unset BOSUN_PARAM_overwrite BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_jail

BOSUN_PARAM_path="$ROOT/uploaded.txt"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/download.sh" > "$OUT/download.bin" 2> "$OUT/download.err"; check download 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# write with the SHA-256 read returned, then refuse a stale hash
chmod 640 "$ROOT/renamed"
expected=$(hash_of "$ROOT/renamed")
BOSUN_PARAM_path="$ROOT/renamed"; export BOSUN_PARAM_path
BOSUN_PARAM_content="edited text"; export BOSUN_PARAM_content
BOSUN_PARAM_expected_sha256="$expected"; export BOSUN_PARAM_expected_sha256
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/write.sh" > "$OUT/write.json" 2> "$OUT/write.err"; check write 0 $?
[ "$(stat -c '%a' "$ROOT/renamed" 2>/dev/null || stat -f '%Lp' "$ROOT/renamed")" = 640 ] || fail_now 'write did not keep mode'
unset BOSUN_PARAM_path BOSUN_PARAM_content BOSUN_PARAM_expected_sha256 BOSUN_PARAM_jail

BOSUN_PARAM_path="$ROOT/renamed"; export BOSUN_PARAM_path
BOSUN_PARAM_content="stale"; export BOSUN_PARAM_content
BOSUN_PARAM_expected_sha256="0000000000000000000000000000000000000000000000000000000000000000"; export BOSUN_PARAM_expected_sha256
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/write.sh" > "$OUT/write-stale.json" 2> "$OUT/write-stale.err"; check write-stale 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_content BOSUN_PARAM_expected_sha256 BOSUN_PARAM_jail

# create a new file only with an empty expected hash; refuse to create over an existing file
BOSUN_PARAM_path="$ROOT/new-file"; export BOSUN_PARAM_path
BOSUN_PARAM_content="new"; export BOSUN_PARAM_content
BOSUN_PARAM_expected_sha256=""; export BOSUN_PARAM_expected_sha256
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/write.sh" > "$OUT/write-new.json" 2> "$OUT/write-new.err"; check write-new 0 $?
run_sh "$BIN/write.sh" > "$OUT/write-new-exists.json" 2> "$OUT/write-new-exists.err"; check write-new-exists 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_content BOSUN_PARAM_expected_sha256 BOSUN_PARAM_jail

# chmod
BOSUN_PARAM_path="$ROOT/renamed"; export BOSUN_PARAM_path
BOSUN_PARAM_mode=600; export BOSUN_PARAM_mode
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/chmod.sh" > "$OUT/chmod.json" 2> "$OUT/chmod.err"; check chmod 0 $?
grep -q '^DONE Changed mode' "$OUT/chmod.json" || fail_now 'chmod DONE line'
unset BOSUN_PARAM_path BOSUN_PARAM_mode BOSUN_PARAM_jail

# a cancelled archive can leave a temp name; the next archive/list reaps an old one owned by us
mkdir -p "$ROOT"
: > "$ROOT/.bosun-archive.STALE1"
touch -t 202001010000 "$ROOT/.bosun-archive.STALE1"
# archive create, list, extract
BOSUN_PARAM_paths="$ROOT/renamed"; export BOSUN_PARAM_paths
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="bundle"; export BOSUN_PARAM_name
BOSUN_PARAM_format="tar.gz"; export BOSUN_PARAM_format
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/archive_create.sh" > "$OUT/archive.json" 2> "$OUT/archive.err"; check archive-create 0 $?
grep -q '^DONE Created archive' "$OUT/archive.json" || fail_now 'archive-create DONE line'
[ -f "$ROOT/bundle.tar.gz" ] || fail_now 'archive-create did not write bundle.tar.gz'
[ ! -e "$ROOT/.bosun-archive.STALE1" ] || fail_now 'archive-create did not reap a stale temp file'
# a name that already ends in .tgz is a tar.gz, not sub.tgz.tar.gz
BOSUN_PARAM_name="bundle.tgz"; export BOSUN_PARAM_name
run_sh "$BIN/archive_create.sh" > "$OUT/archive-tgz.json" 2> "$OUT/archive-tgz.err"; check archive-tgz 0 $?
[ -f "$ROOT/bundle.tgz" ] || fail_now 'archive-tgz did not write bundle.tgz'
[ ! -e "$ROOT/bundle.tgz.tar.gz" ] || fail_now 'archive-tgz appended .tar.gz to .tgz'
# a created archive follows 0666 & ~umask, not mktemp's 600
umask_now=$(umask)
archive_mode=$(stat -c '%a' "$ROOT/bundle.tgz" 2>/dev/null || stat -f '%Lp' "$ROOT/bundle.tgz")
archive_expected=$(printf '%03o' $(( 0666 & ~0$umask_now )))
[ "$archive_mode" = "$archive_expected" ] || fail_now "archive mode $archive_mode, wanted $archive_expected"
grep -q 'Created archive bundle.tgz' "$OUT/archive-tgz.json" || fail_now 'archive message'
unset BOSUN_PARAM_paths BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_format BOSUN_PARAM_jail

# a zip archive is really created by Info-ZIP and lists its member (skipped when zip is not installed). Info-ZIP 3.0
# refuses to update the empty file mktemp makes ("Zip file structure invalid"), so this is the case that catches it.
if command -v zip >/dev/null 2>&1; then
  BOSUN_PARAM_paths="$ROOT/renamed"; export BOSUN_PARAM_paths
  BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
  BOSUN_PARAM_name="zipbundle"; export BOSUN_PARAM_name
  BOSUN_PARAM_format="zip"; export BOSUN_PARAM_format
  BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
  run_sh "$BIN/archive_create.sh" > "$OUT/archive-zip.json" 2> "$OUT/archive-zip.err"; check archive-zip 0 $?
  grep -q '^DONE Created archive zipbundle.zip' "$OUT/archive-zip.json" || fail_now 'archive-zip DONE line'
  [ -f "$ROOT/zipbundle.zip" ] || fail_now 'archive-zip did not write zipbundle.zip'
  zip -T "$ROOT/zipbundle.zip" >/dev/null 2>&1 || fail_now 'archive-zip wrote a zip Info-ZIP cannot read back'
  # no temporary folder is left behind in the destination
  left=
  for d in "$ROOT"/.bosun-archive.??????; do [ -e "$d" ] && left=$d; done
  [ -z "$left" ] || fail_now "archive-zip left its private temporary folder behind ($left)"
  if command -v unzip >/dev/null 2>&1; then
    BOSUN_PARAM_path="$ROOT/zipbundle.zip"; export BOSUN_PARAM_path
    run_sh "$BIN/archive_list.sh" > "$OUT/archive-zip-list.json" 2> "$OUT/archive-zip-list.err"; check archive-zip-list 0 $?
    grep -q 'renamed' "$OUT/archive-zip-list.json" || fail_now 'archive-zip-list did not list the member'
    unset BOSUN_PARAM_path
  else
    printf 'SKIP archive-zip-list: unzip is not installed\n'
  fi
  unset BOSUN_PARAM_paths BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_format BOSUN_PARAM_jail
else
  printf 'SKIP archive-zip: zip is not installed\n'
fi

# one item with a newline in its name goes through the single `path` parameter
printf 'archive single\n' > "$ROOT/archive
single"
BOSUN_PARAM_path="$ROOT/archive
single"; export BOSUN_PARAM_path
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="single"; export BOSUN_PARAM_name
BOSUN_PARAM_format="tar"; export BOSUN_PARAM_format
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/archive_create.sh" > "$OUT/archive-single.json" 2> "$OUT/archive-single.err"; check archive-single 0 $?
[ -f "$ROOT/single.tar" ] || fail_now 'archive-single did not write single.tar'
unset BOSUN_PARAM_path BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_format BOSUN_PARAM_jail

mkdir "$ROOT/unpack"
BOSUN_PARAM_path="$ROOT/bundle.tar.gz"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/archive_list.sh" > "$OUT/archive-list.json" 2> "$OUT/archive-list.err"; check archive-list 0 $?
: > "$ROOT/.bosun-upload.STALE1"
touch -t 202001010000 "$ROOT/.bosun-upload.STALE1"
BOSUN_PARAM_path="$ROOT"; export BOSUN_PARAM_path
: > "$ROOT/.bosun-upload.FRESH1"
: > "$ROOT/.bosun-upload.USERFILE"
run_sh "$BIN/list.sh" > "$OUT/list-reap.json" 2> "$OUT/list-reap.err"; check list-reap 0 $?
[ ! -e "$ROOT/.bosun-upload.STALE1" ] || fail_now 'list did not reap a stale upload temp file'
[ -e "$ROOT/.bosun-upload.FRESH1" ] || fail_now 'list reaped a fresh temp file'
[ -e "$ROOT/.bosun-upload.USERFILE" ] || fail_now 'list reaped a name that is not ours'
rm -f "$ROOT/.bosun-upload.FRESH1" "$ROOT/.bosun-upload.USERFILE"
BOSUN_PARAM_path="$ROOT/bundle.tar.gz"; export BOSUN_PARAM_path
BOSUN_PARAM_to="$ROOT/unpack"; export BOSUN_PARAM_to
run_sh "$BIN/archive_extract.sh" > "$OUT/archive-extract.json" 2> "$OUT/archive-extract.err"; check archive-extract 0 $?
grep -q '^DONE Extracted to' "$OUT/archive-extract.json" || fail_now 'archive-extract DONE line'
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail

# search and du
BOSUN_PARAM_path="$ROOT"; export BOSUN_PARAM_path
BOSUN_PARAM_query="renamed"; export BOSUN_PARAM_query
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/search.sh" > "$OUT/search.json" 2> "$OUT/search.err"; check search 0 $?
"$NODE" "$HERE/helpers.js" ok-json "$OUT/search.json" || fail_now 'search JSON/message'
BOSUN_PARAM_limit=50; export BOSUN_PARAM_limit
run_sh "$BIN/du.sh" > "$OUT/du.json" 2> "$OUT/du.err"; check du 0 $?
"$NODE" "$HERE/helpers.js" ok-json "$OUT/du.json" || fail_now 'du JSON/message'
unset BOSUN_PARAM_path BOSUN_PARAM_query BOSUN_PARAM_limit BOSUN_PARAM_jail

# jail: a path outside the allowed folder is refused
BOSUN_PARAM_path=/etc/passwd; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/list.sh" > "$OUT/jail.json" 2> "$OUT/jail.err"; check jail 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_jail


# a symlink inside the jail that points outside must not be followed
ln -s /etc "$ROOT/escape"
BOSUN_PARAM_path="$ROOT/escape/passwd"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/list.sh" > "$OUT/jail-link.json" 2> "$OUT/jail-link.err"; check jail-link 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# an archive member that walks out of the destination is refused before extraction
mkdir "$ROOT/evil-unpack"
BOSUN_PARAM_path="$ROOT/evil.tar"; export BOSUN_PARAM_path
BOSUN_PARAM_to="$ROOT/evil-unpack"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/archive_extract.sh" > "$OUT/extract-evil.json" 2> "$OUT/extract-evil.err"; check extract-evil 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail


# --- regression tests for destructive symlink handling and the jail guards ---
mkdir -p "$ROOT/real"
printf 'important\n' > "$ROOT/real/important.txt"
ln -s real "$ROOT/linkdir"
ln -s real/important.txt "$ROOT/linkfile"
BOSUN_PARAM_paths="$ROOT/linkdir"; export BOSUN_PARAM_paths
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete.sh" > "$OUT/delete-linkdir.json" 2> "$OUT/delete-linkdir.err"; check delete-linkdir 0 $?
if [ -L "$ROOT/linkdir" ] || [ ! -f "$ROOT/real/important.txt" ]; then fail_now 'deleting a symlink followed it'; fi
BOSUN_PARAM_paths="$ROOT/linkfile"; export BOSUN_PARAM_paths
run_sh "$BIN/delete.sh" > "$OUT/delete-linkfile.json" 2> "$OUT/delete-linkfile.err"; check delete-linkfile 0 $?
if [ -L "$ROOT/linkfile" ] || [ ! -f "$ROOT/real/important.txt" ]; then fail_now 'deleting a file symlink followed it'; fi
unset BOSUN_PARAM_paths BOSUN_PARAM_jail

# the jail root, an ancestor of it, and / are refused
BOSUN_PARAM_paths="$ROOT"; export BOSUN_PARAM_paths
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete.sh" > "$OUT/delete-root.json" 2> "$OUT/delete-root.err"; check delete-root 1 $?
BOSUN_PARAM_paths=/; export BOSUN_PARAM_paths
run_sh "$BIN/delete.sh" > "$OUT/delete-slash.json" 2> "$OUT/delete-slash.err"; check delete-slash 1 $?
BOSUN_PARAM_paths="$(dirname -- "$ROOT")"; export BOSUN_PARAM_paths
run_sh "$BIN/delete.sh" > "$OUT/delete-ancestor.json" 2> "$OUT/delete-ancestor.err"; check delete-ancestor 1 $?
unset BOSUN_PARAM_paths BOSUN_PARAM_jail

# rename, copy and move keep a symlink a link; chmod refuses a symlink
ln -s real/important.txt "$ROOT/renamelink"
BOSUN_PARAM_path="$ROOT/renamelink"; export BOSUN_PARAM_path
BOSUN_PARAM_to="renamelink2"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/rename.sh" > "$OUT/rename-link.json" 2> "$OUT/rename-link.err"; check rename-link 0 $?
[ -L "$ROOT/renamelink2" ] || fail_now 'rename did not keep the symlink'
BOSUN_PARAM_paths="$ROOT/renamelink2"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/sub"; export BOSUN_PARAM_to
run_sh "$BIN/copy.sh" > "$OUT/copy-link.json" 2> "$OUT/copy-link.err"; check copy-link 0 $?
[ -L "$ROOT/sub/renamelink2" ] || fail_now 'copy did not copy the symlink'
BOSUN_PARAM_to="$ROOT/unpack"; export BOSUN_PARAM_to
run_sh "$BIN/move.sh" > "$OUT/move-link.json" 2> "$OUT/move-link.err"; check move-link 0 $?
[ -L "$ROOT/unpack/renamelink2" ] || fail_now 'move did not keep the symlink'
BOSUN_PARAM_path="$ROOT/renamelink2"; export BOSUN_PARAM_path
BOSUN_PARAM_mode=600; export BOSUN_PARAM_mode
run_sh "$BIN/chmod.sh" > "$OUT/chmod-link.json" 2> "$OUT/chmod-link.err"; check chmod-link 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_mode BOSUN_PARAM_jail

# upload refuses a destination symlink, and a cut stream leaves no temp file or destination
printf 'target\n' > "$ROOT/upload-target"
ln -s upload-target "$ROOT/upload-link"
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="upload-link"; export BOSUN_PARAM_name
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
printf 'new\n' | run_sh "$BIN/upload.sh" > "$OUT/upload-link.json" 2> "$OUT/upload-link.err"; check upload-link 1 $?
[ "$(cat "$ROOT/upload-target")" = target ] || fail_now 'upload followed a destination symlink'
unset BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_jail

# read detects NUL/binary and reports the whole-file SHA-256
printf 'a\000b' > "$ROOT/nul.bin"
BOSUN_PARAM_path="$ROOT/nul.bin"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/read.sh" > "$OUT/read-nul.json" 2> "$OUT/read-nul.err"; check read-nul 0 $?
"$NODE" "$HERE/helpers.js" read-nul "$OUT/read-nul.json" || fail_now 'read did not report NUL as binary'

unset BOSUN_PARAM_path BOSUN_PARAM_jail

# write preserves trailing newline, no trailing newline and CRLF exactly
"$NODE" "$HERE/helpers.js" write-cases "$BIN/write.sh" "$ROOT" "$SH" || fail_now 'write preservation/conflict tests'


# mkdir, touch, info, chown and chgrp
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="made-dir"; export BOSUN_PARAM_name
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/mkdir.sh" > "$OUT/mkdir.json" 2> "$OUT/mkdir.err"; check mkdir 0 $?
BOSUN_PARAM_name="made-file"; export BOSUN_PARAM_name
run_sh "$BIN/touch.sh" > "$OUT/touch.json" 2> "$OUT/touch.err"; check touch 0 $?
run_sh "$BIN/info.sh" > "$OUT/info.json" 2> "$OUT/info.err"; check info 0 $?
BOSUN_PARAM_path="$ROOT/made-file"; export BOSUN_PARAM_path
BOSUN_PARAM_owner="$(id -un)"; export BOSUN_PARAM_owner
BOSUN_PARAM_group="$(id -gn)"; export BOSUN_PARAM_group
run_sh "$BIN/chown.sh" > "$OUT/chown.json" 2> "$OUT/chown.err"; check chown 0 $?
grep -q '^DONE Changed owner' "$OUT/chown.json" || fail_now 'chown DONE line'
BOSUN_PARAM_group="$(id -gn)"; export BOSUN_PARAM_group
run_sh "$BIN/chgrp.sh" > "$OUT/chgrp.json" 2> "$OUT/chgrp.err"; check chgrp 0 $?
grep -q '^DONE Changed group' "$OUT/chgrp.json" || fail_now 'chgrp DONE line'
[ -d "$ROOT/made-dir" ] || fail_now 'mkdir did not create the folder'
[ -f "$ROOT/made-file" ] || fail_now 'touch did not create the file'
"$NODE" "$HERE/helpers.js" ok-json "$OUT/chown.json" "$OUT/chgrp.json" || fail_now 'chown/chgrp result'

unset BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_path BOSUN_PARAM_owner BOSUN_PARAM_group BOSUN_PARAM_jail

# a body that ends before the declared size is refused: nothing is saved and no temporary file stays
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="short-upload"; export BOSUN_PARAM_name
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
BOSUN_PARAM_expected_bytes=100; export BOSUN_PARAM_expected_bytes
printf 'only a few bytes' | run_sh "$BIN/upload.sh" > "$OUT/upload-short.json" 2> "$OUT/upload-short.err"; ucode=$?
[ "$ucode" -ne 0 ] || fail_now 'a short upload reported success'
[ ! -e "$ROOT/short-upload" ] || fail_now 'a short upload was saved'
grep -q 'incomplete' "$OUT/upload-short.json" || fail_now 'a short upload gave no "incomplete" message'
set -- "$ROOT"/.bosun-upload.??????; [ "$1" = "$ROOT/.bosun-upload.??????" ] || fail_now 'a short upload left a temp file'
# the exact size is accepted
BOSUN_PARAM_name="exact-upload"; export BOSUN_PARAM_name
BOSUN_PARAM_expected_bytes=16; export BOSUN_PARAM_expected_bytes
printf 'only a few bytes' | run_sh "$BIN/upload.sh" > "$OUT/upload-exact.json" 2> "$OUT/upload-exact.err"; check upload-exact 0 $?
[ -f "$ROOT/exact-upload" ] || fail_now 'an upload of the declared size was not saved'
unset BOSUN_PARAM_expected_bytes BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_jail

# an upload cut mid-stream leaves neither a destination nor a temporary file
mkfifo "$ROOT/upload-fifo"
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="partial-upload"; export BOSUN_PARAM_name
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
# Start the shell as the background job itself, not through run_sh: a function call is a subshell, so $! would be the
# subshell, TERM would kill only it, and upload.sh would keep running, see EOF and finish the upload after wait returned.
# shellcheck disable=SC2086
$SH "$BIN/upload.sh" < "$ROOT/upload-fifo" > "$OUT/upload-cut.json" 2> "$OUT/upload-cut.err" & upid=$!
exec 8>"$ROOT/upload-fifo"
printf 'partial body' >&8
sleep 0.2
# Kill the shell itself: its TERM trap removes the temporary file. BusyBox ps has no --ppid, so do not look for cat.
kill -TERM "$upid" 2>/dev/null
exec 8>&-
wait "$upid" 2>/dev/null; ucode=$?
[ "$ucode" -ne 0 ] || fail_now 'cut upload reported success'
[ ! -e "$ROOT/partial-upload" ] || fail_now 'cut upload left the destination'
set -- "$ROOT"/.bosun-upload-*; [ "$1" = "$ROOT/.bosun-upload-*" ] || fail_now 'cut upload left a temp file'
unset BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_jail

# search filters: an empty query lists all, kind and size narrow it, a future mtime finds nothing
BOSUN_PARAM_path="$ROOT"; export BOSUN_PARAM_path
BOSUN_PARAM_query=""; export BOSUN_PARAM_query
BOSUN_PARAM_kind="file"; export BOSUN_PARAM_kind
BOSUN_PARAM_min_size=1; export BOSUN_PARAM_min_size
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/search.sh" > "$OUT/search-filter.json" 2> "$OUT/search-filter.err"; check search-filter 0 $?
"$NODE" "$HERE/helpers.js" search "$OUT/search-filter.json" filter || fail_now 'search kind/size filter'

BOSUN_PARAM_modified_since=9999999999; export BOSUN_PARAM_modified_since
run_sh "$BIN/search.sh" > "$OUT/search-future.json" 2> "$OUT/search-future.err"; check search-future 0 $?
"$NODE" "$HERE/helpers.js" search "$OUT/search-future.json" empty || fail_now 'search mtime filter'

unset BOSUN_PARAM_path BOSUN_PARAM_query BOSUN_PARAM_kind BOSUN_PARAM_min_size BOSUN_PARAM_modified_since BOSUN_PARAM_jail

# download-archive streams a tar.gz without a temporary file, including a hostile space name
BOSUN_PARAM_paths="$ROOT/sub/renamed
$ROOT/sub/space name"; export BOSUN_PARAM_paths
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/download_archive.sh" > "$OUT/download-archive.bin" 2> "$OUT/download-archive.err"; check download-archive 0 $?
"$NODE" "$HERE/helpers.js" archive-stream "$OUT/download-archive.bin" || fail_now 'download archive header/body'

unset BOSUN_PARAM_paths BOSUN_PARAM_jail

# and the single path form of download-archive
BOSUN_PARAM_path="$ROOT/archive
single"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/download_archive.sh" > "$OUT/download-archive-single.bin" 2> "$OUT/download-archive-single.err"; check download-archive-single 0 $?
"$NODE" "$HERE/helpers.js" archive-stream "$OUT/download-archive-single.bin" "archive
single" || fail_now 'download archive single header/body'
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# a cancelled archive removes its temporary file at once (TERM trap), and a later listing removes a temp left by a
# job whose pid is gone. The fake tar keeps the archive running long enough to cancel it. BusyBox always runs its
# built-in tar applet, even with a fake tar first in PATH, so this fake-process test is for the system shell only.
mkdir -p "$ROOT/home"
if ! is_busybox; then
mkdir -p "$ROOT/fakebin"
cat > "$ROOT/fakebin/tar" <<'EOF'
#!/bin/sh
trap 'exit 143' HUP INT TERM
sleep 2
exit 0
EOF
chmod +x "$ROOT/fakebin/tar"
old_path=$PATH
PATH="$ROOT/fakebin:$PATH"; export PATH
cancel_job=11111111-1111-4111-8111-111111111111
BOSUN_JOB_ID=$cancel_job; export BOSUN_JOB_ID
printf 'cancel me\n' > "$ROOT/cancel-me.txt"
BOSUN_PARAM_path="$ROOT/cancel-me.txt"; export BOSUN_PARAM_path
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="cancelled-archive"; export BOSUN_PARAM_name
BOSUN_PARAM_format=tar; export BOSUN_PARAM_format
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/archive_create.sh" > "$OUT/archive-cancel.json" 2> "$OUT/archive-cancel.err" & apid=$!
n=0
while [ "$n" -lt 100 ]; do
  set -- "$ROOT"/.bosun-archive."$cancel_job".??????
  [ -e "$1" ] && break
  n=$((n + 1)); sleep 0.05
done
set -- "$ROOT"/.bosun-archive."$cancel_job".??????
[ -e "$1" ] || fail_now 'archive-cancel did not create a temporary file'
kill -TERM "$apid" 2>/dev/null
wait "$apid" 2>/dev/null || true
n=0
while [ "$n" -lt 60 ]; do
  set -- "$ROOT"/.bosun-archive.*
  [ "$1" = "$ROOT/.bosun-archive.*" ] && break
  n=$((n + 1)); sleep 0.1
done
set -- "$ROOT"/.bosun-archive.*
[ "$1" = "$ROOT/.bosun-archive.*" ] || fail_now 'cancelled archive left a temporary file'
unset BOSUN_JOB_ID BOSUN_PARAM_path BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_format BOSUN_PARAM_jail
PATH=$old_path; export PATH
rm -rf "$ROOT/fakebin"
fi

# a temp whose job pid is dead is removed by list; a live job's temp is kept.
live_job=22222222-2222-4222-8222-222222222222
dead_job=33333333-3333-4333-8333-333333333333
printf '%s
' "$$" > "$ROOT/home/.bosun-job-$live_job.pid"
printf '999999
' > "$ROOT/home/.bosun-job-$dead_job.pid"
: > "$ROOT/.bosun-archive.$live_job.ABC123"
: > "$ROOT/.bosun-archive.$dead_job.DEF456"
: > "$ROOT/.bosun-upload.$live_job.ABC123"
: > "$ROOT/.bosun-upload.$dead_job.DEF456"
old_home=$HOME
HOME="$ROOT/home"; export HOME
BOSUN_PARAM_path="$ROOT"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/list.sh" > "$OUT/list-job-reap.json" 2> "$OUT/list-job-reap.err"; check list-job-reap 0 $?
[ -e "$ROOT/.bosun-archive.$live_job.ABC123" ] || fail_now 'list reaped a running job temp'
[ ! -e "$ROOT/.bosun-archive.$dead_job.DEF456" ] || fail_now 'list kept a dead job temp'
[ -e "$ROOT/.bosun-upload.$live_job.ABC123" ] || fail_now 'list reaped a running upload temp'
[ ! -e "$ROOT/.bosun-upload.$dead_job.DEF456" ] || fail_now 'list kept a dead upload temp'
unset BOSUN_PARAM_path BOSUN_PARAM_jail
HOME=$old_home; export HOME
rm -f "$ROOT/.bosun-archive.$live_job.ABC123" "$ROOT/.bosun-upload.$live_job.ABC123" "$ROOT/home/.bosun-job-$live_job.pid" "$ROOT/home/.bosun-job-$dead_job.pid"

# --- ownership apply step (apply_ownership.sh) -------------------------------------------------------------
# A stub sudo records every chown/chmod. It simulates a successful chown for the current account and for the
# Unraid preset (a normal user cannot chown, and the CI image may run as root); a missing user fails like chown.
mkdir -p "$ROOT/fakebin"
cat > "$ROOT/fakebin/sudo" <<'EOS'
#!/bin/sh
[ "${1:-}" = "-n" ] && shift
case "${1:-}" in
  true) exit 0 ;;
  chown)
    shift
    while [ "$#" -gt 0 ]; do case "$1" in -h|--) shift ;; *) break ;; esac; done
    spec=$1; shift
    printf 'chown %s %s\n' "$spec" "$*" >> "$BOSUN_TEST_SUDO_LOG"
    case "$spec" in nobody:users|nobody|:users) exit 0 ;; esac
    user=${spec%%:*}
    grp=
    case "$spec" in *:*) grp=${spec#*:} ;; esac
    if [ -n "$user" ] && ! id -u "$user" >/dev/null 2>&1; then
      printf "chown: invalid user: '%s'\n" "$spec" >&2
      exit 1
    fi
    if [ -n "$grp" ]; then
      if command -v getent >/dev/null 2>&1; then
        getent group "$grp" >/dev/null 2>&1 || { printf "chown: invalid group: '%s'\n" "$spec" >&2; exit 1; }
      else
        grep -q "^$grp:" /etc/group 2>/dev/null || { printf "chown: invalid group: '%s'\n" "$spec" >&2; exit 1; }
      fi
    fi
    exit 0 ;;
  chmod)
    shift
    [ "${1:-}" = "--" ] && shift
    printf 'chmod %s\n' "$*" >> "$BOSUN_TEST_SUDO_LOG"
    chmod "$@" ;;
  chgrp)
    shift
    [ "${1:-}" = "--" ] && shift
    printf 'chgrp %s\n' "$*" >> "$BOSUN_TEST_SUDO_LOG"
    chgrp "$@" ;;
  *) "$@" ;;
esac
EOS
chmod +x "$ROOT/fakebin/sudo"
b64_path() { "$NODE" -e 'process.stdout.write(Buffer.from(process.argv[1], "utf8").toString("base64"))' "$1"; }
me=$(id -un)
grp=$(id -gn)
old_path=$PATH
PATH="$ROOT/fakebin:$PATH"; export PATH
BOSUN_TEST_SUDO_LOG="$ROOT/sudo.log"; export BOSUN_TEST_SUDO_LOG
: > "$BOSUN_TEST_SUDO_LOG"

# custom: files get fileMode, folders dirMode, and a whole tree is covered
mkdir -p "$ROOT/own/tree/sub"
printf 'a\n' > "$ROOT/own/tree/a.txt"
printf 'b\n' > "$ROOT/own/tree/sub/b.txt"
chmod 600 "$ROOT/own/tree/a.txt" "$ROOT/own/tree/sub/b.txt"
chmod 700 "$ROOT/own/tree" "$ROOT/own/tree/sub"
BOSUN_AS=service; export BOSUN_AS
BOSUN_PARAM_ownershipMode=custom; export BOSUN_PARAM_ownershipMode
BOSUN_PARAM_ownerUser="$me"; export BOSUN_PARAM_ownerUser
BOSUN_PARAM_ownerGroup="$grp"; export BOSUN_PARAM_ownerGroup
BOSUN_PARAM_fileMode=0640; export BOSUN_PARAM_fileMode
BOSUN_PARAM_dirMode=0750; export BOSUN_PARAM_dirMode
BOSUN_PARAM_wrote_as=shell; export BOSUN_PARAM_wrote_as
BOSUN_PARAM_write_user="$me"; export BOSUN_PARAM_write_user
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/tree")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-custom.json" 2> "$OUT/own-custom.err"; check own-custom 0 $?
"$NODE" "$HERE/helpers.js" check-apply "$OUT/own-custom.json" '{"applied":true,"owner":"'"$me"'","group":"'"$grp"'","file_mode":"0640","dir_mode":"0750","files":2,"dirs":2,"changed":4}' || fail_now 'own-custom result'
[ "$(stat -c '%a' "$ROOT/own/tree/a.txt" 2>/dev/null || stat -f '%Lp' "$ROOT/own/tree/a.txt")" = 640 ] || fail_now 'own-custom file mode'
[ "$(stat -c '%a' "$ROOT/own/tree/sub" 2>/dev/null || stat -f '%Lp' "$ROOT/own/tree/sub")" = 750 ] || fail_now 'own-custom dir mode'
grep -Fq "chown $me:$grp $ROOT/own/tree/a.txt" "$BOSUN_TEST_SUDO_LOG" || fail_now 'own-custom chown log'
grep -Fq "chmod 0640 $ROOT/own/tree/a.txt" "$BOSUN_TEST_SUDO_LOG" || fail_now 'own-custom chmod log'

# auto on Unraid: the nobody:users preset with 0666/0777
printf 'auto\n' > "$ROOT/own/auto.txt"; chmod 600 "$ROOT/own/auto.txt"
printf '7.4.1\n' > "$ROOT/fake-unraid-version"
BOSUN_UNRAID_VERSION_FILE="$ROOT/fake-unraid-version"; export BOSUN_UNRAID_VERSION_FILE
BOSUN_PARAM_ownershipMode=auto; export BOSUN_PARAM_ownershipMode
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/auto.txt")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-auto.json" 2> "$OUT/own-auto.err"; check own-auto 0 $?
"$NODE" "$HERE/helpers.js" check-apply "$OUT/own-auto.json" '{"applied":true,"owner":"nobody","group":"users","file_mode":"0666","dir_mode":"0777","files":1,"dirs":0}' || fail_now 'own-auto result'
[ "$(stat -c '%a' "$ROOT/own/auto.txt" 2>/dev/null || stat -f '%Lp' "$ROOT/own/auto.txt")" = 666 ] || fail_now 'own-auto file mode'
grep -Fq "chown nobody:users $ROOT/own/auto.txt" "$BOSUN_TEST_SUDO_LOG" || fail_now 'own-auto chown log'

# auto off Unraid changes nothing
printf 'linux\n' > "$ROOT/own/linux.txt"
unset BOSUN_UNRAID_VERSION_FILE
before=$(wc -l < "$BOSUN_TEST_SUDO_LOG" | tr -d ' ')
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/linux.txt")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-auto-linux.json" 2> "$OUT/own-auto-linux.err"; check own-auto-linux 0 $?
"$NODE" "$HERE/helpers.js" check-apply "$OUT/own-auto-linux.json" '{"skipped":true}' || fail_now 'own-auto-linux result'
after=$(wc -l < "$BOSUN_TEST_SUDO_LOG" | tr -d ' ')
[ "$before" = "$after" ] || fail_now 'own-auto-linux changed something'

# off changes nothing anywhere
printf 'off\n' > "$ROOT/own/off.txt"
BOSUN_PARAM_ownershipMode=off; export BOSUN_PARAM_ownershipMode
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/off.txt")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-off.json" 2> "$OUT/own-off.err"; check own-off 0 $?
"$NODE" "$HERE/helpers.js" check-apply "$OUT/own-off.json" '{"skipped":true}' || fail_now 'own-off result'

# a symlink is skipped, its target is changed
ln -s a.txt "$ROOT/own/tree/link"
BOSUN_PARAM_ownershipMode=custom; export BOSUN_PARAM_ownershipMode
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/tree")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-link.json" 2> "$OUT/own-link.err"; check own-link 0 $?
[ -L "$ROOT/own/tree/link" ] || fail_now 'own-link changed the symlink'
grep -Fq " $ROOT/own/tree/link" "$BOSUN_TEST_SUDO_LOG" && fail_now 'own-link touched the symlink'

# shell mode: an item owned by another account is never re-owned (a root-owned file is the same check)
printf 'root\n' > "$ROOT/own/root-owned"
BOSUN_PARAM_write_user=nobody; export BOSUN_PARAM_write_user
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/root-owned")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-other-owner.json" 2> "$OUT/own-other-owner.err"; check own-other-owner 0 $?
"$NODE" "$HERE/helpers.js" check-apply "$OUT/own-other-owner.json" '{"applied":false,"changed":0,"skipped":1}' || fail_now 'own-other-owner result'
grep -Fq " $ROOT/own/root-owned" "$BOSUN_TEST_SUDO_LOG" && fail_now 'own-other-owner touched another account item'
BOSUN_PARAM_write_user="$me"; export BOSUN_PARAM_write_user

# setuid is refused before anything is touched
BOSUN_PARAM_fileMode=4755; export BOSUN_PARAM_fileMode
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/off.txt")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-setuid.json" 2> "$OUT/own-setuid.err"; check own-setuid 1 $?
grep -q 'setuid' "$OUT/own-setuid.err" || fail_now 'own-setuid message'
BOSUN_PARAM_fileMode=5777; export BOSUN_PARAM_fileMode
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-setuid-5.json" 2> "$OUT/own-setuid-5.err"; check own-setuid-5 1 $?
grep -q 'setuid' "$OUT/own-setuid-5.err" || fail_now 'own-setuid-5 message'
BOSUN_PARAM_fileMode=0640; export BOSUN_PARAM_fileMode

# hostile names are quoted, never evaluated
mkdir -p "$ROOT/own/hostile"
printf 'hostile\n' > "$ROOT/own/hostile/\$(touch PWNED)"
printf 'space\n' > "$ROOT/own/hostile/space name"
printf 'dash\n' > "$ROOT/own/hostile/-leading"
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/hostile")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-hostile.json" 2> "$OUT/own-hostile.err"; check own-hostile 0 $?
"$NODE" "$HERE/helpers.js" check-apply "$OUT/own-hostile.json" '{"applied":true,"files":3,"dirs":1}' || fail_now 'own-hostile result'
[ ! -e "$ROOT/own/hostile/PWNED" ] && [ ! -e "$ROOT/PWNED" ] || fail_now 'own-hostile evaluated a name'

# outside the jail is skipped
BOSUN_PARAM_touched="$(b64_path /etc/passwd)"; export BOSUN_PARAM_touched
before=$(wc -l < "$BOSUN_TEST_SUDO_LOG" | tr -d ' ')
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-jail.json" 2> "$OUT/own-jail.err"; check own-jail 0 $?
"$NODE" "$HERE/helpers.js" check-apply "$OUT/own-jail.json" '{"applied":false,"skipped":1}' || fail_now 'own-jail result'
after=$(wc -l < "$BOSUN_TEST_SUDO_LOG" | tr -d ' ')
[ "$before" = "$after" ] || fail_now 'own-jail touched a path outside the jail'

# A user and group that the host really cannot resolve: the test asserts this with the real commands before it relies on
# the script's warning. (No stub answers these lookups.)
GHOST_USER=ghostuser
if getent passwd "$GHOST_USER" >/dev/null 2>&1 || id "$GHOST_USER" >/dev/null 2>&1; then fail_now "$GHOST_USER exists on this host"; fi
GHOST_GROUP=ghostgroup
if getent group "$GHOST_GROUP" >/dev/null 2>&1 || grep -q "^$GHOST_GROUP:" /etc/group 2>/dev/null; then fail_now "$GHOST_GROUP exists on this host"; fi

# a missing user is a warning, not a failed write; the mode this account can set is still applied
printf 'missing\n' > "$ROOT/own/missing-user.txt"; chmod 600 "$ROOT/own/missing-user.txt"
BOSUN_PARAM_ownerUser="$GHOST_USER"; export BOSUN_PARAM_ownerUser
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/missing-user.txt")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-missing-user.json" 2> "$OUT/own-missing-user.err"; check own-missing-user 0 $?
grep -Fq "Ownership was not applied: the user" "$OUT/own-missing-user.json" && grep -Fq "$GHOST_USER" "$OUT/own-missing-user.json" || fail_now 'own-missing-user warning'
[ "$(stat -c '%a' "$ROOT/own/missing-user.txt" 2>/dev/null || stat -f '%Lp' "$ROOT/own/missing-user.txt")" = 640 ] || fail_now 'own-missing-user mode'
BOSUN_PARAM_ownerUser="$me"; export BOSUN_PARAM_ownerUser

# a missing group is a warning too, and the mode is still applied
printf 'missing group\n' > "$ROOT/own/missing-group.txt"; chmod 600 "$ROOT/own/missing-group.txt"
BOSUN_PARAM_ownerGroup="$GHOST_GROUP"; export BOSUN_PARAM_ownerGroup
BOSUN_PARAM_fileMode=0600; export BOSUN_PARAM_fileMode
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/missing-group.txt")"; export BOSUN_PARAM_touched
before=$(grep -c '^chown ' "$BOSUN_TEST_SUDO_LOG" 2>/dev/null || true)
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-missing-group.json" 2> "$OUT/own-missing-group.err"; check own-missing-group 0 $?
after=$(grep -c '^chown ' "$BOSUN_TEST_SUDO_LOG" 2>/dev/null || true)
[ "$before" = "$after" ] || fail_now 'own-missing-group attempted chown'
grep -Fq "Ownership was not applied: the group" "$OUT/own-missing-group.json" && grep -Fq "$GHOST_GROUP" "$OUT/own-missing-group.json" || fail_now 'own-missing-group warning'
[ "$(stat -c '%a' "$ROOT/own/missing-group.txt" 2>/dev/null || stat -f '%Lp' "$ROOT/own/missing-group.txt")" = 600 ] || fail_now 'own-missing-group mode'
BOSUN_PARAM_ownerGroup="$grp"; export BOSUN_PARAM_ownerGroup

# a valid owner/group is applied and reported, with no warning
printf 'valid\n' > "$ROOT/own/valid.txt"; chmod 600 "$ROOT/own/valid.txt"
BOSUN_PARAM_fileMode=; export BOSUN_PARAM_fileMode
BOSUN_PARAM_dirMode=; export BOSUN_PARAM_dirMode
BOSUN_PARAM_touched="$(b64_path "$ROOT/own/valid.txt")"; export BOSUN_PARAM_touched
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-valid.json" 2> "$OUT/own-valid.err"; check own-valid 0 $?
"$NODE" "$HERE/helpers.js" check-apply "$OUT/own-valid.json" '{"applied":true,"owner":"'"$me"'","group":"'"$grp"'"}' || fail_now 'own-valid result'
grep -q '"warning"' "$OUT/own-valid.json" && fail_now 'own-valid warning'

# a copied tree gets the policy on every new item
mkdir -p "$ROOT/copy-src/sub"
printf 'copy\n' > "$ROOT/copy-src/sub/c.txt"
chmod 600 "$ROOT/copy-src/sub/c.txt"
mkdir "$ROOT/copy-dst"
BOSUN_PARAM_paths="$ROOT/copy-src"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/copy-dst"; export BOSUN_PARAM_to
BOSUN_PARAM_overwrite=false; export BOSUN_PARAM_overwrite
BOSUN_PARAM_conflict=; export BOSUN_PARAM_conflict
run_sh "$BIN/copy.sh" > "$OUT/own-copy.json" 2> "$OUT/own-copy.err"; check own-copy 0 $?
BOSUN_PARAM_touched="$("$NODE" "$HERE/helpers.js" touched "$OUT/own-copy.json")"; export BOSUN_PARAM_touched
BOSUN_PARAM_fileMode=0600; export BOSUN_PARAM_fileMode
BOSUN_PARAM_dirMode=0700; export BOSUN_PARAM_dirMode
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-copy-apply.json" 2> "$OUT/own-copy-apply.err"; check own-copy-apply 0 $?
[ "$(stat -c '%a' "$ROOT/copy-dst/copy-src/sub/c.txt" 2>/dev/null || stat -f '%Lp' "$ROOT/copy-dst/copy-src/sub/c.txt")" = 600 ] || fail_now 'own-copy file mode'
[ "$(stat -c '%a' "$ROOT/copy-dst/copy-src/sub" 2>/dev/null || stat -f '%Lp' "$ROOT/copy-dst/copy-src/sub")" = 700 ] || fail_now 'own-copy dir mode'

# an extracted tree gets the policy on every new item
BOSUN_PARAM_touched="$("$NODE" "$HERE/helpers.js" touched "$OUT/archive-extract.json")"; export BOSUN_PARAM_touched
BOSUN_PARAM_fileMode=0604; export BOSUN_PARAM_fileMode
BOSUN_PARAM_dirMode=0705; export BOSUN_PARAM_dirMode
run_sh "$BIN/apply_ownership.sh" > "$OUT/own-extract-apply.json" 2> "$OUT/own-extract-apply.err"; check own-extract-apply 0 $?
[ "$(stat -c '%a' "$ROOT/unpack/renamed" 2>/dev/null || stat -f '%Lp' "$ROOT/unpack/renamed")" = 604 ] || fail_now 'own-extract file mode'

unset BOSUN_AS BOSUN_PARAM_ownershipMode BOSUN_PARAM_ownerUser BOSUN_PARAM_ownerGroup BOSUN_PARAM_fileMode BOSUN_PARAM_dirMode BOSUN_PARAM_wrote_as BOSUN_PARAM_write_user BOSUN_PARAM_jail BOSUN_PARAM_touched BOSUN_PARAM_paths BOSUN_PARAM_to BOSUN_PARAM_overwrite BOSUN_PARAM_conflict BOSUN_TEST_SUDO_LOG
PATH=$old_path; export PATH

# --- a folder the service account cannot enter ----------------------------------------------------------------
# A 750 folder owned by another account hides its items from the service account. The ownership policy and the
# service-side archive read must look through the same sudo they use for chown/chmod. This needs a non-root harness
# with passwordless sudo: root can always enter, and without sudo the fix has nothing to use.
# The boot tests leave a pass-through sudo in $BIN; drop it so these checks use the host's real sudo.
rm -f "$BIN/sudo"
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  # A root-owned folder cannot be removed by the harness account, so remove it through sudo even when a check fails.
  trap 'sudo -n rm -rf "$ROOT/traverse" 2>/dev/null; cleanup' 0 1 2 15
  root_own() { sudo -n stat -c '%U:%G:%a' "$1" 2>/dev/null || sudo -n stat -f '%Su:%Sg:%Lp' "$1"; }
  mkdir -p "$ROOT/traverse"
  sudo -n mkdir -p "$ROOT/traverse/poldir"
  sudo -n chown 0:0 "$ROOT/traverse/poldir"
  sudo -n chmod 750 "$ROOT/traverse/poldir"
  sudo -n sh -c 'printf "w\n" > "$1"; chmod 600 "$1"' sh "$ROOT/traverse/poldir/w.txt"
  BOSUN_AS=service; export BOSUN_AS
  BOSUN_PARAM_ownershipMode=custom; export BOSUN_PARAM_ownershipMode
  BOSUN_PARAM_ownerUser="$me"; export BOSUN_PARAM_ownerUser
  BOSUN_PARAM_ownerGroup="$grp"; export BOSUN_PARAM_ownerGroup
  BOSUN_PARAM_fileMode=0640; export BOSUN_PARAM_fileMode
  BOSUN_PARAM_dirMode=0750; export BOSUN_PARAM_dirMode
  BOSUN_PARAM_wrote_as=service; export BOSUN_PARAM_wrote_as
  BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
  # The extract reports the top-level item; the folder is the one the service account cannot enter, so the walk
  # has to run as root too.
  BOSUN_PARAM_touched="$(b64_path "$ROOT/traverse/poldir")"; export BOSUN_PARAM_touched
  run_sh "$BIN/apply_ownership.sh" > "$OUT/own-traverse.json" 2> "$OUT/own-traverse.err"; check own-traverse 0 $?
  "$NODE" "$HERE/helpers.js" check-apply "$OUT/own-traverse.json" '{"applied":true,"files":1,"dirs":1,"changed":2}' || fail_now 'own-traverse result'
  [ "$(root_own "$ROOT/traverse/poldir/w.txt")" = "$me:$grp:640" ] || fail_now 'own-traverse file policy'
  [ "$(root_own "$ROOT/traverse/poldir")" = "$me:$grp:750" ] || fail_now 'own-traverse dir policy'

  # The service-side write actions into another root-owned 750 folder: the write goes through sudo, so the result
  # must read the new item through sudo too (valid JSON with numbers, never empty fields), and the post step must
  # find the path and apply the policy.
  sudo -n mkdir -p "$ROOT/traverse/poldir3"
  sudo -n chown 0:0 "$ROOT/traverse/poldir3"
  sudo -n chmod 750 "$ROOT/traverse/poldir3"
  BOSUN_PARAM_path="$ROOT/traverse/poldir3/inner.txt"; export BOSUN_PARAM_path
  BOSUN_PARAM_content='hello
'; export BOSUN_PARAM_content
  BOSUN_PARAM_expected_sha256=; export BOSUN_PARAM_expected_sha256
  run_sh "$BIN/write.sh" > "$OUT/write-service-traverse.json" 2> "$OUT/write-service-traverse.err"; check write-service-traverse 0 $?
  "$NODE" "$HERE/helpers.js" check-result "$OUT/write-service-traverse.json" '{"ok":"true","size":"number","modified":"number","sha256":"string","touched":"array","nowarning":"nowarning"}' || fail_now 'write-service-traverse result'
  [ "$(root_own "$ROOT/traverse/poldir3/inner.txt")" = 'root:root:600' ] || fail_now 'write-service-traverse was not written through sudo'
  BOSUN_PARAM_touched="$("$NODE" "$HERE/helpers.js" touched "$OUT/write-service-traverse.json")"; export BOSUN_PARAM_touched
  run_sh "$BIN/apply_ownership.sh" > "$OUT/own-write-service.json" 2> "$OUT/own-write-service.err"; check own-write-service 0 $?
  grep -Fq "Ownership set to $me:$grp" "$OUT/own-write-service.json" || fail_now 'own-write-service message'
  [ "$(root_own "$ROOT/traverse/poldir3/inner.txt")" = "$me:$grp:640" ] || fail_now 'own-write-service policy'

  BOSUN_PARAM_dir="$ROOT/traverse/poldir3"; export BOSUN_PARAM_dir
  BOSUN_PARAM_name=newdir; export BOSUN_PARAM_name
  run_sh "$BIN/mkdir.sh" > "$OUT/mkdir-service-traverse.json" 2> "$OUT/mkdir-service-traverse.err"; check mkdir-service-traverse 0 $?
  "$NODE" "$HERE/helpers.js" check-result "$OUT/mkdir-service-traverse.json" '{"ok":"true","path":"string","touched":"array","nowarning":"nowarning"}' || fail_now 'mkdir-service-traverse result'
  BOSUN_PARAM_touched="$("$NODE" "$HERE/helpers.js" touched "$OUT/mkdir-service-traverse.json")"; export BOSUN_PARAM_touched
  run_sh "$BIN/apply_ownership.sh" > "$OUT/own-mkdir-service.json" 2> "$OUT/own-mkdir-service.err"; check own-mkdir-service 0 $?
  [ "$(root_own "$ROOT/traverse/poldir3/newdir")" = "$me:$grp:750" ] || fail_now 'own-mkdir-service policy'

  BOSUN_PARAM_name=empty.txt; export BOSUN_PARAM_name
  run_sh "$BIN/touch.sh" > "$OUT/touch-service-traverse.json" 2> "$OUT/touch-service-traverse.err"; check touch-service-traverse 0 $?
  "$NODE" "$HERE/helpers.js" check-result "$OUT/touch-service-traverse.json" '{"ok":"true","path":"string","touched":"array","nowarning":"nowarning"}' || fail_now 'touch-service-traverse result'
  BOSUN_PARAM_touched="$("$NODE" "$HERE/helpers.js" touched "$OUT/touch-service-traverse.json")"; export BOSUN_PARAM_touched
  run_sh "$BIN/apply_ownership.sh" > "$OUT/own-touch-service.json" 2> "$OUT/own-touch-service.err"; check own-touch-service 0 $?
  [ "$(root_own "$ROOT/traverse/poldir3/empty.txt")" = "$me:$grp:640" ] || fail_now 'own-touch-service policy'

  # The same kind of folder without passwordless sudo: the item cannot be inspected, and the result says so instead
  # of "Ownership not changed".
  sudo -n mkdir -p "$ROOT/traverse/poldir2"
  sudo -n chown 0:0 "$ROOT/traverse/poldir2"
  sudo -n chmod 750 "$ROOT/traverse/poldir2"
  sudo -n sh -c 'printf "w\n" > "$1"; chmod 600 "$1"' sh "$ROOT/traverse/poldir2/w.txt"
  mkdir -p "$ROOT/nosudo"
  printf '#!/bin/sh\nexit 1\n' > "$ROOT/nosudo/sudo"
  chmod +x "$ROOT/nosudo/sudo"
  BOSUN_PARAM_touched="$(b64_path "$ROOT/traverse/poldir2/w.txt")"; export BOSUN_PARAM_touched
  no_sudo_path=$PATH
  PATH="$ROOT/nosudo:$PATH"; export PATH
  run_sh "$BIN/apply_ownership.sh" > "$OUT/own-traverse-nosudo.json" 2> "$OUT/own-traverse-nosudo.err"; check own-traverse-nosudo 0 $?
  PATH=$no_sudo_path; export PATH
  grep -Fq 'could not be inspected' "$OUT/own-traverse-nosudo.json" || fail_now 'own-traverse-nosudo message'
  [ "$(root_own "$ROOT/traverse/poldir2/w.txt")" = 'root:root:600' ] || fail_now 'own-traverse-nosudo changed an item'

  # An archive created under the policy is 640 and owned by the shell account; the service-side extract reads it
  # through sudo instead of failing with "cannot read the archive".
  mkdir -p "$ROOT/traverse/unpack"
  printf 'w\n' > "$ROOT/traverse/w.txt"
  ( cd "$ROOT/traverse" && tar -cf pack.tar w.txt ) || fail_now 'own-traverse archive'
  sudo -n chown 0:0 "$ROOT/traverse/pack.tar"
  sudo -n chmod 640 "$ROOT/traverse/pack.tar"
  BOSUN_PARAM_path="$ROOT/traverse/pack.tar"; export BOSUN_PARAM_path
  BOSUN_PARAM_to="$ROOT/traverse/unpack"; export BOSUN_PARAM_to
  run_sh "$BIN/archive_extract.sh" > "$OUT/archive-extract-sudo.json" 2> "$OUT/archive-extract-sudo.err"; check archive-extract-sudo 0 $?
  [ -f "$ROOT/traverse/unpack/w.txt" ] || fail_now 'archive-extract-sudo extracted the archive'

  sudo -n rm -rf "$ROOT/traverse"
  unset BOSUN_AS BOSUN_PARAM_ownershipMode BOSUN_PARAM_ownerUser BOSUN_PARAM_ownerGroup BOSUN_PARAM_fileMode BOSUN_PARAM_dirMode BOSUN_PARAM_wrote_as BOSUN_PARAM_jail BOSUN_PARAM_touched BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_content BOSUN_PARAM_expected_sha256
else
  printf 'SKIP own-traverse: needs a non-root harness with passwordless sudo\n'
fi

# --- cross-server transfer scripts: tree, hash, delete_verified ------------------------------------------------
TR="$ROOT/transfer"
mkdir -p "$TR/tree/sub/deep" "$TR/tree/empty"
printf 'alpha\n' > "$TR/tree/a.txt"
printf 'binary\000x' > "$TR/tree/sub/b.bin"
printf 'deep\n' > "$TR/tree/sub/deep/c.txt"
printf 'hostile\n' > "$TR/tree/\$(touch PWNED)"
printf 'space\n' > "$TR/tree/space name"
printf 'newline\n' > "$TR/tree/new
line"
printf 'dash\n' > "$TR/tree/-leading"
printf 'star\n' > "$TR/tree/star*"
ln -s a.txt "$TR/tree/link"
ln -s /etc "$TR/tree/escape"
mkfifo "$TR/tree/fifo"
file_refs() { _fr_base=$1; shift; "$NODE" "$HERE/helpers.js" refs "$_fr_base" "$@"; }
dir_refs() { _dr_base=$1; shift; "$NODE" "$HERE/helpers.js" dir-refs "$_dr_base" "$@"; }

BOSUN_PARAM_path="$TR/tree"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/tree.sh" > "$OUT/tree.json" 2> "$OUT/tree.err"; check tree 0 $?
"$NODE" "$HERE/helpers.js" tree "$OUT/tree.json" "$TR/tree" \
  '{"a.txt":"file","sub":"dir","sub/b.bin":"file","sub/deep":"dir","sub/deep/c.txt":"file","empty":"dir","$(touch PWNED)":"file","space name":"file","new\nline":"file","-leading":"file","star*":"file","link":"link","escape":"link","fifo":"other"}' \
  || fail_now 'tree manifest'
[ ! -e "$TR/PWNED" ] && [ ! -e "$ROOT/PWNED" ] || fail_now 'tree evaluated a name'

BOSUN_PARAM_path="$TR/tree/a.txt"; export BOSUN_PARAM_path
run_sh "$BIN/tree.sh" > "$OUT/tree-file.json" 2> "$OUT/tree-file.err"; check tree-file 0 $?
"$NODE" "$HERE/helpers.js" tree "$OUT/tree-file.json" "$TR/tree/a.txt" '{"":"file"}' || fail_now 'tree single file'
BOSUN_PARAM_path="$TR/tree/link"; export BOSUN_PARAM_path
run_sh "$BIN/tree.sh" > "$OUT/tree-link.json" 2> "$OUT/tree-link.err"; check tree-link 0 $?
"$NODE" "$HERE/helpers.js" tree "$OUT/tree-link.json" "$TR/tree/link" '{"":"link"}' || fail_now 'tree link root'
BOSUN_PARAM_path="$TR/tree/fifo"; export BOSUN_PARAM_path
run_sh "$BIN/tree.sh" > "$OUT/tree-fifo.json" 2> "$OUT/tree-fifo.err"; check tree-fifo 0 $?
"$NODE" "$HERE/helpers.js" tree "$OUT/tree-fifo.json" "$TR/tree/fifo" '{"":"other"}' || fail_now 'tree special root'

if [ "$(id -u)" != 0 ]; then
  mkdir "$TR/tree/locked"
  printf 'inside\n' > "$TR/tree/locked/inside"
  chmod 000 "$TR/tree/locked"
  BOSUN_PARAM_path="$TR/tree"; export BOSUN_PARAM_path
  run_sh "$BIN/tree.sh" > "$OUT/tree-locked.json" 2> "$OUT/tree-locked.err"; check tree-locked 0 $?
  "$NODE" "$HERE/helpers.js" tree-unreadable "$OUT/tree-locked.json" locked || fail_now 'tree unreadable folder'
  chmod 700 "$TR/tree/locked"
  rm -rf "$TR/tree/locked"
else
  printf 'SKIP tree unreadable folder: running as root\n'
fi

# a tree larger than the output budget is marked truncated instead of being copied in part
"$NODE" "$HERE/helpers.js" perf-fixtures "$TR/many" 400 || fail_now 'tree perf fixtures'
BOSUN_MAX_OUTPUT_BYTES=9096; export BOSUN_MAX_OUTPUT_BYTES
BOSUN_PARAM_path="$TR/many"; export BOSUN_PARAM_path
run_sh "$BIN/tree.sh" > "$OUT/tree-many.json" 2> "$OUT/tree-many.err"; check tree-many 0 $?
"$NODE" "$HERE/helpers.js" tree-truncated "$OUT/tree-many.json" 400 || fail_now 'tree truncated'
unset BOSUN_MAX_OUTPUT_BYTES

BOSUN_PARAM_path=/etc/passwd; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$TR"; export BOSUN_PARAM_jail
run_sh "$BIN/tree.sh" > "$OUT/tree-jail.json" 2> "$OUT/tree-jail.err"; check tree-jail 1 $?
grep -q 'outside the allowed folder' "$OUT/tree-jail.err" || fail_now 'tree jail message'
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# hash: small, empty, binary and a 50 MB file; a link, a folder and a special file are refused
printf 'small\n' > "$TR/hash-small"
: > "$TR/hash-empty"
printf '\000\001\002\377\376' > "$TR/hash-bin"
dd if=/dev/zero of="$TR/hash-large" bs=1048576 count=50 2>/dev/null || fail_now 'hash large fixture'
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
for h in hash-small hash-empty hash-bin hash-large; do
  BOSUN_PARAM_path="$TR/$h"; export BOSUN_PARAM_path
  run_sh "$BIN/hash.sh" > "$OUT/hash-$h.json" 2> "$OUT/hash-$h.err"; check "hash-$h" 0 $?
  "$NODE" "$HERE/helpers.js" hash "$OUT/hash-$h.json" "$TR/$h" || fail_now "hash $h"
done
ln -s hash-small "$TR/hash-link"
mkdir "$TR/hash-dir"
mkfifo "$TR/hash-fifo"
for h in hash-link hash-dir hash-fifo; do
  BOSUN_PARAM_path="$TR/$h"; export BOSUN_PARAM_path
  run_sh "$BIN/hash.sh" > "$OUT/hash-$h.json" 2> "$OUT/hash-$h.err"; check "hash-$h" 1 $?
done
grep -q 'symbolic link' "$OUT/hash-hash-link.err" || fail_now 'hash link message'
grep -q 'folder' "$OUT/hash-hash-dir.err" || fail_now 'hash folder message'
grep -q 'regular file' "$OUT/hash-hash-fifo.err" || fail_now 'hash special message'
BOSUN_PARAM_path=/etc/passwd; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$TR"; export BOSUN_PARAM_jail
run_sh "$BIN/hash.sh" > "$OUT/hash-jail.json" 2> "$OUT/hash-jail.err"; check hash-jail 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# set_mtime: the engine's preserve-mtime step. The epoch form, the touch -t fallback, and the refusals.
MT="$TR/mtime"
mkdir -p "$MT"
printf 'stamp\n' > "$MT/stamp.txt"
printf 'target\n' > "$MT/link-target.txt"
ln -s link-target.txt "$MT/link"
mkdir "$MT/folder"
set_mtime() { # label expected-exit modified path
  BOSUN_PARAM_path="$4"; export BOSUN_PARAM_path
  BOSUN_PARAM_modified="$3"; export BOSUN_PARAM_modified
  BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
  run_sh "$BIN/set_mtime.sh" > "$OUT/set-mtime-$1.json" 2> "$OUT/set-mtime-$1.err"
  check "set-mtime-$1" "$2" $?
}
set_mtime epoch 0 1700000000 "$MT/stamp.txt"
"$NODE" "$HERE/helpers.js" mtime "$OUT/set-mtime-epoch.json" "$MT/stamp.txt" 1700000000 || fail_now 'set_mtime epoch'

# a host whose touch has no -d gets a UTC stamp through touch -t, and the read-back proves it worked
REAL_TOUCH=$(command -v touch)
mkdir -p "$ROOT/fakebin"
printf '#!/bin/sh\nfor a in "$@"; do case "$a" in -d) exit 1 ;; esac; done\nexec %s "$@"\n' "$REAL_TOUCH" > "$ROOT/fakebin/touch"
chmod +x "$ROOT/fakebin/touch"
PATH="$ROOT/fakebin:$PATH" set_mtime stamp 0 1600000000 "$MT/stamp.txt"
"$NODE" "$HERE/helpers.js" mtime "$OUT/set-mtime-stamp.json" "$MT/stamp.txt" 1600000000 || fail_now 'set_mtime touch -t fallback'

target_before=$("$NODE" "$HERE/helpers.js" mtime-of "$MT/link-target.txt")
set_mtime link 1 1700000000 "$MT/link"
grep -q 'symbolic link' "$OUT/set-mtime-link.err" || fail_now 'set_mtime link message'
[ "$("$NODE" "$HERE/helpers.js" mtime-of "$MT/link-target.txt")" = "$target_before" ] || fail_now 'set_mtime followed the link'
set_mtime folder 1 1700000000 "$MT/folder"
grep -q 'folder' "$OUT/set-mtime-folder.err" || fail_now 'set_mtime folder message'
set_mtime bad 1 '1700000000x' "$MT/stamp.txt"
grep -q 'seconds since the epoch' "$OUT/set-mtime-bad.err" || fail_now 'set_mtime bad moment message'
set_mtime missing 1 1700000000 "$MT/missing.txt"
grep -q 'does not exist' "$OUT/set-mtime-missing.err" || fail_now 'set_mtime missing message'
BOSUN_PARAM_path=/etc/passwd; export BOSUN_PARAM_path
BOSUN_PARAM_modified=1; export BOSUN_PARAM_modified
BOSUN_PARAM_jail="$MT"; export BOSUN_PARAM_jail
run_sh "$BIN/set_mtime.sh" > "$OUT/set-mtime-jail.json" 2> "$OUT/set-mtime-jail.err"; check set-mtime-jail 1 $?
grep -q 'outside the allowed folder' "$OUT/set-mtime-jail.err" || fail_now 'set_mtime jail message'
unset BOSUN_PARAM_path BOSUN_PARAM_modified BOSUN_PARAM_jail

# delete_verified: only unchanged files go; empty folders go deepest first; links, folders and special files stay
DB="$TR/del1"
mkdir -p "$DB/sub/deep" "$DB/empty" "$DB/nonempty"
printf 'one\n' > "$DB/a.txt"
printf 'two\n' > "$DB/sub/b.txt"
printf 'deep\n' > "$DB/sub/deep/c.txt"
printf 'keep\n' > "$DB/nonempty/k"
ln -s a.txt "$DB/link"
mkfifo "$DB/fifo"
printf 'hostile\n' > "$DB/\$(touch PWNED)"
printf 'space\n' > "$DB/space name"
printf 'newline\n' > "$DB/new
line"
printf 'dash\n' > "$DB/-leading"
printf 'star\n' > "$DB/star*"
D1_FILES=$(file_refs "$DB" "$DB/a.txt" "$DB/sub/b.txt" "$DB/sub/deep/c.txt" "$DB/\$(touch PWNED)" "$DB/space name" "$DB/new
line" "$DB/-leading" "$DB/star*" "$DB/link" "$DB/fifo" "$DB/sub" "$DB/nonempty")
D1_DIRS=$(dir_refs "$DB" "$DB/sub/deep" "$DB/sub" "$DB/empty" "$DB/nonempty" "$DB")
BOSUN_PARAM_base="$DB"; export BOSUN_PARAM_base
BOSUN_PARAM_files="$D1_FILES"; export BOSUN_PARAM_files
BOSUN_PARAM_dirs="$D1_DIRS"; export BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-verified.json" 2> "$OUT/delete-verified.err"; check delete-verified 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-verified.json" \
  '["a.txt","sub/b.txt","sub/deep/c.txt","$(touch PWNED)","space name","new\nline","-leading","star*","sub/deep","sub","empty"]' \
  '[["nonempty","not empty"],["","not empty"]]' \
  '[["link","it is now a symbolic link"],["fifo","it is now a special file"],["sub","it is now a folder"],["nonempty","it is now a folder"]]' \
  || fail_now 'delete-verified result'
[ -L "$DB/link" ] && [ -p "$DB/fifo" ] && [ -f "$DB/nonempty/k" ] || fail_now 'delete-verified removed something it must keep'
[ ! -e "$DB/a.txt" ] && [ ! -e "$DB/sub" ] && [ ! -e "$DB/empty" ] || fail_now 'delete-verified kept a verified item'
[ ! -e "$TR/PWNED" ] && [ ! -e "$ROOT/PWNED" ] || fail_now 'delete-verified evaluated a name'
# the same call again is idempotent: everything already gone is skipped, never an error
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-verified-again.json" 2> "$OUT/delete-verified-again.err"; check delete-verified-again 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-verified-again.json" '[]' \
  '[["a.txt","already gone"],["sub/b.txt","already gone"],["sub/deep/c.txt","already gone"],["$(touch PWNED)","already gone"],["space name","already gone"],["new\nline","already gone"],["-leading","already gone"],["star*","already gone"],["sub","already gone"],["sub","already gone"],["sub/deep","already gone"],["empty","already gone"],["nonempty","not empty"],["","not empty"]]' \
  '[["link","it is now a symbolic link"],["fifo","it is now a special file"],["nonempty","it is now a folder"]]' \
  || fail_now 'delete-verified idempotent result'
unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

# a size change and an mtime change are both kept
DB2="$TR/del2"
mkdir -p "$DB2"
printf 'size\n' > "$DB2/size.txt"
printf 'mtime\n' > "$DB2/mtime.txt"
D2_FILES=$(file_refs "$DB2" "$DB2/size.txt" "$DB2/mtime.txt")
printf 'much longer content\n' > "$DB2/size.txt"
"$NODE" "$HERE/helpers.js" touch-mtime "$DB2/mtime.txt" 10
BOSUN_PARAM_base="$DB2"; export BOSUN_PARAM_base
BOSUN_PARAM_files="$D2_FILES"; export BOSUN_PARAM_files
BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-changed.json" 2> "$OUT/delete-changed.err"; check delete-changed 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-changed.json" '[]' \
  '[["size.txt","changed since the copy"],["mtime.txt","changed since the copy"]]' '[]' \
  || fail_now 'delete-verified changed items'
[ -f "$DB2/size.txt" ] && [ -f "$DB2/mtime.txt" ] || fail_now 'delete-verified deleted a changed item'
unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

# same size and restored mtime but different content: the content hash still keeps it
DB2B="$TR/del2b"
mkdir -p "$DB2B"
printf 'content-a\n' > "$DB2B/same.txt"
D2B_FILES=$(file_refs "$DB2B" "$DB2B/same.txt")
cp -p "$DB2B/same.txt" "$TR/same-ref"
printf 'content-b\n' > "$DB2B/same.txt"
touch -r "$TR/same-ref" "$DB2B/same.txt"
BOSUN_PARAM_base="$DB2B"; export BOSUN_PARAM_base
BOSUN_PARAM_files="$D2B_FILES"; export BOSUN_PARAM_files
BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-content.json" 2> "$OUT/delete-content.err"; check delete-content 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-content.json" '[]' \
  '[["same.txt","changed since the copy"]]' '[]' || fail_now 'delete-verified changed content'
[ "$(cat "$DB2B/same.txt")" = "content-b" ] || fail_now 'delete-verified deleted a file whose content changed'
unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

# no content hash: refuse, even when size and mtime still match
DB2C="$TR/del2c"
mkdir -p "$DB2C"
printf 'keep\n' > "$DB2C/keep.txt"
D2C_FILES=$(file_refs "$DB2C" "$DB2C/keep.txt" | cut -f1-3)
BOSUN_PARAM_base="$DB2C"; export BOSUN_PARAM_base
BOSUN_PARAM_files="$D2C_FILES"; export BOSUN_PARAM_files
BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-no-hash.json" 2> "$OUT/delete-no-hash.err"; check delete-no-hash 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-no-hash.json" '[]' \
  '[["keep.txt","no content hash"]]' '[]' || fail_now 'delete-verified missing content hash'
[ -f "$DB2C/keep.txt" ] || fail_now 'delete-verified deleted a file without a content hash'
unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

# a rel that walks out of base, an absolute rel, a non-empty folder and a folder symlink are all refused
DB3="$TR/del3"
mkdir -p "$DB3/deep"
printf 'outside\n' > "$TR/outside"
printf 'x\n' > "$DB3/deep/x"
ln -s deep "$DB3/dirlink"
DOTDOT=$("$NODE" "$HERE/helpers.js" b64 '../outside')
ABSOLUTE=$("$NODE" "$HERE/helpers.js" b64 '/etc/passwd')
NESTED=$("$NODE" "$HERE/helpers.js" b64 'deep/../../outside')
D3_FILES=$(printf '%s\t1\t1\n%s\t1\t1\n%s\t1\t1' "$DOTDOT" "$ABSOLUTE" "$NESTED")
D3_DIRS=$(dir_refs "$DB3" "$DB3/deep" "$DB3/dirlink")
BOSUN_PARAM_base="$DB3"; export BOSUN_PARAM_base
BOSUN_PARAM_files="$D3_FILES"; export BOSUN_PARAM_files
BOSUN_PARAM_dirs="$D3_DIRS"; export BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-outside.json" 2> "$OUT/delete-outside.err"; check delete-outside 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-outside.json" '[]' \
  '[["deep","not empty"]]' \
  '[["../outside","invalid relative path"],["/etc/passwd","invalid relative path"],["deep/../../outside","invalid relative path"],["dirlink","it is now a symbolic link"]]' \
  || fail_now 'delete-verified outside base'
[ -f "$TR/outside" ] && [ -f "$DB3/deep/x" ] || fail_now 'delete-verified walked out of base or recursed'
unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

# an empty base folder is removed with rel '', and a second call on the missing base is skipped, not an error
DB4="$TR/del4"
mkdir -p "$DB4/sub"
printf 'x\n' > "$DB4/sub/f"
D4_FILES=$(file_refs "$DB4" "$DB4/sub/f")
D4_DIRS=$(dir_refs "$DB4" "$DB4/sub" "$DB4")
BOSUN_PARAM_base="$DB4"; export BOSUN_PARAM_base
BOSUN_PARAM_files="$D4_FILES"; export BOSUN_PARAM_files
BOSUN_PARAM_dirs="$D4_DIRS"; export BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-base-gone.json" 2> "$OUT/delete-base-gone.err"; check delete-base-gone 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-base-gone.json" '["sub/f","sub",""]' '[]' '[]' || fail_now 'delete-verified base removal'
[ ! -e "$DB4" ] || fail_now 'delete-verified left the empty base folder'
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-base-again.json" 2> "$OUT/delete-base-again.err"; check delete-base-again 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-base-again.json" '[]' \
  '[["sub/f","already gone"],["sub","already gone"],["","already gone"]]' '[]' \
  || fail_now 'delete-verified missing base is not idempotent'

# a single file is named with rel '' (`-` on the wire) and is deleted by the file line
DB5="$TR/del5"
printf 'single\n' > "$DB5"
D5_FILES="$(printf -- '-\t%s' "$(file_refs "$DB5" "$DB5" | cut -f2-4)")"
BOSUN_PARAM_base="$DB5"; export BOSUN_PARAM_base
BOSUN_PARAM_files="$D5_FILES"; export BOSUN_PARAM_files
BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-single.json" 2> "$OUT/delete-single.err"; check delete-single 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-single.json" '[""]' '[]' '[]' || fail_now 'delete-verified single file'
[ ! -e "$DB5" ] || fail_now 'delete-verified left a single verified file'
unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

# a base outside the jail and a base that is a symlink are refused before anything is touched
ln -s "$TR/tree" "$TR/base-link"
BOSUN_PARAM_base=/etc; export BOSUN_PARAM_base
BOSUN_PARAM_files=""; BOSUN_PARAM_dirs=""; export BOSUN_PARAM_files BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-base-jail.json" 2> "$OUT/delete-base-jail.err"; check delete-base-jail 1 $?
grep -q 'outside the allowed folder' "$OUT/delete-base-jail.err" || fail_now 'delete-verified base jail message'
BOSUN_PARAM_base="$TR/base-link"; export BOSUN_PARAM_base
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-base-link.json" 2> "$OUT/delete-base-link.err"; check delete-base-link 1 $?
grep -q 'symbolic link' "$OUT/delete-base-link.err" || fail_now 'delete-verified base link message'
[ -d "$TR/tree" ] || fail_now 'delete-verified removed a symlinked base target'
unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

# --- a folder the account cannot enter: a failure, never "already gone" -----------------------------------------
# A missing item under a folder the account may not enter looks absent to a plain test. The script must prove
# absence by walking up to a searchable ancestor, and answer "permission denied" otherwise. Root ignores the mode,
# so these checks need a non-root harness.
unset BOSUN_AS
if [ "$(id -u)" != 0 ]; then
  DPV="$TR/del-private"
  mkdir -p "$DPV/private"
  printf 'secret\n' > "$DPV/private/secret.txt"
  DPV_FILES=$(file_refs "$DPV" "$DPV/private/secret.txt")
  chmod 000 "$DPV/private"
  BOSUN_PARAM_base="$DPV"; export BOSUN_PARAM_base
  BOSUN_PARAM_files="$DPV_FILES"; export BOSUN_PARAM_files
  BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
  BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
  run_sh "$BIN/delete_verified.sh" > "$OUT/delete-private.json" 2> "$OUT/delete-private.err"; rc=$?
  chmod 700 "$DPV/private" 2>/dev/null || true
  check delete-private 0 $rc
  "$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-private.json" '[]' '[]' \
    '[["private/secret.txt","permission denied"]]' || fail_now 'delete-verified private folder is not a failure'
  [ -f "$DPV/private/secret.txt" ] || fail_now 'delete-verified touched a file in a private folder'
  unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

  # The same private folder as the service account, whose sudo can really enter it: the file is deleted after every
  # check. The fake sudo restores access around each command, like a root shell would.
  DPS="$TR/del-private-sudo"
  mkdir -p "$DPS/private"
  printf 'secret\n' > "$DPS/private/secret.txt"
  DPS_FILES=$(file_refs "$DPS" "$DPS/private/secret.txt")
  chmod 000 "$DPS/private"
  mkdir -p "$ROOT/sudobin"
  cat > "$ROOT/sudobin/sudo" <<'EOS'
#!/bin/sh
[ "${1:-}" = "-n" ] && shift
if [ -n "${BOSUN_TEST_PRIVATE:-}" ]; then chmod 700 "$BOSUN_TEST_PRIVATE" 2>/dev/null; fi
"$@"; rc=$?
if [ -n "${BOSUN_TEST_PRIVATE:-}" ]; then chmod 000 "$BOSUN_TEST_PRIVATE" 2>/dev/null; fi
exit $rc
EOS
  chmod +x "$ROOT/sudobin/sudo"
  saved_path=$PATH
  PATH="$ROOT/sudobin:$PATH"; export PATH
  BOSUN_TEST_PRIVATE="$DPS/private"; export BOSUN_TEST_PRIVATE
  BOSUN_AS=service; export BOSUN_AS
  BOSUN_PARAM_base="$DPS"; export BOSUN_PARAM_base
  BOSUN_PARAM_files="$DPS_FILES"; export BOSUN_PARAM_files
  BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
  BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
  run_sh "$BIN/delete_verified.sh" > "$OUT/delete-private-sudo.json" 2> "$OUT/delete-private-sudo.err"; rc=$?
  PATH=$saved_path; export PATH
  chmod 700 "$DPS/private" 2>/dev/null || true
  unset BOSUN_TEST_PRIVATE BOSUN_AS
  check delete-private-sudo 0 $rc
  "$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-private-sudo.json" '["private/secret.txt"]' '[]' '[]' \
    || fail_now 'delete-verified did not delete through sudo'
  [ ! -e "$DPS/private/secret.txt" ] || fail_now 'delete-verified kept a verified file the service account can reach'
  unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

  # A changed file in that folder is still kept, with the same reason as an ordinary changed file.
  DPC="$TR/del-private-changed"
  mkdir -p "$DPC/private"
  printf 'aaaa\n' > "$DPC/private/secret.txt"
  DPC_FILES=$(file_refs "$DPC" "$DPC/private/secret.txt")
  cp -p "$DPC/private/secret.txt" "$TR/private-ref"
  printf 'bbbb\n' > "$DPC/private/secret.txt"
  touch -r "$TR/private-ref" "$DPC/private/secret.txt"
  chmod 000 "$DPC/private"
  PATH="$ROOT/sudobin:$PATH"; export PATH
  BOSUN_TEST_PRIVATE="$DPC/private"; export BOSUN_TEST_PRIVATE
  BOSUN_AS=service; export BOSUN_AS
  BOSUN_PARAM_base="$DPC"; export BOSUN_PARAM_base
  BOSUN_PARAM_files="$DPC_FILES"; export BOSUN_PARAM_files
  BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
  BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
  run_sh "$BIN/delete_verified.sh" > "$OUT/delete-private-changed.json" 2> "$OUT/delete-private-changed.err"; rc=$?
  PATH=$saved_path; export PATH
  chmod 700 "$DPC/private" 2>/dev/null || true
  unset BOSUN_TEST_PRIVATE BOSUN_AS
  check delete-private-changed 0 $rc
  "$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-private-changed.json" '[]' \
    '[["private/secret.txt","changed since the copy"]]' '[]' || fail_now 'delete-verified changed private file'
  [ "$(cat "$DPC/private/secret.txt")" = 'bbbb' ] || fail_now 'delete-verified deleted a changed file in a private folder'
  unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

  # An unprovable transfer root is not "missing": every requested item is a permission failure and the source stays.
  DPR="$TR/del-private-root"
  mkdir -p "$DPR/private/src"
  printf 'root\n' > "$DPR/private/src/a.txt"
  DPR_FILES=$(file_refs "$DPR/private/src" "$DPR/private/src/a.txt")
  chmod 000 "$DPR/private"
  BOSUN_PARAM_base="$DPR/private/src"; export BOSUN_PARAM_base
  BOSUN_PARAM_files="$DPR_FILES"; export BOSUN_PARAM_files
  BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
  BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
  run_sh "$BIN/delete_verified.sh" > "$OUT/delete-private-root.json" 2> "$OUT/delete-private-root.err"; rc=$?
  chmod 700 "$DPR/private" 2>/dev/null || true
  check delete-private-root 0 $rc
  "$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-private-root.json" '[]' '[]' \
    '[["a.txt","permission denied"]]' || fail_now 'delete-verified unprovable root'
  [ -f "$DPR/private/src/a.txt" ] || fail_now 'delete-verified touched a file under an unprovable root'
  unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail
else
  printf 'SKIP delete-verified private folder: running as root\n'
fi

# A truly absent file and a truly absent root are still "already gone", because the parent is readable.
DA="$TR/del-absent"
mkdir -p "$DA"
ZERO=$(printf '%064d' 0)
ABSENT_REL=$("$NODE" "$HERE/helpers.js" b64 'missing.txt')
DA_FILES=$(printf '%s\t1\t1\t%s' "$ABSENT_REL" "$ZERO")
BOSUN_PARAM_base="$DA"; export BOSUN_PARAM_base
BOSUN_PARAM_files="$DA_FILES"; export BOSUN_PARAM_files
BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-absent-file.json" 2> "$OUT/delete-absent-file.err"; check delete-absent-file 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-absent-file.json" '[]' \
  '[["missing.txt","already gone"]]' '[]' || fail_now 'delete-verified absent file'
unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

DAR="$TR/del-absent-root"
ROOT_REL=$("$NODE" "$HERE/helpers.js" b64 'x.txt')
DAR_FILES=$(printf '%s\t1\t1\t%s' "$ROOT_REL" "$ZERO")
BOSUN_PARAM_base="$DAR"; export BOSUN_PARAM_base
BOSUN_PARAM_files="$DAR_FILES"; export BOSUN_PARAM_files
BOSUN_PARAM_dirs=""; export BOSUN_PARAM_dirs
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete_verified.sh" > "$OUT/delete-absent-root.json" 2> "$OUT/delete-absent-root.err"; check delete-absent-root 0 $?
"$NODE" "$HERE/helpers.js" delete-result "$OUT/delete-absent-root.json" '[]' \
  '[["x.txt","already gone"]]' '[]' || fail_now 'delete-verified absent root'
[ ! -e "$DAR" ] || fail_now 'delete-verified created a missing root'
unset BOSUN_PARAM_base BOSUN_PARAM_files BOSUN_PARAM_dirs BOSUN_PARAM_jail

"$NODE" "$HERE/check.js" "$OUT" "$ROOT" || fail_now 'final checks'

echo "files shell harness passed with $SH"
