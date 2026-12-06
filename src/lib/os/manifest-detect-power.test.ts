import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateOsManifest } from './loader';
import { validateDetectPowerSection } from './manifest-detect-power';

const repoOsDir = path.join(process.cwd(), 'os');
const linuxManifest = () => JSON.parse(fs.readFileSync(path.join(repoOsDir, 'linux', 'os.json'), 'utf8'));

function problem(manifest: Record<string, unknown>): string | null {
  return validateDetectPowerSection(manifest);
}

function rejected(mutate: (m: Record<string, any>) => void, pattern: RegExp) {
  const manifest = linuxManifest();
  mutate(manifest);
  const error = problem(manifest);
  expect(error).not.toBeNull();
  expect(error).toMatch(pattern);
  const checked = validateOsManifest(manifest);
  expect(checked.ok).toBe(false);
}

describe('the built-in packages pass manifest validation', () => {
  it.each(['linux', 'windows'])('%s', id => {
    const raw = JSON.parse(fs.readFileSync(path.join(repoOsDir, id, 'os.json'), 'utf8'));
    expect(validateDetectPowerSection(raw)).toBeNull();
    expect(validateOsManifest(raw).ok).toBe(true);
  });
});

describe('power validation', () => {
  it('requires the section', () => rejected(m => { delete m.power; }, /power is required/));
  it('requires shutdown', () => rejected(m => { m.power.shutdown = ''; }, /power\.shutdown/));
  it('requires restart', () => rejected(m => { m.power.restart = 42; }, /power\.restart/));
  it('keeps noSudoMarker a string', () => rejected(m => { m.power.noSudoMarker = 1; }, /noSudoMarker/));
});

describe('wol validation', () => {
  it('requires the section', () => rejected(m => { delete m.wol; }, /wol is required/));
  it('requires a check command', () => rejected(m => { m.wol.check = ''; }, /wol\.check/));
  it('requires install plans', () => rejected(m => { m.wol.installPlans = []; }, /installPlans/));
  it('rejects a match with both osTypes and default', () => rejected(m => {
    m.wol.installPlans[0].match.default = true;
  }, /not both/));
  it('rejects a match with neither osTypes nor default', () => rejected(m => {
    m.wol.installPlans[0].match = {};
  }, /needs osTypes or default/));
  it('rejects empty osTypes', () => rejected(m => {
    m.wol.installPlans[0].match.osTypes = [];
  }, /non-empty list/));
  it('requires a command when canInstall is true', () => rejected(m => {
    m.wol.installPlans[0].command = null;
  }, /command is required/));
  it('requires a null command when canInstall is false', () => rejected(m => {
    m.wol.installPlans[2].canInstall = false;
  }, /must be null/));
  it('requires a boolean canInstall', () => rejected(m => {
    m.wol.installPlans[0].canInstall = 'yes';
  }, /canInstall/));
  it('requires exactly one default plan', () => rejected(m => {
    m.wol.installPlans[2].match = { osTypes: ['other'] };
  }, /exactly one default/));
  it('rejects two default plans', () => rejected(m => {
    m.wol.installPlans[1].match = { default: true };
  }, /exactly one default/));
  it('requires the default plan to be last', () => rejected(m => {
    m.wol.installPlans[0].match = { default: true };
    m.wol.installPlans[2].match = { osTypes: ['other'] };
  }, /must be last/));
  it('validates the install runner shape', () => rejected(m => {
    m.wol.install = { sudoPrefix: 'sudo ' };
  }, /rootCheck/));
});

describe('detect validation', () => {
  it('requires the section', () => rejected(m => { delete m.detect; }, /detect is required/));
  it('requires a safe script path', () => rejected(m => { m.detect.script = '../detect.sh'; }, /detect\.script/));
  it('rejects an unsupported format', () => rejected(m => { m.detect.format = 'json'; }, /detect\.format/));
});
