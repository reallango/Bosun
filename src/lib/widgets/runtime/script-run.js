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
const { familyOf } = require('./platform-ids');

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

/**
 * The regex a string parameter applies on `platform`. A string pattern is used as is. A map is looked up by exact
 * platform id, then transport family (`posix` / `powershell`), then `default`; a map with no matching key refuses the
 * value. When the host platform is not known yet (a schedule, a setting checked before a server is chosen) only
 * `default` can apply.
 */
function resolvePattern(name, pattern, platform) {
  if (typeof pattern === 'string') return pattern;
  if (!pattern || typeof pattern !== 'object' || Array.isArray(pattern)) throw new ParamError(`${name} has an invalid pattern`);
  const known = typeof platform === 'string' && platform !== '';
  if (known) {
    if (Object.prototype.hasOwnProperty.call(pattern, platform)) return pattern[platform];
    const family = familyOf(platform);
    if (family && Object.prototype.hasOwnProperty.call(pattern, family)) return pattern[family];
  }
  if (Object.prototype.hasOwnProperty.call(pattern, 'default')) return pattern.default;
  throw new ParamError(known ? `${name} is not supported on ${platform} hosts` : `${name} needs a default pattern`);
}

function validateOne(name, spec, value, platform) {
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
  const pattern = spec.pattern === undefined ? null : resolvePattern(name, spec.pattern, platform);
  // An empty value is allowed when the parameter's own pattern (or value list) accepts it: an optional path or group.
  const emptyOk = value.length === 0 && ((pattern && new RegExp(pattern).test('')) || (spec.values && spec.values.includes('')));
  if ((!emptyOk && value.length === 0) || value.length > spec.maxLength) throw new ParamError(`${name} must be 1-${spec.maxLength} characters`);
  // A path may opt in to newlines and other control characters; NUL can never reach an environment variable.
  if (spec.allowControl ? value.includes('\x00') : CONTROL_RE.test(value)) throw new ParamError(`${name} contains control characters`);
  if (spec.values && !spec.values.includes(value)) throw new ParamError(`${name} must be one of: ${spec.values.join(', ')}`);
  if (pattern && !new RegExp(pattern).test(value)) throw new ParamError(`${name} has an invalid format`);
  return value;
}

/**
 * Validate one value against a declared parameter. A password is hashed here, so the command line, the logs and the
 * script see only the hash; an empty value stays empty and an already hashed value is left alone, so validating twice
 * cannot hash a hash.
 * @param {Record<string, any>} declared
 * @param {string} name
 * @param {unknown} value
 * @param {string | null | undefined} [platform] The host's platform id, when it is known; a per-platform `pattern` map is resolved with it.
 * @returns {string}
 */
function validateParamValue(declared, name, value, platform) {
  const spec = declared[name];
  if (!spec) throw new ParamError(`Unknown parameter: ${name}`);
  let validated = validateOne(name, spec, value, platform);
  if (spec.hash === 'sha512-crypt' && validated !== '' && !isSha512Crypt(validated)) validated = sha512Crypt(validated);
  return validated;
}

/**
 * Validate caller-supplied values against declared parameters ({ name: spec }). Unknown ones are refused; a missing
 * parameter takes its declared default when it has one (null counts as missing) and is refused otherwise. Values come
 * back as strings.
 * @param {Record<string, any>} declared
 * @param {unknown} input
 * @param {string | null | undefined} [platform] The host's platform id, when it is known.
 * @returns {Record<string, string>}
 */
function validateParamValues(declared, input, platform) {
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
    out[name] = validateParamValue(declared, name, value, platform);
  }
  return out;
}

const PARAM_NAME_RE = /^[a-z][a-zA-Z0-9_]*$/;
const CRED_NAME_RE = /^BOSUN_CRED_[A-Z0-9_]+$/;
/** A core-provided environment variable name (POSIX and PowerShell both accept this shape). */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const JOB_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Linux: where a job keeps the process id of its script. In the home directory of the account (private, so nobody else
 * can plant a file there whose number a cancel would kill), or in /tmp when there is no usable home. Sets `p`.
 */
