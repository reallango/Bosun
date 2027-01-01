# Control of the printer, shared by the widget's action scripts, prepended by the runtime ("include") after
# scripts/lib/moonraker.sh: it uses the reader's fetch layer (one place that decides how a request is made) and adds the
# few writes this package offers. It only defines functions: it prints nothing and runs nothing on its own.
#
# The rules it keeps:
#  - every request is a fixed Moonraker endpoint below the address taken from the widget's own settings, never from a
#    caller, and never a redirect, a proxy or an answer over 1 MB;
#  - the only G-code this package sends is the one line it builds itself, SET_HEATER_TEMPERATURE, from a heater name that
#    is in the printer's own object list and a number it validated: no caller text ever reaches G-code;
#  - every action reads the printer immediately before acting, refuses with one plain sentence when the state does not
#    fit, sends at most once, then polls until the expected state is reached and reports what really happened.

moonraker_control_py() {
  cat <<'BOSUN_MOONRAKER_CONTROL_PY'
ACTION_BUDGET = 45.0
POLL_BUDGET = 20.0
POLL_INTERVAL = 0.8
# While Klipper waits on a heater for the print (M109/M190) it queues every command behind that step, so a pause or a
# cancel sent then is only carried out when the step ends. Such a write is given a short timeout, and its answer says
# what really happened instead of waiting out the whole budget.
HEAT_QUEUE_C = 3.0
SEND_SHORT = 3.0
MAX_PRINTER_MESSAGE = 200
# A heater name as it may appear in the one G-code line this package sends: a Klipper section name, never a separator.
HEATER_NAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.\- ]{0,39}$")
MAX_HEAT_C = 400.0

CONTROL_NOTICES = {
    "no_widget": (
        "This action needs the settings of a Klipper widget, so Bosun knows which printer to command. Run it from a "
        "Klipper widget on a dashboard (or name its widget id), never without one."),
    "status_only": (
        "This Klipper widget is set to \"Status only\", so Bosun does not command this printer. Someone with the "
        "\"Allow or forbid control of a printer\" permission can change that in the widget's settings."),
    "not_ready": (
        "Klipper is not ready on this printer (state: %s), so nothing was sent."),
    "disconnected": (
        "Moonraker is running but Klipper is not connected, so nothing was sent. Start Klipper on the printer and try "
        "again."),
    "unknown_state": (
        "The print state could not be read from Klipper, so nothing was sent. Try again once the printer answers."),
    "sending_timeout": (
        "Moonraker did not answer in time, so Bosun cannot tell whether the command arrived."),
    "not_confirmed": (
        "%s was sent, but Klipper still reports %s after 20 seconds: it is not confirmed."),
}

ACTIONS = ("start", "pause", "resume", "cancel", "emergency_stop", "firmware_restart",
           "set_temperature", "preheat", "heaters_off", "delete_file")

COMMAND_STATES = {"pause": "paused", "resume": "printing", "cancel": "cancelled"}

COMMAND_QUEUED = ("%s was sent. Klipper is still heating up and carries it out when that step ends. To stop at once, "
                  "use the emergency stop.")


class SendError(Exception):
    """Moonraker refused a write. `code` is its HTTP status, `message` its own sentence (may be empty)."""

    def __init__(self, code, message):
        Exception.__init__(self, message or str(code))
        self.code = code
        self.message = message


def answer(message, ok=True, confirmed=True):
    """The one JSON line an action prints. `ok` false is a refusal or a failure; `confirmed` false is "sent, not seen"."""
    body = {"ok": bool(ok), "confirmed": bool(confirmed), "message": message}
    if not ok:
        body["error"] = message
    return body


def say_fetch_error(err):
    """The reader's plain sentence for a request that gave no answer at all."""
    return failure(err)["notice"]


def printer_message(err):
    """Moonraker's own sentence for a refused request: trimmed, without control characters, capped. Nothing else of the
    answer reaches the output."""
    try:
        body = err.read(64 * 1024)
    except Exception:
        return ""
    try:
        parsed = json.loads(body.decode("utf-8", "replace"))
    except ValueError:
        return ""
    if not isinstance(parsed, dict):
        return ""
    return clean_text(dict_of(parsed.get("error")).get("message"), MAX_PRINTER_MESSAGE)


