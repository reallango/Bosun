/**
 * The parts of a package's shell view (a `terminal` block) that can be tested without a browser: the id a shell is
 * kept under, the choices its drop-down shows, and the container the view remembers.
 *
 * A terminal action names a `session` prefix; the browser builds one id per (server, target) from it, so the widget's
 * Shell action and its Shell screen reattach to the same live shell.
 */
import { evalCond, fillTemplate, getPath, type Cond } from './spec';

export interface ShellChoice {
  /** What the action's terminal is opened in (the value of its `terminal.ref` field). */
  ref: string;
  label: string;
  detail?: string;
}

/** The fields a `terminal` block reads from its action and from its own spec. */
export interface ShellBlockSpec {
  /** The action's `terminal.ref`: the row field that names the target. */
  ref: string;
  /** The action's `terminal.session`: the prefix of the session id. */
  session: string;
  /** The action's `terminal.refPattern`: only targets the server would accept are offered. */
  refPattern?: string;
  /** A path into the context holding the list (default: the widget's data). */
  path?: string;
  /** A `{template}` over the row for the choice's label (default: the target name). */
  label?: string;
  /** A `{template}` over the row for the line under the label. */
  detail?: string;
  /** Keep only the rows that match (running containers). */
  only?: Cond;
}

/** The one id a shell for this server and target lives under, shared by every way it can be opened. */
export function shellSessionId(prefix: string, serverId: string, ref: string): string {
  return `${prefix}:${serverId}:${ref}`;
}

/** The localStorage key that remembers the last target chosen on this server. */
export function shellLastKey(prefix: string, serverId: string): string {
  return `bosun-shell-last:${prefix}:${serverId}`;
}

/** The entries of the drop-down: the rows (matching `only`) that carry a target name, once each, in data order. */
export function shellChoices(rows: unknown, spec: ShellBlockSpec): ShellChoice[] {
  const out: ShellChoice[] = [];
  const seen = new Set<string>();
  let allowed: RegExp | null = null;
  try { allowed = spec.refPattern ? new RegExp(spec.refPattern) : null; } catch { /* the spec validator refuses a bad pattern */ }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row === null || typeof row !== 'object') continue;
    if (spec.only && !evalCond(spec.only, row)) continue;
    const ref = getPath(row, spec.ref);
    if (typeof ref !== 'string' || !ref || seen.has(ref)) continue;
    if (allowed && !allowed.test(ref)) continue;
    seen.add(ref);
    const label = spec.label ? fillTemplate(spec.label, row) : '';
    const detail = spec.detail ? fillTemplate(spec.detail, row) : '';
    out.push({ ref, label: label || ref, ...(detail ? { detail } : {}) });
  }
  return out;
}

/** The target to show: the one remembered for this server when it is still there, else the first. */
export function pickShellRef(choices: readonly ShellChoice[], remembered: string | null | undefined): string | null {
  if (remembered && choices.some(c => c.ref === remembered)) return remembered;
  return choices[0]?.ref ?? null;
}

type Readable = Pick<Storage, 'getItem'>;
type Writable = Pick<Storage, 'setItem'>;

/** localStorage is a convenience: a browser that refuses it (private mode, a policy) must not break the view. */
export function readRememberedShell(key: string, storage: Readable | null | undefined): string | null {
  try { return storage?.getItem(key) ?? null; } catch { return null; }
}

export function rememberShell(key: string, ref: string, storage: Writable | null | undefined): void {
  try { storage?.setItem(key, ref); } catch { /* remembered only when the browser allows it */ }
}

/** The hidden widget-config key a Docker shell look uses for its chosen target (one per widget instance). */
export const SHELL_TARGET_CONFIG_KEY = 'shell_container';

/** The target saved in a widget's config, or null when it is absent or malformed. */
export function readShellTarget(config: unknown): string | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const value = (config as Record<string, unknown>)[SHELL_TARGET_CONFIG_KEY];
  return typeof value === 'string' && value ? value : null;
}

/** A copy of a widget's config with the chosen target saved under the hidden key. */
export function withShellTarget(config: unknown, ref: string): Record<string, unknown> {
  const base = config && typeof config === 'object' && !Array.isArray(config)
    ? config as Record<string, unknown>
    : {};
  return { ...base, [SHELL_TARGET_CONFIG_KEY]: ref };
}

/** Who may attach to a live session: nobody (free), this view, or another view that must be taken over. */
export type ShellOwnership = 'free' | 'mine' | 'other';

export function shellOwnership(ownerId: string | null | undefined, viewerId: string, live: boolean): ShellOwnership {
  if (!live || !ownerId) return 'free';
  return ownerId === viewerId ? 'mine' : 'other';
}
