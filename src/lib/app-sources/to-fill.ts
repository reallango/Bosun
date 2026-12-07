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

/** A container name from an app name: letters, digits, `_.-`, lower case, starting with a letter or digit. */
export function containerNameFor(appName: string): string {
  const n = appName.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '').slice(0, 128);
  return n || 'app';
}

const isPort = (s: string): boolean => /^[0-9]{1,5}(-[0-9]{1,5})?$/.test(s);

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
  for (const p of app.ports) {
    if (!isPort(p.container.split('/')[0] ?? '')) { notes.push(`Port ${p.container} was skipped (not a port number)`); continue; }
    if (p.host === '') { notes.push(`Port ${p.container} has no host port in the template and was not published`); continue; }
    if (!isPort(p.host)) { notes.push(`Port ${p.container}: "${p.host}" is not a host port and was not published`); continue; }
    port.push(`${p.host}:${p.container}/${p.protocol}`);
  }
  if (port.length) fill.port = port;

  const volume: string[] = [];
  let unraidPaths = false;
  for (const p of app.paths) {
    if (p.host === '') { notes.push(`${p.name || p.container} has no host path and was left out`); continue; }
    if (!p.host.startsWith('/') && /[:\s]/.test(p.host)) { notes.push(`${p.name || p.container}: "${p.host}" is not a path or volume name`); continue; }
    const risky = sensitivePath(p.host);
    if (risky && !p.required && !opts.includeRisky) { notes.push(`${p.name || p.container} was left out: it would mount ${risky}. Tick "include elevated options" to keep it.`); continue; }
    if (/^\/mnt\/(user|cache|disk[0-9]+)\b/.test(p.host)) unraidPaths = true;
    volume.push(`${p.host}:${p.container}${p.mode === 'ro' ? ':ro' : ''}`);
  }
  if (volume.length) fill.volume = volume;
  if (unraidPaths && !opts.hostIsUnraid) notes.push('Some paths start with /mnt/user, /mnt/cache or /mnt/disk (Unraid shares). If this host is not Unraid, change them to folders on this host before installing.');

  const env: string[] = [];
  for (const v of app.variables) {
    if (v.value !== '') env.push(`${v.key}=${v.value}`);
    else if (v.required) notes.push(`${v.name || v.key} (${v.key}) is required and has no value; fill it in`);
  }
  if (env.length) fill.env = env;

  const labels: string[] = app.labels.filter(l => l.value !== '').map(l => `${l.key}=${l.value}`);
  if (app.webui) labels.push(`${WEBUI_LABEL}=${app.webui}`);
  if (app.icon) labels.push(`${ICON_LABEL}=${app.icon}`);
  if (labels.length) fill.label = labels;

  if (app.devices.length) fill.device = app.devices.map(d => d.path);
  if (app.privileged) fill.privileged = 'true';
  fill.restart = app.restart ?? 'unless-stopped';
  for (const n of app.notes ?? []) notes.push(n);

  if (app.extraParams) applyRunFlags(app.extraParams, fill, notes);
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