def request(opener, base, path, method, deadline, cap=MAX_ANSWER_BYTES, timeout=REQUEST_TIMEOUT):
    """One request of a fixed path below the configured address. The method is decided by the caller, never by an
    answer, and a redirect, a proxy or an oversized answer is refused exactly as in the reader."""
    left = deadline - time.monotonic()
    if left <= 0.05:
        raise FetchError("budget")
    req = urllib.request.Request(base + path, method=method, headers={
        "Accept": "application/json",
        "User-Agent": "Bosun-Klipper-Widget/1.2",
        "Connection": "close",
    })
    try:
        with opener.open(req, timeout=min(timeout, left)) as response:
            raw = response.read(cap + 1)
    except urllib.error.HTTPError as err:
        message = printer_message(err)
        try:
            err.close()
        except Exception:
            pass
        if 300 <= err.code < 400:
            raise FetchError("redirect")
        if err.code == 401:
            raise FetchError("login")
        raise SendError(err.code, message)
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


def send(opener, base, path, method, deadline, timeout=REQUEST_TIMEOUT):
    """A write, with Moonraker's own answer. A write is sent once, from here, and never retried."""
    return result_of(request(opener, base, path, method, deadline, timeout=timeout))


def no(params, name):
    return (params.get(name) or "").strip()


def gate():
    """The widget's `control` setting, decided on the server: the address, whether this widget may command its printer,
    and the plain sentence to print when it may not. A missing widget, an unreadable setting or anything other than
    "control" is refused: this fails closed."""
    params = {key[len("BOSUN_PARAM_"):]: value for key, value in os.environ.items()
              if key.startswith("BOSUN_PARAM_")}
    url = (params.get("moonraker_url") or "").strip()
    # Exact, without trimming: anything but the one value the setting may hold refuses, so a hand-written or mangled
    # setting can never be read as permission.
    control = params.get("control") or ""
    if not url:
        return params, "", "", CONTROL_NOTICES["no_widget"]
    if not URL_RE.match(url):
        return params, "", "", NOTICE_BAD_URL
    if control != "control":
        return params, "", "", CONTROL_NOTICES["status_only"]
    return params, url, control, ""


def read_printer(opener, url, deadline, want_config=False):
    """What the printer is doing right now, read immediately before an action. `ok` false carries the plain sentence to
    print instead, and nothing is sent."""
    try:
        server = result_of(get_json(opener, url, "/server/info", deadline))
    except FetchError as err:
        return {"ok": False, "say": say_fetch_error(err)}
    klippy = clean_text(server.get("klippy_state"), 20).lower()
    if server.get("klippy_connected") is False:
        return {"ok": False, "say": CONTROL_NOTICES["disconnected"]}

    printer = {}
    try:
        printer = result_of(get_json(opener, url, "/printer/info", deadline))
    except FetchError as err:
        if err.kind == "unavailable":
            return {"ok": False, "say": CONTROL_NOTICES["disconnected"]}
        if err.kind != "http":
            return {"ok": False, "say": say_fetch_error(err)}
    klippy = clean_text(printer.get("state"), 20).lower() or klippy
    message = clean_text(printer.get("state_message"))
    if klippy in ("shutdown", "error"):
        return {"ok": False, "say": CONTROL_NOTICES["not_ready"] % klippy, "klippy": klippy, "message": message}
    if klippy != "ready":
        return {"ok": False, "say": CONTROL_NOTICES["not_ready"] % (klippy or "unknown"), "klippy": klippy,
                "message": message}

    try:
        listing = result_of(get_json(opener, url, "/printer/objects/list", deadline))
    except FetchError as err:
        return {"ok": False, "say": say_fetch_error(err)}
    names = listing.get("objects")
    if not isinstance(names, list):
        return {"ok": False, "say": CONTROL_NOTICES["unknown_state"]}
    names = [name for name in names if isinstance(name, str)]
    objects = actions_objects(names)
    if "print_stats" not in objects:
        return {"ok": False, "say": CONTROL_NOTICES["unknown_state"]}
    query = "/printer/objects/query?" + "&".join(urllib.parse.quote(name, safe="") for name in objects)
    if want_config:
        # Klipper's own configuration is only read for the heaters' max_temp: it is large, so nothing else asks for it.
        if "configfile" not in names:
            return {"ok": False, "say": ("This printer does not report its configuration (the `configfile` object), so "
                                         "Bosun cannot read a heater's max_temp and sends nothing.")}
        query += "&configfile=settings"
    try:
        answered = result_of(get_json(opener, url, query, deadline))
    except FetchError as err:
        return {"ok": False, "say": say_fetch_error(err)}
    status = answered.get("status")
    if not isinstance(status, dict):
        return {"ok": False, "say": CONTROL_NOTICES["unknown_state"]}

    stats = dict_of(status.get("print_stats"))
    print_state = clean_text(stats.get("state"), 20).lower()
    if not print_state:
        return {"ok": False, "say": CONTROL_NOTICES["unknown_state"]}
    filament_out = []
    for short, full in objects_with_prefix(names, FILAMENT_PREFIXES):
        sensor = dict_of(status.get(full))
        if sensor.get("filament_detected") is False and sensor.get("enabled") is not False:
            filament_out.append(label_of(short))
    return {
        "ok": True,
        "klippy": klippy,
        "message": message,
        "objects": objects,
        "status": status,
        "printState": print_state,
        "filename": clean_text(stats.get("filename"), 200),
        "progress": progress_of(status),
        "macro": clean_text(dict_of(status.get("idle_timeout")).get("state"), 20).lower() == "printing",
        "heaters": heaters_of(status, names),
        "filamentOut": filament_out,
        "config": dict_of(status.get("configfile")).get("settings") if want_config else None,
    }


