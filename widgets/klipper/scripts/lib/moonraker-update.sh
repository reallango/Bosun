# Updates of the printer's own software, shared by this package's update scripts, prepended by the runtime ("include")
# after scripts/lib/moonraker.sh. The action scripts also include scripts/lib/moonraker-control.sh, whose `gate()` is the
# one server-side check of the widget's `control` setting and whose `SendError` / `printer_message` carry Moonraker's own
# sentence for a refused write; the read-only `updates` dataset includes the reader alone, so nothing here is written by
# it.
#
# The rules it keeps:
#  - every request is a fixed Moonraker endpoint below the address taken from the widget's own settings, never from a
#    caller, and never a redirect, a proxy or an answer over 1 MB;
#  - the component is a key of Moonraker's own `version_info`: no caller text is ever sent, and `system` (the operating
#    system packages) is never touched here;
#  - nothing is sent before a config backup exists on the printer, verified by listing it again;
#  - one component at a time, at most once, never a second send because an answer was lost: the printer decides;
#  - a rollback is only ever asked for by a person; this program never rolls back by itself.

moonraker_update_py() {
  cat <<'BOSUN_MOONRAKER_UPDATE_PY'
UPDATE_PATH = "/machine/update/status"
REFRESH_PATH = "/machine/update/refresh"
UPGRADE_PATH = "/machine/update/upgrade"
ROLLBACK_PATH = "/machine/update/rollback"
ZIP_PATH = "/server/files/zip"
DIRECTORY_PATH = "/server/files/directory"
CONFIG_ROOT = "config"
BACKUP_DIRNAME = "bosun-backups"
BACKUP_FOLDER = CONFIG_ROOT + "/" + BACKUP_DIRNAME
# Exactly what this package writes: a UTC stamp and .zip, nothing else is ever deleted.
BACKUP_NAME_RE = re.compile(r"^[0-9]{8}T[0-9]{6}Z\.zip$")
BACKUP_KEEP = 5
MIN_FREE_BYTES = 500 * 1024 * 1024
# A component's name as Moonraker lists it: a config section name, never a separator.
COMPONENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]{0,79}$")
MAX_COMPONENTS = 40
# `/machine/update/upgrade` arrived in Moonraker API 1.5.0; before it, one endpoint per component.
API_WITH_UPGRADE = (1, 5, 0)
DEPRECATED_PATHS = {"klipper": "/machine/update/klipper", "moonraker": "/machine/update/moonraker"}
# Moonraker blocks its answer until the update is done: seconds here, minutes on a slow board. A longer wait is read as
# "answer lost" and settled by polling, which is why the send itself is never repeated.
SEND_WAIT = 60.0
# The whole run stays under the script's own 1800 s cap: backup, 15 minutes of updating and 2 minutes of Klipper.
UPDATE_BUDGET = 1740.0
MAX_LINE = 300


def env_seconds(name, default, floor=0.0, ceiling=None):
    """A wait of this program, made short by the package's own tests and by nothing else: Bosun sets none of these, so
    the defaults a person was promised (15 minutes of updating, 2 minutes of Klipper) are what really runs. A value is
    never longer than the default."""
    try:
        value = float(os.environ.get(name) or "")
    except ValueError:
        return default
    if value != value or value < floor:
        return default
    return min(value, ceiling if ceiling is not None else default)


BUSY_WAIT = env_seconds("BOSUN_KLIPPER_BUSY_WAIT", 900.0, 0.5)
READY_WAIT = env_seconds("BOSUN_KLIPPER_READY_WAIT", 120.0, 0.5)
# How long a "ready" from the old Klipper process is doubted after an update.
SETTLE_WAIT = min(20.0, READY_WAIT / 2)
# How long Moonraker gets to restart itself after it updated itself.
MOONRAKER_WAIT = min(60.0, READY_WAIT)
POLL_EVERY = env_seconds("BOSUN_KLIPPER_POLL", 2.0, 0.05, 5.0)

HALF_DONE = (
    "The new files are installed, but the old Klipper is still running: Moonraker is not allowed to restart services. "
    "Restart the Klipper service, or roll back.")
NOTICE_MCU_MISMATCH = (
    "The printer's boards may not match this Klipper: a board firmware mismatch looks exactly like this, and flashing a "
    "board is manual.")

UPDATE_NOTICES = {
    "no_update_manager": (
        "This printer does not report its updates. Moonraker's [update_manager] component has to be enabled in "
        "moonraker.conf for Klipper, Moonraker and its add-ons to be shown."),
    "no_component": (
        "Name one component the printer's update manager reports, exactly as the Updates table lists it: Klipper, "
        "Moonraker, Mainsail, Fluidd or another add-on."),
    "unknown": "\"%s\" is not a component this printer's update manager reports, so nothing was sent.",
    "system": (
        "Operating system packages are not updated here: Bosun's own updates widget does that on the server. This page "
        "updates Klipper and its add-ons, one at a time."),
    "busy": (
        "Moonraker is already updating something, so nothing was sent. Try again when the update that is running has "
        "finished."),
    "disconnected": (
        "Moonraker is running but Klipper is not connected, so nothing was sent. Start Klipper on the printer and try "
        "again."),
    "printing": "The printer is %s, so nothing was sent. Check for updates or update when the printer is idle.",
    "commands": (
        "The printer is running commands (a calibration, a macro or a manual move), so nothing was sent. Try again when "
        "it is idle."),
    "not_ready": "Klipper is %s, so nothing was sent. Bring it back to ready first (Mainsail or Fluidd).",
    "unknown_state": (
        "The print state could not be read from Klipper, so Bosun cannot tell whether the printer is idle. Nothing was "
        "sent."),
    "heaters_unknown": (
        "Klipper did not say whether a heater is on, so nothing was sent. Try again once the printer answers."),
    "heater_on": "A heater is on (%s), so nothing was sent. Turn the heaters off and update when the printer is idle.",
    "up_to_date": "%s is already up to date (%s), so nothing was sent.",
    "cannot": "%s cannot be updated: %s. Nothing was sent.",
    "no_rollback": (
        "%s has nothing to roll back to: Moonraker reports no earlier version for it, so nothing was sent."),
    "disk_unknown": (
        "Bosun could not read how much space is free on the printer's data disk, so it did not start an update that "
        "might fill it. Try again once the printer answers."),
    "disk": (
        "The printer has %s free on its data disk, which is under the 500 MB an update needs, so nothing was sent."),
    "no_listing": (
        "The printer's config folder could not be listed, so Bosun could not back it up. Nothing was sent."),
    "no_backup": "The config backup did not work, so nothing was updated: %s.",
    "firmware_jump": (
        "%s would go from %s to %s, which crosses a release: such a jump can need new firmware on the printer's boards "
        "(%s), and flashing a board is manual. Nothing was sent. To do it anyway, use \"Update with the firmware risk "
        "accepted\" on the Updates page (accept_firmware_risk)."),
    "refused": "Moonraker refused to update %s%s. Nothing else was sent.",
    "refused_rollback": "Moonraker refused to roll %s back%s. Nothing else was sent.",
    "old_api": (
        "Moonraker cannot update %s from here: this API version has no endpoint for it. Update Klipper and Moonraker "
        "themselves from Mainsail or Fluidd, and Moonraker to a version with API 1.5.0 for the rest."),
    "refresh_refused": "Moonraker refused the update check%s. Nothing else was sent.",
    "refresh_lost": (
        "Moonraker did not answer the update check, so Bosun cannot tell whether it ran. The table is read again on the "
        "next look; nothing was sent twice."),
    "status_lost": (
        "Bosun could not read the update status after the update, so it cannot tell whether it finished. Look at the "
        "printer and check again; nothing was sent twice."),
    "busy_timeout": (
        "Moonraker still reported an update in progress after 15 minutes, so Bosun stopped waiting. The update was sent "
        "once; look at the printer's own update panel before trying again."),
    "no_version": "Bosun could not read %s's version after the update, so it cannot tell whether it worked.",
    "unchanged": (
        "%s still reports %s after the update, so Bosun cannot confirm that anything changed. Check the printer's own "
        "update panel."),
}

