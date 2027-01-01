import json
import copy

P = 'widgets/klipper/manifest.json'
m = json.loads(open(P).read())
w = m['widgets'][0]
spec = w['spec']

CONTROL_ON = {'field': 'config.control', 'equals': 'control'}
CAMERA_ON = {'field': 'config.camera', 'equals': True}


def notice(level, text, when=None, **extra):
    out = {'type': 'notice', 'level': level, 'text': text}
    if when:
        out['when'] = when
    out.update(extra)
    return out


def files_table(row_actions, bulk, when):
    """The Files table, exactly as the Files screen shows it: the same columns, the same sort, the same buttons."""
    return {
        'type': 'view',
        'path': 'datasets.files.files',
        'when': when,
        'view': {
            'type': 'table',
            'empty': 'This printer has no print file.',
            'filter': {'fields': ['path', 'slicer'], 'placeholder': 'Filter files'},
            'summary': [{'label': 'files'}],
            'columns': [
                {
                    'title': 'Name', 'value': '{path}', 'format': 'text', 'sort': 'path',
                    # The slicer's own picture, only for the files that have one: no request for the others.
                    'image': {'action': 'thumbnail', 'params': {'file': '{path}'},
                              'when': {'field': 'hasThumbnail', 'equals': True}},
                },
                {'title': 'Size', 'value': '{sizeBytes}', 'format': 'bytes', 'sort': 'sizeBytes'},
                {'title': 'Changed', 'value': '{modified}', 'format': 'ago', 'sort': 'modifiedMs', 'hideBelow': 'sm'},
                {'title': 'Print time', 'value': '{estimatedLabel}', 'format': 'text', 'sort': 'estimatedSec', 'hideBelow': 'md'},
                {'title': 'Filament', 'value': '{filamentLabel}', 'format': 'text', 'hideBelow': 'md'},
                {'title': 'Slicer', 'value': '{slicer}', 'format': 'text', 'hideBelow': 'lg'},
                {'title': 'Layer', 'value': '{layerLabel}', 'format': 'text', 'hideBelow': 'lg'},
                {'title': 'Last printed', 'value': '{lastPrinted}', 'format': 'ago', 'sort': 'lastPrintedMs', 'hideBelow': 'lg'},
            ],
            'defaultSort': {'column': 'Changed', 'dir': 'desc'},
            'rowActions': row_actions,
            **({'bulk': bulk} if bulk else {}),
        },
    }


upload_block = {
    'type': 'upload',
    'action': 'upload_file',
    'label': 'Upload a print file',
    'accept': '.gcode,.g,.gco',
    'overwrite': 'overwrite',
    'when': CONTROL_ON,
}

files_notices = [
    notice('error', '{datasets.files.notice}', {'field': 'datasets.files.available', 'equals': False}),
    notice('warning', '{datasets.files.notice}', {'field': 'datasets.files.notice', 'exists': True}),
]

# --- the Files screen: the upload block, then the table with print, download and delete -------------
files_screen = spec['screens']['files']
files_screen['blocks'] = files_notices + [
    {'type': 'info', 'items': [
        {'label': 'Files', 'value': '{datasets.files.count}'},
        {'label': 'Free on the G-code disk', 'value': '{datasets.files.diskFreeBytes}', 'format': 'bytes'},
        {'label': 'Disk used', 'value': '{datasets.files.diskUsedPct}', 'format': 'percent'},
    ]},
    upload_block,
    files_table(['start', 'download_file', 'delete_file'], ['delete_file'], CONTROL_ON),
    # Without control the page still lists the files, and a file can still be downloaded: that only reads.
    files_table(['download_file'], [], {'field': 'config.control', 'notEquals': 'control'}),
]

# --- the Control page: one place to watch and run the printer -------------------------------------
heaters_table = {
    'type': 'view',
    'path': 'datasets.summary.heaters',
    'when': {'count': {'path': 'datasets.summary.heaters'}, 'gt': 0},
    'view': {
        'type': 'table',
        'empty': 'This printer reports no heater.',
        'columns': [
            {'value': '{label}', 'format': 'text', 'title': 'Heater'},
            {'value': '{temp}', 'format': 'temp', 'title': 'Temp'},
            {'value': '{targetLabel}', 'format': 'text', 'title': 'Target'},
        ],
    },
}