def actions_objects(names):
    """The objects an action reads: the print, the heaters, the filament sensors and the macro state."""
    chosen = [name for name in ("webhooks", "print_stats", "idle_timeout", "virtual_sdcard", "display_status",
                                "heater_bed") if name in names]
    extruders = [name for name in names if EXTRUDER_RE.match(name)]
    extruders.sort(key=lambda name: int(EXTRUDER_RE.match(name).group(1) or -1))
    chosen.extend(extruders)
    chosen.extend(full for _short, full in sorted(objects_with_prefix(names, ("heater_generic ",)),
                                                  key=lambda pair: pair[1]))
    for prefixes in (FILAMENT_PREFIXES,):
        chosen.extend(full for _short, full in sorted(objects_with_prefix(names, prefixes), key=lambda pair: pair[1]))
    return chosen


def heaters_of(status, names):
    """Every heater with the name a caller uses, the name Klipper's own command takes and its section in the printer's
    configuration: the nozzles first, then the bed, then the `heater_generic` ones."""
    out = []
    for name in [name for name in names if EXTRUDER_RE.match(name)]:
        obj = dict_of(status.get(name))
        if not obj:
            continue
        entry = {"key": name, "gcode": name, "section": name, "kind": "extruder", "label": extruder_label(name),
                 "temp": num(obj.get("temperature")), "target": num(obj.get("target"))}
        if HEATER_NAME_RE.match(entry["gcode"]):
            out.append(entry)
    if isinstance(status.get("heater_bed"), dict):
        obj = status["heater_bed"]
        out.append({"key": "bed", "gcode": "heater_bed", "section": "heater_bed", "kind": "bed", "label": "Bed",
                    "temp": num(obj.get("temperature")), "target": num(obj.get("target"))})
    for short, full in objects_with_prefix(names, ("heater_generic ",)):
        obj = dict_of(status.get(full))
        if not obj:
            continue
        entry = {"key": short, "gcode": short, "section": full, "kind": "generic", "label": label_of(short),
                 "temp": num(obj.get("temperature")), "target": num(obj.get("target"))}
        if HEATER_NAME_RE.match(short):
            out.append(entry)
    return out


def find_heater(reader, wanted):
    """The heater a caller named, by the name the widget shows ("Nozzle", "bed", "chamber") or Klipper's own
    ("extruder", "heater_bed"). None when this printer has no such heater."""
    for heater in reader["heaters"]:
        if wanted in (heater["key"], heater["gcode"], heater["section"]):
            return heater
    return None


def _target_words(value):
    """A target temperature as a person reads it: "200 \u00b0C", or "off" for 0."""
    if value is None:
        return "unknown"
    return "off" if float(value) <= 0 else "%d \u00b0C" % round(float(value))


def max_temp_of(reader, heater):
    """The `max_temp` of one heater from Klipper's own configuration, or None when it cannot be read (which refuses:
    an unknown limit is not a licence to heat)."""
    settings = reader.get("config")
    if not isinstance(settings, dict):
        return None
    section = dict_of(settings.get(heater["section"]))
    limit = num(section.get("max_temp"))
    if limit is None or limit <= 0:
        return None
    return min(limit, MAX_HEAT_C)


def state_words(reader):
    """The print state as a person reads it, with the file when there is one."""
    label = STATE_LABELS.get(reader.get("printState") or "", reader.get("printState") or "unknown")
    if reader.get("filename"):
        return "%s %s" % (label.lower(), reader["filename"])
    return label.lower()


def printing_now(reader):
    return reader["printState"] in ("printing", "paused")


def heating_for_print(reader):
    """Is the print waiting on a heater right now? Klipper runs M109/M190 as one long step, and every command sent
    during it is queued: a pause, a cancel or a temperature change would take effect at a random later moment."""
    if reader.get("printState") != "printing":
        return False
    nozzles = [heater for heater in reader.get("heaters") or [] if heater.get("kind") == "extruder"]
    if nozzles and not any((heater.get("target") or 0) > 0 for heater in nozzles):
        # The first moments of a print: it has started, but its start commands have not set a nozzle target yet.
        return True
    for heater in reader.get("heaters") or []:
        target, temp = heater.get("target"), heater.get("temp")
        if target and target > 0 and (temp is None or target - temp > HEAT_QUEUE_C):
            return True
    return False