const pidPathSh = (jobId) => `d=$HOME; { [ -n "$d" ] && [ -d "$d" ] && [ -w "$d" ]; } || d=/tmp; p="$d/.bosun-job-${jobId}.pid"`;

/**
 * POSIX shell text that stops a process and everything it started: the script first, then every descendant (top down: a
 * script whose child ends before it does would go on to its next line and start something nobody knows about), and after two seconds whatever is left is killed outright. `pgrep` is used when the host has it, `ps` otherwise (a
 * minimal BusyBox image may have neither `pgrep` nor `ps -eo`; then nothing is found and the plain `kill` of the script
 * itself still runs, which is what the launcher did before).
 */
const KILL_TREE_SH = 'kids() { if command -v pgrep >/dev/null 2>&1; then pgrep -P "$1" 2>/dev/null; else ps -eo pid=,ppid= 2>/dev/null | while read bt_p bt_c; do [ "$bt_c" = "$1" ] && echo "$bt_p"; done; fi; }; '
  // The recursive call runs in a subshell: a POSIX shell has no local variables, so without it the inner loop would
  // overwrite the outer loop's `bt_k` and stop the walk after the first level.
  + 'bt_list() { for bt_k in $(kids "$1"); do echo "$bt_k"; ( bt_list "$bt_k" ); done; }; '
  + 'bt_alive() { for bt_a in $1; do kill -0 "$bt_a" 2>/dev/null && return 0; done; return 1; }; '
  + 'ktree() { bt_t=$1; bt_ks=$(bt_list "$bt_t"); kill -TERM "$bt_t" 2>/dev/null; for bt_c in $bt_ks; do kill -TERM "$bt_c" 2>/dev/null; done; if bt_alive "$bt_ks $bt_t"; then sleep 2; for bt_c in $bt_t $bt_ks; do kill -KILL "$bt_c" 2>/dev/null; done; fi; }';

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
  // Core-provided identity for own-mode and label stamping (BOSUN_PRINCIPAL_ID, BOSUN_OWN_INSTANCE,
  // BOSUN_OWN_PRINCIPAL). They come from the authenticated caller, never from a parameter, and are not in BOSUN_PARAMS.
  const extraEnv = opts.extraEnv && typeof opts.extraEnv === 'object' ? opts.extraEnv : {};
  const extraNames = Object.keys(extraEnv);
  for (const n of extraNames) if (!ENV_NAME_RE.test(n)) throw new Error(`invalid environment variable "${n}"`);
  if (powershell && (secretNames.length || credentialNames.length)) throw new Error(`Secrets and credentials are not available to scripts on ${adapter.manifest.name} hosts`);
  if (powershell) {
    const extra = extraNames.map((n) => `$env:${n} = ${quotePs(extraEnv[n])}`);
    return { command: `${psPreludeLines(params, inlineNames, { ...opts, jobId }).join('\n')}\n${extra.join('\n')}${extra.length ? '\n' : ''}${scriptText}` };
  }
  const outputEnv = opts.maxOutput ? `BOSUN_MAX_OUTPUT_BYTES=${quoteSh(String(opts.maxOutput))}` : '';
  const env = [`BOSUN_AS=${quoteSh(opts.account || 'shell')}`, ...(outputEnv ? [outputEnv] : []), ...(jobId ? [`BOSUN_JOB_ID=${quoteSh(jobId)}`] : []), ...extraNames.map((n) => `${n}=${quoteSh(extraEnv[n])}`), `BOSUN_PARAMS=${quoteSh(json)}`, ...inlineNames.map((n) => `BOSUN_PARAM_${n}=${quoteSh(params[n])}`)].join(' ');
  // A job records the process id of its script so that a cancel can stop it and everything it started.
  const runner = jobId
    ? `f=$(mktemp) || exit 1; ${pidPathSh(jobId)}; cat > "$f"; sh -c 'rm -f "$1"; (umask 077; echo $$ > "$1"); exec sh "$2" < /dev/null' bosun "$p" "$f"; rc=$?; rm -f "$f" "$p"; exit $rc`
    : 'f=$(mktemp) || exit 1; cat > "$f"; sh "$f" < /dev/null; rc=$?; rm -f "$f"; exit $rc';
  const secretLines = stdinNames.map((n) => `export BOSUN_PARAM_${n}=${quoteSh(params[n])}\n`).join('') + secretNames.map((n) => `export BOSUN_SECRET_${n}=${quoteSh(secrets[n])}\n`).join('') + credentialNames.map((n) => `export ${n}=${quoteSh(credentials[n])}\n`).join('');
  return { command: `${env} sh -c ${quoteSh(runner)}`, stdin: secretLines + scriptText };
}

