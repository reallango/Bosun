import yaml from 'js-yaml';
import type { AppDevice, AppLabel, AppPath, AppPort, AppRecord, AppVariable } from './types';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

const MAX_BYTES = 256 * 1024;

/** `${VAR:-default}` and `${VAR-default}` become the default; any other `$` use cannot be resolved here. */
function interpolate(s: string, unresolved: Set<string>): string {
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}/g, (_m, name: string, def: string | undefined) => {
    if (def !== undefined) return def;
    unresolved.add(name);
    return '';
  });
}

const SAFE_WORD = /^[^\s'"\\$`;&|<>(){}*?!#~]+$/;
const quote = (s: string): string => (SAFE_WORD.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** Compose keys that map onto a `docker run` option the settings know. Everything else not handled is reported. */
const IGNORED = new Set(['image', 'container_name', 'ports', 'volumes', 'environment', 'labels', 'restart', 'network_mode', 'privileged', 'devices',
  'command', 'cap_add', 'cap_drop', 'security_opt', 'pid', 'ipc', 'hostname', 'user', 'working_dir', 'tty', 'stdin_open', 'init', 'read_only',
  'sysctls', 'extra_hosts', 'dns', 'stop_signal', 'networks', 'depends_on', 'profiles', 'pull_policy', 'platform', 'expose', 'env_file']);

function portsOf(v: unknown, notes: string[]): AppPort[] {
  const out: AppPort[] = [];
  const list = Array.isArray(v) ? v : [];
  for (const item of list) {
    if (isObj(item)) {
      const target = str(item.target);
      if (!target) continue;
      if (str(item.host_ip)) notes.push(`Port ${target} is bound to ${str(item.host_ip)} in the file; the bind address was not carried over.`);
      out.push({ name: `Port ${target}`, container: target, host: str(item.published), protocol: str(item.protocol) === 'udp' ? 'udp' : 'tcp', description: '' });
      continue;
    }
    const s = str(item);
    if (!s) continue;
    const proto = /\/udp$/i.test(s) ? 'udp' : 'tcp';
    const parts = s.replace(/\/(tcp|udp|sctp)$/i, '').split(':');
    if (parts.length === 1) { out.push({ name: `Port ${parts[0]}`, container: parts[0], host: '', protocol: proto, description: '' }); continue; }
    if (parts.length === 3) notes.push(`Port ${parts[2]} is bound to ${parts[0]} in the file; the bind address was not carried over.`);
    const container = parts[parts.length - 1];
    const host = parts[parts.length - 2];
    out.push({ name: `Port ${container}`, container, host, protocol: proto, description: '' });
  }
  return out;
}

function pathsOf(v: unknown, notes: string[]): AppPath[] {
  const out: AppPath[] = [];
  for (const item of Array.isArray(v) ? v : []) {
    let src = ''; let target = ''; let mode: 'rw' | 'ro' = 'rw';
    if (isObj(item)) {
      src = str(item.source); target = str(item.target); mode = item.read_only === true ? 'ro' : 'rw';
      if (str(item.type) === 'tmpfs') { notes.push(`The tmpfs mount ${target} was not carried over.`); continue; }
    } else {
      const parts = str(item).split(':');
      if (parts.length < 2) { notes.push(`The anonymous volume ${parts[0]} was not carried over.`); continue; }
      src = parts[0]; target = parts[1]; mode = /(^|,)ro(,|$)/.test(parts[2] ?? '') ? 'ro' : 'rw';
    }
    if (!target) continue;
    if (/^\.{1,2}(\/|$)|^~/.test(src)) {
      notes.push(`${src} is relative to the compose file; choose a folder on this host for ${target}.`);
      src = '';
    }
    out.push({ name: target, container: target, host: src, mode, description: '', required: false });
  }
  return out;
}

function mapOf(v: unknown): [string, string][] {
  if (isObj(v)) return Object.entries(v).map(([k, val]) => [k, str(val)]);
  if (Array.isArray(v)) return v.map(x => str(x)).filter(Boolean).map(s => { const i = s.indexOf('='); return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i + 1)]; });
  return [];
}