def wait_for_state(opener, url, deadline, wanted):
    """Poll the print state (and Klipper's own) until it is one of `wanted`, or about 20 seconds pass. It only reads: a
    command is never sent twice."""
    end = min(time.monotonic() + POLL_BUDGET, deadline)
    seen = None
    while True:
        try:
            answered = result_of(get_json(opener, url, "/printer/objects/query?print_stats&webhooks", deadline))
            status = dict_of(answered.get("status"))
            seen = clean_text(dict_of(status.get("print_stats")).get("state"), 20).lower()
            klippy = clean_text(dict_of(status.get("webhooks")).get("state"), 20).lower()
        except FetchError as err:
            if err.kind in ("budget", "redirect", "login", "toobig"):
                return False, seen, ""
            klippy = ""
        if seen in wanted:
            return True, seen, klippy
        if time.monotonic() >= end:
            return False, seen, klippy
        time.sleep(POLL_INTERVAL)


def wait_for_klippy(opener, url, deadline, wanted):
    """Poll Klipper's own state (`webhooks`), for an emergency stop and a firmware restart."""
    end = min(time.monotonic() + POLL_BUDGET, deadline)
    seen = ""
    while True:
        try:
            answered = result_of(get_json(opener, url, "/printer/objects/query?webhooks&print_stats", deadline))
            status = dict_of(answered.get("status"))
            seen = clean_text(dict_of(status.get("webhooks")).get("state"), 20).lower()
        except FetchError as err:
            if err.kind in ("budget", "redirect", "login", "toobig"):
                return False, seen
        if seen in wanted:
            return True, seen
        if time.monotonic() >= end:
            return False, seen
        time.sleep(POLL_INTERVAL)


def listing_of(opener, url, deadline):
    """The print files Moonraker lists under gcodes: `{path: entry}`. A file the printer does not list is never started
    or deleted, so a name can never point outside the printer's own folder."""
    document = None
    reason = ""
    prefix = None
    for path in ("/server/files/list?root=gcodes", "/server/files/directory?path=gcodes&extended=false"):
        try:
            document = get_json(opener, url, path, deadline, MAX_LIST_BYTES)
            # A directory answer names a file without its folder, so the root folder is its prefix.
            prefix = None if path.startswith("/server/files/list") else ""
            break
        except FetchError as err:
            reason = say_fetch_error(err)
            if err.kind != "http":
                return None, reason
    items = items_of(document)
    if items is None:
        return None, reason or CONTROL_NOTICES["unknown_state"]
    out = {}
    for item in items:
        entry = file_entry(item, prefix)
        if entry is not None:
            out[entry["path"]] = entry
    return out, ""


def poll_temperature(opener, url, deadline, heater, target):
    """Poll one heater until Klipper reports the target that was set."""
    end = min(time.monotonic() + POLL_BUDGET, deadline)
    seen = None
    while True:
        try:
            query = "/printer/objects/query?" + urllib.parse.quote(heater["section"], safe="")
            answered = result_of(get_json(opener, url, query, deadline))
            seen = num(dict_of(dict_of(answered.get("status")).get(heater["section"])).get("target"))
        except FetchError as err:
            if err.kind in ("budget", "redirect", "login", "toobig"):
                return False, seen
        if seen is not None and abs(seen - target) < 0.5:
            return True, seen
        if time.monotonic() >= end:
            return False, seen
        time.sleep(POLL_INTERVAL)


def set_target(opener, url, deadline, heater, target):
    """The one G-code line this package sends: a fixed command, a heater name from the printer's own object list and a
    number this program validated. Nothing a caller wrote is in it."""
    if not HEATER_NAME_RE.match(heater["gcode"]):
        raise SendError(0, "%s is not a heater name Bosun sends in a command." % heater["label"])
    if not isinstance(target, float) and not isinstance(target, int):
        raise SendError(0, "The target temperature is not a number.")
    if target < 0 or target > MAX_HEAT_C:
        raise SendError(0, "The target temperature is out of range.")
    script = "SET_HEATER_TEMPERATURE HEATER=%s TARGET=%s" % (heater["gcode"], ("%g" % target))
    send(opener, url, "/printer/gcode/script?script=" + urllib.parse.quote(script, safe=""), "POST", deadline)
    return script


