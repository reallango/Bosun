import json
import copy

P = 'widgets/klipper/manifest.json'
m = json.loads(open(P).read())
w = m['widgets'][0]
spec = w['spec']

# --- 1. version, level, description -------------------------------------------------------------
m['version'] = '1.4.0'
m['requires']['api'] = 36
m['description'] = (
    "A Klipper 3D printer through Moonraker: print state, progress, time left, layers, temperatures, filament sensors, "
    "disk space and the camera of the printer, plus control of it when the widget's own settings allow it: start, "
    "pause, resume, cancel, emergency stop, firmware restart, temperatures, and print files that can be uploaded, "
    "downloaded and deleted. No G-code is ever taken from a caller and no file byte is proxied through Bosun.")
w['description'] = ('Print state, progress, time left, layers and temperatures of a Klipper printer, read through '
                    'Moonraker, with its camera and its print files')

# --- 2. permissions -----------------------------------------------------------------------------
for perm in m['permissions']:
    if perm['id'] == 'klipper.files':
        perm['description'] = (
            "Upload a G-code file to the printer's gcodes folder, download one the printer lists, and delete one. An "
            "upload is streamed straight to Moonraker, is refused when it would replace the file that is printing, and "
            "is checked against the printer's free disk space; the file that is printing or paused is never deleted.")
m['permissions'].append({
    'id': 'klipper.camera',
    'label': 'See the camera of a Klipper printer',
    'description': ("See the live picture of the printer's webcam, the pictures Bosun kept of it and the newest one an "
                    "agent asks for. Read-only: nothing on the printer changes, and the picture comes from the "
                    "printer's own web server."),
    'group': 'Klipper',
    'defaultLevel': 'viewer',
    'risk': 'low',
    'scope': 'server',
})

# --- 3. settings, in their own "Camera" group ---------------------------------------------------
CAMERA_GROUP = 'Camera'
w['config_schema'] += [
    {
        'key': 'camera', 'label': 'Show the camera', 'type': 'boolean', 'default': False, 'group': CAMERA_GROUP,
        'description': ("Off by default: a camera in a home is a choice. When on, Bosun shows the printer's webcam "
                        "live on the Control page, keeps a picture every so often while the printer prints, and lets "
                        "an agent fetch the newest one."),
    },
    {
        'key': 'camera_name', 'label': 'Camera name (optional)', 'type': 'string', 'default': '', 'group': CAMERA_GROUP,
        'placeholder': 'webcam',
        'description': ('Which webcam of the printer to watch, by the name Moonraker gives it. Empty takes the first '
                        'webcam that is enabled.'),
    },
    {
        'key': 'camera_url', 'label': 'Camera address (optional)', 'type': 'string', 'default': '',
        'group': CAMERA_GROUP, 'placeholder': 'http://192.168.1.60/webcam/?action=snapshot',
        'requires_permission': 'klipper.admin',
        'description': ('The address of the picture, when it is not the one Moonraker reports: http or https only. '
                        'Empty uses what Moonraker says. Changing it needs the permission that changes the Moonraker '
                        'address, because it points Bosun at another machine.'),
    },
    {
        'key': 'camera_every_sec', 'label': 'Take a picture every (s)', 'type': 'number', 'default': 5,
        'group': CAMERA_GROUP,
        'description': 'How often Bosun takes a picture while the printer prints (2 to 300 seconds).',
    },
    {
        'key': 'camera_keep_every_sec', 'label': 'Keep one picture every (s)', 'type': 'number', 'default': 60,
        'group': CAMERA_GROUP,
        'description': 'How often one of those pictures is kept for the history (10 to 3600 seconds).',
    },
    {
        'key': 'camera_keep_days', 'label': 'Keep pictures for (days)', 'type': 'number', 'default': 7,
        'group': CAMERA_GROUP,
        'description': 'Kept pictures older than this are deleted (1 to 90 days).',
    },
    {
        'key': 'camera_max_mb', 'label': 'At most (MB of pictures)', 'type': 'number', 'default': 500,
        'group': CAMERA_GROUP,
        'description': 'Above this, the oldest kept pictures are deleted first (10 to 5000 MB).',
    },
]

