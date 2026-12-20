# Stream Probe

A small package for verifying the stream transport end to end, on Linux and on Windows. It has two actions:

- `probe_down` (download) writes exactly `size` deterministic bytes (byte `i` is `i mod 251`) after the header line
  `{"name":"probe.bin","type":"application/octet-stream","size":N}`. It does not touch the file system.
- `probe_up` (upload) reads the whole body, checks the byte count against `BOSUN_STREAM_SIZE`, computes SHA-256
  incrementally and discards the data. It writes nothing to disk. It prints one JSON line,
  `{"ok":true,"bytes":N,"sha256":"..."}`, or `{"error":"short upload: got N of M bytes"}` and exits 3 for a short body.

It also has a tiny `info` data source so the widget has something to show. The package declares `requires.api: 33`
(Windows stream actions and per-platform parameter patterns).

## Install

Import the folder with **Settings → Widget packages → Import** (or copy it into the widget packages directory) and add
a **Stream Probe** widget to a dashboard on the host you want to test.

## Exercise it with curl

Set these first:

```sh
export BOSUN_URL=https://bosun.example.com
export BOSUN_API_KEY=bosun_...          # an API key, or use the access_token session cookie instead
export SERVER_ID=...                    # the server's id
```

### Download

```sh
curl -fsS -H "Authorization: Bearer $BOSUN_API_KEY" \
  "$BOSUN_URL/api/servers/$SERVER_ID/widget-streams/stream_probe/probe_down?size=1048576" \
  -o probe.bin
wc -c probe.bin                          # 1048576 + the header line
```

The header line comes first. To check the body, skip it and verify every byte:

```sh
python3 - <<'PY'
import hashlib
data = open('probe.bin', 'rb').read()
nl = data.index(b'\n')
body = data[nl + 1:]
assert len(body) == 1048576, len(body)
assert all(b == i % 251 for i, b in enumerate(body))
print(data[:nl].decode(), hashlib.sha256(body).hexdigest())
PY
```

On Windows the same request uses the handle-backed streams in `probe_down.ps1`; a 2 GB `size` exercises the large
transfer path and the cancel behaviour (abort curl mid-transfer and confirm no `bosun-job-*.pid` is left in `%TEMP%`).

### Upload

```sh
head -c 1048576 /dev/urandom > probe-upload.bin
sha256sum probe-upload.bin
curl -fsS -X PUT -H "Authorization: Bearer $BOSUN_API_KEY" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @probe-upload.bin \
  "$BOSUN_URL/api/servers/$SERVER_ID/widget-streams/stream_probe/probe_up"
```

The response is `{"ok":true,"bytes":1048576,"sha256":"..."}` with the same digest as `sha256sum`.

A Windows host refuses an upload with no `Content-Length` (HTTP 411). To see it, force a chunked body:

```sh
curl -sS -X PUT -H "Authorization: Bearer $BOSUN_API_KEY" \
  -H "Content-Type: application/octet-stream" -H "Transfer-Encoding: chunked" \
  --data-binary @probe-upload.bin \
  "$BOSUN_URL/api/servers/$SERVER_ID/widget-streams/stream_probe/probe_up"
```

On Windows, `probe_up.ps1` compares the bytes it read from `$in` with `$env:BOSUN_STREAM_SIZE`. Kill curl mid-upload
and the script sees a normal end of input; it must answer `short upload` rather than accept a partial file.