def do_start(opener, url, params, deadline):
    reader = read_printer(opener, url, deadline)
    if not reader["ok"]:
        return answer(reader["say"], ok=False)
    if reader["printState"] in ("printing", "paused"):
        return answer("The printer is already %s, so nothing was sent. Cancel that print first."
                      % state_words(reader), ok=False)
    if reader["macro"]:
        return answer("The printer is running commands (a macro, a calibration or a manual move), so nothing was sent.",
                      ok=False)
    # `error` is a print that failed: Klipper is ready (the reader refused otherwise) and a new print starts from it.
    if reader["printState"] not in ("standby", "complete", "cancelled", "error"):
        return answer("The printer reports the state \"%s\", which this action does not start a print from, so nothing "
                      "was sent." % reader["printState"], ok=False)
    wanted = no(params, "file")
    files, reason = listing_of(opener, url, deadline)
    if files is None:
        return answer(reason, ok=False)
    entry = files.get(wanted)
    if entry is None:
        return answer("\"%s\" is not one of the files Moonraker lists under gcodes, so nothing was sent." % wanted,
                      ok=False)
    if not entry["printable"]:
        return answer("\"%s\" is not a G-code file this printer can print, so nothing was sent." % wanted, ok=False)
    if reader["filamentOut"]:
        return answer("An enabled filament sensor reports no filament (%s), so the print was not started."
                      % ", ".join(reader["filamentOut"][:3]), ok=False)
    path = "/printer/print/start?filename=" + urllib.parse.quote(wanted, safe="/")
    try:
        send(opener, url, path, "POST", deadline)
    except SendError as err:
        return answer("Moonraker refused to start \"%s\"%s" % (wanted, (": " + err.message) if err.message else "."),
                      ok=False)
    except FetchError:
        reached, seen, _klippy = wait_for_state(opener, url, deadline, ("printing",))
        if reached:
            return answer("Started %s: Klipper reports printing." % wanted)
        return answer(CONTROL_NOTICES["sending_timeout"] + " Check the printer before trying again; Bosun did not send "
                      "it a second time.", ok=False)
    reached, seen, _klippy = wait_for_state(opener, url, deadline, ("printing",))
    if reached:
        return answer("Started %s: Klipper reports printing." % wanted)
    return answer(CONTROL_NOTICES["not_confirmed"] % ("The start of \"%s\"" % wanted, seen or "another state"),
                  ok=True, confirmed=False)


def do_command(opener, url, params, deadline):
    command = no(params, "command")
    if command == "emergency_stop":
        return do_emergency_stop(opener, url, deadline)
    if command == "firmware_restart":
        return do_firmware_restart(opener, url, deadline)
    if command not in COMMAND_STATES:
        return answer("This action does not know the command \"%s\", so nothing was sent." % command, ok=False)
    reader = read_printer(opener, url, deadline)
    if not reader["ok"]:
        return answer(reader["say"], ok=False)
    state = reader["printState"]
    if command == "pause" and state != "printing":
        return answer("The printer is not printing (%s), so nothing was paused." % state_words(reader), ok=False)
    if command == "resume" and state != "paused":
        return answer("The printer is not paused (%s), so nothing was resumed." % state_words(reader), ok=False)
    if command == "cancel" and state not in ("printing", "paused"):
        return answer("Nothing is printing (%s), so nothing was cancelled." % state_words(reader), ok=False)
    # Klipper queues a pause and a cancel behind a heater step, so the write is not waited out for the whole budget.
    queued = command in ("pause", "cancel") and heating_for_print(reader)
    path = "/printer/print/" + command
    try:
        send(opener, url, path, "POST", deadline, SEND_SHORT if queued else REQUEST_TIMEOUT)
    except SendError as err:
        return answer("Moonraker refused to %s the print%s" % (command, (": " + err.message) if err.message else "."),
                      ok=False)
    except FetchError as err:
        # A queued command may still be carried out in a moment, so a short poll can see it; anything else is a timeout
        # Bosun cannot explain, and it says so instead of guessing.
        reached, seen, _klippy = wait_for_state(opener, url, queued_until(deadline, queued), (COMMAND_STATES[command],))
        if reached:
            return answer(COMMAND_DONE[command].format(file=reader["filename"] or "the print"))
        if queued:
            return answer(COMMAND_QUEUED % COMMAND_WORDS[command], ok=True, confirmed=False)
        return answer(CONTROL_NOTICES["sending_timeout"] + " Check the printer before trying again; Bosun did not send "
                      "it a second time.", ok=False)
    reached, seen, _klippy = wait_for_state(opener, url, queued_until(deadline, queued), (COMMAND_STATES[command],))
    if reached:
        return answer(COMMAND_DONE[command].format(file=reader["filename"] or "the print"))
    if queued:
        return answer(COMMAND_QUEUED % COMMAND_WORDS[command], ok=True, confirmed=False)
    return answer(CONTROL_NOTICES["not_confirmed"] % (COMMAND_WORDS[command], seen or "another state"),
                  ok=True, confirmed=False)


