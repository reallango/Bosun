import io, sys

p = 'src/lib/widgets/runtime/spec.ts'
s = io.open(p, encoding='utf-8').read()


def sub(old, new, label):
    global s
    if old not in s:
        print('MISSING:', label)
        sys.exit(1)
    s = s.replace(old, new, 1)
    print('ok:', label)


sub("""/** Level 34: the generic ownership scan a package offers.""",
    """/**
 * Level 36: the camera a widget offers. One read-only package script (`script`) writes frames for as long as Bosun keeps
 * the stream open; core passes it `interval_ms` and `count` (0 = until stopped) on top of `args`, which come only from
 * the widget's stored settings. `permission` guards every way in (the live view, the newest picture, the history and the
 * MCP picture tool). `when` decides per instance whether the camera is offered at all, and `record` when Bosun takes
 * pictures into its own history. `status` names a dataset whose answer is returned with the picture over MCP.
 */
export interface CameraSpec {
  script: string;
  args?: Record<string, string>;
  permission: string;
  when?: Cond;
  record?: {
    when?: Cond;
    /** Seconds between two pictures; a number or a `config.`/`data.` path. Clamped 2-300. */
    everySec?: number | string;
    /** At most one kept picture per this many seconds; a number or a path. Clamped 10-3600. */
    keepEverySec?: number | string;
    /** Kept days; a number or a path. Clamped 1-90. */
    keepDays?: number | string;
    /** The most disk the history may use, in MB; a number or a path. Clamped 10-5000. */
    maxMb?: number | string;
  };
  status?: string;
}

/** Level 34: the generic ownership scan a package offers.""",
    'camera type')

sub("""  guard?: GuardSpec;
}""",
    """  guard?: GuardSpec;
  /** Level 36: the camera this widget offers (its stream, its permission and when Bosnet records pictures). */
  camera?: CameraSpec;
}""",
    'widgetspec field')

