/**
 * Community Apps templates carry `docker run` options as free text (ExtraParams, "--cap-add=NET_RAW --user 99:100"). This maps
 * the ones the Docker settings blob can express and reports the rest. The text is data: it is split into words and never
 * run, expanded or passed to a shell.
 */

/** Split on spaces, honouring '...' and "..." (no escapes, no expansion). */
export function splitWords(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = '';
  let has = false;
  for (const ch of text) {
    if (q) { if (ch === q) q = ''; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ''; has = false; continue; }
    cur += ch; has = true;
  }
  if (cur || has) out.push(cur);
  return out;
}

type Fill = Record<string, string | string[]>;
const REPEAT = new Set(['env', 'port', 'volume', 'tmpfs', 'label', 'dns', 'add_host', 'log_opt', 'cap_add', 'cap_drop', 'device', 'security_opt', 'sysctl', 'network_alias']);
const VALUE_FLAGS: Record<string, string> = {
  '--cap-add': 'cap_add', '--cap-drop': 'cap_drop', '--user': 'user', '-u': 'user', '--restart': 'restart', '--memory': 'memory', '-m': 'memory',
  '--tmpfs': 'tmpfs', '--log-driver': 'log_driver', '--log-opt': 'log_opt', '--hostname': 'hostname', '-h': 'hostname', '--stop-timeout': 'stop_timeout',
  '--stop-signal': 'stop_signal', '--dns': 'dns', '--add-host': 'add_host', '--device': 'device', '--security-opt': 'security_opt', '--sysctl': 'sysctl',
  '--pid': 'pid', '--ipc': 'ipc', '--publish': 'port', '-p': 'port', '--volume': 'volume', '-v': 'volume', '--env': 'env', '-e': 'env', '--label': 'label', '-l': 'label',
  '--network': 'network', '--net': 'network', '--workdir': 'workdir', '-w': 'workdir', '--cpus': 'cpus', '--gpus': 'gpus', '--network-alias': 'network_alias',
  '--shm-size': 'shm_size',
};
const BOOL_FLAGS: Record<string, string> = { '--init': 'init', '--read-only': 'read_only', '--privileged': 'privileged', '-t': 'tty', '--tty': 'tty', '-i': 'interactive', '--interactive': 'interactive' };
/** Docker takes sizes such as `1gb`; the settings take one unit letter (`1g`) or bytes. */
const oneUnitLetter = (value: string): string => value.replace(/^(\d+)([kKmMgG])[bB]$/, (_, n: string, u: string) => n + u.toLowerCase());

/** Options that mean nothing for a container made by an app list. */
const IGNORED = new Set(['-d', '--detach', '--rm']);

/** Merge the options of `text` into `fill`; each one that cannot be expressed is named in `notes`. */
export function applyRunFlags(text: string, fill: Fill, notes: string[]): void {
  const words = splitWords(text);
  const put = (key: string, value: string): void => {
    if (REPEAT.has(key)) { const cur = fill[key]; fill[key] = [...(Array.isArray(cur) ? cur : cur ? [cur] : []), value]; } else fill[key] = value;
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? '';
    if (IGNORED.has(w)) continue;
    const eq = w.startsWith('--') ? w.indexOf('=') : -1;
    const flag = eq > 0 ? w.slice(0, eq) : w;
    const inline = eq > 0 ? w.slice(eq + 1) : undefined;
    if (flag in BOOL_FLAGS) { fill[BOOL_FLAGS[flag] as string] = inline === 'false' ? 'false' : 'true'; continue; }
    if (flag in VALUE_FLAGS) {
      let value = inline;
      if (value === undefined) { value = words[i + 1]; i++; }
      if (value === undefined) { notes.push(`Not converted: ${w} (no value)`); continue; }
      const key = VALUE_FLAGS[flag] as string;
      if (key === 'tmpfs' && value.includes(':')) { notes.push(`The options of ${value} were dropped; the settings keep only the folder`); value = value.split(':')[0] as string; }
      if (key === 'shm_size') value = oneUnitLetter(value);
      put(key, value);
      continue;
    }
    // An unknown option, with its value when the next word is not another option.
    const next = words[i + 1];
    const shown = inline === undefined && next !== undefined && !next.startsWith('-') ? `${w} ${next}` : w;
    if (inline === undefined && next !== undefined && !next.startsWith('-')) i++;
    notes.push(`Not converted: ${shown}`);
  }
}
