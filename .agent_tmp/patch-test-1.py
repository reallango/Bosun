import re

P = 'src/lib/widgets/klipper-package.test.ts'
s = open(P).read()


def sub(old, new, count=1):
    global s
    assert old in s, old[:120]
    s = s.replace(old, new, count)


# --- the level helper learns the level 36 keys ---------------------------------------------------
sub("""    case 'credentials': bump(12); break;""",
    """    // Level 36: the camera of the widget, the columns layout and the upload block.
    case 'camera': bump(36); break;
    case 'columns': {
      bump(36);
      if (Array.isArray(b.columns)) for (const col of b.columns) {
        if (isObj(col) && Array.isArray(col.blocks)) for (const inner of col.blocks) if (isObj(inner)) bump(blockLevel(inner, widgetDefault));
      }
      break;
    }
    case 'upload': bump(36); break;
    case 'credentials': bump(12); break;""")

sub("""    if (isObj(v.row)) {
      if (given(v.row, 'inline') || given(v.row, 'subtitleHideBelow')) bump(3);
      if (given(v.row, 'icon') || given(v.row, 'link')) bump(30);
    }
    if (Array.isArray(v.columns)) for (const c of v.columns) if (isObj(c)) { if (given(c, 'sort')) bump(4); if (given(c, 'tones')) bump(19); }""",
    """    if (isObj(v.row)) {
      if (given(v.row, 'inline') || given(v.row, 'subtitleHideBelow')) bump(3);
      if (given(v.row, 'icon') || given(v.row, 'link')) bump(30);
      // Level 36: a small picture in a row, taken from one of the package's own download actions.
      if (given(v.row, 'image')) bump(36);
    }
    if (Array.isArray(v.columns)) for (const c of v.columns) if (isObj(c)) {
      if (given(c, 'sort')) bump(4);
      if (given(c, 'tones')) bump(19);
      if (given(c, 'image')) bump(36);
    }""")

sub("""    // Level 29: a dataset fills a script parameter from the widget's stored settings.
    if (isObj(ds) && isObj(ds.args) && Object.keys(ds.args).length) bump(29);""",
    """    // Level 29: a dataset fills a script parameter from the widget's stored settings.
    if (isObj(ds) && isObj(ds.args) && Object.keys(ds.args).length) bump(29);
    // Level 36: a dataset argument the caller may no longer send.
    if (isObj(ds) && given(ds, 'lockedArgs')) bump(36);""")

sub("""    if (isObj(a.params)) for (const p of Object.values(a.params)) {
      if (isObj(p) && (p.type === 'text' || given(p, 'maxLines') || given(p, 'linePattern'))) bump(2);
      if (isObj(p) && p.format === 'rate') bump(10);
      if (isObj(p) && given(p, 'hash')) bump(23);
    }""",
    """    if (isObj(a.params)) for (const p of Object.values(a.params)) {
      if (isObj(p) && (p.type === 'text' || given(p, 'maxLines') || given(p, 'linePattern'))) bump(2);
      if (isObj(p) && p.format === 'rate') bump(10);
      if (isObj(p) && given(p, 'hash')) bump(23);
    }
    // Level 36: a stream action whose script parameters come from the widget's own settings.
    if (isObj(a.stream) && given(a.stream, 'args')) bump(36);""")

sub("""  // Level 35: the busy guard a disruptive action (or a restart) asks before it runs.
  if (isObj(spec.guard)) bump(35);""",
    """  // Level 35: the busy guard a disruptive action (or a restart) asks before it runs.
  if (isObj(spec.guard)) bump(35);
  // Level 36: the camera the widget offers.
  if (isObj(spec.camera)) bump(36);""")

# --- the package's own tests --------------------------------------------------------------------
sub("""  it('is a valid package at widget API level 35, the lowest level its keys need', () => {""",
    """  it('is a valid package at widget API level 36, the lowest level its keys need', () => {""")
