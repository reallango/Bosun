/**
 * Widget looks: the named ways a widget can draw its main numbers ("tiles", "gauges", ...). A package declares which
 * looks it offers and which one is the default; Bosun adds the choice to the widget's settings dialog and exposes the
 * saved value to conditions as `config.look`. Pure (no I/O).
 */
import { fail, ID_RE, isObj, text, type Validated } from './spec-util';
import {
  loosest, minSizesProblem, readMinSize, readMinSizes, toGridSize, type MinSize,
} from '@/lib/widgets/min-sizes';

/** A grid size in a package manifest's old 24-column units; instances use fine units. */
export type LookSize = MinSize;

/**
 * One look. A look may need a different floor than the widget: `min_size` (or its alternative `min_sizes`) replaces
 * the widget's minimum while that look is selected (bars need less room than tiles), and `default_size` is the size the
 * settings dialog suggests for it. `min_size` and `min_sizes` are mutually exclusive.
 */
export interface WidgetLook { id: string; label: string; min_size?: LookSize; min_sizes?: LookSize[]; default_size?: LookSize }

export interface LooksSpec {
  /** The look used until the person picks another one. */
  default: string;
  options: WidgetLook[];
}

export const MAX_LOOKS = 6;

/** Read a `{w, h}` manifest size (0.5-48 in half steps), or null when it is malformed. */
export function readLookSize(raw: unknown): LookSize | null {
  return readMinSize(raw);
}

function lookSize(raw: unknown, where: string, key: 'min_size' | 'default_size'): Validated<LookSize | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const size = readLookSize(raw);
  if (!size) return fail(`${where}: "${key}" must be {"w": <0.5-48>, "h": <0.5-48>} in half steps`);
  return { ok: true, value: size };
}

function lookSizes(raw: unknown, where: string): Validated<LookSize[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const sizes = readMinSizes(raw);
  if (!sizes) return fail(`${where}: "min_sizes" must list 1-4 {"w": <0.5-48>, "h": <0.5-48>} footprints in half steps`);
  return { ok: true, value: sizes };
}

/** Validate a spec's optional `looks` object. */
export function validateLooks(raw: unknown): Validated<LooksSpec> {
  if (!isObj(raw)) return fail('"looks" must be an object like {"default": "tiles", "options": [...]}');
  if (!Array.isArray(raw.options) || raw.options.length < 1 || raw.options.length > MAX_LOOKS) {
    return fail(`"looks.options" must list 1-${MAX_LOOKS} looks`);
  }
  const options: WidgetLook[] = [];
  for (const o of raw.options as unknown[]) {
    if (!isObj(o) || typeof o.id !== 'string' || !ID_RE.test(o.id)) {
      return fail('"looks.options" entries need an "id" of lowercase letters, digits and underscores');
    }
    if (options.some(x => x.id === o.id)) return fail(`"looks.options": the look "${o.id}" is listed twice`);
    const label = text(o.label, 40);
    if (!label) return fail(`"looks.options": look "${o.id}" needs a label (max 40 characters)`);
    const min = lookSize(o.min_size, `"looks.options" look "${o.id}"`, 'min_size');
    if (!min.ok) return min;
    const mins = lookSizes(o.min_sizes, `"looks.options" look "${o.id}"`);
    if (!mins.ok) return mins;
    if (min.value && mins.value) return fail(`"looks.options" look "${o.id}": "min_size" and "min_sizes" cannot both be set`);
    const dflt = lookSize(o.default_size, `"looks.options" look "${o.id}"`, 'default_size');
    if (!dflt.ok) return dflt;
    const declared = mins.value ?? (min.value ? [min.value] : undefined);
    if (declared) {
      const problem = minSizesProblem(declared, { defaultSize: dflt.value });
      if (problem) return fail(`"looks.options" look "${o.id}": ${problem}`);
    }
    options.push({
      id: o.id, label,
      ...(min.value ? { min_size: min.value } : {}), ...(mins.value ? { min_sizes: mins.value } : {}),
      ...(dflt.value ? { default_size: dflt.value } : {}),
    });
  }
  if (typeof raw.default !== 'string' || !options.some(o => o.id === raw.default)) {
    return fail('"looks.default" must be the id of one of the looks');
  }
  return { ok: true, value: { default: raw.default, options } };
}

