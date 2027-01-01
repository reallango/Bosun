import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { appToFill, classifyRisks, containerNameFor, fromCommunityEntry, isContainerEntry, parseFeed, sensitivePath, splitWords, applyRunFlags } from './index';

// Real entries of the Community Apps feed (trimmed of trend data), so the converter is tested on what the feed really holds.
const entries: Record<string, unknown>[] = JSON.parse(fs.readFileSync(path.join(__dirname, '__fixtures__/community-apps.json'), 'utf8'));
const entry = (name: string) => entries.find(e => e.Name === name) as Record<string, unknown>;
const convert = (name: string, opts = {}) => appToFill(fromCommunityEntry(entry(name)), opts);

describe('Community Apps entries', () => {
  it('reads ports, paths, variables and the WebUI of a current-format entry', () => {
    const a = fromCommunityEntry(entry('UptimeKuma'));
    expect(a.image).toBe('louislam/uptime-kuma');
    expect(a.id).toBe("CorneliousJD's Repository/UptimeKuma");
    expect(a.ports.map(p => [p.container, p.host, p.protocol])).toEqual([['3001', '3001', 'tcp']]);
    expect(a.paths[0]).toMatchObject({ container: '/app/data', mode: 'rw' });
    expect(a.webui).toBe('http://[IP]:[PORT:3001]');
    expect(a.categories).toContain('Tools-Utilities');
  });

  it('reads the first template generation (Networking, Data, Environment)', () => {
    const a = fromCommunityEntry(entry('Idle-Miner-Dashboard'));
    expect(a.ports).toEqual([expect.objectContaining({ container: '3000', host: '4650', protocol: 'tcp' })]);
    expect(a.paths[0]).toMatchObject({ container: '/app/config', host: '/mnt/user/appdata/IdleMinerDashboard' });
    expect(a.variables[0]).toMatchObject({ key: 'REACT_APP_APIKEY' });
    expect(a.network).toBe('bridge');
  });

  it('carries the app metadata as neutral bosun.* labels, only for the rows the container gets', () => {
    const r = convert('UptimeKuma');
    const labels = r.fill.label as string[];
    expect(labels).toContain('bosun.port.3001.name=Web Interface');
    expect(labels).toContain('bosun.port.3001.default=3001');
    expect(labels).toContain('bosun.path./app/data.name=AppData');
    expect(labels).toContain('bosun.path./app/data.default=/opt/appdata/uptimekuma');
    expect(labels).toContain('bosun.category=Productivity Tools-Utilities Network-Other');
    expect(labels.some(l => l.startsWith('bosun.registry=https://'))).toBe(true);
    expect(labels.some(l => l.startsWith('bosun.support=https://'))).toBe(true);
    expect(labels.some(l => l.startsWith('bosun.overview=Self-hosted monitoring tool'))).toBe(true);
    expect(labels.some(l => /^bosun\.template\.url=https:\/\/.*uptimekuma\.xml$/.test(l))).toBe(true);
    // the Docker socket mount is left out by default, so it gets no row either
    expect(labels.some(l => l.startsWith('bosun.path./var/run/docker.sock'))).toBe(false);
    expect(labels.some(l => l.startsWith('net.unraid'))).toBe(false);
    expect(r.fill.label).toEqual(expect.arrayContaining(['bosun.webui=http://[IP]:[PORT:3001]']));
  });

  it('keeps an empty variable out of the row labels too', () => {
    const e = { Name: 'X', Repository: 'x/x', Config: [{ '@attributes': { Name: 'API key', Target: 'API_KEY', Type: 'Variable', Default: '' }, value: '' }] };
    const r = appToFill(fromCommunityEntry(e));
    expect(r.fill.env).toBeUndefined();
    expect((r.fill.label as string[] | undefined)?.some(l => l.startsWith('bosun.env.'))).toBeFalsy();
  });

  it('keeps a mode like rw,slave as rw and ro,rslave as ro', () => {
    const e = { Name: 'X', Repository: 'x/x', Config: [{ '@attributes': { Name: 'a', Target: '/a', Type: 'Path', Mode: 'ro,rslave' }, value: '/h/a' }, { '@attributes': { Name: 'b', Target: '/b', Type: 'Path', Mode: 'rw,shared' }, value: '/h/b' }] };
    expect(fromCommunityEntry(e).paths.map(p => p.mode)).toEqual(['ro', 'rw']);
  });

  it('falls back to Default when the template has no value, and accepts a single Config object', () => {
    const e = { Name: 'X', Repository: 'x/x', Config: { '@attributes': { Name: 'p', Target: '80', Type: 'Port', Default: '8080', Mode: 'udp' }, value: '' } };
    expect(fromCommunityEntry(e).ports).toEqual([expect.objectContaining({ host: '8080', protocol: 'udp' })]);
  });

  it('ignores fields of the wrong type', () => {
    const e = { Name: 'X', Repository: 'x/x', Config: 'nonsense', Overview: { a: 1 }, CategoryList: 'x', Icon: 5 };
    const a = fromCommunityEntry(e as never);
    expect(a.ports).toEqual([]);
    expect(a.overview).toBe('');
  });
});

