import io

# 1. A protocol-relative address names a host without a scheme: refuse it rather than resolve it against the printer.
P = 'widgets/klipper/scripts/lib/moonraker-camera.sh'
s = open(P).read()
old = '''    scheme = (parts.scheme or "").lower()
    if not scheme:
        if not text.startswith("/"):
            return ""'''
new = '''    scheme = (parts.scheme or "").lower()
    if not scheme:
        # A relative address is a path on the printer's own web server; anything with a host but no scheme is refused.
        if not text.startswith("/") or parts.netloc:
            return ""'''
assert old in s
s = s.replace(old, new, 1)
open(P, 'w').write(s)

# 2. The description itself says what a question like "does this print look right?" needs.
P = 'src/lib/mcp/tools.ts'
s = open(P).read()
old = """              'The answer also carries the widget\\'s own status at that moment (for a printer: whether it is printing, how far along, and the temperatures), so the picture and the numbers are read together.',"""
new = """              'The answer also carries the widget\\'s own status at that moment (for a printer: whether it is printing, how far along, and the temperatures), so a question like "does this print look right?" can be answered from the picture and the numbers together.',"""
assert old in s
s = s.replace(old, new, 1)
open(P, 'w').write(s)

# 3. The stop test: closing the output and SIGTERM are two different things, and neither may hang.
P = 'src/lib/widgets/klipper-camera.test.ts'
s = open(P).read()
start = s.index("  it('stops at once when Bosun closes the stream, and when it is told to stop', async () => {")
end = s.index("  it('is one python3 process for the whole stream, not one per picture', () => {")
new_test = '''  it('stops at once when Bosun closes the stream, and when it is told to stop', async () => {
    const { moon } = await withCam('snapshot');
    const start = (onStart: (child: ReturnType<typeof spawn>) => void) => new Promise<{ code: number | null; ms: number }>(resolve => {
      const invocation = buildStreamInvocation('linux', composed('camera_frames'), {
        moonraker_url: moon.url, interval_ms: '0', count: '0',
      }, { jobId: crypto.randomUUID(), account: 'shell', stopWhenInputEnds: true });
      const child = spawn('sh', ['-c', invocation.command], { env: process.env });
      const started = Date.now();
      onStart(child);
      const kill = setTimeout(() => child.kill('SIGKILL'), 20000);
      child.on('close', code => { clearTimeout(kill); resolve({ code, ms: Date.now() - started }); });
    });

    // The channel is gone: the next write fails, and the script ends by itself.
    const closed = await start(child => child.stdout.once('data', () => child.stdout.destroy()));
    expect(closed.ms).toBeLessThan(10000);
    expect(closed.code).toBe(0);

    // A SIGTERM (Bosun stopping the stream) ends it at once as well.
    const term = await start(child => child.stdout.once('data', () => child.kill('SIGTERM')));
    expect(term.ms).toBeLessThan(10000);
  }, 60000);

'''
s = s[:start] + new_test + s[end:]
open(P, 'w').write(s)
print('ok')
