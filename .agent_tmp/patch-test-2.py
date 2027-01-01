P = 'src/lib/widgets/klipper-package.test.ts'
s = open(P).read()


def sub(old, new, count=1):
    global s
    assert old in s, old[:200]
    s = s.replace(old, new, count)


# --- a helper that walks every block, columns and sections included ------------------------------
sub("""describe('the Klipper controls on the screens', () => {""",
    """/** Every block of a screen, the ones inside `columns`, `section` and `tabs` included, in the order a page draws them. */
function walkBlocks(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const block of blocks) {
    out.push(block);
    const nested = block as { blocks?: Block[]; tabs?: { blocks: Block[] }[]; columns?: { blocks: Block[] }[] };
    if (Array.isArray(nested.blocks)) out.push(...walkBlocks(nested.blocks));
    if (Array.isArray(nested.tabs)) for (const tab of nested.tabs) out.push(...walkBlocks(tab.blocks));
    if (Array.isArray(nested.columns)) for (const column of nested.columns) out.push(...walkBlocks(column.blocks));
  }
  return out;
}

describe('the Klipper controls on the screens', () => {""")

# --- the emergency stop is in the right column of the page ---------------------------------------
sub("""    // On the Control page it is a red notice of its own, not a section somebody has to open first: the warning and the
    // button are the same line, right under the print buttons and above everything that changes a temperature.
    const control = spec.screens.control;
    const index = control.blocks.findIndex(block => block.type === 'notice'
      && (block as { action?: string }).action === 'emergency_stop');
    expect(index).toBeGreaterThan(0);
    const notice = control.blocks[index] as Extract<Block, { type: 'notice' }>;""",
    """    // On the Control page it is a red notice of its own, not a section somebody has to open first: the warning and the
    // button are the same line, right under the print buttons and above everything that changes a temperature.
    const control = spec.screens.control;
    const blocks = walkBlocks(control.blocks);
    const index = blocks.findIndex(block => block.type === 'notice'
      && (block as { action?: string }).action === 'emergency_stop');
    expect(index).toBeGreaterThan(0);
    const notice = blocks[index] as Extract<Block, { type: 'notice' }>;""")

sub("""    // Nothing on the page hides it behind a state, a look or a tab.
    expect(control.blocks.filter(block => block.type === 'section')).toHaveLength(0);
    const buttonsAt = control.blocks.findIndex(block => block.type === 'buttons');
    expect(index).toBeGreaterThan(buttonsAt);
    expect(control.blocks.findIndex(block => block.type === 'editor')).toBeGreaterThan(index);
    expect(control.blocks.findIndex(block => block.type === 'view'
      && String((block as { path?: string }).path).includes('history'))).toBeGreaterThan(index);""",
    """    // Nothing on the page hides it behind a state, a look or a tab: it is not inside a closed section.
    const inSection = control.blocks.some(block => block.type === 'section'
      && walkBlocks((block as Extract<Block, { type: 'section' }>).blocks).includes(notice));
    expect(inSection).toBe(false);
    const buttonsAt = blocks.findIndex(block => block.type === 'buttons');
    expect(index).toBeGreaterThan(buttonsAt);
    expect(blocks.findIndex(block => block.type === 'editor'
      && (block as Extract<Block, { type: 'editor' }>).submits.some(submit => submit.action === 'set_temperature')))
      .toBeGreaterThan(index);
    expect(blocks.findIndex(block => block.type === 'view'
      && String((block as { path?: string }).path).includes('history'))).toBeGreaterThan(index);""")