/**
 * Why a widget's looks cannot fit its own sizes, or null. A look may change its floor either way: bars need less room
 * than tiles, while a per-core grid needs more. A look may not exceed the widget's `max_size` when it has one, may not
 * list redundant alternatives, and may not suggest a default that reaches none of them.
 */
export function lookSizesProblem(looks: LooksSpec | undefined, _widgetDefault: LookSize, widgetMax?: LookSize | null): string | null {
  for (const look of looks?.options ?? []) {
    const declared = look.min_sizes ?? (look.min_size ? [look.min_size] : undefined);
    if (declared) {
      const problem = minSizesProblem(declared, { max: widgetMax ?? null, defaultSize: look.default_size ?? null });
      if (problem) return `look "${look.id}": ${problem}`;
    }
    if (look.default_size && widgetMax && (look.default_size.w > widgetMax.w || look.default_size.h > widgetMax.h)) {
      return `look "${look.id}": "default_size" cannot be larger than the widget's max_size`;
    }
  }
  return null;
}

/** The same looks with every size converted from manifest units to the fine grid units an instance stores. */
export function looksInGridUnits(looks: LooksSpec | undefined): LooksSpec | undefined {
  if (!looks) return undefined;
  return {
    default: looks.default,
    options: looks.options.map(option => ({
      ...option,
      ...(option.min_size ? { min_size: toGridSize(option.min_size) } : {}),
      ...(option.min_sizes ? { min_sizes: option.min_sizes.map(toGridSize) } : {}),
      ...(option.default_size ? { default_size: toGridSize(option.default_size) } : {}),
    })),
  };
}

/** The look's own alternatives, or null when it does not change the widget's minimum. */
export function lookMinSizes(looks: LooksSpec | undefined, lookId: unknown): LookSize[] | null {
  if (typeof lookId !== 'string') return null;
  const look = looks?.options.find(o => o.id === lookId);
  if (!look) return null;
  return look.min_sizes ?? (look.min_size ? [look.min_size] : null);
}

/** The loosest floor a look asks for, or null when it does not change the widget's minimum. */
export function lookMinSize(looks: LooksSpec | undefined, lookId: unknown): LookSize | null {
  const sizes = lookMinSizes(looks, lookId);
  return sizes ? loosest(sizes) : null;
}

/** The settings field Bosun adds for a widget that declares looks. */
export interface LookConfigField {
  key: string;
  label: string;
  type: 'select';
  options: string[];
  optionLabels: Record<string, string>;
  default: string;
  description: string;
  /** The sizes a look asks for, so the settings dialog can suggest one and the API can enforce the floor. */
  lookSizes?: Record<string, { min?: LookSize; mins?: LookSize[]; default?: LookSize }>;
}

export const LOOK_CONFIG_KEY = 'look';

export function lookConfigField(looks: LooksSpec): LookConfigField {
  const grid = looksInGridUnits(looks)!;
  return {
    key: LOOK_CONFIG_KEY,
    label: 'Look',
    type: 'select',
    options: grid.options.map(o => o.id),
    optionLabels: Object.fromEntries(grid.options.map(o => [o.id, o.label])),
    default: grid.default,
    description: 'How this widget draws its main numbers.',
    ...(grid.options.some(o => o.min_size || o.min_sizes || o.default_size)
      ? {
        lookSizes: Object.fromEntries(grid.options.map(o => {
          const mins = o.min_sizes ?? (o.min_size ? [o.min_size] : undefined);
          return [o.id, {
            ...(mins ? { min: loosest(mins) ?? undefined, mins } : {}),
            ...(o.default_size ? { default: o.default_size } : {}),
          }];
        })),
      }
      : {}),
  };
}

/** The widget's settings with a usable look, so conditions on `config.look` work before anyone saves (and after an option is removed). */
export function withLookDefault(looks: LooksSpec | undefined, config: Record<string, unknown> | undefined): Record<string, unknown> {
  const cfg = config ?? {};
  if (!looks) return cfg;
  const saved = cfg[LOOK_CONFIG_KEY];
  return typeof saved === 'string' && looks.options.some(o => o.id === saved) ? cfg : { ...cfg, [LOOK_CONFIG_KEY]: looks.default };
}
