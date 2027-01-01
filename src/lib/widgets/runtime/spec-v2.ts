/**
 * Widget spec version 2: what a package can add on top of version 1 so that a whole widget, with its own logic and
 * screens, lives in its package and nothing about it is built into Bosun.
 *
 *  - `scripts`   host scripts shipped in the package (one file per platform), run as a declared account with
 *                declared, strictly typed parameters (passed as data, never pasted into the script text)
 *  - `state`     a probe script the poller runs on the host now and then; its `key=value` output is the widget's state
 *  - `lookups`   HTTP GETs of fixed https URLs (hosts declared in the manifest) whose result is a single value
 *  - actions     of kind `script`: variants chosen by conditions, optionally a long-running job
 *  - view        `layout`: sections (collapsible, with badges), key/value lists, notices, buttons, forms, selects and
 *                job progress around the usual list/table/fields/chart/text views
 *
 * Nothing here runs package code inside Bosun or the browser: everything a package does to a host is one of its
 * reviewed scripts. Pure (no I/O).
 */
import type { ActionSpec, Cond, FieldSpec, ParamSpec, RunAs, ViewSpec } from './spec';
import { validateHideBelow, validateHideBelowHeight, validateShowBelowHeight, type WidgetSize } from './size';
import {
  validateBlockSizing, validateDecimals, validateEmphasis, validateGaugeThickness,
  type BlockSize, type Emphasis, type GaugeThickness, type MinItemWidth,
} from './sizing';
import { validateThresholds, type Thresholds } from './thresholds';
import { validateTrend, type TrendSpec } from './trends';
import { validateGaugeItem, type GaugeItem } from './gauges';
import { validateMeters, type MeterItem, type MeterLayout, type MeterShape } from './meters';
import { validateExpand, type ExpandSpec } from './expand';
import { VALUE_FORMATS, type ValueFormat } from './number-format';
import { cond, condScoped, fail, FIELD_RE, ID_RE, intIn, isObj, PARAM_RE, text, validateParam, type Obj, type Validated } from './spec-util';
import { MAX_INCLUDES } from './script-compose';
import { mergeScriptFiles, legacyFileFields } from './legacy-keys';
import { isPlatformId, scriptExtensionFor } from './platform-ids';

