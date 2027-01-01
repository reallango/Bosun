# Shared reader of the Klipper widget scripts, prepended by the runtime ("include"). It only defines functions: it
# prints nothing, runs nothing and writes nothing on the host. The programs are Python (standard library only, Python 3.9
# or newer, which every Klipper host has); they live in heredocs so they travel with the script text and need no file on
# the host.
#
# It holds the core both programs share — how one request is made (no redirect, no proxy, a capped answer) and how an
# answer is read — and the read-only reader this widget's data, its summary and its busy check print. It contains no
# write at all: the control program is scripts/lib/moonraker-control.sh, which reuses this core.

moonraker_core_py() {
  cat <<'BOSUN_MOONRAKER_CORE_PY'
# Klipper printer status through Moonraker (https://moonraker.readthedocs.io), standard library only.
# Read-only: every request is a GET of a fixed path below the address it is given. It never follows a redirect, keeps
# the proxy settings of the environment out of the request, reads at most 1 MB per answer, and prints one JSON object
# it shaped itself: no raw answer, no configuration content and no URL reaches the output.
import datetime
import json
import math
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_URL = "http://127.0.0.1:7125"
# http or https, a host or an IPv4 address, an optional port, and nothing else (no path, no query, no user, no slash).
URL_RE = re.compile(r"^https?://[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::[0-9]{1,5})?$")
REQUEST_TIMEOUT = 4.0
TOTAL_BUDGET = 10.0
MAX_ANSWER_BYTES = 1024 * 1024
MAX_TEXT = 300
MAX_LABEL = 60

ALWAYS_OBJECTS = ("webhooks", "print_stats", "virtual_sdcard", "display_status", "system_stats", "heater_bed")
EXTRUDER_RE = re.compile(r"^extruder([0-9]*)$")
HEATER_PREFIXES = ("heater_generic ", "temperature_fan ")
SENSOR_PREFIXES = ("temperature_sensor ", "temperature_host ")
FILAMENT_PREFIXES = ("filament_switch_sensor ", "filament_motion_sensor ")

NOTICE_BAD_URL = (
    "The Moonraker address set on this widget is not valid. Use the printer's address in the form http://host or "
    "http://192.168.1.50:7125, with no path and no trailing slash.")
NOTICE_UNREACHABLE = (
    "Moonraker is not reachable. Check that the printer is on and that Moonraker is running, and that the Moonraker "
    "address and port on this widget are right (the default is http://127.0.0.1:7125).")
NOTICE_TIMEOUT = (
    "Moonraker did not answer within 4 seconds. The printer may be busy; the widget tries again on the next refresh.")
NOTICE_SLOW = (
    "Moonraker took more than 10 seconds to answer this run. The printer may be busy; the widget tries again on the "
    "next refresh.")
NOTICE_LOGIN = (
    "Moonraker wants a login (HTTP 401). This widget reads without a password: allow unauthenticated access to its "
    "read-only endpoints (Moonraker's [authorization] trusted_clients) or turn the forced login off.")
NOTICE_REDIRECT = (
    "The address answered with a redirect. This widget never follows a redirect: set the Moonraker address to the "
    "address the redirect points at.")
NOTICE_TOO_BIG = "Moonraker sent more than 1 MB for one request, which this widget does not read."
NOTICE_BAD_ANSWER = (
    "Moonraker answered with something that is not JSON. Check that the address points at Moonraker (port 7125 by "
    "default) and not at another web server.")
NOTICE_HTTP = "Moonraker answered with an error (HTTP {}). Check Moonraker's log on the printer."
NOTICE_DISCONNECTED = (
    "Moonraker is running, but Klipper is not connected. Start Klipper on the printer (or check klippy.log) and the "
    "widget picks it up on the next refresh.")
NOTICE_STARTUP = "Klipper is starting. The widget shows the printer once Klipper is ready."
NOTICE_STOPPED = (
    "Klipper stopped with an error. Clear it in Mainsail or Fluidd (FIRMWARE_RESTART) and the widget shows the printer "
    "again.")
NOTICE_PRINT_ERROR = "The print stopped with an error. Clear it in Mainsail or Fluidd and start the print again."
NOTICE_UNKNOWN = (
    "The print state could not be read from Klipper, so this widget does not know whether the printer is idle or "
    "printing. It tries again on the next refresh.")
NOTICE_FAILED = (
    "The Klipper widget could not read Moonraker. Check the Moonraker address on this widget and Moonraker's log on "
    "the printer.")

STATE_LABELS = {
    "standby": "Idle",
    "unknown": "State unknown",
    "printing": "Printing",
    "paused": "Paused",
    "complete": "Complete",
    "cancelled": "Cancelled",
    "error": "Error",
}
STATE_TONES = {"printing": "success", "paused": "warning", "complete": "success", "error": "danger"}


class FetchError(Exception):
    """A request that did not give a JSON answer. `kind` says why, so the caller can pick a plain message."""

    def __init__(self, kind, detail=""):
        Exception.__init__(self, kind)
        self.kind = kind
        self.detail = detail


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse a redirect: the widget only reads the address it was configured with."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def make_opener():
    # ProxyHandler({}) keeps http_proxy, https_proxy and their uppercase forms out of the request.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


def get_json(opener, base, path, deadline, cap=MAX_ANSWER_BYTES):
    """GET one fixed path below the configured address and read it as JSON, at most `cap` bytes of it."""
    left = deadline - time.monotonic()
    if left <= 0.05:
        raise FetchError("budget")
    request = urllib.request.Request(base + path, method="GET", headers={
        "Accept": "application/json",
        "User-Agent": "Bosun-Klipper-Widget/1.0",
        "Connection": "close",
    })
    try:
        with opener.open(request, timeout=min(REQUEST_TIMEOUT, left)) as answer:
            raw = answer.read(cap + 1)
    except urllib.error.HTTPError as err:
        code = err.code
        try:
            err.close()
        except Exception:
            pass
        if 300 <= code < 400:
            raise FetchError("redirect")
        if code == 401:
            raise FetchError("login")
        if code == 503:
            raise FetchError("unavailable")
        raise FetchError("http", str(code))
    except urllib.error.URLError as err:
        if isinstance(getattr(err, "reason", None), (socket.timeout, TimeoutError)):
            raise FetchError("time")
        raise FetchError("unreachable")
    except (socket.timeout, TimeoutError):
        raise FetchError("time")
    except OSError:
        raise FetchError("unreachable")
    if len(raw) > cap:
        raise FetchError("toobig")
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        raise FetchError("badjson")


def failure(err):
    """The answer for a request that gave nothing to show."""
    if err.kind == "login":
        return {"available": False, "notice": NOTICE_LOGIN}
    if err.kind == "time":
        return {"available": False, "notice": NOTICE_TIMEOUT}
    if err.kind == "budget":
        return {"available": False, "notice": NOTICE_SLOW}
    if err.kind == "redirect":
        return {"available": False, "notice": NOTICE_REDIRECT}
    if err.kind == "toobig":
        return {"available": False, "notice": NOTICE_TOO_BIG}
    if err.kind == "badjson":
        return {"available": False, "notice": NOTICE_BAD_ANSWER}
    if err.kind == "http":
        return {"available": False, "notice": NOTICE_HTTP.format(err.detail)}
    return {"available": False, "notice": NOTICE_UNREACHABLE}


def disconnected(moonraker_version="", state_message=""):
    """Moonraker is up and answers, Klipper is not: nothing to print, but the widget itself is available."""
    out = {
        "available": True,
        "notice": NOTICE_DISCONNECTED,
        "state": "disconnected",
        "stateLabel": "Klipper not connected",
        "tone": "warning",
        "klipperState": "disconnected",
        "message": state_message,
        "extruders": [],
        "heaters": [],
        "sensors": [],
        "filament": [],
        # Klipper is not connected, so whether a print is running is unknown: only `ready` is known here.
        "flags": {"ready": 0},
    }
    if moonraker_version:
        out["moonrakerVersion"] = moonraker_version
    return out


def result_of(document):
    """Moonraker wraps its answers as {"result": ...}; anything else is taken as it came."""
    if isinstance(document, dict) and isinstance(document.get("result"), dict):
        return document["result"]
    return document if isinstance(document, dict) else {}


def dict_of(value):
    return value if isinstance(value, dict) else {}


def num(value):
    """A finite number from an answer. Booleans and strings are not numbers here."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if math.isfinite(value) else None


def clean_text(value, limit=MAX_TEXT):
    """A string from an answer: trimmed, without control characters (newlines and tabs stay), at most `limit` long."""
    if not isinstance(value, str):
        return ""
    kept = "".join(ch for ch in value if ch in "\n\t" or (ord(ch) >= 0x20 and ord(ch) != 0x7F))
    return kept.strip()[:limit]


def label_of(name):
    """A readable label from a Klipper object name ("chamber_temp" -> "Chamber temp")."""
    words = re.sub(r"[_.\-]+", " ", name).strip()
    return (words[:1].upper() + words[1:])[:MAX_LABEL] if words else ""


def objects_with_prefix(names, prefixes):
    """The (name without its prefix, full object name) pairs of the objects that start with one of `prefixes`."""
    out = []
    for name in names:
        for prefix in prefixes:
            if name.startswith(prefix) and len(name) > len(prefix):
                out.append((name[len(prefix):], name))
                break
    return out


def pick_objects(names):
    """The objects to ask for: the ones this printer has, in a stable order, and nothing else."""
    chosen = [name for name in ALWAYS_OBJECTS if name in names]
    if "fan" in names:
        chosen.append("fan")
    extruders = [name for name in names if EXTRUDER_RE.match(name)]
    extruders.sort(key=lambda name: int(EXTRUDER_RE.match(name).group(1) or -1))
    chosen.extend(extruders)
    for prefixes in (HEATER_PREFIXES, SENSOR_PREFIXES, FILAMENT_PREFIXES):
        chosen.extend(full for _short, full in sorted(objects_with_prefix(names, prefixes), key=lambda pair: pair[1]))
    return chosen


def extruder_label(name):
    match = EXTRUDER_RE.match(name)
    number = match.group(1) if match else ""
    if number in ("", "0"):
        return "Nozzle"
    return "Nozzle " + number


def add_temp(entry, obj):
    """The temperature and the target of one heater, plus the target as a person reads it: "200 °C", or "off"."""
    temp = num(obj.get("temperature"))
    target = num(obj.get("target"))
    if temp is not None:
        entry["temp"] = round(temp, 1)
    if target is not None:
        entry["target"] = round(target, 1)
        entry["targetLabel"] = "off" if target <= 0 else "%d \u00b0C" % round(target)


def progress_of(status):
    """The print progress as a fraction: virtual_sdcard first, display_status second."""
    for name in ("virtual_sdcard", "display_status"):
        value = num(dict_of(status.get(name)).get("progress"))
        if value is not None:
            return max(0.0, min(1.0, value))
    return None


def remaining_seconds(metadata, elapsed, progress, state):
    """What is left of the print: the slicer's estimate minus the time printed so far, else from the progress.
    None while that cannot be said (no file, not printing, or too early to extrapolate)."""
    if state not in ("printing", "paused"):
        return None
    estimated = num(dict_of(metadata).get("estimated_time"))
    if estimated is not None and estimated > 0 and elapsed is not None and elapsed >= 0:
        left = estimated - elapsed
        if left > 0:
            return int(round(left))
    if progress is not None and progress >= 0.05 and elapsed is not None and elapsed >= 30:
        left = elapsed * (1.0 - progress) / progress
        if 0 < left <= 7 * 86400:
            return int(round(left))
    return None


def disk_of(document):
    """Free space and used percentage from a directory answer, when Moonraker reports them."""
    usage = dict_of(document).get("disk_usage")
    if not isinstance(usage, dict):
        return None
    free = num(usage.get("free"))
    used = num(usage.get("used"))
    total = num(usage.get("total"))
    out = {}
    if free is not None:
        out["free"] = int(free)
    if used is not None and total is not None and total > 0:
        out["usedPct"] = round(used * 100.0 / total, 1)
    return out or None


def emit(document):
    text = json.dumps(document, separators=(",", ":"), ensure_ascii=False)
    try:
        data = text.encode("utf-8")
    except UnicodeEncodeError:
        # A name that is not valid Unicode (a surrogate) is escaped instead of written raw.
        data = json.dumps(document, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    sys.stdout.buffer.write(data + b"\n")
    sys.stdout.buffer.flush()


def human_duration(seconds):
    """A duration a person reads at a glance: "2 h 10 min", "45 min", "less than a minute"."""
    minutes = int(round(seconds / 60.0))
    if minutes < 1:
        return "less than a minute"
    hours, rest = divmod(minutes, 60)
    if hours and rest:
        return "%d h %d min" % (hours, rest)
    if hours:
        return "%d h" % hours
    return "%d min" % rest


def heater_name(name):
    """A readable name for a heater object: "Nozzle", "Nozzle 1", "Bed", "Chamber"."""
    if EXTRUDER_RE.match(name):
        return extruder_label(name)
    if name == "heater_bed":
        return "Bed"
    if name.startswith("heater_generic "):
        return label_of(name[len("heater_generic "):])
    return label_of(name)

# A listing of a big gcodes folder carries every file's metadata in one answer, so it is read with a higher cap than the
# small answers above. It is still a cap: a printer that sends more is refused, never half-read.
MAX_LIST_BYTES = 4 * 1024 * 1024
MAX_FILES = 2000
# The directory endpoint answers one folder, so the file list is a walk: at most this many folders, this many levels.
FILE_FOLDERS_MAX = 60
FILE_DEPTH_MAX = 5
PRINT_FILE_EXTENSIONS = (".gcode", ".g", ".gco", ".ufp")
DEFAULT_OUTPUT_CAP = 256 * 1024


def items_of(document):
    """The list of files an answer carries: Moonraker's `result` (a list for the file endpoints) or `result.files`."""
    if isinstance(document, dict):
        if isinstance(document.get("result"), list):
            return document["result"]
        files = result_of(document).get("files")
        if isinstance(files, list):
            return files
    return None


def item_path_of(item):
    """A file path from a Moonraker answer, or "" when it is not a name this package would ever act on: no absolute
    path, no parent segment, no hidden segment, no backslash and no control character."""
    if not isinstance(item, dict):
        return ""
    path = item.get("path")
    if not isinstance(path, str):
        return ""
    path = path.strip()
    if not path or len(path) > 300:
        return ""
    parts = path.split("/")
    if path.startswith("/") or ".." in parts or "\\" in path:
        return ""
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in path):
        return ""
    # A hidden file or folder (`.thumbs`, `.git`) is the printer's own business: it is not a print file, and Bosun does
    # not list it, walk into it or offer it to an agent.
    if any(part.startswith(".") for part in parts):
        return ""
    return path