sub("""    expect(manifest.value.version).toBe('1.2.0');
    expect(manifest.value.requires?.api).toBe(35);
    expect(manifest.value.requires?.api).toBeLessThanOrEqual(WIDGET_API_LEVEL);
    // 35 is the level of `spec.guard` (the busy check a restart asks); the rest of the spec (`datasets.<id>.args` at
    // 29, layout blocks, looks, an included fragment) stays below it.""",
    """    expect(manifest.value.version).toBe('1.4.0');
    expect(manifest.value.requires?.api).toBe(36);
    expect(manifest.value.requires?.api).toBeLessThanOrEqual(WIDGET_API_LEVEL);
    // 36 is the level of the camera (`spec.camera`, the `camera` block), of the `columns` and `upload` blocks and of
    // `lockedArgs`; the rest of the spec (`spec.guard` at 35, `datasets.<id>.args` at 29, layout blocks, looks, an
    // included fragment) stays below it.""")
sub("""  it('declares exactly the API level its keys need: 35, the level of `spec.guard`', () => {
    expect(manifestLevel(raw)).toBe(35);
    expect(raw.requires).toEqual({ api: 35 });
  });""",
    """  it('declares exactly the API level its keys need: 36, the level of its camera', () => {
    expect(manifestLevel(raw)).toBe(36);
    expect(raw.requires).toEqual({ api: 36 });
  });""")

sub("""    expect(Object.keys(files.value).sort()).toEqual([
      'README.md', 'scripts/command.sh', 'scripts/delete_file.sh', 'scripts/files.sh', 'scripts/guard.sh',
      'scripts/history.sh', 'scripts/lib/moonraker-control.sh', 'scripts/lib/moonraker.sh', 'scripts/preheat.sh',
      'scripts/start.sh', 'scripts/status.sh', 'scripts/summary.sh', 'scripts/temperature.sh',
    ]);""",
    """    expect(Object.keys(files.value).sort()).toEqual([
      'README.md', 'scripts/camera_frames.sh', 'scripts/command.sh', 'scripts/delete_file.sh',
      'scripts/download_file.sh', 'scripts/files.sh', 'scripts/guard.sh', 'scripts/history.sh',
      'scripts/lib/moonraker-camera.sh', 'scripts/lib/moonraker-control.sh', 'scripts/lib/moonraker-files.sh',
      'scripts/lib/moonraker.sh', 'scripts/preheat.sh', 'scripts/start.sh', 'scripts/status.sh', 'scripts/summary.sh',
      'scripts/temperature.sh', 'scripts/thumbnail.sh', 'scripts/upload_file.sh',
    ]);""")

sub("""    expect(manifest.value.permissions.map(p => p.id)).toEqual([
      'klipper.view', 'klipper.start', 'klipper.pause', 'klipper.cancel', 'klipper.temperature', 'klipper.files',
      'klipper.update', 'klipper.estop', 'klipper.admin',
    ]);
    const [view, ...rest] = manifest.value.permissions;
    expect(view.defaultLevel).toBe('viewer');
    expect(view.risk).toBe('low');
    expect(view.scope).toBe('server');""",
    """    expect(manifest.value.permissions.map(p => p.id)).toEqual([
      'klipper.view', 'klipper.start', 'klipper.pause', 'klipper.cancel', 'klipper.temperature', 'klipper.files',
      'klipper.update', 'klipper.estop', 'klipper.admin', 'klipper.camera',
    ]);
    const reads = manifest.value.permissions.filter(p => p.id === 'klipper.view' || p.id === 'klipper.camera');
    expect(reads.map(p => p.id)).toEqual(['klipper.view', 'klipper.camera']);
    const rest = manifest.value.permissions.filter(p => !reads.includes(p));
    for (const read of reads) {
      expect(read.defaultLevel, read.id).toBe('viewer');
      expect(read.risk, read.id).toBe('low');
      expect(read.scope, read.id).toBe('server');
    }""")