describe('conversion to the Docker settings', () => {
  it('turns a plain app into a plain create request, without any Unraid label', () => {
    const r = convert('UptimeKuma', { name: 'uptimekuma' });
    expect(r.fill).toMatchObject({ name: 'uptimekuma', image: 'louislam/uptime-kuma', network: 'bridge', restart: 'unless-stopped', port: ['3001:3001/tcp'], volume: ['/opt/appdata/uptimekuma:/app/data'] });
    expect(r.fill.cap_add).toBeUndefined();
    const labels = r.fill.label as string[];
    expect(labels).toContain('bosun.webui=http://[IP]:[PORT:3001]');
    expect(labels.some(l => l.startsWith('bosun.icon=https://'))).toBe(true);
    expect(labels.some(l => l.startsWith('net.unraid'))).toBe(false);
    expect(r.risks).toEqual([]);
    expect(r.errors).toEqual([]);
  });

  it('moves an Unraid appdata share to /opt/appdata on another host, and keeps it on Unraid', () => {
    const linux = convert('UptimeKuma');
    expect(linux.fill.volume).toEqual(['/opt/appdata/uptimekuma:/app/data']);
    expect(linux.notes.join(' ')).toContain('Paths under an Unraid appdata share were moved to /opt/appdata/<app> on this host; change the folder if you prefer another');
    expect(linux.notes.join(' ')).not.toContain('Some paths start with');
    const unraid = convert('UptimeKuma', { hostIsUnraid: true });
    expect(unraid.fill.volume).toEqual(['/mnt/user/appdata/uptimekuma:/app/data']);
    expect(unraid.notes.join(' ')).not.toContain('/opt/appdata');
    expect(unraid.notes.join(' ')).not.toContain('Some paths start with');
  });

  it('keeps a /mnt path that is not an appdata share as it is, with the existing note', () => {
    const e = { Name: 'X', Repository: 'x/x', Config: [
      { '@attributes': { Name: 'a', Target: '/srv', Type: 'Path' }, value: '/mnt/user' },
      { '@attributes': { Name: 'b', Target: '/media', Type: 'Path' }, value: '/mnt/user/media' },
      { '@attributes': { Name: 'c', Target: '/c', Type: 'Path' }, value: '/mnt/cache/appdata/x' },
    ] };
    const r = appToFill(fromCommunityEntry(e));
    expect(r.fill.volume).toEqual(['/mnt/user:/srv', '/mnt/user/media:/media', '/opt/appdata/x:/c']);
    expect(r.notes.join(' ')).toContain('Some paths start with /mnt/user');
    expect(r.notes.join(' ')).toContain('Paths under an Unraid appdata share were moved');
  });

  it('fills the first option of a pipe-list Default instead of the list', () => {
    const cfg = (value: string) => ({ Name: 'X', Repository: 'x/x', Config: [
      { '@attributes': { Name: 'Signups', Target: 'SIGNUPS_ALLOWED', Type: 'Variable', Default: 'true|false' }, value },
    ] });
    const r = appToFill(fromCommunityEntry(cfg('')));
    expect(r.fill.env).toEqual(['SIGNUPS_ALLOWED=true']);
    expect(r.notes).toContain('Signups: choose one of true|false (first option filled in)');
    expect(r.fill.label).toContain('bosun.env.SIGNUPS_ALLOWED.default=true|false');
    const set = appToFill(fromCommunityEntry(cfg('false')));
    expect(set.fill.env).toEqual(['SIGNUPS_ALLOWED=false']);
    expect(set.notes.join(' ')).not.toContain('choose one of');
  });

  it('drops a network alias that the default bridge cannot take, and keeps it on a user-defined network', () => {
    const e = { Name: 'X', Repository: 'x/x', Network: 'bridge', ExtraParams: '--network-alias app' };
    const r = appToFill(fromCommunityEntry(e));
    expect(r.fill.network_alias).toBeUndefined();
    expect(r.notes).toContain('network alias app needs a user-defined network; it was left out');
    const e2 = { Name: 'X', Repository: 'x/x', Network: 'bridge', ExtraParams: '--network mynet --network-alias app' };
    const r2 = appToFill(fromCommunityEntry(e2));
    expect(r2.fill.network).toBe('mynet');
    expect(r2.fill.network_alias).toEqual(['app']);
    expect(r2.notes.join(' ')).not.toContain('network alias app');
  });

  it('leaves an optional Docker socket mount out by default and says so', () => {
    const r = convert('UptimeKuma', { name: 'k' });
    expect(r.fill.volume).toEqual(['/opt/appdata/uptimekuma:/app/data']);
    expect(r.notes.join(' ')).toContain('the Docker socket');
    expect(r.risks).toEqual([]);
  });

  it('keeps the socket mount and flags it when elevated options are included', () => {
    const r = convert('whats-up-docker', { includeRisky: true });
    expect(r.risks.map(x => x.kind)).toContain('docker_socket');
    expect(r.fill.volume).toEqual(expect.arrayContaining([expect.stringContaining('/var/run/docker.sock')]));
  });

  it('keeps a required sensitive mount and flags it', () => {
    const base = fromCommunityEntry(entry('UptimeKuma'));
    const r = appToFill({ ...base, paths: [{ name: 'Sock', container: '/var/run/docker.sock', host: '/var/run/docker.sock', mode: 'ro', description: '', required: true }] });
    expect(r.fill.volume).toEqual(['/var/run/docker.sock:/var/run/docker.sock:ro']);
    expect(r.risks.map(x => x.kind)).toEqual(['docker_socket']);
  });

  it('flags privileged mode and devices', () => {
    const r = convert('cncjs', { includeRisky: true });
    expect(r.fill.privileged).toBe('true');
    expect(r.risks.map(x => x.kind)).toEqual(expect.arrayContaining(['privileged', 'device']));
  });

  it('maps ExtraParams: host network, capabilities and the stop timeout', () => {
    const r = convert('Lansweeper-Network-Discovery');
    expect(r.fill.network).toBe('host');
    expect(r.fill.cap_add).toEqual(['NET_RAW', 'NET_ADMIN']);
    expect(r.fill.stop_timeout).toBe('60');
    // NET_RAW is in Docker's default set; NET_ADMIN is not.
    expect(r.risks.map(x => x.text)).toEqual(expect.arrayContaining([expect.stringContaining('host network'), expect.stringContaining('NET_ADMIN')]));
    expect(r.risks.some(x => x.text.includes('NET_RAW'))).toBe(false);
  });

  it('maps --user and --restart, and the arguments after the image', () => {
    expect(convert('Aggregatarr').fill.user).toBe('99:100');
    const m = convert('Mosquitto');
    expect(m.fill.restart).toBe('unless-stopped');
    expect(m.fill.cmd).toEqual(['/usr/sbin/mosquitto', '-c', '/config/mosquitto.conf']);
  });

  it('maps a shared memory size to the unit letter the settings take', () => {
    expect(convert('Pantrix-Browser').fill.shm_size).toBe('1g');
    expect(convert('Pantrix-Browser').notes.join(' ')).not.toContain('shm-size');
  });

  it('reports an option the settings cannot hold instead of dropping it silently', () => {
    const fill: Record<string, string | string[]> = {}; const notes: string[] = [];
    applyRunFlags('--shm-size=2097152000 --cgroup-parent=foo', fill, notes);
    expect(fill.shm_size).toBe('2097152000');            // bytes stay bytes
    expect(notes).toEqual(['Not converted: --cgroup-parent=foo']);
  });

  it('maps -h and repeated -p, and explains a network of the source host', () => {
    const r = convert('onlyoffice-mail-server');
    expect(r.fill.hostname).toBe('yourdomain.com');
    expect(r.fill.port).toEqual(expect.arrayContaining(['25:25', '4190:4190']));
    expect(r.fill.network).toBe('bridge');
    expect(r.notes.join(' ')).toContain('"onlyoffice"');
    expect(r.fill.privileged).toBe('true');
  });

  it('asks for a required variable that has no value, and leaves empty optional ones out', () => {
    const r = appToFill({ ...fromCommunityEntry(entry('UptimeKuma')), variables: [
      { name: 'Token', key: 'TOKEN', value: '', description: '', required: true, mask: true },
      { name: 'Opt', key: 'OPT', value: '', description: '', required: false, mask: false },
      { name: 'Tz', key: 'TZ', value: 'UTC', description: '', required: false, mask: false },
    ] });
    expect(r.fill.env).toEqual(['TZ=UTC']);
    expect(r.notes.join(' ')).toContain('TOKEN');
  });

  it('does not publish a port without a host port, and skips a bad one', () => {
    const base = fromCommunityEntry(entry('UptimeKuma'));
    const r = appToFill({ ...base, paths: [], ports: [
      { name: 'a', container: '80', host: '', protocol: 'tcp', description: '' },
      { name: 'b', container: '81', host: 'x; rm', protocol: 'tcp', description: '' },
      { name: 'c', container: '82', host: '8082', protocol: 'udp', description: '' },
    ] });
    expect(r.fill.port).toEqual(['8082:82/udp']);
    expect(r.notes.length).toBe(2);
  });

  it('builds a safe container name', () => {
    expect(containerNameFor('Uptime Kuma!')).toBe('uptime-kuma');
    expect(containerNameFor('--x')).toBe('x');
    expect(containerNameFor('???')).toBe('app');
  });
});

