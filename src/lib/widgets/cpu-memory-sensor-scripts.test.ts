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
    expect(script).toContain("[step]");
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

  it('does not use encoded or dynamically evaluated payloads', () => {
    expect(script.toLowerCase()).not.toContain('frombase64string');
    expect(script.toLowerCase()).not.toContain('iex');
    expect(script.toLowerCase()).not.toContain('invoke-expression');
    expect(script.toLowerCase()).not.toContain('gzip');
  });
});
