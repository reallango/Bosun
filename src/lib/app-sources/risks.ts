/**
 * The same classification the Docker package's scripts apply (docs/plans/docker-manager.md, "A setting is risky when ..."),
 * so the picker can say what an app needs before anything is sent. The scripts still decide: a mistake here can only make
 * the preview wrong, never let a risky container through.
 */
import type { Risk } from './types';

const DEFAULT_CAPS = new Set(['CHOWN', 'DAC_OVERRIDE', 'FSETID', 'FOWNER', 'MKNOD', 'NET_RAW', 'SETGID', 'SETUID', 'SETFCAP', 'SETPCAP', 'NET_BIND_SERVICE', 'SYS_CHROOT', 'KILL', 'AUDIT_WRITE']);
const SENSITIVE_DIRS = ['/etc', '/root', '/proc', '/sys', '/dev', '/boot', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/run', '/var/run', '/var/lib/docker', '/var/lib/containerd', '/var/lib/kubelet', '/var/spool/cron'];

export function capRisky(cap: string): boolean {
  let c = cap.toUpperCase();
  if (c.startsWith('CAP_')) c = c.slice(4);
  return !DEFAULT_CAPS.has(c);
}

export function secoptRisky(opt: string): boolean {
  const o = opt.toLowerCase();
  const m = /^([^=:]+)[=:]?(.*)$/.exec(o);
  const k = m?.[1] ?? o;
  const v = m?.[2] ?? '';
  switch (k) {
    case 'seccomp': return !(v === '' || v === 'default');
    case 'apparmor': case 'systempaths': return v === 'unconfined';
    case 'label': return v === 'disable';
    case 'no-new-privileges': return ['false', '0', 'no'].includes(v);
    default: return true;
  }
}

/** A host path after resolving . and .. in its text. */
function normalise(p: string): string[] {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { out.pop(); continue; }
    out.push(part);
  }
  return out;
}

/** Why a bind-mount source is sensitive, or '' when it is not. A volume name (no leading slash) never is. */
export function sensitivePath(source: string): string {
  if (!source.startsWith('/')) return '';
  const parts = normalise(source);
  if (parts.length === 0) return 'the whole host filesystem';
  const last = (parts[parts.length - 1] ?? '').toLowerCase();
  if (/(docker|containerd|crio|podman)\.sock$/.test(last)) return /docker\.sock$/.test(last) ? 'the Docker socket' : `the container runtime socket ${source}`;
  const full = '/' + parts.join('/');
  for (const d of SENSITIVE_DIRS) {
    // The folder itself, anything inside it, or a folder that contains it (mounting /var exposes /var/run/docker.sock).
    if (full === d || full.startsWith(d + '/') || d.startsWith(full + '/')) return `the host folder ${source}`;
  }
  if (/^\/home\/[^/]+\/\.ssh(\/|$)/.test(full)) return `SSH keys (${source})`;
  return '';
}

/** The risks of a settings fill (the keys of the settings table), in the order they are checked. */
export function classifyRisks(fill: Record<string, string | string[]>): Risk[] {
  const risks: Risk[] = [];
  const list = (k: string): string[] => { const v = fill[k]; return Array.isArray(v) ? v : v ? [v] : []; };
  if (fill.privileged === 'true') risks.push({ kind: 'privileged', text: 'runs privileged (full access to the host)' });
  if (fill.network === 'host') risks.push({ kind: 'host_network', text: 'uses the host network (no network isolation)' });
  if (fill.pid === 'host') risks.push({ kind: 'host_pid', text: 'sees every process on the host' });
  if (fill.ipc === 'host') risks.push({ kind: 'host_ipc', text: 'shares the host IPC namespace' });
  for (const c of list('cap_add')) if (capRisky(c)) risks.push({ kind: 'capability', text: `adds the ${c.toUpperCase()} capability` });
  for (const d of list('device')) risks.push({ kind: 'device', text: `gets the host device ${d.split(':')[0]}` });
  for (const s of list('security_opt')) if (secoptRisky(s)) risks.push({ kind: 'security_opt', text: `weakens isolation (${s})` });
  for (const s of list('sysctl')) risks.push({ kind: 'sysctl', text: `changes a kernel setting (${s})` });
  for (const v of list('volume')) {
    const src = v.split(':')[0] ?? '';
    const why = sensitivePath(src);
    if (why) risks.push({ kind: /Docker socket|runtime socket/.test(why) ? 'docker_socket' : 'host_path', text: `mounts ${why}` });
  }
  return risks;
}
