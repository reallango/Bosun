# >>> local image rows
# What this host knows locally about the images its containers run, as one JSON line:
#   BOSUN_REGISTRY_ROWS {"docker_images":N,"rows":[{"container","stack","service","image","image_id","local_digest","type","note","maybe","tag_id"}]}
# `image` is the reference the container was created from (`.Config.Image`), even when `docker ps` prints a bare id
# because the tag now points at another image; `image_id` is the image id it actually runs. `local_digest` is the
# RepoDigest for that reference ("" for a locally built image), `type` is normal, local, bosun, pinned or imageid, and
# `tag_id` is the image id the reference points to locally now (normal rows only). Bosun asks the registry itself over
# HTTPS, so this fragment never makes a network request, never reads a token and never writes a DOCKER_CONFIG. The
# caller sets $D (the docker command) and passes a temporary directory.
local_image_rows() {
  lr_tmp=$1
  lr_c="$lr_tmp/lc"; lr_c2="$lr_tmp/lc2"; lr_cid="$lr_tmp/lcid"; lr_repo="$lr_tmp/lirepo"; lr_rows="$lr_tmp/lrows"
  lr_refinfo="$lr_tmp/lrefinfo"; lr_tagids="$lr_tmp/ltagids"
  lr_S='|'; lr_FSEP='[|]'
  $D ps -a --no-trunc --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}' > "$lr_c" 2>/dev/null
  awk -F "$lr_FSEP" '$1 != "" { print }' "$lr_c" > "$lr_c2"
  lr_ids=$(cut -d "$lr_S" -f1 "$lr_c2" | tr '\n' ' ')
  if [ -n "$lr_ids" ]; then
    set -f; set -- $lr_ids; set +f
    $D inspect --type container --format "{{.Id}}$lr_S{{.Config.Image}}$lr_S{{.Image}}" "$@" > "$lr_cid" 2>/dev/null
  fi
  : > "$lr_repo"
  if [ -s "$lr_cid" ]; then
    lr_iids=$(cut -d "$lr_S" -f3 "$lr_cid" | sort -u | tr '\n' ' ')
    if [ -n "$lr_iids" ]; then
      set -f; set -- $lr_iids; set +f
      $D image inspect --format '{{.Id}}'"$lr_S"'{{json .RepoDigests}}'"$lr_S"'{{json (index . "Identity")}}' "$@" > "$lr_repo" 2>/dev/null
    fi
  fi
  awk -F "$lr_FSEP" -v cidF="$lr_cid" -v repoF="$lr_repo" -v S="$lr_S" '
    function idonly(v) { return v ~ /^sha256:[0-9a-fA-F]+$/ || (v ~ /^[0-9a-fA-F]+$/ && length(v) >= 12) }
    function repo_of(r,  pre, base) {
      sub(/@.*/, "", r)
      sub(/^index\.docker\.io\//, "", r); sub(/^registry-1\.docker\.io\//, "", r); sub(/^docker\.io\//, "", r); sub(/^library\//, "", r)
      if (index(r, "/") > 0) { pre = r; sub(/\/[^\/]*$/, "", pre); base = r; sub(/^.*\//, "", base); if (index(base, ":") > 0) { sub(/:.*/, "", base); r = pre "/" base } }
      else if (index(r, ":") > 0) sub(/:.*/, "", r)
      return r
    }
    function repo_digest(json, repo,  raw, n, a, i, d) {
      raw = json; gsub(/[]["]/, "", raw)
      n = split(raw, a, ",")
      for (i = 1; i <= n; i++) if (index(a[i], repo "@") == 1) { d = a[i]; sub(/^.*@/, "", d); return d }
      return ""
    }
    function host_of(repo,  first) {
      first = repo
      if (sub(/\/.*/, "", first) == 0) return ""
      if (first == "localhost" || first ~ /[.:]/) return first
      return ""
    }
    function own_digests(json, id,  raw, n, a, i, repo, dig) {
      raw = json; gsub(/[]["]/, "", raw)
      n = split(raw, a, ",")
      for (i = 1; i <= n; i++) {
        repo = a[i]; sub(/@.*/, "", repo)
        dig = a[i]; sub(/^.*@/, "", dig)
        if (host_of(repo) != "" || dig != id) return 0
      }
      return 1
    }
    BEGIN {
      while ((getline l < cidF) > 0) { split(l, a, FS); imgref[a[1]] = a[2]; imgid[a[1]] = a[3] }
      while ((getline l < repoF) > 0) {
        split(l, a, FS); repod[a[1]] = a[2]
        prov[a[1]] = (a[3] == "" || a[3] == "null") ? "unknown" : (index(a[3], "\"Pull\"") > 0 ? "pulled" : "local")
      }
    }
    {
      cid = $1; name = $2; stack = $4; service = $5
      ref = (imgref[cid] != "" ? imgref[cid] : $3)
      iid = imgid[cid]; repo = repo_of(ref); raw = repod[iid]; maybe = 0
      if (ref ~ /@sha256:/) { ld = ref; sub(/^.*@/, "", ld); type = "pinned"; note = "pinned by digest" }
      else if (idonly(ref)) { ld = ""; type = "imageid"; note = "created from an image ID" }
      else {
        ld = repo_digest(raw, repo)
        if (raw == "" || raw == "[]" || raw == "null" || (prov[iid] == "local" && own_digests(raw, iid))) {
          if (prov[iid] == "pulled") { type = "normal"; ld = ""; note = "no repo digest for this reference" }
          else { type = "local"; ld = ""; note = "built locally" }
        }
        else if (ld == "") { type = (prov[iid] == "pulled" ? "normal" : "local"); note = "no repo digest for this reference"; maybe = (prov[iid] != "pulled" && own_digests(raw, iid)) ? 1 : 0 }
        else if (repo == "bosun" || repo ~ /\/bosun$/) { type = "bosun"; note = "updated by Bosun\047s self-update" }
        else { type = "normal"; note = ""; maybe = (prov[iid] != "pulled" && own_digests(raw, iid)) ? 1 : 0 }
      }
      print name S ref S stack S service S ld S type S note S maybe S iid
    }
  ' "$lr_c2" > "$lr_rows"

  # The references Bosun may look up, once each, with their local digest and whether the image is a local build.
  awk -F "$lr_S" -v S="$lr_S" '
    function repo_of(r,  pre, base) {
      sub(/@.*/, "", r)
      sub(/^index\.docker\.io\//, "", r); sub(/^registry-1\.docker\.io\//, "", r); sub(/^docker\.io\//, "", r); sub(/^library\//, "", r)
      if (index(r, "/") > 0) { pre = r; sub(/\/[^\/]*$/, "", pre); base = r; sub(/^.*\//, "", base); if (index(base, ":") > 0) { sub(/:.*/, "", base); r = pre "/" base } }
      else if (index(r, ":") > 0) sub(/:.*/, "", r)
      return r
    }
    !seen[$2]++ { print $2 S $6 S $5 S repo_of($2) S $8 }
  ' "$lr_rows" > "$lr_refinfo"

  # The image id each tag currently points to locally. A container whose tag has moved to another image is out of date
  # even if the registry cannot be read, so keep that answer for the rows.
  : > "$lr_tagids"
  while IFS="$lr_S" read -r ref type ldig repo maybe; do
    [ "$type" = normal ] || continue
    tid=$($D image inspect --format '{{.Id}}' "$ref" 2>/dev/null | tr -d '\r')
    printf '%s|%s\n' "$ref" "$tid" >> "$lr_tagids"
  done < "$lr_refinfo"

  lr_di=$(awk -F "$lr_S" '
    function reg_of(r,   first) {
      sub(/@.*/, "", r)
      if (index(r, "/") > 0) { first = r; sub(/\/.*/, "", first); if (first == "localhost" || first ~ /[.:]/) return first }
      return "docker.io"
    }
    $6 == "normal" && reg_of($2) == "docker.io" { n++ }
    END { print n + 0 }
  ' "$lr_rows")
  awk -F "$lr_S" -v di="$lr_di" -v tF="$lr_tagids" '
    function esc(s,   o, n, k, c) {
      o = ""; n = length(s)
      for (k = 1; k <= n; k++) { c = substr(s, k, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c < " " || c == "\177") o = o ""; else o = o c }
      return o
    }
    BEGIN {
      while ((getline l < tF) > 0) { split(l, a, FS); tagid[a[1]] = a[2] }
      printf "BOSUN_REGISTRY_ROWS {\"docker_images\":%d,\"rows\":[", di; first = 1
    }
    {
      if (!first) printf ","; first = 0
      printf "{\"container\":\"%s\",\"stack\":\"%s\",\"service\":\"%s\",\"image\":\"%s\",\"image_id\":\"%s\",\"local_digest\":\"%s\",\"type\":\"%s\",\"note\":\"%s\",\"maybe\":%s,\"tag_id\":\"%s\"}", esc($1), esc($3), esc($4), esc($2), esc($9), esc($5), esc($6), esc($7), ($8 == 1 ? "true" : "false"), esc(tagid[$2])
    }
    END { print "]}" }
  ' "$lr_rows"
}
# <<< local image rows
