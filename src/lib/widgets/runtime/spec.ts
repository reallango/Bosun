/**
 * The declarative widget spec: what a widget package's `spec` may contain, and how it is validated.
 *
 * A spec describes where a widget's data comes from, how it is shown, and which actions it offers.
 * It is data, not code: there is no scripting, only fixed building blocks. The parts that touch a host
 * are the commands in `data` and `actions`; those are written by the package author, reviewed by the
 * admin who installs the package, and run with the parameter rules below:
 *
 *  - an action's command may only use `{{name}}` placeholders for parameters the action declares;
 *  - every parameter has a strict type (a string must carry an anchored pattern or a fixed list of values);
 *  - Bosun quotes each value as one shell word itself, so authors must not quote placeholders;
 *  - each action names a permission the package declares, so nothing runs without an explicit grant
 *    (a `power` action is the exception: its permission is fixed by Bosun to `power.restart`/`power.shutdown`).
 *
 * Pure (no I/O) so it can be used from the routes, the browser and the tests.
 */

import { cond, condScoped, fail, FIELD_RE, ID_RE, PARAM_RE, intIn, isObj, scalar, text, validateParam, type Obj, type Validated } from './spec-util';
export type { Validated } from './spec-util';
import { validateDatasets, validateMenu, validateScreens, type DatasetSpec, type MenuEntry, type ScreenSpec } from './spec-screens';
import { validateResourceFields, validateTarget, type ResourceFields, type ResourceTarget } from './resources';
import { validateHideBelow, validateHideBelowHeight, validateInline, type InlineActions, type WidgetSize } from './size';
export type { WidgetSize } from './size';
import { validateLooks, type LooksSpec } from './looks';
export type { LooksSpec, WidgetLook } from './looks';
import { validateTrend, type TrendSpec } from './trends';
export type { TrendSpec, TrendWindow } from './trends';
import { validateDensity, type Density } from './sizing';
import { validateExpand, type ExpandSpec } from './expand';
export type { Density } from './sizing';
import { STAT_TONES, secretSettingKeys, validateLayout, validateLookups, validateScripts, validateState, validateVariants, type ActionVariant, type Block, type LookupSpec, type ScriptSpec, type StateSpec, type StatTone } from './spec-v2';
export type { ActionVariant, Block, LookupSpec, ScriptSpec, StateSpec } from './spec-v2';
import { validateSchedules, type ScheduleSpec } from './spec-schedules';
export type { ScheduleNotify, ScheduleOptions, ScheduleRun, ScheduleSpec, ScheduleTarget } from './spec-schedules';
import { validateReachability, type ReachabilitySpec } from './spec-reachability';
export type { ReachabilitySpec, ReachabilityTarget } from './spec-reachability';
import type { PowerAction } from '@/lib/ssh/power';
import { mergeCommands, hasCommandFields, withoutCommandFields, actionCommandFields, scriptFileFor, commandFor as commandForPlatform, type ActionCommandAliases, type CommandFields } from './legacy-keys';
import { isPlatformId, quotingDialect, scriptExtensionFor } from './platform-ids';

export const SPEC_VERSION = 1;
/** Versions the validators accept. Version 2 adds scripts, state, lookups, script actions and layout views (spec-v2.ts). */
export const SPEC_VERSIONS = [1, 2] as const;
export const SNAPSHOT_SECTIONS = ['cpu_memory', 'disks', 'disk_io', 'gpus', 'system', 'net_rates', 'network', 'network_headline', 'services', 'metrics'] as const;
export const ICONS = ['play', 'square', 'rotate-cw', 'scroll-text', 'trash-2', 'download', 'upload', 'power', 'refresh-cw', 'terminal-square', 'pause', 'info', 'pencil', 'plus', 'copy', 'settings', 'external-link', 'layers'] as const;
export const DOT_COLORS = ['green', 'amber', 'red', 'gray', 'blue'] as const;
export const FORMATS = ['text', 'bytes', 'rate', 'percent', 'badge', 'bar', 'duration', 'mb', 'temp', 'ago', 'until', 'yesno'] as const;
export const PARSERS = ['json', 'jsonlines', 'lines', 'text'] as const;

export type RunAs = 'service' | 'shell';

export interface Cond {
  /** The value to test: a dotted path into the row (version 1) or into the context (`state.x`, `config.x`, `lookups.x`, ...). */
  field?: string;
  equals?: string | number | boolean;
  notEquals?: string | number | boolean;
  in?: (string | number | boolean)[];
  exists?: boolean;
  /** Version 2: numeric comparisons. */
  gt?: number;
  gte?: number;
  lt?: number;
  lte?: number;
  /** Version 2: true when the version at `field` is newer than the version at this path (both x.y.z). */
  newerThan?: string;
  /** Version 2: combinations of conditions. */
  all?: Cond[];
  any?: Cond[];
  not?: Cond;
  /**
   * Level 11: test the number of items of a list instead of one value. The list is at `count.path` (default: `field`);
   * `count.where` counts only the rows matching it. The comparisons (`equals`, `gt`, `gte`, `lt`, `lte`, ...) then
   * read that number, so `{ "count": { "path": "data.mounts" }, "equals": 1 }` is "exactly one mount".
   */
  count?: CondCount;
}

/** The list a condition counts, and an optional filter over its rows. */
export interface CondCount {
  /** A dotted path to the list (default: the condition's `field`). */
  path?: string;
  /** Count only the rows matching this condition (read against each row). */
  where?: Cond;
}

/** Keep the rows whose `field` equals the widget setting `config` (an instance setting from the widget's config_schema); `all` is the setting value that keeps every row. */
export interface ConfigFilter { field: string; config: string; all?: string; default?: string }

/** When the collected data matches `when`, the widget shows `message` (a `{field}` template over that data) instead of rows. */
export interface Unavailable { when: Cond; message: string }

interface DataCommon {
  filter?: ConfigFilter[]; unavailable?: Unavailable;
  /**
   * Level 20: run this collector only while the condition holds. It is evaluated per widget instance against
   * `{ config, server }`; when it is false the poller runs nothing on the host and stores a "not collected" result.
   */
  when?: Cond;
  /** Row fields naming each row's container/stack: someone holding the data permission only for some stacks or containers sees only those rows. */
  resources?: ResourceFields;
}

export type DataSpec =
  | ({ source: 'snapshot'; section: string; also?: string[]; server?: boolean; path?: string; map?: Record<string, string>; permission: string } & DataCommon)
  | ({
      /** Version 2: `script` names a package script that produces the data instead of an inline `command` (then empty); `args` gives its parameters from instance settings, `cacheSecFrom` takes the interval from one. */
      source: 'command'; as: RunAs; command: string; script?: string; args?: Record<string, string>; cacheSecFrom?: string; initialDelaySec?: number; commands?: Record<string, string>; parse: (typeof PARSERS)[number];
      /** Level 30: a larger stdout cap for a dataset that must carry many rows (1-8192 KiB; default 256 KiB). */
      maxOutputKb?: number;
      path?: string; map?: Record<string, string>; cacheSec: number; timeoutSec: number; permission: string;
    } & DataCommon);

/** How a validated value is transformed before a script receives it. `sha512-crypt` turns a password into its `$6$` hash. */
export const PARAM_HASHES = ['sha512-crypt'] as const;
export type ParamHash = (typeof PARAM_HASHES)[number];

/**
 * A string parameter's format rule: one regex, or a map from a platform id (`windows`, `linux`), a transport family
 * (`posix`, `powershell`) or `default` to a regex. The runtime looks a map up by exact platform id, then family, then
 * `default` (level 33).
 */
export type ParamPattern = string | Record<string, string>;

export type ParamSpec =
  | { type: 'string'; pattern?: ParamPattern; values?: string[]; maxLength: number; from?: string; default?: string; description?: string; hash?: ParamHash; allowControl?: boolean }
  | { type: 'number'; min: number; max: number; integer: boolean; from?: string; default?: number; description?: string }
  | { type: 'boolean'; from?: string; default?: boolean; description?: string }
  /** Several lines of text (a settings blob, a compose file) for script actions; newlines are allowed, every other control character is not. */
  | { type: 'text'; maxLength: number; maxLines: number; linePattern?: string; from?: string; default?: string; description?: string; hash?: ParamHash };

export interface ActionSpec extends ActionCommandAliases {
  id: string;
  label: string;
  description?: string;
  icon?: (typeof ICONS)[number];
  permission: string;
  /**
   * `command` runs a command on the host; `terminal` opens an interactive terminal running a command of the package (see `terminal`);
   * `script` (version 2) runs the first of `variants` whose condition holds; `power` (level 19) runs Bosun's built-in
   * server restart/shutdown; `screen` opens one of the widget's screens; `display` (level 21; level 22 for a snapshot provider) runs a script that prints
   * a remote display's endpoint, which core opens in a console page and exposes to MCP; `download`/`upload` (level 30)
   * stream bytes between the HTTP body and the script over the SSH channel (see `stream`).
   */
  kind: 'command' | 'terminal' | 'script' | 'screen' | 'power' | 'display' | 'download' | 'upload';
  /** Stream actions only: the script that moves the bytes and its limits. */
  stream?: StreamSpec;
  /**
   * Level 35: the action destroys work in progress (an install, a long render), so Bosun asks the busy guard of every
   * enabled widget instance on the server first and refuses while one says the host is busy (or cannot tell).
   */
  disruptive?: boolean;
  /**
   * Display actions only: the package script that prints the endpoint (`protocol=vnc`, `host=`, `port=`, optional
   * `password=`). A `snapshot` provider (level 22) also names the scripts that return a frame and send input; the
   * endpoint's own `protocol=snapshot` selects it, so one action can serve VNC on one platform and snapshot on another.
   */
  display?: { script: string; type?: 'vnc' | 'snapshot'; screenshot?: string; input?: string };
  /** A `screen` action opens this screen of the widget with the row it was clicked on as its context (it runs nothing). */
  screen?: string;
  /** A `power` action: which built-in server power operation the button runs. Its permission is fixed by Bosun. */
  power?: PowerAction;
  /** Script actions only. */
  variants?: ActionVariant[];
  /**
   * `registry`: the action runs inside Bosun against a registry (the "Test login" check) instead of a host script.
   * It needs `kind: "script"` and its parameters, and has no variants.
   */
  runtime?: 'registry';
  /**
   * Script actions only: where a successful run saves its JSON output. `data` replaces the widget's stored data (a
   * "check now" action). `config` (level 20) writes the fields `configMap` names into the settings of the widget
   * instance the action ran from.
   */
  stores?: 'data' | 'config';
  /** With `stores: "config"`: settings key path -> field of the script's JSON output (for example `{ "vm.scanned_at": "scanned_at" }`). */
  configMap?: Record<string, string>;
  /** Script actions only: run as a long-running job (answers 202; progress and result through the job endpoint). */
  job?: boolean;
  /**
   * Terminal actions only. `ref` is the row field that names what to open a terminal in (for example a container),
   * `refPattern` an anchored pattern the name must match, `command` the one command the terminal runs with `{{ref}}` in
   * its place (reviewed at install), and `check` (version 2) a package script, with a `ref` parameter, that API keys
   * must pass first: it may refuse (ERROR:) and may pin the target by printing `REF <exact name>`. `session` (level 18)
   * is the prefix of the id the browser keeps the live shell under, so the action's button and a `terminal` block that
   * opens the same target reattach to one session.
   */
  terminal?: { ref: string; refPattern: string; command: string; check?: string; session?: string };
  as: RunAs;
  command: string;
  /** Level 26: the command per platform id; `command` and the old Windows field stay as aliases. */
  commands?: Record<string, string>;
  params: Record<string, ParamSpec>;
  timeoutSec: number;
  when?: Cond;
  /**
   * Set by `publicSpec`, never by a package: the action has no implementation for this host, so the browser shows it
   * disabled with this message instead of letting it fail at click time. Evaluated against the view context.
   */
  unavailable?: Unavailable;
  /** `requireText`: a template (`{name}`) the person must type to confirm (for deleting something). */
  confirm?: { title: string; text?: string; destructive: boolean; requireText?: string };
  result: 'toast' | 'text' | 'none';
  after: 'refresh' | 'none';
  /** Datasets of this package whose cached results this action makes stale; dropped after it succeeds (level 19). */
  invalidates?: string[];
  /** A synchronous script action to run after this one succeeds, over a new connection (level 24). */
  followUp?: string;
  /**
   * Level 32: one more package script run after this action succeeded, as the service account. Its values come from
   * the widget's stored settings (never from the request) and from the destination paths the action reported in its
   * `touched` result array. A post failure is a warning on a successful action, never a failed write.
   */
  post?: PostSpec;
  /** The parameter that names the stack or container this action acts on (grants limited to one are checked against it). */
  target?: ResourceTarget;
  /**
   * Level 34: the action may run in "own" mode. A caller that does not hold `permission` but does hold
   * `own.permission` runs it with `BOSUN_OWN_PRINCIPAL` set to the caller's own id; the package's scripts then restrict
   * it to the objects that carry the caller's own labels (see `docs/docker-own-resources.md`). The label prefix and the
   * identity format are core concepts, not Docker ones.
   */
  own?: { permission: string; unavailable?: string };
  /** Level 34: pass the caller's id and instance label to this script for stamping, even when it does not run in own mode. */
  stamp?: boolean;
  /**
   * Level 34: this action clears the ownership suggestion on one `owned_objects` row (`rowParam` names the parameter that
   * carries the row id). Core writes the row; no host script runs, so the package script is only there for validation.
   */
  dismiss?: { rowParam: string };
}

/** The action-level post step (level 32). */
export interface PostSpec {
  /** A package script; it must run as the service account (`as: "service"`). */
  script: string;
  as: 'service';
  /** Settings keys copied into the script's parameters of the same name, read server-side from the widget instance. */
  settings: string[];
  /**
   * Run only when this condition holds, evaluated against `{ config: <the resolved settings>, server }` (the server row
   * includes `os_type`, so a package can make a preset apply on one host type only). Missing settings take the post
   * script parameter's default, so an older widget instance picks up the package's default without a migration.
   * The script's `jail` parameter is the widget's stored `jail` setting when it has one, otherwise the action's own
   * validated `jail` argument: a request cannot widen the boundary of the post step.
   */
  when?: Cond;
}