export const SCRIPT_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
// Every action that needs the privileged account has its own `_service` script, so the File Manager's read, write,
// archive, ACL and transfer scripts reach 52 entries.
export const MAX_SCRIPTS = 60;
export const MAX_BLOCKS = 60;
const MAX_BLOCK_DEPTH = 5;
const BADGE_COLORS = ['green', 'amber', 'red', 'gray', 'blue'] as const;
const LITERAL_RE = /^[A-Za-z0-9_.:/ -]{0,100}$/;
const STATE_KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;
const IPV4_RE = /^[0-9]+(\.[0-9]+){3}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** A whole value that is one placeholder, `{data.camera.rotation}`: the only template a number or a flag may be. */
const PLACEHOLDER_RE = /^\{[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*\}$/;

/** The path inside a whole-placeholder template, or null when the value is not one. */
const templateOf = (value: string): string | null => (PLACEHOLDER_RE.test(value) ? value.slice(1, -1) : null);

/** Level 19: package files prepended to a script's text before it runs (see script-compose.js). Level 26 keys are platform ids. */
export type ScriptInclude = Record<string, string[]>;

export interface ScriptSpec {
  as: RunAs;
  timeoutSec: number;
  /** Level 26: package file per platform id; a script need not exist on every platform. */
  files?: Record<string, string>;
  /** Aliases of `files.linux` / `files.windows`, kept on the parsed spec for older consumers. */
  linux?: string;
  windows?: string;
  /** Package files prepended to the script's text, in order, after its shebang or first comment line. */
  include?: ScriptInclude;
  params: Record<string, ParamSpec>;
  /** Secrets of the package (declared in its manifest) this script receives as BOSUN_SECRET_<id> (POSIX hosts only). */
  secrets?: string[];
}

export type StateFieldType = 'string' | 'number' | 'boolean';

export interface StateSpec {
  /** A key of `scripts`. */
  script: string;
  periodSec: number;
  initialDelaySec: number;
  /** Reuse a registry digest another host looked up within this many seconds (`runtime: "registry"`). */
  cacheSec?: number;
  fields: Record<string, StateFieldType>;
  /** Credentials the state script receives (see credentials-schema.ts); they reach it as BOSUN_CRED_* only. */
  credentials?: CredentialUse[];
  /** The script lists local data only; Bosun asks the registry itself with the shared digest cache (`registry`). */
  runtime?: 'registry';
  /**
   * Level 20: run this probe only while the condition holds, evaluated per widget instance against `{ config, server }`.
   * A probe with a `when` is kept per widget instance, so two instances of the widget can need it differently.
   */
  when?: Cond;
}

export interface LookupSpec {
  url: string;
  /** Dotted path into the JSON answer. */
  path: string;
  /** Optional regular expression with one capture group applied to the value (for example the x.y.z of a tag). */
  match?: string;
  ttlSec: number;
}

export interface ActionVariant {
  when?: Cond;
  script: string;
  /** Script parameter -> where its value comes from: `param.<action parameter>` or a path into the context. */
  args: Record<string, string>;
  /** Credentials this variant's script receives (see credentials-schema.ts); they reach it as BOSUN_CRED_* only. */
  credentials?: CredentialUse[];
  /** A package script to run before the main one; the action fails without running the main script when it fails. */
  before?: { script: string; args: Record<string, string>; credentials?: CredentialUse[] };
}

/**
 * One credential an action variant or dataset hands to its script. The entry is picked once, on the server: a pinned
 * entry id, the longest match for a URL, or the server's default. Only that entry's fields reach the script.
 */
export interface CredentialUse {
  /** A credential kind the package declares. */
  kind: string;
  /** Script parameter naming a pinned entry id (empty or "auto" means automatic). */
  entry?: string;
  /** Script parameter naming a repository URL to match (with `match.url` in the manifest). */
  url?: string;
  /** Script parameter naming an image reference; the entry whose registry host matches is used. */
  image?: string;
  /**
   * Every entry of this kind that applies to the server, in one newline-separated list in
   * `BOSUN_CRED_<KIND>_LIST` (one line per entry, field values in the kind's field order, tab-separated). The script
   * picks the entry it needs (for example by the registry of each image it touches).
   */
  all?: boolean;
  /** Use the server's default entry of this kind. */
  default?: boolean;
  /**
   * Refuse to run when no entry is found (default: true for `default`, false for a URL match so public repositories
   * work without a credential).
   */
  required?: boolean;
}

export interface Badge { text: string; color: (typeof BADGE_COLORS)[number]; when?: Cond }

export interface FormField {
  name: string;
  label: string;
  input: 'number' | 'text' | 'select';
  /** Path into the context holding the current value. */
  value?: string;
  placeholder?: string;
  help?: string;
  options?: { value: string; label: string }[];
}

export const STAT_TONES = ['warning', 'danger', 'success'] as const;
export type StatTone = (typeof STAT_TONES)[number];

/** Count the rows of a list instead of reading one value: `path` (default: the widget's data) and an optional filter. */
export interface StatCount {
  path?: string;
  where?: Cond;
}

/**
 * One card of a `stat` block. `value` and `sub` are templates over the screen's context (like other blocks). `tone` is
 * a fixed tone, or a map of tones to conditions whose first matching entry colours the number. `tab` names a tab of the
 * same screen: clicking the card switches to it (and updates `?tab=` on a page). `bar` is a template that gives 0-100
 * for a thin bar under the number, `unit` is appended to it, `trend` draws a small line of the metric's history and
 * `thresholds` colour the number and bar. `count` makes the number the size of a list (or of the rows matching `where`).
 * `format` writes the value as a byte count, a rate, MB, °C or a duration, as the list and table views do.
 */
export interface StatItem {
  label: string;
  value?: string;
  count?: StatCount;
  sub?: string;
  tone?: StatTone | Partial<Record<StatTone, Cond>>;
  tab?: string;
  bar?: string;
  unit?: string;
  trend?: TrendSpec;
  thresholds?: Thresholds;
  /** How many decimals the value shows (0-3); a `%` value defaults to at most one. */
  decimals?: number;
  /** `muted` dims a secondary item's value. */
  emphasis?: Emphasis;
  format?: ValueFormat;
  /** Level 11: the item shows only while this condition holds (read against the screen's context). */
  when?: Cond;
  /** Level 11: fallbacks tried in order when this item's `when` does not hold; the first one that does is drawn. */
  alternatives?: StatItem[];
  /** Level 25: the whole tile (with its alternatives) is left out while the widget is narrower or shorter than these classes. */
  hideBelow?: WidgetSize;
  hideBelowHeight?: WidgetSize;
}

/** One `label value` pair of an `info` block or of a block's `footer`. `when` hides the pair when it does not hold. */
export interface InfoItem {
  label: string;
  /** A template over the screen's context. */
  value: string;
  /** Level 12: write the value like a field (a byte count, a rate, a duration, a percentage ...). */
  format?: ValueFormat;
  when?: Cond;
}

export const EDITOR_INPUTS = ['text', 'number', 'select', 'checkbox', 'textarea', 'lines', 'pairs', 'rows', 'button', 'catalog', 'heading'] as const;

/** Level 28: the catalogues a `catalog` field can search. Each is a core API that lists items and answers a form `fill`. */
export const EDITOR_CATALOGS = ['app-sources'] as const;

/** Checks the renderer applies to a box before it lets the form be sent. */
export const EDITOR_VALIDATORS = ['memory', 'cpus', 'port', 'duration', 'number', 'yaml'] as const;
export type EditorValidator = (typeof EDITOR_VALIDATORS)[number];

/** One column of a `rows` field: a labelled box (text, number or a drop-down). */
export interface RowColumn {
  name: string;
  label: string;
  input: 'text' | 'number' | 'select';
  placeholder?: string;
  options?: { value: string; label: string }[];
  /** The value of a new row, and of a stored line that lacks this column. */
  default?: string;
  /** Suggestions for a text column from a list in the context (a datalist): `path` to the list, `value` the field of each item. */
  suggest?: { path: string; value: string };
  /** A select column whose options are the ones the row field's `remote` found (the services of a compose file). */
  remote?: boolean;
  /** Level 14: hidden behind "More" (a setting most people do not need, such as a host address). */
  advanced?: boolean;
  /** Level 14: a text column with a picker: the suggestions and a "New ..." entry that types a new value. */
  custom?: string;
  /** Level 14: a check the renderer applies to this column. */
  validate?: EditorValidator;
}

/** One tab of an `editor` block: the fields whose `tab` names it are shown together, with a badge of how many are set. */
export interface EditorTab { id: string; label: string }

/** How the settings become a command line, for the editor's Review panel (nothing here is run). */
export interface EditorPreview {
  /** The command before the settings (`docker run -d`). */
  program: string;
  /** Settings key -> the flag that takes its value (`port` -> `--publish`). */
  settings?: Record<string, string>;
  /** Settings key -> a flag written alone when the value is `true` (`tty` -> `--tty`). */
  flags?: Record<string, string>;
  /** A field naming the entrypoint: its first line becomes `--entrypoint`, the rest follow the image. */
  entrypoint?: string;
  /** A field naming the image (the entrypoint's remaining arguments follow it). */
  image?: string;
  /** Fields written at the end, after the options (the image, then the command). */
  args?: string[];
}

/** The Review panel of an editor: the command that will run, the text of a field, or a summary template. */
export interface EditorReview {
  label: string;
  /** A field whose text is shown as it is (a compose file). */
  text?: string;
  /** A `{template}` filled from the form's values (`{values.name}`). */
  template?: string;
  /** The command the settings become. */
  preview?: EditorPreview;
  /** Show the tab only while this holds (it reads `values.<field>`). */
  when?: Cond;
}

/**
 * How the columns of a row become one line of the settings blob (`format`) and back (`parse`, a regular expression with a named
 * group per column). A part is left out when its column is empty and `optional`, or when the value is one of `omit`.
 * `derive` fills a column from another one after parsing (a folder when the source starts with "/", otherwise a volume).
 */
export interface RowFormatPart { col?: string; /** Fixed text written as it is (no column). */ lit?: string; prefix?: string; suffix?: string; optional?: boolean; omit?: string[] }
export interface RowDerive { from: string; startsWith: string; then: string; else: string }

/**
 * Level 14: warn when a row repeats a port another host list already publishes. `path` is a list in the context, `value` the
 * field of each item holding its ports (a `docker ps` Ports text or a number), and `column` the row column with the port.
 * `exclude` is a path to the name of the container being edited, whose own ports should not warn.
 */
export interface RowConflict { column: string; path: string; value?: string; exclude?: string }

/** Options fetched from the host while the form is open (the branches of a repository): a dataset called with arguments from the form. */
export interface RemoteOptions {
  dataset: string;
  /** Dataset parameter -> `values.<field>`, `context.<path>` or `literal:<text>`. The options load once every `values.` argument has a value. */
  args: Record<string, string>;
  /** Path to the list in the dataset's answer, and the fields of each item (a string item needs no `value`). */
  path: string;
  value?: string;
  label?: string;
}

/**
 * One field of an `editor` block. Its value goes into the settings blob (see serializeEditor) under `key` (default: the name):
 * text, number and select as `key=value`, a checkbox as `key=true|false`, a text area as one `key=line` per line, `lines` and
 * `pairs` (rows of a value, or of name and value) as one `key=row` per row. `warn` is shown when the field is used (risky options).
 */
/** A rule for the editor's `elevated` guess (see `EditorField.elevated`). It follows the script's own risk classification. */
export interface EditorElevatedRule {
  values?: string[];
  except?: string[];
  /** Lines (or a comma-separated text) of which any listed value is elevated (a group that gives access to the host). */
  any?: string[];
  pathColumn?: string;
  paths?: string[];
  homes?: string;
}
export type EditorElevated = true | EditorElevatedRule;

export interface EditorField {
  name: string;
  label: string;
  input: (typeof EDITOR_INPUTS)[number];
  key?: string;
  /** Path into the screen's context holding the starting value (a string, number, boolean or list of strings). */
  value?: string;
  placeholder?: string;
  help?: string;
  warn?: string;
  options?: { value: string; label: string }[];
  /** Options built from a list in the context (for example the networks dataset): `path` to the list, `value` and `label` fields of each item. */
  optionsFrom?: { path: string; value?: string; label?: string };
  required?: boolean;
  /** Shown only while this holds; it reads the current form values as `values.<name>`. */
  when?: Cond;
  /** Text area: its height in lines (default 6), and whether a file can be loaded into it. */
  height?: number;
  upload?: boolean;
  /** Not part of the settings: a box used by a button (text to convert) or by the person only. */
  transient?: boolean;
  /** Heading: the fields up to the next heading are hidden until the person opens it. */
  collapsed?: boolean;
  /** `pairs` or `textarea` of KEY=value lines: values of names that look secret (password, token ...) are masked on screen, kept out of logs, and saved encrypted so a screen can be reopened without typing them again. */
  mask?: 'secret-names';
  /** Select: also offer "Custom", which shows a box to type a value (and is chosen when the host finds no options). */
  custom?: string;
  remote?: RemoteOptions;
  /** Rows: the columns and how a row is written to and read from a line of the settings. */
  columns?: RowColumn[];
  format?: RowFormatPart[];
  parse?: string;
  derive?: Record<string, RowDerive>;
  /** Level 14: warn when a host port is already published by a container of the list at `path`. */
  conflict?: RowConflict;
  /** Button: asks the host to fill fields. The dataset answers { fill: { <field key>: value }, errors?: [], notes?: [] }. */
  tool?: { dataset: string; args: Record<string, string>; busy?: string };
  /** Level 28, catalog: which catalogue to search. Picking an entry fills the form like a button's tool does. */
  catalog?: (typeof EDITOR_CATALOGS)[number];
  /** Select: the options are the entries of this credential kind (plus "Automatic"), loaded from the generic credentials API. */
  credentialsKind?: string;
  /** Level 14: the tab this field belongs to (a field without one goes in the editor's first tab). */
  tab?: string;
  /** Level 14: the starting value when the context holds none (a sensible default such as "unless-stopped"). */
  default?: string;
  /** Level 14: suggestions for a text box from a list in the context (a datalist). */
  suggest?: { path: string; value: string };
  /** Level 14: fill this field from another one until the person edits it (the name that follows the image). */
  defaultFrom?: { field: string; slug?: boolean };
  /** Level 14: a check the renderer applies before the form can be sent. */
  validate?: EditorValidator;
  /**
   * Level 14: an option that can reach the host; the danger submit is offered while one of them is set. The danger submit
   * never replaces the plain one (a plain submit the script refuses for its elevation says so). `true` counts any value;
   * `values` names the values that count (a network of `host`); `except` counts the lines or pairs that are not in it (a
   * capability outside Docker's default set); `pathColumn` counts a rows column that holds a host path at or around one of
   * `paths` (and a home folder under `homes`, except a socket).
   */
  elevated?: EditorElevated;
  /** Level 14: a `pairs` field with a bulk box that reads `KEY=value` lines (paste a .env file). */
  bulk?: 'env';
  /** Level 14: a text area with starting texts (a compose file template). */
  templates?: { label: string; text: string }[];
}

export interface EditorSubmit {
  action: string;
  label: string;
  style: 'primary' | 'danger';
  /** Action parameter -> where its value comes from: `values.<field>`, a path into the screen's context (`context.name`) or `literal:<text>`. */
  params: Record<string, string>;
  /** Level 14: offer this submit only while an elevated option is set (the danger one). The plain submit always stays. */
  onlyWhenElevated?: boolean;
}

/** Every block may carry `hideBelow`: hidden while the widget is smaller than that size class (see size.ts). */
export type Block = (
  | { type: 'code'; title?: string; value: string; filename?: string; when?: Cond }
  | { type: 'tabs'; tabs: { id: string; label: string; /** A path into the context: the length of the list there shows as a chip after the label. */ count?: string; blocks: Block[] }[]; when?: Cond }
  | { type: 'editor'; fields: EditorField[]; /** The text parameter of the submit actions that receives the settings blob (none: the fields are mapped one by one in each submit's params). */ param?: string; submits: EditorSubmit[]; tabs?: EditorTab[]; review?: EditorReview; open?: 'dialog'; label?: string; when?: Cond }
  | { type: 'section'; title: string; defaultOpen: boolean; badges: Badge[]; summary?: string; blocks: Block[]; when?: Cond }
  | { type: 'kv'; items: FieldSpec[]; when?: Cond }
  | { type: 'stat'; items: StatItem[]; size?: BlockSize; minItemWidth?: MinItemWidth; columns?: number; footer?: InfoItem[]; when?: Cond }
  /** `items` draws fixed rings; `path` + `item` draws one ring per row of a data list (level 13). */
  | { type: 'gauges'; items?: GaugeItem[]; path?: string; item?: GaugeItem; empty?: string; size?: BlockSize; minItemWidth?: MinItemWidth; columns?: number; thickness?: GaugeThickness; footer?: InfoItem[]; expand?: ExpandSpec; when?: Cond }
  | { type: 'meters'; path?: string; shape: MeterShape; layout?: MeterLayout; item: MeterItem; empty?: string; expand?: ExpandSpec; when?: Cond }
  | { type: 'info'; items: InfoItem[]; when?: Cond }
  | { type: 'text'; text: string; when?: Cond }
  | {
      type: 'notice'; level: 'info' | 'warning' | 'error'; text: string; when?: Cond;
      /** An optional button inside the notice (for example "Add Registry login"). */
      action?: string; actionLabel?: string;
      /** A dismiss button; the browser remembers it per user and server. `dismissReset` names a timestamp that brings it back when newer. */
      dismissKey?: string; dismissReset?: string;
    }
  | { type: 'buttons'; actions: string[]; when?: Cond }
  /**
   * Level 36: two or three columns side by side, each with the width share it asks for (`width` 1-3, default 1), while
   * the block is at least 720 px wide; narrower than that they stack in the order they are written. A `columns` block
   * cannot hold another one.
   */
  | { type: 'columns'; columns: { width: number; blocks: Block[] }[]; when?: Cond }
  /**
   * Level 36: one file at a time into one of the widget's `upload` actions, with progress, cancel and the server's own
   * message. The file's name goes into the action's `name` parameter; `params` fills the action's other parameters from
   * the context, `choices` offers boolean parameters as checkboxes, and `overwrite` names the boolean parameter set on a
   * 409 CONFLICT ("Replace <name>?").
   */
  | {
      type: 'upload'; action: string; label?: string; accept?: string; params?: Record<string, string>;
      overwrite?: string; choices?: string[]; when?: Cond;
    }
  | { type: 'form'; title?: string; fields: FormField[]; submit: { action: string; label: string; params: Record<string, string> }; open?: 'dialog'; label?: string; when?: Cond }
  | { type: 'select'; label: string; value: string; options: { value: string; label: string }[]; action: string; param: string; when?: Cond }
  | { type: 'jobProgress'; when?: Cond }
  /** `path`: the part of the widget's data the inner view shows (default: all of it). */
  | { type: 'view'; view: ViewSpec; path?: string; when?: Cond }
  /** The entries of one credential kind (public fields, secret status, last use), with add/edit/delete dialogs. */
  | { type: 'credentials'; kind: string; title?: string; description?: string; rowAction?: { action: string; label: string; icon?: string }; open?: 'add'; when?: Cond }
  /** The container gates of the screen's server and widget type. The widget must declare `reachability`. */
  | { type: 'gates'; empty?: string; when?: Cond }
  /**
   * Level 36: the widget's camera. `live` shows the stream (as an `img` fed by `/widget-camera/<type>/live`), `latest`
   * the newest kept or recorded picture (refreshed every few seconds). `history` adds a strip of the kept pictures with
   * their times. The camera itself (its script, permission and recording) is the widget's `camera` declaration; the
   * block only says how to show it, and Bosun needs nobody's help to know what a camera is.
   */
  | {
      type: 'camera'; mode: 'live' | 'latest'; history: boolean;
      /** A quarter turn of the picture, applied by the browser (CSS only): 0, 90, 180 or 270, or a template that gives one. */
      rotate?: number | string;
      /** Mirror the picture, applied by the browser: true/false, or a template that gives one. */
      flipX?: boolean | string; flipY?: boolean | string;
      when?: Cond;
    }
  /**
   * Level 18: an interactive shell view. The `action` is a terminal action of this widget (its command, target field and
   * `refPattern` are reused, and the server signs the command exactly as it does for the action's own button); the rows
   * of `path` (default: the widget's data) that match `only` become the choices of its drop-down. A live shell is kept
   * under `terminal.session:<serverId>:<target>` and survives leaving the page.
   */
  | { type: 'terminal'; action: string; path?: string; label?: string; detail?: string; only?: Cond; empty?: string; when?: Cond }
  /**
   * Level 30: a generic hierarchical browser over a dataset that lists one directory and takes a path parameter.
   * Navigation, selection, clipboard, drag and drop, sorting and filtering are core; every row and toolbar action is
   * one of the widget's own actions (a `download`/`upload` action is a stream action).
   */
  | {
      type: 'files';
      /** The dataset that lists a folder; it takes the path parameter and answers `{ path, items, truncated, free, total }`. */
      dataset: string;
      /** The dataset parameter that names the folder (default `path`). */
      pathParam?: string;
      /** A dataset that lists the start folders (bookmarks, mount points) for the sidebar. */
      roots?: string;
      startPath?: string;
      label?: string;
      upload?: string;
      open?: string;
      preview?: string;
      /** A download action used for the side-sheet image/PDF/text preview (inline disposition). */
      previewStream?: string;
      /** A dataset that lists an archive's members, used by the preview sheet for archive files. */
      archiveList?: string;
      /** A dataset that reports optional host tools (`zip`, `tar`, `gzip`, `unzip`) for the archive dialog. */
      capabilities?: string;
      /** A dataset that reports the read-only NTFS permissions of one item (the Security panel of the details sheet). */
      acl?: string;
      /** The same dataset through the service account, used while the widget's `account` setting is `service`. */
      aclService?: string;
      /** The action that extracts an archive; the row menu offers it only for archive names. */
      extract?: string;
      /** A dataset that searches below the current folder (`{ items }`, each with an absolute `path`). */
      search?: string;
      /** A dataset that measures the items in one folder (`{ items: [{ name, path, size }] }`). */
      folderSize?: string;
      /** A terminal action to open at the selected folder. */
      terminal?: string;
      edit?: string;
      download?: string;
      rename?: string;
      copy?: string;
      move?: string;
      delete?: string;
      newFolder?: string;
      newFile?: string;
      actions?: string[];
      /** Action id -> action id to use while the widget's `account` setting is `service` (an elevated variant). */
      elevated?: Record<string, string>;
      /**
       * Read-only access to the Unraid flash drive (/boot). The setting must be true and the caller must hold
       * the boot permission (and the ordinary read permission); only then is Flash (/boot) offered and the boot
       * variants used.
       */
      boot?: { setting?: string; list?: string; info?: string; preview?: string; download?: string };
      /** Config keys whose values are the starting hidden/sort/look choice. */
      settings?: { showHidden?: string; sort?: string; look?: string; bookmarks?: string };
      /** Script/action parameter -> a config key whose value fills it (for example the jail folder). */
      args?: Record<string, string>;
      when?: Cond;
    }
) & { hideBelow?: WidgetSize; /** Hidden while the widget body is shorter than that height class (level 25). */ hideBelowHeight?: WidgetSize; /** Shown only while the widget body is shorter than that height class (level 25). */ showBelowHeight?: WidgetSize };

/** What the validators of version 1 give version 2 to work with. */
export interface V2Context {
  scripts: Record<string, ScriptSpec>;
}

// ---- scripts, state, lookups ---------------------------------------------------------------------------------

export function validateScripts(raw: unknown): Validated<Record<string, ScriptSpec>> {
  if (raw === undefined) return { ok: true, value: {} };
  if (!isObj(raw)) return fail('"scripts" must be an object of script definitions');
  const entries = Object.entries(raw);
  if (entries.length > MAX_SCRIPTS) return fail(`"scripts" may define at most ${MAX_SCRIPTS} scripts`);
  const out: Record<string, ScriptSpec> = {};
  for (const [id, s] of entries) {
    const where = `script "${id}"`;
    if (!ID_RE.test(id)) return fail(`${where}: ids are lowercase letters, digits and underscores`);
    if (!isObj(s)) return fail(`${where} must be an object`);
    if (s.as !== 'service' && s.as !== 'shell') return fail(`${where}: "as" must be "service" (the privileged account) or "shell" (the non-admin account)`);
    const timeoutSec = intIn(s.timeoutSec, 1, 3600, 60);
    if (timeoutSec === null) return fail(`${where}: timeoutSec must be 1-3600`);
    const merged = mergeScriptFiles(s);
    if (!merged.ok) return fail(`${where}: ${merged.error}`);
    const files: Record<string, string> = {};
    for (const [platform, f] of Object.entries(merged.files)) {
      if (!isPlatformId(platform)) return fail(`${where}: "${platform}" is not a platform id`);
      const ext = scriptExtensionFor(platform);
      const extensions = ext ? [ext] : ['.sh', '.ps1'];
      if (typeof f !== 'string' || f.length > 120 || !SCRIPT_FILE_RE.test(f) || f.split('/').some(p => p === '.' || p === '..') || !extensions.some(e => f.endsWith(e))) {
        return fail(`${where}: "${platform}" must be a file of the package ending in ${extensions.join(' or ')}`);
      }
      files[platform] = f;
    }
    if (!Object.keys(files).length) return fail(`${where}: give a "files" entry (or the "linux"/"windows" aliases)`);
    let include: ScriptInclude | undefined;
    if (s.include !== undefined) {
      if (!isObj(s.include)) return fail(`${where}: "include" must be an object of platform ids and file lists`);
      const inc: ScriptInclude = {};
      for (const [platform, list] of Object.entries(s.include)) {
        if (!isPlatformId(platform)) return fail(`${where}: "include" names "${platform}", which is not a platform id`);
        if (!files[platform]) return fail(`${where}: "include.${platform}" needs a "${platform}" script file`);
        if (!Array.isArray(list) || list.length < 1 || list.length > MAX_INCLUDES) {
          return fail(`${where}: "include.${platform}" must be a list of 1-${MAX_INCLUDES} files`);
        }
        const ext = scriptExtensionFor(platform);
        const extensions = ext ? [ext] : ['.sh', '.ps1'];
        const paths: string[] = [];
        for (const p of list) {
          if (typeof p !== 'string' || p.length > 120 || !SCRIPT_FILE_RE.test(p) || p.split('/').some(x => x === '.' || x === '..') || !extensions.some(e => p.endsWith(e))) {
            return fail(`${where}: include files must be package files ending in ${extensions.join(' or ')}`);
          }
          if (paths.includes(p)) return fail(`${where}: "${p}" is included twice`);
          paths.push(p);
        }
        inc[platform] = paths;
      }
      if (!Object.keys(inc).length) return fail(`${where}: "include" needs at least one platform list`);
      include = inc;
    }
    const params: Record<string, ParamSpec> = {};
    if (s.params !== undefined) {
      if (!isObj(s.params) || Object.keys(s.params).length > 13) return fail(`${where}: "params" must be an object of up to 13 parameters`);
      for (const [name, p] of Object.entries(s.params)) {
        const v = validateParam(name, p, where);
        if (!v.ok) return v;
        params[name] = v.value;
      }
    }
    let secrets: string[] | undefined;
    if (s.secrets !== undefined) {
      if (!Array.isArray(s.secrets) || s.secrets.length < 1 || s.secrets.length > 4 || !s.secrets.every(x => typeof x === 'string' && /^[a-z][a-z0-9_]{0,29}$/.test(x))) {
        return fail(`${where}: "secrets" must list up to 4 secret ids of the package`);
      }
      const powershellFile = Object.keys(files).find(platform => scriptExtensionFor(platform) === '.ps1' || (scriptExtensionFor(platform) === null && files[platform].endsWith('.ps1')));
      if (powershellFile) return fail(`${where}: a script that uses secrets cannot have a file for the PowerShell family (secrets are not available there)`);
      secrets = s.secrets as string[];
    }
    out[id] = { as: s.as, timeoutSec, files, ...legacyFileFields(files), ...(include ? { include } : {}), params, ...(secrets ? { secrets } : {}) };
  }
  // One level only: a fragment that is itself a script with includes would silently lose its own fragments.
  const scriptsWithIncludes = new Set<string>();
  for (const spec of Object.values(out)) {
    for (const [platform, file] of Object.entries(spec.files ?? {})) {
      if (spec.include?.[platform]?.length) scriptsWithIncludes.add(file);
    }
  }
  for (const [id, spec] of Object.entries(out)) {
    for (const list of Object.values(spec.include ?? {})) {
      for (const p of list) {
        if (scriptsWithIncludes.has(p)) return fail(`script "${id}": "${p}" is a script that itself has includes; includes cannot be nested`);
      }
    }
  }
  return { ok: true, value: out };
}

export function validateState(raw: unknown, scripts: Record<string, ScriptSpec>, kinds: ReadonlySet<string> = new Set()): Validated<StateSpec | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isObj(raw)) return fail('"state" must be an object');
  if (typeof raw.script !== 'string' || !(raw.script in scripts)) return fail('state.script must name one of the package scripts');
  const script = scripts[raw.script];
  if (raw.runtime !== undefined && raw.runtime !== 'registry') return fail('state.runtime must be "registry"');
  const runtime = raw.runtime === 'registry' ? 'registry' as const : undefined;
  const params = new Set(Object.keys(script.params));
  const credentials = validateCredentialUses(raw.credentials, 'state', kinds, params);
  if (!credentials.ok) return credentials;
  if (!runtime && Object.keys(script.params).length > 0) return fail('state.script must be a script without parameters');
  let when: Cond | undefined;
  if (raw.when !== undefined) {
    const c = condScoped(raw.when, 'state "when"');
    if (!c.ok) return c;
    when = c.value;
  }
  const periodSec = intIn(raw.periodSec, 30, 86400, 60);
  const initialDelaySec = intIn(raw.initialDelaySec, 0, 3600, 0);
  const cacheSec = intIn(raw.cacheSec, 0, 3600, 0);
  if (periodSec === null || initialDelaySec === null || cacheSec === null) return fail('state.periodSec must be 30-86400, state.initialDelaySec 0-3600 and state.cacheSec 0-3600');
  const fields: Record<string, StateFieldType> = {};
  if (raw.fields !== undefined) {
    if (!isObj(raw.fields) || Object.keys(raw.fields).length > 40) return fail('state.fields must be an object of up to 40 fields');
    for (const [k, t] of Object.entries(raw.fields)) {
      if (!STATE_KEY_RE.test(k) || k.length > 60) return fail(`state field "${k}": names are lowercase letters, digits, underscores and dots`);
      if (t !== 'string' && t !== 'number' && t !== 'boolean') return fail(`state field "${k}": type must be string, number or boolean`);
      fields[k] = t;
    }
  }
  return { ok: true, value: { script: raw.script, periodSec, initialDelaySec, ...(raw.cacheSec !== undefined ? { cacheSec } : {}), fields, ...(credentials.value ? { credentials: credentials.value } : {}), ...(runtime ? { runtime } : {}), ...(when ? { when } : {}) } };
}

