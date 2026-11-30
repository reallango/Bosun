import { describe, it, expect, vi, beforeEach } from 'vitest';
import { validateManifest, type PackageManifest } from './package-manifest';

const m = vi.hoisted(() => ({
  installPackage: vi.fn(),
  getPackageHistoryVersion: vi.fn(),
  savedHistoryVersions: vi.fn(),
  setPackageHolds: vi.fn(),
  logAudit: vi.fn(),
}));

vi.mock('@/lib/widgets/package-store', () => ({
  installPackage: m.installPackage,
  listInstalledPackages: vi.fn(async () => []),
}));
vi.mock('@/lib/widgets/package-history', () => ({
  getPackageHistoryVersion: m.getPackageHistoryVersion,
  savedHistoryVersions: m.savedHistoryVersions,
}));
vi.mock('@/lib/widgets/package-hold', () => ({ setPackageHolds: m.setPackageHolds }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: m.logAudit }));

import {
  parsePackageChoice, packageRollbackPreview, selectPackages, rollbackPackages, describePackageRollback,
  type PackageSnapshotEntry,
} from './package-rollback';
import type { InstalledPackage } from './package-store';

const manifestOf = (id: string, version: string, requiresApi?: number): PackageManifest => {
  const v = validateManifest({
    schema: 1, id, name: id, version, author: 'Bosun',
    widgets: [{ type: `${id}_w`, display_name: id }],
    ...(requiresApi ? { requires: { api: requiresApi } } : {}),
  });
  if (!v.ok) throw new Error(v.error);
  return v.value;
};

const installed = (id: string, version: string, requiresApi?: number): InstalledPackage => ({
  id, name: id, version, description: '', author: 'Bosun', source: 'bundled', sourceRef: null,
  installedAt: '', updatedAt: '', widgetTypes: [`${id}_w`], permissions: [], manifest: manifestOf(id, version, requiresApi),
});

const snapshot = (id: string, version: string): PackageSnapshotEntry => ({ id, version, source: 'bundled' });

const saved = (id: string, version: string) => ({
  version, manifest: manifestOf(id, version), files: {}, source: 'bundled' as const, sourceRef: null,
});

beforeEach(() => {
  m.installPackage.mockReset().mockResolvedValue({});
  m.getPackageHistoryVersion.mockReset().mockResolvedValue(null);
  m.savedHistoryVersions.mockReset().mockResolvedValue(new Map<string, Set<string>>());
  m.setPackageHolds.mockReset().mockResolvedValue(undefined);
  m.logAudit.mockReset().mockResolvedValue(undefined);
});

describe('parsePackageChoice', () => {
  it('defaults to none', () => {
    expect(parsePackageChoice(undefined)).toBe('none');
    expect(parsePackageChoice(null)).toBe('none');
  });

  it('accepts all and a list of ids (deduplicated)', () => {
    expect(parsePackageChoice('all')).toBe('all');
    expect(parsePackageChoice(['a', 'b', 'a'])).toEqual(['a', 'b']);
  });

  it('refuses anything else', () => {
    expect(parsePackageChoice('some')).toBeNull();
    expect(parsePackageChoice([1])).toBeNull();
    expect(parsePackageChoice('')).toBeNull();
  });
});

describe('the rollback preview', () => {
  it('lists an installed package that needs a higher level than the target build', async () => {
    m.savedHistoryVersions.mockResolvedValue(new Map([['alpha', new Set(['1.0.0'])]]));
    const items = await packageRollbackPreview(
      [installed('alpha', '2.0.0', 15), installed('beta', '1.0.0', 5)],
      [snapshot('alpha', '1.0.0'), snapshot('beta', '0.9.0')],
      10,
    );
    expect(items.find(i => i.id === 'alpha')).toMatchObject({
      requiredApi: 15, incompatible: true, previousVersion: '1.0.0', canRestore: true, reason: null,
    });
    expect(items.find(i => i.id === 'beta')).toMatchObject({
      requiredApi: 5, incompatible: false, previousVersion: '0.9.0', canRestore: false, reason: 'cannot roll back (no saved copy)',
    });
  });

  it('calls nothing incompatible when the target build level is unknown', async () => {
    const items = await packageRollbackPreview([installed('alpha', '2.0.0', 15)], [], null);
    expect(items[0].incompatible).toBe(false);
    expect(items[0].previousVersion).toBeNull();
    expect(items[0].reason).toBe('not installed when the update started');
  });

  it('marks a package that is already at the snapshot version as nothing to do', async () => {
    m.savedHistoryVersions.mockResolvedValue(new Map([['alpha', new Set(['1.0.0'])]]));
    const items = await packageRollbackPreview([installed('alpha', '1.0.0')], [snapshot('alpha', '1.0.0')], 10);
    expect(items[0].canRestore).toBe(false);
    expect(items[0].reason).toBe('already at the version it had before the update');
  });
});

describe('selectPackages', () => {
  const items = [
    { id: 'alpha', name: 'Alpha', installedVersion: '2.0.0', requiredApi: 15, previousVersion: '1.0.0', incompatible: true, canRestore: true, reason: null },
    { id: 'beta', name: 'Beta', installedVersion: '1.0.0', requiredApi: 5, previousVersion: '0.9.0', incompatible: false, canRestore: false, reason: 'cannot roll back (no saved copy)' },
  ];

  it('selects nothing for "none"', () => {
    expect(selectPackages('none', items)).toEqual({ selected: [], skipped: [] });
  });

  it('selects every restorable package for "all" and reports the rest', () => {
    const { selected, skipped } = selectPackages('all', items);
    expect(selected.map(i => i.id)).toEqual(['alpha']);
    expect(skipped.map(i => i.id)).toEqual(['beta']);
  });

  it('selects only the given ids', () => {
    expect(selectPackages(['alpha'], items).selected.map(i => i.id)).toEqual(['alpha']);
    expect(selectPackages(['missing'], items).skipped[0]).toMatchObject({ id: 'missing', reason: 'not installed' });
  });
});