/** One labelled value. `bar` (a template that gives 0-100) draws a gauge under it; `when` hides it for data it does not match. */
/** `hideBelow` (on any part that has it): hidden while the widget is smaller than that size class (see size.ts). */
/** `trend` (version 7) draws a small line of the metric's recent history under the value. */
export interface FieldSpec { label: string; value: string; format: (typeof FORMATS)[number]; bar?: string; trend?: TrendSpec; tone?: StatTone | Partial<Record<StatTone, Cond>>; emphasis?: 'muted'; when?: Cond; hideBelow?: WidgetSize; hideBelowHeight?: WidgetSize }

/**
 * Level 36: a small picture in a list row or a table column. `action` is one of the widget's `download` stream actions
 * whose `stream.type` is an image type, and `params` fills that action's parameters from the row (templates such as
 * `{path}`). The browser loads it lazily through the same permission check as the action; a picture that fails to load
 * draws nothing, and no external URL is ever used.
 */
export interface ImageRef { action: string; params: Record<string, string>; when?: Cond }

/**
 * One column of a table view. `sort` names a raw row field to sort by (the value shown may be formatted). A `badge`
 * column can map the text it shows to a tone: `"tones": { "available": "warning", "up to date": "success" }`.
 */
export interface TableColumn { title: string; value: string; format: (typeof FORMATS)[number]; hideBelow?: WidgetSize; sort?: string; tones?: Record<string, StatTone>; image?: ImageRef }

/**
 * A table view that also reads another list of the context (usually a screen dataset, `datasets.updates`). Each base row
 * gets the first row of that list whose `on` fields equal its own, under the name `as`, so columns, `when` conditions,
 * filters, sorts and action parameters can read `{as.field}`. A base row without a match keeps its own fields only.
 *
 * `on` maps a field of the base row to a field of the other list: `{ "name": "container" }` matches a container row
 * whose `name` equals the update row's `container`.
 */
export interface ViewJoin { path: string; on: Record<string, string>; as: string }

export interface ViewSpec {
  type: 'list' | 'table' | 'text' | 'fields' | 'chart' | 'layout';
  /** A layout view (version 2): sections, forms, buttons and the other views as blocks. */
  blocks?: Block[];
  /** A chart view: the history of tracked metrics, drawn as lines. `metrics` are the ones shown until a person picks others. */
  chart?: { metrics: string[] };
  /** A fields view: the labelled values (gauges, key and value pairs) of one data object. */
  fields?: FieldSpec[];
  empty?: string;
  summary?: { label: string; where?: Cond; hideBelow?: WidgetSize }[];
  filter?: { fields: string[]; placeholder?: string; hideBelow?: WidgetSize };
  toggles?: { key: string; label: string; default: boolean; hideWhen: Cond; hideBelow?: WidgetSize }[];
  /**
   * `inline`: how many row actions show as buttons per size class (the rest go into the row's "more" menu); `subtitleHideBelow` hides the subtitle on small widgets.
   * `icon` (level 30) is a template that resolves to an http(s) image URL, drawn before the title; `link` (level 30) is an
   * external link button in the row, rendered only when its resolved URL is http(s).
   */
  row?: { dot?: { field: string; colors: Record<string, (typeof DOT_COLORS)[number]> }; title: string; subtitle?: string; badge?: string; badgeTitle?: string; icon?: string; link?: { url: string; label: string }; image?: ImageRef; actions: string[]; fields?: FieldSpec[]; inline?: InlineActions; subtitleHideBelow?: WidgetSize };
  columns?: TableColumn[];
  /** A table can read a second list of the context and add its matching row to each base row (level 19). */
  join?: ViewJoin;
  rowActions?: string[];
  /** A table starts sorted by this column (which must have `sort`) in this direction. */
  defaultSort?: { column: string; dir: 'asc' | 'desc' };
  /** A table: clicking a row (or pressing Enter on it) opens this screen in a side sheet, with the row as its context. */
  open?: string;
  /** A table on a page: these row actions can run on several selected rows at once, with one confirmation. */
  bulk?: string[];
  /** A table (level 27): a row with its own list (at `path`) gets an expander that shows that list under it, in a scrollable box. */
  expand?: ExpandSpec;
  text?: string;
}

export const METRIC_AGGS = ['count', 'sum', 'avg', 'min', 'max', 'first'] as const;

/**
 * A statistic the widget tracks over time (kept as history on the server). Without `from` it names a metric the
 * built-in collectors already produce (`cpu.usage`, `gpu*.util`; `*` matches a number) and only sets how long its
 * history is kept. With `from` the metric is computed from the widget's data on every collection, and its name
 * must start with the package id (`mypkg.running`). A retention left out uses the global setting.
 */
export interface MetricSpec {
  name: string;
  label?: string;
  unit?: string;
  rawHours?: number;
  rollup5mDays?: number;
  rollup1hDays?: number;
  from?: { field?: string; path?: string; agg: (typeof METRIC_AGGS)[number]; where?: Cond };
}

export interface WidgetSpec {
  version: number;
  data: DataSpec;
  view: ViewSpec;
  actions: ActionSpec[];
  metrics?: MetricSpec[];
  /** The named looks this widget offers (its settings dialog gets a "Look" choice; conditions read `config.look`). */
  looks?: LooksSpec;
  /** Widget-level density of stat tiles and gauges; a short widget still switches to compact by itself. */
  density?: Density;
  /** Version 2: host scripts of the package, the widget's state probe and its external lookups (see spec-v2.ts). */
  scripts?: Record<string, ScriptSpec>;
  state?: StateSpec;
  lookups?: Record<string, LookupSpec>;
  /** Version 2: read-only scripts a screen loads, the screens (dialogs and pages) and the entries of the widget's menu that open them (see spec-screens.ts). */
  datasets?: Record<string, DatasetSpec>;
  screens?: Record<string, ScreenSpec>;
  menu?: MenuEntry[];
  /** Version 2: how this widget manages Compose stacks, for importing stacks from other tools (see StacksSpec). */
  stacks?: StacksSpec;
  /** Version 2: software this widget can install on a host, offered under "Set up this server" (see SetupSpec). */
  setup?: SetupSpec;
  /** Version 2: runs this widget offers under Settings → Schedules (see spec-schedules.ts). */
  schedules?: ScheduleSpec[];
  /** Version 2: a URL check and the container actions that keep the container running only while it answers. */
  reachability?: ReachabilitySpec;
  /** Level 34: a read-only scan script the poller runs so core can report which objects a package owns (see ownership). */
  ownership?: OwnershipSpec;
  /** Level 35: a read-only check that tells core whether the host is busy, so a disruptive action can be refused. */
  guard?: GuardSpec;
  /** Level 36: the camera this widget offers (its stream, its permission and when Bosun records pictures). */
  camera?: CameraSpec;
}

/**
 * Level 35: the "busy guard" a widget offers. `script` is read-only, takes every parameter from `args` (a
 * `config.<path>` setting) or its own default, and prints one JSON object `{ "busy": true|false|null, "reason": "...",
 * "label": "..." }`. `when` decides per widget instance whether the guard applies to this server; `timeoutSec` caps one
 * run. Anything but a clear `busy: true` or `busy: false` (no output, bad JSON, a non-zero exit, a timeout, a lost
 * connection) is UNKNOWN, which also blocks.
 */
export interface GuardSpec {
  script: string;
  args?: Record<string, string>;
  when?: Cond;
  timeoutSec?: number;
}

/**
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

/**
 * Level 34: the generic ownership scan a package offers. `scan` is a script without parameters that prints
 * `{ "objects": [ { kind, name, docker_id, label_id?, owner?, instance?, image?, stack?, privileged?, risky? } ] }`.
 * Core reconciles it into `owned_objects`; the table is a report and never authorizes anything (the package's own host
 * scripts re-read the label before they act).
 */
export interface OwnershipSpec {
  scan: string;
  /** Optional script the poller runs to remove one object the orphan sweep selected. */
  remove?: string;
  intervalSec?: number;
}


const PLACEHOLDER_RE = /\{\{([a-z][a-zA-Z0-9_]*)\}\}/g;
export const MAX_COMMAND_LENGTH = 2000;

/** The largest body a stream action may move (a hard cap; a package's own `maxBytes` may be lower). */
export const MAX_STREAM_BYTES = 8 * 1024 * 1024 * 1024;
/** Default `maxBytes` of a stream action. */
export const DEFAULT_STREAM_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * A stream action (level 30): its script writes bytes to stdout (`download`) or reads them from stdin (`upload`). Core
 * connects the HTTP body to the SSH channel; the script never travels on stdin, so stdin is the file's alone.
 */
export interface StreamSpec {
  /** The package script that moves the bytes. It must have a POSIX file and no PowerShell file. */
  script: string;
  /** Largest number of bytes one request may move. */
  maxBytes: number;
  /** Idle timeout: how long the stream may go without moving a byte. */
  timeoutSec: number;
  /** Upload only: this script exit code means the destination exists (HTTP 409 CONFLICT), not a real failure. */
  conflictExitCode?: number;
  /** Default `Content-Type` of a download when the script prints no header (images, PDFs). */
  type?: string;
  /** `inline` lets the browser render an image/PDF preview; downloads keep the default attachment. */
  disposition?: 'attachment' | 'inline';
  /** A Content-Security-Policy for an inline preview (for example a sandboxed image/PDF). */
  csp?: string;
  /**
   * Level 36: script parameter -> a path into the stored settings of the widget instance the request names
   * (`config.base_url`). The caller can never send these values, and a request that names no widget is refused.
   */
  args?: Record<string, string>;
}

function fieldMap(raw: unknown, where: string): Validated<Record<string, string> | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isObj(raw) || Object.keys(raw).length > 40) return fail(`${where}: "map" must be an object of up to 40 entries`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== 'string' || !FIELD_RE.test(v)) return fail(`${where}: "map" entries go from a new field name to a source field name`);
    out[k] = v;
  }
  return { ok: true, value: out };
}

function optPath(raw: unknown, where: string): Validated<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string' || !FIELD_RE.test(raw)) return fail(`${where}: "path" must be a dotted field name`);
  return { ok: true, value: raw };
}

/** The `{{name}}` placeholders in a command template, in order of appearance. */
export function placeholders(command: string): string[] {
  return Array.from(command.matchAll(PLACEHOLDER_RE)).map(m => m[1]);
}

/** Programs that run their arguments (or the argument of a command flag) as code again. */
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'mksh', 'busybox', 'powershell', 'pwsh', 'cmd']);
/** Words that make everything after them code again, whatever flags follow. */
const REPARSERS = new Set(['eval', 'invoke-expression', 'iex', 'ssh', 'watch', 'su', 'runuser', 'start-process']);
/** A flag whose argument is a command string: `-c` (sh, su), `-Command` / `-EncodedCommand` (PowerShell), `/c` (cmd). */
const COMMAND_FLAG_RE = /^(-c|-command|-encodedcommand|\/c|\/k)$/i;
/** The command flags a shell may be given, including combined short flags (`-lc`, `-ec`) and PowerShell's abbreviations. */
const SHELL_FLAG_RE = /^(-[a-z]*c|-com\w*|-e|-ec|-en\w*|\/c|\/k)$/i;

/**
 * Why the `{{name}}` placeholders of a command template are not safely placed, or null when they are. The template is
 * read with shell quoting rules (POSIX: '...', "...", backslash; PowerShell: '...', "...", backtick, typographic quotes):
 * a value is inserted as one quoted word, which is only safe where a word starts unquoted and where nothing runs the
 * text again as code (`sh -c`, `bash -c`, `eval`, `powershell -Command`, `ssh`, ...).
 */
