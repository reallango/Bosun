'use strict';

/**
 * Running a package's host scripts (spec version 2), shared by the web process and the poller (plain CommonJS).
 *
 * A script is a file of the package. Its text never contains a parameter: the (already validated) values reach it as
 * data, in environment variables, so a value cannot become code whatever it holds.
 *
 *   BOSUN_PARAMS          all parameters as one JSON object
 *   BOSUN_PARAM_<name>    each parameter as a string
 *
 * Linux: the script is sent on stdin to a small `sh` that stores it in a temporary file and runs it with stdin closed
 * (so commands inside it cannot swallow the rest of the script). Windows: the variables are set by a short preamble made
 * only of quoted values, followed by the script; the caller sends the whole text to powershell.exe on stdin.
 *
 * What a script prints is read by one generic protocol (see parseScriptOutput) and, for state probes, as typed
 * key=value lines (parseStateOutput). Nothing here knows what any widget is.
 */

const { sha512Crypt, isSha512Crypt } = require('./password-hash');
const { scriptFileFor } = require('./legacy-keys');

const MAX_STEPS = 200;
const MAX_STATE_LINES = 500;
const MAX_VALUE_LENGTH = 4000;
const UNSAFE_KEY_PARTS = new Set(['__proto__', 'prototype', 'constructor']);

/** POSIX shell: one single-quoted word. */
function quoteSh(v) {
  return `'${String(v).replace(/'/g, `'\\''`)}'`;
}

/** PowerShell: a single-quoted string. PowerShell also treats the typographic single quotes as quotes, so those are doubled too. */
function quotePs(v) {
  return `'${String(v).replace(/['‘’‚‛]/g, (c) => c + c)}'`;
}

class ParamError extends Error {}

/** Control characters (including newlines) never belong in a parameter. */
const CONTROL_RE = /[\x00-\x1f\x7f]/;

function validateOne(name, spec, value) {
  if (spec.type === 'boolean') {
    // Values come back as text, so a value that was already validated can be validated again.
    if (value === 'true' || value === 'false') return value;
    if (typeof value !== 'boolean') throw new ParamError(`${name} must be true or false`);
    return value ? 'true' : 'false';
  }
  if (spec.type === 'number') {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) throw new ParamError(`${name} must be a number`);
    if (spec.integer && !Number.isInteger(n)) throw new ParamError(`${name} must be a whole number`);
    if (n < spec.min || n > spec.max) throw new ParamError(`${name} must be between ${spec.min} and ${spec.max}`);
    return String(n);
  }
  if (spec.type === 'text') {
    // Several lines. Newlines and tabs are fine, no other control character; every line may have to match a pattern.
    if (typeof value !== 'string') throw new ParamError(`${name} must be text`);
    const v = value.replace(/\r\n?/g, '\n');
    if (v.length > spec.maxLength) throw new ParamError(`${name} may be at most ${spec.maxLength} characters`);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) throw new ParamError(`${name} contains control characters`);
    const lines = v.split('\n');
    if (lines.length > spec.maxLines) throw new ParamError(`${name} may have at most ${spec.maxLines} lines`);
    if (spec.linePattern) {
      const re = new RegExp(spec.linePattern);
      for (const l of lines) if (l !== '' && !re.test(l)) throw new ParamError(`${name} has a line with an invalid format`);
    }
    return v;
  }
  if (typeof value !== 'string') throw new ParamError(`${name} must be text`);
  // An empty value is allowed when the parameter's own pattern (or value list) accepts it: an optional path or group.
  const emptyOk = value.length === 0 && ((spec.pattern && new RegExp(spec.pattern).test('')) || (spec.values && spec.values.includes('')));
  if ((!emptyOk && value.length === 0) || value.length > spec.maxLength) throw new ParamError(`${name} must be 1-${spec.maxLength} characters`);
  // A path may opt in to newlines and other control characters; NUL can never reach an environment variable.
  if (spec.allowControl ? value.includes('\x00') : CONTROL_RE.test(value)) throw new ParamError(`${name} contains control characters`);
  if (spec.values && !spec.values.includes(value)) throw new ParamError(`${name} must be one of: ${spec.values.join(', ')}`);
  if (spec.pattern && !new RegExp(spec.pattern).test(value)) throw new ParamError(`${name} has an invalid format`);
  return value;
}

/**
 * Validate one value against a declared parameter. A password is hashed here, so the command line, the logs and the
 * script see only the hash; an empty value stays empty and an already hashed value is left alone, so validating twice
 * cannot hash a hash.
 * @param {Record<string, any>} declared
 * @param {string} name
 * @param {unknown} value
 * @returns {string}
 */
