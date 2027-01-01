P = 'src/components/widgets/declarative/UploadBlock.tsx'
s = open(P).read()
old = """  const query = (file: File, replace: boolean, confirm: boolean): Record<string, unknown> => {
    const out: Record<string, unknown> = { name: file.name };
    for (const [name, template] of Object.entries(block.params ?? {})) out[name] = paramValue(template);
    for (const name of block.choices ?? []) out[name] = checked[name] === true;
    if (block.overwrite) out[block.overwrite] = replace;
    if (confirm) out.confirm = '1';
    return out;
  };"""
new = """  const query = (file: File, replace: boolean, confirm: boolean): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [name, template] of Object.entries(block.params ?? {})) out[name] = paramValue(template);
    for (const name of block.choices ?? []) out[name] = checked[name] === true;
    if (block.overwrite) out[block.overwrite] = replace;
    // The file's own name fills the action's `name` parameter, after everything else: a block never chooses it.
    out.name = file.name;
    if (confirm) out.confirm = '1';
    return out;
  };"""
assert old in s
s = s.replace(old, new, 1)
open(P, 'w').write(s)

P = 'src/lib/widgets/runtime/spec-columns.test.ts'
s = open(P).read()


def sub(old, new):
    global s
    assert old in s, old[:160]
    s = s.replace(old, new, 1)


sub("""    // The file name is not the block's to choose: it comes from the file.
    expect(layout([upload({ params: { name: 'context.name' } })]).ok).toBe(false);""",
    """    // The file name is not the block's to choose: it comes from the file.
    const named = layout([upload({ params: { name: 'context.name' } })]);
    expect(named.ok).toBe(false);
    expect(named.ok ? '' : named.error).toContain('the file\'s own name fills the action\'s "name" parameter');""")

sub("""    expect(row().ok).toBe(true);
    expect(layout([{ type: 'buttons', actions: ['download_file', 'remove'] }]).ok).toBe(true);
    // A row action that names an action the widget does not have is still refused.
    expect(row({ action: 'nope' }).ok).toBe(false);""",
    """    expect(row().ok).toBe(true);
    expect(layout([{ type: 'buttons', actions: ['download_file', 'remove'] }]).ok).toBe(true);
    // A row action's parameters are checked against the action it names, like any other.
    expect(row({ params: { other: '{name}' } }).ok).toBe(false);""")

open(P, 'w').write(s)
print('ok')
