#!/usr/bin/env node
/**
 * Compare the release version in a pull request's package.json with the base branch's. The version check runs this on
 * every pull request to main: a release version must be valid semver and strictly greater than what main already has.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function validVersion(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return SEMVER_RE.test(text) ? text : null;
}

function parseVersion(value) {
  const m = SEMVER_RE.exec(value);
  if (!m) return null;
  return {
    major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

/** Standard semver ordering; build metadata is ignored. Both arguments must already be valid. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error('compareVersions needs valid semver values');
  for (const key of ['major', 'minor', 'patch']) {
    if (x[key] !== y[key]) return x[key] < y[key] ? -1 : 1;
  }
  if (!x.prerelease.length && !y.prerelease.length) return 0;
  if (!x.prerelease.length) return 1;
  if (!y.prerelease.length) return -1;
  for (let i = 0; i < Math.max(x.prerelease.length, y.prerelease.length); i++) {
    const p = x.prerelease[i];
    const q = y.prerelease[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** The next pre-1.0 minor, used in the failure message as an example bump. */
export function suggestedVersion(base) {
  const parsed = parseVersion(base);
  if (!parsed) return null;
  return parsed.major === 0 ? `0.${parsed.minor + 1}.0` : `${parsed.major + 1}.0.0`;
}

export function checkVersion(headVersion, baseVersion, baseLabel = 'the base branch') {
  const head = validVersion(headVersion);
  if (!head) {
    return { ok: false, message: `package.json version "${headVersion ?? ''}" is not valid semver. Use 0.MINOR.PATCH and bump it above ${baseLabel}'s ${baseVersion}.` };
  }
  const base = validVersion(baseVersion);
  if (!base) {
    return { ok: false, message: `${baseLabel}'s package.json version "${baseVersion ?? ''}" is not valid semver, so this check cannot compare against it.` };
  }
  if (compareVersions(head, base) <= 0) {
    const next = suggestedVersion(base);
    return {
      ok: false,
      message: `package.json version ${head} is not greater than ${baseLabel}'s ${base}. Bump it (for features: npm version minor --no-git-tag-version${next ? ` -> ${next}` : ''}).`,
    };
  }
  return { ok: true, message: `package.json version ${head} is greater than ${baseLabel}'s ${base}.` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [headPath, basePath, baseLabel] = process.argv.slice(2);
  if (!headPath || !basePath) {
    console.error('usage: node scripts/version-check.mjs <head-package.json> <base-package.json> [base label]');
    process.exit(2);
  }
  try {
    const head = JSON.parse(fs.readFileSync(headPath, 'utf8'));
    const base = JSON.parse(fs.readFileSync(basePath, 'utf8'));
    const result = checkVersion(head.version, base.version, baseLabel);
    if (!result.ok) {
      console.error(result.message);
      process.exit(1);
    }
    console.log(result.message);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
