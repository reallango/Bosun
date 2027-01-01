P = 'src/lib/widgets/klipper-package.test.ts'
s = open(P).read()

old = """    // Every script that can change the printer includes the control program after the shared core, and the read-only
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
    }
  });"""
new = """    // Every script that can change the printer includes the control program after the shared core, and the read-only
    // ones include the core alone or the fragment of what they read. A camera stream and a file transfer carry their own
    // program instead of the core: their text travels on the command line (60 KB at most), and the core is 52 KB.
    const writes = ['command', 'delete_file', 'preheat', 'start', 'temperature'];
    const alone = { camera_frames: 'scripts/lib/moonraker-camera.sh', summary: 'scripts/lib/moonraker-camera.sh',
      download_file: 'scripts/lib/moonraker-files.sh', thumbnail: 'scripts/lib/moonraker-files.sh',
      upload_file: 'scripts/lib/moonraker-files.sh' } as Record<string, string>;
    const withCore = { summary: 'scripts/lib/moonraker-camera.sh' } as Record<string, string>;
    for (const [id, script] of Object.entries(scripts)) {
      const include = ((script as unknown as { include: Record<string, string[]> }).include).linux;
      if (writes.includes(id)) expect(include, id).toEqual(['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-control.sh']);
      else if (withCore[id]) expect(include, id).toEqual(['scripts/lib/moonraker.sh', withCore[id]]);
      else if (alone[id]) expect(include, id).toEqual([alone[id]]);
      else expect(include, id).toEqual(['scripts/lib/moonraker.sh']);
      expect(include.every(one => one.startsWith('scripts/lib/') && one.endsWith('.sh')), id).toBe(true);
    }
  });"""
assert old in s
s = s.replace(old, new, 1)
open(P, 'w').write(s)
print('ok')
