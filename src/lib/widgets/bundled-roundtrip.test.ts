import { describe, expect, it } from 'vitest';
import { readBundledPackages } from './bundled';
import { manifestToJson, validateManifest } from './package-manifest';
import { reservedPackageNames } from './system-packages';

// An installed package is stored as manifestToJson(manifest) and validated again on every read (package-store
// toInstalled). A field the parser adds that the validator refuses makes the installed package vanish: this caught
// the Docker package disappearing after its upgrade to 1.1.9 (reachability.checkParam/controlParam).
describe('bundled packages survive being stored and read back', () => {
  const { types, ids } = reservedPackageNames();
  for (const { manifest } of readBundledPackages().packages) {
    it(`${manifest.id} ${manifest.version}`, () => {
      const stored = JSON.parse(JSON.stringify(manifestToJson(manifest)));
      const again = validateManifest(stored, { reservedTypes: types, reservedIds: ids });
      expect(again.ok ? 'ok' : (again as { error: string }).error).toBe('ok');
      if (again.ok) expect(JSON.stringify(manifestToJson(again.value))).toBe(JSON.stringify(manifestToJson(manifest)));
    });
  }
});