# --- the Files page now has the upload block and a download button --------------------------------
sub("""    const views = files.blocks.filter(block => block.type === 'view') as Extract<Block, { type: 'view' }>[];
    // Two tables, one with the row buttons and one without: a row action is tested against its row alone, so a setting
    // cannot take a single button away (see the test below). Everything else about them is the same.
    expect(views).toHaveLength(2);
    expect(views[0].when).toEqual({ field: 'config.control', equals: 'control' });
    expect(views[1].when).toEqual({ field: 'config.control', notEquals: 'control' });
    const [table, readOnly] = views.map(view => view.view as { type: string; columns: unknown[]; rowActions?: string[];
      bulk?: string[]; filter?: unknown; defaultSort?: unknown });
    expect(readOnly.columns).toEqual(table.columns);
    expect(readOnly.filter).toEqual(table.filter);
    expect(table.type).toBe('table');
    expect(table.rowActions).toEqual(['start', 'delete_file']);
    expect(table.bulk).toEqual(['delete_file']);
    expect(readOnly.rowActions).toBeUndefined();
    expect(readOnly.bulk).toBeUndefined();""",
    """    const views = files.blocks.filter(block => block.type === 'view') as Extract<Block, { type: 'view' }>[];
    // Two tables, one with the row buttons and one without: a row action is tested against its row alone, so a setting
    // cannot take a single button away (see the test below). Everything else about them is the same.
    expect(views).toHaveLength(2);
    expect(views[0].when).toEqual({ field: 'config.control', equals: 'control' });
    expect(views[1].when).toEqual({ field: 'config.control', notEquals: 'control' });
    const [table, readOnly] = views.map(view => view.view as { type: string; columns: unknown[]; rowActions?: string[];
      bulk?: string[]; filter?: unknown; defaultSort?: unknown });
    expect(readOnly.columns).toEqual(table.columns);
    expect(readOnly.filter).toEqual(table.filter);
    expect(table.type).toBe('table');
    expect(table.rowActions).toEqual(['start', 'download_file', 'delete_file']);
    expect(table.bulk).toEqual(['delete_file']);
    // Downloading only reads, so it stays when control is off.
    expect(readOnly.rowActions).toEqual(['download_file']);
    expect(readOnly.bulk).toBeUndefined();""")

sub("""    // No upload and no download action: the package cannot reach the printer during a file transfer (see the README).
    expect(spec.actions.some(action => (action as { kind?: string }).kind === 'upload'
      || (action as { kind?: string }).kind === 'download')).toBe(false);
    expect(table.rowActions).not.toContain('download_file');""",
    """    // The upload block sits above the table, and it only appears while control is allowed.
    const upload = files.blocks.find(block => block.type === 'upload') as Extract<Block, { type: 'upload' }>;
    expect(upload).toMatchObject({ action: 'upload_file', accept: '.gcode,.g,.gco', overwrite: 'overwrite' });
    expect(upload.when).toEqual({ field: 'config.control', equals: 'control' });
    // The file transfer itself is a stream action of its own kind (see the upload tests).
    expect(spec.actions.filter(action => (action as { kind?: string }).kind === 'upload').map(a => a.id))
      .toEqual(['upload_file']);
    expect(spec.actions.filter(action => (action as { kind?: string }).kind === 'download').map(a => a.id))
      .toEqual(['download_file', 'thumbnail']);""")

# --- the history table now lives in a closed section ---------------------------------------------
sub("""    const history = (spec.screens.control.blocks.find(block => block.type === 'view'
      && String((block as { path?: string }).path) === 'datasets.history.jobs') as Extract<Block, { type: 'view' }>).view as""",
    """    const history = (walkBlocks(spec.screens.control.blocks).find(block => block.type === 'view'
      && String((block as { path?: string }).path) === 'datasets.history.jobs') as Extract<Block, { type: 'view' }>).view as""")

# --- the row buttons of the Files table ----------------------------------------------------------
sub("""    expect(drawn(withButtons, 'control')).toEqual(['start', 'delete_file']);
    expect(drawn(withButtons, 'status')).toEqual([]);
    expect(drawn(withoutButtons, 'control')).toEqual([]);
    expect(drawn(withoutButtons, 'status')).toEqual([]);""",
    """    expect(drawn(withButtons, 'control')).toEqual(['start', 'download_file', 'delete_file']);
    expect(drawn(withButtons, 'status')).toEqual([]);
    // Downloading only reads: it is on the read-only table too, and it never carries a setting of its own.
    expect(drawn(withoutButtons, 'control')).toEqual(['download_file']);
    expect(drawn(withoutButtons, 'status')).toEqual(['download_file']);""")

