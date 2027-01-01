P = 'src/lib/widgets/klipper-package.test.ts'
s = open(P).read()


def sub(old, new):
    global s
    assert old in s, old[:160]
    s = s.replace(old, new, 1)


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
