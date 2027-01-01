# The printer's files (widget API level 36): upload one G-code file, download one the printer lists, and the slicer's
# thumbnail of one. Prepended by the runtime ("include") to the three file scripts that use it. It is one self-contained
# python3 program on purpose: an upload's body is the request body, so on a POSIX host the program travels on the command
# line and has to stay small (60 KB), which the printer's shared reader does not.
#
# The rules it keeps:
#  - only Moonraker's own fixed endpoints below the address taken from the widget's settings are used, never a redirect;
#  - an upload is streamed straight from stdin into Moonraker's multipart upload in 64 KB blocks, with the exact
#    Content-Length of the bytes it was told to expect: a 300 MB file on a 1 GB board costs one block at a time, and a
#    body that is short or long is aborted before its last byte, so Moonraker keeps no partial file;
#  - only a name Moonraker itself lists is downloaded or shown, and only the paths this package would act on.

moonraker_files_py() {
  cat <<'BOSUN_MOONRAKER_FILES_PY'
import http.client
import json
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_URL = "http://127.0.0.1:7125"
# The address a widget may hold: http or https, a host, an optional port, no path and no credentials.
URL_RE = re.compile(r"^https?://[A-Za-z0-9](?:[A-Za-z0-9.\-]{0,251}[A-Za-z0-9])?(?::[0-9]{1,5})?$")
REQUEST_TIMEOUT = 6.0
TOTAL_BUDGET = 20.0
MAX_LIST_BYTES = 1024 * 1024
UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024
UPLOAD_EXTENSIONS = (".gcode", ".g", ".gco")
UPLOAD_FREE_MARGIN = 500 * 1024 * 1024
UPLOAD_BLOCK = 65536
UPLOAD_CONFLICT_EXIT = 17
UPLOAD_FOLDER_DEPTH = 5
# Moonraker answers once it has saved and read the whole file, which takes a while on a slow board.
UPLOAD_ANSWER_TIMEOUT = 300
DOWNLOAD_BLOCK = 65536
FILE_MAX_LENGTH = 300
THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024
THUMBNAIL_TARGET_PX = 64
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
JPEG_MAGIC = b"\xff\xd8\xff"

FILE_NOTICES = {
    "bad_url": "The Moonraker address set on this widget is not valid. Use the printer's address in the form "
               "http://host or http://192.168.1.50:7125, with no path and no trailing slash.",
    "status_only": "This Klipper widget is set to \"Status only\", so Bosun does not put files on this printer. "
                   "Someone with the \"Allow or forbid control of a printer\" permission can change that in the "
                   "widget's settings.",
    "unreachable": "Moonraker is not reachable, so nothing was sent. Check that the printer is on and that its "
                   "Moonraker address is right.",
    "login": "Moonraker wants a login (HTTP 401). This widget transfers files without a password: allow "
             "unauthenticated access to Moonraker's file endpoints (Moonraker's [authorization] trusted_clients) or "
             "turn the forced login off.",
    "no_folder": "That folder is not on the printer.",
    "no_file": "That file is not on the printer. Only a file Moonraker itself lists can be downloaded.",
    "no_state": "Bosun cannot read the state of the printer, so it will not upload: a print may be running.",
    "printing": "The printer is printing %s, so that file cannot be replaced now. Cancel the print or choose another "
                "name.",
    "exists": "A file named %s is already on the printer. Replace it?",
    "disk": "The printer has %s free on its G-code disk and this upload needs %s plus 500 MB of room. Nothing was "
            "uploaded.",
    "short": "The upload stopped after %d of %d bytes, so the printer kept no file. Check the connection and try again.",
    "long": "The upload sent more than the %d bytes it announced, so the printer kept no file.",
    "refused": "Moonraker refused the request (HTTP %d). Check Moonraker's log on the printer.",
    "broken": "The connection to Moonraker broke during the upload, so the printer kept no file. Check the printer and "
              "try again.",
    "unconfirmed": "The printer did not confirm the upload, so Bosun cannot say whether the file is there. Check the "
                   "files on the printer.",
    "size_mismatch": "The printer saved %d bytes of the %d that were sent: the file there is not the one uploaded.",
    "no_size": "The upload has no declared size, so Bosun cannot check that the whole file arrived. Send the file with "
               "its Content-Length.",
    "empty": "The file is empty, so there is nothing to print.",
    "too_big": "This upload is larger than the 2 GB this widget takes.",
    "not_gcode": "Only G-code files can be uploaded to a printer: a name ending in .gcode, .g or .gco.",
    "bad_name": "That file name cannot be used: no folder, no quote, no control character, and no leading dot.",
    "bad_folder": "That folder cannot be used: no parent folder, no control character and no leading dot.",
    "no_thumbnail": "This file has no slicer picture.",
    "bad_thumbnail": "The slicer picture of this file is not a picture Bosun can show.",
}


class FetchError(Exception):
    """A read from Moonraker that did not answer with a JSON object: `kind` is what went wrong, `detail` the status."""

    def __init__(self, kind, detail=""):
        Exception.__init__(self, kind)
        self.kind = kind
        self.detail = detail


def emit(value):
    sys.stdout.write(json.dumps(value, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def files_param(name, default=""):
    value = os.environ.get("BOSUN_PARAM_" + name)
    if value is None:
        return default
    return value.strip()


def refuse(message, code=1):
    """One JSON line with the sentence a person reads, and a non-zero exit the route turns into an error."""
    emit({"ok": False, "error": message})
    return code


def num(value):
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


def has_control(text):
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in text)


def clean_text(value, limit):
    """One line of text from a printer's answer, control characters turned into spaces, never longer than `limit`."""
    if value is None:
        return ""
    text = "".join(" " if ord(ch) < 0x20 or ord(ch) == 0x7F else ch for ch in str(value))
    return " ".join(text.split())[:limit]


def dict_of(value):
    return value if isinstance(value, dict) else {}


def result_of(document):
    """Moonraker wraps its answers as {"result": ...}; anything else is taken as it came."""
    if isinstance(document, dict) and isinstance(document.get("result"), dict):
        return document["result"]
    return document if isinstance(document, dict) else {}


def items_of(document):
    """The list of files an answer carries: Moonraker's `result` (a list) or `result.files`."""
    if isinstance(document, dict):
        if isinstance(document.get("result"), list):
            return document["result"]
        files = result_of(document).get("files")
        if isinstance(files, list):
            return files
    return None


def disk_of(document):
    """Free space from a directory answer, when Moonraker reports it (inside `result`)."""
    usage = dict_of(document).get("disk_usage")
    if not isinstance(usage, dict):
        usage = result_of(document).get("disk_usage")
    if not isinstance(usage, dict):
        return None
    free = num(usage.get("free"))
    return {"free": int(free)} if free is not None else None


def make_opener():
    """An opener that ignores proxy variables and never follows a redirect: a printer answers, it does not forward."""
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    return urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


def get_json(opener, base, path, deadline, limit=MAX_LIST_BYTES):
    """One read below the printer's address, as JSON. Never follows a redirect, never trusts a proxy variable."""
    left = min(REQUEST_TIMEOUT, max(1.0, deadline - time.monotonic()))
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
        raise FetchError("login" if code == 401 else "http", str(code))
    except (urllib.error.URLError, socket.timeout, TimeoutError, OSError, ValueError):
        raise FetchError("network")
    if len(raw) > limit:
        raise FetchError("big")
    try:
        parsed = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        raise FetchError("json")
    if not isinstance(parsed, dict):
        raise FetchError("json")
    return parsed


def files_failure(err):
    if err.kind == "login":
        return FILE_NOTICES["login"]
    if err.kind == "http" and (err.detail or "").isdigit():
        return FILE_NOTICES["refused"] % int(err.detail)
    return FILE_NOTICES["unreachable"]


def human_size(count):
    """A file size a person reads at a glance: "12.3 MB", "820 KB", "1.4 GB"."""
    value = float(count)
    for unit in ("bytes", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            if unit == "bytes":
                return "%d bytes" % int(value)
            return "%.1f %s" % (value, unit)
        value /= 1024.0
    return "%d bytes" % int(count)


def printable_name(raw):
    """A print file's name, or "" when this package would not act on it: no folder, no control character, no leading
    dot, and a G-code extension."""
    name = clean_text(raw, 200)
    if not name or name in (".", "..") or '"' in name or "/" in name or "\\" in name or name.startswith(".") or has_control(name):
        return ""
    if not name.lower().endswith(UPLOAD_EXTENSIONS):
        return ""
    return name


def upload_folder(raw):
    """The subfolder to upload into: "" for the gcodes root, a relative folder otherwise. None when it is not one."""
    folder = clean_text(raw, 200).strip("/")
    if not folder:
        return ""
    parts = folder.split("/")
    if len(parts) > UPLOAD_FOLDER_DEPTH:
        return None
    for part in parts:
        if not part or part in (".", "..") or part.startswith(".") or "\\" in part or has_control(part):
            return None
    return "/".join(parts)


def file_path(raw):
    """A print file's path as Moonraker lists it, or "" when it is not one this package would act on."""
    path = clean_text(raw, FILE_MAX_LENGTH)
    if not path or path.startswith("/") or "\\" in path or has_control(path):
        return ""
    parts = path.split("/")
    if any(not part or part in (".", "..") or part.startswith(".") for part in parts):
        return ""
    return path


def file_entry(item, prefix=None):
    """One print file as this package shows it: its path and size, and nothing of the raw answer. None for anything that
    is not a file. `prefix` is the folder a directory answer listed it in; None reads the path from the item."""
    if not isinstance(item, dict):
        return None
    if item.get("type") == "dir" or item.get("is_dir") is True:
        return None
    if prefix is None:
        path = clean_text(item.get("path"), FILE_MAX_LENGTH).lstrip("/")
    else:
        name = clean_text(item.get("filename") or item.get("path"), 200)
        if "/" in name or "\\" in name or name.startswith("."):
            return None
        path = (prefix + name) if name else ""
    if not path or path.endswith("/") or path.startswith(".") or "/./" in path or path.startswith("./"):
        return None
    entry = {"path": path, "name": path.split("/")[-1]}
    size = num(item.get("size"))
    if size is not None and size >= 0:
        entry["sizeBytes"] = int(size)
    return entry


def directory_path(folder):
    """Moonraker's directory endpoint names the folder below the gcodes root."""
    return "gcodes" if not folder else "gcodes/" + folder


def quoted_path(path):
    """A path below /server/files/gcodes with each of its segments URL-encoded, so a name is never a path."""
    return "/".join(urllib.parse.quote(part, safe="") for part in path.split("/"))


def listed_files(opener, base, folder, deadline):
    """The files of one folder under gcodes (`{name: entry}`), and the free space the same answer carries."""
    try:
        document = get_json(opener, base, "/server/files/directory?path="
                            + urllib.parse.quote(directory_path(folder), safe="/") + "&extended=false", deadline)
    except FetchError as err:
        return None, None, err
    entries = {}
    for item in items_of(document) or []:
        entry = file_entry(item, "")
        if entry is not None:
            entries[entry["path"]] = entry
    return entries, disk_of(document), None


def all_files(opener, base, deadline):
    """Every print file Moonraker lists under gcodes, `{path: entry}`; a file it does not list is never served."""
    try:
        document = get_json(opener, base, "/server/files/list?root=gcodes", deadline)
    except FetchError as err:
        return None, err
    entries = {}
    for item in items_of(document) or []:
        entry = file_entry(item, None)
        if entry is not None:
            entries[entry["path"]] = entry
    return entries, None


def printing_file(opener, base, deadline):
    """The file the printer is printing or has paused, relative to gcodes, or "" when it is idle. None when the state
    cannot be read at all: an upload then does not happen."""
    try:
        answered = result_of(get_json(opener, base, "/printer/objects/query?print_stats", deadline))
    except FetchError:
        return None
    stats = dict_of(dict_of(answered.get("status")).get("print_stats"))
    state = clean_text(stats.get("state"), 20).lower()
    filename = clean_text(stats.get("filename"), FILE_MAX_LENGTH).lstrip("/")
    if state in ("printing", "paused") and filename:
        return filename
    return ""


def multipart_head(boundary, folder, name):
    """The fields Moonraker's upload takes, then the head of the file part: `root`, `path`, `print=false`."""
    head = b""
    for field, value in (("root", "gcodes"), ("path", folder), ("print", "false")):
        if field == "path" and not value:
            continue
        head += b"--" + boundary + b"\r\nContent-Disposition: form-data; name=\"" + field.encode() + b"\"\r\n\r\n"
        head += value.encode("utf-8") + b"\r\n"
    head += (b"--" + boundary + b"\r\nContent-Disposition: form-data; name=\"file\"; filename=\""
             + name.encode("utf-8") + b"\"\r\nContent-Type: application/octet-stream\r\n\r\n")
    return head


def post_upload(base, folder, name, expected):
    """Stream stdin into Moonraker's upload. Returns (answer, "") or (None, sentence)."""
    parts = urllib.parse.urlsplit(base)
    host = parts.hostname or "127.0.0.1"
    port = parts.port
    boundary = ("----BosunKlipper" + os.urandom(8).hex()).encode()
    head = multipart_head(boundary, folder, name)
    tail = b"\r\n--" + boundary + b"--\r\n"
    total = len(head) + expected + len(tail)
    connection = None
    sent = False
    try:
        if parts.scheme == "https":
            connection = http.client.HTTPSConnection(host, port or 443, timeout=30)
        else:
            connection = http.client.HTTPConnection(host, port or 80, timeout=30)
        connection.putrequest("POST", "/server/files/upload", skip_accept_encoding=True)
        connection.putheader("Content-Type", "multipart/form-data; boundary=" + boundary.decode())
        connection.putheader("Content-Length", str(total))
        connection.putheader("User-Agent", "Bosun-Klipper-Widget/1.0")
        connection.putheader("Connection", "close")
        connection.endheaders()
        connection.send(head)
        left = expected
        source = sys.stdin.buffer
        while left > 0:
            block = source.read(min(UPLOAD_BLOCK, left))
            if not block:
                # Aborted before its last byte: Moonraker drops the request, so no partial file is kept.
                connection.close()
                return None, FILE_NOTICES["short"] % (expected - left, expected)
            connection.send(block)
            left -= len(block)
        if source.read(1):
            connection.close()
            return None, FILE_NOTICES["long"] % expected
        connection.send(tail)
        sent = True
        if connection.sock is not None:
            connection.sock.settimeout(UPLOAD_ANSWER_TIMEOUT)
        answer = connection.getresponse()
        status = answer.status
        raw = answer.read(MAX_LIST_BYTES)
    except (OSError, http.client.HTTPException):
        # With every byte sent, the printer may well have the file: never claim it has not.
        return None, FILE_NOTICES["unconfirmed" if sent else "broken"]
    finally:
        if connection is not None:
            try:
                connection.close()
            except (OSError, http.client.HTTPException):
                pass
    if status == 401:
        return None, FILE_NOTICES["login"]
    if status < 200 or status >= 300:
        return None, FILE_NOTICES["refused"] % status
    try:
        parsed = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        parsed = {}
    return parsed if isinstance(parsed, dict) else {}, ""


def upload():
    """Receive one G-code file on stdin and put it in the printer's gcodes folder."""
    if files_param("control") != "control":
        return refuse(FILE_NOTICES["status_only"])
    base = (files_param("moonraker_url") or DEFAULT_URL).rstrip("/")
    if not URL_RE.match(base):
        return refuse(FILE_NOTICES["bad_url"])
    name = files_param("name")
    if not name:
        return refuse("Name the file to upload.")
    if len(name) > 200:
        return refuse(FILE_NOTICES["bad_name"])
    if not printable_name(name):
        if '"' in name or "/" in name or "\\" in name or name.startswith(".") or has_control(name):
            return refuse(FILE_NOTICES["bad_name"])
        return refuse(FILE_NOTICES["not_gcode"])
    folder = upload_folder(files_param("folder"))
    if folder is None:
        return refuse(FILE_NOTICES["bad_folder"])
    raw_size = files_param("expected_bytes")
    if not raw_size.isdigit():
        return refuse(FILE_NOTICES["no_size"])
    expected = int(raw_size)
    if expected <= 0:
        return refuse(FILE_NOTICES["empty"])
    if expected > UPLOAD_MAX_BYTES:
        return refuse(FILE_NOTICES["too_big"])
    target = (folder + "/" + name) if folder else name
    opener = make_opener()
    deadline = time.monotonic() + TOTAL_BUDGET

    entries, disk, err = listed_files(opener, base, folder, deadline)
    if err is not None:
        # Moonraker answers 400 for a folder that is not there; newer versions may say 404.
        if err.kind == "http" and err.detail in ("400", "404") and folder:
            return refuse(FILE_NOTICES["no_folder"])
        return refuse(files_failure(err))
    running = printing_file(opener, base, deadline)
    if running is None:
        return refuse(FILE_NOTICES["no_state"])
    if running == target:
        return refuse(FILE_NOTICES["printing"] % name)
    overwrite = files_param("overwrite").lower() in ("true", "1", "yes")
    if name in entries and not overwrite:
        return refuse(FILE_NOTICES["exists"] % name, UPLOAD_CONFLICT_EXIT)
    free = (disk or {}).get("free")
    if free is not None and free < expected + UPLOAD_FREE_MARGIN:
        return refuse(FILE_NOTICES["disk"] % (human_size(free), human_size(expected)))

    answer, problem = post_upload(base, folder, name, expected)
    if problem:
        return refuse(problem)
    saved = num(dict_of(result_of(answer).get("item")).get("size"))
    if saved is None:
        # Some Moonraker versions answer with nothing useful: ask it what it holds.
        try:
            meta = result_of(get_json(opener, base, "/server/files/metadata?filename="
                                      + urllib.parse.quote(target, safe=""), time.monotonic() + TOTAL_BUDGET))
            saved = num(meta.get("size"))
        except FetchError:
            saved = None
    if saved is None:
        return refuse(FILE_NOTICES["unconfirmed"])
    if int(saved) != expected:
        return refuse(FILE_NOTICES["size_mismatch"] % (int(saved), expected))
    emit({"ok": True, "path": target, "name": name, "size": expected,
          "message": "Uploaded %s (%s)." % (name, human_size(expected))})
    return 0


def stream_bytes(opener, base, path, header):
    """One file from the printer's gcodes folder to stdout, after a small JSON header line."""
    request = urllib.request.Request(base + path, method="GET", headers={
        "Accept": "application/octet-stream",
        "User-Agent": "Bosun-Klipper-Widget/1.0",
        "Connection": "close",
    })
    try:
        answer = opener.open(request, timeout=REQUEST_TIMEOUT)
    except urllib.error.HTTPError as err:
        code = err.code
        try:
            err.close()
        except OSError:
            pass
        return refuse(FILE_NOTICES["no_file"] if code == 404 else FILE_NOTICES["refused"] % code)
    except (urllib.error.URLError, socket.timeout, TimeoutError, OSError, ValueError):
        return refuse(FILE_NOTICES["unreachable"])
    try:
        sys.stdout.write(json.dumps(header, separators=(",", ":")) + "\n")
        sys.stdout.flush()
        out = sys.stdout.buffer
        written = 0
        broken = False
        while True:
            try:
                block = answer.read(DOWNLOAD_BLOCK)
            except (http.client.HTTPException, OSError):
                broken = True
                break
            if not block:
                break
            out.write(block)
            written += len(block)
            if written % (DOWNLOAD_BLOCK * 16) < DOWNLOAD_BLOCK:
                out.flush()
        out.flush()
    except (BrokenPipeError, OSError):
        os._exit(0)
    finally:
        try:
            answer.close()
        except OSError:
            pass
    # The declared size already tells the browser the file is not whole; the exit code says so in the audit log.
    return 1 if broken or written != header.get("size", written) else 0


def download():
    """One file the printer lists, streamed to Bosun. Only Moonraker's own list decides what may be read."""
    base = (files_param("moonraker_url") or DEFAULT_URL).rstrip("/")
    if not URL_RE.match(base):
        return refuse(FILE_NOTICES["bad_url"])
    path = file_path(files_param("file"))
    if not path:
        return refuse(FILE_NOTICES["no_file"])
    opener = make_opener()
    entries, err = all_files(opener, base, time.monotonic() + TOTAL_BUDGET)
    if err is not None:
        return refuse(files_failure(err))
    entry = entries.get(path)
    if entry is None:
        return refuse(FILE_NOTICES["no_file"])
    header = {"name": entry["name"], "type": "application/octet-stream"}
    if entry.get("sizeBytes") is not None:
        header["size"] = entry["sizeBytes"]
    return stream_bytes(opener, base, "/server/files/gcodes/" + quoted_path(path), header)


def thumbnail_path(relative, folder):
    """The slicer picture's path under gcodes: `relative_path` is relative to the folder of the G-code file. A path
    that would leave gcodes is refused; a hidden folder (`.thumbs`) is fine here, it is the slicer's own."""
    raw = clean_text(relative, FILE_MAX_LENGTH)
    if not raw or raw.startswith("/") or "\\" in raw:
        return ""
    parts = [part for part in (folder.split("/") if folder else []) if part]
    for part in raw.split("/"):
        if not part or part == ".":
            continue
        if part == ".." or has_control(part):
            return ""
        parts.append(part)
    return "/".join(parts)


def pick_thumbnail(thumbs):
    """The slicer picture closest to 64 px, or larger: the smallest one that is at least 64 px wide."""
    usable = []
    for thumb in thumbs if isinstance(thumbs, list) else []:
        if not isinstance(thumb, dict):
            continue
        relative = clean_text(thumb.get("relative_path"), FILE_MAX_LENGTH)
        if relative:
            usable.append((num(thumb.get("width")) or 0, relative))
    if not usable:
        return ""
    bigger = [item for item in usable if item[0] >= THUMBNAIL_TARGET_PX]
    if bigger:
        return min(bigger, key=lambda item: item[0])[1]
    return max(usable, key=lambda item: item[0])[1]


def thumbnail():
    """The slicer's own picture of one print file, as PNG or JPEG, at most 2 MB."""
    base = (files_param("moonraker_url") or DEFAULT_URL).rstrip("/")
    if not URL_RE.match(base):
        return refuse(FILE_NOTICES["bad_url"])
    path = file_path(files_param("file"))
    if not path:
        return refuse(FILE_NOTICES["no_file"])
    opener = make_opener()
    entries, err = all_files(opener, base, time.monotonic() + TOTAL_BUDGET)
    if err is not None:
        return refuse(files_failure(err))
    if path not in entries:
        return refuse(FILE_NOTICES["no_file"])
    try:
        meta = result_of(get_json(opener, base, "/server/files/metadata?filename=" + urllib.parse.quote(path, safe=""),
                                  time.monotonic() + TOTAL_BUDGET))
    except FetchError as err:
        return refuse(files_failure(err))
    folder = path.rsplit("/", 1)[0] if "/" in path else ""
    picture_path = thumbnail_path(pick_thumbnail(meta.get("thumbnails")), folder)
    if not picture_path:
        return refuse(FILE_NOTICES["no_thumbnail"])
    request = urllib.request.Request(base + "/server/files/gcodes/" + quoted_path(picture_path), method="GET",
                                     headers={
                                         "Accept": "image/png,image/jpeg",
                                         "User-Agent": "Bosun-Klipper-Widget/1.0",
                                         "Connection": "close",
                                     })
    try:
        with opener.open(request, timeout=REQUEST_TIMEOUT) as answer:
            picture = answer.read(THUMBNAIL_MAX_BYTES + 1)
    except (urllib.error.HTTPError, urllib.error.URLError, socket.timeout, TimeoutError, OSError, ValueError):
        return refuse(FILE_NOTICES["no_thumbnail"])
    if not picture or len(picture) > THUMBNAIL_MAX_BYTES:
        return refuse(FILE_NOTICES["bad_thumbnail"])
    if picture.startswith(PNG_MAGIC):
        kind = "image/png"
    elif picture.startswith(JPEG_MAGIC):
        kind = "image/jpeg"
    else:
        return refuse(FILE_NOTICES["bad_thumbnail"])
    try:
        sys.stdout.write(json.dumps({"name": picture_path.rsplit("/", 1)[-1], "type": kind, "size": len(picture)},
                                    separators=(",", ":")) + "\n")
        sys.stdout.flush()
        sys.stdout.buffer.write(picture)
        sys.stdout.buffer.flush()
    except (BrokenPipeError, OSError):
        os._exit(0)
    return 0


def files_main(argv):
    mode = argv[1] if len(argv) > 1 else ""
    handler = {"upload": upload, "download": download, "thumbnail": thumbnail}.get(mode)
    if handler is None:
        return refuse("Unknown file mode.")
    try:
        return handler()
    except Exception:
        # Nothing of the failure text reaches the output: it can hold the address or an answer's content.
        import traceback
        traceback.print_exc()
        return refuse(FILE_NOTICES["unreachable"])


if __name__ == "__main__":
    sys.exit(files_main(sys.argv))
BOSUN_MOONRAKER_FILES_PY
}

# Receive one upload on stdin. The bytes are the body, so the program cannot come from stdin: it is one argument.
moonraker_upload() {
  code=$(moonraker_files_py)
  python3 -c "$code" upload
}

# One file the printer lists, to stdout.
moonraker_download() {
  moonraker_files_py | python3 - download
}

# The slicer's picture of one file, to stdout.
moonraker_thumbnail() {
  moonraker_files_py | python3 - thumbnail
}