/** The most script text a POSIX stream action may carry on the command line (the host limits a command to about 128 KB). */
const MAX_STREAM_SCRIPT_BYTES = 60 * 1024;
/** The most script text a Windows stream action may send on stdin before the upload body (level 33). */
const MAX_STREAM_SCRIPT_BYTES_PS = 512 * 1024;

/**
 * The PowerShell preamble shared by the normal script transport and the stream transport: the parameters, the account,
 * the job's pid file and any extra lines (a stream's declared body size). The values are quoted by `quotePs`, so a value
 * can never become code. `pidVariable` names the variable the pid file path is kept in (the stream bootstrap removes
 * that file in a finally block).
 */
function psPreludeLines(params, names, opts, extraLines = []) {
  const json = JSON.stringify(Object.fromEntries(names.map((n) => [n, params[n]])));
  const lines = [`$env:BOSUN_PARAMS = ${quotePs(json)}`, `$env:BOSUN_AS = ${quotePs(opts.account || 'shell')}`];
  // The same stdout cap the POSIX branch passes, so a Windows script can stop before its JSON is clipped.
  if (opts.maxOutput) lines.push(`$env:BOSUN_MAX_OUTPUT_BYTES = ${quotePs(String(opts.maxOutput))}`);
  if (opts.jobId) {
    const path = `Join-Path $env:TEMP 'bosun-job-${opts.jobId}.pid'`;
    if (opts.pidFunction) lines.push(`${opts.pidFunction} (${path})`);
    else lines.push(`Set-Content -Path (${path}) -Value $PID`);
  }
  lines.push(...extraLines);
  for (const n of names) lines.push(`$env:BOSUN_PARAM_${n} = ${quotePs(params[n])}`);
  return lines;
}

/**
 * The small constant script that makes a Windows stream work. It cannot ride on the command line with the package
 * script (cmd.exe refuses a command line over 8191 characters), so the package script travels on stdin as
 * `<decimal UTF-8 byte length>\n<script bytes>`, followed by the upload body. The bootstrap reads that framing and runs
 * the script with `$in` and `$out` in scope. It never touches `[Console]::OpenStandardInput`: on Windows PowerShell 5.1
 * that stalls after about 0.5 MB when stdin is an SSH pipe; the Win32 standard handles wrapped in a FileStream do not.
 *
 * The script calls `Set-BosunBodyStarted` (which sets `$script:BosunBodyStarted`) before it writes the first body byte.
 * On an exception before that, the bootstrap writes one `{"error":"..."}` line to `$out` (UTF-8, no BOM) and exits 1, so
 * the download route can answer with a JSON error before any file headers. The prelude calls `Set-BosunPidFile`, which
 * writes the pid file `buildCancelInvocation` reads; the bootstrap removes it in a finally block. It exits 4 when stdin
 * ends before the whole script arrived.
 */