function validateParamValue(declared, name, value) {
  const spec = declared[name];
  if (!spec) throw new ParamError(`Unknown parameter: ${name}`);
  let validated = validateOne(name, spec, value);
  if (spec.hash === 'sha512-crypt' && validated !== '' && !isSha512Crypt(validated)) validated = sha512Crypt(validated);
  return validated;
}

/**
 * Validate caller-supplied values against declared parameters ({ name: spec }). Unknown ones are refused; a missing
 * parameter takes its declared default when it has one (null counts as missing) and is refused otherwise. Values come
 * back as strings.
 * @param {Record<string, any>} declared
 * @param {unknown} input
 * @returns {Record<string, string>}
 */
function validateParamValues(declared, input) {
  const given = input === undefined || input === null ? {} : input;
  if (typeof given !== 'object' || Array.isArray(given)) throw new ParamError('params must be an object');
  for (const k of Object.keys(given)) if (!Object.prototype.hasOwnProperty.call(declared, k)) throw new ParamError(`Unknown parameter: ${k}`);
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, spec] of Object.entries(declared)) {
    // An empty value from a form means "not chosen" too: it takes the default when there is one.
    const missing = given[name] === undefined || given[name] === null || (given[name] === '' && spec.default !== undefined);
    const value = missing ? spec.default : given[name];
    if (value === undefined) throw new ParamError(`Missing parameter: ${name}`);
    out[name] = validateParamValue(declared, name, value);
  }
  return out;
}

const PARAM_NAME_RE = /^[a-z][a-zA-Z0-9_]*$/;
const CRED_NAME_RE = /^BOSUN_CRED_[A-Z0-9_]+$/;
const JOB_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Linux: where a job keeps the process id of its script. In the home directory of the account (private, so nobody else
 * can plant a file there whose number a cancel would kill), or in /tmp when there is no usable home. Sets `p`.
 */
const pidPathSh = (jobId) => `d=$HOME; { [ -n "$d" ] && [ -d "$d" ] && [ -w "$d" ]; } || d=/tmp; p="$d/.bosun-job-${jobId}.pid"`;

/**
 * The command (and stdin) that runs `scriptText` on a host. `params` holds validated values as strings.
 * On Windows `command` is the PowerShell text to run (runOnServerId and execScript send it on stdin).
 */
function buildScriptInvocation(platform, scriptText, params = {}, opts = {}) {
  // The transport family decides quoting and how parameters travel. The registry is required here, not at the top of the
  // file: adapter.js loads the quoting helpers below, so a top-level require would close that cycle too early.
  const { getAdapter } = require('../../os/registry');
  const adapter = getAdapter(platform);
  const powershell = adapter.family === 'powershell';
  const names = Object.keys(params);
  const jobId = opts.jobId;
  if (jobId !== undefined && !JOB_ID_RE.test(jobId)) throw new Error('invalid job id');
  for (const n of names) if (!PARAM_NAME_RE.test(n)) throw new Error(`invalid parameter name "${n}"`);
  // Text parameters (a settings blob with passwords in it, a compose file) are large and can hold secrets: on the POSIX
  // family they travel with the script text on stdin, like secrets, not on the command line (which is limited to about
  // 128 KB and which other users of the host can list while the script runs). They are not part of BOSUN_PARAMS either.
  const stdinNames = powershell ? [] : (Array.isArray(opts.stdinParams) ? opts.stdinParams.filter((n) => names.includes(n)) : []);
  const inlineNames = names.filter((n) => !stdinNames.includes(n));
  const json = JSON.stringify(Object.fromEntries(inlineNames.map((n) => [n, params[n]])));
  // Secrets of the package (a token): exported at the top of the script text, which reaches the host on stdin and is kept in a
  // private temporary file while it runs. They are not part of the command line (which other users of the host can list) and
  // not of BOSUN_PARAMS. Windows has no such channel here (its script is part of the command line), so a script that needs a
  // secret does not run there.
  const secrets = opts.secrets && typeof opts.secrets === 'object' ? opts.secrets : {};
  const secretNames = Object.keys(secrets);
  for (const n of secretNames) if (!PARAM_NAME_RE.test(n)) throw new Error(`invalid secret name "${n}"`);
  // Resolved credentials (a Git token for one owner, a backup destination for one host) arrive as BOSUN_CRED_* variables,
  // like secrets: on stdin, never on the command line. They are not parameters, so they never reach BOSUN_PARAMS.
  const credentials = opts.credentials && typeof opts.credentials === 'object' ? opts.credentials : {};
  const credentialNames = Object.keys(credentials);
  for (const n of credentialNames) if (!CRED_NAME_RE.test(n)) throw new Error(`invalid credential variable "${n}"`);
  if (powershell && (secretNames.length || credentialNames.length)) throw new Error(`Secrets and credentials are not available to scripts on ${adapter.manifest.name} hosts`);
  if (powershell) {
    const lines = [`$env:BOSUN_PARAMS = ${quotePs(json)}`, `$env:BOSUN_AS = ${quotePs(opts.account || 'shell')}`];
    if (jobId) lines.push(`Set-Content -Path (Join-Path $env:TEMP 'bosun-job-${jobId}.pid') -Value $PID`);
    for (const n of inlineNames) lines.push(`$env:BOSUN_PARAM_${n} = ${quotePs(params[n])}`);
    return { command: `${lines.join('\n')}\n${scriptText}` };
  }
  const outputEnv = opts.maxOutput ? `BOSUN_MAX_OUTPUT_BYTES=${quoteSh(String(opts.maxOutput))}` : '';
  const env = [`BOSUN_AS=${quoteSh(opts.account || 'shell')}`, ...(outputEnv ? [outputEnv] : []), ...(jobId ? [`BOSUN_JOB_ID=${quoteSh(jobId)}`] : []), `BOSUN_PARAMS=${quoteSh(json)}`, ...inlineNames.map((n) => `BOSUN_PARAM_${n}=${quoteSh(params[n])}`)].join(' ');
  // A job records the process id of its script so that a cancel can stop it and everything it started.
  const runner = jobId
    ? `f=$(mktemp) || exit 1; ${pidPathSh(jobId)}; cat > "$f"; sh -c 'rm -f "$1"; (umask 077; echo $$ > "$1"); exec sh "$2" < /dev/null' bosun "$p" "$f"; rc=$?; rm -f "$f" "$p"; exit $rc`
    : 'f=$(mktemp) || exit 1; cat > "$f"; sh "$f" < /dev/null; rc=$?; rm -f "$f"; exit $rc';
  const secretLines = stdinNames.map((n) => `export BOSUN_PARAM_${n}=${quoteSh(params[n])}\n`).join('') + secretNames.map((n) => `export BOSUN_SECRET_${n}=${quoteSh(secrets[n])}\n`).join('') + credentialNames.map((n) => `export ${n}=${quoteSh(credentials[n])}\n`).join('');
  return { command: `${env} sh -c ${quoteSh(runner)}`, stdin: secretLines + scriptText };
}

