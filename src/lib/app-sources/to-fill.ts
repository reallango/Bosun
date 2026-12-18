/**
 * AppRecord -> the Docker widget's settings keys (docs/plans/docker-manager.md), in the `{fill, errors, notes, risks}` shape of
 * the `convert` action. Only what a plain `docker create` can express: image, ports, paths, variables, labels, devices, restart,
 * network, privileged and the `docker run` options the settings know. The WebUI link and icon travel as the neutral labels
 * `bosun.webui` and `bosun.icon`; the Docker package turns them into Unraid's own labels only on an Unraid host.
 */
import { applyRunFlags, splitWords } from './run-flags';
import { classifyRisks, sensitivePath } from './risks';
import type { AppRecord, ConvertOptions, FillResult } from './types';

export const WEBUI_LABEL = 'bosun.webui';
export const ICON_LABEL = 'bosun.icon';

/** Labels that carry an app's own metadata to an Unraid host: its template reads them and leaves them on the container.
 *  They are plain Docker labels, so a host that is not Unraid simply keeps them (harmless). */
export const TEMPLATE_URL_LABEL = 'bosun.template.url';
export const SUPPORT_LABEL = 'bosun.support';
export const OVERVIEW_LABEL = 'bosun.overview';
export const CATEGORY_LABEL = 'bosun.category';
export const REGISTRY_LABEL = 'bosun.registry';

const labelPart = (s: string): boolean => /^[A-Za-z0-9_./-]+$/.test(s);
const oneLine = (s: string): string => s.replace(/[\r\n]+/g, ' ').trim();

/** A container name from an app name: letters, digits, `_.-`, lower case, starting with a letter or digit. */
export function containerNameFor(appName: string): string {
  const n = appName.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '').slice(0, 128);
  return n || 'app';
}

const isPort = (s: string): boolean => /^[0-9]{1,5}(-[0-9]{1,5})?$/.test(s);

/** An Unraid appdata share path (`/mnt/user/appdata/x`, `/mnt/cache/appdata/x`, `/mnt/disk1/appdata/x`, `/mnt/<pool>/appdata/x`)
 *  on a host that is not Unraid is the same folder under `/opt/appdata`; other paths are kept as the template wrote them. */
export function hostPathFor(host: string, hostIsUnraid: boolean | undefined): string {
  if (hostIsUnraid) return host;
  const m = /^\/mnt\/(?:user|cache|disk[0-9]+|[A-Za-z0-9_.-]+)\/appdata(?:\/(.*))?$/.exec(host);
  if (!m) return host;
  return m[1] ? `/opt/appdata/${m[1]}` : '/opt/appdata';
}

