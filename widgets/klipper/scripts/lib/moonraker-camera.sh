# The camera of the printer (widget API level 36), shared by the widget's camera script and its summary dataset.
# Prepended by the runtime ("include") to the scripts that use it. It only defines functions: it prints nothing and runs
# nothing on its own. It brings its own small helpers and its own imports rather than the printer's shared reader,
# because a camera stream's program travels on the command line on a POSIX host and has to stay under 60 KB.
#
# The rules it keeps:
#  - the camera is the printer's own webcam, as Moonraker reports it: the picture comes from the printer's web server
#    (port 80 by default), never from Moonraker's own port;
#  - a relative address belongs to the printer's own web server, so it is resolved against the host of the Moonraker
#    address; an absolute one is used only when it names that same host (or a loopback address, which means the printer
#    itself), unless the widget's own `camera_url` setting names another address;
#  - no redirect is ever followed, no credential is ever read, written or printed, and at most 3 MB of one picture and
#    5 seconds per picture are allowed;
#  - one python3 process writes every frame: there is no process per picture, and it stops as soon as stdout closes.

moonraker_camera_common_py() {
  cat <<'BOSUN_MOONRAKER_CAMERA_COMMON_PY'
import json
import os
import re
import signal
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

CAMERA_DEFAULT_URL = "http://127.0.0.1:7125"
# The address a widget may hold: http or https, a host, an optional port, no path and no credentials.
CAMERA_URL_RE = re.compile(r"^https?://[A-Za-z0-9](?:[A-Za-z0-9.\-]{0,251}[A-Za-z0-9])?(?::[0-9]{1,5})?$")
CAMERA_TIMEOUT = 5.0
CAMERA_BUDGET = 20.0
CAMERA_LIST_PATH = "/server/webcams/list"
CAMERA_LIST_BYTES = 256 * 1024
MAX_PICTURE_BYTES = 3 * 1024 * 1024
DEFAULT_INTERVAL_MS = 5000
MAX_FAILURE_WAIT = 30.0
JPEG_START = b"\xff\xd8"
JPEG_END = b"\xff\xd9"
# A multipart streamer starts its next part with a boundary line. Only one right after a picture's end marker counts: the
# same three bytes also turn up by chance inside a picture.
BOUNDARY_RE = re.compile(b"\xff\xd9\\s*\n--")
LOOPBACK_NAMES = ("127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1")


class CamFetchError(Exception):
    """A read from Moonraker that did not answer with a JSON object: `kind` is what went wrong."""

    def __init__(self, kind, detail=""):
        Exception.__init__(self, kind)
        self.kind = kind
        self.detail = detail


class CameraError(Exception):
    """The camera cannot be watched at all: `key` names one plain sentence, `detail` fills it."""

    def __init__(self, key, *detail):
        Exception.__init__(self, key)
        self.key = key
        self.detail = detail


def cam_num(value):
    """A number from a printer's answer, or None."""
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


def cam_text(value, limit):
    """One line of text from a printer's answer, control characters turned into spaces, never longer than `limit`."""
    if value is None:
        return ""
    text = "".join(" " if ord(ch) < 0x20 or ord(ch) == 0x7F else ch for ch in str(value))
    return " ".join(text.split())[:limit]


def cam_result(document):
    """Moonraker wraps its answers as {"result": ...}; anything else is taken as it came."""
    if isinstance(document, dict) and isinstance(document.get("result"), dict):
        return document["result"]
    return document if isinstance(document, dict) else {}


def cam_opener():
    """An opener that ignores proxy variables and never follows a redirect: a printer answers, it does not forward."""

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    return urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


def cam_get_json(opener, base, path, deadline, limit=CAMERA_LIST_BYTES):
    """One read below the printer's address, as JSON. Never follows a redirect, never trusts a proxy variable."""
    left = min(CAMERA_TIMEOUT, max(1.0, deadline - time.monotonic()))
    request = urllib.request.Request(base + path, method="GET", headers={
        "Accept": "application/json",
        "User-Agent": "Bosun-Klipper-Widget/1.0",
        "Connection": "close",
    })
    try:
        with opener.open(request, timeout=left) as answer:
            raw = answer.read(limit + 1)
    except urllib.error.HTTPError as err:
        code = err.code
        try:
            err.close()
        except OSError:
            pass
        raise CamFetchError("http", str(code))
    except (urllib.error.URLError, socket.timeout, TimeoutError, OSError, ValueError):
        raise CamFetchError("network")
    if len(raw) > limit:
        raise CamFetchError("big")
    try:
        parsed = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        raise CamFetchError("json")
    if not isinstance(parsed, dict):
        raise CamFetchError("json")
    return parsed


def camera_param(name, default=""):
    value = os.environ.get("BOSUN_PARAM_" + name)
    if value is None:
        return default
    return value.strip()


def host_of(url):
    """The host of an address, lowercased and without brackets, or "" when it has none."""
    try:
        return (urllib.parse.urlsplit(url).hostname or "").strip("[]").lower()
    except ValueError:
        return ""


def is_loopback(host):
    """A loopback address means this host: the printer's own web server when Moonraker runs on the printer."""
    return host in LOOPBACK_NAMES or host.startswith("127.")


def printer_host(base):
    """The host of the printer's own web server: the Moonraker address's host, a loopback name spelled as one."""
    host = host_of(base)
    return "127.0.0.1" if is_loopback(host) else host


def webcams_of(document):
    """The webcams Moonraker lists: `/server/webcams/list` answers {"result": {"webcams": [...]}}."""
    cams = cam_result(document).get("webcams")
    if not isinstance(cams, list):
        return []
    return [cam for cam in cams if isinstance(cam, dict)]


def webcam_named(cams, name):
    """The webcam to use: the one the widget names, or the first enabled one. None when there is none."""
    if name:
        for cam in cams:
            if cam_text(cam.get("name"), 80) == name:
                if cam.get("enabled") is False:
                    raise CameraError("webcam_off", name)
                return cam
        return None
    for cam in cams:
        if cam.get("enabled") is not False:
            return cam
    return None
BOSUN_MOONRAKER_CAMERA_COMMON_PY
}