export function validateLookups(raw: unknown): Validated<Record<string, LookupSpec>> {
  if (raw === undefined) return { ok: true, value: {} };
  if (!isObj(raw)) return fail('"lookups" must be an object');
  const entries = Object.entries(raw);
  if (entries.length > 8) return fail('"lookups" may define at most 8 lookups');
  const out: Record<string, LookupSpec> = {};
  for (const [id, l] of entries) {
    const where = `lookup "${id}"`;
    if (!ID_RE.test(id)) return fail(`${where}: ids are lowercase letters, digits and underscores`);
    if (!isObj(l)) return fail(`${where} must be an object`);
    if (typeof l.url !== 'string' || l.url.length > 300) return fail(`${where}: "url" is required`);
    let u: URL;
    try { u = new URL(l.url); } catch { return fail(`${where}: "url" is not a valid URL`); }
    if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash || !HOST_RE.test(u.hostname) || IPV4_RE.test(u.hostname)) {
      return fail(`${where}: "url" must be a plain https URL on a host name (no credentials, port or fragment)`);
    }
    if (typeof l.path !== 'string' || !FIELD_RE.test(l.path)) return fail(`${where}: "path" must be a dotted path into the JSON answer`);
    let match: string | undefined;
    if (l.match !== undefined) {
      if (typeof l.match !== 'string' || l.match.length > 200) return fail(`${where}: "match" must be a regular expression (max 200 characters)`);
      let groups: number;
      // Appending an alternative that matches the empty string makes exec('') succeed, so its length counts the groups.
      try { groups = (new RegExp(`${l.match}|`).exec('') ?? []).length - 1; } catch { return fail(`${where}: "match" is not a valid regular expression`); }
      if (groups !== 1) return fail(`${where}: "match" needs exactly one capture group`);
      match = l.match;
    }
    const ttlSec = intIn(l.ttlSec, 300, 86400, 3600);
    if (ttlSec === null) return fail(`${where}: ttlSec must be 300-86400`);
    out[id] = { url: l.url, path: l.path, ...(match ? { match } : {}), ttlSec };
  }
  return { ok: true, value: out };
}

/** The host names a spec's lookups contact (for the manifest check and the install review). */
export function lookupHosts(lookups: Record<string, LookupSpec> | undefined): string[] {
  return Array.from(new Set(Object.values(lookups ?? {}).map(l => new URL(l.url).hostname)));
}

// ---- script actions ------------------------------------------------------------------------------------------

/**
 * The variants of a `script` action: the first whose `when` holds is the one that runs. Every parameter of the
 * chosen script must be given, either by `args` or by an action parameter of the same name.
 */
function validateVariantArgs(
  raw: unknown, where: string, scriptId: string, script: ScriptSpec, actionParams: Record<string, ParamSpec>,
): Validated<Record<string, string>> {
  const args: Record<string, string> = {};
  if (raw !== undefined) {
    if (!isObj(raw)) return fail(`${where}: "args" must map script parameters to paths`);
    for (const [name, path] of Object.entries(raw)) {
      if (!(name in script.params)) return fail(`${where}: script "${scriptId}" has no parameter "${name}"`);
      // A path into the context, or a fixed text written as "literal:<text>" (for a script that serves several settings).
      const isLiteral = typeof path === 'string' && path.startsWith('literal:') && LITERAL_RE.test(path.slice(8));
      if (typeof path !== 'string' || (!isLiteral && !FIELD_RE.test(path))) return fail(`${where}: argument "${name}" must be a path such as "state.install.name" or "param.value", or "literal:<text>"`);
      if (path.startsWith('param.') && !(path.slice(6) in actionParams)) return fail(`${where}: argument "${name}" refers to the action parameter "${path.slice(6)}", which is not declared`);
      args[name] = path;
    }
  }
  for (const [name, p] of Object.entries(script.params)) {
    // A parameter with a default of its own need not be mapped: the default is used.
    if (!(name in args) && !(name in actionParams) && p.default === undefined) return fail(`${where}: script "${scriptId}" needs the parameter "${name}": map it in "args" or declare an action parameter with that name`);
  }
  return { ok: true, value: args };
}

/**
 * The credentials a script is handed (`credentials` on a variant, a `before` variant or a dataset). `paramNames` are the
 * script's parameters: an `entry` or `url` names the parameter holding the pinned entry id or the URL.
 */
export function validateCredentialUses(
  raw: unknown, where: string, kinds: ReadonlySet<string>, paramNames: ReadonlySet<string>,
): Validated<CredentialUse[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) return fail(`${where}: "credentials" must list 1-4 uses`);
  const out: CredentialUse[] = [];
  const seen = new Set<string>();
  for (const u of raw as unknown[]) {
    if (!isObj(u) || typeof u.kind !== 'string' || !kinds.has(u.kind)) return fail(`${where}: each credential use needs a "kind" this package declares`);
    if (seen.has(u.kind)) return fail(`${where}: the credential kind "${u.kind}" is used twice (its variables would collide)`);
    seen.add(u.kind);
    const use: CredentialUse = { kind: u.kind };
    let any = false;
    for (const key of ['entry', 'url', 'image'] as const) {
      if (u[key] === undefined) continue;
      if (typeof u[key] !== 'string' || !PARAM_RE.test(u[key] as string) || !paramNames.has(u[key] as string)) {
        return fail(`${where}: "${key}" must name a parameter of the script`);
      }
      use[key] = u[key] as string;
      any = true;
    }
    if (u.default !== undefined) {
      if (typeof u.default !== 'boolean') return fail(`${where}: "default" must be true or false`);
      use.default = u.default;
      any = true;
    }
    if (u.all !== undefined) {
      if (typeof u.all !== 'boolean') return fail(`${where}: "all" must be true or false`);
      use.all = u.all;
      any = true;
    }
    if (u.required !== undefined) {
      if (typeof u.required !== 'boolean') return fail(`${where}: "required" must be true or false`);
      use.required = u.required;
    }
    if (use.all && (use.entry !== undefined || use.url !== undefined || use.image !== undefined || use.default !== undefined)) {
      return fail(`${where}: "all" cannot be combined with "entry", "url", "image" or "default"`);
    }
    if (!any) return fail(`${where}: a credential use needs "entry", "url", "image", "all" or "default"`);
    out.push(use);
  }
  return { ok: true, value: out };
}

function validateOneVariant(
  raw: unknown, where: string, scripts: Record<string, ScriptSpec>, actionParams: Record<string, ParamSpec>, kinds: ReadonlySet<string>,
): Validated<ActionVariant> {
  if (!isObj(raw)) return fail(`${where}: each variant must be an object`);
  if (typeof raw.script !== 'string' || !(raw.script in scripts)) return fail(`${where}: a variant must name one of the package scripts`);
  let when: Cond | undefined;
  if (raw.when !== undefined) { const c = cond(raw.when, `${where} variant "when"`); if (!c.ok) return c; when = c.value; }
  const args = validateVariantArgs(raw.args, where, raw.script, scripts[raw.script], actionParams);
  if (!args.ok) return args;
  const paramNames = new Set(Object.keys(scripts[raw.script].params));
  const credentials = validateCredentialUses(raw.credentials, where, kinds, paramNames);
  if (!credentials.ok) return credentials;
  let before: ActionVariant['before'];
  if (raw.before !== undefined) {
    if (!isObj(raw.before)) return fail(`${where}: "before" must be an object`);
    if (typeof raw.before.script !== 'string' || !(raw.before.script in scripts)) return fail(`${where}: "before.script" must name one of the package scripts`);
    const b = validateVariantArgs(raw.before.args, `${where} before`, raw.before.script, scripts[raw.before.script], actionParams);
    if (!b.ok) return b;
    const bc = validateCredentialUses(raw.before.credentials, `${where} before`, kinds, new Set(Object.keys(scripts[raw.before.script].params)));
    if (!bc.ok) return bc;
    before = { script: raw.before.script, args: b.value, ...(bc.value ? { credentials: bc.value } : {}) };
  }
  return { ok: true, value: { ...(when ? { when } : {}), script: raw.script, args: args.value, ...(credentials.value ? { credentials: credentials.value } : {}), ...(before ? { before } : {}) } };
}

