import json

P = 'widgets/klipper/manifest.json'
m = json.loads(open(P).read())
spec = m['widgets'][0]['spec']
control = spec['screens']['control']
columns = [b for b in control['blocks'] if b['type'] == 'columns'][0]
right = columns['columns'][1]['blocks']

state_stat = {
    'type': 'stat',
    'items': [
        {'label': 'State', 'value': '{datasets.summary.stateLabel}', 'sub': 'Klipper {datasets.summary.klipperState}'},
        {'label': 'Progress', 'value': '{datasets.summary.progressPct}', 'unit': '%', 'decimals': 0,
         'bar': '{datasets.summary.progressPct}', 'when': {'field': 'datasets.summary.progressPct', 'exists': True}},
        {'label': 'Left', 'value': '{datasets.summary.remainingLabel}',
         'when': {'field': 'datasets.summary.remainingLabel', 'exists': True}},
        {'label': 'File', 'value': '{datasets.summary.filename}',
         'when': {'field': 'datasets.summary.filename', 'exists': True}},
        {'label': 'Layer', 'value': '{datasets.summary.layer} / {datasets.summary.layers}',
         'when': {'all': [{'field': 'datasets.summary.layer', 'exists': True},
                          {'field': 'datasets.summary.layers', 'exists': True}]}},
    ],
}
temps_stat = {
    'type': 'stat',
    'items': [
        {'label': '{datasets.summary.nozzle.label}', 'value': '{datasets.summary.nozzle.temp}', 'format': 'temp',
         'unit': '°C', 'decimals': 0, 'sub': 'target {datasets.summary.nozzle.targetLabel}',
         'when': {'field': 'datasets.summary.nozzle.temp', 'exists': True}},
        {'label': '{datasets.summary.bed.label}', 'value': '{datasets.summary.bed.temp}', 'format': 'temp',
         'unit': '°C', 'decimals': 0, 'sub': 'target {datasets.summary.bed.targetLabel}',
         'when': {'field': 'datasets.summary.bed.temp', 'exists': True}},
    ],
}
# Every heater beyond the nozzle and the bed (a chamber, a second extruder) is a row here, so nothing is shown twice.
heaters_table = {
    'type': 'view',
    'path': 'datasets.summary.heaters',
    'when': {'count': {'path': 'datasets.summary.heaters'}, 'gt': 2},
    'view': {
        'type': 'table',
        'empty': 'This printer reports no other heater.',
        'columns': [
            {'value': '{label}', 'format': 'text', 'title': 'Heater'},
            {'value': '{temp}', 'format': 'temp', 'title': 'Temp'},
            {'value': '{targetLabel}', 'format': 'text', 'title': 'Target'},
        ],
    },
}

new_right = []
for block in right:
    if block['type'] == 'stat' and block['items'][0]['label'] == 'State':
        new_right += [state_stat, temps_stat]
        continue
    if block['type'] == 'view' and block.get('path') == 'datasets.summary.heaters':
        new_right.append(heaters_table)
        continue
    new_right.append(block)
columns['columns'][1]['blocks'] = new_right

json.dump(m, open(P, 'w'), indent=2, ensure_ascii=False)
open(P, 'a').write('\n')
print('control page patched')
