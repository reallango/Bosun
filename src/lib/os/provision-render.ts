/**
 * Rendering for the provisioning step contract.
 *
 * A package script is a file with `{{name}}` placeholders. Values come only from the account/key parsing the
 * routes already do, and a value is inserted either raw (only for the validated identifiers in RAW_SAFE_NAMES) or
 * through an explicit quoting filter. Unknown placeholders and filters are errors, and a raw value that does not
 * match its validator is an error, so a hostile account name or key comment cannot change a script.
 */
import { KEY_BODY_RE } from '@/lib/ssh/key-cleanup';
import {
  DANGEROUS_IN_SCRIPTS,
  FILTERS,
  RAW_SAFE_NAMES,
  parseTemplate,
  type TemplateToken,
} from './manifest-provisioning';

export interface ProvisionWhen {
  from?: string;
  exitCode?: number | number[];
  exitCodeNot?: number;
  stdoutIncludes?: string;
  stdoutNotIncludes?: string;
  stdoutMatches?: string;
  stderrIncludes?: string;
  connectionLost?: boolean;
  removedAtLeast?: number;
  lookalikeAtLeast?: number;
  leftoverAtLeast?: number;
  adminIsRoot?: boolean;
  replaceKeys?: boolean;
}

export interface ProvisionOutcome {
  when?: ProvisionWhen;
  level: 'step' | 'warning' | 'fatal' | 'silent';
  text?: string;
  code?: string;
  set?: { keysRemoved?: boolean };
}

export interface ProvisionCommandSpec {
  file?: string;
  command?: string;
  as?: 'none' | 'root';
  timeoutMs: number;
}

export interface ProvisionAction extends ProvisionCommandSpec {
  id: string;
  when?: ProvisionWhen;
  capture?: { name: string; regex: string };
  derive?: Record<string, string>;
  outcomes?: ProvisionOutcome[];
  onSuccess?: ProvisionOutcome[];
}

export interface ProvisionDiagnostic {
  stdoutRegex?: string;
  stdoutIncludes?: string;
  level: 'step' | 'warning';
  text: string;
}

export interface ProvisionShellAccount extends ProvisionCommandSpec {
  catchDropped: boolean;
  success: { exitCode?: number; stdoutIncludes?: string };
  failureText: string;
  successText: string;
  diagnostics?: ProvisionDiagnostic[];
  restriction: { outcomes: ProvisionOutcome[] };
}

export interface ProvisionShellVerify extends ProvisionCommandSpec {
  attempts: number;
  delayMs: number;
  parser: 'posix' | 'powershell';
  loginFailureText: string;
  problemsText: string;
}

export interface ProvisionKeyStep extends ProvisionCommandSpec {
  outcomes: ProvisionOutcome[];
  onSuccess?: ProvisionOutcome[];
  exceptionText: string;
}

export interface ProvisioningManifest {
  api: number;
  /**
   * `package` when the legacy generators cannot provision this platform at all (Unraid: its accounts must be rebuilt
   * from the flash at every boot), so the package path is always used whatever `os.provisioning_mode` says.
   */
  mode?: 'package';
  /** How a non-root admin becomes root; absent means sudo with the admin password. */
  elevation?: { methods: { id: string; check: string; command: string; stdin: 'password' | 'none' }[] };
  connectTest: ProvisionCommandSpec;
  keysConnectTest?: ProvisionCommandSpec;
  serviceKeyTest: ProvisionCommandSpec;
  serviceAccount: {
    removeAccountHint: string;
    actions: ProvisionAction[];
  };
  shellAccount: ProvisionShellAccount;
  shellVerify: ProvisionShellVerify;
  keyPrune: ProvisionKeyStep;
  keyRemove: ProvisionKeyStep;
}

export type RenderValues = Record<string, unknown>;
export type RenderMode = 'script' | 'text';