export function placeholderPlacementProblem(command: string, platform: string, opts: { allowQuoted?: boolean } = {}): string | null {
  const ps = quotingDialect(platform) === 'powershell';
  const starts = new Map<number, string>();
  for (const m of Array.from(command.matchAll(PLACEHOLDER_RE))) starts.set(m.index ?? 0, m[0]);
  if (starts.size === 0) return null;
  const isSingle = (c: string) => c === "'" || (ps && '‘’‚‛'.includes(c));
  const isDouble = (c: string) => c === '"' || (ps && '“”„'.includes(c));
  const escape = ps ? '`' : '\\';

  let quote: 'single' | 'double' | null = null;
  let word = '';            // the literal text of the current word, quotes removed (for spotting flags and programs)
  let inWord = false;       // the current word has started (it may be empty text, such as '')
  let prevWord = '';
  let reparse = false;      // everything from here on is run as code again
  let shellSeen = false;    // the current simple command runs a shell
  const endWord = () => {
    if (inWord) {
      const lower = word.toLowerCase();
      const base = lower.replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
      if (REPARSERS.has(base)) reparse = true;
      if (SHELLS.has(base)) shellSeen = true;
      else if (shellSeen && SHELL_FLAG_RE.test(lower)) reparse = true;
      prevWord = lower;
    }
    word = '';
    inWord = false;
  };

  for (let i = 0; i < command.length; i++) {
    const ph = starts.get(i);
    if (ph) {
      const name = ph.slice(2, -2);
      const before = command[i - 1];
      if (before === '\\' || before === '`' || before === '$') return `{{${name}}} must not follow "${before}"; put it on its own as a word`;
      if (quote && !opts.allowQuoted) return `do not put {{${name}}} inside quotes; Bosun quotes parameter values itself`;
      if (reparse) return `{{${name}}} is part of a command that is run again as code (sh -c, eval, powershell -Command, ssh, ...); a parameter cannot be used there`;
      if (COMMAND_FLAG_RE.test(prevWord)) return `{{${name}}} must not be the argument of ${prevWord}`;
      inWord = true;
      word += '\u0000'; // a value: never a flag or program name the author wrote
      i += ph.length - 1;
      continue;
    }
    const c = command[i];
    // An escape in front of a placeholder would swallow the opening quote of the value.
    if (c === escape && quote !== 'single' && starts.has(i + 1)) return `{{${(starts.get(i + 1) as string).slice(2, -2)}}} must not follow "${c}"; put it on its own as a word`;
    if (quote === 'single') {
      if (isSingle(c)) quote = null; else word += c;
      continue;
    }
    if (quote === 'double') {
      if (c === escape) { word += command[i + 1] ?? ''; i++; continue; }
      if (isDouble(c)) quote = null; else word += c;
      continue;
    }
    if (c === escape) { inWord = true; word += command[i + 1] ?? ''; i++; continue; }
    if (isSingle(c)) { quote = 'single'; inWord = true; continue; }
    if (isDouble(c)) { quote = 'double'; inWord = true; continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    if (';&|()<>'.includes(c)) { endWord(); prevWord = ''; shellSeen = false; continue; }
    inWord = true;
    word += c;
  }
  return null;
}

function validateCommand(command: unknown, params: Record<string, ParamSpec> | null, where: string, platform = 'linux'): Validated<string> {
  if (typeof command !== 'string' || !command.trim() || command.length > MAX_COMMAND_LENGTH) return fail(`${where}: a command is required (max ${MAX_COMMAND_LENGTH} characters)`);
  if (params === null) return { ok: true, value: command };
  for (const m of Array.from(command.matchAll(PLACEHOLDER_RE))) {
    if (!(m[1] in params)) return fail(`${where}: the command uses {{${m[1]}}} but no parameter "${m[1]}" is declared`);
  }
  const problem = placeholderPlacementProblem(command, platform);
  if (problem) return fail(`${where}: ${problem}`);
  return { ok: true, value: command };
}

/** The commands of an action or data source: the general `commands` map, with `command`/`windowsCommand` as aliases. */
function validateCommands(raw: Obj, params: Record<string, ParamSpec> | null, where: string): Validated<{ commands: Record<string, string> } & CommandFields> {
  const merged = mergeCommands(raw);
  if (!merged.ok) return fail(`${where}: ${merged.error}`);
  const entries = Object.entries(merged.commands);
  if (!entries.length) return fail(`${where}: a command is required (max ${MAX_COMMAND_LENGTH} characters)`);
  const commands: Record<string, string> = {};
  for (const [platform, value] of entries) {
    if (!isPlatformId(platform)) return fail(`${where}: "${platform}" is not a platform id`);
    const v = validateCommand(value, params, `${where} commands.${platform}`, platform);
    if (!v.ok) return v;
    commands[platform] = v.value;
  }
  return { ok: true, value: { commands, ...actionCommandFields(commands) } };
}

const SETTING_RE = /^[a-z][a-zA-Z0-9_]{0,29}$/;
/** Level 20: a settings key path an action may write (`vm.scanned_at`). */
const CONFIG_KEY_RE = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*$/;

/** `data.filter` and `data.unavailable`, shared by both data sources. */
function dataExtras(raw: Obj): Validated<DataCommon> {
  const out: DataCommon = {};
  if (raw.filter !== undefined) {
    if (!Array.isArray(raw.filter) || raw.filter.length < 1 || raw.filter.length > 4) return fail('data.filter must be a list of 1-4 entries');
    out.filter = [];
    for (const f of raw.filter as unknown[]) {
      if (!isObj(f) || typeof f.field !== 'string' || !FIELD_RE.test(f.field) || typeof f.config !== 'string' || !SETTING_RE.test(f.config)) {
        return fail('each data.filter entry needs "field" (a row field) and "config" (the widget setting to compare it with)');
      }
      const all = f.all === undefined ? undefined : text(f.all, 40);
      const dflt = f.default === undefined ? undefined : text(f.default, 40);
      if (all === null || dflt === null) return fail('data.filter "all" and "default" must be short text');
      out.filter.push({ field: f.field, config: f.config, ...(all ? { all } : {}), ...(dflt ? { default: dflt } : {}) });
    }
  }
  if (raw.when !== undefined) {
    const c = condScoped(raw.when, 'data "when"');
    if (!c.ok) return c;
    out.when = c.value;
  }
  if (raw.unavailable !== undefined) {
    if (!isObj(raw.unavailable)) return fail('data.unavailable must be an object with "when" and "message"');
    const c = cond(raw.unavailable.when, 'data.unavailable "when"');
    if (!c.ok) return c;
    const message = text(raw.unavailable.message, 300);
    if (!message) return fail('data.unavailable needs a message (max 300 characters)');
    out.unavailable = { when: c.value, message };
  }
  return { ok: true, value: out };
}

/** Keep the rows that match the widget's settings (a setting that is missing falls back to the entry's default). */
export function applyConfigFilters(rows: unknown, filters: ConfigFilter[] | undefined, config: Record<string, unknown>): unknown {
  if (!filters || !Array.isArray(rows)) return rows;
  return filters.reduce<unknown[]>((list, f) => {
    const want = String(config[f.config] ?? f.default ?? f.all ?? '');
    if (want === '' || (f.all !== undefined && want === f.all)) return list;
    return list.filter(r => String(getPath(r, f.field) ?? '') === want);
  }, rows);
}

function validateData(raw: unknown, ownPerms: ReadonlySet<string>, v2?: { scripts: Record<string, ScriptSpec> }): Validated<DataSpec> {
  if (!isObj(raw)) return fail('"data" is required');
  // Required: it decides who can see the widget on a dashboard and read its data.
  const perm = typeof raw.permission === 'string' && ownPerms.has(raw.permission) ? raw.permission : null;
  if (perm === null) return fail('data.permission is required and must be a permission this package declares: it decides who sees the widget and its data');
  const path = optPath(raw.path, 'data');
  if (!path.ok) return path;
  const map = fieldMap(raw.map, 'data');
  if (!map.ok) return map;
  const extras = dataExtras(raw);
  if (!extras.ok) return extras;
  const res = validateResourceFields(raw.resources, 'data');
  if (!res.ok) return fail(res.error);
  const base = { ...(path.value ? { path: path.value } : {}), ...(map.value ? { map: map.value } : {}), permission: perm, ...extras.value, ...(res.value ? { resources: res.value } : {}) };
  if (raw.source === 'snapshot') {
    if (typeof raw.section !== 'string' || !(SNAPSHOT_SECTIONS as readonly string[]).includes(raw.section)) {
      return fail(`data.section must be one of: ${SNAPSHOT_SECTIONS.join(', ')}`);
    }
    let also: string[] | undefined;
    if (raw.also !== undefined) {
      if (!Array.isArray(raw.also) || raw.also.length < 1 || raw.also.length > 6 || !raw.also.every(s => typeof s === 'string' && (SNAPSHOT_SECTIONS as readonly string[]).includes(s))) {
        return fail(`data.also must list up to 6 of: ${SNAPSHOT_SECTIONS.join(', ')}`);
      }
      also = Array.from(new Set(raw.also as string[])).filter(s => s !== raw.section);
    }
    if (raw.server !== undefined && typeof raw.server !== 'boolean') return fail('data.server must be true or false');
    return { ok: true, value: { source: 'snapshot', section: raw.section, ...(also?.length ? { also } : {}), ...(raw.server === true ? { server: true } : {}), ...base } };
  }
  if (raw.source === 'command' && raw.script !== undefined) {
    // Version 2: the data comes from a package script (run by the poller like an inline command).
    if (!v2) return fail('data.script needs spec version 2');
    if (typeof raw.script !== 'string' || !(raw.script in v2.scripts)) return fail('data.script must name one of the package scripts');
    const script = v2.scripts[raw.script];
    // The script's parameters get their values from the instance settings (`config.<key>`), never from a request.
    const args: Record<string, string> = {};
    if (raw.args !== undefined) {
      if (!isObj(raw.args)) return fail('data.args must map script parameters to instance settings');
      for (const [name, path] of Object.entries(raw.args)) {
        if (!(name in script.params)) return fail(`data.args: script "${raw.script}" has no parameter "${name}"`);
        if (typeof path !== 'string' || !path.startsWith('config.') || !FIELD_RE.test(path)) return fail(`data.args: "${name}" must be an instance setting such as "config.command"`);
        args[name] = path;
      }
    }
    for (const name of Object.keys(script.params)) {
      if (!(name in args)) return fail(`data.args: script "${raw.script}" needs the parameter "${name}": map it to an instance setting`);
    }
    if (!(PARSERS as readonly string[]).includes(String(raw.parse))) return fail(`data.parse must be one of: ${PARSERS.join(', ')}`);
    // A script may collect rarely (an update check runs every few hours) and take minutes.
    const cacheSec = intIn(raw.cacheSec, 5, 86400, 10);
    const timeoutSec = intIn(raw.timeoutSec, 1, 900, 20);
    const initialDelaySec = intIn(raw.initialDelaySec, 0, 3600, 0);
    if (cacheSec === null || timeoutSec === null || initialDelaySec === null) return fail('data.cacheSec must be 5-86400, data.timeoutSec 1-900 and data.initialDelaySec 0-3600');
    let maxOutputKb: number | undefined;
    if (raw.maxOutputKb !== undefined) {
      const n = intIn(raw.maxOutputKb, 1, 8192, 0);
      if (n === null) return fail('data.maxOutputKb must be 1-8192');
      maxOutputKb = n;
    }
    let cacheSecFrom: string | undefined;
    if (raw.cacheSecFrom !== undefined) {
      // The interval can be an instance setting (seconds), clamped by the poller to 5..86400 (the range of cacheSec);
      // cacheSec is the interval when the setting is missing or not a positive number.
      if (typeof raw.cacheSecFrom !== 'string' || !raw.cacheSecFrom.startsWith('config.') || !FIELD_RE.test(raw.cacheSecFrom)) return fail('data.cacheSecFrom must be an instance setting such as "config.interval"');
      cacheSecFrom = raw.cacheSecFrom;
    }
    return {
      ok: true,
      value: {
        source: 'command', as: script.as, command: '', script: raw.script, ...(Object.keys(args).length ? { args } : {}), parse: raw.parse as (typeof PARSERS)[number],
        cacheSec, timeoutSec, ...(initialDelaySec ? { initialDelaySec } : {}), ...(maxOutputKb ? { maxOutputKb } : {}), ...(cacheSecFrom ? { cacheSecFrom } : {}), ...base,
      },
    };
  }
  if (raw.source === 'command') {
    if (raw.as !== 'service' && raw.as !== 'shell') return fail('data.as must be "service" (the privileged account) or "shell" (the non-admin account)');
    const command = validateCommands(raw, null, 'data');
    if (!command.ok) return command;
    if (!(PARSERS as readonly string[]).includes(String(raw.parse))) return fail(`data.parse must be one of: ${PARSERS.join(', ')}`);
    const cacheSec = intIn(raw.cacheSec, 5, 300, 10);
    const timeoutSec = intIn(raw.timeoutSec, 1, 60, 20);
    if (cacheSec === null || timeoutSec === null) return fail('data.cacheSec must be 5-300 and data.timeoutSec 1-60');
    let maxOutputKb: number | undefined;
    if (raw.maxOutputKb !== undefined) {
      const n = intIn(raw.maxOutputKb, 1, 8192, 0);
      if (n === null) return fail('data.maxOutputKb must be 1-8192');
      maxOutputKb = n;
    }
    return {
      ok: true,
      value: { source: 'command', as: raw.as, ...command.value, command: command.value.command, parse: raw.parse as (typeof PARSERS)[number], cacheSec, timeoutSec, ...(maxOutputKb ? { maxOutputKb } : {}), ...base },
    };
  }
  return fail('data.source must be "snapshot" or "command"');
}

/** The declared parameters of an action. */
function actionParams(raw: Obj, where: string): Validated<Record<string, ParamSpec>> {
  const params: Record<string, ParamSpec> = {};
  if (raw.params !== undefined) {
    if (!isObj(raw.params) || Object.keys(raw.params).length > 12) return fail(`${where}: "params" must be an object of up to 12 parameters`);
    for (const [name, p] of Object.entries(raw.params)) {
      const v = validateParam(name, p, where);
      if (!v.ok) return v;
      params[name] = v.value;
    }
  }
  return { ok: true, value: params };
}

/** The parts every kind of action shares: when it is offered, its confirmation, what it shows afterwards. */
function actionTail(raw: Obj, where: string, ownPerms?: ReadonlySet<string>, v2?: boolean): Validated<Pick<ActionSpec, 'when' | 'confirm' | 'result' | 'after' | 'invalidates' | 'followUp' | 'own' | 'stamp' | 'dismiss' | 'disruptive'>> {
  let when: Cond | undefined;
  if (raw.when !== undefined) {
    const c = cond(raw.when, `${where} "when"`);
    if (!c.ok) return c;
    when = c.value;
  }
  let confirm: ActionSpec['confirm'];
  if (raw.confirm !== undefined) {
    if (!isObj(raw.confirm)) return fail(`${where}: "confirm" must be an object with a title`);
    const title = text(raw.confirm.title, 120);
    const body = raw.confirm.text === undefined ? undefined : text(raw.confirm.text, 400);
    if (!title || body === null) return fail(`${where}: confirm needs a title (max 120 characters) and optional text (max 400)`);
    const requireText = raw.confirm.requireText === undefined ? undefined : text(raw.confirm.requireText, 100);
    if (requireText === null) return fail(`${where}: confirm.requireText must be short text`);
    confirm = { title, ...(body ? { text: body } : {}), destructive: raw.confirm.destructive === true, ...(requireText ? { requireText } : {}) };
  }
  const result = raw.result === undefined ? 'toast' : raw.result;
  if (result !== 'toast' && result !== 'text' && result !== 'none') return fail(`${where}: result must be toast, text or none`);
  const after = raw.after === undefined ? 'none' : raw.after;
  if (after !== 'refresh' && after !== 'none') return fail(`${where}: after must be refresh or none`);
  let invalidates: string[] | undefined;
  if (raw.invalidates !== undefined) {
    if (!Array.isArray(raw.invalidates) || raw.invalidates.length < 1 || raw.invalidates.length > 16) {
      return fail(`${where}: "invalidates" must list 1-16 dataset ids`);
    }
    if (!raw.invalidates.every(x => typeof x === 'string' && ID_RE.test(x))) return fail(`${where}: "invalidates" must list dataset ids`);
    if (new Set(raw.invalidates).size !== raw.invalidates.length) return fail(`${where}: "invalidates" lists a dataset twice`);
    invalidates = raw.invalidates as string[];
  }
  let followUp: string | undefined;
  if (raw.followUp !== undefined) {
    if (typeof raw.followUp !== 'string' || !ID_RE.test(raw.followUp)) return fail(`${where}: "followUp" must name an action of this widget`);
    if (raw.job === true) return fail(`${where}: "followUp" needs a synchronous action (no "job": true)`);
    followUp = raw.followUp;
  }
  let own: ActionSpec['own'];
  if (raw.own !== undefined) {
    if (!isObj(raw.own) || typeof raw.own.permission !== 'string') return fail(`${where}: "own" must be { "permission": <a permission this package declares> }`);
    for (const k of Object.keys(raw.own)) if (k !== 'permission' && k !== 'unavailable') return fail(`${where}: "own" only knows "permission" and "unavailable"`);
    if (ownPerms && !ownPerms.has(raw.own.permission)) return fail(`${where}: "own.permission" must be a permission this package declares`);
    if (raw.own.permission === raw.permission) return fail(`${where}: "own.permission" must differ from the action's own permission`);
    let unavailable: string | undefined;
    if (raw.own.unavailable !== undefined) {
      if (typeof raw.own.unavailable !== 'string' || !raw.own.unavailable.trim() || raw.own.unavailable.length > 300) return fail(`${where}: "own.unavailable" must be a short message`);
      unavailable = raw.own.unavailable;
    }
    own = { permission: raw.own.permission, ...(unavailable ? { unavailable } : {}) };
  }
  let stamp: boolean | undefined;
  if (raw.stamp !== undefined) {
    if (typeof raw.stamp !== 'boolean') return fail(`${where}: "stamp" must be true or false`);
    if (raw.stamp) stamp = true;
  }
  let dismiss: ActionSpec['dismiss'];
  if (raw.dismiss !== undefined) {
    if (!isObj(raw.dismiss) || typeof raw.dismiss.rowParam !== 'string' || !FIELD_RE.test(raw.dismiss.rowParam)) return fail(`${where}: "dismiss" must be { "rowParam": <a parameter name> }`);
    for (const k of Object.keys(raw.dismiss)) if (k !== 'rowParam') return fail(`${where}: "dismiss" only knows "rowParam"`);
    dismiss = { rowParam: raw.dismiss.rowParam };
  }
  let disruptive: boolean | undefined;
  if (raw.disruptive !== undefined) {
    if (!v2) return fail(`${where}: "disruptive" needs spec version 2`);
    if (typeof raw.disruptive !== 'boolean') return fail(`${where}: "disruptive" must be true or false`);
    // Only the kinds that ask a guard honour it: a script or a command. A power action is always checked.
    if (raw.disruptive && !['script', 'command', 'power'].includes(String(raw.kind))) {
      return fail(`${where}: "disruptive" is only for a script or a command action (a power action is always checked)`);
    }
    if (raw.disruptive) disruptive = true;
  }
  return { ok: true, value: { ...(when ? { when } : {}), ...(confirm ? { confirm } : {}), result, after, ...(invalidates ? { invalidates } : {}), ...(followUp ? { followUp } : {}), ...(own ? { own } : {}), ...(stamp ? { stamp } : {}), ...(dismiss ? { dismiss } : {}), ...(disruptive ? { disruptive } : {}) } };
}

/** The parameters core fills for a post script; the package may not map them from settings. */
const POST_RESERVED = ['jail', 'wrote_as', 'write_user', 'touched'] as const;
/** A widget setting key (camelCase is the usual style: `ownershipMode`, `bootAccess`). */
const POST_SETTING_RE = /^[A-Za-z_][A-Za-z0-9_]{0,119}$/;

function validatePost(raw: unknown, where: string, scripts: Record<string, ScriptSpec>): Validated<PostSpec> {
  if (!isObj(raw)) return fail(`${where}: "post" must be an object`);
  if (typeof raw.script !== 'string' || !(raw.script in scripts)) return fail(`${where}: "post.script" must name one of the package scripts`);
  if (raw.as !== 'service') return fail(`${where}: "post.as" must be "service"`);
  const script = scripts[raw.script];
  if (script.as !== 'service') return fail(`${where}: the post script "${raw.script}" must run as the service account`);
  if (!Array.isArray(raw.settings) || raw.settings.length < 1 || raw.settings.length > 20) {
    return fail(`${where}: "post.settings" must list 1-20 setting keys`);
  }
  const settings: string[] = [];
  for (const key of raw.settings) {
    if (typeof key !== 'string' || !POST_SETTING_RE.test(key)) {
      return fail(`${where}: "post.settings" entries must be setting keys such as "ownershipMode"`);
    }
    if ((POST_RESERVED as readonly string[]).includes(key)) return fail(`${where}: "post.settings" may not name the reserved parameter "${key}"`);
    if (!(key in script.params)) return fail(`${where}: the post script "${raw.script}" has no parameter "${key}"`);
    if (settings.includes(key)) return fail(`${where}: "post.settings" lists "${key}" twice`);
    settings.push(key);
  }
  const jail = script.params.jail;
  if (!jail || jail.type !== 'string') return fail(`${where}: the post script "${raw.script}" must declare a string parameter "jail"`);
  const wrote = script.params.wrote_as;
  if (!wrote || wrote.type !== 'string' || !wrote.values || !wrote.values.includes('shell') || !wrote.values.includes('service')) {
    return fail(`${where}: the post script "${raw.script}" must declare "wrote_as" with the values "shell" and "service"`);
  }
  const writeUser = script.params.write_user;
  if (!writeUser || writeUser.type !== 'string') return fail(`${where}: the post script "${raw.script}" must declare a string parameter "write_user"`);
  const touched = script.params.touched;
  if (!touched || touched.type !== 'text') return fail(`${where}: the post script "${raw.script}" must declare a text parameter "touched"`);
  let when: Cond | undefined;
  if (raw.when !== undefined) {
    const c = cond(raw.when, `${where} "post.when"`);
    if (!c.ok) return c;
    when = c.value;
  }
  return { ok: true, value: { script: raw.script, as: 'service', settings, ...(when ? { when } : {}) } };
}

function validateAction(raw: unknown, ownPerms: ReadonlySet<string>, v2?: { scripts: Record<string, ScriptSpec> }, credentialKinds: ReadonlySet<string> = new Set()): Validated<ActionSpec> {
  if (!isObj(raw)) return fail('each action must be an object');
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!ID_RE.test(id)) return fail(`action id "${id}" must be lowercase letters, digits and underscores`);
  const where = `action "${id}"`;
  if (raw.followUp !== undefined && raw.kind !== 'script') return fail(`${where}: "followUp" is only for a script action`);
  if (raw.post !== undefined && raw.kind !== 'script' && raw.kind !== 'upload') {
    return fail(`${where}: "post" is only for a script or upload action`);
  }
  const label = text(raw.label, 60);
  if (!label) return fail(`${where}: a label is required (max 60 characters)`);
  const description = raw.description === undefined ? undefined : text(raw.description, 300);
  if (description === null) return fail(`${where}: description is too long`);
  if (raw.icon !== undefined && !(ICONS as readonly string[]).includes(String(raw.icon))) return fail(`${where}: unknown icon (use one of: ${ICONS.join(', ')})`);

  // A power action runs Bosun's built-in server restart/shutdown. It is not a package script: there is nothing to
  // review or run, and its permission is fixed by core so a package cannot weaken it.
  if (raw.kind === 'power') {
    if (!v2) return fail(`${where}: power actions need spec version 2`);
    const power = raw.power;
    if (power !== 'restart' && power !== 'shutdown') return fail(`${where}: "power" must be "restart" or "shutdown"`);
    const fixed = power === 'restart' ? 'power.restart' : 'power.shutdown';
    if (raw.permission !== undefined && raw.permission !== fixed) return fail(`${where}: a power action's permission is fixed to "${fixed}"`);
    if (hasCommandFields(raw) || raw.variants !== undefined
      || raw.screen !== undefined || (isObj(raw.params) && Object.keys(raw.params).length > 0)) {
      return fail(`${where}: a power action runs Bosun's built-in ${power}: it has no command, variants, parameters or screen`);
    }
    const ptail = actionTail(raw, where, ownPerms, !!v2);
    if (!ptail.ok) return ptail;
    return {
      ok: true,
      value: {
        id, label, ...(description ? { description } : {}), ...(raw.icon ? { icon: raw.icon as ActionSpec['icon'] } : {}),
        permission: fixed, kind: 'power', power, as: 'service', command: '', params: {}, timeoutSec: 30, ...ptail.value,
      },
    };
  }
  if (raw.power !== undefined) return fail(`${where}: "power" is only for a power action`);
  if (typeof raw.permission !== 'string' || !ownPerms.has(raw.permission)) return fail(`${where}: "permission" must be a permission this package declares`);

  // A terminal action opens an interactive terminal that runs one command the package declares. The person types
  // their own login there and only Full access users get a web terminal at all; API keys get an API terminal when
  // they hold the action's permission and pass the action's check.
  if (raw.terminal !== undefined) {
    const t = raw.terminal;
    if (!isObj(t) || typeof t.ref !== 'string' || !FIELD_RE.test(t.ref)) return fail(`${where}: "terminal" needs "ref": the row field that names what to open a terminal in`);
    if (typeof t.refPattern !== 'string' || t.refPattern.length > 200 || !t.refPattern.startsWith('^') || !t.refPattern.endsWith('$')) return fail(`${where}: "terminal.refPattern" must be a regular expression anchored with ^ and $ (max 200 characters)`);
    try { new RegExp(t.refPattern); } catch { return fail(`${where}: "terminal.refPattern" is not a valid regular expression`); }
    if (typeof t.command !== 'string' || t.command.length < 1 || t.command.length > 500 || /[\u0000-\u001f]/.test(t.command)) return fail(`${where}: "terminal.command" must be one line of up to 500 characters`);
    if ((t.command.match(/\{\{ref\}\}/g) ?? []).length !== 1 || t.command.replace('{{ref}}', '').includes('{{')) return fail(`${where}: "terminal.command" must contain {{ref}} exactly once and no other placeholder`);
    const tp = placeholderPlacementProblem(t.command, 'linux', { allowQuoted: true });
    if (tp) return fail(`${where}: "terminal.command": ${tp}`);
    if (t.session !== undefined && (typeof t.session !== 'string' || !/^[a-z][a-z0-9-]{0,40}$/.test(t.session))) {
      return fail(`${where}: "terminal.session" must be lowercase letters, digits and dashes, starting with a letter (max 41)`);
    }
    let check: string | undefined;
    if (t.check !== undefined) {
      if (!v2) return fail(`${where}: "terminal.check" needs spec version 2`);
      if (typeof t.check !== 'string' || !(t.check in v2.scripts)) return fail(`${where}: "terminal.check" must name one of the package scripts`);
      if (!('ref' in v2.scripts[t.check].params)) return fail(`${where}: the check script "${t.check}" must declare a parameter named "ref"`);
      check = t.check;
    }
    const hasCommand = hasCommandFields(raw)
      || (isObj(raw.params) && Object.keys(raw.params).length > 0);
    if (hasCommand) return fail(`${where}: a terminal action opens the web terminal and cannot also have a command or parameters`);
    if (raw.disruptive !== undefined) return fail(`${where}: "disruptive" is only for a script or a command action (a power action is always checked)`);
    let when: Cond | undefined;
    if (raw.when !== undefined) {
      const c = cond(raw.when, `${where} "when"`);
      if (!c.ok) return c;
      when = c.value;
    }
    const ttarget = validateTarget(raw.target, where, ['ref']);
    if (!ttarget.ok) return fail(ttarget.error);
    return {
      ok: true,
      value: {
        id, label, ...(description ? { description } : {}), ...(raw.icon ? { icon: raw.icon as ActionSpec['icon'] } : {}), permission: raw.permission,
        ...(ttarget.value ? { target: ttarget.value } : {}),
        kind: 'terminal', terminal: { ref: t.ref, refPattern: t.refPattern, command: t.command, ...(check ? { check } : {}), ...(t.session ? { session: t.session } : {}) }, as: 'service', command: '', params: {}, timeoutSec: 30,
        ...(when ? { when } : {}), result: 'none', after: 'none',
      },
    };
  }

  if (raw.kind === 'screen') {
    if (!v2) return fail(`${where}: screen actions need spec version 2`);
    if (typeof raw.screen !== 'string' || !ID_RE.test(raw.screen)) return fail(`${where}: "screen" must name a screen of this widget`);
    if (hasCommandFields(raw) || raw.variants !== undefined || (isObj(raw.params) && Object.keys(raw.params).length > 0)) {
      return fail(`${where}: a screen action only opens a screen: it has no command, variants or parameters`);
    }
    if (raw.disruptive !== undefined) return fail(`${where}: "disruptive" is only for a script or a command action (a power action is always checked)`);
    let swhen: Cond | undefined;
    if (raw.when !== undefined) { const c = cond(raw.when, `${where} "when"`); if (!c.ok) return c; swhen = c.value; }
    return {
      ok: true,
      value: {
        id, label, ...(description ? { description } : {}), ...(raw.icon ? { icon: raw.icon as ActionSpec['icon'] } : {}), permission: raw.permission,
        kind: 'screen', screen: raw.screen, as: 'service', command: '', params: {}, timeoutSec: 30, ...(swhen ? { when: swhen } : {}), result: 'none', after: 'none',
      },
    };
  }

  if (raw.runtime !== undefined) {
    // A registry action runs in Bosun (a token exchange and one manifest HEAD); no package script or host is involved.
    if (raw.runtime !== 'registry') return fail(`${where}: "runtime" must be "registry" or left out`);
    if (raw.kind !== 'script') return fail(`${where}: a registry action needs "kind": "script"`);
    if (raw.variants !== undefined) return fail(`${where}: a registry action runs in Bosun and has no "variants"`);
    if (raw.job === true) return fail(`${where}: a registry action does not run as a job`);
    if (raw.post !== undefined) return fail(`${where}: a registry action runs in Bosun and has no post step`);
    const sparams = actionParams(raw, where);
    if (!sparams.ok) return sparams;
    const stail = actionTail(raw, where, ownPerms, !!v2);
    if (!stail.ok) return stail;
    const starget = validateTarget(raw.target, where, Object.keys(sparams.value));
    if (!starget.ok) return fail(starget.error);
    return {
      ok: true,
      value: {
        id, label, ...(description ? { description } : {}), ...(raw.icon ? { icon: raw.icon as ActionSpec['icon'] } : {}), permission: raw.permission,
        kind: 'script', runtime: 'registry', as: 'service', command: '', params: sparams.value, timeoutSec: 60, ...stail.value,
        ...(starget.value ? { target: starget.value } : {}),
      },
    };
  }

  if (raw.kind === 'display') {
    // Level 21: a package script prints the endpoint of a remote display; core owns the session, the page, the bridge
    // and the MCP tools (see src/lib/display). It runs as the script's account and has parameters like a script action.
    if (!v2) return fail(`${where}: display actions need spec version 2`);
    if (!isObj(raw.display) || typeof raw.display.script !== 'string' || !(raw.display.script in v2.scripts)) {
      return fail(`${where}: "display" needs "script": one of the package scripts`);
    }
    if (hasCommandFields(raw)
      || raw.variants !== undefined || raw.screen !== undefined || raw.job === true || raw.stores !== undefined || raw.configMap !== undefined) {
      return fail(`${where}: a display action runs its one display script: it has no command, variants, screen, job or stored output`);
    }
    const script = v2.scripts[raw.display.script];
    const declaredType = raw.display.type;
    if (declaredType !== undefined && declaredType !== 'vnc' && declaredType !== 'snapshot') {
      return fail(`${where}: "display.type" must be "vnc" or "snapshot"`);
    }
    // A provider that names screenshot/input can still serve VNC on another platform; without an explicit type the
    // endpoint's protocol chooses. Keep the scripts, but do not store an inferred type (that used to force snapshot).
    const hasSnapshotScripts = raw.display.screenshot !== undefined || raw.display.input !== undefined;
    let screenshot: string | undefined;
    let input: string | undefined;
    if (declaredType === 'snapshot' || (declaredType === undefined && hasSnapshotScripts)) {
      if (typeof raw.display.screenshot !== 'string' || !(raw.display.screenshot in v2.scripts)) {
        return fail(`${where}: a snapshot display needs "screenshot": one of the package scripts`);
      }
      if (typeof raw.display.input !== 'string' || !(raw.display.input in v2.scripts)) {
        return fail(`${where}: a snapshot display needs "input": one of the package scripts`);
      }
      screenshot = raw.display.screenshot;
      input = raw.display.input;
    } else if (hasSnapshotScripts) {
      return fail(`${where}: "display.screenshot" and "display.input" need "display.type": "snapshot"`);
    }
    const sparams = actionParams(raw, where);
    if (!sparams.ok) return sparams;
    const stail = actionTail(raw, where, ownPerms, !!v2);
    if (!stail.ok) return stail;
    const dtarget = validateTarget(raw.target, where, Object.keys(sparams.value));
    if (!dtarget.ok) return fail(dtarget.error);
    return {
      ok: true,
      value: {
        id, label, ...(description ? { description } : {}), ...(raw.icon ? { icon: raw.icon as ActionSpec['icon'] } : {}), permission: raw.permission,
        kind: 'display',
        display: { script: raw.display.script, ...(declaredType ? { type: declaredType } : {}), ...(screenshot ? { screenshot } : {}), ...(input ? { input } : {}) },
        as: script.as, command: '', params: sparams.value, timeoutSec: script.timeoutSec,
        ...stail.value, result: 'none', after: 'none',
        ...(dtarget.value ? { target: dtarget.value } : {}),
      },
    };
  }

  if (raw.kind === 'download' || raw.kind === 'upload') {
    // Level 30: the script's stdout (download) or stdin (upload) is the HTTP body. Core never buffers it and never sees
    // the file's content in the audit log. Level 33: the script may ship a POSIX (.sh) and/or a PowerShell (.ps1) file;
    // a platform with no file is refused at run time ("not available on X hosts") exactly like an ordinary script.
    if (!v2) return fail(`${where}: stream actions need spec version 2`);
    if (!isObj(raw.stream) || typeof raw.stream.script !== 'string' || !(raw.stream.script in v2.scripts)) {
      return fail(`${where}: "stream" needs "script": one of the package scripts`);
    }
    const script = v2.scripts[raw.stream.script];
    const files = Object.entries(script.files ?? {});
    const hasSh = files.some(([p, f]) => scriptExtensionFor(p) === '.sh' || f.endsWith('.sh'));
    const hasPs = files.some(([p, f]) => scriptExtensionFor(p) === '.ps1' || f.endsWith('.ps1'));
    if (!hasSh && !hasPs) {
      return fail(`${where}: the stream script "${raw.stream.script}" needs a .sh or .ps1 file`);
    }
    if (hasCommandFields(raw) || raw.variants !== undefined || raw.screen !== undefined || raw.job === true
      || raw.stores !== undefined || raw.configMap !== undefined || raw.terminal !== undefined
      || raw.display !== undefined || raw.power !== undefined) {
      return fail(`${where}: a stream action runs its one script: it has no command, variants, screen, job, stored output, terminal, display or power`);
    }
    const sparams = actionParams(raw, where);
    if (!sparams.ok) return sparams;
    for (const [n, p] of Object.entries(sparams.value)) {
      if (p.type === 'text') return fail(`${where}: a stream action cannot have a multi-line text parameter "${n}": stdin carries the file`);
    }
    let streamArgs: Record<string, string> | undefined;
    if (raw.stream.args !== undefined) {
      if (!isObj(raw.stream.args) || Object.keys(raw.stream.args).length > 16) return fail(`${where}: "stream.args" must map up to 16 script parameters to settings`);
      streamArgs = {};
      for (const [n, path] of Object.entries(raw.stream.args)) {
        if (!(n in script.params)) return fail(`${where}: stream.args: the script "${raw.stream.script}" has no parameter "${n}"`);
        if (n in sparams.value) return fail(`${where}: "${n}" is in both "params" and "stream.args": a value from the settings cannot also come from the caller`);
        if (typeof path !== 'string' || !path.startsWith('config.') || !FIELD_RE.test(path)) return fail(`${where}: stream.args.${n} must be a setting such as "config.base_url"`);
        streamArgs[n] = path;
      }
    }
    for (const [n, p] of Object.entries(script.params)) {
      if (!(n in sparams.value) && !(streamArgs && n in streamArgs) && p.default === undefined) {
        return fail(`${where}: the stream script "${raw.stream.script}" needs the parameter "${n}": declare an action parameter with that name`);
      }
    }
    const maxBytes = intIn(raw.stream.maxBytes, 1, MAX_STREAM_BYTES, DEFAULT_STREAM_MAX_BYTES);
    if (maxBytes === null) return fail(`${where}: "stream.maxBytes" must be a whole number of bytes from 1 to ${MAX_STREAM_BYTES}`);
    const streamTimeout = intIn(raw.stream.timeoutSec, 10, 3600, 300);
    if (streamTimeout === null) return fail(`${where}: "stream.timeoutSec" must be 10-3600`);
    const conflictExitCode = raw.stream.conflictExitCode === undefined ? undefined : intIn(raw.stream.conflictExitCode, 1, 125, 0);
    if (conflictExitCode === null) {
      return fail(`${where}: "stream.conflictExitCode" must be a script exit code from 1 to 125`);
    }
    const contentType = raw.stream.type === undefined ? undefined : text(raw.stream.type, 120);
    if (contentType === null || (contentType !== undefined && /[\r\n]/.test(contentType))) return fail(`${where}: "stream.type" must be short text`);
    if (raw.stream.disposition !== undefined && raw.stream.disposition !== 'attachment' && raw.stream.disposition !== 'inline') {
      return fail(`${where}: "stream.disposition" must be "attachment" or "inline"`);
    }
    const streamCsp = raw.stream.csp === undefined ? undefined : text(raw.stream.csp, 300);
    if (streamCsp === null || (streamCsp !== undefined && /[\r\n]/.test(streamCsp))) return fail(`${where}: "stream.csp" must be short text`);
    const stail = actionTail(raw, where, ownPerms, !!v2);
    if (!stail.ok) return stail;
    const starget = validateTarget(raw.target, where, Object.keys(sparams.value));
    if (!starget.ok) return fail(starget.error);
    let post: PostSpec | undefined;
    if (raw.post !== undefined) {
      const p = validatePost(raw.post, where, v2.scripts);
      if (!p.ok) return p;
      post = p.value;
    }
    return {
      ok: true,
      value: {
        id, label, ...(description ? { description } : {}), ...(raw.icon ? { icon: raw.icon as ActionSpec['icon'] } : {}), permission: raw.permission,
        kind: raw.kind, stream: { script: raw.stream.script, maxBytes, timeoutSec: streamTimeout, ...(conflictExitCode !== undefined ? { conflictExitCode } : {}), ...(contentType ? { type: contentType } : {}), ...(raw.stream.disposition ? { disposition: raw.stream.disposition } : {}), ...(streamCsp ? { csp: streamCsp } : {}), ...(streamArgs && Object.keys(streamArgs).length ? { args: streamArgs } : {}) },
        as: script.as, command: '', params: sparams.value, timeoutSec: script.timeoutSec,
        ...stail.value, result: 'none', after: 'none',
        ...(post ? { post } : {}),
        ...(starget.value ? { target: starget.value } : {}),
      },
    };
  }
  if (raw.stream !== undefined) return fail(`${where}: "stream" is only for a download or upload action`);

  if (raw.kind === 'script') {
    // Version 2: runs the first variant whose condition holds (a script of the package, as the account it declares).
    if (!v2) return fail(`${where}: script actions need spec version 2`);
    // (An empty `command`, and `as`/`timeoutSec`, are what a stored script action carries; the script decides those.)
    if (hasCommandFields(raw)) return fail(`${where}: a script action has "variants" instead of a command`);
    const sparams = actionParams(raw, where);
    if (!sparams.ok) return sparams;
    const variants = validateVariants(raw.variants, where, v2.scripts, sparams.value, credentialKinds);
    if (!variants.ok) return variants;
    const stail = actionTail(raw, where, ownPerms, !!v2);
    if (!stail.ok) return stail;
    if (stail.value.dismiss && !(stail.value.dismiss.rowParam in sparams.value)) {
      return fail(`${where}: "dismiss.rowParam" must name one of the action's parameters`);
    }
    if (raw.job !== undefined && typeof raw.job !== 'boolean') return fail(`${where}: "job" must be true or false`);
    if (raw.stores !== undefined && raw.stores !== 'data' && raw.stores !== 'config') return fail(`${where}: "stores" must be "data", "config" or left out`);
    let configMap: Record<string, string> | undefined;
    if (raw.configMap !== undefined) {
      if (raw.stores !== 'config') return fail(`${where}: "configMap" is only for "stores": "config"`);
      if (!isObj(raw.configMap) || Object.keys(raw.configMap).length < 1 || Object.keys(raw.configMap).length > 40) {
        return fail(`${where}: "configMap" must map 1-40 settings keys to fields of the script's output`);
      }
      configMap = {};
      for (const [key, field] of Object.entries(raw.configMap)) {
        if (key.length > 120 || !CONFIG_KEY_RE.test(key)) return fail(`${where}: "configMap" key "${key}" must be a dotted identifier such as "vm.scanned_at"`);
        if (typeof field !== 'string' || !FIELD_RE.test(field)) return fail(`${where}: "configMap.${key}" must name a field of the script's JSON output`);
        configMap[key] = field;
      }
    }
    if (raw.stores === 'config' && !configMap) return fail(`${where}: "stores": "config" needs a "configMap"`);
    const starget = validateTarget(raw.target, where, Object.keys(sparams.value));
    if (!starget.ok) return fail(starget.error);
    let post: PostSpec | undefined;
    if (raw.post !== undefined) {
      const p = validatePost(raw.post, where, v2.scripts);
      if (!p.ok) return p;
      post = p.value;
    }
    return {
      ok: true,
      value: {
        id, label, ...(description ? { description } : {}), ...(raw.icon ? { icon: raw.icon as ActionSpec['icon'] } : {}), permission: raw.permission,
        kind: 'script', as: v2.scripts[variants.value[0].script].as, command: '', params: sparams.value, timeoutSec: 30,
        variants: variants.value, ...(raw.job === true ? { job: true } : {}), ...(raw.stores === 'data' ? { stores: 'data' as const } : {}),
        ...(raw.stores === 'config' ? { stores: 'config' as const, configMap: configMap! } : {}), ...stail.value,
        ...(post ? { post } : {}),
        ...(starget.value ? { target: starget.value } : {}),
      },
    };
  }
  if (raw.kind !== undefined && raw.kind !== 'command') return fail(`${where}: "kind" must be "command", "script", "screen", "power", "download", "upload" or left out`);

  if (raw.as !== 'service' && raw.as !== 'shell') return fail(`${where}: "as" must be "service" (the privileged account) or "shell" (the non-admin account)`);

  const params = actionParams(raw, where);
  if (!params.ok) return params;
  const command = validateCommands(raw, params.value, where);
  if (!command.ok) return command;
  const timeoutSec = intIn(raw.timeoutSec, 1, 300, 30);
  if (timeoutSec === null) return fail(`${where}: timeoutSec must be 1-300`);
  const tail = actionTail(raw, where, ownPerms, !!v2);
  if (!tail.ok) return tail;
  const ctarget = validateTarget(raw.target, where, Object.keys(params.value));
  if (!ctarget.ok) return fail(ctarget.error);
  return {
    ok: true,
    value: {
      id, label, ...(description ? { description } : {}), ...(raw.icon ? { icon: raw.icon as ActionSpec['icon'] } : {}), permission: raw.permission, kind: 'command', as: raw.as,
      ...command.value, command: command.value.command, params: params.value, timeoutSec, ...tail.value,
      ...(ctarget.value ? { target: ctarget.value } : {}),
    },
  };
}

