import { describe, it, expect } from 'vitest';
import { parseDetectOutput } from './detect-output';

/** The old JSON mapping from `detect.ts`, kept here as the oracle for the Windows script's canonical output. */
function oldWindowsMap(d: { version?: string; cpu?: string; cores?: number; ramMB?: number }) {
  return {
    os_type: 'windows',
    os_version: d.version || '',
    os_codename: '',
    kernel_version: d.version || '',
    cpu_model: d.cpu || 'Unknown',
    cpu_cores: d.cores || 1,
    total_ram_mb: d.ramMB || 0,
  };
}

describe('parseDetectOutput', () => {
  it('turns the old Windows JSON sample into the same DetectedOs through canonical lines', () => {
    const sample = {
      caption: 'Microsoft Windows Server 2022 Datacenter',
      version: '10.0.20348',
      arch: '64-bit',
      cpu: 'Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz',
      cores: 8,
      ramMB: 32768,
    };
    const canonical = [
      'os_type=windows',
      `os_version=${sample.version}`,
      'os_codename=',
      `kernel_version=${sample.version}`,
      `cpu_model=${sample.cpu}`,
      `cpu_cores=${sample.cores}`,
      `total_ram_mb=${sample.ramMB}`,
      '',
    ].join('\n');
    expect(parseDetectOutput(canonical)).toEqual(oldWindowsMap(sample));
  });

  it('handles a value containing an equals sign', () => {
    const parsed = parseDetectOutput('cpu_model=Intel Xeon=E5\n');
    expect(parsed.cpu_model).toBe('Intel Xeon=E5');
  });

  it('handles CRLF output', () => {
    const parsed = parseDetectOutput('os_type=ubuntu\r\ncpu_cores=4\r\n');
    expect(parsed.os_type).toBe('ubuntu');
    expect(parsed.cpu_cores).toBe(4);
  });

  it('uses the old defaults for empty output', () => {
    expect(parseDetectOutput('')).toEqual({
      os_type: '',
      os_version: '',
      os_codename: '',
      kernel_version: '',
      cpu_model: 'Unknown',
      cpu_cores: 1,
      total_ram_mb: 0,
    });
  });

  it('uses the old defaults for malformed output', () => {
    const parsed = parseDetectOutput('garbage\ncpu_cores=abc\ntotal_ram_mb=nope\ncpu_model=\n');
    expect(parsed.cpu_model).toBe('Unknown');
    expect(parsed.cpu_cores).toBe(1);
    expect(parsed.total_ram_mb).toBe(0);
  });

  it('accepts a fallback for values the script did not print', () => {
    expect(parseDetectOutput('', { os_type: 'windows' }).os_type).toBe('windows');
    expect(parseDetectOutput('os_type=ubuntu', { os_type: 'windows' }).os_type).toBe('ubuntu');
  });
});
