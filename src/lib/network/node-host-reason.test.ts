import { describe, it, expect } from 'vitest';
import { describeHostMiss } from './node-host-reason';

/** The message Settings → Updates shows for a node that has no server recorded. */
describe('why a node could not find its server', () => {
  it('asks for the server to be added when no server has an SSH key', () => {
    const text = describeHostMiss('node0', { no_candidates: true });
    expect(text).toContain('node0 has not found which server it runs on');
    expect(text).toContain('No added server has an SSH key');
    expect(text).toContain('Add the server this node runs on');
  });

  it('names the servers whose SSH account may not use Docker and says what to do', () => {
    const text = describeHostMiss('node0', { no_access: ['node1', 'node2'] });
    expect(text).toContain('could not ask node1, node2');
    expect(text).toContain('docker group');
    expect(text).toContain('passwordless sudo');
    expect(text).toContain('give that account access to Docker');
  });

  it('names the servers that could not be reached', () => {
    const text = describeHostMiss('node0', { unreachable: ['node3'] });
    expect(text).toContain('could not reach node3 over SSH');
    expect(text).not.toContain('docker group');
  });

  it('asks for the server to be added when every server was asked and none runs this container', () => {
    expect(describeHostMiss('node0', { asked: 2 })).toContain('None of the 2 servers it asked runs this container');
    expect(describeHostMiss('node0', { asked: 1 })).toContain('The one server it asked does not run this container');
    expect(describeHostMiss('node0', { asked: 2 })).toContain('Add the server this node runs on');
  });

  it('reports an access problem and the servers that were asked together', () => {
    const text = describeHostMiss('node0', { no_access: ['node1'], asked: 2 });
    expect(text).toContain('could not ask node1');
    expect(text).toContain('give that account access to Docker');
    expect(text).toContain('None of the 2 servers it asked runs this container');
  });

  it('does not blame a host without Docker', () => {
    const text = describeHostMiss('node0', { no_docker: 2 });
    expect(text).toContain('None of the 2 servers it could ask has Docker installed');
    expect(text).not.toContain('docker group');
    expect(text).toContain('Add the server this node runs on');
  });

  it('says only that the reason was not recorded, without guessing who wrote the record', () => {
    for (const reason of [undefined, null]) {
      expect(describeHostMiss('node0', reason)).toBe(
        'node0 has not found which server it runs on. It did not record why. '
        + 'Add the server this node runs on under Settings → Servers. '
        + 'Each node checks again at least every 30 minutes, and sooner while its own Updates page is open. Use "Check again" under Settings → Updates to ask every node to look now.',
      );
    }
  });

  it('says the lookup failed and will be tried again, without blaming the servers', () => {
    const text = describeHostMiss('node0', { lookup_failed: true });
    expect(text).toBe(
      'node0 has not found which server it runs on. The lookup failed, so it does not know yet, and it will be tried again. '
      + 'Each node checks again at least every 30 minutes, and sooner while its own Updates page is open. Use "Check again" under Settings → Updates to ask every node to look now.',
    );
    expect(text).not.toContain('Settings → Servers');
  });

  it('says Bosun could not tell which container it runs in, and does not advise adding a server', () => {
    const text = describeHostMiss('node0', { no_container: true });
    expect(text).toContain('could not tell which container it runs in');
    expect(text).toContain('Bosun updates itself only when it runs in Docker');
    expect(text).not.toContain('Settings → Servers');
    expect(text).not.toContain('No added server has an SSH key');
  });

  it('lists at most three server names', () => {
    const text = describeHostMiss('node0', { no_access: ['a', 'b', 'c', 'd', 'e'] });
    expect(text).toContain('could not ask a, b, c and 2 more');
    expect(text).not.toContain('d,');
  });

  it('says when the answer is checked again, and never mentions Wake-on-LAN', () => {
    const reasons = [
      undefined, { lookup_failed: true }, { no_container: true }, { no_candidates: true },
      { no_access: ['node1'] }, { unreachable: ['node2'] },
      { asked: 1 }, { no_docker: 1 }, { no_access: ['node1'], unreachable: ['node2'], asked: 1 },
    ];
    for (const reason of reasons) {
      const text = describeHostMiss('node0', reason);
      expect(text).toContain('at least every 30 minutes');
      expect(text).toContain('Check again');
      expect(text).not.toContain('Wake-on-LAN');
      expect(text).not.toContain('Wake-on-lan');
    }
  });
});