function validateFields(raw: unknown, where: string): Validated<FieldSpec[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 24) return fail(`${where} must be a list of 1-24 fields`);
  const out: FieldSpec[] = [];
  for (const f of raw as unknown[]) {
    if (!isObj(f)) return fail(`${where}: each field must be an object`);
    const label = text(f.label, 40);
    const value = text(f.value, 200);
    if (!label || !value) return fail(`${where}: each field needs a label and a value`);
    const format = f.format === undefined ? 'text' : f.format;
    if (!(FORMATS as readonly string[]).includes(String(format))) return fail(`${where}: format must be one of: ${FORMATS.join(', ')}`);
    const item: FieldSpec = { label, value, format: format as FieldSpec['format'] };
    if (f.tone !== undefined) {
      if (typeof f.tone === 'string') {
        if (!(STAT_TONES as readonly string[]).includes(f.tone)) return fail(`${where}: "tone" must be one of ${STAT_TONES.join(', ')}`);
        item.tone = f.tone as StatTone;
      } else if (isObj(f.tone)) {
        const keys = Object.keys(f.tone);
        if (keys.length < 1 || keys.length > STAT_TONES.length || !keys.every(k => (STAT_TONES as readonly string[]).includes(k))) {
          return fail(`${where}: a "tone" object maps ${STAT_TONES.join(', ')} to conditions`);
        }
        const conditions: Partial<Record<StatTone, Cond>> = {};
        for (const [name, condition] of Object.entries(f.tone)) {
          const c = cond(condition, `${where} tone "${name}"`);
          if (!c.ok) return c;
          conditions[name as StatTone] = c.value;
        }
        item.tone = conditions;
      } else {
        return fail(`${where}: "tone" must be ${STAT_TONES.join(', ')} or an object of those to conditions`);
      }
    }
    if (f.emphasis !== undefined) {
      if (f.emphasis !== 'muted') return fail(`${where}: "emphasis" must be "muted"`);
      item.emphasis = 'muted';
    }
    if (f.bar !== undefined) {
      const bar = text(f.bar, 200);
      if (!bar) return fail(`${where}: "bar" must be a template that gives a number from 0 to 100`);
      item.bar = bar;
    }
    const trend = validateTrend(f.trend, where);
    if (!trend.ok) return trend;
    if (trend.value) item.trend = trend.value;
    if (f.when !== undefined) {
      const c = cond(f.when, `${where} "when"`);
      if (!c.ok) return c;
      item.when = c.value;
    }
    const hb = validateHideBelow(f.hideBelow, where);
    if (!hb.ok) return hb;
    Object.assign(item, hb.value);
    const hh = validateHideBelowHeight(f.hideBelowHeight, where);
    if (!hh.ok) return hh;
    Object.assign(item, hh.value);
    out.push(item);
  }
  return { ok: true, value: out };
}