state_stat = {
    'type': 'stat',
    'items': [
        {'label': 'State', 'value': '{datasets.summary.stateLabel}', 'sub': 'Klipper {datasets.summary.klipperState}'},
        {'label': 'Progress', 'value': '{datasets.summary.progressPct}', 'unit': '%', 'decimals': 0,
         'bar': '{datasets.summary.progressPct}', 'when': {'field': 'datasets.summary.progressPct', 'exists': True}},
        {'label': 'Left', 'value': '{datasets.summary.remainingLabel}', 'when': {'field': 'datasets.summary.remainingLabel', 'exists': True}},
        {'label': 'File', 'value': '{datasets.summary.filename}', 'when': {'field': 'datasets.summary.filename', 'exists': True}},
        {'label': 'Layer', 'value': '{datasets.summary.layer} / {datasets.summary.layers}',
         'when': {'all': [{'field': 'datasets.summary.layer', 'exists': True}, {'field': 'datasets.summary.layers', 'exists': True}]}},
    ],
}

preheat_editor = {
    'type': 'editor',
    'when': CONTROL_ON,
    'fields': [
        {'name': 'preset', 'label': 'Preheat', 'input': 'select', 'required': True,
         'options': [{'value': 'pla', 'label': 'PLA'}, {'value': 'petg', 'label': 'PETG'},
                     {'value': 'abs', 'label': 'ABS'}, {'value': 'tpu', 'label': 'TPU'}]},
    ],
    'submits': [
        {'action': 'preheat', 'label': 'Preheat', 'style': 'primary', 'params': {'preset': 'values.preset'}},
        {'action': 'heaters_off', 'label': 'Heaters off', 'params': {}},
    ],
}

set_temperature_editor = {
    'type': 'editor',
    'when': CONTROL_ON,
    'fields': [
        {'name': 'heater', 'label': 'Heater', 'input': 'select', 'required': True,
         # The printer's own heaters, from the summary Bosun already reads: never a list this package writes itself.
         'optionsFrom': {'path': 'datasets.summary.heaters', 'value': 'name', 'label': 'label'}},
        {'name': 'target', 'label': 'Target (°C)', 'input': 'number', 'required': True, 'placeholder': '200',
         'help': "0 turns it off. Above the heater's max_temp is refused."},
    ],
    'submits': [{'action': 'set_temperature', 'label': 'Set', 'style': 'primary',
                 'params': {'heater': 'values.heater', 'target': 'values.target'}}],
}

history_section = {
    'type': 'section',
    'title': 'Recent prints',
    'defaultOpen': False,
    'badges': [],
    'blocks': [
        notice('info', '{datasets.history.notice}', {'field': 'datasets.history.available', 'equals': False}),
        {
            'type': 'view',
            'path': 'datasets.history.jobs',
            'when': {'field': 'datasets.history.available', 'equals': True},
            'view': {
                'type': 'table',
                'empty': 'This printer has not printed anything yet.',
                'columns': [
                    {'title': 'File', 'value': '{file}', 'format': 'text', 'sort': 'file'},
                    {'title': 'Result', 'value': '{statusLabel}', 'format': 'badge', 'sort': 'status',
                     'tones': {'Completed': 'success', 'In progress': 'warning', 'Cancelled': 'warning',
                               'Interrupted': 'danger', 'Error': 'danger'}},
                    {'title': 'Duration', 'value': '{durationLabel}', 'format': 'text', 'sort': 'durationSec'},
                    {'title': 'Started', 'value': '{started}', 'format': 'ago', 'sort': 'startedMs', 'hideBelow': 'sm'},
                    {'title': 'Filament', 'value': '{filamentLabel}', 'format': 'text', 'hideBelow': 'md'},
                ],
                'defaultSort': {'column': 'Started', 'dir': 'desc'},
            },
        },
    ],
}

more_section = {
    'type': 'section',
    'title': 'More',
    'defaultOpen': False,
    'badges': [],
    'blocks': [
        set_temperature_editor,
        {'type': 'buttons', 'actions': ['firmware_restart'], 'when': CONTROL_ON},
    ],
}

