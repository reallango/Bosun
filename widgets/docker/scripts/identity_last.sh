#!/bin/sh
# Docker (Linux), dataset: the expected file identity of a container and its last check (no example paths; those
# need docker.manage and are served by identity_examples.sh). Cheap: one docker inspect and one state file read.
# Parameter: name.
fail() { echo "ERROR: $*"; exit 0; }
name=$BOSUN_PARAM_name
case "$name" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) fail 'invalid container name' ;; esac
[ "${#name}" -le 128 ] || fail 'invalid container name'
[ -n "${HOME:-}" ] || fail 'HOME is not set'
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then fail 'Docker is not available to this account (not installed, not running, or no access)'; fi
ident_audit_read "$name" /dev/null || fail "the container $name could not be read"
lastf="$HOME/.bosun/identity/$name.last.json"
last=''
[ ! -f "$lastf" ] || last=$(cat "$lastf" 2>/dev/null)

awk -v container="$name" -v uid="$IA_UID" -v gid="$IA_GID" -v umask="$IA_UMASK" -v emode="$IA_MODE" -v epreset="$IA_PRESET" -v last="$last" '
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
  function jstr(key,   re, s) {
    re = "\"" key "\":\"([^\"\\\\]|\\\\.)*\""
    if (!match(last, re)) return ""
    s = substr(last, RSTART, RLENGTH)
    sub("^\"" key "\":\"", "", s)
    sub(/"$/, "", s)
    return s
  }
  function jnum(key,   re, s) {
    re = "\"" key "\":[0-9]+"
    if (!match(last, re)) return ""
    s = substr(last, RSTART, RLENGTH)
    sub("^\"" key "\":", "", s)
    return s
  }
  function jbool(key,   re, s) {
    re = "\"" key "\":(true|false)"
    if (!match(last, re)) return ""
    s = substr(last, RSTART, RLENGTH)
    sub("^\"" key "\":", "", s)
    return s
  }
  function block(key,   i, s) {
    i = index(last, "\"" key "\":{")
    if (i == 0) return ""
    s = substr(last, i + length(key) + 4)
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
  BEGIN {
    for (i = 1; i < 32; i++) CTRL[sprintf("%c", i)] = sprintf("\\u%04x", i)
    CTRL[sprintf("%c", 127)] = "\\u007f"
    has = (uid ~ /^[0-9]+$/ && gid ~ /^[0-9]+$/)
    if (!has) {
      printf "{\"container\":\"%s\",\"hasIdentity\":false,\"expected\":null,\"hasLast\":false,\"last\":null}\n", jesc(container)
      exit
    }
    um = (umask ~ /^[0-7][0-7][0-7]$/ || umask ~ /^[0-7][0-7][0-7][0-7]$/) ? "\"" umask "\"" : "null"
    expected = "{\"uid\":" (uid + 0) ",\"gid\":" (gid + 0) ",\"umask\":" um ",\"mode\":\"" jesc(emode) "\",\"preset\":\"" jesc(epreset) "\"}"
    if (last == "") {
      printf "{\"container\":\"%s\",\"hasIdentity\":true,\"expected\":%s,\"hasLast\":false,\"last\":null}\n", jesc(container), expected
      exit
    }
    checked = jstr("checkedAt")
    lmode = jstr("mode")
    complete = jbool("complete"); if (complete == "") complete = "false"
    partial = jbool("partial"); if (partial == "") partial = "false"
    el = jnum("elapsedMs"); if (el == "") el = "0"
    examined = jnum("examined"); if (examined == "") examined = "0"
    note = jstr("note")
    counts = block("counts")
    owner = numin(counts, "owner"); if (owner == "") owner = "0"
    group = numin(counts, "group"); if (group == "") group = "0"
    mode = numin(counts, "mode"); if (mode == "") mode = "0"
    total = numin(counts, "total"); if (total == "") total = "0"
    lastjson = "{\"checkedAt\":\"" jesc(checked) "\",\"mode\":\"" jesc(lmode) "\",\"complete\":" complete ",\"partial\":" partial ",\"elapsedMs\":" el ",\"examined\":" examined ",\"counts\":{\"owner\":" owner ",\"group\":" group ",\"mode\":" mode ",\"total\":" total "},\"note\":" (note == "" ? "null" : "\"" jesc(note) "\"") "}"
    printf "{\"container\":\"%s\",\"hasIdentity\":true,\"expected\":%s,\"hasLast\":true,\"last\":%s}\n", jesc(container), expected, lastjson
  }
' 2>/dev/null
