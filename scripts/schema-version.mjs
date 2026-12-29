// The database schema version this source declares: the highest migration in the MIGRATIONS list of
// src/lib/db/migrations/index.ts (the last entry, which is also the highest number). The image workflow runs this file
// and passes the result as SCHEMA_VERSION, so the image label org.bosun.schema-version names the newest schema that
// build can open. A test (src/lib/db/migrations/schema-version.test.ts) fails when this and SCHEMA_VERSION disagree.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const SOURCE = 'src/lib/db/migrations/index.ts';

/** The version of the last entry of MIGRATIONS, read from the source text. */
export function schemaVersionFromSource(source) {
  const start = source.indexOf('export const MIGRATIONS');
  if (start < 0) throw new Error(`MIGRATIONS not found in ${SOURCE}`);
  const end = source.indexOf('\n];', start);
  if (end < 0) throw new Error(`the end of MIGRATIONS not found in ${SOURCE}`);
  const versions = [...source.slice(start, end).matchAll(/\bversion:\s*(\d+)/g)].map(m => Number(m[1]));
  if (!versions.length) throw new Error(`no migration version found in ${SOURCE}`);
  // Versions only grow, so the last entry is the highest one; the max also reads a multi-line entry correctly.
  return Math.max(...versions);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', SOURCE);
  console.log(schemaVersionFromSource(fs.readFileSync(file, 'utf8')));
}