export function validateVariants(
  raw: unknown, where: string, scripts: Record<string, ScriptSpec>, actionParams: Record<string, ParamSpec>, kinds: ReadonlySet<string> = new Set(),
): Validated<ActionVariant[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) return fail(`${where}: "variants" must list 1-8 variants`);
  const out: ActionVariant[] = [];
  for (const v of raw as unknown[]) {
    const one = validateOneVariant(v, where, scripts, actionParams, kinds);
    if (!one.ok) return one;
    out.push(one.value);
  }
  return { ok: true, value: out };
}

/**
 * The settings keys an editor block declares as secret/sealed (`mask: "secret-names"`, a text area or pairs of
 * KEY=value lines whose secret-looking values are hidden). A script action may not write these through `stores: "config"`.
 */
export function secretSettingKeys(blocks: readonly Block[] | undefined): string[] {
  const out: string[] = [];
  const walk = (list: readonly Block[]) => {
    for (const b of list) {
      if (b.type === 'editor') {
        for (const f of b.fields) if (f.mask === 'secret-names' && f.transient !== true) out.push(f.key ?? f.name);
      } else if (b.type === 'section') walk(b.blocks);
      else if (b.type === 'tabs') for (const t of b.tabs) walk(t.blocks);
      else if (b.type === 'columns') for (const c of b.columns) walk(c.blocks);
      else if (b.type === 'view' && b.view.blocks) walk(b.view.blocks);
    }
  };
  if (blocks) walk(blocks);
  return out;
}

// ---- layout view ---------------------------------------------------------------------------------------------

type ViewValidator = (raw: unknown, inColumns?: boolean) => Validated<ViewSpec>;

function whenOf(raw: Obj, where: string): Validated<Cond | undefined> {
  if (raw.when === undefined) return { ok: true, value: undefined };
  const c = cond(raw.when, `${where} "when"`);
  return c.ok ? { ok: true, value: c.value } : c;
}

function options(raw: unknown, where: string, max = 20): Validated<{ value: string; label: string }[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > max) return fail(`${where}: "options" must list 1-${max} options`);
  const out: { value: string; label: string }[] = [];
  for (const o of raw as unknown[]) {
    if (!isObj(o) || typeof o.value !== 'string' || o.value.length > 60) return fail(`${where}: each option needs a short "value"`);
    const label = text(o.label, 60);
    if (!label) return fail(`${where}: each option needs a label`);
    out.push({ value: o.value, label });
  }
  return { ok: true, value: out };
}

function validateEditorFields(raw: unknown, where: string, kinds: ReadonlySet<string> = new Set()): Validated<EditorField[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 120) return fail(`${where}: "fields" must list 1-120 fields`);
  const out: EditorField[] = [];
  for (const f of raw as unknown[]) {
    if (!isObj(f) || typeof f.name !== 'string' || !ID_RE.test(f.name)) return fail(`${where}: each field needs a "name" (lowercase letters, digits, underscores)`);
    if (out.some(x => x.name === f.name)) return fail(`${where}: the field "${f.name}" is listed twice`);
    const label = text(f.label, 80);
    if (!label || !(EDITOR_INPUTS as readonly string[]).includes(String(f.input))) return fail(`${where}: field "${f.name}" needs a label and an input (${EDITOR_INPUTS.join(', ')})`);
    const field: EditorField = { name: f.name, label, input: f.input as EditorField['input'] };
    if (f.key !== undefined) {
      if (typeof f.key !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(f.key)) return fail(`${where}: field "${f.name}": "key" must be lowercase letters, digits and underscores`);
      field.key = f.key;
    }
    if (f.value !== undefined) {
      if (typeof f.value !== 'string' || !FIELD_RE.test(f.value)) return fail(`${where}: field "${f.name}": "value" must be a path into the context`);
      field.value = f.value;
    }
    for (const k of ['placeholder', 'help', 'warn'] as const) {
      if (f[k] === undefined) continue;
      const t = text(f[k], k === 'placeholder' ? 80 : 300);
      if (!t) return fail(`${where}: field "${f.name}": "${k}" must be short text`);
      field[k] = t;
    }
    if (f.input === 'select') {
      if (f.options !== undefined) { const o = options(f.options, `${where} field "${f.name}"`, 100); if (!o.ok) return o; field.options = o.value; }
      if (f.optionsFrom !== undefined) {
        const of = f.optionsFrom;
        if (!isObj(of) || typeof of.path !== 'string' || !FIELD_RE.test(of.path) || (of.value !== undefined && (typeof of.value !== 'string' || !FIELD_RE.test(of.value))) || (of.label !== undefined && (typeof of.label !== 'string' || !FIELD_RE.test(of.label)))) {
          return fail(`${where}: field "${f.name}": "optionsFrom" needs "path" (the list) and optionally "value" and "label" (fields of each item; a list of strings needs neither)`);
        }
        field.optionsFrom = { path: of.path, ...(of.value ? { value: of.value } : {}), ...(of.label ? { label: of.label } : {}) };
      }
      if (f.credentialsKind !== undefined) {
        if (f.input !== 'select' || typeof f.credentialsKind !== 'string' || !kinds.has(f.credentialsKind)) {
          return fail(`${where}: field "${f.name}": "credentialsKind" must name a credential kind this package declares, on a select field`);
        }
        field.credentialsKind = f.credentialsKind;
      }
      if (!field.options && !field.optionsFrom && field.credentialsKind === undefined && f.remote === undefined) return fail(`${where}: select field "${f.name}" needs "options", "optionsFrom", "credentialsKind" or "remote"`);
    }
    const ref = (s: unknown) => typeof s === 'string' && (s.startsWith('literal:') ? /^[A-Za-z0-9_.:/ -]{0,100}$/.test(s.slice(8)) : FIELD_RE.test(s));
    const refs = (a: unknown): Record<string, string> | null => {
      if (!isObj(a) || Object.keys(a).length > 8) return null;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(a)) { if (!PARAM_RE.test(k) || !ref(v)) return null; out[k] = v as string; }
      return out;
    };
    if (f.height !== undefined) {
      if (f.input !== 'textarea' || typeof f.height !== 'number' || !Number.isInteger(f.height) || f.height < 3 || f.height > 80) return fail(`${where}: field "${f.name}": "height" (3-80 lines) is for text areas`);
      field.height = f.height;
    }
    if (f.mask !== undefined) {
      if (f.mask !== 'secret-names' || (f.input !== 'pairs' && f.input !== 'textarea')) return fail(`${where}: field "${f.name}": "mask" is "secret-names", for pairs and text areas`);
      field.mask = 'secret-names';
    }
    for (const k of ['upload', 'transient', 'collapsed'] as const) {
      if (f[k] === undefined) continue;
      if (typeof f[k] !== 'boolean' || (k === 'upload' && f.input !== 'textarea') || (k === 'collapsed' && f.input !== 'heading')) return fail(`${where}: field "${f.name}": "${k}" is not allowed here`);
      field[k] = f[k] as boolean;
    }
    if (f.tab !== undefined) {
      if (typeof f.tab !== 'string' || !ID_RE.test(f.tab)) return fail(`${where}: field "${f.name}": "tab" must be the id of a tab`);
      field.tab = f.tab;
    }
    if (f.default !== undefined) {
      if (typeof f.default !== 'string' || f.default.length > 60 || /[\u0000-\u001f]/.test(f.default)) return fail(`${where}: field "${f.name}": "default" must be short text`);
      field.default = f.default;
    }
    if (f.suggest !== undefined) {
      if (f.input !== 'text') return fail(`${where}: field "${f.name}": "suggest" is for a text box`);
      const s = f.suggest;
      if (!isObj(s) || typeof s.path !== 'string' || !FIELD_RE.test(s.path) || typeof s.value !== 'string' || !FIELD_RE.test(s.value)) {
        return fail(`${where}: field "${f.name}": "suggest" needs "path" (the list) and "value" (a field of each item)`);
      }
      field.suggest = { path: s.path, value: s.value };
    }
    if (f.defaultFrom !== undefined) {
      if (f.input !== 'text') return fail(`${where}: field "${f.name}": "defaultFrom" is for a text box`);
      const d = f.defaultFrom;
      if (!isObj(d) || typeof d.field !== 'string' || !ID_RE.test(d.field) || d.field === f.name || (d.slug !== undefined && typeof d.slug !== 'boolean')) {
        return fail(`${where}: field "${f.name}": "defaultFrom" needs "field" (another field) and optionally "slug": true`);
      }
      field.defaultFrom = { field: d.field, ...(d.slug ? { slug: true } : {}) };
    }
    if (f.validate !== undefined) {
      if (!(EDITOR_VALIDATORS as readonly string[]).includes(String(f.validate)) || f.input === 'heading' || f.input === 'button' || f.input === 'catalog') {
        return fail(`${where}: field "${f.name}": "validate" must be one of ${EDITOR_VALIDATORS.join(', ')}`);
      }
      field.validate = f.validate as EditorValidator;
    }
    if (f.elevated !== undefined) {
      if (f.input === 'heading' || f.input === 'button' || f.input === 'catalog') return fail(`${where}: field "${f.name}": "elevated" is for a field`);
      if (f.elevated === true) field.elevated = true;
      else {
        const e = f.elevated;
        if (!isObj(e)) return fail(`${where}: field "${f.name}": "elevated" is true or a rule object`);
        const lists = ['values', 'except', 'any', 'paths'] as const;
        const given = lists.filter(k => e[k] !== undefined);
        if (given.length > 1 || (given.length === 0 && e.pathColumn === undefined)) return fail(`${where}: field "${f.name}": "elevated" names one of "values", "except", "any" or "pathColumn"`);
        for (const k of lists) {
          const a = e[k];
          if (a === undefined) continue;
          if (!Array.isArray(a) || a.length < 1 || a.length > 60 || !a.every(x => typeof x === 'string' && x.length >= 1 && x.length <= 120)) {
            return fail(`${where}: field "${f.name}": "elevated.${k}" lists 1-60 short texts`);
          }
        }
        if (e.values !== undefined && f.input !== 'select') return fail(`${where}: field "${f.name}": "elevated.values" is for a select`);
        if (e.except !== undefined && f.input !== 'lines' && f.input !== 'pairs') return fail(`${where}: field "${f.name}": "elevated.except" is for a lines or pairs field`);
        if (e.any !== undefined && f.input !== 'lines' && f.input !== 'pairs' && f.input !== 'text') return fail(`${where}: field "${f.name}": "elevated.any" is for a lines, pairs or text field`);
        if (e.pathColumn !== undefined) {
          if (f.input !== 'rows' || typeof e.pathColumn !== 'string' || !ID_RE.test(e.pathColumn)) return fail(`${where}: field "${f.name}": "elevated.pathColumn" names a column of a rows field`);
          if (!Array.isArray(e.paths) || e.paths.length < 1 || e.paths.length > 40 || !e.paths.every(x => typeof x === 'string' && /^\/[A-Za-z0-9._/-]{0,80}$/.test(x))) {
            return fail(`${where}: field "${f.name}": "elevated.paths" lists 1-40 absolute host folders`);
          }
          if (e.homes !== undefined && (typeof e.homes !== 'string' || !/^\/[A-Za-z0-9._/-]{0,80}$/.test(e.homes))) return fail(`${where}: field "${f.name}": "elevated.homes" is an absolute host folder`);
        }
        field.elevated = {
          ...(Array.isArray(e.values) ? { values: e.values as string[] } : {}),
          ...(Array.isArray(e.except) ? { except: e.except as string[] } : {}),
          ...(Array.isArray(e.any) ? { any: e.any as string[] } : {}),
          ...(typeof e.pathColumn === 'string' ? { pathColumn: e.pathColumn } : {}),
          ...(Array.isArray(e.paths) ? { paths: e.paths as string[] } : {}),
          ...(typeof e.homes === 'string' ? { homes: e.homes } : {}),
        };
      }
    }
    if (f.bulk !== undefined) {
      if (f.bulk !== 'env' || f.input !== 'pairs') return fail(`${where}: field "${f.name}": "bulk" is "env", on a pairs field`);
      field.bulk = 'env';
    }
    if (f.templates !== undefined) {
      if (f.input !== 'textarea' || !Array.isArray(f.templates) || f.templates.length < 1 || f.templates.length > 5) return fail(`${where}: field "${f.name}": "templates" lists 1-5 starting texts, on a text area`);
      const templates: { label: string; text: string }[] = [];
      for (const t of f.templates as unknown[]) {
        const label = isObj(t) ? text(t.label, 40) : null;
        if (!isObj(t) || !label || typeof t.text !== 'string' || t.text.length > 4000) return fail(`${where}: field "${f.name}": each template needs a "label" and "text"`);
        templates.push({ label, text: t.text });
      }
      field.templates = templates;
    }
    if (f.input === 'select' || f.input === 'rows') {
      if (f.input === 'select' && f.custom !== undefined) { const c = text(f.custom, 40); if (!c) return fail(`${where}: field "${f.name}": "custom" must be a short label`); field.custom = c; }
      if (f.remote !== undefined) {
        const r = f.remote;
        const args = isObj(r) ? refs(r.args ?? {}) : null;
        if (!isObj(r) || typeof r.dataset !== 'string' || !ID_RE.test(r.dataset) || !args || typeof r.path !== 'string' || !FIELD_RE.test(r.path)
          || (r.value !== undefined && (typeof r.value !== 'string' || !FIELD_RE.test(r.value))) || (r.label !== undefined && (typeof r.label !== 'string' || !FIELD_RE.test(r.label)))) {
          return fail(`${where}: field "${f.name}": "remote" needs "dataset", "args" (${'values.<field>'} or literals), "path" and optionally "value" and "label"`);
        }
        field.remote = { dataset: r.dataset, args, path: r.path, ...(r.value ? { value: r.value } : {}), ...(r.label ? { label: r.label } : {}) };
      }
    }
    if (f.input === 'button') {
      const t = f.tool;
      const args = isObj(t) ? refs(t.args ?? {}) : null;
      if (!isObj(t) || typeof t.dataset !== 'string' || !ID_RE.test(t.dataset) || !args) return fail(`${where}: button "${f.name}" needs "tool": { "dataset", "args" }`);
      const busy = t.busy === undefined ? undefined : text(t.busy, 60);
      if (busy === null) return fail(`${where}: button "${f.name}": "tool.busy" must be short text`);
      field.tool = { dataset: t.dataset, args, ...(busy ? { busy } : {}) };
    }
    if (f.input === 'catalog') {
      if (!(EDITOR_CATALOGS as readonly string[]).includes(String(f.catalog))) return fail(`${where}: catalog field "${f.name}" needs "catalog": one of ${EDITOR_CATALOGS.join(', ')}`);
      field.catalog = f.catalog as (typeof EDITOR_CATALOGS)[number];
    }
    if (f.input === 'rows') {
      if (!Array.isArray(f.columns) || f.columns.length < 2 || f.columns.length > 6) return fail(`${where}: rows field "${f.name}" needs 2-6 "columns"`);
      if (field.elevated !== undefined && field.elevated !== true && field.elevated.pathColumn !== undefined
        && !f.columns.some(c => isObj(c) && c.name === (field.elevated as EditorElevatedRule).pathColumn)) {
        return fail(`${where}: field "${f.name}": "elevated.pathColumn" names a column of this field`);
      }
      const cols: RowColumn[] = [];
      for (const c of f.columns as unknown[]) {
        if (!isObj(c) || typeof c.name !== 'string' || !ID_RE.test(c.name) || cols.some(x => x.name === c.name)) return fail(`${where}: rows field "${f.name}": each column needs a unique "name"`);
        const clabel = text(c.label, 40);
        if (!clabel || (c.input !== 'text' && c.input !== 'number' && c.input !== 'select')) return fail(`${where}: rows field "${f.name}": column "${c.name}" needs a label and an input (text, number or select)`);
        const col: RowColumn = { name: c.name, label: clabel, input: c.input };
        if (c.remote !== undefined) { if (c.remote !== true || c.input !== 'select') return fail(`${where}: column "${c.name}": "remote" is true, for a select column`); col.remote = true; }
        if (c.placeholder !== undefined) { const p = text(c.placeholder, 40); if (!p) return fail(`${where}: column "${c.name}": "placeholder" must be short text`); col.placeholder = p; }
        if (c.default !== undefined) { if (typeof c.default !== 'string' || c.default.length > 60) return fail(`${where}: column "${c.name}": "default" must be short text`); col.default = c.default; }
        if (c.input === 'select' && !col.remote) { const o = options(c.options, `${where} column "${c.name}"`, 30); if (!o.ok) return o; col.options = o.value; }
        if (c.suggest !== undefined) {
          if (!isObj(c.suggest) || typeof c.suggest.path !== 'string' || !FIELD_RE.test(c.suggest.path) || typeof c.suggest.value !== 'string' || !FIELD_RE.test(c.suggest.value)) return fail(`${where}: column "${c.name}": "suggest" needs "path" and "value"`);
          col.suggest = { path: c.suggest.path, value: c.suggest.value };
        }
        if (c.advanced !== undefined) {
          if (typeof c.advanced !== 'boolean') return fail(`${where}: column "${c.name}": "advanced" is true or false`);
          col.advanced = c.advanced;
        }
        if (c.custom !== undefined) {
          const label = text(c.custom, 40);
          if (!label || c.input !== 'text') return fail(`${where}: column "${c.name}": "custom" is a short label, on a text column`);
          col.custom = label;
        }
        if (c.validate !== undefined) {
          if (!(EDITOR_VALIDATORS as readonly string[]).includes(String(c.validate))) return fail(`${where}: column "${c.name}": "validate" must be one of ${EDITOR_VALIDATORS.join(', ')}`);
          col.validate = c.validate as EditorValidator;
        }
        cols.push(col);
      }
      field.columns = cols;
      const names = new Set(cols.map(c => c.name));
      if (!Array.isArray(f.format) || f.format.length < 1 || f.format.length > 8) return fail(`${where}: rows field "${f.name}" needs a "format" (1-8 parts)`);
      const fmt: RowFormatPart[] = [];
      for (const p of f.format as unknown[]) {
        if (isObj(p) && p.lit !== undefined) {
          if (typeof p.lit !== 'string' || p.lit.length < 1 || p.lit.length > 16 || /[\u0000-\u001f]/.test(p.lit)) return fail(`${where}: rows field "${f.name}": "lit" is 1-16 characters of fixed text`);
          fmt.push({ lit: p.lit });
          continue;
        }
        if (!isObj(p) || typeof p.col !== 'string' || !names.has(p.col)) return fail(`${where}: rows field "${f.name}": every format part names a column`);
        const part: RowFormatPart = { col: p.col };
        for (const k of ['prefix', 'suffix'] as const) {
          if (p[k] === undefined) continue;
          if (typeof p[k] !== 'string' || (p[k] as string).length > 4 || /[\u0000-\u001f]/.test(p[k] as string)) return fail(`${where}: rows field "${f.name}": "${k}" is up to 4 characters`);
          part[k] = p[k] as string;
        }
        if (p.optional !== undefined) { if (typeof p.optional !== 'boolean') return fail(`${where}: rows field "${f.name}": "optional" is true or false`); part.optional = p.optional; }
        if (p.omit !== undefined) { if (!Array.isArray(p.omit) || p.omit.length > 5 || !p.omit.every(x => typeof x === 'string' && x.length <= 40)) return fail(`${where}: rows field "${f.name}": "omit" lists up to 5 values`); part.omit = p.omit as string[]; }
        fmt.push(part);
      }
      field.format = fmt;
      if (typeof f.parse !== 'string' || f.parse.length > 300 || !f.parse.startsWith('^') || !f.parse.endsWith('$')) return fail(`${where}: rows field "${f.name}": "parse" must be a regular expression anchored with ^ and $ (max 300 characters)`);
      let re: RegExp;
      try { re = new RegExp(f.parse); } catch { return fail(`${where}: rows field "${f.name}": "parse" is not a valid regular expression`); }
      const groups = Array.from(f.parse.matchAll(/\(\?<([A-Za-z_][A-Za-z0-9_]*)>/g)).map(m => m[1]);
      if (!groups.length || !groups.every(g => names.has(g))) return fail(`${where}: rows field "${f.name}": the named groups of "parse" must be columns`);
      void re;
      field.parse = f.parse;
      if (f.derive !== undefined) {
        if (!isObj(f.derive) || Object.keys(f.derive).length > 3) return fail(`${where}: rows field "${f.name}": "derive" is an object of up to 3 columns`);
        const d: Record<string, RowDerive> = {};
        for (const [col, rule] of Object.entries(f.derive)) {
          if (!names.has(col) || !isObj(rule) || typeof rule.from !== 'string' || !names.has(rule.from) || typeof rule.startsWith !== 'string' || rule.startsWith.length > 4
            || typeof rule.then !== 'string' || typeof rule.else !== 'string') return fail(`${where}: rows field "${f.name}": "derive.${col}" needs from, startsWith, then and else`);
          d[col] = { from: rule.from, startsWith: rule.startsWith, then: rule.then, else: rule.else };
        }
        field.derive = d;
      }
      if (f.conflict !== undefined) {
        const c = f.conflict;
        if (!isObj(c) || typeof c.column !== 'string' || !names.has(c.column) || typeof c.path !== 'string' || !FIELD_RE.test(c.path)
          || (c.value !== undefined && (typeof c.value !== 'string' || !FIELD_RE.test(c.value)))
          || (c.exclude !== undefined && (typeof c.exclude !== 'string' || !FIELD_RE.test(c.exclude)))) {
          return fail(`${where}: rows field "${f.name}": "conflict" needs "column" (one of its columns), "path" (a list in the context) and optionally "value" and "exclude"`);
        }
        field.conflict = { column: c.column, path: c.path, ...(c.value ? { value: c.value } : {}), ...(c.exclude ? { exclude: c.exclude } : {}) };
      }
    }
    if (f.required !== undefined) { if (typeof f.required !== 'boolean') return fail(`${where}: field "${f.name}": "required" must be true or false`); field.required = f.required; }
    if (f.when !== undefined) { const c = cond(f.when, `${where} field "${f.name}" "when"`); if (!c.ok) return c; field.when = c.value; }
    out.push(field);
  }
  const names = new Set(out.map(f => f.name));
  for (const f of out) {
    if (f.defaultFrom && !names.has(f.defaultFrom.field)) return fail(`${where}: field "${f.name}": "defaultFrom.field" names no field of this editor`);
  }
  return { ok: true, value: out };
}