def queued_until(deadline, queued):
    """How long to wait for a state after a write: the whole budget, or a short look when Klipper has queued the command
    behind a heater step and will not carry it out for a while."""
    return min(deadline, time.monotonic() + 6) if queued else deadline


COMMAND_WORDS = {"pause": "The pause", "resume": "The resume", "cancel": "The cancel"}
COMMAND_DONE = {
    "pause": "Paused {file}: Klipper reports the print is paused.",
    "resume": "Resumed {file}: Klipper reports the print is running again.",
    "cancel": "Cancelled {file}: Klipper reports the print is cancelled. It cannot be resumed.",
}


def do_emergency_stop(opener, url, deadline):
    """The one action that does not wait for a printable state: an emergency stop must work when everything else does
    not. It is sent whenever Moonraker answers and Klipper is connected at all, once."""
    try:
        server = result_of(get_json(opener, url, "/server/info", deadline))
    except FetchError as err:
        return answer(say_fetch_error(err), ok=False)
    if server.get("klippy_connected") is False:
        return answer(CONTROL_NOTICES["disconnected"], ok=False)
    klippy = clean_text(server.get("klippy_state"), 20).lower()
    try:
        send(opener, url, "/printer/emergency_stop", "POST", deadline)
    except SendError as err:
        return answer("Moonraker refused the emergency stop%s" % ((": " + err.message) if err.message else "."),
                      ok=False)
    except FetchError:
        reached, seen = wait_for_klippy(opener, url, deadline, ("shutdown", "error"))
        if reached:
            return answer("Emergency stop sent: Klipper is now in %s. It needs a firmware restart before it can be "
                          "used again." % seen)
        return answer(CONTROL_NOTICES["sending_timeout"] + " Check the printer now: an emergency stop may or may not "
                      "have stopped it. Bosun did not send it a second time.", ok=False)
    if klippy in ("shutdown", "error"):
        return answer("Emergency stop sent: Klipper was already in %s. It needs a firmware restart before it can be "
                      "used again." % klippy)
    reached, seen = wait_for_klippy(opener, url, deadline, ("shutdown", "error"))
    if reached:
        return answer("Emergency stop sent: Klipper is now in %s. It needs a firmware restart before it can be used "
                      "again." % seen)
    return answer(CONTROL_NOTICES["not_confirmed"] % ("The emergency stop", seen or "the state it was in"),
                  ok=True, confirmed=False)


def do_firmware_restart(opener, url, deadline):
    """Only when Klipper is shut down, in error, or idle: a firmware restart during a print throws the print away."""
    try:
        server = result_of(get_json(opener, url, "/server/info", deadline))
    except FetchError as err:
        return answer(say_fetch_error(err), ok=False)
    if server.get("klippy_connected") is False:
        return answer(CONTROL_NOTICES["disconnected"], ok=False)
    klippy = clean_text(server.get("klippy_state"), 20).lower()
    if klippy in ("startup",):
        return answer("Klipper is starting, so nothing was sent. Wait for it to be ready.", ok=False)
    if klippy == "ready":
        reader = read_printer(opener, url, deadline)
        if not reader["ok"]:
            return answer(reader["say"], ok=False)
        if reader["printState"] in ("printing", "paused"):
            return answer("The printer is %s, so the firmware restart was not sent: it would end that print."
                          % state_words(reader), ok=False)
        if reader["macro"]:
            return answer("The printer is running commands (a macro, a calibration or a manual move), so the firmware "
                          "restart was not sent.", ok=False)
    elif klippy not in ("shutdown", "error"):
        return answer(CONTROL_NOTICES["not_ready"] % (klippy or "unknown"), ok=False)
    try:
        send(opener, url, "/printer/firmware_restart", "POST", deadline)
    except SendError as err:
        return answer("Moonraker refused the firmware restart%s" % ((": " + err.message) if err.message else "."),
                      ok=False)
    except FetchError:
        reached, seen = wait_for_klippy(opener, url, deadline, ("ready",))
        if reached:
            return answer("Firmware restart sent: Klipper is ready.")
        return answer(CONTROL_NOTICES["sending_timeout"] + " Check the printer before trying again; Bosun did not send "
                      "it a second time.", ok=False)
    reached, seen = wait_for_klippy(opener, url, deadline, ("ready",))
    if reached:
        return answer("Firmware restart sent: Klipper is ready.")
    return answer(CONTROL_NOTICES["not_confirmed"] % ("The firmware restart", seen or "another state"),
                  ok=True, confirmed=False)