const STREAM_PS_BOOTSTRAP = `$ProgressPreference='SilentlyContinue'
Add-Type -TypeDefinition @'
using System; using System.IO; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class StdIo{
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
  public static Stream In(){return new FileStream(new SafeFileHandle(GetStdHandle(-10),false),FileAccess.Read,1,false);}
  public static Stream Out(){return new FileStream(new SafeFileHandle(GetStdHandle(-11),false),FileAccess.Write,1,false);}
}
'@
$in=[StdIo]::In(); $out=[StdIo]::Out()
$h=New-Object Text.StringBuilder; while(($b=$in.ReadByte()) -ge 0 -and $b -ne 10){ [void]$h.Append([char]$b) }
if($b -ne 10){ exit 4 }
$len=[int]$h.ToString(); if($len -le 0){ exit 4 }
$sb=New-Object byte[] $len; $o=0; while($o -lt $len){ $r=$in.Read($sb,$o,$len-$o); if($r -le 0){ exit 4 }; $o+=$r }
function Set-BosunBodyStarted{$script:BosunBodyStarted=$true}
function Set-BosunPidFile($p){$script:BosunPidFile=$p;Set-Content -Path $p -Value $PID}
$script:BosunBodyStarted=$false; $script:BosunPidFile=$null
try { & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString($sb))) }
catch { if(!$script:BosunBodyStarted){ $j=@{error=[string]$_.Exception.Message}|ConvertTo-Json -Compress; $e=[Text.Encoding]::UTF8.GetBytes($j+[char]10); $out.Write($e,0,$e.Length); $out.Flush() }; exit 1 }
finally { if($script:BosunPidFile){Remove-Item -LiteralPath $script:BosunPidFile -Force -ErrorAction SilentlyContinue } }
`;