# --- 4. scripts ---------------------------------------------------------------------------------
url_param = copy.deepcopy(spec['scripts']['status']['params']['moonraker_url'])
control_param = copy.deepcopy(spec['scripts']['start']['params']['control'])
name_param = {
    'type': 'string', 'maxLength': 200,
    'pattern': '^[^\\u0000-\\u001f\\u007f/\\\\]{1,200}$',
    'description': ("The file's name on the printer, for example benchy.gcode. A name with a folder in it, a control "
                    'character or a leading dot is refused, and so is anything but .gcode, .g or .gco.'),
}
folder_param = {
    'type': 'string', 'maxLength': 200, 'default': '',
    'pattern': '^(?:[^\\u0000-\\u001f\\u007f/\\\\.][^\\u0000-\\u001f\\u007f/\\\\]{0,99}(?:/[^\\u0000-\\u001f\\u007f/\\\\.][^\\u0000-\\u001f\\u007f/\\\\]{0,99}){0,4})?$',
    'description': ('The folder under gcodes to put the file in, for example parts. Empty means the gcodes folder '
                    'itself. It must be a folder the printer already has.'),
}
file_param = {
    'type': 'string', 'maxLength': 300,
    'pattern': '^(?:[^\\u0000-\\u001f\\u007f/\\\\.][^\\u0000-\\u001f\\u007f/\\\\]{0,199})(?:/[^\\u0000-\\u001f\\u007f/\\\\.][^\\u0000-\\u001f\\u007f/\\\\]{0,199}){0,4}$',
    'description': ("The print file's path exactly as Moonraker lists it under gcodes, its folder included, for "
                    'example benchy.gcode or parts/bracket.gcode. Anything the printer does not list is refused.'),
}
spec['scripts']['camera_frames'] = {
    'as': 'shell',
    'timeoutSec': 60,
    'files': {'linux': 'scripts/camera_frames.sh'},
    'include': {'linux': ['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-camera.sh']},
    'params': {
        'moonraker_url': url_param,
        'camera_name': {
            'type': 'string', 'maxLength': 80, 'default': '',
            'pattern': '^[^\\u0000-\\u001f\\u007f]{0,80}$',
            'description': ("The name of the webcam to watch, from this widget's settings. Empty takes the first "
                            'webcam Moonraker has that is enabled.'),
        },
        'camera_url': {
            'type': 'string', 'maxLength': 280, 'default': '',
            'pattern': '^(?:https?://[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::[0-9]{1,5})?(?:/[^\\u0000-\\u001f\\u007f]{0,200})?)?$',
            'description': ("A picture address from this widget's settings, when it is not the one Moonraker reports. "
                            'Empty uses what Moonraker says.'),
        },
        'interval_ms': {
            'type': 'number', 'min': 0, 'max': 600000, 'integer': True, 'default': 5000,
            'description': 'How long to wait between pictures. Bosun supplies it (500 for the live view).',
        },
        'count': {
            'type': 'number', 'min': 0, 'max': 1000000, 'integer': True, 'default': 0,
            'description': 'How many pictures to write. 0 means until Bosun stops the process.',
        },
    },
}
spec['scripts']['upload_file'] = {
    'as': 'shell',
    'timeoutSec': 3600,
    'files': {'linux': 'scripts/upload_file.sh'},
    'include': {'linux': ['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-files.sh']},
    'params': {
        'moonraker_url': copy.deepcopy(spec['scripts']['start']['params']['moonraker_url']),
        'control': control_param,
        'name': name_param,
        'folder': folder_param,
        'overwrite': {
            'type': 'boolean', 'default': False,
            'description': 'Replace a file that is already there with the same name. Without it an existing name is '
                           'refused with a conflict, so nothing is replaced by accident.',
        },
        'expected_bytes': {
            'type': 'string', 'maxLength': 20, 'pattern': '^[0-9]*$', 'default': '',
            'description': ('The exact number of bytes the upload carries. Bosun fills it from the request, and a body '
                            'that is shorter or longer than it is aborted so the printer keeps no partial file.'),
        },
    },
}
spec['scripts']['download_file'] = {
    'as': 'shell',
    'timeoutSec': 600,
    'files': {'linux': 'scripts/download_file.sh'},
    'include': {'linux': ['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-files.sh']},
    'params': {'moonraker_url': copy.deepcopy(spec['scripts']['files']['params']['moonraker_url']), 'file': file_param},
}
spec['scripts']['thumbnail'] = {
    'as': 'shell',
    'timeoutSec': 60,
    'files': {'linux': 'scripts/thumbnail.sh'},
    'include': {'linux': ['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-files.sh']},
    'params': {'moonraker_url': copy.deepcopy(spec['scripts']['files']['params']['moonraker_url']), 'file': file_param},
}