def do_temperature(opener, url, params, deadline):
    """Set one heater's target, or (with an empty heater and a target of 0) turn every heater off."""
    wanted = no(params, "heater")
    raw_target = no(params, "target")
    try:
        target = float(raw_target)
    except ValueError:
        return answer("The target temperature is not a number, so nothing was sent.", ok=False)
    if not (0.0 <= target <= MAX_HEAT_C):
        return answer("The target temperature must be between 0 and %d \u00b0C, so nothing was sent." % MAX_HEAT_C,
                      ok=False)
    reader = read_printer(opener, url, deadline, want_config=True)
    if not reader["ok"]:
        return answer(reader["say"], ok=False)
    if not wanted:
        return heat_every_heater_off(opener, url, reader, target, deadline)
    heater = find_heater(reader, wanted)
    if heater is None:
        names = ", ".join(sorted({heater["key"] for heater in reader["heaters"]})) or "none"
        return answer("This printer has no heater \"%s\" (it has: %s), so nothing was sent." % (wanted, names),
                      ok=False)
    refusal = check_target(reader, heater, target)
    if refusal:
        return answer(refusal, ok=False)
    try:
        set_target(opener, url, deadline, heater, target)
    except SendError as err:
        return answer("Moonraker refused the temperature%s" % ((": " + err.message) if err.message else "."), ok=False)
    except FetchError:
        reached, _seen = poll_temperature(opener, url, deadline, heater, target)
        if reached:
            return answer("%s set to %s." % (heater["label"], _target_words(target)))
        return answer(CONTROL_NOTICES["sending_timeout"] + " Check the printer before trying again; Bosun did not send "
                      "it a second time.", ok=False)
    reached, _seen = poll_temperature(opener, url, deadline, heater, target)
    if reached:
        return answer("%s set to %s." % (heater["label"], _target_words(target)))
    return answer(CONTROL_NOTICES["not_confirmed"] % ("The target for %s" % heater["label"], "no target"),
                  ok=True, confirmed=False)


def check_target(reader, heater, target):
    """The rule for one heater: never above its own `max_temp`, never off or below the current target during a print,
    and nothing at all while the print waits on a heater (Klipper would run it at a random later moment). Returns the
    refusal, or "" when it may be set."""
    if heating_for_print(reader):
        return ("The printer is heating up for the print; try again when it prints.")
    limit = max_temp_of(reader, heater)
    if limit is None:
        return ("The maximum temperature of %s could not be read from Klipper's own configuration, so nothing was "
                "sent." % heater["label"])
    if target > limit:
        return ("%s is not allowed above %d \u00b0C (its max_temp), so nothing was sent."
                % (heater["label"], round(limit)))
    if printing_now(reader) and target < (heater.get("target") or 0):
        return ("A print is running and %s is at a target of %s: Bosun does not lower or turn off a heater during a "
                "print." % (heater["label"], _target_words(heater.get("target") or 0)))
    return ""


def heat_every_heater_off(opener, url, reader, target, deadline):
    """Turn off every heater the printer has (nozzles, bed and heater_generic), refusing during a print."""
    if printing_now(reader):
        return answer("A print is running (%s), so the heaters were left alone: turning them off would end it."
                      % state_words(reader), ok=False)
    if target != 0:
        return answer("Bosun turns off every heater with a target of 0; use a heater name to set another target.",
                      ok=False)
    heaters = [heater for heater in reader["heaters"] if heater["kind"] in ("extruder", "bed", "generic")]
    if not heaters:
        return answer("This printer reports no heater to turn off.", ok=False)
    turned = []
    for heater in heaters:
        try:
            set_target(opener, url, deadline, heater, 0.0)
        except SendError as err:
            return answer("Moonraker refused to turn %s off%s%s"
                          % (heater["label"], ": " if err.message else ".",
                             err.message or (" Turned off before it: " + ", ".join(turned) + "." if turned else "")),
                          ok=False)
        except FetchError:
            return answer(CONTROL_NOTICES["sending_timeout"] + " Turned off before it: %s. Bosun did not send it a "
                          "second time." % (", ".join(turned) or "none"), ok=False)
        turned.append(heater["label"])
    for heater in heaters:
        poll_temperature(opener, url, deadline, heater, 0.0)
    return answer("Heaters off: %s." % ", ".join(turned))