/** `"open": "dialog"` (with the button's `label`) on a form or editor: the block shows as a button that opens it in a dialog. */
function dialogOpen(b: Obj, where: string): Validated<{ open?: 'dialog'; label?: string }> {
  if (b.open === undefined) {
    if (b.label !== undefined) return fail(`${where}: "label" is only used with "open": "dialog"`);
    return { ok: true, value: {} };
  }
  if (b.open !== 'dialog') return fail(`${where}: "open" must be "dialog" (leave it out to show the block inline)`);
  const label = text(b.label, 40);
  if (!label) return fail(`${where}: "open": "dialog" needs a "label" for its button`);
  return { ok: true, value: { open: 'dialog', label } };
}

/** One stat item (or one of its `alternatives`, which nest at most two deep). */
function validateStatItem(raw: unknown, where: string, statTabs: { tab: string; where: string }[], depth = 0): Validated<StatItem> {
  if (depth > 2) return fail(`${where}: "alternatives" are nested too deeply`);
  if (!isObj(raw)) return fail(`${where}: each stat item must be an object`);
  const label = text(raw.label, 40);
  if (!label) return fail(`${where}: each stat item needs a "label"`);
  const value = raw.value === undefined ? undefined : text(raw.value, 200);
  if (value === null) return fail(`${where}: stat "${label}": "value" must be a template`);
  let count: StatCount | undefined;
  if (raw.count !== undefined) {
    if (!isObj(raw.count)) return fail(`${where}: stat "${label}": "count" must be an object like {"path": "data.items", "where": {...}}`);
    let path: string | undefined;
    if (raw.count.path !== undefined) {
      if (typeof raw.count.path !== 'string' || !FIELD_RE.test(raw.count.path)) return fail(`${where}: stat "${label}": "count.path" must be a dotted path such as "data.items"`);
      path = raw.count.path;
    }
    let whereCond: Cond | undefined;
    if (raw.count.where !== undefined) {
      const c = cond(raw.count.where, `${where} stat "${label}" count "where"`);
      if (!c.ok) return c;
      whereCond = c.value;
    }
    count = { ...(path ? { path } : {}), ...(whereCond ? { where: whereCond } : {}) };
  }
  if (!value && !count) return fail(`${where}: each stat item needs a "value" or a "count"`);
  const sub = raw.sub === undefined ? undefined : text(raw.sub, 200);
  if (sub === null) return fail(`${where}: stat "${label}": "sub" must be text`);
  let tone: StatItem['tone'];
  if (raw.tone !== undefined) {
    if (typeof raw.tone === 'string') {
      if (!(STAT_TONES as readonly string[]).includes(raw.tone)) return fail(`${where}: stat "${label}": "tone" must be one of ${STAT_TONES.join(', ')}`);
      tone = raw.tone as StatTone;
    } else if (isObj(raw.tone)) {
      const keys = Object.keys(raw.tone);
      if (keys.length < 1 || keys.length > STAT_TONES.length || !keys.every(k => (STAT_TONES as readonly string[]).includes(k))) {
        return fail(`${where}: stat "${label}": a "tone" object maps ${STAT_TONES.join(', ')} to conditions`);
      }
      const conditions: Partial<Record<StatTone, Cond>> = {};
      for (const [name, condition] of Object.entries(raw.tone)) {
        const c = cond(condition, `${where} stat "${label}" tone "${name}"`);
        if (!c.ok) return c;
        conditions[name as StatTone] = c.value;
      }
      tone = conditions;
    } else {
      return fail(`${where}: stat "${label}": "tone" must be ${STAT_TONES.join(', ')} or an object of those to conditions`);
    }
  }
  let tab: string | undefined;
  if (raw.tab !== undefined) {
    if (typeof raw.tab !== 'string' || !ID_RE.test(raw.tab)) return fail(`${where}: stat "${label}": "tab" must be a tab id`);
    tab = raw.tab;
    statTabs.push({ tab, where: `${where} stat "${label}"` });
  }
  const bar = raw.bar === undefined ? undefined : text(raw.bar, 200);
  if (bar === null) return fail(`${where}: stat "${label}": "bar" must be a template that gives a number from 0 to 100`);
  const unit = raw.unit === undefined ? undefined : text(raw.unit, 8);
  if (unit === null) return fail(`${where}: stat "${label}": "unit" must be short text`);
  const trend = validateTrend(raw.trend, `${where} stat "${label}"`);
  if (!trend.ok) return trend;
  const thresholds = validateThresholds(raw.thresholds, `${where} stat "${label}"`);
  if (!thresholds.ok) return thresholds;
  const decimals = validateDecimals(raw.decimals, `${where} stat "${label}"`);
  if (!decimals.ok) return decimals;
  const emphasis = validateEmphasis(raw.emphasis, `${where} stat "${label}"`);
  if (!emphasis.ok) return emphasis;
  let format: ValueFormat | undefined;
  if (raw.format !== undefined) {
    if (typeof raw.format !== 'string' || !(VALUE_FORMATS as readonly string[]).includes(raw.format)) {
      return fail(`${where}: stat "${label}": "format" must be one of ${VALUE_FORMATS.join(', ')}`);
    }
    format = raw.format as ValueFormat;
  }
  let when: Cond | undefined;
  if (raw.when !== undefined) {
    const c = cond(raw.when, `${where} stat "${label}" "when"`);
    if (!c.ok) return c;
    when = c.value;
  }
  let alternatives: StatItem[] | undefined;
  if (raw.alternatives !== undefined) {
    if (!Array.isArray(raw.alternatives) || raw.alternatives.length < 1 || raw.alternatives.length > 4) {
      return fail(`${where}: stat "${label}": "alternatives" must list 1-4 tiles`);
    }
    alternatives = [];
    for (const alt of raw.alternatives as unknown[]) {
      const v = validateStatItem(alt, where, statTabs, depth + 1);
      if (!v.ok) return v;
      alternatives.push(v.value);
    }
  }
  const hideW = validateHideBelow(raw.hideBelow, `${where}: stat "${label}"`);
  if (!hideW.ok) return hideW;
  const hideH = validateHideBelowHeight(raw.hideBelowHeight, `${where}: stat "${label}"`);
  if (!hideH.ok) return hideH;
  return {
    ok: true,
    value: {
      ...hideW.value, ...hideH.value,
      label, ...(value ? { value } : {}), ...(count ? { count } : {}), ...(sub ? { sub } : {}), ...(tone ? { tone } : {}), ...(tab ? { tab } : {}),
      ...(bar ? { bar } : {}), ...(unit ? { unit } : {}), ...(trend.value ? { trend: trend.value } : {}), ...(thresholds.value ? { thresholds: thresholds.value } : {}),
      ...(decimals.value !== undefined ? { decimals: decimals.value } : {}), ...(emphasis.value ? { emphasis: emphasis.value } : {}),
      ...(format ? { format } : {}), ...(when ? { when } : {}), ...(alternatives ? { alternatives } : {}),
    },
  };
}

