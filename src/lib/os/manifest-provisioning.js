'use strict';

/**
 * Validation for the `provisioning` section of an OS package manifest.
 *
 * Provisioning runs as root/administrator on real hosts, so the section is held to a narrow contract: known
 * placeholder names, known filters, scripts only under `provision/`, positive timeouts, a success condition for
 * every shell account step, and explicit outcome messages. Core owns the step order; a package owns the scripts,
 * the sub-step order inside `serviceAccount`, and the message texts.
 *
 * Plain CommonJS because loader.js (used by the poller and ws-server) calls it. It never reads files itself: the
 * caller supplies `ctx.readFile`, so phase 2 can serve package files from the database instead of the image.
 */

const PROVISIONING_API = 1;

/** The seven steps core runs, in this order. */
const STEP_KEYS = ['connectTest', 'serviceKeyTest', 'serviceAccount', 'shellAccount', 'shellVerify', 'keyPrune', 'keyRemove'];

/** Values a template may use. */
const PLACEHOLDER_NAMES = new Set([
  // identities and validated values
  'account', 'serviceAccount', 'shellAccount', 'privilegedAccount', 'previousAccount', 'oldFileAccount',
  'adminUser', 'hostname', 'port', 'keyName', 'label', 'accountSuffix', 'adminGroup', 'groupFlag', 'adminIsRoot',
  'publicKey', 'publicKeyBody', 'bodies', 'replaceKeys', 'requireKeep', 'adminPassword',
  // runtime results
  'stdout', 'stderr', 'exitCode', 'connectionLost', 'error', 'failure', 'problems',
  'stderrSudo', 'stderrSudoOrExit', 'stderrOrStdoutOrExit', 'stderrOrStdoutTrim', 'stderrTrim',
  'stderrSudoOrStdoutOrExit', 'pruneWhy', 'checkWhy',
  // counts and words
  'removedCount', 'removedWord', 'lookalikeCount', 'lookalikeWord', 'leftoverCount', 'leftoverWord',
  // regex captures in diagnostics
  'capture1', 'capture2', 'capture3',
]);

/** Filters a placeholder may use. A numeric filter means `String(value).slice(0, n)`. */
const FILTERS = new Set(['shq', 'psq', 'shqBody', 'safe', 'trim', 'keyBody', 'sh', 'ps']);

/** Placeholders that are safe to insert raw into a script (validated by the renderer). */
const RAW_SAFE_NAMES = new Set([
  'account', 'serviceAccount', 'shellAccount', 'privilegedAccount', 'previousAccount', 'oldFileAccount',
  'adminGroup', 'groupFlag', 'accountSuffix', 'keyName', 'label', 'hostname', 'adminUser',
  'removedCount', 'lookalikeCount', 'leftoverCount', 'exitCode', 'port', 'adminIsRoot', 'replaceKeys',
]);

/** Values that must never be inserted raw into a script: they need an explicit quoting filter. */
const DANGEROUS_IN_SCRIPTS = new Set([
  'publicKey', 'publicKeyBody', 'bodies', 'adminPassword', 'stdout', 'stderr', 'error', 'failure',
  'capture1', 'capture2', 'capture3', 'problems',
]);

