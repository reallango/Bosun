#!/bin/sh
# Docker (Linux), dataset: the expected file identity of a container and its last full and quick checks (no example
# paths; those need docker.manage and are served by identity_examples.sh). Cheap: one docker inspect and two state file
# reads. A quick check only looks at new writes, so it is kept apart from the full check instead of replacing it.
# Parameter: name.
fail() { echo "ERROR: $*"; exit 0; }
name=$BOSUN_PARAM_name
case "$name" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) fail 'invalid container name' ;; esac
[ "${#name}" -le 128 ] || fail 'invalid container name'
[ -n "${HOME:-}" ] || fail 'HOME is not set'
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then fail 'Docker is not available to this account (not installed, not running, or no access)'; fi
ident_audit_read "$name" /dev/null || fail "the container $name could not be read"
state="$HOME/.bosun/identity"
fullf="$state/$name.last.full.json"
quickf="$state/$name.last.quick.json"
legacyf="$state/$name.last.json"
full=''
quick=''
[ ! -f "$fullf" ] || full=$(cat "$fullf" 2>/dev/null)
[ ! -f "$quickf" ] || quick=$(cat "$quickf" 2>/dev/null)
# A result written before the two files existed is the quick one.
[ -n "$quick" ] || [ ! -f "$legacyf" ] || quick=$(cat "$legacyf" 2>/dev/null)

awk -v container="$name" -v uid="$IA_UID" -v gid="$IA_GID" -v umask="$IA_UMASK" -v emode="$IA_MODE" -v epreset="$IA_PRESET" \
  -v full="$full" -v quick="$quick" '
  function jesc(s,   o, i, c) {
    o = ""
    for (i = 1; i <= length(s); i++) {
      c = substr(s, i, 1)
      if (c == "\\") o = o "\\\\"
      else if (c == "\"") o = o "\\\""
      else if (c == "\n") o = o "\\n"
      else if (c == "\t") o = o "\\t"
      else if (c == "\r") o = o "\\r"
      else if (c in CTRL) o = o CTRL[c]
      else o = o c
    }
    return o
  }
  function jstr(text, key,   re, s) {
    re = "\"" key "\":\"([^\"\\\\]|\\\\.)*\""
    if (!match(text, re)) return ""
    s = substr(text, RSTART, RLENGTH)
    sub("^\"" key "\":\"", "", s)
    sub(/"$/, "", s)
    return s
  }
  function jnum(text, key,   re, s) {
    re = "\"" key "\":[0-9]+"
    if (!match(text, re)) return ""
    s = substr(text, RSTART, RLENGTH)
    sub("^\"" key "\":", "", s)
    return s
  }
  function jbool(text, key,   re, s) {
    re = "\"" key "\":(true|false)"
    if (!match(text, re)) return ""
    s = substr(text, RSTART, RLENGTH)
    sub("^\"" key "\":", "", s)
    return s
  }
  function block(text, key,   i, s) {
    i = index(text, "\"" key "\":{")
    if (i == 0) return ""
    s = substr(text, i + length(key) + 4)
    i = index(s, "}")
    if (i == 0) return ""
    return substr(s, 1, i - 1)
  }
  function numin(text, key,   re, s) {
    re = "\"" key "\":[0-9]+"
    if (!match(text, re)) return ""
    s = substr(text, RSTART, RLENGTH)
    sub("^\"" key "\":", "", s)
    return s
  }
  function obj(text,   checked, lmode, complete, partial, allun, nofolders, el, examined, note, counts, owner, group, mode, modewider, modenarrower, total, info) {
    if (text == "") return "null"
    checked = jstr(text, "checkedAt")
    lmode = jstr(text, "mode")
    complete = jbool(text, "complete"); if (complete == "") complete = "false"
    partial = jbool(text, "partial"); if (partial == "") partial = "false"
    allun = jbool(text, "allUnreadable"); if (allun == "") allun = "false"
    nofolders = jbool(text, "noFolders"); if (nofolders == "") nofolders = "false"
    el = jnum(text, "elapsedMs"); if (el == "") el = "0"
    examined = jnum(text, "examined"); if (examined == "") examined = "0"
    note = jstr(text, "note")
    counts = block(text, "counts")
    owner = numin(counts, "owner"); if (owner == "") owner = "0"
    group = numin(counts, "group"); if (group == "") group = "0"
    mode = numin(counts, "mode"); if (mode == "") mode = "0"
    modewider = numin(counts, "modeWider"); if (modewider == "") modewider = "0"
    modenarrower = numin(counts, "modeNarrower"); if (modenarrower == "") modenarrower = "0"
    total = numin(counts, "total"); if (total == "") total = "0"
    info = numin(counts, "info"); if (info == "") info = "0"
    return "{\"checkedAt\":\"" jesc(checked) "\",\"mode\":\"" jesc(lmode) "\",\"complete\":" complete ",\"partial\":" partial ",\"allUnreadable\":" allun ",\"noFolders\":" nofolders ",\"elapsedMs\":" el ",\"examined\":" examined ",\"counts\":{\"owner\":" owner ",\"group\":" group ",\"mode\":" mode ",\"modeWider\":" modewider ",\"modeNarrower\":" modenarrower ",\"total\":" total ",\"info\":" info "},\"note\":" (note == "" ? "null" : "\"" jesc(note) "\"") "}"
  }
  BEGIN {
    for (i = 1; i < 32; i++) CTRL[sprintf("%c", i)] = sprintf("\\u%04x", i)
    CTRL[sprintf("%c", 127)] = "\\u007f"
    has = (uid ~ /^[0-9]+$/ && gid ~ /^[0-9]+$/)
    if (!has) {
      printf "{\"container\":\"%s\",\"hasIdentity\":false,\"expected\":null,\"hasLast\":false,\"full\":null,\"quick\":null}\n", jesc(container)
      exit
    }
    um = (umask ~ /^[0-7][0-7][0-7]$/ || umask ~ /^[0-7][0-7][0-7][0-7]$/) ? "\"" umask "\"" : "null"
    expected = "{\"uid\":" (uid + 0) ",\"gid\":" (gid + 0) ",\"umask\":" um ",\"mode\":\"" jesc(emode) "\",\"preset\":\"" jesc(epreset) "\"}"
    fullobj = obj(full)
    quickobj = obj(quick)
    haslast = (fullobj != "null" || quickobj != "null") ? "true" : "false"
    printf "{\"container\":\"%s\",\"hasIdentity\":true,\"expected\":%s,\"hasLast\":%s,\"full\":%s,\"quick\":%s}\n", jesc(container), expected, haslast, fullobj, quickobj
  }
' 2>/dev/null