moonraker_camera_frames_py() {
  cat <<'BOSUN_MOONRAKER_CAMERA_FRAMES_PY'
CAMERA_NOTICES = {
    "bad_url": "The Moonraker address set on this widget is not valid, so the camera cannot be found.",
    "no_webcam": "The printer has no webcam configured in Moonraker.",
    "webcam_off": "The webcam \"%s\" is turned off in Moonraker.",
    "no_picture_url": "The webcam \"%s\" has no picture address in Moonraker.",
    "not_answering": "The camera at %s did not answer.",
}


def camera_sentence(err):
    template = CAMERA_NOTICES.get(err.key) or CAMERA_NOTICES["not_answering"]
    try:
        return template % err.detail if err.detail else template
    except TypeError:
        return CAMERA_NOTICES["not_answering"]


def camera_web_url(raw, base, allow_any_host):
    """One webcam address Moonraker reported, made absolute and safe, or "" when it may not be used.

    A relative address (`/webcam/?action=snapshot`) belongs to the printer's own web server, which is the host of the
    Moonraker address on port 80 -- never Moonraker's own port. An absolute address is kept only when it names that host
    (a loopback address in the printer's configuration means the printer itself), unless the widget's `camera_url`
    setting names another one explicitly. Credentials and fragments are dropped, never echoed."""
    if not isinstance(raw, str):
        return ""
    text = raw.strip()
    if not text or len(text) > 2000:
        return ""
    try:
        parts = urllib.parse.urlsplit(text)
    except ValueError:
        return ""
    query = ("?" + parts.query) if parts.query else ""
    scheme = (parts.scheme or "").lower()
    if not scheme:
        # A relative address is a path on the printer's own web server; anything with a host but no scheme is refused.
        if not text.startswith("/") or parts.netloc:
            return ""
        host = printer_host(base)
        if not host:
            return ""
        return "http://%s%s%s" % (host, parts.path or "/", query)
    if scheme not in ("http", "https"):
        return ""
    host = (parts.hostname or "").strip("[]").lower()
    if not host:
        return ""
    if not allow_any_host:
        if is_loopback(host):
            # The printer's own loopback address is the printer: read it where Moonraker itself runs.
            host = printer_host(base)
        elif host != host_of(base):
            return ""
    try:
        port = parts.port
    except ValueError:
        return ""
    if port is not None and not 0 < port < 65536:
        return ""
    if ":" in host:
        netloc = "[%s]" % host if port is None else "[%s]:%d" % (host, port)
    else:
        netloc = host if port is None else "%s:%d" % (host, port)
    return "%s://%s%s%s" % (scheme, netloc, parts.path or "/", query)


def trim_jpeg(data):
    """One JPEG: from its start marker to its last end marker. A streamer pads what follows, so it is dropped."""
    start = data.find(JPEG_START)
    if start < 0:
        return b""
    data = data[start:]
    end = data.rfind(JPEG_END)
    if end <= 0:
        return b""
    return data[: end + 2]


def read_picture(answer, streaming):
    """One JPEG out of an answer: the first complete part of an MJPEG stream, or the whole snapshot.

    Nothing after the last end marker of the picture is kept (streamers pad), and at most MAX_PICTURE_BYTES is read."""
    buffer = b""
    # `read1` answers with what has arrived, not with a full block: a stream that never ends would otherwise block until
    # the socket times out, and the part that did arrive would be lost with it.
    reader = getattr(answer, "read1", answer.read)
    while len(buffer) <= MAX_PICTURE_BYTES:
        try:
            chunk = reader(32768)
        except (socket.timeout, TimeoutError, OSError):
            break
        if not chunk:
            break
        buffer += chunk
        start = buffer.find(JPEG_START)
        if start < 0:
            # Keep two bytes: a start marker may be split across two reads.
            buffer = buffer[-2:]
            continue
        if start:
            buffer = buffer[start:]
        if not streaming:
            continue
        marker = BOUNDARY_RE.search(buffer, 2)
        if marker:
            return trim_jpeg(buffer[: marker.start() + 2])
        first = buffer.find(JPEG_END, 2)
        # A streamer without a boundary line: the picture ended, and what follows is padding.
        if first > 0 and len(buffer) > first + 2 + 65536:
            return trim_jpeg(buffer[: first + 2])
    return trim_jpeg(buffer)


def take_picture(opener, snapshot, stream):
    """One picture: from the snapshot address when the webcam has one, else one part of the stream. b"" when it failed."""
    for url, streaming in ((snapshot, False), (stream, True)):
        if not url:
            continue
        request = urllib.request.Request(url, method="GET", headers={
            "Accept": "image/jpeg",
            "User-Agent": "Bosun-Klipper-Widget/1.0",
            "Connection": "close",
        })
        try:
            with opener.open(request, timeout=CAMERA_TIMEOUT) as answer:
                picture = read_picture(answer, streaming)
        except (urllib.error.HTTPError, urllib.error.URLError, socket.timeout, TimeoutError, OSError, ValueError):
            continue
        if len(picture) > 128:
            return picture
    return b""


def write_frame(picture):
    """The frame protocol: a header line, then exactly that many bytes of the picture."""
    out = sys.stdout.buffer
    out.write(b"BOSUN-FRAME %d image/jpeg\n" % len(picture))
    out.write(picture)
    out.flush()


def camera_stop(signum, frame):
    """SIGTERM (Bosun stopping the stream) ends the process at once, with nothing left running."""
    raise SystemExit(0)


def camera_frames():
    """Write one picture every `interval_ms`, `count` of them (0 = until stopped)."""
    signal.signal(signal.SIGTERM, camera_stop)
    signal.signal(signal.SIGINT, camera_stop)
    base = (camera_param("moonraker_url") or CAMERA_DEFAULT_URL).rstrip("/")
    if not CAMERA_URL_RE.match(base):
        raise CameraError("bad_url")
    name = camera_param("camera_name")
    explicit = camera_param("camera_url")
    try:
        interval = max(0.0, float(camera_param("interval_ms", "") or DEFAULT_INTERVAL_MS)) / 1000.0
        count = max(0, int(float(camera_param("count", "") or 0)))
    except ValueError:
        interval, count = DEFAULT_INTERVAL_MS / 1000.0, 0
    opener = cam_opener()
    try:
        document = cam_get_json(opener, base, CAMERA_LIST_PATH, time.monotonic() + CAMERA_BUDGET, CAMERA_LIST_BYTES)
    except CamFetchError:
        raise CameraError("not_answering", printer_host(base) or "the printer")
    cam = webcam_named(webcams_of(document), name)
    if cam is None:
        raise CameraError("no_webcam")
    if explicit:
        snapshot = camera_web_url(explicit, base, allow_any_host=True)
        stream = ""
    else:
        snapshot = camera_web_url(cam.get("snapshot_url"), base, allow_any_host=False)
        stream = camera_web_url(cam.get("stream_url"), base, allow_any_host=False)
    if not snapshot and not stream:
        raise CameraError("no_picture_url", cam_text(cam.get("name"), 80) or "?")
    origin = urllib.parse.urlsplit(snapshot or stream).netloc or printer_host(base)

    written = 0
    failures = 0
    while not count or written < count:
        started = time.monotonic()
        picture = take_picture(opener, snapshot, stream)
        if picture:
            try:
                write_frame(picture)
            except (BrokenPipeError, OSError):
                # Bosun closed the stream: nothing left to write to, and nothing left running.
                os._exit(0)
            written += 1
            failures = 0
            wait = interval
        else:
            failures += 1
            if not written and failures >= 3:
                raise CameraError("not_answering", origin)
            # Three failed pictures in a row wait longer, up to half a minute: a camera that is rebooting is not
            # hammered, and the log does not fill with the same line.
            wait = min(MAX_FAILURE_WAIT, max(interval, 1.0) * (2 ** min(failures, 5)))
        if count and written >= count:
            break
        left = wait - (time.monotonic() - started)
        if left > 0:
            time.sleep(left)
    return 0


def camera_main(argv):
    mode = argv[1] if len(argv) > 1 else "frames"
    if mode != "frames":
        sys.stderr.write("Unknown camera mode.\n")
        return 2
    try:
        return camera_frames()
    except CameraError as err:
        sys.stderr.write(camera_sentence(err) + "\n")
        return 1


if __name__ == "__main__":
    sys.exit(camera_main(sys.argv))
BOSUN_MOONRAKER_CAMERA_FRAMES_PY
}