/** A literal http(s) URL, or a template that can become one at render time (`{webui}`, `https://{host}/icon.png`). */
function isHttpUrlTemplate(value: string): boolean {
  // The scheme must be literal http(s), or come from the data as the first token; `javascript:{x}` is neither.
  return /^https?:\/\//i.test(value) || /^\{[A-Za-z_][A-Za-z0-9_.]*\}/.test(value);
}

/**
 * A small picture in a row or a column (level 36): one of the widget's `download` stream actions whose `stream.type` is
 * an image type, with that action's own parameters filled from the row. Nothing else can be pointed at, so a package
 * cannot make the browser fetch something Bosun does not serve.
 */
function validateImageRef(raw: unknown, where: string, imageActions: ReadonlyMap<string, ActionSpec>): Validated<ImageRef | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isObj(raw)) return fail(`${where}: "image" must be an object like {"action": "thumb", "params": {"path": "{path}"}}`);
  if (typeof raw.action !== 'string' || !raw.action) return fail(`${where}: "image.action" must name one of this widget's actions`);
  const action = imageActions.get(raw.action);
  if (!action) {
    return fail(`${where}: "image.action" must name a "download" action whose stream.type is an image type (image/png, image/jpeg, image/webp)`);
  }
  const params: Record<string, string> = {};
  if (raw.params !== undefined) {
    if (!isObj(raw.params) || Object.keys(raw.params).length > 8) return fail(`${where}: "image.params" must map up to 8 parameters`);
    for (const [name, value] of Object.entries(raw.params)) {
      if (!Object.prototype.hasOwnProperty.call(action.params, name)) return fail(`${where}: "image.params" names "${name}", which the action "${action.id}" does not take`);
      if (typeof value !== 'string' || value.length > 200) return fail(`${where}: "image.params.${name}" must be a template such as "{path}"`);
      params[name] = value;
    }
  }
  // `when` reads the row itself, like a row action's own `when`: a picture only some rows have (a slicer thumbnail)
  // is drawn for those rows, and nothing is requested for the others.
  let when: Cond | undefined;
  if (raw.when !== undefined) {
    const c = cond(raw.when, `${where} "image.when"`);
    if (!c.ok) return c;
    when = c.value;
  }
  return { ok: true, value: { action: action.id, params, ...(when ? { when } : {}) } };
}