spec['screens']['control'] = {
    'kind': 'page',
    'title': 'Control {config.title}',
    'description': ("The printer's camera, its state, its temperatures, pause and resume, cancel, the emergency stop, "
                    'its print files and its recent print history: one page to watch and run it.'),
    'size': 'lg',
    'load': {
        'summary': {'dataset': 'summary', 'args': {}},
        'history': {'dataset': 'history', 'args': {}},
        'files': {'dataset': 'files', 'args': {}},
    },
    'blocks': [
        notice('error', '{datasets.summary.notice} {datasets.summary.message}',
               {'field': 'datasets.summary.state', 'equals': 'error'}),
        notice('warning', '{datasets.summary.notice}', {'field': 'datasets.summary.available', 'equals': False}),
        notice('info', 'This widget is set to "Status only": it shows the printer and refuses every action. Someone '
                       'with the "Allow or forbid control of a printer" permission can allow control in the widget\'s '
                       'settings.', {'field': 'config.control', 'notEquals': 'control'}),
        {
            'type': 'columns',
            'columns': [
                {
                    'width': 2,
                    'blocks': [
                        {'type': 'camera', 'mode': 'live',
                         'rotate': '{datasets.summary.camera.rotation}',
                         'flipX': '{datasets.summary.camera.flipHorizontal}',
                         'flipY': '{datasets.summary.camera.flipVertical}',
                         'when': CAMERA_ON},
                        notice('info', 'The camera is off. An admin turns it on in this widget\'s settings, under '
                                       'Camera.', {'field': 'config.camera', 'notEquals': True}),
                        {'type': 'camera', 'mode': 'latest', 'history': True,
                         'rotate': '{datasets.summary.camera.rotation}',
                         'flipX': '{datasets.summary.camera.flipHorizontal}',
                         'flipY': '{datasets.summary.camera.flipVertical}',
                         'when': CAMERA_ON},
                    ],
                },
                {
                    'width': 1,
                    'blocks': [
                        state_stat,
                        {'type': 'buttons', 'actions': ['pause', 'resume', 'cancel'], 'when': CONTROL_ON},
                        heaters_table,
                        preheat_editor,
                        notice('error', 'Stops the printer at once: the print is lost and Klipper needs a firmware '
                                        'restart.', CONTROL_ON,
                               action='emergency_stop', actionLabel='Emergency stop'),
                    ],
                },
            ],
        },
        upload_block,
        notice('error', '{datasets.files.notice}', {'field': 'datasets.files.available', 'equals': False}),
        notice('warning', '{datasets.files.notice}', {'field': 'datasets.files.notice', 'exists': True}),
        files_table(['start', 'download_file', 'delete_file'], ['delete_file'], CONTROL_ON),
        files_table(['download_file'], [], {'field': 'config.control', 'notEquals': 'control'}),
        history_section,
        more_section,
    ],
}

# --- the Camera look of the dashboard widget ------------------------------------------------------
view = spec['view']
view['blocks'] += [
    # A dashboard is open all day, so the newest kept picture is shown, never a live stream.
    {'type': 'camera', 'mode': 'latest', 'history': False,
     'when': {'all': [{'field': 'config.look', 'equals': 'camera'}, CAMERA_ON]}},
    notice('info', 'The camera is off in this widget\'s settings.', {'all': [{'field': 'config.look', 'equals': 'camera'},
                                                                            {'field': 'config.camera', 'notEquals': True}]}),
    {
        'type': 'stat',
        'when': {'all': [{'field': 'config.look', 'equals': 'camera'}, CAMERA_ON]},
        'items': [{
            'label': '{data.stateLabel}', 'value': '{data.progressPct}', 'unit': '%', 'decimals': 0,
            'bar': '{data.progressPct}', 'sub': '{data.remainingLabel}',
            'tone': {'danger': {'field': 'data.state', 'equals': 'error'},
                     'warning': {'field': 'data.state', 'in': ['paused', 'unknown', 'disconnected', 'startup']},
                     'success': {'field': 'data.state', 'equals': 'printing'}},
            'when': {'all': [{'field': 'data.state', 'in': ['printing', 'paused']},
                             {'field': 'data.progressPct', 'exists': True}]},
            'alternatives': [{'label': '{data.stateLabel}', 'value': '{data.progressPct}', 'unit': '%', 'decimals': 0,
                              'sub': '{data.remainingLabel}',
                              'when': {'field': 'data.progressPct', 'exists': True}},
                             {'label': 'State', 'value': '{data.stateLabel}'}],
        }],
    },
]

spec['menu'] = [
    {'id': 'files', 'label': 'Print files', 'icon': 'list', 'screen': 'files', 'permission': 'klipper.view'},
    {'id': 'control', 'label': 'Control and history', 'icon': 'settings', 'screen': 'control',
     'permission': 'klipper.view'},
]

json.dump(m, open(P, 'w'), indent=2, ensure_ascii=False)
open(P, 'a').write('\n')
print('views patched')