sub("""    expect(publicAction('start').when).toBeUndefined();
    expect(publicAction('delete_file').when).toBeUndefined();""",
    """    expect(publicAction('start').when).toBeUndefined();
    expect(publicAction('delete_file').when).toBeUndefined();
    expect(publicAction('download_file').when).toBeUndefined();""")

# --- the Control page ----------------------------------------------------------------------------
sub("""    const control = spec.screens.control;
    expect(control.kind).toBe('page');
    expect(Object.keys(control.load).sort()).toEqual(['history', 'summary']);
    // The tiles: the state, the progress with its bar, what is left, the layer, and both temperatures with their target.
    const tiles = (control.blocks.find(block => block.type === 'stat') as Extract<Block, { type: 'stat' }>).items;
    expect(tiles.map(tile => tile.label)).toEqual(['State', 'Progress', 'Left', 'Layer', 'Nozzle', 'Bed']);
    expect(tiles[1]).toMatchObject({ value: '{datasets.summary.progressPct}', unit: '%', bar: '{datasets.summary.progressPct}' });
    expect(tiles[4]).toMatchObject({ value: '{datasets.summary.nozzle.temp}', format: 'temp' });
    expect(tiles[5]).toMatchObject({ value: '{datasets.summary.bed.temp}', format: 'temp' });
    // The buttons of the page are the print controls, and the page only offers them while control is allowed.
    const buttons = control.blocks.filter(block => block.type === 'buttons') as Extract<Block, { type: 'buttons' }>[];
    expect(buttons[0].actions).toEqual(['pause', 'resume', 'cancel', 'files_open']);
    expect(buttons[0].when).toEqual({ field: 'config.control', equals: 'control' });
    expect(buttons.map(block => block.actions).flat()).toContain('firmware_restart');
    // The temperature controls are editors that submit the temperature action with the heater they hold.
    const editors = control.blocks.filter(block => block.type === 'editor') as Extract<Block, { type: 'editor' }>[];
    expect(editors.length).toBe(2);
    expect(editors[0].submits.map(submit => submit.action)).toEqual(['set_temperature']);
    expect(editors[1].submits.map(submit => submit.action)).toEqual(['preheat', 'heaters_off']);
    for (const editor of editors) expect(editor.when).toEqual({ field: 'config.control', equals: 'control' });
    const heaters = control.blocks.filter(block => block.type === 'view')
      .map(block => (block as { path?: string }).path).filter(p => p === 'datasets.summary.heaters');
    expect(heaters).toHaveLength(1);
    const jobs = control.blocks.filter(block => block.type === 'view')
      .map(block => (block as { path?: string }).path).filter(p => p === 'datasets.history.jobs');
    expect(jobs).toHaveLength(1);
    // The "Status only" notice is on the page, so nobody wonders why nothing can be pressed.
    const notices = control.blocks.filter(block => block.type === 'notice') as Extract<Block, { type: 'notice' }[];""",
    """    const control = spec.screens.control;
    expect(control.kind).toBe('page');
    expect(Object.keys(control.load).sort()).toEqual(['files', 'history', 'summary']);
    const blocks = walkBlocks(control.blocks);
    // The page is two columns: the camera on the left, and everything to press on the right.
    const columns = blocks.find(block => block.type === 'columns') as Extract<Block, { type: 'columns' }>;
    expect(columns.columns.map(column => column.width)).toEqual([2, 1]);
    const left = columns.columns[0].blocks.map(block => block.type);
    expect(left).toEqual(['camera', 'notice', 'camera']);
    expect((columns.columns[0].blocks[0] as { mode: string }).mode).toBe('live');
    expect((columns.columns[0].blocks[2] as { mode: string; history: boolean })).toMatchObject({ mode: 'latest', history: true });
    // The tiles: the state, the progress with its bar, what is left, the file, the layer, and both temperatures.
    const stats = blocks.filter(block => block.type === 'stat') as Extract<Block, { type: 'stat' }>[];
    expect(stats[0].items.map(tile => tile.label)).toEqual(['State', 'Progress', 'Left', 'File', 'Layer']);
    expect(stats[0].items[1]).toMatchObject({ value: '{datasets.summary.progressPct}', unit: '%', bar: '{datasets.summary.progressPct}' });
    expect(stats[1].items.map(tile => tile.label)).toEqual(['{datasets.summary.nozzle.label}', '{datasets.summary.bed.label}']);
    expect(stats[1].items[0]).toMatchObject({ value: '{datasets.summary.nozzle.temp}', format: 'temp' });
    expect(stats[1].items[1]).toMatchObject({ value: '{datasets.summary.bed.temp}', format: 'temp' });
    // The buttons of the page are the print controls, and the page only offers them while control is allowed.
    const buttons = blocks.filter(block => block.type === 'buttons') as Extract<Block, { type: 'buttons' }>[];
    expect(buttons[0].actions).toEqual(['pause', 'resume', 'cancel']);
    expect(buttons[0].when).toEqual({ field: 'config.control', equals: 'control' });
    expect(buttons.map(block => block.actions).flat()).toContain('firmware_restart');
    // The temperature controls are editors that submit the temperature action with the heater they hold.
    const editors = blocks.filter(block => block.type === 'editor') as Extract<Block, { type: 'editor' }>[];
    expect(editors.length).toBe(2);
    const setTemperature = editors.find(editor => editor.submits.some(submit => submit.action === 'set_temperature'))!;
    const preheat = editors.find(editor => editor.submits.some(submit => submit.action === 'preheat'))!;
    expect(preheat.submits.map(submit => submit.action)).toEqual(['preheat', 'heaters_off']);
    // The heater field is a select filled from the printer's own heaters, never a list this package writes itself.
    expect(setTemperature.fields[0]).toMatchObject({ input: 'select', optionsFrom: { path: 'datasets.summary.heaters', value: 'name' } });
    for (const editor of editors) expect(editor.when).toEqual({ field: 'config.control', equals: 'control' });
    const heaters = blocks.filter(block => block.type === 'view')
      .map(block => (block as { path?: string }).path).filter(p => p === 'datasets.summary.heaters');
    expect(heaters).toHaveLength(1);
    const jobs = blocks.filter(block => block.type === 'view')
      .map(block => (block as { path?: string }).path).filter(p => p === 'datasets.history.jobs');
    expect(jobs).toHaveLength(1);
    // Below the columns, over the full width: the upload block and the Files table, then the history and the rest.
    const top = control.blocks.map(block => block.type);
    expect(top).toEqual(['notice', 'notice', 'notice', 'columns', 'upload', 'notice', 'notice', 'view', 'view', 'section', 'section']);
    // The two closed sections hold the history and the leftovers ("More"), so the page stays one screen long.
    const sections = control.blocks.filter(block => block.type === 'section') as Extract<Block, { type: 'section' }>[];
    expect(sections.map(section => section.title)).toEqual(['Recent prints', 'More']);
    for (const section of sections) expect(section.defaultOpen).toBe(false);
    // Nothing is on the page twice: one camera view, one pause/resume/cancel row, one of each table.
    expect(blocks.filter(block => block.type === 'camera' && (block as { mode: string }).mode === 'live')).toHaveLength(1);
    expect(blocks.filter(block => block.type === 'buttons' && (block as { actions: string[] }).actions.includes('pause'))).toHaveLength(1);
    // The "Status only" notice is on the page, so nobody wonders why nothing can be pressed.
    const notices = blocks.filter(block => block.type === 'notice') as Extract<Block, { type: 'notice' }>[];""")

open(P, 'w').write(s)
print('tests patched')