function validateView(raw: unknown, actionIds: ReadonlySet<string>, v2 = false, rowTargetIds?: ReadonlySet<string>, kinds: ReadonlySet<string> = new Set(), allowGates = false, imageActions: ReadonlyMap<string, ActionSpec> = new Map(), uploadActions: ReadonlyMap<string, ActionSpec> = new Map(), inColumns = false): Validated<ViewSpec> {
  if (!isObj(raw)) return fail('"view" is required');
  if (raw.type !== 'list' && raw.type !== 'table' && raw.type !== 'text' && raw.type !== 'fields' && raw.type !== 'chart' && raw.type !== 'layout') {
    return fail('view.type must be "list", "table", "fields", "chart", "layout" or "text"');
  }
  const view: ViewSpec = { type: raw.type };
  if (raw.type === 'layout') {
    if (!v2) return fail('layout views need spec version 2');
    const blocks = validateLayout(raw.blocks, actionIds, (inner, nested) => validateView(inner, actionIds, true, rowTargetIds, kinds, allowGates, imageActions, uploadActions, nested), validateFields, kinds, allowGates, uploadActions, inColumns);
    if (!blocks.ok) return blocks;
    view.blocks = blocks.value;
    return { ok: true, value: view };
  }
  if (raw.type === 'chart') {
    const c = raw.chart;
    if (!isObj(c) || !Array.isArray(c.metrics) || c.metrics.length < 1 || c.metrics.length > 6 || !c.metrics.every(m => typeof m === 'string' && /^[a-z0-9_.]{1,64}$/.test(m))) {
      return fail('a chart view needs chart.metrics: 1-6 metric names such as "cpu.usage"');
    }
    view.chart = { metrics: c.metrics as string[] };
    return { ok: true, value: view };
  }
  if (raw.type === 'fields') {
    const f = validateFields(raw.fields, 'view.fields');
    if (!f.ok) return f;
    view.fields = f.value;
    if (raw.empty !== undefined) { const e = text(raw.empty, 200); if (!e) return fail('view.empty must be text'); view.empty = e; }
    return { ok: true, value: view };
  }
  if (raw.empty !== undefined) {
    const e = text(raw.empty, 200);
    if (!e) return fail('view.empty must be text');
    view.empty = e;
  }
  const refActions = (list: unknown, where: string): Validated<string[]> => {
    if (list === undefined) return { ok: true, value: [] };
    if (!Array.isArray(list) || list.length > 12 || !list.every(a => typeof a === 'string' && actionIds.has(a))) return fail(`${where} must list ids of actions this widget declares`);
    return { ok: true, value: list as string[] };
  };
  if (raw.type === 'text') {
    const t = text(raw.text, 1000);
    if (!t) return fail('a text view needs "text", for example "{output}"');
    view.text = t;
    return { ok: true, value: view };
  }
  if (raw.summary !== undefined) {
    if (!Array.isArray(raw.summary) || raw.summary.length > 6) return fail('view.summary must be a list of up to 6 entries');
    view.summary = [];
    for (const s of raw.summary as unknown[]) {
      if (!isObj(s)) return fail('view.summary entries must be objects');
      const label = text(s.label, 40);
      if (!label) return fail('each view.summary entry needs a label');
      const hb = validateHideBelow(s.hideBelow, 'view.summary');
      if (!hb.ok) return hb;
      if (s.where === undefined) view.summary.push({ label, ...hb.value });
      else { const c = cond(s.where, 'view.summary "where"'); if (!c.ok) return c; view.summary.push({ label, where: c.value, ...hb.value }); }
    }
  }
  if (raw.filter !== undefined) {
    if (!isObj(raw.filter) || !Array.isArray(raw.filter.fields) || raw.filter.fields.length < 1 || raw.filter.fields.length > 10 || !raw.filter.fields.every(f => typeof f === 'string' && FIELD_RE.test(f))) {
      return fail('view.filter needs "fields": a list of field names to search');
    }
    const placeholder = raw.filter.placeholder === undefined ? undefined : text(raw.filter.placeholder, 40);
    if (placeholder === null) return fail('view.filter.placeholder is too long');
    const hb = validateHideBelow(raw.filter.hideBelow, 'view.filter');
    if (!hb.ok) return hb;
    view.filter = { fields: raw.filter.fields as string[], ...(placeholder ? { placeholder } : {}), ...hb.value };
  }
  if (raw.toggles !== undefined) {
    if (!Array.isArray(raw.toggles) || raw.toggles.length > 4) return fail('view.toggles must be a list of up to 4 entries');
    view.toggles = [];
    for (const t of raw.toggles as unknown[]) {
      if (!isObj(t) || typeof t.key !== 'string' || !ID_RE.test(t.key)) return fail('each view.toggles entry needs a "key"');
      const label = text(t.label, 40);
      if (!label) return fail('each view.toggles entry needs a label');
      const c = cond(t.hideWhen, 'view.toggles "hideWhen"');
      if (!c.ok) return c;
      const hb = validateHideBelow(t.hideBelow, 'view.toggles');
      if (!hb.ok) return hb;
      view.toggles.push({ key: t.key, label, default: t.default !== false, hideWhen: c.value, ...hb.value });
    }
  }
  if (raw.open !== undefined) {
    if (typeof raw.open !== 'string' || !ID_RE.test(raw.open)) return fail('view.open must be the id of a screen (lowercase letters, digits and underscores)');
    view.open = raw.open;
  }
  if (raw.bulk !== undefined && raw.type !== 'table') return fail('view.bulk is only for table views');
  if (raw.join !== undefined && raw.type !== 'table') return fail('view.join is only for table views');
  if (raw.expand !== undefined && raw.type !== 'table') return fail('view.expand is only for table views');
  if (raw.type === 'list') {
    if (!isObj(raw.row)) return fail('a list view needs "row"');
    const title = text(raw.row.title, 200);
    if (!title) return fail('view.row.title is required');
    const row: NonNullable<ViewSpec['row']> = { title, actions: [] };
    for (const k of ['subtitle', 'badge'] as const) {
      if (raw.row[k] !== undefined) {
        const v = text(raw.row[k], 200);
        if (!v) return fail(`view.row.${k} must be text`);
        row[k] = v;
      }
    }
    if (raw.row.badgeTitle !== undefined) {
      const v = text(raw.row.badgeTitle, 300);
      if (!v) return fail('view.row.badgeTitle must be text');
      row.badgeTitle = v;
    }
    if (raw.row.icon !== undefined) {
      const icon = text(raw.row.icon, 300);
      if (!icon || !isHttpUrlTemplate(icon)) return fail('view.row.icon must be an http(s) image URL or a template for one');
      row.icon = icon;
    }
    const image = validateImageRef(raw.row.image, 'view.row', imageActions);
    if (!image.ok) return image;
    if (image.value) row.image = image.value;
    if (raw.row.link !== undefined) {
      if (!isObj(raw.row.link)) return fail('view.row.link needs "url" and "label"');
      const url = text(raw.row.link.url, 300);
      const label = text(raw.row.link.label, 40);
      if (!url || !label) return fail('view.row.link needs "url" and "label"');
      if (!isHttpUrlTemplate(url)) return fail('view.row.link.url must be an http(s) URL or a template for one');
      row.link = { url, label };
    }
    if (raw.row.dot !== undefined) {
      const d = raw.row.dot;
      if (!isObj(d) || typeof d.field !== 'string' || !FIELD_RE.test(d.field) || !isObj(d.colors)) return fail('view.row.dot needs "field" and "colors"');
      const colors: Record<string, (typeof DOT_COLORS)[number]> = {};
      for (const [k, v] of Object.entries(d.colors)) {
        if (!(DOT_COLORS as readonly string[]).includes(String(v)) || Object.keys(d.colors).length > 30) return fail(`view.row.dot colors must be one of: ${DOT_COLORS.join(', ')}`);
        colors[k] = v as (typeof DOT_COLORS)[number];
      }
      row.dot = { field: d.field, colors };
    }
    if (raw.row.fields !== undefined) {
      const f = validateFields(raw.row.fields, 'view.row.fields');
      if (!f.ok) return f;
      row.fields = f.value;
    }
    const a = refActions(raw.row.actions, 'view.row.actions');
    if (!a.ok) return a;
    row.actions = a.value;
    const inline = validateInline(raw.row.inline, 'view.row.inline');
    if (!inline.ok) return inline;
    if (inline.value) row.inline = inline.value;
    const shb = validateHideBelow(raw.row.subtitleHideBelow, 'view.row.subtitleHideBelow');
    if (!shb.ok) return shb;
    if (shb.value.hideBelow) row.subtitleHideBelow = shb.value.hideBelow;
    view.row = row;
  } else {
    if (!Array.isArray(raw.columns) || raw.columns.length < 1 || raw.columns.length > 12) return fail('a table view needs 1-12 "columns"');
    view.columns = [];
    for (const c of raw.columns as unknown[]) {
      if (!isObj(c)) return fail('each column must be an object');
      const title = text(c.title, 40);
      const value = text(c.value, 200);
      if (!title || !value) return fail('each column needs a title and a value');
      const format = c.format === undefined ? 'text' : c.format;
      if (!(FORMATS as readonly string[]).includes(String(format))) return fail(`column format must be one of: ${FORMATS.join(', ')}`);
      const hb = validateHideBelow(c.hideBelow, `column "${title}"`);
      if (!hb.ok) return hb;
      if (c.sort !== undefined && (typeof c.sort !== 'string' || !FIELD_RE.test(c.sort))) {
        return fail(`column "${title}": "sort" must be a row field such as "size_bytes"`);
      }
      let tones: Record<string, StatTone> | undefined;
      if (c.tones !== undefined) {
        if (format !== 'badge') return fail(`column "${title}": "tones" is only for badge columns`);
        if (!isObj(c.tones) || Object.keys(c.tones).length < 1 || Object.keys(c.tones).length > 12) {
          return fail(`column "${title}": "tones" must map 1-12 badge texts to a tone`);
        }
        tones = {};
        for (const [badgeText, tone] of Object.entries(c.tones)) {
          if (!badgeText || badgeText.length > 40) return fail(`column "${title}": each badge text must be 1-40 characters`);
          if (!(STAT_TONES as readonly string[]).includes(String(tone))) return fail(`column "${title}": badge tones must be one of: ${STAT_TONES.join(', ')}`);
          tones[badgeText] = tone as StatTone;
        }
      }
      const image = validateImageRef(c.image, `column "${title}"`, imageActions);
      if (!image.ok) return image;
      view.columns.push({ title, value, format: format as (typeof FORMATS)[number], ...hb.value, ...(typeof c.sort === 'string' ? { sort: c.sort } : {}), ...(tones ? { tones } : {}), ...(image.value ? { image: image.value } : {}) });
    }
    const a = refActions(raw.rowActions, 'view.rowActions');
    if (!a.ok) return a;
    view.rowActions = a.value;
    const expand = validateExpand(raw.expand, 'view');
    if (!expand.ok) return expand;
    if (expand.value) view.expand = expand.value;
    if (raw.bulk !== undefined) {
      if (!Array.isArray(raw.bulk) || raw.bulk.length < 1 || raw.bulk.length > 10 || !raw.bulk.every(x => typeof x === 'string' && actionIds.has(x))) {
        return fail('view.bulk must list 1-10 ids of actions this widget declares');
      }
      const outside = (raw.bulk as string[]).find(id => !view.rowActions!.includes(id));
      if (outside) return fail(`view.bulk names "${outside}", which is not one of view.rowActions`);
      const notRowAction = rowTargetIds ? (raw.bulk as string[]).find(id => !rowTargetIds.has(id)) : undefined;
      if (notRowAction) return fail(`view.bulk names "${notRowAction}", which cannot run on a row (it needs a "target" or a parameter "from" a row field)`);
      view.bulk = raw.bulk as string[];
    }
    if (raw.defaultSort !== undefined) {
      if (!isObj(raw.defaultSort)) return fail('view.defaultSort must be an object like {"column": "Size", "dir": "desc"}');
      const column = text(raw.defaultSort.column, 40);
      if (!column) return fail('view.defaultSort needs "column": the title of a column');
      if (raw.defaultSort.dir !== 'asc' && raw.defaultSort.dir !== 'desc') return fail('view.defaultSort "dir" must be "asc" or "desc"');
      const target = view.columns.find(x => x.title === column);
      if (!target) return fail(`view.defaultSort names the unknown column "${column}"`);
      if (!target.sort) return fail(`view.defaultSort names the column "${column}", which has no "sort"`);
      view.defaultSort = { column, dir: raw.defaultSort.dir };
    }
    if (raw.join !== undefined) {
      if (!isObj(raw.join)) return fail('view.join must be an object');
      const path = raw.join.path;
      if (typeof path !== 'string' || !FIELD_RE.test(path)) return fail('view.join.path must be a dotted path such as "datasets.updates"');
      const on = raw.join.on;
      if (!isObj(on) || Object.keys(on).length < 1 || Object.keys(on).length > 4) return fail('view.join.on must map 1-4 fields of this table to fields of the other list');
      const pairs: Record<string, string> = {};
      for (const [baseField, otherField] of Object.entries(on)) {
        if (!FIELD_RE.test(baseField) || typeof otherField !== 'string' || !FIELD_RE.test(otherField)) {
          return fail('view.join.on maps a field name to a field name of the other list');
        }
        pairs[baseField] = otherField;
      }
      if (typeof raw.join.as !== 'string' || !ID_RE.test(raw.join.as)) return fail('view.join.as must be a field name (lowercase letters, digits and underscores)');
      view.join = { path, on: pairs, as: raw.join.as };
    }
  }
  return { ok: true, value: view };
}