describe('risks', () => {
  it('knows the sensitive host paths the scripts refuse', () => {
    for (const p of ['/var/run/docker.sock', '/', '/etc', '/etc/ssl', '/root/.ssh', '/proc', '/sys/fs', '/boot', '/usr/bin', '/var/lib/docker', '/var', '/run/containerd/containerd.sock', '/home/u/.ssh', '/data/../etc']) expect(sensitivePath(p), p).not.toBe('');
    for (const p of ['/mnt/user/appdata/x', '/srv/data', 'myvolume', '/home/u/files', '/var/lib/myapp']) expect(sensitivePath(p), p).toBe('');
  });

  it('weak security options and the safe ones', () => {
    expect(classifyRisks({ security_opt: ['seccomp=unconfined'] })).toHaveLength(1);
    expect(classifyRisks({ security_opt: ['no-new-privileges:true'] })).toHaveLength(0);
    expect(classifyRisks({ cap_drop: ['ALL'], cap_add: ['CHOWN'] })).toHaveLength(0);
    expect(classifyRisks({ cap_add: ['ALL'] })).toHaveLength(1);
  });
});

describe('run options', () => {
  it('splits words with quotes and no expansion', () => {
    expect(splitWords(`--label "a b=c" --env 'X=$HOME' -d`)).toEqual(['--label', 'a b=c', '--env', 'X=$HOME', '-d']);
  });
  it('handles --flag=value, --flag value, booleans and ignored options', () => {
    const fill: Record<string, string | string[]> = {}; const notes: string[] = [];
    applyRunFlags('--init --rm -d --memory=4g --tmpfs /tmp:rw,size=64m --weird thing --lonely', fill, notes);
    expect(fill).toMatchObject({ init: 'true', memory: '4g', tmpfs: ['/tmp'] });
    expect(notes).toEqual(expect.arrayContaining(['Not converted: --weird thing', 'Not converted: --lonely']));
  });
});

describe('the feed', () => {
  const feed = JSON.parse(fs.readFileSync(path.join(__dirname, '__fixtures__/community-feed-sample.json'), 'utf8'));
  it('keeps containers and counts what it leaves out', () => {
    const p = parseFeed(feed);
    expect(p.apps.length).toBeGreaterThan(0);
    expect(p.skipped).toBeGreaterThan(0);
    expect(p.apps.every(a => a.name && a.image)).toBe(true);
    expect(p.updated).toBeGreaterThan(0);
  });
  it('survives junk', () => {
    expect(parseFeed(null)).toEqual({ updated: 0, apps: [], skipped: 0 });
    expect(parseFeed({ applist: [1, null, 'x', {}] }).apps).toEqual([]);
    expect(isContainerEntry({ Name: 'a', Repository: 'b', Plugin: true })).toBe(false);
  });
});
