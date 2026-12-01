/**
 * The text of one of the Docker package's scripts as the runtime sends it to a host: the script file with the
 * fragments its manifest entry includes, in order. Tests use this instead of reading a .sh file directly.
 */
import fs from 'fs';
import path from 'path';
import { composeScript, includePathsFor } from '@/lib/widgets/runtime/script-compose';

interface ManifestScript {
  linux?: string;
  windows?: string;
  include?: { linux?: string[]; windows?: string[] };
}

const root = path.join(process.cwd(), 'widgets', 'docker');
let manifestScripts: Record<string, ManifestScript> | null = null;

function scriptsOfManifest(): Record<string, ManifestScript> {
  if (!manifestScripts) {
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')) as {
      widgets?: { spec?: { scripts?: Record<string, ManifestScript> } }[];
    };
    manifestScripts = {};
    for (const w of raw.widgets ?? []) Object.assign(manifestScripts, w.spec?.scripts ?? {});
  }
  return manifestScripts;
}

/** `file` is the script's package path relative to `scripts/`, such as `summary.sh`. */
export function dockerScriptText(file: string): string {
  const platform = file.endsWith('.ps1') ? 'windows' : 'linux';
  const script = Object.values(scriptsOfManifest()).find(s => s[platform] === `scripts/${file}`);
  const fragments = includePathsFor(script ?? {}, platform).map(p => fs.readFileSync(path.join(root, p), 'utf8'));
  return composeScript(fs.readFileSync(path.join(root, 'scripts', file), 'utf8'), fragments);
}
