import { NextRequest, NextResponse } from 'next/server';
import { ok, fail, failFrom } from '@/lib/api/response';
import { requireUserOrFullKey, clientIp } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { readZip, ZipError } from '@/lib/widgets/zip';
import { validateFiles } from '@/lib/widgets/package-manifest';
import { loadOsPackages, readOsFile, validateOsManifest } from '@/lib/os/loader';
import { installOsPackage, getInstalledOsPackage } from '@/lib/os/package-store';
import { buildOsImportReview, createReviewToken, verifyReviewToken, zipHash } from '@/lib/os/import-review';

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/** Read the package zip: `os.json` may be at the root or inside one top-level folder. */
function readPackageZip(buf: Buffer): { raw: unknown; files: Record<string, Buffer> } | { error: string; code: string; status: number } {
  let entries: Record<string, Buffer>;
  try {
    entries = readZip(buf);
  } catch (err) {
    if (err instanceof ZipError) return { error: err.message, code: 'INVALID_ZIP', status: 422 };
    throw err;
  }
  const names = Object.keys(entries);
  const tops = new Set(names.map(n => (n.includes('/') ? n.split('/')[0] : '')));
  if (!names.includes('os.json') && tops.size === 1 && !tops.has('')) {
    const prefix = `${Array.from(tops)[0]}/`;
    if (names.includes(`${prefix}os.json`)) {
      entries = Object.fromEntries(Object.entries(entries).map(([n, d]) => [n.slice(prefix.length), d]));
    }
  }
  if (!entries['os.json']) return { error: 'The zip has no os.json', code: 'NO_MANIFEST', status: 422 };
  let raw: unknown;
  try { raw = JSON.parse(entries['os.json'].toString('utf8')); } catch {
    return { error: 'os.json is not valid JSON', code: 'INVALID_MANIFEST', status: 422 };
  }
  const rest = { ...entries };
  delete rest['os.json'];
  return { raw, files: rest };
}

/**
 * Import an OS package zip (Content-Type: application/zip).
 *
 * `?review=1` validates the package and describes it (every file with its size and SHA-256, the script files, and
 * the warnings) together with a review token. A second request without `review=1` sends the same zip plus
 * `?token=...`; the token must match the reviewed bytes, so what is installed is exactly what was reviewed.
 */
/** A `readFile` over the zip's files, so the manifest check can confirm the scripts it names are in the package. */
function zipReader(files: Record<string, Buffer>): (relPath: string) => string {
  return (relPath) => {
    const buf = files[relPath];
    if (!buf) throw new Error(`the package does not contain "${relPath}"`);
    return buf.toString('utf8');
  };
}

/** The zip's own files first, then the installed parent's when the package `extends` another. */
function extendedZipReader(files: Record<string, Buffer>, raw: unknown): (relPath: string) => string {
  const own = zipReader(files);
  const parent = raw && typeof raw === 'object' && typeof (raw as { extends?: unknown }).extends === 'string'
    ? String((raw as { extends: string }).extends)
    : null;
  return (relPath) => {
    try {
      return own(relPath);
    } catch (err) {
      if (!parent) throw err;
      return readOsFile(parent, relPath);
    }
  };
}

/** The installed or bundled parent manifest of an `extends` package, or null. */
function resolveOsParent(id: string): object | null {
  return loadOsPackages().find(p => p.id === id)?.manifest ?? null;
}

export async function POST(request: NextRequest) {
  const auth = await requireUserOrFullKey(request, 'admin');
  if (auth instanceof NextResponse) return auth;
  const denied = await requirePermission(auth, 'os_packages.manage');
  if (denied) return denied;
  try {
    const declared = Number(request.headers.get('content-length') || 0);
    if (declared > MAX_UPLOAD_BYTES) return fail('The zip is larger than 8 MB', 413);
    const buf = Buffer.from(await request.arrayBuffer());
    if (!buf.length) return fail('Send the zip file as the request body');
    if (buf.length > MAX_UPLOAD_BYTES) return fail('The zip is larger than 8 MB', 413);

    const parsed = readPackageZip(buf);
    if ('error' in parsed) return fail(parsed.error, parsed.status, parsed.code);

    // Structure first (without the source rules, so the review can warn about a normalizer an import may not use).
    const structure = validateOsManifest(parsed.raw, { readFile: extendedZipReader(parsed.files, parsed.raw), resolveParent: resolveOsParent });
    if (!structure.ok) return fail(structure.error, 422, 'INVALID_MANIFEST');
    const files = validateFiles(parsed.files);
    if (!files.ok) return fail(files.error, 422, 'INVALID_FILES');
    const manifest = structure.value;

    const query = new URL(request.url).searchParams;
    const have = await getInstalledOsPackage(manifest.id);
    if (query.get('review') === '1') {
      const review = buildOsImportReview(manifest, files.value, { installedVersion: have?.version ?? null, source: 'upload' });
      const token = createReviewToken({ id: manifest.id, version: manifest.version, hash: zipHash(buf) });
      return ok({ ...review, token });
    }

    // Confirm: the token binds the install to the exact bytes the admin reviewed.
    const token = query.get('token');
    const reviewed = verifyReviewToken(token);
    if (!reviewed) return fail('Review the package first: the review token is missing, expired or invalid', 422, 'REVIEW_REQUIRED');
    if (reviewed.hash !== zipHash(buf) || reviewed.id !== manifest.id || reviewed.version !== manifest.version) {
      return fail('The zip does not match what was reviewed. Review it again.', 409, 'REVIEW_MISMATCH');
    }
    // Full validation, including the source rules (only the canonical normalizer for an import).
    const checked = validateOsManifest(parsed.raw, { source: 'upload', readFile: extendedZipReader(parsed.files, parsed.raw), resolveParent: resolveOsParent });
    if (!checked.ok) return fail(checked.error, 422, 'INVALID_MANIFEST');

    const result = await installOsPackage({ manifest: checked.value, files: files.value, source: 'upload', userId: auth.userId });
    await logAudit({
      userId: auth.userId, action: AuditActions.OS_PACKAGE_IMPORT, status: 'success', ipAddress: clientIp(request) ?? undefined,
      details: `${result.id} ${result.previousVersion ? `${result.previousVersion} -> ` : ''}${result.version} from zip upload`,
    });
    return ok(result, { status: 201 });
  } catch (error) {
    return failFrom(error);
  }
}