/** The most script text a stream action may carry on the command line (the host limits a command to about 128 KB). */
const MAX_STREAM_SCRIPT_BYTES = 60 * 1024;

/**
 * The command that runs a stream action's script on a POSIX host without using stdin: the script is the launcher's
 * argument (`sh -c '<launcher>' bosun '<script>'`), so stdin belongs to the upload (or is closed for a download).
 * Parameters travel as environment variables, never in the script text. The launcher records its process id in the same
 * file `buildCancelInvocation` reads, so an aborted request can stop the script and its children.
 */
function buildStreamInvocation(platform, scriptText, params = {}, opts = {}) {
  const { getAdapter } = require('../../os/registry');
  const adapter = getAdapter(platform);
  if (adapter.family !== 'posix') throw new Error('stream actions run on POSIX hosts only');
  const jobId = opts.jobId;
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) throw new Error('invalid job id');
  const names = Object.keys(params);
  for (const n of names) if (!PARAM_NAME_RE.test(n)) throw new Error(`invalid parameter name "${n}"`);
  if (Buffer.byteLength(String(scriptText), 'utf8') > MAX_STREAM_SCRIPT_BYTES) {
    throw new Error(`the stream script is larger than ${MAX_STREAM_SCRIPT_BYTES} bytes and cannot be passed without stdin`);
  }
  const json = JSON.stringify(params);
  const env = [`BOSUN_AS=${quoteSh(opts.account || 'shell')}`, `BOSUN_JOB_ID=${quoteSh(jobId)}`, `BOSUN_PARAMS=${quoteSh(json)}`, ...names.map((n) => `BOSUN_PARAM_${n}=${quoteSh(params[n])}`)].join(' ');
  const runner = `${pidPathSh(jobId)}; (umask 077; echo $$ > "$p"); trap 'rm -f "$p"' EXIT HUP INT TERM; sh -c "$1"; rc=$?; rm -f "$p"; exit $rc`;
  return { command: `${env} sh -c ${quoteSh(runner)} bosun ${quoteSh(scriptText)}` };
}

/**
 * The command that stops a running job's script and everything it started (see the `jobId` option above). Best effort:
 * it does nothing when the script has already finished. On Windows `command` is PowerShell text to wrap, as above.
 */
