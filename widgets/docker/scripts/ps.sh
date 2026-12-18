#!/bin/sh
# Docker (Linux): the containers of the host, one JSON object per line. The account Bosun connects
# with is in the docker group or can use sudo for docker; if neither works the widget says that Docker is not available.
# Only the fields the list shows are printed. Everyone with "See containers" gets this data (API keys too), so
# never add the start command, the labels, mounts or anything else that can carry secrets: those stay behind
# "Create and change containers" (the inspect script). The exceptions are the two WebUI labels: `bosun.webui` /
# `bosun.icon` and Unraid's `net.unraid.docker.webui` / `net.unraid.docker.icon`, and the file identity's
# `bosun.identity.uid` / `bosun.identity.gid`. Each WebUI label is read into its own field, validated as an http(s)
# URL (300 characters, no whitespace/control characters, no userinfo) and printed only as the final `WebUI` / `Icon`
# value. The two identity labels are only used to look up the container's last check and print a short `Identity`
# badge plus its `IdentityDetail` tooltip; their values are never printed. No other label is requested or printed.
# `docker ps` prints a bare image id when the tag the container was created from now points at another image.
# Read the configured reference (`.Config.Image`) for those containers, so the Image column and the update join
# keep working; `ImageId` carries the actual image id they run.
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then echo 'Docker is not available to this account (not installed, not running, or no access)' >&2; exit 3; fi
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
$D ps -a --no-trunc --format '{"ID":{{json .ID}},"Names":{{json .Names}},"Image":{{json .Image}},"State":{{json .State}},"Status":{{json .Status}},"Ports":{{json .Ports}},"CreatedAt":{{json .CreatedAt}},"RunningFor":{{json .RunningFor}},"ComposeProject":{{json (.Label "com.docker.compose.project")}},"ComposeService":{{json (.Label "com.docker.compose.service")}},"WebUI":{{json (.Label "bosun.webui")}},"Icon":{{json (.Label "bosun.icon")}},"UnraidWebUI":{{json (.Label "net.unraid.docker.webui")}},"UnraidIcon":{{json (.Label "net.unraid.docker.icon")}},"IdentityUid":{{json (.Label "bosun.identity.uid")}},"IdentityGid":{{json (.Label "bosun.identity.gid")}}}' > "$tmp/rows"