/** Validate a widget's `spec`. `ownPermissions` are the permission ids the package declares. */
const METRIC_NAME_RE = /^[a-z][a-z0-9_*]{0,30}(\.[a-z0-9_*]{1,30}){1,3}$/;

function validateMetrics(raw: unknown, packageId: string | undefined): Validated<MetricSpec[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) return fail('"metrics" must be a list of 1-20 statistics');
  const out: MetricSpec[] = [];
  const seen = new Set<string>();
  const limit = (v: unknown, name: string, max: number): Validated<number | undefined> => {
    if (v === undefined) return { ok: true, value: undefined };
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) return fail(`metric "${name}": retention must be a whole number from 1 to ${max}`);
    return { ok: true, value: v };
  };
  for (const m of raw as unknown[]) {
    if (!isObj(m)) return fail('each metric must be an object');
    const name = typeof m.name === 'string' ? m.name : '';
    if (!METRIC_NAME_RE.test(name)) return fail(`metric name "${name}" must look like "cpu.usage" or "mypkg.running" (lowercase, digits, underscores, dots; "*" only in a built-in metric name)`);
    if (seen.has(name)) return fail(`metric "${name}" is listed twice`);
    seen.add(name);
    const item: MetricSpec = { name };
    if (m.label !== undefined) { const l = text(m.label, 60); if (!l) return fail(`metric "${name}": label must be text`); item.label = l; }
    if (m.unit !== undefined) { const u = text(m.unit, 12); if (!u) return fail(`metric "${name}": unit must be short text`); item.unit = u; }
    const raw_ = limit(m.rawHours, name, 24 * 90); if (!raw_.ok) return raw_; if (raw_.value) item.rawHours = raw_.value;
    const d5 = limit(m.rollup5mDays, name, 365); if (!d5.ok) return d5; if (d5.value) item.rollup5mDays = d5.value;
    const d1 = limit(m.rollup1hDays, name, 3650); if (!d1.ok) return d1; if (d1.value) item.rollup1hDays = d1.value;
    if (m.from !== undefined) {
      if (!isObj(m.from)) return fail(`metric "${name}": "from" must be an object`);
      if (name.includes('*')) return fail(`metric "${name}": a metric computed from the data cannot use "*" in its name`);
      if (packageId && !name.startsWith(`${packageId}.`)) return fail(`metric "${name}": metrics computed from the data must start with "${packageId}."`);
      const agg = String(m.from.agg);
      if (!(METRIC_AGGS as readonly string[]).includes(agg)) return fail(`metric "${name}": from.agg must be one of: ${METRIC_AGGS.join(', ')}`);
      const field = m.from.field === undefined ? undefined : (typeof m.from.field === 'string' && FIELD_RE.test(m.from.field) ? m.from.field : null);
      if (field === null) return fail(`metric "${name}": from.field must be a field name`);
      if (agg !== 'count' && !field) return fail(`metric "${name}": "${agg}" needs from.field`);
      let where: Cond | undefined;
      if (m.from.where !== undefined) { const c = cond(m.from.where, `metric "${name}" "where"`); if (!c.ok) return c; where = c.value; }
      // The rows to aggregate: the widget's data, or the list at this dotted path inside it (version 2 data is often an object).
      const from = m.from.path === undefined ? undefined : (typeof m.from.path === 'string' && FIELD_RE.test(m.from.path) ? m.from.path : null);
      if (from === null) return fail(`metric "${name}": from.path must be a dotted path into the data`);
      item.from = { agg: agg as (typeof METRIC_AGGS)[number], ...(field ? { field } : {}), ...(from ? { path: from } : {}), ...(where ? { where } : {}) };
    }
    out.push(item);
  }
  return { ok: true, value: out };
}

/**
 * Level 35: the busy guard. Its script must be askable with no caller input (every parameter comes from `args` or has a
 * default), and it never takes a permission of its own: the action that asks it decides who may act.
 */
function validateGuard(raw: unknown, scripts: Record<string, ScriptSpec>): Validated<GuardSpec> {
  if (!isObj(raw)) return fail('"guard" must be an object');
  if (typeof raw.script !== 'string' || !(raw.script in scripts)) return fail('guard.script must name one of the package scripts');
  const script = scripts[raw.script];
  let args: Record<string, string> | undefined;
  if (raw.args !== undefined) {
    if (!isObj(raw.args)) return fail('guard.args must map script parameters to settings');
    const entries = Object.entries(raw.args);
    if (entries.length > 16) return fail('guard.args may map at most 16 parameters');
    args = {};
    for (const [name, path] of entries) {
      if (!(name in script.params)) return fail(`the guard script "${raw.script}" has no parameter "${name}"`);
      if (typeof path !== 'string' || !path.startsWith('config.') || !FIELD_RE.test(path)) return fail(`guard.args.${name} must be a setting such as "config.target"`);
      args[name] = path;
    }
  }
  const missing = Object.entries(script.params).filter(([name, p]) => !args?.[name] && p.default === undefined);
  if (missing.length) {
    return fail(`the guard script "${raw.script}" must take "${missing[0][0]}" from guard.args or declare a default (a guard is asked without a caller)`);
  }
  let when: Cond | undefined;
  if (raw.when !== undefined) {
    const c = cond(raw.when, 'guard "when"');
    if (!c.ok) return c;
    when = c.value;
  }
  const timeoutSec = raw.timeoutSec === undefined ? undefined : intIn(raw.timeoutSec, 1, 20, 5);
  if (timeoutSec === null) return fail('guard.timeoutSec must be a whole number from 1 to 20');
  return {
    ok: true,
    value: { script: raw.script, ...(args && Object.keys(args).length ? { args } : {}), ...(when ? { when } : {}), ...(timeoutSec !== undefined ? { timeoutSec } : {}) },
  };
}

/**
 * Level 36: the camera a widget offers. Every parameter of its script must come from the widget's settings (`args`) or
 * from the script's own default, except `interval_ms` and `count`, which core always supplies: a caller never chooses
 * what the camera script is asked for. `permission` must be one of the package's own permissions, and `status` must name
 * one of the widget's datasets.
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
    const given: Record<string, number | string> = {};
    for (const key of ['everySec', 'keepEverySec', 'keepDays', 'maxMb'] as const) {
      const v = raw.record[key];
      if (v === undefined) continue;
      if (typeof v === 'number' && Number.isFinite(v)) { given[key] = v; continue; }
      if (typeof v === 'string' && (v.startsWith('config.') || v.startsWith('data.')) && FIELD_RE.test(v)) { given[key] = v; continue; }
      return fail(`camera.record.${key} must be a number or a "config."/"data." setting`);
    }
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

export function validateWidgetSpec(raw: unknown, ownPermissions: readonly string[], packageId?: string, credentialKinds: readonly string[] = []): Validated<WidgetSpec> {
  if (!isObj(raw)) return fail('"spec" must be an object');
  if (raw.version !== 1 && raw.version !== 2) return fail('spec.version must be 1 or 2');
  const v2on = raw.version === 2;
  if (!v2on) {
    for (const k of ['scripts', 'state', 'lookups', 'datasets', 'screens', 'menu', 'guard', 'camera'] as const) if (raw[k] !== undefined) return fail(`"${k}" needs spec version 2`);
  }
  let looks: LooksSpec | undefined;
  if (raw.looks !== undefined) {
    const l = validateLooks(raw.looks);
    if (!l.ok) return l;
    looks = l.value;
  }
  const density = validateDensity(raw.density);
  if (!density.ok) return density;
  const own = new Set(ownPermissions);
  const kinds = new Set(credentialKinds);
  const scripts = v2on ? validateScripts(raw.scripts) : { ok: true as const, value: {} as Record<string, ScriptSpec> };
  if (!scripts.ok) return scripts;
  const v2 = v2on ? { scripts: scripts.value } : undefined;
  const data = validateData(raw.data, own, v2);
  if (!data.ok) return data;
  const actions: ActionSpec[] = [];
  const ids = new Set<string>();
  if (raw.actions !== undefined) {
    if (!Array.isArray(raw.actions) || raw.actions.length > 64) return fail('"actions" must be a list of up to 64 actions');
    for (const a of raw.actions) {
      const v = validateAction(a, own, v2, kinds);
      if (!v.ok) return v;
      if (ids.has(v.value.id)) return fail(`action "${v.value.id}" is listed twice`);
      ids.add(v.value.id);
      actions.push(v.value);
    }
  }
  // Actions that can be aimed at a row: a resource target, or a parameter taken from a row field.
  const rowTargetIds = new Set(actions
    .filter(a => a.target || Object.values(a.params).some(p => p.from))
    .map(a => a.id));
  const allowGates = raw.reachability !== undefined;
  // A row or column picture may only point at a download action whose stream is an image (level 36).
  const imageActions = new Map(actions
    .filter(a => a.kind === 'download' && /^image\//i.test(String(a.stream?.type ?? '')))
    .map(a => [a.id, a]));
  const uploadActions = new Map(actions.filter(a => a.kind === 'upload').map(a => [a.id, a]));
  const view = validateView(raw.view, ids, v2on, rowTargetIds, kinds, allowGates, imageActions, uploadActions);
  if (!view.ok) return view;
  const state = v2on ? validateState(raw.state, scripts.value, kinds) : { ok: true as const, value: undefined };
  if (!state.ok) return state;
  const lookups = v2on ? validateLookups(raw.lookups) : { ok: true as const, value: {} as Record<string, LookupSpec> };
  if (!lookups.ok) return lookups;
  const datasets = v2on ? validateDatasets(raw.datasets, scripts.value, own, kinds) : { ok: true as const, value: {} as Record<string, DatasetSpec> };
  if (!datasets.ok) return datasets;
  for (const a of actions) {
    for (const id of a.invalidates ?? []) {
      if (!(id in datasets.value)) return fail(`action "${a.id}": "invalidates" names the dataset "${id}", which is not declared`);
    }
  }
  const actionsById = new Map(actions.map(a => [a.id, a]));
  for (const a of actions) {
    if (!a.followUp) continue;
    const f = actionsById.get(a.followUp);
    if (!f) return fail(`action "${a.id}": "followUp" names "${a.followUp}", which is not an action`);
    if (f.id === a.id) return fail(`action "${a.id}": "followUp" cannot name itself`);
    if (f.kind !== 'script') return fail(`action "${a.id}": "followUp" must name a script action`);
    if (f.job) return fail(`action "${a.id}": "followUp" must name a synchronous action (no "job": true)`);
    if (f.permission !== a.permission) return fail(`action "${a.id}": "followUp" must name an action with the same permission`);
    if (f.followUp) return fail(`action "${a.id}": "followUp" cannot chain (the target has its own followUp)`);
  }
  const screens = v2on
    ? validateScreens(raw.screens, actions, datasets.value, scripts.value, inner => validateView(inner, ids, true, rowTargetIds, kinds, allowGates, imageActions, uploadActions), validateFields, kinds, allowGates)
    : { ok: true as const, value: {} as Record<string, ScreenSpec> };
  if (!screens.ok) return screens;
  for (const a of actions) if (a.kind === 'screen' && !(a.screen! in screens.value)) return fail(`action "${a.id}": the screen "${a.screen}" is not declared`);
  // A settings write may not touch a key an editor declares as secret/sealed (its values never come back from the host).
  const secretKeys = new Set([
    ...secretSettingKeys(view.value.blocks),
    ...Object.values(screens.value).flatMap(sc => secretSettingKeys(sc.blocks)),
  ]);
  for (const a of actions) {
    if (a.stores !== 'config') continue;
    for (const key of Object.keys(a.configMap ?? {})) {
      if (secretKeys.has(key)) return fail(`action "${a.id}": "configMap" may not write the secret setting "${key}"`);
    }
  }
  const menu = v2on ? validateMenu(raw.menu, screens.value, own) : { ok: true as const, value: [] as MenuEntry[] };
  if (!menu.ok) return menu;
  let stacks: StacksSpec | undefined;
  if (raw.stacks !== undefined) {
    if (!v2on) return fail('"stacks" needs spec version 2');
    const s = validateStacks(raw.stacks, actions, datasets.value);
    if (!s.ok) return s;
    stacks = s.value;
  }
  let setup: SetupSpec | undefined;
  if (raw.setup !== undefined) {
    if (!v2on) return fail('"setup" needs spec version 2');
    const s = validateSetup(raw.setup, actions, datasets.value);
    if (!s.ok) return s;
    setup = s.value;
  }
  const schedules = raw.schedules !== undefined && !v2on
    ? fail('"schedules" needs spec version 2')
    : validateSchedules(raw.schedules, actions, datasets.value, scripts.value);
  if (!schedules.ok) return schedules;
  const reachability = raw.reachability !== undefined && !v2on
    ? fail('"reachability" needs spec version 2')
    : validateReachability(raw.reachability, actions, datasets.value, screens.value, scripts.value);
  if (!reachability.ok) return reachability;
  let ownership: OwnershipSpec | undefined;
  if (raw.ownership !== undefined) {
    if (!v2on) return fail('"ownership" needs spec version 2');
    if (!isObj(raw.ownership)) return fail('"ownership" must be an object');
    if (typeof raw.ownership.scan !== 'string' || !(raw.ownership.scan in scripts.value)) return fail('ownership.scan must name one of the package scripts');
    if (Object.keys(scripts.value[raw.ownership.scan].params).length) return fail('ownership.scan must be a script without parameters');
    if (raw.ownership.remove !== undefined && (typeof raw.ownership.remove !== 'string' || !(raw.ownership.remove in scripts.value))) {
      return fail('ownership.remove must name one of the package scripts');
    }
    const intervalSec = raw.ownership.intervalSec === undefined ? undefined : intIn(raw.ownership.intervalSec, 30, 86400, 300);
    if (intervalSec === null) return fail('ownership.intervalSec must be 30-86400');
    ownership = {
      scan: raw.ownership.scan,
      ...(raw.ownership.remove !== undefined ? { remove: raw.ownership.remove } : {}),
      ...(intervalSec !== undefined ? { intervalSec } : {}),
    };
  }
  let metrics: MetricSpec[] | undefined;
  if (raw.metrics !== undefined) {
    const m = validateMetrics(raw.metrics, packageId);
    if (!m.ok) return m;
    metrics = m.value;
  }
  let guard: GuardSpec | undefined;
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
  }
  return {
    ok: true,
    value: {
      version: raw.version, data: data.value, view: view.value, actions, ...(metrics ? { metrics } : {}), ...(looks ? { looks } : {}), ...(density.value ? { density: density.value } : {}),
      ...(Object.keys(scripts.value).length ? { scripts: scripts.value } : {}),
      ...(state.value ? { state: state.value } : {}),
      ...(Object.keys(lookups.value).length ? { lookups: lookups.value } : {}),
      ...(Object.keys(datasets.value).length ? { datasets: datasets.value } : {}),
      ...(Object.keys(screens.value).length ? { screens: screens.value } : {}),
      ...(menu.value.length ? { menu: menu.value } : {}),
      ...(stacks ? { stacks } : {}),
      ...(setup ? { setup } : {}),
      ...(schedules.value.length ? { schedules: schedules.value } : {}),
      ...(reachability.value ? { reachability: reachability.value } : {}),
      ...(ownership ? { ownership } : {}),
      ...(guard ? { guard } : {}),
      ...(camera ? { camera } : {}),
    },
  };
}

/**
 * A package that manages Compose stacks says how, so Bosun can import stacks that another tool (Portainer) created without
 * knowing the package: `list` (a dataset of the host's stacks with `name` and `source`, where "external" means not this
 * package's), `deploy` / `deployPrivileged` (actions taking name, source, yaml, env, repo, branch, file, pull, override),
 * `guard` (an action taking `name` that restarts the stack from its stored files once something else has stopped it),
 * `export` (a dataset taking `name` that writes one container as a compose file) and `fields` (the data row fields naming a
 * container's id, name, state, project and service).
 */