def meta_field(item, key):
    """One metadata field of a file entry: Moonraker puts them beside the file (`extended=true`) and some versions
    nest them under `metadata`, so both are read."""
    meta = dict_of(item.get("metadata"))
    if key in meta:
        return meta[key]
    return item.get(key)


def iso_time(seconds):
    """An epoch time as the ISO 8601 string a table writes as "3h ago" (`ago` reads a date string as well as a number
    of milliseconds). None when it is not a time a printer could have reported."""
    value = num(seconds)
    if value is None or value <= 0:
        return None
    try:
        return datetime.datetime.fromtimestamp(value, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return None


def duration_label(seconds):
    """A length of time as a person reads it: "45 s", "12 min", "2h 10m". Never "0m"."""
    value = num(seconds)
    if value is None or value < 0:
        return ""
    total = int(round(value))
    if total < 60:
        return "%d s" % total
    minutes = total // 60
    if minutes < 60:
        return "%d min" % minutes
    hours, rest = minutes // 60, minutes % 60
    return "%dh %dm" % (hours, rest) if rest else "%dh" % hours


def single_name(raw):
    """One file or folder name inside a folder, or "" when it is not one this package would act on: no separator, no
    parent segment, no control character."""
    name = clean_text(raw, MAX_TEXT)
    if not name or name in (".", "..") or "/" in name or "\\" in name:
        return ""
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in name):
        return ""
    return name