# The ids of the rows whose image is a bare id (a 64-character id, or its short form).
awk '
  function idonly(v) { return v ~ /^sha256:[0-9a-fA-F]+$/ || (v ~ /^[0-9a-fA-F]+$/ && length(v) >= 12) }
  {
    id = ""; img = ""
    if (match($0, /"ID":"[^"]*"/)) { id = substr($0, RSTART, RLENGTH); sub(/^"ID":"/, "", id); sub(/"$/, "", id) }
    if (match($0, /"Image":"[^"]*"/)) { img = substr($0, RSTART, RLENGTH); sub(/^"Image":"/, "", img); sub(/"$/, "", img) }
    if (id != "" && img != "" && idonly(img)) print id
  }
' "$tmp/rows" | sort -u > "$tmp/bare"

if [ -s "$tmp/bare" ]; then
  set -f; set -- $(cat "$tmp/bare"); set +f
  $D inspect --type container --format '{{.Id}}|{{.Config.Image}}|{{.Image}}' "$@" > "$tmp/facts" 2>/dev/null

  awk -F '|' -v factsF="$tmp/facts" '
    function esc(s,   o, n, k, c) {
      o = ""; n = length(s)
      for (k = 1; k <= n; k++) { c = substr(s, k, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c < " " || c == "\177") o = o ""; else o = o c }
      return o
    }
    BEGIN {
      while ((getline l < factsF) > 0) { split(l, a, FS); cfg[a[1]] = a[2]; iid[a[1]] = a[3] }
    }
    {
      line = $0; id = ""
      if (match(line, /"ID":"[^"]*"/)) { id = substr(line, RSTART, RLENGTH); sub(/^"ID":"/, "", id); sub(/"$/, "", id) }
      if (id in cfg && cfg[id] != "" && match(line, /"Image":"[^"]*"/)) {
        line = substr(line, 1, RSTART - 1) "\"Image\":\"" esc(cfg[id]) "\"" substr(line, RSTART + RLENGTH)
        if (iid[id] != "") line = substr(line, 1, length(line) - 1) ",\"ImageId\":\"" esc(iid[id]) "\"}"
      }
      print line
    }
  ' "$tmp/rows" > "$tmp/fixed"
else
  cat "$tmp/rows" > "$tmp/fixed"
fi

# Pick the WebUI/Icon value (bosun.* first, then Unraid's), validate it, and print only the two final fields.
awk '
  function jstr(key) { return "\"" key "\":\"([^\"\\\\]|\\\\.)*\"" }
  function hexval(h,   i, v, d) {
    v = 0
    for (i = 1; i <= length(h); i++) {
      d = index("0123456789abcdef", tolower(substr(h, i, 1))) - 1
      if (d < 0) return -1
      v = v * 16 + d
    }
    return v
  }
  # The docker {{json}} template escapes <, > and & (and quotes/backslashes): decode the escapes before validating, so a
  # URL with a query string is kept and a control character or quote is still refused.
  function unescape(s,   out, i, c, v) {
    out = ""
    while ((i = index(s, "\\")) > 0) {
      out = out substr(s, 1, i - 1)
      c = substr(s, i + 1, 1)
      if (c == "\"") out = out "\""
      else if (c == "\\") out = out "\\"
      else if (c == "/") out = out "/"
      else if (c == "b") out = out sprintf("%c", 8)
      else if (c == "f") out = out sprintf("%c", 12)
      else if (c == "n") out = out "\n"
      else if (c == "r") out = out "\r"
      else if (c == "t") out = out "\t"
      else if (c == "u" && length(s) >= i + 5) {
        v = hexval(substr(s, i + 2, 4))
        if (v >= 0 && v <= 127) out = out sprintf("%c", v)
        else out = out "\\u" substr(s, i + 2, 4)
        s = substr(s, i + 6)
        continue
      } else out = out "\\" c
      s = substr(s, i + 2)
    }
    return out s
  }
  function getstr(line, key,   re, s) {
    re = jstr(key)
    if (!match(line, re)) return ""
    s = substr(line, RSTART, RLENGTH)
    sub("^\"" key "\":\"", "", s)
    sub(/"$/, "", s)
    return unescape(s)
  }
  function okurl(v,   rest, slash, host) {
    if (v == "" || length(v) > 300) return 0
    if (v !~ /^https?:\/\//) return 0
    if (v ~ /[[:space:][:cntrl:]]/) return 0
    if (v ~ /["\\]/) return 0
    rest = substr(v, index(v, "://") + 3)
    slash = index(rest, "/")
    if (slash > 0) rest = substr(rest, 1, slash - 1)
    host = rest
    gsub(/\[IP\]/, "", host)
    gsub(/\[PORT:[0-9]+\]/, "", host)
    if (rest == "" || rest ~ /^[?#:]/ || host ~ /[\[\]]/) return 0
    if (index(rest, "@") > 0) return 0
    return 1
  }
  function setstr(line, key, val,   re, pre, post) {
    re = jstr(key)
    if (!match(line, re)) return line
    pre = substr(line, 1, RSTART - 1)
    post = substr(line, RSTART + RLENGTH)
    return pre "\"" key "\":\"" val "\"" post
  }
  function delkey(line, key,   re, pre, post) {
    re = "," jstr(key)
    if (!match(line, re)) {
      re = "," "\"" key "\":null"
      if (!match(line, re)) return line
    }
    pre = substr(line, 1, RSTART - 1)
    post = substr(line, RSTART + RLENGTH)
    return pre post
  }
  # The list badge stays short; the full count/time and the caveats go into IdentityDetail (the row tooltip).
  function bget(s, key,   re, t) {
    if (s == "") return ""
    re = "\"" key "\":\"([^\"\\\\]|\\\\.)*\""
    if (!match(s, re)) return ""
    t = substr(s, RSTART, RLENGTH)
    sub("^\"" key "\":\"", "", t)
    sub(/"$/, "", t)
    return t
  }
  function bbool(s, key,   re, t) {
    if (s == "") return ""
    re = "\"" key "\":(true|false)"
    if (!match(s, re)) return ""
    t = substr(s, RSTART, RLENGTH)
    sub("^\"" key "\":", "", t)
    return t
  }
  function btotal(s,   c) {
    if (s == "") return -1
    if (match(s, /"counts":\{[^}]*\}/)) {
      c = substr(s, RSTART, RLENGTH)
      if (match(c, /"total":[0-9]+/)) return substr(c, RSTART + 8, RLENGTH - 8) + 0
    }
    return -1
  }
  function binfo(s,   c) {
    if (s == "") return 0
    if (match(s, /"counts":\{[^}]*\}/)) {
      c = substr(s, RSTART, RLENGTH)
      if (match(c, /"info":[0-9]+/)) return substr(c, RSTART + 7, RLENGTH - 7) + 0
    }
    return 0
  }
  function btime(s,   t) {
    t = bget(s, "checkedAt")
    if (t == "") return "unknown"
    sub(/T/, " ", t)
    sub(/:[0-9][0-9]Z?$/, "", t)
    return t
  }
  function identity_badge(name,   home, qf, ff, lf, q, f, qt, ft, qi, fi, qc, fc, qp, fp, qa, fa, qn, fn, fts, qts, qnew, suffix, d) {
    IDENTITY_DETAIL = ""
    if (name !~ /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/) return ""
    home = ENVIRON["HOME"] "/.bosun/identity/"
    qf = home name ".last.quick.json"; ff = home name ".last.full.json"; lf = home name ".last.json"
    q = ""; f = ""
    if ((getline q < qf) <= 0) q = ""
    close(qf)
    if (q == "") { if ((getline q < lf) <= 0) q = ""; close(lf) }
    if ((getline f < ff) <= 0) f = ""
    close(ff)
    qt = btotal(q); if (qt < 0) q = ""
    ft = btotal(f); if (ft < 0) f = ""
    qi = binfo(q); fi = binfo(f)
    if (q == "" && f == "") { IDENTITY_DETAIL = "Not checked yet"; return "not checked" }
    qnew = (q != "" && f != "" && bget(q, "checkedAt") > bget(f, "checkedAt"))
    suffix = (qnew && qt > 0) ? " +" qt " new since" : ""
    if (f != "") {
      fc = bbool(f, "complete"); fp = bbool(f, "partial"); fa = bbool(f, "allUnreadable"); fn = bbool(f, "noFolders")
      fts = btime(f)
      if (fn == "true") { IDENTITY_DETAIL = "No writable folders to check in the full check (" fts ")"; return "no folders" }
      if (fa == "true") { IDENTITY_DETAIL = "Bosun\047s account cannot read this container\047s volume folders; named Docker volumes live under /var/lib/docker, which only root can read. Full check " fts "."; return "can\047t check" }
      if (ft > 0) {
        d = ft (ft == 1 ? " mismatch" : " mismatches") ", full check " fts
        if (fc == "false") d = d " (incomplete)"
        else if (fp == "true") d = d " (partial)"
        if (qnew && qt > 0) d = d "; " qt " new since quick check " btime(q)
        if (fi > 0) d = d "; " fi " stricter than expected (informational)"
        IDENTITY_DETAIL = d
        return ft (ft == 1 ? " mismatch" : " mismatches")
      }
      if (fc == "false") { IDENTITY_DETAIL = "Full check incomplete (" fts ")" suffix; return "check incomplete" }
      if (fp == "true") { IDENTITY_DETAIL = "Could not check all folders in the full check (" fts ")" suffix; return "check incomplete" }
      if (qnew && qt > 0) {
        IDENTITY_DETAIL = "0 mismatches at full check " fts "; " qt " new mismatches since quick check " btime(q)
        return qt " new since"
      }
      if (qnew && q != "" && (bbool(q, "complete") == "false" || bbool(q, "partial") == "true" || bbool(q, "allUnreadable") == "true" || bbool(q, "noFolders") == "true")) {
        IDENTITY_DETAIL = "Full check clean at " fts "; newer quick check incomplete (" btime(q) ")"
        return "check incomplete"
      }
      if (fi > 0) {
        IDENTITY_DETAIL = fi " item" (fi == 1 ? " is" : "s are") " stricter than the umask would give (informational)"
        return "OK"
      }
      IDENTITY_DETAIL = "No mismatches in the full check (" fts ")"
      return "identity OK"
    }
    qc = bbool(q, "complete"); qp = bbool(q, "partial"); qa = bbool(q, "allUnreadable"); qn = bbool(q, "noFolders"); qts = btime(q)
    if (qn == "true") { IDENTITY_DETAIL = "No writable folders to check in the quick check (" qts ")"; return "no folders" }
    if (qa == "true") { IDENTITY_DETAIL = "Bosun\047s account cannot read this container\047s volume folders; named Docker volumes live under /var/lib/docker, which only root can read. Quick check " qts "."; return "can\047t check" }
    if (qt > 0) { IDENTITY_DETAIL = qt (qt == 1 ? " new mismatch" : " new mismatches") ", quick check " qts; return qt (qt == 1 ? " new mismatch" : " new mismatches") }
    if (qc == "false") { IDENTITY_DETAIL = "Quick check incomplete (" qts ")"; return "check incomplete" }
    if (qp == "true") { IDENTITY_DETAIL = "Could not check all folders in the quick check (" qts ")"; return "check incomplete" }
    IDENTITY_DETAIL = "No new mismatches in the quick check (" qts "); new files only, run a full check to look at older files."
    if (qi > 0) IDENTITY_DETAIL = IDENTITY_DETAIL " " qi " stricter than expected (informational)."
    return "no new mismatches"
  }
  {
    line = $0
    w = getstr(line, "WebUI")
    if (!okurl(w)) w = getstr(line, "UnraidWebUI")
    if (!okurl(w)) w = ""
    i = getstr(line, "Icon")
    if (!okurl(i)) i = getstr(line, "UnraidIcon")
    if (!okurl(i)) i = ""
    line = setstr(line, "WebUI", w)
    line = setstr(line, "Icon", i)
    line = delkey(line, "UnraidWebUI")
    line = delkey(line, "UnraidIcon")
    iu = getstr(line, "IdentityUid")
    ig = getstr(line, "IdentityGid")
    b = ""
    if (iu ~ /^[0-9]+$/ && ig ~ /^[0-9]+$/) { n = getstr(line, "Names"); sub(/^\//, "", n); b = identity_badge(n) }
    line = delkey(line, "IdentityUid")
    line = delkey(line, "IdentityGid")
    if (b != "") line = substr(line, 1, length(line) - 1) ",\"Identity\":\"" b "\",\"IdentityDetail\":\"" IDENTITY_DETAIL "\"}"
    print line
  }
' "$tmp/fixed"
