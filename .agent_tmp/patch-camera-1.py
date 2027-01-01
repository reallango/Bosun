P = 'src/lib/widgets/klipper-camera.test.ts'
s = open(P).read()


def sub(old, new):
    global s
    assert old in s, old[:160]
    s = s.replace(old, new, 1)


sub("""    const started = script.split('\\n').filter(line => /^\\s*(command -v )?python3\\b/.test(line));
    expect(started).toHaveLength(1);""",
    """    const started = script.split('\\n').filter(line => /\\|\\s*python3\\s+-/.test(line) || /^\\s*python3\\s/.test(line));
    expect(started).toHaveLength(1);""")

sub("""    const scripts = Object.fromEntries(Object.entries(spec.scripts ?? {}).map(([id, one]) => [id, { params: {}, ...(one as Obj) }]));
    const camera = buildWidgetTools([{ ...source, spec: { ...spec, scripts } as never }], () => true)
      .find(tool => tool.name === 'klipper__camera_picture')!;""",
    """    // A loaded spec carries `params` on every script and action; the raw manifest leaves the empty ones out.
    const withParams = (one: Obj) => ({ params: {}, ...one });
    const loaded = {
      ...spec,
      scripts: Object.fromEntries(Object.entries(spec.scripts as Record<string, Obj>).map(([id, one]) => [id, withParams(one)])),
      actions: (spec.actions as Obj[]).map(withParams),
    } as never;
    const camera = buildWidgetTools([{ ...source, spec: loaded }], () => true)
      .find(tool => tool.name === 'klipper__camera_picture')!;""")

open(P, 'w').write(s)
print('ok')