# --- 5. the camera the widget offers ------------------------------------------------------------
spec['camera'] = {
    'script': 'camera_frames',
    'args': {
        'moonraker_url': 'config.moonraker_url',
        'camera_name': 'config.camera_name',
        'camera_url': 'config.camera_url',
    },
    'permission': 'klipper.camera',
    'when': {'field': 'config.camera', 'equals': True},
    'record': {
        'when': {'field': 'data.state', 'in': ['printing', 'paused']},
        'everySec': 'config.camera_every_sec',
        'keepEverySec': 'config.camera_keep_every_sec',
        'keepDays': 'config.camera_keep_days',
        'maxMb': 'config.camera_max_mb',
    },
    'status': 'summary',
}

# --- 6. datasets: the printer's address is locked, and the summary reads the camera's own settings ---
for ds in spec['datasets'].values():
    ds['lockedArgs'] = ['moonraker_url']
spec['scripts']['summary']['include']['linux'].append('scripts/lib/moonraker-camera.sh')

# --- 7. actions ---------------------------------------------------------------------------------
spec['actions'].append({
    'id': 'upload_file',
    'label': 'Upload a print file',
    'description': ('Put one G-code file on the printer. It is streamed straight to Moonraker, never kept by Bosun, '
                    'and refused when the widget is set to status only, when it would replace the file that is '
                    'printing, when the printer has less than the file plus 500 MB free, or when the file is not '
                    'G-code.'),
    'icon': 'upload',
    'permission': 'klipper.files',
    'kind': 'upload',
    'stream': {
        'script': 'upload_file',
        'args': {'moonraker_url': 'config.moonraker_url', 'control': 'config.control'},
        'maxBytes': 2147483648,
        'timeoutSec': 3600,
        'conflictExitCode': 17,
        'type': 'application/octet-stream',
    },
    'params': {
        'name': {
            'type': 'string', 'maxLength': 200, 'pattern': '^[^\\u0000-\\u001f\\u007f/\\\\]{1,200}$',
            'description': "The file's name on the printer. A name with a folder, a control character or a leading dot is refused, and so is anything but .gcode, .g or .gco.",
        },
        'folder': folder_param,
        'overwrite': {
            'type': 'boolean', 'default': False,
            'description': 'Replace a file with the same name instead of refusing it with a conflict.',
        },
        'expected_bytes': {
            'type': 'string', 'maxLength': 20, 'pattern': '^[0-9]*$', 'default': '',
            'description': 'Filled by Bosun from the request: the exact size of the body.',
        },
    },
    'result': 'toast',
    'after': 'refresh',
    'when': {'field': 'config.control', 'equals': 'control'},
})
spec['actions'].append({
    'id': 'download_file',
    'label': 'Download',
    'description': ('Save one print file the printer lists to this computer. Only a file Moonraker itself lists is '
                    'read, and the file that is printing can be downloaded too.'),
    'icon': 'download',
    'permission': 'klipper.view',
    'kind': 'download',
    'stream': {
        'script': 'download_file',
        'args': {'moonraker_url': 'config.moonraker_url'},
        'maxBytes': 2147483648,
        'timeoutSec': 3600,
        'type': 'application/octet-stream',
    },
    'params': {'file': file_param},
    'result': 'none',
    'after': 'none',
})
spec['actions'].append({
    'id': 'thumbnail',
    'label': 'Thumbnail',
    'description': "The slicer's own picture of one print file, as the small picture beside its name.",
    'icon': 'image',
    'permission': 'klipper.view',
    'kind': 'download',
    'stream': {
        'script': 'thumbnail',
        'args': {'moonraker_url': 'config.moonraker_url'},
        'maxBytes': 2097152,
        'timeoutSec': 60,
        'type': 'image/png',
        'disposition': 'inline',
        'csp': "default-src 'none'; sandbox",
    },
    'params': {'file': file_param},
    'result': 'none',
    'after': 'none',
})

# --- 8. the looks -------------------------------------------------------------------------------
spec['looks']['options'].append({'id': 'camera', 'label': 'Camera', 'min_size': {'w': 4, 'h': 3}})

json.dump(m, open(P, 'w'), indent=2, ensure_ascii=False)
open(P, 'a').write('\n')
print('manifest patched')
