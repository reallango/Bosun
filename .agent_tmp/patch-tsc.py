import re

# --- the camera test ----------------------------------------------------------------------------------------
P = 'src/lib/widgets/klipper-camera.test.ts'
s = open(P).read()


def sub(old, new, path=None):
    global s
    assert old in s, old[:160]
    s = s.replace(old, new, 1)


sub("""XXX-not-there""", """XXX""") if False else sub("""      const child = spawn('sh', ['-c', invocation.command], { env: process.env });
      const started = Date.now();
      onStart(child);""",
    """      const child = spawn('sh', ['-c', invocation.command], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
      const started = Date.now();
      onStart(child);""")

sub("""    const closed = await start(child => child.stdout.once('data', () => child.stdout.destroy()));""",
    """    const closed = await start(child => child.stdout!.once('data', () => child.stdout!.destroy()));""")

sub("""    const term = await start(child => child.stdout.once('data', () => child.kill('SIGTERM')));""",
    """    const term = await start(child => child.stdout!.once('data', () => child.kill('SIGTERM')));""")

sub("""    looks: { default: string; options: { id: string; label: string }[] };""",
    """    looks: { default: string; options: { id: string; label: string }[] };
    scripts: Record<string, Obj>;""")

open(P, 'w').write(s)

# --- the files test -----------------------------------------------------------------------------------------
P = 'src/lib/widgets/klipper-files.test.ts'
s = open(P).read()

sub("""      child.stdin.end(invocation.stdin ?? '');""",
    """      child.stdin.end((invocation as { stdin?: string }).stdin ?? '');""")

sub("""function world(over: World | Obj = {}): World {
  return {
    files: [{ path: 'benchy.gcode', size: 1048576, modified: 1700000000 }],
    content: { 'benchy.gcode': Buffer.from('G28\\nG1 X10 Y10\\n', 'utf8') },
    disk: { ...DISK },
    state: 'standby',
    ...(over as World),
  };
}""",
    """function world(over: Partial<World> = {}): World {
  const base: World = {
    files: [{ path: 'benchy.gcode', size: 1048576, modified: 1700000000 }],
    content: { 'benchy.gcode': Buffer.from('G28\\nG1 X10 Y10\\n', 'utf8') },
    disk: { ...DISK },
    state: 'standby',
  };
  return { ...base, ...over };
}""")

open(P, 'w').write(s)

# --- the package test: the summary answer carries the camera block ------------------------------------------
P = 'src/lib/widgets/klipper-package.test.ts'
s = open(P).read()

sub("""  flags?: { printing?: number; paused?: number; failed?: number; ready?: number; filamentOut?: number };
}""",
    """  flags?: { printing?: number; paused?: number; failed?: number; ready?: number; filamentOut?: number };
  /** The camera block's own settings: the summary dataset only (one request, never on a status poll). */
  camera?: { configured: boolean; name?: string; rotation?: number; flipHorizontal?: boolean; flipVertical?: boolean };
}""")

sub("""    flags: { printing: 1, paused: 0, failed: 0, ready: 1, filamentOut: 0 },
  });""",
    """    flags: { printing: 1, paused: 0, failed: 0, ready: 1, filamentOut: 0 },
    camera: { configured: true, name: 'webcam', rotation: 0, flipHorizontal: false, flipVertical: false },
  });""")

open(P, 'w').write(s)
print('ok')
