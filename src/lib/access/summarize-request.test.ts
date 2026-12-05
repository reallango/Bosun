import { describe, expect, it } from 'vitest';
import { summarizeRequest, type AccessRequestDto } from './requests';

const big = (n: number) => 'a'.repeat(n);
const dto = (over: Partial<AccessRequestDto> = {}) => ({
  id: 'r1', kind: 'command', status: 'approved', summary: big(500), reason: big(900),
  command: { command: big(4000), as: 'service', container: null },
  result: { exitCode: 0, stdout: big(5000), stderr: big(100), timedOut: false, account: 'svc', as: 'service' },
  ...over,
}) as unknown as AccessRequestDto;

describe('summarizeRequest', () => {
  it('cuts the command, reason and summary to a line', () => {
    const s = summarizeRequest(dto());
    expect(s.command!.command.length).toBe(161);
    expect(s.command!.command.endsWith('…')).toBe(true);
    expect(s.reason!.length).toBe(201);
    expect(s.summary.length).toBe(161);
    expect(s.command!.as).toBe('service');
  });
  it('keeps the outcome of a run but not its output', () => {
    expect(summarizeRequest(dto()).result).toEqual({ exitCode: 0, summarized: true });
  });
  it('leaves a short request and a request without a result alone', () => {
    const small = dto({ summary: 'ls', reason: 'why', command: { command: 'ls', as: 'user', container: null } as never, result: null as never });
    const s = summarizeRequest(small);
    expect(s.command!.command).toBe('ls');
    expect(s.summary).toBe('ls');
    expect(s.result).toBeNull();
  });
});