/** The `label value` pairs of an `info` block or a block's `footer`. */
function validateInfoItems(raw: unknown, where: string): Validated<InfoItem[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) return fail(`${where}: "items" must list 1-8 pairs`);
  const items: InfoItem[] = [];
  for (const x of raw as unknown[]) {
    if (!isObj(x)) return fail(`${where}: each item must be an object like {"label": "Mounts", "value": "{n}"}`);
    const label = text(x.label, 40);
    const value = text(x.value, 200);
    if (!label || !value) return fail(`${where}: each item needs a "label" and a "value" template`);
    let format: ValueFormat | undefined;
    if (x.format !== undefined) {
      if (typeof x.format !== 'string' || !(VALUE_FORMATS as readonly string[]).includes(x.format)) {
        return fail(`${where}: item "${label}": "format" must be one of ${VALUE_FORMATS.join(', ')}`);
      }
      format = x.format as ValueFormat;
    }
    let when: Cond | undefined;
    if (x.when !== undefined) {
      const c = cond(x.when, `${where} item "${label}" "when"`);
      if (!c.ok) return c;
      when = c.value;
    }
    items.push({ label, value, ...(format ? { format } : {}), ...(when ? { when } : {}) });
  }
  return { ok: true, value: items };
}

export function validateLayout(
  rawBlocks: unknown, actionIds: ReadonlySet<string>, innerView: ViewValidator, validateFields: (raw: unknown, where: string) => Validated<FieldSpec[]>,
  kinds: ReadonlySet<string> = new Set(), allowGates = false, uploadActions: ReadonlyMap<string, ActionSpec> = new Map(),
  /** True when these blocks stand inside a `columns` column: a `columns` block may not be nested in another. */
  inColumns = false
): Validated<Block[]> {
  let count = 0;
  // Every tab id of this screen, and every stat tile that links to one; checked once the whole tree is known.
  const tabIds = new Set<string>();
  const statTabs: { tab: string; where: string }[] = [];
  const walk = (raw: unknown, depth: number, where: string, nested = inColumns): Validated<Block[]> => {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 30) return fail(`${where}: "blocks" must list 1-30 blocks`);
    if (depth > MAX_BLOCK_DEPTH) return fail(`${where}: blocks are nested too deeply`);
    const out: Block[] = [];
    for (const b of raw as unknown[]) {
      if (++count > MAX_BLOCKS) return fail(`a layout may have at most ${MAX_BLOCKS} blocks`);
      if (!isObj(b) || typeof b.type !== 'string') return fail(`${where}: each block needs a "type"`);
      const w = `${where} ${b.type} block`;
      const when = whenOf(b, w);
      if (!when.ok) return when;
      const hb = validateHideBelow(b.hideBelow, w);
      if (!hb.ok) return hb;
      const hh = validateHideBelowHeight(b.hideBelowHeight, w);
      if (!hh.ok) return hh;
      const sh = validateShowBelowHeight(b.showBelowHeight, w);
      if (!sh.ok) return sh;
      const base = { ...(when.value ? { when: when.value } : {}), ...hb.value, ...hh.value, ...sh.value };
      const actionRef = (id: unknown): string | null => (typeof id === "string" && actionIds.has(id) ? id : null);
      switch (b.type) {
        case 'section': {
          const title = text(b.title, 80);
          if (!title) return fail(`${w}: a title is required`);
          const badges: Badge[] = [];
          if (b.badges !== undefined) {
            if (!Array.isArray(b.badges) || b.badges.length > 4) return fail(`${w}: "badges" must list up to 4 badges`);
            for (const x of b.badges as unknown[]) {
              if (!isObj(x)) return fail(`${w}: each badge must be an object`);
              const t = text(x.text, 40);
              if (!t || !(BADGE_COLORS as readonly string[]).includes(String(x.color))) return fail(`${w}: each badge needs text and a color (${BADGE_COLORS.join(', ')})`);
              const bw = whenOf(x, `${w} badge`);
              if (!bw.ok) return bw;
              badges.push({ text: t, color: x.color as Badge['color'], ...(bw.value ? { when: bw.value } : {}) });
            }
          }
          const summary = b.summary === undefined ? undefined : text(b.summary, 200);
          if (summary === null) return fail(`${w}: "summary" must be text`);
          const inner = walk(b.blocks, depth + 1, w, nested);
          if (!inner.ok) return inner;
          out.push({ type: 'section', title, defaultOpen: b.defaultOpen === true, badges, ...(summary ? { summary } : {}), blocks: inner.value, ...base });
          break;
        }
        case 'kv': {
          const items = validateFields(b.items, `${w} items`);
          if (!items.ok) return items;
          out.push({ type: 'kv', items: items.value, ...base });
          break;
        }
        case 'stat': {
          if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 12) return fail(`${w}: "items" must list 1-12 stat tiles`);
          const sizing = validateBlockSizing(b, w);
          if (!sizing.ok) return sizing;
          const items: StatItem[] = [];
          for (const raw of b.items as unknown[]) {
            const item = validateStatItem(raw, w, statTabs);
            if (!item.ok) return item;
            items.push(item.value);
          }
          const footer = b.footer === undefined ? undefined : validateInfoItems(b.footer, `${w} footer`);
          if (footer && !footer.ok) return footer;
          out.push({ type: 'stat', items, ...sizing.value, ...(footer && footer.value.length ? { footer: footer.value } : {}), ...base });
          break;
        }
        case 'gauges': {
          const sizing = validateBlockSizing(b, w);
          if (!sizing.ok) return sizing;
          const thickness = validateGaugeThickness(b.thickness, w);
          if (!thickness.ok) return thickness;
          const list = b.path !== undefined || b.item !== undefined;
          if (list && b.items !== undefined) return fail(`${w}: give either "items" or "path" (with "item"), not both`);
          let items: GaugeItem[] | undefined;
          let path: string | undefined;
          let item: GaugeItem | undefined;
          let empty: string | undefined;
          if (list) {
            if (typeof b.path !== 'string' || !FIELD_RE.test(b.path)) return fail(`${w}: "path" must be a dotted path into the widget's data`);
            path = b.path;
            const g = validateGaugeItem(b.item, w);
            if (!g.ok) return g;
            item = g.value;
            if (b.empty !== undefined) {
              const e = text(b.empty, 80);
              if (!e) return fail(`${w}: "empty" must be short text`);
              empty = e;
            }
          } else {
            if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 12) return fail(`${w}: "items" must list 1-12 ring gauges, or give "path" and "item"`);
            items = [];
            for (const rawItem of b.items as unknown[]) {
              const g = validateGaugeItem(rawItem, w);
              if (!g.ok) return g;
              items.push(g.value);
            }
          }
          const footer = b.footer === undefined ? undefined : validateInfoItems(b.footer, `${w} footer`);
          if (footer && !footer.ok) return footer;
          const expand = validateExpand(b.expand, w);
          if (!expand.ok) return expand;
          if (expand.value && !list) return fail(`${w}: "expand" needs a gauge list ("path" and "item")`);
          out.push({
            type: 'gauges', ...(items ? { items } : { path: path!, item: item! }), ...(empty ? { empty } : {}), ...(expand.value ? { expand: expand.value } : {}), ...sizing.value,
            ...(thickness.value ? { thickness: thickness.value } : {}), ...(footer && footer.value.length ? { footer: footer.value } : {}), ...base,
          });
          break;
        }
        case 'meters': {
          const meters = validateMeters(b, w);
          if (!meters.ok) return meters;
          const expand = validateExpand(b.expand, w);
          if (!expand.ok) return expand;
          if (expand.value && (meters.value.layout !== 'rows' || meters.value.shape !== 'bar')) return fail(`${w}: "expand" is for meters with the "bar" shape in "rows" layout`);
          out.push({ type: 'meters', ...meters.value, ...(expand.value ? { expand: expand.value } : {}), ...base });
          break;
        }
        case 'info': {
          const items = validateInfoItems(b.items, w);
          if (!items.ok) return items;
          out.push({ type: 'info', items: items.value, ...base });
          break;
        }
        case 'text': {
          const t = text(b.text, 1000);
          if (!t) return fail(`${w}: "text" is required`);
          out.push({ type: 'text', text: t, ...base });
          break;
        }
        case 'notice': {
          const t = text(b.text, 400);
          if (!t || (b.level !== 'info' && b.level !== 'warning' && b.level !== 'error')) return fail(`${w}: needs "level" (info, warning or error) and "text"`);
          let action: string | undefined;
          let actionLabel: string | undefined;
          if (b.action !== undefined || b.actionLabel !== undefined) {
            if (typeof b.action !== 'string' || actionRef(b.action) === null) return fail(`${w}: "action" must name an action this widget declares`);
            const label = text(b.actionLabel, 40);
            if (!label) return fail(`${w}: "actionLabel" is required with "action"`);
            action = b.action; actionLabel = label;
          }
          let dismissKey: string | undefined;
          if (b.dismissKey !== undefined) {
            if (typeof b.dismissKey !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(b.dismissKey)) return fail(`${w}: "dismissKey" must be 1-80 letters, digits, dots, dashes or underscores`);
            dismissKey = b.dismissKey;
          }
          let dismissReset: string | undefined;
          if (b.dismissReset !== undefined) {
            if (typeof b.dismissReset !== 'string' || !FIELD_RE.test(b.dismissReset)) return fail(`${w}: "dismissReset" must be a dotted path`);
            dismissReset = b.dismissReset;
          }
          if (dismissReset && !dismissKey) return fail(`${w}: "dismissReset" needs a "dismissKey"`);
          out.push({ type: 'notice', level: b.level, text: t, ...(action ? { action, actionLabel } : {}), ...(dismissKey ? { dismissKey } : {}), ...(dismissReset ? { dismissReset } : {}), ...base });
          break;
        }
        case 'buttons': {
          if (!Array.isArray(b.actions) || b.actions.length < 1 || b.actions.length > 10 || !b.actions.every(a => actionRef(a) !== null)) {
            return fail(`${w}: "actions" must list ids of actions this widget declares`);
          }
          out.push({ type: 'buttons', actions: b.actions as string[], ...base });
          break;
        }
        case 'form': {
          if (!Array.isArray(b.fields) || b.fields.length < 1 || b.fields.length > 8) return fail(`${w}: "fields" must list 1-8 fields`);
          const fields: FormField[] = [];
          for (const f of b.fields as unknown[]) {
            if (!isObj(f) || typeof f.name !== 'string' || !ID_RE.test(f.name)) return fail(`${w}: each field needs a "name" (lowercase letters, digits, underscores)`);
            const label = text(f.label, 60);
            if (!label || (f.input !== 'number' && f.input !== 'text' && f.input !== 'select')) return fail(`${w}: field "${f.name}" needs a label and an input (number, text or select)`);
            if (f.value !== undefined && (typeof f.value !== 'string' || !FIELD_RE.test(f.value))) return fail(`${w}: field "${f.name}": "value" must be a path into the context`);
            const placeholder = f.placeholder === undefined ? undefined : text(f.placeholder, 60);
            const help = f.help === undefined ? undefined : text(f.help, 300);
            if (placeholder === null || help === null) return fail(`${w}: field "${f.name}": placeholder and help must be text`);
            let opts: { value: string; label: string }[] | undefined;
            if (f.input === 'select') { const o = options(f.options, `${w} field "${f.name}"`); if (!o.ok) return o; opts = o.value; }
            fields.push({ name: f.name, label, input: f.input, ...(f.value ? { value: f.value as string } : {}), ...(placeholder ? { placeholder } : {}), ...(help ? { help } : {}), ...(opts ? { options: opts } : {}) });
          }
          if (!isObj(b.submit) || actionRef(b.submit.action) === null) return fail(`${w}: "submit.action" must be the id of an action this widget declares`);
          const label = text(b.submit.label, 40);
          if (!label) return fail(`${w}: "submit.label" is required`);
          const params: Record<string, string> = {};
          if (b.submit.params !== undefined) {
            if (!isObj(b.submit.params)) return fail(`${w}: "submit.params" must map action parameters to form fields`);
            for (const [p, field] of Object.entries(b.submit.params)) {
              if (typeof field !== 'string' || !fields.some(f => f.name === field)) return fail(`${w}: "submit.params.${p}" must name a field of this form`);
              params[p] = field;
            }
          }
          const title = b.title === undefined ? undefined : text(b.title, 80);
          if (title === null) return fail(`${w}: "title" must be text`);
          const opened = dialogOpen(b, w);
          if (!opened.ok) return opened;
          out.push({ type: 'form', ...(title ? { title } : {}), fields, submit: { action: b.submit.action as string, label, params }, ...opened.value, ...base });
          break;
        }
        case 'select': {
          const label = text(b.label, 60);
          if (!label || typeof b.value !== 'string' || !FIELD_RE.test(b.value)) return fail(`${w}: needs a label and a "value" path into the context`);
          const o = options(b.options, w);
          if (!o.ok) return o;
          if (actionRef(b.action) === null || typeof b.param !== 'string' || !ID_RE.test(b.param)) return fail(`${w}: needs "action" (an action of this widget) and "param" (the action parameter that receives the choice)`);
          out.push({ type: 'select', label, value: b.value, options: o.value, action: b.action as string, param: b.param, ...base });
          break;
        }
        case 'jobProgress':
          out.push({ type: 'jobProgress', ...base });
          break;
        case 'code': {
          if (typeof b.value !== 'string' || !FIELD_RE.test(b.value)) return fail(`${w}: "value" must be a path into the context`);
          const title = b.title === undefined ? undefined : text(b.title, 80);
          if (title === null) return fail(`${w}: "title" must be short text`);
          if (b.filename !== undefined && (typeof b.filename !== 'string' || !/^[A-Za-z0-9._-]{1,60}$/.test(b.filename))) return fail(`${w}: "filename" must be a plain file name`);
          out.push({ type: 'code', ...(title ? { title } : {}), value: b.value, ...(b.filename ? { filename: b.filename as string } : {}), ...base });
          break;
        }
        case 'tabs': {
          if (!Array.isArray(b.tabs) || b.tabs.length < 1 || b.tabs.length > 12) return fail(`${w}: "tabs" must list 1-12 tabs`);
          const tabs: { id: string; label: string; count?: string; blocks: Block[] }[] = [];
          for (const t of b.tabs as unknown[]) {
            if (!isObj(t) || typeof t.id !== 'string' || !ID_RE.test(t.id) || tabs.some(x => x.id === t.id)) return fail(`${w}: each tab needs a unique "id" (lowercase letters, digits, underscores)`);
            tabIds.add(t.id);
            const label = text(t.label, 40);
            if (!label) return fail(`${w}: tab "${t.id}" needs a label`);
            let count: string | undefined;
            if (t.count !== undefined) {
              if (typeof t.count !== 'string' || !FIELD_RE.test(t.count)) return fail(`${w}: tab "${t.id}": "count" must be a dotted data path such as "datasets.images"`);
              count = t.count;
            }
            const inner = walk(t.blocks, depth + 1, `${w} tab "${t.id}"`, nested);
            if (!inner.ok) return inner;
            tabs.push({ id: t.id, label, ...(count ? { count } : {}), blocks: inner.value });
          }
          out.push({ type: 'tabs', tabs, ...base });
          break;
        }
        case 'editor': {
          const fields = validateEditorFields(b.fields, w, kinds);
          if (!fields.ok) return fail(fields.error);
          const tabs: EditorTab[] = [];
          if (b.tabs !== undefined) {
            if (!Array.isArray(b.tabs) || b.tabs.length < 1 || b.tabs.length > 8) return fail(`${w}: "tabs" must list 1-8 tabs`);
            for (const t of b.tabs as unknown[]) {
              const label = isObj(t) ? text(t.label, 40) : null;
              if (!isObj(t) || typeof t.id !== 'string' || !ID_RE.test(t.id) || !label) return fail(`${w}: each tab needs an "id" (lowercase letters, digits, underscores) and a label`);
              if (tabs.some(x => x.id === t.id)) return fail(`${w}: the tab "${t.id}" is listed twice`);
              tabs.push({ id: t.id, label });
            }
          }
          for (const f of fields.value) {
            if (f.tab !== undefined && !tabs.some(t => t.id === f.tab)) return fail(`${w}: field "${f.name}": "tab" names no tab of this editor ("${f.tab}")`);
          }
          let review: EditorReview | undefined;
          if (b.review !== undefined) {
            if (!isObj(b.review)) return fail(`${w}: "review" must be an object`);
            const label = text(b.review.label, 40);
            if (!label) return fail(`${w}: "review.label" is required`);
            const keys = new Set(fields.value.map(f => f.key ?? f.name));
            const byName = new Set(fields.value.map(f => f.name));
            let preview: EditorPreview | undefined;
            if (b.review.preview !== undefined) {
              const p = b.review.preview;
              if (!isObj(p) || typeof p.program !== 'string' || p.program.length < 1 || p.program.length > 200 || /[\u0000-\u001f]/.test(p.program)) return fail(`${w}: "review.preview.program" must be a short command`);
              const flagMapOf = (raw: unknown): Record<string, string> | null => {
                if (!isObj(raw) || Object.keys(raw).length > 40) return null;
                const out2: Record<string, string> = {};
                for (const [k, v] of Object.entries(raw)) {
                  if (!keys.has(k) || typeof v !== 'string' || v.length < 1 || v.length > 40) return null;
                  out2[k] = v;
                }
                return out2;
              };
              const settingsMap = p.settings === undefined ? undefined : flagMapOf(p.settings);
              const flagMap = p.flags === undefined ? undefined : flagMapOf(p.flags);
              if ((p.settings !== undefined && !settingsMap) || (p.flags !== undefined && !flagMap)) return fail(`${w}: "review.preview" maps settings keys to flags (a key the fields do not have is an error)`);
              if (p.entrypoint !== undefined && (typeof p.entrypoint !== 'string' || !byName.has(p.entrypoint))) return fail(`${w}: "review.preview.entrypoint" must name a field`);
              if (p.image !== undefined && (typeof p.image !== 'string' || !byName.has(p.image))) return fail(`${w}: "review.preview.image" must name a field`);
              let args: string[] | undefined;
              if (p.args !== undefined) {
                if (!Array.isArray(p.args) || p.args.length > 4 || !p.args.every(a => typeof a === 'string' && byName.has(a))) return fail(`${w}: "review.preview.args" lists fields of this editor (the image, the command)`);
                args = p.args as string[];
              }
              preview = {
                program: p.program, ...(settingsMap ? { settings: settingsMap } : {}), ...(flagMap ? { flags: flagMap } : {}),
                ...(args ? { args } : {}), ...(typeof p.entrypoint === 'string' ? { entrypoint: p.entrypoint } : {}), ...(typeof p.image === 'string' ? { image: p.image } : {}),
              };
            }
            let reviewText: string | undefined;
            if (b.review.text !== undefined) {
              if (typeof b.review.text !== 'string' || !byName.has(b.review.text)) return fail(`${w}: "review.text" must name a field`);
              reviewText = b.review.text;
            }
            const template = b.review.template === undefined ? undefined : text(b.review.template, 400);
            if (template === null) return fail(`${w}: "review.template" must be text`);
            let when: Cond | undefined;
            if (b.review.when !== undefined) { const c = cond(b.review.when, `${w} review "when"`); if (!c.ok) return c; when = c.value; }
            if (!preview && !reviewText && !template) return fail(`${w}: "review" needs "preview", "text" or "template"`);
            review = { label, ...(reviewText ? { text: reviewText } : {}), ...(template ? { template } : {}), ...(preview ? { preview } : {}), ...(when ? { when } : {}) };
          }
          if (b.param !== undefined && (typeof b.param !== 'string' || !PARAM_RE.test(b.param))) return fail(`${w}: "param" must name the text parameter of the submit actions that receives the settings`);
          if (!Array.isArray(b.submits) || b.submits.length < 1 || b.submits.length > 4) return fail(`${w}: "submits" must list 1-4 buttons`);
          const submits: EditorSubmit[] = [];
          for (const s of b.submits as unknown[]) {
            if (!isObj(s) || actionRef(s.action) === null) return fail(`${w}: each submit needs "action", the id of an action this widget declares`);
            const label = text(s.label, 40);
            if (!label) return fail(`${w}: each submit needs a label`);
            if (s.style !== undefined && s.style !== 'primary' && s.style !== 'danger') return fail(`${w}: submit "style" must be primary or danger`);
            if (s.onlyWhenElevated !== undefined && typeof s.onlyWhenElevated !== 'boolean') return fail(`${w}: submit "${label}": "onlyWhenElevated" is true or false`);
            if (s.onlyWhenElevated === true && !fields.value.some(f => f.elevated !== undefined)) return fail(`${w}: submit "${label}": "onlyWhenElevated" needs a field with "elevated"`);
            const params: Record<string, string> = {};
            if (s.params !== undefined) {
              if (!isObj(s.params)) return fail(`${w}: submit "params" must map action parameters to values`);
              for (const [p, src] of Object.entries(s.params)) {
                if (!PARAM_RE.test(p)) return fail(`${w}: "${p}" is not a parameter name`);
                const lit = typeof src === 'string' && src.startsWith('literal:') && LITERAL_RE.test(src.slice(8));
                if (typeof src !== 'string' || (!lit && !FIELD_RE.test(src))) return fail(`${w}: submit parameter "${p}" must come from "values.<field>", a context path such as "context.name", or "literal:<text>"`);
                if (src.startsWith('values.') && !fields.value.some(f => f.name === src.slice(7))) return fail(`${w}: submit parameter "${p}" refers to the unknown field "${src.slice(7)}"`);
                params[p] = src;
              }
            }
            submits.push({
              action: s.action as string, label, style: s.style === 'danger' ? 'danger' : 'primary', params,
              ...(s.onlyWhenElevated === true ? { onlyWhenElevated: true } : {}),
            });
          }
          const opened = dialogOpen(b, w);
          if (!opened.ok) return opened;
          out.push({
            type: 'editor', fields: fields.value, ...(typeof b.param === 'string' ? { param: b.param } : {}), submits,
            ...(tabs.length ? { tabs } : {}), ...(review ? { review } : {}), ...opened.value, ...base,
          });
          break;
        }
        case 'columns': {
          if (nested) return fail(`${w}: a "columns" block cannot hold another "columns" block`);
          if (!Array.isArray(b.columns) || b.columns.length < 2 || b.columns.length > 3) return fail(`${w}: "columns" must list 2 or 3 columns`);
          const columns: { width: number; blocks: Block[] }[] = [];
          for (const [index, raw] of (b.columns as unknown[]).entries()) {
            if (!isObj(raw)) return fail(`${w}: column ${index + 1} must be an object with "blocks"`);
            let width = 1;
            if (raw.width !== undefined) {
              if (typeof raw.width !== 'number' || !Number.isInteger(raw.width) || raw.width < 1 || raw.width > 3) {
                return fail(`${w}: column ${index + 1}: "width" must be 1, 2 or 3`);
              }
              width = raw.width;
            }
            const inner = walk(raw.blocks, depth + 1, `${w} column ${index + 1}`, true);
            if (!inner.ok) return inner;
            columns.push({ width, blocks: inner.value });
          }
          out.push({ type: 'columns', columns, ...base });
          break;
        }
        case 'upload': {
          const upload = uploadActions.get(b.action as string);
          if (!upload) return fail(`${w}: "action" must name one of this widget's "upload" actions`);
          const label = b.label === undefined ? undefined : text(b.label, 40);
          if (label === null) return fail(`${w}: "label" must be short text`);
          if (b.accept !== undefined && (typeof b.accept !== 'string' || !/^[A-Za-z0-9.,*+_-]{1,120}$/.test(b.accept))) {
            return fail(`${w}: "accept" must be a file type list such as ".gcode" or ".gcode,.gco"`);
          }
          const paramOf = (name: string) => Object.prototype.hasOwnProperty.call(upload.params, name) ? upload.params[name] : null;
          const params: Record<string, string> = {};
          if (b.params !== undefined) {
            if (!isObj(b.params) || Object.keys(b.params).length > 12) return fail(`${w}: "params" must map up to 12 action parameters to context paths`);
            for (const [name, path] of Object.entries(b.params)) {
              if (!PARAM_RE.test(name)) return fail(`${w}: "${name}" is not a parameter name`);
              if (name === 'name') return fail(`${w}: the file's own name fills the action's "name" parameter, so "params" cannot set it`);
              if (!paramOf(name)) return fail(`${w}: "params" names "${name}", which the action "${upload.id}" does not take`);
              const literal = typeof path === 'string' && path.startsWith('literal:') && /^[A-Za-z0-9_.:/ -]{0,200}$/.test(path.slice(8));
              if (typeof path !== 'string' || (!literal && !FIELD_RE.test(path))) {
                return fail(`${w}: "params.${name}" must be a context path such as "{context.folder}", or "literal:<text>"`);
              }
              params[name] = path;
            }
          }
          if (b.overwrite !== undefined) {
            const declared = typeof b.overwrite === 'string' ? paramOf(b.overwrite) : null;
            if (!declared || declared.type !== 'boolean') return fail(`${w}: "overwrite" must name a boolean parameter of the action "${upload.id}"`);
          }
          const choices: string[] = [];
          if (b.choices !== undefined) {
            if (!Array.isArray(b.choices) || b.choices.length < 1 || b.choices.length > 4) return fail(`${w}: "choices" must list 1-4 boolean parameters of the action`);
            for (const name of b.choices as unknown[]) {
              if (typeof name !== 'string' || !PARAM_RE.test(name)) return fail(`${w}: each choice must be a parameter name`);
              if (choices.includes(name)) return fail(`${w}: the choice "${name}" is listed twice`);
              if (name === b.overwrite) return fail(`${w}: "${name}" cannot be both a choice and the "overwrite" parameter`);
              const declared = paramOf(name);
              if (!declared || declared.type !== 'boolean') return fail(`${w}: the choice "${name}" must be a boolean parameter of the action "${upload.id}"`);
              choices.push(name);
            }
          }
          out.push({
            type: 'upload', action: upload.id, ...(label ? { label } : {}), ...(typeof b.accept === 'string' ? { accept: b.accept } : {}),
            ...(Object.keys(params).length ? { params } : {}), ...(typeof b.overwrite === 'string' ? { overwrite: b.overwrite } : {}),
            ...(choices.length ? { choices } : {}), ...base,
          });
          break;
        }
        case 'view': {
          // A view block holds its own layout, which may hold columns again: the flag travels with the walk.
          const v = innerView(b.view, nested);
          if (!v.ok) return v;
          if (v.value.type === 'layout') return fail(`${w}: a view block cannot hold another layout`);
          if (b.path !== undefined && (typeof b.path !== 'string' || !FIELD_RE.test(b.path))) return fail(`${w}: "path" must be a dotted path into the widget's data`);
          out.push({ type: 'view', view: v.value, ...(typeof b.path === 'string' ? { path: b.path } : {}), ...base });
          break;
        }
        case 'camera': {
          const mode = b.mode === undefined ? 'live' : b.mode;
          if (mode !== 'live' && mode !== 'latest') return fail(`${w}: "mode" must be "live" or "latest"`);
          if (b.history !== undefined && typeof b.history !== 'boolean') return fail(`${w}: "history" must be true or false`);
          for (const key of Object.keys(b)) {
            if (!['type', 'mode', 'history', 'rotate', 'flipX', 'flipY', 'when', 'hideBelow', 'hideBelowHeight', 'showBelowHeight'].includes(key)) {
              return fail(`${w}: "${key}" is not a camera block key (mode, history, rotate, flipX, flipY, when, hideBelow, hideBelowHeight, showBelowHeight)`);
            }
          }
          // The picture itself is never changed: a quarter turn and a mirror are drawn by the browser.
          let rotate: number | string | undefined;
          if (b.rotate !== undefined) {
            const value: unknown = b.rotate;
            const template = typeof value === 'string' && templateOf(value) !== null;
            if (typeof value === 'number' ? ![0, 90, 180, 270].includes(value) : !template) {
              return fail(`${w}: "rotate" must be 0, 90, 180 or 270, or a template such as "{data.camera.rotation}"`);
            }
            rotate = value as number | string;
          }
          const flip = (name: 'flipX' | 'flipY'): Validated<boolean | string | undefined> => {
            const value = b[name];
            if (value === undefined) return { ok: true, value: undefined };
            const template = typeof value === 'string' && templateOf(value) !== null;
            if (typeof value !== 'boolean' && !template) {
              return fail(`${w}: "${name}" must be true or false, or a template such as "{data.camera.flipHorizontal}"`);
            }
            return { ok: true, value };
          };
          const flipX = flip('flipX');
          if (!flipX.ok) return flipX;
          const flipY = flip('flipY');
          if (!flipY.ok) return flipY;
          out.push({
            type: 'camera', mode, history: b.history === true, ...(rotate !== undefined ? { rotate } : {}),
            ...(flipX.value !== undefined ? { flipX: flipX.value } : {}), ...(flipY.value !== undefined ? { flipY: flipY.value } : {}), ...base,
          });
          break;
        }
        case 'gates': {
          if (!allowGates) return fail(`${w}: needs the widget's "reachability" block, which declares the check and the start/stop actions`);
          const empty = b.empty === undefined ? undefined : text(b.empty, 200);
          if (empty === null) return fail(`${w}: "empty" must be text (max 200 characters)`);
          out.push({ type: 'gates', ...(empty ? { empty } : {}), ...base });
          break;
        }
        case 'terminal': {
          if (actionRef(b.action) === null) return fail(`${w}: "action" must name an action this widget declares`);
          if (b.path !== undefined && (typeof b.path !== 'string' || !FIELD_RE.test(b.path))) return fail(`${w}: "path" must be a dotted path into the widget's data`);
          const label = b.label === undefined ? undefined : text(b.label, 120);
          if (label === null) return fail(`${w}: "label" must be a template of up to 120 characters`);
          const detail = b.detail === undefined ? undefined : text(b.detail, 120);
          if (detail === null) return fail(`${w}: "detail" must be a template of up to 120 characters`);
          const only = b.only === undefined ? undefined : cond(b.only, `${w} "only"`);
          if (only && !only.ok) return only;
          const empty = b.empty === undefined ? undefined : text(b.empty, 80);
          if (empty === null) return fail(`${w}: "empty" must be short text`);
          out.push({
            type: 'terminal', action: b.action as string, ...(typeof b.path === 'string' ? { path: b.path } : {}),
            ...(label ? { label } : {}), ...(detail ? { detail } : {}), ...(only && only.value ? { only: only.value } : {}), ...(empty ? { empty } : {}), ...base,
          });
          break;
        }
        case 'files': {
          if (typeof b.dataset !== 'string' || !ID_RE.test(b.dataset)) return fail(`${w}: "dataset" must name the dataset that lists a folder`);
          if (b.pathParam !== undefined && (typeof b.pathParam !== 'string' || !PARAM_RE.test(b.pathParam))) {
            return fail(`${w}: "pathParam" must be a parameter name (default "path")`);
          }
          if (b.roots !== undefined && (typeof b.roots !== 'string' || !ID_RE.test(b.roots))) {
            return fail(`${w}: "roots" must name a dataset of the widget`);
          }
          if (b.archiveList !== undefined && (typeof b.archiveList !== 'string' || !ID_RE.test(b.archiveList))) {
            return fail(`${w}: "archiveList" must name a dataset of the widget`);
          }
          if (b.capabilities !== undefined && (typeof b.capabilities !== 'string' || !ID_RE.test(b.capabilities))) {
            return fail(`${w}: "capabilities" must name a dataset of the widget`);
          }
          for (const slot of ['search', 'folderSize', 'acl', 'aclService'] as const) {
            if (b[slot] !== undefined && (typeof b[slot] !== 'string' || !ID_RE.test(b[slot]))) {
              return fail(`${w}: "${slot}" must name a dataset of the widget`);
            }
          }
          const startPath = b.startPath === undefined ? undefined : text(b.startPath, 4096);
          if (startPath === null) return fail(`${w}: "startPath" must be a path (max 4096 characters)`);
          const flabel = b.label === undefined ? undefined : text(b.label, 80);
          if (flabel === null) return fail(`${w}: "label" must be short text`);
          const slots = ['upload', 'open', 'preview', 'previewStream', 'terminal', 'edit', 'download', 'rename', 'copy', 'move', 'delete', 'newFolder', 'newFile', 'extract'] as const;
          const picked: Partial<Record<(typeof slots)[number], string>> = {};
          for (const slot of slots) {
            if (b[slot] === undefined) continue;
            if (actionRef(b[slot]) === null) return fail(`${w}: "${slot}" must name an action this widget declares`);
            picked[slot] = b[slot] as string;
          }
          let extra: string[] | undefined;
          if (b.actions !== undefined) {
            if (!Array.isArray(b.actions) || b.actions.length < 1 || b.actions.length > 12) {
              return fail(`${w}: "actions" must list 1-12 action ids`);
            }
            extra = [];
            for (const id of b.actions as unknown[]) {
              const ref = actionRef(id);
              if (ref === null) return fail(`${w}: "actions" must list actions this widget declares`);
              extra.push(ref);
            }
          }
          let elevatedMap: Record<string, string> | undefined;
          if (b.elevated !== undefined) {
            if (!isObj(b.elevated) || Object.keys(b.elevated).length > 30) return fail(`${w}: "elevated" must map at most 30 action ids to action ids`);
            elevatedMap = {};
            for (const [id, target] of Object.entries(b.elevated)) {
              const ref = actionRef(target);
              if (!PARAM_RE.test(id) || ref === null) return fail(`${w}: "elevated" maps action ids to actions this widget declares`);
              elevatedMap[id] = ref;
            }
          }
          let settings: { showHidden?: string; sort?: string; look?: string; bookmarks?: string } | undefined;
          if (b.settings !== undefined) {
            if (!isObj(b.settings)) return fail(`${w}: "settings" must map showHidden, sort, look and bookmarks to config keys`);
            settings = {};
            for (const key of ['showHidden', 'sort', 'look', 'bookmarks'] as const) {
              const value = b.settings[key];
              if (value === undefined) continue;
              if (typeof value !== 'string' || value.length > 120 || !/^[A-Za-z][A-Za-z0-9_.]*$/.test(value)) {
                return fail(`${w}: "settings.${key}" must name a config key`);
              }
              settings[key] = value;
            }
          }
          let bootMap: { setting?: string; list?: string; info?: string; preview?: string; download?: string } | undefined;
          if (b.boot !== undefined) {
            if (!isObj(b.boot)) return fail(`${w}: "boot" must be an object`);
            bootMap = {};
            if (b.boot.setting !== undefined) {
              if (typeof b.boot.setting !== 'string' || b.boot.setting.length > 120 || !/^[A-Za-z][A-Za-z0-9_.]*$/.test(b.boot.setting)) {
                return fail(`${w}: "boot.setting" must name a config key`);
              }
              bootMap.setting = b.boot.setting;
            }
            for (const key of ['list', 'info', 'preview', 'download'] as const) {
              const value = b.boot[key];
              if (value === undefined) continue;
              if (typeof value !== 'string' || !PARAM_RE.test(value)) return fail(`${w}: "boot.${key}" must name a dataset or action`);
              bootMap[key] = value;
            }
          }
          let argMap: Record<string, string> | undefined;
          if (b.args !== undefined) {
            if (!isObj(b.args)) return fail(`${w}: "args" must map parameters to config keys`);
            argMap = {};
            for (const [name, key] of Object.entries(b.args)) {
              if (!PARAM_RE.test(name)) return fail(`${w}: "args" has an invalid parameter name "${name}"`);
              if (typeof key !== 'string' || key.length > 120 || !/^[A-Za-z][A-Za-z0-9_.]*$/.test(key)) {
                return fail(`${w}: "args.${name}" must name a config key`);
              }
              argMap[name] = key;
            }
          }
          out.push({
            type: 'files', dataset: b.dataset,
            ...(typeof b.pathParam === 'string' ? { pathParam: b.pathParam } : {}),
            ...(typeof b.roots === 'string' ? { roots: b.roots } : {}),
            ...(typeof b.archiveList === 'string' ? { archiveList: b.archiveList } : {}),
            ...(typeof b.capabilities === 'string' ? { capabilities: b.capabilities } : {}),
            ...(typeof b.acl === 'string' ? { acl: b.acl } : {}),
            ...(typeof b.aclService === 'string' ? { aclService: b.aclService } : {}),
            ...(typeof b.search === 'string' ? { search: b.search } : {}),
            ...(typeof b.folderSize === 'string' ? { folderSize: b.folderSize } : {}),
            ...(startPath ? { startPath } : {}), ...(flabel ? { label: flabel } : {}),
            ...picked, ...(extra ? { actions: extra } : {}), ...(elevatedMap && Object.keys(elevatedMap).length ? { elevated: elevatedMap } : {}), ...(bootMap && Object.keys(bootMap).length ? { boot: bootMap } : {}), ...(settings && Object.keys(settings).length ? { settings } : {}),
            ...(argMap && Object.keys(argMap).length ? { args: argMap } : {}),
            ...base,
          });
          break;
        }
        case 'credentials': {
          if (typeof b.kind !== 'string' || !kinds.has(b.kind)) return fail(`${w}: "kind" must name a credential kind this package declares`);
          const title = b.title === undefined ? undefined : text(b.title, 80);
          if (title === null) return fail(`${w}: "title" must be short text`);
          const description = b.description === undefined ? undefined : text(b.description, 300);
          if (description === null) return fail(`${w}: "description" must be text (max 300 characters)`);
          let rowAction: { action: string; label: string; icon?: string } | undefined;
          if (b.rowAction !== undefined) {
            const ra = b.rowAction as Record<string, unknown>;
            const label = isObj(ra) ? text(ra.label, 40) : null;
            if (!isObj(ra) || typeof ra.action !== 'string' || !label) return fail(`${w}: "rowAction" needs an "action" and a "label"`);
            if (ra.icon !== undefined && typeof ra.icon !== 'string') return fail(`${w}: "rowAction.icon" must be a name`);
            rowAction = { action: ra.action, label, ...(typeof ra.icon === 'string' ? { icon: ra.icon } : {}) };
          }
          if (b.open !== undefined && b.open !== 'add') return fail(`${w}: "open" must be "add"`);
          out.push({ type: 'credentials', kind: b.kind, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(rowAction ? { rowAction } : {}), ...(b.open === 'add' ? { open: 'add' as const } : {}), ...base });
          break;
        }
        default:
          return fail(`${w}: unknown block type "${b.type}" (section, tabs, columns, kv, stat, gauges, meters, text, code, notice, buttons, upload, form, editor, select, jobProgress, credentials, gates, terminal, files or view)`);
      }
    }
    return { ok: true, value: out };
  };
  const result = walk(rawBlocks, 1, 'layout');
  if (!result.ok) return result;
  const unknownTab = statTabs.find(s => !tabIds.has(s.tab));
  if (unknownTab) return fail(`${unknownTab.where}: "tab" names no tab of this screen ("${unknownTab.tab}")`);
  return result;
}
