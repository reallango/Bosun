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

open(P, 'w').write(s)
print('tests patched')