function buildCancelInvocation(platform, jobId) {
  if (!JOB_ID_RE.test(jobId)) throw new Error('invalid job id');
  const { getAdapter } = require('../../os/registry');
  if (getAdapter(platform).family === 'powershell') {
    return { command: `$p = Join-Path $env:TEMP 'bosun-job-${jobId}.pid'; if (Test-Path $p) { $id = [int](Get-Content $p); & taskkill.exe /PID $id /T /F | Out-Null; Remove-Item $p -Force }` };
  }
  // Each process is stopped before its children are killed, so a script cannot run its next line in between (it gets TERM
  // once continued). The file must be ours and hold a plain process id: nothing else is ever passed to kill. /tmp/bosun-job-<id>.pid is where
  // jobs started by an older Bosun kept it.
  const command = `${pidPathSh(jobId)}; for c in "$p" /tmp/bosun-job-${jobId}.pid; do if [ -f "$c" ] && [ -O "$c" ]; then p=$c; break; fi; p=; done; [ -n "$p" ] || exit 0; pid=$(cat "$p" 2>/dev/null); case "$pid" in ''|*[!0-9]*|0*) rm -f "$p"; exit 0;; esac; kids() { if command -v pgrep >/dev/null 2>&1; then pgrep -P "$1" 2>/dev/null; else ps -eo pid=,ppid= 2>/dev/null | while read a b; do [ "$b" = "$1" ] && echo "$a"; done; fi; }; kt() { kill -STOP "$1" 2>/dev/null; for c in $(kids "$1"); do kt "$c"; done; kill -TERM "$1" 2>/dev/null; kill -CONT "$1" 2>/dev/null; }; kt "$pid"; rm -f "$p"`;
  return { command: `sh -c ${quoteSh(command)}` };
}

/**
 * The generic output protocol of a script:
 *   `[step] text`        a step started
 *   `PROGRESS 3/10`      progress (or `PROGRESS 40%`)
 *   `DONE text`          finished well
 *   `ERROR: text`        failed
 * Everything else is plain output. The last DONE or ERROR wins.
 */
function parseScriptOutput(text) {
  /** @type {{ steps: string[], progress: null | { done: number, total: number, percent: number }, done: string | null, error: string | null, lines: string[] }} */
  const out = { steps: [], progress: null, done: null, error: null, lines: [] };
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    let m;
    if ((m = /^\[step\]\s*(.*)$/i.exec(line))) { if (out.steps.length < MAX_STEPS) out.steps.push(m[1].slice(0, 300)); continue; }
    if ((m = /^PROGRESS\s+(\d+)\s*\/\s*(\d+)\s*$/.exec(line))) {
      const done = Number(m[1]); const total = Number(m[2]);
      if (total > 0) out.progress = { done: Math.min(done, total), total, percent: Math.min(100, Math.round((done / total) * 100)) };
      continue;
    }
    if ((m = /^PROGRESS\s+(\d{1,3})\s*%\s*$/.exec(line))) {
      const percent = Math.min(100, Number(m[1]));
      out.progress = { done: percent, total: 100, percent };
      continue;
    }
    if ((m = /^DONE\b\s*(.*)$/.exec(line))) { out.done = m[1].slice(0, 500); out.error = null; continue; }
    if ((m = /^ERROR:\s*(.*)$/.exec(line))) { out.error = m[1].slice(0, 500); out.done = null; continue; }
    if (out.lines.length < 2000) out.lines.push(line.slice(0, 1000));
  }
  return out;
}

function setPath(obj, key, value) {
  const parts = key.split('.');
  if (parts.some((p) => UNSAFE_KEY_PARTS.has(p))) return;
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i];
    if (!Object.prototype.hasOwnProperty.call(cur, p) || cur[p] === null || typeof cur[p] !== 'object') cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

function typed(type, raw) {
  const v = raw.trim();
  if (type === 'number') {
    if (v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  if (type === 'boolean') {
    if (/^(true|1|yes)$/i.test(v)) return true;
    if (/^(false|0|no)$/i.test(v)) return false;
    return undefined;
  }
  return v.slice(0, MAX_VALUE_LENGTH);
}

/**
 * A state probe's `dotted.key=value` lines into an object, as declared by `fields` ({ "ollama.version": "string", ... }).
 * Keys that are not declared are ignored, a value of the wrong type is left out (never a guess), and the last line for a
 * key wins. Lines without `=` and lines starting with `#` are ignored.
 */
function parseStateOutput(text, fields) {
  const out = {};
  const lines = String(text || '').split(/\r?\n/);
  let seen = 0;
  for (const line of lines) {
    if (!line || line.startsWith('#')) continue;
    if (++seen > MAX_STATE_LINES) break;
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    const type = Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] : undefined;
    if (!type) continue;
    const value = typed(type, line.slice(i + 1).replace(/\r$/, ''));
    if (value === undefined) continue;
    setPath(out, key, value);
  }
  return out;
}

module.exports = { CONTROL_RE, ParamError, validateParamValue, validateParamValues, quoteSh, quotePs, buildScriptInvocation, buildStreamInvocation, buildCancelInvocation, parseScriptOutput, parseStateOutput, scriptFileFor, MAX_STREAM_SCRIPT_BYTES };