sub("""export function validateWidgetSpec(raw: unknown, ownPermissions: readonly string[], packageId?: string, credentialKinds: readonly string[] = []): Validated<WidgetSpec> {""",
    """/**
 * Level 36: the camera a widget offers. Every parameter of its script must come from the widget's settings (`args`) or
 * from the script's own default, except `interval_ms` and `count`, which core always supplies (a package cannot make
 * Bosun ask for something a caller sent). `permission` must be one of the package's own permissions, and `status` must
 * name one of the widget's datasets.
 */
function validateCamera(
  raw: unknown, own: ReadonlySet<string>, scripts: Record<string, ScriptSpec>, datasets: Record<string, unknown>,
): Validated<CameraSpec> {
  if (!isObj(raw)) return fail('"camera" must be an object (see "Camera" in the widget documentation)');
  if (typeof raw.script !== 'string' || !(raw.script in scripts)) return fail('camera.script must name one of the package scripts');
  const script = scripts[raw.script];
  let args: Record<string, string> | undefined;
  if (raw.args !== undefined) {
    if (!isObj(raw.args) || Object.keys(raw.args).length > 16) return fail('camera.args must map up to 16 script parameters to settings');
    args = {};
    for (const [name, path] of Object.entries(raw.args)) {
      if (!Object.prototype.hasOwnProperty.call(script.params, name)) return fail(`the camera script "${raw.script}" has no parameter "${name}"`);
      if (name === 'interval_ms' || name === 'count') return fail(`camera.args may not set "${name}": Bosun always supplies it`);
      if (typeof path !== 'string' || !path.startsWith('config.') || !FIELD_RE.test(path)) return fail(`camera.args.${name} must be a setting such as "config.url"`);
      args[name] = path;
    }
  }
  const missing = Object.entries(script.params).find(([name, p]) => p.default === undefined && !(args && name in args) && name !== 'interval_ms' && name !== 'count');
  if (missing) return fail(`the camera script "${raw.script}" must take "${missing[0]}" from camera.args or declare a default (Bosun supplies only interval_ms and count)`);
  if (typeof raw.permission !== 'string' || !own.has(raw.permission)) return fail('camera.permission must be one of the permissions this package declares');
  let when: Cond | undefined;
  if (raw.when !== undefined) {
    const c = cond(raw.when, 'camera "when"');
    if (!c.ok) return c;
    when = c.value;
  }
  let record: CameraSpec['record'];
  if (raw.record !== undefined) {
    if (!isObj(raw.record)) return fail('camera.record must be an object');
    for (const key of Object.keys(raw.record)) {
      if (!['when', 'everySec', 'keepEverySec', 'keepDays', 'maxMb'].includes(key)) {
        return fail(`camera.record: "${key}" is not a recording setting (when, everySec, keepEverySec, keepDays, maxMb)`);
      }
    }
    let rwhen: Cond | undefined;
    if (raw.record.when !== undefined) {
      const c = cond(raw.record.when, 'camera.record "when"');
      if (!c.ok) return c;
      rwhen = c.value;
    }
    const number = (key: 'everySec' | 'keepEverySec' | 'keepDays' | 'maxMb'): number | string | undefined => {
      const v = raw.record[key];
      if (v === undefined) return undefined;
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string' && /^(config|data)[.]/.test(v) && FIELD_RE.test(v)) return v;
      throw new Error(`camera.record.${key} must be a number or a "config."/"data." path`);
    };
    let values: Record<string, number | string | undefined>;
    try {
      values = { everySec: number('everySec'), keepEverySec: number('keepEverySec'), keepDays: number('keepDays'), maxMb: number('maxMb') };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    const given: Record<string, number | string> = {};
    for (const [k, v] of Object.entries(values)) if (v !== undefined) given[k] = v;
    record = { ...(rwhen ? { when: rwhen } : {}), ...given };
  }
  let status: string | undefined;
  if (raw.status !== undefined) {
    if (typeof raw.status !== 'string' || !(raw.status in datasets)) return fail('camera.status must name one of the widget datasets');
    status = raw.status;
  }
  return {
    ok: true,
    value: {
      script: raw.script, ...(args ? { args } : {}), permission: raw.permission,
      ...(when ? { when } : {}), ...(record ? { record } : {}), ...(status ? { status } : {}),
    },
  };
}

export function validateWidgetSpec(raw: unknown, ownPermissions: readonly string[], packageId?: string, credentialKinds: readonly string[] = []): Validated<WidgetSpec> {""",
    'validateCamera')

sub("""    for (const k of ['scripts', 'state', 'lookups', 'datasets', 'screens', 'menu', 'guard'] as const) if (raw[k] !== undefined) return fail(`"${k}" needs spec version 2`);""",
    """    for (const k of ['scripts', 'state', 'lookups', 'datasets', 'screens', 'menu', 'guard', 'camera'] as const) if (raw[k] !== undefined) return fail(`"${k}" needs spec version 2`);""",
    'v2 key list')

sub("""  let guard: GuardSpec | undefined;
  if (raw.guard !== undefined) {
    const g = validateGuard(raw.guard, scripts.value);
    if (!g.ok) return g;
    guard = g.value;
  }""",
    """  let guard: GuardSpec | undefined;
  if (raw.guard !== undefined) {
    const g = validateGuard(raw.guard, scripts.value);
    if (!g.ok) return g;
    guard = g.value;
  }
  let camera: CameraSpec | undefined;
  if (raw.camera !== undefined) {
    const c = validateCamera(raw.camera, own, scripts.value, datasets.value);
    if (!c.ok) return c;
    camera = c.value;
  }""",
    'camera call')

sub("""      ...(guard ? { guard } : {}),""",
    """      ...(guard ? { guard } : {}),
      ...(camera ? { camera } : {}),""",
    'camera in value')

io.open(p, 'w', encoding='utf-8').write(s)
print('written')
