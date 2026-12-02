import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * The VM package's display scripts are plain shell scripts. These tests run the real scripts with a fake `virsh` on
 * PATH, so the parsing of `domdisplay`/`dumpxml` and the XML edit are exercised as the package ships them.
 */
const SCRIPTS = path.resolve(__dirname, '../../../widgets/vm/scripts');
const UUID = '11111111-2222-3333-4444-555555555555';
let tmp: string;
let bin: string;

const withGraphics = `\
<domain type='kvm'>
  <name>web-01</name>
  <devices>
    <disk type='file' device='disk'><source file='/var/lib/libvirt/images/web.qcow2'/></disk>
    <graphics type='vnc' port='5901' autoport='yes' listen='127.0.0.1'>
      <listen type='address' address='127.0.0.1'/>
    </graphics>
    <video><model type='virtio'/></video>
    <input type='tablet' bus='usb'/>
  </devices>
</domain>
`;
// Plain `dumpxml` hides the VNC password; `dumpxml --security-info` is where it appears.
const withGraphicsSecret = withGraphics.replace("listen='127.0.0.1'", "listen='127.0.0.1' passwd='s3cret'");

const withoutGraphics = `\
<domain type='kvm'>
  <name>db-01</name>
  <devices>
    <disk type='file' device='disk'><source file='/var/lib/libvirt/images/db.qcow2'/></disk>
  </devices>
</domain>
`;

const withSpice = `\
<domain type='kvm'>
  <name>app-01</name>
  <devices>
    <graphics type='spice' port='5902' autoport='yes' listen='127.0.0.1'/>
  </devices>
</domain>
`;

const withVideoOnly = `\
<domain type='kvm'>
  <devices>
    <video><model type='qxl'/></video>
  </devices>
</domain>
`;

const withTabletOnly = `\
<domain type='kvm'>
  <devices>
    <input type='tablet' bus='usb'/>
  </devices>
</domain>
`;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-vm-scripts-'));
  bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const virsh = path.join(bin, 'virsh');
  fs.writeFileSync(virsh, `#!/bin/sh
cmd=''
for arg in "$@"; do
  case "$arg" in
    domname|domdisplay|dumpxml|define) cmd=$arg ;;
  esac
done
case "$cmd" in
  domname) printf '%s\\n' "\${FAKE_NAME:-web-01}" ;;
  domdisplay)
    [ -n "\${FAKE_DISPLAY-}" ] || exit 1
    printf '%s\\n' "$FAKE_DISPLAY"
    ;;
  dumpxml)
    security=0
    for arg in "$@"; do [ "$arg" = "--security-info" ] && security=1; done
    if [ "$security" = 1 ]; then
      [ -z "\${FAKE_SECURITY_INFO_FAIL-}" ] || exit 1
      if [ -n "\${FAKE_XML_SECURITY-}" ]; then cat "$FAKE_XML_SECURITY"; else cat "$FAKE_XML"; fi
    else
      cat "$FAKE_XML"
    fi
    ;;
  define)
    last=''
    for arg in "$@"; do last=$arg; done
    cp "$last" "$FAKE_DEFINED"
    printf 'Domain defined\\n'
    ;;
  *) exit 1 ;;
esac
`);
  fs.chmodSync(virsh, 0o755);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function fixture(name: string, xml: string): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, xml);
  return file;
}

