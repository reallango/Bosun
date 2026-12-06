import { describe, it, expect } from 'vitest';
import { getAdapter } from './registry';
import { NO_SUDO_MARKER } from '@/lib/ssh/power';

/**
 * The expected strings are the output of the pre-phase-3 `powerCommand` (pinned before the move). The
 * manifest must reproduce them byte for byte: this is the parity contract for the power move.
 */
const OLD_POWER = {
  linux: {
    shutdown: "if ! sudo -n true 2>/dev/null; then echo BOSUN_NOSUDO; exit 1; fi; nohup sudo -n sh -c 'sleep 2; systemctl poweroff || shutdown -h now || poweroff' >/dev/null 2>&1 & echo BOSUN_SCHEDULED",
    restart: "if ! sudo -n true 2>/dev/null; then echo BOSUN_NOSUDO; exit 1; fi; nohup sudo -n sh -c 'sleep 2; systemctl reboot || shutdown -r now || reboot' >/dev/null 2>&1 & echo BOSUN_SCHEDULED",
  },
  windows: {
    shutdown: 'shutdown.exe /s /t 3 /c "Bosun: shutdown requested"',
    restart: 'shutdown.exe /r /t 3 /c "Bosun: restart requested"',
  },
};

describe.each(['linux', 'windows'] as const)('%s power data', platform => {
  const adapter = getAdapter(platform);

  it('stores the old shutdown and restart commands in the manifest', () => {
    expect(adapter.manifest.power.shutdown).toBe(OLD_POWER[platform].shutdown);
    expect(adapter.manifest.power.restart).toBe(OLD_POWER[platform].restart);
  });

  it('returns those commands from the adapter', () => {
    expect(adapter.powerCommand('shutdown')).toBe(OLD_POWER[platform].shutdown);
    expect(adapter.powerCommand('restart')).toBe(OLD_POWER[platform].restart);
  });
});

describe('the no-sudo marker', () => {
  it('is unchanged and declared by the Linux package', () => {
    expect(NO_SUDO_MARKER).toBe('BOSUN_NOSUDO');
    expect(getAdapter('linux').manifest.power.noSudoMarker).toBe('BOSUN_NOSUDO');
  });
});