def do_preheat(opener, url, params, deadline):
    """Preheat the first nozzle and the bed from the widget's own presets (PLA, PETG, ABS, TPU by default)."""
    preset = no(params, "preset")
    if preset not in ("pla", "petg", "abs", "tpu"):
        return answer("This action does not know the preset \"%s\", so nothing was sent." % preset, ok=False)
    try:
        nozzle_target = float(no(params, preset + "_nozzle"))
        bed_target = float(no(params, preset + "_bed"))
    except ValueError:
        return answer("The %s preset in this widget's settings is not a number, so nothing was sent."
                      % preset.upper(), ok=False)
    for value in (nozzle_target, bed_target):
        if not (0.0 <= value <= MAX_HEAT_C):
            return answer("The %s preset in this widget's settings is out of range, so nothing was sent."
                          % preset.upper(), ok=False)
    reader = read_printer(opener, url, deadline, want_config=True)
    if not reader["ok"]:
        return answer(reader["say"], ok=False)
    nozzle = next((heater for heater in reader["heaters"] if heater["kind"] == "extruder"), None)
    bed = next((heater for heater in reader["heaters"] if heater["kind"] == "bed"), None)
    wanted = []
    if nozzle is not None:
        wanted.append((nozzle, nozzle_target))
    if bed is not None and bed_target > 0:
        wanted.append((bed, bed_target))
    if not wanted:
        return answer("This printer reports no nozzle and no bed to preheat, so nothing was sent.", ok=False)
    for heater, target in wanted:
        refusal = check_target(reader, heater, target)
        if refusal:
            return answer(refusal, ok=False)
    done = []
    for heater, target in wanted:
        try:
            set_target(opener, url, deadline, heater, target)
        except SendError as err:
            return answer("Moonraker refused the temperature for %s%s%s"
                          % (heater["label"], ": " if err.message else ".", err.message or ""), ok=False)
        except FetchError:
            return answer(CONTROL_NOTICES["sending_timeout"] + " Set before it: %s. Bosun did not send it a second "
                          "time." % (", ".join(done) or "nothing"), ok=False)
        done.append("%s %s" % (heater["label"], _target_words(target)))
    for heater, target in wanted:
        poll_temperature(opener, url, deadline, heater, target)
    return answer("%s preheat: %s." % (preset.upper(), ", ".join(done)))


def do_delete_file(opener, url, params, deadline):
    """Delete one print file: only a name Moonraker lists, never the file that is printing or paused."""
    wanted = no(params, "file")
    reader = read_printer(opener, url, deadline)
    if not reader["ok"]:
        return answer(reader["say"], ok=False)
    if reader["printState"] in ("printing", "paused") and reader["filename"] == wanted:
        return answer("\"%s\" is the print that is %s, so it was not deleted." % (wanted, reader["printState"]),
                      ok=False)
    files, reason = listing_of(opener, url, deadline)
    if files is None:
        return answer(reason, ok=False)
    if wanted not in files:
        return answer("\"%s\" is not one of the files Moonraker lists under gcodes, so nothing was deleted." % wanted,
                      ok=False)
    path = "/server/files/gcodes/" + urllib.parse.quote(wanted, safe="/")
    try:
        send(opener, url, path, "DELETE", deadline)
    except SendError as err:
        return answer("Moonraker refused to delete \"%s\"%s" % (wanted, (": " + err.message) if err.message else "."),
                      ok=False)
    except FetchError:
        return answer(CONTROL_NOTICES["sending_timeout"] + " Check the printer's files before trying again; Bosun did "
                      "not send it a second time.", ok=False)
    return answer("Deleted \"%s\"." % wanted)


HANDLERS = {
    "start": do_start,
    "command": do_command,
    "temperature": do_temperature,
    "preheat": do_preheat,
    "delete_file": do_delete_file,
}


def act(mode):
    """Run one action: the widget's settings decide the printer and whether this widget may command it, so nothing here
    ever reads an address from anything else."""
    params, url, _control, refusal = gate()
    if refusal:
        emit(answer(refusal, ok=False))
        return 1
    handler = HANDLERS.get(mode)
    if handler is None:
        emit(answer("This Klipper widget has no action \"%s\"." % clean_text(mode, 40), ok=False))
        return 1
    deadline = time.monotonic() + ACTION_BUDGET
    opener = make_opener()
    try:
        result = handler(opener, url, params, deadline)
    except Exception:
        # Nothing of the failure text reaches the output: it can hold the address or an answer's content.
        import traceback
        traceback.print_exc()
        result = answer(NOTICE_FAILED, ok=False)
    emit(result)
    return 0 if result.get("ok") else 1


def main(argv):
    mode = argv[1] if len(argv) > 1 else ""
    if mode != "act":
        emit(answer(NOTICE_FAILED, ok=False))
        return 1
    return act(argv[2] if len(argv) > 2 else "")


if __name__ == "__main__":
    sys.exit(main(sys.argv))
BOSUN_MOONRAKER_CONTROL_PY
}

# Run one action: $1 is the action ("start", "command", "temperature", "preheat" or "delete_file"). The address, the
# widget's control setting and the action's own parameters arrive in BOSUN_PARAM_*, which the runtime fills on the
# server, so no caller ever names the printer and no caller text reaches G-code.
moonraker_act() {
  { moonraker_core_py; moonraker_control_py; } | python3 - "act" "$1"
}
