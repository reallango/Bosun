import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const script = fs.readFileSync(path.join(process.cwd(), 'widgets', 'cpu_memory', 'scripts', 'sensor_helper.ps1'), 'utf8');

describe('the CPU/Memory sensor helper script', () => {
  it('is ASCII only, with pinned downloads and the step/DONE protocol', () => {
    expect(script).toMatch(/^[\x00-\x7f]*$/);
    expect(script).toContain('086d9f1b5a99e643edc2cfaaac16051685b551e4c5ac0b32a57c58c0e529c001');
    expect(script).toContain('1f519a22e47187f70a1379a48ca604981c4fcf694f4e65b734aaa74a9fba3032');
    expect(script).toContain('LibreHardwareMonitor.zip');
    expect(script).toContain('PawnIO_setup.exe');
    expect(script).toContain('[step]');
    expect(script).toContain('DONE ');
    expect(script).toContain('ERROR: ');
    expect(script).toContain('$env:BOSUN_PARAM_mode');
  });

  it('installs and removes the driver, task and helper folder', () => {
    expect(script).toContain("'-install', '-silent'");
    expect(script).toContain("'-uninstall', '-silent'");
    expect(script).toContain('pnputil.exe /delete-driver');
    expect(script).toContain('New-ScheduledTaskPrincipal');
    expect(script).toContain("'SYSTEM'");
    expect(script).toContain('BelowNormal');
    expect(script).toContain('Move-Item');
    expect(script).toContain('LibreHardwareMonitorLib.dll');
    expect(script).toContain('sensors.json');
    expect(script).toContain('CPU Package');
    expect(script).toContain('Core (Tctl/Tdie)');
  });

  it('uses LibreHardwareMonitor\'s real AMD Zen sensor names for the package and the per-CCD list', () => {
    expect(script).toContain("'Core (Tdie)', 'Core (Tctl)', 'CCDs Max (Tdie)', 'CCD1 (Tdie)'");
    expect(script).not.toContain("'Tctl', 'Tdie'");
    expect(script).toContain("'^CCD\\d+ \\(Tdie\\)$'");
  });

  it('leaves a PawnIO installed by another tool alone and records ownership', () => {
    expect(script).toContain('pawnio-preexisting');
    expect(script).toContain('pawnio-installed-by-bosun');
    expect(script).toContain('function Test-PawnIoService');
    expect(script).toContain('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\PawnIO');
    expect(script).toContain('PawnIO is already installed; leaving it');
    expect(script).toContain('PawnIO was installed by something else; leaving it');
    expect(script).toContain("(Get-PawnIoMarker) -ne 'installed'");
    expect(script).toContain('[IO.File]::WriteAllText($InstalledMarker');
    expect(script).toContain('Remove-Item -LiteralPath $PreexistingMarker -Force');
  });

  it('treats a PawnIO pending delete as absent until Windows restarts', () => {
    expect(script).toContain('function Test-PawnIoPendingDelete');
    expect(script).toContain('DeleteFlag');
    expect(script).toContain('[int]$svc.Start');
    expect(script).toContain('ImagePath');
    expect(script).toContain('\\SystemRoot\\');
    expect(script).toContain('\\??\\');
    expect(script).toContain('pending removal until Windows restarts');
    expect(script).toContain('Restart Windows, then run Install again');
  });

  it('sets the folder ACL by well-known SID, not localized names', () => {
    expect(script).toContain('System.Security.Principal.SecurityIdentifier');
    expect(script).toContain("'S-1-5-18'");
    expect(script).toContain("'S-1-5-32-544'");
    expect(script).toContain("'S-1-5-32-545'");
    expect(script).not.toContain('BUILTIN\\Users');
    expect(script).not.toContain('BUILTIN\\Administrators');
  });

  it('treats a fresh helper file with no sensor as success', () => {
    expect(script).toContain('DONE Sensor helper running, but this CPU reports no temperature sensors (common in virtual machines)');
    expect(script).toContain('-and -not $fresh');
    expect(script).not.toContain('wrote no reading within 30 seconds');
  });

  it('does not use encoded or dynamically evaluated payloads', () => {
    expect(script.toLowerCase()).not.toContain('frombase64string');
    expect(script.toLowerCase()).not.toContain('iex');
    expect(script.toLowerCase()).not.toContain('invoke-expression');
    expect(script.toLowerCase()).not.toContain('gzip');
  });
});