const shq = (value: unknown) => `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
const psq = (value: unknown) => `'${String(value ?? '').replace(/'/g, "''")}'`;
const shqBody = (value: unknown) => String(value ?? '').replace(/'/g, `'\\''`);
const safeName = (value: unknown) => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_');
const keyBody = (value: unknown) => (String(value ?? '').trim().split(/\s+/)[1] || '').trim();

/** Validators for placeholders that are inserted raw. */
const RAW_VALIDATORS: Record<string, RegExp> = {
  account: /^[A-Za-z_][A-Za-z0-9._-]{0,19}$/,
  serviceAccount: /^[A-Za-z_][A-Za-z0-9._-]{0,19}$/,
  privilegedAccount: /^[A-Za-z_][A-Za-z0-9._-]{0,19}$/,
  previousAccount: /^[A-Za-z_][A-Za-z0-9._-]{0,19}$/,
  oldFileAccount: /^[A-Za-z_][A-Za-z0-9._-]{0,19}$/,
  shellAccount: /^[a-z_][a-z0-9_-]{0,19}$/,
  adminGroup: /^[A-Za-z0-9_.-]*$/,
  groupFlag: /^(-G [A-Za-z0-9_.-]+ )?$/,
  accountSuffix: /^-[A-Za-z_][A-Za-z0-9._-]{0,19}$/,
  keyName: /^[A-Za-z0-9._:-]{1,120}$/,
  label: /^[A-Za-z0-9._:-]{1,120}$/,
  hostname: /^[A-Za-z0-9._:-]{1,120}$/,
  adminUser: /^[A-Za-z0-9._-]{1,64}$/,
  removedCount: /^\d+$/,
  lookalikeCount: /^\d+$/,
  leftoverCount: /^\d+$/,
  exitCode: /^-?\d+$/,
  port: /^\d+$/,
  adminIsRoot: /^(true|false)$/,
  replaceKeys: /^(true|false)$/,
};

function rawValue(name: string, value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  const validator = RAW_VALIDATORS[name];
  if (validator && !validator.test(text)) throw new Error(`unsafe value for placeholder "${name}"`);
  return text;
}

function applyFilter(name: string, filter: string, value: unknown): string {
  if (filter === 'shq') return shq(value);
  if (filter === 'psq') return psq(value);
  if (filter === 'shqBody') return shqBody(value);
  if (filter === 'safe') return safeName(value);
  if (filter === 'trim') return String(value ?? '').trim();
  if (filter === 'keyBody') return keyBody(value);
  if (filter === 'sh') {
    const list = Array.isArray(value) ? value : [];
    return shq(list.filter(item => KEY_BODY_RE.test(String(item))).join(' '));
  }
  if (filter === 'ps') {
    const list = Array.isArray(value) ? value : [];
    return list.filter(item => KEY_BODY_RE.test(String(item))).map(psq).join(',');
  }
  if (/^\d+$/.test(filter)) return String(value ?? '').slice(0, Number(filter));
  throw new Error(`unknown placeholder filter "${filter}" for "${name}"`);
}

/**
 * Render a template. `mode` is `script` for anything that reaches a host and `text` for response/audit messages.
 * In script mode a value without a filter must be a validated identifier; in text mode any known value is allowed
 * (except the admin password).
 */
export function renderTemplate(template: string, values: RenderValues, mode: RenderMode): string {
  const parsed = parseTemplate(template);
  if (!parsed.ok) throw new Error(parsed.error);
  const out: string[] = [];
  const active: boolean[] = [];
  const isActive = () => active.every(Boolean);
  for (const token of parsed.tokens as TemplateToken[]) {
    if (token.kind === 'text') {
      if (isActive()) out.push(token.value);
      continue;
    }
    if (token.kind === 'open') {
      active.push(Boolean(values[token.name]));
      continue;
    }
    if (token.kind === 'inverted') {
      active.push(!values[token.name]);
      continue;
    }
    if (token.kind === 'close') {
      active.pop();
      continue;
    }
    if (!isActive()) continue;
    if (mode === 'script' && DANGEROUS_IN_SCRIPTS.has(token.name) && !token.filter) {
      throw new Error(`placeholder "${token.name}" needs a quoting filter in a script`);
    }
    if (mode === 'script' && !token.filter && !RAW_SAFE_NAMES.has(token.name)) {
      throw new Error(`placeholder "${token.name}" is not safe raw in a script`);
    }
    if (mode === 'text' && token.name === 'adminPassword') {
      throw new Error('the admin password must not appear in a message');
    }
    if (token.filter && !FILTERS.has(token.filter) && !/^\d+$/.test(token.filter)) {
      throw new Error(`unknown placeholder filter "${token.filter}"`);
    }
    if (values[token.name] === undefined && !token.filter) {
      throw new Error(`missing value for placeholder "${token.name}"`);
    }
    out.push(token.filter ? applyFilter(token.name, token.filter, values[token.name]) : rawValue(token.name, values[token.name]));
  }
  return out.join('');
}

/** Render a script or inline command for a host. */
export function renderScript(template: string, values: RenderValues): string {
  return renderTemplate(template, values, 'script');
}

/** Render a response/audit message. */
export function renderText(template: string, values: RenderValues): string {
  return renderTemplate(template, values, 'text');
}