describe('rollbackPackages', () => {
  it('restores every package with a saved copy for "all", through the install path, and holds them', async () => {
    m.savedHistoryVersions.mockResolvedValue(new Map([['alpha', new Set(['1.0.0'])], ['beta', new Set(['0.9.0'])]]));
    m.getPackageHistoryVersion.mockImplementation(async (id: string, version: string) => saved(id, version));

    const outcome = await rollbackPackages({
      installed: [installed('alpha', '2.0.0', 15), installed('beta', '1.0.0', 5)],
      snapshot: [snapshot('alpha', '1.0.0'), snapshot('beta', '0.9.0')],
      choice: 'all', targetApiLevel: 10, holdApiLevel: 15, userId: 'u1',
    });

    expect(outcome.restored.map(r => r.id)).toEqual(['alpha', 'beta']);
    expect(m.installPackage).toHaveBeenCalledTimes(2);
    expect(m.installPackage).toHaveBeenCalledWith(expect.objectContaining({
      allowSameOrOlder: true, source: 'bundled', sourceRef: null,
    }));
    expect(m.setPackageHolds).toHaveBeenCalledWith({
      alpha: { version: '1.0.0', apiLevel: 15 },
      beta: { version: '0.9.0', apiLevel: 15 },
    });
    expect(m.logAudit).toHaveBeenCalledTimes(2);
    expect(m.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'bosun.package_rollback', status: 'success' }));
  });

  it('does nothing for "none" but still reports the incompatible packages', async () => {
    m.savedHistoryVersions.mockResolvedValue(new Map([['alpha', new Set(['1.0.0'])]]));
    const outcome = await rollbackPackages({
      installed: [installed('alpha', '2.0.0', 15)], snapshot: [snapshot('alpha', '1.0.0')], choice: 'none', targetApiLevel: 10,
    });
    expect(m.installPackage).not.toHaveBeenCalled();
    expect(outcome.incompatible.map(i => i.id)).toEqual(['alpha']);
    expect(describePackageRollback(outcome)).toMatch(/not rolled back/);
  });

  it('restores only the ids it is given', async () => {
    m.savedHistoryVersions.mockResolvedValue(new Map([['alpha', new Set(['1.0.0'])], ['beta', new Set(['0.9.0'])]]));
    m.getPackageHistoryVersion.mockImplementation(async (id: string, version: string) => saved(id, version));
    const outcome = await rollbackPackages({
      installed: [installed('alpha', '2.0.0', 15), installed('beta', '1.0.0', 5)],
      snapshot: [snapshot('alpha', '1.0.0'), snapshot('beta', '0.9.0')],
      choice: ['beta'], targetApiLevel: 10,
    });
    expect(outcome.restored.map(r => r.id)).toEqual(['beta']);
    expect(m.installPackage).toHaveBeenCalledTimes(1);
  });

  it('skips a package with no saved copy and says so', async () => {
    const outcome = await rollbackPackages({
      installed: [installed('alpha', '2.0.0', 15)], snapshot: [snapshot('alpha', '1.0.0')], choice: 'all', targetApiLevel: 10,
    });
    expect(m.installPackage).not.toHaveBeenCalled();
    expect(outcome.skipped[0]).toMatchObject({ id: 'alpha', ok: false, reason: 'cannot roll back (no saved copy)' });
    expect(m.setPackageHolds).not.toHaveBeenCalled();
  });

  it('reports a restore the install path refuses, and holds nothing', async () => {
    m.savedHistoryVersions.mockResolvedValue(new Map([['alpha', new Set(['1.0.0'])]]));
    m.getPackageHistoryVersion.mockResolvedValue(saved('alpha', '1.0.0'));
    m.installPackage.mockRejectedValueOnce(new Error('This version no longer provides alpha_w, which is used on a dashboard.'));
    const outcome = await rollbackPackages({
      installed: [installed('alpha', '2.0.0', 15)], snapshot: [snapshot('alpha', '1.0.0')], choice: 'all', targetApiLevel: 10,
    });
    expect(outcome.restored).toEqual([]);
    expect(outcome.skipped[0].reason).toMatch(/no longer provides/);
    expect(m.setPackageHolds).not.toHaveBeenCalled();
    expect(m.logAudit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }));
  });
});

describe('describePackageRollback', () => {
  it('summarises restored and skipped packages', () => {
    const text = describePackageRollback({
      choice: 'all', targetApiLevel: 10,
      restored: [{ id: 'alpha', name: 'Alpha', from: '2.0.0', to: '1.0.0', ok: true, reason: null }],
      skipped: [{ id: 'beta', name: 'Beta', from: '1.0.0', to: null, ok: false, reason: 'cannot roll back (no saved copy)' }],
      incompatible: [],
    });
    expect(text).toContain('Alpha 2.0.0 → 1.0.0');
    expect(text).toContain('Beta (cannot roll back (no saved copy))');
  });

  it('says nothing when there was no package rollback', () => {
    expect(describePackageRollback(null)).toBeNull();
  });
});