sub("""      heaters_off: 'klipper.temperature', delete_file: 'klipper.files',
    };""",
    """      heaters_off: 'klipper.temperature', delete_file: 'klipper.files', upload_file: 'klipper.files',
      download_file: 'klipper.view', thumbnail: 'klipper.view',
    };""")

sub("""    expect(Object.keys(scripts).sort()).toEqual([
      'command', 'delete_file', 'files', 'guard', 'history', 'preheat', 'start', 'status', 'summary', 'temperature',
    ]);""",
    """    expect(Object.keys(scripts).sort()).toEqual([
      'camera_frames', 'command', 'delete_file', 'download_file', 'files', 'guard', 'history', 'preheat', 'start',
      'status', 'summary', 'temperature', 'thumbnail', 'upload_file',
    ]);""")

sub("""    // Every script that can change the printer includes the control program after the shared core, and the read-only
    // ones include the core alone.
    const writes = ['command', 'delete_file', 'preheat', 'start', 'temperature'];
    for (const [id, script] of Object.entries(scripts)) {
      const include = ((script as unknown as { include: Record<string, string[]> }).include).linux;
      expect(include[0], id).toBe('scripts/lib/moonraker.sh');
      if (writes.includes(id)) expect(include, id).toEqual(['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-control.sh']);
      else expect(include, id).toEqual(['scripts/lib/moonraker.sh']);
    }""",
    """    // Every script that can change the printer includes the control program after the shared core, and the read-only
    // ones include the core alone or the fragment of what they read (the camera, the files).
    const writes = ['command', 'delete_file', 'preheat', 'start', 'temperature'];
    const camera = ['camera_frames', 'summary'];
    const files = ['download_file', 'thumbnail', 'upload_file'];
    for (const [id, script] of Object.entries(scripts)) {
      const include = ((script as unknown as { include: Record<string, string[]> }).include).linux;
      expect(include[0], id).toBe('scripts/lib/moonraker.sh');
      if (writes.includes(id)) expect(include, id).toEqual(['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-control.sh']);
      else if (camera.includes(id)) expect(include, id).toEqual(['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-camera.sh']);
      else if (files.includes(id)) expect(include, id).toEqual(['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-files.sh']);
      else expect(include, id).toEqual(['scripts/lib/moonraker.sh']);
    }""")

sub("""    expect(settings.map(s => s.key)).toEqual([
      'moonraker_url', 'title', 'control', 'pla_nozzle', 'petg_nozzle', 'abs_nozzle', 'tpu_nozzle', 'pla_bed',
      'petg_bed', 'abs_bed', 'tpu_bed',
    ]);""",
    """    expect(settings.map(s => s.key)).toEqual([
      'moonraker_url', 'title', 'control', 'pla_nozzle', 'petg_nozzle', 'abs_nozzle', 'tpu_nozzle', 'pla_bed',
      'petg_bed', 'abs_bed', 'tpu_bed', 'camera', 'camera_name', 'camera_url', 'camera_every_sec',
      'camera_keep_every_sec', 'camera_keep_days', 'camera_max_mb',
    ]);""")

sub("""    expect(settings.filter(s => s.requires_permission).map(s => s.key)).toEqual([
      'moonraker_url', 'control', 'pla_nozzle', 'petg_nozzle', 'abs_nozzle', 'tpu_nozzle', 'pla_bed', 'petg_bed',
      'abs_bed', 'tpu_bed',
    ]);""",
    """    expect(settings.filter(s => s.requires_permission).map(s => s.key)).toEqual([
      'moonraker_url', 'control', 'pla_nozzle', 'petg_nozzle', 'abs_nozzle', 'tpu_nozzle', 'pla_bed', 'petg_bed',
      'abs_bed', 'tpu_bed', 'camera_url',
    ]);""")

open(P, 'w').write(s)
print('test file patched')