const PLACEHOLDER_RE = /\{\{([#^/]?)([A-Za-z0-9_]+)(?::([A-Za-z0-9_]+))?\}\}/g;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const WHEN_KEYS = new Set([
  'from', 'exitCode', 'exitCodeNot', 'stdoutIncludes', 'stdoutNotIncludes', 'stdoutMatches', 'stderrIncludes',
  'connectionLost', 'removedAtLeast', 'lookalikeAtLeast', 'leftoverAtLeast', 'adminIsRoot', 'replaceKeys',
]);

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveInt(value, max) {
  return Number.isInteger(value) && value > 0 && value <= max;
}

function isNonNegativeInt(value, max) {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validRegex(value) {
  try {
    new RegExp(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Split a template into text, value and block tokens. Returns `{ ok, tokens }` or `{ ok: false, error }`.
 * @param {string} template
 */
function parseTemplate(template) {
  if (typeof template !== 'string') return { ok: false, error: 'the template is not a string' };
  const tokens = [];
  const stack = [];
  let last = 0;
  PLACEHOLDER_RE.lastIndex = 0;
  let m;
  while ((m = PLACEHOLDER_RE.exec(template))) {
    if (m.index > last) tokens.push({ kind: 'text', value: template.slice(last, m.index) });
    const sigil = m[1];
    const name = m[2];
    const filter = m[3];
    if (sigil === '#' || sigil === '^') {
      if (!PLACEHOLDER_NAMES.has(name)) return { ok: false, error: `unknown placeholder "${name}"` };
      stack.push(name);
      tokens.push({ kind: sigil === '#' ? 'open' : 'inverted', name });
    } else if (sigil === '/') {
      const top = stack.pop();
      if (top !== name) return { ok: false, error: `unclosed block "${top || name}"` };
      tokens.push({ kind: 'close', name });
    } else if (sigil) {
      return { ok: false, error: `bad placeholder "${m[0]}"` };
    } else {
      if (!PLACEHOLDER_NAMES.has(name)) return { ok: false, error: `unknown placeholder "${name}"` };
      if (filter && !FILTERS.has(filter) && !/^\d+$/.test(filter)) {
        return { ok: false, error: `unknown placeholder filter "${filter}"` };
      }
      tokens.push({ kind: 'value', name, filter });
    }
    last = PLACEHOLDER_RE.lastIndex;
  }
  if (stack.length) return { ok: false, error: `unclosed block "${stack[stack.length - 1]}"` };
  if (last < template.length) tokens.push({ kind: 'text', value: template.slice(last) });
  return { ok: true, tokens };
}

/**
 * Check a template for the placeholders it uses. `mode` is `script` for files and inline commands, `text` for
 * messages. Returns an error string or null.
 * @param {string} template
 * @param {{ mode: 'script' | 'text', label?: string }} opts
 */
function validateTemplate(template, opts) {
  const parsed = parseTemplate(template);
  const where = opts.label ? `${opts.label}: ` : '';
  if (!parsed.ok) return `${where}${parsed.error}`;
  for (const token of parsed.tokens) {
    if (token.kind !== 'value') continue;
    if (opts.mode === 'script') {
      if (DANGEROUS_IN_SCRIPTS.has(token.name) && !token.filter) {
        return `${where}placeholder "${token.name}" needs a quoting filter in a script`;
      }
      if (!token.filter && !RAW_SAFE_NAMES.has(token.name)) {
        return `${where}placeholder "${token.name}" is not safe raw in a script`;
      }
    }
    if (token.name === 'adminPassword' && opts.mode === 'text') {
      return `${where}the admin password must not appear in a message`;
    }
    if (token.filter === 'sh' || token.filter === 'ps') {
      if (token.name !== 'bodies') return `${where}the "${token.filter}" filter is only for bodies`;
    }
    if (token.name === 'bodies' && token.filter !== 'sh' && token.filter !== 'ps') {
      return `${where}the bodies placeholder needs the sh or ps filter`;
    }
  }
  return null;
}

function validateWhen(when, label) {
  if (when === undefined) return null;
  if (!isObject(when)) return `${label}.when must be an object`;
  for (const key of Object.keys(when)) {
    if (!WHEN_KEYS.has(key)) return `${label}.when has an unknown condition "${key}"`;
  }
  if (when.from !== undefined && !isNonEmptyString(when.from)) return `${label}.when.from must be a step id`;
  if (when.exitCode !== undefined) {
    const list = Array.isArray(when.exitCode) ? when.exitCode : [when.exitCode];
    if (list.some(v => !Number.isInteger(v))) return `${label}.when.exitCode must be an integer or a list of integers`;
  }
  if (when.exitCodeNot !== undefined && !Number.isInteger(when.exitCodeNot)) return `${label}.when.exitCodeNot must be an integer`;
  for (const key of ['stdoutIncludes', 'stdoutNotIncludes', 'stderrIncludes']) {
    if (when[key] !== undefined && !isNonEmptyString(when[key])) return `${label}.when.${key} must be a string`;
  }
  if (when.stdoutMatches !== undefined && (!isNonEmptyString(when.stdoutMatches) || !validRegex(when.stdoutMatches))) {
    return `${label}.when.stdoutMatches must be a valid regular expression`;
  }
  for (const key of ['removedAtLeast', 'lookalikeAtLeast', 'leftoverAtLeast']) {
    if (when[key] !== undefined && !isNonNegativeInt(when[key], 1000000)) return `${label}.when.${key} must be a number`;
  }
  for (const key of ['connectionLost', 'adminIsRoot', 'replaceKeys']) {
    if (when[key] !== undefined && typeof when[key] !== 'boolean') return `${label}.when.${key} must be true or false`;
  }
  return null;
}

function validateOutcomes(outcomes, label, required) {
  if (outcomes === undefined) return required ? `${label} needs at least one outcome` : null;
  if (!Array.isArray(outcomes) || outcomes.length === 0) return `${label} needs at least one outcome`;
  for (let i = 0; i < outcomes.length; i++) {
    const outcome = outcomes[i];
    const at = `${label}[${i}]`;
    if (!isObject(outcome)) return `${at} must be an object`;
    if (!['step', 'warning', 'fatal', 'silent'].includes(outcome.level)) {
      return `${at}.level must be step, warning, fatal or silent`;
    }
    if (outcome.level === 'fatal' && !isNonEmptyString(outcome.code)) return `${at}.code is required for a fatal outcome`;
    if (outcome.level !== 'silent') {
      if (!isNonEmptyString(outcome.text)) return `${at}.text is required`;
      const textProblem = validateTemplate(outcome.text, { mode: 'text', label: `${at}.text` });
      if (textProblem) return textProblem;
    }
    const whenProblem = validateWhen(outcome.when, at);
    if (whenProblem) return whenProblem;
    if (outcome.set !== undefined) {
      if (!isObject(outcome.set)) return `${at}.set must be an object`;
      for (const key of Object.keys(outcome.set)) {
        if (key !== 'keysRemoved' || typeof outcome.set[key] !== 'boolean') return `${at}.set has an unknown setting "${key}"`;
      }
    }
  }
  return null;
}

function validateCommandSpec(spec, label, opts) {
  if (!isObject(spec)) return `${label} must be an object`;
  const hasFile = spec.file !== undefined;
  const hasCommand = spec.command !== undefined;
  if (hasFile === hasCommand) return `${label} needs exactly one of file or command`;
  if (hasFile) {
    if (typeof spec.file !== 'string' || !spec.file) return `${label}.file is required`;
    if (spec.file.length > 120) return `${label}.file is too long`;
    if (spec.file.startsWith('/') || spec.file.split('/').some(part => part === '..' || part === '.')) {
      return `${label}.file leaves the package folder`;
    }
    if (!FILE_RE.test(spec.file)) return `${label}.file is not an allowed file name`;
    if (!spec.file.startsWith('provision/')) return `${label}.file must be under provision/`;
  } else if (!isNonEmptyString(spec.command)) {
    return `${label}.command must be a non-empty string`;
  }
  if (!isPositiveInt(spec.timeoutMs, 600000)) return `${label}.timeoutMs must be a positive number of milliseconds (at most 600000)`;
  if (spec.as !== undefined && !['none', 'root'].includes(spec.as)) return `${label}.as must be none or root`;
  if (opts && opts.catchDropped && typeof spec.catchDropped !== 'boolean') {
    return `${label}.catchDropped must be true or false`;
  }
  let template = spec.command;
  if (hasFile && opts && typeof opts.readFile === 'function') {
    try {
      template = opts.readFile(spec.file);
    } catch (err) {
      return `${label}.file "${spec.file}" could not be read: ${err && err.message ? err.message : err}`;
    }
  }
  if (template !== undefined) {
    if (typeof template !== 'string' || !template.trim()) return `${label} is empty`;
    const problem = validateTemplate(template, { mode: 'script', label: hasFile ? `${label}.file` : `${label}.command` });
    if (problem) return problem;
  }
  return null;
}

function validateAction(action, label, ctx) {
  if (!isObject(action)) return `${label} must be an object`;
  if (!isNonEmptyString(action.id)) return `${label}.id is required`;
  const specProblem = validateCommandSpec(action, label, ctx);
  if (specProblem) return specProblem;
  const whenProblem = validateWhen(action.when, label);
  if (whenProblem) return whenProblem;
  if (action.capture !== undefined) {
    if (!isObject(action.capture) || !isNonEmptyString(action.capture.name) || !isNonEmptyString(action.capture.regex)) {
      return `${label}.capture needs a name and a regex`;
    }
    if (!validRegex(action.capture.regex)) return `${label}.capture.regex is not a valid regular expression`;
    if (!RAW_SAFE_NAMES.has(action.capture.name) || DANGEROUS_IN_SCRIPTS.has(action.capture.name)) {
      return `${label}.capture.name "${action.capture.name}" is not an allowed capture`;
    }
  }
  if (action.derive !== undefined) {
    if (!isObject(action.derive)) return `${label}.derive must be an object`;
    for (const [key, template] of Object.entries(action.derive)) {
      if (!/^[A-Za-z0-9_]+$/.test(key)) return `${label}.derive has an invalid name "${key}"`;
      if (!RAW_SAFE_NAMES.has(key) || DANGEROUS_IN_SCRIPTS.has(key)) {
        return `${label}.derive.${key} is not an allowed derived value`;
      }
      const problem = validateTemplate(template, { mode: 'text', label: `${label}.derive.${key}` });
      if (problem) return problem;
    }
  }
  const outcomesProblem = validateOutcomes(action.outcomes, `${label}.outcomes`, false);
  if (outcomesProblem) return outcomesProblem;
  return validateOutcomes(action.onSuccess, `${label}.onSuccess`, false);
}

/** The OS API level that reads `provisioning.elevation`. */
const ELEVATION_API_LEVEL = 3;
const ELEVATION_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ELEVATION_RUN = '{{run}}';
const MAX_ELEVATION_METHODS = 5;

/**
 * Validate `provisioning.elevation`: how a non-root admin becomes root. An ordered list of methods, each with an id,
 * a `check` (a shell test that must not prompt), a `command` that holds `{{run}}` exactly once, and whether the admin
 * password goes in on stdin.
 * @param {unknown} elevation
 * @returns {string | null}
 */
function validateElevation(elevation) {
  if (!isObject(elevation)) return 'provisioning.elevation must be an object';
  for (const key of Object.keys(elevation)) {
    if (key !== 'methods') return `provisioning.elevation.${key} is not a known key`;
  }
  const methods = elevation.methods;
  if (!Array.isArray(methods) || methods.length < 1 || methods.length > MAX_ELEVATION_METHODS) {
    return `provisioning.elevation.methods must be a list of 1-${MAX_ELEVATION_METHODS} methods`;
  }
  const seen = new Set();
  for (let i = 0; i < methods.length; i++) {
    const m = methods[i];
    const label = `provisioning.elevation.methods[${i}]`;
    if (!isObject(m)) return `${label} must be an object`;
    for (const key of Object.keys(m)) {
      if (!['id', 'check', 'command', 'stdin'].includes(key)) return `${label}.${key} is not a known key`;
    }
    if (typeof m.id !== 'string' || !ELEVATION_ID_RE.test(m.id)) return `${label}.id must be 1-32 lowercase letters, digits, dash or underscore, starting with a letter`;
    if (seen.has(m.id)) return `${label}.id "${m.id}" is used twice`;
    seen.add(m.id);
    if (!isNonEmptyString(m.check) || m.check.length > 500 || /[\r\n]/.test(m.check)) return `${label}.check must be one line of at most 500 characters`;
    if (!isNonEmptyString(m.command) || m.command.length > 300 || /[\r\n]/.test(m.command)) return `${label}.command must be one line of at most 300 characters`;
    if (m.command.split(ELEVATION_RUN).length !== 2) return `${label}.command must contain ${ELEVATION_RUN} exactly once`;
    if (m.stdin !== 'password' && m.stdin !== 'none') return `${label}.stdin must be "password" or "none"`;
  }
  return null;
}

/**
 * Validate the `provisioning` section. Returns an error string or null (no section is allowed and means the OS
 * package cannot provision hosts in package mode).
 * @param {unknown} manifest
 * @param {{ readFile?: (relPath: string) => string }} [ctx]
 * @returns {string | null}
 */
function validateProvisioningSection(manifest, ctx) {
  if (!isObject(manifest)) return 'the manifest is not an object';
  const p = manifest.provisioning;
  if (p === undefined) return null;
  if (!isObject(p)) return 'provisioning must be an object';
  if (p.api !== PROVISIONING_API) return `provisioning.api must be ${PROVISIONING_API}`;
  if (p.elevation !== undefined) {
    const elevationProblem = validateElevation(p.elevation);
    if (elevationProblem) return elevationProblem;
    // An older Bosun would ignore the list and use sudo, so the package says it needs the level that reads it.
    const needs = manifest.requires && manifest.requires.api;
    if (!(Number.isFinite(needs) && needs >= ELEVATION_API_LEVEL)) {
      return `provisioning.elevation needs "requires": { "api": ${ELEVATION_API_LEVEL} } (OS API level ${ELEVATION_API_LEVEL} added it)`;
    }
  }

  for (const key of STEP_KEYS) {
    if (p[key] === undefined) return `provisioning.${key} is required`;
  }

  for (const key of ['connectTest', 'serviceKeyTest']) {
    const problem = validateCommandSpec(p[key], `provisioning.${key}`, ctx);
    if (problem) return problem;
  }
  if (p.keysConnectTest !== undefined) {
    const problem = validateCommandSpec(p.keysConnectTest, 'provisioning.keysConnectTest', ctx);
    if (problem) return problem;
  }

  if (!isObject(p.serviceAccount)) return 'provisioning.serviceAccount must be an object';
  if (p.serviceAccount.adminAccount !== undefined && typeof p.serviceAccount.adminAccount !== 'boolean') {
    return 'provisioning.serviceAccount.adminAccount must be true or false';
  }
  if (!isNonEmptyString(p.serviceAccount.removeAccountHint)) return 'provisioning.serviceAccount.removeAccountHint is required';
  const hintProblem = validateTemplate(p.serviceAccount.removeAccountHint, { mode: 'text', label: 'provisioning.serviceAccount.removeAccountHint' });
  if (hintProblem) return hintProblem;
  if (!Array.isArray(p.serviceAccount.actions) || p.serviceAccount.actions.length === 0) {
    return 'provisioning.serviceAccount.actions must be a non-empty list';
  }
  const ids = new Set();
  for (let i = 0; i < p.serviceAccount.actions.length; i++) {
    const action = p.serviceAccount.actions[i];
    const label = `provisioning.serviceAccount.actions[${i}]`;
    const problem = validateAction(action, label, ctx);
    if (problem) return problem;
    if (ids.has(action.id)) return `${label}.id "${action.id}" is duplicated`;
    ids.add(action.id);
  }

  const shell = p.shellAccount;
  if (!isObject(shell)) return 'provisioning.shellAccount must be an object';
  const shellSpecProblem = validateCommandSpec(shell, 'provisioning.shellAccount', { ...ctx, catchDropped: true });
  if (shellSpecProblem) return shellSpecProblem;
  if (!isObject(shell.success)) return 'provisioning.shellAccount.success is required';
  if (shell.success.exitCode !== undefined && !isNonNegativeInt(shell.success.exitCode, 255)) {
    return 'provisioning.shellAccount.success.exitCode must be an exit code';
  }
  if (shell.success.stdoutIncludes !== undefined && !isNonEmptyString(shell.success.stdoutIncludes)) {
    return 'provisioning.shellAccount.success.stdoutIncludes must be a marker';
  }
  if (shell.success.exitCode === undefined && shell.success.stdoutIncludes === undefined) {
    return 'provisioning.shellAccount.success needs an exit code, a marker, or both';
  }
  for (const key of ['failureText', 'successText']) {
    if (!isNonEmptyString(shell[key])) return `provisioning.shellAccount.${key} is required`;
    const problem = validateTemplate(shell[key], { mode: 'text', label: `provisioning.shellAccount.${key}` });
    if (problem) return problem;
  }
  if (shell.diagnostics !== undefined) {
    if (!Array.isArray(shell.diagnostics)) return 'provisioning.shellAccount.diagnostics must be a list';
    for (let i = 0; i < shell.diagnostics.length; i++) {
      const d = shell.diagnostics[i];
      const label = `provisioning.shellAccount.diagnostics[${i}]`;
      if (!isObject(d)) return `${label} must be an object`;
      const hasRegex = d.stdoutRegex !== undefined;
      const hasIncludes = d.stdoutIncludes !== undefined;
      if (hasRegex === hasIncludes) return `${label} needs exactly one of stdoutRegex or stdoutIncludes`;
      if (hasRegex && (!isNonEmptyString(d.stdoutRegex) || !validRegex(d.stdoutRegex))) return `${label}.stdoutRegex is not valid`;
      if (hasIncludes && !isNonEmptyString(d.stdoutIncludes)) return `${label}.stdoutIncludes must be a string`;
      if (!['step', 'warning'].includes(d.level)) return `${label}.level must be step or warning`;
      if (!isNonEmptyString(d.text)) return `${label}.text is required`;
      const problem = validateTemplate(d.text, { mode: 'text', label: `${label}.text` });
      if (problem) return problem;
    }
  }
  if (!isObject(shell.restriction)) return 'provisioning.shellAccount.restriction is required';
  const restrictionProblem = validateOutcomes(shell.restriction.outcomes, 'provisioning.shellAccount.restriction.outcomes', true);
  if (restrictionProblem) return restrictionProblem;

  const verify = p.shellVerify;
  if (!isObject(verify)) return 'provisioning.shellVerify must be an object';
  const verifySpecProblem = validateCommandSpec(verify, 'provisioning.shellVerify', ctx);
  if (verifySpecProblem) return verifySpecProblem;
  if (!isPositiveInt(verify.attempts, 20)) return 'provisioning.shellVerify.attempts must be 1-20';
  if (!isNonNegativeInt(verify.delayMs, 60000)) return 'provisioning.shellVerify.delayMs must be 0-60000';
  if (!['posix', 'powershell'].includes(verify.parser)) return 'provisioning.shellVerify.parser must be posix or powershell';
  for (const key of ['loginFailureText', 'problemsText']) {
    if (!isNonEmptyString(verify[key])) return `provisioning.shellVerify.${key} is required`;
    const problem = validateTemplate(verify[key], { mode: 'text', label: `provisioning.shellVerify.${key}` });
    if (problem) return problem;
  }

  for (const key of ['keyPrune', 'keyRemove']) {
    const step = p[key];
    if (!isObject(step)) return `provisioning.${key} must be an object`;
    const problem = validateCommandSpec(step, `provisioning.${key}`, ctx);
    if (problem) return problem;
    const outcomesProblem = validateOutcomes(step.outcomes, `provisioning.${key}.outcomes`, true);
    if (outcomesProblem) return outcomesProblem;
    const onSuccessProblem = validateOutcomes(step.onSuccess, `provisioning.${key}.onSuccess`, false);
    if (onSuccessProblem) return onSuccessProblem;
    if (!isNonEmptyString(step.exceptionText)) return `provisioning.${key}.exceptionText is required`;
    const textProblem = validateTemplate(step.exceptionText, { mode: 'text', label: `provisioning.${key}.exceptionText` });
    if (textProblem) return textProblem;
  }

  return null;
}

module.exports = {
  PROVISIONING_API,
  STEP_KEYS,
  PLACEHOLDER_NAMES,
  FILTERS,
  RAW_SAFE_NAMES,
  DANGEROUS_IN_SCRIPTS,
  FILE_RE,
  parseTemplate,
  validateTemplate,
  validateProvisioningSection,
};