MCU_MISMATCH_PHRASES = ("protocol error", "unable to connect", "command format mismatch", "must be updated")


def one_line(text, limit=MAX_LINE):
    """The printer's own sentence as one line: trimmed, newlines folded to spaces, capped."""
    kept = clean_text(text, limit * 2)
    return re.sub(r"\s*[\r\n]+\s*", " ", kept).strip()[:limit]


def step(text):
    print("[step] " + one_line(text, MAX_LINE))
    sys.stdout.flush()


def finish(text, ok=True):
    """The protocol's last line: what happened. A failure is `ERROR:` and the script's exit code 1."""
    print(("DONE " if ok else "ERROR: ") + one_line(text, 480))
    sys.stdout.flush()
    return 0 if ok else 1


def human_mb(value):
    return "%d MB" % int(value // (1024 * 1024))


# --- reading the update manager -------------------------------------------------------------------------------------

def api_text(server):
    """Moonraker sends `api_version` as a list ([1, 5, 0]) and `api_version_string` as text."""
    listed = dict_of(server).get("api_version")
    if isinstance(listed, list) and listed:
        return ".".join(str(part) for part in listed[:3] if isinstance(part, int))
    return clean_text(dict_of(server).get("api_version_string") or listed, 20)


def api_tuple(server):
    """Moonraker's own `api_version` as (major, minor, patch), or None when it cannot be read."""
    raw = api_text(server)
    if not raw:
        return None
    parts = raw.split(".")
    numbers = []
    for part in parts[:3]:
        try:
            numbers.append(int(part))
        except ValueError:
            return None
    while len(numbers) < 3:
        numbers.append(0)
    return tuple(numbers)


def supports_upgrade(server):
    """Whether `/machine/update/upgrade` exists (API 1.5.0). An unreadable version is settled by the deprecated paths."""
    api = api_tuple(server)
    return api is not None and api >= API_WITH_UPGRADE


def update_status(opener, url, deadline):
    """Moonraker's update status, always read without `refresh` (a refresh is CPU heavy and only ever runs on a click)."""
    return result_of(get_json(opener, url, UPDATE_PATH, deadline))


def version_info(status):
    info = dict_of(status).get("version_info")
    if not isinstance(info, dict):
        return {}
    return info


def component_names(status):
    """The components a person may update here, in a stable order: Klipper, Moonraker, then the rest by name."""
    names = [name for name in version_info(status) if name != "system" and COMPONENT_RE.match(name)]
    names.sort(key=lambda name: (name != "klipper", name != "moonraker", name.lower()))
    return names[:MAX_COMPONENTS]


def behind_of(info):
    """How many commits the component is behind: `commits_behind_count`, else the length of `commits_behind`."""
    count = num(dict_of(info).get("commits_behind_count"))
    if count is None:
        behind = dict_of(info).get("commits_behind")
        if isinstance(behind, list):
            count = float(len(behind))
    if count is None or count < 0:
        return 0
    return int(count)


def version_of(info):
    return clean_text(dict_of(info).get("version"), 80)


def remote_version_of(info):
    return clean_text(dict_of(info).get("remote_version"), 80)


def rollback_version_of(info):
    return clean_text(dict_of(info).get("rollback_version"), 80)


def has_update(info):
    """Whether Moonraker reports something to install: commits behind, or another version than the installed one."""
    if behind_of(info) > 0:
        return True
    current = version_of(info)
    remote = remote_version_of(info)
    # Some web add-ons report `v1.39.0` installed and `1.39.0` available: the same version.
    return bool(current and remote and current.lstrip("v") != remote.lstrip("v"))


def warnings_of(info):
    """Moonraker's own warnings: any of them disables updates for that component."""
    raw = dict_of(info).get("warnings")
    out = []
    for item in raw if isinstance(raw, list) else []:
        text = one_line(item, 120)
        if text:
            out.append(text)
    return out[:3]


def anomalies_of(info):
    raw = dict_of(info).get("anomalies")
    out = []
    for item in raw if isinstance(raw, list) else []:
        text = one_line(item, 120)
        if text:
            out.append(text)
    return out[:3]


def component_problem(info, for_update=True):
    """Why Moonraker would refuse to touch this component, in plain words, or "" when nothing is wrong.

    A field Moonraker does not report is unknown, not false: only an explicit refusal of its own counts here.
    """
    if dict_of(info).get("corrupt") is True:
        return "the repository is corrupt"
    warnings = warnings_of(info)
    if warnings:
        return "Moonraker reports warnings for it (%s), and updates are disabled while they last" % warnings[0]
    if dict_of(info).get("is_dirty") is True:
        return "it has local changes, and Moonraker does not update a modified repository"
    if dict_of(info).get("detached") is True:
        return "it is on a detached commit"
    anomalies = anomalies_of(info)
    if anomalies:
        return "Moonraker reports an anomaly (%s)" % anomalies[0]
    if for_update and dict_of(info).get("is_valid") is False:
        return "Moonraker reports it as not valid"
    return ""


RELEASE_RE = re.compile(r"^v?([0-9]+)\.([0-9]+)")


def release_of(version):
    """The release a version belongs to: its first two numbers (Klipper `v0.13.0-311-g...` -> (0, 13)). None if unread."""
    match = RELEASE_RE.match(version or "")
    return (int(match.group(1)), int(match.group(2))) if match else None


def release_jump(old, new):
    """True when the two versions cross a release, None when that cannot be read. Such a jump can need new firmware."""
    left, right = release_of(old), release_of(new)
    if left is None or right is None:
        return None
    return left != right


GIT_SUFFIX_RE = re.compile(r"-(?:g[0-9a-f]{6,}|dirty)$")


def versions_match(installed, running):
    """Whether the installed version and the one Klipper runs are the same, read tolerantly: the status says
    `v0.13.0-0` while the running process reports `v0.13.0-0-g61c0c8d2e`. None when either cannot be read, so a
    mismatch is never claimed from nothing."""
    left = GIT_SUFFIX_RE.sub("", clean_text(installed, 80))
    right = GIT_SUFFIX_RE.sub("", clean_text(running, 80))
    if not left or not right:
        return None
    if left == right:
        return True
    shorter, longer = (left, right) if len(left) < len(right) else (right, left)
    if not longer.startswith(shorter):
        return False
    # Only a whole extra segment counts: v0.13.0-311-g1234567 against v0.13.0, never v0.13.0-3 against v0.13.0-311.
    return longer[len(shorter):].startswith("-")


def boards_label(boards):
    """The boards of the printer as a person reads them: "mcu v0.13.0..., mcu toolhead v0.13.0..."."""
    if not boards:
        return "the boards could not be read"
    parts = []
    for board in boards[:4]:
        parts.append("%s %s" % (board["name"], board["version"] or "version unknown"))
    if len(boards) > 4:
        parts.append("and %d more" % (len(boards) - 4))
    return ", ".join(parts)


# --- reading the printer ---------------------------------------------------------------------------------------------

def glance(opener, url, deadline):
    """Moonraker and Klipper only, enough to see whether Klipper is ready and which version it runs. (None, sentence)
    when Moonraker itself gave no answer; a Klipper that is not connected is a reader with `connected` false."""
    try:
        server = result_of(get_json(opener, url, "/server/info", deadline))
    except FetchError as err:
        return None, failure(err)["notice"]
    out = {"server": server, "connected": server.get("klippy_connected") is not False, "klippy": "",
           "info": {}, "message": "", "runningVersion": "", "processId": None, "printState": "", "printFile": "",
           "runningCommands": False, "heaters": None}
    out["klippy"] = clean_text(server.get("klippy_state"), 20).lower()
    if not out["connected"]:
        out["klippy"] = out["klippy"] or "disconnected"
        return out, ""
    try:
        info = result_of(get_json(opener, url, "/printer/info", deadline))
    except FetchError as err:
        if err.kind == "unavailable":
            out["connected"] = False
            out["klippy"] = out["klippy"] or "disconnected"
            return out, ""
        if err.kind != "http":
            return None, failure(err)["notice"]
        info = {}
    out["info"] = info
    out["klippy"] = clean_text(info.get("state"), 20).lower() or out["klippy"]
    out["message"] = clean_text(info.get("state_message"))
    out["runningVersion"] = clean_text(info.get("software_version"), 80)
    process = num(info.get("process_id"))
    out["processId"] = int(process) if process is not None else None
    return out, ""


def updatable_objects(names):
    """The objects this look reads: the print state, the idle state and every heater."""
    chosen = [name for name in ("print_stats", "idle_timeout") if name in names]
    heaters = [name for name in names if EXTRUDER_RE.match(name)]
    heaters.sort(key=lambda name: int(EXTRUDER_RE.match(name).group(1) or -1))
    heaters += [name for name in names if name in ("heater_bed", "heater_generic", "temperature_fan")]
    heaters += [name for name in names if name.startswith(HEATER_PREFIXES)]
    seen = []
    for name in heaters:
        if name not in seen and name in names:
            seen.append(name)
    return chosen + seen


def board_names(names):
    """The printer's boards: `mcu` and every `mcu <name>` Klipper reports."""
    boards = [name for name in names if name == "mcu" or name.startswith("mcu ")]
    boards.sort(key=lambda name: (name != "mcu", name))
    return boards


def printer_now(opener, url, deadline):
    """What the printer is doing right now: the print state, the heaters and the firmware each board reports.

    Klipper may be shut down: this reads and does not refuse, so that a rollback stays possible exactly when it is
    needed. One query carries all of it, and nothing here is more than the printer needs. (None, sentence) when
    Moonraker gave no answer at all."""
    reader, why = glance(opener, url, deadline)
    if reader is None:
        return None, why
    reader["boards"] = []
    if not reader["connected"]:
        return reader, ""
    try:
        listing = result_of(get_json(opener, url, "/printer/objects/list", deadline))
    except FetchError as err:
        if err.kind == "unavailable":
            reader["connected"] = False
        return reader, ""
    names = [name for name in listing.get("objects") or [] if isinstance(name, str)]
    objects = updatable_objects(names)
    boards = board_names(names)
    if not objects:
        return reader, ""
    parts = [urllib.parse.quote(name, safe="") for name in objects]
    parts += [urllib.parse.quote(name, safe="") + "=mcu_version" for name in boards]
    query = "/printer/objects/query?" + "&".join(parts)
    try:
        status = dict_of(result_of(get_json(opener, url, query, deadline)).get("status"))
    except FetchError:
        return reader, ""
    if not status:
        return reader, ""
    reader["boards"] = [{"name": name,
                         "version": clean_text(dict_of(status.get(name)).get("mcu_version"), 60)}
                        for name in boards]
    if "print_stats" not in objects:
        return reader, ""
    stats = dict_of(status.get("print_stats"))
    reader["printState"] = clean_text(stats.get("state"), 20).lower()
    reader["printFile"] = clean_text(stats.get("filename"), 200)
    reader["runningCommands"] = clean_text(dict_of(status.get("idle_timeout")).get("state"), 20).lower() == "printing"
    hot = []
    unknown = False
    for name in objects:
        if not (EXTRUDER_RE.match(name) or name == "heater_bed" or name.startswith(HEATER_PREFIXES)):
            continue
        target = num(dict_of(status.get(name)).get("target"))
        if target is None:
            unknown = True
        elif target > 0:
            hot.append("%s %d \u00b0C" % (heater_name(name), round(target)))
    reader["heaters"] = None if unknown else hot
    return reader, ""


def printing_refusal(reader, allow_stopped):
    """The plain sentence when a print or the printer's own commands are running, else ""."""
    if reader is None:
        return UPDATE_NOTICES["unknown_state"]
    state = reader.get("printState") or ""
    if state in ("printing", "paused"):
        text = "printing" if state == "printing" else "paused"
        if reader.get("printFile"):
            text += " " + reader["printFile"]
        return UPDATE_NOTICES["printing"] % text
    if state and state not in ("standby", "complete", "cancelled", "error"):
        return UPDATE_NOTICES["unknown_state"]
    if not state:
        # Nothing in a shut-down or disconnected printer can print; a ready one has to say.
        if reader["klippy"] == "ready" or not allow_stopped:
            return UPDATE_NOTICES["unknown_state"]
    if reader.get("runningCommands"):
        return UPDATE_NOTICES["commands"]
    return ""


def state_refusal(reader, allow_stopped):
    """The plain sentence when the printer may not be touched now, else "". `allow_stopped` is for a rollback: Klipper
    in error or shutdown is when it is needed most, and nothing prints in that state."""
    if reader is None:
        return UPDATE_NOTICES["unknown_state"]
    if not reader["connected"]:
        return "" if allow_stopped else UPDATE_NOTICES["disconnected"]
    refusal = printing_refusal(reader, allow_stopped)
    if refusal:
        return refusal
    klippy = reader["klippy"]
    if klippy in ("shutdown", "error"):
        if not allow_stopped:
            return UPDATE_NOTICES["not_ready"] % klippy
    elif klippy != "ready" and not allow_stopped:
        return UPDATE_NOTICES["not_ready"] % (klippy or "in an unknown state")
    heaters = reader.get("heaters")
    if heaters is None:
        # Klipper stopped means the heaters are off; a ready one has to say what it is heating.
        if klippy == "ready":
            return UPDATE_NOTICES["heaters_unknown"]
    elif heaters:
        return UPDATE_NOTICES["heater_on"] % ", ".join(heaters[:3])
    return ""


# --- the config backup -----------------------------------------------------------------------------------------------

def folder_path(folder):
    return DIRECTORY_PATH + "?path=" + urllib.parse.quote(folder, safe="/")


def config_listing(opener, url, deadline):
    """The config root: its files, its folders and the disk usage. (None, sentence) when it cannot be read."""
    try:
        return result_of(get_json(opener, url, folder_path(CONFIG_ROOT), deadline)), ""
    except FetchError as err:
        return None, failure(err)["notice"]


def folder_names(listing):
    names = []
    for item in dict_of(listing).get("dirs") or []:
        name = single_name(dict_of(item).get("dirname"))
        if name:
            names.append(name)
    return names


def config_items(listing):
    """What the zip holds: every file and folder of the config root, never the backup folder itself (which would put
    the older zips inside the new one)."""
    items = []
    for item in dict_of(listing).get("files") or []:
        name = single_name(dict_of(item).get("filename"))
        if name:
            items.append(CONFIG_ROOT + "/" + name)
    for name in folder_names(listing):
        if name != BACKUP_DIRNAME:
            items.append(CONFIG_ROOT + "/" + name)
    return items


def free_space(listing):
    disk = disk_of(listing)
    if not disk or "free" not in disk:
        return None
    return disk["free"]


def backup_rows(listing):
    """The zips this package wrote in the backup folder, newest first, from one listing of that folder."""
    rows = []
    for item in dict_of(listing).get("files") or []:
        entry = dict_of(item)
        name = single_name(entry.get("filename"))
        if not name or not BACKUP_NAME_RE.match(name):
            continue
        size = num(entry.get("size"))
        row = {"name": name, "sizeBytes": int(size) if size is not None else 0}
        modified = num(entry.get("modified"))
        stamp = iso_time(modified)
        if stamp:
            row["modified"] = stamp
            row["modifiedMs"] = int(modified * 1000)
        rows.append(row)
    rows.sort(key=lambda row: row["name"], reverse=True)
    return rows


def backups_of(opener, url, deadline):
    """The backups on the printer. (rows, True) or ([], False) when the folder itself cannot be read."""
    try:
        listing = result_of(get_json(opener, url, folder_path(BACKUP_FOLDER), deadline))
    except FetchError as err:
        return [], err.kind != "http"
    return backup_rows(listing), True


def utc_stamp():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def make_backup(opener, url, stamp, listing, deadline):
    """Zip the config folder to config/bosun-backups/<stamp>.zip, verify it on the printer, then keep the newest five.
    (True, path) or (False, sentence): without a verified backup nothing is updated."""
    dest = BACKUP_FOLDER + "/" + stamp + ".zip"
    if BACKUP_DIRNAME not in folder_names(listing):
        try:
            write_call(opener, url, DIRECTORY_PATH, "POST", {"path": BACKUP_FOLDER}, deadline, timeout=SEND_WAIT)
        except SendError as err:
            return False, "Moonraker refused to create %s%s" % (
                BACKUP_FOLDER, (": " + err.message) if err.message else "")
        except FetchError:
            return False, "Moonraker did not answer while Bosun created %s" % BACKUP_FOLDER
    items = config_items(listing)
    if not items:
        return False, "the config folder is empty or could not be read"
    try:
        answer = write_call(opener, url, ZIP_PATH, "POST",
                            {"dest": dest, "items": items, "store_only": False}, deadline, timeout=SEND_WAIT)
    except SendError as err:
        return False, "Moonraker refused to write %s%s" % (dest, (": " + err.message) if err.message else "")
    except FetchError:
        return False, "Moonraker did not answer while Bosun wrote %s" % dest
    size = num(dict_of(result_of(answer).get("destination")).get("size"))
    rows, read = backups_of(opener, url, deadline)
    if not read:
        return False, "Bosun could not read %s back" % BACKUP_FOLDER
    found = next((row for row in rows if row["name"] == stamp + ".zip"), None)
    if found is None:
        return False, "%s is not on the printer after writing it" % dest
    if found["sizeBytes"] <= 0 or (size is not None and size <= 0):
        return False, "%s is empty" % dest
    prune_backups(opener, url, deadline, rows)
    return True, dest


BACKUPS_NOTICE = (
    "Bosun keeps the newest %d config backups it made in %s and deletes older ones it made there; it never touches "
    "another file." % (BACKUP_KEEP, BACKUP_FOLDER))


def prune_backups(opener, url, deadline, rows):
    """Delete the oldest zips this package made beyond the newest five. Only a name that matches this package's own
    pattern exactly, in exactly this folder, is ever deleted."""
    for row in rows[BACKUP_KEEP:]:
        name = row["name"]
        if not BACKUP_NAME_RE.match(name) or "/" in name:
            continue
        path = "/server/files/" + BACKUP_FOLDER + "/" + urllib.parse.quote(name)
        try:
            write_call(opener, url, path, "DELETE", None, deadline, timeout=SEND_WAIT)
        except (SendError, FetchError):
            # A backup that cannot be deleted is not a reason to fail an update that already has one.
            continue


# --- the dataset -----------------------------------------------------------------------------------------------------

def state_of(info, running, klipper, busy=False):
    """The state of one row: what a person has to know, in the order that matters. (state, label, note).

    While Moonraker is updating, a component can report `version: "?"` and `is_valid: false`: that is the update in
    progress, not an error, so nothing is called invalid then."""
    if busy:
        return ("updating", "Updating now",
                "Moonraker is updating this printer right now: the row shows what it reported before the update started.")
    problem = component_problem(info, True)
    update = has_update(info)
    if klipper:
        match = versions_match(version_of(info), running)
        if match is False:
            return ("running_old", "Installed differs from running",
                    "The files are at %s but Klipper runs %s: restart the Klipper service, or roll back."
                    % (version_of(info) or "an unknown version", running))
    if problem:
        return ("cannot_update", "Cannot update: " + problem, "")
    if update:
        return ("update_available", "Update available", "")
    return ("up_to_date", "Up to date", "")


def component_row(name, info, running="", busy=False):
    """One row of the Updates table. Nothing of Moonraker's raw answer and no address reaches it."""
    state, label, note = state_of(info, running, name == "klipper", busy)
    current = version_of(info)
    remote = remote_version_of(info)
    rollback = rollback_version_of(info)
    jump = release_jump(current, remote) if name == "klipper" and remote else None
    problem = component_problem(info, True)
    row = {
        "name": name,
        "configuredType": clean_text(dict_of(info).get("configured_type"), 40),
        "installed": current or "unknown",
        "available": remote or "",
        "behind": behind_of(info),
        "rollbackVersion": rollback or "",
        "state": state,
        "stateLabel": label,
        "note": note or problem,
        "canUpdate": state == "update_available",
        "canRollback": bool(not busy and rollback and current and rollback != current
                            and not dict_of(info).get("corrupt") and not warnings_of(info)
                            and dict_of(info).get("is_dirty") is not True),
    }
    if name == "klipper" and running:
        row["running"] = running
    if jump and state == "update_available":
        row["firmwareRisk"] = 1
        row["firmwareLabel"] = "new firmware may be needed"
    return row


def firmware_warning(rows, boards):
    """The plain sentence of the page's warning block when Klipper crosses a release, else ""."""
    klipper = next((row for row in rows if row["name"] == "klipper"), None)
    if not klipper or not klipper.get("firmwareRisk"):
        return ""
    return ("Klipper would go from %s to %s, which crosses a release: that can need new firmware on the printer's "
            "boards (%s), and flashing a board is manual. Update it only if you can flash them, and accept the risk."
            % (klipper["installed"], klipper["available"], boards_label(boards)))


def updates_payload():
    """The `updates` dataset: what is out of date on the printer, the boards' firmware, the backups and the state of
    the update manager. Read-only: one status read and a look at the printer, nothing refreshed by itself."""
    url = printer_url()
    if not url:
        return {"available": False, "notice": NOTICE_BAD_URL}
    deadline = time.monotonic() + TOTAL_BUDGET + 6.0
    opener = make_opener()
    reader, why = printer_now(opener, url, deadline)
    if reader is None:
        return {"available": False, "notice": why}
    try:
        status = update_status(opener, url, deadline)
    except FetchError as err:
        if err.kind == "http":
            return {"available": False, "notice": UPDATE_NOTICES["no_update_manager"]}
        return {"available": False, "notice": failure(err)["notice"]}
    info = version_info(status)
    if not info:
        return {"available": False, "notice": UPDATE_NOTICES["no_update_manager"]}
    running = reader.get("runningVersion") or ""
    busy = dict_of(status).get("busy") is True
    rows = [component_row(name, info[name], running, busy) for name in component_names(status)]
    boards = reader.get("boards") or []
    backups, _read = backups_of(opener, url, deadline)
    state = reader.get("printState") or ""
    idle_notice = ""
    if state in ("printing", "paused"):
        idle_notice = ("The printer is %s%s: Bosun updates nothing until it is idle, and the table below still shows "
                       "what is out of date." % (state, (" " + reader["printFile"]) if reader.get("printFile") else ""))
    elif busy:
        idle_notice = ("Moonraker is updating something right now: the table shows the status as it was before, and the "
                       "update finishes on the printer.")
    system = dict_of(info.get("system"))
    packages = num(system.get("package_count"))
    payload = {
        "available": True,
        "notice": "",
        "readAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "apiVersion": api_text(reader.get("server")),
        "upgradeSupported": 1 if supports_upgrade(reader.get("server")) else 0,
        "busy": 1 if busy else 0,
        "printing": 1 if state in ("printing", "paused") else 0,
        "klipperState": reader.get("klippy") or "",
        "idleNotice": idle_notice,
        "count": len(rows),
        "updates": sum(1 for row in rows if row["canUpdate"]),
        "components": rows,
        "mcu": boards,
        "mcuLabel": boards_label(boards) if boards else "",
        "firmwareWarning": firmware_warning(rows, boards),
        "backups": backups[:20],
        "backupCount": len(backups),
        "backupHint": BACKUPS_NOTICE,
    }
    if packages is not None:
        payload["systemPackageCount"] = int(packages)
        payload["systemHint"] = ("Operating system packages are not updated here: Bosun's own updates widget does that "
                                 "on the server.")
    return payload


# --- writes: the actions ---------------------------------------------------------------------------------------------

def write_call(opener, base, path, method, payload, deadline, timeout=SEND_WAIT):
    """One write of a fixed path below the configured address, sent once and never retried. An HTTP error carries
    Moonraker's own sentence (`SendError`), transport trouble is a `FetchError`."""
    left = deadline - time.monotonic()
    if left <= 0.05:
        raise FetchError("budget")
    data = None
    headers = {
        "Accept": "application/json",
        "User-Agent": "Bosun-Klipper-Widget/1.3",
        "Connection": "close",
    }
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(base + path, data=data, method=method, headers=headers)
    try:
        with opener.open(request, timeout=min(timeout, max(1.0, left))) as answer:
            raw = answer.read(MAX_ANSWER_BYTES + 1)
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
    if len(raw) > MAX_ANSWER_BYTES:
        raise FetchError("toobig")
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        raise FetchError("badjson")


def update_paths(name, server):
    """The endpoint that updates or rolls back one component, and its body. Never the whole-printer form: the name is
    always sent, because omitting it in API 1.5.0 upgrades everything."""
    if supports_upgrade(server):
        return UPGRADE_PATH, {"name": name}
    if name in DEPRECATED_PATHS:
        return DEPRECATED_PATHS[name], None
    if name in ("mainsail", "fluidd") or name.startswith("client"):
        return "/machine/update/client?name=" + urllib.parse.quote(name, safe=""), None
    return None, None


def wait_not_busy(opener, url, deadline, seconds):
    """Poll the update status until Moonraker is not busy. (status, True) when the wait ran out; an unreachable
    Moonraker is retried, because it restarts itself while it updates."""
    limit = time.monotonic() + seconds
    last = None
    while True:
        left = min(limit, deadline) - time.monotonic()
        if left <= 0:
            return last, True
        try:
            last = update_status(opener, url, deadline)
            if dict_of(last).get("busy") is not True:
                return last, False
        except FetchError:
            pass
        time.sleep(min(POLL_EVERY, max(0.1, min(limit, deadline) - time.monotonic())))


def wait_klipper_ready(opener, url, deadline, seconds, old_process=None):
    """Poll until Klipper is ready again: right after an update it can be `startup` for 10 to 20 s, or the connection
    can be missing while Moonraker restarts. A "ready" from the process that ran before the update (`old_process`) is
    only believed after a short while: the restart may not have happened yet. Returns the last look (may be None)."""
    limit = time.monotonic() + seconds
    settle = time.monotonic() + min(seconds, SETTLE_WAIT)
    last = None
    while True:
        reader, _why = glance(opener, url, deadline)
        if reader is not None:
            last = reader
            same = old_process is not None and reader["processId"] == old_process
            if reader["connected"] and reader["klippy"] == "ready" and (not same or time.monotonic() >= settle):
                return reader
            # A Klipper that stopped on its own error stays there: no point in waiting the full time for "ready".
            if reader["connected"] and reader["klippy"] in ("error", "shutdown") and time.monotonic() >= settle:
                return reader
        left = min(limit, deadline) - time.monotonic()
        if left <= 0:
            return last
        time.sleep(min(POLL_EVERY, max(0.1, left)))


def wait_moonraker_version(opener, url, deadline, seconds, version):
    """Poll until the running Moonraker is the installed one: it answers the update first and restarts itself after
    that. Returns the version that runs at the end, "" when it cannot be read."""
    limit = min(time.monotonic() + seconds, deadline)
    running = ""
    while True:
        try:
            server = result_of(get_json(opener, url, "/server/info", deadline))
            running = clean_text(dict_of(server).get("moonraker_version"), 80)
            if versions_match(version, running) is not False:
                return running
        except FetchError:
            pass
        if time.monotonic() >= limit:
            return running
        time.sleep(POLL_EVERY)


def looks_like_mcu_mismatch(text):
    low = (text or "").lower()
    return any(phrase in low for phrase in MCU_MISMATCH_PHRASES)


def klipper_outcome(old, new, before, after, boards, for_update=True):
    """(ok, sentence) for Klipper once the files are in place: the files, the process that runs them and its state.

    A version that did not change the running one is the half-done case: Moonraker may not restart services, so the
    files are new and the old process still runs. No process id or running version that cannot be read is ever read as
    a mismatch.
    """
    if after is None:
        return False, ("Bosun could not read Klipper after the update, so it cannot tell whether the new files run. "
                       "Nothing was sent twice.")
    running = after.get("runningVersion") or ""
    state = after.get("klippy") or ""
    message = one_line(after.get("message"), 160)
    if not new:
        return False, UPDATE_NOTICES["no_version"] % "Klipper"
    if old and new == old:
        return False, UPDATE_NOTICES["unchanged"] % ("Klipper", new)
    match = versions_match(new, running)
    if match is False:
        return False, HALF_DONE
    old_pid, new_pid = (before or {}).get("processId"), after.get("processId")
    if old_pid is not None and new_pid is not None and old_pid == new_pid:
        return False, HALF_DONE
    if state != "ready":
        text = "Klipper: %s is installed, but Klipper is %s, not ready." % (new, state or "in an unknown state")
        if message:
            text = "Klipper: %s is installed, but Klipper is %s, not ready. Klipper says: \"%s\"." % (
                new, state or "in an unknown state", message)
        boards = [board for board in boards if board["version"]]
        if looks_like_mcu_mismatch(message):
            text += " " + NOTICE_MCU_MISMATCH
            if boards:
                text += " The boards report " + boards_label(boards) + "."
        elif boards:
            text += " The boards report " + boards_label(boards) + "."
        if for_update:
            text += " A rollback is available on the Updates page; Bosun did not roll anything back."
        return False, text
    if match is None:
        return False, ("Klipper reports %s and its files are at %s, but Bosun could not read which version is running, "
                       "so it cannot confirm that Klipper was restarted." % (running or "no version", new))
    return True, "Klipper: %s -> %s. Klipper runs it (process %s)." % (
        old or "unknown", new, new_pid if new_pid is not None else "unknown")


def other_outcome(name, old, new):
    if not new:
        return False, UPDATE_NOTICES["no_version"] % name
    if new == old:
        return False, UPDATE_NOTICES["unchanged"] % (name, new)
    return True, "%s: %s -> %s." % (name, old or "unknown", new)


def backup_sentence(path):
    return "The config is backed up in %s on the printer." % path


def read_status_or_refuse(opener, url, deadline):
    """The update status, or (None, sentence) when the printer does not report updates at all."""
    try:
        return update_status(opener, url, deadline), ""
    except FetchError as err:
        if err.kind == "http":
            return None, UPDATE_NOTICES["no_update_manager"]
        return None, failure(err)["notice"]


def do_check(opener, url, params, deadline):
    """Refresh Moonraker's update status: for one named component, or for all of them. Never during a print."""
    wanted = (params.get("name") or "").strip()
    step("Reading the printer")
    reader, why = printer_now(opener, url, deadline)
    if reader is None:
        return finish(why, ok=False)
    if not reader["connected"]:
        return finish(UPDATE_NOTICES["disconnected"], ok=False)
    # A check costs the printer only its own CPU: a cold or hot printer is fine, a printing one is not.
    refusal = printing_refusal(reader, True)
    if refusal:
        return finish(refusal, ok=False)
    status, why = read_status_or_refuse(opener, url, deadline)
    if status is None:
        return finish(why, ok=False)
    if dict_of(status).get("busy") is True:
        return finish(UPDATE_NOTICES["busy"], ok=False)
    if wanted:
        if wanted == "system":
            return finish(UPDATE_NOTICES["system"], ok=False)
        if wanted not in version_info(status):
            return finish(UPDATE_NOTICES["unknown"] % wanted, ok=False)
    step("Asking Moonraker to look for updates")
    try:
        write_call(opener, url, REFRESH_PATH, "POST", {"name": wanted} if wanted else {}, deadline,
                   timeout=SEND_WAIT)
    except SendError as err:
        return finish(UPDATE_NOTICES["refresh_refused"] % ((": " + err.message) if err.message else ""), ok=False)
    except FetchError:
        # The connection closed while Moonraker looked: the refresh may still be running, and reading the status is how
        # this finds out. Nothing is sent twice.
        return finish(UPDATE_NOTICES["refresh_lost"], ok=False)
    step("Reading what Moonraker found")
    after, why = read_status_or_refuse(opener, url, deadline)
    if after is None:
        return finish(why, ok=False)
    if wanted and wanted not in version_info(after):
        return finish(UPDATE_NOTICES["unknown"] % wanted, ok=False)
    rows = [component_row(name, version_info(after)[name]) for name in component_names(after)]
    if wanted:
        rows = [row for row in rows if row["name"] == wanted]
    pending = [row["name"] for row in rows if row["canUpdate"]]
    total = len(rows)
    when = datetime.datetime.now(datetime.timezone.utc).strftime("%H:%M UTC")
    if not pending:
        return finish("Checked at %s: %d of %d components are up to date." % (when, total, total))
    listed = ", ".join(pending[:3]) + (" and %d more" % (len(pending) - 3) if len(pending) > 3 else "")
    text = "Checked at %s: %d of %d components can be updated (%s)." % (when, len(pending), total, listed)
    if any(row.get("firmwareRisk") for row in rows):
        text += " Klipper would cross a release: a board may need new firmware."
    return finish(text)



def inspect(opener, url, deadline, name, for_update):
    """The checks both actions make before anything is written: Moonraker's own status for this component, the printer
    and the free space. (component, server, reader, listing, sentence): a sentence means nothing was sent."""
    status, why = read_status_or_refuse(opener, url, deadline)
    if status is None:
        return None, {}, None, None, why
    info = version_info(status)
    if name == "system":
        return None, {}, None, None, UPDATE_NOTICES["system"]
    if name not in info:
        return None, {}, None, None, UPDATE_NOTICES["unknown"] % name
    if dict_of(status).get("busy") is True:
        return None, {}, None, None, UPDATE_NOTICES["busy"]
    component = info[name]
    # A rollback must stay possible when an update left the repo invalid: that is what it is for.
    problem = component_problem(component, for_update)
    if problem:
        return None, {}, None, None, UPDATE_NOTICES["cannot"] % (name, problem)
    if for_update:
        if not has_update(component):
            return None, {}, None, None, UPDATE_NOTICES["up_to_date"] % (
                name, version_of(component) or "its version")
    else:
        rollback = rollback_version_of(component)
        if not rollback or rollback == version_of(component):
            return None, {}, None, None, UPDATE_NOTICES["no_rollback"] % name
    step("Reading the printer")
    reader, why = printer_now(opener, url, deadline)
    if reader is None:
        return None, {}, None, None, why
    refusal = state_refusal(reader, not for_update)
    if refusal:
        return None, {}, None, None, refusal
    step("Checking the free space on the printer")
    listing, why = config_listing(opener, url, deadline)
    if listing is None:
        return None, {}, None, None, UPDATE_NOTICES["no_listing"] + " " + why
    free = free_space(listing)
    if free is None:
        return None, {}, None, None, UPDATE_NOTICES["disk_unknown"]
    if free < MIN_FREE_BYTES:
        return None, {}, None, None, UPDATE_NOTICES["disk"] % human_mb(free)
    return component, dict_of(reader.get("server")), reader, listing, ""


def do_update(opener, url, params, deadline):
    """Update one component: the checks, a config backup, one send, then what the printer reports."""
    name = (params.get("name") or "").strip()
    accepted = (params.get("accept_firmware_risk") or "").strip() == "true"
    step("Checking the widget's setting and the printer")
    if not COMPONENT_RE.match(name):
        return finish(UPDATE_NOTICES["no_component"], ok=False)
    component, server, before, listing, why = inspect(opener, url, deadline, name, True)
    if component is None:
        return finish(why, ok=False)
    old = version_of(component)
    remote = remote_version_of(component)
    boards, backup = (before.get("boards") or []) if before else [], ""
    if name == "klipper":
        jump = release_jump(old, remote)
        if jump is not False and not accepted:
            return finish(UPDATE_NOTICES["firmware_jump"] % (
                "Klipper", old or "an unknown version", remote or "an unknown version", boards_label(boards)),
                ok=False)
    stamp = utc_stamp()
    step("Backing up the config to %s/%s.zip" % (BACKUP_FOLDER, stamp))
    written, backup = make_backup(opener, url, stamp, listing, deadline)
    if not written:
        return finish(UPDATE_NOTICES["no_backup"] % backup, ok=False)
    ok, sentence = send_and_follow(opener, url, name, server, before, old, boards, deadline, True)
    return finish(sentence + " " + backup_sentence(backup), ok=ok)


def do_rollback(opener, url, params, deadline):
    """Roll one component back to the version Moonraker reports before it: the checks, a config backup, one send. It
    stays possible while Klipper is in error or shutdown, which is when it is needed."""
    name = (params.get("name") or "").strip()
    step("Checking the widget's setting and the printer")
    if not COMPONENT_RE.match(name):
        return finish(UPDATE_NOTICES["no_component"], ok=False)
    component, server, before, listing, why = inspect(opener, url, deadline, name, False)
    if component is None:
        return finish(why, ok=False)
    old = version_of(component)
    boards = (before.get("boards") or []) if name == "klipper" and before else []
    stamp = utc_stamp()
    step("Backing up the config to %s/%s.zip" % (BACKUP_FOLDER, stamp))
    written, backup = make_backup(opener, url, stamp, listing, deadline)
    if not written:
        return finish(UPDATE_NOTICES["no_backup"] % backup, ok=False)
    ok, sentence = send_and_follow(opener, url, name, server, before, old, boards, deadline, False)
    return finish(sentence + " " + backup_sentence(backup), ok=ok)


def send_and_follow(opener, url, name, server, before, old, boards, deadline, for_update):
    """Send one update or rollback once, follow it until Moonraker is not busy and Klipper is ready, and answer with
    what the printer reports. Never sends a second time, whatever the answer was."""
    step(("Updating %s" if for_update else "Rolling %s back") % name)
    # The state once more, right before the write: the backup takes a moment, and a print can start meanwhile.
    fresh, why = printer_now(opener, url, deadline)
    if fresh is None:
        return False, why
    refusal = state_refusal(fresh, not for_update)
    if refusal:
        return False, "Nothing was sent. " + refusal
    try:
        if dict_of(update_status(opener, url, deadline)).get("busy") is True:
            return False, "Nothing was sent. " + UPDATE_NOTICES["busy"]
    except FetchError:
        # The status was read a moment ago; a lost answer here does not make the printer busy.
        pass
    if for_update:
        path, payload = update_paths(name, server)
    else:
        path, payload = ROLLBACK_PATH, {"name": name}
    if path is None:
        return False, UPDATE_NOTICES["old_api"] % name
    lost = False
    failure_message = ""
    try:
        write_call(opener, url, path, "POST", payload, deadline, timeout=SEND_WAIT)
    except SendError as err:
        if err.code < 500:
            template = UPDATE_NOTICES["refused"] if for_update else UPDATE_NOTICES["refused_rollback"]
            return False, template % (name, (": " + err.message) if err.message else "")
        # A 500 can be the half-done case: the files are updated and the services were not restarted.
        lost = True
        failure_message = err.message
    except FetchError:
        # A closed connection or a timeout after sending is "unknown": the printer is asked, never sent something twice.
        lost = True
    step("Waiting for Moonraker to finish (at most 15 minutes)")
    status, too_long = wait_not_busy(opener, url, deadline, BUSY_WAIT)
    if status is None:
        return False, UPDATE_NOTICES["status_lost"]
    if too_long:
        return False, UPDATE_NOTICES["busy_timeout"] + (" The answer was lost." if lost else "")
    step("Waiting for Klipper to be ready (at most 2 minutes)")
    old_process = (before or {}).get("processId") if name == "klipper" else None
    after = wait_klipper_ready(opener, url, deadline, READY_WAIT, old_process)
    new = version_of(version_info(status).get(name))
    if failure_message and not (old and new and new != old):
        template = UPDATE_NOTICES["refused"] if for_update else UPDATE_NOTICES["refused_rollback"]
        return False, template % (name, ": " + failure_message)
    if name == "klipper":
        return klipper_outcome(old, new, before, after, boards, for_update)
    if name == "moonraker" and old and new and new != old:
        step("Waiting for Moonraker to restart")
        running = wait_moonraker_version(opener, url, deadline, MOONRAKER_WAIT, new)
        if versions_match(new, running) is False:
            return False, ("The new files are installed (%s), but the old Moonraker (%s) is still running: it is not "
                           "allowed to restart services. Restart the Moonraker service, or roll back." % (new, running))
    if failure_message:
        return False, "%s: %s -> %s is installed, but Moonraker reported an error: \"%s\". Check it before you print." % (
            name, old or "unknown", new, one_line(failure_message, 160))
    return other_outcome(name, old, new)


def run_action(mode, opener, url, params, deadline):
    if mode == "check_updates":
        return do_check(opener, url, params, deadline)
    if mode == "update_component":
        return do_update(opener, url, params, deadline)
    if mode == "rollback_component":
        return do_rollback(opener, url, params, deadline)
    return finish("This Klipper widget has no update action \"%s\"." % clean_text(mode, 40), ok=False)


def update_main(argv):
    mode = argv[1] if len(argv) > 1 else "updates"
    if mode == "updates":
        try:
            payload = updates_payload()
        except Exception:
            # Nothing of the failure text reaches the output: it can hold the address or an answer's content.
            import traceback
            traceback.print_exc()
            payload = {"available": False, "notice": NOTICE_FAILED}
        emit(payload)
        return 0
    # The action modes need scripts/lib/moonraker-control.sh: `gate()` is the server-side check of the widget's control
    # setting, and `SendError` / `printer_message` carry Moonraker's own sentence for a refused write.
    params, url, _control, refusal = gate()
    if refusal:
        return finish(refusal, ok=False)
    deadline = time.monotonic() + UPDATE_BUDGET
    opener = make_opener()
    try:
        return run_action(mode, opener, url, params, deadline)
    except Exception:
        import traceback
        traceback.print_exc()
        return finish(NOTICE_FAILED, ok=False)


if __name__ == "__main__":
    sys.exit(update_main(sys.argv))
BOSUN_MOONRAKER_UPDATE_PY
}

# The fragments this program is built from end with their own entry point, which would answer before this program's
# runs. Each is used for its definitions alone: everything after that entry point is unreachable when the fragment runs
# on its own, so dropping it keeps the reader, the gate and the send helpers exactly as they are.
moonraker_defs() {
  sed '/^if __name__ == "__main__":/,$d'
}

# The `updates` dataset: the printer's update status, read-only, from the widget's own settings.
moonraker_updates() {
  { moonraker_core_py; moonraker_read_py | moonraker_defs; moonraker_update_py; } | python3 - updates
}

# One update action: $1 is the mode ("check_updates", "update_component" or "rollback_component"). The address and the
# widget's control setting arrive in BOSUN_PARAM_*, filled by Bosun on the server.
moonraker_update_act() {
  { moonraker_core_py; moonraker_read_py | moonraker_defs; moonraker_control_py | moonraker_defs; moonraker_update_py; } \
    | python3 - "$1"
}
