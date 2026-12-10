#!/bin/sh
# File Manager: stream one file to the browser. The first line is a JSON header (name, size, type); the rest is the
# exact bytes. Parameters: path, jail. The route sends this stdout as the HTTP body and stops the process group when
# the request is aborted.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
check_existing "$path" || die "$ERR"
f=$CHECKED
[ -f "$f" ] || die "not a file"
name=$(printf '%s' "${f##*/}" | utf8_sanitize)
size=$(file_size "$f")
printf '{"name":%s,"size":%s,"type":%s}\n' "$(json_str "$name")" "${size:-0}" "$(json_str "$(mime_type "$f")")"
cat "$f"