export interface StacksSpec {
  list: string; deploy: string; deployPrivileged?: string; guard: string; export?: string;
  /** An action taking name, service, image and as: pull image, tag it as s and re-create that service (self-update). */
  retag?: string;
  /**
   * Deploy actions (same parameters as deploy / deployPrivileged) that store the stack and start it from a job on the host after
   * the action has answered. With them, a node's own stack (the Bosun that asks) can be imported on that same node.
   */
  deployLater?: string;
  deployPrivilegedLater?: string;
  fields: { id: string; name: string; state: string; project: string; service: string };
}

/**
 * Software a widget can install on a host ("Set up this server" on the server's page): `detect` is a dataset answering one
 * object `{ installed: boolean, running?, version?, supported?, system?, note? }`, `install` a runnable action without
 * parameters (usually a job). Core lists every installed widget's setup for a server; it never knows what is installed.
 */
export interface SetupSpec { label: string; description?: string; detect: string; install: string }

function validateSetup(raw: unknown, actions: ActionSpec[], datasets: Record<string, DatasetSpec>): Validated<SetupSpec> {
  if (!isObj(raw)) return fail('"setup" must be an object');
  if (typeof raw.label !== 'string' || !raw.label.trim() || raw.label.length > 60) return fail('setup.label must be 1-60 characters');
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 300)) return fail('setup.description must be at most 300 characters');
  if (typeof raw.detect !== 'string' || !(raw.detect in datasets)) return fail('setup.detect must name one of the widget\'s datasets');
  const a = actions.find(x => x.id === raw.install);
  if (!a || (a.kind !== 'script' && a.kind !== 'command')) return fail('setup.install must name one of the widget\'s runnable actions');
  if (a.params && Object.values(a.params).some(p => p.default === undefined && !p.from)) return fail('setup.install must be an action that needs no parameters');
  return { ok: true, value: { label: raw.label.trim(), ...(raw.description ? { description: String(raw.description) } : {}), detect: raw.detect, install: String(raw.install) } };
}

function validateStacks(raw: unknown, actions: ActionSpec[], datasets: Record<string, DatasetSpec>): Validated<StacksSpec> {
  if (!isObj(raw)) return fail('"stacks" must be an object');
  const action = (k: string, optional = false): Validated<string | undefined> => {
    const v = raw[k];
    if (v === undefined && optional) return { ok: true, value: undefined };
    if (typeof v !== 'string' || !actions.some(a => a.id === v && (a.kind === 'script' || a.kind === 'command'))) return fail(`stacks.${k} must name one of the widget's runnable actions`);
    return { ok: true, value: v };
  };
  const dataset = (k: string, optional = false): Validated<string | undefined> => {
    const v = raw[k];
    if (v === undefined && optional) return { ok: true, value: undefined };
    if (typeof v !== 'string' || !(v in datasets)) return fail(`stacks.${k} must name one of the widget's datasets`);
    return { ok: true, value: v };
  };
  const list = dataset('list'); if (!list.ok) return list;
  const deploy = action('deploy'); if (!deploy.ok) return deploy;
  const priv = action('deployPrivileged', true); if (!priv.ok) return priv;
  const guard = action('guard'); if (!guard.ok) return guard;
  const exp = dataset('export', true); if (!exp.ok) return exp;
  const retag = action('retag', true); if (!retag.ok) return retag;
  const later = action('deployLater', true); if (!later.ok) return later;
  const privLater = action('deployPrivilegedLater', true); if (!privLater.ok) return privLater;
  const f = raw.fields;
  if (!isObj(f) || !['id', 'name', 'state', 'project', 'service'].every(k => typeof f[k] === 'string' && FIELD_RE.test(f[k] as string))) {
    return fail('stacks.fields must name the row fields id, name, state, project and service');
  }
  return {
    ok: true,
    value: {
      list: list.value!, deploy: deploy.value!, ...(priv.value ? { deployPrivileged: priv.value } : {}), guard: guard.value!, ...(exp.value ? { export: exp.value } : {}), ...(retag.value ? { retag: retag.value } : {}),
      ...(later.value ? { deployLater: later.value } : {}), ...(privLater.value ? { deployPrivilegedLater: privLater.value } : {}),
      fields: { id: String(f.id), name: String(f.name), state: String(f.state), project: String(f.project), service: String(f.service) },
    },
  };
}

/** Does a row satisfy a condition? Used by the view and, for toggles and summaries, the renderer. */
export function evalCond(c: Cond, row: unknown): boolean {
  if (c.all) return c.all.every(x => evalCond(x, row));
  if (c.any) return c.any.some(x => evalCond(x, row));
  if (c.not) return !evalCond(c.not, row);
  if (c.field === undefined && !c.count?.path) return false;
  let v = c.field === undefined ? undefined : getPath(row, c.field);
  if (c.count) {
    const base = c.count.path ? getPath(row, c.count.path) : v;
    const rows = Array.isArray(base) ? base : base === null || base === undefined ? [] : [base];
    v = c.count.where ? rows.filter(r => evalCond(c.count!.where!, r)).length : rows.length;
  }
  const num = Number(v);
  const isNum = v !== undefined && v !== null && v !== '' && Number.isFinite(num);
  if (c.gt !== undefined) return isNum && num > c.gt;
  if (c.gte !== undefined) return isNum && num >= c.gte;
  if (c.lt !== undefined) return isNum && num < c.lt;
  if (c.lte !== undefined) return isNum && num <= c.lte;
  if (c.newerThan !== undefined) return isNewerVersion(v, getPath(row, c.newerThan));
  if (c.exists !== undefined) return (v !== undefined && v !== null && v !== '') === c.exists;
  if (c.equals !== undefined) return v === c.equals || (v !== undefined && v !== null && String(v) === String(c.equals));
  if (c.notEquals !== undefined) return !(v === c.notEquals || (v !== undefined && v !== null && String(v) === String(c.notEquals)));
  if (c.in !== undefined) return c.in.some(x => v === x || (v !== undefined && v !== null && String(v) === String(x)));
  return false;
}

/** Is `candidate` a newer x.y.z version than `current`? False when either has no version. */
export function isNewerVersion(candidate: unknown, current: unknown): boolean {
  const parse = (v: unknown) => { const m = String(v ?? '').match(/(\d+)\.(\d+)\.(\d+)/); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  const parts = path.split('.');
  for (let i = 0; i < parts.length; i++) {
    if (cur === null || typeof cur !== 'object') return undefined;
    // A data key may itself contain dots (metric names such as "cpu.usage"); the longest
    // remaining path that is a real key wins, so `metrics.cpu.usage` reaches it.
    const rest = parts.slice(i).join('.');
    if (Object.prototype.hasOwnProperty.call(cur, rest)) return (cur as Obj)[rest];
    if (!Object.prototype.hasOwnProperty.call(cur, parts[i])) return undefined;
    cur = (cur as Obj)[parts[i]];
  }
  return cur;
}

/**
 * Fill `{field}` references from a row (unknown fields become empty text). Single braces only; `{{` is not special here.
 * A segment after the first may be an array index (`{data.disks.0.mountPoint}`).
 */
export function fillTemplate(template: string, row: unknown): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*(?:\.(?:[A-Za-z_][A-Za-z0-9_]*|\d+))*)\}/g, (_, path: string) => {
    const v = getPath(row, path);
    if (v === undefined || v === null) return '';
    if (Array.isArray(v) && v.every(x => typeof x !== 'object' || x === null)) return v.join(', ');
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

/** The note the browser shows for an action a Windows (PowerShell family) host cannot run. */
export const WINDOWS_UNAVAILABLE: Unavailable = { when: { field: 'platform.family', equals: 'powershell' }, message: 'Not supported on Windows hosts yet' };

function scriptRunsOnWindows(spec: WidgetSpec, id: string | undefined): boolean {
  if (!id) return true;
  const script = spec.scripts?.[id];
  return !!script && scriptFileFor(script, 'windows') !== null;
}

/**
 * Does this action have an implementation for a Windows host? A command action needs a `windows` command; a script
 * action needs a Windows file for every script it runs (one variant is enough); a screen or power action runs nothing
 * on the host. A terminal action is offered or hidden by the host's capabilities instead.
 */
export function actionRunsOnWindows(spec: WidgetSpec, action: ActionSpec): boolean {
  if (action.kind === 'screen' || action.kind === 'power') return true;
  if (action.kind === 'command') return commandForPlatform(action, 'windows') !== null;
  if (action.stream && !scriptRunsOnWindows(spec, action.stream.script)) return false;
  if (action.followUp && !scriptRunsOnWindows(spec, action.followUp)) return false;
  if (action.post?.script && !scriptRunsOnWindows(spec, action.post.script)) return false;
  if (action.display) {
    for (const id of [action.display.script, action.display.screenshot, action.display.input]) {
      if (id && !scriptRunsOnWindows(spec, id)) return false;
    }
  }
  if (action.terminal?.check && !scriptRunsOnWindows(spec, action.terminal.check)) return false;
  if (action.variants?.length) {
    return action.variants.some(v => scriptRunsOnWindows(spec, v.script) && scriptRunsOnWindows(spec, v.before?.script));
  }
  return true;
}

/**
 * The part of a spec the browser needs: how to draw the widget and which actions exist, but
 * not the commands that implement them.
 */
export function publicSpec(spec: WidgetSpec): Omit<WidgetSpec, 'data' | 'actions' | 'scripts' | 'state' | 'lookups' | 'datasets' | 'guard'> & {
  data: { source: DataSpec['source'] };
  actions: (Omit<ActionSpec, 'command' | 'commands' | 'as' | 'timeoutSec' | 'variants' | 'terminal' | 'post' | keyof ActionCommandAliases> & { variants?: { when?: Cond }[]; terminal?: { ref: string; refPattern: string; session?: string } })[];
  /** The permission of each dataset, so a screen can skip one the person may not load. */
  datasetPermissions?: Record<string, string>;
} {
  // Scripts, the state probe, lookups and the arguments of script variants are never sent to the browser; it only
  // gets what it needs to draw the widget and to decide which actions to offer (a variant's condition).
  const datasetPermissions = Object.fromEntries(Object.entries(spec.datasets ?? {}).filter(([, d]) => d.permission).map(([id, d]) => [id, d.permission!]));
  return {
    version: spec.version,
    view: spec.view,
    ...(Object.keys(datasetPermissions).length ? { datasetPermissions } : {}),
    ...(spec.density ? { density: spec.density } : {}),
    ...(spec.screens ? { screens: spec.screens } : {}),
    ...(spec.menu ? { menu: spec.menu } : {}),
    ...(spec.reachability ? { reachability: spec.reachability } : {}),
    data: { source: spec.data.source },
    actions: spec.actions.map(a => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { as, timeoutSec, variants, terminal, post, ...rest } = withoutCommandFields(a);
      return {
        ...rest,
        ...(variants ? { variants: variants.map(v => (v.when ? { when: v.when } : {})) } : {}),
        ...(terminal ? { terminal: { ref: terminal.ref, refPattern: terminal.refPattern, ...(terminal.session ? { session: terminal.session } : {}) } } : {}),
        ...(actionRunsOnWindows(spec, a) ? {} : { unavailable: WINDOWS_UNAVAILABLE }),
      };
    }),
  };
}