function recordOf(service: string, svc: Obj, sourceId: string, fileLabel: string, sourceName: string): AppRecord | null {
  const unresolved = new Set<string>();
  const notes: string[] = [];
  const image = interpolate(str(svc.image), unresolved).trim();
  if (!image) return null;
  const sub = (s: string) => interpolate(s, unresolved);

  const variables: AppVariable[] = mapOf(svc.environment).map(([k, v]) => ({ name: k, key: k, value: sub(v), description: '', required: v === '', mask: false }));
  if (svc.env_file !== undefined) notes.push('env_file was not carried over (the file is not available here); add the variables below.');
  const labels: AppLabel[] = mapOf(svc.labels).map(([key, value]) => ({ key, value: sub(value) }));
  const devices: AppDevice[] = (Array.isArray(svc.devices) ? svc.devices : []).map(d => str(d)).filter(Boolean).map(d => ({ name: d, path: d }));

  const flags: string[] = [];
  const word = (flag: string, v: unknown) => { const s = sub(str(v)); if (!s) return; if (/\s/.test(s)) notes.push(`${flag} ${s} was not carried over (contains spaces).`); else flags.push(`${flag} ${quote(s)}`); };
  for (const c of Array.isArray(svc.cap_add) ? svc.cap_add : []) word('--cap-add', c);
  for (const c of Array.isArray(svc.cap_drop) ? svc.cap_drop : []) word('--cap-drop', c);
  for (const c of Array.isArray(svc.security_opt) ? svc.security_opt : []) word('--security-opt', c);
  for (const [k, v] of mapOf(svc.sysctls)) word('--sysctl', `${k}=${v}`);
  for (const h of Array.isArray(svc.extra_hosts) ? svc.extra_hosts : []) word('--add-host', str(h).replace(/^([^=:]+)=/, '$1:'));
  for (const d of Array.isArray(svc.dns) ? svc.dns : typeof svc.dns === 'string' ? [svc.dns] : []) word('--dns', d);
  word('--pid', svc.pid); word('--ipc', svc.ipc); word('--hostname', svc.hostname); word('--user', svc.user); word('--workdir', svc.working_dir);
  word('--stop-signal', svc.stop_signal);
  if (svc.tty === true) flags.push('-t');
  if (svc.stdin_open === true) flags.push('-i');
  if (svc.init === true) flags.push('--init');
  if (svc.read_only === true) flags.push('--read-only');

  let network = 'bridge';
  const nm = str(svc.network_mode);
  if (nm) { network = nm; if (!['bridge', 'host', 'none'].includes(nm)) notes.push(`network_mode "${nm}" was not carried over; the container starts on the default bridge network.`); }
  else if (svc.networks !== undefined) notes.push('The networks of the file were not carried over; the container starts on the default bridge network.');

  if (svc.depends_on !== undefined) notes.push('This service depends on other services of the file; they are not installed with it.');
  if (svc.build !== undefined) notes.push('The file also builds an image; the published image named above is used.');
  for (const key of Object.keys(svc)) if (!IGNORED.has(key) && key !== 'build') notes.push(`${key} was not carried over.`);
  if (unresolved.size) notes.push(`The file uses variables that have no default (${Array.from(unresolved).join(', ')}); fill those values in.`);

  const cmd = svc.command;
  const postArgs = Array.isArray(cmd) ? cmd.map(x => quote(sub(str(x)))).join(' ') : sub(str(cmd));
  const restartRaw = str(svc.restart);
  const restart = ['no', 'always', 'unless-stopped', 'on-failure'].includes(restartRaw) ? (restartRaw as AppRecord['restart']) : restartRaw.startsWith('on-failure') ? 'on-failure' : undefined;

  return {
    source: sourceId,
    id: '',
    name: str(svc.container_name) || service,
    image,
    overview: `Service "${service}" of ${fileLabel}`,
    categories: [],
    icon: '',
    webui: '',
    support: sourceName,
    network,
    privileged: svc.privileged === true,
    ports: portsOf(svc.ports, notes),
    paths: pathsOf(svc.volumes, notes),
    variables, labels, devices,
    extraParams: flags.join(' '),
    postArgs,
    notes,
    restart,
  };
}

/** One record per service of a compose file that names an image. `idFor` makes the source's id from the service name. */
export function composeApps(text: string, opts: { source: string; fileLabel: string; sourceName: string; idFor: (service: string) => string }):
  { ok: true; apps: AppRecord[] } | { ok: false; error: string } {
  if (text.length > MAX_BYTES) return { ok: false, error: 'The file is too large' };
  let doc: unknown;
  try { doc = yaml.load(text, { schema: yaml.JSON_SCHEMA, json: true }); } catch (e) { return { ok: false, error: `The file is not valid YAML: ${e instanceof Error ? e.message.split('\n')[0] : 'parse error'}` }; }
  if (!isObj(doc) || !isObj(doc.services)) return { ok: false, error: 'This is not a compose file (no services)' };
  const apps: AppRecord[] = [];
  for (const [name, svc] of Object.entries(doc.services).slice(0, 40)) {
    if (!isObj(svc)) continue;
    const rec = recordOf(name, svc, opts.source, opts.fileLabel, opts.sourceName);
    if (rec) { rec.id = opts.idFor(name); apps.push(rec); }
  }
  if (apps.length === 0) return { ok: false, error: 'No service of the file names an image' };
  return { ok: true, apps };
}
