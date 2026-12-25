/**
 * A local stand-in for the widget runtime and the SSH stream layer, for the end-to-end transfer test.
 *
 * It loads the real File Manager manifest, composes each script with `scripts/lib/common.sh` exactly as the runtime
 * does, and runs it with the local `sh` against the test's own temp folders. The real `FilesTransferPort` and the real
 * engine are used unchanged; only the transport below them is local.
 */
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { Duplex } from 'stream';
import type { LoadedSpec } from '@/lib/widgets/runtime/execute';
import type { ActionSpec, WidgetSpec } from '@/lib/widgets/runtime/spec';
import type { StreamEnd, StreamSession } from '@/lib/ssh/stream';

const pkgDir = path.join(process.cwd(), 'widgets', 'files');
const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'manifest.json'), 'utf8')) as {
  widgets: Array<{ spec: WidgetSpec }>;
};
const spec = manifest.widgets[0].spec;
const common = fs.readFileSync(path.join(pkgDir, 'scripts/lib/common.sh'), 'utf8');

export const loadedLocalSpec: LoadedSpec = { type: 'files', packageId: 'files', spec, network: [], credentials: [] };

/**
 * Pretend the installed File Manager package is 1.6.2: the scripts are the same, but its `rename` action declares no
 * `overwrite` parameter, so a transfer must refuse an overwrite before it copies anything.
 */
export function useLegacyFilesSpec(): void {
  const rename = spec.scripts?.rename;
  if (!rename) throw new Error('the File Manager package has no rename script');
  const params = { ...rename.params };
  delete params.overwrite;
  loadedLocalSpec.spec = { ...spec, scripts: { ...spec.scripts, rename: { ...rename, params } } };
}

export function restoreFilesSpec(): void {
  loadedLocalSpec.spec = spec;
}

const corrupt = globalThis as unknown as {
  __bosunCorruptNextUpload?: boolean;
  __bosunSourceMutation?: { path: string; data: Buffer };
};

/** Make the next upload that finishes successfully change one byte, so the engine's read-back must fail. */
export function corruptNextUpload(): void {
  corrupt.__bosunCorruptNextUpload = true;
}

export function clearCorruptUpload(): void {
  corrupt.__bosunCorruptNextUpload = false;
}

/** Change a source file just before the real delete_verified script runs, keeping its size and modified time. */
export function mutateSourceBeforeDelete(file: string, data: string | Buffer): void {
  corrupt.__bosunSourceMutation = { path: file, data: Buffer.from(data) };
}

export function clearSourceMutation(): void {
  delete corrupt.__bosunSourceMutation;
}

export function composeLocalScript(scriptId: string): string {
  const script = spec.scripts?.[scriptId];
  const rel = script?.files?.linux;
  if (!script || !rel) throw new Error(`the File Manager package has no Linux script "${scriptId}"`);
  const text = fs.readFileSync(path.join(pkgDir, rel), 'utf8');
  const lines = text.split('\n');
  return [lines[0], common, ...lines.slice(1)].join('\n');
}

function paramsEnv(args: Record<string, unknown> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of Object.entries(args ?? {})) {
    if (value === undefined || value === null) continue;
    env[`BOSUN_PARAM_${name}`] = String(value);
  }
  return env;
}

function lastJson(text: string): unknown {
  const line = text.trim().split('\n').reverse().find(l => l.trim().startsWith('{') || l.trim().startsWith('['));
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

export interface LocalScriptResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  success: boolean;
  protocol: { error: null };
}

