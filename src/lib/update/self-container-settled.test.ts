import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('@/lib/ssh/connection-pool', () => ({ runOnServerId: h.run }));

import { selfContainerSettled, settleCommand } from './self-container';

const ID = 'a'.repeat(64);
const result = (exitCode: number, stdout = '') => ({ exitCode, stdout, stderr: '' });

beforeEach(() => h.run.mockReset());

describe('selfContainerSettled', () => {
  it('is ready only for this container with no backup', async () => {
    h.run.mockResolvedValue(result(0, `${ID}|bosun\n`));
    await expect(selfContainerSettled('s1', ID)).resolves.toEqual({ settled: 'ready', backup: 'none', name: 'bosun' });
  });

  it('reports a stopped backup separately from a running one', async () => {
    h.run.mockResolvedValueOnce(result(6, `${ID}|bosun\n`));
    await expect(selfContainerSettled('s1', ID)).resolves.toEqual({ settled: 'waiting', backup: 'stopped', name: 'bosun' });
    h.run.mockResolvedValueOnce(result(5, `${ID}|bosun\n`));
    await expect(selfContainerSettled('s1', ID)).resolves.toEqual({ settled: 'waiting', backup: 'running', name: 'bosun' });
  });

  it('does not call a different running container ready', async () => {
    h.run.mockResolvedValue(result(0, `${'b'.repeat(64)}|bosun\n`));
    await expect(selfContainerSettled('s1', ID)).resolves.toEqual({ settled: 'unknown', backup: 'unknown' });
  });

  it('is unknown when the host cannot answer', async () => {
    h.run.mockRejectedValueOnce(new Error('ssh failed'));
    await expect(selfContainerSettled('s1', ID)).resolves.toEqual({ settled: 'unknown', backup: 'unknown' });
    h.run.mockResolvedValueOnce(result(3));
    await expect(selfContainerSettled('s1', ID)).resolves.toEqual({ settled: 'unknown', backup: 'unknown' });
  });

  it('asks the host whether the backup is running', () => {
    const command = settleCommand(ID);
    expect(command).toContain('{{.State.Running}}');
    expect(command).toContain('bosun-prev');
  });
});