export function appToFill(app: AppRecord, opts: ConvertOptions = {}): FillResult {
  const fill: FillResult['fill'] = {};
  const notes: string[] = [];
  const errors: string[] = [];
  fill.name = opts.name?.trim() || containerNameFor(app.name);
  fill.image = app.image;

  const net = app.network;
  if (net === 'bridge' || net === 'host' || net === 'none') fill.network = net;
  else if (net) { fill.network = 'bridge'; notes.push(`The app asks for the network "${net}" of the host it was written on; it starts on the default bridge network. Pick another network if it needs one.`); }

  const port: string[] = [];
  const keptPorts: typeof app.ports = [];
  for (const p of app.ports) {
    if (!isPort(p.container.split('/')[0] ?? '')) { notes.push(`Port ${p.container} was skipped (not a port number)`); continue; }
    if (p.host === '') { notes.push(`Port ${p.container} has no host port in the template and was not published`); continue; }
    if (!isPort(p.host)) { notes.push(`Port ${p.container}: "${p.host}" is not a host port and was not published`); continue; }
    port.push(`${p.host}:${p.container}/${p.protocol}`);
    keptPorts.push(p);
  }
  if (port.length) fill.port = port;

  const volume: string[] = [];
  const keptPaths: typeof app.paths = [];
  let unraidPaths = false;
  let movedPaths = false;
  for (const p of app.paths) {
    if (p.host === '') { notes.push(`${p.name || p.container} has no host path and was left out`); continue; }
    if (!p.host.startsWith('/') && /[:\s]/.test(p.host)) { notes.push(`${p.name || p.container}: "${p.host}" is not a path or volume name`); continue; }
    const host = hostPathFor(p.host, opts.hostIsUnraid);
    const risky = sensitivePath(host);
    if (risky && !p.required && !opts.includeRisky) { notes.push(`${p.name || p.container} was left out: it would mount ${risky}. Tick "include elevated options" to keep it.`); continue; }
    if (host !== p.host) movedPaths = true;
    if (host === p.host && /^\/mnt\/(user|cache|disk[0-9]+)\b/.test(host)) unraidPaths = true;
    volume.push(`${host}:${p.container}${p.mode === 'ro' ? ':ro' : ''}`);
    keptPaths.push({ ...p, host, default: p.default === undefined ? undefined : hostPathFor(p.default, opts.hostIsUnraid) });
  }
  if (volume.length) fill.volume = volume;
  if (movedPaths) notes.push('Paths under an Unraid appdata share were moved to /opt/appdata/<app> on this host; change the folder if you prefer another');
  if (unraidPaths && !opts.hostIsUnraid) notes.push('Some paths start with /mnt/user, /mnt/cache or /mnt/disk (Unraid shares). If this host is not Unraid, change them to folders on this host before installing.');

  const env: string[] = [];
  const keptVars: typeof app.variables = [];
  for (const v of app.variables) {
    if (v.value !== '') { env.push(`${v.key}=${v.value}`); keptVars.push(v); }
    else if (v.required) notes.push(`${v.name || v.key} (${v.key}) is required and has no value; fill it in`);
  }
  if (env.length) fill.env = env;

  const labels: string[] = app.labels.filter(l => l.value !== '').map(l => `${l.key}=${l.value}`);
  if (app.webui) labels.push(`${WEBUI_LABEL}=${app.webui}`);
  if (app.icon) labels.push(`${ICON_LABEL}=${app.icon}`);
  // The app's own metadata as neutral labels: the Docker package's Unraid template reads them (Registry, Support,
  // Overview, Category, TemplateURL and the Name/Description/Default of each config row). A non-Unraid host keeps them.
  const meta: Array<[string, string]> = [
    [REGISTRY_LABEL, app.registry ?? ''],
    [SUPPORT_LABEL, app.support],
    [OVERVIEW_LABEL, app.overview],
    [CATEGORY_LABEL, app.categories.join(' ')],
    [TEMPLATE_URL_LABEL, app.templateUrl ?? ''],
  ];
  for (const [key, raw] of meta) {
    const value = oneLine(raw);
    if (value) labels.push(`${key}=${value}`);
  }
  const detailLabels = (prefix: string, name: string, def: string, description: string) => {
    for (const [suffix, raw] of [['name', name], ['default', def], ['desc', description]] as const) {
      const value = oneLine(raw);
      if (value) labels.push(`${prefix}.${suffix}=${value}`);
    }
  };
  // Only the rows the container really gets: a path left out (the Docker socket) or a variable without a value has no row.
  for (const p of keptPorts) {
    const container = p.container.split('/')[0] ?? '';
    if (!isPort(container)) continue;
    detailLabels(`bosun.port.${container}`, p.name, p.default ?? '', p.description);
  }
  for (const p of keptPaths) {
    if (!p.container.startsWith('/') || !labelPart(p.container)) continue;
    detailLabels(`bosun.path.${p.container}`, p.name, p.default ?? '', p.description);
  }
  for (const v of keptVars) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(v.key)) continue;
    detailLabels(`bosun.env.${v.key}`, v.name, v.default ?? '', v.description);
  }
  if (labels.length) fill.label = labels;

  if (app.devices.length) fill.device = app.devices.map(d => d.path);
  if (app.privileged) fill.privileged = 'true';
  fill.restart = app.restart ?? 'unless-stopped';
  for (const n of app.notes ?? []) notes.push(n);

  if (app.extraParams) applyRunFlags(app.extraParams, fill, notes);
  // A network alias only means something on a user-defined network; on the default bridge (or host/none) Docker refuses it.
  const netNow = typeof fill.network === 'string' ? fill.network : '';
  if (fill.network_alias && (netNow === '' || netNow === 'bridge' || netNow === 'host' || netNow === 'none')) {
    const aliases = Array.isArray(fill.network_alias) ? fill.network_alias : [fill.network_alias];
    for (const a of aliases) notes.push(`network alias ${a} needs a user-defined network; it was left out`);
    delete fill.network_alias;
  }
  if (app.postArgs) fill.cmd = splitWords(app.postArgs);

  // The settings blob refuses a repeated key's duplicates silently; keep the list free of exact repeats.
  for (const [k, v] of Object.entries(fill)) if (Array.isArray(v)) fill[k] = Array.from(new Set(v));

  const risks = classifyRisks(fill);
  if (!app.image) errors.push('The app has no image');
  return { fill, errors, notes, risks };
}

/** The settings blob (one `key=value` per line, repeated keys on repeated lines) for a fill: what the create action takes. */
export function fillToSettings(fill: FillResult['fill']): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(fill)) for (const item of Array.isArray(v) ? v : [v]) lines.push(`${k}=${item}`);
  return lines.join('\n') + '\n';
}