function runScript(script: string, env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const body = fs.readFileSync(path.join(SCRIPTS, 'lib/common.sh'), 'utf8') + '\n' + fs.readFileSync(path.join(SCRIPTS, script), 'utf8');
  const file = path.join(tmp, `${script}.combined`);
  fs.writeFileSync(file, body);
  const r = spawnSync('sh', [file], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, VM_TIMEOUT: '10', ...env },
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('display.sh', () => {
  it('uses the live XML port and the password from --security-info', () => {
    const xml = fixture('graphics.xml', withGraphics);
    const secret = fixture('graphics-secret.xml', withGraphicsSecret);
    const r = runScript('display.sh', {
      BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_XML_SECURITY: secret, FAKE_DISPLAY: 'vnc://127.0.0.1:1',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe([
      'protocol=vnc',
      'host=127.0.0.1',
      'port=5901',
      'password=s3cret',
      'name=web-01',
      '',
    ].join('\n'));
  });

  it('prefers the live XML port even when it differs from 5900 + display', () => {
    const xml = fixture('custom-port.xml', withGraphics.replace("port='5901'", "port='5999'"));
    const r = runScript('display.sh', { BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_DISPLAY: 'vnc://127.0.0.1:1' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('port=5999\n');
  });
  it('reads the TCP port from the live XML for display 0 (domdisplay prints 0, not 5900)', () => {
    const xml = fixture('display-0.xml', withGraphics.replace("port='5901'", "port='5900'"));
    const r = runScript('display.sh', { BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_DISPLAY: 'vnc://127.0.0.1:0' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('port=5900\n');
  });

  it('falls back to 5900 + the display number when the live XML has no port', () => {
    const xml = fixture('no-port.xml', withGraphics.replace(" port='5901'", ''));
    const r = runScript('display.sh', { BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_DISPLAY: 'vnc://127.0.0.1:1' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('port=5901\n');
  });

  it('ignores port=-1 and falls back to 5900 + the display number', () => {
    const xml = fixture('autoport.xml', withGraphics.replace("port='5901'", "port='-1'"));
    const r = runScript('display.sh', { BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_DISPLAY: 'vnc://127.0.0.1:1' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('port=5901\n');
  });

  it('continues without a password when --security-info is not permitted', () => {
    const xml = fixture('graphics-plain.xml', withGraphics);
    const secret = fixture('graphics-secret-fail.xml', withGraphicsSecret);
    const r = runScript('display.sh', {
      BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_XML_SECURITY: secret, FAKE_SECURITY_INFO_FAIL: '1', FAKE_DISPLAY: 'vnc://127.0.0.1:1',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('port=5901\n');
    expect(r.stdout).not.toContain('password=');
  });

  it('warns when VNC listens on a non-local address', () => {
    const xml = fixture('non-local.xml', withGraphics.replace("listen='127.0.0.1'", "listen='0.0.0.0'"));
    const r = runScript('display.sh', { BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_DISPLAY: 'vnc://10.0.0.5:0' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('warning=The console listens on 0.0.0.0; it is reachable from the network.');
  });

  it('explains when the VM has no VNC console', () => {
    const xml = fixture('none.xml', withoutGraphics);
    const r = runScript('display.sh', { BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_DISPLAY: '' });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/ERROR: This VM has no graphical console/);
  });

  it('rejects an invalid VM id before calling virsh', () => {
    const r = runScript('display.sh', { BOSUN_PARAM_id: 'not-a-uuid' });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('ERROR: invalid VM id');
  });
});

describe('enable-console.sh', () => {
  it('adds a local VNC console, a video device and a USB tablet to a definition that has none', () => {
    const xml = fixture('plain.xml', withoutGraphics);
    const defined = path.join(tmp, 'defined-plain.xml');
    const r = runScript('enable-console.sh', { BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_DEFINED: defined });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/DONE Graphical console enabled/);
    const out = fs.readFileSync(defined, 'utf8');
    expect(out).toContain("<graphics type='vnc' listen='127.0.0.1' autoport='yes'/>");
    expect(out).toContain('<video><model type=\'virtio\'/></video>');
    expect(out).toContain("<input type='tablet' bus='usb'/>");
    expect(out.indexOf('<graphics')).toBeLessThan(out.indexOf('</devices>'));
  });

  it('keeps an existing VNC console untouched', () => {
    const xml = fixture('already.xml', withGraphics);
    const defined = path.join(tmp, 'defined-already.xml');
    const r = runScript('enable-console.sh', { BOSUN_PARAM_id: UUID, FAKE_XML: xml, FAKE_DEFINED: defined });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/already configured/);
    expect(fs.existsSync(defined)).toBe(false);
  });
});

describe('vm_enable_console_xml', () => {
  function edit(xml: string): string {
    const body = fs.readFileSync(path.join(SCRIPTS, 'lib/common.sh'), 'utf8') + '\nvm_enable_console_xml\n';
    const file = path.join(tmp, 'xml-edit.sh');
    fs.writeFileSync(file, body);
    const r = spawnSync('sh', [file], { input: xml, encoding: 'utf8' });
    expect(r.status).toBe(0);
    return r.stdout ?? '';
  }

  it('adds VNC next to an existing SPICE console and both missing devices', () => {
    const out = edit(withSpice);
    expect(out).toContain("<graphics type='spice'");
    expect(out).toContain("<graphics type='vnc' listen='127.0.0.1' autoport='yes'/>");
    expect(out.match(/<video>/g)).toHaveLength(1);
    expect(out.match(/<input type='tablet'/g)).toHaveLength(1);
  });

  it('does not add a second video device or a second tablet', () => {
    const video = edit(withVideoOnly);
    expect(video.match(/<video>/g)).toHaveLength(1);
    expect(video).toContain("<input type='tablet' bus='usb'/>");

    const tablet = edit(withTabletOnly);
    expect(tablet).toContain('<video>');
    expect(tablet.match(/<input type='tablet'/g)).toHaveLength(1);
  });
});