def file_entry(item, prefix=None):
    """One print file as this package shows it: only the fields it reads, nothing of the raw answer. None for anything
    that is not a file (a directory, a link, a name this package would not act on).

    Moonraker's directory endpoint names a file without its folder, so `prefix` is the folder it was listed in; None
    reads a `path` from the item itself, which is what the plain file list carries."""
    if not isinstance(item, dict):
        return None
    if item.get("type") == "dir" or item.get("is_dir") is True:
        return None
    if prefix is None:
        path = item_path_of(item)
    else:
        name = single_name(item.get("filename")) or single_name(item.get("path"))
        path = (prefix + name) if name else ""
    if not path or path.endswith("/"):
        return None
    entry = {"path": path, "name": path.split("/")[-1], "printable": path.lower().endswith(PRINT_FILE_EXTENSIONS)}
    size = num(item.get("size"))
    if size is not None and size >= 0:
        entry["sizeBytes"] = int(size)
    modified = iso_time(item.get("modified"))
    if modified:
        entry["modified"] = modified
        entry["modifiedMs"] = int(num(item.get("modified")) * 1000)
    estimated = num(meta_field(item, "estimated_time"))
    if estimated is not None and estimated > 0:
        entry["estimatedSec"] = int(round(estimated))
        entry["estimatedLabel"] = duration_label(estimated)
    material = clean_text(meta_field(item, "filament_type"), 20).upper()
    weight = num(meta_field(item, "filament_weight_total"))
    length = num(meta_field(item, "filament_total"))
    if weight is not None and weight > 0:
        entry["filamentG"] = round(weight, 1)
        entry["filamentLabel"] = "%.1f g%s" % (weight, (" " + material) if material else "")
    elif length is not None and length > 0:
        entry["filamentMm"] = round(length)
        entry["filamentLabel"] = "%d mm%s" % (round(length), (" " + material) if material else "")
    slicer = clean_text(meta_field(item, "slicer"), 40)
    version = clean_text(meta_field(item, "slicer_version"), 20)
    if slicer:
        entry["slicer"] = (slicer + " " + version).strip() if version else slicer
    layer = num(meta_field(item, "layer_height"))
    if layer is not None and layer > 0:
        entry["layerHeight"] = round(layer, 3)
        entry["layerLabel"] = "%g mm" % round(layer, 3)
    # `print_start_time` is when this file was last printed; there is no `last_printed` field in Moonraker.
    printed = iso_time(meta_field(item, "print_start_time"))
    if printed:
        entry["lastPrinted"] = printed
        entry["lastPrintedMs"] = int(num(meta_field(item, "print_start_time")) * 1000)
    # The slicer's own pictures come with the metadata this listing already carries: no extra request is made for them.
    thumbs = meta_field(item, "thumbnails")
    if isinstance(thumbs, list) and any(isinstance(t, dict) and t.get("relative_path") for t in thumbs):
        entry["hasThumbnail"] = True
    return entry