/** The command line for the bootstrap: base64 UTF-16LE is what `-EncodedCommand` expects. */
function powershellEncodedCommand(script) {
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(String(script), 'utf16le').toString('base64')}`;
}

const STREAM_PS_COMMAND = powershellEncodedCommand(STREAM_PS_BOOTSTRAP);

/**
 * The command that runs a stream action's script on a host without using the file body as the script's stdin.
 *
 * POSIX: the script is the launcher's argument (`sh -c '<launcher>' bosun '<script>'`), so stdin belongs to the upload
 * (or is closed for a download). Parameters travel as environment variables, never in the script text. The launcher
 * records its process id in the same file `buildCancelInvocation` reads, so an aborted request can stop the script and
 * its children.
 *
 * PowerShell: the command is the constant bootstrap (see `STREAM_PS_BOOTSTRAP`) and `stdinPrefix` carries
 * `<length>\n<composed script>`; the caller writes the prefix and then the upload body (or ends stdin for a download).
 * The prelude writes the pid file and, for an upload, exports the declared size as `$env:BOSUN_STREAM_SIZE`.
 *
 * `stopWhenInputEnds` (a long-running script whose output is the point, such as a camera) makes the launcher end the
 * script as soon as its input ends: Bosun holds the channel's input open and writes nothing, so the end of input is
 * exactly the channel closing, which also happens when Bosun itself dies. PowerShell needs no such loop: the script runs
 * in the session, and the session ends with the channel.
 */
function buildStreamInvocation(platform, scriptText, params = {}, opts = {}) {
  const { getAdapter } = require('../../os/registry');
  const adapter = getAdapter(platform);
  const jobId = opts.jobId;
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) throw new Error('invalid job id');
  const names = Object.keys(params);
  for (const n of names) if (!PARAM_NAME_RE.test(n)) throw new Error(`invalid parameter name "${n}"`);
  if (adapter.family === 'powershell') {
    if (Buffer.byteLength(String(scriptText), 'utf8') > MAX_STREAM_SCRIPT_BYTES_PS) {
      throw new Error(`the stream script is larger than ${MAX_STREAM_SCRIPT_BYTES_PS} bytes`);
    }
    const extra = [];
    if (opts.declaredSize !== undefined && opts.declaredSize !== null) {
      const size = String(opts.declaredSize);
      if (!/^\d{1,20}$/.test(size)) throw new Error('invalid declared size');
      extra.push(`$env:BOSUN_STREAM_SIZE = ${quotePs(size)}`);
    }
    const lines = psPreludeLines(params, names, { ...opts, jobId, pidFunction: 'Set-BosunPidFile' }, extra);
    const composed = Buffer.from(`${lines.join('\n')}\n${scriptText}`, 'utf8');
    const stdinPrefix = Buffer.concat([Buffer.from(`${composed.length}\n`, 'utf8'), composed]);
    return { command: STREAM_PS_COMMAND, stdinPrefix };
  }
  if (Buffer.byteLength(String(scriptText), 'utf8') > MAX_STREAM_SCRIPT_BYTES) {
    throw new Error(`the stream script is larger than ${MAX_STREAM_SCRIPT_BYTES} bytes and cannot be passed without stdin`);
  }
  const json = JSON.stringify(params);
  let sizeEnv = '';
  if (opts.declaredSize !== undefined && opts.declaredSize !== null) {
    const size = String(opts.declaredSize);
    if (!/^\d{1,20}$/.test(size)) throw new Error('invalid declared size');
    sizeEnv = `BOSUN_STREAM_SIZE=${quoteSh(size)}`;
  }
  const env = [`BOSUN_AS=${quoteSh(opts.account || 'shell')}`, `BOSUN_JOB_ID=${quoteSh(jobId)}`, ...(sizeEnv ? [sizeEnv] : []), `BOSUN_PARAMS=${quoteSh(json)}`, ...names.map((n) => `BOSUN_PARAM_${n}=${quoteSh(params[n])}`)].join(' ');
  // A long-running script (a camera) whose output is the point: the script runs with its input on /dev/null, and the
  // launcher ends the moment the script does. Everything the script started is stopped when the channel closes (which is
  // also what happens when Bosun itself dies): a watcher reads the real input on a duplicated descriptor — a POSIX shell
  // gives a background command /dev/null as input, so it cannot read the channel from fd 0.
  const stopWithInput = `${KILL_TREE_SH}; exec 3<&0; sh -c "$1" </dev/null & c=$!; `
    + `( while IFS= read -r _ <&3; do :; done; : > "$p.eof"; ktree "$c" ) & w=$!; `
    // The script ending on its own ends the launcher at once, with the script's own exit code; the watcher is told first,
    // so a tree that is still being stopped after the end of input is finished before the launcher goes away.
    + `wait "$c"; rc=$?; if [ -f "$p.eof" ]; then wait "$w" 2>/dev/null; else kill -TERM "$w" 2>/dev/null; fi; rm -f "$p.eof" "$p"; exit $rc`;
  const runner = opts.stopWhenInputEnds
    ? `${pidPathSh(jobId)}; (umask 077; echo $$ > "$p"); trap 'rm -f "$p" "$p.eof"' EXIT HUP INT TERM; ${stopWithInput}`
    : `${pidPathSh(jobId)}; (umask 077; echo $$ > "$p"); trap 'rm -f "$p"' EXIT HUP INT TERM; sh -c "$1"; rc=$?; rm -f "$p"; exit $rc`;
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

module.exports = {
  CONTROL_RE, ParamError, validateParamValue, validateParamValues, quoteSh, quotePs,
  buildScriptInvocation, buildStreamInvocation, buildCancelInvocation, parseScriptOutput, parseStateOutput, scriptFileFor,
  MAX_STREAM_SCRIPT_BYTES, MAX_STREAM_SCRIPT_BYTES_PS, STREAM_PS_BOOTSTRAP, STREAM_PS_COMMAND, powershellEncodedCommand,
};