export function runLocalScript(scriptId: string, args: Record<string, unknown> | undefined): Promise<LocalScriptResult> {
  const script = spec.scripts?.[scriptId];
  if (scriptId === 'delete_verified' && corrupt.__bosunSourceMutation) {
    const { path: file, data } = corrupt.__bosunSourceMutation;
    delete corrupt.__bosunSourceMutation;
    const st = fs.statSync(file);
    fs.writeFileSync(file, data);
    fs.utimesSync(file, st.atime, st.mtime);
  }
  return new Promise(resolve => {
    const child = spawn('sh', ['-c', composeLocalScript(scriptId)], {
      env: { ...paramsEnv(args), BOSUN_AS: script?.as === 'service' ? 'service' : 'shell' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err: Error) => {
      resolve({ stdout, stderr: `${stderr}${err.message}`, exitCode: 1, timedOut: false, success: false, protocol: { error: null } });
    });
    child.on('close', (code: number | null) => {
      resolve({ stdout, stderr, exitCode: code ?? 1, timedOut: false, success: code === 0, protocol: { error: null } });
    });
  });
}

export async function loadLocalDataset(datasetId: string, args: Record<string, unknown> | undefined): Promise<{ data: unknown; collectedAt: string }> {
  const ds = spec.datasets?.[datasetId];
  if (!ds) throw new Error(`the File Manager package has no dataset "${datasetId}"`);
  const result = await runLocalScript(ds.script, args);
  // The runtime parses stdout whatever the exit code, so a refused dataset arrives as `data: {error: "..."}` with HTTP
  // 200. Mirror that here, or the adapter's handling of a refusal cannot be tested end to end.
  const data = lastJson(result.stdout);
  if (data === null) throw new Error(result.stderr.trim() || result.stdout.trim() || `dataset "${datasetId}" failed`);
  return { data, collectedAt: new Date().toISOString() };
}

export function prepareLocalScriptAction(action: ActionSpec, args: Record<string, unknown>): { scriptId: string; args: Record<string, unknown> } {
  const variant = action.variants?.[0];
  if (!variant) throw new Error(`the File Manager action "${action.id}" has no variant`);
  return { scriptId: variant.script, args };
}

export function prepareLocalStreamAction(action: ActionSpec, args: Record<string, unknown>): {
  command: string; platform: string; idleTimeoutMs: number; jobId: string; stdinPrefix: string; name: string;
} {
  const variant = action.variants?.[0];
  const scriptId = variant?.script ?? action.id;
  return {
    command: JSON.stringify({ scriptId, args }),
    platform: 'linux',
    idleTimeoutMs: 60_000,
    jobId: 'local-test',
    stdinPrefix: '',
    name: typeof args.name === 'string' ? args.name : path.basename(String(args.path ?? '')),
  };
}

export async function openLocalStreamSession(_serverId: string, as: 'shell' | 'service', command: string): Promise<StreamSession> {
  const { scriptId, args } = JSON.parse(command) as { scriptId: string; args: Record<string, unknown> };
  const script = spec.scripts?.[scriptId];
  const child = spawn('sh', ['-c', composeLocalScript(scriptId)], {
    env: { ...paramsEnv(args), BOSUN_AS: as },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => undefined);
  let stdout = '';
  const stream = new Duplex({
    read() { /* the child's stdout is pushed below */ },
    write(chunk: Buffer, _encoding, callback) { child.stdin.write(chunk, callback); },
    final(callback) { child.stdin.end(); callback(); },
    destroy(error, callback) { child.kill('SIGKILL'); callback(error); },
  });
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
    stream.push(chunk);
  });
  child.stdout.on('end', () => stream.push(null));
  child.stderr.on('data', () => undefined);
  const done = new Promise<StreamEnd>(resolve => {
    child.on('error', (error: Error) => resolve({ exitCode: 1, timedOut: false, aborted: false, error }));
    child.on('close', (code: number | null, signal: string | null) => {
      if (corrupt.__bosunCorruptNextUpload && scriptId === 'upload' && code === 0) {
        corrupt.__bosunCorruptNextUpload = false;
        const result = lastJson(stdout) as { path?: string } | null;
        if (result?.path) fs.appendFileSync(result.path, 'X');
      }
      resolve({ exitCode: code ?? 1, timedOut: false, aborted: signal === 'SIGKILL' });
    });
  });
  return {
    stream: stream as unknown as StreamSession['stream'],
    done,
    touch() { /* no idle timer locally */ },
    kill: async () => { child.kill('SIGKILL'); },
    // Mirror the real session: end stdin so the script removes its temporary file, then kill it if it hangs.
    endForAbort() {
      try { stream.end(); } catch { /* already closed */ }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 10_000).unref();
    },
  };
}

export function executeMock(): Record<string, unknown> {
  return {
    loadWidgetSpec: async () => loadedLocalSpec,
    loadServer: async (serverId: string) => ({ id: serverId, platform: 'linux' }),
    loadDataset: async (_serverId: string, _loaded: LoadedSpec, datasetId: string, args: Record<string, unknown>) => loadLocalDataset(datasetId, args),
    prepareScriptAction: async (_serverId: string, _loaded: LoadedSpec, action: ActionSpec, args: Record<string, unknown>) => prepareLocalScriptAction(action, args),
    runScript: async (_serverId: string, _loaded: LoadedSpec, scriptId: string, args: Record<string, unknown>) => runLocalScript(scriptId, args),
    invalidateRuntimeCache: () => undefined,
  };
}

function parseLocalHeader(line: string): { name: string; size: number | null } | null {
  try {
    const value = JSON.parse(line) as { name?: unknown; size?: unknown };
    if (value && typeof value.name === 'string') {
      return { name: value.name, size: typeof value.size === 'number' ? value.size : null };
    }
  } catch { /* not a header */ }
  return null;
}

function parseLocalError(line: string): string | null {
  try {
    const value = JSON.parse(line) as { error?: unknown };
    if (value && typeof value.error === 'string') return value.error;
  } catch { /* not an error line */ }
  return null;
}

export function streamMock(): Record<string, unknown> {
  return {
    prepareStreamAction: async (_serverId: string, _loaded: LoadedSpec, action: ActionSpec, args: Record<string, unknown>) => prepareLocalStreamAction(action, args),
    parseStreamError: (line: string) => parseLocalError(line),
    parseStreamHeader: (line: string) => parseLocalHeader(line),
    MAX_HEADER_BYTES: 4096,
    streamErrorStatus: () => ({ status: 502, code: 'STREAM_FAILED' }),
  };
}