def output_cap():
    """The byte budget Bosun gave this dataset (BOSUN_MAX_OUTPUT_BYTES), with the package's own floor."""
    try:
        cap = int(os.environ.get("BOSUN_MAX_OUTPUT_BYTES") or "")
    except ValueError:
        cap = 0
    return cap if cap > 4096 else DEFAULT_OUTPUT_CAP
BOSUN_MOONRAKER_CORE_PY
}

moonraker_read_py() {
  cat <<'BOSUN_MOONRAKER_READ_PY'
def collect():
    url = (os.environ.get("BOSUN_PARAM_moonraker_url") or "").strip() or DEFAULT_URL
    if not URL_RE.match(url):
        return {"available": False, "notice": NOTICE_BAD_URL}
    deadline = time.monotonic() + TOTAL_BUDGET
    opener = make_opener()

    # 1. Moonraker itself: is it there, and does it have Klipper?
    try:
        server = result_of(get_json(opener, url, "/server/info", deadline))
    except FetchError as err:
        return failure(err)
    moonraker_version = clean_text(server.get("moonraker_version"), 60)
    server_state = clean_text(server.get("klippy_state"), 20).lower()
    if server.get("klippy_connected") is False:
        return disconnected(moonraker_version)

    # 2. Klipper's own state and message. A 503 here is the "Klipper not connected" answer.
    printer = {}
    try:
        printer = result_of(get_json(opener, url, "/printer/info", deadline))
    except FetchError as err:
        if err.kind == "unavailable":
            return disconnected(moonraker_version)
        if err.kind != "http":
            return failure(err)
    state_message = clean_text(printer.get("state_message"))
    klipper_version = clean_text(printer.get("software_version"), 60) or clean_text(printer.get("klippy_version"), 60)

    # 3. Only the objects this printer has, so the query asks for nothing else.
    reason = ""
    objects = []
    try:
        listing = result_of(get_json(opener, url, "/printer/objects/list", deadline))
        names = listing.get("objects")
        if isinstance(names, list):
            objects = pick_objects([name for name in names if isinstance(name, str)])
    except FetchError as err:
        if err.kind == "unavailable":
            return disconnected(moonraker_version, state_message)
        if err.kind != "http":
            return failure(err)
        reason = NOTICE_HTTP.format(err.detail)

    # 4. One query for all of them.
    answered = None
    if objects:
        query = "/printer/objects/query?" + "&".join(urllib.parse.quote(name, safe="") for name in objects)
        try:
            asked = result_of(get_json(opener, url, query, deadline)).get("status")
            if isinstance(asked, dict):
                answered = asked
        except FetchError as err:
            if err.kind == "unavailable":
                return disconnected(moonraker_version, state_message)
            if err.kind != "http":
                return failure(err)
            reason = NOTICE_HTTP.format(err.detail)
    queried = answered is not None
    status = answered or {}

    stats = dict_of(status.get("print_stats"))
    print_state = clean_text(stats.get("state"), 20).lower()
    filename = clean_text(stats.get("filename"))
    elapsed = num(stats.get("print_duration"))
    progress = progress_of(status)
    # Without the answer to the object query there is no print state. That is not "idle": the printer may be printing,
    # and another feature may use this to decide whether a restart is safe.
    state_known = queried and bool(print_state)

    # 5. The file's metadata while a print runs: the slicer's estimate and layer count. A bonus request, so a refusal
    # or a slow answer only costs those two numbers.
    metadata = None
    if state_known and filename and print_state in ("printing", "paused", "complete"):
        try:
            metadata = result_of(get_json(
                opener, url, "/server/files/metadata?filename=" + urllib.parse.quote(filename, safe=""), deadline))
        except FetchError:
            metadata = None

    # 6. The gcodes disk, in every state where Klipper answers: a disk fills up over many prints, so its history should
    # not have holes. `extended=false` keeps the answer small (no per-file metadata).
    disk = None
    try:
        disk = disk_of(result_of(get_json(opener, url, "/server/files/directory?path=gcodes&extended=false", deadline)))
    except FetchError:
        disk = None

    klippy_state = clean_text(printer.get("state"), 20).lower() or server_state
    if not klippy_state:
        klippy_state = clean_text(dict_of(status.get("webhooks")).get("state"), 20).lower()

    # Klipper's own trouble comes first: a shut-down printer has nothing else worth showing.
    if klippy_state in ("shutdown", "error"):
        state = "error"
        label = "Klipper shutdown" if klippy_state == "shutdown" else "Klipper error"
        tone = "danger"
        notice = NOTICE_STOPPED
        message = state_message or clean_text(stats.get("message"))
    elif klippy_state == "startup":
        state = "startup"
        label = "Klipper starting"
        tone = "warning"
        notice = NOTICE_STARTUP
        message = state_message
    elif not state_known:
        state = "unknown"
        label = STATE_LABELS["unknown"]
        tone = "warning"
        notice = (reason + " " + NOTICE_UNKNOWN) if reason else NOTICE_UNKNOWN
        message = state_message
    else:
        state = print_state
        label = STATE_LABELS.get(state) or clean_text(print_state, 20).title() or STATE_LABELS["unknown"]
        tone = STATE_TONES.get(state, "")
        notice = NOTICE_PRINT_ERROR if state == "error" else ""
        message = clean_text(stats.get("message")) if state in ("error", "cancelled") else ""
        if state == "error" and not message:
            message = state_message

    progress_pct = None
    if state in ("printing", "paused") and progress is not None:
        progress_pct = round(progress * 100.0, 1)
    elif state == "complete":
        progress_pct = 100.0
    elapsed_sec = int(round(elapsed)) if elapsed is not None and elapsed > 0 and state in (
        "printing", "paused", "complete") else None
    remaining = remaining_seconds(metadata, elapsed, progress, state)

    # Layers: Klipper's own count first, else the slicer's layer count for this file. The current layer is only shown
    # when Klipper reports it: the Z position is not a reliable layer number.
    layer = None
    layers = None
    info = dict_of(stats.get("info"))
    total_layer = num(info.get("total_layer"))
    current_layer = num(info.get("current_layer"))
    if total_layer is not None and total_layer > 0:
        layers = int(total_layer)
    else:
        layer_count = num(dict_of(metadata).get("layer_count"))
        if layer_count is not None and layer_count > 0:
            layers = int(layer_count)
    if current_layer is not None and current_layer >= 0:
        layer = int(current_layer)
    if state not in ("printing", "paused", "complete"):
        layer = None
        layers = None

    extruders = []
    for name in [name for name in objects if EXTRUDER_RE.match(name)]:
        obj = dict_of(status.get(name))
        if not obj:
            continue
        entry = {"name": name, "label": extruder_label(name)}
        add_temp(entry, obj)
        extruders.append(entry)

    # Every heater in one list, the nozzles first: the Temperatures look shows it as one table.
    heaters = list(extruders)
    bed = None
    if isinstance(status.get("heater_bed"), dict):
        bed = {"name": "bed", "label": "Bed"}
        add_temp(bed, status["heater_bed"])
        heaters.append(bed)
    for short, full in objects_with_prefix(objects, HEATER_PREFIXES):
        obj = dict_of(status.get(full))
        if not obj:
            continue
        entry = {"name": short, "label": label_of(short)}
        add_temp(entry, obj)
        heaters.append(entry)

    # One entry per sensor name: Klipper lists the same sensor as both `temperature_host X` and
    # `temperature_sensor X`, and the first prefix here is the explicit definition.
    sensors = []
    seen_sensors = set()
    for prefix in SENSOR_PREFIXES:
        for short, full in sorted(objects_with_prefix(objects, (prefix,)), key=lambda pair: pair[1]):
            if short in seen_sensors:
                continue
            obj = dict_of(status.get(full))
            if not obj:
                continue
            seen_sensors.add(short)
            entry = {"name": short, "label": label_of(short)}
            temp = num(obj.get("temperature"))
            if temp is not None:
                entry["temp"] = round(temp, 1)
            sensors.append(entry)

    filament = []
    for short, full in objects_with_prefix(objects, FILAMENT_PREFIXES):
        obj = dict_of(status.get(full))
        if not obj:
            continue
        entry = {"name": short, "label": label_of(short)}
        if isinstance(obj.get("filament_detected"), bool):
            entry["detected"] = obj["filament_detected"]
        if isinstance(obj.get("enabled"), bool):
            entry["enabled"] = obj["enabled"]
        filament.append(entry)

    filament_out = 0
    for sensor in filament:
        if sensor.get("detected") is False and sensor.get("enabled") is not False:
            filament_out = 1

    fan_speed = num(dict_of(status.get("fan")).get("speed"))
    fan_pct = round(max(0.0, min(1.0, fan_speed)) * 100) if fan_speed is not None else None
    system = dict_of(status.get("system_stats"))
    mem_avail = num(system.get("memavail"))
    mem_avail_mb = round(mem_avail / 1024) if mem_avail is not None else None
    load = num(system.get("sysload"))

    flags = {"ready": 1 if klippy_state == "ready" else 0}
    if state_known or state == "error":
        flags["printing"] = 1 if state == "printing" else 0
        flags["paused"] = 1 if state == "paused" else 0
        flags["failed"] = 1 if state == "error" else 0
    if queried:
        flags["filamentOut"] = filament_out

    payload = {
        "available": True,
        "notice": notice,
        "state": state,
        "stateLabel": label,
        "tone": tone,
        "klipperState": klippy_state or "unknown",
        "message": message,
        "extruders": extruders,
        "heaters": heaters,
        "sensors": sensors,
        "filament": filament,
        # 0/1 so the history metrics can read them. A print state that was not read is left out instead of guessed:
        # another feature may use it to decide whether a restart is safe.
        "flags": flags,
    }
    if filename:
        payload["filename"] = filename
    if progress_pct is not None:
        payload["progressPct"] = progress_pct
    if elapsed_sec is not None:
        payload["elapsedSec"] = elapsed_sec
    if remaining is not None:
        payload["remainingSec"] = remaining
        # The same time as words, for the places a view cannot format a number (a tile's sub-line).
        payload["remainingLabel"] = human_duration(remaining)
    if layer is not None:
        payload["layer"] = layer
    if layers is not None:
        payload["layers"] = layers
    if bed is not None:
        payload["bed"] = bed
    if extruders:
        payload["nozzle"] = extruders[0]
    if fan_pct is not None:
        payload["fanPct"] = fan_pct
    if klipper_version:
        payload["klipperVersion"] = klipper_version
    if moonraker_version:
        payload["moonrakerVersion"] = moonraker_version
    if mem_avail_mb is not None:
        payload["memAvailMb"] = mem_avail_mb
    if load is not None:
        payload["load"] = round(load, 2)
    if disk:
        if "free" in disk:
            payload["diskFreeBytes"] = disk["free"]
        if "usedPct" in disk:
            payload["diskUsedPct"] = disk["usedPct"]
    return payload


def summarise(full):
    """The small answer of the `summary` dataset: the state and the numbers an MCP caller asks for, nothing else."""
    out = {}
    for key in ("available", "notice", "state", "stateLabel", "tone", "klipperState", "message", "filename",
                "progressPct", "elapsedSec", "remainingSec", "remainingLabel", "layer", "layers", "klipperVersion",
                "moonrakerVersion", "heaters"):
        if key in full:
            out[key] = full[key]
    if full.get("nozzle"):
        out["nozzle"] = full["nozzle"]
    if full.get("bed"):
        out["bed"] = full["bed"]
    if full.get("flags"):
        out["flags"] = full["flags"]
    return out


GUARD_OBJECTS = ("print_stats", "idle_timeout", "virtual_sdcard", "heater_bed")
# The print states this check understands. Anything else is unknown, which blocks.
KNOWN_PRINT_STATES = ("standby", "printing", "paused", "complete", "cancelled", "error")
DEFAULT_LABEL = "Klipper printer"


def guard_label(raw):
    """The label Bosun shows for this check: the printer's name from the settings, or the package's own."""
    text = " ".join(clean_text(raw, MAX_LABEL).split())
    return text or DEFAULT_LABEL


def guard_answer(label, busy, reason):
    """The one object the busy check prints. `busy` is true, false, or None when this check cannot tell."""
    return {"busy": busy, "label": label, "reason": reason}


def address_addresses(url):
    """The IP addresses the configured host resolves to, or None when the name does not resolve at all."""
    host = urllib.parse.urlsplit(url).hostname or ""
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    except (OSError, UnicodeError):
        return None
    return sorted({info[4][0] for info in infos if info[4] and info[4][0]})


def is_own_address(address):
    """Whether this machine holds `address`: loopback, or an address a socket here can bind to."""
    if address.startswith("127.") or address in ("::1", "0:0:0:0:0:0:0:1"):
        return True
    sock = None
    try:
        sock = socket.socket(socket.AF_INET6 if ":" in address else socket.AF_INET, socket.SOCK_STREAM)
        sock.bind((address, 0))
        return True
    except OSError:
        return False
    finally:
        if sock is not None:
            sock.close()


def guard_objects(names):
    """The objects the busy check asks for: what says whether a print, a macro or a heater is running."""
    chosen = [name for name in GUARD_OBJECTS if name in names]
    extruders = [name for name in names if EXTRUDER_RE.match(name)]
    extruders.sort(key=lambda name: int(EXTRUDER_RE.match(name).group(1) or -1))
    chosen.extend(extruders)
    chosen.extend(full for _short, full in sorted(objects_with_prefix(names, ("heater_generic ",)),
                                                 key=lambda pair: pair[1]))
    return chosen


def print_facts(stats, progress):
    """The file and the percentage of a print, each only when it is known."""
    parts = []
    filename = clean_text(stats.get("filename"), 120)
    if filename:
        parts.append(filename)
    if progress is not None:
        parts.append("%d%%" % round(progress * 100))
    return parts


def printing_reason(stats, progress):
    """Why a running print is worth waiting for. The slicer's estimate is not read here, so the time left is the
    estimate from the progress (the same one the widget shows), and it is left out when that cannot be said."""
    parts = print_facts(stats, progress)
    left = remaining_seconds(None, num(stats.get("print_duration")), progress, "printing")
    if left is not None:
        parts.append("about %s left" % human_duration(left))
    return "printing " + ", ".join(parts) if parts else "a print is running"


def guard(label):
    """The busy check: whether stopping this host now would destroy work in progress on the printer.

    The rules, in order: a printer on another machine is not affected (no request at all); Moonraker or Klipper trouble
    is `None` (cannot tell, which blocks); a shut-down Klipper has already lost the print; a running or paused print is
    busy; a printer running commands or holding a heater at a target is busy; otherwise it is free. Nothing is ever
    reported free on missing data.
    """
    url = (os.environ.get("BOSUN_PARAM_moonraker_url") or "").strip() or DEFAULT_URL
    if not URL_RE.match(url):
        return guard_answer(label, None, NOTICE_BAD_URL)

    # a. A printer on another machine keeps printing when this server restarts: nothing to ask, nothing to send.
    addresses = address_addresses(url)
    if not addresses:
        return guard_answer(label, None, "The printer's address does not resolve to an IP address, so Bosun cannot "
                            "tell whether the printer is this machine.")
    if not any(is_own_address(address) for address in addresses):
        return guard_answer(label, False, "The printer is on another machine (%s), so restarting this server does not "
                            "stop it." % addresses[0])

    deadline = time.monotonic() + TOTAL_BUDGET
    opener = make_opener()

    # b. Moonraker itself, then the state of Klipper.
    try:
        server = result_of(get_json(opener, url, "/server/info", deadline))
    except FetchError as err:
        return guard_answer(label, None, failure(err)["notice"])
    if server.get("klippy_connected") is False:
        return guard_answer(label, None, NOTICE_DISCONNECTED)
    klippy_state = clean_text(server.get("klippy_state"), 20).lower()
    if not klippy_state:
        # Moonraker did not say: Klipper's own answer decides. This is the only time a second request is needed here.
        try:
            printer = result_of(get_json(opener, url, "/printer/info", deadline))
        except FetchError as err:
            if err.kind == "unavailable":
                return guard_answer(label, None, NOTICE_DISCONNECTED)
            return guard_answer(label, None, failure(err)["notice"])
        klippy_state = clean_text(printer.get("state"), 20).lower()

    # c. A shut-down Klipper has already lost the print: nothing left to protect.
    if klippy_state in ("shutdown", "error"):
        return guard_answer(label, False, "Klipper is in %s, so no print is running." % klippy_state)
    if klippy_state in ("disconnected", "startup"):
        return guard_answer(label, None, NOTICE_DISCONNECTED if klippy_state == "disconnected" else NOTICE_STARTUP)
    if klippy_state != "ready":
        return guard_answer(label, None, "Klipper reported the state \"%s\", which this check does not know."
                            % klippy_state)

    # The objects this printer has, then one query for them. No file metadata and no disk: this check is about now.
    try:
        listing = result_of(get_json(opener, url, "/printer/objects/list", deadline))
    except FetchError as err:
        return guard_answer(label, None, failure(err)["notice"])
    names = listing.get("objects")
    if not isinstance(names, list):
        return guard_answer(label, None, "Moonraker did not list this printer's objects, so Bosun cannot tell what it "
                            "is doing.")
    objects = guard_objects([name for name in names if isinstance(name, str)])
    if "print_stats" not in objects:
        return guard_answer(label, None, "Klipper does not report print_stats, so Bosun cannot tell whether a print is "
                            "running.")
    query = "/printer/objects/query?" + "&".join(urllib.parse.quote(name, safe="") for name in objects)
    try:
        status = result_of(get_json(opener, url, query, deadline)).get("status")
    except FetchError as err:
        return guard_answer(label, None, failure(err)["notice"])
    if not isinstance(status, dict):
        return guard_answer(label, None, "Moonraker did not answer the object query, so Bosun cannot tell what the "
                            "printer is doing.")
    for name in objects:
        if not isinstance(status.get(name), dict):
            return guard_answer(label, None, "Klipper did not report %s, so Bosun cannot tell what the printer is "
                                "doing." % heater_name(name))

    # d. A print that is running or paused is work in progress.
    stats = dict_of(status.get("print_stats"))
    print_state = clean_text(stats.get("state"), 20).lower()
    if not print_state:
        return guard_answer(label, None, "Klipper did not report the print state, so Bosun cannot tell whether a "
                            "print is running.")
    progress = progress_of(status)
    if print_state == "printing":
        return guard_answer(label, True, printing_reason(stats, progress))
    if print_state == "paused":
        parts = print_facts(stats, progress)
        return guard_answer(label, True, "a print is paused" + (": " + ", ".join(parts) if parts else ""))
    if print_state not in KNOWN_PRINT_STATES:
        return guard_answer(label, None, "Klipper reported the print state \"%s\", which this check does not know."
                            % print_state)

    # e. No print, but Klipper is running commands: a calibration, a macro, a manual move.
    if "idle_timeout" in objects:
        idle_state = clean_text(dict_of(status.get("idle_timeout")).get("state"), 20).lower()
        if idle_state == "printing":
            return guard_answer(label, True, "the printer is running commands (a calibration, a macro or a manual "
                                "move)")

    # f. A heater with a target: cutting power to a hot nozzle's fan can clog it. The nozzles lead, as everywhere else.
    heaters = [name for name in objects if EXTRUDER_RE.match(name)]
    heaters += [name for name in objects if name == "heater_bed"]
    heaters += [name for name in objects if name.startswith("heater_generic ")]
    hot = []
    for name in heaters:
        target = num(dict_of(status.get(name)).get("target"))
        if target is None:
            return guard_answer(label, None, "Klipper did not say whether %s is heating, so Bosun cannot tell whether "
                                "a heater is on." % heater_name(name))
        if target > 0:
            hot.append("%s %d \u00b0C" % (heater_name(name), round(target)))
    if hot:
        listed = ", ".join(hot[:3]) + (" and %d more" % (len(hot) - 3) if len(hot) > 3 else "")
        return guard_answer(label, True, "a heater is on (%s)" % listed)

    # g. Nothing running, nothing heating, and every answer read.
    return guard_answer(label, False, "no print is running and no heater is on.")


HISTORY_LABELS = {"completed": "Completed", "cancelled": "Cancelled", "in_progress": "In progress",
                  "interrupted": "Interrupted", "error": "Error", "started": "Started"}
NOTICE_HISTORY = (
    "This printer does not report its print history. Moonraker's `history` component has to be enabled in "
    "moonraker.conf for it to be shown.")


def printer_url():
    """The Moonraker address from the widget's own settings, never from a caller."""
    url = (os.environ.get("BOSUN_PARAM_moonraker_url") or "").strip() or DEFAULT_URL
    return url if URL_RE.match(url) else ""


def walk_files(opener, url, deadline):
    """Every print file below gcodes with its slicer metadata, one request per folder.

    `/server/files/list` carries no metadata at all (it ignores `extended`), so the metadata comes from
    `/server/files/directory?extended=true`, which answers one folder: the walk reads the folders it finds below gcodes,
    skipping the hidden ones, at most FILE_FOLDERS_MAX folders and FILE_DEPTH_MAX levels deep and never past the budget.
    Returns (rows by path, the disk usage, whether every folder was read, the plain sentence when nothing was read)."""
    rows = {}
    disk = None
    queue = [("gcodes", "", 0)]
    folders = 0
    while queue:
        folder, prefix, depth = queue.pop(0)
        if folders >= FILE_FOLDERS_MAX or time.monotonic() > deadline - 1.0:
            return rows, disk, False, ""
        path = "/server/files/directory?path=" + urllib.parse.quote(folder, safe="/") + "&extended=true"
        try:
            answer = result_of(get_json(opener, url, path, deadline, MAX_LIST_BYTES))
        except FetchError as err:
            if not rows:
                return rows, disk, False, failure(err)["notice"]
            return rows, disk, False, ""
        folders += 1
        if disk is None:
            disk = disk_of(answer)
        files = answer.get("files")
        for item in files if isinstance(files, list) else []:
            entry = file_entry(item, prefix)
            if entry is not None:
                rows[entry["path"]] = entry
        dirs = answer.get("dirs")
        for item in dirs if isinstance(dirs, list) else []:
            name = single_name(dict_of(item).get("dirname"))
            if not name or name.startswith(".") or depth + 1 > FILE_DEPTH_MAX:
                continue
            queue.append((folder + "/" + name, prefix + name + "/", depth + 1))
    return rows, disk, True, ""


def files_payload():
    """The print files under gcodes, with the slicer's metadata, from the printer's own directory listing."""
    url = printer_url()
    if not url:
        return {"available": False, "notice": NOTICE_BAD_URL}
    deadline = time.monotonic() + TOTAL_BUDGET
    opener = make_opener()
    rows, disk, complete, reason = walk_files(opener, url, deadline)
    if not rows and reason:
        return {"available": False, "notice": reason}
    incomplete = ""
    if not complete:
        # The folders the walk did not reach: the plain list names them all, without their metadata.
        incomplete = ("This printer has more folders than Bosun reads in one look, so some files are listed without "
                      "their slicer's details.")
        try:
            listing = get_json(opener, url, "/server/files/list?root=gcodes", deadline, MAX_LIST_BYTES)
        except FetchError as err:
            if not rows:
                return {"available": False, "notice": failure(err)["notice"]}
            listing = None
        items = listing.get("result") if isinstance(listing, dict) else None
        for item in items if isinstance(items, list) else []:
            entry = file_entry(item)
            if entry is not None and entry["path"] not in rows:
                rows[entry["path"]] = entry
    if not rows:
        return {"available": False, "notice": reason or NOTICE_UNKNOWN}
    rows = sorted(rows.values(), key=lambda row: row["path"].lower())
    payload = {"available": True, "notice": "", "count": len(rows), "files": rows[:MAX_FILES]}
    if len(rows) > MAX_FILES:
        payload["truncated"] = 1
    # The answer has to fit the budget Bosun gave this dataset, so the last rows are dropped rather than the JSON cut.
    cap = output_cap() - 1024
    keep = payload["files"]
    while True:
        payload["files"] = keep
        payload["shown"] = len(keep)
        if len(json.dumps(payload, separators=(",", ":"), ensure_ascii=True)) <= cap or len(keep) <= 1:
            break
        keep = keep[: max(1, len(keep) * 3 // 4)]
    payload["files"] = keep
    payload["shown"] = len(keep)
    if payload["shown"] < payload["count"]:
        payload["notice"] = ("This printer has %d print files; %d are shown." % (payload["count"], payload["shown"]))
    elif incomplete:
        payload["notice"] = incomplete
    if disk:
        if "free" in disk:
            payload["diskFreeBytes"] = disk["free"]
        if "usedPct" in disk:
            payload["diskUsedPct"] = disk["usedPct"]
    return payload


def history_payload():
    """The printer's last print jobs, as Moonraker's history component reports them."""
    url = printer_url()
    if not url:
        return {"available": False, "notice": NOTICE_BAD_URL}
    deadline = time.monotonic() + TOTAL_BUDGET
    opener = make_opener()
    try:
        document = result_of(get_json(opener, url, "/server/history/list?limit=20", deadline))
    except FetchError as err:
        if err.kind == "http":
            return {"available": False, "notice": NOTICE_HISTORY}
        return {"available": False, "notice": failure(err)["notice"]}
    jobs = document.get("jobs")
    if not isinstance(jobs, list):
        return {"available": False, "notice": NOTICE_HISTORY}
    rows = []
    for job in jobs[:20]:
        if not isinstance(job, dict):
            continue
        row = {"file": clean_text(job.get("filename"), 200)}
        status = clean_text(job.get("status"), 20).lower() or "unknown"
        row["status"] = status
        row["statusLabel"] = HISTORY_LABELS.get(status, status[:1].upper() + status[1:])
        duration = num(job.get("print_duration"))
        if duration is None:
            duration = num(job.get("total_duration"))
        if duration is not None and duration >= 0:
            row["durationSec"] = int(round(duration))
            row["durationLabel"] = duration_label(duration)
        started = iso_time(job.get("start_time"))
        if started:
            row["started"] = started
            row["startedMs"] = int(num(job.get("start_time")) * 1000)
        filament = num(job.get("filament_used"))
        if filament is not None and filament >= 0:
            row["filamentLabel"] = "%d mm" % round(filament)
        rows.append(row)
    return {"available": True, "notice": "", "count": len(rows), "jobs": rows}


def main(argv):
    mode = argv[1] if len(argv) > 1 else "status"
    if mode in ("files", "history"):
        try:
            payload = files_payload() if mode == "files" else history_payload()
        except Exception:
            # Nothing of the failure text reaches the output: it can hold the address or an answer's content.
            import traceback
            traceback.print_exc()
            payload = {"available": False, "notice": NOTICE_FAILED}
        emit(payload)
        return 0
    if mode == "guard":
        label = guard_label(os.environ.get("BOSUN_PARAM_title"))
        try:
            answer = guard(label)
        except Exception:
            # Nothing of the failure text reaches the output: it can hold the address or an answer's content.
            import traceback
            traceback.print_exc()
            answer = guard_answer(label, None, NOTICE_FAILED)
        emit(answer)
        return 0
    try:
        full = collect()
    except Exception:
        # Nothing of the failure text reaches the output: it can hold the address or an answer's content.
        import traceback
        traceback.print_exc()
        emit({"available": False, "notice": NOTICE_FAILED})
        return 0
    if mode != "summary":
        emit(full)
        return 0
    payload = summarise(full)
    # The camera's own rotation and mirrors, for the camera block on a screen: one extra request, only when a screen asks
    # for the summary -- a status poll never makes it, so polling costs exactly what it did.
    if "camera_summary" in globals():
        payload.update(camera_summary())
    emit(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
BOSUN_MOONRAKER_READ_PY
}

# Read the printer: $1 is the mode ("status", "summary", "files", "history" or "guard"). The address arrives in
# BOSUN_PARAM_moonraker_url, which the runtime fills from the widget's settings, so it is never part of this text.
moonraker_read() {
  # The camera's helpers are prepended only when the script includes them (the summary dataset does, a status poll does
  # not): they define functions, so a program without them is exactly what it was.
  {
    moonraker_core_py
    if command -v moonraker_camera_common_py >/dev/null 2>&1; then
      moonraker_camera_common_py
      moonraker_camera_summary_py
    fi
    moonraker_read_py
  } | python3 - "$1"
}