moonraker_camera_summary_py() {
  cat <<'BOSUN_MOONRAKER_CAMERA_SUMMARY_PY'
def camera_summary():
    """The camera block's own settings, for the `summary` dataset only: one request when a screen asks for the summary,
    never on a status poll. It says whether this widget has a camera, which webcam it is, and how the picture has to be
    turned and mirrored; the picture itself is never changed."""
    base = (camera_param("moonraker_url") or CAMERA_DEFAULT_URL).rstrip("/")
    if not CAMERA_URL_RE.match(base):
        return {"camera": {"configured": False}}
    opener = cam_opener()
    try:
        document = cam_get_json(opener, base, CAMERA_LIST_PATH, time.monotonic() + CAMERA_BUDGET, CAMERA_LIST_BYTES)
    except CamFetchError:
        return {"camera": {"configured": False}}
    try:
        cam = webcam_named(webcams_of(document), camera_param("camera_name"))
    except CameraError:
        return {"camera": {"configured": False}}
    if cam is None:
        return {"camera": {"configured": False}}
    rotation = int(cam_num(cam.get("rotation")) or 0) % 360
    return {"camera": {
        "configured": True,
        "name": cam_text(cam.get("name"), 80),
        "rotation": rotation if rotation in (0, 90, 180, 270) else 0,
        "flipHorizontal": cam.get("flip_horizontal") is True,
        "flipVertical": cam.get("flip_vertical") is True,
    }}
BOSUN_MOONRAKER_CAMERA_SUMMARY_PY
}

# The camera as a frame stream: one python3 process, standard library only. The address and the camera's own settings
# arrive in BOSUN_PARAM_*, which the runtime fills from the widget's settings, so they are never part of this text.
moonraker_camera() {
  { moonraker_camera_common_py; moonraker_camera_frames_py; } | python3 - frames
}
