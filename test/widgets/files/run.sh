#!/bin/sh
# File Manager shell harness. Run with `sh test/widgets/files/run.sh` or, when BusyBox is installed,
# `busybox sh test/widgets/files/run.sh`. It composes every script with its common fragment, then exercises the
# listing, hostile names, jail, rename, copy, move, delete, upload, download, write, chmod, archive, search and du
# against a temporary folder. It never touches a real host path.
set -u
HERE=$(cd -- "$(dirname -- "$0")" && pwd)
PKG=$(cd -- "$HERE/../../../widgets/files" && pwd)
SH=${SH:-sh}
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/bosun-files-test.XXXXXX") || exit 1
BIN="$ROOT/bin"
OUT="$ROOT/out"
mkdir -p "$BIN" "$OUT" || exit 1
cleanup() { rm -rf "$ROOT"; }
trap cleanup 0 1 2 15

run_sh() {
  if [ "$SH" = busybox ]; then busybox sh "$@"; else sh "$@"; fi
}
compose() {
  s=$1
  name=${s##*/}
  { head -n 1 "$s"; cat "$PKG/scripts/lib/common.sh"; tail -n +2 "$s"; } > "$BIN/$name" || exit 1
}
for s in "$PKG"/scripts/*.sh; do compose "$s"; done

# Names that would be dangerous if a script built a command line or evaled them.
python3 - "$ROOT" <<'PY'
import os, sys
root = os.fsencode(sys.argv[1])
names = [
    b'$(touch PWNED)', b'`touch PWNED2`', b'semi;colon', b'-leading', b'space name',
    b'new\nline', b"'single'", b'"double"', b'unicode-\xc3\xa9', b'back\\slash', b'star*',
]
for n in names:
    with open(os.path.join(root, n), 'wb') as f:
        f.write(b'x')
with open(os.path.join(root, b'bad-\xff'), 'wb') as f:
    f.write(b'y')
os.mkdir(os.path.join(root, b'sub'))
PY

fail=0
check() { # label expected-exit actual-exit
  if [ "$2" != "$3" ]; then printf 'FAIL %s: exit %s (wanted %s)\n' "$1" "$3" "$2"; fail=1; fi
}

# list
BOSUN_PARAM_path="$ROOT"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/list.sh" > "$OUT/list.json" 2> "$OUT/list.err"; check list 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# roots: /etc is outside the jail and must be left out
BOSUN_PARAM_roots="$ROOT,$ROOT/sub,/etc"; export BOSUN_PARAM_roots
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/roots.sh" > "$OUT/roots.json" 2> "$OUT/roots.err"; check roots 0 $?
unset BOSUN_PARAM_roots BOSUN_PARAM_jail

# rename a command-substitution name; the marker must never appear
BOSUN_PARAM_path="$ROOT/\$(touch PWNED)"; export BOSUN_PARAM_path
BOSUN_PARAM_to="renamed"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/rename.sh" > "$OUT/rename.json" 2> "$OUT/rename.err"; check rename 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail
[ -e "$ROOT/PWNED" ] && { echo 'FAIL command substitution ran'; fail=1; }

# newline name
BOSUN_PARAM_path="$ROOT/new
line"; export BOSUN_PARAM_path
BOSUN_PARAM_to="newline-renamed"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/rename.sh" > "$OUT/rename-newline.json" 2> "$OUT/rename-newline.err"; check rename-newline 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail


# rename must not overwrite an existing name
printf 'keep\n' > "$ROOT/keep"
BOSUN_PARAM_path="$ROOT/renamed"; export BOSUN_PARAM_path
BOSUN_PARAM_to="keep"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/rename.sh" > "$OUT/rename-exists.json" 2> "$OUT/rename-exists.err"; check rename-exists 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail

# a folder cannot be copied into itself
mkdir "$ROOT/self"
BOSUN_PARAM_paths="$ROOT/self"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/self"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/copy.sh" > "$OUT/copy-self.json" 2> "$OUT/copy-self.err"; check copy-self 1 $?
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
unset BOSUN_PARAM_paths BOSUN_PARAM_jail

# upload, then download the uploaded bytes
printf 'uploaded body\n' > "$OUT/upload.body"
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="uploaded.txt"; export BOSUN_PARAM_name
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/upload.sh" < "$OUT/upload.body" > "$OUT/upload.json" 2> "$OUT/upload.err"; check upload 0 $?
unset BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_jail

BOSUN_PARAM_path="$ROOT/uploaded.txt"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/download.sh" > "$OUT/download.bin" 2> "$OUT/download.err"; check download 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# write, then refuse a stale mtime
BOSUN_PARAM_path="$ROOT/renamed"; export BOSUN_PARAM_path
BOSUN_PARAM_content="edited text"; export BOSUN_PARAM_content
BOSUN_PARAM_mtime=0; export BOSUN_PARAM_mtime
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/write.sh" > "$OUT/write.json" 2> "$OUT/write.err"; check write 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_content BOSUN_PARAM_mtime BOSUN_PARAM_jail

BOSUN_PARAM_path="$ROOT/renamed"; export BOSUN_PARAM_path
BOSUN_PARAM_content="stale"; export BOSUN_PARAM_content
BOSUN_PARAM_mtime=1; export BOSUN_PARAM_mtime
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/write.sh" > "$OUT/write-stale.json" 2> "$OUT/write-stale.err"; check write-stale 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_content BOSUN_PARAM_mtime BOSUN_PARAM_jail

# chmod
BOSUN_PARAM_path="$ROOT/renamed"; export BOSUN_PARAM_path
BOSUN_PARAM_mode=600; export BOSUN_PARAM_mode
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/chmod.sh" > "$OUT/chmod.json" 2> "$OUT/chmod.err"; check chmod 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_mode BOSUN_PARAM_jail

# archive create, list, extract
BOSUN_PARAM_paths="$ROOT/renamed"; export BOSUN_PARAM_paths
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="bundle"; export BOSUN_PARAM_name
BOSUN_PARAM_format="tar.gz"; export BOSUN_PARAM_format
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/archive_create.sh" > "$OUT/archive.json" 2> "$OUT/archive.err"; check archive-create 0 $?
unset BOSUN_PARAM_paths BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_format BOSUN_PARAM_jail

mkdir "$ROOT/unpack"
BOSUN_PARAM_path="$ROOT/bundle.tar.gz"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/archive_list.sh" > "$OUT/archive-list.json" 2> "$OUT/archive-list.err"; check archive-list 0 $?
BOSUN_PARAM_to="$ROOT/unpack"; export BOSUN_PARAM_to
run_sh "$BIN/archive_extract.sh" > "$OUT/archive-extract.json" 2> "$OUT/archive-extract.err"; check archive-extract 0 $?
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail

# search and du
BOSUN_PARAM_path="$ROOT"; export BOSUN_PARAM_path
BOSUN_PARAM_query="renamed"; export BOSUN_PARAM_query
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/search.sh" > "$OUT/search.json" 2> "$OUT/search.err"; check search 0 $?
BOSUN_PARAM_limit=50; export BOSUN_PARAM_limit
run_sh "$BIN/du.sh" > "$OUT/du.json" 2> "$OUT/du.err"; check du 0 $?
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
python3 - "$ROOT" <<'PY'
import io, sys, tarfile
with tarfile.open(sys.argv[1] + '/evil.tar', 'w') as t:
    data = b'x'
    info = tarfile.TarInfo('../escaped')
    info.size = len(data)
    t.addfile(info, io.BytesIO(data))
PY
mkdir "$ROOT/evil-unpack"
BOSUN_PARAM_path="$ROOT/evil.tar"; export BOSUN_PARAM_path
BOSUN_PARAM_to="$ROOT/evil-unpack"; export BOSUN_PARAM_to
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/archive_extract.sh" > "$OUT/extract-evil.json" 2> "$OUT/extract-evil.err"; check extract-evil 1 $?
unset BOSUN_PARAM_path BOSUN_PARAM_to BOSUN_PARAM_jail

node "$HERE/check.js" "$OUT" "$ROOT" || fail=1
if [ "$fail" -ne 0 ]; then
  echo '--- list.err'; cat "$OUT/list.err" 2>/dev/null
  echo '--- jail.json'; cat "$OUT/jail.json" 2>/dev/null
  exit 1
fi
echo "files shell harness passed with $SH"
