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
hash_of() { sha256sum -- "$1" | cut -d' ' -f1; }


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

# write with the SHA-256 read returned, then refuse a stale hash
chmod 640 "$ROOT/renamed"
expected=$(hash_of "$ROOT/renamed")
BOSUN_PARAM_path="$ROOT/renamed"; export BOSUN_PARAM_path
BOSUN_PARAM_content="edited text"; export BOSUN_PARAM_content
BOSUN_PARAM_expected_sha256="$expected"; export BOSUN_PARAM_expected_sha256
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/write.sh" > "$OUT/write.json" 2> "$OUT/write.err"; check write 0 $?
[ "$(stat -c '%a' "$ROOT/renamed" 2>/dev/null || stat -f '%Lp' "$ROOT/renamed")" = 640 ] || { echo 'FAIL write did not keep mode'; fail=1; }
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


# --- regression tests for destructive symlink handling and the jail guards ---
mkdir -p "$ROOT/real"
printf 'important\n' > "$ROOT/real/important.txt"
ln -s real "$ROOT/linkdir"
ln -s real/important.txt "$ROOT/linkfile"
BOSUN_PARAM_paths="$ROOT/linkdir"; export BOSUN_PARAM_paths
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/delete.sh" > "$OUT/delete-linkdir.json" 2> "$OUT/delete-linkdir.err"; check delete-linkdir 0 $?
[ ! -L "$ROOT/linkdir" ] && [ -f "$ROOT/real/important.txt" ] || { echo 'FAIL deleting a symlink followed it'; fail=1; }
BOSUN_PARAM_paths="$ROOT/linkfile"; export BOSUN_PARAM_paths
run_sh "$BIN/delete.sh" > "$OUT/delete-linkfile.json" 2> "$OUT/delete-linkfile.err"; check delete-linkfile 0 $?
[ ! -L "$ROOT/linkfile" ] && [ -f "$ROOT/real/important.txt" ] || { echo 'FAIL deleting a file symlink followed it'; fail=1; }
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
[ -L "$ROOT/renamelink2" ] || { echo 'FAIL rename did not keep the symlink'; fail=1; }
BOSUN_PARAM_paths="$ROOT/renamelink2"; export BOSUN_PARAM_paths
BOSUN_PARAM_to="$ROOT/sub"; export BOSUN_PARAM_to
run_sh "$BIN/copy.sh" > "$OUT/copy-link.json" 2> "$OUT/copy-link.err"; check copy-link 0 $?
[ -L "$ROOT/sub/renamelink2" ] || { echo 'FAIL copy did not copy the symlink'; fail=1; }
BOSUN_PARAM_to="$ROOT/unpack"; export BOSUN_PARAM_to
run_sh "$BIN/move.sh" > "$OUT/move-link.json" 2> "$OUT/move-link.err"; check move-link 0 $?
[ -L "$ROOT/unpack/renamelink2" ] || { echo 'FAIL move did not keep the symlink'; fail=1; }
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
[ "$(cat "$ROOT/upload-target")" = target ] || { echo 'FAIL upload followed a destination symlink'; fail=1; }
unset BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_jail

# read detects NUL/binary and reports the whole-file SHA-256
printf 'a\000b' > "$ROOT/nul.bin"
BOSUN_PARAM_path="$ROOT/nul.bin"; export BOSUN_PARAM_path
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/read.sh" > "$OUT/read-nul.json" 2> "$OUT/read-nul.err"; check read-nul 0 $?
python3 - "$OUT/read-nul.json" <<'PY'
import json, sys
d=json.load(open(sys.argv[1]))
assert d['binary'] is True, d
assert len(d['sha256']) == 64, d
PY
[ $? -eq 0 ] || { echo 'FAIL read did not report NUL as binary'; fail=1; }
unset BOSUN_PARAM_path BOSUN_PARAM_jail

# write preserves trailing newline, no trailing newline and CRLF exactly
python3 - "$BIN/write.sh" "$ROOT" "$SH" <<'PY'
import hashlib, os, subprocess, sys
script, root, sh = sys.argv[1:]
cmd = [sh, script] if sh != 'busybox' else ['busybox', 'sh', script]
def run(path, content, expected):
    env=os.environ.copy()
    env.update(BOSUN_PARAM_path=path, BOSUN_PARAM_content=content, BOSUN_PARAM_expected_sha256=expected, BOSUN_PARAM_jail=root)
    return subprocess.run(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
for name, content in (('nl.txt', 'a\n'), ('nonl.txt', 'a'), ('crlf.txt', 'a\r\n')):
    p=os.path.join(root, name)
    r=run(p, content, '')
    assert r.returncode == 0, (name, r.stderr)
    assert open(p,'rb').read() == content.encode(), (name, open(p,'rb').read())
# stale hash refuses
p=os.path.join(root, 'nl.txt')
r=run(p, 'b\n', '0'*64)
assert r.returncode != 0, 'stale write succeeded'
# a symlink is refused
os.symlink(os.path.join(root, 'nl.txt'), os.path.join(root, 'write-link'))
r=run(os.path.join(root, 'write-link'), 'x', hashlib.sha256(b'a\n').hexdigest())
assert r.returncode != 0, 'write followed a symlink'
PY
[ $? -eq 0 ] || { echo 'FAIL write preservation/conflict tests'; fail=1; }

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
BOSUN_PARAM_group="$(id -gn)"; export BOSUN_PARAM_group
run_sh "$BIN/chgrp.sh" > "$OUT/chgrp.json" 2> "$OUT/chgrp.err"; check chgrp 0 $?
[ -d "$ROOT/made-dir" ] || { echo 'FAIL mkdir did not create the folder'; fail=1; }
[ -f "$ROOT/made-file" ] || { echo 'FAIL touch did not create the file'; fail=1; }
python3 - "$OUT/chown.json" "$OUT/chgrp.json" <<'PY'
import json, sys
for p in sys.argv[1:]:
    d=json.load(open(p)); assert d['ok'] is True, d
PY
[ $? -eq 0 ] || { echo 'FAIL chown/chgrp result'; fail=1; }
unset BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_path BOSUN_PARAM_owner BOSUN_PARAM_group BOSUN_PARAM_jail

# an upload cut mid-stream leaves neither a destination nor a temporary file
mkfifo "$ROOT/upload-fifo"
BOSUN_PARAM_dir="$ROOT"; export BOSUN_PARAM_dir
BOSUN_PARAM_name="partial-upload"; export BOSUN_PARAM_name
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/upload.sh" < "$ROOT/upload-fifo" > "$OUT/upload-cut.json" 2> "$OUT/upload-cut.err" & upid=$!
exec 8>"$ROOT/upload-fifo"
printf 'partial body' >&8
sleep 0.2
child=$(ps -o pid= --ppid "$upid" 2>/dev/null | head -1 | tr -d ' ')
[ -n "$child" ] && kill -TERM "$child" 2>/dev/null
exec 8>&-
wait "$upid" 2>/dev/null; ucode=$?
[ "$ucode" -ne 0 ] || { echo 'FAIL cut upload reported success'; fail=1; }
[ ! -e "$ROOT/partial-upload" ] || { echo 'FAIL cut upload left the destination'; fail=1; }
set -- "$ROOT"/.bosun-upload-*; [ "$1" = "$ROOT/.bosun-upload-*" ] || { echo 'FAIL cut upload left a temp file'; fail=1; }
unset BOSUN_PARAM_dir BOSUN_PARAM_name BOSUN_PARAM_jail

# search filters: an empty query lists all, kind and size narrow it, a future mtime finds nothing
BOSUN_PARAM_path="$ROOT"; export BOSUN_PARAM_path
BOSUN_PARAM_query=""; export BOSUN_PARAM_query
BOSUN_PARAM_kind=file; export BOSUN_PARAM_kind
BOSUN_PARAM_min_size=1; export BOSUN_PARAM_min_size
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/search.sh" > "$OUT/search-filter.json" 2> "$OUT/search-filter.err"; check search-filter 0 $?
python3 - "$OUT/search-filter.json" <<'PY'
import json, sys
d=json.load(open(sys.argv[1])); assert d['items'], d
assert all(i['kind']=='file' for i in d['items']), d['items']
PY
[ $? -eq 0 ] || { echo 'FAIL search kind/size filter'; fail=1; }
BOSUN_PARAM_modified_since=9999999999; export BOSUN_PARAM_modified_since
run_sh "$BIN/search.sh" > "$OUT/search-future.json" 2> "$OUT/search-future.err"; check search-future 0 $?
python3 - "$OUT/search-future.json" <<'PY'
import json, sys
d=json.load(open(sys.argv[1])); assert d['items']==[], d
PY
[ $? -eq 0 ] || { echo 'FAIL search mtime filter'; fail=1; }
unset BOSUN_PARAM_path BOSUN_PARAM_query BOSUN_PARAM_kind BOSUN_PARAM_min_size BOSUN_PARAM_modified_since BOSUN_PARAM_jail

# download-archive streams a tar.gz without a temporary file, including a hostile space name
BOSUN_PARAM_paths="$ROOT/sub/renamed
$ROOT/sub/space name"; export BOSUN_PARAM_paths
BOSUN_PARAM_jail="$ROOT"; export BOSUN_PARAM_jail
run_sh "$BIN/download_archive.sh" > "$OUT/download-archive.bin" 2> "$OUT/download-archive.err"; check download-archive 0 $?
python3 - "$OUT/download-archive.bin" <<'PY'
import io, json, sys, tarfile
b=open(sys.argv[1],'rb').read(); nl=b.index(b'\n')
h=json.loads(b[:nl]); assert h['name'].endswith('.tar.gz'), h
assert b[nl+1:nl+3] == b'\x1f\x8b', b[nl+1:nl+5]
names=tarfile.open(fileobj=io.BytesIO(b[nl+1:]), mode='r:gz').getnames()
assert any(n.endswith('space name') for n in names), names
PY
[ $? -eq 0 ] || { echo 'FAIL download archive header/body'; fail=1; }
unset BOSUN_PARAM_paths BOSUN_PARAM_jail

node "$HERE/check.js" "$OUT" "$ROOT" || fail=1

if [ "$fail" -ne 0 ]; then
  echo '--- list.err'; cat "$OUT/list.err" 2>/dev/null
  echo '--- jail.json'; cat "$OUT/jail.json" 2>/dev/null
  exit 1
fi
echo "files shell harness passed with $SH"
